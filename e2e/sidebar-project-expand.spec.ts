import { expect, test, type Page } from "@playwright/test";
import { expandProjectUntilVisible } from "./agent-testing/sidebar-project";

/**
 * `expandProjectUntilVisible` against a stand-in sidebar in Chromium. The
 * project toggle is named like the app's (`Expand project …` while collapsed,
 * `Collapse project …` while expanded) and counts its clicks. A startup modal
 * is a real modal `<dialog>` that also marks the sidebar `aria-hidden`, as
 * Radix does, so it hides the toggle from role queries and takes pointer
 * clicks, just as the startup dialogs do in the app (flake 1320).
 */
async function showSidebar(page: Page, options: { entryDelayMs?: number } = {}) {
  await page.setContent(`
    <nav id="sidebar">
      <button id="toggle" aria-label="Expand project demo" data-clicks="0">demo</button>
      <ul id="environments" hidden><li>demo-environment</li></ul>
    </nav>
  `);
  await page.evaluate((entryDelayMs) => {
    const toggle = document.getElementById("toggle")!;
    const environments = document.getElementById("environments")!;
    toggle.addEventListener("click", () => {
      toggle.dataset.clicks = String(Number(toggle.dataset.clicks) + 1);
      const expanding = toggle.getAttribute("aria-label") === "Expand project demo";
      toggle.setAttribute("aria-label", `${expanding ? "Collapse" : "Expand"} project demo`);
      if (!expanding) environments.hidden = true;
      else setTimeout(() => (environments.hidden = false), entryDelayMs);
    });
  }, options.entryDelayMs ?? 0);
  return {
    expand: page.getByRole("button", { name: "Expand project demo", exact: true }),
    collapse: page.getByRole("button", { name: "Collapse project demo", exact: true }),
    entry: page.getByText("demo-environment", { exact: true }),
    clicks: () => page.locator("#toggle").getAttribute("data-clicks"),
  };
}

/** Opens a startup modal whose one button closes it. */
async function openStartupModal(page: Page, label: string) {
  await page.evaluate((label) => {
    const sidebar = document.getElementById("sidebar")!;
    const dialog = document.createElement("dialog");
    const dismiss = document.createElement("button");
    dismiss.textContent = label;
    dismiss.addEventListener("click", () => {
      sidebar.removeAttribute("aria-hidden");
      dialog.close();
      dialog.remove();
    });
    dialog.append(dismiss);
    document.body.append(dialog);
    dialog.showModal();
    sidebar.setAttribute("aria-hidden", "true");
  }, label);
}

test("a modal that a locator handler closes does not leave the project collapsed", async ({
  page,
}) => {
  const sidebar = await showSidebar(page);
  // The spec's ready check passed; then the startup modal opened.
  await expect(sidebar.expand).toBeVisible();
  await openStartupModal(page, "Dismiss test startup dialog");
  // The one-shot check this helper replaces: it reads the hidden toggle as
  // absent, so it skips the expand.
  expect(await sidebar.expand.isVisible()).toBe(false);
  let handled = 0;
  await page.addLocatorHandler(
    page.getByRole("button", { name: "Dismiss test startup dialog", exact: true }),
    async (button) => {
      handled += 1;
      await button.click();
    },
  );
  await expandProjectUntilVisible(sidebar.expand, sidebar.entry, {
    timeout: 20_000,
    attemptTimeout: 1_000,
    dismissStartupDialogs: false,
  });
  expect(handled).toBe(1);
  await expect(sidebar.collapse).toBeVisible();
  expect(await sidebar.clicks()).toBe("1");
});

test("a startup dialog with no locator handler is closed by the helper", async ({ page }) => {
  const sidebar = await showSidebar(page);
  await openStartupModal(page, "Continue without GitHub CLI");
  await expandProjectUntilVisible(sidebar.expand, sidebar.entry, {
    timeout: 20_000,
    attemptTimeout: 1_000,
  });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(sidebar.collapse).toBeVisible();
  expect(await sidebar.clicks()).toBe("1");
});

test("a spec's own startup dialog label is closed when it is passed", async ({ page }) => {
  const sidebar = await showSidebar(page);
  await openStartupModal(page, "Continue without Claude");
  await expandProjectUntilVisible(sidebar.expand, sidebar.entry, {
    timeout: 20_000,
    attemptTimeout: 1_000,
    extraStartupDialogButtons: ["Continue without Claude"],
  });
  await expect(sidebar.collapse).toBeVisible();
});

test("an entry that shows late is waited for without collapsing the project again", async ({
  page,
}) => {
  const sidebar = await showSidebar(page, { entryDelayMs: 2_500 });
  await expandProjectUntilVisible(sidebar.expand, sidebar.entry, {
    timeout: 20_000,
    attemptTimeout: 1_000,
  });
  await expect(sidebar.collapse).toBeVisible();
  expect(await sidebar.clicks()).toBe("1");
});

test("an already expanded project is left alone", async ({ page }) => {
  const sidebar = await showSidebar(page);
  await sidebar.expand.click();
  await expandProjectUntilVisible(sidebar.expand, sidebar.entry, { timeout: 20_000 });
  expect(await sidebar.clicks()).toBe("1");
});

test("a dialog the spec keeps open fails within the budget", async ({ page }) => {
  const sidebar = await showSidebar(page);
  await openStartupModal(page, "Continue without GitHub CLI");
  const started = Date.now();
  await expect(
    expandProjectUntilVisible(sidebar.expand, sidebar.entry, {
      timeout: 2_000,
      attemptTimeout: 500,
      dismissStartupDialogs: false,
    }),
  ).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(10_000);
  await expect(page.getByRole("dialog")).toHaveCount(1);
  expect(await sidebar.clicks()).toBe("0");
});
