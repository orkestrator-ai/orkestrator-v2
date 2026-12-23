/**
 * The native agent tab's composer: the only part of the tab that follows the
 * draft a keystroke at a time (UI-performance item 2001, IN-1).
 *
 * The tab controller reads the draft through `getState()` in its handlers and
 * subscribes only to what it derives from it (empty or not, pending or not),
 * so typing renders this component and the compose bar inside it, never the
 * chat shell or the message list. The `/` and `@` menus live here for the same
 * reason: their highlight moves with the text.
 *
 * While a sent prompt is in flight the composer edits its follow-up, not the
 * sent draft (`nativeComposerContent`): the sent draft keeps its request id
 * and transcript confirmation until the dispatch settles.
 */
import { useCallback, useMemo, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import {
  GOAL_COMMAND_ID,
  resolveSessionActionCommand,
} from "@orkestrator/protocol/agent-slash-commands";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type {
  NativeAgentCapabilities,
  NativeAgentCommandCatalogueState,
  NativeAgentSlashCommand,
} from "@orkestrator/protocol/native-agent";
import { FileMentionMenu } from "@/components/chat/FileMentionMenu";
import type { MentionableInputRef } from "@/components/chat/MentionableInput";
import { NativeAttachmentMenu } from "@/components/chat/NativeAttachmentMenu";
import {
  NativeComposeBar,
  type NativeComposeBarProps,
  type NativeComposeQueueState,
} from "@/components/chat/NativeComposeBar";
import { Button } from "@/components/ui/button";
import { useMailDraftFocus } from "@/hooks/useMailDraftFocus";
import { useEnvironmentMentionSearch } from "@/hooks/useEnvironmentMentionSearch";
import { createFileMention, useFileMentions } from "@/hooks/useFileMentions";
import type { useFileSearch } from "@/hooks/useFileSearch";
import { hasStandaloneAnnotations } from "@/lib/chat/design-opening-context";
import { sendableTranscriptAnnotations } from "@/lib/chat/transcript-annotations";
import { buildInitialPromptWithAttachmentReferences } from "@/lib/initial-prompt-attachments";
import { isSubmitShortcut } from "@/lib/keyboard-shortcuts";
import {
  composerContentIsEmpty,
  nativeComposeDraft,
  nativeComposerContent,
  useNativeComposeStore,
  type NativeCommandSelection,
  type NativeComposeFollowUp,
  type NativeComposerContentUpdate,
} from "@/stores/nativeComposeStore";
import type { FileCandidate } from "@/types";
import { shouldAutoSteer } from "./auto-steer";
import { draftCommandBusyTitle, type NativeCommandSubmission } from "./native-command-submission";
import {
  useNativeCommandMenu,
  type CommandRefreshResult,
  type NativeCommandClassificationInput,
} from "./useNativeCommandComposer";

const NOTHING_SHOWN: NativeComposeFollowUp = {
  text: "",
  mentions: [],
  attachments: [],
  annotations: [],
};

/** What decides whether Send is offered, enabled and what it says. */
export interface AgentNativeComposerSendState {
  sendingHeld: boolean;
  sendingHeldReason: string | undefined;
  authenticationRequired: boolean;
  /** Everything that locks sending except this tab's own submission. */
  sendLocked: boolean;
  deliveryPending: boolean;
  canQueue: boolean;
  isRunning: boolean;
  capabilities: NativeAgentCapabilities | undefined;
  autoSteerEnabled: boolean;
  steerAvailable: boolean;
  /** The running turn can be stopped for a message (`actions.interruptAndSend`). */
  interruptAvailable: boolean;
  isReadOnlyCoordinator: boolean;
  pendingHandoff: boolean;
}

export interface AgentNativeComposerProps {
  testId?: string;
  activeDraftKey?: string | undefined;
  sessionKey: string;
  tabId: string;
  platform: AgentPlatform;
  label: string;
  sessionId: string | undefined;
  layout: "centered" | "bottom";
  inputRef: RefObject<MentionableInputRef | null>;
  inputContainerRef: RefObject<HTMLDivElement | null>;
  /** A launch preview draws the draft: the composer shows and edits nothing. */
  launchOwnsDraft: boolean;
  queueEditPending: boolean;
  queueEditPendingRef: RefObject<boolean>;
  /** The opening prompt goes first; nothing can be typed until setup ends. */
  setupInTranscript: boolean;
  /**
   * This tab is submitting something it did not hide (a `!` command, `/goal`,
   * `/steer`, `/compact`, or a pre-send check). Its draft is cleared when that
   * settles, so the composer holds still until then.
   */
  ownSubmissionPending: boolean;
  /** From `useNativeCommandClassifier`. */
  commands: NativeAgentSlashCommand[];
  catalogue: NativeAgentCommandCatalogueState | undefined;
  previewClassification: (
    input: NativeCommandClassificationInput,
    selection?: NativeCommandSelection | null,
  ) => NativeCommandSubmission;
  refreshCommands: () => Promise<CommandRefreshResult>;
  onSendAsText: () => void;
  /** The workspace file index, shared with the queue editor's picker. */
  fileSearch: ReturnType<typeof useFileSearch>;
  /**
   * The project whose other environments `@` offers next to files: the
   * environment's project, or a coordinator's. None offers files only.
   */
  mentionProjectId?: string | undefined;
  mentionRemoteEnvironments?: boolean;
  mentionHomeDirectory?: boolean;
  /** This tab's own environment, left out of the `@` menu. */
  mentionExcludeEnvironmentId?: string | undefined;
  fileMenuOpen: boolean;
  onFileMenuOpenChange: (open: boolean) => void;
  canSearchFiles: boolean;
  onAttachFile: (file: FileCandidate) => void;
  onUploadFile?: (file: File) => void;
  /** Rendered before the attachment menu. Null hides every control. */
  primaryControlsLead?: ReactNode;
  primaryControls: ReactNode | null;
  placeholder: string;
  /**
   * Keep `placeholder` at mobile width. A bug report has no environment for a
   * `!` command to run in, so the mobile command hint would offer one that fails.
   */
  preservePlaceholder?: boolean;
  isLoading: boolean;
  /** Send what the composer shows. */
  onSend: (text: string, options?: { literal?: true; interrupt?: true; next?: true }) => void;
  /** Offer "Send and go to next" (`onSend` with `next`): in the send button's menu and on ⌘↵. */
  offersNext: boolean;
  cycleMode?: () => void;
  onOpenMigratedAnnotation: (annotationId: string) => void;
  send: AgentNativeComposerSendState;
  onStop: NativeComposeBarProps["onStop"];
  isStopping: boolean;
  showAddressAll: boolean;
  onAddressAll: NativeComposeBarProps["onAddressAll"];
  queue: NativeComposeQueueState | undefined;
  footer: ReactNode;
}

export function AgentNativeComposer({
  testId,
  activeDraftKey,
  sessionKey,
  tabId,
  platform,
  label,
  sessionId,
  layout,
  inputRef,
  inputContainerRef,
  launchOwnsDraft,
  queueEditPending,
  queueEditPendingRef,
  setupInTranscript,
  ownSubmissionPending,
  commands,
  catalogue,
  previewClassification,
  refreshCommands,
  onSendAsText,
  fileSearch,
  mentionProjectId,
  mentionRemoteEnvironments = false,
  mentionHomeDirectory = false,
  mentionExcludeEnvironmentId,
  fileMenuOpen,
  onFileMenuOpenChange,
  canSearchFiles,
  onAttachFile,
  onUploadFile,
  primaryControlsLead,
  primaryControls,
  placeholder,
  preservePlaceholder = false,
  isLoading,
  onSend,
  offersNext,
  cycleMode,
  onOpenMigratedAnnotation,
  send,
  onStop,
  isStopping,
  showAddressAll,
  onAddressAll,
  queue,
  footer,
}: AgentNativeComposerProps) {
  const draft = useNativeComposeStore((state) => nativeComposeDraft(state, sessionKey));
  const editComposerDraft = useNativeComposeStore((state) => state.editComposerDraft);
  const joinFollowUp = useNativeComposeStore((state) => state.joinFollowUp);
  const shows = launchOwnsDraft ? NOTHING_SHOWN : nativeComposerContent(draft);
  const hidden = draft.composerHidden === true;
  // The top-level content keeps its request id only until it is edited, so a
  // shown draft with one is the unchanged copy of that submission. A follow-up
  // shown over a hidden send is new text and never carries the earlier id.
  useMailDraftFocus(
    inputContainerRef,
    composerContentIsEmpty(shows) ? undefined : activeDraftKey,
    launchOwnsDraft || hidden ? undefined : draft.requestId,
  );
  const submissionPending = draft.submissionPending === true;
  // Edits wait for the submission they would otherwise be cleared with.
  const lockedForSubmission = ownSubmissionPending && !hidden;
  const editDraft = useCallback(
    (update: NativeComposerContentUpdate) => editComposerDraft(sessionKey, update),
    [editComposerDraft, sessionKey],
  );

  // `setOpen` runs on every caret move; only a change is the controller's.
  const searchMentions = useEnvironmentMentionSearch(fileSearch.searchFiles, {
    projectId: mentionProjectId,
    includeRemote: mentionRemoteEnvironments,
    homeDirectory: mentionHomeDirectory && fileMenuOpen,
    excludeEnvironmentId: mentionExcludeEnvironmentId,
  });
  const mentionMenu = useFileMentions({
    searchFiles: searchMentions,
    openState: {
      open: fileMenuOpen,
      setOpen: (open) => {
        if (open !== fileMenuOpen) onFileMenuOpenChange(open);
      },
    },
    onEmptyEnter: fileSearch.error ? fileSearch.refresh : undefined,
  });
  const closeFileMentionMenu = mentionMenu.closeMenu;
  const commandMenu = useNativeCommandMenu({
    platform,
    agentLabel: label,
    sessionId,
    commands,
    catalogue,
    text: shows.text,
    selection: shows.commandSelection,
    editDraft,
    inputRef,
    refreshCommands,
    onSendAsText,
  });

  const handleFileMentionSelect = useCallback(
    (file: FileCandidate) => {
      if (queueEditPendingRef.current) return;
      const mention = createFileMention(file);
      closeFileMentionMenu({ suppressReopenFor: file.filename });
      inputRef.current?.insertMention(mention);
    },
    [closeFileMentionMenu, inputRef, queueEditPendingRef],
  );
  const handleWorkspaceFileMention = useCallback(
    (file: FileCandidate) => {
      if (queueEditPendingRef.current) return;
      const mention = createFileMention(file);
      closeFileMentionMenu({ suppressReopenFor: file.filename });
      inputRef.current?.insertMentionAtCursor(mention);
    },
    [closeFileMentionMenu, inputRef, queueEditPendingRef],
  );

  const { sendingHeld, sendingHeldReason, authenticationRequired, sendLocked, canQueue } = send;
  const draftCommandSendTitle = draftCommandBusyTitle(commandMenu.draftCommand, {
    running: send.isRunning,
    canQueue,
    agentLabel: label,
  });
  /** `/goal` in the draft runs now, past everything that holds a prompt back. */
  const draftRunsGoal = commandMenu.draftCommand?.id === GOAL_COMMAND_ID;
  /** What the send button would do with the draft as typed. */
  const draftSessionAction = useMemo(
    () => resolveSessionActionCommand(shows.text, send.capabilities, send.isRunning),
    [send.capabilities, send.isRunning, shows.text],
  );
  const nothingToSend =
    !shows.text.trim() &&
    shows.attachments.length === 0 &&
    !hasStandaloneAnnotations(tabId, shows.annotations);
  const attachLocked =
    queueEditPending || launchOwnsDraft || ((sendLocked || lockedForSubmission) && !canQueue);

  // Whether Send would put this draft into the running turn by itself.
  const autoSteers =
    canQueue &&
    shouldAutoSteer({
      enabled: send.autoSteerEnabled,
      steerAvailable: send.steerAvailable,
      command:
        previewClassification(
          {
            text: shows.text,
            attachments: shows.attachments,
            annotationCount: sendableTranscriptAnnotations(shows.annotations).length,
            pendingHandoff: send.pendingHandoff,
            busy: send.isRunning,
          },
          shows.commandSelection ?? null,
        ).kind !== "prompt",
      preparedPrompt: false,
      // Sending appends the path-reference block for these.
      text: buildInitialPromptWithAttachmentReferences(
        shows.text,
        shows.attachments.map(({ name, path }) => ({ name, path })),
      ),
      attachments: shows.attachments,
      pendingHandoff: send.pendingHandoff,
    });

  const sendTitle = sendingHeldReason
    ? sendingHeldReason
    : authenticationRequired && !draftRunsGoal
      ? `Sign in to ${label} before sending`
      : draftSessionAction
        ? (draftSessionAction.error ?? `Send to the current ${label} turn`)
        : draftCommandSendTitle
          ? draftCommandSendTitle
          : canQueue
            ? autoSteers
              ? `Steer the current ${label} turn`
              : // A coordinator turn is short by design — it delegates and
                // ends — so "queue" understates what happens: the message
                // runs as the next turn, usually within seconds.
                send.isReadOnlyCoordinator
                ? "Send after this turn"
                : "Add to queue"
            : "Send";

  const uploading = Boolean(draft.uploadId);
  const sendDisabled =
    uploading ||
    sendingHeld ||
    queueEditPending ||
    launchOwnsDraft ||
    lockedForSubmission ||
    (sendLocked && (!draftSessionAction || send.deliveryPending) && !draftRunsGoal) ||
    nothingToSend;
  const uploadFile =
    hidden || submissionPending || draft.heldSubmit || lockedForSubmission
      ? undefined
      : onUploadFile;
  const attachmentMenu = useMemo(
    () =>
      canSearchFiles ? (
        <NativeAttachmentMenu
          disabled={attachLocked}
          fileSearch={fileSearch}
          onSelectFile={onAttachFile}
          onUploadFile={uploadFile}
          uploading={uploading}
          onMentionFile={handleWorkspaceFileMention}
          onCloseAutoFocus={() => inputRef.current?.focus()}
        />
      ) : null,
    [
      attachLocked,
      canSearchFiles,
      fileSearch,
      handleWorkspaceFileMention,
      inputRef,
      onAttachFile,
      uploadFile,
      uploading,
    ],
  );

  /*
   * A follow-up waits behind a prompt that came back unconfirmed: that prompt
   * keeps its request id so a retry cannot run it twice, and the follow-up
   * returns once it is sent or cleared. Saying so keeps the text findable.
   */
  const stashedFollowUp =
    !hidden && draft.followUp && !composerContentIsEmpty(draft.followUp) ? draft.followUp : null;
  const followUpNotice = stashedFollowUp ? (
    <div
      role="status"
      data-testid="composer-follow-up-notice"
      className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-1 text-xs text-muted-foreground"
    >
      <span className="min-w-0">
        Your next message is saved and comes back here once this one is sent or cleared.
      </span>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-6 px-2 text-xs"
        disabled={queueEditPending || submissionPending}
        onClick={() => joinFollowUp(sessionKey)}
      >
        Add it to this message
      </Button>
    </div>
  ) : null;

  return (
    <NativeComposeBar
      testId={testId}
      layout={layout}
      attachments={shows.attachments}
      onRemoveAttachment={(attachmentId) => {
        if (queueEditPendingRef.current || submissionPending) return;
        editDraft({
          attachments: shows.attachments.filter((candidate) => candidate.id !== attachmentId),
        });
      }}
      annotations={shows.annotations}
      onOpenMigratedAnnotation={onOpenMigratedAnnotation}
      onClearAnnotations={() => {
        if (queueEditPendingRef.current || submissionPending) return;
        const annotationIds = new Set(shows.annotations.map((annotation) => annotation.id));
        editDraft({
          annotations: [],
          attachments: shows.attachments.filter(
            (attachment) => !attachment.annotationId || !annotationIds.has(attachment.annotationId),
          ),
        });
      }}
      inputRef={inputRef}
      inputContainerRef={inputContainerRef}
      text={shows.text}
      mentions={shows.mentions}
      onTextAndMentionsChange={(text, mentions) => {
        if (queueEditPendingRef.current || submissionPending || launchOwnsDraft) return;
        editDraft({ text, mentions });
      }}
      onCursorPositionChange={mentionMenu.handleCursorChange}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        if (queueEditPendingRef.current) {
          event.preventDefault();
          return;
        }
        if (mentionMenu.isMenuOpen && mentionMenu.handleKeyDown(event, handleFileMentionSelect)) {
          return;
        }
        if (commandMenu.menuOpen && commandMenu.handleMenuKeyDown(event)) return;
        // Shift+Tab cycles conversation mode for any provider that reports
        // one, rather than only where a provider tab implemented it.
        if (event.key === "Tab" && event.shiftKey && cycleMode) {
          event.preventDefault();
          cycleMode();
          return;
        }
        if (event.key !== "Enter" || event.shiftKey) return;
        event.preventDefault();
        if (offersNext && isSubmitShortcut(event)) {
          // A list still open with nothing to pick: Escape closes it first.
          if (!commandMenu.menuOpen) onSend(shows.text, { next: true });
          return;
        }
        onSend(shows.text);
      }}
      inputComboboxAria={commandMenu.inputComboboxAria}
      keyboardMenuOpen={!launchOwnsDraft && (mentionMenu.isMenuOpen || commandMenu.menuOpen)}
      placeholder={placeholder}
      preservePlaceholder={sendingHeld || preservePlaceholder}
      disabled={queueEditPending || launchOwnsDraft || submissionPending || setupInTranscript}
      isSending={lockedForSubmission}
      isLoading={isLoading}
      menus={
        launchOwnsDraft ? null : (
          <>
            <FileMentionMenu
              homeDirectory={mentionHomeDirectory}
              open={mentionMenu.isMenuOpen}
              files={mentionMenu.filteredFiles}
              loading={fileSearch.isLoading}
              onRetry={
                fileSearch.error
                  ? () => {
                      inputRef.current?.focus();
                      void fileSearch.refresh();
                    }
                  : undefined
              }
              selectedIndex={mentionMenu.selectedIndex}
              onSelect={handleFileMentionSelect}
              onClose={closeFileMentionMenu}
            />
            {!mentionMenu.isMenuOpen && commandMenu.menuElement}
          </>
        )
      }
      primaryControls={
        primaryControls === null ? null : (
          <>
            {primaryControlsLead}
            {attachmentMenu}
            {primaryControls}
          </>
        )
      }
      onStop={onStop}
      isStopping={isStopping}
      showAddressAll={showAddressAll}
      onAddressAll={onAddressAll}
      queue={queue}
      showSendButton={
        sendingHeld ||
        authenticationRequired ||
        send.deliveryPending ||
        !sendLocked ||
        canQueue ||
        Boolean(draftSessionAction) ||
        draftRunsGoal
      }
      sendDisabled={sendDisabled}
      sendTitle={sendTitle}
      onSend={() => onSend(shows.text)}
      onSendAndGoToNext={offersNext ? () => onSend(shows.text, { next: true }) : undefined}
      // Only where Send itself would steer: a prompt that queues gets the
      // action on its queue row.
      onInterruptAndSend={
        send.interruptAvailable &&
        !sendDisabled &&
        (autoSteers || (draftSessionAction !== null && !draftSessionAction.error))
          ? () => onSend(shows.text, { interrupt: true })
          : undefined
      }
      footer={
        followUpNotice ? (
          <>
            {followUpNotice}
            {footer}
          </>
        ) : (
          footer
        )
      }
    />
  );
}
