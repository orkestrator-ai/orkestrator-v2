import { settlePipelineSessionActivity } from "./session-activity.js";
/**
 * Unattended interaction enforcement for build pipelines, plus the two ways a
 * supervisor pass ends badly: a stage failure and a reconnect attempt.
 */
import { randomUUID } from "node:crypto";
import {
  type BuildPipeline,
  type PipelineSession,
  type ResumableBuildPhase,
  isBuildPipeline,
  boundedPipelineSessionError,
  isActiveBuildPhase,
  type PendingPipelineInteractionResolution,
} from "@orkestrator/protocol/build-pipeline";
import { type BuildPipelineProvider, ProviderUnavailableError } from "./provider.js";
import {
  errorMessage,
  sessionForCurrentPhase,
  resumablePhase,
  sessionAgent,
  PreSessionStageStartError,
  elapsedSince,
  interactionPresentation,
  logInteractionOutcome,
} from "./service-helpers.js";
import {
  UNATTENDED_AGENT_INTERACTION_POLICY,
  agentInteractionPolicyAction,
  type AgentInteractionOutcome,
  type AgentInteractionRequest,
  AGENT_INTERACTION_CONTRACT_VERSION,
} from "@orkestrator/protocol/agent-interactions";
import type { PipelineProviderRecovery } from "@orkestrator/protocol/pipeline-provider-recovery";
import { unreadPauseMessage, type ValidationUnreadError } from "../review/index.js";
import type { BuildPipelineContext } from "./context.js";
import type { BuildPipelineAgents } from "./service-agents.js";
import type { BuildPipelineRecovery } from "./service-recovery.js";
import { dropPendingProviderRecovery } from "./provider-recovery.js";
import { notePlanWait } from "./worker-plans.js";

export class BuildPipelineInteractions {
  constructor(
    private readonly ctx: BuildPipelineContext,
    private readonly agents: BuildPipelineAgents,
    private readonly recovery: BuildPipelineRecovery,
  ) {}

  async recordInteractionOutcome(
    pipeline: BuildPipeline,
    _session: PipelineSession,
    pending: PendingPipelineInteractionResolution,
    outcome: AgentInteractionOutcome,
    resolvedAt: number,
  ): Promise<void> {
    this.recovery.applyInteractionOutcome(pipeline, pending, outcome, resolvedAt);
    const inputSucceeded = pending.action === "decline-and-continue" && outcome === "auto-declined";
    await this.recovery.saveInteractionOutcome(pipeline, pending, outcome, resolvedAt);
    // The workflow outcome is durable from here. Advancing the journal is a
    // bookkeeping step that `finishDurablyRecordedInteractionJournalEntries`
    // repairs on the next start, so a transient journal write failure must not
    // convert a correctly resolved interaction into a failed build.
    await this.recovery.markInteractionWorkflowRecorded(pending, Date.now()).catch(() => undefined);
    logInteractionOutcome(
      pending,
      outcome,
      resolvedAt,
      inputSucceeded ? (pipeline.autoDeclineCount ?? 0) : 1,
    );
  }

  /**
   * Apply one unattended interaction per supervisor pass.
   *
   * Serialising provider work through the pipeline lock keeps a request off the
   * stdout/event loop and lets concurrent monitors converge on the journal
   * claim. Returning after one request also bounds each pass; the next tick
   * handles the next member of an authoritative snapshot.
   */
  async enforcePendingInteraction(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<boolean> {
    if (!provider.interactions) return false;
    const snapshot = await provider.interactions.listPendingInteractions(session.sdkSessionId);
    const journal = await this.ctx.storage.getAgentInteractionResolutionJournal();
    let pending = pipeline.pendingInteractionResolution;
    let journalEntry = pending
      ? journal.entries.find((entry) => entry.id === pending!.journalId)
      : undefined;

    if (pending && pending.sessionKey !== session.sessionKey) {
      throw new ProviderUnavailableError(
        "A pending interaction belongs to an inactive pipeline generation",
      );
    }

    if (!pending) {
      journalEntry = journal.entries.find(
        (entry) =>
          entry.claim.workflowType === "build-pipeline" &&
          entry.claim.workflowId === pipeline.id &&
          entry.claim.fence === session.sessionKey &&
          entry.state !== "workflow-recorded",
      );
      if (journalEntry) {
        const request = snapshot.requests.find((item) => item.id === journalEntry!.interactionId);
        const policyAction = agentInteractionPolicyAction(
          session.interactionPolicy ?? UNATTENDED_AGENT_INTERACTION_POLICY,
          journalEntry.kind,
        );
        pending = request
          ? interactionPresentation(
              request,
              session,
              journalEntry.id,
              journalEntry.claim.claimedAt,
              policyAction === "decline-and-continue" ? "decline-and-continue" : "deny-and-fail",
            )
          : this.recovery.recoveredPendingInteraction(journalEntry, session);
        pipeline.pendingInteractionResolution = pending;
        if (!(await this.recovery.savePendingInteractionResolution(pipeline, pending))) {
          return true;
        }
      }
    }

    if (!pending) {
      const policy = session.interactionPolicy ?? UNATTENDED_AGENT_INTERACTION_POLICY;
      const actionOf = (item: AgentInteractionRequest) =>
        agentInteractionPolicyAction(policy, item.kind);
      // A plan its coordinator may answer waits; anything beside it is refused as usual.
      const waiting = snapshot.requests.find((item) => actionOf(item) === "await-user");
      const mayWait = await notePlanWait(this.ctx, pipeline, provider, session, waiting);
      const request =
        snapshot.requests.find((item) => actionOf(item) !== "await-user") ??
        (mayWait ? undefined : waiting);
      if (!request) return false;
      const policyAction = actionOf(request);
      journalEntry = await this.recovery.claimInteraction(pipeline, session, request);
      if (journalEntry.state === "workflow-recorded") {
        throw new ProviderUnavailableError(
          "A terminal interaction unexpectedly reappeared at the provider",
        );
      }
      pending = interactionPresentation(
        request,
        session,
        journalEntry.id,
        journalEntry.claim.claimedAt,
        policyAction === "decline-and-continue" ? "decline-and-continue" : "deny-and-fail",
      );
      pipeline.pendingInteractionResolution = pending;
      if (!(await this.recovery.savePendingInteractionResolution(pipeline, pending))) {
        return true;
      }
    }

    journalEntry ??= (await this.ctx.storage.getAgentInteractionResolutionJournal()).entries.find(
      (entry) => entry.id === pending!.journalId,
    );
    if (!journalEntry) {
      // Journal retention drops entries outright once it saturates, so a
      // missing claim is expected rather than a transport problem. Throwing
      // `ProviderUnavailableError` here would route to `recordReconnect`, which
      // disposes the provider on every tick and eventually fails the build with
      // a bridge-unreachable message that has nothing to do with the cause.
      if (this.recovery.interactionOutcomeIsDurable(pipeline, pending)) {
        delete pipeline.pendingInteractionResolution;
        await this.recovery.saveInteractionOutcome(
          pipeline,
          pending,
          pending.action === "decline-and-continue" ? "auto-declined" : "denied",
          Date.now(),
        );
        return true;
      }
      // The claim is gone without evidence that the provider was ever
      // answered, so fail closed and visibly rather than leaving the agent
      // invisibly parked on a request nobody will resolve.
      await this.recordInteractionOutcome(pipeline, session, pending, "failed", Date.now());
      return true;
    }
    if (journalEntry.state === "workflow-recorded") {
      if (!this.recovery.interactionOutcomeIsDurable(pipeline, pending)) {
        // Journal pruning reclaims an over-age or over-capacity live claim as a
        // terminal stale record. That is not evidence that the provider was
        // answered, so surface a safe workflow failure instead of clearing the
        // pending envelope and letting the agent remain invisibly parked.
        await this.recordInteractionOutcome(
          pipeline,
          session,
          pending,
          "failed",
          Math.max(Date.now(), journalEntry.workflowRecordedAt ?? 0),
        );
        return true;
      }
      delete pipeline.pendingInteractionResolution;
      await this.recovery.saveInteractionOutcome(
        pipeline,
        pending,
        journalEntry.outcome!,
        journalEntry.providerResolvedAt!,
      );
      return true;
    }
    if (journalEntry.state === "provider-resolved") {
      await this.recordInteractionOutcome(
        pipeline,
        session,
        pending,
        journalEntry.outcome!,
        journalEntry.providerResolvedAt!,
      );
      return true;
    }

    const processingToken = await this.recovery.acquireInteractionProcessingLease(pending);
    // Another backend process owns the bounded provider-response window. Leave
    // the durable request parked; a later pass either observes its terminal
    // journal transition or steals the lease after expiry and reconciles first.
    if (!processingToken) return true;

    // Acquisition may have waited behind another backend. Re-read after the
    // lease fence so absence/reappearance is decided from current provider
    // state, not from the snapshot used to build the presentation.
    const resolutionSnapshot = await provider.interactions.listPendingInteractions(
      session.sdkSessionId,
    );
    const liveRequest = resolutionSnapshot.requests.find(
      (request) => request.id === pending!.interactionId,
    );
    let outcome: AgentInteractionOutcome;
    const resolvedAt = Date.now();
    if (!liveRequest) {
      // The crash boundary may be immediately after the provider accepted the
      // response. A full authoritative snapshot proving absence is sufficient
      // reconciliation; never re-dispatch an ambiguous response.
      outcome = pending.action === "decline-and-continue" ? "auto-declined" : "denied";
    } else {
      const applied = await provider.interactions.resolveInteraction(
        session.sdkSessionId,
        pending.interactionId,
        {
          version: AGENT_INTERACTION_CONTRACT_VERSION,
          interactionId: pending.interactionId,
          sessionId: session.sdkSessionId,
          action: pending.action === "decline-and-continue" ? "decline" : "deny",
          // The bridge stamped the request, and its clock may run ahead of ours.
          resolvedAt: Math.max(resolvedAt, liveRequest.createdAt),
        },
      );
      let terminal = applied.result === "applied";
      if (applied.result === "already-resolved" || applied.result === "stale") {
        const reconciled = await provider.interactions.listPendingInteractions(
          session.sdkSessionId,
        );
        terminal = !reconciled.requests.some((request) => request.id === pending!.interactionId);
      }
      outcome = terminal
        ? pending.action === "decline-and-continue"
          ? "auto-declined"
          : "denied"
        : "failed";
    }
    const recorded = await this.recovery.markInteractionProviderResolved(
      pending,
      outcome,
      resolvedAt,
      processingToken,
    );
    // A lease can be stolen only after its bounded expiry. If that happened
    // while this provider call was in flight, the current owner is responsible
    // for reconciling and recording the result; never write through its fence.
    if (!recorded) return true;
    await this.recordInteractionOutcome(pipeline, session, pending, outcome, resolvedAt);
    if (outcome !== "auto-declined") {
      // The terminal workflow failure is already durable. Stopping the turn is
      // best-effort cleanup; a failed abort cannot erase or downgrade the
      // fail-closed outcome the user will rehydrate.
      await provider.abort(session.sdkSessionId).catch(() => undefined);
    }
    return true;
  }

  /**
   * Fails the current stage. `consumeResult` names a workflow result the
   * failure answers: its consumption is staged in the same write that commits
   * the failure, and only then consumed, so a restart in between leaves a
   * failed stage with the outbox marker rather than a live stage whose only
   * result is gone.
   */
  async fail(
    pipelineId: string,
    error: unknown,
    options: {
      consumeResult?: { sessionId: string; resultKey: string };
      /** How often the step went on by itself, and what it waits for now. */
      providerRecovery?: PipelineProviderRecovery;
      /** The step's prompt was refused before it was sent; a step that goes on sends it. */
      keepPromptAttempt?: boolean;
    } = {},
  ): Promise<void> {
    const record = await this.ctx.storage.getBuildPipeline(pipelineId);
    if (!record || !isBuildPipeline(record.snapshot)) return;
    const pipeline = record.snapshot;
    if (!isActiveBuildPhase(pipeline.phase)) return;
    pipeline.backendRevision = record.revision;
    const abortErrors = await this.agents.abandonReviewFanout(pipeline, "error");
    pipeline.error = abortErrors.length
      ? `${errorMessage(error)} Stopping every review agent could not be confirmed: ${abortErrors.map(errorMessage).join("; ")}`
      : errorMessage(error);
    const preSessionFailure = error instanceof PreSessionStageStartError;
    const failedSession = preSessionFailure
      ? undefined
      : pipeline.phase === "reviewing" && pipeline.reviewFanout
        ? pipeline.sessions.find(
            (session) => session.sessionKey === pipeline.reviewFanout?.consolidation?.sessionKey,
          )
        : sessionForCurrentPhase(pipeline);
    // Before preparation owns a session, an adopted Build retries from its
    // setup handoff, which decides again between review and package
    // preparation, rather than from the phase it was entering.
    const adoptedBootstrap =
      (pipeline.phase === "starting-environment" || pipeline.phase === "waiting-for-setup") &&
      pipeline.sessions.some((session) => session.adoptedFromTabId);
    pipeline.failureContext = {
      phase:
        preSessionFailure && !adoptedBootstrap
          ? error.phase
          : (pipeline.phase as ResumableBuildPhase),
      kind: "stage-transition",
      sessionId: failedSession?.sdkSessionId,
    };
    if (failedSession && !failedSession.adoptedFromTabId) {
      settlePipelineSessionActivity(failedSession);
      failedSession.status = "error";
      failedSession.error = boundedPipelineSessionError(pipeline.error);
    }
    pipeline.phase = "failed";
    if (options.providerRecovery) pipeline.providerRecovery = options.providerRecovery;
    else dropPendingProviderRecovery(pipeline);
    if (!options.keepPromptAttempt) delete pipeline.pendingPromptAttempt;
    delete pipeline.stageRetryRequested;
    delete pipeline.stallWarning;
    delete pipeline.planWaiting;
    this.ctx.provisioningPrompts.delete(pipeline.id);
    this.ctx.lastProviderAgent.delete(pipeline.id);
    const consumed = options.consumeResult;
    const consumedSession = consumed
      ? pipeline.sessions.find((session) => session.sdkSessionId === consumed.sessionId)
      : undefined;
    if (consumed && consumedSession) {
      this.ctx.stageWorkflowResultConsumption(pipeline, consumedSession, consumed.resultKey);
    }
    await this.ctx.save(pipeline, record.revision);
    if (consumed && consumedSession) {
      await this.ctx.consumeWorkflowResult(pipeline, consumedSession, consumed.resultKey);
    }
    await this.recovery.reconcileTerminalState(pipeline);
  }

  /**
   * Pauses a build whose tests could not be asked about up to the limit. The run
   * is left alone, as it may still be working: Resume goes on with it, and with
   * every result it has.
   */
  async pauseUnread(pipelineId: string, error: ValidationUnreadError): Promise<void> {
    const record = await this.ctx.storage.getBuildPipeline(pipelineId);
    if (!record || !isBuildPipeline(record.snapshot)) return;
    const pipeline = record.snapshot;
    const phase = resumablePhase(pipeline.phase);
    if (!phase || pipeline.validationRun?.id !== error.run.id) return;
    pipeline.backendRevision = record.revision;
    pipeline.validationRun = error.run;
    pipeline.pausedFromPhase = phase;
    pipeline.phase = "paused";
    pipeline.pauseCause = "supervisor";
    pipeline.error = unreadPauseMessage(error.message);
    delete pipeline.stallWarning;
    await this.ctx.save(pipeline, record.revision);
  }

  async recordReconnect(pipelineId: string, error: ProviderUnavailableError): Promise<void> {
    const record = await this.ctx.storage.getBuildPipeline(pipelineId);
    if (!record || !isBuildPipeline(record.snapshot)) return;
    const pipeline = record.snapshot;
    const phase = resumablePhase(pipeline.phase);
    if (!phase) return;
    // Evict the harness that actually failed. The stored snapshot cannot answer
    // that on its own: a stage transition resolves the next step's provider
    // before it records that step's session, so a `createSession` failure on the
    // review harness would look like a failure on the build harness here — and
    // dropping the healthy one would leave the unreachable one cached forever.
    const session = sessionForCurrentPhase(pipeline);
    const agent =
      this.ctx.lastProviderAgent.get(pipelineId) ??
      (session ? sessionAgent(pipeline, session) : pipeline.agentType);
    const providerKey = `${pipeline.environmentId}:${agent}`;
    const provider = this.ctx.providers.get(providerKey);
    this.ctx.providers.delete(providerKey);
    await provider?.dispose?.();
    // Only an attempt for this same harness carries its start time forward. A
    // different harness failing is a new outage and gets its own deadline,
    // rather than inheriting an elapsed time it did not accumulate.
    const previous = pipeline.reconnectAttempt;
    const continues =
      previous !== undefined && (previous.agent === undefined || previous.agent === agent);
    const startedAt = (continues ? previous.startedAt : undefined) ?? new Date().toISOString();
    const elapsed = elapsedSince(startedAt);
    if (elapsed !== null && elapsed >= this.ctx.reconnectDeadlineMs) {
      // Retrying forever is indistinguishable from working, from the outside.
      // Once the bridge has stayed unreachable past the deadline, say so rather
      // than leaving the user watching a stage that will never advance.
      await this.fail(
        pipelineId,
        new Error(
          `${agent} stayed unreachable for ${Math.round(elapsed / 1000)}s: ${error.message}`,
        ),
      );
      return;
    }
    pipeline.backendRevision = record.revision;
    pipeline.reconnectAttempt = {
      id: (continues ? previous.id : undefined) ?? randomUUID(),
      phase,
      kind: "stage-transition",
      // Only when this harness owns the current session. A stage transition
      // fails before its own session exists, and naming the previous stage's
      // session there would point recovery at a session on a healthy bridge.
      sessionId:
        session && sessionAgent(pipeline, session) === agent ? session.sdkSessionId : undefined,
      startedAt,
      agent,
    };
    pipeline.error = `Reconnecting to ${agent}: ${error.message}`;
    await this.ctx.save(pipeline, record.revision);
  }
}
