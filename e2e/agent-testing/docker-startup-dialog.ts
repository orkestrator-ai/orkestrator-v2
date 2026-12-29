import { expect, type BrowserContext, type Page, type Response } from "@playwright/test";
import { dismissButtonWhenShown } from "./electron-startup-dialogs";
import { invokeResultOf } from "./invoke-request";

/**
 * The browser suite's one way past the "Docker permission required" dialog. On
 * a host whose session cannot reach the Docker daemon the app opens it on every
 * load, over the whole window, as soon as its Docker check answers. The app is
 * right to show it, and the suite's local-worktree cases do not need Docker, so
 * they press "Continue without Docker" as a user would. Where Docker works the
 * dialog never opens and none of this does anything.
 */
const DISMISS_BUTTON = "Continue without Docker";

/** How many times each page's dialog was dismissed; holds only pages set up below. */
const dismissals = new WeakMap<Page, number>();

/** Dismisses the dialog whenever it is open in `page`. Repeat calls do nothing. */
export function dismissDockerDialogOnPage(page: Page): void {
  if (dismissals.has(page)) return;
  dismissals.set(page, 0);
  dismissButtonWhenShown(page, DISMISS_BUTTON, () => {
    dismissals.set(page, (dismissals.get(page) ?? 0) + 1);
  });
}

const contexts = new WeakSet<BrowserContext>();

/** Dismisses the dialog on every page `context` opens from now on. */
export function dismissDockerDialogs(context: BrowserContext): void {
  if (contexts.has(context)) return;
  contexts.add(context);
  context.on("page", dismissDockerDialogOnPage);
}

const DOCKER_ANSWER_MS = 15_000;
const DOCKER_DIALOG_MS = 10_000;

/**
 * Watches one page load for the app's Docker answer. The page's locator handler
 * runs only before Playwright's own actions and assertions, so a dialog that
 * opens after the sidebar has rendered would take a case's raw keyboard and
 * mouse input. `settle()` waits for the answer and, when Docker is unavailable,
 * for the dialog to have come and gone; it throws when the dialog stays open.
 * Call this before the navigation, once for each load, and `stop()` when done.
 */
export function watchDockerCheck(page: Page): { settle(): Promise<void>; stop(): void } {
  dismissDockerDialogOnPage(page);
  const before = dismissals.get(page) ?? 0;
  const answered = Promise.withResolvers<boolean | undefined>();
  const listener = (response: Response) => {
    invokeResultOf<{ available: boolean }>(response, "check_docker").then(
      (result) => {
        if (result) answered.resolve(result.available);
      },
      // The page navigated away before the body was read.
      () => undefined,
    );
  };
  page.on("response", listener);
  return {
    async settle() {
      const timer = setTimeout(() => answered.resolve(undefined), DOCKER_ANSWER_MS);
      const available = await answered.promise;
      clearTimeout(timer);
      if (available !== false) return;
      const dismissed = expect(async () => {
        // Any web-first assertion runs the page's locator handlers.
        await expect(page.locator("body")).toBeVisible();
        expect(dismissals.get(page)).toBeGreaterThan(before);
      }).toPass({ timeout: DOCKER_DIALOG_MS });
      await dismissed.catch(async (cause: unknown) => {
        // A later probe can find Docker after all, and then no dialog opens.
        const button = page.getByRole("button", { name: DISMISS_BUTTON, exact: true });
        if (!(await button.isVisible())) return;
        throw new Error(
          `The Docker startup dialog is still open: "${DISMISS_BUTTON}" did not close it`,
          { cause },
        );
      });
    },
    stop() {
      page.off("response", listener);
    },
  };
}
