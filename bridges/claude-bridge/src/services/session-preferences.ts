// Durable per-session user preferences.
//
// Bridge session state is in-memory and the bridge process dies with the
// backend, so a preference held only on `SessionState` silently resets on the
// next app launch. That matters for plan mode: a user who had it ON would send
// their next prompt with bypassPermissions without having changed anything.
//
// Each session gets its own small JSON file, keyed by the SDK session id (the
// same id the rollout is stored under). Per-session files rather than one
// shared document because several environments' bridges share one Claude home:
// a whole-file rewrite from one bridge could drop an entry another bridge had
// just written, while per-session files never contend.

import {
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type TurnFailureKind, turnFailureKind } from "@orkestrator/protocol/agent-usage-limits";
import type { NativeAgentSteerReading } from "@orkestrator/protocol/native-agent";
import {
  type ProviderFailureReason,
  providerFailureReason,
} from "@orkestrator/protocol/provider-failures";
import { claudeSessionPreferencesDir } from "./claude-home.js";
import {
  currentProcessIdentity,
  parseIdentityFields,
  type ProcessIdentity,
  type RecordedOwner,
  recordedOwnerState,
} from "./process-identity.js";

import {
  boundWorkflowTaskDetails,
  MAX_WORKFLOW_TASK_DETAILS,
  parseWorkflowTaskDetails,
  type WorkflowTaskDetails,
} from "./background-task-workflow.js";

/** Preferences that must survive a bridge restart. Extend here, not ad hoc. */
export interface SessionPreferences {
  /**
   * Stable bridge alias for a caller-supplied client session key.
   *
   * The alias encodes the SDK UUID, so point reads can recover without this
   * field. Persisting it still matters for list reconciliation: it keeps the
   * SDK rollout under the same bridge id instead of adopting a second
   * `session-<uuid>` view of the same conversation after restart.
   */
  clientSessionBridgeId?: string;
  /** Whether the UI plan-mode toggle is on. Absent = never set (defaults off). */
  planMode?: boolean;
  /**
   * Recently accepted renderer request ids.
   *
   * Initial prompts are one-shot launch work, but a renderer can disappear
   * after the bridge accepts one and before it clears its local launch marker.
   * Keeping the acceptance journal beside the rollout makes the retry
   * idempotent across bridge and application restarts.
   */
  dispatchedRequestIds?: string[];
  /**
   * `dispatchedRequestIds` holds every request id this session ever claimed,
   * under any bridge process: none was dropped by the bound, and every claim
   * was written here before its turn could start. Only then can a missing id
   * be reported as never sent (`absent`). Written beside every journal write
   * and cleared (`undefined`) once the bound drops an id. A bridge that
   * predates it drops it on its next write, since parsing keeps only known
   * fields, and every turn start writes the in-flight mark.
   */
  dispatchJournalComplete?: true;
  /**
   * Recently accepted or attempted steer request ids.
   *
   * In-memory only would let a restart lose the digest, so a retried id could
   * be pushed into a later turn. Bounded and optional so a missing field is
   * "never steered", not a preferences-file fault.
   */
  steerJournal?: ClaudeSteerPreferenceEntry[];
  /**
   * Local transcript overlay that is not present in the SDK rollout.
   *
   * Idle `/steer` replies never reach Claude, so they must live beside the
   * preferences file or a remount / eviction would drop them.
   */
  localTranscript?: ClaudeLocalTranscriptEntry[];
  /** Shell-hook enrichment by launching call (one run); updates upsert the newest 256 calls. */
  shellTaskDetails?: ClaudeShellTaskDetails[];
  /** Agent outcomes the CLI only reported to the SDK, keyed by their Workflow call. */
  workflowTaskDetails?: WorkflowTaskDetails[];
  /**
   * When the CLI reported that this session's transcript lost lines
   * (`session_writes_lost`). The rollout cannot record its own loss, so this is
   * what puts the lost-write advisory back after a reload or a restart.
   */
  writesLostAt?: string;
  /**
   * Present while a turn is in flight, so a later bridge process can tell that
   * a restart cut it short. Content-free. Cleared by writing `undefined` (the
   * merge keeps the key and JSON drops it); a malformed value reads as absent.
   */
  turnInFlight?: ClaudeTurnInFlightMark;
  /**
   * How the last turn failed, until the next one starts or the tab closes. The
   * rollout holds only the provider's words, not that the turn ended on them,
   * so without this a replaced bridge restores a failed session as idle. Never
   * written beside `turnInFlight`: one write swaps them.
   */
  turnFailure?: ClaudeTurnFailureRecord;
}

/** The session's failure fields, as `GET /session/:id` reports them. */
export interface ClaudeTurnFailureRecord {
  error: string;
  failedTurn?: { id: string; occurredAt: string; resetsAt?: string };
  /** When it failed, for a failure no prompt of this bridge owns (no `failedTurn`). */
  failedAt?: string;
  errorCode?: TurnFailureKind;
  failureReason?: ProviderFailureReason;
}

/** The most of an error kept on disk; the backend reads no more of one. */
export const MAX_STORED_TURN_ERROR_CHARS = 4_000;

function isStoredTime(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function parseTurnFailure(value: unknown): ClaudeTurnFailureRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.error !== "string" || record.error.length === 0) return undefined;
  const turn = record.failedTurn as Record<string, unknown> | null | undefined;
  const errorCode = turnFailureKind(record.errorCode);
  const failureReason = providerFailureReason(record.failureReason);
  // Same key order as the writer (`session-manager-turn-interruption.ts`),
  // which compares records in serialized form.
  return {
    error: record.error.slice(0, MAX_STORED_TURN_ERROR_CHARS),
    ...(typeof turn?.id === "string" &&
    turn.id.length > 0 &&
    turn.id.length <= 512 &&
    isStoredTime(turn.occurredAt)
      ? {
          failedTurn: {
            id: turn.id,
            occurredAt: turn.occurredAt,
            ...(isStoredTime(turn.resetsAt) ? { resetsAt: turn.resetsAt } : {}),
          },
        }
      : isStoredTime(record.failedAt)
        ? { failedAt: record.failedAt }
        : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(failureReason ? { failureReason } : {}),
  };
}

/** Which bridge process had a turn in flight, and since when. */
export interface ClaudeTurnInFlightMark {
  /** Random per bridge process; never reused. */
  bridgeInstanceId: string;
  pid: number;
  startedAt: number;
  /**
   * The dispatch request id of the turn in flight, when it had one. Optional
   * and additive: an older bridge reads the mark without it.
   */
  requestId?: string;
  /**
   * The writer's start time and boot (`process-identity.ts`), so a reader can
   * tell the writer from a later process that has its pid. Additive, like
   * `requestId`.
   */
  procStart?: string;
  bootId?: string;
  processStartedAt?: number;
}

function parseTurnInFlightMark(value: unknown): ClaudeTurnInFlightMark | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.bridgeInstanceId !== "string" ||
    record.bridgeInstanceId.length === 0 ||
    record.bridgeInstanceId.length > 64 ||
    typeof record.pid !== "number" ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    typeof record.startedAt !== "number" ||
    !Number.isFinite(record.startedAt)
  ) {
    return undefined;
  }
  return {
    bridgeInstanceId: record.bridgeInstanceId,
    pid: record.pid,
    startedAt: record.startedAt,
    // A malformed request id drops only itself: the mark still reports the
    // restart, just without naming the request.
    ...(typeof record.requestId === "string" &&
    record.requestId.length > 0 &&
    record.requestId.length <= 200
      ? { requestId: record.requestId }
      : {}),
    ...parseIdentityFields(record),
  };
}

export interface ClaudeShellTaskDetails {
  toolUseId: string;
  command?: string;
  outputTail?: string;
  error?: string;
}

export const MAX_SHELL_TASK_DETAILS = 256;

function parseShellTaskDetails(value: unknown): ClaudeShellTaskDetails | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.toolUseId !== "string" ||
    record.toolUseId.length === 0 ||
    record.toolUseId.length > 512
  )
    return undefined;
  const entry: ClaudeShellTaskDetails = { toolUseId: record.toolUseId };
  for (const [key, limit] of [
    ["command", 4001],
    ["outputTail", 2001],
    ["error", 256],
  ] as const) {
    if (typeof record[key] === "string" && record[key].length <= limit) entry[key] = record[key];
  }
  return entry;
}

export interface ClaudeSteerPreferenceEntry {
  requestId: string;
  inputUuid?: string;
  nextInputUuid?: string;
  inputDigest: string;
  expectedRunId: string;
  state: "prepared" | "dispatched" | "absent" | "unknown" | "capacity-exceeded";
  createdAt: number;
  /** See `ClaudeSteerJournalEntry`. */
  reading?: NativeAgentSteerReading;
  rolloutOffset?: number;
  interrupted?: true;
}

export interface ClaudeLocalTranscriptEntry {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}

export const MAX_DISPATCHED_REQUEST_IDS = 64;
export const MAX_STEER_JOURNAL_ENTRIES = 512;
export const MAX_LOCAL_TRANSCRIPT_ENTRIES = 32;

export function steerJournalMapFromPreferences(
  entries: readonly ClaudeSteerPreferenceEntry[] | undefined,
): Map<string, ClaudeSteerPreferenceEntry> | undefined {
  if (!entries?.length) return undefined;
  const journal = new Map<string, ClaudeSteerPreferenceEntry>();
  for (const entry of entries.slice(-MAX_STEER_JOURNAL_ENTRIES)) {
    journal.set(entry.requestId, { ...entry });
  }
  return journal;
}

/**
 * Only a canonical UUID may become a filename. The id normally comes from the
 * SDK, but it also arrives via HTTP session ids; this keeps a hostile or
 * mangled id from ever being joined into a path.
 */
const SDK_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLIENT_SESSION_BRIDGE_ID_PATTERN = /^session-client-[0-9a-f]{32}$/;

function normalizedSessionId(sdkSessionId: string): string | null {
  if (!SDK_SESSION_ID_PATTERN.test(sdkSessionId)) return null;
  return sdkSessionId.toLowerCase();
}

function preferencesPath(sdkSessionId: string): string | null {
  const normalized = normalizedSessionId(sdkSessionId);
  return normalized ? join(claudeSessionPreferencesDir(), `${normalized}.json`) : null;
}

/**
 * Writes in flight per session id. Chained so a rapid toggle cannot interleave
 * two temp-file writes into a corrupt rename, and so the last call wins.
 */
const pendingWrites = new Map<string, Promise<void>>();
let preferenceLockTimeoutMs = 5_000;
const PREFERENCE_LOCK_STALE_MS = 30_000;
const PREFERENCE_LOCK_HEARTBEAT_MS = 5_000;
const UNAVAILABLE_PREFERENCES = Symbol("unavailable-session-preferences");

/**
 * The owner of a lock or recovery marker: a token and this process's
 * identity. Metadata without an instance id is unreadable, like any other
 * malformed lock.
 */
type LockMetadata = RecordedOwner & {
  token: string;
};

type LockSnapshot = {
  dev: number;
  ino: number;
  mtimeMs: number;
  metadata?: LockMetadata;
};

/**
 * A session's preference lock stayed held by a live owner for the whole wait.
 * Nothing was written. Carries a stable `code` so callers can tell it from a
 * failed write without `instanceof`.
 */
export class PreferenceLockTimeoutError extends Error {
  readonly name = "PreferenceLockTimeoutError";
  readonly code = "preference-lock-timeout";

  constructor() {
    super("Timed out waiting for session preference lock");
  }
}

export function isPreferenceLockTimeout(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "preference-lock-timeout";
}

/** Test-only: shorten the wait for a held lock. `null` restores 5 s. */
export function setPreferenceLockTimeoutForTesting(timeoutMs: number | null): void {
  preferenceLockTimeoutMs = timeoutMs ?? 5_000;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
}

function lockMetadata(): string {
  const identity: ProcessIdentity = currentProcessIdentity();
  return JSON.stringify({ token: crypto.randomUUID(), ...identity } satisfies LockMetadata);
}

/** Test-only: runs once an owned file is written, before it is published. */
let beforeOwnedFilePublishForTesting: (() => Promise<void> | void) | null = null;

/** Test-only: pause or end the process between writing a lock's owner and publishing it. */
export function setBeforeOwnedFilePublishForTesting(
  hook: (() => Promise<void> | void) | null,
): void {
  beforeOwnedFilePublishForTesting = hook;
}

/** Filesystems that cannot hard-link keep the old create-then-write order. */
const LINK_UNSUPPORTED_CODES = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"]);

/**
 * Create `path` exclusively (EEXIST when it is held) with this process's owner
 * metadata already in it, and return a handle on it.
 *
 * Creating the file empty and writing the owner next left an ownerless lock
 * whenever the bridge died between the two (a SIGKILL, an OOM kill, a host
 * shutdown). An ownerless lock is only recoverable once it is 30 s stale, so
 * for that long every prompt claim on the session waited out the lock timeout
 * and was refused with 503 (flakes 1305 and 1308). The owner is written to a
 * private staging file and hard-linked into place, so the path never exists
 * without it. The handle stays on the shared inode, so heartbeats and the
 * release's identity check see the published file.
 */
async function createOwnedFile(path: string): Promise<Awaited<ReturnType<typeof open>>> {
  const staging = `${path}.${crypto.randomUUID()}.owner`;
  const handle = await open(staging, "wx", 0o600);
  try {
    await handle.writeFile(lockMetadata());
    await beforeOwnedFilePublishForTesting?.();
    try {
      await link(staging, path);
    } catch (error) {
      if (!LINK_UNSUPPORTED_CODES.has(errorCode(error) ?? "")) throw error;
      await handle.close().catch(() => {});
      return await createOwnedFileInPlace(path);
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  } finally {
    await rm(staging, { force: true }).catch(() => {});
  }
}

/** The create-then-write order, for a filesystem without hard links. */
async function createOwnedFileInPlace(path: string): Promise<Awaited<ReturnType<typeof open>>> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(lockMetadata());
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw error;
  }
}

function parseLockMetadata(raw: string): LockMetadata | undefined {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.token !== "string" ||
      parsed.token.length === 0 ||
      typeof parsed.pid !== "number" ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.instance !== "string" ||
      parsed.instance.length === 0 ||
      parsed.instance.length > 64
    ) {
      return undefined;
    }
    return {
      token: parsed.token,
      pid: parsed.pid,
      instance: parsed.instance,
      ...parseIdentityFields(parsed),
    };
  } catch {
    return undefined;
  }
}

async function readLockSnapshot(lockPath: string): Promise<LockSnapshot | undefined> {
  try {
    const [lockStat, raw] = await Promise.all([
      stat(lockPath),
      readFile(lockPath, "utf-8").catch(() => ""),
    ]);
    return {
      dev: lockStat.dev,
      ino: lockStat.ino,
      mtimeMs: lockStat.mtimeMs,
      metadata: parseLockMetadata(raw),
    };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Whether a lock (or recovery marker) may be removed. A live owner refreshes
 * the mtime every 5 s, so the 30 s stale window is only ever reached by a dead
 * or suspended owner; a suspended one keeps its lock.
 *
 * - Unreadable metadata (mid-write, foreign, or no instance id): past the
 *   stale window.
 * - An owner this process can prove dead: at once. Its pid is free, is this
 *   process's own (this process records its pid only under its own instance),
 *   or now belongs to a process with another start time or boot id.
 * - A live owner whose identity matches, or cannot be checked: never. Where
 *   `/proc` is missing the start time is checked with `ps`, once the lock is
 *   past the stale window.
 */
function snapshotIsRecoverable(snapshot: LockSnapshot): boolean {
  const aged = Date.now() - snapshot.mtimeMs > PREFERENCE_LOCK_STALE_MS;
  const owner = snapshot.metadata;
  if (!owner) return aged;
  return recordedOwnerState(owner, { slowPath: aged }) === "dead";
}

/**
 * Serialize stale recovery for one exact lock inode.
 *
 * The recovery marker closes the two-reaper race: after both processes observe
 * one stale lock, only one may unlink that inode. The loser re-reads the main
 * lock instead of deleting a replacement the winner has already acquired.
 */
async function recoverStaleLock(lockPath: string, candidate: LockSnapshot): Promise<boolean> {
  if (!snapshotIsRecoverable(candidate)) return false;
  const recoveryPath = `${lockPath}.recover-${candidate.dev}-${candidate.ino}`;
  let recoveryHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    recoveryHandle = await createOwnedFile(recoveryPath);
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      // Recovery itself can be interrupted. A marker owned by a live process
      // is never stolen, even when that process is suspended beyond the stale
      // interval. A dead owner's marker (by the same identity rule as the
      // lock) is removed so future attempts are not permanently wedged.
      const abandoned = await readLockSnapshot(recoveryPath);
      if (abandoned && snapshotIsRecoverable(abandoned)) {
        const current = await readLockSnapshot(recoveryPath);
        if (
          current &&
          current.dev === abandoned.dev &&
          current.ino === abandoned.ino &&
          snapshotIsRecoverable(current)
        ) {
          await rm(recoveryPath, { force: true });
        }
      }
      return false;
    }
    throw error;
  }

  const acquiredRecovery = await recoveryHandle.stat();
  try {
    const current = await readLockSnapshot(lockPath);
    if (
      current &&
      current.dev === candidate.dev &&
      current.ino === candidate.ino &&
      snapshotIsRecoverable(current)
    ) {
      await rm(lockPath, { force: true });
      return true;
    }
    return false;
  } finally {
    await recoveryHandle.close().catch(() => {});
    try {
      const currentRecovery = await stat(recoveryPath);
      if (
        currentRecovery.dev === acquiredRecovery.dev &&
        currentRecovery.ino === acquiredRecovery.ino
      ) {
        await rm(recoveryPath, { force: true });
      }
    } catch {
      // Already removed or replaced; never unlink another recovery owner.
    }
  }
}

/** Reclaim only our staging names, keeping live or unverifiable writers intact. */
async function reclaimOwnerStagingFiles(lockPath: string): Promise<void> {
  stagingReclaims += 1;
  const directory = dirname(lockPath);
  const prefix = `${basename(lockPath)}.`;
  for (const name of await readdir(directory)) {
    if (!name.startsWith(prefix) || !/\.[0-9a-f-]{36}\.owner$/.test(name)) continue;
    const path = join(directory, name);
    const candidate = await readLockSnapshot(path);
    if (!candidate || !snapshotIsRecoverable(candidate)) continue;
    const current = await readLockSnapshot(path);
    if (
      current &&
      current.dev === candidate.dev &&
      current.ino === candidate.ino &&
      snapshotIsRecoverable(current)
    ) {
      await rm(path, { force: true });
    }
  }
}

/**
 * Lock paths whose leftover staging files this process has already reclaimed.
 *
 * Reclaiming lists the whole shared preferences directory, which holds one
 * file per session that ever stored a preference, and it ran on every write
 * (two per Bash tool call). A leftover staging file only ever comes from a
 * writer that died mid-publication and never blocks a lock, so it is reclaimed
 * on this process's first lock of a path and again whenever the lock is
 * contended (efficiency item 2006, B-2). Lock acquisition, recovery and
 * durability are unchanged. Bounded: cleared when full.
 */
const reclaimedLockPaths = new Set<string>();
const MAX_RECLAIMED_LOCK_PATHS = 4_096;

async function reclaimOwnerStagingFilesOnce(lockPath: string): Promise<void> {
  if (reclaimedLockPaths.has(lockPath)) return;
  await reclaimOwnerStagingFiles(lockPath);
  if (reclaimedLockPaths.size >= MAX_RECLAIMED_LOCK_PATHS) reclaimedLockPaths.clear();
  reclaimedLockPaths.add(lockPath);
}

let stagingReclaims = 0;

/** Directory listings taken to reclaim staging files; a test counter. */
export function stagingReclaimsForTesting(): number {
  return stagingReclaims;
}

async function withPreferenceFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  await mkdir(claudeSessionPreferencesDir(), { recursive: true });
  const lockPath = `${path}.lock`;
  await reclaimOwnerStagingFilesOnce(lockPath);
  const startedAt = Date.now();
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let contended = false;
  while (!handle) {
    try {
      handle = await createOwnedFile(lockPath);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      if (!contended) {
        // Someone holds or left the lock: the moment a dead writer's staging
        // file is most likely, so look once per contended acquisition.
        contended = true;
        await reclaimOwnerStagingFiles(lockPath);
      }
      const lockSnapshot = await readLockSnapshot(lockPath);
      if (!lockSnapshot || (await recoverStaleLock(lockPath, lockSnapshot))) continue;
      if (Date.now() - startedAt >= preferenceLockTimeoutMs) {
        throw new PreferenceLockTimeoutError();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const acquiredLock = await handle.stat();
  const heartbeat = setInterval(() => {
    void handle?.utimes(new Date(), new Date()).catch(() => {});
  }, PREFERENCE_LOCK_HEARTBEAT_MS);
  heartbeat.unref?.();
  try {
    return await operation();
  } finally {
    clearInterval(heartbeat);
    await handle.close().catch(() => {});
    // A stale-lock recovery may have replaced this path while an old owner was
    // suspended. Never let that old owner unlink the replacement's live lock.
    try {
      const currentLock = await stat(lockPath);
      if (currentLock.dev === acquiredLock.dev && currentLock.ino === acquiredLock.ino) {
        await rm(lockPath, { force: true });
      }
    } catch {
      // The lock already disappeared or cannot be inspected; there is no safe
      // cleanup action left to take.
    }
  }
}

function parsePreferences(raw: string): SessionPreferences | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  if (
    Object.hasOwn(record, "clientSessionBridgeId") &&
    (typeof record.clientSessionBridgeId !== "string" ||
      !CLIENT_SESSION_BRIDGE_ID_PATTERN.test(record.clientSessionBridgeId))
  ) {
    return undefined;
  }
  if (Object.hasOwn(record, "planMode") && typeof record.planMode !== "boolean") {
    return undefined;
  }
  if (
    Object.hasOwn(record, "dispatchedRequestIds") &&
    !Array.isArray(record.dispatchedRequestIds)
  ) {
    return undefined;
  }
  const preferences: SessionPreferences = {};
  if (typeof record.clientSessionBridgeId === "string") {
    preferences.clientSessionBridgeId = record.clientSessionBridgeId;
  }
  if (typeof record.planMode === "boolean") preferences.planMode = record.planMode;
  // Any id this parse drops leaves the journal incomplete.
  let journalIntact = true;
  if (Array.isArray(record.dispatchedRequestIds)) {
    const unique = new Set<string>();
    for (const value of record.dispatchedRequestIds) {
      const normalized = typeof value === "string" ? value.trim() : "";
      if (typeof value === "string" && normalized.length > 0 && normalized.length <= 200) {
        unique.add(normalized);
      } else {
        journalIntact = false;
      }
    }
    if (unique.size > MAX_DISPATCHED_REQUEST_IDS) journalIntact = false;
    if (unique.size > 0) {
      preferences.dispatchedRequestIds = [...unique].slice(-MAX_DISPATCHED_REQUEST_IDS);
    }
  }
  if (record.dispatchJournalComplete === true && journalIntact) {
    preferences.dispatchJournalComplete = true;
  }
  if (Array.isArray(record.steerJournal)) {
    const journal: ClaudeSteerPreferenceEntry[] = [];
    for (const value of record.steerJournal) {
      const entry = parseSteerJournalEntry(value);
      if (entry) journal.push(entry);
    }
    if (journal.length > 0) {
      preferences.steerJournal = journal.slice(-MAX_STEER_JOURNAL_ENTRIES);
    }
  }
  if (Array.isArray(record.localTranscript)) {
    const overlay: ClaudeLocalTranscriptEntry[] = [];
    for (const value of record.localTranscript) {
      const entry = parseLocalTranscriptEntry(value);
      if (entry) overlay.push(entry);
    }
    if (overlay.length > 0) {
      preferences.localTranscript = overlay.slice(-MAX_LOCAL_TRANSCRIPT_ENTRIES);
    }
  }
  if (Array.isArray(record.shellTaskDetails)) {
    preferences.shellTaskDetails = record.shellTaskDetails
      .slice(-MAX_SHELL_TASK_DETAILS)
      .map(parseShellTaskDetails)
      .filter((entry): entry is ClaudeShellTaskDetails => entry !== undefined);
  }
  if (Array.isArray(record.workflowTaskDetails)) {
    preferences.workflowTaskDetails = boundWorkflowTaskDetails(
      record.workflowTaskDetails.slice(-MAX_WORKFLOW_TASK_DETAILS).flatMap((raw) => {
        const entry = parseWorkflowTaskDetails(raw);
        return entry ? [entry] : [];
      }),
    );
  }
  const turnInFlight = parseTurnInFlightMark(record.turnInFlight);
  if (turnInFlight) preferences.turnInFlight = turnInFlight;
  const turnFailure = parseTurnFailure(record.turnFailure);
  if (turnFailure) preferences.turnFailure = turnFailure;
  if (
    typeof record.writesLostAt === "string" &&
    record.writesLostAt.length <= 64 &&
    Number.isFinite(Date.parse(record.writesLostAt))
  ) {
    preferences.writesLostAt = record.writesLostAt;
  }
  return preferences;
}

function parseSteerJournalEntry(value: unknown): ClaudeSteerPreferenceEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const requestId = typeof record.requestId === "string" ? record.requestId.trim() : "";
  const inputDigest = typeof record.inputDigest === "string" ? record.inputDigest.trim() : "";
  const expectedRunId = typeof record.expectedRunId === "string" ? record.expectedRunId.trim() : "";
  const state = record.state;
  if (
    !requestId ||
    requestId.length > 200 ||
    !/^[a-f0-9]{64}$/.test(inputDigest) ||
    !expectedRunId ||
    expectedRunId.length > 512 ||
    (state !== "prepared" &&
      state !== "dispatched" &&
      state !== "absent" &&
      state !== "unknown" &&
      state !== "capacity-exceeded") ||
    typeof record.createdAt !== "number" ||
    !Number.isFinite(record.createdAt)
  ) {
    return undefined;
  }
  return {
    requestId,
    ...(typeof record.inputUuid === "string" && /^[0-9a-f-]{36}$/.test(record.inputUuid)
      ? { inputUuid: record.inputUuid }
      : {}),
    ...(typeof record.nextInputUuid === "string" && /^[0-9a-f-]{36}$/.test(record.nextInputUuid)
      ? { nextInputUuid: record.nextInputUuid }
      : {}),
    inputDigest,
    expectedRunId,
    state,
    createdAt: record.createdAt,
    ...(record.reading === "waiting" ||
    record.reading === "read" ||
    record.reading === "unread" ||
    record.reading === "unknown"
      ? { reading: record.reading }
      : {}),
    ...(Number.isSafeInteger(record.rolloutOffset) && (record.rolloutOffset as number) >= 0
      ? { rolloutOffset: record.rolloutOffset as number }
      : {}),
    ...(record.interrupted === true ? { interrupted: true as const } : {}),
  };
}

function parseLocalTranscriptEntry(value: unknown): ClaudeLocalTranscriptEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const role = record.role;
  const content = typeof record.content === "string" ? record.content : "";
  const createdAt = typeof record.createdAt === "string" ? record.createdAt : "";
  if (
    !id ||
    id.length > 200 ||
    (role !== "user" && role !== "assistant") ||
    !content ||
    content.length > 16_384 ||
    !createdAt
  ) {
    return undefined;
  }
  return { id, role, content, createdAt };
}

/**
 * A preferences file that exists but cannot be trusted must not silently
 * disable plan mode. Plan mode is the restrictive permission state, so it is
 * the safe fallback for corruption, unreadable metadata, and version-skewed
 * non-object payloads.
 */
const FAIL_CLOSED_PREFERENCES: Readonly<SessionPreferences> = {
  planMode: true,
};

function unavailablePreferences(): SessionPreferences {
  const preferences: SessionPreferences = { ...FAIL_CLOSED_PREFERENCES };
  Object.defineProperty(preferences, UNAVAILABLE_PREFERENCES, {
    value: true,
  });
  return preferences;
}

/** Whether the file existed but its permission/journal contents were unknown. */
export function sessionPreferencesUnavailable(
  preferences: SessionPreferences | undefined,
): boolean {
  return (
    preferences !== undefined &&
    (
      preferences as SessionPreferences & {
        [UNAVAILABLE_PREFERENCES]?: boolean;
      }
    )[UNAVAILABLE_PREFERENCES] === true
  );
}

/**
 * Read a session's stored preferences. A genuinely missing file means the user
 * has never stored a preference. Any other read or parse failure fails closed
 * to plan mode so damaged metadata cannot widen tool permissions.
 */
export async function readSessionPreferences(
  sdkSessionId: string,
): Promise<SessionPreferences | undefined> {
  const path = preferencesPath(sdkSessionId);
  if (!path) return undefined;
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    return unavailablePreferences();
  }
  return parsePreferences(raw) ?? unavailablePreferences();
}

async function writePreferencesFile(path: string, preferences: SessionPreferences): Promise<void> {
  // Callers hold the preference lock. Clearing the last transient field must
  // remove the empty row without racing a concurrent real preference write.
  if (Object.values(preferences).every((value) => value === undefined)) {
    await rm(path, { force: true });
    return;
  }
  await mkdir(claudeSessionPreferencesDir(), { recursive: true });
  // Written via rename so a crash mid-write leaves either the old file or the
  // new one, never a truncated document the reader would treat as "never set".
  const tempPath = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(preferences)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
    });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Merge `update` into the stored preferences for a session.
 *
 * A merge rather than a replace so a future second preference cannot be erased
 * by a caller that only knows about plan mode. Rejections propagate; callers
 * that treat durability as best-effort catch and log.
 *
 * A function is given what the file holds, read under the lock, for an update
 * that depends on it.
 */
export async function updateSessionPreferences(
  sdkSessionId: string,
  change: SessionPreferences | ((stored: Readonly<SessionPreferences>) => SessionPreferences),
): Promise<void> {
  const writeKey = normalizedSessionId(sdkSessionId);
  const path = preferencesPath(sdkSessionId);
  if (!writeKey || !path) return;
  const previous = pendingWrites.get(writeKey) ?? Promise.resolve();
  // Chained regardless of the previous write's outcome; one failed write must
  // not wedge every later one.
  const write = previous
    .catch(() => {})
    .then(async () => {
      await withPreferenceFileLock(path, async () => {
        const existing = (await readSessionPreferences(sdkSessionId)) ?? {};
        if (sessionPreferencesUnavailable(existing)) {
          throw new Error(
            "Session preferences are unreadable; refusing to overwrite the durable prompt journal",
          );
        }
        const update = typeof change === "function" ? change(existing) : change;
        const next = { ...existing, ...update };
        if (update.shellTaskDetails) {
          const details = new Map(
            existing.shellTaskDetails?.map((entry) => [entry.toolUseId, entry]),
          );
          for (const entry of update.shellTaskDetails) {
            const previous = details.get(entry.toolUseId);
            details.delete(entry.toolUseId);
            details.set(entry.toolUseId, { ...previous, ...entry });
          }
          next.shellTaskDetails = Array.from(details.values()).slice(-MAX_SHELL_TASK_DETAILS);
        }
        if (update.workflowTaskDetails) {
          const details = new Map(
            existing.workflowTaskDetails?.map((entry) => [entry.toolUseId, entry]),
          );
          for (const entry of update.workflowTaskDetails) {
            details.delete(entry.toolUseId);
            details.set(entry.toolUseId, entry);
          }
          next.workflowTaskDetails = boundWorkflowTaskDetails(Array.from(details.values()));
        }
        await writePreferencesFile(path, next);
      });
    });
  pendingWrites.set(writeKey, write);
  void write
    .finally(() => {
      if (pendingWrites.get(writeKey) === write) {
        pendingWrites.delete(writeKey);
      }
    })
    .catch(() => {
      // The caller observes the original rejection; this branch only settles
      // the promise returned by `finally`.
    });
  return write;
}

/**
 * Waits for every preference write and deletion in flight, whatever its
 * outcome. Tests call it between cases so a write one case started cannot land
 * in the next case's fixture.
 */
export async function settleSessionPreferenceWritesForTesting(): Promise<void> {
  while (pendingWrites.size > 0) await Promise.allSettled(pendingWrites.values());
}

/** Remove a session's preference file. Absent files are a no-op. */
export async function deleteSessionPreferences(sdkSessionId: string): Promise<void> {
  const writeKey = normalizedSessionId(sdkSessionId);
  const path = preferencesPath(sdkSessionId);
  if (!writeKey || !path) return;
  const previous = pendingWrites.get(writeKey) ?? Promise.resolve();
  const deletion = previous
    .catch(() => {})
    .then(() => withPreferenceFileLock(path, () => rm(path, { force: true })));
  pendingWrites.set(writeKey, deletion);
  void deletion
    .finally(() => {
      if (pendingWrites.get(writeKey) === deletion) {
        pendingWrites.delete(writeKey);
      }
    })
    .catch(() => {
      // The caller observes the original rejection; this branch only settles
      // the promise returned by `finally`.
    });
  return deletion;
}
