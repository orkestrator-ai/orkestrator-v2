import { expect, test } from "@playwright/test";

const postEndpoint = "**/fixture/linear-comment-post";

test("a Linear comment keeps focus and can be retried with the keyboard", async ({ page }) => {
  const firstReply = Promise.withResolvers<void>();
  let attempts = 0;
  await page.route(postEndpoint, async (route) => {
    attempts++;
    if (attempts === 1) {
      await firstReply.promise;
      await route.fulfill({ status: 503, body: "Could not post this comment. Try again." });
    } else {
      await route.fulfill({ status: 201 });
    }
  });

  await page.goto("/linear-comment");
  await page.getByText("Update the help page", { exact: true }).click();
  const composer = page.getByRole("textbox", { name: "Add Linear comment" });
  const button = page.getByRole("button", { name: "Comment", exact: true });
  await expect(button).toBeDisabled();
  await expect(composer).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
  await composer.fill("First line");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("Second line");
  const draft = "First line\nSecond line";
  await expect(composer).toHaveValue(draft);
  expect(attempts).toBe(0);

  const firstRequest = page.waitForRequest(postEndpoint);
  try {
    await page.keyboard.press("Meta+Enter");
    expect((await firstRequest).postDataJSON()).toEqual({
      issueId: "issue-1",
      projectId: "project-1",
      body: draft,
    });
    await expect(composer).toBeFocused();
    await expect(composer).not.toBeEditable();
    await expect(button).toBeDisabled();
    await page.keyboard.press("Control+Enter");
    await expect(composer).toHaveValue(draft);
  } finally {
    firstReply.resolve();
  }

  await expect(page.getByText("Could not post this comment. Try again.")).toBeVisible();
  await expect(composer).toBeFocused();
  await expect(composer).toBeEditable();
  await expect(composer).toHaveValue(draft);
  expect(attempts).toBe(1);

  const retryRequest = page.waitForRequest(postEndpoint);
  await page.keyboard.press("Control+Enter");
  expect((await retryRequest).postDataJSON().body).toBe(draft);
  await expect(composer).toHaveValue("");
  await expect(composer).toBeFocused();
  await expect(button).toBeDisabled();
  await expect(page.getByText("First line Second line")).toBeVisible();
  expect(attempts).toBe(2);

  await page.reload();
  await page.getByText("Update the help page", { exact: true }).click();
  await expect(page.getByText("First line Second line")).toBeVisible();
  await expect(composer).toHaveValue("");
});
