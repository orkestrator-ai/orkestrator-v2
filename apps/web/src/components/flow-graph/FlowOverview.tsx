import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useScrollOffsetAcrossHide } from "@/hooks/useScrollOffsetAcrossHide";
import {
  createRuntimeClock,
  RuntimeClockContext,
  type RuntimeClock,
} from "@/lib/review/runtime-clock";
import { useFlowReaderStore, type FlowOverviewMode } from "@/stores/flowReaderStore";

/** The overview owns the timer. Only time labels and live validation subscribe. */
export function useFlowClock(live: boolean) {
  const [clock] = useState(() => createRuntimeClock());
  useEffect(() => {
    if (live) return clock.start();
  }, [clock, live]);
  return clock;
}

/** How long scrolling must pause before the offset is saved. */
export const FLOW_SCROLL_SAVE_DELAY_MS = 150;

function scrollerOf(element: HTMLElement | null | undefined): HTMLElement | null {
  return element?.closest<HTMLElement>("[data-flow-overview]") ?? null;
}

function maxScrollTop(scroller: HTMLElement): number {
  return scroller.scrollHeight - scroller.clientHeight;
}

/**
 * Keep the graph's width stable as the inspector grows, and its offset across
 * tab switches and reloads. `viewKey` is the view's node-qualified key; the
 * expanded and collapsed overviews keep separate offsets, and a reload puts
 * back the offset of the overview it opens on.
 */
export function FlowOverviewScroll({
  clock,
  testId,
  viewKey,
  mode,
  children,
}: {
  clock: RuntimeClock;
  testId: string;
  viewKey: string;
  mode: FlowOverviewMode;
  children: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const isHidden = useScrollOffsetAcrossHide(scrollRef);
  // Read by the mount restore only, which must not rerun on a mode change.
  const modeRef = useRef(mode);
  useLayoutEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  // Save the reader's offset once scrolling settles, and before the page goes.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pending: { mode: FlowOverviewMode; top: number } | null = null;
    const flush = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (!pending) return;
      useFlowReaderStore.getState().setScrollTop(viewKey, pending.mode, pending.top);
      pending = null;
    };
    const capture = () => {
      // A hidden scroller's offset is the browser's, and a restore in
      // progress has not reached the reader's offset yet.
      if (isHidden() || scroller.dataset.flowRestoring !== undefined) return false;
      pending = { mode, top: scroller.scrollTop };
      return true;
    };
    const onScroll = () => {
      if (!capture()) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(flush, FLOW_SCROLL_SAVE_DELAY_MS);
    };
    const onPageHide = () => {
      // WebKit can navigate before delivering the final scroll event.
      capture();
      flush();
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", onPageHide);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", onPageHide);
      flush();
    };
    // A mode change flushes the old overview's offset before saving the new one's.
  }, [isHidden, mode, viewKey]);

  // On mount, put back the saved offset once the content is tall enough.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const top = useFlowReaderStore.getState().entries[viewKey]?.scrollTop?.[modeRef.current];
    if (!scroller || !top) return;
    return restoreScrollTop(scroller, top);
  }, [viewKey]);

  return (
    <RuntimeClockContext.Provider value={clock}>
      <div
        ref={scrollRef}
        data-flow-overview=""
        data-testid={testId}
        className="flex min-h-0 flex-1 flex-col overflow-y-auto [scrollbar-gutter:stable]"
      >
        {children}
      </div>
    </RuntimeClockContext.Provider>
  );
}

/**
 * Scrolls `scroller` to `top` as soon as its content reaches that far. Until
 * then the scroller is marked `data-flow-restoring` so its clamped offsets are
 * not saved; the reader scrolling first wins. Returns the cancel.
 */
function restoreScrollTop(scroller: HTMLElement, top: number): () => void {
  scroller.dataset.flowRestoring = "";
  const finish = () => {
    delete scroller.dataset.flowRestoring;
    observer.disconnect();
    for (const event of USER_SCROLL_EVENTS) scroller.removeEventListener(event, finish);
  };
  const restore = () => {
    if (scroller.clientHeight === 0 || maxScrollTop(scroller) < top) return;
    scroller.scrollTop = top;
    finish();
  };
  // Content mounts unmeasured (the graph lays out after its first frame), so
  // wait for the children's real height.
  const observer = new ResizeObserver(restore);
  observer.observe(scroller);
  for (const child of Array.from(scroller.children)) observer.observe(child);
  for (const event of USER_SCROLL_EVENTS) {
    scroller.addEventListener(event, finish, { passive: true });
  }
  restore();
  return finish;
}

const USER_SCROLL_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * Save before hiding the graph, while the overview can still scroll to this
 * offset. When nothing was saved in this mount (the page reloaded while the
 * graph was collapsed), expansion uses the offset remembered for `viewKey`.
 */
export function useFlowExpansionScroll(collapsed: boolean, viewKey: string) {
  const graphContainerRef = useRef<HTMLDivElement>(null);
  const expandedScrollTop = useRef<number | null>(null);
  const wasCollapsed = useRef(collapsed);
  useLayoutEffect(() => {
    const expanding = wasCollapsed.current && !collapsed;
    wasCollapsed.current = collapsed;
    if (!expanding) return;
    const top =
      expandedScrollTop.current ??
      useFlowReaderStore.getState().entries[viewKey]?.scrollTop?.expanded ??
      null;
    const graph = graphContainerRef.current;
    const scroller = scrollerOf(graph);
    if (top === null || !graph || !scroller) return;
    // The offsets the browser clamps to meanwhile are not the reader's.
    scroller.dataset.flowRestoring = "";
    const stop = () => {
      delete scroller.dataset.flowRestoring;
      observer.disconnect();
    };
    const restore = () => {
      if (maxScrollTop(scroller) < top) return;
      scroller.scrollTop = top;
      expandedScrollTop.current = null;
      stop();
    };
    // Expansion mounts an unmeasured graph first. Wait for its real height
    // before restoring an offset the collapsed inspector may have clamped.
    const observer = new ResizeObserver(restore);
    observer.observe(graph);
    restore();
    return stop;
  }, [collapsed, viewKey]);

  const rememberScroll = () => {
    if (collapsed) return;
    const top = scrollerOf(graphContainerRef.current)?.scrollTop ?? null;
    expandedScrollTop.current = top;
    // Saved now too: the debounced save may not have run before collapsing.
    if (top !== null) useFlowReaderStore.getState().setScrollTop(viewKey, "expanded", top);
  };
  return { graphContainerRef, rememberScroll };
}
