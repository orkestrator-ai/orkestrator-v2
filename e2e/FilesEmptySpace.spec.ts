import { expect, test, type Page } from "@playwright/test";

/** Right-clicks the files pane just above its bottom edge. */
async function rightClickPaneBottom(page: Page, leftInset?: number) {
  const pane = page.locator("[data-scroll-viewport]");
  const box = await pane.boundingBox();
  if (!box) throw new Error("files pane has no layout box");
  await page.mouse.click(box.x + (leftInset ?? box.width / 2), box.y + box.height - 4, {
    button: "right",
  });
}

for (const { tree, target, leftInset } of [
  // A 4px inset lands inside the list's 8px left padding.
  { tree: "short", target: "bottom-left gutter", leftInset: 4 },
  { tree: "empty", target: "bottom edge" },
]) {
  test(`right-clicking the ${target} of the ${tree} All files pane offers New folder at the root`, async ({
    page,
  }) => {
    await page.goto(`/files-empty-space?tree=${tree}`);
    if (tree === "short")
      await expect(page.getByRole("button", { name: "README.md", exact: true })).toBeVisible();
    else await expect(page.getByText("No files found")).toBeVisible();

    await rightClickPaneBottom(page, leftInset);
    await page.getByRole("menuitem", { name: "New folder" }).click();
    await expect(page.getByRole("dialog", { name: "New folder" })).toContainText("workspace root");
  });
}

test("a long All files list keeps the workspace menu below its last row", async ({ page }) => {
  await page.goto("/files-empty-space?tree=long");
  const pane = page.locator("[data-scroll-viewport]");
  await expect(page.getByRole("button", { name: "file-0.ts", exact: true })).toBeVisible();
  // The list overflows, so the pane scrolls rather than growing.
  expect(await pane.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await pane.evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
  await expect(page.getByRole("button", { name: "file-79.ts", exact: true })).toBeVisible();

  await rightClickPaneBottom(page);
  await page.getByRole("menuitem", { name: "New file" }).click();
  await expect(page.getByRole("dialog", { name: "New file" })).toContainText("workspace root");
});
