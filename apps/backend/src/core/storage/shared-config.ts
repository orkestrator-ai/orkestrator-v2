import path from "node:path";
import {
  isValidFileTransferLimitMbps,
  MAX_FILE_TRANSFER_LIMIT_MBPS,
} from "@orkestrator/protocol/node-transfers";
import {
  getReviewInstructionValidationError,
  parseReviewInstruction,
} from "@orkestrator/protocol/review-instruction";
import {
  LEGACY_ENABLED_AGENT_PLATFORMS,
  firstEnabledAgentPlatform,
  isAgentPlatform,
  normalizeAgentPlatforms,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import {
  migrateBuildDefault,
  isEmptyAgentSettings,
  type AgentSettingsTier,
} from "@orkestrator/protocol/agent-settings";
import { normalizeTerminalHistoryRetention } from "@orkestrator/protocol/terminal-history";
import {
  DEFAULT_AGENT_MESSAGING_SETTINGS,
  normalizeAgentMessagingSettings,
} from "@orkestrator/protocol/agent-mail";
import { createDefaultAppConfig } from "@orkestrator/protocol/app-config-defaults";
import { isBuildIntent } from "@orkestrator/protocol/environment-interaction";
import { normalizeAgentAccountAutoSwitchSettings } from "@orkestrator/protocol/agent-account-auto-switch";
import { sanitizeReviewLensPresets } from "@orkestrator/protocol/review-lens";
import { isReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { isPipelineTestOrder } from "@orkestrator/protocol/pipeline-test-order";
import { normalizeDebugLogRetentionDays } from "@orkestrator/protocol/debug-logging";
import { resolveLogDetail } from "@orkestrator/protocol/log-policy";
import { MAX_SSH_AGENT_SOCKET_PATH_CHARS } from "@orkestrator/protocol/ssh-agent-socket";
import { MAX_DEFAULT_PROJECTS_DIRECTORY_CHARS } from "@orkestrator/protocol/project-copy";
import { normalizeNotificationSoundSettings } from "@orkestrator/protocol/notification-sounds";
import { normalizeCoordinatorProviderTierDefaultVersion } from "@orkestrator/protocol/coordinator";
import {
  migrateOpenCodeModelProviders,
  normalizeOpenCodeModelProviders,
} from "@orkestrator/protocol/native-agent";
import {
  isValidClaudeBackgroundCommandLimitHours,
  MAX_CLAUDE_BACKGROUND_COMMAND_LIMIT_HOURS,
  MIN_CLAUDE_BACKGROUND_COMMAND_LIMIT_HOURS,
} from "@orkestrator/protocol/claude-background-commands";
import {
  isSessionTitleGenerationPolicy,
  resolveSessionTitleGenerationPolicy,
} from "@orkestrator/protocol/session-title-generation";
import { isTerminalLinkDefaultTarget } from "@orkestrator/protocol/terminal-link-target";
import {
  LEGACY_GLOBAL_AGENT_KEYS,
  LEGACY_REPOSITORY_AGENT_KEYS,
  migrateGlobalAgentSettings,
  migrateRepositoryAgentSettings,
} from "./agent-settings.js";
import {
  normalizeOpenCodeRepositoryDefaults,
  selectableOpenCodeDefaultModel,
  storedOpenCodeModelIds,
} from "./opencode-models.js";
import {
  isValidCodexMaxConcurrentThreads,
  MAX_CODEX_CONCURRENT_THREADS,
  resolveCodexMaxConcurrentThreads,
} from "../constants.js";
import type { AppConfig, RepositoryConfig } from "../models.js";
import { isRecord, type JsonRecord } from "./shared-core.js";

export function validateCodexMaxConcurrentThreads(value: unknown): number {
  if (!isValidCodexMaxConcurrentThreads(value)) {
    throw new Error(
      `codexMaxConcurrentThreads must be an integer between 1 and ${MAX_CODEX_CONCURRENT_THREADS}.`,
    );
  }
  return value;
}

/** Absent means the Claude CLI's own 2-hour ceiling. */
export function validateClaudeBackgroundCommandLimitHours(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!isValidClaudeBackgroundCommandLimitHours(value)) {
    throw new Error(
      `claudeBackgroundCommandLimitHours must be an integer between ${MIN_CLAUDE_BACKGROUND_COMMAND_LIMIT_HOURS} and ${MAX_CLAUDE_BACKGROUND_COMMAND_LIMIT_HOURS}.`,
    );
  }
  return value;
}

/** Absent means no limit. */
export function validateFileTransferLimitMbps(value: unknown): void {
  if (value !== undefined && !isValidFileTransferLimitMbps(value)) {
    throw new Error(
      `fileTransferLimitMbps must be an integer between 1 and ${MAX_FILE_TRANSFER_LIMIT_MBPS}.`,
    );
  }
}

/** Absent means the default policy. */
export function validateSessionTitleGeneration(value: unknown): void {
  if (value !== undefined && !isSessionTitleGenerationPolicy(value)) {
    throw new Error("sessionTitleGeneration must be any-signed-in, own-platform or off.");
  }
}

/** Absent means links open externally. */
export function validateTerminalLinkDefaultTarget(value: unknown): void {
  if (value !== undefined && !isTerminalLinkDefaultTarget(value)) {
    throw new Error("terminalLinkDefaultTarget must be external or browser-tab.");
  }
}

export function migrateLegacyReviewInstruction(global: JsonRecord): JsonRecord {
  if (
    global.reviewInstruction === undefined &&
    typeof global.reviewPrompt === "string" &&
    getReviewInstructionValidationError(global.reviewPrompt) === null
  ) {
    const { reviewPrompt, ...rest } = global;
    return {
      ...rest,
      reviewInstruction: reviewPrompt,
    };
  }

  if ("reviewPrompt" in global) {
    const { reviewPrompt: _legacyReviewPrompt, ...rest } = global;
    return rest;
  }
  return global;
}

export function validateConfigReviewInstruction(value: unknown): AppConfig {
  if (!isRecord(value) || !isRecord(value.global)) {
    throw new Error("Expected config.global to be an object.");
  }
  const global = migrateLegacyReviewInstruction(value.global);
  parseReviewInstruction(global.reviewInstruction);
  validateCodexMaxConcurrentThreads(global.codexMaxConcurrentThreads);
  validateClaudeBackgroundCommandLimitHours(global.claudeBackgroundCommandLimitHours);
  validateFileTransferLimitMbps(global.fileTransferLimitMbps);
  validateSessionTitleGeneration(global.sessionTitleGeneration);
  validateTerminalLinkDefaultTarget(global.terminalLinkDefaultTarget);
  return {
    ...value,
    global,
  } as unknown as AppConfig;
}

export function validateGlobalReviewInstruction(value: unknown): AppConfig["global"] {
  if (!isRecord(value)) {
    throw new Error("Expected global config to be an object.");
  }
  const global = migrateLegacyReviewInstruction(value);
  parseReviewInstruction(global.reviewInstruction);
  validateCodexMaxConcurrentThreads(global.codexMaxConcurrentThreads);
  validateClaudeBackgroundCommandLimitHours(global.claudeBackgroundCommandLimitHours);
  validateFileTransferLimitMbps(global.fileTransferLimitMbps);
  validateSessionTitleGeneration(global.sessionTitleGeneration);
  validateTerminalLinkDefaultTarget(global.terminalLinkDefaultTarget);
  return global as unknown as AppConfig["global"];
}

export function sanitizePersistedReviewInstruction(config: AppConfig): AppConfig {
  const global =
    config && isRecord(config.global) ? (config.global as unknown as JsonRecord) : null;
  if (!global) {
    return config;
  }

  const migratedGlobal = migrateLegacyReviewInstruction(global);
  const instructionError = getReviewInstructionValidationError(migratedGlobal.reviewInstruction);
  if (instructionError === null && migratedGlobal === global) {
    return config;
  }

  const { reviewInstruction: _invalidReviewInstruction, ...globalWithoutInvalidInstruction } =
    migratedGlobal;
  const sanitizedGlobal =
    instructionError === null ? migratedGlobal : globalWithoutInvalidInstruction;

  return {
    ...config,
    global: sanitizedGlobal as unknown as AppConfig["global"],
  };
}

// The OpenCode model helpers moved to their own module, but this one is where
// `shared.ts` and every existing caller reach for them, so the surface
// stays here.
export {
  normalizeOpenCodeRepositoryDefaults,
  selectableOpenCodeDefaultModel,
  storedOpenCodeModelIds,
};

/**
 * Drops a project's unreadable review and test choices, so it follows the
 * defaults. Typed config reads decode every project, so one left in place would
 * fail them all. Returns the original reference when nothing changed.
 */
function withoutMalformedReviewChoices<T>(repositories: T): T {
  if (!isRecord(repositories)) return repositories;
  const malformedCoverage = (repository: Record<string, unknown>) =>
    repository.reviewTestCoverage !== undefined &&
    !isReviewTestCoverageMode(repository.reviewTestCoverage);
  const malformedOrder = (repository: Record<string, unknown>) =>
    repository.pipelineTestOrder !== undefined &&
    !isPipelineTestOrder(repository.pipelineTestOrder);
  const malformed = Object.entries(repositories).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      isRecord(entry[1]) && (malformedCoverage(entry[1]) || malformedOrder(entry[1])),
  );
  if (malformed.length === 0) return repositories;
  const next: Record<string, unknown> = { ...repositories };
  for (const [id, repository] of malformed) {
    const kept = { ...repository };
    if (malformedCoverage(kept)) delete kept.reviewTestCoverage;
    if (malformedOrder(kept)) delete kept.pipelineTestOrder;
    next[id] = kept;
  }
  return next as T;
}

export function normalizePersistedConfig(config: AppConfig): AppConfig {
  const reviewInstructionSanitized = sanitizePersistedReviewInstruction(config);
  const global =
    reviewInstructionSanitized && isRecord(reviewInstructionSanitized.global)
      ? (reviewInstructionSanitized.global as unknown as JsonRecord)
      : null;
  if (!global) return reviewInstructionSanitized;

  const codexMaxConcurrentThreads = resolveCodexMaxConcurrentThreads(
    global.codexMaxConcurrentThreads,
  );
  const claudeBackgroundCommandLimitHours = isValidClaudeBackgroundCommandLimitHours(
    global.claudeBackgroundCommandLimitHours,
  )
    ? global.claudeBackgroundCommandLimitHours
    : undefined;
  const sessionTitleGeneration =
    global.sessionTitleGeneration === undefined
      ? undefined
      : resolveSessionTitleGenerationPolicy(global.sessionTitleGeneration);
  const terminalLinkDefaultTarget = isTerminalLinkDefaultTarget(global.terminalLinkDefaultTarget)
    ? global.terminalLinkDefaultTarget
    : undefined;
  const debugLogRetentionDays = normalizeDebugLogRetentionDays(global.debugLogRetentionDays);
  // The one-time upgrade from a single `debugLogging` switch: whoever had it on
  // keeps saving (the switch itself) and bridge detail (this mapping).
  const logDetail = resolveLogDetail(global);
  const terminalHistoryRetention = normalizeTerminalHistoryRetention({
    enabled: global.terminalHistoryEnabled,
    sessionMb: global.terminalHistoryRetentionMb,
    globalMb: global.terminalHistoryGlobalRetentionMb,
    days: global.terminalHistoryRetentionDays,
  });
  const notificationSounds = normalizeNotificationSoundSettings(global.notificationSounds);
  // A hand-edited or older list keeps every preset that is still valid; the
  // launchers only ever offer what passes the guard.
  const reviewLensPresets =
    global.reviewLensPresets === undefined
      ? undefined
      : sanitizeReviewLensPresets(global.reviewLensPresets);
  const sshAgentSocketPath =
    typeof global.sshAgentSocketPath === "string" &&
    global.sshAgentSocketPath.trim().length <= MAX_SSH_AGENT_SOCKET_PATH_CHARS &&
    !global.sshAgentSocketPath.includes("\0") &&
    path.isAbsolute(global.sshAgentSocketPath.trim())
      ? global.sshAgentSocketPath.trim()
      : undefined;
  const defaultProjectsDirectory =
    typeof global.defaultProjectsDirectory === "string" &&
    global.defaultProjectsDirectory.trim().length <= MAX_DEFAULT_PROJECTS_DIRECTORY_CHARS &&
    !global.defaultProjectsDirectory.includes("\0") &&
    path.isAbsolute(global.defaultProjectsDirectory.trim())
      ? global.defaultProjectsDirectory.trim()
      : undefined;
  const agentMessaging = normalizeAgentMessagingSettings(
    global.agentMessaging,
    config.schemaVersion === 2
      ? { ...DEFAULT_AGENT_MESSAGING_SETTINGS }
      : { ...DEFAULT_AGENT_MESSAGING_SETTINGS, enabled: false },
  );
  const agentAccountAutoSwitch = normalizeAgentAccountAutoSwitchSettings(
    global.agentAccountAutoSwitch,
  );
  const hasExplicitGitHubCredentialSource = typeof global.useHostGitHubCredentials === "boolean";
  const hasLegacyGitHubToken =
    typeof global.githubToken === "string" && global.githubToken.trim().length > 0;
  // Before the source selector existed, a stored PAT was the user's explicit
  // GitHub credential. Preserve that choice during migration instead of
  // silently replacing it with the host's potentially broader `gh` token.
  const useHostGitHubCredentials = hasExplicitGitHubCredentialSource
    ? global.useHostGitHubCredentials
    : !hasLegacyGitHubToken;
  // Before containers had their own setting they received whatever the backend
  // used. Keep that for an install being upgraded, so its pushes and pull
  // requests keep working; only a new install starts without one. A value that
  // is present but unknown shares nothing.
  const containerGitHubCredential =
    global.containerGitHubCredential === undefined
      ? useHostGitHubCredentials
        ? "host-cli"
        : "pat"
      : global.containerGitHubCredential === "host-cli" ||
          global.containerGitHubCredential === "pat"
        ? global.containerGitHubCredential
        : "none";
  const normalizedEnabledAgentPlatforms = normalizeAgentPlatforms(
    global.enabledAgentPlatforms,
    LEGACY_ENABLED_AGENT_PLATFORMS,
  );
  const enabledAgentPlatforms =
    normalizedEnabledAgentPlatforms.length > 0
      ? normalizedEnabledAgentPlatforms
      : [...LEGACY_ENABLED_AGENT_PLATFORMS];
  const favoriteModels = Array.isArray(global.favoriteModels)
    ? global.favoriteModels
        .flatMap((value) => {
          if (!isRecord(value) || !isAgentPlatform(value.platform)) return [];
          const modelId = typeof value.modelId === "string" ? value.modelId.trim() : "";
          return modelId ? [{ platform: value.platform, modelId }] : [];
        })
        .filter(
          (value, index, values) =>
            values.findIndex(
              (candidate) =>
                candidate.platform === value.platform && candidate.modelId === value.modelId,
            ) === index,
        )
    : [];
  // An explicitly stored list is the user's own; an explicitly empty one is
  // them opting into every provider and must survive normalization. Anything
  // else is a pre-existing install being migrated onto the managed pair, which
  // has to keep the providers that install already selected from.
  const openCodeModelProviders = Array.isArray(global.openCodeModelProviders)
    ? normalizeOpenCodeModelProviders(global.openCodeModelProviders)
    : migrateOpenCodeModelProviders(
        storedOpenCodeModelIds(
          global,
          reviewInstructionSanitized.repositories,
          enabledAgentPlatforms,
        ),
      );
  // Fold every tier onto the shared agent-settings shape before anything else
  // reads a model or a mode. Downstream normalization below operates on the
  // migrated block only, so there is exactly one shape in play from here on.
  const unifiedGlobal = migrateGlobalAgentSettings(global);
  // A flat repository `defaultModel` belonged to the agent it was launched
  // with before the former New environments choice became the default agent,
  // so repositories are mapped against the pre-promotion default.
  const legacyGlobalDefaultAgent = firstEnabledAgentPlatform(
    enabledAgentPlatforms,
    unifiedGlobal.defaultAgent,
  );
  const migratedGlobal = migrateBuildDefault(unifiedGlobal, enabledAgentPlatforms);
  const agentSettings: AgentSettingsTier = {
    ...migratedGlobal,
    // The default agent has to be one the user still has enabled. A stored
    // agent for a platform they since turned off would name a launch surface
    // that no longer exists.
    defaultAgent: firstEnabledAgentPlatform(enabledAgentPlatforms, migratedGlobal.defaultAgent),
    platforms: {
      ...migratedGlobal.platforms,
      opencode: (() => {
        const { model: stored, ...opencode } = migratedGlobal.platforms?.opencode ?? {};
        const model = selectableOpenCodeDefaultModel(
          stored,
          favoriteModels,
          openCodeModelProviders,
        );
        // An unreachable default with no favourite to take its place is
        // cleared, which leaves the effective OpenCode default in charge.
        return typeof model === "string" && model ? { ...opencode, model } : opencode;
      })(),
    },
  };

  const migratedRepositories = migrateRepositories(
    reviewInstructionSanitized.repositories,
    legacyGlobalDefaultAgent,
    enabledAgentPlatforms,
  );
  // A repository default outranks the global one everywhere it is read, so the
  // repointing has to reach it too or the unreachable id simply survives one
  // level down. Identity is preserved when nothing moved.
  const repositories = withoutMalformedReviewChoices(
    normalizeOpenCodeRepositoryDefaults(
      migratedRepositories,
      favoriteModels,
      openCodeModelProviders,
    ),
  );

  // The previous release persisted its `enforced` default even when the user
  // only saved an unrelated global setting. With no explicit-choice marker in
  // that format, an unmarked `enforced` value is the legacy implicit default.
  // Remove it once so absence follows the new product default; the version
  // marker prevents a later explicit `enforced` choice from being migrated.
  const storedCoordinatorProviderTierDefaultVersion = global.coordinatorProviderTierDefaultVersion;
  const coordinatorProviderTiers =
    storedCoordinatorProviderTierDefaultVersion === undefined &&
    global.coordinatorProviderTiers === "enforced"
      ? undefined
      : global.coordinatorProviderTiers;
  const coordinatorProviderTierDefaultVersion = normalizeCoordinatorProviderTierDefaultVersion(
    storedCoordinatorProviderTierDefaultVersion,
  );
  const malformedAddressFindingsPolicy =
    global.addressFindingsRepairsPreExisting !== undefined &&
    typeof global.addressFindingsRepairsPreExisting !== "boolean";
  const nextGlobal = stripLegacyKeys(
    {
      ...global,
      agentSettings,
      coordinatorProviderTiers,
      coordinatorProviderTierDefaultVersion,
    },
    LEGACY_GLOBAL_AGENT_KEYS,
  ) as unknown as AppConfig["global"];

  if (malformedAddressFindingsPolicy) delete nextGlobal.addressFindingsRepairsPreExisting;
  const malformedTestCoverage =
    global.reviewTestCoverage !== undefined && !isReviewTestCoverageMode(global.reviewTestCoverage);
  if (malformedTestCoverage) delete nextGlobal.reviewTestCoverage;
  const malformedTransferLimit =
    global.fileTransferLimitMbps !== undefined &&
    !isValidFileTransferLimitMbps(global.fileTransferLimitMbps);
  if (malformedTransferLimit) delete nextGlobal.fileTransferLimitMbps;
  // A malformed home access preference fails closed to off, so the machine stays
  // protected and typed config reads keep decoding.
  const malformedHomeAccess =
    global.orkestratorHomeAccess !== undefined && typeof global.orkestratorHomeAccess !== "boolean";
  if (malformedHomeAccess) nextGlobal.orkestratorHomeAccess = false;

  if (
    !malformedAddressFindingsPolicy &&
    !malformedTestCoverage &&
    !malformedTransferLimit &&
    !malformedHomeAccess &&
    repositories === reviewInstructionSanitized.repositories &&
    global.codexMaxConcurrentThreads === codexMaxConcurrentThreads &&
    global.claudeBackgroundCommandLimitHours === claudeBackgroundCommandLimitHours &&
    global.sessionTitleGeneration === sessionTitleGeneration &&
    global.terminalLinkDefaultTarget === terminalLinkDefaultTarget &&
    global.debugLogRetentionDays === debugLogRetentionDays &&
    JSON.stringify(global.logDetail) === JSON.stringify(logDetail) &&
    global.terminalHistoryEnabled === terminalHistoryRetention.enabled &&
    global.terminalHistoryRetentionMb === terminalHistoryRetention.sessionMb &&
    global.terminalHistoryGlobalRetentionMb === terminalHistoryRetention.globalMb &&
    global.terminalHistoryRetentionDays === terminalHistoryRetention.days &&
    global.sshAgentSocketPath === sshAgentSocketPath &&
    global.defaultProjectsDirectory === defaultProjectsDirectory &&
    global.useHostGitHubCredentials === useHostGitHubCredentials &&
    global.containerGitHubCredential === containerGitHubCredential &&
    JSON.stringify(global.enabledAgentPlatforms) === JSON.stringify(enabledAgentPlatforms) &&
    JSON.stringify(global.favoriteModels ?? []) === JSON.stringify(favoriteModels) &&
    JSON.stringify(global.openCodeModelProviders) === JSON.stringify(openCodeModelProviders) &&
    JSON.stringify(global.agentSettings) === JSON.stringify(agentSettings) &&
    JSON.stringify(global.agentMessaging) === JSON.stringify(agentMessaging) &&
    JSON.stringify(global.agentAccountAutoSwitch ?? {}) ===
      JSON.stringify(agentAccountAutoSwitch) &&
    JSON.stringify(global.notificationSounds) === JSON.stringify(notificationSounds) &&
    JSON.stringify(global.reviewLensPresets) === JSON.stringify(reviewLensPresets) &&
    global.coordinatorProviderTiers === coordinatorProviderTiers &&
    global.coordinatorProviderTierDefaultVersion === coordinatorProviderTierDefaultVersion &&
    config.schemaVersion === 2
  ) {
    return reviewInstructionSanitized;
  }

  return {
    ...reviewInstructionSanitized,
    schemaVersion: 2,
    repositories,
    global: {
      ...nextGlobal,
      codexMaxConcurrentThreads,
      claudeBackgroundCommandLimitHours,
      sessionTitleGeneration,
      terminalLinkDefaultTarget,
      debugLogRetentionDays,
      logDetail,
      terminalHistoryEnabled: terminalHistoryRetention.enabled,
      terminalHistoryRetentionMb: terminalHistoryRetention.sessionMb,
      terminalHistoryGlobalRetentionMb: terminalHistoryRetention.globalMb,
      terminalHistoryRetentionDays: terminalHistoryRetention.days,
      sshAgentSocketPath,
      defaultProjectsDirectory,
      useHostGitHubCredentials,
      containerGitHubCredential,
      enabledAgentPlatforms,
      favoriteModels,
      openCodeModelProviders,
      agentMessaging,
      notificationSounds,
      ...(Object.keys(agentAccountAutoSwitch).length > 0 ? { agentAccountAutoSwitch } : {}),
      ...(reviewLensPresets === undefined ? {} : { reviewLensPresets }),
    } as unknown as AppConfig["global"],
  };
}

/** Drop keys a migration has consumed, so only one shape reaches disk. */
function stripLegacyKeys(record: JsonRecord, keys: readonly string[]): JsonRecord {
  const next = { ...record };
  for (const key of keys) delete next[key];
  return next;
}

function migrateRepositories(
  repositories: AppConfig["repositories"],
  globalDefaultAgent: AgentPlatform,
  enabled: readonly AgentPlatform[],
): AppConfig["repositories"] {
  if (!isRecord(repositories)) return repositories;
  let changed = false;
  const next: JsonRecord = {};
  for (const [id, repository] of Object.entries(repositories)) {
    if (!isRecord(repository)) {
      next[id] = repository;
      continue;
    }
    const migrated = migrateBuildDefault(
      migrateRepositoryAgentSettings(repository, globalDefaultAgent),
      enabled,
    );
    // An empty tier means "inherit everything", which absence already says, so
    // it is omitted rather than written as a `{}` every repository would carry.
    const agentSettings = isEmptyAgentSettings(migrated) ? undefined : migrated;
    // A flat key left on disk would be read again whenever the nested tier is
    // absent (for example after the user clears every override), so any one
    // of them still present is itself a reason to rewrite the record.
    const agentSettingsChanged =
      JSON.stringify(repository.agentSettings) !== JSON.stringify(agentSettings) ||
      LEGACY_REPOSITORY_AGENT_KEYS.some((key) => key in repository);
    // Older clients could store arbitrary extension keys in a repository.
    const invalidBuildIntent =
      "lastBuildIntent" in repository && !isBuildIntent(repository.lastBuildIntent);
    if (!agentSettingsChanged && !invalidBuildIntent) {
      next[id] = repository;
      continue;
    }
    changed = true;
    const stripped = agentSettingsChanged
      ? stripLegacyKeys(repository, LEGACY_REPOSITORY_AGENT_KEYS)
      : { ...repository };
    if (agentSettingsChanged) {
      if (agentSettings) stripped.agentSettings = agentSettings;
      else delete stripped.agentSettings;
    }
    if (invalidBuildIntent) delete stripped.lastBuildIntent;
    next[id] = stripped;
  }
  return changed ? (next as AppConfig["repositories"]) : repositories;
}

/** A new install's config; built in protocol so every client shows the same defaults. */
export function defaultConfig(): AppConfig {
  return createDefaultAppConfig();
}

export function defaultRepositoryConfig(): RepositoryConfig {
  return {
    defaultBranch: "main",
    prBaseBranch: "main",
  };
}
