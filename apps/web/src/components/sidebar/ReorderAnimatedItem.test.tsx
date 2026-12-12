import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { ReorderAnimatedItem } from "./ReorderAnimatedItem";

const ROW_HEIGHT = 40;
const originalOffsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
const originalAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
const animate = mock(function (this: HTMLElement) {
  return { playState: "finished", cancel() {} } as unknown as Animation;
});

beforeEach(() => {
  // happy-dom lays nothing out: each item sits one row below the one before it.
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.hasAttribute("data-reorder-item")) return 0;
      return Array.from(this.parentElement?.children ?? []).indexOf(this) * ROW_HEIGHT;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
});

afterEach(() => {
  cleanup();
  animate.mockClear();
  if (originalOffsetTop)
    Object.defineProperty(HTMLElement.prototype, "offsetTop", originalOffsetTop);
  if (originalAnimate) Object.defineProperty(HTMLElement.prototype, "animate", originalAnimate);
  else delete (HTMLElement.prototype as { animate?: unknown }).animate;
});

function List({ order, animated }: { order: readonly string[]; animated: boolean }) {
  return (
    <div>
      {order.map((id, index) => (
        <ReorderAnimatedItem key={id} position={index} animate={animated}>
          <span>{id}</span>
        </ReorderAnimatedItem>
      ))}
    </div>
  );
}

/** Each animated item's text and the offset it starts from. */
function movements(): Array<[string, string]> {
  return animate.mock.contexts.map((element, call) => {
    const [[from]] = animate.mock.calls[call] as unknown as [[{ transform: string }]];
    return [(element as HTMLElement).textContent ?? "", from.transform];
  });
}

test("an item that moves slides from its old place to its new one", () => {
  const view = render(<List order={["a", "b", "c"]} animated />);
  expect(animate).not.toHaveBeenCalled();

  view.rerender(<List order={["c", "a", "b"]} animated />);
  expect(movements().sort()).toEqual([
    ["a", "translateY(-40px)"],
    ["b", "translateY(-40px)"],
    ["c", "translateY(80px)"],
  ]);
});

test("a re-render that moves nothing animates nothing", () => {
  const view = render(<List order={["a", "b"]} animated />);
  view.rerender(<List order={["a", "b"]} animated />);
  expect(animate).not.toHaveBeenCalled();
});

test("a list ordered by hand moves without animating", () => {
  const view = render(<List order={["a", "b"]} animated={false} />);
  view.rerender(<List order={["b", "a"]} animated={false} />);
  expect(animate).not.toHaveBeenCalled();
});

test("leaving the animated order still slides the items back, then stops animating", () => {
  const view = render(<List order={["b", "a"]} animated />);
  view.rerender(<List order={["a", "b"]} animated={false} />);
  expect(movements().sort()).toEqual([
    ["a", "translateY(40px)"],
    ["b", "translateY(-40px)"],
  ]);

  animate.mockClear();
  view.rerender(<List order={["b", "a"]} animated={false} />);
  expect(animate).not.toHaveBeenCalled();
});

test("a mid-flight reorder cancels the old movement and starts at its visual position", () => {
  const view = render(<List order={["a", "b"]} animated />);
  const cancel = mock(() => {});
  animate.mockReturnValueOnce({ playState: "running", cancel } as unknown as Animation);
  view.rerender(<List order={["b", "a"]} animated />);
  const moving = animate.mock.contexts[0] as HTMLElement;
  const rect = moving.getBoundingClientRect();
  moving.getBoundingClientRect = () => ({
    ...rect,
    top: moving.offsetTop + (cancel.mock.calls.length === 0 ? -15 : 0),
  });

  animate.mockClear();
  view.rerender(<List order={["a", "b"]} animated />);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(movements().sort()).toEqual([
    ["a", "translateY(40px)"],
    ["b", "translateY(-55px)"],
  ]);
});

test("reduced motion suppresses movement when an enabled list reorders", () => {
  const matchMedia = window.matchMedia;
  const preference = matchMedia.call(window, "(prefers-reduced-motion: reduce)");
  Object.defineProperty(preference, "matches", { value: true });
  window.matchMedia = mock(() => preference);
  try {
    const view = render(<List order={["a", "b"]} animated />);
    view.rerender(<List order={["b", "a"]} animated />);
    expect(view.getAllByText(/^[ab]$/).map((item) => item.textContent)).toEqual(["b", "a"]);
    expect(animate).not.toHaveBeenCalled();
  } finally {
    window.matchMedia = matchMedia;
  }
});
