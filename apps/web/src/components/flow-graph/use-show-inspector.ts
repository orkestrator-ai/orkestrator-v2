import { useCallback, useLayoutEffect, useState } from "react";

/** The nearest ancestor that scrolls up and down. */
export function scrollingAncestor(element: HTMLElement | null): HTMLElement | null {
  for (let node = element?.parentElement ?? null; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && node.clientHeight > 0) return node;
  }
  return null;
}

/**
 * Brings the inspector into view after a step was chosen. On a narrow pane the
 * graph is one column, so the inspector can be several screens below the node
 * that was tapped; beside a wide graph it is already in view and nothing moves.
 */
export function useShowInspector(panelId: string): () => void {
  const [request, setRequest] = useState(0);
  // After the commit that put the chosen step in the inspector.
  useLayoutEffect(() => {
    if (request === 0) return;
    const panel = document.getElementById(panelId);
    const scroller = scrollingAncestor(panel);
    if (!panel || !scroller?.querySelector('[data-flow-layout="stacked"]')) return;
    scroller.scrollTop += panel.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }, [panelId, request]);
  return useCallback(() => setRequest((value) => value + 1), []);
}
