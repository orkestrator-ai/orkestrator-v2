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
    "27 tests passed, 0 failed, 1 skipped.",
  );
  await expect(list).toContainText("Chosen: 2 of 5,208 test files and 1 check.");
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
  await expect(page.getByTestId("pipeline-test-list")).not.toContainText("No tests ran");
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

test("the user accepts a check that blocks the build, with a reason", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-blocked&view=build");
  await node(page, "Test").click();
  const list = page.getByTestId("pipeline-test-list");
  await expect(list).toContainText("The ticket asks for it.");
  const open = list.getByRole("button", { name: /^Accept without a pass/ });
  await expect(open).toHaveCount(1);
  await open.scrollIntoViewIfNeeded();
  await shot(page, "blocked", testInfo.project.name);
  await open.click();
  const reason = list.getByRole("textbox", { name: /Why may the change go on/ });
  await expect(reason).toBeFocused();
  await expect(list.getByRole("button", { name: "Accept", exact: true })).toBeDisabled();
  await reason.fill("The payment sandbox is down today.");
  await list.getByRole("button", { name: "Accept", exact: true }).scrollIntoViewIfNeeded();
  await shot(page, "accepting", testInfo.project.name);
  const width = await list.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(width).toBeLessThanOrEqual(0);
  await list.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(list).toContainText("The payment sandbox is down today.");
  await expect(list).toContainText("1 accepted without a pass");
  await expect(open).toHaveCount(0);
  await list.getByText("You accepted it on", { exact: false }).scrollIntoViewIfNeeded();
  await shot(page, "accepted", testInfo.project.name);
  const sent = await page.evaluate(() =>
    window.__pipelineCommands!.filter(({ command }) => command === "accept_build_pipeline_test"),
  );
  expect(sent).toHaveLength(1);
});

test("a finished build opens on Notes, whose results lead to the Test step", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-twice&view=build");
  const recorded = page.getByTestId("pipeline-recorded-tests");
  await expect(recorded.getByRole("heading")).toHaveText("46 tests passed, 0 failed, 1 skipped.");
  await expect(recorded).toBeInViewport();
  await shot(page, "notes", testInfo.project.name);
  await recorded.getByRole("button", { name: "Open the Test step" }).click();
  await expect(node(page, "Test 2")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("test-results-summary")).toBeInViewport();
  await expect(node(page, "Test 2")).not.toContainText("test-01");
});

test("an earlier test run keeps its counts", async ({ page }, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-twice&view=build");
  await node(page, "Test").click();
  await expect(page.getByTestId("pipeline-earlier-test-run")).toHaveText(
    "44 tests passed, 2 failed, 1 skipped",
  );
  await expect(page.getByTestId("pipeline-earlier-test-run")).toBeInViewport();
  await shot(page, "earlier-run", testInfo.project.name);
});

test("a step that ran no test is grey and says why", async ({ page }, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-none&view=build");
  await expect(node(page, "Test")).toHaveAttribute("aria-label", /No tests ran/);
  await node(page, "Test").click();
  const summary = page.getByTestId("test-results-summary");
  await expect(summary).toHaveAttribute("data-tone", "none");
  await expect(summary).toContainText("Why: Only documentation changed, and no test reads it.");
  await shot(page, "none", testInfo.project.name);
});

test("a build stopped on its tests opens there, with the results in view", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-skipped&view=build");
  await expect(node(page, "Test")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("test-results-summary")).toBeInViewport();
  await shot(page, "stopped", testInfo.project.name);
});

test("choosing the Test step brings its results into view", async ({ page }) => {
  await page.goto("/pipeline-flow?scenario=tests-last&view=build");
  await node(page, "Build").click();
  await node(page, "Test").click();
  await expect(page.getByTestId("test-results-summary")).toBeInViewport();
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
