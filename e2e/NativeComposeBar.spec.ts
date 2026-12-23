import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "@playwright/test";

test("ArrowUp from a soft-wrapped continuation moves the caret before entering the queue", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/native-compose");
  const input = page.getByRole("textbox", { name: "Send a message" });
  const text = "A paragraph that wraps across several visual lines without any newline. ".repeat(4);
  await input.fill(text);
  // Establish real wrapping, rather than assuming the viewport produced it.
  const before = await input.evaluate((element) => {
    const first = document.createRange();
    first.setStart(element.firstChild!, 0);
    first.setEnd(element.firstChild!, 1);
    const caret = window.getSelection()!.getRangeAt(0);
    return {
      caretTop: caret.getBoundingClientRect().top,
      firstTop: first.getBoundingClientRect().top,
      offset: caret.startOffset,
    };
  });
  expect(before.caretTop).toBeGreaterThan(before.firstTop + 20);
  expect(before.offset).toBe(text.length);
  await page.keyboard.press("ArrowUp");
  await expect(input).toBeFocused();
  expect(await input.evaluate(() => window.getSelection()!.getRangeAt(0).startOffset)).toBeLessThan(
    text.length,
  );
  await input.evaluate((element) => {
    const range = document.createRange();
    range.setStart(element.firstChild!, 4);
    range.collapse(true);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("button", { name: /^Steer queued prompt 1 of 123:/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  expect(await input.evaluate(() => window.getSelection()!.getRangeAt(0).startOffset)).toBe(4);
});

test("non-steerable head actions can be reached and activated by keyboard", async ({ page }) => {
  await page.goto("/native-compose?non-steerable-head");
  const input = page.getByRole("textbox", { name: "Send a message" });
  await input.focus();
  await page.keyboard.press("ArrowUp");
  await expect(
    page.getByRole("button", { name: "Edit queued prompt 1 of 123", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Remove queued prompt 1 of 123", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: /^Steer queued prompt 1 of 122:/ })).toBeFocused();

  await page.goto("/native-compose?non-steerable-head");
  await input.focus();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await expect(input).toContainText("Also run the focused regression");
  const loaded = await input.innerText();
  expect(await input.evaluate(() => window.getSelection()!.getRangeAt(0).startOffset)).toBe(
    loaded.length,
  );
  await page.keyboard.type("!");
  await expect(input).toHaveText(`${loaded}!`);
});

test("external queue changes recover focus without a local queue action", async ({ page }) => {
  await page.goto("/native-compose");
  const input = page.getByRole("textbox", { name: "Send a message" });
  await input.fill("Draft");
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("button", { name: /^Steer queued prompt 1 of 123:/ })).toBeFocused();
  // Simulate external updates without moving focus to the fixture controls.
  await page
    .getByRole("button", { name: "Externally remove head", exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(page.getByRole("button", { name: /^Steer queued prompt 1 of 122:/ })).toBeFocused();
  await page
    .getByRole("button", { name: "Finish turn", exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(
    page.getByRole("button", { name: "Edit queued prompt 1 of 122", exact: true }),
  ).toBeFocused();
  await page
    .getByRole("button", { name: "Drain queue", exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await expect(input).toBeFocused();
  expect(await input.evaluate(() => window.getSelection()!.getRangeAt(0).startOffset)).toBe(5);
});

test("compose gallery restores keyboard focus after Escape and the close button", async ({
  page,
}) => {
  await page.goto("/native-compose?images");
  const opener = page.getByRole("button", { name: "Preview second.svg" });
  for (const close of ["Escape", "close button"]) {
    await opener.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Image preview: second.svg" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("img", { name: "second.svg" })).toBeVisible();
    await expect(dialog.getByRole("status")).toHaveCount(0);
    await page.keyboard.press("ArrowLeft");
    await expect(page.getByRole("dialog", { name: "Image preview: first.svg" })).toBeVisible();
    if (close === "Escape") await page.keyboard.press("Escape");
    else await page.getByRole("button", { name: "Close image preview" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(opener).toBeFocused();
    // Tab past the second thumbnail's remove button and back into the prompt.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    const input = page.getByRole("textbox", { name: "Send a message" });
    await expect(input).toBeFocused();
    await page.keyboard.type("Continue");
    await expect(input).toContainText("Continue");
    await input.fill("");
  }
});

test("queue edit keeps the caret in the composer and the opener names its purpose", async ({
  page,
}) => {
  await page.goto("/native-compose");
  const input = page.getByRole("textbox", { name: "Send a message" });
  await input.focus();
  const strip = page.getByTestId("compose-queue-strip");
  await expect(
    strip.getByRole("button", { name: "View queued prompts (123)", exact: true }),
  ).toBeVisible();
  await strip.getByRole("button", { name: "Edit queued prompt 1 of 123", exact: true }).click();
  await expect(input).toBeFocused();
  await expect(input).toContainText("Also run the focused regression");
  await expect(strip).toContainText("122 queued");
  await expect(strip.getByTestId("compose-queue-item").first()).toContainText("Queued prompt 2");
});

test("arrow keys steer any queued prompt without leaving the keyboard", async ({ page }) => {
  await page.goto("/native-compose");
  const input = page.getByRole("textbox", { name: "Send a message" });
  const strip = page.getByTestId("compose-queue-strip");
  const steer = (position: number, total: number) =>
    strip.getByRole("button", {
      name: new RegExp(`^Steer queued prompt ${position} of ${total}:`),
    });
  await input.focus();
  await page.keyboard.type("Draft line one");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("line two");

  // From the second line ArrowUp moves the caret, not the focus.
  await page.keyboard.press("ArrowUp");
  await expect(input).toBeFocused();
  // Mark where the caret is so its return can be checked exactly.
  await page.keyboard.type("#");
  await page.keyboard.press("ArrowUp");
  await expect(steer(1, 123)).toBeFocused();
  // The next prompt to run is the strip nearest the input, and in view.
  const [inputBox, nextBox] = await Promise.all([input.boundingBox(), steer(1, 123).boundingBox()]);
  expect(nextBox!.y).toBeLessThan(inputBox!.y);
  await expect(steer(1, 123)).toBeInViewport();

  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(steer(3, 123)).toBeFocused();
  await expect(steer(3, 123)).toBeInViewport();
  await page.keyboard.press("ArrowDown");
  await expect(steer(2, 123)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("native-steered")).toHaveText("queued-2");
  // The prompt queued after it takes its place and the focus.
  await expect(steer(2, 122)).toBeFocused();
  await expect(steer(2, 122)).toHaveAccessibleName("Steer queued prompt 2 of 122: Queued prompt 3");

  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  // The draft is untouched and the caret came back where it was.
  const draft = (await input.innerText()).replace(/\s+/g, " ");
  expect(draft).toMatch(/^Draft l.*#.* line two$/);
  await page.keyboard.type("!");
  await expect(input).toContainText("#!");

  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowDown");
  await expect(input).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press(" ");
  await expect(page.getByTestId("native-steered")).toHaveText("queued-2,queued-1");
  await expect(steer(1, 121)).toBeFocused();
});

test("compose controls stay reachable in a narrow viewport", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-chromium", "mobile layout only");
  await page.goto("/native-compose");

  const primary = page.locator('[data-native-compose-controls="primary"]');
  const secondary = page.locator('[data-native-compose-controls="secondary"]');
  // Model, reasoning and speed are one control now, so the picker trigger is
  // what has to survive the narrow layout — there is no separate reasoning or
  // Fast button left to crowd it.
  const picker = primary.getByTitle("Choose model, reasoning, and speed");

  await expect(primary).toBeVisible();
  await expect(secondary).toBeVisible();
  await expect(picker).toBeVisible();

  const geometry = await picker.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const primaryRect = element
      .closest('[data-native-compose-controls="primary"]')!
      .getBoundingClientRect();
    return {
      fullyInsidePrimary:
        rect.left >= primaryRect.left &&
        rect.right <= primaryRect.right &&
        rect.top >= primaryRect.top &&
        rect.bottom <= primaryRect.bottom,
      fullyInsideViewport:
        rect.left >= 0 &&
        rect.right <= window.innerWidth &&
        rect.top >= 0 &&
        rect.bottom <= window.innerHeight,
    };
  });
  expect(geometry).toEqual({
    fullyInsidePrimary: true,
    fullyInsideViewport: true,
  });
  await expect(picker).toHaveAccessibleName(/· High$/);

  await picker.click();
  await page.locator("[data-native-mobile-speed-trigger]").click();
  await page.getByRole("menuitemradio", { name: /^Fast/ }).click();
  await expect(page.getByRole("menuitemradio", { name: /^Fast/ })).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveAccessibleName(/High ⚡/);

  const strip = page.getByTestId("compose-queue-strip");
  const next = strip.getByTestId("compose-queue-item").first();
  await expect(strip).toContainText("123 queued");
  await strip.getByRole("button", { name: /^Steer queued prompt 1 of 123:/ }).click();
  await expect(next).toContainText("Queued prompt 2");
  await expect(strip).toContainText("122 queued");
  await strip.getByRole("button", { name: "Remove queued prompt 1 of 122" }).click();
  await expect(next).toContainText("Queued prompt 3");
  await expect(strip).toContainText("121 queued");
  await strip.getByRole("button", { name: "Edit queued prompt 1 of 121" }).click();
  await expect(page.getByRole("textbox", { name: "Send a message" })).toContainText(
    "Queued prompt 3",
  );
  await expect(next).toContainText("Queued prompt 4");
  await page.getByRole("textbox", { name: "Send a message" }).fill("");
  await strip.getByTitle("View queued prompts").click();
  await expect(page.getByRole("dialog", { name: "Queued prompts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Queued prompts" })).toBeHidden();

  await page.getByRole("button", { name: "Address all" }).click();
  await expect(page.getByTestId("native-send-count")).toHaveText("1");
});

test("authored leading breaks survive input, typing, and deletion", async ({ page }) => {
  await page.goto("/native-compose");
  const input = page.getByRole("textbox", { name: "Send a message" });
  await input.fill("");
  await input.focus();
  await page.keyboard.press("Shift+Enter");
  expect(await input.innerText()).toMatch(/^\n+$/);
  await page.keyboard.type("Leading line");
  expect(await input.innerText()).toMatch(/^\n+Leading line/);
  const caret = await input.evaluate((element) => {
    const selection = window.getSelection()!;
    if (!selection.anchorNode || !element.contains(selection.anchorNode)) return null;
    const range = document.createRange();
    range.selectNodeContents(element);
    range.setEnd(selection.anchorNode, selection.anchorOffset);
    return { offset: range.toString().length, length: element.textContent!.length };
  });
  expect(caret).not.toBeNull();
  expect(caret!.offset).toBe(caret!.length);
  await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
  await page.keyboard.press("Backspace");
  await expect(input).toBeEmpty();
  await expect(page.locator("[data-native-compose-placeholder]")).toBeVisible();
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test(`queued attachments show as a chip, never as path markup (${viewport.width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto("/native-compose?attachment-queue&running");
    const strip = page.getByTestId("compose-queue-strip");
    await expect(strip).toContainText("3 queued");
    await expect(strip).not.toContainText("orkestrator-attachment-paths");
    await expect(strip).not.toContainText("/workspace/");

    const shot = strip.locator('[data-queued-prompt-id="queued-shot"]');
    await expect(shot).toContainText("Match the header spacing in this screenshot");
    await expect(shot.getByTestId("compose-queue-item-attachments")).toHaveText(
      "header-spacing.png",
    );
    await expect(shot.getByTestId("compose-queue-item-note")).toHaveText(
      "Steering sends the attachment as a workspace file path.",
    );
    // The chip stays inside the row rather than pushing the actions out.
    const rowBox = (await shot.boundingBox())!;
    const chipBox = (await shot.getByTestId("compose-queue-item-attachments").boundingBox())!;
    expect(chipBox.x + chipBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);

    const notes = strip.locator('[data-queued-prompt-id="queued-notes"]');
    await expect(notes.getByRole("button", { name: /^Steer queued prompt/ })).toHaveCount(0);
    await expect(notes.getByTestId("compose-queue-item-note")).toHaveText(
      "Steering carries text only, so this is sent with its attachments when the turn ends.",
    );

    const previewDir = path.resolve("output/visual-previews");
    await mkdir(previewDir, { recursive: true });
    await page.screenshot({
      path: path.join(
        previewDir,
        `queued-attachment-verified-${viewport.width}-${test.info().project.name}.png`,
      ),
      fullPage: true,
    });
    await shot
      .getByRole("button", {
        name: "Steer queued prompt 1 of 3: Match the header spacing in this screenshot",
      })
      .click();
    await expect(page.getByTestId("native-steered")).toHaveText("queued-shot");
    const transcript = page.getByRole("region", { name: "Steered messages" });
    const assertDelivered = async () => {
      await expect(transcript).toContainText("Match the header spacing in this screenshot");
      await expect(
        transcript.getByRole("button", { name: /^Open full image: header-spacing.png/ }),
      ).toHaveCount(1);
      await expect(transcript).not.toContainText("orkestrator-attachment-paths");
      await expect(transcript).not.toContainText("/workspace/");
      await expect(strip.locator('[data-queued-prompt-id="queued-shot"]')).toHaveCount(0);
    };
    await assertDelivered();
    await page.reload();
    await assertDelivered();
    await page.screenshot({
      path: path.join(
        previewDir,
        `steered-attachment-reloaded-${viewport.width}-${test.info().project.name}.png`,
      ),
      fullPage: true,
    });
  });
}

for (const width of [1280, 390]) {
  test(`Interrupt and send sits beside Steer and Send at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/native-compose?interrupt&running");
    const waiting = page.getByRole("list", { name: "Messages waiting to be read" });
    await expect(waiting).toContainText("Waiting for Claude's current step");
    await expect(page.getByText("2 queued", { exact: true })).toBeVisible();

    const draftAction = page.getByRole("button", { name: "Interrupt and send", exact: true });
    await expect(draftAction).toHaveCount(0);
    await page.getByRole("textbox", { name: "Send a message" }).fill("Stop, use bun");
    await draftAction.click();

    const row = page.getByRole("button", { name: /^Interrupt and send queued prompt 1 of 2/ });
    // Every row action stays inside the strip at a phone's width.
    const strip = (await page.getByTestId("compose-queue-strip").boundingBox())!;
    const remove = (await page
      .getByRole("button", { name: "Remove queued prompt 1 of 2", exact: true })
      .boundingBox())!;
    expect(remove.x + remove.width).toBeLessThanOrEqual(strip.x + strip.width);
    await row.click();
    await expect(page.getByTestId("native-interrupted")).toHaveText("draft,queued-schema");
    await expect(page.getByTestId("native-steered")).toHaveText("");
  });
}

for (const width of [1280, 390]) {
  test(`a waiting message has its own Interrupt and send at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/native-compose?interrupt&running");
    const previewDir = path.resolve("output/visual-previews");
    await mkdir(previewDir, { recursive: true });
    const strip = page.getByTestId("compose-queue-strip");
    const screenshot = (state: string) =>
      page.screenshot({
        path: path.join(
          previewDir,
          `waiting-interrupt-${state}-${width}-${test.info().project.name}.png`,
        ),
      });
    const first = page.getByRole("button", {
      name: "Interrupt and send waiting message 1 of 2: Check the staging logs before you change anything else",
      exact: true,
    });
    await expect(first).toBeVisible();
    // Words on a desktop; the icon alone, with room for a finger, on a phone.
    await expect(first.getByText("Interrupt and send")).toBeVisible({ visible: width > 640 });
    const box = (await first.boundingBox())!;
    const bounds = (await strip.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    if (width < 640) {
      expect(box.width).toBeGreaterThanOrEqual(40);
      expect(box.height).toBeGreaterThanOrEqual(40);
    }
    await screenshot("offered");

    // With the keyboard: reached by Tab, pressed with Enter. The message leaves
    // once it is read, and focus goes to the one after it.
    const second = page.getByRole("button", { name: /then compare them with production$/i });
    await first.focus();
    await page.keyboard.press("Tab");
    await expect(second).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(first).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("native-interrupted")).toHaveText("steer-waiting");
    await expect(page.getByTestId("compose-waiting-message")).toHaveCount(1);
    await expect(second).toBeFocused();

    // An interrupt that is not confirmed keeps the message, with the reason in full.
    await page.keyboard.press("Enter");
    const problem = page.getByTestId("compose-waiting-message-problem");
    await expect(problem).toContainText("still waiting for its current step");
    expect(await problem.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(second).toBeFocused();
    await screenshot("unconfirmed");

    await page.getByRole("button", { name: "Finish turn" }).click();
    await expect(second).toHaveCount(0);
    await expect(page.getByTestId("compose-waiting-message")).toHaveCount(1);
  });
}

for (const width of [1280, 390]) {
  test(`a message withdrawn for another one has no interrupt at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/native-compose?interrupt&running&returning");
    const rows = page.getByTestId("compose-waiting-message");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("Goes back to the queue");
    await expect(rows.first().getByRole("button")).toHaveCount(0);
    await expect(rows.last().getByRole("button")).toHaveCount(1);
    const previewDir = path.resolve("output/visual-previews");
    await mkdir(previewDir, { recursive: true });
    await page.screenshot({
      path: path.join(
        previewDir,
        `waiting-interrupt-returning-${width}-${test.info().project.name}.png`,
      ),
    });
  });
}
