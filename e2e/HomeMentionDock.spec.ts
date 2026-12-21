import path from "node:path";
import { expect, test, type Locator } from "@playwright/test";

const previews = path.resolve(import.meta.dirname, "../output/visual-previews");

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error("not rendered");
  return bounds;
}

test("the centered home dock gives the directory menu the pane and gives it back", async ({
  page,
}, testInfo) => {
  await page.goto("/home-mention-dock");
  const pane = page.getByTestId("home-pane");
  const dock = page.getByTestId("compose-dock");
  const input = page.getByRole("textbox");
  const closedHeight = (await box(dock)).height;
  const paneBounds = await box(pane);
  expect(closedHeight).toBeLessThan(paneBounds.height);

  await input.click();
  await page.keyboard.type("Ask @");
  const menu = page.getByRole("listbox", {
    name: "Project, environment, file and folder suggestions",
  });
  await expect(menu).toBeVisible();
  // Same-name rows are told apart by sight and by accessible name.
  await expect(
    menu.getByRole("option", { name: "Project Tools on Studio (project a)" }),
  ).toBeVisible();
  await expect(
    menu.getByRole("option", { name: "Project Tools on Studio (project b)" }),
  ).toBeVisible();
  await expect(
    menu.getByRole("option", {
      name: "Environment review in org/game on Alpha (branch main, last known)",
    }),
  ).toHaveText("revieworg/game · Alpha · main · last known");

  // While open, the dock fills the pane (inside its border) so its scrollport
  // does not clip the menu.
  const paneInner = await pane.evaluate((element) => element.clientHeight);
  await expect.poll(async () => Math.round((await box(dock)).height)).toBe(paneInner);
  const menuBounds = await box(menu);
  expect(menuBounds.y).toBeGreaterThanOrEqual(paneBounds.y - 1);
  expect(menuBounds.y + menuBounds.height).toBeLessThanOrEqual(
    paneBounds.y + paneBounds.height + 1,
  );
  await page.screenshot({
    path: path.join(previews, `home-mention-dock-open-${testInfo.project.name}.png`),
  });

  await menu.getByRole("option", { name: /^Environment review/ }).scrollIntoViewIfNeeded();
  await page.screenshot({
    path: path.join(previews, `home-mention-dock-workers-${testInfo.project.name}.png`),
  });

  // The last option is reachable by scrolling the menu, and choosing it closes the menu.
  const last = menu.getByRole("option").last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await last.dispatchEvent("mousedown", { button: 0 });
  await expect(menu).toBeHidden();
  await expect(input.locator("[data-mention]")).toHaveText("@file-11.ts");
  await expect
    .poll(async () => Math.round((await box(dock)).height))
    .toBe(Math.round(closedHeight));
  await page.screenshot({
    path: path.join(previews, `home-mention-dock-closed-${testInfo.project.name}.png`),
  });
});
