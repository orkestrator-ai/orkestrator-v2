import { claudeLaunchModel } from "@orkestrator/protocol/claude-model-catalog";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { AgentModelCatalogCache, ClaudeModelCatalogEntry, Environment } from "./models.js";
import type { StorageService } from "./storage/index.js";

const log = createLogger("models");

/** Answers what Claude's "Default" stands for in one environment; see {@link readClaudeDefaultModel}. */
export type ClaudeDefaultModelResolver = (environmentId?: string) => Promise<string | undefined>;

/**
 * An environment's Claude models: the list its own bridge reported. A local
 * environment runs this host's Claude, so a host list confirmed later replaces
 * it; a container keeps its own, which its image's version decides. The picker
 * and every launch read this one list, so Default means the same in both.
 */
export function environmentClaudeModels(
  environment: Pick<Environment, "environmentType" | "claudeModelCatalog"> | null | undefined,
  cache: AgentModelCatalogCache,
): readonly ClaudeModelCatalogEntry[] {
  const own = environment?.claudeModelCatalog;
  const host = cache.claude;
  if (!own) return host?.models ?? [];
  const hostIsNewer =
    environment.environmentType === "local" &&
    host !== undefined &&
    Date.parse(host.updatedAt) > Date.parse(own.fetchedAt);
  return hostIsNewer ? host.models : own.models;
}

/**
 * The model "Default" stands for in the Claude catalogue the environment's
 * pickers show, or undefined when no catalogue says. Without an environment
 * (or for a coordinator, which has no environment row) that is the host's list.
 * Read per use, so a refreshed catalogue applies to the next launch. See
 * claudeLaunchModel for why a launch cannot leave this to Claude Code.
 */
export async function readClaudeDefaultModel(
  storage: Pick<StorageService, "getAgentModelCatalogCache" | "getEnvironment">,
  environmentId: string | undefined,
): Promise<string | undefined> {
  try {
    const [cache, environment] = await Promise.all([
      storage.getAgentModelCatalogCache(),
      environmentId ? storage.getEnvironment(environmentId) : null,
    ]);
    return claudeLaunchModel(undefined, environmentClaudeModels(environment, cache));
  } catch (error) {
    // The turn still runs, on whatever Claude Code picks.
    log.warn("claude-default.unreadable", { error: formatLogError(error) });
    return undefined;
  }
}
