import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

/** The Test step of a Multi Review that tests after its fixes. */

const graph = (page: Page) => page.getByRole("tablist", { name: "Multi Review pipeline" });
const node = (page: Page, title: string) =>
  graph(page).getByRole("tab", { name: new RegExp(`^${title}`) });
const inspector = (page: Page) => page.getByTestId("multi-review-inspector");
const shot = (page: Page, name: string, project: string) =>
  page.screenshot({
    path: path.resolve(`output/visual-previews/multi-review-test-step-${name}-${project}.png`),
  });

async function expectNodesApart(page: Page) {
  const boxes = await graph(page)
    .getByRole("tab")
    .evaluateAll((nodes) =>
      nodes.map((entry) => {
        const { left, right, top, bottom } = entry.getBoundingClientRect();
        return { left, right, top, bottom };
      }),
    );
  for (const [index, a] of boxes.entries()) {
    for (const b of boxes.slice(index + 1)) {
      const apart =
        a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
      expect(apart, JSON.stringify([a, b])).toBe(true);
    }
  }
}

/** Three footer buttons do not fit a phone's width on one line. */
async function expectFooterInView(page: Page) {
  const viewport = page.viewportSize()!.width;
  for (const button of await page.locator("footer").getByRole("button").all()) {
    const box = (await button.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport);
  }
}

test("a finished review shows its tests, why each ran and what was not covered", async ({
  page,
}, testInfo) => {
  await page.goto("/multi-review-flow?phase=interactive&reviewers=3&tests=passed");
  await node(page, "Test").click();
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "complete");
  const list = inspector(page).getByTestId("pipeline-test-list");
  await expect(list.getByRole("heading", { level: 3 })).toHaveText(
    "27 tests passed, 0 failed, 1 skipped.",
  );
  await expect(list.getByRole("heading", { level: 3 })).toBeInViewport();
  await expect(list.getByText("Orkestrator: Uses src/totals.ts", { exact: false })).toBeVisible();
  await expect(list.getByRole("region", { name: "Not covered" })).toBeVisible();
  const width = await list.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(width).toBeLessThanOrEqual(0);
  await expectNodesApart(page);
  await shot(page, "passed", testInfo.project.name);
});

test("a review in its Test step keeps its package and fixes finished", async ({
  page,
}, testInfo) => {
  await page.goto("/multi-review-flow?phase=interactive&reviewers=3&tests=running");
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "running");
  await expect(node(page, "Review package")).toHaveAttribute("data-flow-state", "complete");
  await expect(node(page, "Address Findings")).toHaveAttribute("data-flow-state", "complete");
  await node(page, "Test").click();
  await expect(inspector(page).getByTestId("pipeline-test-list")).toContainText("not run yet");
  await expect(inspector(page).getByRole("button", { name: "Pause" })).toBeVisible();
  await shot(page, "running", testInfo.project.name);
});

test("blocked tests say why no pull request opens and offer both ways on", async ({
  page,
}, testInfo) => {
  await page.goto("/multi-review-flow?phase=interactive&reviewers=3&tests=blocked");
  await node(page, "Test").click();
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "failed");
  await expect(inspector(page).getByTestId("multi-review-test-step")).toContainText(
    "Tests are not passing.",
  );
  await expect(page.getByRole("button", { name: "Address failed tests" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Run tests again" }).first()).toBeVisible();
  await expectNodesApart(page);
  await expectFooterInView(page);
  await shot(page, "blocked", testInfo.project.name);
});

test("a graph-engine review whose tests failed to run offers Retry", async ({ page }, testInfo) => {
  await page.goto("/multi-review-flow?phase=interactive&reviewers=3&tests=failed");
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "failed");
  await expect(page.getByRole("button", { name: "Retry failed stage" })).toBeVisible();
  await node(page, "Review package").click();
  await expect(inspector(page).getByRole("button", { name: "Restart" })).toHaveCount(0);
  await node(page, "Address Findings").click();
  await expect(inspector(page).getByRole("button", { name: "Restart", exact: true })).toBeVisible();
  await expectNodesApart(page);
  await expectFooterInView(page);
  await shot(page, "failed", testInfo.project.name);
});

test("findings that wait for the user offer the fixes and the tests", async ({
  page,
}, testInfo) => {
  await page.goto("/multi-review-flow?phase=ready&reviewers=3&tests=waiting");
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "not-started");
  await expect(page.getByRole("button", { name: "Run tests", exact: true }).first()).toBeVisible();
  await expectFooterInView(page);
  await shot(page, "waiting", testInfo.project.name);
});

test("a clean review goes from its report to the tests", async ({ page }, testInfo) => {
  await page.goto("/multi-review-flow?phase=ready&reviewers=3&tests=clean");
  await expect(node(page, "Test")).toHaveAttribute("data-flow-state", "complete");
  await expect(node(page, "Address Findings")).toHaveAttribute("aria-label", /Nothing to fix/);
  await expectNodesApart(page);
  await shot(page, "clean", testInfo.project.name);
});

test("a review that validates before its reviewers has no Test step", async ({
  page,
}, testInfo) => {
  await page.goto("/multi-review-flow?phase=interactive&reviewers=3");
  await expect(node(page, "Address Findings")).toBeVisible();
  await expect(node(page, "Test")).toHaveCount(0);
  await shot(page, "old-order", testInfo.project.name);
});
