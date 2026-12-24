import { expect, test, type Page } from "@playwright/test";
import {
  REACHABILITY_DIALOG,
  STARTUP_DIALOG_BUTTONS,
} from "./agent-testing/electron-startup-dialogs";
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
      <ul id="environments" hidden><li><button id="entry">demo-environment</button></li></ul>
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

/** Opens a real startup modal now or on the next expand click. */
async function openStartupModal(
  page: Page,
  label: string,
  options: { onExpand?: boolean; title?: string } = {},
) {
  await page.evaluate(
    ({ label, onExpand, title }) => {
      const open = () => {
        const sidebar = document.getElementById("sidebar")!;
        const dialog = document.createElement("dialog");
        if (title) {
          dialog.setAttribute("aria-labelledby", "startup-title");
          const heading = document.createElement("h2");
          heading.id = "startup-title";
          heading.textContent = title;
          const otherClose = document.createElement("button");
          otherClose.textContent = label;
          otherClose.addEventListener("click", () => (dialog.dataset.wrongClose = "true"));
          dialog.append(heading, otherClose);
        }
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
      };
      if (onExpand)
        document.getElementById("toggle")!.addEventListener("click", open, { once: true });
      else open();
    },
    { label, ...options },
  );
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
  // Outside the shared list, or the helper would close it without the option.
  const label = "Continue without Codex";
  expect(STARTUP_DIALOG_BUTTONS).not.toContain(label);
  const sidebar = await showSidebar(page);
  await openStartupModal(page, label);
  await expandProjectUntilVisible(sidebar.expand, sidebar.entry, {
    timeout: 20_000,
    attemptTimeout: 1_000,
    extraStartupDialogButtons: [label],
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

test("a startup modal that arrives during expansion cannot block the text-located entry", async ({
  page,
}) => {
  const sidebar = await showSidebar(page);
  await openStartupModal(page, "Continue without GitHub CLI", { onExpand: true });
  await expandProjectUntilVisible(sidebar.expand, sidebar.entry, { timeout: 5_000 });
  await sidebar.entry.click({ timeout: 1_000 });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await sidebar.clicks()).toBe("1");
});

test("a startup modal that opens at the target click is dismissed before retrying selection", async ({
  page,
}) => {
  const sidebar = await showSidebar(page);
  await sidebar.entry.evaluate((entry) => {
    entry.addEventListener("click", () => entry.setAttribute("data-selected", "true"));
  });
  let attempts = 0;
  let blockedClick = false;
  await expandProjectUntilVisible(sidebar.expand, sidebar.entry, {
    timeout: 5_000,
    clickTarget: async (remainingTimeout) => {
      if (++attempts === 1) await openStartupModal(page, "Continue without GitHub CLI");
      try {
        await sidebar.entry.click({ timeout: remainingTimeout(500) });
      } catch (error) {
        blockedClick = true;
        throw error;
      }
    },
  });
  expect(blockedClick).toBe(true);
  expect(attempts).toBe(2);
  await expect(sidebar.entry).toHaveAttribute("data-selected", "true");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await sidebar.clicks()).toBe("1");
});

test("a Collapse target recovers from a late reachability dialog and reports its title once", async ({
  page,
}) => {
  const sidebar = await showSidebar(page);
  await openStartupModal(page, "Close", { onExpand: true, title: REACHABILITY_DIALOG });
  const dismissed: string[] = [];
  await expandProjectUntilVisible(sidebar.expand, sidebar.collapse, {
    timeout: 5_000,
    attemptTimeout: 500,
    onStartupDialogDismissed: (title) => dismissed.push(title),
  });
  await expect(sidebar.collapse).toBeVisible();
  expect(dismissed).toEqual([REACHABILITY_DIALOG]);
  expect(await sidebar.clicks()).toBe("1");
});

test("an in-flight expand click cannot toggle the project after the deadline", async ({ page }) => {
  const sidebar = await showSidebar(page);
  const toggle = page.locator("#toggle");
  await toggle.evaluate((element: HTMLButtonElement) => {
    element.hidden = true;
    element.disabled = true;
  });
  // Reveal the disabled toggle when the first attempt starts waiting for the
  // entry. The retry begins its click with only part of the budget left.
  await page.addLocatorHandler(
    page.locator("body"),
    async () => {
      await toggle.evaluate((element: HTMLButtonElement) => (element.hidden = false));
    },
    { times: 1, noWaitAfter: true },
  );

  await expect(
    expandProjectUntilVisible(sidebar.expand, sidebar.entry, {
      timeout: 1_800,
      attemptTimeout: 1_000,
      clickTimeout: 5_000,
    }),
  ).rejects.toThrow("within 1800 ms");
  await expect(sidebar.expand).toBeDisabled();
  await toggle.evaluate((element: HTMLButtonElement) => (element.disabled = false));
  // Keep the page alive after releasing the blocker so a leaked click can land.
  await expect(sidebar.collapse.waitFor({ state: "visible", timeout: 750 })).rejects.toThrow();
  expect(await sidebar.clicks()).toBe("0");
});

test("waiting for a delayed entry consumes the entry click's budget", async ({ page }) => {
  const sidebar = await showSidebar(page, { entryDelayMs: 500 });
  await page.locator("#entry").evaluate((element: HTMLButtonElement) => (element.disabled = true));
  const clickBudgets: number[] = [];
  await expect(
    expandProjectUntilVisible(sidebar.expand, sidebar.entry, {
      timeout: 1_500,
      clickTarget: async (remainingTimeout) => {
        const timeout = remainingTimeout(1_500);
        clickBudgets.push(timeout);
        await sidebar.entry.click({ timeout });
      },
    }),
  ).rejects.toThrow("within 1500 ms");
  expect(clickBudgets).toHaveLength(1);
  expect(clickBudgets[0]!).toBeLessThanOrEqual(1_000);
  expect(await sidebar.clicks()).toBe("1");
});
