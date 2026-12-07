import { expect, type Locator, type Page } from "@playwright/test";

/**
 * The unread toast an environment shows as it is opened
 * (`showEnvironmentUnreadToast` in
 * `apps/web/src/components/environments/environmentUnreadToast.tsx`).
 *
 * It sits at the top right, over the Files panel header, and Sonner pauses
 * its dismissal timer while the pointer is on it. A spec that clicks there
 * after an environment switch can therefore be blocked for as long as it
 * retries, whenever an earlier spec on the same profile left that environment
 * unread (to-do 8348). Specs dismiss it with {@link dismissUnreadToast} rather
 * than forcing a click through it or waiting out the timer.
 */

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches the toast's description, `<environment>: <reason copy>`. */
export function unreadToastDescription(environmentName: string): RegExp {
  return new RegExp(`(^|\\s)${escapeRegExp(environmentName)}: `);
}

/** The unread toast for `environmentName`, wherever the Toaster renders it. */
export function unreadToast(page: Page, environmentName: string): Locator {
  return page
    .locator("[data-sonner-toast]")
    .filter({ hasText: unreadToastDescription(environmentName) });
}

/**
 * Dismisses the unread toast for `environmentName` after it was selected.
 *
 * `expected` says whether the environment was unread before the selection
 * (read through `get_environment` before selecting, or before loading a page
 * that restores the selection): the toast then has to appear, and is waited
 * for. Otherwise a toast already on screen is still dismissed. Either way the
 * call returns once no unread toast for the environment remains.
 *
 * The toast is dismissed by clicking its body, which the app's Toaster
 * (`apps/web/src/components/ui/sonner.tsx`) maps to `toast.dismiss`.
 */
export async function dismissUnreadToast(
  page: Page,
  environmentName: string,
  options: { expected: boolean; timeoutMs?: number },
): Promise<void> {
  const timeout = options.timeoutMs ?? 30_000;
  const toast = unreadToast(page, environmentName);
  if (options.expected) await expect(toast.first()).toBeVisible({ timeout });
  if (await toast.first().isVisible()) {
    // The toast may time out on its own between the check and the click; the
    // count below is the assertion, so a click that finds nothing is fine.
    await toast
      .first()
      .click({ timeout: 5_000 })
      .catch(() => undefined);
  }
  await expect(toast).toHaveCount(0, { timeout });
}
