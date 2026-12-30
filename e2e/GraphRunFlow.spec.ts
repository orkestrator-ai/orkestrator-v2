import { expect, test } from "@playwright/test";

test("Graph Run retains its view behind another pane and centres a background selection", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 1000 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/graph-run-flow");
  const graph = page.locator("[data-flow-viewport]");
  const level = page.getByTestId("graph-run-zoom-level");
  await expect(graph).toBeVisible();
  const mountedGraph = await graph.elementHandle();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect(level).toHaveText("125%");
  await graph.evaluate((element) => {
    element.scrollLeft = 80;
  });
  await expect.poll(() => graph.evaluate((element) => element.scrollLeft)).toBe(80);
  await page.getByRole("button", { name: "Activate other pane" }).click();
  await expect(graph).toBeHidden();
  await page.getByRole("button", { name: "Activate graph pane" }).click();
  await expect(level).toHaveText("125%");
  await expect.poll(() => graph.evaluate((element) => element.scrollLeft)).toBe(80);
  expect(await graph.evaluate((element, original) => element === original, mountedGraph)).toBe(
    true,
  );

  const target = page
    .getByRole("tablist", { name: "Graph run", includeHidden: true })
    .getByRole("tab", { name: /^consolidate,/, includeHidden: true });
  const inView = () =>
    target.evaluate((element) => {
      const node = element.getBoundingClientRect();
      const viewport = element.closest("[data-flow-viewport]")!.getBoundingClientRect();
      return (
        node.left >= viewport.left &&
        node.right <= viewport.right &&
        node.top >= viewport.top &&
        node.bottom <= viewport.bottom
      );
    });
  await expect.poll(inView).toBe(false);
  const width = await graph.evaluate((element) => element.clientWidth);
  await page.getByRole("button", { name: "Activate other pane" }).click();
  await page.getByRole("button", { name: "Advance graph run" }).click();
  await expect(target).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Activate graph pane" }).click();
  await expect.poll(() => graph.evaluate((element) => element.clientWidth)).toBe(width);
  await expect(level).toHaveText("125%");
  await expect.poll(inView).toBe(true);
});

// WebKit resets a hidden scroller that holds a container query container (#1805).
test("Graph Run keeps its overview scroll position behind another pane", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Short enough that the wide layout overflows too.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
  await page.goto("/graph-run-flow");
  const overview = page.getByTestId("graph-run-overview-scroll");
  await expect(page.locator("[data-flow-viewport]")).toBeVisible();
  const range = await overview.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(range).toBeGreaterThan(100);
  const offset = Math.floor(range / 2);
  await overview.evaluate((element, top) => {
    element.scrollTop = top;
  }, offset);
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(offset);
  await page.getByRole("button", { name: "Activate other pane" }).click();
  await expect(overview).toBeHidden();
  await page.getByRole("button", { name: "Activate graph pane" }).click();
  await expect(overview).toBeVisible();
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(offset);
  // Avoid scrolling the toggle into view before collapse.
  const toggle = page.getByRole("button", { name: "Graph", exact: true });
  await toggle.evaluate((button: HTMLButtonElement) => button.click());
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(offset);
});

test("Graph Run follows a newer snapshot while collapsed and restores keyboard actions", async ({
  page,
}) => {
  await page.goto("/graph-run-flow");
  const toggle = page.getByRole("button", { name: "Graph", exact: true });
  await toggle.press("Enter");
  await expect(page.getByRole("tabpanel", { name: "plan", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Activate other pane" }).click();
  await page.getByRole("button", { name: "Advance graph run" }).click();
  await page.getByRole("button", { name: "Activate graph pane" }).click();
  await expect(page.getByRole("tabpanel", { name: "consolidate", exact: true })).toBeVisible();
  await toggle.press("Enter");
  const selected = page.getByRole("tab", { name: /^consolidate,/ });
  await expect(selected).toHaveAttribute("aria-selected", "true");
  // The reader is on the step. A closing menu gives the focus back to what had
  // it when the menu opened, a task after the menu left the page: were that the
  // Graph button, it would take the focus from the step in the middle of the
  // key press below (flaky case 10586).
  await selected.focus();
  // An untrusted keydown has no browser default. This also covers hosts
  // where Shift+F10 or the ContextMenu key does not generate a native
  // context menu. Either opens the menu at the node's bottom-left corner
  // (the menu may flip to the corner's other side to stay on screen).
  const node = (await selected.boundingBox())!;
  const anchor = { x: node.x, y: node.y + node.height };
  const touches = (start: number, size: number, point: number) =>
    Math.min(Math.abs(start - point), Math.abs(start + size - point));
  for (const key of [
    { key: "F10", shiftKey: true },
    { key: "ContextMenu", shiftKey: false },
  ]) {
    await selected.dispatchEvent("keydown", key);
    await expect(page.getByRole("menuitem", { name: "Restart from here" })).toBeVisible();
    const menu = (await page.getByRole("menu").boundingBox())!;
    expect(touches(menu.x, menu.width, anchor.x), key.key).toBeLessThanOrEqual(2);
    expect(touches(menu.y, menu.height, anchor.y), key.key).toBeLessThanOrEqual(2);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(selected).toBeFocused();
  }
  await selected.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "Restart from here" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(selected).toBeFocused();
});

test("a focused step still opens its menu from the keyboard after an update fails it", async ({
  page,
}) => {
  await page.goto("/graph-run-flow?advanced");
  const step = page.getByRole("tab", { name: /^consolidate,/ });
  await step.focus();
  await expect(step).toBeFocused();
  // Dispatched, so the click does not take the focus: the update arrives by itself.
  await page.getByRole("button", { name: "Fail running step" }).dispatchEvent("click");
  await expect(step).toHaveAttribute("data-flow-state", "failed");
  await expect(step).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "Restart from here" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(step).toBeFocused();
});

test("a reload keeps the pinned step and the overview scroll position", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Short enough that the overview scrolls at either width.
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
  await page.goto("/graph-run-flow?advanced");
  const overview = page.getByTestId("graph-run-overview-scroll");
  const face = (title: string) =>
    page.getByRole("tablist", { name: "Graph run" }).getByRole("tab", {
      name: new RegExp(`^${title},`),
    });
  await expect(face("consolidate")).toHaveAttribute("aria-selected", "true");
  await face("plan").click();
  await expect(face("plan")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel", { name: /^plan/ })).toBeVisible();
  const range = await overview.evaluate((element) => element.scrollHeight - element.clientHeight);
  expect(range).toBeGreaterThan(100);
  const offset = Math.floor(range / 2);
  await overview.evaluate((element, top) => {
    element.scrollTop = top;
  }, offset);
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(offset);

  await page.reload();
  // The pin wins over the running step without selecting it again.
  await expect(face("plan")).toHaveAttribute("aria-selected", "true");
  await expect(face("consolidate")).toHaveAttribute("aria-selected", "false");
  await expect.poll(() => overview.evaluate((element) => element.scrollTop)).toBe(offset);
});
