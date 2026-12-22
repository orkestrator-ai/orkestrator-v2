import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

/**
 * The pull request viewer's "not found" notice in a real browser
 * (`e2e/fixture/PullRequestNotFoundFixture.tsx`): the offer to open the same
 * number in the project's repository stays inside a narrow panel. Its
 * behavior is covered in `PullRequestView.test.tsx`. Screenshots land in
 * `output/visual-previews/`.
 */
async function preview(page: Page, testInfo: TestInfo, name: string) {
  const dir = path.resolve("output/visual-previews");
  await mkdir(dir, { recursive: true });
  await page.screenshot({
    path: path.join(dir, `pull-request-not-found-${name}-${testInfo.project.name}.png`),
    clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: 360 },
  });
}

const OFFER = "Open #2992 in acme-industries/widget-dashboard";

test("a link with the wrong owner offers the project's repository", async ({ page }, testInfo) => {
  await page.goto("/pull-request-not-found");
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("could not find #2992 in ada/widget-dashboard");
  await expect(alert.getByRole("button", { name: OFFER })).toBeVisible();
  await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible();
  await preview(page, testInfo, "wrong-owner");
});

test("a different repository keeps the ordinary error", async ({ page }, testInfo) => {
  await page.goto("/pull-request-not-found?other");
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("Settings → Version control");
  await expect(alert.getByRole("button")).toHaveText(["Retry"]);
  await preview(page, testInfo, "other-repository");
});

test("the offer wraps inside a 260px panel", async ({ page }) => {
  await page.setViewportSize({ width: 260, height: 720 });
  await page.goto("/pull-request-not-found");
  const alert = page.getByRole("alert");
  const button = alert.getByRole("button", { name: OFFER });
  await expect(button).toBeVisible();
  const [outer, inner] = [(await alert.boundingBox())!, (await button.boundingBox())!];
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width);
  expect(await button.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
});
