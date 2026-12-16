import { expect, type Locator, type Page } from "@playwright/test";
import { REACHABILITY_DIALOG, STARTUP_DIALOG_BUTTONS } from "./electron-startup-dialogs";

/** Only local worktree journeys can continue when Docker is unavailable. */
export async function continueWithoutDocker(page: Page) {
  await page.addLocatorHandler(
    page.getByRole("alertdialog").filter({
      has: page.getByRole("button", { name: "Continue without Docker", exact: true }),
    }),
    async (dialog) => {
      await dialog.getByRole("button", { name: "Continue without Docker", exact: true }).click();
    },
  );
}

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
  /** Whole budget for expansion, target visibility and any requested target click. */
  timeout?: number;
  /** Bound on one click of the expand button. */
  clickTimeout?: number;
  /** How long one attempt waits for `target` before trying the expand again. */
  attemptTimeout?: number;
  /** Close known startup dialogs. Turn off in specs that assert on them. */
  dismissStartupDialogs?: boolean;
  /** Further startup dialog dismiss buttons this profile can show. */
  extraStartupDialogButtons?: readonly string[];
  /** Reports the title after the helper clicks a startup dialog's dismiss button. */
  onStartupDialogDismissed?: (title: string) => void;
  /** Optionally click the target within the expansion retry, including any caller-specific setup. */
  clickTarget?: (remainingTimeout: (limit: number) => number) => Promise<void>;
}

async function dismissOpenStartupDialogs(
  buttons: readonly Locator[],
  remainingTimeout: (limit: number) => number,
  onDismissed?: (title: string) => void,
): Promise<boolean> {
  let foundDialog = false;
  for (const button of buttons) {
    if (!(await button.isVisible())) continue;
    foundDialog = true;
    const title = onDismissed
      ? await button
          .evaluate(
            (element) => {
              const dialog = element.closest('dialog, [role="dialog"], [role="alertdialog"]');
              const labelledBy = dialog?.getAttribute("aria-labelledby");
              const label = labelledBy ? document.getElementById(labelledBy) : null;
              return (label ?? dialog?.querySelector("h1, h2, h3"))?.textContent;
            },
            undefined,
            { timeout: remainingTimeout(2_000) },
          )
          .catch(() => undefined)
      : undefined;
    const timeout = remainingTimeout(2_000);
    try {
      await button.click({ timeout });
    } catch {
      // The dialog can close or be covered by another one under the click.
      continue;
    }
    onDismissed?.((title ?? "untitled").slice(0, 80));
  }
  return foundDialog;
}

/**
 * Expands a collapsed project and waits for its entry or Collapse button.
 * A startup dialog can hide the Expand button from role queries (flake 1320)
 * or leave a text-located entry visible while blocking clicks. Check for
 * those dialogs before expanding and again after the target appears.
 */
export async function expandProjectUntilVisible(
  expand: Locator,
  target: Locator,
  options: ExpandProjectOptions = {},
): Promise<void> {
  const timeout = options.timeout ?? EXPAND_PROJECT_TIMEOUT_MS;
  const deadline = performance.now() + timeout;
  const remainingTimeout = (limit: number) => {
    const remaining = deadline - performance.now();
    if (remaining < 1) throw new Error("Sidebar project expansion deadline expired");
    return Math.min(limit, Math.floor(remaining));
  };
  const page = expand.page();
  const buttons =
    options.dismissStartupDialogs === false
      ? []
      : [
          ...[
            ...new Set([...STARTUP_DIALOG_BUTTONS, ...(options.extraStartupDialogButtons ?? [])]),
          ].map((name) => page.getByRole("button", { name, exact: true })),
          page
            .getByRole("dialog", { name: REACHABILITY_DIALOG, exact: true })
            .getByRole("button", { name: "Close", exact: true })
            .last(),
        ];
  const dismissDialogs = () =>
    dismissOpenStartupDialogs(buttons, remainingTimeout, options.onStartupDialogDismissed);

  // Await each attempt before checking the deadline, so a caller never starts
  // cleanup while a click from this helper is still in flight.
  let lastError: unknown;
  while (deadline - performance.now() >= 1 && !page.isClosed()) {
    try {
      await dismissDialogs();
      if (await expand.isVisible()) {
        await expand.click({ timeout: remainingTimeout(options.clickTimeout ?? 10_000) });
      }
      await target.waitFor({
        state: "visible",
        timeout: remainingTimeout(options.attemptTimeout ?? 5_000),
      });
      if (await dismissDialogs()) continue;
      remainingTimeout(timeout);
      await options.clickTarget?.(remainingTimeout);
      return;
    } catch (error) {
      lastError = error;
    }
    const delay = Math.min(100, deadline - performance.now());
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  }
  throw new Error(`Sidebar project did not reach its target within ${timeout} ms`, {
    cause: lastError,
  });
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
