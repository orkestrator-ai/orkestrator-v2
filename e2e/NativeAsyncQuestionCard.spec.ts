import { expect, test } from "@playwright/test";

test("decision text wraps inside the transcript even for an unbroken option", async ({ page }) => {
  await page.goto("/native-message-spacing");
  const column = page.getByTestId("question-column");
  const options = column.getByRole("radio");
  await expect(options).toHaveCount(3);
  await options.first().focus();
  // Space on the already-checked default confirms it without changing it.
  await expect(options.first()).toHaveAttribute("aria-describedby", /.+/);
  await expect(column.getByText("Default", { exact: true })).toBeVisible();
  await page.keyboard.press("Space");
  await expect(options.first()).toBeChecked();
  await expect(options.first()).not.toHaveAttribute("aria-describedby", /.+/);
  await expect(column.getByText("Default", { exact: true })).toHaveCount(0);
  await page.keyboard.press("ArrowDown");
  await expect(options.nth(1)).toBeChecked();
  for (const width of [710, 320]) {
    await column.evaluate((el, value) => {
      el.style.width = value + "px";
    }, width);
    const fits = await column.evaluate((el) => {
      const bounds = el.getBoundingClientRect();
      return Array.from(el.querySelectorAll("label")).every((row) => {
        const box = row.getBoundingClientRect();
        return (
          box.left >= bounds.left &&
          box.right <= bounds.right &&
          row.scrollWidth <= row.clientWidth &&
          row.scrollHeight <= row.clientHeight
        );
      });
    });
    expect(fits).toBe(true);
  }
});

test("an answered question still lets you wrap and copy the exact command", async ({
  page,
  context,
  browserName,
}) => {
  await page.goto("/native-message-spacing");
  const batch = page.getByTestId("answered-batch");
  const code = batch.locator("pre code");
  const command = 'for host in one two; do\n  echo "$host"\ndone';
  await expect(code).toBeVisible();
  expect(await code.textContent()).toBe(command);
  await batch.getByRole("button", { name: "Wrap lines" }).click();
  await expect(batch.locator("pre")).toHaveCSS("white-space", "pre-wrap");
  const copy = batch.getByRole("button", { name: "Copy code" });
  await expect(copy).toBeEnabled();
  if (browserName === "chromium") {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await copy.click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(command);
  }
});

test("a question with a command is named by its words alone", async ({ page }) => {
  await page.goto("/native-message-spacing");
  const batch = page.getByTestId("answered-batch");
  // Exact names: no fence markers, code-block toolbar labels or command body.
  const group = batch.getByRole("group", { name: "Run this?", exact: true });
  await expect(group).toHaveCount(1);
  await expect(group.getByRole("radio", { name: "First" })).toBeChecked();
  const collapse = batch.getByRole("button", { name: "Collapse Run this?", exact: true });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  for (const name of await batch
    .locator("[aria-label]")
    .evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("aria-label") ?? ""),
    )) {
    expect(name).not.toContain("`");
    expect(name).not.toContain("echo");
  }
});

test("a collapsed question in an answered batch expands read-only", async ({ page }) => {
  await page.goto("/native-message-spacing");
  const batch = page.getByTestId("answered-batch");
  const strategy = batch.getByRole("group", { name: "Strategy" });
  await expect(strategy).toContainText("Custom answer");
  await expect(batch.getByRole("group", { name: "Window" })).toContainText("Write my own answer");
  await expect(strategy.getByRole("radio")).toHaveCount(0);

  // The question header stays usable when the answer fieldset is disabled.
  const expand = batch.getByRole("button", { name: "Expand Strategy" });
  await expect(expand).toBeEnabled();
  await expand.click();
  await expect(batch.getByRole("button", { name: "Collapse Strategy" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  // The provider's own "Write my own answer" keeps its name; the editor's
  // control takes a distinct one.
  const provided = strategy.getByRole("radio", { name: "Write my own answer" });
  await expect(provided).toHaveCount(1);
  await expect(provided).not.toBeChecked();
  const custom = strategy.getByRole("radio", { name: "Write a different answer" });
  await expect(custom).toBeChecked();
  await expect(custom).toBeDisabled();
  await expect(strategy.getByRole("radio", { name: "First" })).toBeDisabled();
  await expect(
    strategy.getByRole("textbox", { name: "Custom answer for Strategy" }),
  ).toBeDisabled();
});

test("Dismiss skips an incomplete batch and leaves the questions readable", async ({ page }) => {
  await page.goto("/native-message-spacing");
  const batch = page.getByTestId("dismiss-batch");
  await expect(batch.getByRole("button", { name: "Send answers" })).toBeDisabled();
  const dismiss = batch.getByRole("button", { name: "Dismiss" });
  await dismiss.focus();
  await page.keyboard.press("Enter");
  await expect(batch.getByText("Codex questions dismissed")).toBeVisible();
  await expect(batch.getByRole("radio")).toHaveCount(0);
  await expect(batch.getByText("What should the placeholder say?")).toBeHidden();
  await batch.getByText("Codex questions dismissed").click();
  await expect(batch.getByText("What should the placeholder say?")).toBeVisible();
  // The offered choices stay readable after dismissal, as text, not radios.
  await expect(batch.getByText("Main chat only")).toBeVisible();
  await expect(batch.getByText("All chats")).toBeVisible();
  await expect(batch.getByRole("radio")).toHaveCount(0);
});
