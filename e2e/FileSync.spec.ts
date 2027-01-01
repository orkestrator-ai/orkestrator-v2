import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { WARNING_TEXT_COLOR, renderedContrast } from "./rendered-contrast";

/**
 * "Sync across machines…" in the All files list, against a fake command
 * node. `FILE_SYNC_SCREENSHOT_DIR` saves each state for review.
 */
const screenshotDir = process.env.FILE_SYNC_SCREENSHOT_DIR;

async function snap(page: Page, name: string) {
  if (!screenshotDir) return;
  const viewport = test.info().project.name.split("-")[0];
  await page.screenshot({ path: path.join(screenshotDir, `${name}-${viewport}.png`) });
}

async function syncCalls(page: Page) {
  return page.evaluate(
    () => window.__fileSyncCalls?.filter((call) => call.command === "sync_file_to_machines") ?? [],
  );
}

test("the menu does not offer sync when no other machine is attached", async ({ page }) => {
  await page.goto("/file-sync?machines=none");
  await page.getByRole("button", { name: ".env", exact: true }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
  await snap(page, "file-sync-menu-before");
  await expect(page.getByRole("menuitem", { name: "Sync across machines…" })).toHaveCount(0);
});

test("a file syncs across machines after counts, a diff preview and a confirmation", async ({
  page,
}) => {
  await page.goto("/file-sync");
  // Folders never offer it.
  await page.getByRole("button", { name: "src", exact: true }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Sync across machines…" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: ".env", exact: true }).click({ button: "right" });
  const item = page.getByRole("menuitem", { name: "Sync across machines…" });
  await expect(item).toBeVisible();
  await snap(page, "file-sync-menu-after");
  await item.click();

  const dialog = page.getByTestId("file-sync-dialog");
  await expect(dialog).toContainText("Sync .env across machines");
  await expect(page.getByRole("checkbox", { name: "Old box" })).toBeDisabled();
  await expect(dialog).toContainText("Update Orkestrator on Old box to sync files to it.");
  await expect(page.getByRole("checkbox", { name: "Spare" })).toBeDisabled();
  await page.getByRole("checkbox", { name: "Build box" }).click();
  await page.getByRole("checkbox", { name: "Laptop" }).click();
  const counts = page.getByRole("button", { name: "Show the differences on Build box: +3 −2" });
  await expect(counts).toBeVisible();
  await expect(page.getByTestId("file-sync-row-bk_laptop")).toContainText("New file (+5)");
  await snap(page, "file-sync-dialog-ticked");

  await counts.click();
  const preview = page.getByTestId("file-sync-diff-preview");
  await expect(preview).toContainText("Build box (now)");
  await expect(preview.locator(".monaco-diff-editor")).toBeVisible();
  await expect(preview.getByText("FEATURE_EXPORT=true").first()).toBeVisible();
  await snap(page, "file-sync-diff-preview");
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);

  await page.getByRole("button", { name: "Sync", exact: true }).click();
  const confirm = page.getByTestId("file-sync-confirm");
  await expect(confirm).toContainText(
    "You're about to overwrite 1 file on 1 machine and create the file on 1 machine.",
  );
  await snap(page, "file-sync-confirm");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);
  expect(await syncCalls(page)).toHaveLength(0);

  await page.getByRole("button", { name: "Sync", exact: true }).click();
  await page.getByTestId("file-sync-confirm").getByRole("button", { name: "OK" }).click();
  await expect(page.getByTestId("file-sync-row-bk_build")).toContainText("Overwritten");
  await expect(page.getByTestId("file-sync-row-bk_laptop")).toContainText("Created");
  const calls = await syncCalls(page);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.args).toMatchObject({
    path: ".env",
    targets: [
      { nodeId: "bk_build", fingerprint: "f-build" },
      { nodeId: "bk_laptop", fingerprint: "absent" },
    ],
  });
  await snap(page, "file-sync-results");
});

for (const { file, language } of [
  { file: ".env", language: "dotenv" },
  { file: "README.md", language: "markdown" },
]) {
  test(`the diff preview of ${file} is highlighted as ${language}`, async ({ page }) => {
    await page.goto("/file-sync");
    await page.getByRole("button", { name: file, exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Sync across machines…" }).click();
    await page.getByRole("checkbox", { name: "Build box" }).click();
    await page.getByRole("button", { name: /^Show the differences on Build box/ }).click();
    const preview = page.getByTestId("file-sync-diff-preview");
    await expect(preview.locator(".monaco-diff-editor")).toBeVisible();
    const languages = await page.evaluate(async () => {
      const monaco = await window.__fixtureModules!["monaco-editor"]();
      return monaco.editor.getModels().map((model) => model.getLanguageId());
    });
    expect(languages).toEqual([language, language]);
    if (file !== ".env") return;
    // Plain text is drawn in one colour; the fixture's keys and values are in two.
    await expect
      .poll(() =>
        preview
          .locator(".modified .view-line span[class*='mtk']")
          .evaluateAll(
            (tokens) => new Set(tokens.map((token) => getComputedStyle(token).color)).size,
          ),
      )
      .toBeGreaterThan(1);
  });
}

for (const { state, text, name } of [
  { state: "missing", text: ".env is not a file here.", name: "file-sync-unavailable" },
  {
    state: "changing",
    text: "The file changed while the machines were compared. Check the new counts.",
    name: "file-sync-changed",
  },
]) {
  test(`a file sync's warning is in the warning colour (source ${state})`, async ({ page }) => {
    await page.goto(`/file-sync?source=${state}`);
    await page.getByRole("button", { name: ".env", exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Sync across machines…" }).click();
    const dialog = page.getByTestId("file-sync-dialog");
    if (state === "changing") {
      // One at a time, so the two comparisons read different versions of the file.
      await page.getByRole("checkbox", { name: "Build box" }).click();
      await page.getByRole("checkbox", { name: "Laptop" }).click();
      await expect(page.getByTestId("file-sync-row-bk_laptop")).toContainText("New file (+5)");
      await dialog.getByRole("button", { name: "Sync", exact: true }).click();
    }
    const warning = dialog.getByText(text);
    await expect(warning).toBeVisible();
    await snap(page, name);
    await expect(warning).toHaveCSS("color", WARNING_TEXT_COLOR);
    expect(await renderedContrast(dialog, warning)).toBeGreaterThanOrEqual(4.5);
  });
}
