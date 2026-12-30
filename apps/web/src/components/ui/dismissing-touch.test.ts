import { expect, test } from "bun:test";
import { keepFocusThroughDismissingTouch } from "./dismissing-touch";

const touch = () => new PointerEvent("pointerdown", { pointerType: "touch" });
/** Whether a `mousedown` now may still move focus. */
function mouseDownMovesFocus() {
  return document.body.dispatchEvent(
    new MouseEvent("mousedown", { bubbles: true, cancelable: true }),
  );
}

test("only the dismissing touch's own mousedown is kept from moving focus", () => {
  keepFocusThroughDismissingTouch(touch());
  expect(mouseDownMovesFocus()).toBe(false);
  expect(mouseDownMovesFocus()).toBe(true);
});

test("a touch that ends without a mousedown leaves the next gesture alone", () => {
  for (const next of ["pointerdown", "pointercancel"]) {
    keepFocusThroughDismissingTouch(touch());
    document.body.dispatchEvent(new PointerEvent(next, { bubbles: true }));
    expect(mouseDownMovesFocus()).toBe(true);
  }
});

test("a mouse keeps its own order: its mousedown comes before focus returns", () => {
  keepFocusThroughDismissingTouch(new PointerEvent("pointerdown", { pointerType: "mouse" }));
  expect(mouseDownMovesFocus()).toBe(true);
});
