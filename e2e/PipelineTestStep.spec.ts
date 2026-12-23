import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

const graph = (page: Page) => page.getByRole("tablist", { name: "Build pipeline" });
const node = (page: Page, title: string) =>
  graph(page).getByRole("tab", { name: new RegExp(`^${title},`) });
const titles = (page: Page) =>
  graph(page)
    .getByRole("tab")
    .evaluateAll((nodes) => nodes.map((entry) => entry.getAttribute("aria-label")!.split(",")[0]!));
const shot = (page: Page, name: string, project: string) =>
  page.screenshot({
    path: path.resolve(`output/visual-previews/pipeline-test-step-${name}-${project}.png`),
  });

test("a finished build shows Test after Review with the list, its reasons and its gaps", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last&view=build");
  const order = (await titles(page)).filter((title) =>
    ["Build", "Review", "Fix", "Test", "Verify"].includes(title),
  );
  expect(order).toEqual(["Build", "Review", "Test", "Verify"]);
  await node(page, "Test").click();
  const list = page.getByTestId("pipeline-test-list");
  await expect(list.getByRole("heading", { level: 3 })).toHaveText(
    "2 of 5,208 test files and 1 check",
  );
  await expect(list.getByText("Orkestrator: Uses src/totals.ts", { exact: false })).toBeVisible();
  await expect(list.getByRole("region", { name: "Not covered" })).toBeVisible();
  const width = await list.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(width).toBeLessThanOrEqual(0);
  await shot(page, "finished", testInfo.project.name);
});

test("a build in its Test step names the step and takes no message", async ({ page }, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-running&view=build");
  await expect(page.getByTestId("build-pipeline-header")).toContainText("Testing");
  await expect(node(page, "Fix")).toBeVisible();
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "running");
  await expect(page.getByTestId("pipeline-test-list")).toContainText("not run yet");
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await shot(page, "running", testInfo.project.name);
});

test("a test file that skipped itself is shown as open, apart from a suite not needed", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-skipped&view=build");
  await node(page, "Test").click();
  const list = page.getByTestId("pipeline-test-list");
  await expect(list).toContainText("2 passed · 1 not needed · 1 without a result");
  await expect(list.getByText("skipped itself", { exact: true })).toBeVisible();
  await expect(list.getByText("not needed", { exact: true })).toBeVisible();
  await shot(page, "skipped", testInfo.project.name);
});

test("project settings explain both orders and start on the new one", async ({
  page,
}, testInfo) => {
  await page.goto("/project-review-settings");
  // A narrow window lists the sections in a menu.
  const menu = page.getByRole("combobox", { name: "Settings section" });
  if (await menu.isVisible()) {
    await menu.click();
    await page.getByRole("option", { name: "Review & tests" }).click();
  } else await page.getByRole("button", { name: "Review & tests" }).click();
  const after = page.getByRole("radio", { name: /Only the tests a change needs/ });
  const before = page.getByRole("radio", { name: /Full validation before every review/ });
  await expect(after).toBeChecked();
  await shot(page, "setting", testInfo.project.name);
  await before.check();
  await expect(after).not.toBeChecked();
});
