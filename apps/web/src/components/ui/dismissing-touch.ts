/**
 * Keeps focus where a dismissed overlay returns it when a touch dismissed it.
 *
 * An overlay closes on the touch's `pointerdown` and gives focus back once its
 * closing animation ends. The browser sends that touch's `mousedown` only when
 * the finger lifts. A finger that stays down longer than the animation
 * therefore moves focus again, from the trigger to whatever lies under it or
 * to the page. That one `mousedown` must not move focus. The next touch or
 * click is its own gesture and is left alone.
 */
export function keepFocusThroughDismissingTouch(pointerDown: PointerEvent): void {
  if (pointerDown.pointerType !== "touch") return;
  const gesture = new AbortController();
  const options = { capture: true, signal: gesture.signal };
  const end = () => gesture.abort();
  document.addEventListener(
    "mousedown",
    (event) => {
      event.preventDefault();
      end();
    },
    options,
  );
  document.addEventListener("pointerdown", end, options);
  document.addEventListener("pointercancel", end, options);
}
