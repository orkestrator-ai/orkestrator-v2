import { DELIVERY_STEP_DESCRIPTIONS } from "@/lib/delivery-policy";
import { Fragment, useCallback } from "react";
import {
  ChevronDown,
  GitMerge,
  GitPullRequest,
  Hammer,
  ListChecks,
  ListTodo,
  MessagesSquare,
  Plus,
  ScanSearch,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { MAX_BUILD_PIPELINE_REVIEWERS } from "@orkestrator/protocol/build-pipeline";
import type { DeliveryPolicy } from "@orkestrator/protocol/ticket-sections";
import { DeliveryPolicySelect } from "@/components/tickets/DeliveryPolicySelect";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import { AgentModelPicker } from "@/components/chat/AgentModelPicker";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { MODAL_MODEL_PICKER_TRIGGER_CLASS_NAME } from "@/components/ui/modal-theme";
import { Switch } from "@/components/ui/switch";
import { SegmentedSelector } from "@/components/ui/segmented-selector";
import { Textarea } from "@/components/ui/textarea";
import { useAgentModelFavorites } from "@/hooks/useAgentModelFavorites";
import {
  defaultFastModeFor,
  defaultEffortFor,
  effortLabel,
  firstModelFor,
  modelsForAgent,
  platformOwnsSpeed,
  toPickerModel,
  type AgentModelCatalog,
  type LaunchAgent,
} from "@/lib/agent-launch";
import {
  featureBuildReviewerRow,
  type BuildIntent,
  type FeatureBuildModelState,
  type FeatureBuildReviewerRow,
  type FeatureBuildStepSelection,
} from "@/lib/feature-build-launch";
import { cn } from "@/lib/utils";

const BUILD_INTENTS: Array<{
  value: BuildIntent;
  label: string;
  description: string;
  icon: React.ReactNode;
}> = [
  {
    value: "feature",
    label: "Pipeline",
    description: "Specify what you want to build",
    icon: <Sparkles className="h-3.5 w-3.5" />,
  },
  {
    value: "task",
    label: "Task",
    description: "Run a prompt, then wait for you",
    icon: <ListTodo className="h-3.5 w-3.5" />,
  },
  {
    value: "interactive",
    label: "Interactive",
    description: "Work through a prompt together",
    icon: <MessagesSquare className="h-3.5 w-3.5" />,
  },
];

/**
 * Which kind of environment each choice creates, and whether its agent may
 * talk with the user while it works (its interaction mode). Everywhere else
 * the result is called a pipeline environment or a prompt environment.
 */
const BUILD_INTENT_GUIDANCE: Record<
  BuildIntent,
  { kind: string; interactive: string; detail: string }
> = {
  feature: {
    kind: "pipeline environment",
    interactive: "off",
    detail:
      "build, review, address findings, verify, rework, PR and conflict resolution run automatically, without asking you anything.",
  },
  task: {
    kind: "prompt environment",
    interactive: "off until the task is finished",
    detail:
      "the agent completes the prompt without asking you questions, then waits for you. Start review and the PR by hand or from a Coordinator.",
  },
  interactive: {
    kind: "prompt environment",
    interactive: "on",
    detail:
      "the agent can ask you questions and check decisions with you as it works. Start review and the PR by hand or from a Coordinator.",
  },
};

/**
 * The single-selection steps, in the order the pipeline runs them.
 *
 * Review is absent because it is a list rather than one decision.
 */
const SINGLE_STEPS: Array<{
  key: "build" | "reviewPreparation" | "address" | "verify" | "pr" | "resolve";
  title: string;
  description: string;
  icon: React.ReactNode;
}> = [
  {
    key: "build",
    title: "Build",
    description: "Implements the ticket.",
    icon: <Hammer className="size-4" />,
  },
  {
    key: "reviewPreparation",
    title: "Review preparation & consolidation",
    description: "Prepares the shared review package, then consolidates reviewer findings.",
    icon: <ScanSearch className="size-4" />,
  },
  {
    key: "address",
    title: "Address Findings",
    description: "Addresses the consolidated review findings.",
    icon: <ListChecks className="size-4" />,
  },
  {
    key: "verify",
    title: "Verify",
    description: "Checks the completed fix against the ticket.",
    icon: <ShieldCheck className="size-4" />,
  },
  {
    key: "pr",
    title: "Pull request",
    description: "Pushes the branch and opens the pull request.",
    icon: <GitPullRequest className="size-4" />,
  },
  {
    key: "resolve",
    title: "Resolve conflicts",
    description: "Resolves conflicts before or after the pull request opens.",
    icon: <GitMerge className="size-4" />,
  },
];

export interface FeatureBuildFieldsProps {
  intent: BuildIntent;
  onIntentChange: (intent: BuildIntent) => void;
  name: string;
  onNameChange: (value: string) => void;
  description: string;
  onDescriptionChange: (value: string) => void;
  acceptanceCriteria: string;
  onAcceptanceCriteriaChange: (value: string) => void;
  advancedOpen: boolean;
  onAdvancedOpenChange: (open: boolean) => void;
  customizeModels: boolean;
  onCustomizeModelsChange: (enabled: boolean) => void;
  models: FeatureBuildModelState;
  onModelsChange: (models: FeatureBuildModelState) => void;
  catalog: AgentModelCatalog;
  enabledPlatforms: LaunchAgent[];
  disabled?: boolean;
  /** Rendered under the intent selector when a prompt intent (task or interactive) is chosen. */
  promptFields: React.ReactNode;
  /** Image attachments rendered with the feature ticket fields. */
  featureAttachments?: React.ReactNode;
  /** "When verified", saved on the ticket this creates. */
  deliveryPolicy?: DeliveryPolicy;
  onDeliveryPolicyChange?: (policy: DeliveryPolicy) => void;
}

export function FeatureBuildFields({
  intent,
  onIntentChange,
  name,
  onNameChange,
  description,
  onDescriptionChange,
  acceptanceCriteria,
  onAcceptanceCriteriaChange,
  advancedOpen,
  onAdvancedOpenChange,
  customizeModels,
  onCustomizeModelsChange,
  models,
  onModelsChange,
  catalog,
  enabledPlatforms,
  disabled = false,
  promptFields,
  featureAttachments,
  deliveryPolicy,
  onDeliveryPolicyChange,
}: FeatureBuildFieldsProps) {
  const selectedIntent = BUILD_INTENTS.find((option) => option.value === intent)!;
  const guidance = BUILD_INTENT_GUIDANCE[intent];

  return (
    <div className="border-b border-divider">
      <div className="px-4 py-3 sm:grid sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:items-start sm:gap-4 sm:px-6">
        <Label className="mb-2 block text-sm font-medium text-muted-foreground sm:mb-0 sm:pt-1.5">
          Build
        </Label>
        <div className="min-w-0 space-y-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
            <SegmentedSelector
              value={intent}
              options={BUILD_INTENTS}
              onValueChange={onIntentChange}
              disabled={disabled}
              ariaLabel="Build intent"
            />
            <p className="text-xs text-muted-foreground">{selectedIntent.description}</p>
          </div>
          <p className="text-xs text-muted-foreground" data-testid="build-intent-guidance">
            Creates a <span className="font-medium text-foreground">{guidance.kind}</span>
            {", interactive "}
            <span className="font-medium text-foreground">{guidance.interactive}</span>
            {": "}
            {guidance.detail}
          </p>
        </div>
      </div>

      {intent === "feature" ? (
        <div className="space-y-3 border-t border-divider px-4 py-3 sm:px-6">
          <div className="space-y-1.5">
            <Label htmlFor="feature-name" className="text-sm">
              Feature name <span className="text-muted-foreground">(optional)</span>
            </Label>
            <Input
              id="feature-name"
              value={name}
              onChange={(event) => onNameChange(event.target.value)}
              placeholder="Generated from the description if left blank"
              disabled={disabled}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="feature-description" className="text-sm">
              Description
            </Label>
            <Textarea
              id="feature-description"
              value={description}
              onChange={(event) => onDescriptionChange(event.target.value)}
              placeholder="What should this feature do?"
              rows={3}
              disabled={disabled}
              className="max-h-[calc(8lh+1rem)] resize-none overflow-y-auto"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="feature-acceptance-criteria" className="text-sm">
              Acceptance criteria
            </Label>
            <Textarea
              id="feature-acceptance-criteria"
              value={acceptanceCriteria}
              onChange={(event) => onAcceptanceCriteriaChange(event.target.value)}
              placeholder="How will we know it is done?"
              rows={3}
              disabled={disabled}
              className="max-h-[calc(8lh+1rem)] resize-none overflow-y-auto"
            />
          </div>

          {featureAttachments}

          <Collapsible open={advancedOpen} onOpenChange={onAdvancedOpenChange}>
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                disabled={disabled}
                className="h-9 w-full justify-between rounded-lg border border-input bg-muted/30 px-3 hover:bg-muted/50"
              >
                <span className="flex items-center gap-2">
                  <span className="text-sm font-medium">Advanced</span>
                  <span className="text-xs font-normal text-muted-foreground">
                    {models.reviewers.length}{" "}
                    {models.reviewers.length === 1 ? "reviewer" : "reviewers"}
                  </span>
                </span>
                <ChevronDown
                  className={cn(
                    "h-4 w-4 transition-transform duration-200",
                    advancedOpen && "rotate-180",
                  )}
                />
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-3 pt-3">
              {onDeliveryPolicyChange ? (
                <DeliveryPolicySelect
                  value={deliveryPolicy}
                  onChange={onDeliveryPolicyChange}
                  disabled={disabled}
                />
              ) : null}
              <div className="flex items-center justify-between gap-4">
                <div className="space-y-0.5">
                  <Label htmlFor="customize-models" className="text-sm">
                    Customize models
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Choose a model per build step. Off uses your configured defaults.
                  </p>
                </div>
                <Switch
                  id="customize-models"
                  checked={customizeModels}
                  onCheckedChange={onCustomizeModelsChange}
                  disabled={disabled}
                />
              </div>
              {customizeModels ? (
                <FeatureBuildModelPickers
                  deliveryPolicy={deliveryPolicy}
                  models={models}
                  onModelsChange={onModelsChange}
                  catalog={catalog}
                  enabledPlatforms={enabledPlatforms}
                  disabled={disabled}
                />
              ) : null}
            </CollapsibleContent>
          </Collapsible>
        </div>
      ) : (
        <div className="border-t border-divider px-4 py-3 sm:px-6">{promptFields}</div>
      )}
    </div>
  );
}

interface ModelPickersProps {
  deliveryPolicy?: DeliveryPolicy;
  models: FeatureBuildModelState;
  onModelsChange: (models: FeatureBuildModelState) => void;
  catalog: AgentModelCatalog;
  enabledPlatforms: LaunchAgent[];
  disabled: boolean;
}

function FeatureBuildModelPickers({
  deliveryPolicy,
  models,
  onModelsChange,
  catalog,
  enabledPlatforms,
  disabled,
}: ModelPickersProps) {
  const {
    favorites,
    toggleFavorite: toggleFavoriteModel,
    reorderFavorites,
  } = useAgentModelFavorites();

  const favoriteModels = favorites.filter(({ platform }) => enabledPlatforms.includes(platform));
  const pickerModels: AgentModel[] = enabledPlatforms.flatMap((platform) =>
    modelsForAgent(catalog, platform).map((option) => toPickerModel(platform, option)),
  );

  const updateReviewers = useCallback(
    (reviewers: FeatureBuildReviewerRow[]) => onModelsChange({ ...models, reviewers }),
    [models, onModelsChange],
  );

  const canRemoveReviewer = models.reviewers.length > 1;
  const stepRows = SINGLE_STEPS.map((step) => (
    <StepRow
      key={step.key}
      title={step.title}
      description={
        step.key === "pr"
          ? DELIVERY_STEP_DESCRIPTIONS[deliveryPolicy ?? "open-pr"]
          : step.description
      }
      icon={step.icon}
      selection={models[step.key]}
      onSelectionChange={(selection) => onModelsChange({ ...models, [step.key]: selection })}
      pickerModels={pickerModels}
      enabledPlatforms={enabledPlatforms}
      catalog={catalog}
      disabled={disabled}
      favorites={favoriteModels}
      onToggleFavorite={toggleFavoriteModel}
      onReorderFavorites={reorderFavorites}
      idPrefix={`feature-build-${step.key}`}
    />
  ));

  return (
    <div role="group" aria-label="Pipeline model customization" className="space-y-3">
      {stepRows.slice(0, 2)}

      <div className="space-y-2 rounded-lg border border-border/70 bg-zinc-950/20 p-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <ScanSearch className="size-4" />
            <div>
              <div className="text-sm font-medium">Review</div>
              <div className="text-xs text-muted-foreground">
                Each reviewer reads the shared package independently.
              </div>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1"
            disabled={disabled || models.reviewers.length >= MAX_BUILD_PIPELINE_REVIEWERS}
            onClick={() =>
              updateReviewers([
                ...models.reviewers,
                featureBuildReviewerRow({ agent: models.reviewers[0]?.agent ?? "claude" }, catalog),
              ])
            }
          >
            <Plus className="size-3.5" />
            Add review
          </Button>
        </div>
        {models.reviewers.map((reviewer, index) => (
          <Fragment key={reviewer.key}>
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <ModelPicker
                  id={`feature-build-review-${index}`}
                  ariaLabel={`Review ${index + 1} agent, model and reasoning`}
                  selection={reviewer}
                  onSelectionChange={(selection) =>
                    updateReviewers(
                      models.reviewers.map((row) =>
                        row.key === reviewer.key ? { key: row.key, ...selection } : row,
                      ),
                    )
                  }
                  pickerModels={pickerModels}
                  enabledPlatforms={enabledPlatforms}
                  catalog={catalog}
                  disabled={disabled}
                  favorites={favoriteModels}
                  onToggleFavorite={toggleFavoriteModel}
                  onReorderFavorites={reorderFavorites}
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0 text-muted-foreground hover:text-failure"
                aria-label={`Remove review ${index + 1}`}
                disabled={disabled || !canRemoveReviewer}
                onClick={() =>
                  updateReviewers(models.reviewers.filter((row) => row.key !== reviewer.key))
                }
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
          </Fragment>
        ))}
      </div>

      {stepRows.slice(2)}
    </div>
  );
}

interface StepRowProps {
  title: string;
  description: string;
  icon: React.ReactNode;
  selection: FeatureBuildStepSelection;
  onSelectionChange: (selection: FeatureBuildStepSelection) => void;
  pickerModels: AgentModel[];
  enabledPlatforms: LaunchAgent[];
  catalog: AgentModelCatalog;
  disabled: boolean;
  favorites: ReturnType<typeof useAgentModelFavorites>["favorites"];
  onToggleFavorite: ReturnType<typeof useAgentModelFavorites>["toggleFavorite"];
  onReorderFavorites: ReturnType<typeof useAgentModelFavorites>["reorderFavorites"];
  idPrefix: string;
}

function StepRow({
  title,
  description,
  icon,
  selection,
  onSelectionChange,
  pickerModels,
  enabledPlatforms,
  catalog,
  disabled,
  favorites,
  onToggleFavorite,
  onReorderFavorites,
  idPrefix,
}: StepRowProps) {
  return (
    <div className="space-y-2 rounded-lg border border-border/70 bg-zinc-950/20 p-3">
      <div className="flex items-center gap-2">
        {icon}
        <div>
          <div className="text-sm font-medium">{title}</div>
          <div className="text-xs text-muted-foreground">{description}</div>
        </div>
      </div>
      <ModelPicker
        id={idPrefix}
        ariaLabel={`${title} agent, model and reasoning`}
        selection={selection}
        onSelectionChange={onSelectionChange}
        pickerModels={pickerModels}
        enabledPlatforms={enabledPlatforms}
        catalog={catalog}
        disabled={disabled}
        favorites={favorites}
        onToggleFavorite={onToggleFavorite}
        onReorderFavorites={onReorderFavorites}
      />
    </div>
  );
}

interface ModelPickerProps {
  id: string;
  ariaLabel: string;
  selection: FeatureBuildStepSelection;
  onSelectionChange: (selection: FeatureBuildStepSelection) => void;
  pickerModels: AgentModel[];
  enabledPlatforms: LaunchAgent[];
  catalog: AgentModelCatalog;
  disabled: boolean;
  favorites: ReturnType<typeof useAgentModelFavorites>["favorites"];
  onToggleFavorite: ReturnType<typeof useAgentModelFavorites>["toggleFavorite"];
  onReorderFavorites: ReturnType<typeof useAgentModelFavorites>["reorderFavorites"];
}

function ModelPicker({
  id,
  ariaLabel,
  selection,
  onSelectionChange,
  pickerModels,
  enabledPlatforms,
  catalog,
  disabled,
  favorites,
  onToggleFavorite,
  onReorderFavorites,
}: ModelPickerProps) {
  const options = modelsForAgent(catalog, selection.agent);
  const selected = options.find((option) => option.id === selection.model);
  const reasoningOptions =
    (selected?.reasoningEfforts?.length ?? 0) > 0
      ? [
          { id: "default", label: "Default" },
          ...selected!.reasoningEfforts.map((effort) => ({
            id: effort,
            label: effortLabel(effort),
          })),
        ]
      : [];
  const reasoningId = selection.reasoningEffort ?? "default";
  const speedCapable = platformOwnsSpeed(selection.agent);
  const speedAvailable = speedCapable && selected?.supportsSpeed === true;

  const selectionForModel = (agent: LaunchAgent, model: string) => {
    const effort = defaultEffortFor(agent, model, catalog);
    const previousFastMode = agent === selection.agent ? selection.fastMode : undefined;
    const fastMode = defaultFastModeFor(
      agent,
      model,
      catalog,
      typeof previousFastMode === "boolean" ? { [agent]: previousFastMode } : undefined,
    );
    return {
      agent,
      model,
      ...(effort === "default" ? {} : { reasoningEffort: effort }),
      ...(typeof fastMode === "boolean" ? { fastMode } : {}),
    };
  };

  /**
   * Moving platform re-resolves the model and reasoning level, because a model
   * id only means anything inside its own platform's catalogue: carrying one
   * across would pin a model the new harness does not have.
   */
  const selectPlatform = (platform: LaunchAgent) => {
    if (platform === selection.agent) return;
    const nextModel = firstModelFor(platform, catalog);
    onSelectionChange(selectionForModel(platform, nextModel));
  };

  return (
    <AgentModelPicker
      id={id}
      ariaLabel={ariaLabel}
      models={pickerModels}
      enabledPlatforms={enabledPlatforms}
      selectedPlatform={selection.agent}
      favorites={favorites}
      onPlatformChange={selectPlatform}
      onToggleFavorite={onToggleFavorite}
      onReorderFavorites={onReorderFavorites}
      selectedModelId={selection.model}
      selectedModelLabel={selected?.name ?? "Select model"}
      onModelChange={(modelId) => {
        onSelectionChange(selectionForModel(selection.agent, modelId));
      }}
      onModelSelect={(model) => {
        const platform = model.platform as LaunchAgent;
        onSelectionChange(selectionForModel(platform, model.id));
      }}
      reasoningOptions={reasoningOptions}
      selectedReasoningId={reasoningId}
      selectedReasoningLabel={reasoningOptions.find((option) => option.id === reasoningId)?.label}
      onReasoningChange={(effort) =>
        // Spread the row: rebuilding it from agent/model alone silently drops
        // the Fast/Normal choice made on the same picker.
        onSelectionChange({
          ...selection,
          reasoningEffort: effort === "default" ? undefined : effort,
        })
      }
      speedCapable={speedCapable}
      fastModeAvailable={speedAvailable}
      fastModeEnabled={speedAvailable ? (selection.fastMode ?? false) : false}
      onFastModeChange={
        speedAvailable ? (fastMode) => onSelectionChange({ ...selection, fastMode }) : undefined
      }
      disabled={disabled}
      className={MODAL_MODEL_PICKER_TRIGGER_CLASS_NAME}
    />
  );
}
