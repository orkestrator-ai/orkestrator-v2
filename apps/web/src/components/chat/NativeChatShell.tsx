import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import type { AgentInteractionRequest } from "@orkestrator/protocol/agent-interactions";
import { CoordinatorActionsPanel } from "@/components/projects/CoordinatorActionsPanel";
import {
  applyCoordinatorActionMarks,
  coordinatorActionCards,
  redundantCoordinatorActionMarks,
  visibleCoordinatorCards,
  type CoordinatorActionCard,
} from "@/components/projects/coordinator-action-cards";
import {
  Children,
  useContext,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { VirtuosoHandle } from "react-virtuoso";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { AlertCircle, ArrowDown, History, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { SessionRefreshShimmer } from "@/components/chat/SessionRefreshShimmer";
import { AgentPlatformIcon } from "@/components/icons/AgentIcons";
import { NativeComposeDock } from "@/components/chat/NativeComposeDock";
import {
  VirtualizedMessageList,
  type TranscriptListScrollProps,
} from "@/components/chat/VirtualizedMessageList";
import type { NativeMessageProps } from "@/components/chat/NativeMessage.shared";
import { ConversationPreviewContext, type PreviewRow } from "./ConversationBoundary";
import { MessageRenderBoundary, messageRenderResetKey } from "./MessageRenderBoundary";
import { userPromptPresentation } from "@/lib/chat/user-prompt-display";
import { NativeMessage } from "@/components/chat/NativeMessage";
import { TranscriptPromptNavigator } from "@/components/chat/TranscriptPromptNavigator";
import { useChatColumnShiftStyle } from "@/components/chat/chat-column-shift";
import { getNativeMessageSearchText } from "@/components/chat/native-message-search";
import { WritingMessageContext } from "@/lib/chat/rich-identity";
import { formatElapsed } from "@/lib/format-elapsed";
import { AgentTurnStatusRow } from "@/components/chat/AgentTurnStatusRow";
import type { NativeMessage as NativeMessageType } from "@/lib/chat/native-message-types";
import {
  isNativeInlineErrorMessageId,
  type NativeAgentAsyncQuestionResponse,
  type NativeAgentToolDetails,
} from "@orkestrator/protocol/native-agent";
import { findPreviousNativeMessage } from "@/lib/chat/native-message-adapters";
import type { TranscriptAnnotation } from "@/lib/chat/transcript-annotations";
import type { ConversationTargetHighlight } from "@/lib/transcript-scroll/conversation-target-highlight";

// The recovery view must work without the rich renderers, tool payloads,
// or interactive controls. Keep the same prompt filtering as a text bubble.
// Inline error rows are assistant-shaped but carry provider diagnostics that
// the live view collapses into a failure alert; the fallback labels every
// non-user row as a reply, so it leaves them out rather than print them as one.
function recentText(messages: readonly NativeMessageType[]): PreviewRow[] {
  const rows: PreviewRow[] = [];
  for (const message of messages) {
    try {
      if (
        message.role === "system" ||
        message.peerMail ||
        message.goalTurn ||
        isNativeInlineErrorMessageId(message.id)
      )
        continue;
      const parts = message.parts.filter((part) => part.type === "text");
      const source = parts.length
        ? parts.map((part) => part.content).join("\n\n")
        : message.parts.length === 0
          ? message.content
          : "";
      if (!source) continue;
      const text =
        message.role === "user"
          ? userPromptPresentation(source, message.promptPresentation, { mentionText: "plain" })
              .displayText
          : source;
      if (text.trim())
        rows.push({
          role: message.role,
          text: text.length > 4000 ? text.slice(0, 4000) + "…" : text,
        });
    } catch {
      // A malformed message must not take down the fallback as well.
    }
  }
  return rows;
}

export type NativeConnectionState = "connecting" | "connected" | "error";

interface NativeChatShellProps<TMessage extends NativeMessageType> {
  /** Rendered as the assistant name and used in copy: "Connecting to {label}…". */
  agentLabel: string;
  /** Brand mark shown on the connecting screen instead of a generic spinner. */
  platform: AgentPlatform;
  /** Only the focused chat pane owns global keyboard shortcuts. */
  isActive: boolean;
  /** Split panes can both be active; only the focused pane owns find shortcuts. */
  ownsGlobalShortcuts?: boolean;
  /**
   * Container the environment runs in, when Dockerised.
   *
   * Forwarded to `NativeMessage` so images the agent wrote inside the container
   * render inline. All three tabs pass it; Codex and OpenCode used not to,
   * which is why their transcripts showed bare file paths where Claude showed
   * the picture.
   */
  containerId?: string;
  /** Stable environment/session identity for persisted message disclosures. */
  agentExpansionScope: string;

  connectionState: NativeConnectionState;
  /** Cached or authoritative transcript content can render before transport settles. */
  displayAvailable?: boolean;
  /**
   * The transcript itself is being rehydrated from a stale or absent copy.
   *
   * This is deliberately separate from `connectionState`: session state can
   * still report `connecting` after the transcript has proved it is current,
   * and that is not transcript work the shimmer should represent.
   */
  transcriptRefreshing?: boolean;
  /**
   * The transcript read has authoritatively settled on current or empty.
   *
   * A session-state read can still report `connecting` after the transcript
   * has proved it is current. `transcriptRefreshing` may be set by that state
   * work, but there is no missing history for the shimmer to represent, so the
   * shell suppresses it while this is set.
   */
  transcriptSettled?: boolean;
  /**
   * An established conversation still waiting for its first visible rows. The
   * empty transcript is a skeleton shaped like messages, not "No messages
   * yet", so the bottom layout is what the loaded history replaces (LZ-8a).
   */
  transcriptLoading?: boolean;
  /** Saved rows can be read before session establishment, never acted on. */
  previewingTranscript?: boolean;
  /**
   * Whether a provider session already existed before the current connect.
   * Connecting is then a refresh, and cached content stays readable behind a
   * notice. A tab still creating its first session has no conversation to
   * hold and a composer that cannot send yet, so it waits on the connecting
   * screen instead of a ready layout that would read as an idle tab.
   */
  sessionEstablished?: boolean;
  errorMessage?: string | null;
  desynced?: boolean;
  pushRecovering?: boolean;
  readDelayed?: boolean;
  serverLog?: string | null;
  onRetry: () => void;

  coordinatorActionHistory?: readonly NativeMessageType[];
  coordinatorInteractions?: readonly AgentInteractionRequest[];
  coordinatorNavigate?: (anchorId: string) => void;
  /** Action card ids the user marked done by hand in this coordinator conversation. */
  coordinatorMarkedActions?: ReadonlySet<string>;
  /**
   * Marks an action card done by hand or clears the mark; absent while marks
   * are unavailable. `reclaimable` lists marked cards the transcript has since
   * finished, which a full conversation may clear to make room.
   */
  onMarkCoordinatorAction?: (
    card: CoordinatorActionCard,
    done: boolean,
    reclaimable: readonly string[],
  ) => void;
  messages: TMessage[];
  isLoading: boolean;
  /**
   * Stable, non-interactive announcement for background-agent lifecycle changes.
   *
   * `seq` must change on every announcement, including a repeat of the previous
   * text: the live region is keyed on it so an identical message still replaces
   * the text node and is spoken again.
   */
  agentActivityAnnouncement?: { text: string; seq: number };
  /**
   * Replaces the thinking indicator when the turn is in a distinct phase
   * (Codex's "Stopping…" / "Reconnecting…").
   */
  statusLabel?: ReactNode;
  /** A fixed elapsed figure; prefer `elapsedStartedAt`, which ticks on its own. */
  elapsedSeconds: number | null;
  /**
   * The running turn's backend clock. The footer's clock then updates itself
   * each second instead of the shell's owner re-rendering the whole transcript.
   */
  elapsedStartedAt?: number;
  finalElapsedSeconds: number | null;

  /**
   * Approvals, questions and permission prompts — anything the turn is blocked
   * on. Pinned directly above the composer rather than placed in the message
   * list: the turn cannot proceed until the user answers, so they must be
   * visible without scrolling and must not move as messages stream in.
   */
  blockingCards?: ReactNode;
  /**
   * Blocking content that belongs to the conversation rather than above it,
   * currently the agent's questions. Rendered as the last thing in the
   * transcript, in the transcript's own column and card treatment, so it reads
   * as the agent's turn instead of a translucent panel over the messages
   * behind it. The dock spacer already keeps it clear of the composer.
   */
  transcriptCards?: ReactNode;
  /** Extra pinned content below the blocking cards, e.g. Codex's plan card. */
  pinnedAccessory?: ReactNode;
  /** Rendered above the oldest message, e.g. "load earlier messages". */
  transcriptHeader?: ReactNode;
  /** Bottom spacer height class; widen when a tall accessory is pinned. */
  bottomSpacerClassName?: string;
  /**
   * Per-message hover actions, e.g. "fork from here".
   *
   * Must be referentially stable per message id or `memo(NativeMessage)` stops
   * holding and every visible message rerenders on each streamed frame.
   */
  messageActions?: (message: TMessage) => ReactNode;
  /** Maps a backend-confirmed id to the friendly name from this tab's catalog. */
  resolveModelLabel?: (modelId: string) => string;
  /** Fetches heavy output/diff fields after a tool row is expanded. */
  loadToolDetails?: (detailRef: string, thumbnail?: boolean) => Promise<NativeAgentToolDetails>;
  /**
   * Stops a provider-owned background task from its transcript card. Must be
   * referentially stable per the note on `messageActions`.
   */
  stopBackgroundTask?: (taskId: string) => Promise<boolean>;
  asyncQuestionResponses?: readonly NativeAgentAsyncQuestionResponse[];
  asyncQuestionResponsesCurrent?: NativeMessageProps["asyncQuestionResponsesCurrent"];
  dismissAsyncQuestion?: NativeMessageProps["dismissAsyncQuestion"];
  respondToAsyncQuestion?: NativeMessageProps["respondToAsyncQuestion"];
  /**
   * Extra content in the dock's top strip, beside the scroll-to-bottom button
   * — Claude's prompt-suggestion chip.
   */
  topAccessory?: ReactNode;
  /** Above the composer in every layout: the goal pill. */
  statusAccessory?: ReactNode;

  annotations?: readonly TranscriptAnnotation[];
  annotationInteractionEnabled?: boolean;
  onAddAnnotation?: (text: string) => TranscriptAnnotation | null;
  onUpdateAnnotationComment?: (id: string, comment: string) => void;
  onAnnotationCommentDone?: () => void;

  centerCompose: boolean;
  composer: ReactNode;
  /** Rendered outside the dock, so its portal is not clipped. */
  resumeDialog?: ReactNode;
  onResumeClick?: () => void;
  emptyStateMessage?: string;

  isAtBottom: boolean;
  scrollToBottom: () => void;
  scrollProps: TranscriptListScrollProps;
  virtuosoRef: RefObject<VirtuosoHandle | null>;
  /** The message to highlight briefly after a jump to it. */
  conversationHighlight?: ConversationTargetHighlight | null;
}

// Resolve actions inside the row boundary too. A failed action builder
// should not throw from the virtual list's itemContent callback.
function LiveMessage<T extends NativeMessageType>({
  messageActions,
  message,
  ...props
}: Omit<NativeMessageProps, "message" | "actions"> & {
  message: T;
  messageActions?: (message: T) => ReactNode;
}) {
  return <NativeMessage {...props} message={message} actions={messageActions?.(message)} />;
}

const messageItemKey = (_index: number, message: NativeMessageType) => message.id;

/**
 * The frame every native chat tab renders inside.
 *
 * Claude, Codex and OpenCode each had their own copy of this tree, and they had
 * drifted on the parts that are not agent-specific at all: where blocking
 * prompts appear, whether there is an empty state, whether the error screen has
 * a log toggle, whether inline images work. Everything genuinely per-agent —
 * the composer, the cards, the resume dialog — is passed in.
 */
export function NativeChatShell<TMessage extends NativeMessageType>({
  agentLabel,
  platform,
  isActive,
  ownsGlobalShortcuts,
  containerId,
  agentExpansionScope,
  connectionState,
  displayAvailable = false,
  transcriptRefreshing = false,
  transcriptSettled = false,
  transcriptLoading = false,
  previewingTranscript = false,
  sessionEstablished = true,
  errorMessage,
  desynced = false,
  pushRecovering = false,
  readDelayed = false,
  serverLog,
  onRetry,
  messages,
  isLoading,
  agentActivityAnnouncement,
  statusLabel,
  elapsedSeconds,
  elapsedStartedAt,
  finalElapsedSeconds,
  blockingCards,
  transcriptCards,
  pinnedAccessory,
  transcriptHeader,
  bottomSpacerClassName = "h-32",
  messageActions,
  resolveModelLabel,
  loadToolDetails,
  stopBackgroundTask,
  asyncQuestionResponses,
  asyncQuestionResponsesCurrent,
  dismissAsyncQuestion,
  respondToAsyncQuestion,
  topAccessory,
  statusAccessory,
  annotations = [],
  annotationInteractionEnabled = true,
  onAddAnnotation,
  onUpdateAnnotationComment,
  onAnnotationCommentDone,
  centerCompose,
  composer,
  resumeDialog,
  onResumeClick,
  emptyStateMessage,
  isAtBottom,
  scrollToBottom,
  scrollProps,
  virtuosoRef,
  coordinatorNavigate,
  coordinatorActionHistory,
  coordinatorInteractions,
  coordinatorMarkedActions,
  onMarkCoordinatorAction,
  conversationHighlight = null,
}: NativeChatShellProps<TMessage>) {
  const remember = useContext(ConversationPreviewContext);
  useLayoutEffect(() => {
    if (!remember) return;
    const tail = messages.slice(-40);
    remember(() => recentText(tail));
  }, [messages, remember]);
  const [visibleEnd, setVisibleEnd] = useState<number | null>(null);
  const loadedIds = useMemo(() => new Set(messages.map((message) => message.id)), [messages]);
  const derivedActionCards = useMemo(
    () =>
      coordinatorNavigate
        ? coordinatorActionCards(
            coordinatorActionHistory
              ? [...coordinatorActionHistory.filter((old) => !loadedIds.has(old.id)), ...messages]
              : messages,
            new Set(
              asyncQuestionResponses
                ?.filter((response) => response.state === "sent" || response.state === "dismissed")
                .map((response) => response.itemId),
            ),
            coordinatorInteractions,
          )
        : [],
    [
      coordinatorNavigate,
      loadedIds,
      messages,
      asyncQuestionResponses,
      coordinatorActionHistory,
      coordinatorInteractions,
    ],
  );
  // Manual marks only ever add "done"; the derived state is computed as before.
  const actionCards = useMemo(
    () =>
      coordinatorMarkedActions
        ? applyCoordinatorActionMarks(derivedActionCards, coordinatorMarkedActions)
        : derivedActionCards,
    [derivedActionCards, coordinatorMarkedActions],
  );
  const markCoordinatorAction = useMemo(
    () =>
      onMarkCoordinatorAction
        ? (card: CoordinatorActionCard, done: boolean) =>
            onMarkCoordinatorAction(
              card,
              done,
              coordinatorMarkedActions
                ? redundantCoordinatorActionMarks(derivedActionCards, coordinatorMarkedActions)
                : [],
            )
        : undefined,
    [onMarkCoordinatorAction, derivedActionCards, coordinatorMarkedActions],
  );
  const [showLog, setShowLog] = useState(false);
  // A coordinator's docked Actions panel can move the column left to fit.
  const columnShiftStyle = useChatColumnShiftStyle();
  const [composeDockElement, setComposeDockElement] = useState<HTMLDivElement | null>(null);
  const [composeDockHeight, setComposeDockHeight] = useState<number | null>(null);
  /** The height last committed to state, so an unchanged measurement queues nothing. */
  const composeDockHeightRef = useRef<number | null>(null);
  const composeDockRef = useCallback((element: HTMLDivElement | null) => {
    setComposeDockElement(element);
  }, []);

  useLayoutEffect(() => {
    // The dock is rendered unconditionally, so a null element only ever means
    // the shell is unmounting: nothing to measure and nothing worth resetting.
    if (!composeDockElement) return;

    const syncHeight = () => {
      const nextHeight = Math.ceil(composeDockElement.getBoundingClientRect().height);
      // Every pane resize fires this. Returning the current value from an
      // updater is not enough: React only drops a same-value update before
      // rendering when the component has no other pending work, and otherwise
      // renders and commits the shell once before bailing out. So an unchanged
      // height must not queue an update at all.
      if (composeDockHeightRef.current === nextHeight) return;
      composeDockHeightRef.current = nextHeight;
      setComposeDockHeight(nextHeight);
    };

    syncHeight();
    window.addEventListener("resize", syncHeight);

    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", syncHeight);
    }

    const resizeObserver = new ResizeObserver(syncHeight);
    resizeObserver.observe(composeDockElement);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", syncHeight);
    };
  }, [composeDockElement]);

  /**
   * Counted, not coerced. The natural thing to pass is a `.map()` result, and
   * an empty array is truthy — `Boolean([])` would render the empty pinned
   * wrapper and permanently switch the spacer to dock-height mode for a tab
   * that has no blocking prompt at all.
   */
  const hasPinnedContent = Children.count(blockingCards) > 0 || Children.count(pinnedAccessory) > 0;

  /**
   * A measured height of 0 means the dock has not laid out yet (first paint, a
   * hidden tab), so pinned content still needs the conservative reservation
   * rather than a spacer that clears nothing.
   */
  const measuredDockHeight =
    composeDockHeight !== null && composeDockHeight > 0 ? composeDockHeight : null;

  /**
   * A transcript card is only reachable through the transcript, and the
   * centered-composer layout hides the transcript entirely. A question that
   * arrives before the first message would otherwise block the turn behind an
   * invisible card, so its presence ends the centered state.
   */
  const hasTranscriptCards = Children.count(transcriptCards) > 0;
  const refreshingTranscript =
    displayAvailable &&
    connectionState !== "error" &&
    sessionEstablished &&
    transcriptRefreshing &&
    !transcriptSettled;
  const composerCentered = centerCompose && !hasTranscriptCards;
  // Select the visible notice once so its layout reservation and dock content
  // always share both eligibility and priority.
  const showDelay = useDelayedFlag(isActive && readDelayed, {
    delayMs: 3000,
    attemptKey: agentExpansionScope,
  });
  const dockNoticeKind =
    displayAvailable && connectionState === "error"
      ? "connection"
      : showDelay
        ? "busy"
        : // A transcript still loading has no rows to show the refresh on.
          refreshingTranscript && (composerCentered || transcriptLoading || !isAtBottom)
          ? "refresh"
          : desynced
            ? "desync"
            : pushRecovering
              ? "push-recovery"
              : null;
  /*
   * The transcript normally scrolls behind the floating dock. A notice row
   * (reconnect error, refresh shimmer, desync warning) is text the user has to
   * read, so while one is up the transcript ends at the dock's top edge instead:
   * the notice pushes the messages up rather than having them run underneath.
   */
  const insetTranscriptForNotice =
    !composerCentered && measuredDockHeight !== null && dockNoticeKind !== null;
  // What the transcript list renders from. Each keeps its identity until
  // something it shows changes (see `StableVirtuoso`), so a render of this shell
  // for any other reason does not render the visible rows again.
  const renderMessage = useCallback(
    (_index: number, message: TMessage, previous: TMessage | null) => (
      // TranscriptRowIdentity preserves unchanged live rows. A replacement,
      // even a same-length correction, should retry just this row. A saved
      // transcript preview is decoded afresh each time and skips that
      // stabilization, so it retries only when the row's content moves.
      <MessageRenderBoundary
        resetKey={previewingTranscript ? messageRenderResetKey(message) : message}
      >
        <LiveMessage
          message={message}
          previousMessage={previous}
          assistantLabel={agentLabel}
          containerId={containerId}
          agentExpansionScope={agentExpansionScope}
          messageActions={previewingTranscript ? undefined : messageActions}
          resolveModelLabel={resolveModelLabel}
          loadToolDetails={previewingTranscript ? undefined : loadToolDetails}
          stopBackgroundTask={previewingTranscript ? undefined : stopBackgroundTask}
          asyncQuestionResponses={asyncQuestionResponses}
          asyncQuestionResponsesCurrent={asyncQuestionResponsesCurrent}
          dismissAsyncQuestion={previewingTranscript ? undefined : dismissAsyncQuestion}
          respondToAsyncQuestion={previewingTranscript ? undefined : respondToAsyncQuestion}
          platform={platform}
        />
      </MessageRenderBoundary>
    ),
    [
      agentExpansionScope,
      agentLabel,
      asyncQuestionResponses,
      asyncQuestionResponsesCurrent,
      containerId,
      loadToolDetails,
      messageActions,
      previewingTranscript,
      platform,
      resolveModelLabel,
      dismissAsyncQuestion,
      respondToAsyncQuestion,
      stopBackgroundTask,
    ],
  );
  // While the turn runs its reply is the last row. A prompt there is not
  // answered yet, and the reply before it is finished.
  const lastMessage = messages.at(-1);
  const writingMessageId = isLoading && lastMessage?.role === "assistant" ? lastMessage.id : null;
  const emptyState = useMemo(
    () =>
      transcriptLoading && !composerCentered ? (
        <TranscriptSkeleton />
      ) : !composerCentered ? (
        <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-3 text-muted-foreground">
          <p className="text-sm">
            {emptyStateMessage ?? `No messages yet. Start a conversation with ${agentLabel}!`}
          </p>
          {onResumeClick && (
            <Button variant="outline" size="sm" onClick={onResumeClick}>
              <History className="mr-2 h-4 w-4" />
              Resume session
            </Button>
          )}
        </div>
      ) : undefined,
    [agentLabel, composerCentered, emptyStateMessage, onResumeClick, transcriptLoading],
  );
  // An empty `.map()` result has a new identity every render and shows nothing.
  const footerCards = hasTranscriptCards ? transcriptCards : null;
  const footer = useMemo(
    () => (
      <>
        {isLoading && (
          <AgentTurnStatusRow
            agentLabel={agentLabel}
            statusLabel={statusLabel}
            elapsedStartedAt={elapsedStartedAt}
            elapsedSeconds={elapsedSeconds}
          />
        )}

        {!isLoading && finalElapsedSeconds !== null && (
          <div className="px-2 @sm:px-4">
            <div className="chat-status-row mx-auto max-w-3xl min-w-0">
              <span className="text-[11px] text-muted-foreground">
                Completed in {formatElapsed(finalElapsedSeconds)}
              </span>
            </div>
          </div>
        )}

        {footerCards && (
          <div data-testid="transcript-cards" className="px-3 py-3 @sm:px-6">
            <div className="mx-auto flex max-w-3xl min-w-0 flex-col gap-3">{footerCards}</div>
          </div>
        )}
        {/*
            Only while the transcript is the visible surface. The centered
            layout fades it out, and a skeleton animating behind `opacity-0`
            is work nobody sees. While the skeleton stands in for the
            transcript, it is the indicator.
          */}
        <SessionRefreshShimmer
          active={refreshingTranscript && !composerCentered && !transcriptLoading}
        />
        {/*
            The dock floats over the transcript, so its full live height must
            be reserved here. That keeps a growing composer — plus any pinned
            cards — from covering the last messages. While a notice insets the
            whole transcript above the dock, there is nothing left to clear.
          */}
        <div
          data-testid="transcript-bottom-spacer"
          className={cn(
            "shrink-0",
            measuredDockHeight === null
              ? hasPinnedContent
                ? "h-80"
                : bottomSpacerClassName
              : undefined,
          )}
          style={
            measuredDockHeight !== null
              ? { height: insetTranscriptForNotice ? 0 : measuredDockHeight }
              : undefined
          }
          aria-hidden="true"
        />
      </>
    ),
    [
      agentLabel,
      bottomSpacerClassName,
      composerCentered,
      elapsedSeconds,
      elapsedStartedAt,
      finalElapsedSeconds,
      footerCards,
      hasPinnedContent,
      insetTranscriptForNotice,
      isLoading,
      measuredDockHeight,
      refreshingTranscript,
      statusLabel,
      transcriptLoading,
    ],
  );

  /*
   * Establishment is not a refresh. A first session is still being created, so
   * there is no cached transcript to protect and nothing the composer can send
   * — the pulsing platform logo says "wait" where the ready layout would say
   * "go ahead". An optimistic or replayed message ends the window: once there
   * is conversation on screen, showing it beats replacing it with a logo.
   */
  const establishingFirstSession = !sessionEstablished && messages.length === 0;
  if (connectionState === "connecting" && (!displayAvailable || establishingFirstSession)) {
    return (
      <div
        role="status"
        className="flex h-full flex-col items-center justify-center gap-4 p-4 text-muted-foreground"
      >
        <span aria-hidden="true">
          <AgentPlatformIcon platform={platform} className="agent-connecting-logo h-16 w-16" />
        </span>
        {showDelay ? (
          <>
            <p className="text-sm">Orkestrator is busy. Retrying automatically.</p>
            <Button variant="outline" size="sm" onClick={onRetry}>
              Refresh now
            </Button>
          </>
        ) : (
          <p className="text-sm">Connecting to {agentLabel}...</p>
        )}
      </div>
    );
  }

  if (connectionState === "error" && !displayAvailable) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-4 text-muted-foreground">
        <AlertCircle className="h-10 w-10 text-failure" />
        <div className="text-center">
          <p className="text-sm font-medium text-foreground">Connection failed</p>
          <p className="mt-1 max-w-lg text-left text-xs break-words whitespace-pre-wrap">
            {errorMessage || `Unable to connect to ${agentLabel}`}
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={onRetry} className="gap-2">
            <RefreshCw className="h-4 w-4" />
            Retry
          </Button>
          {serverLog && (
            <Button variant="ghost" size="sm" onClick={() => setShowLog((value) => !value)}>
              {showLog ? "Hide log" : "Show log"}
            </Button>
          )}
        </div>
        {showLog && serverLog && (
          <div className="mt-2 w-full max-w-lg">
            <pre className="max-h-48 overflow-auto rounded-md bg-muted p-3 text-left text-xs whitespace-pre-wrap">
              {/* A whitespace-only log is truthy, so say so rather than
                  opening an empty box the user cannot interpret. */}
              {serverLog.trim() ? serverLog : "(empty log)"}
            </pre>
          </div>
        )}
      </div>
    );
  }

  /*
   * The transcript-end skeleton is the primary indicator, but the centered
   * layout fades the whole transcript out and a reader scrolled away from the
   * bottom never reaches its footer. The dock's notice row is visible in both
   * layouts and at any scroll position, so it carries the fallback.
   */
  const connectionNotice =
    dockNoticeKind === "connection" ? (
      <div
        role="alert"
        className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-failure"
      >
        <div className="flex items-center gap-2">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">
            {errorMessage ||
              `Unable to reconnect to ${agentLabel}. The saved conversation remains readable.`}
          </span>
          <Button variant="outline" size="sm" onClick={onRetry} className="h-7 gap-1.5">
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </Button>
          {serverLog ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowLog((value) => !value)}
              className="h-7"
            >
              {showLog ? "Hide log" : "Show log"}
            </Button>
          ) : null}
        </div>
        {showLog && serverLog ? (
          <pre className="mt-2 max-h-32 overflow-auto rounded-md bg-background/80 p-2 text-left text-xs whitespace-pre-wrap">
            {serverLog.trim() ? serverLog : "(empty log)"}
          </pre>
        ) : null}
      </div>
    ) : null;

  const desyncNotice =
    dockNoticeKind === "busy" ? (
      <div
        role="status"
        className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
      >
        <RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          Orkestrator is busy. This conversation may be out of date. Retrying automatically.
        </span>
        <Button variant="outline" size="sm" onClick={onRetry} className="h-7">
          Refresh now
        </Button>
      </div>
    ) : dockNoticeKind === "desync" || dockNoticeKind === "push-recovery" ? (
      <div
        role="status"
        className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
      >
        <AlertCircle className="h-4 w-4 shrink-0" />
        {dockNoticeKind === "push-recovery"
          ? "Recovering live updates. Checking the session in the meantime."
          : "Live updates disconnected. A full session refresh will run when the connection returns."}
      </div>
    ) : null;

  return (
    <div
      className="@container relative flex h-full min-h-0 flex-col overflow-hidden bg-background"
      style={columnShiftStyle}
    >
      {/*
        The region itself never unmounts, so it is already a live region before
        any text arrives. Only its child is keyed on `seq`, which replaces the
        text node even when the message repeats verbatim — two children can share
        a label, and an unchanged node is not a mutation the AT would announce.
      */}
      <span
        role={agentActivityAnnouncement?.text ? "status" : undefined}
        aria-label={agentActivityAnnouncement?.text || undefined}
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {agentActivityAnnouncement?.text ? (
          <span key={agentActivityAnnouncement.seq}>{agentActivityAnnouncement.text}</span>
        ) : null}
      </span>
      {/*
        The refresh is a shimmer on screen and nothing else, so this region is
        the only way a screen reader hears about it. Same shape as the region
        above and for the same reason: `aria-live` has to be in the document
        before the text arrives, or the insertion is not a change to announce.
        Only `role` is conditional, and only so that a settled shell exposes no
        stray status node.
      */}
      <span
        role={refreshingTranscript ? "status" : undefined}
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {refreshingTranscript ? `Refreshing ${agentLabel} session…` : null}
      </span>
      <div
        data-testid="transcript-region"
        className={cn(
          "flex min-h-0 flex-1 flex-col transition-[opacity,transform] duration-300 ease-out motion-reduce:transition-none",
          composerCentered && "pointer-events-none scale-[0.995] opacity-0",
        )}
        style={
          insetTranscriptForNotice && measuredDockHeight !== null
            ? { paddingBottom: measuredDockHeight }
            : undefined
        }
      >
        {coordinatorNavigate && (
          <CoordinatorActionsPanel
            cards={visibleCoordinatorCards(
              actionCards.map((card) => ({
                ...card,
                index: messages.findIndex((message) => message.id === card.anchorId),
              })),
              visibleEnd ?? messages.length - 1,
            )}
            searchCards={actionCards}
            onNavigate={coordinatorNavigate}
            onMarkDone={markCoordinatorAction}
          />
        )}
        <WritingMessageContext value={writingMessageId}>
          <VirtualizedMessageList
            onVisibleEnd={coordinatorNavigate ? setVisibleEnd : undefined}
            messages={messages}
            inertRows={previewingTranscript}
            computeItemKey={messageItemKey}
            highlight={conversationHighlight}
            animateArrivals
            resolvePreviousMessage={findPreviousNativeMessage}
            renderMessage={renderMessage}
            header={transcriptHeader}
            emptyState={emptyState}
            footer={footer}
            scrollProps={scrollProps}
            virtuosoRef={virtuosoRef}
            find={{
              isActive: ownsGlobalShortcuts ?? isActive,
              getSearchText: getNativeMessageSearchText,
            }}
            annotation={
              onAddAnnotation && onUpdateAnnotationComment
                ? {
                    enabled: isActive && !previewingTranscript && annotationInteractionEnabled,
                    annotations,
                    onAdd: onAddAnnotation,
                    onUpdateComment: onUpdateAnnotationComment,
                    onCommentDone: onAnnotationCommentDone,
                  }
                : undefined
            }
          />
        </WritingMessageContext>
      </div>

      {scrollProps.controller && !composerCentered ? (
        <TranscriptPromptNavigator
          messages={messages}
          controller={scrollProps.controller}
          bottomInsetPx={measuredDockHeight}
        />
      ) : null}

      <NativeComposeDock
        rootRef={composeDockRef}
        centered={composerCentered}
        pinnedContent={
          hasPinnedContent ? (
            <>
              {blockingCards}
              {pinnedAccessory}
            </>
          ) : null
        }
        /*
         * Connection-level state gets its own always-visible row rather than
         * sharing the top strip: `topAccessory` is suppressed while the composer
         * is centered, and a tab that never received a message is centered —
         * which is exactly the state a desynced or refreshing tab is in.
         *
         * A live refresh outranks the desync banner, which describes the
         * recovery this row is already showing in progress.
         */
        notice={
          connectionNotice ??
          (dockNoticeKind === "refresh" ? (
            <SessionRefreshShimmer active variant="pinned" />
          ) : null) ??
          desyncNotice
        }
        statusAccessory={statusAccessory}
        topAccessory={
          topAccessory || !isAtBottom ? (
            <div className="flex min-w-0 items-center gap-2">
              {topAccessory}
              {!isAtBottom ? (
                <button
                  type="button"
                  onClick={scrollToBottom}
                  className="flex shrink-0 items-center gap-1.5 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 shadow-sm transition-colors hover:bg-zinc-700"
                  aria-label="Scroll to bottom of conversation"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                  <span>Scroll down</span>
                </button>
              ) : null}
            </div>
          ) : null
        }
        actions={
          onResumeClick ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={onResumeClick}
              className="rounded-full text-muted-foreground transition-colors hover:text-foreground"
              aria-hidden={!composerCentered}
              tabIndex={composerCentered ? 0 : -1}
            >
              <History className="mr-2 h-4 w-4" />
              Resume session
            </Button>
          ) : null
        }
      >
        {composer}
      </NativeComposeDock>

      {resumeDialog}
    </div>
  );
}

/**
 * Rows shaped like a user prompt and two replies, sized like the history.
 * `bg-muted` is nearly the transcript's own background, so the blocks use the
 * foreground tint the Kanban skeleton uses.
 */
function TranscriptSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading conversation"
      data-testid="native-transcript-skeleton"
      className="native-transcript-skeleton mx-auto flex w-full max-w-3xl flex-col gap-6 px-4 py-6"
    >
      <span aria-hidden="true" className="text-center text-sm text-muted-foreground">
        Loading conversation…
      </span>
      <Skeleton className="ml-auto h-10 w-2/3 rounded-2xl bg-foreground/10" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-11/12 bg-foreground/10" />
        <Skeleton className="h-4 w-10/12 bg-foreground/10" />
        <Skeleton className="h-4 w-7/12 bg-foreground/10" />
      </div>
      <Skeleton className="ml-auto h-10 w-1/2 rounded-2xl bg-foreground/10" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-full bg-foreground/10" />
        <Skeleton className="h-4 w-9/12 bg-foreground/10" />
      </div>
    </div>
  );
}
