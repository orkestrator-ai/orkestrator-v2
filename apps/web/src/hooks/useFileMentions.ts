import { useState, useCallback, useMemo, useRef } from "react";
import type { FileMention, FileCandidate } from "@/types";
import { createUuid } from "@/lib/uuid";
import { fileMentionToken, replaceMentionOccurrences } from "@/lib/chat/mention-occurrences";
import {
  describeEnvironmentMention,
  describeMachineMention,
  describeProjectMention,
  isEnvironmentMention,
  isMachineMention,
  isProjectMention,
  mentionCandidateKey,
} from "@/lib/chat/environment-mentions";

interface UseFileMentionsOptions {
  /** Callback to search files */
  searchFiles: (query: string, limit?: number) => FileCandidate[];
  /** Lets a composer use the menu's open state to drive its file read. */
  openState?: { open: boolean; setOpen: (open: boolean) => void };
  /** Action on Enter when the open menu has no selectable files. */
  onEmptyEnter?: () => void;
  /** Max files to show in menu (default: 30) */
  maxResults?: number;
}

interface UseFileMentionsReturn {
  /** Whether the file mention menu is open */
  isMenuOpen: boolean;
  /** Current search query (text after @) */
  searchQuery: string;
  /**
   * Selected index in menu for keyboard navigation; -1 when the row the user
   * moved to has left the list, so nothing is selected until they choose again.
   */
  selectedIndex: number;
  /** Filtered file candidates */
  filteredFiles: FileCandidate[];
  /** Update cursor position and detect @ trigger */
  handleCursorChange: (position: number, text: string) => void;
  /** Handle keyboard navigation */
  handleKeyDown: (event: React.KeyboardEvent, onSelect: (file: FileCandidate) => void) => boolean;
  /** Close the menu */
  closeMenu: (options?: CloseMenuOptions) => void;
  /** Set selected index */
  setSelectedIndex: (index: number) => void;
  /** Serialize text for LLM (replace @filename with full path) */
  serializeForLLM: typeof serializeMentionsForLLM;
  /** Create a mention from a file candidate */
  createMention: (file: FileCandidate) => FileMention;
}

interface CloseMenuOptions {
  /**
   * Mention insertion can briefly restore the old cursor position inside the
   * newly rendered @filename before moving it after the trailing space.
   * Suppress reopening for that accepted file during this transient update.
   */
  suppressReopenFor?: string;
}

/**
 * Hook for managing file @mentions in the compose bar.
 * Handles detection, menu state, keyboard navigation, and LLM serialization.
 */
export function useFileMentions({
  searchFiles,
  openState,
  onEmptyEnter,
  maxResults = 30,
}: UseFileMentionsOptions): UseFileMentionsReturn {
  const [internalOpen, setInternalOpen] = useState(false);
  const isMenuOpen = openState?.open ?? internalOpen;
  const setIsMenuOpen = openState?.setOpen ?? setInternalOpen;
  const [searchQuery, setSearchQuery] = useState("");
  // `key` names the row the user moved to, so a live update to the list (a
  // machine reconnecting, a new matching project) cannot slide another row
  // under the highlight. `null` keeps the first row as the default.
  const [selection, setSelection] = useState<{ index: number; key: string | null }>({
    index: 0,
    key: null,
  });
  const resetSelection = useCallback(() => setSelection({ index: 0, key: null }), []);
  const activeTriggerStart = useRef<number | null>(null);
  const acceptedTrigger = useRef<{ start: number; token: string } | null>(null);

  const closeMenu = useCallback(
    (options?: CloseMenuOptions) => {
      const start = activeTriggerStart.current;
      acceptedTrigger.current =
        options?.suppressReopenFor && start !== null
          ? { start, token: `@${options.suppressReopenFor.toLowerCase()}` }
          : null;
      setIsMenuOpen(false);
      setSearchQuery("");
      resetSelection();
    },
    [resetSelection, setIsMenuOpen],
  );

  const handleMenuKey = useCallback((event: React.KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  // Filter files based on current search query
  const filteredFiles = useMemo(() => {
    if (!isMenuOpen) return [];
    return searchFiles(searchQuery, maxResults);
  }, [isMenuOpen, searchQuery, searchFiles, maxResults]);

  // Follow the chosen row when the list changes; clamp only the default.
  const safeSelectedIndex = useMemo(() => {
    if (filteredFiles.length === 0) return 0;
    if (selection.key !== null) {
      const { index, key } = selection;
      if (filteredFiles[index] && mentionCandidateKey(filteredFiles[index]) === key) return index;
      return filteredFiles.findIndex((file) => mentionCandidateKey(file) === key);
    }
    return Math.min(selection.index, filteredFiles.length - 1);
  }, [selection, filteredFiles]);

  const select = useCallback(
    (index: number) => {
      const file = filteredFiles[index];
      setSelection({ index, key: file ? mentionCandidateKey(file) : null });
    },
    [filteredFiles],
  );

  /**
   * Detect @ trigger at cursor position.
   * Opens menu if @ is found with optional query text.
   */
  const handleCursorChange = useCallback(
    (position: number, text: string) => {
      const textBefore = text.slice(0, position);
      const atMatch = textBefore.match(/@([^\s@]*)$/);

      if (atMatch) {
        // Found @ trigger
        const query = atMatch[1] ?? "";
        const start = atMatch.index ?? textBefore.length - atMatch[0].length;
        const accepted = acceptedTrigger.current;
        if (
          accepted &&
          position > accepted.start &&
          position <= accepted.start + accepted.token.length &&
          text.slice(accepted.start, accepted.start + accepted.token.length).toLowerCase() ===
            accepted.token
        ) {
          setIsMenuOpen(false);
          setSearchQuery("");
          resetSelection();
          return;
        }

        acceptedTrigger.current = null;
        activeTriggerStart.current = start;
        setSearchQuery(query);
        setIsMenuOpen(true);
        // Reset selection when query changes
        if (query !== searchQuery) {
          resetSelection();
        }
      } else {
        // No @ trigger - close menu
        acceptedTrigger.current = null;
        activeTriggerStart.current = null;
        setIsMenuOpen(false);
        setSearchQuery("");
      }
    },
    [resetSelection, searchQuery, setIsMenuOpen],
  );

  /**
   * Handle keyboard navigation for the menu.
   * Returns true if the event was handled (should prevent default).
   */
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent, onSelect: (file: FileCandidate) => void): boolean => {
      if (!isMenuOpen) {
        return false;
      }

      switch (event.key) {
        case "ArrowDown":
          handleMenuKey(event);
          if (filteredFiles.length === 0) return true;
          select(safeSelectedIndex < 0 ? 0 : (safeSelectedIndex + 1) % filteredFiles.length);
          return true;

        case "ArrowUp":
          handleMenuKey(event);
          if (filteredFiles.length === 0) return true;
          select(safeSelectedIndex <= 0 ? filteredFiles.length - 1 : safeSelectedIndex - 1);
          return true;

        case "Tab":
        case "Enter":
          handleMenuKey(event);
          if (filteredFiles.length === 0) {
            if (event.key === "Enter") onEmptyEnter?.();
            return true;
          }
          if (safeSelectedIndex < 0) {
            // The chosen row is gone: show the first one and let the user decide.
            resetSelection();
            return true;
          }
          const selectedFile = filteredFiles[safeSelectedIndex] ?? filteredFiles[0]!;
          closeMenu({ suppressReopenFor: selectedFile.filename });
          onSelect(selectedFile);
          return true;

        case " ":
        case "Spacebar":
          if (filteredFiles.length === 0 || safeSelectedIndex < 0) {
            closeMenu();
            return false;
          }
          handleMenuKey(event);
          const selectedSpaceFile = filteredFiles[safeSelectedIndex] ?? filteredFiles[0]!;
          closeMenu({ suppressReopenFor: selectedSpaceFile.filename });
          onSelect(selectedSpaceFile);
          return true;

        case "Escape":
          handleMenuKey(event);
          closeMenu();
          return true;
      }

      return false;
    },
    [
      closeMenu,
      filteredFiles,
      handleMenuKey,
      isMenuOpen,
      onEmptyEnter,
      resetSelection,
      safeSelectedIndex,
      select,
    ],
  );

  const serializeForLLM = serializeMentionsForLLM;
  const createMention = createFileMention;

  return {
    isMenuOpen,
    searchQuery,
    selectedIndex: safeSelectedIndex,
    filteredFiles,
    handleCursorChange,
    handleKeyDown,
    closeMenu,
    setSelectedIndex: select,
    serializeForLLM,
    createMention,
  };
}

/** Serialize selected occurrences as Markdown file links or project, environment and machine references. */
export function serializeMentionsForLLM(
  text: string,
  mentions: FileMention[],
  textOffset = 0,
): string {
  return replaceMentionOccurrences(
    text,
    mentions,
    fileMentionToken,
    (mention) => {
      if (isProjectMention(mention)) return describeProjectMention(mention.project);
      if (isMachineMention(mention)) return describeMachineMention(mention.machine);
      return isEnvironmentMention(mention)
        ? describeEnvironmentMention(mention.environment)
        : `[@${mention.filename}](${mention.relativePath})`;
    },
    textOffset,
  );
}

/** Create a FileMention from a FileCandidate. */
export function createFileMention(file: FileCandidate): FileMention {
  return {
    id: createUuid(),
    filename: file.filename,
    relativePath: file.relativePath,
    ...(file.project ? { project: file.project } : {}),
    ...(file.environment ? { environment: file.environment } : {}),
    ...(file.machine ? { machine: file.machine } : {}),
  };
}
