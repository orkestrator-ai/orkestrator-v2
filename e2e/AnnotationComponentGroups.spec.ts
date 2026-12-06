/**
 * Shared-component groups in the real annotation panel (to-do 8339, retired), against
 * the fixture's in-page backend: the Components scope, a group's notes and
 * selection, the tray's framing and the composer option, chips, and the
 * per-page review, kept inside the panel at desktop and narrow widths.
 *
 * ORKESTRATOR_E2E_VISUAL_PREVIEWS=<dir> also saves each state as a PNG there.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

const PREVIEWS = process.env.ORKESTRATOR_E2E_VISUAL_PREVIEWS;

async function snap(page: Page, name: string, region?: Locator) {
  if (!PREVIEWS) return;
  mkdirSync(PREVIEWS, { recursive: true });
  const target = region ?? page.getByRole("complementary").first();
  await target.screenshot({ path: path.join(PREVIEWS, `${name}.png`) });
}

/** Nothing in the panel scrolls sideways. */
async function expectNoHorizontalOverflow(panel: Locator) {
  const overflowing = await panel.evaluate((root) =>
    Array.from(root.querySelectorAll<HTMLElement>("*"))
      .filter(
        (node) =>
          node.scrollWidth > node.clientWidth + 1 &&
          getComputedStyle(node).overflowX !== "hidden" &&
          getComputedStyle(node).overflowX !== "clip",
      )
      .filter((node) => !["truncate"].some((name) => node.classList.contains(name)))
      .map((node) => node.outerHTML.slice(0, 120)),
  );
  expect(overflowing).toEqual([]);
}

for (const [label, width] of [
  ["desktop", 1280],
  ["narrow", 390],
] as const) {
  test.describe(`${label} (${width}px)`, () => {
    test.use({ viewport: { width, height: 900 } });

    test("Components scope, a group, its selection and the composer option", async ({ page }) => {
      await page.goto("/annotation-component-groups");
      const panel = page.getByRole("complementary").first();
      const groups = panel.getByRole("list", { name: "Shared components" });
      await expect(groups.getByRole("listitem")).toHaveCount(2);
      await expect(groups.getByText("3 notes on 3 pages")).toBeVisible();
      await expectNoHorizontalOverflow(panel);
      await snap(page, `components-overview-${label}`);

      await panel.getByRole("button", { name: /Open component Button/ }).click();
      const members = panel.getByRole("list", { name: "Notes on this component" });
      await expect(members.getByRole("listitem")).toHaveCount(3);
      await expect(panel.getByText(/A request takes 3 notes on 3 pages/)).toBeVisible();
      await expectNoHorizontalOverflow(panel);
      await snap(page, `component-group-${label}`);

      // The tray and composer do not scroll inside a short panel (they overrun the
      // list there, with or without groups), so this step gets room to show them.
      await page.setViewportSize({ width, height: 1800 });
      await panel.getByRole("button", { name: "Select group" }).click();
      const tray = panel.getByRole("region", { name: "Batch review" });
      await expect(tray.locator('[data-tray-component="grouped"]')).toContainText(
        "One shared component: Button",
      );
      await tray.getByRole("button", { name: "Request changes for selected…" }).click();
      const composer = panel.getByRole("region", { name: "Ask an agent" });
      await composer.getByRole("radio", { name: /Claude Code/ }).click();
      const option = composer.locator("[data-shared-component-option] input");
      await expect(option).toBeChecked();
      await composer.getByRole("button", { name: /Request changes from/ }).click();
      await expect(composer.locator("[data-preparation-shared-component]")).toBeVisible();
      await expectNoHorizontalOverflow(panel);
      await snap(page, `component-tray-composer-${label}`, tray);
    });

    test("chips on grouped notes, and the per-page review", async ({ page }) => {
      await page.goto("/annotation-component-groups?view=all");
      const panel = page.getByRole("complementary").first();
      await expect(panel.locator("[data-component-chip]")).toHaveCount(5);
      await expectNoHorizontalOverflow(panel);
      await snap(page, `component-chips-${label}`);

      await page.goto("/annotation-component-groups?view=review");
      const review = page.getByRole("region", { name: "Shared component review" });
      await expect(review.getByRole("listitem")).toHaveCount(3);
      await expect(review.locator("[data-shared-capture-count]")).toContainText(
        "Captured on 0 of 3 selected pages",
      );
      await review.scrollIntoViewIfNeeded();
      await expectNoHorizontalOverflow(page.getByRole("complementary").first());
      await snap(page, `shared-component-review-${label}`);
    });

    test("a backend without groups shows the panel as before", async ({ page }) => {
      await page.goto("/annotation-component-groups?view=all&legacy=1");
      const panel = page.getByRole("complementary").first();
      await expect(panel.getByRole("combobox", { name: "Pages" }).locator("option")).toHaveText([
        "This page",
        "All pages",
      ]);
      await expect(panel.locator("[data-component-chip]")).toHaveCount(0);
      await snap(page, `components-before-${label}`);
    });
  });
}
