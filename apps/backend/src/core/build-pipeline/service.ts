import { resetWorkflowProviders } from "../provider-retirement.js";
import type { ReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { assertDetachedLongCheckPolicy } from "../native-agent/index.js";
/**
 * Backend-owned build pipeline service.
 *
 * A facade over collaborators that share one `BuildPipelineContext`
 * (`context.ts`: storage, command invoker, options, the
 * in-memory locks, provider caches and timers, and the control-record save):
 *
 * - `service-agents.ts`: provider resolution per environment
 *   and harness, bridge connections, step settings, and stopping a
 *   multi-model review's provider turns.
 * - `service-recovery.ts`: stage completion (structured
 *   results, verification, pull requests), terminal reconciliation, and the
 *   interaction-resolution journal.
 * - `service-interactions.ts`: unattended interaction
 *   enforcement, stage failure, and reconnect attempts.
 * - `service-supervisor.ts`: the tick, the per-pipeline lock and
 *   the stage state machine.
 * - `service-lifecycle.ts`: init/shutdown, admission, and the
 *   user controls.
 * - `service-user-messages.ts`: the user's message queue and
 *   steering the running turn.
 *
 * Each part takes the context and the parts it calls; none extends another
 * (`tests/unit/inheritance-chains.test.ts`). The one call that runs back up
 * the graph, recovery opening the next stage, goes through the
 * `BuildPipelineStageDispatch` port wired here.
 */
import type { ProvisionalFindingSink } from "../review/index.js";
import type { CompletedBuildAttempt } from "./completed-build.js";
import type { DeliveryPolicy } from "@orkestrator/protocol/ticket-sections";
import type { ReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import type { PipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import type {
  BuildPipelineCodeRewindPreview,
  BuildPipeline,
  BuildPipelineAgent,
  PipelineQueuedSteerDelivery,
  StartBuildPipelineInput,
} from "@orkestrator/protocol/build-pipeline";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import type { BuildPipelineRestartSelection } from "@orkestrator/protocol/build-pipeline-restart-selection";
import {
  BuildPipelineContext,
  type PipelineWorkerMailbox,
  type BuildPipelineServiceOptions,
} from "./context.js";
import type { BuildPipelineProvider } from "./provider.js";
import { BuildPipelineAgents } from "./service-agents.js";
import type { CommandInvoker } from "./service-helpers.js";
import { BuildPipelineInteractions } from "./service-interactions.js";
import { BuildPipelineLifecycle } from "./service-lifecycle.js";
import type { CoordinatorRestartedStep } from "./restart-targets.js";
import { BuildPipelineUserMessages } from "./service-user-messages.js";
import { BuildPipelineRecovery } from "./service-recovery.js";
import { BuildPipelineSupervisor } from "./service-supervisor.js";
import { BuildPipelineWorkerMail } from "./worker-mail.js";
import { BuildPipelineWorkerPlans } from "./worker-plans.js";
import {
  applyLongCheckRun,
  createBuildPipelineLongCheckHost,
  type BuildPipelineLongCheckHost,
} from "./long-checks.js";
import {
  createBuildPipelineKeyInformationHost,
  type BuildPipelineKeyInformationHost,
} from "./key-information.js";
import type { StorageService } from "../storage/index.js";
import { guardReactivation } from "../ticket-fences.js";
import {
  type KeyedWorkflowOwner,
  type WorkflowReconcileReport,
  type WorkflowSupervisorStatus,
  WorkflowTranscriptArtifacts,
  type WorkflowWakeReason,
} from "../workflows/index.js";

export type { BuildPipelineServiceOptions } from "./context.js";

export class BuildPipelineService implements KeyedWorkflowOwner {
  private readonly context: BuildPipelineContext;
  private readonly agents: BuildPipelineAgents;
  private readonly recovery: BuildPipelineRecovery;
  private readonly interactions: BuildPipelineInteractions;
  private readonly stageSupervisor: BuildPipelineSupervisor;
  private readonly lifecycle: BuildPipelineLifecycle;
  private readonly userMessages: BuildPipelineUserMessages;
  private readonly transcriptArtifacts: WorkflowTranscriptArtifacts;
  /** Each worker's mail state, steer and restart reconciliation, for the mail drain. */
  readonly workerMail: BuildPipelineWorkerMail;
  /** The plan a step waits on, for the coordinator that started the pipeline. */
  readonly workerPlans: BuildPipelineWorkerPlans;

  constructor(
    storage: StorageService,
    invoke: CommandInvoker,
    options: BuildPipelineServiceOptions = {},
  ) {
    this.context = new BuildPipelineContext(storage, invoke, options);
    this.transcriptArtifacts = new WorkflowTranscriptArtifacts(options.artifactLedger);
    this.agents = new BuildPipelineAgents(this.context);
    // Completing a stage opens the next one, so recovery calls back into the
    // supervisor that calls it. Bound late: the supervisor is built below.
    this.recovery = new BuildPipelineRecovery(this.context, {
      startStage: (...args) => this.stageSupervisor.startStage(...args),
      dispatchPending: (...args) => this.stageSupervisor.dispatchPending(...args),
      assertValidationWorktreeUnchanged: (...args) =>
        this.stageSupervisor.assertValidationWorktreeUnchanged(...args),
      remindMissingStageResult: (...args) => this.stageSupervisor.remindMissingStageResult(...args),
      probeWorktreeOnce: (...args) => this.stageSupervisor.probeWorktreeOnce(...args),
      returnToTests: (...args) => this.stageSupervisor.returnToTests(...args),
    });
    this.interactions = new BuildPipelineInteractions(this.context, this.agents, this.recovery);
    this.stageSupervisor = new BuildPipelineSupervisor(
      this.context,
      this.agents,
      this.recovery,
      this.interactions,
    );
    this.lifecycle = new BuildPipelineLifecycle(
      this.context,
      this.agents,
      this.recovery,
      this.stageSupervisor,
    );
    this.userMessages = new BuildPipelineUserMessages(
      this.context,
      this.agents,
      this.stageSupervisor,
    );
    // Review, consolidation and Verify are certified against the worktree they
    // started from. Asking at submission lets the turn undo a stray change
    // within its own turn; the supervisor decides again when it consumes the
    // result (`read-only-guard.ts`).
    if (options.workflowResults) this.stageSupervisor.readOnly.register(options.workflowResults);
    this.workerMail = new BuildPipelineWorkerMail(this.context, this.agents);
    this.workerPlans = new BuildPipelineWorkerPlans(this.context, this.agents);
  }

  /**
   * Agent mail's side of a worker's turn boundary. Bound after construction
   * because agent mail is built after the pipelines.
   */
  setWorkerMailbox(mailbox: PipelineWorkerMailbox | null): void {
    this.context.workerMailbox = mailbox;
  }

  // -------------------------------------------------------------------------
  // Scheduling

  init(): Promise<void> {
    return this.lifecycle.init();
  }

  /** See {@link BuildPipelineRecovery.noteTicketDeliveryChange}. */
  noteTicketDeliveryChange(
    taskId: string,
    projectId: string,
    policy: DeliveryPolicy | undefined,
  ): Promise<void> {
    return this.recovery.noteTicketDeliveryChange(taskId, projectId, policy);
  }

  resetProviders(environmentId: string): void {
    resetWorkflowProviders(environmentId, this.context.providers, this.context.providerCreations);
  }

  shutdown(): Promise<void> {
    return this.lifecycle.shutdown();
  }

  wakeEnvironment(environmentId: string, reason: WorkflowWakeReason): void {
    this.lifecycle.wakeEnvironment(environmentId, reason);
  }

  schedulingStatus(): WorkflowSupervisorStatus | null {
    return this.lifecycle.schedulingStatus();
  }

  reconcileScheduling(): Promise<WorkflowReconcileReport | null> {
    return this.lifecycle.reconcileScheduling();
  }

  /** Immediate supervisor pass, also useful for deterministic backend tests. */
  advanceNow(pipelineId: string): Promise<void> {
    return this.lifecycle.advanceNow(pipelineId);
  }

  // -------------------------------------------------------------------------
  // Admission and user controls

  start(
    input: StartBuildPipelineInput,
    coordinatorLaunchId?: string,
    ticketOperationId?: string,
    reservedId?: string,
    /** The mode of the project another machine started this build for; else the settings decide. */
    launchReviewTestCoverage?: ReviewTestCoverageMode,
    /** That project's test order; else this machine's project setting decides. */
    launchTestOrder?: PipelineTestOrder,
    /** Answer once the pipeline is saved, before its environment is created. */
    answerWhenRecorded?: boolean,
  ): Promise<BuildPipeline> {
    return this.lifecycle.start(
      input,
      coordinatorLaunchId,
      undefined,
      ticketOperationId,
      reservedId,
      launchReviewTestCoverage,
      launchTestOrder,
      answerWhenRecorded,
    );
  }

  /** Backend-only promotion entry point; ordinary launches always run Build. */
  startFromCompletedBuild(
    input: StartBuildPipelineInput,
    attempt: CompletedBuildAttempt,
  ): Promise<BuildPipeline> {
    return this.lifecycle.start(input, undefined, attempt);
  }

  /** A newer admission of the same ticket attempt fences a failed copy. */
  private reactivate<T>(pipelineId: string, run: () => Promise<T>): Promise<T> {
    return guardReactivation(this.context.storage, pipelineId, run);
  }

  pause(pipelineId: string): Promise<BuildPipeline> {
    return this.lifecycle.pause(pipelineId);
  }

  resume(pipelineId: string): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () => this.lifecycle.resume(pipelineId));
  }

  sendMessage(pipelineId: string, text: string): Promise<BuildPipeline> {
    return this.userMessages.sendMessage(pipelineId, text);
  }

  steerMessage(
    pipelineId: string,
    text: string,
  ): Promise<{ pipeline: BuildPipeline; delivery: "steered" | "queued" }> {
    return this.userMessages.steerMessage(pipelineId, text);
  }

  steerQueuedMessage(
    pipelineId: string,
    messageId: string,
  ): Promise<{
    pipeline: BuildPipeline;
    delivery: PipelineQueuedSteerDelivery;
    notice?: string;
  }> {
    return this.userMessages.steerQueuedMessage(pipelineId, messageId);
  }

  removeQueuedMessage(
    pipelineId: string,
    messageId: string,
  ): Promise<{ pipeline: BuildPipeline; removed: boolean }> {
    return this.userMessages.removeQueuedMessage(pipelineId, messageId);
  }

  retryReview(pipelineId: string): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () => this.lifecycle.retryReview(pipelineId));
  }

  restartStep(
    pipelineId: string,
    stageId: string,
    selection?: BuildPipelineRestartSelection,
  ): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () =>
      this.lifecycle.restartStep(pipelineId, stageId, selection),
    );
  }

  previewCodeRewind(pipelineId: string, stageId: string): Promise<BuildPipelineCodeRewindPreview> {
    return this.lifecycle.previewCodeRewind(pipelineId, stageId);
  }

  rewindCode(pipelineId: string, stageId: string, expectedHead: string): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () =>
      this.lifecycle.rewindCode(pipelineId, stageId, expectedHead),
    );
  }

  skipStep(pipelineId: string, stageId: string): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () => this.lifecycle.skipStep(pipelineId, stageId));
  }

  restartCurrentStep(pipelineId: string): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () => this.lifecycle.restartCurrentStep(pipelineId));
  }

  /** The coordinator's restart: a named step, or the failed or current one. */
  restartForCoordinator(
    pipelineId: string,
    stageId: string | undefined,
    selection?: BuildPipelineRestartSelection,
    requestId?: string,
    /** Answer once the restart is saved, before the step starts. */
    answerWhenRecorded?: boolean,
  ): Promise<{
    pipeline: BuildPipeline;
    step: CoordinatorRestartedStep;
    alreadyRestarted: boolean;
  }> {
    return this.reactivate(pipelineId, () =>
      this.lifecycle.restartForCoordinator(
        pipelineId,
        stageId,
        selection,
        requestId,
        answerWhenRecorded,
      ),
    );
  }

  retryStage(pipelineId: string): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () => this.lifecycle.retryStage(pipelineId));
  }

  retryReviewer(pipelineId: string, reviewerId: string): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () => this.lifecycle.retryReviewer(pipelineId, reviewerId));
  }

  /** Where live reviewers' `report_finding` calls reach this pipeline's panels. */
  provisionalFindingSink(): ProvisionalFindingSink {
    return this.context.provisionalFindings;
  }

  restartReviewer(pipelineId: string, reviewerId: string): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () =>
      this.lifecycle.restartReviewer(pipelineId, reviewerId),
    );
  }

  stopReviewer(pipelineId: string, reviewerId: string): Promise<BuildPipeline> {
    return this.lifecycle.stopReviewer(pipelineId, reviewerId);
  }

  retryInteractionFailure(pipelineId: string): Promise<BuildPipeline> {
    return this.reactivate(pipelineId, () => this.lifecycle.retryInteractionFailure(pipelineId));
  }

  cancel(pipelineId: string): Promise<BuildPipeline> {
    return this.lifecycle.cancel(pipelineId);
  }

  remove(pipelineId: string): Promise<void> {
    return this.lifecycle.remove(pipelineId);
  }

  retryCompletionComment(pipelineId: string): Promise<BuildPipeline> {
    return this.lifecycle.retryCompletionComment(pipelineId);
  }

  /** A queued Linear or GitHub completion comment was posted. */
  noteCompletionCommentPosted(
    comment: Parameters<BuildPipelineRecovery["noteCompletionCommentPosted"]>[0],
  ): Promise<void> {
    return this.recovery.noteCompletionCommentPosted(comment);
  }

  // -------------------------------------------------------------------------
  // Key information

  /**
   * Where the stage agents' key information tools read and write: the
   * pipeline that owns the caller's environment, updated under its lock.
   */
  keyInformationHost(): BuildPipelineKeyInformationHost {
    return createBuildPipelineKeyInformationHost({
      listPipelines: (scope) =>
        this.context.storage.listBuildPipelinesForEnvironment(scope.projectId, scope.environmentId),
      mutate: (pipelineId, mutation) => this.context.mutate(pipelineId, mutation),
    });
  }

  /**
   * Where the stage agents' long check tools start and read checks: the
   * pipeline that owns the caller's environment, recorded under its lock
   * before the environment's validation worker is asked to run them.
   */
  longCheckHost(): BuildPipelineLongCheckHost {
    return createBuildPipelineLongCheckHost({
      assertExecutionAllowed: async (environmentId) => {
        const environment = await this.context.storage.getEnvironment(environmentId);
        if (!environment) throw new Error("Pipeline environment no longer exists");
        assertDetachedLongCheckPolicy(environment);
      },
      listPipelines: (scope) =>
        this.context.storage.listBuildPipelinesForEnvironment(scope.projectId, scope.environmentId),
      mutate: (pipelineId, mutation) => this.context.mutate(pipelineId, mutation),
      invoke: (command, args) => this.context.invoke(command, args),
    });
  }

  /** Store an environment stop's confirmed outcomes before its worker goes offline. */
  async recordStoppedLongChecks(
    pipelineId: string,
    environmentId: string,
    runs: readonly ReviewValidationRun[],
  ): Promise<void> {
    await this.context.mutate(pipelineId, (pipeline) => {
      if (pipeline.environmentId !== environmentId) return;
      for (const run of runs) {
        const check = pipeline.longChecks?.find((candidate) => candidate.id === run.id);
        if (check) applyLongCheckRun(check, run);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Transcript reads

  /**
   * A stage transcript's rows with each publication of that stage session's
   * conversation placed beside the call that published it
   * (`workflows/transcript-artifacts.ts`). The session key is the conversation.
   */
  placeStageArtifacts(environmentId: string, sessionKey: string, rows: unknown[]): unknown[] {
    return this.transcriptArtifacts.place(environmentId, sessionKey, rows);
  }

  // -------------------------------------------------------------------------
  // Internals that backend tests reach through casts or a test subclass. They
  // forward to the collaborator that owns them, so a test observes and drives
  // exactly the state and code paths production uses.

  protected get options(): BuildPipelineServiceOptions {
    return this.context.options;
  }

  protected get providers(): Map<string, BuildPipelineProvider> {
    return this.context.providers;
  }

  protected get lastProviderAgent(): Map<string, BuildPipelineAgent> {
    return this.context.lastProviderAgent;
  }

  protected provider(
    pipeline: BuildPipeline,
    agent: BuildPipelineAgent = pipeline.agentType,
  ): Promise<BuildPipelineProvider> {
    return this.agents.provider(pipeline, agent);
  }

  protected requestTick(): Promise<void> {
    return this.stageSupervisor.requestTick();
  }

  protected executionPolicy(
    pipeline: BuildPipeline,
    origin: "build-pipeline" | "automated-review" = "build-pipeline",
  ): Promise<NativeAgentExecutionPolicy> {
    return this.context.executionPolicy(pipeline, origin);
  }

  protected restartMissingStage(pipeline: BuildPipeline): Promise<void> {
    return this.stageSupervisor.restartMissingStage(pipeline);
  }
}
