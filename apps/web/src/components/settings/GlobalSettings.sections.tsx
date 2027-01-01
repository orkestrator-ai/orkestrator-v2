import { GitHubDeliveryStatus } from "./GitHubDeliveryStatus";
import { useCallback, useEffect, useRef, useState } from "react";
import { ContainerResourceLimitsSettings } from "./ContainerResourceLimitsSettings";
import { isWindowMachine, useAccountMachine } from "./account-machine";
import { DatabaseStorageCard } from "./DatabaseStorageCard";
import { DiagnosticsExportCard } from "./DiagnosticsExportCard";
import { CoordinatorWebResearchSettings } from "./CoordinatorWebResearchSettings";
import { requestGlobalSettings } from "@/lib/settings-navigation";
import { AutoSteerSetting } from "./AutoSteerSetting";
import { UsageLimitResumeSetting } from "./UsageLimitResumeSetting";
import { AddressFindingsPreExistingSetting } from "./AddressFindingsPreExistingSetting";
import { SettingField, SettingExplanation } from "./search/SettingField";
import { FileTransferLimitSetting } from "./FileTransferLimitSetting";
import { DataSavingSetting } from "./DataSavingSetting";
import { DebugButtonSetting } from "./DebugButtonSetting";
import { PreviewSettings } from "./PreviewSettings";
import { TerminalLinkTargetSetting } from "./TerminalLinkTargetSetting";
import { WebAnnotationSettings } from "./WebAnnotationSettings";
import type {
  CoordinatorResearchMcpServer,
  CoordinatorWebResearch,
} from "@orkestrator/protocol/coordinator-web-research";
import { isSessionTitleGenerationPolicy } from "@orkestrator/protocol/session-title-generation";
import { resolveLogDetail } from "@orkestrator/protocol/log-policy";
import type { Dispatch, SetStateAction } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { LogDetailSettings } from "./LogDetailSettings";
import { RendererDebugSettings } from "./RendererDebugSettings";
import { appVersionSkew, BUNDLED_APP_VERSION, normalizeBackendVersion } from "@/lib/app-version";
import { describeVersionReminder, versionClientKind } from "@/lib/version-reminder";
import * as backend from "@/lib/backend";
import { openPageOrShowAddress } from "@/lib/open-page";
import { getGatewayBaseUrl, isRemoteGatewayConnection } from "@/lib/gateway-url";
import { usePickHostPath } from "@/lib/host-path-picker";
import {
  Loader2,
  Eye,
  EyeOff,
  Key,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Code2,
  Check,
  Terminal,
  Boxes,
  FolderOpen,
  GitMerge,
  ExternalLink,
  AlertTriangle,
  WifiOff,
  Copy,
  RefreshCw,
  RotateCcw,
  X,
  Trash2,
} from "lucide-react";
import { GithubIcon } from "@/components/icons/GithubIcon";
import { GitHubCliSetup } from "@/components/github/GitHubCliSetup";
import { AgentPlatformIcon } from "@/components/icons/AgentIcons";
import { CursorSdkSignIn } from "./agent/CursorSdkSignIn";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { getGatewayTokenValidationError } from "@/lib/gateway-token";
import {
  getReviewInstructionValidationError,
  REVIEW_INSTRUCTION_MAX_LENGTH,
  REVIEW_INSTRUCTION_RECOMMENDED_LENGTH,
} from "@orkestrator/protocol/review-instruction";
import { DEFAULT_REVIEW_INSTRUCTION, REVIEW_INSTRUCTION_TARGET_BRANCH_TOKEN } from "@/prompts";
import type { DomainTestResult, WebClientStatus } from "@/types";
import {
  DEFAULT_TERMINAL_APPEARANCE,
  FONT_OPTIONS,
  isValidHexColor,
  getPreviewColors,
} from "@/constants/terminal";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import {
  AGENT_PLATFORMS,
  AGENT_PLATFORM_LABELS,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import {
  DEFAULT_OPENCODE_MODEL_PROVIDERS,
  MAX_OPENCODE_MODEL_PROVIDERS,
} from "@orkestrator/protocol/native-agent";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import { resolveDefaultAgent } from "@orkestrator/protocol/agent-settings";
import { PLAN_USAGE_PLATFORMS } from "@orkestrator/protocol/plan-usage";
import {
  ALLOWLIST_ENTRY_HINT,
  ALLOWLIST_RESIDUAL_RISK,
} from "@orkestrator/protocol/network-allowlist";
import { DEFAULT_CLAUDE_BACKGROUND_COMMAND_LIMIT_HOURS } from "@orkestrator/protocol/claude-background-commands";
import { AgentDefaultsPane } from "./agent/AgentDefaultsPane";
import { MultiReviewDefaultsEditor } from "./agent/MultiReviewDefaultsEditor";
import { ReviewLensPresetsEditor } from "./agent/ReviewLensPresetsEditor";
import { MultiReviewEngineSetting } from "./agent/MultiReviewEngineSetting";
import { ReviewTestCoverageSetting } from "./ReviewTestCoverageSetting";
import { AgentPlatformPane } from "./agent/AgentPlatformPane";
import { ManagedToolSection } from "./agent/ManagedToolSection";
import { PlanUsageSection } from "./PlanUsageSection";
import { AgentAccountsSection } from "./AgentAccountsSection";
import { AgentSignInCard } from "./AgentSignInCard";
import { OpenCodeProvidersSection } from "./OpenCodeProvidersSection";
import type { OpenCodeProviderAuthSnapshot } from "@orkestrator/protocol/opencode-provider-auth";
import {
  openCodeProviderNeedingSignIn,
  showOpenCodeProviderSignIn,
} from "@/lib/opencode-provider-rows";
import { isAgentAccountPlatform } from "@orkestrator/protocol/agent-accounts";
import { useSettingsModelCatalog } from "./agent/useSettingsModelCatalog";
import {
  MAX_DEBUG_LOG_RETENTION_DAYS,
  MIN_DEBUG_LOG_RETENTION_DAYS,
  isValidDebugLogRetentionDays,
} from "@orkestrator/protocol/debug-logging";
import {
  MAX_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
  MAX_TERMINAL_HISTORY_RETENTION_DAYS,
  MAX_TERMINAL_HISTORY_RETENTION_MB,
  MIN_TERMINAL_HISTORY_GLOBAL_RETENTION_MB,
  MIN_TERMINAL_HISTORY_RETENTION_DAYS,
  MIN_TERMINAL_HISTORY_RETENTION_MB,
} from "@orkestrator/protocol/terminal-history";
import {
  SETTINGS_CARD_CLASS,
  SettingsPageLayout,
  SettingsRow,
  SettingsSectionHeader,
} from "./SettingsPageLayout";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("web.settings");

// OpenCode provider ids are slug-like (`opencode`, `opencode-go`, `openrouter`).
// A model id pasted whole would silently match nothing, so `/` is rejected.
const OPENCODE_PROVIDER_ID_REGEX = /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/;

function isDefaultOpenCodeProviderList(providers: readonly string[]): boolean {
  return (
    providers.length === DEFAULT_OPENCODE_MODEL_PROVIDERS.length &&
    providers.every((provider, index) => provider === DEFAULT_OPENCODE_MODEL_PROVIDERS[index])
  );
}

function formatLogBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${Number.parseFloat((bytes / 1024 ** unit).toFixed(2))} ${units[unit]}`;
}
// Codex V2 adds the root conversation to this child-only limit.
const MAX_CODEX_CONCURRENT_THREADS = Number.MAX_SAFE_INTEGER - 1;

const CLAUDE_BACKGROUND_COMMAND_LIMIT_PRESETS = [2, 4, 6, 8, 12, 24, 48, 72, 168] as const;

/** The presets, plus a stored value set outside this form so it stays selectable. */
export function claudeBackgroundCommandLimitOptions(current: number): number[] {
  const presets: number[] = [...CLAUDE_BACKGROUND_COMMAND_LIMIT_PRESETS];
  return presets.includes(current) ? presets : [...presets, current].sort((a, b) => a - b);
}

export function formatClaudeBackgroundCommandLimit(hours: number): string {
  const label =
    hours % 24 === 0 && hours >= 24
      ? `${hours / 24} ${hours === 24 ? "day" : "days"}`
      : `${hours} ${hours === 1 ? "hour" : "hours"}`;
  return hours === DEFAULT_CLAUDE_BACKGROUND_COMMAND_LIMIT_HOURS ? `${label} (default)` : label;
}

/**
 * Ordered strongest first, and worded in terms of what the user gets rather
 * than the internal tier name: the difference that matters to them is whether
 * anything outside the agent is actually stopping a write.
 */
const COORDINATOR_TIER_CHOICES = [
  {
    id: "enforced" as const,
    label: "Enforced only",
    description:
      "Offer a platform only where the provider or the operating system blocks file writes, mutating commands and network access regardless of what the agent attempts.",
  },
  {
    id: "provider-configured" as const,
    label: "Also allow provider-configured (recommended)",
    description:
      "Additionally offer platforms that are told to deny those actions but expose no way for Orkestrator to verify it.",
  },
  {
    id: "advisory" as const,
    label: "Also allow advisory",
    description:
      "Additionally offer platforms where the agent is only asked to request permission first. A tool that does not ask is not stopped.",
  },
];

export type GlobalSettingsSectionSettings = Record<string, any> & {
  enabledAgentPlatforms: AgentPlatform[];
  coordinatorProviderTiers: "enforced" | "provider-configured" | "advisory";
  setCoordinatorProviderTiers: Dispatch<
    SetStateAction<"enforced" | "provider-configured" | "advisory">
  >;
  coordinatorWebResearch: CoordinatorWebResearch;
  setCoordinatorWebResearch: Dispatch<SetStateAction<CoordinatorWebResearch>>;
  coordinatorResearchMcpServers: CoordinatorResearchMcpServer[];
  setCoordinatorResearchMcpServers: Dispatch<SetStateAction<CoordinatorResearchMcpServer[]>>;
  setEnabledAgentPlatforms: Dispatch<SetStateAction<AgentPlatform[]>>;
  agentSettings: AgentSettingsTier;
  setAgentSettings: Dispatch<SetStateAction<AgentSettingsTier>>;
  openCodeModelProviders: string[];
  setOpenCodeModelProviders: Dispatch<SetStateAction<string[]>>;
  /** Bumped after a credential save so the plan-usage card refetches at once. */
  planUsageRefreshToken: number;
  setPlanUsageRefreshToken: Dispatch<SetStateAction<number>>;
  domainErrors: string[];
  testResults: DomainTestResult[] | null;
  setWebClientStatus: Dispatch<SetStateAction<WebClientStatus | null>>;
  showGatewayToken: boolean;
  setShowGatewayToken: Dispatch<SetStateAction<boolean>>;
};

interface GlobalSettingsSectionsProps {
  activeSection: string;
  settings: GlobalSettingsSectionSettings;
}

/**
 * Clearing a stored credential is the one settings action that cannot be undone
 * by re-entering the value, so it goes through a confirmation instead of firing
 * on the first click.
 */
function CredentialClearButton({
  label,
  title,
  description,
  onConfirm,
}: {
  label: string;
  title: string;
  description: string;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          {label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className={Z_FULLSCREEN_DIALOG} overlayClassName={Z_FULLSCREEN_DIALOG}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>Clear</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function GlobalSettingsSections({ activeSection, settings }: GlobalSettingsSectionsProps) {
  // Browses the host of the node this component renders in.
  const pickHostPath = usePickHostPath();
  // Another machine's files are not on this one, so there is nothing to reveal.
  const { machine } = useAccountMachine();
  const canRevealFiles = isWindowMachine(machine);
  const {
    global,
    envPatterns,
    setEnvPatterns,
    anthropicApiKey,
    setAnthropicApiKey,
    cursorApiKey,
    setCursorApiKey,
    openCodeZenApiKey,
    setOpenCodeZenApiKey,
    showOpenCodeZenApiKey,
    setShowOpenCodeZenApiKey,
    useHostGitHubCredentials,
    setUseHostGitHubCredentials,
    containerGitHubCredential,
    setContainerGitHubCredential,
    sshAgentSocketPath,
    setSshAgentSocketPath,
    sshAgentSocketPathValidationError,
    autoMergeRequireChecks,
    setAutoMergeRequireChecks,
    orkestratorHomeAccess,
    setOrkestratorHomeAccess,
    autoSteer,
    setAutoSteer,
    usageLimitAutoResume,
    setUsageLimitAutoResume,
    defaultProjectsDirectory,
    setDefaultProjectsDirectory,
    defaultProjectsDirectoryValidationError,
    useHostClaudeCredentials,
    setUseHostClaudeCredentials,
    githubToken,
    setGithubToken,
    allowedDomains,
    preferredEditor,
    setPreferredEditor,
    agentSettings,
    setAgentSettings,
    enabledAgentPlatforms,
    setEnabledAgentPlatforms,
    coordinatorProviderTiers,
    setCoordinatorProviderTiers,
    coordinatorWebResearch,
    setCoordinatorWebResearch,
    coordinatorResearchMcpServers,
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
    reviewTestCoverage,
    setReviewTestCoverage,
    addressFindingsRepairsPreExisting,
    setAddressFindingsRepairsPreExisting,
    webClientStatus,
    setWebClientStatus,
    setWebClientApplyError,
    gatewayTokenSettings,
    gatewayToken,
    setGatewayToken,
    savedGatewayToken,
    gatewayTokenLoadError,
    isLoadingWebClientStatus,
    isLoadingGatewayToken,
    logDirectory,
    logStorageStats,
    isLoadingLogStorage,
    isCleaningLogs,
    refreshLogStorage,
    handleCleanupLogs,
    showApiKey,
    setShowApiKey,
    showCursorApiKey,
    setShowCursorApiKey,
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
    domainErrors,
    colorError,
    isTesting,
    testResults,
    isSaving,
    handleDomainsChange,
    handleBackgroundColorChange,
    handleTestDomains,
    persistCredential,
    clearCredential,
    persistGatewayToken,
  } = settings;

  const [backendVersion, setBackendVersion] = useState<
    | { state: "loading" }
    | { state: "reported"; version: string }
    | { state: "unreported" }
    | { state: "failed" }
  >({ state: "loading" });
  // Entering the debug section, or switching machine while on it, probes again.
  const [probedSection, setProbedSection] = useState(activeSection);
  const [probedMachine, setProbedMachine] = useState(machine);
  if (probedSection !== activeSection || (activeSection === "debug" && probedMachine !== machine)) {
    setProbedSection(activeSection);
    setProbedMachine(machine);
    if (activeSection === "debug") setBackendVersion({ state: "loading" });
  }
  useEffect(() => {
    if (activeSection !== "debug") return;
    let cancelled = false;
    backend
      .getAppVersion(machine)
      .then((reported) => {
        if (cancelled) return;
        const version = normalizeBackendVersion(reported);
        setBackendVersion(version ? { state: "reported", version } : { state: "unreported" });
      })
      .catch((error) => {
        // The debug tab exists to diagnose the running install, so a probe that
        // never answered has to leave a trace rather than quietly look healthy.
        log.error("backend-version.read-failed", { error: formatLogError(error) });
        if (!cancelled) setBackendVersion({ state: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, [activeSection, machine]);

  const versionReminder =
    backendVersion.state === "reported"
      ? describeVersionReminder({
          skew: appVersionSkew(BUNDLED_APP_VERSION, backendVersion.version),
          clientVersion: BUNDLED_APP_VERSION,
          backendVersion: backendVersion.version,
          clientKind: versionClientKind(),
        })
      : null;

  // --- Section renderers ---

  const isUsingDefaultReviewInstruction = reviewInstruction === DEFAULT_REVIEW_INSTRUCTION;
  const reviewInstructionValidationError = getReviewInstructionValidationError(reviewInstruction);
  const reviewInstructionApproxTokens = Math.ceil(reviewInstruction.length / 4);
  const reviewInstructionIsLong = reviewInstruction.length > REVIEW_INSTRUCTION_RECOMMENDED_LENGTH;
  const reviewInstructionWarningVisible =
    reviewInstructionIsLong && !reviewInstructionValidationError;
  const reviewInstructionDescribedBy = [
    "review-instruction-description",
    "review-instruction-status",
    reviewInstructionWarningVisible ? "review-instruction-warning" : null,
  ]
    .filter(Boolean)
    .join(" ");

  const renderReview = () => (
    <SettingsPageLayout title="Review">
      <SettingField setting="review.multi-review-defaults">
        <MultiReviewDefaultsEditor
          tier={agentSettings}
          onChange={setAgentSettings}
          tiers={{ global: agentSettings }}
          canInherit={false}
          enabledPlatforms={enabledAgentPlatforms}
          catalog={catalog}
          lensPresets={reviewLensPresets}
          disabled={isSaving}
        />
      </SettingField>

      <SettingField setting="review.lens-presets">
        <ReviewLensPresetsEditor
          presets={reviewLensPresets}
          onChange={setReviewLensPresets}
          disabled={isSaving}
        />
      </SettingField>

      <SettingField setting="review.test-coverage">
        <ReviewTestCoverageSetting
          value={reviewTestCoverage}
          onChange={setReviewTestCoverage}
          disabled={isSaving}
        />
      </SettingField>

      <SettingField setting="review.engine">
        <MultiReviewEngineSetting
          value={multiReviewEngine}
          onChange={setMultiReviewEngine}
          disabled={isSaving}
        />
      </SettingField>

      <SettingField setting="review.address-findings-pre-existing">
        <AddressFindingsPreExistingSetting
          checked={addressFindingsRepairsPreExisting}
          supported={global.addressFindingsPreExistingRepairSupported === true}
          onCheckedChange={setAddressFindingsRepairsPreExisting}
          disabled={isSaving}
        />
      </SettingField>

      <SettingField setting="review.instruction" className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <SettingsSectionHeader icon={<Eye className="h-4 w-4" />} title="Code review instruction">
            Applied to normal, Multi Review, and build-pipeline native reviews. Orkestrator adds the
            fixed safety, workflow, and output-schema contract around it.
          </SettingsSectionHeader>
          <span
            className={cn(
              "w-fit rounded-full border px-2 py-1 font-mono text-[10px] font-medium uppercase tracking-wider",
              isUsingDefaultReviewInstruction
                ? "border-zinc-700 bg-zinc-900 text-muted-foreground"
                : "border-blue-500/40 bg-blue-500/10 text-blue-300",
            )}
          >
            {isUsingDefaultReviewInstruction ? "Default" : "Custom"}
          </span>
        </div>

        <div className={cn(SETTINGS_CARD_CLASS, "overflow-hidden")}>
          <div className="flex flex-col gap-3 border-b border-zinc-800 bg-zinc-900/60 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <Label htmlFor="review-instruction" className="text-sm font-medium">
                Review instruction
              </Label>
              <p id="review-instruction-description" className="text-xs text-muted-foreground">
                Describe what reviewers should emphasize. Use{" "}
                <code className="rounded bg-zinc-800 px-1 py-0.5 font-mono text-[11px] text-zinc-300">
                  {REVIEW_INSTRUCTION_TARGET_BRANCH_TOKEN}
                </code>{" "}
                for the repository&apos;s PR base branch.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 w-fit gap-1.5 text-xs"
              onClick={() => setReviewInstruction(DEFAULT_REVIEW_INSTRUCTION)}
              disabled={isUsingDefaultReviewInstruction || isSaving}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset to default
            </Button>
          </div>

          <Textarea
            id="review-instruction"
            aria-describedby={reviewInstructionDescribedBy}
            aria-invalid={reviewInstructionValidationError ? true : undefined}
            value={reviewInstruction}
            onChange={(event) => setReviewInstruction(event.target.value)}
            maxLength={REVIEW_INSTRUCTION_MAX_LENGTH}
            spellCheck={false}
            className="h-[50vh] min-h-80 resize-y rounded-none border-0 bg-zinc-950 px-4 py-4 font-mono text-xs leading-5 shadow-none [field-sizing:fixed] sm:h-[min(60vh,40rem)] sm:min-h-[28rem]"
          />

          <div
            id="review-instruction-status"
            aria-live="polite"
            className="flex items-center justify-between gap-4 border-t border-zinc-800 bg-zinc-900/40 px-4 py-2 font-mono text-[10px] text-muted-foreground"
          >
            <span>
              {reviewInstruction.includes(REVIEW_INSTRUCTION_TARGET_BRANCH_TOKEN)
                ? "Target branch token active"
                : "No dynamic target branch token"}
            </span>
            <span>
              {reviewInstruction.length.toLocaleString()} /{" "}
              {REVIEW_INSTRUCTION_MAX_LENGTH.toLocaleString()} characters
              {` · ~${reviewInstructionApproxTokens.toLocaleString()} tokens`}
            </span>
          </div>
        </div>

        {reviewInstructionWarningVisible && (
          <p
            id="review-instruction-warning"
            className="flex items-start gap-1.5 text-xs text-amber-300"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            Long review instructions are repeated across review passes and can slow reviews. Keeping
            them to {REVIEW_INSTRUCTION_RECOMMENDED_LENGTH.toLocaleString()} characters or fewer is
            recommended; legacy values remain supported.
          </p>
        )}

        {reviewInstructionValidationError && (
          <p className="flex items-start gap-1.5 text-xs text-failure">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {reviewInstructionValidationError}
          </p>
        )}

        <p className="text-xs leading-relaxed text-muted-foreground/70">
          The instruction cannot remove or override the fixed safety rules, review workflow, or JSON
          schema. Changes apply to newly started review sessions.
        </p>
      </SettingField>
    </SettingsPageLayout>
  );

  const { catalog, catalogProjectId, catalogProjectLabel, selectedProjectId, refresh } =
    useSettingsModelCatalog();
  const openCodeCatalogScopeDescription = !catalogProjectId
    ? "Add a repository to load and refresh OpenCode models."
    : catalogProjectId === selectedProjectId
      ? `Models are loaded from ${catalogProjectLabel}.`
      : selectedProjectId
        ? `The selected repository is unavailable; models are loaded from ${catalogProjectLabel}.`
        : `No repository is selected; models are loaded from ${catalogProjectLabel}.`;
  const [refreshingModelCatalog, setRefreshingModelCatalog] = useState<AgentPlatform | null>(null);
  const refreshingModelCatalogRef = useRef<AgentPlatform | null>(null);
  const agentTiers = { global: agentSettings };

  const refreshModelCatalog = useCallback(
    async (platform: AgentPlatform) => {
      if (refreshingModelCatalogRef.current) return;
      refreshingModelCatalogRef.current = platform;
      setRefreshingModelCatalog(platform);
      try {
        const result = await refresh(platform);
        const scope =
          platform === "opencode" && catalogProjectLabel ? ` for ${catalogProjectLabel}` : "";
        toast.success(
          `${AGENT_PLATFORM_LABELS[platform]} models refreshed${scope} (${result.modelCount})`,
        );
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : `Failed to refresh ${AGENT_PLATFORM_LABELS[platform]} models`,
        );
      } finally {
        refreshingModelCatalogRef.current = null;
        setRefreshingModelCatalog(null);
      }
    },
    [catalogProjectLabel, refresh],
  );

  const renderDefaults = () => (
    <SettingsPageLayout title="Defaults" width="wide">
      <SettingField setting="defaults.agent-defaults">
        <AgentDefaultsPane
          tier={agentSettings}
          onChange={setAgentSettings}
          tiers={agentTiers}
          // The application tier has nothing above it, so it shows concrete
          // choices and the shipped defaults rather than an Inherit option.
          canInherit={false}
          enabledPlatforms={enabledAgentPlatforms}
          catalog={catalog}
          disabled={isSaving}
          scopeLabel="the app"
        />
      </SettingField>
    </SettingsPageLayout>
  );

  const [accountStatusToken, setAccountStatusToken] = useState(0);
  const accountsChanged = useCallback(() => setAccountStatusToken((token) => token + 1), []);
  const [toolInstalls, setToolInstalls] = useState(0);

  // What the sign-in section shows right now (null while it shows no rows), for
  // the default-model warning below it, which links to one of them.
  const [openCodeProviders, setOpenCodeProviders] = useState<OpenCodeProviderAuthSnapshot | null>(
    null,
  );
  const openCodeDefaultModel = agentSettings.platforms?.opencode?.model;
  const openCodeNeededProvider = openCodeProviderNeedingSignIn(
    openCodeProviders,
    openCodeDefaultModel,
    catalog.opencode ?? [],
  );

  const renderPlatform = (
    platform: AgentPlatform,
    extras?: React.ReactNode,
    signInControls?: React.ReactNode,
  ) => (
    <SettingsPageLayout title={AGENT_PLATFORM_LABELS[platform]}>
      <SettingField setting={`${platform}.sign-in`} className="space-y-8">
        <ManagedToolSection
          platform={platform}
          enabled={(global.enabledAgentPlatforms ?? ["claude", "codex", "opencode"]).includes(
            platform,
          )}
          onInstalled={() => {
            accountsChanged();
            setToolInstalls((count) => count + 1);
            // The saved list stays when this cannot read a new one (not signed in yet).
            void refresh(platform).catch(() => undefined);
          }}
        >
          {(missing) => (
            <>
              {/* Read without a session, so it is there before any environment runs it.
                  Only Pi can sign in without its tool. */}
              {missing && platform !== "pi" ? null : enabledAgentPlatforms.includes(platform) ? (
                <AgentSignInCard
                  key={`sign-in-${platform}`}
                  platform={platform}
                  reloadToken={planUsageRefreshToken + accountStatusToken}
                >
                  {signInControls}
                </AgentSignInCard>
              ) : (
                signInControls
              )}
              {/* Platforms with accounts show usage on each account instead. */}
              {isAgentAccountPlatform(platform) ? (
                <AgentAccountsSection
                  key={`accounts-${platform}`}
                  platform={platform}
                  onAccountsChanged={accountsChanged}
                  reloadToken={planUsageRefreshToken + toolInstalls}
                />
              ) : (PLAN_USAGE_PLATFORMS as readonly AgentPlatform[]).includes(platform) ? (
                <PlanUsageSection
                  key={platform}
                  platform={platform}
                  reloadToken={planUsageRefreshToken + toolInstalls}
                />
              ) : null}
              {platform === "opencode" && !missing ? (
                <OpenCodeProvidersSection
                  onChanged={accountsChanged}
                  onSnapshot={setOpenCodeProviders}
                  needed={
                    openCodeNeededProvider && openCodeDefaultModel
                      ? { providerId: openCodeNeededProvider.id, modelId: openCodeDefaultModel }
                      : undefined
                  }
                />
              ) : null}
            </>
          )}
        </ManagedToolSection>
      </SettingField>
      <AgentPlatformPane
        platform={platform}
        tier={agentSettings}
        onChange={setAgentSettings}
        tiers={agentTiers}
        canInherit={false}
        catalog={catalog}
        disabled={isSaving}
        tmuxModeEnabled={experimentalTmux}
        onRefreshModels={() => void refreshModelCatalog(platform)}
        refreshingModels={refreshingModelCatalog === platform}
        refreshModelsDisabled={platform === "opencode" && !catalogProjectId}
        modelCatalogScopeDescription={
          platform === "opencode" ? openCodeCatalogScopeDescription : undefined
        }
        missingModelSignIn={
          platform === "opencode" && openCodeNeededProvider
            ? {
                providerLabel: openCodeNeededProvider.label,
                onShow: () => showOpenCodeProviderSignIn(openCodeNeededProvider.id),
              }
            : undefined
        }
        showMcpServersLink
        renderSettingExplanation={(setting) => <SettingExplanation setting={setting} />}
      >
        {extras}
      </AgentPlatformPane>
    </SettingsPageLayout>
  );

  const githubTokenField = (
    <div className="space-y-3 border-t border-zinc-800 p-4">
      <div className="space-y-1">
        <Label htmlFor="github-token" className="text-sm font-medium">
          Personal access token
        </Label>
        <p className="text-xs text-muted-foreground">
          Stored securely by Orkestrator. Use a fine-grained token limited to the repositories you
          need.
        </p>
      </div>
      <div className="relative">
        <Input
          id="github-token"
          aria-label="GitHub token"
          type={showGithubToken ? "text" : "password"}
          value={githubToken}
          onChange={(e) => setGithubToken(e.target.value)}
          onBlur={() => void persistCredential("github")}
          placeholder={
            global.githubTokenConfigured ? "Token configured — enter a replacement" : "ghp_..."
          }
          className="pr-10 font-mono"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2"
          onClick={() => setShowGithubToken(!showGithubToken)}
          aria-label={showGithubToken ? "Hide GitHub token" : "Show GitHub token"}
        >
          {showGithubToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
        </Button>
      </div>
      {global.githubTokenConfigured && (
        <CredentialClearButton
          label="Clear stored token"
          title="Clear the stored GitHub token?"
          description="This deletes the personal access token from Orkestrator. The token cannot be recovered from the app and must be recreated on GitHub if you need it again."
          onConfirm={() => void clearCredential("github")}
        />
      )}
      <p className="text-xs text-muted-foreground">
        Create one at{" "}
        <a
          href="https://github.com/settings/tokens?type=beta"
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary hover:underline"
        >
          github.com/settings/tokens
        </a>
      </p>
    </div>
  );

  const renderVersionControl = () => (
    <SettingsPageLayout title="Version control">
      <div className="space-y-3">
        <SettingsSectionHeader
          icon={<GithubIcon className="h-4 w-4" />}
          title="GitHub authentication"
        >
          Used by Orkestrator itself for GitHub issues and pull requests. Containers have their own
          setting below.
        </SettingsSectionHeader>
        <SettingField setting="version-control.host-github-credentials">
          <div className={cn(SETTINGS_CARD_CLASS, "overflow-hidden")}>
            <div className="flex items-center justify-between gap-6 p-4">
              <div className="min-w-0 space-y-1">
                <Label
                  htmlFor="use-host-github-credentials"
                  className="flex items-center gap-2 text-sm font-medium"
                >
                  <Terminal className="h-3.5 w-3.5 text-success" />
                  Use host GitHub CLI credentials
                </Label>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Reuses the account signed in with{" "}
                  <code className="font-mono text-zinc-300">gh auth login</code> on this computer.
                </p>
              </div>
              <Switch
                id="use-host-github-credentials"
                aria-label="Use host GitHub CLI credentials"
                checked={useHostGitHubCredentials}
                disabled={isSaving}
                onCheckedChange={setUseHostGitHubCredentials}
              />
            </div>

            {useHostGitHubCredentials ? (
              <div className="space-y-3 border-t border-zinc-800 bg-success/[0.04] px-4 py-3">
                <p className="text-xs text-muted-foreground">
                  Host CLI authentication is selected.
                  {global.githubTokenConfigured
                    ? " Your stored PAT remains available if you turn this off."
                    : ""}
                </p>
                <GitHubCliSetup />
              </div>
            ) : (
              githubTokenField
            )}
          </div>
        </SettingField>

        <SettingField setting="version-control.container-github-credential">
          <div className={cn(SETTINGS_CARD_CLASS, "overflow-hidden")}>
            <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <div className="min-w-0 space-y-1">
                <Label htmlFor="container-github-credential" className="text-sm font-medium">
                  GitHub access for containers
                </Label>
                <p
                  id="container-github-credential-description"
                  className="text-xs leading-relaxed text-muted-foreground"
                >
                  What agents in containers use to clone private repositories, push and open pull
                  requests. Without a credential they can only reach public repositories.
                </p>
              </div>
              <Select
                value={containerGitHubCredential}
                disabled={isSaving}
                onValueChange={(value) => {
                  if (value === "none" || value === "host-cli" || value === "pat") {
                    setContainerGitHubCredential(value);
                  }
                }}
              >
                <SelectTrigger
                  id="container-github-credential"
                  aria-describedby="container-github-credential-description"
                  className="w-full shrink-0 sm:w-64"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No GitHub access</SelectItem>
                  <SelectItem value="pat">Personal access token</SelectItem>
                  <SelectItem value="host-cli">Share host GitHub CLI token</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <GitHubDeliveryStatus key={JSON.stringify(machine)} saving={isSaving} />
            {containerGitHubCredential === "host-cli" ? (
              <div
                role="note"
                className="flex items-start gap-2 border-t border-amber-500/20 bg-amber-500/5 px-4 py-3 text-xs leading-relaxed text-muted-foreground"
              >
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500"
                  aria-hidden="true"
                />
                <p>
                  Every agent, and any repository code it runs, can read this token in every
                  container. A <code className="font-mono text-zinc-300">gh auth login</code> token
                  usually has the <code className="font-mono text-zinc-300">repo</code>,{" "}
                  <code className="font-mono text-zinc-300">workflow</code> and{" "}
                  <code className="font-mono text-zinc-300">gist</code> scopes across all your
                  repositories, so a compromised agent could read private code or push workflows
                  that expose CI secrets. GitHub stays reachable from restricted containers. A
                  fine-grained personal access token limited to the repositories you need is safer.
                </p>
              </div>
            ) : null}

            {containerGitHubCredential === "pat" && useHostGitHubCredentials
              ? githubTokenField
              : null}
            {containerGitHubCredential === "pat" && !useHostGitHubCredentials ? (
              <p className="border-t border-zinc-800 px-4 py-3 text-xs text-muted-foreground">
                Containers use the personal access token above.
              </p>
            ) : null}
          </div>
        </SettingField>
      </div>

      <SettingField setting="version-control.ssh-agent-socket" className="space-y-3">
        <div className="space-y-1">
          <Label htmlFor="ssh-agent-socket" className="text-sm font-medium">
            SSH agent socket
          </Label>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Used by local worktrees when an SSH remote needs a key from your desktop session.
          </p>
        </div>
        <div className="flex gap-2">
          <Input
            id="ssh-agent-socket"
            aria-label="SSH agent socket"
            aria-invalid={sshAgentSocketPathValidationError ? true : undefined}
            aria-describedby="ssh-agent-socket-help"
            value={sshAgentSocketPath}
            onChange={(event) => setSshAgentSocketPath(event.target.value)}
            placeholder="Auto-detect from desktop session"
            spellCheck={false}
            className="flex-1 font-mono"
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Browse for SSH agent socket"
            disabled={!canRevealFiles}
            onClick={() => {
              void pickHostPath({
                mode: "file",
                title: "Select SSH agent socket",
                defaultPath: sshAgentSocketPath.trim() || undefined,
              }).then((selected) => selected && setSshAgentSocketPath(selected));
            }}
          >
            <FolderOpen className="h-4 w-4" />
          </Button>
        </div>
        {sshAgentSocketPathValidationError && (
          <p role="alert" className="flex items-start gap-1.5 text-xs text-failure">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {sshAgentSocketPathValidationError}
          </p>
        )}
        <p id="ssh-agent-socket-help" className="text-xs leading-relaxed text-muted-foreground">
          Leave blank to discover the agent from the current desktop session. Set an absolute socket
          path only when auto-detection is unavailable. Changes apply after restarting Orkestrator.
        </p>
      </SettingField>

      <div className="space-y-3">
        <SettingsSectionHeader icon={<GitMerge className="h-4 w-4" />} title="Auto-merge">
          What decides that a pull request is ready to merge: for the Auto-merge switch, for
          coordinators and for the green name. Applies to environments on this machine.
        </SettingsSectionHeader>
        <div className={SETTINGS_CARD_CLASS}>
          <SettingField
            setting="version-control.auto-merge-require-checks"
            explanationClassName="px-4 pb-3 -mt-1"
          >
            <SettingsRow
              label="Require checks to pass"
              htmlFor="auto-merge-require-checks"
              description={
                <>
                  On: every GitHub check has to pass before Auto-merge or a coordinator merges.
                  <br />
                  Off: the build pipeline&apos;s or Multi Review&apos;s own results decide, and
                  GitHub&apos;s checks do not hold the merge. Affected tests run again by themselves
                  when the pull request or its target branch changed. A pull request that no
                  pipeline tested merges as soon as GitHub allows it.
                  <br />
                  Checks that branch protection requires always have to pass.
                </>
              }
            >
              <Switch
                id="auto-merge-require-checks"
                aria-label="Require checks to pass before auto-merge"
                checked={autoMergeRequireChecks}
                disabled={isSaving}
                onCheckedChange={setAutoMergeRequireChecks}
              />
            </SettingsRow>
          </SettingField>
        </div>
      </div>
    </SettingsPageLayout>
  );

  const renderGeneral = () => (
    <SettingsPageLayout title="General">
      <SettingField setting="general.data-saving">
        <DataSavingSetting />
      </SettingField>
      <SettingField setting="general.file-transfer-limit">
        <FileTransferLimitSetting limit={global.fileTransferLimitMbps} />
      </SettingField>
      <SettingField setting="general.auto-steer">
        <AutoSteerSetting checked={autoSteer} onCheckedChange={setAutoSteer} />
      </SettingField>
      <SettingField setting="general.usage-limit-resume">
        <UsageLimitResumeSetting
          checked={usageLimitAutoResume}
          onCheckedChange={setUsageLimitAutoResume}
        />
      </SettingField>

      {/* Preferred editor */}
      <SettingField setting="general.preferred-editor" className="space-y-3">
        <SettingsSectionHeader icon={<Code2 className="h-4 w-4" />} title="Preferred editor">
          Editor for "Open in Editor" (Cmd+O)
        </SettingsSectionHeader>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <button
            type="button"
            onClick={() => setPreferredEditor("vscode")}
            className={cn(
              "p-3 rounded-lg border text-left transition-colors",
              preferredEditor === "vscode"
                ? "border-ring bg-primary/5"
                : "border-transparent bg-zinc-900 hover:border-zinc-600",
            )}
          >
            <div className="flex items-center gap-2 font-medium text-sm">
              <Code2 className="h-4 w-4" />
              VS Code
            </div>
          </button>
          <button
            type="button"
            onClick={() => setPreferredEditor("cursor")}
            className={cn(
              "p-3 rounded-lg border text-left transition-colors",
              preferredEditor === "cursor"
                ? "border-ring bg-primary/5"
                : "border-transparent bg-zinc-900 hover:border-zinc-600",
            )}
          >
            <div className="flex items-center gap-2 font-medium text-sm">
              <Code2 className="h-4 w-4" />
              Cursor
            </div>
          </button>
        </div>
        <span className="block text-xs text-muted-foreground">
          *Requires the Dev Containers extension
        </span>
      </SettingField>

      <SettingField setting="general.default-projects-folder" className="space-y-3">
        <div className="space-y-1">
          <Label htmlFor="default-projects-directory" className="text-sm font-medium">
            Default projects folder
          </Label>
          <p
            id="default-projects-directory-help"
            className="text-xs leading-relaxed text-muted-foreground"
          >
            Where a project copied to this machine from another one is cloned. Leave blank to use
            the folder most of this machine's projects are in, or ~/Projects.
          </p>
        </div>
        <div className="flex gap-2">
          <Input
            id="default-projects-directory"
            aria-label="Default projects folder"
            aria-invalid={defaultProjectsDirectoryValidationError ? true : undefined}
            aria-describedby="default-projects-directory-help"
            value={defaultProjectsDirectory}
            onChange={(event) => setDefaultProjectsDirectory(event.target.value)}
            placeholder="Same folder as existing projects"
            spellCheck={false}
            className="flex-1 font-mono"
          />
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Browse for the default projects folder"
            disabled={!canRevealFiles}
            onClick={() => {
              void pickHostPath({
                mode: "directory",
                title: "Select the default projects folder",
                defaultPath: defaultProjectsDirectory.trim() || undefined,
              }).then((selected) => selected && setDefaultProjectsDirectory(selected));
            }}
          >
            <FolderOpen className="h-4 w-4" />
          </Button>
        </div>
        {defaultProjectsDirectoryValidationError && (
          <p role="alert" className="flex items-start gap-1.5 text-xs text-failure">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {defaultProjectsDirectoryValidationError}
          </p>
        )}
      </SettingField>

      {/* Claude Code credentials */}
      <SettingField setting="general.host-claude-credentials" className="space-y-3">
        <SettingsSectionHeader title="Claude Code credentials">
          Controls whether containerized environments start signed in to Claude Code.
        </SettingsSectionHeader>
        <div className={cn(SETTINGS_CARD_CLASS, "overflow-hidden")}>
          <div className="flex items-center justify-between gap-6 p-4">
            <div className="min-w-0 space-y-1">
              <Label
                htmlFor="use-host-claude-credentials"
                className="flex items-center gap-2 text-sm font-medium"
              >
                <Terminal className="h-3.5 w-3.5 text-success" />
                Use host Claude Code credentials
              </Label>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Copies this computer&apos;s Claude Code login into each container on start. On macOS
                it is read from the login Keychain.
              </p>
            </div>
            <Switch
              id="use-host-claude-credentials"
              aria-label="Use host Claude Code credentials"
              checked={useHostClaudeCredentials}
              disabled={isSaving}
              onCheckedChange={setUseHostClaudeCredentials}
            />
          </div>

          {useHostClaudeCredentials ? (
            <div className="border-t border-zinc-800 bg-success/[0.04] px-4 py-3">
              <p className="text-xs text-muted-foreground">
                Containers reuse your host login. The credential is written owner-only and refreshed
                on every start.
              </p>
            </div>
          ) : (
            <div className="border-t border-zinc-800 bg-amber-500/[0.04] px-4 py-3">
              <p className="text-xs text-muted-foreground">
                Your host token stays on this computer. Run{" "}
                <code className="font-mono text-zinc-300">claude /login</code> inside a container to
                sign it in.
              </p>
            </div>
          )}
        </div>
      </SettingField>

      {/* Environment files */}
      <SettingField setting="general.env-files" className="space-y-3">
        <SettingsSectionHeader title="Environment files">
          Project files to copy into each new container and local worktree (comma-separated)
        </SettingsSectionHeader>
        <Input
          value={envPatterns}
          onChange={(e) => setEnvPatterns(e.target.value)}
          placeholder=".env, .env.local"
          aria-label="Environment file patterns"
        />
        <p className="text-xs text-muted-foreground">
          Patterns are paths inside the project folder, such as <code>.env.*</code> or{" "}
          <code>config/*.env</code>. <code>*</code> and <code>?</code> match within one folder;{" "}
          <code>**</code>, <code>..</code> and <code>.git</code> are not allowed, and a wildcard
          skips names starting with a dot unless the pattern starts with one.
        </p>
        <p className="text-xs text-muted-foreground">
          Only regular files inside the project are copied, never links: up to 32 files of at most 1
          MiB each and 4 MiB in total, or none. Skipped files are listed in the setup terminal.
        </p>
      </SettingField>
    </SettingsPageLayout>
  );

  const renderPlatforms = () => (
    <SettingsPageLayout
      title="Agent platforms"
      description="Enabled systems appear in the toolbar, review picker, and build workflow. The machine downloads the tool of a newly enabled system by itself."
    >
      <SettingField setting="platforms.enabled" className="space-y-3">
        <div className={cn(SETTINGS_CARD_CLASS, "overflow-hidden")}>
          {AGENT_PLATFORMS.map((platform, index) => {
            const checked = enabledAgentPlatforms.includes(platform);
            return (
              <div
                key={platform}
                className={cn(
                  "flex items-center justify-between gap-6 px-4 py-3.5",
                  index > 0 && "border-t border-zinc-800/80",
                )}
              >
                <Label
                  htmlFor={`platform-${platform}`}
                  className="flex min-w-0 items-center gap-3 text-sm font-medium"
                >
                  {/*
                  The tile carries the enabled state; the mark inside it always
                  paints its own platform accent, so a text colour here would
                  never reach anything.
                */}
                  <span
                    className={cn(
                      "grid size-8 shrink-0 place-items-center rounded-lg border",
                      checked ? "border-cyan-400/30 bg-cyan-500/10" : "border-zinc-800 bg-zinc-900",
                    )}
                  >
                    <AgentPlatformIcon platform={platform} accent className="size-4" />
                  </span>
                  <span>{AGENT_PLATFORM_LABELS[platform]}</span>
                </Label>
                <Switch
                  id={`platform-${platform}`}
                  checked={checked}
                  onCheckedChange={(next) => {
                    const selected = next
                      ? AGENT_PLATFORMS.filter(
                          (candidate) =>
                            candidate === platform || enabledAgentPlatforms.includes(candidate),
                        )
                      : enabledAgentPlatforms.filter((candidate) => candidate !== platform);
                    if (selected.length === 0) {
                      toast.error("Keep at least one agent platform enabled");
                      return;
                    }
                    setEnabledAgentPlatforms(selected);
                    // A default agent for a platform the user just disabled would
                    // name a launch surface that no longer exists. Resolved rather
                    // than read, so an app tier that had been inheriting the
                    // shipped default is retargeted too.
                    if (!selected.includes(resolveDefaultAgent({ global: agentSettings }))) {
                      setAgentSettings({ ...agentSettings, defaultAgent: selected[0]! });
                    }
                  }}
                />
              </div>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground/70">
          Disabling a platform hides new launch choices; existing sessions and files are kept.
        </p>
      </SettingField>
      <SettingField setting="platforms.session-titles" className="space-y-3">
        <div>
          <Label htmlFor="session-title-generation">Session titles</Label>
          <p
            id="session-title-generation-description"
            className="mt-1 text-xs text-muted-foreground"
          >
            A session is named by a short model run on its first message, using this machine&apos;s
            Codex or Claude login. With any signed-in login, the first message of a Cursor, Grok, Pi
            or OpenCode session goes to OpenAI or Anthropic, and a Codex or Claude session&apos;s
            goes to the other one if its own login cannot write the title. Otherwise the title is
            cut from the first message.
          </p>
        </div>
        <Select
          value={sessionTitleGeneration}
          onValueChange={(value) => {
            if (isSessionTitleGenerationPolicy(value)) setSessionTitleGeneration(value);
          }}
        >
          <SelectTrigger
            id="session-title-generation"
            aria-describedby="session-title-generation-description"
            className="w-full max-w-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="any-signed-in">Any signed-in login</SelectItem>
            <SelectItem value="own-platform">The session&apos;s own login only</SelectItem>
            <SelectItem value="off">Off: use the first message</SelectItem>
          </SelectContent>
        </Select>
      </SettingField>
      <p className="text-xs leading-relaxed text-muted-foreground">
        Coordinator safety level and web research are in{" "}
        <button
          type="button"
          className="underline underline-offset-2 hover:text-foreground focus-hairline"
          onClick={() => requestGlobalSettings("coordinator")}
        >
          Coordinator settings
        </button>
        .
      </p>
    </SettingsPageLayout>
  );

  const renderCoordinator = () => (
    <SettingsPageLayout
      title="Coordinator"
      description="Choose what Orkestrator and project coordinators can read on this machine."
    >
      <div className={SETTINGS_CARD_CLASS}>
        <SettingField setting="coordinator.home-access" explanationClassName="px-4 pb-3 -mt-1">
          <SettingsRow
            label="Orkestrator home folder access"
            htmlFor="orkestrator-home-access"
            description="Allow Orkestrator to list folders and read files in your home folder (~) on this machine. Access is read-only. Credential stores such as ~/.ssh and ~/.aws are never readable. Turning this off also stops new reads in open conversations."
          >
            <Switch
              id="orkestrator-home-access"
              aria-label="Orkestrator home folder access"
              checked={orkestratorHomeAccess}
              disabled={isSaving}
              onCheckedChange={setOrkestratorHomeAccess}
            />
          </SettingsRow>
        </SettingField>
      </div>
      <SettingField setting="coordinator.safety-level">
        <h3 className="text-sm font-medium text-foreground">Coordinator safety level</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          Coordinator runs read-only against your real checkout. This chooses how strongly that
          boundary has to be held for a platform to be offered there. It does not affect worker
          environments.
        </p>
        <div
          role="radiogroup"
          aria-label="Coordinator safety level"
          className={cn(SETTINGS_CARD_CLASS, "mt-3 gap-0 overflow-hidden")}
        >
          {COORDINATOR_TIER_CHOICES.map((choice, index) => (
            <label
              key={choice.id}
              className={cn(
                "flex cursor-pointer items-start gap-3 px-4 py-3.5",
                index > 0 && "border-t border-zinc-800/80",
              )}
            >
              <input
                type="radio"
                name="coordinator-provider-tiers"
                value={choice.id}
                checked={coordinatorProviderTiers === choice.id}
                onChange={() => setCoordinatorProviderTiers(choice.id)}
                className="mt-1 size-3.5 shrink-0 accent-cyan-500"
              />
              <span className="flex min-w-0 flex-col gap-1">
                <span className="text-sm font-medium text-foreground">{choice.label}</span>
                <span className="text-xs leading-relaxed text-muted-foreground">
                  {choice.description}
                </span>
              </span>
            </label>
          ))}
        </div>
      </SettingField>
      <SettingField setting="coordinator.web-research">
        <CoordinatorWebResearchSettings
          mode={coordinatorWebResearch}
          setMode={setCoordinatorWebResearch}
          servers={coordinatorResearchMcpServers}
          setServers={setCoordinatorResearchMcpServers}
        />
      </SettingField>
      <div>
        <h3 className="text-sm font-medium text-foreground">Messaging</h3>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          Workers report back to a Coordinator through agent messaging, so delegation needs it on.
          Coordinator status updates are set there too, with the rest of messaging.
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="mt-3"
          onClick={() => requestGlobalSettings("messaging")}
        >
          Open Messaging settings
        </Button>
      </div>
    </SettingsPageLayout>
  );

  const renderClaude = () =>
    renderPlatform(
      "claude",
      <>
        {/* Anthropic API key */}
        <SettingField setting="claude.api-key" className="space-y-3">
          <SettingsSectionHeader icon={<Key className="h-4 w-4" />} title="Anthropic API key">
            Optional API-key override for Claude Code in containers
          </SettingsSectionHeader>
          <div className="relative">
            <Input
              type={showApiKey ? "text" : "password"}
              value={anthropicApiKey}
              onChange={(event) => setAnthropicApiKey(event.target.value)}
              onBlur={() => void persistCredential("anthropic")}
              placeholder={
                global.anthropicApiKeyConfigured
                  ? "API key configured — enter a replacement"
                  : "sk-ant-..."
              }
              className="pr-10 font-mono"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute right-1 top-1/2 -translate-y-1/2 h-7 w-7"
              onClick={() => setShowApiKey(!showApiKey)}
              aria-label={showApiKey ? "Hide Anthropic API key" : "Show Anthropic API key"}
            >
              {showApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </Button>
          </div>
          {global.anthropicApiKeyConfigured && (
            <CredentialClearButton
              label="Clear stored Anthropic API key"
              title="Clear the stored Anthropic API key?"
              description="This deletes the API key from Orkestrator. The key cannot be recovered from the app and must be recreated in the Anthropic console if you need it again."
              onConfirm={() => void clearCredential("anthropic")}
            />
          )}
          {global.anthropicApiKeySource === "host-env" && (
            <p className="text-xs text-amber-500">
              No key is stored, but Orkestrator inherited ANTHROPIC_API_KEY from its own environment
              and forwards it to new containers. Unset the variable and restart Orkestrator to stop
              using it; a stored key overrides it.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Get key from{" "}
            <a
              href="https://console.anthropic.com/settings/keys"
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary hover:underline"
            >
              console.anthropic.com
            </a>
          </p>
        </SettingField>

        <SettingField
          setting="claude.background-limit"
          className="space-y-3 border-t border-border/60 pt-5"
        >
          <div>
            <Label htmlFor="claude-background-command-limit">Background task time limit</Label>
            <p
              id="claude-background-command-limit-description"
              className="mt-1 text-xs text-muted-foreground"
            >
              Longest Claude can keep a background shell command running in a native session, such
              as a long build or test run, before it is stopped. Claude still stops a background
              command after 30 minutes unless it asks for longer. Raising the limit also lets a
              foreground command wait up to this long.
            </p>
          </div>
          <Select
            value={String(claudeBackgroundCommandLimitHours)}
            onValueChange={(value) => setClaudeBackgroundCommandLimitHours(Number(value))}
          >
            <SelectTrigger
              id="claude-background-command-limit"
              aria-describedby="claude-background-command-limit-description claude-background-command-limit-restart"
              className="w-full max-w-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {claudeBackgroundCommandLimitOptions(claudeBackgroundCommandLimitHours).map(
                (hours) => (
                  <SelectItem key={hours} value={String(hours)}>
                    {formatClaudeBackgroundCommandLimit(hours)}
                  </SelectItem>
                ),
              )}
            </SelectContent>
          </Select>
          <p id="claude-background-command-limit-restart" className="text-xs text-muted-foreground">
            Applies when an environment&apos;s Claude bridge next starts, for example after the
            environment restarts. Interactive Claude terminals have no limit.
          </p>
        </SettingField>
      </>,
    );

  const openCodeProviderDraftId = openCodeProviderDraft.trim().toLowerCase();
  const openCodeProviderDraftError = !openCodeProviderDraftId
    ? null
    : openCodeModelProviders.includes(openCodeProviderDraftId)
      ? "That provider is already in the list."
      : !OPENCODE_PROVIDER_ID_REGEX.test(openCodeProviderDraftId)
        ? 'Use the provider id, for example "openrouter".'
        : openCodeModelProviders.length >= MAX_OPENCODE_MODEL_PROVIDERS
          ? `At most ${MAX_OPENCODE_MODEL_PROVIDERS} providers.`
          : null;
  const canAddOpenCodeProvider = Boolean(openCodeProviderDraftId) && !openCodeProviderDraftError;

  const addOpenCodeProvider = () => {
    if (!canAddOpenCodeProvider) return;
    setOpenCodeModelProviders((current) => [...current, openCodeProviderDraftId]);
    setOpenCodeProviderDraft("");
  };

  const renderOpenCode = () =>
    renderPlatform(
      "opencode",
      <>
        <SettingField setting="opencode.zen-api-key" className="space-y-3">
          <SettingsSectionHeader icon={<Key className="h-4 w-4" />} title="OpenCode Zen API key">
            Used to read your OpenCode Zen (Go) plan usage. Stored by Orkestrator and never sent to
            an agent environment.
          </SettingsSectionHeader>
          <div className="relative">
            <Input
              aria-label="OpenCode Zen API key"
              type={showOpenCodeZenApiKey ? "text" : "password"}
              value={openCodeZenApiKey}
              onChange={(event) => setOpenCodeZenApiKey(event.target.value)}
              onBlur={() => void persistCredential("opencode-zen")}
              placeholder={
                global.openCodeZenApiKeyConfigured
                  ? "API key configured — enter a replacement"
                  : "OpenCode Zen API key"
              }
              className="pr-10 font-mono"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2"
              onClick={() => setShowOpenCodeZenApiKey(!showOpenCodeZenApiKey)}
              aria-label={
                showOpenCodeZenApiKey ? "Hide OpenCode Zen API key" : "Show OpenCode Zen API key"
              }
            >
              {showOpenCodeZenApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </Button>
          </div>
          {global.openCodeZenApiKeyConfigured && (
            <CredentialClearButton
              label="Clear stored OpenCode Zen API key"
              title="Clear the stored OpenCode Zen API key?"
              description="This deletes the API key from Orkestrator. Plan usage stops updating until you enter a replacement."
              onConfirm={() => void clearCredential("opencode-zen")}
            />
          )}
          {global.openCodeZenApiKeySource === "host-env" && (
            <p className="text-xs text-amber-500">
              No key is stored, but Orkestrator inherited OPENCODE_GO_API_KEY from its own
              environment. Unset the variable and restart Orkestrator to stop using it; a stored key
              overrides it.
            </p>
          )}
        </SettingField>

        <SettingField
          setting="opencode.model-providers"
          className="space-y-3 border-t border-border/60 pt-5"
        >
          <SettingsSectionHeader icon={<Boxes className="h-4 w-4" />} title="Model providers">
            Only models from these OpenCode providers appear in model pickers. Filtering happens
            before the catalog reaches the app, so excluded providers are never loaded.
          </SettingsSectionHeader>

          {openCodeModelProviders.length > 0 ? (
            <ul className="space-y-2">
              {openCodeModelProviders.map((provider) => (
                <li
                  key={provider}
                  className="flex items-center justify-between gap-3 rounded-lg bg-zinc-900 px-3 py-2"
                >
                  <span className="font-mono text-sm text-foreground">{provider}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove ${provider} provider`}
                    onClick={() =>
                      setOpenCodeModelProviders((current) =>
                        current.filter((candidate) => candidate !== provider),
                      )
                    }
                    className="h-7 px-2 text-muted-foreground hover:text-failure"
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-500">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                No providers selected, so every provider OpenCode advertises is offered. That can be
                several thousand models.
              </span>
            </p>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="opencode-provider" className="text-xs text-muted-foreground">
              Add a provider
            </Label>
            <div className="flex gap-2">
              <Input
                id="opencode-provider"
                value={openCodeProviderDraft}
                onChange={(event) => setOpenCodeProviderDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  // The settings pane is inside a form-like layout; Enter here
                  // means "add this provider", not "save everything".
                  event.preventDefault();
                  addOpenCodeProvider();
                }}
                placeholder="provider id, e.g. openrouter"
                spellCheck={false}
                autoComplete="off"
                aria-invalid={openCodeProviderDraftError ? true : undefined}
                aria-describedby={
                  openCodeProviderDraftError ? "opencode-provider-error" : undefined
                }
                className="font-mono"
              />
              <Button
                type="button"
                variant="outline"
                onClick={addOpenCodeProvider}
                disabled={!canAddOpenCodeProvider}
              >
                Add
              </Button>
            </div>
            {openCodeProviderDraftError && (
              <p id="opencode-provider-error" className="text-xs text-failure">
                {openCodeProviderDraftError}
              </p>
            )}
          </div>

          {!isDefaultOpenCodeProviderList(openCodeModelProviders) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setOpenCodeModelProviders([...DEFAULT_OPENCODE_MODEL_PROVIDERS]);
                setOpenCodeProviderDraft("");
              }}
              className="h-7 px-2 text-xs text-muted-foreground"
            >
              <RotateCcw className="mr-1.5 h-3 w-3" />
              Reset to defaults
            </Button>
          )}
        </SettingField>
      </>,
    );

  const renderCursor = () =>
    renderPlatform(
      "cursor",
      <>
        <SettingField setting="cursor.api-key" className="space-y-3">
          <SettingsSectionHeader icon={<Key className="h-4 w-4" />} title="Cursor API key">
            Required for Cursor Agent inside Linux containers. A macOS Cursor login is stored in
            Keychain and cannot be mounted into a container.
          </SettingsSectionHeader>
          <div className="relative">
            <Input
              aria-label="Cursor API key"
              type={showCursorApiKey ? "text" : "password"}
              value={cursorApiKey}
              onChange={(event) => setCursorApiKey(event.target.value)}
              onBlur={() => void persistCredential("cursor")}
              placeholder={
                global.cursorApiKeyConfigured
                  ? "API key configured — enter a replacement"
                  : "Cursor API key"
              }
              className="pr-10 font-mono"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="absolute right-1 top-1/2 h-7 w-7 -translate-y-1/2"
              onClick={() => setShowCursorApiKey(!showCursorApiKey)}
              aria-label={showCursorApiKey ? "Hide Cursor API key" : "Show Cursor API key"}
            >
              {showCursorApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </Button>
          </div>
          {global.cursorApiKeyConfigured && (
            <CredentialClearButton
              label="Clear stored Cursor API key"
              title="Clear the stored Cursor API key?"
              description="This deletes the API key from Orkestrator. Cursor Agent in Linux containers stops working until you enter a replacement."
              onConfirm={() => void clearCredential("cursor")}
            />
          )}
          {global.cursorApiKeySource === "host-env" && (
            // A key inherited from the backend process environment is forwarded to
            // every new container, but it is not stored here, so neither the field
            // above nor the clear button can revoke it. Say so rather than showing
            // an empty field that implies no key is in play.
            <p className="text-xs text-amber-500">
              No key is stored, but Orkestrator inherited CURSOR_API_KEY from its own environment
              and forwards that key to new containers. Clearing the stored key does not stop it —
              unset the variable and restart Orkestrator. Saving a key here overrides it.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Applied to newly created or recreated containers. Docker receives the key by environment
            name, and its value is redacted from creation errors.
          </p>
        </SettingField>
      </>,
      // Cursor's own sign-in is that platform's card body.
      <CursorSdkSignIn
        credentialRevision={`${global.cursorApiKeyConfigured === true}:${global.cursorApiKeySource ?? "none"}`}
        onCredentialChange={() => setPlanUsageRefreshToken((token) => token + 1)}
      />,
    );

  const renderCodex = () =>
    renderPlatform(
      "codex",
      <>
        <SettingField setting="codex.concurrent-threads" className="space-y-3">
          <div>
            <Label htmlFor="codex-max-concurrent-threads">Concurrent subagent limit</Label>
            <p
              id="codex-max-concurrent-threads-description"
              className="mt-1 text-xs text-muted-foreground"
            >
              Maximum subagents Codex can keep open at once in a native session. The main
              conversation does not count toward the limit.
            </p>
          </div>
          <Input
            id="codex-max-concurrent-threads"
            type="number"
            min={1}
            max={MAX_CODEX_CONCURRENT_THREADS}
            step={1}
            value={codexMaxConcurrentThreads}
            onChange={(event) => {
              const value = Number(event.target.value);
              if (
                Number.isSafeInteger(value) &&
                value >= 1 &&
                value <= MAX_CODEX_CONCURRENT_THREADS
              ) {
                setCodexMaxConcurrentThreads(value);
              }
            }}
            aria-describedby="codex-max-concurrent-threads-description codex-max-concurrent-threads-restart"
            className="max-w-32"
          />
          <p id="codex-max-concurrent-threads-restart" className="text-xs text-muted-foreground">
            Applies when a native Codex bridge next starts.
          </p>
        </SettingField>
      </>,
    );

  const renderTerminal = () => {
    const previewColors = getPreviewColors(terminalBackgroundColor);
    return (
      <SettingsPageLayout title="Terminal">
        {/* Font family */}
        <SettingField setting="terminal.font-family" className="space-y-3">
          <Label>Font family</Label>
          <Select value={terminalFontFamily} onValueChange={setTerminalFontFamily}>
            <SelectTrigger className="w-full max-w-xs">
              <SelectValue placeholder="Select font" />
            </SelectTrigger>
            <SelectContent>
              {FONT_OPTIONS.map((font) => (
                <SelectItem key={font.value} value={font.value}>
                  <span style={{ fontFamily: font.value }}>{font.label}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">
            FiraCode Nerd Font is bundled with the app. Other fonts must be installed on your
            system.
          </p>
        </SettingField>

        {/* Font size */}
        <SettingField setting="terminal.font-size" className="space-y-3">
          <div className="flex justify-between max-w-xs">
            <Label>Font size</Label>
            <span className="text-sm font-medium">{terminalFontSize}px</span>
          </div>
          <Slider
            value={[terminalFontSize]}
            onValueChange={([v]) => v !== undefined && setTerminalFontSize(v)}
            min={10}
            max={24}
            step={1}
            className="max-w-xs"
          />
        </SettingField>

        {/* Scrollback buffer */}
        <SettingField setting="terminal.scrollback" className="space-y-3">
          <div className="flex justify-between max-w-xs">
            <Label>Scrollback buffer</Label>
            <span className="text-sm font-medium">{terminalScrollback.toLocaleString()} lines</span>
          </div>
          <Slider
            value={[terminalScrollback]}
            onValueChange={([v]) => v !== undefined && setTerminalScrollback(v)}
            min={100}
            max={20000}
            step={100}
            className="max-w-xs"
          />
          <p className="text-xs text-muted-foreground">
            More lines keep more history but use more memory.
          </p>
        </SettingField>

        <SettingField setting="terminal.history-retention" className="space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div>
              <Label htmlFor="terminal-history-enabled">Backend history retention</Label>
              <p className="text-xs text-muted-foreground">
                Output is collected while this app is disconnected. Disabling collection removes
                existing terminal archives when these settings are saved.
              </p>
            </div>
            <Switch
              id="terminal-history-enabled"
              checked={terminalHistoryEnabled}
              onCheckedChange={setTerminalHistoryEnabled}
              aria-label="Retain backend terminal history"
            />
          </div>
          {terminalHistoryEnabled && (
            <div>
              <p className="text-xs text-muted-foreground">
                Lower limits remove the oldest archived output; they do not change the live terminal
                scrollback above.
              </p>
              <div className="mt-3 grid gap-3 sm:grid-cols-3">
                <SettingField
                  setting="terminal.history-session-mb"
                  explain={false}
                  className="space-y-1.5"
                >
                  <Label htmlFor="terminal-history-session-mb">Per terminal (MiB)</Label>
                  <Input
                    id="terminal-history-session-mb"
                    type="number"
                    min={MIN_TERMINAL_HISTORY_RETENTION_MB}
                    max={MAX_TERMINAL_HISTORY_RETENTION_MB}
                    step={1}
                    value={terminalHistoryRetentionMb}
                    onChange={(event) => setTerminalHistoryRetentionMb(Number(event.target.value))}
                  />
                </SettingField>
                <SettingField
                  setting="terminal.history-global-mb"
                  explain={false}
                  className="space-y-1.5"
                >
                  <Label htmlFor="terminal-history-global-mb">All terminals (MiB)</Label>
                  <Input
                    id="terminal-history-global-mb"
                    type="number"
                    min={MIN_TERMINAL_HISTORY_GLOBAL_RETENTION_MB}
                    max={MAX_TERMINAL_HISTORY_GLOBAL_RETENTION_MB}
                    step={1}
                    value={terminalHistoryGlobalRetentionMb}
                    onChange={(event) =>
                      setTerminalHistoryGlobalRetentionMb(Number(event.target.value))
                    }
                  />
                </SettingField>
                <SettingField
                  setting="terminal.history-days"
                  explain={false}
                  className="space-y-1.5"
                >
                  <Label htmlFor="terminal-history-days">Completed history (days)</Label>
                  <Input
                    id="terminal-history-days"
                    type="number"
                    min={MIN_TERMINAL_HISTORY_RETENTION_DAYS}
                    max={MAX_TERMINAL_HISTORY_RETENTION_DAYS}
                    step={1}
                    value={terminalHistoryRetentionDays}
                    onChange={(event) =>
                      setTerminalHistoryRetentionDays(Number(event.target.value))
                    }
                  />
                </SettingField>
              </div>
            </div>
          )}
        </SettingField>

        {/* Background color */}
        <SettingField setting="terminal.background-color" className="space-y-3">
          <Label>Background color</Label>
          <div className="flex gap-3 items-center">
            <Input
              type="color"
              value={
                isValidHexColor(terminalBackgroundColor)
                  ? terminalBackgroundColor
                  : DEFAULT_TERMINAL_APPEARANCE.backgroundColor
              }
              onChange={(e) => handleBackgroundColorChange(e.target.value)}
              className="w-16 h-10 p-1 cursor-pointer"
            />
            <Input
              type="text"
              value={terminalBackgroundColor}
              onChange={(e) => handleBackgroundColorChange(e.target.value)}
              placeholder={DEFAULT_TERMINAL_APPEARANCE.backgroundColor}
              className={cn("font-mono w-32", colorError && "border-failure/60")}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                handleBackgroundColorChange(DEFAULT_TERMINAL_APPEARANCE.backgroundColor)
              }
            >
              Reset
            </Button>
          </div>
          {colorError && (
            <div className="text-sm text-failure flex items-center gap-1">
              <XCircle className="h-3 w-3" />
              {colorError}
            </div>
          )}
        </SettingField>

        {/* Preview */}
        <div className="space-y-3">
          <Label>Preview</Label>
          <div
            className="rounded-md p-4 border border-zinc-800 max-w-md"
            style={{
              backgroundColor: isValidHexColor(terminalBackgroundColor)
                ? terminalBackgroundColor
                : DEFAULT_TERMINAL_APPEARANCE.backgroundColor,
              fontFamily: `"${terminalFontFamily}", "Fira Code", monospace`,
              fontSize: `${terminalFontSize}px`,
              color: previewColors.foreground,
              lineHeight: 1.4,
            }}
          >
            <div>
              <span style={{ color: previewColors.prompt }}>$</span> echo "Hello"
            </div>
            <div>Hello</div>
          </div>
        </div>
      </SettingsPageLayout>
    );
  };

  const renderNetwork = () => (
    <SettingsPageLayout
      title="Network whitelist"
      description={<>Domains allowed in "Restricted" mode. {ALLOWLIST_ENTRY_HINT}</>}
    >
      <SettingField setting="network.allowed-domains" className="space-y-4">
        <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground">
          {ALLOWLIST_RESIDUAL_RISK}
        </p>
        <Textarea
          aria-label="Allowed domains"
          value={allowedDomains}
          onChange={handleDomainsChange}
          placeholder={"github.com\nregistry.npmjs.org\napi.anthropic.com"}
          rows={8}
          className={cn("font-mono text-sm", domainErrors.length > 0 && "border-failure/60")}
        />

        {domainErrors.length > 0 && (
          <div className="text-sm text-failure space-y-1">
            {domainErrors.map((error, i) => (
              <div key={i} className="flex items-center gap-1">
                <XCircle className="h-3 w-3" />
                {error}
              </div>
            ))}
          </div>
        )}

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleTestDomains}
            disabled={isTesting || domainErrors.length > 0}
          >
            {isTesting ? (
              <>
                <Loader2 className="mr-2 h-3 w-3 animate-spin" />
                Testing...
              </>
            ) : (
              "Test DNS"
            )}
          </Button>
        </div>

        {testResults && (
          <div className="border border-zinc-800 rounded-md p-2 space-y-1 text-xs">
            {testResults.map((result, i) => (
              <div key={i} className="flex items-center gap-1">
                {result.resolvable ? (
                  <CheckCircle2 className="h-3 w-3 text-success" />
                ) : result.valid ? (
                  <AlertCircle className="h-3 w-3 text-yellow-500" />
                ) : (
                  <XCircle className="h-3 w-3 text-failure" />
                )}
                <span className="font-mono">{result.domain}</span>
                {result.error && <span className="text-failure ml-1">{result.error}</span>}
              </div>
            ))}
          </div>
        )}
      </SettingField>
    </SettingsPageLayout>
  );

  const renderContainer = () => (
    <SettingsPageLayout title="Container">
      <SettingField setting="container.resource-limits">
        <ContainerResourceLimitsSettings initial={global.containerResourceLimits} />
      </SettingField>
    </SettingsPageLayout>
  );

  const gatewayTokenValidationError = gatewayTokenSettings?.editable
    ? getGatewayTokenValidationError(gatewayToken)
    : null;

  const handleCopyGatewayToken = useCallback(async () => {
    try {
      await copyGatewayToken(gatewayToken);
    } catch (error) {
      log.error("gateway-token.copy-failed", { error: formatLogError(error) });
      toast.error("Failed to copy gateway token");
    }
  }, [copyGatewayToken, gatewayToken]);

  const webClientUrl = webClientStatus?.url;
  const handleCopyWebClientUrl = useCallback(async () => {
    if (!webClientUrl) return;
    try {
      await copyWebClientUrl(webClientUrl);
    } catch (error) {
      log.error("web-client-url.copy-failed", { error: formatLogError(error) });
      toast.error("Failed to copy web client URL");
    }
  }, [copyWebClientUrl, webClientUrl]);

  const handleResetTailscaleServe = useCallback(async () => {
    setIsResettingTailscaleServe(true);
    try {
      const status = await backend.resetWebClientServe();
      setWebClientStatus(status);
      setWebClientApplyError(null);
      if (status.error) throw new Error(status.error);
      toast.success("Tailscale Serve reset");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setWebClientStatus((status) => ({
        enabled: status?.enabled ?? webClientEnabled,
        running: status?.running ?? false,
        url: status?.url ?? null,
        error: message,
        resetAvailable: status?.resetAvailable ?? false,
      }));
      toast.error("Failed to reset Tailscale Serve", { description: message });
    } finally {
      setIsResettingTailscaleServe(false);
    }
  }, [webClientEnabled, setIsResettingTailscaleServe, setWebClientStatus, setWebClientApplyError]);

  const renderWebClient = () => {
    const isRemoteClient = window.orkestratorGateway?.enabled === true;
    const hasPendingAccessChange = webClientEnabled !== (global.webClientEnabled ?? true);
    const canResetTailscaleServe =
      !isRemoteClient && !hasPendingAccessChange && webClientStatus?.resetAvailable === true;
    const statusLabel = isLoadingWebClientStatus
      ? "Checking"
      : webClientStatus?.running
        ? "Running"
        : webClientStatus?.enabled
          ? "Unavailable"
          : "Off";

    return (
      <SettingsPageLayout
        title="Web client"
        description="Connect from orkestrator.dev through a private Tailscale HTTPS address."
      >
        <div className={cn(SETTINGS_CARD_CLASS, "overflow-hidden")}>
          <SettingField setting="web-client.enabled" explanationClassName="px-4 pb-3 -mt-1">
            <div className="flex items-center justify-between gap-6 p-4">
              <div className="min-w-0 space-y-1">
                <Label htmlFor="web-client-enabled" className="text-sm font-medium">
                  Allow web access
                </Label>
                <p className="text-xs text-muted-foreground">
                  {isRemoteClient
                    ? "This setting can only be changed in the Electron app."
                    : "Publishes this backend to your tailnet with Tailscale Serve."}
                </p>
              </div>
              <Switch
                id="web-client-enabled"
                aria-label="Allow web access"
                checked={webClientEnabled}
                disabled={isRemoteClient || isSaving}
                onCheckedChange={(enabled) => {
                  setWebClientEnabled(enabled);
                  setWebClientApplyError(null);
                }}
              />
            </div>
          </SettingField>

          <SettingField
            setting="web-client.gateway-token"
            className="space-y-2 border-t border-zinc-800 p-4"
          >
            <div className="space-y-1">
              <Label
                htmlFor="gateway-token"
                className="flex items-center gap-2 text-sm font-medium"
              >
                <Key className="h-3.5 w-3.5" />
                Gateway token
              </Label>
              <p id="gateway-token-description" className="text-xs text-muted-foreground">
                Enter this token when signing in to the web client from another browser.
              </p>
            </div>

            <div className="relative">
              <Input
                id="gateway-token"
                type={showGatewayToken ? "text" : "password"}
                value={gatewayToken}
                onChange={(event) => setGatewayToken(event.target.value)}
                onBlur={() => void persistGatewayToken()}
                placeholder={isLoadingGatewayToken ? "Loading gateway token…" : "Gateway token"}
                className="pr-20 font-mono text-xs"
                disabled={isLoadingGatewayToken || !gatewayTokenSettings?.editable}
                aria-describedby="gateway-token-description"
                aria-invalid={gatewayTokenValidationError ? true : undefined}
                autoComplete="off"
                spellCheck={false}
              />
              <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  onClick={() => setShowGatewayToken((visible) => !visible)}
                  disabled={isLoadingGatewayToken || !gatewayToken}
                  aria-label={showGatewayToken ? "Hide gateway token" : "Show gateway token"}
                >
                  {showGatewayToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  onClick={() => void handleCopyGatewayToken()}
                  disabled={isLoadingGatewayToken || !gatewayToken}
                  aria-label={gatewayTokenCopied ? "Gateway token copied" : "Copy gateway token"}
                  title={gatewayTokenCopied ? "Copied" : "Copy token"}
                >
                  {gatewayTokenCopied ? (
                    <Check className="h-4 w-4" />
                  ) : (
                    <Copy className="h-4 w-4" />
                  )}
                </Button>
              </div>
            </div>

            {gatewayTokenValidationError && (
              <p className="text-xs text-failure">{gatewayTokenValidationError}</p>
            )}
            {gatewayTokenLoadError && (
              <p className="flex items-start gap-1.5 text-xs text-amber-400/90">
                <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
                {gatewayTokenLoadError}
              </p>
            )}
            {gatewayTokenSettings?.source === "environment" && (
              <p className="text-xs text-muted-foreground">
                This token is managed by{" "}
                <code className="font-mono">ORKESTRATOR_GATEWAY_TOKEN</code> and cannot be changed
                here.
              </p>
            )}
            {gatewayTokenSettings?.editable &&
              gatewayToken !== savedGatewayToken &&
              !gatewayTokenValidationError && (
                <p className="text-xs text-amber-400/90">
                  This token is saved when you leave the field.
                </p>
              )}
          </SettingField>

          <div aria-live="polite" className="border-t border-zinc-800 bg-zinc-900/60 px-4 py-3">
            <div className="flex items-center justify-between gap-4">
              <div className="flex min-w-0 items-center gap-2">
                {isLoadingWebClientStatus ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                ) : webClientStatus?.running ? (
                  <span className="relative flex h-2.5 w-2.5 shrink-0">
                    <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-40 motion-safe:animate-ping" />
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-500" />
                  </span>
                ) : (
                  <WifiOff className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="text-xs font-medium text-foreground">{statusLabel}</span>
              </div>

              {webClientStatus?.running && webClientStatus.url && !hasPendingAccessChange && (
                <div className="flex min-w-0 items-center gap-1">
                  <a
                    href={webClientStatus.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(event) => {
                      if (!isRemoteClient) {
                        event.preventDefault();
                        void openPageOrShowAddress(webClientStatus.url!);
                      }
                    }}
                    className="flex min-w-0 items-center gap-1.5 font-mono text-xs text-primary hover:underline focus-hairline"
                    title={webClientStatus.url}
                  >
                    <span className="truncate">{webClientStatus.url}</span>
                    <ExternalLink className="h-3 w-3 shrink-0" />
                  </a>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
                    onClick={() => void handleCopyWebClientUrl()}
                    aria-label={
                      webClientUrlCopied ? "Web client URL copied" : "Copy web client URL"
                    }
                    title={webClientUrlCopied ? "Copied" : "Copy web client URL"}
                  >
                    {webClientUrlCopied ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </Button>
                </div>
              )}
            </div>

            {hasPendingAccessChange && (
              <p className="mt-2 text-xs text-amber-400/90">Applying web access change…</p>
            )}
            {!hasPendingAccessChange && webClientStatus?.error && (
              <div className="mt-2">
                <p className="flex items-start gap-1.5 text-xs text-amber-400/90">
                  <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
                  {webClientStatus.error}
                </p>
                {canResetTailscaleServe && (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="mt-3 h-7 gap-1.5 text-xs"
                        disabled={isResettingTailscaleServe}
                      >
                        {isResettingTailscaleServe ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3 w-3" />
                        )}
                        Reset Tailscale Serve
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent
                      className={Z_FULLSCREEN_DIALOG}
                      overlayClassName={Z_FULLSCREEN_DIALOG}
                    >
                      <AlertDialogHeader>
                        <AlertDialogTitle>Reset Tailscale Serve?</AlertDialogTitle>
                        <AlertDialogDescription>
                          This removes the existing HTTPS listener on port 443, then publishes
                          Orkestrator again. Any other service using that listener will be
                          disconnected.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Cancel</AlertDialogCancel>
                        <AlertDialogAction onClick={() => void handleResetTailscaleServe()}>
                          Reset Tailscale Serve
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                )}
              </div>
            )}
          </div>
        </div>

        <p className="text-xs leading-relaxed text-muted-foreground/70">
          When enabled, enter the HTTPS address shown above and this gateway token at
          www.orkestrator.dev/connect. Both devices must be on the same tailnet.
        </p>
      </SettingsPageLayout>
    );
  };

  const describeBackendLocation = () => {
    // Settings describe the command node, as `getGatewayBaseUrl()` does.
    if (!isRemoteGatewayConnection()) return "this machine";
    try {
      return new URL(getGatewayBaseUrl()).host || "remote backend";
    } catch {
      return "remote backend";
    }
  };

  const renderDebug = () => (
    <SettingsPageLayout title="Debug">
      <SettingField setting="debug.debug-button">
        <DebugButtonSetting />
      </SettingField>
      <div>
        <SettingsSectionHeader title="App version">
          The Orkestrator client on this machine and the backend it is connected to
        </SettingsSectionHeader>
        <dl
          className="mt-2 grid grid-cols-[auto_1fr] items-baseline gap-x-4 gap-y-1 text-sm"
          aria-live="polite"
        >
          <dt className="text-xs text-muted-foreground">Client</dt>
          <dd className="font-mono text-foreground">
            {BUNDLED_APP_VERSION}
            <span className="ml-2 font-sans text-xs text-muted-foreground">this machine</span>
          </dd>
          <dt className="text-xs text-muted-foreground">Backend</dt>
          <dd className="font-mono text-foreground">
            {backendVersion.state === "reported" ? (
              backendVersion.version
            ) : (
              <span className="font-sans text-xs text-muted-foreground">
                {backendVersion.state === "loading"
                  ? "Checking…"
                  : backendVersion.state === "failed"
                    ? "Unreachable"
                    : "Did not report a version"}
              </span>
            )}
            <span className="ml-2 font-sans text-xs text-muted-foreground">
              {describeBackendLocation()}
            </span>
          </dd>
        </dl>
        {versionReminder ? (
          <p className="mt-2 text-xs text-amber-500">{versionReminder.description}</p>
        ) : null}
      </div>
      <SettingField setting="debug.save-logs" className="space-y-3">
        <SettingsSectionHeader title="Save logs to disk">
          Write application logs to disk for troubleshooting
        </SettingsSectionHeader>
        <button
          type="button"
          role="switch"
          aria-label="Save logs to disk"
          aria-checked={debugLogging}
          onClick={() => setDebugLogging(!debugLogging)}
          className={cn(
            "max-w-xs w-full p-3 rounded-lg border text-left transition-colors",
            debugLogging
              ? "border-ring bg-primary/5"
              : "border-transparent bg-zinc-900 hover:border-zinc-600",
          )}
        >
          <div className="flex items-center justify-between">
            <span className="font-medium text-sm">{debugLogging ? "Enabled" : "Disabled"}</span>
            <div
              className={cn(
                "w-9 h-5 rounded-full transition-colors relative",
                debugLogging ? "bg-primary" : "bg-muted-foreground/30",
              )}
            >
              <div
                className={cn(
                  "absolute top-0.5 w-4 h-4 rounded-full bg-white transition-transform",
                  debugLogging ? "translate-x-4" : "translate-x-0.5",
                )}
              />
            </div>
          </div>
        </button>
        <p className="max-w-xs text-xs text-muted-foreground">
          A small event log of errors and key lifecycle events is always kept, even with this off.
          It holds no prompts, paths or file contents, and has a fixed 4 MiB size limit. Each
          machine also keeps up to 6 MiB of redacted backend logs for remote diagnostics.
        </p>
        <SettingField setting="debug.log-retention" className="max-w-xs space-y-2">
          <Label htmlFor="debug-log-retention" className="text-sm">
            Keep logs for
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id="debug-log-retention"
              aria-label="Log retention days"
              type="number"
              min={MIN_DEBUG_LOG_RETENTION_DAYS}
              max={MAX_DEBUG_LOG_RETENTION_DAYS}
              step={1}
              value={debugLogRetentionDays}
              onChange={(event) => setDebugLogRetentionDays(Number(event.target.value))}
              className="w-24"
            />
            <span className="text-sm text-muted-foreground">days</span>
          </div>
          {!isValidDebugLogRetentionDays(debugLogRetentionDays) && (
            <p className="text-xs text-failure">
              Enter a whole number from {MIN_DEBUG_LOG_RETENTION_DAYS} to{" "}
              {MAX_DEBUG_LOG_RETENTION_DAYS}.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            While saving is on, expired production logs are removed periodically. Logs also roll
            over to a new file once one grows large, and the oldest are dropped if the directory as
            a whole gets too big.
          </p>
        </SettingField>

        <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 space-y-3">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-foreground">Stored logs</p>
              <p className="text-xs text-muted-foreground mt-1" aria-live="polite">
                {isLoadingLogStorage
                  ? "Calculating storage used…"
                  : logStorageStats
                    ? `${formatLogBytes(logStorageStats.totalBytes)} across ${logStorageStats.fileCount} ${logStorageStats.fileCount === 1 ? "file" : "files"}`
                    : "Storage usage unavailable"}
              </p>
              {!isLoadingLogStorage && logStorageStats?.essentialBytes !== undefined ? (
                <p className="text-xs text-muted-foreground mt-1">
                  {`Event log, not removed by clean up: ${formatLogBytes(logStorageStats.essentialBytes)}`}
                </p>
              ) : null}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => void refreshLogStorage()}
              disabled={isLoadingLogStorage || isCleaningLogs}
              aria-label="Refresh log storage"
            >
              <RefreshCw className={cn("h-4 w-4", isLoadingLogStorage && "animate-spin")} />
            </Button>
          </div>
          {logDirectory && (
            <button
              type="button"
              disabled={!canRevealFiles}
              onClick={() => {
                if (logDirectory) backend.revealInFileManager(logDirectory).catch(() => {});
              }}
              className="flex items-center gap-1.5 text-xs text-primary hover:underline font-mono truncate max-w-full disabled:text-muted-foreground disabled:no-underline"
              title={logDirectory}
            >
              <FolderOpen className="h-3 w-3 shrink-0" />
              <span className="truncate">{logDirectory}</span>
            </button>
          )}
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isCleaningLogs || isLoadingLogStorage || !logStorageStats?.fileCount}
              >
                {isCleaningLogs ? (
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                ) : (
                  <Trash2 className="h-4 w-4 mr-2" />
                )}
                Clean up logs
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent
              className={Z_FULLSCREEN_DIALOG}
              overlayClassName={Z_FULLSCREEN_DIALOG}
            >
              <AlertDialogHeader>
                <AlertDialogTitle>Delete saved application logs?</AlertDialogTitle>
                <AlertDialogDescription>
                  This permanently deletes every file in the application log directory except the
                  small event log. The separate backend diagnostics log stays too. If logging is
                  active, a new daily log may be created immediately afterward.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction onClick={() => void handleCleanupLogs()}>
                  Delete logs
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
        <DatabaseStorageCard />
        <DiagnosticsExportCard />
        <p className="text-xs text-muted-foreground">
          Changes apply straight away, with no restart and without interrupting running agents.
        </p>
      </SettingField>
      <SettingField setting="debug.log-detail">
        <LogDetailSettings
          value={logDetail}
          onChange={setLogDetail}
          stored={resolveLogDetail(global)}
          expirySupported={!!global.logDetailExpiresAt || global.logDetailKeepRaised === true}
          expiresAt={global.logDetailExpiresAt}
          keepRaised={logDetailKeepRaised}
          onKeepRaisedChange={setLogDetailKeepRaised}
        />
      </SettingField>
      <SettingField setting="debug.renderer-logging">
        <RendererDebugSettings />
      </SettingField>
    </SettingsPageLayout>
  );

  const renderExperimental = () => (
    <SettingsPageLayout title="Experimental">
      {isWindowMachine(machine) ? (
        <div className={cn(SETTINGS_CARD_CLASS, "divide-y divide-zinc-800")}>
          <SettingField setting="experimental.graphs" explanationClassName="px-4 pb-3 -mt-1">
            <SettingsRow
              label="Graphs"
              htmlFor="experimental-graphs"
              description="Graphs chain agents, reviews and checks into a reusable flow. Turning this on adds the action bar's Graphs and Run graph… buttons and Run graph… on a ticket."
            >
              <Switch
                id="experimental-graphs"
                checked={experimentalGraphs}
                onCheckedChange={setExperimentalGraphs}
                aria-label="Enable graphs"
              />
            </SettingsRow>
          </SettingField>
          <SettingField setting="experimental.scheduling" explanationClassName="px-4 pb-3 -mt-1">
            <SettingsRow
              label="Automations"
              htmlFor="experimental-scheduling"
              description={
                <>
                  An automation tells an agent, launches an environment or runs another action, at a
                  set time or when something happens. Turning this on adds Settings → Automations,
                  each project&apos;s Automations tab, the <code>orkestrator schedule</code>{" "}
                  commands and the agents&apos; and Coordinators&apos; schedule tools. While it is
                  off, saved automations are kept but do nothing.
                </>
              }
            >
              <Switch
                id="experimental-scheduling"
                checked={experimentalScheduling}
                onCheckedChange={setExperimentalScheduling}
                aria-label="Enable automations"
              />
            </SettingsRow>
          </SettingField>
          <SettingField
            setting="experimental.self-improvement"
            explanationClassName="px-4 pb-3 -mt-1"
          >
            <SettingsRow
              label="Self-improvement"
              htmlFor="experimental-self-improvement"
              description={
                <>
                  Reads this machine&apos;s own diagnostics and, if you allow it, your conversations
                  with agents, then files what it finds as tickets on a project&apos;s board and
                  checks each fix on later app versions. Turning this on adds Settings →
                  Self-improvement. Nothing runs until you start a run or turn on the daily run
                  there.
                </>
              }
            >
              <Switch
                id="experimental-self-improvement"
                checked={experimentalSelfImprovement}
                onCheckedChange={setExperimentalSelfImprovement}
                aria-label="Enable self-improvement"
              />
            </SettingsRow>
          </SettingField>
          <SettingField setting="experimental.tmux" explanationClassName="px-4 pb-3 -mt-1">
            <SettingsRow
              label="Tmux mode"
              htmlFor="experimental-tmux"
              description={
                <>
                  Runs Claude&apos;s native chat by driving the Claude CLI under tmux instead of the
                  Agent SDK. Turning this on adds the Native backend choice to Settings → Claude and
                  Claude Tmux tab to the new-agent-tab menu. While it is off every new Claude
                  session uses the Agent SDK; tmux tabs that are already open keep running.
                </>
              }
            >
              <Switch
                id="experimental-tmux"
                checked={experimentalTmux}
                onCheckedChange={setExperimentalTmux}
                aria-label="Enable tmux mode"
              />
            </SettingsRow>
          </SettingField>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          Experimental settings belong to the machine this window runs on. Select it above to change
          them.
        </p>
      )}
    </SettingsPageLayout>
  );

  const sectionContent: Record<string, () => React.ReactNode> = {
    general: renderGeneral,
    "version-control": renderVersionControl,
    defaults: renderDefaults,
    platforms: renderPlatforms,
    coordinator: renderCoordinator,
    review: renderReview,
    claude: renderClaude,
    cursor: renderCursor,
    opencode: renderOpenCode,
    codex: renderCodex,
    grok: () => renderPlatform("grok"),
    pi: () => renderPlatform("pi"),
    antigravity: () => renderPlatform("antigravity"),
    terminal: renderTerminal,
    previews: () => (
      <SettingsPageLayout title="Browser previews">
        <SettingField setting="terminal.link-target">
          <TerminalLinkTargetSetting
            value={terminalLinkDefaultTarget}
            onChange={setTerminalLinkDefaultTarget}
          />
        </SettingField>
        <PreviewSettings />
        <SettingField setting="previews.web-annotations">
          <WebAnnotationSettings />
        </SettingField>
      </SettingsPageLayout>
    ),
    network: renderNetwork,
    "web-client": renderWebClient,
    container: renderContainer,
    experimental: renderExperimental,
    debug: renderDebug,
  };

  return sectionContent[activeSection]?.() ?? null;
}
