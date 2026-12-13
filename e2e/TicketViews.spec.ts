import { expect, test, type Locator } from "@playwright/test";

async function fullyVisible(action: Locator) {
  await expect(action).toBeInViewport({ ratio: 1 });
  await action.click({ trial: true });
}

for (const view of ["features", "kanban"]) {
  test(`${view} distinguishes waiting, empty and failed reads and can retry`, async ({ page }) => {
    const path = "/ticket-views?view=" + view;
    const empty = page
      .getByText(view === "features" ? "Select or create a feature." : "Drop tasks here")
      .first();
    await page.goto(path + "&state=loading");
    const loading = page.getByRole("status", {
      name: view === "features" ? "Loading features" : "Loading tickets",
    });
    await expect(loading.locator('[data-slot="skeleton"]').first()).toBeVisible();
    await expect(empty).toHaveCount(0);
    await page.goto(path + "&state=empty");
    await expect(empty).toBeVisible();
    await expect(loading).toHaveCount(0);
    await page.goto(path + "&state=error");
    await expect(page.getByRole("alert")).toContainText("Could not load");
    await expect(empty).toHaveCount(0);
    await expect(loading).toHaveCount(0);
    await page.evaluate((url) => history.replaceState(null, "", url), path);
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByText(/^Save a custom/)).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
}

test("long tickets leave Build and refinement reachable on the list and detail", async ({
  page,
  viewport,
}) => {
  await page.goto("/ticket-views?long&updates");
  const row = page.getByRole("article").first();
  const build = page.getByRole("button", { name: /^Build Save a custom/ });
  await expect(row).toContainText("Backlog");
  await expect(page.getByText("1 of 4 done")).toBeVisible();
  await fullyVisible(build);
  await fullyVisible(
    page.getByRole("button", { name: viewport!.width < 768 ? "New" : "New feature", exact: true }),
  );
  await build.click();
  await expect(page.getByRole("dialog", { name: "Configure build" })).toBeVisible();
  await page.keyboard.press("Escape");
  await row.getByRole("button", { name: "Refine" }).click();
  await expect(page.getByPlaceholder(/^Refine the story/)).toBeInViewport();
  await fullyVisible(build);
  await page.reload();
  await expect(row).toContainText("Backlog");
  await page.getByRole("button", { name: "Simulate build start" }).click();
  await expect(row).toContainText("In progress");
  const busy = row.getByRole("button", { name: /^Building Save a custom/ });
  await expect(busy).toBeDisabled();
  await expect(busy).toBeInViewport({ ratio: 1 });
  await fullyVisible(row.getByRole("button", { name: "Refine" }));
});

test("compact pickers show selection, focus and respond to the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await page.goto("/ticket-views?long");
  const picker = page.getByRole("combobox", { name: "Switch feature" });
  await picker.focus();
  await picker.press("Enter");
  const selected = page.getByRole("option", { name: /Personal dashboards/ });
  await expect(selected).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("option", { name: "Export history" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker).toHaveText("Export history");
  await expect(picker).toBeFocused();
  await expect(picker).toHaveCSS("outline-style", "solid");
  await expect(picker).toHaveCSS("outline-width", "1px");
  await expect(page.getByRole("tab", { name: "Stories" })).toBeDisabled();
  await picker.press("Enter");
  await expect(page.getByRole("option", { name: "Export history" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(selected).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveText("Export history");

  await page.goto("/ticket-views?view=kanban");
  const jump = page.getByRole("combobox", { name: "Jump to column" });
  await jump.press("Enter");
  await expect(page.getByRole("option", { name: "Backlog column" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(page.getByRole("option", { name: "Done column" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(jump).toHaveText("Done column");
  await expect(page.getByRole("heading", { name: "Done" })).toBeInViewport();
  await fullyVisible(
    page
      .getByRole("list", { name: "Done tickets" })
      .getByRole("button", { name: "Open", exact: true }),
  );
});

test("board actions remain available without hover", async ({ page }) => {
  await page.goto("/ticket-views?view=kanban");
  const list = page.getByRole("list", { name: "Backlog tickets" });
  await fullyVisible(list.getByRole("button", { name: "Open", exact: true }));
  const menu = list.getByRole("button", { name: /^Task actions/ });
  await fullyVisible(menu);
  const build = list.getByRole("button", { name: /^Build Save a custom/ });
  await fullyVisible(build);
  await build.press("Enter");
  await expect(page.getByRole("dialog", { name: "Configure build" })).toBeVisible();
});

test("a status change keeps the board's actions together and the picker follows scrolling", async ({
  page,
  viewport,
}) => {
  await page.goto("/ticket-views?view=kanban&updates");
  await expect(page.getByRole("heading", { name: /^Save a custom/ })).toBeVisible();
  await page.getByRole("button", { name: "Simulate build start" }).click();
  const list = page.getByRole("list", { name: "In progress tickets" });
  const busy = list.getByRole("button", { name: /^Building Save/ });
  await expect(busy).toBeDisabled();
  if (viewport!.width < 640) {
    await list.scrollIntoViewIfNeeded();
    await expect(page.getByRole("combobox", { name: "Jump to column" })).toHaveText(
      "In progress column",
    );
  }
  await expect(busy).toBeInViewport({ ratio: 1 });
  const open = list.getByRole("button", { name: "Open", exact: true }).first();
  await fullyVisible(open);
  expect((await open.boundingBox())!.y).toBe((await busy.boundingBox())!.y);
});

test("a compact picker and its menu use the active border colour", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/ticket-views?long");
  await page.evaluate(() =>
    document.documentElement.style.setProperty("--color-border", "rgb(121, 87, 158)"),
  );
  const picker = page.getByRole("combobox", { name: "Switch feature" });
  await expect(picker).toHaveCSS("border-top-color", "rgb(121, 87, 158)");
  await fullyVisible(page.getByRole("button", { name: "New", exact: true }));
  await picker.click();
  const menu = page.getByRole("listbox");
  await expect(menu).toHaveCSS("border-top-color", "rgb(121, 87, 158)");
  await expect(menu).toBeInViewport({ ratio: 1 });
});

test("plans without ticket links keep the plan action while refining a draft", async ({ page }) => {
  await page.goto("/ticket-views?drafts");
  const row = page.getByRole("article").first();
  await expect(row).toContainText("Draft");
  await expect(row.getByRole("button", { name: /^Build/ })).toHaveCount(0);
  const build = page.getByRole("button", { name: "Build", exact: true });
  await fullyVisible(build);
  await row.getByRole("button", { name: "Refine" }).click();
  await expect(page.getByPlaceholder(/^Refine the story/)).toBeInViewport();
  await fullyVisible(build);
});
