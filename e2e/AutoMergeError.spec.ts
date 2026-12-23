import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

function failure(page: Page) {
  return page.getByRole("status").filter({ hasText: "Auto-merge:" });
}

/** The desktop toolbar's copy for a screen reader; the text itself is not shown. */
function announcement(page: Page) {
  return page.locator("[data-auto-merge-announcement]");
}

function triangle(page: Page) {
  return page.getByRole("button", { name: "Auto-merge has a problem" });
}

function message(page: Page) {
  return page.getByRole("dialog", { name: "Auto-merge has a problem" });
}

/** The toolbar's scrolling row: how wide its buttons are, and how much of that fits. */
function toolbarRow(page: Page) {
  return page.locator("[data-mobile-toolbar] > div").first();
}

const DESKTOP_ONLY = "this asserts the desktop toolbar";

async function preview(page: Page, name: string) {
  await page.screenshot({ path: path.resolve(`output/visual-previews/auto-merge-${name}.png`) });
}

test("a failure adds one icon to the desktop toolbar and pushes nothing out of view", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", DESKTOP_ONLY);
  // The toolbar's buttons fit here, and did not with the failure as text.
  await page.setViewportSize({ width: 1130, height: 420 });
  await page.goto("/auto-merge-error?message=none&terminalControls");
  const merge = page.getByRole("button", { name: "Merge PR" });
  await expect(merge).toBeVisible();
  const rowEnd = () =>
    toolbarRow(page).evaluate((row) => {
      const buttons = [...row.querySelectorAll("button")];
      return Math.max(...buttons.map((button) => button.getBoundingClientRect().right));
    });
  const width = () => toolbarRow(page).evaluate((row) => row.scrollWidth);
  const mergeLeft = async () => (await merge.boundingBox())!.x;
  const mergeLeftWithout = await mergeLeft();

  await page.goto("/auto-merge-error?message=long&terminalControls");
  await expect(triangle(page)).toBeVisible();
  // The icon button and one gap, whatever the message's length.
  expect((await mergeLeft()) - mergeLeftWithout).toBe(32 + 8);
  expect(await width()).toBeLessThanOrEqual(1130);
  expect(await rowEnd()).toBeLessThanOrEqual(1130);
  // The text is there for a screen reader only.
  expect((await announcement(page).boundingBox())!.width).toBeLessThanOrEqual(1);
  await preview(page, "after-closed");

  await triangle(page).hover();
  await expect(page.getByText("Auto-merge has a problem. Click for details")).toBeVisible();
  await preview(page, "after-hover");
  await triangle(page).click();
  await expect(message(page)).toBeVisible();
  await expect(page.getByText("Auto-merge has a problem. Click for details")).toHaveCount(0);
  await preview(page, "after-open");
});

test("the open message is whole, can be copied, and closes on a click outside or on the icon", async ({
  page,
  context,
  browserName,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", DESKTOP_ONLY);
  await page.goto("/auto-merge-error?message=long&terminalControls");
  await triangle(page).click();
  const popover = message(page);
  const text = ((await announcement(page).textContent()) ?? "").trim();
  await expect(popover.getByText(text)).toBeVisible();
  const box = (await popover.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1024);

  // Dragging over the text selects it, and does not drag the toolbar along.
  const scrollLeft = () => toolbarRow(page).evaluate((row) => row.scrollLeft);
  const before = await scrollLeft();
  await page.mouse.move(box.x + 20, box.y + 16);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 60, { steps: 5 });
  await page.mouse.up();
  const selected = await page.evaluate(() => window.getSelection()!.toString());
  expect(selected.length).toBeGreaterThan(20);
  expect(text).toContain(selected.trim());
  expect(await scrollLeft()).toBe(before);
  await expect(popover).toBeVisible();
  if (browserName === "chromium") {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.keyboard.press("ControlOrMeta+c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(selected);
  }

  await page.mouse.click(20, 500);
  await expect(popover).toHaveCount(0);
  await triangle(page).click();
  await expect(popover).toBeVisible();
  await triangle(page).click();
  await expect(popover).toHaveCount(0);
});

test("the message opens, scrolls and closes from the keyboard", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", DESKTOP_ONLY);
  await page.goto("/auto-merge-error?message=long&terminalControls");
  const popover = message(page);
  for (const key of ["Enter", "Space"]) {
    await triangle(page).focus();
    await page.keyboard.press(key);
    await expect(popover).toBeFocused();
    await page.keyboard.press("End");
    await expect
      .poll(() => popover.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1))
      .toBe(true);
    expect(await popover.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await expect(triangle(page)).toBeFocused();
  }
});

test("the phone toolbar shows a long failure whole, with no tooltip to rely on", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-chromium", "this asserts the phone toolbar");
  await page.goto("/auto-merge-error?message=long&presentation=grid");
  const label = failure(page);
  await expect(label).toBeVisible();
  const { clipped, labelWidth, viewportWidth } = await label.evaluate((element) => ({
    clipped:
      element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth,
    labelWidth: element.getBoundingClientRect().right,
    viewportWidth: document.documentElement.clientWidth,
  }));
  expect(clipped).toBe(false);
  expect(labelWidth).toBeLessThanOrEqual(viewportWidth);
});
