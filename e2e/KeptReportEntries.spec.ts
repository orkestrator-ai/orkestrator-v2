import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

const shot = (page: Page, name: string, project: string) =>
  page.screenshot({
    path: path.resolve(`output/visual-previews/kept-report-entries-${name}-${project}.png`),
  });

/** No part of the section runs past its box: a command is one long word. */
async function expectFits(page: Page): Promise<void> {
  const overflow = await page
    .getByTestId("kept-report-entries")
    .evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

test("a build's report says what it left out after a refusal", async ({ page }, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last&view=build");
  await page
    .getByRole("tablist", { name: "Build pipeline" })
    .getByRole("tab", { name: /^Build,/ })
    .click();
  const report = page.getByTestId("pipeline-address-report");
  await expect(report.locator("summary")).toContainText("1 left out");
  await report.locator("summary").click();
  const kept = page.getByTestId("kept-report-entries");
  await expect(kept).toContainText("failed check `bun test tests/browser/invoice.test.ts`");
  await expect(report.getByRole("region", { name: "Notes" })).toHaveText(
    "NotesThe old rounding helper stays for the archive import.",
  );
  await expectFits(page);
  await kept.scrollIntoViewIfNeeded();
  await shot(page, "pipeline", testInfo.project.name);
});

test("Multi Review says what Address Findings left out", async ({ page }, testInfo) => {
  await page.goto("/multi-review-flow?phase=completed&reviewers=2");
  await page.getByRole("tab", { name: /^Address Findings,/ }).click();
  await expect(page.getByTestId("kept-report-entries")).toContainText(
    "limitation: Not tested on a narrow screen.",
  );
  await expectFits(page);
  await page.getByTestId("kept-report-entries").scrollIntoViewIfNeeded();
  await shot(page, "multi-review", testInfo.project.name);
});

test("Multi Review says what its preparation left out", async ({ page }, testInfo) => {
  await page.goto("/multi-review-flow?phase=interactive&reviewers=2&tests=passed");
  await page.getByRole("tab", { name: /^Review package,/ }).click();
  await expect(page.getByTestId("kept-report-entries")).toContainText(
    "limitation: The import path has no test.",
  );
  await expectFits(page);
  await page.getByTestId("kept-report-entries").scrollIntoViewIfNeeded();
  await shot(page, "review-package", testInfo.project.name);
});
