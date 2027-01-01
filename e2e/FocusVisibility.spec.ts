import { expect, test } from "@playwright/test";
import { holdPageTime } from "./held-time";
import { landFinger } from "./slow-tap";

for (const forcedColors of ["none", "active"] as const) {
  test(`focus remains visible apart from selection (${forcedColors})`, async ({ page }) => {
    await page.emulateMedia({ forcedColors });
    await page.goto("/focus-visibility");
    await page.addStyleTag({ content: "* { transition: none !important; }" });
    await page.keyboard.press("Tab");
    for (const name of ["unselected", "selected"]) {
      const node = page.getByRole("button", { name: new RegExp(`^${name}`) });
      await node.focus();
      await expect(node).toHaveCSS("outline-style", "solid");
      await expect(node).toHaveCSS("outline-width", "1px");
      await expect(node).toHaveCSS("outline-offset", "-2px");
      expect(await node.evaluate((el) => getComputedStyle(el).outlineColor)).not.toBe(
        "rgba(0, 0, 0, 0)",
      );
    }
    const selected = page.getByRole("radio", { name: "Selected option" });
    await selected.focus();
    await expect(selected).toHaveCSS("outline-style", "solid");
    await expect(selected).toHaveCSS("outline-offset", "-2px");
    const radio = page.getByRole("radio", { name: "Claude", exact: true });
    await radio.focus();
    const label = page.locator(`label[for="${await radio.getAttribute("id")}"]`);
    await expect(label).toHaveCSS("outline-style", "solid");
    await expect(label).toHaveCSS("outline-offset", "-2px");
    for (const name of ["Solid fill", "Annotation fill", "Invalid control"]) {
      const button = page.getByRole("button", { name, exact: true });
      await button.focus();
      await expect(button).toHaveCSS("outline-style", "solid");
      await expect(button).toHaveCSS("outline-offset", name === "Invalid control" ? "-2px" : "2px");
      if (forcedColors === "none") {
        await expect(button).toHaveCSS(
          "outline-color",
          name === "Invalid control" ? "rgb(229, 83, 75)" : "rgb(59, 130, 246)",
        );
      }
    }
  });
}

test("focus token contrasts at least 3:1 with dark surfaces", async ({ page }) => {
  await page.goto("/focus-visibility");
  const ratios = await page.evaluate(() => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    const lum = (color: string) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data).map((v) => {
        const c = v / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
    };
    const css = getComputedStyle(document.documentElement);
    const ring = lum(css.getPropertyValue("--color-ring"));
    return [
      "background",
      "card",
      "elevated",
      "elevated-hover",
      "selected",
      "flow-node",
      "sidebar",
    ].map((surface) => {
      const background = lum(css.getPropertyValue(`--color-${surface}`));
      return (Math.max(ring, background) + 0.05) / (Math.min(ring, background) + 0.05);
    });
  });
  for (const ratio of ratios) expect(ratio).toBeGreaterThanOrEqual(3);
});

test("keyboard focus draws beyond filled checkboxes and inside an unchecked checkbox", async ({
  page,
}) => {
  await page.goto("/focus-visibility");
  await page.getByRole("button", { name: "Annotation fill" }).focus();

  for (const [name, checked, offset] of [
    ["Unchecked", "false", "-2px"],
    ["Checked", "true", "2px"],
    ["Mixed", "mixed", "2px"],
  ] as const) {
    await page.keyboard.press("Tab");
    const checkbox = page.getByRole("checkbox", { name, exact: true });
    await expect(checkbox).toBeFocused();
    await expect(checkbox).toHaveAttribute("aria-checked", checked);
    await expect(checkbox).toHaveCSS("outline-style", "solid");
    await expect(checkbox).toHaveCSS("outline-width", "1px");
    await expect(checkbox).toHaveCSS("outline-offset", offset);
  }
});

test("selected input text uses white on the accessible primary fill", async ({ page }) => {
  await page.goto("/focus-visibility");
  const input = page.getByRole("textbox", { name: "Selection sample" });
  const selection = await input.evaluate((element: HTMLInputElement) => {
    element.focus();
    element.select();
    const style = getComputedStyle(element, "::selection");
    const luminance = (color: string) => {
      const context = document.createElement("canvas").getContext("2d")!;
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, (value) => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
    };
    return {
      text: element.value.slice(element.selectionStart ?? 0, element.selectionEnd ?? 0),
      color: style.color,
      fill: style.backgroundColor,
      contrast: (luminance(style.color) + 0.05) / (luminance(style.backgroundColor) + 0.05),
    };
  });

  expect(selection.text).toBe("Selected text");
  expect(selection.color).toBe("rgb(255, 255, 255)");
  expect(selection.fill).toBe("rgb(37, 99, 235)");
  expect(selection.contrast).toBeGreaterThanOrEqual(4.5);
});

test("Claude approval actions share the same corners and keyboard focus outline", async ({
  page,
}) => {
  await page.goto("/focus-visibility");
  await page.getByRole("textbox", { name: "Selection sample" }).focus();
  const card = page.getByRole("group", { name: "Claude wants to use Read" });
  const allow = card.getByRole("button", { name: "Allow", exact: true });
  const deny = card.getByRole("button", { name: "Deny", exact: true });
  const radius = await allow.evaluate((element) => getComputedStyle(element).borderRadius);
  await expect(deny).toHaveCSS("border-radius", radius);

  for (const button of [allow, deny]) {
    await page.keyboard.press("Tab");
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS("outline-style", "solid");
    await expect(button).toHaveCSS("outline-width", "1px");
    await expect(button).toHaveCSS("outline-offset", "2px");
  }
});

test("selected flow nodes gain a separate focus outline", async ({ page }) => {
  await page.goto("/pipeline-flow");
  const graph = page.getByRole("tablist", { name: "Build pipeline" });
  const selected = graph.locator('[data-flow-node][aria-selected="true"]');
  await expect(selected).toBeVisible();
  await page.keyboard.press("Shift");
  await selected.focus();
  await expect(selected).toHaveCSS("outline-style", "solid");
  await expect(selected).toHaveCSS("outline-offset", "-2px");
  await expect(selected).toHaveCSS("outline-color", "rgb(59, 130, 246)");
  await selected.evaluate((el) => (el as HTMLElement).blur());
  await expect(selected).toHaveCSS("outline-offset", "3px");
});

for (const menu of ["Context", "Dropdown"] as const) {
  test(`${menu} menu Delete keeps the failure foreground on keyboard focus`, async ({ page }) => {
    await page.goto("/focus-visibility");
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
    const { failure, wash } = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.style.color = "var(--color-failure)";
      probe.style.backgroundColor =
        "color-mix(in oklab, var(--color-destructive) 20%, transparent)";
      document.body.append(probe);
      const styles = getComputedStyle(probe);
      const result = { failure: styles.color, wash: styles.backgroundColor };
      probe.remove();
      return result;
    });

    const trigger = page.getByRole("button", { name: `${menu} actions` });
    if (menu === "Context") {
      await trigger.click({ button: "right" });
      await expect(page.getByRole("menu")).toBeFocused();
      await page.keyboard.press("Home");
    } else {
      await trigger.focus();
      await page.keyboard.press("ArrowDown");
    }
    await expect(page.getByRole("menuitem", { name: "Rename" })).toBeFocused();
    const item = page.getByRole("menuitem", { name: "Delete" });
    await expect(item).toHaveCSS("color", failure);
    await expect(item).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");

    await page.keyboard.press("ArrowDown");
    await expect(item).toBeFocused();
    await expect(item).toHaveCSS("color", failure);
    await expect(item.locator("svg")).toHaveCSS("color", failure);
    await expect(item).toHaveCSS("background-color", wash);
  });
}

test("a finger that lifts after a dropdown menu has closed leaves focus on its trigger", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "mobile-chromium", "Touch");
  await page.goto("/focus-visibility");
  const trigger = page.getByRole("button", { name: "Dropdown actions" });
  await trigger.tap();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();

  const liftFinger = await landFinger(page, { x: 5, y: 5 });
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();
  await liftFinger();
  await expect(trigger).toBeFocused();
});

test("a touch outside a dropdown menu closes it even right after the menu appears", async ({
  page,
}, info) => {
  test.skip(info.project.name !== "mobile-chromium", "Touch");
  await page.goto("/focus-visibility");
  const trigger = page.getByRole("button", { name: "Dropdown actions" });
  await expect(trigger).toBeVisible();
  // Browsers handle a waiting touch before a waiting timer. With the page's
  // timers held, nothing the menu puts off can run before the touch lands.
  await holdPageTime(page);
  await trigger.tap();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();

  const liftFinger = await landFinger(page, { x: 5, y: 5 });
  await expect(menu).toBeHidden();
  // Focus returns to the trigger from a timer.
  await page.clock.resume();
  await expect(trigger).toBeFocused();
  await liftFinger();
  await expect(trigger).toBeFocused();
});
