import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

const send = (page: Page) => page.getByRole("button", { name: /^(Send message|Add to queue)$/ });
const menu = (page: Page) => page.getByRole("menu", { name: "Send options" });
const sent = (page: Page) => page.getByTestId("native-send-count");
const next = (page: Page) => page.getByTestId("native-send-next-count");
const shot = (page: Page, name: string, project: string) =>
  page.screenshot({
    path: path.resolve(`output/visual-previews/send-menu-${name}-${project}.png`),
    animations: "disabled",
  });

test("a right-click offers the sends and a plain click only sends", async ({ page }, testInfo) => {
  const desktop = testInfo.project.name.startsWith("desktop");
  await page.goto("/native-compose?interrupt&running");
  const input = page.getByRole("textbox", { name: "Send a message" });
  await input.fill("Looks good, go ahead");
  await send(page).click({ button: "right" });
  await expect(menu(page).getByRole("menuitem")).toHaveText([
    "Send",
    // A phone has no such keys, so the menu leaves them out there.
    desktop ? /^Send and go to next(Ctrl\+Enter|⌘↵)$/ : "Send and go to next",
    "Interrupt and send",
  ]);
  await shot(page, "running", testInfo.project.name);
  await menu(page)
    .getByRole("menuitem", { name: /^Send and go to next/ })
    .click();
  await expect(next(page)).toHaveText("1");
  await expect(sent(page)).toHaveText("0");
  await expect(menu(page)).toHaveCount(0);
  await expect(input).toBeFocused();
  await send(page).click();
  await expect(sent(page)).toHaveText("1");
});

test("the menu opens from the keyboard and both sends can be chosen", async ({ page }) => {
  await page.goto("/native-compose");
  for (const [name, presses, result] of [
    ["Send", 0, sent(page)],
    [/^Send and go to next/, 1, next(page)],
  ] as const) {
    await send(page).focus();
    await page.keyboard.press("Shift+F10");
    const item = menu(page).getByRole("menuitem", { name, exact: true });
    // Opened with a key, the first action has focus already.
    await expect(menu(page).getByRole("menuitem").first()).toBeFocused();
    for (let press = 0; press < presses; press += 1) await page.keyboard.press("ArrowDown");
    await expect(item).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(result).toHaveText("1");
    await expect(menu(page)).toHaveCount(0);
    await expect(send(page)).toBeFocused();
  }
});

test("press and hold opens the menu above the finger and sends nothing", async ({
  page,
  browserName,
}, testInfo) => {
  test.skip(!testInfo.project.name.startsWith("mobile"), "touch only");
  test.skip(browserName !== "chromium", "needs CDP touch events");
  await page.goto("/native-compose");
  // As in a tab: the composer is at the bottom of the screen.
  await page.addStyleTag({
    content: '[data-testid="native-compose-fixture"]{position:fixed;bottom:0;left:0;right:0}',
  });
  await page.getByRole("textbox", { name: "Send a message" }).fill("Looks good, go ahead");
  const box = (await send(page).boundingBox())!;
  const finger = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchEnd") =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchStart" ? [finger] : [],
    });

  await touch("touchStart");
  await expect(menu(page)).toBeVisible();
  await touch("touchEnd");
  // The end of the hold neither chooses an action nor closes the menu.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  await expect(menu(page)).toBeVisible();
  await expect(sent(page)).toHaveText("0");
  await expect(next(page)).toHaveText("0");
  const placed = (await menu(page).boundingBox())!;
  expect(placed.y + placed.height).toBeLessThanOrEqual(box.y);
  await shot(page, "hold", testInfo.project.name);

  await menu(page).getByRole("menuitem", { name: "Send and go to next" }).tap();
  await expect(next(page)).toHaveText("1");
  await expect(sent(page)).toHaveText("0");
  await send(page).tap();
  await expect(sent(page)).toHaveText("1");
});
