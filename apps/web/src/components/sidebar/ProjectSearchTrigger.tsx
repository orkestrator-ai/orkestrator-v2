import { useMemo, type Ref } from "react";
import { Search } from "lucide-react";
import { cn } from "@/lib/utils";

/** The open-search shortcut accepts either modifier; label it the way the platform does. */
export function searchShortcutLabel(): string {
  if (typeof navigator === "undefined") return "Ctrl K";
  const platform = navigator.platform || navigator.userAgent;
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? "⌘K" : "Ctrl K";
}

/** The sidebar header box the search trigger (and, once loaded, its palette) sits in. */
export function projectSearchBarClassName(iconOnly: boolean): string {
  return cn("flex min-w-0 items-center", iconOnly ? "w-8 shrink-0 md:w-7" : "@container flex-1");
}

/**
 * The sidebar's search field. It only opens the palette, so it is shared by
 * the palette itself and by the light launcher the shell loads before the
 * palette's code (plan item 2003).
 */
export function ProjectSearchTrigger({
  iconOnly,
  onClick,
  onPointerEnter,
  onFocus,
  onPointerDown,
  ref,
}: {
  iconOnly: boolean;
  onClick: () => void;
  /** Intent handlers: the light launcher starts fetching the palette's code. */
  onPointerEnter?: () => void;
  onFocus?: () => void;
  onPointerDown?: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  const shortcutLabel = useMemo(() => searchShortcutLabel(), []);
  return (
    <button
      ref={ref}
      type="button"
      data-testid="project-search-trigger"
      aria-label="Search projects and environments"
      aria-keyshortcuts="Meta+K Control+K"
      onClick={onClick}
      onPointerEnter={onPointerEnter}
      onFocus={onFocus}
      onPointerDown={onPointerDown}
      className={cn(
        "flex h-8 w-full min-w-0 items-center rounded-lg text-muted-foreground transition-colors hover:bg-elevated hover:text-foreground md:h-7",
        iconOnly ? "justify-center" : "gap-2 bg-input-surface px-2 text-left text-sm",
      )}
    >
      <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      {iconOnly ? null : (
        <>
          <span className="min-w-0 truncate">Search projects, environments...</span>
          <kbd
            data-testid="project-search-shortcut"
            aria-hidden="true"
            // Shown only once the field has room for the placeholder as well, so
            // a 280px sidebar reads "Search projects, …" rather than "Search proj…".
            className="ml-auto hidden shrink-0 rounded-[5px] border border-border/70 bg-zinc-900 px-1.5 py-px font-sans text-[11px] font-medium text-zinc-300 @[15rem]:inline-block"
          >
            {shortcutLabel}
          </kbd>
        </>
      )}
    </button>
  );
}
