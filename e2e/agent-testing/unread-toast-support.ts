import { expect, type BrowserContext, type Locator, type Page } from "@playwright/test";

/**
 * The unread toast an environment shows as it is opened
 * (`showEnvironmentUnreadToast` in
 * `apps/web/src/components/environments/environmentUnreadToast.tsx`).
 *
 * It sits at the top right, over the Files panel header, and across the top
 * of a narrow window, over the "Open projects and environments" button.
 * Sonner pauses its dismissal timer while the pointer is on it. A spec that
 * clicks there after an environment switch can therefore be blocked for as
 * long as it retries, whenever an earlier spec on the same profile left that
 * environment unread (to-do 8348, retired). Selecting the environment does
 * not always clear it: work in an agent tab the selection does not show
 * stays unread, so each later activation shows the toast again. Specs dismiss it with {@link dismissUnreadToast}
 * rather than forcing a click through it or waiting out the timer.
 *
 * The toast is shown once per activation, and a page load that restores the
 * selected environment activates it before the spec clicks anything, so the
 * toast may come and go before the spec looks. {@link recordToasts} keeps a
 * per-page list of every toast that appeared, which lets the helper tell "it
 * was shown and has gone" from "it is still to come".
 */

const TOAST_SELECTOR = "[data-sonner-toast]";
const TITLE_SELECTOR = "[data-title]";
const DESCRIPTION_SELECTOR = "[data-description]";
const UNREAD_TITLE =
  /^(Agent finished|(?:Agent|Build|Review) failed(?:[: ].+)?|Failed(?:: .+)?|Interrupted by .+|Agent ready for input|Agent needs your input|Agent asked a question|Terminal agent finished|Marked unread|Setup needs your approval|New activity)$/;

type RecordedToast = { title: string; description: string };

declare global {
  interface Window {
    __orkestratorToasts?: RecordedToast[];
  }
}

function unreadToastDescription(environmentName: string): RegExp {
  const escaped = environmentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped}: `);
}

function unreadToast(page: Page, environmentName: string): Locator {
  return page
    .locator(TOAST_SELECTOR)
    .filter({ has: page.locator(TITLE_SELECTOR).filter({ hasText: UNREAD_TITLE }) })
    .filter({
      has: page.locator(DESCRIPTION_SELECTOR).filter({
        hasText: unreadToastDescription(environmentName),
      }),
    });
}

/** Records toast titles and descriptions from the start of each document. */
export async function recordToasts(context: BrowserContext): Promise<void> {
  await context.addInitScript(
    ({ toast, title: titleSelector, description: descriptionSelector }) => {
      if (window.__orkestratorToasts) return;
      const toasts: RecordedToast[] = [];
      window.__orkestratorToasts = toasts;
      const recorded = new WeakSet<Element>();
      const scan = () => {
        for (const element of document.querySelectorAll(toast)) {
          if (recorded.has(element)) continue;
          const title = element.querySelector(titleSelector)?.textContent?.trim();
          const description = element.querySelector(descriptionSelector)?.textContent?.trim();
          // Sonner may insert the element before its content.
          if (!title || !description) continue;
          recorded.add(element);
          toasts.push({ title, description });
        }
      };
      new MutationObserver(scan).observe(document, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    },
    { toast: TOAST_SELECTOR, title: TITLE_SELECTOR, description: DESCRIPTION_SELECTOR },
  );
}

/**
 * How many unread toasts for `environmentName` this page has shown since it
 * loaded. Needs {@link recordToasts}.
 */
export async function unreadToastsShown(page: Page, environmentName: string): Promise<number> {
  const toasts = await page.evaluate(() => window.__orkestratorToasts);
  if (!toasts) throw new Error("recordToasts was not installed before the page loaded");
  const description = unreadToastDescription(environmentName);
  return toasts.filter(
    (toast) => UNREAD_TITLE.test(toast.title) && description.test(toast.description),
  ).length;
}

/** The unread fields of a `get_environment` answer, sampled before a selection. */
export type UnreadSnapshot = { hasUnreadWork?: boolean; unreadRevision?: number };

/**
 * Whether the page's renderer sees `environmentId` read at `minimumRevision`
 * or later, with its snapshot sync live. Pass it as
 * {@link dismissUnreadToast}'s `activationIsRead`.
 */
export async function rendererHasRead(
  page: Page,
  environmentId: string,
  minimumRevision: number,
): Promise<boolean> {
  return page.evaluate(
    async ({ id, revision }) => {
      const { getWindowScope } = await import(
        /* @vite-ignore */ "/src/lib/node-scope/app-window-scope.ts" as string
      );
      const { scopeSnapshotSync } = await import(
        /* @vite-ignore */ "/src/lib/node-scope/snapshot-sync.ts" as string
      );
      const { environmentStore } = await import(
        /* @vite-ignore */ "/src/stores/environmentStore.ts" as string
      );
      const scope = getWindowScope().commandScope();
      const environment = scope.store(environmentStore).getState().getEnvironmentById(id);
      if (
        scopeSnapshotSync(scope).get().state !== "live" ||
        !environment ||
        environment.hasUnreadWork ||
        (environment.unreadRevision ?? 0) < revision
      ) {
        return false;
      }
      // The unread hook queues Sonner's render before its optimistic read.
      // Cross that queued task before the caller inspects the toast DOM.
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      return true;
    },
    { id: environmentId, revision: minimumRevision },
  );
}

/**
 * Dismisses the unread toast for `environmentName` after it was selected.
 *
 * Waits until the selected renderer sees a read environment or has recorded
 * a matching toast since `shownBefore` (0 for a page that just loaded). An
 * earlier backend snapshot can become stale when another window marks it read.
 * Clicks the toast body through the app's dismiss handler if it is still visible.
 */
export async function dismissUnreadToast(
  page: Page,
  environmentName: string,
  options: { activationIsRead: () => Promise<boolean>; shownBefore: number },
): Promise<{ shown: number; clicked: boolean }> {
  const timeout = 30_000;
  await expect
    .poll(
      async () =>
        (await unreadToastsShown(page, environmentName)) > options.shownBefore ||
        (await options.activationIsRead()),
      { timeout, message: `the unread state or toast for ${environmentName}` },
    )
    .toBe(true);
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
