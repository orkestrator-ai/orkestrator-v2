import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown } from "lucide-react";
import { isSupersededPipelineSession, isTestStep } from "@orkestrator/protocol/build-pipeline";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { useNodeScope } from "@/lib/node-scope/providers";
import { type BuildPipeline, type PipelineSession } from "@/stores/buildPipelineStore";
import {
  hydrateBuildPipeline,
  isBuildPipelineTranscriptStale,
  isBuildPipelineTranscriptUnavailable,
  watchBuildPipelineTranscript,
} from "@/lib/build-pipeline-persistence";
import {
  hideMachineOutputText,
  hideReviewPackagePlanText,
  REVIEW_PACKAGE_PLAN_ROOT_KEYS,
  showOnlyFinalStructuredReviewMessage,
  finalTranscriptPayload,
  showOnlyFinalVerificationMessage,
} from "@orkestrator/protocol/structured-review-transcript";
import { useVirtuosoScrollState } from "@/hooks";
import { useScrollOffsetAcrossHide } from "@/hooks/useScrollOffsetAcrossHide";
import { COMPOSE_COLUMN_CLASS_NAME } from "@/components/chat/NativeComposeBar";
import { COMPOSE_DOCK_GROUND_CLASS_NAME } from "@/components/chat/NativeComposeDock";
import { cn } from "@/lib/utils";
import { NativeMessage } from "@/components/chat/NativeMessage";
import { AgentTurnStatusRow, agentTurnActivityStatus } from "@/components/chat/AgentTurnStatusRow";
import { BackgroundTaskChildrenContext } from "@/components/chat/NativeMessage.shared";
import {
  useBackgroundTaskRows,
  useClaudeBackgroundTaskDecorator,
} from "@/hooks/useAgentBackgroundTasks";
import { TranscriptSignInOwnerContext } from "@/components/chat/transcript-sign-in-owner";
import { PipelineSignInCard, type PipelineSignInCardProps } from "./PipelineSignInCard";
import { stepSignInNeed } from "./pipeline-sign-in";
import {
  VirtualizedMessageList,
  type FindSupplement,
} from "@/components/chat/VirtualizedMessageList";
import { getNativeMessageSearchText } from "@/components/chat/native-message-search";
import {
  coalesceAdjacentToolMessages,
  type CoalescedRowAliases,
  findPreviousNativeMessage,
} from "@/lib/chat/native-message-adapters";
import { isLiveBackgroundTask } from "@/lib/chat/background-task-records";
import { pinNativeAgentParts } from "@/lib/chat/native-agent-pinning";
import { withPlanDecisionRows } from "@/lib/chat/plan-decision-rows";
import { findNativeAgentAdapter } from "@/components/native-agent/adapter";
import { StructuredReviewReportView } from "@/components/review/StructuredReviewReportView";
import { INSPECTOR_SPLIT_MIN_WIDTH_PX } from "@/components/review/MultiReviewInspectorViews";
import { useWidthAtLeast } from "@/hooks/useWidthAtLeast";
import { PipelineMessageComposer, usePipelineMessageComposer } from "./PipelineMessageComposer";
import {
  PipelineVerificationReport,
  sessionVerificationReport,
  verificationReportSearchText,
} from "./PipelineVerificationReport";
import { toPipelineTranscriptRows } from "./pipeline-transcript";
import { useWorkflowTranscriptArtifacts } from "@/hooks/useWorkflowTranscriptArtifacts";
import { reviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { RichTranscriptScopeContext } from "@/lib/chat/rich-identity";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("web.build-pipeline");

/**
 * The stage that owns the structured review report.
 *
 * The report belongs to the review turn that produced it, so it is shown there
 * and nowhere else — appending it to whichever stage is on screen makes every
 * stage look as though it had reviewed the work. `structuredRequestId` is the
 * durable link; the newest review session is the fallback for a pipeline
 * persisted before that field existed.
 */
export function reviewReportSession(pipeline: BuildPipeline): PipelineSession | undefined {
  if (!pipeline.structuredReview) return undefined;
  const requestId = pipeline.structuredReviewRequestId;
  const linked = requestId
    ? pipeline.sessions.find((session) => session.structuredRequestId === requestId)
    : undefined;
  // A rewind's superseded passes never own the live report.
  const live = pipeline.sessions.filter((session) => !isSupersededPipelineSession(session));
  return (
    linked ??
    [...live].reverse().find((session) => session.reviewReport !== undefined) ??
    [...live].reverse().find((session) => session.phase === "review")
  );
}

/**
 * Whether the pipeline's own bookkeeping confirms a legacy session's structured
 * result was accepted.
 *
 * `structuredResultStatus` predates old snapshots, so an idle stage the
 * pipeline has advanced past is the only pointer — but it is not enough on its
 * own: a retry or cancellation can advance the pipeline past a stage whose
 * result was never accepted, and revealing that stage's last provisional
 * payload would look like a real verdict. The report and verdict fields are
 * exactly the record of an accepted outcome, and a retry clears both, so their
 * presence is that confirmation.
 */
function hasAcceptedResultEvidence(session: PipelineSession, pipeline: BuildPipeline): boolean {
  if (session.phase === "review") return pipeline.structuredReview !== undefined;
  if (session.phase === "verify")
    return (
      session.verificationResult !== undefined ||
      (!isSupersededPipelineSession(session) && pipeline.verificationResult !== undefined)
    );
  return false;
}

/**
 * Session copies are current while the fan-out is live or while its accepted
 * consolidated report still belongs to the pipeline. A retry clears both;
 * older snapshots may still carry the new session field, so do not present
 * those discarded copies as current reports.
 */
export function sessionReviewReport(pipeline: BuildPipeline, session: PipelineSession) {
  const current = Boolean(
    !pipeline.reviewRetryRequested && (pipeline.reviewFanout || pipeline.structuredReview),
  );
  const owner = reviewReportSession(pipeline);
  return (
    (current ? session.reviewReport : undefined) ??
    (owner && owner.sessionKey === session.sessionKey ? pipeline.structuredReview : undefined)
  );
}

/** Whether the pipeline takes a message for its current stage now. */
export function pipelineAcceptsMessages(pipeline: BuildPipeline): boolean {
  return (
    pipeline.phase !== "complete" &&
    pipeline.phase !== "failed" &&
    // No agent works in the Test step, so a message would wait for nobody.
    !isTestStep(pipeline) &&
    !(
      (pipeline.reviewers?.length ?? 0) > 1 &&
      (pipeline.phase === "reviewing" ||
        (pipeline.phase === "paused" && pipeline.pausedFromPhase === "reviewing"))
    )
  );
}

interface PipelineSessionTranscriptProps {
  pipeline: BuildPipeline;
  /** The session to show; the last one shown stays mounted while it is unset. */
  session: PipelineSession | undefined;
  /** Shown, as opposed to kept mounted behind another inspector view. */
  visible: boolean;
  isActive: boolean;
  ownsGlobalShortcuts: boolean;
  environmentId: string;
  containerId: string | undefined;
  /** This session is the one the pipeline is running, and takes messages. */
  composer: boolean;
  /**
   * The control that retries this stage, when the pipeline offers one. A
   * stage Claude refused for want of a login then shows its sign-in card,
   * and a sign-in made there retries the stage.
   */
  retryAfterSignIn?: PipelineSignInCardProps["retry"];
  reviewerFailure?: { error?: string; completedAt?: string };
}

/**
 * One stage's whole transcript, as the native agent tabs render it: the same
 * message renderer, virtualization, in-transcript find and follow-the-tail
 * behaviour, the report the stage filed, and — when the pipeline is running
 * this stage — the message box.
 *
 * The pipeline record references stage transcripts rather than embedding
 * them; the shown stage's committed body is fetched when this renderer does
 * not hold it at that revision.
 */
export function PipelineSessionTranscript({
  pipeline,
  session: requested,
  visible,
  isActive,
  ownsGlobalShortcuts,
  environmentId,
  containerId,
  composer,
  retryAfterSignIn,
  reviewerFailure,
}: PipelineSessionTranscriptProps) {
  // Keeping the last session while another view is shown keeps the list, and
  // the reader's place in it, rather than emptying and remounting it.
  const [keptKey, setKeptKey] = useState(requested?.sessionKey);
  if (requested && requested.sessionKey !== keptKey) setKeptKey(requested.sessionKey);
  const session =
    requested ?? pipeline.sessions.find((candidate) => candidate.sessionKey === keptKey);
  // Stands in for messages that carry no time of their own when the stage has
  // no start time either; fixed so their rows do not drift on every update.
  const [transcriptFallbackCreatedAt] = useState(() => new Date().toISOString());
  const { isAtBottom, scrollToBottom, virtuosoRef, scrollProps } = useVirtuosoScrollState({
    isActive,
    // Another node in the same tab (Ticket, a Tests view) only hides this
    // transcript; coming back from it keeps the reader's place
    // (docs/architecture/transcript-scroll.md, "Activation and persistence").
    visible,
    // One list serves every stage: returning from the Ticket to a different
    // stage opens that stage at its newest message, not at the old offset.
    viewKey: session?.sessionKey,
    persistKey: `build-pipeline:${pipeline.id}`,
    environmentId,
    // A build runs unattended, so returning to the tab should show what the
    // pipeline is doing now rather than where the transcript was left: the
    // documented exception to returning readers to their place.
    activation: "latest",
  });

  // The node the pipeline is on (plan item 3011).
  const nodeScope = useNodeScope();
  const transcriptStale = isBuildPipelineTranscriptStale(session);
  const transcriptUnavailable = isBuildPipelineTranscriptUnavailable(session);
  const transcriptRequestRef = useRef<string | null>(null);
  const transcriptRetryAttemptRef = useRef(0);
  const transcriptRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [transcriptRetryTick, setTranscriptRetryTick] = useState(0);
  const sessionKey = session?.sessionKey;
  const messageRevision = session?.messageRevision ?? 0;
  const loadedCount = session?.messages?.length ?? -1;
  // While on screen, change events patch this session's body in the same read.
  useEffect(() => {
    if (!isActive || !visible || !sessionKey) return;
    return watchBuildPipelineTranscript(pipeline.id, sessionKey, nodeScope);
  }, [pipeline.id, isActive, visible, sessionKey, nodeScope]);
  // Once per revision, so an unreadable transcript is reported rather than
  // re-requested on every render; failures back off to at most ten seconds.
  useEffect(() => {
    if (!isActive || !visible || !transcriptStale || !sessionKey) return;
    const request = `${pipeline.id}\0${sessionKey}\0${messageRevision}\0${loadedCount}`;
    if (transcriptRequestRef.current === request) return;
    transcriptRequestRef.current = request;
    void hydrateBuildPipeline(
      pipeline.id,
      undefined,
      { transcripts: true, prioritySessionKey: sessionKey },
      nodeScope,
    )
      .then(() => {
        if (transcriptRequestRef.current !== request) return;
        transcriptRetryAttemptRef.current = 0;
        if (transcriptRetryTimerRef.current) clearTimeout(transcriptRetryTimerRef.current);
        transcriptRetryTimerRef.current = null;
      })
      .catch((error) => {
        if (transcriptRequestRef.current !== request) return;
        transcriptRequestRef.current = null;
        log.warn("transcript.load-failed", {
          pipelineId: pipeline.id,
          error: formatLogError(error),
        });
        const delay = Math.min(250 * 2 ** transcriptRetryAttemptRef.current, 10_000);
        transcriptRetryAttemptRef.current += 1;
        transcriptRetryTimerRef.current = setTimeout(() => {
          transcriptRetryTimerRef.current = null;
          setTranscriptRetryTick((tick) => tick + 1);
        }, delay);
      });
  }, [
    pipeline.id,
    isActive,
    visible,
    loadedCount,
    messageRevision,
    sessionKey,
    transcriptStale,
    transcriptRetryTick,
    nodeScope,
  ]);
  useEffect(
    () => () => {
      if (transcriptRetryTimerRef.current) clearTimeout(transcriptRetryTimerRef.current);
    },
    [],
  );

  const reportOwner = useMemo(() => reviewReportSession(pipeline), [pipeline]);
  const ownsCurrentReviewReport = Boolean(
    pipeline.structuredReview && session && reportOwner?.sessionKey === session.sessionKey,
  );
  const reviewReport = session ? sessionReviewReport(pipeline, session) : undefined;
  const savedVerificationReport = session
    ? sessionVerificationReport(pipeline, session)
    : undefined;
  const hasReport = Boolean(reviewReport || savedVerificationReport);
  const sessionIndex = session ? pipeline.sessions.indexOf(session) : -1;
  // New snapshots state this authority explicitly. For old persisted builds,
  // an idle stage the pipeline has advanced past is the closest evidence, and
  // only when the pipeline's own accepted-result bookkeeping confirms it.
  const structuredResultAccepted = Boolean(
    session?.structuredResultStatus === "accepted" ||
    (session?.structuredResultStatus === undefined &&
      session?.status === "idle" &&
      sessionIndex >= 0 &&
      sessionIndex < pipeline.currentSessionIndex &&
      hasAcceptedResultEvidence(session, pipeline)),
  );
  // Only fall back to the transcript payload when there is no saved report.
  // Verify's accepted outcome can include checks absent from the model's answer.
  const showFinalPayload = !hasReport && structuredResultAccepted;
  // The harness this session actually ran on, not the pipeline's build agent:
  // steps may choose different harnesses, and decoding a Codex transcript
  // through the Claude adapter silently drops its subagent and tool-group parts.
  // Snapshots written before per-step harnesses carry no session agent.
  const agentType = session?.agent ?? pipeline.agentType;
  /*
   * What the agent is doing beyond its transcript, drawn as the interactive
   * tab draws it (`useAgentBackgroundTasks`): the supervisor keeps the
   * provider's task snapshot on the session. A turn that ended while its
   * background work runs on is settled, as the tab's snapshot would say.
   */
  const pipelineActive = !["paused", "complete", "failed"].includes(pipeline.phase);
  const sessionLive = pipelineActive && session?.status === "running";
  const recordedTasks = session?.activity?.backgroundTasks;
  // Older snapshots and unconfirmed aborts can still carry live task states.
  const backgroundTasks = useMemo(
    () =>
      sessionLive
        ? recordedTasks
        : recordedTasks?.filter((task) => !isLiveBackgroundTask(task.status)),
    [recordedTasks, sessionLive],
  );
  const turnStartedAt = session?.turnStartedAt ? Date.parse(session.turnStartedAt) : NaN;
  const decorateClaude = useClaudeBackgroundTaskDecorator(agentType, backgroundTasks, {
    turnSettled: !sessionLive || session?.awaitingBackgroundWork === true,
    turnStartedAt: Number.isFinite(turnStartedAt) ? turnStartedAt : undefined,
  });
  const transcript = useMemo(
    () =>
      agentType
        ? toPipelineTranscriptRows(
            session?.messages,
            agentType,
            session?.startedAt ?? transcriptFallbackCreatedAt,
            session?.interactionTranscript,
            { decorateClaude },
          )
        : [],
    [
      agentType,
      decorateClaude,
      session?.messages,
      session?.startedAt,
      session?.interactionTranscript,
      transcriptFallbackCreatedAt,
    ],
  );
  const stageRows = useMemo(() => {
    if (!agentType) return [];
    if (session?.phase === "package-preparation") {
      return hideMachineOutputText(transcript, {
        stripTrailingPayload: true,
        trailingPayloadRootKeys: REVIEW_PACKAGE_PLAN_ROOT_KEYS,
      });
    }
    if (session?.phase === "build" || session?.phase === "rework") {
      return hideReviewPackagePlanText(transcript);
    }
    if (session?.phase === "review") {
      // Two passes, as in the Multi Review reviewer view. The first decides
      // the fate of reports that validate; the second removes what is left —
      // the half-written drafts a provider streams into the text channel
      // while composing its answer.
      return hideMachineOutputText(
        showOnlyFinalStructuredReviewMessage(transcript, showFinalPayload),
        // A report the first pass retained as authoritative must survive the
        // second, which cannot tell an accepted result from a draft by shape.
        { retainPayloadKind: "structured-review" },
      );
    }
    if (session?.phase === "verify") {
      return hideMachineOutputText(showOnlyFinalVerificationMessage(transcript, showFinalPayload), {
        retainPayloadKind: "verification",
      });
    }
    return transcript;
  }, [agentType, session?.phase, showFinalPayload, transcript]);
  // A saved verdict without its feedback takes the reason from the accepted
  // answer itself. The saved verdict stays authoritative, and a provisional
  // answer is never read.
  const recoverReason =
    savedVerificationReport !== undefined &&
    savedVerificationReport.feedback === undefined &&
    structuredResultAccepted;
  const recoveredReason = useMemo(() => {
    if (!recoverReason) return undefined;
    const payload = finalTranscriptPayload(transcript, "verification");
    return payload?.kind === "verification" ? payload.verdict.rationale : undefined;
  }, [recoverReason, transcript]);
  const verificationReport =
    savedVerificationReport && recoveredReason !== undefined
      ? { ...savedVerificationReport, feedback: recoveredReason }
      : savedVerificationReport;
  // Find searches the report too: it replaced the accepted answer in the
  // transcript, and the reader expects to find what it says.
  const reportRef = useRef<HTMLElement>(null);
  const reportSearchText = verificationReport
    ? verificationReportSearchText(verificationReport, pipeline.taskSnapshot)
    : null;
  const findSupplement = useMemo<FindSupplement | null>(
    () => (reportSearchText === null ? null : { text: reportSearchText, root: reportRef }),
    [reportSearchText],
  );
  // Records are parsed afresh on every read, so a coalesced run's surviving id
  // is remembered by member id here. Merged after the rows above are hidden, so
  // tool runs either side of a withheld document become one block.
  const [coalescedAliases] = useState<CoalescedRowAliases>(() => new Map());
  const coalescedRows = useMemo(
    () => coalesceAdjacentToolMessages(stageRows, coalescedAliases),
    [coalescedAliases, stageRows],
  );
  // A card for each task the transcript has no row for, and each agent's own
  // tasks listed under its card.
  const { messages: taskTranscript, childBackgroundTasks } = useBackgroundTaskRows(
    coalescedRows,
    backgroundTasks,
    true,
  );
  /*
   * The stage session's own key owns what its agent publishes, in the
   * pipeline's environment; a replaced provider session is a new generation.
   */
  const stageProviderSessionId = session?.sdkSessionId;
  const stageConversation = useMemo(
    () =>
      sessionKey
        ? {
            environmentId: pipeline.environmentId,
            conversationKey: sessionKey,
            generation: stageProviderSessionId ?? sessionKey,
          }
        : null,
    [pipeline.environmentId, stageProviderSessionId, sessionKey],
  );
  const { scope, messages: transcriptWithArtifacts } = useWorkflowTranscriptArtifacts(
    stageConversation,
    taskTranscript,
    { canLoadEarlier: false },
  );
  // Pin after inserting publications so running cards stay beside the wait
  // status. Only provider transcript rows can anchor a settled card.
  const messages = useMemo(
    () =>
      withPlanDecisionRows(
        pinNativeAgentParts(transcriptWithArtifacts, coalescedRows),
        session?.planDecisions,
      ),
    [transcriptWithArtifacts, coalescedRows, session?.planDecisions],
  );

  const displayedAgent = session?.agent ?? pipeline.agentType;
  const agentLabel = findNativeAgentAdapter(displayedAgent)?.label ?? displayedAgent;
  const showThinking = visible && sessionLive;
  const composerState = usePipelineMessageComposer({
    pipeline,
    session,
    agent: displayedAgent,
    agentLabel,
  });

  const failureSessionId = pipeline.failureContext?.sessionId;
  const ownsPipelineError =
    pipeline.phase === "failed" &&
    (failureSessionId
      ? session?.sdkSessionId === failureSessionId
      : session === currentStageSession(pipeline) && !reviewerFailure);
  const ownedError = reviewerFailure?.error ?? session?.error;
  const failureAt = reviewerFailure?.completedAt ?? session?.completedAt;
  const canRetrySignIn = retryAfterSignIn !== undefined;
  const signInNeed = useMemo(
    () =>
      visible &&
      canRetrySignIn &&
      session &&
      session.status !== "running" &&
      !isSupersededPipelineSession(session)
        ? stepSignInNeed(
            session.messages ?? [],
            displayedAgent,
            ownedError ?? (ownsPipelineError ? pipeline.error : undefined),
            failureAt,
            ownedError !== undefined,
          )
        : undefined,
    [
      visible,
      canRetrySignIn,
      session,
      displayedAgent,
      ownedError,
      ownsPipelineError,
      pipeline.error,
      failureAt,
    ],
  );
  const signInCard =
    signInNeed && session && retryAfterSignIn ? (
      <PipelineSignInCard
        key={JSON.stringify([
          nodeScope.nodeId,
          pipeline.id,
          session.sessionKey,
          session.sdkSessionId,
          session.turnStartedAt,
          signInNeed.rowId,
          signInNeed.failureAt,
          failureAt,
          signInNeed.rowId ? undefined : signInNeed.text,
        ])}
        platform={displayedAgent}
        environmentId={pipeline.environmentId}
        sessionKey={session.sessionKey}
        containerId={containerId}
        need={signInNeed}
        retry={retryAfterSignIn}
      />
    ) : null;

  // A wide inspector shows the report beside the transcript rather than under
  // its last message, so both can be read at once.
  const [measureRef, wide] = useWidthAtLeast<HTMLDivElement>(INSPECTOR_SPLIT_MIN_WIDTH_PX);
  const reportBeside = wide && hasReport;
  const reportClass = reportBeside ? undefined : "mx-auto max-w-3xl";
  const reportView = verificationReport ? (
    <PipelineVerificationReport
      ref={reportRef}
      report={verificationReport}
      snapshot={pipeline.taskSnapshot}
      className={reportClass}
    />
  ) : reviewReport ? (
    <StructuredReviewReportView
      className={reportClass}
      report={reviewReport}
      heading={
        (pipeline.reviewers?.length ?? 0) > 1
          ? ownsCurrentReviewReport
            ? "Consolidated Multi Review"
            : "Reviewer report"
          : undefined
      }
      collapsibleSections
      sectionExpansionKey={`build-pipeline/${pipeline.id}/${session?.sessionKey ?? "review"}/report-section`}
      showRawJson={false}
      testCoverage={reviewTestCoverageMode(session?.reviewTestCoverage)}
    />
  ) : null;
  const showReportBelow = visible && hasReport && !wide;
  return (
    <div
      ref={measureRef}
      hidden={!visible}
      aria-hidden={!visible}
      className={cn("flex min-h-0 min-w-0 flex-1 gap-4", !visible && "hidden")}
    >
      {/* Always this column, so the list and the reader's place in it survive
        the report moving beside it or back underneath. */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="@container relative flex min-h-0 min-w-0 flex-1 flex-col">
          <RichTranscriptScopeContext.Provider value={scope}>
            <BackgroundTaskChildrenContext.Provider value={childBackgroundTasks}>
              <TranscriptSignInOwnerContext.Provider
                value={signInCard ? signInNeed?.rowId : undefined}
              >
                <VirtualizedMessageList
                  messages={messages}
                  computeItemKey={(_index, message) => message.id}
                  resolvePreviousMessage={findPreviousNativeMessage}
                  renderMessage={(_index, message, previous) => (
                    <NativeMessage
                      message={message}
                      previousMessage={previous}
                      assistantLabel={agentLabel}
                      containerId={containerId}
                      agentExpansionScope={environmentId}
                      platform={isAgentPlatform(displayedAgent) ? displayedAgent : undefined}
                    />
                  )}
                  emptyState={
                    <div className="py-12 text-center text-sm text-muted-foreground">
                      {!session
                        ? "Waiting for the backend to start a build stage."
                        : transcriptUnavailable
                          ? "The stored transcript for this stage could not be read."
                          : transcriptStale && session.messages === undefined
                            ? "Loading this stage's transcript…"
                            : session.status === "running"
                              ? "This stage is running. Its authoritative transcript will appear here as it is synchronized."
                              : "No text transcript was produced for this stage."}
                    </div>
                  }
                  header={
                    (session?.transcript && !session.transcript.complete) ||
                    session?.transcriptCheckpointError ? (
                      <div className="px-3 py-2 text-center text-[11px] text-muted-foreground @sm:px-6">
                        {session.transcript && !session.transcript.complete ? (
                          <p>
                            {session.transcript.omittedMessages ?? "Some"}{" "}
                            {session.transcript.omittedMessages === 1
                              ? "message was"
                              : "messages were"}{" "}
                            not kept in the stored transcript because of its size limit.
                          </p>
                        ) : null}
                        {session.transcriptCheckpointError ? (
                          <p>The newest messages of this stage could not be stored yet.</p>
                        ) : null}
                      </div>
                    ) : undefined
                  }
                  footer={
                    showReportBelow || showThinking || signInCard ? (
                      <>
                        {signInCard}
                        {showReportBelow ? (
                          <div className="px-3 py-3 @sm:px-6">{reportView}</div>
                        ) : null}
                        {showThinking ? (
                          <AgentTurnStatusRow
                            agentLabel={agentLabel}
                            statusLabel={
                              session?.awaitingBackgroundWork ? (
                                <span role="status" className="agent-thinking-shimmer text-xs">
                                  {agentLabel} is waiting on background work…
                                </span>
                              ) : (
                                agentTurnActivityStatus(agentLabel, session?.activity?.turn)
                              )
                            }
                            // The model turn's clock; a background wait has no turn to time.
                            elapsedStartedAt={
                              session?.awaitingBackgroundWork || !Number.isFinite(turnStartedAt)
                                ? undefined
                                : turnStartedAt
                            }
                          />
                        ) : null}
                      </>
                    ) : undefined
                  }
                  scrollProps={scrollProps}
                  virtuosoRef={virtuosoRef}
                  find={{
                    isActive: ownsGlobalShortcuts && visible,
                    getSearchText: getNativeMessageSearchText,
                    supplement: findSupplement,
                  }}
                />
              </TranscriptSignInOwnerContext.Provider>
            </BackgroundTaskChildrenContext.Provider>
          </RichTranscriptScopeContext.Provider>
        </div>
        {visible && (composer || !isAtBottom) && (
          <div
            className={cn(
              "relative isolate shrink-0 px-2 pt-2 pb-4 sm:px-4",
              COMPOSE_DOCK_GROUND_CLASS_NAME,
            )}
          >
            {!isAtBottom && (
              <div className={cn(COMPOSE_COLUMN_CLASS_NAME, "mb-1 flex justify-end")}>
                <button
                  type="button"
                  onClick={scrollToBottom}
                  className="flex shrink-0 items-center gap-1.5 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 shadow-sm transition-colors hover:bg-zinc-700"
                  aria-label="Scroll to bottom of transcript"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                  <span>Scroll down</span>
                </button>
              </div>
            )}
            {composer && <PipelineMessageComposer state={composerState} />}
          </div>
        )}
      </div>
      {reportBeside ? <ReportBeside key={sessionKey}>{reportView}</ReportBeside> : null}
    </div>
  );
}

/** The session the pipeline is on, unless it has been superseded. */
function currentStageSession(pipeline: BuildPipeline): PipelineSession | undefined {
  const session = pipeline.sessions[pipeline.currentSessionIndex];
  return session && !isSupersededPipelineSession(session) ? session : undefined;
}

/**
 * The stage report in its own column beside the transcript. It scrolls on
 * its own and takes the transcript's height, never adding its own: a long
 * report must not grow the inspector past the window.
 */
function ReportBeside({ children }: { children: ReactNode }) {
  const scrollRef = useRef<HTMLElement>(null);
  useScrollOffsetAcrossHide(scrollRef);
  return (
    <div className="relative min-w-0 flex-1">
      <section
        ref={scrollRef}
        aria-label="Report"
        tabIndex={0}
        data-testid="pipeline-report-beside"
        className="absolute inset-0 overflow-y-auto overscroll-contain rounded-lg pb-4 focus-hairline"
      >
        {children}
      </section>
    </div>
  );
}
