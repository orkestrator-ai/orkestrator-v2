import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * FLIP movement for a list item whose position in its list changes: the
 * activity list's rows, and the sidebar's projects while "Most recent" orders
 * them. The item is measured after each commit; when its position changed it
 * is drawn from where it was and slid to where it is.
 */

/** Duration and easing every reordered sidebar item moves with. */
export const REORDER_ANIMATION_MS = 280;
const REORDER_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

/** The item's top relative to its parent, ignoring any transform on it. */
export function measureReorderLayoutTop(element: HTMLElement): number {
  const getOffsetTop = (node: HTMLElement | null): number => {
    let top = 0;
    let current = node;
    while (current) {
      top += current.offsetTop;
      current = current.offsetParent as HTMLElement | null;
    }
    return top;
  };
  return getOffsetTop(element) - getOffsetTop(element.parentElement);
}

/** Slides `element` from `previousTop` to where it is now laid out. */
export function animateReorderMovement(
  element: HTMLElement,
  previousTop: number | null,
  reduceMotion: boolean,
): { top: number; animation: Animation | null } {
  const nextTop = measureReorderLayoutTop(element);
  const offset = previousTop === null ? 0 : previousTop - nextTop;
  let animation: Animation | null = null;
  if (offset !== 0 && !reduceMotion && typeof element.animate === "function") {
    animation = element.animate(
      [{ transform: `translateY(${offset}px)` }, { transform: "translateY(0)" }],
      { duration: REORDER_ANIMATION_MS, easing: REORDER_EASING },
    );
  }
  return { top: nextTop, animation };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Animates `ref`'s element whenever `position` (its index in its list)
 * changes. Unrelated re-renders only refresh the baseline, so they never
 * restart a movement in flight.
 *
 * With `enabled` false the item moves without animating: a list that is being
 * dragged by hand already animates its own drops. A change on the render that
 * turns it off still animates, so leaving an ordering mode slides the items
 * back too.
 */
export function useReorderAnimation(
  ref: RefObject<HTMLElement | null>,
  position: number,
  enabled = true,
): void {
  const previousTopRef = useRef<number | null>(null);
  const previousPositionRef = useRef(position);
  const previousEnabledRef = useRef(enabled);
  const animationRef = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const allowed = enabled || previousEnabledRef.current;
    previousEnabledRef.current = enabled;

    // Activity, unread, and status updates all re-render the list. Only run
    // the FLIP animation when this item's actual list position changes so
    // those unrelated updates cannot restart transforms across the whole list.
    if (previousTopRef.current !== null && previousPositionRef.current === position) {
      // A preceding item may have changed height without changing this
      // item's numeric position. Refresh the transform-independent layout
      // baseline, but leave any in-flight animation alone.
      previousTopRef.current = measureReorderLayoutTop(element);
      return;
    }

    let previousTop = previousTopRef.current;
    const activeAnimation = animationRef.current;
    if (activeAnimation && activeAnimation.playState === "running") {
      // Preserve the item's current visual position when it moves again
      // before the prior movement finishes. Cancelling first would otherwise
      // make it jump to its new layout position.
      const parentTop = element.parentElement?.getBoundingClientRect().top ?? 0;
      const transformedTop = element.getBoundingClientRect().top - parentTop;
      activeAnimation.cancel();
      const layoutTop = element.getBoundingClientRect().top - parentTop;
      previousTop = (previousTopRef.current ?? layoutTop) + (transformedTop - layoutTop);
    }

    const result = animateReorderMovement(
      element,
      allowed ? previousTop : null,
      prefersReducedMotion(),
    );
    previousTopRef.current = result.top;
    previousPositionRef.current = position;
    animationRef.current = result.animation;
  });
}
