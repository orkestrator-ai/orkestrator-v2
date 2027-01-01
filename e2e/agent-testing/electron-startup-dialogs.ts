import type { ElectronApplication, Page } from "playwright";

/** Dismisses "GitHub CLI not found". */
export const GITHUB_CLI_DIALOG_BUTTON = "Continue without GitHub CLI";

/**
 * Startup dialogs that can open over the workspace in an isolated Electron
 * profile, by their dismiss buttons.
 * The Electron specs launch with an empty platform selection, so the profile
 * provisions no managed `gh`, and agent-test host tool checks never fall back
 * to PATH (`apps/backend/src/core/host-tools.ts`): "GitHub CLI not found"
 * opens on every start. A window on a `dev:test` profile that has Claude Code
 * but no login gets "Claude Code is not logged in" on every load.
 */
export const STARTUP_DIALOG_BUTTONS = [
  "Continue without Docker",
  GITHUB_CLI_DIALOG_BUTTON,
  "Continue without Claude",
];

/**
 * The backend's boot-time container reachability check opens this modal a few
 * seconds after startup on a host whose firewall drops Docker's traffic to the
 * host. Electron specs launch with the check off (`electronSpecEnvironment`),
 * so this matters only to a spec that turns it on. It hides the rest of the
 * window from role queries whichever step is running, so it is closed through
 * its own Close control, as the browser specs do (`browser-gateway.spec.ts`).
 * Nothing is written to the profile. The Electron specs use local worktree environments, which the
 * notice says are not affected.
 */
export const REACHABILITY_DIALOG = "Docker containers can't reach Orkestrator";

/**
 * Presses the button called `name` whenever it shows in `page`, and reports each
 * press that landed.
 */
export function dismissButtonWhenShown(page: Page, name: string, onDismissed?: () => void): void {
  page
    .addLocatorHandler(page.getByRole("button", { name, exact: true }), async (button) => {
      // The button can leave the role tree between the check that ran this
      // handler and the click: a later modal hides it, or a status refresh
      // re-renders the dialog. An unbounded click then waits for the whole
      // action's timeout and fails it. After this handler resolves,
      // Playwright waits for the button to become hidden; if it remains
      // visible, the triggering action can still time out. That happens when
      // another modal was drawn over this one: its overlay takes every
      // pointer click, so the dialog is then dismissed with a dispatched one.
      await button
        .click({ timeout: 5_000 })
        .catch(() => button.dispatchEvent("click", undefined, { timeout: 1_000 }))
        .then(onDismissed)
        .catch(() => undefined);
    })
    .catch(() => undefined);
}

/** The startup dialogs dismissed in each watched page since its document last loaded. */
const dismissedSinceLoad = new WeakMap<Page, Set<string>>();

/**
 * Close those dialogs whenever one appears in `page`. Each is dismissed for
 * this run only; "Don't remind me again" stays unticked, so nothing is written
 * to the profile. For a page reached over CDP, where there is no
 * `ElectronApplication` to watch for new windows.
 */
export function dismissStartupDialogsOnPage(page: Page): void {
  const dismissed = new Set<string>();
  dismissedSinceLoad.set(page, dismissed);
  page.on("domcontentloaded", () => dismissed.clear());
  for (const name of STARTUP_DIALOG_BUTTONS) {
    dismissButtonWhenShown(page, name, () => dismissed.add(name));
  }
  const reachability = page.getByRole("dialog", { name: REACHABILITY_DIALOG, exact: true });
  page
    .addLocatorHandler(reachability, (dialog) =>
      dialog.getByRole("button", { name: "Close", exact: true }).last().click(),
    )
    .catch(() => undefined);
}

/**
 * Close those dialogs whenever one appears in any window of `app`, including
 * windows opened later (`dismissStartupDialogsOnPage`).
 */
export function dismissStartupDialogs(app: ElectronApplication): void {
  for (const page of app.windows()) dismissStartupDialogsOnPage(page);
  app.on("window", dismissStartupDialogsOnPage);
}

/**
 * Waits until "GitHub CLI not found" has opened in `page`, or returns at once
 * when it was already dismissed since the page loaded. It opens when its
 * host-tool check finishes, on top of whatever the spec has open by then, and
 * takes the next raw key press or hover: the handlers above run only for
 * locator actions and assertions (flakes 2390 and 9815).
 *
 * The wait runs in the page, so the dismiss handler does not race it. Follow it
 * with a web-first assertion that the dialog is gone; that assertion is what
 * runs the handler. A dialog that never opens is not a failure here.
 */
export async function waitForGitHubCliDialog(page: Page): Promise<void> {
  if (dismissedSinceLoad.get(page)?.has(GITHUB_CLI_DIALOG_BUTTON)) return;
  await page
    .waitForFunction(
      (name) =>
        Array.from(document.querySelectorAll("button")).some(
          (button) => button.textContent?.trim() === name,
        ),
      GITHUB_CLI_DIALOG_BUTTON,
      { timeout: 15_000 },
    )
    .catch(() => undefined);
}
