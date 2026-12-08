import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AlertTriangle, FilePlus2, GitPullRequest, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AgentModelPicker } from "@/components/chat/AgentModelPicker";
import { useAgentModelFavorites } from "@/hooks/useAgentModelFavorites";
import {
  defaultFastModeFor,
  defaultEffortFor,
  effortLabel,
  firstModelFor,
  modelsForAgent,
  LAUNCH_AGENT_OPTIONS,
  platformOwnsSpeed,
  toPickerModel,
  type AgentModelCatalog,
  type LaunchAgent,
} from "@/lib/agent-launch";
import type { AgentModel, AgentReasoningOption } from "@orkestrator/protocol/native-agent";
import { isSafeReviewTargetBranch } from "@orkestrator/protocol/review-workflow";

export interface AgentLaunchSelection {
  agent: LaunchAgent;
  model: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  /** Present only when the dialog let the user choose the base branch. */
  targetBranch?: string;
}

/** The workflow being launched. Every entry restyles the same picker. */
export type AgentLaunchKind = "create-pr" | "create-script" | "resolve-conflicts";

interface AgentLaunchDialogProps {
  kind?: AgentLaunchKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Agent Settings named for this action; the dialog opens on it. */
  defaultAgent: LaunchAgent;
  catalog: AgentModelCatalog;
  /** Providers the user has enabled; the picker offers no others. */
  enabledAgents: LaunchAgent[];
  preferredModels?: Partial<Record<LaunchAgent, string>>;
  preferredReasoningEfforts?: Partial<Record<LaunchAgent, string>>;
  preferredFastModes?: Partial<Record<LaunchAgent, boolean>>;
  /** Base branch the launch targets, shown so it can be verified. */
  targetBranch?: string;
  /** Lets the user replace `targetBranch`; the choice is returned on confirm. */
  editableTargetBranch?: boolean;
  /** Branch names offered while editing the target branch. */
  targetBranchSuggestions?: readonly string[];
  /**
   * The target branch is still being read (ui-performance 2006, FB-10e): the
   * dialog is shown at once, and only the branch and the confirm button wait.
   */
  targetBranchPending?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  returnFocusFallback?: () => HTMLElement | null;
  confirmDisabled?: boolean;
  /** Blocks confirmation and shows neutral busy text rather than an error. */
  busy?: boolean;
  error?: string | null;
  onConfirm: (selection: AgentLaunchSelection) => void;
}

function agentLabel(agent: LaunchAgent): string {
  return LAUNCH_AGENT_OPTIONS.find((option) => option.value === agent)?.label ?? agent;
}

/**
 * Configures the agent, model and reasoning effort for a toolbar launch.
 *
 * Shared by every workflow that launches a configured agent — `kind` restyles
 * the copy and the confirm label, nothing else. The single unified picker is
 * deliberate: provider, model and effort are one decision, and splitting them
 * across controls lets a user leave an effort selected that the newly chosen
 * model does not offer.
 */
export function AgentLaunchDialog({
  kind = "create-pr",
  open,
  onOpenChange,
  defaultAgent,
  catalog,
  enabledAgents,
  preferredModels,
  preferredReasoningEfforts,
  preferredFastModes,
  targetBranch,
  editableTargetBranch = false,
  targetBranchSuggestions = [],
  targetBranchPending = false,
  returnFocusRef,
  returnFocusFallback,
  confirmDisabled = false,
  busy = false,
  error,
  onConfirm,
}: AgentLaunchDialogProps) {
  const { favorites, toggleFavorite, reorderFavorites } = useAgentModelFavorites();
  const [selection, setSelection] = useState<Omit<AgentLaunchSelection, "targetBranch">>();
  const [branch, setBranch] = useState(targetBranch ?? "");
  const wasOpenRef = useRef(false);

  // Reopening resets the form. While it is open, the picker follows catalogue
  // defaults until the user changes a picker field; branch edits are independent.
  useLayoutEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!justOpened) return;
    setSelection(undefined);
    setBranch(targetBranch ?? "");
  }, [open, targetBranch]);
  // The branch read finished after the dialog opened: show what it found. The
  // field was disabled meanwhile, so there is no edit to keep.
  const branchWasPendingRef = useRef(targetBranchPending);
  useLayoutEffect(() => {
    const settled = branchWasPendingRef.current && !targetBranchPending;
    branchWasPendingRef.current = targetBranchPending;
    if (settled && open) setBranch(targetBranch ?? "");
  }, [open, targetBranch, targetBranchPending]);

  const agent = selection?.agent ?? defaultAgent;
  const model = selection?.model ?? firstModelFor(agent, catalog, preferredModels);
  const reasoningEffort = selection
    ? (selection.reasoningEffort ?? "default")
    : defaultEffortFor(agent, model, catalog, preferredReasoningEfforts);
  const fastMode = selection
    ? selection.fastMode
    : defaultFastModeFor(agent, model, catalog, preferredFastModes);

  const chosenBranch = editableTargetBranch ? branch.trim() : targetBranch;
  // The branch is interpolated into the agent's prompt and shell commands.
  const branchValid = !editableTargetBranch || isSafeReviewTargetBranch(chosenBranch);

  const models = modelsForAgent(catalog, agent);
  const selectedModel = models.find((option) => option.id === model) ?? models[0];
  // Stable identity: the `?? []` fallback otherwise re-created the array every
  // render, defeating the reasoningOptions memo below.
  const reasoningEfforts = useMemo(
    () => selectedModel?.reasoningEfforts ?? [],
    [selectedModel?.reasoningEfforts],
  );
  const effortAvailable = reasoningEfforts.length > 0;
  const effectiveEffort =
    effortAvailable && (reasoningEffort === "default" || reasoningEfforts.includes(reasoningEffort))
      ? reasoningEffort
      : "default";

  const pickerModels = useMemo<AgentModel[]>(
    () =>
      enabledAgents.flatMap((platform) =>
        modelsForAgent(catalog, platform).map((option) => toPickerModel(platform, option)),
      ),
    [catalog, enabledAgents],
  );
  const reasoningOptions = useMemo<AgentReasoningOption[]>(
    () =>
      effortAvailable
        ? [
            { id: "default", label: "Default" },
            ...reasoningEfforts.map((effort) => ({ id: effort, label: effortLabel(effort) })),
          ]
        : [],
    [effortAvailable, reasoningEfforts],
  );
  const speedCapable = platformOwnsSpeed(agent);
  const speedAvailable = speedCapable && selectedModel?.supportsSpeed === true;

  // Model and provider move together: applying them separately would validate
  // the new model id against the previously selected provider's catalog.
  const selectAgentModel = (nextModel: AgentModel) => {
    const previousFastMode = nextModel.platform === agent ? fastMode : undefined;
    setSelection({
      agent: nextModel.platform,
      model: nextModel.id,
      reasoningEffort: defaultEffortFor(
        nextModel.platform,
        nextModel.id,
        catalog,
        preferredReasoningEfforts,
      ),
      fastMode: defaultFastModeFor(nextModel.platform, nextModel.id, catalog, {
        ...preferredFastModes,
        ...(typeof previousFastMode === "boolean"
          ? { [nextModel.platform]: previousFastMode }
          : {}),
      }),
    });
  };

  const selectAgent = (nextAgent: LaunchAgent) => {
    if (nextAgent === agent) return;
    const nextModel = firstModelFor(nextAgent, catalog, preferredModels);
    setSelection({
      agent: nextAgent,
      model: nextModel,
      reasoningEffort: defaultEffortFor(nextAgent, nextModel, catalog, preferredReasoningEfforts),
      fastMode: defaultFastModeFor(nextAgent, nextModel, catalog, preferredFastModes),
    });
  };

  const isResolve = kind === "resolve-conflicts";
  const isScript = kind === "create-script";
  const summary = [
    agentLabel(agent),
    selectedModel?.name ?? model,
    effectiveEffort === "default" ? "default effort" : `${effectiveEffort} effort`,
    ...(isScript || targetBranchPending
      ? []
      : [`${isResolve ? "against" : "into"} ${chosenBranch}`]),
  ].join(" · ");
  const pickerId = isScript
    ? "create-run-script-model"
    : isResolve
      ? "resolve-conflicts-model"
      : "create-pr-model";
  const confirmLabel = isScript
    ? "Create run script"
    : isResolve
      ? "Resolve conflicts"
      : "Create pull request";

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        // A launch already in flight must keep this surface mounted: the
        // parent reports refusal here, and dismissing would swallow it.
        if (!busy) onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        className="flex flex-col gap-0 overflow-hidden p-0 [--modal-max-width:34rem] sm:p-0"
        onCloseAutoFocus={(event) => {
          const primaryTarget = returnFocusRef?.current;
          const focusTarget =
            returnFocusFallback?.() ?? (primaryTarget?.isConnected ? primaryTarget : null);
          if (!focusTarget) return;
          event.preventDefault();
          focusTarget.focus();
        }}
      >
        <DialogHeader className="m-0 shrink-0 border-b border-divider bg-background px-5 pb-4 pt-5 sm:m-0 sm:px-6">
          <DialogTitle className="flex items-center gap-2 text-base">
            <span className="grid size-8 shrink-0 place-items-center rounded-full border border-cyan-400/25 bg-cyan-500/10 text-cyan-300">
              {isScript ? (
                <FilePlus2 className="size-4" />
              ) : isResolve ? (
                <AlertTriangle className="size-4" />
              ) : (
                <GitPullRequest className="size-4" />
              )}
            </span>
            {isScript
              ? "Configure run script"
              : isResolve
                ? "Configure conflict resolution"
                : "Configure pull request"}
          </DialogTitle>
          <DialogDescription>
            {isScript ? (
              <>
                Launch an agent to create or update the run commands in{" "}
                <span className="text-zinc-300">orkestrator-ai.json</span> for this workspace.
              </>
            ) : isResolve ? (
              <>
                Launch an agent to resolve this pull request&apos;s merge conflicts against{" "}
                <span className="text-zinc-300">
                  {targetBranchPending ? "the target branch" : targetBranch}
                </span>
                , then commit and push the result.
              </>
            ) : (
              <>
                Launch an agent that commits the work, pushes the branch, and opens a pull request
                against{" "}
                <span className="text-zinc-300">
                  {targetBranchPending ? "the target branch" : chosenBranch}
                </span>
                .
              </>
            )}
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || confirmDisabled || targetBranchPending || !branchValid) return;
            onConfirm({
              agent,
              model: selectedModel?.id ?? model,
              reasoningEffort: effectiveEffort === "default" ? undefined : effectiveEffort,
              fastMode: speedAvailable ? fastMode : undefined,
              ...(editableTargetBranch ? { targetBranch: chosenBranch } : {}),
            });
          }}
        >
          {/*
            `display: contents` rather than a flex column: a rendered fieldset
            wraps its children in an anonymous content box that sizes to
            content, so a `flex-1 min-h-0` child resolves against that box
            instead of the fieldset's own constrained height and the scroll
            region grows until it pushes the footer out of the dialog. Removing
            the box makes the region and footer direct children of the form.
            `disabled` still propagates — that is a DOM rule, not a layout one.
          */}
          <fieldset disabled={busy} className="contents">
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 sm:px-6">
              <Label
                htmlFor={pickerId}
                className="mb-2 block text-xs font-medium uppercase tracking-[0.14em] text-zinc-400"
              >
                Agent, model and reasoning
              </Label>
              <AgentModelPicker
                id={pickerId}
                ariaLabel="Agent, model and reasoning"
                models={pickerModels}
                enabledPlatforms={enabledAgents}
                selectedPlatform={agent}
                favorites={favorites}
                onPlatformChange={selectAgent}
                onToggleFavorite={toggleFavorite}
                onReorderFavorites={reorderFavorites}
                selectedModelId={selectedModel?.id ?? model}
                selectedModelLabel={selectedModel?.name ?? "Choose a model"}
                onModelChange={(nextModelId) =>
                  selectAgentModel({ platform: agent, id: nextModelId, label: nextModelId })
                }
                onModelSelect={selectAgentModel}
                reasoningOptions={reasoningOptions}
                selectedReasoningId={effectiveEffort}
                selectedReasoningLabel={
                  reasoningOptions.find((option) => option.id === effectiveEffort)?.label
                }
                onReasoningChange={(reasoningEffort) =>
                  setSelection({
                    agent,
                    model: selectedModel?.id ?? model,
                    reasoningEffort,
                    fastMode,
                  })
                }
                speedCapable={speedCapable}
                fastModeAvailable={speedAvailable}
                fastModeEnabled={speedAvailable ? (fastMode ?? false) : false}
                onFastModeChange={
                  speedAvailable
                    ? (fastMode) =>
                        setSelection({
                          agent,
                          model: selectedModel?.id ?? model,
                          reasoningEffort,
                          fastMode,
                        })
                    : undefined
                }
                title="Choose agent, model, and reasoning"
                className="min-h-11 w-full max-w-none justify-start border border-zinc-700/80 bg-zinc-900 py-2.5 text-sm text-zinc-100 md:max-w-none md:flex-1"
              />
              {!effortAvailable && (
                <p className="mt-1.5 text-xs text-zinc-500">
                  This model uses its default reasoning setting.
                </p>
              )}

              {editableTargetBranch && (
                <>
                  <Label
                    htmlFor={`${pickerId}-target-branch`}
                    className="mb-2 mt-5 block text-xs font-medium uppercase tracking-[0.14em] text-zinc-400"
                  >
                    Target branch
                  </Label>
                  <Input
                    id={`${pickerId}-target-branch`}
                    value={branch}
                    list={`${pickerId}-target-branches`}
                    spellCheck={false}
                    autoComplete="off"
                    autoCapitalize="none"
                    placeholder={targetBranchPending ? "Reading project settings…" : targetBranch}
                    disabled={targetBranchPending}
                    aria-busy={targetBranchPending || undefined}
                    aria-invalid={!targetBranchPending && !branchValid}
                    onChange={(event) => setBranch(event.target.value)}
                  />
                  <datalist id={`${pickerId}-target-branches`}>
                    {targetBranchSuggestions.map((suggestion) => (
                      <option key={suggestion} value={suggestion} />
                    ))}
                  </datalist>
                  {!targetBranchPending && !branchValid && (
                    <p className="mt-1.5 text-xs text-failure">Enter a valid branch name.</p>
                  )}
                </>
              )}

              <div className="mt-5 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs text-zinc-400">
                <span className="text-zinc-500">Launch:</span> {summary}
              </div>
              {/* A launch in flight is progress, not a fault: reporting it through
                the destructive alert would tell the user their own successful
                submission had failed for as long as the launch took. */}
              {busy ? (
                <p
                  role="status"
                  className="mt-3 flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs text-zinc-400"
                >
                  <Loader2 className="size-3.5 animate-spin" />
                  Launching…
                </p>
              ) : error ? (
                <p
                  role="alert"
                  className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-failure"
                >
                  {error}
                </p>
              ) : null}
            </div>

            <DialogFooter className="m-0 shrink-0 flex-row justify-end border-t border-divider px-5 py-4 sm:m-0 sm:px-6">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={confirmDisabled || busy || targetBranchPending || !branchValid}
              >
                {confirmLabel}
              </Button>
            </DialogFooter>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
