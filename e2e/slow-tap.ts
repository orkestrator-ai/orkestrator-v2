import type { Page } from "@playwright/test";

/**
 * Lands a finger at a point of the page and leaves it there. The returned
 * function lifts it and resolves once the tap's `mousedown`, which the browser
 * sends only after the lift, has been handled and has or has not moved focus.
 * A tap that sends no `mousedown` never resolves, so the test fails instead of
 * reading focus too early.
 */
export async function landFinger(
  page: Page,
  point: { x: number; y: number },
): Promise<() => Promise<void>> {
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  return async () => {
    const mouseDown = await page.evaluateHandle(() => ({
      handled: new Promise<void>((resolve) => {
        // The browser moves focus after the last listener, so report from a new task.
        window.addEventListener("mousedown", () => setTimeout(resolve), {
          capture: true,
          once: true,
        });
      }),
    }));
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await mouseDown.evaluate(({ handled }) => handled);
    await touch.detach();
  };
}
