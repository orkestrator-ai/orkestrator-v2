/**
 * Other machines' host samples through the command node, batched
 * (network-bytes 2016).
 *
 * Each machine tile keeps its own read (its own read-coordinator key, cadence,
 * staleness and hidden-window pause, `useMachineSystemUsage`). Tiles share a
 * cadence and are anchored when they mount, so their reads fall due together;
 * the reads that start before the coordinator's clock runs its next timer go
 * out as one `get_nodes_system_usage`, so a window showing six machines asks
 * the command node once per cadence rather than six times. A read that falls
 * due on its own (a tile mounted later, a retry) is a batch of one. The command node bounds each
 * machine on its own, so a slow one costs only its own figure.
 *
 * If the command node answers `unknown-command` or omits the nodes array, the
 * reads then go one by one through `invoke_on_node`, as before, and the
 * batch is tried again after {@link BATCH_RECHECK_MS}.
 */
import type { BackendId } from "@orkestrator/protocol/federation";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { portalNodesApi } from "@/lib/node-scope/domains/nodes";
import { portalStore } from "@/lib/portal/portal-store";
import type { ReadCoordinatorClock } from "@/lib/read-coordinator";

/** An older command node is asked again after this long. */
const BATCH_RECHECK_MS = 10 * 60_000;
/** The command node takes at most this many machines in one read. */
const MAX_BATCH = 64;

interface Waiter {
  resolve: (usage: unknown) => void;
  reject: (error: unknown) => void;
}

let pending: Map<BackendId, Waiter[]> | null = null;
let flushTimer: { clock: ReadCoordinatorClock; handle: unknown; loop: unknown } | null = null;
let unsupportedUntil = 0;

function readOne(nodeId: BackendId): Promise<unknown> {
  return portalStore.invokeOnNode<unknown>(nodeId, "get_system_usage");
}

/**
 * One machine's `get_system_usage` answer, read through the command node.
 * `clock` is the read coordinator's that started the read: the batch goes out
 * on its next timer turn, after every read due at the same moment, and no
 * later than the event loop's next turn, for a read the clock's timers did not
 * start (a tile's first read on mounting). Outside tests the two are the same
 * clock.
 */
export function readNodeSystemUsage(
  nodeId: BackendId,
  clock: ReadCoordinatorClock,
): Promise<unknown> {
  // The command node's own sample is its own command, never routed.
  if (nodeId === portalStore.getState().selfId || Date.now() < unsupportedUntil) {
    return readOne(nodeId);
  }
  return new Promise<unknown>((resolve, reject) => {
    pending ??= new Map();
    const waiters = pending.get(nodeId) ?? [];
    waiters.push({ resolve, reject });
    pending.set(nodeId, waiters);
    flushTimer ??= {
      clock,
      handle: clock.setTimeout(() => void flush(), 0),
      loop: globalThis.setTimeout(() => void flush(), 0),
    };
  });
}

function settleOne(waiters: Waiter[], read: Promise<unknown>): void {
  read.then(
    (usage) => {
      for (const waiter of waiters) waiter.resolve(usage);
    },
    (error: unknown) => {
      for (const waiter of waiters) waiter.reject(error);
    },
  );
}

async function flush(): Promise<void> {
  const batch = pending;
  pending = null;
  cancelFlush();
  if (!batch) return;
  const entries = [...batch];
  for (let start = 0; start < entries.length; start += MAX_BATCH) {
    void readBatch(entries.slice(start, start + MAX_BATCH));
  }
}

async function readBatch(entries: Array<[BackendId, Waiter[]]>): Promise<void> {
  try {
    const answer = await portalNodesApi()
      .get_nodes_system_usage({ nodeIds: entries.map(([nodeId]) => nodeId) })
      .catch((error: unknown) => {
        if (incompatibility(error, "get_nodes_system_usage")?.code === "unknown-command") {
          return undefined;
        }
        throw error;
      });
    if (!Array.isArray(answer?.nodes)) {
      unsupportedUntil = Date.now() + BATCH_RECHECK_MS;
      for (const [nodeId, waiters] of entries) settleOne(waiters, readOne(nodeId));
      return;
    }
    const byNode = new Map(answer.nodes.map((entry) => [entry.nodeId, entry]));
    for (const [nodeId, waiters] of entries) {
      const entry = byNode.get(nodeId);
      if (entry && entry.usage !== undefined) {
        for (const waiter of waiters) waiter.resolve(entry.usage);
      } else {
        const error = new Error(
          entry?.error ?? "The command node sent no sample for this machine.",
        );
        for (const waiter of waiters) waiter.reject(error);
      }
    }
  } catch (error) {
    for (const [, waiters] of entries) for (const waiter of waiters) waiter.reject(error);
  }
}

function cancelFlush(): void {
  if (!flushTimer) return;
  flushTimer.clock.clearTimeout(flushTimer.handle);
  globalThis.clearTimeout(flushTimer.loop as ReturnType<typeof setTimeout>);
  flushTimer = null;
}

/** Test seam. */
export function resetNodeSystemUsageForTests(): void {
  cancelFlush();
  pending = null;
  unsupportedUntil = 0;
}
