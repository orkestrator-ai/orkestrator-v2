import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import * as backend from "@/lib/backend";
import { isWindowMachine, useAccountMachine } from "./account-machine";
import { useSettingsConfig } from "./settings-config";
import { getGatewayTokenValidationError } from "@/lib/gateway-token";
import { getReviewInstructionValidationError } from "@orkestrator/protocol/review-instruction";
import { resolveReviewLensPresets } from "@orkestrator/protocol/review-lens";
import { reviewLensDraftError } from "@/components/review/ReviewLensField";
import { reviewLensPresetsError } from "./agent/ReviewLensPresetsEditor";
import { DEFAULT_COORDINATOR_PROVIDER_TIER } from "@orkestrator/protocol/coordinator";
import {
  MULTI_REVIEW_DEFAULT_ENGINE,
  type MultiReviewEngine,
} from "@orkestrator/protocol/multi-review";
import {
  coordinatorWebResearchSetting,
  normalizeCoordinatorResearchMcpServers,
  type CoordinatorResearchMcpServer,
  type CoordinatorWebResearch,
} from "@orkestrator/protocol/coordinator-web-research";
import { useTimedCopyFeedback } from "@/hooks/useTimedCopyFeedback";
import { DEFAULT_REVIEW_INSTRUCTION } from "@/prompts";
import type {
  DomainTestResult,
  GatewayTokenSettings,
  GlobalConfig,
  PreferredEditor,
  WebClientStatus,
} from "@/types";
import {
  DEFAULT_TERMINAL_APPEARANCE,
  DEFAULT_TERMINAL_SCROLLBACK,
  isValidHexColor,
} from "@/constants/terminal";
import { type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  normalizeAgentSettings,
  type AgentSettingsTier,
} from "@orkestrator/protocol/agent-settings";
import { normalizeOpenCodeModelProviders } from "@orkestrator/protocol/native-agent";
import { resolveClaudeBackgroundCommandLimitHours } from "@orkestrator/protocol/claude-background-commands";
import { resolveSessionTitleGenerationPolicy } from "@orkestrator/protocol/session-title-generation";
import { resolveLogDetail } from "@orkestrator/protocol/log-policy";
import { resolveTerminalLinkDefaultTarget } from "@orkestrator/protocol/terminal-link-target";
import {
  MAX_DEBUG_LOG_RETENTION_DAYS,
  MIN_DEBUG_LOG_RETENTION_DAYS,
  isValidDebugLogRetentionDays,
  normalizeDebugLogRetentionDays,
} from "@orkestrator/protocol/debug-logging";
import {
  DEFAULT_TERMINAL_HISTORY_ENABLED,
  DEFAULT_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
  DEFAULT_TERMINAL_HISTORY_RETENTION_DAYS,
  DEFAULT_TERMINAL_HISTORY_RETENTION_MB,
  MAX_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
  MAX_TERMINAL_HISTORY_RETENTION_DAYS,
  MAX_TERMINAL_HISTORY_RETENTION_MB,
  MIN_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
  MIN_TERMINAL_HISTORY_RETENTION_DAYS,
  MIN_TERMINAL_HISTORY_RETENTION_MB,
} from "@orkestrator/protocol/terminal-history";
import {
  MAX_SSH_AGENT_SOCKET_PATH_CHARS,
  SSH_AGENT_SOCKET_PATH_ERROR_MESSAGES,
} from "@orkestrator/protocol/ssh-agent-socket";
import { MAX_DEFAULT_PROJECTS_DIRECTORY_CHARS } from "@orkestrator/protocol/project-copy";
import { settingValuesEqual } from "@orkestrator/protocol/setting-sources";
import { parseAllowlistEntry } from "@orkestrator/protocol/network-allowlist";
import { GlobalSettingsSections } from "./GlobalSettings.sections";
import {
  debouncedCoreFieldsSignature,
  immediateCoreFields,
  globalConfigPatchFromCoreFields,
  type CoreFieldsSnapshot,
} from "./global-settings-patch";
import { SETTINGS_PAGE_DEFAULT_WIDTH_CLASS } from "./SettingsPageLayout";
import { cn } from "@/lib/utils";
import { editableAgentSettings } from "@/lib/agent-settings";
import { SETTINGS_CATALOG } from "@/lib/settings-catalog/catalog";
import { SETTING_TIMING_SHORT } from "@/lib/settings-catalog/scope";
import { useSettingsDraftRegistry } from "./search/settings-explain";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("web.settings");

// Long enough that a slider drag or a fast typist produces one write, short
// enough that releasing a control feels like it saved immediately. Switches
// and selects skip it (ui-performance 2006, FB-10a): see `DEBOUNCED_CORE_FIELDS`.
export const AUTO_SAVE_DEBOUNCE_MS = 400;

const DEFAULT_CODEX_MAX_CONCURRENT_THREADS = 5;

// The debounce effect re-arms on every edit, so a save that changes nothing is
// stopped instead of retried forever. A failed propagation is retried a bounded
// number of times before the form gives up and waits for the user.
const MAX_GITHUB_PROPAGATION_RETRIES = 2;

/** Filenames are case-sensitive, so these dedupe exactly. */
export function normalizeEnvPatternsInput(value: string | string[]): string[] {
  const list = Array.isArray(value) ? value : value.split(",");
  return [...new Set(list.map((entry) => entry.trim()).filter((entry) => entry.length > 0))];
}

/**
 * DNS is not case-sensitive, so `example.com` and `Example.com` are one domain.
 * The first spelling the user typed is the one kept.
 */
export function normalizeAllowedDomainsInput(value: string | string[]): string[] {
  const list = Array.isArray(value) ? value : value.split("\n");
  const domains: string[] = [];
  const seen = new Set<string>();
  for (const entry of list.map((domain) => domain.trim())) {
    if (entry.length === 0 || seen.has(entry.toLowerCase())) continue;
    seen.add(entry.toLowerCase());
    domains.push(entry);
  }
  return domains;
}

/** The same fields as `CoreFieldsSnapshot`, read from the persisted config. */
function savedAddressFindingsRepair(global: GlobalConfig): boolean {
  return (
    global.addressFindingsPreExistingRepairSupported === true &&
    global.addressFindingsRepairsPreExisting === true
  );
}

export function storedCoreFields(global: GlobalConfig): CoreFieldsSnapshot {
  const appearance = global.terminalAppearance || DEFAULT_TERMINAL_APPEARANCE;
  return {
    envFilePatterns: normalizeEnvPatternsInput(global.envFilePatterns),
    allowedDomains: normalizeAllowedDomainsInput(global.allowedDomains ?? []),
    useHostGitHubCredentials: global.useHostGitHubCredentials ?? true,
    containerGitHubCredential: global.containerGitHubCredential ?? "none",
    sshAgentSocketPath: global.sshAgentSocketPath ?? "",
    autoMergeRequireChecks: global.autoMergeRequireChecks ?? true,
    autoSteer: global.autoSteer ?? false,
    defaultProjectsDirectory: global.defaultProjectsDirectory ?? "",
    useHostClaudeCredentials: global.useHostClaudeCredentials ?? true,
    preferredEditor: global.preferredEditor ?? "vscode",
    enabledAgentPlatforms: global.enabledAgentPlatforms ?? ["claude", "codex", "opencode"],
    coordinatorProviderTiers: global.coordinatorProviderTiers ?? DEFAULT_COORDINATOR_PROVIDER_TIER,
    coordinatorWebResearch: coordinatorWebResearchSetting(global.coordinatorWebResearch),
    coordinatorResearchMcpServers: normalizeCoordinatorResearchMcpServers(
      global.coordinatorResearchMcpServers,
    ),
    agentSettings: editableAgentSettings(global.agentSettings, global.enabledAgentPlatforms),
    openCodeModelProviders: normalizeOpenCodeModelProviders(global.openCodeModelProviders),
    codexMaxConcurrentThreads:
      global.codexMaxConcurrentThreads ?? DEFAULT_CODEX_MAX_CONCURRENT_THREADS,
    claudeBackgroundCommandLimitHours: resolveClaudeBackgroundCommandLimitHours(
      global.claudeBackgroundCommandLimitHours,
    ),
    sessionTitleGeneration: resolveSessionTitleGenerationPolicy(global.sessionTitleGeneration),
    terminalAppearance: {
      fontFamily: appearance.fontFamily,
      fontSize: appearance.fontSize,
      backgroundColor: appearance.backgroundColor,
    },
    terminalScrollback: global.terminalScrollback ?? DEFAULT_TERMINAL_SCROLLBACK,
    terminalLinkDefaultTarget: resolveTerminalLinkDefaultTarget(global.terminalLinkDefaultTarget),
    terminalHistoryEnabled: global.terminalHistoryEnabled ?? DEFAULT_TERMINAL_HISTORY_ENABLED,
    terminalHistoryRetentionMb:
      global.terminalHistoryRetentionMb ?? DEFAULT_TERMINAL_HISTORY_RETENTION_MB,
    terminalHistoryGlobalRetentionMb:
      global.terminalHistoryGlobalRetentionMb ?? DEFAULT_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
    terminalHistoryRetentionDays:
      global.terminalHistoryRetentionDays ?? DEFAULT_TERMINAL_HISTORY_RETENTION_DAYS,
    experimentalScheduling: global.experimentalScheduling ?? false,
    localWindowGatewayTransport: global.localWindowGatewayTransport ?? true,
    experimentalGraphs: global.experimentalGraphs ?? false,
    experimentalSelfImprovement: global.experimentalSelfImprovement ?? false,
    experimentalTmux: global.experimentalTmux ?? false,
    debugLogging: global.debugLogging ?? false,
    debugLogRetentionDays: normalizeDebugLogRetentionDays(global.debugLogRetentionDays),
    logDetail: resolveLogDetail(global),
    logDetailKeepRaised: global.logDetailKeepRaised === true,
    webClientEnabled: global.webClientEnabled ?? true,
    reviewInstruction: getSavedReviewInstruction(global.reviewInstruction),
    reviewLensPresets: resolveReviewLensPresets(global.reviewLensPresets),
    multiReviewEngine: global.multiReviewEngine ?? MULTI_REVIEW_DEFAULT_ENGINE,
    addressFindingsRepairsPreExisting: savedAddressFindingsRepair(global),
  };
}

export function getSshAgentSocketPathValidationError(value: string): string | null {
  const candidate = value.trim();
  if (!candidate) return null;
  if (candidate.length > MAX_SSH_AGENT_SOCKET_PATH_CHARS) {
    return SSH_AGENT_SOCKET_PATH_ERROR_MESSAGES.tooLong;
  }
  if (candidate.includes("\0")) {
    return SSH_AGENT_SOCKET_PATH_ERROR_MESSAGES.containsNull;
  }
  if (!candidate.startsWith("/")) {
    return SSH_AGENT_SOCKET_PATH_ERROR_MESSAGES.notAbsolute;
  }
  return null;
}

export function sshAgentSocketPathForSave(value: string): string | undefined {
  return value.trim() || undefined;
}

/** Empty means "the most common parent of this machine's projects". */
export function getDefaultProjectsDirectoryValidationError(value: string): string | null {
  const candidate = value.trim();
  if (!candidate) return null;
  if (candidate.length > MAX_DEFAULT_PROJECTS_DIRECTORY_CHARS || candidate.includes("\0")) {
    return "The default projects folder is not a valid path.";
  }
  if (!candidate.startsWith("/")) return "The default projects folder must be an absolute path.";
  return null;
}

function getSavedReviewInstruction(value: unknown): string {
  return typeof value === "string" && getReviewInstructionValidationError(value) === null
    ? value
    : DEFAULT_REVIEW_INSTRUCTION;
}

/**
 * Exactly the persisted values this form syncs itself from.
 *
 * The config store replaces `config.global` on every write, including writes
 * this form does not own — the Defaults pane's favourite star and drag-reorder
 * persist `favoriteModels` optimistically while the user is still editing.
 * Re-syncing on object identity alone would discard those in-progress edits
 * with no indication and leave Save Changes disabled, so the sync is keyed on
 * the values instead. Any field the sync effect below reads belongs here.
 */
export function globalFormSignature(global: GlobalConfig): string {
  return JSON.stringify([
    global.envFilePatterns,
    global.useHostGitHubCredentials ?? true,
    global.containerGitHubCredential ?? "none",
    global.sshAgentSocketPath ?? "",
    global.autoMergeRequireChecks ?? true,
    global.autoSteer ?? false,
    global.defaultProjectsDirectory ?? "",
    global.useHostClaudeCredentials ?? true,
    global.allowedDomains ?? [],
    global.preferredEditor ?? "vscode",
    global.enabledAgentPlatforms ?? ["claude", "codex", "opencode"],
    global.coordinatorProviderTiers ?? DEFAULT_COORDINATOR_PROVIDER_TIER,
    coordinatorWebResearchSetting(global.coordinatorWebResearch),
    normalizeCoordinatorResearchMcpServers(global.coordinatorResearchMcpServers),
    normalizeOpenCodeModelProviders(global.openCodeModelProviders),
    global.codexMaxConcurrentThreads ?? DEFAULT_CODEX_MAX_CONCURRENT_THREADS,
    resolveClaudeBackgroundCommandLimitHours(global.claudeBackgroundCommandLimitHours),
    resolveSessionTitleGenerationPolicy(global.sessionTitleGeneration),
    global.terminalAppearance?.fontFamily ?? "",
    global.terminalAppearance?.fontSize ?? 0,
    global.terminalAppearance?.backgroundColor ?? "",
    global.terminalScrollback ?? DEFAULT_TERMINAL_SCROLLBACK,
    resolveTerminalLinkDefaultTarget(global.terminalLinkDefaultTarget),
    global.terminalHistoryEnabled ?? DEFAULT_TERMINAL_HISTORY_ENABLED,
    global.terminalHistoryRetentionMb ?? DEFAULT_TERMINAL_HISTORY_RETENTION_MB,
    global.terminalHistoryGlobalRetentionMb ?? DEFAULT_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
    global.terminalHistoryRetentionDays ?? DEFAULT_TERMINAL_HISTORY_RETENTION_DAYS,
    global.experimentalScheduling ?? false,
    global.localWindowGatewayTransport ?? true,
    global.experimentalGraphs ?? false,
    global.experimentalSelfImprovement ?? false,
    global.experimentalTmux ?? false,
    global.debugLogging ?? false,
    normalizeDebugLogRetentionDays(global.debugLogRetentionDays),
    resolveLogDetail(global),
    global.logDetailKeepRaised === true,
    global.webClientEnabled ?? true,
    getSavedReviewInstruction(global.reviewInstruction),
    resolveReviewLensPresets(global.reviewLensPresets),
    global.multiReviewEngine ?? MULTI_REVIEW_DEFAULT_ENGINE,
    global.addressFindingsPreExistingRepairSupported === true,
    savedAddressFindingsRepair(global),
    // Canonical shape, so an edit that only reorders keys is not a change.
    editableAgentSettings(global.agentSettings, global.enabledAgentPlatforms),
  ]);
}

/**
 * Says when the settings a save changed take effect, unless they all apply at
 * once: " Session titles applies to new agent sessions."
 */
export function savedTimingNote(keys: readonly string[]): string {
  const later = SETTINGS_CATALOG.filter(
    (descriptor) =>
      descriptor.value &&
      keys.includes(descriptor.value.key) &&
      descriptor.appliesWhen !== "immediately",
  );
  if (later.length === 0) return "";
  const timings = [...new Set(later.map((descriptor) => descriptor.appliesWhen))];
  if (
    later.length === 1 ||
    (timings.length === 1 && new Set(later.map((d) => d.value!.key)).size === 1)
  ) {
    return ` ${later[0]!.label} ${SETTING_TIMING_SHORT[later[0]!.appliesWhen]}.`;
  }
  return ` Some changes apply later: ${timings.map((timing) => SETTING_TIMING_SHORT[timing].replace(/^applies /, "")).join("; ")}.`;
}

interface GlobalSettingsProps {
  activeSection: string;
}

export function GlobalSettings({ activeSection }: GlobalSettingsProps) {
  const { config, setConfig, ready: machineReady } = useSettingsConfig();
  const { machine } = useAccountMachine();
  const global = config.global;
  const addressFindingsRepairSupported = global.addressFindingsPreExistingRepairSupported === true;

  const [envPatterns, setEnvPatterns] = useState(global.envFilePatterns.join(", "));
  const [anthropicApiKey, setAnthropicApiKey] = useState("");
  const [cursorApiKey, setCursorApiKey] = useState("");
  const [openCodeZenApiKey, setOpenCodeZenApiKey] = useState("");
  // Bumped after a credential save so the plan-usage card on that platform
  // remounts and re-reads immediately instead of waiting for the cache TTL.
  const [planUsageRefreshToken, setPlanUsageRefreshToken] = useState(0);
  const [useHostGitHubCredentials, setUseHostGitHubCredentials] = useState(
    global.useHostGitHubCredentials ?? true,
  );
  const [containerGitHubCredential, setContainerGitHubCredential] = useState(
    global.containerGitHubCredential ?? "none",
  );
  const [sshAgentSocketPath, setSshAgentSocketPath] = useState(global.sshAgentSocketPath ?? "");
  const [autoMergeRequireChecks, setAutoMergeRequireChecks] = useState(
    global.autoMergeRequireChecks ?? true,
  );
  const [autoSteer, setAutoSteer] = useState(global.autoSteer ?? false);
  const [defaultProjectsDirectory, setDefaultProjectsDirectory] = useState(
    global.defaultProjectsDirectory ?? "",
  );
  const [useHostClaudeCredentials, setUseHostClaudeCredentials] = useState(
    global.useHostClaudeCredentials ?? true,
  );
  const [githubToken, setGithubToken] = useState("");
  const [allowedDomains, setAllowedDomains] = useState((global.allowedDomains || []).join("\n"));
  const [preferredEditor, setPreferredEditor] = useState<PreferredEditor>(
    global.preferredEditor || "vscode",
  );
  // One block for every agent setting. Each pane edits a slice of it and the
  // whole thing is written on save, which is what makes the three tiers
  // identical in shape.
  const [agentSettings, setAgentSettings] = useState<AgentSettingsTier>(() =>
    editableAgentSettings(global.agentSettings, global.enabledAgentPlatforms),
  );
  const [enabledAgentPlatforms, setEnabledAgentPlatforms] = useState<AgentPlatform[]>(
    global.enabledAgentPlatforms ?? ["claude", "codex", "opencode"],
  );
  const [coordinatorProviderTiers, setCoordinatorProviderTiers] = useState<
    "enforced" | "provider-configured" | "advisory"
  >(global.coordinatorProviderTiers ?? DEFAULT_COORDINATOR_PROVIDER_TIER);
  const [coordinatorWebResearch, setCoordinatorWebResearch] = useState<CoordinatorWebResearch>(() =>
    coordinatorWebResearchSetting(global.coordinatorWebResearch),
  );
  const [coordinatorResearchMcpServers, setCoordinatorResearchMcpServers] = useState<
    CoordinatorResearchMcpServer[]
  >(() => normalizeCoordinatorResearchMcpServers(global.coordinatorResearchMcpServers));
  const [openCodeModelProviders, setOpenCodeModelProviders] = useState<string[]>(() =>
    normalizeOpenCodeModelProviders(global.openCodeModelProviders),
  );
  const [openCodeProviderDraft, setOpenCodeProviderDraft] = useState("");
  const [codexMaxConcurrentThreads, setCodexMaxConcurrentThreads] = useState(
    global.codexMaxConcurrentThreads ?? DEFAULT_CODEX_MAX_CONCURRENT_THREADS,
  );
  const [claudeBackgroundCommandLimitHours, setClaudeBackgroundCommandLimitHours] = useState(() =>
    resolveClaudeBackgroundCommandLimitHours(global.claudeBackgroundCommandLimitHours),
  );
  const [sessionTitleGeneration, setSessionTitleGeneration] = useState(() =>
    resolveSessionTitleGenerationPolicy(global.sessionTitleGeneration),
  );
  const [terminalFontFamily, setTerminalFontFamily] = useState(
    global.terminalAppearance?.fontFamily || DEFAULT_TERMINAL_APPEARANCE.fontFamily,
  );
  const [terminalFontSize, setTerminalFontSize] = useState(
    global.terminalAppearance?.fontSize || DEFAULT_TERMINAL_APPEARANCE.fontSize,
  );
  const [terminalBackgroundColor, setTerminalBackgroundColor] = useState(
    global.terminalAppearance?.backgroundColor || DEFAULT_TERMINAL_APPEARANCE.backgroundColor,
  );
  const [terminalScrollback, setTerminalScrollback] = useState(
    typeof global.terminalScrollback === "number"
      ? global.terminalScrollback
      : DEFAULT_TERMINAL_SCROLLBACK,
  );
  const [terminalLinkDefaultTarget, setTerminalLinkDefaultTarget] = useState(() =>
    resolveTerminalLinkDefaultTarget(global.terminalLinkDefaultTarget),
  );
  const [terminalHistoryRetentionMb, setTerminalHistoryRetentionMb] = useState(
    global.terminalHistoryRetentionMb ?? DEFAULT_TERMINAL_HISTORY_RETENTION_MB,
  );
  const [terminalHistoryEnabled, setTerminalHistoryEnabled] = useState(
    global.terminalHistoryEnabled ?? DEFAULT_TERMINAL_HISTORY_ENABLED,
  );
  const [terminalHistoryGlobalRetentionMb, setTerminalHistoryGlobalRetentionMb] = useState(
    global.terminalHistoryGlobalRetentionMb ?? DEFAULT_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
  );
  const [terminalHistoryRetentionDays, setTerminalHistoryRetentionDays] = useState(
    global.terminalHistoryRetentionDays ?? DEFAULT_TERMINAL_HISTORY_RETENTION_DAYS,
  );
  const [experimentalScheduling, setExperimentalScheduling] = useState(
    global.experimentalScheduling ?? false,
  );
  const [localWindowGatewayTransport, setLocalWindowGatewayTransport] = useState(
    global.localWindowGatewayTransport ?? true,
  );
  const [experimentalGraphs, setExperimentalGraphs] = useState(global.experimentalGraphs ?? false);
  const [experimentalSelfImprovement, setExperimentalSelfImprovement] = useState(
    global.experimentalSelfImprovement ?? false,
  );
  const [experimentalTmux, setExperimentalTmux] = useState(global.experimentalTmux ?? false);
  const [debugLogging, setDebugLogging] = useState(global.debugLogging ?? false);
  const [debugLogRetentionDays, setDebugLogRetentionDays] = useState(
    normalizeDebugLogRetentionDays(global.debugLogRetentionDays),
  );
  const [logDetail, setLogDetail] = useState(resolveLogDetail(global));
  const [logDetailKeepRaised, setLogDetailKeepRaised] = useState(
    global.logDetailKeepRaised === true,
  );
  const [webClientEnabled, setWebClientEnabled] = useState(global.webClientEnabled ?? true);
  const [reviewInstruction, setReviewInstruction] = useState(
    getSavedReviewInstruction(global.reviewInstruction),
  );
  const [reviewLensPresets, setReviewLensPresets] = useState(() =>
    resolveReviewLensPresets(global.reviewLensPresets),
  );
  const [multiReviewEngine, setMultiReviewEngine] = useState<MultiReviewEngine>(
    global.multiReviewEngine ?? MULTI_REVIEW_DEFAULT_ENGINE,
  );
  const [addressFindingsRepairsPreExisting, setAddressFindingsRepairsPreExisting] = useState(
    savedAddressFindingsRepair(global),
  );
  const [webClientStatus, setWebClientStatus] = useState<WebClientStatus | null>(null);
  const [webClientApplyError, setWebClientApplyError] = useState<string | null>(null);
  const [gatewayTokenSettings, setGatewayTokenSettings] = useState<GatewayTokenSettings | null>(
    null,
  );
  const [gatewayToken, setGatewayToken] = useState("");
  const [savedGatewayToken, setSavedGatewayToken] = useState("");
  const [gatewayTokenLoadError, setGatewayTokenLoadError] = useState<string | null>(null);
  const [isLoadingWebClientStatus, setIsLoadingWebClientStatus] = useState(false);
  const [isLoadingGatewayToken, setIsLoadingGatewayToken] = useState(false);
  const [logDirectory, setLogDirectory] = useState<string | null>(null);
  const [logStorageStats, setLogStorageStats] = useState<backend.LogStorageStats | null>(null);
  const [isLoadingLogStorage, setIsLoadingLogStorage] = useState(false);
  const [isCleaningLogs, setIsCleaningLogs] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [showCursorApiKey, setShowCursorApiKey] = useState(false);
  const [showOpenCodeZenApiKey, setShowOpenCodeZenApiKey] = useState(false);
  const [showGithubToken, setShowGithubToken] = useState(false);
  const [showGatewayToken, setShowGatewayToken] = useState(false);
  const { copied: gatewayTokenCopied, copy: copyGatewayToken } = useTimedCopyFeedback();
  const { copied: webClientUrlCopied, copy: copyWebClientUrl } = useTimedCopyFeedback();
  const [isResettingTailscaleServe, setIsResettingTailscaleServe] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveErrorMessage, setSaveErrorMessage] = useState<string | null>(null);
  // The stored keys the last successful save changed, for its timing note.
  const [lastSavedKeys, setLastSavedKeys] = useState<readonly string[]>([]);
  const [githubCredentialPropagationPending, setGithubCredentialPropagationPending] =
    useState(false);
  const [domainErrors, setDomainErrors] = useState<string[]>([]);
  const [colorError, setColorError] = useState<string | null>(null);
  const [isTesting, setIsTesting] = useState(false);
  const [testResults, setTestResults] = useState<DomainTestResult[] | null>(null);
  const webClientStatusRequestRef = useRef(0);
  const logStorageRequestRef = useRef(0);
  // The last `global` this form synced itself from, as a value rather than an
  // object identity. `null` until the first sync so a fresh mount always runs.
  const syncedGlobalSignatureRef = useRef<string | null>(null);
  // The `global` those values came from: the baseline a save diffs against, so
  // only the fields edited here are sent and nothing else is overwritten.
  const syncedGlobalRef = useRef<GlobalConfig>(global);
  const unconfirmedSave = useRef<{ desired: CoreFieldsSnapshot; keys: string[] } | null>(null);
  const replaceDraft = useRef(false);

  // Sync local state when config changes in the store
  useEffect(() => {
    // A store write that changes none of the values this form edits must not
    // reach the setters below: they would discard whatever the user has typed
    // or selected but not yet saved. The Defaults pane's favourite star is the
    // routine case — it persists `favoriteModels` from inside this very form.
    const signature = globalFormSignature(global);
    if (syncedGlobalSignatureRef.current === signature) return;
    const baseline = syncedGlobalRef.current;
    const replace = replaceDraft.current;
    if (unconfirmedSave.current && !replace) return;
    replaceDraft.current = false;
    const sync = <T,>(
      set: (update: (value: T) => T) => void,
      read: (global: GlobalConfig) => T,
      force = false,
    ) => {
      const previous = read(baseline);
      const next = read(global);
      set((current) => (replace || force || !settingValuesEqual(previous, next) ? next : current));
    };
    syncedGlobalSignatureRef.current = signature;
    syncedGlobalRef.current = global;
    sync(setEnvPatterns, (global) => global.envFilePatterns.join(", "));
    // Credential inputs are deliberately not reset here. They are write-only and
    // cleared explicitly once their save succeeds, so preserving whatever is
    // typed keeps a rejected secret retryable across an unrelated store write.
    sync(setUseHostGitHubCredentials, (global) => global.useHostGitHubCredentials ?? true);
    sync(setContainerGitHubCredential, (global) => global.containerGitHubCredential ?? "none");
    sync(setSshAgentSocketPath, (global) => global.sshAgentSocketPath ?? "");
    sync(setAutoMergeRequireChecks, (global) => global.autoMergeRequireChecks ?? true);
    sync(setAutoSteer, (global) => global.autoSteer ?? false);
    sync(setDefaultProjectsDirectory, (global) => global.defaultProjectsDirectory ?? "");
    sync(setUseHostClaudeCredentials, (global) => global.useHostClaudeCredentials ?? true);
    sync(setAllowedDomains, (global) => (global.allowedDomains || []).join("\n"));
    sync(setPreferredEditor, (global) => global.preferredEditor || "vscode");
    sync<AgentPlatform[]>(
      setEnabledAgentPlatforms,
      (global) => global.enabledAgentPlatforms ?? ["claude", "codex", "opencode"],
    );
    sync(
      setCoordinatorProviderTiers,
      (global) => global.coordinatorProviderTiers ?? DEFAULT_COORDINATOR_PROVIDER_TIER,
    );
    sync(setCoordinatorWebResearch, (global) =>
      coordinatorWebResearchSetting(global.coordinatorWebResearch),
    );
    sync(setCoordinatorResearchMcpServers, (global) =>
      normalizeCoordinatorResearchMcpServers(global.coordinatorResearchMcpServers),
    );
    sync(setAgentSettings, (global) =>
      editableAgentSettings(global.agentSettings, global.enabledAgentPlatforms),
    );
    sync(setOpenCodeModelProviders, (global) =>
      normalizeOpenCodeModelProviders(global.openCodeModelProviders),
    );
    sync(
      setCodexMaxConcurrentThreads,
      (global) => global.codexMaxConcurrentThreads ?? DEFAULT_CODEX_MAX_CONCURRENT_THREADS,
    );
    sync(setClaudeBackgroundCommandLimitHours, (global) =>
      resolveClaudeBackgroundCommandLimitHours(global.claudeBackgroundCommandLimitHours),
    );
    sync(setSessionTitleGeneration, (global) =>
      resolveSessionTitleGenerationPolicy(global.sessionTitleGeneration),
    );

    sync(
      setTerminalFontFamily,
      (global) => (global.terminalAppearance || DEFAULT_TERMINAL_APPEARANCE).fontFamily,
    );
    sync(
      setTerminalFontSize,
      (global) => (global.terminalAppearance || DEFAULT_TERMINAL_APPEARANCE).fontSize,
    );
    sync(
      setTerminalBackgroundColor,
      (global) => (global.terminalAppearance || DEFAULT_TERMINAL_APPEARANCE).backgroundColor,
    );
    sync(
      setTerminalScrollback,
      (global) => global.terminalScrollback ?? DEFAULT_TERMINAL_SCROLLBACK,
    );
    sync(setTerminalLinkDefaultTarget, (global) =>
      resolveTerminalLinkDefaultTarget(global.terminalLinkDefaultTarget),
    );
    sync(
      setTerminalHistoryEnabled,
      (global) => global.terminalHistoryEnabled ?? DEFAULT_TERMINAL_HISTORY_ENABLED,
    );
    sync(
      setTerminalHistoryRetentionMb,
      (global) => global.terminalHistoryRetentionMb ?? DEFAULT_TERMINAL_HISTORY_RETENTION_MB,
    );
    sync(
      setTerminalHistoryGlobalRetentionMb,
      (global) =>
        global.terminalHistoryGlobalRetentionMb ?? DEFAULT_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
    );
    sync(
      setTerminalHistoryRetentionDays,
      (global) => global.terminalHistoryRetentionDays ?? DEFAULT_TERMINAL_HISTORY_RETENTION_DAYS,
    );
    sync(setExperimentalScheduling, (global) => global.experimentalScheduling ?? false);
    sync(setLocalWindowGatewayTransport, (global) => global.localWindowGatewayTransport ?? true);
    sync(setExperimentalGraphs, (global) => global.experimentalGraphs ?? false);
    sync(setExperimentalSelfImprovement, (global) => global.experimentalSelfImprovement ?? false);
    sync(setExperimentalTmux, (global) => global.experimentalTmux ?? false);
    sync(setDebugLogging, (global) => global.debugLogging ?? false);
    sync(setDebugLogRetentionDays, (global) =>
      normalizeDebugLogRetentionDays(global.debugLogRetentionDays),
    );
    sync(setLogDetail, (global) => resolveLogDetail(global));
    sync(setLogDetailKeepRaised, (global) => global.logDetailKeepRaised === true);
    sync(setWebClientEnabled, (global) => global.webClientEnabled ?? true);
    sync(setReviewInstruction, (global) => getSavedReviewInstruction(global.reviewInstruction));
    sync(setReviewLensPresets, (global) => resolveReviewLensPresets(global.reviewLensPresets));
    sync(setMultiReviewEngine, (global) => global.multiReviewEngine ?? MULTI_REVIEW_DEFAULT_ENGINE);
    sync(
      setAddressFindingsRepairsPreExisting,
      savedAddressFindingsRepair,
      global.addressFindingsPreExistingRepairSupported !== true,
    );
  }, [global]);

  // Entering the web-client section starts a fresh status load, and entering
  // the debug section (or switching machine while on it) a fresh log storage
  // walk. Their loading state is set here, while rendering, so the effects
  // below only start the requests.
  const [loadedSection, setLoadedSection] = useState<string | null>(null);
  const [loadedMachine, setLoadedMachine] = useState(machine);
  if (loadedSection !== activeSection || (activeSection === "debug" && loadedMachine !== machine)) {
    setLoadedSection(activeSection);
    setLoadedMachine(machine);
    if (activeSection === "web-client") {
      setIsLoadingWebClientStatus(true);
      setIsLoadingGatewayToken(true);
      setGatewayTokenLoadError(null);
    } else if (activeSection === "debug") {
      setIsLoadingLogStorage(true);
    }
  }

  const refreshWebClientStatus = useCallback(() => {
    const requestId = ++webClientStatusRequestRef.current;

    const statusRequest = backend
      .getWebClientStatus()
      .then((status) => {
        if (requestId === webClientStatusRequestRef.current) {
          setWebClientStatus(status);
          setWebClientApplyError(null);
        }
      })
      .catch((error: unknown) => {
        if (requestId === webClientStatusRequestRef.current) {
          setWebClientStatus({
            enabled: true,
            running: false,
            url: null,
            error: error instanceof Error ? error.message : String(error),
            resetAvailable: false,
          });
        }
      })
      .finally(() => {
        if (requestId === webClientStatusRequestRef.current) setIsLoadingWebClientStatus(false);
      });

    const tokenRequest = backend
      .getGatewayTokenSettings()
      .then((settings) => {
        if (requestId !== webClientStatusRequestRef.current) return;
        setGatewayTokenSettings(settings);
        setGatewayToken(settings.token);
        setSavedGatewayToken(settings.token);
      })
      .catch((error: unknown) => {
        if (requestId === webClientStatusRequestRef.current) {
          setGatewayTokenLoadError(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        if (requestId === webClientStatusRequestRef.current) setIsLoadingGatewayToken(false);
      });

    return Promise.all([statusRequest, tokenRequest]);
  }, []);

  useEffect(() => {
    if (activeSection === "web-client") void refreshWebClientStatus();
    return () => {
      webClientStatusRequestRef.current += 1;
    };
  }, [activeSection, refreshWebClientStatus]);

  // `get_log_storage_stats` stats every file under the log tree, so it is kept
  // off the mount path of unrelated sections. The directory itself is a path
  // join on the backend and stays cheap enough to fetch eagerly. Walks and
  // cleanups share one generation so a slower earlier request cannot replace
  // newer stats or clear the spinner while a later walk is still in flight.
  const fetchLogStorage = useCallback(() => {
    const requestId = ++logStorageRequestRef.current;
    return Promise.allSettled([
      backend.getLogDirectory(machine),
      backend.getLogStorageStats(machine),
    ]).then(([directory, stats]) => {
      if (requestId !== logStorageRequestRef.current) return;
      if (directory.status === "fulfilled") setLogDirectory(directory.value);
      setLogStorageStats(stats.status === "fulfilled" ? stats.value : null);
      setIsLoadingLogStorage(false);
    });
  }, [machine]);
  const refreshLogStorage = useCallback(() => {
    setIsLoadingLogStorage(true);
    return fetchLogStorage();
  }, [fetchLogStorage]);

  useEffect(() => {
    backend
      .getLogDirectory(machine)
      .then(setLogDirectory)
      .catch(() => {});
  }, [machine]);

  useEffect(() => {
    if (activeSection === "debug") void fetchLogStorage();
    return () => {
      logStorageRequestRef.current += 1;
    };
  }, [activeSection, fetchLogStorage]);

  const handleCleanupLogs = useCallback(async () => {
    const requestId = ++logStorageRequestRef.current;
    setIsCleaningLogs(true);
    setIsLoadingLogStorage(false);
    try {
      const stats = await backend.cleanupLogs(machine);
      if (requestId !== logStorageRequestRef.current) return;
      setLogStorageStats(stats);
      toast.success("Logs cleaned up");
    } catch (error) {
      if (requestId !== logStorageRequestRef.current) return;
      toast.error("Failed to clean up logs", {
        description: error instanceof Error ? error.message : "Unknown error",
      });
    } finally {
      setIsCleaningLogs(false);
    }
  }, [machine]);

  // What the shared auto-save would persist for the current edit. Kept in a
  // ref so the debounce effect can tell a fresh edit from one that already
  // failed, and refuse to spin retrying a value the backend rejects.
  const coreSignatureRef = useRef("");
  const failedCoreSignatureRef = useRef<string | null>(null);
  const persistCoreRef = useRef<(immediate?: boolean) => Promise<void>>(async () => {});
  const githubPropagationRetryCountRef = useRef(0);
  const githubPropagationFailureToastShownRef = useRef(false);

  // The normalized values the form would persist, alongside the same fields as
  // they are stored. Comparing normalized-to-normalized is what lets a save that
  // changes nothing — a trailing space, a duplicate domain — settle instead of
  // re-arming the debounce on every interval. Credentials are excluded on
  // purpose: they persist when their field loses focus, so a pause mid-typing
  // cannot store a partial secret.
  const localCoreFields = useMemo<CoreFieldsSnapshot>(
    () => ({
      envFilePatterns: normalizeEnvPatternsInput(envPatterns),
      allowedDomains: normalizeAllowedDomainsInput(allowedDomains),
      useHostGitHubCredentials,
      containerGitHubCredential,
      sshAgentSocketPath: sshAgentSocketPathForSave(sshAgentSocketPath) ?? "",
      autoMergeRequireChecks,
      autoSteer,
      defaultProjectsDirectory: defaultProjectsDirectory.trim(),
      useHostClaudeCredentials,
      preferredEditor,
      enabledAgentPlatforms,
      coordinatorProviderTiers,
      coordinatorWebResearch,
      coordinatorResearchMcpServers,
      agentSettings: normalizeAgentSettings(agentSettings),
      openCodeModelProviders: normalizeOpenCodeModelProviders(openCodeModelProviders),
      codexMaxConcurrentThreads,
      claudeBackgroundCommandLimitHours,
      sessionTitleGeneration,
      terminalAppearance: {
        fontFamily: terminalFontFamily,
        fontSize: terminalFontSize,
        backgroundColor: terminalBackgroundColor,
      },
      terminalScrollback,
      terminalLinkDefaultTarget,
      terminalHistoryEnabled,
      terminalHistoryRetentionMb,
      terminalHistoryGlobalRetentionMb,
      terminalHistoryRetentionDays,
      experimentalScheduling,
      localWindowGatewayTransport,
      experimentalGraphs,
      experimentalSelfImprovement,
      experimentalTmux,
      debugLogging,
      debugLogRetentionDays,
      logDetail,
      logDetailKeepRaised,
      webClientEnabled,
      reviewInstruction,
      reviewLensPresets,
      multiReviewEngine,
      addressFindingsRepairsPreExisting:
        addressFindingsRepairSupported && addressFindingsRepairsPreExisting,
    }),
    [
      envPatterns,
      allowedDomains,
      useHostGitHubCredentials,
      containerGitHubCredential,
      sshAgentSocketPath,
      autoMergeRequireChecks,
      autoSteer,
      defaultProjectsDirectory,
      useHostClaudeCredentials,
      preferredEditor,
      enabledAgentPlatforms,
      coordinatorProviderTiers,
      coordinatorWebResearch,
      coordinatorResearchMcpServers,
      agentSettings,
      openCodeModelProviders,
      codexMaxConcurrentThreads,
      claudeBackgroundCommandLimitHours,
      sessionTitleGeneration,
      terminalFontFamily,
      terminalFontSize,
      terminalBackgroundColor,
      terminalScrollback,
      terminalLinkDefaultTarget,
      terminalHistoryEnabled,
      terminalHistoryRetentionMb,
      terminalHistoryGlobalRetentionMb,
      terminalHistoryRetentionDays,
      experimentalScheduling,
      localWindowGatewayTransport,
      experimentalGraphs,
      experimentalSelfImprovement,
      experimentalTmux,
      debugLogging,
      debugLogRetentionDays,
      logDetail,
      logDetailKeepRaised,
      webClientEnabled,
      reviewInstruction,
      reviewLensPresets,
      multiReviewEngine,
      addressFindingsRepairSupported,
      addressFindingsRepairsPreExisting,
    ],
  );
  const localCoreSignature = useMemo(() => JSON.stringify(localCoreFields), [localCoreFields]);
  const typedCoreSignature = useMemo(
    () => debouncedCoreFieldsSignature(localCoreFields),
    [localCoreFields],
  );
  const storedCoreSignature = useMemo(() => JSON.stringify(storedCoreFields(global)), [global]);
  const coreHasChanges =
    localCoreSignature !== storedCoreSignature || githubCredentialPropagationPending;
  // Which stored settings the form holds unsaved edits for, for the field
  // explanations, search navigation and the reset preview.
  const dirtyKeys = useMemo(() => {
    if (localCoreSignature === storedCoreSignature) return [];
    const changes = globalConfigPatchFromCoreFields(localCoreFields, storedCoreFields(global));
    return [...Object.keys(changes.patch), ...changes.unset].sort();
  }, [localCoreSignature, storedCoreSignature, localCoreFields, global]);

  // Latest-value mirrors for the unmount flush. Its effect must run once, so it
  // cannot depend on state that changes on every render; the refs carry the
  // current values into the cleanup instead. They are written after each commit
  // (see the layout effect below the save blocker).
  const coreHasChangesRef = useRef(coreHasChanges);
  const isSavingRef = useRef(isSaving);
  const saveBlockerRef = useRef<{ section: string; message: string } | null>(null);

  // Validate domains on change
  const validateDomainsLocally = useCallback((domainsText: string) => {
    const domains = domainsText
      .split("\n")
      .map((d) => d.trim())
      .filter((d) => d.length > 0);

    const errors: string[] = [];
    for (const domain of domains) {
      if (!parseAllowlistEntry(domain)) {
        errors.push(`Invalid domain or port: ${domain}`);
      }
    }
    setDomainErrors(errors);
    setTestResults(null);
    return errors.length === 0;
  }, []);

  const handleDomainsChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    setAllowedDomains(value);
    validateDomainsLocally(value);
  };

  const handleBackgroundColorChange = (value: string) => {
    setTerminalBackgroundColor(value);
    if (value && !isValidHexColor(value)) {
      setColorError("Invalid hex color format. Use #RGB or #RRGGBB.");
    } else {
      setColorError(null);
    }
  };

  const handleTestDomains = async () => {
    const domains = allowedDomains
      .split("\n")
      .map((d) => d.trim())
      .filter((d) => d.length > 0);

    if (domains.length === 0) return;

    setIsTesting(true);
    setTestResults(null);
    try {
      const results = await backend.testDomainResolution(domains, machine);
      setTestResults(results);
    } catch (err) {
      log.error("domains.test-failed", { error: formatLogError(err) });
    } finally {
      setIsTesting(false);
    }
  };

  /**
   * Push the selected GitHub credential source to every running container.
   *
   * A failure is retained in `githubCredentialPropagationPending` so the next
   * save retries it, but only for a bounded number of attempts: a container that
   * stays unreachable must not turn the form into a write/toast loop. The failure
   * toast is shown once per episode rather than on every retry.
   */
  const propagateGithubCredentials = async () => {
    let failureMessage = "Settings saved, but containers were not updated";
    let failureDescription: string | undefined;
    try {
      const propagateResult = await backend.propagateGithubCredentialsToContainers(machine);
      if (propagateResult.failed.length === 0) {
        githubPropagationRetryCountRef.current = 0;
        githubPropagationFailureToastShownRef.current = false;
        setGithubCredentialPropagationPending(false);
        if (propagateResult.updated.length > 0) {
          toast.success(
            `Updated GitHub credentials in ${propagateResult.updated.length} container(s)`,
          );
        }
        return;
      }
      const failureDetails = propagateResult.failed
        .slice(0, 3)
        .map(([environmentId, message]) => `${environmentId}: ${message}`)
        .join("; ");
      const remainingFailureCount = Math.max(0, propagateResult.failed.length - 3);
      failureMessage = "Settings saved, but some containers were not updated";
      failureDescription = [
        propagateResult.updated.length > 0
          ? `Updated ${propagateResult.updated.length} container(s).`
          : null,
        `Failed: ${failureDetails}${remainingFailureCount > 0 ? `; and ${remainingFailureCount} more` : ""}.`,
      ]
        .filter(Boolean)
        .join(" ");
    } catch (err) {
      log.error("github-credentials.propagate-failed", { error: formatLogError(err) });
      failureDescription = err instanceof Error ? err.message : String(err);
    }

    githubPropagationRetryCountRef.current += 1;
    const retriesExhausted =
      githubPropagationRetryCountRef.current > MAX_GITHUB_PROPAGATION_RETRIES;
    setGithubCredentialPropagationPending(!retriesExhausted);
    if (!githubPropagationFailureToastShownRef.current) {
      githubPropagationFailureToastShownRef.current = true;
      toast.error(failureMessage, {
        description: failureDescription,
      });
    }
  };

  /**
   * Persist every non-secret setting the shared form owns.
   *
   * Auto-save owns this path: it runs debounced whenever any of those fields
   * changes, and on its own it never touches a credential. Credentials are
   * written by `persistCredential` when their field loses focus, so pausing
   * mid-typing cannot store a partial secret and then clear the field.
   */
  const persistCore = async (immediate = false) => {
    if (!machineReady || unconfirmedSave.current || isSavingRef.current) return;
    const signature = coreSignatureRef.current;
    isSavingRef.current = true;
    setIsSaving(true);
    setSaveState("saving");
    let pendingPatch: { desired: CoreFieldsSnapshot; keys: string[] } | null = null;
    try {
      // Only what changed since the form loaded travels; the backend merges it
      // onto its current settings, so another window's edits are kept.
      const baseline = storedCoreFields(syncedGlobalRef.current);
      const desired = immediate ? immediateCoreFields(localCoreFields, baseline) : localCoreFields;
      const changes = globalConfigPatchFromCoreFields(desired, baseline);

      const containerGitHubCredentialChanged =
        containerGitHubCredential !== (global.containerGitHubCredential ?? "none");
      if (containerGitHubCredentialChanged) {
        // A new source is a fresh episode: give propagation its retries again.
        githubPropagationRetryCountRef.current = 0;
        githubPropagationFailureToastShownRef.current = false;
      }

      // A retry of a failed credential propagation has no changes to send; the
      // empty patch writes nothing and answers with the authoritative config.
      pendingPatch = {
        desired,
        keys: [...Object.keys(changes.patch), ...changes.unset],
      };
      const newConfig = await backend.patchGlobalConfig(changes.patch, {
        unset: changes.unset,
        machine,
      });
      pendingPatch = null;
      // Always advance the raw baseline, even when the resolved form values did
      // not change. Also preserve edits made while this save was in flight.
      // A directly opened leaf can have this preference masked by its command
      // node. Adopt the effective value or autosave keeps submitting the same
      // rejected edit. Keep a newer edit made while this request was in flight.
      setAutoSteer((current) =>
        current === autoSteer ? (newConfig.global.autoSteer ?? false) : current,
      );
      setAddressFindingsRepairsPreExisting((current) =>
        current === addressFindingsRepairsPreExisting
          ? savedAddressFindingsRepair(newConfig.global)
          : current,
      );
      setLogDetailKeepRaised((current) =>
        current === logDetailKeepRaised ? newConfig.global.logDetailKeepRaised === true : current,
      );
      // Reconcile against the values this mutation submitted so changes to
      // other fields made during the request remain in the form.
      syncedGlobalRef.current = { ...syncedGlobalRef.current, ...changes.patch };
      for (const key of changes.unset) delete syncedGlobalRef.current[key];
      setConfig(newConfig);
      if (useHostClaudeCredentials !== (global.useHostClaudeCredentials ?? true)) {
        // The Claude plan read goes unavailable when host credentials are off,
        // so the card must re-read rather than serve the pre-toggle snapshot.
        setPlanUsageRefreshToken((token) => token + 1);
      }

      // The web client is this desktop's own; another machine's is not shown.
      if (
        isWindowMachine(machine) &&
        !window.orkestratorGateway?.enabled &&
        webClientEnabled !== (global.webClientEnabled ?? true)
      ) {
        try {
          const nextWebClientStatus = await backend.setWebClientEnabled(webClientEnabled);
          setWebClientStatus(nextWebClientStatus);
          setWebClientApplyError(null);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          setWebClientApplyError(message);
          setWebClientStatus((status) => ({
            enabled: webClientEnabled,
            running: status?.running ?? false,
            url: status?.url ?? null,
            error: message,
            resetAvailable: status?.resetAvailable ?? false,
          }));
          throw error;
        }
      }

      // Apply the containers' credential to the running ones if it changed, or
      // retry a previous partial propagation failure. The backend's own source
      // does not reach them.
      if (containerGitHubCredentialChanged || githubCredentialPropagationPending) {
        await propagateGithubCredentials();
      }
      failedCoreSignatureRef.current = null;
      setSaveErrorMessage(null);
      setLastSavedKeys([...Object.keys(changes.patch), ...changes.unset]);
      setSaveState("saved");
    } catch (err) {
      // Remember the exact edit the backend rejected so the debounce effect does
      // not spin retrying it; any further edit retries naturally.
      failedCoreSignatureRef.current = signature;
      unconfirmedSave.current = pendingPatch;
      setSaveState("error");
      log.error("config.save-failed", { error: formatLogError(err) });
      const message = err instanceof Error ? err.message : "Failed to save settings";
      setSaveErrorMessage(message);
      toast.error("Failed to save settings", { description: message });
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  };

  type CredentialField = "anthropic" | "cursor" | "opencode-zen" | "github";

  const writeCredential = async (field: CredentialField, value: string | null) => {
    let nextConfig;
    if (field === "anthropic") nextConfig = await backend.setAnthropicApiKey(value, machine);
    else if (field === "cursor") nextConfig = await backend.setCursorApiKey(value, machine);
    else if (field === "opencode-zen") {
      nextConfig = await backend.setOpenCodeZenApiKey(value, machine);
    } else nextConfig = await backend.setGitHubToken(value, machine);
    setConfig(nextConfig);
    if (field !== "github") setPlanUsageRefreshToken((token) => token + 1);
  };

  const clearCredentialField = (field: CredentialField) => {
    if (field === "anthropic") setAnthropicApiKey("");
    else if (field === "cursor") setCursorApiKey("");
    else if (field === "opencode-zen") setOpenCodeZenApiKey("");
    else setGithubToken("");
  };

  const resetGithubPropagationRetries = () => {
    githubPropagationRetryCountRef.current = 0;
    githubPropagationFailureToastShownRef.current = false;
  };

  /**
   * Save one credential when its field loses focus.
   *
   * A secret is deliberately not debounced with the rest of the form:
   * auto-saving it while the user is still typing would persist a prefix and
   * clear the field, so the remainder would overwrite the real key. Blur is
   * the first moment the value is whole.
   */
  const persistCredential = async (field: CredentialField) => {
    const value = {
      anthropic: anthropicApiKey,
      cursor: cursorApiKey,
      "opencode-zen": openCodeZenApiKey,
      github: githubToken,
    }[field].trim();
    if (value.length === 0) return;
    setIsSaving(true);
    try {
      await writeCredential(field, value);
      clearCredentialField(field);
      if (field === "github") {
        resetGithubPropagationRetries();
        await propagateGithubCredentials();
      }
    } catch (err) {
      log.error("credential.save-failed", { error: formatLogError(err) });
      const message = err instanceof Error ? err.message : "Failed to save settings";
      toast.error("Failed to save settings", { description: message });
    } finally {
      setIsSaving(false);
    }
  };

  /** Clear a stored credential, after the section has asked for confirmation. */
  const clearCredential = async (field: CredentialField) => {
    setIsSaving(true);
    try {
      await writeCredential(field, null);
      clearCredentialField(field);
      if (field === "github") {
        resetGithubPropagationRetries();
        await propagateGithubCredentials();
      }
    } catch (err) {
      log.error("credential.clear-failed", { error: formatLogError(err) });
      const message = err instanceof Error ? err.message : "Failed to clear credential";
      toast.error("Failed to clear credential", { description: message });
    } finally {
      setIsSaving(false);
    }
  };

  const persistGatewayToken = async () => {
    if (!gatewayTokenSettings?.editable) return;
    if (gatewayToken === savedGatewayToken) return;
    if (getGatewayTokenValidationError(gatewayToken)) return;
    setIsSaving(true);
    try {
      const nextGatewayTokenSettings = await backend.setGatewayToken(gatewayToken);
      setGatewayTokenSettings(nextGatewayTokenSettings);
      setGatewayToken(nextGatewayTokenSettings.token);
      setSavedGatewayToken(nextGatewayTokenSettings.token);
    } catch (err) {
      log.error("gateway-token.save-failed", { error: formatLogError(err) });
      const message = err instanceof Error ? err.message : "Failed to save settings";
      toast.error("Failed to save gateway token", { description: message });
    } finally {
      setIsSaving(false);
    }
  };

  const reviewInstructionValidationError = getReviewInstructionValidationError(reviewInstruction);
  const reviewLensPresetsValidationError = reviewLensPresetsError(reviewLensPresets);
  // A focus being typed in the Multi Review defaults must not be dropped by a save.
  const reviewerLensValidationError = (() => {
    const lenses = agentSettings.multiReview?.reviewerLenses ?? [];
    for (const [index, lens] of lenses.entries()) {
      const error = reviewLensDraftError(lens ?? undefined);
      if (error) return `Reviewer ${index + 1} focus: ${error}`;
    }
    return null;
  })();
  const sshAgentSocketPathValidationError =
    getSshAgentSocketPathValidationError(sshAgentSocketPath);
  const defaultProjectsDirectoryValidationError =
    getDefaultProjectsDirectoryValidationError(defaultProjectsDirectory);

  const sectionSettings = {
    global,
    envPatterns,
    setEnvPatterns,
    anthropicApiKey,
    setAnthropicApiKey,
    cursorApiKey,
    setCursorApiKey,
    openCodeZenApiKey,
    setOpenCodeZenApiKey,
    useHostGitHubCredentials,
    setUseHostGitHubCredentials,
    containerGitHubCredential,
    setContainerGitHubCredential,
    sshAgentSocketPath,
    setSshAgentSocketPath,
    sshAgentSocketPathValidationError,
    autoMergeRequireChecks,
    setAutoMergeRequireChecks,
    autoSteer,
    setAutoSteer,
    defaultProjectsDirectory,
    setDefaultProjectsDirectory,
    defaultProjectsDirectoryValidationError,
    useHostClaudeCredentials,
    setUseHostClaudeCredentials,
    githubToken,
    setGithubToken,
    allowedDomains,
    setAllowedDomains,
    preferredEditor,
    setPreferredEditor,
    agentSettings,
    setAgentSettings,
    enabledAgentPlatforms,
    setEnabledAgentPlatforms,
    coordinatorProviderTiers,
    coordinatorWebResearch,
    coordinatorResearchMcpServers,
    setCoordinatorProviderTiers,
    setCoordinatorWebResearch,
    setCoordinatorResearchMcpServers,
    openCodeModelProviders,
    setOpenCodeModelProviders,
    planUsageRefreshToken,
    setPlanUsageRefreshToken,
    openCodeProviderDraft,
    setOpenCodeProviderDraft,
    codexMaxConcurrentThreads,
    setCodexMaxConcurrentThreads,
    claudeBackgroundCommandLimitHours,
    setClaudeBackgroundCommandLimitHours,
    sessionTitleGeneration,
    setSessionTitleGeneration,
    terminalFontFamily,
    setTerminalFontFamily,
    terminalFontSize,
    setTerminalFontSize,
    terminalBackgroundColor,
    setTerminalBackgroundColor,
    terminalScrollback,
    setTerminalScrollback,
    terminalLinkDefaultTarget,
    setTerminalLinkDefaultTarget,
    terminalHistoryEnabled,
    setTerminalHistoryEnabled,
    terminalHistoryRetentionMb,
    setTerminalHistoryRetentionMb,
    terminalHistoryGlobalRetentionMb,
    setTerminalHistoryGlobalRetentionMb,
    terminalHistoryRetentionDays,
    setTerminalHistoryRetentionDays,
    experimentalScheduling,
    setExperimentalScheduling,
    localWindowGatewayTransport,
    setLocalWindowGatewayTransport,
    experimentalGraphs,
    setExperimentalGraphs,
    experimentalSelfImprovement,
    setExperimentalSelfImprovement,
    experimentalTmux,
    setExperimentalTmux,
    debugLogging,
    setDebugLogging,
    debugLogRetentionDays,
    setDebugLogRetentionDays,
    logDetail,
    setLogDetail,
    logDetailKeepRaised,
    setLogDetailKeepRaised,
    webClientEnabled,
    setWebClientEnabled,
    reviewInstruction,
    setReviewInstruction,
    reviewLensPresets,
    setReviewLensPresets,
    multiReviewEngine,
    setMultiReviewEngine,
    addressFindingsRepairsPreExisting,
    setAddressFindingsRepairsPreExisting,
    webClientStatus,
    setWebClientStatus,
    webClientApplyError,
    setWebClientApplyError,
    gatewayTokenSettings,
    setGatewayTokenSettings,
    gatewayToken,
    setGatewayToken,
    savedGatewayToken,
    setSavedGatewayToken,
    gatewayTokenLoadError,
    setGatewayTokenLoadError,
    isLoadingWebClientStatus,
    setIsLoadingWebClientStatus,
    isLoadingGatewayToken,
    setIsLoadingGatewayToken,
    logDirectory,
    setLogDirectory,
    logStorageStats,
    isLoadingLogStorage,
    isCleaningLogs,
    refreshLogStorage,
    handleCleanupLogs,
    showApiKey,
    setShowApiKey,
    showCursorApiKey,
    setShowCursorApiKey,
    showOpenCodeZenApiKey,
    setShowOpenCodeZenApiKey,
    showGithubToken,
    setShowGithubToken,
    showGatewayToken,
    setShowGatewayToken,
    gatewayTokenCopied,
    copyGatewayToken,
    webClientUrlCopied,
    copyWebClientUrl,
    isResettingTailscaleServe,
    setIsResettingTailscaleServe,
    githubCredentialPropagationPending,
    setGithubCredentialPropagationPending,
    domainErrors,
    setDomainErrors,
    colorError,
    setColorError,
    isTesting,
    setIsTesting,
    testResults,
    setTestResults,
    isSaving,
    handleDomainsChange,
    handleBackgroundColorChange,
    handleTestDomains,
    persistCredential,
    clearCredential,
    persistGatewayToken,
  };

  // A validation failure in one section blocks auto-save for every section: the
  // form's changes are written in one `patch_global_config`, so a bad value in
  // Network or Terminal would otherwise ship alongside an otherwise valid edit.
  const saveBlocker = useMemo(() => {
    const blockers: Array<{ section: string; message: string }> = [];
    if (domainErrors.length > 0) {
      blockers.push({
        section: "network",
        message: "Fix the allowed-domain errors in Network before saving.",
      });
    }
    if (colorError) blockers.push({ section: "terminal", message: colorError });
    if (
      terminalHistoryEnabled &&
      (!Number.isInteger(terminalHistoryRetentionMb) ||
        terminalHistoryRetentionMb < MIN_TERMINAL_HISTORY_RETENTION_MB ||
        terminalHistoryRetentionMb > MAX_TERMINAL_HISTORY_RETENTION_MB ||
        !Number.isInteger(terminalHistoryGlobalRetentionMb) ||
        terminalHistoryGlobalRetentionMb < MIN_TERMINAL_HISTORY_GLOBAL_RETENTION_MB ||
        terminalHistoryGlobalRetentionMb > MAX_TERMINAL_HISTORY_GLOBAL_RETENTION_MB ||
        !Number.isInteger(terminalHistoryRetentionDays) ||
        terminalHistoryRetentionDays < MIN_TERMINAL_HISTORY_RETENTION_DAYS ||
        terminalHistoryRetentionDays > MAX_TERMINAL_HISTORY_RETENTION_DAYS)
    ) {
      blockers.push({
        section: "terminal",
        message: "Terminal history retention values are outside their allowed ranges.",
      });
    }
    if (!isValidDebugLogRetentionDays(debugLogRetentionDays)) {
      blockers.push({
        section: "debug",
        message: `Log retention in Debug must be a whole number from ${MIN_DEBUG_LOG_RETENTION_DAYS} to ${MAX_DEBUG_LOG_RETENTION_DAYS} days.`,
      });
    }
    if (reviewInstructionValidationError) {
      blockers.push({ section: "review", message: reviewInstructionValidationError });
    }
    if (reviewLensPresetsValidationError) {
      blockers.push({ section: "review", message: reviewLensPresetsValidationError });
    }
    if (reviewerLensValidationError) {
      blockers.push({ section: "review", message: reviewerLensValidationError });
    }
    if (sshAgentSocketPathValidationError) {
      blockers.push({ section: "version-control", message: sshAgentSocketPathValidationError });
    }
    if (defaultProjectsDirectoryValidationError) {
      blockers.push({ section: "general", message: defaultProjectsDirectoryValidationError });
    }
    return blockers[0] ?? null;
  }, [
    domainErrors,
    colorError,
    terminalHistoryEnabled,
    terminalHistoryRetentionMb,
    terminalHistoryGlobalRetentionMb,
    terminalHistoryRetentionDays,
    debugLogRetentionDays,
    reviewInstructionValidationError,
    reviewLensPresetsValidationError,
    reviewerLensValidationError,
    sshAgentSocketPathValidationError,
    defaultProjectsDirectoryValidationError,
  ]);
  const reconcileCore = async (useSavedValues: boolean) => {
    if (!machineReady || isSavingRef.current) return;
    const attempt = unconfirmedSave.current;
    if (!attempt) {
      failedCoreSignatureRef.current = null;
      if (!saveBlockerRef.current) void persistCoreRef.current();
      return;
    }
    isSavingRef.current = true;
    setIsSaving(true);
    try {
      // The effective read includes a current result from each owning node.
      // An unconfirmed write is never replayed, including after a split save.
      const current = await backend.getConfig(machine);
      const saved = storedCoreFields(current.global);
      const matches = attempt.keys.every((key) => {
        const field = key as keyof CoreFieldsSnapshot;
        return settingValuesEqual(saved[field], attempt.desired[field]);
      });
      if (matches || useSavedValues) {
        replaceDraft.current = useSavedValues;
        if (useSavedValues) syncedGlobalSignatureRef.current = null;
        unconfirmedSave.current = null;
        failedCoreSignatureRef.current = null;
        setConfig(current);
        setSaveErrorMessage(null);
        setSaveState(matches ? "saved" : "idle");
      } else {
        setSaveErrorMessage(
          "The saved values differ from this edit. Use the saved values to review them before editing again.",
        );
      }
    } catch {
      setSaveErrorMessage(
        "The saved values could not be checked. Try checking again when the machine is reachable.",
      );
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  };
  const reconcileCoreRef = useRef(reconcileCore);
  useLayoutEffect(() => {
    reconcileCoreRef.current = reconcileCore;
    coreSignatureRef.current = localCoreSignature;
    coreHasChangesRef.current = coreHasChanges;
    isSavingRef.current = isSaving;
    saveBlockerRef.current = saveBlocker;
    persistCoreRef.current = persistCore;
  });

  // A typed edit's timer survives switches and saves of other fields.
  const storedTypedSignature = useMemo(
    () => debouncedCoreFieldsSignature(storedCoreFields(global)),
    [global],
  );
  const [typedReadySignature, setTypedReadySignature] = useState<string | null>(null);
  const typedDirty = typedCoreSignature !== storedTypedSignature;
  useEffect(() => {
    if (!typedDirty) return;
    const timer = setTimeout(() => {
      if (
        !machineReady ||
        isSavingRef.current ||
        saveBlockerRef.current ||
        unconfirmedSave.current
      ) {
        setTypedReadySignature(typedCoreSignature);
      } else if (failedCoreSignatureRef.current !== coreSignatureRef.current) {
        void persistCoreRef.current();
      }
    }, AUTO_SAVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [machineReady, typedCoreSignature, typedDirty]);

  useEffect(() => {
    if (!machineReady || !coreHasChanges || isSaving || saveBlocker || unconfirmedSave.current)
      return;
    if (failedCoreSignatureRef.current === localCoreSignature) return;

    const baseline = storedCoreFields(global);
    const immediate = globalConfigPatchFromCoreFields(
      immediateCoreFields(localCoreFields, baseline),
      baseline,
    );
    const saveImmediately = Object.keys(immediate.patch).length > 0 || immediate.unset.length > 0;
    if (!saveImmediately && typedDirty && typedReadySignature !== typedCoreSignature) return;
    const timer = setTimeout(
      () => {
        if (!saveImmediately) setTypedReadySignature(null);
        void persistCoreRef.current(saveImmediately);
      },
      saveImmediately || typedDirty ? 0 : AUTO_SAVE_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [
    coreHasChanges,
    global,
    localCoreFields,
    localCoreSignature,
    typedCoreSignature,
    typedDirty,
    typedReadySignature,
    isSaving,
    saveBlocker,
    machineReady,
  ]);

  // Closing Settings, or switching to Messaging/Skills/MCP/Connections, unmounts
  // this form. Flush a still-debounced edit so it is not silently dropped when
  // the Save button that once covered it is gone.
  useEffect(() => {
    return () => {
      if (
        !coreHasChangesRef.current ||
        isSavingRef.current ||
        saveBlockerRef.current ||
        unconfirmedSave.current
      )
        return;
      if (failedCoreSignatureRef.current === coreSignatureRef.current) return;
      void persistCoreRef.current();
    };
  }, []);

  const draftRegistry = useSettingsDraftRegistry();
  useEffect(() => {
    if (!draftRegistry) return;
    draftRegistry.report({
      dirtyKeys,
      saving: isSaving,
      unconfirmedKeys: unconfirmedSave.current?.keys ?? [],
      blocker: saveBlocker,
      errorMessage:
        saveState === "error" ? (saveErrorMessage ?? "Changes could not be saved") : null,
    });
  }, [draftRegistry, dirtyKeys, isSaving, saveBlocker, saveState, saveErrorMessage]);
  useEffect(() => {
    if (!draftRegistry) return;
    draftRegistry.setRetry((useSavedValues) => void reconcileCoreRef.current(useSavedValues));
    draftRegistry.setDiscard(() => {
      coreHasChangesRef.current = false;
    });
    return () => {
      draftRegistry.setRetry(null);
      draftRegistry.setDiscard(null);
      draftRegistry.report({ dirtyKeys: [], saving: false, blocker: null, errorMessage: null });
    };
  }, [draftRegistry]);

  const SAVE_BLOCKER_SECTION_LABELS: Record<string, string> = {
    network: "Network",
    terminal: "Terminal",
    debug: "Debug",
    review: "Review",
    general: "General",
    "version-control": "Version control",
  };
  const saveStatus = saveBlocker
    ? {
        tone: "blocked" as const,
        text: `Not saved — ${saveBlocker.message} (${SAVE_BLOCKER_SECTION_LABELS[saveBlocker.section] ?? saveBlocker.section})`,
      }
    : isSaving
      ? { tone: "pending" as const, text: "Saving…" }
      : saveState === "error"
        ? { tone: "blocked" as const, text: "Changes could not be saved." }
        : coreHasChanges
          ? { tone: "pending" as const, text: "Unsaved changes" }
          : saveState === "saved"
            ? {
                tone: "saved" as const,
                text: `All changes saved.${savedTimingNote(lastSavedKeys)}`,
              }
            : null;

  return (
    <div className="flex h-full flex-col">
      {saveStatus && (
        <div
          role="status"
          aria-live="polite"
          className={cn(
            "mb-4 rounded-md border px-3 py-2 text-xs",
            SETTINGS_PAGE_DEFAULT_WIDTH_CLASS,
            saveStatus.tone === "blocked"
              ? "border-amber-400/30 bg-amber-400/[0.06] text-amber-300"
              : saveStatus.tone === "pending"
                ? "border-border/60 bg-zinc-900/50 text-muted-foreground"
                : "border-success/20 bg-success/[0.04] text-success/90",
          )}
        >
          {saveStatus.text}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <GlobalSettingsSections activeSection={activeSection} settings={sectionSettings} />
      </div>
    </div>
  );
}
