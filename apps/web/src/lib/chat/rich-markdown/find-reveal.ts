/**
 * Find integration for rich blocks: which DOM text counts, and how a match in
 * hidden content is revealed.
 *
 * Text inside `[data-rich-chrome]` (toolbars, labels, notices) or
 * `[data-rich-search-exclude]` (a rendered diagram's SVG labels, a chart's
 * drawing) is not searchable. Content that is not on screen — a collapsed
 * disclosure body, a diagram's source while the preview shows — is present
 * as a hidden mirror (`[data-rich-search-mirror]`) with exactly the text the
 * revealed view will contain, so occurrence ordinals line up with the
 * message-model projection whether or not it is revealed.
 *
 * Reveal is temporary: find sets the block's `findRevealed` view flag, and
 * clears it again when the selected match moves elsewhere or find closes. A
 * block whose user toggles it during a reveal clears the flag itself, so the
 * user's choice survives.
 */
import { useCallback } from "react";
import { useRichContentViewStore, useRichViewField } from "@/stores/richContentViewStore";

export const SEARCH_EXCLUDE_SELECTOR = "[data-rich-chrome],[data-rich-search-exclude]";
export const SEARCH_MIRROR_SELECTOR = "[data-rich-search-mirror]";

export interface SearchTextRun {
  node: Text;
  start: number;
  end: number;
}

/** Marks the body of a table shown in another order than its source; its rows carry the source index. */
export const SORTED_ROWS_SELECTOR = "[data-rich-sorted-rows]";

/** The rows of a sorted table body, in source order. */
function sourceOrderRows(body: Element): Element[] {
  const index = (row: Element) => Number(row.getAttribute("data-source-row"));
  return Array.from(body.children).sort((a, b) => index(a) - index(b));
}

/**
 * Searchable text nodes under `root`, in source order, skipping chrome. That is
 * document order everywhere except in a table the reader has sorted, whose
 * rows are read back in source order: the message projection indexes the
 * source, and a match pairs with its DOM range by ordinal. (A match that runs
 * across two rows has no contiguous range there: `crossesSortedRows`.)
 */
export function collectSearchTextRuns(root: HTMLElement): { text: string; runs: SearchTextRun[] } {
  const runs: SearchTextRun[] = [];
  let text = "";
  const document = root.ownerDocument;
  const view = document.defaultView;
  const elementType = view?.Node.ELEMENT_NODE ?? 1;
  const collect = (from: Element) => {
    const walker = document.createTreeWalker(from, 0x1 | 0x4 /* SHOW_ELEMENT | SHOW_TEXT */, {
      acceptNode(node) {
        if (node.nodeType === elementType) {
          // Reject skips the whole subtree; skip descends into it.
          if ((node as Element).matches(SEARCH_EXCLUDE_SELECTOR)) return 2;
          return (node as Element).matches(SORTED_ROWS_SELECTOR) ? 1 : 3;
        }
        return 1;
      },
    });
    let current = walker.nextNode();
    while (current) {
      if (current.nodeType === elementType) {
        // Only a sorted table body is accepted as an element: read it here, then step past it.
        for (const row of sourceOrderRows(current as Element)) collect(row);
        current = nextOutside(walker);
        continue;
      }
      const data = (current as Text).data;
      if (data.length > 0) {
        const start = text.length;
        text += data;
        runs.push({ node: current as Text, start, end: text.length });
      }
      current = walker.nextNode();
    }
  };
  collect(root);
  return { text, runs };
}

/**
 * Whether a match from `start` to `end` leaves or enters a row of a sorted table.
 * Its text is contiguous in the source but not on screen, so a range over it
 * would cover rows that do not match: it is counted, not drawn.
 */
export function crossesSortedRows(start: Text, end: Text): boolean {
  const row = (node: Text) => node.parentElement?.closest("[data-source-row]") ?? null;
  return row(start) !== row(end);
}

/** The walker's next node after the whole subtree of its current one. */
function nextOutside(walker: TreeWalker): Node | null {
  const inside = walker.currentNode;
  let next = walker.nextNode();
  while (next && inside.contains(next)) next = walker.nextNode();
  return next;
}

/** The searchable text of one search root (what find indexes for it). */
export function searchRootText(root: HTMLElement): string {
  return collectSearchTextRuns(root).text;
}

/** The hidden mirror holding `node`, if the node is not actually on screen. */
export function hiddenMirrorFor(node: Node): HTMLElement | null {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest<HTMLElement>(SEARCH_MIRROR_SELECTOR) ?? null;
}

/** Block key → the find instance (transcript pane) that revealed it. */
const revealedByFind = new Map<string, string>();

/** Temporarily reveal a block for the find instance `owner`. */
export function revealRichBlockForFind(key: string, owner: string): void {
  revealedByFind.set(key, owner);
  useRichContentViewStore.getState().update(key, { findRevealed: true });
}

/**
 * Undo `owner`'s find reveals, except those in `keep` (the selected match's
 * blocks). Another pane's reveals are left alone.
 */
export function restoreRichFindReveals(owner: string, keep: ReadonlySet<string> = new Set()): void {
  const { update } = useRichContentViewStore.getState();
  for (const [key, revealer] of Array.from(revealedByFind.entries())) {
    if (revealer !== owner || keep.has(key)) continue;
    revealedByFind.delete(key);
    update(key, { findRevealed: false });
  }
}

/**
 * A block's find-reveal flag plus a way for a deliberate user toggle to end
 * the temporary reveal (so restoring after find does not undo the user).
 */
export function useFindReveal(key: string): { revealed: boolean; endReveal: () => void } {
  const [revealed, setRevealed] = useRichViewField(key, "findRevealed", false);
  const endReveal = useCallback(() => {
    revealedByFind.delete(key);
    setRevealed(false);
  }, [key, setRevealed]);
  return { revealed, endReveal };
}
