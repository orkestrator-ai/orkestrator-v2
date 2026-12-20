import type { AppServerSupervisor } from "../app-server/process-supervisor.js";
import {
  AppServerProtocolError,
  AppServerRpcError,
  JSON_RPC_INVALID_REQUEST,
  JSON_RPC_METHOD_NOT_FOUND,
} from "../app-server/errors.js";
import type {
  ThreadItemEntry,
  ThreadTurnsListTurn,
} from "../app-server/generated/typescript/v2/index.js";

// Leave time for the HTTP caller to receive an unknown answer. A scan never
// accumulates the conversation: retain one page and bounded cursor history.
const SCAN_MS = 20_000;
const MAX_PAGES = 512;
const MAX_CURSOR_LENGTH = 4096;

type HistoryMethod = "thread/items/list" | "thread/turns/list";

/** Monotonic scan clock. Tests replace `now` to cross the deadline deterministically. */
export const historyScanClock = { now: (): number => performance.now() };

/**
 * A positive match can end the scan early. Only an explicit final page proves
 * exhaustion. Errors, cursor loops and budget exhaustion leave delivery unknown.
 */
async function findInHistory<T>(
  supervisor: AppServerSupervisor,
  method: HistoryMethod,
  threadId: string,
  limit: number,
  match: (entry: T) => boolean,
  itemsView: "full" | "notLoaded" = "full",
): Promise<T | undefined> {
  const { id } = await supervisor.ensureReady();
  const deadline = historyScanClock.now() + SCAN_MS;
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const timeoutMs = deadline - historyScanClock.now();
    if (timeoutMs <= 0) break;
    let response: { data: T[]; nextCursor: string | null };
    try {
      response = await supervisor.requestOnGeneration(
        id,
        method,
        {
          threadId,
          limit,
          sortDirection: "desc",
          cursor,
          ...(method === "thread/turns/list" ? { itemsView } : {}),
        },
        { timeoutMs },
      );
    } catch (error) {
      // Several ordinary turns can exceed the wire limit together. Re-read
      // this same page with one entry, never repeating a mutation.
      if (limit > 1 && error instanceof AppServerProtocolError && error.oversizedInbound) {
        limit = 1;
        continue;
      }
      if (page > 0 && legacyHistoryPermitted(error))
        throw new Error("Codex history became unavailable");
      throw error;
    }
    if (!supervisor.isReady() || supervisor.getGeneration() !== id) {
      throw new Error("Codex generation changed during history scan");
    }
    if (!Array.isArray(response?.data) || response.data.length > limit) {
      throw new Error("Invalid Codex history page");
    }
    const found = response.data.find(match);
    if (found) return found;
    // Parsing and matching a large page can run past the deadline after the
    // RPC timer was cleared. An exhausted budget cannot prove absence.
    if (historyScanClock.now() >= deadline) break;
    const next = response.nextCursor;
    if (next === null) return undefined;
    if (typeof next !== "string" || !next || next.length > MAX_CURSOR_LENGTH || seen.has(next)) {
      throw new Error("Invalid Codex history cursor");
    }
    seen.add(next);
    cursor = next;
  }
  throw new Error("Codex history scan exceeded its budget");
}

function historyMethodMissing(error: unknown): boolean {
  return error instanceof AppServerRpcError && error.code === JSON_RPC_METHOD_NOT_FOUND;
}

/**
 * A paged read refused before a thread's first user message. Codex 0.177.1
 * answers `thread/turns/list` that way (-32600) while its `thread/read`
 * answers the same thread with no turns, so the guarded legacy read decides.
 */
function historyNotMaterialized(error: unknown): boolean {
  return (
    error instanceof AppServerRpcError &&
    (error.method === "thread/turns/list" || error.method === "thread/items/list") &&
    error.code === JSON_RPC_INVALID_REQUEST &&
    /not materialized/i.test(error.message)
  );
}

/**
 * Only a first-page refusal that says the server cannot page this thread at
 * all may fall back to `thread/read`. `findInHistory` turns the same refusal
 * on a later page into a plain error, because a partial scan proves nothing.
 */
export function legacyHistoryPermitted(error: unknown): boolean {
  return historyMethodMissing(error) || historyNotMaterialized(error);
}

type TurnMetadata = Pick<ThreadTurnsListTurn, "id" | "status">;

const TURN_STATUSES: readonly unknown[] = ["inProgress", "completed", "interrupted", "failed"];

function validTurnMetadata(turn: { id?: unknown; status?: unknown }): boolean {
  return (
    typeof turn.id === "string" &&
    !!turn.id &&
    turn.id.length <= 256 &&
    TURN_STATUSES.includes(turn.status)
  );
}

function assertTurnMetadata(turn: TurnMetadata): void {
  if (!validTurnMetadata(turn)) throw new Error("Invalid Codex turn metadata");
}

/** Every item is typed and every user message carries a string or null client id. */
function validFullItems(turn: Record<string, unknown>): boolean {
  if (turn.itemsView !== undefined && turn.itemsView !== "full") return false;
  if (!Array.isArray(turn.items)) return false;
  return turn.items.every((item) => {
    if (!item || typeof item !== "object") return false;
    const record = item as Record<string, unknown>;
    if (typeof record.type !== "string") return false;
    if (record.type !== "userMessage") return true;
    return record.clientId === null || typeof record.clientId === "string";
  });
}

export interface LegacyHistoryCheck {
  /** Every turn has a unique, bounded id and a known status. */
  metadata: boolean;
  /** Metadata is valid and every turn carries its complete, well-formed item list. */
  complete: boolean;
}

/**
 * Judges a legacy `thread/read` turn list before display normalization fills
 * in a missing status or item list. Invalid metadata cannot answer a terminal
 * check; an incomplete item view can confirm an exact receipt but never
 * prove absence.
 */
export function checkLegacyTurns(raw: readonly unknown[]): LegacyHistoryCheck {
  const seen = new Set<string>();
  let complete = true;
  for (const turn of raw) {
    if (!turn || typeof turn !== "object") return { metadata: false, complete: false };
    const record = turn as Record<string, unknown>;
    if (!validTurnMetadata(record) || seen.has(record.id as string)) {
      return { metadata: false, complete: false };
    }
    seen.add(record.id as string);
    if (!validFullItems(record)) complete = false;
  }
  return { metadata: true, complete };
}

/** Fork and revert need chronological ids only. Interrupt and review can
 * stop as soon as the requested turn is found. Never retain any items. */
export async function readTurnMetadata(
  supervisor: AppServerSupervisor,
  threadId: string,
  targetId?: string,
): Promise<TurnMetadata[]> {
  const turns: TurnMetadata[] = [];
  const seen = new Set<string>();
  await findInHistory<ThreadTurnsListTurn>(
    supervisor,
    "thread/turns/list",
    threadId,
    64,
    (turn) => {
      assertTurnMetadata(turn);
      if (seen.has(turn.id)) throw new Error("Duplicate Codex turn in history");
      seen.add(turn.id);
      if (!targetId || turn.id === targetId) turns.push({ id: turn.id, status: turn.status });
      return turn.id === targetId;
    },
    "notLoaded",
  );
  return turns.reverse();
}

/** A cold steer status read needs only positive evidence, even for a huge single turn. */
export async function hasSteerReceipt(
  supervisor: AppServerSupervisor,
  threadId: string,
  requestId: string,
): Promise<boolean> {
  const match = await findInHistory<ThreadItemEntry>(
    supervisor,
    "thread/items/list",
    threadId,
    64,
    ({ item, turnId }) =>
      typeof turnId === "string" &&
      !!turnId &&
      item.type === "userMessage" &&
      item.clientId === requestId,
  );
  return !!match;
}

/** Recovery and live steers need the matched turn's status, items and ordering. */
export function findRequestTurn(
  supervisor: AppServerSupervisor,
  threadId: string,
  requestId: string,
) {
  // A turn repeated under a fresh cursor means the server's view moved or is
  // inconsistent, so a later final page cannot prove the scan was complete.
  // Bounded by MAX_PAGES times the page limit.
  const seen = new Set<string>();
  return findInHistory<ThreadTurnsListTurn>(
    supervisor,
    "thread/turns/list",
    threadId,
    8,
    (turn) => {
      assertTurnMetadata(turn);
      if (seen.has(turn.id)) throw new Error("Duplicate Codex turn in history");
      seen.add(turn.id);
      if (turn.itemsView !== "full" || !Array.isArray(turn.items)) {
        throw new Error("Incomplete Codex history turn");
      }
      return turn.items.some((item) => {
        if (typeof item?.type !== "string") throw new Error("Invalid Codex history item");
        if (item.type !== "userMessage") return false;
        if (item.clientId !== null && typeof item.clientId !== "string") {
          throw new Error("Invalid Codex history client id");
        }
        return item.clientId === requestId;
      });
    },
  );
}
