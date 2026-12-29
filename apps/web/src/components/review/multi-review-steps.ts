/**
 * What the Multi Review tab shows for each pipeline step and reviewer: step
 * states, runtimes, labels and the tab options that open a step's session.
 * Everything here is a pure reading of the workflow snapshot, so it can be
 * tested phase by phase without rendering the tab.
 */

import type {
  MultiReviewPhase,
  MultiReviewStepKind,
  MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import {
  isMultiReviewTestStep,
  multiReviewFailedAfterReport,
  MULTI_REVIEW_ADDRESS_FINDINGS_TAB_TITLE,
  MULTI_REVIEW_REVIEW_TAB_TITLE,
  multiReviewSharedSessionStep,
  multiReviewTestsEnded,
} from "@orkestrator/protocol/multi-review";
import { changeTestStopWords } from "@orkestrator/protocol/change-tests";
import { TESTS_NEED_A_LOOK } from "@orkestrator/protocol/test-gaps";
import { passedWithoutTests } from "@orkestrator/protocol/test-results";
import type { NativeAgentTurnPhase } from "@orkestrator/protocol/native-agent";
import { AGENT_PLATFORM_LABELS, isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { reviewerBlockedReason, reviewerCouldNotStart } from "@orkestrator/protocol/review-fanout";
import type { CreateTabOptions } from "@/contexts/TerminalContext";
import type { PrState } from "@/types";
import { formatElapsed } from "@/lib/format-elapsed";
import {
  formatRuntimeParts,
  runtimeParts,
  runtimeSummary,
  type RuntimeParts,
} from "@/lib/review/runtime-summary";
import type { MultiReviewFlowNodeModel } from "./MultiReviewFlowGraph";
import type { MultiReviewFlowState } from "./multi-review-flow";

/**
 * Opens the idle consolidation session as a normal native agent tab. If that
 * provider session was deleted, the native tab asks the backend to seed and
 * record a fresh replacement before exposing it to the user.
 */
export function multiReviewAddressFindingsSessionTabOptions(
  workflow: MultiReviewWorkflow,
): CreateTabOptions | null {
  const session = workflow.addressFindingsSession;
  if (!session?.providerSessionId) return null;
  return {
    tabId: workflow.addressFindingsTabId ?? `multi-review-fix:${workflow.id}`,
    activateExistingTab: true,
    agentLaunchMode: "native",
    resumeSessionId: session.providerSessionId,
    displayTitle: MULTI_REVIEW_ADDRESS_FINDINGS_TAB_TITLE,
    isReviewTab: true,
    hideStructuredOutput: true,
    initialAgentModel:
      workflow.addressFindingsModel.model === "default"
        ? undefined
        : workflow.addressFindingsModel.model,
    initialReasoningEffort: workflow.addressFindingsModel.reasoningEffort,
    initialConversationMode: "build",
    // A backend-owned turn is in flight. Seeding a fresh replacement for a
    // missing provider session would show an empty tab that looks like the
    // supervisor's work, so only the real session may be attached to.
    ...(session.status === "running" ? { requireExistingResumeSession: true } : {}),
  };
}

/**
 * The preparation/consolidation session, which records its own provider.
 * Consolidation moves to a session of its own, so the preparation step reads
 * the session the backend kept for it once that has happened.
 */
export function multiReviewReviewSession(
  workflow: MultiReviewWorkflow,
  step: "prepare" | "consolidate" = "consolidate",
): MultiReviewWorkflow["reviewSession"] {
  return (
    (step === "prepare" ? workflow.preparationSession : undefined) ??
    workflow.reviewSession ??
    (workflow.reviewModel || workflow.consolidationModel
      ? undefined
      : workflow.addressFindingsSession)
  );
}

/** Opens a preparation or consolidation conversation, never the Address Findings tab. */
export function multiReviewReviewSessionTabOptions(
  workflow: MultiReviewWorkflow,
  step: "prepare" | "consolidate" = "consolidate",
): CreateTabOptions | null {
  const session = multiReviewReviewSession(workflow, step);
  if (!session?.providerSessionId) return null;
  return {
    // A restarted step (possibly on another provider) gets a new provider
    // session, so the tab identity follows it instead of refocusing a tab that
    // is still attached to the abandoned session.
    tabId: `multi-review-review:${workflow.id}:${session.providerSessionId}`,
    activateExistingTab: true,
    agentLaunchMode: "native",
    resumeSessionId: session.providerSessionId,
    displayTitle: MULTI_REVIEW_REVIEW_TAB_TITLE,
    isReviewTab: true,
    hideStructuredOutput: true,
    initialAgentModel: session.model === "default" ? undefined : session.model,
    initialReasoningEffort: session.reasoningEffort,
    initialConversationMode: "plan",
    ...(session.status === "running" ? { requireExistingResumeSession: true } : {}),
  };
}

/**
 * The supervisor drives preparation and consolidation in one coordinator
 * session, then performs fixing in a separate session. Each node needs both a
 * label and the state that decides its look and whether its session can open.
 * Steps share the graph's state vocabulary, so a step and a reviewer in the
 * same state look the same.
 */
export type MultiReviewStepState = MultiReviewFlowState;

export interface MultiReviewStepStatus {
  label: string;
  state: MultiReviewStepState;
}

const PACKAGE_PRODUCED_PHASES: ReadonlySet<MultiReviewPhase> = new Set<MultiReviewPhase>([
  "reviewing",
  "consolidating",
  "ready",
  "addressing-findings",
  "interactive",
  "completed",
]);

function step(label: string, state: MultiReviewStepState): MultiReviewStepStatus {
  return { label, state };
}

/**
 * A cancelled workflow cancels every step it had not already finished. Settling
 * to `cancelled` clears the active request, so there is no per-step record left
 * to attribute the stop to, and reporting the steps individually would be a
 * guess rather than a reading.
 */
function cancellationStep(phase: MultiReviewPhase): MultiReviewStepStatus | null {
  if (phase === "cancelling") return step("Canceling", "cancelling");
  if (phase === "cancelled") return step("Canceled", "cancelled");
  return null;
}

/** Keep preparation visible as a completed step after the workflow moves on. */
export function reviewPackageGenerationStep(workflow: MultiReviewWorkflow): MultiReviewStepStatus {
  // The Test step runs in the `preparing` phase, long after the package.
  if (isMultiReviewTestStep(workflow)) return step("Package ready", "complete");
  if (workflow.phase === "preparing") return step("Generating package", "running");
  if (workflow.phase === "paused" && workflow.pausedStep === "prepare") {
    return step("Paused", "paused");
  }
  // Workflows persisted before file-backed packages were introduced can have
  // advanced beyond preparation without carrying a reviewPackage pointer, so a
  // phase or a dispatched reviewer stands in as the evidence. A reviewer only
  // receives a session once the package it reads exists.
  const produced =
    workflow.reviewPackage !== undefined ||
    PACKAGE_PRODUCED_PHASES.has(workflow.phase) ||
    workflow.reviewers.some(
      (reviewer) => reviewer.providerSessionId !== undefined || reviewer.report !== undefined,
    );
  if (produced) return step("Package ready", "complete");
  const cancelled = cancellationStep(workflow.phase);
  if (cancelled) return cancelled;
  // Nothing was produced and nothing downstream ever started, so preparation is
  // the only step this workflow can have been running when it failed.
  if (workflow.phase === "failed") return step("Failed", "failed");
  return step("Not started", "not-started");
}

/** Consolidation is a separate step which waits for the independent reviewers. */
export function consolidationStep(workflow: MultiReviewWorkflow): MultiReviewStepStatus {
  if (workflow.consolidatedReport !== undefined) return step("Complete", "complete");
  if (workflow.phase === "consolidating") return step("Consolidating findings", "running");
  if (workflow.phase === "paused" && workflow.pausedStep === "consolidate") {
    return step("Paused", "paused");
  }
  if (workflow.phase === "paused" && workflow.pausedStep === "prepare") {
    return step("Waiting for review package", "not-started");
  }
  if (workflow.phase === "reviewing") return step("Waiting for reviews", "not-started");
  if (workflow.phase === "preparing") return step("Waiting for review package", "not-started");
  const cancelled = cancellationStep(workflow.phase);
  if (cancelled) return cancelled;
  // `fail` preserves the request that was in flight, and only a consolidation
  // turn can fail here. A preparation or reviewer failure leaves this step
  // unrun, so claiming it failed would contradict the card and the panel that
  // show the real cause.
  if (workflow.phase === "failed" && workflow.activeRequest?.kind === "consolidate") {
    return step("Failed", "failed");
  }
  // A graph-engine review keeps no request once its run ended (item 301): its
  // consolidation session says whether that step is the one that failed.
  if (
    workflow.phase === "failed" &&
    workflow.engine === "graph" &&
    workflow.reviewSession?.status === "failed"
  ) {
    return step("Failed", "failed");
  }
  return step("Not started", "not-started");
}

/** The Address Findings turn is the last step, and only the user can start it. */
export function addressFindingsStep(workflow: MultiReviewWorkflow): MultiReviewStepStatus {
  const testing = workflow.testing;
  // Tested, or being tested: whatever Address Findings had to do is done.
  if (testing && (testing.active || (workflow.phase === "ready" && testing.outcome))) {
    if (testing.accepted) return step("Findings accepted", "not-started");
    return workflow.addressFindingsLaunch
      ? step("Complete", "complete")
      : step("Nothing to fix", "not-started");
  }
  if (workflow.phase === "completed") return step("Complete", "complete");
  if (workflow.phase === "addressing-findings") return step("Addressing findings", "running");
  if (workflow.phase === "paused" && workflow.pausedStep === "address-findings") {
    return step("Paused", "paused");
  }
  if (workflow.phase === "paused" && workflow.pausedStep === "prepare") {
    return step("Waiting for review package", "not-started");
  }
  if (workflow.phase === "paused" && workflow.pausedStep === "consolidate") {
    return step("Waiting for consolidation", "not-started");
  }
  if (workflow.phase === "interactive") {
    if (workflow.addressPromptPending === true) return step("Starting session", "running");
    if (
      workflow.addressFindingsSession?.status === "idle" &&
      workflow.stepRuntimes?.["address-findings"]?.completedAt !== undefined
    )
      return step("Complete", "complete");
    if (workflow.addressFindingsSession?.status === "failed") return step("Failed", "failed");
    if (workflow.addressFindingsSession?.status === "cancelled")
      return step("Canceled", "cancelled");
    return step("Interactive session", "running");
  }
  const cancelled = cancellationStep(workflow.phase);
  if (cancelled) return cancelled;
  const dispatched =
    workflow.activeRequest?.kind === "address-findings" ||
    workflow.addressFindingsResult !== undefined ||
    workflow.addressPromptPending === true ||
    multiReviewFailedAfterReport(workflow) ||
    // A graph-engine Address Findings that started (item 301), whose run then ended.
    (workflow.engine === "graph" && workflow.stepRuntimes?.["address-findings"] !== undefined) ||
    (workflow.engine === "graph" && workflow.addressFindingsSession?.status === "failed");
  if (workflow.phase === "failed" && dispatched) return step("Failed", "failed");
  if (workflow.phase === "ready") return step("Ready to start", "not-started");
  return step("Not started", "not-started");
}

/** Whether the tests or the PR follow consolidation: nothing to fix, or accepted as it is. */
export function multiReviewSkipsFix(workflow: MultiReviewWorkflow): boolean {
  const report = workflow.consolidatedReport;
  const testing = workflow.testing;
  if (testing?.accepted) return true;
  if (testing ? workflow.addressFindingsLaunch : workflow.phase !== "ready") return false;
  return report?.issues.length === 0 && report.testCoverageGaps.length === 0;
}

/** The Test step of a review that tests after its fixes; null in the other order. */
export function multiReviewTestStep(workflow: MultiReviewWorkflow): MultiReviewStepStatus | null {
  const testing = workflow.testing;
  if (!testing) return null;
  if (testing.active) {
    if (workflow.phase === "paused") return step("Paused", "paused");
    if (workflow.phase === "failed") return step("Failed", "failed");
    const cancelled = cancellationStep(workflow.phase);
    if (cancelled) return cancelled;
    const stop = testing.tests?.capacityStop;
    if (stop) return step(changeTestStopWords(stop).step, "running");
    return step(workflow.validationRun ? "Testing" : "Choosing tests", "running");
  }
  if (testing.outcome === "passed") return step(multiReviewTestsEnded(workflow), "complete");
  if (testing.outcome === "blocked") return step("Tests not passing", "failed");
  const cancelled = cancellationStep(workflow.phase);
  if (cancelled) return cancelled;
  if (workflow.phase === "ready") return step("Ready to start", "not-started");
  if (workflow.phase === "interactive" || workflow.phase === "addressing-findings") {
    return step("Waiting for Address Findings", "not-started");
  }
  return step("Not started", "not-started");
}

export type MultiReviewStepKey = "package" | "consolidation" | "fix";

/**
 * Why a failed step failed, for its node. A step is only shown failed when the
 * workflow's failure belongs to it, so the workflow error is that step's; an
 * interactive Address Findings session that stopped records its own.
 */
export function multiReviewStepError(
  workflow: MultiReviewWorkflow,
  key: MultiReviewStepKey,
  status: MultiReviewStepStatus,
): string | undefined {
  if (status.state !== "failed") return undefined;
  if (key === "fix" && workflow.phase === "interactive") {
    return workflow.addressFindingsSession?.error ?? workflow.error;
  }
  return workflow.error;
}

const STEP_KEY: Record<MultiReviewStepKind, MultiReviewStepKey> = {
  prepare: "package",
  consolidate: "consolidation",
  "address-findings": "fix",
};

/**
 * Which step owns the Address Findings session's clock. The three steps share one provider
 * session and every dispatch resets `startedAt`, so a runtime shown against the
 * wrong card would be the next step's elapsed time under a settled step's name.
 */
export function addressFindingsSessionRuntimeStep(
  workflow: MultiReviewWorkflow,
): MultiReviewStepKey | null {
  const kind = multiReviewSharedSessionStep(workflow);
  return kind ? STEP_KEY[kind] : null;
}

export function addressFindingsSessionRuntimeSummary(
  session: NonNullable<MultiReviewWorkflow["addressFindingsSession"]>,
  now = Date.now(),
): string | null {
  const startedAt = Date.parse(session.startedAt);
  if (!Number.isFinite(startedAt)) return null;
  const running = session.status === "running";
  const completedAt = session.completedAt ? Date.parse(session.completedAt) : Number.NaN;
  if (!running && !Number.isFinite(completedAt)) return null;
  const end = running ? now : completedAt;
  return formatElapsed(Math.max(0, Math.floor((end - startedAt) / 1_000)));
}

export type FixSessionOpenOutcome =
  "opened" | "no-session" | "environment-unavailable" | "tab-rejected";

/** Status copy for the backend-owned PR launch that follows a successful Address Findings or a clean report. */
export function autoPrLaunchNotice(
  launch: NonNullable<MultiReviewWorkflow["autoPrLaunch"]>,
  /** A graph-engine review (item 301): a system step, not an agent tab, opens it. */
  graphEngine = false,
  /** The review tests after its fixes, so how its tests ended authorized the launch. */
  tested?: ReturnType<typeof multiReviewTestsEnded>,
): {
  text: string;
  tone: "muted" | "success" | "warning";
} {
  const reason = tested
    ? {
        "Tests passed": "The tests passed",
        [TESTS_NEED_A_LOOK]: "The tests ended, and some need a look",
        "No tests ran": "The Test step ended without a test to run",
      }[tested]
    : launch.basis === "clean-review"
      ? "The review found nothing to fix"
      : "The fix completed";
  if (launch.state === "launched") {
    return {
      text: graphEngine
        ? `${reason}, so the graph run's pull request step pushed the branch and opened the pull request.`
        : `${reason}, so a PR tab was launched to commit, push, and open the pull request.`,
      tone: "success",
    };
  }
  if (launch.state === "skipped") {
    return { text: launch.message ?? "The automatic pull request was skipped.", tone: "muted" };
  }
  if (launch.state === "failed") {
    return {
      text: `The pull request could not be started automatically${launch.message ? `: ${launch.message}` : "."} Use the PR button to create it.`,
      tone: "warning",
    };
  }
  return {
    text: graphEngine
      ? `${reason}. The graph run is writing the description and opening the pull request.`
      : `${reason}. The pull request agent is being launched in the background.`,
    tone: "muted",
  };
}

/** What the PR node shows: the automatic launch, its agent, and the environment's pull request. */
export interface PullRequestStepStatus {
  state: MultiReviewFlowState;
  label: string;
  pendingLabel?: string;
  statusWord?: MultiReviewFlowNodeModel["statusWord"];
  error?: string;
}

const ACTIVE_AGENT_PHASES: ReadonlySet<NativeAgentTurnPhase> = new Set<NativeAgentTurnPhase>([
  "running",
  "blocked",
  "cancelling",
  "recovering",
]);

/**
 * The PR stage. A pull request counts as this review's outcome once the PR
 * agent was launched for it or the step before it finished, so one that was
 * already open does not complete the pipeline before it has run.
 *
 * `agentPhase` is read from the backend while the overview is active. While
 * it works the node runs; once it settles without a pull request having been
 * detected the node says so rather than claiming one.
 */
export function pullRequestStep({
  autoPr,
  launch,
  prUrl,
  prState,
  agentPhase,
  upstreamComplete,
  graphEngine = false,
  tested = false,
}: {
  autoPr: boolean;
  launch: MultiReviewWorkflow["autoPrLaunch"];
  prUrl: string | null;
  prState: PrState | null;
  agentPhase: NativeAgentTurnPhase | undefined;
  /** Address Findings, or the clean report that stood in for it, finished. */
  upstreamComplete: boolean;
  /**
   * A graph-engine review (item 301): the graph run's `open-pull-request`
   * system step opens it, so `launched` means it exists and no agent runs.
   */
  graphEngine?: boolean;
  /** The review tests after its fixes, and the PR waits for that. */
  tested?: boolean;
}): PullRequestStepStatus {
  const launched = launch?.state === "launched";
  if (prUrl && (launched || upstreamComplete)) {
    const state = prState ?? "open";
    return {
      state: "complete",
      label: `Pull request ${state}`,
      statusWord: { text: state, tone: state === "closed" ? "warning" : "muted" },
    };
  }
  if (graphEngine && launched) {
    return { state: "complete", label: "Pull request opened by the graph run" };
  }
  if (graphEngine && launch?.state === "pending") {
    return {
      state: "running",
      label: "The graph run is writing the description and opening the pull request",
      statusWord: { text: "opening", tone: "running" },
    };
  }
  if (launched && agentPhase && ACTIVE_AGENT_PHASES.has(agentPhase)) {
    if (agentPhase === "blocked") {
      return {
        state: "running",
        label: "The PR agent is waiting for input",
        statusWord: { text: "needs input", tone: "warning" },
      };
    }
    return {
      state: "running",
      label: "The PR agent is committing, pushing, and opening the pull request",
      statusWord: { text: "working", tone: "running" },
    };
  }
  switch (launch?.state) {
    case "pending":
      return {
        state: "running",
        label: "The PR agent is being launched",
        statusWord: { text: "launching", tone: "running" },
      };
    case "launched":
      if (agentPhase === "error") {
        return {
          state: "failed",
          label: "The PR agent stopped with an error",
          error: "The PR agent stopped with an error. Open its session to see why.",
        };
      }
      if (agentPhase === "idle") {
        return {
          state: "complete",
          label: "The PR agent finished, but no pull request has been detected yet",
          statusWord: { text: "no PR yet", tone: "warning" },
        };
      }
      return {
        state: "paused",
        label: "The PR agent was launched; its current status is unavailable",
        statusWord: { text: "status unknown", tone: "warning" },
      };
    case "skipped":
      return {
        state: "not-started",
        label: launch.message ?? "The automatic pull request was skipped",
        pendingLabel: "skipped",
      };
    case "failed":
      return {
        state: "failed",
        label: "The pull request could not be started automatically",
        error: autoPrLaunchNotice(launch).text,
      };
    default:
      return autoPr
        ? {
            state: "not-started",
            label: tested
              ? "The PR agent starts once the tests pass"
              : "The PR agent starts once Address Findings completes",
            pendingLabel: "waiting",
          }
        : {
            state: "not-started",
            label: "Automatic PR is off. Use the PR button to create one",
            pendingLabel: "manual",
          };
  }
}

/** `#123 · into main`, or just the target branch before a pull request exists. */
export function pullRequestDetail(prUrl: string | null, targetBranch: string): string {
  const number = prUrl?.match(/\/pull\/(\d+)/)?.[1];
  return number ? `#${number} · into ${targetBranch}` : `into ${targetBranch}`;
}

export function openAddressFindingsSessionError(
  outcome: Exclude<FixSessionOpenOutcome, "opened">,
  source: "automatic" | "manual",
): string {
  if (outcome === "no-session") return "The consolidation session is no longer available";
  if (outcome === "environment-unavailable") {
    return source === "automatic"
      ? "The Address Findings request was delivered, but this environment cannot open agent tabs right now. When it is ready, use Open Address Findings session."
      : "The environment is not ready to open the Address Findings session.";
  }
  return source === "automatic"
    ? "The Address Findings request was delivered, but its tab could not be opened. Close another tab if needed, then use Open Address Findings session."
    : "The Address Findings session tab could not be opened. Close another tab if the workspace is at its limit, then try again.";
}

/**
 * A reviewer only stops producing status while it is still supposed to be
 * working, so the notice is limited to those states: a settled reviewer keeps
 * its result rather than being relabelled by a stale stall flag.
 */
export function reviewerStatusNote(
  reviewer: MultiReviewWorkflow["reviewers"][number],
): { text: string; tone: "muted" | "warning" | "destructive" } | null {
  if (reviewer.status === "cancelled") {
    return { text: "Stopped · excluded from the consolidated report", tone: "muted" };
  }
  if (reviewer.error) return { text: reviewer.error, tone: "destructive" };
  if (reviewer.status === "running" && reviewer.stalledSince) {
    return {
      text: "No activity for a while — stop it to continue without this reviewer",
      tone: "warning",
    };
  }
  return null;
}

/** A reviewer whose agent could not start, as a panel's notice names it. */
export interface ReviewerStartFailure {
  /** "Reviewer 3". */
  name: string;
  agent: string;
  error?: string;
}

/**
 * The panel-level notice for reviewers whose agent could not start, so a
 * smaller panel never passes for a whole one. Null when every reviewer started.
 */
export function reviewerStartFailureNotice(
  failures: readonly ReviewerStartFailure[],
  panelSize: number,
): { headline: string; reasons: string[] } | null {
  if (failures.length === 0) return null;
  const agentName = (agent: string) =>
    isAgentPlatform(agent) ? AGENT_PLATFORM_LABELS[agent] : agent;
  const [first] = failures;
  const headline =
    failures.length >= panelSize
      ? panelSize === 1
        ? `The reviewer (${agentName(first!.agent)}) could not start, so this review has no reviewer report.`
        : `No reviewer could start, so this review has no reviewer reports.`
      : failures.length === 1
        ? `${first!.name} (${agentName(first!.agent)}) could not start, so this review is missing its findings. The other reviewers carried on.`
        : `${failures.length} of ${panelSize} reviewers could not start, so this review is missing their findings. The other reviewers carried on.`;
  return {
    headline,
    reasons: failures.map(
      (failure) =>
        `${failure.name} · ${agentName(failure.agent)}: ${failure.error?.trim() || "no reason was recorded"}`,
    ),
  };
}

export function reviewerProgressSummary(reviewers: MultiReviewWorkflow["reviewers"]): string {
  const completed = reviewers.filter((reviewer) => reviewer.status === "completed").length;
  const stopped = reviewers.filter((reviewer) => reviewer.status === "cancelled").length;
  const activePanelSize = reviewers.length - stopped;
  const completion =
    activePanelSize === 0 ? `${completed} complete` : `${completed}/${activePanelSize} complete`;
  return stopped === 0 ? completion : `${completion} · ${stopped} stopped`;
}

export function reviewerRuntimeSummary(
  reviewer: MultiReviewWorkflow["reviewers"][number],
  now = Date.now(),
): string | null {
  return runtimeSummary(reviewer, reviewer.status === "running", now);
}

const STEP_REQUEST_KIND: Record<MultiReviewStepKey, MultiReviewStepKind> = {
  package: "prepare",
  consolidation: "consolidate",
  fix: "address-findings",
};

/**
 * Preparation, consolidation and the Address Findings turn each report their own runtime.
 *
 * The backend records them per step because the three share one provider
 * session whose clock and token counter every dispatch resets. Workflows that
 * predate those records still have only the shared session, which can be read
 * for whichever step is using it now.
 */
export function multiReviewStepRuntimeParts(
  workflow: MultiReviewWorkflow,
  step: MultiReviewStepKey,
  running: boolean,
  now = Date.now(),
): RuntimeParts | null {
  if (workflow.stepRuntimes) {
    // A step this workflow has records for but no record of has not run yet,
    // and must not borrow the shared session's clock from the step that has.
    const runtime = workflow.stepRuntimes[STEP_REQUEST_KIND[step]];
    return runtime ? runtimeParts(runtime, running, now) : null;
  }
  if (addressFindingsSessionRuntimeStep(workflow) !== step) return null;
  const session =
    step === "fix"
      ? workflow.addressFindingsSession
      : (workflow.reviewSession ??
        (workflow.reviewModel || workflow.consolidationModel
          ? undefined
          : workflow.addressFindingsSession));
  if (!session) return null;
  const elapsed = addressFindingsSessionRuntimeSummary(session, now);
  if (!elapsed) return null;
  return session.status === "running"
    ? {
        elapsed,
        tokens: null,
        tokensPending: false,
        live: true,
        liveStartedAt: Date.parse(session.startedAt),
      }
    : { elapsed, tokens: null, tokensPending: false, live: false };
}

export function multiReviewStepRuntimeSummary(
  workflow: MultiReviewWorkflow,
  step: MultiReviewStepKey,
  running: boolean,
  now = Date.now(),
): string | null {
  const parts = multiReviewStepRuntimeParts(workflow, step, running, now);
  return parts ? formatRuntimeParts(parts) : null;
}

/** Column heading for the reviewer panel: finished over the reviewers still counted. */
export function reviewerColumnLabel(reviewers: MultiReviewWorkflow["reviewers"]): string {
  const completed = reviewers.filter((reviewer) => reviewer.status === "completed").length;
  const stopped = reviewers.filter((reviewer) => reviewer.status === "cancelled").length;
  const activePanelSize = reviewers.length - stopped;
  const progress = activePanelSize === 0 ? `${completed}` : `${completed}/${activePanelSize}`;
  return stopped === 0 ? `Review · ${progress}` : `Review · ${progress} · ${stopped} stopped`;
}

/**
 * A queued reviewer's place in the admission queue, as the scheduler numbered
 * it. Null for a backend that predates the queue fields, and outside a pass.
 */
export function reviewerQueuePlace(
  reviewer: MultiReviewWorkflow["reviewers"][number],
  reviewers: MultiReviewWorkflow["reviewers"],
): { position: number; of: number } | null {
  if (
    reviewer.status !== "pending" ||
    reviewer.admissionState !== "queued" ||
    reviewer.queuePosition === undefined
  ) {
    return null;
  }
  const queued = reviewers.filter(
    (entry) => entry.status === "pending" && entry.admissionState === "queued",
  ).length;
  return { position: reviewer.queuePosition, of: Math.max(queued, reviewer.queuePosition) };
}

/**
 * Where a pending reviewer's runtime would be: its place in the queue
 * ("queued · #3 of 7"), "starting" once its session is being set up, or a
 * bare "queued" when the backend did not say. Position only: there is no
 * measured duration to estimate a start time from.
 */
export function reviewerPendingLabel(
  reviewer: MultiReviewWorkflow["reviewers"][number],
  reviewers: MultiReviewWorkflow["reviewers"],
): string {
  if (reviewer.status === "pending" && reviewer.admissionState === "admitting") return "starting";
  const place = reviewerQueuePlace(reviewer, reviewers);
  return place ? `queued · #${place.position} of ${place.of}` : "queued";
}

/** The pill text for a reviewer, matching the step labels' register. */
export function reviewerStatusLabel(
  reviewer: MultiReviewWorkflow["reviewers"][number],
  reviewers: MultiReviewWorkflow["reviewers"] = [reviewer],
): string {
  switch (reviewer.status) {
    case "pending": {
      if (reviewer.admissionState === "admitting") return "Starting";
      const place = reviewerQueuePlace(reviewer, reviewers);
      return place ? `Queued · #${place.position} of ${place.of}` : "Queued";
    }
    case "running":
      return reviewer.stalledSince ? "Stalled" : "Reviewing";
    case "completed":
      return "Complete";
    case "failed":
      if (reviewerCouldNotStart(reviewer)) return "Could not start";
      // Its report said it could not review: a failure, never a clean review.
      return reviewerBlockedReason(reviewer) !== null ? "Could not review" : "Failed";
    default:
      return "Stopped";
  }
}

/**
 * What a reviewer has reported through `report_finding`, for its inspector.
 * Null once its report is accepted, which replaces them.
 */
export function reviewerProvisionalSummary(
  reviewer: MultiReviewWorkflow["reviewers"][number],
): string | null {
  const count = reviewer.provisionalFindings?.length ?? 0;
  if (count === 0) return null;
  const findings = `${count} ${count === 1 ? "finding" : "findings"}`;
  if (reviewer.status === "running") {
    return `${findings} reported so far, provisional until the report is accepted`;
  }
  if (reviewer.status === "failed") return `${findings} reported before it failed, unconfirmed`;
  if (reviewer.status === "cancelled") {
    return `${findings} reported before it was stopped, unconfirmed`;
  }
  return null;
}

export function findingCountLabel(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`} found`;
}

export function reviewerTranscriptLabel(
  reviewer: MultiReviewWorkflow["reviewers"][number],
  index: number,
): string {
  const action = `Open Reviewer ${index + 1} transcript`;
  if (!reviewer.report) return action;
  return `${action}, ${findingCountLabel(reviewer.report.issues.length, "issue")}, ${findingCountLabel(reviewer.report.testCoverageGaps.length, "coverage gap")}`;
}

export function modelDetail(
  model: MultiReviewWorkflow["addressFindingsModel"],
  withAgent: boolean,
): string {
  return [withAgent ? model.agent : null, model.model, model.reasoningEffort]
    .filter(Boolean)
    .join(" · ");
}

/** The second-row word for a step that is doing, or did, something notable. */
export function stepStatusWord(
  status: MultiReviewStepStatus,
  stalled: boolean,
): MultiReviewFlowNodeModel["statusWord"] {
  if (stalled && status.state === "running") return { text: "stalled", tone: "warning" };
  switch (status.state) {
    case "running":
      return { text: status.label.toLowerCase(), tone: "running" };
    case "paused":
      return { text: "paused", tone: "warning" };
    case "failed":
      return { text: "failed", tone: "destructive" };
    case "cancelling":
    case "cancelled":
      return { text: status.label.toLowerCase(), tone: "muted" };
    default:
      return undefined;
  }
}

export function reviewerStatusWord(
  reviewer: MultiReviewWorkflow["reviewers"][number],
): MultiReviewFlowNodeModel["statusWord"] {
  switch (reviewer.status) {
    case "running":
      if (reviewer.stalledSince) return { text: "stalled", tone: "warning" };
      if (reviewer.resultSubmission === "needs-attention") {
        return { text: "report needs attention", tone: "warning" };
      }
      if (reviewer.resultSubmission === "correcting") {
        return { text: "correcting report", tone: "running" };
      }
      if (reviewer.resultSubmission === "received") {
        return { text: "report received", tone: "running" };
      }
      return { text: "reviewing", tone: "running" };
    case "failed":
      if (reviewerCouldNotStart(reviewer)) return { text: "could not start", tone: "destructive" };
      return reviewerBlockedReason(reviewer) !== null
        ? { text: "could not review", tone: "destructive" }
        : { text: "failed", tone: "destructive" };
    case "cancelled":
      return { text: "stopped", tone: "muted" };
    default:
      return undefined;
  }
}

/** An id the backend numbered; an agent's own ids ("web-typecheck") name the command. */
const NUMBERED_COMMAND = /^(?:[a-z]+-)?\d+$/i;

/** A command by a name a reader knows: never "test-01". */
export function validationCommandName(result: { id: string; command: string }): string {
  return NUMBERED_COMMAND.test(result.id)
    ? result.command.replace(/^\s*(?:mise|bun|npm|pnpm|yarn) run (?:--?\S+ )*/, "").trim() ||
        result.command
    : result.id;
}

export function validationChips(
  run: MultiReviewWorkflow["validationRun"],
): MultiReviewFlowNodeModel["validation"] {
  if (!run?.results.length) return undefined;
  return run.results.map((result) => ({
    id: result.id,
    label: validationCommandName(result),
    status: passedWithoutTests(result) ? ("no-tests" as const) : result.status,
  }));
}

/**
 * The three steps share one provider session, so a step that has been reached
 * stays openable after it settles. Failure is the case that matters: it is the
 * only way to read why a preparation or consolidation turn stopped, and the tab
 * is the only surface offering it.
 */
export function stepOpenTitle(
  status: MultiReviewStepStatus,
  hasSession: boolean,
  sessionName: string,
  notStartedTitle: string,
): string {
  if (status.state === "not-started") return notStartedTitle;
  if (!hasSession) return `The ${sessionName} session has not opened yet`;
  if (status.state === "failed") return `Open the failed ${sessionName} session in a new tab`;
  return `Open the ${sessionName} session in a new tab`;
}
