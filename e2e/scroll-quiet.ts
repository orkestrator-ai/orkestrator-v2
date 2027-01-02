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

/**
 * Resolves once the list has shown its latest row at an unchanged size for
 * eight consecutive frames. A list being opened first shows estimated rows and
 * shrinks as it measures them: a release given then is taken back when the
 * browser clamps the offset to the shorter list (flakes 0207 and 0631). Eight
 * frames alone did not say whether that was over.
 */
export async function tailSettled(scroller: Locator) {
  await scroller.evaluate(
    (element) =>
      new Promise<void>((resolve) => {
        let height = -1;
        let quietFrames = 0;
        const frame = () => {
          const end = element.scrollHeight - element.clientHeight;
          const atTail =
            element.querySelector("[data-chat-message-index]") !== null &&
            end - element.scrollTop < 2;
          quietFrames = atTail && element.scrollHeight === height ? quietFrames + 1 : 0;
          height = element.scrollHeight;
          if (quietFrames >= 8) resolve();
          else requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
      }),
  );
}

/** Longer than the 200 ms for which Virtuoso holds its scroll direction. */
const DIRECTION_HOLD_MS = 250;

/**
 * Resolves once `scroller` has not scrolled for longer than Virtuoso holds its
 * scroll direction, nor for five consecutive rendered frames. Every scroll
 * starts both waits again.
 *
 * - **The time.** For 200 ms after a `scrollBy` of its own, Virtuoso keeps the
 *   direction it had. Until our patch tracked a reader who turns in that time, it
 *   took their downward scroll for upward too, and moved the list by what the
 *   newly measured rows differ from their estimate (flake 10971). It is a timer,
 *   as Virtuoso's is, set after it and for longer, so on a slow page it also ends
 *   after it.
 * - **The frames.** A jump settles in steps, and each needs frames: rows mount, are
 *   measured up to two frames later, and the correction's `scroll` event comes with
 *   the next. When a busy machine holds those frames back, the time alone passes
 *   between two steps, thousands of pixels from where the list settles (flake
 *   11178).
 */
export async function correctionsOver(scroller: Locator) {
  await scroller.evaluate(
    (element, holdMs) =>
      new Promise<void>((resolve) => {
        let quietFrames = 0;
        let held = false;
        let timer: ReturnType<typeof setTimeout>;
        const restart = () => {
          quietFrames = 0;
          held = false;
          clearTimeout(timer);
          timer = setTimeout(() => {
            held = true;
          }, holdMs);
        };
        element.addEventListener("scroll", restart);
        restart();
        const frame = () => {
          quietFrames += 1;
          if (quietFrames < 5 || !held) {
            requestAnimationFrame(frame);
            return;
          }
          element.removeEventListener("scroll", restart);
          resolve();
        };
        requestAnimationFrame(frame);
      }),
    DIRECTION_HOLD_MS,
  );
}
