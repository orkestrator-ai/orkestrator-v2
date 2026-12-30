import type { Locator } from "@playwright/test";

/**
 * Resolves once `scroller` has not scrolled for five consecutive rendered
 * frames. A wheel's animation (which can restart around writes, and so end
 * more than once) or a layout correction emits a scroll event every frame it
 * moves the list, so quiet frames mean both are over. Counted in frames, so a
 * slow page waits longer rather than resolving early.
 */
export async function scrollQuiet(scroller: Locator) {
  await scroller.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        let quietFrames = 0;
        const onScroll = () => {
          quietFrames = 0;
        };
        element.addEventListener("scroll", onScroll);
        const frame = () => {
          if (++quietFrames < 5) {
            requestAnimationFrame(frame);
            return;
          }
          element.removeEventListener("scroll", onScroll);
          resolve();
        };
        requestAnimationFrame(frame);
      }),
  );
}
