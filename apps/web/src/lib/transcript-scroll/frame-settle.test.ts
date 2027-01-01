import { afterEach, describe, expect, mock, test } from "bun:test";
import { TranscriptScrollController, type OperationBudget } from "./transcript-scroll-controller";

const disposals: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposals.splice(0).reverse()) dispose();
});

/**
 * One rendering step at a time: the frame callbacks, then the resize observers
 * whose observation began since their last delivery, then the paint. Without
 * `delivers` no observer reports, as for a scroller that has no box.
 */
function renderingSteps(delivers: boolean) {
  const { ResizeObserver, requestAnimationFrame, cancelAnimationFrame } = globalThis;
  const observers = new Set<{ pending: Set<Element>; deliver(): void }>();
  const callbacks = new Map<number, FrameRequestCallback>();
  let id = 0;
  globalThis.ResizeObserver = class {
    pending = new Set<Element>();
    constructor(private readonly callback: ResizeObserverCallback) {
      observers.add(this);
    }
    observe(element: Element) {
      this.pending.add(element);
    }
    unobserve(element: Element) {
      this.pending.delete(element);
    }
    disconnect() {
      this.pending.clear();
    }
    deliver() {
      const entries = Array.from(this.pending, (target) => ({ target }) as ResizeObserverEntry);
      this.pending.clear();
      if (entries.length > 0) this.callback(entries, this as unknown as ResizeObserver);
    }
  } as unknown as typeof ResizeObserver;
  globalThis.requestAnimationFrame = (callback) => {
    callbacks.set(++id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (frame) => void callbacks.delete(frame);
  disposals.push(() => {
    Object.assign(globalThis, { ResizeObserver, requestAnimationFrame, cancelAnimationFrame });
    expect(callbacks.size).toBe(0);
  });
  return () => {
    for (const [frame, callback] of Array.from(callbacks)) {
      if (callbacks.delete(frame)) callback(performance.now());
    }
    if (delivers) for (const observer of observers) observer.deliver();
  };
}

/** A reader held 80 px below the top of the viewport by a history navigation. */
function heldReader({
  delivers = true,
  budget,
}: { delivers?: boolean; budget?: OperationBudget } = {}) {
  const paint = renderingSteps(delivers);
  let top = 1_920;
  let height = 5_000;
  const scroller = document.createElement("div");
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => height },
    clientHeight: { get: () => 600 },
    clientWidth: { get: () => 800 },
    scrollTop: {
      get: () => top,
      set: (value: number) => {
        top = value;
      },
    },
  });
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }) as DOMRect;
  scroller.innerHTML = '<div data-chat-message-index="5" data-chat-message-key="k5"></div>';
  const row = scroller.firstElementChild as HTMLElement;
  row.getBoundingClientRect = () =>
    ({ top: 2_000 - top, bottom: 2_200 - top, height: 200 }) as DOMRect;
  document.body.append(scroller);
  const controller = new TranscriptScrollController(
    {
      current: {
        scrollToIndex: mock(() => {}),
        scrollTo: mock(() => {}),
        cancelPendingNavigation: mock(() => {}),
      },
    },
    { initialWantsFollow: false, budget },
  );
  controller.attachScroller(scroller);
  disposals.push(() => {
    controller.dispose();
    scroller.remove();
  });
  paint();
  controller.navigateTo({ kind: "row", index: 5, key: "k5", offsetPx: 80 }, "history");
  return {
    controller,
    scroller,
    paint,
    offset: () => row.getBoundingClientRect().top,
    /** Virtuoso compensating, in a frame it requested after the operation's own. */
    compensateNextFrame: (by: number) =>
      requestAnimationFrame(() => {
        top += by;
      }),
    /** Rows below the reader measuring taller, after the operation's own frame. */
    growBelowNextFrame: (by: number) =>
      requestAnimationFrame(() => {
        height += by;
      }),
  };
}

describe("a held place at the end of a frame", () => {
  test("a compensation that runs after the operation's frame is not painted", () => {
    const view = heldReader();
    view.compensateNextFrame(-246);
    view.paint();
    expect(view.offset()).toBe(80);
  });

  test("a compensation in the frame that would converge is not painted either", () => {
    const view = heldReader();
    view.paint();
    view.compensateNextFrame(-246);
    view.paint();
    expect(view.offset()).toBe(80);
    // Moved, so not converged: two quiet frames have to pass again.
    view.paint();
    expect(view.controller.currentOwner).toBe("history");
    view.paint();
    expect(view.controller.currentOwner).toBeNull();
    expect(view.controller.diagnostics()).toMatchObject({ converged: 1, writes: 1 });
    expect(view.offset()).toBe(80);
  });

  test("a height change in the frame that would converge keeps the place held", () => {
    const view = heldReader();
    view.paint();
    view.growBelowNextFrame(120);
    view.paint();
    expect(view.controller.currentOwner).toBe("history");
    view.compensateNextFrame(-246);
    view.paint();
    expect(view.offset()).toBe(80);
  });

  test("the reader's own movement in the frame that would converge is left alone", () => {
    const view = heldReader();
    view.paint();
    requestAnimationFrame(() => {
      view.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
      view.scroller.scrollTop -= 100;
    });
    view.paint();
    expect(view.controller.diagnostics()).toMatchObject({ cancelled: 1, converged: 0, writes: 0 });
    expect(view.offset()).toBe(180);
  });

  test("converging in the budget's last frame is not an expiry", () => {
    const view = heldReader({ budget: { maxFrames: 2, maxMs: 750 } });
    view.paint();
    view.paint();
    expect(view.controller.diagnostics()).toMatchObject({ converged: 1, expired: 0 });
  });

  test("a correction at the end of the budget's last frame does not extend it again", () => {
    const view = heldReader({ budget: { maxFrames: 2, maxMs: 750 } });
    view.paint();
    view.compensateNextFrame(-246);
    view.paint();
    expect(view.offset()).toBe(80);
    view.paint();
    expect(view.controller.diagnostics()).toMatchObject({ converged: 0, expired: 1 });
  });

  test("without a delivery one more stable frame converges", () => {
    const view = heldReader({ delivers: false });
    view.paint();
    view.paint();
    expect(view.controller.currentOwner).toBe("history");
    view.paint();
    expect(view.controller.currentOwner).toBeNull();
    expect(view.controller.diagnostics()).toMatchObject({ converged: 1, writes: 0 });
  });

  test("the reader's own movement in that frame is left alone", () => {
    const view = heldReader();
    requestAnimationFrame(() => {
      view.scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
      view.scroller.scrollTop -= 100;
    });
    view.paint();
    expect(view.controller.currentOwner).toBeNull();
    expect(view.offset()).toBe(180);
  });

  test("holding a place that does not move still converges, and then stops", () => {
    const view = heldReader();
    for (let frame = 0; frame < 4; frame += 1) view.paint();
    expect(view.controller.diagnostics()).toMatchObject({ converged: 1, writes: 0 });
    view.compensateNextFrame(-246);
    view.paint();
    expect(view.offset()).toBe(326);
  });
});
