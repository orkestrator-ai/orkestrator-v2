import { Fragment, memo, useMemo, type ReactNode } from "react";
import type {
  ChangeDiffFileBody,
  ChangeDiffHunk,
  ChangeDiffLine,
} from "@orkestrator/protocol/change-resources";
import { changeReason } from "@/lib/changes/labels";
import { cn } from "@/lib/utils";

/**
 * Renders backend-prepared hunks. Unified mode shows the rows as given;
 * split mode pairs each run of removals with the following run of additions
 * for side-by-side display. Both are layouts of the same rows — no diff is
 * computed in the client.
 *
 * A host can annotate the rows (`annotations`): a control beside each line
 * and hunk header, and content after them, such as review comments. Without
 * it the view is read-only. Rows are memoised on each callback separately, so
 * a host keeps every callback's identity until what it renders changes.
 * A viewer that navigates between hunks passes `positionOffset` (each hunk
 * header then carries `data-hunk-position`, its place in the viewer's order),
 * the selected `activeHunkIndex`, and optional per-hunk actions.
 */

export interface ChangeHunksAnnotations {
  /** A control for one line, shown in the row's gutter. */
  lineAction?: (hunkIndex: number, line: ChangeDiffLine) => ReactNode;
  /** Content after a row; in split view one row carries up to two lines. */
  afterLines?: (hunkIndex: number, lines: readonly ChangeDiffLine[]) => ReactNode;
  /** A control on a hunk header. */
  hunkAction?: (hunkIndex: number) => ReactNode;
  /** Content after a hunk header. */
  afterHeader?: (hunkIndex: number) => ReactNode;
}

type SplitRow = { left: ChangeDiffLine | null; right: ChangeDiffLine | null };

function splitRows(hunk: ChangeDiffHunk): SplitRow[] {
  const rows: SplitRow[] = [];
  let removes: ChangeDiffLine[] = [];
  let adds: ChangeDiffLine[] = [];
  const flush = () => {
    const length = Math.max(removes.length, adds.length);
    for (let index = 0; index < length; index++)
      rows.push({ left: removes[index] ?? null, right: adds[index] ?? null });
    removes = [];
    adds = [];
  };
  for (const line of hunk.lines) {
    if (line.type === "remove") {
      if (adds.length > 0) flush();
      removes.push(line);
    } else if (line.type === "add") adds.push(line);
    else if (line.type === "no-newline") {
      // Attach the marker to whichever side it follows.
      if (adds.length > 0) adds.push(line);
      else if (removes.length > 0) removes.push(line);
      else rows.push({ left: line, right: line });
    } else {
      flush();
      rows.push({ left: line, right: line });
    }
  }
  flush();
  return rows;
}

function lineClass(line: ChangeDiffLine | null): string {
  if (!line) return "bg-muted/20";
  return cn(
    line.type === "add" && "bg-success/20 text-success",
    line.type === "remove" && "bg-failure/20 text-failure",
    line.type === "context" && "text-foreground/60",
    line.type === "no-newline" && "text-muted-foreground italic",
  );
}

function lineText(line: ChangeDiffLine | null): string {
  if (!line) return "";
  if (line.type === "no-newline") return "\\ No newline at end of file";
  const prefix = line.type === "add" ? "+" : line.type === "remove" ? "-" : " ";
  return `${prefix}${line.text}`;
}

export interface HunkNavigationProps {
  /** Navigation position of this file's first hunk; enables `data-hunk-position`. */
  positionOffset?: number;
  /** The hunk (index within this file) navigation has selected. */
  activeHunkIndex?: number | null;
  /** A hunk header was clicked. */
  onSelectHunk?: (hunkIndex: number) => void;
  /** Controls shown at the end of a hunk's header (stage, unstage). */
  renderHunkActions?: (hunk: ChangeDiffHunk, hunkIndex: number) => ReactNode;
}

type HunkRowProps = Omit<HunkNavigationProps, "activeHunkIndex"> &
  ChangeHunksAnnotations & {
    hunkIndex: number;
    /** Whether navigation has selected this hunk; a boolean so only the hunks it moves between re-render. */
    active: boolean;
    gutterPadding: string;
  };

/*
 * The hunk header, hunk and line components are memoised: hunk navigation
 * changes only the `active` flag of the hunk it leaves and the one it reaches,
 * so the other hunks and every hunk body keep their rendered output.
 *
 * The annotation callbacks travel as separate props and are called inside the
 * row that shows their result, never in a parent that hands the row a freshly
 * built element. A host that keeps `lineAction` and `hunkAction` stable can
 * therefore change what follows a row (`afterLines`, `afterHeader`, such as a
 * new review comment) without re-rendering any line or header.
 */
const HunkHeader = memo(function HunkHeader({
  hunk,
  hunkIndex,
  positionOffset,
  active,
  onSelectHunk,
  renderHunkActions,
  hunkAction,
}: Omit<HunkNavigationProps, "activeHunkIndex"> & {
  hunk: ChangeDiffHunk;
  hunkIndex: number;
  active: boolean;
  hunkAction?: ChangeHunksAnnotations["hunkAction"];
}) {
  const actions = renderHunkActions?.(hunk, hunkIndex);
  const commentAction = hunkAction?.(hunkIndex);
  return (
    <div
      data-testid="change-hunk-header"
      data-hunk-position={positionOffset !== undefined ? positionOffset + hunkIndex : undefined}
      aria-current={active ? "location" : undefined}
      onClick={onSelectHunk ? () => onSelectHunk(hunkIndex) : undefined}
      className={cn(
        "flex scroll-mt-1 items-center gap-2 bg-blue-500/10 py-0.5",
        commentAction ? "group/diff-line relative pl-7 pr-3" : "px-3",
        active && "bg-blue-500/20 ring-1 ring-inset ring-primary/60",
        onSelectHunk && "cursor-pointer",
      )}
    >
      {commentAction && <span onClick={(event) => event.stopPropagation()}>{commentAction}</span>}
      <span className="min-w-0 flex-1 truncate text-blue-400">{hunk.header}</span>
      {actions && (
        <span
          className="flex shrink-0 items-center gap-1 font-sans"
          onClick={(event) => event.stopPropagation()}
        >
          {actions}
        </span>
      )}
    </div>
  );
});

type LineAnnotationProps = {
  hunkIndex: number;
  gutterPadding: string;
  lineAction?: ChangeHunksAnnotations["lineAction"];
};

const UnifiedLine = memo(function UnifiedLine({
  line,
  hunkIndex,
  gutterPadding,
  lineAction,
}: LineAnnotationProps & { line: ChangeDiffLine }) {
  return (
    <div
      className={cn(
        "group/diff-line relative py-0.5 whitespace-pre-wrap break-all",
        gutterPadding,
        lineClass(line),
      )}
    >
      {lineAction?.(hunkIndex, line)}
      {lineText(line)}
    </div>
  );
});

type HunkBodyAnnotationProps = LineAnnotationProps &
  Pick<ChangeHunksAnnotations, "afterLines" | "afterHeader">;

const UnifiedHunkBody = memo(function UnifiedHunkBody({
  lines,
  hunkIndex,
  gutterPadding,
  lineAction,
  afterLines,
  afterHeader,
}: HunkBodyAnnotationProps & { lines: readonly ChangeDiffLine[] }) {
  return (
    <>
      {afterHeader?.(hunkIndex)}
      {lines.map((line, index) => (
        <Fragment key={index}>
          <UnifiedLine
            line={line}
            hunkIndex={hunkIndex}
            gutterPadding={gutterPadding}
            lineAction={lineAction}
          />
          {afterLines?.(hunkIndex, [line])}
        </Fragment>
      ))}
    </>
  );
});

const UnifiedHunk = memo(function UnifiedHunk({
  hunk,
  hunkIndex,
  gutterPadding,
  lineAction,
  afterLines,
  hunkAction,
  afterHeader,
  ...header
}: HunkRowProps & { hunk: ChangeDiffHunk }) {
  return (
    <>
      <HunkHeader hunk={hunk} hunkIndex={hunkIndex} {...header} hunkAction={hunkAction} />
      <UnifiedHunkBody
        lines={hunk.lines}
        hunkIndex={hunkIndex}
        gutterPadding={gutterPadding}
        lineAction={lineAction}
        afterLines={afterLines}
        afterHeader={afterHeader}
      />
    </>
  );
});

/** The lines a split row shows: a context row carries one line on both sides. */
function splitRowSides(row: SplitRow): {
  left: ChangeDiffLine | null;
  right: ChangeDiffLine | null;
} {
  return {
    left: row.left?.type === "add" ? null : row.left,
    right: row.right?.type === "remove" ? null : row.right,
  };
}

const SplitLine = memo(function SplitLine({
  row,
  hunkIndex,
  gutterPadding,
  lineAction,
}: LineAnnotationProps & { row: SplitRow }) {
  const { left, right } = splitRowSides(row);
  return (
    <div className="grid grid-cols-2">
      <div
        className={cn(
          "group/diff-line relative py-0.5 whitespace-pre-wrap break-all border-r border-border/30",
          gutterPadding,
          lineClass(row.left),
        )}
      >
        {left && left !== right ? lineAction?.(hunkIndex, left) : undefined}
        {left ? lineText(left) : ""}
      </div>
      <div
        className={cn(
          "group/diff-line relative py-0.5 whitespace-pre-wrap break-all",
          gutterPadding,
          lineClass(row.right),
        )}
      >
        {right ? lineAction?.(hunkIndex, right) : undefined}
        {right ? lineText(right) : ""}
      </div>
    </div>
  );
});

const SplitHunkBody = memo(function SplitHunkBody({
  rows,
  hunkIndex,
  gutterPadding,
  lineAction,
  afterLines,
  afterHeader,
}: HunkBodyAnnotationProps & { rows: readonly SplitRow[] }) {
  return (
    <>
      {afterHeader?.(hunkIndex)}
      {rows.map((row, index) => {
        const { left, right } = splitRowSides(row);
        // A context row shows one line on both sides; it is one line.
        const rowLines =
          left && right && left === right
            ? [left]
            : [left, right].filter((line): line is ChangeDiffLine => line !== null);
        return (
          <Fragment key={index}>
            <SplitLine
              row={row}
              hunkIndex={hunkIndex}
              gutterPadding={gutterPadding}
              lineAction={lineAction}
            />
            {afterLines?.(hunkIndex, rowLines)}
          </Fragment>
        );
      })}
    </>
  );
});

const SplitHunk = memo(function SplitHunk({
  hunk,
  rows,
  hunkIndex,
  gutterPadding,
  lineAction,
  afterLines,
  hunkAction,
  afterHeader,
  ...header
}: HunkRowProps & { hunk: ChangeDiffHunk; rows: readonly SplitRow[] }) {
  return (
    <>
      <HunkHeader hunk={hunk} hunkIndex={hunkIndex} {...header} hunkAction={hunkAction} />
      <SplitHunkBody
        rows={rows}
        hunkIndex={hunkIndex}
        gutterPadding={gutterPadding}
        lineAction={lineAction}
        afterLines={afterLines}
        afterHeader={afterHeader}
      />
    </>
  );
});

export function ChangeHunksView({
  file,
  mode = "unified",
  maxHeightClass = "max-h-64",
  annotations,
  activeHunkIndex,
  ...navigation
}: {
  file: ChangeDiffFileBody;
  mode?: "unified" | "split";
  maxHeightClass?: string;
  annotations?: ChangeHunksAnnotations;
} & HunkNavigationProps) {
  // Annotated rows leave a gutter for the line control.
  const gutterPadding = annotations?.lineAction ? "pl-7 pr-3" : "px-3";
  // Spread as separate props so each memoised row compares the callbacks it uses.
  const rowAnnotations: ChangeHunksAnnotations = {
    lineAction: annotations?.lineAction,
    afterLines: annotations?.afterLines,
    hunkAction: annotations?.hunkAction,
    afterHeader: annotations?.afterHeader,
  };
  const split = useMemo(
    () => (mode === "split" ? file.hunks.map(splitRows) : null),
    [file.hunks, mode],
  );
  const note =
    file.bodyAvailability !== "available"
      ? changeReason(file.reasonKey ?? `changes.body.${file.bodyAvailability}`)
      : file.reasonKey
        ? changeReason(file.reasonKey)
        : null;
  return (
    <div data-testid="change-hunks" className={cn("overflow-auto", maxHeightClass)}>
      {note && (
        <div role="note" className="px-3 py-1.5 text-xs text-muted-foreground">
          {note}
        </div>
      )}
      {file.hunks.length === 0 && !note && (
        <div className="px-3 py-1.5 text-xs text-muted-foreground">No textual changes.</div>
      )}
      {mode === "unified" || !split ? (
        <pre className="text-xs font-mono">
          {file.hunks.map((hunk, hunkIndex) => (
            <UnifiedHunk
              key={hunkIndex}
              hunk={hunk}
              hunkIndex={hunkIndex}
              active={activeHunkIndex === hunkIndex}
              {...navigation}
              {...rowAnnotations}
              gutterPadding={gutterPadding}
            />
          ))}
        </pre>
      ) : (
        <div className="text-xs font-mono">
          {split.map((rows, hunkIndex) => (
            <SplitHunk
              key={hunkIndex}
              hunk={file.hunks[hunkIndex]!}
              rows={rows}
              hunkIndex={hunkIndex}
              active={activeHunkIndex === hunkIndex}
              {...navigation}
              {...rowAnnotations}
              gutterPadding={gutterPadding}
            />
          ))}
        </div>
      )}
      {file.truncated && (
        <div role="note" className="px-3 py-1.5 text-xs text-muted-foreground">
          The rendered body stops here; the counts above cover the whole change.
        </div>
      )}
    </div>
  );
}
