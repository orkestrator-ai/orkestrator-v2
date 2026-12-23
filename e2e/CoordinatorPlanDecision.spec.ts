import { expect, test } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const previewDir = path.resolve(import.meta.dirname, "../output/visual-previews");

test("the tab says which plan the coordinator accepted, and when", async ({ page }, testInfo) => {
  await page.goto("/coordinator-plan-decision");
  const accepted = page.locator('[data-plan-decision="accepted"]');
  const returned = page.locator('[data-plan-decision="returned"]');
  await expect(accepted).toContainText("The coordinator accepted this plan");
  await expect(accepted.locator("time")).toHaveAttribute("datetime", "2026-12-23T10:11:00.000Z");
  await expect(returned).toContainText("The coordinator sent this plan back with a comment");
  // Each line sits under the plan it answers, inside the transcript's width.
  const row = (await accepted.boundingBox())!;
  const building = (await page.getByText("The retry limit is in place").boundingBox())!;
  const plan = (await page.getByText("Cover it with a test").boundingBox())!;
  expect(row.y).toBeGreaterThan(plan.y);
  expect(row.y).toBeLessThan(building.y);
  expect(row.x + row.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (process.env.ORKESTRATOR_CAPTURE_PLAN_PREVIEWS === "1") {
    await mkdir(previewDir, { recursive: true });
    await page.screenshot({
      path: path.join(previewDir, `coordinator-accepted-plan-${testInfo.project.name}.png`),
    });
  }
});
