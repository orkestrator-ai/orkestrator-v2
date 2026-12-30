import { expect, test, type Locator, type Page } from "@playwright/test";
import { scrollQuiet } from "./scroll-quiet";

test("live transcript follow releases on scroll-up and re-engages at bottom", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-chromium",
    "desktop coverage is sufficient for Virtuoso wheel and follow timing",
  );
  await page.goto("/virtuoso-follow");

  const scroller = page.locator('[data-virtuoso-scroller="true"]');
  const atBottom = page.getByTestId("virtuoso-at-bottom");
  const count = page.getByTestId("virtuoso-follow-count");
  const followDecision = page.getByTestId("virtuoso-follow-decision");

  await expect(scroller).toBeVisible();
  await expectOpenedAtLastMessage(page);
  await expect(atBottom).toHaveText("true");
  await expect.poll(() => distanceFromBottom(scroller)).toBeLessThanOrEqual(50);

  await scroller.hover();
  await page.mouse.wheel(0, -600);
  await expect(atBottom).toHaveText("false");
  await expect.poll(() => distanceFromBottom(scroller)).toBeGreaterThan(50);
  // WebKit animates a wheel over several frames; the place is where it ends.
  await scrollQuiet(scroller);
  const releasedScrollTop = await scroller.evaluate((element) => element.scrollTop);

  await page.getByRole("button", { name: "Append message" }).click();
  await expect(count).toHaveText("81");
  await expect(followDecision).toHaveText("false");
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollTop))
    .toBe(releasedScrollTop);
  await expect.poll(() => distanceFromBottom(scroller)).toBeGreaterThan(50);
  await expect(atBottom).toHaveText("false");

  // Re-engaging follow requires reader input. A DOM-only scroll can arrive
  // after the earlier wheel's input window expires on a busy host.
  await scroller.hover();
  await page.mouse.wheel(0, 100_000);
  await expect(atBottom).toHaveText("true");
  await expect.poll(() => distanceFromBottom(scroller)).toBeLessThanOrEqual(50);
  const stickyScrollTop = await scroller.evaluate((element) => element.scrollTop);

  await page.getByRole("button", { name: "Append message" }).click();
  await expect(count).toHaveText("82");
  await expect(followDecision).toHaveText("auto");
  await expect.poll(() => distanceFromBottom(scroller)).toBeLessThanOrEqual(50);
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(stickyScrollTop);
  await expect(page.getByText("Message 82")).toBeVisible();
});

/**
 * An empty list is at its own end too, and Virtuoso places its first row a few
 * frames after it lays out, keeping the rows hidden until then. A wheel given
 * before that is spent on, or undone by, the opening (flake 0153).
 */
async function expectOpenedAtLastMessage(page: Page) {
  const last = page.getByText("Message 80", { exact: true });
  await expect(last).toBeVisible();
  await expect(last).toBeInViewport();
}

async function distanceFromBottom(scroller: Locator) {
  return scroller.evaluate(
    (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
  );
}

test("a small wheel release stays unfollowed through growth inside the bottom band", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "requires desktop wheel input");
  await page.goto("/virtuoso-follow");
  const scroller = page.locator('[data-virtuoso-scroller="true"]');
  const atBottom = page.getByTestId("virtuoso-at-bottom");
  const decision = page.getByTestId("virtuoso-follow-decision");
  await expectOpenedAtLastMessage(page);
  await expect(atBottom).toHaveText("true");
  await expect.poll(() => distanceFromBottom(scroller)).toBeLessThan(1);

  await scroller.hover();
  await page.mouse.wheel(0, -10);
  await expect(atBottom).toHaveText("false");
  await expect.poll(() => distanceFromBottom(scroller)).toBeGreaterThanOrEqual(1);
  await expect.poll(() => distanceFromBottom(scroller)).toBeLessThan(50);
  await scrollQuiet(scroller);
  const releasedScrollTop = await scroller.evaluate((element) => element.scrollTop);

  await page.getByRole("button", { name: "Append message" }).click();
  await expect(page.getByTestId("virtuoso-follow-count")).toHaveText("81");
  await expect(decision).toHaveText("false");
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollTop))
    .toBe(releasedScrollTop);
  await expect(atBottom).toHaveText("false");

  // Re-engaging follow requires reader input. A DOM-only scroll can arrive
  // after the earlier wheel's input window expires on a busy host.
  await scroller.hover();
  await page.mouse.wheel(0, 100_000);
  await expect(atBottom).toHaveText("true");
  await page.getByRole("button", { name: "Append message" }).click();
  await expect(decision).toHaveText("auto");
  await expect.poll(() => distanceFromBottom(scroller)).toBeLessThan(1);
});
