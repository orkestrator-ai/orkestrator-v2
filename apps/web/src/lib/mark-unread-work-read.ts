import { toast } from "sonner";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { createLogger, formatLogError } from "@/lib/logger";
import type { UnreadOwner } from "@/lib/unread-clearing";

const log = createLogger("web.environment");

/**
 * An environment row's "Mark as read". `seenActivityAt` is the row's own
 * `lastActivityAt` when it was chosen, so later work stays unread. `scope`
 * holds the environment in this window, when one does.
 */
export function markUnreadWorkRead(
  environmentId: string,
  seenActivityAt: string | null,
  owner: UnreadOwner,
  scope?: NodeScope,
): void {
  // Only this action needs the clearing rules, so they load with it.
  void import("@/lib/unread-clearing")
    .then(async ({ applyUnreadRecord, markEnvironmentRead }) => {
      const record = await markEnvironmentRead(owner, environmentId, seenActivityAt);
      if (scope && !scope.disposed) applyUnreadRecord(scope, record);
    })
    .catch((error: unknown) => {
      log.warn("unread.mark-read-failed", { environmentId, error: formatLogError(error) });
      toast.error("Could not mark it as read");
    });
}
