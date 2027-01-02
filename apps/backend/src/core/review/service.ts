import { loginScopedModelCatalog, resolveLaunchEffort } from "../codex-launch-effort.js";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import {
  addressFindingsPreExistingFailurePolicy,
  type AddressFindingsPreExistingFailurePolicy,
} from "@orkestrator/protocol/address-findings-pre-existing";
import type { FailureReason } from "@orkestrator/protocol/failure-reasons";
import { reviewWorkflowFailureReason } from "../workflow-failure-reason.js";
import { MultiReviewWorkerMail } from "./worker-mail.js";
import {
  addressFindingsReportPrompt,
  type AgentModelCatalogReader,
  connectionDefaultsFor,
  createAgentModelCatalogReader,
  multiReviewAddressFindingsValidationInstruction,
  MULTI_REVIEW_STRUCTURED_VALIDATION_REPORTING,
  type PipelineWorkerMailbox,
  resolveFastMode,
  FIX_REPORT_REPAIR_PRESERVE_INSTRUCTION,
  structuredReportRepairPrompt,
  observeUnattendedSession,
  workerMailTurnFor,
} from "../build-pipeline/index.js";
import {
  multiReviewWorkers,
  pipelineWorkerTabId,
} from "@orkestrator/protocol/pipeline-worker-mail";
import {
  assertNoOtherWorkflowWriting,
  inspectCodeRewind,
  resetWorktreeToCommit,
  withWorkspaceCodeRewindReservation,
  type EnvironmentGit,
} from "../workspace-code-rewind.js";
import {
  multiReviewRewindBackupRef,
  multiReviewRewindStateBlocker,
  multiReviewRewindTarget,
} from "./code-rewind.js";
import { probeReviewWorktree } from "./worktree-probe.js";
import { multiReviewDeleteRefusal, multiReviewStartRefusal } from "./refusals.js";
import { EnvironmentMutationFence } from "../environments/index.js";
import {
  isPipelineQualifiedAgent,
  MAX_CODE_REWIND_PREVIEW_PATHS,
  type BuildPipelineCodeRewindPreview,
} from "@orkestrator/protocol/build-pipeline";
import type {
  MultiReviewRewindStep,
  MultiReviewSkippableStep,
} from "@orkestrator/protocol/multi-review";
import { recoveredDispatchAcceptance } from "../provider-dispatch-recovery.js";
import {
  newReviewValidationRun,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import {
  parseReviewValidationPlan,
  ReviewValidationPlanError,
} from "@orkestrator/protocol/review-validation-plan";
import {
  reviewValidationDiscoveryPrompt,
  REVIEW_VALIDATION_PLAN_SCHEMA,
} from "./validation-prompts.js";
import { validationPreparation } from "./validation-service.js";
import {
  askValidationRun,
  forgetUnread,
  unreadPauseMessage,
  ValidationUnreadError,
} from "./validation-status.js";
import {
  workflowProvider,
  resetWorkflowProviders,
  retainProvider,
  retireProvider,
} from "../provider-retirement.js";
import { pendingUsageLimitStop } from "../usage-limit-pending.js";
import { createHash, randomUUID } from "node:crypto";
import {
  MULTI_REVIEW_REPLACED_ADDRESS_FINDINGS_SESSION_NOTICE,
  MULTI_REVIEW_WORKFLOW_VERSION,
  MULTI_REVIEW_UNSTICK_PROMPT,
  canRunMultiReviewTests,
  isMultiReviewTerminalPhase,
  isMultiReviewTestStep,
  multiReviewFailedAfterReport,
  multiReviewPausedByUser,
  multiReviewStoppedUnread,
  isMultiReviewWorkflow,
  isStartMultiReviewInput,
  multiReviewTestsRunAfterFixes,
  type MultiReviewAddressFindingsSession,
  type MultiReviewPausablePhase,
  type MultiReviewPhase,
  type MultiReviewModelSelection,
  type MultiReviewReviewerHistoryPage,
  type MultiReviewReviewerTranscript,
  type MultiReviewStepKind,
  type MultiReviewStepTranscript,
  type MultiReviewEngine,
  type MultiReviewWorkflow,
  type MultiReviewWorktreeSnapshot,
  type StartMultiReviewCustomAddressFindingsInput,
  type StartMultiReviewInput,
} from "@orkestrator/protocol/multi-review";
import {
  INTERACTIVE_AGENT_INTERACTION_POLICY,
  UNATTENDED_AGENT_INTERACTION_POLICY,
} from "@orkestrator/protocol/agent-interactions";
import { REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS } from "@orkestrator/protocol/review-fanout";
import { multiReviewDuplicateReviewerCount } from "@orkestrator/protocol/multi-review-launch";
import {
  resolvePipelineTestOrder,
  type PipelineTestOrder,
} from "@orkestrator/protocol/pipeline-test-order";
import { handOverTests } from "@orkestrator/protocol/change-tests";
import {
  disownKeptEntryNotes,
  FixReportBlockedError,
  keepDroppedEntries,
  KEPT_ENTRY_NOTE_PREFIX,
} from "@orkestrator/protocol/fix-report-entries";
import {
  IMPLEMENTATION_HANDOVER_JSON_SCHEMA,
  parseImplementationHandover,
} from "@orkestrator/protocol/implementation-handover";
import { reviewLensField } from "@orkestrator/protocol/review-lens";
import {
  resolveReviewTestCoverageMode,
  type ReviewTestCoverageMode,
} from "@orkestrator/protocol/review-test-coverage";
import type { AgentModel, NativeAgentToolDetails } from "@orkestrator/protocol/native-agent";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import {
  ReviewContractValidationError,
  STRUCTURED_REVIEW_REPORT_JSON_SCHEMA,
  structuredReviewBlockedFailure,
  type ReviewContractValidationIssue,
} from "@orkestrator/protocol/structured-review";
import type { JsonSchema, StructuredOutputProvider } from "@orkestrator/protocol/structured-output";
import {
  workflowResultInstruction,
  workflowResultToolName,
  type WorkflowResultKind,
} from "@orkestrator/protocol/workflow-results";
import {
  type ArtifactLedgerSource,
  type ArtifactTurnDispatch,
  DEFAULT_WORKFLOW_DISCOVERY_MS,
  ElapsedPollGate,
  type KeyedWorkflowOwner,
  type KeyedWorkflowServiceOptions,
  KeyedWorkflowSupervisor,
  LAST_ASSISTANT_TEXT_READ_LIMIT,
  lastAssistantText,
  missingWorkflowResultMessage,
  type PollTrigger,
  type WorkflowReconcileReport,
  workflowRestartContinuationPrompt,
  workflowResultRefusals,
  workflowResultReminderPrompt,
  WorkflowResultRollout,
  type WorkflowResultService,
  type WorkflowSupervisorStatus,
  WorkflowTranscriptArtifacts,
  workflowUsageLimitContinuationPrompt,
  type WorkflowWakeReason,
} from "../workflows/index.js";
import type {
  AgentActivityCompletionOutcome,
  AppConfig,
  Environment,
  PersistedMultiReviewWorkflow,
} from "../models.js";
import type { StorageService } from "../storage/index.js";
import { forgetSilentRunner } from "../test-selection/index.js";
import type { AgentToolConnection } from "../agent-tools.js";
import { ProviderUnreachableError } from "../agent-provider-contract.js";
import {
  AmbiguousPromptDispatchError,
  ProviderDispatchPreparationError,
  createBuildPipelineProvider,
  readProviderStatus,
  type BridgeConnection,
  type BuildPipelineProvider,
  type ProviderDependencies,
  type ProviderSessionObservation,
  type ProviderStatus,
} from "../build-pipeline/provider.js";
import { CONSOLIDATED_REVIEW_SUBMISSION_JSON_SCHEMA } from "./consolidation-scope.js";
import {
  MULTI_REVIEW_ADDRESS_FINDINGS_RESULT_JSON_SCHEMA,
  parseMultiReviewAddressFindingsResult,
} from "@orkestrator/protocol/review-results";
import { parseReviewPreparationResult } from "./prompts.js";
import { parseReviewPackageReference } from "./package.js";
import { resolveEnvironmentExecutionPolicy } from "../native-agent/index.js";
import {
  createPackagedMultiReviewerPrompt,
  createMultiReviewConsolidationPrompt,
} from "./multi-review-prompts.js";
import {
  InvalidMultiReviewAddressFindingsStateError,
  MissingMultiReviewAddressFindingsSessionError,
  MultiReviewAddressFindingsDispatchError,
  type MultiReviewAddressFindingsDispatchResult,
  type MultiReviewAddressFindingsSessionReplacement,
} from "./address-findings-dispatch.js";
import {
  DEFAULT_PROGRESS_PROBE_INTERVAL_MS,
  DEFAULT_STALL_ABANDON_MS,
  DEFAULT_STALL_WARNING_MS,
  MultiReviewProgressTracker,
  noProgressElapsedMs,
  stalledMinutes,
} from "./progress.js";
import { readTranscriptProgressSample } from "../native-agent/index.js";
import { multiReviewTranscriptPushTarget, SharedReviewTranscripts } from "./transcript-push.js";
import type { ReviewTranscriptTarget } from "../push/index.js";
import type { ReviewTranscriptPushKey } from "@orkestrator/protocol/push-review-transcript-topic";
import {
  readMultiReviewStepTranscript,
  readMultiReviewStepToolDetails,
  type StepTranscriptHost,
} from "./step-transcript.js";
import { clearReviewerAdmission, compactReviewerAdmissionQueue } from "./fanout-admission.js";
import {
  ProvisionalFindingInbox,
  dropProvisionalFindings,
  type ProvisionalFindingSink,
} from "./provisional-findings.js";
import { ActivityReadCoalescer } from "../activity-read-coalescer.js";

import {
  recordEfficiency,
  type EfficiencyPhase,
  type MultiReviewEfficiencyObserver,
} from "./efficiency.js";
import {
  ReviewEvidencePermits,
  evidenceGenerationKey,
  type EvidencePermitPhase,
} from "./evidence-permits.js";
import type { ReviewFanoutConcurrency } from "./fanout-scheduler.js";
import {
  advanceMultiReviewGraph,
  MultiReviewGraphEngineError,
  multiReviewGraphRunId,
  multiReviewWorkflowIdOfRun,
  type MultiReviewGraphEngine,
} from "./graph-engine.js";
import { multiReviewGraphInstructionProblem } from "./graph-template.js";
import {
  isGraphEngineProjection,
  isSupervisedPhase,
  multiReviewDiscovery,
  multiReviewObligation,
  needsAutoPrLaunch,
  needsInteractiveAddressFindingsObservation,
  needsPausedStopReconciliation,
  resultKeysAwaitingTurnEnd,
  reviewSession,
  stableJitterMs,
  supervisionDemand,
  validationRunJustStarted,
  type MultiReviewObligation,
} from "./scheduling.js";
import {
  readReviewerHistoryPage,
  readReviewerToolDetails,
  readReviewerTranscript,
  reviewerHistoryKey,
  type ReviewerTranscriptRead,
} from "./reviewer-transcript.js";
import {
  ReviewFanoutRunner,
  ReviewSnapshotChangedError,
  ReviewSnapshotUnverifiableError,
  assertReviewSnapshotCurrent,
  attachAgentBeforeDispatch,
  captureReviewWorktreeSnapshot,
  commitProgressObservation,
  completedReviewerReports,
  consolidationReports,
  consolidationOverlap,
  deriveConsolidatedProvenance,
  consolidationResultContext,
  consolidationScopeFilledByBackend,
  parseStructuredReportResult,
  promptWorktreeSnapshot,
  resolveUnattendedReviewerInteractions,
  reviewFanoutReviewerMode,
  type ReviewFanoutHost,
} from "./fanout.js";
import {
  disputedReviewChecks,
  disputedCheckRerunRequest,
  settleDisputedCheckReruns,
  type DisputedCheckReruns,
} from "./disputed-checks.js";
import {
  MULTI_REVIEW_REVIEWER_RESULT_KIND,
  multiReviewStepResultKind,
  multiReviewStepTurnOptions,
} from "./steps.js";
import {
  consolidatedReportIsClean,
  addressFindingsResultCompletes,
  multiReviewAutoAddressFindingsDue,
  interactiveAddressFindingsAutoPrSkipMessage,
  interactiveAddressFindingsCanQueueAutoPr,
  launchMultiReviewAutoPr,
  MULTI_REVIEW_AUTO_PR_MANUAL_ADDRESS_FINDINGS_MESSAGE,
  queueAutoPr,
  queueCleanReviewAutoPr,
  skipAutoPr,
  supersedePendingAutoPr,
  type AutoPrLaunchOutcome,
  type InteractiveAddressFindingsTurnOutcome,
} from "./auto-pr.js";
import type { ReviewPackageVerification } from "../commands/index.js";
import {
  beginTestStep,
  MultiReviewTestStep,
  newMultiReviewTesting,
  noteAddressFindingsQueued,
  noteAddressFindingsSkipped,
  resetTestStep,
  retryTestStep,
  settleAddressFindingsTurn,
  startTestStepForUser,
} from "./test-step.js";
import {
  MULTI_REVIEW_TESTS_NOT_RUN_LIMITATION,
  multiReviewPreparationPrompt,
} from "./test-step-prompts.js";
import {
  StaleAddressFindingsEvidenceError,
  verifyAddressFindingsValidation,
  type AddressFindingsPackageVerifier,
} from "./address-findings-validation.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("review");

type CommandInvoker = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
/** Structured reports need a mutation boundary without provider planning behavior. */
const READ_ONLY_REPORT_TURN = Object.freeze(multiReviewStepTurnOptions("consolidate"));
const DEFAULT_POLL_MS = 1_000;
/** Running provider work is observed every few seconds, with per-workflow jitter. */
const DEFAULT_OBSERVATION_MS = 3_000;
/**
 * Cadence while an accepted result waits for its turn to end (#2079).
 * Nothing announces that end, and it usually follows the acceptance within a
 * few hundred milliseconds; the window is one observation interval from the
 * acceptance, after which the ordinary cadence is no slower.
 */
const RESULT_SETTLE_POLL_MS = 250;
/**
 * How long after a validation run starts it is read on the fast cadence
 * (#2131). The run is a detached worker in the environment and
 * nothing announces its end, so a short run waited for the next observation
 * pass (3 s plus a spread) before the review could start. Past the window the
 * ordinary cadence applies, so a run that takes minutes pays at most two extra
 * status reads.
 */
const VALIDATION_FAST_WINDOW_MS = DEFAULT_OBSERVATION_MS;
/** Workflows advanced at once; each carries its own bounded reviewer pool. */
const MAX_CONCURRENT_WORKFLOW_PASSES = 8;
const CONTROLLER_LEASE_MS = 15_000;
const CONTROLLER_RENEW_MS = 5_000;
const MAX_IDLE_RESULT_POLLS = 5;
const INTERACTIVE_ADDRESS_FINDINGS_INITIAL_IDLE_POLLS = 1;
const MAX_SCHEMA_REPAIR_ATTEMPTS = 3;
const ADDRESS_FINDINGS_DISPATCH_RETRY_MS = 5_000;
const MAX_ADDRESS_FINDINGS_DISPATCH_ATTEMPTS = 3;
const MAX_AUTO_PR_ATTEMPTS = 3;
/** Observation passes an unsettled interactive Address Findings outcome may wait before it counts as unknown. */
const MAX_ADDRESS_FINDINGS_OUTCOME_POLLS = 20;
const CANCELLATION_DEADLINE_MS = 10 * 60_000;

function nowIso(): string {
  return new Date().toISOString();
}

function efficiencyPhase(phase: MultiReviewPhase): EfficiencyPhase {
  return phase === "preparing" ||
    phase === "reviewing" ||
    phase === "consolidating" ||
    phase === "addressing-findings"
    ? phase
    : "other";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function reviewerSessionKey(workflowId: string, reviewerId: string): string {
  return `multi-review:${workflowId}:reviewer:${reviewerId}`;
}

function addressFindingsSessionKey(workflowId: string): string {
  return `multi-review:${workflowId}:fix`;
}

function reviewSessionKey(workflowId: string): string {
  return `multi-review:${workflowId}:review-preparation`;
}

function preparationModel(workflow: MultiReviewWorkflow): MultiReviewModelSelection {
  return workflow.reviewModel ?? workflow.addressFindingsModel;
}

function consolidationModel(workflow: MultiReviewWorkflow): MultiReviewModelSelection {
  return workflow.consolidationModel ?? preparationModel(workflow);
}

function sameModelSelection(
  left: MultiReviewModelSelection,
  right: MultiReviewModelSelection,
): boolean {
  return (
    left.agent === right.agent &&
    left.model === right.model &&
    left.reasoningEffort === right.reasoningEffort &&
    left.fastMode === right.fastMode
  );
}

function stepModelLabel(
  kind: MultiReviewStepKind,
): "preparation" | "consolidation" | "Address Findings" {
  return kind === "prepare"
    ? "preparation"
    : kind === "consolidate"
      ? "consolidation"
      : "Address Findings";
}

function stepResultLabel(
  kind: MultiReviewStepKind,
): "review package preparation" | "consolidated report" | "Address Findings result" {
  return kind === "prepare"
    ? "review package preparation"
    : kind === "consolidate"
      ? "consolidated report"
      : "Address Findings result";
}

/** What a step's follow-up turn says is done, or is to be continued. */
function stepWorkLabel(kind: MultiReviewStepKind): string {
  return kind === "prepare"
    ? "discovery work"
    : kind === "consolidate"
      ? "consolidation"
      : "Address Findings work";
}

function clearReviewSession(workflow: MultiReviewWorkflow): void {
  if (workflow.reviewModel || workflow.consolidationModel) {
    delete workflow.reviewSession;
    workflow.reviewSessionKey = rotatedSessionKey(reviewSessionKey(workflow.id));
  } else {
    delete workflow.addressFindingsSession;
    workflow.addressFindingsSessionKey = rotatedSessionKey(addressFindingsSessionKey(workflow.id));
  }
}

/** Most request ids a stored session may list (`isMultiReviewWorkflow`). */
const MAX_SESSION_REQUEST_IDS = 256;

/** Adds a request to its session, dropping the oldest: a longer list makes the record invalid. */
function recordSessionRequest(session: MultiReviewAddressFindingsSession, requestId: string): void {
  session.requestIds = [...session.requestIds.slice(1 - MAX_SESSION_REQUEST_IDS), requestId];
}

function rotatedSessionKey(base: string): string {
  return `${base}:restart:${randomUUID()}`;
}

/**
 * Ends a resume of Address Findings whose session is gone: back to the report,
 * with the reason. Dropping the session makes the next Address Findings open a
 * new one, which gets the whole report.
 */
function returnToReportWithoutSession(workflow: MultiReviewWorkflow): void {
  delete workflow.addressFindingsSession;
  workflow.addressFindingsSessionKey = rotatedSessionKey(addressFindingsSessionKey(workflow.id));
  workflow.phase = "ready";
  workflow.error =
    "Address Findings cannot go on, because the agent session it was paused in no longer exists. " +
    "The findings are kept. Choose Address Findings to address them in a new session, " +
    "or abandon this review and start a new one.";
}

/**
 * Opens a step's durable timing record.
 *
 * The three steps share one provider session, and every dispatch resets that
 * session's clock and adds to its cumulative token counter. Recording the start
 * and the counter's value here is what lets a settled step keep reporting its
 * own runtime and its own consumption after the next step takes the session.
 */
function beginStepRuntime(
  workflow: MultiReviewWorkflow,
  kind: MultiReviewStepKind,
  session: MultiReviewAddressFindingsSession,
): void {
  const runtimes = (workflow.stepRuntimes ??= {});
  runtimes[kind] = {
    startedAt: session.startedAt,
    // A session serving only this step has spent nothing before it, even
    // when its counter has not been read yet.
    ...(session.tokenCount === undefined
      ? kind === "prepare" || session.requestIds.length <= 1
        ? { tokenBaseline: 0 }
        : {}
      : { tokenBaseline: session.tokenCount }),
  };
}

/** Adopt the clock of a request that was already running when step records were introduced. */
function backfillActiveStepRuntime(
  workflow: MultiReviewWorkflow,
  session: MultiReviewAddressFindingsSession,
): boolean {
  const kind = workflow.activeRequest?.kind;
  if (!kind || workflow.stepRuntimes?.[kind]) return false;
  beginStepRuntime(workflow, kind, session);
  return true;
}

/** Stops a step's clock, keeping the first settlement when one is already recorded. */
function settleStepRuntime(workflow: MultiReviewWorkflow, kind: MultiReviewStepKind): void {
  const runtime = workflow.stepRuntimes?.[kind];
  if (!runtime || runtime.completedAt !== undefined) return;
  runtime.completedAt = nowIso();
}

function clearPendingAddressFindingsIdentity(workflow: MultiReviewWorkflow): void {
  delete workflow.addressSessionKey;
  delete workflow.addressRequestId;
  delete workflow.addressTabId;
}

function addressFindingsStepHasStarted(workflow: MultiReviewWorkflow): boolean {
  return (
    workflow.addressFindingsLaunch !== undefined ||
    workflow.stepRuntimes?.["address-findings"] !== undefined ||
    workflow.addressFindingsResult !== undefined ||
    workflow.phase === "addressing-findings" ||
    workflow.phase === "interactive" ||
    workflow.phase === "completed"
  );
}

// Keep the current launch's opt-in alongside the controlled workflow. The
// same fenced write commits both, and only the workflow goes to the renderer.
const addressFindingsRepairs = new WeakMap<
  MultiReviewWorkflow,
  NonNullable<PersistedMultiReviewWorkflow["addressFindingsRepair"]>
>();

function recordAddressFindingsPreExistingFailures(
  workflow: MultiReviewWorkflow,
  requestId: string,
  policy: AddressFindingsPreExistingFailurePolicy,
): void {
  if (policy === "repair") addressFindingsRepairs.set(workflow, { requestId, policy });
  else addressFindingsRepairs.delete(workflow);
}

function queueDefaultAddressFindings(
  workflow: MultiReviewWorkflow,
  preExisting: AddressFindingsPreExistingFailurePolicy,
): void {
  supersedePendingAutoPr(workflow);
  noteAddressFindingsQueued(workflow);
  workflow.phase = "interactive";
  workflow.addressFindingsLaunch = { kind: "default" };
  workflow.addressPromptPending = true;
  workflow.addressPromptAttempts = 0;
  workflow.addressSessionKey = `multi-review:${workflow.id}:interactive`;
  workflow.addressRequestId = `multi-review-address:${workflow.id}`;
  recordAddressFindingsPreExistingFailures(workflow, workflow.addressRequestId, preExisting);
  workflow.addressTabId = workflow.addressFindingsTabId ?? `multi-review-fix:${workflow.id}`;
  delete workflow.customAddressFindingsInstruction;
  delete workflow.customAddressFindingsModel;
  delete workflow.presentationError;
  delete workflow.activeRequest;
  delete workflow.error;
}

function queueRestartedAddressFindings(
  workflow: MultiReviewWorkflow,
  preExisting: AddressFindingsPreExistingFailurePolicy,
): void {
  const launch = workflow.addressFindingsLaunch ?? { kind: "default" as const };
  workflow.addressFindingsLaunch = launch;
  const launchId = randomUUID();
  supersedePendingAutoPr(workflow);
  noteAddressFindingsQueued(workflow);
  workflow.phase = "interactive";
  workflow.addressPromptPending = true;
  workflow.addressPromptAttempts = 0;
  workflow.addressSessionKey = `multi-review:${workflow.id}:interactive:${launchId}`;
  workflow.addressRequestId = `multi-review-address:${workflow.id}:${launchId}`;
  recordAddressFindingsPreExistingFailures(workflow, workflow.addressRequestId, preExisting);
  workflow.addressTabId = `multi-review-fix:${workflow.id}:${launchId}`;
  if (launch.kind === "custom") {
    workflow.customAddressFindingsInstruction = launch.instruction;
    workflow.customAddressFindingsModel = launch.model;
  } else {
    delete workflow.customAddressFindingsInstruction;
    delete workflow.customAddressFindingsModel;
  }
  delete workflow.presentationError;
  delete workflow.activeRequest;
  delete workflow.error;
}

/**
 * An Address Findings turn that answers the Test step: failed tests, or a list
 * that cannot run. It continues the review's own Address Findings
 * conversation, or opens one when none ran (a clean report).
 */
function queueTestRepair(
  workflow: MultiReviewWorkflow,
  preExisting: AddressFindingsPreExistingFailurePolicy,
): void {
  const launchId = randomUUID();
  const interactive = `multi-review:${workflow.id}:interactive`;
  const current = workflow.addressFindingsSession;
  const continues =
    current?.sessionKey.startsWith(interactive) === true && current.status !== "failed";
  supersedePendingAutoPr(workflow);
  noteAddressFindingsQueued(workflow);
  workflow.testing!.repairRequested = true;
  workflow.phase = "interactive";
  workflow.addressFindingsLaunch ??= { kind: "default" };
  workflow.addressPromptPending = true;
  workflow.addressPromptAttempts = 0;
  workflow.addressSessionKey = continues ? current!.sessionKey : `${interactive}:${launchId}`;
  workflow.addressRequestId = `multi-review-address:${workflow.id}:${launchId}`;
  recordAddressFindingsPreExistingFailures(workflow, workflow.addressRequestId, preExisting);
  workflow.addressTabId =
    (continues ? workflow.addressFindingsTabId : undefined) ??
    `multi-review-fix:${workflow.id}:${launchId}`;
  delete workflow.customAddressFindingsInstruction;
  delete workflow.customAddressFindingsModel;
  delete workflow.presentationError;
  delete workflow.activeRequest;
  delete workflow.error;
}

function resetReviewerForRestart(
  workflow: MultiReviewWorkflow,
  reviewer: MultiReviewWorkflow["reviewers"][number],
): void {
  reviewer.status = "pending";
  // The next review pass queues it behind nothing: the scheduler admits in
  // panel order and assigns its place then.
  clearReviewerAdmission(reviewer);
  // A fresh attempt reports its own findings.
  dropProvisionalFindings(reviewer);
  reviewer.sessionKey = rotatedSessionKey(reviewerSessionKey(workflow.id, reviewer.id));
  delete reviewer.providerSessionId;
  delete reviewer.agentStarted;
  delete reviewer.requestId;
  delete reviewer.dispatchState;
  delete reviewer.resultTransport;
  delete reviewer.resultSubmission;
  delete reviewer.schemaRepairAttempts;
  delete reviewer.resultReminderSent;
  delete reviewer.restartContinuationSent;
  delete reviewer.usageLimitResends;
  delete reviewer.schemaRepairPrompt;
  delete reviewer.continuationPrompt;
  delete reviewer.idleResultPolls;
  delete reviewer.progressAt;
  delete reviewer.progressDigest;
  delete reviewer.stalledSince;
  delete reviewer.tokenCount;
  delete reviewer.cacheReadTokens;
  delete reviewer.usageFinalizationPolls;
  delete reviewer.commandSandboxOff;
  delete reviewer.report;
  delete reviewer.error;
  delete reviewer.startFailed;
  delete reviewer.providerRetryAfterMs;
  delete reviewer.startedAt;
  delete reviewer.completedAt;
}

class FixResultValidationError extends Error {
  readonly issues: readonly ReviewContractValidationIssue[];

  constructor(
    message: string,
    path = "$",
    details?: Record<string, unknown>,
    issues?: readonly ReviewContractValidationIssue[],
  ) {
    const detailText = details ? ` Provider validation details: ${JSON.stringify(details)}` : "";
    super(`${message}${detailText}`);
    this.name = "FixResultValidationError";
    this.issues = issues ?? [{ path, code: "invalid_value", message: this.message }];
  }

  /** A parser's error, with each entry it names as its own issue. */
  static from(error: unknown): FixResultValidationError {
    if (error instanceof FixResultValidationError) return error;
    return new FixResultValidationError(
      errorMessage(error),
      "$",
      undefined,
      error instanceof FixReportBlockedError || error instanceof ReviewValidationPlanError
        ? error.issues
        : undefined,
    );
  }
}

/**
 * The key under which the refused Fix reports of one session's turns without a
 * result slot are remembered (`rememberRefusedReport`).
 */
function refusedReportKey(
  workflow: MultiReviewWorkflow,
  session: Pick<MultiReviewAddressFindingsSession, "sessionKey">,
  kind: MultiReviewStepKind,
): string {
  return `refused-report:${workflow.id}:${session.sessionKey}:${kind}`;
}

function stepForPausablePhase(phase: MultiReviewPhase): MultiReviewStepKind | null {
  if (phase === "preparing") return "prepare";
  if (phase === "consolidating") return "consolidate";
  if (phase === "addressing-findings") return "address-findings";
  return null;
}

/** {@link hasWorkflowActivity}, less a review that waits for its user to resume it. */
function showsWorkflowActivity(workflow: MultiReviewWorkflow): boolean {
  return !multiReviewStoppedUnread(workflow) && hasWorkflowActivity(workflow);
}

/** Whether anything of the review may still work in the environment. */
function hasWorkflowActivity(workflow: MultiReviewWorkflow): boolean {
  return (
    isSupervisedPhase(workflow.phase) ||
    workflow.validationRun?.status === "planned" ||
    workflow.validationRun?.status === "running" ||
    workflow.addressPromptPending === true ||
    workflow.autoPrLaunch?.state === "pending" ||
    workflow.reviewers.some((reviewer) => reviewer.status === "running") ||
    workflow.reviewSession?.status === "running" ||
    workflow.addressFindingsSession?.status === "running"
  );
}

/**
 * What the environment's bell says when this workflow's activity ends. A
 * failure rings as one, and so does a stop only the user can end; a stop someone
 * asked for rings nothing, because they already know and nothing completed.
 */
export function workflowCompletionOutcome(
  workflow: MultiReviewWorkflow,
): AgentActivityCompletionOutcome | undefined {
  const addressFindingsEnded =
    workflow.phase === "interactive" ? workflow.addressFindingsSession?.status : undefined;
  if (workflow.phase === "failed" || addressFindingsEnded === "failed") return "failed";
  if (multiReviewStoppedUnread(workflow)) return "failed";
  // The review is over, but its tests are not passing.
  if (
    workflow.testing?.outcome === "blocked" &&
    (workflow.phase === "ready" || workflow.phase === "interactive")
  ) {
    return "failed";
  }
  if (
    workflow.phase === "cancelled" ||
    workflow.phase === "paused" ||
    addressFindingsEnded === "cancelled"
  ) {
    return "none";
  }
  return undefined;
}

const SUCCEEDED_PHASES: readonly MultiReviewWorkflow["phase"][] = [
  "ready",
  "interactive",
  "completed",
];

/**
 * {@link workflowCompletionOutcome}, raised to `succeeded` when no review of
 * the environment is still failed: the unread failure a review recorded is
 * then replaced. The failures of the tabs a finished review ran are replaced
 * whatever its siblings did, unless it finished without one of its reviewers.
 */
export function workflowCompletion(
  workflow: MultiReviewWorkflow,
  siblings: readonly MultiReviewWorkflow[],
): {
  completionOutcome?: AgentActivityCompletionOutcome;
  completedWork?: string[];
  failureReason?: FailureReason;
} {
  const completionOutcome = workflowCompletionOutcome(workflow);
  if (completionOutcome === "failed") {
    return { completionOutcome, failureReason: reviewWorkflowFailureReason(workflow) };
  }
  if (completionOutcome !== undefined || !SUCCEEDED_PHASES.includes(workflow.phase)) {
    return { completionOutcome };
  }
  return {
    completionOutcome: siblings.some(
      (it) => it.id !== workflow.id && workflowCompletionOutcome(it) === "failed",
    )
      ? undefined
      : "succeeded",
    completedWork: workflow.reviewers.some((reviewer) => reviewer.status === "failed")
      ? []
      : [workflow.id],
  };
}

/**
 * The keyed supervisor is Multi Review's only driver: its rollback, the
 * adaptive `WorkflowDueScheduler`, was removed after the busy live profile
 * (todo 0048 task 13), so `keyedScheduling` is not accepted here.
 */
export interface MultiReviewServiceOptions extends Omit<
  KeyedWorkflowServiceOptions,
  "keyedScheduling"
> {
  autoAdvance?: boolean;
  pollIntervalMs?: number;
  controllerLeaseMs?: number;
  controllerRenewMs?: number;
  cancellationDeadlineMs?: number;
  progressProbeIntervalMs?: number;
  /** Batch collection window of interactive Address Findings activity reads (`ActivityReadCoalescer`). */
  activityReadCoalesceWindowMs?: number;
  stallWarningMs?: number;
  stallAbandonMs?: number;
  /**
   * Status-observation cadence for work that is simply running at a provider.
   * Defaults to {@link DEFAULT_OBSERVATION_MS}, or to `pollIntervalMs` when a
   * caller configured that explicitly.
   */
  observationIntervalMs?: number;
  /**
   * Period of the authoritative storage scan that rediscovers workflows, when
   * `discoveryIntervalMs` is not set.
   */
  reconcileIntervalMs?: number;
  addressFindingsDispatchRetryMs?: number;
  maxAddressFindingsDispatchAttempts?: number;
  provider?: (
    workflow: MultiReviewWorkflow,
    selection: MultiReviewModelSelection,
  ) => Promise<BuildPipelineProvider>;
  providerDependencies?: Pick<
    ProviderDependencies,
    "planUsage" | "claudeDefaultModel" | "usageLimitStops" | "openCodeWorkflow" | "compactionNotes"
  >;
  /**
   * Content-free observe-stream hints from this service's providers: a
   * session (`providerSessionId`) of the environment's `agent` bridge moved,
   * or the stream lost continuity (`undefined`). The push layer's
   * `review-transcript` topic turns them into change frames. Must not throw
   * or await.
   */
  onTranscriptHint?: (
    environmentId: string,
    agent: string,
    providerSessionId: string | undefined,
    parts?: readonly ("state" | "transcript")[],
  ) => void;
  workflowResults?: WorkflowResultService;
  /** Each reviewer's own mailbox identity on turns without a result tool. */
  resolveWorkerToolConnection?: (
    environmentId: string,
    projectId: string,
    target: "host" | "container",
    tabId: string,
  ) => AgentToolConnection;
  /** Git in an environment, for "Rewind code to here". Absent, the action is refused. */
  environmentGit?: EnvironmentGit;
  environmentFence?: EnvironmentMutationFence;
  assertEnvironmentQuiescent?: (environmentId: string) => Promise<void>;
  workflowResultRollout?: WorkflowResultRollout;
  resolveAgentToolConnection?: (
    environmentId: string,
    projectId: string,
    target: "host" | "container",
    resultKey: string,
    provider?: StructuredOutputProvider,
  ) => AgentToolConnection;
  /**
   * Preflight for a stage that submits through the agent tools server: rejects
   * with a descriptive error when the environment's container cannot reach it,
   * so the stage fails now instead of idling until its result poll gives up.
   */
  assertAgentToolsReachable?: (environmentId: string, stage: string) => Promise<void>;
  /** Reviewer turns' transcript-artifact grants (`workflows/artifact-turns.ts`). */
  artifactDispatch?: ArtifactTurnDispatch;
  /** Publication ledger; reviewer transcripts place each publication beside its call. */
  artifactLedger?: ArtifactLedgerSource;
  verifyAddressFindingsPackage?: AddressFindingsPackageVerifier;
  /**
   * Delivers the durable interactive handoff after {@link address} records it.
   * The supervisor, not a mounted renderer, retries this callback until it
   * succeeds and acknowledges the persisted intent.
   */
  dispatchAddressFindingsPrompt?: (
    workflow: MultiReviewWorkflow,
    presentation: { activateTab: boolean },
    preExisting: AddressFindingsPreExistingFailurePolicy,
  ) => Promise<MultiReviewAddressFindingsDispatchResult | MultiReviewAddressFindingsSession | void>;
  /** Rebinds and seeds a renderer-created replacement for a missing Address Findings session. */
  recoverAddressFindingsSession?: (
    workflow: MultiReviewWorkflow,
    replacement: MultiReviewAddressFindingsSessionReplacement,
    preExisting: AddressFindingsPreExistingFailurePolicy,
  ) => Promise<MultiReviewAddressFindingsDispatchResult>;
  /**
   * How the interactive Address Findings's latest handoff turn ended. Only `completed`
   * authorizes an automatic PR; without this reader an interactive Address Findings never
   * launches one.
   */
  interactiveAddressFindingsTurnOutcome?: (
    workflow: MultiReviewWorkflow,
    session: MultiReviewAddressFindingsSession,
  ) => Promise<InteractiveAddressFindingsTurnOutcome>;
  /** Holds the native session's dispatch/Stop fence through PR admission. */
  withInteractiveAddressFindingsSessionFence?: <T>(
    workflow: MultiReviewWorkflow,
    session: MultiReviewAddressFindingsSession,
    operation: () => Promise<T>,
  ) => Promise<T>;
  /** Removes a failed custom launch from the native-agent identity store. */
  invalidateAddressFindingsSession?: (
    workflow: MultiReviewWorkflow,
    session: MultiReviewAddressFindingsSession,
  ) => Promise<void>;
  /** Reviewer fan-out concurrency; clamped by the shared fan-out runner. */
  reviewFanoutConcurrency?: Partial<ReviewFanoutConcurrency>;
  /** Content-free efficiency measurements (tests and benchmarks). */
  efficiency?: MultiReviewEfficiencyObserver;
  /**
   * The graph runtime (item 301). `engine` is read once per start (the app
   * setting `multiReviewEngine` and the `ORKESTRATOR_MULTI_REVIEW_ENGINE`
   * override); `runtime` is null until the graph services exist. Without it
   * every review runs on the bespoke engine.
   */
  graph?: {
    engine(): Promise<MultiReviewEngine>;
    runtime(): MultiReviewGraphEngine | null;
  };
}

/** Durable backend owner for reviewer fan-out, consolidation, and fixes. */
export class MultiReviewService implements KeyedWorkflowOwner {
  private cachedWorkflowRollout: WorkflowResultRollout | null = null;
  private readonly ownerId = randomUUID();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly scheduledRuns = new Map<string, { pending: boolean; promise: Promise<void> }>();
  private readonly providers = new Map<string, BuildPipelineProvider>();
  private readonly providerCreations = new Map<string, Promise<BuildPipelineProvider>>();
  private readonly providerUsers = new Map<string, Set<string>>();
  private readonly providerReaders = new Map<string, number>();
  private readonly leases = new Map<string, { token: string; expiresAt: string }>();
  private readonly progress: MultiReviewProgressTracker;
  private readonly activityReads: ActivityReadCoalescer;
  private readonly evidencePermits = new ReviewEvidencePermits();
  /**
   * Per-workflow-object write queue. Reviewers advance concurrently and every
   * save is revision- and fence-checked, so unserialized saves of the same
   * in-memory workflow would reject one another as revision conflicts.
   */
  private readonly saveTails = new WeakMap<MultiReviewWorkflow, Promise<void>>();
  private readonly addressFindingsDispatchRetryAt = new Map<string, number>();
  private readonly autoPrRetryAt = new Map<string, number>();
  private readonly addressFindingsOutcomePolls = new Map<string, number>();
  /**
   * Focus is permission from the foreground action, not durable workflow state.
   * It is consumed by the first dispatch attempt and intentionally disappears
   * across retries and backend restarts.
   */
  private readonly foregroundAddressFindingsDispatches = new Set<string>();
  private stopped = false;
  private supervisor: KeyedWorkflowSupervisor<MultiReviewObligation> | null = null;
  private unsubscribeStorage: (() => void) | null = null;
  /** How each running pass was triggered, for the attempt-counted deadlines. */
  private readonly passTriggers = new Map<string, PollTrigger>();
  /** Elapsed-time gate for idle-result grace and bounded final-usage probes. */
  private readonly pollGate: ElapsedPollGate;
  /** Findings live reviewers reported through `report_finding`, until a pass collects them. */
  private readonly provisionalFindings: ProvisionalFindingInbox;
  private readonly rewindFence = new EnvironmentMutationFence();
  /** Answers the mail drain about this service's reviewers. */
  readonly workerMail: MultiReviewWorkerMail;
  private workerMailbox: PipelineWorkerMailbox | null = null;
  /** Graph-engine runs projected with nothing to save, by run id (item 301). */
  private readonly graphProjected = new Map<string, number>();

  private readonly transcriptArtifacts: WorkflowTranscriptArtifacts;
  private readonly sharedTranscripts = new SharedReviewTranscripts();
  /** The Test step of a review that tests after its fixes. */
  private readonly testStep: MultiReviewTestStep;

  constructor(
    private readonly storage: StorageService,
    private readonly invoke: CommandInvoker,
    private readonly options: MultiReviewServiceOptions = {},
  ) {
    this.transcriptArtifacts = new WorkflowTranscriptArtifacts(options.artifactLedger);
    this.testStep = new MultiReviewTestStep({
      invoke,
      save: async (workflow) => {
        await this.assertFence(workflow.id, workflow.controllerFence!);
        return this.save(workflow, workflow.controllerFence!);
      },
      storage,
      fence: options.environmentFence ?? this.rewindFence,
      preExistingFailures: () => this.addressFindingsPreExistingFailures(),
      queueRepair: queueTestRepair,
    });
    this.progress = new MultiReviewProgressTracker(
      options.progressProbeIntervalMs ?? DEFAULT_PROGRESS_PROBE_INTERVAL_MS,
    );
    this.activityReads = new ActivityReadCoalescer(options.activityReadCoalesceWindowMs);
    this.workerMail = new MultiReviewWorkerMail({
      storage,
      withLock: (workflowId, run) => this.withLock(workflowId, run),
      provider: (workflow, selection) => this.provider(workflow, selection),
    });
    this.provisionalFindings = new ProvisionalFindingInbox({
      slotOpen: async (scope, resultKey) =>
        (await this.options.workflowResults?.status(scope, resultKey))?.lifecycle === "open",
      // Collected by the workflow's next pass, like an accepted result is.
      wake: (environmentId) => this.wakeEnvironment(environmentId, "result-accepted"),
    });
    // The spacing is the slowest cadence these counts were designed for (the
    // 3 s observation interval), so the elapsed bound never shortens a grace.
    this.pollGate = new ElapsedPollGate(
      options.observationIntervalMs ?? options.pollIntervalMs ?? DEFAULT_OBSERVATION_MS,
      options.schedulerClock ? { now: options.schedulerClock.now } : {},
    );
  }

  async init(): Promise<void> {
    this.stopped = false;
    // The workflow store is authoritative across backend restarts. Restore the
    // environment projection before the renderer can mistake an active review
    // for completed work, and retire a stale working source left by a workflow
    // that settled while the previous process was shutting down.
    await this.reconcileEnvironmentActivity();
    this.supervisor?.stop();
    this.supervisor = null;
    this.unsubscribeStorage?.();
    this.unsubscribeStorage = null;
    if (this.options.autoAdvance !== false) {
      this.supervisor = this.createSupervisor();
      this.unsubscribeStorage = this.storage.addResourceChangeListener((change) => {
        if (change.resource === "multi-review" && change.deleted) {
          this.supervisor?.forget(change.id);
        }
        // A graph-engine review follows its run (item 301): every saved
        // revision wakes the review that projects it.
        const graphWorkflow =
          change.resource === "graph-run" ? multiReviewWorkflowIdOfRun(change.id) : undefined;
        if (graphWorkflow) this.supervisor?.wake(graphWorkflow, "explicit");
      });
      // Lease renewal rides the scheduler's separate critical pool.
      this.supervisor.addCriticalJob({
        key: "lease-renewal",
        kind: "multi-review-lease-renewal",
        intervalMs: this.options.controllerRenewMs ?? CONTROLLER_RENEW_MS,
        run: () => this.renewLeasesOnce(),
      });
      this.supervisor.start();
    }
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.supervisor?.stop();
    this.supervisor = null;
    this.unsubscribeStorage?.();
    this.unsubscribeStorage = null;
    await Promise.allSettled([
      ...this.locks.values(),
      ...[...this.scheduledRuns.values()].map((entry) => entry.promise),
    ]);
    await Promise.allSettled([...this.providers.values()].map((provider) => provider.dispose?.()));
    this.providers.clear();
    this.providerCreations.clear();
    this.providerUsers.clear();
    this.providerReaders.clear();
    this.sharedTranscripts.clear();
    this.addressFindingsDispatchRetryAt.clear();
    this.autoPrRetryAt.clear();
    this.addressFindingsOutcomePolls.clear();
    this.foregroundAddressFindingsDispatches.clear();
    await Promise.allSettled(
      [...this.leases].map(([workflowId, lease]) =>
        this.storage.releaseMultiReviewController(workflowId, this.ownerId, lease.token),
      ),
    );
    this.leases.clear();
    this.progress.clear();
    this.evidencePermits.clear();
  }

  /**
   * Reads a bounded tail of a reviewer's live provider transcript without
   * copying it into the workflow snapshot. The provider remains authoritative
   * while the review is running; callers refetch after a hidden tab becomes
   * active again.
   *
   * A caller that passes the `sourceToken` from its previous response gets an
   * `unchanged` answer with no messages when nothing moved. Status, report,
   * and recovery fields are always current, so the tab's controls stay
   * authoritative even when the transcript itself is unchanged or unreadable.
   */
  async reviewerTranscript(
    workflowId: string,
    reviewerId: string,
    knownSourceToken?: string,
    probe = false,
  ): Promise<MultiReviewReviewerTranscript> {
    const loadReviewer = async () => {
      const record = await this.storage.getMultiReviewWorkflow(workflowId);
      if (!record || !isMultiReviewWorkflow(record.snapshot)) {
        throw new Error(`Multi review workflow not found: ${workflowId}`);
      }
      const workflow = record.snapshot;
      const reviewer = workflow.reviewers.find((entry) => entry.id === reviewerId);
      if (!reviewer) throw new Error(`Multi review reviewer not found: ${reviewerId}`);
      return { workflow, reviewer };
    };
    let { workflow, reviewer } = await loadReviewer();

    let transcript: ReviewerTranscriptRead | undefined;
    const readSessionId = reviewer.providerSessionId;
    // The reviewer session's own conversation owns its artifact publications.
    const conversationKey = reviewer.sessionKey ?? reviewerSessionKey(workflow.id, reviewer.id);
    const ledgerRevision = this.transcriptArtifacts.revision(
      workflow.environmentId,
      conversationKey,
    );
    if (readSessionId) {
      const load = async (token: string | undefined) => {
        const key = this.providerKey(workflow, reviewer);
        this.providerReaders.set(key, (this.providerReaders.get(key) ?? 0) + 1);
        try {
          const provider = await this.providerInstance(workflow, reviewer);
          provider.registerSession?.(readSessionId, {
            origin: "automated-review",
            interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
            phase: "review",
            workflowId: workflow.id,
            provider: reviewer.agent,
            fence: reviewer.sessionKey,
          });
          const started = Date.now();
          const release = retainProvider(provider);
          try {
            const answer = await readReviewerTranscript(
              provider,
              readSessionId,
              token,
              { key: reviewerHistoryKey(workflow.id, reviewer.id) },
              undefined,
              ledgerRevision > 0 ? `artifacts-${ledgerRevision}` : undefined,
            );
            recordEfficiency(this.options.efficiency, {
              owner: "multi-review",
              operation:
                answer.kind === "unchanged" ? "transcript.ui_unchanged" : "transcript.ui_read",
              phase: "ui",
              bytes: answer.kind === "snapshot" ? answer.bytes : 0,
              elapsedMs: Date.now() - started,
            });
            return answer;
          } finally {
            release();
          }
        } finally {
          await this.releaseProviderReaderByKey(key);
        }
      };
      transcript = this.options.onTranscriptHint
        ? await this.sharedTranscripts.read(
            {
              environmentId: workflow.environmentId,
              agent: reviewer.agent,
              providerSessionId: readSessionId,
              view: JSON.stringify([
                "reviewer",
                workflow.id,
                reviewer.id,
                reviewer.status,
                ledgerRevision,
              ]),
            },
            knownSourceToken,
            probe,
            load,
          )
        : await load(knownSourceToken);
      // The reviewer may have been restarted while the read was in flight. A
      // transcript from the replaced session must not reach the new session's
      // view, so answer from the current state with no messages and no token;
      // the next poll reads the new session.
      ({ workflow, reviewer } = await loadReviewer());
      if (reviewer.providerSessionId !== readSessionId) transcript = undefined;
    }
    if (transcript?.kind === "snapshot") {
      const place = (rows: unknown[]) =>
        this.transcriptArtifacts.place(workflow.environmentId, conversationKey, rows);
      transcript = {
        ...transcript,
        messages: place(transcript.messages),
        ...(transcript.revisedMessages
          ? { revisedMessages: place(transcript.revisedMessages) }
          : {}),
      };
    }

    return {
      workflowId: workflow.id,
      reviewerId: reviewer.id,
      workflowPhase: workflow.phase,
      agent: reviewer.agent,
      model: reviewer.model,
      ...(reviewer.reasoningEffort ? { reasoningEffort: reviewer.reasoningEffort } : {}),
      status: reviewer.status,
      ...(reviewer.dispatchState ? { dispatchState: reviewer.dispatchState } : {}),
      messages: transcript?.kind === "snapshot" ? transcript.messages : [],
      transcript: transcript?.kind === "unchanged" ? "unchanged" : "snapshot",
      ...(transcript?.sourceToken ? { sourceToken: transcript.sourceToken } : {}),
      ...(transcript?.kind === "snapshot" && transcript.truncated ? { truncated: true } : {}),
      ...(transcript?.kind === "snapshot" && transcript.historyCursor
        ? { historyCursor: transcript.historyCursor }
        : {}),
      ...(transcript?.kind === "snapshot" && transcript.historyEpoch
        ? { historyEpoch: transcript.historyEpoch }
        : {}),
      ...(transcript?.kind === "snapshot" && transcript.revisedMessages
        ? { revisedMessages: transcript.revisedMessages }
        : {}),
      ...(transcript?.kind === "snapshot" && transcript.historyReconciliationToken
        ? { historyReconciliationToken: transcript.historyReconciliationToken }
        : {}),
      ...(reviewer.report ? { report: reviewer.report } : {}),
      ...(reviewer.error ? { error: reviewer.error } : {}),
      ...(reviewer.progressAt ? { progressAt: reviewer.progressAt } : {}),
      ...(reviewer.stalledSince ? { stalledSince: reviewer.stalledSince } : {}),
      ...(reviewer.startedAt ? { startedAt: reviewer.startedAt } : {}),
      ...(reviewer.completedAt ? { completedAt: reviewer.completedAt } : {}),
    };
  }

  /**
   * The push layer's `review-transcript` target for a reviewer or step: its
   * provider session and a digest of what its view shows, from storage only.
   * `null` when the workflow or reviewer is gone.
   */
  async transcriptPushTarget(key: ReviewTranscriptPushKey): Promise<ReviewTranscriptTarget | null> {
    const record = await this.storage.getMultiReviewWorkflow(key.workflowId);
    if (!record || !isMultiReviewWorkflow(record.snapshot)) return null;
    return multiReviewTranscriptPushTarget(record.snapshot, key);
  }

  /**
   * Whether the provider serving `target` announces its sessions' transcript
   * revisions on a live observe stream (opened by this ask). Never creates a
   * provider: without one, nothing streams and the topic probes instead.
   */
  transcriptBridgeAnnounces(
    target: Pick<ReviewTranscriptTarget, "environmentId" | "agent">,
  ): boolean {
    const provider = this.providers.get(`${target.environmentId}:${target.agent}`);
    return provider?.observationStreamRevisions?.() === true;
  }

  /** The `review-transcript` topic's fallback: the view's own conditional read, its token only. */
  async transcriptPushProbe(
    key: ReviewTranscriptPushKey,
    knownSourceToken: string | undefined,
  ): Promise<string | undefined> {
    const read =
      key.step === undefined
        ? await this.reviewerTranscript(key.workflowId, key.reviewerId, knownSourceToken, true)
        : await this.stepTranscript(key.workflowId, key.step, knownSourceToken, true);
    return read.sourceToken;
  }

  /**
   * A bounded tail of a preparation, consolidation or Address Findings session, for the
   * flow graph's inspector. Same contract as {@link reviewerTranscript}; a
   * session another step is using now answers with no messages.
   */
  async stepTranscript(
    workflowId: string,
    step: MultiReviewStepKind,
    knownSourceToken?: string,
    probe = false,
  ): Promise<MultiReviewStepTranscript> {
    return readMultiReviewStepTranscript(
      this.stepTranscriptHost(probe),
      workflowId,
      step,
      knownSourceToken,
    );
  }

  async stepToolDetails(
    workflowId: string,
    step: MultiReviewStepKind,
    detailRef: string,
  ): Promise<NativeAgentToolDetails> {
    return readMultiReviewStepToolDetails(this.stepTranscriptHost(), workflowId, step, detailRef);
  }

  private stepTranscriptHost(probe = false): StepTranscriptHost {
    return {
      ...(this.options.onTranscriptHint
        ? {
            shareRead: (workflow, step, session, token, read) =>
              this.sharedTranscripts.read(
                {
                  environmentId: workflow.environmentId,
                  agent: session.agent,
                  providerSessionId: session.providerSessionId,
                  view: JSON.stringify(["step", workflow.id, step, session.status]),
                },
                token,
                probe,
                read,
              ),
          }
        : {}),
      loadWorkflow: async (id) => {
        const record = await this.storage.getMultiReviewWorkflow(id);
        if (!record || !isMultiReviewWorkflow(record.snapshot)) {
          throw new Error(`Multi review workflow not found: ${id}`);
        }
        return record.snapshot;
      },
      // A read holds the provider like a reviewer read does, and never
      // registers the session: an interactive Address Findings belongs to its native tab.
      withProvider: async (workflow, session, read) => {
        const key = this.providerKey(workflow, session);
        this.providerReaders.set(key, (this.providerReaders.get(key) ?? 0) + 1);
        try {
          const provider = await this.providerInstance(workflow, session);
          const release = retainProvider(provider);
          try {
            return await read(provider);
          } finally {
            release();
          }
        } finally {
          await this.releaseProviderReaderByKey(key);
        }
      },
      recordRead: (read, elapsedMs) =>
        recordEfficiency(this.options.efficiency, {
          owner: "multi-review",
          operation: read.kind === "unchanged" ? "transcript.ui_unchanged" : "transcript.ui_read",
          phase: "ui",
          bytes: read.kind === "snapshot" ? read.bytes : 0,
          elapsedMs,
        }),
    };
  }

  /**
   * Where `report_finding` calls land: the agent tools server lists the tool
   * for a reviewer attempt this accepts, and hands each call to it.
   */
  /** The transcript behind a reviewer's worker address, or null when it names no reviewer. */
  async workerTranscript(input: {
    environmentId: string;
    tabId: string;
    limit?: number;
  }): Promise<Record<string, unknown> | null> {
    const located = await this.workerMail.locate(input.environmentId, input.tabId);
    if (!located) return null;
    const read = await this.reviewerTranscript(located.workflow.id, located.reviewer.id);
    const limit = Math.min(200, Math.max(1, Math.trunc(input.limit ?? 50)));
    const messages = Array.isArray(read.messages) ? read.messages : [];
    return {
      environmentId: input.environmentId,
      tabId: input.tabId,
      workflowId: located.workflow.id,
      worker: multiReviewWorkers(located.workflow).find((w) => w.address === input.tabId),
      agent: located.reviewer.agent,
      messages: messages.slice(-limit),
    };
  }

  /** Bound by the backend once agent mail exists. */
  setWorkerMailbox(mailbox: PipelineWorkerMailbox | null): void {
    this.workerMailbox = mailbox;
  }

  /**
   * Hands a reviewer the mail queued for it as its next turn, before its result
   * is accepted, with a fresh result key: the turn it just ended could not have
   * taken the mail into account. True when a turn was queued.
   */
  private async prepareReviewerWorkerMail(
    workflow: MultiReviewWorkflow,
    token: string,
    reviewer: MultiReviewWorkflow["reviewers"][number],
  ): Promise<boolean> {
    const mailbox = this.workerMailbox;
    if (!mailbox || !reviewer.sessionKey) return false;
    const tabId = pipelineWorkerTabId(reviewer.sessionKey);
    const requestId = randomUUID();
    const claim = await mailbox.claim(workflow.environmentId, tabId, requestId);
    if (!claim) return false;
    if (claim.text.length > 131_072) {
      await mailbox.settle(workflow.environmentId, tabId, claim.messageIds, "returned");
      return false;
    }
    const oldRequestId = reviewer.requestId;
    reviewer.requestId = requestId;
    reviewer.continuationPrompt = claim.text;
    delete reviewer.schemaRepairPrompt;
    delete reviewer.idleResultPolls;
    reviewer.resultSubmission = reviewer.resultTransport === "tool-v1" ? "preparing" : undefined;
    reviewer.dispatchState = "prepared";
    try {
      await this.save(workflow, token);
    } catch (error) {
      await mailbox.settle(workflow.environmentId, tabId, claim.messageIds, "returned");
      throw error;
    }
    await mailbox.settle(workflow.environmentId, tabId, claim.messageIds, "accepted");
    if (oldRequestId && reviewer.resultTransport === "tool-v1") {
      await this.options.workflowResults?.close(oldRequestId, "superseded");
    }
    return true;
  }

  provisionalFindingSink(): ProvisionalFindingSink {
    return this.provisionalFindings;
  }

  /** The body behind one reviewer row's deferred `detailRef`, from its own session. */
  async reviewerToolDetails(
    workflowId: string,
    reviewerId: string,
    detailRef: string,
  ): Promise<NativeAgentToolDetails> {
    const record = await this.storage.getMultiReviewWorkflow(workflowId);
    if (!record || !isMultiReviewWorkflow(record.snapshot)) {
      throw new Error(`Multi review workflow not found: ${workflowId}`);
    }
    const workflow = record.snapshot;
    const reviewer = workflow.reviewers.find((entry) => entry.id === reviewerId);
    if (!reviewer?.providerSessionId) {
      throw new Error("Reviewer tool details are no longer available");
    }
    const key = this.providerKey(workflow, reviewer);
    this.providerReaders.set(key, (this.providerReaders.get(key) ?? 0) + 1);
    try {
      const provider = await this.providerInstance(workflow, reviewer);
      return await readReviewerToolDetails(provider, reviewer.providerSessionId, detailRef);
    } finally {
      await this.releaseProviderReaderByKey(key);
    }
  }

  /**
   * Reviewer history before `before` (a transcript `historyCursor` or a page's
   * `nextCursor`), read from the reviewer's current provider session. A
   * restarted reviewer or rewritten history answers `expired`, never an empty
   * page, so the tab re-reads instead of stitching two histories.
   */
  async reviewerHistoryPage(
    workflowId: string,
    reviewerId: string,
    before: string,
    options: { limit?: number; targetBytes?: number } = {},
  ): Promise<MultiReviewReviewerHistoryPage> {
    const loadReviewer = async () => {
      const record = await this.storage.getMultiReviewWorkflow(workflowId);
      if (!record || !isMultiReviewWorkflow(record.snapshot)) {
        throw new Error(`Multi review workflow not found: ${workflowId}`);
      }
      const workflow = record.snapshot;
      const reviewer = workflow.reviewers.find((entry) => entry.id === reviewerId);
      if (!reviewer) throw new Error(`Multi review reviewer not found: ${reviewerId}`);
      return { workflow, reviewer };
    };
    const { workflow, reviewer } = await loadReviewer();
    const readSessionId = reviewer.providerSessionId;
    if (!readSessionId) return { status: "expired", reason: "session-replaced" };
    const key = this.providerKey(workflow, reviewer);
    this.providerReaders.set(key, (this.providerReaders.get(key) ?? 0) + 1);
    let page: Awaited<ReturnType<typeof readReviewerHistoryPage>>;
    try {
      const provider = await this.providerInstance(workflow, reviewer);
      provider.registerSession?.(readSessionId, {
        origin: "automated-review",
        interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
        phase: "review",
        workflowId: workflow.id,
        provider: reviewer.agent,
        fence: reviewer.sessionKey,
      });
      const started = Date.now();
      const release = retainProvider(provider);
      try {
        page = await readReviewerHistoryPage(
          provider,
          {
            sessionKey: reviewerHistoryKey(workflow.id, reviewer.id),
            providerSessionId: readSessionId,
          },
          before,
          options,
        );
      } finally {
        release();
      }
      recordEfficiency(this.options.efficiency, {
        owner: "multi-review",
        operation:
          page.kind === "page" && page.fallback
            ? "transcript.ui_history_fallback"
            : "transcript.ui_history_page",
        phase: "ui",
        bytes: page.kind === "page" ? page.bytes : 0,
        elapsedMs: Date.now() - started,
      });
    } finally {
      await this.releaseProviderReaderByKey(key);
    }
    // A restart during the read makes this page another session's history.
    const current = await loadReviewer();
    if (current.reviewer.providerSessionId !== readSessionId) {
      return { status: "expired", reason: "session-replaced" };
    }
    if (page.kind === "expired") return { status: "expired", reason: page.reason };
    return {
      status: "page",
      messages: this.transcriptArtifacts.place(
        workflow.environmentId,
        reviewer.sessionKey ?? reviewerSessionKey(workflow.id, reviewer.id),
        page.messages,
      ),
      historyEpoch: page.historyEpoch,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      complete: page.complete,
      truncated: page.truncated,
    };
  }

  async start(
    input: StartMultiReviewInput,
    reservedWorkflowId?: string,
    /** The mode of the project a command node started this review for; else this node's settings. */
    requestedTestCoverage?: ReviewTestCoverageMode,
    /** When that project runs its tests; else this node's settings. */
    requestedTestOrder?: PipelineTestOrder,
  ): Promise<MultiReviewWorkflow> {
    if (!isStartMultiReviewInput(input)) throw new Error("Invalid multi review start request");
    // Reviews deliver structured results, which Antigravity has not been
    // qualified for (`PIPELINE_UNQUALIFIED_AGENTS`).
    const unqualified = [
      ...input.reviewers,
      ...(input.reviewModel ? [input.reviewModel] : []),
      input.addressFindingsModel,
    ].find((selection) => !isPipelineQualifiedAgent(selection.agent));
    if (unqualified) {
      throw new Error(
        `${AGENT_PLATFORM_LABELS[unqualified.agent]} cannot run Multi Review yet: its structured results have not been qualified. Choose another agent.`,
      );
    }
    const environment = await this.storage.getEnvironment(input.environmentId);
    if (
      !environment ||
      environment.projectId !== input.projectId ||
      environment.deletionRequestedAt
    ) {
      throw new Error("The review environment is unavailable");
    }
    const reviewWorktreeSnapshot = await this.captureReviewWorktreeSnapshot(input.environmentId);
    const config = await this.storage.loadConfig();
    const repository = config.repositories[input.projectId] ?? {};
    const readCatalog = this.catalogReaderFor(input.environmentId);
    const configureSelection = (selection: MultiReviewModelSelection) =>
      this.configuredSelection(selection, environment, config, repository, readCatalog);
    const [reviewers, reviewModelSelection, addressFindingsModel] = await Promise.all([
      Promise.all(input.reviewers.map(configureSelection)),
      input.reviewModel ? configureSelection(input.reviewModel) : undefined,
      configureSelection(input.addressFindingsModel),
    ]);
    // Coordinator and MCP starts bypass the launcher's duplicate warning, so
    // the count is measured here too. It is advisory: duplicates stay valid.
    recordEfficiency(this.options.efficiency, {
      owner: "multi-review",
      operation: "launch.duplicate_reviewers",
      reviewers: reviewers.length,
      count: multiReviewDuplicateReviewerCount(reviewers),
    });
    const timestamp = nowIso();
    const workflowId = reservedWorkflowId ?? randomUUID();
    const graphEngine = await this.graphEngineFor(input);
    const workflow: MultiReviewWorkflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      // Complete actions reserve this identity durably before any launch I/O.
      id: workflowId,
      // The graph runtime runs it (item 301); the first pass launches the run.
      ...(graphEngine
        ? { engine: "graph" as const, graphRun: { runId: multiReviewGraphRunId(workflowId) } }
        : {}),
      environmentId: input.environmentId,
      projectId: input.projectId,
      targetBranch: input.targetBranch,
      autoAddressFindings: input.autoAddressFindings ?? false,
      ...(input.autoPr ? { autoPr: true } : {}),
      ...(input.reviewInstruction ? { reviewInstruction: input.reviewInstruction } : {}),
      // Taken once: every reviewer, retry and consolidation reads the record.
      ...((requestedTestCoverage ?? resolveReviewTestCoverageMode(config.global, repository)) ===
      "lenient"
        ? { reviewTestCoverage: "lenient" as const }
        : {}),
      // Taken once too: a changed setting never moves a running review.
      ...((requestedTestOrder ?? resolvePipelineTestOrder(repository)) === "after-fixes"
        ? { testing: newMultiReviewTesting() }
        : {}),
      // A reviewer's lens is the text the launcher copied in; the record keeps
      // it, so editing the preset it came from never changes this review.
      reviewers: reviewers.map(({ lens, ...selection }) => ({
        id: randomUUID(),
        ...selection,
        ...reviewLensField(lens),
        status: "pending" as const,
      })),
      ...(reviewModelSelection ? { reviewModel: reviewModelSelection } : {}),
      addressFindingsModel,
      reviewWorktreeSnapshot,
      phase: "preparing",
      createdAt: timestamp,
      updatedAt: timestamp,
      backendRevision: 0,
    };
    const saved = await this.storage.createMultiReviewWorkflowIfNoActive(
      workflow.id,
      workflow.environmentId,
      MULTI_REVIEW_WORKFLOW_VERSION,
      workflow,
    );
    if (!saved) {
      throw new Error(multiReviewStartRefusal(await this.activePhases(workflow.environmentId)));
    }
    workflow.backendRevision = saved.revision;
    await this.syncWorkflowActivity(workflow);
    void this.advanceNow(workflow.id);
    return workflow;
  }

  /** The phases of the environment's active workflows, for a refused start's wording. */
  private async activePhases(environmentId: string): Promise<MultiReviewPhase[]> {
    const stored = await this.storage.listMultiReviewWorkflows(environmentId).catch(() => []);
    return stored.flatMap((record) =>
      isMultiReviewWorkflow(record.snapshot) && !isMultiReviewTerminalPhase(record.snapshot.phase)
        ? [record.snapshot.phase]
        : [],
    );
  }

  /**
   * Whether this start runs on the graph runtime (item 301): the setting or
   * its override selects it and the graph services are wired. The review
   * instruction becomes the run's `markdown@1` input; one past that type's
   * budget refuses the start (never a silent switch to bespoke).
   */
  private async graphEngineFor(input: StartMultiReviewInput): Promise<boolean> {
    const graph = this.options.graph;
    if (!graph || (await graph.engine()) !== "graph") return false;
    if (!graph.runtime()) {
      log.warn("graph-engine.unavailable");
      return false;
    }
    const problem = multiReviewGraphInstructionProblem(input.reviewInstruction);
    if (problem) throw new MultiReviewGraphEngineError(problem);
    return true;
  }

  /**
   * Refuses a bespoke step control on a graph-engine review (item 301): its
   * steps are graph activations, controlled from the graph run view. Once
   * the run settles, the manual Address Findings (`allowSettled`) works as on any
   * review, and so do the controls of the Address Findings and Test steps of a
   * review that tests after its fixes, which the service runs itself.
   */
  private async assertBespokeControl(
    workflowId: string,
    action: string,
    allowSettled: boolean | ((workflow: MultiReviewWorkflow) => boolean) = false,
  ): Promise<void> {
    const record = await this.storage.getMultiReviewWorkflow(workflowId);
    if (!record || !isMultiReviewWorkflow(record.snapshot)) return;
    const workflow = record.snapshot;
    if (workflow.engine !== "graph") return;
    const allowed = typeof allowSettled === "function" ? allowSettled(workflow) : allowSettled;
    if (allowed && workflow.graphRun?.settled) return;
    const run = workflow.graphRun?.runId ?? "unknown";
    throw new MultiReviewGraphEngineError(
      allowSettled === true
        ? `This Multi Review runs on the graph runtime and its run ${run} has not ended; ${action} waits until it has`
        : `This Multi Review runs on the graph runtime, so ${action} is done from the view of its graph run ${run}`,
    );
  }

  async address(workflowId: string): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(workflowId, "starting its Address Findings", true);
    return this.withLock(workflowId, async () => {
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      try {
        // `address_multi_review` also owns the durable native-agent dispatch. If
        // that second half was interrupted, repeating the command must resume it
        // without trying to transition the already-interactive workflow again.
        if (workflow.phase === "interactive" && workflow.addressPromptPending === true) {
          this.addressFindingsDispatchRetryAt.delete(workflow.id);
          this.foregroundAddressFindingsDispatches.add(workflow.id);
          void this.advanceNow(workflow.id);
          return workflow;
        }
        // Tests that do not pass give the same conversation new work. Queueing it
        // clears the outcome, so a transport retry finds nothing left to start.
        const repairsTests =
          workflow.testing?.outcome === "blocked" &&
          (workflow.phase === "interactive" ||
            (workflow.phase === "ready" && consolidatedReportIsClean(workflow)));
        // The durable handoff already ran. A transport retry must not send a
        // second Address Findings turn or report a successful handoff as a validation error.
        if (workflow.phase === "interactive" && !repairsTests) return workflow;
        if (!repairsTests && (workflow.phase !== "ready" || !workflow.consolidatedReport)) {
          throw new Error("The consolidated review is not ready to address");
        }
        // Persist the user's intent before any provider I/O. The backend
        // supervisor adopts the idle consolidation session and dispatches the
        // prompt from `advance`; a renderer can disappear immediately after this
        // save without delaying or losing the work.
        const preExisting = await this.addressFindingsPreExistingFailures();
        if (repairsTests) queueTestRepair(workflow, preExisting);
        else if (workflow.testing && workflow.addressFindingsLaunch) {
          // It ran before and was skipped: the same request id would be a duplicate.
          workflow.addressFindingsLaunch = { kind: "default" };
          queueRestartedAddressFindings(workflow, preExisting);
        } else queueDefaultAddressFindings(workflow, preExisting);
        const saved = await this.save(workflow, token);
        this.addressFindingsDispatchRetryAt.delete(workflow.id);
        this.foregroundAddressFindingsDispatches.add(workflow.id);
        void this.advanceNow(workflow.id);
        return saved;
      } finally {
        // This method owns a short-lived transition/dispatch claim. Every exit
        // path must release it, including validation and already-complete errors,
        // or a rejected retry fences out subsequent controllers until expiry.
        await this.release(workflow, token);
      }
    });
  }

  async customAddressFindings(
    input: StartMultiReviewCustomAddressFindingsInput,
  ): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(input.workflowId, "starting its Address Findings", true);
    return this.withLock(input.workflowId, async () => {
      const controlled = await this.loadControlled(input.workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${input.workflowId}`);
      const { workflow, token } = controlled;
      try {
        const instruction = input.instruction.trim();
        if (
          workflow.phase === "interactive" &&
          workflow.addressPromptPending === true &&
          workflow.customAddressFindingsInstruction === instruction &&
          workflow.customAddressFindingsModel?.agent === input.addressFindingsModel.agent &&
          workflow.customAddressFindingsModel.model === input.addressFindingsModel.model &&
          workflow.customAddressFindingsModel.reasoningEffort ===
            input.addressFindingsModel.reasoningEffort
        ) {
          this.addressFindingsDispatchRetryAt.delete(workflow.id);
          this.foregroundAddressFindingsDispatches.add(workflow.id);
          void this.advanceNow(workflow.id);
          return workflow;
        }
        if (workflow.phase !== "ready" || !workflow.consolidatedReport) {
          throw new Error("The consolidated review is not ready for a custom Address Findings");
        }
        // Persist the complete launch intent before creating a provider session
        // or publishing its tab. The supervisor can resume every later step
        // after a renderer unmount or a backend restart.
        workflow.phase = "interactive";
        const launchId = randomUUID();
        workflow.addressSessionKey = `multi-review:${workflow.id}:interactive:${launchId}`;
        workflow.addressRequestId = `multi-review-address:${workflow.id}:${launchId}`;
        workflow.addressTabId = `multi-review-fix:${workflow.id}:${launchId}`;
        workflow.customAddressFindingsInstruction = instruction;
        const environment = await this.storage.getEnvironment(workflow.environmentId);
        if (!environment) throw new Error("Review environment no longer exists");
        const config = await this.storage.loadConfig();
        const repository = config.repositories[workflow.projectId] ?? {};
        workflow.customAddressFindingsModel = await this.configuredSelection(
          input.addressFindingsModel,
          environment,
          config,
          repository,
          this.catalogReaderFor(workflow.environmentId),
        );
        workflow.addressFindingsLaunch = {
          kind: "custom",
          instruction,
          model: workflow.customAddressFindingsModel,
        };
        recordAddressFindingsPreExistingFailures(
          workflow,
          workflow.addressRequestId,
          addressFindingsPreExistingFailurePolicy(config.global),
        );
        supersedePendingAutoPr(workflow);
        noteAddressFindingsQueued(workflow);
        workflow.addressPromptPending = true;
        workflow.addressPromptAttempts = 0;
        delete workflow.presentationError;
        delete workflow.activeRequest;
        delete workflow.error;
        const saved = await this.save(workflow, token);
        this.addressFindingsDispatchRetryAt.delete(workflow.id);
        this.foregroundAddressFindingsDispatches.add(workflow.id);
        void this.advanceNow(workflow.id);
        return saved;
      } finally {
        await this.release(workflow, token);
      }
    });
  }

  /**
   * Starts the Test step without fixing anything: the findings are accepted as
   * they are, or an ended step runs again. `all` repeats passed tests too;
   * otherwise only tests without a result that still holds run.
   */
  async runTests(workflowId: string, all: boolean): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(workflowId, "running its tests", true);
    return this.withLock(workflowId, async () => {
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      let handedToSupervisor = false;
      try {
        if (!workflow.testing) {
          throw new Error(
            "This Multi Review ran full validation before its reviewers, so it has no Test step",
          );
        }
        if (isMultiReviewTestStep(workflow) && workflow.phase === "preparing") {
          handedToSupervisor = true;
          void this.advanceNow(workflowId);
          return workflow;
        }
        if (!canRunMultiReviewTests(workflow)) {
          throw new Error("The tests can run once the review and its Address Findings have ended");
        }
        startTestStepForUser(workflow, all);
        const saved = await this.save(workflow, token);
        handedToSupervisor = true;
        void this.advanceNow(workflowId);
        return saved;
      } finally {
        if (!handedToSupervisor) await this.release(workflow, token);
      }
    });
  }

  async recoverAddressFindingsSession(
    environmentId: string,
    replacement: MultiReviewAddressFindingsSessionReplacement,
  ): Promise<MultiReviewWorkflow> {
    if (!this.options.recoverAddressFindingsSession) {
      throw new Error("Multi Review Address Findings session recovery is unavailable");
    }
    const records = await this.storage.listMultiReviewWorkflows(environmentId);
    const candidate = records
      .map((record) => record.snapshot)
      .find(
        (workflow) =>
          isMultiReviewWorkflow(workflow) &&
          workflow.phase === "interactive" &&
          (workflow.addressFindingsSession?.providerSessionId ===
            replacement.expectedProviderSessionId ||
            workflow.addressFindingsSession?.providerSessionId ===
              replacement.replacementProviderSessionId) &&
          (workflow.addressFindingsTabId ??
            workflow.addressTabId ??
            `multi-review-fix:${workflow.id}`) === replacement.tabId,
      );
    if (!candidate || !isMultiReviewWorkflow(candidate)) {
      throw new Error(
        "The Multi Review workflow for this Address Findings tab is no longer available",
      );
    }
    return this.withLock(candidate.id, async () => {
      const controlled = await this.loadControlled(candidate.id);
      if (!controlled) throw new Error(`Multi review workflow not found: ${candidate.id}`);
      const { workflow, token } = controlled;
      try {
        if (
          workflow.addressFindingsSession?.providerSessionId ===
          replacement.replacementProviderSessionId
        ) {
          return workflow;
        }
        const recovered = await this.options.recoverAddressFindingsSession!(
          workflow,
          replacement,
          addressFindingsRepairs.get(workflow)?.policy ?? "excuse",
        );
        await this.assertFence(workflow.id, token);
        this.pollGate.clearPrefix(`${workflow.id}\0fix\0`);
        supersedePendingAutoPr(workflow);
        this.autoPrRetryAt.delete(workflow.id);
        this.addressFindingsOutcomePolls.delete(workflow.id);
        // Its turn starts over, so what the Test step decided about it is gone.
        noteAddressFindingsQueued(workflow);
        workflow.addressFindingsSession = recovered.addressFindingsSession;
        workflow.addressFindingsSession.status = "running";
        workflow.addressFindingsSession.startedAt = nowIso();
        delete workflow.addressFindingsSession.tokenCount;
        delete workflow.addressFindingsSession.completedAt;
        delete workflow.addressFindingsSession.idleResultPolls;
        delete workflow.addressFindingsSession.observedRunning;
        delete workflow.addressFindingsSession.usageFinalizationPolls;
        workflow.addressFindingsSessionKey = recovered.addressFindingsSession.sessionKey;
        beginStepRuntime(workflow, "address-findings", workflow.addressFindingsSession);
        if (workflow.stepRuntimes?.["address-findings"]) {
          workflow.stepRuntimes["address-findings"].tokenBaseline = 0;
        }
        workflow.addressFindingsTabId = recovered.tabId;
        workflow.presentationError = MULTI_REVIEW_REPLACED_ADDRESS_FINDINGS_SESSION_NOTICE;
        delete workflow.error;
        this.progress.forget(replacement.expectedProviderSessionId);
        return await this.save(workflow, token);
      } finally {
        await this.release(workflow, token);
      }
    });
  }

  async retry(workflowId: string): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(
      workflowId,
      "retrying",
      (workflow) =>
        workflow.testing !== undefined &&
        (workflow.phase !== "failed" || multiReviewFailedAfterReport(workflow)),
    );
    return this.withLock(workflowId, async () => {
      // An explicit restart starts a new admission generation.
      this.evidencePermits.invalidate(workflowId);
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      if (workflow.phase !== "failed") return workflow;
      if (isMultiReviewTestStep(workflow)) {
        // Only the Test step failed: the review and its fixes stand.
        retryTestStep(workflow);
        workflow.phase = "preparing";
        delete workflow.error;
        const saved = await this.save(workflow, token);
        void this.advanceNow(workflowId);
        return saved;
      }
      if (multiReviewFailedAfterReport(workflow)) {
        // Only Address Findings failed: the report stands, so that turn runs again.
        this.pollGate.clearPrefix(`${workflow.id}\0fix\0`);
        this.addressFindingsDispatchRetryAt.delete(workflow.id);
        const preExisting = await this.addressFindingsPreExistingFailures();
        if (workflow.testing?.repairRequested) queueTestRepair(workflow, preExisting);
        else queueRestartedAddressFindings(workflow, preExisting);
        const saved = await this.save(workflow, token);
        await this.release(workflow, token);
        void this.advanceNow(workflowId);
        return saved;
      }
      await this.cancelDisputedCheckRerun(workflow);
      this.pollGate.clearPrefix(`${workflow.id}\0`);
      // A stale immutable package is unusable and requires a full preparation
      // reset. Live-worktree drift on a legacy/no-package review is advisory:
      // completed reports remain useful (with the drift limitation attached),
      // so an unrelated later failure must take the targeted retry path below.
      if (workflow.reviewSnapshotStale === true && workflow.reviewPackage) {
        for (const reviewer of workflow.reviewers) {
          await this.abandonSession(workflow, reviewer, reviewer.providerSessionId);
          if (reviewer.providerSessionId) this.progress.forget(reviewer.providerSessionId);
          reviewer.status = "pending";
          delete reviewer.error;
          delete reviewer.startFailed;
          delete reviewer.providerRetryAfterMs;
          delete reviewer.report;
          dropProvisionalFindings(reviewer);
          delete reviewer.providerSessionId;
          delete reviewer.agentStarted;
          reviewer.sessionKey = rotatedSessionKey(reviewerSessionKey(workflow.id, reviewer.id));
          delete reviewer.requestId;
          delete reviewer.dispatchState;
          delete reviewer.schemaRepairAttempts;
          delete reviewer.resultReminderSent;
          delete reviewer.restartContinuationSent;
          delete reviewer.usageLimitResends;
          delete reviewer.schemaRepairPrompt;
          delete reviewer.idleResultPolls;
          delete reviewer.progressAt;
          delete reviewer.progressDigest;
          delete reviewer.stalledSince;
          delete reviewer.tokenCount;
          delete reviewer.cacheReadTokens;
          delete reviewer.usageFinalizationPolls;
          delete reviewer.commandSandboxOff;
          delete reviewer.startedAt;
          delete reviewer.completedAt;
        }
        const staleReviewSession = reviewSession(workflow);
        await this.abandonSession(
          workflow,
          staleReviewSession ?? preparationModel(workflow),
          staleReviewSession?.providerSessionId,
        );
        if (staleReviewSession) this.progress.forget(staleReviewSession.providerSessionId);
        if (workflow.reviewModel && workflow.addressFindingsSession) {
          await this.abandonSession(
            workflow,
            workflow.addressFindingsModel,
            workflow.addressFindingsSession.providerSessionId,
          );
          this.progress.forget(workflow.addressFindingsSession.providerSessionId);
          delete workflow.addressFindingsSession;
          workflow.addressFindingsSessionKey = rotatedSessionKey(
            addressFindingsSessionKey(workflow.id),
          );
        }
        workflow.phase = "preparing";
        resetTestStep(workflow, "prepare");
        delete workflow.reviewPackage;
        delete workflow.validationRun;
        delete workflow.validationStopRequested;
        delete workflow.stepRuntimes;
        delete workflow.reviewSnapshotStale;
        clearReviewSession(workflow);
        delete workflow.activeRequest;
        delete workflow.consolidatedReport;
        delete workflow.consolidationOverlap;
        delete workflow.addressFindingsResult;
        delete workflow.addressPromptPending;
        delete workflow.addressPromptAttempts;
        clearPendingAddressFindingsIdentity(workflow);
        delete workflow.customAddressFindingsInstruction;
        delete workflow.customAddressFindingsModel;
        delete workflow.presentationError;
      } else if (
        workflow.activeRequest?.kind === "prepare" ||
        (!workflow.reviewPackage &&
          workflow.reviewers.every((reviewer) => reviewer.status === "pending"))
      ) {
        await this.abandonSession(
          workflow,
          reviewSession(workflow) ?? preparationModel(workflow),
          reviewSession(workflow)?.providerSessionId,
        );
        if (workflow.validationRun) {
          await this.invoke("cancel_review_validation", {
            environmentId: workflow.environmentId,
            run: workflow.validationRun,
          });
          delete workflow.validationRun;
        }
        delete workflow.validationStopRequested;
        workflow.phase = "preparing";
        resetTestStep(workflow, "prepare");
        delete workflow.stepRuntimes;
        clearReviewSession(workflow);
        delete workflow.activeRequest;
      } else {
        // Reviewer failures are independent, so a single pass can fail several of
        // them at once. Restoring only the first would consolidate from fewer
        // reviewers than the user asked for, without saying so.
        const failedReviewers = workflow.reviewers.filter(
          (reviewer, index) =>
            reviewer.status === "failed" ||
            (reviewer.status === "cancelled" &&
              index < (workflow.reviewPackage?.diffChunkCount ?? 0)),
        );
        const hasReport = workflow.reviewers.some(
          (reviewer) => reviewer.status === "completed" && reviewer.report !== undefined,
        );
        // With no surviving report there is nothing to consolidate, so retry
        // every failed or stopped reviewer. With surviving reports, also
        // restore stopped slots that own parts of the sealed diff.
        const restartable = hasReport
          ? failedReviewers
          : workflow.reviewers.filter(
              (reviewer) => reviewer.status === "failed" || reviewer.status === "cancelled",
            );
        if (restartable.length > 0) {
          for (const reviewer of restartable) {
            // Retrying allocates a fresh session, so the abandoned one must be
            // aborted while its id is still known. Clearing the id first would
            // leave a provider turn running that nothing can ever reach again.
            await this.abandonSession(workflow, reviewer, reviewer.providerSessionId);
            if (reviewer.providerSessionId) this.progress.forget(reviewer.providerSessionId);
            reviewer.status = "pending";
            delete reviewer.error;
            delete reviewer.startFailed;
            delete reviewer.providerRetryAfterMs;
            dropProvisionalFindings(reviewer);
            delete reviewer.providerSessionId;
            delete reviewer.agentStarted;
            reviewer.sessionKey = rotatedSessionKey(reviewerSessionKey(workflow.id, reviewer.id));
            delete reviewer.requestId;
            delete reviewer.dispatchState;
            delete reviewer.schemaRepairAttempts;
            delete reviewer.resultReminderSent;
            delete reviewer.restartContinuationSent;
            delete reviewer.usageLimitResends;
            delete reviewer.schemaRepairPrompt;
            delete reviewer.idleResultPolls;
            delete reviewer.progressAt;
            delete reviewer.progressDigest;
            delete reviewer.stalledSince;
            delete reviewer.tokenCount;
            delete reviewer.cacheReadTokens;
            delete reviewer.usageFinalizationPolls;
            delete reviewer.commandSandboxOff;
            delete reviewer.completedAt;
          }
          workflow.phase = "reviewing";
        } else if (workflow.consolidatedReport) {
          // With or without its session: Address Findings opens a new one from the
          // report, and consolidating again would replace the findings.
          workflow.phase = "ready";
          // A failed Address Findings may have superseded the clean report's pending PR.
          // Restoring that report restores its intent under the same request id.
          queueCleanReviewAutoPr(
            workflow,
            await this.cleanReviewValidationNeedsAttention(workflow),
          );
          const session = reviewSession(workflow);
          if (session) session.status = "idle";
          delete workflow.addressPromptPending;
          delete workflow.addressPromptAttempts;
          clearPendingAddressFindingsIdentity(workflow);
          delete workflow.presentationError;
          delete workflow.activeRequest;
        } else {
          await this.abandonSession(
            workflow,
            reviewSession(workflow) ?? consolidationModel(workflow),
            reviewSession(workflow)?.providerSessionId,
          );
          workflow.phase = "consolidating";
          // The retry runs on a fresh session, so consolidation's numbers start
          // again. Preparation already finished and keeps its own.
          delete workflow.stepRuntimes?.consolidate;
          delete workflow.stepRuntimes?.["address-findings"];
          clearReviewSession(workflow);
          delete workflow.activeRequest;
        }
      }
      delete workflow.error;
      const saved = await this.save(workflow, token);
      void this.advanceNow(workflowId);
      return saved;
    });
  }

  /**
   * Stop one reviewer without stopping the review.
   *
   * A single wedged reviewer otherwise holds the whole workflow in `reviewing`,
   * because the pass will not consolidate while any reviewer is still pending or
   * running. Stopping retires that reviewer as `cancelled`: the pass skips it,
   * consolidation runs from whatever the remaining reviewers produced, and the
   * Address Findings stage follows as usual.
   *
   * The abort is best-effort by design. The reason to stop a reviewer is that it
   * is unresponsive, so waiting for the provider to confirm the abort would
   * reproduce the stall this control exists to escape. Cancelling the whole
   * workflow keeps the strict path, where an unsettled session blocks the
   * transition.
   */
  async stopReviewer(workflowId: string, reviewerId: string): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(workflowId, "stopping a reviewer");
    return this.withLock(workflowId, async () => {
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      let handedToSupervisor = false;
      try {
        const reviewer = workflow.reviewers.find((entry) => entry.id === reviewerId);
        if (!reviewer) throw new Error(`Multi review reviewer not found: ${reviewerId}`);
        // Idempotent: a double click, or a reviewer that settled between the
        // render and the command, must not rewrite a finished result.
        if (reviewer.status !== "pending" && reviewer.status !== "running") return workflow;
        if (workflow.phase !== "reviewing") {
          throw new Error("A reviewer can only be stopped while review is running");
        }
        await this.retireReviewer(workflow, reviewer);
        const saved = await this.save(workflow, token);
        if (isSupervisedPhase(saved.phase)) {
          handedToSupervisor = true;
          // Re-enter immediately rather than waiting for the next tick: with this
          // reviewer out of the way the pass may already be able to consolidate.
          void this.advanceNow(workflowId);
        }
        return saved;
      } finally {
        // A stale/no-op command against a settled workflow is a short-lived
        // claim: a stop that arrives after `ready` must not resurrect a
        // renewable lease on a workflow the background supervisor no longer
        // visits. A supervised workflow keeps its claim, because `release` also
        // forgets every live progress clock and drops the workflow's provider
        // users — the reviewers still running are using both.
        if (!handedToSupervisor && !isSupervisedPhase(workflow.phase)) {
          await this.release(workflow, token);
        }
      }
    });
  }

  /** Ends one reviewer for good: a late submission from its turn is denied. */
  private async retireReviewer(
    workflow: MultiReviewWorkflow,
    reviewer: MultiReviewWorkflow["reviewers"][number],
  ): Promise<void> {
    await this.abandonSession(workflow, reviewer, reviewer.providerSessionId);
    if (reviewer.providerSessionId) this.progress.forget(reviewer.providerSessionId);
    if (
      reviewer.resultTransport === "tool-v1" &&
      reviewer.requestId &&
      !workflow.pendingResultConsumptions?.includes(reviewer.requestId)
    ) {
      await this.options.workflowResults?.close(reviewer.requestId, "superseded");
    }
    reviewer.status = "cancelled";
    reviewer.completedAt = nowIso();
    // The reviewers queued behind a stopped one move up.
    compactReviewerAdmissionQueue(workflow.reviewers);
    // The session id is kept so the read-only transcript stays reachable.
    delete reviewer.idleResultPolls;
    delete reviewer.stalledSince;
    delete reviewer.progressDigest;
    delete reviewer.schemaRepairPrompt;
    delete reviewer.dispatchState;
  }

  /**
   * Moves on without a step's result, as a build pipeline's Skip does.
   *
   * Skipping the review stops every reviewer still working, and consolidation
   * runs from the reports it has; with none, the stage fails as any panel without
   * reports does. Skipping Address Findings stops its turn and returns to `ready`
   * on the same report, without a pull request: only a finished Address Findings
   * authorizes one. Preparation and consolidation cannot be skipped, because
   * everything after them reads what they produce; validation has its own stop.
   */
  async skipStep(workflowId: string, step: MultiReviewSkippableStep): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(
      workflowId,
      "skipping a step",
      (workflow) => step === "address-findings" && workflow.testing !== undefined,
    );
    return this.withLock(workflowId, async () => {
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      let handedToSupervisor = false;
      try {
        if (step === "review") {
          if (workflow.phase !== "reviewing") throw new Error("The review is not running");
          for (const reviewer of workflow.reviewers) {
            if (reviewer.status === "pending" || reviewer.status === "running") {
              await this.retireReviewer(workflow, reviewer);
            }
          }
          const saved = await this.save(workflow, token);
          handedToSupervisor = true;
          void this.advanceNow(workflowId);
          return saved;
        }
        const running =
          workflow.phase === "addressing-findings" ||
          workflow.phase === "interactive" ||
          (workflow.phase === "paused" && workflow.pausedStep === "address-findings") ||
          // One that could not start leaves its report to accept or to test.
          (!isMultiReviewTestStep(workflow) && multiReviewFailedAfterReport(workflow));
        if (!running) throw new Error("Address Findings is not running");
        const errors = await this.stopStepForPause(workflow, token, "address-findings");
        if (errors.length > 0) {
          throw new Error(`Address Findings could not be stopped: ${errors.join("; ")}`);
        }
        supersedePendingAutoPr(workflow);
        this.autoPrRetryAt.delete(workflow.id);
        workflow.phase = "ready";
        delete workflow.pausedFromPhase;
        delete workflow.pausedStep;
        delete workflow.addressPromptPending;
        delete workflow.addressPromptAttempts;
        clearPendingAddressFindingsIdentity(workflow);
        delete workflow.addressFindingsResult;
        noteAddressFindingsSkipped(workflow);
        delete workflow.error;
        return await this.save(workflow, token);
      } finally {
        if (!handedToSupervisor && !isSupervisedPhase(workflow.phase))
          await this.release(workflow, token);
      }
    });
  }

  /**
   * What "Rewind code to here" on `step` would do: the commits it drops and why
   * it cannot run now, if it cannot. Reads only.
   */
  async previewCodeRewind(
    workflowId: string,
    step: MultiReviewRewindStep,
  ): Promise<BuildPipelineCodeRewindPreview> {
    const record = await this.storage.getMultiReviewWorkflow(workflowId);
    if (!record) throw new Error(`Multi review workflow not found: ${workflowId}`);
    const workflow = record.snapshot as MultiReviewWorkflow;
    const preview: BuildPipelineCodeRewindPreview = {
      pipelineId: workflowId,
      sessionKey: step,
      iteration: 0,
      commits: [],
      commitCount: 0,
    };
    const target = multiReviewRewindTarget(workflow, step);
    const blockers: string[] = [];
    const block = (reason: string | undefined) => {
      if (reason) blockers.push(reason);
    };
    block(multiReviewRewindStateBlocker(workflow));
    if (step === "address-findings" && !addressFindingsStepHasStarted(workflow))
      block("Address Findings has not started");
    if (step === "address-findings" && !workflow.consolidatedReport)
      block("Address Findings cannot restart without a consolidated report");
    if (step === "prepare" && !this.preparationHasStarted(workflow))
      block("Review package preparation has not started");
    if (workflow.pendingCodeRewind) block("A code rewind is pending recovery.");
    try {
      await this.assertRewindEnvironmentQuiet(workflow);
    } catch (error) {
      block(errorMessage(error));
    }
    if (workflow.engine === "graph") block("Rewind this review's code from its graph run.");
    const git = this.options.environmentGit;
    if (!git) block("Rewinding code is not available on this backend.");
    if (!target)
      block("This step's starting commit was not recorded, so its code cannot be rewound.");
    const environment = await this.storage.getEnvironment(workflow.environmentId);
    if (environment?.prUrl) {
      preview.pullRequest = { url: environment.prUrl, state: environment.prState ?? "unknown" };
    }
    if (environment?.prState === "merged") {
      block("This environment's pull request has been merged.");
    }
    if (target) {
      preview.targetCommit = target;
      const worktree = await probeReviewWorktree(
        (command, args) => this.invoke(command, args),
        workflow.environmentId,
      );
      if (worktree.status === "unknown") {
        block(`The worktree could not be read: ${worktree.reason}.`);
      } else {
        preview.head = worktree.head;
        if (worktree.status === "dirty") {
          preview.uncommittedPaths = worktree.paths.slice(0, MAX_CODE_REWIND_PREVIEW_PATHS);
          block(
            "The worktree has uncommitted changes, which a reset would destroy. Commit or discard them first.",
          );
        }
        if (git) {
          try {
            const inspection = await inspectCodeRewind(git, workflow.environmentId, target);
            Object.assign(preview, inspection);
            if (inspection.upstream && inspection.upstream.droppedCommits > 0) {
              block(
                `${inspection.upstream.ref} already has commits this would drop, and a Multi Review cannot force-push. Rewind from a build pipeline, or reset the branch by hand.`,
              );
            }
          } catch (error) {
            block(errorMessage(error));
          }
        }
      }
    }
    return blockers.length > 0 ? { ...preview, blocked: blockers[0] } : preview;
  }

  /**
   * Resets the worktree to the commit `step` started from and restarts that step.
   * Refused unless nothing is running, the worktree is clean, HEAD is still
   * `expectedHead`, the one the user's confirmed preview showed, and the upstream
   * has none of the dropped commits. The old tip stays at a backup ref.
   */
  async rewindCode(
    workflowId: string,
    step: MultiReviewRewindStep,
    expectedHead: string,
  ): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(workflowId, "rewinding code");
    const git = this.options.environmentGit;
    if (!git) throw new Error("Rewinding code is not available on this backend.");
    await this.withLock(workflowId, async () => {
      const preview = await this.previewCodeRewind(workflowId, step);
      if (preview.blocked) throw new Error(preview.blocked);
      if (preview.head !== expectedHead) {
        throw new Error(
          "The branch moved since the rewind was previewed. Review the commits it drops again.",
        );
      }
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error("Multi review workflow not found");
      const { workflow, token } = controlled;
      workflow.pendingCodeRewind = {
        step,
        from: expectedHead,
        to: preview.targetCommit!,
        backupRef: multiReviewRewindBackupRef(workflowId, randomUUID()),
      };
      await this.save(workflow, token);
      await this.completeCodeRewind(workflow);
    });
    return (await this.storage.getMultiReviewWorkflow(workflowId))!.snapshot as MultiReviewWorkflow;
  }

  /** The persisted intent survives reset and restart-publication failures. Called under the workflow lock. */
  private async completeCodeRewind(workflow: MultiReviewWorkflow): Promise<void> {
    const controlled = await this.loadControlled(workflow.id);
    if (!controlled) throw new ControllerFenceError();
    workflow = controlled.workflow;
    const intent = workflow.pendingCodeRewind!;
    if (intent.step === "prepare" && !this.preparationHasStarted(workflow))
      throw new Error("Review package preparation has not started");
    const blocker = multiReviewRewindStateBlocker(workflow);
    if (blocker) throw new Error(blocker);
    if (
      intent.step === "address-findings" &&
      (!addressFindingsStepHasStarted(workflow) || !workflow.consolidatedReport)
    )
      throw new Error("Address Findings is not eligible to restart");
    const git = this.options.environmentGit;
    if (!git) throw new Error("Rewinding code is not available on this backend.");
    await withWorkspaceCodeRewindReservation({
      fence: this.options.environmentFence ?? this.rewindFence,
      storage: this.storage,
      environmentId: workflow.environmentId,
      assertQuiet: () => this.assertRewindEnvironmentQuiet(workflow),
      run: async () => {
        await resetWorktreeToCommit(git, workflow.environmentId, intent);
        await this.restartStepLocked(workflow.id, intent.step);
      },
    });
  }

  private preparationHasStarted(workflow: MultiReviewWorkflow): boolean {
    return (
      workflow.stepRuntimes?.prepare !== undefined ||
      workflow.reviewPackage !== undefined ||
      workflow.validationRun !== undefined ||
      workflow.activeRequest?.kind === "prepare" ||
      workflow.phase === "preparing" ||
      workflow.reviewers.some(
        (reviewer) => reviewer.providerSessionId !== undefined || reviewer.report !== undefined,
      )
    );
  }

  private async assertRewindEnvironmentQuiet(workflow: MultiReviewWorkflow): Promise<void> {
    await assertNoOtherWorkflowWriting(this.storage, workflow.environmentId, {});
    for (const record of await this.storage.listMultiReviewWorkflows(workflow.environmentId)) {
      if (
        record.id !== workflow.id &&
        isMultiReviewWorkflow(record.snapshot) &&
        (hasWorkflowActivity(record.snapshot) || record.snapshot.pendingCodeRewind)
      ) {
        throw new Error("Another Multi Review may write to this environment.");
      }
    }
    await this.options.assertEnvironmentQuiescent?.(workflow.environmentId);
  }

  /** Stop the environment-owned validation process and continue with its partial evidence. */
  async stopValidation(workflowId: string): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(workflowId, "stopping validation", isMultiReviewTestStep);
    return this.withLock(workflowId, async () => {
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      let handedToSupervisor = false;
      try {
        if (
          workflow.phase !== "preparing" ||
          !workflow.validationRun ||
          (workflow.validationRun.status !== "planned" &&
            workflow.validationRun.status !== "running")
        ) {
          throw new Error("Validation can only be stopped while tests are running");
        }
        if (workflow.validationStopRequested === true) {
          handedToSupervisor = true;
          void this.advanceNow(workflowId);
          return workflow;
        }
        // Persist intent before touching the worker. If the backend restarts after
        // cancellation, the supervisor still knows that a cancelled run should be
        // packaged as partial evidence rather than failed or restarted.
        workflow.validationStopRequested = true;
        // Not after the pause that an unanswered status read asked for.
        forgetUnread(workflow.validationRun);
        const saved = await this.save(workflow, token);
        handedToSupervisor = true;
        void this.advanceNow(workflowId);
        return saved;
      } finally {
        // Guard failures and failed saves do not have a supervisor continuation
        // that can retire this claim. Do not leave their lease renewable forever.
        if (!handedToSupervisor) await this.release(workflow, token);
      }
    });
  }

  /**
   * Discard one reviewer's session and run that reviewer again from its original
   * prompt. A `model` is "Restart in…": the reviewer runs on it from now on.
   */
  async restartReviewer(
    workflowId: string,
    reviewerId: string,
    model?: MultiReviewModelSelection,
  ): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(workflowId, "restarting a reviewer");
    return this.withLock(workflowId, async () => {
      // An explicit restart starts a new admission generation.
      this.evidencePermits.invalidate(workflowId);
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      const phaseAtClaim = workflow.phase;
      let handedToSupervisor = false;
      try {
        const reviewer = workflow.reviewers.find((entry) => entry.id === reviewerId);
        if (!reviewer) throw new Error(`Multi review reviewer not found: ${reviewerId}`);
        if (workflow.activeRequest?.kind === "prepare") {
          throw new Error(
            "Retry Multi Review to finish preparing the review package before restarting reviewers",
          );
        }
        if (
          workflow.phase === "preparing" ||
          workflow.phase === "cancelling" ||
          workflow.phase === "cancelled"
        ) {
          throw new Error("This reviewer is not available to restart yet");
        }
        if (workflow.reviewSnapshotStale === true && workflow.reviewPackage) {
          throw new Error("Restart the full Multi Review to review the updated worktree snapshot");
        }
        const restartAddressFindingsAfterConsolidation = addressFindingsStepHasStarted(workflow);

        // Resolve the selection first: a refused model leaves the review untouched.
        let restartedModel: MultiReviewModelSelection | undefined;
        if (model) {
          const environment = await this.storage.getEnvironment(workflow.environmentId);
          if (!environment) throw new Error("Review environment no longer exists");
          const config = await this.storage.loadConfig();
          restartedModel = await this.configuredSelection(
            model,
            environment,
            config,
            config.repositories[workflow.projectId] ?? {},
            this.catalogReaderFor(workflow.environmentId),
          );
        }

        supersedePendingAutoPr(workflow);
        this.autoPrRetryAt.delete(workflow.id);
        if (workflow.testing) await this.testStep.stop(workflow);

        await this.cancelDisputedCheckRerun(workflow);
        await this.supersedeRestartedResults(workflow, [reviewer]);

        await this.abandonSession(workflow, reviewer, reviewer.providerSessionId);
        if (reviewer.providerSessionId) this.progress.forget(reviewer.providerSessionId);
        // Consolidation is derived from the reviewer reports. Once any input is
        // restarted, its session/result can no longer remain authoritative.
        const activeReviewSession = reviewSession(workflow);
        await this.abandonSession(
          workflow,
          activeReviewSession ?? consolidationModel(workflow),
          activeReviewSession?.providerSessionId,
        );
        if (activeReviewSession) this.progress.forget(activeReviewSession.providerSessionId);
        if (
          workflow.addressFindingsSession &&
          workflow.addressFindingsSession !== activeReviewSession
        ) {
          await this.abandonSession(
            workflow,
            workflow.addressFindingsSession,
            workflow.addressFindingsSession.providerSessionId,
          );
          this.progress.forget(workflow.addressFindingsSession.providerSessionId);
          delete workflow.addressFindingsSession;
          workflow.addressFindingsSessionKey = rotatedSessionKey(
            addressFindingsSessionKey(workflow.id),
          );
        }
        resetReviewerForRestart(workflow, reviewer);
        if (restartedModel) {
          reviewer.agent = restartedModel.agent;
          reviewer.model = restartedModel.model;
          if (restartedModel.reasoningEffort) {
            reviewer.reasoningEffort = restartedModel.reasoningEffort;
          } else delete reviewer.reasoningEffort;
          if (typeof restartedModel.fastMode === "boolean") {
            reviewer.fastMode = restartedModel.fastMode;
          } else delete reviewer.fastMode;
          delete reviewer.modelUnpinned;
          delete reviewer.modelSubstitution;
        }
        workflow.phase = "reviewing";
        clearReviewSession(workflow);
        delete workflow.activeRequest;
        delete workflow.consolidatedReport;
        delete workflow.consolidationOverlap;
        delete workflow.addressFindingsResult;
        resetTestStep(workflow, "later");
        delete workflow.stepRuntimes?.consolidate;
        delete workflow.stepRuntimes?.["address-findings"];
        delete workflow.addressPromptPending;
        delete workflow.addressPromptAttempts;
        clearPendingAddressFindingsIdentity(workflow);
        delete workflow.customAddressFindingsInstruction;
        delete workflow.customAddressFindingsModel;
        delete workflow.presentationError;
        workflow.restartAddressFindingsAfterConsolidation =
          restartAddressFindingsAfterConsolidation || undefined;
        delete workflow.error;
        const saved = await this.save(workflow, token);
        handedToSupervisor = true;
        void this.advanceNow(workflowId);
        return saved;
      } finally {
        if (!handedToSupervisor && !isSupervisedPhase(phaseAtClaim)) {
          await this.release(workflow, token);
        }
      }
    });
  }

  /** Restart a preparation, consolidation, or fix tile and every dependent step. */
  async restartStep(
    workflowId: string,
    kind: MultiReviewStepKind,
    model?: MultiReviewModelSelection,
  ): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(
      workflowId,
      "restarting a step",
      (workflow) => kind === "address-findings" && workflow.testing !== undefined,
    );
    return this.withLock(workflowId, () => this.restartStepLocked(workflowId, kind, model));
  }

  private async restartStepLocked(
    workflowId: string,
    kind: MultiReviewStepKind,
    model?: MultiReviewModelSelection,
  ): Promise<MultiReviewWorkflow> {
    // An explicit restart starts a new admission generation.
    this.evidencePermits.invalidate(workflowId);
    const controlled = await this.loadControlled(workflowId);
    if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
    const { workflow, token } = controlled;
    const phaseAtClaim = workflow.phase;
    let handedToSupervisor = false;
    try {
      if (workflow.phase === "cancelling" || workflow.phase === "cancelled") {
        throw new Error("A cancelled Multi Review cannot restart a step");
      }
      const packageStarted = this.preparationHasStarted(workflow);
      const consolidationStarted =
        workflow.stepRuntimes?.consolidate !== undefined ||
        workflow.consolidatedReport !== undefined ||
        workflow.activeRequest?.kind === "consolidate" ||
        workflow.phase === "consolidating";
      if (kind === "prepare" && !packageStarted) {
        throw new Error("Review package preparation has not started");
      }
      if (kind === "consolidate" && !consolidationStarted) {
        throw new Error("Consolidation has not started");
      }
      if (kind === "address-findings" && !addressFindingsStepHasStarted(workflow)) {
        throw new Error("Address Findings has not started");
      }
      if (
        kind === "consolidate" &&
        !workflow.reviewers.some((reviewer) => reviewer.report !== undefined)
      ) {
        throw new Error("Consolidation cannot restart without a reviewer report");
      }
      if (kind === "address-findings" && !workflow.consolidatedReport) {
        throw new Error("Address Findings cannot restart without a consolidated report");
      }

      // Snapshot capture can reject (unknown worktree, missing fingerprint,
      // or too many changed paths). Resolve it before closing result slots or
      // aborting provider sessions so a rejected command is a true no-op.
      const restartedReviewWorktreeSnapshot =
        kind === "prepare"
          ? await this.captureReviewWorktreeSnapshot(workflow.environmentId)
          : undefined;

      // Resolve provider-owned settings before abandoning any session. A
      // rejected model override must leave the current run untouched.
      let restartedModel: MultiReviewModelSelection | undefined;
      if (model) {
        const environment = await this.storage.getEnvironment(workflow.environmentId);
        if (!environment) throw new Error("Review environment no longer exists");
        const config = await this.storage.loadConfig();
        const repository = config.repositories[workflow.projectId] ?? {};
        restartedModel = await this.configuredSelection(
          model,
          environment,
          config,
          repository,
          this.catalogReaderFor(workflow.environmentId),
        );
      }

      const shouldReplayAddressFindings =
        kind !== "address-findings" && addressFindingsStepHasStarted(workflow);
      // Read before any session is abandoned; a relaunch takes the value now.
      const preExisting = await this.addressFindingsPreExistingFailures();
      const preserveSharedAddressFindingsSession =
        kind === "address-findings" &&
        restartedModel === undefined &&
        !workflow.reviewModel &&
        workflow.addressFindingsLaunch?.kind !== "custom";
      // A new preparation or consolidation invalidates Address Findings result that
      // authorized an undelivered PR launch.
      supersedePendingAutoPr(workflow);
      this.autoPrRetryAt.delete(workflow.id);
      if (workflow.testing) {
        await this.testStep.stop(workflow);
        resetTestStep(workflow, kind === "consolidate" ? "later" : kind);
        delete workflow.validationStopRequested;
      }
      await this.cancelDisputedCheckRerun(workflow);
      await this.supersedeRestartedResults(workflow, kind === "prepare" ? workflow.reviewers : []);
      const activeReviewSession = reviewSession(workflow);
      const abandonActiveReviewSession =
        kind !== "address-findings" ||
        (!workflow.reviewModel && !preserveSharedAddressFindingsSession);
      if (abandonActiveReviewSession) {
        await this.abandonSession(
          workflow,
          activeReviewSession ??
            (kind === "prepare" ? preparationModel(workflow) : consolidationModel(workflow)),
          activeReviewSession?.providerSessionId,
        );
        if (activeReviewSession) this.progress.forget(activeReviewSession.providerSessionId);
      }
      if (
        workflow.addressFindingsSession &&
        workflow.addressFindingsSession !== activeReviewSession
      ) {
        await this.abandonSession(
          workflow,
          workflow.addressFindingsSession,
          workflow.addressFindingsSession.providerSessionId,
        );
        this.progress.forget(workflow.addressFindingsSession.providerSessionId);
      }

      if (kind === "prepare") {
        if (
          workflow.validationRun &&
          (workflow.validationRun.status === "planned" ||
            workflow.validationRun.status === "running")
        ) {
          await this.invoke("cancel_review_validation", {
            environmentId: workflow.environmentId,
            run: workflow.validationRun,
          }).catch(() => undefined);
        }
        for (const reviewer of workflow.reviewers) {
          await this.abandonSession(workflow, reviewer, reviewer.providerSessionId);
          if (reviewer.providerSessionId) this.progress.forget(reviewer.providerSessionId);
          resetReviewerForRestart(workflow, reviewer);
        }
        workflow.reviewWorktreeSnapshot = restartedReviewWorktreeSnapshot!;
        workflow.phase = "preparing";
        delete workflow.reviewPackage;
        delete workflow.validationRun;
        delete workflow.validationStopRequested;
        delete workflow.stepRuntimes;
        delete workflow.reviewSnapshotStale;
        clearReviewSession(workflow);
      } else if (kind === "consolidate") {
        workflow.phase = "consolidating";
        delete workflow.stepRuntimes?.consolidate;
        delete workflow.stepRuntimes?.["address-findings"];
        clearReviewSession(workflow);
      } else {
        if (!preserveSharedAddressFindingsSession) {
          delete workflow.addressFindingsSession;
          workflow.addressFindingsSessionKey = rotatedSessionKey(
            addressFindingsSessionKey(workflow.id),
          );
        }
        delete workflow.stepRuntimes?.["address-findings"];
        if (restartedModel) {
          workflow.addressFindingsModel = restartedModel;
          if (workflow.addressFindingsLaunch?.kind === "custom") {
            workflow.addressFindingsLaunch = {
              ...workflow.addressFindingsLaunch,
              model: restartedModel,
            };
          }
        }
        queueRestartedAddressFindings(workflow, preExisting);
      }

      if (kind === "prepare" && restartedModel) {
        workflow.reviewModel = restartedModel;
        delete workflow.consolidationModel;
      } else if (kind === "consolidate" && restartedModel) {
        workflow.consolidationModel = restartedModel;
      }

      if (kind !== "address-findings") {
        if (workflow.reviewModel || workflow.consolidationModel) {
          delete workflow.addressFindingsSession;
          workflow.addressFindingsSessionKey = rotatedSessionKey(
            addressFindingsSessionKey(workflow.id),
          );
        }
        workflow.restartAddressFindingsAfterConsolidation =
          shouldReplayAddressFindings || undefined;
        delete workflow.consolidatedReport;
        delete workflow.consolidationOverlap;
      } else {
        delete workflow.restartAddressFindingsAfterConsolidation;
      }
      delete workflow.addressFindingsResult;
      delete workflow.activeRequest;
      delete workflow.pausedFromPhase;
      delete workflow.pausedStep;
      if (kind !== "address-findings") {
        delete workflow.addressPromptPending;
        delete workflow.addressPromptAttempts;
        clearPendingAddressFindingsIdentity(workflow);
        delete workflow.customAddressFindingsInstruction;
        delete workflow.customAddressFindingsModel;
        delete workflow.presentationError;
      }
      delete workflow.error;
      delete workflow.pendingCodeRewind;
      const saved = await this.save(workflow, token);
      if (!isSupervisedPhase(saved.phase)) await this.release(workflow, token);
      handedToSupervisor = true;
      void this.advanceNow(workflowId);
      return saved;
    } finally {
      if (!handedToSupervisor && !isSupervisedPhase(phaseAtClaim)) {
        await this.release(workflow, token);
      }
    }
  }

  /** Stop one active backend-owned step without discarding its provider conversation. */
  async pauseStep(workflowId: string, kind: MultiReviewStepKind): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(workflowId, "pausing a step", isMultiReviewTestStep);
    return this.withLock(workflowId, async () => {
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      try {
        const activeStep =
          workflow.phase === "paused" ? workflow.pausedStep : stepForPausablePhase(workflow.phase);
        if (activeStep !== kind) {
          throw new Error(`The ${stepModelLabel(kind)} step is not running`);
        }
        if (workflow.phase !== "paused") {
          workflow.pausedFromPhase = workflow.phase as MultiReviewPausablePhase;
          workflow.pausedStep = kind;
          workflow.phase = "paused";
        }
        // A person who pauses wants the tests to stop as well.
        forgetUnread(workflow.validationRun);
        const errors = await this.stopStepForPause(workflow, token, kind);
        if (errors.length > 0) {
          workflow.error =
            `Multi Review paused, but stopping the active work could not be confirmed: ${errors.join("; ")}`.slice(
              0,
              4_096,
            );
        } else {
          delete workflow.error;
        }
        return await this.save(workflow, token);
      } finally {
        await this.release(workflow, token);
      }
    });
  }

  /** Resume a paused step by dispatching a fresh request in its retained session. */
  async resumeStep(
    workflowId: string,
    kind: MultiReviewStepKind,
    /** Refuse one a person paused, also one paused since the caller read it. */
    keepUserPause = false,
  ): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(
      workflowId,
      "resuming a step",
      (workflow) => isMultiReviewTestStep(workflow) || multiReviewStoppedUnread(workflow),
    );
    return this.withLock(workflowId, async () => {
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      let handedToSupervisor = false;
      try {
        if (
          workflow.phase !== "paused" ||
          workflow.pausedStep !== kind ||
          !workflow.pausedFromPhase
        ) {
          throw new Error(`The ${stepModelLabel(kind)} step is not paused`);
        }
        if (keepUserPause && multiReviewPausedByUser(workflow)) {
          throw new Error("The user paused this review. Nothing was resumed.");
        }
        // Nobody stopped its tests, so there is nothing to stop before going on.
        const errors = multiReviewStoppedUnread(workflow)
          ? []
          : await this.stopStepForPause(workflow, token, kind);
        if (errors.length > 0) {
          workflow.error =
            `Multi Review remains paused because active work could not be stopped: ${errors.join("; ")}`.slice(
              0,
              4_096,
            );
          const saved = await this.save(workflow, token);
          return saved;
        }
        if (workflow.engine === "graph" && !isMultiReviewTestStep(workflow)) {
          // The run's own node asks again, and finds the test run in its journal.
          await this.resumeGraphRun(workflow);
        } else forgetUnread(workflow.validationRun);
        const resumedPhase = workflow.pausedFromPhase;
        delete workflow.pausedFromPhase;
        delete workflow.pausedStep;
        delete workflow.error;
        if (resumedPhase === "addressing-findings") {
          // Only a review saved by an older version pauses here: Address
          // Findings is interactive now and cannot be paused.
          const session = await this.resumableAddressFindingsSession(workflow, token);
          if (!session) {
            returnToReportWithoutSession(workflow);
            return await this.save(workflow, token);
          }
          // This phase is only valid with its request, so both are saved together.
          await this.beginStepRequest(
            workflow,
            session,
            "address-findings",
            workflow.addressFindingsModel.agent,
          );
        }
        workflow.phase = resumedPhase;
        const saved = await this.save(workflow, token);
        handedToSupervisor = true;
        void this.advanceNow(workflowId);
        return saved;
      } finally {
        if (!handedToSupervisor) await this.release(workflow, token);
      }
    });
  }

  /**
   * The session a paused structured Address Findings goes on in, or undefined
   * when it is proven gone. A provider that cannot be asked proves nothing: the
   * supervisor then meets the same fault and reports it.
   */
  private async resumableAddressFindingsSession(
    workflow: MultiReviewWorkflow,
    token: string,
  ): Promise<MultiReviewAddressFindingsSession | undefined> {
    const session = workflow.addressFindingsSession;
    if (!session) return undefined;
    try {
      const provider = await this.provider(workflow, session);
      const { status } = await readProviderStatus(provider, session.providerSessionId);
      if (status === "missing") return undefined;
    } catch (error) {
      log.warn("fix-session.read-failed", { error: formatLogError(error) });
    }
    await this.assertFence(workflow.id, token);
    return session;
  }

  /** Abort a wedged turn, then continue in the same reviewer session. */
  async unstickReviewer(workflowId: string, reviewerId: string): Promise<MultiReviewWorkflow> {
    await this.assertBespokeControl(workflowId, "nudging a reviewer");
    return this.withLock(workflowId, async () => {
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      const phaseAtClaim = workflow.phase;
      let handedToSupervisor = false;
      try {
        const reviewer = workflow.reviewers.find((entry) => entry.id === reviewerId);
        if (!reviewer) throw new Error(`Multi review reviewer not found: ${reviewerId}`);
        if (workflow.phase !== "reviewing") {
          throw new Error("A reviewer can only be unstuck while review is running");
        }
        if (
          reviewer.status !== "running" ||
          !reviewer.providerSessionId ||
          reviewer.dispatchState !== "sent"
        ) {
          throw new Error("This reviewer does not have a running turn to unstick");
        }

        const stopped = await this.abortSession(
          workflow,
          token,
          reviewer.providerSessionId,
          reviewer,
        );
        if (!stopped.settled) {
          throw new Error(`The reviewer could not be stopped: ${stopped.error}`);
        }
        if (stopped.status !== "idle") {
          throw new Error(
            "The reviewer session is no longer reusable; restart this reviewer instead",
          );
        }
        this.progress.forget(reviewer.providerSessionId);
        reviewer.requestId = randomUUID();
        reviewer.dispatchState = "prepared";
        reviewer.continuationPrompt = MULTI_REVIEW_UNSTICK_PROMPT;
        delete reviewer.schemaRepairPrompt;
        delete reviewer.idleResultPolls;
        delete reviewer.progressAt;
        delete reviewer.progressDigest;
        delete reviewer.stalledSince;
        delete reviewer.error;
        delete reviewer.completedAt;
        const saved = await this.save(workflow, token);
        handedToSupervisor = true;
        void this.advanceNow(workflowId);
        return saved;
      } finally {
        if (!handedToSupervisor && !isSupervisedPhase(phaseAtClaim)) {
          await this.release(workflow, token);
        }
      }
    });
  }

  async cancel(workflowId: string): Promise<MultiReviewWorkflow> {
    return this.withLock(workflowId, async () => {
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error(`Multi review workflow not found: ${workflowId}`);
      const { workflow, token } = controlled;
      if (isMultiReviewTerminalPhase(workflow.phase) && !needsAutoPrLaunch(workflow)) {
        await this.release(workflow, token);
        return workflow;
      }
      if (workflow.phase === "cancelling") {
        void this.advanceNow(workflowId);
        return workflow;
      }
      if (isGraphEngineProjection(workflow)) return this.cancelGraphRun(workflow, token);
      workflow.phase = "cancelling";
      supersedePendingAutoPr(workflow);
      this.autoPrRetryAt.delete(workflow.id);
      workflow.cancellingSince = nowIso();
      delete workflow.pausedFromPhase;
      delete workflow.pausedStep;
      delete workflow.error;
      const saved = await this.save(workflow, token);
      void this.advanceNow(workflowId);
      return saved;
    });
  }

  /**
   * Cancels a graph-engine review (item 301): the record shows `cancelling`
   * and the run is cancelled; the projection settles the record once the run
   * has stopped its activations. A run that never started has nothing to stop.
   */
  private async cancelGraphRun(
    workflow: MultiReviewWorkflow,
    token: string,
  ): Promise<MultiReviewWorkflow> {
    workflow.phase = "cancelling";
    workflow.cancellingSince = nowIso();
    delete workflow.error;
    const saved = await this.save(workflow, token);
    const engine = this.options.graph?.runtime();
    const runId = workflow.graphRun!.runId;
    if (engine && (await engine.run(runId))) {
      try {
        await engine.cancel(runId);
      } catch (error) {
        // An ended run refuses the cancel; the next pass projects how it ended.
        log.warn("graph-run.cancel-failed", { runId, error: formatLogError(error) });
      }
    }
    void this.advanceNow(workflow.id);
    return saved;
  }

  /** Reopens the run of a review that stopped by itself, which projects it again. */
  private async resumeGraphRun(workflow: MultiReviewWorkflow): Promise<void> {
    const { runId } = workflow.graphRun!;
    const engine = this.options.graph?.runtime();
    if (!engine)
      throw new MultiReviewGraphEngineError(
        "The graph runtime is not available, so this Multi Review cannot be resumed",
      );
    await engine.resume(runId);
    workflow.graphRun = { runId };
    delete workflow.validationRun;
  }

  /**
   * Tear down an entire workflow from one parent-tab close intent.
   *
   * This is intentionally stronger than cancel: every reviewer and Address Findings session
   * is closed, every pane tab owned by the workflow is removed authoritatively,
   * and the durable workflow is deleted so a replacement can start immediately.
   */
  async close(workflowId: string): Promise<void> {
    const closeRequestedAt = nowIso();
    return this.withLock(workflowId, async () => {
      const existing = await this.storage.getMultiReviewWorkflow(workflowId);
      if (!existing) return;
      const controlled = await this.loadControlled(workflowId);
      if (!controlled) throw new Error("The Multi Review controller is busy");
      const { workflow, token } = controlled;
      try {
        if (!isMultiReviewTerminalPhase(workflow.phase)) {
          throw new Error(multiReviewDeleteRefusal(workflow.phase));
        }
        const targets = [
          ...workflow.reviewers.flatMap((reviewer) =>
            reviewer.providerSessionId
              ? [
                  {
                    selection: reviewer as MultiReviewModelSelection,
                    sessionId: reviewer.providerSessionId,
                  },
                ]
              : [],
          ),
          ...(workflow.addressFindingsSession?.providerSessionId
            ? [
                {
                  selection: workflow.addressFindingsModel,
                  sessionId: workflow.addressFindingsSession.providerSessionId,
                },
              ]
            : []),
          ...(workflow.reviewSession?.providerSessionId
            ? [
                {
                  selection: workflow.reviewSession,
                  sessionId: workflow.reviewSession.providerSessionId,
                },
              ]
            : []),
          ...(workflow.preparationSession?.providerSessionId
            ? [
                {
                  selection: workflow.preparationSession,
                  sessionId: workflow.preparationSession.providerSessionId,
                },
              ]
            : []),
        ];
        // A graph-engine review's sessions belong to its graph run (item
        // 301), which keeps them; only a manual Address Findings started after the run
        // ended is this record's own.
        const owned =
          workflow.engine === "graph"
            ? targets.filter(
                (target) =>
                  workflow.addressFindingsLaunch !== undefined &&
                  target.sessionId === workflow.addressFindingsSession?.providerSessionId,
              )
            : targets;
        const uniqueTargets = [
          ...new Map(
            owned.map((target) => [`${target.selection.agent}:${target.sessionId}`, target]),
          ).values(),
        ];
        if (
          workflow.validationRun &&
          ["planned", "running"].includes(workflow.validationRun.status)
        ) {
          workflow.validationRun = await this.invoke("cancel_review_validation", {
            environmentId: workflow.environmentId,
            run: workflow.validationRun,
          });
        }
        await this.cancelDisputedCheckRerun(workflow);
        const shutdowns = await Promise.allSettled(
          uniqueTargets.map(async ({ selection, sessionId }) => {
            const provider = await this.provider(workflow, selection);
            const confirmStopped = async (): Promise<void> => {
              const observed = await readProviderStatus(provider, sessionId);
              if (observed.status === "running" || observed.status === "blocked") {
                throw new Error(`session remained ${observed.status} after abort`);
              }
            };
            if (!provider.closeSession) {
              await provider.abort(sessionId);
              await confirmStopped();
              return;
            }
            try {
              await provider.closeSession(sessionId);
            } catch (closeError) {
              // Retained preparation conversations remain reachable outside the
              // active step. An abort alone would leave them registered and
              // able to resume after the workflow loses its ownership record.
              if (
                workflow.preparationSession?.providerSessionId === sessionId &&
                workflow.preparationSession.agent === selection.agent
              ) {
                throw closeError;
              }
              try {
                await provider.abort(sessionId);
                await confirmStopped();
              } catch (abortError) {
                throw new Error(
                  `Could not stop ${selection.agent} session ${sessionId}: ` +
                    `${errorMessage(closeError)}; abort also failed: ${errorMessage(abortError)}`,
                );
              }
            }
          }),
        );
        const failures = shutdowns.flatMap((result) =>
          result.status === "rejected" ? [errorMessage(result.reason)] : [],
        );
        if (failures.length > 0) {
          throw new Error(`Could not close Multi Review sessions: ${failures.join("; ")}`);
        }

        // Delete the durable recovery record before its tabs. If the pane write
        // fails, stale tabs can still reconcile against a missing workflow; the
        // inverse would strand a live record with every recovery surface gone.
        await this.storage.deleteMultiReviewWorkflow(workflow.id);
        this.supervisor?.forget(workflow.id);
        this.pollGate.clearPrefix(`${workflow.id}\0`);
        this.addressFindingsDispatchRetryAt.delete(workflow.id);
        const cleanup = await Promise.allSettled([
          this.storage.removeMultiReviewTabs(workflow.environmentId, workflow.id),
          this.syncEnvironmentActivity(workflow.environmentId, closeRequestedAt),
        ]);
        for (const result of cleanup) {
          if (result.status === "rejected") {
            // The destructive commit already succeeded. Returning an error now
            // would make the renderer retain a tab for a workflow that no
            // longer exists; stale durable tabs reconcile away on hydration.
            log.warn("delete.cleanup-failed", { error: formatLogError(result.reason) });
          }
        }
      } finally {
        // Closing owns only a short-lived destructive claim. Failed provider
        // creation or shutdown must not leave the workflow fenced forever.
        await this.release(workflow, token);
      }
    });
  }

  wakeEnvironment(environmentId: string, reason: WorkflowWakeReason): void {
    this.supervisor?.wakeTarget(environmentId, reason);
  }

  schedulingStatus(): WorkflowSupervisorStatus | null {
    return this.supervisor?.status() ?? null;
  }

  async reconcileScheduling(): Promise<WorkflowReconcileReport | null> {
    return this.supervisor ? this.supervisor.reconcileNow() : null;
  }

  /**
   * The only driver: per-workflow due times (`nextDelayMs`: 1 s for
   * boundaries, 3 s plus a stable spread while simply observing a provider,
   * address-handoff backoff) on the shared primitive, with obligation-aware
   * discovery, scoped wakeups, bounded admission and a critical lease-renewal
   * job.
   */
  private createSupervisor(): KeyedWorkflowSupervisor<MultiReviewObligation> {
    const dispatches = this.options.dispatchAddressFindingsPrompt !== undefined;
    return new KeyedWorkflowSupervisor<MultiReviewObligation>({
      domain: "multi-review",
      kind: "multi-review-tick",
      progressIntervalMs: this.options.pollIntervalMs ?? DEFAULT_POLL_MS,
      // Safety discovery only: every obligation is noted where it is written
      // and woken by its events, so the shared 30 s safety interval is enough.
      discoveryIntervalMs:
        this.options.discoveryIntervalMs ??
        this.options.reconcileIntervalMs ??
        DEFAULT_WORKFLOW_DISCOVERY_MS,
      maxConcurrent: MAX_CONCURRENT_WORKFLOW_PASSES,
      discover: async () =>
        multiReviewDiscovery(
          await this.storage.listAllMultiReviewWorkflows(),
          isMultiReviewWorkflow,
          dispatches,
        ),
      advance: async (pass) => {
        // Automatic observations can run at the 250 ms settle cadence.
        // Give them the same elapsed deadline spacing as event wakes.
        this.passTriggers.set(pass.key, pass.trigger === "periodic" ? "wake" : pass.trigger);
        try {
          await this.runLocked(pass.key);
        } finally {
          this.passTriggers.delete(pass.key);
        }
      },
      nextDelayMs: async (key) => (await this.nextDelayMs(key)) ?? null,
      admission: this.options.workflowAdmission ?? null,
      ...(this.options.schedulerClock
        ? { now: this.options.schedulerClock.now, timers: this.options.schedulerClock.timers }
        : {}),
    });
  }

  /** Keeps the keyed index current after an authoritative read or durable write. */
  private noteRecord(workflowId: string, snapshot: unknown): void {
    // A graph-engine reviewer reports progress to its graph activation.
    if (isMultiReviewWorkflow(snapshot) && !isGraphEngineProjection(snapshot)) {
      this.provisionalFindings.track(snapshot);
    } else {
      this.provisionalFindings.forget(workflowId);
    }
    const supervisor = this.supervisor;
    if (!supervisor) return;
    if (!isMultiReviewWorkflow(snapshot)) {
      supervisor.note(workflowId, null);
      return;
    }
    supervisor.note(
      workflowId,
      multiReviewObligation(snapshot, this.options.dispatchAddressFindingsPrompt !== undefined),
      snapshot.environmentId,
    );
  }

  /** Whether this observation counts toward an attempt-counted deadline. */
  private countPoll(workflowId: string, scope: string): boolean {
    return this.pollGate.count(
      `${workflowId}\0${scope}`,
      this.passTriggers.get(workflowId) ?? "explicit",
    );
  }

  private pollsExhausted(workflowId: string, scope: string, count: number, limit: number) {
    return this.pollGate.exhausted(`${workflowId}\0${scope}`, count, limit);
  }

  /**
   * Runs a pass now. Used by user actions and state transitions; a request
   * that arrives while a pass is running reruns it once afterwards. Periodic
   * passes stay with the keyed supervisor.
   */
  advanceNow(workflowId: string): Promise<void> {
    recordEfficiency(this.options.efficiency, {
      owner: "multi-review",
      operation: "scheduler.wake",
    });
    // Same promise for every caller that joins this pass. The supervisor
    // keeps this workflow's own due time; a pass that leaves a new obligation
    // reaches its index through `noteRecord`.
    return this.runLocked(workflowId);
  }

  /**
   * Delay until the next pass for one workflow, computed from the state its
   * last pass left. Relative, so the supervisor adds it to its own clock; the
   * retry stamps it compares against are wall-clock.
   */
  private async nextDelayMs(workflowId: string): Promise<number | undefined> {
    if (this.stopped) return undefined;
    const record = await this.storage.getMultiReviewWorkflow(workflowId);
    if (!record || !isMultiReviewWorkflow(record.snapshot)) return undefined;
    const workflow = record.snapshot;
    const demand = supervisionDemand(
      workflow,
      this.options.dispatchAddressFindingsPrompt !== undefined,
    );
    if (demand === "none") return undefined;
    const now = Date.now();
    const fastMs = this.options.pollIntervalMs ?? DEFAULT_POLL_MS;
    if (demand === "fast") {
      const retryAt = needsAutoPrLaunch(workflow)
        ? this.autoPrRetryAt.get(workflowId)
        : this.addressFindingsDispatchRetryAt.get(workflowId);
      return retryAt !== undefined && retryAt > now ? retryAt - now : fastMs;
    }
    const observeMs =
      this.options.observationIntervalMs ?? this.options.pollIntervalMs ?? DEFAULT_OBSERVATION_MS;
    if (await this.acceptedResultAwaitsTurnEnd(workflow, now, observeMs)) {
      return Math.min(RESULT_SETTLE_POLL_MS, observeMs);
    }
    if (validationRunJustStarted(workflow, now, Math.min(VALIDATION_FAST_WINDOW_MS, observeMs))) {
      return Math.min(fastMs, observeMs);
    }
    // Spread workflows restored together across a third of the interval.
    return observeMs + stableJitterMs(workflowId, observeMs >= 1_000 ? observeMs / 3 : 0);
  }

  /**
   * Whether a result this workflow is observing was accepted within the last
   * `windowMs` and not consumed yet. Its pass consumes it only once the turn
   * that submitted it has ended, and that end raises no wake, so without a
   * short follow-up the workflow waited a whole observation interval after
   * a pass that read the turn still running (#2079).
   */
  private async acceptedResultAwaitsTurnEnd(
    workflow: MultiReviewWorkflow,
    now: number,
    windowMs: number,
  ): Promise<boolean> {
    const results = this.options.workflowResults;
    if (!results) return false;
    const scope = { environmentId: workflow.environmentId, projectId: workflow.projectId };
    for (const resultKey of resultKeysAwaitingTurnEnd(workflow)) {
      const status = await results.status(scope, resultKey);
      if (status?.lifecycle !== "accepted") continue;
      const acceptedAt = Date.parse(status.receipt?.acceptedAt ?? "");
      if (Number.isFinite(acceptedAt) && now - acceptedAt < windowMs) return true;
    }
    return false;
  }

  private runLocked(workflowId: string): Promise<void> {
    const existing = this.scheduledRuns.get(workflowId);
    if (existing) {
      existing.pending = true;
      return existing.promise;
    }
    const run = { pending: false, promise: Promise.resolve() };
    run.promise = (async () => {
      do {
        run.pending = false;
        await this.withLock(workflowId, async () => {
          try {
            await this.advance(workflowId);
          } catch (error) {
            if (error instanceof ValidationUnreadError) {
              await this.stopUnread(workflowId, error);
            } else if (!(error instanceof ControllerFenceError)) {
              await this.fail(workflowId, error);
            }
          }
        });
      } while (run.pending && !this.stopped);
    })().finally(() => {
      if (this.scheduledRuns.get(workflowId) === run) this.scheduledRuns.delete(workflowId);
    });
    this.scheduledRuns.set(workflowId, run);
    return run.promise;
  }

  private withLock<T>(workflowId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(workflowId) ?? Promise.resolve();
    let resolveResult!: (value: T | PromiseLike<T>) => void;
    let rejectResult!: (reason?: unknown) => void;
    const result = new Promise<T>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    const run = previous.then(operation, operation);
    run.then(resolveResult, rejectResult);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(workflowId, settled);
    void settled.finally(() => {
      if (this.locks.get(workflowId) === settled) this.locks.delete(workflowId);
    });
    return result;
  }

  private async loadControlled(
    workflowId: string,
  ): Promise<{ workflow: MultiReviewWorkflow; token: string } | null> {
    const claimed = await this.storage.claimMultiReviewController(
      workflowId,
      this.ownerId,
      this.controllerLeaseMs(),
    );
    if (!claimed.granted) return null;
    const record = await this.storage.getMultiReviewWorkflow(workflowId);
    if (!record || !isMultiReviewWorkflow(record.snapshot)) return null;
    this.leases.set(workflowId, { token: claimed.token, expiresAt: claimed.expiresAt });
    const workflow = {
      ...record.snapshot,
      controllerFence: claimed.token,
      backendRevision: record.revision,
    };
    if (record.addressFindingsRepair?.policy === "repair") {
      addressFindingsRepairs.set(workflow, record.addressFindingsRepair);
    }
    return { workflow, token: claimed.token };
  }

  private save(workflow: MultiReviewWorkflow, token: string): Promise<MultiReviewWorkflow> {
    const run = (this.saveTails.get(workflow) ?? Promise.resolve()).then(() =>
      this.saveNow(workflow, token),
    );
    this.saveTails.set(
      workflow,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async saveNow(
    workflow: MultiReviewWorkflow,
    token: string,
  ): Promise<MultiReviewWorkflow> {
    recordEfficiency(this.options.efficiency, {
      owner: "multi-review",
      operation: "workflow.save",
      phase: efficiencyPhase(workflow.phase),
    });
    workflow.updatedAt = nowIso();
    workflow.controllerFence = token;
    // Once the review has run its course only accepted reports remain: the
    // provisional findings of a reviewer that failed or was stopped were shown
    // while the review could still use them.
    if (workflow.phase === "interactive" || workflow.phase === "completed") {
      for (const reviewer of workflow.reviewers) dropProvisionalFindings(reviewer);
    }
    const saved = await this.storage.saveMultiReviewWorkflow(
      workflow.id,
      workflow.environmentId,
      MULTI_REVIEW_WORKFLOW_VERSION,
      workflow,
      workflow.backendRevision,
      { ownerId: this.ownerId, token },
      addressFindingsRepairs.get(workflow),
    );
    workflow.backendRevision = saved.revision;
    this.noteRecord(workflow.id, workflow);
    await this.syncWorkflowActivity(workflow);
    return workflow;
  }

  /** Project durable workflow activity into the environment badge source. */
  private async syncWorkflowActivity(workflow: MultiReviewWorkflow): Promise<void> {
    const desired = showsWorkflowActivity(workflow) ? "working" : "idle";
    const environment = await this.storage.getEnvironment(workflow.environmentId);
    if (!environment || environment.agentActivitySources?.["multi-review"]?.state === desired) {
      return;
    }
    const siblings =
      desired === "idle"
        ? (await this.storage.listMultiReviewWorkflows(workflow.environmentId)).flatMap((record) =>
            isMultiReviewWorkflow(record.snapshot) ? [record.snapshot] : [],
          )
        : [];
    await this.storage.setEnvironmentAgentActivity(
      workflow.environmentId,
      desired,
      nowIso(),
      "multi-review",
      undefined,
      false,
      workflowCompletion(workflow, siblings),
    );
  }

  /** Recompute the shared activity source after deleting one of several workflows. */
  private async syncEnvironmentActivity(
    environmentId: string,
    occurredAt = nowIso(),
  ): Promise<void> {
    const records = await this.storage.listMultiReviewWorkflows(environmentId);
    const desired = records.some(
      (record) => isMultiReviewWorkflow(record.snapshot) && showsWorkflowActivity(record.snapshot),
    )
      ? "working"
      : "idle";
    const environment = await this.storage.getEnvironment(environmentId);
    if (!environment || environment.agentActivitySources?.["multi-review"]?.state === desired) {
      return;
    }
    // Only closing a workflow lands here, and someone asked for that.
    await this.storage.setEnvironmentAgentActivity(
      environmentId,
      desired,
      occurredAt,
      "multi-review",
      undefined,
      false,
      { completionOutcome: "none" },
    );
  }

  /** Rehydrate active reviews and clear stale review activity on service boot. */
  private async reconcileEnvironmentActivity(): Promise<void> {
    const [records, environments] = await Promise.all([
      this.storage.listAllMultiReviewWorkflows(),
      this.storage.loadEnvironments(),
    ]);
    const activeEnvironmentIds = new Set(
      records.flatMap((record) =>
        isMultiReviewWorkflow(record.snapshot) && showsWorkflowActivity(record.snapshot)
          ? [record.snapshot.environmentId]
          : [],
      ),
    );
    // A source still `working` with nothing active means the process stopped
    // between saving a workflow and syncing its activity, so the workflow saved
    // last is the one whose end this write reports. With none left, it was
    // closed, and nothing says the work completed.
    const lastSaved = new Map<string, MultiReviewWorkflow>();
    for (const record of records) {
      if (!isMultiReviewWorkflow(record.snapshot)) continue;
      const known = lastSaved.get(record.snapshot.environmentId);
      if (!known || Date.parse(record.snapshot.updatedAt) >= Date.parse(known.updatedAt)) {
        lastSaved.set(record.snapshot.environmentId, record.snapshot);
      }
    }
    await Promise.all(
      environments.flatMap((environment) => {
        const desired = activeEnvironmentIds.has(environment.id) ? "working" : "idle";
        if (
          !activeEnvironmentIds.has(environment.id) &&
          !environment.agentActivitySources?.["multi-review"]
        )
          return [];
        if (environment.agentActivitySources?.["multi-review"]?.state === desired) return [];
        const ended = lastSaved.get(environment.id);
        const siblings = records.flatMap(({ snapshot }) =>
          isMultiReviewWorkflow(snapshot) && snapshot.environmentId === environment.id
            ? [snapshot]
            : [],
        );
        return [
          this.storage.setEnvironmentAgentActivity(
            environment.id,
            desired,
            nowIso(),
            "multi-review",
            undefined,
            false,
            ended ? workflowCompletion(ended, siblings) : { completionOutcome: "none" },
          ),
        ];
      }),
    );
  }

  private async advance(workflowId: string): Promise<void> {
    const existing = await this.storage.getMultiReviewWorkflow(workflowId);
    this.noteRecord(workflowId, existing?.snapshot);
    if (!existing || !isMultiReviewWorkflow(existing.snapshot)) return;
    if (isGraphEngineProjection(existing.snapshot)) {
      recordEfficiency(this.options.efficiency, {
        owner: "multi-review",
        operation: "graph.projection_pass",
        phase: efficiencyPhase(existing.snapshot.phase),
      });
      await advanceMultiReviewGraph(
        {
          engine: () => this.options.graph?.runtime() ?? null,
          loadControlled: (id) => this.loadControlled(id),
          save: (workflow, token) => this.save(workflow, token),
          release: (workflow, token) => this.release(workflow, token),
          projected: this.graphProjected,
          continueAfterReport: (workflow, token) => this.continueAfterReport(workflow, token),
        },
        { ...existing.snapshot, backendRevision: existing.revision },
      );
      return;
    }
    if (existing.snapshot.pendingCodeRewind) {
      await this.completeCodeRewind(existing.snapshot);
      return;
    }
    const existingPhase = existing.snapshot.phase;
    const pendingAddressFindings =
      existingPhase === "interactive" &&
      existing.snapshot.addressPromptPending === true &&
      this.options.dispatchAddressFindingsPrompt !== undefined;
    const observingInteractiveAddressFindings = needsInteractiveAddressFindingsObservation(
      existing.snapshot,
    );
    const reconcilingPausedStop = needsPausedStopReconciliation(existing.snapshot);
    const pendingAutoPr = needsAutoPrLaunch(existing.snapshot);
    if (
      !pendingAddressFindings &&
      !observingInteractiveAddressFindings &&
      !pendingAutoPr &&
      !reconcilingPausedStop &&
      !isSupervisedPhase(existingPhase) &&
      !existing.snapshot.pendingResultConsumptions?.length
    )
      return;
    if (
      pendingAddressFindings &&
      (this.addressFindingsDispatchRetryAt.get(workflowId) ?? 0) > Date.now()
    )
      return;
    // Back off a retried PR launch only while it is the sole outstanding work.
    if (
      (existingPhase === "completed" ||
        existingPhase === "interactive" ||
        existingPhase === "ready") &&
      !pendingAddressFindings &&
      !observingInteractiveAddressFindings &&
      !existing.snapshot.pendingResultConsumptions?.length &&
      pendingAutoPr &&
      (this.autoPrRetryAt.get(workflowId) ?? 0) > Date.now()
    )
      return;
    const controlled = await this.loadControlled(workflowId);
    if (!controlled) return;
    const { workflow, token } = controlled;
    if (workflow.pendingResultConsumptions?.length) {
      await this.consumePendingResults(workflow, token);
      return;
    }
    if (needsPausedStopReconciliation(workflow)) {
      await this.advancePausedStop(workflow, token);
    } else if (
      workflow.phase === "interactive" &&
      workflow.addressPromptPending === true &&
      this.options.dispatchAddressFindingsPrompt
    ) {
      await this.advanceAddressFindingsPrompt(workflow, token);
    } else if (needsInteractiveAddressFindingsObservation(workflow)) {
      await this.advanceInteractiveAddressFindings(workflow, token);
    } else if (workflow.phase === "cancelling") {
      await this.advanceCancellation(workflow, token);
    } else if (needsAutoPrLaunch(workflow)) {
      await this.advanceAutoPrLaunch(workflow, token);
    } else if (workflow.phase === "reviewing") {
      await this.advanceReviewers(workflow, token);
    } else if (
      workflow.phase === "preparing" ||
      workflow.phase === "consolidating" ||
      workflow.phase === "addressing-findings"
    ) {
      await this.advanceAddressFindingsModel(workflow, token);
    }
  }

  /** The pre-existing failure policy Settings → Review gives a launch starting now. */
  private async addressFindingsPreExistingFailures(): Promise<AddressFindingsPreExistingFailurePolicy> {
    return addressFindingsPreExistingFailurePolicy((await this.storage.loadConfig()).global);
  }

  /** Retry a pause whose validation process or provider session did not confirm its stop. */
  private async advancePausedStop(workflow: MultiReviewWorkflow, token: string): Promise<void> {
    const errors = await this.stopStepForPause(workflow, token, workflow.pausedStep!);
    if (errors.length > 0) {
      workflow.error =
        `Multi Review remains paused because active work could not be stopped: ${errors.join("; ")}`.slice(
          0,
          4_096,
        );
    } else {
      delete workflow.error;
    }
    await this.save(workflow, token);
  }

  /** Complete an interactive handoff without relying on a mounted review tab. */
  private async advanceAddressFindingsPrompt(
    workflow: MultiReviewWorkflow,
    token: string,
  ): Promise<void> {
    try {
      const previousAddressFindingsSession = workflow.addressFindingsSession;
      const activateTab = this.foregroundAddressFindingsDispatches.delete(workflow.id);
      const dispatched = await this.options.dispatchAddressFindingsPrompt!(
        workflow,
        { activateTab },
        addressFindingsRepairs.get(workflow)?.policy ?? "excuse",
      );
      const result: MultiReviewAddressFindingsDispatchResult | undefined =
        dispatched && "addressFindingsSession" in dispatched
          ? dispatched
          : dispatched
            ? {
                addressFindingsSession: dispatched,
                tabId: workflow.addressTabId ?? `multi-review-fix:${workflow.id}`,
              }
            : undefined;
      const addressFindingsSession = result?.addressFindingsSession;
      await this.assertFence(workflow.id, token);
      if (addressFindingsSession) {
        workflow.addressFindingsSession = addressFindingsSession;
        if (workflow.customAddressFindingsModel) {
          workflow.addressFindingsModel = workflow.customAddressFindingsModel;
          workflow.addressFindingsSessionKey = addressFindingsSession.sessionKey;
        }
      }
      const dispatchedSession = workflow.addressFindingsSession;
      if (dispatchedSession) {
        dispatchedSession.status = "running";
        dispatchedSession.startedAt = nowIso();
        delete dispatchedSession.completedAt;
        delete dispatchedSession.idleResultPolls;
        delete dispatchedSession.observedRunning;
        delete dispatchedSession.usageFinalizationPolls;
        beginStepRuntime(workflow, "address-findings", dispatchedSession);
        if (
          workflow.stepRuntimes?.["address-findings"] &&
          dispatchedSession.tokenCount === undefined &&
          (!previousAddressFindingsSession ||
            previousAddressFindingsSession.providerSessionId !==
              dispatchedSession.providerSessionId)
        ) {
          workflow.stepRuntimes["address-findings"].tokenBaseline = 0;
        }
      }
      workflow.addressFindingsTabId =
        result?.tabId ?? workflow.addressTabId ?? workflow.addressFindingsTabId;
      if (result?.presentationError) workflow.presentationError = result.presentationError;
      else delete workflow.presentationError;
      delete workflow.addressPromptPending;
      delete workflow.addressPromptAttempts;
      clearPendingAddressFindingsIdentity(workflow);
      delete workflow.customAddressFindingsInstruction;
      delete workflow.customAddressFindingsModel;
      delete workflow.error;
      this.addressFindingsDispatchRetryAt.delete(workflow.id);
      await this.save(workflow, token);
      if (
        addressFindingsSession &&
        previousAddressFindingsSession &&
        previousAddressFindingsSession.providerSessionId !==
          addressFindingsSession.providerSessionId
      ) {
        await this.abandonSession(
          workflow,
          previousAddressFindingsSession,
          previousAddressFindingsSession.providerSessionId,
        );
        this.progress.forget(previousAddressFindingsSession.providerSessionId);
      }
    } catch (error) {
      if (error instanceof ControllerFenceError) throw error;
      const nextError = errorMessage(error).slice(0, 4_096);
      const attempts = (workflow.addressPromptAttempts ?? 0) + 1;
      const missingSession = error instanceof MissingMultiReviewAddressFindingsSessionError;
      const staleEvidence = error instanceof StaleAddressFindingsEvidenceError;
      const invalidState =
        error instanceof InvalidMultiReviewAddressFindingsStateError || staleEvidence;
      if (missingSession || invalidState || attempts >= this.maxAddressFindingsDispatchAttempts()) {
        // A definitive miss cannot recover under the old provider id. Other
        // persistent failures stop after a bounded budget so activity and user
        // controls cannot remain wedged forever.
        const failedPreparedSession =
          error instanceof MultiReviewAddressFindingsDispatchError
            ? error.preparedSession
            : undefined;
        if (failedPreparedSession) {
          await this.abandonSession(
            workflow,
            workflow.customAddressFindingsModel ?? workflow.addressFindingsModel,
            failedPreparedSession.providerSessionId,
          );
          this.progress.forget(failedPreparedSession.providerSessionId);
          await this.options
            .invalidateAddressFindingsSession?.(workflow, failedPreparedSession)
            .catch(() => undefined);
        }
        workflow.phase = "failed";
        if (staleEvidence) workflow.reviewSnapshotStale = true;
        delete workflow.addressPromptPending;
        delete workflow.addressPromptAttempts;
        clearPendingAddressFindingsIdentity(workflow);
        delete workflow.customAddressFindingsInstruction;
        delete workflow.customAddressFindingsModel;
        delete workflow.activeRequest;
        if (missingSession) {
          if (workflow.addressFindingsSession?.providerSessionId) {
            this.progress.forget(workflow.addressFindingsSession.providerSessionId);
          }
          workflow.addressFindingsSessionKey = rotatedSessionKey(
            addressFindingsSessionKey(workflow.id),
          );
          delete workflow.addressFindingsSession;
        }
        workflow.error = nextError;
        this.addressFindingsDispatchRetryAt.delete(workflow.id);
        await this.save(workflow, token);
      } else {
        // Keep the exact same durable request pending. The native-agent layer
        // deduplicates it by request id, so retrying after a lost acknowledgement
        // cannot create a second turn. Persist the attempt count so restarts do
        // not reset a permanently failing dispatch to an infinite retry loop.
        workflow.addressPromptAttempts = attempts;
        workflow.error = nextError;
        this.addressFindingsDispatchRetryAt.set(
          workflow.id,
          Date.now() + this.addressFindingsDispatchRetryMs(),
        );
        await this.save(workflow, token);
      }
    } finally {
      await this.release(workflow, token);
    }
  }

  /**
   * Deliver the PR launch a successful Address Findings or a clean report recorded. Like
   * the address handoff, this runs without a mounted renderer and retries a
   * bounded number of times under one request id, so neither a restart nor a
   * lost acknowledgement can start a second PR agent.
   */
  private async advanceAutoPrLaunch(workflow: MultiReviewWorkflow, token: string): Promise<void> {
    const launch = workflow.autoPrLaunch!;
    const basis = launch.basis ? { basis: launch.basis } : {};
    try {
      const cleanReview = launch.basis === "clean-review";
      // A clean report authorizes the PR only while the review still rests on
      // it; an Address Findings run, restart or cancellation since has moved the review on.
      const cleanReviewReady =
        cleanReview &&
        workflow.phase === "ready" &&
        (consolidatedReportIsClean(workflow) || workflow.testing?.accepted === true);
      const tested = workflow.testing ? await this.testedAtHead(workflow) : "yes";
      if (tested === "no") {
        await this.assertFence(workflow.id, token);
        // A commit since the tests passed: they say nothing about it yet.
        beginTestStep(workflow);
        this.autoPrRetryAt.delete(workflow.id);
        await this.save(workflow, token);
        return;
      }
      const structuredAddressFindingsCompleted =
        !cleanReview &&
        workflow.phase === "completed" &&
        workflow.addressFindingsResult?.complete === true;
      // The interactive intent is recorded only once its handoff turn finished
      // on its own; it goes stale if Address Findings was relaunched since.
      const interactiveAddressFindingsSettled =
        !cleanReview &&
        workflow.phase === "interactive" &&
        workflow.addressPromptPending !== true &&
        workflow.addressFindingsSession?.status === "idle";
      if (
        !cleanReviewReady &&
        !structuredAddressFindingsCompleted &&
        !interactiveAddressFindingsSettled
      ) {
        workflow.autoPrLaunch = {
          ...basis,
          addressFindingsIdentity: launch.addressFindingsIdentity,
          state: "skipped",
          requestId: launch.requestId,
          message: cleanReview
            ? "The review moved on from its clean report, so no PR agent was launched"
            : "Automatic PR requires a completed Address Findings run",
        };
        this.autoPrRetryAt.delete(workflow.id);
        await this.save(workflow, token);
        return;
      }
      let outcome: AutoPrLaunchOutcome;
      try {
        const authorize = async (): Promise<AutoPrLaunchOutcome | undefined> => {
          const read = await this.interactiveAddressFindingsOutcome(
            workflow,
            workflow.addressFindingsSession!,
          );
          await this.assertFence(workflow.id, token);
          if (read === "pending") return { kind: "pending" };
          this.addressFindingsOutcomePolls.delete(workflow.id);
          if (read !== "completed") {
            return {
              kind: "skipped",
              message:
                read === "manual"
                  ? MULTI_REVIEW_AUTO_PR_MANUAL_ADDRESS_FINDINGS_MESSAGE
                  : interactiveAddressFindingsAutoPrSkipMessage(read),
            };
          }
          return undefined;
        };
        const admit = async (): Promise<AutoPrLaunchOutcome | undefined> => {
          const refused = interactiveAddressFindingsSettled ? await authorize() : undefined;
          if (refused || !workflow.testing) return refused;
          const atHead = await this.testedAtHead(workflow);
          await this.assertFence(workflow.id, token);
          // The branch moved while the launch was prepared: the next pass tests it.
          return atHead === "yes" ? undefined : { kind: "pending" };
        };
        const deliver = () =>
          launchMultiReviewAutoPr(this.invoke, this.storage, workflow, launch.requestId, admit);
        if (tested === "unknown") {
          outcome = {
            kind: "retry",
            message:
              "The worktree could not be read, so the tests could not be tied to the current commit.",
          };
        } else if (cleanReviewReady && (await this.cleanReviewValidationNeedsAttention(workflow))) {
          outcome = {
            kind: "skipped",
            message:
              "Recorded validation still needs Address Findings, so no PR agent was launched.",
          };
        } else {
          await this.assertFence(workflow.id, token);
          outcome =
            interactiveAddressFindingsSettled &&
            this.options.withInteractiveAddressFindingsSessionFence
              ? await this.options.withInteractiveAddressFindingsSessionFence(
                  workflow,
                  workflow.addressFindingsSession!,
                  deliver,
                )
              : await deliver();
        }
      } catch (error) {
        if (error instanceof ControllerFenceError) throw error;
        // A follow-up failure must never fail the review that already finished.
        outcome = {
          kind: error instanceof StaleAddressFindingsEvidenceError ? "skipped" : "retry",
          message: errorMessage(error),
        };
      }
      await this.assertFence(workflow.id, token);
      if (outcome.kind === "pending") {
        this.autoPrRetryAt.set(workflow.id, Date.now() + this.addressFindingsDispatchRetryMs());
        await this.save(workflow, token);
        return;
      }
      if (outcome.kind === "launched") {
        workflow.autoPrLaunch = {
          ...basis,
          addressFindingsIdentity: launch.addressFindingsIdentity,
          state: "launched",
          requestId: launch.requestId,
          tabId: outcome.tabId,
        };
      } else if (outcome.kind === "skipped") {
        workflow.autoPrLaunch = {
          ...basis,
          addressFindingsIdentity: launch.addressFindingsIdentity,
          state: "skipped",
          requestId: launch.requestId,
          message: outcome.message.slice(0, 4_096),
        };
      } else {
        const attempts = (launch.attempts ?? 0) + 1;
        const exhausted = outcome.kind === "rejected" || attempts >= MAX_AUTO_PR_ATTEMPTS;
        workflow.autoPrLaunch = {
          ...basis,
          addressFindingsIdentity: launch.addressFindingsIdentity,
          state: exhausted ? "failed" : "pending",
          requestId: launch.requestId,
          attempts,
          message: outcome.message.slice(0, 4_096),
        };
        if (!exhausted) {
          this.autoPrRetryAt.set(workflow.id, Date.now() + this.addressFindingsDispatchRetryMs());
          await this.save(workflow, token);
          return;
        }
      }
      this.autoPrRetryAt.delete(workflow.id);
      await this.save(workflow, token);
    } finally {
      await this.release(workflow, token);
    }
  }

  /** Whether the passed Test step is about the commit a pull request would hold. */
  private async testedAtHead(workflow: MultiReviewWorkflow): Promise<"yes" | "no" | "unknown"> {
    if (workflow.testing?.outcome !== "passed") return "no";
    const worktree = await probeReviewWorktree(
      (command, args) => this.invoke(command, args),
      workflow.environmentId,
    );
    if (worktree.status === "unknown") return "unknown";
    return worktree.head === workflow.testing.tests?.headRef ? "yes" : "no";
  }

  /**
   * Reconcile the initial interactive Address Findings turn after ownership moves to its
   * ordinary native-agent tab. The provider remains authoritative; this copy
   * only keeps the Multi Review card, timing, usage, and activity badge honest.
   */
  private async advanceInteractiveAddressFindings(
    workflow: MultiReviewWorkflow,
    token: string,
  ): Promise<void> {
    const session = workflow.addressFindingsSession!;
    const addressFindingsIdleScope = `fix\0idle\0${session.providerSessionId}`;
    const addressFindingsUsageScope = `fix\0usage\0${session.providerSessionId}`;
    try {
      if (!workflow.stepRuntimes?.["address-findings"])
        beginStepRuntime(workflow, "address-findings", session);
      const provider = await this.provider(workflow, session);
      provider.registerSession?.(session.providerSessionId, {
        origin: "interactive-native",
        interactionPolicy: INTERACTIVE_AGENT_INTERACTION_POLICY,
        phase: "address-findings",
        workflowId: workflow.id,
        provider: session.agent,
        fence: session.sessionKey,
      });
      // One session per workflow, read under this workflow's fence. Reads of
      // workflows advanced together share one batched no-touch request per
      // provider connection where it has one (older bridges fall back to the
      // single route); a failed or `unavailable` read rejects this workflow's
      // read alone, exactly like a failed single read.
      const activity = ActivityReadCoalescer.batches(provider)
        ? (await this.activityReads.read(provider, session.providerSessionId)).state
        : provider.observeActivity
          ? (await provider.observeActivity(session.providerSessionId)).state
          : provider.activity
            ? await provider.activity(session.providerSessionId)
            : undefined;
      let observation: (ProviderSessionObservation & { error?: string }) | undefined;
      if (activity === undefined) {
        observation = await readProviderStatus(provider, session.providerSessionId);
      }
      await this.assertFence(workflow.id, token);
      const activityState =
        activity ??
        (observation?.status === "running"
          ? "working"
          : observation?.status === "blocked"
            ? "waiting"
            : observation?.status === "missing"
              ? "missing"
              : "idle");

      if (activityState === "working" || activityState === "waiting") {
        const hadTerminalPolls =
          session.idleResultPolls !== undefined || session.usageFinalizationPolls !== undefined;
        const activityChanged = session.observedRunning !== true || session.status !== "running";
        delete session.idleResultPolls;
        delete session.usageFinalizationPolls;
        this.pollGate.clear(`${workflow.id}\0${addressFindingsIdleScope}`);
        this.pollGate.clear(`${workflow.id}\0${addressFindingsUsageScope}`);
        session.observedRunning = true;
        session.status = "running";
        delete session.completedAt;
        delete session.error;
        const refreshedUsage =
          observation?.contextUsage ?? (await provider.refreshUsage?.(session.providerSessionId));
        const usageChanged = await this.refreshAddressFindingsSessionUsage(
          workflow,
          token,
          provider,
          session,
          refreshedUsage,
          undefined,
          "address-findings",
        );
        if (activityChanged || hadTerminalPolls || usageChanged) await this.save(workflow, token);
        await this.unclaim(workflow, token);
        return;
      }

      if (
        activityState === "idle" &&
        observation?.status !== "error" &&
        observation?.status !== "missing"
      ) {
        if (session.observedRunning !== true) {
          // A wakeup burst does not count as the settling observation.
          if (!this.countPoll(workflow.id, addressFindingsIdleScope)) {
            await this.unclaim(workflow, token);
            return;
          }
          session.idleResultPolls = (session.idleResultPolls ?? 0) + 1;
          if (session.idleResultPolls <= INTERACTIVE_ADDRESS_FINDINGS_INITIAL_IDLE_POLLS) {
            await this.save(workflow, token);
            await this.unclaim(workflow, token);
            return;
          }
        }
        if (observation === undefined) {
          observation = await readProviderStatus(provider, session.providerSessionId);
          await this.assertFence(workflow.id, token);
        }
        if (observation.status === "running" || observation.status === "blocked") {
          delete session.idleResultPolls;
          delete session.usageFinalizationPolls;
          this.pollGate.clear(`${workflow.id}\0${addressFindingsIdleScope}`);
          this.pollGate.clear(`${workflow.id}\0${addressFindingsUsageScope}`);
          session.observedRunning = true;
          session.status = "running";
          await this.refreshAddressFindingsSessionUsage(
            workflow,
            token,
            provider,
            session,
            observation.contextUsage,
            undefined,
            "address-findings",
          );
          await this.save(workflow, token);
          await this.unclaim(workflow, token);
          return;
        }
      }

      observation ??= { status: activityState === "missing" ? "missing" : "idle" };
      const terminalMessages =
        observation.status !== "running" &&
        observation.status !== "blocked" &&
        this.validSessionTokens(observation.contextUsage) === undefined &&
        provider.usageFromMessages
          ? this.readAddressFindingsSessionMessages(provider, session)
          : undefined;
      await this.refreshAddressFindingsSessionUsage(
        workflow,
        token,
        provider,
        session,
        observation.contextUsage,
        terminalMessages,
        "address-findings",
      );

      if (observation.status === "running" || observation.status === "blocked") {
        delete session.idleResultPolls;
        delete session.usageFinalizationPolls;
        this.pollGate.clear(`${workflow.id}\0${addressFindingsIdleScope}`);
        this.pollGate.clear(`${workflow.id}\0${addressFindingsUsageScope}`);
        session.observedRunning = true;
        session.status = "running";
        await this.save(workflow, token);
        await this.unclaim(workflow, token);
        return;
      }
      if (
        observation.status === "idle" &&
        observation.usagePending === true &&
        (session.usageFinalizationPolls ?? 0) < REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS &&
        !this.pollsExhausted(
          workflow.id,
          addressFindingsUsageScope,
          session.usageFinalizationPolls ?? 0,
          REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS,
        )
      ) {
        if (!this.countPoll(workflow.id, addressFindingsUsageScope)) {
          await this.unclaim(workflow, token);
          return;
        }
        session.usageFinalizationPolls = (session.usageFinalizationPolls ?? 0) + 1;
        await this.save(workflow, token);
        await this.unclaim(workflow, token);
        return;
      }

      // A stop also reads as idle, so only the native-agent turn record can
      // show that the handoff finished on its own and an automatic PR may follow.
      let addressFindingsOutcome:
        Exclude<InteractiveAddressFindingsTurnOutcome, "pending"> | "manual" | undefined;
      if (observation.status === "idle" && workflow.autoPr === true && !workflow.testing) {
        const read = await this.interactiveAddressFindingsOutcome(workflow, session);
        await this.assertFence(workflow.id, token);
        if (read === "pending") {
          await this.save(workflow, token);
          await this.unclaim(workflow, token);
          return;
        }
        addressFindingsOutcome = read;
      }
      // A review that tests after its fixes starts its Test step from this turn,
      // whatever launched it, so it always needs to know how the turn ended.
      let testedTurn:
        | { outcome: Exclude<InteractiveAddressFindingsTurnOutcome, "pending">; text?: string }
        | undefined;
      if (observation.status === "idle" && workflow.testing) {
        const read = await this.testedAddressFindingsTurn(workflow, provider, session);
        await this.assertFence(workflow.id, token);
        if (read === "pending") {
          await this.save(workflow, token);
          await this.unclaim(workflow, token);
          return;
        }
        testedTurn = read;
      }
      this.addressFindingsOutcomePolls.delete(workflow.id);

      delete session.idleResultPolls;
      delete session.usageFinalizationPolls;
      session.completedAt = nowIso();
      settleStepRuntime(workflow, "address-findings");
      if (observation.status === "idle") {
        session.status = "idle";
        delete session.error;
        if (testedTurn) {
          settleAddressFindingsTurn(workflow, testedTurn.outcome, testedTurn.text);
        } else if (addressFindingsOutcome === "completed") {
          queueAutoPr(workflow);
        } else if (addressFindingsOutcome !== undefined) {
          skipAutoPr(
            workflow,
            addressFindingsOutcome === "manual"
              ? MULTI_REVIEW_AUTO_PR_MANUAL_ADDRESS_FINDINGS_MESSAGE
              : interactiveAddressFindingsAutoPrSkipMessage(addressFindingsOutcome),
          );
        }
      } else {
        session.status = "failed";
        session.error =
          observation.status === "missing"
            ? "The interactive Address Findings session no longer exists"
            : observation.error
              ? `The interactive Address Findings session failed: ${observation.error}`
              : "The interactive Address Findings session failed";
      }
      await this.save(workflow, token);
      if (!isSupervisedPhase(workflow.phase)) await this.release(workflow, token);
      else void this.advanceNow(workflow.id);
    } catch (error) {
      if (error instanceof ControllerFenceError) throw error;
      log.warn("fix-session.read-failed", { error: formatLogError(error) });
      await this.unclaim(workflow, token);
    }
  }

  /**
   * How the interactive Address Findings's handoff turn ended, for the automatic PR.
   * `manual` means this Address Findings can never authorize one. A turn that stays
   * unsettled past a bounded number of passes counts as unknown, so a stuck
   * record cannot hold the Address Findings step open.
   */
  private async interactiveAddressFindingsOutcome(
    workflow: MultiReviewWorkflow,
    session: MultiReviewAddressFindingsSession,
  ): Promise<InteractiveAddressFindingsTurnOutcome | "manual"> {
    if (
      !interactiveAddressFindingsCanQueueAutoPr(workflow) ||
      !this.options.interactiveAddressFindingsTurnOutcome
    ) {
      return "manual";
    }
    let outcome: InteractiveAddressFindingsTurnOutcome;
    try {
      outcome = await this.options.interactiveAddressFindingsTurnOutcome(workflow, session);
    } catch (error) {
      log.warn("fix-outcome.read-failed", { error: formatLogError(error) });
      outcome = "pending";
    }
    if (outcome !== "pending" && outcome !== "unknown") return outcome;
    const polls = (this.addressFindingsOutcomePolls.get(workflow.id) ?? 0) + 1;
    if (polls >= MAX_ADDRESS_FINDINGS_OUTCOME_POLLS) return "unknown";
    this.addressFindingsOutcomePolls.set(workflow.id, polls);
    return "pending";
  }

  /**
   * How an Address Findings turn ended and what it said last, for a review that
   * tests after its fixes. Bounded like {@link interactiveAddressFindingsOutcome}:
   * a turn that cannot be read counts as unknown, and the tests still run.
   */
  private async testedAddressFindingsTurn(
    workflow: MultiReviewWorkflow,
    provider: BuildPipelineProvider,
    session: MultiReviewAddressFindingsSession,
  ): Promise<
    | "pending"
    | { outcome: Exclude<InteractiveAddressFindingsTurnOutcome, "pending">; text?: string }
  > {
    const polls = (this.addressFindingsOutcomePolls.get(workflow.id) ?? 0) + 1;
    const exhausted = polls >= MAX_ADDRESS_FINDINGS_OUTCOME_POLLS;
    this.addressFindingsOutcomePolls.set(workflow.id, polls);
    let outcome: InteractiveAddressFindingsTurnOutcome = "unknown";
    if (this.options.interactiveAddressFindingsTurnOutcome) {
      try {
        outcome = await this.options.interactiveAddressFindingsTurnOutcome(workflow, session);
      } catch (error) {
        log.warn("fix-outcome.read-failed", { error: formatLogError(error) });
        outcome = "pending";
      }
      if ((outcome === "pending" || outcome === "unknown") && !exhausted) return "pending";
    }
    const settled = outcome === "pending" ? "unknown" : outcome;
    let text: string | undefined;
    try {
      text = lastAssistantText(
        await provider.messages(session.providerSessionId, {
          limit: Math.min(
            LAST_ASSISTANT_TEXT_READ_LIMIT,
            provider.messageReadLimit ?? LAST_ASSISTANT_TEXT_READ_LIMIT,
          ),
        }),
      );
    } catch (error) {
      log.warn("fix-session.read-failed", { error: formatLogError(error) });
      if (!exhausted) return "pending";
    }
    return { outcome: settled, ...(text === undefined ? {} : { text }) };
  }

  private async advanceCancellation(workflow: MultiReviewWorkflow, token: string): Promise<void> {
    // Old persisted cancelling records may still carry an undelivered intent.
    supersedePendingAutoPr(workflow);
    this.autoPrRetryAt.delete(workflow.id);
    const waiting: string[] = [];
    try {
      await this.cancelDisputedCheckRerun(workflow);
    } catch {
      workflow.error = "Cancellation is waiting for disputed validation to stop.";
      await this.save(workflow, token);
      return;
    }
    if (workflow.validationRun && ["planned", "running"].includes(workflow.validationRun.status)) {
      try {
        workflow.validationRun = await this.invoke<ReviewValidationRun>(
          "cancel_review_validation",
          {
            environmentId: workflow.environmentId,
            run: workflow.validationRun,
          },
        );
      } catch {
        waiting.push("validation commands have not stopped");
      }
    }

    for (const reviewer of workflow.reviewers) {
      if (reviewer.status !== "running" || !reviewer.providerSessionId) continue;
      const result = await this.abortSession(workflow, token, reviewer.providerSessionId, reviewer);
      if (!result.settled) waiting.push(`reviewer ${reviewer.id}: ${result.error}`);
    }
    if (workflow.addressFindingsSession?.status === "running") {
      const result = await this.abortSession(
        workflow,
        token,
        workflow.addressFindingsSession.providerSessionId,
        workflow.addressFindingsModel,
      );
      if (!result.settled) waiting.push(`Address Findings model: ${result.error}`);
    }
    if (workflow.reviewSession?.status === "running") {
      const result = await this.abortSession(
        workflow,
        token,
        workflow.reviewSession.providerSessionId,
        workflow.reviewSession,
      );
      if (!result.settled) waiting.push(`review preparation model: ${result.error}`);
    }
    const started = workflow.cancellingSince ? Date.parse(workflow.cancellingSince) : Number.NaN;
    const timedOut =
      Number.isFinite(started) &&
      Date.now() - started >= (this.options.cancellationDeadlineMs ?? CANCELLATION_DEADLINE_MS);
    if (waiting.length > 0 && !timedOut) {
      workflow.error =
        `Cancellation is waiting for provider sessions to stop: ${waiting.join("; ")}`.slice(
          0,
          4_096,
        );
      await this.save(workflow, token);
      return;
    }
    for (const reviewer of workflow.reviewers) {
      if (reviewer.status === "pending" || reviewer.status === "running") {
        reviewer.status = "cancelled";
      }
      clearReviewerAdmission(reviewer);
    }
    if (workflow.addressFindingsSession?.status === "running")
      workflow.addressFindingsSession.status = "cancelled";
    if (workflow.reviewSession?.status === "running") workflow.reviewSession.status = "cancelled";
    if (workflow.activeRequest) settleStepRuntime(workflow, workflow.activeRequest.kind);
    const cancelledResultKeys = [
      ...(workflow.activeRequest?.resultTransport === "tool-v1"
        ? [workflow.activeRequest.requestId]
        : []),
      ...workflow.reviewers.flatMap((reviewer) =>
        reviewer.resultTransport === "tool-v1" && reviewer.requestId ? [reviewer.requestId] : [],
      ),
    ];
    workflow.phase = "cancelled";
    delete workflow.testing?.active;
    if (timedOut && waiting.length > 0) {
      workflow.error =
        `Cancellation timed out while provider sessions were still active: ${waiting.join("; ")}`.slice(
          0,
          4_096,
        );
    } else {
      delete workflow.error;
    }
    await Promise.all(
      cancelledResultKeys.map((resultKey) =>
        this.options.workflowResults?.close(resultKey, "cancelled"),
      ),
    );
    delete workflow.cancellingSince;
    delete workflow.activeRequest;
    await this.save(workflow, token);
    await this.release(workflow, token);
  }

  private async abortSession(
    workflow: MultiReviewWorkflow,
    token: string,
    providerSessionId: string,
    selection: MultiReviewModelSelection,
  ): Promise<{ settled: boolean; error: string; status?: ProviderStatus }> {
    try {
      const provider = await this.provider(workflow, selection);
      await this.assertFence(workflow.id, token);
      let abortError: unknown;
      try {
        await provider.abort(providerSessionId);
        await this.assertFence(workflow.id, token);
      } catch (error) {
        if (error instanceof ControllerFenceError) throw error;
        abortError = error;
      }
      try {
        // Read as data: a session whose turn ended terminally is stopped, which
        // is what settles the abort. Letting that throw reported a successful
        // abort as unsettled whenever the provider explained why it failed.
        const { status } = await readProviderStatus(provider, providerSessionId);
        await this.assertFence(workflow.id, token);
        if (status === "idle" || status === "missing" || status === "error") {
          return { settled: true, error: "", status };
        }
        return {
          settled: false,
          error: abortError ? errorMessage(abortError) : `provider still reports ${status}`,
          status,
        };
      } catch (statusError) {
        if (statusError instanceof ControllerFenceError) throw statusError;
        return {
          settled: false,
          error: abortError
            ? `${errorMessage(abortError)}; status check failed: ${errorMessage(statusError)}`
            : `status check failed: ${errorMessage(statusError)}`,
        };
      }
    } catch (error) {
      if (error instanceof ControllerFenceError) throw error;
      return { settled: false, error: errorMessage(error) };
    }
  }

  /** Finish the destructive half of pause; safe to repeat before resume. */
  private async stopStepForPause(
    workflow: MultiReviewWorkflow,
    token: string,
    kind: MultiReviewStepKind,
  ): Promise<string[]> {
    const errors: string[] = [];
    if (kind === "consolidate") {
      try {
        await this.cancelDisputedCheckRerun(workflow);
      } catch (error) {
        errors.push(`disputed validation: ${errorMessage(error)}`);
      }
    }
    if (
      kind === "prepare" &&
      workflow.validationRun &&
      (workflow.validationRun.status === "planned" || workflow.validationRun.status === "running")
    ) {
      try {
        const cancelled = await this.invoke<ReviewValidationRun>("cancel_review_validation", {
          environmentId: workflow.environmentId,
          run: workflow.validationRun,
        });
        await this.assertFence(workflow.id, token);
        if (cancelled.status === "planned" || cancelled.status === "running") {
          workflow.validationRun = cancelled;
          errors.push(`validation: provider still reports ${cancelled.status}`);
        } else if (isMultiReviewTestStep(workflow)) {
          // Resume records what finished and runs only the rest.
          workflow.validationRun = cancelled;
          forgetSilentRunner(workflow.testing?.tests);
        } else {
          delete workflow.validationRun;
        }
      } catch (error) {
        if (error instanceof ControllerFenceError) throw error;
        errors.push(`validation: ${errorMessage(error)}`);
      }
    }

    const session =
      kind === "address-findings" ? workflow.addressFindingsSession : reviewSession(workflow);
    const selection =
      session ??
      (kind === "address-findings"
        ? workflow.addressFindingsModel
        : kind === "prepare"
          ? preparationModel(workflow)
          : consolidationModel(workflow));
    if (session?.status === "running") {
      const stopped = await this.abortSession(
        workflow,
        token,
        session.providerSessionId,
        selection,
      );
      if (!stopped.settled) {
        errors.push(`${stepModelLabel(kind)} session: ${stopped.error}`);
      } else {
        session.status = "idle";
        session.completedAt = nowIso();
        delete session.idleResultPolls;
        delete session.usageFinalizationPolls;
        delete session.observedRunning;
        delete session.progressAt;
        delete session.progressDigest;
        delete session.stalledSince;
        this.progress.forget(session.providerSessionId);
      }
    }

    if (errors.length === 0) {
      await this.supersedeRestartedResults(workflow, []);
      delete workflow.activeRequest;
      settleStepRuntime(workflow, kind);
    }
    return errors;
  }

  /**
   * Best-effort abort of a session this workflow is about to stop tracking.
   * Failure is tolerated: the retry must still proceed, and a provider that
   * cannot confirm the abort is no worse than the session being dropped.
   */
  private async abandonSession(
    workflow: MultiReviewWorkflow,
    selection: MultiReviewModelSelection,
    providerSessionId: string | undefined,
  ): Promise<void> {
    if (!providerSessionId) return;
    const key = this.providerKey(workflow, selection);
    try {
      // One-shot cleanup must not register the workflow as a long-lived user of
      // a provider it is about to stop tracking.
      const provider = await this.providerInstance(workflow, selection);
      await provider.abort(providerSessionId);
    } catch {
      // Intentionally ignored; the caller is discarding this session either way.
    } finally {
      await this.disposeProviderIfUnused(key);
    }
  }

  /** Deny late tool submissions owned by a generation being replaced. */
  private async supersedeRestartedResults(
    workflow: MultiReviewWorkflow,
    reviewers: MultiReviewWorkflow["reviewers"],
  ): Promise<void> {
    const keys = new Set<string>();
    const alreadyApplied = new Set(workflow.pendingResultConsumptions ?? []);
    if (workflow.activeRequest?.resultTransport === "tool-v1") {
      keys.add(workflow.activeRequest.requestId);
    }
    for (const reviewer of reviewers) {
      if (reviewer.resultTransport === "tool-v1" && reviewer.requestId) {
        keys.add(reviewer.requestId);
      }
    }
    for (const resultKey of alreadyApplied) keys.delete(resultKey);
    await Promise.all(
      Array.from(keys, (resultKey) => this.options.workflowResults?.close(resultKey, "superseded")),
    );
  }

  /**
   * The reviewer fan-out, as this workflow's owner sees it.
   *
   * Everything inside one reviewer's turn is the shared runner's business.
   * What stays here is what only Multi Review knows: where the state is
   * persisted, which lease fences it, and what the phase becomes once every
   * reviewer has settled.
   */
  private reviewFanoutHost(workflow: MultiReviewWorkflow, token: string): ReviewFanoutHost {
    // The host lives for one admission pass. Only a dispatch needs the target,
    // so a pass that just observes running reviewers reads no environment.
    let passTarget: Promise<"host" | "container"> | undefined;
    const targetForPass = () =>
      (passTarget ??= this.storage
        .getEnvironment(workflow.environmentId)
        .then((environment) => (environment?.environmentType === "local" ? "host" : "container")));
    // Snapshot mode checks the live worktree once per pass, as package mode
    // verifies its evidence once, and every reviewer prompt built in the pass
    // reuses that answer. A change after the check is seen by the next pass,
    // whose prompts then say so.
    let passSnapshot: Promise<ReturnType<typeof promptWorktreeSnapshot>> | undefined;
    const reviewSnapshotForPass = () =>
      (passSnapshot ??= this.reviewSnapshotForDispatch(workflow, token).then(
        promptWorktreeSnapshot,
      ));
    return {
      notesProjectId: workflow.projectId,
      beforeResult: (reviewer) => this.prepareReviewerWorkerMail(workflow, token, reviewer),
      workerMailTurn: async (reviewer) =>
        reviewer.sessionKey
          ? workerMailTurnFor({
              environmentId: workflow.environmentId,
              projectId: workflow.projectId,
              target: await targetForPass(),
              sessionKey: reviewer.sessionKey,
              agent: reviewer.agent,
              signer: this.options.workflowResults,
              resolveConnection: this.options.resolveWorkerToolConnection,
            })
          : undefined,
      workflowId: workflow.id,
      pollGate: {
        count: (scope) =>
          this.pollGate.count(scope, this.passTriggers.get(workflow.id) ?? "explicit"),
        exhausted: (scope, count, limit) => this.pollGate.exhausted(scope, count, limit),
        clear: (scope) => this.pollGate.clear(scope),
      },
      targetBranch: workflow.targetBranch,
      reviewInstruction: workflow.reviewInstruction,
      testCoverage: workflow.reviewTestCoverage,
      label: "Multi Review",
      environmentId: workflow.environmentId,
      sessionKeyFor: (reviewer) =>
        reviewer.sessionKey ?? reviewerSessionKey(workflow.id, reviewer.id),
      sessionLabelFor: (_reviewer, index) => `Multi Review · Reviewer ${index + 1}`,
      provider: (selection) => this.provider(workflow, selection),
      providerUnavailable: (selection, provider) =>
        this.evictUnreachableProvider(workflow, selection, provider),
      executionPolicy: () => this.executionPolicy(workflow),
      agentMcp: (selection, resultKey) =>
        this.workflowAgentMcp(workflow, resultKey, selection.agent, "Multi Review reviewer"),
      assertAgentToolsReachable: (selection) =>
        this.assertWorkflowAgentToolsReachable(workflow, "Multi Review reviewer", selection.agent),
      ...(this.options.artifactDispatch
        ? {
            artifactTurns: {
              dispatch: this.options.artifactDispatch,
              environmentId: workflow.environmentId,
              projectId: workflow.projectId,
            },
          }
        : {}),
      ...(this.options.workflowResults
        ? {
            supportsToolResult: (selection: MultiReviewModelSelection) =>
              this.workflowToolEnabled(selection.agent, MULTI_REVIEW_REVIEWER_RESULT_KIND),
            prepareResult: async (
              selection: MultiReviewModelSelection,
              requestId: string,
              schema: JsonSchema,
            ) =>
              this.options.workflowResults!.prepare({
                resultKey: requestId,
                kind: MULTI_REVIEW_REVIEWER_RESULT_KIND,
                environmentId: workflow.environmentId,
                projectId: workflow.projectId,
                provider: selection.agent,
                schema,
              }),
            projectResult: (requestId: string) =>
              this.options.workflowResults!.projection(requestId),
            heldResult: (requestId: string) =>
              this.options.workflowResults!.heldValidation(requestId),
            claimResultNudge: (requestId: string) =>
              this.options.workflowResults!.claimCommitNudge(requestId),
            readResult: <T>(requestId: string) =>
              this.options.workflowResults!.structured<T>(requestId),
            consumeResult: (requestId: string) => this.options.workflowResults!.consume(requestId),
            stageResultConsumption: (requestId: string) => {
              workflow.pendingResultConsumptions = Array.from(
                new Set([...(workflow.pendingResultConsumptions ?? []), requestId]),
              );
            },
            finishResultConsumption: (requestId: string) => {
              const pending = (workflow.pendingResultConsumptions ?? []).filter(
                (candidate) => candidate !== requestId,
              );
              if (pending.length > 0) workflow.pendingResultConsumptions = pending;
              else delete workflow.pendingResultConsumptions;
            },
            closeResult: (requestId: string, successorRequestId?: string) =>
              this.options.workflowResults!.close(requestId, "superseded", successorRequestId),
            resultRefusals: (requestId: string) =>
              workflowResultRefusals(this.options.workflowResults, requestId),
          }
        : {}),
      save: async () => {
        await this.save(workflow, token);
      },
      assertFence: () => this.assertFence(workflow.id, token),
      reviewerMode: reviewFanoutReviewerMode(workflow.reviewPackage),
      diffChunkCount: workflow.reviewPackage?.diffChunkCount,
      ...(workflow.reviewPackage
        ? {
            beforeAdmission: () => this.verifyReviewEvidence(workflow, token, "fanout"),
            reviewerPrompt: async (
              index: number,
              count: number,
              reviewer: MultiReviewWorkflow["reviewers"][number],
            ) =>
              createPackagedMultiReviewerPrompt({
                reviewPackage: workflow.reviewPackage!,
                reviewInstruction: workflow.reviewInstruction,
                testCoverage: workflow.reviewTestCoverage,
                testsRunLater: multiReviewTestsRunAfterFixes(workflow),
                reviewerNumber: index + 1,
                reviewerCount: count,
                lens: reviewer.lens,
              }),
          }
        : {
            beforeAdmission: async () => {
              await reviewSnapshotForPass();
            },
          }),
      reviewSnapshot: reviewSnapshotForPass,
      worktreeChangedDuringReview: () =>
        !workflow.reviewPackage && workflow.reviewSnapshotStale === true,
      resolveUnattendedInteractions: (provider, providerSessionId) =>
        this.resolveUnattendedInteractions(workflow, token, provider, providerSessionId),
      abandonSession: (selection, providerSessionId) =>
        this.abandonSession(workflow, selection, providerSessionId),
      ...(this.options.workflowResults
        ? {
            takeProvisionalFindings: (reviewer: MultiReviewWorkflow["reviewers"][number]) =>
              reviewer.requestId ? this.provisionalFindings.take(reviewer.requestId) : [],
          }
        : {}),
      captureReviewerUsage: true,
      progress: this.progress,
      stallWarningMs: this.stallWarningMs(),
      stallAbandonMs: this.stallAbandonMs(),
      concurrency: this.options.reviewFanoutConcurrency,
      efficiency: this.options.efficiency,
      efficiencyOwner: "multi-review",
    };
  }

  private async advanceReviewers(workflow: MultiReviewWorkflow, token: string): Promise<void> {
    // Reviewer admission decides a transport, so the rollout snapshot has to be
    // current before the runner asks whether tool mode is allowed.
    await this.workflowRollout.refresh();
    const runner = new ReviewFanoutRunner(this.reviewFanoutHost(workflow, token));
    const outcome = await runner.advanceReviewers(workflow.reviewers);
    if (outcome.kind === "working") return;
    if (outcome.kind === "ready") {
      await this.noteReviewWorktreeChange(workflow);
      workflow.phase = "consolidating";
      delete workflow.error;
      await this.save(workflow, token);
      return;
    }
    workflow.phase = "failed";
    workflow.error = outcome.error;
    await this.save(workflow, token);
    await this.release(workflow, token);
  }

  /**
   * Marks the review when the worktree moved under reviewers reading a package.
   * Stops nothing: the package is immutable, so the reports still describe what
   * they read. Preparation can leave paths uncommitted on purpose, so only a new
   * one counts. A worktree that cannot be read says nothing.
   */
  private async noteReviewWorktreeChange(workflow: MultiReviewWorkflow): Promise<void> {
    const reviewPackage = workflow.reviewPackage;
    if (!reviewPackage || workflow.reviewWorktreeChanged) return;
    const current = await probeReviewWorktree(
      (command, args) => this.invoke(command, args),
      workflow.environmentId,
    ).catch(() => null);
    if (!current || current.status === "unknown") return;
    const known = new Set(
      workflow.reviewPackagePaths ?? workflow.reviewWorktreeSnapshot?.paths ?? [],
    );
    const paths = current.status === "dirty" ? current.paths : [];
    if (current.head !== reviewPackage.headRef || paths.some((path) => !known.has(path))) {
      workflow.reviewWorktreeChanged = true;
    }
  }

  /**
   * The preparation, consolidation, and Address Findings session carries the same hazard as a reviewer: it
   * can report `running` forever while a sub-agent it is waiting on has stopped
   * producing anything. Abandoning it fails the workflow, which is recoverable
   * through Retry, rather than leaving it supervised indefinitely.
   */
  private async observeAddressFindingsSessionProgress(
    workflow: MultiReviewWorkflow,
    token: string,
    provider: BuildPipelineProvider,
    session: NonNullable<MultiReviewWorkflow["addressFindingsSession"]>,
    observedUsage: { sessionTokens?: number } | undefined,
    kind: MultiReviewStepKind,
  ): Promise<void> {
    const previousDigest = session.progressDigest;
    let usageChanged = await this.refreshAddressFindingsSessionUsage(
      workflow,
      token,
      provider,
      session,
      observedUsage,
      undefined,
    );
    const needsTranscriptUsage =
      this.validSessionTokens(observedUsage) === undefined &&
      provider.usageFromMessages !== undefined;
    let messages: Promise<unknown[]> | undefined;
    const observation = await this.progress.observe(
      session.providerSessionId,
      (known) => {
        // Usage metering reads its bounded (`usageMessageLimit`) tail only when
        // a probe is due. The progress sample prefers the provider's bounded
        // conditional snapshot and shares the usage read only as a fallback.
        if (needsTranscriptUsage) {
          const usageRead = this.readAddressFindingsSessionMessages(provider, session);
          // Awaited (and its failure logged) by the usage refresh below; this
          // keeps the rejection observed while the progress sample runs.
          usageRead.catch(() => undefined);
          messages = usageRead;
        }
        return readTranscriptProgressSample({
          provider,
          sessionId: session.providerSessionId,
          known,
          ...(messages ? { fallbackRead: () => messages! } : {}),
        });
      },
      session.progressDigest,
    );
    if (needsTranscriptUsage && messages) {
      const transcriptUsageChanged = await this.refreshAddressFindingsSessionUsage(
        workflow,
        token,
        provider,
        session,
        undefined,
        messages,
      );
      usageChanged = usageChanged || transcriptUsageChanged;
    }
    await this.assertFence(workflow.id, token);
    const decision = commitProgressObservation(session, observation);
    if (decision === "reset" || decision === "hold") {
      await this.save(workflow, token);
      return;
    }
    const changed = usageChanged || session.progressDigest !== previousDigest;
    const elapsedMs = noProgressElapsedMs(session.progressAt, session.startedAt);
    if (elapsedMs === null) {
      if (changed) await this.save(workflow, token);
      return;
    }
    if (elapsedMs >= this.stallAbandonMs()) {
      await this.abandonSession(workflow, session, session.providerSessionId);
      this.progress.forget(session.providerSessionId);
      throw new Error(
        `The ${stepModelLabel(kind)} session produced no activity for ${stalledMinutes(elapsedMs)} minutes`,
      );
    }
    if (elapsedMs >= this.stallWarningMs() && session.stalledSince === undefined) {
      session.stalledSince = nowIso();
      await this.save(workflow, token);
      return;
    }
    if (changed) await this.save(workflow, token);
  }

  /**
   * Reads the transcript tail once for the providers that meter usage from it.
   * Bounded by the provider's `usageMessageLimit` (OpenCode: its retained
   * history window); a provider without one would need every message.
   *
   * The promise deliberately remains rejectable. The progress tracker treats a
   * failed read as "nothing learned", while usage metering catches and logs the
   * same rejection without failing the supervised turn.
   */
  private readAddressFindingsSessionMessages(
    provider: BuildPipelineProvider,
    session: NonNullable<MultiReviewWorkflow["addressFindingsSession"]>,
  ): Promise<unknown[]> {
    const limit = provider.usageMessageLimit;
    return provider.messages(session.providerSessionId, limit === undefined ? {} : { limit });
  }

  private validSessionTokens(usage: { sessionTokens?: number } | undefined): number | undefined {
    const reported = usage?.sessionTokens;
    return typeof reported === "number" && Number.isSafeInteger(reported) && reported >= 0
      ? reported
      : undefined;
  }

  /**
   * Copies the session's cumulative token counter into the workflow and
   * attributes the growth since dispatch to the step that is running.
   *
   * One session serves all three steps, so its counter alone cannot say what
   * preparation cost as distinct from consolidation. The dispatch baseline is
   * the difference, and the step keeps the delta after the session moves on.
   */
  private async refreshAddressFindingsSessionUsage(
    workflow: MultiReviewWorkflow,
    token: string,
    provider: BuildPipelineProvider,
    session: NonNullable<MultiReviewWorkflow["addressFindingsSession"]>,
    observedUsage: { sessionTokens?: number } | undefined,
    messages: Promise<unknown[]> | undefined,
    runtimeKind?: MultiReviewStepKind,
  ): Promise<boolean> {
    try {
      const observed = this.validSessionTokens(observedUsage);
      const usage =
        observed === undefined && provider.usageFromMessages && messages
          ? provider.usageFromMessages(await messages)
          : undefined;
      const reported = observed ?? this.validSessionTokens(usage);
      if (reported === undefined) return false;
      await this.assertFence(workflow.id, token);
      const tokenCount = Math.max(session.tokenCount ?? 0, reported);
      const kind = runtimeKind ?? workflow.activeRequest?.kind;
      const runtime = kind ? workflow.stepRuntimes?.[kind] : undefined;
      const stepTokens =
        runtime?.tokenBaseline === undefined
          ? undefined
          : Math.max(0, tokenCount - runtime.tokenBaseline);
      if (
        session.tokenCount === tokenCount &&
        (runtime === undefined || runtime.tokenCount === stepTokens)
      ) {
        return false;
      }
      session.tokenCount = tokenCount;
      if (runtime) runtime.tokenCount = stepTokens;
      return true;
    } catch (error) {
      if (error instanceof ControllerFenceError) throw error;
      log.warn("fix-usage.read-failed", { error: formatLogError(error) });
      return false;
    }
  }

  private stallWarningMs(): number {
    return this.options.stallWarningMs ?? DEFAULT_STALL_WARNING_MS;
  }

  private stallAbandonMs(): number {
    return this.options.stallAbandonMs ?? DEFAULT_STALL_ABANDON_MS;
  }

  /**
   * Re-runs the panel's disputed checks through the environment's validation
   * worker, against the sealed plan at the package's commit. Stateless: the
   * run id is derived from the workflow and package, so every pass (and a
   * restart) joins the same environment-owned run.
   */
  private disputedCheckReruns(
    workflow: MultiReviewWorkflow,
  ): Promise<DisputedCheckReruns | "pending"> {
    return settleDisputedCheckReruns({
      ...this.disputedCheckInput(workflow),
      control: (run) =>
        this.invoke<ReviewValidationRun>("start_review_validation", {
          environmentId: workflow.environmentId,
          run,
          targetBranch: workflow.reviewPackage?.targetBranch ?? workflow.targetBranch,
          targetCommit: workflow.reviewPackage?.baseRef,
        }),
    });
  }

  private disputedCheckInput(workflow: MultiReviewWorkflow) {
    const plan = workflow.validationRun?.plan;
    return {
      disputes: disputedReviewChecks(completedReviewerReports(workflow.reviewers), plan),
      plan,
      headRef: workflow.reviewPackage?.headRef ?? "",
      scopeKey: `multi-review\0${workflow.id}\0${workflow.reviewPackage?.id ?? ""}\0${workflow.activeRequest?.requestId ?? ""}`,
    };
  }

  private async cancelDisputedCheckRerun(workflow: MultiReviewWorkflow): Promise<void> {
    if (workflow.activeRequest?.kind !== "consolidate") return;
    const request = disputedCheckRerunRequest(this.disputedCheckInput(workflow));
    if (request?.run) {
      await this.invoke("cancel_review_validation", {
        environmentId: workflow.environmentId,
        run: request.run,
      });
    }
  }

  private async advanceValidation(workflow: MultiReviewWorkflow, token: string): Promise<void> {
    let run = workflow.validationRun!;
    if (run.status === "planned" || run.status === "running") {
      const { environmentId } = workflow;
      const current = run;
      const request =
        workflow.validationStopRequested === true
          ? "cancel"
          : run.status === "planned"
            ? "start"
            : "status";
      run = await askValidationRun({
        run,
        request,
        send: () => this.invoke(`${request}_review_validation`, { environmentId, run: current }),
        environment: () => this.storage.getEnvironment(environmentId),
      });
      await this.assertFence(workflow.id, token);
      if (run === current) return;
      workflow.validationRun = run;
      await this.save(workflow, token);
      if (run.status === "planned" || run.status === "running") return;
    }
    const preparation = validationPreparation(run, {
      allowCancelled: workflow.validationStopRequested === true,
    });
    const sealingStarted = Date.now();
    const generated = await this.invoke<unknown>("generate_review_package", {
      environmentId: workflow.environmentId,
      packageId: run.id,
      round: 1,
      targetBranch: workflow.targetBranch,
      preparation,
      expectedHead: run.plan.headRef,
      validationPlan: run.plan,
    });
    await this.assertFence(workflow.id, token);
    run.sealingDurationMs = Date.now() - sealingStarted;
    workflow.reviewPackage = parseReviewPackageReference(generated, {
      id: run.id,
      round: 1,
      targetBranch: workflow.targetBranch,
    });
    workflow.reviewPackagePaths = (
      await this.captureReviewWorktreeSnapshot(workflow.environmentId)
    ).paths;
    workflow.phase = "reviewing";
    delete workflow.validationStopRequested;
    settleStepRuntime(workflow, "prepare");
    delete workflow.activeRequest;
    delete workflow.reviewSnapshotStale;
    delete workflow.reviewWorktreeChanged;
    await this.save(workflow, token);
  }

  /** Journals a step's next request in `session`, ready to dispatch; the caller saves it. */
  private async beginStepRequest(
    workflow: MultiReviewWorkflow,
    session: MultiReviewAddressFindingsSession,
    kind: MultiReviewStepKind,
    agent: MultiReviewModelSelection["agent"],
  ): Promise<void> {
    const requestId = randomUUID();
    await this.workflowRollout.refresh();
    // An unattended Address Findings turn takes the setting as it starts.
    if (kind === "address-findings") {
      recordAddressFindingsPreExistingFailures(
        workflow,
        requestId,
        await this.addressFindingsPreExistingFailures(),
      );
    }
    const usesTool = this.workflowToolEnabled(agent, this.stepResultKind(workflow, kind));
    workflow.activeRequest = {
      kind,
      requestId,
      state: "prepared",
      resultTransport: usesTool ? "tool-v1" : "structured-output-v1",
      ...(usesTool ? { resultSubmission: "preparing" as const } : {}),
      createdAt: nowIso(),
    };
    const previousRequestId = session.requestIds.at(-1);
    recordSessionRequest(session, requestId);
    session.status = "running";
    session.startedAt = nowIso();
    delete session.completedAt;
    delete session.progressAt;
    delete session.progressDigest;
    delete session.stalledSince;
    beginStepRuntime(workflow, kind, session);
    // A resumed session reports again: what a refusal listed before the pause
    // still counts. Before the save, so a crash between the two loses nothing:
    // the next resume names its own request instead.
    if (previousRequestId && usesTool)
      this.options.workflowResults?.carryRefusedEntries(previousRequestId, requestId);
  }

  private async advanceAddressFindingsModel(
    workflow: MultiReviewWorkflow,
    token: string,
  ): Promise<void> {
    if (workflow.phase === "preparing" && isMultiReviewTestStep(workflow)) {
      await this.testStep.advance(workflow);
      if (!isSupervisedPhase(workflow.phase)) await this.release(workflow, token);
      return;
    }
    if (workflow.phase === "preparing" && workflow.validationRun) {
      await this.advanceValidation(workflow, token);
      return;
    }
    const preparing = workflow.phase === "preparing";
    const coordinating = preparing || workflow.phase === "consolidating";
    const separateReviewSession =
      coordinating &&
      (workflow.reviewModel !== undefined || workflow.consolidationModel !== undefined);
    const selection = preparing
      ? preparationModel(workflow)
      : workflow.phase === "consolidating"
        ? consolidationModel(workflow)
        : workflow.addressFindingsModel;
    let provider: BuildPipelineProvider;
    try {
      provider = await this.provider(workflow, selection);
    } catch (error) {
      const request = workflow.activeRequest;
      const session = coordinating ? reviewSession(workflow) : workflow.addressFindingsSession;
      if (
        session &&
        request &&
        (request.state === "sent" || request.state === "dispatching") &&
        (error instanceof ProviderUnreachableError ||
          (typeof error === "object" &&
            error !== null &&
            "retryable" in error &&
            error.retryable === true))
      ) {
        await this.recordUnavailableStep(
          workflow,
          token,
          request,
          stepModelLabel(request.kind),
          selection.agent,
          error,
        );
        return;
      }
      throw error;
    }
    await this.assertFence(workflow.id, token);
    let session = coordinating ? reviewSession(workflow) : workflow.addressFindingsSession;
    // Consolidation only merges the reviewer reports, so it gains nothing from
    // preparation's context and should not carry its tokens. A fresh session
    // also gets the consolidation turn's own configuration: Codex keeps a
    // loaded thread's MCP servers when it is resumed.
    const leavingPreparation =
      session?.openedFor === "prepare" &&
      workflow.phase === "consolidating" &&
      !workflow.activeRequest;
    const modelChanged = session !== undefined && !sameModelSelection(session, selection);
    if (session && coordinating && (leavingPreparation || modelChanged)) {
      // An idle preparation session only moves aside; aborting it would not
      // change anything and its provider is the one consolidation is about to use.
      if (modelChanged || session.status === "running") {
        await this.abandonSession(workflow, session, session.providerSessionId);
      }
      this.progress.forget(session.providerSessionId);
      if (leavingPreparation) workflow.preparationSession = session;
      clearReviewSession(workflow);
      session = undefined;
      await this.save(workflow, token);
    }
    if (!session) {
      if (preparing && workflow.preparationSession) {
        const retained = workflow.preparationSession;
        const retainedProvider = await this.provider(workflow, retained);
        if (retainedProvider.closeSession) {
          await retainedProvider.closeSession(retained.providerSessionId);
        } else {
          await retainedProvider.abort(retained.providerSessionId);
          const observed = await readProviderStatus(retainedProvider, retained.providerSessionId);
          if (observed.status === "running" || observed.status === "blocked") {
            throw new Error(`Preparation session remained ${observed.status} after abort`);
          }
        }
        await this.assertFence(workflow.id, token);
        this.progress.forget(retained.providerSessionId);
        delete workflow.preparationSession;
        await this.save(workflow, token);
      }
      const sessionKey = separateReviewSession
        ? (workflow.reviewSessionKey ?? reviewSessionKey(workflow.id))
        : (workflow.addressFindingsSessionKey ?? addressFindingsSessionKey(workflow.id));
      const providerSessionId = await provider.createSession(
        "review",
        preparing ? "Multi Review · Prepare review package" : "Multi Review · Consolidation",
        {
          clientSessionKey: sessionKey,
          ...(preparing ? multiReviewStepTurnOptions("prepare") : READ_ONLY_REPORT_TURN),
          model: selection.model === "default" ? undefined : selection.model,
          effort: await this.consolidationEffort(workflow, selection, provider),
          ...(typeof selection.fastMode === "boolean" ? { fastMode: selection.fastMode } : {}),
          policy: await this.executionPolicy(workflow),
          interaction: {
            origin: "automated-review",
            interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
            phase: "review",
            workflowId: workflow.id,
            provider: selection.agent,
            fence: sessionKey,
          },
        },
      );
      await this.assertFence(workflow.id, token);
      session = {
        ...selection,
        sessionKey,
        providerSessionId,
        openedFor: preparing
          ? "prepare"
          : workflow.phase === "consolidating"
            ? "consolidate"
            : "address-findings",
        requestIds: [],
        status: "running",
        startedAt: nowIso(),
      };
      if (separateReviewSession) {
        workflow.reviewSession = session;
        workflow.reviewSessionKey = sessionKey;
      } else {
        workflow.addressFindingsSession = session;
        workflow.addressFindingsSessionKey = sessionKey;
      }
      await this.save(workflow, token);
    }
    provider.registerSession?.(session.providerSessionId, {
      origin: "automated-review",
      interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
      phase: workflow.phase === "addressing-findings" ? "address-findings" : "review",
      workflowId: workflow.id,
      provider: selection.agent,
      fence: session.sessionKey,
    });
    let runtimeBackfilled = backfillActiveStepRuntime(workflow, session);
    if (
      !workflow.stepRuntimes &&
      !workflow.activeRequest &&
      workflow.phase === "consolidating" &&
      session.completedAt
    ) {
      workflow.stepRuntimes = {
        prepare: {
          startedAt: session.startedAt,
          completedAt: session.completedAt,
          ...(session.tokenCount === undefined ? {} : { tokenCount: session.tokenCount }),
          tokenBaseline: 0,
        },
      };
      runtimeBackfilled = true;
    }
    if (runtimeBackfilled) await this.save(workflow, token);
    if (!workflow.activeRequest) {
      const kind = preparing
        ? "prepare"
        : workflow.phase === "addressing-findings"
          ? "address-findings"
          : "consolidate";
      await this.beginStepRequest(workflow, session, kind, selection.agent);
      await this.save(workflow, token);
    }
    const request = workflow.activeRequest!;
    const modelLabel = stepModelLabel(request.kind);
    const resultLabel = stepResultLabel(request.kind);
    if (request.state === "prepared") {
      // Built while the dispatch is still unjournaled, for the same reason the
      // reviewer prompt is: the worktree probe must not widen the window in
      // which a crash leaves the turn ambiguous. A schema repair, result
      // reminder or restart continuation follows up in the same session, on
      // evidence it already has, and is not re-gated.
      let prompt = request.schemaRepairPrompt ?? request.continuationPrompt;
      if (!prompt) {
        if (request.kind === "prepare") {
          prompt = workflow.testing
            ? multiReviewPreparationPrompt(workflow.targetBranch)
            : reviewValidationDiscoveryPrompt(workflow.targetBranch);
        } else if (request.kind === "consolidate") {
          const reviewSnapshot = workflow.reviewPackage
            ? undefined
            : await this.reviewSnapshotForDispatch(workflow, token);
          if (workflow.reviewPackage) {
            await this.verifyReviewEvidence(workflow, token, "consolidation");
          }
          prompt = createMultiReviewConsolidationPrompt({
            targetBranch: workflow.targetBranch,
            worktree: reviewSnapshot ? promptWorktreeSnapshot(reviewSnapshot) : undefined,
            worktreeChangedDuringReview:
              !workflow.reviewPackage && workflow.reviewSnapshotStale === true,
            reviewPackage: workflow.reviewPackage,
            reports: consolidationReports(workflow.reviewers),
            testCoverage: workflow.reviewTestCoverage,
            testsRunLater: multiReviewTestsRunAfterFixes(workflow),
            validationPlan: workflow.validationRun?.plan,
            // Only the result tool's slot fills the scope lists in; a
            // provider-enforced schema still takes the full report.
            scopeFilledByBackend:
              request.resultTransport === "tool-v1" &&
              consolidationScopeFilledByBackend(workflow.reviewers, workflow.validationRun?.plan),
            onEvidenceStats: (stats) =>
              recordEfficiency(this.options.efficiency, {
                owner: "multi-review",
                operation: "consolidation.input",
                phase: "consolidating",
                reviewers: stats.reviewers,
                count: stats.sourceFindings,
                bytes: stats.compactBytes,
              }),
          });
        } else {
          const checks = await verifyAddressFindingsValidation(
            workflow.environmentId,
            workflow.reviewPackage,
            this.options.verifyAddressFindingsPackage,
          );
          prompt = addressFindingsReportPrompt(
            workflow.consolidatedReport!,
            [
              multiReviewAddressFindingsValidationInstruction(
                workflow.reviewPackage,
                workflow.targetBranch,
                false,
                checks,
                addressFindingsRepairs.get(workflow)?.policy ?? "excuse",
              ),
              workflow.reviewPackage ? MULTI_REVIEW_STRUCTURED_VALIDATION_REPORTING : "",
            ]
              .filter(Boolean)
              .join("\n\n"),
          );
        }
      }
      await this.assertFence(workflow.id, token);
      const schema =
        request.kind === "prepare"
          ? workflow.testing
            ? IMPLEMENTATION_HANDOVER_JSON_SCHEMA
            : REVIEW_VALIDATION_PLAN_SCHEMA
          : request.kind === "consolidate"
            ? (STRUCTURED_REVIEW_REPORT_JSON_SCHEMA as JsonSchema)
            : MULTI_REVIEW_ADDRESS_FINDINGS_RESULT_JSON_SCHEMA;
      const resultKind = this.stepResultKind(workflow, request.kind);
      const stage = `Multi Review ${modelLabel} step`;
      let agentMcp: AgentToolConnection | undefined;
      if (request.resultTransport === "tool-v1") {
        agentMcp = await this.workflowAgentMcp(workflow, request.requestId, selection.agent, stage);
      } else {
        await this.assertWorkflowAgentToolsReachable(workflow, stage, selection.agent);
      }
      if (request.resultTransport === "tool-v1" && this.options.workflowResults) {
        await this.options.workflowResults.prepare({
          resultKey: request.requestId,
          kind: resultKind,
          environmentId: workflow.environmentId,
          projectId: workflow.projectId,
          provider: selection.agent,
          schema,
          ...(request.kind === "consolidate"
            ? {
                context: consolidationResultContext(
                  workflow.reviewers,
                  workflow.validationRun?.plan,
                ),
              }
            : request.kind === "address-findings"
              ? { context: { type: "multi-review-address-findings" } }
              : {}),
        });
      }
      // Same reason as the reviewer dispatch: pay the cold start before the
      // at-most-once window rather than inside it.
      await attachAgentBeforeDispatch(
        provider,
        session.providerSessionId,
        agentMcp
          ? {
              agentMcp,
              workflowResultTool: workflowResultToolName(resultKind),
            }
          : undefined,
      );
      request.state = "dispatching";
      await this.save(workflow, token);
      try {
        await provider.send(
          session.providerSessionId,
          request.resultTransport === "tool-v1"
            ? `${prompt}\n\n${workflowResultInstruction(resultKind, request.requestId, {
                keyless: agentMcp?.sessionBound,
              })}`
            : prompt,
          {
            requestId: request.requestId,
            notesProjectId: workflow.projectId,
            schema: request.resultTransport === "tool-v1" ? undefined : schema,
            ...multiReviewStepTurnOptions(request.kind),
            preventPlanMode: true,
            model: selection.model === "default" ? undefined : selection.model,
            effort: selection.reasoningEffort,
            ...(typeof selection.fastMode === "boolean" ? { fastMode: selection.fastMode } : {}),
            ...(agentMcp ? { agentMcp } : {}),
            // Grok and Pi gate a read-only turn's tools in the bridge and let
            // the attempt's own result tools through only for this key.
            ...(agentMcp
              ? {
                  workflowResultTool: workflowResultToolName(resultKind),
                  workflowResultKey: request.requestId,
                }
              : {}),
          },
        );
      } catch (error) {
        if (error instanceof AmbiguousPromptDispatchError) return;
        request.state = "prepared";
        await this.save(workflow, token);
        if (error instanceof ProviderDispatchPreparationError) return;
        throw error;
      }
      await this.assertFence(workflow.id, token);
      request.state = "sent";
      delete request.continuationPrompt;
      await this.save(workflow, token);
    }
    if (request.state === "dispatching") {
      // Only this request's acceptance can settle a recovered dispatch intent.
      // An idle/error session may still describe its superseded request.
      const acceptance = await recoveredDispatchAcceptance(
        provider,
        session.providerSessionId,
        request.requestId,
        request.resultTransport === "tool-v1"
          ? () => this.options.workflowResults?.structured<unknown>(request.requestId)
          : undefined,
      );
      await this.assertFence(workflow.id, token);
      if (acceptance === "absent") {
        // Proven never delivered: back to `prepared`, as after a send refused
        // before the prompt was written, so the next pass sends it again under
        // the same id.
        delete request.idleResultPolls;
        this.pollGate.clear(`${workflow.id}\0${request.requestId}\0idle`);
        request.state = "prepared";
        await this.save(workflow, token);
        return;
      }
      if (acceptance !== "dispatched" && acceptance !== "pending") {
        const scope = `${request.requestId}\0idle`;
        if (!this.countPoll(workflow.id, scope)) return;
        request.idleResultPolls = Math.min(
          (request.idleResultPolls ?? 0) + 1,
          MAX_IDLE_RESULT_POLLS,
        );
        await this.save(workflow, token);
        if (
          request.idleResultPolls >= MAX_IDLE_RESULT_POLLS ||
          this.pollsExhausted(workflow.id, scope, request.idleResultPolls, MAX_IDLE_RESULT_POLLS)
        ) {
          throw new Error(`The ${modelLabel} dispatch acceptance could not be confirmed`);
        }
        return;
      }
      delete request.idleResultPolls;
      this.pollGate.clear(`${workflow.id}\0${request.requestId}\0idle`);
      request.state = "sent";
      delete request.continuationPrompt;
      await this.save(workflow, token);
    }
    // Read as data so the terminal-failure branch below fires whether or not
    // the provider explained itself, and can report the explanation when it did.
    let observation: Awaited<ReturnType<typeof readProviderStatus>>;
    try {
      observation = await observeUnattendedSession({
        provider,
        sessionId: session.providerSessionId,
        requestId: request.requestId,
        answerInteractions: () =>
          this.resolveUnattendedInteractions(workflow, token, provider, session.providerSessionId),
      });
    } catch (error) {
      if (!(error instanceof ProviderUnreachableError)) throw error;
      // A bridge that cannot be reached is an observation fault, not the
      // step's, exactly as for a reviewer: keep the request and drop the
      // cached connection, so the next pass reconnects (which restarts a local
      // bridge that died) and reads the turn's own outcome, a restart
      // interruption included. The idle-poll bound still ends a bridge that
      // never comes back.
      await this.evictUnreachableProvider(workflow, selection, provider);
      await this.recordUnavailableStep(
        workflow,
        token,
        request,
        modelLabel,
        selection.agent,
        error,
      );
      return;
    }
    const { status, error: statusDetail, failureKind } = observation;
    await this.assertFence(workflow.id, token);
    // Consolidation is a read-only turn; where its commands ran without the
    // provider's sandbox, its step says so. Kept once seen.
    const stepRuntime = workflow.stepRuntimes?.[request.kind];
    if (
      request.kind === "consolidate" &&
      stepRuntime &&
      observation.commandSandboxOff !== undefined &&
      stepRuntime.commandSandboxOff !== observation.commandSandboxOff
    ) {
      stepRuntime.commandSandboxOff = observation.commandSandboxOff;
      await this.save(workflow, token);
    }
    if ((status === "idle" || status === "error") && observation.turnSettled === false) return;
    if (status === "running") {
      if (request.idleResultPolls !== undefined || request.usageFinalizationPolls !== undefined) {
        delete request.idleResultPolls;
        delete request.usageFinalizationPolls;
        this.pollGate.clear(`${workflow.id}\0${request.requestId}\0idle`);
        this.pollGate.clear(`${workflow.id}\0${request.requestId}\0usage`);
        await this.save(workflow, token);
      }
      await this.observeAddressFindingsSessionProgress(
        workflow,
        token,
        provider,
        session,
        observation.contextUsage,
        request.kind,
      );
      return;
    }
    const terminalMessages =
      this.validSessionTokens(observation.contextUsage) === undefined && provider.usageFromMessages
        ? this.readAddressFindingsSessionMessages(provider, session)
        : undefined;
    const usageChanged = await this.refreshAddressFindingsSessionUsage(
      workflow,
      token,
      provider,
      session,
      observation.contextUsage,
      terminalMessages,
    );
    if (usageChanged) await this.save(workflow, token);
    if (status === "blocked") {
      // Unattended interactions were already resolved above; a provider still
      // reporting blocked cannot be waited on indefinitely.
      const scope = `${request.requestId}\0idle`;
      if (!this.countPoll(workflow.id, scope)) return;
      request.idleResultPolls = Math.min((request.idleResultPolls ?? 0) + 1, MAX_IDLE_RESULT_POLLS);
      await this.save(workflow, token);
      if (
        request.idleResultPolls >= MAX_IDLE_RESULT_POLLS ||
        this.pollsExhausted(workflow.id, scope, request.idleResultPolls, MAX_IDLE_RESULT_POLLS)
      ) {
        throw new Error(`The ${modelLabel} model stayed blocked without a resolvable interaction`);
      }
      return;
    }
    const sessionFailure = () =>
      new Error(
        status === "missing"
          ? `The ${modelLabel} session no longer exists`
          : statusDetail
            ? `The ${modelLabel} session failed: ${statusDetail}`
            : `The ${modelLabel} session failed`,
      );
    // A provider restart that cut the turn short is not the model's failure:
    // a result it already submitted is still accepted below, and otherwise
    // the same session continues the step once.
    const restartInterrupted = status === "error" && observation.interruption === "restart";
    // A 5-hour or weekly limit stopping the turn is not the model's failure either, when
    // automatic switching moved this machine to another account.
    // A sibling's resend can replace the bridge while this request's limit
    // decision waits; the replacement reports idle without the old error.
    const limitPending = pendingUsageLimitStop(provider, {
      status,
      settled: observation.backgroundWorkLive !== true,
      requestId: request.requestId,
    });
    let usageLimitResend = false;
    if ((status === "error" && !restartInterrupted) || limitPending) {
      const verdict = await provider.usageLimitStop?.({
        environmentId: workflow.environmentId,
        requestId: request.requestId,
        error: statusDetail,
        ...(failureKind ? { failureKind } : {}),
        resends: request.usageLimitResends ?? 0,
        turnStartedAt: request.createdAt,
        session: { label: "Multi Review session" },
      });
      await this.assertFence(workflow.id, token);
      if (verdict === "wait") return;
      usageLimitResend = verdict === "resend";
    }
    if ((status === "error" && !restartInterrupted && !usageLimitResend) || status === "missing") {
      throw sessionFailure();
    }
    if (request.resultTransport === "tool-v1") {
      request.resultSubmission = await this.options.workflowResults?.projection(request.requestId);
    }
    const result =
      request.resultTransport === "tool-v1"
        ? ((await this.options.workflowResults?.structured<unknown>(request.requestId)) ?? null)
        : await provider.structured<unknown>(session.providerSessionId, request.requestId);
    await this.assertFence(workflow.id, token);
    // A pending decision that ended in stop keeps only a submitted result.
    if (limitPending && !usageLimitResend && result?.ok !== true) throw sessionFailure();
    // An interrupted structured-output turn records a provider failure, not a
    // result; only an accepted result outlives the restart.
    if (usageLimitResend && result?.ok !== true) {
      const toolResult = request.resultTransport === "tool-v1";
      request.usageLimitResends = (request.usageLimitResends ?? 0) + 1;
      await this.prepareStepFollowUp(workflow, token, request, session, {
        prompt: workflowUsageLimitContinuationPrompt({
          workLabel: stepWorkLabel(request.kind),
          resultLabel,
          ...(toolResult
            ? { toolName: workflowResultToolName(this.stepResultKind(workflow, request.kind)) }
            : {}),
        }),
      });
      // The next pass reconnects, which is what moves the bridge to the new account.
      await this.evictUnreachableProvider(workflow, selection, provider);
      return;
    }
    if (restartInterrupted && result?.ok !== true) {
      if (request.restartContinuationSent === true) throw sessionFailure();
      const toolResult = request.resultTransport === "tool-v1";
      await this.prepareStepFollowUp(workflow, token, request, session, {
        prompt: workflowRestartContinuationPrompt({
          workLabel: stepWorkLabel(request.kind),
          resultLabel,
          ...(toolResult
            ? { toolName: workflowResultToolName(this.stepResultKind(workflow, request.kind)) }
            : {}),
        }),
        spend: "restartContinuationSent",
      });
      return;
    }
    if (!result) {
      if (observation.backgroundWorkLive) {
        // Waiting on background agents it launched is progress, not idleness;
        // the transcript stall clock still bounds it.
        if (request.idleResultPolls !== undefined || request.usageFinalizationPolls !== undefined) {
          delete request.idleResultPolls;
          delete request.usageFinalizationPolls;
          this.pollGate.clear(`${workflow.id}\0${request.requestId}\0idle`);
          this.pollGate.clear(`${workflow.id}\0${request.requestId}\0usage`);
          await this.save(workflow, token);
        }
        await this.observeAddressFindingsSessionProgress(
          workflow,
          token,
          provider,
          session,
          observation.contextUsage,
          request.kind,
        );
        return;
      }
      const scope = `${request.requestId}\0idle`;
      if (!this.countPoll(workflow.id, scope)) return;
      request.idleResultPolls = Math.min((request.idleResultPolls ?? 0) + 1, MAX_IDLE_RESULT_POLLS);
      await this.save(workflow, token);
      if (
        request.idleResultPolls >= MAX_IDLE_RESULT_POLLS ||
        this.pollsExhausted(workflow.id, scope, request.idleResultPolls, MAX_IDLE_RESULT_POLLS)
      ) {
        if (request.resultTransport !== "tool-v1") {
          throw new Error(
            `The ${modelLabel} model became idle without returning its ${resultLabel}`,
          );
        }
        const finalText = await provider
          .messages(session.providerSessionId, {
            limit: Math.min(
              LAST_ASSISTANT_TEXT_READ_LIMIT,
              provider.messageReadLimit ?? LAST_ASSISTANT_TEXT_READ_LIMIT,
            ),
          })
          .then(lastAssistantText, () => undefined);
        // The same one reminder a reviewer gets. Accepted-but-unread and
        // budget-exhausted slots are not a delivery gap another turn can close.
        if (
          request.resultReminderSent !== true &&
          request.resultSubmission !== "received" &&
          request.resultSubmission !== "needs-attention"
        ) {
          await this.prepareStepFollowUp(workflow, token, request, session, {
            prompt: workflowResultReminderPrompt({
              resultLabel,
              toolName: workflowResultToolName(this.stepResultKind(workflow, request.kind)),
              submission: request.resultSubmission,
              finalText,
              workLabel: stepWorkLabel(request.kind),
              refusals: workflowResultRefusals(this.options.workflowResults, request.requestId),
            }),
            spend: "resultReminderSent",
          });
          return;
        }
        throw new Error(
          missingWorkflowResultMessage({
            subject: `The ${modelLabel} model`,
            resultLabel,
            toolName: workflowResultToolName(this.stepResultKind(workflow, request.kind)),
            submission: request.resultSubmission,
            finalText,
            refusals: workflowResultRefusals(this.options.workflowResults, request.requestId),
          }),
        );
      }
      return;
    }
    if (
      observation.usagePending === true &&
      (request.usageFinalizationPolls ?? 0) < REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS &&
      !this.pollsExhausted(
        workflow.id,
        `${request.requestId}\0usage`,
        request.usageFinalizationPolls ?? 0,
        REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS,
      )
    ) {
      if (!this.countPoll(workflow.id, `${request.requestId}\0usage`)) return;
      request.usageFinalizationPolls = (request.usageFinalizationPolls ?? 0) + 1;
      await this.save(workflow, token);
      return;
    }
    delete request.usageFinalizationPolls;
    if (request.kind === "prepare") {
      if (
        !result.ok &&
        result.error.code !== "schema_retry_exhausted" &&
        result.error.code !== "malformed_output"
      )
        throw new Error(result.error.message);
      if (workflow.testing) {
        await this.finishPreparationHandover(workflow, token, request, session, result);
        return;
      }
      if (
        result.ok &&
        result.value &&
        typeof result.value === "object" &&
        "commands" in result.value
      ) {
        let plan;
        try {
          plan = parseReviewValidationPlan(result.value);
        } catch (error) {
          await this.prepareAddressFindingsSessionSchemaRepair(
            workflow,
            token,
            request,
            session,
            FixResultValidationError.from(error),
          );
          return;
        }
        workflow.validationRun = newReviewValidationRun(`review-validation-${randomUUID()}`, plan);
        workflow.validationRun.discoveryDurationMs = Math.max(
          0,
          Date.now() - Date.parse(session.startedAt),
        );
        session.status = "idle";
        session.completedAt = nowIso();
        delete session.stalledSince;
        this.stageWorkflowResultConsumption(workflow, request);
        await this.save(workflow, token);
        await this.consumePendingResults(workflow, token);
        return;
      }
      let preparation: ReturnType<typeof parseReviewPreparationResult>;
      try {
        if (!result.ok) throw new Error(result.error.message);
        preparation = parseReviewPreparationResult(result.value);
      } catch (error) {
        await this.prepareAddressFindingsSessionSchemaRepair(
          workflow,
          token,
          request,
          session,
          new FixResultValidationError(errorMessage(error)),
        );
        return;
      }
      await this.openReviewWithoutValidation(workflow, token, request, session, preparation);
      return;
    }
    if (request.kind === "consolidate") {
      const parsed = parseStructuredReportResult(
        result,
        workflow.reviewers,
        workflow.validationRun?.plan,
      );
      if (!parsed.success) {
        await this.prepareAddressFindingsSessionSchemaRepair(
          workflow,
          token,
          request,
          session,
          parsed.error,
        );
        return;
      }
      const blocked = structuredReviewBlockedFailure(parsed.data);
      if (blocked !== null) {
        // A consolidator that could not review its inputs fails the review,
        // as the graph engine does. Its empty findings must never read as a
        // clean report that makes the review ready or queues the auto-PR.
        // No report is kept, so a retry consolidates again on a fresh session.
        // The failure and the result's outbox marker commit together before
        // the slot is consumed.
        session.status = "failed";
        session.error = blocked;
        session.completedAt = nowIso();
        workflow.phase = "failed";
        workflow.error = blocked;
        settleStepRuntime(workflow, "consolidate");
        delete workflow.activeRequest;
        this.stageWorkflowResultConsumption(workflow, request);
        await this.save(workflow, token);
        await this.consumePendingResults(workflow, token);
        await this.release(workflow, token);
        return;
      }
      // Disputed checks are re-run by the backend on the reviewed commit
      // before the report is kept; the next pass reads the re-run again.
      const reruns = await this.disputedCheckReruns(workflow);
      await this.assertFence(workflow.id, token);
      if (reruns === "pending") return;
      const provenance = deriveConsolidatedProvenance(
        parsed.data,
        workflow.reviewers,
        reruns,
        workflow.validationRun?.plan,
        workflow.reviewPackage?.diffChunkCount,
      );
      if (provenance.issues.length > 0) {
        await this.prepareAddressFindingsSessionSchemaRepair(
          workflow,
          token,
          request,
          session,
          new ReviewContractValidationError("structured-review-report", provenance.issues),
        );
        return;
      }
      workflow.consolidatedReport = provenance.report;
      workflow.consolidationOverlap = consolidationOverlap(parsed.data, workflow.reviewers);
      await this.continueAfterReport(workflow, token);
      session.status = "idle";
      session.completedAt = nowIso();
      settleStepRuntime(workflow, "consolidate");
      delete workflow.activeRequest;
      this.stageWorkflowResultConsumption(workflow, request);
      await this.save(workflow, token);
      await this.consumePendingResults(workflow, token);
      if (!isSupervisedPhase(workflow.phase)) await this.release(workflow, token);
      return;
    }
    let fixed: ReturnType<typeof parseMultiReviewAddressFindingsResult>;
    if (
      !result.ok &&
      result.error.code !== "schema_retry_exhausted" &&
      result.error.code !== "malformed_output"
    ) {
      throw new Error(result.error.message);
    }
    try {
      if (!result.ok) {
        const path =
          typeof result.error.details?.path === "string" ? result.error.details.path : "$";
        throw new FixResultValidationError(result.error.message, path, result.error.details);
      }
      fixed = parseMultiReviewAddressFindingsResult(result.value);
    } catch (error) {
      if (result.ok) this.rememberRefusedReport(workflow, session, request.kind, result.value);
      await this.prepareAddressFindingsSessionSchemaRepair(
        workflow,
        token,
        request,
        session,
        FixResultValidationError.from(error),
      );
      return;
    }
    fixed = this.withDroppedEntries(workflow, session, request, fixed);
    workflow.addressFindingsResult = fixed;
    session.completedAt = nowIso();
    settleStepRuntime(workflow, "address-findings");
    delete workflow.activeRequest;
    if (!addressFindingsResultCompletes(fixed)) {
      session.status = "failed";
      workflow.phase = "failed";
      workflow.error = `The Address Findings model could not address every finding: ${fixed.summary}`;
    } else {
      session.status = "idle";
      workflow.phase = "completed";
      queueAutoPr(workflow);
    }
    this.stageWorkflowResultConsumption(workflow, request);
    await this.save(workflow, token);
    this.forgetRefusedReport(workflow, session, request.kind);
    await this.consumePendingResults(workflow, token);
    await this.release(workflow, token);
  }

  /** What follows an accepted consolidated report, on either engine; the caller saves it. */
  private async continueAfterReport(workflow: MultiReviewWorkflow, token: string): Promise<void> {
    const validationNeedsAttention = await this.cleanReviewValidationNeedsAttention(workflow);
    await this.assertFence(workflow.id, token);
    const nothingToFix =
      workflow.testing !== undefined &&
      consolidatedReportIsClean(workflow) &&
      workflow.addressFindingsLaunch?.kind !== "custom";
    if (nothingToFix) {
      // The first list is the last one: test it now.
      delete workflow.restartAddressFindingsAfterConsolidation;
      delete workflow.addressFindingsLaunch;
      beginTestStep(workflow);
    } else if (workflow.restartAddressFindingsAfterConsolidation) {
      delete workflow.restartAddressFindingsAfterConsolidation;
      queueRestartedAddressFindings(workflow, await this.addressFindingsPreExistingFailures());
    } else if (multiReviewAutoAddressFindingsDue(workflow, validationNeedsAttention)) {
      // Save the report and fix intent atomically, so a restart cannot lose
      // the handoff or send it twice. The supervisor owns delivery.
      queueDefaultAddressFindings(workflow, await this.addressFindingsPreExistingFailures());
    } else {
      workflow.phase = "ready";
      // Nothing to fix, so auto-PR moves straight on to the PR.
      queueCleanReviewAutoPr(workflow, validationNeedsAttention);
    }
  }

  /**
   * Seals the change without any validation result and opens the review: a
   * legacy preparation result, or a review that tests after its fixes.
   */
  private async openReviewWithoutValidation(
    workflow: MultiReviewWorkflow,
    token: string,
    request: NonNullable<MultiReviewWorkflow["activeRequest"]>,
    session: MultiReviewAddressFindingsSession,
    preparation: ReturnType<typeof parseReviewPreparationResult>,
  ): Promise<void> {
    const packageId = this.reviewPackageId(workflow);
    const generated = await this.invoke<unknown>("generate_review_package", {
      environmentId: workflow.environmentId,
      packageId,
      round: 1,
      targetBranch: workflow.targetBranch,
      preparation,
    });
    await this.assertFence(workflow.id, token);
    workflow.reviewPackage = parseReviewPackageReference(generated, {
      id: packageId,
      round: 1,
      targetBranch: workflow.targetBranch,
    });
    workflow.reviewPackagePaths = (
      await this.captureReviewWorktreeSnapshot(workflow.environmentId)
    ).paths;
    workflow.phase = "reviewing";
    session.status = "idle";
    session.completedAt = nowIso();
    settleStepRuntime(workflow, "prepare");
    delete workflow.activeRequest;
    delete workflow.reviewSnapshotStale;
    delete workflow.reviewWorktreeChanged;
    this.stageWorkflowResultConsumption(workflow, request);
    await this.save(workflow, token);
    await this.consumePendingResults(workflow, token);
  }

  /** Preparation of a review that tests after its fixes: the first test list, and nothing run. */
  private async finishPreparationHandover(
    workflow: MultiReviewWorkflow,
    token: string,
    request: NonNullable<MultiReviewWorkflow["activeRequest"]>,
    session: MultiReviewAddressFindingsSession,
    result: { ok: true; value: unknown } | { ok: false; error: { message: string } },
  ): Promise<void> {
    let handover: ReturnType<typeof parseImplementationHandover>;
    try {
      if (!result.ok) throw new Error(result.error.message);
      handover = parseImplementationHandover(result.value);
    } catch (error) {
      if (result.ok) this.rememberRefusedReport(workflow, session, request.kind, result.value);
      await this.prepareAddressFindingsSessionSchemaRepair(
        workflow,
        token,
        request,
        session,
        FixResultValidationError.from(error),
      );
      return;
    }
    const report = this.withDroppedEntries(workflow, session, request, handover.result);
    workflow.testing!.tests = handOverTests(workflow.testing!.tests, "prepare", handover.testList);
    await this.openReviewWithoutValidation(workflow, token, request, session, {
      validation: [],
      uncommittedFiles: [],
      limitations: [
        MULTI_REVIEW_TESTS_NOT_RUN_LIMITATION,
        ...report.limitations,
        // Preparation keeps no notes, and a dropped entry has to stay visible.
        ...report.notes.filter((note) => note.startsWith(KEPT_ENTRY_NOTE_PREFIX)),
      ],
    });
    this.forgetRefusedReport(workflow, session, request.kind);
  }

  /**
   * Remembers what blocks a refused Fix report of a turn on the provider's
   * structured output; a result slot remembers its own.
   */
  private rememberRefusedReport(
    workflow: MultiReviewWorkflow,
    session: MultiReviewAddressFindingsSession,
    kind: MultiReviewStepKind,
    report: unknown,
  ): void {
    this.options.workflowResults?.rememberRefusedReport(
      refusedReportKey(workflow, session, kind),
      {
        kind: this.stepResultKind(workflow, kind),
        environmentId: workflow.environmentId,
        projectId: workflow.projectId,
        provider: session.agent,
      },
      report,
      // A pipeline-style hand-over takes no excuses; Address Findings does.
      { allowExcuses: kind === "address-findings" },
    );
  }

  /** The accepted report with what it dropped since a refusal without a slot. */
  private withDroppedEntries<T>(
    workflow: MultiReviewWorkflow,
    session: MultiReviewAddressFindingsSession,
    request: NonNullable<MultiReviewWorkflow["activeRequest"]>,
    report: T,
  ): T {
    const remembered =
      this.options.workflowResults?.refusedReportEntries(
        refusedReportKey(workflow, session, request.kind),
      ) ?? [];
    // A slot already did this to its own value, and its notes are Orkestrator's.
    const own = request.resultTransport === "tool-v1" ? report : disownKeptEntryNotes(report);
    return keepDroppedEntries(own, remembered);
  }

  /** Only once the workflow that holds the accepted report is saved. */
  private forgetRefusedReport(
    workflow: MultiReviewWorkflow,
    session: MultiReviewAddressFindingsSession,
    kind: MultiReviewStepKind,
  ): void {
    this.options.workflowResults?.forgetRefusedReport(refusedReportKey(workflow, session, kind));
  }

  private async prepareAddressFindingsSessionSchemaRepair(
    workflow: MultiReviewWorkflow,
    token: string,
    request: NonNullable<MultiReviewWorkflow["activeRequest"]>,
    session: NonNullable<MultiReviewWorkflow["addressFindingsSession"]>,
    error: Pick<ReviewContractValidationError, "message" | "issues">,
  ): Promise<void> {
    const attempt = (request.schemaRepairAttempts ?? 0) + 1;
    if (attempt > MAX_SCHEMA_REPAIR_ATTEMPTS) {
      throw new Error(
        `${error.message} The ${stepModelLabel(request.kind)} model could not produce a valid ${stepResultLabel(request.kind)} in ${MAX_SCHEMA_REPAIR_ATTEMPTS} repair attempts.`,
      );
    }
    const previousRequestId = request.requestId;
    const previousTransport = request.resultTransport;
    const requestId = randomUUID();
    request.requestId = requestId;
    request.state = "prepared";
    await this.workflowRollout.refresh();
    request.resultTransport = this.workflowToolEnabled(
      session.agent,
      this.stepResultKind(workflow, request.kind),
    )
      ? "tool-v1"
      : "structured-output-v1";
    request.resultSubmission = request.resultTransport === "tool-v1" ? "preparing" : undefined;
    request.createdAt = nowIso();
    request.schemaRepairAttempts = attempt;
    request.schemaRepairPrompt = structuredReportRepairPrompt(
      error.issues,
      attempt,
      MAX_SCHEMA_REPAIR_ATTEMPTS,
      request.kind === "prepare" && workflow.testing
        ? {
            schema: IMPLEMENTATION_HANDOVER_JSON_SCHEMA,
            resultLabel: "implementation hand-over",
            workLabel: "preparation work",
            stageLabel: "preparation stage",
            preserveInstruction: FIX_REPORT_REPAIR_PRESERVE_INSTRUCTION,
          }
        : request.kind === "prepare"
          ? {
              schema: REVIEW_VALIDATION_PLAN_SCHEMA,
              resultLabel: "validation discovery plan",
              workLabel: "discovery work",
              stageLabel: "discovery stage",
              preserveInstruction:
                "Do not run validation, create another commit, or modify artifacts. Correct only the command plan using the current repository requirements already discovered. The backend executes the commands.",
            }
          : request.kind === "address-findings"
            ? {
                schema: MULTI_REVIEW_ADDRESS_FINDINGS_RESULT_JSON_SCHEMA,
                resultLabel: "Address Findings result",
                workLabel: "fix work",
                stageLabel: "Address Findings stage",
                preserveInstruction: FIX_REPORT_REPAIR_PRESERVE_INSTRUCTION,
              }
            : request.resultTransport === "tool-v1" &&
                consolidationScopeFilledByBackend(workflow.reviewers, workflow.validationRun?.plan)
              ? { schema: CONSOLIDATED_REVIEW_SUBMISSION_JSON_SCHEMA }
              : undefined,
    );
    delete request.idleResultPolls;
    recordSessionRequest(session, requestId);
    if (previousTransport === "tool-v1") {
      await this.options.workflowResults?.close(previousRequestId, "superseded", requestId);
    }
    await this.save(workflow, token);
  }

  /** Startup backoff and failed status reads spend the same persisted budget. */
  private async recordUnavailableStep(
    workflow: MultiReviewWorkflow,
    token: string,
    request: NonNullable<MultiReviewWorkflow["activeRequest"]>,
    modelLabel: string,
    agent: string,
    error: unknown,
  ): Promise<void> {
    const scope = `${request.requestId}\0idle`;
    if (!this.countPoll(workflow.id, scope)) return;
    request.idleResultPolls = Math.min((request.idleResultPolls ?? 0) + 1, MAX_IDLE_RESULT_POLLS);
    await this.save(workflow, token);
    if (
      request.idleResultPolls >= MAX_IDLE_RESULT_POLLS ||
      this.pollsExhausted(workflow.id, scope, request.idleResultPolls, MAX_IDLE_RESULT_POLLS)
    ) {
      throw new Error(
        `The ${modelLabel} model's ${agent} provider stayed unreachable: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * Queues a step's one result reminder or restart continuation in the same
   * session under a fresh request id, the way a schema repair does. The spent
   * flag is durable, so a step that needs the same follow-up twice fails
   * instead of looping.
   */
  private async prepareStepFollowUp(
    workflow: MultiReviewWorkflow,
    token: string,
    request: NonNullable<MultiReviewWorkflow["activeRequest"]>,
    session: NonNullable<MultiReviewWorkflow["addressFindingsSession"]>,
    followUp: { prompt: string; spend?: "resultReminderSent" | "restartContinuationSent" },
  ): Promise<void> {
    const previousRequestId = request.requestId;
    const requestId = randomUUID();
    if (request.resultTransport === "tool-v1") {
      await this.options.workflowResults?.close(previousRequestId, "superseded", requestId);
    }
    request.requestId = requestId;
    request.state = "prepared";
    request.createdAt = nowIso();
    if (followUp.spend) request[followUp.spend] = true;
    request.continuationPrompt = followUp.prompt;
    delete request.schemaRepairPrompt;
    if (request.resultTransport === "tool-v1") request.resultSubmission = "preparing";
    delete request.idleResultPolls;
    this.pollGate.clear(`${workflow.id}\0${previousRequestId}\0idle`);
    recordSessionRequest(session, requestId);
    // The follow-up is a new turn; the stall clock measures it, not the wait
    // before it.
    session.progressAt = nowIso();
    delete session.stalledSince;
    await this.save(workflow, token);
  }

  private stageWorkflowResultConsumption(
    workflow: MultiReviewWorkflow,
    request: NonNullable<MultiReviewWorkflow["activeRequest"]>,
  ): void {
    if (request.resultTransport === "tool-v1") {
      workflow.pendingResultConsumptions = Array.from(
        new Set([...(workflow.pendingResultConsumptions ?? []), request.requestId]),
      );
    }
  }

  private async consumePendingResults(workflow: MultiReviewWorkflow, token: string): Promise<void> {
    const pending = workflow.pendingResultConsumptions ?? [];
    if (pending.length === 0) return;
    try {
      for (const resultKey of pending) await this.options.workflowResults?.consume(resultKey);
      delete workflow.pendingResultConsumptions;
      await this.save(workflow, token);
    } catch (error) {
      log.warn("result.consume-deferred", {
        workflowId: workflow.id,
        error: formatLogError(error),
      });
    }
  }

  private resolveUnattendedInteractions(
    workflow: MultiReviewWorkflow,
    token: string,
    provider: BuildPipelineProvider,
    providerSessionId: string,
  ): Promise<number> {
    return resolveUnattendedReviewerInteractions(provider, providerSessionId, () =>
      this.assertFence(workflow.id, token),
    );
  }

  /**
   * Stops a review whose tests could not be asked about up to the limit. It is
   * paused and not failed, so Resume goes on with the same run and everything
   * that has finished. The run is left alone: it may still be working.
   */
  private async stopUnread(workflowId: string, error: ValidationUnreadError): Promise<void> {
    const controlled = await this.loadControlled(workflowId).catch(() => null);
    if (!controlled) return;
    const { workflow, token } = controlled;
    if (workflow.phase === "preparing" && workflow.validationRun?.id === error.run.id) {
      workflow.validationRun = error.run;
      workflow.pausedFromPhase = "preparing";
      workflow.pausedStep = "prepare";
      workflow.phase = "paused";
      workflow.error = unreadPauseMessage(error.message).slice(0, 4_096);
      settleStepRuntime(workflow, "prepare");
      await this.save(workflow, token).catch(() => undefined);
    }
    await this.release(workflow, token);
  }

  private async fail(workflowId: string, error: unknown): Promise<void> {
    if (error instanceof ControllerFenceError) return;
    const controlled = await this.loadControlled(workflowId).catch(() => null);
    if (!controlled) return;
    const { workflow, token } = controlled;
    if (isMultiReviewTerminalPhase(workflow.phase)) return;
    if (
      workflow.validationRun &&
      (workflow.validationRun.status === "planned" || workflow.validationRun.status === "running")
    ) {
      try {
        workflow.validationRun = await this.invoke("cancel_review_validation", {
          environmentId: workflow.environmentId,
          run: workflow.validationRun,
        });
      } catch {
        // The workflow failure that brought us here remains authoritative. The
        // cancellation request is best-effort cleanup for an environment-owned
        // worker and must never replace or hide that original error.
      }
    }
    const failedDuringReview = workflow.phase === "reviewing";
    workflow.phase = "failed";
    delete workflow.pausedFromPhase;
    delete workflow.pausedStep;
    workflow.error = errorMessage(error).slice(0, 4_096);
    delete workflow.validationStopRequested;
    if (
      error instanceof ReviewSnapshotChangedError ||
      error instanceof StaleAddressFindingsEvidenceError
    ) {
      workflow.reviewSnapshotStale = true;
    }
    if (failedDuringReview) {
      // This failure abandons every live reviewer session, so none of them may
      // stay `running` on a settled workflow: `showsWorkflowActivity` reads that
      // status, and a survivor would pin the environment badge to "working"
      // for good, including across the boot-time reconcile.
      const running = workflow.reviewers.filter((entry) => entry.status === "running");
      const abandoned =
        running.length > 0
          ? running
          : workflow.reviewers.filter((entry) => entry.status === "pending").slice(0, 1);
      for (const reviewer of abandoned) {
        reviewer.status = "failed";
        reviewer.error = workflow.error;
        delete reviewer.startFailed;
        delete reviewer.providerRetryAfterMs;
      }
    }
    if (workflow.addressFindingsSession?.status === "running") {
      workflow.addressFindingsSession.status = "failed";
      workflow.addressFindingsSession.error = workflow.error;
    }
    if (workflow.reviewSession?.status === "running") {
      workflow.reviewSession.status = "failed";
      workflow.reviewSession.error = workflow.error;
    }
    // The turn that was in flight is over, whatever it was: stop its clock so
    // the failed card still reports how long it ran.
    if (workflow.activeRequest) settleStepRuntime(workflow, workflow.activeRequest.kind);
    await this.save(workflow, token).catch(() => undefined);
    await this.release(workflow, token);
  }

  private async release(workflow: MultiReviewWorkflow, token: string): Promise<void> {
    await this.unclaim(workflow, token);
    // A released workflow is settling; its next admission, if any, follows an
    // explicit user action and must re-verify the evidence it dispatches.
    this.evidencePermits.invalidate(workflow.id);
    // Every caller of `release` is settling the workflow, so no progress clock
    // it owns can be read again. Dropping them here keeps the tracker bounded by
    // live sessions rather than by how many reviews the process has supervised.
    for (const reviewer of workflow.reviewers) {
      if (reviewer.providerSessionId) this.progress.forget(reviewer.providerSessionId);
    }
    if (workflow.addressFindingsSession)
      this.progress.forget(workflow.addressFindingsSession.providerSessionId);
    if (workflow.reviewSession) this.progress.forget(workflow.reviewSession.providerSessionId);
    const keys = Array.from(this.providerUsers, ([key, users]) =>
      users.has(workflow.id) ? key : undefined,
    ).filter((key): key is string => key !== undefined);
    await Promise.allSettled(keys.map((key) => this.releaseProviderUserByKey(workflow.id, key)));
  }

  /** Drop only the short controller claim while preserving observation resources. */
  private async unclaim(workflow: MultiReviewWorkflow, token: string): Promise<void> {
    await this.storage
      .releaseMultiReviewController(workflow.id, this.ownerId, token)
      .catch(() => undefined);
    this.leases.delete(workflow.id);
  }

  private async releaseProviderUserByKey(workflowId: string, key: string): Promise<void> {
    const users = this.providerUsers.get(key);
    users?.delete(workflowId);
    if (users?.size === 0) this.providerUsers.delete(key);
    await this.disposeProviderIfUnused(key);
  }

  private async releaseProviderReaderByKey(key: string): Promise<void> {
    const readers = this.providerReaders.get(key) ?? 0;
    if (readers <= 1) this.providerReaders.delete(key);
    else this.providerReaders.set(key, readers - 1);
    await this.disposeProviderIfUnused(key);
  }

  /**
   * Drops a cached provider whose bridge stopped answering, so the next
   * `provider()` call resolves the connection again. For a local environment
   * that restarts a bridge that died. Only the instance that failed is
   * dropped: a concurrent reviewer may already have reconnected. Users and
   * readers keep their registrations.
   */
  private async evictUnreachableProvider(
    workflow: MultiReviewWorkflow,
    selection: MultiReviewModelSelection,
    provider: BuildPipelineProvider,
  ): Promise<void> {
    const key = this.providerKey(workflow, selection);
    if (this.providers.get(key) !== provider) return;
    this.providers.delete(key);
    retireProvider(provider);
  }

  private async disposeProviderIfUnused(key: string): Promise<void> {
    if ((this.providerUsers.get(key)?.size ?? 0) > 0 || (this.providerReaders.get(key) ?? 0) > 0)
      return;
    const provider = this.providers.get(key);
    this.providers.delete(key);
    await provider?.dispose?.();
  }

  private async assertFence(workflowId: string, token: string): Promise<void> {
    recordEfficiency(this.options.efficiency, { owner: "multi-review", operation: "fence.check" });
    if (!(await this.storage.validateMultiReviewController(workflowId, this.ownerId, token))) {
      this.leases.delete(workflowId);
      throw new ControllerFenceError();
    }
  }

  private async renewLeasesOnce(): Promise<void> {
    for (const [workflowId, lease] of this.leases) {
      const claimed = await this.storage
        .claimMultiReviewController(workflowId, this.ownerId, this.controllerLeaseMs())
        .catch(() => null);
      if (!claimed?.granted || claimed.token !== lease.token) this.leases.delete(workflowId);
      else this.leases.set(workflowId, { token: claimed.token, expiresAt: claimed.expiresAt });
    }
  }

  private controllerLeaseMs(): number {
    return this.options.controllerLeaseMs ?? CONTROLLER_LEASE_MS;
  }

  private addressFindingsDispatchRetryMs(): number {
    return Math.max(
      0,
      this.options.addressFindingsDispatchRetryMs ?? ADDRESS_FINDINGS_DISPATCH_RETRY_MS,
    );
  }

  private maxAddressFindingsDispatchAttempts(): number {
    return Math.max(
      1,
      this.options.maxAddressFindingsDispatchAttempts ?? MAX_ADDRESS_FINDINGS_DISPATCH_ATTEMPTS,
    );
  }

  /** Captures the one durable source identity every review turn must share. */
  private captureReviewWorktreeSnapshot(
    environmentId: string,
  ): Promise<MultiReviewWorktreeSnapshot> {
    return captureReviewWorktreeSnapshot(
      (command, args) => this.invoke(command, args),
      environmentId,
      "Multi Review",
    );
  }

  /**
   * Observes live-worktree drift before dispatch without stopping Multi Review.
   *
   * The first mismatch becomes a durable warning. Later reviewers and
   * consolidation continue from the original prompt evidence, while their own
   * repository inspection and the consolidation limitation make the mixed
   * observation explicit. Immutable package verification remains fail-closed
   * in `assertReviewPackageIntegrity`.
   */
  private async reviewSnapshotForDispatch(
    workflow: MultiReviewWorkflow,
    token: string,
  ): Promise<MultiReviewWorktreeSnapshot> {
    const baseline = workflow.reviewWorktreeSnapshot;
    // A workflow persisted before snapshots existed has no baseline to drift
    // from. Adopting one is strictly better than failing every in-flight review
    // on upgrade: nothing is lost, because there was never a pinned state.
    if (!baseline) {
      const adopted = await this.captureReviewSnapshotOrFail(workflow.environmentId);
      workflow.reviewWorktreeSnapshot = adopted;
      await this.save(workflow, token);
      return adopted;
    }
    if (workflow.reviewSnapshotStale === true) return baseline;
    try {
      await assertReviewSnapshotCurrent(
        (command, args) => this.invoke(command, args),
        workflow.environmentId,
        baseline,
        "Multi Review",
      );
    } catch (error) {
      if (!(error instanceof ReviewSnapshotChangedError)) throw error;
      workflow.reviewSnapshotStale = true;
      await this.save(workflow, token);
    }
    return baseline;
  }

  /** Capture failures during a live review are unverifiable, never drift. */
  private async captureReviewSnapshotOrFail(
    environmentId: string,
  ): Promise<MultiReviewWorktreeSnapshot> {
    try {
      return await this.captureReviewWorktreeSnapshot(environmentId);
    } catch (error) {
      throw new ReviewSnapshotUnverifiableError(
        `Multi Review cannot establish its worktree snapshot: ${errorMessage(error)}`,
      );
    }
  }

  private reviewPackageId(workflow: MultiReviewWorkflow): string {
    const digest = createHash("sha256")
      .update(
        workflow.reviewModel
          ? (workflow.reviewSessionKey ?? reviewSessionKey(workflow.id))
          : (workflow.addressFindingsSessionKey ?? addressFindingsSessionKey(workflow.id)),
      )
      .digest("hex")
      .slice(0, 32);
    return `review-package-multi-${digest}`;
  }

  /**
   * Verifies the sealed evidence generation once per phase. Every reviewer in
   * a fan-out admission generation shares one check, and consolidation checks
   * again, independently, after the long reviewer phase. See
   * {@link ReviewEvidencePermits} for what a permit does and does not trust.
   */
  private async verifyReviewEvidence(
    workflow: MultiReviewWorkflow,
    token: string,
    phase: EvidencePermitPhase,
  ): Promise<void> {
    const reviewPackage = workflow.reviewPackage;
    if (!reviewPackage) return;
    try {
      const outcome = await this.evidencePermits.ensure(
        workflow.id,
        phase,
        {
          generationKey: evidenceGenerationKey({
            environmentId: workflow.environmentId,
            package: reviewPackage,
            snapshotFingerprint: workflow.reviewWorktreeSnapshot?.fingerprint,
          }),
          controllerToken: token,
        },
        () => this.assertReviewPackageIntegrity(workflow, token),
      );
      if (outcome.reused) {
        recordEfficiency(this.options.efficiency, {
          owner: "multi-review",
          operation: "evidence.permit_reuse",
          phase: phase === "fanout" ? "reviewing" : "consolidating",
        });
      }
    } catch (error) {
      this.evidencePermits.invalidate(workflow.id);
      throw error;
    }
  }

  private async cleanReviewValidationNeedsAttention(
    workflow: MultiReviewWorkflow,
  ): Promise<boolean> {
    if (
      !workflow.reviewPackage ||
      // Nothing was validated before the review; its own Test step decides.
      workflow.testing ||
      !consolidatedReportIsClean(workflow) ||
      (!workflow.autoPr && !workflow.autoAddressFindings)
    )
      return false;
    const run = workflow.validationRun;
    if (
      "kind" in workflow.reviewPackage &&
      run?.id === workflow.reviewPackage.id &&
      run.plan.headRef === workflow.reviewPackage.headRef
    ) {
      return validationPreparation(run, { allowCancelled: true }).validation.some(
        ({ status }) => status === "failed" || status === "incomplete",
      );
    }
    const checks = await verifyAddressFindingsValidation(
      workflow.environmentId,
      workflow.reviewPackage,
      this.options.verifyAddressFindingsPackage,
    );
    return checks.length > 0;
  }

  private async assertReviewPackageIntegrity(
    workflow: MultiReviewWorkflow,
    token: string,
  ): Promise<void> {
    const verifyStarted = Date.now();
    const verification = await this.invoke<ReviewPackageVerification>("verify_review_package", {
      environmentId: workflow.environmentId,
      reviewPackage: workflow.reviewPackage,
    });
    recordEfficiency(this.options.efficiency, {
      owner: "multi-review",
      operation: "evidence.verify",
      phase: efficiencyPhase(workflow.phase),
      outcome: verification.valid ? "success" : "failed",
      // The package and every validation artifact it references were hashed.
      bytes: (workflow.reviewPackage?.bytes ?? 0) + (verification.artifactBytes ?? 0),
      count: verification.artifacts,
      elapsedMs: Date.now() - verifyStarted,
    });
    await this.assertFence(workflow.id, token);
    if (!verification.valid)
      throw new ReviewSnapshotChangedError(
        `Multi Review package integrity verification failed: ${verification.reason ?? "unknown reason"}. Retry to prepare a new package.`,
      );
  }

  private providerKey(workflow: MultiReviewWorkflow, selection: MultiReviewModelSelection): string {
    return `${workflow.environmentId}:${selection.agent}`;
  }

  /**
   * A catalogue reader scoped to one environment, shared by every selection.
   *
   * The command can wait on live bridges. Only read it when a Fast or
   * Persistent selection needs a model capability check.
   */
  private catalogReaderFor(environmentId: string): AgentModelCatalogReader {
    return createAgentModelCatalogReader(() =>
      this.invoke<AgentModel[]>("get_native_agent_model_catalog", { environmentId }),
    );
  }

  /**
   * The effort a directly created review session starts with: Persistent only
   * where the running login offers it for the selected model.
   */
  private async consolidationEffort(
    workflow: MultiReviewWorkflow,
    selection: MultiReviewModelSelection,
    provider: Pick<BuildPipelineProvider, "loginModelCatalog">,
  ): Promise<string | null | undefined> {
    const effort = await resolveLaunchEffort(
      selection.agent,
      selection.reasoningEffort,
      selection.model,
      loginScopedModelCatalog(provider, this.catalogReaderFor(workflow.environmentId)),
    );
    // A rejected Persistent leaves the session on the model's own default.
    return effort ?? (selection.reasoningEffort ? null : undefined);
  }

  private async configuredSelection(
    selection: MultiReviewModelSelection,
    environment: Environment,
    config: AppConfig,
    repository: { agentSettings?: AgentSettingsTier },
    readCatalog: AgentModelCatalogReader,
  ): Promise<MultiReviewModelSelection> {
    const defaults = connectionDefaultsFor(selection.agent, config, repository, environment);
    const fastMode = await resolveFastMode(
      selection.agent,
      selection.fastMode ?? defaults.fastMode,
      selection.model === "default" ? undefined : selection.model,
      readCatalog,
    );
    // The reasoning effort is kept as requested. A retry of the same launch
    // compares against it, and Persistent can only be checked against the
    // login that runs the session: each session is checked as it is created
    // (`ensureSession`, `consolidationEffort`), once its bridge is running.
    const { fastMode: _requestedFastMode, ...rest } = selection;
    return {
      ...rest,
      ...(typeof fastMode === "boolean" ? { fastMode } : {}),
    };
  }

  private async executionPolicy(workflow: MultiReviewWorkflow) {
    const environment = await this.storage.getEnvironment(workflow.environmentId);
    if (!environment) throw new Error("Review environment no longer exists");
    return resolveEnvironmentExecutionPolicy(environment, "automated-review");
  }

  private async provider(
    workflow: MultiReviewWorkflow,
    selection: MultiReviewModelSelection,
  ): Promise<BuildPipelineProvider> {
    const key = this.providerKey(workflow, selection);
    const users = this.providerUsers.get(key) ?? new Set<string>();
    users.add(workflow.id);
    this.providerUsers.set(key, users);
    return this.providerInstance(workflow, selection);
  }

  private async providerInstance(
    workflow: MultiReviewWorkflow,
    selection: MultiReviewModelSelection,
  ): Promise<BuildPipelineProvider> {
    const key = this.providerKey(workflow, selection);
    return workflowProvider(this.providers, this.providerCreations, key, async () => {
      return this.options.provider
        ? await this.options.provider(workflow, selection)
        : await (async () => {
            const environment = await this.storage.getEnvironment(workflow.environmentId);
            if (!environment) throw new Error("Review environment no longer exists");
            const connection = await this.bridgeConnection(selection.agent, environment);
            const onTranscriptHint = this.options.onTranscriptHint;
            return createBuildPipelineProvider(connection, {
              ...this.options.providerDependencies,
              // The observe stream opens only once the push layer asks
              // whether it announces revisions (a subscribed reviewer view).
              ...(onTranscriptHint
                ? {
                    onObservationHint: (
                      providerSessionId: string | undefined,
                      parts?: readonly ("state" | "transcript")[],
                    ) => {
                      if (!parts || parts.includes("transcript")) {
                        this.sharedTranscripts.invalidate(
                          environment.id,
                          selection.agent,
                          providerSessionId,
                        );
                      }
                      onTranscriptHint(environment.id, selection.agent, providerSessionId, parts);
                    },
                  }
                : {}),
              workflowResults: this.options.workflowResults,
              bridgeEnvironmentId: environment.id,
              refreshConnection: () => this.bridgeConnection(selection.agent, environment),
            });
          })();
    });
  }

  resetProviders(environmentId: string): void {
    resetWorkflowProviders(environmentId, this.providers, this.providerCreations);
  }

  /**
   * Refuse a structured-output Claude container turn up front when it cannot
   * reach the agent tools server. A container's Claude bridge
   * is always given the Orkestrator MCP server and refuses every turn after
   * the first while it is not connected, so a structured-output turn that
   * went ahead would fail at its first schema repair or follow-up with a
   * message that asks for a retry (#2321).
   */
  private async assertWorkflowAgentToolsReachable(
    workflow: MultiReviewWorkflow,
    stage: string,
    agent: StructuredOutputProvider,
  ): Promise<void> {
    if (agent !== "claude" || !this.options.assertAgentToolsReachable) return;
    const environment = await this.storage.getEnvironment(workflow.environmentId);
    if (!environment || environment.environmentType === "local") return;
    await this.options.assertAgentToolsReachable(workflow.environmentId, stage);
  }

  private async workflowAgentMcp(
    workflow: MultiReviewWorkflow,
    resultKey: string,
    provider: StructuredOutputProvider | undefined,
    stage: string,
  ): Promise<AgentToolConnection | undefined> {
    if (!this.options.resolveAgentToolConnection) return undefined;
    const environment = await this.storage.getEnvironment(workflow.environmentId);
    if (!environment) return undefined;
    if (environment.environmentType !== "local") {
      await this.options.assertAgentToolsReachable?.(workflow.environmentId, stage);
    }
    return this.options.resolveAgentToolConnection(
      workflow.environmentId,
      workflow.projectId,
      environment.environmentType === "local" ? "host" : "container",
      resultKey,
      provider,
    );
  }

  private get workflowRollout(): WorkflowResultRollout {
    this.cachedWorkflowRollout ??=
      this.options.workflowResultRollout ?? new WorkflowResultRollout(async () => undefined);
    return this.cachedWorkflowRollout;
  }

  private workflowToolEnabled(
    agent: MultiReviewModelSelection["agent"],
    kind: WorkflowResultKind,
  ): boolean {
    return (
      this.options.workflowResults !== undefined &&
      this.options.resolveAgentToolConnection !== undefined &&
      this.workflowRollout.allows(agent, kind)
    );
  }

  /** Result kind produced by one multi-review step. */
  private stepResultKind(
    workflow: MultiReviewWorkflow,
    kind: MultiReviewStepKind,
  ): WorkflowResultKind {
    return multiReviewStepResultKind(kind, multiReviewTestsRunAfterFixes(workflow));
  }

  private async bridgeConnection(
    agent: MultiReviewModelSelection["agent"],
    environment: Environment,
  ): Promise<BridgeConnection> {
    const suffix = agent === "opencode" ? "opencode" : agent;
    if (environment.environmentType === "local") {
      const result = await this.invoke<{ port: number; authToken?: string }>(
        `start_local_${suffix}_server_cmd`,
        { environmentId: environment.id },
      );
      if (!result.authToken) throw new Error(`${agent} bridge authentication is unavailable`);
      return {
        agent,
        baseUrl: `http://127.0.0.1:${result.port}`,
        authToken: result.authToken,
        placement: "host",
        directory: environment.worktreePath,
      };
    }
    if (!environment.containerId) throw new Error("Review container is unavailable");
    const result = await this.invoke<{ hostPort: number; authToken?: string }>(
      `start_${suffix}_server`,
      { containerId: environment.containerId },
    );
    if (!result.authToken) throw new Error(`${agent} bridge authentication is unavailable`);
    return {
      agent,
      baseUrl: `http://127.0.0.1:${result.hostPort}`,
      authToken: result.authToken,
    };
  }
}

class ControllerFenceError extends Error {
  constructor() {
    super("Multi review controller lease was lost");
    this.name = "ControllerFenceError";
  }
}
