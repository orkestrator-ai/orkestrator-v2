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
 *    SDK rebuilds the chain ending at the compaction's logical parent, or at
 *    the last message it kept when that parent was never recorded
 *    (`lastRecorded`). The window widens for rewound branches and for
 *    preserved rows outside it.
 * 3. The SDK's rows go through the same normalizer as hydration, so an
 *    earlier row renders as it did before the compaction.
 *
 * The first row the SDK returns for a block is the boundary that began it,
 * which is where the next block ends. A block that begins with anything else
 * is the start of the conversation.
 *
 * A row can be carried forward across compactions. Each block drops the
 * rows held in the live tail and the next newer block.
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
import { indexArchivedSubagents } from "./earlier-history-subagents.js";
import { rehydrateSubagentParts } from "./session-manager-subagent-rehydration.js";

const log = createLogger("bridge.claude");

/** Blocks kept for the whole process, most recently used last. */
export const EARLIER_BLOCK_CACHE_MAX_BLOCKS = 8;
/** Encoded bytes of the normalized rows retained by the cache. */
export const EARLIER_BLOCK_CACHE_MAX_BYTES = 64 * 1024 * 1024;
/** Largest stretch of a rollout one block read parses. */
export const EARLIER_WINDOW_MAX_BYTES = 128 * 1024 * 1024;
/** Project directories searched for a rollout that is not under the working directory's own. */
const MAX_PROJECT_DIRECTORIES = 4096;
/** Includes abandoned branches as well as the reachable block cuts. */
const MAX_INDEXED_BOUNDARIES = BRIDGE_EARLIER_BLOCKS_MAX * 8;
const SCAN_CHUNK_BYTES = 1024 * 1024;
/** Bytes parsed between two yields to the event loop, which also runs live turns. */
const PARSE_YIELD_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;
const BOUNDARY_MARKER = Buffer.from('"compact_boundary"');
/** The SDK's session ids, which are also the rollout's file name. */
const SDK_SESSION_ID = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/;

/**
 * One main-chain compaction boundary's line in the rollout. The index holds
 * every boundary for as long as the hydration lives, outside the block cache's
 * budget, so it keeps nothing here whose size the line decides: the messages a
 * compaction kept are read back from the line when a block needs them.
 */
interface RolloutBoundary {
  uuid: string;
  logicalParentUuid?: string | null;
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
  /** The hydrated transcript begins the conversation after all. */
  none: boolean;
  index?: Promise<RolloutIndex | undefined>;
  subagents?: Map<string, string[]>;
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

/** Why a block could not be read. Fixed words: they are logged as they are. */
type UnreadableReason =
  | "ordinal-out-of-range"
  | "ordinal-not-reached"
  | "rollout-not-found"
  | "start-not-in-rollout"
  | "cut-not-indexed"
  | "line-too-large"
  | "window-too-large"
  | "tip-not-recorded"
  | "tip-not-selected"
  | "chain-incomplete";

/**
 * Log why a block is unreadable, and answer that it is. Paging stops there
 * and the reader is told that older messages are unavailable, so a silent
 * return would leave nothing to diagnose it from.
 */
function unreadable(reason: UnreadableReason): undefined {
  log.warn("transcript.earlier-read-failed", { reason });
  return undefined;
}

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

/** Exported for tests: the encoded size of the rollout index a session retains. */
export async function earlierIndexBytesForTesting(session: SessionState): Promise<number> {
  const index = await states.get(session)?.index;
  return index ? Buffer.byteLength(JSON.stringify(index.boundaries)) : 0;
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
    return unreadable("ordinal-out-of-range");
  }
  if (state.none) return ordinal === 1 ? END_OF_HISTORY : unreadable("ordinal-not-reached");
  const block = await rawBlock(state, ordinal);
  if (!block) return state.none ? END_OF_HISTORY : undefined;
  if (!block.served) {
    const newer = ordinal === 1 ? session.messages : (await rawBlock(state, ordinal - 1))?.messages;
    if (!newer) return undefined;
    const held = new Set(session.messages.map((message) => message.id));
    for (const message of newer) held.add(message.id);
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
  // A read may only follow a cut already discovered for this hydration.
  const cut = state.cuts[ordinal];
  if (!cut) return unreadable("ordinal-not-reached");
  const key = cacheKey(state, ordinal);
  const cached = blockCache.get(key);
  if (cached) {
    blockCache.delete(key);
    blockCache.set(key, cached);
    return cached;
  }
  const pendingIndex = (state.index ??= buildRolloutIndex(state));
  const index = await pendingIndex.catch((error: unknown) => {
    state.index = undefined;
    throw error;
  });
  if (!index) {
    state.index = undefined;
    return undefined;
  }
  const cutIndex = index.byUuid.get(cut);
  if (cutIndex === undefined) return unreadable("cut-not-indexed");
  const cutBoundary = index.boundaries[cutIndex]!;
  // An explicit null declares a root. Older records without the field
  // still use the SDK's leaf selection for the physical prefix.
  if (cutBoundary.logicalParentUuid === null) {
    const block = { messages: [], hasEarlier: false, bytes: 2 };
    cacheBlock(key, block);
    return block;
  }

  const sdk = await claudeSdk();
  const dir = currentWorkingDirectory();
  const readEntries = (start: number, end: number) =>
    readRolloutEntries(index.path, start, end).catch((error: unknown) => {
      // Missing, replaced or shortened since the index was built.
      state.index = undefined;
      state.subagents = undefined;
      throw error;
    });
  // Read at most once per block, and released with it.
  let kept: string[] | undefined;
  for (let segments = 2; ; segments *= 2) {
    const first = cutIndex - segments;
    // The window starts just past a boundary's own line: that boundary's
    // preserved rows are before the window, and nothing in the window needs it.
    const windowStart = first >= 0 ? index.boundaries[first]!.end : 0;
    if (cutBoundary.start - windowStart > EARLIER_WINDOW_MAX_BYTES) {
      return unreadable("window-too-large");
    }
    const entries = await readEntries(windowStart, cutBoundary.start);
    const byUuid = new Map<string, Record<string, unknown>>();
    for (const entry of entries) {
      if (typeof entry.uuid === "string") byUuid.set(entry.uuid, entry);
    }
    // Undefined only for an older record that names no logical parent.
    let tip: string | null | undefined = cutBoundary.logicalParentUuid;
    if (tip && !byUuid.has(tip)) {
      kept ??= keptMessages((await readEntries(cutBoundary.start, cutBoundary.end))[0]);
      tip = lastRecorded(kept, byUuid);
    }
    if (tip === null) {
      if (windowStart === 0) return unreadable("tip-not-recorded");
      continue;
    }
    if (tip) {
      // A final child selects the logical tip even when a later physical
      // sibling would win the SDK's leaf selection. Remove it before display.
      entries.push({
        type: "user",
        uuid: cutBoundary.uuid,
        parentUuid: tip,
        sessionId: state.sdkSessionId,
        timestamp: byUuid.get(tip)!.timestamp,
        message: { role: "user", content: "Archive boundary" },
      });
    }
    const chain = await sdk.getSessionMessages(state.sdkSessionId, {
      dir,
      includeSystemMessages: true,
      sessionStore: { load: async () => entries, append: async () => undefined },
    });
    const persisted = tip ? chain.filter((row) => row.uuid !== cutBoundary.uuid) : chain;
    if (tip && persisted.length === chain.length) return unreadable("tip-not-selected");
    const head = persisted[0] as { type?: unknown; uuid?: unknown } | undefined;
    const nextIndex =
      head?.type === "system" && typeof head.uuid === "string"
        ? index.byUuid.get(head.uuid)
        : undefined;
    const beginsAtBoundary = nextIndex !== undefined && nextIndex < cutIndex;
    // The SDK can return a shortened chain with a valid head if a preserved
    // segment's rows fell outside the window. Verify the selected boundary.
    const dependenciesPresent =
      !beginsAtBoundary || hasPreservedDependencies(byUuid, index.boundaries[nextIndex]!.uuid);
    if (!dependenciesPresent || (!beginsAtBoundary && windowStart > 0)) {
      if (windowStart === 0) return unreadable("chain-incomplete");
      continue;
    }

    const normalized = normalizePersistedSessionMessages(
      persisted as Parameters<typeof normalizePersistedSessionMessages>[0],
    );
    if (
      normalized.messages.some((row) =>
        row.parts.some(
          (part) => part.toolUseId && (part.toolName === "Agent" || part.toolName === "Task"),
        ),
      )
    ) {
      const subagents = (state.subagents ??= await indexArchivedSubagents(index.path).catch(
        () => undefined,
      ));
      if (subagents) {
        await rehydrateSubagentParts(
          sdk,
          state.sdkSessionId,
          dir,
          normalized.messages,
          subagents,
        ).catch(() => undefined);
      }
    }
    const commandChanges = await commandChangeJournal(state.sdkSessionId)
      ?.read()
      .catch(() => undefined);
    if (commandChanges) overlayCommandChanges(normalized.messages, commandChanges);

    const hasEarlier = beginsAtBoundary;
    if (hasEarlier && ordinal < BRIDGE_EARLIER_BLOCKS_MAX) {
      state.cuts[ordinal + 1] = index.boundaries[nextIndex]!.uuid;
    }
    // A second array holds references to the served subset of these rows.
    let bytes = 2;
    for (const row of normalized.messages) {
      bytes += Buffer.byteLength(JSON.stringify(row)) + 16;
      if (bytes > EARLIER_BLOCK_CACHE_MAX_BYTES) break;
    }
    const block = { messages: normalized.messages, hasEarlier, bytes };
    cacheBlock(key, block);
    return block;
  }
}

/**
 * The recorded row the conversation had reached when a compaction ran whose
 * logical parent is not in the window: the last message it kept that is, or
 * null when none is.
 *
 * The CLI names the newest message it held in memory, and not all of those
 * reach the rollout: a hook's outcome never does, and the bridge registers
 * hooks around every tool call. A compaction in the middle of a turn, right
 * after a tool result, therefore usually names a parent that is nowhere in
 * the file (`claude-compacted-history.live.test.ts`). The boundary also lists
 * the messages it kept, oldest first and ending at that same parent, so the
 * last recorded one is the newest row of the chain.
 *
 * This never settles for a kept row while the parent is recorded before the
 * window: the parent comes after every kept row, and a chain is written in
 * order, so a window holding the kept row would hold the parent too.
 */
function lastRecorded(
  kept: readonly string[],
  entries: ReadonlyMap<string, Record<string, unknown>>,
): string | null {
  return kept.filter((uuid) => entries.has(uuid)).at(-1) ?? null;
}

/**
 * The messages a boundary record says its compaction kept, oldest first.
 * `allUuids` holds every one in conversation order; `uuids` only the recorded
 * ones, and not in that order, so without `allUuids` the segment's tail names
 * the last of them.
 */
function keptMessages(record: Record<string, unknown> | undefined): string[] {
  const metadata = record?.compactMetadata as
    | { preservedMessages?: { allUuids?: unknown }; preservedSegment?: { tailUuid?: unknown } }
    | null
    | undefined;
  const all = metadata?.preservedMessages?.allUuids;
  const listed =
    Array.isArray(all) && all.length > 0 ? all : [metadata?.preservedSegment?.tailUuid];
  return listed.filter((uuid): uuid is string => typeof uuid === "string");
}

/** A widened window must contain the rows the SDK needs to relink a boundary. */
function hasPreservedDependencies(
  entries: ReadonlyMap<string, Record<string, unknown>>,
  boundary: string,
): boolean {
  const metadata = entries.get(boundary)?.compactMetadata as
    | {
        preservedMessages?: { anchorUuid?: string; uuids?: string[] };
        preservedSegment?: { anchorUuid?: string; headUuid?: string; tailUuid?: string };
      }
    | undefined;
  const modern = metadata?.preservedMessages;
  if (modern) {
    return (
      typeof modern.anchorUuid === "string" &&
      entries.has(modern.anchorUuid) &&
      Array.isArray(modern.uuids) &&
      modern.uuids.every((uuid) => entries.has(uuid))
    );
  }
  const legacy = metadata?.preservedSegment;
  return (
    !legacy ||
    [legacy.headUuid, legacy.tailUuid, legacy.anchorUuid].every(
      (uuid) => typeof uuid === "string" && entries.has(uuid),
    )
  );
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
export async function rolloutPath(sdkSessionId: string): Promise<string | undefined> {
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
  if (!path) return unreadable("rollout-not-found");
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
      if (boundary) {
        if (boundaries.length >= MAX_INDEXED_BOUNDARIES) throw new Error("Archive index limit");
        const logicalParentUuid = record.logicalParentUuid;
        boundaries.push({
          uuid: record.uuid,
          start,
          end,
          ...(logicalParentUuid === null || typeof logicalParentUuid === "string"
            ? { logicalParentUuid }
            : {}),
        });
      }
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
        const end = position + newline + 1;
        if (end - lineStart > EARLIER_WINDOW_MAX_BYTES) return unreadable("line-too-large");
        const piece = chunk.subarray(from, newline);
        const line = pending.length > 0 ? Buffer.concat([...pending, piece]) : piece;
        pending = [];
        if (inspect(line, lineStart, end)) break scan;
        lineStart = end;
        from = newline + 1;
      }
      if (position + bytesRead - lineStart > EARLIER_WINDOW_MAX_BYTES) {
        return unreadable("line-too-large");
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
    if (rootIsBoundary === undefined) return unreadable("start-not-in-rollout");
    state.none = true;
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
      if (bytesRead === 0) throw new Error("Short archived rollout read");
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
