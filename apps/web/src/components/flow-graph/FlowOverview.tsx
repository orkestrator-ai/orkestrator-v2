import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useScrollOffsetAcrossHide } from "@/hooks/useScrollOffsetAcrossHide";
import {
  createRuntimeClock,
  RuntimeClockContext,
  type RuntimeClock,
} from "@/lib/review/runtime-clock";

/** The overview owns the timer. Only time labels and live validation subscribe. */
export function useFlowClock(live: boolean) {
  const [clock] = useState(() => createRuntimeClock());
  useEffect(() => {
    if (live) return clock.start();
  }, [clock, live]);
  return clock;
}

/** Keep the graph's width stable as the inspector grows, and its offset across tab switches. */
export function FlowOverviewScroll({
  clock,
  testId,
  children,
}: {
  clock: RuntimeClock;
  testId: string;
  children: ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useScrollOffsetAcrossHide(scrollRef);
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

/** Save before hiding the graph, while the overview can still scroll to this offset. */
export function useFlowExpansionScroll(collapsed: boolean) {
  const graphContainerRef = useRef<HTMLDivElement>(null);
  const expandedScrollTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (collapsed || expandedScrollTop.current === null) return;
    const graph = graphContainerRef.current;
    const scroller = graph?.closest<HTMLElement>("[data-flow-overview]");
    if (!graph || !scroller) return;
    const restore = () => {
      const top = expandedScrollTop.current;
      if (top === null || scroller.scrollHeight - scroller.clientHeight < top) return;
      scroller.scrollTop = top;
      expandedScrollTop.current = null;
      observer.disconnect();
    };
    // Expansion mounts an unmeasured graph first. Wait for its real height
    // before restoring an offset the collapsed inspector may have clamped.
    const observer = new ResizeObserver(restore);
    observer.observe(graph);
    restore();
    return () => observer.disconnect();
  }, [collapsed]);

  const rememberScroll = () => {
    if (!collapsed) {
      expandedScrollTop.current =
        graphContainerRef.current?.closest<HTMLElement>("[data-flow-overview]")?.scrollTop ?? null;
    }
  };
  return { graphContainerRef, rememberScroll };
}
