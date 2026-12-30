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

async function openLongFolder(page: Page) {
  await page.goto("/files-empty-space?tree=huge");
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
  const misses = await pane(page).evaluate(async (element) => {
    const box = element.getBoundingClientRect();
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const missing: string[] = [];
    for (const target of [300, 4_000, 60_000, 139_000, 90_000, 91_500, 0]) {
      element.scrollTop = target;
      await frame();
      for (const offset of [60, box.height / 2, box.height - 20]) {
        const hit = document.elementFromPoint(box.x + 120, box.y + offset);
        if (!hit?.closest("button")) missing.push(`${target}+${offset}`);
      }
    }
    return missing;
  });
  expect(misses).toEqual([]);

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
  // Another row takes the focus; the selection alone keeps the first one.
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

  await renamed.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename…" }).click();
  await dialog.getByLabel("File name").fill("zz-last.o");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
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
  await page.evaluate(() => {
    for (let index = 0; index < 60; index += 1) {
      window.addFixtureFile?.("build", `a-new-${index}.o`);
    }
  });
  await expect(page.getByRole("listitem").filter({ has: watched }).last()).toHaveAttribute(
    "aria-setsize",
    String(FILES + 61),
  );
  expect(Math.abs((await top(watched)) - before)).toBeLessThanOrEqual(1);
});
