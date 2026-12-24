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
  const buttons = toolbarRow(page).getByRole("button");
  const merge = page.getByRole("button", { name: "Merge PR" });
  const mergeLeft = async () => (await merge.boundingBox())!.x;
  /** Every button is in view, and the row has nothing left to scroll to. */
  const expectAllInView = async (windowWidth: number) => {
    const { content, visible, end } = await toolbarRow(page).evaluate((row) => ({
      content: row.scrollWidth,
      visible: row.clientWidth,
      end: Math.max(
        ...[...row.querySelectorAll("button")].map((each) => each.getBoundingClientRect().right),
      ),
    }));
    expect(content).toBe(visible);
    expect(end).toBeLessThanOrEqual(windowWidth);
  };

  // Labels are wider in one system's font than in another's, so measure what the
  // buttons need without a failure: the row's content where it does not fit.
  await page.setViewportSize({ width: 800, height: 420 });
  await page.goto("/auto-merge-error?message=none&terminalControls");
  await expect(merge).toBeVisible();
  const needed = await toolbarRow(page).evaluate((row) => row.scrollWidth);
  expect(needed).toBeGreaterThan(800);
  await page.setViewportSize({ width: needed, height: 420 });
  await expectAllInView(needed);
  const mergeLeftWithout = await mergeLeft();
  const buttonsWithout = await buttons.count();

  // The icon button and one gap, whatever the message's length.
  const added = 32 + 8;
  await page.setViewportSize({ width: needed + added, height: 420 });
  await page.goto("/auto-merge-error?message=long&terminalControls");
  await expect(triangle(page)).toBeVisible();
  expect((await mergeLeft()) - mergeLeftWithout).toBeCloseTo(added, 1);
  expect(await buttons.count()).toBe(buttonsWithout + 1);
  await expectAllInView(needed + added);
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
  await expect(announcement(page)).toContainText("Auto-merge:");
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

test("Tab leaves the open message for the controls around the triangle", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", DESKTOP_ONLY);
  await page.goto("/auto-merge-error?message=long&terminalControls");
  const popover = message(page);
  await triangle(page).focus();
  await page.keyboard.press("Enter");
  await expect(popover).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(popover).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Auto-merge", exact: true })).toBeFocused();

  await page.keyboard.press("Shift+Tab");
  await expect(triangle(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(popover).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(popover).toHaveCount(0);
  await expect(triangle(page)).toBeFocused();
});

test("a click into an iframe closes the message and types into the iframe", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", DESKTOP_ONLY);
  await page.goto("/auto-merge-error?message=short&terminalControls");
  await page.evaluate(() => {
    const frame = document.createElement("iframe");
    frame.srcdoc = "<input aria-label='Inside'>";
    frame.style.cssText = "position:fixed;left:20px;top:400px;width:300px;height:100px";
    document.body.append(frame);
  });
  const input = page.frameLocator("iframe").getByLabel("Inside");
  await expect(input).toBeVisible();
  await triangle(page).click();
  await expect(message(page)).toBeFocused();
  await input.click();
  await expect(message(page)).toHaveCount(0);
  await page.keyboard.type("a b");
  await expect(input).toHaveValue("a b");
  await expect(message(page)).toHaveCount(0);
});

/** The open message is inside the window, below the triangle, and centered on it unless an edge is in the way. */
async function expectPlaced(page: Page, zoom = 1) {
  await expect(async () => {
    const anchor = (await triangle(page).boundingBox())!;
    const box = (await message(page).boundingBox())!;
    const viewport = page.viewportSize()!;
    const margin = 8 * zoom;
    const centered = anchor.x + anchor.width / 2 - box.width / 2;
    const left = Math.max(margin, Math.min(centered, viewport.width - margin - box.width));
    expect(Math.abs(box.x - left)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.y - (anchor.y + anchor.height + 4 * zoom))).toBeLessThanOrEqual(1);
    expect(box.x).toBeGreaterThanOrEqual(margin - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width - margin + 1);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - margin + 1);
  }).toPass({ timeout: 5000 });
}

for (const zoom of [80, 100, 125]) {
  test(`the open message sits below the triangle at ${zoom}% zoom`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", DESKTOP_ONLY);
    // Short enough that the window's height limits the message too.
    await page.setViewportSize({ width: 1130, height: 240 });
    await page.goto("/auto-merge-error?message=long&terminalControls");
    await page.evaluate((value) => {
      document.documentElement.style.zoom = `${value}%`;
    }, zoom);
    await triangle(page).click();
    await expect(message(page)).toBeVisible();
    await expectPlaced(page, zoom / 100);
    await preview(page, `after-zoom-${zoom}`);
  });
}

for (const edge of ["left", "right"] as const) {
  test(`the open message stays inside the window's ${edge} edge`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", DESKTOP_ONLY);
    await page.setViewportSize({ width: 800, height: 420 });
    await page.goto("/auto-merge-error?message=long&terminalControls");
    await expect(triangle(page)).toBeVisible();
    // Scroll the toolbar until the triangle is against that edge.
    const row = toolbarRow(page);
    await row.evaluate((element, side) => {
      // Room after the last button, or the row ends before the triangle gets there.
      const spacer = document.createElement("div");
      spacer.style.cssText = "flex:none;width:800px";
      element.append(spacer);
      const button = element.querySelector("[aria-label='Auto-merge has a problem']")!;
      const rect = button.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      element.scrollLeft += side === "left" ? rect.left - bounds.left : rect.right - bounds.right;
    }, edge);
    await triangle(page).click();
    await expect(message(page)).toBeVisible();
    const anchor = (await triangle(page).boundingBox())!;
    const box = (await message(page).boundingBox())!;
    const centered = anchor.x + anchor.width / 2 - box.width / 2;
    // Centered on the triangle, it would cross the edge.
    if (edge === "left") expect(centered).toBeLessThan(0);
    else expect(centered + box.width).toBeGreaterThan(800);
    await expectPlaced(page);
  });
}

test("the open message follows the triangle when other controls change width", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", DESKTOP_ONLY);
  await page.setViewportSize({ width: 1600, height: 420 });
  await page.goto("/auto-merge-error?message=short&terminalControls");
  await triangle(page).click();
  await expectPlaced(page);
  const before = (await triangle(page).boundingBox())!.x;
  // The pull request turns out to target another branch.
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("fixture:pr-base-branch", { detail: "release-2026" })),
  );
  await expect(page.getByTestId("pr-target-mismatch")).toBeVisible();
  expect((await triangle(page).boundingBox())!.x).not.toBe(before);
  await expectPlaced(page);
  await preview(page, "after-moved");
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
