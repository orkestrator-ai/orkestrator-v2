import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

/**
 * The environment line of the pull request header in a real browser
 * (`e2e/fixture/PullRequestEnvironmentsFixture.tsx`): it stays inside a narrow
 * panel, cuts long names, and works with the keyboard. Which environments are
 * named is covered in `PullRequestEnvironments.test.tsx`. Screenshots land in
 * `output/visual-previews/`.
 */
async function preview(page: Page, testInfo: TestInfo, name: string) {
  const dir = path.resolve("output/visual-previews");
  await mkdir(dir, { recursive: true });
  await page.screenshot({
    path: path.join(dir, `pull-request-environments-${name}-${testInfo.project.name}.png`),
    clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: 330 },
  });
}

const line = (page: Page) => page.getByTestId("pull-request-environments");
const selected = (page: Page) => page.getByTestId("selected-environment");

async function open(page: Page, name: string, width?: number) {
  if (width) await page.setViewportSize({ width, height: 720 });
  await page.goto(`/pull-request-environments?case=${name}`);
  await expect(page.getByText("feat: add usage history tab")).toBeVisible();
}

/** Every visible part of the line ends inside it, and the page does not scroll sideways. */
async function expectContained(page: Page) {
  const outer = (await line(page).boundingBox())!;
  for (const item of await line(page).locator("li:visible").all()) {
    const box = (await item.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(outer.x + outer.width + 0.5);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
}

for (const key of ["Enter", "Space"]) {
  test(`the keyboard reaches the environment and ${key} goes there`, async ({ page }, testInfo) => {
    await open(page, "one");
    const link = line(page).getByRole("link", { name: "Environment usage-tab" });
    if (key === "Enter") await preview(page, testInfo, "one");
    await link.focus();
    await expect(selected(page)).toHaveText("");
    await page.keyboard.press(key);
    await expect(selected(page)).toHaveText("usage-tab");
    // It is now the environment on show: named, no longer a link.
    await expect(line(page).getByRole("link")).toHaveCount(0);
    await expect(line(page)).toContainText("usage-tab");
  });
}

for (const width of [260, 390, 900]) {
  test(`long names are cut at ${width}px and read in full in the tooltip`, async ({
    page,
  }, testInfo) => {
    await open(page, "long", width);
    await expectContained(page);
    const link = line(page).getByRole("link");
    // One text line high, however long the names.
    expect((await link.boundingBox())!.height).toBeLessThan(24);
    await link.focus();
    const tooltip = page.locator('[data-slot="tooltip-content"]');
    await expect(tooltip).toContainText("for-every-workspace");
    const box = (await tooltip.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await preview(page, testInfo, `long-${width}`);
  });
}

test("a narrow panel names the first and opens the rest from a count", async ({
  page,
}, testInfo) => {
  await open(page, "many", 300);
  await expectContained(page);
  await expect(line(page).getByRole("link")).toHaveCount(1);
  await page.getByRole("button", { name: "4 more environments" }).focus();
  await page.keyboard.press("Enter");
  const items = page.getByRole("menuitem");
  await expect(items).toHaveCount(4);
  const menu = (await page.getByRole("menu").boundingBox())!;
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(300);
  await preview(page, testInfo, "many-menu");
  // The one on the machine that is not connected is reached, says why and stays shut.
  const closed = items.filter({ hasText: "Spare machine is not connected" });
  await closed.focus();
  await page.keyboard.press("Enter");
  await expect(selected(page)).toHaveText("");
  await items.filter({ hasText: "usage-tab-review" }).click();
  await expect(selected(page)).toHaveText("usage-tab-review");
});

test("a wide header names three and counts the rest", async ({ page }, testInfo) => {
  await open(page, "many", 900);
  await expectContained(page);
  await expect(line(page).getByRole("link")).toHaveCount(3);
  await expect(page.getByRole("button", { name: "2 more environments" })).toBeVisible();
  await preview(page, testInfo, "many-wide");
});

test("one that cannot be opened says why", async ({ page }, testInfo) => {
  await open(page, "closed", 900);
  const links = line(page).getByRole("link");
  await expect(links).toHaveCount(3);
  await expect(links.nth(1)).toContainText("delete failed");
  await links.last().hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
    "Spare machine is not connected, so it cannot be opened.",
  );
  // Forced: Playwright waits for a disabled link to become enabled.
  await links.last().click({ force: true });
  await links.first().click({ force: true });
  await links.nth(1).click({ force: true });
  await expect(selected(page)).toHaveText("");
  await preview(page, testInfo, "closed");
});

test("no environment leaves no line", async ({ page }) => {
  await open(page, "none");
  await expect(line(page)).toHaveCount(0);
});
