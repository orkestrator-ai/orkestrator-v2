import { environmentDeletionFailure } from "@orkestrator/protocol/node-summaries";
import { useEnvironmentChangeProjection } from "@/hooks/useChangeProjection";
import { environmentBrowserTarget, environmentEntryIntent } from "@/lib/preview-service-entry";
import {
  ensurePreviewServiceSync,
  previewServiceStore,
  usePreviewServiceStore,
} from "@/stores/previewServiceStore";
import {
  agentSettingsTiers,
  resolvedActionDefault,
  resolvedDefaultAgent,
} from "@/lib/agent-settings";
import {
  resolveActionDefaults,
  resolveAgentPlatformSettings,
} from "@orkestrator/protocol/agent-settings";
import { isEnvironmentSetupSettled } from "@orkestrator/protocol/environment-readiness";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useUIStore, type ProjectBoardTab } from "@/stores/uiStore";
import { handOffEnvironmentCleanup } from "@/lib/federation/command-coordinator";
import { windowScopeOf } from "@/lib/node-scope/window-scope";
import { useEnvironmentStore } from "@/stores/environmentStore";
import { useProjectStore } from "@/stores/projectStore";
import { useConfigStore } from "@/stores/configStore";
import { useFilesPanelStore } from "@/stores/filesPanelStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { useTerminalContext, MAX_TABS, type AgentLaunchModeOverride } from "@/contexts";
import { detectShortcutPlatform, tabShortcutTarget } from "@/lib/keyboard-shortcuts";
import type { DefaultAgent, Environment } from "@/types";
import type {
  ActionDefaultKey,
  ResolvedActionDefault,
} from "@orkestrator/protocol/action-defaults";
import { usePullRequest } from "@/hooks/usePullRequest";
import { useEnvironmentActions } from "@/hooks/useEnvironments";
import {
  defaultPrTargetBranch,
  resolvePrTargetBranch,
  type PrTargetRepositorySettings,
  PUSH_CHANGES_TAB_TITLE,
  REVIEW_TAB_TITLE,
} from "@orkestrator/protocol/git-workflow-prompts";
import { createOrkestratorScriptPrompt } from "@orkestrator/protocol/orkestrator-script-prompt";
import { backendForScope } from "@/lib/backend/scope-backend";
import { getEnvironmentBrowserUrl, getEnvironmentPortAddress } from "@/lib/environment-address";
import { isBackendOnAnotherDevice, isGatewayBrowserPreviewSupported } from "@/lib/gateway-url";
import { showTabLimitReachedToast } from "@/lib/tab-limit-toast";
import { isModalDialogOpen, onAppShortcut } from "@/lib/app-shortcuts";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { beginTabLaunch, claimTabLaunch } from "@/lib/tab-launch";
import type { TabLaunchSurface } from "@/stores/tabLaunchStore";
import type { ReviewLaunchSelection } from "@/components/review/ReviewLaunchDialog";
import { getReviewAgent } from "@/components/review/review-tab-options";
import type { MultiReviewLaunchSelection } from "@/components/review/MultiReviewLaunchDialog";
import { type AgentLaunchSelection } from "@/components/launch/AgentLaunchDialog";
import { useReviewModelCatalog } from "@/hooks/useBuildLaunchOptions";
import { modelSupportsSpeed } from "@/lib/agent-launch";
import { useLongPressAction } from "@/hooks/useLongPressAction";
import { useGitWorkflow } from "./useGitWorkflow";
import { createUuid } from "@/lib/uuid";
import { paneLayoutStore, usePaneLayoutStore, getAllLeaves } from "@/stores/paneLayoutStore";
import { findProjectHomeEnvironment } from "@/lib/project-home";
import { prTargetBranchSuggestions } from "@/lib/pr-target-branches";
import {
  configuredPrTargetBranch,
  environmentPrDestination,
  prTargetMismatch,
} from "@/lib/pr-target-mismatch";
import { useDockerAvailability } from "@/contexts/DockerAvailabilityContext";
import { mergePrControl } from "@/lib/merge-pr-control";
import { useMergePrRequestStore } from "@/stores/mergePrRequestStore";
import { toast } from "sonner";
import type { ResolveLaunchResult } from "./ActionBar.types";
import { createLogger, formatLogError } from "@/lib/logger";
import { useScopeBackend } from "@/hooks/useScopeBackend";

const log = createLogger("web.action-bar");

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return !!target.closest("input, textarea, select, [contenteditable='true'], .xterm");
}

export interface ActionBarControllerInput {
  presentation: "bar" | "grid";
}

export function useActionBarController({ presentation }: ActionBarControllerInput) {
  const nodeBackend = useScopeBackend();
  const dockerAvailable = useDockerAvailability();
  const isGrid = presentation === "grid";
  const selectedEnvironmentId = useUIStore((state) => state.selectedEnvironmentId);
  const selectedProjectId = useUIStore((state) => state.selectedProjectId);
  const selectProject = useUIStore((state) => state.selectProject);
  const setProjectCollapsed = useUIStore((state) => state.setProjectCollapsed);
  const selectEnvironment = useUIStore((state) => state.selectEnvironment);
  const projectBoardTab = useUIStore((state) => state.projectBoardTab);
  const setProjectBoardTab = useUIStore((state) => state.setProjectBoardTab);
  const selectedEnvironment = useEnvironmentStore((state) =>
    selectedEnvironmentId
      ? state.environments.find((environment) => environment.id === selectedEnvironmentId)
      : undefined,
  );
  const workspaceReady = isEnvironmentSetupSettled(selectedEnvironment);
  const setupRunning = selectedEnvironment?.setupPhase === "running";
  const getProjectById = useProjectStore((state) => state.getProjectById);
  const config = useConfigStore((state) => state.config);
  const { createTab, selectTab, tabCount } = useTerminalContext();
  const filesPanelOpen = useFilesPanelChromeStore((state) => state.isOpen);
  const toggleFilesPanelStore = useFilesPanelChromeStore((state) => state.togglePanel);
  const openFilesPanelOnAllFiles = useFilesPanelStore((state) => state.openPanelOnAllFiles);
  const changes = useFilesPanelStore((state) => state.changes);
  // The Files button's dot follows the environment's backend measurement; the
  // panel's legacy list is only the fallback for a backend without one.
  const changeProjection = useEnvironmentChangeProjection(selectedEnvironmentId);
  const hasChanges = changeProjection ? changeProjection.badge.visible : changes.length > 0;
  const sidebarOpen = useUIChromeStore((state) => state.sidebarOpen);
  const toggleSidebar = useUIChromeStore((state) => state.toggleSidebar);

  const [isOpeningEditor, setIsOpeningEditor] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [runCommands, setRunCommands] = useState<string[] | null>(null);
  const [isLoadingRunCommands, setIsLoadingRunCommands] = useState(false);
  /** Bumped to re-read orkestrator-ai.json without changing the environment. */
  const [runCommandsRescanToken, setRunCommandsRescanToken] = useState(0);
  /** Source of the last run-command load; a repeat read of it refreshes quietly. */
  const runCommandsSourceRef = useRef<string | null>(null);
  const agentActivityObservationRef = useRef<{
    environmentId: string | null;
    state: Environment["agentActivityState"];
    completedAt: Environment["agentSessionCompletedAt"];
  }>({ environmentId: null, state: undefined, completedAt: undefined });
  const [cleanupDialogOpen, setCleanupDialogOpen] = useState(false);
  const [cleanupTarget, setCleanupTarget] = useState<{
    environmentId: string;
    environmentName: string;
    isMerged: boolean;
  } | null>(null);
  const cleanupTargetRef = useRef(cleanupTarget);
  cleanupTargetRef.current = cleanupTarget;
  const [deletingEnvironmentId, setDeletingEnvironmentId] = useState<string | null>(null);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  // The trash button's confirmation stays with the environment it was opened
  // for, so a selection change underneath it cannot retarget the deletion.
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const deleteTarget = useEnvironmentStore((state) =>
    deleteTargetId
      ? (state.environments.find((environment) => environment.id === deleteTargetId) ?? null)
      : null,
  );
  const [mergeDialogIdentity, setMergeDialogIdentity] = useState<string | null>(null);
  const [mergingEnvironmentId, setMergingEnvironmentId] = useState<string | null>(null);
  // A row's "Merge PR" menu item selects its environment and asks for the
  // dialog the green button opens. Eligibility is checked once on admission;
  // an admitted dialog has the same lifetime as one opened with the button.
  const mergePrRequest = useMergePrRequestStore((state) => state.request);
  // The selected environment is on this action bar's node; a request for the
  // same id on another node is not for it.
  const actionBarScope = useScopesWithCommandFallback().scope;
  const actionBarNodeId = actionBarScope.nodeId;
  // The selected environment's pane layouts, on the same node (plan item 3013).
  const paneLayouts = actionBarScope.store(paneLayoutStore);
  const selectedMergePrControl = selectedEnvironment
    ? mergePrControl(selectedEnvironment, {
        dockerAvailable,
        merging: mergingEnvironmentId === selectedEnvironmentId,
      })
    : null;
  const mergePrRequested =
    mergePrRequest !== null &&
    mergePrRequest.nodeId === actionBarNodeId &&
    mergePrRequest.environmentId === selectedEnvironmentId &&
    selectedMergePrControl?.disabled === false;
  const mergePrIdentity = selectedEnvironment
    ? JSON.stringify([actionBarNodeId, selectedEnvironment.id, selectedEnvironment.prUrl])
    : null;
  if (mergeDialogIdentity !== null && mergeDialogIdentity !== mergePrIdentity) {
    setMergeDialogIdentity(null);
  }
  const [handledMergePrNonce, setHandledMergePrNonce] = useState<number | null>(null);
  // Adjust this component's state before committing a new request, so later
  // readiness updates cannot dismiss a confirmation the user is reading.
  if (mergePrRequest && mergePrRequest.nonce !== handledMergePrNonce) {
    setHandledMergePrNonce(mergePrRequest.nonce);
    if (mergePrRequested) setMergeDialogIdentity(mergePrIdentity);
  }
  const mergeDialogOpen = mergeDialogIdentity !== null && mergeDialogIdentity === mergePrIdentity;
  const setMergeDialogOpen = useCallback(
    (open: boolean) => {
      setMergeDialogIdentity(open ? mergePrIdentity : null);
      if (open) return;
      const request = useMergePrRequestStore.getState().request;
      if (request) useMergePrRequestStore.getState().clearMergePrRequest(request.nonce);
    },
    [mergePrIdentity],
  );
  useEffect(() => {
    if (mergePrRequest) {
      useMergePrRequestStore.getState().clearMergePrRequest(mergePrRequest.nonce);
    }
  }, [mergePrRequest]);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [resolveLaunchEnvironmentId, setResolveLaunchEnvironmentId] = useState<string | null>(null);

  const resolveLaunchEnvironmentIdRef = useRef<string | null>(null);
  const selectedEnvironmentIdRef = useRef(selectedEnvironmentId);
  selectedEnvironmentIdRef.current = selectedEnvironmentId;
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const [scriptDialogEnvironmentId, setScriptDialogEnvironmentId] = useState<string | null>(null);
  const [scriptLaunchError, setScriptLaunchError] = useState<string | null>(null);
  const scriptDialogOpen = scriptDialogEnvironmentId !== null;
  const scriptSubmitRef = useRef(false);
  const [scriptSubmitting, setScriptSubmitting] = useState(false);
  const createScriptButtonRef = useRef<HTMLButtonElement>(null);
  const [multiReviewDialogOpen, setMultiReviewDialogOpen] = useState(false);
  const [multiReviewLaunchPending, setMultiReviewLaunchPending] = useState(false);
  const multiReviewLaunchInFlightRef = useRef(false);
  const [prDialogTarget, setPrDialogTarget] = useState<{
    environmentId: string;
    projectId: string;
    targetBranch: string;
    /** The project's settings are still being read (ui-performance 2006, FB-10e). */
    targetBranchPending?: boolean;
  } | null>(null);
  const [prLaunchError, setPrLaunchError] = useState<string | null>(null);
  const [prBranchSuggestions, setPrBranchSuggestions] = useState<string[]>([]);
  const prBranchRequestRef = useRef(0);
  const resolveBranchRequestRef = useRef(0);
  const prDialogOpen = prDialogTarget !== null;
  const createPrButtonRef = useRef<HTMLButtonElement>(null);
  const [resolveDialogTarget, setResolveDialogTarget] = useState<{
    environmentId: string;
    projectId: string;
    targetBranch: string;
    /** The project's settings are still being read (ui-performance 2006, FB-10e). */
    targetBranchPending?: boolean;
  } | null>(null);
  const [resolveLaunchError, setResolveLaunchError] = useState<string | null>(null);
  const resolveDialogOpen = resolveDialogTarget !== null;
  const resolveButtonRef = useRef<HTMLButtonElement>(null);

  const anyLaunchDialogOpen =
    reviewDialogOpen ||
    scriptDialogOpen ||
    multiReviewDialogOpen ||
    prDialogOpen ||
    resolveDialogOpen;
  const reviewModelCatalog = useReviewModelCatalog(selectedProjectId ?? "", anyLaunchDialogOpen);
  // Drag-to-scroll state for toolbar
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [startX, setStartX] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);

  const selectedProject = selectedProjectId ? getProjectById(selectedProjectId) : null;
  // A project's page runs on its project home, the environment that works
  // directly in the checkout: the toolbar's environment controls target it
  // while the project tabs choose between its own tabs and the board panels.
  const isProjectHomeSelected = selectedEnvironment?.projectHome === true;
  const isProjectView = !!selectedProject && (!selectedEnvironment || isProjectHomeSelected);
  /** A board panel, rather than environment tabs, fills the main view. */
  const isProjectBoardView =
    isProjectView && (!isProjectHomeSelected || projectBoardTab !== "home");
  const projectDeleting = useProjectStore((state) =>
    state.deletingProjects.has(selectedProjectId ?? ""),
  );
  const projectHomeId = useEnvironmentStore((state) =>
    selectedProjectId && !projectDeleting
      ? (findProjectHomeEnvironment(
          state.environments,
          selectedProjectId,
          state.deletingEnvironments,
        )?.id ?? null)
      : null,
  );
  // The project board shows the project's own checkout in the files panel, so
  // the toggle stays available whenever the project has one configured.
  const hasProjectCheckout = !!selectedProject?.localPath?.trim();
  const canToggleFilesPanel = !!selectedEnvironment || (isProjectView && hasProjectCheckout);
  const toggleFilesPanel = useCallback(() => {
    // Nothing is being changed on the project board, so the checkout opens on
    // its file tree rather than an empty change list.
    if (!filesPanelOpen && isProjectBoardView && hasProjectCheckout) {
      openFilesPanelOnAllFiles();
      return;
    }
    toggleFilesPanelStore();
  }, [
    filesPanelOpen,
    isProjectBoardView,
    hasProjectCheckout,
    openFilesPanelOnAllFiles,
    toggleFilesPanelStore,
  ]);

  // Jobs launched from the board run in the project home, whose tabs the
  // board covers. Bring them forward so the launched tab is visible.
  const projectHomeRevealRef = useRef<{ homeId: string | null; tab: ProjectBoardTab }>({
    homeId: null,
    tab: projectBoardTab,
  });
  projectHomeRevealRef.current = {
    homeId: isProjectHomeSelected ? (selectedEnvironmentId ?? null) : null,
    tab: projectBoardTab,
  };
  // Focus moves when the user presses, not when the backend finishes.
  const beginLaunchedTab = useCallback(
    (environmentId: string, tabId: string, title: string, surface: TabLaunchSurface = "agent") => {
      const { homeId, tab } = projectHomeRevealRef.current;
      if (homeId === environmentId && tab !== "home") setProjectBoardTab("home");
      return beginTabLaunch(environmentId, { tabId, title, surface }, actionBarScope);
    },
    [actionBarScope, setProjectBoardTab],
  );

  const openProjectBoardTab = useCallback(
    (tab: typeof projectBoardTab) => {
      if (!selectedProjectId) return;
      setProjectBoardTab(tab);
      selectEnvironment(projectHomeId);
    },
    [projectHomeId, selectEnvironment, selectedProjectId, setProjectBoardTab],
  );

  const isCleanupTargetDeleting = Boolean(
    cleanupTarget &&
    (deletingEnvironmentId === cleanupTarget.environmentId ||
      (selectedEnvironmentId === cleanupTarget.environmentId &&
        selectedEnvironment &&
        !environmentDeletionFailure(selectedEnvironment) &&
        (selectedEnvironment.lifecycleOperation === "deleting" ||
          selectedEnvironment.deletionRequestedAt))),
  );
  const isMerging = Boolean(
    selectedEnvironmentId &&
    (mergingEnvironmentId === selectedEnvironmentId ||
      selectedEnvironment?.lifecycleOperation === "merging"),
  );

  const isLocalEnvironment = selectedEnvironment?.environmentType === "local";
  const isLocalReady = isLocalEnvironment && !!selectedEnvironment?.worktreePath;
  const isRunning =
    isLocalReady ||
    (dockerAvailable && !isLocalEnvironment && selectedEnvironment?.status === "running");

  const {
    prUrl,
    prState,
    hasMergeConflicts,
    checkSummary,
    prTitle,
    monitorSyncStatus,
    lastSuccessfulCheckAt,
    viewPR,
  } = usePullRequest({
    environmentId: selectedEnvironmentId,
  });

  // Actions only: the list would re-render the whole bar on every environment
  // change (efficiency finding R-5). The selected project's list is still
  // loaded when it changes, as the list hook did here.
  const { deleteEnvironment, loadEnvironments } = useEnvironmentActions({
    listenForRenameEvents: false,
  });
  useEffect(() => {
    if (selectedProjectId) void loadEnvironments(selectedProjectId);
  }, [selectedProjectId, loadEnvironments]);

  const hasPR = !!prUrl;
  const { launchGitWorkflow, createPrLaunchPending } = useGitWorkflow(
    actionBarScope,
    selectedEnvironmentId,
    beginLaunchedTab,
  );
  const isPRMerged = prState === "merged";
  const cleanupTargetIsMerged = cleanupTarget?.isMerged ?? isPRMerged;
  const isPRClosed = prState === "closed";
  const isPRFinished = isPRMerged || isPRClosed;
  const isSelectedEnvironmentDeleting = Boolean(
    selectedEnvironment &&
    !environmentDeletionFailure(selectedEnvironment) &&
    (selectedEnvironment.lifecycleOperation === "deleting" ||
      selectedEnvironment.deletionRequestedAt),
  );
  // In flight from this window only. A deletion that failed keeps its record's
  // marker, and deleting again retries it, as it does from a row.
  const isSelectedEnvironmentDeleteInFlight = useEnvironmentStore((state) =>
    selectedEnvironmentId ? state.deletingEnvironments.has(selectedEnvironmentId) : false,
  );

  const canCreateTab = !!createTab && tabCount < MAX_TABS;
  // Workflow launches publish their own durable tab and start in the backend.
  // They must not depend on the active environment's renderer tab factory.
  const canLaunchBackendJob = Boolean(selectedEnvironmentId && tabCount < MAX_TABS);
  // A resend needs no new tab, so a full tab bar only stops Resolve when there
  // is no Resolve tab to send to. The backend decides whether that tab can
  // still take the prompt, and reports the tab limit if it has to open another.
  const hasOpenResolveTab = usePaneLayoutStore((state) => {
    const pane = selectedEnvironmentId ? state.environments.get(selectedEnvironmentId) : undefined;
    return Boolean(
      pane &&
      getAllLeaves(pane.root).some((leaf) =>
        leaf.tabs.some((tab) => tab.jobCompletionAction === "refresh-pr-after-agent-completion"),
      ),
    );
  });
  const canLaunchResolve =
    canLaunchBackendJob || Boolean(selectedEnvironmentId && hasOpenResolveTab);
  const editorOnAnotherDevice = isBackendOnAnotherDevice(actionBarScope);
  // For containers, we need containerId; for local environments, we need worktreePath
  const canOpenEditor =
    !editorOnAnotherDevice &&
    isRunning &&
    ((isLocalEnvironment && !!selectedEnvironment?.worktreePath) ||
      (!isLocalEnvironment && !!selectedEnvironment?.containerId));
  const environmentPortAddress = getEnvironmentPortAddress(selectedEnvironment);
  const environmentBrowserUrl = getEnvironmentBrowserUrl(selectedEnvironment);
  // Web and iOS clients can preview registered services through private
  // preview origins (opened top-level), even though they have no native view.
  const previewPublicationAvailable = usePreviewServiceStore(
    (state) => state.capabilities?.surfaces.browserTopLevel.available === true,
  );
  useEffect(() => {
    ensurePreviewServiceSync(actionBarScope);
    void actionBarScope.store(previewServiceStore).getState().loadCapabilities();
  }, [actionBarScope]);
  const browserPreviewSupported = isGatewayBrowserPreviewSupported() || previewPublicationAvailable;
  const canCopyEnvironmentUrl = !!environmentPortAddress;

  // The object test only narrows the type: no environment means no
  // cleanupAfterMergeError, so `!error` already covers that case. Depending on
  // the whole environment would re-open a dismissed dialog on any field change.
  // Deletion completion must not re-open the same persisted error either; only
  // selection/error changes should trigger this effect, guarded while deleting.
  /* oxlint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    const error = selectedEnvironment?.cleanupAfterMergeError;
    if (!selectedEnvironment || !error || deletingEnvironmentId === selectedEnvironment.id) return;
    setCleanupTarget({
      environmentId: selectedEnvironment.id,
      environmentName: selectedEnvironment.name,
      isMerged: true,
    });
    setCleanupError(error);
    setCleanupDialogOpen(true);
  }, [
    selectedEnvironment?.cleanupAfterMergeError,
    selectedEnvironment?.id,
    selectedEnvironment?.name,
  ]);
  /* oxlint-enable react-hooks/exhaustive-deps */

  // Handler for opening in editor
  const handleOpenInEditor = useCallback(async () => {
    if (editorOnAnotherDevice) return;

    // Extract values for type safety
    const worktreePath = selectedEnvironment?.worktreePath;
    const containerId = selectedEnvironment?.containerId;

    // For local environments, use worktreePath; for containers, use containerId
    if (isLocalEnvironment && !worktreePath) return;
    if (!isLocalEnvironment && !containerId) return;

    setIsOpeningEditor(true);
    setEditorError(null);
    try {
      const editor = config.global.preferredEditor || "vscode";
      if (isLocalEnvironment && worktreePath) {
        await backendForScope(actionBarScope).openLocalInEditor(worktreePath, editor);
      } else if (containerId) {
        await backendForScope(actionBarScope).openInEditor(containerId, editor);
      }
    } catch (err) {
      log.error("editor.open-failed", { error: formatLogError(err) });
      const errorMessage = err instanceof Error ? err.message : String(err);
      setEditorError(errorMessage);
    } finally {
      setIsOpeningEditor(false);
    }
  }, [
    actionBarScope,
    selectedEnvironment?.containerId,
    selectedEnvironment?.worktreePath,
    editorOnAnotherDevice,
    isLocalEnvironment,
    config.global.preferredEditor,
  ]);

  const handleCopyEnvironmentUrl = useCallback(() => {
    if (!environmentPortAddress) return;

    navigator.clipboard
      .writeText(environmentPortAddress)
      .then(() => {
        toast.success("Copied URL", { description: environmentPortAddress });
      })
      .catch(() => {
        toast.error("Failed to copy URL");
      });
  }, [environmentPortAddress]);

  // Get the default agent - per-environment override takes precedence over global config
  const enabledAgentList = useMemo<DefaultAgent[]>(
    () => config.global.enabledAgentPlatforms ?? ["claude", "codex", "opencode"],
    [config.global.enabledAgentPlatforms],
  );
  const enabledAgents = useMemo(() => new Set<DefaultAgent>(enabledAgentList), [enabledAgentList]);
  const configuredDefaultAgent: DefaultAgent = resolvedDefaultAgent(
    config,
    selectedEnvironment?.projectId,
    selectedEnvironment,
  );
  const defaultAgent: DefaultAgent = enabledAgents.has(configuredDefaultAgent)
    ? configuredDefaultAgent
    : (enabledAgents.values().next().value ?? "claude");
  /** The one configured default shared by plain clicks and launch dialogs. */
  const settingsTiers = useMemo(
    () => agentSettingsTiers(config, selectedEnvironment?.projectId, selectedEnvironment),
    [config, selectedEnvironment],
  );
  const actionDefaultFor = useCallback(
    (key: ActionDefaultKey) => resolvedActionDefault(settingsTiers, key, enabledAgentList),
    [enabledAgentList, settingsTiers],
  );
  const { preferredModelsByPlatform, preferredEffortsByPlatform, preferredFastModesByPlatform } =
    useMemo(() => {
      const models: Partial<Record<DefaultAgent, string>> = {};
      const efforts: Partial<Record<DefaultAgent, string>> = {};
      const fastModes: Partial<Record<DefaultAgent, boolean>> = {};
      for (const platform of enabledAgentList) {
        const resolved = resolveAgentPlatformSettings(settingsTiers, platform);
        if (resolved.model) models[platform] = resolved.model;
        if (resolved.reasoningEffort) efforts[platform] = resolved.reasoningEffort;
        if (typeof resolved.fastMode === "boolean") fastModes[platform] = resolved.fastMode;
      }
      return {
        preferredModelsByPlatform: models,
        preferredEffortsByPlatform: efforts,
        preferredFastModesByPlatform: fastModes,
      };
    }, [enabledAgentList, settingsTiers]);
  /**
   * One resolved action default as launch-dialog preferences.
   *
   * The platform maps are the base every time. Layering one action's own model,
   * reasoning level and speed over a *different* action's preferences would let
   * that other action's choices reach this one, which is exactly what a
   * per-action default exists to prevent.
   */
  const launchDialogDefaultsFromResolved = useCallback(
    (actionDefault: ResolvedActionDefault) => {
      return {
        defaultAgent: actionDefault.agent,
        // Each platform's own resolved model, so the dialog opens on what that
        // platform would actually run rather than on a model from another
        // platform's catalogue.
        preferredModels: {
          ...preferredModelsByPlatform,
          ...(actionDefault.model ? { [actionDefault.agent]: actionDefault.model } : {}),
        },
        preferredReasoningEfforts: {
          ...preferredEffortsByPlatform,
          ...(actionDefault.reasoningEffort
            ? { [actionDefault.agent]: actionDefault.reasoningEffort }
            : {}),
        },
        preferredFastModes: {
          ...preferredFastModesByPlatform,
          ...(actionDefault.fastMode !== undefined
            ? { [actionDefault.agent]: actionDefault.fastMode }
            : {}),
        },
      };
    },
    [preferredEffortsByPlatform, preferredFastModesByPlatform, preferredModelsByPlatform],
  );
  /** Settings action defaults as launch-dialog preferences. */
  const launchDialogDefaultsFor = useCallback(
    (key: ActionDefaultKey) => launchDialogDefaultsFromResolved(actionDefaultFor(key)),
    [actionDefaultFor, launchDialogDefaultsFromResolved],
  );
  /** Launch-dialog preferences only when this action names an enabled platform. */
  const configuredLaunchDialogDefaultsFor = useCallback(
    (key: ActionDefaultKey) => {
      const configured = resolveActionDefaults(settingsTiers)[key];
      if (!configured?.platform || !enabledAgents.has(configured.platform)) return undefined;
      return launchDialogDefaultsFor(key);
    },
    [enabledAgents, launchDialogDefaultsFor, settingsTiers],
  );

  // On a scope cache miss, read settings from the environment's owning node.
  const readPrTargetRepositorySettings = useCallback(
    async (projectId: string): Promise<PrTargetRepositorySettings | undefined> => {
      try {
        return await backendForScope(actionBarScope).getRepositoryConfig(projectId);
      } catch (error) {
        log.warn("pr-target.repository-config-unavailable", { error: formatLogError(error) });
        return undefined;
      }
    },
    [actionBarScope],
  );

  // Handler for code review
  const handleReview = useCallback(
    async (
      agentOverride?: AgentPlatform,
      launchOptions?: {
        agentLaunchMode?: AgentLaunchModeOverride;
        initialAgentModel?: string;
        initialReasoningEffort?: string;
        initialFastMode?: boolean;
      },
    ) => {
      if (!canLaunchBackendJob) return;
      try {
        await launchGitWorkflow("review.start", REVIEW_TAB_TITLE, agentOverride, launchOptions);
      } catch (error) {
        toast.error("Could not start review", {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [canLaunchBackendJob, launchGitWorkflow],
  );

  const openReviewDialog = useCallback(() => {
    if (!selectedEnvironment || !canCreateTab) return;
    setReviewDialogOpen(true);
  }, [canCreateTab, selectedEnvironment]);

  const reviewLongPress = useLongPressAction(
    openReviewDialog,
    Boolean(selectedEnvironment) && canCreateTab,
  );

  const openMultiReviewDialog = useCallback(() => {
    if (
      !selectedEnvironment ||
      !canCreateTab ||
      !isRunning ||
      !workspaceReady ||
      setupRunning ||
      multiReviewLaunchInFlightRef.current
    )
      return;
    setMultiReviewDialogOpen(true);
  }, [canCreateTab, isRunning, selectedEnvironment, setupRunning, workspaceReady]);

  const multiReviewLongPress = useLongPressAction(
    openMultiReviewDialog,
    Boolean(selectedEnvironment) &&
      canCreateTab &&
      isRunning &&
      workspaceReady &&
      !setupRunning &&
      !multiReviewLaunchPending,
  );

  const handleConfiguredReview = useCallback(
    (selection: ReviewLaunchSelection) => {
      const agent = getReviewAgent(selection.tabType);
      void handleReview(agent, {
        agentLaunchMode: "native",
        initialAgentModel: selection.model,
        initialReasoningEffort: selection.reasoningEffort,
        initialFastMode: selection.fastMode,
      });
      setReviewDialogOpen(false);
    },
    [handleReview],
  );

  /**
   * Start Multi Review. With no `selection` (a plain click or ⌘M) the request
   * names only the environment and its node fills every row from its own saved
   * settings and model catalogue; the window never picks the models.
   */
  const handleMultiReview = useCallback(
    async (selection?: MultiReviewLaunchSelection) => {
      if (
        multiReviewLaunchInFlightRef.current ||
        !createTab ||
        !selectedEnvironmentId ||
        !selectedProjectId ||
        !selectedEnvironment ||
        !canCreateTab ||
        !isRunning ||
        !workspaceReady ||
        setupRunning
      )
        return;
      multiReviewLaunchInFlightRef.current = true;
      setMultiReviewLaunchPending(true);
      const requestId = createUuid();
      // Mirrors the backend's id for a new review's root tab; an active review
      // it reuses answers with its own.
      const launch = beginLaunchedTab(
        selectedEnvironmentId,
        `multi-review:${requestId}`,
        "Multi Review",
        "page",
      );
      setMultiReviewDialogOpen(false);
      const announceReused = () =>
        toast.info("Multi Review already running", {
          description:
            "Reopened the review already running in this environment." +
            " Cancel or abandon it there to start a new one.",
        });
      try {
        // One request: the backend reuses an active review, takes the target
        // branch and instruction from saved settings, starts the review and
        // writes its tab into the layout, so a crash here cannot orphan it.
        const launched = await nodeBackend.launchMultiReview({
          requestId,
          environmentId: selectedEnvironmentId,
          ...(selection
            ? {
                reviewers: selection.reviewers,
                reviewModel: selection.reviewModel,
                addressFindingsModel: selection.fixModel,
                autoAddressFindings: selection.autoFix,
                autoPr: selection.autoPr,
              }
            : {}),
        });
        actionBarScope.store(multiReviewStore).getState().replaceWorkflow(launched.workflow);
        if (launched.ui.status !== "opened" || !launched.ui.tabId) {
          throw new Error(launched.recovery ?? "The review's tab could not be opened.");
        }
        launch.settled(launched.ui.tabId);
        if (launched.reused) announceReused();
      } catch (error) {
        launch.failed();
        // Back to the dialog, so the launch can simply be retried.
        setMultiReviewDialogOpen(true);
        toast.error("Could not open Multi Review", {
          description: error instanceof Error ? error.message : String(error),
        });
      } finally {
        multiReviewLaunchInFlightRef.current = false;
        setMultiReviewLaunchPending(false);
      }
    },
    [
      actionBarScope,
      beginLaunchedTab,
      canCreateTab,
      createTab,
      isRunning,
      selectedEnvironment,
      selectedEnvironmentId,
      selectedProjectId,
      setupRunning,
      workspaceReady,
      nodeBackend,
    ],
  );

  // Load run commands from orkestrator-ai.json when workspace is ready
  useEffect(() => {
    // Extract values for type safety
    const worktreePath = selectedEnvironment?.worktreePath;
    const containerId = selectedEnvironment?.containerId;

    // For container environments, we need containerId
    // For local environments, we need worktreePath
    const hasContainer = !isLocalEnvironment && !!containerId;
    const hasWorktree = isLocalEnvironment && !!worktreePath;

    if ((!hasContainer && !hasWorktree) || !isRunning || !workspaceReady) {
      runCommandsSourceRef.current = null;
      setRunCommands(null);
      return;
    }

    let cancelled = false;
    // Re-reading the same source (after an agent finishes) keeps the current
    // commands usable instead of flashing the run button disabled.
    const source = hasContainer
      ? `${selectedEnvironmentId}:container:${containerId}`
      : `${selectedEnvironmentId}:local:${worktreePath}`;
    const isRescan = runCommandsSourceRef.current === source;
    runCommandsSourceRef.current = source;
    if (!isRescan) setIsLoadingRunCommands(true);

    const readConfigPromise =
      isLocalEnvironment && worktreePath
        ? backendForScope(actionBarScope).readLocalFile(worktreePath, "orkestrator-ai.json")
        : containerId
          ? backendForScope(actionBarScope).readContainerFile(containerId, "orkestrator-ai.json")
          : null;

    if (!readConfigPromise) {
      setIsLoadingRunCommands(false);
      return;
    }

    readConfigPromise
      .then((result) => {
        if (cancelled) return;
        try {
          const config = JSON.parse(result.content) as { run?: unknown };
          const commands = Array.isArray(config.run)
            ? config.run.filter(
                (command): command is string =>
                  typeof command === "string" && command.trim().length > 0,
              )
            : [];
          if (commands.length > 0) {
            setRunCommands(commands);
          } else {
            setRunCommands(null);
          }
        } catch {
          if (!isRescan) setRunCommands(null);
        }
      })
      .catch((error) => {
        log.error("run-commands.read-failed", { error: formatLogError(error) });
        if (!cancelled && !isRescan) {
          setRunCommands(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingRunCommands(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    actionBarScope,
    selectedEnvironmentId,
    selectedEnvironment?.containerId,
    selectedEnvironment?.worktreePath,
    isLocalEnvironment,
    isRunning,
    workspaceReady,
    runCommandsRescanToken,
  ]);

  // A native session can finish while another one keeps the aggregate working.
  // The backend's per-session completion token catches that case; the aggregate
  // edge still covers other agent sources.
  const selectedAgentActivityState = selectedEnvironment?.agentActivityState;
  const selectedAgentSessionCompletedAt = selectedEnvironment?.agentSessionCompletedAt;
  useEffect(() => {
    const previous = agentActivityObservationRef.current;
    agentActivityObservationRef.current = {
      environmentId: selectedEnvironmentId,
      state: selectedAgentActivityState,
      completedAt: selectedAgentSessionCompletedAt,
    };
    if (
      previous.environmentId === selectedEnvironmentId &&
      ((previous.state === "working" && selectedAgentActivityState !== "working") ||
        (selectedAgentSessionCompletedAt !== undefined &&
          previous.completedAt !== selectedAgentSessionCompletedAt))
    ) {
      setRunCommandsRescanToken((token) => token + 1);
    }
  }, [selectedAgentActivityState, selectedAgentSessionCompletedAt, selectedEnvironmentId]);

  // Handler for run commands
  const handleRun = useCallback(async () => {
    const environmentId = selectedEnvironmentId;
    if (!environmentId || tabCount >= MAX_TABS || !runCommands || runCommands.length === 0) return;
    const releaseLaunch = claimTabLaunch("run", environmentId, actionBarScope);
    if (!releaseLaunch) return;
    const tabId = `terminal-job-${createUuid()}`;
    const launch = beginLaunchedTab(environmentId, tabId, "Run commands", "terminal");
    try {
      const { submitTabLaunch } = await import("@/lib/tab-actions");
      const result = await submitTabLaunch(actionBarScope, {
        environmentId,
        tabId,
        tabType: "plain",
        command: runCommands.join(" && "),
        title: "Run commands",
      });
      launch.settled(result);
      releaseLaunch();
    } catch (error) {
      launch.failed();
      releaseLaunch({ retryable: true });
      toast.error("Could not run commands", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }, [actionBarScope, beginLaunchedTab, runCommands, selectedEnvironmentId, tabCount]);

  const handleCreateScript = useCallback(
    (
      agentOverride?: DefaultAgent,
      launchOptions?: {
        agentLaunchMode?: AgentLaunchModeOverride;
        initialAgentModel?: string;
        initialReasoningEffort?: string;
        initialFastMode?: boolean;
      },
    ): Promise<boolean> => {
      const environmentId = selectedEnvironmentId;
      if (!environmentId || tabCount >= MAX_TABS || !isRunning) return Promise.resolve(false);

      const actionDefault = actionDefaultFor("createScript");
      const agent = agentOverride || actionDefault.agent;
      const defaultForAgent = agent === actionDefault.agent ? actionDefault : undefined;
      const initialAgentModel = launchOptions?.initialAgentModel ?? defaultForAgent?.model;
      const initialReasoningEffort =
        launchOptions?.initialReasoningEffort ?? defaultForAgent?.reasoningEffort;
      const requestedModel = initialAgentModel ?? preferredModelsByPlatform[agent];
      const configuredFastMode =
        launchOptions?.initialFastMode ??
        defaultForAgent?.fastMode ??
        preferredFastModesByPlatform[agent];
      const initialFastMode =
        typeof configuredFastMode === "boolean" &&
        modelSupportsSpeed(agent, reviewModelCatalog, requestedModel)
          ? configuredFastMode
          : undefined;
      const initialPrompt = createOrkestratorScriptPrompt(isLocalEnvironment);
      const releaseLaunch = claimTabLaunch(
        `create-script:${agentOverride ?? "default"}`,
        environmentId,
        actionBarScope,
      );
      if (!releaseLaunch) return Promise.resolve(false);
      const tabId = `agent-job-${createUuid()}`;
      const launch = beginLaunchedTab(environmentId, tabId, "Run script");
      return nodeBackend
        .launchNativeAgentJob({
          requestId: `run-script-${createUuid()}`,
          environmentId,
          tabId,
          agent,
          prompt: initialPrompt,
          title: "Run script",
          conversationMode: "build",
          ...(initialAgentModel ? { modelId: initialAgentModel } : {}),
          ...(initialReasoningEffort ? { reasoningId: initialReasoningEffort } : {}),
          ...(typeof initialFastMode === "boolean" ? { fastMode: initialFastMode } : {}),
        })
        .then((result) => {
          launch.settled(result.tabId);
          releaseLaunch({ retryable: result.status === "rejected" });
          if (result.status !== "rejected") return true;
          toast.error("Could not start script creation", {
            description: result.error || "The agent rejected the request.",
          });
          return false;
        })
        .catch((error) => {
          launch.failed();
          releaseLaunch({ retryable: true });
          toast.error("Could not start script creation", {
            description: error instanceof Error ? error.message : String(error),
          });
          return false;
        });
    },
    [
      actionBarScope,
      beginLaunchedTab,
      actionDefaultFor,
      isRunning,
      isLocalEnvironment,
      preferredFastModesByPlatform,
      preferredModelsByPlatform,
      reviewModelCatalog,
      selectedEnvironmentId,
      tabCount,
      nodeBackend,
    ],
  );

  const openScriptDialog = useCallback(() => {
    if (!selectedEnvironmentId) return;
    setScriptLaunchError(null);
    setScriptDialogEnvironmentId(selectedEnvironmentId);
  }, [selectedEnvironmentId]);

  const scriptLongPress = useLongPressAction(openScriptDialog, Boolean(selectedEnvironmentId));

  const scriptEligibilityError = !scriptDialogEnvironmentId
    ? null
    : selectedEnvironmentId !== scriptDialogEnvironmentId
      ? "The selected environment changed. Close this dialog and reopen it from the intended environment."
      : !isRunning
        ? "The environment is no longer running."
        : tabCount >= MAX_TABS
          ? "The maximum number of tabs has been reached."
          : null;

  const handleConfiguredCreateScript = useCallback(
    async (selection: AgentLaunchSelection) => {
      if (!scriptDialogEnvironmentId || scriptEligibilityError || scriptSubmitRef.current) return;
      scriptSubmitRef.current = true;
      setScriptSubmitting(true);
      try {
        const created = await handleCreateScript(selection.agent, {
          agentLaunchMode: "native",
          initialAgentModel: selection.model,
          initialReasoningEffort: selection.reasoningEffort,
          initialFastMode: selection.fastMode,
        });
        if (!created) {
          setScriptLaunchError(
            "The run-script agent tab could not be created. Check the environment and tab limit, then try again.",
          );
          return;
        }
        setScriptLaunchError(null);
        setScriptDialogEnvironmentId(null);
      } finally {
        scriptSubmitRef.current = false;
        setScriptSubmitting(false);
      }
    },
    [handleCreateScript, scriptDialogEnvironmentId, scriptEligibilityError],
  );

  const handleCreateAgentTab = useCallback(
    (agent: DefaultAgent, agentLaunchMode?: AgentLaunchModeOverride) => {
      if (!createTab || !canCreateTab) return;

      createTab(agent, agentLaunchMode ? { agentLaunchMode } : undefined);
    },
    [createTab, canCreateTab],
  );

  const handleCreateNativeTab = useCallback(() => {
    if (!createTab || !canCreateTab) return;
    createTab("agent-native");
  }, [canCreateTab, createTab]);

  const handleCreateBrowserTab = useCallback(() => {
    if (!createTab || !canCreateTab) return;
    if (!selectedEnvironment) {
      createTab("browser", { initialUrl: environmentBrowserUrl ?? undefined });
      return;
    }
    const environmentId = selectedEnvironment.id;
    const tabId = `tab-${createUuid()}`;
    if (!createTab("browser", { tabId })) return;
    const launch = beginLaunchedTab(environmentId, tabId, "Browser", "page");
    // Prefer the registered entry service: the tab then follows the service
    // across container recreation instead of pinning today's host port.
    void environmentBrowserTarget(selectedEnvironment, environmentBrowserUrl, actionBarScope)
      .catch(() => environmentEntryIntent(selectedEnvironment, environmentBrowserUrl))
      .then((initialUrl) => {
        if (initialUrl) {
          paneLayouts.getState().updateTabBrowserUrl(tabId, initialUrl, environmentId);
        }
        launch.settled();
      });
  }, [
    paneLayouts,
    actionBarScope,
    beginLaunchedTab,
    canCreateTab,
    createTab,
    environmentBrowserUrl,
    selectedEnvironment,
  ]);

  const hasRunCommands = runCommands && runCommands.length > 0;
  const canRunCommands =
    !!selectedEnvironmentId &&
    tabCount < MAX_TABS &&
    isRunning &&
    !isLoadingRunCommands &&
    !!hasRunCommands &&
    !setupRunning;

  const handleRunButtonClick = useCallback(() => {
    if (!canRunCommands) {
      return;
    }
    void handleRun();
  }, [canRunCommands, handleRun]);

  // Drag-to-scroll handlers for toolbar
  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    const container = scrollContainerRef.current;
    if (!container) return;

    setIsDragging(true);
    setStartX(e.pageX - container.offsetLeft);
    setScrollLeft(container.scrollLeft);
  }, []);

  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (!isDragging) return;
      const container = scrollContainerRef.current;
      if (!container) return;

      e.preventDefault();
      const x = e.pageX - container.offsetLeft;
      const walk = (x - startX) * 1.5; // Multiplier for scroll speed
      container.scrollLeft = scrollLeft - walk;
    },
    [isDragging, startX, scrollLeft],
  );

  const handleMouseUp = useCallback(() => {
    setIsDragging(false);
  }, []);

  const handleMouseLeave = useCallback(() => {
    setIsDragging(false);
  }, []);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }

    const suppressNativeContextMenu = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) {
        return;
      }

      // Keep custom Radix menus enabled for explicitly marked triggers.
      if (target.closest("[data-toolbar-custom-context-menu='true']")) {
        return;
      }

      event.preventDefault();
    };

    container.addEventListener("contextmenu", suppressNativeContextMenu, true);

    return () => {
      container.removeEventListener("contextmenu", suppressNativeContextMenu, true);
    };
  }, []);

  // An app shortcut, so it opens a tab wherever focus is. Setup owns the first
  // tab while it runs, so the key waits for it. Only the workspace on show
  // takes it: a hidden one (this window's own while another node is shown in
  // its tree, plan item 5003) stays as it is.
  useEffect(
    () =>
      onAppShortcut(
        "new-agent-tab",
        () => {
          if (setupRunning) return;
          if (tabCount >= MAX_TABS && createTab && selectedEnvironment) {
            showTabLimitReachedToast(MAX_TABS);
            return;
          }
          if (canCreateTab) createTab?.("agent-native");
        },
        { workspace: actionBarScope },
      ),
    [actionBarScope, canCreateTab, createTab, selectedEnvironment, setupRunning, tabCount],
  );

  // Keyboard shortcuts for terminal tabs
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;

      // Ctrl+number selects a tab of the active pane on every platform (Ctrl,
      // not ⌘, to stay clear of macOS's ⌘+number). selectTab bounds-checks.
      const tabTarget = tabShortcutTarget(e, detectShortcutPlatform());
      if (tabTarget !== null && selectTab) {
        e.preventDefault();
        selectTab(tabTarget);
        return;
      }

      if (e.ctrlKey && e.shiftKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "c") {
        if (canCopyEnvironmentUrl) {
          if (isEditableShortcutTarget(e.target)) {
            return;
          }
          e.preventDefault();
          handleCopyEnvironmentUrl();
        }
        return;
      }

      // ⌘ shortcuts on Mac only to avoid conflicts
      // (Ctrl+T/N/O are commonly used by browsers and other apps on Windows/Linux)
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (isEditableShortcutTarget(e.target)) return;

      const reportTabLimit = () => {
        if (tabCount < MAX_TABS || !createTab || !selectedEnvironment) return false;
        e.preventDefault();
        showTabLimitReachedToast(MAX_TABS);
        return true;
      };

      // Command+N is deliberately absent: the desktop File menu owns it as the
      // "New Window" accelerator, and a browser-served client hands it to the
      // browser. The renderer acting on it too would open two windows for one
      // keypress on the platforms where both the menu and the DOM see it.
      switch (e.key.toLowerCase()) {
        case "r":
          if (reportTabLimit()) break;
          if (canCreateTab) {
            e.preventDefault();
            createTab?.("plain");
          }
          break;
        case "g":
          if (hasRunCommands && reportTabLimit()) break;
          if (canRunCommands) {
            e.preventDefault();
            void handleRun();
          }
          break;
        case "o":
          if (canOpenEditor) {
            e.preventDefault();
            void handleOpenInEditor();
          }
          break;
        case "e":
          // Toggle files panel
          if (canToggleFilesPanel) {
            e.preventDefault();
            toggleFilesPanel();
          }
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    createTab,
    selectTab,
    tabCount,
    canCreateTab,
    canLaunchBackendJob,
    canLaunchResolve,
    editorOnAnotherDevice,
    canOpenEditor,
    handleOpenInEditor,
    canCopyEnvironmentUrl,
    handleCopyEnvironmentUrl,
    selectedEnvironment,
    hasRunCommands,
    canRunCommands,
    handleRun,
    toggleFilesPanel,
    canToggleFilesPanel,
    enabledAgents,
  ]);

  // Handler for PR creation - launches agent tab with PR workflow prompt
  const handleCreatePR = useCallback(
    async (
      agentOverride?: AgentPlatform,
      launchOptions?: {
        agentLaunchMode?: AgentLaunchModeOverride;
        initialAgentModel?: string;
        initialReasoningEffort?: string;
        initialFastMode?: boolean;
      },
      targetBranchOverride?: string,
    ): Promise<boolean> => {
      const operationEnvironmentId = selectedEnvironmentId;
      if (
        !operationEnvironmentId ||
        !selectedProjectId ||
        tabCount >= MAX_TABS ||
        !isRunning ||
        hasPR ||
        createPrLaunchPending
      )
        return false;
      try {
        return !!(await launchGitWorkflow(
          "pr.create",
          "PR",
          agentOverride,
          launchOptions,
          targetBranchOverride,
        ));
      } catch (error) {
        toast.error("Could not start pull request creation", {
          description: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    [
      selectedEnvironmentId,
      selectedProjectId,
      tabCount,
      isRunning,
      hasPR,
      createPrLaunchPending,
      launchGitWorkflow,
    ],
  );

  useEffect(() => {
    const handleCreatePRShortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        isEditableShortcutTarget(event.target) ||
        event.key.toLowerCase() !== "p" ||
        !event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        !selectedEnvironmentId ||
        !selectedProjectId ||
        !isRunning ||
        hasPR
      ) {
        return;
      }

      event.preventDefault();
      if (event.repeat || createPrLaunchPending) return;
      if (tabCount >= MAX_TABS) {
        showTabLimitReachedToast(MAX_TABS);
        return;
      }
      void handleCreatePR();
    };

    window.addEventListener("keydown", handleCreatePRShortcut);
    return () => window.removeEventListener("keydown", handleCreatePRShortcut);
  }, [
    createPrLaunchPending,
    handleCreatePR,
    hasPR,
    isRunning,
    selectedEnvironmentId,
    selectedProjectId,
    tabCount,
  ]);

  const canConfigurePR = Boolean(
    tabCount < MAX_TABS &&
    isRunning &&
    !hasPR &&
    !createPrLaunchPending &&
    selectedEnvironmentId &&
    selectedProjectId,
  );

  // The dialog opens at once (ui-performance 2006, FB-10e). On a settings
  // cache miss only its target branch and confirm button wait for the read.
  const openPrDialog = useCallback(() => {
    if (!canConfigurePR || !selectedEnvironmentId || !selectedProjectId) return;
    const projectId = selectedProjectId;
    const environmentId = selectedEnvironmentId;
    const request = ++prBranchRequestRef.current;
    const showBranch = (repository: PrTargetRepositorySettings | undefined, opening: boolean) => {
      const targetBranch = defaultPrTargetBranch(repository);
      // A read that lands after the dialog closed, or moved to another
      // environment, leaves it as it is.
      setPrDialogTarget((current) =>
        opening || (current?.environmentId === environmentId && current.projectId === projectId)
          ? { environmentId, projectId, targetBranch }
          : current,
      );
      // Suggestions are a convenience: the field still accepts any branch name,
      // so a project without a readable local checkout simply offers only the default.
      setPrBranchSuggestions([targetBranch]);
      void Promise.resolve()
        .then(() => backendForScope(actionBarScope).getProjectGitStatus(projectId))
        .then((status) => {
          if (prBranchRequestRef.current !== request) return;
          setPrBranchSuggestions(prTargetBranchSuggestions(status.branches, targetBranch));
        })
        .catch(() => undefined);
    };
    const known = config.repositories[projectId];
    setPrLaunchError(null);
    if (known) {
      showBranch(known, true);
      return;
    }
    setPrDialogTarget({
      environmentId,
      projectId,
      targetBranch: defaultPrTargetBranch(undefined),
      targetBranchPending: true,
    });
    setPrBranchSuggestions([]);
    void readPrTargetRepositorySettings(projectId).then((repository) => {
      if (prBranchRequestRef.current === request) showBranch(repository, false);
    });
  }, [
    actionBarScope,
    canConfigurePR,
    config.repositories,
    readPrTargetRepositorySettings,
    selectedEnvironmentId,
    selectedProjectId,
  ]);

  const prLongPress = useLongPressAction(openPrDialog, canConfigurePR);

  const prEligibilityError = !prDialogTarget
    ? null
    : selectedEnvironmentId !== prDialogTarget.environmentId ||
        selectedProjectId !== prDialogTarget.projectId
      ? "The selected environment changed. Close this dialog and reopen it from the intended environment."
      : hasPR
        ? "A pull request now exists for this environment."
        : createPrLaunchPending
          ? "Pull request creation is already underway for this environment."
          : !isRunning
            ? "The environment is no longer running."
            : // `canCreateTab` folds two distinct causes together, so report them
              // separately: an unregistered `createTab` means the environment's
              // terminal is not ready, which the tab limit wording would misdescribe.
              tabCount >= MAX_TABS
              ? "The maximum number of tabs has been reached."
              : null;

  const handleConfiguredCreatePR = useCallback(
    async (selection: AgentLaunchSelection) => {
      if (!prDialogTarget || prEligibilityError) return;
      const created = await handleCreatePR(
        selection.agent,
        {
          agentLaunchMode: "native",
          initialAgentModel: selection.model,
          initialReasoningEffort: selection.reasoningEffort,
          initialFastMode: selection.fastMode,
        },
        selection.targetBranch || prDialogTarget.targetBranch,
      );
      if (!created) {
        setPrLaunchError(
          "The pull request agent tab could not be created. Check the environment and tab limit, then try again.",
        );
        return;
      }
      setPrLaunchError(null);
      setPrDialogTarget(null);
    },
    [handleCreatePR, prDialogTarget, prEligibilityError],
  );

  // Handler for pushing changes to an existing PR - launches agent tab with commit/push prompt
  const handlePushChanges = useCallback(
    async (agentOverride?: AgentPlatform) => {
      const environmentId = selectedEnvironmentId;
      if (!environmentId || tabCount >= MAX_TABS || !isRunning) return;
      try {
        await launchGitWorkflow("pr.push", PUSH_CHANGES_TAB_TITLE, agentOverride);
      } catch (error) {
        toast.error("Could not push changes", {
          description: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [launchGitWorkflow, isRunning, selectedEnvironmentId, tabCount],
  );

  // Launch conflict resolution as a backend-owned job. The resulting tab is a
  // projection of the already-running session, never the trigger that starts it.
  const handleResolveConflicts = useCallback(
    async (options?: {
      agent?: AgentPlatform;
      launch?: {
        agentLaunchMode?: AgentLaunchModeOverride;
        initialAgentModel?: string;
        initialReasoningEffort?: string;
        initialFastMode?: boolean;
      };
      targetBranch?: string;
      /**
       * Where a failure is reported. The configured launch renders the message
       * inside its own dialog, so a toast there would report the same failure
       * twice, in two different wordings.
       */
      reportFailure?: "toast" | "return";
    }): Promise<ResolveLaunchResult> => {
      const {
        agent: agentOverride,
        launch: launchOptions,
        targetBranch: targetBranchOverride,
        reportFailure = "toast",
      } = options ?? {};
      const operationEnvironmentId = selectedEnvironmentId;
      if (
        !operationEnvironmentId ||
        !selectedProjectId ||
        !canLaunchResolve ||
        resolveLaunchEnvironmentIdRef.current !== null
      )
        return { ok: false, message: null };

      resolveLaunchEnvironmentIdRef.current = operationEnvironmentId;
      setResolveLaunchEnvironmentId(operationEnvironmentId);

      const fail = (message: string): ResolveLaunchResult => {
        if (reportFailure === "toast") {
          toast.error("Could not open conflict resolution", { description: message });
        }
        return { ok: false, message };
      };

      try {
        const result = await launchGitWorkflow(
          "pr.resolve",
          "Resolve",
          agentOverride,
          launchOptions,
          targetBranchOverride,
        );
        if (!result) return { ok: false, message: null };
        if (result.dispatch === "unknown") {
          toast.info("Conflict resolution is reconciling", {
            description:
              "The backend owns the launch and will recover its status without keeping this environment open.",
          });
        }
        if (result.queued) {
          toast.info("Conflict resolution is queued", {
            description: "The Resolve tab runs it when its current work ends.",
          });
        }
        if (result.completionActionArmed === false) {
          toast.warning("Automatic PR refresh was not scheduled", {
            description:
              "Conflict resolution is running, but PR status may need a manual refresh when it finishes.",
          });
        }
        return { ok: true };
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      } finally {
        if (resolveLaunchEnvironmentIdRef.current === operationEnvironmentId) {
          resolveLaunchEnvironmentIdRef.current = null;
          setResolveLaunchEnvironmentId(null);
        }
      }
    },
    [canLaunchResolve, launchGitWorkflow, selectedEnvironmentId, selectedProjectId],
  );

  const resolveLaunchInFlight = resolveLaunchEnvironmentId !== null;

  // An unknown mergeability (null) still allows configuring a resolve: GitHub
  // can take a while to compute it, and the user may already know it conflicts.
  const canConfigureResolve = Boolean(
    canLaunchResolve &&
    isRunning &&
    hasPR &&
    !isPRFinished &&
    hasMergeConflicts !== false &&
    selectedEnvironmentId &&
    selectedProjectId &&
    !resolveLaunchInFlight,
  );

  const openResolveDialog = useCallback(() => {
    if (!canConfigureResolve || !selectedEnvironmentId || !selectedProjectId) return;
    const request = ++resolveBranchRequestRef.current;
    const environmentId = selectedEnvironmentId;
    const projectId = selectedProjectId;
    const environmentBase = selectedEnvironment?.prBaseBranch;
    const known = environmentBase?.trim() ? undefined : config.repositories[projectId];
    const pending = !environmentBase?.trim() && !known;
    setResolveLaunchError(null);
    setResolveDialogTarget({
      environmentId,
      projectId,
      targetBranch: resolvePrTargetBranch({ environmentBase, repository: known }),
      ...(pending ? { targetBranchPending: true } : {}),
    });
    if (!pending) return;
    // As for a pull request (FB-10e): open at once, fill the branch in after.
    void readPrTargetRepositorySettings(projectId).then((repository) => {
      if (resolveBranchRequestRef.current !== request) return;
      setResolveDialogTarget((current) =>
        current?.environmentId === environmentId && current.projectId === projectId
          ? {
              environmentId,
              projectId,
              targetBranch: resolvePrTargetBranch({ environmentBase, repository }),
            }
          : current,
      );
    });
  }, [
    canConfigureResolve,
    config.repositories,
    readPrTargetRepositorySettings,
    selectedEnvironment?.prBaseBranch,
    selectedEnvironmentId,
    selectedProjectId,
  ]);

  useEffect(() => {
    const handleConfigureShortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        isEditableShortcutTarget(event.target) ||
        !event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        !event.shiftKey
      ) {
        return;
      }

      let openDialog: (() => void) | undefined;
      switch (event.key.toLowerCase()) {
        case "r":
          if (selectedEnvironment && canCreateTab) openDialog = openReviewDialog;
          break;
        case "m":
          if (
            selectedEnvironment &&
            canCreateTab &&
            isRunning &&
            workspaceReady &&
            !setupRunning &&
            !multiReviewLaunchPending
          ) {
            openDialog = openMultiReviewDialog;
          }
          break;
        case "g":
          if (selectedEnvironmentId) openDialog = openScriptDialog;
          break;
        case "u":
          if (canConfigureResolve) {
            openDialog = openResolveDialog;
          } else if (canConfigurePR) {
            openDialog = openPrDialog;
          }
          break;
      }

      if (!openDialog) return;
      event.preventDefault();
      if (!isModalDialogOpen()) openDialog();
    };

    window.addEventListener("keydown", handleConfigureShortcut);
    return () => window.removeEventListener("keydown", handleConfigureShortcut);
  }, [
    canConfigurePR,
    canConfigureResolve,
    canCreateTab,
    isRunning,
    multiReviewLaunchPending,
    openMultiReviewDialog,
    openPrDialog,
    openResolveDialog,
    openReviewDialog,
    openScriptDialog,
    selectedEnvironment,
    selectedEnvironmentId,
    setupRunning,
    workspaceReady,
  ]);

  const resolveLongPress = useLongPressAction(openResolveDialog, canConfigureResolve);

  // A launch already in flight is deliberately absent: it is progress, not an
  // eligibility fault, and is reported through the dialog's busy state instead.
  const resolveEligibilityError = !resolveDialogTarget
    ? null
    : selectedEnvironmentId !== resolveDialogTarget.environmentId ||
        selectedProjectId !== resolveDialogTarget.projectId
      ? "The selected environment changed. Close this dialog and reopen it from the intended environment."
      : !hasPR || isPRFinished || hasMergeConflicts === false
        ? "This pull request no longer has merge conflicts to resolve."
        : !isRunning
          ? "The environment is no longer running."
          : !canLaunchResolve
            ? "The maximum number of tabs has been reached."
            : null;

  const handleConfiguredResolve = useCallback(
    async (selection: AgentLaunchSelection) => {
      if (!resolveDialogTarget || resolveEligibilityError || resolveLaunchInFlight) return;
      setResolveLaunchError(null);
      const result = await handleResolveConflicts({
        agent: selection.agent,
        launch: {
          agentLaunchMode: "native",
          initialAgentModel: selection.model,
          initialReasoningEffort: selection.reasoningEffort,
          initialFastMode: selection.fastMode,
        },
        targetBranch: resolveDialogTarget.targetBranch,
        // The dialog stays open on failure and owns the message, so the toast
        // would be a second, less specific copy of the same report.
        reportFailure: "return",
      });
      if (result.ok) {
        setResolveDialogTarget(null);
        return;
      }
      if (result.message) setResolveLaunchError(result.message);
    },
    [handleResolveConflicts, resolveDialogTarget, resolveEligibilityError, resolveLaunchInFlight],
  );

  const activateProjectForCleanup = useCallback(
    (environmentId: string) => {
      if (selectedEnvironmentIdRef.current !== environmentId) return;
      const projectId = selectedEnvironment?.projectId ?? selectedProjectId;
      if (!projectId) return;
      const leaveForProject = () => {
        setProjectCollapsed(projectId, false);
        selectProject(projectId);
      };
      if (
        !handOffEnvironmentCleanup(
          actionBarScope,
          environmentId,
          projectId,
          selectedEnvironment?.projectHome,
          leaveForProject,
        ) &&
        !selectedEnvironment?.projectHome
      ) {
        leaveForProject();
      }
    },
    [
      actionBarScope,
      selectProject,
      selectedEnvironment?.projectId,
      selectedEnvironment?.projectHome,
      selectedProjectId,
      setProjectCollapsed,
    ],
  );

  // Handler for cleaning up (deleting) an environment after PR is merged/closed.
  // The dialog closes as soon as the deletion starts so it never blocks the
  // rest of the app while a container or worktree is torn down; the project
  // takes focus and deleteEnvironment reports a failure as a toast.
  const handleCleanup = useCallback(async () => {
    const operationEnvironmentId = cleanupTarget?.environmentId ?? selectedEnvironmentId;
    if (!operationEnvironmentId || deletingEnvironmentId === operationEnvironmentId) return;

    activateProjectForCleanup(operationEnvironmentId);
    setDeletingEnvironmentId(operationEnvironmentId);
    setCleanupError(null);
    setCleanupDialogOpen(false);
    setCleanupTarget(null);
    try {
      await deleteEnvironment(operationEnvironmentId);
      // The user may have reopened cleanup while teardown was running. Close
      // that obsolete dialog, but preserve one opened for another environment.
      if (cleanupTargetRef.current?.environmentId === operationEnvironmentId) {
        setCleanupDialogOpen(false);
        setCleanupTarget(null);
        setCleanupError(null);
      }
    } catch (err) {
      log.error("environment.delete-failed", { error: formatLogError(err) });
    } finally {
      setDeletingEnvironmentId((current) => (current === operationEnvironmentId ? null : current));
    }
  }, [
    activateProjectForCleanup,
    cleanupTarget?.environmentId,
    deletingEnvironmentId,
    selectedEnvironmentId,
    deleteEnvironment,
  ]);

  // The trash button: the same deletion a row's Delete runs, which leaves the
  // environment's workspace itself and reports a failure as a toast.
  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTargetId) return;
    setDeleteTargetId(null);
    try {
      await deleteEnvironment(deleteTargetId);
    } catch (err) {
      log.error("environment.delete-failed", { error: formatLogError(err) });
    }
  }, [deleteEnvironment, deleteTargetId]);

  const configuredMergeTarget = configuredPrTargetBranch(
    selectedEnvironment && config.repositories[selectedEnvironment.projectId],
  );
  const mergeDestination = environmentPrDestination(
    prUrl,
    selectedEnvironment?.prBaseBranch,
    configuredMergeTarget,
  );
  const mergeBase = mergeDestination?.expectedBaseRef;
  const mergePrUrl = mergeDestination?.expectedPrUrl;
  const mergeConfiguredTarget = mergeDestination?.expectedTargetBranch;

  // Handler for merging a PR, optionally deleting its environment after GitHub
  // confirms that the merge completed.
  const handleMergePR = useCallback(
    async (cleanupAfterMerge: boolean) => {
      if (!selectedEnvironmentId || !mergePrUrl || !mergeBase) return;

      // Close dialog immediately and show spinner on main button
      setMergeDialogOpen(false);
      const operationEnvironmentId = selectedEnvironmentId;
      const selection = windowScopeOf(actionBarScope)?.selection;
      const selectionAtMerge = selection?.get();
      const operationEnvironmentName = selectedEnvironment?.name ?? selectedEnvironmentId;
      const operationBranch = selectedEnvironment?.branch ?? "current branch";
      setMergingEnvironmentId(operationEnvironmentId);
      setMergeError(null);

      try {
        log.info("merge.started", { environmentId: operationEnvironmentId });
        const mergeResult = await backendForScope(actionBarScope).mergeEnvironmentPr(
          operationEnvironmentId,
          "squash",
          !selectedEnvironment?.projectHome,
          cleanupAfterMerge,
          {
            expectedPrUrl: mergePrUrl,
            expectedBaseRef: mergeBase,
            ...(mergeConfiguredTarget ? { expectedTargetBranch: mergeConfiguredTarget } : {}),
          },
        );
        log.info("merge.completed", { outcome: mergeResult.outcome });

        if (mergeResult.outcome !== "merged") {
          toast.success(mergeResult.outcome === "pending" ? "Merge pending" : "Merge submitted", {
            description: operationBranch,
            id: `branch-merge-submitted-${operationEnvironmentId}`,
          });
          return;
        }

        toast.success("Branch merged", {
          description: operationBranch,
          id: `branch-merged-${operationEnvironmentId}`,
        });

        if (
          cleanupAfterMerge &&
          mergeResult.cleanupOutcome !== "failed" &&
          !actionBarScope.disposed &&
          selection?.get() === selectionAtMerge
        ) {
          activateProjectForCleanup(operationEnvironmentId);
        }

        if (mergeResult.cleanupOutcome === "failed") {
          setCleanupError(mergeResult.cleanupError ?? "An unexpected error occurred");
          setCleanupTarget({
            environmentId: operationEnvironmentId,
            environmentName: operationEnvironmentName,
            isMerged: true,
          });
          setCleanupDialogOpen(true);
        }
      } catch (err) {
        log.error("merge.failed", { error: formatLogError(err) });
        // backend invoke errors come as strings, not Error objects
        const message =
          err instanceof Error
            ? err.message
            : typeof err === "string"
              ? err
              : "An unexpected error occurred";
        setMergeError(message);
        setMergeDialogOpen(true); // Re-open dialog to show error
      } finally {
        setMergingEnvironmentId((current) => (current === operationEnvironmentId ? null : current));
      }
    },
    [
      actionBarScope,
      activateProjectForCleanup,
      selectedEnvironment?.branch,
      selectedEnvironment?.name,
      selectedEnvironment?.projectHome,
      selectedEnvironmentId,
      mergeBase,
      mergePrUrl,
      mergeConfiguredTarget,
      setMergeDialogOpen,
    ],
  );

  // Get target branch for PR dialog
  const targetBranch = selectedProjectId
    ? defaultPrTargetBranch(config.repositories[selectedProjectId])
    : "main";
  const sourceBranch = selectedEnvironment?.branch || "current branch";
  // The branch the open PR really merges into, as the PR monitor last read it,
  // and whether that is not the target set in the project's settings.
  const mergeTargetMismatch = prTargetMismatch({
    actualBase: selectedEnvironment?.prBaseBranch,
    configuredBase: configuredMergeTarget,
  });
  const mergeTargetBranch = mergeBase ?? null;

  return {
    isGrid,
    selectedEnvironmentId,
    selectedProjectId,
    projectBoardTab,
    openProjectBoardTab,
    selectedEnvironment,
    workspaceReady,
    setupRunning,
    getProjectById,
    config,
    createTab,
    selectTab,
    tabCount,
    filesPanelOpen,
    toggleFilesPanel,
    canToggleFilesPanel,
    changes,
    hasChanges,
    sidebarOpen,
    toggleSidebar,
    isOpeningEditor,
    setIsOpeningEditor,
    editorError,
    setEditorError,
    runCommands,
    setRunCommands,
    isLoadingRunCommands,
    setIsLoadingRunCommands,
    cleanupDialogOpen,
    setCleanupDialogOpen,
    cleanupTarget,
    setCleanupTarget,
    deletingEnvironmentId,
    setDeletingEnvironmentId,
    cleanupError,
    setCleanupError,
    mergeDialogOpen,
    setMergeDialogOpen,
    mergingEnvironmentId,
    setMergingEnvironmentId,
    mergeError,
    setMergeError,
    resolveLaunchEnvironmentId,
    setResolveLaunchEnvironmentId,
    resolveLaunchEnvironmentIdRef,
    selectedEnvironmentIdRef,
    reviewDialogOpen,
    setReviewDialogOpen,
    scriptDialogEnvironmentId,
    setScriptDialogEnvironmentId,
    scriptLaunchError,
    scriptSubmitting,
    setScriptLaunchError,
    scriptDialogOpen,
    createScriptButtonRef,
    multiReviewDialogOpen,
    setMultiReviewDialogOpen,
    multiReviewLaunchPending,
    setMultiReviewLaunchPending,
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
    anyLaunchDialogOpen,
    reviewModelCatalog,
    scrollContainerRef,
    isDragging,
    setIsDragging,
    startX,
    setStartX,
    scrollLeft,
    setScrollLeft,
    selectedProject,
    isProjectView,
    hasProjectCheckout,
    isCleanupTargetDeleting,
    isMerging,
    isLocalEnvironment,
    isLocalReady,
    isRunning,
    prUrl,
    prState,
    hasMergeConflicts,
    checkSummary,
    prTitle,
    monitorSyncStatus,
    lastSuccessfulCheckAt,
    viewPR,
    deleteEnvironment,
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
    configuredDefaultAgent,
    defaultAgent,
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
    canConfigurePR,
    openPrDialog,
    prLongPress,
    prEligibilityError,
    handleConfiguredCreatePR,
    handlePushChanges,
    handleResolveConflicts,
    resolveLaunchInFlight,
    canConfigureResolve,
    openResolveDialog,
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
  };
}
