/**
 * One platform's settings, rendered identically at all three tiers.
 *
 * The only difference between App, Repository and Environment is whether an
 * "Inherit" option is offered — the widest tier has nothing above it, so it
 * shows concrete choices only. Everything else (which controls exist, what they
 * are called, what order they appear in) is shared, which is the point: the
 * three dialogs used to expose different subsets of these settings under
 * different names.
 *
 * Speed is the same Fast/Normal axis the compose-bar picker uses. Platforms
 * that own a toggle (Cursor, Claude, Codex, Grok) persist it here so new
 * sessions start on that choice; OpenCode still encodes speed in the model id.
 */
import { useMemo } from "react";
import { Bot, Loader2, RefreshCw, Terminal } from "lucide-react";
import { AgentModelPicker } from "@/components/chat/AgentModelPicker";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAgentModelFavorites } from "@/hooks/useAgentModelFavorites";
import {
  modelsForAgent,
  platformOwnsSpeed,
  resolveCatalogModelId,
  toPickerModel,
  type AgentModelCatalog,
} from "@/lib/agent-launch";
import {
  inheritedFrom,
  settingsReasoningChoices,
  withPlatformField,
  withPlatformModel,
  TIER_LABELS,
} from "@/lib/agent-settings";
import { AGENT_PLATFORM_LABELS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  isNativeOnlyPlatform,
  resolveAgentPlatformSettings,
  SHIPPED_PLATFORM_MODES,
  type AgentLaunchMode,
  type AgentPlatformSettings,
  type AgentSettingsTier,
  type AgentSettingsTiers,
  type ClaudeNativeBackend,
  type ClaudeThinkingMode,
} from "@orkestrator/protocol/agent-settings";
import type { AgentModel, AgentReasoningOption } from "@orkestrator/protocol/native-agent";
import { FALLBACK_CLAUDE_MODELS } from "@/lib/claude-fallback-models";
import { McpServersSettingsLink } from "../mcp-servers/McpServersSettingsLink";
import { UnavailableReasoningNote } from "./UnavailableReasoningNote";
import { INHERIT, OptionCards } from "./InheritedValue";
import { SettingsSectionHeader } from "../SettingsPageLayout";

export interface AgentPlatformPaneProps {
  platform: AgentPlatform;
  /** The tier being edited. */
  tier: AgentSettingsTier | undefined;
  onChange: (tier: AgentSettingsTier) => void;
  /**
   * All three tiers as currently stored, used to show what an unset control
   * resolves to. Includes the tier being edited.
   */
  tiers: AgentSettingsTiers;
  /** False at the application tier, which has nothing above it. */
  canInherit: boolean;
  catalog: AgentModelCatalog;
  disabled?: boolean;
  onRefreshModels?: () => void;
  refreshingModels?: boolean;
  refreshModelsDisabled?: boolean;
  modelCatalogScopeDescription?: string;
  /**
   * The provider to sign in to when that is why the saved model is missing
   * from the catalog. `onShow` leads to its sign-in.
   */
  missingModelSignIn?: { providerLabel: string; onShow: () => void };
  /** Show the entry point into this platform's saved MCP servers. */
  showMcpServersLink?: boolean;
  renderSettingExplanation?: (setting: string) => React.ReactNode;
  /**
   * Whether this machine's experimental Tmux mode is on. While it is off the
   * Claude "Native backend" choice is hidden (a stored Tmux at this tier stays
   * visible so it can be cleared) and every launch uses the Agent SDK.
   */
  tmuxModeEnabled?: boolean;
  /** Tier-specific extras, e.g. API keys and provider lists at the app tier. */
  children?: React.ReactNode;
}

const MODE_OPTIONS: Array<{
  value: AgentLaunchMode;
  label: string;
  hint: string;
  icon: React.ReactNode;
}> = [
  {
    value: "terminal",
    label: "Terminal",
    hint: "Runs the CLI in a terminal tab",
    icon: <Terminal className="h-4 w-4" />,
  },
  {
    value: "native",
    label: "Native",
    hint: "Opens a chat interface instead",
    icon: <Bot className="h-4 w-4" />,
  },
];

const CLAUDE_BACKEND_OPTIONS: Array<{
  value: ClaudeNativeBackend;
  label: string;
  hint: string;
}> = [
  { value: "sdk", label: "Agent SDK", hint: "Uses the Claude Agent SDK via bridge server" },
  { value: "tmux", label: "Tmux", hint: "Drives the Claude CLI under tmux (Max plan friendly)" },
];

const CLAUDE_THINKING_OPTIONS: Array<{ value: ClaudeThinkingMode; label: string }> = [
  { value: "adaptive", label: "Adaptive" },
  { value: "budget-8192", label: "8K budget" },
  { value: "budget-16384", label: "16K budget" },
  { value: "disabled", label: "Disabled" },
];

function claudeThinkingLabel(value: ClaudeThinkingMode | undefined): string {
  return CLAUDE_THINKING_OPTIONS.find((option) => option.value === value)?.label ?? "Adaptive";
}

export function AgentPlatformPane({
  platform,
  tier,
  onChange,
  tiers,
  canInherit,
  catalog,
  disabled,
  onRefreshModels,
  refreshingModels = false,
  refreshModelsDisabled = false,
  modelCatalogScopeDescription,
  missingModelSignIn,
  showMcpServersLink = false,
  renderSettingExplanation,
  tmuxModeEnabled = false,
  children,
}: AgentPlatformPaneProps) {
  const favorites = useAgentModelFavorites();
  const label = AGENT_PLATFORM_LABELS[platform];
  const stored = tier?.platforms?.[platform];

  // What each control would show if left on Inherit. Resolved from the tiers
  // *above* this one, which is what the user is choosing between.
  const parentTiers = useMemo<AgentSettingsTiers>(() => {
    const withoutSelf = { ...tiers };
    if (tiers.environment === tier) delete withoutSelf.environment;
    else if (tiers.repository === tier) delete withoutSelf.repository;
    return withoutSelf;
  }, [tiers, tier]);
  const inherited = resolveAgentPlatformSettings(parentTiers, platform);

  const catalogModels = modelsForAgent(catalog, platform);
  // Claude is the only platform with a shipped catalogue, so it stays
  // selectable before any bridge has reported one.
  const models =
    platform === "claude" && catalogModels.length === 0
      ? FALLBACK_CLAUDE_MODELS.map((model) => ({
          id: model.id,
          name: model.name,
          description: model.description,
          reasoningEfforts: model.supportedEffortLevels ?? [],
          resolvedModel: model.resolvedModel,
          ...(model.supportsFastMode !== false ? { supportsSpeed: true as const } : {}),
        }))
      : catalogModels;
  const pickerModels = useMemo<AgentModel[]>(
    () =>
      models
        // A synthesised OpenCode `default` is a UI placeholder no server knows,
        // so offering it here would persist a selection that disappears.
        .filter((option) => !(platform === "opencode" && option.id === "default"))
        .map((option) => toPickerModel(platform, option)),
    [models, platform],
  );
  const selectedModelId = resolveCatalogModelId(platform, models, stored?.model);
  const selectedModel = models.find((model) => model.id === selectedModelId);
  const modelMissingFromCatalog = Boolean(stored?.model && !selectedModel);
  const effectiveModel = stored?.model ?? inherited.model;
  const reasoningModelId = resolveCatalogModelId(platform, models, effectiveModel);
  const reasoningRow = effectiveModel
    ? models.find((model) => model.id === reasoningModelId)
    : undefined;
  const reasoningModel = reasoningRow ?? models[0];

  // Only levels the model advertises are selectable. A saved level it no
  // longer lists stays saved (opening this pane never rewrites it) and is
  // reported below instead of being offered as if a launch would apply it.
  const reasoning = useMemo(
    () =>
      settingsReasoningChoices({
        efforts: reasoningModel?.reasoningEfforts ?? [],
        modelListed: reasoningRow !== undefined,
        saved: stored?.reasoningEffort,
        inheritId: INHERIT,
        inheritLabel: canInherit ? "Inherit" : "Provider default",
      }),
    [reasoningModel, reasoningRow, stored?.reasoningEffort, canInherit],
  );
  const reasoningOptions: AgentReasoningOption[] = reasoning.options;

  const set = <K extends keyof AgentPlatformSettings>(
    field: K,
    value: AgentPlatformSettings[K] | undefined,
  ) => onChange(withPlatformField(tier, platform, field, value));
  const setModel = (modelId: string) =>
    onChange(withPlatformModel(tier, platform, modelId, models));

  const modeSource = inheritedFrom(parentTiers, platform, "mode");
  const modelSource = inheritedFrom(parentTiers, platform, "model");
  const speedCapable = platformOwnsSpeed(platform);
  const selectedSupportsSpeed = reasoningModel?.supportsSpeed === true;

  return (
    <div className="space-y-8">
      {isNativeOnlyPlatform(platform) ? (
        <SettingsSectionHeader title="Mode">
          {platform === "cursor"
            ? "Cursor always runs in Native mode through its TypeScript SDK."
            : `${label} always runs in Native mode through its ACP server.`}
        </SettingsSectionHeader>
      ) : (
        <div data-setting-anchor={`${platform}.mode`} className="space-y-3">
          <SettingsSectionHeader title="Mode">
            How {label} runs in environments. Native opens a chat interface instead of a terminal.
          </SettingsSectionHeader>
          <OptionCards
            ariaLabel={`${label} mode`}
            value={stored?.mode ?? INHERIT}
            onChange={(value) => set("mode", value === INHERIT ? undefined : value)}
            disabled={disabled}
            inherit={
              canInherit
                ? {
                    label: `Inherit — ${inherited.mode === "native" ? "Native" : "Terminal"} (from ${
                      TIER_LABELS[modeSource]
                    })`,
                  }
                : undefined
            }
            options={MODE_OPTIONS}
          />
          {!canInherit && !stored?.mode && (
            <p className="text-xs text-muted-foreground">
              Unset, so {label} uses its shipped default of{" "}
              {SHIPPED_PLATFORM_MODES[platform] === "native" ? "Native" : "Terminal"}.
            </p>
          )}
          {renderSettingExplanation?.(`${platform}.mode`)}
        </div>
      )}

      {platform === "claude" && (tmuxModeEnabled || stored?.claudeNativeBackend === "tmux") && (
        <div data-setting-anchor="claude.native-backend" className="space-y-3">
          <SettingsSectionHeader title="Native backend">
            The implementation behind Native mode. Only applies when the resolved mode is Native.
          </SettingsSectionHeader>
          {!tmuxModeEnabled && (
            <p className="text-xs text-amber-400" role="note">
              Tmux mode is an experimental feature that is turned off (Settings → Experimental), so
              Claude launches on the Agent SDK until it is turned back on.
            </p>
          )}
          <OptionCards
            ariaLabel="Claude native backend"
            value={stored?.claudeNativeBackend ?? INHERIT}
            onChange={(value) => set("claudeNativeBackend", value === INHERIT ? undefined : value)}
            disabled={disabled}
            columns="sm:grid-cols-2"
            inherit={
              canInherit
                ? {
                    label: `Inherit — ${
                      inherited.claudeNativeBackend === "tmux" ? "Tmux" : "Agent SDK"
                    } (from ${TIER_LABELS[inheritedFrom(parentTiers, "claude", "claudeNativeBackend")]})`,
                  }
                : undefined
            }
            options={CLAUDE_BACKEND_OPTIONS}
          />
          <p className="text-xs text-muted-foreground">
            With Tmux, Orkestrator merges a <code className="px-1 font-mono">hooks</code> block into
            the environment&apos;s{" "}
            <code className="px-1 font-mono">.claude/settings.local.json</code> while a session
            runs, and restores the original when it stops.
          </p>
          {renderSettingExplanation?.("claude.native-backend")}
        </div>
      )}

      <div data-setting-anchor={`${platform}.model`} className="space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-medium text-foreground">Default model</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              The model new {label} sessions start on. Changing it in a session&apos;s own picker
              does not change this.
            </p>
            {modelCatalogScopeDescription && (
              <p className="mt-1 text-xs text-muted-foreground/80">
                {modelCatalogScopeDescription}
              </p>
            )}
          </div>
          {onRefreshModels && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onRefreshModels}
              disabled={disabled || refreshingModels || refreshModelsDisabled}
              title={
                refreshModelsDisabled ? "Add or select a repository to refresh models" : undefined
              }
              aria-label={`Refresh ${label} models`}
              className="shrink-0"
            >
              {refreshingModels ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              )}
              Refresh models
            </Button>
          )}
        </div>
        {pickerModels.length > 0 ? (
          <AgentModelPicker
            id={`agent-model-${platform}`}
            ariaLabel={`${label} default model`}
            title={`Choose a default ${label} model`}
            disabled={disabled}
            models={pickerModels}
            enabledPlatforms={[platform]}
            selectedPlatform={platform}
            favorites={favorites.favorites}
            onToggleFavorite={favorites.toggleFavorite}
            onReorderFavorites={favorites.reorderFavorites}
            selectedModelId={selectedModel?.id}
            selectedModelLabel={
              stored?.model
                ? (selectedModel?.name ?? stored.model)
                : canInherit
                  ? `Inherit${inherited.model ? ` — ${inherited.model}` : ""} (from ${TIER_LABELS[modelSource]})`
                  : `${label} default`
            }
            onModelChange={setModel}
            onModelSelect={(nextModel) => setModel(nextModel.id)}
            reasoningOptions={reasoningOptions}
            selectedReasoningId={stored?.reasoningEffort ?? INHERIT}
            selectedReasoningLabel={reasoning.selectedLabel}
            onReasoningChange={(nextId) =>
              set("reasoningEffort", nextId === INHERIT ? undefined : nextId)
            }
            speedCapable={speedCapable}
            fastModeAvailable={speedCapable && selectedSupportsSpeed}
            fastModeEnabled={
              speedCapable ? (stored?.fastMode ?? inherited.fastMode ?? null) : false
            }
            speedInherit={
              speedCapable
                ? {
                    label: canInherit ? "Inherit" : "Provider default",
                    selected: stored?.fastMode === undefined,
                  }
                : undefined
            }
            onFastModeChange={speedCapable ? (enabled) => set("fastMode", enabled) : undefined}
            onFastModeInherit={speedCapable ? () => set("fastMode", undefined) : undefined}
            className="min-h-11 w-full max-w-none justify-start border border-zinc-700/80 bg-zinc-900 py-2.5 text-sm text-zinc-100 md:max-w-none md:flex-1"
          />
        ) : (
          <p className="text-xs italic text-muted-foreground">
            {onRefreshModels
              ? `Refresh models to load available ${label} models without starting an environment.`
              : `Start an environment to load available ${label} models.`}
          </p>
        )}
        {stored?.model && (
          <button
            type="button"
            className="text-xs text-muted-foreground underline-offset-2 hover:underline"
            onClick={() => {
              // Clearing the model clears the level with it: a reasoning level
              // belongs to a model, so keeping it would apply this model's
              // level to whichever model the inherited tier names.
              onChange(
                withPlatformField(
                  withPlatformField(tier, platform, "model", undefined),
                  platform,
                  "reasoningEffort",
                  undefined,
                ),
              );
            }}
            disabled={disabled}
          >
            {canInherit ? "Clear and inherit" : "Clear"}
          </button>
        )}
        {modelMissingFromCatalog &&
          (missingModelSignIn ? (
            <p className="text-xs text-amber-300 [overflow-wrap:anywhere]">
              {stored?.model} is not in the current catalog, and {label} is not signed in to its
              provider.{" "}
              <button
                type="button"
                className="underline underline-offset-2 hover:no-underline"
                onClick={missingModelSignIn.onShow}
              >
                Sign in to {missingModelSignIn.providerLabel}
              </button>{" "}
              to use it, or pick another model to replace it. It is still saved and will be sent
              as-is.
            </p>
          ) : (
            <p className="text-xs text-amber-300">
              {stored?.model} is not in the current catalog. It is still saved and will be sent
              as-is; pick another model to replace it.
            </p>
          ))}
        <UnavailableReasoningNote
          effort={reasoning.unavailableEffort}
          modelName={reasoningModel?.name}
        />
        {renderSettingExplanation?.(`${platform}.reasoning-effort`)}
        {speedCapable ? renderSettingExplanation?.(`${platform}.fast-mode`) : null}
        {renderSettingExplanation?.(`${platform}.model`)}
      </div>

      {platform === "claude" && (
        <div className="space-y-5">
          <SettingsSectionHeader title="Agent SDK session defaults">
            Applied when a new Claude Native session starts with the Agent SDK. Existing sessions
            keep the values they started with.
          </SettingsSectionHeader>

          <div data-setting-anchor="claude.thinking-mode" className="space-y-2">
            <label className="text-sm font-medium text-foreground" htmlFor="claude-thinking-mode">
              Thinking
            </label>
            <Select
              value={stored?.claudeThinkingMode ?? INHERIT}
              onValueChange={(value) =>
                set(
                  "claudeThinkingMode",
                  value === INHERIT ? undefined : (value as ClaudeThinkingMode),
                )
              }
              disabled={disabled}
            >
              <SelectTrigger id="claude-thinking-mode" className="w-full max-w-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={INHERIT}>
                  {canInherit
                    ? `Inherit — ${claudeThinkingLabel(inherited.claudeThinkingMode)} (from ${
                        TIER_LABELS[inheritedFrom(parentTiers, "claude", "claudeThinkingMode")]
                      })`
                    : "Provider default — Adaptive"}
                </SelectItem>
                {CLAUDE_THINKING_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground/80">
              Adaptive lets Claude choose its thinking budget. Fixed budgets cap extended thinking
              per response.
            </p>
            {renderSettingExplanation?.("claude.thinking-mode")}
          </div>

          <div data-setting-anchor="claude.context1m" className="space-y-2">
            <div>
              <h4 className="text-sm font-medium text-foreground">1M context beta</h4>
              <p className="mt-1 text-xs text-muted-foreground/80">
                Enables Claude&apos;s larger context window for supported Opus and Sonnet models.
              </p>
            </div>
            <OptionCards
              ariaLabel="Claude 1M context beta"
              value={
                stored?.claudeContext1m === undefined
                  ? INHERIT
                  : stored.claudeContext1m
                    ? "on"
                    : "off"
              }
              onChange={(value) =>
                set("claudeContext1m", value === INHERIT ? undefined : value === "on")
              }
              disabled={disabled}
              columns="sm:grid-cols-3"
              inherit={{
                label: canInherit
                  ? `Inherit — ${inherited.claudeContext1m ? "On" : "Off"} (from ${
                      TIER_LABELS[inheritedFrom(parentTiers, "claude", "claudeContext1m")]
                    })`
                  : "Provider default — Off",
              }}
              options={[
                { value: "off", label: "Off" },
                { value: "on", label: "On" },
              ]}
            />
            {renderSettingExplanation?.("claude.context1m")}
          </div>

          <div data-setting-anchor="claude.chrome" className="space-y-2">
            <div>
              <h4 className="text-sm font-medium text-foreground">Claude in Chrome</h4>
              <p className="mt-1 text-xs text-muted-foreground/80">
                Lets Claude control your signed-in Chrome through the Claude in Chrome extension.
                Requires the extension on this machine and a claude.ai login.
              </p>
            </div>
            <OptionCards
              ariaLabel="Claude in Chrome"
              value={
                stored?.claudeChrome === undefined ? INHERIT : stored.claudeChrome ? "on" : "off"
              }
              onChange={(value) =>
                set("claudeChrome", value === INHERIT ? undefined : value === "on")
              }
              disabled={disabled}
              columns="sm:grid-cols-3"
              inherit={{
                label: canInherit
                  ? `Inherit — ${inherited.claudeChrome ? "On" : "Off"} (from ${
                      TIER_LABELS[inheritedFrom(parentTiers, "claude", "claudeChrome")]
                    })`
                  : "Provider default — Off",
              }}
              options={[
                { value: "off", label: "Off" },
                { value: "on", label: "On" },
              ]}
            />
            {renderSettingExplanation?.("claude.chrome")}
          </div>
        </div>
      )}

      {showMcpServersLink ? <McpServersSettingsLink platform={platform} /> : null}

      {children}
    </div>
  );
}
