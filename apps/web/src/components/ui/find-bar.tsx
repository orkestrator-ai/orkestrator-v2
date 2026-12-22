import type { ChangeEvent, KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface FindBarProps {
  inputRef: RefObject<HTMLInputElement | null>;
  /** Names the search region, for example "Find in agent chat". */
  label: string;
  /** The input's placeholder and accessible name. */
  inputLabel: string;
  query: string;
  /** What the count reads: "2 of 14", "No results", or empty while unknown. */
  resultLabel: string;
  /** Whether previous and next have anything to move to. */
  canMove: boolean;
  onQueryChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onInputKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
  onRetry?: () => void;
  /** Which way Enter moves; Shift+Enter moves the other way. */
  enterMoves?: "next" | "previous";
}

/** The find overlay chats and terminals share. Its owner does the searching. */
export function FindBar({
  inputRef,
  label,
  inputLabel,
  query,
  resultLabel,
  canMove,
  onQueryChange,
  onInputKeyDown,
  onPrevious,
  onNext,
  onClose,
  onRetry,
  enterMoves = "next",
}: FindBarProps) {
  const nextKeys = enterMoves === "next" ? "Enter" : "Shift+Enter";
  const previousKeys = enterMoves === "next" ? "Shift+Enter" : "Enter";
  return (
    <div
      role="search"
      aria-label={label}
      className="absolute top-2 right-2 z-30 flex h-10 w-[min(22rem,calc(100%-1rem))] items-center gap-1 rounded-lg border border-border bg-popover/95 p-1 shadow-xl backdrop-blur-sm has-[>input:focus-visible]:focus-hairline-frame"
    >
      <Search className="ml-1.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <Input
        ref={inputRef}
        value={query}
        onChange={onQueryChange}
        onKeyDown={onInputKeyDown}
        placeholder={inputLabel}
        aria-label={inputLabel}
        autoComplete="off"
        spellCheck={false}
        className="h-8 min-w-0 flex-1 border-0 px-1.5 text-sm shadow-none focus-visible:outline-none"
      />
      {onRetry ? (
        <>
          <span role="alert" className="shrink-0 text-xs text-destructive">
            Find unavailable
          </span>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </>
      ) : (
        <>
          <span
            aria-live="polite"
            className="min-w-[4.5rem] shrink-0 text-right text-[11px] tabular-nums text-muted-foreground"
          >
            {resultLabel}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onPrevious}
            disabled={!canMove}
            aria-label="Previous match"
            title={`Previous match (${previousKeys})`}
            className="h-7 w-7"
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onNext}
            disabled={!canMove}
            aria-label="Next match"
            title={`Next match (${nextKeys})`}
            className="h-7 w-7"
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </Button>
        </>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        onClick={onClose}
        aria-label="Close find"
        title="Close (Escape)"
        className="h-7 w-7"
      >
        <X className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}
