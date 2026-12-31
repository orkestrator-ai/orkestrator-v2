import { useContainerLoginScope } from "@/hooks/useContainerLoginScope";
import { MachineAuthRecovery } from "@/components/native-agent/MachineAuthRecovery";
import { visit } from "@/lib/open-timing";
import { APPROVE_PLAN_PROMPT } from "@orkestrator/protocol/git-workflow-prompts";
import { focusedVisitTrace } from "@/lib/focused-visit-trace";
import { useRenderedUnreadResult } from "@/lib/unread-result-view";
import { useCoordinatorActionHistory } from "@/components/projects/useCoordinatorActionHistory";
import { useCoordinatorActionMarking } from "@/components/projects/useCoordinatorActionMarking";
import { createLogger, formatLogError } from "@/lib/logger";
import { parseUserCommand } from "@orkestrator/protocol/user-commands";
import { bugReportIdFromRuntimeId } from "@orkestrator/protocol/bug-report";
import { usePaletteResume } from "./usePaletteResume";
import { useOptimisticComposerControls } from "./useOptimisticComposerControls";
import { backendForScope } from "@/lib/backend/scope-backend";
import { isGoalCarrierContent } from "@orkestrator/protocol/native-agent-goal";
import { GoalDetailLoaderContext } from "@/components/chat/goal-detail-context";
import { GoalPanel } from "@/components/chat/GoalPanel";
import { GoalPill } from "@/components/chat/GoalPill";
import {
  SuborkGroupActionsContext,
  type SuborkGroupActions,
} from "@/components/chat/subork-context";
import { SuborkTranscriptDialog } from "@/components/chat/SuborkTranscriptDialog";
import { useNodeScope, useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { withSuborkGroupRows, withSuborkRequestText } from "@/lib/chat/subork-messages";
import {
  createGoalTurnNativeMessage,
  hasBackendTurnClock,
  isGoalQueueItem,
  withGoalStatusRows,
  withGoalTurnsAsPrompts,
} from "@/lib/chat/goal-messages";
import { withPlanDecisionRows } from "@/lib/chat/plan-decision-rows";
import { goalApprovalWarning } from "@/lib/chat/goal-presentation";
import { useHumanPrompts, useUserCommands } from "@/hooks/useUserCommands";
import { HumanPromptBanner } from "@/components/chat/HumanPromptBanner";
import { useInFloatingNoticeLayer } from "@/components/ui/floating-notice";
import { withUserCommandRows } from "@/lib/chat/user-command-rows";
import { withPermissionRuleRows } from "@/lib/chat/permission-rule-rows";
import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import { usePermissionRuleSession } from "@/hooks/usePermissionRuleSession";
import { resolvedPlatformSettings } from "@/lib/agent-settings";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronDown, Goal, Loader2, LogIn, X } from "lucide-react";
import { claudeNativeParameterValues } from "@orkestrator/protocol/agent-settings";
import {
  dispatchOutcomeLostOccurrenceId,
  nativeAgentSteerRejectionMessage,
  normalizePendingSignIn,
  NATIVE_AGENT_PENDING_SIGN_IN_TTL_MS,
  nativeAsyncQuestionRequestId,
  nativeAsyncQuestionItemId,
  withResolvedNativeComposerModel,
  resolveReasoningId,
  withoutSuppressedComposerControls,
  type AgentModelRef,
} from "@orkestrator/protocol/native-agent";
import { MULTI_REVIEW_REPLACED_ADDRESS_FINDINGS_SESSION_NOTICE } from "@orkestrator/protocol/multi-review";
import {
  isProviderSlashCommand,
  parseCommandToken,
  resolveSessionActionCommand,
} from "@orkestrator/protocol/agent-slash-commands";
import { Button } from "@/components/ui/button";
import { AgentPlatformIcon } from "@/components/icons/AgentIcons";
import { AgentModelPicker } from "@/components/chat/AgentModelPicker";
import { agentTurnActivityStatus } from "@/components/chat/AgentTurnStatusRow";
import {
  approvalModeIconOption,
  ComposerIconPicker,
  conversationModeIconOption,
} from "@/components/chat/ComposerIconPicker";
import type { MentionableInputRef } from "@/components/chat/MentionableInput";
import { SessionInteractionTools } from "@/components/chat/interactions/composer/SessionInteractionTools";
import { NativeChatShell } from "@/components/chat/NativeChatShell";
import { ToolOutputTailContext } from "@/lib/chat/tool-output-tail";
import { SelectionPricingBadge } from "@/components/chat/SelectionPricingBadge";
import { RichTranscriptScopeContext } from "@/lib/chat/rich-identity";
import { useRichTranscriptScopeValue } from "@/hooks/useTranscriptArtifactCapabilities";
import { useArtifactPublications } from "@/hooks/useArtifactPublications";
import {
  ArtifactPublicationPlacements,
  mergeArtifactPublications,
} from "@/lib/chat/artifact-publication-merge";
import { BackgroundTaskChildrenContext } from "@/components/chat/NativeMessage.shared";
import { providerFailureRetryRequestId } from "@orkestrator/protocol/provider-failures";
import { parseUsageLimitStopView } from "@orkestrator/protocol/usage-limit-resume";
import { actionableProviderFailureId } from "@/lib/provider-failure";
import { ProviderFailureActionsContext } from "@/components/chat/provider-failure-actions";
import { useProviderFailureRecovery } from "./useProviderFailureRecovery";
import { UsageLimitResumeCard } from "./UsageLimitResumeCard";
import {
  NativeChangeScopeContext,
  type NativeChangeScope,
} from "@/components/chat/NativeMessage.change-scope";
import {
  NativeResumeSessionDialog,
  type ResumableSession,
} from "@/components/chat/NativeResumeSessionDialog";
import { QueuedPromptsDialog } from "@/components/chat/QueuedPromptsDialog";
import { useMessageForkAction } from "@/components/chat/MessageForkAction";
import {
  useJoinedMessageActions,
  useMessageRewind,
} from "@/components/native-agent/MessageRewindAction";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  mergeReorderedFavoriteModels,
  useAgentModelFavorites,
} from "@/hooks/useAgentModelFavorites";
import { useFileSearch } from "@/hooks/useFileSearch";
import { useHomeMentionSerializer } from "@/hooks/useHomeMentionDirectory";
import { isDirectoryMention } from "@/lib/chat/environment-mentions";
import { useComposerMountFocus } from "@/hooks/useComposerMountFocus";
import { useFocusComposerShortcut } from "@/hooks/useFocusComposerShortcut";
import { useRequestedComposerFocus } from "@/hooks/useRequestedComposerFocus";
import { useRequestedErrorView } from "@/hooks/useRequestedErrorView";
import {
  composerHoldsWork,
  uploadComposerFile,
  type UploadCapabilities,
} from "./upload-composer-file";
import { fileAttachmentsRequireText } from "@/lib/chat/attachment-capabilities";
import { useNativeComposeBarPaste } from "@/hooks/useNativeComposeBarPaste";
import { useNativeComposeDraftPersistence } from "@/hooks/useNativeComposeDraftPersistence";
import { useNativeAgentSession, type NativeAgentSendOptions } from "@/hooks/useNativeAgentSession";
import { useAgentHandoff } from "@/hooks/useAgentHandoff";
import { useSignInResendPending } from "@/hooks/useSignInResendPending";
import { useEscapeToStop } from "@/hooks/useEscapeToStop";
import { useManualSessionRefresh } from "@/hooks/useManualSessionRefresh";
import {
  useVirtuosoScrollState,
  clearPersistedVirtuosoState,
} from "@/hooks/useVirtuosoScrollState";
import { useHeldTranscriptPlace, useRestoreHeldPlace } from "@/hooks/useHeldTranscriptPlace";
import { useRestorePlaceAfterHistoryDrop } from "@/hooks/useRestorePlaceAfterHistoryDrop";
import { useAutoLoadEarlier } from "./useAutoLoadEarlier";
import { readTranscriptTail } from "./transcript-tail";
import { openInBrowser } from "@/lib/backend";
import {
  buildNativeComposerPrompt,
  DESIGN_OPENING_COMMAND_REFUSAL,
  hasDesignOpeningContext,
  hasStandaloneAnnotations,
} from "@/lib/chat/design-opening-context";
import { buildInitialPromptWithAttachmentReferences } from "@/lib/initial-prompt-attachments";
import { extractMarkedAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import { beginTabInitialPromptFallback, tabInitialPromptRequestId } from "@/lib/tab-initial-prompt";
import { STARTUP_AGENT_TAB_ID } from "@/lib/startup-agent-handoff";
import { stripAgentHandoffCarriers } from "@/lib/agent-handoff";
import { forkTab, reviewedPrompt } from "@/lib/tab-actions";
import { attachAddressFindingsPromptEvidence } from "@/lib/chat/address-findings-prompt-evidence";
import { findMultiReviewAddressFindingsReport } from "@/lib/multi-review-address-findings-tab";
import { normalizeNativeMessages } from "@/lib/chat/native-message-adapters";
import {
  useBackgroundTaskRows,
  useClaudeBackgroundTaskDecorator,
} from "@/hooks/useAgentBackgroundTasks";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import { hideMachineOutputText } from "@orkestrator/protocol/structured-review-transcript";
import { REVIEW_TEST_COVERAGE_LABELS } from "@orkestrator/protocol/review-test-coverage";
import {
  presentPeerMailRows,
  createOptimisticNativeMessage,
  ERROR_MESSAGE_PREFIX,
  isClientOnlyNativeMessage,
  isOptimisticNativeMessage,
  TURN_STOPPED_BY_USER,
} from "@/lib/chat/client-only-messages";
import { pinNativeAgentParts } from "@/lib/chat/native-agent-pinning";
import { TranscriptRowIdentity } from "@/lib/chat/row-identity";
import { withAwarenessRows } from "@/lib/chat/awareness-rows";
import { usePendingAwarenessRows } from "./usePendingAwarenessRows";
import { resolveCatalogModelLabel } from "@/lib/chat/model-label";
import { isRemoteGatewayConnection } from "@/lib/gateway-url";
import {
  buildMessageForkPlan,
  forkAttachmentNotice,
  reconcileForkPromptDraft,
  type MessageForkKind,
} from "@/components/chat/message-fork";
import {
  resolveNativeAgentPromptBoundary,
  resolveNativeAgentResponseBoundary,
} from "./native-agent-fork";
import { composeDraftKey, discardComposeDraft } from "@/lib/compose-draft-persistence";
import {
  composerOccupiedError,
  describePromptQueueActionError,
  PromptQueueActionError,
  queuedSettingsLockedError,
  webAnnotationQueueItemFrozenError,
} from "@/lib/prompt-queue-errors";
import { queuedPromptControlRestore, transferredDraftControls } from "./queued-prompt-controls";
import {
  autoSteerNotice,
  attachmentsSteerByPath,
  deliveredSteerMessage,
  queuedPromptSteerable,
  directSteerNotice,
  recoveredSteerNotice,
  queuedSteerNote,
  RETURNING_TO_QUEUE_NOTE,
  shouldAutoSteer,
  steerRefusalNote,
  unconfirmedWaitingInterrupt,
  updateSteerRefusals,
  waitingInterruptNotice,
} from "./auto-steer";
import { modelSupportsSpeed } from "@/lib/agent-launch";
import { buildReviewModelCatalog } from "@/lib/review-launch-options";
import {
  resolveWorkspaceAttachment,
  retainSupportedAttachments,
} from "@/lib/chat/workspace-attachments";
import { transferPrompt } from "@/lib/prompt-transfer";
import { queuedPromptAttachments } from "@/lib/chat/queued-prompt-text";
import { createSessionKey } from "@/lib/utils";
import {
  conversationScrollTargetKey,
  useConversationScrollTargetStore,
} from "@/stores/conversationScrollTargetStore";
import { useConfigStore } from "@/stores/configStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useShallow } from "zustand/react/shallow";
import { EnvironmentContainmentTag } from "./EnvironmentContainmentTag";
import {
  nativeComposeDraft,
  nativeComposePersistence,
  composerContentIsEmpty,
  nativeComposerContent,
  nativeComposeStore,
  useNativeComposeStore,
  type NativeComposeDraft,
} from "@/stores/nativeComposeStore";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import {
  conversationHolderTabId,
  findTabHoldingConversation,
  isConversationOpenElsewhereError,
} from "@/lib/native-conversation-holder";
import { useNativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import {
  useNativeNoticeDismissalStore,
  useNoticeDismissalsReady,
} from "@/stores/nativeNoticeDismissalStore";
import {
  nativeNoticeDismissalId,
  nativeNoticeDisplayText,
  nativeNoticeToastId,
  nativeNoticeToastType,
} from "./native-notice-identity";
import { multiReviewStore, useMultiReviewStore } from "@/stores/multiReviewStore";
import { useAgentModelCatalogStore } from "@/stores/agentModelCatalogStore";
import type { FileCandidate } from "@/types";
import {
  openWebAnnotationRequest,
  openWebAnnotationThread,
} from "@/lib/web-annotations/navigation";
import { webAnnotationQueueOrigin } from "@orkestrator/protocol/web-annotations";
import { withNativeTerminalMessages } from "@orkestrator/protocol/native-terminal-rows";
import {
  MAX_TRANSCRIPT_ANNOTATIONS,
  isTranscriptAnnotation,
  normalizeTranscriptAnnotationComment,
  normalizeTranscriptAnnotationText,
  promptDraftWithAnnotations,
  sendableTranscriptAnnotations,
  type TranscriptAnnotation,
} from "@/lib/chat/transcript-annotations";
import { toast } from "sonner";
import { getNativeAgentAdapter, type AgentNativeTabProps } from "./adapter";
import {
  DEFAULT_EXECUTION_PROFILE_ID,
  extractNativePlanContent,
  LAUNCH_EXECUTION_PROFILES,
  nativeComposeProfileLabel,
  useNativeAgentActivityAnnouncement,
} from "./AgentNativeTab.helpers";
import { LaunchingAgentStatus } from "./FirstPromptPending";
import { composerShowsContent, tabDraftView } from "./sent-prompt-composer";
import { AgentNativeComposer } from "./AgentNativeComposer";
import { useNextAttention } from "./useNextAttention";
import type { NextAttention } from "@/lib/next-attention";
import { launchPromptOwnsDraft } from "./launch-prompt-draft";
import { InlineQuestionLocation, NativeInteractionAnchor } from "./NativeInteractionAnchor";
import { NativeAgentInteractionCard } from "./NativeAgentInteractionCard";
import { CredentialRequestCard, pendingCredentialRequests } from "./CredentialRequestCard";
import { useCredentialSnapshot } from "@/hooks/useCredentialSnapshot";
import {
  commandSubmissionIntent,
  goalCommandRefusal,
  type NativeCommandSubmission,
} from "./native-command-submission";
import { useNativeCommandClassifier } from "./useNativeCommandComposer";
import { useConversationScrollTarget } from "./useConversationScrollTarget";
import { NativeAgentQuestionCard } from "./NativeAgentQuestionCard";
import { CodexPlanModeCard } from "@/components/codex/CodexPlanModeCard";
import { nativeMessageHasPlanTool } from "@/lib/plan-tool";
import { PlanCardScopeContext } from "@/components/chat/plan-card-context";
import { useAgentPlanCardScope } from "./AgentNativeTab.plan-card";
import {
  completedTurnElapsedSeconds,
  findLatestBackendTurnElapsedSeconds,
  findLatestBackendUserTurnStartedAt,
} from "@/lib/session-timer";
import { SetupPendingOverlay } from "@/components/setup/SetupPendingOverlay";
import { LaunchSetupStatus } from "@/components/setup/LaunchSetupStatus";
import { isSetupBlocked } from "@/lib/setup-commands";
import { requestGlobalSettings } from "@/lib/settings-navigation";
import {
  agentSettingsCanSignIn,
  agentTerminalSignInCommand,
  signsInThroughMachine,
} from "@/lib/agent-sign-in";
import { SignInDetails } from "@/components/sign-in/SignInDetails";
import { SIGN_IN_NOT_CANCELLED } from "@/components/sign-in/sign-in-toast";
import { useOptionalTerminalContext } from "@/contexts/TerminalContext";
import { ThreadChangesHeader } from "@/components/changes/ThreadChangesHeader";
import { queuedPromptEditNote } from "@/lib/prompt-queue-edit";
import { useNativeQueuedPromptEditing } from "./useNativeQueuedPromptEditing";
import { ClaudeAuthRecoveryCard } from "@/components/claude/ClaudeAuthRecoveryCard";
import { isClaudeLoginRefusalNotice } from "@/lib/claude-auth";
import {
  coordinatorOpeningPromptMessageId,
  createStartupPromptPreviewMessage,
  INITIAL_STARTUP_PROMPT_PREVIEW_STATE,
  nextStartupPromptPreviewState,
  startupPromptPreviewMessageId,
  type CoordinatorOpeningPrompt,
} from "./startup-prompt-preview";
import {
  findPromptEcho,
  placeOptimisticPrompts,
  reconcileOptimisticPrompts,
  type OptimisticPrompt,
} from "./optimistic-prompts";
import { nativeReadDelay, nativeRecoveringLabel, nativeRetryAction } from "./native-read-delay";

const log = createLogger("web.native-agent");

/** Stable identity so the transcript decoration memo cannot churn. */
const EMPTY_PROJECTION_MESSAGES: NativeMessage[] = [];

/** A goal turn's tile, or the row with a `/subork` carrier read back to the person's words. */
function presentCarrierRow(message: NativeMessage): NativeMessage {
  return createGoalTurnNativeMessage(message) ?? withSuborkRequestText(message);
}
const EMPTY_DISMISSED_NOTICE_IDS: string[] = [];

/** Safari and Chromium report a lost fetch with no detail about the request. */
function isTransportFailure(error: unknown): boolean {
  const detail = error instanceof Error ? error.message : String(error);
  return /^(load failed|failed to fetch|fetch failed)$/i.test(detail);
}

function recoveryFailureMessage(action: "retry" | "discard", error: unknown): string {
  // Preserve more specific errors returned by the backend.
  const hint = isTransportFailure(error)
    ? "Check your connection and try again."
    : error instanceof Error
      ? error.message
      : String(error);
  return `Could not confirm the ${action}. ${hint}`;
}

/** How long a send made before the first session-state read may wait for it. */
const HELD_SUBMIT_TIMEOUT_MS = 15_000;
/** How long a prompt waits for the composer to unlock after a Claude sign-in. */
/**
 * How often a visible Codex tab locked for sign-in asks again. Codex's lock
 * clears only on an account read, and app-server does not notice a login
 * made outside it (`codex login` in a terminal) until the bridge reads the
 * stored login.
 */
const CODEX_SIGNED_OUT_REREAD_MS = 10_000;
const HELD_SUBMIT_CONVERSATION_CHANGED =
  "The conversation changed, so nothing was sent. Your message is still in the composer.";

export async function enqueueNativeAsyncQuestionResponse(input: {
  platform: string;
  itemId: string;
  response: string;
  selections: NativeAgentSendOptions["asyncQuestionSelections"];
  attempt: string;
  model?: NativeAgentSendOptions["model"];
  reasoningEffort?: NativeAgentSendOptions["reasoningEffort"];
  mode?: NativeAgentSendOptions["mode"];
  fastMode?: NativeAgentSendOptions["fastMode"];
  enqueue: (response: string, options?: NativeAgentSendOptions) => Promise<unknown>;
}): Promise<void> {
  if (input.platform !== "codex") {
    throw new Error("Only Codex supports asynchronous questions");
  }
  await input.enqueue(input.response, {
    requestId: nativeAsyncQuestionRequestId(input.itemId),
    asyncQuestionSelections: input.selections,
    asyncQuestionAttempt: input.attempt,
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    mode: input.mode,
    fastMode: input.fastMode,
  });
}

function sameSubmittedDraft(before: NativeComposeDraft, after: NativeComposeDraft): boolean {
  return (
    before.text === after.text &&
    before.mentions === after.mentions &&
    before.attachments === after.attachments &&
    before.annotations === after.annotations &&
    before.commandSelection === after.commandSelection &&
    before.requestId === after.requestId
  );
}

export function SharedNativeAgentController({
  tabId,
  data,
  isActive,
  initialPrompt,
  initialPromptAttachments,
  coordinatorOpeningPrompt,
  onCoordinatorOpeningPromptSettled,
  claimCoordinatorOpeningPrompt,
  initialAgentModel,
  initialReasoningEffort,
  initialConversationMode,
  initialFastMode,
  initialExecutionProfileId,
  initialResumeOpen,
  initialResume,
  ownsGlobalShortcuts,
  isReviewTab,
  reviewTestCoverage,
  hideStructuredOutput,
  agentHandoffId,
  consumedAgentHandoffId,
  refreshRequestId = 0,
  executionPolicy,
  coordinatorProjectId,
  mentionHomeDirectory = false,
  coordinatorConversationId,
  coordinatorWorkspacePath,
  hiddenByLayout = false,
  beforeSend,
  composerPlaceholder,
  composerHint,
  sendingHeldReason: ownerHeldReason,
  onOpeningPromptSent,
}: AgentNativeTabProps & {
  /** Whether the coordinator's opening prompt was accepted, once that is known. */
  onOpeningPromptSent?: (accepted: boolean) => void;
}) {
  const restarting = useNativeAgentProjectionStore((state) =>
    state.restarting.has(data.environmentId),
  );
  const sendingHeldReason = restarting ? "Restarting the backend…" : ownerHeldReason;
  const isReadOnlyCoordinator = executionPolicy === "coordinator-read-only";
  // Pipeline reviewers can be backed by plan-mode sessions for read-only
  // execution. The pipeline owns mode changes and dispatches fixes separately.
  const isPipelineReview = isReviewTab && tabId.startsWith("build-pipeline-session:");
  const sendingHeld = sendingHeldReason !== undefined;
  // A bug report's session runs in its own scratch directory, like a
  // coordinator without an Environment record or pane layout behind it.
  const reportId = bugReportIdFromRuntimeId(data.environmentId);
  const isBugReport = reportId !== null;
  const hasEnvironmentRecord = !isReadOnlyCoordinator && !isBugReport;
  const platform = data.platform!;
  const adapter = getNativeAgentAdapter(platform);
  const label = adapter.label;
  const config = useConfigStore((state) => state.config);
  // Only the fields this tab reads: the environment record changes for status,
  // activity, pull request and name updates it does not use, and each of those
  // would otherwise re-render the tab and its transcript.
  const {
    envAgentSettings,
    envInitialPrompt,
    envProjectId,
    envSetupPhase,
    envWorktreePath,
    hasEnvironment,
    hasStartupAgentSession,
    pendingAgentLaunch,
    startupAgentFailed,
  } = useEnvironmentStore(
    useShallow((state) => {
      const env = state.environments.find((e) => e.id === data.environmentId);
      return {
        envAgentSettings: env?.agentSettings,
        envInitialPrompt: env?.initialPrompt,
        envProjectId: env?.projectId,
        envSetupPhase: env?.setupPhase,
        envWorktreePath: env?.worktreePath,
        hasEnvironment: env !== undefined,
        hasStartupAgentSession: env?.startupAgentSession !== undefined,
        pendingAgentLaunch: env?.pendingAgentLaunch === true,
        startupAgentFailed: env?.startupAgentSession?.status === "error",
      };
    }),
  );
  // The whole tier chain in one call, for this platform only. A model belongs
  // to its own platform's catalogue, so nothing here can hand one platform's id
  // to another.
  const configured = resolvedPlatformSettings(
    config,
    envProjectId ?? coordinatorProjectId,
    { agentSettings: envAgentSettings },
    platform,
  );
  const configuredModel = configured.model;
  const configuredReasoning = configured.reasoningEffort;
  // Subscribed to the host-wide lists only: the first render no longer waits
  // for the startup catalogue read (UI-performance item 1003), so a tab
  // restored before it lands starts on the bundled fallback and must follow
  // the real catalogue when it arrives rather than keep the fallback's answer.
  const catalogModels = useAgentModelCatalogStore(
    useShallow((state) => ({
      claudeModels: state.claudeModels,
      codexModels: state.codexModels,
      cursorModels: state.cursorModels,
      grokModels: state.grokModels,
      piModels: state.piModels,
      antigravityModels: state.antigravityModels,
    })),
  );
  const speedCatalog = useMemo(() => buildReviewModelCatalog(catalogModels), [catalogModels]);
  const multiReviews = useNodeScope().store(multiReviewStore);
  // The node this tab's drafts live on: the scope `useNativeComposeStore` reads.
  const composeScope = useNodeScope();
  const composeDrafts = composeScope.store(nativeComposeStore);
  // The same node's pane layouts (plan item 3013).
  const paneLayouts = composeScope.store(paneLayoutStore);
  const speedCompatible = modelSupportsSpeed(
    platform,
    speedCatalog,
    initialAgentModel ?? configuredModel,
  );
  const configuredFastMode = speedCompatible ? configured.fastMode : undefined;
  const configuredParameterValues = useMemo(
    () =>
      platform === "claude"
        ? claudeNativeParameterValues({
            claudeThinkingMode: configured.claudeThinkingMode,
            claudeContext1m: configured.claudeContext1m,
            claudeChrome: configured.claudeChrome,
          })
        : undefined,
    [configured.claudeChrome, configured.claudeContext1m, configured.claudeThinkingMode, platform],
  );
  // Coordinator runtimes deliberately have no Environment record: they run
  // against the project's checkout under their own read-only lifecycle. The
  // ordinary worker setup gate would otherwise classify that absence as
  // permanently pending and its override action cannot target a synthetic ID.
  const setupPending = hasEnvironmentRecord && isSetupBlocked({ setupPhase: envSetupPhase });
  const inputRef = useRef<MentionableInputRef>(null);
  const inputContainerRef = useRef<HTMLDivElement>(null);
  const initialPromptSentRef = useRef(false);
  // The projection rewrites `data.sessionId` to whatever session the tab ends
  // up connected to, so the id the tab was *asked* to resume has to be captured
  // before that can happen. Render reads the state; the startup-prompt effect
  // reads the ref. Neither is ever updated.
  const [requestedResumeSessionId] = useState(data.sessionId);
  const requestedResumeSessionIdRef = useRef(requestedResumeSessionId);
  const [optimisticPrompts, setOptimisticPrompts] = useState<readonly OptimisticPrompt[]>([]);
  const removeOptimisticRequest = useCallback((requestId: string) => {
    setOptimisticPrompts((current) => current.filter((prompt) => prompt.requestId !== requestId));
  }, []);
  /**
   * The session with a prompt drawn as sent before its dispatch has settled:
   * a typed prompt (whose draft leaves the composer meanwhile) or a failed
   * turn's Retry, which owns no draft. The transcript's waiting indicator shows meanwhile.
   */
  const [promptInTranscript, setPromptInTranscript] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [queueDialogOpen, setQueueDialogOpen] = useState(false);
  // Why steering left a queued prompt where it is, by queue item id, so its
  // row keeps saying so while it waits for the turn to end.
  const [steerRefusals, setSteerRefusals] = useState<ReadonlyMap<string, string>>(() => new Map());
  // Why the last "Interrupt and send" on a waiting message did not work, by steer.
  const [waitingInterruptProblems, setWaitingInterruptProblems] = useState<
    ReadonlyMap<string, string>
  >(() => new Map());
  const [queueEditPending, setQueueEditPending] = useState(false);
  // Reserve synchronously: events can arrive before React commits the disabled UI.
  const queueEditPendingRef = useRef(false);
  // A tab opened to resume a chosen conversation skips the picker.
  const [resumeDialogOpen, setResumeDialogOpen] = useState(
    initialResumeOpen === true && !initialResume,
  );
  /**
   * A tab opened only to resume creates no provider session of its own. The
   * backend resumes into a tab with no mapping, so the session is created only
   * if the picker is dismissed, as it would have been on mount. Creating it
   * first and closing it after the resume left an empty conversation behind
   * on OpenCode and Grok, and briefly a Grok agent process.
   */
  const [awaitingResumeChoice, setAwaitingResumeChoice] = useState(
    initialResumeOpen === true && !data.sessionId,
  );
  const [forkInFlight, setForkInFlight] = useState(false);
  const [planTransitionPending, setPlanTransitionPending] = useState(false);
  const [suggestionDismissPending, setSuggestionDismissPending] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Retry and discard both raise the session's dispatch flag, which is also what
  // hides the recovery card. Tracking them separately keeps the card mounted and
  // its buttons disabled for the duration, instead of making the card vanish the
  // instant the user acts on it.
  const [resolvingDispatch, setResolvingDispatch] = useState<"retry" | "discard" | null>(null);
  const isResolvingDispatch = resolvingDispatch !== null;
  // A recovery error belongs to the earlier message, never to the next draft.
  const [dispatchFeedback, setDispatchFeedback] = useState<{
    requestId: string;
    error?: string;
  } | null>(null);
  // A newer composer error replaces older recovery feedback: a command allowed
  // while a request is parked must still show why it failed.
  const showComposerError = useCallback((error: string) => {
    setDispatchFeedback(null);
    setSendError(error);
  }, []);
  const [retryingRead, setRetryingRead] = useState<Promise<unknown> | null>(null);
  const showReadProgress = useDelayedFlag(retryingRead !== null, { delayMs: 200 });
  const showDispatchProgress = useDelayedFlag(isResolvingDispatch, {
    delayMs: 200,
    attemptKey: resolvingDispatch,
  });
  const [earlierRequest, setEarlierRequest] = useState<{ sessionKey: string } | null>(null);
  const [dismissedPlanReviewId, setDismissedPlanReviewId] = useState<string | null>(null);
  const forkLatchRef = useRef(false);
  const submitInFlightRef = useRef(false);
  const transcriptConfirmedRequestIdRef = useRef<string | null>(null);
  const reconcileReplacedSession = useCallback(
    async (replacement: {
      requestedProviderSessionId: string;
      replacementProviderSessionId: string;
    }) => {
      const key = createSessionKey(data.environmentId, tabId);
      const composeStore = composeDrafts.getState();
      const held = nativeComposeDraft(composeStore, key).heldSubmit;
      if (
        held &&
        (held.sessionId === undefined || held.sessionId === replacement.requestedProviderSessionId)
      ) {
        composeStore.updateDraft(key, {
          heldSubmit: undefined,
          submissionError: HELD_SUBMIT_CONVERSATION_CHANGED,
        });
      }
      if (!tabId.startsWith("multi-review-fix:")) return;
      const workflow = await backendForScope(composeScope).recoverMultiReviewAddressFindingsSession(
        {
          environmentId: data.environmentId,
          tabId,
          expectedProviderSessionId: replacement.requestedProviderSessionId,
          replacementProviderSessionId: replacement.replacementProviderSessionId,
        },
      );
      paneLayouts
        .getState()
        .updateTabNativeSessionId(
          tabId,
          replacement.replacementProviderSessionId,
          data.environmentId,
        );
      multiReviews.getState().replaceWorkflow(workflow);
    },
    [composeScope, data.environmentId, multiReviews, tabId, composeDrafts, paneLayouts],
  );
  // Only what the tab derives from its draft: a keystroke changes none of it,
  // so typing renders the composer and not this tab (UI-performance 2001).
  const draft = useNativeComposeStore(
    useShallow((state) =>
      tabDraftView(nativeComposeDraft(state, createSessionKey(data.environmentId, tabId))),
    ),
  );
  const heldSubmit = draft.heldSubmit;
  const {
    sessionKey,
    runtimeProjection: projection,
    transcriptPreview,
    runtimeError,
    resumeSessionReplacement,
    isRefreshing,
    hasCompletedRead,
    transcriptAvailability,
    transcriptRefreshing,
    transcriptWidening,
    transcriptError,
    unreadResultPending,
    transcriptHistoryStalled,
    freshTabSessionId,
    unreadRead,
    sessionStateAvailability,
    sessionStateRefreshing,
    pushRecovering,
    sessionStateError,
    isDispatching: runtimeIsDispatching,
    connect,
    refresh,
    sessionEstablished,
    send,
    stop,
    stopBackgroundTask,
    dismissSuggestedPrompt,
    updateControls,
    resolveInteraction,
    dismissAsyncQuestion,
    holdInteraction,
    approveInteractionAndRemember,
    enqueue,
    removeQueued,
    steerQueued,
    interruptWaitingSteer,
    moveQueued,
    beginQueuedEdit,
    renewQueuedEdit,
    finishQueuedEdit,
    retryQueue,
    retryRecoverableDispatch,
    discardRecoverableDispatch,
    listResumable,
    setResumableArchived,
    resume,
    performAction,
    refreshModels,
    refreshCommands,
    loadToolDetails,
    toolOutputTail,
    loadEarlierMessages,
    canLoadEarlierAutomatically,
    hasRetainedHistory,
  } = useNativeAgentSession<NativeMessage>({
    platform,
    environmentId: data.environmentId,
    tabId,
    initialAgentModel,
    initialReasoningEffort,
    defaultAgentModel: configuredModel,
    defaultReasoningEffort: configuredReasoning,
    initialProviderSessionId: data.sessionId,
    requireExistingResumeSession: data.requireExistingResumeSession,
    onResumeSessionReplaced: reconcileReplacedSession,
    // A substituted model is reported by the session itself (a projection
    // notice), which also covers a session its first prompt created.
    // A *new* mode-capable tab starts in build. Left undefined it would adopt
    // whatever mode the provider happens to report. A resumed session is
    // excluded deliberately: that thread already has a mode, and forcing build
    // would silently move a conversation the user left in plan.
    initialConversationMode:
      initialConversationMode ??
      (adapter.capabilities.composer.mode && !data.sessionId ? "build" : undefined),
    // One-shot launch options have already been checked by the workflow that
    // snapshotted them. Only tier-derived defaults need protection from a
    // later model change leaving an incompatible stored value behind.
    initialFastMode,
    initialExecutionProfileId,
    defaultFastMode: configuredFastMode,
    defaultParameterValues: configuredParameterValues,
    isActive,
    enabled: !restarting && !setupPending && !draft.submissionPending && !awaitingResumeChoice,
    sendingHeld,
  });
  const isDispatching = runtimeIsDispatching || draft.submissionPending;
  const noticeSessionIdentity = `${platform}\u0000${data.environmentId}\u0000${projection?.sessionId ?? data.sessionId ?? sessionKey}`;
  const dismissedNoticeIds = useNativeNoticeDismissalStore(
    (state) =>
      state.sessions.find((session) => session.sessionIdentity === noticeSessionIdentity)
        ?.occurrenceIds ?? EMPTY_DISMISSED_NOTICE_IDS,
  );
  const dismissNotice = useNativeNoticeDismissalStore((state) => state.dismiss);
  const reconcileNoticeDismissals = useNativeNoticeDismissalStore((state) => state.reconcile);
  const noticeDismissalsReady = useNoticeDismissalsReady();
  const [releasedDispatchNotices, setReleasedDispatchNotices] = useState<
    Array<{ sessionIdentity: string; noticeId: string }>
  >([]);
  const activeNoticeIds = useMemo(
    () => [
      ...(projection?.notices ?? []).map(nativeNoticeDismissalId),
      // A response can arrive before its notice. Keep these dismissals through
      // intervening projections so a delayed notice cannot toast the same error.
      ...releasedDispatchNotices
        .filter((notice) => notice.sessionIdentity === noticeSessionIdentity)
        .map((notice) => notice.noticeId),
    ],
    [noticeSessionIdentity, projection?.notices, releasedDispatchNotices],
  );
  const noticeToastRecordsRef = useRef(new Map<string, string>());
  const programmaticNoticeDismissalsRef = useRef(new Set<string>());
  const noticeToastsMountedRef = useRef(false);
  useEffect(() => {
    // An absent projection means rehydration is still in flight, not that every
    // condition recovered. Only an authoritative snapshot may retire a
    // dismissal and allow a later recurrence to surface again.
    if (!noticeDismissalsReady || !projection || projection.runtimeHealthAuthoritative === false)
      return;
    reconcileNoticeDismissals(noticeSessionIdentity, activeNoticeIds);
  }, [
    activeNoticeIds,
    noticeDismissalsReady,
    noticeSessionIdentity,
    projection,
    reconcileNoticeDismissals,
  ]);
  const updateDraft = useNativeComposeStore((state) => state.updateDraft);
  const editComposerDraft = useNativeComposeStore((state) => state.editComposerDraft);
  const hideSentDraft = useNativeComposeStore((state) => state.hideSentDraft);
  const uncoverSentDraft = useNativeComposeStore((state) => state.uncoverSentDraft);
  const clearSentDraft = useNativeComposeStore((state) => state.clearSentDraft);
  const consumeBrowserAnnotations = useNativeComposeStore(
    (state) => state.consumeBrowserAnnotations,
  );
  /*
   * The settings a queued prompt carried, when its transferred draft reached
   * this composer through recovery rather than this tab's own edit (which
   * applies them before the transfer). Applied once, below, when the session
   * accepts settings changes; a later choice by the user is never overridden.
   */
  const recoveredTransferControlsRef = useRef<Record<string, unknown> | null>(null);
  const draftRestoreGeneration = useNativeComposeDraftPersistence(
    platform,
    data.environmentId,
    sessionKey,
    nativeComposePersistence(composeDrafts),
    "agent-native",
    composeScope,
    undefined,
    () => Boolean(paneLayouts.getState().findPaneWithTab(tabId, data.environmentId)),
    (value) => {
      const controls = transferredDraftControls(value.metadata);
      recoveredTransferControlsRef.current = Object.keys(controls).length > 0 ? controls : null;
    },
  );
  const addTranscriptAnnotation = useCallback(
    (selectedText: string): TranscriptAnnotation | null => {
      if (queueEditPendingRef.current || submitInFlightRef.current || isDispatching) return null;
      const text = normalizeTranscriptAnnotationText(selectedText);
      if (!text) return null;
      const current = nativeComposeDraft(composeDrafts.getState(), sessionKey);
      // Migrated references are links, not prompt content: they do not use
      // up the per-prompt allowance.
      if (sendableTranscriptAnnotations(current.annotations).length >= MAX_TRANSCRIPT_ANNOTATIONS) {
        toast.error(`A prompt can include up to ${MAX_TRANSCRIPT_ANNOTATIONS} annotations`);
        return null;
      }
      const annotation = { id: crypto.randomUUID(), text, comment: "" };
      updateDraft(sessionKey, { annotations: [...current.annotations, annotation] });
      return annotation;
    },
    [isDispatching, sessionKey, updateDraft, composeDrafts],
  );
  const updateTranscriptAnnotationComment = useCallback(
    (annotationId: string, comment: string) => {
      if (queueEditPendingRef.current || submitInFlightRef.current || isDispatching) return;
      const current = nativeComposeDraft(composeDrafts.getState(), sessionKey);
      updateDraft(sessionKey, {
        annotations: current.annotations.map((annotation) =>
          annotation.id === annotationId
            ? { ...annotation, comment: normalizeTranscriptAnnotationComment(comment) }
            : annotation,
        ),
      });
    },
    [isDispatching, sessionKey, updateDraft, composeDrafts],
  );
  // Back to the prompt once a comment is entered, so the user can keep
  // typing or press Enter again to send.
  const focusComposerAfterAnnotationComment = useCallback(() => {
    const { text } = nativeComposeDraft(composeDrafts.getState(), sessionKey);
    inputRef.current?.focusAtEnd(text);
  }, [sessionKey, composeDrafts]);
  const clearTabInitialPrompt = usePaneLayoutStore((state) => state.clearTabInitialPrompt);
  const clearTabAgentHandoff = usePaneLayoutStore((state) => state.clearTabAgentHandoff);
  // The session's own capabilities once its projection arrives: the
  // projection is the platform table narrowed by what this session offers.
  const attachmentCapabilities =
    projection?.capabilities?.attachments ?? adapter.capabilities.attachments;
  const canSearchFiles = attachmentCapabilities.files || attachmentCapabilities.images;
  // The `@` menu's open state lives here, where the file index is read for
  // the queue editor too; its query and highlight live in the composer.
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const fileSearch = useFileSearch(
    data.containerId,
    envWorktreePath ?? coordinatorWorkspacePath,
    fileMenuOpen,
    "composer",
  );
  // A home draft's project and worker chips are sent as the directory has
  // them now; only a draft holding one observes the directory.
  const draftNamesDirectory = useNativeComposeStore(
    (state) =>
      mentionHomeDirectory &&
      nativeComposeDraft(state, sessionKey).mentions.some(isDirectoryMention),
  );
  const serializeForLLM = useHomeMentionSerializer(draftNamesDirectory);
  // Bound after `submit` exists; the menu's "Send as text" only needs a stable handle.
  const sendAsTextRef = useRef<() => void>(() => {});
  const sendDraftAsText = useCallback(() => sendAsTextRef.current(), []);
  const commandClassifier = useNativeCommandClassifier({
    platform,
    agentLabel: label,
    sessionKey,
    sessionId: projection?.sessionId,
    slashCommands: projection?.slashCommands,
    catalogue: projection?.slashCommandCatalogue,
    selection: draft.commandSelection,
    updateDraft,
  });
  const classifyCommand = commandClassifier.classify;
  const literalOfferText = commandClassifier.literalOfferText;
  const offerLiteralForDraft = useNativeComposeStore(
    (state) =>
      literalOfferText !== null &&
      nativeComposerContent(nativeComposeDraft(state, createSessionKey(data.environmentId, tabId)))
        .text === literalOfferText,
  );
  const backendOwnsStartupPrompt =
    tabId === STARTUP_AGENT_TAB_ID && (pendingAgentLaunch || hasStartupAgentSession);
  const {
    favorites: allFavorites,
    toggleFavorite,
    reorderFavorites: reorderAllFavorites,
  } = useAgentModelFavorites();
  // The tab's platform is locked, so a favourite on any other platform is a
  // model it cannot switch to; hidden, and kept in place when reordering.
  const favorites = useMemo(
    () => allFavorites.filter((favorite) => favorite.platform === platform),
    [allFavorites, platform],
  );
  const reorderFavorites = useCallback(
    (reorderedVisible: AgentModelRef[]) => {
      const merged = mergeReorderedFavoriteModels(allFavorites, favorites, reorderedVisible);
      if (merged) reorderAllFavorites(merged);
    },
    [allFavorites, favorites, reorderAllFavorites],
  );
  // An "open full conversation" request parked for this tab outranks the
  // activation policy, whichever effect happens to run first.
  const scrollTargetNodeId = useScopesWithCommandFallback().scope.nodeId;
  const explicitScrollTargetPending = useConversationScrollTargetStore((state) =>
    state.targets.has(
      conversationScrollTargetKey({
        nodeId: scrollTargetNodeId,
        environmentId: data.environmentId,
        tabId,
      }),
    ),
  );
  const { isAtBottom, scrollToBottom, scrollToIndex, virtuosoRef, scrollProps } =
    useVirtuosoScrollState({
      // A pane the mobile switcher hid is still laid out where the user left it.
      isActive: isActive || hiddenByLayout,
      persistKey: sessionKey,
      environmentId: data.environmentId,
      // Returning respects intent: a follower catches up to the latest
      // message, a reader who scrolled away comes back to their place.
      activation: "respect-intent",
      explicitTargetPending: explicitScrollTargetPending,
    });

  /*
   * Claude reports subagents and background tasks as ordinary tool rows plus a
   * separate authoritative task snapshot. Joining them here is what lets both
   * render as the shared agent card, rather than as a provider-specific list
   * beside the transcript. Every other provider already states the lifecycle on
   * the part itself, so this pass is a no-op for them. A build pipeline stage
   * runs the same hooks (`PipelineSessionTranscript`).
   */
  // How the last turn ended (a provider error, a stop) arrives with session
  // state on the progressive path, beside the transcript rather than in it.
  const sourceMessages = useMemo(
    () =>
      withNativeTerminalMessages(
        projection?.messages ?? EMPTY_PROJECTION_MESSAGES,
        projection?.terminalMessages,
      ),
    [projection?.messages, projection?.terminalMessages],
  );
  const decorateClaudeTasks = useClaudeBackgroundTaskDecorator(
    platform,
    projection?.backgroundTasks,
    {
      // Whether the snapshot says no turn is running. A Claude subagent launch
      // with no result and no live task is then not running either
      // (agent-engines.md, "Sub-agent card states").
      turnSettled: projection?.turn.phase === "idle" || projection?.turn.phase === "error",
      turnStartedAt: projection?.turn.startedAt,
    },
  );
  const decoratedMessages = useMemo(
    () => decorateClaudeTasks(sourceMessages),
    [decorateClaudeTasks, sourceMessages],
  );
  // One injected prompt can carry several batched messages; each one becomes
  // its own mail tile. A goal turn is the loop's text, never something the
  // user typed. Each presentation is cached on its source row, so a settled
  // row keeps its object while the live row streams (plan item 2004).
  const normalizedMessages = useMemo(
    () => presentPeerMailRows(normalizeNativeMessages(decoratedMessages), presentCarrierRow),
    [decoratedMessages],
  );
  // Tabs persisted before the presentation flag existed still carry this
  // workflow-owned ID. Keep their backend structured result out of view too.
  const withholdStructuredOutput =
    hideStructuredOutput === true || tabId.startsWith("multi-review-review:");
  // Awareness notices wait in the coordinator's mailbox for a turn other mail
  // starts; each one's one-line row is drawn from there until that carrier arrives.
  const awarenessRows = usePendingAwarenessRows(
    data.environmentId,
    tabId,
    Boolean(coordinatorProjectId),
  );
  const earlierHistoryUnloaded = projection?.messageWindow?.canLoadEarlier === true;
  const presentedProviderMessages = useMemo(
    () =>
      withAwarenessRows(
        withholdStructuredOutput
          ? hideMachineOutputText(normalizedMessages, { stripTrailingPayload: true })
          : normalizedMessages,
        awarenessRows,
        { earlierHistoryUnloaded },
      ),
    [awarenessRows, earlierHistoryUnloaded, normalizedMessages, withholdStructuredOutput],
  );
  const handoff = useAgentHandoff(
    agentHandoffId,
    platform,
    data.environmentId,
    presentedProviderMessages,
    consumedAgentHandoffId,
  );
  /**
   * The authoritative rows the composer could see when a prompt was submitted.
   *
   * Memoized rather than rebuilt per render: this is read once per submit, and
   * a streaming turn re-renders on every projection frame, where an unmemoized
   * pass over the whole transcript is pure cost. The same pass answers whether
   * any of them is the user's (plan item 2004, U-7).
   */
  const authoritativeTranscript = useMemo(() => {
    const ids = new Set<string>();
    let hasUserMessage = false;
    for (const message of normalizedMessages) {
      if (isClientOnlyNativeMessage(message)) continue;
      ids.add(message.id);
      if (message.role === "user") hasUserMessage = true;
    }
    return { ids, hasUserMessage };
  }, [normalizedMessages]);
  const visibleAuthoritativeMessageIds = authoritativeTranscript.ids;
  const projectedSessionId = projection?.sessionId;
  const reconciledPrompts = useMemo(
    () => reconcileOptimisticPrompts(optimisticPrompts, normalizedMessages, projectedSessionId),
    [normalizedMessages, optimisticPrompts, projectedSessionId],
  );
  const optimisticPrompt = reconciledPrompts.findLast((prompt) => !prompt.echoId);
  // A remount can recover a draft's last dispatch without its provisional row.
  const savedConfirmation = draft.pendingTranscriptConfirmation;
  const recoveredEcho = useMemo(() => {
    if (
      !savedConfirmation ||
      reconciledPrompts.some((row) => row.requestId === savedConfirmation.requestId)
    )
      return false;
    const lastEcho = normalizedMessages.findLastIndex((row) =>
      reconciledPrompts.some((prompt) => prompt.echoId === row.id),
    );
    return findPromptEcho(normalizedMessages, savedConfirmation, projectedSessionId, lastEcho) >= 0;
  }, [normalizedMessages, projectedSessionId, reconciledPrompts, savedConfirmation]);
  /*
   * The opening prompt renders the moment the tab opens, not when the provider
   * finally echoes it. Creating the session (or, for a backend-owned launch,
   * waiting on the backend's dispatch) takes seconds, and without this the tab
   * sat on the connecting logo and the prompt seemed to arrive late. A tab
   * resuming a conversation is excluded: its prompt belongs after history that
   * has not loaded yet. The submitted prompt's own bubble supersedes this one.
   */
  const [startupPromptState, setStartupPromptState] = useState(
    INITIAL_STARTUP_PROMPT_PREVIEW_STATE,
  );
  const startupPromptInput = {
    source: requestedResumeSessionId
      ? undefined
      : backendOwnsStartupPrompt
        ? envInitialPrompt
        : initialPrompt,
    backendOwned: backendOwnsStartupPrompt,
    tabInitialPrompt: initialPrompt,
    hasAuthoritativeMessages: visibleAuthoritativeMessageIds.size > 0,
    hasAuthoritativeUserMessage: authoritativeTranscript.hasUserMessage,
    sendFailed: sendError !== null,
    launchFailed: startupAgentFailed && !pendingAgentLaunch,
  };
  // The clock is read in the updater, never in render; the render-time call
  // only asks whether anything changed.
  if (
    nextStartupPromptPreviewState(startupPromptState, startupPromptInput, () => "") !==
    startupPromptState
  ) {
    setStartupPromptState((current) =>
      nextStartupPromptPreviewState(current, startupPromptInput, () => new Date().toISOString()),
    );
  }
  const openingPreview =
    coordinatorOpeningPrompt &&
    !reconciledPrompts.some((row) => row.requestId === coordinatorOpeningPrompt.requestId)
      ? coordinatorOpeningPrompt
      : null;
  const tabStartupPromptPreview = optimisticPrompt ? null : startupPromptState.preview;
  const startupPromptPreview = openingPreview ?? tabStartupPromptPreview;
  // The draft is the launch's own until it settles; the unassigned composer
  // drew these attachments with the prompt, and the submitted row draws them again.
  const startupPromptAttachments = beforeSend ? draft.attachments : undefined;
  const turnStopMarker = useNativeAgentProjectionStore((state) =>
    state.turnStopMarkers.get(sessionKey),
  );
  const displayMessages = useMemo(() => {
    const providerBase =
      turnStopMarker &&
      turnStopMarker.sessionId === projectedSessionId &&
      !handoff.displayMessages.some(
        (message) => message.role === "system" && message.content === TURN_STOPPED_BY_USER,
      )
        ? [
            ...handoff.displayMessages,
            {
              id: `native-stop:${turnStopMarker.sessionId}:${turnStopMarker.createdAt}`,
              role: "system" as const,
              content: TURN_STOPPED_BY_USER,
              parts: [{ type: "text" as const, content: TURN_STOPPED_BY_USER }],
              createdAt: turnStopMarker.createdAt,
            },
          ]
        : handoff.displayMessages;
    const base = openingPreview
      ? [
          createOptimisticNativeMessage(
            coordinatorOpeningPromptMessageId(sessionKey, openingPreview.requestId),
            openingPreview.text,
            startupPromptAttachments,
            openingPreview.createdAt,
          ),
          ...providerBase,
        ]
      : tabStartupPromptPreview
        ? [
            createStartupPromptPreviewMessage(
              sessionKey,
              tabStartupPromptPreview,
              startupPromptAttachments,
            ),
            ...providerBase,
          ]
        : providerBase;
    return placeOptimisticPrompts(base, reconciledPrompts);
  }, [
    handoff.displayMessages,
    openingPreview,
    projectedSessionId,
    reconciledPrompts,
    sessionKey,
    startupPromptAttachments,
    tabStartupPromptPreview,
    turnStopMarker,
  ]);
  // Raw rendered IDs are for placement. The normalized authoritative IDs
  // above are for echo detection and can advance while preflight is running.
  const visibleDisplayMessageIds = useMemo(() => {
    const previewId = startupPromptPreviewMessageId(sessionKey);
    const optimisticId = beforeSend === undefined ? `optimistic-native:${sessionKey}` : null;
    const ids: string[] = [];
    for (const message of displayMessages) {
      if (message.id !== previewId && message.id !== optimisticId) ids.push(message.id);
    }
    return ids;
  }, [beforeSend, displayMessages, sessionKey]);
  /*
   * The transcript as last committed, for a submit that has waited on its
   * pre-send check: rows that arrived meanwhile (mail, another window's prompt)
   * predate the dispatch, and cannot confirm it.
   */
  const committedTranscriptRef = useRef({
    sessionId: projectedSessionId,
    messageIds: visibleAuthoritativeMessageIds,
    displayIds: visibleDisplayMessageIds,
  });
  useLayoutEffect(() => {
    committedTranscriptRef.current = {
      sessionId: projectedSessionId,
      messageIds: visibleAuthoritativeMessageIds,
      displayIds: visibleDisplayMessageIds,
    };
  }, [projectedSessionId, visibleAuthoritativeMessageIds, visibleDisplayMessageIds]);
  /*
   * Tasks the transcript cannot show: the launch fell outside the loaded
   * window, or the tab resumed a session whose earlier turns were trimmed. The
   * snapshot still describes them and still accepts a stop, so they are given
   * the transcript row they are missing — which is what puts them at transcript
   * width, at the bottom while they run, and holding their position once they
   * settle, exactly like a child the transcript did capture.
   *
   * A settled task keeps a row when the backend's settle stamp lands inside the
   * loaded window — it stopped somewhere the reader can see. One that settled
   * before the window begins gets none, because rendering every terminal task in
   * the snapshot would drop a pile of finished cards into a transcript that
   * never mentioned them. Deliberately not "whatever this tab happened to watch
   * go live": that answer would differ between tabs and reset on reload.
   */
  // The tasks an agent launched render inside that agent's card, wherever the
  // transcript puts it; the rowless rows leave them out.
  const backgroundTaskTranscript = useBackgroundTaskRows(
    displayMessages,
    projection?.backgroundTasks,
  );
  const childBackgroundTasks = backgroundTaskTranscript.childBackgroundTasks;
  /*
   * The transcript the reader sees, rowless tasks included. The announcement
   * reads it too: a live task is worth announcing whether or not the loaded
   * window happens to contain the row that launched it.
   */
  /*
   * The user's `!` commands, placed by when they started among the rows the
   * transcript already has. Backend-owned (`list_user_commands`), so a hidden
   * or reloaded tab shows the same cards; the agent's next prompt carries them.
   */
  const { commands: userCommands, refresh: refreshUserCommands } = useUserCommands(
    data.environmentId,
    tabId,
  );
  // Requests an Orkestrator permission rule answered in this session (todo 0723 (retired)).
  const ruleSession = usePermissionRuleSession(data.environmentId, platform, sessionKey);
  /*
   * A shell command the agent ran here that waits on the user (a sign-in link,
   * a code, a password). The user's own `!` commands show theirs on the card.
   */
  const promptEnvironments = useMemo(() => [data.environmentId], [data.environmentId]);
  const environmentPrompts = useHumanPrompts(promptEnvironments);
  const floatingNotices = useInFloatingNoticeLayer();
  const agentPrompts = useMemo(
    () =>
      environmentPrompts.filter(
        (entry) => entry.tabId === tabId && entry.source !== "user-command",
      ),
    [environmentPrompts, tabId],
  );
  // Offered only where the loop has passed its live run (D14), and only in an
  // environment's own tabs: the backend refuses a coordinator or a bug report.
  const goalsAvailable =
    hasEnvironmentRecord &&
    (projection?.capabilities ?? adapter.capabilities).actions?.goal === true;
  const sessionGoal = goalsAvailable ? projection?.goal : undefined;
  const planDecisions = projection?.planDecisions;
  // Goal status and sub-agent batch rows are rebuilt from session state the
  // backend decodes afresh on every poll. Keeping each one's object while its
  // content is equal lets the passes below (pinning, artifact merge) treat it
  // as the settled row it is and skip it (plan item 2004, U-7).
  const [sessionRowIdentity] = useState(() => new TranscriptRowIdentity<NativeMessage>());
  const transcriptMessages = useMemo(() => {
    // Cleanup notices and a card for each rowless task (`useBackgroundTaskRows`).
    const base = backgroundTaskTranscript.messages;
    const withCommands = userCommands.length === 0 ? base : withUserCommandRows(base, userCommands);
    const withRules =
      ruleSession.applications.length === 0
        ? withCommands
        : withPermissionRuleRows(withCommands, ruleSession.applications, ruleSession.rules);
    const canLoadEarlier = projection?.messageWindow?.canLoadEarlier === true;
    const withGoal = sessionGoal
      ? withGoalStatusRows(withRules, sessionGoal, { canLoadEarlier })
      : withRules;
    const withPlans = planDecisions
      ? withPlanDecisionRows(withGoal, planDecisions, { canLoadEarlier })
      : withGoal;
    return sessionRowIdentity.stabilize(
      withSuborkGroupRows(withPlans, projection?.suborks, { canLoadEarlier }),
    );
  }, [
    sessionRowIdentity,
    backgroundTaskTranscript.messages,
    projection?.messageWindow?.canLoadEarlier,
    planDecisions,
    projection?.suborks,
    sessionGoal,
    ruleSession.applications,
    ruleSession.rules,
    userCommands,
  ]);
  const agentActivityAnnouncement = useNativeAgentActivityAnnouncement(
    transcriptMessages,
    sessionKey,
  );
  /*
   * Only the backend transcript supplies positions: a row this tab synthesised
   * for a rowless task is a card, not a place in the conversation.
   */
  const addressFindingsReport = useMultiReviewStore((state) =>
    findMultiReviewAddressFindingsReport(state.workflows.values(), tabId, data.environmentId),
  );
  const richTranscriptScope = useRichTranscriptScopeValue(
    data.environmentId,
    sessionKey,
    projection?.sessionId ?? data.sessionId ?? sessionKey,
  );
  // Lets transcript tool rows request their backend change presentations.
  const providerSessionId = projection?.sessionId ?? data.sessionId;
  const nativeChangeScope = useMemo<NativeChangeScope>(
    () => ({
      environmentId: data.environmentId,
      provider: platform,
      ...(providerSessionId ? { conversationId: providerSessionId } : {}),
    }),
    [data.environmentId, platform, providerSessionId],
  );
  const artifactPublications = useArtifactPublications(richTranscriptScope, transcriptMessages);
  const artifactPlacements = useMemo(
    () => new ArtifactPublicationPlacements(richTranscriptScope),
    [richTranscriptScope],
  );
  const canLoadEarlierHistory = projection?.messageWindow?.canLoadEarlier === true;
  // Rows built from session state decoded afresh on every poll (sub-agent
  // batches, goal status, rowless tasks, the ledger notice) have no stable
  // source object; this keeps each one's object while its content is equal.
  // Rows are matched by id and reused only when equal, so it needs no reset.
  const [rowIdentity] = useState(() => new TranscriptRowIdentity<NativeMessage>());
  const messages = useMemo(() => {
    const pinned = pinNativeAgentParts(transcriptMessages, displayMessages);
    const withEvidence = addressFindingsReport
      ? attachAddressFindingsPromptEvidence(pinned, addressFindingsReport)
      : pinned;
    return rowIdentity.stabilize(
      artifactPlacements.stabilize(
        mergeArtifactPublications(withEvidence, artifactPublications, {
          canLoadEarlier: canLoadEarlierHistory,
        }),
      ),
    );
  }, [
    rowIdentity,
    artifactPlacements,
    artifactPublications,
    canLoadEarlierHistory,
    displayMessages,
    addressFindingsReport,
    transcriptMessages,
  ]);
  // Keep saved rows out of the action, recovery and dispatch paths above and
  // below. Only the display list and its scroll controller see the preview.
  // They get the same presentation as provider rows, handoff carrier included:
  // a transferred conversation's first prompt must not show its wrapper.
  const handoffCarrierIds = handoff.carrierIds;
  const previewRows = useMemo(() => {
    if (!transcriptPreview) return null;
    const rows = presentPeerMailRows(normalizeNativeMessages(transcriptPreview), presentCarrierRow);
    const presented = withholdStructuredOutput
      ? hideMachineOutputText(rows, { stripTrailingPayload: true })
      : rows;
    return handoffCarrierIds.length > 0
      ? stripAgentHandoffCarriers(handoffCarrierIds, presented)
      : presented;
  }, [handoffCarrierIds, transcriptPreview, withholdStructuredOutput]);
  /*
   * The preview stands in for provider rows only, which are empty while it
   * shows. The imported handoff history stays ahead of it, and the user's own
   * local rows (a prompt submitted once state allowed it, its failure) follow
   * it, so a send made while the transcript is still confirming is not hidden
   * behind the saved list. Rows synthesised from session state (rowless
   * tasks, goal and sub-agent cards) wait for the transcript they belong in.
   */
  const handoffLeadingMessages = handoff.displayMessages;
  const visibleMessages = useMemo(() => {
    if (!previewRows) return messages;
    const leadingIds = new Set(handoffLeadingMessages.map((message) => message.id));
    const leading: NativeMessage[] = [];
    const trailing: NativeMessage[] = [];
    for (const message of messages) {
      if (leadingIds.has(message.id)) leading.push(message);
      else if (isOptimisticNativeMessage(message) || message.id.startsWith(ERROR_MESSAGE_PREFIX))
        trailing.push(message);
    }
    return [...leading, ...previewRows, ...trailing];
  }, [handoffLeadingMessages, messages, previewRows]);
  // "Open full conversation" (web annotations) parks a scroll target for this
  // tab; it is consumed here once the message is rendered.
  const requestActionNavigation = useCallback(
    (messageId: string) => {
      useConversationScrollTargetStore
        .getState()
        .request(
          { nodeId: scrollTargetNodeId, environmentId: data.environmentId, tabId },
          { messageId },
        );
    },
    [scrollTargetNodeId, data.environmentId, tabId],
  );
  const conversationHighlight = useConversationScrollTarget({
    environmentId: data.environmentId,
    tabId,
    isActive,
    messages,
    turnBoundaries: projection?.turnBoundaries,
    loadEarlier: coordinatorProjectId && canLoadEarlierHistory ? loadEarlierMessages : undefined,
    transcriptSettled:
      hasCompletedRead &&
      (transcriptAvailability === "current" || transcriptAvailability === "empty"),
    scrollToIndex,
  });
  // Load earlier messages keeps the reader on the row they were reading.
  const loadingEarlier = earlierRequest?.sessionKey === sessionKey;
  const loadEarlierPlace = useHeldTranscriptPlace(sessionKey);
  const loadEarlierAutomatically = useCallback(
    async (scroller: HTMLElement | null) => {
      // An opening page must leave live follow armed. History restoration
      // owns navigation and would otherwise release follow at the live tail.
      if (!scrollProps.controller.wantsFollow) {
        loadEarlierPlace.hold(scroller, scrollProps.controller);
      }
      const request = { sessionKey };
      setEarlierRequest(request);
      const opening = visit(composeScope.nodeId, data.environmentId);
      if (opening) {
        opening.pendingHistory++;
        opening.settle();
      }
      try {
        await loadEarlierMessages({ automatic: true });
      } finally {
        if (opening) {
          opening.pendingHistory--;
          opening.settle();
        }
        setEarlierRequest((current) => (current === request ? null : current));
      }
    },
    [
      composeScope,
      data.environmentId,
      loadEarlierMessages,
      loadEarlierPlace,
      scrollProps.controller,
      sessionKey,
    ],
  );
  // History the reader was in can drop under them (a bridge restart renames
  // the rows it joined to); page it back and return them to their place.
  const loadEarlierToRestorePlace = useCallback(async () => {
    const request = { sessionKey };
    setEarlierRequest(request);
    try {
      await loadEarlierMessages();
    } finally {
      setEarlierRequest((current) => (current === request ? null : current));
    }
  }, [loadEarlierMessages, sessionKey]);
  const restoringDroppedPlace = useRestorePlaceAfterHistoryDrop({
    sessionKey,
    messages: visibleMessages,
    provisional: previewRows !== null,
    controller: scrollProps.controller,
    loading: loadingEarlier,
    canLoadEarlier: canLoadEarlierHistory,
    loadEarlier: loadEarlierToRestorePlace,
    scrollToIndex,
  });
  useRestoreHeldPlace(
    loadEarlierPlace,
    visibleMessages,
    scrollToIndex,
    loadingEarlier,
    restoringDroppedPlace,
  );
  // A first-window preview widens into the full live window, which puts rows
  // above it. A reader who left the newest rows meanwhile is held on the row
  // they were reading, as for a history page; a follower keeps following.
  const wideningPlace = useHeldTranscriptPlace(sessionKey);
  useLayoutEffect(() => {
    if (!transcriptWidening) return;
    const controller = scrollProps.controller;
    let holding = false;
    const track = () => {
      if (!holding && controller.hasScroller && !controller.wantsFollow) {
        holding = true;
        // The controller re-captures the place just before the snapshot commits.
        wideningPlace.hold(null, controller);
      } else if (holding && controller.wantsFollow) {
        holding = false;
        wideningPlace.release();
      }
    };
    track();
    return controller.subscribe(track);
  }, [scrollProps.controller, transcriptWidening, wideningPlace]);
  useRestoreHeldPlace(wideningPlace, messages, scrollToIndex, transcriptWidening);
  // Opens with a history page above the live window, and pages on as the
  // reader nears the top, without the button.
  const autoLoadEarlierSentinel = useAutoLoadEarlier({
    sessionKey,
    isActive,
    settled: hasCompletedRead && transcriptAvailability === "current",
    canLoadEarlier: canLoadEarlierHistory,
    headId: projection?.messages[0]?.id,
    loading: loadingEarlier || restoringDroppedPlace,
    available: canLoadEarlierAutomatically,
    historyHeld: hasRetainedHistory,
    load: loadEarlierAutomatically,
  });
  const turnRows = useMemo(() => withGoalTurnsAsPrompts(normalizedMessages), [normalizedMessages]);
  const transcriptTail = useMemo(
    () => readTranscriptTail(normalizedMessages, turnRows),
    [normalizedMessages, turnRows],
  );
  const latestAssistantMessage = transcriptTail.latestAssistantMessage;
  // Claude answers a turn its login cannot run (none, expired, timed out,
  // revoked) with a fixed refusal as an ordinary reply. Only while it is still
  // the latest exchange: once the user sends again, the moment to sign in has
  // passed and the card would be stale history.
  const claudeLoginRefusal =
    platform === "claude" &&
    latestAssistantMessage !== undefined &&
    isClaudeLoginRefusalNotice(latestAssistantMessage) &&
    turnRows.at(-1)?.role !== "user" &&
    transcriptTail.latestAssistantIndex > transcriptTail.lastUserTurnIndex
      ? latestAssistantMessage.content
      : null;
  // The backend holds the refused prompt; the card says so only when it will
  // really go out again after a sign-in, from this client or any other.
  const signInResendPending = useSignInResendPending(
    { environmentId: data.environmentId, agent: platform, logicalSessionKey: sessionKey },
    claudeLoginRefusal === null ? undefined : latestAssistantMessage?.id,
  );
  const planContent = useMemo(
    () => extractNativePlanContent(normalizedMessages),
    [normalizedMessages],
  );

  const composer = projection?.composer;
  const signInAuthNotice = projection?.notices?.find(
    (notice) =>
      notice.kind === "auth" &&
      (notice.state === "needs-auth" ||
        notice.state === "expired" ||
        notice.state === "signed-out"),
  );
  const loginScope = useContainerLoginScope(data.containerId, platform);
  // The node this tab's agent runs on (the command node until this tab is scoped).
  const signInScope = useScopesWithCommandFallback().scope;
  // Signed in through the machine's own login rather than from this session: a
  // container that shares it, or a session on another machine whose terminal
  // sign-in would open the page over there.
  const sharedLogin =
    (loginScope === "shared" && platform !== "claude") ||
    signsInThroughMachine(platform, data.containerId, signInScope);
  const codexAuthNotice = platform === "codex" ? signInAuthNotice : undefined;
  // A Claude login that stops working mid-turn ends the turn with an ordinary
  // reply ("Failed to authenticate. API Error: 401 …"), not a terminal error
  // row, so the transcript offers no sign-in of its own. The backend's `auth`
  // notice is the structured signal for it and clears once a model answers, so
  // it pins the card. It never locks the composer. A terminal auth error row
  // after the last prompt already carries the card.
  const claudeAuthNotice =
    platform === "claude" && !transcriptTail.authFailureSinceLastUserTurn
      ? signInAuthNotice
      : undefined;
  // When this notice was first seen, for the same reason as `authRequiredSince`
  // below: the card resumes only a sign-in that finished after the failure.
  const claudeAuthNoticeKey = claudeAuthNotice
    ? (claudeAuthNotice.occurrenceId ?? claudeAuthNotice.message)
    : null;
  const [claudeAuthNoticeSeen, setClaudeAuthNoticeSeen] = useState<{
    key: string;
    at: string;
  } | null>(null);
  if (claudeAuthNoticeKey !== (claudeAuthNoticeSeen?.key ?? null)) {
    setClaudeAuthNoticeSeen(
      claudeAuthNoticeKey === null
        ? null
        : () => ({ key: claudeAuthNoticeKey, at: new Date().toISOString() }),
    );
  }
  const authenticationReadiness =
    projection?.readiness?.state === "authentication-required"
      ? projection.readiness
      : codexAuthNotice
        ? { message: codexAuthNotice.message, signIn: undefined }
        : null;
  const authenticationRequired = authenticationReadiness !== null;
  // Keep Codex account reads active until the new stored login clears the notice.
  // Read legacy sign-in routes on demand. Codex also exposes its live device
  // login here, so recover that snapshot even when readiness already names
  // the route. Account reads stay outside the routine projection path.
  const readinessSignIn = authenticationReadiness?.signIn;
  const signInReadNeeded =
    authenticationRequired && (platform === "codex" || (!sharedLogin && !readinessSignIn));
  const [signInPending, setSignInPending] = useState(false);
  const [signInDetails, setSignInDetails] = useState<{
    url?: string;
    code?: string;
    expiresAt?: number;
  } | null>(null);
  // When the lock was first seen. Claude's card only resumes a sign-in that
  // finished after the failure it answers, and a lock carries no timestamp.
  const [authRequiredSince, setAuthRequiredSince] = useState<string | null>(null);
  if (authenticationRequired !== (authRequiredSince !== null)) {
    setAuthRequiredSince(authenticationRequired ? () => new Date().toISOString() : null);
  }
  const authReadKey = `${data.environmentId}\0${platform}\0${sessionKey}`;
  const [signInStatus, setSignInStatus] = useState<{
    key: string;
    kind: string | null;
    hint?: string;
    state: "loading" | "ready" | "failed";
  } | null>(null);
  const [authReadAttempt, setAuthReadAttempt] = useState(0);
  useEffect(() => {
    if (!signInReadNeeded) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const read = async () => {
      try {
        const status = await backendForScope(composeScope).getNativeAgentAuthStatus({
          environmentId: data.environmentId,
          agent: platform,
          logicalSessionKey: sessionKey,
        });
        if (cancelled) return;
        if (!status?.signIn?.kind) throw new Error("Sign-in options are unavailable");
        const pending = normalizePendingSignIn(status.pendingSignIn);
        setSignInDetails(
          (previous) => pending ?? (status.pendingSignIn === null ? null : previous),
        );
        if (pending)
          timer = setTimeout(() => void read(), Math.min(2_000, pending.expiresAt - Date.now()));
        // A stored login can recover before its thread notice disappears.
        // Keep reconciling until the projection releases the auth lock.
        else if (platform === "codex" && isActive)
          timer = setTimeout(() => void read(), CODEX_SIGNED_OUT_REREAD_MS);
        // A signed-in account's hint is about signing out.
        const hint = status.state === "signed-in" ? undefined : status.signIn.hint;
        setSignInStatus({
          key: authReadKey,
          kind: status.signIn.kind,
          ...(hint ? { hint } : {}),
          state: "ready",
        });
      } catch {
        if (cancelled) return;
        setSignInStatus({ key: authReadKey, kind: null, state: "failed" });
        if (++failures < 3) timer = setTimeout(() => void read(), 1_000);
      }
    };
    void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    composeScope,
    signInReadNeeded,
    authReadKey,
    authReadAttempt,
    data.environmentId,
    platform,
    sessionKey,
    isActive,
  ]);
  const currentSignInStatus = readinessSignIn
    ? {
        key: authReadKey,
        kind: readinessSignIn.kind,
        ...(readinessSignIn.hint ? { hint: readinessSignIn.hint } : {}),
        state: "ready" as const,
      }
    : signInStatus?.key === authReadKey
      ? signInStatus
      : null;
  // Only confirmed terminal/none flows belong in settings. Pending and failed
  // reads cannot establish that inline sign-in is unsupported.
  const inlineSignInAvailable =
    currentSignInStatus?.kind === "browser-url" || currentSignInStatus?.kind === "device-code";
  useEffect(() => {
    if (!signInDetails?.expiresAt) return;
    const timer = setTimeout(
      () => setSignInDetails(null),
      Math.max(0, signInDetails.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [signInDetails]);
  // A sign-in that runs in the platform's own CLI opens where this agent runs:
  // the environment's terminal is local for a local tab, inside the container
  // otherwise.
  const createTerminalTab = useOptionalTerminalContext()?.createTab ?? null;
  // A local OpenCode tab signs in from Settings instead: the `opencode` on the
  // user's PATH may be another major version that keeps its logins where the
  // bundled server never looks.
  const terminalSignInCommand =
    platform === "opencode" && !data.containerId
      ? undefined
      : agentTerminalSignInCommand(platform, { awayFromBrowser: Boolean(data.containerId) });
  const openTerminalSignIn = useCallback(() => {
    if (!terminalSignInCommand) return;
    createTerminalTab?.("plain", {
      displayTitle: `${label} sign-in`,
      initialCommands: [terminalSignInCommand],
    });
  }, [createTerminalTab, label, terminalSignInCommand]);
  // The desktop shell denies window.open and target=_blank, so links must go
  // through the app's own opener (Electron shell / browser client / backend).
  const openSignInUrl = useCallback(
    (url: string) => {
      void openInBrowser(url).catch((error: unknown) => {
        toast.error(
          `Could not open the ${label} sign-in link: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    },
    [label],
  );
  const startSignIn = useCallback(() => {
    setSignInPending(true);
    setSignInDetails(null);
    void backendForScope(composeScope)
      .beginNativeAgentSignIn({
        environmentId: data.environmentId,
        agent: platform,
        logicalSessionKey: sessionKey,
        // A browser on another machine cannot reach a loopback callback on the
        // backend's, so a remote connection signs in with a device code.
        ...(isRemoteGatewayConnection(signInScope) ? { deviceCode: true } : {}),
      })
      .then((result) => {
        // Keep cancellation available even when the provider returns a bad URL.
        setSignInDetails(
          result.code
            ? { code: result.code, expiresAt: Date.now() + NATIVE_AGENT_PENDING_SIGN_IN_TTL_MS }
            : {},
        );
        if (result.url) {
          let url: URL;
          try {
            url = new URL(result.url);
            if (url.protocol !== "https:" && url.protocol !== "http:")
              throw new Error("Invalid scheme");
          } catch {
            void backendForScope(composeScope)
              .cancelNativeAgentSignIn({
                environmentId: data.environmentId,
                agent: platform,
                logicalSessionKey: sessionKey,
              })
              .catch(() => undefined);
            throw new Error("The sign-in URL is invalid");
          }
          setSignInDetails((previous) => ({ ...previous, url: url.href }));
          openSignInUrl(url.href);
        }
        if (result.code) setAuthReadAttempt((attempt) => attempt + 1);
        if (result.code) toast.info(`Enter code ${result.code} to finish signing in to ${label}`);
        else if (result.url) toast.info(`Finish signing in to ${label} in your browser`);
      })
      .catch((error: unknown) => {
        toast.error(
          `Could not start ${label} sign-in: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => setSignInPending(false));
  }, [
    composeScope,
    data.environmentId,
    label,
    openSignInUrl,
    platform,
    sessionKey,
    setAuthReadAttempt,
    signInScope,
  ]);
  // Abandoning the sign-in releases the provider's side of it too (Codex stops
  // waiting on its loopback callback or device code). A device code lapses on
  // the bridge by itself, so only an explicit abandon needs this.
  const cancelSignIn = useCallback(() => {
    setSignInDetails(null);
    void backendForScope(composeScope)
      .cancelNativeAgentSignIn({
        environmentId: data.environmentId,
        agent: platform,
        logicalSessionKey: sessionKey,
      })
      .then((result) => {
        if (!result?.cancelled) toast.warning(SIGN_IN_NOT_CANCELLED);
      })
      .catch((error: unknown) => {
        toast.error(
          `Could not cancel ${label} sign-in: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => setAuthReadAttempt((attempt) => attempt + 1));
  }, [composeScope, data.environmentId, label, platform, sessionKey, setAuthReadAttempt]);
  /*
   * The pickers show a change the moment it is made (FB-4): `pickerComposer`
   * lays each pending choice over the projected composer until the backend
   * answers. Anything sent reads `composer`, which only the backend sets.
   */
  const optimisticControls = useOptimisticComposerControls({
    composer,
    updateControls,
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : `Failed to update ${label} settings`),
  });
  const pickerComposer = optimisticControls.displayComposer;
  const resolvedComposer = useMemo(
    () =>
      withResolvedNativeComposerModel(
        pickerComposer?.models ?? [],
        pickerComposer?.selectedModelId,
        platform,
      ),
    [pickerComposer?.models, pickerComposer?.selectedModelId, platform],
  );
  const selectedModel = resolvedComposer.selectedModel;
  const selectedReasoningId =
    pickerComposer?.selectedReasoningId ?? selectedModel?.defaultReasoningId;
  const selectedReasoningLabel = selectedModel?.reasoning?.find(
    (option) => option.id === selectedReasoningId,
  )?.label;
  const resolveModelLabel = useCallback(
    (modelId: string) =>
      resolveCatalogModelLabel(
        modelId,
        resolvedComposer.models.map((model) => ({
          id: model.id,
          name: model.label,
        })),
      ),
    [resolvedComposer.models],
  );
  /** Neutral reasoning label, from whichever model advertised the option. */
  const reasoningLabel = useCallback(
    (reasoningId: string) => {
      for (const model of resolvedComposer.models) {
        const option = model.reasoning?.find((candidate) => candidate.id === reasoningId);
        if (option) return option.label;
      }
      return reasoningId;
    },
    [resolvedComposer.models],
  );
  const applyControls = optimisticControls.apply;
  const updateControlsSafely = useCallback(
    async (update: Parameters<typeof updateControls>[0], expectedModelId?: string) => {
      if (queueEditPendingRef.current) return null;
      return applyControls(update, expectedModelId);
    },
    [applyControls],
  );
  // A busy backend leaves the conversation readable. Keep genuine failures
  // from the other part visible and leave all authority checks in place.
  const { transcriptFailure, stateFailure, readDelayed } = nativeReadDelay(
    transcriptError,
    sessionStateError,
    runtimeError,
  );
  const phase = projection?.turn.phase;
  const settingsLocked =
    queueEditPending || isSubmitting || (phase !== "idle" && phase !== "error");
  const isRunning = phase === "running";
  const isProviderTurnActive =
    phase === "running" ||
    phase === "recovering" ||
    phase === "cancelling" ||
    // Held panes withhold interactions, but blocked work must still offer Stop.
    (sendingHeld && phase === "blocked");
  const isTurnActive = isDispatching || isProviderTurnActive;
  /*
   * Stop is acknowledged in the frame of the press (FB-3): the button and the
   * working indicator read "Stopping…" until the backend reports the turn
   * over or replaces it. A rejection clears only the request it belongs to.
   */
  const turnActivity = phase === "running" ? projection?.turn.activity : undefined;
  // The run a `/steer` from this tab is bound to (to-do 8107 (retired)).
  const turnRunId = projection?.turn.runId;
  const turnSessionId = projection?.sessionId;
  const stopTurnIdentity = turnRunId ?? projection?.turn.startedAt;
  const [stopRequest, setStopRequest] = useState<{
    sessionKey: string;
    sessionId: string | undefined;
    turn: string | number | undefined;
  } | null>(null);
  const stoppingThisTurn =
    isTurnActive &&
    stopRequest !== null &&
    stopRequest.sessionKey === sessionKey &&
    stopRequest.sessionId === turnSessionId &&
    stopRequest.turn === stopTurnIdentity;
  if (stopRequest && !stoppingThisTurn) setStopRequest(null);
  const isStopping = isTurnActive && (stoppingThisTurn || phase === "cancelling");
  /*
   * "Stopping" and "reconnecting" are still loading, but they mean something
   * different to the user than ordinary thinking. Derived from the neutral
   * phase, so every provider that reports one gets the label. Within a running
   * turn, a provider-reported activity refines the default indicator:
   * compaction can take a minute with no transcript movement at all.
   */
  const compacting = turnActivity?.compacting;
  const thinkingTokens = turnActivity?.thinkingTokens;
  const startingTurn = !isTurnActive && Boolean(startupPromptPreview);
  // The opening prompt is drawn while its environment is still being prepared:
  // setup progress takes the status row until the agent can start.
  const setupInTranscript =
    setupPending && envSetupPhase !== "failed" && startupPromptPreview !== null;
  // While the opening preview is still on screen nothing has come back from the
  // provider yet, so a `recovering` phase is the brand-new session not being
  // registered with its bridge yet, not a lost connection.
  const launchingSession = Boolean(startupPromptPreview);
  const phaseStatusLabel = useMemo(
    () =>
      setupInTranscript ? (
        <LaunchSetupStatus environmentId={data.environmentId} setupPhase={envSetupPhase} />
      ) : isStopping ? (
        <span role="status" className="text-xs">
          Stopping…
        </span>
      ) : (startingTurn || phase === "recovering") && launchingSession ? (
        <LaunchingAgentStatus label={label} />
      ) : phase === "recovering" ? (
        <span role="status" className="text-xs">
          {nativeRecoveringLabel(label, readDelayed)}
        </span>
      ) : (
        agentTurnActivityStatus(label, { compacting, thinkingTokens })
      ),
    [
      compacting,
      data.environmentId,
      envSetupPhase,
      isStopping,
      label,
      launchingSession,
      readDelayed,
      phase,
      setupInTranscript,
      startingTurn,
      thinkingTokens,
    ],
  );
  const turnStartedAt =
    projection?.turn.startedAt ??
    (isTurnActive ? findLatestBackendUserTurnStartedAt(turnRows, hasBackendTurnClock) : undefined);
  /*
   * `useElapsedTimer` no longer keeps a renderer-local start, so the completed
   * duration has to come from the transcript too. Deriving it from the backend
   * clocks — rather than from the moment this tab happened to observe the turn
   * end — is also what makes it survive a switch away and back.
   */
  const completedElapsedSeconds = useMemo(
    () =>
      isTurnActive
        ? null
        : (findLatestBackendTurnElapsedSeconds(turnRows, hasBackendTurnClock) ?? null),
    [isTurnActive, turnRows],
  );
  // The running clock ticks inside the footer (`elapsedStartedAt`): holding
  // the tick here would re-render this whole tab every second of a turn.
  const elapsedStartedAt = isTurnActive ? turnStartedAt : undefined;
  const finalElapsedSeconds = completedTurnElapsedSeconds({
    turnActive: isTurnActive,
    phase,
    completedSeconds: completedElapsedSeconds,
  });
  const canQueue = isRunning && (projection?.capabilities.queue ?? adapter.capabilities.queue);
  // Older mocked/legacy hook surfaces have no domain availability field; a
  // complete projection remains authoritative on that compatibility path.
  const sessionStateAuthoritative =
    sessionStateAvailability === undefined
      ? Boolean(projection)
      : sessionStateAvailability === "current";
  /*
   * A parked dispatch blocks the session, not just the prompt that created it:
   * the backend refuses any other request id until it is resolved, because the
   * parked one may be executing at the provider right now. Reflecting that in
   * the composer turns a failed send into a visible choice — the banner above
   * offers both ways out — instead of an error the user cannot act on.
   */
  const recoverableDispatch = projection?.recoverableDispatch;
  /*
   * The last parked request an authoritative read reported for this
   * conversation. A failed state read revokes the authority to act on it, and a
   * transcript snapshot meanwhile carries no record at all, but neither shows
   * the request was released. Keep sending visibly paused until a fresh read
   * resolves it. This grants no Retry or Discard: those need current state.
   */
  const [heldDispatch, setHeldDispatch] = useState<{
    sessionId: string | undefined;
    requestId: string;
  } | null>(null);
  const dispatchSessionId = projection?.sessionId;
  if (sessionStateAuthoritative) {
    const requestId = recoverableDispatch?.requestId;
    if (requestId === undefined) {
      if (heldDispatch !== null) setHeldDispatch(null);
    } else if (
      heldDispatch?.requestId !== requestId ||
      heldDispatch.sessionId !== dispatchSessionId
    ) {
      setHeldDispatch({ sessionId: dispatchSessionId, requestId });
    }
  } else if (heldDispatch !== null && heldDispatch.sessionId !== dispatchSessionId) {
    setHeldDispatch(null);
  }
  const deliveryPending =
    Boolean(recoverableDispatch) || (!sessionStateAuthoritative && heldDispatch !== null);
  /*
   * A parked dispatch whose acknowledgement was lost is usually resolved by the
   * backend confirming it against the provider's own journal moments later.
   * Until that window elapses the record only keeps the composer locked; it is
   * not yet a choice, and showing the retry/discard card here produced a banner
   * that flashed and then vanished. `status` is absent on a backend that
   * predates the field, where every record was already a decision.
   */
  const actionableDispatch =
    recoverableDispatch && recoverableDispatch.status !== "reconciling"
      ? recoverableDispatch
      : undefined;
  const reconcilingDispatch =
    recoverableDispatch && recoverableDispatch.status === "reconciling"
      ? recoverableDispatch
      : undefined;
  // Most settle within a moment, so the row waits rather than flashing by. Each
  // dispatch waits its own delay; the last id is kept once it settles, because
  // clearing it would also end the row's minimum visible time.
  const [lastReconcilingId, setLastReconcilingId] = useState<string | null>(null);
  const reconcilingId = reconcilingDispatch?.requestId ?? lastReconcilingId;
  if (reconcilingId !== lastReconcilingId) setLastReconcilingId(reconcilingId);
  const showReconcilingDispatch = useDelayedFlag(
    reconcilingDispatch !== undefined && !isDispatching && !isSubmitting,
    { delayMs: 2_000, minVisibleMs: 500, attemptKey: reconcilingId },
  );
  // Auto-steer needs what a queued prompt's Steer button needs.
  const steerAvailable =
    isRunning && !recoverableDispatch && projection?.capabilities?.actions?.steer === true;
  // "Interrupt and send", beside each steer control. Claude only for now.
  const interruptAvailable =
    steerAvailable && projection?.capabilities?.actions?.interruptAndSend === true;
  // The same for a message already waiting; an older backend or bridge has no such action.
  const waitingInterruptAvailable =
    steerAvailable && projection?.capabilities?.actions?.interruptWaitingSteer === true;
  const autoSteerEnabled = config.global.autoSteer === true;
  // Everything that locks sending except this tab's own submission, which
  // the composer handles itself (a Send pressed meanwhile is held).
  const sendLockedByState =
    sendingHeld ||
    queueEditPending ||
    !projection ||
    !sessionStateAuthoritative ||
    authenticationRequired ||
    !handoff.ready ||
    (isRunning && !canQueue) ||
    phase === "cancelling" ||
    phase === "recovering" ||
    phase === "blocked" ||
    Boolean(recoverableDispatch);
  const sendLocked = sendLockedByState || isSubmitting;
  const queuedMessages = useMemo(
    () =>
      (projection?.queue?.items ?? []).flatMap((candidate) => {
        if (!candidate || typeof candidate !== "object") return [];
        const item = candidate as Record<string, unknown>;
        if (typeof item.id !== "string" || typeof item.text !== "string") return [];
        // A queued goal turn is the loop's: it is not a prompt the user can
        // recall with the up arrow, edit into the composer or steer.
        const queued = { ...item, id: item.id, text: item.text };
        return isGoalQueueItem(queued) ? [] : [queued];
      }),
    [projection?.queue?.items],
  );
  // Bounded: an entry outlives its row only until newer refusals push it out.
  const rememberSteerRefusal = useCallback((messageId: string, note: string | undefined) => {
    setSteerRefusals((current) => updateSteerRefusals(current, messageId, note));
  }, []);
  // Auto-steer, run after the queued message is safely stored and the
  // composer released: it waits on the provider, the user does not (FB-2).
  const steerQueuedMessage = useCallback(
    async (messageId: string, interrupt = false) => {
      try {
        const outcome = await steerQueued(messageId, { interrupt });
        rememberSteerRefusal(messageId, steerRefusalNote(outcome, label));
        const notice = autoSteerNotice(outcome, label);
        if (notice?.tone === "success") toast.success(notice.message);
        else if (notice) toast.info(notice.message);
      } catch (error) {
        toast.info(
          `Your message was saved to the queue, but steering could not be confirmed. Check the queue or recovery controls before sending it again. ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
    [label, rememberSteerRefusal, steerQueued],
  );
  const interruptForWaitingMessage = async (requestId: string) => {
    let problem: string | undefined;
    try {
      const notice = waitingInterruptNotice(await interruptWaitingSteer(requestId), label);
      if ("problem" in notice) problem = notice.problem;
      else if (notice.tone === "success") toast.success(notice.message);
      else toast.info(notice.message);
    } catch (error) {
      problem = unconfirmedWaitingInterrupt(error instanceof Error ? error.message : String(error));
    }
    setWaitingInterruptProblems((current) => updateSteerRefusals(current, requestId, problem));
  };
  const stopBackgroundTaskFromCard = useCallback(
    async (taskId: string) => {
      try {
        await stopBackgroundTask(taskId);
        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Failed to stop background task");
        return false;
      }
    },
    [stopBackgroundTask],
  );
  const dismissQuestion = useCallback(
    (itemId: string) => {
      if (!projectedSessionId) return Promise.reject(new Error("Codex session unavailable"));
      return dismissAsyncQuestion(projectedSessionId, itemId);
    },
    [dismissAsyncQuestion, projectedSessionId],
  );
  const respondToAsyncQuestion = useCallback(
    async (
      itemId: string,
      response: string,
      selections: NativeAgentSendOptions["asyncQuestionSelections"],
      attempt: string,
    ) => {
      await enqueueNativeAsyncQuestionResponse({
        platform,
        itemId,
        response,
        selections,
        attempt,
        model: composer?.selectedModelId,
        reasoningEffort: composer?.selectedReasoningId,
        mode: composer?.selectedModeId,
        fastMode: composer?.fastModeEnabled ?? undefined,
        enqueue,
      });
    },
    [
      composer?.fastModeEnabled,
      composer?.selectedModeId,
      composer?.selectedModelId,
      composer?.selectedReasoningId,
      enqueue,
      platform,
    ],
  );
  const discardProvisionalDraft = useCallback(() => {
    const discard = (namespace: "agent-native" | typeof platform) =>
      discardComposeDraft(
        composeDraftKey(namespace, data.environmentId, sessionKey),
        undefined,
        composeScope,
      ).catch((error) => {
        log.warn("compose-draft.discard-failed", { error: formatLogError(error) });
      });
    void discard("agent-native");
    void discard(platform);
  }, [composeScope, data.environmentId, platform, sessionKey]);

  const releaseRetiredRequestId = useCallback(
    (requestId: string, error: string) => {
      // A synchronous response can release ownership before its projection
      // arrives. Dismiss now so the notice cannot repeat the inline error.
      const noticeId = nativeNoticeDismissalId({
        kind: "warning",
        message: error,
        occurrenceId: dispatchOutcomeLostOccurrenceId(requestId),
      });
      setReleasedDispatchNotices((current) => [
        ...current
          .filter(
            (notice) =>
              notice.sessionIdentity !== noticeSessionIdentity || notice.noticeId !== noticeId,
          )
          .slice(-19),
        { sessionIdentity: noticeSessionIdentity, noticeId },
      ]);
      dismissNotice(noticeSessionIdentity, noticeId);
      const current = composeDrafts.getState().drafts.get(sessionKey);
      if (current?.requestId !== requestId) return;
      updateDraft(sessionKey, {
        requestId: undefined,
        pendingTranscriptConfirmation: undefined,
        submissionError: error,
      });
    },
    [dismissNotice, noticeSessionIdentity, sessionKey, updateDraft, composeDrafts],
  );

  /*
   * The backend retires a parked dispatch on its own when the provider reports
   * the outcome lost (a bridge restarted under it), which is the answer a
   * Retry could only have reported. Do what that Retry does, from the
   * authoritative projection so it also happens when the tab mounts later:
   * keep the text under a new id and say what happened. Only for the draft
   * that still owns the id, and only once — releasing the id ends ownership.
   * A renderer that handles it this way dismisses the matching notice, which
   * exists for renderers that predate the field.
   */
  const retiredDispatch = projection?.retiredDispatch;
  const retiredDispatchOwnedByDraft =
    retiredDispatch !== undefined && draft.requestId === retiredDispatch.requestId;
  const retiredDispatchNoticeId = retiredDispatch
    ? nativeNoticeDismissalId({
        kind: "warning",
        message: retiredDispatch.message,
        occurrenceId: dispatchOutcomeLostOccurrenceId(retiredDispatch.requestId),
      })
    : undefined;
  useEffect(() => {
    if (!retiredDispatch || !retiredDispatchOwnedByDraft || !retiredDispatchNoticeId) return;
    // A submission or recovery action in flight settles the draft itself;
    // this runs again once it has.
    if (submitInFlightRef.current || isSubmitting || isResolvingDispatch) return;
    releaseRetiredRequestId(retiredDispatch.requestId, retiredDispatch.message);
    removeOptimisticRequest(retiredDispatch.requestId);
    setSendError(retiredDispatch.message);
    dismissNotice(noticeSessionIdentity, retiredDispatchNoticeId);
  }, [
    dismissNotice,
    isResolvingDispatch,
    isSubmitting,
    noticeSessionIdentity,
    releaseRetiredRequestId,
    removeOptimisticRequest,
    retiredDispatch,
    retiredDispatchNoticeId,
    retiredDispatchOwnedByDraft,
  ]);

  const clearConfirmedDraft = useCallback(
    (requestId: string | undefined): boolean => {
      if (!requestId) return false;
      const current = composeDrafts.getState().drafts.get(sessionKey);
      // Editing any content clears requestId in nativeComposeStore. That makes
      // this comparison the ownership check which prevents a late transcript
      // echo from deleting the user's next prompt.
      if (current?.requestId !== requestId) return false;
      const browserAnnotationIds = current.annotations
        .filter((annotation) => annotation.source === "browser")
        .map((annotation) => annotation.id);
      // A follow-up typed while this prompt was in flight becomes the draft.
      if (!clearSentDraft(sessionKey)) discardProvisionalDraft();
      consumeBrowserAnnotations(data.environmentId, browserAnnotationIds);
      return true;
    },
    [
      composeDrafts,
      clearSentDraft,
      consumeBrowserAnnotations,
      data.environmentId,
      discardProvisionalDraft,
      sessionKey,
    ],
  );

  const removeSentLaunchAttachments = useCallback(
    (sent: NativeComposeDraft["attachments"]) => {
      if (sent.length === 0) return;
      const current = composeDrafts.getState().drafts.get(sessionKey);
      if (!current) return;
      const pathsById = new Map(sent.map(({ id, path }) => [id, path]));
      const attachments = current.attachments.filter(({ id, path }) => pathsById.get(id) !== path);
      if (attachments.length !== current.attachments.length) {
        updateDraft(sessionKey, {
          attachments,
          requestId: current.requestId,
          pendingTranscriptConfirmation: current.pendingTranscriptConfirmation,
        });
      }
    },
    [composeDrafts, sessionKey, updateDraft],
  );

  // An authentication prompt supersedes a send error from before it appeared.
  const [sawAuthenticationRequired, setSawAuthenticationRequired] =
    useState(authenticationRequired);
  if (sawAuthenticationRequired !== authenticationRequired) {
    setSawAuthenticationRequired(authenticationRequired);
    if (authenticationRequired) setSendError(null);
  }

  useEffect(() => {
    const confirmation = draft.pendingTranscriptConfirmation;
    if (!confirmation || confirmation.sessionId || !projection?.sessionId) return;
    updateDraft(sessionKey, {
      pendingTranscriptConfirmation: {
        ...confirmation,
        sessionId: projection.sessionId,
      },
    });
  }, [draft.pendingTranscriptConfirmation, projection?.sessionId, sessionKey, updateDraft]);

  useEffect(() => {
    const confirm = (requestId: string) => {
      transcriptConfirmedRequestIdRef.current = requestId;
      if (clearConfirmedDraft(requestId)) setSendError(null);
    };
    if (savedConfirmation && recoveredEcho) confirm(savedConfirmation.requestId);
    if (reconciledPrompts === optimisticPrompts) return;
    for (const row of reconciledPrompts) {
      if (
        row.echoId &&
        row.requestId &&
        !optimisticPrompts.some((old) => old.echoId === row.echoId)
      ) {
        confirm(row.requestId);
        if (row.launchAttachments) {
          removeSentLaunchAttachments(row.launchAttachments);
          if (row.requestId === tabInitialPromptRequestId(data.environmentId, tabId))
            clearTabInitialPrompt(tabId, data.environmentId);
        }
      }
    }
    // Keep echo placement only for rows shown before dispatch. The next
    // projection that no longer includes an echo drops its placement record.
    const remaining = reconciledPrompts
      .filter((row) => !row.echoId || row.shownBeforeDispatch)
      .map((row) =>
        row.echoId && row.launchAttachments ? { ...row, launchAttachments: undefined } : row,
      );
    // An async submit may already have added a row since this render.
    // oxlint-disable-next-line react/set-state-in-effect
    setOptimisticPrompts((current) => (current === optimisticPrompts ? remaining : current));
  }, [
    clearConfirmedDraft,
    clearTabInitialPrompt,
    data.environmentId,
    optimisticPrompts,
    reconciledPrompts,
    recoveredEcho,
    removeSentLaunchAttachments,
    savedConfirmation,
    tabId,
  ]);

  /**
   * OpenCode has no conversation-mode list; Plan/Build are primary agents.
   * Fall back to the built-in pair when the live agent listing has not arrived
   * yet so an existing session can still switch before `app.agents` returns.
   */
  const composeExecutionProfiles = useMemo(() => {
    if (adapter.capabilities.composer.mode) return [];
    if (adapter.capabilities.composer.executionProfile !== true) return [];
    const profiles = composer?.executionProfiles ?? [];
    return profiles.length > 0 ? profiles : [...LAUNCH_EXECUTION_PROFILES];
  }, [
    adapter.capabilities.composer.executionProfile,
    adapter.capabilities.composer.mode,
    composer?.executionProfiles,
  ]);
  /**
   * The profile the next prompt will actually run under.
   *
   * Display and dispatch must read this one value. A trigger that showed the
   * first listed agent while `executionAgent` went out `undefined` ran the turn
   * under OpenCode's own `build` default while naming a different agent — the
   * one thing an agent picker must never do. The projection leaves
   * `selectedExecutionProfileId` undefined whenever no id was ever stored, an
   * id was cleared to null from the agent-information panel, or a stored id is
   * absent from the arrived listing, and `app.agents` has no defined order, so
   * the first entry is an arbitrary primary agent.
   *
   * Preferring the listed `build` keeps the provider default honest; falling
   * back to the first entry covers an agent set with no `build`, where the
   * provider default names an agent that does not exist and the shown one is
   * the only valid thing to send.
   *
   * Synthesised only when this tab owns a compose-bar profile list. Claude's
   * subagent has no provider-side default, so leaving it undefined is correct
   * and inventing one would silently route the turn to a subagent.
   */
  const effectiveComposeProfileId =
    composer?.selectedExecutionProfileId ??
    (
      composeExecutionProfiles.find((profile) => profile.id === DEFAULT_EXECUTION_PROFILE_ID) ??
      composeExecutionProfiles[0]
    )?.id;
  useEffect(() => {
    const saved = recoveredTransferControlsRef.current;
    if (!saved || !composer || settingsLocked) return;
    recoveredTransferControlsRef.current = null;
    const controls = queuedPromptControlRestore(saved, composer, effectiveComposeProfileId);
    if (Object.keys(controls).length === 0) return;
    void updateControls(controls).catch(() => {
      toast.error("This prompt was queued with different settings", {
        id: `queued-settings:${sessionKey}`,
        description: "They could not be restored. Check the model and settings before sending.",
      });
    });
  }, [
    composer,
    draftRestoreGeneration,
    effectiveComposeProfileId,
    sessionKey,
    settingsLocked,
    updateControls,
  ]);
  // The profile the picker shows: a pending choice before the backend's own.
  const selectedComposeProfileId =
    ("selectedExecutionProfileId" in optimisticControls.pending
      ? optimisticControls.pending.selectedExecutionProfileId
      : undefined) ??
    effectiveComposeProfileId ??
    DEFAULT_EXECUTION_PROFILE_ID;

  const settleHeldSubmit = useCallback(
    (error?: string) => {
      updateDraft(sessionKey, { heldSubmit: undefined, submissionError: error });
    },
    [sessionKey, updateDraft],
  );
  // A send held behind this tab's own dispatch gets the usual deadline from
  // the moment that dispatch settles, however long it took.
  const restartHeldSendDeadline = useCallback(() => {
    const held = nativeComposeDraft(composeDrafts.getState(), sessionKey).heldSubmit;
    if (held?.behindSend) updateDraft(sessionKey, { heldSubmit: { ...held, heldAt: Date.now() } });
  }, [composeDrafts, sessionKey, updateDraft]);
  /*
   * Chips for prompts on their way into the queue, drawn at Send and handed
   * over to the backend's queue row with the same id (FB-2). Keyed by session
   * so a chip never shows in another conversation of this tab.
   */
  const [provisionalQueueItems, setProvisionalQueueItems] = useState<
    readonly { id: string; sessionKey: string; text: string }[]
  >([]);

  const beforeSendPendingRef = useRef(false);
  const [preflight, setPreflight] = useState<{ retryPromptId?: string } | null>(null);
  const preparingSend = preflight !== null;
  const composerLifetimeRef = useRef<object | null>(null);
  const nextAttention = useNextAttention({
    environmentId: data.environmentId,
    tabId,
    isActive,
    ownsGlobalShortcuts,
  });
  useEffect(() => {
    composerLifetimeRef.current = {};
    return () => {
      composerLifetimeRef.current = null;
      /*
       * The row that drew a sent draft goes with this composer, so the draft
       * comes back to the next one rather than vanish until its echo. A send
       * still in its pre-send check is abandoned and sends nothing; one
       * already dispatched keeps its request id and still settles the draft.
       */
      const store = composeDrafts.getState();
      if (
        beforeSendPendingRef.current &&
        nativeComposeDraft(store, sessionKey).heldSubmit?.behindSend
      ) {
        store.updateDraft(sessionKey, { heldSubmit: undefined });
      }
      // The user has left by themselves: a send still held must not move them later.
      const held = nativeComposeDraft(store, sessionKey).heldSubmit;
      if (held?.next) store.updateDraft(sessionKey, { heldSubmit: { ...held, next: undefined } });
      uncoverSentDraft(sessionKey);
    };
  }, [composeDrafts, sessionKey, uncoverSentDraft]);

  const [goalPanelOpen, setGoalPanelOpen] = useState(false);
  const selectedModelId = composer?.selectedModelId;
  const runGoalCommand = useCallback(
    (text: string) =>
      backendForScope(composeScope).runNativeAgentGoalCommand({
        environmentId: data.environmentId,
        agent: platform,
        logicalSessionKey: sessionKey,
        text,
        ...(selectedModelId ? { model: selectedModelId } : {}),
      }),
    [composeScope, data.environmentId, platform, selectedModelId, sessionKey],
  );
  const pendingHandoff = Boolean(handoff.pendingHistory);
  const runGoalCommandFromPanel = useCallback(
    async (text: string) => {
      const refusal = goalCommandRefusal(text, pendingHandoff);
      if (refusal) throw new Error(refusal);
      await runGoalCommand(text);
    },
    [pendingHandoff, runGoalCommand],
  );
  const [openSubork, setOpenSubork] = useState<{ batchId: string; suborkId: string } | null>(null);
  const suborkActions = useMemo<SuborkGroupActions>(
    () => ({
      openTranscript: (batchId, suborkId) => setOpenSubork({ batchId, suborkId }),
      // The group outlives a failed state read; stopping it needs a current one.
      ...(sessionStateAuthoritative
        ? {
            stop: (batchId: string) =>
              backendForScope(composeScope).stopNativeAgentSuborks({
                environmentId: data.environmentId,
                agent: platform,
                logicalSessionKey: sessionKey,
                batchId,
              }),
          }
        : {}),
    }),
    [composeScope, data.environmentId, platform, sessionKey, sessionStateAuthoritative],
  );
  const openSuborkBatch = openSubork
    ? projection?.suborks?.find((batch) => batch.id === openSubork.batchId)
    : undefined;
  const openSuborkView = openSuborkBatch?.suborks.find(
    (subork) => subork.id === openSubork?.suborkId,
  );
  const loadGoalDetail = useCallback(
    () =>
      backendForScope(composeScope).getNativeAgentGoal({
        environmentId: data.environmentId,
        agent: platform,
        logicalSessionKey: sessionKey,
      }),
    [composeScope, data.environmentId, platform, sessionKey],
  );

  /*
   * A Retry is drawn as sent while its pre-send check runs, and that row must
   * not retire the failure it answers before the retry is dispatched. Only a
   * row still waiting on its check is passed over; anything else that arrives
   * after the failure still makes it no longer current.
   */
  const awaitingCheckIds = useMemo(
    () =>
      new Set(
        reconciledPrompts
          .filter((prompt) => prompt.shownBeforeDispatch && !prompt.requestId && !prompt.echoId)
          .map((prompt) => prompt.id),
      ),
    [reconciledPrompts],
  );
  const retryTargetMessages = useMemo(
    () =>
      awaitingCheckIds.size === 0
        ? messages
        : messages.filter((message) => !awaitingCheckIds.has(message.id)),
    [awaitingCheckIds, messages],
  );
  const latestFailure = retryTargetMessages.at(-1);
  const latestFailureRequestId =
    latestFailure && actionableProviderFailureId(retryTargetMessages)
      ? providerFailureRetryRequestId(latestFailure.id, latestFailure.createdAt)
      : undefined;
  const currentRetryTarget = useRef({
    requestId: latestFailureRequestId,
    sessionId: projection?.sessionId,
  });
  useLayoutEffect(() => {
    currentRetryTarget.current = {
      requestId: latestFailureRequestId,
      sessionId: projection?.sessionId,
    };
  }, [latestFailureRequestId, projection?.sessionId]);

  const controlsPending = optimisticControls.isPending;
  const controlsSettled = optimisticControls.settled;
  const latestSubmitRef = useRef<typeof submit | null>(null);
  const submit = useCallback(
    async (
      text: string,
      requestId?: string,
      preparedPrompt = false,
      modeOverride?: "build" | "plan",
      submitOptions?: {
        literal?: boolean;
        noQueue?: boolean;
        preflight?: boolean;
        failureSessionId?: string;
        openingPrompt?: CoordinatorOpeningPrompt;
        /** Sent from the composer, which is cleared and reopened at Send. */
        composer?: boolean;
        /** "Interrupt and send": if this steers, stop the running step first. */
        interrupt?: boolean;
        /** "Send and go to next": kept with a held send. `submitComposer` goes there. */
        next?: NextAttention;
      },
    ): Promise<boolean> => {
      if (queueEditPendingRef.current) return false;
      const currentDraft = () => nativeComposeDraft(composeDrafts.getState(), sessionKey);
      if (currentDraft().uploadId) return false;
      /*
       * The composer reopens as soon as a prompt is sent (FB-1), so a second
       * Send can arrive while the first is still in flight. One dispatch at a
       * time: the second is held and replayed once the first has settled,
       * when its text has become the draft.
       */
      if (
        submitOptions?.composer &&
        !preparedPrompt &&
        (submitInFlightRef.current ||
          beforeSendPendingRef.current ||
          isDispatching ||
          currentDraft().composerHidden)
      ) {
        const shown = nativeComposerContent(currentDraft());
        if (composerContentIsEmpty(shown)) return false;
        updateDraft(sessionKey, {
          heldSubmit: {
            text,
            ...(modeOverride ? { modeOverride } : {}),
            literal: submitOptions.literal === true,
            draftText: shown.text,
            heldAt: Date.now(),
            platform,
            sessionId: projection?.sessionId ?? data.sessionId,
            behindSend: true,
            ...(submitOptions.interrupt ? { interrupt: true } : {}),
            ...(submitOptions.next ? { next: submitOptions.next } : {}),
          },
        });
        return false;
      }
      if (submitInFlightRef.current || beforeSendPendingRef.current) return false;
      /*
       * A picker change still on its way to the backend is only a label (FB-4).
       * The prompt waits for it to settle and is then submitted from the
       * render that holds the backend's answer, so it runs on the confirmed
       * model and mode, never on a pending one.
       */
      if (controlsPending()) {
        // Transfer a held composer intent from session readiness to this wait.
        // Otherwise that intent could replay after an edit or a failed read.
        if (!preparedPrompt && currentDraft().heldSubmit) settleHeldSubmit();
        const pendingDraft = currentDraft();
        const lifetime = composerLifetimeRef.current;
        // The ref alone holds off a second send: `isSubmitting` would lock the
        // very render the prompt is resubmitted from.
        submitInFlightRef.current = true;
        let mounted = false;
        try {
          mounted = await controlsSettled();
        } finally {
          submitInFlightRef.current = false;
        }
        const latestSubmit = latestSubmitRef.current;
        if (!mounted || !latestSubmit || lifetime !== composerLifetimeRef.current) return false;
        if (committedTranscriptRef.current.sessionId !== projectedSessionId) {
          showComposerError(
            "The conversation changed while updating settings. Review the draft and send again.",
          );
          return false;
        }
        if (!sameSubmittedDraft(pendingDraft, currentDraft())) {
          showComposerError("The draft changed while updating settings. Review it and send again.");
          return false;
        }
        return latestSubmit(text, requestId, preparedPrompt, modeOverride, submitOptions);
      }
      // The draft stays: this says why Enter did nothing, and nothing is sent.
      if (sendingHeldReason !== undefined) {
        showComposerError(sendingHeldReason);
        return false;
      }
      // A prompt with a stable id must not be queued: the queue carries no id,
      // so a copy the backend already sent would run twice. Retried by the
      // caller once the turn ends and this callback changes with `canQueue`.
      if (submitOptions?.noQueue && canQueue) return false;
      const failureRetry = submitOptions?.failureSessionId !== undefined;
      const launchRequestId = preparedPrompt && !failureRetry ? requestId : undefined;
      // A composer send claims its held intent before validation. Launches have
      // their own request id and leave any separate held composer send intact.
      if (launchRequestId === undefined) settleHeldSubmit();
      // What is sent is the draft itself, read now rather than from a render.
      const draft = currentDraft();
      const launchDraft = launchRequestId === undefined ? undefined : draft;
      // Delivered: the draft goes, and a follow-up typed meanwhile takes its place.
      const clearSent = () => {
        if (!clearSentDraft(sessionKey)) discardProvisionalDraft();
      };
      const reportSendError = (error: string | null) => {
        if (error === null) setSendError(null);
        else showComposerError(error);
        if (launchRequestId === undefined || currentDraft().requestId === launchRequestId)
          updateDraft(sessionKey, { submissionError: error ?? undefined });
      };
      const cancelHeldFollowUp = (message: string) => {
        const { heldSubmit, submissionError } = currentDraft();
        if (!ownsDraft || !heldSubmit?.behindSend) return;
        const errorWithFollowUp = submissionError ? `${submissionError} ${message}` : message;
        settleHeldSubmit(errorWithFollowUp);
        // The local error also retires a failed opening prompt's preview.
        setSendError((error) => (error === null ? null : errorWithFollowUp));
      };
      const restoreComposerFocus = Boolean(
        inputContainerRef.current?.contains(document.activeElement),
      );
      /*
       * `!command` runs the command as the user in this tab's workspace (a
       * coordinator's project checkout for a coordinator), never as a prompt:
       * it does not queue behind a turn and the agent only reads about it at
       * the start of its next one. Literal sends and prepared prompts are text.
       */
      const userCommand =
        preparedPrompt || draft.queuedLiteral || submitOptions?.literal === true
          ? null
          : parseUserCommand(text);
      if (userCommand) {
        if (
          draft.attachments.length > 0 ||
          sendableTranscriptAnnotations(draft.annotations).length > 0
        ) {
          reportSendError(
            "A ! command is text only. Remove the attachments and annotations, or drop the ! to send this to the agent.",
          );
          return false;
        }
        reportSendError(null);
        submitInFlightRef.current = true;
        setIsSubmitting(true);
        try {
          await backendForScope(composeScope).runUserCommand({
            environmentId: data.environmentId,
            tabId,
            command: userCommand,
          });
          clearSent();
          refreshUserCommands();
          return true;
        } catch (error) {
          reportSendError(error instanceof Error ? error.message : String(error));
          return false;
        } finally {
          submitInFlightRef.current = false;
          setIsSubmitting(false);
        }
      }
      let sourceAttachments = draft.attachments;
      let ownsDraft = !failureRetry;
      if (launchRequestId !== undefined && launchDraft) {
        const explicitAttachments =
          launchRequestId === tabInitialPromptRequestId(data.environmentId, tabId)
            ? initialPromptAttachments
            : undefined;
        // Coordinator and bug-report prompts already carry the staged paths
        // captured by the unassigned composer at submission.
        const paths = new Set(
          extractMarkedAttachmentReferences(text).attachments.map(({ path }) => path),
        );
        sourceAttachments =
          explicitAttachments?.slice() ??
          launchDraft.attachments.filter(({ path }) => paths.has(path));
        const launchPathsById = new Map(sourceAttachments.map(({ id, path }) => [id, path]));
        ownsDraft =
          launchDraft.attachments.every(({ id, path }) => launchPathsById.get(id) === path) &&
          launchPromptOwnsDraft(
            launchDraft,
            { text, requestId: launchRequestId },
            tabId,
            serializeForLLM,
          );
      }
      const providerSupportedAttachments = retainSupportedAttachments(
        sourceAttachments,
        attachmentCapabilities,
      );
      const providerSupportedIds = new Set(
        providerSupportedAttachments.map((attachment) => attachment.id),
      );
      const unsupportedAttachments = sourceAttachments.filter(
        (attachment) =>
          !providerSupportedIds.has(attachment.id) ||
          (attachment.type === "image" && selectedModel?.supportsImageInput === false),
      );
      if (unsupportedAttachments.length > 0) {
        const names = unsupportedAttachments.map((attachment) => attachment.name).join(", ");
        reportSendError(
          `${unsupportedAttachments.length === 1 ? "This attachment is" : "These attachments are"} not supported by the selected agent and model: ${names}. Remove ${unsupportedAttachments.length === 1 ? "it" : "them"} or choose a compatible model before sending.`,
        );
        return false;
      }
      const submittedAttachments = providerSupportedAttachments;
      const submittedBrowserAnnotationIds = (launchDraft?.annotations ?? draft.annotations)
        .filter((annotation) => annotation.source === "browser")
        .map((annotation) => annotation.id);
      const literal =
        submitOptions?.literal === true || (!preparedPrompt && draft.queuedLiteral === true);
      if (
        !literal &&
        !preparedPrompt &&
        parseCommandToken(text, ["/", "$"]) &&
        hasDesignOpeningContext(tabId, draft.annotations)
      ) {
        reportSendError(DESIGN_OPENING_COMMAND_REFUSAL);
        return false;
      }
      if (literal && draft.commandSelection) {
        updateDraft(sessionKey, { commandSelection: undefined });
      }
      /*
       * Classify before any shaping. Mentions, annotations, attachment
       * references and handoff history all rewrite text, and a command's
       * arguments must reach its executor exactly as typed. Prepared prompts
       * (launch and review prompts) are never commands.
       */
      const commandSubmission: NativeCommandSubmission = preparedPrompt
        ? { kind: "prompt", ...(literal ? { intent: { kind: "literal" } } : {}) }
        : classifyCommand({
            text,
            literal,
            attachments: submittedAttachments,
            annotationCount: sendableTranscriptAnnotations(draft.annotations).length,
            pendingHandoff: Boolean(handoff.pendingHistory),
            busy: isRunning,
          });
      if (commandSubmission.kind === "rejected") {
        reportSendError(commandSubmission.message);
        return false;
      }
      /*
       * `/goal` acts on the session's goal now, whether or not a turn is running.
       * It is never a prompt and never queues: a Pause queued behind a running
       * turn would arrive after the turn it was meant to stop the loop at.
       */
      if (commandSubmission.kind === "goal") {
        reportSendError(null);
        if (commandSubmission.opensPanel) {
          clearSent();
          setGoalPanelOpen(true);
          // Nothing was sent: the panel needs the user here.
          return false;
        }
        submitInFlightRef.current = true;
        setIsSubmitting(true);
        try {
          const result = await runGoalCommand(
            serializeForLLM(
              commandSubmission.arguments,
              draft.mentions,
              text.length - commandSubmission.arguments.length,
            ),
          );
          clearSent();
          toast.success(result.message);
          return true;
        } catch (error) {
          reportSendError(error instanceof Error ? error.message : String(error));
          return false;
        } finally {
          submitInFlightRef.current = false;
          setIsSubmitting(false);
        }
      }
      const rawCommand = commandSubmission.kind !== "prompt";
      const commandIntent = commandSubmissionIntent(commandSubmission);
      const commandToken = rawCommand ? parseCommandToken(text, ["/", "$"]) : null;
      const basePrompt = rawCommand
        ? commandToken
          ? text.slice(0, commandToken.argumentsStart) +
            serializeForLLM(commandToken.arguments, draft.mentions, commandToken.argumentsStart)
          : text
        : preparedPrompt
          ? text.trim()
          : buildInitialPromptWithAttachmentReferences(
              serializeForLLM(text, draft.mentions).trim(),
              submittedAttachments.map(({ name, path }) => ({ name, path })),
            );
      if (
        !basePrompt.trim() &&
        submittedAttachments.length === 0 &&
        !hasStandaloneAnnotations(tabId, draft.annotations)
      )
        return false;
      const userPrompt =
        rawCommand || preparedPrompt
          ? basePrompt
          : buildNativeComposerPrompt(basePrompt, tabId, draft.annotations);
      if (!userPrompt.trim()) return false;
      if (
        !rawCommand &&
        !literal &&
        handoff.pendingHistory &&
        isProviderSlashCommand(
          userPrompt,
          projection?.slashCommands ?? [],
          projection?.capabilities,
        )
      ) {
        reportSendError(
          "Send a normal message first to complete the agent handoff; slash commands cannot carry transferred history.",
        );
        return false;
      }
      /*
       * A command the runtime performs on the live turn (`/steer`) is not a
       * prompt: queueing it would run it after the turn it was meant to redirect.
       * Capability-gated, so any provider that reports the action gets it.
       */
      const sessionAction = literal
        ? null
        : resolveSessionActionCommand(
            text.trim(),
            projection?.capabilities,
            isRunning && !recoverableDispatch,
          );
      if (sessionAction) {
        if (sessionAction.error) {
          reportSendError(sessionAction.error);
          return false;
        }
        if (sendableTranscriptAnnotations(draft.annotations).length > 0) {
          reportSendError("/steer can't include transcript annotations. Remove them and retry.");
          return false;
        }
        reportSendError(null);
        submitInFlightRef.current = true;
        setIsSubmitting(true);
        try {
          // Only `/steer` resolves here: it alone acts on the live turn.
          // Steering carries text only. Attachments travel as the same marked
          // path-reference block a prompt carries, so the agent opens each file
          // from the workspace and the transcript shows it as an attachment.
          // Bound to the turn this view shows: one that ended meanwhile makes
          // the steer the next turn instead of joining another (to-do 8107 (retired)).
          const expectedRunId = turnRunId;
          const outcome = await performAction({
            kind: "steer",
            text: buildInitialPromptWithAttachmentReferences(
              serializeForLLM(
                sessionAction.text,
                draft.mentions,
                text.trimEnd().length - sessionAction.text.length,
              ),
              submittedAttachments.map(({ name, path }) => ({ name, path })),
            ),
            ...(expectedRunId ? { expectedRunId } : {}),
            ...(submitOptions?.interrupt ? { interrupt: true } : {}),
          });
          if (outcome.outcome === "applied") {
            // Also a steer that missed its turn: the backend sent it as a new
            // turn or queued it (`deliveredAs`), so there is nothing to resend.
            clearSent();
            const notice = directSteerNotice(outcome, label);
            if (notice.tone === "success") toast.success(notice.message);
            else toast.info(notice.message);
            return true;
          }
          // An unconfirmed steer is a parked dispatch like any other: the
          // recovery card owns that message, so a transient red error here
          // would duplicate it and flash before the card settles.
          // A definitive refusal was not sent; its message says to resend after
          // the turn, and the draft is restored below for exactly that. Only a
          // backend that predates delivering a missed steer still answers
          // `idle` or `mismatch` here.
          if (outcome.outcome !== "unknown") {
            reportSendError(
              outcome.outcome === "rejected"
                ? nativeAgentSteerRejectionMessage(outcome)
                : outcome.outcome === "mismatch"
                  ? "The turn moved on before the steering text was delivered."
                  : `${label} is no longer running a turn to steer.`,
            );
          }
        } catch (error) {
          reportSendError(error instanceof Error ? error.message : String(error));
        } finally {
          submitInFlightRef.current = false;
          setIsSubmitting(false);
        }
        updateDraft(sessionKey, {
          text,
          mentions: draft.mentions,
        });
        return false;
      }
      /*
       * Orkestrator's `/compact` is a session action, not a prompt: it runs
       * now or not at all, and never joins the prompt queue.
       */
      if (commandSubmission.kind === "compact") {
        if (recoverableDispatch || !sessionStateAuthoritative || sendLocked || isDispatching) {
          reportSendError(
            `${commandSubmission.command.name} can't run right now. Wait until ${label} is idle and retry.`,
          );
          return false;
        }
        reportSendError(null);
        submitInFlightRef.current = true;
        setIsSubmitting(true);
        try {
          const outcome = await performAction({
            kind: "compact",
            ...(commandSubmission.instructions
              ? { instructions: commandSubmission.instructions }
              : {}),
          });
          if (outcome.outcome === "applied") {
            clearSent();
            return true;
          }
          if (outcome.outcome !== "unknown") {
            reportSendError(
              `${label} did not compact the conversation. Retry once the current turn has finished.`,
            );
          }
        } catch (error) {
          reportSendError(error instanceof Error ? error.message : String(error));
        } finally {
          submitInFlightRef.current = false;
          setIsSubmitting(false);
        }
        return false;
      }
      // The backend carries a pending handoff with whatever reaches this tab
      // first, and marks it consumed.
      const prompt = userPrompt;
      // `sendLocked` covers this too, but silently swallowing the keystroke would
      // leave the user pressing Enter at a composer that never responds.
      if (recoverableDispatch) {
        // This refusal belongs to the parked request, not the new draft.
        reportSendError(null);
        setDispatchFeedback({ requestId: recoverableDispatch.requestId });
        return false;
      }
      /*
       * The composer stays editable while a cached transcript is on screen, so
       * a draft can be written before the session state that authorizes
       * sending has arrived. Nothing may be dispatched until that read lands,
       * but making the user retry by hand turned a sub-second wait into a
       * guessing game. The send is held instead and replayed through this same
       * function once the read is authoritative; the draft stays in the
       * composer until then. Prepared prompts own their own retry.
       */
      if (prompt && !sessionStateAuthoritative) {
        if (preparedPrompt) return false;
        reportSendError(null);
        updateDraft(sessionKey, {
          heldSubmit: {
            text,
            ...(requestId ? { requestId } : {}),
            ...(modeOverride ? { modeOverride } : {}),
            literal,
            ...(submitOptions?.interrupt ? { interrupt: true } : {}),
            ...(submitOptions?.next ? { next: submitOptions.next } : {}),
            draftText: draft.text,
            heldAt: Date.now(),
            platform,
            sessionId: projection?.sessionId ?? data.sessionId,
          },
        });
        return false;
      }
      if (!prompt || sendLocked || isDispatching) return false;
      const retryStillCurrent = () =>
        currentRetryTarget.current.requestId === requestId &&
        currentRetryTarget.current.sessionId === submitOptions?.failureSessionId;
      if (failureRetry && !retryStillCurrent()) {
        reportSendError("That failure is no longer current. No retry was sent.");
        return false;
      }
      // A queued prompt belongs to the queue, where the running turn it waits
      // behind also means the check has nothing to fetch. A failed turn's
      // Retry is drawn as sent like a typed prompt, but never owns the draft.
      const openingPrompt = submitOptions?.openingPrompt;
      const preflighted = submitOptions?.preflight === true && beforeSend !== undefined;
      const shownAsSent = beforeSend !== undefined && !canQueue;
      // Sent from the composer, the draft leaves it at Send (drawn as a row or
      // a queue chip) and returns only when its delivery fails (FB-1, FB-2).
      const hidesDraft = ownsDraft && (shownAsSent || submitOptions?.composer === true);
      const showInTranscript = (shown: boolean) => {
        setPromptInTranscript(shown ? sessionKey : null);
        if (!hidesDraft) return;
        if (shown) hideSentDraft(sessionKey);
        else uncoverSentDraft(sessionKey);
      };
      const submittedAt = openingPrompt?.createdAt ?? new Date().toISOString();
      const optimisticId = openingPrompt
        ? coordinatorOpeningPromptMessageId(sessionKey, openingPrompt.requestId)
        : preflighted && shownAsSent
          ? `optimistic-native:${sessionKey}:${crypto.randomUUID()}`
          : `optimistic-native:${sessionKey}`;
      const removeSubmittedRow = () => {
        setOptimisticPrompts((current) => current.filter((row) => row.id !== optimisticId));
      };
      const putSubmittedRow = (row: OptimisticPrompt) => {
        setOptimisticPrompts((current) => {
          if (!beforeSend && !openingPrompt) return [row];
          const existing = current.findIndex((item) => item.id === row.id);
          return existing < 0
            ? [...current, row]
            : current.map((item, index) => (index === existing ? row : item));
        });
      };
      const priorDisplayIds = openingPrompt ? [] : visibleDisplayMessageIds;
      // Keep the draft's identity across the wait so edits cancel this send.
      if (submitOptions?.preflight && beforeSend) {
        const lifetime = composerLifetimeRef.current;
        const pendingDraft = nativeComposeDraft(composeDrafts.getState(), sessionKey);
        beforeSendPendingRef.current = true;
        setPreflight(failureRetry && shownAsSent ? { retryPromptId: optimisticId } : {});
        /*
         * Shown as sent now, dispatched after the check. The session is left
         * open until then: this prompt goes to whichever one the tab holds at
         * dispatch. So is the request id, which nothing has been sent under.
         */
        if (shownAsSent) {
          putSubmittedRow({
            id: optimisticId,
            text: userPrompt,
            attachments: submittedAttachments,
            createdAt: submittedAt,
            priorDisplayIds,
            shownBeforeDispatch: true,
          });
          showInTranscript(true);
        }
        let proceeding = false;
        try {
          const proceed = await beforeSend();
          if (composerLifetimeRef.current !== lifetime || proceed === false) return false;
          const checkedDraft = currentDraft();
          const draftMatches = sameSubmittedDraft(pendingDraft, checkedDraft);
          const followUpChanged = hidesDraft && pendingDraft.followUp !== checkedDraft.followUp;
          if (!draftMatches || followUpChanged) {
            if (draftMatches && followUpChanged) {
              uncoverSentDraft(sessionKey);
              composeDrafts.getState().joinFollowUp(sessionKey);
            }
            reportSendError("The draft changed while preparing to send. Review it and send again.");
            return false;
          }
          proceeding = true;
        } catch (error) {
          if (composerLifetimeRef.current === lifetime) {
            reportSendError(error instanceof Error ? error.message : String(error));
          }
          return false;
        } finally {
          beforeSendPendingRef.current = false;
          if (composerLifetimeRef.current === lifetime) {
            setPreflight(null);
            if (!proceeding) {
              cancelHeldFollowUp("Your next message was kept in the draft.");
              if (shownAsSent) {
                removeSubmittedRow();
                showInTranscript(false);
              }
            }
          }
        }
      }
      const transcriptAtDispatch = preflighted
        ? committedTranscriptRef.current
        : {
            sessionId: projection?.sessionId,
            messageIds: visibleAuthoritativeMessageIds,
            displayIds: visibleDisplayMessageIds,
          };
      // The failure can move on while the check runs; its row is still shown.
      if (failureRetry && !retryStillCurrent()) {
        if (shownAsSent) {
          removeSubmittedRow();
          showInTranscript(false);
        }
        reportSendError("That failure is no longer current. No retry was sent.");
        return false;
      }
      submitInFlightRef.current = true;
      setIsSubmitting(true);
      // A send whose answer was lost keeps its id on the draft. Sent again
      // while a turn runs, it keeps that id and takes the dispatch path: the
      // backend finds its queued copy (or the provider's receipt) by id, where
      // a new queue item under a fresh id could run the same prompt twice.
      const unresolvedRequestId =
        canQueue && ownsDraft && launchRequestId === undefined ? draft.requestId : undefined;
      const queueSend = canQueue && unresolvedRequestId === undefined;
      const dispatchRequestId = queueSend
        ? undefined
        : (requestId ?? draft.requestId ?? crypto.randomUUID());
      if (dispatchRequestId && ownsDraft) updateDraft(sessionKey, { requestId: dispatchRequestId });
      reportSendError(null);
      transcriptConfirmedRequestIdRef.current = null;
      if (shownAsSent) showInTranscript(true);
      const options = {
        requestId: dispatchRequestId,
        ...(submitOptions?.failureSessionId
          ? { failureSessionId: submitOptions.failureSessionId }
          : {}),
        model: composer?.selectedModelId,
        reasoningEffort: composer?.selectedReasoningId,
        mode: modeOverride ?? composer?.selectedModeId,
        fastMode: composer?.fastModeEnabled ?? undefined,
        subAgent: platform === "claude" ? effectiveComposeProfileId : undefined,
        executionAgent: platform === "opencode" ? effectiveComposeProfileId : undefined,
        includeLocalSettings: platform === "claude" ? composer?.includeLocalSettings : undefined,
        promptSuggestions: platform === "claude" ? composer?.promptSuggestionsEnabled : undefined,
        attachments: submittedAttachments.map((attachment) => ({
          type: attachment.type,
          path: attachment.path,
          filename: attachment.name,
        })),
        ...(commandIntent ? { command: commandIntent } : {}),
      };
      /*
       * A new tab's first dispatch only returns once the provider session is
       * created and its CLI has started, long after the prompt shows as running.
       * Confirm it from the transcript too: an empty session id is filled in
       * from the projection once the new session reports one.
       */
      const confirmationSessionId = transcriptAtDispatch.sessionId ?? "";
      const transcriptConfirmation =
        dispatchRequestId !== undefined
          ? {
              requestId: dispatchRequestId,
              sessionId: confirmationSessionId,
              priorMessageIds: Array.from(transcriptAtDispatch.messageIds),
            }
          : undefined;
      if (transcriptConfirmation) {
        if (ownsDraft) {
          updateDraft(sessionKey, {
            requestId: dispatchRequestId,
            pendingTranscriptConfirmation: transcriptConfirmation,
          });
        }
      }
      if (!queueSend) {
        if (hidesDraft) hideSentDraft(sessionKey);
        putSubmittedRow({
          id: optimisticId,
          text: userPrompt,
          attachments: submittedAttachments,
          createdAt: submittedAt,
          requestId: dispatchRequestId,
          sessionId: transcriptAtDispatch.sessionId,
          priorDisplayIds:
            shownAsSent || openingPrompt ? priorDisplayIds : transcriptAtDispatch.displayIds,
          shownBeforeDispatch: shownAsSent || Boolean(openingPrompt),
          confirmation: transcriptConfirmation,
          launchAttachments: launchRequestId === undefined ? undefined : submittedAttachments,
        });
      }
      const openingFallback =
        dispatchRequestId === tabInitialPromptRequestId(data.environmentId, tabId)
          ? beginTabInitialPromptFallback(dispatchRequestId)
          : undefined;
      let keepTranscriptConfirmation = false;
      // The provider will never run this id: a resend has to mint a new one.
      let requestIdRetired = false;
      // Auto-steer queues the message under an id it knows, then steers it out
      // of the queue: anything short of a delivered steer leaves it queued.
      // A busy refusal can also put an apparently idle send in the queue.
      // In that case the backend checks the live run before steering.
      const autoSteer = shouldAutoSteer({
        enabled: autoSteerEnabled,
        steerAvailable: canQueue
          ? steerAvailable
          : projection?.capabilities?.actions?.steer === true,
        command: commandIntent !== undefined || rawCommand,
        preparedPrompt,
        text: prompt,
        attachments: submittedAttachments,
        pendingHandoff: Boolean(handoff.pendingHistory),
      });
      // The queue item's id is chosen here, so its chip can be drawn before
      // the backend answers and handed over to the backend's row by id (FB-2).
      const queueItemId = queueSend ? crypto.randomUUID() : undefined;
      let delivered = false;
      try {
        if (queueItemId) {
          if (hidesDraft) hideSentDraft(sessionKey);
          setProvisionalQueueItems((current) => [
            ...current,
            { id: queueItemId, sessionKey, text: userPrompt },
          ]);
          try {
            await enqueue(prompt, { ...options, requestId: queueItemId });
          } finally {
            // `enqueue` resolves after the queue it wrote has been read back.
            setProvisionalQueueItems((current) =>
              current.filter((item) => item.id !== queueItemId),
            );
          }
          clearSent();
          delivered = true;
          consumeBrowserAnnotations(data.environmentId, submittedBrowserAnnotationIds);
          if (
            commandSubmission.kind === "command" &&
            commandSubmission.command?.inputPolicy?.busy === "idle"
          ) {
            toast.info(
              `${commandSubmission.command.name} is queued and runs when ${label} is idle`,
            );
          }
          // Steering waits on the provider; the composer does not wait for it.
          if (autoSteer) void steerQueuedMessage(queueItemId, submitOptions?.interrupt);
          return true;
        }
        const outcome = await send(prompt, options);
        if (openingFallback?.backendOwned) {
          removeSubmittedRow();
          delivered = true;
          return true;
        }
        const transcriptConfirmed =
          dispatchRequestId !== undefined &&
          transcriptConfirmedRequestIdRef.current === dispatchRequestId;
        if (outcome.outcome === "accepted" || transcriptConfirmed) {
          delivered = true;
          transcriptConfirmedRequestIdRef.current = null;
          if (outcome.outcome === "accepted" && outcome.deliveredAs === "queued") {
            // The queue owns this id. Only a real transcript echo should
            // make it look delivered, even if the queue drains immediately.
            removeSubmittedRow();
            toast.info("Message queued");
            if (autoSteer) {
              void steerQueuedMessage(outcome.requestId, submitOptions?.interrupt);
            }
          }
          // The transcript echo may already have cleared this prompt, and a
          // dispatch can take long enough for the next one to be typed since.
          const ownedDraft = composeDrafts.getState().drafts.get(sessionKey);
          if (ownsDraft && ownedDraft?.requestId === dispatchRequestId) {
            clearSent();
            consumeBrowserAnnotations(data.environmentId, submittedBrowserAnnotationIds);
          } else if (launchRequestId !== undefined) {
            removeSentLaunchAttachments(submittedAttachments);
          }
          return true;
        }
        if (outcome.outcome === "rejected") removeSubmittedRow();
        requestIdRetired = outcome.outcome === "rejected" && outcome.requestIdRetired === true;
        if (outcome.outcome === "rejected" && requestIdRetired && dispatchRequestId) {
          releaseRetiredRequestId(dispatchRequestId, outcome.error);
        }
        keepTranscriptConfirmation = outcome.outcome === "unknown";
        /*
         * A backend-reported unknown is a parked dispatch: the
         * reconciling/action-required card is its single source of feedback, so
         * a red error here would flash alongside it. A transport failure is
         * different — the RPC failed before the backend persisted anything, so
         * no card can arrive and the optimistic bubble must not stay looking
         * delivered with no feedback.
         */
        const transportFailure = outcome.outcome === "unknown" && outcome.origin === "transport";
        if (transportFailure) removeSubmittedRow();
        if (transportFailure) {
          reportSendError(
            `The connection dropped before ${label} confirmed your last message. Retrying uses the same request id, so it cannot run twice.`,
          );
        } else if (outcome.outcome === "rejected") {
          reportSendError(outcome.error);
        }
      } catch (error) {
        removeSubmittedRow();
        if (openingFallback?.backendOwned) {
          delivered = true;
          return true;
        }
        reportSendError(error instanceof Error ? error.message : String(error));
      } finally {
        openingFallback?.release();
        submitInFlightRef.current = false;
        setIsSubmitting(false);
        // Delivered drafts are gone by now; anything else returns to the
        // composer, its follow-up still set aside.
        if (!delivered) {
          cancelHeldFollowUp(
            "Your next message was kept as a follow-up because delivery of the previous message was not confirmed.",
          );
        }
        showInTranscript(false);
        restartHeldSendDeadline();
        if (restoreComposerFocus) {
          queueMicrotask(() => inputRef.current?.focus());
        }
      }
      if (
        failureRetry ||
        (launchRequestId !== undefined &&
          (!ownsDraft || currentDraft().requestId !== launchRequestId))
      )
        return false;
      updateDraft(sessionKey, {
        text: openingPrompt ? (launchDraft?.text ?? draft.text) : text,
        mentions: launchDraft?.mentions ?? draft.mentions,
        annotations: launchDraft?.annotations ?? draft.annotations,
        ...(launchRequestId === undefined ? { attachments: submittedAttachments } : {}),
        ...(requestIdRetired
          ? { requestId: undefined }
          : dispatchRequestId
            ? { requestId: dispatchRequestId }
            : {}),
        ...(keepTranscriptConfirmation && transcriptConfirmation
          ? { pendingTranscriptConfirmation: transcriptConfirmation }
          : { pendingTranscriptConfirmation: undefined }),
      });
      return false;
    },
    [
      composeScope,
      composeDrafts,
      attachmentCapabilities,
      autoSteerEnabled,
      beforeSend,
      composer?.fastModeEnabled,
      composer?.selectedModeId,
      composer?.selectedModelId,
      composer?.selectedReasoningId,
      effectiveComposeProfileId,
      composer?.includeLocalSettings,
      composer?.promptSuggestionsEnabled,
      canQueue,
      classifyCommand,
      consumeBrowserAnnotations,
      data.environmentId,
      data.sessionId,
      discardProvisionalDraft,
      refreshUserCommands,
      clearSentDraft,
      hideSentDraft,
      uncoverSentDraft,
      restartHeldSendDeadline,
      steerQueuedMessage,
      enqueue,
      handoff.pendingHistory,
      initialPromptAttachments,
      isDispatching,
      isRunning,
      label,
      performAction,
      platform,
      projection?.capabilities,
      projectedSessionId,
      projection?.sessionId,
      projection?.slashCommands,
      turnRunId,
      recoverableDispatch,
      releaseRetiredRequestId,
      removeSentLaunchAttachments,
      runGoalCommand,
      setGoalPanelOpen,
      selectedModel?.supportsImageInput,
      send,
      sendLocked,
      settleHeldSubmit,
      serializeForLLM,
      sessionKey,
      sessionStateAuthoritative,
      steerAvailable,
      tabId,
      updateDraft,
      visibleAuthoritativeMessageIds,
      visibleDisplayMessageIds,
      sendingHeldReason,
      controlsPending,
      controlsSettled,
      showComposerError,
    ],
  );
  useEffect(() => {
    latestSubmitRef.current = submit;
  }, [submit]);

  /** A composer send, and the move to the next tab once it is accepted. */
  const submitComposer = useCallback(
    async (
      text: string,
      requestId: string | undefined,
      mode: "build" | "plan" | undefined,
      options: { literal?: boolean; interrupt?: boolean; next?: NextAttention },
    ) => {
      const accepted = await submit(text, requestId, false, mode, {
        ...options,
        preflight: true,
        composer: true,
      });
      if (accepted && options.next) nextAttention.open(options.next);
    },
    [nextAttention, submit],
  );
  const sendFromComposer = useCallback(
    (text: string, options?: { literal?: true; interrupt?: true; next?: true }) => {
      const { next, ...rest } = options ?? {};
      void submitComposer(text, undefined, undefined, {
        ...rest,
        ...(next ? { next: nextAttention.choose() } : {}),
      });
    },
    [nextAttention, submitComposer],
  );

  // Retry owns its request id independently of the composer's draft.
  const sendPreparedRetry = useCallback(
    async (text: string, requestId: string) => {
      const failureSessionId = projection?.sessionId;
      const draftAtClick = nativeComposeDraft(composeDrafts.getState(), sessionKey);
      if (
        !failureSessionId ||
        draftAtClick.uploadId ||
        draftAtClick.text.trim() ||
        draftAtClick.attachments.length ||
        draftAtClick.annotations.length
      )
        return false;
      return submit(text, requestId, true, undefined, {
        literal: true,
        noQueue: true,
        preflight: true,
        failureSessionId,
      });
    },
    [composeDrafts, projection?.sessionId, sessionKey, submit],
  );
  const pendingRetryPromptId = preflight?.retryPromptId;
  // Keep the failure's controls mounted while its own provisional row is last,
  // so a stopped check leaves focus on the same Retry button.
  const failureRecoveryMessages = useMemo(
    () =>
      pendingRetryPromptId && messages.at(-1)?.id === pendingRetryPromptId
        ? messages.slice(0, -1)
        : messages,
    [messages, pendingRetryPromptId],
  );
  // Only a failed turn's Retry asks whether the composer is in use, so only
  // then does typing the first character render the tab.
  const failureActionable = useMemo(
    () => actionableProviderFailureId(failureRecoveryMessages) !== undefined,
    [failureRecoveryMessages],
  );
  const draftInUse = useNativeComposeStore(
    (state) =>
      failureActionable &&
      composerShowsContent(nativeComposeDraft(state, createSessionKey(data.environmentId, tabId))),
  );
  // An upload belongs to the draft it was started from, and `submit` refuses
  // while one is in flight, so Retry has to say why instead of doing nothing.
  const uploadPending = useNativeComposeStore(
    (state) =>
      failureActionable &&
      Boolean(nativeComposeDraft(state, createSessionKey(data.environmentId, tabId)).uploadId),
  );
  const failureRecovery = useProviderFailureRecovery({
    messages: failureRecoveryMessages,
    sendPrepared: sendPreparedRetry,
    retryPending: pendingRetryPromptId !== undefined,
    draftInUse,
    sendUnavailableReason:
      sendingHeldReason ??
      (isRunning || isProviderTurnActive
        ? "Wait for the current turn to finish."
        : uploadPending
          ? "Wait for the file upload to finish."
          : sendLocked
            ? "Sending is not available right now."
            : undefined),
    modelChangeAvailable:
      Boolean(composer) && !settingsLocked && resolvedComposer.models.length > 1,
  });

  useEffect(() => {
    sendAsTextRef.current = () => {
      const current = nativeComposerContent(
        nativeComposeDraft(composeDrafts.getState(), sessionKey),
      );
      sendFromComposer(current.text, { literal: true });
    };
  }, [sendFromComposer, sessionKey, composeDrafts]);

  const canArchiveResumable = Boolean(adapter.capabilities.actions?.archive);
  /**
   * Provider entries mapped to the shared picker's neutral row shape. Sorting
   * and current-session exclusion belong to the dialog and the backend, not to
   * each provider's own copy of a list.
   */
  const fetchResumableSessions = useCallback(
    async (): Promise<ResumableSession[]> =>
      (await listResumable(canArchiveResumable ? { includeArchived: true } : undefined)).map(
        (entry) => ({
          id: entry.sessionId,
          ...(entry.title ? { title: entry.title } : {}),
          activityAt: entry.updatedAt ?? entry.createdAt ?? null,
          ...(entry.status ? { status: entry.status } : {}),
          ...(entry.detail ? { detail: entry.detail } : {}),
          ...(entry.parentId ? { parentId: entry.parentId } : {}),
          ...(entry.branchLabel ? { branchLabel: entry.branchLabel } : {}),
          ...(entry.archived ? { archived: true } : {}),
          ...(entry.archivable === false ? { archivable: false } : {}),
        }),
      ),
    [canArchiveResumable, listResumable],
  );

  /**
   * Retire the suggestion locally and, where the provider tracks it, remotely.
   * `promptSuggestions` is the neutral capability, so this works for whichever
   * providers report suggestions rather than only for Claude.
   */
  const dismissSuggestion = useCallback(() => {
    if (adapter.capabilities.composer.promptSuggestions !== true) return;
    setSuggestionDismissPending(true);
    void dismissSuggestedPrompt()
      .catch((error) =>
        toast.error(error instanceof Error ? error.message : "Failed to dismiss suggestion"),
      )
      .finally(() => setSuggestionDismissPending(false));
  }, [adapter.capabilities.composer.promptSuggestions, dismissSuggestedPrompt]);

  /*
   * Each step starts from the newest choice, pending or confirmed, read
   * synchronously: two presses inside one round trip advance two modes.
   */
  const latestPendingControls = optimisticControls.latest;
  const cycleMode = useMemo(() => {
    if (isPipelineReview) return undefined;
    const modes = composer?.modes ?? [];
    if (modes.length >= 2 && !settingsLocked) {
      return () => {
        const pending = latestPendingControls();
        const current = pending.selectedModeId ?? composer?.selectedModeId ?? "build";
        const index = modes.findIndex((mode) => mode.id === current);
        const next = modes[(index + 1) % modes.length];
        if (next) void updateControlsSafely({ mode: next.id });
      };
    }
    if (composeExecutionProfiles.length < 2 || settingsLocked) return undefined;
    return () => {
      const pending = latestPendingControls();
      const current =
        ("selectedExecutionProfileId" in pending
          ? pending.selectedExecutionProfileId
          : undefined) ??
        effectiveComposeProfileId ??
        DEFAULT_EXECUTION_PROFILE_ID;
      const index = composeExecutionProfiles.findIndex((profile) => profile.id === current);
      const next = composeExecutionProfiles[(index + 1) % composeExecutionProfiles.length];
      if (next) void updateControlsSafely({ executionProfileId: next.id });
    };
  }, [
    composeExecutionProfiles,
    composer?.modes,
    composer?.selectedModeId,
    effectiveComposeProfileId,
    isPipelineReview,
    latestPendingControls,
    settingsLocked,
    updateControlsSafely,
  ]);

  const stopSafely = useCallback(async () => {
    const request = { sessionKey, sessionId: turnSessionId, turn: stopTurnIdentity };
    setStopRequest(request);
    try {
      await stop();
    } catch (error) {
      setStopRequest((current) => (current === request ? null : current));
      toast.error(error instanceof Error ? error.message : `Failed to stop ${label}`);
    }
  }, [label, sessionKey, stop, stopTurnIdentity, turnSessionId]);
  useEscapeToStop({
    isActive: ownsGlobalShortcuts ?? isActive,
    isLoading: isTurnActive,
    onStop: stopSafely,
    scopeRef: inputContainerRef,
  });
  useManualSessionRefresh({
    refreshRequestId,
    isReady: Boolean(projection),
    agentLabel: label,
    refresh: async (options) => {
      await refresh(options);
    },
  });

  const openMigratedAnnotation = useCallback(
    (annotationId: string) =>
      openWebAnnotationThread(data.environmentId, annotationId, {}, composeScope),
    [composeScope, data.environmentId],
  );
  const handleWorkspaceFileAttach = useCallback(
    (file: FileCandidate) => {
      if (queueEditPendingRef.current) return;
      // Into what the composer shows: a follow-up while a prompt is in flight.
      const current = nativeComposerContent(
        nativeComposeDraft(composeDrafts.getState(), sessionKey),
      );
      const resolved = resolveWorkspaceAttachment(file, {
        containerId: data.containerId,
        worktreePath: envWorktreePath ?? coordinatorWorkspacePath,
        allowFiles: attachmentCapabilities.files,
        allowImages: attachmentCapabilities.images,
        modelSupportsImages: selectedModel?.supportsImageInput,
        modelLabel: selectedModel?.label,
        attachedCount: current.attachments.length,
      });
      if ("error" in resolved) {
        toast.error(resolved.error, { description: resolved.description });
        return;
      }
      editComposerDraft(sessionKey, {
        attachments: [...current.attachments, resolved.attachment],
      });
    },
    [
      composeDrafts,
      attachmentCapabilities.files,
      attachmentCapabilities.images,
      data.containerId,
      envWorktreePath,
      coordinatorWorkspacePath,
      selectedModel?.label,
      selectedModel?.supportsImageInput,
      sessionKey,
      editComposerDraft,
    ],
  );
  /*
   * Read when an upload settles rather than when the file is chosen: the
   * model picker can change (optimistically, before the backend confirms)
   * while a remote write is in flight, and Send refuses an image the newly
   * selected model cannot read.
   */
  const uploadCapabilitiesRef = useRef<UploadCapabilities>({ files: false, images: false });
  useLayoutEffect(() => {
    uploadCapabilitiesRef.current = {
      files: attachmentCapabilities.files,
      images: attachmentCapabilities.images && selectedModel?.supportsImageInput !== false,
      textFilesOnly: fileAttachmentsRequireText(platform),
    };
  }, [
    attachmentCapabilities.files,
    attachmentCapabilities.images,
    selectedModel?.supportsImageInput,
    platform,
  ]);
  const handleUploadFile = useCallback(
    (file: File) => {
      if (queueEditPendingRef.current) return;
      void uploadComposerFile(file, {
        scope: composeScope,
        sessionKey,
        environmentId: data.environmentId,
        capabilities: () => uploadCapabilitiesRef.current,
      });
    },
    [composeScope, sessionKey, data.environmentId],
  );
  const handlePastedImage = useCallback(
    (attachment: { id: string; type: "image"; path: string; previewUrl: string; name: string }) => {
      if (queueEditPendingRef.current) return;
      const current = nativeComposerContent(
        nativeComposeDraft(composeDrafts.getState(), sessionKey),
      );
      editComposerDraft(sessionKey, { attachments: [...current.attachments, attachment] });
    },
    [sessionKey, editComposerDraft, composeDrafts],
  );
  const writeSpecialImage = useCallback(
    (filename: string, base64Data: string) =>
      reportId
        ? backendForScope(composeScope).writeBugReportAttachment(reportId, filename, base64Data)
        : backendForScope(composeScope).writeCoordinatorAttachment(
            data.environmentId,
            filename,
            base64Data,
          ),
    [composeScope, data.environmentId, reportId],
  );
  useNativeComposeBarPaste({
    inputContainerRef,
    containerId: data.containerId ?? null,
    worktreePath: isReadOnlyCoordinator || isBugReport ? undefined : envWorktreePath,
    writeImage: isReadOnlyCoordinator || isBugReport ? writeSpecialImage : undefined,
    onAttach: handlePastedImage,
    canAttachImage: () =>
      !queueEditPendingRef.current &&
      attachmentCapabilities.images &&
      selectedModel?.supportsImageInput !== false,
    onImageRejected: () => toast.error("Images are not supported by this agent"),
    logLabel: "SharedNativeAgentController",
  });
  useComposerMountFocus(inputRef, isActive);
  useRequestedComposerFocus({
    environmentId: data.environmentId,
    tabId,
    isActive: ownsGlobalShortcuts ?? isActive,
    focus: () => inputRef.current?.focus(),
    questionsTakeFocus: true,
  });
  useRequestedErrorView({
    environmentId: data.environmentId,
    tabId,
    ready: isActive && sourceMessages.length > 0,
    showLatest: scrollToBottom,
  });
  useFocusComposerShortcut({
    isActive: ownsGlobalShortcuts ?? isActive,
    inputRef,
    scopeRef: inputContainerRef,
  });

  const forkPlan = useMemo(
    () =>
      buildMessageForkPlan(handoff.displayMessages, {
        responseInProgress: isTurnActive,
        resolvePromptBoundary: (message, allMessages) =>
          resolveNativeAgentPromptBoundary(platform, message, allMessages),
        resolveResponseBoundary: (message, allMessages) =>
          resolveNativeAgentResponseBoundary(platform, message, allMessages),
      }),
    [handoff.displayMessages, isTurnActive, platform],
  );
  const forkPlanRef = useRef(forkPlan);
  useLayoutEffect(() => {
    forkPlanRef.current = forkPlan;
  }, [forkPlan]);

  const forkSourceSessionId = projection?.sessionId;
  const forkSourceTitle = projection?.title;
  const handleFork = useCallback(
    async (messageId: string, kind: MessageForkKind) => {
      if (forkLatchRef.current || !forkSourceSessionId) return;
      forkLatchRef.current = true;
      setForkInFlight(true);
      try {
        const planned = forkPlanRef.current.get(messageId);
        if (!planned || planned.kind !== kind) {
          throw new Error("The selected message is no longer in this session");
        }
        const fresh = planned.boundary.type === "session-start";
        const forked = fresh
          ? { tabId: crypto.randomUUID(), draft: undefined }
          : await forkTab(composeScope, {
              environmentId: data.environmentId,
              tabId,
              agent: platform,
              sessionId: forkSourceSessionId,
              messageId:
                planned.boundary.type === "message" ? planned.boundary.messageId : undefined,
            });
        const forkTabId = forked.tabId;
        const forkSessionKey = createSessionKey(data.environmentId, forkTabId);
        if (planned.kind === "prompt") {
          const restoredDraft = reconcileForkPromptDraft(planned, forked.draft);
          updateDraft(forkSessionKey, {
            text: restoredDraft.text,
            mentions: [],
            attachments: [],
            annotations: restoredDraft.annotations,
          });
        }
        const panes = paneLayouts.getState();
        if (fresh)
          panes.addTab(
            panes.getActivePaneId(data.environmentId),
            {
              id: forkTabId,
              type: "agent-native",
              displayTitle: `${forkSourceTitle ?? label} (fork)`,
              nativeAgentData: {
                ...data,
                platform,
                sessionId: undefined,
              },
            },
            data.environmentId,
          );
        const attachmentNotice = forkAttachmentNotice(planned.droppedAttachmentCount);
        if (attachmentNotice) toast.warning(attachmentNotice);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : `Failed to fork ${label}`);
      } finally {
        forkLatchRef.current = false;
        setForkInFlight(false);
      }
    },
    [
      composeScope,
      data,
      forkSourceSessionId,
      forkSourceTitle,
      tabId,
      label,
      platform,
      updateDraft,
      paneLayouts,
    ],
  );
  const handleForkAction = useCallback(
    (messageId: string, kind: MessageForkKind) => {
      void handleFork(messageId, kind);
    },
    [handleFork],
  );
  // useMessageForkAction retains one element per message, which is what lets
  // memo(NativeMessage) skip old rows while a new tool call streams. An inline
  // callback here would invalidate that whole cache on every controller render.
  const renderForkAction = useMessageForkAction({
    agentLabel: label,
    disabled: forkInFlight || phase === "running" || phase === "recovering",
    onFork: handleForkAction,
  });
  const rewindEnabled =
    Boolean(adapter.capabilities.actions?.rewindMessages) &&
    hasEnvironmentRecord &&
    Boolean(projection?.sessionId);
  // A pending upload lands in this draft when it settles, so a rewind that
  // restored into it would gain an unrelated file.
  const composerHasDraft = useCallback(
    () => composerHoldsWork(nativeComposeDraft(composeDrafts.getState(), sessionKey)),
    [composeDrafts, sessionKey],
  );
  const restoreRewoundDraft = useCallback(
    (restored: { text: string; annotations: TranscriptAnnotation[] }) => {
      editComposerDraft(sessionKey, {
        text: restored.text,
        mentions: [],
        attachments: [],
        annotations: restored.annotations,
      });
    },
    [sessionKey, editComposerDraft],
  );
  const messageRewind = useMessageRewind({
    platform,
    agentLabel: label,
    enabled: rewindEnabled,
    messages: handoff.displayMessages,
    responseInProgress: isTurnActive,
    disabled: forkInFlight || phase === "running" || phase === "recovering",
    performAction,
    composerHasDraft,
    restoreDraft: restoreRewoundDraft,
  });
  const { renderRewindAction } = messageRewind;
  const joinMessageActions = useJoinedMessageActions();
  const forkEnabled = Boolean(adapter.capabilities.fork);
  const renderMessageActions = useCallback(
    (message: NativeMessage) => {
      const planned = forkEnabled ? forkPlan.get(message.id) : undefined;
      return joinMessageActions(
        message.id,
        planned ? renderForkAction(message.id, planned.kind) : null,
        renderRewindAction(message.id),
      );
    },
    [forkEnabled, forkPlan, joinMessageActions, renderForkAction, renderRewindAction],
  );
  // Cursor rows without the marker (older transcripts) fall back to their plan
  // call. An explicit `false` is a read-only workflow turn: never a plan to approve.
  const latestIsPlanReview =
    latestAssistantMessage?.planReview === true ||
    (platform === "cursor" &&
      latestAssistantMessage !== undefined &&
      latestAssistantMessage.planReview !== false &&
      nativeMessageHasPlanTool(latestAssistantMessage));
  const showPlanReview =
    !isPipelineReview &&
    (platform === "codex" || platform === "cursor") &&
    composer?.selectedModeId === "plan" &&
    phase === "idle" &&
    latestIsPlanReview &&
    latestAssistantMessage !== undefined &&
    transcriptTail.latestAssistantIndex > transcriptTail.lastUserTurnIndex &&
    latestAssistantMessage.id !== dismissedPlanReviewId;
  const latestAssistantMessageId = latestAssistantMessage?.id;
  const applyControlsInOrder = optimisticControls.applyStrict;
  const switchPlanToBuild = useCallback(
    async (implementPrompt?: string, address = false) => {
      if (planTransitionPending) return;
      setPlanTransitionPending(true);
      try {
        if (implementPrompt || address) {
          const message = projection?.messages.findLast(
            (row) => row.role === "assistant" || row.role === "user",
          );
          if (!projection?.sessionId || message?.role !== "assistant" || !(await controlsSettled()))
            throw new Error("Review the current message and settings before submitting.");
          await reviewedPrompt(composeScope, {
            environmentId: data.environmentId,
            tabId,
            sessionId: projection.sessionId,
            agent: platform,
            message,
            kind: address ? "address" : "implement",
            implementation: implementPrompt,
          });
        } else await applyControlsInOrder({ mode: "build" });
        setDismissedPlanReviewId(latestAssistantMessageId ?? null);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Failed to leave plan mode");
      } finally {
        setPlanTransitionPending(false);
        void refresh().catch(() => undefined);
      }
    },
    [
      planTransitionPending,
      projection,
      composeScope,
      data.environmentId,
      tabId,
      platform,
      controlsSettled,
      applyControlsInOrder,
      latestAssistantMessageId,
      refresh,
    ],
  );
  const planCards = useAgentPlanCardScope({
    messages,
    historyComplete: !canLoadEarlierHistory && projection?.messageWindow?.truncated !== true,
    reviewApplies: platform === "cursor" && showPlanReview,
    pending: planTransitionPending,
    switchPlanToBuild,
  });

  useEffect(() => {
    if (backendOwnsStartupPrompt && initialPrompt) {
      clearTabInitialPrompt(tabId, data.environmentId);
      return;
    }
    // A held opening prompt waits: this effect runs again once sending is allowed.
    if (sendingHeld) return;
    if (!projection || initialPromptSentRef.current || !initialPrompt?.trim()) return;
    // A tab that asked to resume a specific conversation carries a prompt that
    // only makes sense inside it — "address every finding" means nothing in an
    // empty session. Adoption falls back to creating a fresh session when the
    // provider has forgotten the rollout, so refuse to fire the startup prompt
    // at whatever session we actually landed in and say why instead.
    const requestedSessionId = requestedResumeSessionIdRef.current;
    if (requestedSessionId && projection.sessionId && projection.sessionId !== requestedSessionId) {
      initialPromptSentRef.current = true;
      clearTabInitialPrompt(tabId, data.environmentId);
      setSendError(
        "The conversation this tab was opened to resume is no longer available, " +
          "so its opening message was not sent. Send it yourself to continue in " +
          "this new session.",
      );
      return;
    }
    initialPromptSentRef.current = true;
    // `noQueue`: the backend queue may already have sent this very prompt under
    // the same id (`handTabInitialPromptToBackend`), so it waits for idle
    // rather than joining the queue without an id.
    void submit(
      initialPrompt,
      tabInitialPromptRequestId(data.environmentId, tabId),
      true,
      undefined,
      {
        noQueue: true,
      },
    ).then((accepted) => {
      if (accepted) clearTabInitialPrompt(tabId, data.environmentId);
      else initialPromptSentRef.current = false;
    });
    // `submit` refuses while a queue edit, another send or a pre-send check
    // holds its ref. Refs wake nothing, so the states released alongside them
    // are listed here and a refused prompt is retried once the last one clears
    // (`sendLocked` already carries two of them, but not `preparingSend`).
  }, [
    backendOwnsStartupPrompt,
    clearTabInitialPrompt,
    data.environmentId,
    initialPrompt,
    isSubmitting,
    preparingSend,
    projection,
    queueEditPending,
    sendingHeld,
    setSendError,
    submit,
    tabId,
  ]);

  const blockedMessage =
    dispatchFeedback &&
    dispatchFeedback.requestId === recoverableDispatch?.requestId &&
    !isResolvingDispatch
      ? (dispatchFeedback.error ??
        (actionableDispatch
          ? "Resolve the unconfirmed message above — retry or discard it — before sending another."
          : `Waiting for ${label} to confirm your last message before sending another.`))
      : undefined;
  const submissionError = blockedMessage ?? sendError ?? draft.submissionError;
  // While sending is held the owner's own notice explains the pane, so a saved
  // view's error is not a second failure. A failed read still is one: the
  // backend answers a held conversation's reads from saved data.
  // Composer errors have their own row. They cannot explain a connection
  // failure and must never obscure which operation the red Retry will repeat.
  // An overload refusal is not a failure: the conversation stays readable.
  const readError = transcriptFailure ?? stateFailure;
  const errorMessage =
    readError ?? (sendingHeld ? null : (runtimeError ?? projection?.turn.error ?? null));
  // An uninitialized inactive tab has neither a projection nor an in-flight
  // refresh. That is still a pending connection, not a failed one: newly added
  // tabs can render for one commit before pane selection marks them active,
  // and `isRefreshing` reads false for a tab that was never asked to connect.
  //
  // A settled read is the opposite case. The backend answered, and answered
  // with nothing, so the session really is gone — say so, because "error" is
  // the only state carrying the retry control and the failure text.
  //
  // Retry and a new identity both start work with `isRefreshing`. That has to
  // win over the previous completed-read/error, or the only recovery control
  // stays on screen while the reconnect is already running.
  const connectionState =
    transcriptFailure || stateFailure
      ? ("error" as const)
      : sendingHeld
        ? isRefreshing || transcriptRefreshing
          ? ("connecting" as const)
          : ("connected" as const)
        : ((sessionStateAuthoritative ? projection?.connection : undefined) ??
          (readDelayed ||
          isRefreshing ||
          transcriptRefreshing ||
          sessionStateRefreshing ||
          sessionStateAvailability === "refreshing"
            ? ("connecting" as const)
            : runtimeError || hasCompletedRead
              ? ("error" as const)
              : ("connecting" as const)));
  useLayoutEffect(() => {
    focusedVisitTrace(data.environmentId, tabId)?.record({
      kind: "connection",
      connected: connectionState === "connected" && sessionStateAuthoritative,
      failed: connectionState === "error",
    });
  }, [connectionState, data.environmentId, sessionStateAuthoritative, tabId]);
  const visibleRows = visibleDisplayMessageIds.length;
  const hasRows = visibleRows > 0;
  const hasProjection = !!projection;
  useLayoutEffect(() => {
    if (!isActive || hiddenByLayout) return;
    const v = visit(composeScope.nodeId, data.environmentId);
    if (!v) return;
    const pane = v.tab(tabId, platform, hasProjection, visibleRows);
    if (!pane) return;
    if (sessionStateAuthoritative) {
      pane.unlockedMs ??= v.elapsed();
      if (pane.held && !pane.establishment) {
        pane.establishment = "retained";
        pane.establishedMs = v.elapsed();
      }
    }
    v.settle();
  }, [
    composeScope,
    data.environmentId,
    tabId,
    platform,
    isActive,
    hiddenByLayout,
    sessionStateAuthoritative,
    visibleRows,
    hasProjection,
  ]);
  // The first paint of rows: two frames after rows first become visible. Row
  // updates and authority changes do not restart it, only losing visibility
  // or rows does.
  useLayoutEffect(() => {
    if (!isActive || hiddenByLayout || !hasRows || typeof requestAnimationFrame !== "function")
      return;
    const v = visit(composeScope.nodeId, data.environmentId);
    const pane = v?.panes.get(tabId);
    if (!v || !pane || pane.paintedMs !== undefined) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        pane.paintedMs ??= v.elapsed();
        v.settle();
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [composeScope, data.environmentId, tabId, isActive, hiddenByLayout, hasRows]);
  useEffect(() => {
    const opening = coordinatorOpeningPrompt;
    if (!opening || !onCoordinatorOpeningPromptSettled || !claimCoordinatorOpeningPrompt) return;
    const blockedReason =
      sendingHeldReason ??
      (authenticationRequired
        ? "Sign in before sending the opening message."
        : connectionState === "error"
          ? "Reconnect before sending the opening message."
          : sessionStateAuthoritative &&
              (isRunning || phase === "blocked" || phase === "cancelling")
            ? "Another turn is already active. Send the opening message when it finishes."
            : undefined);
    if (blockedReason) {
      if (claimCoordinatorOpeningPrompt(opening.requestId)) {
        onOpeningPromptSent?.(false);
        onCoordinatorOpeningPromptSettled(opening.requestId, blockedReason);
      }
      return;
    }
    if (sendLocked || isDispatching || preparingSend) return;

    if (!claimCoordinatorOpeningPrompt(opening.requestId)) return;
    // The authoritative read triggers the external dispatch. Its normal
    // submit path marks the composer as busy synchronously.
    // oxlint-disable-next-line react/set-state-in-effect
    void submit(opening.text, opening.requestId, true, undefined, {
      noQueue: true,
      openingPrompt: opening,
    }).then(
      (accepted) => {
        onCoordinatorOpeningPromptSettled(opening.requestId);
        onOpeningPromptSent?.(accepted);
      },
      (error: unknown) => {
        onCoordinatorOpeningPromptSettled(
          opening.requestId,
          error instanceof Error ? error.message : "The opening message could not be sent.",
        );
        onOpeningPromptSent?.(false);
      },
    );
  }, [
    authenticationRequired,
    claimCoordinatorOpeningPrompt,
    connectionState,
    coordinatorOpeningPrompt,
    isDispatching,
    isRunning,
    onCoordinatorOpeningPromptSettled,
    onOpeningPromptSent,
    phase,
    preparingSend,
    sendLocked,
    sendingHeldReason,
    sessionStateAuthoritative,
    submit,
  ]);
  // Visibility unmounts retain the intent in the compose store. Reconcile it
  // before replay, including expiry while hidden and provider-session changes.
  const sessionStateFailure = stateFailure ?? runtimeError;
  const heldSessionId = projection?.sessionId ?? data.sessionId;
  useEffect(() => {
    if (!heldSubmit) return;
    // Effects and timers from an older render must never consume a newer send.
    const isCurrent = () =>
      nativeComposeDraft(composeDrafts.getState(), sessionKey).heldSubmit === heldSubmit;
    if (!isCurrent()) return;
    if (draft.heldSubmitStale) {
      settleHeldSubmit();
      return;
    }
    // Behind this tab's own send, the wait is that send's: its deadline
    // starts once the send settles (`restartHeldSendDeadline`).
    if (heldSubmit.behindSend && (isSubmitting || preparingSend || draft.composerHidden)) return;
    let refusal: string | undefined;
    if (sendingHeldReason !== undefined) {
      refusal = sendingHeldReason;
    } else if (
      heldSubmit.platform !== platform ||
      (heldSubmit.sessionId !== undefined && heldSubmit.sessionId !== heldSessionId)
    ) {
      refusal = HELD_SUBMIT_CONVERSATION_CHANGED;
    } else if (Date.now() >= heldSubmit.heldAt + HELD_SUBMIT_TIMEOUT_MS) {
      refusal = `${label} did not respond in time, so nothing was sent. Try again.`;
    } else if (!sessionStateAuthoritative && sessionStateFailure) {
      refusal = `Couldn't read the ${label} session, so nothing was sent. Try again.`;
    } else if (sessionStateAuthoritative) {
      if (authenticationRequired) {
        refusal = `Sign in to ${label} before sending. Nothing was sent.`;
      } else if (phase === "blocked" || recoverableDispatch) {
        refusal = `Resolve the blocked ${label} session before sending. Nothing was sent.`;
      } else if (handoff.error) {
        refusal =
          "The transferred conversation could not be loaded, so nothing was sent. Try again.";
      }
    }
    if (refusal) {
      settleHeldSubmit(refusal);
      return;
    }
    if (!sendLocked && !isDispatching) {
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled || !isCurrent()) return;
        void submitComposer(heldSubmit.text, heldSubmit.requestId, heldSubmit.modeOverride, {
          literal: heldSubmit.literal,
          ...(heldSubmit.interrupt ? { interrupt: true } : {}),
          ...(heldSubmit.next ? { next: heldSubmit.next } : {}),
        });
      });
      return () => {
        cancelled = true;
      };
    }
    // All transient gates share the original deadline, including handoff reads,
    // busy non-queueable turns, cancellation, recovery and in-flight dispatch.
    const timeout = window.setTimeout(
      () => {
        if (isCurrent()) {
          settleHeldSubmit(`${label} did not respond in time, so nothing was sent. Try again.`);
        }
      },
      Math.max(0, heldSubmit.heldAt + HELD_SUBMIT_TIMEOUT_MS - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [
    composeDrafts,
    heldSubmit,
    draft.heldSubmitStale,
    draft.composerHidden,
    isSubmitting,
    preparingSend,
    platform,
    heldSessionId,
    label,
    sessionStateAuthoritative,
    sessionStateFailure,
    authenticationRequired,
    phase,
    recoverableDispatch,
    handoff.error,
    sendLocked,
    sendingHeldReason,
    isDispatching,
    sessionKey,
    settleHeldSubmit,
    submitComposer,
  ]);
  useEffect(() => {
    const notices = (isActive && noticeDismissalsReady ? (projection?.notices ?? []) : []).filter(
      (notice) =>
        !dismissedNoticeIds.includes(nativeNoticeDismissalId(notice)) &&
        // Shown in the composer instead, by the release above.
        !(
          retiredDispatchOwnedByDraft && nativeNoticeDismissalId(notice) === retiredDispatchNoticeId
        ) &&
        // A recovered state is authoritative even if an older renderer cache
        // briefly carries the recovery notice into the same projection.
        !(notice.kind === "recovery" && connectionState === "connected"),
    );
    const toastRecords = noticeToastRecordsRef.current;
    const programmaticDismissals = programmaticNoticeDismissalsRef.current;
    const nextRecords = new Map<string, string>();

    for (const notice of notices) {
      const noticeId = nativeNoticeDismissalId(notice);
      const toastId = nativeNoticeToastId(noticeSessionIdentity, noticeId);
      const type = nativeNoticeToastType(notice);
      const text = nativeNoticeDisplayText(notice);
      const signature = `${type}\u0000${text}`;
      nextRecords.set(toastId, signature);
      if (toastRecords.get(toastId) === signature) continue;

      programmaticDismissals.delete(toastId);
      const options = {
        id: toastId,
        duration: Infinity,
        onDismiss: () => {
          if (programmaticDismissals.delete(toastId)) return;
          dismissNotice(noticeSessionIdentity, noticeId);
        },
      };
      if (type === "loading") toast.loading(text, options);
      else if (type === "error") toast.error(text, options);
      else if (type === "warning") toast.warning(text, options);
      else toast.info(text, options);
    }

    for (const toastId of toastRecords.keys()) {
      if (nextRecords.has(toastId)) continue;
      programmaticDismissals.add(toastId);
      toast.dismiss(toastId);
    }
    toastRecords.clear();
    for (const [toastId, signature] of nextRecords) toastRecords.set(toastId, signature);
  }, [
    connectionState,
    dismissNotice,
    dismissedNoticeIds,
    isActive,
    noticeDismissalsReady,
    noticeSessionIdentity,
    projection?.notices,
    retiredDispatchNoticeId,
    retiredDispatchOwnedByDraft,
  ]);
  useEffect(() => {
    const mounted = noticeToastsMountedRef;
    const toastRecords = noticeToastRecordsRef.current;
    const programmaticDismissals = programmaticNoticeDismissalsRef.current;
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        // React Strict Mode probes effects with a setup-cleanup-setup cycle.
        // Only dismiss after a real unmount, once that immediate setup had a
        // chance to reclaim these keyed notifications.
        if (mounted.current) return;
        for (const toastId of toastRecords.keys()) {
          programmaticDismissals.add(toastId);
          toast.dismiss(toastId);
        }
        toastRecords.clear();
      });
    };
  }, []);
  // Latched for the rest of the mount once the tab has connected.
  const [hasConnectedSession, setHasConnectedSession] = useState(false);
  if (!hasConnectedSession && connectionState === "connected") setHasConnectedSession(true);
  // Whether the shell shows the pane rather than its full-pane connection states.
  const displayAvailable =
    Boolean(projection?.messages.length) ||
    (connectionState !== "error" && startupPromptPreview !== null) ||
    (connectionState !== "error" &&
      (Boolean(projection) ||
        (transcriptAvailability !== undefined && transcriptAvailability !== "unavailable"))) ||
    !hasCompletedRead;
  /**
   * Questions and plan reviews are conversational content, so they render as
   * the last transcript row. Command/file/permission approvals stay pinned
   * above the composer because they gate an action that is about to run.
   */
  const projectedInteractions = projection?.interactions;
  const allInteractions = useMemo(
    () => (sessionStateAuthoritative ? (projectedInteractions ?? []) : []),
    [projectedInteractions, sessionStateAuthoritative],
  );
  const coordinatorActionHistory = useCoordinatorActionHistory(
    Boolean(coordinatorProjectId),
    data.environmentId,
    tabId,
    platform,
    projection?.sessionId,
  );
  const coordinatorActionMarking = useCoordinatorActionMarking(
    coordinatorProjectId,
    coordinatorConversationId,
  );
  const transcriptInteractions = useMemo(
    () =>
      allInteractions.filter(
        (interaction) => interaction.kind === "question" || interaction.kind === "plan-approval",
      ),
    [allInteractions],
  );
  const pinnedInteractions = allInteractions.filter(
    (interaction) => interaction.kind !== "question" && interaction.kind !== "plan-approval",
  );
  // An agent's credential requests (docs/architecture/agent-credentials.md),
  // read from the backend so a hidden or reloaded tab shows them again.
  const credentials = useCredentialSnapshot(data.environmentId, tabId);
  const credentialRequests = pendingCredentialRequests(credentials.snapshot);
  // Claude signs in again through the backend's `claude auth login`, which its
  // card drives; the generic banner's routes do not reach it. One card,
  // whichever of the readiness, Claude's own reply or a turn-time auth notice
  // asked for it. A turn that ended for want of a login shows it inline at the
  // end of the transcript, under the reply it answers, and it stays there for
  // as long as that reply is the latest exchange. Only a lock with nothing in
  // the transcript to answer is pinned above the composer.
  const claudeSignInInline = claudeLoginRefusal !== null || claudeAuthNotice !== undefined;
  const claudeSignInError =
    claudeLoginRefusal ?? authenticationReadiness?.message ?? claudeAuthNotice?.message ?? "";
  const claudeSignInFailureAt =
    claudeLoginRefusal !== null
      ? latestAssistantMessage?.createdAt
      : (authRequiredSince ?? claudeAuthNoticeSeen?.at ?? undefined);
  const machineSignInInline =
    !!signInAuthNotice ||
    (authenticationRequired &&
      transcriptTail.lastUserTurnIndex >= 0 &&
      transcriptTail.authFailureSinceLastUserTurn);
  const machineSignInCard = useMemo(
    () =>
      sharedLogin && (authenticationRequired || machineSignInInline) ? (
        <MachineAuthRecovery
          key={`login-${platform}-${data.containerId ?? "machine"}`}
          platform={platform}
          containerId={data.containerId}
          error={authenticationReadiness?.message ?? signInAuthNotice?.message ?? "Sign-in needed"}
          failureAt={authRequiredSince ?? undefined}
        />
      ) : null,
    [
      sharedLogin,
      data.containerId,
      authenticationRequired,
      machineSignInInline,
      platform,
      authenticationReadiness?.message,
      signInAuthNotice?.message,
      authRequiredSince,
    ],
  );
  const claudeSignInCard = useMemo(
    () =>
      platform === "claude" && (authenticationRequired || claudeSignInInline) ? (
        <ClaudeAuthRecoveryCard
          key="claude-not-logged-in"
          isolated={loginScope === "isolated"}
          placement="pinned"
          error={claudeSignInError}
          failureAt={claudeSignInFailureAt}
          containerId={data.containerId}
          resendsAfterSignIn={signInResendPending}
        />
      ) : null,
    [
      authenticationRequired,
      loginScope,
      claudeSignInError,
      claudeSignInFailureAt,
      claudeSignInInline,
      data.containerId,
      platform,
      signInResendPending,
    ],
  );
  const usageLimitStop = projection?.usageLimitStop;
  // A new object on every state read; the card only changes when its content does.
  const usageLimitStopKey = usageLimitStop ? JSON.stringify(usageLimitStop) : undefined;
  const usageLimitCard = useMemo(() => {
    const stop = usageLimitStopKey
      ? parseUsageLimitStopView(JSON.parse(usageLimitStopKey))
      : undefined;
    // Once a turn runs, the stop is over; the next state read says so too.
    if (!stop || isRunning || isProviderTurnActive) return null;
    return (
      <UsageLimitResumeCard
        key={`usage-limit-${stop.requestId}`}
        stop={stop}
        onAction={(requestId, action) =>
          backendForScope(composeScope).setNativeAgentUsageLimitResume({
            environmentId: data.environmentId,
            agent: platform,
            logicalSessionKey: sessionKey,
            requestId,
            action,
          })
        }
      />
    );
  }, [
    composeScope,
    data.environmentId,
    isProviderTurnActive,
    isRunning,
    platform,
    sessionKey,
    usageLimitStopKey,
  ]);
  // The list's footer and header: a new element here renders every visible row
  // again (see `StableVirtuoso` in VirtualizedMessageList).
  const transcriptCards = useMemo(
    () => [
      ...transcriptInteractions.map((interaction) => (
        <NativeInteractionAnchor
          key={interaction.id}
          environmentId={data.environmentId}
          tabId={tabId}
          interactionId={interaction.id}
          active={isActive && !hiddenByLayout}
        >
          {interaction.kind === "question" ? (
            <NativeAgentQuestionCard
              interaction={interaction}
              onResolve={(resolution) => resolveInteraction(interaction.id, resolution)}
              onHold={(held) => holdInteraction(interaction.id, held)}
            />
          ) : (
            <NativeAgentInteractionCard
              interaction={interaction}
              planContent={
                interaction.presentation.planAvailable ? interaction.presentation.body : planContent
              }
              onResolve={(resolution) => resolveInteraction(interaction.id, resolution)}
              onHold={(held) => holdInteraction(interaction.id, held)}
            />
          )}
        </NativeInteractionAnchor>
      )),
      ...(machineSignInCard && machineSignInInline ? [machineSignInCard] : []),
      ...(claudeSignInCard !== null && claudeSignInInline ? [claudeSignInCard] : []),
      ...(usageLimitCard ? [usageLimitCard] : []),
    ],
    [
      usageLimitCard,
      machineSignInCard,
      machineSignInInline,
      claudeSignInCard,
      claudeSignInInline,
      data.environmentId,
      hiddenByLayout,
      holdInteraction,
      isActive,
      planContent,
      tabId,
      resolveInteraction,
      transcriptInteractions,
    ],
  );
  /*
   * A tab reopening a conversation that already exists has history on its
   * way: drawing the empty centered layout until it lands would move the
   * composer to the bottom a moment later. Such a tab starts in the bottom
   * layout with saved rows, or a skeleton until rows arrive (LZ-8a).
   *
   * Session state can identify such a conversation before the tab knows its
   * id. A conversation this tab has just started itself is not one: it has no
   * history, and loading it would drop the centered composer for a moment.
   */
  const historyExpected = Boolean(
    requestedResumeSessionId ||
    (projection?.sessionId && projection.sessionId !== freshTabSessionId),
  );
  // An empty answer read before an unread result arrived does not cover it:
  // the view waits until a read made for that result has answered.
  const transcriptSettled =
    transcriptAvailability === "current" ||
    (transcriptAvailability === "empty" && !unreadResultPending);
  const transcriptLoading =
    historyExpected &&
    (!hasCompletedRead || transcriptRefreshing || unreadResultPending) &&
    visibleMessages.length === 0 &&
    connectionState !== "error" &&
    !transcriptSettled;
  // The history a preview promised never arrived: say so and offer a retry
  // rather than presenting the empty preview as the whole conversation.
  const showHistoryRetry =
    transcriptHistoryStalled && !transcriptLoading && messages.length === 0 && historyExpected;
  const messageWindow = projection?.messageWindow;
  const showBytesNotice =
    messageWindow?.truncated === true && messageWindow.truncationReason === "bytes";
  const showLoadEarlier = messageWindow?.canLoadEarlier === true;
  // The source itself lost its start (a bridge that kept only the newest
  // messages of a transcript too large to save) and no page can bring it
  // back. Showing the remainder as if it were the whole conversation would
  // read as data loss.
  const showOmittedNotice =
    !transcriptLoading &&
    !showHistoryRetry &&
    messageWindow?.truncated === true &&
    !showLoadEarlier &&
    (!showBytesNotice || messageWindow.historyUnavailable === true);
  const scrollController = scrollProps.controller;
  const transcriptHeader = useMemo(
    () =>
      showBytesNotice || showLoadEarlier || showOmittedNotice || showHistoryRetry ? (
        <div className="relative mx-auto flex max-w-3xl flex-col items-center justify-center gap-2 px-2 py-3 text-xs text-muted-foreground">
          {showBytesNotice ? (
            <span>
              Earlier messages or tool activity were omitted to stay within the 16 MiB transcript
              limit.
            </span>
          ) : null}
          {showOmittedNotice ? (
            <span>
              Earlier messages in this conversation are not available here. The conversation itself
              is kept.
            </span>
          ) : null}
          {showHistoryRetry ? (
            <>
              <span>
                This conversation&apos;s messages did not load. The conversation itself is kept.
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={transcriptRefreshing}
                onClick={() => {
                  void refresh({ manual: true });
                }}
              >
                Try again
              </Button>
            </>
          ) : null}
          {showLoadEarlier ? (
            // Out of flow, so it adds no gap to the header's layout.
            <div
              ref={autoLoadEarlierSentinel}
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-px"
            />
          ) : null}
          {showLoadEarlier ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loadingEarlier}
              onClick={(event) => {
                loadEarlierPlace.hold(
                  event.currentTarget.closest<HTMLElement>("[data-virtuoso-scroller]"),
                  scrollController,
                );
                const request = { sessionKey };
                setEarlierRequest(request);
                void loadEarlierMessages()
                  .catch((error) =>
                    toast.error(
                      error instanceof Error ? error.message : "Failed to load earlier messages",
                    ),
                  )
                  .finally(() =>
                    setEarlierRequest((current) => (current === request ? null : current)),
                  );
              }}
            >
              {loadingEarlier ? "Loading…" : "Load earlier messages"}
            </Button>
          ) : null}
        </div>
      ) : null,
    [
      autoLoadEarlierSentinel,
      loadEarlierMessages,
      loadEarlierPlace,
      loadingEarlier,
      scrollController,
      sessionKey,
      refresh,
      showBytesNotice,
      showHistoryRetry,
      showLoadEarlier,
      showOmittedNotice,
      transcriptRefreshing,
    ],
  );
  const openResumeDialog = useCallback(() => setResumeDialogOpen(true), []);
  /*
   * A tab has a session behind it once it was asked to resume one, or once it
   * has connected and actually produced something a user can act on or see:
   * conversation, a pending interaction, or an authentication-required banner.
   * The created id lands in `data.sessionId` only after the fact, so the latch is
   * what covers a tab for the rest of its mount — but a tab that connected and
   * is still completely empty has nothing to protect, and its next connect must
   * stay an establishment wait. A resumed tab is different: its transcript may
   * simply not have loaded yet, so it is treated as established before any
   * message arrives.
   *
   * Actionable content counts even with no transcript because the establishment
   * overlay replaces the whole pane, including the pinned row that carries the
   * recovery controls. A tab that connected, revealed an authentication prompt
   * or a blocking interaction, and then re-entered `connecting` must not lose
   * the only control the user can act on while it waits.
   */
  const hasEstablishedSession =
    Boolean(requestedResumeSessionId) ||
    (hasConnectedSession &&
      (messages.length > 0 || authenticationRequired || allInteractions.length > 0));
  // Mirrors the shell's own live region for a refreshing transcript.
  const shellAnnouncesRefresh =
    displayAvailable &&
    connectionState !== "error" &&
    hasEstablishedSession &&
    transcriptRefreshing &&
    !transcriptSettled;
  // Edits queued prompts in place, holding each where it is; `editQueuedPrompt`
  // (the composer edit) is the fallback for slash commands and for nodes that
  // predate in-place edits. Called before the setup overlay's early return.
  const queuedPromptEditing = useNativeQueuedPromptEditing({
    queueIdentity: `${composeScope.nodeId}\u0000${sessionKey}`,
    messages: queuedMessages,
    editing: projection?.queue?.editing,
    begin: beginQueuedEdit,
    renew: renewQueuedEdit,
    finish: finishQueuedEdit,
    filePicker: canSearchFiles
      ? {
          search: fileSearch,
          context: (messageId) => {
            const queued = queuedMessages.find((message) => message.id === messageId);
            const modelId = (queued as { model?: unknown } | undefined)?.model;
            const model =
              typeof modelId === "string"
                ? resolvedComposer.models.find((candidate) => candidate.id === modelId)
                : selectedModel;
            return {
              containerId: data.containerId,
              worktreePath: envWorktreePath ?? coordinatorWorkspacePath,
              allowFiles: attachmentCapabilities.files,
              allowImages: attachmentCapabilities.images,
              modelSupportsImages: model?.supportsImageInput,
              modelLabel: model?.label,
            };
          },
        }
      : undefined,
  });
  useRenderedUnreadResult(
    sessionKey,
    !setupPending &&
      isActive &&
      !hiddenByLayout &&
      !transcriptError &&
      sessionStateAvailability === "current" &&
      (transcriptAvailability === "current" || transcriptAvailability === "empty") &&
      unreadRead?.sessionId === projection?.sessionId
      ? unreadRead
      : undefined,
  );
  /** The picker's resume handler; a tab opened to resume a chosen conversation runs it too. */
  const resumeChosenSession = (providerSessionId: string) => {
    setResumeDialogOpen(false);
    const sourceSessionId = projection?.sessionId ?? data.sessionId;
    // A tab still waiting on its resume choice has no composer of its
    // own; the resumed conversation keeps its settings.
    return resume(
      providerSessionId,
      composer
        ? {
            modelId: composer.selectedModelId,
            reasoningId: composer.selectedReasoningId,
            fastMode: composer.fastModeEnabled ?? undefined,
            mode: composer.selectedModeId,
            executionProfileId: effectiveComposeProfileId,
            includeLocalSettings: composer.includeLocalSettings,
            promptSuggestions: composer.promptSuggestionsEnabled,
          }
        : undefined,
    )
      .then((resumed) => {
        setAwaitingResumeChoice(false);
        const changed = resumed?.sessionId && resumed.sessionId !== sourceSessionId;
        if (
          changed &&
          heldSubmit &&
          nativeComposeDraft(composeDrafts.getState(), sessionKey).heldSubmit === heldSubmit
        ) {
          settleHeldSubmit(HELD_SUBMIT_CONVERSATION_CHANGED);
        }
        if (changed && agentHandoffId && sourceSessionId) {
          clearTabAgentHandoff(tabId, data.environmentId);
        }
        clearPersistedVirtuosoState(sessionKey);
        scrollToBottom();
      })
      .catch((error) => {
        setAwaitingResumeChoice(false);
        if (isConversationOpenElsewhereError(error)) {
          // One conversation, one tab: go to the tab that already has it.
          const panes = paneLayouts.getState();
          const holder = findTabHoldingConversation(
            panes.environments.get(data.environmentId)?.root,
            platform,
            providerSessionId,
            tabId,
            conversationHolderTabId(error),
          );
          if (holder) {
            panes.setActiveTab(holder.paneId, holder.tabId, data.environmentId);
            toast("That conversation is already open in another tab", {
              description: "Switched to it; this tab keeps its own conversation.",
            });
            return;
          }
        }
        toast.error(
          isConversationOpenElsewhereError(error)
            ? "That conversation is already open in another tab"
            : error instanceof Error
              ? error.message
              : `Failed to resume ${label}`,
        );
      });
  };
  const { resumeSaveFailed, retryResumeSave } = usePaletteResume({
    scope: composeScope,
    environmentId: data.environmentId,
    tabId,
    platform,
    initialResume,
    resumeChosenSession,
    setAwaitingResumeChoice,
  });

  // With the opening prompt on screen the transcript itself carries setup
  // progress, so the view the first response arrives in is already mounted.
  // A failed or held setup, or a tab with nothing to show yet, keeps the
  // dedicated setup surface and its recovery controls.
  if (setupPending && !setupInTranscript) {
    return (
      <SetupPendingOverlay
        environmentId={data.environmentId}
        setupPhase={envSetupPhase}
        subtext={`${label} will connect automatically once setup finishes`}
        pendingPrompt={startupPromptPreview ?? undefined}
      />
    );
  }
  // An optimistic first prompt is not yet a conversation. Keeping the empty
  // layout centered until the provider accepts it prevents a fast terminal
  // rejection (authentication in particular) from sending the dock to the
  // bottom and immediately animating it back again.
  // Once the opening preview has shown the transcript, keep it visible while
  // its submitted replacement waits for provider acceptance.
  const onlyOptimisticFirstPrompt =
    !startupPromptState.preview &&
    !startupPromptState.retired &&
    !optimisticPrompt?.shownBeforeDispatch &&
    messages.length === 1 &&
    messages[0]?.id === `optimistic-native:${sessionKey}`;
  /*
   * Where there is a pre-send check, a prompt drawn as sent is not also drawn
   * as unsent text. A launch is drawn by its preview until it is submitted; one
   * that cannot be submitted as things stand gives the composer its draft back.
   */
  const launchOwnsDraft =
    beforeSend !== undefined &&
    startupPromptPreview !== null &&
    !sendingHeld &&
    !authenticationRequired &&
    connectionState !== "error";
  const composerCentered =
    (visibleMessages.length === 0 || (!previewRows && onlyOptimisticFirstPrompt)) &&
    !transcriptLoading &&
    // The centered layout hides the transcript, and with it the retry.
    !showHistoryRetry &&
    !isProviderTurnActive &&
    transcriptInteractions.length === 0;
  const provisionalQueueRows = provisionalQueueItems.flatMap((item) =>
    item.sessionKey === sessionKey && !queuedMessages.some((queued) => queued.id === item.id)
      ? [{ id: item.id, text: item.text, note: "Adding to queue…" }]
      : [],
  );
  // Accepted steers the agent has not read. The backend owns the list, so it
  // is right after a tab switch or reload; one whose transcript row is already
  // here has been read, whatever the last state read said.
  const waitingSteerRows = (projection?.waitingSteers ?? [])
    .filter(
      (steer) => !projection?.messages.some((message) => message.id === `steer:${steer.requestId}`),
    )
    .map((steer) => ({
      id: steer.requestId,
      text: steer.text,
      ...(steer.unread
        ? { note: RETURNING_TO_QUEUE_NOTE }
        : {
            note: `Waiting for ${label}'s current step`,
            problem: waitingInterruptProblems.get(steer.requestId),
            onInterrupt: waitingInterruptAvailable
              ? () => interruptForWaitingMessage(steer.requestId)
              : undefined,
          }),
    }));
  const composerSendState = {
    sendingHeld,
    sendingHeldReason,
    authenticationRequired,
    sendLocked: sendLockedByState,
    deliveryPending,
    canQueue,
    isRunning,
    capabilities: projection?.capabilities,
    autoSteerEnabled,
    steerAvailable,
    interruptAvailable,
    isReadOnlyCoordinator,
    pendingHandoff: Boolean(handoff.pendingHistory),
  };

  /**
   * The rendered list is also what decides whether anything is pinned at all, so
   * a card added here cannot be left out of the count. `NativeChatShell` measures
   * this with `Children.count`, where a non-empty fragment always counts as one —
   * an unconditional wrapper would permanently reserve pinned clearance for a tab
   * that has nothing pinned.
   */
  const reviewPlan = planCards.reviewPlan;
  const pinnedCards: ReactNode[] = [
    resumeSessionReplacement && tabId.startsWith("multi-review-fix:") ? (
      <div
        key="replaced-multi-review-fix-session"
        role="status"
        className="rounded-lg border border-amber-400/30 bg-amber-400/5 px-3 py-2 text-xs text-amber-100"
      >
        {MULTI_REVIEW_REPLACED_ADDRESS_FINDINGS_SESSION_NOTICE}
      </div>
    ) : null,
    // A structured plan is implemented from its card, where its body is visible.
    showPlanReview && !planCards.actionsVisible ? (
      <CodexPlanModeCard
        key="plan-review"
        className="mx-0 my-0"
        isSubmitting={planTransitionPending}
        onApproveAndBuild={() => switchPlanToBuild(APPROVE_PLAN_PROMPT)}
        onReviewPlan={
          reviewPlan
            ? () => {
                const index = messages.findIndex((message) => message.id === reviewPlan.messageId);
                scrollToIndex(
                  index,
                  {
                    rowKey: reviewPlan.messageId,
                    partId: reviewPlan.partId,
                  },
                  "message-link",
                );
              }
            : undefined
        }
        onSwitchToBuild={() => switchPlanToBuild()}
        onDismiss={() => setDismissedPlanReviewId(latestAssistantMessage?.id ?? null)}
      />
    ) : null,
    // A sign-in the transcript does not explain (the composer locked before any
    // turn ran) stays above the composer; see `claudeSignInCard`.
    claudeSignInCard !== null && !claudeSignInInline ? claudeSignInCard : null,
    machineSignInCard && !machineSignInInline ? machineSignInCard : null,
    authenticationRequired && !sharedLogin && platform !== "claude" ? (
      <div
        key="authentication-required"
        role="status"
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-amber-400/30 bg-amber-400/5 px-3 py-2 text-xs text-amber-100"
      >
        <div className="min-w-0 space-y-1">
          <p>{authenticationReadiness.message}</p>
          {loginScope === "isolated" && <p>Signing in here only affects this container.</p>}
          {currentSignInStatus?.state === "ready" && !inlineSignInAvailable ? (
            <>
              {currentSignInStatus.hint ? (
                <p className="text-amber-100/70">{currentSignInStatus.hint}</p>
              ) : null}
              {terminalSignInCommand && data.containerId && loginScope !== "isolated" ? (
                <p className="text-amber-100/70">
                  A sign-in made in this container lasts until it restarts. Sign in on this computer
                  to keep it.
                </p>
              ) : null}
            </>
          ) : null}
        </div>
        {currentSignInStatus?.state !== "ready" ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={currentSignInStatus?.state !== "failed"}
            onClick={() => setAuthReadAttempt((attempt) => attempt + 1)}
          >
            {currentSignInStatus?.state === "failed"
              ? "Retry sign-in options"
              : "Checking sign-in options…"}
          </Button>
        ) : inlineSignInAvailable ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={signInPending}
              onClick={startSignIn}
            >
              {signInPending ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <LogIn className="mr-1.5 h-3.5 w-3.5" />
              )}
              Sign in to {label}
            </Button>
            {signInDetails ? (
              <Button type="button" size="sm" variant="ghost" onClick={cancelSignIn}>
                Cancel sign-in
              </Button>
            ) : null}
          </div>
        ) : terminalSignInCommand && createTerminalTab ? (
          <Button type="button" size="sm" variant="outline" onClick={openTerminalSignIn}>
            <LogIn className="mr-1.5 h-3.5 w-3.5" />
            Sign in from a terminal
          </Button>
        ) : agentSettingsCanSignIn(platform) ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => requestGlobalSettings(platform)}
          >
            <LogIn className="mr-1.5 h-3.5 w-3.5" />
            Open {label} settings
          </Button>
        ) : null}
        {signInDetails?.url || signInDetails?.code ? (
          <SignInDetails url={signInDetails.url} code={signInDetails.code} className="basis-full" />
        ) : null}
      </div>
    ) : null,
    showReadProgress && !readError ? (
      <div
        key="retry-read"
        // The shell already announces an unsettled transcript's refresh in its
        // own live region; a second one would read the same words twice.
        role={shellAnnouncesRefresh ? undefined : "status"}
        className="flex items-center gap-2 text-xs text-muted-foreground"
      >
        <Loader2 className="size-3.5 animate-spin" />
        Refreshing {label} session…
      </div>
    ) : null,
    // The backend persists the request id before it reaches the provider — for
    // an ordinary prompt and for a steer alike — so a projection refresh can
    // briefly expose this record while the submission that created it is still
    // waiting for its acknowledgement. It is only a recovery choice once that
    // submission has settled without an answer; before then the warning is both
    // premature and unactionable. Resolving the record is the exception: retry
    // and discard raise the dispatch flag themselves, and the card has to stay
    // on screen to show that the choice the user just made is running.
    actionableDispatch && (isResolvingDispatch || (!isDispatching && !isSubmitting)) ? (
      <div
        key="recoverable-dispatch"
        role="alert"
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-amber-400/30 bg-amber-400/5 px-3 py-2 text-xs text-amber-100"
      >
        <span>
          {actionableDispatch.kind === "steer"
            ? `${label} could not confirm delivery of the steering instruction. Retry checks whether it arrived: if its turn is still running it is resent under the same request id, and if it never arrived it is sent as a new turn or queued.`
            : `${label} could not confirm delivery of your last message. Retry may resend it.`}{" "}
          Send is paused. Choose Discard to resume with your draft.
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={isResolvingDispatch}
            onClick={() => {
              if (isResolvingDispatch) return;
              setDispatchFeedback(null);
              setResolvingDispatch("retry");
              const clicked = actionableDispatch;
              void retryRecoverableDispatch(clicked.requestId)
                .then((result) => {
                  if (result.status === "changed") return;
                  if (result.status === "failed") {
                    // The retry may have run. Only a backend answer, not a
                    // lost response, is worth showing once the request is gone.
                    if (!result.released) {
                      setDispatchFeedback({
                        requestId: clicked.requestId,
                        error: recoveryFailureMessage("retry", result.error),
                      });
                    } else if (!isTransportFailure(result.error)) {
                      showComposerError(recoveryFailureMessage("retry", result.error));
                    }
                    return;
                  }
                  const outcome = result.value;
                  if (outcome.outcome === "accepted") {
                    if (clicked.kind !== "steer") {
                      clearConfirmedDraft(clicked.requestId);
                    } else {
                      const notice = recoveredSteerNotice(outcome, label);
                      if (notice) toast.info(notice.message);
                    }
                    setSendError(null);
                    removeOptimisticRequest(clicked.requestId);
                  } else if (outcome.outcome === "rejected") {
                    if (outcome.requestIdRetired) {
                      // The backend resolved the card. Keep the text, but under
                      // a new id, so sending it again can actually run it.
                      releaseRetiredRequestId(clicked.requestId, outcome.error);
                      removeOptimisticRequest(clicked.requestId);
                      setSendError(outcome.error);
                    } else if (outcome.stale) {
                      // Another client resolved or replaced this request first.
                      // Say so only while it still shows; never on the draft.
                      if (!result.released) {
                        setDispatchFeedback({ requestId: clicked.requestId, error: outcome.error });
                      }
                    } else {
                      // A definitive answer to this retry: it stays visible
                      // even once the request no longer blocks the session.
                      showComposerError(outcome.error);
                    }
                  } else {
                    // A missed steer retried as a new turn is parked under the
                    // new turn's id; the explanation belongs to that request.
                    setDispatchFeedback({
                      requestId: outcome.requestId || clicked.requestId,
                      error: outcome.error ?? "Delivery is still unconfirmed.",
                    });
                  }
                })
                .catch((error: unknown) => {
                  showComposerError(recoveryFailureMessage("retry", error));
                })
                .finally(() => setResolvingDispatch(null));
            }}
          >
            {showDispatchProgress && resolvingDispatch === "retry"
              ? "Retrying…"
              : actionableDispatch.kind === "steer"
                ? "Retry steer"
                : "Retry send"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={isResolvingDispatch}
            onClick={() => {
              if (isResolvingDispatch) return;
              setDispatchFeedback(null);
              setResolvingDispatch("discard");
              const clicked = actionableDispatch;
              void discardRecoverableDispatch(clicked.requestId)
                .then((result) => {
                  if (result.status === "changed") return;
                  if (result.status === "answered" || result.released) {
                    // Discarded, even if the reply was lost: a fresh read no
                    // longer holds the request. Its provisional row goes, so a
                    // later prompt's echo cannot be matched to it. A provider
                    // echo of the prompt itself stays in the transcript.
                    setSendError(null);
                    removeOptimisticRequest(clicked.requestId);
                    return;
                  }
                  setDispatchFeedback({
                    requestId: clicked.requestId,
                    error: recoveryFailureMessage("discard", result.error),
                  });
                })
                .catch((error: unknown) => {
                  showComposerError(recoveryFailureMessage("discard", error));
                })
                .finally(() => setResolvingDispatch(null));
            }}
          >
            {showDispatchProgress && resolvingDispatch === "discard" ? "Discarding…" : "Discard"}
          </Button>
        </div>
      </div>
    ) : showReconcilingDispatch ? (
      <div
        key="recoverable-dispatch-reconciling"
        role="status"
        className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      >
        <Loader2 className="size-3.5 animate-spin" />
        <span>Confirming delivery with {label}…</span>
      </div>
    ) : heldSubmit ? (
      <div
        key="held-submit"
        role="status"
        className="flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      >
        <Loader2 className="size-3.5 animate-spin" />
        <span>
          {heldSubmit.behindSend
            ? `Your next message sends as soon as ${label} has the one before it.`
            : `Connecting to ${label}… your message sends as soon as the session is ready.`}
        </span>
      </div>
    ) : null,
    submissionError ? (
      <div
        key="send-error"
        className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-failure"
      >
        <span>{submissionError}</span>
        {offerLiteralForDraft ? (
          <Button type="button" size="sm" variant="outline" onClick={sendDraftAsText}>
            Send as text
          </Button>
        ) : null}
      </div>
    ) : null,
  ].filter(Boolean);

  const resumeDialog =
    adapter.capabilities.resume && hasEnvironmentRecord ? (
      <NativeResumeSessionDialog
        open={resumeDialogOpen}
        onOpenChange={(open) => {
          setResumeDialogOpen(open);
          // Dismissed without a choice: this tab starts its own session.
          if (!open) setAwaitingResumeChoice(false);
        }}
        agentLabel={label}
        currentSessionId={projection?.sessionId}
        fetchSessions={fetchResumableSessions}
        {...(canArchiveResumable ? { onArchive: setResumableArchived } : {})}
        onResume={resumeChosenSession}
      />
    ) : null;
  // The same gate the composer applies to a typed `/steer`.
  const steerQueuedPrompt =
    isRunning && !recoverableDispatch && projection?.capabilities?.actions?.steer
      ? async (message: { id: string }, interrupt = false) => {
          let outcome;
          try {
            outcome = await steerQueued(message.id, { interrupt });
          } catch (error) {
            throw new PromptQueueActionError(
              `Could not steer the running turn: ${
                error instanceof Error ? error.message : String(error)
              }`,
              { cause: error },
            );
          }
          if (!outcome) {
            throw new PromptQueueActionError(
              "This prompt already left the queue, so it was not used to steer.",
            );
          }
          if (outcome.outcome === "applied") {
            rememberSteerRefusal(message.id, undefined);
            toast.success(
              deliveredSteerMessage(outcome, label, `Sent to the active ${label} turn`),
            );
            return;
          }
          // Delivery is unconfirmed: the recovery card under the
          // transcript owns the prompt now, so show it.
          if (outcome.outcome === "unknown") {
            setQueueDialogOpen(false);
            return;
          }
          rememberSteerRefusal(message.id, steerRefusalNote(outcome, label));
          throw new PromptQueueActionError(
            outcome.outcome === "rejected"
              ? `${nativeAgentSteerRejectionMessage(outcome)} The prompt was returned to the queue.`
              : outcome.outcome === "mismatch"
                ? "The turn moved on before the steering text was delivered. The prompt was returned to the queue."
                : `${label} finished the turn before the prompt arrived, so the prompt is still queued.`,
          );
        }
      : undefined;
  const interruptWithQueuedPrompt =
    steerQueuedPrompt && interruptAvailable
      ? (message: { id: string }) => steerQueuedPrompt(message, true)
      : undefined;
  // The strips above the composer report a failed queue action as a toast.
  const runInlineQueueAction = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      toast.error(describePromptQueueActionError(error));
    }
  };
  const editQueuedPrompt = async (message: { id: string; text: string }) => {
    // Removing an annotation request cancels it, so the
    // composer edit below must never run for one.
    if (webAnnotationQueueOrigin(message)) throw webAnnotationQueueItemFrozenError();
    // Editing loads the prompt into the composer, so anything
    // already there would be destroyed. Refusing with a reason
    // beats the silent overwrite.
    const draftNow = nativeComposeDraft(composeDrafts.getState(), sessionKey);
    const current = nativeComposerContent(draftNow);
    // A pending upload will land in this draft, so it is occupied even while
    // it still looks empty.
    if (
      queueEditPendingRef.current ||
      submitInFlightRef.current ||
      draftNow.uploadId ||
      current.mentions.length > 0 ||
      current.text.length > 0 ||
      current.attachments.length > 0 ||
      current.annotations.length > 0
    ) {
      throw composerOccupiedError();
    }
    queueEditPendingRef.current = true;
    setQueueEditPending(true);
    try {
      const queued = message as Record<string, unknown> & {
        id: string;
        text: string;
      };
      await transferPrompt<NativeComposeDraft["attachments"][number]>(
        composeScope,
        platform,
        data.environmentId,
        sessionKey,
        message.id,
        false,
        (value) => {
          const latest = nativeComposeDraft(composeDrafts.getState(), sessionKey);
          if (
            latest.uploadId ||
            latest.text ||
            latest.mentions.length ||
            latest.attachments.length ||
            latest.annotations.length ||
            latest.followUp ||
            latest.requestId ||
            latest.submissionPending
          )
            return false;
          // A node that predates restoring quotes leaves them in the text.
          const restored = promptDraftWithAnnotations(value.text);
          editComposerDraft(sessionKey, {
            text: restored.text,
            mentions: [],
            attachments: value.attachments,
            annotations: [
              ...(Array.isArray(value.annotations)
                ? value.annotations.filter(isTranscriptAnnotation)
                : []),
              ...restored.annotations,
            ],
          });
          nativeComposePersistence(composeDrafts)
            .getState()
            .setDraftMetadata?.(sessionKey, value.metadata);
          inputRef.current?.focusAtEnd(restored.text);
          return true;
        },
        async () => {
          // Keep the queued item recoverable if restoring its settings fails.
          const controls = queuedPromptControlRestore(queued, composer, effectiveComposeProfileId);
          if (Object.keys(controls).length > 0) {
            try {
              await updateControls(controls);
            } catch (error) {
              // Match Claude's specific config-route refusal as serialized by the
              // backend. Phase alone cannot distinguish a lock from invalid controls
              // or transport failures, and may lag behind the provider's state.
              if (
                platform === "claude" &&
                error instanceof Error &&
                error.message ===
                  "Claude session config update failed (HTTP 409): Session is running"
              ) {
                throw queuedSettingsLockedError(label, { cause: error });
              }
              throw error;
            }
          }
        },
        async () => {
          await refresh();
        },
      );
    } finally {
      queueEditPendingRef.current = false;
      setQueueEditPending(false);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };
  const canSteerQueuedPrompt = (message: { id: string }) =>
    queuedPromptEditing.editState(message.id) === undefined && queuedPromptSteerable(message);
  // Why a row offers no Steer while the turn runs. Annotation requests and
  // question answers have their own cards, so they get no note here.
  const queuedRowSteerNote = (message: { id: string }) => {
    const queued = message as Record<string, unknown>;
    if (
      webAnnotationQueueOrigin(message) !== null ||
      nativeAsyncQuestionItemId(message.id) ||
      (typeof queued.requestId === "string" && nativeAsyncQuestionItemId(queued.requestId))
    ) {
      return undefined;
    }
    return queuedSteerNote({
      running: isRunning,
      providerSteers: projection?.capabilities?.actions?.steer === true,
      parked: Boolean(recoverableDispatch),
      steerable: canSteerQueuedPrompt(message),
      attachmentCount: Array.isArray(queued.attachments) ? queued.attachments.length : 0,
      attachmentsReferencedByPath: attachmentsSteerByPath(
        typeof queued.text === "string" ? queued.text : "",
        queued.attachments,
      ),
      command: queued.command !== undefined,
      automatedBuild: queued.preventPlanMode === true,
      refusal: steerRefusals.get(message.id),
      label,
    });
  };
  // A provider's suggestion is its own text, but one that merely echoed a goal
  // turn must not be offered back as something to send.
  const suggestedPrompt =
    projection?.suggestedPrompt && !isGoalCarrierContent(projection.suggestedPrompt)
      ? projection.suggestedPrompt
      : undefined;
  const chatShell = (
    <NativeChatShell
      agentExpansionScope={data.environmentId}
      agentLabel={label}
      platform={platform}
      isActive={isActive}
      ownsGlobalShortcuts={ownsGlobalShortcuts}
      // Without this, images the agent wrote inside the container render as
      // bare paths instead of pictures.
      containerId={data.containerId}
      connectionState={connectionState}
      readDelayed={readDelayed}
      pushRecovering={pushRecovering}
      sessionEstablished={hasEstablishedSession}
      transcriptRefreshing={transcriptRefreshing}
      transcriptSettled={transcriptSettled}
      transcriptLoading={transcriptLoading}
      displayAvailable={displayAvailable}
      errorMessage={errorMessage}
      onRetry={() => {
        // Once the session is established, a failed or overloaded read is
        // retried as a read: manual, so it waits for capacity, bypasses the
        // backoff and has a deadline, and it never repeats the adoption or
        // creation that already succeeded. Only a failed establishment or a
        // session confirmed missing reconnects.
        if (
          nativeRetryAction(readDelayed) === "refresh" ||
          (readError && !runtimeError && sessionEstablished())
        ) {
          // One part can fail while the other is still loading. A visible
          // Retry always starts a new read, even in that window.
          const request = refresh({ manual: true });
          setRetryingRead(request);
          void request.finally(() =>
            setRetryingRead((active) => (active === request ? null : active)),
          );
        } else {
          void connect();
        }
      }}
      coordinatorActionHistory={coordinatorActionHistory}
      coordinatorInteractions={allInteractions}
      coordinatorNavigate={
        coordinatorProjectId && !previewRows ? requestActionNavigation : undefined
      }
      coordinatorMarkedActions={coordinatorActionMarking.marked}
      onMarkCoordinatorAction={coordinatorActionMarking.onMark}
      messages={visibleMessages}
      previewingTranscript={Boolean(previewRows)}
      agentActivityAnnouncement={agentActivityAnnouncement}
      resolveModelLabel={resolveModelLabel}
      loadToolDetails={loadToolDetails}
      stopBackgroundTask={
        adapter.capabilities.backgroundTasks && sessionStateAuthoritative
          ? stopBackgroundTaskFromCard
          : undefined
      }
      asyncQuestionResponses={projection?.asyncQuestionResponses}
      // Without a current state read, a missing response is unknown, not a
      // removal: the card must not reopen an answered question.
      asyncQuestionResponsesCurrent={sessionStateAuthoritative}
      dismissAsyncQuestion={
        platform === "codex" && projectedSessionId ? dismissQuestion : undefined
      }
      respondToAsyncQuestion={platform === "codex" ? respondToAsyncQuestion : undefined}
      // The opening prompt is on screen before its turn exists; the indicator
      // says the response is on its way rather than leaving the prompt inert.
      // So is a prompt (or a failed turn's Retry) whose pre-send check has not answered.
      isLoading={isTurnActive || startupPromptPreview !== null || promptInTranscript === sessionKey}
      statusLabel={phaseStatusLabel}
      elapsedSeconds={null}
      elapsedStartedAt={elapsedStartedAt}
      finalElapsedSeconds={finalElapsedSeconds}
      centerCompose={composerCentered}
      emptyStateMessage={
        sendingHeld
          ? "No saved messages to show."
          : showHistoryRetry
            ? "No messages to show."
            : `Ask ${label} to work on this repository.`
      }
      transcriptHeader={transcriptHeader}
      isAtBottom={isAtBottom}
      scrollToBottom={scrollToBottom}
      scrollProps={scrollProps}
      virtuosoRef={virtuosoRef}
      conversationHighlight={conversationHighlight}
      blockingCards={[
        // In a pane with a notice layer the prompts float with its other notices.
        ...(agentPrompts.length > 0 && !floatingNotices
          ? [<HumanPromptBanner key="human-prompts" prompts={agentPrompts} />]
          : []),
        ...credentialRequests.map((request) => (
          <CredentialRequestCard
            key={`credential-${request.id}`}
            request={request}
            connections={credentials.snapshot?.connections ?? []}
            vault={credentials.snapshot!.vault}
            onAnswered={credentials.refresh}
          />
        )),
        ...pinnedInteractions.map((interaction) => (
          <NativeInteractionAnchor
            key={interaction.id}
            environmentId={data.environmentId}
            tabId={tabId}
            interactionId={interaction.id}
            active={isActive && !hiddenByLayout}
          >
            <NativeAgentInteractionCard
              interaction={interaction}
              onResolve={(resolution) => resolveInteraction(interaction.id, resolution)}
              onHold={(held) => holdInteraction(interaction.id, held)}
              onApproveAndRemember={(choice) =>
                approveInteractionAndRemember(interaction.id, choice)
              }
            />
          </NativeInteractionAnchor>
        )),
      ]}
      transcriptCards={transcriptCards}
      pinnedAccessory={pinnedCards.length > 0 ? <>{pinnedCards}</> : null}
      statusAccessory={
        sessionGoal || (isReviewTab && reviewTestCoverage) ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {sessionGoal ? (
              <GoalPill goal={sessionGoal} onOpen={() => setGoalPanelOpen(true)} />
            ) : null}
            {isReviewTab && reviewTestCoverage ? (
              <span className="text-xs text-muted-foreground">
                Test coverage: {REVIEW_TEST_COVERAGE_LABELS[reviewTestCoverage]}
              </span>
            ) : null}
          </div>
        ) : null
      }
      topAccessory={
        suggestedPrompt ? (
          <div className="flex items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              title={suggestedPrompt}
              onClick={() => {
                // Appended, never replaced: the draft is the composer's backing
                // store, so overwriting it destroys a half-written message.
                const shown = nativeComposerContent(
                  nativeComposeDraft(composeDrafts.getState(), sessionKey),
                ).text;
                editComposerDraft(sessionKey, {
                  text: shown.trim()
                    ? `${shown.replace(/\s+$/, "")}\n\n${suggestedPrompt}`
                    : suggestedPrompt,
                });
                // Accepting a suggestion consumes it. Providers that cannot be
                // told simply drop it on the next refresh.
                dismissSuggestion();
              }}
            >
              Suggested: {suggestedPrompt}
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={suggestionDismissPending}
              aria-label="Dismiss suggested prompt"
              onClick={dismissSuggestion}
            >
              <X className="size-4" />
            </Button>
          </div>
        ) : null
      }
      annotations={draft.annotations}
      annotationInteractionEnabled={!queueEditPending && !isSubmitting && !isDispatching}
      onAddAnnotation={addTranscriptAnnotation}
      onUpdateAnnotationComment={updateTranscriptAnnotationComment}
      onAnnotationCommentDone={focusComposerAfterAnnotationComment}
      messageActions={
        (forkEnabled || rewindEnabled) && hasEnvironmentRecord ? renderMessageActions : undefined
      }
      onResumeClick={
        adapter.capabilities.resume && hasEnvironmentRecord ? openResumeDialog : undefined
      }
      resumeDialog={
        <>
          {resumeDialog}
          {messageRewind.dialog}
          {goalsAvailable ? (
            <GoalPanel
              open={goalPanelOpen}
              onOpenChange={setGoalPanelOpen}
              goal={sessionGoal}
              platform={platform}
              agentLabel={label}
              approvalWarning={goalApprovalWarning({
                composer,
                policy: projection?.policy,
                agentLabel: label,
              })}
              approvalControl={
                composer?.approvalModes?.length ? (
                  <ComposerIconPicker
                    label="Approvals"
                    testId="goal-approval-mode-picker"
                    disabled={settingsLocked}
                    options={composer.approvalModes.map(approvalModeIconOption)}
                    value={pickerComposer?.selectedApprovalModeId}
                    onValueChange={(approvalMode) => {
                      void updateControlsSafely({ approvalMode });
                    }}
                  />
                ) : null
              }
              onCommand={runGoalCommandFromPanel}
              loadDetail={loadGoalDetail}
            />
          ) : null}
        </>
      }
      composer={
        <AgentNativeComposer
          testId="shared-native-compose-bar"
          activeDraftKey={
            // Not shortcut ownership: a visible split pane the person tabbed
            // into holds too. The hook still requires the input's own focus.
            isActive && !hiddenByLayout
              ? composeDraftKey(platform, data.environmentId, sessionKey)
              : undefined
          }
          sessionKey={sessionKey}
          tabId={tabId}
          platform={platform}
          label={label}
          sessionId={projection?.sessionId}
          layout={composerCentered ? "centered" : "bottom"}
          inputRef={inputRef}
          inputContainerRef={inputContainerRef}
          launchOwnsDraft={launchOwnsDraft}
          queueEditPending={queueEditPending}
          queueEditPendingRef={queueEditPendingRef}
          setupInTranscript={setupInTranscript}
          ownSubmissionPending={isSubmitting || preparingSend}
          commands={commandClassifier.commands}
          catalogue={projection?.slashCommandCatalogue}
          previewClassification={commandClassifier.previewClassification}
          refreshCommands={refreshCommands}
          onSendAsText={sendDraftAsText}
          fileSearch={fileSearch}
          mentionProjectId={envProjectId ?? coordinatorProjectId}
          mentionHomeDirectory={mentionHomeDirectory}
          mentionRemoteEnvironments={Boolean(coordinatorProjectId)}
          mentionExcludeEnvironmentId={data.environmentId}
          fileMenuOpen={fileMenuOpen}
          onFileMenuOpenChange={setFileMenuOpen}
          canSearchFiles={canSearchFiles}
          onAttachFile={handleWorkspaceFileAttach}
          onUploadFile={isBugReport ? undefined : handleUploadFile}
          placeholder={sendingHeldReason ?? composerPlaceholder ?? `Message ${label}`}
          preservePlaceholder={isBugReport}
          isLoading={isTurnActive}
          onSend={sendFromComposer}
          offersNext={!isBugReport}
          cycleMode={cycleMode}
          onOpenMigratedAnnotation={openMigratedAnnotation}
          send={composerSendState}
          primaryControlsLead={
            composer && richTranscriptScope ? (
              <RichTranscriptScopeContext.Provider value={richTranscriptScope}>
                <SessionInteractionTools
                  environmentId={data.environmentId}
                  logicalSessionKey={sessionKey}
                />
              </RichTranscriptScopeContext.Provider>
            ) : null
          }
          primaryControls={
            composer ? (
              <>
                <AgentModelPicker
                  openRequest={failureRecovery.modelPickerOpenRequest}
                  models={resolvedComposer.models}
                  favorites={favorites}
                  enabledPlatforms={[platform]}
                  selectedPlatform={platform}
                  platformSelectionLocked
                  onToggleFavorite={toggleFavorite}
                  onReorderFavorites={reorderFavorites}
                  selectedModelId={selectedModel?.id}
                  selectedModelLabel={selectedModel?.label ?? "No models available"}
                  onRefreshModels={() => {
                    void refreshModels().catch((error) =>
                      toast.error(
                        error instanceof Error ? error.message : "Failed to refresh models",
                      ),
                    );
                  }}
                  onModelChange={(modelId) => {
                    const nextModel = resolvedComposer.models.find((model) => model.id === modelId);
                    const supportedReasoning = nextModel?.reasoning ?? [];
                    const nextReasoningId =
                      resolveReasoningId(
                        supportedReasoning,
                        selectedReasoningId,
                        nextModel?.defaultReasoningId,
                      ) ?? nextModel?.defaultReasoningId;
                    void updateControlsSafely({
                      modelId,
                      ...(nextReasoningId ? { reasoningId: nextReasoningId } : {}),
                    }).then((updated) => {
                      if (!updated) return;
                      if (
                        nextModel?.supportsImageInput === false &&
                        nativeComposerContent(
                          nativeComposeDraft(composeDrafts.getState(), sessionKey),
                        ).attachments.some((attachment) => attachment.type === "image")
                      ) {
                        toast.error(`${nextModel.label} does not support image input`);
                      }
                    });
                  }}
                  reasoningOptions={selectedModel?.reasoning ?? []}
                  selectedReasoningId={selectedReasoningId}
                  selectedReasoningLabel={selectedReasoningLabel}
                  onReasoningChange={
                    (selectedModel?.reasoning?.length ?? 0) > 0
                      ? (reasoningId) => {
                          void updateControlsSafely({ reasoningId }, selectedModel?.id);
                        }
                      : undefined
                  }
                  fastModeEnabled={pickerComposer?.fastModeEnabled ?? composer.fastModeEnabled}
                  fastModeAvailable={composer.fastModeAvailable}
                  speedCapable={adapter.capabilities.composer.speed}
                  onFastModeChange={
                    composer.fastModeAvailable
                      ? (fastMode) => {
                          void updateControlsSafely({ fastMode });
                        }
                      : undefined
                  }
                  disabled={settingsLocked}
                />
                {withoutSuppressedComposerControls(
                  platform,
                  (projection?.composerControls ?? []).filter((control) =>
                    control.id.startsWith("parameter:"),
                  ),
                ).map((control) => {
                  const parameterId = control.id.slice("parameter:".length);
                  if (control.kind === "toggle") {
                    return (
                      <Button
                        key={control.id}
                        type="button"
                        variant={control.value ? "secondary" : "ghost"}
                        size="sm"
                        className="h-7 px-2 text-xs font-normal"
                        disabled={settingsLocked || control.disabled}
                        aria-pressed={control.value}
                        onClick={() => {
                          void updateControlsSafely({
                            parameterValues: { [parameterId]: !control.value },
                          });
                        }}
                      >
                        {control.label}: {control.value ? "On" : "Off"}
                      </Button>
                    );
                  }
                  const selected = control.options.find((option) => option.id === control.value);
                  return (
                    <DropdownMenu key={control.id}>
                      <DropdownMenuTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 gap-1 bg-elevated px-2 text-xs font-normal"
                          disabled={settingsLocked || control.disabled}
                          title={control.label}
                        >
                          {control.label}: {selected?.label ?? control.value ?? "Default"}
                          <ChevronDown className="size-3" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start">
                        <DropdownMenuRadioGroup
                          value={control.value ?? ""}
                          onValueChange={(value) => {
                            void updateControlsSafely({
                              parameterValues: { [parameterId]: value },
                            });
                          }}
                        >
                          {control.options.map((option) => (
                            <DropdownMenuRadioItem
                              key={option.id}
                              value={option.id}
                              disabled={option.disabled}
                            >
                              {option.label}
                            </DropdownMenuRadioItem>
                          ))}
                        </DropdownMenuRadioGroup>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  );
                })}
                <SelectionPricingBadge pricing={composer.selectionPricing} />
                {!isReadOnlyCoordinator && !isPipelineReview && composer.modes.length > 0 ? (
                  <ComposerIconPicker
                    label="Mode"
                    shortcut="Shift+Tab"
                    testId="native-mode-picker"
                    disabled={settingsLocked}
                    options={composer.modes.map((mode) =>
                      conversationModeIconOption(mode.id, mode.label),
                    )}
                    value={pickerComposer?.selectedModeId ?? "build"}
                    onValueChange={(mode) => {
                      void updateControlsSafely({ mode: mode as "build" | "plan" });
                    }}
                  />
                ) : !isReadOnlyCoordinator &&
                  !isPipelineReview &&
                  composeExecutionProfiles.length > 0 ? (
                  <ComposerIconPicker
                    label="Mode"
                    shortcut="Shift+Tab"
                    testId="native-execution-profile-picker"
                    disabled={settingsLocked}
                    options={composeExecutionProfiles.map((profile) =>
                      conversationModeIconOption(
                        profile.id,
                        nativeComposeProfileLabel(profile.id, profile.label),
                        "description" in profile ? profile.description : undefined,
                      ),
                    )}
                    value={selectedComposeProfileId}
                    onValueChange={(executionProfileId) => {
                      void updateControlsSafely({ executionProfileId });
                    }}
                  />
                ) : null}
                {!isReadOnlyCoordinator && composer.approvalModes?.length ? (
                  <ComposerIconPicker
                    label="Approvals"
                    testId="native-approval-mode-picker"
                    disabled={settingsLocked}
                    options={composer.approvalModes.map(approvalModeIconOption)}
                    value={pickerComposer?.selectedApprovalModeId}
                    onValueChange={(approvalMode) => {
                      void updateControlsSafely({ approvalMode });
                    }}
                  />
                ) : null}
                {goalsAvailable && !sessionGoal ? (
                  <button
                    type="button"
                    data-testid="goal-open-button"
                    aria-label="Set a goal"
                    title="Set a goal"
                    onClick={() => setGoalPanelOpen(true)}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-elevated text-muted-foreground transition-colors hover:bg-elevated-hover hover:text-foreground"
                  >
                    <Goal className="h-4 w-4" />
                  </button>
                ) : null}
              </>
            ) : null
          }
          onStop={stopSafely}
          isStopping={isStopping}
          showAddressAll={Boolean(
            isReviewTab && !isPipelineReview && projection && !isTurnActive && messages.length > 0,
          )}
          onAddressAll={() => switchPlanToBuild(undefined, true)}
          queue={
            projection?.queue ||
            queuedPromptEditing.editor ||
            provisionalQueueRows.length > 0 ||
            waitingSteerRows.length > 0
              ? {
                  // A blocked goal turn has no row of its own, but its error and
                  // Retry must still show.
                  length:
                    queuedMessages.length + provisionalQueueRows.length ||
                    (projection?.queue?.blocked ? 1 : 0),
                  error: projection?.queue?.blocked
                    ? { message: projection.queue.blocked.error }
                    : null,
                  onOpen: () => setQueueDialogOpen(true),
                  editor: queuedPromptEditing.editor,
                  waiting: waitingSteerRows,
                  items: [
                    ...queuedMessages.map((message) => {
                      // Annotation requests are frozen briefs, and removing one
                      // cancels it, so both stay behind the dialog.
                      const inline = !webAnnotationQueueOrigin(message);
                      const editState = queuedPromptEditing.editState(message.id);
                      const note = editState
                        ? queuedPromptEditNote(editState)
                        : queuedRowSteerNote(message);
                      const attachments = queuedPromptAttachments(message);
                      return {
                        id: message.id,
                        text: message.text,
                        ...(attachments.length > 0 ? { attachments } : {}),
                        ...(inline ? {} : { webAnnotation: true }),
                        ...(note ? { note } : {}),
                        ...(editState ? { editState } : {}),
                        onSteer:
                          steerQueuedPrompt && canSteerQueuedPrompt(message)
                            ? () => runInlineQueueAction(() => steerQueuedPrompt(message))
                            : undefined,
                        onInterrupt:
                          interruptWithQueuedPrompt && canSteerQueuedPrompt(message)
                            ? () => runInlineQueueAction(() => interruptWithQueuedPrompt(message))
                            : undefined,
                        onEdit:
                          inline && editState !== "local"
                            ? () =>
                                runInlineQueueAction(() =>
                                  queuedPromptEditing.edit(message, editQueuedPrompt),
                                )
                            : undefined,
                        onRelease:
                          editState === "review"
                            ? () =>
                                runInlineQueueAction(() => queuedPromptEditing.release(message.id))
                            : undefined,
                        onRemove: inline
                          ? () => runInlineQueueAction(() => removeQueued(message.id))
                          : undefined,
                      };
                    }),
                    ...provisionalQueueRows,
                  ],
                }
              : undefined
          }
          footer={
            <>
              {composerHint ? (
                <div data-composer-hint className="mt-1.5 px-1 text-xs text-muted-foreground">
                  {composerHint}
                </div>
              ) : null}
              {projection?.queue ? (
                <QueuedPromptsDialog
                  open={queueDialogOpen}
                  onOpenChange={setQueueDialogOpen}
                  messages={queuedMessages}
                  onOpenWebAnnotationRequest={(requestId) =>
                    openWebAnnotationRequest(data.environmentId, requestId, composeScope)
                  }
                  onEdit={async (message) => {
                    await queuedPromptEditing.edit(message, editQueuedPrompt);
                    // The editor (or the composer) is below the dialog.
                    setQueueDialogOpen(false);
                  }}
                  onMove={async (fromIndex, toIndex) => {
                    const message = queuedMessages[fromIndex];
                    if (!message || fromIndex === toIndex) return;
                    // The durable queue moves one position at a time, so a drag
                    // across several rows is applied as that many steps rather
                    // than silently landing one slot from where it was dropped.
                    const direction = toIndex < fromIndex ? "up" : "down";
                    for (let step = 0; step < Math.abs(toIndex - fromIndex); step += 1) {
                      await moveQueued(message.id, direction);
                    }
                  }}
                  onRemove={async (messageId) => {
                    await removeQueued(messageId);
                  }}
                  onSteer={steerQueuedPrompt ? (message) => steerQueuedPrompt(message) : undefined}
                  onInterrupt={interruptWithQueuedPrompt}
                  canSteer={canSteerQueuedPrompt}
                  renderMeta={(message) => {
                    const queued = message as Record<string, unknown>;
                    const steerNote = queuedRowSteerNote(message);
                    const attachments = Array.isArray(queued.attachments)
                      ? queued.attachments.length
                      : 0;
                    return (
                      <>
                        {queued.mode === "plan" || queued.mode === "build" ? (
                          <span>{queued.mode === "plan" ? "Plan" : "Build"}</span>
                        ) : null}
                        {typeof queued.model === "string" ? (
                          <span>{resolveModelLabel(queued.model)}</span>
                        ) : null}
                        {typeof queued.reasoningEffort === "string" ? (
                          <span>{reasoningLabel(queued.reasoningEffort)}</span>
                        ) : null}
                        {queued.fastMode === true ? <span>Fast mode</span> : null}
                        {typeof queued.executionAgent === "string" ||
                        typeof queued.agent === "string" ? (
                          <span>{String(queued.executionAgent ?? queued.agent)}</span>
                        ) : null}
                        {attachments > 0 ? (
                          <span>
                            {attachments} attachment{attachments === 1 ? "" : "s"}
                          </span>
                        ) : null}
                        {(() => {
                          const editState = queuedPromptEditing.editState(message.id);
                          return editState ? (
                            <span data-testid="queued-prompt-edit-state">
                              {queuedPromptEditNote(editState)}
                            </span>
                          ) : steerNote ? (
                            <span>{steerNote}</span>
                          ) : null;
                        })()}
                      </>
                    );
                  }}
                  dispatchError={
                    projection.queue.blocked
                      ? { message: projection.queue.blocked.error }
                      : undefined
                  }
                  onRetryDispatch={async () => {
                    await retryQueue(projection.queue?.blocked);
                  }}
                />
              ) : null}
            </>
          }
        />
      }
    />
  );
  if (awaitingResumeChoice) {
    return (
      <div
        role="status"
        className="flex h-full flex-col items-center justify-center gap-4 p-4 text-muted-foreground"
      >
        <span aria-hidden="true">
          <AgentPlatformIcon platform={platform} className="h-16 w-16" />
        </span>
        <p className="text-sm">
          {resumeSaveFailed
            ? `Ready to resume the ${label} session when the tab is saved.`
            : resumeDialogOpen
              ? `Choose a ${label} session to resume.`
              : `Resuming the ${label} session...`}
        </p>
        {resumeSaveFailed ? (
          <>
            <p className="text-sm">The new tab could not be saved.</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void retryResumeSave()}
            >
              Retry saving tab and resume
            </Button>
          </>
        ) : (
          resumeDialog
        )}
      </div>
    );
  }
  return (
    <BackgroundTaskChildrenContext.Provider value={childBackgroundTasks}>
      <NativeChangeScopeContext.Provider value={nativeChangeScope}>
        <RichTranscriptScopeContext.Provider value={richTranscriptScope}>
          <GoalDetailLoaderContext.Provider value={loadGoalDetail}>
            <SuborkGroupActionsContext.Provider value={suborkActions}>
              <ProviderFailureActionsContext.Provider value={failureRecovery.actions}>
                <div className="@container flex h-full min-h-0 flex-col">
                  <ThreadChangesHeader
                    environmentId={data.environmentId}
                    logicalSessionKey={sessionKey}
                    turnActive={isTurnActive}
                    // Only for an environment the store knows: a Coordinator
                    // conversation's runtime is not one, and an element that
                    // renders nothing still made the header draw an empty,
                    // bordered row under the Coordinator tab strip.
                    containment={
                      hasEnvironment ? (
                        <EnvironmentContainmentTag environmentId={data.environmentId} />
                      ) : undefined
                    }
                  />
                  <div className="min-h-0 flex-1">
                    <PlanCardScopeContext.Provider value={planCards.scope}>
                      <ToolOutputTailContext.Provider value={toolOutputTail}>
                        <InlineQuestionLocation.Provider
                          value={{
                            environmentId: data.environmentId,
                            tabId,
                            active: isActive && !hiddenByLayout,
                          }}
                        >
                          {chatShell}
                        </InlineQuestionLocation.Provider>
                      </ToolOutputTailContext.Provider>
                    </PlanCardScopeContext.Provider>
                  </div>
                  {floatingNotices && agentPrompts.length > 0 ? (
                    <HumanPromptBanner prompts={agentPrompts} />
                  ) : null}
                </div>
                {openSubork && openSuborkView ? (
                  <SuborkTranscriptDialog
                    environmentId={data.environmentId}
                    containerId={data.containerId}
                    batchId={openSubork.batchId}
                    subork={openSuborkView}
                    onClose={() => setOpenSubork(null)}
                  />
                ) : null}
              </ProviderFailureActionsContext.Provider>
            </SuborkGroupActionsContext.Provider>
          </GoalDetailLoaderContext.Provider>
        </RichTranscriptScopeContext.Provider>
      </NativeChangeScopeContext.Provider>
    </BackgroundTaskChildrenContext.Provider>
  );
}

/**
 * The only pane-level native agent tab. Every provider renders through the
 * same backend-owned runtime and capability-aware component tree.
 */
