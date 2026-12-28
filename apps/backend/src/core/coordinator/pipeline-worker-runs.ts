/**
 * A worker of a build pipeline or Multi Review, read from the run it belongs to.
 *
 * Such a worker has no tab: no pane and no agent registry lists it, on this
 * machine or another, so only its run's record says whether it still works.
 * A message to it is over when the worker ends, when its run ends, or when the
 * run's record is gone, whatever happens to the environment afterwards.
 *
 * See docs/architecture/coordinator.md, "Messages to pipeline workers".
 */
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import {
  multiReviewWorkers,
  pipelineWorkerEnded,
  pipelineWorkers,
  pipelineWorkerSessionKey,
} from "@orkestrator/protocol/pipeline-worker-mail";

import type { StorageService } from "../storage/index.js";
import type { DelegationOutcome } from "./delegation-decision.js";
import type { CoordinatorNoticeRouter } from "./notice-router.js";
import { record } from "./status-support.js";

export interface PipelineWorkerRun {
  kind: "build-pipeline" | "multi-review";
  id: string;
}

export interface PipelineWorkerReading {
  run: PipelineWorkerRun;
  /** `gone`: its machine answered that it has no such run. */
  runState: "active" | "ended" | "gone";
  turn: "working" | "idle";
  /** How the worker ended; absent while it can still take a turn. */
  ended?: DelegationOutcome;
}

const REVIEW_SESSION_PREFIX = "multi-review:";
const ENDED_PHASES: Record<PipelineWorkerRun["kind"], ReadonlySet<unknown>> = {
  "build-pipeline": new Set(["complete", "failed"]),
  "multi-review": new Set(["completed", "failed", "cancelled"]),
};

/** Whether a build or review snapshot is in a phase it does not leave by itself. */
export function runPhaseEnded(kind: PipelineWorkerRun["kind"], phase: unknown): boolean {
  return ENDED_PHASES[kind].has(phase);
}

/** The run a worker address belongs to, or null for any other tab. */
export function pipelineWorkerRun(tabId: string): PipelineWorkerRun | null {
  const sessionKey = pipelineWorkerSessionKey(tabId);
  if (!sessionKey) return null;
  const review = sessionKey.startsWith(REVIEW_SESSION_PREFIX);
  const rest = review ? sessionKey.slice(REVIEW_SESSION_PREFIX.length) : sessionKey;
  const id = rest.split(":", 1)[0]!;
  if (!id || id === rest) return null;
  return { kind: review ? "multi-review" : "build-pipeline", id };
}

/**
 * What a run's record says about one of its workers. `snapshot` is null when
 * the run is gone. Null when the tab is no such worker, or the record is not
 * one this build can read: neither is evidence that anything ended.
 */
export function readPipelineWorker(tabId: string, snapshot: unknown): PipelineWorkerReading | null {
  const run = pipelineWorkerRun(tabId);
  if (!run) return null;
  if (snapshot === null) return { run, runState: "gone", turn: "idle", ended: "stopped" };
  if (!record(snapshot) || typeof snapshot.phase !== "string") return null;
  const runState = runPhaseEnded(run.kind, snapshot.phase) ? "ended" : "active";
  const workers =
    run.kind === "build-pipeline"
      ? pipelineWorkers(snapshot as unknown as BuildPipeline)
      : multiReviewWorkers(snapshot as unknown as MultiReviewWorkflow);
  const status = workers.find((worker) => worker.address === tabId)?.status;
  // A worker its run no longer lists was replaced by a restarted step.
  if (!status) return { run, runState, turn: "idle", ended: "stopped" };
  if (pipelineWorkerEnded(status) || runState === "ended")
    return {
      run,
      runState,
      turn: "idle",
      ended: status === "finished" ? "completed" : status === "failed" ? "failed" : "stopped",
    };
  return { run, runState, turn: status === "running" ? "working" : "idle" };
}

/** {@link readPipelineWorker} for a run on this machine. */
export async function readLocalPipelineWorker(
  storage: Pick<StorageService, "getBuildPipeline" | "getMultiReviewWorkflow">,
  tabId: string,
): Promise<PipelineWorkerReading | null> {
  const run = pipelineWorkerRun(tabId);
  if (!run) return null;
  const stored =
    run.kind === "build-pipeline"
      ? await storage.getBuildPipeline(run.id)
      : await storage.getMultiReviewWorkflow(run.id);
  return readPipelineWorker(tabId, stored ? stored.snapshot : null);
}

/**
 * Whether the run's own notice already tells this coordinator that the worker
 * ended, so a notice about the worker would say it twice. Only once the run is
 * over: a worker that ends while its run goes on is news the coordinator asked
 * for. A run whose record is gone sends nothing more, so it covers the worker
 * only when its end was already told.
 */
export async function runNoticeCovers(
  deps: {
    storage: { coordinators: Pick<StorageService["coordinators"], "readCoordinatorSnapshot"> };
    router: Pick<CoordinatorNoticeRouter, "route">;
  },
  delegation: Pick<CoordinatorWorkflowAssociation, "coordinatorId" | "projectId" | "nodeId">,
  worker: PipelineWorkerReading,
): Promise<boolean> {
  if (worker.runState === "active") return false;
  const { workflows } = await deps.storage.coordinators.readCoordinatorSnapshot();
  const followed = workflows.some(
    (association) =>
      association.kind === worker.run.kind &&
      association.resourceId === worker.run.id &&
      association.coordinatorId === delegation.coordinatorId &&
      association.nodeId === delegation.nodeId &&
      !association.pending &&
      !association.nodeRelease &&
      (worker.runState === "ended" || association.terminalNotifiedAt !== undefined),
  );
  // On a leaf the run's notice goes to the command node, not to this coordinator.
  return followed && (await deps.router.route(delegation.projectId)).kind !== "command-node";
}
