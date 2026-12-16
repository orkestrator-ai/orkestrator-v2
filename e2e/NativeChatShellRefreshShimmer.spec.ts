import { expect, test, type Page } from "@playwright/test";

test("remounting a cached transcript keeps the visible shimmer until it settles", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop-chromium",
    "desktop coverage is sufficient for remount shimmer timing",
  );
  await page.goto("/native-refresh-shimmer");

  const shell = page.getByTestId("native-refresh-shimmer-shell");
  const transcriptShimmer = shell.getByTestId("session-refresh-shimmer-transcript");
  await expect(transcriptShimmer).toHaveAttribute("data-active", "true");
  await expect(shell.getByText("Refreshing Codex session…")).toBeVisible();
  await expect(shell.getByTestId("session-refresh-shimmer-pinned")).toHaveCount(0);
  await expect(shell.getByText("Cached answer")).toBeVisible();

  await page.getByRole("button", { name: "Settle session" }).click();
  await expect(transcriptShimmer).toHaveAttribute("data-active", "false");
  await expect(shell.getByText("Refreshing Codex session…")).toHaveCount(0);

  await page.getByRole("button", { name: "Remount session" }).click();
  await expect(transcriptShimmer).toHaveAttribute("data-active", "true");
  await expect(shell.getByText("Refreshing Codex session…")).toBeVisible();
  await expect(shell.getByText("Cached answer")).toBeVisible();

  await page.getByRole("button", { name: "Settle session" }).click();
  await expect(transcriptShimmer).toHaveAttribute("data-active", "false");
  await expect(shell.getByText("Refreshing Codex session…")).toHaveCount(0);
});

const shimmerBars = [
  {
    name: "refresh",
    route: "/native-refresh-shimmer",
    bars: (page: Page) =>
      page
        .getByTestId("session-refresh-shimmer-transcript")
        .locator(".session-refresh-shimmer > div"),
  },
  {
    name: "transcript skeleton",
    route: "/native-transcript-skeleton",
    bars: (page: Page) =>
      page.getByTestId("native-transcript-skeleton").locator('[data-slot="skeleton"]'),
  },
] as const;

for (const { name, route, bars } of shimmerBars) {
  test(`the ${name} highlight moves across the bars unless motion is reduced`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference", forcedColors: "none" });
    await page.goto(route);
    const bar = bars(page).first();
    await expect(bar).toBeVisible();
    await expect(bar).toHaveCSS("animation-name", "text-shimmer");
    // A missing CSS variable leaves the named animation running in place.
    const positions = await bar.evaluate((element) => {
      const animation = element.getAnimations()[0]!;
      animation.pause();
      return [0, 450].map((time) => {
        animation.currentTime = time;
        return getComputedStyle(element).backgroundPosition;
      });
    });
    expect(positions[0]).not.toBe(positions[1]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(bar).toHaveCSS("animation-name", "none");
  });

  test(`the ${name} bars hold still in a solid system colour under forced colours`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "no-preference", forcedColors: "active" });
    await page.goto(route);
    const bar = bars(page).first();
    await expect(bar).toBeVisible();
    await expect(bar).toHaveCSS("animation-name", "none");
    await expect(bar).toHaveCSS("background-image", "none");
    await expect(bar).toHaveCSS("forced-color-adjust", "none");
  });
}
