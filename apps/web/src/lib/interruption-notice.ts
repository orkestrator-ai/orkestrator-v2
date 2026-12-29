import { environmentsClient } from "@orkestrator/protocol/contract/domains/environments";
import type { BackendClient } from "@/lib/backend/client";
import { domainApi } from "@/lib/node-scope/domains/domain-api";

/**
 * The notification a node keeps about agents its own update or restart cut
 * off: they are found while it starts, before any window listens to it. The
 * node gives it to one caller only, so a window that may not show
 * notifications leaves it for one that can. Null when there is none, when the
 * node cannot be asked, or when it predates the command.
 *
 * The answer crosses a process boundary: the caller validates it like an event.
 */
export async function takeInterruptionNotice(client: BackendClient): Promise<unknown> {
  // `attention-desktop-notification` has the same check, but loads only with a notification.
  if (typeof window.Notification !== "function" || window.Notification.permission !== "granted")
    return null;
  try {
    return await domainApi(client, environmentsClient).takeInterruptionNotice({});
  } catch {
    // Its environments' own marks say the same.
    return null;
  }
}
