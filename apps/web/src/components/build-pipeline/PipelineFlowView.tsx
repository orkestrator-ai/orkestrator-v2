import { AutoPipelineBuildNotes } from "../review/AutoPipelineBuildNotes";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  ClipboardCheck,
  ExternalLink,
  GitPullRequest,
  History,
  PackageCheck,
  PanelTopClose,
  PanelTopOpen,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  SkipForward,
  Square,
  type LucideIcon,
} from "lucide-react";
import {
  isActiveBuildPhase,
  isSupersededPipelineSession,
  pipelineDeliverySummary,
  pipelineReachedPullRequestStage,
  testsRunAfterFixes,
} from "@orkestrator/protocol/build-pipeline";
import { DELIVERY_POLICY_LABELS } from "@orkestrator/protocol/ticket-sections";
import { countText, recordedTestRuns, testRunCount } from "@orkestrator/protocol/test-results";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { pipelineRestartSlot } from "@orkestrator/protocol/build-pipeline-restart-selection";
import { useBuildPipelineStore, type BuildPipeline } from "@/stores/buildPipelineStore";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import {
  flowAttemptKey,
  flowGraphViewKey,
  useFlowGraphViewStore,
} from "@/stores/flowGraphViewStore";
import { useFlowReaderStore } from "@/stores/flowReaderStore";
import { pipelineFlowViewKey } from "./pipeline-flow-pin";
import { useOptionalTerminalContext, type CreateTabOptions } from "@/contexts/TerminalContext";
import { useReviewModelCatalog } from "@/hooks/useBuildLaunchOptions";
import {
  FlowOverviewScroll,
  useFlowClock,
  useFlowExpansionScroll,
} from "@/components/flow-graph/FlowOverview";
import { useRuntimeClockNow, type RuntimeClock } from "@/lib/review/runtime-clock";
import { usePullRequest } from "@/hooks/usePullRequest";
import { resolveCatalogModelLabel } from "@/lib/chat/model-label";
import { modelsForAgent } from "@/lib/agent-launch";
import { formatElapsedWithHours } from "@/lib/format-elapsed";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { FloatingNotice, FloatingNoticeLayer } from "@/components/ui/floating-notice";
import { ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { FlowNodeModel } from "@/components/flow-graph/FlowGraph";
import { FlowInspectorHeader, FlowInspectorPanel } from "@/components/flow-graph/FlowInspector";
import { useShowInspector } from "@/components/flow-graph/use-show-inspector";
import { defaultFlowSelection } from "@/components/flow-graph/flow-graph-model";
import { reviewerStatusNote } from "@/components/review/multi-review-steps";
import { ReviewValidationStatus } from "@/components/review/ReviewValidationStatus";
import { ReviewerStartFailureNotice } from "@/components/review/ReviewerStartFailureNotice";
import { reviewerProvisionalSummary } from "@/components/review/multi-review-steps";
import { WorkflowResultStatus } from "@/components/review/WorkflowResultStatus";
import {
  buildErrorLabel,
  pipelineFlowModel,
  pipelinePackageRestartStageId,
  pipelineReviewPassNodes,
  pipelineReviewerStartFailures,
  pipelineRestartableReviewerId,
  pipelineReviewWorktreeChanged,
  pipelineSkipAction,
  pipelineStoppableReviewerId,
  testStepNodeId,
  type PipelineFlowModel,
  type PipelineFlowNode,
} from "./pipeline-flow";
import { PipelineFlowGraph, pipelineNodeView, ranNoTests } from "./PipelineFlowGraph";
import { PipelineNotesView } from "./PipelineNotesView";
import { PipelinePullRequestView, usePipelinePullRequest } from "./PipelinePullRequestView";
import { PipelineSessionTranscript, pipelineAcceptsMessages } from "./PipelineSessionTranscript";
import { PipelineTicketView } from "./PipelineTicketView";
import { PipelineTestStep, type AcceptTest } from "./PipelineTestStep";
import { laterStepTitle, stoppedAtTestStep } from "./pipeline-test-step";
import { PipelineAddressFindingsReport } from "./PipelineAddressFindingsReport";
import { usePipelineCodeRewind } from "./PipelineCodeRewindDialog";
import { usePipelineRestartIn } from "./PipelineRestartInDialog";
import type { PipelineControls } from "./usePipelineControls";

/** One thing a node lets the user do, in its context menu and its inspector. */
export interface PipelineNodeAction {
  key: string;
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
  retry?: () => Promise<string | null>;
  disabled?: boolean;
  /** Pipeline-wide controls sit after the node's own actions. */
  pipelineWide?: boolean;
}

/** A tab attached to a pipeline stage's own provider session. */
export function pipelineSessionTabOptions(
  pipeline: Pick<BuildPipeline, "id">,
  node: Pick<PipelineFlowNode, "title" | "session">,
): CreateTabOptions | null {
  const session = node.session;
  if (!session?.sdkSessionId) return null;
  return {
    tabId: `build-pipeline-session:${pipeline.id}:${session.sessionKey}`,
    activateExistingTab: true,
    agentLaunchMode: "native",
    resumeSessionId: session.sdkSessionId,
    displayTitle: `Pipeline · ${node.title}`,
    isReviewTab: session.phase === "review",
    hideStructuredOutput: true,
    initialAgentModel: session.model,
    initialReasoningEffort: session.reasoningEffort,
    initialConversationMode: "build",
    // The pipeline owns this session. Seeding a fresh one in its place would
    // show an empty tab that looks like the pipeline's work.
    requireExistingResumeSession: true,
  };
}

/** A pipeline narrowed to one review pass: its preparation, reviewers and consolidation. */
export function reviewPassModel(model: PipelineFlowModel, passKey: string): PipelineFlowModel {
  const nodes = pipelineReviewPassNodes(model, passKey);
  const ids = new Set(nodes.map((node) => node.id));
  return {
    nodes,
    columns: model.columns
      .map((column) => ({ ...column, nodeIds: column.nodeIds.filter((id) => ids.has(id)) }))
      .filter((column) => column.nodeIds.length > 0),
    edges: model.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to)),
  };
}

export interface PipelineFlowViewProps {
  pipeline: BuildPipeline;
  environmentId: string;
  isActive: boolean;
  ownsGlobalShortcuts: boolean;
  controls: PipelineControls;
  /** The node the user picked; null follows the pipeline. */
  pinnedId: string | null;
  onPin: (id: string | null) => void;
  /** Shows one review pass only (a review opened on its own). */
  passKey?: string;
  /** Forces a layout; otherwise the measured width decides. */
  layout?: "graph" | "stacked";
  /** Rendered above the graph, e.g. the tab's banners. */
  notices?: ReactNode;
  /** The error already rendered in this view's notices, to avoid repeating it. */
  visibleError?: string;
  /**
   * Where the tab header takes the step count and elapsed time and the graph
   * toggle. Omitted, both render inline above the graph. A slot is null until
   * it has mounted.
   */
  headerSlots?: { progress: HTMLElement | null; graphToggle: HTMLElement | null };
}

/**
 * The pipeline as a left-to-right flow graph with an inspector below it.
 *
 * The graph is a projection of the pipeline record; selection, zoom, pan and
 * whether the graph is collapsed are view state and never reach the record.
 * A node opens in the inspector on a click, and its session, or the Notes
 * step's notes, opens in a tab of its own on a double click.
 */
export function PipelineFlowView({
  pipeline,
  environmentId,
  isActive,
  ownsGlobalShortcuts,
  controls,
  pinnedId,
  onPin,
  passKey,
  layout,
  notices,
  visibleError,
  headerSlots,
}: PipelineFlowViewProps) {
  const panelId = `${useId()}inspector`;
  const graphId = `${panelId}-graph`;
  const [tabRoot, setTabRoot] = useState<HTMLDivElement | null>(null);
  const createTab = useOptionalTerminalContext()?.createTab;
  const containerId =
    useEnvironmentStore((state) => state.getEnvironmentById(environmentId)?.containerId) ??
    undefined;
  const setViewedSessionId = useBuildPipelineStore((state) => state.setViewedSessionId);
  const modelCatalog = useReviewModelCatalog(pipeline.projectId, true);
  const pullRequest = usePipelinePullRequest(environmentId);
  const { viewPR } = usePullRequest({ environmentId });
  const viewKey = pipelineFlowViewKey(pipeline.id, passKey);
  // View state is remembered per node: pipeline ids are only unique on theirs.
  const viewNodeId = useScopesWithCommandFallback().scope.nodeId;
  const collapsedKey = flowGraphViewKey(viewNodeId, viewKey);
  const attemptsKey = flowGraphViewKey(viewNodeId, pipeline.id);
  const collapsed = useFlowGraphViewStore((state) => state.collapsed.has(collapsedKey));
  const setCollapsed = useFlowGraphViewStore((state) => state.setCollapsed);
  const expandedAttemptKeys = useFlowGraphViewStore((state) => state.expandedAttempts);
  const setAttemptExpanded = useFlowGraphViewStore((state) => state.setAttemptExpanded);
  // Which tab each step shows survives a reload, like the pinned step.
  const inspectorTab = useFlowReaderStore((state) => state.entries[collapsedKey]?.inspectorTabs);
  const setInspectorTab = useFlowReaderStore((state) => state.setInspectorTab);

  // Previous attempts the reader expanded; the rest stay one node each.
  const expandedAttempts = useMemo(
    () =>
      new Set(
        [
          ...pipeline.sessions.flatMap((session) =>
            session.supersededBy ? [session.supersededBy] : [],
          ),
          ...(pipeline.rewinds ?? []).map((rewind) => rewind.id),
        ].filter((id) => expandedAttemptKeys.has(flowAttemptKey(attemptsKey, id))),
      ),
    [attemptsKey, expandedAttemptKeys, pipeline.sessions, pipeline.rewinds],
  );
  const fullModel = useMemo(
    () => pipelineFlowModel(pipeline, pullRequest, { expandedAttempts }),
    [pipeline, pullRequest, expandedAttempts],
  );
  const model = useMemo(
    () => (passKey ? reviewPassModel(fullModel, passKey) : fullModel),
    [fullModel, passKey],
  );

  const clock = useFlowClock(isActive && model.nodes.some((node) => node.state === "running"));
  const now = clock.getNow();

  // The running step, else the last step reached; a node the user picked
  // wins while it exists. Notes counts as reached only once the run completes,
  // so a finished run lands on it and an unfinished one never does.
  const columnOf = new Map<string, number>();
  model.columns.forEach((column, index) => {
    for (const id of column.nodeIds) columnOf.set(id, index);
  });
  const pendingRetry =
    pipeline.phase === "reviewing" && !model.nodes.some((node) => node.state === "running")
      ? model.nodes.find((node) => node.reviewer?.status === "pending" && node.earlierAttempts)
      : undefined;
  // The newest Test step: where a build that stopped on its tests opens, and
  // where Notes leads.
  const testNodeId = testStepNodeId(model);
  const followed =
    pendingRetry?.id ??
    (stoppedAtTestStep(pipeline) ? testNodeId : undefined) ??
    defaultFlowSelection(
      model.nodes
        .filter((node) => !node.session?.superseded && !node.superseded)
        .map((node) => ({
          id: node.id,
          state: node.placeholder ? "not-started" : node.state,
          stage: columnOf.get(node.id) ?? 0,
          activityAt: node.activityAt,
        })),
    ) ??
    model.nodes[0]?.id;
  const selected =
    model.nodes.find((node) => node.id === pinnedId) ??
    model.nodes.find((node) => node.id === followed) ??
    model.nodes[0];
  // The step the view arrives at on its own: Notes once the build is over, or
  // the Test step it stopped on. This view survives graph collapse. A tab reopen still starts a new arrival.
  const arrivesAtTests =
    stoppedAtTestStep(pipeline) && selected !== undefined && selected.id === testNodeId;
  const arrives = (selected?.kind === "notes" || arrivesAtTests) && selected?.id !== pinnedId;
  const [landedViewKey, setLandedViewKey] = useState<string | null>(null);
  if (landedViewKey !== null && (!arrives || landedViewKey !== viewKey)) {
    setLandedViewKey(null);
  }
  const showInspector = useShowInspector(panelId);
  /** Selects a step; the Test step's results come into view with it on a phone. */
  const select = (id: string) => {
    onPin(id);
    if (model.nodes.find((node) => node.id === id)?.testStep) showInspector();
  };
  const { graphContainerRef, rememberScroll } = useFlowExpansionScroll(collapsed, collapsedKey);
  const selectedSessionId = selected?.session?.sdkSessionId ?? null;
  // The shell's info pane reads which stage session is on screen.
  useEffect(() => {
    if (isActive && ownsGlobalShortcuts) setViewedSessionId(pipeline.id, selectedSessionId);
  }, [isActive, ownsGlobalShortcuts, pipeline.id, selectedSessionId, setViewedSessionId]);

  const modelLabel = (agent: string, model: string | undefined) =>
    model
      ? isAgentPlatform(agent)
        ? resolveCatalogModelLabel(model, modelsForAgent(modelCatalog, agent))
        : model
      : "Provider default";

  const active = isActiveBuildPhase(pipeline.phase);
  const paused = pipeline.phase === "paused";
  // A superseded session is history even while the index still names it.
  const indexedSession = pipeline.sessions[pipeline.currentSessionIndex];
  const currentSession = isSupersededPipelineSession(indexedSession) ? undefined : indexedSession;
  const interactionFailure =
    pipeline.phase === "failed" && pipeline.failureContext?.kind === "interactive-request";
  const canRetryStage =
    pipeline.phase === "failed" && Boolean(pipeline.failureContext) && !interactionFailure;
  const retryReviewPhase = paused
    ? pipeline.pausedFromPhase
    : pipeline.phase === "failed"
      ? pipeline.failureContext?.phase
      : pipeline.phase;
  const canRetryReviewer =
    retryReviewPhase === "reviewing" &&
    !interactionFailure &&
    Boolean(pipeline.reviewFanout) &&
    !pipeline.reviewFanout?.report;
  const shipped = pipelineReachedPullRequestStage(pipeline);
  const testsLast = testsRunAfterFixes(pipeline);

  const openSession = (node: PipelineFlowNode) => {
    const options = pipelineSessionTabOptions(pipeline, node);
    if (!options || !createTab || !node.session) return;
    createTab(node.session.agent ?? pipeline.agentType, options);
  };
  const openNotes = () => {
    if (!createTab) return;
    createTab("key-information", {
      keyInformation: { environmentId, pipelineId: pipeline.id, view: "notes" },
    });
  };
  const openReview = (key: string) => {
    if (!createTab) return;
    createTab("multi-review", {
      multiReviewId: pipeline.id,
      multiReviewPipelinePass: key,
      displayTitle: `Review · ${pipeline.taskTitle}`,
    });
  };

  const codeRewind = usePipelineCodeRewind(pipeline.id, controls.rewindCode, controls.pending);
  const restartIn = usePipelineRestartIn(
    modelCatalog,
    controls.restartStageIn,
    controls.pending,
    pipeline.agentType,
  );

  const toggleAttempt = (attemptId: string, expanded: boolean) =>
    setAttemptExpanded(attemptsKey, attemptId, expanded);
  /** Selects a step of a previous attempt, expanding the attempt to show it. */
  const showAttemptStep = (attemptId: string, sessionKey: string) => {
    toggleAttempt(attemptId, true);
    onPin(sessionKey);
  };

  const actionsFor = (node: PipelineFlowNode): PipelineNodeAction[] => {
    const actions: PipelineNodeAction[] = [];
    const disabled = controls.pending;
    if (node.kind === "attempt" && node.attemptId) {
      const attemptId = node.attemptId;
      actions.push(
        node.attemptExpanded
          ? {
              key: "collapse-attempt",
              label: "Hide steps",
              icon: ChevronsDownUp,
              onSelect: () => toggleAttempt(attemptId, false),
            }
          : {
              key: "expand-attempt",
              label: "Show steps",
              icon: ChevronsUpDown,
              onSelect: () => toggleAttempt(attemptId, true),
            },
      );
    }
    if (node.session && createTab) {
      actions.push({
        key: "open",
        label: node.kind === "fix" && !testsLast ? "Open rework session" : "Open session",
        icon: ExternalLink,
        onSelect: () => openSession(node),
      });
    }
    if (node.kind === "notes" && createTab) {
      actions.push({
        key: "open-notes",
        label: "Open notes in a tab",
        icon: ExternalLink,
        onSelect: openNotes,
      });
    }
    if (node.passKey && !passKey && createTab && !node.placeholder) {
      actions.push({
        key: "open-review",
        label: "Open review as Multi Review",
        icon: ClipboardCheck,
        onSelect: () => openReview(node.passKey!),
      });
    }
    if (node.superseded) {
      // History: readable, never retried or restarted from.
    } else if (canRetryReviewer && node.reviewer?.status === "failed" && node.state === "failed") {
      actions.push({
        key: "retry-reviewer",
        label: "Retry reviewer",
        icon: RefreshCw,
        disabled,
        onSelect: () => void controls.retryReviewer(node.reviewer!.id),
        retry: () => controls.retryReviewer(node.reviewer!.id),
      });
    } else if (
      canRetryStage &&
      !node.validationRun &&
      node.state === "failed" &&
      !node.reviewer &&
      (!node.session || node.session === currentSession || node.kind === "consolidation")
    ) {
      actions.push({
        key: "retry-stage",
        label: "Retry failed step",
        icon: RefreshCw,
        disabled,
        onSelect: () => void controls.retryStage(),
        retry: controls.retryStage,
      });
    }
    const stoppableReviewer = pipelineStoppableReviewerId(pipeline, node);
    if (stoppableReviewer) {
      actions.push({
        key: "stop-reviewer",
        label: "Stop reviewer",
        icon: Square,
        disabled,
        onSelect: () => controls.stopReviewer(stoppableReviewer),
      });
    }
    const restartableReviewer = pipelineRestartableReviewerId(pipeline, node);
    if (restartableReviewer) {
      actions.push({
        key: "restart-reviewer",
        label: "Restart reviewer",
        icon: RefreshCw,
        disabled,
        onSelect: () => controls.restartReviewer(restartableReviewer),
      });
    }
    if (node.session && !node.placeholder && !node.superseded) {
      actions.push({
        key: "restart",
        label: "Restart from here",
        icon: RotateCcw,
        disabled,
        onSelect: () => controls.restartStage(node.session!.sdkSessionId),
      });
      if (pipelineRestartSlot(pipeline, node.session)) {
        const session = node.session;
        actions.push({
          key: "restart-in",
          label: "Restart in…",
          icon: RotateCcw,
          disabled,
          onSelect: () => restartIn.open(session, node.title),
        });
      }
    } else if (
      node.hasValidation &&
      !node.session &&
      !node.superseded &&
      pipeline.validationRun &&
      node.id === `validation:${pipeline.validationRun.id}`
    ) {
      actions.push({
        key: "restart",
        label: testsLast ? "Restart tests" : "Restart validation",
        icon: RotateCcw,
        disabled,
        onSelect: () => controls.restartStage(node.id),
      });
    }
    const packageRestart = pipelinePackageRestartStageId(pipeline, node);
    if (packageRestart) {
      actions.push({
        key: "restart-package",
        label: "Prepare package again",
        icon: PackageCheck,
        disabled,
        onSelect: () => controls.restartStage(packageRestart),
      });
    }
    if (node.session?.headAtStart && !node.placeholder && !node.superseded) {
      const stageId = node.session.sessionKey;
      actions.push({
        key: "rewind-code",
        label: "Rewind code to here…",
        icon: History,
        disabled,
        onSelect: () => codeRewind.open(stageId, node.title),
      });
    }
    const skip = pipelineSkipAction(pipeline, node);
    if (skip) {
      actions.push({
        key: "skip",
        label: skip.label,
        icon: SkipForward,
        disabled,
        onSelect: () => controls.skipStage(skip.stageId),
      });
    }
    if (node.kind === "pr" && pullRequest && shipped) {
      actions.push({
        key: "view-pr",
        label: "View PR",
        icon: GitPullRequest,
        onSelect: () => void viewPR(),
      });
    }
    if (active) {
      actions.push({
        key: "pause",
        label: "Pause pipeline",
        icon: Pause,
        disabled,
        pipelineWide: true,
        onSelect: controls.pause,
      });
    }
    if (paused) {
      actions.push({
        key: "resume",
        label: "Resume pipeline",
        icon: Play,
        disabled,
        pipelineWide: true,
        onSelect: controls.resume,
      });
    }
    if (active || paused) {
      actions.push({
        key: "cancel",
        label: "Cancel pipeline",
        icon: Square,
        disabled,
        pipelineWide: true,
        onSelect: controls.cancel,
      });
    }
    return actions;
  };

  const contextMenuFor = (actions: PipelineNodeAction[]) => {
    const own = actions.filter((action) => !action.pipelineWide);
    const wide = actions.filter((action) => action.pipelineWide);
    const item = (action: PipelineNodeAction) => (
      <ContextMenuItem key={action.key} disabled={action.disabled} onSelect={action.onSelect}>
        <action.icon />
        {action.label}
      </ContextMenuItem>
    );
    if (own.length === 0 && wide.length === 0) {
      return <ContextMenuItem disabled>No actions</ContextMenuItem>;
    }
    return (
      <>
        {own.map(item)}
        {own.length > 0 && wide.length > 0 ? <ContextMenuSeparator /> : null}
        {wide.map(item)}
      </>
    );
  };

  if (!selected) return null;
  let selectedActions: PipelineNodeAction[] = [];
  const views = new Map<string, FlowNodeModel>();
  for (const node of collapsed ? [selected] : model.nodes) {
    const actions = actionsFor(node);
    if (node === selected) selectedActions = actions;
    const canOpen =
      Boolean(node.session && createTab) ||
      (node.kind === "pr" && Boolean(pullRequest && shipped)) ||
      (node.kind === "notes" && Boolean(createTab));
    const view = pipelineNodeView({
      node,
      pipeline,
      pullRequest,
      now,
      modelLabel,
      canOpen,
      onOpen: () => {
        if (node.kind === "pr") void viewPR();
        else if (node.kind === "notes") openNotes();
        else openSession(node);
      },
      contextMenu: collapsed ? null : contextMenuFor(actions),
    });
    if (
      active &&
      pipeline.stallWarning &&
      node.session?.sdkSessionId === pipeline.stallWarning.sessionId
    ) {
      view.stalled = true;
    }
    views.set(node.id, view);
  }

  const startFailures = pipelineReviewerStartFailures(model);

  // The live run's steps; a previous attempt is history.
  const liveNodes = model.nodes.filter((node) => !node.superseded);
  const reached = liveNodes.filter((node) => !node.placeholder && node.state !== "not-started");
  const summary = `${reached.length} of ${liveNodes.length} steps`;
  const startMs = Date.parse(pipeline.createdAt);
  const endMs = Math.max(
    ...model.nodes.flatMap((node) =>
      node.completedAt && Number.isFinite(Date.parse(node.completedAt))
        ? [Date.parse(node.completedAt)]
        : [],
    ),
  );
  const selectedView = views.get(selected.id)!;
  // The Tests view's own "Stop tests and continue" is the same skip.
  const skipValidation = selectedActions.find(
    (action) => action.key === "skip" && selected.hasValidation,
  );
  const validationStop = skipValidation
    ? {
        onStop: skipValidation.onSelect,
        stopping:
          controls.pending || pipeline.skippedValidationRunId === pipeline.validationRun?.id,
      }
    : {};
  const composer =
    selected.session !== undefined &&
    selected.session === currentSession &&
    pipelineAcceptsMessages(pipeline);
  const showTranscript = selected.session !== undefined && !selected.placeholder;
  // A step that failed for want of a login is retried from its sign-in card,
  // with the same control its context menu offers.
  const selectedRetry = selectedActions.find(
    (action) => action.key === "retry-stage" || action.key === "retry-reviewer",
  );
  const retryAfterSignIn = selectedRetry?.retry
    ? { label: selectedRetry.label, disabled: selectedRetry.disabled, run: selectedRetry.retry }
    : undefined;
  const graphToggleProps = {
    type: "button",
    "aria-expanded": !collapsed,
    "aria-controls": graphId,
    onClick: () => {
      rememberScroll();
      setCollapsed(collapsedKey, !collapsed);
    },
  } as const;
  const progress = (
    <span
      data-testid="pipeline-progress"
      className="truncate text-[11px] text-muted-foreground tabular-nums"
    >
      {summary}
      <PipelineElapsed clock={clock} startMs={startMs} endMs={endMs} active={active} />
    </span>
  );

  return (
    <div ref={setTabRoot} className="relative flex min-h-0 flex-1 flex-col">
      {/* Below the overview's own header row when it has one, so its controls stay reachable. */}
      <FloatingNoticeLayer anchorClassName={headerSlots ? "top-3 right-3" : "top-12 right-3"}>
        <FlowOverviewScroll
          clock={clock}
          testId="pipeline-flow-scroll"
          viewKey={collapsedKey}
          mode={collapsed ? "collapsed" : "expanded"}
        >
          <div className="@container flex min-h-full flex-col">
            {notices}
            {pipelineReviewWorktreeChanged(pipeline) ? (
              <FloatingNotice
                tone="warning"
                label="Review may be out of date"
                summary="The worktree changed during the latest review."
                data-testid="pipeline-review-stale"
              >
                The worktree changed during the latest review. The review carried on, so its report
                may not describe the code as it is now.
              </FloatingNotice>
            ) : null}
            {startFailures.failures.length > 0 ? (
              <div className="shrink-0 border-b border-divider px-3 py-2">
                <ReviewerStartFailureNotice
                  failures={startFailures.failures.map((node) => ({
                    name: node.title,
                    agent: node.agent ?? node.reviewer?.agent ?? "unknown agent",
                    error: node.error,
                  }))}
                  panelSize={startFailures.panelSize}
                  onShow={() => onPin(startFailures.failures[0]!.id)}
                />
              </div>
            ) : null}
            {headerSlots ? null : (
              <div className="flex shrink-0 items-center gap-2 border-b border-divider px-3 py-1.5">
                <Button
                  {...graphToggleProps}
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1.5 px-2 text-xs"
                >
                  {collapsed ? (
                    <ChevronRight className="size-3.5" />
                  ) : (
                    <ChevronDown className="size-3.5" />
                  )}
                  {passKey ? "Review" : "Pipeline"}
                </Button>
                {progress}
                {collapsed ? (
                  <span className="ml-auto truncate text-[11px] text-muted-foreground">
                    {selected.title} · {selectedView.statusLabel}
                  </span>
                ) : null}
              </div>
            )}
            <div
              ref={graphContainerRef}
              id={graphId}
              hidden={collapsed}
              className={cn(collapsed && "hidden")}
            >
              {collapsed ? null : (
                <PipelineFlowGraph
                  model={model}
                  views={views}
                  selectedId={selected.id}
                  onSelect={select}
                  panelId={panelId}
                  viewKey={viewKey}
                  layout={layout}
                  fullscreenContainer={tabRoot}
                  isActive={isActive}
                  landOnSelection={arrives && landedViewKey !== viewKey}
                  onSelectionLanded={() => {
                    setLandedViewKey(viewKey);
                    if (arrivesAtTests) showInspector();
                  }}
                />
              )}
            </div>
            <FlowInspectorPanel
              panelId={panelId}
              selectedId={selected.id}
              ariaLabel={collapsed ? selected.title : undefined}
              testId="pipeline-inspector"
              className="flex min-h-[28rem] min-w-0 flex-1 flex-col px-4 pt-4 sm:px-6"
            >
              <FlowInspectorHeader
                node={selectedView}
                testIdPrefix="pipeline"
                actions={selectedActions.map((action) => (
                  <Button
                    key={action.key}
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 gap-1.5 text-xs"
                    disabled={action.disabled}
                    onClick={action.onSelect}
                  >
                    <action.icon className="size-3.5" />
                    {action.label}
                  </Button>
                ))}
              />
              {selected.session?.adoptedFromTabId && (
                <details className="mb-3 rounded border border-divider p-3">
                  <summary>Original build notes and acceptance criteria</summary>
                  {selected.session.adoptedBuildNotes && (
                    <AutoPipelineBuildNotes notes={selected.session.adoptedBuildNotes} />
                  )}
                  <h4 className="mt-3 text-sm font-semibold">Acceptance criteria</h4>
                  <p className="whitespace-pre-wrap text-sm">
                    {pipeline.taskSnapshot.acceptanceCriteria}
                  </p>
                </details>
              )}
              <InspectorNotes node={selected} visibleError={visibleError} testsLast={testsLast} />
              {!showTranscript ? (
                <div className="min-h-0 flex-1 overflow-y-auto pb-4">
                  <InspectorBody
                    node={selected}
                    pipeline={pipeline}
                    environmentId={environmentId}
                    pullRequest={pullRequest}
                    shipped={shipped}
                    validationStop={validationStop}
                    onAcceptTest={controls.acceptTest}
                    onShowAttemptStep={showAttemptStep}
                    onShowTests={testNodeId ? () => select(testNodeId) : undefined}
                  />
                </div>
              ) : selected.hasValidation && (selected.validationRun ?? pipeline.validationRun) ? (
                <Tabs
                  value={inspectorTab?.[selected.id] ?? "transcript"}
                  onValueChange={(value) => setInspectorTab(collapsedKey, selected.id, value)}
                  className="mb-1 shrink-0"
                >
                  <TabsList variant="segmented" aria-label="Inspector views">
                    <TabsTrigger className="h-6 px-2 text-xs" value="transcript">
                      Transcript
                    </TabsTrigger>
                    <TabsTrigger className="h-6 px-2 text-xs" value="tests">
                      Tests
                    </TabsTrigger>
                  </TabsList>
                  <TabsContent value="tests" className="max-h-[60vh] overflow-y-auto">
                    <ReviewValidationStatus
                      environmentId={environmentId}
                      run={selected.validationRun ?? pipeline.validationRun!}
                      reviewPackage={pipeline.reviewPackage}
                      {...validationStop}
                    />
                  </TabsContent>
                </Tabs>
              ) : null}
              {/* Kept mounted behind the other views, so returning to a stage
                keeps the reader's place in its transcript. */}
              <PipelineSessionTranscript
                pipeline={pipeline}
                session={showTranscript ? selected.session : undefined}
                visible={
                  showTranscript &&
                  !(selected.hasValidation && inspectorTab?.[selected.id] === "tests")
                }
                isActive={isActive}
                ownsGlobalShortcuts={ownsGlobalShortcuts}
                environmentId={environmentId}
                containerId={containerId}
                composer={composer}
                retryAfterSignIn={retryAfterSignIn}
                reviewerFailure={
                  selected.reviewer?.status === "failed" ? selected.reviewer : undefined
                }
              />
            </FlowInspectorPanel>
          </div>
        </FlowOverviewScroll>
      </FloatingNoticeLayer>
      {codeRewind.dialog}
      {restartIn.dialog}
      {headerSlots?.progress ? createPortal(progress, headerSlots.progress) : null}
      {headerSlots?.graphToggle
        ? createPortal(
            <Tooltip>
              <TooltipTrigger asChild>
                <Button {...graphToggleProps} size="icon" variant="outline" aria-label="Pipeline">
                  {collapsed ? (
                    <PanelTopOpen className="size-4" />
                  ) : (
                    <PanelTopClose className="size-4" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={5}>
                {collapsed ? "Show pipeline" : "Hide pipeline"}
              </TooltipContent>
            </Tooltip>,
            headerSlots.graphToggle,
          )
        : null}
    </div>
  );
}

/** Stages that change code; `session.phase` names. */
const IMPLEMENTATION_PHASES: ReadonlySet<string> = new Set(["build", "rework", "address-findings"]);

/** What the record says about a stage beyond its status: substitutions, declines, retries. */
function InspectorNotes({
  node,
  visibleError,
  testsLast,
}: {
  node: PipelineFlowNode;
  visibleError?: string;
  /** The build tests after its fixes, so Build and Fix hand over a report and a test list. */
  testsLast: boolean;
}) {
  const session = node.session;
  const notes: ReactNode[] = [];
  if (session?.supersededBy) {
    notes.push(
      <p key="superseded">
        Superseded by a restart
        {session.supersededAt ? ` on ${new Date(session.supersededAt).toLocaleString()}` : ""}. Kept
        so its transcript stays readable; its result no longer counts.
      </p>,
    );
  }
  if (session?.modelSubstitution?.message) {
    notes.push(
      <p key="substitution" className="text-amber-300/90">
        {session.modelSubstitution.message}
      </p>,
    );
  }
  const declines = session?.autoDeclineCount ?? 0;
  if (declines > 0) {
    notes.push(
      <p key="declines">
        {declines} input request{declines === 1 ? "" : "s"} auto-declined
      </p>,
    );
  }
  if (node.earlierAttempts) {
    notes.push(
      <p key="attempts">
        {node.earlierAttempts} earlier attempt{node.earlierAttempts === 1 ? "" : "s"} in this pass
      </p>,
    );
  }
  if (node.state === "failed" && node.error && node.error !== visibleError) {
    notes.push(
      <p key="error" className="break-words whitespace-pre-wrap text-failure">
        {buildErrorLabel(node.error)}
      </p>,
    );
  }
  const provisional = node.reviewer ? reviewerProvisionalSummary(node.reviewer) : null;
  if (provisional) {
    notes.push(
      <div key="provisional" data-testid="pipeline-reviewer-provisional">
        <p className="text-muted-foreground">{provisional}</p>
        <ul className="mt-1 space-y-0.5">
          {node.reviewer!.provisionalFindings!.map((finding) => (
            <li key={finding.id} className="break-words">
              {finding.issue.severity} · {finding.issue.title}
            </li>
          ))}
        </ul>
      </div>,
    );
  }
  if (session?.resultSubmission) {
    notes.push(
      <WorkflowResultStatus
        key="result"
        state={session.resultSubmission}
        kind={
          testsLast && IMPLEMENTATION_PHASES.has(session.phase)
            ? "implementation-handover"
            : session.phase === "review"
              ? "review-report"
              : session.phase === "verify"
                ? "verification-result"
                : session.phase === "address-findings"
                  ? "address-findings-result"
                  : "review-preparation"
        }
      />,
    );
  }
  const report = session?.addressFindingsResult ?? session?.implementationReport;
  if (session && report) {
    notes.push(
      <PipelineAddressFindingsReport
        key="address-report"
        result={report}
        stage={testsLast ? (session.phase === "build" ? "Build" : "Fix") : "Address"}
      />,
    );
  }
  if (notes.length === 0) return null;
  return <div className="mb-3 flex flex-col gap-1 text-xs text-muted-foreground">{notes}</div>;
}

/** The inspector of a node with no transcript to show. */
function InspectorBody({
  node,
  pipeline,
  environmentId,
  pullRequest,
  shipped,
  validationStop,
  onAcceptTest,
  onShowAttemptStep,
  onShowTests,
}: {
  node: PipelineFlowNode;
  pipeline: BuildPipeline;
  environmentId: string;
  pullRequest: ReturnType<typeof usePipelinePullRequest>;
  shipped: boolean;
  validationStop: { onStop?: () => void; stopping?: boolean };
  onAcceptTest: AcceptTest;
  onShowAttemptStep: (attemptId: string, sessionKey: string) => void;
  /** Opens the Test step, when the build has one. */
  onShowTests?: () => void;
}) {
  const runs = useMemo(
    () => recordedTestRuns(pipeline.validationHistory, pipeline.validationRun),
    [pipeline.validationHistory, pipeline.validationRun],
  );
  // Only a build stopped at the Test step can go on without a check.
  const onAccept = stoppedAtTestStep(pipeline) ? onAcceptTest : undefined;
  if (node.kind === "ticket") return <PipelineTicketView pipeline={pipeline} />;
  if (node.kind === "notes")
    return <PipelineNotesView pipeline={pipeline} onShowTests={onShowTests} />;
  if (node.kind === "attempt") {
    return <PreviousAttempt node={node} pipeline={pipeline} onShowStep={onShowAttemptStep} />;
  }
  if (node.kind === "pr" && node.noPullRequest) {
    const ended = node.placeholder ? undefined : pipeline.delivery;
    return (
      <div data-testid="pipeline-delivery-outcome" className="flex flex-col gap-2 text-sm">
        <p className={ended ? undefined : "text-muted-foreground"}>
          {ended
            ? pipelineDeliverySummary(ended)
            : `The ticket says "${DELIVERY_POLICY_LABELS[node.noPullRequest]}", so this build opens no pull request once Verify passes. The ticket can still change that until then.`}
        </p>
        {pullRequest && shipped ? (
          <PipelinePullRequestView
            environmentId={environmentId}
            pullRequest={pullRequest}
            shipped={shipped}
          />
        ) : null}
      </div>
    );
  }
  if (node.kind === "pr") {
    return (
      <PipelinePullRequestView
        environmentId={environmentId}
        pullRequest={pullRequest}
        shipped={shipped}
      />
    );
  }
  if (node.testStep && (node.placeholder || !node.hasValidation)) {
    const none = ranNoTests(node, pipeline);
    return (
      <>
        {none && node.changeTests ? null : (
          <p className="mb-3 text-sm text-muted-foreground">
            {none ? "No tests ran in this step." : testStepNote(node)}
          </p>
        )}
        {node.changeTests ? (
          <PipelineTestStep state={node.changeTests} runs={runs} onAccept={onAccept} />
        ) : null}
      </>
    );
  }
  const run = node.validationRun ?? pipeline.validationRun;
  if (node.hasValidation && run) {
    const status = (
      <ReviewValidationStatus
        environmentId={environmentId}
        run={run}
        reviewPackage={pipeline.reviewPackage}
        stopCommand={node.superseded ? null : undefined}
        runNowCommand={node.superseded ? null : undefined}
        {...validationStop}
      />
    );
    if (node.changeTests) {
      return (
        <>
          <PipelineTestStep state={node.changeTests} runs={runs} onAccept={onAccept} />
          {status}
        </>
      );
    }
    // An earlier run: the list holds only what came after it.
    const counted = node.testStep ? countText(testRunCount(run, pipeline.changeTests)) : "";
    return (
      <>
        {counted ? (
          <h3 data-testid="pipeline-earlier-test-run" className="mb-3 text-sm font-semibold">
            {counted}
          </h3>
        ) : null}
        {status}
      </>
    );
  }
  if (node.kind === "setup") {
    return (
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
        <dt className="text-muted-foreground">Environment</dt>
        <dd>{pipeline.environmentType === "local" ? "Local worktree" : "Container"}</dd>
        <dt className="text-muted-foreground">Started</dt>
        <dd>{new Date(pipeline.createdAt).toLocaleString()}</dd>
      </dl>
    );
  }
  if (node.reviewer) {
    const note = reviewerStatusNote(node.reviewer);
    return (
      <p
        className={cn(
          "text-sm",
          note?.tone === "destructive" ? "text-failure" : "text-muted-foreground",
        )}
      >
        {note?.text ??
          (node.reviewer.status === "pending"
            ? "This reviewer is waiting for an admission slot; its transcript appears once it starts."
            : "This reviewer has no session yet.")}
      </p>
    );
  }
  if (node.placeholder) {
    return (
      <p className="text-sm text-muted-foreground">
        This step has not started. The pipeline runs it once the steps before it finish.
      </p>
    );
  }
  return (
    <p className="text-sm text-muted-foreground">
      {node.state === "failed"
        ? "This step failed before its session started."
        : node.state === "paused"
          ? "The pipeline paused here, before this step's session started."
          : "This step has no session."}
    </p>
  );
}

/** What a Test step without a run of its own to show is waiting for, or did. */
function testStepNote(node: PipelineFlowNode): string {
  if (node.placeholder) {
    return "This step has not started. Once the fixes are in, Orkestrator checks the list of tests the change needs, adds what is missing and runs that list once.";
  }
  if (node.state === "running") return "Orkestrator is checking the list of tests before it runs.";
  if (node.state === "paused") return "The pipeline paused here.";
  if (node.state === "failed") return "This step stopped before it had a run to show.";
  return "Every result still applied, so nothing had to run again.";
}

const RESTART_STEP_LABEL: Record<string, string> = {
  build: "Build",
  fix: "Rework",
  review: "Review",
  address: "Address Findings",
  verify: "Verify",
  pr: "PR",
  "resolve-conflicts": "Resolve conflicts",
};

/** What a previous attempt was and the steps it holds, each one a click away. */
function PreviousAttempt({
  node,
  pipeline,
  onShowStep,
}: {
  node: PipelineFlowNode;
  pipeline: BuildPipeline;
  onShowStep: (attemptId: string, sessionKey: string) => void;
}) {
  const rewind = pipeline.rewinds?.find((entry) => entry.id === node.attemptId);
  const keys = new Set(node.attemptSessionKeys ?? []);
  const sessions = pipeline.sessions.filter((session) => keys.has(session.sessionKey));
  const validationTitle = laterStepTitle(pipeline, "prepare") ?? "Validation";
  const step = rewind
    ? rewind.step.kind === "session"
      ? (laterStepTitle(pipeline, rewind.step.phase) ?? RESTART_STEP_LABEL[rewind.step.phase])
      : rewind.step.kind === "validation" || laterStepTitle(pipeline, "prepare")
        ? validationTitle
        : "Package preparation"
    : undefined;
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-muted-foreground">
        {rewind && step
          ? `On ${new Date(rewind.at).toLocaleString()} a restart rewound the pipeline from round ${rewind.fromIteration + 1} to ${step} of round ${rewind.iteration + 1}. `
          : "A restart rewound the pipeline to an earlier step. "}
        These steps ran before it. They are kept so their transcripts stay readable, but their
        results no longer count;{" "}
        {rewind?.code
          ? `the code was reset from ${rewind.code.from.slice(0, 7)} to ${rewind.code.to.slice(0, 7)}, dropping ${rewind.code.droppedCommits} commit${rewind.code.droppedCommits === 1 ? "" : "s"}.`
          : "the code they committed is still on the branch."}
      </p>
      {rewind?.code ? (
        <p className="text-xs text-muted-foreground">
          The dropped commits stay reachable at{" "}
          <code className="break-all font-mono">{rewind.code.backupRef}</code>.
        </p>
      ) : null}
      <ul className="flex flex-col gap-1">
        {node.validationRun && (
          <li>
            <button
              type="button"
              className="w-full rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground"
              onClick={() => onShowStep(node.attemptId!, `validation:${node.validationRun!.id}`)}
            >
              {validationTitle}
            </button>
          </li>
        )}
        {sessions.map((session) => (
          <li key={session.sessionKey}>
            <button
              type="button"
              className="w-full truncate rounded-md px-2 py-1 text-left text-xs text-muted-foreground hover:bg-muted/40 hover:text-foreground"
              onClick={() => onShowStep(node.attemptId!, session.sessionKey)}
            >
              {session.label} · round {session.iteration + 1}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PipelineElapsed({
  clock,
  startMs,
  endMs,
  active,
}: {
  clock: RuntimeClock;
  startMs: number;
  endMs: number;
  active: boolean;
}) {
  const now = useRuntimeClockNow(clock);
  const elapsed = Number.isFinite(startMs)
    ? formatElapsedWithHours(
        Math.max(
          0,
          Math.floor(((active ? now : Number.isFinite(endMs) ? endMs : now) - startMs) / 1_000),
        ),
      )
    : null;

  return elapsed ? ` · ${elapsed}` : null;
}
