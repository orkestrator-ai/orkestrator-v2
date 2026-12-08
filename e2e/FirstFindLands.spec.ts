import { mkdir } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

/**
 * The first find on a freshly opened long transcript lands on its match while
 * the rows above it are still unmeasured. Find refines its row navigation onto
 * the match's box; the rows above then measured far smaller than the list's
 * estimate, the list moved the row out of its rendered window, and a box alone
 * could not be brought back, so the navigation ran out with nothing on screen.
 * The box now carries its row, which the controller returns to by index.
 */

async function openTranscript(page: Page) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/transcript-list-renders");
  await page.waitForFunction(() => window.transcriptListFixture?.ready() === true);
  await expect(page.locator('[data-chat-message-key="row-99"]').first()).toBeVisible();
  // Start-up has finished: the tab has stopped committing on its own.
  await expect(async () => {
    await page.evaluate(() => window.transcriptListFixture!.resetCommits());
    await page.waitForTimeout(400);
    const commits = await page.evaluate(() => window.transcriptListFixture!.commits());
    expect(commits.every((tab) => tab.update === 0 && tab.nested === 0)).toBe(true);
  }).toPass({ timeout: 15_000 });
}

test("the first find lands on its match", async ({ page, hasTouch }) => {
  test.skip(hasTouch, "one desktop layout reproduces the estimate error");
  await openTranscript(page);
  await page.keyboard.press("ControlOrMeta+f");
  const input = page.getByRole("textbox", { name: "Find in chat" });
  await input.fill("Fixture row 91");
  const current = page.locator("[data-chat-message-index].outline-amber-400\\/35");
  await expect(current).toHaveAttribute("data-chat-message-key", "row-91");
  await expect(current).toBeInViewport();
  // It stays there once the rows it passed have measured.
  await page.waitForTimeout(1_000);
  await expect(current).toBeInViewport();
});

test("the first character paints before a cold find reads transcript text", async ({ page }) => {
  await page.addInitScript(() => {
    // Keep this search cold even on a browser with time to run idle warm-up.
    window.requestIdleCallback = () => 0;
    window.cancelIdleCallback = () => {};
  });
  await page.goto("/streaming-transcript?long&measureFind");
  await page.keyboard.press("ControlOrMeta+f");
  const input = page.getByRole("textbox", { name: "Find in chat" });
  await expect(input).toBeFocused();
  await input.evaluate((element) => {
    element.addEventListener("input", () => performance.mark("transcript-find-input"), {
      once: true,
    });
  });

  const cdp = await page.context().newCDPSession(page);
  const events: Array<Record<string, string>> = [];
  cdp.on("Tracing.dataCollected", ({ value }) => events.push(...value));
  const tracingComplete = new Promise<void>((resolve) =>
    cdp.once("Tracing.tracingComplete", () => resolve()),
  );
  await cdp.send("Tracing.start", { categories: "devtools.timeline,blink.user_timing" });
  try {
    await page.keyboard.type("H");
    await expect(input).toHaveValue("H");
    await expect(page.getByRole("search")).toContainText(/1 of [1-9]/);
  } finally {
    await cdp.send("Tracing.end");
    await tracingComplete;
    await cdp.detach();
  }

  const inputMark = events.find((event) => event.name === "transcript-find-input");
  const firstRead = events.find((event) => event.name === "transcript-find-search-text");
  expect(inputMark).toBeDefined();
  expect(firstRead).toBeDefined();
  expect(
    events.some(
      (event) =>
        event.name === "Paint" &&
        event.pid === inputMark!.pid &&
        event.tid === inputMark!.tid &&
        Number(event.ts) > Number(inputMark!.ts) &&
        Number(event.ts) < Number(firstRead!.ts),
    ),
    "Chromium painted the input before reading the first row",
  ).toBe(true);

  await mkdir("output/visual-previews", { recursive: true });
  await page.getByRole("search").screenshot({
    path: `output/visual-previews/find-after-first-paint-${test.info().project.name}.png`,
  });
});
