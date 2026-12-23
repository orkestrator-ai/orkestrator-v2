import { expect, test, type Page } from "@playwright/test";

const button = (page: Page) => page.getByRole("button", { name: "Keep this computer awake" });
const running = (page: Page) =>
  button(page).evaluate((element) =>
    element
      .getAnimations({ subtree: true })
      .filter((animation) => animation.playState === "running")
      .map((animation) => (animation as CSSAnimation).animationName)
      .sort(),
  );

test("the flame moves only while lit, on the compositor, and is still when unlit", async ({
  page,
}) => {
  await page.goto("/keep-awake");
  await expect(button(page)).toHaveAttribute("aria-pressed", "false");
  expect(await running(page)).toEqual([]);
  await button(page).click();
  await expect(button(page)).toHaveAttribute("aria-pressed", "true");
  expect(await running(page)).toEqual(["keep-awake-core", "keep-awake-flicker"]);
  const animated = await button(page).evaluate((element) => {
    const properties = new Set<string>();
    for (const animation of element.getAnimations({ subtree: true }))
      for (const frame of (animation.effect as KeyframeEffect).getKeyframes())
        for (const name of Object.keys(frame)) properties.add(name);
    for (const timing of ["offset", "computedOffset", "easing", "composite"])
      properties.delete(timing);
    return [...properties].sort();
  });
  expect(animated).toEqual(["opacity", "transform"]);
  await button(page).click();
  await expect(button(page)).toHaveAttribute("aria-pressed", "false");
  expect(await running(page)).toEqual([]);
});

test("reduced motion keeps the flame lit and still", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/keep-awake?on");
  await expect(button(page)).toHaveAttribute("aria-pressed", "true");
  await expect(button(page).locator(".keep-awake-flame-core")).toBeVisible();
  expect(await running(page)).toEqual([]);
});

test("the switch sits between alerts and agent info, and focus explains it on screen", async ({
  page,
}) => {
  await page.goto("/keep-awake");
  const left = async (name: RegExp) => (await page.getByRole("button", { name }).boundingBox())!.x;
  const middle = (await button(page).boundingBox())!.x;
  expect(await left(/^Alerts/)).toBeLessThan(middle);
  expect(await left(/agent information/)).toBeGreaterThan(middle);

  await page.getByRole("button", { name: /^Alerts/ }).focus();
  await page.keyboard.press("Tab");
  await expect(button(page)).toBeFocused();
  const tip = page.locator("[data-slot=tooltip-content]");
  await expect(tip).toBeVisible();
  await expect(tip).toContainText("Closing the lid");
  const box = (await tip.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
});
