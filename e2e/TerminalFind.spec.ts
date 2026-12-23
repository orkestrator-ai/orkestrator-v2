import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/terminal-find");
  await expect(page.getByTestId("terminal-ready")).toHaveText("true");
});

test("finds the newest match first, then walks back through the scrollback", async ({ page }) => {
  const viewportRow = page.getByTestId("terminal-viewport-row");
  const bottom = Number(await viewportRow.textContent());
  await page.keyboard.press("Control+Shift+F");

  const input = page.getByRole("textbox", { name: "Find in terminal" });
  await expect(input).toBeFocused();
  await input.fill("error");
  const bar = page.getByRole("search", { name: "Find in terminal" });
  await expect(bar).toContainText("4 of 4");
  await expect(page.getByTestId("terminal-selection")).toHaveText("error");

  await input.press("Enter");
  await expect(bar).toContainText("3 of 4");
  await expect.poll(async () => Number(await viewportRow.textContent())).toBeLessThan(bottom);
  await input.press("Shift+Enter");
  await expect(bar).toContainText("4 of 4");
  await bar.getByRole("button", { name: "Previous match" }).click();
  await expect(bar).toContainText("3 of 4");

  await input.fill("nowhere");
  await expect(bar).toContainText("No results");
  await expect(bar.getByRole("button", { name: "Next match" })).toBeDisabled();
});

test("counts output that arrives while find is open without moving the reader", async ({
  page,
}) => {
  await page.keyboard.press("Control+Shift+F");
  const bar = page.getByRole("search", { name: "Find in terminal" });
  await page.getByRole("textbox", { name: "Find in terminal" }).fill("error");
  // The search code loads on the first open. Before that, Enter has no match to leave.
  await expect(bar).toContainText("4 of 4");
  await page.keyboard.press("Enter");
  await expect(bar).toContainText("3 of 4");
  const row = await page.getByTestId("terminal-viewport-row").textContent();
  await page.getByRole("button", { name: "Write output" }).click();
  await expect(bar).toContainText("3 of 5");
  await expect(page.getByTestId("terminal-viewport-row")).toHaveText(row!);
});

test("Escape closes find and gives the shell its keys back", async ({ page }) => {
  await page.keyboard.press("Control+Shift+F");
  await page.getByRole("textbox", { name: "Find in terminal" }).fill("error");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("search", { name: "Find in terminal" })).toHaveCount(0);
  await expect(page.getByTestId("terminal-sent")).toHaveText("");
  // Plain Ctrl+F is the shell's own key.
  await page.keyboard.press("Control+f");
  await expect(page.getByTestId("terminal-sent")).toHaveText('"\\u0006"');
  await expect(page.getByRole("search", { name: "Find in terminal" })).toHaveCount(0);
});

test("a hidden tab keeps the query and finds again when shown", async ({ page }) => {
  await page.keyboard.press("Control+Shift+F");
  const bar = page.getByRole("search", { name: "Find in terminal" });
  await page.getByRole("textbox", { name: "Find in terminal" }).fill("error");
  await expect(bar).toContainText("4 of 4");
  await page.getByRole("button", { name: "Toggle tab" }).click();
  await expect(bar).toHaveCount(0);
  await page.getByRole("button", { name: "Write output" }).click();
  await page.getByRole("button", { name: "Toggle tab" }).click();
  await expect(page.getByRole("textbox", { name: "Find in terminal" })).toHaveValue("error");
  await expect(bar).toContainText("of 5");
});
