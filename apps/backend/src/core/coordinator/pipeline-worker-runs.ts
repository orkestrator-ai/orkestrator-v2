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
import type { BuildPhase, BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import type { MultiReviewPhase, MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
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

export type RunPhaseState = "running" | "paused" | "ended";

/** Every phase this build knows; the types keep both lists complete. */
const PHASE_STATES: {
  "build-pipeline": Record<BuildPhase, RunPhaseState>;
  "multi-review": Record<MultiReviewPhase, RunPhaseState>;
} = {
  "build-pipeline": {
    "creating-environment": "running",
    "starting-environment": "running",
    "waiting-for-setup": "running",
    building: "running",
    reviewing: "running",
    "addressing-findings": "running",
    verifying: "running",
    reworking: "running",
    "preparing-package": "running",
    "creating-pr": "running",
    "resolving-conflicts": "running",
    paused: "paused",
    complete: "ended",
    failed: "ended",
  },
  "multi-review": {
    preparing: "running",
    reviewing: "running",
    consolidating: "running",
    ready: "running",
    "addressing-findings": "running",
    interactive: "running",
    cancelling: "running",
    paused: "paused",
    completed: "ended",
    cancelled: "ended",
    failed: "ended",
  },
};

/**
 * What a build or review snapshot's phase says about it; `ended` is one it does
 * not leave by itself. Undefined for a phase this build does not know, such as
 * a newer node's: that is no evidence of anything.
 */
export function runPhaseState(
  kind: PipelineWorkerRun["kind"],
  phase: unknown,
): RunPhaseState | undefined {
  const states: Record<string, RunPhaseState> = PHASE_STATES[kind];
  return typeof phase === "string" && Object.hasOwn(states, phase) ? states[phase] : undefined;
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

/** Whether a snapshot is whole enough for a worker missing from it to have been replaced. */
function listsWorkers(kind: PipelineWorkerRun["kind"], snapshot: Record<string, unknown>): boolean {
  if (typeof snapshot.environmentId !== "string" || !snapshot.environmentId) return false;
  if (kind === "multi-review") return Array.isArray(snapshot.reviewers);
  return (
    Array.isArray(snapshot.sessions) &&
    record(snapshot.sessions[snapshot.currentSessionIndex as number])
  );
}

/**
 * What a run's record says about one of its workers. `snapshot` is null when
 * the run is gone. Null when the tab is no such worker, or the record is another
 * run's, incomplete, or not one this build can read: none is evidence that
 * anything ended.
 */
export function readPipelineWorker(tabId: string, snapshot: unknown): PipelineWorkerReading | null {
  const run = pipelineWorkerRun(tabId);
  if (!run) return null;
  if (snapshot === null) return { run, runState: "gone", turn: "idle", ended: "stopped" };
  if (!record(snapshot) || typeof snapshot.phase !== "string" || snapshot.id !== run.id)
    return null;
  const runState = runPhaseState(run.kind, snapshot.phase) === "ended" ? "ended" : "active";
  if (runState === "active" && !listsWorkers(run.kind, snapshot)) return null;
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

/** Whether this association is the follow of that run (on `nodeId`, or this machine). */
export function followsRun(
  association: CoordinatorWorkflowAssociation,
  run: PipelineWorkerRun,
  nodeId: string | undefined,
): boolean {
  return (
    association.kind === run.kind &&
    association.resourceId === run.id &&
    association.nodeId === nodeId &&
    !association.pending &&
    !association.nodeRelease
  );
}

/**
 * Whether the run's own notice already tells this coordinator that the worker
 * ended, so a notice about the worker would say it twice. Only once the run is
 * over: a worker that ends while its run goes on is news the coordinator asked
 * for. A notice sent before this request told of an earlier end: a build
 * restarted from the app keeps that stamp and reports no second end. A run whose
 * record is gone sends nothing more, so it covers the worker only when its end
 * was already told.
 */
export async function runNoticeCovers(
  deps: {
    storage: { coordinators: Pick<StorageService["coordinators"], "readCoordinatorSnapshot"> };
    router: Pick<CoordinatorNoticeRouter, "route">;
  },
  delegation: Pick<
    CoordinatorWorkflowAssociation,
    "coordinatorId" | "projectId" | "nodeId" | "delegation"
  >,
  worker: PipelineWorkerReading,
): Promise<boolean> {
  if (worker.runState === "active") return false;
  const { workflows } = await deps.storage.coordinators.readCoordinatorSnapshot();
  const requestedAt = Date.parse(delegation.delegation?.requestedAt ?? "");
  const followed = workflows.some(
    (association) =>
      association.coordinatorId === delegation.coordinatorId &&
      followsRun(association, worker.run, delegation.nodeId) &&
      (association.terminalNotifiedAt === undefined
        ? worker.runState === "ended"
        : Date.parse(association.terminalNotifiedAt) >= requestedAt),
  );
  // On a leaf the run's notice goes to the command node, not to this coordinator.
  return followed && (await deps.router.route(delegation.projectId)).kind !== "command-node";
}
