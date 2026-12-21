/** The horizontal extent of a box, as `getBoundingClientRect` reports it. */
export interface HorizontalExtent {
  left: number;
  right: number;
}

/**
 * The `scrollLeft` that brings `item` fully into a horizontally scrolling
 * `strip`, moving it as little as possible. An item wider than the strip
 * lines up with the strip's start edge. Only the strip scrolls: unlike
 * `scrollIntoView`, no ancestor and no vertical position moves.
 */
export function revealedScrollLeft(
  scrollLeft: number,
  strip: HorizontalExtent,
  item: HorizontalExtent,
): number {
  if (item.left < strip.left) return scrollLeft - (strip.left - item.left);
  if (item.right > strip.right) {
    return scrollLeft + Math.min(item.right - strip.right, item.left - strip.left);
  }
  return scrollLeft;
}

/** Scrolls `strip` horizontally so `item` (one of its descendants) is visible. */
export function revealInStrip(strip: HTMLElement, item: HTMLElement): void {
  const next = revealedScrollLeft(
    strip.scrollLeft,
    strip.getBoundingClientRect(),
    item.getBoundingClientRect(),
  );
  if (next !== strip.scrollLeft) strip.scrollLeft = next;
}
