import { multiReviewAddressFindingsIdentity } from "./address-findings-identity.js";
import { resolveEnvironmentActionDefault } from "../action-default-selection.js";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import {
  createPRPrompt,
  createResolveConflictsPrompt,
  type PRStagingPolicy,
} from "@orkestrator/protocol/pr-prompt";
import {
  pullRequestResultRule,
  recordedTestRuns,
  testResults,
} from "@orkestrator/protocol/test-results";
import { pullRequestTestResults } from "../build-pipeline/index.js";
import type { StorageService } from "../storage/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("pull-request");

/**
 * The command layer as these launches use it. They treat every reply as
 * untrusted and read it field by field (`readLaunchReceipt`), so the reply is
 * `unknown` rather than a caller-chosen type. The backend's generic
 * `CommandInvoker` is assignable to it, and a test fake needs no cast.
 */
export type LaunchCommandInvoker = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

/** The fields a `launch_native_agent_job` reply may carry, each checked before use. */
interface LaunchReceipt {
  tabId?: string;
  status?: unknown;
  error?: string;
  completionActionArmed?: unknown;
}

/**
 * Reads a `launch_native_agent_job` reply. A reply that is not an object (a
 * missing or `null` result) carries no acknowledgement, so the launch reads as
 * unacknowledged and is retried, instead of throwing a `TypeError`.
 */
function readLaunchReceipt(reply: unknown): LaunchReceipt {
  if (typeof reply !== "object" || reply === null) return {};
  return {
    ...("tabId" in reply && typeof reply.tabId === "string" ? { tabId: reply.tabId } : {}),
    ...("status" in reply ? { status: reply.status } : {}),
    ...("error" in reply && typeof reply.error === "string" ? { error: reply.error } : {}),
    ...("completionActionArmed" in reply
      ? { completionActionArmed: reply.completionActionArmed }
      : {}),
  };
}

/** Pane title of the PR tab, matching the action bar's Create PR launch. */
export const MULTI_REVIEW_AUTO_PR_TAB_TITLE = "PR";

export const MULTI_REVIEW_AUTO_PR_EXISTS_MESSAGE =
  "A pull request already exists for this environment, so no PR agent was launched.";

/** How the interactive Address Findings tab's handoff turn ended, as the native-agent layer records it. */
export type InteractiveAddressFindingsTurnOutcome =
  "completed" | "failed" | "interrupted" | "superseded" | "pending" | "unknown";

const INTERACTIVE_ADDRESS_FINDINGS_AUTO_PR_SKIPPED: Record<
  Exclude<InteractiveAddressFindingsTurnOutcome, "completed" | "pending">,
  string
> = {
  failed: "The Address Findings turn failed, so no PR agent was launched.",
  interrupted:
    "Address Findings was stopped before it finished, so no PR agent was launched. Use the PR button when the changes are ready.",
  superseded:
    "The Address Findings conversation continued after the automatic request, so no PR agent was launched. Use the PR button when the changes are ready.",
  unknown:
    "Whether Address Findings finished could not be confirmed, so no PR agent was launched. Use the PR button when the changes are ready.",
};

export const MULTI_REVIEW_AUTO_PR_MANUAL_ADDRESS_FINDINGS_MESSAGE =
  "Review the interactive Address Findings, then use the PR button to create a pull request.";

/**
 * Whether an interactive Address Findings can authorize an automatic PR at all: only the
 * standard handoff in its own interactive session. A custom instruction asks
 * for something narrower than "address the report", so its result is the
 * user's to judge.
 */
export function interactiveAddressFindingsCanQueueAutoPr(workflow: MultiReviewWorkflow): boolean {
  const session = workflow.addressFindingsSession;
  return (
    workflow.autoPr === true &&
    workflow.addressFindingsLaunch?.kind !== "custom" &&
    session !== undefined &&
    session.requestIds.length > 0 &&
    session.sessionKey.startsWith(`multi-review:${workflow.id}:interactive`)
  );
}

/** Why a settled interactive Address Findings launched no PR, for an outcome that is not proof of completion. */
export function interactiveAddressFindingsAutoPrSkipMessage(
  outcome: Exclude<InteractiveAddressFindingsTurnOutcome, "completed" | "pending">,
): string {
  return INTERACTIVE_ADDRESS_FINDINGS_AUTO_PR_SKIPPED[outcome];
}

/**
 * Records the auto-PR intent in the same save as the proof that Address Findings
 * completed: a complete structured result, or an interactive handoff turn
 * that finished on its own as the conversation's last turn.
 *
 * A launch that already reached the agent is never repeated. A skipped or
 * failed one may be retried by a later successful Address Findings, because the condition
 * that stopped it (an existing PR, a full tab strip) can have changed.
 */
export function queueAutoPr(workflow: MultiReviewWorkflow): void {
  if (workflow.autoPr !== true) return;
  const state = workflow.autoPrLaunch?.state;
  if (state === "pending" || state === "launched") return;
  workflow.autoPrLaunch = {
    state: "pending",
    requestId: `multi-review-pr:${workflow.id}`,
    addressFindingsIdentity: multiReviewAddressFindingsIdentity(workflow.addressFindingsSession),
  };
}

/** Whether a consolidated report gives Address Findings nothing to address. */
export function consolidatedReportIsClean(
  workflow: Pick<MultiReviewWorkflow, "consolidatedReport">,
): boolean {
  const report = workflow.consolidatedReport;
  return report !== undefined && report.issues.length === 0 && report.testCoverageGaps.length === 0;
}

/**
 * Whether consolidation hands its report to Address Findings: auto-address findings is on and the
 * report has issues or gaps, or recorded validation still needs triage.
 */
export function multiReviewAutoAddressFindingsDue(
  workflow: Pick<MultiReviewWorkflow, "autoAddressFindings" | "consolidatedReport">,
  validationNeedsAttention = false,
): boolean {
  return (
    workflow.autoAddressFindings === true &&
    workflow.consolidatedReport !== undefined &&
    (!consolidatedReportIsClean(workflow) || validationNeedsAttention)
  );
}

/** Whether a structured Fix result proves completion: it may queue the pull request. */
export function addressFindingsResultCompletes(result: { complete: boolean }): boolean {
  return result.complete === true;
}

/**
 * Records the auto-PR intent of a review that tests after its fixes, in the
 * same save as its passed Test step. Findings the user accepted count as a
 * clean report: they ran the tests instead of addressing them.
 */
export function queueTestedAutoPr(workflow: MultiReviewWorkflow): void {
  const testing = workflow.testing;
  if (workflow.autoPr !== true || testing?.outcome !== "passed") return;
  if (testing.autoPrProblem) {
    skipAutoPr(workflow, testing.autoPrProblem);
    return;
  }
  if (workflow.phase !== "ready") {
    queueAutoPr(workflow);
    return;
  }
  if (!testing.accepted && !consolidatedReportIsClean(workflow)) return;
  const state = workflow.autoPrLaunch?.state;
  if (state === "pending" || state === "launched") return;
  workflow.autoPrLaunch = {
    basis: "clean-review",
    state: "pending",
    requestId: `multi-review-pr:${workflow.id}`,
  };
}

/**
 * Records the auto-PR intent in the same save as a consolidated report with
 * nothing to fix. No Address Findings runs, so the reviewed branch goes straight to the PR,
 * whether the review was started by the button, a coordinator, or any other
 * caller that turned auto-PR on. A review that tests after its fixes waits for
 * its Test step instead ({@link queueTestedAutoPr}).
 */
export function queueCleanReviewAutoPr(
  workflow: MultiReviewWorkflow,
  validationNeedsAttention = false,
): void {
  if (
    workflow.autoPr !== true ||
    workflow.testing ||
    validationNeedsAttention ||
    !consolidatedReportIsClean(workflow)
  )
    return;
  const state = workflow.autoPrLaunch?.state;
  if (state === "pending" || state === "launched") return;
  workflow.autoPrLaunch = {
    basis: "clean-review",
    state: "pending",
    requestId: `multi-review-pr:${workflow.id}`,
  };
}

/** Records why a settled Address Findings launched no PR, unless a launch is already queued or delivered. */
export function skipAutoPr(workflow: MultiReviewWorkflow, message: string): void {
  if (workflow.autoPr !== true) return;
  const state = workflow.autoPrLaunch?.state;
  if (state === "pending" || state === "launched") return;
  workflow.autoPrLaunch = {
    state: "skipped",
    addressFindingsIdentity: multiReviewAddressFindingsIdentity(workflow.addressFindingsSession),
    requestId: `multi-review-pr:${workflow.id}`,
    message,
  };
}

/**
 * A new Address Findings turn supersedes an undelivered PR launch. A later complete
 * structured result may queue it again, so the PR never races a running fix.
 */
export function supersedePendingAutoPr(workflow: MultiReviewWorkflow): void {
  if (workflow.autoPrLaunch?.state === "pending") delete workflow.autoPrLaunch;
}

/** Pane title of the Resolve tab, matching the action bar's Resolve Conflicts launch. */
export const RESOLVE_CONFLICTS_TAB_TITLE = "Resolve";

export type ResolveConflictsLaunchOutcome =
  | { kind: "launched"; tabId: string; refreshArmed: boolean }
  | { kind: "rejected"; message: string }
  | { kind: "retry"; message: string };

/**
 * The backend twin of the action bar's Resolve Conflicts click: the same
 * prompt, `Resolve` tab title and `resolve` action default, launched through
 * the durable native-agent job with the button's completion action, so the
 * PR monitor rechecks the pull request when the agent finishes. The request
 * id is stable, so a retry after a lost acknowledgement joins the same job,
 * and the prompt goes to the environment's open Resolve tab when it has one.
 */
export async function launchResolveConflictsAgent(
  invoke: LaunchCommandInvoker,
  storage: Pick<StorageService, "getEnvironment" | "loadConfig">,
  input: { environmentId: string; targetBranch: string; requestId: string },
): Promise<ResolveConflictsLaunchOutcome> {
  const environment = await storage.getEnvironment(input.environmentId);
  if (!environment) return { kind: "rejected", message: "Environment no longer exists" };
  const action = await resolveEnvironmentActionDefault(storage, environment, "resolve");
  let result: LaunchReceipt;
  try {
    const reply = await invoke("launch_native_agent_job", {
      requestId: input.requestId,
      environmentId: input.environmentId,
      agent: action.agent,
      prompt: createResolveConflictsPrompt(input.targetBranch),
      title: RESOLVE_CONFLICTS_TAB_TITLE,
      conversationMode: "build",
      completionAction: "refresh-pr-after-agent-completion",
      // One Resolve tab per environment, as the button and auto-merge keep:
      // a later conflict goes to the open Resolve tab (or the pipeline's
      // Resolve session, reopened as one) instead of adding another.
      tabReuse: "any-agent",
      // A coordinator's launch never takes the user's focus.
      activateTab: false,
      ...(action.model ? { modelId: action.model } : {}),
      ...(action.reasoningEffort ? { reasoningId: action.reasoningEffort } : {}),
      ...(typeof action.fastMode === "boolean" ? { fastMode: action.fastMode } : {}),
    });
    result = readLaunchReceipt(reply);
  } catch (error) {
    return { kind: "retry", message: error instanceof Error ? error.message : String(error) };
  }
  const { tabId, error } = result;
  if (result.status === "rejected")
    return { kind: "rejected", message: error || "The agent rejected the conflict resolution" };
  if (result.status !== "accepted" || !tabId)
    return {
      kind: "retry",
      message: error || "The conflict-resolution agent did not acknowledge the launch",
    };
  return { kind: "launched", tabId, refreshArmed: result.completionActionArmed !== false };
}

export type AutoPrLaunchOutcome =
  | { kind: "pending" }
  | { kind: "launched"; tabId: string }
  | { kind: "skipped"; message: string }
  | { kind: "rejected"; message: string }
  | { kind: "retry"; message: string };

/**
 * What the automatic PR may add beyond the reviewed commits. Unlike a Create
 * PR click, nobody asked for the tree's local edits: a clean review publishes
 * only the reviewed commits, and after Address Findings an uncommitted change
 * needs evidence that it belongs to that work. A review that tested its result
 * publishes only the commit its tests passed on. All name the review package, whose
 * `uncommittedFiles` record what preparation left out of review.
 */
export function multiReviewAutoPrStagingPolicy(
  workflow: Pick<MultiReviewWorkflow, "autoPrLaunch" | "reviewPackage" | "testing">,
): PRStagingPolicy {
  const reviewPackagePath = workflow.reviewPackage?.filePath;
  const exclusions = reviewPackagePath ? { reviewPackagePath } : {};
  if (workflow.testing) {
    const testedCommit = workflow.testing.tests?.headRef;
    // A passed step always names its commit; without one nothing may be published.
    if (!testedCommit) throw new Error("The Test step recorded no commit to publish");
    return { kind: "tested-commits", testedCommit, ...exclusions };
  }
  const kind =
    workflow.autoPrLaunch?.basis === "clean-review" ? "reviewed-commits" : "address-findings";
  return { kind, ...exclusions };
}

/**
 * Starts the ordinary PR agent for a workflow whose Address Findings completed, or whose
 * consolidated report found nothing to fix.
 */
export async function launchMultiReviewAutoPr(
  invoke: LaunchCommandInvoker,
  storage: Pick<StorageService, "getEnvironment" | "loadConfig">,
  workflow: MultiReviewWorkflow,
  requestId: string,
  beforeLaunch?: () => Promise<AutoPrLaunchOutcome | undefined>,
): Promise<AutoPrLaunchOutcome> {
  return launchPrAgent(
    invoke,
    storage,
    {
      environmentId: workflow.environmentId,
      // The review compared against this branch, so the PR targets it too.
      targetBranch: workflow.targetBranch,
      requestId,
      missingEnvironmentMessage: "Review environment no longer exists",
      stagingPolicy: multiReviewAutoPrStagingPolicy(workflow),
      ...(workflow.testing?.tests
        ? {
            testResults: `${pullRequestTestResults(workflow.testing.tests, "Multi Review")}\n\n${pullRequestResultRule(
              workflow.testing.tests,
              testResults(
                workflow.testing.tests,
                recordedTestRuns(workflow.testing.history, workflow.validationRun),
              ),
            )}`,
          }
        : {}),
    },
    beforeLaunch,
  );
}

/**
 * Starts the ordinary PR agent in an environment: the one way Orkestrator
 * raises a pull request outside a build pipeline.
 *
 * This is the backend twin of the action bar's Create PR click: the same
 * prompt, the same `PR` tab title, and the same `pr` action default, launched
 * through the durable native-agent job so the tab appears in every client.
 * The request id is stable, so a retry after a lost acknowledgement joins the
 * original job instead of creating a second PR agent.
 */
export async function launchPrAgent(
  invoke: LaunchCommandInvoker,
  storage: Pick<StorageService, "getEnvironment" | "loadConfig">,
  input: {
    environmentId: string;
    targetBranch: string;
    requestId: string;
    missingEnvironmentMessage?: string;
    /** Absent for a Create PR request, which stages as the button does. */
    stagingPolicy?: PRStagingPolicy;
    /** What the launching workflow's own Test step recorded, for the description. */
    testResults?: string;
  },
  beforeLaunch?: () => Promise<AutoPrLaunchOutcome | undefined>,
): Promise<AutoPrLaunchOutcome> {
  const { environmentId, targetBranch, requestId } = input;
  const environment = await storage.getEnvironment(environmentId);
  if (!environment)
    return {
      kind: "rejected",
      message: input.missingEnvironmentMessage ?? "Environment no longer exists",
    };
  if (environment.prUrl) return { kind: "skipped", message: MULTI_REVIEW_AUTO_PR_EXISTS_MESSAGE };

  const action = await resolveEnvironmentActionDefault(storage, environment, "pr");

  // Settings reads can await; authorize at the final publication boundary.
  const admission = await beforeLaunch?.();
  if (admission) return admission;

  let result: LaunchReceipt;
  try {
    const reply = await invoke("launch_native_agent_job", {
      requestId,
      environmentId,
      agent: action.agent,
      prompt: [createPRPrompt(targetBranch, input.stagingPolicy), input.testResults]
        .filter(Boolean)
        .join("\n\n"),
      title: MULTI_REVIEW_AUTO_PR_TAB_TITLE,
      conversationMode: "build",
      // Automatic follow-ups never take focus; only a foreground click does.
      activateTab: false,
      ...(action.model ? { modelId: action.model } : {}),
      ...(action.reasoningEffort ? { reasoningId: action.reasoningEffort } : {}),
      ...(typeof action.fastMode === "boolean" ? { fastMode: action.fastMode } : {}),
    });
    result = readLaunchReceipt(reply);
  } catch (error) {
    return { kind: "retry", message: error instanceof Error ? error.message : String(error) };
  }
  const { tabId, error } = result;
  if (result.status === "rejected") {
    return { kind: "rejected", message: error || "The agent rejected the pull request request" };
  }
  if (result.status !== "accepted" || !tabId) {
    return {
      kind: "retry",
      message: error || "The pull request agent did not acknowledge the launch",
    };
  }
  // Poll faster until the PR appears, as the Create PR button does. Monitoring
  // is advisory: the agent-idle probe still discovers the PR if this fails.
  await invoke("pr_monitor_watch", {
    environmentId,
    mode: "create-pending",
  }).catch((reason: unknown) => {
    log.warn("monitor.start-failed", { environmentId, error: formatLogError(reason) });
  });
  return { kind: "launched", tabId };
}
