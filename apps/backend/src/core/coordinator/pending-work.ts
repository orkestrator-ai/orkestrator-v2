/**
 * What will wake a main coordinator besides its workers: the builds, Multi
 * Reviews, pull requests, graph runs and feature plans it follows
 * (`status-wakes.ts` observes the same associations), and its own timers.
 *
 * A record that merely has not ended is not enough. A review ready to address,
 * a paused build or a conflicting pull request was already reported and moves
 * on only when someone acts, so counting it would tell a coordinator it can
 * stop when nothing is coming. Each is put where it belongs: pending, ready to
 * merge, stopped, or running with its updates turned off.
 */
import {
  normalizeAgentMessagingSettings,
  type CoordinatorStatusWakeMode,
} from "@orkestrator/protocol/agent-mail";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import type {
  CoordinatorPendingKind,
  CoordinatorWaitingOn,
} from "@orkestrator/protocol/coordinator-context";
import { scheduleOwnerKey } from "@orkestrator/protocol/scheduled-jobs";
import { graphRunCoordinatorStatus } from "../graph/run-coordinator-status.js";
import type { StorageService } from "../storage/index.js";
import { buildPipelineStatus } from "./build-pipeline-status.js";
import { record } from "./status-support.js";
import { MODE_ORDER, multiReviewStatus } from "./status-wakes.js";

export type CoordinatorPendingStorage = Pick<
  StorageService,
  "loadConfig" | "getBuildPipeline" | "getMultiReviewWorkflow" | "scheduledJobStore"
> & {
  coordinators: Pick<StorageService["coordinators"], "readCoordinatorSnapshot">;
  graphRuns: Pick<StorageService["graphRuns"], "getGraphRun">;
};

type Place = "pending" | "stopped" | "quiet" | "ready" | null;

/**
 * How long a review's started PR session is waited for. Once its pull request
 * opens a follow of its own takes over; a session that never opens one is
 * reported by nothing.
 */
const PR_SESSION_WAIT_MS = 60 * 60_000;

/** Review phases the backend is working through on its own. */
const RUNNING_REVIEW_PHASES: ReadonlySet<unknown> = new Set([
  "preparing",
  "reviewing",
  "consolidating",
  "addressing-findings",
  "cancelling",
]);

/** Reported states of a pull request that only someone's work changes. */
const STUCK_PR_STATES: ReadonlySet<string> = new Set([
  "conflicts",
  "checks-failed",
  "tests-failed",
  "required-checks",
]);

function sends(mode: CoordinatorStatusWakeMode, needed: CoordinatorStatusWakeMode): boolean {
  return MODE_ORDER[mode] >= MODE_ORDER[needed];
}

/** The state part of the last notice's key, without the resource it names. */
function toldState(association: CoordinatorWorkflowAssociation): string | undefined {
  return association.statusNotice?.key.split(":")[0];
}

function buildPlace(
  snapshot: unknown,
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
): Place {
  if (!record(snapshot) || snapshot.phase !== "paused") return "pending";
  const status = buildPipelineStatus(snapshot, association.resourceId);
  // An error pause nobody was told about yet is a wake on its way.
  const owed = status && status.key !== association.statusNotice?.key && sends(mode, status.mode);
  return owed ? "pending" : "stopped";
}

function reviewPlace(
  snapshot: unknown,
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
  now: number,
): Place {
  if (!record(snapshot)) return null;
  if (snapshot.phase === "paused") return "stopped";
  // With status wakes off only a review that ends is reported, and most stop
  // at their report instead.
  const running: Place = sends(mode, "settled") ? "pending" : "quiet";
  if (RUNNING_REVIEW_PHASES.has(snapshot.phase)) return running;
  const status = multiReviewStatus(snapshot, association.resourceId);
  if (!status) {
    const working =
      snapshot.phase === "ready" ||
      snapshot.addressPromptPending === true ||
      record(snapshot.addressFindingsSession);
    return working ? running : null;
  }
  if (status.state === "stalled") return running;
  const told = association.statusNotice;
  if (status.state === "pr-started" && told?.key.endsWith(status.key.slice("pr-started".length))) {
    // Any other PR state told for this attempt was its last word.
    const waited = now - Date.parse(told.notifiedAt);
    return toldState(association) === "pr-started" && waited < PR_SESSION_WAIT_MS ? running : null;
  }
  // A settled review waits for a decision: news once, then nothing.
  return status.key !== told?.key && sends(mode, status.mode) ? "pending" : null;
}

/** A workflow on another node, from what this node was last told about it. */
function remotePlace(
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
): Place {
  const told = toldState(association);
  if (association.kind === "build-pipeline") return told === "paused" ? "stopped" : "pending";
  if (!sends(mode, "settled")) return "quiet";
  return !told || told === "stalled" || told === "consolidating" || told === "pr-started"
    ? "pending"
    : "stopped";
}

function pullRequestPlace(
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
): Place {
  const told = toldState(association);
  const follow = association.pullRequest;
  if (told === "ready" && !follow?.reviewBlockedAt) return "ready";
  if (!sends(mode, "settled")) return "quiet";
  // A Resolve tab at work reports when it finishes, whatever was told before.
  if (follow?.resolve && !follow.resolve.notifiedAt) return "pending";
  return told && STUCK_PR_STATES.has(told) ? "stopped" : "pending";
}

const KINDS: Partial<Record<CoordinatorWorkflowAssociation["kind"], CoordinatorPendingKind>> = {
  "build-pipeline": "builds",
  "multi-review": "reviews",
  "pull-request": "pullRequests",
  "graph-run": "graphRuns",
  "feature-plan": "featurePlans",
};

async function placeOf(
  storage: CoordinatorPendingStorage,
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
  now: number,
): Promise<Place> {
  switch (association.kind) {
    case "build-pipeline": {
      if (association.nodeId) return remotePlace(association, mode);
      const pipeline = await storage.getBuildPipeline(association.resourceId);
      return pipeline ? buildPlace(pipeline.snapshot, association, mode) : null;
    }
    case "multi-review": {
      if (association.nodeId) return remotePlace(association, mode);
      const review = await storage.getMultiReviewWorkflow(association.resourceId);
      return review ? reviewPlace(review.snapshot, association, mode, now) : null;
    }
    case "pull-request":
      return pullRequestPlace(association, mode);
    case "graph-run": {
      if (association.nodeId) return null;
      const run = await storage.graphRuns.getGraphRun(association.resourceId);
      if (!run) return null;
      const status = graphRunCoordinatorStatus(run);
      return !status || status.terminal ? "pending" : "stopped";
    }
    case "feature-plan":
      // A failed exchange was reported, and only the user retries it.
      return association.nodeId || association.statusNotice ? null : "pending";
    default:
      return null;
  }
}

/** Everything pending for one coordinator but its workers. Throws when a read fails. */
export async function readCoordinatorPendingWork(
  storage: CoordinatorPendingStorage,
  workflows: readonly CoordinatorWorkflowAssociation[],
  input: { coordinatorId: string; projectId: string; suborks?: number },
  now = Date.now(),
): Promise<Omit<CoordinatorWaitingOn, "names" | "total">> {
  const config = await storage.loadConfig();
  const setting = normalizeAgentMessagingSettings(
    config.global.agentMessaging,
  ).coordinatorStatusWakes;
  // As `CoordinatorStatusWakes.effectiveMode`: Autonomous merge needs its notices.
  const mode: CoordinatorStatusWakeMode =
    setting === "off" && config.repositories?.[input.projectId]?.authorizedMerge === "autonomous"
      ? "settled"
      : setting;
  const live = workflows.filter(
    (association) =>
      association.coordinatorId === input.coordinatorId &&
      !association.pending &&
      !association.terminalNotifiedAt &&
      !association.nodeRelease &&
      !association.remoteGoneAt,
  );
  // A review whose pull request has a follow of its own is that follow now.
  const handedOver = new Set(live.map((item) => item.pullRequest?.reviewAssociationId));
  const counts = { pending: {}, stopped: {}, quiet: {} } as Record<
    "pending" | "stopped" | "quiet",
    NonNullable<CoordinatorWaitingOn["pending"]>
  >;
  let readyPullRequests = 0;
  const places = await Promise.all(
    live.map(async (association) =>
      handedOver.has(association.id) ? null : placeOf(storage, association, mode, now),
    ),
  );
  for (const [index, place] of places.entries()) {
    const kind = KINDS[live[index]!.kind];
    if (!place || !kind) continue;
    if (place === "ready") readyPullRequests += 1;
    else counts[place][kind] = (counts[place][kind] ?? 0) + 1;
  }
  if (input.suborks) counts.pending.suborks = input.suborks;
  // Nothing fires while scheduling is off; its schedules are only kept. Main
  // schedules follow the coordinator, whichever conversation is its main.
  const { timers, others } = config.global.experimentalScheduling
    ? storage.scheduledJobStore().selfWakes(
        scheduleOwnerKey({
          kind: "coordinator",
          projectId: input.projectId,
          coordinatorId: input.coordinatorId,
          conversationId: "",
          role: "main",
        }),
      )
    : { timers: [], others: 0 };
  if (timers.length > 0) counts.pending.timers = timers.length;
  return {
    ...counts,
    readyPullRequests,
    ...(timers[0] ? { nextTimerAt: timers[0] } : {}),
    ...(others > 0 ? { otherSchedules: others } : {}),
  };
}
