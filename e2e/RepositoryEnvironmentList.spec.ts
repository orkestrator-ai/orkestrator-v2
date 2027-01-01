import { environmentKey, environmentRef, type BackendId } from "@orkestrator/protocol/federation";
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { SIDEBAR_MIN_WIDTH_PX } from "../apps/web/src/lib/sidebar-width";

// The multi-machine sidebar's list (design EL01) over seven machines
// (apps/web/src/test/RepositoryEnvironmentListFixture.tsx).

const ORK = "github.com/acme/orkestrator-v2";
const TELEGRAM = "github.com/acme/telegram-scraper";

const folder = (page: Page, name: string) => page.locator(`[data-project-folder="${name}"]`);
const heading = (page: Page, label: string) =>
  page.getByRole("button", { name: new RegExp(`^Open ${label} on `) });
const grip = (page: Page, name: string) =>
  page.getByRole("button", { name: `Reorder ${name}`, exact: true });
const row = (page: Page, name: string) =>
  page.getByTestId("federated-environment-row").filter({ has: grip(page, name) });
const tile = (page: Page, machine: string) =>
  page.getByTestId("machine-tile").and(page.locator(`[data-machine="bk_${machine}"]`));
const key = (machine: string, id: string) =>
  environmentKey(environmentRef(`bk_${machine}` as BackendId, id));

/** A repository's rows as `name@machine`, in list order. */
async function rowsOf(page: Page, repository: string): Promise<string[]> {
  return folder(page, repository)
    .getByTestId("federated-environment-row")
    .evaluateAll((rows) =>
      rows.map((element) => {
        const name =
          element
            .querySelector('button[aria-label^="Reorder "]')
            ?.getAttribute("aria-label")
            ?.slice("Reorder ".length) ?? "?";
        return `${name}@${element.getAttribute("data-machine")?.slice("bk_".length)}`;
      }),
    );
}

async function updates(page: Page): Promise<Array<Record<string, unknown>>> {
  return JSON.parse((await page.getByTestId("updates").textContent()) || "[]");
}

/** Presses on `handle`, moves past the 8 px activation distance, then over `target`. */
async function holdDrag(page: Page, handle: Locator, target: Locator) {
  await handle.scrollIntoViewIfNeeded();
  const from = (await handle.boundingBox())!;
  const x = from.x + from.width / 2;
  const y = from.y + from.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 12, y, { steps: 3 });
  const to = (await target.boundingBox())!;
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
}

async function drag(page: Page, handle: Locator, target: Locator) {
  await holdDrag(page, handle, target);
  await page.mouse.up();
  // The drag sensor suppresses the click that ends a drag. Let it clean up.
  await page.waitForTimeout(60);
}

test("the remote coordinator ring follows the machine the heading opens", async ({ page }) => {
  await page.goto("/repository-environment-list?coordinators");
  const project = heading(page, "acme/orkestrator-v2");
  const icon = project.getByTestId("coordinator-activity-icon");
  await expect(project).toHaveAccessibleName(/on mini, Coordinator working$/);
  await expect(icon).toHaveAttribute("data-state", "working");
  await expect
    .poll(() =>
      icon.evaluate((element) =>
        element
          .getAnimations({ subtree: true })
          .some((animation) => animation.playState === "running"),
      ),
    )
    .toBe(true);
  await expect(heading(page, "acme/website")).toHaveAccessibleName(/Coordinator waiting for you$/);
  await tile(page, "mbp3").click();
  await expect(icon).toHaveAttribute("data-state", "idle");
  await tile(page, "mbp3").click();
  await expect(icon).toHaveAttribute("data-state", "working");
  await page.reload();
  await expect(icon).toHaveAttribute("data-state", "working");
});

test("each repository is one heading over its environments, flat across machines", async ({
  page,
}) => {
  await page.goto("/repository-environment-list");
  await expect(page.getByTestId("federated-repository-list")).toHaveAttribute(
    "data-ordering",
    "machine",
  );
  await expect(page.locator("[data-project-folder]")).toHaveCount(5);
  await expect(heading(page, "acme/orkestrator-v2")).toContainText("4 machines · 2/5 environments");
  // By machine: each machine's environments together, in machine order.
  await expect
    .poll(() => rowsOf(page, ORK))
    .toEqual([
      "sidebar-redesign@mini",
      "fix-merge-queue@mini",
      "release-notes@beelink",
      "desktop-smoke@mbp3",
      "perf-trace@mbp3",
    ]);
  // No per-machine project headings under a repository.
  await expect(page.getByTestId("federated-project")).toHaveCount(0);
  await expect(
    folder(page, ORK).getByRole("button", { name: /^Open orkestrator-v2 on / }),
  ).toHaveCount(0);
  // A repository with no environments is a heading alone.
  await expect(heading(page, "acme/infra")).toContainText("1 machine");
  await expect(heading(page, "acme/infra")).not.toContainText("environment");
  await expect(
    folder(page, "github.com/acme/infra").getByTestId("federated-environment-row"),
  ).toHaveCount(0);
  // A project with no repository is a heading of its own, named by the project.
  await expect(heading(page, "scratch")).toHaveAccessibleName("Open scratch on rkmbp");
  // Each row's status marker is its machine's colour; the row names its machine.
  await expect(
    row(page, "desktop-smoke").getByRole("button", { name: /^desktop-smoke, on mbp3/ }),
  ).toBeVisible();
});

test("each heading counts the rows whose ring turns, at every sidebar width", async ({
  page,
}, testInfo) => {
  await page.goto("/repository-environment-list");
  const folders = page.locator("[data-project-folder]");
  await expect(folders).toHaveCount(5);
  for (const element of await folders.all()) {
    const rows = element.getByTestId("federated-environment-row");
    const total = await rows.count();
    const count = element.getByText(/^\d+ machines?(?: · |$)/).first();
    if (total === 0) {
      await expect(count).toHaveText(/^\d+ machines?$/);
      continue;
    }
    const active = await element
      .locator('[data-testid="environment-status-marker"][data-state="working"]')
      .count();
    await expect(count).toHaveText(
      new RegExp(`^\\d+ machines? · ${active}/${total} environments?$`),
    );
  }

  const layouts = [
    { name: "wide", width: 340, url: "/repository-environment-list" },
    { name: "narrow", width: SIDEBAR_MIN_WIDTH_PX, url: "/repository-environment-list" },
    { name: "phone", width: 390, url: "/repository-environment-list?phone-overlay" },
  ];
  for (const layout of layouts) {
    if (layout.name === "phone") await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(layout.url);
    const sidebar = page.getByTestId("fixture-sidebar");
    await sidebar.evaluate((element, px) => {
      element.style.width = `${px}px`;
    }, layout.width);
    const ork = heading(page, "acme/orkestrator-v2");
    await expect(ork).toHaveAccessibleDescription(/4 machines, 2 of 5 environments active/);
    const line = ork.getByText("4 machines · 2/5 environments");
    await expect(line).toBeVisible();
    // One line. A narrow heading may cut the word at its end, never the numbers.
    const { height, numbersEnd, end } = await line.evaluate((element) => {
      const numbers = document.createRange();
      const text = element.firstChild!;
      numbers.setStart(text, 0);
      numbers.setEnd(text, text.textContent!.indexOf(" environments"));
      const box = element.getBoundingClientRect();
      return {
        height: box.height,
        numbersEnd: numbers.getBoundingClientRect().right,
        end: box.right,
      };
    });
    expect(height).toBeLessThanOrEqual(16);
    expect(numbersEnd).toBeLessThan(end);
    await sidebar.screenshot({
      path: path.resolve(
        "output/visual-previews",
        `active-environments-${layout.name}-${testInfo.project.name}.png`,
      ),
    });
  }
});

test("the heading's + opens New Environment on the machine the heading opens", async ({ page }) => {
  await page.goto("/repository-environment-list");
  const add = page.getByRole("button", {
    name: "New environment in acme/orkestrator-v2",
    exact: true,
  });
  await expect(add).toHaveAttribute("title", "New environment on mini");
  await add.click();
  // The window's own dialog, aimed at mini: no machine's workspace opens for it.
  await expect(page.getByTestId("dialog-request")).toHaveText(
    '{"kind":"create-environment","nodeId":"bk_mini","projectId":"ork"}',
  );
  await expect(page.getByTestId("opened")).toHaveText("");
  // Neither the + nor the heading changes the list.
  await heading(page, "acme/telegram-scraper").click();
  await expect(page.getByTestId("opened")).toHaveText("bk_beelink2");
  await expect(page.getByTestId("intent")).toHaveText(
    '{"projectId":"tg","landingTab":"coordinator"}',
  );
  await expect(page.getByTestId("updates")).toHaveText("[]");
  await expect(page.getByTestId("reorders")).toHaveText("[]");
});

test("a leaf-only repository lands on Coordinator from search and its heading", async ({
  page,
}) => {
  await page.goto("/repository-environment-list");
  await heading(page, "acme/telegram-scraper").click();
  const intent = page.getByTestId("intent");
  await expect(intent).toHaveText('{"projectId":"tg","landingTab":"coordinator"}');
  await page.reload();
  await page.getByTestId("project-search-trigger").click();
  await page.getByRole("combobox", { name: "Search projects and environments" }).fill("telegram");
  await page.getByRole("option", { name: "telegram-scraper, project on beelink2" }).click();
  await expect(intent).toHaveText('{"projectId":"tg","landingTab":"coordinator"}');
});

test("dragging a heading reorders the repositories on the command node", async ({ page }) => {
  await page.goto("/repository-environment-list");
  await expect(page.locator("[data-project-folder]").first()).toHaveAttribute(
    "data-project-folder",
    ORK,
  );
  await drag(page, heading(page, "acme/telegram-scraper"), heading(page, "acme/orkestrator-v2"));
  await expect(page.locator("[data-project-folder]").first()).toHaveAttribute(
    "data-project-folder",
    TELEGRAM,
  );
  const [update] = await updates(page);
  expect(Object.keys(update!)).toEqual(["repositoryOrder"]);
  // Its members on every machine move together, ahead of the rest.
  expect((update!.repositoryOrder as string[]).slice(0, 2).map((id) => JSON.parse(id)[0])).toEqual([
    "bk_beelink2",
    "bk_omarchy-hp",
  ]);
  await expect(page.getByTestId("opened")).toBeEmpty();
  await expect(page.getByTestId("reorders")).toHaveText("[]");
});

test("by machine, a row moves only within its machine's run", async ({ page }) => {
  await page.goto("/repository-environment-list");
  await expect(row(page, "fix-merge-queue")).toBeVisible();
  await drag(page, grip(page, "sidebar-redesign"), row(page, "fix-merge-queue"));
  await expect(page.getByTestId("reorders")).toHaveText(
    JSON.stringify([
      {
        nodeId: "bk_mini",
        projectId: "ork",
        activeId: "sidebar-redesign",
        overId: "fix-merge-queue",
        side: "after",
      },
    ]),
  );
  await expect
    .poll(() => rowsOf(page, ORK))
    .toEqual([
      "fix-merge-queue@mini",
      "sidebar-redesign@mini",
      "release-notes@beelink",
      "desktop-smoke@mbp3",
      "perf-trace@mbp3",
    ]);

  // Onto another machine's row: refused, nothing written anywhere.
  await drag(page, grip(page, "desktop-smoke"), row(page, "fix-merge-queue"));
  await expect
    .poll(() => rowsOf(page, ORK))
    .toEqual([
      "fix-merge-queue@mini",
      "sidebar-redesign@mini",
      "release-notes@beelink",
      "desktop-smoke@mbp3",
      "perf-trace@mbp3",
    ]);
  expect(JSON.parse((await page.getByTestId("reorders").textContent())!)).toHaveLength(1);
  await expect(page.getByTestId("updates")).toHaveText("[]");
});

test("a row never leaves its repository", async ({ page }) => {
  await page.goto("/repository-environment-list?ordering=manual");
  await drag(page, grip(page, "blog-migration"), row(page, "sidebar-redesign"));
  await expect(page.getByTestId("updates")).toHaveText("[]");
  await expect(page.getByTestId("reorders")).toHaveText("[]");
  await expect
    .poll(() => rowsOf(page, "github.com/acme/website"))
    .toEqual(["blog-migration@mini", "pricing-page@omarchy-gram"]);
});

test("manually, a row moves across machines and the order is kept on the command node", async ({
  page,
}) => {
  await page.goto("/repository-environment-list?ordering=manual");
  await expect(page.getByTestId("federated-repository-list")).toHaveAttribute(
    "data-ordering",
    "manual",
  );
  await drag(page, grip(page, "desktop-smoke"), row(page, "sidebar-redesign"));
  await expect
    .poll(() => rowsOf(page, ORK))
    .toEqual([
      "desktop-smoke@mbp3",
      "sidebar-redesign@mini",
      "fix-merge-queue@mini",
      "release-notes@beelink",
      "perf-trace@mbp3",
    ]);
  const written = await updates(page);
  expect(written).toHaveLength(1);
  expect(written[0]).toEqual({
    repositoryKey: ORK,
    order: [
      key("mbp3", "desktop-smoke"),
      key("mini", "sidebar-redesign"),
      key("mini", "fix-merge-queue"),
      key("beelink", "release-notes"),
      key("mbp3", "perf-trace"),
    ],
  });
  // Nothing is written to the machines themselves.
  await expect(page.getByTestId("reorders")).toHaveText("[]");
});

test("a tile shows only its machine; the others fade until it is clicked again", async ({
  page,
}) => {
  await page.goto("/repository-environment-list");
  const mbp3 = tile(page, "mbp3");
  await expect(page.getByTestId("machine-tile")).toHaveCount(7);
  await expect(mbp3.getByTestId("machine-tile-cpu")).toHaveText("15%");
  await expect(mbp3).toHaveAccessibleName("mbp3, CPU 15%, shown");
  await expect(mbp3).toHaveAttribute("data-state", "all");

  await mbp3.click();
  await expect(page.getByTestId("filter")).toHaveText('["bk_mbp3"]');
  await expect(mbp3).toHaveAttribute("data-state", "selected");
  await expect(mbp3).toHaveAttribute("aria-pressed", "true");
  await expect(tile(page, "mini")).toHaveAttribute("data-state", "faded");
  await expect(tile(page, "mini")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("machine-tiles")).toHaveAttribute("data-filtered", "true");
  await expect(page.locator("[data-project-folder]")).toHaveCount(1);
  await expect.poll(() => rowsOf(page, ORK)).toEqual(["desktop-smoke@mbp3", "perf-trace@mbp3"]);
  await expect(heading(page, "acme/orkestrator-v2")).toContainText("1 machine · 1/2 environments");

  // Another tile adds its machine; removing the last one shows them all.
  await tile(page, "beelink").click();
  await expect(page.getByTestId("filter")).toHaveText('["bk_beelink","bk_mbp3"]');
  await tile(page, "beelink").click();
  await mbp3.click();
  await expect(page.getByTestId("filter")).toHaveText("[]");
  await expect(mbp3).toHaveAttribute("data-state", "all");
  await expect(page.locator("[data-project-folder]")).toHaveCount(5);
  await expect(page.getByTestId("updates")).toHaveText("[]");
});

test("dragging a tile reorders the machines without filtering", async ({ page }) => {
  await page.goto("/repository-environment-list");
  await drag(page, tile(page, "mbp3"), tile(page, "mini"));
  await expect(page.getByTestId("machine-tile").first()).toHaveAttribute("data-machine", "bk_mbp3");
  const written = await updates(page);
  expect(written).toHaveLength(1);
  expect((written[0]!.machineOrder as string[]).filter((id) => id !== "bk_self")).toEqual([
    "bk_mbp3",
    "bk_mini",
    "bk_beelink",
    "bk_beelink2",
    "bk_omarchy-hp",
    "bk_rkmbp",
    "bk_omarchy-gram",
  ]);
  await expect(page.getByTestId("filter")).toHaveText("[]");
  // By machine, the list follows the machine order.
  await expect
    .poll(() => rowsOf(page, ORK))
    .toEqual([
      "desktop-smoke@mbp3",
      "perf-trace@mbp3",
      "sidebar-redesign@mini",
      "fix-merge-queue@mini",
      "release-notes@beelink",
    ]);
});

test("a heading's menu lists the other machines in tile order", async ({ page }) => {
  await page.goto("/repository-environment-list");
  const newEnvironmentOn = async () => {
    await heading(page, "acme/orkestrator-v2").click({ button: "right" });
    const items = await page
      .getByRole("menuitem", { name: /^New environment on / })
      .allTextContents();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    return items.map((item) => item.slice("New environment on ".length));
  };
  // The repository is on mini (which the heading opens), beelink, rkmbp and mbp3.
  expect(await newEnvironmentOn()).toEqual(["beelink", "rkmbp", "mbp3"]);
  // A heading drag stores the repository order, which from then on names every
  // project in the machine order of that moment.
  await drag(page, heading(page, "acme/telegram-scraper"), heading(page, "acme/orkestrator-v2"));
  await expect(page.locator("[data-project-folder]").first()).toHaveAttribute(
    "data-project-folder",
    TELEGRAM,
  );
  await drag(page, tile(page, "mbp3"), tile(page, "beelink"));
  await expect(page.getByTestId("machine-tile").nth(1)).toHaveAttribute("data-machine", "bk_mbp3");
  expect(await newEnvironmentOn()).toEqual(["mbp3", "beelink", "rkmbp"]);
});

test("an unavailable machine's tile dims and its environments leave the list", async ({ page }) => {
  await page.goto("/repository-environment-list?offline=mbp3");
  const mbp3 = tile(page, "mbp3");
  await expect(mbp3.getByTestId("machine-tile-cpu")).toHaveText("—");
  await expect(mbp3).toHaveAttribute("data-dimmed", "true");
  await expect(mbp3).toHaveAccessibleName(/^mbp3, CPU unavailable, Unavailable/);
  await expect
    .poll(() => rowsOf(page, ORK))
    .toEqual(["sidebar-redesign@mini", "fix-merge-queue@mini", "release-notes@beelink"]);
});

test("machine tiles scroll in one row by default and remember Wrap list", async ({ page }) => {
  await page.goto("/repository-environment-list?machine-updates");
  const strip = page.getByTestId("machine-tiles");
  const tiles = strip.getByRole("button");
  const rowCount = () =>
    tiles.evaluateAll((buttons) => new Set(buttons.map((b) => b.getBoundingClientRect().top)).size);
  await expect(tiles).toHaveCount(9);
  expect(await rowCount()).toBe(1);
  await expect(tiles.last()).not.toBeInViewport();
  await strip.hover();
  await page.mouse.wheel(0, 180);
  await expect(tiles.last()).toBeInViewport({ ratio: 1 });

  await tiles.last().click({ button: "right" });
  const options = page.getByRole("menuitemradio");
  await expect(options).toHaveText(["Scroll", "Wrap list"]);
  await expect(options.first()).toBeChecked();
  await options.last().click();
  await expect.poll(rowCount).toBe(2);
  await expect(page.getByTestId("filter")).toHaveText("[]");

  await page.reload();
  await expect.poll(rowCount).toBe(2);
  await tiles.first().click({ button: "right" });
  await expect(options.last()).toBeChecked();
  await page.keyboard.press("Home");
  await expect(options.first()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(rowCount).toBe(1);
  await expect(page.getByTestId("updates")).toHaveText("[]");
});

test("a swipe scrolls the mobile tiles and a long press opens the layout menu", async ({
  page,
  context,
  browserName,
  hasTouch,
}) => {
  test.skip(!hasTouch || browserName !== "chromium", "Uses Chromium touch input on the phone");
  await page.goto("/repository-environment-list?machine-updates&phone-overlay");
  const tiles = page.getByTestId("machine-tile");
  await expect(tiles).toHaveCount(9);
  const box = (await tiles.nth(5).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await context.newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", left = x) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x: left, y }],
    });
  try {
    await touch("touchStart");
    for (let i = 1; i <= 10; i++) await touch("touchMove", x - 20 * i);
    await touch("touchEnd");
    await expect(tiles.last()).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("menu")).toBeHidden();
    await touch("touchStart");
    const wrap = page.getByRole("menuitemradio", { name: "Wrap list" });
    await expect(wrap).toBeVisible();
    await touch("touchEnd");
    await wrap.tap();
    await expect(page.getByTestId("machine-tiles")).toHaveCSS("flex-wrap", "wrap");
    await expect(page.getByTestId("filter")).toHaveText("[]");
    await expect(page.getByTestId("updates")).toHaveText("[]");
  } finally {
    await cdp.detach();
  }
});

test("in Wrap list a touch drag across rows reorders the machines, and Scroll swipes again", async ({
  page,
  context,
  browserName,
  hasTouch,
}) => {
  test.skip(!hasTouch || browserName !== "chromium", "Uses Chromium touch input on the phone");
  // The plain sidebar, as on a touchscreen laptop: no overlay locks scrolling,
  // so the page can take a pan that starts on a tile.
  await page.goto("/repository-environment-list?machine-updates");
  const strip = page.getByTestId("machine-tiles");
  const tiles = page.getByTestId("machine-tile");
  await expect(tiles).toHaveCount(9);
  const cdp = await context.newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y }],
    });
  const centre = async (target: Locator) => {
    const box = (await target.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  /** Long-presses `target` and taps the layout named `layout`. */
  const chooseLayout = async (target: Locator, layout: "Scroll" | "Wrap list") => {
    const at = await centre(target);
    await touch("touchStart", at.x, at.y);
    const option = page.getByRole("menuitemradio", { name: layout });
    await expect(option).toBeVisible();
    await touch("touchEnd");
    await option.tap();
    await expect(page.getByRole("menu")).toBeHidden();
  };
  try {
    await chooseLayout(tiles.first(), "Wrap list");
    await expect(strip).toHaveAttribute("data-layout", "wrap");
    // Wrapped tiles keep the gesture from the browser, so it cannot cancel a drag.
    await expect(tiles.first()).toHaveCSS("touch-action", "none");
    const rowTops = await tiles.evaluateAll((buttons) =>
      buttons.map((button) => Math.round(button.getBoundingClientRect().top)),
    );
    expect(new Set(rowTops).size).toBeGreaterThan(1);
    const order = await tiles.evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("data-machine")!),
    );
    const dragged = order[0]!;

    // Give the drag something the browser could pan, as a long sidebar list
    // does: a pan it claimed would cancel the pointer stream mid-drag.
    await page.addStyleTag({
      content: "html, body { height: auto !important; min-height: 300vh; }",
    });
    await expect
      .poll(() => page.evaluate(() => document.scrollingElement!.scrollHeight > innerHeight))
      .toBe(true);
    // From the first row to the last tile, on the next row.
    const from = await centre(tiles.first());
    const to = await centre(tiles.last());
    expect(to.y).toBeGreaterThan(from.y);
    // Downward first, the way a browser would take it for a vertical pan.
    await touch("touchStart", from.x, from.y);
    for (let step = 1; step <= 3; step++) await touch("touchMove", from.x, from.y + 6 * step);
    for (let step = 1; step <= 12; step++)
      await touch(
        "touchMove",
        from.x + ((to.x - from.x) * step) / 12,
        from.y + 18 + ((to.y - from.y - 18) * step) / 12,
      );
    await touch("touchEnd");

    await expect(tiles.last()).toHaveAttribute("data-machine", dragged);
    await expect.poll(async () => (await updates(page)).length).toBe(1);
    const written = (await updates(page))[0]!.machineOrder as string[];
    expect(written.filter((id) => id !== "bk_self")).toEqual([
      ...order.slice(1).filter((id) => id !== "bk_self"),
      dragged,
    ]);
    await expect(page.getByTestId("filter")).toHaveText("[]");
    await expect(page.getByRole("menu")).toBeHidden();

    // Back in Scroll, the tiles leave panning to the browser and a swipe scrolls.
    await chooseLayout(tiles.first(), "Scroll");
    await expect(strip).toHaveAttribute("data-layout", "scroll");
    await expect(tiles.first()).not.toHaveCSS("touch-action", "none");
    await expect(tiles.last()).not.toBeInViewport({ ratio: 1 });
    const swipe = await centre(tiles.nth(5));
    await touch("touchStart", swipe.x, swipe.y);
    for (let i = 1; i <= 10; i++) await touch("touchMove", swipe.x - 20 * i, swipe.y);
    await touch("touchEnd");
    await expect(tiles.last()).toBeInViewport({ ratio: 1 });
    expect(await updates(page)).toHaveLength(1);
    await expect(page.getByTestId("filter")).toHaveText("[]");
  } finally {
    await cdp.detach();
  }
});

test("the tiles' placeholder holds their place until their code arrives", async ({ page }) => {
  await page.goto("/repository-environment-list?machine-updates&hold-tiles");
  const placeholder = page.getByRole("status", { name: "Loading machine tiles" });
  const list = page.locator("[data-sidebar-scroll]");
  /** The row's box and scrollbar gutter, and where the list below starts. */
  const geometry = (row: Locator) =>
    row.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const below = document.querySelector("[data-sidebar-scroll]")!.getBoundingClientRect();
      return {
        top: box.top,
        height: box.height,
        gutter: (element as HTMLElement).offsetHeight - element.clientHeight,
        listTop: below.top,
      };
    });
  const release = () =>
    page.evaluate(() =>
      (window as unknown as { releaseMachineTiles: () => void }).releaseMachineTiles(),
    );

  for (const layout of ["scroll", "wrap"] as const) {
    await expect(placeholder).toBeVisible();
    await expect(placeholder.locator("> *")).toHaveCount(9);
    await expect(list).toBeVisible();
    const held = await geometry(placeholder);
    await release();
    const strip = page.getByTestId("machine-tiles");
    await expect(strip.getByTestId("machine-tile")).toHaveCount(9);
    await expect(strip).toHaveAttribute("data-layout", layout);
    await expect(placeholder).toBeHidden();
    expect(await geometry(strip)).toEqual(held);
    if (layout === "scroll") {
      // Choose Wrap list, then load again to hold the wrapped row.
      await strip.getByTestId("machine-tile").first().click({ button: "right" });
      await page.getByRole("menuitemradio", { name: "Wrap list" }).click();
      await expect(strip).toHaveAttribute("data-layout", "wrap");
      await page.reload();
    }
  }
  await expect(page.getByTestId("updates")).toHaveText("[]");
});

test("the 390 px sidebar fits seven tiles and keyboard and menu filters stay in sync", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/repository-environment-list?phone-overlay");
  const sidebar = page.getByTestId("fixture-sidebar");
  const tiles = page.getByRole("group", { name: "Machines shown in the list" });
  await expect(tiles.getByRole("button")).toHaveCount(7);
  for (const surface of [
    page.getByRole("dialog", { name: "Projects and environments" }),
    sidebar,
    tiles,
    sidebar.locator("[data-sidebar-scroll]"),
  ]) {
    expect(await surface.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
  }
  const mini = tile(page, "mini");
  await mini.focus();
  await expect(mini).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("filter")).toHaveText('["bk_mini"]');
  await page.keyboard.press("Space");
  await expect(page.getByTestId("filter")).toHaveText("[]");
  // A tap on a tile is the same filter.
  await tile(page, "mbp3").click();
  await expect(tile(page, "mbp3")).toHaveAttribute("data-state", "selected");
  await expect(mini).toHaveAttribute("data-state", "faded");
  await tile(page, "mbp3").click();
  await expect(mini).toHaveAttribute("data-state", "all");
});

for (const scenario of ["empty", "offline"]) {
  test(`an ${scenario} selected machine explains the filter and offers to clear it`, async ({
    page,
  }) => {
    await page.goto(`/repository-environment-list?${scenario}=mbp3`);
    await tile(page, "mbp3").click();
    const message =
      scenario === "empty"
        ? "No projects on the selected machines"
        : "Selected machines are unavailable";
    await expect(page.getByText(message)).toBeVisible();
    await expect(page.getByRole("button", { name: "Add your first project" })).toHaveCount(0);
    await page.getByRole("button", { name: "Clear machine filter" }).click();
    await expect(heading(page, "acme/orkestrator-v2")).toBeVisible();
  });
}

test("a command node without Manual ordering uses by-machine order", async ({ page }) => {
  await page.goto("/repository-environment-list?ordering=manual&legacy-layout");
  await expect(page.getByTestId("federated-repository-list")).toHaveAttribute(
    "data-ordering",
    "machine",
  );
  await drag(page, grip(page, "desktop-smoke"), row(page, "sidebar-redesign"));
  await expect(page.getByTestId("updates")).toHaveText("[]");
});

test("two browsers save independent Manual orders across a command-node restart", async ({
  page,
  context,
}) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "sidebar-command-node-"));
  const token = randomUUID();
  let commandNode: Awaited<ReturnType<typeof startCommandNode>> | undefined;
  const writes: Promise<unknown>[] = [];
  const reconciled = new Set<Page>();
  let releaseWrites!: () => void;
  const bothDropped = new Promise<void>((resolve) => {
    releaseWrites = resolve;
  });
  const serveLayout = async (route: Route) => {
    const body = route.request().postDataJSON() as { command: string; args?: unknown };
    if (body.command === "update_repository_environment_order") {
      const pending = bothDropped.then(() => commandNode!.invoke(body));
      writes.push(pending);
      if (writes.length === 2) releaseWrites();
      await route.fulfill({ json: await pending });
      return;
    }
    expect(body.command).toBe("get_portal_layout");
    await route.fulfill({ json: await commandNode!.invoke(body) });
    if (writes.length === 2) reconciled.add(route.request().frame().page());
  };
  try {
    commandNode = await startCommandNode(dataDir, token);
    const second = await context.newPage();
    for (const client of [page, second]) {
      await client.route("**/__fixture/sidebar-command-node", serveLayout);
      await client.goto("/repository-environment-list?ordering=manual&command-node");
      await expect(client.getByTestId("federated-repository-list")).toHaveAttribute(
        "data-ordering",
        "manual",
      );
    }
    await drag(page, grip(page, "desktop-smoke"), row(page, "sidebar-redesign"));
    await drag(second, grip(second, "pricing-page"), row(second, "blog-migration"));
    await expect(page.getByTestId("updates")).toContainText(ORK);
    await expect(second.getByTestId("updates")).toContainText("github.com/acme/website");
    expect(writes).toHaveLength(2);
    await expect.poll(() => reconciled.size).toBe(2);
    await commandNode.stop();
    commandNode = await startCommandNode(dataDir, token);
    for (const client of [page, second]) {
      await client.reload();
      await expect
        .poll(() => rowsOf(client, ORK))
        .toEqual([
          "desktop-smoke@mbp3",
          "sidebar-redesign@mini",
          "fix-merge-queue@mini",
          "release-notes@beelink",
          "perf-trace@mbp3",
        ]);
      await expect
        .poll(() => rowsOf(client, "github.com/acme/website"))
        .toEqual(["pricing-page@omarchy-gram", "blog-migration@mini"]);
      await expect(client.getByTestId("reorders")).toHaveText("[]");
    }
  } finally {
    releaseWrites();
    await commandNode?.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

async function startCommandNode(dataDir: string, token: string) {
  const startupStages: string[] = [];
  const child = spawn(
    "bun",
    [
      "--no-env-file",
      "src/main.ts",
      "--data-dir",
      dataDir,
      "--runtime-flavor",
      "agent-test",
      "--command-node",
      "--host",
      "127.0.0.1",
      "--allow-non-tailscale-bind",
      "--port",
      "0",
      "--control-port",
      "0",
      "--loopback-client-port",
      "0",
    ],
    {
      cwd: path.resolve(import.meta.dirname, "../apps/backend"),
      env: {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        NODE_ENV: "test",
        ORKESTRATOR_GATEWAY_TOKEN: token,
      },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  const input = createInterface({ input: child.stdout });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await closed;
  };
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Command node did not become ready")),
        20_000,
      );
      const finish = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      child.once("error", finish);
      void closed.then((code) =>
        finish(
          new Error(
            `Command node exited before readiness (${code}), startup stages: ${startupStages.join(", ")}`,
          ),
        ),
      );
      input.on("line", (line) => {
        if (!line.startsWith("{")) return;
        if (!line.includes('"orkestrator-backend-ready"')) {
          const startup = JSON.parse(line) as { phase?: string };
          if (startup.phase) startupStages.push(startup.phase);
          return;
        }
        const ready = JSON.parse(line) as { url: string };
        clearTimeout(timer);
        resolve(ready.url);
      });
    });
    return {
      stop,
      async invoke(body: { command: string; args?: unknown }): Promise<unknown> {
        const response = await fetch(new URL("/__orkestrator/invoke", origin), {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            connection: "close",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok)
          throw new Error(`Command node refused ${body.command} (${response.status})`);
        return ((await response.json()) as { result: unknown }).result;
      },
    };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    input.close();
    child.stdout.resume();
  }
}

test("the chevron right of the + collapses and expands a repository", async ({
  page,
  hasTouch,
}) => {
  await page.goto("/repository-environment-list");
  const add = page.getByRole("button", {
    name: "New environment in acme/orkestrator-v2",
    exact: true,
  });
  const collapse = page.getByRole("button", {
    name: "Collapse project acme/orkestrator-v2",
    exact: true,
  });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  // The disclosure is immediately right of the + in both layouts.
  const addBox = (await add.boundingBox())!;
  const chevronBox = (await collapse.boundingBox())!;
  if (hasTouch) {
    for (const { width, height } of [addBox, chevronBox]) {
      expect(width).toBeGreaterThanOrEqual(40);
      expect(height).toBeGreaterThanOrEqual(40);
    }
  }
  expect(Math.abs(chevronBox.x - (addBox.x + addBox.width))).toBeLessThan(1);
  expect(Math.abs(chevronBox.y - addBox.y)).toBeLessThan(1);

  const rows = folder(page, ORK).getByTestId("federated-environment-row");
  await expect(rows.first()).toBeVisible();
  await (hasTouch ? collapse.tap() : collapse.click());
  await expect(rows).toHaveCount(0);
  const expand = page.getByRole("button", {
    name: "Expand project acme/orkestrator-v2",
    exact: true,
  });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(heading(page, "acme/orkestrator-v2")).toBeVisible();
  await expect(add).toBeVisible();
  // The chevron neither opened the project nor created an environment.
  await expect(page.getByTestId("opened")).toHaveText("");
  await expect(page.getByTestId("intent")).toHaveText("");

  await page.reload();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(rows).toHaveCount(0);

  await (hasTouch ? expand.tap() : expand.click());
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(rows.first()).toBeVisible();

  await (hasTouch ? add.tap() : add.click());
  await expect(page.getByTestId("dialog-request")).toContainText('"nodeId":"bk_mini"');
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await expect(rows.first()).toBeVisible();
});

test("repository counts align with the chevron on desktop, phone and wide touch, including Retry", async ({
  page,
  hasTouch,
}) => {
  await page.goto("/repository-environment-list?delete-failed");
  const repository = folder(page, ORK);
  const add = repository.getByTestId("repository-new-environment");
  const chevron = repository.getByTestId("repository-collapse-toggle");
  const counts = repository.getByTestId("environment-change-counts");
  const retry = repository.getByRole("button", { name: "Retry", exact: true });
  const actions = repository.getByRole("button", { name: "Environment actions", exact: true });
  const rows = repository.getByTestId("federated-environment-row");
  const retryRow = rows.filter({ has: page.getByRole("button", { name: "Retry", exact: true }) });
  const retryCount = retryRow.getByTestId("environment-change-counts");
  const edges = (locator: Locator) =>
    locator.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { left: box.left, right: box.right, width: box.width, height: box.height };
    });

  const checkAlignment = async (showsActions: boolean) => {
    await expect(chevron).toHaveAttribute("aria-expanded", "true");
    await expect(counts).toHaveCount(2);
    await expect(retryCount).toBeVisible();
    await expect(retry).toHaveAccessibleDescription("release-notes");
    if (showsActions) {
      await expect(retryRow.getByRole("button", { name: "Environment actions" })).toBeVisible();
    } else {
      await expect(actions).toHaveCount(0);
    }

    const headingFrame = await edges(chevron.locator(".."));
    // Measure the layout edge shared with the badge. The icon's optical
    // offset is applied inside this wrapper, independently of text metrics.
    const anchor = await edges(chevron.locator("svg").locator(".."));
    for (const row of await rows
      .filter({ has: page.getByTestId("environment-change-counts") })
      .all()) {
      const rowFrame = await edges(row.locator("> div"));
      expect(Math.abs(headingFrame.left - rowFrame.left)).toBeLessThanOrEqual(1);
      expect(Math.abs(headingFrame.right - rowFrame.right)).toBeLessThanOrEqual(1);
      expect(
        Math.abs((await edges(row.getByTestId("environment-change-counts"))).right - anchor.right),
      ).toBeLessThanOrEqual(1);
    }
    expect((await edges(retry)).right).toBeLessThanOrEqual((await edges(retryCount)).left);
    if (hasTouch) {
      for (const { width, height } of [await edges(add), await edges(chevron)]) {
        expect(width).toBeGreaterThanOrEqual(40);
        expect(height).toBeGreaterThanOrEqual(40);
      }
    }
  };

  await checkAlignment(page.viewportSize()!.width <= 767);
  if (hasTouch) {
    await page.setViewportSize({ width: 1024, height: 844 });
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await checkAlignment(false);
  }
  await retry.click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
});

test("the repository chevron receives tab focus and toggles with Enter and Space", async ({
  page,
}) => {
  await page.goto("/repository-environment-list");
  const repository = folder(page, ORK);
  const add = repository.getByTestId("repository-new-environment");
  const chevron = repository.getByTestId("repository-collapse-toggle");
  const rows = repository.getByTestId("federated-environment-row");
  await heading(page, "acme/orkestrator-v2").focus();
  await page.keyboard.press("Tab");
  await expect(add).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(chevron).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(chevron).toHaveAttribute("aria-expanded", "false");
  await expect(rows).toHaveCount(0);
  await expect(chevron).toBeFocused();

  await page.keyboard.press("Space");
  await expect(chevron).toHaveAttribute("aria-expanded", "true");
  await expect(rows.first()).toBeVisible();
  await expect(page.getByTestId("sidebar-drag-overlay")).toHaveCount(0);
  await expect(page.getByTestId("opened")).toHaveText("");
  await expect(page.getByTestId("intent")).toHaveText("");
});
