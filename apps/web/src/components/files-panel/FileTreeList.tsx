import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { flushSync } from "react-dom";
import type { FileNode } from "@/lib/backend";
import { rootCssZoom } from "@/lib/root-zoom";
import { useFilesPanelStore } from "@/stores/filesPanelStore";
import { FileTreeNode, fileTreeIndent, type FileTreeRowActions } from "./FileTreeNode";
import {
  FILE_TREE_NOTICE_REM,
  FILE_TREE_ROW_REM,
  layoutFileTree,
  overlapsSpan,
  visibleRowShift,
  type FileTreeRow,
  type FileTreeSpan,
  type FolderNotice,
} from "./file-tree-layout";

/** Rows drawn beyond each edge of the view, and how few may be left before more are. */
const OVERSCAN_ROWS = 15;
const MIN_OVERSCAN_ROWS = 5;
/** A root folder listing at most this many entries keeps all their rows drawn. */
const MAX_KEPT_TOP_LEVEL_ROWS = 50;
/** Measured heights closer than this are the same; dividing by the zoom leaves noise. */
const SAME_HEIGHT_PX = 0.1;
/** What is drawn before the pane has been measured. */
const INITIAL_SPAN: FileTreeSpan = { top: 0, bottom: 1_000 };
/** Outside a `ScrollArea` nothing says which rows are in view, so all are drawn. */
const WHOLE_LIST: FileTreeSpan = { top: -Infinity, bottom: Infinity };

const PATH_ATTRIBUTE = "data-file-tree-path";
const NOTICE_ATTRIBUTE = "data-file-tree-notice";
/** What takes the focus for a moment and gives it back to the row it opened from. */
const OVERLAY_SELECTOR = '[role="menu"], [role="dialog"], [role="alertdialog"]';
const NO_PATHS: readonly string[] = [];

function rootFontSize(): number {
  const size = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return size > 0 ? size : 16;
}

/** How far the top of the pane is below the top of the list, in the layout's pixels. */
function paneOffset(pane: HTMLElement, list: HTMLElement): number {
  return (pane.getBoundingClientRect().top - list.getBoundingClientRect().top) / rootCssZoom();
}

/** Whether `drawn` still holds enough rows around `visible`, and not far too many. */
function drawnSpanFits(drawn: FileTreeSpan, visible: FileTreeSpan, rowHeight: number): boolean {
  const margin = MIN_OVERSCAN_ROWS * rowHeight;
  const most = visible.bottom - visible.top + 2 * OVERSCAN_ROWS * rowHeight;
  return (
    (drawn.top <= 0 || drawn.top <= visible.top - margin) &&
    drawn.bottom >= visible.bottom + margin &&
    drawn.bottom - drawn.top <= most + 1
  );
}

/** Stands in for rows that are not drawn. */
function Gap({ height }: { height: number }) {
  return <div aria-hidden="true" data-file-tree-gap="" style={{ height }} />;
}

function FolderNoticeRow({
  path,
  depth,
  notice,
}: {
  path: string;
  depth: number;
  notice: FolderNotice;
}) {
  const retryFolderLoad = useFilesPanelStore((state) => state.retryFolderLoad);
  return (
    <p
      {...{ [NOTICE_ATTRIBUTE]: path }}
      className="py-1 pr-2 text-xs text-muted-foreground"
      style={{ paddingLeft: fileTreeIndent(depth) + 12 }}
    >
      {notice === "loading" ? (
        "Loading folder…"
      ) : notice === "failed" ? (
        <>
          <span role="status">Could not load folder.</span>{" "}
          <button
            type="button"
            aria-label={`Retry loading ${path}`}
            className="rounded text-foreground underline underline-offset-2 hover:text-primary focus-hairline focus-hairline-outset"
            onClick={() => retryFolderLoad(path)}
          >
            Retry
          </button>
        </>
      ) : (
        "Some folder contents are not shown."
      )}
    </p>
  );
}

interface FileTreeListProps extends FileTreeRowActions {
  nodes: FileNode[];
  /** Kept in the page wherever the view is, so it can be focused or scrolled to. */
  selectedPath?: string | null;
  /** The files open in tabs, kept in the page like the selected one. */
  openPaths?: readonly string[];
  /** Scrolls this row into view once it is listed, then calls `onRevealed`. */
  revealPath?: string | null;
  onRevealed?: () => void;
}

/**
 * The tree's rows. Only those in or near the view of the surrounding
 * `ScrollArea` are drawn; gaps of the same height stand in for the others, so
 * the scrollbar is that of the whole list. Some rows stay drawn wherever the
 * view is:
 *
 * - the focused one with its neighbours, which Tab moves to;
 * - the one being dragged or showing its menu, until that ends;
 * - the selected one and the files open in tabs;
 * - the first and last, where Tab enters the list from outside;
 * - the top level when it is short, so a folder below a long open one can be
 *   reached without scrolling past it.
 */
export function FileTreeList({
  nodes,
  selectedPath = null,
  openPaths = NO_PATHS,
  revealPath = null,
  onRevealed,
  ...actions
}: FileTreeListProps) {
  const expandedFolders = useFilesPanelStore((state) => state.expandedFolders);
  const loadingFolders = useFilesPanelStore((state) => state.loadingFolders);
  const failedFolders = useFilesPanelStore((state) => state.failedFolders);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const [rem, setRem] = useState(rootFontSize);
  const [noticeHeights, setNoticeHeights] = useState<ReadonlyMap<string, number>>(new Map());
  const [drawn, setDrawn] = useState(INITIAL_SPAN);
  const [focusedPath, setFocusedPath] = useState<string | null>(null);
  /** The row being dragged or showing its menu. */
  const [heldPath, setHeldPath] = useState<string | null>(null);

  const rowHeight = rem * FILE_TREE_ROW_REM;
  const layout = useMemo(
    () =>
      layoutFileTree(
        nodes,
        { expandedFolders, loadingFolders, failedFolders },
        { rowHeight, noticeHeight: rem * FILE_TREE_NOTICE_REM, noticeHeights },
      ),
    [nodes, expandedFolders, loadingFolders, failedFolders, rowHeight, rem, noticeHeights],
  );

  // A held row that is no longer listed took its drag or menu with it, and
  // the browser sends no `dragend` for it.
  if (heldPath !== null && !layout.byPath.has(heldPath)) setHeldPath(null);
  const onMenuOpenChange = useCallback(
    (path: string, open: boolean) =>
      setHeldPath((current) => (open ? path : current === path ? null : current)),
    [],
  );

  /** The rows to keep, and the folders that hold them. */
  const kept = useMemo(() => {
    const rows = new Set<string>(openPaths);
    for (const path of [heldPath, selectedPath]) if (path) rows.add(path);
    const ends = [layout.order[0], layout.order.at(-1)];
    const topLevel = layout.rows.length <= MAX_KEPT_TOP_LEVEL_ROWS ? layout.rows : [];
    for (const row of [...ends, ...topLevel]) if (row) rows.add(row.item.path);
    const focused = focusedPath === null ? undefined : layout.byPath.get(focusedPath);
    if (focused) {
      for (const row of layout.order.slice(Math.max(0, focused.index - 1), focused.index + 2)) {
        rows.add(row.item.path);
      }
    }
    const branches = new Set<string>();
    for (const path of rows) {
      for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
        branches.add(path.slice(0, end));
      }
    }
    return { rows, branches };
  }, [layout, focusedPath, heldPath, selectedPath, openPaths]);

  /** The part of the list in view when it was last measured. */
  const visibleRef = useRef<FileTreeSpan | null>(null);
  const measure = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const pane = list.closest<HTMLElement>("[data-scroll-viewport]");
    if (!pane) {
      setDrawn(WHOLE_LIST);
      return;
    }
    // Rectangles include the app's zoom; row positions and `scrollTop` do not.
    const zoom = rootCssZoom();
    const paneHeight = pane.getBoundingClientRect().height / zoom;
    // Not laid out, for example in a hidden tab: keep what is drawn.
    if (paneHeight === 0) return;
    setRem(rootFontSize());
    setNoticeHeights((current) => {
      let next: Map<string, number> | null = null;
      for (const notice of list.querySelectorAll(`[${NOTICE_ATTRIBUTE}]`)) {
        const path = notice.getAttribute(NOTICE_ATTRIBUTE)!;
        const height = notice.getBoundingClientRect().height / zoom;
        if (height > 0 && Math.abs((current.get(path) ?? 0) - height) > SAME_HEIGHT_PX) {
          next ??= new Map(current);
          next.set(path, height);
        }
      }
      return next ?? current;
    });
    const top = paneOffset(pane, list);
    const visible = { top, bottom: top + paneHeight };
    visibleRef.current = visible;
    const overscan = OVERSCAN_ROWS * rowHeight;
    setDrawn((current) =>
      drawnSpanFits(current, visible, rowHeight)
        ? current
        : { top: visible.top - overscan, bottom: visible.bottom + overscan },
    );
  }, [rowHeight]);

  const layoutRef = useRef(layout);
  useLayoutEffect(() => {
    const previous = layoutRef.current;
    layoutRef.current = layout;
    const list = listRef.current;
    const pane = list?.closest<HTMLElement>("[data-scroll-viewport]");
    if (list && pane && pane.clientHeight > 0) {
      // Rows that come or go above the view must not move what is in it. The
      // browser's own scroll anchoring cannot see rows that are not drawn, so
      // the view turns it off and this stands in for it.
      const visible = visibleRef.current;
      if (previous !== layout && visible && visible.top > 0) {
        const shift = visibleRowShift(previous, layout, visible);
        if (shift !== 0) pane.scrollTop += visible.top + shift - paneOffset(pane, list);
      }
      const revealed = revealPath === null ? undefined : layout.byPath.get(revealPath);
      if (revealed) {
        const top = paneOffset(pane, list);
        const below = revealed.top + layout.rowHeight - (top + pane.clientHeight);
        if (revealed.top < top) pane.scrollTop += revealed.top - top;
        else if (below > 0) pane.scrollTop += below;
        onRevealed?.();
      }
    }
    measure();
  }, [layout, drawn, kept, measure, revealPath, onRevealed]);

  useEffect(() => {
    const list = listRef.current;
    const pane = list?.closest<HTMLElement>("[data-scroll-viewport]");
    if (!list || !pane) return;
    // Drawn before the frame that shows the new position, so no gap is seen.
    const onScroll = () => flushSync(measure);
    pane.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(() => measure());
    observer.observe(pane);
    observer.observe(list);
    return () => {
      pane.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [measure]);

  /** The row an event came from; `null` from a menu, which is drawn elsewhere. */
  const rowPath = (event: SyntheticEvent) =>
    event.target instanceof Element
      ? (event.target.closest(`[${PATH_ATTRIBUTE}]`)?.getAttribute(PATH_ATTRIBUTE) ?? null)
      : null;

  const drawRows = (rows: FileTreeRow[]): ReactNode[] => {
    const elements: ReactNode[] = [];
    let gap = 0;
    // Keyed by the row before it: a row never changes places with a gap, which
    // would take it out of the page for a moment and lose its focus.
    let gapKey = "gap";
    const closeGap = () => {
      if (gap > 0) elements.push(<Gap key={gapKey} height={gap} />);
      gap = 0;
    };
    rows.forEach((row, position) => {
      const { item } = row;
      if (!overlapsSpan(row.top, row.height, drawn) && !kept.branches.has(item.path)) {
        gap += row.height;
        return;
      }
      closeGap();
      gapKey = `gap:${item.path}`;
      const isKept = kept.rows.has(item.path);
      const contentsId =
        row.children === null
          ? undefined
          : `${listId}${item.path.replace(/[\s%]/g, (character) => `%${character.charCodeAt(0)}`)}`;
      elements.push(
        <div
          key={`row:${item.path}`}
          role="listitem"
          aria-setsize={rows.length}
          aria-posinset={position + 1}
          {...{ [PATH_ATTRIBUTE]: item.path }}
        >
          {isKept || overlapsSpan(row.top, rowHeight, drawn) ? (
            <FileTreeNode
              {...actions}
              item={item}
              depth={row.depth}
              isExpanded={row.children !== null}
              contentsId={contentsId}
              onMenuOpenChange={onMenuOpenChange}
            />
          ) : (
            <Gap height={rowHeight} />
          )}
          {row.children && (
            <div id={contentsId}>
              {row.notice &&
                (isKept || overlapsSpan(row.top + rowHeight, row.noticeHeight, drawn) ? (
                  <FolderNoticeRow path={item.path} depth={row.depth} notice={row.notice} />
                ) : (
                  <Gap height={row.noticeHeight} />
                ))}
              {row.children.length > 0 && (
                <div role="list" aria-label={item.name}>
                  {drawRows(row.children)}
                </div>
              )}
            </div>
          )}
        </div>,
      );
    });
    closeGap();
    return elements;
  };

  return (
    <div
      ref={listRef}
      role="list"
      aria-label="Files"
      onFocus={(event) => setFocusedPath((current) => rowPath(event) ?? current)}
      onBlur={(event) => {
        // A menu is drawn outside the list, but its events arrive here too.
        if (!event.currentTarget.contains(event.target)) return;
        const next = event.relatedTarget;
        if (event.currentTarget.contains(next)) return;
        if (next instanceof Element && next.closest(OVERLAY_SELECTOR)) return;
        // Still the active element: the whole window lost the focus, for now.
        if (document.activeElement === event.target) return;
        setFocusedPath(null);
      }}
      onDragStart={(event) => {
        if (!event.defaultPrevented) setHeldPath(rowPath(event));
      }}
      onDragEnd={() => setHeldPath(null)}
    >
      {drawRows(layout.rows)}
    </div>
  );
}
