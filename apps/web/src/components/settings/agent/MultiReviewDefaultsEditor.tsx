import { useMemo } from "react";
import { Minus, Plus, RotateCcw } from "lucide-react";
import { AgentModelPicker } from "@/components/chat/AgentModelPicker";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useAgentModelFavorites } from "@/hooks/useAgentModelFavorites";
import {
  modelSupportsSpeed,
  modelsForAgent,
  platformOwnsSpeed,
  toPickerModel,
  type AgentModelCatalog,
} from "@/lib/agent-launch";
import {
  reasoningEffortAfterModelSwitch,
  resolvedActionDefault,
  settingsReasoningChoices,
} from "@/lib/agent-settings";
import {
  AGENT_PLATFORM_LABELS,
  firstEnabledAgentPlatform,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import { actionDefaultEntry, type AgentActionDefault } from "@orkestrator/protocol/action-defaults";
import {
  DEFAULT_MULTI_REVIEW_REVIEWER_COUNT,
  resolveAgentPlatformSettings,
  resolveDefaultAgent,
  type AgentSettingsTier,
  type AgentSettingsTiers,
} from "@orkestrator/protocol/agent-settings";
import {
  MULTI_REVIEW_MAX_REVIEWERS,
  MULTI_REVIEW_MIN_REVIEWERS,
} from "@orkestrator/protocol/multi-review";
import type { AgentModel, AgentReasoningOption } from "@orkestrator/protocol/native-agent";
import { INHERIT } from "./InheritedValue";
import { UnavailableReasoningNote } from "./UnavailableReasoningNote";
import type { ReviewLens, ReviewLensPreset } from "@orkestrator/protocol/review-lens";
import { ReviewLensField, useReviewLensPresets } from "@/components/review/ReviewLensField";
import { SettingsSectionHeader } from "../SettingsPageLayout";

interface MultiReviewDefaultsEditorProps {
  tier: AgentSettingsTier;
  onChange: (tier: AgentSettingsTier) => void;
  tiers: AgentSettingsTiers;
  canInherit: boolean;
  enabledPlatforms: AgentPlatform[];
  catalog: AgentModelCatalog;
  /** The presets each reviewer's Focus offers, as currently edited; defaults to the saved ones. */
  lensPresets?: readonly ReviewLensPreset[];
  disabled?: boolean;
}

/**
 * One position's saved focus. Saved text is a copy, so a later preset edit
 * changes nothing here.
 */
function withReviewerLens(
  tier: AgentSettingsTier,
  index: number,
  lens: ReviewLens | undefined,
): AgentSettingsTier {
  const reviewerLenses = [...(tier.multiReview?.reviewerLenses ?? [])];
  while (reviewerLenses.length <= index) reviewerLenses.push(null);
  reviewerLenses[index] = lens ?? null;
  while (reviewerLenses.length > 0 && reviewerLenses.at(-1) === null) reviewerLenses.pop();
  return {
    ...tier,
    multiReview: {
      ...tier.multiReview,
      ...(reviewerLenses.length > 0 ? { reviewerLenses } : { reviewerLenses: undefined }),
    },
  };
}

function reviewerEntry(tier: AgentSettingsTier, index: number): AgentActionDefault | undefined {
  if (index === 0) return tier.actionDefaults?.review;
  if (index === 1) return tier.actionDefaults?.review2;
  return (
    tier.multiReview?.additionalReviewers?.[index - DEFAULT_MULTI_REVIEW_REVIEWER_COUNT] ??
    undefined
  );
}

function withReviewerEntry(
  tier: AgentSettingsTier,
  index: number,
  entry: AgentActionDefault | undefined,
): AgentSettingsTier {
  if (index < DEFAULT_MULTI_REVIEW_REVIEWER_COUNT) {
    const key = index === 0 ? "review" : "review2";
    const actionDefaults = { ...tier.actionDefaults };
    if (entry) actionDefaults[key] = entry;
    else delete actionDefaults[key];
    return { ...tier, actionDefaults };
  }

  const additionalReviewers = [...(tier.multiReview?.additionalReviewers ?? [])];
  const additionalIndex = index - DEFAULT_MULTI_REVIEW_REVIEWER_COUNT;
  while (additionalReviewers.length <= additionalIndex) additionalReviewers.push(null);
  additionalReviewers[additionalIndex] = entry ?? null;
  while (additionalReviewers.at(-1) === null) additionalReviewers.pop();
  return {
    ...tier,
    multiReview: {
      ...tier.multiReview,
      ...(additionalReviewers.length > 0
        ? { additionalReviewers }
        : { additionalReviewers: undefined }),
    },
  };
}

function withReviewerCount(tier: AgentSettingsTier, reviewerCount: number): AgentSettingsTier {
  const additionalCount = Math.max(0, reviewerCount - DEFAULT_MULTI_REVIEW_REVIEWER_COUNT);
  const additionalReviewers = (tier.multiReview?.additionalReviewers ?? []).slice(
    0,
    additionalCount,
  );
  const reviewerLenses = (tier.multiReview?.reviewerLenses ?? []).slice(0, reviewerCount);
  while (reviewerLenses.length > 0 && reviewerLenses.at(-1) === null) reviewerLenses.pop();
  const multiReview = {
    ...(tier.multiReview?.autoFix !== undefined ? { autoFix: tier.multiReview.autoFix } : {}),
    ...(tier.multiReview?.autoPr !== undefined ? { autoPr: tier.multiReview.autoPr } : {}),
    ...(reviewerCount !== DEFAULT_MULTI_REVIEW_REVIEWER_COUNT ? { reviewerCount } : {}),
    ...(additionalReviewers.length > 0 ? { additionalReviewers } : {}),
    ...(reviewerLenses.length > 0 ? { reviewerLenses } : {}),
  };
  return {
    ...tier,
    ...(Object.keys(multiReview).length > 0 ? { multiReview } : { multiReview: undefined }),
  };
}

function ReviewerDefaultPicker({
  index,
  entry,
  fallbackEntry,
  fallbackLabel,
  inheritFallbackFieldsWhenConfigured,
  canInherit,
  tiers,
  enabledPlatforms,
  catalog,
  pickerModels,
  favorites,
  disabled,
  onChange,
  lens,
}: {
  lens: {
    value: ReviewLens | undefined;
    presets: readonly ReviewLensPreset[];
    onChange: (value: ReviewLens | undefined) => void;
  };
  index: number;
  entry: AgentActionDefault | undefined;
  fallbackEntry: AgentActionDefault & { platform: AgentPlatform };
  fallbackLabel: string;
  inheritFallbackFieldsWhenConfigured?: boolean;
  canInherit: boolean;
  tiers: AgentSettingsTiers;
  enabledPlatforms: AgentPlatform[];
  catalog: AgentModelCatalog;
  pickerModels: AgentModel[];
  favorites: ReturnType<typeof useAgentModelFavorites>;
  disabled?: boolean;
  onChange: (entry: AgentActionDefault | undefined) => void;
}) {
  const platform =
    entry?.platform && enabledPlatforms.includes(entry.platform)
      ? entry.platform
      : fallbackEntry.platform;
  const platformDefault = resolveAgentPlatformSettings(tiers, platform);
  const models = modelsForAgent(catalog, platform);
  const inheritsFallbackFields =
    !entry ||
    (inheritFallbackFieldsWhenConfigured === true && entry.platform === fallbackEntry.platform);
  const effectiveModelId =
    entry?.model ??
    (inheritsFallbackFields ? fallbackEntry.model : undefined) ??
    platformDefault.model;
  const selectedModel = effectiveModelId
    ? models.find(
        (model) => model.id === effectiveModelId || model.resolvedModel === effectiveModelId,
      )
    : undefined;
  const reasoningModel = selectedModel ?? models[0];
  const efforts = reasoningModel?.reasoningEfforts ?? [];
  const effectiveReasoningEffort =
    entry?.reasoningEffort ??
    (inheritsFallbackFields ? fallbackEntry.reasoningEffort : undefined) ??
    platformDefault.reasoningEffort;
  // Only levels the model advertises are selectable. A saved level it no
  // longer lists stays saved and is reported under the picker instead.
  const reasoning = settingsReasoningChoices({
    efforts,
    modelListed: selectedModel !== undefined,
    saved: effectiveReasoningEffort,
    inheritId: INHERIT,
    inheritLabel: "Model default",
  });
  const reasoningOptions: AgentReasoningOption[] = reasoning.options;
  const modelLabel = selectedModel?.name ?? effectiveModelId ?? "Provider default";
  const label = `Reviewer ${index + 1}`;
  const speedCapable = platformOwnsSpeed(platform);
  const speedAvailable = modelSupportsSpeed(platform, catalog, effectiveModelId);
  const platformFastMode = resolveAgentPlatformSettings(tiers, platform).fastMode;
  const storedFastMode = entry?.fastMode;
  const inheritedFastMode = inheritsFallbackFields ? fallbackEntry.fastMode : undefined;
  const effectiveFastMode = storedFastMode ?? inheritedFastMode ?? platformFastMode ?? null;
  // Writing this row's entry replaces whatever it was following, whole. Carry
  // the inherited model and reasoning level across so choosing a speed cannot
  // quietly move the reviewer onto a different model.
  const persistSpeed = (fastMode: boolean | undefined) => {
    if (fastMode === undefined && entry == null) return;
    const model = entry?.model ?? (inheritsFallbackFields ? fallbackEntry.model : undefined);
    const reasoningEffort =
      entry?.reasoningEffort ??
      (inheritsFallbackFields ? fallbackEntry.reasoningEffort : undefined);
    onChange(
      actionDefaultEntry(platform, {
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(fastMode !== undefined ? { fastMode } : {}),
      }),
    );
  };

  // A level this reviewer chose follows a switch to another model of the same
  // platform that advertises it, and is cleared otherwise.
  const persistModel = (nextPlatform: AgentPlatform, nextModelId: string) => {
    const reasoningEffort = reasoningEffortAfterModelSwitch(
      entry,
      nextPlatform,
      modelsForAgent(catalog, nextPlatform).find(
        (model) => model.id === nextModelId || model.resolvedModel === nextModelId,
      ),
    );
    onChange(
      actionDefaultEntry(nextPlatform, {
        model: nextModelId,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      }),
    );
  };

  return (
    <div
      data-multi-review-default-row
      className="min-w-0 rounded-lg border border-zinc-800/90 bg-zinc-950/40 p-3"
    >
      <div className="mb-2 flex min-h-8 items-center justify-between gap-2">
        <Label
          htmlFor={`multi-review-default-${index}`}
          className="text-xs font-medium text-foreground"
        >
          {label}
        </Label>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2 text-[11px]"
          onClick={() => onChange(undefined)}
          disabled={disabled || !entry?.platform}
        >
          <RotateCcw className="size-3" /> Reset model
        </Button>
      </div>
      <AgentModelPicker
        id={`multi-review-default-${index}`}
        ariaLabel={`${label} default agent, model and reasoning`}
        title={`Choose the default for ${label.toLowerCase()}`}
        disabled={disabled}
        models={pickerModels}
        enabledPlatforms={enabledPlatforms}
        selectedPlatform={platform}
        favorites={favorites.favorites}
        onToggleFavorite={favorites.toggleFavorite}
        onReorderFavorites={favorites.reorderFavorites}
        onPlatformChange={(next) => onChange({ platform: next })}
        selectedModelId={selectedModel?.id}
        selectedModelLabel={`${entry?.platform ? "" : `${fallbackLabel} — `}${AGENT_PLATFORM_LABELS[platform]} · ${modelLabel}`}
        onModelChange={(model) => persistModel(platform, model)}
        onModelSelect={(model) => persistModel(model.platform, model.id)}
        reasoningOptions={reasoningOptions}
        selectedReasoningId={effectiveReasoningEffort ?? INHERIT}
        selectedReasoningLabel={reasoning.selectedLabel}
        onReasoningChange={(reasoningEffort) =>
          onChange(
            actionDefaultEntry(platform, {
              ...(entry?.model ? { model: entry.model } : {}),
              ...(reasoningEffort === INHERIT ? {} : { reasoningEffort }),
              ...(entry?.fastMode !== undefined ? { fastMode: entry.fastMode } : {}),
            }),
          )
        }
        speedCapable={speedCapable}
        fastModeAvailable={speedCapable && speedAvailable}
        fastModeEnabled={speedCapable ? effectiveFastMode : false}
        speedInherit={
          speedCapable
            ? {
                label: canInherit ? "Inherit" : "Provider default",
                selected: storedFastMode === undefined,
              }
            : undefined
        }
        onFastModeChange={speedCapable ? persistSpeed : undefined}
        onFastModeInherit={speedCapable ? () => persistSpeed(undefined) : undefined}
        className="min-h-11 w-full max-w-none justify-start border border-zinc-700/80 bg-zinc-900 py-2.5 text-sm text-zinc-100 md:max-w-none md:flex-1"
      />
      <UnavailableReasoningNote
        className="mt-2 text-xs text-amber-300"
        effort={reasoning.unavailableEffort}
        modelName={selectedModel?.name}
      />
      {entry?.model && !selectedModel && (
        <p className="mt-2 text-xs text-amber-300">
          {entry.model} is not in the current catalog. Pick another model to replace it.
        </p>
      )}
      <ReviewLensField
        id={`multi-review-default-${index}-focus`}
        reviewerLabel={label}
        value={lens.value}
        presets={lens.presets}
        onChange={lens.onChange}
      />
    </div>
  );
}

export function MultiReviewDefaultsEditor({
  tier,
  onChange,
  tiers,
  canInherit,
  enabledPlatforms,
  catalog,
  lensPresets,
  disabled,
}: MultiReviewDefaultsEditorProps) {
  const favorites = useAgentModelFavorites();
  const savedLensPresets = useReviewLensPresets();
  const presets = lensPresets ?? savedLensPresets;
  const reviewerCount = tier.multiReview?.reviewerCount ?? DEFAULT_MULTI_REVIEW_REVIEWER_COUNT;
  const fallbackAgent = firstEnabledAgentPlatform(enabledPlatforms, resolveDefaultAgent(tiers));
  const reviewFallback = resolvedActionDefault(tiers, "review", enabledPlatforms);
  const reviewFallbackEntry: AgentActionDefault & { platform: AgentPlatform } = {
    platform: reviewFallback.agent,
    ...(reviewFallback.model ? { model: reviewFallback.model } : {}),
    ...(reviewFallback.reasoningEffort ? { reasoningEffort: reviewFallback.reasoningEffort } : {}),
    ...(reviewFallback.fastMode !== undefined ? { fastMode: reviewFallback.fastMode } : {}),
  };
  const pickerModels = useMemo<AgentModel[]>(
    () =>
      enabledPlatforms.flatMap((platform) =>
        modelsForAgent(catalog, platform)
          .filter((option) => !(platform === "opencode" && option.id === "default"))
          .map((option) => toPickerModel(platform, option)),
      ),
    [catalog, enabledPlatforms],
  );

  return (
    <section className="space-y-4" aria-labelledby="multi-review-defaults-heading">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SettingsSectionHeader
          title="Multi Review defaults"
          headingId="multi-review-defaults-heading"
        >
          Choose how many independent reviewers a Multi Review click or a build pipeline starts, the
          model each one uses and its focus. Reviewer 1 and Reviewer 2 are shared with the Defaults
          page.
        </SettingsSectionHeader>
        <div
          className="flex w-fit items-center rounded-lg border border-zinc-800 bg-zinc-950/60 p-1"
          role="group"
          aria-label="Default reviewer count"
        >
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8"
            aria-label="Use one fewer reviewer"
            disabled={disabled || reviewerCount <= MULTI_REVIEW_MIN_REVIEWERS}
            onClick={() => onChange(withReviewerCount(tier, reviewerCount - 1))}
          >
            <Minus className="size-3.5" />
          </Button>
          <output
            className="min-w-24 px-2 text-center text-xs font-medium tabular-nums text-zinc-200"
            aria-live="polite"
          >
            {reviewerCount} {reviewerCount === 1 ? "reviewer" : "reviewers"}
          </output>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8"
            aria-label="Use one more reviewer"
            disabled={disabled || reviewerCount >= MULTI_REVIEW_MAX_REVIEWERS}
            onClick={() => onChange(withReviewerCount(tier, reviewerCount + 1))}
          >
            <Plus className="size-3.5" />
          </Button>
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Checkbox
            id="multi-review-auto-address-findings"
            checked={tier.multiReview?.autoFix ?? false}
            disabled={disabled}
            onCheckedChange={(checked) =>
              onChange({ ...tier, multiReview: { ...tier.multiReview, autoFix: checked === true } })
            }
            aria-describedby="multi-review-auto-address-findings-description"
          />
          <Label htmlFor="multi-review-auto-address-findings">Auto-address findings</Label>
        </div>
        <p
          id="multi-review-auto-address-findings-description"
          className="text-xs text-muted-foreground"
        >
          Automatically start Address Findings after a manual Multi Review consolidates, addressing
          the report’s issues and coverage gaps.
        </p>
      </div>

      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <Checkbox
            id="multi-review-auto-pr"
            checked={tier.multiReview?.autoPr ?? false}
            disabled={disabled}
            onCheckedChange={(checked) =>
              onChange({ ...tier, multiReview: { ...tier.multiReview, autoPr: checked === true } })
            }
            aria-describedby="multi-review-auto-pr-description"
          />
          <Label htmlFor="multi-review-auto-pr">Auto-PR</Label>
        </div>
        <p id="multi-review-auto-pr-description" className="text-xs text-muted-foreground">
          Automatically launch the PR tab, using the pull request default, after Address Findings
          completes or when the review finds nothing to fix.
        </p>
      </div>

      <div
        role="group"
        aria-label="Default Multi Review models"
        className="grid grid-cols-1 gap-3 sm:grid-cols-2"
      >
        {Array.from({ length: reviewerCount }, (_, index) => (
          <ReviewerDefaultPicker
            key={index}
            index={index}
            entry={reviewerEntry(tier, index)}
            fallbackEntry={index === 0 ? { platform: fallbackAgent } : reviewFallbackEntry}
            fallbackLabel={index === 0 ? "App default" : "Follows review"}
            inheritFallbackFieldsWhenConfigured={index >= DEFAULT_MULTI_REVIEW_REVIEWER_COUNT}
            canInherit={canInherit}
            tiers={tiers}
            enabledPlatforms={enabledPlatforms}
            catalog={catalog}
            pickerModels={pickerModels}
            favorites={favorites}
            disabled={disabled}
            onChange={(entry) => onChange(withReviewerEntry(tier, index, entry))}
            lens={{
              value: tier.multiReview?.reviewerLenses?.[index] ?? undefined,
              presets,
              onChange: (lens) => onChange(withReviewerLens(tier, index, lens)),
            }}
          />
        ))}
      </div>
    </section>
  );
}
