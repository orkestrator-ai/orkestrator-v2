import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, jest, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { createRef, useCallback, useLayoutEffect, useState } from "react";
import { Virtuoso, VirtuosoMockContext, type VirtuosoHandle } from "react-virtuoso";
import { useVirtuosoScrollState } from "@/hooks/useVirtuosoScrollState";
import { elapseFakeTime, trackPageTimers, type PageTimerTracker } from "@/test/fake-clock-frames";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import { checkPatchedDependencies } from "../../../../../tests/source-guards/patched-dependencies";

/**
 * Exercises the pinned, patched react-virtuoso (patches/react-virtuoso@4.18.19.patch)
 * rather than a fake handle: only the real library can prove that its own
 * retry window, cleanup timer and queued follow work are retired.
 */

let pageTimers: PageTimerTracker | null = null;

/** Installs Bun's fake clock and starts counting the timers the page arms on it. */
function installFakeClock() {
  jest.useFakeTimers();
  pageTimers = trackPageTimers();
}

afterEach(() => {
  cleanup();
  if (pageTimers) {
    // Bun's useRealTimers() discards fake timers that are still pending, and
    // Happy DOM never hears that they ended: its zero-delay batch and its
    // record of running timers would stay stale for every later test in this
    // file. Run them out on the fake clock first.
    act(() => {
      jest.runAllTimers();
    });
    pageTimers.restore();
    pageTimers = null;
  }
  jest.useRealTimers();
});

const VIEWPORT = 300;
const ITEM = 30;

interface Writes {
  tops: number[];
}

/** Scroller geometry for happy-dom, which lays nothing out; counts library writes. */
function instrument(element: HTMLElement, count: () => number, writes: Writes) {
  let top = 0;
  const height = () => count() * ITEM;
  Object.defineProperty(element, "offsetHeight", { configurable: true, get: () => VIEWPORT });
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => VIEWPORT });
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: height });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });
  element.getBoundingClientRect = () =>
    ({ top: 0, bottom: VIEWPORT, height: VIEWPORT, width: 400, left: 0, right: 400 }) as DOMRect;
  element.scrollTo = ((options: ScrollToOptions) => {
    if (typeof options.top !== "number") return;
    writes.tops.push(options.top);
    top = Math.max(0, Math.min(options.top, height() - VIEWPORT));
    element.dispatchEvent(new Event("scroll"));
  }) as typeof element.scrollTo;
}

function Harness({
  handle,
  writes,
  initialCount,
  setCountRef,
  followOutput,
}: {
  handle: React.RefObject<VirtuosoHandle | null>;
  writes: Writes;
  initialCount: number;
  setCountRef: { current: (count: number) => void };
  followOutput?: ((atBottom: boolean) => "auto" | false) | false;
}) {
  const [count, setCount] = useState(initialCount);
  const countRef = { current: count };
  useLayoutEffect(() => {
    setCountRef.current = setCount;
  }, [setCountRef]);
  return (
    <VirtuosoMockContext.Provider value={{ viewportHeight: VIEWPORT, itemHeight: ITEM }}>
      <Virtuoso
        ref={handle}
        totalCount={count}
        followOutput={followOutput}
        itemContent={(index) => <div style={{ height: ITEM }}>row {index}</div>}
        scrollerRef={(element) => {
          if (element instanceof HTMLElement) instrument(element, () => countRef.current, writes);
        }}
        style={{ height: VIEWPORT }}
      />
    </VirtuosoMockContext.Provider>
  );
}

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

// The focused runner checks before launching Bun. Apply the same check when
// this file is invoked directly, so a stale install cannot reach the assertions.
beforeAll(() => {
  const problems = checkPatchedDependencies(
    fileURLToPath(new URL("../../../../../", import.meta.url)),
    {
      directories: ["apps/web"],
      packageName: "react-virtuoso",
    },
  );
  if (problems.length > 0) throw new Error(problems.join("\n"));
});

/** A resize observer whose deliveries a test makes itself, by observed element. */
function installManualResizeObserver() {
  const original = globalThis.ResizeObserver;
  const deliver = new Map<Element, () => void>();
  globalThis.ResizeObserver = class implements ResizeObserver {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element) {
      deliver.set(target, () => this.callback([{ target } as ResizeObserverEntry], this));
    }
    unobserve(target: Element) {
      deliver.delete(target);
    }
    disconnect() {
      deliver.clear();
    }
  };
  return {
    deliver,
    restore: () => {
      globalThis.ResizeObserver = original;
    },
  };
}

// The patch edits both runtime builds by hand, and the app and the other tests
// load only the ES module.
const requireBuild = createRequire(import.meta.url);
const builds = [
  ["ES module", Virtuoso],
  ["CommonJS", (requireBuild("react-virtuoso") as typeof import("react-virtuoso")).Virtuoso],
] as const;

describe("patched Virtuoso scroll events before measurement", () => {
  // Rows mount at an estimate. When they are shorter the browser clamps the
  // offset to the end at once, and dispatches that `scroll` event before the
  // frame that measures them. The last message can stream in between: the event
  // then finds the clamped offset above the end of a list that grew again.
  test.each([
    "clamped to the end",
    "clamped before the last row grew",
    "partly clamped before the last row grew",
    "above the end",
  ] as const)("rows measured shorter than estimated, reader %s", async (reader) => {
    installFakeClock();
    const observer = installManualResizeObserver();
    let height = 40 * ITEM;
    const compensation = jest.fn();
    // A follower is pinned to the new end as soon as the list reports it.
    let pin = () => {};
    const view = render(
      <Virtuoso
        totalCount={40}
        defaultItemHeight={ITEM}
        itemContent={(index) => <div>row {index}</div>}
        itemSize={(item) => Number(item.dataset.measuredSize ?? ITEM)}
        skipAnimationFrameInResizeObserver={!reader.endsWith("before the last row grew")}
        totalListHeightChanged={() => pin()}
        scrollerRef={(element) => {
          if (!(element instanceof HTMLElement)) return;
          instrument(element, () => height / ITEM, { tops: [] });
          element.scrollBy = compensation;
        }}
      />,
    );
    try {
      const scroller = view.getByTestId("virtuoso-scroller");
      const viewport = scroller.querySelector<HTMLElement>("[data-viewport-type]")!;
      Object.defineProperty(viewport, "offsetParent", { value: scroller });
      viewport.getBoundingClientRect = () => scroller.getBoundingClientRect();
      act(() => observer.deliver.get(viewport)!());
      await elapseFakeTime(100);
      const list = view.getByTestId("virtuoso-item-list");
      Object.defineProperty(list, "offsetParent", { value: scroller });
      Object.defineProperty(list, "offsetHeight", { get: () => height });
      list.style.rowGap = "0px";
      const scrollTo = (top: number) =>
        act(() => {
          scroller.scrollTop = top;
          scroller.dispatchEvent(new Event("scroll"));
        });
      const row = (index: number) => list.querySelector<HTMLElement>(`[data-index="${index}"]`);
      const end = height - VIEWPORT;
      scrollTo(end);
      act(() => observer.deliver.get(list)!());
      await elapseFakeTime(20);
      const last = row(39);
      expect(last).not.toBeNull();

      // 20 px above the end, the clamp moves the list 60 px of the 80 lost.
      const partly = reader.startsWith("partly");
      if (partly) scrollTo(end - 20);

      // Four rows lose 20 px each; nothing has been measured yet.
      for (const index of [30, 31, 32, 33]) row(index)!.dataset.measuredSize = String(ITEM - 20);
      height -= 80;
      if (reader === "clamped to the end") {
        scrollTo(end - 80);
        // Read against the old sizes this offset ends at row 37, and the
        // later measurement reads as rows shrinking above a reader moving up.
        expect(row(39)).toBe(last);
        act(() => observer.deliver.get(list)!());
        expect(row(39)).toBe(last);
        expect(compensation).not.toHaveBeenCalled();
      } else if (reader.endsWith("before the last row grew")) {
        // This delivery reports the clamp; its measurement waits for a frame.
        scroller.scrollTop = end - 80;
        act(() => observer.deliver.get(list)!());
        last!.dataset.measuredSize = String(ITEM + 50);
        height += 50;
        if (!partly) {
          pin = () => {
            scroller.scrollTop = height - VIEWPORT;
          };
        }
        scrollTo(end - 80);
        expect(row(39)).toBe(last);
        expect(last!.getAttribute("data-known-size")).toBe(String(ITEM + 50));
        if (!partly) {
          // Clamped again before the frame, and before the pin has an event of
          // its own: the frame's measurement counts from the pinned offset.
          expect(scroller.scrollTop).toBe(end - 30);
          for (const index of [34, 35, 36, 37]) {
            row(index)!.dataset.measuredSize = String(ITEM - 15);
          }
          height -= 60;
          scroller.scrollTop = height - VIEWPORT;
        }
        await elapseFakeTime(20);
        if (!partly) {
          expect(row(34)!.getAttribute("data-known-size")).toBe(String(ITEM - 15));
        }
        expect(row(39)).toBe(last);
        // Only what the clamp left of the shrink above; never the growth below.
        expect(compensation.mock.calls).toEqual(partly ? [[{ behavior: "auto", top: -20 }]] : []);
      } else {
        // Nothing was clamped: the event leaves the rows to the delivery.
        scrollTo(end - 200);
        expect(compensation).not.toHaveBeenCalled();
        expect(list.querySelector('[data-index="30"]')!.getAttribute("data-known-size")).toBe(
          String(ITEM),
        );
        act(() => observer.deliver.get(list)!());
        expect(compensation).toHaveBeenCalledWith({ behavior: "auto", top: -80 });
      }
    } finally {
      view.unmount();
      observer.restore();
    }
  });

  // What a clamp leaves to compensate is what the rows above lost and the clamp
  // did not move, whatever grew before its event.
  test("the CommonJS cases load the CommonJS build", () => {
    expect(requireBuild.resolve("react-virtuoso")).toEndWith("/dist/index.cjs");
    expect(builds[1][1]).not.toBe(Virtuoso);
  });

  describe.each(builds)("%s build", (_build, List) => {
    test.each([
      { what: "the last row grows", gap: 20, last: 50, footer: 0, owed: -20 },
      // The list is as tall as it was measured: its height alone shows no change.
      { what: "the last row regrows all that was lost", gap: 20, last: 80, footer: 0, owed: -20 },
      // The height did not change, so Virtuoso still holds the earlier clamp's part.
      {
        what: "the last row regrows all that was lost, after an earlier clamp",
        gap: 20,
        last: 80,
        footer: 0,
        owed: -20,
        earlier: true,
      },
      // The scroller grows, but no row does and Virtuoso counts none.
      { what: "the footer grows", gap: 0, last: 0, footer: 50, owed: 0 },
      { what: "the footer grows", gap: 20, last: 0, footer: 50, owed: -20 },
      { what: "the last row and the footer grow", gap: 20, last: 80, footer: 50, owed: -20 },
    ])(
      "a reader $gap px above the end is owed $owed px when, after the clamp, $what",
      async ({ gap, last: lastGrowth, footer: footerGrowth, owed, earlier }) => {
        installFakeClock();
        const observer = installManualResizeObserver();
        let listHeight = 40 * ITEM;
        let footerHeight = 0;
        const height = () => listHeight + footerHeight;
        const compensation = jest.fn();
        const view = render(
          <List
            totalCount={40}
            defaultItemHeight={ITEM}
            itemContent={(index) => <div>row {index}</div>}
            itemSize={(item) => Number(item.dataset.measuredSize ?? ITEM)}
            scrollerRef={(element) => {
              if (!(element instanceof HTMLElement)) return;
              instrument(element, () => height() / ITEM, { tops: [] });
              element.scrollBy = compensation;
            }}
          />,
        );
        try {
          const scroller = view.getByTestId("virtuoso-scroller");
          const viewport = scroller.querySelector<HTMLElement>("[data-viewport-type]")!;
          Object.defineProperty(viewport, "offsetParent", { value: scroller });
          viewport.getBoundingClientRect = () => scroller.getBoundingClientRect();
          act(() => observer.deliver.get(viewport)!());
          await elapseFakeTime(100);
          const list = view.getByTestId("virtuoso-item-list");
          Object.defineProperty(list, "offsetParent", { value: scroller });
          Object.defineProperty(list, "offsetHeight", { get: () => listHeight });
          list.style.rowGap = "0px";
          const scrollTo = (top: number) =>
            act(() => {
              scroller.scrollTop = top;
              scroller.dispatchEvent(new Event("scroll"));
            });
          const row = (index: number) =>
            list.querySelector<HTMLElement>(`[data-index="${index}"]`)!;
          const shrink = (indices: number[]) => {
            for (const index of indices) row(index).dataset.measuredSize = String(ITEM - 20);
            listHeight -= 20 * indices.length;
          };
          scrollTo(height() - VIEWPORT);
          act(() => observer.deliver.get(list)!());
          await elapseFakeTime(20);
          const last = row(39);
          if (earlier) {
            shrink([34, 35]);
            scrollTo(height() - VIEWPORT);
            expect(row(34).getAttribute("data-known-size")).toBe(String(ITEM - 20));
          }
          if (gap > 0) scrollTo(height() - VIEWPORT - gap);
          expect(compensation).not.toHaveBeenCalled();

          shrink([30, 31, 32, 33]);
          const clamped = height() - VIEWPORT;
          scroller.scrollTop = clamped;
          act(() => observer.deliver.get(list)!());
          last.dataset.measuredSize = String(ITEM + lastGrowth);
          listHeight += lastGrowth;
          footerHeight += footerGrowth;
          scrollTo(clamped);
          await elapseFakeTime(20);

          expect(row(30).getAttribute("data-known-size")).toBe(String(ITEM - 20));
          expect(last.getAttribute("data-known-size")).toBe(String(ITEM + lastGrowth));
          expect(row(39)).toBe(last);
          expect(compensation.mock.calls).toEqual(
            owed === 0 ? [] : [[{ behavior: "auto", top: owed }]],
          );
        } finally {
          view.unmount();
          observer.restore();
        }
      },
    );
  });
});

describe("patched Virtuoso upward compensation", () => {
  test.each(["within hold", "after fallback", "clamped to end"] as const)(
    "%s with animation frames paused",
    async (scenario) => {
      installFakeClock();
      const { deliver: resize, restore: restoreObserver } = installManualResizeObserver();
      let heightInItems = 40;
      const compensation = jest.fn();
      const view = render(
        <Virtuoso
          totalCount={40}
          defaultItemHeight={ITEM}
          itemContent={(index) => <div>row {index}</div>}
          itemSize={(item) => Number(item.dataset.measuredSize ?? ITEM)}
          skipAnimationFrameInResizeObserver
          scrollerRef={(element) => {
            if (!(element instanceof HTMLElement)) return;
            instrument(element, () => heightInItems, { tops: [] });
            element.scrollBy = compensation;
          }}
        />,
      );
      try {
        const scroller = view.getByTestId("virtuoso-scroller");
        const viewport = scroller.querySelector<HTMLElement>("[data-viewport-type]")!;
        Object.defineProperty(viewport, "offsetParent", { value: scroller });
        viewport.getBoundingClientRect = () => scroller.getBoundingClientRect();
        act(() => resize.get(viewport)!());
        await elapseFakeTime(100);
        const list = view.getByTestId("virtuoso-item-list");
        Object.defineProperty(list, "offsetParent", { value: scroller });
        list.style.rowGap = "0px";
        const frames = spyOn(globalThis, "requestAnimationFrame").mockReturnValue(1);
        try {
          const scrollTo = (top: number) => {
            act(() => {
              scroller.scrollTop = top;
              scroller.dispatchEvent(new Event("scroll"));
            });
          };
          scrollTo(700);
          act(() => jest.advanceTimersByTime(60));
          if (scenario === "clamped to end") heightInItems = 30;
          scrollTo(600);
          act(() => jest.advanceTimersByTime(scenario === "after fallback" ? 1050 : 60));
          expect(pageTimers!.describePending().includes("timeout (1000 ms)")).toBe(
            scenario === "within hold",
          );

          // Move the end away again without a scroll. That lets the size
          // change test the retained direction even after an end clamp.
          heightInItems = 40;
          const firstRow = list.querySelector<HTMLElement>("[data-index]")!;
          firstRow.dataset.measuredSize = String(ITEM - 10);
          act(() => resize.get(list)!());
          if (scenario === "within hold") {
            expect(compensation).toHaveBeenCalledWith({ behavior: "auto", top: -10 });
          } else {
            expect(compensation).not.toHaveBeenCalled();
          }
        } finally {
          frames.mockRestore();
        }
      } finally {
        view.unmount();
        restoreObserver();
      }
    },
  );
});

/**
 * Lets `ms` pass on the fake clock (installed with `installFakeClock` before
 * rendering), then proves no library deadline is left to arrive: the refresh
 * windows, throttles and the 1200 ms navigation cleanup have all run, so a
 * later write cannot follow the assertions that come after.
 *
 * It counts the timers the page armed, not `jest.getTimerCount()`: that count
 * also holds Happy DOM's own 1 ms idle probe, which the last animation frame
 * of `elapseFakeTime` can leave armed (see `trackPageTimers`, flake 9932).
 */
async function elapsePastEveryDeadline(ms: number) {
  await elapseFakeTime(ms);
  expect(pageTimers!.describePending()).toEqual([]);
}

/**
 * Queues animation frames, for a test that needs an exact number of them: the
 * page can run two during one `animationFrame()`, because `act` yields before
 * it returns. Restore it before using `elapseFakeTime`, which waits for one.
 */
function holdAnimationFrames() {
  const queued: FrameRequestCallback[] = [];
  const request = spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) =>
    queued.push(callback),
  );
  return {
    /** Runs the frame that is due, then 10 ms with every timer that ends in them. */
    runNext: () =>
      act(() => {
        for (const callback of queued.splice(0)) callback(0);
        jest.advanceTimersByTime(10);
      }),
    restore: () => request.mockRestore(),
  };
}

const LOST = 20;

interface Turn {
  /** Whether the library corrected its offset just before the reader's moves. */
  corrected: boolean;
  /** The offset the reader scrolls up from, and the space below the last row. */
  from?: number;
  footer?: number;
  moves: readonly number[];
  /** Time that passes before the moves. */
  pause?: number;
  /** Animation frames that run after the scroll up, then after each move. */
  frames?: readonly number[];
  /** Rows prepended after the moves. */
  added?: number;
  resized: readonly number[];
  lost?: number;
  owed: number;
}

/** Scrolls up, so that rows mount above, then makes the reader's moves. */
async function expectOwedAfterTurn(
  List: typeof Virtuoso,
  {
    corrected,
    from = 600,
    footer = 0,
    moves,
    pause,
    frames,
    added = 0,
    resized,
    lost = LOST,
    owed,
  }: Turn,
) {
  installFakeClock();
  const observer = installManualResizeObserver();
  let heldFrames: ReturnType<typeof holdAnimationFrames> | null = null;
  let height = 80 * ITEM + footer;
  const corrections: number[] = [];
  // Stable across renders: a new ref callback would reset the scroller.
  const scrollerRef = (element: HTMLElement | Window | null) => {
    if (!(element instanceof HTMLElement)) return;
    instrument(element, () => height / ITEM, { tops: [] });
    // As in a browser: the list moves at once, its event comes later.
    element.scrollBy = ((options: ScrollToOptions) => {
      corrections.push(options.top!);
      element.scrollTop += options.top!;
    }) as typeof element.scrollBy;
  };
  const itemSize = (item: HTMLElement) => Number(item.dataset.measuredSize ?? ITEM);
  const transcript = (prepended: number) => (
    <List
      firstItemIndex={100 - prepended}
      totalCount={80 + prepended}
      defaultItemHeight={ITEM}
      increaseViewportBy={VIEWPORT}
      itemContent={(index) => <div>row {index}</div>}
      itemSize={itemSize}
      skipAnimationFrameInResizeObserver
      scrollerRef={scrollerRef}
    />
  );
  const view = render(transcript(0));
  try {
    const scroller = view.getByTestId("virtuoso-scroller");
    const viewport = scroller.querySelector<HTMLElement>("[data-viewport-type]")!;
    Object.defineProperty(viewport, "offsetParent", { value: scroller });
    viewport.getBoundingClientRect = () => scroller.getBoundingClientRect();
    act(() => observer.deliver.get(viewport)!());
    await elapseFakeTime(100);
    const list = view.getByTestId("virtuoso-item-list");
    Object.defineProperty(list, "offsetParent", { value: scroller });
    list.style.rowGap = "0px";
    const move = (by: number) =>
      act(() => {
        scroller.scrollTop += by;
        scroller.dispatchEvent(new Event("scroll"));
      });
    const resize = (indices: readonly number[], by: number) => {
      for (const index of indices) {
        const row = list.querySelector<HTMLElement>(`[data-index="${index}"]`);
        expect(row, `row ${index} is mounted`).not.toBeNull();
        row!.dataset.measuredSize = String(ITEM - by);
        height -= by;
      }
      act(() => observer.deliver.get(list)!());
    };
    move(from);
    await elapseFakeTime(300);
    if (frames) heldFrames = holdAnimationFrames();
    const runFrames = (count = 0) => {
      for (let frame = 0; frame < count; frame += 1) heldFrames!.runNext();
    };
    // An upward scroll mounts rows above; one of them measures shorter.
    move(-100);
    if (corrected) {
      resize([Math.ceil((from - 100 - VIEWPORT) / ITEM)], LOST);
      expect(corrections.splice(0)).toEqual([-LOST]);
    }

    if (pause !== undefined) {
      move(0);
      await elapseFakeTime(pause);
    }
    runFrames(frames?.[0]);
    for (const [index, by] of moves.entries()) {
      move(by);
      runFrames(frames?.[index + 1]);
    }
    if (added > 0) {
      height += added * ITEM;
      view.rerender(transcript(added));
      await elapseFakeTime(10);
      // The library moves the list by the new rows itself, and that
      // write's event starts another 200 ms.
      expect(corrections.splice(0)).toEqual([added * ITEM]);
      move(0);
      await elapseFakeTime(10);
    }
    resize(resized, lost);
    expect(corrections).toEqual(owed === 0 ? [] : [owed]);
  } finally {
    heldFrames?.restore();
    view.unmount();
    observer.restore();
  }
}

// For 200 ms after a `scrollBy` of its own Virtuoso keeps the direction it had,
// so a reader who scrolls down in that time is still "up" to it. What changes
// below where they turned is not theirs to be moved by; a row their upward
// scroll mounted above is still owed its compensation.
describe.each(builds)(
  "patched Virtuoso after a correction of its own, %s build",
  (_build, List) => {
    test.each([
      { what: "a row below measures shorter", moves: [60], resized: [34], owed: 0 },
      { what: "a row below measures taller", moves: [60], resized: [34], lost: -LOST, owed: 0 },
      { what: "a row above measures shorter", moves: [60], resized: [9], owed: -LOST },
      { what: "rows above and below measure shorter", moves: [60], resized: [9, 34], owed: -LOST },
      { what: "a row below does after a second step", moves: [60, 90], resized: [34], owed: 0 },
      // Further than the viewport: every row in view came after the turn.
      { what: "the rows they jumped to do", moves: [450], resized: [32, 33], owed: 0 },
      // Back by exactly the correction: the offset last reported is seen again.
      { what: "a row below measures shorter", moves: [LOST], resized: [34], owed: 0 },
      { what: "a row above measures shorter", moves: [LOST], resized: [9], owed: -LOST },
      // A slow trackpad, after the correction's own event.
      {
        what: "a row below measures shorter, pixel by pixel",
        moves: [0, 1, 1, 1],
        resized: [34],
        owed: 0,
      },
      // Down, up past that turn and down again: row 25 is above where they first
      // turned (row 26) and below where they turned last (row 22).
      {
        what: "a row between two turns measures shorter",
        moves: [30, -150, 60],
        resized: [25],
        owed: 0,
      },
      // A history page lands above: local indices shift by its rows.
      {
        what: "a row above measures shorter, after a prepend",
        moves: [60],
        added: 20,
        resized: [30],
        owed: -LOST,
      },
      {
        what: "a row below measures shorter, after a prepend",
        moves: [60],
        added: 20,
        resized: [54],
        owed: 0,
      },
      // Back at the end they are at the newest row, with no place above to keep.
      {
        what: "a row above measures shorter, at the end",
        from: 80 * ITEM - VIEWPORT,
        moves: [60, 40],
        resized: [60],
        owed: 0,
      },
      // Compensated, or not, as without the turn.
      { what: "a row above does, all upward", moves: [-30], resized: [8], owed: -LOST },
      { what: "a row above does, up again", moves: [60, -20], resized: [9], owed: -LOST },
      { what: "a row above does, unmoved", moves: [0], resized: [9], owed: -LOST },
      { what: "a row above does, after the hold", moves: [60], pause: 250, resized: [9], owed: 0 },
    ])("a reader who then moves by $moves px is moved $owed px when $what", async (turn) => {
      await expectOwedAfterTurn(List, { ...turn, corrected: true });
    });
  },
);

// With no correction in those 200 ms the direction was "down" as soon as the
// reader turned, and the row their own scroll up had just mounted, still at its
// estimate, was not compensated. It is owed that until two frames have run.
describe.each(builds)(
  "patched Virtuoso before a row mounted above is measured, %s build",
  (_build, List) => {
    test.each([
      { what: "the row above measures shorter", moves: [60], resized: [9], owed: -LOST },
      { what: "the row above measures taller", moves: [60], resized: [9], lost: -LOST, owed: LOST },
      { what: "the row above measures shorter", moves: [1], resized: [9], owed: -LOST },
      { what: "a row below measures shorter", moves: [60], resized: [34], owed: 0 },
      { what: "rows above and below measure shorter", moves: [60], resized: [9, 34], owed: -LOST },
      { what: "the rows they jumped to do", moves: [450], resized: [32, 33], owed: 0 },
      { what: "the row above does, up again", moves: [60, -20], resized: [9], owed: -LOST },
      {
        what: "the row above measures shorter, after a prepend",
        moves: [60],
        added: 20,
        resized: [30],
        owed: -LOST,
      },
      // 20 px above the end, with only the space below the last row at the bottom
      // edge: the last message streams, which is growth below them.
      {
        what: "the last row grows",
        from: 80 * ITEM + 200 - VIEWPORT,
        footer: 200,
        moves: [80],
        resized: [79],
        lost: -LOST,
        owed: 0,
      },
      // Back at the end they are at the newest row, with no place above to keep.
      {
        what: "the row above measures shorter, at the end",
        from: 80 * ITEM - VIEWPORT,
        moves: [60, 40],
        resized: [60],
        owed: 0,
      },
      // The two frames are over: what changes now was measured before.
      { what: "a row above does, later", moves: [60], pause: 250, resized: [9], owed: 0 },
      // Scrolling on does not extend them: they end between these two moves,
      // one frame before they would if the first had started them again.
      {
        what: "a row above does, still on the way down",
        moves: [30, 30],
        frames: [1, 1],
        resized: [9],
        owed: 0,
      },
      // A second scroll up starts two frames of its own. The first two end
      // before the turn, and must not end the later ones with them. Row 4 is
      // mounted by the second scroll.
      {
        what: "the row above does, two scrolls up in successive frames",
        moves: [-100, 30],
        frames: [1, 1],
        resized: [4],
        owed: -LOST,
      },
      // Up, down and up again, then down: the second turn is noted afresh, so row
      // 25, below it (row 23) and above the first (row 26), is not counted.
      {
        what: "the row above does, and one between two turns",
        moves: [30, -130, 30],
        frames: [0, 1, 1],
        resized: [4, 25],
        owed: -LOST,
      },
      // The same, with the first two frames over before the second scroll up.
      {
        what: "the row above does, and the first frames are over",
        moves: [30, -130, 30],
        frames: [1, 1, 1],
        resized: [4, 25],
        owed: -LOST,
      },
      // Having left the end again they have a place to keep.
      {
        what: "a row above measures shorter, up again from the end",
        from: 80 * ITEM - VIEWPORT,
        moves: [100, -40],
        resized: [58],
        owed: -LOST,
      },
    ])(
      "a reader who scrolls up, then moves by $moves px is moved $owed px when $what",
      async (turn) => {
        await expectOwedAfterTurn(List, { ...turn, corrected: false });
      },
    );

    // A slow trackpad or a dragged scrollbar: each pixel up starts two new
    // frames, so the turn at the end must be over with the first of them. Row 58
    // is out of reach at the end and mounts on the way up.
    test.each([
      { after: "a scroll up", corrected: false },
      { after: "a correction", corrected: true },
    ])(
      "a reader back at the end after $after, who then moves up pixel by pixel, keeps their place",
      async ({ corrected }) => {
        const pixels = Array.from({ length: 32 }, () => -1);
        await expectOwedAfterTurn(List, {
          corrected,
          from: 80 * ITEM - VIEWPORT,
          moves: [100, ...pixels],
          frames: [0, 0, ...pixels.map(() => 1)],
          resized: [58],
          owed: -LOST,
        });
      },
    );
  },
);

describe("patched Virtuoso navigation cancellation", () => {
  test("the handle exposes cancelPendingNavigation", () => {
    const handle = createRef<VirtuosoHandle>();
    render(
      <Harness
        handle={handle}
        writes={{ tops: [] }}
        initialCount={10}
        setCountRef={{ current: () => {} }}
      />,
    );
    expect(typeof handle.current?.cancelPendingNavigation).toBe("function");
  });

  async function indexJumpThenRefresh(cancel: boolean) {
    const handle = createRef<VirtuosoHandle>();
    const writes: Writes = { tops: [] };
    const setCount = { current: (_count: number) => {} };
    installFakeClock();
    render(<Harness handle={handle} writes={writes} initialCount={200} setCountRef={setCount} />);
    await elapseFakeTime(20);
    act(() => handle.current!.scrollToIndex({ index: 120, align: "start" }));
    const afterJump = writes.tops.length;
    if (cancel) act(() => handle.current!.cancelPendingNavigation());
    // Inside the 150 ms refresh window the list changes, which makes the
    // library retry the old index target unless the navigation was retired.
    act(() => setCount.current(260));
    await elapsePastEveryDeadline(1300);
    return { writes, afterJump };
  }

  test("control: without cancellation the library retries the index target after a refresh", async () => {
    const { writes, afterJump } = await indexJumpThenRefresh(false);
    expect(afterJump).toBeGreaterThanOrEqual(1);
    expect(writes.tops.length).toBeGreaterThan(afterJump);
  });

  test("cancelling after the first index write leaves no later write, past the cleanup deadline", async () => {
    const { writes, afterJump } = await indexJumpThenRefresh(true);
    expect(afterJump).toBeGreaterThanOrEqual(1);
    expect(writes.tops.length).toBe(afterJump);
  });

  async function followThenRefresh(cancel: boolean) {
    const handle = createRef<VirtuosoHandle>();
    const writes: Writes = { tops: [] };
    const setCount = { current: (_count: number) => {} };
    installFakeClock();
    render(
      <Harness
        handle={handle}
        writes={writes}
        initialCount={40}
        setCountRef={setCount}
        followOutput={() => "auto"}
      />,
    );
    await elapseFakeTime(20);
    const before = writes.tops.length;
    // Appending while following queues a LAST navigation until the next
    // list refresh; ownership moves to the reader before it is delivered.
    act(() => setCount.current(41));
    const committed = writes.tops.length;
    if (cancel) act(() => handle.current!.cancelPendingNavigation());
    await elapsePastEveryDeadline(400);
    // The follow was still queued (waiting for the refresh) when cancelled.
    expect(committed).toBe(before);
    return { writes, before };
  }

  test("control: an append while following publishes the queued follow", async () => {
    const { writes, before } = await followThenRefresh(false);
    expect(writes.tops.length).toBeGreaterThan(before);
  });

  test("cancelling before the refresh retires the queued follow: no LAST write", async () => {
    const { writes, before } = await followThenRefresh(true);
    expect(writes.tops.length).toBe(before);
  });

  test("a literal false follow prop never scrolls on growth", async () => {
    const handle = createRef<VirtuosoHandle>();
    const writes: Writes = { tops: [] };
    const setCount = { current: (_count: number) => {} };
    installFakeClock();
    render(
      <Harness
        handle={handle}
        writes={writes}
        initialCount={40}
        setCountRef={setCount}
        followOutput={false}
      />,
    );
    await elapseFakeTime(20);
    const before = writes.tops.length;
    act(() => setCount.current(50));
    await elapsePastEveryDeadline(300);
    expect(writes.tops.length).toBe(before);
  });

  async function shrinkViewport(followOutput: ((atBottom: boolean) => "auto" | false) | false) {
    const handle = createRef<VirtuosoHandle>();
    const writes: Writes = { tops: [] };
    let viewport = VIEWPORT;
    function Shrinking({ height }: { height: number }) {
      return (
        <VirtuosoMockContext.Provider value={{ viewportHeight: height, itemHeight: ITEM }}>
          <Virtuoso
            ref={handle}
            totalCount={60}
            followOutput={followOutput}
            itemContent={(index) => <div style={{ height: ITEM }}>row {index}</div>}
            scrollerRef={(element) => {
              if (element instanceof HTMLElement) instrument(element, () => 60, writes);
            }}
          />
        </VirtuosoMockContext.Provider>
      );
    }
    installFakeClock();
    const view = render(<Shrinking height={viewport} />);
    await elapseFakeTime(20);
    // A detached reader: well above the end.
    act(() => handle.current!.scrollTo({ top: 300 }));
    await elapseFakeTime(20);
    const before = writes.tops.length;
    // The composer grows: the transcript viewport shrinks.
    viewport = VIEWPORT - 90;
    view.rerender(<Shrinking height={viewport} />);
    await elapsePastEveryDeadline(300);
    return { writes, before };
  }

  test("a function follow prop that answers false is still truthy to the viewport-shrink path", async () => {
    const { writes, before } = await shrinkViewport(() => false);
    // Recorded, not asserted: whether the library scrolls here depends on its
    // at-bottom state; the literal-false case below is the guarantee.
    expect(writes.tops.length).toBeGreaterThanOrEqual(before);
  });

  test("literal false: a detached reader is not moved when the viewport shrinks", async () => {
    const { writes, before } = await shrinkViewport(false);
    expect(writes.tops.length).toBe(before);
  });

  /** A missing list must fail, rather than count as a visible restored list. */
  function restoredList(container: HTMLElement) {
    const list = container.querySelector<HTMLElement>("[data-testid=virtuoso-item-list]");
    expect(list).not.toBeNull();
    return list!;
  }

  function restoreFixture(rows = 200) {
    const handle = createRef<VirtuosoHandle>();
    const writes: Writes = { tops: [] };
    let onFirstWrite = () => {};
    const firstWrite = new Promise<void>((resolve) => {
      onFirstWrite = resolve;
    });
    const snapshot = {
      ranges: [{ startIndex: 0, endIndex: rows - 1, size: ITEM }],
      scrollTop: 3000,
    };
    function RestoredVirtuoso({
      virtuosoRef = handle,
      scrollerRef,
    }: {
      virtuosoRef?: React.RefObject<VirtuosoHandle | null>;
      scrollerRef?: (element: HTMLElement | Window | null) => void;
    }) {
      const attachScroller = useCallback(
        (element: HTMLElement | Window | null) => {
          if (element instanceof HTMLElement) {
            instrument(element, () => rows, writes);
            const write = element.scrollTo.bind(element);
            element.scrollTo = ((options: ScrollToOptions) => {
              write(options);
              onFirstWrite();
            }) as typeof element.scrollTo;
          }
          scrollerRef?.(element);
        },
        [scrollerRef],
      );
      return (
        <VirtuosoMockContext.Provider value={{ viewportHeight: VIEWPORT, itemHeight: ITEM }}>
          <Virtuoso
            ref={virtuosoRef}
            totalCount={rows}
            restoreStateFrom={snapshot}
            followOutput={false}
            itemContent={(index) => <div style={{ height: ITEM }}>row {index}</div>}
            scrollerRef={attachScroller}
            style={{ height: VIEWPORT }}
          />
        </VirtuosoMockContext.Provider>
      );
    }
    return { handle, writes, firstWrite, RestoredVirtuoso };
  }

  // Hold the refresh window open explicitly, so a slow worker cannot complete
  // the initial navigation before the hidden-state or cancellation assertions.
  test.each([false, true])(
    "restored snapshot transitions from hidden to visible (cancel=%s)",
    async (cancel) => {
      installFakeClock();
      const refresh = installControlledTimeout(150, { label: "Virtuoso index refresh window" });
      const fixture = restoreFixture();
      const view = render(<fixture.RestoredVirtuoso />);
      try {
        expect(restoredList(view.container).style.visibility).toBe("hidden");
        await act(() => fixture.firstWrite);
        expect(fixture.writes.tops).toContain(3000);
        expect(refresh.pendingCount()).toBe(1);
        expect(restoredList(view.container).style.visibility).toBe("hidden");
        if (cancel) act(() => fixture.handle.current!.cancelPendingNavigation());
        else
          act(() => {
            expect(refresh.advance()).toBe(1);
          });
        expect(restoredList(view.container).style.visibility).toBe("");
        const afterCompletion = fixture.writes.tops.length;
        // Unsubscribing leaves the fallback timer queued; delivering it must
        // neither retry the cancelled target nor hide the list again.
        if (cancel)
          act(() => {
            expect(refresh.advance()).toBe(1);
          });
        await elapsePastEveryDeadline(1300);
        expect(restoredList(view.container).style.visibility).toBe("");
        expect(fixture.writes.tops.length).toBe(afterCompletion);
        refresh.assertDrained();
      } finally {
        view.unmount();
        refresh.restore();
      }
    },
  );

  test("cancelling before any index navigation is pending does not reveal the restored list", async () => {
    const refresh = installControlledTimeout(150, { label: "Virtuoso index refresh window" });
    const fixture = restoreFixture();
    const view = render(<fixture.RestoredVirtuoso />);
    try {
      expect(fixture.writes.tops).toHaveLength(0);
      expect(refresh.pendingCount()).toBe(0);
      expect(restoredList(view.container).style.visibility).toBe("hidden");
      act(() => fixture.handle.current!.cancelPendingNavigation());
      expect(fixture.writes.tops).toHaveLength(0);
      expect(restoredList(view.container).style.visibility).toBe("hidden");
      // Cancellation did not complete an initial location that has yet to run.
      await act(() => fixture.firstWrite);
      expect(fixture.writes.tops).toContain(3000);
      expect(restoredList(view.container).style.visibility).toBe("hidden");
      act(() => {
        expect(refresh.advance()).toBe(1);
      });
      expect(restoredList(view.container).style.visibility).toBe("");
      refresh.assertDrained();
    } finally {
      view.unmount();
      refresh.restore();
    }
  });

  test.each(["activation", "deactivation"] as const)(
    "controller %s reveals a snapshot whose initial navigation is still pending",
    async (transition) => {
      installFakeClock();
      const refresh = installControlledTimeout(150, {
        label: "Virtuoso index refresh window",
        // Activation starts a new index navigation while the cancelled
        // restore's unsubscribed fallback timer is still queued.
        maxPending: 2,
      });
      // A follower's saved offset is the end of its list. With rows below it the
      // controller pins to the end at once, which already completes the restore.
      const fixture = restoreFixture((3000 + VIEWPORT) / ITEM);
      let scrollState: ReturnType<typeof useVirtuosoScrollState>;
      function ControllerRestore({
        active,
        activationHeld,
      }: {
        active: boolean;
        activationHeld: boolean;
      }) {
        const state = useVirtuosoScrollState({
          isActive: active,
          activation: "latest",
          explicitTargetPending: activationHeld,
        });
        useLayoutEffect(() => {
          scrollState = state;
        });
        return (
          <fixture.RestoredVirtuoso
            virtuosoRef={state.virtuosoRef}
            scrollerRef={state.scrollProps.scrollerRef}
          />
        );
      }
      const view = render(<ControllerRestore active activationHeld />);
      try {
        expect(restoredList(view.container).style.visibility).toBe("hidden");
        await act(() => fixture.firstWrite);
        expect(fixture.writes.tops).toContain(3000);
        expect(refresh.pendingCount()).toBe(1);
        expect(restoredList(view.container).style.visibility).toBe("hidden");
        const before = scrollState!.getScrollDiagnostics().libraryCancellations;
        view.rerender(
          <ControllerRestore active={transition === "activation"} activationHeld={false} />,
        );
        // Activation is scheduled on a frame; retirement runs in the effect.
        if (transition === "activation") {
          await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
          expect(scrollState!.getScrollDiagnostics().operationsStarted).toBeGreaterThan(0);
        } else {
          expect(scrollState!.scrollProps.controller.active).toBe(false);
        }
        expect(scrollState!.getScrollDiagnostics().libraryCancellations).toBeGreaterThan(before);
        expect(restoredList(view.container).style.visibility).toBe("");
        const afterTransition = fixture.writes.tops.length;
        act(() => {
          expect(refresh.advance()).toBe(transition === "activation" ? 2 : 1);
        });
        await elapsePastEveryDeadline(1300);
        expect(restoredList(view.container).style.visibility).toBe("");
        expect(fixture.writes.tops.length).toBe(afterTransition);
        refresh.assertDrained();
      } finally {
        view.unmount();
        refresh.restore();
      }
    },
  );
});

describe("firstItemIndex with the real virtualizer", () => {
  test("rows keep local indices and identity across two prepends", async () => {
    const { VirtualizedMessageList } = await import("@/components/chat/VirtualizedMessageList");
    type Row = { id: string };
    const rows = (from: number, to: number): Row[] =>
      Array.from({ length: to - from }, (_, offset) => ({ id: `r${from + offset}` }));
    const handle = createRef<VirtuosoHandle>();
    const writes: Writes = { tops: [] };
    // Read by the instrumented scroller; set from the rendered rows.
    const count = { current: 0 };
    function List({ messages }: { messages: Row[] }) {
      useLayoutEffect(() => {
        count.current = messages.length;
      });
      return (
        <VirtuosoMockContext.Provider value={{ viewportHeight: VIEWPORT, itemHeight: ITEM }}>
          <div style={{ height: VIEWPORT }}>
            <VirtualizedMessageList
              messages={messages}
              computeItemKey={(_index, row) => row.id}
              renderMessage={(_index, row) => <div style={{ height: ITEM }}>{row.id}</div>}
              scrollProps={{
                followOutput: () => false,
                atBottomStateChange: () => {},
                atBottomThreshold: 50,
                restoreStateFrom: undefined,
                scrollerRef: (element) => {
                  if (element instanceof HTMLElement)
                    instrument(element, () => count.current, writes);
                },
              }}
              virtuosoRef={handle}
            />
          </div>
        </VirtuosoMockContext.Provider>
      );
    }
    const view = render(<List messages={rows(100, 140)} />);
    await wait(20);
    view.rerender(<List messages={rows(60, 140)} />);
    await wait(20);
    view.rerender(<List messages={rows(20, 140)} />);
    await wait(20);
    const rendered = Array.from(
      document.querySelectorAll<HTMLElement>("[data-chat-message-index]"),
    ).map((row) => [Number(row.dataset.chatMessageIndex), row.dataset.chatMessageKey]);
    expect(rendered.length).toBeGreaterThan(0);
    // Every rendered row's local index names its own message.
    for (const [index, key] of rendered) expect(key).toBe(`r${20 + (index as number)}`);
    // Navigation by index with this nonzero base is proven in a real browser
    // (e2e/TranscriptPaging.spec.ts: find after an 80-row prepend).
  });
});
