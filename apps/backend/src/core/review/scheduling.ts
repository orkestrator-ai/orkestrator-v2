import type {
  MultiReviewAddressFindingsSession,
  MultiReviewPhase,
  MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import type { WorkflowDiscoveryResult } from "../workflows/index.js";

/**
 * Supervision rules for Multi Review: how its keyed driver classifies a
 * record, decides its next pass and jitters it.
 */

export function reviewSession(
  workflow: MultiReviewWorkflow,
): MultiReviewAddressFindingsSession | undefined {
  return (
    workflow.reviewSession ??
    (workflow.reviewModel || workflow.consolidationModel
      ? undefined
      : workflow.addressFindingsSession)
  );
}

export function isSupervisedPhase(phase: MultiReviewPhase): boolean {
  return (
    phase === "preparing" ||
    phase === "reviewing" ||
    phase === "consolidating" ||
    phase === "addressing-findings" ||
    phase === "cancelling"
  );
}

/**
 * Whether the review stopped by itself because the environment no longer said how
 * its tests are doing. They were left alone and may still run, so this pause has
 * no stop to confirm, and resuming goes on with the same run.
 */
export function stoppedUnread(
  workflow: Pick<MultiReviewWorkflow, "phase" | "validationRun">,
): boolean {
  return workflow.phase === "paused" && workflow.validationRun?.unread?.exhausted === true;
}

export function needsPausedStopReconciliation(workflow: MultiReviewWorkflow): boolean {
  if (workflow.phase !== "paused" || !workflow.pausedStep || stoppedUnread(workflow)) return false;
  const session =
    workflow.pausedStep === "address-findings"
      ? workflow.addressFindingsSession
      : reviewSession(workflow);
  return (
    (workflow.pausedStep === "prepare" &&
      (workflow.validationRun?.status === "planned" ||
        workflow.validationRun?.status === "running")) ||
    session?.status === "running"
  );
}

/**
 * How soon a workflow needs its next supervision pass.
 *
 * `fast` covers every state that is about to issue a request or is settling a
 * boundary — admission, dispatch journals, result consumption, cancellation.
 * `observe` covers work that is simply running at the provider: reviews last
 * minutes, so reading their status every second bought nothing but load.
 */
export function supervisionDemand(
  workflow: MultiReviewWorkflow,
  dispatchesAddressFindingsPrompts: boolean,
): "none" | "fast" | "observe" {
  if (workflow.pendingCodeRewind) return "fast";
  // A graph-engine review only projects its run until the run settles (item
  // 301); its run's own changes wake it, so observing is the safety net.
  if (isGraphEngineProjection(workflow))
    return workflow.phase === "cancelling" ? "fast" : "observe";
  if ((workflow.pendingResultConsumptions?.length ?? 0) > 0) return "fast";
  if (workflow.phase === "cancelling") return "fast";
  if (workflow.phase === "interactive" && workflow.addressPromptPending === true) {
    return dispatchesAddressFindingsPrompts ? "fast" : "none";
  }
  if (needsAutoPrLaunch(workflow)) return "fast";
  if (needsPausedStopReconciliation(workflow)) return "observe";
  if (needsInteractiveAddressFindingsObservation(workflow)) return "observe";
  if (!isSupervisedPhase(workflow.phase)) return "none";
  if (workflow.phase === "reviewing") {
    return workflow.reviewers.some(
      (reviewer) =>
        reviewer.status === "pending" ||
        (reviewer.status === "running" && reviewer.dispatchState !== "sent"),
    )
      ? "fast"
      : "observe";
  }
  if (workflow.phase === "preparing" && workflow.validationRun) {
    return workflow.validationRun.status === "planned" ? "fast" : "observe";
  }
  return workflow.activeRequest?.state === "sent" ? "observe" : "fast";
}

/**
 * Tool-mode result slots of turns the workflow has sent and is still
 * observing: the active step's request and every running reviewer's.
 *
 * A model submits its result through a tool call, inside its turn, so the
 * acceptance (and the `result-accepted` wake it raises) always lands before
 * the turn can end. The pass that wake starts usually still finds the turn
 * running, and nothing announces the turn's end afterwards: these sessions
 * are not native agent sessions, so the activity sweep that raises
 * `provider-transition` never sees them. The caller polls an accepted slot on
 * a short settle cadence instead of the observation interval (#2079).
 */
export function resultKeysAwaitingTurnEnd(workflow: MultiReviewWorkflow): string[] {
  const keys: string[] = [];
  const request = workflow.activeRequest;
  if (request?.resultTransport === "tool-v1" && request.state === "sent") {
    keys.push(request.requestId);
  }
  if (workflow.phase === "reviewing") {
    for (const reviewer of workflow.reviewers) {
      if (
        reviewer.status === "running" &&
        reviewer.dispatchState === "sent" &&
        reviewer.resultTransport === "tool-v1" &&
        reviewer.requestId
      ) {
        keys.push(reviewer.requestId);
      }
    }
  }
  return keys;
}

/**
 * A graph-engine review whose run has not settled yet (item 301): the
 * service projects the run onto it and runs none of its own steps. Once the
 * run settles the record is an ordinary settled review.
 */
export function isGraphEngineProjection(workflow: MultiReviewWorkflow): boolean {
  return workflow.engine === "graph" && workflow.graphRun?.settled !== true;
}

/**
 * Whether the workflow's validation run is running and started less than
 * `windowMs` ago. A short run usually ends inside that window, and its end
 * raises no wake (#2131). A graph-engine projection is driven by
 * its graph run, and a run being stopped has no completion to wait for, so
 * neither gets the fast cadence; nor does a run whose start is unreadable.
 */
export function validationRunJustStarted(
  workflow: MultiReviewWorkflow,
  now: number,
  windowMs: number,
): boolean {
  const run = workflow.validationRun;
  if (workflow.phase !== "preparing" || run?.status !== "running") return false;
  if (isGraphEngineProjection(workflow)) return false;
  if (workflow.validationStopRequested === true) return false;
  const startedAt = Date.parse(run.startedAt);
  return Number.isFinite(startedAt) && now - startedAt < windowMs;
}

/** The initial interactive Fix turn is observed until its durable runtime settles. */
export function needsInteractiveAddressFindingsObservation(workflow: MultiReviewWorkflow): boolean {
  return (
    workflow.phase === "interactive" &&
    workflow.addressPromptPending !== true &&
    (workflow.addressFindingsSession?.status === "running" ||
      workflow.addressFindingsSession?.status === "idle") &&
    workflow.stepRuntimes?.["address-findings"]?.completedAt === undefined
  );
}

/** A successful Fix recorded an automatic PR launch the supervisor has not delivered yet. */
export function needsAutoPrLaunch(workflow: MultiReviewWorkflow): boolean {
  return workflow.autoPrLaunch?.state === "pending";
}

/**
 * What a Multi Review still owes the backend (step 08, task 1).
 *
 * | Obligation | Record state | Why it is runnable |
 * | --- | --- | --- |
 * | `result-consumption` | `pendingResultConsumptions` non-empty, any phase | Durable consumption outbox. |
 * | `cancelling` | `cancelling` | Abort every running session and settle within the cancellation deadline. |
 * | `address-handoff` | `interactive` with `addressPromptPending` (and a dispatcher) | Durable interactive Fix handoff; retried with backoff until acknowledged. |
 * | `pr-handoff` | `autoPrLaunch.state` is `pending` | Deliver a proven Fix's PR launch, or retire a stale intent. |
 * | `paused-stop` | `paused` whose validation or session stop is not yet confirmed | Retry the stop. |
 * | `interactive-fix` | `interactive` Fix turn running/idle before its runtime settles | Observe interactive Fix completion and final usage. |
 * | `reviewers` | `reviewing` | Reviewer fan-out (its own concurrency budget), idle-result grace and final-usage probes. |
 * | `step` | `preparing`, `consolidating`, `fixing` | The single-session step, parked dispatch reconciliation, structured-output deadlines. |
 * | `graph-run` | graph engine, run not settled (item 301) | Project the graph run onto the record. |
 *
 * Everything else (`interactive` without pending work, `paused`, terminal
 * phases) owes nothing until a command advances it.
 */
export type MultiReviewObligation =
  | "result-consumption"
  | "cancelling"
  | "address-handoff"
  | "pr-handoff"
  | "paused-stop"
  | "interactive-fix"
  | "reviewers"
  | "step"
  | "graph-run";

export function multiReviewObligation(
  workflow: MultiReviewWorkflow,
  dispatchesAddressFindingsPrompts: boolean,
): MultiReviewObligation | null {
  if (supervisionDemand(workflow, dispatchesAddressFindingsPrompts) === "none") return null;
  if (isGraphEngineProjection(workflow)) return "graph-run";
  if ((workflow.pendingResultConsumptions?.length ?? 0) > 0) return "result-consumption";
  if (workflow.phase === "cancelling") return "cancelling";
  if (workflow.phase === "interactive" && workflow.addressPromptPending === true) {
    return "address-handoff";
  }
  if (needsAutoPrLaunch(workflow)) return "pr-handoff";
  if (needsPausedStopReconciliation(workflow)) return "paused-stop";
  if (needsInteractiveAddressFindingsObservation(workflow)) return "interactive-fix";
  return workflow.phase === "reviewing" ? "reviewers" : "step";
}

/** Discovery entries from an authoritative listing (already validated). */
export function multiReviewDiscovery(
  records: readonly { id: string; snapshot: unknown }[],
  isWorkflow: (value: unknown) => value is MultiReviewWorkflow,
  dispatchesAddressFindingsPrompts: boolean,
): WorkflowDiscoveryResult<MultiReviewObligation> {
  const entries: WorkflowDiscoveryResult<MultiReviewObligation>["entries"] = [];
  for (const record of records) {
    if (!isWorkflow(record.snapshot)) continue;
    const obligation = multiReviewObligation(record.snapshot, dispatchesAddressFindingsPrompts);
    if (!obligation) continue;
    entries.push({ key: record.id, obligation, target: record.snapshot.environmentId });
  }
  return { entries, scanned: records.length, complete: true };
}

/**
 * Stable per-workflow jitter in `[0, spreadMs)`, so workflows restored together
 * after a restart do not all poll their providers in the same instant. The
 * identifier is only hashed locally; it never leaves this function.
 */
export function stableJitterMs(workflowId: string, spreadMs: number): number {
  if (spreadMs <= 0) return 0;
  let hash = 2166136261;
  for (let index = 0; index < workflowId.length; index++) {
    hash ^= workflowId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % Math.floor(spreadMs);
}
