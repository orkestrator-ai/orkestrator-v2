import { claudeLaunchModel } from "@orkestrator/protocol/claude-model-catalog";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { StorageService } from "./storage/index.js";

const log = createLogger("models");

/**
 * The model "Default" stands for in the saved Claude catalogue the pickers
 * show, or undefined when no catalogue says. Read per use, so a refreshed
 * catalogue applies to the next launch. See claudeLaunchModel for why a launch
 * cannot leave this to Claude Code.
 */
export async function readClaudeDefaultModel(
  storage: Pick<StorageService, "getAgentModelCatalogCache">,
): Promise<string | undefined> {
  try {
    return claudeLaunchModel(undefined, (await storage.getAgentModelCatalogCache()).claude?.models);
  } catch (error) {
    // The turn still runs, on whatever Claude Code picks.
    log.warn("claude-default.unreadable", { error: formatLogError(error) });
    return undefined;
  }
}
