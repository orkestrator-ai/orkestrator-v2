import { expect, test } from "@playwright/test";

/**
 * "Send and go to next" between two agent tabs that are both on screen. Nothing
 * mounts or appears when the other pane takes over, so only a real browser
 * shows where the next key press goes.
 */
test("typing straight after going to a tab in the other pane lands in that tab", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === "mobile-chromium", "A phone shows one pane at a time");
  await page.goto("/pane-breakpoint?agents");
  const composers = page.getByRole("textbox", { name: "Message Codex" });
  await expect(composers).toHaveCount(2);
  const finished = composers.nth(0);
  const source = composers.nth(1);
  await expect(page.getByText("Transcript message 59.")).toHaveCount(2);

  await source.click();
  await page.keyboard.type("On it");
  await page.keyboard.press("Control+Enter");
  await expect(finished).toBeFocused();
  await page.keyboard.type("Next answer");
  await expect(finished).toHaveText("Next answer");
  await expect(source).toHaveText("");
});
