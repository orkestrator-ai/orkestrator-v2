import { ReviewValidationStatus } from "./ReviewValidationStatus";
import { WorkflowResultStatus } from "./WorkflowResultStatus";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AlertCircle,
  ExternalLink,
  FlaskConical,
  GitPullRequest,
  History,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  SkipForward,
  Square,
  Wrench,
} from "lucide-react";
import {
  canRunMultiReviewTests,
  isMultiReviewTestStep,
  multiReviewFailedAfterReport,
  multiReviewStepSessionAccess,
  multiReviewTestStepText,
  multiReviewTestsEnded,
  type MultiReviewPhase,
  type MultiReviewRewindStep,
  type MultiReviewSkippableStep,
  type MultiReviewStepKind,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { readOnlyCommandSandboxOffNote } from "@orkestrator/protocol/native-agent";
import { reviewerBlockedReason, reviewerCouldNotStart } from "@orkestrator/protocol/review-fanout";
import type { MultiReviewTabData } from "@/types/paneLayout";
import { Button } from "@/components/ui/button";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { reviewTestCoverageMode } from "@orkestrator/protocol/review-test-coverage";
import { StructuredReviewReportView } from "./StructuredReviewReportView";
import { StackedEyes } from "@/components/icons/StackedEyesIcon";
import { useMultiReviewStore } from "@/stores/multiReviewStore";
import { useNodeScope } from "@/lib/node-scope/providers";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useMultiReviewPrPhase } from "./useMultiReviewPrPhase";
import { paneLayoutStore, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import {
  hydrateMultiReviewWorkflow,
  isMultiReviewWorkflowDetailOmitted,
} from "@/lib/multi-review-persistence";
import { requestGraphRunView } from "@/lib/graph-run-navigation";
import { useOptionalTerminalContext } from "@/contexts/TerminalContext";
import { MultiReviewReviewerTab } from "./MultiReviewReviewerTab";
import { PipelineReviewTab } from "@/components/build-pipeline/PipelineReviewTab";
import type * as backend from "@/lib/backend";
import type { ScopeBackend } from "@/lib/backend/scope-backend";
import { openPullRequestUrl } from "@/lib/pull-request-opener";
import { MultiReviewAddressFindingsPromptDialog } from "./MultiReviewAddressFindingsPromptDialog";
import { ModelRestartDialog, MultiReviewRestartDialog } from "./MultiReviewRestartDialog";
import { usePipelineCodeRewind } from "@/components/build-pipeline/PipelineCodeRewindDialog";
import { useReviewModelCatalog } from "@/hooks/useBuildLaunchOptions";
import { useScrollOffsetAcrossHide } from "@/hooks/useScrollOffsetAcrossHide";
import { formatElapsedWithHours } from "@/lib/format-elapsed";
import { formatTokenCount } from "@/lib/context-usage";
import { cn } from "@/lib/utils";
import { formatRuntimeParts, runtimeParts, type RuntimeParts } from "@/lib/review/runtime-summary";
import {
  createRuntimeClock,
  RuntimeClockContext,
  useLiveRuntimeParts,
  useRuntimeClockNow,
  type RuntimeClock,
} from "@/lib/review/runtime-clock";
import { MultiReviewFlowGraph, type MultiReviewFlowNodeModel } from "./MultiReviewFlowGraph";
import { FlowInspectorPanel } from "@/components/flow-graph/FlowInspector";
import {
  MultiReviewFindingsBadge,
  MultiReviewInspectorHeader,
  ReviewerTranscriptTail,
  StepTranscriptTail,
} from "./MultiReviewInspector";
import { defaultFlowSelection, latestActivityAt } from "@/components/flow-graph/flow-graph-model";
import { useShowInspector } from "@/components/flow-graph/use-show-inspector";
import { InspectorTranscriptTabs, type InspectorBodyTab } from "./MultiReviewInspectorViews";
import {
  flowPendingLabel,
  mergeReviewerFindings,
  multiReviewElapsedSeconds,
  multiReviewFlowEdges,
  multiReviewTotalTokens,
  reviewerFlowState,
  severityCounts,
} from "./multi-review-flow";
import {
  autoPrLaunchNotice,
  consolidationStep,
  findingCountLabel,
  addressFindingsStep,
  modelDetail,
  multiReviewAddressFindingsSessionTabOptions,
  multiReviewReviewSession,
  multiReviewReviewSessionTabOptions,
  multiReviewStepError,
  multiReviewSkipsFix,
  multiReviewStepRuntimeParts,
  openAddressFindingsSessionError,
  pullRequestDetail,
  pullRequestStep,
  reviewerColumnLabel,
  reviewerProgressSummary,
  reviewerPendingLabel,
  reviewerProvisionalSummary,
  reviewerStatusLabel,
  reviewerStatusNote,
  reviewerStatusWord,
  reviewerTranscriptLabel,
  reviewPackageGenerationStep,
  stepOpenTitle,
  stepStatusWord,
  validationChips,
  type FixSessionOpenOutcome,
  type MultiReviewStepKey,
  type MultiReviewStepStatus,
} from "./multi-review-steps";
import {
  INSPECTOR_BUTTON_CLASS,
  multiReviewTestView,
  runsAllTests,
  runTestsLabel,
  runTestsTitle,
  type MultiReviewFlowNodeView,
} from "./MultiReviewTestNode";
import { ReviewerStartFailureNotice } from "./ReviewerStartFailureNotice";
import { FloatingNotice, FloatingNoticeLayer } from "@/components/ui/floating-notice";
import { useScopeBackend } from "@/hooks/useScopeBackend";

interface MultiReviewCommands {
  address: (workflowId: string) => Promise<MultiReviewWorkflow>;
  customAddressFindings?: (
    workflowId: string,
    fixModel: MultiReviewWorkflow["addressFindingsModel"],
    instruction: string,
  ) => Promise<MultiReviewWorkflow>;
  retry: (workflowId: string) => Promise<MultiReviewWorkflow>;
  cancel: (workflowId: string) => Promise<MultiReviewWorkflow>;
  stopValidation?: (workflowId: string) => Promise<MultiReviewWorkflow>;
  /** Starts the Test step of a review that tests after its fixes. */
  runTests?: (workflowId: string, all: boolean) => Promise<MultiReviewWorkflow>;
  /** Lets a review whose Test step is blocked go on without one check's pass. */
  acceptTest?: (
    workflowId: string,
    itemId: string,
    reason: string,
    resultKey: string,
  ) => Promise<MultiReviewWorkflow>;
  stopReviewer: (workflowId: string, reviewerId: string) => Promise<MultiReviewWorkflow>;
  restartReviewer?: (
    workflowId: string,
    reviewerId: string,
    model?: MultiReviewWorkflow["addressFindingsModel"],
  ) => Promise<MultiReviewWorkflow>;
  skipStep?: (workflowId: string, step: MultiReviewSkippableStep) => Promise<MultiReviewWorkflow>;
  rewindCode?: (
    workflowId: string,
    step: MultiReviewRewindStep,
    expectedHead: string,
  ) => Promise<MultiReviewWorkflow>;
  restartStep?: (
    workflowId: string,
    kind: MultiReviewStepKind,
    model?: MultiReviewWorkflow["addressFindingsModel"],
  ) => Promise<MultiReviewWorkflow>;
  pauseStep?: (workflowId: string, kind: MultiReviewStepKind) => Promise<MultiReviewWorkflow>;
  resumeStep?: (workflowId: string, kind: MultiReviewStepKind) => Promise<MultiReviewWorkflow>;
  unstickReviewer?: (workflowId: string, reviewerId: string) => Promise<MultiReviewWorkflow>;
}

/** The workflow's commands on its node (`useScopeBackend()`, plan item 4007). */
function nodeMultiReviewCommands(node: ScopeBackend): MultiReviewCommands {
  return {
    address: (...args) => node.addressMultiReviewFindings(...args),
    customAddressFindings: (workflowId, fixModel, instruction) =>
      node.startMultiReviewCustomAddressFindings({
        workflowId,
        addressFindingsModel: fixModel,
        instruction,
      }),
    retry: (...args) => node.retryMultiReview(...args),
    cancel: (...args) => node.cancelMultiReview(...args),
    stopValidation: (...args) => node.stopMultiReviewValidation(...args),
    runTests: (...args) => node.runMultiReviewTests(...args),
    acceptTest: (...args) => node.acceptMultiReviewTest(...args),
    stopReviewer: (...args) => node.stopMultiReviewReviewer(...args),
    restartReviewer: (...args) => node.restartMultiReviewReviewer(...args),
    skipStep: (...args) => node.skipMultiReviewStep(...args),
    rewindCode: (...args) => node.rewindMultiReviewCode(...args),
    restartStep: (...args) => node.restartMultiReviewStep(...args),
    pauseStep: (...args) => node.pauseMultiReviewStep(...args),
    resumeStep: (...args) => node.resumeMultiReviewStep(...args),
    unstickReviewer: (...args) => node.unstickMultiReviewReviewer(...args),
  };
}

interface MultiReviewTabProps {
  ownsGlobalShortcuts?: boolean;
  data: MultiReviewTabData;
  isActive: boolean;
  hydrateWorkflow?: typeof hydrateMultiReviewWorkflow;
  commands?: MultiReviewCommands;
  openReviewer?: (reviewerId: string, index: number) => void;
  /** Reads the selected reviewer's transcript tail for the inspector. */
  loadReviewerTranscript?: typeof backend.getMultiReviewReviewerTranscript;
  /** Reads the selected step's transcript tail for the inspector. */
  loadStepTranscript?: typeof backend.getMultiReviewStepTranscript;
  loadPrSessionState?: typeof backend.getNativeAgentSessionStateUpdate;
}

function phaseCopy(workflow: MultiReviewWorkflow): string {
  const labels = {
    preparing: "Discovering validation, running checks, and preparing shared evidence",
    reviewing: "Independent read-only reviews are running",
    consolidating: "The review preparation model is consolidating findings",
    ready: "Consolidated report ready",
    "addressing-findings": "The Address Findings model is addressing every finding",
    interactive: "The Address Findings model is working interactively",
    paused: "Multi Review paused",
    completed: "All findings were addressed",
    cancelling: "Canceling Multi Review",
    cancelled: "Multi Review canceled",
    failed: "Multi Review needs attention",
  } as const;
  const testing = workflow.testing;
  if (testing) {
    if (workflow.phase === "preparing" || (testing.outcome && !isBusyPhase(workflow.phase))) {
      return testing.active || testing.outcome
        ? multiReviewTestStepText(workflow)!
        : "Preparing the review package and the list of tests to run later";
    }
  }
  if (
    workflow.phase === "interactive" &&
    workflow.addressPromptPending !== true &&
    workflow.addressFindingsSession?.status === "idle" &&
    workflow.stepRuntimes?.["address-findings"]?.completedAt !== undefined
  ) {
    return "The Address Findings session finished and is ready for follow-up";
  }
  if (
    workflow.phase === "interactive" &&
    workflow.addressPromptPending !== true &&
    workflow.addressFindingsSession?.status === "failed"
  ) {
    return (
      workflow.addressFindingsSession.error ?? "The Address Findings session stopped with an error"
    );
  }
  return labels[workflow.phase];
}

/** Phases in which the backend is doing work rather than waiting for the user. */
function isBusyPhase(phase: MultiReviewPhase): boolean {
  return (
    phase === "preparing" ||
    phase === "reviewing" ||
    phase === "consolidating" ||
    phase === "addressing-findings" ||
    phase === "cancelling"
  );
}

const AUTO_PR_NOTICE_TONE_CLASS = {
  muted: "border-border/60 bg-muted/30 text-muted-foreground",
  success: "border-success/25 bg-success/5 text-foreground/85",
  warning: "border-amber-500/30 bg-amber-500/8 text-amber-500",
} as const;

function AutoPrLaunchNotice({
  launch,
  graphEngine,
  tested,
}: {
  launch: NonNullable<MultiReviewWorkflow["autoPrLaunch"]>;
  graphEngine: boolean;
  tested: ReturnType<typeof multiReviewTestsEnded> | undefined;
}) {
  const notice = autoPrLaunchNotice(launch, graphEngine, tested);
  return (
    <div
      data-testid="multi-review-auto-pr-notice"
      className={`rounded-lg border p-3 text-sm ${AUTO_PR_NOTICE_TONE_CLASS[notice.tone]}`}
    >
      {notice.text}
    </div>
  );
}

const NOTE_TONE_CLASS = {
  muted: "text-muted-foreground",
  warning: "text-amber-500",
  destructive: "text-failure",
} as const;

/**
 * A read-only step whose commands ran without the provider's command sandbox,
 * which cannot run where it ran: the read-only command filter was
 * its whole boundary, so the step says so beside its outcome.
 */
function CommandSandboxOffNote({ reason, testId }: { reason: string; testId: string }) {
  const text = readOnlyCommandSandboxOffNote(reason);
  return (
    <p
      className={`max-h-16 overflow-x-hidden overflow-y-auto overscroll-contain break-words whitespace-normal pr-1 text-xs [overflow-wrap:anywhere] ${NOTE_TONE_CLASS.warning}`}
      data-testid={testId}
      title={text}
    >
      {text}
    </p>
  );
}

type ReviewTileActivation = { kind: "pointer"; pointerId: number } | { kind: "keyboard" } | null;

/**
 * Keep the browser-only trusted-click exception independently testable: DOM
 * test environments cannot manufacture events whose `isTrusted` flag is true.
 */
export function allowsReviewTileActivation(
  requireDirectActivation: boolean,
  hasDirectActivation: boolean,
  clickDetail: number,
  isTrusted: boolean,
): boolean {
  return !requireDirectActivation || hasDirectActivation || (clickDetail === 0 && isTrusted);
}

/**
 * Open session for the selected node.
 *
 * Preparation and consolidation are backend-owned sessions: with
 * `requireDirectActivation` their tab opens only for a pointer or keyboard
 * input that began on this button, so a gesture that mounted the review (and
 * whose click lands here) cannot pull the session into the pane layout.
 */
function SessionOpenButton({
  label,
  title,
  enabled,
  onOpen,
  requireDirectActivation = false,
}: {
  label: string;
  title?: string;
  enabled: boolean;
  onOpen: () => void;
  requireDirectActivation?: boolean;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const directActivationRef = useRef<ReviewTileActivation>(null);

  useEffect(() => {
    if (!requireDirectActivation) return;

    const clearFinishedPointerOutsideButton = (event: PointerEvent) => {
      const activation = directActivationRef.current;
      if (activation?.kind !== "pointer" || activation.pointerId !== event.pointerId) return;

      const target = event.target;
      if (!(target instanceof Node) || !buttonRef.current?.contains(target)) {
        directActivationRef.current = null;
      }
    };
    const clearCancelledPointer = (event: PointerEvent) => {
      const activation = directActivationRef.current;
      if (activation?.kind === "pointer" && activation.pointerId === event.pointerId) {
        directActivationRef.current = null;
      }
    };

    window.addEventListener("pointerup", clearFinishedPointerOutsideButton);
    window.addEventListener("pointercancel", clearCancelledPointer);
    return () => {
      window.removeEventListener("pointerup", clearFinishedPointerOutsideButton);
      window.removeEventListener("pointercancel", clearCancelledPointer);
    };
  }, [requireDirectActivation]);

  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="outline"
      size="sm"
      className={INSPECTOR_BUTTON_CLASS}
      disabled={!enabled}
      aria-label={label}
      title={title}
      onPointerDown={(event) => {
        if (event.isPrimary === false || event.button !== 0) return;
        directActivationRef.current = { kind: "pointer", pointerId: event.pointerId };
      }}
      onPointerCancel={(event) => {
        const activation = directActivationRef.current;
        if (activation?.kind === "pointer" && activation.pointerId === event.pointerId) {
          directActivationRef.current = null;
        }
      }}
      onBlur={() => {
        if (directActivationRef.current?.kind === "keyboard") directActivationRef.current = null;
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          directActivationRef.current = { kind: "keyboard" };
        }
      }}
      onClick={(event) => {
        const hasDirectActivation = directActivationRef.current !== null;
        directActivationRef.current = null;
        // A trusted detail-zero click is an assistive-technology activation.
        // Pointer and keyboard activation are armed above; synthetic and
        // carry-over clicks are deliberately ignored.
        if (
          !allowsReviewTileActivation(
            requireDirectActivation,
            hasDirectActivation,
            event.detail,
            event.nativeEvent.isTrusted,
          )
        ) {
          return;
        }
        onOpen();
      }}
    >
      <ExternalLink className="size-3.5" />
      Open session
    </Button>
  );
}

/**
 * The graph and inspector's shared scroll area. A stable gutter keeps the
 * graph's width, and so its zoom, from changing when the inspector grows enough
 * to need a scrollbar. The reader's place survives another tab taking over.
 */
function OverviewScroll({ children }: { children: ReactNode }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useScrollOffsetAcrossHide(scrollRef);
  return (
    <div
      ref={scrollRef}
      data-testid="multi-review-overview-scroll"
      className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
    >
      {children}
    </div>
  );
}

/** A reviewer's runtime after its model line, live under the tab's clock. */
function LiveRuntimeSuffix({ runtime: givenRuntime }: { runtime: RuntimeParts }) {
  const runtime = useLiveRuntimeParts(givenRuntime);
  return <>{` · ${formatRuntimeParts(runtime)}`}</>;
}

/**
 * The header's wall time since the review was created. It reads the tab's
 * clock itself, so a tick re-renders this span and not the tab.
 */
function MultiReviewElapsed({
  workflow,
  running,
  clock,
}: {
  workflow: MultiReviewWorkflow;
  running: boolean;
  clock: RuntimeClock;
}) {
  const now = useRuntimeClockNow(clock);
  const elapsedSeconds = multiReviewElapsedSeconds(workflow, running, now);
  if (elapsedSeconds === null) return null;
  return (
    <span data-testid="multi-review-elapsed">
      {" · "}
      <span className="font-mono tabular-nums">{formatElapsedWithHours(elapsedSeconds)}</span>
    </span>
  );
}

function StepFacts({
  model,
  runtime: givenRuntime,
  status,
}: {
  model: MultiReviewWorkflow["addressFindingsModel"];
  runtime: RuntimeParts | null;
  status: MultiReviewStepStatus;
}) {
  const runtime = useLiveRuntimeParts(givenRuntime);
  return (
    <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
      <dt className="text-muted-foreground">Model</dt>
      <dd className="truncate">{modelDetail(model, true)}</dd>
      <dt className="text-muted-foreground">Runtime</dt>
      <dd className="font-mono tabular-nums">
        {runtime
          ? formatRuntimeParts(runtime)
          : status.state === "not-started"
            ? "Not started yet"
            : "Not recorded"}
      </dd>
    </dl>
  );
}

/**
 * A graph-engine review whose run is live (item 301). Its steps are graph
 * activations controlled from the graph run view, so the bespoke step
 * controls are never offered for it; once its run ends the manual Address Findings
 * and the Test step work as on any review.
 */
function graphRunLive(workflow: MultiReviewWorkflow | undefined): boolean {
  return workflow?.engine === "graph" && workflow.graphRun?.settled !== true;
}

/**
 * Whether the review itself, not a graph run, runs Address Findings, so its
 * step controls work: always on the bespoke engine, and on the graph engine
 * for a review that tests after its fixes once its run ended.
 */
function ownsAddressFindings(workflow: MultiReviewWorkflow): boolean {
  return workflow.engine !== "graph" || (workflow.testing !== undefined && !graphRunLive(workflow));
}

function withoutBespokeStepControls(
  commands: MultiReviewCommands,
  workflow: MultiReviewWorkflow,
): MultiReviewCommands {
  // Address Findings and the Test step are the review's own, whatever ran the
  // steps before them.
  const testStep: Partial<MultiReviewCommands> = workflow.testing
    ? {
        runTests: commands.runTests,
        acceptTest: commands.acceptTest,
        ...(ownsAddressFindings(workflow)
          ? { restartStep: commands.restartStep, skipStep: commands.skipStep }
          : {}),
        ...(isMultiReviewTestStep(workflow)
          ? {
              stopValidation: commands.stopValidation,
              pauseStep: commands.pauseStep,
              resumeStep: commands.resumeStep,
            }
          : {}),
      }
    : {};
  return {
    ...testStep,
    address: commands.address,
    ...(commands.customAddressFindings
      ? { customAddressFindings: commands.customAddressFindings }
      : {}),
    retry: commands.retry,
    cancel: commands.cancel,
    stopReviewer: commands.stopReviewer,
  };
}

function MultiReviewOverviewTab({
  data,
  isActive,
  hydrateWorkflow = hydrateMultiReviewWorkflow,
  commands: commandsOverride,
  openReviewer,
  loadReviewerTranscript,
  loadStepTranscript,
  loadPrSessionState,
}: MultiReviewTabProps) {
  const nodeBackend = useScopeBackend();
  const defaultCommands = useMemo(() => nodeMultiReviewCommands(nodeBackend), [nodeBackend]);
  const providedCommands = commandsOverride === undefined ? defaultCommands : commandsOverride;
  const createTab = useOptionalTerminalContext()?.createTab;
  // The workflow belongs to this node; its point reads go to this node (plan item 3003).
  const workflowScope = useNodeScope();
  const workflow = useMultiReviewStore((state) => state.workflows.get(data.workflowId));
  const replaceWorkflow = useMultiReviewStore((state) => state.replaceWorkflow);
  // A graph-engine review refuses bespoke step controls even once its run has
  // ended (only Address Findings and the Test step are ordinary then), so no others are offered.
  const commands =
    workflow?.engine === "graph"
      ? withoutBespokeStepControls(providedCommands, workflow)
      : providedCommands;
  const [error, setError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const detailRead = useRef(0);
  const [presentationNotice, setPresentationNotice] = useState<string | null>(null);
  const [openAfterDelivery, setOpenAfterDelivery] = useState(false);
  const [pending, setPending] = useState(false);
  const [stoppingReviewerId, setStoppingReviewerId] = useState<string | null>(null);
  const [stoppingValidation, setStoppingValidation] = useState(false);
  const [reviewerAction, setReviewerAction] = useState<{
    reviewerId: string;
    kind: "restart" | "unstick";
  } | null>(null);
  const [restartingStep, setRestartingStep] = useState<MultiReviewStepKind | null>(null);
  const [stepLifecycleAction, setStepLifecycleAction] = useState<{
    kind: MultiReviewStepKind;
    action: "pause" | "resume";
  } | null>(null);
  const [restartDialogStep, setRestartDialogStep] = useState<MultiReviewStepKind | null>(null);
  const [restartDialogReviewer, setRestartDialogReviewer] = useState<{
    id: string;
    name: string;
    selection: MultiReviewWorkflow["addressFindingsModel"];
  } | null>(null);
  const [skippingStep, setSkippingStep] = useState<MultiReviewSkippableStep | null>(null);
  const codeRewind = usePipelineCodeRewind(
    workflow?.id ?? "",
    async (stageId, expectedHead) => {
      if (!workflow || !commands.rewindCode) return false;
      setError(null);
      try {
        replaceWorkflow(
          await commands.rewindCode(workflow.id, stageId as MultiReviewRewindStep, expectedHead),
        );
        return true;
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
        return false;
      }
    },
    pending,
    {
      readPreview: (id, stageId) =>
        nodeBackend.previewMultiReviewCodeRewind(id, stageId as MultiReviewRewindStep),
      subject: "the review",
    },
  );
  const [restartDialogError, setRestartDialogError] = useState<string | null>(null);
  const [customAddressFindingsPromptOpen, setCustomAddressFindingsPromptOpen] = useState(false);
  const [customAddressFindingsPending, setCustomAddressFindingsPending] = useState(false);
  const [customAddressFindingsError, setCustomAddressFindingsError] = useState<string | null>(null);
  const modelCatalog = useReviewModelCatalog(
    workflow?.projectId ?? "",
    customAddressFindingsPromptOpen || restartDialogStep !== null,
  );
  // The tab owns the clock but never reads it to render: the header clock,
  // node runtimes, step facts and validation rows subscribe to it, so a tick
  // re-renders only them, not the whole tab (WEB-17).
  const [runtimeClock] = useState(() => createRuntimeClock());
  /** The node the user picked; null follows the running node. */
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  // Each node remembers whether its transcript or its report was last shown.
  const [inspectorTabs, setInspectorTabs] = useState<Record<string, InspectorBodyTab>>({});
  /** The tab's root, which the graph's fullscreen covers. */
  const [tabRoot, setTabRoot] = useState<HTMLDivElement | null>(null);
  const panelId = useId();
  const showInspector = useShowInspector(panelId);
  const mountedRef = useRef(false);
  const isActiveRef = useRef(isActive);

  const hasRunningReviewer = workflow?.reviewers.some(
    (reviewer) => reviewer.status === "running" && reviewer.startedAt,
  );
  const hasRunningAddressFindingsSession =
    workflow?.addressFindingsSession?.status === "running" ||
    workflow?.reviewSession?.status === "running" ||
    (workflow?.phase === "interactive" &&
      workflow.stepRuntimes?.["address-findings"] !== undefined &&
      workflow.stepRuntimes["address-findings"].completedAt === undefined);
  const hasRunningValidation =
    workflow?.validationRun?.status === "planned" || workflow?.validationRun?.status === "running";
  // The header measures review, validation and Address Findings; PR work has no workflow timing record.
  const hasLiveClock = Boolean(
    hasRunningReviewer ||
    hasRunningAddressFindingsSession ||
    hasRunningValidation ||
    (workflow && isBusyPhase(workflow.phase)),
  );

  useEffect(() => {
    if (!isActive || !hasLiveClock) return;
    // Starting reads the time at once, so the header never shows the time it
    // paused at for a second.
    return runtimeClock.start();
  }, [hasLiveClock, isActive, runtimeClock]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    isActiveRef.current = isActive;
  }, [isActive]);

  // The user navigated away after requesting the handoff. Delivery continues
  // in the backend, but a hidden review tab must never change pane focus.
  const [wasActive, setWasActive] = useState(isActive);
  if (wasActive !== isActive) {
    setWasActive(isActive);
    if (!isActive) setOpenAfterDelivery(false);
  }

  const fetchWorkflow = useCallback(async () => {
    const request = ++detailRead.current;
    try {
      const result = await hydrateWorkflow(data.workflowId, workflowScope);
      if (request === detailRead.current) {
        setDetailError(
          result ? null : "The authoritative Multi Review workflow could not be found.",
        );
      }
    } catch (reason) {
      if (request === detailRead.current) {
        setDetailError(reason instanceof Error ? reason.message : String(reason));
      }
    }
  }, [data.workflowId, hydrateWorkflow, workflowScope]);

  const hydrate = () => {
    setDetailError(null);
    void fetchWorkflow();
  };

  // Every activation reads the workflow again, starting without an error.
  const workflowId = data.workflowId;
  const [hydratedFor, setHydratedFor] = useState({
    workflowId,
    hydrateWorkflow,
    workflowScope,
    isActive,
  });
  if (
    hydratedFor.workflowId !== workflowId ||
    hydratedFor.hydrateWorkflow !== hydrateWorkflow ||
    hydratedFor.workflowScope !== workflowScope ||
    hydratedFor.isActive !== isActive
  ) {
    setHydratedFor({ workflowId, hydrateWorkflow, workflowScope, isActive });
    setError(null);
    setDetailError(null);
  }

  const detailOmittedRevision = isMultiReviewWorkflowDetailOmitted(workflow)
    ? workflow?.backendRevision
    : undefined;
  const lastRead = useRef<{
    fetchWorkflow: typeof fetchWorkflow;
    isActive: boolean;
    detailOmittedRevision: number | undefined;
  } | null>(null);
  useEffect(() => {
    const previous = lastRead.current;
    const activation = previous?.fetchWorkflow !== fetchWorkflow || previous.isActive !== isActive;
    const newSummary =
      detailOmittedRevision !== undefined &&
      detailOmittedRevision !== previous?.detailOmittedRevision;
    lastRead.current = { fetchWorkflow, isActive, detailOmittedRevision };
    // Activation and a summary can arrive together. When detail lands there
    // is nothing else to read, and an effect replay repeats neither trigger.
    if (activation || newSummary) void fetchWorkflow();
  }, [detailOmittedRevision, fetchWorkflow, isActive]);

  const openAddressFindingsSession = useCallback(
    (target: MultiReviewWorkflow | undefined): FixSessionOpenOutcome => {
      if (!target) return "no-session";
      const options = multiReviewAddressFindingsSessionTabOptions(target);
      if (!options) return "no-session";
      if (!createTab) return "environment-unavailable";
      return createTab(target.addressFindingsModel.agent, options) ? "opened" : "tab-rejected";
    },
    [createTab],
  );

  const presentAddressFindingsSession = useCallback(
    (target: MultiReviewWorkflow | undefined, source: "automatic" | "manual") => {
      setPresentationNotice(null);
      const outcome = openAddressFindingsSession(target);
      if (outcome === "opened") {
        setError(null);
        return;
      }
      if (outcome === "no-session") {
        setError(openAddressFindingsSessionError(outcome, source));
        return;
      }
      setError(null);
      setPresentationNotice(openAddressFindingsSessionError(outcome, source));
    },
    [openAddressFindingsSession],
  );

  const presentReviewSession = useCallback(
    (target: MultiReviewWorkflow | undefined, step: "prepare" | "consolidate") => {
      setPresentationNotice(null);
      if (!target) {
        setError("The review preparation session is no longer available");
        return;
      }
      const session = multiReviewReviewSession(target, step);
      const options = multiReviewReviewSessionTabOptions(target, step);
      if (!session || !options) {
        setError("The review preparation session is no longer available");
        return;
      }
      if (!createTab) {
        setError("The environment is not ready to open the review preparation session.");
        return;
      }
      // Consolidation may run on its own provider (Restart in…), so open the
      // tab with the agent that owns the session rather than the prepare model.
      if (!createTab(session.agent, options)) {
        setError(
          "The review preparation tab could not be opened. Close another tab if the workspace is at its limit, then try again.",
        );
        return;
      }
      setError(null);
    },
    [createTab],
  );

  useEffect(() => {
    if (!openAfterDelivery || !workflow || workflow.addressPromptPending === true) return;
    // Consumes the one-shot request in the step that acts on it: opening the
    // Address Findings tab (`createTab`) is a side effect that cannot run while rendering,
    // and the request must not survive to open a second tab.
    // oxlint-disable-next-line react/set-state-in-effect
    setOpenAfterDelivery(false);
    if (isActive && workflow.phase === "interactive")
      presentAddressFindingsSession(workflow, "automatic");
  }, [isActive, openAfterDelivery, presentAddressFindingsSession, workflow]);

  const run = async (command: () => Promise<NonNullable<typeof workflow>>) => {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      replaceWorkflow(await command());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  };

  /** Resolves to an error message, or null once the backend recorded the acceptance. */
  const acceptTest = async (
    itemId: string,
    reason: string,
    resultKey: string,
  ): Promise<string | null> => {
    if (pending || !workflow || !commands.acceptTest) return "Another action is still running";
    setPending(true);
    try {
      replaceWorkflow(await commands.acceptTest(workflow.id, itemId, reason, resultKey));
      return null;
    } catch (failure) {
      return failure instanceof Error ? failure.message : String(failure);
    } finally {
      setPending(false);
    }
  };

  /**
   * Stopping one reviewer is deliberately not the workflow-wide `run` gate: the
   * remaining reviewers keep working, and the backend answers with the
   * authoritative snapshot that already excludes this one.
   */
  const stopReviewer = async (reviewerId: string) => {
    if (stoppingReviewerId !== null || reviewerAction !== null || pending || !workflow) return;
    setStoppingReviewerId(reviewerId);
    setError(null);
    try {
      replaceWorkflow(await commands.stopReviewer(workflow.id, reviewerId));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStoppingReviewerId(null);
    }
  };

  const stopValidation = async () => {
    if (stoppingValidation || pending || !workflow || !commands.stopValidation) return;
    setStoppingValidation(true);
    setError(null);
    try {
      replaceWorkflow(await commands.stopValidation(workflow.id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStoppingValidation(false);
    }
  };

  const skipStep = async (step: MultiReviewSkippableStep) => {
    if (!workflow || !commands.skipStep || skippingStep !== null || pending) return;
    setSkippingStep(step);
    setError(null);
    try {
      replaceWorkflow(await commands.skipStep(workflow.id, step));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSkippingStep(null);
    }
  };

  const restartReviewerIn = async (
    reviewerId: string,
    selection: MultiReviewWorkflow["addressFindingsModel"],
  ) => {
    if (!workflow || !commands.restartReviewer || reviewerAction !== null || pending) return;
    setReviewerAction({ reviewerId, kind: "restart" });
    setRestartDialogError(null);
    try {
      replaceWorkflow(await commands.restartReviewer(workflow.id, reviewerId, selection));
      setRestartDialogReviewer(null);
    } catch (reason) {
      setRestartDialogError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setReviewerAction(null);
    }
  };

  const runReviewerAction = async (
    reviewerId: string,
    kind: "restart" | "unstick",
    command: MultiReviewCommands["restartReviewer"] | MultiReviewCommands["unstickReviewer"],
  ) => {
    if (!workflow || !command || reviewerAction !== null || stoppingReviewerId !== null || pending)
      return;
    setReviewerAction({ reviewerId, kind });
    setError(null);
    try {
      replaceWorkflow(await command(workflow.id, reviewerId));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setReviewerAction(null);
    }
  };

  const restartStep = async (
    kind: MultiReviewStepKind,
    model?: MultiReviewWorkflow["addressFindingsModel"],
  ) => {
    if (
      !workflow ||
      !commands.restartStep ||
      restartingStep !== null ||
      stepLifecycleAction !== null ||
      pending
    )
      return;
    setRestartingStep(kind);
    setError(null);
    setRestartDialogError(null);
    try {
      replaceWorkflow(
        await (model
          ? commands.restartStep(workflow.id, kind, model)
          : commands.restartStep(workflow.id, kind)),
      );
      if (model) setRestartDialogStep(null);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      if (model) setRestartDialogError(message);
    } finally {
      setRestartingStep(null);
    }
  };

  const runStepLifecycle = async (
    kind: MultiReviewStepKind,
    action: "pause" | "resume",
    command: MultiReviewCommands["pauseStep"] | MultiReviewCommands["resumeStep"],
  ) => {
    if (!workflow || !command || stepLifecycleAction !== null || restartingStep !== null || pending)
      return;
    setStepLifecycleAction({ kind, action });
    setError(null);
    try {
      replaceWorkflow(await command(workflow.id, kind));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStepLifecycleAction(null);
    }
  };

  // The backend commits the handoff intent and owns provider adoption, dispatch,
  // and retries. Presentation waits for the authoritative delivery acknowledgement
  // so the provider session is live and the address turn is ordered first.
  const addressAll = async () => {
    if (pending) return;
    setPending(true);
    setError(null);
    setPresentationNotice(null);
    try {
      // The workflow id is enough to record the intent. Eligibility, provider
      // adoption and prompt dispatch all belong to the backend; a stale local
      // snapshot or an unavailable tab presenter must never suppress the click.
      const handedOff = await commands.address(data.workflowId);
      replaceWorkflow(handedOff);
      if (mountedRef.current && isActiveRef.current) setOpenAfterDelivery(true);
    } catch (reason) {
      if (mountedRef.current) {
        setOpenAfterDelivery(false);
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (mountedRef.current) setPending(false);
    }
  };

  const openInteractiveAddressFindingsSession = async () => {
    if (pending || !workflow) return;
    setPending(true);
    setError(null);
    setPresentationNotice(null);
    try {
      // Opening is presentation-only. A pending dispatch is owned and retried
      // by the backend supervisor even when no review component is mounted.
      presentAddressFindingsSession(workflow, "manual");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(false);
    }
  };

  const startCustomAddressFindings = async (
    selection: MultiReviewWorkflow["addressFindingsModel"],
    prompt: string,
  ) => {
    if (customAddressFindingsPending) return;
    if (!workflow?.consolidatedReport) {
      setCustomAddressFindingsError("The consolidated review report is no longer available.");
      return;
    }
    setCustomAddressFindingsPending(true);
    setCustomAddressFindingsError(null);
    try {
      const customAddressFindings =
        commands.customAddressFindings ?? defaultCommands.customAddressFindings!;
      replaceWorkflow(await customAddressFindings(workflow.id, selection, prompt));
      if (mountedRef.current) {
        setCustomAddressFindingsError(null);
        setCustomAddressFindingsPromptOpen(false);
        if (isActiveRef.current) setOpenAfterDelivery(true);
      }
    } catch (reason) {
      if (mountedRef.current) {
        setCustomAddressFindingsError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (mountedRef.current) setCustomAddressFindingsPending(false);
    }
  };

  // The PR node reads the environment's pull request and the launched PR tab.
  const prUrl = useEnvironmentStore(
    (state) => state.getEnvironmentById(data.environmentId)?.prUrl ?? null,
  );
  const prState = useEnvironmentStore(
    (state) => state.getEnvironmentById(data.environmentId)?.prState ?? null,
  );
  // Tool rows in the inspector's transcript tails open files in this container.
  const containerId =
    useEnvironmentStore((state) => state.getEnvironmentById(data.environmentId)?.containerId) ??
    undefined;
  const cleanReviewPr = workflow?.phase === "ready" && multiReviewSkipsFix(workflow);
  // A delivered launch survives restarts as history, not as the rerun's outcome.
  const currentPrLaunch =
    workflow?.autoPrLaunch?.basis === "clean-review" && !cleanReviewPr
      ? undefined
      : workflow?.autoPrLaunch;
  const prTabId = workflow?.autoPrLaunch?.tabId;
  const prTabAgent = usePaneLayoutStore((state) =>
    prTabId
      ? state.findPaneWithTab(prTabId, data.environmentId)?.tabs.find((tab) => tab.id === prTabId)
          ?.nativeAgentData?.platform
      : undefined,
  );
  const prTabOpen = usePaneLayoutStore((state) =>
    prTabId ? state.findPaneWithTab(prTabId, data.environmentId) !== null : false,
  );
  const prAgentPhase = useMultiReviewPrPhase({
    environmentId: data.environmentId,
    tabId: prTabId,
    agent: prTabAgent,
    active: isActive && currentPrLaunch?.state === "launched" && !prUrl,
    loadSessionState: loadPrSessionState,
  });
  const openPrTab = useCallback(() => {
    if (!prTabId) return;
    const layout = workflowScope.store(paneLayoutStore).getState();
    const pane = layout.findPaneWithTab(prTabId, data.environmentId);
    if (!pane) return;
    layout.setActivePane(pane.id, data.environmentId);
    layout.setActiveTab(pane.id, prTabId, data.environmentId);
  }, [data.environmentId, prTabId, workflowScope]);
  // In the right-hand PR pane, so the review stays in view; GitHub on request.
  const viewPullRequest = useCallback(
    async (options?: { external?: boolean }) => {
      if (!prUrl) return;
      try {
        await openPullRequestUrl(prUrl, options);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    },
    [prUrl],
  );

  if (!workflow) {
    return (
      <div className="grid h-full place-items-center p-6 text-center">
        <div>
          {detailError ? (
            <AlertCircle className="mx-auto mb-3 size-6 text-failure" />
          ) : (
            <Loader2 className="mx-auto mb-3 size-6 animate-spin text-primary" />
          )}
          <p className="text-sm text-muted-foreground">
            {detailError ?? "Restoring Multi Review…"}
          </p>
          {detailError && (
            <Button className="mt-4" variant="outline" size="sm" onClick={hydrate}>
              <RefreshCw className="mr-2 size-3.5" />
              Retry
            </Button>
          )}
        </div>
      </div>
    );
  }

  const busy = isBusyPhase(workflow.phase);
  const reviewSessionStalled =
    (workflow.phase === "preparing" || workflow.phase === "consolidating") &&
    // A graph-engine review prepares in a session of its own (item 301).
    (workflow.engine === "graph" && workflow.phase === "preparing"
      ? workflow.preparationSession
      : (workflow.reviewSession ??
        (workflow.reviewModel || workflow.consolidationModel
          ? undefined
          : workflow.addressFindingsSession))
    )?.stalledSince !== undefined;
  const addressFindingsSessionStalled =
    workflow.phase === "addressing-findings" &&
    workflow.addressFindingsSession?.stalledSince !== undefined;
  const packageStatus = reviewPackageGenerationStep(workflow);
  const consolidationStatus = consolidationStep(workflow);
  const addressFindingsStatus = addressFindingsStep(workflow);
  const atTestStep = isMultiReviewTestStep(workflow);
  // A graph run opens the pull request only for a review it covers to the end.
  const graphOpensPr = workflow.engine === "graph" && !workflow.testing;
  const reviewSelection = workflow.reviewModel ?? workflow.addressFindingsModel;
  const consolidationSelection = workflow.consolidationModel ?? reviewSelection;
  const hasReviewSession = Boolean(multiReviewReviewSession(workflow)?.providerSessionId);
  const hasPreparationSession = Boolean(
    multiReviewReviewSession(workflow, "prepare")?.providerSessionId,
  );
  const hasAddressFindingsSession = Boolean(workflow.addressFindingsSession?.providerSessionId);
  const canCancel =
    workflow.phase !== "completed" &&
    workflow.phase !== "cancelled" &&
    workflow.phase !== "cancelling" &&
    workflow.phase !== "interactive";
  const lifecyclePending = stepLifecycleAction !== null;

  const inspectorTranscriptTabs = (nodeId: string, transcript: ReactNode, report: ReactNode) => (
    <InspectorTranscriptTabs
      transcript={transcript}
      report={report}
      tab={inspectorTabs[nodeId] ?? "transcript"}
      onTabChange={(tab) => setInspectorTabs((previous) => ({ ...previous, [nodeId]: tab }))}
    />
  );

  const stepView = ({
    key,
    kind,
    title,
    status,
    stalled,
    model,
    runtimeLabel,
    openLabel,
    openTitle,
    canOpen,
    onOpen,
    requireDirectActivation = false,
    canPause,
    canResume,
    showPauseAction = true,
    activityAt,
    details,
    splitDetails = false,
    report,
    severity,
    findingsLabel,
  }: {
    key: MultiReviewStepKey;
    kind: MultiReviewStepKind;
    title: string;
    status: MultiReviewStepStatus;
    stalled: boolean;
    model: MultiReviewWorkflow["addressFindingsModel"];
    runtimeLabel: string;
    openLabel: string;
    openTitle: string;
    canOpen: boolean;
    onOpen: () => void;
    requireDirectActivation?: boolean;
    canPause: boolean;
    canResume: boolean;
    showPauseAction?: boolean;
    activityAt?: number;
    details?: ReactNode;
    /** Puts the details beside the transcript on a wide inspector, not above it. */
    splitDetails?: boolean;
    report?: ReactNode;
    /** Severity counts shown on the node's face, as reviewers show theirs. */
    severity?: MultiReviewFlowNodeModel["severity"];
    findingsLabel?: string;
  }): MultiReviewFlowNodeView => {
    const runtime = multiReviewStepRuntimeParts(
      workflow,
      key,
      status.state === "running",
      runtimeClock.getNow(),
    );
    const bespoke = workflow.engine !== "graph";
    const ownsStep = kind === "address-findings" ? ownsAddressFindings(workflow) : bespoke;
    const canRestart = ownsStep && status.state !== "not-started" && Boolean(commands.restartStep);
    const restarting = restartingStep === kind;
    const restart = () => void restartStep(kind);
    const restartIn = () => {
      setRestartDialogError(null);
      setRestartDialogStep(kind);
    };
    const pause = () => void runStepLifecycle(kind, "pause", commands.pauseStep);
    const resume = () => void runStepLifecycle(kind, "resume", commands.resumeStep);
    const canSkip =
      kind === "address-findings" &&
      ownsStep &&
      Boolean(commands.skipStep) &&
      (workflow.phase === "addressing-findings" ||
        workflow.phase === "interactive" ||
        (workflow.phase === "paused" && workflow.pausedStep === "address-findings") ||
        (!atTestStep && multiReviewFailedAfterReport(workflow)));
    const skip = () => void skipStep("address-findings");
    const canRewind =
      (kind === "prepare" || kind === "address-findings") &&
      bespoke &&
      status.state !== "not-started" &&
      Boolean(commands.rewindCode);
    const rewind = () => codeRewind.open(kind, title);
    const access = multiReviewStepSessionAccess(workflow, kind);
    const transcriptTabs = inspectorTranscriptTabs(
      key,
      <StepTranscriptTail
        key={kind}
        workflowId={workflow.id}
        step={kind}
        access={{
          kind: access.kind,
          step: access.kind === "other-step" ? access.step : undefined,
        }}
        live={status.state === "running"}
        isActive={isActive}
        assistantLabel={title}
        containerId={containerId}
        loadTranscript={loadStepTranscript}
      />,
      report,
    );
    return {
      node: {
        id: key,
        kind: key,
        title,
        state: status.state,
        stalled,
        statusLabel: status.label,
        detail: modelDetail(model, true),
        runtime,
        runtimeLabel,
        pendingLabel:
          status.state === "not-started" ? flowPendingLabel("step", status.label) : undefined,
        statusWord: stepStatusWord(status, stalled),
        validation: key === "package" ? validationChips(workflow.validationRun) : undefined,
        severity,
        findingsLabel,
        error: multiReviewStepError(workflow, key, status),
        canOpen,
        onOpen,
        contextMenu: (
          <>
            <ContextMenuItem
              disabled={!canRestart || restarting || lifecyclePending}
              onSelect={restart}
            >
              {restarting ? <Loader2 className="animate-spin" /> : <RotateCcw />}
              Restart
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!canRestart || restarting || lifecyclePending}
              onSelect={restartIn}
            >
              <RotateCcw />
              Restart in…
            </ContextMenuItem>
            {canResume ? (
              <ContextMenuItem disabled={lifecyclePending || restarting} onSelect={resume}>
                {lifecyclePending ? <Loader2 className="animate-spin" /> : <Play />}
                Resume
              </ContextMenuItem>
            ) : showPauseAction ? (
              <ContextMenuItem
                disabled={!canPause || lifecyclePending || restarting}
                onSelect={pause}
              >
                {lifecyclePending ? <Loader2 className="animate-spin" /> : <Pause />}
                Pause
              </ContextMenuItem>
            ) : null}
            {canSkip ? (
              <ContextMenuItem disabled={skippingStep !== null || restarting} onSelect={skip}>
                <SkipForward />
                Skip Address Findings
              </ContextMenuItem>
            ) : null}
            {canRewind ? (
              <ContextMenuItem disabled={restarting || lifecyclePending} onSelect={rewind}>
                <History />
                Rewind code to here…
              </ContextMenuItem>
            ) : null}
          </>
        ),
      },
      actions: (
        <>
          <SessionOpenButton
            label={openLabel}
            title={openTitle}
            enabled={canOpen}
            onOpen={onOpen}
            requireDirectActivation={requireDirectActivation}
          />
          {canRestart ? (
            <>
              <Button
                variant="outline"
                size="sm"
                className={INSPECTOR_BUTTON_CLASS}
                disabled={restarting || lifecyclePending}
                onClick={restart}
              >
                {restarting ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="size-3.5" />
                )}
                Restart
              </Button>
              <Button
                variant="outline"
                size="sm"
                className={INSPECTOR_BUTTON_CLASS}
                disabled={restarting || lifecyclePending}
                onClick={restartIn}
              >
                Restart in…
              </Button>
            </>
          ) : null}
          {canResume ? (
            <Button
              variant="outline"
              size="sm"
              className={INSPECTOR_BUTTON_CLASS}
              disabled={lifecyclePending || restarting}
              onClick={resume}
            >
              <Play className="size-3.5" />
              Resume
            </Button>
          ) : showPauseAction && canPause ? (
            <Button
              variant="outline"
              size="sm"
              className={INSPECTOR_BUTTON_CLASS}
              disabled={lifecyclePending || restarting}
              onClick={pause}
            >
              <Pause className="size-3.5" />
              Pause
            </Button>
          ) : null}
          {canSkip ? (
            <Button
              variant="outline"
              size="sm"
              className={INSPECTOR_BUTTON_CLASS}
              disabled={skippingStep !== null || restarting}
              onClick={skip}
            >
              <SkipForward className="size-3.5" />
              Skip
            </Button>
          ) : null}
          {canRewind ? (
            <Button
              variant="outline"
              size="sm"
              className={INSPECTOR_BUTTON_CLASS}
              disabled={restarting || lifecyclePending}
              onClick={rewind}
            >
              <History className="size-3.5" />
              Rewind code to here…
            </Button>
          ) : null}
        </>
      ),
      body: (
        <div className="flex flex-1 flex-col space-y-4">
          <StepFacts model={model} runtime={runtime} status={status} />
          {splitDetails ? (
            // Keep the transcript mounted as validation arrives. Split only
            // once both columns fit at a readable width; stack otherwise.
            // The split turns the column into a row rather than switching to
            // grid: WebKit rebuilds the boxes under a `display` change and puts
            // a container query scroller (the transcript tail) back at the top.
            <div
              data-testid="multi-review-step-split"
              className={cn("flex flex-1 flex-col gap-4", details && "@min-[88rem]:flex-row")}
            >
              <div
                className="min-w-0 @min-[88rem]:flex-[1_1_0px] @min-[88rem]:self-start"
                hidden={!details}
              >
                {details}
              </div>
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">{transcriptTabs}</div>
            </div>
          ) : (
            <>
              {details}
              {transcriptTabs}
            </>
          )}
        </div>
      ),
      activityAt,
    };
  };

  const packageView = stepView({
    key: "package",
    kind: "prepare",
    title: "Review package",
    status: packageStatus,
    stalled: workflow.phase === "preparing" && !atTestStep && reviewSessionStalled,
    model: reviewSelection,
    runtimeLabel: "Review package generation runtime",
    openLabel: "Open review package generation session",
    openTitle: stepOpenTitle(
      packageStatus,
      hasPreparationSession,
      "review package generation",
      "Review package generation has not started yet",
    ),
    canOpen: packageStatus.state !== "not-started" && hasPreparationSession && Boolean(createTab),
    onOpen: () => presentReviewSession(workflow, "prepare"),
    requireDirectActivation: true,
    canPause: workflow.phase === "preparing" && !atTestStep && Boolean(commands.pauseStep),
    canResume:
      workflow.phase === "paused" &&
      workflow.pausedStep === "prepare" &&
      !atTestStep &&
      Boolean(commands.resumeStep),
    activityAt: latestActivityAt(
      workflow.stepRuntimes?.prepare,
      workflow.testing ? undefined : workflow.validationRun,
    ),
    splitDetails: true,
    // A review that tests after its fixes shows its run on the Test step.
    details: workflow.testing ? (
      <p className="text-xs text-foreground/85">
        Nothing is tested before the reviewers. This step lists the tests the change needs; they run
        once, after the fixes.
      </p>
    ) : workflow.validationRun ? (
      <ReviewValidationStatus
        environmentId={data.environmentId}
        run={workflow.validationRun}
        reviewPackage={workflow.reviewPackage}
        onStop={
          commands.stopValidation &&
          workflow.phase === "preparing" &&
          (workflow.validationRun.status === "planned" ||
            workflow.validationRun.status === "running")
            ? () => void stopValidation()
            : undefined
        }
        stopping={
          stoppingValidation ||
          (workflow.phase === "preparing" &&
            (workflow.validationRun.status === "planned" ||
              workflow.validationRun.status === "running") &&
            workflow.validationStopRequested === true)
        }
      />
    ) : null,
  });

  const consolidationSandboxOff = workflow.stepRuntimes?.consolidate?.commandSandboxOff;
  const consolidationView = stepView({
    key: "consolidation",
    kind: "consolidate",
    title: "Consolidation",
    status: consolidationStatus,
    stalled: workflow.phase === "consolidating" && reviewSessionStalled,
    model: consolidationSelection,
    runtimeLabel: "Consolidation runtime",
    openLabel: "Open consolidation session",
    openTitle: stepOpenTitle(
      consolidationStatus,
      hasReviewSession,
      "consolidation",
      "Consolidation starts after the independent reviews finish",
    ),
    canOpen: consolidationStatus.state !== "not-started" && hasReviewSession && Boolean(createTab),
    onOpen: () => presentReviewSession(workflow, "consolidate"),
    requireDirectActivation: true,
    canPause: workflow.phase === "consolidating" && Boolean(commands.pauseStep),
    canResume:
      workflow.phase === "paused" &&
      workflow.pausedStep === "consolidate" &&
      Boolean(commands.resumeStep),
    activityAt: latestActivityAt(workflow.stepRuntimes?.consolidate),
    // The merged report's issues, counted the way each reviewer's are.
    severity: workflow.consolidatedReport
      ? severityCounts(workflow.consolidatedReport.issues)
      : undefined,
    findingsLabel: workflow.consolidatedReport
      ? `${findingCountLabel(workflow.consolidatedReport.issues.length, "issue")}, ${findingCountLabel(workflow.consolidatedReport.testCoverageGaps.length, "coverage gap")}`
      : undefined,
    details:
      workflow.consolidatedReport || consolidationSandboxOff ? (
        <div className="space-y-2">
          {workflow.consolidatedReport ? (
            <p className="text-xs text-foreground/85">
              {findingCountLabel(workflow.consolidatedReport.issues.length, "issue")} ·{" "}
              {findingCountLabel(
                workflow.consolidatedReport.testCoverageGaps.length,
                "coverage gap",
              )}
              .
            </p>
          ) : null}
          {consolidationSandboxOff ? (
            <CommandSandboxOffNote
              reason={consolidationSandboxOff}
              testId="multi-review-consolidation-sandbox-off"
            />
          ) : null}
        </div>
      ) : null,
    report: workflow.consolidatedReport ? (
      <StructuredReviewReportView
        report={workflow.consolidatedReport}
        heading="Consolidated Multi Review"
        testCoverage={reviewTestCoverageMode(workflow.reviewTestCoverage)}
        collapsibleSections
        sectionExpansionKey={`multi-review/${workflow.id}/consolidated-report-section`}
      />
    ) : null,
  });

  const addressFindingsView = stepView({
    key: "fix",
    kind: "address-findings",
    title: "Address Findings",
    status: addressFindingsStatus,
    stalled: workflow.phase === "addressing-findings" && addressFindingsSessionStalled,
    model: workflow.addressFindingsModel,
    runtimeLabel: "Address Findings runtime",
    openLabel: "Open Address Findings model session",
    openTitle: stepOpenTitle(
      addressFindingsStatus,
      hasAddressFindingsSession,
      "fix",
      "The Address Findings session starts once the consolidated findings are sent to the Address Findings model",
    ),
    canOpen:
      addressFindingsStatus.state !== "not-started" &&
      hasAddressFindingsSession &&
      Boolean(createTab),
    onOpen: () => presentAddressFindingsSession(workflow, "manual"),
    canPause: workflow.phase === "addressing-findings" && Boolean(commands.pauseStep),
    canResume:
      workflow.phase === "paused" &&
      workflow.pausedStep === "address-findings" &&
      Boolean(commands.resumeStep),
    showPauseAction: false,
    activityAt: latestActivityAt(workflow.stepRuntimes?.["address-findings"]),
    details: workflow.addressFindingsResult ? (
      <p className="text-xs text-foreground/85">{workflow.addressFindingsResult.summary}</p>
    ) : null,
  });

  const testView = multiReviewTestView({
    workflow,
    pending: pending || lifecyclePending,
    stopping: stoppingValidation,
    onRun: commands.runTests
      ? (all) => void run(() => commands.runTests!(workflow.id, all))
      : undefined,
    onAccept: commands.acceptTest ? acceptTest : undefined,
    onStop: commands.stopValidation ? () => void stopValidation() : undefined,
    onPause: commands.pauseStep
      ? () => void runStepLifecycle("prepare", "pause", commands.pauseStep)
      : undefined,
    onResume: commands.resumeStep
      ? () => void runStepLifecycle("prepare", "resume", commands.resumeStep)
      : undefined,
  });

  const prStatus = pullRequestStep({
    autoPr: workflow.autoPr === true,
    launch: currentPrLaunch,
    prUrl: prUrl,
    prState: prState,
    agentPhase: prAgentPhase,
    upstreamComplete: testView
      ? testView.node.state === "complete"
      : cleanReviewPr
        ? consolidationStatus.state === "complete"
        : addressFindingsStatus.state === "complete",
    graphEngine: graphOpensPr,
    tested: testView !== null,
  });
  const canOpenPrTab = workflow.autoPrLaunch?.state === "launched" && prTabOpen;
  const prLaunchNotice = currentPrLaunch
    ? autoPrLaunchNotice(
        currentPrLaunch,
        graphOpensPr,
        testView ? multiReviewTestsEnded(workflow) : undefined,
      ).text
    : null;
  const prView: MultiReviewFlowNodeView = {
    node: {
      id: "pr",
      kind: "pr",
      title: "Pull request",
      state: prStatus.state,
      stalled: false,
      statusLabel: prStatus.label,
      detail: pullRequestDetail(prUrl, workflow.targetBranch),
      runtime: null,
      runtimeLabel: "Pull request",
      pendingLabel: prStatus.pendingLabel,
      statusWord: prStatus.statusWord,
      error: prStatus.error,
      canOpen: canOpenPrTab,
      onOpen: openPrTab,
      contextMenu: (
        <>
          <ContextMenuItem disabled={!canOpenPrTab} onSelect={openPrTab}>
            <ExternalLink />
            Open PR session
          </ContextMenuItem>
          <ContextMenuItem disabled={!prUrl} onSelect={() => void viewPullRequest()}>
            <GitPullRequest />
            View pull request
          </ContextMenuItem>
          <ContextMenuItem
            disabled={!prUrl}
            onSelect={() => void viewPullRequest({ external: true })}
          >
            <ExternalLink />
            Open on GitHub
          </ContextMenuItem>
        </>
      ),
    },
    actions: (
      <>
        <SessionOpenButton
          label="Open PR session"
          title={
            graphOpensPr
              ? "The graph run's pull request step opens it; there is no PR session"
              : canOpenPrTab
                ? "Show the PR agent's tab"
                : workflow.autoPrLaunch?.state === "launched"
                  ? "The PR agent's tab is no longer open"
                  : "The PR agent has not been launched"
          }
          enabled={canOpenPrTab}
          onOpen={openPrTab}
        />
        {prUrl ? (
          <Button
            variant="outline"
            size="sm"
            className={INSPECTOR_BUTTON_CLASS}
            title={prUrl}
            onClick={(event) => void viewPullRequest({ external: event.metaKey || event.ctrlKey })}
          >
            <GitPullRequest className="size-3.5" />
            View pull request
          </Button>
        ) : null}
      </>
    ),
    body: (
      <div className="space-y-3">
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
          <dt className="text-muted-foreground">Target</dt>
          <dd className="truncate font-mono">{workflow.targetBranch}</dd>
          <dt className="text-muted-foreground">Pull request</dt>
          <dd className="truncate">
            {prUrl ? <span className="font-mono">{prUrl}</span> : "None detected yet"}
          </dd>
          <dt className="text-muted-foreground">Automatic</dt>
          <dd>{workflow.autoPr === true ? "On" : "Off"}</dd>
        </dl>
        <p className="text-xs text-foreground/85">{prLaunchNotice ?? prStatus.label}</p>
        {workflow.autoPrLaunch && !currentPrLaunch ? (
          <p className="text-xs text-muted-foreground">
            The previous automatic PR launch ({workflow.autoPrLaunch.state}) belongs to an earlier
            review.
          </p>
        ) : null}
      </div>
    ),
  };

  const reviewerRestartable =
    (workflow.phase === "reviewing" ||
      workflow.phase === "consolidating" ||
      workflow.phase === "ready" ||
      workflow.phase === "addressing-findings" ||
      workflow.phase === "interactive" ||
      workflow.phase === "completed" ||
      workflow.phase === "failed") &&
    workflow.activeRequest?.kind !== "prepare" &&
    !(workflow.reviewSnapshotStale === true && workflow.reviewPackage);
  const reviewerActionsBlocked = reviewerAction !== null || stoppingReviewerId !== null || pending;

  const reviewerViews = workflow.reviewers.map((reviewer, index): MultiReviewFlowNodeView => {
    const name = `Reviewer ${index + 1}`;
    const note = reviewerStatusNote(reviewer);
    const stalled = reviewer.status === "running" && Boolean(reviewer.stalledSince);
    const runtime = runtimeParts(reviewer, reviewer.status === "running", runtimeClock.getNow());
    const stoppable =
      workflow.engine !== "graph" &&
      workflow.phase === "reviewing" &&
      (reviewer.status === "pending" || reviewer.status === "running");
    const canUnstick =
      workflow.phase === "reviewing" &&
      reviewer.status === "running" &&
      Boolean(reviewer.providerSessionId) &&
      reviewer.dispatchState === "sent";
    const pendingAction = reviewerAction?.reviewerId === reviewer.id ? reviewerAction.kind : null;
    const canOpen = Boolean(reviewer.providerSessionId) && Boolean(openReviewer || createTab);
    const open = () => {
      if (openReviewer) {
        openReviewer(reviewer.id, index);
        return;
      }
      createTab?.("multi-review", {
        multiReviewId: workflow.id,
        multiReviewReviewerId: reviewer.id,
        displayTitle: name,
      });
    };
    const restart = () => void runReviewerAction(reviewer.id, "restart", commands.restartReviewer);
    const restartIn = () => {
      setRestartDialogError(null);
      setRestartDialogReviewer({
        id: reviewer.id,
        name,
        selection: {
          agent: reviewer.agent,
          model: reviewer.model,
          ...(reviewer.reasoningEffort ? { reasoningEffort: reviewer.reasoningEffort } : {}),
          ...(typeof reviewer.fastMode === "boolean" ? { fastMode: reviewer.fastMode } : {}),
        },
      });
    };
    const canSkipReview = stoppable && Boolean(commands.skipStep);
    const unstick = () => void runReviewerAction(reviewer.id, "unstick", commands.unstickReviewer);
    const stop = () => void stopReviewer(reviewer.id);
    const findings = reviewer.report
      ? `${findingCountLabel(reviewer.report.issues.length, "issue")}, ${findingCountLabel(reviewer.report.testCoverageGaps.length, "coverage gap")}`
      : undefined;
    const provisional = reviewerProvisionalSummary(reviewer);
    return {
      node: {
        id: `reviewer:${reviewer.id}`,
        kind: "reviewer",
        title: `${name} · ${reviewer.agent}`,
        state: reviewerFlowState(reviewer.status),
        stalled,
        statusLabel: reviewerStatusLabel(reviewer, workflow.reviewers),
        // The focus the reviewer ran with, as recorded at launch.
        detail: reviewer.lens
          ? `${modelDetail(reviewer, false)} · Focus: ${reviewer.lens.label}`
          : modelDetail(reviewer, false),
        runtime,
        runtimeLabel: `${name} runtime and token usage`,
        pendingLabel:
          reviewer.status === "pending"
            ? reviewerPendingLabel(reviewer, workflow.reviewers)
            : undefined,
        statusWord: reviewerStatusWord(reviewer),
        // A reviewer that could not review shows its own reason under that status.
        error:
          reviewer.status === "failed"
            ? (reviewerBlockedReason(reviewer) ?? reviewer.error)
            : undefined,
        // A failed or stopped reviewer can still have filed a partial report.
        severity: reviewer.report ? severityCounts(reviewer.report.issues) : undefined,
        findingsLabel: findings,
        canOpen,
        onOpen: open,
        contextMenu: (
          <>
            <ContextMenuItem
              disabled={!reviewerRestartable || reviewerActionsBlocked || !commands.restartReviewer}
              onSelect={restart}
            >
              {pendingAction === "restart" ? <Loader2 className="animate-spin" /> : <RotateCcw />}
              Restart
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!reviewerRestartable || reviewerActionsBlocked || !commands.restartReviewer}
              onSelect={restartIn}
            >
              <RotateCcw />
              Restart in…
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!canUnstick || reviewerActionsBlocked || !commands.unstickReviewer}
              onSelect={unstick}
            >
              {pendingAction === "unstick" ? <Loader2 className="animate-spin" /> : <Play />}
              Unstick
            </ContextMenuItem>
            <ContextMenuItem disabled={!stoppable || reviewerActionsBlocked} onSelect={stop}>
              {stoppingReviewerId === reviewer.id ? (
                <Loader2 className="animate-spin" />
              ) : (
                <Square />
              )}
              Stop
            </ContextMenuItem>
            {canSkipReview ? (
              <ContextMenuItem
                disabled={skippingStep !== null || reviewerActionsBlocked}
                onSelect={() => void skipStep("review")}
              >
                <SkipForward />
                Skip remaining reviewers
              </ContextMenuItem>
            ) : null}
          </>
        ),
      },
      actions: (
        <>
          <SessionOpenButton
            label={reviewerTranscriptLabel(reviewer, index)}
            title={canOpen ? "Open this reviewer's read-only transcript in a new tab" : undefined}
            enabled={canOpen}
            onOpen={open}
          />
          {reviewerRestartable && commands.restartReviewer ? (
            <Button
              variant="outline"
              size="sm"
              className={INSPECTOR_BUTTON_CLASS}
              aria-label={`Restart ${name}`}
              title="Restart this reviewer from the beginning in a fresh session"
              disabled={reviewerActionsBlocked}
              onClick={restart}
            >
              {pendingAction === "restart" ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <RotateCcw className="size-3.5" />
              )}
              Restart
            </Button>
          ) : null}
          {reviewerRestartable && commands.restartReviewer ? (
            <Button
              variant="outline"
              size="sm"
              className={INSPECTOR_BUTTON_CLASS}
              aria-label={`Restart ${name} in another model`}
              title="Restart this reviewer on another agent or model"
              disabled={reviewerActionsBlocked}
              onClick={restartIn}
            >
              Restart in…
            </Button>
          ) : null}
          {canUnstick && commands.unstickReviewer ? (
            <Button
              variant="outline"
              size="sm"
              className={INSPECTOR_BUTTON_CLASS}
              aria-label={`Unstick ${name}`}
              title='Stop the current turn, then send "Please continue"'
              disabled={reviewerActionsBlocked}
              onClick={unstick}
            >
              {pendingAction === "unstick" ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Play className="size-3.5" />
              )}
              Unstick
            </Button>
          ) : null}
          {stoppable ? (
            <Button
              variant="outline"
              size="sm"
              className={`${INSPECTOR_BUTTON_CLASS} hover:text-failure`}
              aria-label={`Stop ${name}`}
              title="Stop this reviewer; the review continues without it"
              disabled={reviewerActionsBlocked}
              onClick={stop}
            >
              {stoppingReviewerId === reviewer.id ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Square className="size-3.5" />
              )}
              Stop
            </Button>
          ) : null}
        </>
      ),
      body: (
        <div className="flex flex-1 flex-col space-y-3">
          <p className="truncate text-xs text-muted-foreground">
            {modelDetail(reviewer, true)} · Read only
            {runtime ? <LiveRuntimeSuffix runtime={runtime} /> : null}
          </p>
          {reviewer.resultSubmission && reviewer.resultSubmission !== "preparing" ? (
            <WorkflowResultStatus state={reviewer.resultSubmission} kind="review-report" />
          ) : null}
          {reviewer.commandSandboxOff ? (
            <CommandSandboxOffNote
              reason={reviewer.commandSandboxOff}
              testId={`multi-reviewer-sandbox-off-${reviewer.id}`}
            />
          ) : null}
          {/* The workflow error generalizes a shared cause; this is the only
          place the reviewer's own outcome is legible. */}
          {note ? (
            <p
              className={`max-h-16 overflow-x-hidden overflow-y-auto overscroll-contain break-words whitespace-normal pr-1 text-xs [overflow-wrap:anywhere] ${NOTE_TONE_CLASS[note.tone]}`}
              data-testid={`multi-reviewer-note-${reviewer.id}`}
              title={note.text}
            >
              {note.text}
            </p>
          ) : null}
          {inspectorTranscriptTabs(
            `reviewer:${reviewer.id}`,
            <ReviewerTranscriptTail
              key={reviewer.id}
              workflowId={workflow.id}
              reviewerId={reviewer.id}
              hasSession={Boolean(reviewer.providerSessionId)}
              live={reviewer.status === "running" || reviewer.status === "pending"}
              isActive={isActive}
              assistantLabel={name}
              containerId={containerId}
              loadTranscript={loadReviewerTranscript}
            />,
            reviewer.report ? (
              <StructuredReviewReportView
                report={reviewer.report}
                heading="Reviewer report"
                testCoverage={reviewTestCoverageMode(workflow.reviewTestCoverage)}
                collapsibleSections
                showRawJson={false}
                sectionExpansionKey={`multi-review/${workflow.id}/reviewer/${reviewer.id}/report-section`}
              />
            ) : null,
          )}
          {findings ? <p className="text-xs text-muted-foreground">{findings}</p> : null}
          {provisional ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid={`multi-reviewer-provisional-${reviewer.id}`}
            >
              {provisional}
            </p>
          ) : null}
        </div>
      ),
      activityAt: latestActivityAt(reviewer),
    };
  });

  const views = [
    packageView,
    ...reviewerViews,
    consolidationView,
    addressFindingsView,
    ...(testView ? [testView] : []),
    prView,
  ];
  const stage = { package: 0, reviewer: 1, consolidation: 2, fix: 3, test: 4, pr: 5 } as const;
  const defaultSelectionId = defaultFlowSelection(
    views.map((view) => ({
      id: view.node.id,
      state: view.node.state,
      stage: stage[view.node.kind],
      activityAt: view.activityAt,
    })),
  );
  // A reviewer that left the panel (or a stale pick) falls back to the default.
  const selected =
    views.find((view) => view.node.id === selectedNodeId) ??
    views.find((view) => view.node.id === defaultSelectionId) ??
    packageView;
  const edges = multiReviewFlowEdges({
    package: packageView.node.state,
    reviewers: reviewerViews.map((view) => view.node.state),
    consolidation: consolidationView.node.state,
    fix: addressFindingsView.node.state,
    ...(testView ? { test: testView.node.state } : {}),
    pr: prView.node.state,
    prFromConsolidation: workflow.testing ? multiReviewSkipsFix(workflow) : cleanReviewPr,
  });
  const { findings, reviewerCount, provisionalCount } = mergeReviewerFindings(workflow.reviewers);
  const totalTokens = multiReviewTotalTokens(workflow);
  const headerStalled = reviewSessionStalled || addressFindingsSessionStalled;

  const notices: ReactNode[] = [];
  // Warnings float at the top right of the tab instead of filling a strip.
  const floatingNotices: ReactNode[] = [];
  if (headerStalled) {
    const stalledTitle = reviewSessionStalled
      ? "Review preparation model appears stalled"
      : "Address Findings model appears stalled";
    floatingNotices.push(
      <FloatingNotice
        key="stalled"
        tone="warning"
        label="No recent activity"
        summary={stalledTitle}
        role="status"
        aria-live="polite"
      >
        <p className="font-medium">{stalledTitle}</p>
        <p className="mt-1 text-muted-foreground">
          No new activity has arrived. Cancel now, or wait for the workflow to stop automatically
          and then retry.
        </p>
      </FloatingNotice>,
    );
  }
  if (workflow.reviewWorktreeChanged === true) {
    floatingNotices.push(
      <FloatingNotice
        key="worktree-changed"
        tone="warning"
        label="Review may be out of date"
        summary="The worktree changed during this review."
        data-testid="multi-review-worktree-changed"
      >
        The worktree changed during this review. The review carried on, so its report may not
        describe the code as it is now.
      </FloatingNotice>,
    );
  }
  if (workflow.reviewSnapshotStale === true && !workflow.reviewPackage) {
    floatingNotices.push(
      <FloatingNotice
        key="snapshot-stale"
        tone="warning"
        label="Worktree changed"
        summary="The repository worktree changed after this Multi Review started."
      >
        The repository worktree changed after this Multi Review started. The review continued, so
        reviewer reports may reflect different worktree states.
      </FloatingNotice>,
    );
  }
  if (workflow.engine === "graph" && workflow.graphRun) {
    const runId = workflow.graphRun.runId;
    notices.push(
      <div
        key="graph-engine"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/30 p-3 text-sm text-muted-foreground"
      >
        <span>
          {graphRunLive(workflow)
            ? "This review runs on the graph runtime. Restart, pause and stop its steps from its graph run."
            : "This review ran on the graph runtime."}
        </span>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            requestGraphRunView(
              {
                runId,
                projectId: workflow.projectId,
                environmentId: workflow.environmentId,
                mock: false,
                title: "Multi Review",
              },
              workflowScope,
            )
          }
        >
          Open graph run
        </Button>
      </div>,
    );
  }
  const reviewerStartFailures = workflow.reviewers.flatMap((reviewer, index) =>
    reviewerCouldNotStart(reviewer)
      ? [{ name: `Reviewer ${index + 1}`, agent: reviewer.agent, error: reviewer.error }]
      : [],
  );
  if (reviewerStartFailures.length > 0) {
    notices.push(
      <ReviewerStartFailureNotice
        key="reviewer-start-failures"
        failures={reviewerStartFailures}
        panelSize={workflow.reviewers.length}
      />,
    );
  }
  if (detailOmittedRevision !== undefined || detailError) {
    notices.push(
      <div
        key="workflow-detail"
        className="flex flex-wrap items-center gap-2 rounded-lg border border-border/60 bg-muted/30 p-3 text-sm"
      >
        <span role="status">{detailError ?? "Loading Multi Review details…"}</span>
        {detailError && (
          <Button variant="outline" size="sm" onClick={hydrate}>
            <RefreshCw className="mr-2 size-3.5" />
            Retry
          </Button>
        )}
      </div>,
    );
  }
  if (error || workflow.error) {
    notices.push(
      <div
        key="error"
        className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-failure"
      >
        {error ?? workflow.error}
      </div>,
    );
  }
  if (presentationNotice || workflow.presentationError) {
    const presentation = presentationNotice ?? workflow.presentationError ?? "";
    floatingNotices.push(
      <FloatingNotice
        key="presentation"
        tone="warning"
        label="Display problem"
        summary={presentation}
      >
        {presentation}
      </FloatingNotice>,
    );
  }
  if (workflow.addressPromptPending === true && !workflow.error) {
    notices.push(
      <div
        key="address-pending"
        className="rounded-lg border border-border/60 bg-muted/30 p-3 text-sm text-muted-foreground"
      >
        The Address Findings request was recorded and is being delivered in the background.
      </div>,
    );
  }
  if (
    workflow.autoPrLaunch &&
    (workflow.autoPrLaunch.state !== "launched" ||
      workflow.autoPrLaunch.basis === "clean-review") &&
    (workflow.autoPrLaunch.basis !== "clean-review" || cleanReviewPr)
  ) {
    notices.push(
      <AutoPrLaunchNotice
        key="auto-pr"
        launch={workflow.autoPrLaunch}
        graphEngine={graphOpensPr}
        tested={testView ? multiReviewTestsEnded(workflow) : undefined}
      />,
    );
  }

  return (
    <RuntimeClockContext.Provider value={runtimeClock}>
      <div ref={setTabRoot} className="relative flex h-full min-h-0 flex-col bg-background">
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-divider px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-cyan-400/25 bg-cyan-500/10 text-cyan-300">
              <StackedEyes className="size-5" />
            </span>
            <div className="min-w-0">
              <h1 className="truncate text-sm font-semibold">Multi Review</h1>
              <p
                className={`truncate text-xs ${headerStalled ? "text-amber-500" : "text-muted-foreground"}`}
              >
                {/* The phase as data, whatever the copy says: the busy live
                    profile (scripts/recurring-live-ab-busy-clients.ts) times
                    workflow progress by what this header shows. */}
                <span
                  data-testid="multi-review-phase"
                  data-phase={workflow.phase}
                  data-workflow-id={workflow.id}
                >
                  {reviewSessionStalled
                    ? "No activity from the review preparation model"
                    : addressFindingsSessionStalled
                      ? "No activity from the Address Findings model"
                      : phaseCopy(workflow)}
                </span>
                <MultiReviewElapsed
                  workflow={workflow}
                  running={hasLiveClock}
                  clock={runtimeClock}
                />
                {totalTokens !== null ? (
                  <span data-testid="multi-review-total-tokens">
                    {" · "}
                    <span className="font-mono tabular-nums">
                      {formatTokenCount(totalTokens)}
                    </span>{" "}
                    tokens
                  </span>
                ) : null}
              </p>
              {workflow.activeRequest?.resultSubmission && (
                <WorkflowResultStatus
                  state={workflow.activeRequest.resultSubmission}
                  kind={
                    workflow.activeRequest.kind === "prepare"
                      ? "validation-plan"
                      : workflow.activeRequest.kind === "consolidate"
                        ? "consolidated-review"
                        : "address-findings-result"
                  }
                  className="mt-0.5"
                />
              )}
            </div>
          </div>
          {busy && <Loader2 className="size-4 shrink-0 animate-spin text-primary" />}
        </header>

        <FloatingNoticeLayer>
          {floatingNotices}
          <OverviewScroll>
            <div className="@container flex min-h-full flex-col">
              {notices.length > 0 ? (
                <div className="space-y-2 border-b border-divider px-4 py-3 sm:px-6">{notices}</div>
              ) : null}
              <MultiReviewFlowGraph
                packageNode={packageView.node}
                reviewerNodes={reviewerViews.map((view) => view.node)}
                consolidationNode={consolidationView.node}
                addressFindingsNode={addressFindingsView.node}
                testNode={testView?.node}
                prNode={prView.node}
                edges={edges}
                reviewLabel={reviewerColumnLabel(workflow.reviewers)}
                reviewTitle={reviewerProgressSummary(workflow.reviewers)}
                selectedId={selected.node.id}
                onSelect={(id) => {
                  setSelectedNodeId(id);
                  if (id === testView?.node.id) showInspector();
                }}
                panelId={panelId}
                viewKey={workflow.id}
                fullscreenContainer={tabRoot}
                isActive={isActive}
              />
              {/* The body's row takes the rest of the window, so a transcript can
              fill it down to the footer. */}
              <div className="grid min-h-80 flex-1 grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_1fr] px-4 py-4 sm:px-6">
                {/* Sits beside the inspector header, and stays in view while the
                inspector scrolls. */}
                <MultiReviewFindingsBadge
                  isActive={isActive}
                  findings={findings}
                  reviewerCount={reviewerCount}
                  provisionalCount={provisionalCount}
                  className="sticky top-3 z-20 col-start-2 row-span-2 row-start-1 ml-3 self-start"
                />
                <FlowInspectorPanel
                  panelId={panelId}
                  selectedId={selected.node.id}
                  testId="multi-review-inspector"
                  className="col-span-full row-span-2 row-start-1 grid min-w-0 grid-cols-subgrid grid-rows-subgrid"
                >
                  <div className="col-start-1 row-start-1 min-w-0">
                    <MultiReviewInspectorHeader node={selected.node} actions={selected.actions} />
                  </div>
                  {/* Full width: the badge only overlaps it once stuck. */}
                  <div className="col-span-full row-start-2 flex min-w-0 flex-col">
                    {selected.body}
                  </div>
                </FlowInspectorPanel>
              </div>
            </div>
          </OverviewScroll>
        </FloatingNoticeLayer>

        <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/60 bg-background/90 px-4 py-3 sm:px-5">
          {workflow.phase === "failed" &&
            (workflow.engine !== "graph" ||
              (ownsAddressFindings(workflow) && multiReviewFailedAfterReport(workflow))) && (
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => void run(() => commands.retry(workflow.id))}
              >
                <RefreshCw className="mr-2 size-4" />
                Retry failed stage
              </Button>
            )}
          {canCancel && (
            <Button
              variant="outline"
              disabled={pending}
              onClick={() => void run(() => commands.cancel(workflow.id))}
            >
              <Square className="mr-2 size-4" />
              {workflow.phase === "ready" || workflow.phase === "failed" ? "Abandon" : "Cancel"}
            </Button>
          )}
          {workflow.phase === "interactive" &&
            workflow.addressPromptPending !== true &&
            workflow.addressFindingsSession?.providerSessionId && (
              <Button
                variant="outline"
                disabled={pending || !createTab}
                onClick={() => {
                  void openInteractiveAddressFindingsSession();
                }}
              >
                Open Address Findings session
              </Button>
            )}
          {commands.runTests && canRunMultiReviewTests(workflow) && (
            <Button
              variant="outline"
              disabled={pending}
              title={runTestsTitle(workflow)}
              onClick={() =>
                void run(() => commands.runTests!(workflow.id, runsAllTests(workflow)))
              }
            >
              <FlaskConical className="mr-2 size-4" />
              {runTestsLabel(workflow)}
            </Button>
          )}
          {workflow.phase === "interactive" && workflow.testing?.outcome === "blocked" && (
            <Button disabled={pending} onClick={() => void addressAll()}>
              <Wrench className="mr-2 size-4" />
              Address failed tests
            </Button>
          )}
          {workflow.phase === "ready" && (
            <>
              <Button disabled={pending} onClick={() => void addressAll()}>
                <Wrench className="mr-2 size-4" />
                Address Findings
              </Button>
              <Button
                disabled={pending}
                onClick={() => {
                  setCustomAddressFindingsError(null);
                  setCustomAddressFindingsPromptOpen(true);
                }}
                aria-label="Custom Address Findings prompt"
                title="Custom Address Findings prompt"
              >
                ...
              </Button>
            </>
          )}
        </footer>
        <MultiReviewAddressFindingsPromptDialog
          open={customAddressFindingsPromptOpen}
          onOpenChange={(open) => {
            setCustomAddressFindingsPromptOpen(open);
            if (!open) setCustomAddressFindingsError(null);
          }}
          catalog={modelCatalog}
          defaultSelection={workflow.addressFindingsModel}
          error={customAddressFindingsError}
          busy={customAddressFindingsPending}
          onSubmit={startCustomAddressFindings}
        />
        {codeRewind.dialog}
        {restartDialogReviewer ? (
          <ModelRestartDialog
            open
            onOpenChange={(open) => {
              if (!open) {
                setRestartDialogReviewer(null);
                setRestartDialogError(null);
              }
            }}
            stepLabel={restartDialogReviewer.name}
            catalog={modelCatalog}
            defaultSelection={restartDialogReviewer.selection}
            error={restartDialogError}
            busy={reviewerAction?.reviewerId === restartDialogReviewer.id}
            onSubmit={(selection) => void restartReviewerIn(restartDialogReviewer.id, selection)}
          />
        ) : null}
        {restartDialogStep ? (
          <MultiReviewRestartDialog
            open
            onOpenChange={(open) => {
              if (!open) {
                setRestartDialogStep(null);
                setRestartDialogError(null);
              }
            }}
            kind={restartDialogStep}
            catalog={modelCatalog}
            defaultSelection={
              restartDialogStep === "address-findings"
                ? workflow.addressFindingsModel
                : restartDialogStep === "consolidate"
                  ? consolidationSelection
                  : reviewSelection
            }
            error={restartDialogError}
            busy={restartingStep === restartDialogStep}
            onSubmit={(selection) => void restartStep(restartDialogStep, selection)}
          />
        ) : null}
      </div>
    </RuntimeClockContext.Provider>
  );
}

export function MultiReviewTab(props: MultiReviewTabProps) {
  if (props.data.pipelinePass) {
    return (
      <PipelineReviewTab
        pipelineId={props.data.workflowId}
        environmentId={props.data.environmentId}
        passKey={props.data.pipelinePass}
        ownsGlobalShortcuts={props.ownsGlobalShortcuts ?? props.isActive}
        isActive={props.isActive}
      />
    );
  }
  if (props.data.reviewerId) {
    return (
      <MultiReviewReviewerTab
        data={{ ...props.data, reviewerId: props.data.reviewerId }}
        isActive={props.isActive}
      />
    );
  }
  return <MultiReviewOverviewTab {...props} />;
}
