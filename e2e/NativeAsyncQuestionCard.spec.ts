import { expect, test } from "@playwright/test";

test("decision text wraps inside the transcript even for an unbroken option", async ({ page }) => {
  await page.goto("/native-message-spacing");
  const column = page.getByTestId("question-column");
  const options = column.getByRole("radio");
  await expect(options).toHaveCount(3);
  await options.first().focus();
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
