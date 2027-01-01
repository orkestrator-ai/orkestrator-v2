import { expect, test } from "@playwright/test";

test("the standing instruction shows its words and one Clear button", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "mobile-chromium";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1100, height: 400 });
  await page.goto("/coordinator-standing-instruction");
  const strip = page.getByRole("region", { name: "Standing instruction" });
  await expect(strip).toContainText("Work through the backlog overnight");
  await expect(strip).toContainText("Build all the tickets in the backlog tonight");
  await expect(strip).toContainText("It grants no permission");
  await page.screenshot({
    path: `output/visual-previews/standing-instruction-active-${testInfo.project.name}.png`,
  });
  await strip.getByRole("button", { name: "Clear" }).click();
  await expect(strip).toHaveCount(0);
});

test("an instruction whose time passed says so and offers Dismiss", async ({ page }, testInfo) => {
  await page.goto("/coordinator-standing-instruction?ended");
  const strip = page.getByRole("region", { name: "Standing instruction" });
  await expect(strip).toContainText("ended: its time passed");
  await expect(strip.getByRole("button", { name: "Clear" })).toHaveCount(0);
  await page.screenshot({
    path: `output/visual-previews/standing-instruction-ended-${testInfo.project.name}.png`,
  });
  await strip.getByRole("button", { name: "Dismiss" }).click();
  await expect(strip).toHaveCount(0);
});
