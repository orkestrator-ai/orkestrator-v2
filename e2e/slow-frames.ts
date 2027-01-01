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

/** Lets `count` frames run: slow ones take as long as the host needs. */
export async function waitForFrames(page: Page, count: number) {
  await page.evaluate(async (count) => {
    for (let frame = 0; frame < count; frame += 1)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }, count);
}
