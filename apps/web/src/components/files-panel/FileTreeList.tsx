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
/** What is drawn before the pane has been measured. */
const INITIAL_SPAN: FileTreeSpan = { top: 0, bottom: 1_000 };
/** Outside a `ScrollArea` nothing says which rows are in view, so all are drawn. */
const WHOLE_LIST: FileTreeSpan = { top: -Infinity, bottom: Infinity };

const PATH_ATTRIBUTE = "data-file-tree-path";
const NOTICE_ATTRIBUTE = "data-file-tree-notice";

function rootFontSize(): number {
  const size = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return size > 0 ? size : 16;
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
  /** Scrolls this row into view once it is listed, then calls `onRevealed`. */
  revealPath?: string | null;
  onRevealed?: () => void;
}

/**
 * The tree's rows. Only those in or near the view of the surrounding
 * `ScrollArea` are drawn; gaps of the same height stand in for the others, so
 * the scrollbar is that of the whole list. Rows the user is working with stay
 * drawn wherever the view is: the focused one with its neighbours (Tab moves
 * to them), the one last pressed (a drag or its menu) and the selected one.
 */
export function FileTreeList({
  nodes,
  selectedPath = null,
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
  const [pressedPath, setPressedPath] = useState<string | null>(null);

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

  /** The rows to keep, and the folders that hold them. */
  const kept = useMemo(() => {
    const rows = new Set<string>();
    for (const path of [pressedPath, selectedPath]) if (path) rows.add(path);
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
  }, [layout, focusedPath, pressedPath, selectedPath]);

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
    const paneBox = pane.getBoundingClientRect();
    // Not laid out, for example in a hidden tab: keep what is drawn.
    if (paneBox.height === 0) return;
    setRem(rootFontSize());
    setNoticeHeights((current) => {
      let next: Map<string, number> | null = null;
      for (const notice of list.querySelectorAll(`[${NOTICE_ATTRIBUTE}]`)) {
        const path = notice.getAttribute(NOTICE_ATTRIBUTE)!;
        const { height } = notice.getBoundingClientRect();
        if (height > 0 && current.get(path) !== height) {
          next ??= new Map(current);
          next.set(path, height);
        }
      }
      return next ?? current;
    });
    const top = paneBox.top - list.getBoundingClientRect().top;
    const visible = { top, bottom: top + paneBox.height };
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
      const visibleTop = () => pane.getBoundingClientRect().top - list.getBoundingClientRect().top;
      // Rows that come or go above the view must not move what is in it. The
      // browser's own scroll anchoring cannot see rows that are not drawn, so
      // the view turns it off and this stands in for it.
      const visible = visibleRef.current;
      if (previous !== layout && visible && visible.top > 0) {
        const shift = visibleRowShift(previous, layout, visible);
        if (shift !== 0) pane.scrollTop += visible.top + shift - visibleTop();
      }
      const revealed = revealPath === null ? undefined : layout.byPath.get(revealPath);
      if (revealed) {
        const top = visibleTop();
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
      onPointerDownCapture={(event) => setPressedPath((current) => rowPath(event) ?? current)}
    >
      {drawRows(layout.rows)}
    </div>
  );
}
