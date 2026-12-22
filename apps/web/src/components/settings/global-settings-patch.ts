import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import { DEFAULT_CLAUDE_BACKGROUND_COMMAND_LIMIT_HOURS } from "@orkestrator/protocol/claude-background-commands";
import type {
  CoordinatorResearchMcpServer,
  CoordinatorWebResearch,
} from "@orkestrator/protocol/coordinator-web-research";
import type { LogDetail } from "@orkestrator/protocol/log-policy";
import type { MultiReviewEngine } from "@orkestrator/protocol/multi-review";
import type { ReviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import {
  isShippedReviewLensPresetList,
  type ReviewLensPreset,
} from "@orkestrator/protocol/review-lens";
import {
  DEFAULT_SESSION_TITLE_GENERATION_POLICY,
  type SessionTitleGenerationPolicy,
} from "@orkestrator/protocol/session-title-generation";
import {
  DEFAULT_TERMINAL_LINK_TARGET,
  type TerminalLinkDefaultTarget,
} from "@orkestrator/protocol/terminal-link-target";
import { deepEqualJson } from "@/lib/chat/message-identity";
import { DEFAULT_REVIEW_INSTRUCTION } from "@/prompts";
import type { GlobalConfig, PreferredEditor, TerminalAppearance } from "@/types";

/**
 * Every non-secret setting the shared form owns, normalized to the shape that is
 * actually persisted. Comparing a normalized local snapshot against the stored
 * config is what stops a save that changes nothing from re-arming the debounce.
 */
export interface CoreFieldsSnapshot {
  envFilePatterns: string[];
  allowedDomains: string[];
  useHostGitHubCredentials: boolean;
  containerGitHubCredential: NonNullable<GlobalConfig["containerGitHubCredential"]>;
  sshAgentSocketPath: string;
  autoMergeRequireChecks: boolean;
  orkestratorHomeAccess: boolean;
  autoSteer: boolean;
  usageLimitAutoResume: boolean;
  defaultProjectsDirectory: string;
  useHostClaudeCredentials: boolean;
  preferredEditor: PreferredEditor;
  enabledAgentPlatforms: AgentPlatform[];
  coordinatorProviderTiers: "enforced" | "provider-configured" | "advisory";
  coordinatorWebResearch: CoordinatorWebResearch;
  coordinatorResearchMcpServers: CoordinatorResearchMcpServer[];
  agentSettings: AgentSettingsTier;
  openCodeModelProviders: string[];
  codexMaxConcurrentThreads: number;
  claudeBackgroundCommandLimitHours: number;
  sessionTitleGeneration: SessionTitleGenerationPolicy;
  terminalAppearance: TerminalAppearance;
  terminalScrollback: number;
  terminalLinkDefaultTarget: TerminalLinkDefaultTarget;
  terminalHistoryEnabled: boolean;
  terminalHistoryRetentionMb: number;
  terminalHistoryGlobalRetentionMb: number;
  terminalHistoryRetentionDays: number;
  experimentalScheduling: boolean;
  experimentalGraphs: boolean;
  experimentalSelfImprovement: boolean;
  experimentalTmux: boolean;
  debugLogging: boolean;
  debugLogRetentionDays: number;
  logDetail: LogDetail;
  /** Sent as `false` rather than unset: a save without it keeps the stored choice. */
  logDetailKeepRaised: boolean;
  webClientEnabled: boolean;
  reviewInstruction: string;
  /** Resolved: the shipped five when none are stored. */
  reviewLensPresets: ReviewLensPreset[];
  /** Which runtime runs new Multi Reviews (item 301); absent is bespoke. */
  multiReviewEngine: MultiReviewEngine;
  /** How strongly reviews ask for tests; absent is strict. */
  reviewTestCoverage: ReviewTestCoverageMode;
  /**
   * Address Findings also repairs pre-existing base-branch failures. Stored
   * as `true` or `false` once changed: the backend reports its effective value
   * (absent is on since 2026-12-03, off on older backends), so storing the
   * form's value is the only way both kinds of backend get what the user chose.
   */
  addressFindingsRepairsPreExisting: boolean;
}

/**
 * Fields edited by typing or dragging (text, numbers, lists, sliders and the
 * nested blocks that hold such inputs). Their edits keep the auto-save
 * debounce so a fast typist produces one write. Every other field is a switch
 * or a select and is saved at once (ui-performance 2006, FB-10a).
 */
export const DEBOUNCED_CORE_FIELDS = [
  "envFilePatterns",
  "allowedDomains",
  "sshAgentSocketPath",
  "defaultProjectsDirectory",
  "coordinatorResearchMcpServers",
  "openCodeModelProviders",
  "codexMaxConcurrentThreads",
  "claudeBackgroundCommandLimitHours",
  "terminalScrollback",
  "terminalHistoryRetentionMb",
  "terminalHistoryGlobalRetentionMb",
  "terminalHistoryRetentionDays",
  "debugLogRetentionDays",
  "reviewInstruction",
  "reviewLensPresets",
] as const satisfies readonly (keyof CoreFieldsSnapshot)[];

/** Changes only when a debounced (typed) field changes. */
export function debouncedCoreFieldsSignature(fields: CoreFieldsSnapshot): string {
  const { fontSize, backgroundColor } = fields.terminalAppearance;
  return JSON.stringify([
    fontSize,
    backgroundColor,
    ...DEBOUNCED_CORE_FIELDS.map((key) => fields[key]),
  ]);
}

/** Keep unsaved typed input out of an immediate switch or select write. */
export function immediateCoreFields(
  local: CoreFieldsSnapshot,
  baseline: CoreFieldsSnapshot,
): CoreFieldsSnapshot {
  const desired = { ...local };
  for (const key of DEBOUNCED_CORE_FIELDS) {
    Object.assign(desired, { [key]: baseline[key] });
  }
  desired.terminalAppearance = {
    ...baseline.terminalAppearance,
    fontFamily: local.terminalAppearance.fontFamily,
  };
  return desired;
}

/** Fields stored exactly as the form snapshot holds them. */
const STORED_AS_IS = [
  "envFilePatterns",
  "allowedDomains",
  "useHostGitHubCredentials",
  "containerGitHubCredential",
  "autoMergeRequireChecks",
  "orkestratorHomeAccess",
  "useHostClaudeCredentials",
  "preferredEditor",
  "enabledAgentPlatforms",
  "coordinatorProviderTiers",
  "coordinatorWebResearch",
  "coordinatorResearchMcpServers",
  "agentSettings",
  "openCodeModelProviders",
  "codexMaxConcurrentThreads",
  "terminalAppearance",
  "terminalScrollback",
  "terminalHistoryEnabled",
  "terminalHistoryRetentionMb",
  "terminalHistoryGlobalRetentionMb",
  "terminalHistoryRetentionDays",
  "experimentalScheduling",
  "experimentalGraphs",
  "experimentalSelfImprovement",
  "experimentalTmux",
  "debugLogging",
  "debugLogRetentionDays",
  "logDetail",
  "logDetailKeepRaised",
  "webClientEnabled",
  "multiReviewEngine",
  "reviewTestCoverage",
  "addressFindingsRepairsPreExisting",
] as const satisfies readonly (keyof CoreFieldsSnapshot & keyof GlobalConfig)[];

/**
 * Fields that are absent from storage when the form holds their default, so a
 * later change to the shipped default reaches users who never changed them.
 */
const ABSENT_WHEN: {
  [K in keyof CoreFieldsSnapshot & keyof GlobalConfig]?: (value: CoreFieldsSnapshot[K]) => boolean;
} = {
  sshAgentSocketPath: (value) => value === "",
  autoSteer: (value) => value === false,
  usageLimitAutoResume: (value) => value === false,
  defaultProjectsDirectory: (value) => value === "",
  claudeBackgroundCommandLimitHours: (value) =>
    value === DEFAULT_CLAUDE_BACKGROUND_COMMAND_LIMIT_HOURS,
  sessionTitleGeneration: (value) => value === DEFAULT_SESSION_TITLE_GENERATION_POLICY,
  terminalLinkDefaultTarget: (value) => value === DEFAULT_TERMINAL_LINK_TARGET,
  reviewInstruction: (value) => value === DEFAULT_REVIEW_INSTRUCTION,
  reviewLensPresets: (value) => isShippedReviewLensPresetList(value),
};

export interface GlobalConfigPatch {
  patch: Partial<GlobalConfig>;
  unset: (keyof GlobalConfig)[];
}

/**
 * The settings the user changed relative to the values the form loaded.
 *
 * Only these travel to the backend, which merges them onto its current copy,
 * so a field this window never touched cannot overwrite another window's or
 * machine's newer value. Comparing normalized snapshots means a field that
 * merely round-trips through normalisation is not reported as changed.
 */
export function globalConfigPatchFromCoreFields(
  local: CoreFieldsSnapshot,
  baseline: CoreFieldsSnapshot,
): GlobalConfigPatch {
  const patch: Record<string, unknown> = {};
  const unset: (keyof GlobalConfig)[] = [];
  for (const key of STORED_AS_IS) {
    if (!deepEqualJson(local[key], baseline[key])) patch[key] = local[key];
  }
  for (const [key, isAbsent] of Object.entries(ABSENT_WHEN) as Array<
    [keyof CoreFieldsSnapshot & keyof GlobalConfig, (value: unknown) => boolean]
  >) {
    if (deepEqualJson(local[key], baseline[key])) continue;
    if (isAbsent(local[key])) unset.push(key);
    else patch[key] = local[key];
  }
  return { patch: patch as Partial<GlobalConfig>, unset };
}
