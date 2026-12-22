import {
  AGENT_PLATFORM_LABELS,
  normalizeAgentPlatforms,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import { asCachedCodexModels, type CommandContext } from "../commands/index.js";
import { hostAgentVersion } from "../host-agent-version.js";
import type { AgentModelCatalogCache, CodexModelCatalogEntry } from "../models.js";
import { agentAccountLoginKey } from "../agent-accounts/index.js";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import type { HostCatalog, refreshHostModelCatalog as RefreshHostModelCatalog } from "./refresh.js";

// Reserved scope for host-only conversations with no project configuration.
export const HOST_OPENCODE_CATALOG_SCOPE = "host:opencode";

/** Forget recorded failures for a platform in this backend, for example after a sign-out. */
export function resetHostModelCatalogSeedCooldown(
  context: CommandContext,
  agent: AgentPlatform,
): void {
  context.runtime.localServers.catalogSeeds.resetCooldown(agent);
}

/** Account swaps and login promotion share this lock with the catalogue write. */
export function persistCodexHostCatalog(
  context: CommandContext,
  models: CodexModelCatalogEntry[],
  accountLoginKey: string,
): Promise<AgentModelCatalogCache | undefined> {
  const { storage } = context;
  return context.runtime.accounts.withMutation(async () => {
    const accounts = await storage.agentAccounts.loadAgentAccounts();
    if (
      agentAccountLoginKey(accounts.active.codex, accounts.loginGeneration?.codex) !==
      accountLoginKey
    )
      return undefined;
    return storage.cacheAgentModelCatalog("codex", models, {
      hostVersion: hostAgentVersion("codex"),
    });
  });
}

/**
 * Save a freshly downloaded host catalogue where the pickers read it from, and
 * tell every client when it changed.
 *
 * Only a host download announces. The lists running bridges report are saved
 * too, but open pickers read those bridges themselves: announcing them could
 * keep two pickers on differing environments refreshing each other for ever.
 *
 * With `loginRevision` (`HostCatalogSeeds.loginRevision` read before the
 * download) it throws instead of saving once a later sign-in made the list
 * another login's.
 */
export async function persistHostCatalog(
  context: CommandContext,
  catalog: HostCatalog,
  { projectId, loginRevision }: { projectId?: string; loginRevision?: number } = {},
): Promise<void> {
  const { storage } = context;
  // Checked right before each write: a sign-in after it starts a download that
  // saves later, and so wins.
  const assertSameLogin = () => {
    if (
      loginRevision !== undefined &&
      context.runtime.localServers.catalogSeeds.loginRevision(catalog.agent) !== loginRevision
    ) {
      throw new Error(
        `The active ${AGENT_PLATFORM_LABELS[catalog.agent]} login changed during model discovery`,
      );
    }
  };
  if (catalog.agent === "opencode") {
    assertSameLogin();
    await persistOpenCodeHostCatalog(context, catalog.models, projectId);
    return;
  }
  const savedModels = async () =>
    JSON.stringify((await storage.getAgentModelCatalogCache())[catalog.agent]?.models);
  const before = await savedModels();
  const hostVersion = hostAgentVersion(catalog.agent);
  assertSameLogin();
  if (catalog.agent === "claude") {
    await storage.cacheAgentModelCatalog("claude", catalog.models, { hostVersion });
  } else if (catalog.agent === "codex") {
    const saved = await persistCodexHostCatalog(
      context,
      asCachedCodexModels(catalog.models),
      catalog.accountLoginKey,
    );
    if (!saved) throw new Error("The active Codex login changed during model discovery");
  } else {
    await storage.cacheAgentModelCatalog(catalog.agent, catalog.models, { hostVersion });
  }
  if ((await savedModels()) !== before) storage.announceModelCatalogChanged(catalog.agent);
}

/**
 * One download describes the whole host, so without a `projectId` it goes into
 * the host scope and every project's saved list, and counts as the platform's
 * confirmation. With one (first use, Settings' Refresh) only that project's
 * list changes. Host discovery deliberately runs outside the worktree trust
 * boundary, so it cannot see repository-defined providers: a project keeps the
 * models no host download contributed (`cacheHostOpenCodeModels`).
 */
async function persistOpenCodeHostCatalog(
  context: CommandContext,
  models: AgentModel[],
  projectId?: string,
): Promise<void> {
  const { storage } = context;
  const discovered = models.map((model) => ({
    id: model.id,
    name: model.label,
    provider: model.id.split("/")[0] || "opencode",
    variants: model.reasoning?.map((option) => option.id).filter((id) => id !== "default"),
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(typeof model.supportsImageInput === "boolean"
      ? { supportsImageInput: model.supportsImageInput }
      : {}),
  }));
  const changed = await storage.cacheHostOpenCodeModels(discovered, {
    hostScope: HOST_OPENCODE_CATALOG_SCOPE,
    projectId,
  });
  if (!projectId) {
    await storage.confirmHostModelCatalog("opencode", hostAgentVersion("opencode"));
  }
  if (changed) storage.announceModelCatalogChanged("opencode");
}

/**
 * Download `agent`'s catalogue on this host and save it. Throws when it cannot,
 * or when a sign-in during the download made the list another login's.
 */
export async function downloadHostCatalog(
  context: CommandContext,
  agent: AgentPlatform,
  refresh: typeof RefreshHostModelCatalog,
  projectId?: string,
): Promise<HostCatalog> {
  const loginRevision = context.runtime.localServers.catalogSeeds.loginRevision(agent);
  const catalog = await refresh(context, agent);
  // An empty list is a failed download, not a seeded cache: keeping it
  // would leave the list missing and retry it on the next boot anyway.
  if (catalog.models.length === 0) {
    throw new Error(`${agent} returned an empty model catalogue`);
  }
  await persistHostCatalog(context, catalog, { projectId, loginRevision });
  return catalog;
}

async function hasCachedModels(
  context: CommandContext,
  agent: AgentPlatform,
  projectId?: string,
): Promise<boolean> {
  if (agent === "opencode") {
    projectId ??= HOST_OPENCODE_CATALOG_SCOPE;
    return ((await context.storage.getOpenCodeModelCatalog(projectId))?.models.length ?? 0) > 0;
  }
  return ((await context.storage.getAgentModelCatalogCache())[agent]?.models.length ?? 0) > 0;
}

/**
 * Download a platform's host catalogue when none is cached yet.
 *
 * Returns whether the durable cache now holds models. It never throws: a host
 * that is not signed in yet is the normal first-run state, and the caller's job
 * is only to try again later. An existing catalogue is left alone: replacing it
 * is up to the refresh policy (`policy.ts`) or the Refresh button.
 */
export function seedHostModelCatalogIfMissing(
  context: CommandContext,
  agent: AgentPlatform,
  refresh: typeof RefreshHostModelCatalog,
  options: { projectId?: string; now?: () => number } = {},
): Promise<boolean> {
  const { projectId, now = Date.now } = options;
  return context.runtime.localServers.catalogSeeds.seed(agent, projectId, {
    cached: () => hasCachedModels(context, agent, projectId),
    download: async () => {
      await downloadHostCatalog(context, agent, refresh, projectId);
    },
    now,
  });
}

/**
 * Seed every platform the user has switched on and has no catalogue for.
 *
 * One at a time: each download starts a bridge process, and a first launch
 * should not start six at once. Projectless OpenCode uses the host scope.
 */
export async function seedEnabledHostModelCatalogs(
  context: CommandContext,
  refresh: typeof RefreshHostModelCatalog,
  options: { projectId?: string } = {},
): Promise<void> {
  const enabled = normalizeAgentPlatforms(
    (await context.storage.loadConfig()).global.enabledAgentPlatforms,
  );
  await context.runtime.localServers.catalogSeeds.exclusive(async () => {
    for (const agent of enabled) {
      await seedHostModelCatalogIfMissing(context, agent, refresh, options);
    }
  });
}
