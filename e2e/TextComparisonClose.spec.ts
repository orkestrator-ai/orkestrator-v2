import { expect, test, type Page } from "@playwright/test";

/**
 * Closing a text comparison in real Monaco, with its real workers. Monaco
 * reports an unexpected error by throwing it from a timer, so it arrives as a
 * page error.
 */
function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  return errors;
}

/** What the page's own Monaco instance still holds. */
async function openInMonaco(page: Page) {
  return page.evaluate(async () => {
    const monaco = await window.__fixtureModules!["monaco-editor"]();
    return {
      texts: monaco.editor.getModels().length,
      comparisons: monaco.editor.getDiffEditors().length,
    };
  });
}

/** Late errors come from a zero timer or the worker's answer to a comparison. */
async function letLateErrorsArrive(page: Page) {
  await page.evaluate(async () => {
    const monaco = await window.__fixtureModules!["monaco-editor"]();
    // A whole comparison after the closed ones: the worker answers in order.
    const original = monaco.editor.createModel("a", "plaintext");
    const modified = monaco.editor.createModel("b", "plaintext");
    const editor = monaco.editor.createDiffEditor(document.createElement("div"));
    const comparison = editor.createViewModel({ original, modified });
    await comparison.waitForDiff();
    editor.dispose();
    comparison.dispose();
    original.dispose();
    modified.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("a save conflict's comparison closes without an error and frees its texts", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "closing is viewport independent");
  const errors = collectErrors(page);
  await page.goto("/monaco-conflict");
  const comparison = page.getByRole("region", { name: "Conflict comparison" });
  const toggle = page.getByRole("button", { name: "Toggle comparison" });
  const file = page.getByRole("region", { name: "Separate file" }).getByRole("textbox");
  await expect(file).toBeAttached();

  // Closed after the differences were drawn.
  await expect(comparison.locator(".line-insert").first()).toBeAttached();
  await toggle.click();
  await expect(comparison).toHaveCount(0);

  // Closed as soon as the view exists, while the worker still compares.
  for (let round = 0; round < 10; round += 1) {
    await page.evaluate(async () => {
      const button = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Toggle comparison",
      )!;
      const opened = new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          if (!document.querySelector(".monaco-diff-editor .view-lines")) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
      button.click();
      await opened;
      button.click();
    });
    await expect(comparison).toHaveCount(0);
  }

  await letLateErrorsArrive(page);
  expect(errors).toEqual([]);
  // Only the separate file's own text is left.
  expect(await openInMonaco(page)).toEqual({ texts: 1, comparisons: 0 });
});

test("switching between machines' comparisons and closing them logs no error", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "closing is viewport independent");
  const errors = collectErrors(page);
  await page.goto("/file-sync");
  await page.getByRole("button", { name: ".env", exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Sync across machines…" }).click();
  await page.getByRole("checkbox", { name: "Build box" }).click();
  await page.getByRole("checkbox", { name: "Laptop" }).click();
  const preview = page.getByTestId("file-sync-diff-preview");
  for (const machine of ["Build box", "Laptop", "Build box"]) {
    await page.getByRole("button", { name: `Show the differences on ${machine}` }).click();
    await expect(preview).toContainText(`${machine} (now)`);
    await expect(preview.locator(".monaco-diff-editor")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);
  }

  await letLateErrorsArrive(page);
  expect(errors).toEqual([]);
  expect(await openInMonaco(page)).toEqual({ texts: 0, comparisons: 0 });
});
