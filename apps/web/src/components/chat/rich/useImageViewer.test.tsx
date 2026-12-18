import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useImageViewer, type ImageViewState } from "./useImageViewer";

// happy-dom decodes data URLs by itself; a blob URL it cannot read leaves
// every load event to the test.
const SRC = "blob:screenshot";

// happy-dom has no layout: the stage reports this size, and the fake
// ResizeObserver notifies on observe (as browsers do) and on `resizeStage`.
let stageSize = { width: 800, height: 600 };
const observers = new Set<() => void>();
const realResizeObserver = globalThis.ResizeObserver;

function resizeStage(width: number, height: number) {
  stageSize = { width, height };
  act(() => {
    for (const notify of Array.from(observers)) notify();
  });
}

beforeEach(() => {
  stageSize = { width: 800, height: 600 };
  observers.clear();
  globalThis.ResizeObserver = class {
    private notify: (() => void) | null = null;
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe() {
      this.notify = () => this.callback([], this as unknown as ResizeObserver);
      observers.add(this.notify);
      this.notify();
    }
    unobserve() {}
    disconnect() {
      if (this.notify) observers.delete(this.notify);
    }
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = realResizeObserver;
});

function Host({
  active = true,
  restoreView,
  onViewChange,
}: {
  active?: boolean;
  restoreView?: () => ImageViewState | null;
  onViewChange?: (view: ImageViewState) => void;
}) {
  const viewer = useImageViewer({
    active,
    src: SRC,
    title: "screenshot",
    onError: () => undefined,
    restoreView,
    onViewChange,
  });
  return (
    <div onKeyDown={viewer.onKeyDown}>
      <div role="toolbar">{viewer.controls}</div>
      {viewer.natural && <output>{Math.round(viewer.currentScale * 1000) / 10}%</output>}
      {viewer.stage}
    </div>
  );
}

/** Size the stage, give the image natural dimensions and fire its load. */
function load(width: number, height: number) {
  const image = screen.getByRole("img", { name: "screenshot" }) as HTMLImageElement;
  const stage = image.parentElement!;
  Object.defineProperties(stage, {
    clientWidth: { configurable: true, get: () => stageSize.width },
    clientHeight: { configurable: true, get: () => stageSize.height },
  });
  stage.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: stageSize.width, height: stageSize.height }) as DOMRect;
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: width },
    naturalHeight: { configurable: true, value: height },
  });
  fireEvent.load(image);
  return { image, stage };
}

const button = (name: string) => screen.getByRole("button", { name });

function drag(stage: HTMLElement, dx: number, dy: number) {
  fireEvent.pointerDown(stage, { pointerId: 1, button: 0, clientX: 0, clientY: 0 });
  fireEvent.pointerMove(stage, { pointerId: 1, clientX: dx, clientY: dy });
  fireEvent.pointerUp(stage, { pointerId: 1 });
}

function wheel(stage: HTMLElement, init: WheelEventInit & { clientX: number; clientY: number }) {
  const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
  // happy-dom's WheelEvent omits the pointer position and modifier keys.
  Object.defineProperties(event, {
    clientX: { value: init.clientX },
    clientY: { value: init.clientY },
    ctrlKey: { value: Boolean(init.ctrlKey) },
  });
  act(() => {
    stage.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
}

describe("useImageViewer", () => {
  test("toolbar and keyboard steps keep their direction after the pane grows past a tiny fit", () => {
    stageSize = { width: 400, height: 500 };
    render(<Host />);
    // A 20,000 px screenshot fits a 500 px stage at 2.5 %, below the usual 5 % minimum.
    const { image, stage } = load(400, 20000);
    expect(screen.getByText("2.5%")).toBeTruthy();
    // Enter free mode at the fitted scale.
    fireEvent.click(button("Zoom in"));
    fireEvent.click(button("Zoom out"));
    expect(image.style.height).toBe("500px");

    // The pane grows: the fit is now 6 %, above the user's 2.5 %.
    resizeStage(400, 1200);
    fireEvent.click(button("Zoom out"));
    expect(image.style.height).toBe("500px");
    fireEvent.keyDown(stage, { key: "-" });
    expect(image.style.height).toBe("500px");
    fireEvent.click(button("Zoom in"));
    expect(image.style.height).toBe("625px");
    fireEvent.keyDown(stage, { key: "+" });
    expect(parseFloat(image.style.height)).toBeCloseTo(781.25, 2);
  });

  test("a drag past each edge leaves part of the image in view", () => {
    render(<Host />);
    const { image, stage } = load(100, 100);
    fireEvent.click(button("Original size"));
    expect(image.style.transform).toBe("translate(350px, 250px)");
    drag(stage, 5000, 5000);
    // 32 px of the image stays inside the 800 × 600 stage.
    expect(image.style.transform).toBe("translate(768px, 568px)");
    drag(stage, -10000, -10000);
    expect(image.style.transform).toBe("translate(-68px, -68px)");
  });

  test("wheel panning is bounded and Ctrl+wheel zooms around the cursor", () => {
    render(<Host />);
    const { image, stage } = load(100, 100);
    fireEvent.click(button("Original size"));
    wheel(stage, { deltaX: -5000, clientX: 400, clientY: 300 });
    expect(image.style.transform).toBe("translate(768px, 250px)");
    fireEvent.click(button("Original size"));
    wheel(stage, { ctrlKey: true, deltaY: -100, clientX: 400, clientY: 300 });
    expect(image.style.width).toBe("125px");
    expect(image.style.transform).toBe("translate(337.5px, 237.5px)");
  });

  test("shrinking the pane keeps a stationary zoomed image in view at its scale", () => {
    stageSize = { width: 1200, height: 600 };
    render(<Host />);
    const { image } = load(200, 200);
    fireEvent.click(button("Original size"));
    expect(image.style.transform).toBe("translate(500px, 200px)");
    resizeStage(400, 600);
    expect(image.style.width).toBe("200px");
    expect(image.style.transform).toBe("translate(368px, 200px)");
  });

  test("a pane resized while inactive is bounded when it becomes active again", () => {
    stageSize = { width: 1200, height: 600 };
    const view = render(<Host />);
    const { image } = load(200, 200);
    fireEvent.click(button("Original size"));
    view.rerender(<Host active={false} />);
    resizeStage(400, 600);
    expect(image.style.transform).toBe("translate(500px, 200px)");
    view.rerender(<Host />);
    expect(image.style.transform).toBe("translate(368px, 200px)");
    expect(image.style.width).toBe("200px");
  });

  test("restores a saved view only for an image of the same dimensions", () => {
    const store: { saved: ImageViewState | null } = { saved: null };
    const host = (
      <Host restoreView={() => store.saved} onViewChange={(view) => void (store.saved = view)} />
    );
    const view = render(host);
    const first = load(960, 2400);
    fireEvent.click(button("Original size"));
    drag(first.stage, 20, 100);
    expect(first.image.style.transform).toBe("translate(-60px, -800px)");
    expect(store.saved).toEqual({
      zoom: { mode: "free", scale: 1, x: -60, y: -800 },
      width: 960,
      height: 2400,
    });

    // A remount (a live preview reloading) restores the same picture's view.
    view.unmount();
    const again = render(host);
    const restored = load(960, 2400);
    expect(restored.image.style.width).toBe("960px");
    expect(restored.image.style.transform).toBe("translate(-60px, -800px)");

    // A different picture opens fitted.
    again.unmount();
    render(host);
    const other = load(500, 500);
    expect(other.image.style.width).toBe("");
    expect(button("Fit to window").getAttribute("aria-pressed")).toBe("true");
  });
});
