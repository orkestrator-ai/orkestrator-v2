import { settlePipelineSessionActivity } from "./session-activity.js";
/**
 * Build pipeline stage completion and recovery: structured-result waits and
 * repair, verification and pull-request outcomes, terminal reconciliation with
 * the Kanban task or issue, and the durable interaction-resolution journal.
 */
import {
  pipelineBuildStop,
  pipelineBuildStopSummary,
} from "@orkestrator/protocol/build-pipeline-build-outcome";
import { defaultPrTargetBranch } from "@orkestrator/protocol/git-workflow-prompts";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { randomUUID } from "node:crypto";
import {
  type BuildPipeline,
  type PipelineSession,
  type PendingPipelineInteractionResolution,
  type PipelineInteractionTranscriptEntry,
  isVerificationVerdict,
  boundedPipelineSessionError,
  pipelineDeliverySummary,
  pipelineDeliveryTooLateNote,
  pipelineReachedPullRequestStage,
  pendingPrPublication,
  latestPrSession,
  MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH,
  taskSnapshotCriteria,
  verificationCriterionResults,
  type PipelineCriterionResult,
  type TaskSnapshotCriterion,
  type VerificationVerdict,
  pipelineRoundsUsed,
  testsRunAfterFixes,
} from "@orkestrator/protocol/build-pipeline";
import {
  blockingFailureReason,
  recordTestGaps,
  recordWaitingTestsAsGaps,
  unsettledReason,
} from "../test-selection/index.js";
import type { ReviewContractValidationError } from "@orkestrator/protocol/structured-review";
import { workflowResultToolName } from "@orkestrator/protocol/workflow-results";
import { boundPipelineAddressFindingsResult } from "@orkestrator/protocol/build-pipeline-address-findings-report";
import {
  unmetCriteriaFeedback,
  verifySessionJudgedCode,
} from "@orkestrator/protocol/build-pipeline-criteria";
import {
  effectiveDeliveryPolicy,
  type DeliveryPolicy,
} from "@orkestrator/protocol/ticket-sections";
import { parseAddressFindingsResult, type ReviewAddressFindingsResult } from "../review/index.js";
import { type BuildPipelineProvider, ProviderUnavailableError } from "./provider.js";
import { buildPipelineKanbanUpdate } from "./kanban-lifecycle.js";
import { acceptedFixReport } from "./address-findings-report.js";
import { archiveValidationRun } from "./validation-history.js";
import { validationStallReason } from "./validation-stall.js";
import {
  errorMessage,
  resumablePhase,
  withUnattendedPolicy,
  elapsedSince,
  MAX_STRUCTURED_REPORT_REPAIR_ATTEMPTS,
  DEFAULT_INTERACTION_PROCESSING_LEASE_MS,
  appendInteractionSummary,
  PULL_REQUEST_DETECTION_STATES,
  pullRequestBaseMismatch,
  pullRequestNeedsConflictResolution,
  verificationPassed,
  type PullRequestDetection,
} from "./service-helpers.js";
import { applyLongCheckEvidence, longCheckOverrideReason } from "./long-checks.js";
import {
  UNATTENDED_AGENT_INTERACTION_POLICY,
  AGENT_INTERACTION_JOURNAL_VERSION,
  AGENT_INTERACTION_LIMITS,
  agentInteractionPolicyAction,
  type AgentInteractionOutcome,
  type AgentInteractionRequest,
  type AgentInteractionResolutionJournalEntry,
} from "@orkestrator/protocol/agent-interactions";
import { pipelineAccountWait } from "@orkestrator/protocol/pipeline-provider-recovery";
import { needsBuildTerminalReconciliation } from "./scheduling.js";
import { laterBuildTookOver } from "./provider-recovery.js";
import { recordVerdictInKeyInformation } from "./key-information.js";
import {
  MAX_STRUCTURED_REPORT_REPAIR_PROMPT_BYTES,
  structuredReportRepairPrompt,
} from "./prompts.js";
import type { BuildPipelineContext } from "./context.js";
import {
  MAX_PR_CONFLICT_HANDOFFS,
  prConflictHandoffs,
  publicationWaitExpired,
  recordPublication,
  trackedChangesDigest,
} from "./pr-publication.js";
import type { BuildPipelineSupervisor } from "./service-supervisor.js";
import {
  LAST_ASSISTANT_TEXT_READ_LIMIT,
  lastAssistantText,
  missingWorkflowResultMessage,
  workflowResultRefusals,
} from "../workflows/index.js";

const log = createLogger("build-pipeline");

/**
 * The stage-supervisor operations recovery calls back into: completing a stage
 * opens the next one. The facade binds it late, because the supervisor in turn
 * calls recovery for every stage it completes.
 */
export type BuildPipelineStageDispatch = Pick<
  BuildPipelineSupervisor,
  | "startStage"
  | "dispatchPending"
  | "assertValidationWorktreeUnchanged"
  | "remindMissingStageResult"
  | "probeWorktreeOnce"
  | "returnToTests"
>;

/**
 * The Kanban ticket a pipeline follows. A pipeline with no source at all was
 * started on a ticket id by a caller that predates sources.
 */
function pipelineTicketId(pipeline: Pick<BuildPipeline, "source" | "taskId">): string | undefined {
  if (pipeline.source?.type === "kanban") return pipeline.source.taskId;
  return pipeline.source ? undefined : pipeline.taskId;
}

export class BuildPipelineRecovery {
  constructor(
    private readonly ctx: BuildPipelineContext,
    private readonly stageSupervisor: BuildPipelineStageDispatch,
  ) {}

  /**
   * Asks the review session to re-emit a report the contract rejected.
   *
   * The failures this covers are the ones the provider's JSON schema cannot
   * catch — totals that disagree with the arrays they count, duplicate ids,
   * out-of-range confidences — so the reviewer has no way to know it produced an
   * unusable report unless it is told. It is told here, in the session that
   * still holds the whole review, rather than by restarting a stage that already
   * spent its turn reaching the right conclusions.
   *
   * The corrected report is a new turn under a new structured request id, so it
   * goes out through the same durable attempt every other prompt uses: a
   * dispatch whose response is lost is retried under that id rather than
   * delivered twice. The repair keeps the same immutable review package.
   */
  async repairStructuredReport(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
    error: ReviewContractValidationError,
  ): Promise<void> {
    const previousRequestId = session.structuredRequestId;
    const previousTransport = session.resultTransport;
    const attempt = (session.structuredReportRepairAttempts ?? 0) + 1;
    if (attempt > MAX_STRUCTURED_REPORT_REPAIR_ATTEMPTS) {
      throw new Error(
        `${error.message} The review could not produce a valid report in ${MAX_STRUCTURED_REPORT_REPAIR_ATTEMPTS} repair attempts.`,
      );
    }
    const requestId = randomUUID();
    const startedAt = new Date().toISOString();
    session.structuredReportRepairAttempts = attempt;
    session.structuredRequestId = requestId;
    session.structuredResultStatus = "pending";
    if (session.resultTransport === "tool-v1") session.resultSubmission = "preparing";
    session.turnStartedAt = startedAt;
    const prompt = withUnattendedPolicy(
      structuredReportRepairPrompt(error.issues, attempt, MAX_STRUCTURED_REPORT_REPAIR_ATTEMPTS),
    );
    if (Buffer.byteLength(prompt, "utf8") > MAX_STRUCTURED_REPORT_REPAIR_PROMPT_BYTES) {
      throw new Error("Structured report repair prompt exceeds its byte limit");
    }
    // The rejected report belongs to the previous request id; pointing both the
    // session and the pipeline at the new one is what makes the next tick read
    // the corrected result instead of re-reading the one already refused.
    pipeline.structuredReviewRequestId = requestId;
    pipeline.pendingPromptAttempt = {
      dispatchVersion: 1,
      id: randomUUID(),
      sessionId: session.sdkSessionId,
      requestId,
      phase: "reviewing",
      prompt,
      useTaskImages: false,
      structuredReview: true,
      resultTransport: session.resultTransport,
      startedAt,
    };
    delete pipeline.stallWarning;
    await this.ctx.save(pipeline, pipeline.backendRevision);
    if (previousTransport === "tool-v1" && previousRequestId) {
      await this.ctx.options.workflowResults?.close(previousRequestId, "superseded", requestId);
    }
    await this.stageSupervisor.dispatchPending(pipeline, provider);
  }

  /**
   * Completes an Address turn and opens Verify.
   *
   * A session opened with an `address-findings-result` slot (`addressFindingsReportKind`) must
   * return that result first: a missing one gets the stage's one reminder and
   * then fails the stage, exactly as for Review and Verify. The accepted
   * result is kept, bounded, on the session, where Verify and the inspector
   * read it. An incomplete result (`complete: false`) still goes to Verify,
   * which judges the round. A session without the marker (one started before
   * the typed handoff) has no result to read, so it fails the stage; a retry
   * runs Address Findings again with a result slot.
   */
  async finishAddressFindings(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<void> {
    if (session.addressFindingsReportKind === undefined) {
      throw new Error(
        "This Address Findings session was started before typed fix results and has no result to read; retry the stage to run it again.",
      );
    }
    const requestId = session.structuredRequestId;
    if (!requestId) throw new Error("Address result key is missing");
    const result = await this.ctx.readWorkflowResult<unknown>(provider, session, requestId);
    if (!result) {
      await this.awaitStructuredResult(pipeline, provider, session, "Address Findings stage");
      return;
    }
    delete session.structuredWaitStartedAt;
    if (!result.ok) throw new Error(result.error.message);
    let addressFindingsResult: ReviewAddressFindingsResult;
    try {
      addressFindingsResult = parseAddressFindingsResult(result.value);
    } catch (error) {
      throw new Error(
        `The Address Findings stage returned a malformed result: ${errorMessage(error)}`,
      );
    }
    session.structuredResultStatus = "accepted";
    session.addressFindingsResult = boundPipelineAddressFindingsResult(
      acceptedFixReport(session, addressFindingsResult),
    );
    this.ctx.stageWorkflowResultConsumption(pipeline, session, requestId);
    await this.stageSupervisor.startStage(pipeline, "verify", "verifying");
    await this.ctx.consumeWorkflowResult(pipeline, session, requestId);
  }

  async finishVerification(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<void> {
    // advance() clears pendingPromptAttempt and activePromptContext before it
    // reaches this branch, so the session's own key is the only durable copy.
    // A snapshot written before that field existed has none; its transcript
    // metadata carried the last structured request, and moving the transcript
    // out of the control record persists that answer explicitly. Only a record
    // not yet migrated still answers from its inline array.
    const resolvedRequestId =
      session.structuredRequestId ??
      session.legacyStructuredRequestId ??
      (await this.ctx.transcriptCheckpoints.recoverStructuredRequestId(pipeline.id, session));
    if (!resolvedRequestId) throw new Error("Verification result key is missing");
    const result = await this.ctx.readWorkflowResult<VerificationVerdict>(
      provider,
      session,
      resolvedRequestId,
    );
    if (!result) {
      try {
        await this.awaitStructuredResult(pipeline, provider, session, "verification");
      } catch (error) {
        // A verdict the worktree check kept refusing never arrives. Name the
        // repairable change that blocked it. An unavailable comparison must
        // preserve the original missing-result, save or reminder failure.
        await this.stageSupervisor.assertValidationWorktreeUnchanged(pipeline, session, {
          repairableOnly: true,
        });
        throw error;
      }
      return;
    }
    await this.stageSupervisor.assertValidationWorktreeUnchanged(pipeline, session);
    delete session.structuredWaitStartedAt;
    if (!result.ok) throw new Error(result.error.message);
    if (!isVerificationVerdict(result.value)) {
      throw new Error(
        "Verification returned malformed structured output: expected exactly a boolean complete field, a string rationale field and an acceptanceCriteria array",
      );
    }
    const { rationale } = result.value;
    const criteria = taskSnapshotCriteria(pipeline.taskSnapshot);
    const criterionResults = verificationCriterionResults(criteria, result.value);
    const blockedByLongChecks = applyLongCheckEvidence(pipeline, session, criterionResults);
    const agentPassed = verificationPassed(result.value);
    // A listed test without a result, or a failure the change caused, is not
    // the verifier's to excuse.
    const testsReason =
      agentPassed && testsRunAfterFixes(pipeline)
        ? (unsettledReason(pipeline.changeTests) ??
          (pipeline.changeTests && blockingFailureReason(pipeline.changeTests)))
        : undefined;
    const passed = !blockedByLongChecks && agentPassed && !testsReason;
    // A verdict the long checks overturned must say why it failed: the
    // agent's own rationale argues for the opposite outcome.
    const reason =
      testsReason ??
      (agentPassed && !passed ? longCheckOverrideReason(pipeline, session, rationale) : rationale);
    const feedback = reason + unmetCriteriaFeedback(criteria, criterionResults);
    session.structuredResultStatus = "accepted";
    pipeline.verificationResult = passed ? "pass" : "fail";
    pipeline.verificationFeedback = feedback;
    // The pipeline keeps only the newest verdict. The session's own copy is
    // what a rewind to the fix after this verification hands that fix.
    session.verificationResult = pipeline.verificationResult;
    session.verificationFeedback =
      feedback.length <= MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH
        ? feedback
        : `${feedback.slice(0, MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH - 1)}…`;
    session.acceptanceCriteriaResults = criterionResults;
    recordVerdictInKeyInformation(pipeline, session, {
      passed,
      rationale: reason,
      criteria,
      results: criterionResults,
    });
    await this.recordTicketCriteriaChecks(pipeline, session, criteria, criterionResults);
    this.ctx.stageWorkflowResultConsumption(pipeline, session, resolvedRequestId);
    if (passed) {
      await this.updateKanbanLifecycle(pipeline, buildPipelineKanbanUpdate("validation-complete"));
      await this.deliverVerifiedWork(pipeline);
      await this.ctx.consumeWorkflowResult(pipeline, session, resolvedRequestId);
      return;
    }
    if (pipelineRoundsUsed(pipeline) >= pipeline.maxIterations) {
      throw new Error(`Verification failed after ${pipeline.maxIterations} iterations: ${reason}`);
    }
    // Read before archiving: the stall check compares this round's package
    // with the previous round's archived summary.
    // Tests that keep failing are the Test step's to stop, before Verify.
    const testsLast = testsRunAfterFixes(pipeline);
    const stall = testsLast ? undefined : validationStallReason(pipeline, criterionResults);
    // Archive first so the history keeps this round's failure summary.
    archiveValidationRun(pipeline);
    // Fix reads the recorded results in the order that keeps them.
    if (!testsLast) delete pipeline.reviewPackage;
    pipeline.iteration += 1;
    if (stall) {
      // The round is queued, not dispatched: Resume runs it.
      pipeline.restartRequest = { kind: "session", phase: "rework" };
      pipeline.pausedFromPhase = "reworking";
      pipeline.phase = "paused";
      pipeline.pauseCause = "supervisor";
      pipeline.error = stall;
      delete pipeline.stallWarning;
      await this.ctx.save(pipeline, pipeline.backendRevision);
      await this.ctx.consumeWorkflowResult(pipeline, session, resolvedRequestId);
      return;
    }
    await this.stageSupervisor.startStage(pipeline, "rework", "reworking");
    await this.ctx.consumeWorkflowResult(pipeline, session, resolvedRequestId);
  }

  /**
   * Records that a finished turn has not produced its structured result yet,
   * and, once that has gone on too long, sends the stage's one result reminder
   * (tool mode only) or fails the pipeline.
   *
   * A null result is normal for a tick or two while the provider finalizes the
   * turn. It is also what a bridge returns for a result it no longer holds —
   * after a restart mid-turn, say — and in that case the session stays idle and
   * the answer never arrives. Without this the supervisor would re-poll an
   * unchanged snapshot every 1.5 seconds forever, showing the user a stage that
   * looks live and will never move.
   */
  async awaitStructuredResult(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
    label: string,
  ): Promise<void> {
    const elapsed = elapsedSince(session.structuredWaitStartedAt);
    if (elapsed === null) {
      session.structuredWaitStartedAt = new Date().toISOString();
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return;
    }
    if (elapsed >= this.ctx.structuredResultDeadlineMs) {
      if (await this.stageSupervisor.remindMissingStageResult(pipeline, provider, session)) return;
      const kind = await this.ctx.boundWorkflowResultKind(pipeline, session);
      if (kind) {
        const finalText = await provider
          .messages(session.sdkSessionId, { limit: LAST_ASSISTANT_TEXT_READ_LIMIT })
          .then(lastAssistantText, () => undefined);
        throw new Error(
          missingWorkflowResultMessage({
            subject: `The ${label}`,
            resultLabel: kind.replaceAll("-", " "),
            toolName: workflowResultToolName(kind),
            submission: session.resultSubmission,
            finalText,
            refusals: workflowResultRefusals(
              this.ctx.options.workflowResults,
              session.structuredRequestId,
            ),
          }),
        );
      }
      throw new Error(`The ${label} finished without returning its required structured result`);
    }
  }

  /**
   * Acts on the ticket's delivery policy now that Verify has passed (or was
   * skipped). The ticket is read here and nowhere earlier, so the user can
   * change their mind while the build runs; from here on the decision on the
   * pipeline holds, and a later edit only earns a too-late note.
   */
  async deliverVerifiedWork(pipeline: BuildPipeline): Promise<void> {
    if (await this.finishMergedPullRequest(pipeline)) return;
    if (await this.stageSupervisor.returnToTests(pipeline)) return;
    const policy = await this.currentDeliveryPolicy(pipeline);
    const targetBranch = pipeline.delivery?.targetBranch;
    pipeline.delivery = {
      policy,
      decidedAt: new Date().toISOString(),
      // Set when a resolved conflict went through the Test step again.
      ...(targetBranch ? { targetBranch } : {}),
    };
    await this.ctx.save(pipeline, pipeline.backendRevision);
    if (policy !== "commit-only") {
      await this.stageSupervisor.startStage(pipeline, "pr", "creating-pr");
      return;
    }
    const worktree = await this.stageSupervisor.probeWorktreeOnce(pipeline);
    if (worktree.status === "dirty") pipeline.delivery.uncommittedPaths = worktree.paths.length;
    await this.complete(pipeline);
  }

  /**
   * The live ticket's policy, or for a ticket deleted mid-run and for a Linear
   * or GitHub build, the last one the pipeline saw. A failed read is not a
   * deleted ticket: it fails the stage rather than guess at what to publish.
   */
  private async currentDeliveryPolicy(pipeline: BuildPipeline): Promise<DeliveryPolicy> {
    const ticketId = pipelineTicketId(pipeline);
    if (ticketId) {
      const tasks = await this.ctx.invoke<
        Array<{ id: string; sections?: { delivery?: { policy?: DeliveryPolicy } } }>
      >("get_kanban_tasks", { projectId: pipeline.projectId });
      const task = tasks.find((candidate) => candidate.id === ticketId);
      if (task) {
        pipeline.deliveryPolicy = effectiveDeliveryPolicy(task.sections?.delivery?.policy);
        return pipeline.deliveryPolicy;
      }
    }
    const deletedPolicy = ticketId
      ? await this.ctx.storage.kanban.getDeletedKanbanDeliveryPolicy(ticketId, pipeline.projectId)
      : undefined;
    return effectiveDeliveryPolicy(deletedPolicy ?? pipeline.deliveryPolicy);
  }

  /**
   * A ticket's delivery policy changed. The newest pipeline on it keeps the
   * policy as its last-seen copy; if that run has already decided otherwise,
   * the ticket gets a comment saying the change came too late for it. Runs
   * outside the Kanban write it follows, so a held pipeline lock never delays
   * that write.
   */
  async noteTicketDeliveryChange(
    taskId: string,
    projectId: string,
    policy: DeliveryPolicy | undefined,
  ): Promise<void> {
    const records = await this.ctx.storage.listBuildPipelines(projectId);
    const newest = records
      .map((record) => record.snapshot as BuildPipeline)
      .filter((pipeline) => pipelineTicketId(pipeline) === taskId)
      .reduce<BuildPipeline | undefined>(
        (latest, pipeline) =>
          !latest || pipeline.createdAt > latest.createdAt ? pipeline : latest,
        undefined,
      );
    if (!newest || newest.phase === "complete" || newest.phase === "failed") return;
    await this.ctx.mutate(newest.id, async (candidate) => {
      if (candidate.phase === "complete" || candidate.phase === "failed") return;
      const linkedTask = await this.ctx.storage.kanban.getKanbanTask(taskId);
      if (linkedTask?.buildPipelineId && linkedTask.buildPipelineId !== candidate.id) return;
      candidate.deliveryPolicy = effectiveDeliveryPolicy(policy);
      const tooLate = pipelineDeliveryTooLateNote(candidate, policy);
      if (tooLate) await this.updateKanbanLifecycle(candidate, { comment: `⚠️ ${tooLate}` });
    });
  }

  /** Selects a target to save together with the new or resumed turn. */
  async selectShipTarget(pipeline: BuildPipeline): Promise<string> {
    if (pipeline.delivery?.targetBranch) return pipeline.delivery.targetBranch;
    const repository = await this.ctx.storage.getRepositoryConfig(pipeline.projectId);
    const targetBranch = defaultPrTargetBranch(repository);
    pipeline.delivery ??= { policy: "open-pr", decidedAt: new Date().toISOString() };
    pipeline.delivery.targetBranch = targetBranch;
    return targetBranch;
  }

  private requireShipTarget(pipeline: BuildPipeline): string {
    const target = pipeline.delivery?.targetBranch;
    if (!target) {
      throw new Error(
        "This delivery turn started without a recorded target branch. Retry the stage to select and verify the target.",
      );
    }
    return target;
  }

  async finishPullRequest(pipeline: BuildPipeline): Promise<void> {
    if (pipeline.delivery?.policy === "push-no-pr") {
      await this.finishBranchPush(pipeline);
      return;
    }
    const target = this.requireShipTarget(pipeline);
    let detection = await this.detectPullRequest(pipeline);
    const session = pipeline.sessions[pipeline.currentSessionIndex]!;
    const check = this.ctx.options.publicationState;
    if (check) {
      // Branch discovery lists every state, so a reused branch can answer
      // with a pull request an earlier run merged. Only a merge of this
      // workspace's commit is this run's merge.
      if (detection?.state === "merged" && !(await this.mergedWorkspaceCommit(pipeline, detection)))
        detection = null;
      // A missing PR may just be indexing. An existing PR may still point at
      // the previous push. Check Git before deciding which worker owns the next turn.
      if (detection?.state !== "merged" && session.prPublication !== "conflict") {
        const matchingHead =
          detection?.state === "open" && !pullRequestBaseMismatch(detection, target)
            ? (detection.headSha ?? null)
            : null;
        const proven = session.prPublication === "pushed" ? session.prPublishedHead : undefined;
        const evidence = await check(pipeline.environmentId, target, proven ?? matchingHead);
        let changed = recordPublication(session, evidence, new Date().toISOString());
        if (evidence.state === "conflict") {
          const resolution = await this.ctx.options.localResolutionState?.(pipeline.environmentId);
          if (resolution) {
            session.prTrackedBaseline = resolution.trackedChanges;
            changed = true;
          }
        }
        if (changed) await this.ctx.save(pipeline, pipeline.backendRevision);
      }
      if (session.prPublication === "conflict" && detection?.state !== "merged") {
        if (prConflictHandoffs(pipeline) > MAX_PR_CONFLICT_HANDOFFS)
          throw new Error(
            "The branch still conflicts after three resolution attempts. Check the target branch and retry or restart the PR stage.",
          );
        await this.stageSupervisor.startStage(pipeline, "resolve-conflicts", "resolving-conflicts");
        return;
      }
    }
    if (!detection) {
      if (publicationWaitExpired(session)) {
        throw new Error(
          "GitHub has not shown a pull request for the pushed commit after 10 minutes. The PR session may have stopped before creating it. Retry the PR stage to create or update the pull request.",
        );
      }
      return;
    }
    if (detection.state === "closed") {
      throw new Error(
        "The pull request is still closed. Reopen it before completing the PR stage.",
      );
    }
    const mismatch = pullRequestBaseMismatch(detection, target);
    if (mismatch) throw new Error(mismatch);
    // An open PR can be indexed before GitHub computes its mergeability, or
    // still report the previous push's head: either answer is about another
    // commit. Let another supervisor pass check it without dispatching a
    // second turn.
    const staleHead =
      detection.state === "open" &&
      session.prPublishedHead !== undefined &&
      detection.headSha !== session.prPublishedHead;
    if (detection.state === "open" && (detection.hasMergeConflicts === null || staleHead)) {
      if (pipeline.shippedPullRequestUrl !== detection.url)
        await this.persistPullRequest(pipeline, detection);
      if (publicationWaitExpired(session)) {
        throw new Error(
          `GitHub has not reported whether ${detection.url} can merge commit ${session.prPublishedHead!.slice(0, 12)} after 10 minutes. Retry the PR stage to check it again.`,
        );
      }
      return;
    }
    await this.persistPullRequest(pipeline, detection);
    if (detection.state === "open" && pullRequestNeedsConflictResolution(detection)) {
      await this.stageSupervisor.startStage(pipeline, "resolve-conflicts", "resolving-conflicts");
      return;
    }
    await this.complete(pipeline);
  }

  /**
   * Completes a build whose own pull request merged with the commit its tests
   * ran on. Tests never hold a merge, so that can happen while the commit of a
   * resolved conflict goes through Test and Verify; nothing is left to deliver
   * then, and another push or pull request would be wrong.
   */
  async finishMergedPullRequest(pipeline: BuildPipeline): Promise<boolean> {
    const tested = pipeline.changeTests?.headRef;
    if (!pipeline.shippedPullRequestUrl || !tested) return false;
    // Without an answer the build goes on as if it had not merged.
    const detection = await this.detectPullRequest(pipeline).catch(() => null);
    if (
      detection?.state !== "merged" ||
      detection.url !== pipeline.shippedPullRequestUrl ||
      detection.headSha !== tested
    ) {
      return false;
    }
    // No Fix follows any more, so whatever the change need not answer for is a
    // gap, and the completed build reports it.
    if (pipeline.changeTests) {
      recordTestGaps(pipeline.changeTests, true);
      recordWaitingTestsAsGaps(pipeline.changeTests);
    }
    await this.persistPullRequest(pipeline, detection);
    await this.complete(pipeline);
    return true;
  }

  /**
   * Whether a merged pull request carried the workspace's commit. GitHub keeps
   * a merged PR's head after its branch is deleted, so this holds after a
   * genuine merge; an older PR of a reused branch reports an older head.
   * Without Git evidence the observation is taken as it stands.
   */
  private async mergedWorkspaceCommit(
    pipeline: BuildPipeline,
    detection: PullRequestDetection,
  ): Promise<boolean> {
    const state = await this.ctx.options.branchPushState?.(pipeline.environmentId);
    return !state || (!!detection.headSha && detection.headSha === state.head);
  }

  /**
   * Completes a `push-no-pr` session. A turn that ended without the push must not
   * read as "the branch was pushed", so origin is asked; there is no pull
   * request to look for, no conflict stage to reach and nothing to monitor.
   */
  private async finishBranchPush(pipeline: BuildPipeline): Promise<void> {
    const state = await this.ctx.options.branchPushState?.(pipeline.environmentId);
    if (state && state.remoteHead !== state.head) {
      throw new Error(
        `The push session ended, but origin's ${state.branch} does not have commit ${state.head.slice(0, 12)}. Retry the stage to push it.`,
      );
    }
    await this.complete(pipeline);
  }

  async finishConflictResolution(pipeline: BuildPipeline): Promise<void> {
    const target = this.requireShipTarget(pipeline);
    if (pendingPrPublication(pipeline)) {
      await this.requireFinishedLocalResolution(pipeline);
      // The resolver commits locally. The PR worker repeats both publication
      // checks, including when the target has moved during resolution.
      await this.stageSupervisor.startStage(pipeline, "pr", "creating-pr");
      return;
    }
    const detection = await this.detectPullRequest(pipeline);
    if (!detection) {
      throw new Error("The pull request could not be found after conflict resolution");
    }
    const mismatch = pullRequestBaseMismatch(detection, target);
    if (mismatch) throw new Error(mismatch);
    await this.persistPullRequest(pipeline, detection);
    if (detection.hasMergeConflicts === true) {
      throw new Error("Merge conflicts could not be fully resolved automatically");
    }
    // A merged pull request's mergeability stays unknown for good: it is done.
    if (detection.hasMergeConflicts === null && detection.state !== "merged") {
      // GitHub computes mergeability asynchronously. Keep the durable phase in
      // place until a later supervisor pass has evidence that the conflict is
      // actually gone; an indeterminate answer is not successful resolution.
      return;
    }
    // The resolution is a new commit, already on the open pull request. The
    // Test step, Verify and the PR step run on it before the build is done.
    if (detection.state === "open" && (await this.stageSupervisor.returnToTests(pipeline))) return;
    await this.complete(pipeline);
  }

  /**
   * A local resolution is finished when Git has no operation in progress, no
   * entry is still conflicted, and the tracked paths left uncommitted are the
   * ones that were already uncommitted when the conflict was handed over.
   * Untracked files (local settings, validation output) never block it.
   */
  private async requireFinishedLocalResolution(pipeline: BuildPipeline): Promise<void> {
    const read = this.ctx.options.localResolutionState;
    if (!read) {
      const workspace = await this.stageSupervisor.probeWorktreeOnce(pipeline);
      if (workspace.status !== "clean") {
        throw new Error(
          "Could not confirm a clean checkout after local conflict resolution. Finish the merge and retry the resolver.",
        );
      }
      return;
    }
    const state = await read(pipeline.environmentId);
    if (state.operation) {
      throw new Error(
        `A ${state.operation} is still in progress after local conflict resolution. Finish and commit it, then retry the resolver.`,
      );
    }
    if (state.unmergedPaths > 0) {
      throw new Error(
        `${state.unmergedPaths} conflicted path${state.unmergedPaths === 1 ? "" : "s"} remain after local conflict resolution. Resolve and commit them, then retry the resolver.`,
      );
    }
    const baseline = latestPrSession(pipeline)?.prTrackedBaseline ?? trackedChangesDigest([]);
    if (state.trackedChanges !== baseline) {
      throw new Error(
        "Local conflict resolution left tracked changes uncommitted. Commit the resolution and retry the resolver.",
      );
    }
  }

  async detectPullRequest(pipeline: BuildPipeline): Promise<PullRequestDetection | null> {
    const environment = await this.ctx.storage.getEnvironment(pipeline.environmentId);
    if (!environment) throw new Error("Pipeline environment no longer exists");
    const result =
      environment.environmentType === "local"
        ? await this.ctx.invoke<PullRequestDetection | null>("detect_pr_local", {
            environmentId: environment.id,
            branch: environment.branch,
          })
        : environment.containerId
          ? await this.ctx.invoke<PullRequestDetection | null>("detect_pr", {
              containerId: environment.containerId,
              branch: environment.branch,
            })
          : (() => {
              throw new Error("Build container is unavailable");
            })();
    if (!result) return null;
    if (
      typeof result.url !== "string" ||
      !result.url ||
      !(PULL_REQUEST_DETECTION_STATES as readonly string[]).includes(result.state) ||
      (result.hasMergeConflicts !== null && typeof result.hasMergeConflicts !== "boolean")
    ) {
      throw new Error("Pull request detection returned an invalid result");
    }
    const withHead = (detection: PullRequestDetection): PullRequestDetection => {
      const { headSha, ...rest } = detection;
      return typeof headSha === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)
        ? { ...rest, headSha }
        : rest;
    };
    if (typeof result.baseBranch === "string" && result.baseBranch.trim()) return withHead(result);
    if (result.state === "closed") return withHead({ ...result, baseBranch: undefined });
    // A branch listing can return an incomplete record. Ask for this exact
    // PR once before treating its base as unknown.
    const exact = await this.ctx.options.lookupPullRequest?.(environment, result.url);
    return withHead(exact?.url === result.url ? exact : { ...result, baseBranch: undefined });
  }

  async persistPullRequest(
    pipeline: BuildPipeline,
    detection: PullRequestDetection,
  ): Promise<void> {
    if (pipelineReachedPullRequestStage(pipeline)) {
      pipeline.shippedPullRequestUrl = detection.url;
      await this.ctx.save(pipeline, pipeline.backendRevision);
    }
    await this.ctx.storage.updateEnvironment(pipeline.environmentId, {
      prUrl: detection.url,
      prState: detection.state,
      hasMergeConflicts: detection.hasMergeConflicts,
      prBaseBranch: detection.baseBranch ?? null,
    });
    // Re-detected after a merge (a conflict resolution or a PR retry that
    // finishes once the pull request merged): the merge closes the ticket,
    // and the raised event must not move it back to review.
    const update = buildPipelineKanbanUpdate("pr-raised", {
      url: detection.url,
      state: detection.state,
    });
    await this.updateKanbanLifecycle(
      pipeline,
      detection.state === "open" ? update : { ...update, status: undefined },
    );
    if (detection.state === "merged") {
      await this.closeTicketForMerge(pipeline, detection.url);
      // A Linear-sourced build's issue gets its `merged` label; queued only.
      this.ctx.options?.onPullRequestMerged?.(pipeline, detection.url);
    }
    // Closed without merging, found by the build itself (a conflict
    // resolution's re-detection): the same return the PR monitor applies,
    // decided once per pull request, so the monitor seeing the closed link
    // later neither skips it nor repeats it. While the build still runs it
    // holds the column (`ticket-hold.ts`), so this leaves the
    // closure undecided and the build's ending returns the ticket.
    if (detection.state === "closed") await this.returnTicketForClosedPr(pipeline, detection.url);
    await this.ctx.invoke("pr_monitor_watch", {
      environmentId: pipeline.environmentId,
      mode: "normal",
    });
  }

  async complete(pipeline: BuildPipeline): Promise<void> {
    pipeline.phase = "complete";
    delete pipeline.error;
    delete pipeline.stallWarning;
    this.ctx.provisioningPrompts.delete(pipeline.id);
    this.ctx.lastProviderAgent.delete(pipeline.id);
    pipeline.completionRevision = pipeline.backendRevision + 1;
    await this.ctx.save(pipeline, pipeline.backendRevision);
    await this.openCompletionNotes(pipeline);
    await this.reconcileTerminalState(pipeline);
  }

  /**
   * Lands the finished run on its notes: the backend publishes the notes tab
   * and selects it, so a client that did not watch the run finish (closed,
   * on another environment, or showing another node) still opens on them.
   * Best effort: the run is complete whatever happens to the layout.
   */
  private async openCompletionNotes(pipeline: BuildPipeline): Promise<void> {
    if (!pipeline.environmentId) return;
    try {
      await this.ctx.storage.ensureBuildPipelineNotesTab({
        pipelineId: pipeline.id,
        environmentId: pipeline.environmentId,
        completionRevision: pipeline.completionRevision,
      });
    } catch (error) {
      log.warn("completion-notes.publish-failed", {
        pipelineId: pipeline.id,
        error: formatLogError(error),
      });
    }
  }

  async postCompletionComment(pipeline: BuildPipeline): Promise<void> {
    const source = pipeline.source;
    if (!source || source.type === "kanban") return;
    if (pipeline.completionCommentStatus === "posted") return;
    pipeline.completionCommentStatus = "posting";
    await this.ctx.save(pipeline, pipeline.backendRevision);
    const body = completionCommentBody(pipeline);
    const outcome = pipeline.phase === "complete" ? "complete" : "failed";
    const result: { commentId?: string; postedAt?: string; acknowledge?: () => void } =
      source.type === "linear"
        ? await this.postLinearComment(pipeline, source.issueId, body)
        : await (this.ctx.options.writeGitHubComment?.(pipeline, { outcome, body }) ??
            this.ctx.invoke<{ commentId?: string; postedAt?: string }>(
              "post_github_completion_comment",
              {
                pipelineId: pipeline.id,
                projectId: pipeline.projectId,
                repositoryOwner: source.repositoryOwner,
                repositoryName: source.repositoryName,
                issueNumber: source.issueNumber,
                body,
                outcome,
              },
            ));
    pipeline.completionCommentStatus = "posted";
    pipeline.completionCommentId = result.commentId;
    pipeline.completionCommentPostedAt = result.postedAt ?? new Date().toISOString();
    delete pipeline.completionCommentError;
    await this.ctx.save(pipeline, pipeline.backendRevision);
    result.acknowledge?.();
  }

  private postLinearComment(
    pipeline: BuildPipeline,
    issueId: string,
    body: string,
  ): Promise<{ commentId?: string; postedAt?: string }> {
    const outcome = pipeline.phase === "complete" ? "complete" : "failed";
    return (
      this.ctx.options.writeLinearComment?.(pipeline, { outcome, body }) ??
      this.ctx.invoke("post_linear_completion_comment", {
        pipelineId: pipeline.id,
        issueId,
        body,
        outcome,
      })
    );
  }

  /** Queues again the ending of a retained build whose Linear or GitHub comment failed. */
  async restoreQueuedComment(pipeline: BuildPipeline): Promise<void> {
    const type = pipeline.source?.type;
    if (
      (type !== "linear" && type !== "github") ||
      pipeline.completionCommentStatus !== "failed" ||
      (pipeline.phase !== "complete" && pipeline.phase !== "failed")
    )
      return;
    const restore =
      type === "linear"
        ? this.ctx.options.restoreLinearComment
        : this.ctx.options.restoreGitHubComment;
    await restore?.(pipeline, {
      outcome: pipeline.phase,
      body: completionCommentBody(pipeline),
    });
  }

  /** A queued completion comment is now on its Linear or GitHub issue. */
  async noteCompletionCommentPosted(comment: {
    pipelineId: string;
    outcome: "complete" | "failed";
    commentId: string;
    postedAt?: string;
  }): Promise<void> {
    await this.ctx.withLock(comment.pipelineId, async () => {
      const record = await this.ctx.storage.getBuildPipeline(comment.pipelineId);
      // Gone with its environment, or running again: its next ending speaks for it.
      if (!record) return;
      const pipeline = record.snapshot as BuildPipeline;
      if (pipeline.phase !== comment.outcome || pipeline.completionCommentStatus === "posted")
        return;
      pipeline.completionCommentStatus = "posted";
      pipeline.completionCommentId = comment.commentId;
      pipeline.completionCommentPostedAt = comment.postedAt ?? new Date().toISOString();
      delete pipeline.completionCommentError;
      await this.ctx.save(pipeline, record.revision);
    });
  }

  needsTerminalReconciliation(pipeline: BuildPipeline): boolean {
    return needsBuildTerminalReconciliation(pipeline);
  }

  async reconcileTerminalState(pipeline: BuildPipeline): Promise<void> {
    if (pipeline.phase !== "complete" && pipeline.phase !== "failed") return;
    // Not over yet: this build goes on by itself once an account works.
    if (pipelineAccountWait(pipeline)) return;
    if (!pipeline.source) return;
    if (pipeline.source.type === "kanban") {
      if (pipeline.completionCommentStatus === "posted") return;
      try {
        pipeline.completionCommentStatus = "posting";
        await this.ctx.save(pipeline, pipeline.backendRevision);
        const delivered =
          pipeline.phase === "complete" ? completionDeliveryNote(pipeline) : undefined;
        await this.updateKanbanLifecycle(
          pipeline,
          {
            ...buildPipelineKanbanUpdate(pipeline.phase === "complete" ? "complete" : "failed"),
            ...(delivered ? { comment: `✅ ${delivered}` } : {}),
          },
          { terminal: true },
        );
        pipeline.completionCommentStatus = "posted";
        pipeline.completionCommentPostedAt = new Date().toISOString();
        delete pipeline.completionCommentError;
        await this.ctx.save(pipeline, pipeline.backendRevision);
      } catch (error) {
        pipeline.completionCommentStatus = "failed";
        pipeline.completionCommentError = errorMessage(error);
        await this.ctx.save(pipeline, pipeline.backendRevision);
      }
      return;
    }
    try {
      await this.postCompletionComment(pipeline);
    } catch (error) {
      pipeline.completionCommentStatus = "failed";
      pipeline.completionCommentError = errorMessage(error);
      await this.ctx.save(pipeline, pipeline.backendRevision);
    }
  }

  /**
   * Writes Verify's per-criterion results onto the Kanban ticket, so the board
   * shows the ticks. Best effort: the pipeline's own record is authoritative,
   * and a ticket that was deleted or edited since keeps what it has. Each
   * check names the commit the session's read-only guard held the worktree
   * to, so a later commit cannot make it look like a verdict on newer code.
   */
  private async recordTicketCriteriaChecks(
    pipeline: BuildPipeline,
    session: PipelineSession,
    criteria: readonly TaskSnapshotCriterion[],
    results: readonly PipelineCriterionResult[],
  ): Promise<void> {
    const source = pipeline.source;
    if (source?.type !== "kanban" || results.length === 0) return;
    const checkedAt = new Date().toISOString();
    const judged = verifySessionJudgedCode(session);
    const text = new Map(criteria.map((criterion) => [criterion.id, criterion.text]));
    try {
      await this.ctx.invoke("record_kanban_criteria_checks", {
        taskId: source.taskId,
        checks: results.map((result) => ({
          id: result.id,
          text: text.get(result.id) ?? "",
          check: {
            status: result.status,
            evidence: result.evidence,
            checkedAt,
            source: "verify",
            pipelineId: pipeline.id,
            ...judged,
          },
        })),
      });
    } catch {
      log.warn("criteria.record-failed");
    }
  }

  /**
   * Settle the admission move under the supervisor lock. The saved obligation
   * survives a restart and is replayable if the board write already landed.
   */
  async moveTicketOnAdmission(
    pipeline: BuildPipeline,
    revision: number,
  ): Promise<number | undefined> {
    try {
      await this.updateKanbanLifecycle(
        pipeline,
        { status: buildPipelineKanbanUpdate("build-started").status },
        { admission: true },
      );
      delete pipeline.pendingKanbanAdmission;
      return (await this.ctx.save(pipeline, revision)).revision;
    } catch (error) {
      pipeline.pendingKanbanAdmission = true;
      pipeline.backendRevision = revision;
      log.warn("kanban.status-failed", { pipelineId: pipeline.id, error: formatLogError(error) });
      return undefined;
    }
  }

  async updateKanbanLifecycle(
    pipeline: BuildPipeline,
    updates: {
      status?: "backlog" | "in-progress" | "review";
      comment?: string;
      prUrl?: string;
      prState?: "open" | "merged" | "closed";
    },
    options: {
      requireTicket?: boolean;
      admission?: boolean;
      /** The build has ended (`complete`/`failed`), see {@link terminalTicketStatus}. */
      terminal?: boolean;
    } = {},
  ): Promise<void> {
    const source = pipeline.source;
    if (source?.type !== "kanban") return;
    const tasks = await this.ctx.invoke<
      Array<{
        id: string;
        status: string;
        prUrl?: string;
        prState?: string;
        comments: Array<{ text: string }>;
      }>
    >("get_kanban_tasks", { projectId: pipeline.projectId });
    const task = tasks.find((candidate) => candidate.id === source.taskId);
    if (!task) {
      if (options.requireTicket) throw new Error(`Kanban task not found: ${source.taskId}`);
      // A deleted ticket has no lifecycle left to record, and must not fail the run.
      return;
    }
    if (options.terminal && updates.status) {
      updates = {
        ...updates,
        status: await this.terminalTicketStatus(pipeline, task, updates.status),
      };
    }
    if (
      (updates.status && task.status !== updates.status) ||
      (updates.prUrl && task.prUrl !== updates.prUrl) ||
      (updates.prState && task.prState !== updates.prState)
    ) {
      await this.ctx.invoke(
        "update_kanban_task",
        {
          taskId: task.id,
          // Every lifecycle move: a done ticket is never reopened by a build,
          // and storage records the column it set (`lifecycleStatus`).
          ...(updates.status ? { preserveDoneStatus: true } : {}),
          ...(updates.status ? { status: updates.status } : {}),
          ...(updates.prUrl ? { prUrl: updates.prUrl } : {}),
          ...(updates.prState ? { prState: updates.prState } : {}),
        },
        options.admission ? { admissionPipelineId: pipeline.id } : {},
      );
    }
    if (updates.comment && !task.comments.some((comment) => comment.text === updates.comment)) {
      await this.ctx.invoke("add_kanban_comment", {
        taskId: task.id,
        text: updates.comment,
      });
    }
  }

  /** Closes the pipeline's ticket for its merged pull request (`kanban-merge-closure.ts`). */
  private async closeTicketForMerge(pipeline: BuildPipeline, prUrl: string): Promise<void> {
    const taskId = pipeline.source?.type === "kanban" ? pipeline.source.taskId : undefined;
    if (!taskId) return;
    await this.ctx.invoke("close_kanban_task_for_merged_pr", { taskId, prUrl });
  }

  /** Returns the pipeline's ticket to the backlog for its closed pull request (`kanban-merge-closure.ts`). */
  private async returnTicketForClosedPr(pipeline: BuildPipeline, prUrl: string): Promise<void> {
    const taskId = pipeline.source?.type === "kanban" ? pipeline.source.taskId : undefined;
    if (!taskId) return;
    await this.ctx.storage.kanban.returnKanbanTaskForClosedPullRequest(taskId, prUrl);
  }

  /**
   * The column a ticket moves to when its build ends, or undefined to leave
   * it. A build that ends after its pull request merged closes the ticket
   * (`kanban-merge-closure.ts`) instead of moving it back to review or
   * backlog, one that ends after its pull request closed without merging
   * sends it to the backlog (there is nothing left to review), and a ticket
   * already done is never reopened by a build ending. A failed build leaves the
   * ticket to a later build of it.
   */
  private async terminalTicketStatus(
    pipeline: BuildPipeline,
    task: { id: string; status: string },
    status: "backlog" | "in-progress" | "review",
  ): Promise<"backlog" | "in-progress" | "review" | undefined> {
    const environment =
      pipeline.environmentId && pipelineReachedPullRequestStage(pipeline)
        ? await this.ctx.storage.getEnvironment(pipeline.environmentId)
        : null;
    if (environment?.prState === "merged" && environment.prUrl) {
      await this.ctx.invoke("close_kanban_task_for_merged_pr", {
        taskId: task.id,
        prUrl: environment.prUrl,
      });
      return undefined;
    }
    if (task.status === "done") return undefined;
    if (environment?.prState === "closed" && environment.prUrl) return "backlog";
    // A build that waited for an account can end long after another one took its
    // ticket over; the ticket's column is then that build's.
    if (
      status === "backlog" &&
      (await laterBuildTookOver(this.ctx.storage, pipeline, { environment: false }))
    )
      return undefined;
    return status;
  }

  async configureEnvironment(pipeline: BuildPipeline): Promise<void> {
    await this.ctx.invoke("update_environment_agent_settings", {
      environmentId: pipeline.environmentId,
      agentSettings: {
        defaultAgent: pipeline.agentType,
        platforms: { [pipeline.agentType]: { mode: "native" } },
      },
      pendingAgentLaunch: false,
    });
  }

  interactionJournalEntry(
    entries: readonly AgentInteractionResolutionJournalEntry[],
    sessionId: string,
    interactionId: string,
  ): AgentInteractionResolutionJournalEntry | undefined {
    return entries.find(
      (entry) => entry.sessionId === sessionId && entry.interactionId === interactionId,
    );
  }

  async claimInteraction(
    pipeline: BuildPipeline,
    session: PipelineSession,
    request: AgentInteractionRequest,
  ): Promise<AgentInteractionResolutionJournalEntry> {
    let selected: AgentInteractionResolutionJournalEntry | undefined;
    const claimedAt = Date.now();
    await this.ctx.storage.updateAgentInteractionResolutionJournal((journal) => {
      const existing = this.interactionJournalEntry(
        journal.entries,
        session.sdkSessionId,
        request.id,
      );
      if (existing) {
        selected = existing;
        return journal;
      }
      const entry: AgentInteractionResolutionJournalEntry = {
        id: randomUUID(),
        interactionId: request.id,
        provider: request.provider,
        kind: request.kind,
        sessionId: session.sdkSessionId,
        state: "claimed",
        claim: {
          workflowType: "build-pipeline",
          workflowId: pipeline.id,
          phase: pipeline.phase,
          // The stage session key is the pipeline generation. Transcript-only
          // revision writes may advance while the same provider request lives;
          // fencing on a mutable storage revision would orphan a valid claim.
          fence: session.sessionKey,
          claimedAt,
        },
      };
      selected = entry;
      return {
        version: AGENT_INTERACTION_JOURNAL_VERSION,
        entries: [...journal.entries, entry],
      };
    });
    const entry = selected!;
    if (
      entry.claim.workflowType !== "build-pipeline" ||
      entry.claim.workflowId !== pipeline.id ||
      entry.claim.fence !== session.sessionKey
    ) {
      throw new ProviderUnavailableError(
        "A pending interaction belongs to a different workflow generation",
      );
    }
    return entry;
  }

  async markInteractionProviderResolved(
    pending: PendingPipelineInteractionResolution,
    outcome: AgentInteractionOutcome,
    resolvedAt: number,
    processingToken: string,
  ): Promise<boolean> {
    let recorded = false;
    await this.ctx.storage.updateAgentInteractionResolutionJournal((journal) => ({
      ...journal,
      entries: journal.entries.map((entry) => {
        if (
          entry.id !== pending.journalId ||
          entry.state !== "claimed" ||
          entry.processing?.ownerId !== this.ctx.interactionOwnerId ||
          entry.processing.token !== processingToken
        )
          return entry;
        recorded = true;
        const { processing: _processing, ...resolved } = entry;
        return {
          ...resolved,
          state: "provider-resolved" as const,
          outcome,
          providerResolvedAt: Math.max(resolvedAt, entry.claim.claimedAt),
        };
      }),
    }));
    return recorded;
  }

  /**
   * Exclusively fences the external provider response across backend processes.
   *
   * The workflow claim deliberately survives process death. Its short lease is
   * a separate concern: another backend may steal only after the previous
   * responder has had longer than the bounded provider request sequence to
   * finish, then reconciles the authoritative snapshot before doing any I/O.
   */
  async acquireInteractionProcessingLease(
    pending: PendingPipelineInteractionResolution,
  ): Promise<string | null> {
    const wallClock = Date.now();
    const proposedToken = randomUUID();
    let acquiredToken: string | null = null;
    await this.ctx.storage.updateAgentInteractionResolutionJournal((journal) => ({
      ...journal,
      entries: journal.entries.map((entry) => {
        if (entry.id !== pending.journalId || entry.state !== "claimed") {
          return entry;
        }
        const current = entry.processing;
        if (current?.ownerId === this.ctx.interactionOwnerId) {
          acquiredToken = current.token;
          return entry;
        }
        if (current && current.expiresAt > wallClock) return entry;
        // The claim may have been written by another backend process whose
        // clock runs ahead — which is exactly the case this lease exists for.
        // The lease validator requires `acquiredAt >= claim.claimedAt`, so
        // anchor to the claim rather than rejecting the whole journal update.
        const now = Math.max(wallClock, entry.claim.claimedAt);
        acquiredToken = proposedToken;
        return {
          ...entry,
          processing: {
            ownerId: this.ctx.interactionOwnerId,
            token: proposedToken,
            acquiredAt: now,
            expiresAt: now + DEFAULT_INTERACTION_PROCESSING_LEASE_MS,
          },
        };
      }),
    }));
    return acquiredToken;
  }

  async markInteractionWorkflowRecorded(
    pending: PendingPipelineInteractionResolution,
    recordedAt: number,
  ): Promise<void> {
    await this.ctx.storage.updateAgentInteractionResolutionJournal((journal) => ({
      ...journal,
      entries: journal.entries.map((entry) => {
        if (entry.id !== pending.journalId || entry.state === "workflow-recorded") {
          return entry;
        }
        // A workflow record is legal only after the provider boundary became
        // terminal. If a malformed/out-of-order record reaches here, keep its
        // claim for reconciliation rather than fabricating resolution.
        if (entry.state !== "provider-resolved" || entry.providerResolvedAt === undefined) {
          return entry;
        }
        return {
          ...entry,
          state: "workflow-recorded" as const,
          workflowRecordedAt: Math.max(recordedAt, entry.providerResolvedAt),
        };
      }),
    }));
  }

  recoveredPendingInteraction(
    entry: AgentInteractionResolutionJournalEntry,
    session: PipelineSession,
  ): PendingPipelineInteractionResolution {
    const action = agentInteractionPolicyAction(
      session.interactionPolicy ?? UNATTENDED_AGENT_INTERACTION_POLICY,
      entry.kind,
    );
    return {
      journalId: entry.id,
      sessionKey: session.sessionKey,
      sessionId: session.sdkSessionId,
      interactionId: entry.interactionId,
      provider: entry.provider,
      kind: entry.kind,
      phase: session.phase,
      requestedAt: entry.claim.claimedAt,
      claimedAt: entry.claim.claimedAt,
      action: action === "decline-and-continue" ? "decline-and-continue" : "deny-and-fail",
      title: "Provider interaction recovered after restart",
      body: "The provider no longer exposes the original bounded presentation.",
      questions: [],
    };
  }

  interactionOutcomeIsDurable(
    pipeline: BuildPipeline,
    pending: PendingPipelineInteractionResolution,
  ): boolean {
    return (
      pipeline.sessions.some((candidate) =>
        candidate.interactionTranscript?.some((entry) => entry.id === pending.interactionId),
      ) ||
      (pipeline.phase === "failed" &&
        pipeline.failureContext?.kind === "interactive-request" &&
        pipeline.failureContext.requestId === pending.interactionId)
    );
  }

  async saveInteractionOutcome(
    pipeline: BuildPipeline,
    pending: PendingPipelineInteractionResolution,
    outcome: AgentInteractionOutcome,
    resolvedAt: number,
  ): Promise<void> {
    let candidate = pipeline;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        await this.ctx.save(candidate, candidate.backendRevision);
        return;
      } catch (error) {
        if (errorMessage(error) !== "Build pipeline revision conflict") throw error;
        const record = await this.ctx.requireRecord(pipeline.id);
        const latest = record.snapshot as BuildPipeline;
        latest.backendRevision = record.revision;
        if (this.interactionOutcomeIsDurable(latest, pending)) {
          if (latest.pendingInteractionResolution?.journalId !== pending.journalId) {
            return;
          }
          delete latest.pendingInteractionResolution;
          delete latest.stallWarning;
          candidate = latest;
          continue;
        }
        if (latest.pendingInteractionResolution?.journalId !== pending.journalId) {
          throw new ProviderUnavailableError(
            "The interaction outcome could not be merged into the current pipeline generation",
          );
        }
        this.applyInteractionOutcome(latest, pending, outcome, resolvedAt);
        candidate = latest;
      }
    }
    throw new ProviderUnavailableError(
      "The interaction outcome could not be persisted after concurrent updates",
    );
  }

  /**
   * Persists the workflow side of a new journal claim without turning an
   * expected cross-process CAS loss into a terminal pipeline failure.
   *
   * The winning process has written the same journal-backed pending envelope;
   * the loser must stop this pass and rehydrate that authoritative snapshot on
   * its next tick instead of continuing with its stale pipeline revision.
   */
  async savePendingInteractionResolution(
    pipeline: BuildPipeline,
    pending: PendingPipelineInteractionResolution,
  ): Promise<boolean> {
    try {
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return true;
    } catch (error) {
      if (errorMessage(error) !== "Build pipeline revision conflict") throw error;
      const latest = (await this.ctx.requireRecord(pipeline.id)).snapshot as BuildPipeline;
      if (
        latest.pendingInteractionResolution?.journalId !== pending.journalId &&
        !this.interactionOutcomeIsDurable(latest, pending)
      ) {
        throw error;
      }
      return false;
    }
  }

  applyInteractionOutcome(
    pipeline: BuildPipeline,
    pending: PendingPipelineInteractionResolution,
    outcome: AgentInteractionOutcome,
    resolvedAt: number,
  ): void {
    const session = pipeline.sessions.find(
      (candidate) => candidate.sessionKey === pending.sessionKey,
    );
    if (!session) {
      throw new ProviderUnavailableError(
        "The interaction belongs to an unavailable pipeline session",
      );
    }
    const inputSucceeded = pending.action === "decline-and-continue" && outcome === "auto-declined";
    if (inputSucceeded) {
      const transcript = session.interactionTranscript ?? [];
      if (!transcript.some((entry) => entry.id === pending.interactionId)) {
        const entry: PipelineInteractionTranscriptEntry = {
          id: pending.interactionId,
          provider: pending.provider,
          kind: pending.kind,
          phase: pending.phase,
          requestedAt: pending.requestedAt,
          // The transcript validator enforces `resolvedAt >= requestedAt`; a
          // backwards clock step must not make the snapshot unparseable.
          resolvedAt: Math.max(resolvedAt, pending.requestedAt),
          outcome: "auto-declined-headless",
          title: pending.title,
          ...(pending.body ? { body: pending.body } : {}),
          questions: pending.questions,
        };
        session.interactionTranscript = [...transcript, entry].slice(
          -AGENT_INTERACTION_LIMITS.maxWorkflowSummaries,
        );
        session.autoDeclineCount = (session.autoDeclineCount ?? 0) + 1;
        pipeline.autoDeclineCount = (pipeline.autoDeclineCount ?? 0) + 1;
        session.interactionSummary = appendInteractionSummary(
          session.interactionSummary,
          pending,
          outcome,
          resolvedAt,
        );
        pipeline.interactionSummary = appendInteractionSummary(
          pipeline.interactionSummary,
          pending,
          outcome,
          resolvedAt,
        );
      }
      delete pipeline.pendingInteractionResolution;
      delete pipeline.stallWarning;
      return;
    }

    const failurePhase =
      resumablePhase(pipeline.phase) ??
      (pipeline.phase === "paused" ? pipeline.pausedFromPhase : null);
    if (!failurePhase) {
      // A distinct terminal action (most importantly an explicit user cancel)
      // wins over a provider result that was concurrently in flight. The
      // provider outcome is already fenced in the journal; clearing only this
      // recovery envelope lets that journal transition finish without
      // replacing the user's terminal reason or writing a non-resumable phase
      // into failureContext.
      delete pipeline.pendingInteractionResolution;
      delete pipeline.stallWarning;
      return;
    }

    // Authorization and unknown requests fail even after a successful denial.
    // Provider-response failures use the same visible path: the workflow must
    // never remain parked just because a safe decline could not be confirmed.
    const authorization = pending.action === "deny-and-fail" && outcome === "denied";
    pipeline.error = authorization
      ? `The ${session.label.toLowerCase()} requested unexpected authorization`
      : `The ${session.label.toLowerCase()} interaction could not be resolved safely`;
    pipeline.failureContext = {
      phase: failurePhase,
      kind: "interactive-request",
      sessionId: session.sdkSessionId,
      requestId: pending.interactionId,
    };
    settlePipelineSessionActivity(session);
    session.status = "error";
    session.error = boundedPipelineSessionError(pipeline.error);
    pipeline.phase = "failed";
    delete pipeline.pendingPromptAttempt;
    delete pipeline.pendingInteractionResolution;
    delete pipeline.stallWarning;
    delete pipeline.planWaiting;
    delete pipeline.pausedFromPhase;
    delete pipeline.pauseCause;
    this.ctx.provisioningPrompts.delete(pipeline.id);
    this.ctx.lastProviderAgent.delete(pipeline.id);
    session.interactionSummary = appendInteractionSummary(
      session.interactionSummary,
      pending,
      outcome,
      resolvedAt,
    );
    pipeline.interactionSummary = appendInteractionSummary(
      pipeline.interactionSummary,
      pending,
      outcome,
      resolvedAt,
    );
  }
}

/**
 * What the completion comment adds about what was delivered: the delivery
 * policy's note, or why Build stopped the pipeline before review.
 */
function completionDeliveryNote(pipeline: BuildPipeline): string | undefined {
  const stop = pipelineBuildStop(pipeline);
  if (stop) return pipelineBuildStopSummary(stop);
  return pipeline.delivery ? pipelineDeliverySummary(pipeline.delivery) : undefined;
}

function completionCommentBody(pipeline: BuildPipeline): string {
  if (pipeline.phase !== "complete") {
    return `❌ Orkestrator build failed for **${pipeline.taskTitle}**: ${pipeline.error ?? "Unknown error"}`;
  }
  const delivered = completionDeliveryNote(pipeline);
  return `✅ Orkestrator build completed for **${pipeline.taskTitle}**.${delivered ? ` ${delivered}` : ""}`;
}
