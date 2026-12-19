import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

/*
 * The toolbar's right-edge tooltips open below their buttons, over the top of
 * an expanded pull request. Centred on a button beside the viewport edge, a
 * tooltip had only a few pixels of width, wrapped into a tall column and hung
 * over the pull request header: at 1440px the file panel shortcut covered
 * Move to sidebar and took the click meant for it. These drive a real pointer
 * through that path with the tooltip still open.
 */

const MOVE_TO_SIDEBAR = "Move to sidebar";

async function openExpandedPullRequest(page: Page, testInfo: TestInfo, width: number) {
  test.skip(testInfo.project.name !== "desktop-chromium", "phones show no toolbar tooltips");
  await page.setViewportSize({ width, height: 880 });
  await page.goto("/toolbar-tooltip-clearance");
  await expect(page.getByRole("heading", { name: "feat: add usage history tab" })).toBeVisible();
  return page.getByRole("button", { name: MOVE_TO_SIDEBAR });
}

/** The hover tooltip that holds `text`, found by its arrow so text alone cannot match the button. */
function hoverTooltip(page: Page, text: string | RegExp) {
  return page
    .locator('[data-slot="hover-tooltip-arrow"]')
    .locator("xpath=..")
    .filter({ hasText: text });
}

/** Every control in the pull request's header row (Merge, its menu, More, Move to sidebar). */
function headerControls(page: Page) {
  return page.getByTestId("pull-request-view").locator(":scope > div").first().getByRole("button");
}

async function expectClear(tooltip: Locator, controls: Locator) {
  const tip = (await tooltip.boundingBox())!;
  const count = await controls.count();
  expect(count).toBeGreaterThan(0);
  for (let index = 0; index < count; index += 1) {
    const control = controls.nth(index);
    const name = (await control.getAttribute("aria-label")) ?? (await control.innerText());
    const box = (await control.boundingBox())!;
    const overlaps =
      tip.x < box.x + box.width &&
      box.x < tip.x + tip.width &&
      tip.y < box.y + box.height &&
      box.y < tip.y + tip.height;
    expect(overlaps, `tooltip ${JSON.stringify(tip)} covers ${name}`).toBe(false);
    // The browser's own hit test agrees: the control's centre belongs to it.
    const hit = await control.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return top !== null && element.contains(top);
    });
    expect(hit, `${name} is the element under its own centre`).toBe(true);
  }
}

/** A person's pointer: moved in steps from where it rests, then pressed. */
async function steppedClick(page: Page, target: Locator) {
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
  await page.mouse.down();
  await page.mouse.up();
}

async function closeFilePanelLeavingTooltipOpen(page: Page) {
  const hide = page.getByRole("button", { name: "Hide file panel" });
  await hide.hover();
  await expect(hoverTooltip(page, "Hide file panel")).toBeVisible();
  await hide.click();
  // The pointer still rests on the toggle, so its tooltip stays up, now
  // offering to show the panel again over the widened pull request.
  const tooltip = hoverTooltip(page, "Show file panel");
  await expect(tooltip).toBeVisible();
  return tooltip;
}

test.describe("right-edge toolbar tooltips over an expanded pull request", () => {
  test("Move to sidebar takes a stepped pointer click after the file panel closes", async ({
    page,
  }, testInfo) => {
    const moveToSidebar = await openExpandedPullRequest(page, testInfo, 1440);
    const tooltip = await closeFilePanelLeavingTooltipOpen(page);
    await page.screenshot({ path: testInfo.outputPath("file-panel-tooltip-1440.png") });

    await expectClear(tooltip, headerControls(page));
    await steppedClick(page, moveToSidebar);
    await expect(moveToSidebar).toBeHidden();
  });

  test("Move to sidebar takes a locator click after the file panel closes", async ({
    page,
  }, testInfo) => {
    const moveToSidebar = await openExpandedPullRequest(page, testInfo, 1440);
    await closeFilePanelLeavingTooltipOpen(page);

    // No forced click: Playwright refuses to click an element another covers.
    await moveToSidebar.click({ timeout: 5_000 });
    await expect(moveToSidebar).toBeHidden();
  });

  test("the Create PR tooltip leaves the pull request header clear at 900px", async ({
    page,
  }, testInfo) => {
    const moveToSidebar = await openExpandedPullRequest(page, testInfo, 900);
    await closeFilePanelLeavingTooltipOpen(page);
    await page.getByRole("button", { name: "Create PR" }).hover();
    await expect(hoverTooltip(page, "file panel")).toBeHidden();
    // Its wording depends on whether a launch is possible; it is the only one open.
    const tooltip = hoverTooltip(page, /pull request|tabs are in use|Container must be running/);
    await expect(tooltip).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("create-pr-tooltip-900.png") });

    await expectClear(tooltip, headerControls(page));
    await steppedClick(page, moveToSidebar);
    await expect(moveToSidebar).toBeHidden();
  });
});
