import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The All files view with an open folder of 5,000 files: only the rows on or
 * near the screen are in the page, and everything a short list can do still
 * works.
 */
const FILES = 5_000;
/** More than a 900 px pane and its margins hold, far fewer than the folder does. */
const MAX_ROWS = 100;

const pane = (page: Page) => page.locator("[data-scroll-viewport]");
const row = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const rowCount = (page: Page) => pane(page).getByRole("listitem").count();

async function openLongFolder(page: Page, params = "") {
  await page.goto(`/files-empty-space?tree=huge${params}`);
  await row(page, "build").click();
  await expect(row(page, "artifact-0000.o")).toBeVisible();
}

/** Scrolls so that `artifact-<index>.o` is about at the top of the pane. */
async function scrollToFile(page: Page, index: number) {
  await pane(page).evaluate((element, target) => {
    element.scrollTop = target * 28;
  }, index);
  await expect(row(page, `artifact-${String(index + 5).padStart(4, "0")}.o`)).toBeInViewport();
}

/** Scrolls to each place in turn and names the points that show no row in the next frame. */
async function pointsWithoutRow(page: Page, places: number[]) {
  return pane(page).evaluate(async (element, targets) => {
    const box = element.getBoundingClientRect();
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const missing: string[] = [];
    for (const target of targets) {
      element.scrollTop = target;
      await frame();
      for (const offset of [60, box.height / 2, box.height - 20]) {
        const hit = document.elementFromPoint(box.x + 120, box.y + offset);
        if (!hit?.closest("button")) missing.push(`${target}+${offset}`);
      }
    }
    return missing;
  }, places);
}

/** Lists 60 more files at the start of the long folder, above what is in view. */
async function addFilesAbove(page: Page) {
  await page.evaluate(() => {
    for (let index = 0; index < 60; index += 1) {
      window.addFixtureFile?.("build", `a-new-${index}.o`);
    }
  });
}

/** The app's own zoom in a browser client, with a page that still fits the window. */
async function zoomPage(page: Page, zoom: number) {
  await page.evaluate((factor) => {
    document.documentElement.style.zoom = `${factor * 100}%`;
    document.querySelector("main")!.style.height = `${100 / factor}vh`;
  }, zoom);
}

async function renameTo(page: Page, name: string, newName: string) {
  await row(page, name).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename file" });
  await dialog.getByLabel("File name").fill(newName);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
}

async function top(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("row has no layout box");
  return box.y;
}

test("closing and opening a folder of 5,000 files draws only the rows near the screen", async ({
  page,
}, testInfo) => {
  await openLongFolder(page);
  expect(await rowCount(page)).toBeLessThan(MAX_ROWS);
  // The scrollbar is still that of the whole list.
  expect(await pane(page).evaluate((element) => element.scrollHeight)).toBeGreaterThan(FILES * 28);

  await row(page, "build").click();
  await expect(row(page, "artifact-0000.o")).toHaveCount(0);
  await expect(row(page, "README.md")).toBeVisible();
  await row(page, "build").click();
  await expect(row(page, "artifact-0000.o")).toBeVisible();
  expect(await rowCount(page)).toBeLessThan(MAX_ROWS);

  // A folder inside it opens in place.
  await row(page, ".cache").click();
  await expect(row(page, "hidden.o")).toBeVisible();
  await expect(page.getByText("Some folder contents are not shown.")).toBeVisible();

  const dir = path.resolve("output/visual-previews");
  await mkdir(dir, { recursive: true });
  await page.getByTestId("files-pane").screenshot({
    path: path.join(dir, `files-long-folder-top-${testInfo.project.name}.png`),
  });
  await scrollToFile(page, 2_500);
  await page.getByTestId("files-pane").screenshot({
    path: path.join(dir, `files-long-folder-middle-${testInfo.project.name}.png`),
  });
});

test("scrolling anywhere shows rows in the same frame, with their place in the folder", async ({
  page,
}) => {
  await openLongFolder(page);
  expect(await pointsWithoutRow(page, [300, 4_000, 60_000, 139_000, 90_000, 91_500, 0])).toEqual(
    [],
  );

  await scrollToFile(page, 2_500);
  expect(await rowCount(page)).toBeLessThan(MAX_ROWS);
  const item = page
    .getByRole("listitem")
    .filter({ has: row(page, "artifact-2505.o") })
    .last();
  // `.cache` comes first in the folder.
  await expect(item).toHaveAttribute("aria-posinset", "2507");
  await expect(item).toHaveAttribute("aria-setsize", String(FILES + 1));
  await expect(page.getByRole("list", { name: "build", exact: true })).toHaveCount(1);
});

test("arrow keys scroll, and the focused row keeps its focus and its Tab order", async ({
  page,
}) => {
  await openLongFolder(page);
  const focused = row(page, "artifact-0003.o");
  await focused.focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => pane(page).evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("End");
  await expect(row(page, "README.md")).toBeInViewport();
  await expect(focused).not.toBeInViewport();
  await expect(focused).toBeFocused();

  // As in a short list, Tab goes on from the focused row, not from the view.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(row(page, "artifact-0004.o")).toBeFocused();
  await expect(row(page, "artifact-0004.o")).toBeInViewport();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(focused).toBeFocused();
});

test("a selected file can be focused and shown after its row left the screen", async ({ page }) => {
  await openLongFolder(page);
  await scrollToFile(page, 1_000);
  const selected = row(page, "artifact-1005.o");
  await selected.click();
  await scrollToFile(page, 4_000);
  // Another row takes the focus, and the press ended: the selection alone,
  // passed down by the view, keeps the first one.
  await row(page, "artifact-4005.o").focus();
  await expect(selected).not.toBeInViewport();
  await expect(selected).toHaveAttribute("aria-pressed", "true");

  await selected.focus();
  await expect(selected).toBeInViewport();
  await expect(selected).toBeFocused();
});

test("Shift-click selects across rows that are not drawn", async ({ page }) => {
  await openLongFolder(page);
  await row(page, "artifact-0003.o").click();
  await scrollToFile(page, 3_000);
  await row(page, "artifact-3005.o").click({ modifiers: ["Shift"] });
  await row(page, "artifact-3005.o").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to…" }).click();
  await expect(page.getByRole("dialog", { name: "Move files" })).toContainText("3003 files");
});

test("renaming shows the file where its new name puts it, and cancelling leaves the row in place", async ({
  page,
}) => {
  await openLongFolder(page);
  await scrollToFile(page, 2_000);
  const renamed = row(page, "artifact-2005.o");
  await renamed.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename file" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(renamed).toBeInViewport();
  await expect(renamed).toHaveAttribute("aria-pressed", "true");

  await renameTo(page, "artifact-2005.o", "zz-last.o");
  await expect(renamed).toHaveCount(0);
  await expect(row(page, "zz-last.o")).toBeInViewport();
  await expect(row(page, "zz-last.o")).toHaveAttribute("aria-pressed", "true");
});

test("a dragged file survives its row leaving the screen and lands in the folder", async ({
  page,
}) => {
  await openLongFolder(page);
  await scrollToFile(page, 1_000);
  const source = row(page, "artifact-1005.o");
  const box = (await source.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 40, { steps: 4 });
  await expect(source).toHaveClass(/opacity-50/);

  await pane(page).evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const destination = row(page, "src");
  await expect(destination).toBeInViewport();
  await expect(source).toHaveClass(/opacity-50/);
  const target = (await destination.boundingBox())!;
  await page.mouse.move(target.x + 60, target.y + 10, { steps: 4 });
  await expect(destination).toHaveClass(/ring-primary/);
  await page.mouse.up();

  // Dropping on a closed folder opens it.
  const item = page.getByRole("list", { name: "src", exact: true });
  await expect(item.getByRole("button", { name: "artifact-1005.o", exact: true })).toBeVisible();
  await expect(source).toHaveCount(1);
});

test("files listed above the view do not move the rows in it", async ({ page }) => {
  await openLongFolder(page);
  await scrollToFile(page, 2_000);
  const watched = row(page, "artifact-2005.o");
  const before = await top(watched);
  await addFilesAbove(page);
  await expect(page.getByRole("listitem").filter({ has: watched }).last()).toHaveAttribute(
    "aria-setsize",
    String(FILES + 61),
  );
  expect(Math.abs((await top(watched)) - before)).toBeLessThanOrEqual(1);
});

for (const zoom of [0.8, 1.25]) {
  test(`at ${zoom * 100}% app zoom the rows in view are drawn, held still and revealed`, async ({
    page,
  }) => {
    await openLongFolder(page);
    await zoomPage(page, zoom);
    expect(await pointsWithoutRow(page, [4_000, 70_000, 138_000])).toEqual([]);

    await scrollToFile(page, 2_500);
    const watched = row(page, "artifact-2505.o");
    const before = await top(watched);
    await addFilesAbove(page);
    await expect(page.getByRole("listitem").filter({ has: watched }).last()).toHaveAttribute(
      "aria-setsize",
      String(FILES + 61),
    );
    expect(Math.abs((await top(watched)) - before)).toBeLessThanOrEqual(1);

    // The menu opens beside the pointer, not under it, where the release of the
    // button would choose an item.
    const box = (await watched.boundingBox())!;
    const pointer = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await page.mouse.click(pointer.x, pointer.y, { button: "right" });
    const menu = page.getByRole("menu");
    const distance = async () => {
      const place = await menu.boundingBox();
      return place ? Math.hypot(place.x - pointer.x, place.y - pointer.y) : Infinity;
    };
    await expect.poll(distance).toBeLessThanOrEqual(4);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    await renameTo(page, "artifact-2505.o", "zz-last.o");
    await expect(row(page, "zz-last.o")).toBeInViewport({ ratio: 0.9 });
  });
}

test("Tab from outside enters a long list at its first and last rows", async ({ page }) => {
  await openLongFolder(page);
  await scrollToFile(page, 2_500);
  await page.getByRole("button", { name: "Before", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(row(page, "build")).toBeFocused();
  await expect(row(page, "build")).toBeInViewport();

  await scrollToFile(page, 2_500);
  await page.getByRole("button", { name: "After", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  // The last control of the last row.
  const last = page.getByRole("button", { name: "Move README.md to another folder" });
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport();
});

test("a folder below a long open one opens without scrolling to it first", async ({ page }) => {
  await openLongFolder(page);
  const below = row(page, "src");
  await expect(below).toBeVisible();
  await expect(below).not.toBeInViewport();
  await below.focus();
  await page.keyboard.press("Enter");
  await expect(row(page, "main.ts")).toBeInViewport();
});

test("a row is let go once its drag ends and the focus leaves the list", async ({ page }) => {
  await openLongFolder(page);
  await scrollToFile(page, 1_000);
  const source = row(page, "artifact-1005.o");
  const box = (await source.boundingBox())!;
  await page.mouse.move(box.x + 60, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 40, { steps: 4 });
  await expect(source).toHaveClass(/opacity-50/);
  // Dropped on another file, which takes nothing.
  await page.mouse.up();
  await expect(source).not.toHaveClass(/opacity-50/);

  await page.getByRole("button", { name: "Before", exact: true }).focus();
  await scrollToFile(page, 4_000);
  await expect(source).toHaveCount(0);
  expect(await rowCount(page)).toBeLessThan(MAX_ROWS);
});

test("a file open in a tab can be focused without scrolling to it, and does not move the list", async ({
  page,
}) => {
  await openLongFolder(page, "&open=build/artifact-3000.o");
  const open = row(page, "artifact-3000.o");
  await expect(open).toHaveCount(1);
  await expect(open).not.toBeInViewport();
  expect(await rowCount(page)).toBeLessThan(MAX_ROWS);
  await page.evaluate(() => window.addFixtureFile?.("build", "zz-other.o"));
  expect(await pane(page).evaluate((element) => element.scrollTop)).toBe(0);

  await open.focus();
  await expect(open).toBeInViewport();
  await expect(open).toBeFocused();
});

test("a created file is shown once, when a later refresh lists it", async ({ page }) => {
  await openLongFolder(page, "&late");
  await row(page, "build").click({ button: "right" });
  await page.getByRole("menuitem", { name: "New file" }).click();
  const dialog = page.getByRole("dialog", { name: "New file" });
  await dialog.getByLabel("File name").fill("zz-late.o");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);

  const scrollTop = () => pane(page).evaluate((element) => element.scrollTop);
  const refresh = (name: string) =>
    page.evaluate((file) => window.addFixtureFile?.("build", file), name);
  // A refresh that does not list it yet leaves the view alone.
  await refresh("zz-first.o");
  await expect(
    page
      .getByRole("listitem")
      .filter({ has: row(page, "artifact-0000.o") })
      .last(),
  ).toHaveAttribute("aria-setsize", String(FILES + 2));
  expect(await scrollTop()).toBe(0);

  await refresh("zz-late.o");
  await expect(row(page, "zz-late.o")).toBeInViewport();

  // From here on the view is the user's again.
  await scrollToFile(page, 1_000);
  const chosen = await scrollTop();
  await refresh("zz-more.o");
  await expect(
    page
      .getByRole("listitem")
      .filter({ has: row(page, "artifact-1005.o") })
      .last(),
  ).toHaveAttribute("aria-setsize", String(FILES + 4));
  expect(Math.abs((await scrollTop()) - chosen)).toBeLessThanOrEqual(1);
});

test("a notice that wraps keeps its height once it is out of view", async ({ page }) => {
  await openLongFolder(page);
  await page.getByTestId("files-pane").evaluate((element) => {
    element.style.width = "160px";
  });
  await row(page, ".cache").click();
  const notice = page.getByText("Some folder contents are not shown.");
  await expect(notice).toBeVisible();
  expect((await notice.boundingBox())!.height).toBeGreaterThan(30);
  // Nothing in the folder keeps its rows drawn.
  await page.getByRole("button", { name: "Before", exact: true }).focus();

  const length = () => pane(page).evaluate((element) => element.scrollHeight);
  const drawn = await length();
  await scrollToFile(page, 2_500);
  await expect(notice).toHaveCount(0);
  expect(Math.abs((await length()) - drawn)).toBeLessThanOrEqual(1);
});
