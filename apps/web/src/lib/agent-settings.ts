/**
 * Plumbing for reading agent settings in the renderer. No rules live here.
 *
 * The tiering rule — environment over repository over application, field by
 * field — is defined once in `@orkestrator/protocol/agent-settings` and is
 * imported rather than reimplemented, for the same reason
 * `resolveStartupLaunch` is shared: the backend acts on the same answer, and a
 * second copy on this side would drift silently. Everything below is assembly
 * of the three stored tiers plus display helpers; nothing here decides
 * anything, and no launch, dispatch or persistence choice is made in the
 * renderer.
 */
import {
  resolveActionDefaults,
  resolveAgentPlatformSettings,
  resolveDefaultAgent,
  type AgentPlatformSettings,
  type AgentSettingsTier,
  type AgentSettingsTiers,
  type ResolvedAgentPlatformSettings,
} from "@orkestrator/protocol/agent-settings";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  resolveActionDefault,
  type ActionDefaultKey,
  type ResolvedActionDefault,
} from "@orkestrator/protocol/action-defaults";
import type { AgentModelOption } from "./agent-launch";
import type { AppConfig, Environment } from "@/types";

/** Which tier an inherited value actually came from, for the "Inherit (…)" label. */
export type AgentSettingsTierName = "environment" | "repository" | "global" | "default";

/**
 * Assemble the three stored tiers for one environment.
 *
 * `environment` is optional because repository and application settings are
 * edited with no environment in scope.
 */
export function agentSettingsTiers(
  config: Pick<AppConfig, "global" | "repositories">,
  projectId: string | undefined,
  environment?: Pick<Environment, "agentSettings"> | null,
): AgentSettingsTiers {
  return {
    environment: environment?.agentSettings,
    repository: projectId ? config.repositories[projectId]?.agentSettings : undefined,
    global: config.global.agentSettings,
  };
}

/** The effective settings for one platform, resolved across the tiers. */
export function resolvedPlatformSettings(
  config: Pick<AppConfig, "global" | "repositories">,
  projectId: string | undefined,
  environment: Pick<Environment, "agentSettings"> | null | undefined,
  platform: AgentPlatform,
): ResolvedAgentPlatformSettings {
  return resolveAgentPlatformSettings(agentSettingsTiers(config, projectId, environment), platform);
}

/** The effective default agent, resolved across the tiers. */
export function resolvedDefaultAgent(
  config: Pick<AppConfig, "global" | "repositories">,
  projectId?: string,
  environment?: Pick<Environment, "agentSettings"> | null,
): AgentPlatform {
  return resolveDefaultAgent(agentSettingsTiers(config, projectId, environment));
}

/**
 * Resolve one action through the same environment → repository → app cascade as
 * Settings.
 *
 * An action entry outranks a generic `defaultAgent` at any tier, including a
 * narrower one. Environments persist the agent they were created with
 * unconditionally, so the opposite rule meant an action default's platform
 * never applied to a plain click while the launch dialog beside it opened on
 * that platform anyway. `CreateEnvironmentDialog` reads `newProject` through
 * here as well, so the same rule decides what a new environment preselects.
 *
 * The generic fallback is clamped to the enabled set before it is used: it is
 * only reached when the action names nothing usable, and a stale `defaultAgent`
 * naming a disabled platform must not strand the action there.
 */
export function resolvedActionDefault(
  tiers: AgentSettingsTiers,
  key: ActionDefaultKey,
  enabledAgents: readonly AgentPlatform[],
): ResolvedActionDefault {
  const configuredFallback = resolveDefaultAgent(tiers);
  const fallbackAgent = enabledAgents.includes(configuredFallback)
    ? configuredFallback
    : (enabledAgents[0] ?? configuredFallback);

  return resolveActionDefault(resolveActionDefaults(tiers), key, {
    fallbackAgent,
    enabledAgents,
  });
}

/**
 * Which tier supplies a platform field, given the tiers *above* the one being
 * edited.
 *
 * The settings panes show "Inherit (Native — from repository)" rather than a
 * bare "Inherit", so the user can tell a deliberate parent choice from a
 * shipped default before they override it.
 */
export function inheritedFrom(
  tiers: AgentSettingsTiers,
  platform: AgentPlatform,
  field: keyof AgentPlatformSettings,
): AgentSettingsTierName {
  if (tiers.environment?.platforms?.[platform]?.[field] !== undefined) return "environment";
  if (tiers.repository?.platforms?.[platform]?.[field] !== undefined) return "repository";
  if (tiers.global?.platforms?.[platform]?.[field] !== undefined) return "global";
  return "default";
}

export const TIER_LABELS: Readonly<Record<AgentSettingsTierName, string>> = Object.freeze({
  environment: "this environment",
  repository: "the repository",
  global: "app settings",
  default: "the shipped default",
});

/** Write one platform field, or clear it when `value` is undefined (inherit). */
export function withPlatformField<K extends keyof AgentPlatformSettings>(
  tier: AgentSettingsTier | undefined,
  platform: AgentPlatform,
  field: K,
  value: AgentPlatformSettings[K] | undefined,
): AgentSettingsTier {
  const platforms = { ...tier?.platforms };
  const block = { ...platforms[platform] };
  if (value === undefined) delete block[field];
  else block[field] = value;
  // An empty block means "inherit everything", which absence already says.
  if (Object.keys(block).length === 0) delete platforms[platform];
  else platforms[platform] = block;
  return { ...tier, platforms };
}

/** Apply a model pick from either Settings pane. Merely loading a stale
 * catalogue must never clear the user's saved choice. */
export function withPlatformModel(
  tier: AgentSettingsTier | undefined,
  platform: AgentPlatform,
  modelId: string,
  models: readonly AgentModelOption[],
): AgentSettingsTier {
  const model = models.find((entry) => entry.id === modelId || entry.resolvedModel === modelId);
  let next = withPlatformField(tier, platform, "model", modelId);
  if (model?.supportsSpeed !== true) {
    next = withPlatformField(next, platform, "fastMode", undefined);
  }
  // Persistent changes how long Codex works. Don't carry it to a different
  // model that doesn't advertise it as a supported effort.
  const previous = tier?.platforms?.[platform];
  if (
    platform === "codex" &&
    previous?.reasoningEffort === "persistent" &&
    previous.model !== modelId &&
    model &&
    !model.reasoningEfforts.includes("persistent")
  ) {
    next = withPlatformField(next, platform, "reasoningEffort", undefined);
  }
  return next;
}
