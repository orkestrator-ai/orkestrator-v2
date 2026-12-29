/**
 * Reading Codex's own on-disk state: rollout transcripts and the session index.
 *
 * `thread/list` / `thread/read` are the primary history source; this is the
 * documented fallback. It stays because legacy, archived, malformed and
 * partially-written rollouts are only visible on disk, and because a thread's
 * transcript is hydrated from its rollout when it is re-attached after being
 * detached.
 *
 * Metadata scans read only the **head** of each rollout — they touch every file on
 * disk, so full reads cost ~5.3GB of retained heap against a 1.6GB Codex home.
 * Full reads are reserved for hydrating one specific thread.
 */
import {
  redactRemoteShellCaller,
  redactRemoteShellPart,
} from "@orkestrator/protocol/remote-shell-redaction";
import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  acquireTranscriptSnapshot,
  forEachTranscriptBatch,
  readTranscriptHead,
  unreadableRolloutRecord,
  type TranscriptSnapshot,
  type UnreadableRolloutRecord,
} from "../transcript-cache.js";
import { readCachedChildTranscriptSummary } from "../transcript-queries.js";
import {
  buildFallbackSessionTitle,
  readPersistedSessionTitleEntries,
  type PersistedSessionTitle,
  type PersistedSessionTitleSource,
} from "../session-title-index.js";
import {
  type MessageRole,
  type NormalizedMessage,
  type NormalizedPart,
  type ToolState,
} from "../messages/types.js";
import { rawApplyPatchParts } from "../messages/apply-patch.js";
import { overlayCommandChanges, readCommandChanges } from "../sessions/command-changes.js";
import {
  readTypedPrompt,
  typedPromptFor,
  type TypedPromptRecord,
} from "../sessions/typed-prompts.js";
import { readTurnStops } from "../sessions/turn-stops.js";
import { ReplayTurnStops } from "./rollout-turn-stops.js";
import { stripPlanModePreamble } from "../prompts/slash-commands.js";
import { cellOutputText, codeModeCellOutcome } from "../sessions/refused-cell-tail.js";
import { isShellCallRecord, ShellCells } from "../shell-cells.js";
import {
  codeModeMcpCalleeKey,
  codeModeMcpCallees,
  codeModeMcpCallPart,
  parseCodeModeMcpCalls,
  ROLLOUT_MCP_TOOL_CALL_ITEM_TYPE,
  rolloutMcpToolCallParts,
} from "./code-mode-mcp-calls.js";
import {
  ROLLOUT_COMMAND_EXECUTION_ITEM_TYPE,
  rolloutCommandExecutionParts,
  ReplayCommandSettlement,
} from "./code-mode-commands.js";
import {
  isAuthoritativeAgentMessagePhase,
  visibleCommentaryText,
} from "../messages/agent-message.js";
import { extractAttachmentTags } from "../messages/attachment-tags.js";
import { stripCoordinatorContext } from "@orkestrator/protocol/coordinator";
import {
  isWithheldMachineOutput,
  MAX_STRUCTURED_OUTPUT_TURNS,
  type StructuredOutputTurnRecord,
} from "@orkestrator/protocol/structured-output";
import {
  applyTranscriptToolOutput,
  createCollaborationRecordFilter,
  deriveSubagentPartsFromChildSummaries,
  EMPTY_CHILD_TRANSCRIPT_SUMMARY,
  normalizeTranscriptToolArgs,
  parseSubAgentActivityRecords,
  resolveTranscriptToolOutputState,
  type ChildTranscriptSummary,
  type TranscriptReadStatus,
  type TranscriptRecord,
  type TranscriptSubagentPart,
} from "../subagent-transcript.js";
import {
  parentAgentPath,
  parseSpawnResult,
  requestedSpawnPath,
  validAgentPath,
} from "../subagent-spawn.js";
import { turnFailureText } from "../messages/turn-failure.js";
import {
  capacityRetryStartedText,
  parseCapacityRetryContinuation,
} from "../sessions/capacity-retry.js";
import { createLogger } from "@orkestrator/protocol/logger";
import { readSessionIndex } from "./session-index-cache.js";
import { mapWithConcurrency } from "./map-with-concurrency.js";
import { readSessionHeadFacts, type SessionHeadFacts } from "./session-head-memo.js";
import { moderatedTextPart, RolloutModerations } from "./rollout-moderation.js";

const log = createLogger("bridge.codex");

export interface PersistedSessionMeta {
  id: string;
  title?: string;
  titleSource?: "codex" | PersistedSessionTitleSource;
  updatedAt: string;
  cwd?: string;
  transcriptPath?: string;
  /** Present only for child rollouts; read from the bounded session header. */
  parentThreadId?: string;
  agentPath?: string;
}

export interface TranscriptCatalog {
  metas: PersistedSessionMeta[];
  metaByPath: Map<string, PersistedSessionMeta>;
  transcriptPathByThreadId: Map<string, string>;
}

export function getCodexHomeDir(): string {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

export function getWorkingDirectory(explicitCwd?: string): string {
  return explicitCwd || process.env.CWD || process.cwd();
}

async function walkJsonlFiles(dir: string): Promise<string[]> {
  let entries: Array<{ isDirectory(): boolean; isFile(): boolean; name: string }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    const absolutePath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkJsonlFiles(absolutePath)));
      continue;
    }

    if (entry.isFile() && absolutePath.endsWith(".jsonl")) {
      files.push(absolutePath);
    }
  }

  return files;
}

export async function listTranscriptPaths(codexHome = getCodexHomeDir()): Promise<string[]> {
  const searchRoots = [join(codexHome, "sessions"), join(codexHome, "archived_sessions")];
  return (await Promise.all(searchRoots.map((root) => walkJsonlFiles(root)))).flat();
}

/**
 * Either an already-materialized path snapshot or a lazy loader for one.
 *
 * The lazy form is what lets `findTranscriptPath` answer from its cache without
 * paying for a directory walk that would then be thrown away: the walk touches
 * every rollout under the Codex home (thousands of files), and this lookup runs
 * on every render tick of a streaming turn.
 */
export type TranscriptPathSource = readonly string[] | (() => Promise<readonly string[]>);

interface CachedTranscriptPath {
  path: string | null;
  checkedAt: number;
}

/**
 * threadId → rollout path, keyed by Codex home so a changed `CODEX_HOME` cannot
 * serve paths from another store. Positive entries are revalidated with a stat —
 * a rollout is never renamed while in use, so existence is sufficient. Negative
 * entries expire quickly: a freshly spawned thread's rollout appears on disk
 * moments after the miss.
 */
const cachedTranscriptPaths = new Map<string, CachedTranscriptPath>();
export const TRANSCRIPT_PATH_NEGATIVE_TTL_MS = 5_000;
export const MAX_CACHED_TRANSCRIPT_PATHS = 4_096;

interface TranscriptPathCacheLimits {
  negativeTtlMs: number;
  maxEntries: number;
}

const DEFAULT_PATH_CACHE_LIMITS: TranscriptPathCacheLimits = {
  negativeTtlMs: TRANSCRIPT_PATH_NEGATIVE_TTL_MS,
  maxEntries: MAX_CACHED_TRANSCRIPT_PATHS,
};

let pathCacheLimits: TranscriptPathCacheLimits = DEFAULT_PATH_CACHE_LIMITS;

export function setTranscriptPathCacheLimitsForTesting(
  overrides?: Partial<TranscriptPathCacheLimits>,
): void {
  pathCacheLimits = { ...DEFAULT_PATH_CACHE_LIMITS, ...overrides };
}

/**
 * The NUL separator is written as an escape on purpose: a raw NUL byte in the
 * source makes git classify this file as binary, which costs every future
 * diff, blame and merge on it.
 */
function transcriptPathCacheKey(threadId: string): string {
  return `${getCodexHomeDir()}\u0000${threadId}`;
}

function rememberTranscriptPath(threadId: string, path: string | null): void {
  const key = transcriptPathCacheKey(threadId);
  cachedTranscriptPaths.delete(key);
  cachedTranscriptPaths.set(key, { path, checkedAt: Date.now() });
  while (cachedTranscriptPaths.size > pathCacheLimits.maxEntries) {
    const oldest = cachedTranscriptPaths.keys().next().value;
    if (oldest === undefined) break;
    cachedTranscriptPaths.delete(oldest);
  }
}

export function clearTranscriptPathCache(): void {
  cachedTranscriptPaths.clear();
}

export function getTranscriptPathCacheStats(): { entries: number } {
  return { entries: cachedTranscriptPaths.size };
}

/**
 * Picks the rollout belonging to `threadId` from a path listing.
 *
 * A bare `includes` is ambiguous: Codex names rollouts `rollout-<ts>-<id>.jsonl`,
 * so searching for `thread-1` also matches `thread-10`'s file and whichever the
 * directory walk happened to yield first wins. Prefer a boundary-anchored match
 * — the stem is the id, or ends with `-<id>` — and only fall back to the loose
 * containment check for filename shapes neither this code nor Codex produces.
 */
function selectTranscriptPath(paths: readonly string[], threadId: string): string | null {
  const anchored = paths
    .filter((file) => {
      const stem = basename(file).replace(/\.jsonl$/, "");
      return stem === threadId || stem.endsWith(`-${threadId}`) || stem.includes(`-${threadId}_`);
    })
    .sort((a, b) => basename(b, ".jsonl").localeCompare(basename(a, ".jsonl")));
  return anchored[0] ?? paths.find((file) => file.includes(threadId)) ?? null;
}

export async function findTranscriptPath(
  threadId: string,
  transcriptPaths?: TranscriptPathSource,
  options?: { allowNegativeCache?: boolean },
): Promise<string | null> {
  // An explicit snapshot is authoritative for this call; do not cache results
  // derived from it, since the caller may have scoped or filtered the listing.
  if (typeof transcriptPaths === "object") {
    return selectTranscriptPath(transcriptPaths, threadId);
  }

  const key = transcriptPathCacheKey(threadId);
  const cached = cachedTranscriptPaths.get(key);
  if (cached) {
    if (cached.path !== null) {
      try {
        await stat(cached.path);
        return cached.path;
      } catch {
        cachedTranscriptPaths.delete(key);
      }
    } else if (
      options?.allowNegativeCache !== false &&
      Date.now() - cached.checkedAt < pathCacheLimits.negativeTtlMs
    ) {
      // Callers resolving one specific thread opt out: the rollout is written by
      // the app-server child asynchronously after this process asks for the
      // thread, so a miss cached moments ago says nothing about whether the file
      // exists now. Re-listing on a miss is cheap; serving a stale miss is not.
      return null;
    }
  }

  const paths = transcriptPaths ? await transcriptPaths() : await listTranscriptPaths();
  const found = selectTranscriptPath(paths, threadId);
  rememberTranscriptPath(threadId, found);
  return found;
}

/**
 * Builds a session-list entry from a rollout.
 *
 * Reads only the **head** of the file. Everything needed — `session_meta` and the
 * first user message — sits at the start, but this function is called for every
 * rollout on disk, so reading them in full loaded the entire Codex history into
 * memory: measured at ~5.3GB of heap for a 1.6GB store, retained for the life of
 * the bridge. Full reads are reserved for hydrating one specific thread.
 */
export async function getSessionMetaFromTranscriptPath(
  transcriptPath: string,
  fallbackTitle?: string,
  fallbackUpdatedAt?: string,
): Promise<PersistedSessionMeta | null> {
  const facts = await readSessionHeadFacts(transcriptPath, readSessionHeadFactsUncached);
  if (!facts) return null;
  return {
    id: facts.id,
    title: fallbackTitle ?? facts.transcriptTitle,
    titleSource: fallbackTitle ? "codex" : facts.transcriptTitle ? "prompt" : undefined,
    updatedAt: facts.timestamp ?? fallbackUpdatedAt ?? new Date().toISOString(),
    cwd: facts.cwd,
    transcriptPath,
    ...(facts.parentThreadId ? { parentThreadId: facts.parentThreadId } : {}),
    ...(facts.agentPath ? { agentPath: facts.agentPath } : {}),
  };
}

/** Reads only the head; memoised per file by `readSessionHeadFacts`. */
async function readSessionHeadFactsUncached(
  transcriptPath: string,
): Promise<SessionHeadFacts | null | undefined> {
  const head = await readTranscriptHead(transcriptPath);
  if (!head) return undefined;
  const sessionMetaRecord = head.records.find((record) => record.type === "session_meta");

  if (!sessionMetaRecord?.payload) {
    return null;
  }

  const payload = sessionMetaRecord.payload;
  const id = typeof payload.id === "string" && payload.id.length > 0 ? payload.id : null;

  if (!id) {
    return null;
  }

  let firstUserText: string | null = null;
  for (const record of head.records) {
    if (
      record.type !== "response_item" ||
      record.payload?.type !== "message" ||
      record.payload?.role !== "user"
    ) {
      continue;
    }
    firstUserText = extractPersistedMessageText(record.payload.content, "user");
    if (firstUserText) break;
  }
  const transcriptTitle = firstUserText ? buildFallbackSessionTitle(firstUserText) : undefined;
  const source = payload.source;
  const threadSpawn =
    source && typeof source === "object" && !Array.isArray(source)
      ? (source as { subagent?: { thread_spawn?: Record<string, unknown> } }).subagent?.thread_spawn
      : undefined;
  const parentThreadId =
    typeof threadSpawn?.parent_thread_id === "string" &&
    threadSpawn.parent_thread_id.length > 0 &&
    threadSpawn.parent_thread_id.length <= 512
      ? threadSpawn.parent_thread_id
      : undefined;
  const agentPath = validAgentPath(threadSpawn?.agent_path) ? threadSpawn.agent_path : undefined;

  return {
    id,
    ...(transcriptTitle ? { transcriptTitle } : {}),
    ...(typeof payload.timestamp === "string" ? { timestamp: payload.timestamp } : {}),
    ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(agentPath ? { agentPath } : {}),
  };
}

/**
 * Short-lived cache for the whole-home catalog scan.
 *
 * `/session/list` polls and rapid re-attaches both rebuild the catalog, and each
 * rebuild walks the directories and stats **every** rollout on disk (a head is
 * read again only for a file that changed, `session-head-memo.ts`). A few
 * seconds of reuse removes that cost without letting the listing go stale: the
 * runtime invalidates it whenever this process creates, resumes, or forks a
 * thread, and the TTL covers rollouts written by anything else.
 *
 * Keyed by Codex home so a changed `CODEX_HOME` can never serve another store's
 * catalog. The promise is cached (not the value) so concurrent callers share one
 * scan; a rejected scan is evicted immediately rather than pinned for the TTL.
 */
export const TRANSCRIPT_CATALOG_TTL_MS = 2_000;
export const MAX_PERSISTED_CHILD_PATH_LOOKUPS = 128;

interface CachedTranscriptCatalog {
  codexHome: string;
  /** Undefined while the shared scan is still in flight. */
  settledAt?: number;
  catalog: Promise<TranscriptCatalog>;
}

let cachedTranscriptCatalog: CachedTranscriptCatalog | null = null;
let catalogTtlMs = TRANSCRIPT_CATALOG_TTL_MS;
let catalogNow = Date.now;
let catalogInvalidations = 0;
let transcriptCatalogBuilder: () => Promise<TranscriptCatalog> = () => buildTranscriptCatalog();

export function setTranscriptCatalogTtlForTesting(ttlMs?: number): void {
  catalogTtlMs = ttlMs ?? TRANSCRIPT_CATALOG_TTL_MS;
}

export function setTranscriptCatalogNowForTesting(now?: () => number): void {
  catalogNow = now ?? Date.now;
}

export function setTranscriptCatalogBuilderForTesting(
  builder?: () => Promise<TranscriptCatalog>,
): void {
  transcriptCatalogBuilder = builder ?? (() => buildTranscriptCatalog());
}

export function invalidateTranscriptCatalogCache(): void {
  cachedTranscriptCatalog = null;
  catalogInvalidations += 1;
}

export function getTranscriptCatalogInvalidationCountForTesting(): number {
  return catalogInvalidations;
}

/**
 * Mirrors how {@link getPersistedSessionMeta} resolves a thread against a
 * catalog, so "the cache can answer for this thread" and "the cache will answer
 * for this thread" cannot drift apart.
 */
function catalogKnowsThread(catalog: TranscriptCatalog, threadId: string): boolean {
  return (
    catalog.transcriptPathByThreadId.has(threadId) ||
    selectTranscriptPath(
      catalog.metas.flatMap((meta) => meta.transcriptPath ?? []),
      threadId,
    ) !== null
  );
}

/**
 * @param mustContainThreadId When set, a cached catalog that does not already
 *   know this thread is treated as stale and rescanned. A cache may only ever
 *   accelerate a *hit*: rollouts are written by the app-server child after this
 *   process asks for the thread, so answering "no such rollout" from a scan
 *   taken seconds ago hands the caller an empty transcript for a session that
 *   has history. Re-scanning on a miss is the rare path; hits stay free.
 */
async function buildTranscriptCatalogCached(
  mustContainThreadId?: string,
): Promise<TranscriptCatalog> {
  const codexHome = getCodexHomeDir();
  const cached = cachedTranscriptCatalog;
  if (
    cached &&
    cached.codexHome === codexHome &&
    (cached.settledAt === undefined || catalogNow() - cached.settledAt < catalogTtlMs)
  ) {
    if (mustContainThreadId === undefined) return cached.catalog;
    const settled = await cached.catalog.catch(() => null);
    if (settled && catalogKnowsThread(settled, mustContainThreadId)) {
      return cached.catalog;
    }
    // Fall through and rescan: this entry cannot answer for the thread asked
    // about, and only a fresh scan can distinguish "not written yet" from
    // "written since this catalog was taken".
    if (cachedTranscriptCatalog === cached) cachedTranscriptCatalog = null;
  }

  const catalog = transcriptCatalogBuilder();
  const entry: CachedTranscriptCatalog = { codexHome, catalog };
  cachedTranscriptCatalog = entry;
  catalog.then(
    () => {
      // Start the freshness window only after the expensive scan is complete.
      // Any number of callers continue sharing the promise while it is pending.
      entry.settledAt = catalogNow();
    },
    () => {
      if (cachedTranscriptCatalog === entry) cachedTranscriptCatalog = null;
    },
  );
  return catalog;
}

/** Test seam for pending-scan coalescing and TTL semantics. */
export function buildTranscriptCatalogCachedForTesting(
  mustContainThreadId?: string,
): Promise<TranscriptCatalog> {
  return buildTranscriptCatalogCached(mustContainThreadId);
}

/** Rollout heads read at once while building the catalog. */
export const TRANSCRIPT_CATALOG_HEAD_CONCURRENCY = 8;

export async function buildTranscriptCatalog(): Promise<TranscriptCatalog> {
  const metas: PersistedSessionMeta[] = [];
  const metaByPath = new Map<string, PersistedSessionMeta>();
  const transcriptPathByThreadId = new Map<string, string>();

  for (const root of [
    join(getCodexHomeDir(), "sessions"),
    join(getCodexHomeDir(), "archived_sessions"),
  ]) {
    const files = await walkJsonlFiles(root);
    // Read with bounded concurrency, then fold in walk order, so which path
    // wins for a thread does not depend on which read finished first.
    const read: Array<PersistedSessionMeta | null> = Array.from(
      { length: files.length },
      () => null,
    );
    await mapWithConcurrency(
      files.map((transcriptPath, index) => ({ transcriptPath, index })),
      TRANSCRIPT_CATALOG_HEAD_CONCURRENCY,
      async ({ transcriptPath, index }) => {
        read[index] = await getSessionMetaFromTranscriptPath(transcriptPath);
      },
    );
    for (const [index, transcriptPath] of files.entries()) {
      const meta = read[index];
      if (!meta) {
        continue;
      }

      metas.push(meta);
      metaByPath.set(transcriptPath, meta);

      const fileThreadId = basename(transcriptPath, ".jsonl");
      if (!transcriptPathByThreadId.has(fileThreadId)) {
        transcriptPathByThreadId.set(fileThreadId, transcriptPath);
      }
      const previous = transcriptPathByThreadId.get(meta.id);
      if (
        !previous ||
        basename(transcriptPath, ".jsonl").localeCompare(basename(previous, ".jsonl")) > 0
      ) {
        transcriptPathByThreadId.set(meta.id, transcriptPath);
      }
    }
  }

  return {
    metas,
    metaByPath,
    transcriptPathByThreadId,
  };
}

/**
 * Resolve child paths after a bridge restart from bounded rollout headers.
 * A conflicting path is retained as ambiguous (`null`) instead of depending on
 * filesystem enumeration order. The shared catalog keeps this to one cached
 * scan for the whole render probe.
 */
export async function resolvePersistedChildThreadIds(
  parentThreadId: string,
  requestedPaths: readonly string[],
): Promise<ReadonlyMap<string, string | null>> {
  if (requestedPaths.length === 0) return new Map();
  const requested = new Set(requestedPaths.slice(0, MAX_PERSISTED_CHILD_PATH_LOOKUPS));
  const resolved = new Map<string, string | null>();
  const catalog = await buildTranscriptCatalogCached();
  for (const meta of catalog.metas) {
    const path = meta.agentPath;
    if (meta.parentThreadId !== parentThreadId || !path || !requested.has(path)) continue;
    const previous = resolved.get(path);
    resolved.set(path, previous === undefined || previous === meta.id ? meta.id : null);
  }
  return resolved;
}

function normalizedSubagentPart(part: TranscriptSubagentPart): NormalizedPart {
  return {
    type: "subagent",
    content: part.content,
    subagentId: part.subagentId,
    subagentName: part.subagentName,
    subagentRole: part.subagentRole,
    subagentPrompt: part.subagentPrompt,
    subagentActions: part.subagentActions,
    subagentActionCount: part.subagentActionCount,
    ...(part.subagentModelId ? { subagentModelId: part.subagentModelId } : {}),
    ...(part.subagentReasoningEffort
      ? { subagentReasoningEffort: part.subagentReasoningEffort }
      : {}),
    ...(part.createdAt ? { createdAt: part.createdAt } : {}),
    ...(part.toolDurationMs !== undefined ? { toolDurationMs: part.toolDurationMs } : {}),
    toolState: part.toolState,
  };
}

/** Hard bounds for full child-rollout reads during one persisted hydration. */
export const MAX_PERSISTED_SUBAGENT_TRANSCRIPTS = 32;
export const MAX_CONCURRENT_PERSISTED_SUBAGENT_READS = 4;

export interface PersistedSubagentHydrationDependencies {
  resolveChildPaths: typeof resolvePersistedChildThreadIds;
  createTranscriptMetaLoader: typeof createSharedTranscriptMetaLoader;
  /** A child rollout folded over its whole history (incrementally cached). */
  readChildSummary: (path: string) => Promise<ChildTranscriptSummary>;
}

/**
 * Rebuild rich child cards for a persisted parent rollout.
 *
 * `records` need only be the parent's collaboration records
 * (`createCollaborationRecordFilter`); the full rollout gives the same result.
 */
export async function hydratePersistedSubagentParts(
  parentThreadId: string,
  records: readonly TranscriptRecord[],
  dependencies: PersistedSubagentHydrationDependencies = {
    resolveChildPaths: resolvePersistedChildThreadIds,
    createTranscriptMetaLoader: createSharedTranscriptMetaLoader,
    readChildSummary: readCachedChildTranscriptSummary,
  },
): Promise<Map<string, NormalizedPart>> {
  const spawnCallIds: string[] = [];
  const agentPathByCallId = new Map<string, string>();
  const resolvedAgentIdByCallId = new Map<string, string>();
  const failedSpawnCallIds = new Set<string>();
  const parentPath = parentAgentPath(records);

  for (const record of records) {
    if (record.type !== "response_item" || !record.payload) continue;
    const callId = asNonEmptyString(record.payload.call_id);
    if (!callId) continue;
    if (record.payload.type === "function_call" && record.payload.name === "spawn_agent") {
      spawnCallIds.push(callId);
      const path = requestedSpawnPath(record, parentPath);
      if (path) agentPathByCallId.set(callId, path);
      continue;
    }
    if (record.payload.type !== "function_call_output") continue;
    const result = parseSpawnResult(record.payload.output);
    if (result.failed) {
      failedSpawnCallIds.add(callId);
      resolvedAgentIdByCallId.delete(callId);
      continue;
    }
    if (result.agentId) resolvedAgentIdByCallId.set(callId, result.agentId);
    if (result.agentPath) agentPathByCallId.set(callId, result.agentPath);
  }

  if (spawnCallIds.length === 0) return new Map();

  for (const activity of parseSubAgentActivityRecords(records)) {
    if (!resolvedAgentIdByCallId.has(activity.callId)) {
      resolvedAgentIdByCallId.set(activity.callId, activity.agentThreadId);
    }
  }

  const unresolvedPaths = new Set<string>();
  for (const callId of spawnCallIds) {
    if (!failedSpawnCallIds.has(callId) && !resolvedAgentIdByCallId.has(callId)) {
      const path = agentPathByCallId.get(callId);
      if (path) unresolvedPaths.add(path);
    }
  }
  const persisted = await dependencies.resolveChildPaths(parentThreadId, [...unresolvedPaths]);
  for (const callId of spawnCallIds) {
    if (failedSpawnCallIds.has(callId) || resolvedAgentIdByCallId.has(callId)) continue;
    const path = agentPathByCallId.get(callId);
    const agentId = path ? persisted.get(path) : undefined;
    if (agentId) resolvedAgentIdByCallId.set(callId, agentId);
  }

  // Prefer recent children. Older resolved launches degrade to their generic
  // persisted tool card, keeping full-rollout I/O bounded for long sessions.
  const agentIdsToHydrate: string[] = [];
  const selectedAgentIds = new Set<string>();
  for (let index = spawnCallIds.length - 1; index >= 0; index -= 1) {
    const agentId = resolvedAgentIdByCallId.get(spawnCallIds[index]!);
    if (!agentId || selectedAgentIds.has(agentId)) continue;
    selectedAgentIds.add(agentId);
    agentIdsToHydrate.push(agentId);
    if (agentIdsToHydrate.length >= MAX_PERSISTED_SUBAGENT_TRANSCRIPTS) break;
  }
  agentIdsToHydrate.reverse();

  const childSummaryByAgentId = new Map<string, ChildTranscriptSummary>();
  const loadMeta = dependencies.createTranscriptMetaLoader();
  await mapWithConcurrency(
    agentIdsToHydrate,
    MAX_CONCURRENT_PERSISTED_SUBAGENT_READS,
    async (agentId) => {
      const childMeta = await loadMeta(agentId);
      const childSummary = childMeta?.transcriptPath
        ? await dependencies.readChildSummary(childMeta.transcriptPath)
        : EMPTY_CHILD_TRANSCRIPT_SUMMARY;
      childSummaryByAgentId.set(agentId, childSummary);
    },
  );

  const parts = deriveSubagentPartsFromChildSummaries(
    records,
    childSummaryByAgentId,
    resolvedAgentIdByCallId,
  );
  return new Map(
    spawnCallIds.flatMap((callId, index) => {
      const resolvedAgentId = resolvedAgentIdByCallId.get(callId);
      if (
        resolvedAgentId &&
        !failedSpawnCallIds.has(callId) &&
        !selectedAgentIds.has(resolvedAgentId)
      )
        return [];
      const part = parts[index];
      return part ? [[callId, normalizedSubagentPart(part)] as const] : [];
    }),
  );
}

export async function getPersistedSessionMeta(
  threadId: string,
  fallbackTitle?: string,
  fallbackUpdatedAt?: string,
  transcriptCatalog?: TranscriptCatalog,
  transcriptPaths?: TranscriptPathSource,
): Promise<PersistedSessionMeta | null> {
  const transcriptPath = transcriptCatalog
    ? (transcriptCatalog.transcriptPathByThreadId.get(threadId) ??
      selectTranscriptPath(
        transcriptCatalog.metas.flatMap((meta) => meta.transcriptPath ?? []),
        threadId,
      ))
    : await findTranscriptPath(threadId, transcriptPaths);
  if (!transcriptPath) {
    return fallbackUpdatedAt
      ? {
          id: threadId,
          title: fallbackTitle,
          titleSource: fallbackTitle ? "codex" : undefined,
          updatedAt: fallbackUpdatedAt,
        }
      : null;
  }

  const cachedMeta = transcriptCatalog?.metaByPath.get(transcriptPath);
  const meta = cachedMeta
    ? {
        ...cachedMeta,
        title: fallbackTitle ?? cachedMeta.title,
        titleSource: fallbackTitle ? ("codex" as const) : cachedMeta.titleSource,
        updatedAt: cachedMeta.updatedAt || fallbackUpdatedAt || new Date().toISOString(),
      }
    : await getSessionMetaFromTranscriptPath(transcriptPath, fallbackTitle, fallbackUpdatedAt);
  if (!meta) {
    return {
      id: threadId,
      title: fallbackTitle,
      titleSource: fallbackTitle ? "codex" : undefined,
      updatedAt: fallbackUpdatedAt || new Date().toISOString(),
      transcriptPath,
    };
  }

  if (meta.id !== threadId) {
    meta.id = threadId;
  }

  return meta;
}

export function createSharedTranscriptMetaLoader(
  loadPaths: () => Promise<string[]> = listTranscriptPaths,
  loadMeta: (
    threadId: string,
    transcriptPaths: () => Promise<readonly string[]>,
  ) => Promise<PersistedSessionMeta | null> = (threadId, transcriptPaths) =>
    getPersistedSessionMeta(threadId, undefined, undefined, undefined, transcriptPaths),
): (threadId: string) => Promise<PersistedSessionMeta | null> {
  // Lazy on purpose: when every requested thread answers from the path cache,
  // the directory walk never happens at all. The promise is still shared, so
  // concurrent misses within one load pay for at most one walk.
  let transcriptPathsPromise: Promise<string[]> | undefined;
  const listPathsOnce = () => (transcriptPathsPromise ??= loadPaths());
  return async (threadId) => loadMeta(threadId, listPathsOnce);
}

export interface PersistedSessionListing {
  sessions: PersistedSessionMeta[];
  /**
   * The generated-title index this listing already read and parsed, exposed so a
   * caller that also needs it does not read and line-parse the file a second
   * time per request.
   */
  generatedTitles: Map<string, PersistedSessionTitle>;
}

export async function listPersistedSessionsForCwd(
  cwd: string,
  options?: { mustContainThreadId?: string },
): Promise<PersistedSessionMeta[]> {
  return (await listPersistedSessionsWithTitlesForCwd(cwd, options)).sessions;
}

export async function listPersistedSessionsWithTitlesForCwd(
  cwd: string,
  options?: { mustContainThreadId?: string },
): Promise<PersistedSessionListing> {
  const index = await readSessionIndex(sessionIndexPath());
  const sessions = new Map<string, PersistedSessionMeta>();
  const transcriptCatalog = await buildTranscriptCatalogCached(options?.mustContainThreadId);

  // Every line in file order, not just the last per id: a later line whose
  // meta resolves to nothing leaves an earlier line's meta in place.
  for (const entry of index.entries()) {
    if (!entry.id) continue;

    const meta = await getPersistedSessionMeta(
      entry.id,
      entry.threadName,
      entry.updatedAt,
      transcriptCatalog,
    );

    if (!meta || meta.cwd !== cwd) {
      continue;
    }

    sessions.set(meta.id, meta);
  }

  // Active sessions can exist on disk before Codex appends them to session_index.jsonl,
  // so scan transcript files directly and merge any missing matches for this cwd.
  for (const meta of transcriptCatalog.metas) {
    if (meta.cwd !== cwd) {
      continue;
    }
    mergePersistedSessionMeta(sessions, meta);
  }

  const generatedTitles = await readPersistedSessionTitleEntries(getCodexHomeDir());
  for (const session of sessions.values()) {
    const generatedTitle = generatedTitles.get(session.id);
    if (generatedTitle && session.titleSource !== "codex") {
      session.title = generatedTitle.title;
      session.titleSource = generatedTitle.source;
    }
  }

  return {
    sessions: Array.from(sessions.values()).sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    ),
    generatedTitles,
  };
}

export function mergePersistedSessionMeta(
  sessionsById: Map<string, PersistedSessionMeta>,
  meta: PersistedSessionMeta,
): void {
  const indexed = sessionsById.get(meta.id);
  if (!indexed) {
    sessionsById.set(meta.id, { ...meta });
    return;
  }

  if (new Date(meta.updatedAt).getTime() > new Date(indexed.updatedAt).getTime()) {
    indexed.updatedAt = meta.updatedAt;
  }
}

/**
 * Blocks Codex writes into the conversation as user messages of its own: the
 * cwd, sandbox and shell (`environment_context`), a skill's instructions after
 * the `$name` prompt that invoked it, the note after an interrupt (a developer
 * message since 0.164.0, a user one before), a finished sub-agent's report and
 * a TUI `!` command. The live tab never shows them. The tag set is the one in
 * the pinned 0.164.0 binary. Only a block framed by its own open and close
 * tags matches, so a user's text that starts with a tag is kept.
 */
const CODEX_CONTEXT_FRAGMENTS: ReadonlyArray<readonly [open: string, close: string]> = [
  ["<environment_context>", "</environment_context>"],
  ["<skill>", "</skill>"],
  ["<turn_aborted>", "</turn_aborted>"],
  ["<subagent_notification>", "</subagent_notification>"],
  ["<user_shell_command>", "</user_shell_command>"],
];

function isSyntheticPersistedUserText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("# AGENTS.md instructions for ") ||
    // Codex 0.162 drops the path from the heading when it injects only the
    // user's global instructions.
    /^# AGENTS\.md instructions[ \t]*\n\s*<INSTRUCTIONS>/.test(trimmed) ||
    CODEX_CONTEXT_FRAGMENTS.some(
      ([open, close]) => trimmed.startsWith(open) && trimmed.endsWith(close),
    ) ||
    trimmed.startsWith(
      "<recommended_plugins>\nHere is a list of plugins that are available but not installed.",
    )
  );
}

/**
 * Split a persisted message into its display text and any attachments it
 * referenced.
 *
 * `input_image` items are deliberately not read here. Codex persists them as
 * inline base64 data URLs, so a single screenshot is megabytes that would then
 * be replayed to every subscriber on every rehydration. The bridge writes a
 * bounded `<attached-files source="orkestrator">` marker into the prompt text
 * for exactly this reason, and that marker is what rebuilds the attachment
 * rows. An unqualified block is text the user wrote and is left alone.
 *
 * A user message shows what the live row showed: the plan-mode preamble the
 * bridge wrapped it in is stripped exactly, and `typedPrompt`, given the
 * joined text as sent, answers the typed form of a prompt the bridge rewrote
 * (a command or a recovered-context turn). Without an answer, the sent text
 * is shown, which is all a thread from another client has.
 */
export function extractPersistedMessageContent(
  content: unknown,
  role: MessageRole,
  options: { typedPrompt?: (sentText: string) => string | undefined } = {},
): { text: string; attachments: NormalizedPart[] } | null {
  if (!Array.isArray(content)) {
    return null;
  }

  const key = role === "assistant" ? "output_text" : "input_text";
  const segments = content
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const record = item as Record<string, unknown>;
      return record.type === key && typeof record.text === "string" ? record.text : null;
    })
    .filter((segment): segment is string => typeof segment === "string");

  if (segments.length === 0) {
    return null;
  }

  const joined = segments.join("\n").trim();
  if (!joined) {
    return null;
  }

  const { text, parts } =
    role === "user"
      ? extractAttachmentTags(stripCoordinatorContext(stripPlanModePreamble(joined)))
      : { text: joined, parts: [] as NormalizedPart[] };

  // Codex persists one bridge text item followed by image framing segments
  // (and input_image data, or a preparation-error segment). The digest covers
  // the original text item. Try that item only when all remaining text is
  // balanced image framing and the bridge's attachment marker is present.
  let imageFraming = false;
  let insideImage = false;
  let onlyImageFraming = segments.length > 1 && parts.length > 0;
  for (const segment of segments.slice(1)) {
    if (!insideImage) {
      if (!/^<image name=\[Image #\d+\](?: [^\n>]*)?>$/.test(segment.trim())) {
        onlyImageFraming = false;
        break;
      }
      insideImage = true;
      imageFraming = true;
    } else if (segment.trim() === "</image>") {
      insideImage = false;
    }
  }
  const sentText = onlyImageFraming && imageFraming && !insideImage ? segments[0]!.trim() : joined;
  // The stored live row's text is already stripped; user-written tags in it
  // must not trigger heuristic filtering.
  const typed = role === "user" ? options.typedPrompt?.(sentText) : undefined;
  if (typed !== undefined) {
    return { text: typed, attachments: parts };
  }

  // Codex writes its instructions and environment blocks as separate segments
  // of one message. Judging each segment means a message is dropped only when
  // nothing in it is the user's own text.
  if (
    role === "user" &&
    segments.every((segment) => !segment.trim() || isSyntheticPersistedUserText(segment))
  ) {
    return null;
  }

  // An attachment-only prompt has no text left after stripping, but it is still
  // a message the user sent.
  if (!text && parts.length === 0) {
    return null;
  }

  // Recheck a single segment after stripping injected wrappers. For multipart
  // messages the segment-level decision above is authoritative: joining can
  // frame real user text between context tags or put it after a synthetic prefix.
  if (role === "user" && segments.length === 1 && isSyntheticPersistedUserText(text)) {
    return null;
  }

  return { text, attachments: parts };
}

export function extractPersistedMessageText(content: unknown, role: MessageRole): string | null {
  return extractPersistedMessageContent(content, role)?.text || null;
}

/**
 * Reads a Codex turn id from a rollout record payload.
 *
 * Codex writes it as `turn_id`; accept the camelCase spelling too so a future
 * rollout-format change degrades to "no fork point" rather than silently
 * assigning messages to the previous turn.
 */
function readTurnId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  for (const key of ["turn_id", "turnId"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function readTurnModel(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return asNonEmptyString((payload as Record<string, unknown>).model);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * The outcome a rollout *call* record claims. `"pending"` means it claimed none.
 *
 * `function_call` records carry no `status` field at all (92,495 of 92,495 across
 * this repo's full Codex history), so every one starts `"pending"` — "in flight,
 * and this record does not say how it ended". `custom_tool_call` records do carry
 * one, always `"completed"` in 34,640 sampled records; `"failed"` is the
 * counterpart in the same field and is kept as a guard rather than deleted.
 *
 * Mirrors `foldChildTranscriptRecord`, which reads the same records from child rollouts.
 */
function persistedToolState(value: unknown): ToolState {
  return value === "failed" ? "failure" : value === "completed" ? "success" : "pending";
}

/**
 * `callId` becomes the rows' `toolUseId`, as it is on a live row: app-server's
 * item id *is* the rollout's `call_id`, and that shared key is what lets a
 * reload find the measured line changes journalled against the live row.
 */
function createPersistedToolParts(
  payload: Record<string, unknown>,
  cwd: string,
  callId: string | undefined,
): NormalizedPart[] {
  const toolName = asNonEmptyString(payload.name) ?? "tool";
  const rawArgs = payload.type === "custom_tool_call" ? payload.input : payload.arguments;
  const toolState = persistedToolState(payload.status);
  const parsedPatchParts =
    toolName.trim().toLowerCase() === "apply_patch"
      ? rawApplyPatchParts(rawArgs, cwd, toolState)
      : [];
  const builtParts: NormalizedPart[] =
    parsedPatchParts.length > 0
      ? parsedPatchParts
      : [
          redactRemoteShellPart<NormalizedPart>({
            type: "tool-invocation",
            content: toolName,
            toolName,
            toolArgs: normalizeTranscriptToolArgs(toolName, rawArgs),
            toolState,
            toolTitle: toolName,
          }),
        ];
  const parts = callId ? builtParts.map((part) => ({ ...part, toolUseId: callId })) : builtParts;

  // Only a `custom_tool_call` can carry both a terminal outcome and an inline
  // result on the call record itself; a `function_call` never does.
  return payload.type === "custom_tool_call" && toolState !== "pending"
    ? parts.map((part) =>
        applyTranscriptToolOutput(
          part,
          payload.output,
          resolveTranscriptToolOutputState(toolName, payload.output, toolState),
        ),
      )
    : parts;
}

/**
 * The outcome to carry over when a `*_call_output` record is folded in.
 *
 * `null` means "the rollout never recorded an outcome", which clears `toolState`
 * instead of asserting success. A `function_call_output` is written whether the
 * command succeeded or failed and carries no status, exit code, or error marker
 * (12,785 sampled outputs: no candidate marker appeared in more than 0.2%), so
 * inferring success from its presence would paint a green badge on every failed
 * command. `custom_tool_call_output` keeps whatever its call record claimed.
 */
function persistedOutputState(
  payloadType: unknown,
  part: NormalizedPart,
  output: unknown,
): ToolState | null {
  return payloadType === "custom_tool_call_output"
    ? resolveTranscriptToolOutputState(part.toolName, output, part.toolState ?? null)
    : null;
}

function sessionIndexPath(): string {
  return join(getCodexHomeDir(), "session_index.jsonl");
}

/**
 * The last `session_index.jsonl` entry for one thread, mirroring the
 * map-overwrite in the full listing where a later line for the same id wins.
 * Served from the parsed-index cache, which reads only what was appended since
 * the last hydrate.
 */
async function findSessionIndexEntry(
  threadId: string,
): Promise<{ threadName?: string; updatedAt?: string } | null> {
  return (await readSessionIndex(sessionIndexPath())).last(threadId) ?? null;
}

/**
 * Meta for one thread without the whole-home catalog scan the cwd listing pays.
 *
 * Reads only the two small index files plus one head read resolved through the
 * bounded per-thread path cache, and applies the same title precedence as the
 * listing: an indexed `thread_name` counts as a Codex title, and a generated
 * title overrides anything that is not.
 *
 * Returns null when the rollout cannot be located this way — a rollout whose
 * filename does not embed the thread id is only findable through the catalog,
 * so the caller falls back to the listing on a miss.
 */
async function resolvePersistedSessionMetaForThread(
  threadId: string,
): Promise<PersistedSessionMeta | null> {
  const indexed = await findSessionIndexEntry(threadId);
  // `allowNegativeCache: false` — see findTranscriptPath. A thread we are being
  // asked to hydrate may have had its rollout written moments ago, after any
  // miss this process cached for it.
  const transcriptPath = await findTranscriptPath(threadId, undefined, {
    allowNegativeCache: false,
  });
  if (!transcriptPath) return null;
  const meta = await getSessionMetaFromTranscriptPath(
    transcriptPath,
    indexed?.threadName,
    indexed?.updatedAt,
  );
  if (!meta?.transcriptPath) return null;

  if (meta.titleSource !== "codex") {
    const generated = (await readPersistedSessionTitleEntries(getCodexHomeDir())).get(threadId);
    if (generated) {
      meta.title = generated.title;
      meta.titleSource = generated.source;
    }
  }
  return meta;
}

let hydrateMessagesFromPersistedSessionGate: (() => Promise<void>) | undefined;

/** Holds the next hydrate after `attach()` so tests can sample the mid-load window. */
export function setHydrateMessagesFromPersistedSessionGateForTesting(
  gate?: () => Promise<void>,
): void {
  hydrateMessagesFromPersistedSessionGate = gate;
}

export interface PersistedSessionHydration {
  messages: NormalizedMessage[];
  title?: string;
  titleSource?: PersistedSessionMeta["titleSource"];
  /**
   * `complete`: every rollout record was replayed. `degraded`: some records
   * were unreadable and appear as warning rows where they were. `unavailable`:
   * the rollout could not be read at all — the empty `messages` are then not
   * evidence of an empty session.
   */
  transcriptStatus: TranscriptReadStatus;
  /** Size of the rollout snapshot that was replayed, for timing logs. */
  rolloutBytes?: number;
  /**
   * True only when a rollout exists but could not be read. A thread with no
   * rollout on disk yet is a different, genuinely empty case.
   */
  readFailed?: true;
}

export async function hydrateMessagesFromPersistedSession(
  threadId: string,
  options: { structuredOutputTurns?: readonly StructuredOutputTurnRecord[] } = {},
): Promise<PersistedSessionHydration> {
  if (hydrateMessagesFromPersistedSessionGate) await hydrateMessagesFromPersistedSessionGate();
  // Direct per-thread lookup first: hydration runs on every re-attach, and the
  // cwd listing behind the fallback rebuilds the whole transcript catalog — one
  // head read per rollout on disk — to answer for a single thread.
  const meta =
    (await resolvePersistedSessionMetaForThread(threadId)) ??
    (
      await listPersistedSessionsForCwd(getWorkingDirectory(), {
        mustContainThreadId: threadId,
      })
    ).find((session) => session.id === threadId);
  if (!meta?.transcriptPath) {
    return {
      messages: [],
      title: meta?.title,
      titleSource: meta?.titleSource,
      transcriptStatus: "unavailable",
    };
  }

  const structuredTurns = new Map(
    options.structuredOutputTurns
      ?.slice(-MAX_STRUCTURED_OUTPUT_TURNS)
      .map((entry) => [entry.turnId, entry.accepted]),
  );
  // One retry: a snapshot goes stale only if the rollout is replaced or
  // truncated while it is being replayed.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const snapshot = await acquireTranscriptSnapshot(meta.transcriptPath);
    if (snapshot.status === "unavailable") break;
    const messages = await replayPersistedRollout(threadId, snapshot, meta, structuredTurns);
    if (messages) {
      return {
        messages,
        title: meta.title,
        titleSource: meta.titleSource,
        transcriptStatus: snapshot.status,
        rolloutBytes: snapshot.sourceBytes,
      };
    }
  }
  log.warn("rollout.hydrate-failed", { threadId });
  return {
    messages: [],
    title: meta.title,
    titleSource: meta.titleSource,
    transcriptStatus: "unavailable",
    readFailed: true,
  };
}

function describeUnreadableRecords(
  count: number,
  reasons: ReadonlySet<UnreadableRolloutRecord["reason"]>,
  start: number,
  end: number,
): string {
  const subject = count === 1 ? "A rollout record" : `${count} rollout records`;
  const why =
    reasons.size > 1
      ? "unreadable"
      : reasons.has("overlong")
        ? "larger than the record size limit"
        : "not valid JSON";
  return `${subject} could not be restored (${why}; rollout bytes ${start}–${end}).`;
}

/**
 * Rollout records of a model calling a tool the client runs. A response holding
 * one waits for the result before the model samples its next response. Hosted
 * calls (`web_search_call`, `image_generation_call`) run inside the response.
 */
const ROLLOUT_TOOL_CALL_TYPES = new Set(["function_call", "custom_tool_call", "local_shell_call"]);

/**
 * `item_completed` turn items that are not a client tool call. Any other item
 * finishing while a code-mode cell runs is work the reload does not render on
 * its own, so that cell keeps its `exec` row.
 */
const NON_TOOL_TURN_ITEM_TYPES = new Set(["UserMessage", "AgentMessage", "Reasoning", "Plan"]);

/** Code-mode cells awaiting their output during one replay; the oldest settles beyond this. */
export const MAX_OPEN_CODE_MODE_CELLS = 256;

/**
 * A code-mode `exec` cell between its call and its output.
 *
 * Live, app-server streams each MCP call and each command the cell makes as
 * an item and never the cell itself (`RefusedCellTail` adds it only when
 * nothing else shows it). A reload matches that: the rollout's `McpToolCall`
 * and `CommandExecution` records render through the live renderer under the
 * live item's id, and a cell whose only recorded work was such calls drops its
 * `exec` row unless its output reports a refusal.
 */
interface CodeModeCell {
  callId: string;
  message: NormalizedMessage;
  execPartIndex: number;
  /** `server`/`tool` pairs the source names, to attribute records between parallel cells. */
  callees: Set<string>;
  /** Calls read from the source, shown only if the rollout recorded none for the cell. */
  sourceCalls: Array<{ partIndex: number; callee: string; replaced: boolean }>;
  sawMcpRecord: boolean;
  /** A command it ran was recorded and is shown in its row. */
  sawCommandRecord: boolean;
  /** Something besides an MCP call or command was recorded while it ran, or it is ambiguous. */
  keepExecRow: boolean;
}

/**
 * The id of a replayed row, from where it sits in the rollout: the thread, the
 * turn (`scope`), the row's kind and its position among that turn's rows of
 * that kind. A rollout only grows, so every replay of it — a re-attach after
 * an idle detach, a bridge restart — names each row alike, and a reader's
 * retained rows and held place survive it. A replay never matches the ids the
 * live stream minted: those rows exist before app-server names their turn.
 */
export function replayedRowId(
  threadId: string,
  scope: string,
  kind: "user" | "assistant" | "unreadable",
  ordinal: number,
): string {
  const digest = createHash("sha256")
    .update(`${threadId}\0${scope}\0${kind}\0${ordinal}`)
    .digest("hex");
  return `msg-r-${digest.slice(0, 32)}`;
}

/**
 * Codex 0.164 paginated history forks a rollout on revert. The new leaf's
 * history_base references a retained prefix of its predecessor; legacy
 * rollouts instead carry thread_rolled_back markers. Stream both formats
 * through the same replay without retaining whole files.
 */
async function forEachHistoryBatch(
  snapshot: TranscriptSnapshot,
  visit: (records: readonly TranscriptRecord[]) => void | Promise<void>,
): Promise<boolean> {
  let paths: string[] | undefined;
  const seen = new Set<string>();
  const walk = async (
    current: TranscriptSnapshot,
    limit: number,
    depth: number,
  ): Promise<boolean> => {
    if (depth > 64 || seen.has(current.path) || current.status !== "complete") return false;
    seen.add(current.path);
    const base = current.sessionMeta?.payload?.history_base as
      | {
          thread_id?: unknown;
          end_ordinal_exclusive?: unknown;
        }
      | undefined;
    let visited = 0;
    if (base) {
      if (
        typeof base.thread_id !== "string" ||
        typeof base.end_ordinal_exclusive !== "number" ||
        !Number.isSafeInteger(base.end_ordinal_exclusive) ||
        base.end_ordinal_exclusive < 0
      )
        return false;
      paths ??= await listTranscriptPaths();
      // The base ID names either the original thread or a leaf UUID (the
      // suffix after the logical thread ID in a paginated rollout filename).
      const basePath = paths.find((file) => {
        const stem = basename(file, ".jsonl");
        return (
          stem === base.thread_id ||
          stem.endsWith(`-${base.thread_id}`) ||
          stem.endsWith(`_${base.thread_id}`)
        );
      });
      if (!basePath) return false;
      const end = Math.min(limit, base.end_ordinal_exclusive);
      if (!(await walk(await acquireTranscriptSnapshot(basePath), end, depth + 1))) return false;
      visited = base.end_ordinal_exclusive;
    }
    const complete = await forEachTranscriptBatch(current, async (records) => {
      const count = Math.max(0, Math.min(records.length, limit - visited));
      if (count > 0) await visit(records.slice(0, count));
      visited += records.length;
    });
    return complete && (limit === Number.POSITIVE_INFINITY || visited >= limit);
  };
  // Degraded legacy files retain their existing visible warning rows.
  if (!snapshot.sessionMeta?.payload?.history_base) return forEachTranscriptBatch(snapshot, visit);
  return walk(snapshot, Number.POSITIVE_INFINITY, 0);
}

/**
 * Replays one rollout snapshot into normalized messages, streaming its record
 * blocks in file order. Returns `null` if the snapshot went stale mid-replay.
 *
 * Nothing but the output and a filtered set of collaboration records is kept,
 * so a rollout larger than the transcript cache is replayed without holding all
 * of its records at once.
 */
async function replayPersistedRollout(
  threadId: string,
  snapshot: TranscriptSnapshot,
  meta: PersistedSessionMeta,
  structuredTurns: ReadonlyMap<string, boolean>,
): Promise<NormalizedMessage[] | null> {
  const finalAssistantRecordByTurn = new Map<string, number>();
  // Only structured-output turns need to know their last authoritative answer
  // ahead of time, and only they pay for this extra pass.
  if (structuredTurns.size > 0) {
    let recordIndex = 0;
    let indexedTurnId: string | undefined;
    const indexed = await forEachHistoryBatch(snapshot, (records) => {
      for (const record of records) {
        indexedTurnId = readTurnId(record.payload) ?? indexedTurnId;
        if (
          indexedTurnId &&
          structuredTurns.has(indexedTurnId) &&
          record.type === "response_item" &&
          record.payload?.type === "message" &&
          record.payload.role === "assistant" &&
          isAuthoritativeAgentMessagePhase(record.payload.phase)
        ) {
          finalAssistantRecordByTurn.set(indexedTurnId, recordIndex);
        }
        recordIndex += 1;
      }
    });
    if (!indexed) return null;
  }

  // What the user typed for the turns whose prompt this bridge rewrote; the
  // rollout holds only what was sent.
  const codexHome = getCodexHomeDir();
  let typedPrompt: TypedPromptRecord | undefined;
  let typedPromptConsumed = false;
  const isCollaborationRecord = createCollaborationRecordFilter();
  const collaborationRecords: TranscriptRecord[] = [];
  /**
   * Where each `spawn_agent` call's generic tool part landed. The rich child
   * card replaces it once the collaboration records have all been seen, which
   * is what lets this replay stay a single streaming pass.
   */
  const spawnPartSlots = new Map<
    string,
    Array<{ message: NormalizedMessage; partIndex: number }>
  >();
  const messages: NormalizedMessage[] = [];
  const turnStops = new ReplayTurnStops(await readTurnStops(codexHome, threadId));
  const moderations = new RolloutModerations();
  const toolPartsByCallId = new Map<
    string,
    { message: NormalizedMessage; partIndexes: number[] }
  >();
  /** Call ids of the current turn's call records, cleared when the turn changes. */
  const turnCallIds = new Set<string>();
  const commandSettlement = new ReplayCommandSettlement();
  // `asNonEmptyString` rather than `??`: a rollout whose `session_meta` carries
  // an empty `cwd` would otherwise resolve every patch path relatively.
  const transcriptCwd = asNonEmptyString(meta.cwd) ?? getWorkingDirectory();
  /**
   * Turn boundaries reconstructed from the rollout.
   *
   * `turn_context` records and the turn-scoped `event_msg` records both carry the
   * real Codex `turn_id`, and both precede the messages of their turn, so the
   * last id seen is the turn a message belongs to.
   *
   * This is what makes `turnId` durable. It used to be set in exactly one place —
   * on the user message of a prompt this process dispatched — so every message
   * lost it across a detach/re-attach or a bridge restart, and forking from a
   * message ("fork from here") silently became impossible.
   */
  let currentTurnId: string | undefined;
  // A checkpoint precedes its corresponding completed item. Legacy rollouts
  // keep the checkpoint even when they omit the item.
  let compactionCheckpointRendered = false;
  let currentTurnHasUserMessage = false;
  let currentTurnModel: string | undefined;
  let currentAssistantMessage: NormalizedMessage | undefined;
  /**
   * The current row holds a tool call, so the model's next reasoning or
   * message is its next response and opens a row of its own — the same
   * boundary the live stream splits at (`TurnAccumulator.opensModelStep`).
   */
  let currentRowCalledTool = false;
  /**
   * A model response finished since the current row opened: Codex records its
   * token usage once per response, so the next tool call after a call is the
   * next response even when it opens with no reasoning or message. Live, the
   * same report is `TurnAccumulator.noteModelResponseCompleted`.
   */
  let responseCompletedInRow = false;
  /** When the next response began, if it began with a record that renders nothing. */
  let nextRowStartedAt: string | undefined;
  let lastTimestamp: string | undefined;
  /** Consecutive unreadable records share one warning row. */
  let unreadableRun:
    | {
        message: NormalizedMessage;
        count: number;
        reasons: Set<UnreadableRolloutRecord["reason"]>;
        start: number;
        end: number;
      }
    | undefined;

  const rowOrdinals = new Map<string, number>();
  const nextRowId = (kind: "user" | "assistant"): string => {
    const scope = currentTurnId ?? "";
    const key = `${kind}\0${scope}`;
    const ordinal = rowOrdinals.get(key) ?? 0;
    rowOrdinals.set(key, ordinal + 1);
    return replayedRowId(threadId, scope, kind, ordinal);
  };

  const closeAssistantRow = (): void => {
    currentAssistantMessage = undefined;
    currentRowCalledTool = false;
    responseCompletedInRow = false;
    nextRowStartedAt = undefined;
  };

  const ensureAssistantMessage = (timestamp: string): NormalizedMessage => {
    if (currentAssistantMessage) return currentAssistantMessage;
    currentAssistantMessage = {
      id: nextRowId("assistant"),
      role: "assistant",
      content: "",
      parts: [],
      createdAt: nextRowStartedAt ?? timestamp,
      ...(currentTurnModel ? { modelId: currentTurnModel } : {}),
      ...(currentTurnId ? { turnId: currentTurnId } : {}),
    };
    messages.push(currentAssistantMessage);
    nextRowStartedAt = undefined;
    return currentAssistantMessage;
  };

  const openCells = new Map<string, CodeModeCell>();
  const shellCells = new ShellCells<{ message: NormalizedMessage; partIndex: number }>();
  /** Parts a settled cell gave up; removed once no part index is held any more. */
  const droppedParts = new Set<NormalizedPart>();
  const messagesWithDroppedParts = new Set<NormalizedMessage>();
  const dropPart = (message: NormalizedMessage, partIndex: number): void => {
    const part = message.parts[partIndex];
    if (!part) return;
    droppedParts.add(part);
    messagesWithDroppedParts.add(message);
  };

  /** `output` is undefined for a cell the rollout never answered (an interrupted turn). */
  const settleCodeModeCell = (cell: CodeModeCell, output?: unknown): void => {
    openCells.delete(cell.callId);
    const outcome = output === undefined ? undefined : codeModeCellOutcome(cellOutputText(output));
    if (outcome?.interrupted) {
      // Stopped by the user (codex 0.164's code-mode interrupt), so not a
      // success. Live shows no row for it (`RefusedCellTail`); a cell that
      // recorded other work keeps its row, since nothing else shows that work.
      const { toolState: _claimed, ...stopped } = cell.message.parts[cell.execPartIndex]!;
      cell.message.parts[cell.execPartIndex] = stopped;
      if (!cell.keepExecRow) {
        dropPart(cell.message, cell.execPartIndex);
        for (const call of cell.sourceCalls) {
          if (!call.replaced) dropPart(cell.message, call.partIndex);
        }
        return;
      }
    }
    if (cell.sawMcpRecord) {
      // The rollout recorded the calls that ran; a source-only call never did.
      for (const call of cell.sourceCalls) {
        if (!call.replaced) dropPart(cell.message, call.partIndex);
      }
      if (!cell.keepExecRow && !outcome?.refused) {
        // A late output must not write the cell back in.
        toolPartsByCallId.delete(cell.callId);
        dropPart(cell.message, cell.execPartIndex);
      }
      return;
    }
    // The source says a call was made, never how it ended: claim no success.
    for (const call of cell.sourceCalls) {
      const { toolState: _inFlight, ...settled } = cell.message.parts[call.partIndex]!;
      cell.message.parts[call.partIndex] = outcome?.failed
        ? { ...settled, toolState: "failure" }
        : settled;
    }
    if (
      cell.sawCommandRecord &&
      cell.sourceCalls.length === 0 &&
      !cell.keepExecRow &&
      !outcome?.refused
    ) {
      // Its commands are on screen as live showed them; a late output must
      // not write the cell back in.
      toolPartsByCallId.delete(cell.callId);
      dropPart(cell.message, cell.execPartIndex);
    }
  };

  const settleOpenCells = (): void => {
    // Deleting the entry being visited is safe while iterating a Map.
    for (const cell of openCells.values()) settleCodeModeCell(cell);
  };

  const openCodeModeCell = (
    callId: string,
    message: NormalizedMessage,
    execPartIndex: number,
    input: unknown,
  ): void => {
    const previous = openCells.get(callId);
    if (previous) settleCodeModeCell(previous);
    if (openCells.size >= MAX_OPEN_CODE_MODE_CELLS) {
      const oldest = openCells.values().next().value;
      if (oldest) settleCodeModeCell(oldest);
    }
    const source = typeof input === "string" ? input : "";
    const sourceCalls = parseCodeModeMcpCalls(source).map((call, index) => {
      message.parts.push(codeModeMcpCallPart(call, `${callId}:mcp:${index}`));
      return {
        partIndex: message.parts.length - 1,
        callee: codeModeMcpCalleeKey(call.server, call.tool),
        replaced: false,
      };
    });
    openCells.set(callId, {
      callId,
      message,
      execPartIndex,
      callees: codeModeMcpCallees(source),
      sourceCalls,
      sawMcpRecord: false,
      sawCommandRecord: false,
      keepExecRow: false,
    });
  };

  /**
   * A command a code-mode cell ran, shown in the cell's row under the live
   * item's id. Anything it cannot pin to exactly one cell keeps the old reload:
   * the cells keep their `exec` rows, which stand in for it.
   */
  const visitCommandRecord = (item: Record<string, unknown>): void => {
    const open = [...openCells.values()];
    const parts = rolloutCommandExecutionParts(item);
    const id = asNonEmptyString(item.id);
    if (parts && id && commandSettlement.update(id, parts)) return;
    // A direct shell call shares its id with its own call record, already on screen.
    const direct = id !== undefined && turnCallIds.has(id);
    if (!parts || direct || open.length !== 1) {
      for (const cell of open) cell.keepExecRow = true;
      return;
    }
    const cell = open[0]!;
    cell.sawCommandRecord = true;
    commandSettlement.append(id!, cell.message.parts, parts);
  };

  const appendCompaction = (timestamp: string): void => {
    // Auto-compaction is a part in the prompt turn's assistant row. Manual
    // compaction has a turn of its own and opens a dedicated row.
    ensureAssistantMessage(timestamp).parts.push({ type: "compaction", content: "" });
    if (!currentTurnHasUserMessage) closeAssistantRow();
  };

  const visitCompletedItem = (item: unknown, timestamp: string): void => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const fields = item as Record<string, unknown>;
    if (fields.type === "ContextCompaction") {
      if (!compactionCheckpointRendered) appendCompaction(timestamp);
      compactionCheckpointRendered = false;
      return;
    }
    if (fields.type === ROLLOUT_COMMAND_EXECUTION_ITEM_TYPE) {
      visitCommandRecord(fields);
      return;
    }
    moderations.enterTurn(currentTurnId);
    moderations.noteCompletedItem(fields, messages);
    if (fields.type !== ROLLOUT_MCP_TOOL_CALL_ITEM_TYPE) {
      if (typeof fields.type === "string" && !NON_TOOL_TURN_ITEM_TYPES.has(fields.type)) {
        for (const cell of openCells.values()) cell.keepExecRow = true;
      }
      return;
    }
    const parts = rolloutMcpToolCallParts(item);
    const part = parts?.[0];
    if (!part) return;
    const id = asNonEmptyString(fields.id);
    // A direct (not code-mode) call shares its id with the `function_call`
    // already on screen; the record replaces that part, and the later output
    // record must not overwrite the outcome it carries.
    const direct = id ? toolPartsByCallId.get(id) : undefined;
    if (direct) {
      toolPartsByCallId.delete(id!);
      if (direct.partIndexes.length === 1) direct.message.parts[direct.partIndexes[0]!] = part;
      return;
    }
    if (isShellCallRecord(item))
      for (const slot of shellCells.called())
        slot.message.parts[slot.partIndex] = redactRemoteShellCaller(
          slot.message.parts[slot.partIndex]!,
        );
    const callee = codeModeMcpCalleeKey(String(fields.server), String(fields.tool));
    const open = [...openCells.values()];
    const naming = open.filter((cell) => cell.callees.has(callee));
    const cell =
      naming.length === 1
        ? naming[0]
        : naming.length === 0 && open.length === 1
          ? open[0]
          : undefined;
    if (!cell) {
      // Parallel cells it cannot be pinned to keep their rows, and none of
      // them shows a source-only call for it.
      for (const candidate of open) {
        candidate.sawMcpRecord = true;
        candidate.keepExecRow = true;
      }
      const target = open.at(-1)?.message ?? ensureAssistantMessage(timestamp);
      target.parts.push(part);
      if (target === currentAssistantMessage) currentRowCalledTool = true;
      return;
    }
    cell.sawMcpRecord = true;
    const sourceCall = cell.sourceCalls.find((call) => !call.replaced && call.callee === callee);
    if (sourceCall) {
      sourceCall.replaced = true;
      cell.message.parts[sourceCall.partIndex] = part;
    } else {
      cell.message.parts.push(part);
    }
  };

  /** Removes the last `turns` user turns and everything after them. */
  const dropLastTurns = (turns: number): void => {
    const userIndexes: number[] = [];
    let lastTurnId: string | undefined;
    messages.forEach((message, index) => {
      if (message.role !== "user") return;
      // Steers are additional user rows in the same provider turn.
      if (!message.turnId || message.turnId !== lastTurnId) userIndexes.push(index);
      lastTurnId = message.turnId;
    });
    if (userIndexes.length === 0) return;
    const cut = userIndexes[Math.max(0, userIndexes.length - turns)]!;
    const removed = new Set(messages.splice(cut));
    if (unreadableRun && removed.has(unreadableRun.message)) unreadableRun = undefined;
    for (const [callId, slot] of Array.from(toolPartsByCallId)) {
      if (removed.has(slot.message)) toolPartsByCallId.delete(callId);
    }
    for (const [callId, slots] of Array.from(spawnPartSlots)) {
      const kept = slots.filter((slot) => !removed.has(slot.message));
      if (kept.length > 0) spawnPartSlots.set(callId, kept);
      else spawnPartSlots.delete(callId);
    }
  };

  const visit = (record: TranscriptRecord, recordIndex: number): void => {
    if (isCollaborationRecord(record)) collaborationRecords.push(record);
    if (typeof record.timestamp === "string") lastTimestamp = record.timestamp;

    const unreadable = unreadableRolloutRecord(record);
    if (unreadable) {
      const end = unreadable.offset + unreadable.bytes;
      if (unreadableRun && messages.at(-1) === unreadableRun.message) {
        unreadableRun.count += 1;
        unreadableRun.reasons.add(unreadable.reason);
        unreadableRun.end = end;
      } else {
        unreadableRun = {
          message: {
            // A gap is named by where it starts in the file.
            id: replayedRowId(threadId, currentTurnId ?? "", "unreadable", unreadable.offset),
            role: "assistant",
            content: "",
            parts: [],
            createdAt: lastTimestamp ?? new Date().toISOString(),
            ...(currentTurnId ? { turnId: currentTurnId } : {}),
          },
          count: 1,
          reasons: new Set([unreadable.reason]),
          start: unreadable.offset,
          end,
        };
        messages.push(unreadableRun.message);
      }
      unreadableRun.message.parts = [
        {
          type: "status",
          severity: "warning",
          content: describeUnreadableRecords(
            unreadableRun.count,
            unreadableRun.reasons,
            unreadableRun.start,
            unreadableRun.end,
          ),
        },
      ];
      // Whatever the lost record was, later content must not be merged into
      // the message before the gap as if nothing were missing.
      closeAssistantRow();
      return;
    }

    const recordTurnId = readTurnId(record.payload);
    if (recordTurnId && recordTurnId !== currentTurnId) {
      settleOpenCells();
      shellCells.turnEnded();
      commandSettlement.reset();
      currentTurnId = recordTurnId;
      compactionCheckpointRendered = false;
      currentTurnHasUserMessage = false;
      turnCallIds.clear();
      typedPromptConsumed = false;
      currentTurnModel = undefined;
      closeAssistantRow();
    }
    if (record.type === "turn_context") {
      currentTurnModel = readTurnModel(record.payload) ?? currentTurnModel;
    }

    const timestamp =
      typeof record.timestamp === "string" ? record.timestamp : new Date().toISOString();

    if (record.type === "compacted" && currentTurnId) {
      appendCompaction(timestamp);
      compactionCheckpointRendered = true;
      return;
    }

    if (record.type === "event_msg" && record.payload?.type === "item_completed") {
      visitCompletedItem(record.payload.item, timestamp);
      return;
    }

    // A rewind (this bridge's `thread/revert`, or another client's) is recorded
    // as a marker dropping the last `num_turns` turns, which app-server no
    // longer serves either; replaying past it would bring them back.
    if (record.type === "event_msg" && record.payload?.type === "thread_rolled_back") {
      const turns = Number(record.payload.num_turns);
      if (Number.isInteger(turns) && turns > 0) {
        settleOpenCells();
        closeAssistantRow();
        dropLastTurns(turns);
      }
      return;
    }

    if (record.type === "event_msg" && record.payload?.type === "turn_aborted") {
      commandSettlement.settle();
      const row = turnStops.aborted(currentTurnId, record.payload.reason);
      if (row) ensureAssistantMessage(timestamp).parts.push(row);
    }
    // A turn that failed keeps its error on `task_complete`; show it where the
    // live turn did (`messages/turn-failure.ts`), unless a stop ended it instead.
    if (record.type === "event_msg" && record.payload?.type === "task_complete") {
      commandSettlement.settle();
      const error = record.payload.error as { message?: unknown } | null | undefined;
      const failure =
        error && typeof error === "object" && typeof error.message === "string"
          ? error.message
          : undefined;
      const stopped = turnStops.completed(currentTurnId, failure !== undefined);
      if (failure !== undefined) {
        ensureAssistantMessage(timestamp).parts.push(
          stopped ?? { type: "status", severity: "error", content: turnFailureText(failure) },
        );
      }
      return;
    }

    // `token_usage_record` (codex 0.16x) and the older `token_count` event both
    // follow each response's own records.
    if (
      record.type === "token_usage_record" ||
      (record.type === "event_msg" && record.payload?.type === "token_count")
    ) {
      if (currentRowCalledTool) responseCompletedInRow = true;
      return;
    }

    if (record.type !== "response_item" || !record.payload) {
      return;
    }

    const payload = record.payload;

    if (
      currentRowCalledTool &&
      (payload.type === "reasoning" ||
        (payload.type === "message" && payload.role === "assistant") ||
        (responseCompletedInRow && ROLLOUT_TOOL_CALL_TYPES.has(String(payload.type))))
    ) {
      closeAssistantRow();
      nextRowStartedAt = timestamp;
    }

    if (ROLLOUT_TOOL_CALL_TYPES.has(String(payload.type))) currentRowCalledTool = true;

    if (ROLLOUT_TOOL_CALL_TYPES.has(String(payload.type))) {
      const callId = asNonEmptyString(payload.call_id);
      if (callId) turnCallIds.add(callId);
    }

    if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const assistantMessage = ensureAssistantMessage(timestamp);
      const callId = asNonEmptyString(payload.call_id);
      const parts = createPersistedToolParts(payload, transcriptCwd, callId);
      const firstPartIndex = assistantMessage.parts.length;
      assistantMessage.parts.push(...parts);
      if (payload.type === "function_call" && payload.name === "spawn_agent" && callId) {
        const slots = spawnPartSlots.get(callId) ?? [];
        slots.push({ message: assistantMessage, partIndex: firstPartIndex });
        spawnPartSlots.set(callId, slots);
      }

      if (callId) {
        toolPartsByCallId.set(callId, {
          message: assistantMessage,
          partIndexes: parts.map((_part, index) => firstPartIndex + index),
        });
      }
      if (payload.type === "custom_tool_call" && payload.name === "exec" && callId) {
        openCodeModeCell(callId, assistantMessage, firstPartIndex, payload.input);
        shellCells.opened(callId, { message: assistantMessage, partIndex: firstPartIndex });
      }
      return;
    }

    if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
      const callId = asNonEmptyString(payload.call_id);
      // Consume the pairing: a `call_id` is unique to one call, so a second
      // output bearing it must not reach back and rewrite an earlier turn's part.
      const target = callId ? toolPartsByCallId.get(callId) : undefined;
      if (callId) toolPartsByCallId.delete(callId);
      const outputText = cellOutputText(payload.output);
      if (target) {
        for (const partIndex of target.partIndexes) {
          const existing = target.message.parts[partIndex]!;
          const part = applyTranscriptToolOutput(
            existing,
            payload.output,
            persistedOutputState(payload.type, existing, payload.output),
          );
          target.message.parts[partIndex] = shellCells.waited(
            existing.toolName,
            existing.toolArgs,
            outputText,
          )
            ? redactRemoteShellCaller(part)
            : part;
        }
      }
      if (callId) shellCells.answered(callId, outputText);
      const cell = callId ? openCells.get(callId) : undefined;
      if (cell && payload.type === "custom_tool_call_output") {
        settleCodeModeCell(cell, payload.output);
      }
      return;
    }

    if (payload.type !== "message") {
      return;
    }

    const role =
      payload.role === "assistant" || payload.role === "user"
        ? (payload.role as MessageRole)
        : null;
    if (!role) return;

    const persisted = extractPersistedMessageContent(payload.content, role, {
      typedPrompt: (sentText) => {
        if (typedPromptConsumed) return undefined;
        const typed = typedPromptFor(typedPrompt, sentText);
        // A steer can repeat the initial prompt's wire text. Only the first
        // matching chronological occurrence belongs to the accepted prompt.
        if (typed !== undefined) typedPromptConsumed = true;
        return typed;
      },
    });
    if (!persisted) return;
    const { text, attachments } = persisted;

    if (role === "assistant") {
      const commentary = payload.phase === "commentary";
      const acceptedStructuredTurn = currentTurnId ? structuredTurns.get(currentTurnId) : undefined;
      if (
        acceptedStructuredTurn !== undefined &&
        !commentary &&
        isWithheldMachineOutput(text) &&
        !(acceptedStructuredTurn && finalAssistantRecordByTurn.get(currentTurnId!) === recordIndex)
      ) {
        return;
      }
      moderations.enterTurn(currentTurnId);
      const moderation = moderations.lookup(text);
      const part = moderation ? moderatedTextPart(moderation) : undefined;
      const displayText = part?.content ?? (commentary ? visibleCommentaryText(text) : text);
      const assistantMessage = ensureAssistantMessage(timestamp);
      assistantMessage.content = displayText;
      assistantMessage.parts.push(part ?? { type: "text", content: displayText });
      return;
    }

    // The bridge's own continuation after a capacity refusal is not a message
    // the user typed: it shows as the retry card the live turn showed, in
    // place of the refusal line that ended the attempt before it.
    const continuation = parseCapacityRetryContinuation(text);
    if (continuation) {
      const previous = messages.at(-1);
      const row = previous?.role === "assistant" ? previous : ensureAssistantMessage(timestamp);
      const last = row.parts.at(-1);
      if (last?.type === "status" && last.severity === "error") row.parts.pop();
      row.parts.push({
        type: "retry",
        content: capacityRetryStartedText(continuation.attempt, continuation.maxAttempts),
        toolState: "success",
      });
      return;
    }

    currentTurnHasUserMessage = true;
    closeAssistantRow();
    messages.push({
      id: nextRowId("user"),
      role,
      content: text,
      parts: [...(text ? [{ type: "text" as const, content: text }] : []), ...attachments],
      createdAt: timestamp,
      ...(currentTurnId ? { turnId: currentTurnId } : {}),
    });
  };

  let recordIndex = 0;
  const replayed = await forEachHistoryBatch(snapshot, async (records) => {
    for (const record of records) {
      const turnId = readTurnId(record.payload);
      if (turnId && turnId !== currentTurnId) {
        typedPrompt = await readTypedPrompt(codexHome, threadId, turnId);
      }
      visit(record, recordIndex);
      recordIndex += 1;
    }
  });
  if (!replayed) return null;
  settleOpenCells();

  // A spawn's generic tool part (with any output folded into it) gives way to
  // the rich child card, exactly as if the card had been placed when the call
  // was replayed.
  const persistedSubagentParts = await hydratePersistedSubagentParts(
    threadId,
    collaborationRecords,
  );
  for (const [callId, slots] of spawnPartSlots) {
    const subagentPart = persistedSubagentParts.get(callId);
    if (!subagentPart) continue;
    for (const slot of slots) slot.message.parts[slot.partIndex] = subagentPart;
  }
  // Last, because every recorded part index above points into the unfiltered list.
  for (const message of messagesWithDroppedParts) {
    message.parts = message.parts.filter((part) => !droppedParts.has(part));
  }
  turnStops.addUnwritten(messages, (turnId) =>
    replayedRowId(threadId, turnId, "assistant", rowOrdinals.get(`assistant\0${turnId}`) ?? 0),
  );
  // Shell rows' measured line changes are the bridge's own record; the rollout
  // never had them.
  overlayCommandChanges(messages, await readCommandChanges(getCodexHomeDir(), threadId));
  return messages;
}
