import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

/**
 * The pull request viewer's header menus in a real browser
 * (`e2e/fixture/PullRequestMergeMenuFixture.tsx`). Merge options prefers 384px
 * (`w-96`) but never leaves the 8px collision margin, and every row stays on
 * one line: text that does not fit ends in an ellipsis, and the branch
 * explanation keeps its full text in a title. The unit test in
 * `PullRequestView.test.tsx` can only check class names; this measures them.
 * Screenshots land in `output/visual-previews/`.
 */

const PREFERRED_WIDTH = 384;
const FORMER_WIDTH = 240;
const COLLISION_PADDING = 8;

const VARIANTS = [
  {
    name: "environment",
    query: "",
    reason: "Only branches created for an environment can be deleted.",
  },
  { name: "fork", query: "?fork", reason: "Branches in a fork are never deleted." },
] as const;

async function preview(page: Page, testInfo: TestInfo, name: string) {
  const dir = path.resolve("output/visual-previews");
  await mkdir(dir, { recursive: true });
  await page.screenshot({
    path: path.join(dir, `pull-request-merge-menu-${name}-${testInfo.project.name}.png`),
  });
}

async function openMenu(page: Page, query: string, name = "Merge options") {
  await page.goto(`/pull-request-merge-menu${query}`);
  await page.getByRole("button", { name }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  // The open animation scales the menu; measure it once it has settled.
  await menu.evaluate((element) =>
    Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)),
  );
  return menu;
}

/** The menu's laid-out width and its horizontal edges in the viewport. */
function menuBox(menu: Locator) {
  return menu.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      width: (element as HTMLElement).offsetWidth,
      left: rect.left,
      right: rect.right,
      viewport: document.documentElement.clientWidth,
    };
  });
}

/** How a truncating line renders: one line, ellipsis, and whether it overflows. */
function lineOf(element: Locator) {
  return element.evaluate((node) => {
    const style = getComputedStyle(node);
    const lineHeight = Number.parseFloat(style.lineHeight);
    return {
      singleLine: node.getBoundingClientRect().height < lineHeight * 1.5,
      ellipsis: style.textOverflow === "ellipsis" && style.whiteSpace === "nowrap",
      overflows: node.scrollWidth > node.clientWidth,
    };
  });
}

async function expectSingleLineRows(menu: Locator) {
  const rows = [
    ...(await menu.getByRole("menuitemradio").all()),
    menu.getByRole("menuitemcheckbox", { name: "Delete branch after merge" }),
  ];
  for (const row of rows) {
    const line = await lineOf(row.locator(".truncate"));
    expect(line.singleLine).toBe(true);
    expect(line.ellipsis).toBe(true);
  }
}

test("More actions keeps the checkout command on one line and only truncates at the viewport limit", async ({
  page,
}) => {
  const menu = await openMenu(page, "", "More actions");
  const command = "gh pr checkout 42 --repo acme/widget-dashboard";
  const item = menu.getByRole("menuitem", { name: `Copy ${command}` });
  const text = item.getByText(command);
  await expect(text).toHaveAttribute("title", command);
  const box = await menuBox(menu);
  expect(box.left).toBeGreaterThanOrEqual(COLLISION_PADDING - 1);
  expect(box.right).toBeLessThanOrEqual(box.viewport - COLLISION_PADDING + 1);
  const line = await lineOf(text);
  expect(line.singleLine).toBe(true);
  expect(line.ellipsis).toBe(true);
  if (line.overflows) expect(box.width).toBe(box.viewport - 2 * COLLISION_PADDING);
});

for (const { name, query, reason } of VARIANTS) {
  test(`the ${name} merge menu is wider than before and stays inside the viewport`, async ({
    page,
  }, testInfo) => {
    const menu = await openMenu(page, query);
    const box = await menuBox(menu);
    const expected = Math.min(PREFERRED_WIDTH, box.viewport - 2 * COLLISION_PADDING);
    expect(box.width).toBeGreaterThan(FORMER_WIDTH);
    expect(Math.abs(box.width - expected)).toBeLessThanOrEqual(1);
    expect(box.left).toBeGreaterThanOrEqual(COLLISION_PADDING - 1);
    expect(box.right).toBeLessThanOrEqual(box.viewport - COLLISION_PADDING + 1);

    await expectSingleLineRows(menu);
    const explanation = menu.getByTestId("merge-keeps-branch-reason");
    await expect(explanation).toHaveText(reason);
    await expect(explanation).toHaveAttribute("title", reason);
    const line = await lineOf(explanation);
    expect(line.singleLine).toBe(true);
    expect(line.ellipsis).toBe(true);
    // At the preferred width both explanations fit without an ellipsis.
    if (box.width >= PREFERRED_WIDTH) expect(line.overflows).toBe(false);
    await preview(page, testInfo, name);
  });
}

test("on a 320px screen the menu shrinks and ellipsizes the branch explanation", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const { reason } = VARIANTS[0];
  const menu = await openMenu(page, "");
  const box = await menuBox(menu);
  expect(box.width).toBe(320 - 2 * COLLISION_PADDING);
  expect(box.left).toBeGreaterThanOrEqual(COLLISION_PADDING - 1);
  expect(box.right).toBeLessThanOrEqual(320 - COLLISION_PADDING + 1);

  await expectSingleLineRows(menu);
  const explanation = menu.getByTestId("merge-keeps-branch-reason");
  const line = await lineOf(explanation);
  expect(line).toEqual({ singleLine: true, ellipsis: true, overflows: true });
  // The full text is still in the DOM and in the title.
  await expect(explanation).toHaveText(reason);
  await expect(explanation).toHaveAttribute("title", reason);
  await preview(page, testInfo, "narrow-320");
});

test("on a 320px screen More actions shrinks to the viewport and ellipsizes the checkout command inside the menu", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const menu = await openMenu(page, "", "More actions");
  const command = "gh pr checkout 42 --repo acme/widget-dashboard";
  const item = menu.getByRole("menuitem", { name: `Copy ${command}` });
  const text = item.getByText(command);
  const box = await menuBox(menu);
  expect(box.width).toBe(320 - 2 * COLLISION_PADDING);
  expect(box.left).toBeGreaterThanOrEqual(COLLISION_PADDING - 1);
  expect(box.right).toBeLessThanOrEqual(320 - COLLISION_PADDING + 1);

  // The command really is too long here, so the span itself must shrink and
  // ellipsize rather than run past the row and be clipped by the menu.
  const line = await lineOf(text);
  expect(line).toEqual({ singleLine: true, ellipsis: true, overflows: true });
  const bounds = await text.evaluate((node) => {
    const span = node.getBoundingClientRect();
    const row = node.closest('[role="menuitem"]')!;
    const rowRect = row.getBoundingClientRect();
    const rowPaddingRight = Number.parseFloat(getComputedStyle(row).paddingRight);
    const menuRect = node.closest('[role="menu"]')!.getBoundingClientRect();
    return {
      spanRight: span.right,
      rowContentRight: rowRect.right - rowPaddingRight,
      rowRight: rowRect.right,
      menuRight: menuRect.right,
    };
  });
  expect(bounds.spanRight).toBeLessThanOrEqual(bounds.rowContentRight + 1);
  expect(bounds.rowRight).toBeLessThanOrEqual(bounds.menuRight + 1);
  // The full command is still in the DOM, the title and the accessible name.
  await expect(text).toHaveText(command);
  await expect(text).toHaveAttribute("title", command);
  await preview(page, testInfo, "more-actions-narrow-320");
});
