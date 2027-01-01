import { interactionModePreventsPlanMode } from "@orkestrator/protocol/environment-interaction";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { paneLayoutLeaves, type StorageService } from "../storage/index.js";

const log = createLogger("tmux");

/**
 * Whether this tab's Claude starts without the tool that enters plan mode: in
 * a Task environment, and in any tab a coordinator or an unattended launch
 * opened (`ensureTerminalJobTab` records that on the tab). The CLI takes the
 * rule when it starts, so the tab's record is what a later restart reads.
 */
export async function tmuxTabPreventsPlanMode(
  storage: Pick<StorageService, "getEnvironment" | "getPaneLayout">,
  environmentId: string,
  tabId: string,
): Promise<boolean> {
  const environment = await storage.getEnvironment(environmentId);
  if (interactionModePreventsPlanMode(environment?.interactionMode)) return true;
  try {
    const layout = await storage.getPaneLayout(environmentId);
    return paneLayoutLeaves(layout?.root)
      .flatMap((leaf) => leaf.tabs)
      .some((tab) => tab.id === tabId && tab.preventPlanMode === true);
  } catch (error) {
    // An unreadable layout must not keep the tab's Claude from starting.
    log.warn("plan-mode.tab-read-failed", { error: formatLogError(error, { message: false }) });
    return false;
  }
}
