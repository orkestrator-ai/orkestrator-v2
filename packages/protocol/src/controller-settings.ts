/**
 * Settings a command node hands down to the nodes it controls.
 *
 * The user changes settings on the command node they are connected to, and
 * those settings apply to work on every node it controls. The command node
 * sends the inherited subset to each leaf when it attaches and whenever its
 * config changes (`sync_controller_settings`). The leaf keeps the copy from
 * every attached command node and lays the most recently changed one over its
 * own config, so a leaf-side launch that falls back to defaults uses the
 * command node's. The leaf's own values are kept underneath and come back
 * when the command node detaches.
 *
 * Only preferences travel. Machine-specific settings (paths, credentials,
 * container budgets, network policy) stay with each machine. Which agent
 * platforms are enabled belongs to each machine too, but the command node's
 * list travels beside the preferences: a leaf enables what was newly enabled
 * there in its own config and lays nothing over it
 * (`newlyEnabledAgentPlatforms`). See `docs/architecture/command-nodes.md`
 * ("Settings").
 */

import { normalizeAgentPlatforms, type AgentPlatform } from "./agent-platforms.js";
import { isBackendId, type BackendId } from "./federation.js";

export const SYNC_CONTROLLER_SETTINGS_COMMAND = "sync_controller_settings";

/** Global config keys a command node's settings override on its leaves. */
export const INHERITED_GLOBAL_SETTING_KEYS = [
  "agentSettings",
  "favoriteModels",
  "reviewInstruction",
  "reviewLensPresets",
  "reviewTestCoverage",
  "addressFindingsRepairsPreExisting",
  "openCodeModelProviders",
  "codexMaxConcurrentThreads",
  "claudeBackgroundCommandLimitHours",
  "sessionTitleGeneration",
  "terminalAppearance",
  "terminalScrollback",
  "terminalLinkDefaultTarget",
  "agentMessaging",
  "autoSteer",
  // The automatic-account ticks, by email. Each machine applies them to its own logins.
  "agentAccountAutoSwitch",
  "usageLimitAutoResume",
] as const;

export type InheritedGlobalSettingKey = (typeof INHERITED_GLOBAL_SETTING_KEYS)[number];

/** The inherited subset of a global config. Values are validated by the leaf's own normalizers. */
export type InheritedGlobalSettings = Partial<Record<InheritedGlobalSettingKey, unknown>>;

/** What a command node sends: the preferences, and the agent platforms it has enabled. */
export type HandedDownSettings = InheritedGlobalSettings & { enabledAgentPlatforms?: unknown };

/** Bound on one command node's serialized settings. */
export const MAX_INHERITED_SETTINGS_BYTES = 256 * 1024;

/** The inherited keys present in a global config. */
export function pickInheritedGlobalSettings(global: object): InheritedGlobalSettings {
  const source = global as Record<string, unknown>;
  const picked: InheritedGlobalSettings = {};
  for (const key of INHERITED_GLOBAL_SETTING_KEYS) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  return picked;
}

/** What a command node hands down from its global config. */
export function pickHandedDownSettings(global: object): HandedDownSettings {
  const { enabledAgentPlatforms } = global as HandedDownSettings;
  return {
    ...pickInheritedGlobalSettings(global),
    ...(enabledAgentPlatforms === undefined ? {} : { enabledAgentPlatforms }),
  };
}

/**
 * The agent platforms in settings a command node sent, or `undefined` from one
 * that does not send them. Platforms this release does not know are dropped.
 */
export function handedDownAgentPlatforms(settings: unknown): AgentPlatform[] | undefined {
  const value = (settings as HandedDownSettings | null | undefined)?.enabledAgentPlatforms;
  return Array.isArray(value) ? normalizeAgentPlatforms(value, []) : undefined;
}

/**
 * The platforms a leaf takes over: those its command node has enabled and had
 * not when it last sent its list. A command node that was just attached sent
 * nothing before, so all of its platforms are new. One whose settings were kept
 * here without a list (from before lists were sent) has none that are known to
 * be new; its list is only remembered.
 */
export function newlyEnabledAgentPlatforms(
  previous: Pick<ControllerSettingsEntry, "enabledAgentPlatforms"> | undefined,
  platforms: readonly AgentPlatform[],
): AgentPlatform[] {
  const known = previous ? (previous.enabledAgentPlatforms ?? platforms) : [];
  return platforms.filter((platform) => !known.includes(platform));
}

/**
 * Accept settings sent by a command node: a plain JSON object, inherited
 * keys only (others are dropped), within the size bound.
 */
export function parseInheritedGlobalSettings(value: unknown): InheritedGlobalSettings {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new Error("Expected settings to be an object.");
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error("Settings must be plain JSON.");
  }
  if (new TextEncoder().encode(serialized).byteLength > MAX_INHERITED_SETTINGS_BYTES) {
    throw new Error("Settings are too large.");
  }
  const parsed: unknown = JSON.parse(serialized);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected settings to be an object.");
  }
  return pickInheritedGlobalSettings(parsed);
}

/** One command node's settings, as a leaf keeps them. */
export interface ControllerSettingsEntry {
  controllerId: BackendId;
  settings: InheritedGlobalSettings;
  /** When the leaf last received a change to them. */
  changedAt: string;
  /**
   * The command node's enabled platforms that this leaf has dealt with, so that
   * one the user disables here stays disabled. Never laid over the leaf's own.
   */
  enabledAgentPlatforms?: AgentPlatform[];
}

export interface ControllerSettingsStore {
  version: 1;
  entries: ControllerSettingsEntry[];
}

export function emptyControllerSettingsStore(): ControllerSettingsStore {
  return { version: 1, entries: [] };
}

/** Read a stored copy, dropping entries that no longer parse. */
export function parseControllerSettingsStore(value: unknown): ControllerSettingsStore {
  if (!value || typeof value !== "object") return emptyControllerSettingsStore();
  const entries = (value as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return emptyControllerSettingsStore();
  const parsed: ControllerSettingsEntry[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (
      !isBackendId(record.controllerId) ||
      typeof record.changedAt !== "string" ||
      !Number.isFinite(Date.parse(record.changedAt))
    )
      continue;
    const enabledAgentPlatforms = handedDownAgentPlatforms(record);
    try {
      parsed.push({
        controllerId: record.controllerId,
        settings: parseInheritedGlobalSettings(record.settings),
        changedAt: record.changedAt,
        ...(enabledAgentPlatforms ? { enabledAgentPlatforms } : {}),
      });
    } catch {
      // A corrupt entry is dropped; the command node sends it again on its next attach.
    }
  }
  return { version: 1, entries: parsed };
}

/** Which command node's settings a leaf is using, for its own status. */
export interface InheritedSettingsSource {
  controllerId: BackendId;
  displayName: string;
  changedAt: string;
}
