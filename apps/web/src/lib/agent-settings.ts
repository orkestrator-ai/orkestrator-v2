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
  migrateBuildDefault,
  normalizeAgentSettings,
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
import type { AgentReasoningOption } from "@orkestrator/protocol/native-agent";
import { effortLabel, type AgentModelOption } from "./agent-launch";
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
  // Older nodes can still send the former New environments entry.
  const upgrade = (tier?: AgentSettingsTier) =>
    tier && migrateBuildDefault(tier, config.global.enabledAgentPlatforms);
  return {
    environment: environment?.agentSettings,
    repository: upgrade(projectId ? config.repositories[projectId]?.agentSettings : undefined),
    global: upgrade(config.global.agentSettings),
  };
}

/**
 * A stored tier as the settings editors hold it.
 *
 * Older nodes can still send the former New environments entry. The editors
 * upgrade it the same way `agentSettingsTiers` does, so the pane shows the
 * agent and model launches actually use, and a save consumes the hidden entry
 * rather than writing it back over the user's edit.
 */
export function editableAgentSettings(
  tier: unknown,
  enabledPlatforms: readonly AgentPlatform[] | undefined,
): AgentSettingsTier {
  return migrateBuildDefault(normalizeAgentSettings(tier), enabledPlatforms);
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
 * that platform anyway.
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

/**
 * The reasoning levels a Settings picker offers for one model.
 *
 * When the saved model is listed in the catalogue (`modelListed`), only the
 * levels it advertises are selectable: the launch resolver drops any other
 * saved level for that model, so offering it would show a choice no launch
 * applies. A saved level the model no longer advertises is reported as
 * `unavailableEffort` instead and stays in storage (nothing here writes), so a
 * refresh that restores support selects it again. Without a listed model there
 * is nothing to judge against, so the saved level stays selectable as before.
 */
export function settingsReasoningChoices({
  efforts,
  modelListed,
  saved,
  inheritId,
  inheritLabel,
}: {
  /** The levels the model the picker describes advertises. */
  efforts: readonly string[];
  /** Whether the model a launch would use is a row in the catalogue. */
  modelListed: boolean;
  saved: string | undefined;
  /** The option id that means "no stored level" in the calling picker. */
  inheritId: string;
  inheritLabel: string;
}): {
  options: AgentReasoningOption[];
  selectedLabel: string | undefined;
  unavailableEffort: string | undefined;
} {
  const missing = saved !== undefined && saved !== "" && !efforts.includes(saved);
  const unavailableEffort = missing && modelListed ? saved : undefined;
  const ids = missing && !modelListed ? [...efforts, saved] : efforts;
  const options =
    ids.length === 0
      ? []
      : [
          { id: inheritId, label: inheritLabel },
          ...ids.map((effort) => ({ id: effort, label: effortLabel(effort) })),
        ];
  const selectedId = saved ?? inheritId;
  const selectedLabel = unavailableEffort
    ? `${effortLabel(unavailableEffort)} (not offered)`
    : options.find((option) => option.id === selectedId)?.label;
  return { options, selectedLabel, unavailableEffort };
}

/**
 * The reasoning level an action or reviewer override keeps when its model
 * changes. It follows a switch only within one platform, to a catalogued model
 * that advertises it; a different provider, an uncatalogued model or one that
 * does not advertise the level clears it, as the launch resolver would.
 */
export function reasoningEffortAfterModelSwitch(
  previous: { platform?: AgentPlatform; reasoningEffort?: string } | undefined,
  nextPlatform: AgentPlatform,
  nextModel: Pick<AgentModelOption, "reasoningEfforts"> | undefined,
): string | undefined {
  const effort = previous?.reasoningEffort;
  if (!effort || previous?.platform !== nextPlatform || !nextModel) return undefined;
  return nextModel.reasoningEfforts.includes(effort) ? effort : undefined;
}
