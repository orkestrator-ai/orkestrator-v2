/**
 * The line that says what the tests before a merge do, in the real toolbar
 * (`e2e/fixture/AutoMergeErrorFixture.tsx`). It has to be readable as it is:
 * nobody hovers over a pull request whose checks are all green.
 */
import path from "node:path";
import { expect, test } from "@playwright/test";

const STATES = {
  running: /^Tests run before the merge: 3 of 12 done, since \d.+\.$/,
  waiting: /^Tests before the merge wait, since \d.+\. An agent is working/,
  held: /^Tests before the merge are on hold\. The workspace has changes .+ Next try at \d.+\.$/,
};

for (const [state, text] of Object.entries(STATES)) {
  test(`shows a ${state} check in full, without a hover`, async ({ page }, testInfo) => {
    const desktop = testInfo.project.name === "desktop-chromium";
    await page.clock.setFixedTime(new Date(2026, 11, 26, 10, 17));
    await page.goto(
      `/auto-merge-error?message=none&terminalControls&check=${state}${desktop ? "" : "&presentation=grid"}`,
    );
    const note = page.getByTestId("merge-check-note");
    await expect(note).toBeVisible();
    await expect(note).toHaveText(text);
    const fits = await note.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const words = element.querySelector("span")!;
      return (
        box.right <= window.innerWidth &&
        words.scrollWidth <= words.clientWidth &&
        words.scrollHeight <= words.clientHeight
      );
    });
    expect(fits).toBe(true);
    await page.screenshot({
      path: path.resolve(
        `output/visual-previews/merge-check-${state}-${desktop ? "desktop" : "narrow"}.png`,
      ),
      clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: desktop ? 130 : 560 },
    });
  });
}

test("the ticket's pull request bar says the same", async ({ page }, testInfo) => {
  await page.clock.setFixedTime(new Date(2026, 11, 26, 10, 17));
  await page.goto("/ticket-view?column=review&ready&check");
  const bar = page.getByRole("toolbar", { name: "Pull request actions" });
  const note = bar.getByTestId("merge-check-note");
  await expect(note).toHaveText(STATES.running);
  await expect(bar.getByText(/3 of 12 done/)).toHaveCount(1);
  const [inside, outside] = [(await note.boundingBox())!, (await bar.boundingBox())!];
  expect(inside.x).toBeGreaterThanOrEqual(outside.x);
  expect(inside.x + inside.width).toBeLessThanOrEqual(outside.x + outside.width);
  await bar.screenshot({
    path: path.resolve(`output/visual-previews/merge-check-ticket-${testInfo.project.name}.png`),
  });
});

test("a pull request without such tests has no line", async ({ page }, testInfo) => {
  const desktop = testInfo.project.name === "desktop-chromium";
  await page.goto(
    `/auto-merge-error?message=none&terminalControls&check=none${desktop ? "" : "&presentation=grid"}`,
  );
  await expect(page.getByRole("button", { name: "Auto-merge" })).toBeVisible();
  await expect(page.getByTestId("merge-check-note")).toHaveCount(0);
  await page.screenshot({
    path: path.resolve(
      `output/visual-previews/merge-check-before-${desktop ? "desktop" : "narrow"}.png`,
    ),
    clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: desktop ? 130 : 560 },
  });
});
