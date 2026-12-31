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
    await expect(page.getByText(/^Save a custom/).first()).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
}

test("long titles leave each story's Build and refinement reachable on the list and detail", async ({
  page,
  viewport,
}) => {
  await page.goto("/ticket-views?long&updates");
  const row = page.getByRole("list", { name: "Stories" }).getByRole("article").first();
  // Each story is its own ticket, with its own state and its own Build.
  await expect(row).toContainText("Backlog");
  await expect(row).toContainText("Save a custom dashboard layout");
  await expect(page.getByRole("region", { name: "Build ticket" })).toHaveCount(0);
  const build = row.getByRole("button", { name: /^Build Save a custom/ });
  await fullyVisible(build);
  await fullyVisible(
    page.getByRole("button", { name: viewport!.width < 768 ? "New" : "New feature", exact: true }),
  );
  await row.getByRole("button", { name: "Refine" }).click();
  await expect(page.getByPlaceholder(/^Refine the story/)).toBeInViewport();
  await page.reload();
  await expect(row).toContainText("Backlog");
  await page.getByRole("button", { name: "Simulate build start" }).click();
  await expect(row).toContainText("In progress");
  await expect(row.getByRole("button", { name: /^Building Save a custom/ })).toBeDisabled();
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

test("the card and open ticket show the same number after reload", async ({ page }) => {
  await page.goto("/ticket-views?view=kanban");
  const list = page.getByRole("list", { name: "Backlog tickets" });
  await expect(list.getByText("ork-1245")).toBeVisible();
  await page.reload();
  await list.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("ork-1245")).toBeVisible();
});

test("a ticket the command node has not numbered shows its temporary reference", async ({
  page,
}) => {
  await page.goto("/ticket-views?view=kanban");
  const list = page.getByRole("list", { name: "In progress tickets" });
  await expect(list.getByText("temp-kxqmbz", { exact: true })).toBeVisible();
  await list.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("temp-kxqmbz", { exact: true })).toBeVisible();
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

test("unconverted stories are drafts with a conversion and no build", async ({ page }) => {
  await page.goto("/ticket-views?drafts");
  const row = page.getByRole("list", { name: "Stories" }).getByRole("article").first();
  await expect(row).toContainText("Draft");
  await expect(page.getByRole("region", { name: "Build ticket" })).toHaveCount(0);
  await expect(row.getByRole("button", { name: /^Build/ })).toHaveCount(0);
  await fullyVisible(page.getByRole("button", { name: "Convert to tickets" }));
  await row.getByRole("button", { name: /^Save a custom/ }).click();
  await expect(page.getByPlaceholder(/^Refine the story/)).toBeInViewport();
});

test("a failed board read under loaded plans keeps the stories and retries the board", async ({
  page,
}) => {
  await page.goto("/ticket-views?board-error");
  const row = page.getByRole("list", { name: "Stories" }).getByRole("article").first();
  // The plans arrived: their stories stay listed while the board is missing.
  await expect(row).toContainText(/^Save a custom/);
  await expect(page.getByRole("alert")).toContainText("Could not refresh Kanban");
  await expect(row).toContainText("Ticket unavailable");
  await page.evaluate(() => history.replaceState(null, "", "/ticket-views"));
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(row).toContainText("Backlog");
});

test("dragging a wrapped card with actions keeps its place and opens nothing", async ({
  page,
  viewport,
}) => {
  test.skip(viewport!.width < 640, "Columns sit side by side only in a wide pane");
  await page.goto("/ticket-views?view=kanban");
  const backlog = page.getByRole("list", { name: "Backlog tickets" });
  const review = page.getByRole("list", { name: "Review tickets" });
  const title = backlog.getByRole("heading", { name: /^Save a custom/ });
  await expect(title).toBeVisible();
  const before = (await backlog.boundingBox())!;
  const from = (await title.boundingBox())!;
  const to = (await review.boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2, { steps: 4 });
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
  // The inert placeholder keeps the wrapped card's height while it is dragged.
  expect((await backlog.boundingBox())!.height).toBeCloseTo(before.height, 0);
  await page.mouse.up();
  await expect(review.getByRole("heading", { name: /^Save a custom/ })).toBeVisible();
  await expect(backlog.getByRole("heading", { name: /^Save a custom/ })).toHaveCount(0);
  // Neither the card's Open nor its Build fired on the drop.
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("priority defaults to Medium and offers the same guidance on the card and in the picker", async ({
  page,
}) => {
  await page.goto("/ticket-views?view=kanban");
  const list = page.getByRole("list", { name: "Backlog tickets" });
  const badge = list.getByTestId("ticket-priority");
  await expect(badge).toContainText("Medium");
  await badge.hover();
  await expect(page.getByRole("tooltip")).toContainText("Routine fix or planned improvement.");
  await page.getByRole("button", { name: "Add task to Backlog" }).click();
  const picker = page.getByRole("combobox", { name: "Ticket priority" });
  await expect(picker).toContainText("Medium");
  await picker.press("Enter");
  const options = page.getByRole("option");
  await expect(options).toHaveCount(6);
  await expect(options).toContainText([
    "Critical",
    "Very high",
    "High",
    "Medium",
    "Low",
    "Very low",
  ]);
  await expect(options.nth(3)).toContainText("Routine fix or planned improvement.");
  await expect(options.nth(3)).toBeFocused();
  await page.keyboard.press("End");
  await expect(options.last()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker).toContainText("Very low");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await list.getByRole("button", { name: "Open", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(picker).toContainText("Medium");
  await picker.click();
  await page.getByRole("option", { name: /Critical/ }).click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog.getByTestId("ticket-priority")).toContainText("Critical");
  await page.keyboard.press("Escape");
  await expect(badge).toContainText("Critical");
});
