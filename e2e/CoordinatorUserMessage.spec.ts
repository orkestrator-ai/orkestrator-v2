import { expect, test } from "@playwright/test";

const LINK = "https://registry.example.invalid/approve/7f3c2a";

test("a worker's message for the user shows its text and a link, and Dismiss outlasts a reload", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "mobile-chromium";
  if (!mobile) await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/coordinator-user-message");
  // Open at once on a phone too, where the notice would otherwise be a pill.
  const card = page.getByRole("status", { name: "Waiting for you", exact: true });
  await expect(card).toContainText("Approve the package publish");
  await expect(card).toContainText("release-tools");
  const link = card.getByRole("link", { name: LINK });
  await expect(link).toBeInViewport();
  await page.screenshot({
    path: `output/visual-previews/worker-message-for-user-${testInfo.project.name}.png`,
  });

  // Nothing opens by itself; the user's click does.
  expect(await page.evaluate(() => document.body.dataset.opened)).toBeUndefined();
  await link.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("body")).toHaveAttribute("data-opened", LINK);

  await card.getByRole("button", { name: /^Dismiss the message/ }).click();
  await expect(card).toHaveCount(0);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("transcript-column")).toBeVisible();
  await expect(card).toHaveCount(0);
});

test("messages from two machines share the notice, each link with its address", async ({
  page,
}, testInfo) => {
  const mobile = testInfo.project.name === "mobile-chromium";
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1100, height: 800 });
  await page.goto("/coordinator-user-message?several");
  const card = page.getByRole("status", { name: "Waiting for you", exact: true });
  await expect(card.getByRole("article")).toHaveCount(2);
  await expect(card).toContainText("docs-site · Codex 1 on Build box");
  await expect(card).toContainText("(https://registry.example.invalid/login)");
  // The card scrolls inside itself and never past the pane.
  const box = (await card.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  await page.screenshot({
    path: `output/visual-previews/worker-messages-several-${testInfo.project.name}.png`,
  });
});

test("a message that cannot be read says so, and Retry brings it", async ({ page }, testInfo) => {
  await page.goto("/coordinator-user-message?fail");
  const card = page.getByRole("status", { name: "Waiting for you", exact: true });
  await expect(card.getByRole("alert")).toContainText("Could not load the message.");
  await page.screenshot({
    path: `output/visual-previews/worker-message-unreadable-${testInfo.project.name}.png`,
  });
  await page.evaluate(() => (document.body.dataset.answers = "yes"));
  await card.getByRole("button", { name: "Retry" }).click();
  await expect(card.getByRole("link", { name: LINK })).toBeVisible();
});
