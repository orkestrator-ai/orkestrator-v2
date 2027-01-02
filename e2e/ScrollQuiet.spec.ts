import { expect, test, type Locator, type Page } from "@playwright/test";
import { holdPageTime } from "./held-time";
import { correctionsOver, tailSettled } from "./scroll-quiet";
import { holdFramesBack, waitForFrames } from "./slow-frames";

// The wait the scroll tests set themselves up with (`correctionsOver`). What it
// promises is checked here, on the transcript those tests use, and so is the
// helper that holds frames back for it.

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

/**
 * Starts the wait with the page's clock stopped, so that the times it takes are
 * the same on a busy machine. `ended` is the page's time at which it was over.
 */
async function startTimedWait(page: Page, scroller: Locator) {
  const time = await holdPageTime(page);
  // The wait listens from its start to its end.
  await scroller.evaluate((element) => {
    const listen = element.addEventListener.bind(element);
    const unlisten = element.removeEventListener.bind(element);
    let waiting: EventListener | undefined;
    element.addEventListener = (type: string, listener: EventListener) => {
      if (!waiting) {
        waiting = listener;
        element.dataset.waitBegan = String(performance.now());
      }
      listen(type, listener);
    };
    element.removeEventListener = (type: string, listener: EventListener) => {
      if (listener === waiting) element.dataset.waitEnded = String(performance.now());
      unlisten(type, listener);
    };
  });
  const over = correctionsOver(scroller);
  await expect(scroller).toHaveAttribute("data-wait-began");
  return {
    time,
    began: await scroller.evaluate((element) => Number(element.dataset.waitBegan)),
    async ended() {
      await over;
      return scroller.evaluate((element) => Number(element.dataset.waitEnded));
    },
  };
}

test("the wait for corrections ends with the hold on a list that has settled", async ({ page }) => {
  const scroller = await openReleased(page);
  const wait = await startTimedWait(page, scroller);
  await wait.time.advance(1_000);
  const took = (await wait.ended()) - wait.began;
  // The 250 ms of the hold, and the frame that finds it over.
  expect(took).toBeGreaterThanOrEqual(250);
  expect(took).toBeLessThan(300);
});

test("a scroll during the wait for corrections starts the whole hold again", async ({ page }) => {
  const scroller = await openReleased(page);
  const wait = await startTimedWait(page, scroller);
  await wait.time.advance(200);
  // Only the event: a list that moved could correct itself and scroll once more.
  const scrolled = await scroller.evaluate((element) => {
    element.dispatchEvent(new Event("scroll"));
    return performance.now();
  });
  await wait.time.advance(1_000);
  const took = (await wait.ended()) - scrolled;
  // The first hold would have ended 50 ms after the scroll.
  expect(took).toBeGreaterThanOrEqual(250);
  expect(took).toBeLessThan(300);
});

// Two runs in one drawn frame would let the wait above count frames in which the
// list had no chance to scroll.
test("frames held back run once for each frame that is drawn", async ({ page }) => {
  const time = await holdPageTime(page);
  // A browser that draws only when it is told to.
  await page.evaluate(() => {
    const asked: FrameRequestCallback[] = [];
    window.requestAnimationFrame = (callback) => asked.push(callback);
    window.addEventListener("test-draw", () => {
      for (const callback of asked.splice(0)) callback(performance.now());
    });
  });
  await holdFramesBack(page, 400);
  await page.evaluate(() => {
    let runs = 0;
    const run = () => {
      runs += 1;
      document.documentElement.dataset.runs = String(runs);
      requestAnimationFrame(run);
    };
    requestAnimationFrame(run);
  });
  for (const drawn of [1, 2, 3]) {
    await time.advance(1_600);
    const runs = await page.evaluate(() => {
      window.dispatchEvent(new Event("test-draw"));
      return Number(document.documentElement.dataset.runs);
    });
    expect(runs).toBe(drawn);
  }
});
