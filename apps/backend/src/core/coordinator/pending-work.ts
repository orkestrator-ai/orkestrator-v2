/**
 * What will wake a main coordinator besides its workers: the builds, Multi
 * Reviews, pull requests, graph runs and feature plans it follows
 * (`status-wakes.ts` observes the same associations), and its own timers.
 *
 * A record that merely has not ended is not enough. A review ready to address,
 * a paused build or a conflicting pull request was already reported and moves
 * on only when someone acts, so counting it would tell a coordinator it can
 * stop when nothing is coming. Each is put where it belongs: pending, ready to
 * merge, stopped, running with its updates turned off, or unsure, when it may
 * end without a notice or its machine has not answered for too long.
 *
 * `list_workflows` with `openOnly` reads the same places
 * (`readCoordinatorOpenWork`), so the line and the list never disagree.
 */
import {
  normalizeAgentMessagingSettings,
  type CoordinatorStatusWakeMode,
} from "@orkestrator/protocol/agent-mail";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import type {
  CoordinatorOpenWorkItem,
  CoordinatorPendingKind,
  CoordinatorWaitingOn,
} from "@orkestrator/protocol/coordinator-context";
import { pipelineAccountWait } from "@orkestrator/protocol/pipeline-provider-recovery";
import { scheduleOwnerKey } from "@orkestrator/protocol/scheduled-jobs";
import { graphRunCoordinatorStatus } from "../graph/run-coordinator-status.js";
import type { StorageService } from "../storage/index.js";
import { buildPipelineStatus } from "./build-pipeline-status.js";
import { featurePlanCoordinatorStatus } from "./feature-plan-status.js";
import { sameMergeUrl } from "../merge-requests.js";
import { runPhaseState } from "./pipeline-worker-runs.js";
import { REQUIRED_CHECKS_KEY } from "./pr-status.js";
import { record } from "./status-support.js";
import { type CoordinatorStatus, MODE_ORDER, multiReviewStatus } from "./status-wakes.js";
import type { CoordinatorWorkReadings } from "./work-readings.js";

export type CoordinatorPendingStorage = Pick<
  StorageService,
  "loadConfig" | "getBuildPipeline" | "getMultiReviewWorkflow" | "scheduledJobStore"
> & {
  coordinators: Pick<StorageService["coordinators"], "readCoordinatorSnapshot">;
  graphRuns: Pick<StorageService["graphRuns"], "getGraphRun">;
  kanban: Pick<StorageService["kanban"], "getFeaturePlan">;
};

type Place = CoordinatorOpenWorkItem["standing"] | null;

export interface CoordinatorPendingInput {
  coordinatorId: string;
  projectId: string;
  suborks?: number;
  /** Pull requests whose merge the user asked for and that wait for tests (On request). */
  requestedMerges?: readonly string[];
  /** What this process last read on other machines. Without it, work there is never a sure wake. */
  readings?: CoordinatorWorkReadings;
}

/**
 * How long a review's started PR session is listed. Once its pull request opens
 * a follow of its own takes over; a session that never opens one is reported by
 * nothing, so it is never a sure wake.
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
]);

/** Told states of a review on another node that it leaves by itself. */
const MOVING_REVIEW_STATES: ReadonlySet<string> = new Set(["stalled", "consolidating"]);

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
  if (!record(snapshot) || typeof snapshot.phase !== "string") return "unsure";
  // Failed for now, and not over: it goes on once its machine has an account.
  if (pipelineAccountWait(snapshot)) return "stopped";
  switch (runPhaseState("build-pipeline", snapshot.phase)) {
    case "ended":
      // Over, whether or not its last notice could be delivered.
      return null;
    case "running":
      return "pending";
    case "paused":
      return pausedPlace(buildPipelineStatus(snapshot, association.resourceId), association, mode);
    default:
      // A phase this build does not know, such as a newer version's.
      return "unsure";
  }
}

function pausedPlace(
  status: Pick<CoordinatorStatus, "key" | "mode"> | null | undefined,
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
): Place {
  // An error pause nobody was told about yet is a wake on its way.
  const owed = status && status.key !== association.statusNotice?.key && sends(mode, status.mode);
  return owed ? "pending" : "stopped";
}

/** A build on another node, from its machine's last answer. */
function remoteBuildPlace(
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
  readings: CoordinatorWorkReadings | undefined,
  now: number,
): Place {
  if (!readings) return "unsure";
  const { value, stale } = readings.read(association, now);
  if (value?.state === "ended" || value?.state === "gone") return null;
  if (stale) return "unsure";
  if (value?.state === "paused") return pausedPlace(value.status, association, mode);
  if (value) return "pending";
  // Not read yet since this process started: what this node was last told.
  return toldState(association) === "paused" ? "stopped" : "pending";
}

/** A review whose PR session was reported as started, by `running` when it was at work. */
function prSessionPlace(
  association: CoordinatorWorkflowAssociation,
  running: "pending" | "quiet" | "unsure",
  now: number,
): Place {
  const waited = now - Date.parse(association.statusNotice?.notifiedAt ?? "");
  if (!(waited < PR_SESSION_WAIT_MS)) return null;
  return running === "pending" ? "unsure" : running;
}

function reviewPlace(
  snapshot: unknown,
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
  handedOver: boolean,
  now: number,
): Place {
  if (!record(snapshot)) return null;
  if (snapshot.phase === "paused") {
    return pausedPlace(multiReviewStatus(snapshot, association.resourceId), association, mode);
  }
  // With status wakes off only a review that ends is reported, and most stop
  // at their report instead.
  const running = sends(mode, "settled") ? "pending" : "quiet";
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
  if (status.state === "pr-started") {
    // The follow reports its pull request from here on.
    if (handedOver) return null;
    if (told?.key.endsWith(status.key.slice("pr-started".length)))
      // Any other PR state told for this attempt was its last word.
      return toldState(association) === "pr-started"
        ? prSessionPlace(association, running, now)
        : null;
  }
  // A settled review waits for a decision: news once, then nothing.
  return status.key !== told?.key && sends(mode, status.mode) ? "pending" : null;
}

/** A review on another node, from what this node was last told about it. */
function remoteReviewPlace(
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
  handedOver: boolean,
  readings: CoordinatorWorkReadings | undefined,
  now: number,
): Place {
  const told = toldState(association);
  const { value, stale } = readings?.read(association, now) ?? { stale: true };
  if (value?.state === "gone") return null;
  if (value?.state === "paused" && !stale) return pausedPlace(value.status, association, mode);
  // Not read yet since this process started: what this node was last told.
  if (!value && told === "paused") return "stopped";
  const running = stale ? "unsure" : sends(mode, "settled") ? "pending" : "quiet";
  const addressing =
    Date.parse(association.addressingStartedAt ?? "") >
    Date.parse(association.statusNotice?.notifiedAt ?? "");
  // Its machine reads it as no longer paused, so somebody resumed it.
  if (!told || told === "paused" || addressing || MOVING_REVIEW_STATES.has(told)) return running;
  // Any other state waits for a decision, as in `reviewPlace`.
  return told === "pr-started" && !handedOver ? prSessionPlace(association, running, now) : null;
}

function pullRequestPlace(
  association: CoordinatorWorkflowAssociation,
  mode: CoordinatorStatusWakeMode,
  requested: boolean,
): Place {
  // As `CoordinatorStatusWakes.observePullRequest`: the user waits for this merge.
  if (requested && !sends(mode, "settled")) mode = "settled";
  const told = toldState(association);
  const follow = association.pullRequest;
  if (told === "ready" && !follow?.reviewBlockedAt && !follow?.checksPendingAt) return "ready";
  if (!sends(mode, "settled")) return "quiet";
  // A Resolve tab at work reports when it finishes, whatever was told before.
  if (follow?.resolve && !follow.resolve.notifiedAt) return "pending";
  // Held for the reviewer who asked for changes.
  if (follow?.reviewBlockedAt) return "stopped";
  // Its checks may still pass by themselves, or never run.
  if (told === REQUIRED_CHECKS_KEY) return "unsure";
  // A draft, a missing review or a branch behind its base: only someone moves it.
  if (follow?.heldReason) return "stopped";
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
  handedOver: boolean,
  readings: CoordinatorWorkReadings | undefined,
  now: number,
  requested: boolean,
): Promise<Place> {
  switch (association.kind) {
    case "build-pipeline": {
      if (association.nodeId) return remoteBuildPlace(association, mode, readings, now);
      const pipeline = await storage.getBuildPipeline(association.resourceId);
      return pipeline ? buildPlace(pipeline.snapshot, association, mode) : null;
    }
    case "multi-review": {
      if (association.nodeId)
        return remoteReviewPlace(association, mode, handedOver, readings, now);
      const review = await storage.getMultiReviewWorkflow(association.resourceId);
      return review ? reviewPlace(review.snapshot, association, mode, handedOver, now) : null;
    }
    case "pull-request":
      return pullRequestPlace(association, mode, requested);
    case "graph-run": {
      if (association.nodeId) return null;
      const run = await storage.graphRuns.getGraphRun(association.resourceId);
      if (!run) return null;
      const status = graphRunCoordinatorStatus(run);
      return !status || status.terminal ? "pending" : "stopped";
    }
    case "feature-plan": {
      const operationId = association.featurePlan?.operationId;
      if (association.nodeId || !operationId) return null;
      const plan = await storage.kanban.getFeaturePlan(association.resourceId);
      const observed = featurePlanCoordinatorStatus(
        plan?.projectId === association.projectId ? plan : null,
        operationId,
      );
      if (!observed) return "pending";
      // A failure is news once; only the user's retry, the same exchange, moves it.
      return "status" in observed && observed.status.key !== association.statusNotice?.key
        ? "pending"
        : null;
    }
    default:
      return null;
  }
}

/** Where each record a coordinator still follows stands. Settled ones are left out. */
async function readPlaces(
  storage: CoordinatorPendingStorage,
  workflows: readonly CoordinatorWorkflowAssociation[],
  input: CoordinatorPendingInput,
  now: number,
) {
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
      // A start that has not returned, or never did: no work exists under it.
      !association.pending &&
      !association.resourceId.startsWith("pending:") &&
      !association.terminalNotifiedAt &&
      !association.nodeRelease &&
      !association.remoteGoneAt,
  );
  // The pull request of such a review is reported by a follow of its own. The
  // review still reports what else it does, such as addressing new findings.
  const handedOver = new Set(live.map((item) => item.pullRequest?.reviewAssociationId));
  const requested = live.map(
    ({ pullRequest }) =>
      input.requestedMerges?.some((url) => sameMergeUrl(pullRequest?.prUrl, url)) === true,
  );
  const places = await Promise.all(
    live.map((association, index) =>
      placeOf(
        storage,
        association,
        mode,
        handedOver.has(association.id),
        input.readings,
        now,
        requested[index]!,
      ),
    ),
  );
  return {
    config,
    open: live.flatMap((association, index) => {
      const place = places[index];
      const kind = KINDS[association.kind];
      return place && kind ? [{ association, kind, place, requested: requested[index]! }] : [];
    }),
  };
}

/** The followed work besides workers, record by record, for `list_workflows`. */
export async function readCoordinatorOpenWork(
  storage: CoordinatorPendingStorage,
  workflows: readonly CoordinatorWorkflowAssociation[],
  input: CoordinatorPendingInput,
  now = Date.now(),
): Promise<CoordinatorOpenWorkItem[]> {
  const { open } = await readPlaces(storage, workflows, input, now);
  return open.map(({ association, place }) => ({
    associationId: association.id,
    standing: place,
    ...(association.workerOutcome?.name ? { name: association.workerOutcome.name } : {}),
  }));
}

/** Everything pending for one coordinator but its workers. Throws when a read fails. */
export async function readCoordinatorPendingWork(
  storage: CoordinatorPendingStorage,
  workflows: readonly CoordinatorWorkflowAssociation[],
  input: CoordinatorPendingInput,
  now = Date.now(),
): Promise<Omit<CoordinatorWaitingOn, "names" | "total">> {
  const { config, open } = await readPlaces(storage, workflows, input, now);
  const counts = { pending: {}, stopped: {}, quiet: {}, unsure: {} } as Record<
    "pending" | "stopped" | "quiet" | "unsure",
    NonNullable<CoordinatorWaitingOn["pending"]>
  >;
  let readyPullRequests = 0;
  let requestedPullRequests = 0;
  for (const { kind, place, requested } of open) {
    // Asked for already: the coordinator merges it, and the user is not waited for.
    if (place === "ready" && requested) requestedPullRequests += 1;
    else if (place === "ready") readyPullRequests += 1;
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
    ...(requestedPullRequests > 0 ? { requestedPullRequests } : {}),
    ...(timers[0] ? { nextTimerAt: timers[0] } : {}),
    ...(others > 0 ? { otherSchedules: others } : {}),
  };
}
