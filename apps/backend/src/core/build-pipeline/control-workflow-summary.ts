import { multiReviewAddressFindingsIdentity } from "../review/index.js";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { pipelineWorkers } from "@orkestrator/protocol/pipeline-worker-mail";
import { isChangeTestState } from "@orkestrator/protocol/change-tests";
import {
  isMultiReviewTestStep,
  joinMultiReviewTesting,
  multiReviewTestStepText,
  type MultiReviewTesting,
} from "@orkestrator/protocol/multi-review";
import { isReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { summarizeTestResults } from "../test-selection/index.js";
import { buildPipelineCriteriaReport } from "./criteria-report.js";

/**
 * A build pipeline's workers, each with the mailbox address a coordinator
 * sends to and reads the transcript of. Derived from the snapshot itself, so
 * a command node summarizing a leaf's pipeline lists the same workers.
 */
function buildPipelineWorkers(workflow: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(workflow.sessions) || typeof workflow.environmentId !== "string") return [];
  try {
    return pipelineWorkers(workflow as unknown as BuildPipeline).map((worker) => ({
      address: worker.address,
      step: worker.step,
      round: worker.round,
      ...(worker.slot !== undefined ? { slot: worker.slot } : {}),
      label: worker.label,
      agent: worker.agent,
      ...(worker.model ? { model: worker.model } : {}),
      status: worker.status,
    }));
  } catch {
    return [];
  }
}

function buildPipelineCriteria(
  workflow: Record<string, unknown>,
  detail: boolean,
): Record<string, unknown> {
  if (!Array.isArray(workflow.sessions)) return {};
  const criteria = buildPipelineCriteriaReport(workflow);
  if (!criteria) return {};
  if (detail) return { criteria };
  const { criteria: _entries, criteriaTruncated: _truncated, ...tally } = criteria;
  return { criteria: tally };
}

/**
 * What the Test step recorded, for a build or a Multi Review that tests after
 * its fixes. The detail read names what failed or gave no result and what was
 * not covered.
 */
function changeTestResults(
  workflow: Record<string, unknown>,
  detail: boolean,
): Record<string, unknown> {
  const state = workflow.changeTests ?? reviewTesting(workflow)?.tests;
  if (
    !isChangeTestState(state) ||
    (state.items.length === 0 && !state.noTestsReason && !state.listGap)
  )
    return {};
  const results = summarizeTestResults(state);
  const tests = {
    // A list that is not finished says nothing about its result yet.
    state: state.status === "finished" ? results.outcome : state.status,
    size: results.size,
    ...(results.commit ? { commit: results.commit } : {}),
  };
  if (!detail) return { tests };
  return {
    tests: {
      ...tests,
      failed: results.failed,
      ...(results.stillFailing ? { stillFailing: results.stillFailing } : {}),
      alreadyBroken: results.alreadyBroken,
      notCausedByChange: results.notCausedByChange,
      ...(state.status === "finished" ? { didNotFinish: results.didNotFinish } : {}),
      ...(results.passedInPart ? { passedInPart: results.passedInPart } : {}),
      ...(results.gaps ? { gaps: results.gaps } : {}),
      ...(results.noTestsReason ? { noTestsReason: results.noTestsReason } : {}),
      ranMoreThanOnce: results.ranMoreThanOnce,
      whyThisSize: results.whyThisSize,
      notCovered: results.notCovered,
    },
  };
}

/** The Test step of a Multi Review that tests after its fixes. */
function reviewTesting(workflow: Record<string, unknown>): MultiReviewTesting | undefined {
  return isRecord(workflow.testing)
    ? (workflow.testing as unknown as MultiReviewTesting)
    : undefined;
}

/** Bounded control response; never include provider configuration or controller fences. */
export function workflowSummary(
  workflow: Record<string, unknown>,
  options: { criteriaDetail?: boolean } = {},
): Record<string, unknown> {
  return {
    id: workflow.id,
    projectId: workflow.projectId,
    environmentId: workflow.environmentId,
    taskId: workflow.taskId,
    phase: workflow.phase,
    error: workflow.error,
    presentationError: workflow.presentationError,
    addressPromptPending: workflow.addressPromptPending,
    addressFindingsTabId: workflow.addressFindingsTabId,
    // A cancelled build reads as `failed`; this says it was stopped on purpose.
    ...(typeof workflow.cancelledAt === "string" ? { cancelledAt: workflow.cancelledAt } : {}),
    ...("delivery" in workflow ? { delivery: workflow.delivery } : {}),
    // Build pipelines: one mailbox per worker; send_message with toTabId set
    // to `address` reaches that worker only.
    ...(Array.isArray(workflow.sessions) ? { workers: buildPipelineWorkers(workflow) } : {}),
    // Build pipelines keep the verdict, tally and judged commit in general
    // summaries. Only the explicit detail read includes criterion evidence.
    ...(workflow.verificationResult === "pass" || workflow.verificationResult === "fail"
      ? { verificationResult: workflow.verificationResult }
      : {}),
    ...buildPipelineCriteria(workflow, options.criteriaDetail === true),
    ...changeTestResults(workflow, options.criteriaDetail === true),
    ...("autoAddressFindings" in workflow || "autoPr" in workflow
      ? { automation: multiReviewAutomation(workflow) }
      : {}),
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
    revision: workflow.revision ?? workflow.backendRevision,
  };
}

const MAX_AUTOMATION_MESSAGE_CHARS = 400;

/**
 * A Multi Review's auto-address findings and auto-PR, the automatic PR launch's state, and
 * one sentence on what happens next, so a coordinator can tell whether it is
 * expected to act. Only Multi Review snapshots carry `autoAddressFindings`/`autoPr`.
 */
export function multiReviewAutomation(workflow: Record<string, unknown>): Record<string, unknown> {
  const autoAddressFindings = workflow.autoAddressFindings === true;
  const autoPr = workflow.autoPr === true;
  const launch = isRecord(workflow.autoPrLaunch) ? workflow.autoPrLaunch : undefined;
  const message =
    typeof launch?.message === "string"
      ? launch.message.slice(0, MAX_AUTOMATION_MESSAGE_CHARS)
      : undefined;
  const prLaunch = launch
    ? {
        state: launch.state,
        ...(typeof launch.tabId === "string" ? { tabId: launch.tabId } : {}),
        ...(typeof launch.attempts === "number" ? { attempts: launch.attempts } : {}),
        ...(message ? { message } : {}),
      }
    : undefined;
  return {
    autoAddressFindings,
    autoPr,
    ...(prLaunch ? { prLaunch } : {}),
    next: automationNext(workflow),
  };
}

function automationNext(workflow: Record<string, unknown>): string {
  const autoAddressFindings = workflow.autoAddressFindings === true;
  const autoPr = workflow.autoPr === true;
  const recordedLaunch = isRecord(workflow.autoPrLaunch) ? workflow.autoPrLaunch : undefined;
  const session = isRecord(workflow.addressFindingsSession)
    ? workflow.addressFindingsSession
    : undefined;
  const phase = workflow.phase;
  const testing = reviewTesting(workflow);
  const customAddressFindings =
    isRecord(workflow.addressFindingsLaunch) && workflow.addressFindingsLaunch.kind === "custom";
  const cleanReviewPr = recordedLaunch?.basis === "clean-review";
  const launch =
    cleanReviewPr &&
    (phase !== "ready" ||
      !isRecord(workflow.consolidatedReport) ||
      // With a Test step, findings the user accepted count as a clean report.
      (!testing && hasFindings(workflow.consolidatedReport)))
      ? undefined
      : recordedLaunch;
  const earlierPr =
    recordedLaunch?.state === "launched" &&
    (cleanReviewPr ||
      recordedLaunch.addressFindingsIdentity === undefined ||
      recordedLaunch.addressFindingsIdentity !== multiReviewAddressFindingsIdentity(session));
  const manualPr = "; review its result and start or update the PR manually";
  const thenPr = customAddressFindings
    ? manualPr
    : recordedLaunch?.state === "launched"
      ? "; the earlier PR does not confirm inclusion of this Address Findings run's changes, so review and update it manually"
      : autoPr
        ? `; a PR session starts once that Address Findings run completes${testing ? " and its tests pass" : ""}`
        : "";
  if (testing) {
    const step = testStepNext(workflow, testing, autoPr);
    if (step) return step;
  }
  // A new handoff or running Address Findings takes precedence over a retained PR launch.
  if (phase === "interactive" && workflow.addressPromptPending === true)
    return `The Address Findings handoff is being delivered${thenPr}.`;
  if (phase === "interactive" && session?.status === "running")
    return `Address Findings is running${thenPr}.`;
  if (phase === "failed" || phase === "cancelled") return "Nothing else runs automatically.";
  if (phase === "cancelling") return "Cancelling; nothing else runs automatically.";
  if (phase === "interactive" && customAddressFindings)
    return `The custom Address Findings ${session?.status === "failed" ? "failed" : session?.status === "idle" ? "turn ended" : "is starting"}${manualPr}.`;
  // On the graph engine (item 301) a system step opens the pull request.
  const graph = workflow.engine === "graph" && !testing;
  if (launch?.state === "pending")
    return graph
      ? `${cleanReviewPr ? "Consolidation found nothing to fix" : "Address Findings completed"}; the graph run is writing the description and opening the pull request.`
      : cleanReviewPr
        ? "Consolidation found nothing to fix; the PR session is starting."
        : "Address Findings completed; the PR session is starting.";
  if (phase === "interactive" && earlierPr)
    return "The Address Findings turn ended; the earlier PR does not confirm inclusion of this Address Findings run's changes. Review the result and update the PR manually.";
  if (launch?.state === "launched" && graph)
    return "The graph run's pull request step pushed the branch and opened the pull request. Nothing else runs automatically.";
  if (launch?.state === "launched")
    return `The PR session started${typeof launch.tabId === "string" ? ` in tab ${launch.tabId}` : ""}; it pushes the branch and opens the pull request. Nothing else runs automatically.`;
  if (launch?.state === "skipped" || launch?.state === "failed") {
    const reason =
      typeof launch.message === "string"
        ? `: ${launch.message.slice(0, MAX_AUTOMATION_MESSAGE_CHARS)}`
        : ".";
    return graph
      ? `The graph run did not open the pull request${reason}`
      : `No PR session ${launch.state === "failed" ? "could start" : "was started"}${reason}`;
  }
  if (phase === "completed") return "Nothing else runs automatically.";
  if (phase === "ready")
    return autoAddressFindings && !hasFindings(workflow.consolidatedReport)
      ? "Consolidation found nothing to fix, so no Address Findings or PR session starts."
      : `Waiting for address_multi_review to start Address Findings${thenPr}.`;
  if (phase === "interactive") {
    if (session?.status === "failed") return "Address Findings failed; no PR session starts.";
    if (session?.status === "idle")
      return autoPr
        ? "The Address Findings turn ended without proof it completed, so no PR session starts."
        : "The Address Findings turn ended. Nothing else runs automatically.";
    return `Address Findings is starting${thenPr}.`;
  }
  return autoAddressFindings
    ? `Address Findings starts automatically if consolidation reports findings${autoPr ? ", then a PR session once Address Findings completes; a clean report starts the PR session directly" : ""}.`
    : autoPr
      ? `Stops at ready if consolidation reports findings; address_multi_review starts Address Findings${thenPr}. A clean report starts the PR session directly.`
      : `Stops at ready; address_multi_review starts Address Findings${thenPr}.`;
}

/**
 * What happens next in a review that tests after its fixes, where that differs
 * from the other order; undefined while the shared sentences hold.
 */
function testStepNext(
  workflow: Record<string, unknown>,
  testing: MultiReviewTesting,
  autoPr: boolean,
): string | undefined {
  const { phase } = workflow;
  const session = isRecord(workflow.addressFindingsSession)
    ? workflow.addressFindingsSession
    : undefined;
  if (phase === "failed" || phase === "cancelled" || phase === "cancelling") return undefined;
  const run = workflow.validationRun;
  const text = multiReviewTestStepText({
    testing,
    ...(isReviewValidationRun(run) ? { validationRun: run } : {}),
  })?.slice(0, MAX_AUTOMATION_MESSAGE_CHARS);
  if (isMultiReviewTestStep({ testing })) {
    return `${text}${autoPr && !testing.autoPrProblem ? " A PR session starts once they pass." : ""}`;
  }
  const atRest =
    phase === "ready" ||
    (phase === "interactive" &&
      workflow.addressPromptPending !== true &&
      session?.status !== "running");
  if (!atRest) {
    if (phase === "interactive") return undefined;
    const fixes = workflow.autoAddressFindings
      ? "Address Findings starts automatically if consolidation reports findings"
      : "The review stops at ready if consolidation reports findings, for address_multi_review";
    return `${fixes}. The tests the change needs run after that, or straight after a clean report${autoPr ? "; a PR session starts once they pass" : ""}.`;
  }
  if (testing.outcome === "blocked") {
    return `${text} No PR session starts. address_multi_review or the review tab's Run tests continues it.`;
  }
  const launch = isRecord(workflow.autoPrLaunch) ? workflow.autoPrLaunch : undefined;
  if (testing.outcome === "passed" && !launch) return `${text} Nothing else runs automatically.`;
  if (!testing.outcome && phase === "ready" && !hasFindings(workflow.consolidatedReport)) {
    return "Consolidation found nothing to fix; the tests the change needs are starting.";
  }
  return undefined;
}

/** Auto-address findings starts only for a report with issues or coverage gaps. */
function hasFindings(report: unknown): boolean {
  if (!isRecord(report)) return false;
  return [report.issues, report.testCoverageGaps].some(
    (items) => Array.isArray(items) && items.length > 0,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizedWorkflow(value: unknown): Record<string, unknown> | null {
  const transported = isRecord(value) && isRecord(value.record) ? value.record : value;
  if (!isRecord(transported)) return null;
  if (!isRecord(transported.snapshot)) return transported;
  const snapshot = joinMultiReviewTesting(transported) as Record<string, unknown>;
  return {
    ...snapshot,
    id: snapshot.id ?? transported.id,
    projectId: snapshot.projectId ?? transported.projectId,
    environmentId: snapshot.environmentId ?? transported.environmentId,
    updatedAt: transported.updatedAt ?? snapshot.updatedAt,
    revision: transported.revision ?? snapshot.revision ?? snapshot.backendRevision,
  };
}
