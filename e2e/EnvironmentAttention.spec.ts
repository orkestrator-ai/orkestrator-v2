import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const lines = (page: Page) => page.getByTestId("environment-attention-line");

test("each waiting or unread row says what it needs, and only those rows", async ({ page }) => {
  await page.goto("/environment-attention");
  const rows = lines(page);
  // Working and idle-seen rows have no line, nor does a plain unread finish:
  // its bell beside the name says so on its own.
  await expect(rows).toHaveCount(12);
  await expect(rows.nth(0)).toHaveText(
    /^Needs approval: Claude wants to run bun install · \d+ min$/,
  );
  await expect(rows.nth(1)).toHaveText(
    /^Question: Which API should this use: REST or GraphQL\? · \d+ min · 2 waiting$/,
  );
  // A form that may hold sensitive input keeps its label alone.
  await expect(rows.nth(2)).toHaveText(/^Needs input · \d+ min$/);
  await expect(rows.nth(3)).toHaveText("Agent failed");
  await expect(rows.nth(4)).toHaveText("Build failed");
  await expect(rows.nth(5)).toHaveText("Agent failed: lost connection to the agent");
  await expect(rows.nth(6)).toHaveText("Agent failed · last known");
  await expect(rows.nth(7)).toHaveText("Setup needs your approval");
  await expect(rows.nth(8)).toHaveText("Agent failed: usage limit reached");
  await expect(rows.nth(9)).toHaveText("Build failed in the Review step");
  await expect(rows.nth(10)).toHaveText("Interrupted by an app update");
  await expect(rows.nth(11)).toHaveText("Interrupted by a restart");
  await expect(page.getByText("unread", { exact: false })).toHaveCount(0);
  await expect(page.getByText("Finished · result unread")).toHaveCount(0);
});

for (const kind of ["agent", "terminal-keyed"] as const) {
  test(`a finished ${kind} tab opens from its unread row and clears after render`, async ({
    page,
  }, testInfo) => {
    await page.goto(`/sidebar-drag?unread-result=${kind}`);
    const tab = page.getByRole("region", { name: "Selected tab" });
    const row = page.getByRole("button", { name: /^p-env-1,/ });
    const bell = row.getByLabel("New completed activity");
    await expect(tab).toHaveText("Sibling tab");
    await expect(bell).toBeVisible();
    await expect(page.getByText("Finished · result unread")).toHaveCount(0);
    if (kind === "agent") {
      await page.locator("main").screenshot({
        path: path.resolve(
          "output/visual-previews",
          `sidebar-before-opening-unread-result-${testInfo.project.name}.png`,
        ),
      });
    }

    await page.getByRole("button", { name: /^p-env-2,/ }).click();
    await expect(tab).toHaveText("Another environment");
    if (kind === "agent") await bell.click();
    else await row.press("Enter");
    const render = tab.getByRole("button", { name: "Render finished result" });
    await expect(render).toBeVisible();
    await expect(bell).toBeVisible();
    await expect(page.getByTestId("sidebar-writes")).not.toContainText("set_environment_unread");
    if (kind === "agent") {
      await page.locator("main").screenshot({
        path: path.resolve(
          "output/visual-previews",
          `sidebar-awaiting-result-render-${testInfo.project.name}.png`,
        ),
      });
    }
    await render.click();
    await expect(tab).toHaveText("Completed result");
    await expect(bell).toHaveCount(0);
    await expect(page.getByTestId("sidebar-writes")).toContainText(
      '"sessionKeys":["env-p-env-1:finished-result"]',
    );
    if (kind === "agent") {
      await page.locator("main").screenshot({
        path: path.resolve(
          "output/visual-previews",
          `sidebar-after-rendering-unread-result-${testInfo.project.name}.png`,
        ),
      });
    }

    await page.reload();
    await expect(tab).toHaveText("Sibling tab");
    await expect(row).toBeVisible();
    await expect(bell).toHaveCount(0);
  });
}

test("an environment-wide terminal finish opens the restored sibling tab", async ({ page }) => {
  await page.goto("/sidebar-drag?unread-result=terminal");
  const row = page.getByRole("button", { name: /^p-env-1,/ });
  const bell = row.getByLabel("New completed activity");
  await expect(bell).toBeVisible();
  await expect(page.getByText("Finished · result unread")).toHaveCount(0);
  await row.click();
  await expect(page.getByRole("region", { name: "Selected tab" })).toHaveText("Sibling tab");
  await expect(bell).toHaveCount(0);
});

test("clicking a line opens the tab holding the request, not just the row", async ({ page }) => {
  await page.goto("/environment-attention");
  await page.getByRole("button", { name: /^Question: Which API/ }).click();
  await expect(page.getByTestId("attention-opened")).toHaveText("api-client: api-client-agent");
  await lines(page).nth(3).click();
  await expect(page.getByTestId("attention-opened")).toHaveText("flaky-ci: flaky-ci-agent");
  await lines(page).nth(4).click();
  await expect(page.getByTestId("attention-opened")).toHaveText("nightly-build: build-pipeline");
  // What an unreachable machine last reported opens its environment alone.
  await lines(page).nth(6).click();
  await expect(page.getByTestId("attention-opened")).toHaveText("remote-report: environment");
});

test("a failure's bell says what failed, and a long reason is cut short but readable", async ({
  page,
}) => {
  await page.goto("/environment-attention");
  const sidebar = page.getByTestId("attention-sidebar");
  await expect(sidebar.getByLabel("Agent failed", { exact: true })).toBeVisible();
  await expect(sidebar.getByLabel("Build failed", { exact: true })).toBeVisible();
  await expect(sidebar.getByLabel("Agent failed, last known", { exact: true })).toBeVisible();
  // The three waiting rows, the finished one and the setup one.
  await expect(sidebar.getByLabel("New completed activity")).toHaveCount(5);
  // Every reason fits the usual sidebar; one the user made narrow cuts it.
  await sidebar.evaluate((element) => (element.style.width = "200px"));
  const line = lines(page).nth(5);
  const words = "Agent failed: lost connection to the agent";
  await expect(line).toHaveAttribute("title", words);
  await expect(line).toHaveAccessibleName(words);
  const cut = await line
    .locator("span.truncate")
    .evaluate((element) => element.scrollWidth > element.clientWidth);
  expect(cut).toBe(true);
  expect(await sidebar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
    true,
  );
});

const preview = (name: string, project: string) =>
  path.resolve("output/visual-previews", `failure-${name}-${project}.png`);

test("work an update cut off is amber like a wait, not red like a failure", async ({
  page,
}, testInfo) => {
  await page.goto("/environment-attention");
  const colour = (index: number) =>
    lines(page)
      .nth(index)
      .evaluate((element) => getComputedStyle(element).color);
  expect(await colour(10)).toBe(await colour(0));
  expect(await colour(10)).not.toBe(await colour(3));
  await expect(lines(page).nth(10)).toHaveAttribute("data-tone", "interrupted");
  await page
    .getByTestId("attention-sidebar")
    .screenshot({ path: preview("reasons", testInfo.project.name) });
});

test("an interrupted tab says its work may be unfinished, and opens", async ({
  page,
}, testInfo) => {
  await page.goto("/sidebar-drag?unread-failure=interrupted");
  const line = lines(page).first();
  await expect(line).toHaveText("Interrupted by an app update");
  await line.click();
  await expect(page.getByRole("region", { name: "Selected tab" }).getByRole("alert")).toBeVisible();
  await expect(page.getByText(/“Claude 2 · Rework the checkout form” was cut off/)).toBeVisible();
  await expect(page.getByText(/stopped on an error|Agent failed/)).toHaveCount(0);
  await page.waitForTimeout(500); // The message slides in.
  await page.screenshot({ path: preview("interrupted-message", testInfo.project.name) });
});

test("a failed tab that is already open is not said to need opening", async ({
  page,
}, testInfo) => {
  await page.goto("/sidebar-drag?unread-failure=open");
  await page.getByRole("button", { name: /^checkout-page,/ }).press("Enter");
  await expect(
    page.getByText("checkout-page: “Claude 1 · Rework the checkout form” stopped on an error.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByText(/Open that tab/)).toHaveCount(0);
  await page.waitForTimeout(500); // The message slides in.
  await page.screenshot({ path: preview("already-open", testInfo.project.name) });
});

for (const from of ["line", "row", "bell"] as const) {
  test(`the ${from} of a failed environment opens the failed tab at its error`, async ({
    page,
  }, testInfo) => {
    await page.goto("/sidebar-drag?unread-failure=tab");
    const tab = page.getByRole("region", { name: "Selected tab" });
    const line = lines(page).first();
    const row = page.getByRole("button", { name: /^checkout-page,/ });
    const bell = row.getByLabel("Agent failed");
    await expect(tab).toHaveText("Another environment");
    await expect(line).toHaveText("Agent failed");
    if (from === "line") {
      await page.locator("main").screenshot({ path: preview("sidebar", testInfo.project.name) });
      await line.click();
    } else if (from === "bell") await bell.click();
    else await row.press("Enter");
    await expect(tab.getByRole("alert")).toBeInViewport();
    // Told once, by the tab's name, and gone from the row once it was seen.
    await expect(
      page.getByText(/“Claude 2 · Rework the checkout form” stopped on an error/),
    ).toBeVisible();
    await expect(lines(page)).toHaveCount(0);
    await expect(bell).toHaveCount(0);
  });
}

test("a failed build opens from its line, and again after its tab was closed", async ({ page }) => {
  await page.goto("/sidebar-drag?unread-failure=build");
  await expect(lines(page).first()).toHaveText("Build failed");
  await lines(page).first().click();
  await expect(page.getByRole("region", { name: "Selected tab" })).toHaveText("Failed build");
  await expect(lines(page)).toHaveCount(0);
});

test("a failure whose tab was closed says so once, and is cleared", async ({ page }, testInfo) => {
  await page.goto("/sidebar-drag?unread-failure=closed");
  await lines(page).first().click();
  await expect(page.getByRole("region", { name: "Selected tab" })).toHaveText("Sibling tab");
  await expect(
    page.getByText("checkout-page: The tab that failed was closed.", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(1);
  await expect(lines(page)).toHaveCount(0);
  await expect(page.getByTestId("sidebar-writes")).toContainText(
    '"sessionKeys":["env-p-env-1:failed-tab"]',
  );
  await page.waitForTimeout(500); // The message slides in.
  await page.screenshot({ path: preview("closed-tab", testInfo.project.name) });
});

test("Mark as read clears the line and the bell without opening the environment", async ({
  page,
}, testInfo) => {
  await page.goto("/sidebar-drag?unread-failure=tab");
  const row = page.getByRole("button", { name: /^checkout-page,/ });
  await row.click({ button: "right" });
  const item = page.getByRole("menuitem", { name: "Mark as read" });
  await expect(item).toBeVisible();
  await page.screenshot({ path: preview("menu", testInfo.project.name) });
  await item.click();
  await expect(lines(page)).toHaveCount(0);
  await expect(row.getByLabel("Agent failed")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Selected tab" })).toHaveText(
    "Another environment",
  );
  await row.click({ button: "right" });
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  await expect(item).toHaveCount(0);
});

test("the sidebar opens the named question after the layout hydrates", async ({
  page,
}, testInfo) => {
  await page.goto("/sidebar-drag?attention-target");
  const line = page.getByRole("button", { name: /^Question: Choose a deployment window/ });
  await expect(line).toBeVisible();
  await page.screenshot({
    path: path.resolve(
      "output/visual-previews",
      `waiting-sibling-after-${testInfo.project.name}.png`,
    ),
  });
  await line.focus();
  await line.press("Enter");
  await page.getByRole("button", { name: "Finish layout hydration" }).click();
  const question = page.locator('[data-interaction-id="question-target"]');
  await expect(question).toBeFocused();
  await expect(question).toBeInViewport();
  await expect(question).toHaveCSS("outline-style", "solid");
  await expect(page.locator('[data-interaction-id="other-question"]')).not.toBeFocused();
  await page.screenshot({
    path: path.resolve(
      "output/visual-previews",
      `waiting-question-focused-${testInfo.project.name}.png`,
    ),
  });
});

test("the compact project-home button names and opens the waiting request", async ({ page }) => {
  await page.goto("/sidebar-drag?attention-target");
  const home = page.getByRole("button", {
    name: /home needs attention, Question: Choose the project review window/,
  });
  await expect(home).toHaveAttribute("title", /Choose the project review window/);
  // The header's hover card must leave its sibling attention button clickable.
  await page.getByRole("button", { name: "p", exact: true }).hover();
  await expect(page.getByText("Click to open board", { exact: true })).toBeVisible();
  await home.click();
  await page.getByRole("button", { name: "Finish layout hydration" }).click();
  const question = page.locator('[data-interaction-id="question-target"]');
  await expect(question).toBeFocused();
  await expect(question).toHaveText("Choose the project review window");
});

test("a settled request leaves the selected tab open and does not focus a sibling card", async ({
  page,
}) => {
  await page.goto("/sidebar-drag?attention-target&settled");
  await page.getByRole("button", { name: /^Question: Choose a deployment window/ }).click();
  await page.getByRole("button", { name: "Finish layout hydration" }).click();
  await expect(page.getByRole("region", { name: "Agent transcript" })).toBeVisible();
  await expect(page.locator('[data-interaction-id="other-question"]')).not.toBeFocused();
});
