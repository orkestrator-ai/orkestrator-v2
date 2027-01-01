/**
 * The settled status of a build pipeline snapshot, for a coordinator's
 * status wake (`status-wakes.ts`). A completed or failed build
 * names how its newest Verify judged each acceptance criterion and on which
 * commit (`build-pipeline/criteria-report.ts`), so the coordinator can tell
 * the user what was proved without reading the ticket.
 *
 * A cancelled build is reported as cancelled, never as failed: a cancel is
 * someone's decision to stop the work, and a coordinator that read it as a
 * failure restarted it (to-do 7545 (retired) task 4, #2057).
 */
import {
  BUILD_CANCELLED_ERROR,
  isCancelledBuildPipeline,
  pipelineDeliverySummary,
  type BuildPipeline,
  type ResumableBuildPhase,
} from "@orkestrator/protocol/build-pipeline";
import {
  pipelineBuildStop,
  pipelineBuildStopSummary,
} from "@orkestrator/protocol/build-pipeline-build-outcome";
import { pipelineAccountWait } from "@orkestrator/protocol/pipeline-provider-recovery";
import { isChangeTestState } from "@orkestrator/protocol/change-tests";
import { buildTestResults, testResultsLine } from "@orkestrator/protocol/test-results";
import { isDeliveryPolicy } from "@orkestrator/protocol/ticket-sections";
import {
  buildPipelineCriteriaReport,
  criteriaNoticeLines,
  sessionPhaseForBuildPhase,
} from "../build-pipeline/index.js";
import { providerAccountLabel } from "../provider-stop.js";
import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import { boundedLine, PLAN_WAITING_HINT } from "./waiting-status.js";
import { hash, MAX_DETAILS, record, stalledSession, text, unreadStop } from "./status-support.js";
import { unrepairedCheckLine } from "@orkestrator/protocol/test-gaps";
import { testGapNotice } from "./review-test-status.js";
import type { CoordinatorStatus } from "./status-wakes.js";

const BUILD_STAGE_LABELS: Record<string, string> = {
  reviewing: "build",
  "addressing-findings": "review",
  verifying: "address",
  reworking: "verification",
  // Successful verification starts PR creation; a fix loops back through review.
  "creating-pr": "verification",
  "resolving-conflicts": "pull request",
};

/** Phases a build that tests after its fixes calls by another name. */
const LATER_TEST_PHASE_NAMES: Record<string, string> = {
  "preparing-package": "testing",
  "addressing-findings": "fixing",
  reworking: "fixing",
};

/** The stage a build that tests after its fixes finished before `phase`. */
function finishedStageBeforeTests(
  snapshot: Record<string, unknown>,
  phase: string | undefined,
  iteration: number,
): string | undefined {
  if (phase === "verifying") return "test";
  if (phase === "reworking") {
    return snapshot.verificationResult === "fail" ? "verification" : "test";
  }
  if (phase === "preparing-package") {
    const fixed =
      iteration > 0 ||
      (Array.isArray(snapshot.sessions) &&
        snapshot.sessions.some(
          (session) => record(session) && session.phase === "address-findings",
        ));
    return fixed ? "fix" : "review";
  }
  return phase ? BUILD_STAGE_LABELS[phase] : undefined;
}

/**
 * What a cancelled build's notice tells its coordinator. Coordinators and
 * users both cancel through `cancel_build_pipeline`, and the pipeline does not
 * record which one did, so the coordinator is told how to tell: a cancel it did
 * not make itself is the user's.
 */
export const BUILD_CANCELLED_NOTICE =
  "It was stopped on purpose, not by an error. If you did not cancel it yourself, the user did: that is their decision to stop this work. Do not restart, resume or rebuild it, and do not start another build for this ticket, unless the user asks you to.";

/** The settled status of a build pipeline snapshot, or null while it is just making progress. */
export function buildPipelineStatus(
  snapshot: unknown,
  pipelineId: string,
): CoordinatorStatus | null {
  if (!record(snapshot)) return null;
  const phase = text(snapshot.phase);
  const read = `get_build_pipeline { "pipelineId": "${pipelineId}" }`;
  const task = text(snapshot.taskTitle)
    ? [`Task: ${boundedLine(snapshot.taskTitle as string)}`]
    : [];
  const iteration =
    typeof snapshot.iteration === "number" ? Math.max(0, Math.trunc(snapshot.iteration)) : 0;
  const errorLine = text(snapshot.error) ? [`Error: ${boundedLine(snapshot.error as string)}`] : [];
  const verification =
    snapshot.verificationResult === "pass" || snapshot.verificationResult === "fail"
      ? [`Last verification: ${snapshot.verificationResult}.`]
      : [];
  if (phase === "complete") {
    const delivery =
      record(snapshot.delivery) && isDeliveryPolicy(snapshot.delivery.policy)
        ? [
            pipelineDeliverySummary({
              policy: snapshot.delivery.policy,
              ...(typeof snapshot.delivery.uncommittedPaths === "number"
                ? { uncommittedPaths: snapshot.delivery.uncommittedPaths }
                : {}),
            }),
          ].filter((line): line is string => Boolean(line))
        : [];
    // Build reported there was nothing to review: no verification ran and
    // nothing was delivered, which the coordinator should not read as lost work.
    const buildStop = Array.isArray(snapshot.sessions)
      ? pipelineBuildStop(snapshot as unknown as BuildPipeline)
      : undefined;
    if (buildStop) delivery.push(boundedLine(pipelineBuildStopSummary(buildStop)));
    // What the Test step ran, for a build that tests after its fixes.
    const tests = isChangeTestState(snapshot.changeTests)
      ? [
          boundedLine(
            `Tests: ${testResultsLine(snapshot.changeTests, buildTestResults(snapshot as unknown as BuildPipeline)!)}`,
          ),
          ...testGapNotice(snapshot.changeTests),
        ]
      : [];
    const unrepaired = isChangeTestState(snapshot.changeTests)
      ? unrepairedCheckLine(snapshot.changeTests, 400)
      : undefined;
    if (unrepaired) tests.unshift(boundedLine(unrepaired));
    const used = task.length + verification.length + tests.length + delivery.length;
    const criteria = criteriaNoticeLines(buildPipelineCriteriaReport(snapshot), MAX_DETAILS - used);
    return {
      key: "complete",
      state: "completed",
      tone: unrepaired ? "attention" : "success",
      terminal: true,
      headline: unrepaired ? "completed, but its change still fails a check" : "completed",
      details: [...task, ...verification, ...tests, ...criteria, ...delivery],
      tools: [read],
      mode: "off",
    };
  }
  if (
    phase === "failed" &&
    isCancelledBuildPipeline(
      snapshot as Pick<BuildPipeline, "phase" | "error" | "failureContext" | "cancelledAt">,
    )
  ) {
    const error = text(snapshot.error);
    // Only an unconfirmed stop says more than "Build cancelled".
    const unconfirmed =
      error && error !== BUILD_CANCELLED_ERROR ? [`Error: ${boundedLine(error)}`] : [];
    return {
      // A build restarted from the UI and cancelled again is a new cancel.
      key: `cancelled:${hash(text(snapshot.cancelledAt) ?? "")}`,
      state: "cancelled",
      tone: "info",
      terminal: true,
      headline: "was cancelled",
      details: [...task, ...unconfirmed, BUILD_CANCELLED_NOTICE],
      tools: [read],
      mode: "off",
    };
  }
  const accountWait = pipelineAccountWait(snapshot);
  if (accountWait) {
    // It goes on by itself, so its later results are still followed.
    return {
      key: `account-wait:${hash(accountWait.since)}`,
      state: "waiting",
      tone: "attention",
      terminal: false,
      headline: `stopped: the ${providerAccountLabel(accountWait.agent)} account is signed out`,
      details: [
        ...task,
        ...errorLine,
        "Do not restart it: the step goes on by itself, with its work kept, once the machine moves to another account or the user signs in.",
      ],
      tools: [read],
      mode: "off",
    };
  }
  if (phase === "failed") {
    // A step failure (not a cancel, not setup) can be carried on from that step.
    const failure = record(snapshot.failureContext)
      ? text(snapshot.failureContext.phase)
      : undefined;
    const restartable =
      !snapshot.cancelledAt &&
      !(text(snapshot.error)?.startsWith("Build cancelled") ?? false) &&
      failure !== undefined &&
      sessionPhaseForBuildPhase(failure as ResumableBuildPhase) !== null;
    return {
      key: "failed",
      state: "failed",
      tone: "failure",
      terminal: true,
      headline: "failed",
      details: [
        ...task,
        ...errorLine,
        ...criteriaNoticeLines(
          buildPipelineCriteriaReport(snapshot),
          MAX_DETAILS - task.length - errorLine.length,
        ),
      ],
      tools: restartable
        ? [read, `restart_build_pipeline_step { "pipelineId": "${pipelineId}", "requestId": "…" }`]
        : [read],
      mode: "off",
    };
  }
  // A pause the user (or the coordinator) asked for is not news to them; a
  // pause the supervisor took on an error needs a decision.
  if (phase === "paused" && snapshot.pauseCause === "supervisor") {
    const cause = [text(snapshot.error) ?? "", unreadStop(snapshot)].filter(Boolean).join("\n");
    return {
      key: `paused:${text(snapshot.pausedFromPhase) ?? ""}:${iteration}:${hash(cause)}`,
      state: "paused",
      tone: "attention",
      terminal: false,
      headline: "paused and needs a decision",
      details: [...task, ...errorLine],
      tools: [read, `resume_build_pipeline { "pipelineId": "${pipelineId}" }`],
      mode: "settled",
    };
  }
  const plan = record(snapshot.planWaiting) ? snapshot.planWaiting : undefined;
  if (plan && text(plan.sessionKey) && phase !== "paused") {
    const step = pipelineWorkerTabId(text(plan.sessionKey)!);
    const environmentId = text(snapshot.environmentId) ?? "";
    return {
      key: `plan:${hash(`${text(plan.sessionKey)}:${text(plan.interactionId) ?? ""}`)}`,
      state: "waiting",
      tone: "attention",
      terminal: false,
      headline: "has a plan waiting to be accepted",
      details: [
        ...task,
        `Its ${phase ?? "current"} step has waited since ${text(plan.since) ?? "a while"}. ${PLAN_WAITING_HINT} Unanswered after an hour, the plan is refused and the step fails.`,
      ],
      tools: [read, `get_tab_state { "environmentId": "${environmentId}", "tabId": "${step}" }`],
      mode: "settled",
    };
  }
  const fanout = record(snapshot.reviewFanout) ? snapshot.reviewFanout : undefined;
  const fanoutStall =
    phase === "reviewing" && fanout
      ? stalledSession([
          ...(Array.isArray(fanout.reviewers)
            ? fanout.reviewers.map(
                (reviewer, index) => [`reviewer ${index + 1}`, reviewer] as [string, unknown],
              )
            : []),
          ["consolidation", fanout.consolidation],
        ])
      : null;
  if (fanoutStall)
    return {
      key: `stalled:${hash(`${fanoutStall.key}:${fanoutStall.since}`)}`,
      state: "stalled",
      tone: "attention",
      terminal: false,
      headline: `stalled (${fanoutStall.label})`,
      details: [
        ...task,
        `No activity from the ${fanoutStall.label} session since ${fanoutStall.since}.`,
      ],
      tools: [read],
      mode: "settled",
    };
  const stall = record(snapshot.stallWarning) ? snapshot.stallWarning : undefined;
  if (stall && phase !== "paused") {
    return {
      key: `stalled:${hash(`${text(stall.sessionId) ?? ""}:${text(stall.detectedAt) ?? ""}`)}`,
      state: "stalled",
      tone: "attention",
      terminal: false,
      headline: "stage looks stalled",
      details: [
        ...task,
        `No transcript activity in the ${phase ?? "current"} stage since ${text(stall.detectedAt) ?? "a while"}.`,
      ],
      tools: [read],
      mode: "settled",
    };
  }
  const testsLater = snapshot.testOrder === "after-fixes";
  // Package preparation follows the round's implementation step.
  const finishedStage = testsLater
    ? finishedStageBeforeTests(snapshot, phase, iteration)
    : phase === "preparing-package"
      ? iteration > 0
        ? "rework"
        : "build"
      : phase
        ? BUILD_STAGE_LABELS[phase]
        : undefined;
  if (finishedStage) {
    return {
      key: `stage:${phase}:${iteration}`,
      state: "stage-completed",
      tone: "info",
      terminal: false,
      headline: `finished its ${finishedStage} stage; now ${(testsLater && phase && LATER_TEST_PHASE_NAMES[phase]) || phase}`,
      details: [...task, ...verification],
      tools: [read],
      mode: "stages",
    };
  }
  return null;
}
