import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Terminal as HeadlessTerminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import {
  sanitizeHistoryChunk,
  TERMINAL_PARSER_CARRY_MAX_BYTES,
  trackParserCarry,
  type ParserState,
} from "./history-scanners.js";
import { HeadlessParseScheduler } from "./parse-scheduler.js";
import {
  DEFAULT_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
  DEFAULT_TERMINAL_HISTORY_RETENTION_DAYS,
  DEFAULT_TERMINAL_HISTORY_RETENTION_MB,
  TERMINAL_STATE_FORMAT_VERSION,
  TERMINAL_STATE_TARGET_BYTES,
  normalizeTerminalHistoryRetention,
  type TerminalHistoryPage,
  type TerminalStateSnapshot,
} from "@orkestrator/protocol/terminal-history";

export const TERMINAL_HISTORY_PAGE_MAX_BYTES = 256 * 1024;
export const TERMINAL_HISTORY_PAGE_MAX_ROWS = 1_000;
export const TERMINAL_HISTORY_SEGMENT_BYTES = 4 * 1024 * 1024;
export const TERMINAL_HISTORY_PENDING_BYTES = 1024 * 1024;
export const TERMINAL_HISTORY_GLOBAL_PENDING_BYTES = 16 * 1024 * 1024;
// Output queues as the raw chunks it arrived in and becomes rows only when
// written, so a queued line costs no more than its text and the byte bounds above
// are the limit. Every chunk is also charged TERMINAL_HISTORY_CHUNK_OVERHEAD_BYTES,
// so many tiny chunks stay bounded; each count stays just under what its byte
// bound allows for one-byte chunks.
export const TERMINAL_HISTORY_PENDING_CHUNKS = 12_288;
export const TERMINAL_HISTORY_GLOBAL_PENDING_CHUNKS = 196_608;
const TERMINAL_HISTORY_CHUNK_OVERHEAD_BYTES = 80;
// A flush starts at this much queued output rather than waiting for the timer.
const TERMINAL_HISTORY_FLUSH_CHUNKS = 256;
const TERMINAL_HISTORY_FLUSH_BYTES = 256 * 1024;
// One write holds about this much. Rows grow several times over when written, so
// a full queue of short lines must not become one string in memory.
const TERMINAL_HISTORY_WRITE_BATCH_BYTES = 256 * 1024;
const TERMINAL_HISTORY_SCROLLBACK = 2_000;
const TERMINAL_STATE_MAX_BYTES = 2 * 1024 * 1024;
const TERMINAL_HISTORY_RECORD_MAX_BYTES = 128 * 1024;
const TERMINAL_HISTORY_RECORD_MAX_ROWS = 500;
const TERMINAL_HISTORY_FLUSH_MS = 250;
const TERMINAL_CHECKPOINT_MS = 5_000;
/** Avoid reserializing a rejected window for small bursts of PTY output. */
const SCROLLBACK_REPROBE_BYTES = 8 * 1024;
const TERMINAL_HISTORY_PAGE_CONCURRENCY = 4;
const TERMINAL_HISTORY_RECOVERY_RESERVE_BYTES = 3 * 1024 * 1024;
const TERMINAL_STATE_GLOBAL_ESTIMATED_BYTES = 128 * 1024 * 1024;
const MAX_COMPLETED_RESIDENT_SESSIONS = 8;
const DEFAULT_MAX_HISTORY_DIRECTORIES = 4_096;
const MAX_TERMINAL_HISTORY_SEGMENTS = 256;
// xterm's typed buffers, line objects, parser state, and JS allocator overhead
// substantially exceed the visible character payload. This conservative
// reservation was tuned against the 1/10/50-terminal benchmark below.
const TERMINAL_CELL_ESTIMATED_BYTES = 96;

/** What a terminal shows now: its rows as text, and the row the cursor is on. */
export type TerminalScreen = { revision: number; rows: string[]; cursorRow: number };

type HistoryRecord = { sequence: number; at: number; text: string };
/** How output dropped at the queue's bound ended: where the next kept chunk starts. */
type DroppedOutputEnding = "line-start" | "mid-line" | "after-cr";
type QueuedChunk = {
  text: string;
  at: number;
  generationChanged: boolean;
  afterDrop: DroppedOutputEnding | null;
  charge: number;
};
/** One chunk's numbered rows, joined by newlines, still holding its queue charge. */
type NumberedRows = { first: number; at: number; text: string; charge: number };

type Manifest = {
  formatVersion: 1;
  archiveRowsVersion: 1;
  historyId: string;
  incarnation: string;
  environmentId?: string;
  tabId?: string;
  createdAt: number;
  updatedAt: number;
  earliestSequence: number;
  latestSequence: number;
  durableThroughSequence: number;
  historyTruncated: boolean;
  archiveTruncated: boolean;
  historyGap: boolean;
  completed: boolean;
  segments: Array<{ number: number; bytes: number; first: number; last: number }>;
};

type Session = {
  sessionId: string;
  historyId: string;
  directory: string;
  terminal: HeadlessTerminal;
  serializer: SerializeAddon;
  incarnation: string;
  generation: number;
  receivedRevision: number;
  appliedRevision: number;
  sequence: number;
  initialized: Promise<void>;
  parseTail: Promise<void>;
  ioTail: Promise<void>;
  pending: QueuedChunk[];
  numbered: NumberedRows[];
  pendingBytes: number;
  queuedBytes: number;
  queuedChunks: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushQueued: boolean;
  lastCheckpointAt: number;
  bytesSinceCheckpoint: number;
  pendingCheckpoint: string | null;
  manifest: Manifest;
  estimatedBytes: number;
  scrollback: number;
  /**
   * The scrollback depth the last serialisation fitted the target at. The
   * next one starts there, so a session whose size has not changed is
   * serialised once (G-4).
   */
  fittedScrollback: number;
  /** History size at the last oversized candidate, plus subsequent parsed output. */
  scrollbackOvershoot: { historyRows: number; newBytes: number } | null;
  parserState: ParserState;
  parserCarry: string;
  parserCarryBytes: number;
  parserCarryOverflow: boolean;
  gapWriteScheduled: boolean;
  snapshotPromise: Promise<TerminalStateSnapshot> | null;
  archiveParserState: ParserState;
  archivePendingCr: boolean;
  archiveHighSurrogate: string;
  archiveLineCarry: string;
  archiveCarryBytes: number;
  archiveGenerationChanged: boolean;
  archiveSkipLine: boolean;
  archiveDropped: DroppedOutputEnding | null;
  completedAt: number | null;
  disposed: boolean;
  acceptingOutput: boolean;
};

function safeHistoryId(stableIdentity: string): string {
  return createHash("sha256").update(stableIdentity).digest("hex");
}

function encodeCursor(session: Session, before: number): string {
  return Buffer.from(
    JSON.stringify({
      version: TERMINAL_STATE_FORMAT_VERSION,
      historyId: session.historyId,
      incarnation: session.incarnation,
      before,
    }),
  ).toString("base64url");
}

function decodeCursor(session: Session, cursor: string): number {
  if (cursor.length === 0 || cursor.length > 1_024) {
    throw new Error("Terminal history cursor is invalid or expired");
  }
  try {
    const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      version?: unknown;
      historyId?: unknown;
      incarnation?: unknown;
      before?: unknown;
    };
    if (
      decoded.version !== TERMINAL_STATE_FORMAT_VERSION ||
      decoded.historyId !== session.historyId ||
      decoded.incarnation !== session.incarnation ||
      !Number.isSafeInteger(decoded.before) ||
      (decoded.before as number) < 1
    ) {
      throw new Error();
    }
    return decoded.before as number;
  } catch {
    throw new Error("Terminal history cursor is invalid or expired");
  }
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

async function boundedFileSize(filePath: string, maximum: number, strict = false): Promise<number> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() && stat.size <= maximum ? stat.size : 0;
  } catch (error) {
    if (strict && !isMissingFile(error)) throw error;
    return 0;
  }
}

function sessionDirectory(dataDir: string, historyId: string): string {
  return path.join(dataDir, "terminal-history", historyId);
}

function checkpointPath(session: Session): string {
  return path.join(session.directory, "checkpoint.json");
}

function manifestPath(session: Session): string {
  return path.join(session.directory, "manifest.json");
}

function segmentPath(session: Session, number: number): string {
  return path.join(session.directory, `segment-${String(number).padStart(6, "0")}.jsonl`);
}

async function atomicWrite(filePath: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, contents, { encoding: "utf8", mode: 0o600 });
  await fs.rename(temporary, filePath);
}

function blankManifest(
  historyId: string,
  incarnation: string,
  environmentId?: string,
  tabId?: string,
): Manifest {
  const now = Date.now();
  return {
    formatVersion: 1,
    archiveRowsVersion: 1,
    historyId,
    incarnation,
    ...(environmentId ? { environmentId } : {}),
    ...(tabId ? { tabId } : {}),
    createdAt: now,
    updatedAt: now,
    earliestSequence: 1,
    latestSequence: 0,
    durableThroughSequence: 0,
    historyTruncated: false,
    archiveTruncated: false,
    historyGap: false,
    completed: false,
    segments: [],
  };
}

async function loadJson<T>(
  filePath: string,
  maximumBytes = 1024 * 1024,
  strict = false,
): Promise<T | null> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > maximumBytes) return null;
    return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
  } catch (error) {
    if (strict && !(error instanceof SyntaxError) && !isMissingFile(error)) throw error;
    return null;
  }
}

async function reconcileCommittedSegments(session: Session, manifest: Manifest): Promise<void> {
  let changed = false;
  const declaredSegments = Array.isArray(manifest.segments) ? manifest.segments : [];
  const validSegments = declaredSegments.filter(
    (segment) =>
      segment !== null &&
      typeof segment === "object" &&
      Number.isSafeInteger(segment.number) &&
      segment.number >= 1 &&
      Number.isSafeInteger(segment.bytes) &&
      segment.bytes >= 0 &&
      segment.bytes <= TERMINAL_HISTORY_SEGMENT_BYTES + TERMINAL_HISTORY_RECORD_MAX_BYTES &&
      Number.isSafeInteger(segment.first) &&
      segment.first >= 1 &&
      Number.isSafeInteger(segment.last) &&
      segment.last >= segment.first,
  );
  if (validSegments.length !== declaredSegments.length) changed = true;
  validSegments.sort((left, right) => left.number - right.number);
  const retainedSegments = validSegments.slice(-MAX_TERMINAL_HISTORY_SEGMENTS);
  if (retainedSegments.length !== validSegments.length) {
    manifest.archiveTruncated = true;
    manifest.historyTruncated = true;
    changed = true;
  }
  const committedNumbers = new Set(retainedSegments.map((segment) => segment.number));
  try {
    const directory = await fs.opendir(session.directory);
    let scanned = 0;
    for await (const entry of directory) {
      const match = /^segment-(\d{6})\.jsonl$/.exec(entry.name);
      if (!entry.isFile() || !match) continue;
      scanned += 1;
      if (scanned > MAX_TERMINAL_HISTORY_SEGMENTS * 2) {
        changed = true;
        break;
      }
      const number = Number(match[1]);
      if (!committedNumbers.has(number)) {
        await fs.rm(path.join(session.directory, entry.name), { force: true });
        changed = true;
      }
    }
  } catch {
    changed = true;
  }

  const physicallyValid = [] as Manifest["segments"];
  for (const segment of retainedSegments) {
    const filePath = segmentPath(session, segment.number);
    try {
      const file = await fs.stat(filePath);
      if (!file.isFile() || file.size < segment.bytes) {
        await fs.rm(filePath, { force: true });
        changed = true;
        continue;
      }
      if (file.size > segment.bytes) {
        await fs.truncate(filePath, segment.bytes);
        changed = true;
      }
      physicallyValid.push(segment);
    } catch {
      changed = true;
    }
  }
  manifest.segments = physicallyValid;
  manifest.durableThroughSequence = physicallyValid.at(-1)?.last ?? 0;
  manifest.earliestSequence = physicallyValid[0]?.first ?? manifest.latestSequence + 1;
  if (changed) manifest.historyGap = true;
}

export type TerminalHistoryConfiguration = {
  sessionId: string;
  dataDir: string;
  stableIdentity: string;
  cols: number;
  rows: number;
  environmentId?: string;
  tabId?: string;
  generation?: number;
};

/** Split text without splitting UTF-8 or allowing one record to monopolize a page. */
function splitHistoryRecords(text: string): string[] {
  const encoded = Buffer.from(text, "utf8");
  const chunks: string[] = [];
  let offset = 0;
  while (offset < encoded.length) {
    let end = Math.min(encoded.length, offset + TERMINAL_HISTORY_RECORD_MAX_BYTES);
    while (end < encoded.length && end > offset && (encoded[end]! & 0xc0) === 0x80) end -= 1;
    let rows = 0;
    let rowBoundedEnd = end;
    for (let index = offset; index < end; index += 1) {
      if (encoded[index] !== 0x0a && encoded[index] !== 0x0d) continue;
      if (encoded[index] === 0x0a && index > offset && encoded[index - 1] === 0x0d) continue;
      rows += 1;
      if (rows === TERMINAL_HISTORY_RECORD_MAX_ROWS) {
        rowBoundedEnd = index + 1;
        break;
      }
    }
    end = rowBoundedEnd > offset ? rowBoundedEnd : end;
    if (end <= offset) end = Math.min(encoded.length, offset + 1);
    chunks.push(encoded.subarray(offset, end).toString("utf8"));
    offset = end;
  }
  return chunks;
}

/** The longest prefix within `maximumBytes`: whole lines if any fit, else whole characters. */
function outputPrefix(text: string, maximumBytes: number): string {
  const encoded = Buffer.from(text, "utf8");
  const limit = Math.min(encoded.length, maximumBytes);
  const newline = encoded.subarray(0, limit).lastIndexOf(0x0a);
  let end = newline >= 0 ? newline + 1 : limit;
  while (end > 0 && end < encoded.length && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return encoded.subarray(0, end).toString("utf8");
}

export type TerminalHistoryOptions = {
  /** Awaited inside each page read's concurrency slot. Tests hold reads open with it. */
  pageReadHook?: () => Promise<void>;
  /** Shared scheduler, injectable for deterministic tests with real parsers. */
  parser?: HeadlessParseScheduler;
  /** Called before every state serialization. Tests inject serialization failures with it. */
  serializeHook?: (source: "checkpoint" | "snapshot") => void;
  /** Most history directories one root keeps (and scans twice that per prune pass). */
  maxHistoryDirectories?: number;
  /** Most chunks one session queues. Tests lower it instead of appending thousands of chunks. */
  maxPendingChunks?: number;
  /** Most chunks all sessions queue. Tests lower it the same way. */
  maxGlobalPendingChunks?: number;
};

/**
 * Durable terminal history and restorable terminal state for one backend
 * instance: a headless emulator per collected session, its bounded archive
 * segments and checkpoints under `<dataDir>/terminal-history`, and the
 * process-wide retention and memory budgets. Owned by `TerminalRuntime` and
 * reached through `context.runtime.terminals.history` at call time.
 */
export class TerminalHistory {
  private readonly sessions = new Map<string, Session>();
  private readonly sessionConfigurations = new Map<string, TerminalHistoryConfiguration>();
  private readonly historyIoTails = new Map<string, Promise<void>>();
  private readonly historyDisposals = new Map<string, Promise<void>>();
  private readonly pruningHistories = new Map<string, Promise<void>>();
  private readonly rootPruneTails = new Map<string, Promise<void>>();
  private readonly initiallyPrunedRoots = new Set<string>();
  private readonly pruneContinuationTimers = new Set<ReturnType<typeof setTimeout>>();
  private stateEstimatedBytes = 0;
  private queuedBytes = 0;
  private queuedChunks = 0;
  private pageReads = 0;
  private readonly pageWaiters: Array<() => void> = [];
  private enabled = true;
  private sessionBytes = DEFAULT_TERMINAL_HISTORY_RETENTION_MB * 1024 * 1024;
  private globalBytes = DEFAULT_TERMINAL_HISTORY_GLOBAL_RETENTION_MB * 1024 * 1024;
  private completedMaxAgeMs = DEFAULT_TERMINAL_HISTORY_RETENTION_DAYS * 24 * 60 * 60_000;
  private readonly maxDirectories: number;
  private readonly maxPendingChunks: number;
  private readonly maxGlobalPendingChunks: number;
  private readonly pageReadHook: (() => Promise<void>) | null;
  private readonly serializeHook: TerminalHistoryOptions["serializeHook"];
  /** Meters headless parsing so no burst holds the event loop (`parse-scheduler.ts`). */
  private readonly parser: HeadlessParseScheduler;

  constructor(options: TerminalHistoryOptions = {}) {
    this.maxDirectories = Math.max(
      1,
      Math.floor(options.maxHistoryDirectories ?? DEFAULT_MAX_HISTORY_DIRECTORIES),
    );
    this.maxPendingChunks = options.maxPendingChunks ?? TERMINAL_HISTORY_PENDING_CHUNKS;
    this.maxGlobalPendingChunks =
      options.maxGlobalPendingChunks ?? TERMINAL_HISTORY_GLOBAL_PENDING_CHUNKS;
    this.pageReadHook = options.pageReadHook ?? null;
    this.serializeHook = options.serializeHook;
    this.parser = options.parser ?? new HeadlessParseScheduler();
  }

  configureRetention(value: {
    enabled?: unknown;
    sessionMb?: unknown;
    globalMb?: unknown;
    days?: unknown;
  }): void {
    const retention = normalizeTerminalHistoryRetention(value);
    this.enabled = retention.enabled;
    this.sessionBytes = retention.sessionMb * 1024 * 1024;
    this.globalBytes = retention.globalMb * 1024 * 1024;
    this.completedMaxAgeMs = retention.days * 24 * 60 * 60_000;
    for (const session of this.sessions.values()) this.scheduleSessionRetention(session);
  }

  private reclaimStateBytes(requiredBytes: number, excludedSession?: Session): void {
    let remaining = requiredBytes;
    for (const session of this.sessions.values()) {
      if (session === excludedSession) continue;
      if (remaining <= 0) break;
      const rowBytes = session.terminal.cols * TERMINAL_CELL_ESTIMATED_BYTES;
      const rowsToRemove = Math.min(session.scrollback, Math.ceil(remaining / rowBytes));
      if (rowsToRemove <= 0) continue;
      const nextScrollback = session.scrollback - rowsToRemove;
      session.terminal.options.scrollback = nextScrollback;
      session.scrollback = nextScrollback;
      session.manifest.historyTruncated = true;
      const reclaimed = rowsToRemove * rowBytes;
      session.estimatedBytes -= reclaimed;
      this.stateEstimatedBytes = Math.max(0, this.stateEstimatedBytes - reclaimed);
      remaining -= reclaimed;
    }
  }

  private async listHistoryDirectories(root: string): Promise<string[]> {
    try {
      const directory = await fs.opendir(root);
      const entries: string[] = [];
      for await (const entry of directory) {
        if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)) entries.push(entry.name);
        if (entries.length >= this.maxDirectories * 2) break;
      }
      return entries;
    } catch {
      return [];
    }
  }

  private async pruneHistoryDirectory(
    directory: string,
    historyId: string,
    active: (historyId: string) => boolean,
  ): Promise<boolean> {
    await this.historyIoTails.get(historyId)?.catch(() => undefined);
    if (active(historyId)) return false;
    const retired = Array.from(this.sessionConfigurations).filter(
      ([, configuration]) =>
        sessionDirectory(configuration.dataDir, safeHistoryId(configuration.stableIdentity)) ===
        directory,
    );
    const removal = fs.rm(directory, { recursive: true, force: true });
    this.pruningHistories.set(directory, removal);
    try {
      await removal;
      for (const [sessionId, configuration] of retired) {
        if (this.sessionConfigurations.get(sessionId) === configuration)
          this.sessionConfigurations.delete(sessionId);
      }
    } finally {
      this.pruningHistories.delete(directory);
    }
    return true;
  }

  private async pruneHistoryRoot(root: string, activeHistoryId: string): Promise<void> {
    const now = Date.now();
    const expiredCollectors = Array.from(this.sessions.values()).filter(
      (session) =>
        path.dirname(session.directory) === root &&
        session.manifest.completed &&
        session.completedAt !== null &&
        now - session.completedAt > this.completedMaxAgeMs,
    );
    await Promise.allSettled(
      expiredCollectors.map((session) => this.dispose(session.sessionId, false, false)),
    );
    const activeHistoryIds = new Set(
      Array.from(this.sessions.values(), (session) => session.historyId),
    );
    if (activeHistoryId) activeHistoryIds.add(activeHistoryId);
    // The startup prune runs while the gateway already serves (efficiency
    // D-5), so a session may start after the snapshot above: ask again just
    // before removing anything. Sessions are few; this is a short loop.
    const active = (historyId: string): boolean => {
      if (activeHistoryIds.has(historyId)) return true;
      for (const session of this.sessions.values())
        if (session.historyId === historyId) return true;
      return false;
    };
    let total = 0;
    let retainedDirectories = 0;
    let scanLimitReached = false;
    const candidates: Array<{
      directory: string;
      historyId: string;
      completed: boolean;
      updatedAt: number;
      bytes: number;
    }> = [];
    const directory = await fs.opendir(root).catch((error: unknown) => {
      if (!isMissingFile(error)) throw error;
      return null;
    });
    if (!directory) return;
    let scanned = 0;
    for await (const entry of directory) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      scanned += 1;
      if (scanned > this.maxDirectories * 2) {
        scanLimitReached = true;
        break;
      }
      const historyDirectory = path.join(root, entry.name);
      const manifest = await loadJson<Manifest>(
        path.join(historyDirectory, "manifest.json"),
        1024 * 1024,
        true,
      );
      if (!manifest || manifest.formatVersion !== 1 || manifest.historyId !== entry.name) {
        await this.pruneHistoryDirectory(historyDirectory, entry.name, active);
        continue;
      }
      const metadataBytes =
        (await boundedFileSize(path.join(historyDirectory, "manifest.json"), 1024 * 1024, true)) +
        (await boundedFileSize(
          path.join(historyDirectory, "checkpoint.json"),
          3 * 1024 * 1024,
          true,
        ));
      const bytes =
        metadataBytes + manifest.segments.reduce((sum, segment) => sum + segment.bytes, 0);
      if (
        manifest.completed &&
        now - manifest.updatedAt > this.completedMaxAgeMs &&
        (await this.pruneHistoryDirectory(historyDirectory, manifest.historyId, active))
      ) {
        continue;
      }
      total += bytes;
      retainedDirectories += 1;
      if (!activeHistoryIds.has(manifest.historyId)) {
        candidates.push({
          directory: historyDirectory,
          historyId: manifest.historyId,
          completed: manifest.completed,
          updatedAt: manifest.updatedAt,
          bytes,
        });
      }
    }
    candidates.sort(
      (left, right) =>
        Number(right.completed) - Number(left.completed) || left.updatedAt - right.updatedAt,
    );
    let directoriesToRemove = Math.max(0, retainedDirectories - this.maxDirectories);
    for (const candidate of candidates) {
      if (directoriesToRemove <= 0 && total <= this.globalBytes) break;
      if (!(await this.pruneHistoryDirectory(candidate.directory, candidate.historyId, active)))
        continue;
      total -= candidate.bytes;
      directoriesToRemove = Math.max(0, directoriesToRemove - 1);
    }
    if (scanLimitReached) {
      const timer = setTimeout(() => {
        this.pruneContinuationTimers.delete(timer);
        void this.scheduleRootPrune(root);
      }, 0);
      timer.unref?.();
      this.pruneContinuationTimers.add(timer);
    }
  }

  private scheduleRootPrune(
    root: string,
    activeHistoryId = "",
    reportFailure = false,
  ): Promise<void> {
    const previous = this.rootPruneTails.get(root) ?? Promise.resolve();
    const prune = previous.then(() => this.pruneHistoryRoot(root, activeHistoryId));
    const next = prune.catch(() => undefined);
    this.rootPruneTails.set(root, next);
    void next.finally(() => {
      if (this.rootPruneTails.get(root) === next) this.rootPruneTails.delete(root);
    });
    return reportFailure ? prune : next;
  }

  async pruneStorage(dataDir: string): Promise<void> {
    const root = path.join(dataDir, "terminal-history");
    if (!this.enabled) {
      const disposals = Array.from(this.sessions.values())
        .filter((session) => path.dirname(session.directory) === root)
        .map((session) => this.dispose(session.sessionId, true));
      await Promise.allSettled(disposals);
      await fs.rm(root, { recursive: true, force: true });
      this.rootPruneTails.delete(root);
      this.initiallyPrunedRoots.delete(root);
      return;
    }
    // The backend starts this prune without awaiting it (efficiency D-5).
    // Marking the root here means the first session does not queue a second
    // full scan behind it; that session's directory is protected by the
    // live-session check in pruneHistoryRoot.
    this.initiallyPrunedRoots.add(root);
    await this.scheduleRootPrune(root, "", true);
  }

  /**
   * The screen and as much scrollback as fits the target, serialised.
   *
   * The depth halves from `TERMINAL_HISTORY_SCROLLBACK` as many times as the
   * output needs to fit. The search starts at the depth that fitted last time
   * rather than at the deepest, with no measuring-only pass of the screen, and
   * measures each output once, so a steady-state checkpoint serialises the
   * screen once (G-4). Output that outgrew that depth halves it until it
   * fits. A rejected depth blocks growth until enough output is parsed or
   * the scrollback shrinks or is resized. Then try wider windows even if
   * the current window uses more than half the budget.
   *
   * The screen alone is the last resort: it is never cut to fit the target,
   * only refused above the snapshot limit.
   */
  private serializedState(session: Session, source: "checkpoint" | "snapshot"): string {
    this.serializeHook?.(source);
    const pendingBytes = Buffer.byteLength(session.parserCarry, "utf8");
    const availableBytes = TERMINAL_STATE_MAX_BYTES - pendingBytes;
    const targetBytes = Math.min(availableBytes, TERMINAL_STATE_TARGET_BYTES - pendingBytes);
    let scrollback = Math.min(session.fittedScrollback, TERMINAL_HISTORY_SCROLLBACK);
    let output = session.serializer.serialize({ scrollback });
    let outputBytes = Buffer.byteLength(output, "utf8");
    const historyRows = session.terminal.buffer.active.baseY;
    const overshoot = session.scrollbackOvershoot;
    if (
      overshoot &&
      (historyRows < overshoot.historyRows || overshoot.newBytes >= SCROLLBACK_REPROBE_BYTES)
    ) {
      session.scrollbackOvershoot = null;
    }
    while (outputBytes > targetBytes && scrollback > 0) {
      session.scrollbackOvershoot = { historyRows, newBytes: 0 };
      scrollback = Math.floor(scrollback / 2);
      output = session.serializer.serialize({ scrollback });
      outputBytes = Buffer.byteLength(output, "utf8");
    }
    if (outputBytes > availableBytes) {
      // Only the screen alone (depth 0) gets here.
      throw new Error("Current terminal screen exceeds the terminal snapshot limit");
    }
    while (
      !session.scrollbackOvershoot &&
      scrollback < TERMINAL_HISTORY_SCROLLBACK &&
      scrollback < historyRows &&
      outputBytes <= targetBytes
    ) {
      const deeper = Math.min(TERMINAL_HISTORY_SCROLLBACK, Math.max(1, scrollback * 2));
      const deeperOutput = session.serializer.serialize({ scrollback: deeper });
      const deeperBytes = Buffer.byteLength(deeperOutput, "utf8");
      if (deeperBytes > targetBytes) {
        session.scrollbackOvershoot = { historyRows, newBytes: 0 };
        break;
      }
      scrollback = deeper;
      output = deeperOutput;
      outputBytes = deeperBytes;
    }
    session.fittedScrollback = scrollback;
    if (scrollback < historyRows) {
      session.manifest.historyTruncated = true;
    }
    return output;
  }

  private async initialize(session: Session, active: boolean): Promise<void> {
    const previousIo = this.historyIoTails.get(session.historyId);
    await this.pruningHistories.get(session.directory)?.catch(() => undefined);
    await previousIo?.catch(() => undefined);
    await fs.mkdir(session.directory, { recursive: true, mode: 0o700 });
    await fs.chmod(session.directory, 0o700);
    const previousManifest = await loadJson<Manifest>(manifestPath(session));
    const checkpoint = await loadJson<{
      formatVersion: number;
      output: string;
      cols: number;
      rows: number;
      sequence: number;
      revision?: number;
      generation?: number;
      checksum?: string;
      pendingOutput?: string;
    }>(checkpointPath(session), 3 * 1024 * 1024);
    if (previousManifest?.formatVersion === 1 && previousManifest.historyId === session.historyId) {
      const legacySegments =
        previousManifest.archiveRowsVersion === 1 ? [] : [...previousManifest.segments];
      session.incarnation = active ? session.incarnation : previousManifest.incarnation;
      session.manifest = {
        ...previousManifest,
        archiveRowsVersion: 1,
        historyGap: previousManifest.historyGap || session.manifest.historyGap,
        archiveTruncated: previousManifest.archiveTruncated ?? false,
        incarnation: session.incarnation,
        completed: active ? false : previousManifest.completed,
        updatedAt: active ? Date.now() : previousManifest.updatedAt,
      };
      await reconcileCommittedSegments(session, session.manifest);
      session.sequence = previousManifest.latestSequence;
      session.completedAt = session.manifest.completed ? previousManifest.updatedAt : null;
      if (legacySegments.length > 0) {
        for (const segment of legacySegments) {
          await fs.rm(segmentPath(session, segment.number), { force: true });
        }
        session.manifest.segments = [];
        session.manifest.earliestSequence = session.sequence + 1;
        session.manifest.durableThroughSequence = session.sequence;
        session.manifest.archiveTruncated = true;
        session.manifest.historyGap = true;
      }
    }
    const checkpointValid =
      checkpoint?.formatVersion === TERMINAL_STATE_FORMAT_VERSION &&
      typeof checkpoint.output === "string" &&
      typeof checkpoint.pendingOutput === "string" &&
      Buffer.byteLength(checkpoint.pendingOutput, "utf8") <= TERMINAL_PARSER_CARRY_MAX_BYTES &&
      Buffer.byteLength(checkpoint.output, "utf8") +
        Buffer.byteLength(checkpoint.pendingOutput, "utf8") <=
        TERMINAL_STATE_MAX_BYTES &&
      Number.isSafeInteger(checkpoint.sequence) &&
      checkpoint.sequence >= 0 &&
      Number.isSafeInteger(checkpoint.revision) &&
      checkpoint.revision! >= 0 &&
      Number.isSafeInteger(checkpoint.generation) &&
      checkpoint.generation! >= 0 &&
      Number.isSafeInteger(checkpoint.cols) &&
      checkpoint.cols >= 1 &&
      checkpoint.cols <= 1_000 &&
      Number.isSafeInteger(checkpoint.rows) &&
      checkpoint.rows >= 1 &&
      checkpoint.rows <= 1_000 &&
      typeof checkpoint.checksum === "string" &&
      checkpoint.checksum ===
        createHash("sha256")
          .update(checkpoint.output)
          .update("\0")
          .update(checkpoint.pendingOutput)
          .digest("hex");
    if (checkpointValid && checkpoint) {
      const hasQueuedLiveOutput = session.receivedRevision > 0;
      session.terminal.resize(checkpoint.cols, checkpoint.rows);
      await this.parser.write(session.terminal, checkpoint.output);
      if (checkpoint.pendingOutput)
        await this.parser.write(session.terminal, checkpoint.pendingOutput);
      trackParserCarry(session, checkpoint.pendingOutput ?? "");
      session.appliedRevision = checkpoint.revision ?? 0;
      if (!hasQueuedLiveOutput) {
        session.receivedRevision = checkpoint.revision ?? 0;
        session.generation = checkpoint.generation ?? session.generation;
      }
    } else if (checkpoint) {
      session.manifest.historyGap = true;
    }
    await atomicWrite(manifestPath(session), `${JSON.stringify(session.manifest)}\n`);
  }

  configure(input: TerminalHistoryConfiguration): string | null {
    try {
      return this.configureCollector(input, true);
    } catch {
      // Terminal history is a best-effort recovery surface. Resource admission
      // and emulator failures must never prevent the real PTY from starting.
      return null;
    }
  }

  private beginSessionResume(session: Session): Promise<void> {
    session.acceptingOutput = true;
    session.completedAt = null;
    session.parseTail = session.parseTail
      .then(() => {
        if (session.disposed) return;
        session.manifest.completed = false;
        session.completedAt = null;
        session.manifest.updatedAt = Date.now();
      })
      .catch(() => {
        if (!session.disposed) this.markHistoryGap(session);
      });
    return session.parseTail;
  }

  private configureCollector(input: TerminalHistoryConfiguration, active: boolean): string | null {
    const existing = this.sessions.get(input.sessionId);
    if (existing) {
      if (active) void this.beginSessionResume(existing);
      return existing.historyId;
    }
    if (!this.enabled) return null;
    const historyId = safeHistoryId(input.stableIdentity);
    if (!this.sessionConfigurations.has(input.sessionId)) {
      for (const [sessionId, configuration] of this.sessionConfigurations) {
        if (
          sessionId !== input.sessionId &&
          safeHistoryId(configuration.stableIdentity) === historyId
        ) {
          this.sessionConfigurations.delete(sessionId);
        }
      }
      if (this.sessionConfigurations.size >= this.maxDirectories) return null;
    }
    if ((this.sessions.size + 1) * TERMINAL_HISTORY_RECOVERY_RESERVE_BYTES > this.globalBytes) {
      return null;
    }
    const incarnation = randomUUID();
    let availableBytes = Math.max(
      0,
      TERMINAL_STATE_GLOBAL_ESTIMATED_BYTES - this.stateEstimatedBytes,
    );
    const minimumBytes = input.cols * input.rows * TERMINAL_CELL_ESTIMATED_BYTES;
    if (minimumBytes > availableBytes) {
      this.reclaimStateBytes(minimumBytes - availableBytes);
      availableBytes = Math.max(
        0,
        TERMINAL_STATE_GLOBAL_ESTIMATED_BYTES - this.stateEstimatedBytes,
      );
    }
    if (minimumBytes > availableBytes) {
      return null;
    }
    const scrollback = Math.min(
      TERMINAL_HISTORY_SCROLLBACK,
      Math.max(
        0,
        Math.floor(availableBytes / (input.cols * TERMINAL_CELL_ESTIMATED_BYTES)) - input.rows,
      ),
    );
    const estimatedBytes = input.cols * (input.rows + scrollback) * TERMINAL_CELL_ESTIMATED_BYTES;
    const terminal = new HeadlessTerminal({
      allowProposedApi: true,
      cols: input.cols,
      rows: input.rows,
      scrollback,
      disableStdin: true,
      logLevel: "off",
    });
    const serializer = new SerializeAddon();
    terminal.loadAddon(serializer as never);
    const session = {
      sessionId: input.sessionId,
      historyId,
      directory: sessionDirectory(input.dataDir, historyId),
      terminal,
      serializer,
      incarnation,
      generation: input.generation ?? 1,
      receivedRevision: 0,
      appliedRevision: 0,
      sequence: 0,
      initialized: Promise.resolve(),
      parseTail: Promise.resolve(),
      ioTail: Promise.resolve(),
      pending: [],
      numbered: [],
      pendingBytes: 0,
      queuedBytes: 0,
      queuedChunks: 0,
      flushTimer: null,
      flushQueued: false,
      lastCheckpointAt: 0,
      bytesSinceCheckpoint: 0,
      pendingCheckpoint: null,
      manifest: blankManifest(historyId, incarnation, input.environmentId, input.tabId),
      estimatedBytes,
      scrollback,
      fittedScrollback: TERMINAL_HISTORY_SCROLLBACK,
      scrollbackOvershoot: null,
      parserState: "normal",
      parserCarry: "",
      parserCarryBytes: 0,
      parserCarryOverflow: false,
      gapWriteScheduled: false,
      snapshotPromise: null,
      archiveParserState: "normal",
      archivePendingCr: false,
      archiveHighSurrogate: "",
      archiveLineCarry: "",
      archiveCarryBytes: 0,
      archiveGenerationChanged: false,
      archiveSkipLine: false,
      archiveDropped: null,
      completedAt: null,
      disposed: false,
      acceptingOutput: active,
    } satisfies Session;
    session.initialized = this.initialize(session, active).catch(() => {
      session.manifest.historyGap = true;
    });
    session.parseTail = session.initialized;
    session.ioTail = session.initialized;
    this.sessions.set(input.sessionId, session);
    this.sessionConfigurations.set(input.sessionId, { ...input });
    this.stateEstimatedBytes += estimatedBytes;
    for (const activeSession of this.sessions.values())
      this.scheduleSessionRetention(activeSession);
    const root = path.join(input.dataDir, "terminal-history");
    if (!this.initiallyPrunedRoots.has(root)) {
      this.initiallyPrunedRoots.add(root);
      void this.scheduleRootPrune(root, historyId);
    }
    return historyId;
  }

  private ensureSession(sessionId: string): Session | null {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const configuration = this.sessionConfigurations.get(sessionId);
    if (!configuration || this.configureCollector(configuration, false) === null) return null;
    return this.sessions.get(sessionId) ?? null;
  }

  async resume(sessionId: string): Promise<void> {
    let session = this.sessions.get(sessionId);
    if (!session) {
      const configuration = this.sessionConfigurations.get(sessionId);
      if (!configuration || this.configureCollector(configuration, true) === null) return;
      session = this.sessions.get(sessionId);
    }
    if (!session) return;
    await this.beginSessionResume(session);
  }

  private scheduleIo(session: Session, operation: () => Promise<void>): Promise<void> {
    const previous = this.historyIoTails.get(session.historyId) ?? session.ioTail;
    session.ioTail = Promise.allSettled([previous, session.initialized])
      .then(operation)
      .catch(() => {
        session.manifest.historyGap = true;
      });
    this.historyIoTails.set(session.historyId, session.ioTail);
    return session.ioTail;
  }

  private markHistoryGap(session: Session): void {
    session.manifest.historyGap = true;
    if (session.gapWriteScheduled) return;
    session.gapWriteScheduled = true;
    void this.scheduleIo(session, async () => {
      try {
        session.manifest.updatedAt = Date.now();
        await atomicWrite(manifestPath(session), `${JSON.stringify(session.manifest)}\n`);
      } finally {
        session.gapWriteScheduled = false;
      }
    });
  }

  private scheduleFlush(session: Session): void {
    if (session.flushTimer) return;
    session.flushTimer = setTimeout(() => {
      session.flushTimer = null;
      this.flushPending(session);
    }, TERMINAL_HISTORY_FLUSH_MS);
    session.flushTimer.unref?.();
  }

  private releaseQueuedChunk(session: Session, charge: number): void {
    if (charge === 0) return;
    session.queuedBytes = Math.max(0, session.queuedBytes - charge);
    session.queuedChunks = Math.max(0, session.queuedChunks - 1);
    this.queuedBytes = Math.max(0, this.queuedBytes - charge);
    this.queuedChunks = Math.max(0, this.queuedChunks - 1);
  }

  private activeSessionSegmentBudget(): number {
    const aggregateShare =
      Math.floor(this.globalBytes / Math.max(1, this.sessions.size)) -
      TERMINAL_HISTORY_RECOVERY_RESERVE_BYTES;
    return Math.max(
      0,
      Math.min(this.sessionBytes - TERMINAL_HISTORY_RECOVERY_RESERVE_BYTES, aggregateShare),
    );
  }

  private async pruneSessionSegments(session: Session): Promise<void> {
    let total = session.manifest.segments.reduce((sum, entry) => sum + entry.bytes, 0);
    const segmentBudget = this.activeSessionSegmentBudget();
    while (total > segmentBudget && session.manifest.segments.length > 0) {
      const removed = session.manifest.segments.shift();
      if (!removed) break;
      await fs.rm(segmentPath(session, removed.number), { force: true });
      total -= removed.bytes;
      session.manifest.historyTruncated = true;
      session.manifest.archiveTruncated = true;
      session.manifest.earliestSequence =
        session.manifest.segments[0]?.first ?? session.manifest.latestSequence + 1;
    }
  }

  private scheduleSessionRetention(session: Session): void {
    void this.scheduleIo(session, async () => {
      await this.pruneSessionSegments(session);
      session.manifest.updatedAt = Date.now();
      await atomicWrite(manifestPath(session), `${JSON.stringify(session.manifest)}\n`);
    });
  }

  private flushPending(session: Session): void {
    if ((session.pending.length === 0 && session.numbered.length === 0) || session.flushQueued) {
      return;
    }
    session.flushQueued = true;
    void this.scheduleIo(session, async () => {
      // Takes what is pending when it runs, so a backlog becomes one larger
      // write instead of a queue of small ones that each rewrite the manifest.
      session.flushQueued = false;
      this.numberQueuedOutput(session);
      const blocks = session.numbered.splice(0);
      let released = 0;
      try {
        let segment = session.manifest.segments.at(-1);
        let createdSegment = false;
        // Few writes per flush: a write for each record is what made a queue slow
        // to drain.
        let batch = "";
        let batchBytes = 0;
        let batchLast = 0;
        const writeBatch = async (target: Manifest["segments"][number]) => {
          const file = segmentPath(session, target.number);
          try {
            await fs.appendFile(file, batch, { encoding: "utf8", mode: 0o600 });
            await fs.chmod(file, 0o600);
          } catch (error) {
            // appendFile can leave a partial batch, and chmod can fail after a
            // complete append. Keep the file at its last committed boundary so
            // later appends cannot turn the unaccounted tail into durable rows.
            await fs.truncate(file, target.bytes).catch(() => {});
            throw error;
          }
          target.bytes += batchBytes;
          target.last = batchLast;
          session.manifest.durableThroughSequence = batchLast;
          batch = "";
          batchBytes = 0;
        };
        for (const block of blocks) {
          let sequence = block.first;
          for (const text of block.text.split("\n")) {
            const line = `${JSON.stringify({ sequence, at: block.at, text })}\n`;
            const bytes = Buffer.byteLength(line, "utf8");
            if (!segment || segment.bytes + batchBytes + bytes > TERMINAL_HISTORY_SEGMENT_BYTES) {
              if (segment && batchBytes > 0) await writeBatch(segment);
              segment = {
                number: (segment?.number ?? 0) + 1,
                bytes: 0,
                first: sequence,
                last: sequence,
              };
              session.manifest.segments.push(segment);
              createdSegment = true;
            }
            batch += line;
            batchBytes += bytes;
            batchLast = sequence;
            sequence += 1;
            if (batchBytes >= TERMINAL_HISTORY_WRITE_BATCH_BYTES) await writeBatch(segment);
          }
          // Its rows are written or in the bounded batch, so output arriving
          // during this flush can use its slot.
          released += 1;
          this.releaseQueuedChunk(session, block.charge);
        }
        if (segment && batchBytes > 0) await writeBatch(segment);
        await this.pruneSessionSegments(session);
        session.manifest.updatedAt = Date.now();
        await atomicWrite(manifestPath(session), `${JSON.stringify(session.manifest)}\n`);
        if (createdSegment)
          void this.scheduleRootPrune(path.dirname(session.directory), session.historyId);
      } finally {
        for (const block of blocks.slice(released)) this.releaseQueuedChunk(session, block.charge);
      }
    });
  }

  /** Runs sanitized text through the line carry, adding each row it completes to `rows`. */
  private takeArchiveLines(session: Session, sanitized: string, rows: string[]): void {
    let text = sanitized;
    if (session.archiveSkipLine) {
      const lineEnd = text.indexOf("\n");
      if (lineEnd < 0) return;
      text = text.slice(lineEnd + 1);
      session.archiveSkipLine = false;
    }
    const carried = `${session.archiveLineCarry}${text}`;
    let start = 0;
    let newline = carried.indexOf("\n");
    while (newline >= 0) {
      const line = carried.slice(start, newline);
      // A character is at most 3 UTF-8 bytes, so most lines need no encoding.
      if (line.length * 3 <= TERMINAL_HISTORY_RECORD_MAX_BYTES) rows.push(line);
      else rows.push(...splitHistoryRecords(line));
      start = newline + 1;
      newline = carried.indexOf("\n", start);
    }
    let rest = carried.slice(start);
    while (Buffer.byteLength(rest, "utf8") > TERMINAL_HISTORY_RECORD_MAX_BYTES) {
      const [chunk = "", ...remaining] = splitHistoryRecords(rest);
      rows.push(chunk);
      rest = remaining.join("");
    }
    session.archiveLineCarry = rest;
  }

  /** Ends the line and any escape sequence in progress, adding what they held to `rows`. */
  private finishArchiveLine(session: Session, rows: string[]): void {
    this.takeArchiveLines(session, sanitizeHistoryChunk(session, "", true), rows);
    if (session.archiveLineCarry.length > 0) rows.push(session.archiveLineCarry);
    session.archiveLineCarry = "";
    session.archiveParserState = "normal";
    session.archiveSkipLine = false;
  }

  private numberRows(session: Session, rows: string[], at: number, charge: number): void {
    // Carry bytes keep their admission charge across reads and flushes. Transfer
    // that charge to rows only when the carry is completed (or finalized).
    const carryBytes = Buffer.byteLength(session.archiveLineCarry, "utf8");
    const rowCharge = charge + session.archiveCarryBytes - carryBytes;
    session.archiveCarryBytes = carryBytes;
    if (rows.length === 0) {
      this.releaseQueuedChunk(session, rowCharge);
      return;
    }
    if (charge === 0 && rowCharge > 0) {
      // Finalizing the carry creates a block without an incoming chunk slot.
      session.queuedChunks += 1;
      this.queuedChunks += 1;
    }
    const first = session.sequence + 1;
    session.sequence += rows.length;
    session.manifest.latestSequence = session.sequence;
    session.numbered.push({ first, at, text: rows.join("\n"), charge: rowCharge });
  }

  /**
   * Sanitizes queued output, splits it into rows and numbers them, without
   * touching disk. A flush does this when it writes; anything that reads
   * `session.sequence` does it first, because output still queued has no number.
   * Numbered rows and the line carry share the admitted byte charge, so reads
   * cannot release bytes that remain retained in either representation.
   */
  private numberQueuedOutput(session: Session): void {
    for (const chunk of session.pending.splice(0)) {
      const rows: string[] = [];
      if (chunk.generationChanged || chunk.afterDrop) {
        // Either way the output before this chunk has ended. Dropped output may
        // have held the end of an escape sequence, so without this reset the
        // sanitizer could swallow everything after it.
        this.finishArchiveLine(session, rows);
        session.archiveSkipLine = !chunk.generationChanged && chunk.afterDrop === "mid-line";
      }
      const text =
        !chunk.generationChanged && chunk.afterDrop === "after-cr" && chunk.text.startsWith("\n")
          ? chunk.text.slice(1)
          : chunk.text;
      this.takeArchiveLines(session, sanitizeHistoryChunk(session, text), rows);
      this.numberRows(session, rows, chunk.at, chunk.charge);
    }
    session.pendingBytes = 0;
  }

  private flushArchiveLine(session: Session): void {
    this.numberQueuedOutput(session);
    const rows: string[] = [];
    this.finishArchiveLine(session, rows);
    // Transfer the remaining carry charge to the final rows.
    this.numberRows(session, rows, Date.now(), 0);
  }

  private enqueueOutput(
    session: Session,
    text: string,
    textBytes: number,
    at: number,
    generationChanged: boolean,
  ): void {
    const room =
      Math.min(
        TERMINAL_HISTORY_PENDING_BYTES - session.queuedBytes,
        TERMINAL_HISTORY_GLOBAL_PENDING_BYTES - this.queuedBytes,
      ) - TERMINAL_HISTORY_CHUNK_OVERHEAD_BYTES;
    const hasSlot =
      session.queuedChunks < this.maxPendingChunks &&
      this.queuedChunks < this.maxGlobalPendingChunks;
    let admitted = "";
    if (hasSlot && room > 0) {
      admitted = textBytes > room ? outputPrefix(text, room) : text;
    }
    if (admitted.length > 0) {
      const bytes = admitted === text ? textBytes : Buffer.byteLength(admitted, "utf8");
      const charge = bytes + TERMINAL_HISTORY_CHUNK_OVERHEAD_BYTES;
      session.pending.push({
        text: admitted,
        at,
        generationChanged: generationChanged || session.archiveGenerationChanged,
        afterDrop: session.archiveDropped,
        charge,
      });
      session.archiveDropped = null;
      session.archiveGenerationChanged = false;
      session.pendingBytes += charge;
      session.queuedBytes += charge;
      session.queuedChunks += 1;
      this.queuedBytes += charge;
      this.queuedChunks += 1;
      this.scheduleFlush(session);
      if (
        session.pending.length >= TERMINAL_HISTORY_FLUSH_CHUNKS ||
        session.pendingBytes >= TERMINAL_HISTORY_FLUSH_BYTES
      ) {
        this.flushPending(session);
      }
    }
    if (admitted.length < text.length) {
      const last = text.at(-1);
      session.archiveDropped =
        last === "\r" ? "after-cr" : last === "\n" ? "line-start" : "mid-line";
      session.archiveGenerationChanged ||= generationChanged && admitted.length === 0;
      this.markHistoryGap(session);
    }
  }

  private captureCheckpoint(session: Session): string {
    const output = this.serializedState(session, "checkpoint");
    return `${JSON.stringify({
      formatVersion: TERMINAL_STATE_FORMAT_VERSION,
      output,
      cols: session.terminal.cols,
      rows: session.terminal.rows,
      sequence: session.sequence,
      revision: session.appliedRevision,
      generation: session.generation,
      incarnation: session.incarnation,
      at: Date.now(),
      checksum: createHash("sha256")
        .update(output)
        .update("\0")
        .update(session.parserCarry)
        .digest("hex"),
      pendingOutput: session.parserCarry,
    })}\n`;
  }

  private queueCheckpoint(session: Session, checkpoint: string): void {
    const writeAlreadyQueued = session.pendingCheckpoint !== null;
    session.pendingCheckpoint = checkpoint;
    if (writeAlreadyQueued) return;
    // Only coalesce already serialized screens. An invalid later boundary
    // cannot supersede a usable predecessor, and slow disk I/O holds at most
    // one pending snapshot besides the write in progress.
    void this.scheduleIo(session, async () => {
      const pending = session.pendingCheckpoint!;
      session.pendingCheckpoint = null;
      await atomicWrite(checkpointPath(session), pending);
    });
  }

  private scheduleCheckpoint(session: Session): void {
    const now = Date.now();
    if (
      session.bytesSinceCheckpoint < 1024 * 1024 &&
      now - session.lastCheckpointAt < TERMINAL_CHECKPOINT_MS
    ) {
      return;
    }
    session.lastCheckpointAt = now;
    session.bytesSinceCheckpoint = 0;
    session.parseTail = session.parseTail
      .then(() => {
        if (session.disposed || session.parserCarryOverflow) return;
        this.numberQueuedOutput(session);
        this.queueCheckpoint(session, this.captureCheckpoint(session));
      })
      .catch(() => {
        // A pathological screen can exceed the snapshot bound. Keep the
        // parser usable and preserve the last checkpoint we could serialize.
        this.markHistoryGap(session);
      });
  }

  /**
   * `bytes` is `text`'s UTF-8 length when the caller has measured it, so a
   * PTY chunk is measured once on its way through (G-10).
   */
  append(
    sessionId: string,
    text: string,
    revision: number,
    generation: number,
    bytes = Buffer.byteLength(text, "utf8"),
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session || !text || !session.acceptingOutput) return;
    session.manifest.completed = false;
    session.completedAt = null;
    const generationChanged = session.generation !== generation;
    if (generationChanged) {
      session.incarnation = randomUUID();
      session.manifest.incarnation = session.incarnation;
      session.appliedRevision = 0;
    }
    session.receivedRevision = revision;
    session.generation = generation;
    session.manifest.updatedAt = Date.now();
    const at = Date.now();
    session.bytesSinceCheckpoint += bytes;
    this.enqueueOutput(session, text, bytes, at, generationChanged);
    session.parseTail = session.parseTail
      .then(async () => {
        if (session.disposed) return;
        if (generationChanged) {
          session.terminal.reset();
          session.fittedScrollback = TERMINAL_HISTORY_SCROLLBACK;
          session.scrollbackOvershoot = null;
          session.parserState = "normal";
          session.parserCarry = "";
          session.parserCarryBytes = 0;
          session.parserCarryOverflow = false;
        }
        trackParserCarry(session, text);
        const scrollbackAtCapacity = session.terminal.buffer.active.baseY >= session.scrollback;
        await this.parser.write(session.terminal, text);
        if (session.scrollbackOvershoot) {
          session.scrollbackOvershoot.newBytes = Math.min(
            SCROLLBACK_REPROBE_BYTES,
            session.scrollbackOvershoot.newBytes + bytes,
          );
        }
        if (
          scrollbackAtCapacity ||
          (session.terminal.buffer.active.baseY >= session.scrollback &&
            bytes > session.terminal.cols * session.terminal.rows)
        ) {
          session.manifest.historyTruncated = true;
        }
        session.appliedRevision = revision;
      })
      .catch(() => {
        if (!session.disposed) this.markHistoryGap(session);
      });
    this.scheduleCheckpoint(session);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    let available =
      TERMINAL_STATE_GLOBAL_ESTIMATED_BYTES - this.stateEstimatedBytes + session.estimatedBytes;
    const desiredEstimate = cols * (rows + session.scrollback) * TERMINAL_CELL_ESTIMATED_BYTES;
    if (desiredEstimate > available) {
      this.reclaimStateBytes(desiredEstimate - available, session);
      available =
        TERMINAL_STATE_GLOBAL_ESTIMATED_BYTES - this.stateEstimatedBytes + session.estimatedBytes;
    }
    const minimumEstimate = cols * rows * TERMINAL_CELL_ESTIMATED_BYTES;
    if (minimumEstimate > available) {
      this.markHistoryGap(session);
      void this.dispose(sessionId).catch(() => undefined);
      return;
    }
    const nextScrollback = Math.min(
      session.scrollback,
      Math.max(0, Math.floor(available / (cols * TERMINAL_CELL_ESTIMATED_BYTES)) - rows),
    );
    if (nextScrollback < session.scrollback) session.manifest.historyTruncated = true;
    session.terminal.options.scrollback = nextScrollback;
    session.scrollback = nextScrollback;
    const nextEstimate = cols * (rows + nextScrollback) * TERMINAL_CELL_ESTIMATED_BYTES;
    this.stateEstimatedBytes += nextEstimate - session.estimatedBytes;
    session.estimatedBytes = nextEstimate;
    session.parseTail = session.parseTail
      .then(() => {
        if (session.disposed) return;
        session.terminal.resize(cols, rows);
        session.scrollbackOvershoot = null;
      })
      .catch(() => {
        if (!session.disposed) this.markHistoryGap(session);
      });
    this.scheduleCheckpoint(session);
  }

  private async persistCurrentCheckpoint(session: Session): Promise<void> {
    await session.parseTail.catch(() => {
      this.markHistoryGap(session);
    });
    if (session.disposed) return;
    this.numberQueuedOutput(session);
    try {
      if (session.parserCarryOverflow) this.markHistoryGap(session);
      else this.queueCheckpoint(session, this.captureCheckpoint(session));
    } catch {
      this.markHistoryGap(session);
    }
    await this.scheduleIo(session, async () => {
      session.manifest.updatedAt = Date.now();
      await atomicWrite(manifestPath(session), `${JSON.stringify(session.manifest)}\n`);
    });
  }

  private async evictCompletedSessions(): Promise<void> {
    const completed = Array.from(this.sessions.values())
      .filter((session) => session.manifest.completed && session.completedAt !== null)
      .sort((left, right) => left.completedAt! - right.completedAt!);
    const excess = completed.slice(
      0,
      Math.max(0, completed.length - MAX_COMPLETED_RESIDENT_SESSIONS),
    );
    await Promise.allSettled(
      excess.map((session) => this.dispose(session.sessionId, false, true, true)),
    );
  }

  /**
   * The visible screen, without parsing anything for it. Null when the session
   * keeps no history or its parser is still behind the output it received.
   */
  screen(sessionId: string): TerminalScreen | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.disposed || session.appliedRevision !== session.receivedRevision) {
      return null;
    }
    const { rows, buffer } = session.terminal;
    const { active } = buffer;
    return {
      revision: session.appliedRevision,
      cursorRow: active.cursorY,
      rows: Array.from(
        { length: rows },
        (_, row) => active.getLine(active.baseY + row)?.translateToString(true) ?? "",
      ),
    };
  }

  async stateSnapshot(sessionId: string): Promise<TerminalStateSnapshot | null> {
    const session = this.ensureSession(sessionId);
    if (!session) return null;
    if (!session.snapshotPromise) {
      session.snapshotPromise = (async () => {
        await session.parseTail;
        if (session.parserCarryOverflow) {
          throw new Error("Terminal snapshot is unavailable during an oversized control sequence");
        }
        this.numberQueuedOutput(session);
        return {
          formatVersion: TERMINAL_STATE_FORMAT_VERSION,
          mode: "state",
          output: this.serializedState(session, "snapshot"),
          pendingOutput: session.parserCarry,
          generation: session.generation,
          revision: session.appliedRevision,
          historyId: session.historyId,
          incarnation: session.incarnation,
          cols: session.terminal.cols,
          rows: session.terminal.rows,
          earliestSequence: session.manifest.earliestSequence,
          latestSequence: session.sequence,
          historyTruncated: session.manifest.historyTruncated,
          historyGap: session.manifest.historyGap,
          completed: session.manifest.completed,
        } satisfies TerminalStateSnapshot;
      })().finally(() => {
        session.snapshotPromise = null;
      });
    }
    const snapshot = await session.snapshotPromise;
    if (session.manifest.completed) await this.evictCompletedSessions();
    return snapshot;
  }

  async complete(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.acceptingOutput = false;
    session.manifest.completed = true;
    session.completedAt = Date.now();
    session.manifest.updatedAt = Date.now();
    session.parseTail = session.parseTail.then(() => {
      if (session.disposed) return;
      this.flushArchiveLine(session);
      this.flushPending(session);
    });
    await this.persistCurrentCheckpoint(session);
    await this.evictCompletedSessions();
    await this.scheduleRootPrune(path.dirname(session.directory));
  }

  dispose(
    sessionId: string,
    removeHistory = false,
    schedulePruneAfter = true,
    preserveConfiguration = false,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      if (!preserveConfiguration) this.sessionConfigurations.delete(sessionId);
      return Promise.resolve();
    }
    if (session.flushTimer) clearTimeout(session.flushTimer);
    session.acceptingOutput = false;
    session.parseTail = session.parseTail.then(() => {
      this.flushArchiveLine(session);
      this.flushPending(session);
    });
    this.sessions.delete(sessionId);
    if (!preserveConfiguration) this.sessionConfigurations.delete(sessionId);
    this.stateEstimatedBytes = Math.max(0, this.stateEstimatedBytes - session.estimatedBytes);
    const disposal = (async () => {
      await session.parseTail.catch(() => undefined);
      await session.ioTail.catch(() => undefined);
      session.disposed = true;
      session.serializer.dispose();
      session.terminal.dispose();
      if (removeHistory) await fs.rm(session.directory, { recursive: true, force: true });
      else if (schedulePruneAfter) await this.scheduleRootPrune(path.dirname(session.directory));
    })();
    this.historyDisposals.set(session.historyId, disposal);
    void disposal
      .finally(() => {
        if (this.historyDisposals.get(session.historyId) === disposal) {
          this.historyDisposals.delete(session.historyId);
        }
        if (this.historyIoTails.get(session.historyId) === session.ioTail) {
          this.historyIoTails.delete(session.historyId);
        }
      })
      .catch(() => undefined);
    return disposal;
  }

  /** Remove history for an explicit tab or environment deletion, including dormant archives. */
  async deleteHistories(input: {
    dataDir: string;
    environmentId: string;
    tabId?: string;
  }): Promise<void> {
    const root = path.join(input.dataDir, "terminal-history");
    const targets = new Set<string>();
    for (const session of Array.from(this.sessions.values())) {
      if (
        session.manifest.environmentId === input.environmentId &&
        (input.tabId === undefined || session.manifest.tabId === input.tabId)
      ) {
        targets.add(session.historyId);
        void this.dispose(session.sessionId);
      }
    }
    for (const [sessionId, configuration] of Array.from(this.sessionConfigurations)) {
      if (
        configuration.environmentId === input.environmentId &&
        (input.tabId === undefined || configuration.tabId === input.tabId)
      ) {
        targets.add(safeHistoryId(configuration.stableIdentity));
        this.sessionConfigurations.delete(sessionId);
      }
    }
    const entries = await this.listHistoryDirectories(root);
    for (const entry of entries) {
      const manifest = await loadJson<Manifest>(path.join(root, entry, "manifest.json"));
      if (
        manifest?.formatVersion === 1 &&
        manifest.environmentId === input.environmentId &&
        (input.tabId === undefined || manifest.tabId === input.tabId)
      ) {
        targets.add(entry);
      }
    }
    for (const historyId of targets) {
      await this.historyDisposals.get(historyId)?.catch(() => undefined);
      await this.historyIoTails.get(historyId)?.catch(() => undefined);
      await fs.rm(sessionDirectory(input.dataDir, historyId), { recursive: true, force: true });
      this.historyIoTails.delete(historyId);
    }
  }

  private async acquirePageRead(): Promise<void> {
    if (this.pageReads < TERMINAL_HISTORY_PAGE_CONCURRENCY && this.pageWaiters.length === 0) {
      this.pageReads += 1;
      return;
    }
    await new Promise<void>((resolve) => this.pageWaiters.push(resolve));
  }

  private releasePageRead(): void {
    const waiter = this.pageWaiters.shift();
    if (waiter) waiter();
    else this.pageReads = Math.max(0, this.pageReads - 1);
  }

  async page(sessionId: string, cursor?: string): Promise<TerminalHistoryPage | null> {
    const session = this.ensureSession(sessionId);
    if (!session) return null;
    if (session.flushTimer) clearTimeout(session.flushTimer);
    session.flushTimer = null;
    await session.parseTail;
    this.flushPending(session);
    // Queue the entire read with writes and retention. Waiting for the current
    // tail alone lets a later flush expose a partial batch or an empty segment.
    let page: TerminalHistoryPage | null = null;
    let failure: { error: unknown } | undefined;
    await this.scheduleIo(session, async () => {
      try {
        page = await this.readPage(session, cursor);
      } catch (error) {
        failure = { error };
      }
    });
    if (failure) throw failure.error;
    if (session.manifest.completed) await this.evictCompletedSessions();
    return page;
  }

  private async readPage(session: Session, cursor?: string): Promise<TerminalHistoryPage> {
    await this.acquirePageRead();
    try {
      await this.pageReadHook?.();
      const upper = cursor === undefined ? session.sequence + 1 : decodeCursor(session, cursor);
      const records: HistoryRecord[] = [];
      let bytes = 0;
      let rowCount = 0;
      let pageFull = false;
      for (const segment of session.manifest.segments.toReversed()) {
        if (segment.first >= upper) continue;
        if (
          (await boundedFileSize(
            segmentPath(session, segment.number),
            TERMINAL_HISTORY_SEGMENT_BYTES + TERMINAL_HISTORY_RECORD_MAX_BYTES,
          )) === 0
        ) {
          this.markHistoryGap(session);
          continue;
        }
        const contents = await fs
          .readFile(segmentPath(session, segment.number), "utf8")
          .catch(() => "");
        const lines = contents.trimEnd().split("\n");
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          let record: HistoryRecord;
          try {
            record = JSON.parse(lines[index]!) as HistoryRecord;
          } catch {
            this.markHistoryGap(session);
            continue;
          }
          if (
            !Number.isSafeInteger(record.sequence) ||
            record.sequence < 1 ||
            !Number.isFinite(record.at) ||
            typeof record.text !== "string" ||
            Buffer.byteLength(record.text, "utf8") > TERMINAL_HISTORY_RECORD_MAX_BYTES
          ) {
            this.markHistoryGap(session);
            continue;
          }
          if (record.sequence >= upper) continue;
          const size = Buffer.byteLength(record.text, "utf8");
          const recordRows = 1;
          if (
            records.length > 0 &&
            (bytes + size > TERMINAL_HISTORY_PAGE_MAX_BYTES ||
              rowCount + recordRows > TERMINAL_HISTORY_PAGE_MAX_ROWS)
          ) {
            pageFull = true;
            break;
          }
          records.push(record);
          bytes += size;
          rowCount += recordRows;
          if (rowCount >= TERMINAL_HISTORY_PAGE_MAX_ROWS) break;
        }
        if (
          pageFull ||
          rowCount >= TERMINAL_HISTORY_PAGE_MAX_ROWS ||
          bytes >= TERMINAL_HISTORY_PAGE_MAX_BYTES
        )
          break;
      }
      records.reverse();
      const rows = records.map((record) => ({ id: `${record.sequence}:0`, text: record.text }));
      const first = records[0]?.sequence;
      const earliestAvailable = first === undefined || first <= session.manifest.earliestSequence;
      return {
        formatVersion: 1,
        historyId: session.historyId,
        rows,
        previousCursor:
          earliestAvailable || first === undefined ? null : encodeCursor(session, first),
        earliestAvailable,
        historyTruncated: session.manifest.archiveTruncated,
        historyGap: session.manifest.historyGap,
      };
    } finally {
      this.releasePageRead();
    }
  }

  async flush(quiesce = false): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const session of this.sessions.values()) {
      if (quiesce) session.acceptingOutput = false;
      if (session.flushTimer) clearTimeout(session.flushTimer);
      session.flushTimer = null;
      session.parseTail = session.parseTail.then(() => {
        this.flushArchiveLine(session);
        this.flushPending(session);
      });
      pending.push(this.persistCurrentCheckpoint(session).catch(() => undefined));
    }
    await Promise.allSettled(pending);
  }

  /**
   * Resolves once no history write, disposal or prune is in flight, including
   * work one of them queued while it ran. Disposal and completion are not
   * awaited by their callers, so a test awaits this before removing the data
   * directory they write into.
   */
  async settled(): Promise<void> {
    let previous = new Set<Promise<unknown>>();
    while (true) {
      const pending = new Set<Promise<unknown>>([
        ...Array.from(this.sessions.values(), (session) => session.parseTail),
        ...Array.from(this.sessions.values(), (session) => session.ioTail),
        ...this.historyIoTails.values(),
        ...this.historyDisposals.values(),
        ...this.rootPruneTails.values(),
      ]);
      if (Array.from(pending).every((promise) => previous.has(promise))) return;
      await Promise.allSettled(pending);
      previous = pending;
    }
  }

  /** Resident collectors, remembered configurations and queue usage; for tests and diagnostics. */
  stats(): {
    sessions: number;
    configurations: number;
    estimatedStateBytes: number;
    queuedBytes: number;
    queuedChunks: number;
    pageReads: number;
  } {
    return {
      sessions: this.sessions.size,
      configurations: this.sessionConfigurations.size,
      estimatedStateBytes: this.stateEstimatedBytes,
      queuedBytes: this.queuedBytes,
      queuedChunks: this.queuedChunks,
      pageReads: this.pageReads,
    };
  }

  /**
   * Clears every timer this history owns; called once by
   * `TerminalRuntime.shutdown()`. Collectors stay usable: the backend's awaited
   * `flush(true)` runs later in shutdown and persists their pending records and
   * final checkpoints.
   */
  shutdown(): void {
    for (const session of this.sessions.values()) {
      if (session.flushTimer) clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    for (const timer of this.pruneContinuationTimers) clearTimeout(timer);
    this.pruneContinuationTimers.clear();
  }
}
