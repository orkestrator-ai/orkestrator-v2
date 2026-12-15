import { isBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { StorageService } from "./storage/index.js";
import { TICKET_FENCE_LIMIT, type Fence } from "./ticket-operations.js";

/**
 * Fences on failed and complete ticket builds (docs/architecture/
 * backend-operations.md, "Ticket build admission"). When the command node admits a new build
 * of a ticket attempt, every failed or complete copy of that attempt is
 * fenced on the machine that owns it, so restarting the old copy (a complete
 * build's step restart included) cannot leave two builds running. A fence and
 * a restart of the same pipeline are serialized by one in-process lock, so a
 * restart either finishes first (and the fence is refused) or sees the fence.
 * Fences are never evicted to make room: one whose pipeline is gone is
 * obsolete and pruned, and a store still full refuses the new fence, which
 * refuses the admission.
 */

type FenceStorage = Pick<StorageService, "getBuildPipeline" | "publicOperations">;
const store = "ticket-fences";
/** A pipeline a fence can hold: a running one cannot be fenced. */
const fenceable = (phase: unknown) => phase === "failed" || phase === "complete";
const locks = new Map<string, Promise<unknown>>();

export const FENCED_BUILD_MESSAGE =
  "A newer build of this ticket was started from the command node. Start the ticket again there instead of restarting this build.";

function withPipelineLock<T>(pipelineId: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(pipelineId) ?? Promise.resolve();
  const next = previous.then(run, run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(pipelineId, settled);
  void settled.then(() => {
    if (locks.get(pipelineId) === settled) locks.delete(pipelineId);
  });
  return next;
}

/**
 * Fences (or releases) one failed or complete pipeline. `true` means it cannot be
 * restarted under this fence: it is fenced, already gone, or released. `false`
 * means it is active again, so a newer build would run beside it.
 */
export function applyTicketFence(
  storage: FenceStorage,
  fence: { controllerId: string; projectId: string; pipelineId: string; operationId: string },
  release: boolean,
): Promise<boolean> {
  return withPipelineLock(fence.pipelineId, async () => {
    const ledger = storage.publicOperations;
    if (release) {
      ledger.editTicketOperations(store, (rows) => {
        for (let i = rows.length - 1; i >= 0; i--)
          if (
            rows[i]!.pipelineId === fence.pipelineId &&
            rows[i]!.operationId === fence.operationId
          )
            rows.splice(i, 1);
      });
      return true;
    }
    const snapshot = (await storage.getBuildPipeline(fence.pipelineId))?.snapshot;
    if (!isBuildPipeline(snapshot) || snapshot.projectId !== fence.projectId) return true;
    if (!fenceable(snapshot.phase)) return false;
    const held = (rows: { pipelineId: string; operationId: string }[]) =>
      rows.some(
        (row) => row.pipelineId === fence.pipelineId && row.operationId === fence.operationId,
      );
    const current = await ledger.ticketOperations(store);
    if (!held(current) && current.length >= TICKET_FENCE_LIMIT)
      await pruneObsolete(storage, current);
    ledger.editTicketOperations(store, (rows) => {
      if (held(rows)) return;
      if (rows.length >= TICKET_FENCE_LIMIT)
        throw new Error("This machine holds too many fenced builds to fence another");
      rows.push({
        ...fence,
        key: JSON.stringify([fence.pipelineId, fence.operationId]),
        createdAt: Date.now(),
      });
    });
    return true;
  });
}

/** Drops fences whose pipeline is gone: nothing is left for them to hold. */
async function pruneObsolete(storage: FenceStorage, fences: readonly Fence[]) {
  const gone = new Set<string>();
  for (const fence of fences) {
    const snapshot = (await storage.getBuildPipeline(fence.pipelineId))?.snapshot;
    if (!isBuildPipeline(snapshot) || snapshot.projectId !== fence.projectId) gone.add(fence.key);
  }
  if (gone.size)
    storage.publicOperations.editTicketOperations(store, (rows) => {
      for (let i = rows.length - 1; i >= 0; i--) if (gone.has(rows[i]!.key)) rows.splice(i, 1);
    });
}

/**
 * Runs a control that can reactivate a pipeline (resume, restart, retry,
 * rewind, skip). A fenced pipeline that is still failed or complete is refused.
 */
export function guardReactivation<T>(
  storage: FenceStorage,
  pipelineId: string,
  run: () => Promise<T>,
): Promise<T> {
  return withPipelineLock(pipelineId, async () => {
    const fences = await storage.publicOperations.ticketOperations(store);
    if (fences.some((fence) => fence.pipelineId === pipelineId)) {
      const snapshot = (await storage.getBuildPipeline(pipelineId))?.snapshot;
      if (isBuildPipeline(snapshot) && fenceable(snapshot.phase))
        throw new Error(FENCED_BUILD_MESSAGE);
    }
    return run();
  });
}
