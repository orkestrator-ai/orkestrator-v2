import { afterEach, describe, expect, mock, test } from "bun:test";
import { TranscriptScrollController } from "./transcript-scroll-controller";

const disposals: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposals.splice(0).reverse()) dispose();
});

/**
 * One rendering step at a time: the frame callbacks, then the resize observers
 * whose observation began since their last delivery, then the paint.
 */
function renderingSteps() {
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
    for (const observer of observers) observer.deliver();
  };
}

/** A reader held 80 px below the top of the viewport by a history navigation. */
function heldReader() {
  const paint = renderingSteps();
  let top = 1_920;
  const scroller = document.createElement("div");
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => 5_000 },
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
    { initialWantsFollow: false },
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
  };
}

describe("a held place at the end of a frame", () => {
  test("a compensation that runs after the operation's frame is not painted", () => {
    const view = heldReader();
    view.compensateNextFrame(-246);
    view.paint();
    expect(view.offset()).toBe(80);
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
