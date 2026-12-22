import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { Terminal } from "@xterm/xterm";
import type { ISearchOptions, SearchAddon } from "@xterm/addon-search";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("terminal");

/** Matches highlighted at once; past it the count reads "1000+". */
export const TERMINAL_FIND_HIGHLIGHT_LIMIT = 1_000;

const SEARCH_OPTIONS: ISearchOptions = {
  decorations: {
    matchBackground: "#5c4a12",
    matchOverviewRuler: "#facc15",
    // xterm paints the selection, which is the current match, over any
    // background, so the outline is what tells it from the others.
    activeMatchBorder: "#fb923c",
    activeMatchColorOverviewRuler: "#fb923c",
  },
};

interface TerminalFindResults {
  /** The selected match, or -1 when it lies past the highlight limit. */
  index: number;
  count: number;
}

const NO_RESULTS: TerminalFindResults = { index: -1, count: 0 };

// One per terminal: an xterm outlives the component across pane moves, and it
// disposes the add-ons loaded into it.
const searchAddons = new WeakMap<Terminal, Promise<SearchAddon>>();

function searchAddonFor(terminal: Terminal): Promise<SearchAddon> {
  const existing = searchAddons.get(terminal);
  if (existing) return existing;
  const loading = import("@xterm/addon-search").then((module) => {
    const addon = new module.SearchAddon({ highlightLimit: TERMINAL_FIND_HIGHLIGHT_LIMIT });
    terminal.loadAddon(addon);
    return addon;
  });
  searchAddons.set(terminal, loading);
  // A failed load (a chunk that did not arrive) is tried again on the next open.
  loading.catch(() => searchAddons.delete(terminal));
  return loading;
}

/**
 * Cmd+F on macOS, Ctrl+Shift+F everywhere. Plain Ctrl+F stays with the shell,
 * where it moves the cursor forward or pages down.
 */
export function isTerminalFindShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
): boolean {
  if (event.key.toLowerCase() !== "f" || event.altKey) return false;
  return event.metaKey ? !event.ctrlKey && !event.shiftKey : event.ctrlKey && event.shiftKey;
}

export function terminalFindResultLabel(query: string, results: TerminalFindResults): string {
  if (!query) return "";
  if (results.count === 0) return "No results";
  const total =
    results.count >= TERMINAL_FIND_HIGHLIGHT_LIMIT
      ? `${TERMINAL_FIND_HIGHLIGHT_LIMIT}+`
      : `${results.count}`;
  return results.index >= 0 ? `${results.index + 1} of ${total}` : total;
}

/**
 * Find in a terminal's scrollback. The add-on loads on the first open. While
 * the terminal is hidden the search is dropped, because the add-on searches
 * again after every write, and it is run again when the terminal is shown.
 */
export function useTerminalFind(terminal: Terminal, isActive: boolean) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<TerminalFindResults>(NO_RESULTS);
  const [addon, setAddon] = useState<SearchAddon | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const searching = isActive && isOpen;

  const open = useCallback(() => {
    setIsOpen(true);
    // Already open: take focus back and select the query, as the chat bar does.
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const retry = useCallback(() => {
    setLoadFailed(false);
    setAttempt((value) => value + 1);
    inputRef.current?.focus();
  }, []);

  const close = useCallback(() => {
    setIsOpen(false);
    terminal.focus();
  }, [terminal]);

  // On opening only: showing the tab again leaves focus where the tab puts it.
  useEffect(() => {
    if (!isOpen) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [isOpen]);

  useEffect(() => {
    if (!searching) return;
    let cancelled = false;
    let subscription: { dispose: () => void } | null = null;
    let loaded: SearchAddon | null = null;
    void (async () => {
      try {
        const next = await searchAddonFor(terminal);
        if (cancelled) return;
        loaded = next;
        subscription = next.onDidChangeResults(({ resultIndex, resultCount }) =>
          setResults({ index: resultIndex, count: resultCount }),
        );
        setAddon(next);
      } catch (error) {
        if (cancelled) return;
        setLoadFailed(true);
        log.error("find.load-failed", { error: formatLogError(error) });
      }
    })();
    return () => {
      cancelled = true;
      subscription?.dispose();
      loaded?.clearDecorations();
      setLoadFailed(false);
      setAddon(null);
      setResults(NO_RESULTS);
    };
  }, [searching, terminal, attempt]);

  // Backwards from the end, so the newest output is found first.
  useEffect(() => {
    addon?.findPrevious(query, { ...SEARCH_OPTIONS, incremental: true });
  }, [addon, query]);

  const move = useCallback(
    (direction: "next" | "previous") => {
      if (!addon || !query) return;
      if (direction === "next") addon.findNext(query, SEARCH_OPTIONS);
      else addon.findPrevious(query, SEARCH_OPTIONS);
    },
    [addon, query],
  );

  const onQueryChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setQuery(event.target.value);
    if (!event.target.value) setResults(NO_RESULTS);
  }, []);

  const onInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        move(event.shiftKey ? "next" : "previous");
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (isTerminalFindShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        inputRef.current?.select();
      }
    },
    [close, move],
  );

  return {
    open,
    isOpen: searching,
    bar: {
      inputRef,
      query,
      resultLabel: addon ? terminalFindResultLabel(query, results) : "",
      onRetry: loadFailed ? retry : undefined,
      canMove: results.count > 0,
      onQueryChange,
      onInputKeyDown,
      onPrevious: () => move("previous"),
      onNext: () => move("next"),
      onClose: close,
    },
  };
}
