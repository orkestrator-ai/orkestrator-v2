import { expect, type BrowserContext, type Locator, type Page } from "@playwright/test";

/**
 * The unread toast an environment shows as it is opened
 * (`showEnvironmentUnreadToast` in
 * `apps/web/src/components/environments/environmentUnreadToast.tsx`).
 *
 * It sits at the top right, over the Files panel header, and Sonner pauses
 * its dismissal timer while the pointer is on it. A spec that clicks there
 * after an environment switch can therefore be blocked for as long as it
 * retries, whenever an earlier spec on the same profile left that environment
 * unread (to-do 8348, retired). Specs dismiss it with {@link dismissUnreadToast}
 * rather than forcing a click through it or waiting out the timer.
 *
 * The toast is shown once per activation, and a page load that restores the
 * selected environment activates it before the spec clicks anything, so the
 * toast may come and go before the spec looks. {@link recordToasts} keeps a
 * per-page list of every toast that appeared, which lets the helper tell "it
 * was shown and has gone" from "it is still to come".
 */

const TOAST_SELECTOR = "[data-sonner-toast]";

declare global {
  interface Window {
    __orkestratorToastTexts?: string[];
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Matches the toast's description, `<environment>: <reason copy>`. The title
 * comes straight before it in the toast's text, with no space between.
 */
export function unreadToastDescription(environmentName: string): RegExp {
  return new RegExp(`${escapeRegExp(environmentName)}: `);
}

/** The unread toast for `environmentName`, wherever the Toaster renders it. */
export function unreadToast(page: Page, environmentName: string): Locator {
  return page.locator(TOAST_SELECTOR).filter({ hasText: unreadToastDescription(environmentName) });
}

/**
 * Records the text of every toast each page of `context` shows, from the
 * start of each load. Call before the first page loads the app.
 */
export async function recordToasts(context: BrowserContext): Promise<void> {
  await context.addInitScript((selector: string) => {
    if (window.__orkestratorToastTexts) return;
    const texts: string[] = [];
    window.__orkestratorToastTexts = texts;
    const recorded = new WeakSet<Element>();
    const scan = () => {
      for (const element of document.querySelectorAll(selector)) {
        if (recorded.has(element)) continue;
        const text = element.textContent ?? "";
        // Sonner may insert the element before its content.
        if (!text.trim()) continue;
        recorded.add(element);
        texts.push(text);
      }
    };
    new MutationObserver(scan).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }, TOAST_SELECTOR);
}

/**
 * How many unread toasts for `environmentName` this page has shown since it
 * loaded. Needs {@link recordToasts}.
 */
export async function unreadToastsShown(page: Page, environmentName: string): Promise<number> {
  const texts = await page.evaluate(() => window.__orkestratorToastTexts);
  if (!texts) throw new Error("recordToasts was not installed before the page loaded");
  const description = unreadToastDescription(environmentName);
  return texts.filter((text) => description.test(text)).length;
}

/**
 * Dismisses the unread toast for `environmentName` after it was selected.
 *
 * - `expected`: whether the environment was unread before the selection, as
 *   the backend reported it (`get_environment`) before selecting, or before
 *   loading a page that restores the selection. The toast is then waited for.
 * - `shownBefore`: {@link unreadToastsShown} just before the selection, or 0
 *   when the page loaded since, so a toast shown on that load counts.
 *
 * A toast still on screen is dismissed by clicking its body, which the app's
 * Toaster (`apps/web/src/components/ui/sonner.tsx`) maps to `toast.dismiss`.
 * The call returns once no unread toast for the environment remains, with
 * how many it saw shown since `shownBefore` and whether one was still on
 * screen to click away.
 */
export async function dismissUnreadToast(
  page: Page,
  environmentName: string,
  options: { expected: boolean; shownBefore: number; timeoutMs?: number },
): Promise<{ shown: number; clicked: boolean }> {
  const timeout = options.timeoutMs ?? 30_000;
  if (options.expected) {
    await expect
      .poll(() => unreadToastsShown(page, environmentName), {
        timeout,
        message: `the unread toast for ${environmentName}`,
      })
      .toBeGreaterThan(options.shownBefore);
  }
  const toast = unreadToast(page, environmentName);
  let clicked = false;
  if (await toast.first().isVisible()) {
    // The toast may time out on its own between the check and the click; the
    // count below is the assertion, so a click that finds nothing is fine.
    clicked = await toast
      .first()
      .click({ timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
  }
  await expect(toast).toHaveCount(0, { timeout });
  return {
    shown: (await unreadToastsShown(page, environmentName)) - options.shownBefore,
    clicked,
  };
}
