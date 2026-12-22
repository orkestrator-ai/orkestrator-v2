import type { Page } from "playwright";
import { isStartupDocumentUrl } from "../../apps/desktop/electron/startup-connection-gate";

/**
 * Waits until a window shows the renderer itself, not the startup document.
 *
 * While the Local backend starts, the first window loads the renderer tagged as
 * a startup document; main then loads it again without the tag. The first one
 * already has the native API, so a spec that only waits for that API can call
 * into it and lose the call to the navigation ("Execution context was
 * destroyed").
 */
export async function waitForRendererDocument(
  window: Page,
  { protocol, timeoutMs }: { protocol?: "file:" | "http:"; timeoutMs: number },
): Promise<void> {
  await window.waitForURL(
    (url) =>
      (protocol ? url.protocol === protocol : ["file:", "http:"].includes(url.protocol)) &&
      !isStartupDocumentUrl(url.href),
    { timeout: timeoutMs },
  );
}
