import { normalizeAgentPlatforms, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { CommandContext } from "../commands/index.js";
import { hostAgentVersion } from "../host-agent-version.js";
import {
  AGENT_MODEL_CATALOG_MAX_AGE_MS,
  AGENT_MODEL_CATALOG_RESTART_MAX_AGE_MS,
} from "../storage/index.js";
import type { refreshHostModelCatalog as RefreshHostModelCatalog } from "./refresh.js";
import { downloadHostCatalog } from "./seed.js";

type CheckOptions = { now?: () => number };

/**
 * Whether `agent`'s saved list should be downloaded again: another version of
 * the agent confirmed it, or it was last confirmed more than `maxAgeMs` ago.
 *
 * A missing list is not due. Fetching the first one is first use's job
 * (`seedHostModelCatalogIfMissing`), so a platform that was never signed in is
 * not probed each time a picker opens.
 */
async function isHostModelCatalogDue(
  context: CommandContext,
  agent: AgentPlatform,
  now: number,
  maxAgeMs: number,
): Promise<boolean> {
  const { storage } = context;
  const check = (await storage.getHostModelCatalogChecks())[agent];
  let confirmedAt: string | undefined;
  if (agent === "opencode") {
    // Its lists are per project and keep the time their models last changed.
    if ((await storage.listOpenCodeModelCatalogScopes()).length === 0) return false;
    confirmedAt = check?.at;
  } else {
    const entry = (await storage.getAgentModelCatalogCache())[agent];
    if (!entry?.models.length) return false;
    confirmedAt = entry.updatedAt;
  }
  if (check?.version !== hostAgentVersion(agent)) return true;
  // An unreadable time is as good as none.
  return !(now - Date.parse(confirmedAt ?? "") <= maxAgeMs);
}

/**
 * Check every enabled platform's saved list against the refresh policy
 * (docs/architecture/agent-engines.md, "Host model catalogues") and download
 * the ones that are due, one at a time. The saved lists keep serving meanwhile,
 * and a failed download keeps the old one.
 */
export function checkHostModelCatalogs(
  context: CommandContext,
  refresh: typeof RefreshHostModelCatalog,
  { now = Date.now }: CheckOptions = {},
): Promise<void> {
  const seeds = context.runtime.localServers.catalogSeeds;
  return seeds.check(async ({ restart, signedIn }) => {
    const { storage } = context;
    const maxAgeMs = restart
      ? AGENT_MODEL_CATALOG_RESTART_MAX_AGE_MS
      : AGENT_MODEL_CATALOG_MAX_AGE_MS;
    const enabled = normalizeAgentPlatforms(
      (await storage.loadConfig()).global.enabledAgentPlatforms,
    );
    for (const agent of enabled) {
      const forced = signedIn.has(agent);
      const due = () => isHostModelCatalogDue(context, agent, now(), maxAgeMs);
      if (!forced && !(await due())) continue;
      // Neither a sign-in nor a start is seen by later checks. Forgetting the
      // confirmation keeps the list due, so a download that fails now is tried
      // again once the cooldown ends.
      if (forced || restart) await storage.forgetHostModelCatalogCheck(agent);
      await seeds.seed(agent, undefined, {
        cached: async () => !forced && !(await due()),
        download: async () => {
          await downloadHostCatalog(context, agent, refresh);
        },
        now,
      });
    }
  });
}

/**
 * {@link checkHostModelCatalogs} without waiting, for a read that answers from
 * the saved lists. Clients hear of a changed list through the `model-catalog`
 * resource change. `restart` is an application start, which accepts only a
 * recent list; the first check of a backend's life counts as one by itself.
 */
export function checkHostModelCatalogsInBackground(
  context: CommandContext,
  refresh: typeof RefreshHostModelCatalog,
  options: CheckOptions & { restart?: boolean } = {},
): void {
  void (async () => {
    if (options.restart) context.runtime.localServers.catalogSeeds.requestRestartCheck();
    await checkHostModelCatalogs(context, refresh, options);
  })().catch(() => undefined);
}

/**
 * Download `agent`'s list again because its login changed (a sign-in, a saved
 * key or an account switch), in the background. It also clears the failure
 * cooldown an earlier signed-out attempt left, and keeps a download the
 * previous login is still answering from being joined or saved.
 */
export function refreshHostModelCatalogAfterSignIn(
  context: CommandContext,
  agent: AgentPlatform,
  refresh: typeof RefreshHostModelCatalog,
): void {
  void (async () => {
    context.runtime.localServers.catalogSeeds.requestSignInRefresh(agent);
    await checkHostModelCatalogs(context, refresh);
  })().catch(() => undefined);
}
