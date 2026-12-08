/**
 * The native composer's command surface, in two halves.
 *
 * `useNativeCommandClassifier` answers "what is this submission?" for the tab
 * controller. It reads the draft's selected command identity, which changes
 * only when a command is picked or its token edited, so it never follows the
 * text a keystroke at a time.
 *
 * `useNativeCommandMenu` is the `/` menu itself, with catalogue freshness and
 * the send-button hint. It reads the text, so it lives in the composer
 * component (UI-performance item 2001, IN-1): a keystroke renders the
 * composer, not the tab.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from "react";
import { withCommandIdentities } from "@orkestrator/protocol/agent-command-catalogue";
import {
  parseCommandToken,
  resolveCommandInvocation,
} from "@orkestrator/protocol/agent-slash-commands";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type {
  NativeAgentCommandCatalogueErrorCode,
  NativeAgentCommandCatalogueState,
  NativeAgentCommandRefreshOutcome,
  NativeAgentSlashCommand,
} from "@orkestrator/protocol/native-agent";
import type { MentionableInputRef } from "@/components/chat/MentionableInput";
import {
  SlashCommandMenu,
  type SlashCommandLiteralEscape,
  type SlashCommandMenuStatus,
} from "@/components/chat/SlashCommandMenu";
import { useSlashCommandMenu } from "@/hooks/useSlashCommandMenu";
import type {
  NativeCommandSelection,
  NativeComposeDraft,
  NativeComposerContentUpdate,
} from "@/stores/nativeComposeStore";
import {
  classifyNativeCommandSubmission,
  literalEscapeAvailable,
  literalEscapeRefusal,
  type NativeCommandSubmission,
  type NativeCommandSubmissionInput,
} from "./native-command-submission";

const EMPTY_COMMANDS: NativeAgentSlashCommand[] = [];
const DETAIL_MAX_LENGTH = 160;

const ERROR_EXPLANATIONS: Record<NativeAgentCommandCatalogueErrorCode, string> = {
  timeout: "The agent took too long to answer.",
  unreachable: "The agent couldn't be reached.",
  rejected: "The agent refused the request.",
  malformed: "The agent sent a list that couldn't be read.",
  "too-large": "The agent's command list was too large.",
  "provider-error": "The agent reported an error.",
  "outdated-bridge":
    "This environment's agent bridge is too old to list commands. Restart the environment, or rebuild a container, to update it.",
};

const REFRESH_EXPLANATIONS: Record<NativeAgentCommandRefreshOutcome, string> = {
  reloaded: "Commands reloaded.",
  reread: "Command list checked again.",
  deferred: "Commands will reload when the agent is idle.",
  unsupported: "This agent can't reload its commands.",
  failed: "Refresh failed.",
};

/** A list read before the session started; the provider adds the rest on attach. */
const ATTACH_PENDING_DETAIL =
  "More commands load when the session starts; refresh to load them now.";

function bounded(text: string): string {
  return text.length > DETAIL_MAX_LENGTH ? `${text.slice(0, DETAIL_MAX_LENGTH - 1)}…` : text;
}

function catalogueDetail(
  catalogue: NativeAgentCommandCatalogueState,
  showRefresh: boolean,
  localError: string | null,
): string | undefined {
  if (localError) return localError;
  const parts: string[] = [];
  if (catalogue.status === "unavailable" || catalogue.status === "stale") {
    if (catalogue.error) parts.push(ERROR_EXPLANATIONS[catalogue.error.code]);
  }
  if (catalogue.status === "stale" && catalogue.attachPending) parts.push(ATTACH_PENDING_DETAIL);
  if (
    catalogue.lastRefresh &&
    (showRefresh || catalogue.status === "stale" || catalogue.status === "unavailable")
  ) {
    parts.push(REFRESH_EXPLANATIONS[catalogue.lastRefresh.outcome]);
    if (catalogue.lastRefresh.outcome === "failed" && catalogue.lastRefresh.message) {
      parts.push(catalogue.lastRefresh.message);
    }
  }
  if (catalogue.truncated) parts.push("Only part of the list is shown.");
  return parts.length > 0 ? bounded(parts.join(" ")) : undefined;
}

export interface CommandRefreshResult {
  outcome: NativeAgentCommandRefreshOutcome;
  message?: string;
}

export type NativeCommandClassificationInput = Pick<
  NativeCommandSubmissionInput,
  "text" | "literal" | "attachments" | "annotationCount" | "pendingHandoff" | "busy"
>;

interface UseNativeCommandClassifierOptions {
  platform: AgentPlatform;
  agentLabel: string;
  sessionKey: string;
  /** Provider session the composer is attached to, when known. */
  sessionId: string | undefined;
  slashCommands: NativeAgentSlashCommand[] | undefined;
  /** Absent from a backend that predates the command contract. */
  catalogue: NativeAgentCommandCatalogueState | undefined;
  /** The sent-or-shown draft's selection (the top-level draft's). */
  selection: NativeCommandSelection | undefined;
  updateDraft: (sessionKey: string, update: Partial<NativeComposeDraft>) => void;
}

/** Commands with identities, classification, and the "send as text" offer. */
export function useNativeCommandClassifier({
  platform,
  agentLabel,
  sessionKey,
  sessionId,
  slashCommands,
  catalogue,
  selection,
  updateDraft,
}: UseNativeCommandClassifierOptions) {
  const commands = useMemo(
    () => (slashCommands ? withCommandIdentities(slashCommands) : EMPTY_COMMANDS),
    [slashCommands],
  );
  /** Draft text for which a refused send offered "send as text". */
  const [literalOfferText, setLiteralOfferText] = useState<string | null>(null);

  // A selection belongs to one provider session. Another provider, or a
  // resumed/forked session, is a different authority: drop the identity and
  // leave the text for the user to re-select or send.
  useEffect(() => {
    if (!selection) return;
    const platformChanged = selection.platform !== undefined && selection.platform !== platform;
    const sessionChanged =
      selection.sessionId !== undefined &&
      sessionId !== undefined &&
      selection.sessionId !== sessionId;
    if (platformChanged || sessionChanged) {
      updateDraft(sessionKey, { commandSelection: undefined });
    }
  }, [platform, selection, sessionId, sessionKey, updateDraft]);

  const previewClassification = useCallback(
    (
      input: NativeCommandClassificationInput,
      // The menu previews the text it shows, which may be a follow-up with its
      // own selection while the sent draft is in flight.
      selectionOverride?: NativeCommandSelection | null,
    ): NativeCommandSubmission =>
      classifyNativeCommandSubmission({
        ...input,
        platform,
        agentLabel,
        commands,
        catalogue,
        selection: selectionOverride === undefined ? selection : (selectionOverride ?? undefined),
      }),
    [agentLabel, catalogue, commands, platform, selection],
  );

  const classify = useCallback(
    (input: NativeCommandClassificationInput) => {
      const result = previewClassification(input);
      setLiteralOfferText(result.kind === "rejected" && result.literalEscape ? input.text : null);
      return result;
    },
    [previewClassification],
  );

  return {
    commands,
    classify,
    previewClassification,
    /** Show "Send as text" beside a refusal only while the refused text is unchanged. */
    literalOfferText,
  };
}

interface UseNativeCommandMenuOptions {
  platform: AgentPlatform;
  agentLabel: string;
  /** Provider session the composer is attached to, when known. */
  sessionId: string | undefined;
  /** From `useNativeCommandClassifier`, so both halves read one list. */
  commands: NativeAgentSlashCommand[];
  /** Absent from a backend that predates the command contract. */
  catalogue: NativeAgentCommandCatalogueState | undefined;
  /** The text and selection the composer shows. */
  text: string;
  selection: NativeCommandSelection | undefined;
  /** Writes to what the composer shows. */
  editDraft: (update: NativeComposerContentUpdate) => void;
  inputRef: RefObject<MentionableInputRef | null>;
  refreshCommands: () => Promise<CommandRefreshResult>;
  /** Submit the current draft as an ordinary message (literal intent). */
  onSendAsText: () => void;
}

/** The `/` menu over the composer's text, and the command that text would run. */
export function useNativeCommandMenu({
  platform,
  agentLabel,
  sessionId,
  commands,
  catalogue,
  text,
  selection,
  editDraft,
  inputRef,
  refreshCommands,
  onSendAsText,
}: UseNativeCommandMenuOptions) {
  const [refreshing, setRefreshing] = useState(false);
  const [refreshedHere, setRefreshedHere] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const setTextFromMenu = useCallback(
    (nextText: string, command: NativeAgentSlashCommand) => {
      const token = parseCommandToken(nextText, ["/", "$"])?.token;
      editDraft({
        text: nextText,
        commandSelection:
          catalogue && command.id && token
            ? {
                commandId: command.id,
                ...(command.bindingRevision ? { bindingRevision: command.bindingRevision } : {}),
                token,
                platform,
                ...(sessionId ? { sessionId } : {}),
              }
            : undefined,
      });
    },
    [catalogue, editDraft, platform, sessionId],
  );
  const focusInputAtEnd = useCallback(
    (expectedValue: string) => inputRef.current?.focusAtEnd(expectedValue),
    [inputRef],
  );
  const menu = useSlashCommandMenu({
    commands,
    text,
    setText: setTextFromMenu,
    focusInputAtEnd,
    openWhenEmpty: Boolean(catalogue),
  });

  const refresh = useCallback(() => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    void refreshCommands()
      .then((result) => {
        setRefreshedHere(true);
        if (result.outcome === "failed" && result.message) {
          setRefreshError(bounded(`${REFRESH_EXPLANATIONS.failed} ${result.message}`));
        }
      })
      .catch((error: unknown) => {
        setRefreshError(
          bounded(
            `Couldn't refresh commands: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      })
      .finally(() => setRefreshing(false));
  }, [refreshCommands, refreshing]);

  const status: SlashCommandMenuStatus | undefined = catalogue
    ? {
        state: catalogue.status,
        providerCommandCount: commands.filter(
          (command) => command.executionKind !== "session-action",
        ).length,
        detail: catalogueDetail(catalogue, refreshedHere, refreshError),
        onRefresh: refresh,
        refreshing,
      }
    : undefined;

  const menuLiteralEscape = useMemo((): SlashCommandLiteralEscape | null => {
    // A backend without the contract has no literal intent to honour.
    if (!catalogue || !menu.isOpen || menu.query.length === 0) return null;
    const exact =
      resolveCommandInvocation({ text, intent: { kind: "typed" }, commands }).kind !== "literal";
    if (menu.filteredCommands.length > 0 && !exact) return null;
    return literalEscapeAvailable({ text, platform, commands })
      ? { kind: "offer", onSendAsText }
      : { kind: "explain", message: literalEscapeRefusal(agentLabel) };
  }, [
    agentLabel,
    catalogue,
    commands,
    text,
    menu.filteredCommands.length,
    menu.isOpen,
    menu.query.length,
    onSendAsText,
    platform,
  ]);

  const menuElement: ReactNode = menu.isOpen ? (
    <SlashCommandMenu
      commands={menu.filteredCommands}
      selectedIndex={menu.selectedIndex}
      onSelect={menu.selectCommand}
      onClose={menu.closeMenu}
      listboxId={menu.listboxId}
      optionId={menu.optionId}
      query={text}
      status={status}
      blockedMessage={menu.blockedMessage}
      literalEscape={menuLiteralEscape}
    />
  ) : null;

  /** The command the draft would run as typed, for send-button hints. */
  const draftCommand = useMemo(() => {
    if (!catalogue) return undefined;
    const resolution = resolveCommandInvocation({
      text,
      intent: selection
        ? {
            kind: "selected",
            commandId: selection.commandId,
            ...(selection.bindingRevision ? { bindingRevision: selection.bindingRevision } : {}),
          }
        : { kind: "typed" },
      commands,
    });
    return resolution.kind === "command" ? resolution.command : undefined;
  }, [catalogue, commands, text, selection]);

  return {
    menuOpen: menu.isOpen,
    menuElement,
    handleMenuKeyDown: menu.handleKeyDown,
    inputComboboxAria: {
      expanded: menu.isOpen,
      controls: menu.isOpen && menu.filteredCommands.length > 0 ? menu.listboxId : undefined,
      activeDescendant: menu.activeOptionId,
    },
    draftCommand,
  };
}
