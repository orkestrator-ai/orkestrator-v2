import { useState, useCallback, useMemo, useRef } from "react";
import type { FileMention, FileCandidate } from "@/types";
import { createUuid } from "@/lib/uuid";
import { describeEnvironmentMention, isEnvironmentMention } from "@/lib/chat/environment-mentions";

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
  /** Selected index in menu for keyboard navigation */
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
  serializeForLLM: (text: string, mentions: FileMention[]) => string;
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
  const [selectedIndex, setSelectedIndex] = useState(0);
  const suppressedAcceptedFilenameRef = useRef<string | null>(null);

  const closeMenu = useCallback(
    (options?: CloseMenuOptions) => {
      suppressedAcceptedFilenameRef.current = options?.suppressReopenFor ?? null;
      setIsMenuOpen(false);
      setSearchQuery("");
      setSelectedIndex(0);
    },
    [setIsMenuOpen],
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

  // Reset selected index when filtered files change
  const safeSelectedIndex = useMemo(() => {
    if (filteredFiles.length === 0) return 0;
    return Math.min(selectedIndex, filteredFiles.length - 1);
  }, [selectedIndex, filteredFiles.length]);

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
        const suppressedFilename = suppressedAcceptedFilenameRef.current;
        const textAfterCursor = text.slice(position).toLowerCase();
        const normalizedSuppressedFilename = suppressedFilename?.toLowerCase() ?? "";
        if (
          suppressedFilename &&
          ((query.length > 0 && normalizedSuppressedFilename.startsWith(query.toLowerCase())) ||
            (query.length === 0 && textAfterCursor.startsWith(normalizedSuppressedFilename)))
        ) {
          setIsMenuOpen(false);
          setSearchQuery("");
          setSelectedIndex(0);
          return;
        }

        suppressedAcceptedFilenameRef.current = null;
        setSearchQuery(query);
        setIsMenuOpen(true);
        // Reset selection when query changes
        if (query !== searchQuery) {
          setSelectedIndex(0);
        }
      } else {
        // No @ trigger - close menu
        suppressedAcceptedFilenameRef.current = null;
        setIsMenuOpen(false);
        setSearchQuery("");
      }
    },
    [searchQuery, setIsMenuOpen],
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
          setSelectedIndex((prev) => (prev + 1) % filteredFiles.length);
          return true;

        case "ArrowUp":
          handleMenuKey(event);
          if (filteredFiles.length === 0) return true;
          setSelectedIndex((prev) => (prev === 0 ? filteredFiles.length - 1 : prev - 1));
          return true;

        case "Tab":
        case "Enter":
          handleMenuKey(event);
          if (filteredFiles.length === 0) {
            if (event.key === "Enter") onEmptyEnter?.();
            return true;
          }
          const selectedFile = filteredFiles[safeSelectedIndex] ?? filteredFiles[0]!;
          closeMenu({ suppressReopenFor: selectedFile.filename });
          onSelect(selectedFile);
          return true;

        case " ":
        case "Spacebar":
          if (filteredFiles.length === 0) {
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
    [closeMenu, filteredFiles, handleMenuKey, isMenuOpen, safeSelectedIndex, onEmptyEnter],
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
    setSelectedIndex,
    serializeForLLM,
    createMention,
  };
}

/**
 * Serialize text for LLM by replacing each `@name` mention once:
 * - a file becomes a Markdown link, `[@filename](path/to/file.txt)`, so it is
 *   rendered as a clickable link in messages;
 * - an environment becomes a plain-text reference naming it as an Orkestrator
 *   environment with its id (`describeEnvironmentMention`).
 * One pass over the text, longest name first, so a replacement is never
 * rewritten by a shorter mention it contains.
 * Pure, so a sender can call it without the menu's state.
 */
export function serializeMentionsForLLM(text: string, mentions: FileMention[]): string {
  if (mentions.length === 0) {
    return text;
  }

  const replacements = new Map<string, string>();
  for (const mention of mentions) {
    const token = `@${mention.filename}`;
    // The first mention of a name wins, as the composer's chip does.
    if (replacements.has(token)) continue;
    replacements.set(
      token,
      isEnvironmentMention(mention)
        ? describeEnvironmentMention(mention.environment)
        : `[@${mention.filename}](${mention.relativePath})`,
    );
  }

  const tokens = Array.from(replacements.keys()).sort((a, b) => b.length - a.length);
  const matcher = new RegExp(tokens.map(escapeRegExp).join("|"), "g");
  return text.replace(matcher, (token) => replacements.get(token) ?? token);
}

/** Create a FileMention from a FileCandidate. */
export function createFileMention(file: FileCandidate): FileMention {
  return {
    id: createUuid(),
    filename: file.filename,
    relativePath: file.relativePath,
    ...(file.environment ? { environment: file.environment } : {}),
  };
}

function escapeRegExp(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
