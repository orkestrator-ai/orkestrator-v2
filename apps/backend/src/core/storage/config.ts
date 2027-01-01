import type { GitHubIntent } from "./github-delivery.js";
import {
  coordinatorWebResearchSetting,
  normalizeCoordinatorResearchMcpServers,
} from "@orkestrator/protocol/coordinator-web-research";
import * as shared from "./shared.js";
import path from "node:path";
import { WORKER_GITHUB_GIT_CONFIG } from "../portable-worker.js";
import { isDeepStrictEqual } from "node:util";
import {
  INHERITED_GLOBAL_SETTING_KEYS,
  type InheritedGlobalSettings,
} from "@orkestrator/protocol/controller-settings";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { migrateBuildDefault, normalizeAgentSettings } from "@orkestrator/protocol/agent-settings";
import { withCoordinatorAccountSwitchGrant } from "@orkestrator/protocol/coordinator-account-switch-grant";
import { normalizeDebugLogRetentionDays } from "@orkestrator/protocol/debug-logging";
import {
  logDetailExpiryAction,
  logDetailIsRaised,
  nextLogDetailExpiresAt,
  parseLogDetail,
  resolveLogDetail,
  type LogDetailExpiryAction,
} from "@orkestrator/protocol/log-policy";
import { isBuildIntent } from "@orkestrator/protocol/environment-interaction";
import { isReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { isMultiReviewEngine } from "@orkestrator/protocol/multi-review";
import { normalizeNotificationSoundSettings } from "@orkestrator/protocol/notification-sounds";
import {
  COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION,
  coordinatorProviderTierSetting,
  normalizeCoordinatorProviderTierDefaultVersion,
} from "../coordinator/index.js";
import { normalizeTerminalHistoryRetention } from "@orkestrator/protocol/terminal-history";
import {
  globalSettingSources,
  unmetResetExpectations,
  type GlobalSettingSources,
  type ResetSettingExpectation,
  type ResettableGlobalSettingKey,
} from "@orkestrator/protocol/setting-sources";
import {
  MAX_SSH_AGENT_SOCKET_PATH_CHARS,
  SSH_AGENT_SOCKET_PATH_ERROR_MESSAGES,
} from "@orkestrator/protocol/ssh-agent-socket";
import { MAX_DEFAULT_PROJECTS_DIRECTORY_CHARS } from "@orkestrator/protocol/project-copy";
import {
  createHash,
  defaultConfig,
  defaultRepositoryConfig,
  AGENT_MODEL_CATALOG_RECONFIRM_INTERVAL_MS,
  firstEnabledAgentPlatform,
  fs,
  getUnscopedLegacyOpenCodeModelCatalog,
  isMissingFileError,
  isRecord,
  normalizeAcpModelCatalogEntries,
  normalizeAgentPlatforms,
  normalizeClaudeModelCatalogEntries,
  normalizeCodexModelCatalogEntries,
  normalizeOpenCodeConnectedProviderIds,
  normalizeOpenCodeModelCatalogEntries,
  normalizeOpenCodeModelCatalogProjectId,
  normalizePersistedConfig,
  parseHostModelCatalogChecks,
  parseOpenCodeHostModelIds,
  parseOpenCodeModelCatalogStore,
  parsePersistedAgentModelCatalogCache,
  parseStoredDesktopConnections,
  validateConfigReviewInstruction,
  validateGlobalReviewInstruction,
} from "./shared.js";
import type {
  AgentModelCatalogSource,
  HostModelCatalogCheck,
  HostModelCatalogChecks,
} from "./shared-model-catalogs.js";
import {
  REVIEW_LENS_LABEL_MAX_CHARS,
  REVIEW_LENS_PRESETS_MAX,
  isReviewLensPresetList,
  sanitizeReviewLensPresets,
} from "@orkestrator/protocol/review-lens";
import type { StorageContext } from "./context.js";
import type { AgentAccountsRepository } from "./agent-accounts.js";
import { agentAccountLoginKey } from "../agent-accounts/index.js";
import type { StorageFiles } from "./files.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

/** Beside config.json: present while this machine denies Orkestrator home reads. */
const HOME_ACCESS_DENIAL_FILE = "orkestrator-home-access-denied";

const log = createLogger("storage");
type AgentInteractionOrigin = shared.AgentInteractionOrigin;
type AgentInteractionPolicy = shared.AgentInteractionPolicy;
type AgentInteractionResolutionJournal = shared.AgentInteractionResolutionJournal;
type StoredDesktopConnections = shared.StoredDesktopConnections;
type FeaturePlanningRecord = shared.FeaturePlanningRecord;
type BuildPipelineAgent = shared.BuildPipelineAgent;
type PaneLayoutMergeInput = shared.PaneLayoutMergeInput;
type PaneLayoutSelectionIntent = shared.PaneLayoutSelectionIntent;
type ConditionalResourceSnapshot<T> = shared.ConditionalResourceSnapshot<T>;
type ResourceChange = shared.ResourceChange;
type ResourceKind = shared.ResourceKind;
type ResourceManifestKind = shared.ResourceManifestKind;
type ResourceRevisionManifest = shared.ResourceRevisionManifest;
type ResourceRevisionMap = shared.ResourceRevisionMap;
type ResourceSnapshotRevision = shared.ResourceSnapshotRevision;
type AgentModel = shared.AgentModel;
type AgentActivityState = shared.AgentActivityState;
type AgentActivitySource = shared.AgentActivitySource;
type AgentModelCatalogCache = shared.AgentModelCatalogCache;
type AppConfig = shared.AppConfig;

// Kept in config.json so override intent and the value commit under the same
// lock and rename. This metadata is never part of the renderer's AppConfig.
interface PersistedConfig extends AppConfig {
  githubIntent?: GitHubIntent;
  /**
   * Per project, a new value each time Authorized merge leaves On request. A
   * merge request from before no longer matches it, whatever else fails. Never
   * pruned: a project without its value would match older requests again.
   */
  mergeRequestEpochs?: Record<string, string>;
  settingOverrides?: { explicit: string[]; unknown: string[]; fields?: string[] };
}

function trackedSettingFields(global: Record<string, unknown>): Map<string, unknown> {
  const fields = new Map<string, unknown>();
  for (const [name, value] of Object.entries(
    normalizeNotificationSoundSettings(global.notificationSounds),
  )) {
    fields.set(`notificationSounds.${name}`, value);
  }
  const agents = normalizeAgentSettings(global.agentSettings);
  if (agents.defaultAgent) fields.set("agentSettings.defaultAgent", agents.defaultAgent);
  for (const [platform, settings] of Object.entries(agents.platforms ?? {})) {
    for (const [name, value] of Object.entries(settings)) {
      fields.set(`agentSettings.platforms.${platform}.${name}`, value);
    }
  }
  return fields;
}

function legacySettingOverrides(
  config: PersistedConfig | null,
): NonNullable<PersistedConfig["settingOverrides"]> {
  const explicit: string[] = [];
  const unknown: string[] = [];
  const fields: string[] = [];
  if (config && isRecord(config.global)) {
    const defaults = normalizePersistedConfig(defaultConfig()).global as unknown as Record<
      string,
      unknown
    >;
    const normalized = normalizePersistedConfig(config).global as unknown as Record<
      string,
      unknown
    >;
    for (const key of globalSettingSources(config.global, null).storedKeys) {
      if (isDeepStrictEqual(normalized[key], defaults[key])) unknown.push(key);
      else explicit.push(key);
    }
    const defaultFields = trackedSettingFields(defaults);
    for (const [key, value] of trackedSettingFields(config.global)) {
      if (
        key.startsWith("notificationSounds.") &&
        (!isRecord(config.global.notificationSounds) ||
          !Object.hasOwn(config.global.notificationSounds, key.split(".")[1]!))
      )
        continue;
      if (isDeepStrictEqual(value, defaultFields.get(key))) unknown.push(key);
      else fields.push(key);
    }
  }
  return { explicit, unknown, fields };
}

type ClaudeModelCatalogSnapshot = shared.ClaudeModelCatalogSnapshot;
type ClaudeModelCatalogEntry = shared.ClaudeModelCatalogEntry;
type CodexModelCatalogEntry = shared.CodexModelCatalogEntry;
type CodexReasoningEffort = shared.CodexReasoningEffort;
type Environment = shared.Environment;
type EnvironmentStatus = shared.EnvironmentStatus;
type EnvironmentType = shared.EnvironmentType;
type OpenCodeModelCatalogEntry = shared.OpenCodeModelCatalogEntry;
type OpenCodeModelCatalogSnapshot = shared.OpenCodeModelCatalogSnapshot;
type PortMapping = shared.PortMapping;
type PrState = shared.PrState;
type Project = shared.Project;
type PersistedPaneLayout = shared.PersistedPaneLayout;
type PersistedMultiReviewWorkflow = shared.PersistedMultiReviewWorkflow;
type PersistedBuildPipeline = shared.PersistedBuildPipeline;
type PersistedNativeAgentSession = shared.PersistedNativeAgentSession;
type PersistedNativeAgentPendingDispatch = shared.PersistedNativeAgentPendingDispatch;
type PersistedComposeDraft = shared.PersistedComposeDraft;
type PersistedFileDraft = shared.PersistedFileDraft;
type PersistedPromptQueue = shared.PersistedPromptQueue;
type PersistedAgentHandoff = shared.PersistedAgentHandoff;
type RepositoryConfig = shared.RepositoryConfig;
type Session = shared.Session;
type SessionType = shared.SessionType;
type JsonRecord = shared.JsonRecord;
type KanbanComment = shared.KanbanComment;
type KanbanImage = shared.KanbanImage;
type KanbanStatus = shared.KanbanStatus;
type MutablePaneLayoutLeaf = shared.MutablePaneLayoutLeaf;
type KanbanTask = shared.KanbanTask;
type ProjectNotes = shared.ProjectNotes;
type FeaturePlanStatus = shared.FeaturePlanStatus;
type FeaturePlanMessage = shared.FeaturePlanMessage;
type FeatureStoryCard = shared.FeatureStoryCard;
type FeaturePlan = shared.FeaturePlan;
type LinearAuth = shared.LinearAuth;
type LinearCompletionComment = shared.LinearCompletionComment;
type GitHubCompletionComment = shared.GitHubCompletionComment;
type LoadedNativeAgentSessions = shared.LoadedNativeAgentSessions;
type PersistedOpenCodeModelCatalogStore = shared.PersistedOpenCodeModelCatalogStore;
type ResourceChangeListener = shared.ResourceChangeListener;

export type StorageLayerTypes = [
  AgentInteractionOrigin,
  AgentInteractionPolicy,
  AgentInteractionResolutionJournal,
  StoredDesktopConnections,
  FeaturePlanningRecord,
  BuildPipelineAgent,
  PaneLayoutMergeInput,
  PaneLayoutSelectionIntent,
  ConditionalResourceSnapshot<unknown>,
  ResourceChange,
  ResourceKind,
  ResourceManifestKind,
  ResourceRevisionManifest,
  ResourceRevisionMap,
  ResourceSnapshotRevision,
  AgentModel,
  AgentActivityState,
  AgentActivitySource,
  AgentModelCatalogCache,
  AppConfig,
  ClaudeModelCatalogSnapshot,
  ClaudeModelCatalogEntry,
  CodexModelCatalogEntry,
  CodexReasoningEffort,
  Environment,
  EnvironmentStatus,
  EnvironmentType,
  OpenCodeModelCatalogEntry,
  OpenCodeModelCatalogSnapshot,
  PortMapping,
  PrState,
  Project,
  PersistedPaneLayout,
  PersistedMultiReviewWorkflow,
  PersistedBuildPipeline,
  PersistedNativeAgentSession,
  PersistedNativeAgentPendingDispatch,
  PersistedComposeDraft,
  PersistedFileDraft,
  PersistedPromptQueue,
  PersistedAgentHandoff,
  RepositoryConfig,
  Session,
  SessionType,
  JsonRecord,
  KanbanComment,
  KanbanImage,
  KanbanStatus,
  MutablePaneLayoutLeaf,
  KanbanTask,
  ProjectNotes,
  FeaturePlanStatus,
  FeaturePlanMessage,
  FeatureStoryCard,
  FeaturePlan,
  LinearAuth,
  LinearCompletionComment,
  GitHubCompletionComment,
  LoadedNativeAgentSessions,
  PersistedOpenCodeModelCatalogStore,
  ResourceChangeListener,
];

function openCodeCatalogVersion(models: readonly OpenCodeModelCatalogEntry[]): string {
  return createHash("sha256").update(JSON.stringify(models)).digest("hex");
}

/**
 * Replace inherited preferences with product defaults before layering a
 * controller snapshot or validating only the machine settings in a save.
 */
function withDefaultInheritedSettings(global: AppConfig["global"]): AppConfig["global"] {
  const values = { ...global } as unknown as Record<string, unknown>;
  const defaults = defaultConfig().global as unknown as Record<string, unknown>;
  for (const key of INHERITED_GLOBAL_SETTING_KEYS) {
    delete values[key];
    if (defaults[key] !== undefined) values[key] = defaults[key];
  }
  return values as unknown as AppConfig["global"];
}

/**
 * "Keep raised detail" and the backend-owned expiry, for every write of this
 * machine's global settings. A save that omits the keep choice (a client that
 * predates it) keeps the stored one; the expiry is always recomputed, so a
 * client cannot set it and one that predates it still gets one when it raises
 * detail. Detail back at `info` drops both: keeping applies to one investigation.
 */
function settleLogDetailExpiry(
  next: AppConfig["global"],
  stored: AppConfig["global"],
  nowMs: number,
): void {
  if (next.logDetailKeepRaised === undefined && stored.logDetailKeepRaised !== undefined)
    next.logDetailKeepRaised = stored.logDetailKeepRaised;
  if (!logDetailIsRaised(resolveLogDetail(next))) delete next.logDetailKeepRaised;
  const expiresAt = nextLogDetailExpiresAt(next, stored, nowMs);
  if (expiresAt) next.logDetailExpiresAt = expiresAt;
  else delete next.logDetailExpiresAt;
}

export class ConfigRepository {
  constructor(
    private readonly context: StorageContext,
    private readonly files: StorageFiles,
    private readonly agentAccounts: AgentAccountsRepository,
  ) {}

  enqueueConfigMutation<T>(operation: () => Promise<T>): Promise<T> {
    return this.context.serialize(this.files.configFile(), "configuration storage", operation);
  }

  /**
   * The settings of the command node this node follows while it is a leaf
   * (see `@orkestrator/protocol/controller-settings`). Set by the backend;
   * `null` (or a provider returning `null`) means this node's own settings.
   */
  inheritedGlobalSettings: (() => InheritedGlobalSettings | null) | null = null;

  /**
   * The settings this node works with: its own config, with the inherited
   * settings of its command node laid over it while it is a leaf. Writers
   * use `loadOwnConfig`, so inherited values are never persisted here.
   */
  async loadConfig(): Promise<AppConfig> {
    return this.withInheritedSettings(await this.loadOwnConfig());
  }

  /** The command node's settings changed: everything that reads config re-reads it. */
  announceInheritedSettingsChanged(): void {
    this.context.changes.announce("config", "app");
  }

  private withInheritedSettings(config: AppConfig): AppConfig {
    const inherited = this.inheritedGlobalSettings?.() ?? null;
    if (!inherited) return config;
    // Each snapshot is complete: omitted preferences mean product defaults,
    // never the leaf's persisted override.
    const global = {
      ...withDefaultInheritedSettings(config.global),
      ...inherited,
    } as AppConfig["global"];
    if (typeof global.addressFindingsRepairsPreExisting !== "boolean") {
      delete global.addressFindingsRepairsPreExisting;
    }
    if (!isReviewTestCoverageMode(global.reviewTestCoverage)) delete global.reviewTestCoverage;
    // The command node's default agent may not be enabled on this node. An
    // older command node can also still send the former New environments
    // entry, which has to become the build default here exactly as it does
    // in the renderer, or the two would launch different agents.
    const enabled = normalizeAgentPlatforms(global.enabledAgentPlatforms, []);
    const agentSettings = migrateBuildDefault(
      normalizeAgentSettings(global.agentSettings),
      enabled.length > 0 ? enabled : undefined,
    );
    global.agentSettings =
      enabled.length > 0
        ? {
            ...agentSettings,
            defaultAgent: firstEnabledAgentPlatform(enabled, agentSettings.defaultAgent),
          }
        : agentSettings;
    return { ...config, global };
  }

  /**
   * A whole-config save echoes back what `loadConfig` returned, inherited
   * values included. Those are the command node's, so this node keeps its
   * own value for every inherited key the save did not change.
   */
  private keepOwnInheritedValues(
    incoming: AppConfig["global"],
    own: AppConfig["global"],
  ): AppConfig["global"] {
    const inherited = this.inheritedGlobalSettings?.() ?? null;
    if (!inherited) return incoming;
    const effective = this.withInheritedSettings({
      version: "",
      global: own,
      repositories: {},
    }).global as unknown as Record<string, unknown>;
    const next = { ...incoming } as unknown as Record<string, unknown>;
    const ownValues = own as unknown as Record<string, unknown>;
    for (const key of INHERITED_GLOBAL_SETTING_KEYS) {
      if (!isDeepStrictEqual(next[key], effective[key])) continue;
      if (ownValues[key] === undefined) delete next[key];
      else next[key] = ownValues[key];
    }
    return next as unknown as AppConfig["global"];
  }

  onGitHubIntent?: () => void;

  async githubIntent() {
    return (await this.readStoredConfig())?.githubIntent;
  }

  /** The project's current On request period; undefined until it was once turned off. */
  async mergeRequestEpoch(projectId: string): Promise<string | undefined> {
    return (await this.readStoredConfig())?.mergeRequestEpochs?.[projectId];
  }

  private async readStoredConfig(): Promise<PersistedConfig | null> {
    try {
      await fs.access(this.files.configFile());
    } catch (error) {
      if (isMissingFileError(error)) return null;
      throw error;
    }
    const stored = await this.context.loadJsonCached<PersistedConfig | null>(
      this.files.configFile(),
      defaultConfig,
    );
    if (stored === null) throw new Error("Invalid saved configuration");
    return stored;
  }

  /** Every config writer holds the same lock. The patch also names edits equal to a default. */
  private async persistConfig(
    config: AppConfig,
    intent: {
      set?: readonly string[];
      unset?: readonly string[];
      migration?: boolean;
      newGitHubIntent?: boolean;
    } = {},
  ): Promise<void> {
    const previous = await this.readStoredConfig();
    const old = normalizePersistedConfig(previous ?? defaultConfig()).global as unknown as Record<
      string,
      unknown
    >;
    const next = config.global as unknown as Record<string, unknown>;
    // A write that omits the key (a migration of a recovered copy, say) keeps
    // a recorded denial; only an explicit unset or reset removes it.
    if (
      next.orkestratorHomeAccess === undefined &&
      !intent.unset?.includes("orkestratorHomeAccess") &&
      (await this.homeAccessDenialRecorded())
    )
      next.orkestratorHomeAccess = false;
    const keys = globalSettingSources(next, null).storedKeys;
    const tracked = previous?.settingOverrides ?? legacySettingOverrides(previous);
    const explicit = new Set(tracked.explicit);
    const unknown = new Set(tracked.unknown);
    const set = new Set(intent.set);
    const removed = new Set(intent.unset);
    for (const key of keys) {
      if (removed.has(key)) {
        explicit.delete(key);
        unknown.delete(key);
      } else if (set.has(key) || (!intent.migration && !isDeepStrictEqual(next[key], old[key]))) {
        explicit.add(key);
        unknown.delete(key);
      }
    }
    const fields = new Set(tracked.fields);
    const currentFields = trackedSettingFields(next);
    if (!intent.migration) {
      const previousFields = trackedSettingFields(old);
      for (const [key, value] of currentFields) {
        if (!isDeepStrictEqual(previousFields.get(key), value)) {
          fields.add(key);
          unknown.delete(key);
        }
      }
    }
    const retainedField = (key: string) =>
      currentFields.has(key) && keys.includes(key.split(".")[0]!);
    // The intent and credential share the config lock and atomic rename.
    // Ignore any caller-supplied metadata, including whole-object saves.
    const changed =
      intent.newGitHubIntent ||
      old.githubToken !== next.githubToken ||
      old.containerGitHubCredential !== next.containerGitHubCredential;
    const githubIntent = changed
      ? {
          operationId: crypto.randomUUID(),
          sequence: Math.max(Date.now(), (previous?.githubIntent?.sequence ?? 0) + 1),
        }
      : previous?.githubIntent;
    // Projects whose merge requests end with this save.
    const leftOnRequest = Object.entries(previous?.repositories ?? {}).flatMap(
      ([projectId, { authorizedMerge }]) =>
        authorizedMerge === "on-request" &&
        config.repositories?.[projectId]?.authorizedMerge !== "on-request"
          ? [projectId]
          : [],
    );
    const mergeRequestEpochs = {
      ...previous?.mergeRequestEpochs,
      ...Object.fromEntries(leftOnRequest.map((projectId) => [projectId, crypto.randomUUID()])),
    };
    // A denial is also kept outside config.json, written before it, so that
    // recovering config.json from an older backup cannot restore access.
    const homeDenied =
      next.orkestratorHomeAccess !== undefined && next.orkestratorHomeAccess !== true;
    if (homeDenied) await this.writeHomeAccessDenial();
    await this.context.saveSensitiveJson(this.files.configFile(), {
      ...config,
      githubIntent,
      mergeRequestEpochs:
        Object.keys(mergeRequestEpochs).length > 0 ? mergeRequestEpochs : undefined,
      settingOverrides: {
        explicit: keys.filter((key) => explicit.has(key)),
        unknown: [...unknown].filter((key) => keys.includes(key) || retainedField(key)).sort(),
        fields: [...fields].filter(retainedField).sort(),
      },
    } satisfies PersistedConfig);
    if (!homeDenied) await fs.rm(this.homeAccessDenialFile(), { force: true });
    if (changed) this.onGitHubIntent?.();
    for (const projectId of leftOnRequest) await this.onMergeRequestsOff?.(projectId);
  }

  /**
   * A project's Authorized merge left On request, and its earlier requests do
   * not count any more (`mergeRequestEpochs`). This removes them. Must not reject.
   */
  onMergeRequestsOff: ((projectId: string) => Promise<void>) | undefined;

  private homeAccessDenialFile(): string {
    return path.join(path.dirname(this.files.configFile()), HOME_ACCESS_DENIAL_FILE);
  }

  private async writeHomeAccessDenial(): Promise<void> {
    const file = this.homeAccessDenialFile();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const handle = await fs.open(file, "w", 0o600);
    try {
      await handle.writeFile("denied\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  /** Whether a denial marker exists; an unreadable marker counts as a denial. */
  private async homeAccessDenialRecorded(): Promise<boolean> {
    try {
      await fs.lstat(this.homeAccessDenialFile());
      return true;
    } catch (error) {
      return !isMissingFileError(error);
    }
  }

  /**
   * Whether Orkestrator may read this machine's home folder, decided only from
   * authoritative state. A recorded denial, an unreadable or invalid
   * config.json, or any stored value other than `true` denies. Only a
   * readable config.json without the key (or no config.json at all, a fresh
   * install) follows the default of on. Backups and cached values are never
   * consulted, so recovery from a stale copy cannot restore access.
   */
  async orkestratorHomeAccessAllowed(): Promise<boolean> {
    if (await this.homeAccessDenialRecorded()) return false;
    let raw: string;
    try {
      raw = await fs.readFile(this.files.configFile(), "utf8");
    } catch (error) {
      if (!isMissingFileError(error)) return false;
      // No config.json at all: a fresh install, unless backups show one existed.
      for (const backup of this.context.jsonBackupPaths(this.files.configFile())) {
        if (
          await fs.lstat(backup).then(
            () => true,
            (e: unknown) => !isMissingFileError(e),
          )
        )
          return false;
      }
      return true;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!isRecord(parsed) || !isRecord(parsed.global)) return false;
    const value = parsed.global.orkestratorHomeAccess;
    return value === undefined || value === true;
  }

  /** A recorded denial outranks a config.json recovered from an older backup. */
  private async withRecordedHomeDenial(config: AppConfig): Promise<AppConfig> {
    if (config.global?.orkestratorHomeAccess === false) return config;
    if (!(await this.homeAccessDenialRecorded())) return config;
    return { ...config, global: { ...config.global, orkestratorHomeAccess: false } };
  }

  /** This node's own persisted config, without anything inherited from a command node. */
  async loadOwnConfig(): Promise<AppConfig> {
    const stored = await this.readStoredConfig();
    const {
      settingOverrides: _settingOverrides,
      githubIntent: _intent,
      mergeRequestEpochs: _epochs,
      ...config
    } = stored ?? (defaultConfig() as PersistedConfig);
    const normalized = await this.withRecordedHomeDenial(normalizePersistedConfig(config));
    if (stored) return normalized;
    const sidecar = await this.context.loadJson<unknown>(
      this.files.agentPlatformsFile(),
      () => null,
    );
    if (!sidecar || !isRecord(sidecar)) return normalized;
    const enabledAgentPlatforms = normalizeAgentPlatforms(sidecar.enabled, []);
    return enabledAgentPlatforms.length === 0
      ? normalized
      : {
          ...normalized,
          global: {
            ...normalized.global,
            enabledAgentPlatforms,
            agentSettings: {
              ...normalized.global.agentSettings,
              defaultAgent: firstEnabledAgentPlatform(
                enabledAgentPlatforms,
                normalized.global.agentSettings?.defaultAgent,
              ),
            },
          },
        };
  }

  /**
   * `config.json` holds the provider secrets and each backup copies them. Saves
   * write both 0600, but a file left wider by an older build or a restore would
   * stay that way until the next save, so every start tightens them. A mode that
   * cannot be changed is logged rather than stopping the backend.
   */
  async restrictConfigFileModes(): Promise<void> {
    const config = this.files.configFile();
    const files = [config, ...this.context.jsonBackupPaths(config)];
    // Atomic saves can survive a crash before rename/cleanup. Keep remnants
    // (another backend may still be writing one), but restrict their modes too.
    try {
      const entries = await fs.readdir(path.dirname(config), { withFileTypes: true });
      for (const entry of entries) {
        if (
          entry.isFile() &&
          /^\.config\.json(?:\.bak\.[1-5])?\.(?:recovery\.)?[0-9a-f-]{36}\.tmp$/i.test(entry.name)
        ) {
          files.push(path.join(path.dirname(config), entry.name));
        }
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        log.warn("config.restrict-mode-failed", {
          error: formatLogError(error, { message: false }),
        });
      }
    }
    for (const file of files) {
      await fs.chmod(file, 0o600).catch((error: unknown) => {
        if (isMissingFileError(error)) return;
        log.warn("config.restrict-mode-failed", {
          error: formatLogError(error, { message: false }),
        });
      });
    }
  }

  /**
   * Persist the one-shot schema migration before services begin concurrent
   * reads. Re-read under the same cross-process lock used by every config
   * writer so a stale migration snapshot cannot revert a settings save.
   */
  async migrateConfigSchema(): Promise<void> {
    await this.enqueueConfigMutation(async () => {
      const configExists = await fs.access(this.files.configFile()).then(
        () => true,
        () => false,
      );
      if (!configExists) return;
      const current = await this.context.loadJsonCached<AppConfig>(
        this.files.configFile(),
        defaultConfig,
      );
      const normalized = normalizePersistedConfig(current);
      if (normalized === current) return;
      await this.persistConfig(normalized, { migration: true });
    });
  }

  async saveConfig(
    config: AppConfig,
    options: { preserveCredentials?: boolean } = {},
  ): Promise<void> {
    const validated = validateConfigReviewInstruction(config);
    await this.enqueueConfigMutation(async () => {
      const own = await this.loadOwnConfig();
      const current = options.preserveCredentials ? own : null;
      const kept = this.keepOwnInheritedValues(validated.global, own.global);
      // A save that predates the split of the logging setting keeps the stored one.
      const ownGlobal =
        kept.logDetail === undefined && own.global.logDetail !== undefined
          ? { ...kept, logDetail: own.global.logDetail }
          : kept;
      // Only the dedicated setter may change this machine's standing permission.
      delete ownGlobal.coordinatorAccountSwitchGrant;
      if (own.global.coordinatorAccountSwitchGrant !== undefined)
        ownGlobal.coordinatorAccountSwitchGrant = own.global.coordinatorAccountSwitchGrant;
      // Older clients must not erase the user's container credential choice.
      if (ownGlobal.containerGitHubCredential === undefined)
        ownGlobal.containerGitHubCredential = own.global.containerGitHubCredential;
      // Nor this machine's home access opt-out.
      if (ownGlobal.orkestratorHomeAccess === undefined)
        ownGlobal.orkestratorHomeAccess = own.global.orkestratorHomeAccess;
      if (
        ownGlobal.orkestratorHomeAccess !== undefined &&
        typeof ownGlobal.orkestratorHomeAccess !== "boolean"
      )
        throw new Error("Orkestrator home folder access must be on or off");
      settleLogDetailExpiry(ownGlobal, own.global, Date.now());
      const next = current
        ? {
            ...validated,
            global: {
              ...ownGlobal,
              ...(current.global.githubToken ? { githubToken: current.global.githubToken } : {}),
              ...(current.global.anthropicApiKey
                ? { anthropicApiKey: current.global.anthropicApiKey }
                : {}),
              ...(current.global.cursorApiKey ? { cursorApiKey: current.global.cursorApiKey } : {}),
              ...(current.global.openCodeZenApiKey
                ? { openCodeZenApiKey: current.global.openCodeZenApiKey }
                : {}),
            },
          }
        : { ...validated, global: ownGlobal };
      await this.persistConfig(next);
    });
    this.context.changes.announce("config", "app");
  }

  private async activeCodexCatalogKey(): Promise<string> {
    const accounts = await this.agentAccounts.loadAgentAccounts();
    return agentAccountLoginKey(accounts.active.codex, accounts.loginGeneration?.codex);
  }

  private async readAgentModelCatalogCache() {
    const persisted = await this.context.loadJson<unknown>(
      this.files.agentModelCatalogFile(),
      () => null,
    );
    return {
      cache: parsePersistedAgentModelCatalogCache(persisted),
      // Older host probes used the inherited host login.
      codexAccountKey:
        isRecord(persisted) && typeof persisted.codexAccountKey === "string"
          ? persisted.codexAccountKey
          : agentAccountLoginKey(),
      checks: parseHostModelCatalogChecks(isRecord(persisted) ? persisted.hostChecks : undefined),
    };
  }

  async getHostModelCatalogChecks(): Promise<HostModelCatalogChecks> {
    return (await this.readAgentModelCatalogCache()).checks;
  }

  /** Record that this host's agent confirmed its catalogue, without saving one here. */
  confirmHostModelCatalog(agent: AgentPlatform, version: string): Promise<void> {
    return this.updateHostModelCatalogCheck(agent, { version, at: new Date().toISOString() });
  }

  /** Make the platform's saved catalogue due for a download, whatever its age. */
  forgetHostModelCatalogCheck(agent: AgentPlatform): Promise<void> {
    return this.updateHostModelCatalogCheck(agent, undefined);
  }

  private updateHostModelCatalogCheck(
    agent: AgentPlatform,
    check: HostModelCatalogCheck | undefined,
  ): Promise<void> {
    return this.context.serialize(
      this.files.agentModelCatalogFile(),
      "Agent model catalogue storage",
      async () => {
        const { cache, codexAccountKey, checks } = await this.readAgentModelCatalogCache();
        if (!check && !checks[agent]) return;
        const { [agent]: _previous, ...others } = checks;
        await this.saveAgentModelCatalogs(
          cache,
          codexAccountKey,
          check ? { ...others, [agent]: check } : others,
        );
      },
    );
  }

  private saveAgentModelCatalogs(
    cache: AgentModelCatalogCache,
    codexAccountKey: string | undefined,
    hostChecks: HostModelCatalogChecks,
  ): Promise<void> {
    return this.context.saveJson(this.files.agentModelCatalogFile(), {
      ...cache,
      ...(cache.codex ? { codexAccountKey } : {}),
      ...(Object.keys(hostChecks).length > 0 ? { hostChecks } : {}),
    });
  }

  /** Tell clients a platform's saved catalogue changed, so open pickers read it again. */
  announceModelCatalogChanged(agent: AgentPlatform): void {
    this.context.changes.announce("model-catalog", agent);
  }

  async getAgentModelCatalogCache(): Promise<AgentModelCatalogCache> {
    const { cache, codexAccountKey } = await this.readAgentModelCatalogCache();
    if (cache.codex && codexAccountKey !== (await this.activeCodexCatalogKey())) {
      delete cache.codex;
    }
    return cache;
  }

  /** `StorageService`'s overloads pair each agent with its model type. */
  async cacheAgentModelCatalog(
    agent: "claude" | "codex" | "cursor" | "grok" | "pi" | "antigravity",
    models: ClaudeModelCatalogEntry[] | CodexModelCatalogEntry[] | AgentModel[],
    { hostVersion, fillOnly = false }: AgentModelCatalogSource = {},
  ): Promise<AgentModelCatalogCache> {
    const normalizedModels =
      agent === "claude"
        ? normalizeClaudeModelCatalogEntries(models)
        : agent === "codex"
          ? normalizeCodexModelCatalogEntries(models)
          : normalizeAcpModelCatalogEntries(models, agent);
    if (normalizedModels.length === 0) {
      throw new Error(`${agent} model catalogue must contain at least one valid model.`);
    }

    return this.context.serialize(
      this.files.agentModelCatalogFile(),
      "Agent model catalogue storage",
      async () => {
        const { cache: current, codexAccountKey, checks } = await this.readAgentModelCatalogCache();
        const activeCodexKey =
          agent === "codex" || current.codex ? await this.activeCodexCatalogKey() : undefined;
        const codexVisible = activeCodexKey === codexAccountKey;
        const existing = agent === "codex" && !codexVisible ? undefined : current[agent];
        // `updatedAt` is when the provider last confirmed this list, which is
        // what the staleness checks read. An unchanged list re-confirms it,
        // but at most once per interval, so a picker read is not a write.
        const confirmed =
          existing &&
          JSON.stringify(existing.models) === JSON.stringify(normalizedModels) &&
          (hostVersion === undefined || checks[agent]?.version === hostVersion) &&
          Date.now() - Date.parse(existing.updatedAt) < AGENT_MODEL_CATALOG_RECONFIRM_INTERVAL_MS;
        if (confirmed || (existing && fillOnly)) {
          if (!codexVisible) delete current.codex;
          return current;
        }
        const at = new Date().toISOString();
        const next: AgentModelCatalogCache = {
          ...current,
          [agent]: { updatedAt: at, models: normalizedModels },
        };
        await this.saveAgentModelCatalogs(
          next,
          agent === "codex" ? activeCodexKey : codexAccountKey,
          hostVersion === undefined ? checks : { ...checks, [agent]: { version: hostVersion, at } },
        );
        if (agent !== "codex" && !codexVisible) delete next.codex;
        return next;
      },
    );
  }

  /** Reads, updates and (when `update` says so) saves the OpenCode catalogues under one lock. */
  private updateOpenCodeModelCatalogs<T>(
    update: (
      catalogs: Record<string, OpenCodeModelCatalogSnapshot>,
      hostModelIds: Record<string, string[]>,
    ) => { save: boolean; result: T },
  ): Promise<T> {
    return this.context.serialize(
      this.files.openCodeModelCatalogFile(),
      "OpenCode model catalogue storage",
      async () => {
        const persisted = await this.context.loadJson<unknown>(
          this.files.openCodeModelCatalogFile(),
          () => null,
        );
        const catalogs = parseOpenCodeModelCatalogStore(persisted);
        const hostModelIds = parseOpenCodeHostModelIds(persisted);
        const { save, result } = update(catalogs, hostModelIds);
        if (!save) return result;
        const legacyUnscoped = getUnscopedLegacyOpenCodeModelCatalog(persisted);
        const store: PersistedOpenCodeModelCatalogStore = {
          schemaVersion: 2,
          catalogs,
          ...(Object.keys(hostModelIds).length > 0 ? { hostModelIds } : {}),
          ...(legacyUnscoped === undefined ? {} : { legacyUnscoped }),
        };
        await this.context.saveJson(this.files.openCodeModelCatalogFile(), store);
        return result;
      },
    );
  }

  /**
   * Save one host download of OpenCode's models, and answer whether any saved
   * list changed. With a `projectId` only that project's list is updated,
   * otherwise `hostScope` and every saved project's.
   *
   * The host scope becomes the download. A project's list may also hold models
   * its repository defines, which the host cannot see, so there only the models
   * an earlier download contributed are replaced. A list with no recorded
   * contribution (one a running server reported) is compared with the host
   * scope's previous list. Everything happens under the store's lock, so a list
   * a running server saves meanwhile is merged with, not overwritten.
   */
  async cacheHostOpenCodeModels(
    models: OpenCodeModelCatalogEntry[],
    { hostScope, projectId }: { hostScope: string; projectId?: string },
  ): Promise<boolean> {
    const discovered = normalizeOpenCodeModelCatalogEntries(models);
    if (discovered.length === 0) {
      throw new Error("OpenCode model catalogue must contain at least one model.");
    }
    const discoveredIds = discovered.map((model) => model.id);
    const onlyProject =
      projectId === undefined ? undefined : normalizeOpenCodeModelCatalogProjectId(projectId);
    return this.updateOpenCodeModelCatalogs((catalogs, hostModelIds) => {
      const previousHostIds = catalogs[hostScope]?.models.map((model) => model.id) ?? [];
      const scopes = onlyProject
        ? [onlyProject]
        : Array.from(new Set([hostScope, ...Object.keys(catalogs)]));
      let changed = false;
      let save = false;
      for (const scope of scopes) {
        const current = catalogs[scope];
        let next = discovered;
        if (scope !== hostScope) {
          const replaced = new Set([...(hostModelIds[scope] ?? previousHostIds), ...discoveredIds]);
          const own = current?.models.filter((model) => !replaced.has(model.id)) ?? [];
          next = normalizeOpenCodeModelCatalogEntries([...own, ...discovered]);
          if (JSON.stringify(hostModelIds[scope]) !== JSON.stringify(discoveredIds)) {
            hostModelIds[scope] = discoveredIds;
            save = true;
          }
        }
        const catalogVersion = openCodeCatalogVersion(next);
        if (current?.catalogVersion === catalogVersion) continue;
        catalogs[scope] = {
          ...current,
          schemaVersion: 2,
          projectId: scope,
          catalogVersion,
          updatedAt: new Date().toISOString(),
          models: next,
        };
        changed = true;
      }
      return { save: save || changed, result: changed };
    });
  }

  /** The projects (and host scope) with a saved OpenCode catalogue. */
  async listOpenCodeModelCatalogScopes(): Promise<string[]> {
    const store = await this.context.loadJson<unknown>(
      this.files.openCodeModelCatalogFile(),
      () => null,
    );
    return Object.keys(parseOpenCodeModelCatalogStore(store));
  }

  async getOpenCodeModelCatalog(projectId: string): Promise<OpenCodeModelCatalogSnapshot | null> {
    const normalizedProjectId = normalizeOpenCodeModelCatalogProjectId(projectId);
    const store = await this.context.loadJson<unknown>(
      this.files.openCodeModelCatalogFile(),
      () => null,
    );
    return parseOpenCodeModelCatalogStore(store)[normalizedProjectId] ?? null;
  }

  /**
   * `connectedProviderIds` is OpenCode's connectivity report from the same
   * read. Omitted, the snapshot keeps the last one it was given, so a catalogue
   * refresh from a source without connectivity cannot erase it.
   */
  async cacheOpenCodeModelCatalog(
    projectId: string,
    models: OpenCodeModelCatalogEntry[],
    connectedProviderIds?: readonly string[],
  ): Promise<OpenCodeModelCatalogSnapshot> {
    const normalizedProjectId = normalizeOpenCodeModelCatalogProjectId(projectId);
    const normalizedModels = normalizeOpenCodeModelCatalogEntries(models);
    const normalizedConnected = normalizeOpenCodeConnectedProviderIds(connectedProviderIds);
    if (normalizedModels.length === 0) {
      throw new Error("OpenCode model catalogue must contain at least one model.");
    }

    const catalogVersion = openCodeCatalogVersion(normalizedModels);

    return this.updateOpenCodeModelCatalogs((catalogs) => {
      const current = catalogs[normalizedProjectId];
      const connectivityChanged =
        normalizedConnected !== undefined &&
        JSON.stringify(normalizedConnected) !== JSON.stringify(current?.connectedProviderIds);
      if (current?.catalogVersion === catalogVersion && !connectivityChanged) {
        return { save: false, result: current };
      }

      const now = new Date().toISOString();
      const snapshot: OpenCodeModelCatalogSnapshot = {
        schemaVersion: 2,
        projectId: normalizedProjectId,
        catalogVersion,
        updatedAt: current?.catalogVersion === catalogVersion ? current.updatedAt : now,
        models: normalizedModels,
        ...(normalizedConnected
          ? { connectedProviderIds: normalizedConnected, connectedProvidersCheckedAt: now }
          : current?.connectedProviderIds && current.connectedProvidersCheckedAt
            ? {
                connectedProviderIds: current.connectedProviderIds,
                connectedProvidersCheckedAt: current.connectedProvidersCheckedAt,
              }
            : {}),
      };
      catalogs[normalizedProjectId] = snapshot;
      return { save: true, result: snapshot };
    });
  }

  async getDesktopConnections(): Promise<StoredDesktopConnections> {
    const config = await this.loadConfig();
    if (config.desktopConnections === undefined)
      return { activeConnectionId: "local", connections: [] };
    try {
      return parseStoredDesktopConnections(config.desktopConnections);
    } catch {
      log.warn("desktop-connections.malformed");
      return { activeConnectionId: "local", connections: [] };
    }
  }

  async saveDesktopConnections(desktopConnections: StoredDesktopConnections): Promise<void> {
    const validated = parseStoredDesktopConnections(desktopConnections);
    await this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      config.desktopConnections = validated;
      await this.persistConfig(config);
    });
    this.context.changes.announce("config", "app");
  }

  async getRepositoryConfig(projectId: string): Promise<RepositoryConfig> {
    const config = await this.loadConfig();
    return config.repositories[projectId] ?? defaultRepositoryConfig();
  }

  async updateRepositoryConfig(
    projectId: string,
    repoConfig: RepositoryConfig,
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      config.repositories[projectId] = { ...defaultRepositoryConfig(), ...repoConfig };
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /**
   * Update user-editable repository settings without accepting a stale renderer
   * echo for state owned by successful environment creation.
   */
  async updateRepositorySettings(
    projectId: string,
    repoConfig: RepositoryConfig,
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      const current = config.repositories[projectId] ?? defaultRepositoryConfig();
      const userSettings = { ...repoConfig };
      delete userSettings.lastEnvironmentType;
      delete userSettings.lastEnvironmentAgentSelection;
      delete userSettings.lastBuildNetworkAccessMode;
      delete userSettings.lastBuildIntent;
      config.repositories[projectId] = {
        ...defaultRepositoryConfig(),
        ...userSettings,
        ...(current.lastEnvironmentType !== undefined
          ? { lastEnvironmentType: current.lastEnvironmentType }
          : {}),
        ...(current.lastBuildNetworkAccessMode !== undefined
          ? { lastBuildNetworkAccessMode: current.lastBuildNetworkAccessMode }
          : {}),
        // The create dialog's remembered Build choice is written only by its
        // own patch; a whole-record settings save must not revert it.
        ...(current.lastBuildIntent !== undefined
          ? { lastBuildIntent: current.lastBuildIntent }
          : {}),
        ...(current.lastEnvironmentAgentSelection !== undefined
          ? {
              lastEnvironmentAgentSelection: current.lastEnvironmentAgentSelection,
            }
          : {}),
      };
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /**
   * Change only the user-editable repository settings a client actually
   * edited, merged onto the stored record under the config lock. Backend-owned
   * last-create state is never taken from the request. `unset` clears an
   * optional field; a required one falls back to its default.
   */
  async patchRepositorySettings(
    projectId: string,
    updates: Partial<RepositoryConfig>,
    unset: readonly string[] = [],
    check?: (current: RepositoryConfig) => void,
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      const current = config.repositories[projectId] ?? defaultRepositoryConfig();
      check?.(current);
      const userUpdates = { ...updates } as Record<string, unknown>;
      const backendOwned = new Set([
        "lastEnvironmentType",
        "lastEnvironmentAgentSelection",
        "lastBuildNetworkAccessMode",
      ]);
      for (const key of backendOwned) delete userUpdates[key];
      if ("lastBuildIntent" in userUpdates && !isBuildIntent(userUpdates.lastBuildIntent)) {
        throw new Error("lastBuildIntent must be feature, task or interactive");
      }
      const next = { ...current, ...userUpdates } as Record<string, unknown>;
      for (const key of unset) if (!backendOwned.has(key)) delete next[key];
      const repository = {
        ...defaultRepositoryConfig(),
        ...(next as unknown as RepositoryConfig),
      };
      if (isDeepStrictEqual(config.repositories[projectId], repository)) {
        return this.withInheritedSettings(config);
      }
      config.repositories[projectId] = repository;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /** Atomically patch backend-owned repository state under the config lock. */
  async patchRepositoryConfig(
    projectId: string,
    updates: Partial<RepositoryConfig>,
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      const current = config.repositories[projectId];
      const repository = {
        ...defaultRepositoryConfig(),
        ...current,
        ...updates,
      };
      // Repeated creates often remember the same environment type. Avoid a
      // config write and a full config refetch on every connected client.
      if (isDeepStrictEqual(current, repository)) return this.withInheritedSettings(config);
      config.repositories[projectId] = repository;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  async updateGlobalConfig(
    globalConfig: AppConfig["global"],
    options: { preserveCredentials?: boolean; preserveInheritedSettings?: boolean } = {},
  ): Promise<AppConfig> {
    const validated = this.validateGlobalConfigForSave(globalConfig, options);
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      return this.commitGlobalConfig(config, validated, { ...options, keepOwnInherited: true });
    });
  }

  /**
   * Change only the supplied top-level settings, merged onto the stored global
   * inside the config lock, so a client that edited one field cannot replace
   * fields another client changed since it loaded its copy. `unset` removes a
   * key (JSON cannot carry an explicit `undefined`). The merged result goes
   * through exactly the validation and normalisation a whole-object save does.
   */
  async patchGlobalConfig(
    patch: Partial<AppConfig["global"]>,
    options: { unset?: readonly string[]; preserveCredentials?: boolean } = {},
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      const merged = { ...config.global, ...patch } as unknown as Record<string, unknown>;
      // This is a renderer response capability, never a stored preference.
      delete merged.addressFindingsPreExistingRepairSupported;
      for (const key of options.unset ?? []) delete merged[key];
      const validated = this.validateGlobalConfigForSave(
        merged as unknown as AppConfig["global"],
        {},
      );
      return this.commitGlobalConfig(config, validated, {
        preserveCredentials: options.preserveCredentials,
        // The patch names only what the client changed, so an inherited key
        // in it is a deliberate edit, not an echo of the command node's value.
        keepOwnInherited: false,
        intent: { set: Object.keys(patch), unset: options.unset },
      });
    });
  }

  /**
   * Add platforms to the ones enabled here, for a leaf taking over what was
   * enabled on its command node. Read and written under the config lock, so it
   * cannot undo a choice saved meanwhile; writes nothing when all are enabled.
   */
  async enableAgentPlatforms(platforms: readonly AgentPlatform[]): Promise<void> {
    await this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      const enabled = normalizeAgentPlatforms(config.global.enabledAgentPlatforms, []);
      if (platforms.every((platform) => enabled.includes(platform))) return;
      const validated = this.validateGlobalConfigForSave(
        { ...config.global, enabledAgentPlatforms: [...enabled, ...platforms] },
        {},
      );
      await this.commitGlobalConfig(config, validated, {
        preserveCredentials: true,
        keepOwnInherited: false,
        intent: { set: ["enabledAgentPlatforms"] },
      });
    });
  }

  /**
   * Which global settings this node stores, read from the stored file rather
   * than the normalised config (normalisation fills in keys the user never
   * set), and which it takes from the command node it follows. Names only.
   */
  async globalSettingSources(): Promise<GlobalSettingSources> {
    const stored = await this.readStoredConfig();
    const tracked = stored?.settingOverrides ?? legacySettingOverrides(stored);
    const sources = globalSettingSources(
      stored && isRecord(stored.global) ? stored.global : null,
      this.inheritedGlobalSettings?.() ?? null,
    );
    const explicit = new Set(tracked.explicit);
    const unknownKeys = tracked.unknown;
    return {
      ...sources,
      storedKeys: sources.storedKeys.filter((key) => explicit.has(key)),
      ...(unknownKeys.length ? { unknownKeys } : {}),
      storedFields: tracked.fields ?? [],
    };
  }

  /**
   * Remove stored settings so this node follows their defaults, under the
   * config lock, and only while each still holds the value the client
   * previewed. A mismatch removes nothing and reports the keys that moved.
   */
  async resetGlobalSettings(
    keys: readonly ResettableGlobalSettingKey[],
    expectations: readonly ResetSettingExpectation[],
  ): Promise<{ status: "reset" | "conflict"; conflicts: string[]; config: AppConfig }> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      const inherited = this.inheritedGlobalSettings?.();
      const conflicts = Array.from(
        new Set([
          ...keys.filter(
            (key) => inherited && INHERITED_GLOBAL_SETTING_KEYS.some((entry) => entry === key),
          ),
          ...unmetResetExpectations(config.global, expectations),
        ]),
      );
      if (conflicts.length > 0) {
        return { status: "conflict", conflicts, config: this.withInheritedSettings(config) };
      }
      const merged = { ...config.global } as unknown as Record<string, unknown>;
      for (const key of keys) delete merged[key];
      const validated = this.validateGlobalConfigForSave(
        merged as unknown as AppConfig["global"],
        {},
      );
      const saved = await this.commitGlobalConfig(config, validated, {
        preserveCredentials: true,
        keepOwnInherited: false,
        intent: { unset: keys },
      });
      return { status: "reset", conflicts: [], config: saved };
    });
  }

  private validateGlobalConfigForSave(
    globalConfig: AppConfig["global"],
    options: { preserveInheritedSettings?: boolean },
  ): AppConfig["global"] {
    if (
      globalConfig.addressFindingsRepairsPreExisting !== undefined &&
      typeof globalConfig.addressFindingsRepairsPreExisting !== "boolean"
    ) {
      throw new Error("Expected addressFindingsRepairsPreExisting to be a boolean");
    }
    if (
      globalConfig.reviewTestCoverage !== undefined &&
      !isReviewTestCoverageMode(globalConfig.reviewTestCoverage)
    ) {
      throw new Error("Expected reviewTestCoverage to be strict or lenient");
    }
    const reviewValidated = validateGlobalReviewInstruction(
      options.preserveInheritedSettings ? withDefaultInheritedSettings(globalConfig) : globalConfig,
    );
    const enabledAgentPlatforms = normalizeAgentPlatforms(
      reviewValidated.enabledAgentPlatforms,
      [],
    );
    if (enabledAgentPlatforms.length === 0) {
      throw new Error("Select at least one agent platform");
    }
    // The renderer writes the whole agent-settings block, so a malformed or
    // partial entry must be dropped here rather than persisted and later
    // applied to a launch the user cannot see being configured.
    const agentSettings = normalizeAgentSettings(reviewValidated.agentSettings);
    const terminalHistoryRetention = normalizeTerminalHistoryRetention({
      enabled: reviewValidated.terminalHistoryEnabled,
      sessionMb: reviewValidated.terminalHistoryRetentionMb,
      globalMb: reviewValidated.terminalHistoryGlobalRetentionMb,
      days: reviewValidated.terminalHistoryRetentionDays,
    });
    const rawSshAgentSocketPath = reviewValidated.sshAgentSocketPath as unknown;
    if (rawSshAgentSocketPath !== undefined && typeof rawSshAgentSocketPath !== "string") {
      throw new Error("SSH agent socket path must be a string");
    }
    const requestedSshAgentSocketPath = rawSshAgentSocketPath?.trim();
    if (requestedSshAgentSocketPath) {
      if (requestedSshAgentSocketPath.length > MAX_SSH_AGENT_SOCKET_PATH_CHARS) {
        throw new Error(SSH_AGENT_SOCKET_PATH_ERROR_MESSAGES.tooLong);
      }
      if (requestedSshAgentSocketPath.includes("\0")) {
        throw new Error(SSH_AGENT_SOCKET_PATH_ERROR_MESSAGES.containsNull);
      }
      if (!path.isAbsolute(requestedSshAgentSocketPath)) {
        throw new Error(SSH_AGENT_SOCKET_PATH_ERROR_MESSAGES.notAbsolute);
      }
    }
    const rawDefaultProjectsDirectory = reviewValidated.defaultProjectsDirectory as unknown;
    if (
      rawDefaultProjectsDirectory !== undefined &&
      typeof rawDefaultProjectsDirectory !== "string"
    ) {
      throw new Error("Default projects folder must be a string");
    }
    const requestedDefaultProjectsDirectory = rawDefaultProjectsDirectory?.trim();
    if (requestedDefaultProjectsDirectory) {
      if (
        requestedDefaultProjectsDirectory.length > MAX_DEFAULT_PROJECTS_DIRECTORY_CHARS ||
        requestedDefaultProjectsDirectory.includes("\0") ||
        !path.isAbsolute(requestedDefaultProjectsDirectory)
      ) {
        throw new Error("Default projects folder must be an absolute path");
      }
    }
    // A launcher copies a preset's text into the reviewer it starts, so a list
    // that breaks the bounds is refused here rather than trimmed.
    const reviewLensPresets = reviewValidated.reviewLensPresets as unknown;
    if (reviewLensPresets !== undefined && !isReviewLensPresetList(reviewLensPresets)) {
      throw new Error(
        `Review focus presets must be at most ${REVIEW_LENS_PRESETS_MAX} presets with distinct ids, each with a label of at most ${REVIEW_LENS_LABEL_MAX_CHARS} characters and an instruction of at most 4 KiB`,
      );
    }
    const multiReviewEngine = reviewValidated.multiReviewEngine as unknown;
    if (multiReviewEngine !== undefined && !isMultiReviewEngine(multiReviewEngine)) {
      throw new Error("The Multi Review engine must be bespoke or graph");
    }
    // Absent is a save that predates the setting; `commitGlobalConfig` keeps the
    // stored one. A value that does not parse is refused rather than dropped, or
    // a bridge left at detail the user thinks they changed would look like a bug.
    const requestedLogDetail = reviewValidated.logDetail as unknown;
    const logDetail = requestedLogDetail === undefined ? null : parseLogDetail(requestedLogDetail);
    if (requestedLogDetail !== undefined && !logDetail) {
      throw new Error("Log detail must name a valid level for each area");
    }
    const homeAccess = reviewValidated.orkestratorHomeAccess as unknown;
    if (homeAccess !== undefined && typeof homeAccess !== "boolean") {
      throw new Error("Orkestrator home folder access must be on or off");
    }
    const keepRaised = reviewValidated.logDetailKeepRaised as unknown;
    if (keepRaised !== undefined && typeof keepRaised !== "boolean") {
      throw new Error("Keeping raised log detail must be on or off");
    }
    const validated: AppConfig["global"] = {
      ...reviewValidated,
      ...(logDetail ? { logDetail } : {}),
      ...(reviewLensPresets === undefined
        ? {}
        : { reviewLensPresets: sanitizeReviewLensPresets(reviewLensPresets) }),
      notificationSounds: normalizeNotificationSoundSettings(reviewValidated.notificationSounds),
      sshAgentSocketPath: requestedSshAgentSocketPath || undefined,
      defaultProjectsDirectory: requestedDefaultProjectsDirectory || undefined,
      debugLogRetentionDays: normalizeDebugLogRetentionDays(reviewValidated.debugLogRetentionDays),
      terminalHistoryEnabled: terminalHistoryRetention.enabled,
      terminalHistoryRetentionMb: terminalHistoryRetention.sessionMb,
      terminalHistoryGlobalRetentionMb: terminalHistoryRetention.globalMb,
      terminalHistoryRetentionDays: terminalHistoryRetention.days,
      enabledAgentPlatforms,
      // Missing follows the product default. Malformed input fails closed to
      // enforced rather than widening the read-only boundary.
      coordinatorProviderTiers: coordinatorProviderTierSetting(
        reviewValidated.coordinatorProviderTiers,
      ),
      coordinatorProviderTierDefaultVersion: normalizeCoordinatorProviderTierDefaultVersion(
        reviewValidated.coordinatorProviderTierDefaultVersion,
      ),
      // Missing follows the product default. A malformed mode fails closed to
      // `off`; an unacceptable research server is dropped, never repaired.
      ...(reviewValidated.coordinatorWebResearch === undefined
        ? {}
        : {
            coordinatorWebResearch: coordinatorWebResearchSetting(
              reviewValidated.coordinatorWebResearch,
            ),
          }),
      ...(reviewValidated.coordinatorResearchMcpServers === undefined
        ? {}
        : {
            coordinatorResearchMcpServers: normalizeCoordinatorResearchMcpServers(
              reviewValidated.coordinatorResearchMcpServers,
            ),
          }),
      agentSettings: {
        ...agentSettings,
        defaultAgent: firstEnabledAgentPlatform(enabledAgentPlatforms, agentSettings.defaultAgent),
      },
    };
    return validated;
  }

  /** Persist a validated global under the config lock the caller already holds. */
  private async commitGlobalConfig(
    config: AppConfig,
    validated: AppConfig["global"],
    options: {
      preserveCredentials?: boolean;
      preserveInheritedSettings?: boolean;
      keepOwnInherited: boolean;
      intent?: { set?: readonly string[]; unset?: readonly string[] };
    },
  ): Promise<AppConfig> {
    validated.coordinatorProviderTierDefaultVersion = Math.max(
      validated.coordinatorProviderTierDefaultVersion ?? COORDINATOR_PROVIDER_TIER_DEFAULT_VERSION,
      normalizeCoordinatorProviderTierDefaultVersion(
        config.global.coordinatorProviderTierDefaultVersion,
      ),
    );
    // Backend-owned rollout gate: a renderer settings save that does not
    // carry it must not silently re-enable a switched-off feature.
    if (validated.mcpManagement === undefined && config.global.mcpManagement !== undefined)
      validated.mcpManagement = config.global.mcpManagement;
    // A settings save that predates the engine setting keeps the stored one.
    if (validated.multiReviewEngine === undefined && config.global.multiReviewEngine !== undefined)
      validated.multiReviewEngine = config.global.multiReviewEngine;
    // Omission (including a patch unset) preserves the explicit sharing choice.
    if (validated.containerGitHubCredential === undefined)
      validated.containerGitHubCredential = config.global.containerGitHubCredential;
    // Likewise a save that predates the split of the logging setting.
    if (validated.logDetail === undefined && config.global.logDetail !== undefined)
      validated.logDetail = config.global.logDetail;
    // A whole-object save that predates this machine's home access switch must
    // never erase an opt-out. Only an explicit unset or reset removes it.
    if (
      validated.orkestratorHomeAccess === undefined &&
      config.global.orkestratorHomeAccess !== undefined &&
      !options.intent?.unset?.includes("orkestratorHomeAccess")
    )
      validated.orkestratorHomeAccess = config.global.orkestratorHomeAccess;
    settleLogDetailExpiry(validated, config.global, Date.now());
    if (
      validated.containerResourceLimits === undefined &&
      config.global.containerResourceLimits !== undefined
    )
      validated.containerResourceLimits = config.global.containerResourceLimits;
    // Written only by `updateWorktreeLocations`; the settings form never sends it.
    if (config.global.worktreeLocations !== undefined)
      validated.worktreeLocations = config.global.worktreeLocations;
    else delete validated.worktreeLocations;
    // Written only by `updateAgentAccountAutoSwitchSettings`, likewise.
    if (config.global.agentAccountAutoSwitch !== undefined)
      validated.agentAccountAutoSwitch = config.global.agentAccountAutoSwitch;
    else delete validated.agentAccountAutoSwitch;
    // Written only by `setCoordinatorAccountSwitchGrant`, likewise.
    if (config.global.coordinatorAccountSwitchGrant !== undefined)
      validated.coordinatorAccountSwitchGrant = config.global.coordinatorAccountSwitchGrant;
    else delete validated.coordinatorAccountSwitchGrant;
    // Written only by `setGitHubCliReminderDismissed`, likewise.
    if (config.global.githubCliReminderDismissed) validated.githubCliReminderDismissed = true;
    else delete validated.githubCliReminderDismissed;
    const ownGlobal = options.keepOwnInherited
      ? this.keepOwnInheritedValues(validated, config.global)
      : validated;
    if (options.preserveInheritedSettings) {
      // A leaf-window save routes preferences separately. Its machine save
      // must preserve local preferences even if a newer sync arrived first.
      for (const key of INHERITED_GLOBAL_SETTING_KEYS) {
        delete ownGlobal[key];
        if (config.global[key] !== undefined)
          Object.assign(ownGlobal, { [key]: config.global[key] });
      }
    }
    config.global = options.preserveCredentials
      ? {
          ...ownGlobal,
          ...(config.global.githubToken ? { githubToken: config.global.githubToken } : {}),
          ...(config.global.anthropicApiKey
            ? { anthropicApiKey: config.global.anthropicApiKey }
            : {}),
          ...(config.global.cursorApiKey ? { cursorApiKey: config.global.cursorApiKey } : {}),
          ...(config.global.openCodeZenApiKey
            ? { openCodeZenApiKey: config.global.openCodeZenApiKey }
            : {}),
        }
      : ownGlobal;
    await this.persistConfig(config, options.intent);
    this.context.changes.announce("config", "app");
    return this.withInheritedSettings(config);
  }

  /**
   * The backend's log detail expiry check, run at start and every minute
   * (`LogPolicyService`). Reverting goes through this ordinary config write, so
   * the policy service sees a change like any other: the audit line, this
   * process's levels and every running bridge follow. Saving is never touched.
   * Reads first and takes the config lock only when something is due.
   */
  async reconcileLogDetailExpiry(
    nowMs: number = Date.now(),
  ): Promise<LogDetailExpiryAction["kind"]> {
    const peek = await this.loadOwnConfig();
    if (logDetailExpiryAction(peek.global, nowMs).kind === "none") return "none";
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      const action = logDetailExpiryAction(config.global, nowMs);
      switch (action.kind) {
        case "none":
          return action.kind;
        case "stamp":
          config.global.logDetailExpiresAt = action.expiresAt;
          break;
        case "clear":
          delete config.global.logDetailExpiresAt;
          break;
        case "revert":
          config.global.logDetail = action.detail;
          delete config.global.logDetailExpiresAt;
          delete config.global.logDetailKeepRaised;
          break;
      }
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return action.kind;
    });
  }

  /** Replace where new worktrees are created; paths are validated by the caller. */
  async updateWorktreeLocations(
    locations: import("@orkestrator/protocol/disk-usage").WorktreeLocationSettings,
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      const next = {
        ...(locations.environments ? { environments: locations.environments } : {}),
        ...(locations.dev ? { dev: locations.dev } : {}),
      };
      if (Object.keys(next).length > 0) config.global.worktreeLocations = next;
      else delete config.global.worktreeLocations;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /** Atomically replace the backend-owned MCP management rollout gate. */
  async updateMcpManagementRollout(
    settings: import("@orkestrator/protocol/mcp-management").McpManagementRolloutSettings,
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      config.global = { ...config.global, mcpManagement: settings };
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /** Atomically patch renderer-owned sound preferences without replacing global config. */
  async updateNotificationSoundSettings(settings: unknown): Promise<AppConfig> {
    const notificationSounds = normalizeNotificationSoundSettings(settings);
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      config.global = {
        ...config.global,
        notificationSounds,
      };
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /**
   * The Settings → Container budget for new runtimes. `undefined` removes it,
   * so new runtimes get the built-in default; a budget whose limits are all
   * `null` is explicitly unrestricted. A settings save that omits the field
   * keeps it, so this is the only way to remove it.
   */
  async setContainerResourceLimits(
    limits: import("@orkestrator/protocol/container-resources").ContainerResourceLimits | undefined,
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      if (limits) config.global.containerResourceLimits = limits;
      else delete config.global.containerResourceLimits;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /** The only writer of `agentAccountAutoSwitch`; see `update_global_config`'s exception. */
  async updateAgentAccountAutoSwitchSettings(
    update: (
      current: AppConfig["global"]["agentAccountAutoSwitch"],
    ) => NonNullable<AppConfig["global"]["agentAccountAutoSwitch"]>,
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      // A leaf's copy stays overridden, so a write here would look done and change nothing.
      if (this.inheritedGlobalSettings?.()) {
        throw new Error(
          "This machine takes its automatic switching ticks from its command node; change them there.",
        );
      }
      const config = await this.loadOwnConfig();
      const next = update(config.global.agentAccountAutoSwitch);
      if (Object.keys(next).length > 0) config.global.agentAccountAutoSwitch = next;
      else delete config.global.agentAccountAutoSwitch;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /** The only writer of `coordinatorAccountSwitchGrant`; see `update_global_config`'s exception. */
  async setCoordinatorAccountSwitchGrant(
    platform: import("@orkestrator/protocol/agent-accounts").AgentAccountPlatform,
    enabled: boolean,
  ): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      const next = withCoordinatorAccountSwitchGrant(
        config.global.coordinatorAccountSwitchGrant,
        platform,
        enabled,
      );
      if (Object.keys(next).length > 0) config.global.coordinatorAccountSwitchGrant = next;
      else delete config.global.coordinatorAccountSwitchGrant;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /** Turn the startup GitHub CLI reminder off, or back on. */
  async setGitHubCliReminderDismissed(dismissed: boolean): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      if (dismissed) config.global.githubCliReminderDismissed = true;
      else delete config.global.githubCliReminderDismissed;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  /**
   * Mint a delivery intent when none is stored (a config written before
   * delivery existed), so every credential write carries a fence revision
   * newer than any a container already holds.
   */
  async ensureGitHubIntent() {
    if (await this.githubIntent()) return;
    await this.enqueueConfigMutation(async () => {
      if (await this.githubIntent()) return;
      await this.persistConfig(await this.loadOwnConfig(), { newGitHubIntent: true });
    });
  }

  /**
   * Write a whole own config from a caller already inside
   * `enqueueConfigMutation`. Routing through `persistConfig` carries the
   * stored override metadata and GitHub delivery intent forward.
   */
  persistOwnConfigLocked(config: AppConfig): Promise<void> {
    return this.persistConfig(config);
  }

  async githubHostLoginCompleted() {
    await this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      if (config.global.containerGitHubCredential === "host-cli") {
        await this.persistConfig(config, { newGitHubIntent: true });
      }
    });
  }

  /**
   * The portable worker's managed login: present when the command node that
   * transferred it is recorded beside a github.com token. A login written
   * some other way (a terminal `gh auth login`) has no owner.
   */
  async workerGitHubState(): Promise<{ present: boolean; owner?: string }> {
    const owner = await readOwner(this.files.workerGitHubOwnerFile());
    if (!owner) return { present: false };
    return (await hasWorkerGitHubToken(this.files.workerGitHubFile()))
      ? { present: true, owner }
      : { present: false };
  }

  /** The portable worker has its own gh login directory. Use the normal
   * sensitive writer, replacing its recovery copy too on every rotation.
   * Commit a delivery intent even when the container source did not change.
   * `onlyIf` sees the recorded owner inside the config lock, so a removal for
   * one command node cannot erase a login another one transferred since.
   * Resolves false when it refused. */
  async setWorkerGitHub(
    token: string | null,
    containers: boolean,
    options: { owner?: string; onlyIf?: (owner: string | undefined) => boolean } = {},
  ): Promise<boolean> {
    return this.enqueueConfigMutation(async () => {
      if (options.onlyIf && !options.onlyIf((await this.workerGitHubState()).owner)) return false;
      const config = await this.loadOwnConfig();
      const sharing = config.global.containerGitHubCredential === "host-cli";
      delete config.global.githubToken;
      config.global.useHostGitHubCredentials = true;
      config.global.containerGitHubCredential = token && containers ? "host-cli" : "none";
      // gh reads separate files. Whenever sharing stops (a local-only
      // replacement or a removal), commit the container removal intent before
      // the live login changes. A concurrent start then cannot read the new
      // token under the old host-cli setting, and a failure or crash part way
      // leaves a durable removal that delivery replays on startup, while the
      // command node retries the unconfirmed change.
      const fenceFirst = sharing && config.global.containerGitHubCredential === "none";
      if (fenceFirst) await this.persistConfig(config, { newGitHubIntent: true });
      const once = { backup: false };
      if (token) {
        await this.context.saveSensitiveJson(
          this.files.workerGitHubOwnerFile(),
          options.owner ? { controllerId: options.owner } : {},
          once,
        );
        await this.context.saveSensitiveText(
          this.files.workerGitHubGitConfigFile(),
          WORKER_GITHUB_GIT_CONFIG,
        );
        await this.context.saveSensitiveJson(
          this.files.workerGitHubFile(),
          { "github.com": { oauth_token: token, user: "x-access-token", git_protocol: "https" } },
          once,
        );
      } else {
        await this.context.saveSensitiveJson(this.files.workerGitHubFile(), {}, once);
        await this.context.saveSensitiveText(this.files.workerGitHubGitConfigFile(), "");
        await this.context.saveSensitiveJson(this.files.workerGitHubOwnerFile(), {}, once);
      }
      if (!fenceFirst) await this.persistConfig(config, { newGitHubIntent: true });
      this.context.changes.announce("config", "app");
      return true;
    });
  }

  async setGitHubToken(token: string | null): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      if (token === null) delete config.global.githubToken;
      else config.global.githubToken = token;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  async setCursorApiKey(apiKey: string | null): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      if (apiKey === null) delete config.global.cursorApiKey;
      else config.global.cursorApiKey = apiKey;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  async setAnthropicApiKey(apiKey: string | null): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      if (apiKey === null) delete config.global.anthropicApiKey;
      else config.global.anthropicApiKey = apiKey;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }

  async setOpenCodeZenApiKey(apiKey: string | null): Promise<AppConfig> {
    return this.enqueueConfigMutation(async () => {
      const config = await this.loadOwnConfig();
      if (apiKey === null) delete config.global.openCodeZenApiKey;
      else config.global.openCodeZenApiKey = apiKey;
      await this.persistConfig(config);
      this.context.changes.announce("config", "app");
      return this.withInheritedSettings(config);
    });
  }
}

async function readOwner(file: string): Promise<string | undefined> {
  try {
    const value = (await Bun.file(file).json()) as { controllerId?: unknown };
    return typeof value?.controllerId === "string" && value.controllerId
      ? value.controllerId
      : undefined;
  } catch {
    return undefined;
  }
}

async function hasWorkerGitHubToken(file: string): Promise<boolean> {
  try {
    const maxBytes = 64 * 1024;
    const bytes = await Bun.file(file)
      .slice(0, maxBytes + 1)
      .arrayBuffer();
    if (bytes.byteLength > maxBytes) return false;
    const data = Bun.YAML.parse(new TextDecoder().decode(bytes)) as {
      "github.com"?: { oauth_token?: unknown };
    } | null;
    return typeof data?.["github.com"]?.oauth_token === "string";
  } catch {
    return false;
  }
}
