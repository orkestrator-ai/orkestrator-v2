import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { OrkestratorButton } from "@/components/layout/OrkestratorButton";
import { intentPreloadHandlers } from "@/lib/idle-preload";
import { AlertsButton, preloadFilesPanel } from "@/components/files-panel/LazyFilesPanel";
import { KeepAwakeButton } from "./KeepAwakeButton";
import { isEnvironmentOwnedBranch } from "@orkestrator/protocol/environment-branch";
import { DesignLaunchButton } from "@/components/design/DesignLaunchButton";
import { RunGraphButton } from "@/components/graph-launch/RunGraphButton";
import { ToPipelineButton } from "@/components/review/ToPipelineButton";
import {
  cloneElement,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { Button } from "@/components/ui/button";
import { SegmentedSelector } from "@/components/ui/segmented-selector";
import {
  WORKSPACE_BAR_HEIGHT_CLASS,
  WORKSPACE_TOOLBAR_CLASS,
} from "@/components/pane-layout/TabShell";
import { HoverTooltipContent, useHoverTooltip } from "@/components/ui/hover-tooltip";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  AlertTriangle,
  CalendarClock,
  Code2,
  Columns3,
  Copy,
  Eye,
  FolderTree,
  House,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Globe2,
  ListChecks,
  Loader2,
  MessagesSquare,
  Network,
  PanelLeft,
  Play,
  Plus,
  Shield,
  StickyNote,
  Terminal as TerminalIcon,
  Trash2,
  Upload,
  Workflow,
} from "lucide-react";
import { GithubIcon } from "@/components/icons/GithubIcon";
import { AutoMergeIcon } from "@/components/icons/AutoMergeIcon";
import {
  ClaudeIcon,
  CodexIcon,
  CursorAgentIcon,
  GrokBuildIcon,
  OpenCodeIcon,
} from "@/components/icons/AgentIcons";
import type { ProjectBoardTab } from "@/stores/uiStore";
import { useCoordinatorActivity } from "@/stores/coordinatorActivityStore";
import { useMultiReviewLaunchDefaults } from "@/hooks/useMultiReviewLaunchDefaults";
import {
  CoordinatorActivityIcon,
  CoordinatorWorkingOutline,
} from "@/components/projects/CoordinatorActivityIcon";
import { cn } from "@/lib/utils";
import { StackedEyes } from "@/components/icons/StackedEyesIcon";
import { LazyDialogSlot } from "@/components/LazyDialogSlot";
import { LocalEnvironmentDeleteDialog } from "@/components/environments/LocalEnvironmentDeleteDialog";
import { resolveDefaultReviewTabType } from "@/lib/review-launch-options";
import { MOBILE_SHELL_MEDIA_QUERY, MOBILE_TOOLS_TRIGGER_SELECTOR } from "./MobileAppShellLayout";
import { isEditableShortcutTarget, useActionBarController } from "./useActionBarController";
import { prMergeability, pullRequestLabel } from "@/lib/pr-target-mismatch";
import { ProjectMachineSwitcher } from "./ProjectMachineSwitcher";
import { useAutoMergeConfirmation } from "./useAutoMergeConfirmation";
import { useAutoMergeToggle } from "./useAutoMergeToggle";
import { armAutoMergeCleanup } from "./auto-merge-cleanup";
import { useAutoMergeHold } from "@/hooks/useEnvironmentNameSignal";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import {
  DEFAULT_MULTI_REVIEW_REVIEWER_COUNT,
  isTmuxModeEnabled,
} from "@orkestrator/protocol/agent-settings";
import {
  MULTI_REVIEW_MAX_REVIEWERS,
  MULTI_REVIEW_MIN_REVIEWERS,
} from "@orkestrator/protocol/multi-review";
import { MAX_TABS } from "@/contexts";
import { showTabLimitReachedToast } from "@/lib/tab-limit-toast";
import {
  PullRequestCheckStatus,
  PullRequestCheckStatusAnnouncement,
} from "./PullRequestCheckStatus";
import { FreshnessIndicator } from "@/components/freshness/FreshnessIndicator";
import { formatObservedAt, hydrationFreshnessNotice } from "@/lib/view-freshness";

// Plan item 2003: the launch dialogs (and the model picker they share) load
// on first open, not with the shell.
const ReviewLaunchDialog = lazyWithPreload(
  async () => (await import("@/components/review/ReviewLaunchDialog")).ReviewLaunchDialog,
);
const MultiReviewLaunchDialog = lazyWithPreload(
  async () => (await import("@/components/review/MultiReviewLaunchDialog")).MultiReviewLaunchDialog,
);
const AgentLaunchDialog = lazyWithPreload(
  async () => (await import("@/components/launch/AgentLaunchDialog")).AgentLaunchDialog,
);

const MergePrDialog = lazyWithPreload(async () => (await import("./MergePrDialog")).MergePrDialog);

export const ACTION_BAR_DIALOGS = {
  review: ReviewLaunchDialog,
  multiReview: MultiReviewLaunchDialog,
  agent: AgentLaunchDialog,
  merge: MergePrDialog,
};

function launchIntent(preload: () => Promise<unknown>) {
  const intent = intentPreloadHandlers(preload);
  return (onPointerDown: React.PointerEventHandler<HTMLButtonElement>) => ({
    ...intent,
    onPointerDown(event: React.PointerEvent<HTMLButtonElement>) {
      onPointerDown(event);
      intent.onPointerDown();
    },
  });
}
const reviewDialogIntent = launchIntent(() => ReviewLaunchDialog.preload());
const multiReviewDialogIntent = launchIntent(() => MultiReviewLaunchDialog.preload());
const agentLaunchDialogIntent = launchIntent(() => AgentLaunchDialog.preload());

// The files panel loads on demand (plan item 3003); the button warms it on intent.
const filesPanelIntent = intentPreloadHandlers(preloadFilesPanel);

const mergeDialogIntent = launchIntent(() =>
  Promise.all([MergePrDialog.preload(), AgentLaunchDialog.preload()]),
);

const ToolbarTooltipsEnabledContext = createContext(true);

function launchReturnFocus(button: HTMLButtonElement | null): HTMLButtonElement | null {
  return window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches
    ? (document.querySelector<HTMLButtonElement>(MOBILE_TOOLS_TRIGGER_SELECTOR) ?? button)
    : button;
}

/** A branch name styled like inline code in a transcript, so it stands out from the prose. */
function BranchName({ children, mismatch = false }: { children: ReactNode; mismatch?: boolean }) {
  return (
    <code
      data-target-mismatch={mismatch ? "true" : undefined}
      className={cn(
        "rounded-md px-1.5 py-0.5 font-mono text-xs break-all",
        mismatch ? "bg-destructive/15 font-semibold text-failure" : "bg-primary/12 text-blue-300",
      )}
    >
      {children}
    </code>
  );
}

function ToolbarContextMenuTrigger({
  children,
  tooltip,
}: {
  children: ReactElement;
  tooltip: ReactNode;
}) {
  type TriggerProps = Record<string, unknown> & {
    onBlur?: (event: ReactFocusEvent<HTMLElement>) => void;
    onFocus?: (event: ReactFocusEvent<HTMLElement>) => void;
    onMouseEnter?: (event: ReactMouseEvent<HTMLElement>) => void;
    onMouseLeave?: (event: ReactMouseEvent<HTMLElement>) => void;
  };

  const tooltipAnchorRef = useRef<HTMLElement | null>(null);
  const tooltipState = useHoverTooltip();
  const tooltipsEnabled = useContext(ToolbarTooltipsEnabledContext);
  const child = children as ReactElement<TriggerProps>;
  // cloneElement forwards the ref to React; it never reads its current value.
  // oxlint-disable-next-line react/refs
  const trigger = cloneElement(child, {
    "data-toolbar-custom-context-menu": "true",
    ref: tooltipAnchorRef,
    onBlur: (event: ReactFocusEvent<HTMLElement>) => {
      child.props.onBlur?.(event);
      tooltipState.hide();
    },
    onFocus: (event: ReactFocusEvent<HTMLElement>) => {
      child.props.onFocus?.(event);
      if (tooltipsEnabled) tooltipState.showImmediately();
    },
    onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => {
      child.props.onMouseEnter?.(event);
      if (tooltipsEnabled) tooltipState.show();
    },
    onMouseLeave: (event: ReactMouseEvent<HTMLElement>) => {
      child.props.onMouseLeave?.(event);
      tooltipState.hide();
    },
  } as Partial<TriggerProps> & {
    "data-toolbar-custom-context-menu": string;
    ref: typeof tooltipAnchorRef;
  });

  return (
    <>
      <ContextMenuTrigger className="contents">{trigger}</ContextMenuTrigger>
      {tooltipsEnabled && (
        <HoverTooltipContent
          anchorRef={tooltipAnchorRef}
          open={tooltipState.open}
          onMouseEnter={tooltipState.show}
          onMouseLeave={tooltipState.hide}
        >
          {tooltip}
        </HoverTooltipContent>
      )}
    </>
  );
}

function ToolbarTooltipTrigger({
  align,
  children,
  tooltip,
}: {
  align?: "center" | "end";
  children: ReactElement;
  tooltip: ReactNode;
}) {
  const tooltipAnchorRef = useRef<HTMLSpanElement | null>(null);
  const tooltipState = useHoverTooltip();
  const tooltipsEnabled = useContext(ToolbarTooltipsEnabledContext);

  return (
    <span
      ref={tooltipAnchorRef}
      className="inline-flex"
      onBlur={tooltipState.hide}
      onFocus={tooltipsEnabled ? tooltipState.showImmediately : undefined}
      onMouseEnter={tooltipsEnabled ? tooltipState.show : undefined}
      onMouseLeave={tooltipState.hide}
    >
      {children}
      {tooltipsEnabled && (
        <HoverTooltipContent
          align={align}
          anchorRef={tooltipAnchorRef}
          open={tooltipState.open}
          onMouseEnter={tooltipState.show}
          onMouseLeave={tooltipState.hide}
        >
          {tooltip}
        </HoverTooltipContent>
      )}
    </span>
  );
}

function AutoMergeErrorMessage({ message }: { message: string }) {
  const contentRef = useRef<HTMLParagraphElement | null>(null);
  return (
    <ToolbarTooltipTrigger
      tooltip={
        <p ref={contentRef} className="max-h-64 max-w-96 overflow-y-auto wrap-anywhere">
          Auto-merge: {message}
        </p>
      }
    >
      <span
        role="status"
        tabIndex={0}
        onKeyDown={(event) => {
          const content = contentRef.current;
          if (!content) return;
          const offsets: Record<string, number> = {
            ArrowDown: 40,
            ArrowUp: -40,
            PageDown: content.clientHeight,
            PageUp: -content.clientHeight,
            Home: -content.scrollHeight,
            End: content.scrollHeight,
          };
          const offset = offsets[event.key];
          if (offset === undefined) return;
          event.preventDefault();
          content.scrollTop += offset;
        }}
        className="line-clamp-2 max-w-64 rounded-sm text-xs text-failure outline-none focus-hairline"
      >
        Auto-merge: {message}
      </span>
    </ToolbarTooltipTrigger>
  );
}

interface ActionBarProps {
  presentation?: "bar" | "grid";
}

/**
 * The outcome of a conflict-resolution launch.
 *
 * `message` is null when nothing was attempted — a busy launch or a missing
 * prerequisite the caller's own controls already express — so the caller must
 * not turn it into an error the user did not cause.
 */

export function ActionBar({ presentation = "bar" }: ActionBarProps) {
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const multiReviewButtonRef = useRef<HTMLButtonElement>(null);
  const {
    isGrid,
    selectedEnvironmentId,
    selectedProjectId,
    projectBoardTab,
    openProjectBoardTab,
    selectedEnvironment,
    workspaceReady,
    setupRunning,
    config,
    createTab,
    tabCount,
    filesPanelOpen,
    toggleFilesPanel,
    canToggleFilesPanel,
    hasChanges,
    sidebarOpen,
    toggleSidebar,
    isOpeningEditor,
    editorError,
    setEditorError,
    isLoadingRunCommands,
    cleanupDialogOpen,
    setCleanupDialogOpen,
    cleanupTarget,
    setCleanupTarget,
    cleanupError,
    setCleanupError,
    mergeDialogOpen,
    setMergeDialogOpen,
    mergeError,
    setMergeError,
    resolveLaunchEnvironmentIdRef,
    reviewDialogOpen,
    setReviewDialogOpen,
    setScriptDialogEnvironmentId,
    scriptLaunchError,
    scriptSubmitting,
    setScriptLaunchError,
    scriptDialogOpen,
    createScriptButtonRef,
    multiReviewDialogOpen,
    setMultiReviewDialogOpen,
    multiReviewLaunchPending,
    multiReviewLaunchInFlightRef,
    prDialogTarget,
    setPrDialogTarget,
    prLaunchError,
    setPrLaunchError,
    prBranchSuggestions,
    prDialogOpen,
    createPrButtonRef,
    createPrLaunchPending,
    resolveDialogTarget,
    setResolveDialogTarget,
    resolveLaunchError,
    setResolveLaunchError,
    resolveDialogOpen,
    resolveButtonRef,
    reviewModelCatalog,
    scrollContainerRef,
    isDragging,
    selectedProject,
    isProjectView,
    hasProjectCheckout,
    isCleanupTargetDeleting,
    isMerging,
    isLocalEnvironment,
    isRunning,
    hasMergeConflicts,
    checkSummary,
    monitorSyncStatus,
    lastSuccessfulCheckAt,
    viewPR,
    hasPR,
    isPRMerged,
    cleanupTargetIsMerged,
    isPRClosed,
    isPRFinished,
    isSelectedEnvironmentDeleting,
    isSelectedEnvironmentDeleteInFlight,
    deleteTarget,
    setDeleteTargetId,
    handleConfirmDelete,
    canCreateTab,
    canLaunchBackendJob,
    canLaunchResolve,
    editorOnAnotherDevice,
    canOpenEditor,
    environmentPortAddress,
    environmentBrowserUrl,
    browserPreviewSupported,
    canCopyEnvironmentUrl,
    handleOpenInEditor,
    handleCopyEnvironmentUrl,
    enabledAgentList,
    enabledAgents,
    launchDialogDefaultsFor,
    launchDialogDefaultsFromResolved,
    configuredLaunchDialogDefaultsFor,
    handleReview,
    openReviewDialog,
    reviewLongPress,
    handleConfiguredReview,
    openMultiReviewDialog,
    multiReviewLongPress,
    handleMultiReview,
    openScriptDialog,
    scriptLongPress,
    scriptEligibilityError,
    handleConfiguredCreateScript,
    handleCreateAgentTab,
    handleCreateNativeTab,
    handleCreateBrowserTab,
    hasRunCommands,
    canRunCommands,
    handleRunButtonClick,
    handleMouseDown,
    handleMouseMove,
    handleMouseUp,
    handleMouseLeave,
    handleCreatePR,
    openPrDialog,
    prLongPress,
    prEligibilityError,
    handleConfiguredCreatePR,
    handlePushChanges,
    handleResolveConflicts,
    resolveLaunchInFlight,
    openResolveDialog,
    canConfigureResolve,
    resolveLongPress,
    resolveEligibilityError,
    handleConfiguredResolve,
    handleCleanup,
    handleMergePR,
    targetBranch,
    sourceBranch,
    mergeTargetBranch,
    mergeTargetMismatch,
    mergeDestination,
    mergePrIdentity,
  } = useActionBarController({ presentation });
  // Below the phone breakpoint the left panel is a drawer that ignores the
  // sidebar toggle, even while the desktop bar is giving way to the grid.
  const isPhone = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);
  const showSidebarToggle = !isGrid && !isPhone;
  const coordinatorActivity = useCoordinatorActivity(selectedProjectId);
  const autoMerge = useAutoMergeToggle(selectedEnvironment ?? null);
  const autoMergeConfirmation = useAutoMergeConfirmation(
    mergePrIdentity,
    mergeDestination,
    autoMerge,
  );
  const autoMergeHold = useAutoMergeHold(selectedEnvironment?.id ?? "", selectedEnvironment);
  const mergeability = prMergeability(hasMergeConflicts);

  // Every way the Merge PR dialog closes clears an earlier merge failure, so a
  // reopened dialog (possibly for another environment) never shows a stale one.
  const setMergeDialogOpenClearingError = (open: boolean) => {
    setMergeDialogOpen(open);
    if (!open) setMergeError(null);
  };

  // Configure dialogs open on the Settings action default, which is the same
  // value `actionDefaultFor` gives a plain click on the same button.
  const reviewLaunchDefaults = launchDialogDefaultsFor("review");
  const scriptLaunchDefaults = launchDialogDefaultsFor("createScript");
  // These roles did not exist in older configs. An unset or disabled entry
  // keeps the previous behaviour of following Review rather than silently
  // switching to the environment's generic agent.
  const review2LaunchDefaults = configuredLaunchDialogDefaultsFor("review2");
  const reviewPreparationLaunchDefaults = configuredLaunchDialogDefaultsFor("reviewPreparation");
  const addressFindingsLaunchDefaults = configuredLaunchDialogDefaultsFor("addressFindings");
  const prLaunchDefaults = launchDialogDefaultsFor("pr");
  const prFreshnessNotice = hydrationFreshnessNotice(monitorSyncStatus, "pull request status");
  const prLastCheckedAt = formatObservedAt(lastSuccessfulCheckAt);
  const resolveLaunchDefaults = launchDialogDefaultsFor("resolve");
  // Graphs are experimental: their buttons show only while they are on.
  const graphsEnabled = config.global.experimentalGraphs === true;
  // Tmux mode is experimental: "Claude Tmux tab" shows only while it is on.
  const tmuxModeEnabled = isTmuxModeEnabled(config.global);
  const multiReviewResolvedDefaults = useMultiReviewLaunchDefaults(
    multiReviewDialogOpen,
    selectedEnvironmentId,
  );
  const multiReviewAutoAddressFindings = config.global.agentSettings?.multiReview?.autoFix ?? false;
  const multiReviewAutoPr = config.global.agentSettings?.multiReview?.autoPr ?? false;
  const storedReviewerCount =
    config.global.agentSettings?.multiReview?.reviewerCount ?? DEFAULT_MULTI_REVIEW_REVIEWER_COUNT;
  const multiReviewReviewerCount = Math.min(
    MULTI_REVIEW_MAX_REVIEWERS,
    Math.max(MULTI_REVIEW_MIN_REVIEWERS, storedReviewerCount),
  );
  const additionalReviewerDefaults =
    config.global.agentSettings?.multiReview?.additionalReviewers ?? [];
  const reviewerLensDefaults = config.global.agentSettings?.multiReview?.reviewerLenses ?? [];
  const reviewerRowDefaults = (index: number) => {
    if (index === 0) return reviewLaunchDefaults;
    if (index === 1) return review2LaunchDefaults ?? reviewLaunchDefaults;
    const entry =
      additionalReviewerDefaults[index - DEFAULT_MULTI_REVIEW_REVIEWER_COUNT] ?? undefined;
    if (!entry?.platform || !enabledAgents.has(entry.platform)) return reviewLaunchDefaults;
    // Built from this reviewer's own entry over the platform defaults, not
    // over Reviewer 1's. Layering it on Review's preferences would hand this
    // reviewer Review's model, reasoning level and speed whenever the two
    // name the same platform.
    return launchDialogDefaultsFromResolved({
      agent: entry.platform,
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
      ...(entry.fastMode !== undefined ? { fastMode: entry.fastMode } : {}),
    });
  };
  const multiReviewReviewerDefaults = Array.from(
    { length: multiReviewReviewerCount },
    (_, index) => {
      const row = reviewerRowDefaults(index);
      // Each position carries its own saved focus, never a neighbour's.
      const lens = reviewerLensDefaults[index];
      return lens ? { ...row, lens } : row;
    },
  );

  const multiReviewShortcutStateRef = useRef({
    canCreateTab,
    handleMultiReview,
    isRunning,
    multiReviewLaunchPending,
    selectedEnvironmentId,
    setupRunning,
    tabCount,
    workspaceReady,
  });
  useLayoutEffect(() => {
    multiReviewShortcutStateRef.current = {
      canCreateTab,
      handleMultiReview,
      isRunning,
      multiReviewLaunchPending,
      selectedEnvironmentId,
      setupRunning,
      tabCount,
      workspaceReady,
    };
  });

  useEffect(() => {
    const handleMultiReviewShortcut = (event: KeyboardEvent) => {
      const state = multiReviewShortcutStateRef.current;
      if (
        event.defaultPrevented ||
        isEditableShortcutTarget(event.target) ||
        event.key.toLowerCase() !== "m" ||
        !event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        !state.selectedEnvironmentId ||
        !state.isRunning ||
        !state.workspaceReady ||
        state.setupRunning ||
        state.multiReviewLaunchPending
      ) {
        return;
      }

      if (state.tabCount >= MAX_TABS) {
        event.preventDefault();
        showTabLimitReachedToast(MAX_TABS);
        return;
      }
      if (!state.canCreateTab) return;

      event.preventDefault();
      // The environment's node fills every row.
      void state.handleMultiReview();
    };

    window.addEventListener("keydown", handleMultiReviewShortcut);
    return () => window.removeEventListener("keydown", handleMultiReviewShortcut);
  }, []);

  /*
   * Declared once and placed twice. The desktop toolbar renders it on the
   * right, beside the file-panel toggle; the grid (mobile) toolbar is a single
   * column of labelled rows with no right-hand group, so it keeps the button in
   * sequence where the other launch actions are.
   */
  const createPrControl = (
    <ToolbarTooltipTrigger
      align="end"
      tooltip={
        !isRunning ? (
          "Container must be running"
        ) : createPrLaunchPending ? (
          "Pull request creation is already underway"
        ) : !canLaunchBackendJob ? (
          `All ${MAX_TABS} tabs are in use`
        ) : (
          <>
            <p>Launch agent to create a pull request</p>
            <p className="text-xs text-muted-foreground">
              ⌘P · ⌘⇧U or right-click/long-press to configure
            </p>
          </>
        )
      }
    >
      <Button
        ref={createPrButtonRef}
        variant={isGrid ? "ghost" : "default"}
        size="sm"
        className="gap-2 touch-manipulation"
        onClick={(event) => {
          if (prLongPress.shouldSuppressClick()) {
            event.preventDefault();
            return;
          }
          void handleCreatePR();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          prLongPress.cancel();
          openPrDialog();
        }}
        {...prLongPress.handlers}
        {...agentLaunchDialogIntent(prLongPress.handlers.onPointerDown)}
        data-toolbar-custom-context-menu="true"
        disabled={!isRunning || !canLaunchBackendJob || createPrLaunchPending}
        // The visible label is shortened to fit the toolbar, but "PR" on its own
        // names a noun rather than the action, so the accessible name keeps the
        // verb it is announced with.
        aria-label="Create PR"
      >
        <GitPullRequest className="h-4 w-4" />
        <span className={cn(isGrid && "truncate text-xs")}>PR</span>
      </Button>
    </ToolbarTooltipTrigger>
  );

  /*
   * Placed like the Create PR control above. The same as a row's Delete, so it
   * opens that confirmation. A finished PR already offers Clean up, whose dialog
   * describes that state; the project home's page would read it as deleting the
   * project.
   */
  const deleteEnvironmentControl =
    selectedEnvironment && !selectedEnvironment.projectHome && !isPRFinished ? (
      <ToolbarTooltipTrigger
        align="end"
        tooltip={isMerging ? "Merge in progress..." : "Delete this environment"}
      >
        {/*
          A ghost that turns coral on hover, not a standing red fill: deleting is
          a rare act behind its own confirmation, and a red block beside Create
          PR made it the loudest object on every finished environment.
        */}
        <Button
          variant="ghost"
          size="icon-sm"
          className={cn(
            "hover:bg-destructive/15 hover:text-failure",
            isGrid && "text-failure hover:text-failure",
          )}
          onClick={() => setDeleteTargetId(selectedEnvironment.id)}
          disabled={isMerging || isSelectedEnvironmentDeleteInFlight}
          aria-label="Delete environment"
        >
          <Trash2 className="h-4 w-4" />
          {isGrid && <span className="truncate text-xs">Delete environment</span>}
        </Button>
      </ToolbarTooltipTrigger>
    ) : null;

  /*
   * The project page's tabs. The desktop toolbar gives them a row of their own
   * beneath the environment controls, which act on the project home; the grid
   * (mobile) toolbar keeps them in sequence with its other controls.
   */
  const projectTabs = (
    <SegmentedSelector
      value={projectBoardTab}
      onValueChange={openProjectBoardTab}
      disabled={!selectedProject}
      semantics={isProjectView ? "tabs" : "buttons"}
      ariaLabel="Project navigation"
      // Bare icon-and-label tabs, sized to sit within the workspace bar row
      // alongside the sidebar's project search bar. The grid toolbar
      // stretches every button to its cell, so there the tabs take two
      // columns like its other tiles; a scrolling row would show only one.
      // In the bar the tabs keep their full width inside a scroll area
      // beside the machine switcher.
      className={cn(
        "rounded-none border-0 bg-transparent p-0",
        isGrid ? "col-span-2 grid w-full grid-cols-2 gap-2" : "shrink-0 gap-0.5",
      )}
      buttonClassName="h-6 shrink-0 rounded-lg px-2 text-xs"
      options={
        [
          ...(hasProjectCheckout
            ? [
                {
                  value: "home" as const,
                  label: "Home",
                  icon: <House className="size-3.5" />,
                  panelId: "project-panel-home",
                },
              ]
            : []),
          {
            value: "coordinator",
            label: "Coordinator",
            // Working circles the whole tab; waiting stays a halo on the icon.
            icon: (
              <CoordinatorActivityIcon state={coordinatorActivity === "waiting" ? "waiting" : null}>
                <MessagesSquare className="size-3.5" />
              </CoordinatorActivityIcon>
            ),
            overlay: coordinatorActivity === "working" ? <CoordinatorWorkingOutline /> : null,
            panelId: "project-panel-coordinator",
          },
          {
            value: "schedules",
            label: "Automations",
            icon: <CalendarClock className="size-3.5" />,
            panelId: "project-panel-schedules",
          },
          {
            value: "kanban",
            label: "Kanban",
            icon: <Columns3 className="size-3.5" />,
            panelId: "project-panel-kanban",
          },
          {
            value: "github",
            label: "GitHub",
            icon: <GithubIcon className="size-3.5" />,
            panelId: "project-panel-github",
          },
          {
            value: "linear",
            label: "Linear",
            icon: <Workflow className="size-3.5" />,
            panelId: "project-panel-linear",
          },
          {
            value: "features",
            label: "Features",
            icon: <ListChecks className="size-3.5" />,
            panelId: "project-panel-features",
          },
          {
            value: "notes",
            label: "Notes",
            icon: <StickyNote className="size-3.5" />,
            panelId: "project-panel-notes",
          },
          {
            value: "pull-requests",
            label: "Pull requests",
            icon: <GitPullRequest className="size-3.5" />,
            panelId: "project-panel-pull-requests",
          },
        ] satisfies Array<{
          value: ProjectBoardTab;
          label: string;
          icon: ReactNode;
          overlay?: ReactNode;
          className?: string;
          panelId: string;
        }>
      }
    />
  );
  const projectMachineSwitcher = isProjectView && selectedProject && (
    <ProjectMachineSwitcher
      projectId={selectedProject.id}
      projectName={selectedProject.name}
      tab={projectBoardTab}
      isGrid={isGrid}
    />
  );

  const closeScriptDialog = () => {
    setScriptDialogEnvironmentId(null);
    setScriptLaunchError(null);
  };
  const closePrDialog = () => {
    setPrDialogTarget(null);
    setPrLaunchError(null);
  };
  const closeResolveDialog = () => {
    // Keep the target while a launch is pending so a refused createTab still
    // has a surface for the error after the attempt resolves.
    if (resolveLaunchEnvironmentIdRef.current !== null) return;
    setResolveDialogTarget(null);
    setResolveLaunchError(null);
  };

  return (
    <>
      <ToolbarTooltipsEnabledContext.Provider value={!isGrid}>
        <div
          data-mobile-toolbar
          data-presentation={presentation}
          className={
            isGrid
              ? "max-h-[calc(100dvh-4rem)] overflow-y-auto rounded-xl border border-border/80 bg-chrome shadow-2xl shadow-black/50 [&_button]:h-11 [&_button]:w-full [&_button]:justify-start [&_button]:gap-2 [&_button]:rounded-lg [&_button]:px-3"
              : WORKSPACE_TOOLBAR_CLASS
          }
        >
          {/* Scrollable toolbar area */}
          <div
            ref={scrollContainerRef}
            className={cn(
              isGrid
                ? "grid min-w-0 grid-cols-2 gap-2 p-2"
                : "flex min-w-0 flex-1 items-center gap-2 overflow-x-auto px-2 md:px-4 [&::-webkit-scrollbar]:hidden",
              isDragging && !isGrid && "cursor-grabbing select-none",
            )}
            onMouseDown={isGrid ? undefined : handleMouseDown}
            onMouseMove={isGrid ? undefined : handleMouseMove}
            onMouseUp={isGrid ? undefined : handleMouseUp}
            onMouseLeave={isGrid ? undefined : handleMouseLeave}
            style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
          >
            {/* Left side: Controls */}
            <div
              className={cn(
                isGrid ? "col-span-2 grid grid-cols-2 gap-2" : "flex shrink-0 items-center gap-2",
              )}
            >
              {/*
                The left projects/environments panel toggle leads the toolbar.
                It is desktop-only: below the breakpoint that panel is a
                drawer, and `MobileAppShellLayout` already owns its trigger.
              */}
              {showSidebarToggle && (
                <ToolbarTooltipTrigger
                  tooltip={sidebarOpen ? "Hide left panel" : "Show left panel"}
                >
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    onClick={toggleSidebar}
                    aria-label={sidebarOpen ? "Hide left panel" : "Show left panel"}
                    aria-pressed={sidebarOpen}
                  >
                    <PanelLeft className="h-4 w-4" />
                  </Button>
                </ToolbarTooltipTrigger>
              )}

              {showSidebarToggle && (
                <ToolbarTooltipTrigger tooltip="Orkestrator">
                  <OrkestratorButton compact />
                </ToolbarTooltipTrigger>
              )}

              {/* Primary native-agent and terminal tab controls */}
              {(isGrid || selectedEnvironment) && (
                <>
                  <div
                    data-testid="left-panel-toggle-divider"
                    className={cn("mx-2 h-4 w-px bg-border", !showSidebarToggle && "hidden")}
                  />
                  <ContextMenu>
                    <ToolbarContextMenuTrigger
                      tooltip={
                        <>
                          <p>New native agent tab</p>
                          <p className="text-xs text-muted-foreground">
                            ⌘T · Right-click for options
                          </p>
                        </>
                      }
                    >
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8"
                        onClick={handleCreateNativeTab}
                        disabled={!selectedEnvironment || !canCreateTab}
                        aria-label="New native agent tab"
                      >
                        <Plus className="h-4 w-4" />
                        {isGrid && <span className="truncate text-xs">New agent</span>}
                      </Button>
                    </ToolbarContextMenuTrigger>
                    <ContextMenuContent>
                      <ContextMenuItem onClick={handleCreateNativeTab} disabled={!canCreateTab}>
                        <Plus className="mr-2 h-4 w-4" />
                        Native tab
                      </ContextMenuItem>
                      {tmuxModeEnabled && enabledAgents.has("claude") && (
                        <ContextMenuItem
                          onClick={() => handleCreateAgentTab("claude", "tmux")}
                          disabled={!canCreateTab}
                        >
                          <ClaudeIcon className="mr-2 h-4 w-4" />
                          Claude Tmux tab
                        </ContextMenuItem>
                      )}
                    </ContextMenuContent>
                  </ContextMenu>

                  <ContextMenu>
                    <ToolbarContextMenuTrigger
                      tooltip={
                        <>
                          <p>New terminal tab</p>
                          <p className="text-xs text-muted-foreground">
                            ⌘R · Right-click for agent CLIs
                          </p>
                        </>
                      }
                    >
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8"
                        onClick={() => createTab?.("plain")}
                        disabled={!selectedEnvironment || !canCreateTab}
                        aria-label="New terminal tab"
                      >
                        <TerminalIcon className="h-4 w-4" />
                        {isGrid && <span className="truncate text-xs">New terminal</span>}
                      </Button>
                    </ToolbarContextMenuTrigger>
                    <ContextMenuContent>
                      {enabledAgents.has("claude") && (
                        <ContextMenuItem
                          onClick={() => handleCreateAgentTab("claude", "cli")}
                          disabled={!canCreateTab}
                        >
                          <ClaudeIcon className="mr-2 h-4 w-4" />
                          Claude CLI
                        </ContextMenuItem>
                      )}
                      {enabledAgents.has("codex") && (
                        <ContextMenuItem
                          onClick={() => handleCreateAgentTab("codex", "cli")}
                          disabled={!canCreateTab}
                        >
                          <CodexIcon className="mr-2 h-4 w-4" />
                          Codex CLI
                        </ContextMenuItem>
                      )}
                      {enabledAgents.has("opencode") && (
                        <ContextMenuItem
                          onClick={() => handleCreateAgentTab("opencode", "cli")}
                          disabled={!canCreateTab}
                        >
                          <OpenCodeIcon className="mr-2 h-4 w-4" />
                          OpenCode CLI
                        </ContextMenuItem>
                      )}
                      {enabledAgents.has("grok") && (
                        <ContextMenuItem
                          onClick={() => handleCreateAgentTab("grok", "cli")}
                          disabled={!canCreateTab}
                        >
                          <GrokBuildIcon className="mr-2 h-4 w-4" />
                          Grok CLI
                        </ContextMenuItem>
                      )}
                    </ContextMenuContent>
                  </ContextMenu>

                  <ToolbarTooltipTrigger
                    tooltip={
                      <>
                        <p>New root terminal</p>
                        <p className="text-xs text-red-500">
                          Full root privileges inside container
                        </p>
                      </>
                    }
                  >
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => createTab?.("root")}
                      disabled={!selectedEnvironment || !canCreateTab}
                      aria-label="New root terminal"
                    >
                      <Shield className="h-4 w-4" />
                      {isGrid && <span className="truncate text-xs">Root terminal</span>}
                    </Button>
                  </ToolbarTooltipTrigger>

                  <DesignLaunchButton
                    environmentId={selectedEnvironment?.id}
                    disabled={!canCreateTab}
                    tabCount={tabCount}
                    createTab={createTab}
                  />

                  <ToolbarTooltipTrigger
                    tooltip={
                      <>
                        <p>New browser tab</p>
                        <p className="text-xs text-muted-foreground">
                          {!browserPreviewSupported
                            ? "Available in the desktop app; the web client cannot authenticate previews"
                            : environmentBrowserUrl
                              ? `Open ${environmentBrowserUrl}`
                              : "Preview a service on the backend machine"}
                        </p>
                      </>
                    }
                  >
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={handleCreateBrowserTab}
                      disabled={!selectedEnvironment || !canCreateTab || !browserPreviewSupported}
                      aria-label="New browser tab"
                    >
                      <Globe2 className="h-4 w-4" />
                      {isGrid && <span className="truncate text-xs">New browser</span>}
                    </Button>
                  </ToolbarTooltipTrigger>

                  <ToolbarTooltipTrigger
                    tooltip={
                      <>
                        <p>Code review</p>
                        <p className="text-xs text-muted-foreground">
                          Commit changes and review code
                        </p>
                        <p className="text-xs text-muted-foreground">
                          ⌘⇧R or right-click/long-press to configure
                        </p>
                      </>
                    }
                  >
                    <Button
                      ref={reviewButtonRef}
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 touch-manipulation"
                      onClick={(event) => {
                        if (reviewLongPress.shouldSuppressClick()) {
                          event.preventDefault();
                          return;
                        }
                        void handleReview();
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        reviewLongPress.cancel();
                        openReviewDialog();
                      }}
                      {...reviewLongPress.handlers}
                      {...reviewDialogIntent(reviewLongPress.handlers.onPointerDown)}
                      data-toolbar-custom-context-menu="true"
                      disabled={!selectedEnvironment || !canCreateTab}
                      aria-label="Code review"
                    >
                      <Eye className="h-4 w-4" />
                      {isGrid && <span className="truncate text-xs">Code review</span>}
                    </Button>
                  </ToolbarTooltipTrigger>

                  <ToolbarTooltipTrigger
                    tooltip={
                      <>
                        <p>Multi Review</p>
                        <p className="text-xs text-muted-foreground">
                          Compare independent model reviews and consolidate every finding
                        </p>
                        <p className="text-xs text-muted-foreground">
                          ⌘M · ⌘⇧M or right-click/long-press to configure
                        </p>
                      </>
                    }
                  >
                    <Button
                      ref={multiReviewButtonRef}
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 touch-manipulation"
                      onClick={(event) => {
                        if (multiReviewLongPress.shouldSuppressClick()) {
                          event.preventDefault();
                          return;
                        }
                        // The environment's node fills every row.
                        void handleMultiReview();
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        multiReviewLongPress.cancel();
                        openMultiReviewDialog();
                      }}
                      {...multiReviewLongPress.handlers}
                      {...multiReviewDialogIntent(multiReviewLongPress.handlers.onPointerDown)}
                      data-toolbar-custom-context-menu="true"
                      disabled={
                        !selectedEnvironment ||
                        !canCreateTab ||
                        !isRunning ||
                        !workspaceReady ||
                        setupRunning ||
                        multiReviewLaunchPending
                      }
                      aria-label="Multi Review"
                    >
                      <StackedEyes className="size-4" />
                      {isGrid && <span className="truncate text-xs">Multi Review</span>}
                    </Button>
                  </ToolbarTooltipTrigger>

                  {selectedEnvironment && (
                    <ToPipelineButton
                      environmentId={selectedEnvironment.id}
                      createTab={createTab}
                      showLabel={isGrid}
                    />
                  )}

                  {graphsEnabled && (
                    <>
                      <ToolbarTooltipTrigger
                        tooltip={
                          <>
                            <p>Graphs</p>
                            <p className="text-xs text-muted-foreground">
                              Browse, inspect and import graph templates
                            </p>
                          </>
                        }
                      >
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          onClick={() => createTab?.("graph-designer")}
                          disabled={!selectedEnvironment}
                          aria-label="Graphs"
                        >
                          <Network className="h-4 w-4" />
                          {isGrid && <span className="truncate text-xs">Graphs</span>}
                        </Button>
                      </ToolbarTooltipTrigger>

                      <RunGraphButton
                        environmentId={selectedEnvironment?.id}
                        projectId={selectedEnvironment?.projectId ?? null}
                        showLabel={isGrid}
                      />
                    </>
                  )}

                  {/* Play Button - Run commands */}
                  <ToolbarTooltipTrigger
                    tooltip={
                      <>
                        <p>Run commands</p>
                        <p className="text-xs text-muted-foreground">
                          {setupRunning
                            ? "Waiting for setup scripts to finish..."
                            : hasRunCommands
                              ? "Execute run commands from orkestrator-ai.json"
                              : "Add 'run' array to orkestrator-ai.json to enable"}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          ⌘G · ⌘⇧G or right-click/long-press to create a script
                        </p>
                      </>
                    }
                  >
                    <Button
                      ref={createScriptButtonRef}
                      variant="ghost"
                      size="icon"
                      className={cn(
                        "h-8 w-8 touch-manipulation",
                        !canRunCommands && "cursor-not-allowed opacity-50",
                      )}
                      onClick={(event) => {
                        if (scriptLongPress.shouldSuppressClick()) {
                          event.preventDefault();
                          return;
                        }
                        handleRunButtonClick();
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        scriptLongPress.cancel();
                        openScriptDialog();
                      }}
                      {...scriptLongPress.handlers}
                      {...agentLaunchDialogIntent(scriptLongPress.handlers.onPointerDown)}
                      data-toolbar-custom-context-menu="true"
                      aria-disabled={!canRunCommands}
                      aria-label="Run commands"
                      disabled={!selectedEnvironment}
                    >
                      {isLoadingRunCommands || setupRunning ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Play className="h-4 w-4" />
                      )}
                      {isGrid && <span className="truncate text-xs">Run commands</span>}
                    </Button>
                  </ToolbarTooltipTrigger>
                  <div className={cn("mx-2 h-4 w-px bg-border", isGrid && "hidden")} />

                  <ToolbarTooltipTrigger
                    tooltip={
                      <>
                        <p>
                          Open in{" "}
                          {config.global.preferredEditor === "cursor" ? "Cursor" : "VS Code"}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {editorOnAnotherDevice ? "Environment is on another computer" : "⌘O"}
                        </p>
                      </>
                    }
                  >
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={handleOpenInEditor}
                      disabled={!canOpenEditor || isOpeningEditor}
                      aria-label={`Open in ${config.global.preferredEditor === "cursor" ? "Cursor" : "VS Code"}`}
                    >
                      {isOpeningEditor ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Code2 className="h-4 w-4" />
                      )}
                      {isGrid && (
                        <span className="truncate text-xs">
                          Open in{" "}
                          {config.global.preferredEditor === "cursor" ? "Cursor" : "VS Code"}
                        </span>
                      )}
                    </Button>
                  </ToolbarTooltipTrigger>

                  <ToolbarTooltipTrigger
                    tooltip={
                      <>
                        <p>{environmentPortAddress ? "Copy URL" : "No mapped URL"}</p>
                        {environmentPortAddress && (
                          <p className="text-xs text-muted-foreground">{environmentPortAddress}</p>
                        )}
                        {environmentPortAddress && (
                          <p className="text-xs text-muted-foreground">Ctrl⇧C</p>
                        )}
                      </>
                    }
                  >
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={handleCopyEnvironmentUrl}
                      disabled={!canCopyEnvironmentUrl}
                      aria-label={environmentPortAddress ? "Copy URL" : "No mapped URL"}
                    >
                      <Copy className="h-4 w-4" />
                      {isGrid && (
                        <span className="truncate text-xs">
                          {environmentPortAddress ? "Copy URL" : "No mapped URL"}
                        </span>
                      )}
                    </Button>
                  </ToolbarTooltipTrigger>

                  <div className={cn("mx-2 h-4 w-px bg-border", isGrid && "hidden")} />
                </>
              )}

              {isGrid && !hasPR && createPrControl}

              {selectedEnvironment && hasPR && (
                <>
                  <ToolbarTooltipTrigger
                    tooltip={
                      <>
                        {isPRMerged
                          ? "PR has been merged - click to view"
                          : isPRClosed
                            ? "PR was closed without merging - click to view"
                            : "Open PR in the sidebar (⌘-click opens GitHub)"}
                        {!isPRFinished && mergeTargetMismatch && (
                          <span className="mt-1 block text-failure">
                            This PR targets {mergeTargetMismatch.actual}, not{" "}
                            {mergeTargetMismatch.configured}, the target branch in the
                            project&apos;s settings
                          </span>
                        )}
                        {prFreshnessNotice && (
                          <span className="mt-1 block text-amber-300">
                            {prFreshnessNotice.detail}
                          </span>
                        )}
                        {prLastCheckedAt && (
                          <span className="mt-1 block text-muted-foreground">
                            Last successful check: {prLastCheckedAt}
                          </span>
                        )}
                      </>
                    }
                  >
                    <Button
                      variant={isGrid ? "ghost" : isPRFinished ? "secondary" : "outline"}
                      size="sm"
                      className="gap-2"
                      onClick={(event) => viewPR({ external: event.metaKey || event.ctrlKey })}
                    >
                      {isPRMerged ? (
                        <GitMerge className="h-4 w-4" />
                      ) : isPRClosed ? (
                        <GitPullRequestClosed className="h-4 w-4" />
                      ) : (
                        <GitPullRequest className="h-4 w-4" />
                      )}
                      <span className={cn(isGrid && "truncate text-xs")}>
                        {isPRMerged ? "PR merged" : isPRClosed ? "PR closed" : "View PR"}
                      </span>
                      {!isPRFinished && mergeTargetMismatch && (
                        <span
                          data-testid="pr-target-mismatch"
                          aria-label={`Targets ${mergeTargetMismatch.actual}, not the project's target branch ${mergeTargetMismatch.configured}`}
                          className={cn(
                            "max-w-32 truncate font-mono text-xs font-semibold text-failure",
                            isGrid && "max-w-20",
                          )}
                        >
                          → {mergeTargetMismatch.actual}
                        </span>
                      )}
                      {!isPRFinished && checkSummary && checkSummary.total > 0 && (
                        <PullRequestCheckStatus
                          checkSummary={checkSummary}
                          className={cn(isGrid && "text-xs")}
                        />
                      )}
                      {prFreshnessNotice && <FreshnessIndicator notice={prFreshnessNotice} />}
                    </Button>
                  </ToolbarTooltipTrigger>
                  {!isPRFinished && checkSummary && checkSummary.total > 0 && (
                    <PullRequestCheckStatusAnnouncement checkSummary={checkSummary} />
                  )}

                  {!isPRFinished &&
                    selectedEnvironment?.autoMergeError &&
                    (isGrid ? (
                      // The grid has no tooltips and a phone has no hover, so
                      // the whole message shows on its own row.
                      <span
                        role="status"
                        className="order-last col-span-2 px-3 py-1 text-xs wrap-anywhere text-failure"
                      >
                        Auto-merge: {selectedEnvironment.autoMergeError}
                      </span>
                    ) : (
                      <AutoMergeErrorMessage message={selectedEnvironment.autoMergeError} />
                    ))}
                  {!isPRFinished && (
                    <ToolbarTooltipTrigger
                      tooltip={
                        autoMerge.enabled ? (
                          <>
                            <p>
                              {autoMerge.cleanup ? "Auto-merge & Cleanup" : "Auto-merge"} is on:
                              this PR merges as soon as GitHub reports it ready
                              {autoMerge.cleanup ? ", then this environment is deleted" : ""}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              Merge conflicts launch Resolve automatically. Click to turn off.
                            </p>
                            {autoMergeHold && (
                              <p className="text-xs text-muted-foreground">
                                Waiting: {autoMergeHold.message}
                              </p>
                            )}
                          </>
                        ) : !mergeDestination ? (
                          "Waiting for the destination branch."
                        ) : mergeTargetMismatch ? (
                          <p className="text-failure">
                            Targets {mergeTargetMismatch.actual}. Project target is{" "}
                            {mergeTargetMismatch.configured}.
                          </p>
                        ) : (
                          "Merge this PR automatically once it is ready, resolving conflicts as needed"
                        )
                      }
                    >
                      <Button
                        variant={isGrid ? "ghost" : "outline"}
                        size="icon-sm"
                        className={cn(
                          autoMerge.enabled &&
                            "border-green-600 bg-green-600/15 text-white hover:bg-green-600/25 hover:text-white",
                          !autoMerge.enabled && mergeTargetMismatch && "text-failure",
                        )}
                        onClick={autoMergeConfirmation.toggle}
                        {...autoMergeConfirmation.intent}
                        aria-label="Auto-merge"
                        aria-pressed={autoMerge.enabled}
                        disabled={autoMergeConfirmation.disabled}
                      >
                        {autoMerge.saving ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <AutoMergeIcon />
                        )}
                      </Button>
                    </ToolbarTooltipTrigger>
                  )}

                  {!isPRFinished && (
                    <ToolbarTooltipTrigger
                      tooltip={
                        isMerging ? (
                          "Merge in progress..."
                        ) : (
                          <>
                            <p>
                              {mergeability === "conflicts"
                                ? "PR has merge conflicts - click to resolve them or choose another option"
                                : mergeability === "checking"
                                  ? "GitHub is still checking whether this PR can be merged"
                                  : "Squash and merge this PR"}
                            </p>
                            {mergeTargetMismatch && (
                              <p className="text-xs text-failure">
                                Targets {mergeTargetMismatch.actual}, not the project&apos;s target
                                branch {mergeTargetMismatch.configured}
                              </p>
                            )}
                            {canConfigureResolve && (
                              <p className="text-xs text-muted-foreground">
                                ⌘⇧U or right-click/long-press to configure Resolve
                              </p>
                            )}
                          </>
                        )
                      }
                    >
                      {/* One button for every way to end the PR. It stays
                          enabled while GitHub computes mergeability: the
                          dialog disables only the options that need the
                          answer. Red means conflicts; green with a spinner
                          means the check is still running. */}
                      <Button
                        ref={resolveButtonRef}
                        variant={isGrid ? "ghost" : "default"}
                        size="sm"
                        className={cn(
                          "gap-2 touch-manipulation",
                          !isGrid &&
                            (mergeability === "conflicts"
                              ? "bg-destructive text-white hover:bg-destructive/90"
                              : "bg-green-600 text-white hover:bg-green-700"),
                          isGrid &&
                            (mergeability === "conflicts"
                              ? "text-failure"
                              : "text-green-600 dark:text-green-400"),
                        )}
                        data-mergeability={mergeability}
                        aria-description={
                          mergeability === "conflicts"
                            ? "Merge conflicts to resolve"
                            : mergeability === "checking"
                              ? "Checking mergeability"
                              : undefined
                        }
                        aria-haspopup="dialog"
                        onClick={(event) => {
                          if (resolveLongPress.shouldSuppressClick()) {
                            event.preventDefault();
                            return;
                          }
                          if (!isMerging) setMergeDialogOpen(true);
                        }}
                        onContextMenu={(event) => {
                          if (!canConfigureResolve) return;
                          event.preventDefault();
                          resolveLongPress.cancel();
                          openResolveDialog();
                        }}
                        {...resolveLongPress.handlers}
                        {...mergeDialogIntent(resolveLongPress.handlers.onPointerDown)}
                        data-toolbar-custom-context-menu={canConfigureResolve ? "true" : undefined}
                        disabled={isMerging}
                      >
                        {isMerging ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" />
                            <span className={cn(isGrid && "truncate text-xs")}>Merging...</span>
                          </>
                        ) : (
                          <>
                            {mergeability === "checking" ? (
                              <Loader2
                                className="h-4 w-4 animate-spin"
                                data-testid="merge-pr-checking"
                              />
                            ) : mergeability === "conflicts" ? (
                              <AlertTriangle className="h-4 w-4" />
                            ) : (
                              <GitMerge className="h-4 w-4" />
                            )}
                            <span className={cn(isGrid && "truncate text-xs")}>Merge PR</span>
                          </>
                        )}
                      </Button>
                    </ToolbarTooltipTrigger>
                  )}

                  {isPRFinished && (
                    <ToolbarTooltipTrigger
                      tooltip={`Delete this environment (PR is ${isPRMerged ? "merged" : "closed"})`}
                    >
                      <Button
                        variant={isGrid ? "ghost" : "destructive"}
                        size="sm"
                        className="gap-2"
                        disabled={isMerging || isSelectedEnvironmentDeleting}
                        onClick={() => {
                          setCleanupTarget({
                            environmentId: selectedEnvironment.id,
                            environmentName: selectedEnvironment.name,
                            isMerged: isPRMerged,
                          });
                          setCleanupDialogOpen(true);
                        }}
                      >
                        <Trash2 className="h-4 w-4" />
                        <span className={cn(isGrid && "truncate text-xs")}>Clean up</span>
                      </Button>
                    </ToolbarTooltipTrigger>
                  )}

                  {!isPRFinished && (
                    <ContextMenu>
                      <ToolbarContextMenuTrigger
                        tooltip={
                          !isRunning
                            ? "Container must be running"
                            : !canLaunchBackendJob
                              ? `All ${MAX_TABS} tabs are in use`
                              : "Launch agent to commit and push changes"
                        }
                      >
                        <Button
                          variant={isGrid ? "ghost" : "default"}
                          size="sm"
                          className="gap-2"
                          onClick={() => handlePushChanges()}
                          disabled={!isRunning || !canLaunchBackendJob}
                        >
                          <Upload className="h-4 w-4" />
                          <span className={cn(isGrid && "truncate text-xs")}>Push changes</span>
                        </Button>
                      </ToolbarContextMenuTrigger>
                      <ContextMenuContent>
                        {enabledAgents.has("claude") && (
                          <ContextMenuItem onClick={() => handlePushChanges("claude")}>
                            <ClaudeIcon className="mr-2 h-4 w-4" />
                            Push with Claude
                          </ContextMenuItem>
                        )}
                        {enabledAgents.has("codex") && (
                          <ContextMenuItem onClick={() => handlePushChanges("codex")}>
                            <CodexIcon className="mr-2 h-4 w-4" />
                            Push with Codex
                          </ContextMenuItem>
                        )}
                        {enabledAgents.has("opencode") && (
                          <ContextMenuItem onClick={() => handlePushChanges("opencode")}>
                            <OpenCodeIcon className="mr-2 h-4 w-4" />
                            Push with OpenCode
                          </ContextMenuItem>
                        )}
                        {enabledAgents.has("cursor") && (
                          <ContextMenuItem onClick={() => handlePushChanges("cursor")}>
                            <CursorAgentIcon className="mr-2 h-4 w-4" />
                            Push with Cursor
                          </ContextMenuItem>
                        )}
                        {enabledAgents.has("grok") && (
                          <ContextMenuItem onClick={() => handlePushChanges("grok")}>
                            <GrokBuildIcon className="mr-2 h-4 w-4" />
                            Push with Grok
                          </ContextMenuItem>
                        )}
                      </ContextMenuContent>
                    </ContextMenu>
                  )}
                </>
              )}

              {isGrid && deleteEnvironmentControl}
            </div>

            {/* Spacer to push right side content to the end */}
            <div className={cn("min-w-4 flex-1", isGrid && "hidden")} />

            {/* Right side: Create PR, Delete and the Files toggle (the grid adds the project tabs) */}
            <div
              className={cn(
                isGrid ? "col-span-2 grid grid-cols-2 gap-2" : "flex shrink-0 items-center gap-2",
              )}
            >
              {isGrid ? (
                <>
                  {projectTabs}
                  {projectMachineSwitcher}
                </>
              ) : !selectedEnvironment &&
                !isProjectView &&
                selectedProjectId !== ORKESTRATOR_WORKSPACE_ID ? (
                <span className="whitespace-nowrap text-sm text-muted-foreground">
                  Select an environment to get started
                </span>
              ) : null}

              {!isGrid && selectedEnvironment && !hasPR && createPrControl}
              {!isGrid && deleteEnvironmentControl}

              {isGrid && <AlertsButton mobile />}
              {isGrid && <KeepAwakeButton mobile />}
              {(isGrid || canToggleFilesPanel) && (
                <ToolbarTooltipTrigger
                  align="end"
                  tooltip={
                    <>
                      <p>{filesPanelOpen ? "Hide" : "Show"} file panel</p>
                      <p className="text-xs text-muted-foreground">⌘E</p>
                    </>
                  }
                >
                  <Button
                    variant="ghost"
                    size="icon"
                    className={cn(
                      "relative h-8 w-8",
                      filesPanelOpen &&
                        "bg-elevated text-foreground hover:bg-elevated-hover hover:text-foreground",
                    )}
                    onClick={toggleFilesPanel}
                    {...filesPanelIntent}
                    aria-label={`${filesPanelOpen ? "Hide" : "Show"} file panel`}
                    aria-pressed={filesPanelOpen}
                    disabled={!canToggleFilesPanel}
                  >
                    <FolderTree className="h-4 w-4" />
                    {isGrid ? (
                      <span className="flex min-w-0 items-center gap-1.5 text-xs">
                        <span className="truncate">
                          {filesPanelOpen ? "Hide files" : "Show files"}
                        </span>
                        {hasChanges && !filesPanelOpen && (
                          <span
                            className="h-2 w-2 shrink-0 rounded-full bg-primary"
                            aria-hidden="true"
                          />
                        )}
                      </span>
                    ) : hasChanges && !filesPanelOpen ? (
                      <span className="absolute right-0.5 top-0.5 h-2 w-2 rounded-full bg-primary" />
                    ) : null}
                  </Button>
                </ToolbarTooltipTrigger>
              )}
            </div>
          </div>
        </div>
        {!isGrid && isProjectView && (
          <div
            data-testid="project-navigation-bar"
            className={cn(
              "flex min-w-0 shrink-0 items-center border-b border-border/80 bg-chrome px-2 md:px-4",
              WORKSPACE_BAR_HEIGHT_CLASS,
            )}
          >
            {/* The end padding gives the last tab room to scroll fully into view:
                Chromium scrolls in whole pixels, so a fractional tab row that
                ended flush with the scrollport stayed a fraction of a pixel
                under the machine switcher. */}
            <div
              data-testid="project-navigation-scroller"
              className="flex min-w-0 flex-1 overflow-x-auto pe-1 [&::-webkit-scrollbar]:hidden"
              style={{ scrollbarWidth: "none" }}
            >
              {projectTabs}
            </div>
            {projectMachineSwitcher}
          </div>
        )}
      </ToolbarTooltipsEnabledContext.Provider>

      <LazyDialogSlot
        isLoading={ReviewLaunchDialog.isLoading}
        open={reviewDialogOpen}
        label="Loading review options…"
        getReturnFocus={() => launchReturnFocus(reviewButtonRef.current)}
        onCancel={() => setReviewDialogOpen(false)}
      >
        <ReviewLaunchDialog
          open={reviewDialogOpen}
          onOpenChange={setReviewDialogOpen}
          defaultTabType={resolveDefaultReviewTabType({
            defaultAgent: reviewLaunchDefaults.defaultAgent,
            environment: selectedEnvironment ?? undefined,
            global: config.global,
            repositoryConfig: selectedProjectId
              ? config.repositories[selectedProjectId]
              : undefined,
          })}
          catalog={reviewModelCatalog}
          preferredModels={reviewLaunchDefaults.preferredModels}
          preferredReasoningEfforts={reviewLaunchDefaults.preferredReasoningEfforts}
          preferredFastModes={reviewLaunchDefaults.preferredFastModes}
          onConfirm={handleConfiguredReview}
        />
      </LazyDialogSlot>
      <LazyDialogSlot
        isLoading={MultiReviewLaunchDialog.isLoading}
        open={multiReviewDialogOpen}
        label="Loading Multi Review options…"
        getReturnFocus={() => launchReturnFocus(multiReviewButtonRef.current)}
        onCancel={() => setMultiReviewDialogOpen(false)}
      >
        <MultiReviewLaunchDialog
          open={multiReviewDialogOpen}
          onOpenChange={(open) => {
            if (!multiReviewLaunchInFlightRef.current) setMultiReviewDialogOpen(open);
          }}
          defaultAgent={reviewLaunchDefaults.defaultAgent}
          catalog={reviewModelCatalog}
          preferredModels={reviewLaunchDefaults.preferredModels}
          preferredReasoningEfforts={reviewLaunchDefaults.preferredReasoningEfforts}
          preferredFastModes={reviewLaunchDefaults.preferredFastModes}
          defaultAutoAddressFindings={multiReviewAutoAddressFindings}
          defaultAutoPr={multiReviewAutoPr}
          reviewerDefaults={multiReviewReviewerDefaults}
          reviewModelDefaults={reviewPreparationLaunchDefaults}
          addressFindingsModelDefaults={addressFindingsLaunchDefaults}
          busy={multiReviewLaunchPending}
          resolvedDefaults={multiReviewResolvedDefaults}
          onConfirm={(selection) => void handleMultiReview(selection)}
        />
      </LazyDialogSlot>
      <LazyDialogSlot
        isLoading={AgentLaunchDialog.isLoading}
        open={scriptDialogOpen}
        label="Loading script options…"
        onCancel={closeScriptDialog}
        getReturnFocus={() => launchReturnFocus(createScriptButtonRef.current)}
      >
        <AgentLaunchDialog
          kind="create-script"
          open={scriptDialogOpen}
          onOpenChange={(open) => {
            if (!open) closeScriptDialog();
          }}
          defaultAgent={scriptLaunchDefaults.defaultAgent}
          catalog={reviewModelCatalog}
          enabledAgents={enabledAgentList}
          preferredModels={scriptLaunchDefaults.preferredModels}
          preferredReasoningEfforts={scriptLaunchDefaults.preferredReasoningEfforts}
          preferredFastModes={scriptLaunchDefaults.preferredFastModes}
          returnFocusRef={createScriptButtonRef}
          returnFocusFallback={() =>
            window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches
              ? document.querySelector<HTMLButtonElement>(MOBILE_TOOLS_TRIGGER_SELECTOR)
              : null
          }
          confirmDisabled={scriptSubmitting || Boolean(scriptEligibilityError)}
          error={scriptEligibilityError ?? scriptLaunchError}
          onConfirm={handleConfiguredCreateScript}
        />
      </LazyDialogSlot>
      <LazyDialogSlot
        isLoading={AgentLaunchDialog.isLoading}
        open={prDialogOpen}
        label="Loading pull request options…"
        onCancel={closePrDialog}
        getReturnFocus={() => launchReturnFocus(createPrButtonRef.current)}
      >
        <AgentLaunchDialog
          open={prDialogOpen}
          onOpenChange={(open) => {
            if (!open) closePrDialog();
          }}
          defaultAgent={prLaunchDefaults.defaultAgent}
          catalog={reviewModelCatalog}
          enabledAgents={enabledAgentList}
          preferredModels={prLaunchDefaults.preferredModels}
          preferredReasoningEfforts={prLaunchDefaults.preferredReasoningEfforts}
          preferredFastModes={prLaunchDefaults.preferredFastModes}
          targetBranch={prDialogTarget?.targetBranch ?? targetBranch}
          editableTargetBranch
          targetBranchSuggestions={prBranchSuggestions}
          targetBranchPending={prDialogTarget?.targetBranchPending === true}
          returnFocusRef={createPrButtonRef}
          // Below the mobile breakpoint this toolbar lives inside the tools
          // popover, which collapses as the dialog opens. The trigger stays
          // mounted but hidden, so focus has to return to the popover's own
          // trigger; the selector only matches while the popover is closed, which
          // is exactly when the Create PR button is unreachable.
          returnFocusFallback={() =>
            window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches
              ? document.querySelector<HTMLButtonElement>(MOBILE_TOOLS_TRIGGER_SELECTOR)
              : null
          }
          confirmDisabled={Boolean(prEligibilityError)}
          error={prEligibilityError ?? prLaunchError}
          onConfirm={handleConfiguredCreatePR}
        />
      </LazyDialogSlot>
      <LazyDialogSlot
        isLoading={AgentLaunchDialog.isLoading}
        open={resolveDialogOpen}
        label="Loading conflict resolution options…"
        onCancel={closeResolveDialog}
        getReturnFocus={() => launchReturnFocus(resolveButtonRef.current)}
      >
        <AgentLaunchDialog
          kind="resolve-conflicts"
          open={resolveDialogOpen}
          onOpenChange={(open) => {
            if (!open) closeResolveDialog();
          }}
          defaultAgent={resolveLaunchDefaults.defaultAgent}
          catalog={reviewModelCatalog}
          enabledAgents={enabledAgentList}
          preferredModels={resolveLaunchDefaults.preferredModels}
          preferredReasoningEfforts={resolveLaunchDefaults.preferredReasoningEfforts}
          preferredFastModes={resolveLaunchDefaults.preferredFastModes}
          targetBranch={resolveDialogTarget?.targetBranch ?? targetBranch}
          targetBranchPending={resolveDialogTarget?.targetBranchPending === true}
          returnFocusRef={resolveButtonRef}
          returnFocusFallback={() =>
            window.matchMedia(MOBILE_SHELL_MEDIA_QUERY).matches
              ? document.querySelector<HTMLButtonElement>(MOBILE_TOOLS_TRIGGER_SELECTOR)
              : null
          }
          confirmDisabled={Boolean(resolveEligibilityError)}
          busy={resolveLaunchInFlight}
          error={resolveEligibilityError ?? resolveLaunchError}
          onConfirm={(selection) => void handleConfiguredResolve(selection)}
        />
      </LazyDialogSlot>

      {/* Editor Error Dialog */}
      <AlertDialog open={!!editorError} onOpenChange={() => setEditorError(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Failed to open editor</AlertDialogTitle>
            <AlertDialogDescription className="space-y-2">
              <p>{editorError}</p>
              <p className="text-xs">
                Make sure you have the{" "}
                {config.global.preferredEditor === "cursor" ? "Cursor" : "VS Code"} CLI installed
                and the Dev Containers extension is enabled.
              </p>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogAction onClick={() => setEditorError(null)}>OK</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {deleteTarget && (
        <LocalEnvironmentDeleteDialog
          environment={deleteTarget}
          onCancel={() => setDeleteTargetId(null)}
          onConfirm={() => void handleConfirmDelete()}
        />
      )}

      {/* Cleanup Environment Confirmation Dialog */}
      <AlertDialog
        open={cleanupDialogOpen}
        onOpenChange={(open) => {
          setCleanupDialogOpen(open);
          if (!open) {
            setCleanupError(null);
            setCleanupTarget(null);
          }
        }}
      >
        <AlertDialogContent className="max-h-[calc(100vh-2rem)] overflow-hidden">
          <AlertDialogHeader>
            <AlertDialogTitle>Clean up environment</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete the environment "
              {cleanupTarget?.environmentName ?? selectedEnvironment?.name}". The PR has been{" "}
              {cleanupTargetIsMerged ? "merged" : "closed"}, so this environment is no longer
              needed.
              {cleanupTargetIsMerged
                ? " The PR's remote branch will be deleted only if it is owned by this environment in the same repository."
                : ""}{" "}
              Its container, persistent storage and any recovery copies kept from earlier rebuilds
              are deleted with it. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {cleanupError && (
            <div className="min-w-0 max-h-[min(16rem,40vh)] overflow-y-auto overflow-x-hidden rounded-md bg-destructive/10 p-3 text-sm text-failure whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
              Failed to delete environment: {cleanupError}
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isCleanupTargetDeleting}>Cancel</AlertDialogCancel>
            <Button
              onClick={handleCleanup}
              disabled={isCleanupTargetDeleting}
              variant="destructive"
            >
              {isCleanupTargetDeleting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Deleting...
                </>
              ) : (
                "Delete environment"
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Merge PR options: merge, merge & cleanup, resolve, auto-merge & cleanup */}
      {autoMergeConfirmation.confirmation}
      <LazyDialogSlot
        open={mergeDialogOpen}
        isLoading={MergePrDialog.isLoading}
        label="Loading merge options…"
        onCancel={() => setMergeDialogOpenClearingError(false)}
        getReturnFocus={() => launchReturnFocus(resolveButtonRef.current)}
      >
        <MergePrDialog
          open={mergeDialogOpen}
          onOpenChange={setMergeDialogOpenClearingError}
          mergeability={mergeability}
          sourceBranch={<BranchName>{sourceBranch}</BranchName>}
          targetBranch={
            mergeTargetBranch && (
              <BranchName mismatch={mergeTargetMismatch !== null}>{mergeTargetBranch}</BranchName>
            )
          }
          targetMismatch={mergeTargetMismatch}
          prIdentity={mergePrIdentity ?? undefined}
          prLabel={pullRequestLabel(mergeDestination?.expectedPrUrl)}
          deletesBranch={Boolean(
            selectedEnvironment &&
            isEnvironmentOwnedBranch(selectedEnvironment.id, selectedEnvironment.branch),
          )}
          mergeError={mergeError}
          merge={{
            disabledReason: isMerging
              ? "A merge is already in progress."
              : !isRunning
                ? isLocalEnvironment
                  ? "The environment must be ready to merge."
                  : "The container must be running to merge."
                : mergeability === "checking"
                  ? "Available once GitHub finishes checking whether this PR can be merged."
                  : mergeability === "conflicts"
                    ? "Resolve the merge conflicts before merging."
                    : null,
            onMerge: (cleanupAfterMerge) => void handleMergePR(cleanupAfterMerge),
          }}
          resolve={{
            disabledReason:
              mergeability === "mergeable"
                ? "GitHub reports no merge conflicts to resolve."
                : !isRunning
                  ? isLocalEnvironment
                    ? "The environment must be ready to resolve conflicts."
                    : "The container must be running to resolve conflicts."
                  : !canLaunchResolve
                    ? `All ${MAX_TABS} tabs are in use. Close one first.`
                    : null,
            busy: resolveLaunchInFlight,
            onResolve: () => {
              setMergeDialogOpenClearingError(false);
              void handleResolveConflicts();
            },
            onConfigure: canConfigureResolve
              ? () => {
                  setMergeDialogOpenClearingError(false);
                  openResolveDialog();
                }
              : null,
          }}
          autoMergeCleanup={{
            disabledReason: selectedEnvironment?.projectHome
              ? "The project's home environment is never deleted; use the auto-merge toggle instead."
              : null,
            active: autoMerge.cleanup,
            saving: autoMerge.saving,
            hold: autoMergeHold,
            onArm: () => {
              setMergeDialogOpenClearingError(false);
              if (selectedEnvironment && mergeDestination) {
                void armAutoMergeCleanup(
                  selectedEnvironment.id,
                  (enabled, cleanup) => autoMerge.set(enabled, cleanup, mergeDestination),
                  autoMergeHold,
                );
              }
            },
          }}
        />
      </LazyDialogSlot>
    </>
  );
}
