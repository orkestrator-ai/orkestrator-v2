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

test("a waiting command says what it waits for, who holds the slots and since when", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-waiting&view=build");
  const table = page.getByRole("table", { name: "Validation commands" });
  await expect(table).toContainText("16 of 16 test slots are taken and it needs one.");
  await expect(table).toContainText(
    /Held by invoice-export \(8 slots, since .+\), checkout-redesign/,
  );
  await expect(table).toContainText("it starts by itself at");
  await expect(table.getByRole("button", { name: /^Run .* now$/ })).toBeVisible();
  await expect(table.getByRole("button", { name: /^Stop / })).toBeVisible();
  await table.scrollIntoViewIfNeeded();
  await shot(page, "waiting", testInfo.project.name);
});

test("a step the machine had no room for reads not completed, never as passed", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-no-room&view=build");
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "running");
  await expect(node(page, "Test")).toContainText("Not completed");
  await expect(node(page, "Test")).toHaveAttribute("aria-label", /Waiting for room/);
  await expect(node(page, "Verify")).toHaveAttribute("data-flow-state", "not-started");
  const notice = page.getByRole("status", { name: "Tests not completed" });
  await expect(notice).toContainText("the change is not tested");
  await expect(notice).toContainText("Next try:");
  const list = page.getByTestId("pipeline-test-list");
  await expect(list.getByText("waits for room", { exact: true })).toHaveCount(2);
  const width = await list.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(width).toBeLessThanOrEqual(0);
  await notice.scrollIntoViewIfNeeded();
  await shot(page, "no-room", testInfo.project.name);
});

test("a step whose runners were lost says so, and not that the machine was full", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-lost&view=build");
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "running");
  await expect(node(page, "Test")).toContainText("Not completed: runner lost");
  await expect(node(page, "Test")).toHaveAttribute("aria-label", /Waiting for a new runner/);
  const notice = page.getByRole("status", { name: "Tests not completed" });
  await expect(notice).toContainText("could not start");
  await expect(notice).not.toContainText("no room");
  const list = page.getByTestId("pipeline-test-list");
  await expect(list.getByText("runner lost", { exact: true })).toHaveCount(2);
  await notice.scrollIntoViewIfNeeded();
  await shot(page, "runner-lost", testInfo.project.name);
});

test("a test runner that does not answer is named, with since when and what follows", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-silent&view=build");
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "running");
  await expect(node(page, "Test")).toContainText("Not completed: runner hangs");
  await expect(node(page, "Test")).toHaveAttribute("aria-label", /Runner does not answer/);
  const notice = page.getByRole("status", { name: "Test runner does not answer" });
  await expect(notice).toContainText(
    /No sign of life since .+\. After 2 minutes it counts as lost/,
  );
  await expect(notice).not.toContainText("no room");
  const list = page.getByTestId("pipeline-test-list");
  const width = await list.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(width).toBeLessThanOrEqual(0);
  await notice.scrollIntoViewIfNeeded();
  await shot(page, "runner-silent", testInfo.project.name);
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

test("checks without a pass are named in Notes and in the Test step, and ask for nothing", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-gaps&view=build");
  await expect(node(page, "Test")).toHaveAttribute("aria-label", /Tests need a look/);
  const recorded = page.getByTestId("pipeline-recorded-tests");
  const noted = recorded.getByRole("region", { name: "Tests need a look" });
  await expect(noted).toContainText("The program docker is not installed on this machine.");
  await expect(noted).toContainText("and 1 more with the same reason");
  await expect(page.getByText(/Nothing (was )?flagged/)).toHaveCount(0);
  await noted.scrollIntoViewIfNeeded();
  await shot(page, "gaps-notes", testInfo.project.name);
  await recorded.getByRole("button", { name: "Open the Test step" }).click();
  const list = page.getByTestId("pipeline-test-list");
  const gaps = list.getByRole("region", { name: "Tests need a look" });
  await expect(gaps.getByText("no pass", { exact: true })).toHaveCount(6);
  await expect(gaps).toContainText("tests/live/transfer.test.ts");
  await expect(list.getByRole("button")).toHaveCount(0);
  const width = await list.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(width).toBeLessThanOrEqual(0);
  await shot(page, "gaps", testInfo.project.name);
});

test("a check the change still breaks says in Notes and in the Test step that it is not ready", async ({
  page,
}, testInfo) => {
  await page.goto("/pipeline-flow?scenario=tests-last-not-ready&view=build");
  await expect(node(page, "Notes")).toContainText("Not ready to merge");
  const recorded = page.getByTestId("pipeline-recorded-tests");
  const noted = recorded.getByRole("region", { name: "Not ready to merge" });
  await expect(noted).toContainText("bun run lint");
  await expect(noted).toContainText("'rounded' is assigned a value but never used");
  await expect(page.getByText(/Nothing (was )?flagged/)).toHaveCount(0);
  await noted.scrollIntoViewIfNeeded();
  await shot(page, "not-ready-notes", testInfo.project.name);
  await recorded.getByRole("button", { name: "Open the Test step" }).click();
  const list = page.getByTestId("pipeline-test-list");
  await expect(list.getByRole("region", { name: "Not ready to merge" })).toBeVisible();
  const width = await list.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(width).toBeLessThanOrEqual(0);
  await shot(page, "not-ready", testInfo.project.name);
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
