import { expect, test, type Page } from "./browser-test";
import { login, selectEnvironment } from "./container-wiring-support";

async function holdChunk(page: Page, module: string) {
  const url = new RegExp(`/${module}\\.tsx(?:\\?|$)`);
  const release = Promise.withResolvers<void>();
  await page.route(url, async (route) => {
    await release.promise;
    await route.fallback();
  });
  return { url, release: () => release.resolve() };
}

for (const dialog of [
  {
    module: "ReviewLaunchDialog",
    trigger: "Code review",
    loading: "Loading review options…",
    heading: "Configure code review",
  },
  {
    module: "MultiReviewLaunchDialog",
    trigger: "Multi Review",
    shortcut: "Meta+Shift+M",
    loading: "Loading Multi Review options…",
    heading: "Configure Multi Review",
  },
  {
    module: "AgentLaunchDialog",
    // The script configuration shortcut also works while Run commands is
    // disabled (this fixture has no run commands).
    trigger: "Code review",
    shortcut: "Meta+Shift+G",
    loading: "Loading script options…",
    heading: "Configure run script",
  },
]) {
  test(`a cold ${dialog.heading} can be cancelled before its chunk arrives`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const chunk = await holdChunk(page, dialog.module);
    try {
      await login(page, testInfo);
      await selectEnvironment(page, "fixture-local");
      // Connecting the fixture's terminal can focus it. Let that finish
      // before moving focus to the toolbar to start the interaction.
      await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
      const trigger = page.getByRole("button", { name: dialog.trigger, exact: true });
      const open = async () => {
        await trigger.focus();
        if (dialog.shortcut) await page.keyboard.press(dialog.shortcut);
        else await trigger.click({ button: "right" });
      };
      const loading = page.getByRole("status", { name: dialog.loading });
      const heading = page.getByRole("heading", { name: dialog.heading });
      const cancel = page.getByRole("button", { name: "Cancel", exact: true });

      await open();
      // The overlay shows after its delay (plan item 1001). Focus sits on the
      // overlay, not on Cancel, so Enter typed for the dialog cancels nothing.
      await expect(loading).toBeVisible();
      await expect(cancel).not.toBeFocused();
      await page.keyboard.press("Enter");
      await expect(loading).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(loading).toHaveCount(0);
      await expect(trigger).toBeFocused();

      await open();
      await expect(loading).toBeVisible();
      await cancel.click();
      await expect(loading).toHaveCount(0);
      await expect(trigger).toBeFocused();

      const arrived = page.waitForResponse(chunk.url);
      chunk.release();
      await arrived;
      await expect(heading).toHaveCount(0);
      await open();
      await expect(heading).toBeVisible();
    } finally {
      chunk.release();
    }
  });
}

for (const [name, viewport, shortcut] of [
  ["desktop", { width: 1440, height: 900 }, "Meta+k"],
  ["narrow", { width: 390, height: 844 }, "Control+k"],
] as const) {
  test(`the cold palette on a ${name} viewport can be dismissed from the keyboard`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const chunk = await holdChunk(page, "ProjectSearchBar");
    try {
      await login(page, testInfo);
      const trigger = page.getByTestId("project-search-trigger");
      if (name === "narrow" && !(await trigger.isVisible())) {
        await page.getByRole("button", { name: /open sidebar/i }).click();
      }
      await trigger.focus();
      const loading = page.getByRole("status", { name: "Loading search…" });
      const palette = page.getByRole("dialog", { name: "Search projects and environments" });

      for (const dismiss of ["Escape", shortcut]) {
        await page.keyboard.press(shortcut);
        await expect(loading).toBeVisible();
        await page.keyboard.press(dismiss);
        await expect(loading).toHaveCount(0);
        await expect(trigger).toBeFocused();
      }

      const arrived = page.waitForResponse(chunk.url);
      chunk.release();
      await arrived;
      await expect(palette).toHaveCount(0);
      await page.keyboard.press(shortcut);
      await expect(palette).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(palette).toHaveCount(0);
      await expect(trigger).toBeFocused();
    } finally {
      chunk.release();
    }
  });
}

test("renderer vocabulary starts after the first application paint", async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(5000);
    const observer = new MutationObserver(() => {
      if (!document.querySelector("#root > *")) return;
      performance.mark("app-dom-committed");
      observer.disconnect();
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  const vocabularyUrl = /\/log-vocabulary\/renderer\.ts(?:\?|$)/;
  const response = page.waitForResponse(vocabularyUrl);
  await login(page, testInfo);
  expect((await response).ok()).toBe(true);
  const timing = () =>
    page.evaluate((pattern) => {
      const request = performance
        .getEntriesByType("resource")
        .find((entry) => new RegExp(pattern).test(entry.name));
      return {
        requested: request?.startTime,
        committed: performance.getEntriesByName("app-dom-committed")[0]?.startTime,
        painted: performance.getEntriesByName("first-contentful-paint")[0]?.startTime,
      };
    }, vocabularyUrl.source);
  await expect.poll(timing).toEqual({
    requested: expect.any(Number),
    committed: expect.any(Number),
    painted: expect.any(Number),
  });
  const { requested, committed, painted } = await timing();
  expect(requested!).toBeGreaterThan(committed!);
  expect(requested!).toBeGreaterThan(painted!);
});

test("Agent Info keeps its trigger focused when Escape cancels the cold open", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const chunk = await holdChunk(page, "AgentInfoPopover");
  const button = page
    .locator('button[aria-haspopup="dialog"]')
    .and(page.getByRole("button", { name: /agent information/i }));
  const panel = page.getByRole("dialog", { name: "Agent information" });
  try {
    await login(page, testInfo);
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(button).toHaveAttribute("aria-busy", "true");
    await page.keyboard.press("Escape");
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute("aria-expanded", "false");

    const response = page.waitForResponse(chunk.url);
    chunk.release();
    await response;
    await expect(panel).toHaveCount(0);
    await page.keyboard.press("Enter");
    await expect(panel).toBeVisible();
    await expect(button).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  } finally {
    chunk.release();
  }
});

test("a failed Agent Info chunk leaves the narrow workspace usable", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route(/\/AgentInfoPopover\.tsx(?:\?|$)/, (route) => route.fulfill({ status: 503 }));
  await login(page, testInfo);
  const trigger = page.getByRole("button", { name: "Open agent information" });
  const drawer = page.getByRole("dialog", { name: "Projects and environments" });
  const closeDrawer = drawer
    .getByRole("button", { name: "Close projects and environments" })
    .first();
  await expect(drawer).toBeVisible();
  await closeDrawer.click();
  await trigger.click();
  const error = page.getByRole("alert").filter({ hasText: "Could not load agent information." });
  await expect(error).toBeVisible();
  const sidebar = page.getByRole("button", { name: "Open projects and environments" });
  await sidebar.click();
  await expect(drawer).toBeVisible();
  // The drawer covers the title bar. Close it before dismissing the error.
  await closeDrawer.click();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(error).toBeHidden();
  await expect(trigger).toBeFocused();
});
