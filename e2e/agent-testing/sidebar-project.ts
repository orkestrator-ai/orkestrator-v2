import { expect, type Locator, type Page } from "@playwright/test";
import { REACHABILITY_DIALOG, STARTUP_DIALOG_BUTTONS } from "./electron-startup-dialogs";

/**
 * Leaves a project expanded by the user's own choice. A project the sidebar has
 * not finished hydrating shows expanded, and once its environments load an empty
 * one collapses itself (`collapseEmptyProjects`), unless the user has already
 * chosen. Seeing "Collapse" is therefore not enough: toggle until the expanded
 * state is a recorded choice, which the auto-collapse leaves alone.
 */
export async function ensureProjectExpanded(
  page: Page,
  name: string,
  timeout = 30_000,
): Promise<void> {
  const expand = page.getByRole("button", { name: `Expand project ${name}`, exact: true });
  const collapse = page.getByRole("button", { name: `Collapse project ${name}`, exact: true });
  await expect(expand.or(collapse)).toBeVisible({ timeout });
  await expect(async () => {
    if (await collapse.isVisible()) await collapse.click({ timeout: 2_000 });
    await expand.click({ timeout: 2_000 });
    await expect(collapse).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

/** The default budget of `expandProjectUntilVisible`. */
export const EXPAND_PROJECT_TIMEOUT_MS = 30_000;

export interface ExpandProjectOptions {
  /** Whole budget for the project to expand and `target` to show. */
  timeout?: number;
  /** Bound on one click of the expand button. */
  clickTimeout?: number;
  /** How long one attempt waits for `target` before trying the expand again. */
  attemptTimeout?: number;
  /**
   * Close a startup dialog (GitHub CLI or Docker missing, Docker
   * reachability) found open at the start of an attempt. On by default; a
   * spec that asserts on those dialogs turns it off.
   */
  dismissStartupDialogs?: boolean;
  /**
   * Further dismiss buttons a spec's profile can show at startup (for
   * example "Continue without Claude"), closed the same way.
   */
  extraStartupDialogButtons?: readonly string[];
}

/** Bound on each click that closes a startup dialog. */
const STARTUP_DIALOG_CLICK_TIMEOUT_MS = 2_000;

/**
 * Closes the startup dialogs that are open now, for this run only ("Don't
 * remind me again" stays unticked). Each click is bounded and its failure
 * ignored: a dialog can close or be covered by another one under the click,
 * and the caller's next attempt looks again.
 */
async function dismissOpenStartupDialogs(
  page: Page,
  extraButtons: readonly string[],
): Promise<void> {
  for (const name of [...STARTUP_DIALOG_BUTTONS, ...extraButtons]) {
    const button = page.getByRole("button", { name, exact: true });
    if (await button.isVisible()) {
      await button.click({ timeout: STARTUP_DIALOG_CLICK_TIMEOUT_MS }).catch(() => undefined);
    }
  }
  const reachability = page.getByRole("dialog", { name: REACHABILITY_DIALOG, exact: true });
  if (await reachability.isVisible()) {
    await reachability
      .getByRole("button", { name: "Close", exact: true })
      .last()
      .click({ timeout: STARTUP_DIALOG_CLICK_TIMEOUT_MS })
      .catch(() => undefined);
  }
}

/**
 * Expands a collapsed project until `target` (usually an environment's sidebar
 * entry) is visible. Use it wherever a spec opens a project in the sidebar,
 * instead of a one-shot `if (await expand.isVisible()) await expand.click()`.
 *
 * That one-shot check loses a race with the startup dialogs (GitHub CLI or
 * Docker missing, reachability): a modal that opens between the check and the
 * click marks the sidebar `aria-hidden`, so `isVisible()` returns false
 * without waiting or running any dismissing locator handler, the click is
 * skipped and the project stays collapsed (flake 1320). This retries instead,
 * closing a startup dialog it finds open first. The button is named
 * `Expand project …` only while the project is collapsed, so a retry can never
 * collapse it again. A click a modal intercepts, and the wait for `target`,
 * run the page's locator handlers; whatever they leave is tried again on the
 * next attempt. Covered by `e2e/sidebar-project-expand.spec.ts`.
 */
export async function expandProjectUntilVisible(
  expand: Locator,
  target: Locator,
  options: ExpandProjectOptions = {},
): Promise<void> {
  const timeout = options.timeout ?? EXPAND_PROJECT_TIMEOUT_MS;
  const clickTimeout = Math.min(options.clickTimeout ?? 10_000, timeout);
  const attemptTimeout = Math.min(options.attemptTimeout ?? 5_000, timeout);
  const dismissStartupDialogs = options.dismissStartupDialogs ?? true;
  await expect(async () => {
    if (dismissStartupDialogs) {
      await dismissOpenStartupDialogs(expand.page(), options.extraStartupDialogButtons ?? []);
    }
    if (await expand.isVisible()) await expand.click({ timeout: clickTimeout });
    // An auto-waiting assertion runs the page's locator handlers, which is
    // how the Electron specs close a startup dialog.
    await expect(target).toBeVisible({ timeout: attemptTimeout });
  }).toPass({ timeout });
}

/**
 * An environment's sidebar row button. A client that can show several machines
 * labels it `<name>, on <machine>, <activity>`; otherwise its name comes from
 * its content, starting with the environment name. Both start with the name
 * followed by a comma, whitespace or nothing, so a longer name never matches.
 */
export function sidebarEnvironmentRow(page: Page, environmentName: string): Locator {
  const escaped = environmentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page.getByRole("button", { name: new RegExp(`^${escaped}([,\\s]|$)`) }).first();
}
