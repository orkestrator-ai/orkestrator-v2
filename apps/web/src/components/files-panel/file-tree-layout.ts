import type { FileNode } from "@/lib/backend";

/** Every row of the tree is this tall (`h-7`), a folder's notice about this tall (it can wrap). */
export const FILE_TREE_ROW_REM = 1.75;
export const FILE_TREE_NOTICE_REM = 1.5;

/** Why an open folder's contents are incomplete. */
export type FolderNotice = "loading" | "failed" | "truncated";

/** One row and, for an open folder, everything drawn under it. Lengths are pixels. */
export interface FileTreeRow {
  item: FileNode;
  depth: number;
  /** Position among the drawn rows, top to bottom. */
  index: number;
  /** Distance from the top of the list. */
  top: number;
  /** The row with its notice and its contents. */
  height: number;
  notice: FolderNotice | null;
  noticeHeight: number;
  /** `null` for a file or a closed folder. */
  children: FileTreeRow[] | null;
}

export interface FileTreeLayout {
  rows: FileTreeRow[];
  /** Every row in the order it is drawn, open folders' contents included. */
  order: FileTreeRow[];
  byPath: ReadonlyMap<string, FileTreeRow>;
  rowHeight: number;
}

/** A stretch of the list, in pixels from its top. */
export interface FileTreeSpan {
  top: number;
  bottom: number;
}

export function overlapsSpan(top: number, height: number, span: FileTreeSpan): boolean {
  return top + height > span.top && top < span.bottom;
}

/** Places every row, so the list's length is known without drawing it. */
export function layoutFileTree(
  nodes: readonly FileNode[],
  state: {
    expandedFolders: readonly string[];
    loadingFolders: readonly string[];
    failedFolders: readonly string[];
  },
  sizes: {
    rowHeight: number;
    noticeHeight: number;
    /** Notices that were drawn and turned out another height. */
    noticeHeights: ReadonlyMap<string, number>;
  },
): FileTreeLayout {
  const expanded = new Set(state.expandedFolders);
  const loading = new Set(state.loadingFolders);
  const failed = new Set(state.failedFolders);
  const order: FileTreeRow[] = [];
  const byPath = new Map<string, FileTreeRow>();

  const place = (items: readonly FileNode[], depth: number, start: number): FileTreeRow[] => {
    let top = start;
    return items.map((item) => {
      const isOpen = item.isDirectory && expanded.has(item.path);
      const notice = !isOpen
        ? null
        : loading.has(item.path)
          ? "loading"
          : failed.has(item.path)
            ? "failed"
            : item.truncated
              ? "truncated"
              : null;
      const noticeHeight = notice ? (sizes.noticeHeights.get(item.path) ?? sizes.noticeHeight) : 0;
      const row: FileTreeRow = {
        item,
        depth,
        index: order.length,
        top,
        height: sizes.rowHeight + noticeHeight,
        notice,
        noticeHeight,
        children: null,
      };
      order.push(row);
      byPath.set(item.path, row);
      if (isOpen) {
        row.children = place(item.children ?? [], depth + 1, top + row.height);
        row.height = row.children.reduce((sum, child) => sum + child.height, row.height);
      }
      top += row.height;
      return row;
    });
  };

  return { rows: place(nodes, 0, 0), order, byPath, rowHeight: sizes.rowHeight };
}

/**
 * How far the row at the top of the view moved between two layouts, so the
 * view can follow it when rows above it come or go. When that row is gone, the
 * next one in the view that is still listed stands in for it.
 */
export function visibleRowShift(
  previous: FileTreeLayout,
  next: FileTreeLayout,
  visible: FileTreeSpan,
): number {
  let low = 0;
  let high = previous.order.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (previous.order[middle]!.top <= visible.top) low = middle + 1;
    else high = middle;
  }
  for (let index = Math.max(0, low - 1); index < previous.order.length; index += 1) {
    const row = previous.order[index]!;
    if (row.top >= visible.bottom) break;
    const moved = next.byPath.get(row.item.path);
    if (moved) return moved.top - row.top;
  }
  return 0;
}
