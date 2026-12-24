import { expect, test } from "@playwright/test";
import path from "node:path";
import { COORDINATOR_COMPOSER_PLACEHOLDER } from "../apps/web/src/components/projects/CoordinatorPanelNotices";

test("short panes keep onboarding, starter and sending reachable", async ({ page }, testInfo) => {
  await page.setViewportSize({
    width: testInfo.project.name === "mobile-chromium" ? 390 : 1024,
    height: 360,
  });
  await page.goto("/coordinator-explanations");
  const dismiss = page.getByRole("button", { name: "Dismiss how the Coordinator works" });
  await dismiss.scrollIntoViewIfNeeded();
  await expect(dismiss).toBeInViewport();
  await page.getByRole("button", { name: "Explain this project", exact: true }).click();
  const send = page.getByRole("button", { name: /Send message/ });
  await send.scrollIntoViewIfNeeded();
  await expect(send).toBeInViewport();
  await page.screenshot({
    path: path.resolve(`output/visual-previews/c10-short-after-${testInfo.project.name}.png`),
  });
  await send.click();
  await expect(page.getByText("Message sent", { exact: true })).toBeVisible();
  await dismiss.click();
  await expect(page.getByRole("region", { name: "How the Coordinator works" })).toHaveCount(0);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator("[data-coordinator-intro-card]")).toHaveCount(0);
});

test("toolbar fits and the picker shows the tier only above the provider icons", async ({
  page,
}, testInfo) => {
  await page.goto("/coordinator-explanations");
  const help = page.getByRole("button", { name: "How the Coordinator works", exact: true });
  await expect(help).toBeInViewport({ timeout: 15_000 });
  // On a phone the badge's content is in the "?" menu instead of the row.
  const mobile = testInfo.project.name === "mobile-chromium";
  const pill = page.locator("[data-coordinator-tier-pill='enforced']");
  if (mobile) await expect(pill).toHaveCount(0);
  else await expect(pill).toBeInViewport();
  await expect(page.getByRole("button", { name: "Refresh repository status" })).toBeInViewport();
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeInViewport();
  await help.click();
  await expect(page.locator("[data-coordinator-intro-menu]")).toBeVisible();
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole("button", { name: "Fixture model", exact: true }).click();
  const platforms = page.getByRole("group", { name: "Agent platforms", exact: true });
  await expect(platforms).toBeInViewport();
  await expect(platforms).not.toContainText("Read-only");
  const tier = page.getByRole("note").locator("[data-native-platform-badge]");
  await expect(tier).toHaveText("Read-only · Enforced");
  // A badged platform with a caveat keeps its amber dot; one without a caveat has none.
  const marker = "[data-platform-caveat-marker]";
  await expect(
    platforms.getByRole("button", { name: /^cursor models/ }).locator(marker),
  ).toBeVisible();
  await expect(
    platforms.getByRole("button", { name: /^codex models/ }).locator(marker),
  ).toHaveCount(0);
  await page.screenshot({
    path: path.resolve(`output/visual-previews/c10-picker-after-${testInfo.project.name}.png`),
  });
  for (const [platform, label] of [
    ["cursor", "Provider-configured"],
    ["pi", "Advisory"],
  ]) {
    const button = platforms.getByRole("button", {
      name: `${platform} models, Read-only · ${label}`,
    });
    await expect(button).toBeInViewport();
    await button.click();
    await expect(tier).toHaveText(`Read-only · ${label}`);
    await expect(tier).toBeInViewport();
  }
});

test("a phone keeps the whole toolbar on one line, with the badge's content behind the ?", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile-chromium", "phone layout");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const git of ["up-to-date", "crowded"]) {
      await page.goto(`/coordinator-explanations?git=${git}`);
      const help = page.getByRole("button", { name: "How the Coordinator works", exact: true });
      const summary = page.locator("[data-coordinator-git-summary]");
      const items = [
        help,
        page.getByRole("button", { name: "Refresh repository status" }),
        page.getByRole("combobox"),
        summary,
        ...(git === "crowded" ? [page.getByRole("button", { name: "Sync", exact: true })] : []),
        page.getByRole("button", { name: "Pause", exact: true }),
      ];
      await expect(help).toBeVisible();
      // Left to right in this order, none overlapping, all on one line and on screen.
      let right = 0;
      const middles: number[] = [];
      for (const item of items) {
        const box = (await item.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(right);
        right = box.x + box.width;
        middles.push(box.y + box.height / 2);
      }
      expect(right).toBeLessThanOrEqual(width);
      expect(Math.max(...middles) - Math.min(...middles)).toBeLessThanOrEqual(1);
      // The status keeps its whole icon and room for an ellipsis; a short one is never cut.
      const text = summary.getByText(git === "crowded" ? "128 commits behind" : "Up to date", {
        exact: true,
      });
      await expect(text).toBeVisible();
      const summaryBox = (await summary.boundingBox())!;
      const icon = (await summary.locator("svg").boundingBox())!;
      const textBox = (await text.boundingBox())!;
      expect(icon.width).toBeGreaterThanOrEqual(14);
      expect(icon.x).toBeGreaterThanOrEqual(summaryBox.x);
      expect(textBox.x).toBeGreaterThanOrEqual(icon.x + icon.width);
      expect(textBox.width).toBeGreaterThanOrEqual(12);
      expect(textBox.x + textBox.width).toBeLessThanOrEqual(summaryBox.x + summaryBox.width + 0.5);
      if (git === "up-to-date") {
        expect(await text.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      }
      await page.screenshot({
        path: path.resolve(`output/visual-previews/coordinator-toolbar-status-${git}-${width}.png`),
      });
    }
    await page.getByRole("button", { name: "How the Coordinator works", exact: true }).click();
    const menu = page.locator("[data-coordinator-intro-menu]");
    await expect(menu).toContainText("read-only protection is enforced");
    await expect(menu).toContainText("much-too-long-for-a-phone: 128 commits behind");
    await expect(menu).toContainText("Side agents are extra read-only chats");
    const box = (await menu.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
});

test("the checkout status is green only when current, and a failed update says why", async ({
  page,
}, testInfo) => {
  const summary = page.locator("[data-coordinator-git-summary]");
  for (const [git, text] of [
    ["up-to-date", "Up to date"],
    ["behind", "59 commits behind"],
    ["update-failed", "59 commits behind"],
    ["no-comparison", "Upstream comparison unavailable"],
  ] as const) {
    await page.goto(`/coordinator-explanations?git=${git}`);
    await expect(summary).toContainText(text);
    await expect(summary.locator("svg")).toHaveCount(git === "no-comparison" ? 0 : 1);
    await expect(summary).toHaveClass(
      git === "up-to-date" ? /text-success/ : /^(?!.*text-success)/,
    );
    const failure = page.getByText("Update failed", { exact: true });
    await expect(failure).toHaveCount(git === "update-failed" ? 1 : 0);
    if (git === "update-failed") {
      await failure.click();
      await expect(page.getByText(/delete the file and try again/)).toBeInViewport();
    }
    await page.screenshot({
      path: path.resolve(
        `output/visual-previews/coordinator-checkout-${git}-${testInfo.project.name}.png`,
      ),
      clip: { x: 0, y: 0, width: page.viewportSize()!.width, height: 200 },
    });
  }
});

test("coordinator placeholder stays above controls and recovers after clearing", async ({
  page,
}, testInfo) => {
  await page.goto("/coordinator-explanations");
  const input = page.getByRole("textbox", { name: COORDINATOR_COMPOSER_PLACEHOLDER });
  const placeholder = page.locator("[data-native-compose-placeholder]");
  const controls = page.locator('[data-native-compose-controls="primary"]');
  await expect(input).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const readGeometry = async () => {
    const placeholderBox = await placeholder.boundingBox();
    const inputBox = await input.boundingBox();
    const controlsBox = await controls.boundingBox();
    expect(placeholderBox).not.toBeNull();
    expect(inputBox).not.toBeNull();
    expect(controlsBox).not.toBeNull();
    // Measure actual rendered bounds, not the classes implementing the layout.
    expect(placeholderBox!.y + placeholderBox!.height).toBeLessThanOrEqual(
      inputBox!.y + inputBox!.height + 1,
    );
    expect(placeholderBox!.y + placeholderBox!.height).toBeLessThanOrEqual(controlsBox!.y);
    expect(placeholderBox!.x).toBeGreaterThanOrEqual(inputBox!.x);
    expect(placeholderBox!.x + placeholderBox!.width).toBeLessThanOrEqual(
      inputBox!.x + inputBox!.width + 1,
    );
    return { input: inputBox!, controls: controlsBox!, placeholder: placeholderBox! };
  };
  const expected =
    testInfo.project.name === "mobile-chromium"
      ? // A first message refuses `!` commands, so the fresh conversation's hint omits them.
        "@ to mention a file"
      : COORDINATOR_COMPOSER_PLACEHOLDER;
  await expect(placeholder).toHaveText(expected);
  await expect(input).toHaveAttribute("aria-placeholder", expected);
  const mobile = testInfo.project.name === "mobile-chromium";
  // A narrow desktop pane still has the long hint. Exercise wrapping and recovery there.
  const constrainPane = async () => {
    if (!mobile)
      await page.addStyleTag({ content: "[data-mentionable-input] { max-width: 300px }" });
  };
  await constrainPane();
  const empty = await readGeometry();
  const lineHeight = await placeholder.evaluate((element) =>
    Number.parseFloat(getComputedStyle(element).lineHeight),
  );
  if (mobile) expect(empty.placeholder.height).toBeLessThan(lineHeight * 2);
  else expect(empty.placeholder.height).toBeGreaterThan(lineHeight * 2);

  await input.focus();
  await page.keyboard.type("Draft");
  await expect(placeholder).toHaveCount(0);
  await expect(input).toHaveText("Draft");
  const draftHeight = (await input.boundingBox())!.height;
  if (mobile) expect(draftHeight).toBe(empty.input.height);
  else expect(draftHeight).toBeLessThan(empty.input.height);
  await input.press("ControlOrMeta+A");
  await input.press("Backspace");
  await expect(placeholder).toHaveText(expected);
  const cleared = await readGeometry();
  expect(Math.abs(cleared.input.height - empty.input.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(cleared.controls.y - empty.controls.y)).toBeLessThanOrEqual(1);

  await page.reload();
  await expect(placeholder).toHaveText(expected);
  await constrainPane();
  const reloaded = await readGeometry();
  expect(Math.abs(reloaded.input.height - empty.input.height)).toBeLessThanOrEqual(1);
  await page.screenshot({
    path: path.resolve(
      `output/visual-previews/coordinator-placeholder-regression-${testInfo.project.name}.png`,
    ),
  });
});
