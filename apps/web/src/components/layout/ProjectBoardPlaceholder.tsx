const COLUMNS = [
  { key: "first", cards: ["h-16", "h-24", "h-16"] },
  { key: "second", cards: ["h-24", "h-16"] },
  { key: "third", cards: ["h-16", "h-16", "h-24"] },
  { key: "fourth", cards: ["h-16"] },
] as const;

/**
 * The project board while its code loads (plan item 1001, LZ-4): board
 * columns with a few card outlines, rather than an empty area. A local
 * placeholder; plan item 1005 adds the shared skeleton primitives.
 * Decorative, so the board announces itself when it arrives.
 */
export function ProjectBoardPlaceholder() {
  return (
    <div
      className="session-refresh-shimmer flex h-full w-full gap-3 overflow-hidden p-4"
      data-testid="project-board-placeholder"
      aria-hidden="true"
    >
      {COLUMNS.map((column) => (
        <div
          key={column.key}
          className="flex w-72 min-w-0 shrink-0 flex-col gap-2 rounded-lg border border-border/60 bg-muted-foreground/5 p-2 max-md:w-60"
        >
          <div className="h-2 w-1/3 rounded-full bg-muted-foreground/10" />
          {column.cards.map((height, index) => (
            <div
              key={`${column.key}-${index}`}
              className={`${height} w-full rounded-md border border-border/60 bg-background/60`}
            />
          ))}
        </div>
      ))}
    </div>
  );
}
