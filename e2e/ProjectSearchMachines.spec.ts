import { expect, test, type Page } from "@playwright/test";

async function openSearch(page: Page) {
  await page.goto("/project-search-machines");
  await page.getByTestId("project-search-trigger").click();
  const input = page.getByRole("combobox", { name: "Search projects and environments" });
  await expect(input).toBeFocused();
  return input;
}

test("a project only on another machine is a labelled result in the one merged list", async ({
  page,
}) => {
  const input = await openSearch(page);
  await input.fill("tel");
  const row = page.getByRole("option", { name: "telegram-scraper, project on mbp3" });
  await expect(row).toBeVisible();
  await expect(row.getByText("mbp3")).toBeVisible();
  await expect(page.getByText("Other machines")).toHaveCount(0);
  await expect(page.getByText("No projects or environments match that search.")).toHaveCount(0);
  await input.press("Enter");
  await expect(page.getByTestId("selected")).toHaveText("mbp3:tg");
});

test("one row per machine, offline rows greyed, and every row fits the dialog", async ({
  page,
}) => {
  const input = await openSearch(page);
  await input.fill("orkestrator");
  const projects = page.getByRole("option", { name: /^orkestrator-v2, project on / });
  await expect(projects).toHaveCount(3);
  await expect(projects.nth(0)).toHaveAccessibleName("orkestrator-v2, project on studio");
  await expect(projects.nth(1)).toHaveAccessibleName("orkestrator-v2, project on mbp3");
  await expect(projects.nth(2)).toHaveAccessibleName("orkestrator-v2, project on mini, offline");
  await expect(projects.nth(2)).toHaveCSS("opacity", "0.6");
  await expect(page.getByTestId("federated-search-incomplete")).toBeVisible();

  // Rows never overflow the results list, on a phone or a desktop.
  const list = page.getByRole("listbox", { name: "Search results" });
  const listBox = (await list.boundingBox())!;
  for (const option of await page.getByRole("option").all()) {
    const box = (await option.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(listBox.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(listBox.x + listBox.width + 1);
    for (const label of await option.getByTestId("project-search-machine").all()) {
      const labelBox = (await label.boundingBox())!;
      expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(box.x + box.width + 1);
    }
  }

  // Alt+Down cycles to environments: the remote environment stays, projects go.
  await input.press("Alt+ArrowDown");
  await input.press("Alt+ArrowDown");
  await expect(projects).toHaveCount(0);
  await expect(
    page.getByRole("option", { name: "run-desktop-app, environment of orkestrator-v2 on mbp3" }),
  ).toBeVisible();
});

test("the machine filter narrows the merged list to one machine", async ({ page }) => {
  const input = await openSearch(page);
  await input.fill("orkestrator");
  const filter = page.getByTestId("project-search-filter");
  await input.press("Tab");
  await expect(filter).toBeFocused();
  await filter.press("Enter");
  const remote = page.getByRole("menuitemradio", { name: /mbp3/ });
  await expect(remote).toBeVisible();
  await expect(page.getByRole("menuitemradio", { name: "All", exact: true })).toBeFocused();
  // Radix moves menu focus in a timeout after the keydown, so a key pressed
  // before that timeout runs starts from the same item and is lost (flaky case
  // 10118). Each press waits for the focus it causes before the next one.
  const items = page.getByRole("menuitemradio");
  const target = (await items.allTextContents()).findIndex((name) => name.includes("mbp3"));
  expect(target).toBeGreaterThan(0);
  for (let index = 1; index <= target; index++) {
    await page.keyboard.press("ArrowDown");
    await expect(items.nth(index)).toBeFocused();
  }
  await expect(remote).toBeFocused();
  await remote.press("Enter");
  await expect(page.getByLabel("Filter results: All, mbp3")).toBeVisible();
  await expect(page.getByRole("option", { name: /^orkestrator-v2, project on / })).toHaveCount(1);
  await expect(page.getByTestId("federated-search-incomplete")).toHaveCount(0);
});

test("choosing another machine's environment opens it on that machine", async ({ page }) => {
  const input = await openSearch(page);
  await input.fill("run-desktop");
  await page
    .getByRole("option", { name: "run-desktop-app, environment of orkestrator-v2 on mbp3" })
    .click();
  await expect(page.getByTestId("opened")).toHaveText("bk_mbp3");
});

test("a machine with no projects keeps the search-specific empty message", async ({ page }) => {
  const input = await openSearch(page);
  await input.fill("telegram");
  await expect(
    page.getByRole("option", { name: "telegram-scraper, project on mbp3" }),
  ).toBeVisible();
  await page.getByTestId("project-search-filter").click();
  await page.getByRole("menuitemradio", { name: "empty", exact: true }).click();
  await expect(page.getByText("No projects or environments match that search.")).toBeVisible();
  await expect(page.getByRole("dialog").getByText("No projects yet", { exact: true })).toHaveCount(
    0,
  );
  await input.fill("");
  await expect(page.getByText("No projects on empty")).toBeVisible();
  await expect(page.getByTestId("federated-search-incomplete")).toHaveCount(0);
});

test("empty-query recents show the incomplete note until scoped to a complete machine", async ({
  page,
}) => {
  await openSearch(page);
  await expect(page.getByTestId("federated-search-incomplete")).toBeVisible();
  await page.getByTestId("project-search-filter").click();
  await page.getByRole("menuitemradio", { name: /mbp3/ }).click();
  await expect(page.getByTestId("federated-search-incomplete")).toHaveCount(0);
});

for (const mode of ["activity", "repository"] as const) {
  test(`project selection opens its workspace and reveals its heading from ${mode} view`, async ({
    page,
  }) => {
    await page.goto("/project-search-machines");
    await page.getByRole("combobox", { name: "Sidebar view", exact: true }).selectOption(mode);
    await page.getByTestId("project-search-trigger").click();
    const input = page.getByRole("combobox", { name: "Search projects and environments" });
    await input.fill(mode === "activity" ? "telegram" : "orkestrator");
    await page
      .getByRole("option", {
        name:
          mode === "activity"
            ? "telegram-scraper, project on mbp3"
            : "orkestrator-v2, project on mini, offline",
        exact: true,
      })
      .click();
    const sidebar = page.getByRole("complementary", { name: "Machine projects" });
    const revealed = sidebar.locator('[data-revealed="true"]');
    // The repository list, where the heading is, replaces the activity list.
    await expect(page.getByRole("combobox", { name: "Sidebar view", exact: true })).toHaveValue(
      "repository",
    );
    await expect(revealed).toBeVisible();
    // The heading of the repository (mini's copy is offline, so mbp3's opens it).
    const headingName =
      mode === "activity"
        ? "Open acme/telegram-scraper on mbp3"
        : "Open acme/orkestrator-v2 on mbp3";
    const headingButton = sidebar.getByRole("button", { name: headingName, exact: true });
    await expect(revealed.getByRole("button", { name: headingName, exact: true })).toBeVisible();
    await expect(page.getByTestId("opened")).toHaveText(
      mode === "activity" ? "bk_mbp3" : "bk_mini",
    );
    await expect(page.getByTestId("opened-selection")).toHaveText(
      JSON.stringify({
        nodeId: mode === "activity" ? "bk_mbp3" : "bk_mini",
        projectId: mode === "activity" ? "tg" : "ork-m",
        environmentId: null,
      }),
    );
    if (mode === "activity") await expect(headingButton).toHaveAttribute("aria-current", "page");
    // Opening another machine's environment ends the reveal, even with no local selection.
    await page.getByTestId("project-search-trigger").click();
    await input.fill("run-desktop");
    await page
      .getByRole("option", { name: "run-desktop-app, environment of orkestrator-v2 on mbp3" })
      .click();
    await expect(sidebar.locator('[data-revealed="true"]')).toHaveCount(0);
    // The list the user chose comes back with it.
    await expect(page.getByRole("combobox", { name: "Sidebar view", exact: true })).toHaveValue(
      mode,
    );
    if (mode === "activity") await expect(headingButton).toHaveCount(0);
    else await expect(headingButton).not.toHaveAttribute("aria-current");
  });
}

test("a connected project opens and stays selected in repository view", async ({ page }) => {
  await page.goto("/project-search-machines");
  await page
    .getByRole("combobox", { name: "Sidebar view", exact: true })
    .selectOption("repository");
  await page.getByTestId("project-search-trigger").click();
  await page.getByRole("combobox", { name: "Search projects and environments" }).fill("telegram");
  await page.getByRole("option", { name: "telegram-scraper, project on mbp3" }).click();
  await expect(page.getByRole("combobox", { name: "Sidebar view", exact: true })).toHaveValue(
    "repository",
  );
  await expect(
    page.getByRole("button", { name: "Open acme/telegram-scraper on mbp3", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("opened-selection")).toHaveText(
    JSON.stringify({
      nodeId: "bk_mbp3",
      projectId: "tg",
      environmentId: null,
    }),
  );
});

test("environment selection preserves activity view and highlights the opened environment", async ({
  page,
}) => {
  await page.goto("/project-search-machines");
  await page.getByRole("combobox", { name: "Sidebar view", exact: true }).selectOption("activity");
  await page.getByTestId("project-search-trigger").click();
  await page
    .getByRole("combobox", { name: "Search projects and environments" })
    .fill("run-desktop");
  await page
    .getByRole("option", { name: "run-desktop-app, environment of orkestrator-v2 on mbp3" })
    .click();
  await expect(page.getByRole("combobox", { name: "Sidebar view", exact: true })).toHaveValue(
    "activity",
  );
  const sidebar = page.getByRole("complementary", { name: "Machine projects" });
  await expect(sidebar.getByRole("button", { name: /^run-desktop-app, on mbp3/ })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(page.getByTestId("opened-selection")).toHaveText(
    JSON.stringify({
      nodeId: "bk_mbp3",
      projectId: "ork-3",
      environmentId: "run",
    }),
  );
  await expect(sidebar.locator('[data-revealed="true"]')).toHaveCount(0);
});

test("dismissal holds the palette layout and blocks activation until it detaches", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const input = await openSearch(page);
  // Run a command once so the closed-state reset would fall back to it.
  await input.fill("keyboard shortcuts");
  await page.getByRole("option", { name: /Show keyboard shortcuts/ }).click();
  const shortcutsOpened = page.getByTestId("shortcuts-opened");
  await expect(shortcutsOpened).toHaveText("1");
  const dialog = page.getByTestId("project-search-dialog");
  await expect(dialog).toHaveCount(0);

  const trigger = page.getByTestId("project-search-trigger");
  await trigger.click();
  await input.fill("orkestrator");
  const rows = dialog.locator('[role="option"]');
  await expect(rows.first()).toBeVisible();
  await expect(page.getByTestId("federated-search-incomplete")).toBeVisible();
  const openRows = await rows.allTextContents();
  const openHeight = await dialog.evaluate((element) => (element as HTMLElement).offsetHeight);

  // The shared dialog declares exit utility classes without shipped keyframes.
  // Supply paused ones here to exercise Radix Presence's retained DOM deterministically.
  const pause = await page.addStyleTag({
    content: `
      @keyframes project-search-test-exit { to { opacity: 0; scale: 0.95; } }
      [data-testid="project-search-dialog"][data-state="closed"] {
        animation: project-search-test-exit 200ms linear paused;
      }
    `,
  });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveAttribute("data-state", "closed");
  await expect(dialog).toHaveAttribute("inert", "");
  await page.keyboard.press("Enter");
  // Exercise stale event delivery to the still-mounted input and row as well.
  await dialog.locator("input").dispatchEvent("keydown", { key: "Enter", bubbles: true });
  await rows.first().dispatchEvent("click");
  for (const time of [25, 110, 175]) {
    const height = await dialog.evaluate((element, time) => {
      const [exit] = element.getAnimations();
      if (!exit) throw new Error("Expected the dialog's exit animation");
      exit.currentTime = time;
      return (element as HTMLElement).offsetHeight;
    }, time);
    expect(height).toBe(openHeight);
    expect(await rows.allTextContents()).toEqual(openRows);
    await expect(page.getByTestId("federated-search-incomplete")).toHaveCount(1);
  }
  await expect(shortcutsOpened).toHaveText("1");
  await expect(page.getByTestId("selected")).toBeEmpty();
  await expect(page.getByTestId("opened")).toBeEmpty();

  await dialog.evaluate((element) => element.getAnimations()[0]!.finish());
  await expect(dialog).toHaveCount(0);
  await pause.evaluate((element) => element.parentNode?.removeChild(element));
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(input).toHaveValue("");
  await expect(page.getByRole("option", { name: /Show keyboard shortcuts/ })).toBeVisible();
});
