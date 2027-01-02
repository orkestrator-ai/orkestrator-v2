import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * A terminal takes a pasted image only when the paste happens inside it. Every
 * clipboard here is simulated: a paste event built in the page, or the fixture's
 * own desktop clipboard. Nothing reads or writes the machine's.
 */

/** 1x1 opaque PNG. */
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TYPED_PATH = /^\/fixture\/home\/\.orkestrator\/clipboard\/clipboard-\S+\.png $/;

const shell = (page: Page, name: "left" | "right") =>
  page.locator(`[data-terminal-tab-id="${name}-shell"] .xterm`);
const shellInput = (page: Page, name: "left" | "right") =>
  page.locator(`[data-terminal-tab-id="${name}-shell"] .xterm-helper-textarea`);

const record = (page: Page) => page.evaluate(() => window.imagePaste!);
const typed = async (page: Page, tab: string) => (await record(page)).typed[tab] ?? "";
const savedBy = async (page: Page) => (await record(page)).saved.map((entry) => entry.command);

/** Pastes where a browser would: at the focused element. Returns whether the default was left alone. */
async function paste(field: Locator, content: "image" | { text: string }): Promise<boolean> {
  await expect(field).toBeFocused();
  return field.evaluate(
    (element, { png, content }) => {
      const clipboardData = new DataTransfer();
      if (content === "image") {
        const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
        clipboardData.items.add(new File([bytes], "shot.png", { type: "image/png" }));
      } else clipboardData.setData("text/plain", content.text);
      return element.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    },
    { png: PNG, content },
  );
}

/**
 * Types a key into a terminal and waits for it to arrive, so the shell is known
 * to be connected and its input empty of anything else, then clears the record.
 */
async function settle(page: Page, tab: string, input: Locator) {
  await input.focus();
  await expect(async () => {
    await page.keyboard.type("x");
    expect(await typed(page, tab)).toContain("x");
  }).toPass();
  await page.evaluate((id) => {
    window.imagePaste!.typed[id] = "";
  }, tab);
}

/**
 * Proves nothing else was coming: a paste in the shell itself does arrive, and
 * is the only text there. A shell that took the earlier paste holds two paths.
 */
async function expectOnlyOwnPaste(page: Page, tab: string, input: Locator) {
  await input.focus();
  await paste(input, "image");
  await expect.poll(() => typed(page, tab)).toMatch(TYPED_PATH);
}

// Side-by-side panes and the Coordinator over Home are the desktop layout.
test.beforeEach(({ page: _page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop-chromium", "desktop layout only");
});

test.describe("terminals on a project's Home", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/terminal-image-paste");
    await settle(page, "right-shell", shellInput(page, "right"));
    await shell(page, "left").click();
    await settle(page, "left-shell", shellInput(page, "left"));
  });

  test("an image pasted into the Coordinator chat reaches only the chat", async ({ page }) => {
    await page.getByRole("button", { name: "Coordinator" }).click();
    const composer = page.getByRole("textbox", { name: /coordinator|what.*done/i });
    await composer.click();
    await paste(composer, "image");

    await expect(page.getByRole("img", { name: /^clipboard-.*\.png$/ })).toBeVisible();
    expect(await savedBy(page)).toEqual(["write_coordinator_attachment"]);
    expect(await typed(page, "left-shell")).toBe("");

    await page.getByRole("button", { name: "Home" }).click();
    await expectOnlyOwnPaste(page, "left-shell", shellInput(page, "left"));
    expect(await savedBy(page)).toEqual(["write_coordinator_attachment", "write_local_file"]);
  });

  test("an image pasted into another text field reaches no terminal", async ({ page }) => {
    const field = page.getByRole("textbox", { name: "Other field" });
    await field.click();
    expect(await paste(field, "image")).toBe(true);
    await expect(field).toBeFocused();

    await expectOnlyOwnPaste(page, "left-shell", shellInput(page, "left"));
    expect(await savedBy(page)).toEqual(["write_local_file"]);
    expect(await typed(page, "right-shell")).toBe("");
  });

  test("of two terminals side by side only the one pasted into gets the path", async ({ page }) => {
    // Focus alone moves here: the left pane stays the active one.
    const right = shellInput(page, "right");
    await right.focus();
    expect(await paste(right, "image")).toBe(false);
    await expect.poll(() => typed(page, "right-shell")).toMatch(TYPED_PATH);
    expect(await typed(page, "left-shell")).toBe("");

    await shell(page, "left").click();
    await paste(shellInput(page, "left"), "image");
    await expect.poll(() => typed(page, "left-shell")).toMatch(TYPED_PATH);
    expect(await typed(page, "right-shell")).toMatch(TYPED_PATH);
    expect(await savedBy(page)).toEqual(["write_local_file", "write_local_file"]);
  });

  test("the terminal's shortcut and its menu's Paste type the image's path", async ({ page }) => {
    await page.evaluate((png) => {
      window.imagePaste!.clipboard.image = `data:image/png;base64,${png}`;
    }, PNG);
    await page.keyboard.press("Control+v");
    await expect.poll(() => typed(page, "left-shell")).toMatch(TYPED_PATH);

    await shell(page, "right").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Paste", exact: true }).click();
    await expect.poll(() => typed(page, "right-shell")).toMatch(TYPED_PATH);
    expect(await typed(page, "left-shell")).toMatch(TYPED_PATH);
    expect(await savedBy(page)).toEqual(["write_local_file", "write_local_file"]);
  });

  test("pasted text goes where it is pasted, as before", async ({ page }) => {
    await paste(shellInput(page, "left"), { text: "echo event" });
    await expect.poll(() => typed(page, "left-shell")).toBe("echo event");
    await page.evaluate(() => {
      window.imagePaste!.clipboard.text = " && echo key";
    });
    await page.keyboard.press("Control+v");
    await expect.poll(() => typed(page, "left-shell")).toBe("echo event && echo key");

    const field = page.getByRole("textbox", { name: "Other field" });
    await field.click();
    expect(await paste(field, { text: "elsewhere" })).toBe(true);
    expect(await typed(page, "left-shell")).toBe("echo event && echo key");
    expect(await typed(page, "right-shell")).toBe("");
    expect(await savedBy(page)).toEqual([]);
  });

  test("the compose bar and the search box keep their own pastes", async ({ page }) => {
    await shell(page, "left").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Find", exact: true }).click();
    const find = page.getByRole("textbox", { name: "Find in terminal" });
    expect(await paste(find, "image")).toBe(true);
    await expect(find).toBeFocused();
    await page.keyboard.press("Escape");

    await shell(page, "left").click();
    await page.keyboard.press("Control+i");
    const composer = page.locator("[data-compose-bar] textarea");
    await paste(composer, "image");
    await expect(page.locator("[data-compose-bar] img")).toBeVisible();
    expect(await savedBy(page)).toEqual([]);
    expect(await typed(page, "left-shell")).toBe("");
  });
});

test("Claude's interactive terminal takes only the image pasted into it", async ({ page }) => {
  await page.goto("/terminal-image-paste?tmux");
  const input = page.locator(".xterm-helper-textarea");
  await settle(page, "tmux", input);
  const field = page.getByRole("textbox", { name: "Other field" });
  await field.click();
  expect(await paste(field, "image")).toBe(true);

  await expectOnlyOwnPaste(page, "tmux", input);
  expect(await savedBy(page)).toEqual(["write_local_file"]);
});
