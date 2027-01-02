import type { Page } from "@playwright/test";

/** Gives every frame from here on 40 ms of work, as a busy host does. */
export async function slowEveryFrame(page: Page) {
  await page.evaluate(() => {
    const work = () => {
      requestAnimationFrame(work);
      const until = performance.now() + 40;
      while (performance.now() < until) {
        // A loaded page: in WebKit every sample is late (flake 10774).
      }
    };
    requestAnimationFrame(work);
  });
}

/**
 * Runs the page's frame callbacks at least `ms` apart from here on, and leaves
 * its timers on time: a busy host whose frames come late, without the work. Each
 * run has a drawn frame of its own, so also on a host that draws less often than
 * that, scroll events and layout come between two runs as they do between frames.
 */
export async function holdFramesBack(page: Page, ms: number) {
  await page.evaluate((ms) => {
    const nextFrame = window.requestAnimationFrame.bind(window);
    const waiting = new Map<number, FrameRequestCallback>();
    let id = 0;
    window.requestAnimationFrame = (callback) => {
      waiting.set(++id, callback);
      return id;
    };
    window.cancelAnimationFrame = (asked) => {
      waiting.delete(asked);
    };
    const release = () => {
      nextFrame((time) => {
        // Only now: a timer that did not wait for this frame could ask for several
        // runs in one.
        setTimeout(release, ms);
        // What a callback asks for comes with the next frame.
        const last = id;
        for (const [asked, callback] of waiting) {
          if (asked > last) break;
          waiting.delete(asked);
          callback(time);
        }
      });
    };
    setTimeout(release, ms);
  }, ms);
}

/** Lets `count` frames run: slow ones take as long as the host needs. */
export async function waitForFrames(page: Page, count: number) {
  await page.evaluate(async (count) => {
    for (let frame = 0; frame < count; frame += 1)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }, count);
}
