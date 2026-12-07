/**
 * History from before a hydrated transcript's first row.
 *
 * `readPersistedSessionMessages` hydrates a session through the SDK's
 * `getSessionMessages`, which returns the conversation chain that ends at the
 * newest row and begins at the most recent compaction: a `compact_boundary`
 * row has no parent, so the chain stops there. Everything before it is still
 * in the rollout. Without this module a long-lived session's loadable history
 * began at its last compaction, and a tab that paged back to it had nothing
 * older to offer.
 *
 * Earlier history is served in blocks (`BridgeEarlierHistory`): block 1 is
 * the chain that ended where the hydrated transcript begins, block 2 the one
 * before that, and so on to the start of the conversation. A block is read
 * only when a page or a detail asks for it:
 *
 * 1. The rollout is scanned once, up to the hydrated transcript's first row,
 *    for the byte ranges of its compaction boundaries. Only lines that
 *    mention a boundary are parsed.
 * 2. The lines between the boundary a block ends at and the boundary two
 *    before it are parsed and handed to the SDK as a session store, so the
 *    SDK rebuilds the chain exactly as it does on hydration, including the
 *    rows a compaction preserved from the segment before its own. The window
 *    widens when the chain turns out to begin outside it (a rewound branch).
 * 3. The SDK's rows go through the same normalizer as hydration, so an
 *    earlier row renders as it did before the compaction.
 *
 * The first row the SDK returns for a block is the boundary that began it,
 * which is where the next block ends. A block that begins with anything else
 * is the start of the conversation.
 *
 * A row a compaction preserved is in two chains: the one it was written in
 * and the one it was carried into. It is served once, in the newer block, so
 * each block drops the rows the block after it already holds.
 *
 * Nothing here changes a session: no message array is replaced, no epoch
 * moves and no liveness clock is touched. Blocks are cached in one bounded
 * store for the process; everything else is derived again on demand.
 *
 * `sessionStore` is an alpha SDK option. `earlier-history.test.ts` reads a
 * compacted rollout through the real SDK, so a bump that changes what a
 * store-backed read returns fails there.
 */
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  BRIDGE_EARLIER_BLOCKS_MAX,
  type BridgeEarlierBlock,
  type BridgeEarlierHistory,
} from "@orkestrator/protocol/node/bridge-transcript-summary";
import type { NormalizedMessage, SessionState } from "../types/index.js";
import { claudeProjectsDir } from "./claude-home.js";
import { commandChangeJournal, overlayCommandChanges } from "./command-changes.js";
import { claudeSdk, currentWorkingDirectory } from "./session-manager-core.js";
import { normalizePersistedSessionMessages } from "./session-manager-messages.js";
import { rehydrateSubagentParts } from "./session-manager-subagent-rehydration.js";

const log = createLogger("bridge.claude");

/** Blocks kept for the whole process, most recently used last. */
export const EARLIER_BLOCK_CACHE_MAX_BLOCKS = 8;
/** Rollout bytes the cached blocks were read from, as the measure of their size. */
export const EARLIER_BLOCK_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** Largest stretch of a rollout one block read parses. */
export const EARLIER_WINDOW_MAX_BYTES = 128 * 1024 * 1024;
/** Project directories searched for a rollout that is not under the working directory's own. */
const MAX_PROJECT_DIRECTORIES = 4096;
const SCAN_CHUNK_BYTES = 1024 * 1024;
/** Bytes parsed between two yields to the event loop, which also runs live turns. */
const PARSE_YIELD_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
const BOUNDARY_MARKER = Buffer.from('"compact_boundary"');
/** The SDK's session ids, which are also the rollout's file name. */
const SDK_SESSION_ID = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;

/** One main-chain compaction boundary's line in the rollout. */
interface RolloutBoundary {
  uuid: string;
  /** Byte offset of the line's first byte. */
  start: number;
  /** Byte offset just past the line's newline. */
  end: number;
}

interface RolloutIndex {
  path: string;
  /** Boundaries in file order, ending with the hydrated transcript's own. */
  boundaries: RolloutBoundary[];
  byUuid: Map<string, number>;
}

interface EarlierState {
  sdkSessionId: string;
  /** Transcript epoch the hydrated history was installed under. */
  epoch: number;
  /**
   * The boundary each block ends at, by ordinal. `cuts[1]` is the first row
   * of the hydrated transcript; reading block `n` records `cuts[n + 1]`.
   */
  cuts: Array<string | undefined>;
  /** The oldest block's ordinal, once a read reached the conversation's start. */
  lastOrdinal?: number;
  /** The hydrated transcript begins the conversation after all. */
  none: boolean;
  index?: Promise<RolloutIndex | undefined>;
  /** Reads of one session run one at a time, so two pages never parse one block twice. */
  queue: Promise<unknown>;
}

interface CachedBlock {
  /** Every row the SDK's chain produced, before the newer block's rows are dropped. */
  messages: NormalizedMessage[];
  hasEarlier: boolean;
  bytes: number;
  /** `messages` without the rows the block after this one holds. */
  served?: NormalizedMessage[];
}

/** Kept off `SessionState`, as the transcript's observed version is. */
const states = new WeakMap<SessionState, EarlierState>();
const blockCache = new Map<string, CachedBlock>();
let blockCacheBytes = 0;

const END_OF_HISTORY: BridgeEarlierBlock = { messages: [], hasEarlier: false };

/**
 * Record where a just-installed hydrated transcript begins.
 *
 * `first` is the first record the SDK returned for it. A `system` record
 * there is a candidate compaction boundary; the SDK does not say which kind
 * of system record it is, so the first read confirms it against the rollout.
 * Call after `resetTranscriptEpoch`, so the state names the epoch the
 * history was installed under and any later epoch ignores it.
 */
export function noteHydratedTranscriptStart(
  session: SessionState,
  first: { type?: unknown; uuid?: unknown } | undefined,
): void {
  if (
    !session.sdkSessionId ||
    session.transcriptEpoch === undefined ||
    first?.type !== "system" ||
    typeof first.uuid !== "string" ||
    !first.uuid
  ) {
    states.delete(session);
    return;
  }
  const cuts: Array<string | undefined> = [];
  cuts[1] = first.uuid;
  states.set(session, {
    sdkSessionId: session.sdkSessionId,
    epoch: session.transcriptEpoch,
    cuts,
    none: false,
    queue: Promise.resolve(),
  });
}

/**
 * The earlier history of the transcript a session holds under `epoch`, or
 * undefined when it has none to offer: the transcript was not hydrated from
 * a rollout, has been replaced since, or was found to begin the conversation.
 */
export function earlierHistoryFor(
  session: SessionState,
  epoch: number,
): BridgeEarlierHistory | undefined {
  const state = states.get(session);
  if (!state || state.epoch !== epoch || state.none) return undefined;
  return {
    available: true,
    read: (ordinal) => {
      const read = state.queue.then(() =>
        readBlock(session, state, ordinal).catch((error: unknown) => {
          // Content-free: an error's message can quote a path or a rollout line.
          log.warn("transcript.earlier-read-failed", {
            reason: String(
              (error as { code?: unknown } | null)?.code ??
                (error instanceof Error ? error.name : "unknown"),
            ).slice(0, 64),
          });
          return undefined;
        }),
      );
      state.queue = read;
      return read;
    },
  };
}

/** Exported for tests: drop every cached block. */
export function resetEarlierHistoryForTesting(): void {
  blockCache.clear();
  blockCacheBytes = 0;
}

/** Exported for tests: how much the block cache holds. */
export function earlierHistoryCacheForTesting(): { blocks: number; bytes: number } {
  return { blocks: blockCache.size, bytes: blockCacheBytes };
}

async function readBlock(
  session: SessionState,
  state: EarlierState,
  ordinal: number,
): Promise<BridgeEarlierBlock | undefined> {
  if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > BRIDGE_EARLIER_BLOCKS_MAX) {
    return undefined;
  }
  if (state.none) return END_OF_HISTORY;
  if (state.lastOrdinal !== undefined && ordinal > state.lastOrdinal) return END_OF_HISTORY;
  const block = await rawBlock(state, ordinal);
  if (!block) return state.none ? END_OF_HISTORY : undefined;
  if (!block.served) {
    const newer = ordinal === 1 ? session.messages : (await rawBlock(state, ordinal - 1))?.messages;
    if (!newer) return undefined;
    const held = new Set(newer.map((message) => message.id));
    block.served = block.messages.filter((message) => !held.has(message.id));
  }
  return { messages: block.served, hasEarlier: block.hasEarlier };
}

function cacheKey(state: EarlierState, ordinal: number): string {
  return `${state.sdkSessionId}:${state.epoch}:${ordinal}`;
}

function cacheBlock(key: string, block: CachedBlock): void {
  // A block larger than the whole budget is served and read again next time.
  if (block.bytes > EARLIER_BLOCK_CACHE_MAX_BYTES) return;
  blockCache.set(key, block);
  blockCacheBytes += block.bytes;
  for (const [oldest, cached] of Array.from(blockCache)) {
    if (
      blockCache.size <= EARLIER_BLOCK_CACHE_MAX_BLOCKS &&
      blockCacheBytes <= EARLIER_BLOCK_CACHE_MAX_BYTES
    ) {
      break;
    }
    if (oldest === key) continue;
    blockCache.delete(oldest);
    blockCacheBytes -= cached.bytes;
  }
}

/** Block `ordinal` as the SDK's chain gives it, from the cache or the rollout. */
async function rawBlock(state: EarlierState, ordinal: number): Promise<CachedBlock | undefined> {
  const key = cacheKey(state, ordinal);
  const cached = blockCache.get(key);
  if (cached) {
    blockCache.delete(key);
    blockCache.set(key, cached);
    return cached;
  }
  // A cursor for block `n + 1` is minted only by a read of block `n`, which
  // recorded this cut. One that names a block nothing has reached is not ours.
  const cut = state.cuts[ordinal];
  if (!cut) return undefined;
  const pendingIndex = (state.index ??= buildRolloutIndex(state));
  let index: RolloutIndex | undefined;
  try {
    index = await pendingIndex;
  } catch (error) {
    // A failed scan is not an answer; the next read scans again.
    if (state.index === pendingIndex) state.index = undefined;
    throw error;
  }
  if (!index) return undefined;
  const cutIndex = index.byUuid.get(cut);
  if (cutIndex === undefined) return undefined;
  const cutBoundary = index.boundaries[cutIndex]!;

  const sdk = await claudeSdk();
  const dir = currentWorkingDirectory();
  for (let segments = 2; ; segments *= 2) {
    const first = cutIndex - segments;
    // The window starts just past a boundary's own line: that boundary's
    // preserved rows are before the window, and nothing in the window needs it.
    const windowStart = first >= 0 ? index.boundaries[first]!.end : 0;
    if (cutBoundary.start - windowStart > EARLIER_WINDOW_MAX_BYTES) return undefined;
    const entries = await readRolloutEntries(index.path, windowStart, cutBoundary.start);
    const persisted = await sdk.getSessionMessages(state.sdkSessionId, {
      dir,
      includeSystemMessages: true,
      sessionStore: { load: async () => entries, append: async () => undefined },
    });
    const head = persisted[0] as { type?: unknown; uuid?: unknown } | undefined;
    const nextIndex =
      head?.type === "system" && typeof head.uuid === "string"
        ? index.byUuid.get(head.uuid)
        : undefined;
    const beginsAtBoundary = nextIndex !== undefined && nextIndex < cutIndex;
    // A chain that begins at neither a boundary nor the rollout's first line
    // was cut by the window: it belongs to a branch that began further back.
    if (!beginsAtBoundary && windowStart > 0) continue;

    const normalized = normalizePersistedSessionMessages(
      persisted as Parameters<typeof normalizePersistedSessionMessages>[0],
    );
    await rehydrateSubagentParts(sdk, state.sdkSessionId, dir, normalized.messages).catch(
      () => undefined,
    );
    const commandChanges = await commandChangeJournal(state.sdkSessionId)
      ?.read()
      .catch(() => undefined);
    if (commandChanges) overlayCommandChanges(normalized.messages, commandChanges);

    const hasEarlier = beginsAtBoundary && ordinal < BRIDGE_EARLIER_BLOCKS_MAX;
    if (hasEarlier) state.cuts[ordinal + 1] = index.boundaries[nextIndex]!.uuid;
    else state.lastOrdinal = ordinal;
    const block: CachedBlock = {
      messages: normalized.messages,
      hasEarlier,
      bytes: cutBoundary.start - (beginsAtBoundary ? index.boundaries[nextIndex]!.start : 0),
    };
    cacheBlock(key, block);
    return block;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * The session's rollout: under the working directory's own project directory,
 * where the CLI writes it, or else in the one other project directory that
 * holds a file of that name (the CLI names a long path's directory with a
 * hash this module does not reproduce).
 */
async function rolloutPath(sdkSessionId: string): Promise<string | undefined> {
  if (!SDK_SESSION_ID.test(sdkSessionId)) return undefined;
  const projects = claudeProjectsDir();
  const file = `${sdkSessionId}.jsonl`;
  const own = join(projects, currentWorkingDirectory().replace(/[^a-zA-Z0-9]/g, "-"), file);
  if (await isFile(own)) return own;
  let names: string[];
  try {
    names = await readdir(projects);
  } catch {
    return undefined;
  }
  let found: string | undefined;
  for (const name of names.slice(0, MAX_PROJECT_DIRECTORIES)) {
    const candidate = join(projects, name, file);
    if (!(await isFile(candidate))) continue;
    if (found) return undefined;
    found = candidate;
  }
  return found;
}

function parsedLine(line: Buffer): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line.toString("utf8")) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The rollout's compaction boundaries up to the hydrated transcript's first
 * row. Marks the state `none` when that row is not a boundary: the
 * transcript then begins the conversation and there is nothing before it.
 */
async function buildRolloutIndex(state: EarlierState): Promise<RolloutIndex | undefined> {
  const path = await rolloutPath(state.sdkSessionId);
  if (!path) return undefined;
  const root = state.cuts[1]!;
  const rootMarker = Buffer.from(root);
  const boundaries: RolloutBoundary[] = [];
  let rootIsBoundary: boolean | undefined;

  const handle = await open(path, "r");
  try {
    let position = 0;
    let lineStart = 0;
    let pending: Buffer[] = [];
    const inspect = (line: Buffer, start: number, end: number): boolean => {
      const mentionsRoot = line.includes(rootMarker);
      if (!mentionsRoot && !line.includes(BOUNDARY_MARKER)) return false;
      const record = parsedLine(line);
      if (!record || typeof record.uuid !== "string") return false;
      const boundary =
        record.type === "system" &&
        record.subtype === "compact_boundary" &&
        record.isSidechain !== true;
      if (boundary) boundaries.push({ uuid: record.uuid, start, end });
      if (record.uuid !== root) return false;
      rootIsBoundary = boundary;
      return true;
    };
    scan: for (;;) {
      const chunk = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, SCAN_CHUNK_BYTES, position);
      if (bytesRead === 0) break;
      let from = 0;
      for (;;) {
        const newline = chunk.indexOf(NEWLINE, from);
        if (newline === -1 || newline >= bytesRead) break;
        const piece = chunk.subarray(from, newline);
        const line = pending.length > 0 ? Buffer.concat([...pending, piece]) : piece;
        pending = [];
        const end = position + newline + 1;
        if (inspect(line, lineStart, end)) break scan;
        lineStart = end;
        from = newline + 1;
      }
      if (from < bytesRead) pending.push(chunk.subarray(from, bytesRead));
      position += bytesRead;
    }
    if (rootIsBoundary === undefined && pending.length > 0) {
      inspect(Buffer.concat(pending), lineStart, position);
    }
  } finally {
    await handle.close();
  }
  if (rootIsBoundary !== true) {
    // Found and not a boundary, or not in the rollout at all: either way no
    // block ends at it.
    if (rootIsBoundary === false) state.none = true;
    return undefined;
  }
  return {
    path,
    boundaries,
    byUuid: new Map(boundaries.map((boundary, position) => [boundary.uuid, position] as const)),
  };
}

/** The records on the rollout's lines in `[start, end)`, which begin and end on line breaks. */
async function readRolloutEntries(
  path: string,
  start: number,
  end: number,
): Promise<Array<{ type: string; [key: string]: unknown }>> {
  const length = end - start;
  const entries: Array<{ type: string; [key: string]: unknown }> = [];
  if (length <= 0) return entries;
  const buffer = Buffer.allocUnsafe(length);
  const handle = await open(path, "r");
  try {
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    let from = 0;
    let sinceYield = 0;
    while (from < filled) {
      const newline = buffer.indexOf(NEWLINE, from);
      const lineEnd = newline === -1 || newline >= filled ? filled : newline;
      if (lineEnd > from) {
        const record = parsedLine(buffer.subarray(from, lineEnd));
        if (record && typeof record.type === "string") {
          entries.push(record as { type: string; [key: string]: unknown });
        }
        sinceYield += lineEnd - from;
        if (sinceYield >= PARSE_YIELD_BYTES) {
          sinceYield = 0;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      from = lineEnd + 1;
    }
  } finally {
    await handle.close();
  }
  return entries;
}
