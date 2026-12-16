import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { reloadFlowReaderStore } from "@/test/flow-reader-reload";
import { useFlowReaderStore } from "@/stores/flowReaderStore";
import {
  FLOW_SCROLL_SAVE_DELAY_MS,
  FlowOverviewScroll,
  useFlowClock,
  useFlowExpansionScroll,
} from "./FlowOverview";

const VIEW = "node\u0000graph-run:run-1";
const OriginalResizeObserver = globalThis.ResizeObserver;
const ownDescriptors = {
  clientHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight"),
  scrollHeight: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight"),
};

let clientHeight: number;
let scrollHeight: number;
let observers: Set<() => void>;

function notifyResize() {
  act(() => {
    for (const notify of Array.from(observers)) notify();
  });
}

function Overview({ collapsed, viewKey = VIEW }: { collapsed: boolean; viewKey?: string }) {
  const clock = useFlowClock(false);
  const { graphContainerRef, rememberScroll } = useFlowExpansionScroll(collapsed, viewKey);
  return (
    <FlowOverviewScroll
      clock={clock}
      testId="overview"
      viewKey={viewKey}
      mode={collapsed ? "collapsed" : "expanded"}
    >
      <button type="button" onClick={rememberScroll}>
        Graph
      </button>
      <div ref={graphContainerRef} />
    </FlowOverviewScroll>
  );
}

function scroller(): HTMLElement {
  return screen.getByTestId("overview");
}

function scrollTo(top: number) {
  act(() => {
    scroller().scrollTop = top;
    scroller().dispatchEvent(new Event("scroll"));
  });
}

async function settle() {
  await act(() => new Promise((done) => setTimeout(done, FLOW_SCROLL_SAVE_DELAY_MS + 20)));
}

const saved = () => useFlowReaderStore.getState().entries[VIEW]?.scrollTop;

beforeEach(() => {
  clientHeight = 400;
  scrollHeight = 2000;
  observers = new Set();
  // Only the overview scroller has a size; happy-dom lays nothing out.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-flow-overview") ? clientHeight : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-flow-overview") ? scrollHeight : 0;
    },
  });
  globalThis.ResizeObserver = class {
    private readonly notify: () => void;
    constructor(callback: ResizeObserverCallback) {
      this.notify = () => callback([], this as unknown as ResizeObserver);
    }
    observe() {
      observers.add(this.notify);
    }
    unobserve() {}
    disconnect() {
      observers.delete(this.notify);
    }
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = OriginalResizeObserver;
  for (const [name, descriptor] of Object.entries(ownDescriptors)) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
});

describe("FlowOverviewScroll across a reload", () => {
  test("saves the offset once scrolling settles and puts it back once the content is measured", async () => {
    const first = render(<Overview collapsed={false} />);
    scrollTo(300);
    scrollTo(640);
    expect(saved()).toBeUndefined();
    await settle();
    expect(saved()).toEqual({ expanded: 640 });

    first.unmount();
    await reloadFlowReaderStore();
    // The reloaded graph mounts unmeasured: nothing to scroll to yet.
    scrollHeight = 400;
    render(<Overview collapsed={false} />);
    expect(scroller().scrollTop).toBe(0);
    // The browser's clamped offsets meanwhile are not saved over the reader's.
    scrollTo(0);
    await settle();
    expect(saved()).toEqual({ expanded: 640 });
    scrollHeight = 2000;
    notifyResize();
    expect(scroller().scrollTop).toBe(640);
    expect(scroller().dataset.flowRestoring).toBeUndefined();
  });

  test("the reader scrolling before the content is measured wins", async () => {
    useFlowReaderStore.getState().setScrollTop(VIEW, "expanded", 900);
    scrollHeight = 400;
    render(<Overview collapsed={false} />);
    act(() => {
      scroller().dispatchEvent(new Event("wheel"));
    });
    scrollTo(20);
    await settle();
    expect(saved()).toEqual({ expanded: 20 });
    scrollHeight = 2000;
    notifyResize();
    expect(scroller().scrollTop).toBe(20);
  });

  test("a page hide saves a pending offset at once", () => {
    render(<Overview collapsed={false} />);
    scrollTo(250);
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(saved()).toEqual({ expanded: 250 });
  });

  test("pagehide reads the live offset before the next scroll event arrives", () => {
    render(<Overview collapsed={false} />);
    scrollTo(1704);
    scroller().scrollTop = 881;
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(saved()).toEqual({ expanded: 881 });
  });

  test("pagehide cannot replace an unfinished restore with a clamped offset", () => {
    useFlowReaderStore.getState().setScrollTop(VIEW, "expanded", 900);
    scrollHeight = 400;
    render(<Overview collapsed={false} />);
    window.dispatchEvent(new Event("pagehide"));
    expect(saved()).toEqual({ expanded: 900 });
  });

  test("keeps the expanded and collapsed offsets apart", async () => {
    const view = render(<Overview collapsed={false} />);
    scrollTo(700);
    await settle();
    act(() => {
      screen.getByRole("button", { name: "Graph" }).click();
    });
    view.rerender(<Overview collapsed />);
    scrollTo(120);
    await settle();
    expect(saved()).toEqual({ expanded: 700, collapsed: 120 });

    // Reopened collapsed, the collapsed offset comes back, not the expanded one.
    view.unmount();
    await reloadFlowReaderStore();
    render(<Overview collapsed />);
    expect(scroller().scrollTop).toBe(120);
  });

  test("expanding after a reload while collapsed restores the remembered expanded offset", async () => {
    useFlowReaderStore.getState().setScrollTop(VIEW, "expanded", 820);
    await reloadFlowReaderStore();
    const view = render(<Overview collapsed />);
    expect(scroller().scrollTop).toBe(0);
    scrollHeight = 500;
    view.rerender(<Overview collapsed={false} />);
    expect(scroller().scrollTop).toBe(0);
    scrollHeight = 2000;
    notifyResize();
    expect(scroller().scrollTop).toBe(820);
  });
});
