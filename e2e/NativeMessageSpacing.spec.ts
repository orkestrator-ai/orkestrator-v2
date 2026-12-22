import { expect, test } from "@playwright/test";

test("user paragraphs have an internal gap and no outer block margins", async ({ page }) => {
  await page.goto("/native-message-spacing");
  const paragraphs = page.getByTestId("two-paragraphs").locator(".prose p");
  await expect(paragraphs).toHaveText(["First paragraph.", "Second paragraph."]);
  await expect(paragraphs.first()).toHaveCSS("margin-top", "0px");
  await expect(paragraphs.last()).toHaveCSS("margin-bottom", "0px");

  const first = (await paragraphs.first().boundingBox())!;
  const second = (await paragraphs.last().boundingBox())!;
  expect(second.y - (first.y + first.height)).toBeGreaterThanOrEqual(8);
});

test("a single user paragraph keeps the bubble compact", async ({ page }) => {
  await page.goto("/native-message-spacing");
  const bubble = page.getByTestId("single-paragraph").locator(".rounded-xl");
  const paragraph = bubble.locator(".prose p");
  await expect(paragraph).toHaveText("Single paragraph.");
  await expect(paragraph).toHaveCSS("margin-top", "0px");
  await expect(paragraph).toHaveCSS("margin-bottom", "0px");

  const dimensions = await bubble.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      height: element.getBoundingClientRect().height,
      chrome:
        parseFloat(style.paddingTop) +
        parseFloat(style.paddingBottom) +
        parseFloat(style.borderTopWidth) +
        parseFloat(style.borderBottomWidth),
    };
  });
  const textHeight = (await paragraph.boundingBox())!.height;
  expect(dimensions.height).toBeCloseTo(textHeight + dimensions.chrome, 1);
});

test("a progress note reads as text outside the collapsed tool activity", async ({ page }) => {
  await page.goto("/native-message-spacing");
  const section = page.getByTestId("progress-note");
  await expect(section.getByText("The warning is a limit on the Coordinator's")).toBeVisible();
  await expect(section.getByText("Note shortened by the provider")).toBeVisible();
});

test("JSON progress notes keep their disclosure when toggled and reloaded", async ({ page }) => {
  await page.goto("/native-message-spacing");
  const note = page.getByTestId("summary-json");
  const label = "Note shortened by the provider";
  const trigger = note.getByRole("button", { name: /JSON payload/ });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(note.getByText(label)).toBeVisible();
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(note.getByText("Raw JSON")).toBeVisible();
  await expect(note.getByText(label)).toBeVisible();
  const original = page.getByTestId("original-json");
  await original.getByRole("button", { name: /JSON payload/ }).click();
  await expect(original.getByText("Raw JSON")).toBeVisible();
  await expect(original.getByText(label)).toHaveCount(0);
  await page.reload();
  await expect(note.getByText(label)).toBeVisible();
});
