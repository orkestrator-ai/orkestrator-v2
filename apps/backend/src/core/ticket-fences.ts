import { isBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { StorageService } from "./storage/index.js";

/**
 * Fences on failed ticket builds (docs/architecture/tickets.md, "One build
 * per ticket attempt"). When the command node admits a new build of a ticket
 * attempt, every failed copy of that attempt is fenced on the machine that
 * owns it, so restarting the old copy cannot leave two builds running. A
 * fence and a restart of the same pipeline are serialized by one in-process
 * lock, so a restart either finishes first (and the fence is refused) or sees
 * the fence.
 */

type FenceStorage = Pick<StorageService, "getBuildPipeline" | "publicOperations">;
const store = "ticket-fences";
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
 * Fences (or releases) one failed pipeline. `true` means it cannot be
 * restarted under this fence: it is fenced, already gone, or released. `false`
 * means it is no longer failed, so a newer build would run beside it.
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
    if (snapshot.phase !== "failed") return false;
    ledger.editTicketOperations(store, (rows) => {
      if (
        !rows.some(
          (row) => row.pipelineId === fence.pipelineId && row.operationId === fence.operationId,
        )
      )
        rows.push({
          ...fence,
          key: JSON.stringify([fence.pipelineId, fence.operationId]),
          createdAt: Date.now(),
        });
    });
    return true;
  });
}

/**
 * Runs a control that can reactivate a pipeline (resume, restart, retry,
 * rewind, skip). A fenced pipeline that is still failed is refused.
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
      if (isBuildPipeline(snapshot) && snapshot.phase === "failed")
        throw new Error(FENCED_BUILD_MESSAGE);
    }
    return run();
  });
}
