import type { AppServerSupervisor } from "../app-server/process-supervisor.js";
import {
  AppServerProtocolError,
  AppServerRpcError,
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
  const deadline = Date.now() + SCAN_MS;
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const timeoutMs = deadline - Date.now();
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
      if (page > 0 && historyMethodMissing(error))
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

export function historyMethodMissing(error: unknown): boolean {
  return error instanceof AppServerRpcError && error.code === JSON_RPC_METHOD_NOT_FOUND;
}

type TurnMetadata = Pick<ThreadTurnsListTurn, "id" | "status">;

function assertTurnMetadata(turn: TurnMetadata): void {
  if (
    typeof turn.id !== "string" ||
    !turn.id ||
    turn.id.length > 256 ||
    !["inProgress", "completed", "interrupted", "failed"].includes(turn.status)
  ) {
    throw new Error("Invalid Codex turn metadata");
  }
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
  return findInHistory<ThreadTurnsListTurn>(
    supervisor,
    "thread/turns/list",
    threadId,
    8,
    (turn) => {
      assertTurnMetadata(turn);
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
