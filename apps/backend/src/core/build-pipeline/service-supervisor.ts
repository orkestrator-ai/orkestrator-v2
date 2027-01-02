import { defaultPrTargetBranch } from "@orkestrator/protocol/git-workflow-prompts";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";
/**
 * The build pipeline stage supervisor: the whole-store tick, the per-pipeline
 * lock, and the state machine each pass advances (provisioning, stage start and
 * dispatch, review packages, validation and the multi-model review).
 */
import { randomUUID } from "node:crypto";
import { dispatchWorkerMailTurn } from "./worker-mail.js";
import {
  recordPipelineSessionActivity,
  settlePipelineSessionActivity,
} from "./session-activity.js";
import {
  dispatchUserMessageDuringBackgroundWork,
  userMessageDueDuringBackgroundWork,
} from "./service-user-messages.js";
import {
  holdForWaitingUserSteers,
  settleWaitingUserSteers,
  waitingUserSteers,
} from "./user-steers.js";
import {
  type BuildPipeline,
  type BuildPipelineAgent,
  type PipelineSession,
  type PipelineSessionPhase,
  type ResumableBuildPhase,
  isBuildPipeline,
  isActiveBuildPhase,
  reviewValidationStage,
  BRANCH_PUSH_SESSION_LABEL,
  MAX_PIPELINE_USER_MESSAGES,
  testsRunAfterFixes,
  usesReviewFanout,
  executionModeForSessionPhase,
  pipelineReviewIssueCounts,
  pipelineReviewTestCoverage,
} from "@orkestrator/protocol/build-pipeline";
import { holdingChangeTests } from "@orkestrator/protocol/change-tests";
import {
  isReviewValidationRun,
  newReviewValidationRun,
  type ReviewValidationRun,
  type ReviewPackageReference,
} from "@orkestrator/protocol/review-workflow";
import { parseReviewValidationPlan } from "@orkestrator/protocol/review-validation-plan";
import { promptNotesText } from "../prompt-project-notes.js";
import type { Environment } from "../models.js";
import {
  type BuildPipelineProvider,
  ProviderUnavailableError,
  AmbiguousPromptDispatchError,
  type ProviderExecutionMode,
} from "./provider.js";
import { buildPipelineKanbanUpdate } from "./kanban-lifecycle.js";
import {
  clearBackgroundWait,
  errorMessage,
  sessionForCurrentPhase,
  resumablePhase,
  discardPreparationResult,
  preparesReviewPackage,
  sessionAgent,
  sessionPhaseFor,
  discardSessionReviewReports,
  withUnattendedPolicy,
  type BuildStepSelection,
  WORKTREE_PROBE_ATTEMPTS,
  PreSessionStageStartError,
  executionModeOverrideForPhase,
  DEFAULT_STALL_WARNING_MS,
  attachBeforeDispatch,
  elapsedSince,
  elapsedSinceLatest,
  stageAfterReview,
  recordedValidationFailed,
} from "./service-helpers.js";
import { addressFindingsPreExistingFailurePolicy } from "@orkestrator/protocol/address-findings-pre-existing";
import { resolveReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import {
  reviewValidationDiscoveryPrompt,
  REVIEW_VALIDATION_PLAN_SCHEMA,
} from "../review/validation-prompts.js";
import { validationPreparation } from "../review/validation-service.js";
import { pendingUsageLimitStop } from "../usage-limit-pending.js";
import { providerStopError } from "../provider-stop.js";
import {
  workflowProviderStopContinuationPrompt,
  LAST_ASSISTANT_TEXT_READ_LIMIT,
  lastAssistantText,
  workflowRestartContinuationPrompt,
  workflowResultRefusals,
  workflowResultReminderPrompt,
  workflowUsageLimitContinuationPrompt,
} from "../workflows/index.js";
import { recurringWorkMetrics } from "../recurring/index.js";
import { carriesReworkBaseline, retainRoundReviewReport } from "./rewind.js";
import { recordReviewIssuesInKeyInformation } from "./key-information.js";
import { archiveValidationRun } from "./validation-history.js";
import {
  safeParseStructuredReviewReport,
  structuredReviewBlockedFailure,
  stripStructuredReviewProvenance,
} from "@orkestrator/protocol/structured-review";
import type { JsonSchema } from "@orkestrator/protocol/structured-output";
import {
  type WorkflowResultKind,
  workflowResultInstruction,
  workflowResultToolName,
} from "@orkestrator/protocol/workflow-results";
import {
  pullRequestStageOnlyRule,
  buildPipelineReviewPackageContext,
  buildPipelineReviewPackageId,
  reviewPackagePreparationPrompt,
  type ObservedWorktreeSnapshot,
  type ReviewWorktreeSnapshot,
  addTaskSnapshotImages,
} from "./prompts.js";
import { BuildPipelineReviewFanout, type ReviewFanoutStep } from "./review-fanout.js";
import {
  askValidationRun,
  MultiReviewProgressTracker,
  parseReviewPackageReference,
  parseReviewPreparationResult,
  probeReviewWorktree,
  probeReviewWorktreeOnce,
  REVIEW_PREPARATION_RESULT_JSON_SCHEMA,
  type ReviewWorktreeProbeOptions,
  ValidationUnreadError,
} from "../review/index.js";
import {
  recordPipelineSessionUsage,
  deferPipelineSessionUsage,
  sharedTranscriptRead,
} from "./session-usage.js";
import type { ProgressSample } from "../native-agent/index.js";
import { refreshMovedPipelineTranscript } from "./transcript-bounded-refresh.js";
import type { BuildPipelineContext } from "./context.js";
import type { BuildPipelineAgents } from "./service-agents.js";
import type { BuildPipelineRecovery } from "./service-recovery.js";
import type { BuildPipelineInteractions } from "./service-interactions.js";
import type { ReviewPackageVerification } from "../commands/index.js";
import { sessionWorkspaceBaselineFields } from "./validation-worktree.js";
import { BuildPipelineReadOnlyGuard } from "./read-only-guard.js";
import { PIPELINE_ADDRESS_FINDINGS_REPORT_KIND } from "@orkestrator/protocol/build-pipeline-address-findings-report";
import { commandWorkspaceProbe } from "../workspace-read-only-guard.js";
import { BuildPipelineStagePrompts, type StagePrompt } from "./stage-prompts.js";
import {
  buildPhaseForSessionPhase,
  buildPipelineSessionStage,
  buildPipelineStage,
  readOnlyReviewSendOptions,
  readsReviewPackage,
  usesPackagePreparationSession,
  buildPipelineSessionLabel,
} from "./stages.js";
import { BuildPipelineTestStep, testedPackagePath } from "./test-step.js";
import {
  pipelineReviewPreparationInstructions,
  withBuildStepInstructions,
} from "@orkestrator/protocol/build-pipeline-stage-instructions";
import { BuildPipelinePromptDispatch } from "./prompt-dispatch.js";
import { WorkspaceBusyError } from "../workspace-writers.js";
import { stopAfterBuild } from "./build-stop.js";
import {
  BuildPipelineLongChecks,
  hasOutstandingLongChecks,
  longCheckResultsPrompt,
  undeliveredLongChecks,
} from "./long-checks.js";
import { detachedLongCheckPolicyAllows } from "../native-agent/index.js";
import { observePipelinePass } from "./pass-observation.js";
import {
  BuildPipelineProviderRecovery,
  dropPendingProviderRecovery,
  duePanelRetry,
  dueSessionContinuation,
  reviewerGoesOnByItself,
  reviewPanelError,
} from "./provider-recovery.js";
import {
  isPassingProviderCause,
  pipelineAccountWait,
  type PipelineProviderStop,
} from "@orkestrator/protocol/pipeline-provider-recovery";
import { stageInteractionPolicy } from "./worker-plans.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("build-pipeline");

/**
 * Shown in the build header while the pipeline waits for a person. Says what
 * happened, the likely reason, and what each available control will do.
 */
export const UNCHANGED_REWORK_PAUSE_MESSAGE =
  "Paused: the Rework stage finished without changing the branch, so another review and verification round would check identical code. The verification failure may not be caused by this branch (for example a test that also fails on the target branch, or one this host cannot run). Read the Fix transcript, then Resume to run another round anyway, send a message first to steer the fix, or Cancel and open the pull request yourself.";

/** A hand-written prompt for one session: a retry, a user message or package preparation. */
type StageOverride = {
  prompt: string;
  images: BuildPipeline["taskSnapshot"]["images"];
  mode?: ProviderExecutionMode;
  schema?: JsonSchema;
  label?: string;
  settings?: BuildStepSelection;
};

/** Pipelines whose current wait (graph run, pending rewind) was logged; cleared past this. */
const MAX_WORKSPACE_WAITS_NOTED = 256;

export class BuildPipelineSupervisor {
  /** The wait last logged per pipeline (one line per wait, not per pass). */
  private readonly workspaceWaits = new Map<string, WorkspaceBusyError["reason"]>();
  /**
   * The reason a pending code rewind last could not finish, per pipeline.
   * Every pass retries it (a stopped container can take hours to come back),
   * so each reason is logged once rather than every 1.5 s.
   */
  private readonly pendingRewindFailures = new Map<string, string>();
  /**
   * Progress clocks for the reviewer fan-out.
   *
   * Held on the supervisor rather than per pass so a reviewer's stall baseline
   * survives between ticks; entries are dropped when a session settles, so it
   * cannot grow with pipeline history.
   */
  private readonly reviewProgress = new MultiReviewProgressTracker();

  private reviewFanoutRunner: BuildPipelineReviewFanout | null = null;

  /**
   * The read-only guard on Review, consolidation and Verify. The facade
   * registers its submit-time checks; this supervisor captures baselines
   * before dispatch and certifies results when it consumes them.
   */
  readonly readOnly: BuildPipelineReadOnlyGuard;

  /** What each stage's session is told when it opens. */
  private readonly stagePrompts: BuildPipelineStagePrompts;

  /** Sends the journaled `pendingPromptAttempt`, at most once. */
  private readonly promptDispatch: BuildPipelinePromptDispatch;

  /** What happens after a provider stopped a step for a reason that can pass. */
  private readonly providerRecovery: BuildPipelineProviderRecovery;

  /** Build's and Fix's test lists and the Test step of the order that tests after its fixes. */
  private readonly testStep: BuildPipelineTestStep;

  /** Polls the slow checks stages handed to the pipeline (`long-checks.ts`). */
  readonly longChecks: BuildPipelineLongChecks;

  constructor(
    private readonly ctx: BuildPipelineContext,
    private readonly agents: BuildPipelineAgents,
    private readonly recovery: BuildPipelineRecovery,
    private readonly interactions: BuildPipelineInteractions,
  ) {
    this.readOnly = new BuildPipelineReadOnlyGuard(
      ctx.storage,
      commandWorkspaceProbe((command, args) => ctx.invoke(command, args), WORKTREE_PROBE_ATTEMPTS),
    );
    this.stagePrompts = new BuildPipelineStagePrompts(ctx, (environmentId, reviewPackage) =>
      this.assertReviewPackageIntegrity(environmentId, reviewPackage),
    );
    this.promptDispatch = new BuildPipelinePromptDispatch(ctx, agents);
    this.providerRecovery = new BuildPipelineProviderRecovery(ctx, agents, interactions);
    this.testStep = new BuildPipelineTestStep(ctx, {
      startStage: (pipeline, sessionPhase, phase, override) =>
        this.startStage(pipeline, sessionPhase, phase, override),
      dispatchPending: (pipeline, provider) => this.dispatchPending(pipeline, provider),
      awaitStructuredResult: (pipeline, provider, session, label) =>
        this.recovery.awaitStructuredResult(pipeline, provider, session, label),
      finishMergedPullRequest: (pipeline) => this.recovery.finishMergedPullRequest(pipeline),
    });
    this.longChecks = new BuildPipelineLongChecks({
      invoke: (command, args) => ctx.invoke(command, args),
      save: async (pipeline) => {
        await ctx.save(pipeline, pipeline.backendRevision);
      },
      ...(ctx.options.longCheckPollMs !== undefined ? { pollMs: ctx.options.longCheckPollMs } : {}),
    });
  }

  reviewFanout(): BuildPipelineReviewFanout {
    if (!this.reviewFanoutRunner) {
      this.reviewFanoutRunner = new BuildPipelineReviewFanout({
        workerMailbox: () => this.ctx.workerMailbox,
        workerMailTurn: (pipeline, sessionKey, agent) =>
          this.ctx.workerMailTurn(pipeline, sessionKey, agent),
        provider: (pipeline, agent) => this.agents.provider(pipeline, agent),
        providerUnavailable: (pipeline, agent, provider) =>
          this.agents.evictUnreachableProvider(pipeline, agent, provider),
        executionPolicy: (pipeline) => this.ctx.executionPolicy(pipeline),
        save: async (pipeline) => {
          await this.ctx.save(pipeline, pipeline.backendRevision);
        },
        stepSettings: (pipeline, sessionPhase) => this.agents.stepSettings(pipeline, sessionPhase),
        settingsForSelection: (pipeline, selection) =>
          this.agents.settingsForSelection(pipeline, selection),
        settingsForSelections: (pipeline, selections) =>
          this.agents.settingsForSelections(pipeline, selections),
        refreshMovedTranscript: (session, provider, options) =>
          this.refreshMovedTranscript(session, provider, options),
        shouldPersistTranscript: (session) => this.shouldPersistTranscript(session),
        targetBranch: async (pipeline) => {
          const repository = await this.ctx.storage.getRepositoryConfig(pipeline.projectId);
          return defaultPrTargetBranch(repository);
        },
        reviewInstruction: async () =>
          (await this.ctx.storage.loadConfig()).global.reviewInstruction,
        reviewContext: async (pipeline) => {
          const notes = await promptNotesText(this.ctx.storage, pipeline.projectId);
          return buildPipelineReviewPackageContext(pipeline, notes).context;
        },
        verifyReviewPackage: (pipeline, reviewPackage) =>
          this.assertReviewPackageIntegrity(pipeline.environmentId, reviewPackage),
        progress: this.reviewProgress,
        workflowResults: this.ctx.options.workflowResults,
        workflowToolEnabled: (agent, kind) =>
          this.ctx.workflowToolEnabled(agent as BuildPipelineAgent, kind),
        agentMcp: (pipeline, resultKey, provider, stage) =>
          this.ctx.workflowAgentMcp(pipeline, resultKey, provider, stage),
        artifactDispatch: this.ctx.options.artifactDispatch,
        captureWorkspaceBaseline: (pipeline) => this.readOnly.capturePanel(pipeline),
        workspaceChanged: (pipeline) => this.readOnly.panelChanged(pipeline),
        provisionalFindings: this.ctx.provisionalFindings,
        rerunDisputedChecks: (pipeline, run) =>
          this.ctx.invoke<ReviewValidationRun>("start_review_validation", {
            environmentId: pipeline.environmentId,
            run,
            targetBranch: pipeline.reviewPackage?.targetBranch,
            targetCommit: pipeline.reviewPackage?.baseRef,
          }),
        concurrency: this.ctx.options.reviewFanoutConcurrency,
        efficiency: this.ctx.options.efficiency,
        pollGate: (pipeline) => ({
          count: (scope) =>
            this.ctx.reviewerPollGate.count(scope, this.ctx.passTrigger(pipeline.id)),
          exhausted: (scope, count, limit) =>
            this.ctx.reviewerPollGate.exhausted(scope, count, limit),
          clear: (scope) => this.ctx.reviewerPollGate.clear(scope),
        }),
      });
    }
    return this.reviewFanoutRunner;
  }

  requestTick(): Promise<void> {
    recurringWorkMetrics.requested("build-supervisor-tick");
    if (this.ctx.tickPromise) {
      recurringWorkMetrics.coalesced("build-supervisor-tick");
      this.ctx.tickRequested = true;
      return this.ctx.tickPromise;
    }
    const operation = (async () => {
      do {
        this.ctx.tickRequested = false;
        await recurringWorkMetrics.observe("build-supervisor-tick", () => this.tickPass());
      } while (!this.ctx.stopped && this.ctx.tickRequested);
    })().finally(() => {
      if (this.ctx.tickPromise === operation) this.ctx.tickPromise = null;
    });
    this.ctx.tickPromise = operation;
    return operation;
  }

  async tickPass(): Promise<void> {
    if (this.ctx.stopped) return;
    const records = await this.ctx.storage.listAllBuildPipelines();
    recurringWorkMetrics.work("record-scanned", records.length);
    await Promise.all(
      records.flatMap((record) => {
        if (
          !isBuildPipeline(record.snapshot) ||
          (!isActiveBuildPhase(record.snapshot.phase) &&
            !hasOutstandingLongChecks(record.snapshot) &&
            !pipelineAccountWait(record.snapshot) &&
            !this.recovery.needsTerminalReconciliation(record.snapshot))
        ) {
          return [];
        }
        recurringWorkMetrics.work("record-selected");
        return [this.runLocked(record.id)];
      }),
    );
  }

  runLocked(pipelineId: string, namingPrompt?: string): Promise<void> {
    // Timer ticks are level-triggered. If a pass is already running, joining
    // it is sufficient; appending another promise every 1.5 seconds lets a
    // stalled provider call grow an unbounded queue.
    const existing = this.ctx.locks.get(pipelineId);
    if (existing) return existing;
    const next = this.advance(pipelineId, namingPrompt)
      .catch(async (error) => {
        if (error instanceof WorkspaceBusyError) {
          // A graph run holds the checkout: the next pass tries the stage again.
          this.noteWorkspaceWait(pipelineId, error);
        } else if (error instanceof ProviderUnavailableError) {
          await this.interactions.recordReconnect(pipelineId, error).catch(() => undefined);
        } else if (error instanceof ValidationUnreadError) {
          await this.interactions.pauseUnread(pipelineId, error).catch(() => undefined);
        } else {
          await this.providerRecovery.settle(pipelineId, error).catch(() => undefined);
        }
      })
      .finally(() => {
        if (this.ctx.locks.get(pipelineId) === next) this.ctx.locks.delete(pipelineId);
      });
    this.ctx.locks.set(pipelineId, next);
    return next;
  }

  /** Logs a pipeline's wait for a graph run once per wait (ids and reason only). */
  private noteWorkspaceWait(pipelineId: string, error: WorkspaceBusyError): void {
    if (this.workspaceWaits.get(pipelineId) === error.reason) return;
    if (this.workspaceWaits.size >= MAX_WORKSPACE_WAITS_NOTED) this.workspaceWaits.clear();
    this.workspaceWaits.set(pipelineId, error.reason);
    log.info("workspace.waiting", { pipelineId, reason: error.reason });
  }

  async advance(pipelineId: string, namingPrompt?: string): Promise<void> {
    const record = await this.ctx.requireRecord(pipelineId);
    const pipeline = record.snapshot as BuildPipeline;
    pipeline.backendRevision = record.revision;
    if (pipeline.rewinds?.at(-1)?.code?.pending) {
      try {
        await this.ctx.finishPendingCodeRewind(pipeline);
        this.pendingRewindFailures.delete(pipeline.id);
      } catch (error) {
        // Keep the durable intent and restart target intact for retry/startup.
        // The wrapper is user-facing and can quote Git output. Only classify its cause.
        const failure = classifyCommandFailure(
          error instanceof Error ? (error.cause ?? error) : error,
          { tools: ["docker", "git"] },
        );
        const reason = JSON.stringify(failure);
        if (this.pendingRewindFailures.get(pipeline.id) !== reason) {
          if (this.pendingRewindFailures.size >= MAX_WORKSPACE_WAITS_NOTED) {
            this.pendingRewindFailures.clear();
          }
          this.pendingRewindFailures.set(pipeline.id, reason);
          log.warn("rewind.pending", {
            pipelineId: pipeline.id,
            ...failure,
            error: formatLogError(error, { message: false }),
          });
        }
      }
      return;
    }
    if (pipeline.pendingResultConsumptions?.length && this.ctx.options.workflowResults) {
      try {
        for (const resultKey of pipeline.pendingResultConsumptions) {
          await this.ctx.options.workflowResults.consume(resultKey);
        }
        delete pipeline.pendingResultConsumptions;
        await this.ctx.save(pipeline, record.revision);
      } catch (error) {
        log.warn("result.consume-deferred", {
          pipelineId: pipeline.id,
          error: formatLogError(error),
        });
      }
      return;
    }
    // Paused and terminal pipelines still own workers and ticket attachments.
    if (hasOutstandingLongChecks(pipeline)) {
      await this.longChecks.poll(pipeline);
      record.revision = pipeline.backendRevision;
    }
    if (!isActiveBuildPhase(pipeline.phase)) {
      // A build that waits for an account has not ended. Only once it stops
      // waiting do its ticket and source hear how it ended.
      await this.providerRecovery.continueWithAccount(pipeline);
      await this.recovery.reconcileTerminalState(pipeline);
      return;
    }

    if (pipeline.pendingKanbanAdmission) {
      const revision = await this.recovery.moveTicketOnAdmission(pipeline, record.revision);
      if (revision !== undefined) record.revision = revision;
      // Provisioning can continue during a transient board failure. Hold stage
      // dispatch, including adopted Build review, until the move settles.
      else if (pipeline.phase === "waiting-for-setup" && pipeline.sourceLinkedAt) return;
    }

    if (pipeline.environmentId && !pipeline.sourceLinkedAt) {
      await this.ensureSourceLink(pipeline);
      return;
    }

    if (pipeline.phase === "creating-environment") {
      const environment =
        (await this.findLinkedEnvironment(pipeline)) ??
        (await this.ctx.invoke<Environment>("create_environment", {
          projectId: pipeline.projectId,
          // A launcher that collected a network mode wins; otherwise a
          // container is restricted, which is the app's own default, and a
          // local worktree has no firewall to apply one to.
          networkAccessMode:
            pipeline.environmentOptions?.networkAccessMode ??
            (pipeline.environmentType === "containerized" ? "restricted" : "full"),
          environmentType: pipeline.environmentType,
          buildPipelineId: pipeline.id,
          ...(pipeline.delegationBaseBranch
            ? { delegationBaseBranch: pipeline.delegationBaseBranch }
            : {}),
          ...(pipeline.delegationBaseCommit
            ? { delegationBaseCommit: pipeline.delegationBaseCommit }
            : {}),
          // An explicit name suppresses the rename-from-prompt path in
          // `create_environment`, so it is only sent when the user chose one.
          ...(pipeline.environmentOptions?.name?.trim()
            ? { name: pipeline.environmentOptions.name.trim() }
            : {}),
          ...(pipeline.environmentOptions?.portMappings?.length
            ? { portMappings: pipeline.environmentOptions.portMappings }
            : {}),
          namingPrompt:
            namingPrompt ?? this.ctx.provisioningPrompts.get(pipeline.id) ?? pipeline.taskTitle,
        }));
      pipeline.environmentId = environment.id;
      pipeline.environmentType = environment.environmentType;
      pipeline.phase = "starting-environment";
      await this.ctx.save(pipeline, record.revision);
      this.ctx.provisioningPrompts.delete(pipeline.id);
      return;
    }

    if (!pipeline.environmentId) {
      throw new Error("Build pipeline has no environment");
    }

    if (pipeline.phase === "starting-environment") {
      await this.recovery.configureEnvironment(pipeline);
      const environment = await this.ctx.storage.getEnvironment(pipeline.environmentId);
      if (!environment) throw new Error("Pipeline environment no longer exists");
      if (environment.status !== "running") {
        await this.ctx.invoke("start_environment", {
          environmentId: pipeline.environmentId,
        });
      }
      pipeline.phase = "waiting-for-setup";
      await this.ctx.save(pipeline, record.revision);
      return;
    }

    if (pipeline.phase === "waiting-for-setup") {
      const completedBuild = pipeline.sessions.find(
        (session) => session.phase === "build" && session.adoptedFromTabId && session.completedAt,
      );
      if (completedBuild) {
        // Interactive work already owns this checkout. Running setup or a
        // second Build could overwrite it; enter the usual Review preparation
        // path without sending anything to the original provider session.
        await this.startVerifiedReviewOrPrepare(pipeline);
        return;
      }
      // Setup writes the checkout and the Build stage follows it: wait for a
      // graph run holding the environment before running either.
      this.ctx.options.workspaceWriters
        ?.claim({ kind: "build-pipeline", id: pipeline.id }, pipeline.environmentId, "write")
        .release();
      await this.ctx.invoke("run_environment_setup", {
        environmentId: pipeline.environmentId,
      });
      // Setup temporarily owns the active terminal tab while it installs the
      // environment. Once that work is finished, move the authoritative pane
      // selection back to the build surface before starting the first agent
      // turn. Keeping this in the backend means a renderer that was unmounted
      // during setup catches up from the persisted layout when it returns.
      await this.ctx.storage.ensureBuildPipelineTab({
        pipelineId: pipeline.id,
        taskId: pipeline.taskId,
        environmentId: pipeline.environmentId,
        isLocal: pipeline.environmentType === "local",
        activate: "setup-handoff",
      });
      await this.startStage(pipeline, "build", "building");
      return;
    }

    if (
      (pipeline.pendingKanbanReactivation || pipeline.restartRequest) &&
      (!pipeline.kanbanReactivationRetryAt ||
        Date.now() >= Date.parse(pipeline.kanbanReactivationRetryAt))
    ) {
      // Keep reconciliation durable independently of dispatch. A transient
      // Kanban failure must neither strand nor dispatch the replacement twice.
      pipeline.pendingKanbanReactivation = true;
      try {
        await this.recovery.updateKanbanLifecycle(
          pipeline,
          { status: "in-progress" },
          { requireTicket: true },
        );
        delete pipeline.pendingKanbanReactivation;
        delete pipeline.kanbanReactivationRetryAt;
      } catch (error) {
        pipeline.kanbanReactivationRetryAt = new Date(Date.now() + 30_000).toISOString();
        log.warn("kanban.status-failed", { pipelineId: pipeline.id, error: formatLogError(error) });
      }
      await this.ctx.save(pipeline, pipeline.backendRevision);
      record.revision = pipeline.backendRevision;
    }

    if (pipeline.restartRequest) {
      const request = pipeline.restartRequest;
      delete pipeline.restartRequest;
      if (request.kind === "review-package") {
        await this.startReviewPackagePreparation(pipeline);
        return;
      }
      if (testsRunAfterFixes(pipeline)) {
        if (request.kind === "validation") {
          await this.testStep.begin(pipeline);
          return;
        }
        if (request.phase === "review") {
          // The code may have moved since the package was sealed.
          delete pipeline.reviewPackage;
          await this.testStep.openReview(pipeline);
          return;
        }
      }
      if (request.kind === "validation") {
        pipeline.phase = "preparing-package";
        if (!pipeline.validationRun) throw new Error("Validation restart plan is missing");
        await this.advanceValidation(pipeline);
        return;
      }
      await this.startStage(pipeline, request.phase, buildPhaseForSessionPhase(request.phase));
      return;
    }

    if (pipeline.skipRequest) {
      const { phase } = pipeline.skipRequest;
      delete pipeline.skipRequest;
      const testsNext = testsRunAfterFixes(pipeline) && phase !== "build" && phase !== "verify";
      if (!testsNext && (phase === "build" || phase === "rework")) {
        await this.startReviewPackagePreparation(pipeline);
        return;
      }
      if (phase === "review") {
        // The review produced nothing to address; verification judges the
        // work on its own.
        delete pipeline.reviewFanout;
        delete pipeline.structuredReview;
        delete pipeline.structuredReviewRequestId;
        delete pipeline.verificationResult;
        delete pipeline.verificationFeedback;
      }
      if (phase === "verify") {
        delete pipeline.verificationResult;
        delete pipeline.verificationFeedback;
        await this.recovery.deliverVerifiedWork(pipeline);
        return;
      }
      if (testsNext) await this.testStep.begin(pipeline);
      else await this.startStage(pipeline, "verify", "verifying");
      return;
    }

    if (await this.testStep.advance(pipeline)) return;
    if (await this.providerRecovery.hold(pipeline)) return;

    const automatic = duePanelRetry(pipeline);
    if (
      (pipeline.stageRetryRequested || automatic) &&
      pipeline.phase === "reviewing" &&
      usesReviewFanout(pipeline) &&
      pipeline.reviewFanout
    ) {
      delete pipeline.stageRetryRequested;
      if (automatic) {
        dropPendingProviderRecovery(pipeline);
        delete pipeline.error;
      }
      if (await this.reviewFanout().retryAfterFailure(pipeline, automatic)) {
        await this.advanceReviewFanout(pipeline);
        return;
      }
      if (
        automatic &&
        pipeline.reviewFanout.reviewers.some(
          (reviewer) =>
            reviewer.status !== "completed" && !reviewerGoesOnByItself(reviewer, automatic),
        )
      ) {
        // A whole new panel would ask the other failed reviewers again too.
        throw new Error(
          "The review did not go on by itself: its review package could not be verified. Press Retry to run the whole review again.",
        );
      }
      // No panel to keep, or a package that no longer verifies.
      await this.startStage(pipeline, "review", "reviewing");
      return;
    }

    if (pipeline.stageRetryRequested) {
      const phase = pipeline.phase as ResumableBuildPhase;
      const sessionPhase = sessionPhaseFor(phase);
      if (!sessionPhase) throw new Error(`Cannot retry pipeline phase ${phase}`);
      delete pipeline.stageRetryRequested;
      await this.startStage(pipeline, sessionPhase, phase);
      return;
    }

    if (pipeline.interactionRetryRequested) {
      const phase = pipeline.phase as ResumableBuildPhase;
      const sessionPhase = sessionPhaseFor(phase);
      if (!sessionPhase) throw new Error(`Cannot retry pipeline phase ${phase}`);
      delete pipeline.interactionRetryRequested;
      if (phase === "addressing-findings") {
        if (!pipeline.structuredReview) {
          throw new Error("Cannot retry addressing without the structured review");
        }
        await this.startStage(pipeline, sessionPhase, phase);
      } else {
        await this.startStage(pipeline, sessionPhase, phase);
      }
      return;
    }

    // The fan-out drives several reviewer sessions at once, so it cannot go
    // through the single-session path below. It owns the whole `reviewing`
    // phase and hands back one consolidated report.
    // Gated on the configuration rather than on the live record: a pipeline
    // that crashed between opening this stage and persisting its state has the
    // phase and no fan-out, and falling through to the single-session path
    // below would read whichever session happens to be current as the review.
    if (pipeline.phase === "reviewing" && usesReviewFanout(pipeline)) {
      // Handled here rather than on the idle path below: that path is reached
      // through the current session, and the fan-out has several.
      if (pipeline.reviewRetryRequested) {
        await this.agents.abandonReviewFanout(pipeline, "idle");
        delete pipeline.reviewRetryRequested;
        discardSessionReviewReports(pipeline);
        delete pipeline.reviewFanout;
        delete pipeline.structuredReview;
        delete pipeline.structuredReviewRequestId;
        delete pipeline.verificationResult;
        delete pipeline.verificationFeedback;
        await this.startReviewPackagePreparation(pipeline);
        return;
      }
      if (!pipeline.reviewFanout) {
        await this.startVerifiedReviewOrPrepare(pipeline);
        return;
      }
      await this.advanceReviewFanout(pipeline);
      return;
    }

    const validationTarget = reviewValidationStage(
      pipeline,
      resumablePhase(pipeline.phase) ?? undefined,
    );
    if (validationTarget) {
      if (validationTarget === "review-package") {
        delete pipeline.reviewRetryRequested;
        await this.startReviewPackagePreparation(pipeline);
        return;
      }
      const worker = sessionForCurrentPhase(pipeline);
      if (worker) {
        if (
          await dispatchWorkerMailTurn(this.ctx, pipeline, worker, async () => {
            const provider = await this.agents.provider(pipeline, sessionAgent(pipeline, worker));
            await this.dispatchPending(pipeline, provider);
          })
        )
          return;
      }
      await this.advanceValidation(pipeline);
      return;
    }

    const session = sessionForCurrentPhase(pipeline);
    if (!session) {
      await this.restartMissingStage(pipeline);
      return;
    }
    const currentAgent = sessionAgent(pipeline, session);
    const provider = await this.agents.provider(pipeline, currentAgent);
    // The interaction snapshot and the status read share one conditional
    // bridge request where the bridge reports state revisions (L-1).
    const observed = await observePipelinePass({
      provider,
      sessionId: session.sdkSessionId,
      requestId:
        session.structuredRequestId ??
        (pipeline.activePromptContext?.sessionId === session.sdkSessionId
          ? pipeline.activePromptContext.requestId
          : undefined),
      enforcePendingInteraction: () =>
        this.interactions.enforcePendingInteraction(pipeline, provider, session),
    });
    if (observed.handled) return;
    // Noting that a plan no longer waits saves the pipeline without ending the pass.
    record.revision = pipeline.backendRevision;
    // Read as data. A bridge that answers with a terminal turn error is
    // reachable, so this must reach both the reconnect-clearing block below —
    // otherwise a stale `reconnectAttempt` outlives the harness it accused —
    // and the `error` branch, which is the only one that fails the stage with
    // the provider's own explanation rather than an anonymous read fault.
    let { status } = observed.status;
    const {
      error: statusDetail,
      failureKind,
      failureReason,
      retryAfterMs,
      turnSettled,
      backgroundWorkLive,
      retainedContinuationRequestIds,
      interruption,
      contextUsage,
      usagePending,
      activity,
    } = observed.status;
    // Only the harness that was recorded as unreachable can clear its own
    // reconnect attempt. A stage transition resolves the *next* step's provider
    // before it records that step's session, so a failure there belongs to a
    // harness this session does not name — and clearing it on this session's
    // evidence would reset `startedAt` on every retry, so the reconnect deadline
    // would never elapse and the pipeline would retry a dead bridge forever.
    // An attempt written before the agent was recorded has no harness to
    // disagree with, so it keeps the original behaviour.
    if (
      pipeline.reconnectAttempt &&
      !pipeline.pendingPromptAttempt &&
      (pipeline.reconnectAttempt.agent === undefined ||
        pipeline.reconnectAttempt.agent === currentAgent)
    ) {
      delete pipeline.reconnectAttempt;
      delete pipeline.error;
      await this.ctx.save(pipeline, record.revision);
      return;
    }
    let continuation = dueSessionContinuation(pipeline, session);
    const gone = status === "missing";
    if (gone) {
      // What the result tool was given is kept outside the session, so a result
      // submitted before the session went away still finishes the step.
      const kept =
        session.resultTransport === "tool-v1" && session.structuredRequestId
          ? await this.ctx.readWorkflowResult<unknown>(
              provider,
              session,
              session.structuredRequestId,
            )
          : null;
      if (kept?.ok === true) {
        if (continuation) {
          dropPendingProviderRecovery(pipeline);
          delete pipeline.error;
          continuation = undefined;
        }
        if (pipeline.pendingPromptAttempt?.sessionId === session.sdkSessionId) {
          delete pipeline.pendingPromptAttempt;
        }
        await this.ctx.save(pipeline, record.revision);
        record.revision = pipeline.backendRevision;
        status = "idle";
      } else if (continuation) {
        // Nothing to go on in: the step starts again in a new session.
        delete continuation.sessionId;
        await this.ctx.save(pipeline, record.revision);
        return;
      } else {
        throw new Error(`The ${session.label.toLowerCase()} is no longer available`);
      }
    }
    // Before anything can fail, dispatch or advance: a steer this turn stopped
    // without reading goes back to the queue.
    if (await settleWaitingUserSteers(pipeline, session, provider)) {
      await this.ctx.save(pipeline, record.revision);
      return;
    }
    if (
      continuation &&
      (await this.continueStoppedStage(pipeline, provider, session, continuation, {
        working: status === "running" || status === "blocked",
        unsettled:
          turnSettled === false ||
          backgroundWorkLive === true ||
          (retainedContinuationRequestIds?.length ?? 0) > 0,
      }))
    )
      return;
    if (status === "error" && !continuation) {
      settlePipelineSessionActivity(session, activity);
      // Usage must survive failure handling, including when the transcript is
      // unreadable. Meter the observation independently of that best-effort read.
      await recordPipelineSessionUsage(session, provider, contextUsage, undefined);
      try {
        const transcript = sharedTranscriptRead(provider, session.sdkSessionId);
        await this.refreshMovedTranscript(session, provider, {
          force: true,
          read: transcript.read,
        }).catch(() => false);
        await recordPipelineSessionUsage(session, provider, contextUsage, transcript.taken());
        session.completedAt ??= new Date().toISOString();
        await this.ctx.save(pipeline, pipeline.backendRevision);
      } catch {
        // Metering/checkpoint failures must not replace the provider's failure.
      }
    }
    const limitRequestId =
      session.structuredRequestId ??
      pipeline.activePromptContext?.requestId ??
      session.sdkSessionId;
    // A sibling's resend can replace the bridge while this request's limit
    // decision waits; the replacement reports idle without the old error.
    const limitPending =
      pipeline.pendingPromptAttempt?.sessionId !== session.sdkSessionId &&
      pendingUsageLimitStop(provider, {
        status,
        settled:
          turnSettled !== false &&
          backgroundWorkLive !== true &&
          (retainedContinuationRequestIds?.length ?? 0) === 0,
        requestId: limitRequestId,
      });
    const stageStopped = () =>
      providerStopError({
        subject: session.label.toLowerCase(),
        agent: currentAgent,
        failureReason,
        failureKind,
        error: statusDetail ?? (interruption === "restart" ? "interrupted again" : undefined),
        retryAfterMs,
      });
    if (continuation) {
      // Its submitted result was found: the stage goes on below with it.
    } else if ((status === "error" && interruption !== "restart") || limitPending) {
      // A resend already waiting to be accepted: this error is the turn before it.
      if (
        pipeline.pendingPromptAttempt?.sessionId === session.sdkSessionId &&
        (session.usageLimitResends || pipeline.providerRecovery)
      ) {
        await this.dispatchPending(pipeline, provider);
        return;
      }
      const verdict = await provider.usageLimitStop?.({
        environmentId: pipeline.environmentId,
        requestId: limitRequestId,
        error: statusDetail,
        ...(failureKind ? { failureKind } : {}),
        resends: session.usageLimitResends ?? 0,
        ...(session.turnStartedAt ? { turnStartedAt: session.turnStartedAt } : {}),
        session: { label: session.label },
      });
      if (verdict === "wait") return;
      if (verdict === "resend") {
        // A submitted result survives the turn that produced it, as after a restart.
        const result = session.structuredRequestId
          ? await this.ctx.readWorkflowResult<unknown>(
              provider,
              session,
              session.structuredRequestId,
            )
          : null;
        if (result?.ok === true) {
          if (pipeline.pendingPromptAttempt?.sessionId === session.sdkSessionId) {
            delete pipeline.pendingPromptAttempt;
          }
        } else {
          // Reconnecting is what moves the bridge to the new account.
          await this.agents.evictUnreachableProvider(pipeline, currentAgent, provider);
          await this.continueUsageLimitedStage(
            pipeline,
            await this.agents.provider(pipeline, currentAgent),
            session,
          );
          return;
        }
      } else {
        // A result the step submitted before the error stands, and the idle
        // path below accepts it. Only the result tool proves one: a structured
        // reply of a failed turn is part of the failure.
        const kept =
          (limitPending || session.resultTransport === "tool-v1") && session.structuredRequestId
            ? await this.ctx.readWorkflowResult<unknown>(
                provider,
                session,
                session.structuredRequestId,
              )
            : null;
        if (kept?.ok !== true) {
          const stopped = stageStopped();
          if (
            pipeline.pendingPromptAttempt?.sessionId === session.sdkSessionId &&
            (stopped.stop.cause === "authentication" || isPassingProviderCause(stopped.stop.cause))
          ) {
            // Whether this prompt arrived is not settled yet. Settle it first:
            // the error may be the turn before it.
            await this.dispatchPending(pipeline, provider);
            return;
          }
          throw stopped;
        }
        if (pipeline.pendingPromptAttempt?.sessionId === session.sdkSessionId) {
          delete pipeline.pendingPromptAttempt;
        }
      }
    } else if (status === "error") {
      // A submitted result survives the process that produced it. Otherwise
      // continue this stage once, under a new durable dispatch/result key.
      const result = session.structuredRequestId
        ? await this.ctx.readWorkflowResult<unknown>(provider, session, session.structuredRequestId)
        : null;
      if (result?.ok !== true) {
        if (
          pipeline.pendingPromptAttempt?.sessionId === session.sdkSessionId &&
          session.restartContinuationSent
        ) {
          await this.dispatchPending(pipeline, provider);
          return;
        }
        if (!session.restartContinuationSent) {
          await this.continueInterruptedStage(pipeline, provider, session);
          return;
        }
        throw stageStopped();
      }
      // The result proves this dispatch ran, including an attempt whose HTTP
      // acceptance was lost before the restart.
      if (pipeline.pendingPromptAttempt?.sessionId === session.sdkSessionId) {
        delete pipeline.pendingPromptAttempt;
      }
    }
    if (status === "blocked") {
      // Observe-only Milestone 3 must not advance or fail a phase. The parked
      // request remains provider-owned until Milestone 4 applies its policy.
      session.status = "running";
      return;
    }
    if (
      pipeline.pendingPromptAttempt &&
      pipeline.pendingPromptAttempt.sessionId === session.sdkSessionId
    ) {
      if (status === "running") {
        const background = pipeline.pendingPromptAttempt.backgroundMessage;
        if (background)
          this.ctx.settleArtifactTurn(pipeline, session, background.context?.requestId);
        delete pipeline.pendingPromptAttempt;
        delete pipeline.reconnectAttempt;
        delete pipeline.error;
        await this.ctx.save(pipeline, record.revision);
        return;
      }
      await this.dispatchPending(pipeline, provider);
      return;
    }
    if (status === "idle" && turnSettled === false) return;
    // Claude releases a turn to idle while background agents it launched are
    // still running, then re-enters the same session once they settle — and a
    // retained continuation covers the gap between the two. Either way the
    // stage's work is not done: advancing here would start the next stage
    // against a worktree this session is still about to change. Only this
    // pipeline drives the session, so any retained continuation is its own.
    const backgroundWorkPending =
      status === "idle" &&
      (backgroundWorkLive === true || (retainedContinuationRequestIds?.length ?? 0) > 0);
    if (status === "running" || backgroundWorkPending) {
      if (backgroundWorkPending && userMessageDueDuringBackgroundWork(pipeline, session)) {
        await this.dispatchUserMessage(pipeline, provider, session, true);
        return;
      }
      const statusChanged = session.status !== "running";
      session.status = "running";
      const waitChanged = session.awaitingBackgroundWork !== (backgroundWorkPending || undefined);
      if (backgroundWorkPending) {
        session.awaitingBackgroundWork = true;
      } else {
        clearBackgroundWait(session);
      }
      // What the stage view draws beside the transcript: task cards and the
      // turn's status line. A task starting or settling shows at once; output
      // and token movement waits for the persist boundary below.
      const activityChange = recordPipelineSessionActivity(session, activity, status === "running");
      // Viewers read the committed copy, which only a save changes, so the
      // transcript is looked at only when this pass may save it: a status
      // change, the persist boundary, or a shown stall warning that movement
      // must clear at once. Even then the whole body is read only when a
      // bounded probe shows it moved since that committed copy.
      const persistDue = this.shouldPersistTranscript(session);
      const transcript = sharedTranscriptRead(provider, session.sdkSessionId);
      const transcriptLook =
        statusChanged || waitChanged || persistDue || pipeline.stallWarning !== undefined;
      const transcriptChanged = transcriptLook
        ? await this.refreshMovedTranscript(session, provider, { read: transcript.read })
        : false;
      // Live usage, so a running node shows what the turn has cost so far.
      // Like a transcript delta it waits for the persist boundary below.
      const usageChanged = await recordPipelineSessionUsage(
        session,
        provider,
        contextUsage,
        transcript.taken(),
      );
      const previousWarning = pipeline.stallWarning;
      if (transcriptChanged) {
        delete pipeline.stallWarning;
      } else if (
        elapsedSinceLatest(
          session.turnStartedAt,
          session.messagesPersistedAt,
          session.startedAt,
        )! >= DEFAULT_STALL_WARNING_MS &&
        pipeline.stallWarning?.sessionId !== session.sdkSessionId
      ) {
        pipeline.stallWarning = {
          sessionId: session.sdkSessionId,
          detectedAt: new Date().toISOString(),
        };
      }
      const warningChanged = previousWarning !== pipeline.stallWarning;
      // A status change is a state transition and always persists. A pure
      // transcript delta waits for the persist boundary: a streaming turn moves
      // on every tick, and each checkpoint writes the transcript's new chunks
      // and this pipeline's control row. A pass that read nothing had no
      // warning to clear, and its stall clock is younger than the persist
      // interval, so no warning can appear on it either.
      if (
        statusChanged ||
        waitChanged ||
        warningChanged ||
        activityChange.transition ||
        ((transcriptChanged || usageChanged || activityChange.changed) && persistDue)
      ) {
        if (transcriptLook) session.messagesPersistedAt = new Date().toISOString();
        await this.ctx.save(pipeline, record.revision);
      }
      return;
    }

    const wasRunning = session.status === "running";
    session.status = "idle";
    const activityChanged = settlePipelineSessionActivity(session, activity).changed;
    const completionChanged = session.completedAt === undefined;
    session.completedAt ??= new Date().toISOString();
    delete pipeline.stallWarning;
    // The turn ended, and its artifact grant with it.
    this.ctx.settleArtifactTurn(
      pipeline,
      session,
      pipeline.activePromptContext?.requestId ?? pipeline.pendingPromptAttempt?.requestId,
    );
    // The pass that sees the turn end reads the whole transcript whatever the
    // probe says, so the handoff window and request-id recovery below see the
    // final copy. Later idle passes (a structured-result wait, PR detection)
    // read it again only when the provider shows it moved.
    const transcript = sharedTranscriptRead(provider, session.sdkSessionId);
    const transcriptChanged = await this.refreshMovedTranscript(session, provider, {
      force: wasRunning,
      read: transcript.read,
    }).catch((error: unknown) => {
      // A session that is gone has no transcript left; its stored copy stays.
      if (gone) return false;
      throw error;
    });
    const usageChanged = await recordPipelineSessionUsage(
      session,
      provider,
      contextUsage,
      transcript.taken(),
    );
    // Retain the result contract even if usage finalization defers this boundary.
    session.validationPlan ??= pipeline.activePromptContext?.validationPlan;
    delete pipeline.pendingPromptAttempt;
    delete pipeline.activePromptContext;
    const previousUsagePolls = session.usageFinalizationPolls;
    const waitForUsage = deferPipelineSessionUsage(session, usagePending, {
      count: (scope) => this.ctx.reviewerPollGate.count(scope, this.ctx.passTrigger(pipeline.id)),
      exhausted: (scope, count, limit) => this.ctx.reviewerPollGate.exhausted(scope, count, limit),
      clear: (scope) => this.ctx.reviewerPollGate.clear(scope),
    });
    if (
      wasRunning ||
      completionChanged ||
      transcriptChanged ||
      usageChanged ||
      activityChanged ||
      previousUsagePolls !== session.usageFinalizationPolls
    ) {
      // The turn is over, so this is the final transcript. Persist it now
      // rather than leaving the throttled tail to whichever branch runs next —
      // several of them return without saving.
      session.messagesPersistedAt = new Date().toISOString();
      await this.ctx.save(pipeline, pipeline.backendRevision);
    }

    if (waitForUsage) return;

    if (pipeline.reviewRetryRequested) {
      delete pipeline.reviewRetryRequested;
      discardSessionReviewReports(pipeline);
      delete pipeline.structuredReview;
      delete pipeline.structuredReviewRequestId;
      delete pipeline.verificationResult;
      delete pipeline.verificationFeedback;
      delete pipeline.delivery;
      await this.startReviewPackagePreparation(pipeline);
      return;
    }

    // A steer still unaccounted for goes before later messages and the next stage.
    if (
      waitingUserSteers(pipeline).length > 0 &&
      (pipeline.pendingUserMessages?.length ?? 0) < MAX_PIPELINE_USER_MESSAGES
    ) {
      const hold = holdForWaitingUserSteers(
        pipeline,
        this.ctx.reviewerPollGate,
        this.ctx.passTrigger(pipeline.id),
      );
      await this.ctx.save(pipeline, pipeline.backendRevision);
      if (hold) return;
    }

    // Nothing more can be sent to a session that is gone: a queued message goes
    // to the next step's.
    if (!gone) {
      if (pipeline.pendingUserMessages?.length) {
        await this.dispatchUserMessage(pipeline, provider, session);
        return;
      }

      // Mail queued for this worker while its turn ran is its next turn, before
      // the pipeline moves on and the worker ends.
      if (await this.dispatchWorkerMail(pipeline, provider, session)) return;
    }

    // A stage whose long checks have not reached it does not finish yet.
    if (await this.holdForLongChecks(pipeline, provider, session)) return;

    switch (pipeline.phase) {
      case "building":
      case "reworking":
        // The Build turn said review should not run: no work was needed, or
        // it had to stop. Checked before package preparation so none of the
        // later stages' sessions start.
        if (
          await stopAfterBuild(pipeline, session, {
            complete: (target) => this.recovery.complete(target),
            save: (target) => this.ctx.save(target, target.backendRevision),
          })
        )
          return;
        // After failed tests the Test step decides, with the results at hand.
        if (
          (!testsRunAfterFixes(pipeline) || pipeline.verificationResult === "fail") &&
          (await this.pauseUnchangedRework(pipeline, session))
        )
          return;
        if (testsRunAfterFixes(pipeline)) {
          await this.testStep.finishHandover(pipeline, provider, session);
          return;
        }
        if (usesPackagePreparationSession(pipeline)) {
          await this.startReviewPackagePreparation(pipeline);
          return;
        }
        await this.finishReviewPackagePreparation(pipeline, provider, session);
        return;
      case "preparing-package":
        await this.finishReviewPackagePreparation(pipeline, provider, session);
        return;
      case "reviewing":
        await this.finishReview(pipeline, provider, session);
        return;
      case "addressing-findings":
        if (testsRunAfterFixes(pipeline)) {
          await this.testStep.finishHandover(pipeline, provider, session);
          return;
        }
        await this.recovery.finishAddressFindings(pipeline, provider, session);
        return;
      case "verifying":
        await this.recovery.finishVerification(pipeline, provider, session);
        return;
      case "creating-pr":
        await this.recovery.finishPullRequest(pipeline);
        return;
      case "resolving-conflicts":
        await this.recovery.finishConflictResolution(pipeline);
        return;
      default:
        return;
    }
  }

  async probeWorktreeOnce(
    pipeline: BuildPipeline,
    options: ReviewWorktreeProbeOptions = {},
  ): Promise<ReviewWorktreeSnapshot> {
    return probeReviewWorktreeOnce(
      (command, args) => this.ctx.invoke(command, args),
      pipeline.environmentId,
      options,
    );
  }

  /**
   * Nothing is delivered on results that are open or belong to another commit,
   * whichever way the build got here: a skipped Verify, a restarted PR step or
   * a merge that resolved a conflict. Sends such a build through the Test step
   * again and returns whether it did.
   */
  async returnToTests(pipeline: BuildPipeline): Promise<boolean> {
    if (!testsRunAfterFixes(pipeline) || pipeline.testRules !== "required") return false;
    const state = pipeline.changeTests;
    if (state && holdingChangeTests(state).length === 0) {
      const { head } = await this.validationBaseline(pipeline, "verify");
      if (head === state.headRef) return false;
    }
    delete pipeline.verificationResult;
    delete pipeline.verificationFeedback;
    await this.testStep.begin(pipeline);
    return true;
  }

  /** The worktree HEAD before a stage starts, or undefined when it cannot be read. */
  private async headAtStageStart(pipeline: BuildPipeline): Promise<string | undefined> {
    const snapshot = await this.probeWorktreeOnce(pipeline);
    return snapshot.status === "unknown" ? undefined : snapshot.head;
  }

  /**
   * Content identity of the worktree, or undefined when it cannot be observed.
   *
   * Undefined is not an error: the only consumer is the unchanged-fix check,
   * which then lets the loop continue exactly as it did before the check
   * existed rather than failing a stage over an optional optimisation.
   */
  async worktreeFingerprint(pipeline: BuildPipeline): Promise<string | undefined> {
    const snapshot = await probeReviewWorktree(
      (command, args) => this.ctx.invoke(command, args),
      pipeline.environmentId,
      WORKTREE_PROBE_ATTEMPTS,
      { fingerprint: true },
    );
    return snapshot.status === "unknown" ? undefined : snapshot.fingerprint;
  }

  /**
   * Pauses the pipeline when a fix turn ended without changing the worktree.
   *
   * Review and verification of byte-identical code reach the same verdict, so
   * continuing would only spend full review rounds until the iteration cap and
   * then fail a branch whose work may be finished. The usual cause is a failure
   * the fix agent judged unrelated to this branch — a test that also fails on
   * the target branch, or one the host cannot run — and that is a call for a
   * person, not for another round.
   *
   * The baseline is consumed on the first comparison, so Resume runs the next
   * round as before instead of pausing again on the same turn.
   */
  async pauseUnchangedRework(pipeline: BuildPipeline, session: PipelineSession): Promise<boolean> {
    const baseline = session.reworkWorktreeFingerprintAtStart;
    if (session.phase !== "rework" || !baseline) return false;
    // Every attempt in this fix stage shares the original baseline. Consume
    // all copies so a restart or Resume cannot compare this same stage again.
    for (const attempt of pipeline.sessions) {
      if (attempt.phase === "rework" && attempt.iteration === session.iteration) {
        delete attempt.reworkWorktreeFingerprintAtStart;
      }
    }
    const current = await this.worktreeFingerprint(pipeline);
    if (current !== baseline) {
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return false;
    }
    pipeline.pausedFromPhase = "reworking";
    pipeline.phase = "paused";
    pipeline.pauseCause = "supervisor";
    pipeline.error = UNCHANGED_REWORK_PAUSE_MESSAGE;
    delete pipeline.stallWarning;
    await this.ctx.save(pipeline, pipeline.backendRevision);
    return true;
  }

  /**
   * Establishes the baseline a guarded stage (Verify, or Review over a package)
   * will later be certified against.
   *
   * A dirty start is not a failure. The build stage is only *asked* to commit,
   * the verifier is told which paths were left behind, and the guard cares
   * about what the stage itself changed rather than where it began. Only a
   * state the backend could not observe at all is fatal, and it is fatal *here*
   * — before the turn is dispatched — because a stage that can never be
   * certified is not worth an agent turn, and failing after the fact would
   * discard a completed turn and report it as a Git error.
   */
  async validationBaseline(
    pipeline: BuildPipeline,
    sessionPhase: "review" | "verify",
  ): Promise<ObservedWorktreeSnapshot> {
    return this.readOnly.captureSession(pipeline, sessionPhase);
  }

  /**
   * Rejects a guarded turn that changed the workspace rather than only reading
   * it and writing ignored output. See `compareWorkspace` in
   * `workspace-read-only-guard.ts` for exactly what counts as a change.
   */
  async assertValidationWorktreeUnchanged(
    pipeline: BuildPipeline,
    session: PipelineSession,
    options: { repairableOnly?: boolean } = {},
  ): Promise<void> {
    await this.readOnly.certifySession(pipeline, session, options);
  }

  /**
   * Accepts the build model's preparation metadata, then has the backend create
   * the single immutable package every reviewer will read.
   *
   * Legacy in-flight build sessions have no structured key. They receive one
   * preparation-only follow-up in the same session, preserving the model and
   * its implementation context across an upgrade.
   */
  async finishReviewPackagePreparation(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<void> {
    const repository = await this.ctx.storage.getRepositoryConfig(pipeline.projectId);
    const targetBranch = defaultPrTargetBranch(repository);
    await this.ctx.refreshWorkflowRollout();
    if (!session.structuredRequestId) {
      const requestId = randomUUID();
      const startedAt = new Date().toISOString();
      const prompt = withUnattendedPolicy(reviewPackagePreparationPrompt(pipeline, targetBranch));
      session.structuredRequestId = requestId;
      session.producedReviewPackagePlan = true;
      session.resultTransport = this.ctx.workflowToolEnabled(
        sessionAgent(pipeline, session),
        "review-preparation",
      )
        ? "tool-v1"
        : "structured-output-v1";
      session.resultSubmission = session.resultTransport === "tool-v1" ? "preparing" : undefined;
      session.structuredResultStatus = "pending";
      delete session.buildOutcome;
      session.turnStartedAt = startedAt;
      delete session.completedAt;
      delete session.usageFinalizationPolls;
      pipeline.pendingPromptAttempt = {
        dispatchVersion: 1,
        id: randomUUID(),
        sessionId: session.sdkSessionId,
        requestId,
        phase: pipeline.phase as "building" | "reworking" | "preparing-package",
        prompt,
        useTaskImages: false,
        structuredReview: true,
        resultTransport: session.resultTransport,
        startedAt,
      };
      await this.ctx.save(pipeline, pipeline.backendRevision);
      await this.dispatchPending(pipeline, provider);
      return;
    }
    const result = await this.ctx.readWorkflowResult<unknown>(
      provider,
      session,
      session.structuredRequestId,
    );
    if (!result) {
      await this.recovery.awaitStructuredResult(
        pipeline,
        provider,
        session,
        "review package preparation",
      );
      return;
    }
    delete session.structuredWaitStartedAt;
    if (!result.ok) throw new Error(result.error.message);
    if (result.value && typeof result.value === "object" && "commands" in result.value) {
      // Forward passes clear their run before the next plan; one left over is
      // still the record's only copy, so keep its summary.
      archiveValidationRun(pipeline);
      // The run belongs to package preparation, whichever turn planned it.
      pipeline.phase = "preparing-package";
      pipeline.validationRun = newReviewValidationRun(
        `review-validation-${randomUUID()}`,
        parseReviewValidationPlan(result.value),
      );
      pipeline.validationRun.discoveryDurationMs = Math.max(
        0,
        Date.now() - Date.parse(session.turnStartedAt ?? session.startedAt),
      );
      session.structuredResultStatus = "accepted";
      session.producedReviewPackagePlan = true;
      this.ctx.stageWorkflowResultConsumption(pipeline, session, session.structuredRequestId);
      await this.ctx.save(pipeline, pipeline.backendRevision);
      await this.ctx.consumeWorkflowResult(pipeline, session, session.structuredRequestId);
      return;
    }
    const preparation = parseReviewPreparationResult(result.value);
    const packageId = buildPipelineReviewPackageId(pipeline);
    const round = pipeline.iteration + 1;
    const notes = await promptNotesText(this.ctx.storage, pipeline.projectId);
    const boundedContext = buildPipelineReviewPackageContext(pipeline, notes);
    const generated = await this.ctx.invoke<unknown>("generate_review_package", {
      environmentId: pipeline.environmentId,
      packageId,
      round,
      targetBranch,
      preparation,
      additionalLimitations: boundedContext.limitations,
    });
    pipeline.reviewPackage = parseReviewPackageReference(generated, {
      id: packageId,
      round,
      targetBranch,
    });
    session.structuredResultStatus = "accepted";
    session.producedReviewPackagePlan = true;
    this.ctx.stageWorkflowResultConsumption(pipeline, session, session.structuredRequestId);
    await this.startStage(pipeline, "review", "reviewing");
    await this.ctx.consumeWorkflowResult(pipeline, session, session.structuredRequestId);
  }

  private async advanceValidation(pipeline: BuildPipeline): Promise<void> {
    let run = pipeline.validationRun!;
    // A skipped run is stopped, and then sealed with the results it had.
    const skipped = pipeline.skippedValidationRunId === run.id;
    if (run.status === "planned" || run.status === "running") {
      const { environmentId } = pipeline;
      const current = run;
      const request = skipped ? "cancel" : run.status === "planned" ? "start" : "status";
      run = await askValidationRun({
        run,
        request,
        send: () =>
          this.ctx.invoke(`${request}_review_validation`, { environmentId, run: current }),
        environment: () => this.ctx.storage.getEnvironment(environmentId),
      });
      if (run === current) return;
      pipeline.validationRun = run;
      await this.ctx.save(pipeline, pipeline.backendRevision);
      if (run.status === "planned" || run.status === "running") return;
    }
    const repository = await this.ctx.storage.getRepositoryConfig(pipeline.projectId);
    const targetBranch = defaultPrTargetBranch(repository);
    const round = pipeline.iteration + 1;
    const notes = await promptNotesText(this.ctx.storage, pipeline.projectId);
    const sealingStarted = Date.now();
    const generated = await this.ctx.invoke<unknown>("generate_review_package", {
      environmentId: pipeline.environmentId,
      packageId: run.id,
      round,
      targetBranch,
      preparation: validationPreparation(run, { allowCancelled: skipped }),
      expectedHead: run.plan.headRef,
      validationPlan: run.plan,
      additionalLimitations: buildPipelineReviewPackageContext(pipeline, notes).limitations,
    });
    run.sealingDurationMs = Date.now() - sealingStarted;
    pipeline.reviewPackage = parseReviewPackageReference(generated, {
      id: run.id,
      round,
      targetBranch,
    });
    await this.startStage(pipeline, "review", "reviewing");
  }

  async findLinkedEnvironment(
    pipeline: Pick<BuildPipeline, "id" | "projectId">,
  ): Promise<Environment | undefined> {
    return (await this.ctx.storage.getEnvironmentsByProject(pipeline.projectId)).find(
      (environment) =>
        environment.buildPipelineId === pipeline.id && !environment.deletionRequestedAt,
    );
  }

  async assertReviewPackageIntegrity(
    environmentId: string,
    reviewPackage: ReviewPackageReference,
  ): Promise<ReviewPackageVerification> {
    const verification = await this.ctx.invoke<ReviewPackageVerification>("verify_review_package", {
      environmentId,
      reviewPackage,
    });
    if (!verification.valid) {
      throw new Error(
        `Review package integrity verification failed: ${verification.reason ?? "unknown reason"}`,
      );
    }
    return verification;
  }

  private async startVerifiedReviewOrPrepare(pipeline: BuildPipeline): Promise<void> {
    // A package of test results is not one to review.
    if (testedPackagePath(pipeline)) delete pipeline.reviewPackage;
    const reviewPackage = pipeline.reviewPackage;
    if (reviewPackage && "kind" in reviewPackage) {
      const verification = await this.ctx.invoke<{ valid: boolean; reason?: string }>(
        "verify_review_package",
        { environmentId: pipeline.environmentId, reviewPackage },
      );
      if (!verification.valid) delete pipeline.reviewPackage;
    }
    if (pipeline.reviewPackage) {
      await this.startStage(pipeline, "review", "reviewing");
    } else {
      await this.startReviewPackagePreparation(pipeline);
    }
  }

  async refreshTranscript(
    session: PipelineSession,
    provider: BuildPipelineProvider,
    observedMessages?: readonly unknown[],
    probe?: ProgressSample,
  ): Promise<boolean> {
    const messages = observedMessages
      ? Array.from(observedMessages)
      : await provider.messages(session.sdkSessionId);
    // The body is held by the checkpointer, not the snapshot: the next save
    // commits it to the transcript store before the control record that
    // references it (plan step 16). "Changed" means changed since the last
    // committed checkpoint, so a throttled delta is re-detected until saved.
    return this.ctx.transcriptCheckpoints.observe(session, messages, probe);
  }

  /**
   * {@link refreshTranscript}, but the whole transcript is read only when it
   * may have moved since the committed copy, and then only the part that
   * moved where the provider can prove the rest did not.
   *
   * A bounded progress probe goes first: a conditional read of the newest
   * messages, answered `unchanged` from the provider's source token without a
   * body. Only summary probes track revisions outside the tail; legacy probes
   * cannot skip a checkpoint read. When a summary matches the probe the
   * committed copy was read under, nothing
   * else is read and the answer is "unchanged". A moved probe refreshes the
   * copy the last refresh observed from a bounded raw window when the probe
   * certifies every older row unchanged (`transcript-bounded-refresh.ts`).
   * Otherwise — no copy yet (a new session, a backend restart), a probe that
   * failed and so taught nothing, or one that cannot certify the splice —
   * the whole transcript is read as before, and the probe becomes the new
   * baseline. The probe always precedes the read, so a baseline never
   * describes content newer than the copy it vouches for.
   *
   * `force` reads the whole transcript even when the probe matches (the pass
   * that sees a turn end). `read` supplies the whole read, so a caller that
   * shares one read per pass keeps sharing it. A provider without the bounded
   * snapshot surface has no cheap probe and keeps reading the whole body.
   */
  async refreshMovedTranscript(
    session: PipelineSession,
    provider: BuildPipelineProvider,
    options: { force?: boolean; read?: () => Promise<readonly unknown[]> } = {},
  ): Promise<boolean> {
    return refreshMovedPipelineTranscript({
      checkpoints: this.ctx.transcriptCheckpoints,
      session,
      provider,
      ...options,
    });
  }

  shouldPersistTranscript(session: PipelineSession): boolean {
    const elapsed = elapsedSince(session.messagesPersistedAt);
    return elapsed === null || elapsed >= this.ctx.transcriptPersistIntervalMs;
  }

  /**
   * Dispatches the oldest queued user message into the current session.
   *
   * The message moves out of the queue and into the durable prompt attempt
   * before anything is sent, so a dispatch whose response is lost is retried by
   * the normal pending-attempt path under the same request id rather than being
   * either dropped or delivered twice.
   */
  async dispatchUserMessage(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
    duringBackgroundWork = false,
  ): Promise<void> {
    const [next, ...rest] = pipeline.pendingUserMessages ?? [];
    if (!next) return;
    const phase = resumablePhase(pipeline.phase);
    if (!phase) return;
    const backgroundMessage = duringBackgroundWork
      ? {
          message: next,
          context: pipeline.activePromptContext,
          stallWarning: pipeline.stallWarning,
          session: {
            validationPlan: session.validationPlan,
            structuredRequestId: session.structuredRequestId,
            structuredResultStatus: session.structuredResultStatus,
            structuredWaitStartedAt: session.structuredWaitStartedAt,
            turnStartedAt: session.turnStartedAt,
            completedAt: session.completedAt,
            usageFinalizationPolls: session.usageFinalizationPolls,
          },
        }
      : undefined;
    if (duringBackgroundWork) {
      session.validationPlan ??= pipeline.activePromptContext?.validationPlan;
      delete pipeline.activePromptContext;
    }
    if (preparesReviewPackage(phase, pipeline)) discardPreparationResult(session);
    if (rest.length) {
      pipeline.pendingUserMessages = rest;
    } else {
      delete pipeline.pendingUserMessages;
    }
    const requestId = randomUUID();
    const startedAt = new Date().toISOString();
    pipeline.pendingPromptAttempt = {
      backgroundMessage,
      dispatchVersion: 1,
      id: next.id,
      sessionId: session.sdkSessionId,
      requestId,
      phase,
      prompt: next.text,
      useTaskImages: false,
      startedAt,
    };
    delete session.buildOutcome;
    session.turnStartedAt = startedAt;
    delete session.completedAt;
    delete session.usageFinalizationPolls;
    delete pipeline.stallWarning;
    clearBackgroundWait(session);
    await this.ctx.save(pipeline, pipeline.backendRevision);
    await this.dispatchPending(pipeline, provider);
  }

  /** Queued mail for the current worker as its next turn (`worker-mail.ts`). */
  dispatchWorkerMail(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<boolean> {
    return dispatchWorkerMailTurn(this.ctx, pipeline, session, () =>
      this.dispatchPending(pipeline, provider),
    );
  }

  async ensureSourceLink(pipeline: BuildPipeline): Promise<void> {
    if (!pipeline.environmentId || pipeline.sourceLinkedAt) return;
    if (pipeline.source?.type === "kanban") {
      await this.ctx
        .invoke("update_kanban_task", {
          taskId: pipeline.source.taskId,
          environmentId: pipeline.environmentId,
          buildPipelineId: pipeline.id,
        })
        .catch((error: unknown) => {
          // A ticket deleted during setup must not fail the build it started.
          if (!errorMessage(error).startsWith("Kanban task not found")) throw error;
        });
    }
    if (pipeline.featurePlanId) {
      await this.ctx.invoke("update_feature_plan", {
        featureId: pipeline.featurePlanId,
        updates: {
          status: "building",
          buildTaskId: pipeline.taskId,
          buildPipelineId: pipeline.id,
          codexEnvironmentId: pipeline.environmentId,
        },
      });
    }
    pipeline.sourceLinkedAt = new Date().toISOString();
    await this.ctx.save(pipeline, pipeline.backendRevision);
  }

  async restartMissingStage(pipeline: BuildPipeline): Promise<void> {
    const phase = resumablePhase(pipeline.phase);
    const stage = phase ? sessionPhaseFor(phase) : null;
    if (!phase || !stage) throw new Error(`Cannot recover pipeline phase ${pipeline.phase}`);
    if (stage === "review") {
      await this.startVerifiedReviewOrPrepare(pipeline);
      return;
    }
    await this.startStage(pipeline, stage, phase);
  }

  /**
   * Opens the package preparation session (`package-preparation`, pipeline
   * phase `preparing-package`): after Build or Rework when the package is
   * prepared by a session of its own, and before a review retry or a
   * package-less review on every pipeline. Its completion shares the
   * Build/Rework path (`finishReviewPackagePreparation`), which keeps
   * structured-result recovery and package generation in one state machine.
   */
  async startReviewPackagePreparation(pipeline: BuildPipeline): Promise<void> {
    if (testsRunAfterFixes(pipeline)) {
      // Nothing runs before this review, so there is nothing to plan.
      delete pipeline.reviewPackage;
      await this.testStep.openReview(pipeline);
      return;
    }
    const repository = await this.ctx.storage.getRepositoryConfig(pipeline.projectId);
    const targetBranch = defaultPrTargetBranch(repository);
    if (pipeline.validationRun) {
      const cancelled = await this.ctx.invoke<unknown>("cancel_review_validation", {
        environmentId: pipeline.environmentId,
        run: pipeline.validationRun,
      });
      archiveValidationRun(
        pipeline,
        isReviewValidationRun(cancelled) ? cancelled : pipeline.validationRun,
      );
    }
    delete pipeline.reviewPackage;
    await this.startStage(pipeline, "package-preparation", "preparing-package", {
      // The dedicated preparation runs under the preparation step, not Build.
      prompt: withBuildStepInstructions(
        `${pullRequestStageOnlyRule(targetBranch)}\n\n${reviewValidationDiscoveryPrompt(targetBranch)}`,
        pipelineReviewPreparationInstructions(pipeline),
      ),
      images: [],
      schema: REVIEW_VALIDATION_PLAN_SCHEMA,
      label: buildPipelineStage("preparation").session!.label,
      settings: pipeline.reviewPreparation
        ? {
            agent: pipeline.reviewPreparation.agent,
            model: pipeline.reviewPreparation.model,
            effort: pipeline.reviewPreparation.reasoningEffort,
            fastMode: pipeline.reviewPreparation.fastMode,
          }
        : await this.agents.stepSettings(pipeline, "package-preparation"),
    });
  }

  /**
   * Applies one pass of the multi-model review stage.
   *
   * The fan-out reports what happened rather than mutating the phase itself,
   * so that the transition into `addressing` or `verifying` stays where every
   * other stage transition is, and a failure is raised the same way any other stage's is.
   */
  async advanceReviewFanout(pipeline: BuildPipeline): Promise<void> {
    const step: ReviewFanoutStep = await this.reviewFanout().advance(pipeline);
    if (step.kind === "working") return;
    if (step.kind === "failed") throw reviewPanelError(pipeline, step);
    const report = pipeline.structuredReview ?? pipeline.reviewFanout?.report;
    if (!report) throw new Error("The consolidated review report is missing");
    // The consolidated report routes exactly as a single reviewer's does:
    // Address when it has findings (or failed validation to repair),
    // otherwise straight to Verify.
    const next = stageAfterReview(report, {
      addressRecordedValidation: await this.addressesRecordedValidation(pipeline),
    });
    // The next stage opens first, and only then is the record dropped.
    // Doing it the other way round leaves a window in which the phase is still
    // `reviewing` with nothing to drive it, which the branch above would have
    // to recover from by re-running every reviewer.
    await this.startAfterReview(pipeline, next);
    // Everything downstream reads `structuredReview`, which the fan-out has
    // already written. Dropping the record keeps the snapshot from carrying a
    // completed fan-out through the rest of the run — and makes a later review
    // iteration start a fresh one rather than resume this one.
    delete pipeline.reviewFanout;
    await this.ctx.save(pipeline, pipeline.backendRevision);
  }

  /**
   * Whether a clean review still goes to Address Findings: when the setting
   * that has Address Findings repair pre-existing failures is on (the
   * default) and the round's recorded validation failed. Without it a clean
   * review went straight to Verify, which passes a pre-existing failure
   * without anything ever trying to fix it. Failures the branch caused are
   * repaired there too rather than by a later Rework round. With the setting
   * off, a clean review routes as it always has.
   */
  private async addressesRecordedValidation(pipeline: BuildPipeline): Promise<boolean> {
    if (!recordedValidationFailed(pipeline)) return false;
    const config = await this.ctx.storage.loadConfig();
    return addressFindingsPreExistingFailurePolicy(config.global) === "repair";
  }

  /**
   * Opens a stage, first claiming the checkout against graph runs (D3 across
   * engines, `workspace-writers.ts`): a writing stage waits while a graph run
   * reads or writes the environment, a review while one writes. Waiting is a
   * {@link WorkspaceBusyError} thrown before anything is saved or sent;
   * `runLocked` swallows it and the next pass re-derives the same start from
   * the stored record, exactly as after a provider that was unreachable.
   */
  async startStage(
    pipeline: BuildPipeline,
    sessionPhase: PipelineSessionPhase,
    phase: ResumableBuildPhase,
    override?: StageOverride,
  ): Promise<void> {
    // Package preparation needs its own prompt, schema and settings, so a
    // retry, interaction retry or recovery of the stage starts it afresh.
    if (sessionPhase === "package-preparation" && !override) {
      await this.startReviewPackagePreparation(pipeline);
      return;
    }
    const writers = this.ctx.options.workspaceWriters;
    const use = buildPipelineSessionStage(sessionPhase).turn === "read-only" ? "read" : "write";
    const claim =
      writers && pipeline.environmentId
        ? writers.claim({ kind: "build-pipeline", id: pipeline.id }, pipeline.environmentId, use)
        : null;
    this.workspaceWaits.delete(pipeline.id);
    try {
      await this.startClaimedStage(pipeline, sessionPhase, phase, override);
    } finally {
      // The stage's own save already noted the record, so the projection
      // shows the stage before the claim goes.
      claim?.release();
    }
  }

  /**
   * Takes the test coverage mode as a round's review starts. A retry of the
   * same review finds it recorded and keeps it; an explicit restart drops the
   * record first.
   */
  private async recordReviewTestCoverage(pipeline: BuildPipeline): Promise<void> {
    if (pipeline.reviewTestCoverage?.iteration === pipeline.iteration) return;
    let mode = pipeline.launchReviewTestCoverage;
    if (!mode) {
      const config = await this.ctx.storage.loadConfig();
      mode = resolveReviewTestCoverageMode(config.global, config.repositories[pipeline.projectId]);
    }
    pipeline.reviewTestCoverage = { iteration: pipeline.iteration, mode };
  }

  private async startClaimedStage(
    pipeline: BuildPipeline,
    sessionPhase: PipelineSessionPhase,
    phase: ResumableBuildPhase,
    override?: StageOverride,
  ): Promise<void> {
    // Whatever starts a step ends what a stopped one waited for. Otherwise the
    // wait would come due later and start this step a second time.
    dropPendingProviderRecovery(pipeline);
    await this.ctx.refreshWorkflowRollout();
    // A pipeline retains reports only for its newest review attempt. This is
    // both the retry boundary and the iteration boundary, and prevents up to a
    // full reviewer panel of duplicate structured reports accumulating on
    // every pass through the fix loop.
    if (sessionPhase === "review" && !override) {
      discardSessionReviewReports(pipeline);
      await this.recordReviewTestCoverage(pipeline);
    }
    // A multi-reviewer pipeline has no single review session to open, so the
    // review stage is delegated whole. An `override` is a hand-written prompt
    // for one session — a retry or a user message — and is never a fan-out.
    if (sessionPhase === "review" && !override && usesReviewFanout(pipeline)) {
      try {
        await this.reviewFanout().start(pipeline);
      } catch (error) {
        if (error instanceof ProviderUnavailableError) throw error;
        throw new PreSessionStageStartError(error, phase);
      }
      return;
    }
    const dispatch = await (async () => {
      if (sessionPhase === "pr" && !override && (await this.returnToTests(pipeline))) return;
      if (
        (sessionPhase === "pr" && pipeline.delivery?.policy !== "push-no-pr") ||
        sessionPhase === "resolve-conflicts"
      ) {
        await this.recovery.selectShipTarget(pipeline);
      }
      if (sessionPhase === "build") {
        await this.recovery.updateKanbanLifecycle(
          pipeline,
          buildPipelineKanbanUpdate("build-started"),
        );
      }
      // A review over an immutable package runs as a Multi Review reviewer
      // does: plan mode with the read-only mutation boundary.
      const readOnlyReview = readsReviewPackage(pipeline, sessionPhase);
      // Probed before the provider session exists so an unestablishable Git state
      // fails the stage without leaving a session behind or spending a turn on a
      // stage that could never be certified.
      const validationWorktree =
        (!override && buildPipelineSessionStage(sessionPhase).turn === "guarded") || readOnlyReview
          ? await this.validationBaseline(pipeline, readOnlyReview ? "review" : "verify")
          : undefined;
      if (
        validationWorktree &&
        sessionPhase === "verify" &&
        testsRunAfterFixes(pipeline) &&
        validationWorktree.head !== pipeline.changeTests?.headRef
      ) {
        // The results are for another commit. Test decides which still hold
        // here, runs the rest and comes back to Verify.
        await this.testStep.begin(pipeline);
        return;
      }
      const originalRework = pipeline.sessions.find(
        (session) =>
          session.phase === "rework" &&
          session.iteration === pipeline.iteration &&
          // A fix superseded by a rewind from a later round ran before those
          // rounds changed the code; its baseline is not this fix's.
          carriesReworkBaseline(pipeline, session),
      );
      // A retry/restart must compare with the code before the first attempt,
      // including when that attempt's probe was unavailable or already consumed.
      const reworkWorktreeFingerprint =
        !override && sessionPhase === "rework"
          ? originalRework
            ? originalRework.reworkWorktreeFingerprintAtStart
            : await this.worktreeFingerprint(pipeline)
          : undefined;
      // The commit "Rewind code to here" returns to. Best effort and probed
      // once: a step without it only loses that action.
      const headAtStart = validationWorktree?.head ?? (await this.headAtStageStart(pipeline));
      const { agent, model, effort, fastMode, modelSubstitution } = override?.settings
        ? await this.agents.settingsForSelection(pipeline, override.settings)
        : await this.agents.stepSettings(pipeline, sessionPhase);
      const provider = await this.agents.provider(pipeline, agent);
      // Before the session exists: a slow download must not leave one behind
      // unrecorded. The prompt is built after, so it names the images too.
      let linearFiles;
      const prepareLinearFiles = this.ctx.options.prepareLinearFiles;
      if (!override && sessionPhase === "build" && prepareLinearFiles) {
        const preparations = this.ctx.linearFilePreparations;
        const controller = preparations.get(pipeline.id) ?? new AbortController();
        if (this.ctx.stopped || controller.signal.aborted) return;
        preparations.set(pipeline.id, controller);
        try {
          linearFiles = await prepareLinearFiles(pipeline, controller.signal);
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally {
          if (!controller.signal.aborted) preparations.delete(pipeline.id);
        }
        if (controller.signal.aborted) return;
      }
      addTaskSnapshotImages(pipeline.taskSnapshot, linearFiles?.images ?? []);
      const label =
        override?.label ??
        (sessionPhase === "pr" && pipeline.delivery?.policy === "push-no-pr"
          ? BRANCH_PUSH_SESSION_LABEL
          : buildPipelineSessionLabel(pipeline, sessionPhase));
      // Stated rather than left to each provider's own default, so the sandbox a
      // stage runs under is one decision in one place and does not move when a
      // step pins a different harness.
      const mode =
        override?.mode ??
        executionModeOverrideForPhase(phase) ??
        (readOnlyReview ? "plan" : executionModeForSessionPhase(sessionPhase, agent));
      const sessionKey = `${pipeline.id}:${sessionPhase}:${pipeline.iteration}:${randomUUID()}`;
      const policy = await this.ctx.executionPolicy(pipeline);
      const interactionPolicy = stageInteractionPolicy(pipeline, readOnlyReview || mode === "plan");
      if (
        sessionPhase === "build" &&
        this.ctx.linearFilePreparations.get(pipeline.id)?.signal.aborted
      )
        return;
      // Codex binds model and effort at session creation, Claude and OpenCode at
      // prompt dispatch, so a per-step selection has to be supplied at both.
      const sessionId = await provider.createSession(sessionPhase, label, {
        model,
        effort,
        ...(typeof fastMode === "boolean" ? { fastMode } : {}),
        mode,
        ...(readOnlyReview ? { readOnly: true, reviewerSession: true } : {}),
        policy,
        interaction: {
          origin: "build-pipeline",
          interactionPolicy,
          ...(readOnlyReview ? { reviewerSession: true } : {}),
          phase: sessionPhase,
          workflowId: pipeline.id,
          provider: agent,
          fence: sessionKey,
        },
      });
      provider.registerSession?.(sessionId, {
        origin: "build-pipeline",
        interactionPolicy,
        ...(readOnlyReview ? { reviewerSession: true } : {}),
        phase: sessionPhase,
        workflowId: pipeline.id,
        provider: agent,
        fence: sessionKey,
      });
      const stagePrompt: StagePrompt = override
        ? { prompt: override.prompt, images: override.images, schema: override.schema }
        : await this.promptFor(pipeline, sessionPhase, agent, validationWorktree);
      const prompt = withUnattendedPolicy(
        linearFiles ? `${stagePrompt.prompt}\n\n${linearFiles.section}` : stagePrompt.prompt,
      );
      const { schema, images } = stagePrompt;
      const requestId = randomUUID();
      const dispatchResultKind = this.ctx.workflowResultKind(
        phase,
        schema === REVIEW_VALIDATION_PLAN_SCHEMA,
        pipeline,
      );
      const resultTransport =
        schema !== undefined
          ? dispatchResultKind && this.ctx.workflowToolEnabled(agent, dispatchResultKind)
            ? ("tool-v1" as const)
            : ("structured-output-v1" as const)
          : undefined;
      const promptStartedAt = new Date().toISOString();
      const session: PipelineSession = {
        phase: sessionPhase,
        agent,
        modelSelectionResolved: true,
        ...(model ? { model } : {}),
        ...(modelSubstitution ? { modelSubstitution } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
        ...(typeof fastMode === "boolean" ? { fastMode } : {}),
        origin: "build-pipeline",
        interactionPolicy,
        iteration: pipeline.iteration,
        sessionKey,
        ...(detachedLongCheckPolicyAllows(policy) && !readOnlyReview && mode !== "plan"
          ? { detachedLongChecksAllowed: true }
          : {}),
        sdkSessionId: sessionId,
        status: "running",
        startedAt: new Date().toISOString(),
        turnStartedAt: promptStartedAt,
        label,
        messageRevision: 0,
        validationPlan: schema === REVIEW_VALIDATION_PLAN_SCHEMA,
        structuredRequestId: schema !== undefined ? requestId : undefined,
        resultTransport,
        resultSubmission: resultTransport === "tool-v1" ? ("preparing" as const) : undefined,
        structuredResultStatus: schema !== undefined ? "pending" : undefined,
        ...(schema === REVIEW_VALIDATION_PLAN_SCHEMA ||
        schema === REVIEW_PREPARATION_RESULT_JSON_SCHEMA
          ? { producedReviewPackagePlan: true as const }
          : {}),
        // The marker Verify reads to choose the typed report over the text.
        ...(sessionPhase === "address-findings" && dispatchResultKind === "address-findings-result"
          ? { addressFindingsReportKind: PIPELINE_ADDRESS_FINDINGS_REPORT_KIND }
          : {}),
        // The pre-existing failure policy its prompt was built with.
        ...(sessionPhase === "address-findings" && stagePrompt.addressFindingsPreExistingFailures
          ? { addressFindingsPreExistingFailures: stagePrompt.addressFindingsPreExistingFailures }
          : {}),
        ...(sessionPhase === "review"
          ? { reviewTestCoverage: pipelineReviewTestCoverage(pipeline) }
          : {}),
        ...sessionWorkspaceBaselineFields(validationWorktree),
        ...(reworkWorktreeFingerprint
          ? { reworkWorktreeFingerprintAtStart: reworkWorktreeFingerprint }
          : {}),
        ...(headAtStart ? { headAtStart } : {}),
      };
      pipeline.sessions.push(session);
      pipeline.currentSessionIndex = pipeline.sessions.length - 1;
      pipeline.phase = phase;
      delete pipeline.error;
      delete pipeline.failureContext;
      // A plan waited on in an earlier session of this step is not this one's.
      delete pipeline.planWaiting;

      pipeline.pendingPromptAttempt = {
        dispatchVersion: 1,
        id: randomUUID(),
        sessionId,
        requestId,
        phase,
        prompt,
        useTaskImages: images.length > 0,
        structuredReview: schema !== undefined,
        resultTransport,
        validationPlan: schema === REVIEW_VALIDATION_PLAN_SCHEMA,
        startedAt: promptStartedAt,
      };
      pipeline.activePromptContext = {
        phase,
        kind: "prompt-dispatch",
        sessionId,
        prompt,
        useTaskImages: images.length > 0,
        requestId,
        structuredReview: schema !== undefined,
        resultTransport,
        validationPlan: schema === REVIEW_VALIDATION_PLAN_SCHEMA,
      };
      if (phase === "reviewing") {
        pipeline.structuredReviewRequestId = requestId;
        delete pipeline.structuredReview;
      }
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return {
        provider,
        sessionId,
        sessionKey,
        prompt,
        requestId,
        images,
        schema,
        model,
        effort,
        fastMode,
        mode,
        resultTransport,
        agent,
        readOnlyReview,
        policy,
      };
    })().catch((error: unknown) => {
      if (error instanceof ProviderUnavailableError) throw error;
      throw new PreSessionStageStartError(error, phase);
    });
    if (!dispatch) return;
    const {
      provider,
      sessionId,
      sessionKey,
      prompt,
      requestId,
      images,
      schema,
      model,
      effort,
      fastMode,
      mode,
      resultTransport,
      agent,
      readOnlyReview,
      policy,
    } = dispatch;
    const resultKind = this.ctx.workflowResultKind(
      phase,
      schema === REVIEW_VALIDATION_PLAN_SCHEMA,
      pipeline,
    );
    if (resultTransport === "tool-v1" && resultKind && this.ctx.options.workflowResults) {
      await this.ctx.options.workflowResults.prepare({
        resultKey: requestId,
        kind: resultKind,
        environmentId: pipeline.environmentId,
        projectId: pipeline.projectId,
        provider: agent,
        schema,
      });
    }
    const agentMcp =
      resultTransport === "tool-v1"
        ? await this.ctx.workflowAgentMcp(
            pipeline,
            requestId,
            agent,
            `build pipeline ${phase} step`,
          )
        : undefined;
    const stageSession = { sessionKey, sdkSessionId: sessionId };
    const artifactTurn = this.ctx.beginArtifactTurn(
      pipeline,
      stageSession,
      requestId,
      agent,
      agentMcp,
    );
    const workerTurn = agentMcp ? undefined : this.ctx.workerMailTurn(pipeline, sessionKey, agent);
    const turnAgentMcp = artifactTurn?.agentMcp ?? agentMcp ?? workerTurn?.agentMcp;
    await attachBeforeDispatch(
      provider,
      sessionId,
      turnAgentMcp
        ? {
            agentMcp: turnAgentMcp,
            readOnly: readOnlyReview,
            ...(resultKind ? { workflowResultTool: workflowResultToolName(resultKind) } : {}),
          }
        : undefined,
    );
    try {
      await this.promptDispatch.openDispatchWindow(pipeline, requestId);
    } catch (error) {
      this.ctx.settleArtifactTurn(pipeline, stageSession, requestId);
      throw error;
    }
    try {
      await provider.send(
        sessionId,
        resultTransport === "tool-v1" && resultKind
          ? `${prompt}\n\n${workflowResultInstruction(resultKind, requestId, {
              keyless: agentMcp?.sessionBound,
            })}`
          : prompt,
        {
          requestId,
          notesProjectId: pipeline.projectId,
          images,
          schema: resultTransport === "tool-v1" ? undefined : schema,
          model,
          effort,
          ...(typeof fastMode === "boolean" ? { fastMode } : {}),
          mode,
          preventPlanMode: true,
          ...(readOnlyReview ? readOnlyReviewSendOptions(agent, policy) : {}),
          ...(turnAgentMcp ? { agentMcp: turnAgentMcp } : {}),
          ...(artifactTurn?.artifactGrant ? { artifactGrant: artifactTurn.artifactGrant } : {}),
          ...(workerTurn?.workerMail ? { workerMail: workerTurn.workerMail } : {}),
          // The key names this attempt, so a bridge that gates tools itself
          // (Pi, Cursor, Grok) lets a read-only Review submit its own result.
          ...(agentMcp && resultKind
            ? {
                workflowResultTool: workflowResultToolName(resultKind),
                workflowResultKey: requestId,
              }
            : {}),
        },
      );
      delete pipeline.pendingPromptAttempt;
      await this.ctx.save(pipeline, pipeline.backendRevision);
    } catch (error) {
      if (!(error instanceof AmbiguousPromptDispatchError)) {
        this.ctx.settleArtifactTurn(pipeline, stageSession, requestId);
      }
      if (error instanceof AmbiguousPromptDispatchError) {
        // The bridge may have accepted the stable request before the response
        // was lost. Keep the durable attempt; the next tick settles it on the
        // provider's dispatch answer and re-sends this exact request id only
        // when the provider proves it never arrived.
        return;
      }
      await this.promptDispatch.closeDispatchWindow(pipeline, requestId);
      throw error;
    }
  }

  private async continueInterruptedStage(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<void> {
    const phase = resumablePhase(pipeline.phase);
    if (!phase) throw new Error("Interrupted stage is not resumable");
    const validationPlan = pipeline.activePromptContext?.validationPlan === true;
    const resultKind = session.structuredRequestId
      ? this.ctx.workflowResultKind(phase, validationPlan, pipeline)
      : undefined;
    await this.sendStageFollowUp(pipeline, provider, session, {
      phase,
      spend: "restartContinuationSent",
      validationPlan,
      prompt: workflowRestartContinuationPrompt({
        workLabel: session.label.toLowerCase(),
        resultLabel: resultKind ? workflowResultLabel(resultKind) : "completed work",
        ...(session.resultTransport === "tool-v1" && resultKind
          ? { toolName: workflowResultToolName(resultKind) }
          : {}),
      }),
    });
  }

  /**
   * Goes on with a stage its provider stopped, in its own session, once the
   * reason has passed. Resolves false when the stage's result turned out to be
   * submitted already: the caller accepts that one.
   */
  private async continueStoppedStage(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
    stop: PipelineProviderStop,
    observed: { working: boolean; unsettled: boolean },
  ): Promise<boolean> {
    if (!observed.working && observed.unsettled) return true;
    const kept =
      !observed.working && session.structuredRequestId
        ? await this.ctx.readWorkflowResult<unknown>(provider, session, session.structuredRequestId)
        : null;
    dropPendingProviderRecovery(pipeline);
    delete pipeline.error;
    if (observed.working) {
      // Somebody already went on in this session; its turn is the stage's now.
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return true;
    }
    const attempt = pipeline.pendingPromptAttempt?.sessionId === session.sdkSessionId;
    if (kept?.ok === true) {
      if (attempt) delete pipeline.pendingPromptAttempt;
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return false;
    }
    const phase = resumablePhase(pipeline.phase);
    if (attempt || !phase) {
      await this.dispatchPending(pipeline, provider);
      return true;
    }
    const validationPlan =
      session.validationPlan === true || pipeline.activePromptContext?.validationPlan === true;
    const resultKind = session.structuredRequestId
      ? this.ctx.workflowResultKind(phase, validationPlan, pipeline)
      : undefined;
    await this.sendStageFollowUp(pipeline, provider, session, {
      phase,
      validationPlan,
      prompt: workflowProviderStopContinuationPrompt({
        cause: stop.cause === "authentication" ? "account" : "service",
        workLabel: session.label.toLowerCase(),
        resultLabel: resultKind ? workflowResultLabel(resultKind) : "completed work",
        ...(session.resultTransport === "tool-v1" && resultKind
          ? { toolName: workflowResultToolName(resultKind) }
          : {}),
      }),
    });
    return true;
  }

  /** Sends the stage on to the account the machine moved to; `handleLimitStop` bounds the count. */
  private async continueUsageLimitedStage(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<void> {
    const phase = resumablePhase(pipeline.phase);
    if (!phase) {
      throw new Error(`The ${session.label.toLowerCase()} stopped on a usage limit`);
    }
    const validationPlan = pipeline.activePromptContext?.validationPlan === true;
    const resultKind = session.structuredRequestId
      ? this.ctx.workflowResultKind(phase, validationPlan, pipeline)
      : undefined;
    session.usageLimitResends = (session.usageLimitResends ?? 0) + 1;
    await this.sendStageFollowUp(pipeline, provider, session, {
      phase,
      validationPlan,
      prompt: workflowUsageLimitContinuationPrompt({
        workLabel: session.label.toLowerCase(),
        resultLabel: resultKind ? workflowResultLabel(resultKind) : "completed work",
        ...(session.resultTransport === "tool-v1" && resultKind
          ? { toolName: workflowResultToolName(resultKind) }
          : {}),
      }),
    });
  }

  /**
   * Queues the one result reminder for a tool-mode stage turn that went idle
   * with no accepted result, in place of failing it. Returns false when the
   * reminder does not apply or was already spent, so the caller fails as
   * before.
   *
   * The same once-only, persisted contract as the reviewers' and Multi
   * Review's steps: the stage's work is done and only delivery failed, so a
   * fresh stage would redo all of it. The turn's prompt context is gone by
   * now, so the result slot's own binding names what it was waiting for.
   */
  async remindMissingStageResult(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<boolean> {
    const phase = resumablePhase(pipeline.phase);
    const previousRequestId = session.structuredRequestId;
    if (
      !phase ||
      !previousRequestId ||
      session.resultTransport !== "tool-v1" ||
      session.resultReminderSent === true ||
      // Accepted-but-unread and budget-exhausted slots are not a delivery gap
      // another turn can close.
      session.resultSubmission === "received" ||
      session.resultSubmission === "needs-attention"
    ) {
      return false;
    }
    const resultKind = await this.ctx.boundWorkflowResultKind(pipeline, session);
    if (!resultKind) return false;
    const finalText = await provider
      .messages(session.sdkSessionId, { limit: LAST_ASSISTANT_TEXT_READ_LIMIT })
      .then(lastAssistantText, () => undefined);
    await this.sendStageFollowUp(pipeline, provider, session, {
      phase,
      spend: "resultReminderSent",
      validationPlan: resultKind === "validation-plan",
      prompt: workflowResultReminderPrompt({
        resultLabel: workflowResultLabel(resultKind),
        toolName: workflowResultToolName(resultKind),
        submission: session.resultSubmission,
        finalText,
        workLabel: `${session.label.toLowerCase()} work`,
        refusals: workflowResultRefusals(this.ctx.options.workflowResults, previousRequestId),
      }),
    });
    return true;
  }

  /**
   * Holds a stage whose turn ended while long checks it started this round
   * are still running, and hands their results back to it as a follow-up
   * turn once they have all settled. Resolves whether the stage was held or
   * sent that turn; the stage's own completion runs only when it was not.
   *
   * The follow-up runs under a new result key, so a result the stage
   * submitted before its checks finished is superseded: no criterion is
   * judged on a run that has not ended. Marking the checks delivered is saved
   * with the follow-up's attempt, so a restart neither drops nor repeats it.
   */
  private async holdForLongChecks(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<boolean> {
    const checks = undeliveredLongChecks(pipeline, session);
    if (!checks) return false;
    if (checks.some((check) => check.status === "running")) return true;
    const phase = resumablePhase(pipeline.phase);
    if (!phase) return false;
    const deliveredAt = new Date().toISOString();
    for (const check of checks) check.deliveredAt = deliveredAt;
    const resultKind = session.structuredRequestId
      ? await this.ctx.boundWorkflowResultKind(pipeline, session)
      : undefined;
    await this.sendStageFollowUp(pipeline, provider, session, {
      phase,
      validationPlan: resultKind === "validation-plan",
      keepBuildOutcome: true,
      prompt: longCheckResultsPrompt(checks),
    });
    return true;
  }

  /**
   * One automatic follow-up turn in the stage's own session, under a new
   * durable dispatch and result key. The spent flag is saved with the attempt,
   * so a restart before dispatch retries this follow-up instead of earning
   * another.
   */
  private async sendStageFollowUp(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
    followUp: {
      phase: NonNullable<ReturnType<typeof resumablePhase>>;
      spend?: "restartContinuationSent" | "resultReminderSent";
      validationPlan: boolean;
      prompt: string;
      /**
       * Keep the Build turn's reported outcome. A long check's results turn
       * continues the same work, so a "no work needed" or "blocked" report
       * stands unless that turn reports again.
       */
      keepBuildOutcome?: boolean;
    },
  ): Promise<void> {
    const { phase } = followUp;
    const previousRequestId = session.structuredRequestId;
    const requestId = randomUUID();
    const startedAt = new Date().toISOString();
    if (followUp.spend) session[followUp.spend] = true;
    if (!followUp.keepBuildOutcome) delete session.buildOutcome;
    session.turnStartedAt = startedAt;
    delete session.completedAt;
    delete session.usageFinalizationPolls;
    delete session.structuredWaitStartedAt;
    if (previousRequestId) {
      session.structuredRequestId = requestId;
      session.structuredResultStatus = "pending";
      if (session.resultTransport === "tool-v1") session.resultSubmission = "preparing";
      if (phase === "reviewing") pipeline.structuredReviewRequestId = requestId;
    }
    pipeline.pendingPromptAttempt = {
      dispatchVersion: 1,
      id: randomUUID(),
      sessionId: session.sdkSessionId,
      requestId,
      phase,
      prompt: withUnattendedPolicy(followUp.prompt),
      useTaskImages: false,
      structuredReview: previousRequestId !== undefined,
      validationPlan: followUp.validationPlan,
      resultTransport: session.resultTransport,
      startedAt,
    };
    pipeline.activePromptContext = {
      ...pipeline.pendingPromptAttempt,
      kind: "prompt-dispatch",
    };
    delete pipeline.stallWarning;
    await this.ctx.save(pipeline, pipeline.backendRevision);
    if (session.resultTransport === "tool-v1" && previousRequestId) {
      await this.ctx.options.workflowResults?.close(previousRequestId, "superseded", requestId);
    }
    await this.dispatchPending(pipeline, provider);
  }

  dispatchPending(pipeline: BuildPipeline, provider: BuildPipelineProvider): Promise<void> {
    const session = pipeline.sessions.find(
      (s) => s.sdkSessionId === pipeline.pendingPromptAttempt?.sessionId,
    );
    if (session && pipeline.pendingPromptAttempt?.backgroundMessage) {
      return dispatchUserMessageDuringBackgroundWork(this.ctx, pipeline, session, () =>
        this.promptDispatch.dispatchPending(pipeline, provider),
      );
    }
    return this.promptDispatch.dispatchPending(pipeline, provider);
  }

  /** See {@link BuildPipelineStagePrompts.promptFor}. */
  promptFor(
    pipeline: BuildPipeline,
    phase: PipelineSessionPhase,
    agent: BuildPipelineAgent,
    worktree?: ReviewWorktreeSnapshot,
  ): Promise<StagePrompt> {
    return this.stagePrompts.promptFor(pipeline, phase, agent, worktree);
  }

  async finishReview(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<void> {
    const requestId = pipeline.structuredReviewRequestId;
    if (!requestId) throw new Error("Review result key is missing");
    const result = await this.ctx.readWorkflowResult<unknown>(provider, session, requestId);
    if (!result) {
      await this.recovery.awaitStructuredResult(pipeline, provider, session, "review");
      return;
    }
    // A worktree that moved under the reviewer marks the review stale and stops
    // nothing: the report stands.
    if (await this.readOnly.sessionChanged(pipeline, session)) {
      session.reviewWorktreeChanged = true;
    }
    delete session.structuredWaitStartedAt;
    if (!result.ok) throw new Error(result.error.message);
    const parsed = safeParseStructuredReviewReport(result.value, {
      allowLegacyTestResults: true,
    });
    if (!parsed.success) {
      await this.recovery.repairStructuredReport(pipeline, provider, session, parsed.error);
      return;
    }
    const blocked = structuredReviewBlockedFailure(parsed.data);
    if (blocked !== null) {
      // The reviewer could not review: a failed review stage, not a clean
      // report that would send the build straight to Verify. The result is
      // consumed so a retry of the stage asks for a new one, but only after
      // the failure (with its outbox marker) is durable: consuming first
      // would let a restart find a reviewing stage whose only result is gone.
      await this.interactions.fail(pipeline.id, new Error(blocked), {
        consumeResult: { sessionId: session.sdkSessionId, resultKey: requestId },
      });
      return;
    }
    const report = stripStructuredReviewProvenance(parsed.data);
    session.structuredResultStatus = "accepted";
    session.reviewReport = report;
    session.reviewIssueCounts = pipelineReviewIssueCounts(report);
    pipeline.structuredReview = report;
    retainRoundReviewReport(pipeline, session, report);
    recordReviewIssuesInKeyInformation(pipeline, session, report);
    this.ctx.stageWorkflowResultConsumption(pipeline, session, requestId);
    const next = stageAfterReview(report, {
      addressRecordedValidation: await this.addressesRecordedValidation(pipeline),
    });
    await this.startAfterReview(pipeline, next);
    await this.ctx.consumeWorkflowResult(pipeline, session, requestId);
  }

  /** Opens what a review leads to: Fix, or the Test step or Verify after a clean one. */
  private async startAfterReview(
    pipeline: BuildPipeline,
    next: ReturnType<typeof stageAfterReview>,
  ): Promise<void> {
    if (next.sessionPhase === "verify" && testsRunAfterFixes(pipeline)) {
      await this.testStep.begin(pipeline);
      return;
    }
    await this.startStage(pipeline, next.sessionPhase, next.phase);
  }
}

/** Prompt wording for a result kind, e.g. "review-report" → "review report". */
function workflowResultLabel(kind: WorkflowResultKind): string {
  return kind.replaceAll("-", " ");
}
