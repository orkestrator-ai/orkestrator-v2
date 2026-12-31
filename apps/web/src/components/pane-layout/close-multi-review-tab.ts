import { isMultiReviewTerminalPhase } from "@orkestrator/protocol/multi-review";
import { toast } from "sonner";
import { backendForScope } from "@/lib/backend/scope-backend";
import { createLogger, formatLogError } from "@/lib/logger";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import type { TabInfo } from "@/types/paneLayout";

const log = createLogger("web.pane-layout");

/**
 * Closes a Multi Review tab, deleting its review first when that has finished.
 * Active, failed and not-yet-hydrated reviews stay backend-owned: their tab is
 * only hidden, and the launcher can reattach them. So is a single reviewer's tab.
 *
 * Closes of one tab can overlap, from the keyboard, the menu and the tab strip.
 * A failure is reported only while the tab is still open, and the report goes
 * away once another attempt closes the tab. Returns false when this one failed,
 * or when the node's scope has ended and there is no tab left to close.
 */
export async function closeMultiReviewTab(
  tab: TabInfo,
  environmentId: string,
  scope: NodeScope,
): Promise<boolean> {
  if (scope.disposed) return false;
  const layout = scope.store(paneLayoutStore);
  // Read when asked: the tab may have moved to another pane, or closed, meanwhile.
  const findPane = () => layout.getState().findPaneWithTab(tab.id, environmentId);
  const failureToastId = `multi-review-close-failed:${tab.id}`;
  const removeTab = () => {
    const pane = findPane();
    if (pane) layout.getState().removeTab(pane.id, tab.id, environmentId);
    toast.dismiss(failureToastId);
  };

  const data = tab.multiReviewTabData;
  const reviews = scope.store(multiReviewStore);
  const phase =
    data && !data.reviewerId ? reviews.getState().workflows.get(data.workflowId)?.phase : undefined;
  if (!data || !phase || !isMultiReviewTerminalPhase(phase)) {
    removeTab();
    return true;
  }

  try {
    await backendForScope(scope).deleteMultiReviewWorkflow(data.workflowId);
  } catch (error) {
    // A disposed scope's layout stays readable here, but nothing shows it.
    const tabOpen = !scope.disposed && findPane() !== null;
    log.warn("multi-review.close-failed", {
      environmentId,
      tabId: tab.id,
      tabOpen,
      error: formatLogError(error),
    });
    if (tabOpen) {
      toast.error("Could not close Multi Review", {
        id: failureToastId,
        description: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  }
  reviews.getState().removeWorkflow(data.workflowId);
  if (scope.disposed) return true;
  // In the same step as the delete, so no late failure finds the tab still open.
  removeTab();
  return true;
}
