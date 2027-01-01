import { expect, test } from "@playwright/test";

for (const width of [390, 1280]) {
  test(`OpenCode's own providers and the default model's reason at ${width}px`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop-chromium", "explicit viewport coverage");
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/global-settings?section=opencode&default-model=opencode-go/beam");

    const go = page.getByRole("listitem", { name: "OpenCode Go", exact: true });
    const rows = page.getByRole("listitem").filter({ hasText: "Not signed in" });
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toHaveAccessibleName("OpenCode");
    await expect(go).toContainText("The default model, opencode-go/beam, needs this provider.");
    await expect(
      page.getByPlaceholder("Search for another provider, e.g. anthropic"),
    ).toBeVisible();
    const signIn = go.getByRole("button", { name: "Sign in", exact: true });
    await expect(signIn).toHaveAccessibleDescription(/needs this provider/);

    // By keyboard, from the warning about the model to the provider's row.
    const link = page.getByRole("button", { name: "Sign in to OpenCode Go" });
    await link.focus();
    await page.keyboard.press("Enter");
    await expect(signIn).toBeFocused();
    await expect(signIn).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(go.getByLabel("OpenCode Go API key")).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    ).toBe(true);
  });
}
