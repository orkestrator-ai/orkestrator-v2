import { expect, test } from "@playwright/test";
import { scrollQuiet } from "./scroll-quiet";
import { scrollDiagnostics } from "./transcript-anchor-probe";

test("prompt rail glides to a distant virtualized row and reader wheel cancels ownership", async ({
  page,
}, testInfo) => {
  await page.goto("/streaming-transcript?long&promptRail");
  const rail = page.getByRole("navigation", { name: "Your prompts in this conversation" });
  if (testInfo.project.name === "mobile-chromium") {
    await expect(rail).toBeHidden();
    await page.screenshot({ path: "output/visual-previews/prompt-rail-narrow.png" });
    return;
  }
  await expect(rail).toBeVisible();
  const scroller = page.locator('[data-transcript-scroller="true"]');
  const first = page.locator('[data-chat-message-key="history-8"]');
  // The distant destination must start outside Virtuoso's mounted window.
  await expect(first).toHaveCount(0);
  await page.screenshot({ path: "output/visual-previews/prompt-rail-before.png" });
  // Change a mounted row above the destination as the final leg begins.
  // Virtuoso's real ResizeObserver must measure it while the glide tracks.
  await page.evaluate(() => {
    const watch = () => {
      const row = document.querySelector<HTMLElement>('[data-chat-message-key="history-8"]');
      const previous = row?.parentElement?.previousElementSibling as HTMLElement | null;
      if (!row || !previous) return requestAnimationFrame(watch);
      previous.style.minHeight = "260px";
      document.documentElement.dataset.promptGlideMeasured = "true";
    };
    requestAnimationFrame(watch);
  });
  await rail.getByRole("button").nth(4).click();
  await expect(page.locator("html")).toHaveAttribute("data-prompt-glide-measured", "true");
  await expect.poll(async () => (await scrollDiagnostics(scroller)).lastOutcome).toBe("converged");
  await expect
    .poll(() =>
      first.evaluate((row) => {
        const viewport = row.closest('[data-transcript-scroller="true"]')!;
        return Math.abs(
          row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 16,
        );
      }),
    )
    .toBeLessThanOrEqual(1);
  // Real row measurement in the final leg must not leave a delayed seek retry.
  await page.waitForTimeout(300);
  await expect
    .poll(() =>
      first.evaluate((row) => {
        const viewport = row.closest('[data-transcript-scroller="true"]')!;
        return Math.abs(
          row.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 16,
        );
      }),
    )
    .toBeLessThanOrEqual(1);
  await page.screenshot({ path: "output/visual-previews/prompt-rail-desktop.png" });

  await rail.getByRole("button").nth(25).click();
  // Pointer stays over the rail after clicking; the sibling scroller never sees this wheel.
  await page.mouse.wheel(0, 90);
  await expect.poll(async () => (await scrollDiagnostics(scroller)).lastOutcome).toBe("cancelled");
  const { writes } = await scrollDiagnostics(scroller);
  // The reader's place is a row's, not `scrollTop`: WebKit animates a wheel, and each
  // step can mount rows above that measure shorter than estimated. Virtuoso then
  // lowers `scrollTop` by that much and the rows on screen stay where they are, so
  // the list moved under the reader while `scrollTop` went down (flake 10971).
  await scrollQuiet(scroller);
  const row = await scroller.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    const found = Array.from(el.querySelectorAll<HTMLElement>("[data-chat-message-key]")).find(
      (candidate) => candidate.getBoundingClientRect().top > top + 20,
    )!;
    return found.dataset.chatMessageKey!;
  });
  const placeOf = () =>
    scroller.evaluate((el, key) => {
      const found = el.querySelector(`[data-chat-message-key="${key}"]`);
      return found ? found.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
    }, row);
  const stopped = await placeOf();
  if (stopped === null) throw new Error(`Row ${row} left the page before the wheel`);
  await page.mouse.wheel(0, 90);
  await expect
    .poll(async () => {
      const place = await placeOf();
      return place === null ? 0 : stopped - place;
    })
    .toBeGreaterThan(60);
  await scrollQuiet(scroller);
  // Where it came to rest, not only that it did: the wait above would take in a
  // pull-back or a glide that went on. Only the wheel's own 90 px may have moved it.
  const after = await placeOf();
  if (after === null) throw new Error(`The list left row ${row} behind after the wheel`);
  expect(stopped - after).toBeGreaterThan(60);
  expect(stopped - after).toBeLessThanOrEqual(92);
  await page.waitForTimeout(700);
  const rested = await placeOf();
  if (rested === null) throw new Error(`The list left row ${row} behind at rest`);
  expect(Math.abs(rested - after)).toBeLessThanOrEqual(1);
  // Nor did the cancelled glide write again, after either wheel.
  expect((await scrollDiagnostics(scroller)).writes).toBe(writes);
});
