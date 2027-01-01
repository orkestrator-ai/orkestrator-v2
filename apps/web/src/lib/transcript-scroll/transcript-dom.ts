/** The parts of a tool group whose layout height animates while it folds or opens (`index.css`). */
const FOLD_ANIMATION_SELECTOR = ".tool-group-fold-content, .tool-group-head-enter";

/** Whether a tool group in `el` is folding or opening right now. */
export function toolGroupFolding(el: HTMLElement): boolean {
  return Array.from(el.querySelectorAll<HTMLElement>(FOLD_ANIMATION_SELECTOR)).some((element) =>
    element.getAnimations?.().some((animation) => animation.playState === "running"),
  );
}

export function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

/** The source part inside a rendered row, by its id. */
export function findPart(row: Element, partId: string): HTMLElement | null {
  for (const element of Array.from(
    row.querySelectorAll<HTMLElement>("[data-transcript-part-id]"),
  )) {
    if (element.dataset.transcriptPartId === partId) return element;
  }
  return null;
}
