import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

/**
 * Failing checks of a pull request in a real browser
 * (`e2e/fixture/PullRequestFailedChecksFixture.tsx`): the row menu by
 * right-click and by press and hold, the failing marker's menu, and the end of
 * a failed log. The unit tests in `PullRequestFailedChecks.test.tsx` own the
 * states; this covers what needs a real layout or a real touch.
 * Screenshots land in `output/visual-previews/`.
 */

async function preview(page: Page, testInfo: TestInfo, name: string) {
  const dir = path.resolve("output/visual-previews");
  await mkdir(dir, { recursive: true });
  await page.screenshot({
    path: path.join(dir, `failed-checks-${name}-${testInfo.project.name}.png`),
  });
}

const open = (page: Page, query: string) => page.goto(`/pull-request-failed-checks?${query}`);

function calls(page: Page, command: string) {
  return page.evaluate(
    (name) =>
      (window.failedChecksFixtureCalls ?? [])
        .filter((call) => call.command === name)
        .map((call) => call.args),
    command,
  );
}

async function settled(menu: Locator) {
  await expect(menu).toBeVisible();
  await menu.evaluate((element) =>
    Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)),
  );
  const box = await menu.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, right: rect.right, viewport: document.documentElement.clientWidth };
  });
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(box.viewport);
  return menu;
}

const row = (page: Page, title: string) =>
  page.getByTestId("pull-request-row").filter({ hasText: title });

async function openMarker(page: Page) {
  await page.getByTestId("checks-summary").click();
  return settled(page.getByTestId("failed-checks-menu"));
}

test("right-click a row offers Fix with agent, or says why it cannot", async ({
  page,
}, testInfo) => {
  await open(page, "surface=list");
  await row(page, "usage history").click({ button: "right" });
  const menu = await settled(page.getByTestId("pull-request-context-menu"));
  const fix = menu.getByRole("menuitem", { name: "Fix with agent" });
  await expect(fix).toBeEnabled();
  await preview(page, testInfo, "list-menu");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  await row(page, "keep the filter").click({ button: "right" });
  await settled(menu);
  await expect(fix).toBeDisabled();
  await expect(fix).toContainText("comes from a fork");
  await preview(page, testInfo, "list-menu-fork");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  await row(page, "export format").click({ button: "right" });
  await settled(menu);
  await expect(fix).toBeDisabled();
  await expect(fix).toContainText("No checks are failing.");
});

test("press and hold opens the same menu without opening the pull request", async ({
  page,
  hasTouch,
  browserName,
}, testInfo) => {
  test.skip(!hasTouch || browserName !== "chromium", "needs CDP touch input");
  await open(page, "surface=list");
  const box = (await row(page, "usage history").boundingBox())!;
  const touchPoints = [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }];
  const client = await page.context().newCDPSession(page);
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
  const menu = await settled(page.getByTestId("pull-request-context-menu"));
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(menu.getByRole("menuitem", { name: "Fix with agent" })).toBeEnabled();
  await expect(menu).toBeVisible();
  expect(await calls(page, "openPullRequest")).toEqual([]);
  await preview(page, testInfo, "list-menu-press-and-hold");

  await menu.getByRole("menuitem", { name: "Fix with agent" }).tap();
  await expect.poll(() => calls(page, "fix_github_pull_request_checks")).toHaveLength(1);
});

test("the failing marker lists the checks and opens a failed log in the app", async ({
  page,
}, testInfo) => {
  await open(page, "surface=view");
  await page.getByRole("tab", { name: /Code/ }).click();
  const menu = await openMarker(page);
  await expect(menu.getByRole("menuitem", { name: "Fix with agent" })).toBeEnabled();
  await expect(menu.getByRole("menuitem", { name: "Re-run failed jobs" })).toBeEnabled();
  await preview(page, testInfo, "marker-menu");

  await menu.getByRole("menuitem", { name: /unit tests/ }).click();
  const log = page.getByLabel("End of the log of unit tests");
  await expect(log).toBeInViewport();
  // It opens at its end, where the failure is.
  await expect
    .poll(() =>
      log.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight),
    )
    .toBeLessThanOrEqual(1);
  await expect(page.getByRole("button", { name: "Open the full log on GitHub" })).toBeVisible();
  // Nothing in the view scrolls sideways except the log itself.
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
  await preview(page, testInfo, "log");
});

test("re-run shows the job as running", async ({ page }, testInfo) => {
  await open(page, "surface=view");
  const menu = await openMarker(page);
  await menu.getByRole("menuitem", { name: "Re-run failed jobs" }).click();
  const checks = page.getByTestId("pull-request-checks");
  await expect(
    checks.getByRole("listitem").filter({ hasText: "unit tests" }).getByLabel("Pending"),
  ).toBeVisible();
  await preview(page, testInfo, "rerun");
});

for (const [state, reason] of [
  ["fork", "comes from a fork"],
  ["no-project", "isn't a project in Orkestrator"],
] as const) {
  test(`Fix with agent is disabled with its reason: ${state}`, async ({ page }, testInfo) => {
    await open(page, `surface=view&state=${state}`);
    const fix = (await openMarker(page)).getByRole("menuitem", { name: "Fix with agent" });
    await expect(fix).toBeDisabled();
    await expect(fix).toContainText(reason);
    await preview(page, testInfo, `marker-menu-${state}`);
  });
}

test("a log GitHub cannot return is explained and stays linked", async ({ page }, testInfo) => {
  await open(page, "surface=view&state=unreadable");
  await page
    .getByTestId("pull-request-checks")
    .getByRole("button", { name: /unit tests/, expanded: false })
    .click();
  await expect(page.getByText("GitHub no longer has this log.")).toBeVisible();
  await page.getByRole("button", { name: "Open the full log on GitHub" }).click();
  expect(await calls(page, "openExternal")).toEqual([
    "https://github.com/acme/widget-dashboard/actions/runs/50/job/11",
  ]);
  await preview(page, testInfo, "log-unavailable");
});

test("an environment that already fixes this commit is offered, not repeated", async ({
  page,
}, testInfo) => {
  await open(page, "surface=view&state=existing");
  await (await openMarker(page)).getByRole("menuitem", { name: "Fix with agent" }).click();
  await expect(page.getByText("“fix-checks-pr-42” is already fixing this commit")).toBeVisible();
  await expect(page.getByRole("button", { name: "Open environment" })).toBeVisible();
  await preview(page, testInfo, "existing");
});

test("starting says which environment has to pull the fix", async ({ page }, testInfo) => {
  await open(page, "surface=view&state=shared");
  await (await openMarker(page)).getByRole("menuitem", { name: "Fix with agent" }).click();
  await expect(
    page.getByText("“usage-history” also works on this branch and will need to pull the fix."),
  ).toBeVisible();
  await preview(page, testInfo, "started-shared-branch");
});
