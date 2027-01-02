import { expect, test, type Page } from "@playwright/test";
import { holdPageTime } from "./held-time";
import { correctionsOver, tailSettled } from "./scroll-quiet";
import { holdFramesBack, waitForFrames } from "./slow-frames";

// The wait the scroll tests set themselves up with (`correctionsOver`). What it
// promises is checked here, on the transcript those tests use.

const scrollerSelector = '[data-transcript-scroller="true"]';

/** The transcript at its end, with the reader scrolled 600 px up from it. */
async function openReleased(page: Page) {
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.goto("/streaming-transcript?long=1");
  const scroller = page.locator(scrollerSelector);
  await expect(scroller).toBeVisible();
  await tailSettled(scroller);
  await scroller.evaluate((element) => {
    element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    element.scrollTop -= 600;
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
    window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  await correctionsOver(scroller);
  return scroller;
}

// Flake 11178. A busy machine ran no frame for longer than the wait's 250 ms,
// while a jump still needed a dozen of them to settle.
test("the wait for corrections outlasts a list whose frames are held back", async ({ page }) => {
  const scroller = await openReleased(page);
  await holdFramesBack(page, 400);
  const jumpedTo = await scroller.evaluate((element) => {
    element.scrollTo({ top: element.scrollHeight / 2, behavior: "instant" });
    return element.scrollTop;
  });
  await correctionsOver(scroller);
  const place = () =>
    scroller.evaluate((element) => ({
      top: element.scrollTop,
      height: element.scrollHeight,
      rows: Array.from(element.querySelectorAll<HTMLElement>("[data-index]"), (row) => [
        row.dataset.index,
        row.dataset.knownSize,
      ]),
    }));
  const ended = await place();
  await waitForFrames(page, 10);
  expect(await place()).toEqual(ended);
  // Not vacuous: the list had far to go when the wait began.
  expect(jumpedTo - ended.top).toBeGreaterThan(1000);
});

// On the page's own clock, so that it says the same on a busy machine.
test("the wait for corrections ends with the hold on a list that has settled", async ({ page }) => {
  const scroller = await openReleased(page);
  const time = await holdPageTime(page);
  // The wait listens from its start to its end.
  await scroller.evaluate((element) => {
    const listen = element.addEventListener.bind(element);
    const unlisten = element.removeEventListener.bind(element);
    element.addEventListener = (type: string, listener: EventListener) => {
      element.dataset.waitBegan = String(performance.now());
      listen(type, listener);
    };
    element.removeEventListener = (type: string, listener: EventListener) => {
      element.dataset.waitEnded = String(performance.now());
      unlisten(type, listener);
    };
  });
  const over = correctionsOver(scroller);
  await expect(scroller).toHaveAttribute("data-wait-began");
  await time.advance(1_000);
  await over;
  const took = await scroller.evaluate(
    (element) => Number(element.dataset.waitEnded) - Number(element.dataset.waitBegan),
  );
  // The 250 ms of the hold, and the frame that finds it over.
  expect(took).toBeGreaterThanOrEqual(250);
  expect(took).toBeLessThan(300);
});
