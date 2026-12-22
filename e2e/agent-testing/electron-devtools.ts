import type { ElectronApplication } from "playwright";

/**
 * Closes every open DevTools window and waits until each has reported closed.
 *
 * The close runs from `setImmediate`, never directly in the evaluate callback.
 * Playwright reaches the main process through Node's inspector, which runs an
 * evaluate as a V8 interrupt: it can land inside any JavaScript already on the
 * stack, such as the `cursor-changed` event Electron emits while the DevTools
 * WebContents notifies its observers. `closeDevTools()` destroys that
 * WebContents synchronously, and Chromium stops the process when one is
 * destroyed while it notifies (`CHECK(!observers_.is_notifying_observers())`,
 * flakes 9929 and 10369). A `setImmediate` callback is its own event-loop task
 * with no notification beneath it.
 */
export async function closeDevToolsWindows(app: ElectronApplication): Promise<void> {
  await app.evaluate(async ({ BrowserWindow }) => {
    // Other windows can still be closing, so skip destroyed ones.
    const inspected = BrowserWindow.getAllWindows().filter(
      (window) => !window.isDestroyed() && window.webContents.isDevToolsOpened(),
    );
    await Promise.all(
      inspected.map(
        ({ webContents }) =>
          new Promise<void>((resolve) => {
            webContents.once("devtools-closed", () => resolve());
            setImmediate(() => webContents.closeDevTools());
          }),
      ),
    );
  });
}
