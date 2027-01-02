import { useManualOrderAvailability } from "@/lib/portal/portal-layout";
import { MOBILE_SHELL_MEDIA_QUERY, noteDrawerNavigation } from "@/lib/mobile-shell";
import { useSidebarHydration } from "./useSidebarHydration";
import { useSelectedEnvironmentActions } from "./useSelectedEnvironmentActions";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import { startsOnSelection } from "@/lib/environment-auto-start";
import {
  useId,
  useState,
  useEffect,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { projectTreeSortingStrategy } from "@/lib/sidebar-sorting";
import { Button } from "@/components/ui/button";
import { ArrowUpDown, Plus, Square, Trash2, RotateCw, RefreshCw } from "lucide-react";
import { ProjectHomeActivity } from "./ProjectHomeActivity";
import { CompactRepositoryList } from "./CompactRepositoryList";
import { ActivityEnvironmentList } from "./ActivityEnvironmentList";
import { ReorderAnimatedItem } from "./ReorderAnimatedItem";
import { SortableProjectGroup } from "./SortableProjectGroup";
import { SidebarDragOverlay } from "./SidebarDragOverlay";
import { OrkestratorButton } from "@/components/layout/OrkestratorButton";
import { SidebarEmptyState, SidebarReadError } from "./SidebarEmptyState";
import { SortableProjectFolder } from "./SortableProjectFolder";
import { SidebarRootDropZone } from "./SidebarRootDropZone";
import { LazyAddProjectDialog } from "@/components/projects/LazyAddProjectDialog";
import { suggestedCloneDirectory } from "@/lib/github-clone";
import { LazyCreateEnvironmentFlowDialog } from "@/components/environments/LazyCreateEnvironmentFlowDialog";
import { toast } from "sonner";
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
import { useProjects } from "@/hooks/useProjects";
import { useEnvironments } from "@/hooks/useEnvironments";
import { useEnvironmentListSync } from "@/hooks/useEnvironmentListSync";
import { useAgentActivityStore } from "@/stores/agentActivityStore";
import {
  displayedActivityResolver,
  sortEnvironmentsByActivity,
} from "@/lib/environment-activity-sort";
import { environmentStore, useEnvironmentStore } from "@/stores/environmentStore";
import { useProjectStore } from "@/stores/projectStore";
import { useUIStore, type SelectProjectOptions } from "@/stores/uiStore";
import { isProjectSortOrder, useUIChromeStore } from "@/stores/uiChromeStore";
import { useCoordinatorActivityStore } from "@/stores/coordinatorActivityStore";
import { localProjectRecency, sortProjectTreeByRecency } from "@/lib/project-recency";
import { useNodeScope } from "@/lib/node-scope/providers";
import { useEnvironmentDiffStats } from "@/hooks/useEnvironmentDiffStats";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useEnvironmentWorking, useWorkingEnvironmentIds } from "@/hooks/useWorkingEnvironments";
import type { Environment, EnvironmentType, Project } from "@/types";
import { LazyProjectSearchBar } from "./LazyProjectSearchBar";
import type { CommandPaletteHandlers } from "@/components/command-palette/useCommandPalette";
import { SidebarBottomBar } from "./SidebarBottomBar";
import {
  expandMachineProject,
  revealMachineProject,
} from "@/components/federation/useRevealMachineProject";
import {
  useFederationScope,
  usePortalSelfId,
  usePortalState,
} from "@/components/federation/FederationProvider";
import { useProjectCopyStore } from "@/stores/projectCopyStore";
import { MachineDot, MachineHomeIcon, ProjectIconImage } from "@/components/federation/MachineDot";
import { FederatedActivityList } from "@/components/federation/FederatedSidebarSections";
import {
  RepositoryEnvironmentList,
  type BoundEnvironmentRendering,
} from "@/components/federation/RepositoryEnvironmentList";
import { LazyMachineTiles } from "@/components/federation/LazyMachineTiles";
import type { PortalState } from "@/lib/portal/portal-store";
import { useBoundCollapseSync } from "@/components/federation/useBoundCollapseSync";
import { useMachineViews } from "@/components/federation/useMachineViews";
import { filterMachines, orkestratorSubtitle, type MachineView } from "@/lib/federation/aggregate";
import { isMachineShown } from "@/lib/federation/sidebar-layout";
import {
  isSelectedEnvironmentReachable,
  type SelectedEnvironment,
} from "@/lib/federation/selected-environments";
import { applySidebarModifierSelection } from "@/lib/sidebar-selection";
import { useMachineViewStore } from "@/stores/machineViewStore";
import {
  ENVIRONMENT_ORDERING_OPTIONS,
  isEnvironmentOrdering,
  nextSidebarView,
  sidebarGroupingOptions,
  sidebarViewForChoice,
  type SidebarViewRequest,
} from "@/lib/federation/sidebar-grouping";
import { shownSidebarView, useShownSidebarView } from "@/lib/federation/shown-sidebar-view";
import { onAppShortcut } from "@/lib/app-shortcuts";
import { COMPACT_SIDEBAR_WIDTH_PX } from "@/lib/sidebar-width";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  EnvironmentItem,
  resolveEnvironmentAgentActivity,
} from "@/components/environments/EnvironmentItem";
import { cn } from "@/lib/utils";
import { useBuildPipelineStore } from "@/stores/buildPipelineStore";
import { sidebarCollisionDetection } from "@/lib/sidebar-collision";
import { withoutProjectHomes } from "@/lib/project-home";
import { LazyDialogLoadingFallback, LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import {
  useDockerAvailability,
  useDockerAvailabilityReady,
  useDockerCheckFailed,
} from "@/contexts/DockerAvailabilityContext";
import {
  useStartupActionsAllowed,
  warnStartupActionsBlocked,
} from "@/contexts/StartupStatusContext";
import { dockerContextNotReadyState, warnDockerNotReady } from "@/lib/docker-readiness";
import {
  buildProjectTree,
  flattenProjectTree,
  isProjectFolderCollapsed,
  listProjectFolderNames,
  normalizeProjectFolderName,
  parseProjectFolderDragId,
  projectSortableIds,
  type ProjectFolderEntry,
} from "@/lib/project-folders";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("web.sidebar");

const NO_ENVIRONMENTS: Environment[] = [];
const NO_MACHINES: MachineView[] = [];
const selectPortalLoaded = (state: PortalState) => state.loaded;
/** The roster has been read, or this backend has no portal and so no other machines. */
const selectPortalRosterKnown = (state: PortalState) =>
  state.rosterKnown === true || state.unsupported;
const LazyRepositorySettings = lazyWithPreload(
  async () => (await import("@/components/settings/RepositorySettings")).RepositorySettings,
);
// Each of these shows only once its action is chosen, so it loads then (startup
// closure, WEB-9).
const LazyAddToFolderDialog = lazyWithPreload(
  async () => (await import("./sidebar-dialogs")).AddToFolderDialog,
);
const LazyBulkRestartDialog = lazyWithPreload(
  async () => (await import("./sidebar-dialogs")).BulkRestartDialog,
);

/**
 * What kind of row a drag started on. Projects and folders both resolve
 * through the folder-aware arrangement resolver; environments do not, because
 * they never move between projects.
 */
export type SidebarDragType = "project" | "folder" | "environment";

export type SidebarReorderResult = {
  type: "environment";
  projectId: string;
  ids: string[];
};

// Kept here for existing importers; the order itself is shared with the
// federated list and the CLI.
export { sortEnvironmentsByActivity };

export { animateActivityRowMovement, measureActivityRowLayoutTop } from "./ActivityEnvironmentList";

/**
 * Resolves an environment drag within its project.
 *
 * Project and folder drags are resolved by `resolveProjectArrangement`, which
 * has to reason about folder membership as well as order; this stays the
 * environment-only path.
 */
export function resolveSidebarReorder(
  activeId: string,
  overId: string,
  activeType: SidebarDragType | null,
  _projects: Project[],
  environments: Environment[],
): SidebarReorderResult | null {
  if (activeId === overId) return null;
  if (activeType === "environment") {
    const activeEnvironment = environments.find((environment) => environment.id === activeId);
    const overEnvironment = environments.find((environment) => environment.id === overId);
    if (
      !activeEnvironment ||
      !overEnvironment ||
      activeEnvironment.projectId !== overEnvironment.projectId
    ) {
      return null;
    }
    const projectEnvironments = environments
      .filter((environment) => environment.projectId === activeEnvironment.projectId)
      .sort((left, right) => left.order - right.order);
    const oldIndex = projectEnvironments.findIndex((environment) => environment.id === activeId);
    const newIndex = projectEnvironments.findIndex((environment) => environment.id === overId);
    if (oldIndex === -1 || newIndex === -1) return null;
    const [removed] = projectEnvironments.splice(oldIndex, 1);
    if (!removed) return null;
    projectEnvironments.splice(newIndex, 0, removed);
    return {
      type: "environment",
      projectId: activeEnvironment.projectId,
      ids: projectEnvironments.map((environment) => environment.id),
    };
  }
  return null;
}

export async function forkSidebarEnvironment(
  environmentId: string,
  environmentType: EnvironmentType,
  options: {
    allEnvironments: Environment[];
    dockerAvailable: boolean;
    /** False until Docker's first answer; a refusal then says "not yet". */
    dockerReady?: boolean;
    dockerCheckFailed?: boolean;
    projectsById: Map<string, Pick<Project, "localPath">>;
    forkEnvironment: (
      environmentId: string,
      environmentType: EnvironmentType,
    ) => Promise<Environment>;
    setProjectCollapsed: (projectId: string, collapsed: boolean) => void;
    selectProjectAndEnvironment: (projectId: string, environmentId: string) => void;
  },
): Promise<void> {
  const source = options.allEnvironments.find((environment) => environment.id === environmentId);
  if (!source) return;
  const dockerState =
    environmentType === "containerized"
      ? dockerContextNotReadyState(
          options.dockerAvailable,
          options.dockerReady ?? true,
          options.dockerCheckFailed,
        )
      : null;
  if (dockerState) {
    warnDockerNotReady(dockerState, "Start Docker before forking a container environment.");
    return;
  }
  if (environmentType === "local") {
    const project = options.projectsById.get(source.projectId);
    if (project && !project.localPath) {
      toast.warning("Local worktrees are unavailable", {
        description: "Add a local checkout for this project before forking locally.",
      });
      return;
    }
  }
  try {
    const created = await options.forkEnvironment(environmentId, environmentType);
    options.setProjectCollapsed(created.projectId, false);
    options.selectProjectAndEnvironment(created.projectId, created.id);
  } catch (error) {
    log.error("fork.failed", { environmentId, error: formatLogError(error) });
  }
}

export function createProjectUpdateHandler(
  updateProject: (project: Project) => Promise<unknown>,
): (project: Project) => Promise<void> {
  return async (project) => {
    await updateProject(project);
  };
}

export function HierarchicalSidebar() {
  const dockerAvailable = useDockerAvailability();
  const dockerReady = useDockerAvailabilityReady();
  const dockerCheckFailed = useDockerCheckFailed();
  const startupActionsAllowed = useStartupActionsAllowed();
  // Poll git diff stats for all environments
  useEnvironmentDiffStats();
  const [showAddProjectDialog, setShowAddProjectDialog] = useState(false);
  const [showCreateEnvDialog, setShowCreateEnvDialog] = useState(false);
  const [createEnvProjectId, setCreateEnvProjectId] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeType, setActiveType] = useState<SidebarDragType | null>(null);
  const [folderDialogProjectId, setFolderDialogProjectId] = useState<string | null>(null);
  const [showBulkDeleteDialog, setShowBulkDeleteDialog] = useState(false);
  // The selection captured when Restart selected was clicked; null when closed.
  const [bulkRestartTargets, setBulkRestartTargets] = useState<
    readonly SelectedEnvironment[] | null
  >(null);
  const [showSettingsDialog, setShowSettingsDialog] = useState(false);
  const [settingsProjectId, setSettingsProjectId] = useState<string | null>(null);
  const isMobile = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);

  const {
    projects,
    addProject,
    createProjectFromScratch,
    arrangeProjectsByIntent,
    validateGitUrl,
    isLoading: projectsLoading,
    loadProjects,
  } = useProjects();
  const {
    allEnvironments,
    loadEnvironments,
    refreshEnvironmentSnapshot,
    forkEnvironment,
    deleteEnvironment,
    startEnvironment,
    stopEnvironment,
    restartEnvironment,
    reorderEnvironments,
  } = useEnvironments(null);
  // The node this sidebar lists: the one the hooks above read.
  const scope = useNodeScope();

  useEnvironmentListSync(
    projects.map((project) => project.id),
    (projectId) => loadEnvironments(projectId, { silent: true, reconcileStatus: false }),
    refreshEnvironmentSnapshot,
  );

  // Data via narrow selectors; actions are stable references on the store.
  const selectedProjectId = useUIStore((state) => state.selectedProjectId);
  const selectedEnvironmentId = useUIStore((state) => state.selectedEnvironmentId);
  const collapsedProjects = useUIStore((state) => state.collapsedProjects);
  const collapsedProjectFolders = useUIStore((state) => state.collapsedProjectFolders);
  const selectedEnvironmentIds = useUIStore((state) => state.selectedEnvironmentIds);
  const { grouping: shownGrouping, sortMode: environmentSortMode } = useShownSidebarView();
  const activitySortOrder = useUIChromeStore((state) => state.activitySortOrder);
  const projectSortOrder = useUIChromeStore((state) => state.projectSortOrder);
  const selectProject = useUIStore((state) => state.selectProject);
  const selectProjectAndEnvironment = useUIStore((state) => state.selectProjectAndEnvironment);
  const setProjectCollapsed = useUIStore((state) => state.setProjectCollapsed);
  const toggleProjectCollapse = useUIStore((state) => state.toggleProjectCollapse);
  const toggleProjectFolderCollapse = useUIStore((state) => state.toggleProjectFolderCollapse);
  const setProjectFolderCollapsed = useUIStore((state) => state.setProjectFolderCollapsed);
  const clearMultiSelection = useUIStore((state) => state.clearMultiSelection);
  const projectsLoaded = useProjectStore((state) => state.hasLoaded);
  const projectsLoadFailed = useProjectStore((state) => state.error !== null);
  // "No projects yet" is only true once a read has answered with nothing.
  // Until then (the store starts neither loading nor loaded) the list shows
  // skeleton rows; a failed first read ends the wait.
  const projectsPending =
    projects.length === 0 && (projectsLoading || (!projectsLoaded && !projectsLoadFailed));
  const initialProjectsFailed = !projectsLoaded && projectsLoadFailed;
  const environmentsFailed = useEnvironmentStore((state) =>
    projects.some((project) => state.failedInitialProjectIds.has(project.id)),
  );
  const retryEnvironments = () => {
    const { authoritativeProjectIds } = scope.store(environmentStore).getState();
    for (const project of projects) {
      if (!authoritativeProjectIds.has(project.id)) {
        void loadEnvironments(project.id, { silent: true, reconcileStatus: false });
      }
    }
  };
  const projectsReadError = initialProjectsFailed ? (
    <SidebarReadError message="Could not load projects." onRetry={() => void loadProjects()} />
  ) : null;
  const environmentsReadError = environmentsFailed ? (
    <SidebarReadError message="Could not load environments." onRetry={retryEnvironments} />
  ) : null;
  // The same for the activity list's "No environments yet": every project's
  // environment list must have been read.
  const environmentsPending = useEnvironmentStore((state) =>
    projects.some((project) => !state.authoritativeProjectIds.has(project.id)),
  );
  const setEnvironmentSortMode = useUIChromeStore((state) => state.setEnvironmentSortMode);
  const setActivitySortOrder = useUIChromeStore((state) => state.setActivitySortOrder);
  const setProjectSortOrder = useUIChromeStore((state) => state.setProjectSortOrder);
  // Multi-machine presentation (design EL01). With other machines, every
  // repository lists its environments across machines, ordered by machine or
  // by hand, or one activity list across machines; machine tiles filter both.
  // The scope and the two portal fields this component reads, never the whole
  // portal state: a node's summary reaches it only through the machine views.
  const federation = useFederationScope();
  const portalSelfId = usePortalSelfId();
  const portalLoaded = usePortalState(selectPortalLoaded);
  const portalRosterKnown = usePortalState(selectPortalRosterKnown);
  const manualOrderAvailability = useManualOrderAvailability();
  const manualOrderNoteId = useId();
  const machineFilter = useMachineViewStore((state) => state.machineFilter);
  const setMachineGrouping = useMachineViewStore((state) => state.setGrouping);
  const environmentOrdering = useMachineViewStore((state) => state.environmentOrdering);
  const setEnvironmentOrdering = useMachineViewStore((state) => state.setEnvironmentOrdering);
  // The phone layout's overlay stays the full list; the choice is kept for
  // desktop widths.
  const compactActive = shownGrouping === "compact" && !isMobile;
  const machineViews = useMachineViews({ projectsOnly: compactActive });
  const handleRevealMachineProject = useCallback(
    (machine: MachineView, projectId: string) =>
      revealMachineProject(machineViews, machine, projectId),
    [machineViews],
  );
  const openMachinePanel = openMachineWorkspace;
  const visibleMachines = useMemo(
    () => (federation.enabled ? filterMachines(machineViews, machineFilter) : []),
    [federation.enabled, machineFilter, machineViews],
  );
  const boundMachineView = machineViews.find((machine) => machine.bound) ?? null;
  // This sidebar's own projects can be copied to the machines it commands.
  const copySourceNodeId = federation.enabled
    ? (boundMachineView?.backendId ?? portalSelfId)
    : null;
  const openProjectCopy = useProjectCopyStore((state) => state.open);
  const remoteMachinesVisible = visibleMachines.filter((machine) => !machine.bound);
  // Machines are listed in the command node's order, whichever one this window
  // works on. The list hides a machine that is not connected; its projects
  // keep their place for when it is back.
  const federatedMode: "activity" | "repository" | null = !federation.enabled
    ? null
    : environmentSortMode === "activity"
      ? remoteMachinesVisible.length === 0
        ? null
        : "activity"
      : "repository";
  const repositoryShownIds = useMemo(
    () => new Set(visibleMachines.filter(isMachineShown).map((machine) => machine.connectionId)),
    [visibleMachines],
  );
  const repositoryListedIds = useMemo(
    () => new Set(visibleMachines.map((machine) => machine.connectionId)),
    [visibleMachines],
  );
  useBoundCollapseSync(
    federation.enabled ? (boundMachineView?.backendId ?? null) : null,
    projects,
    projectsLoaded && !projectsLoading,
  );
  // After the window moved to another node, the list returns to where it was.
  const listScrollRef = useRef<HTMLDivElement>(null);

  // A project home has no row of its own: selecting its project activates it.
  const sidebarEnvironments = useMemo(
    () => withoutProjectHomes(allEnvironments),
    [allEnvironments],
  );
  // The rows whose ring turns, for the active counts beside every total. The
  // rows are memoised, so a change here redraws the counts and not the rows.
  const workingIds = useWorkingEnvironmentIds(sidebarEnvironments);
  const isWorking = useEnvironmentWorking(workingIds);
  const localEnvironmentsComplete = !(
    projectsPending ||
    initialProjectsFailed ||
    environmentsPending
  );
  // Without the portal this machine is the whole roster.
  const machineRosterKnown = !federation.supported || portalRosterKnown;
  const orkestratorTotals = useMemo(
    () =>
      compactActive
        ? undefined
        : orkestratorSubtitle({
            machines: machineViews,
            localCount: sidebarEnvironments.length,
            localActive: workingIds.size,
            localComplete: localEnvironmentsComplete,
            rosterKnown: machineRosterKnown,
            isWorking,
          }),
    [
      compactActive,
      machineViews,
      sidebarEnvironments.length,
      localEnvironmentsComplete,
      machineRosterKnown,
      workingIds,
      isWorking,
    ],
  );
  const selectedProjectHomeActive = useMemo(
    () =>
      allEnvironments.some(
        (environment) => environment.id === selectedEnvironmentId && environment.projectHome,
      ),
    [allEnvironments, selectedEnvironmentId],
  );
  // Sort on the activity each row displays (runtime observations, and working
  // during an active build), not the raw persisted state.
  const runtimeActivityStates = useAgentActivityStore((state) => state.containerStates);
  const runtimeActivityUpdatedAt = useAgentActivityStore((state) => state.containerStateUpdatedAt);
  const activeBuildEnvironmentIds = useBuildPipelineStore(
    (state) => state.activeBuildEnvironmentIds,
  );
  const displayedActivity = useMemo(
    () =>
      displayedActivityResolver(
        runtimeActivityStates,
        runtimeActivityUpdatedAt,
        activeBuildEnvironmentIds,
      ),
    [runtimeActivityStates, runtimeActivityUpdatedAt, activeBuildEnvironmentIds],
  );
  // The activity order is shown only in activity mode; project mode does not
  // pay for the sort (efficiency finding R-2).
  const activityMode = environmentSortMode === "activity";
  const activityEnvironments = useMemo(
    () =>
      activityMode
        ? sortEnvironmentsByActivity(
            sidebarEnvironments,
            projects,
            activitySortOrder,
            displayedActivity,
          )
        : sidebarEnvironments,
    [activityMode, sidebarEnvironments, projects, activitySortOrder, displayedActivity],
  );
  // One id lookup per render instead of a `find` per row.
  const sidebarEnvironmentsById = useMemo(
    () => new Map(sidebarEnvironments.map((environment) => [environment.id, environment])),
    [sidebarEnvironments],
  );
  const defaultCloneDirectory = useMemo(
    () => suggestedCloneDirectory(projects.map((project) => project.localPath)),
    [projects],
  );
  const projectGitUrls = useMemo(() => projects.map((project) => project.gitUrl), [projects]);
  const projectsById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const manualProjectTree = useMemo(() => buildProjectTree(projects), [projects]);
  const projectFolderNames = useMemo(() => listProjectFolderNames(projects), [projects]);
  // Compact keeps the manual order: its menu offers no sort.
  const compactLocalProjects = useMemo(
    () => flattenProjectTree(manualProjectTree),
    [manualProjectTree],
  );
  // "Most recent" orders the projects by the newest activity of their
  // environments and their coordinator's last user prompt; projects cannot be
  // dragged then, and their manual order is kept for when "Manual" is chosen.
  const recentProjectOrder = environmentSortMode === "project" && projectSortOrder === "recent";
  const retainCoordinatorActivity = useCoordinatorActivityStore((state) => state.retain);
  useEffect(
    () => (recentProjectOrder ? retainCoordinatorActivity() : undefined),
    [recentProjectOrder, retainCoordinatorActivity],
  );
  const coordinatorPrompts = useCoordinatorActivityStore((state) => state.lastUserPromptAt);
  const projectTree = useMemo(
    () =>
      recentProjectOrder
        ? sortProjectTreeByRecency(
            manualProjectTree,
            localProjectRecency(allEnvironments, coordinatorPrompts),
          )
        : manualProjectTree,
    [recentProjectOrder, manualProjectTree, allEnvironments, coordinatorPrompts],
  );
  // Sortable ids and the rendered rows must be built from the same tree and the
  // same collapse state: a registered id with no visible row still resolves
  // drops, and would drop a project into a folder the user cannot see.
  const projectSortableItems = useMemo(
    () => projectSortableIds(projectTree, collapsedProjectFolders),
    [projectTree, collapsedProjectFolders],
  );
  const projectSortingStrategy = useMemo(
    () => projectTreeSortingStrategy(projectTree, projectSortableItems),
    [projectTree, projectSortableItems],
  );
  const totalEnvironmentCount = activityEnvironments.length;
  const deletingEnvironments = useEnvironmentStore((state) => state.deletingEnvironments);
  const waitingEnvironmentCount = useAgentActivityStore(
    (state) =>
      allEnvironments.filter(
        (environment) =>
          !deletingEnvironments.has(environment.id) &&
          !environment.deletionRequestedAt &&
          environment.lifecycleOperation !== "deleting" &&
          (environment.hasUnreadWork ||
            (environment.projectHome &&
              ((environment.status === "running" && environment.hasWaitingNativeTab) ||
                resolveEnvironmentAgentActivity(
                  environment,
                  state.containerStates,
                  state.containerStateUpdatedAt,
                ) === "waiting"))),
      ).length,
  );

  const isMultiSelectMode = selectedEnvironmentIds.length >= 1;

  const applySidebarView = useCallback(
    (view: SidebarViewRequest) => {
      if (view.grouping) setMachineGrouping(view.grouping);
      if (view.sortMode) setEnvironmentSortMode(view.sortMode);
    },
    [setEnvironmentSortMode, setMachineGrouping],
  );

  useEffect(
    () =>
      onAppShortcut("rotate-sidebar-grouping", () => {
        const chrome = useUIChromeStore.getState();
        if (!isMobile && !chrome.sidebarOpen) chrome.toggleSidebar();
        const next = nextSidebarView(shownSidebarView().grouping, { compact: !isMobile });
        if (next) applySidebarView(next);
      }),
    [applySidebarView, isMobile],
  );

  // The compact list starts with its own selection, scoped to the open repository.
  useEffect(() => {
    if (compactActive) clearMultiSelection();
  }, [clearMultiSelection, compactActive]);

  // Handle Escape key to clear multi-selection
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && isMultiSelectMode) {
        clearMultiSelection();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isMultiSelectMode, clearMultiSelection]);

  useSidebarHydration(
    projects,
    projectsLoaded && !projectsLoading && (!federation.supported || portalLoaded),
    allEnvironments,
    loadEnvironments,
  );

  // Group environments by project in one memoized pass, instead of a
  // filter+sort per project per render.
  const environmentsByProject = useMemo(() => {
    const grouped = new Map<string, Environment[]>();
    for (const environment of sidebarEnvironments) {
      const bucket = grouped.get(environment.projectId);
      if (bucket) bucket.push(environment);
      else grouped.set(environment.projectId, [environment]);
    }
    for (const bucket of grouped.values()) {
      bucket.sort((a, b) => a.order - b.order);
    }
    return grouped;
  }, [sidebarEnvironments]);

  // Get environments for a specific project
  const getProjectEnvironments = useCallback(
    (projectId: string): Environment[] => environmentsByProject.get(projectId) ?? NO_ENVIRONMENTS,
    [environmentsByProject],
  );

  // DnD sensors
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const handleDragStart = (event: DragStartEvent) => {
    const { active } = event;
    const draggedId = String(active.id);
    setActiveId(draggedId);

    if (parseProjectFolderDragId(draggedId) !== null) {
      setActiveType("folder");
      return;
    }
    setActiveType(projects.some((p) => p.id === draggedId) ? "project" : "environment");
  };

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    setActiveId(null);
    setActiveType(null);

    if (!over) return;
    const draggedId = String(active.id);
    const droppedOnId = String(over.id);
    try {
      if (activeType === "project" || activeType === "folder") {
        // "Most recent" decides the project order; a drag must not rewrite the manual one.
        if (recentProjectOrder) return;
        await arrangeProjectsByIntent({ kind: "move", activeId: draggedId, overId: droppedOnId });
        return;
      }
      const reorder = resolveSidebarReorder(
        draggedId,
        droppedOnId,
        activeType,
        projects,
        allEnvironments,
      );
      if (reorder)
        await reorderEnvironments(reorder.projectId, reorder.ids, {
          activeId: draggedId,
          overId: droppedOnId,
          side:
            reorder.ids.indexOf(draggedId) < reorder.ids.indexOf(droppedOnId) ? "before" : "after",
        });
    } catch (err) {
      log.error("reorder.persist-failed", { error: formatLogError(err) });
    }
  };

  const handleAddToFolder = async (projectId: string, folderName: string): Promise<void> => {
    await arrangeProjectsByIntent({ kind: "add-to-folder", projectId, folder: folderName });
    // A folder the user just filed something into has to be visible, otherwise
    // the project appears to have vanished from the sidebar.
    setProjectFolderCollapsed(folderName, false);
  };

  const handleRemoveFromFolder = (projectId: string): void => {
    void arrangeProjectsByIntent({ kind: "remove-from-folder", projectId }).catch((err) => {
      log.error("folder.project-remove-failed", { projectId, error: formatLogError(err) });
    });
  };

  const handleRenameFolder = (folderName: string, nextName: string): void => {
    // Collapse state is carried against the name that was actually stored, not
    // the typed one: normalization collapses whitespace and control-character
    // runs, and a key that no longer matches leaves the renamed folder expanded
    // while stranding the old entry in the persisted list forever.
    const storedName = normalizeProjectFolderName(nextName);
    void arrangeProjectsByIntent({ kind: "rename-folder", folder: folderName, name: nextName })
      .then(() => {
        if (storedName && isProjectFolderCollapsed(collapsedProjectFolders, folderName)) {
          setProjectFolderCollapsed(folderName, false);
          setProjectFolderCollapsed(storedName, true);
        }
      })
      .catch((err) => {
        log.error("folder.rename-failed", { error: formatLogError(err) });
      });
  };

  const handleUngroupFolder = (folderName: string): void => {
    void arrangeProjectsByIntent({ kind: "ungroup-folder", folder: folderName })
      .then(() => setProjectFolderCollapsed(folderName, false))
      .catch((err) => {
        log.error("folder.ungroup-failed", { error: formatLogError(err) });
      });
  };

  const handleSortFolder = (folderName: string): void => {
    void arrangeProjectsByIntent({ kind: "sort-folder", folder: folderName }).catch((err) => {
      log.error("folder.sort-failed", { error: formatLogError(err) });
    });
  };

  const handleAddProject = async (gitUrl: string, localPath?: string, cloneOnly?: boolean) => {
    try {
      await addProject(gitUrl, localPath, cloneOnly);
    } catch (err) {
      log.error("project.add-failed", { error: formatLogError(err) });
      throw err; // Re-throw so the dialog can handle it
    }
  };

  const handleCreateProject = async (localPath: string) => {
    try {
      await createProjectFromScratch(localPath);
    } catch (err) {
      log.error("project.create-failed", { error: formatLogError(err) });
      throw err;
    }
  };

  const handleOpenCreateEnvDialog = (projectId: string) => {
    setCreateEnvProjectId(projectId);
    setShowCreateEnvDialog(true);
  };

  // The row handlers read the list when they run, so their identities do not
  // follow it: a change to one environment must not give every memoised row
  // new props (efficiency finding R-2).
  const environmentsRef = useRef(allEnvironments);
  useLayoutEffect(() => {
    environmentsRef.current = allEnvironments;
  }, [allEnvironments]);

  // useCallback so memo(EnvironmentItem) rows are not invalidated every render.
  const handleSelectEnvironment = useCallback(
    (environmentId: string, modifiers: { shiftKey?: boolean; metaKey?: boolean } = {}) => {
      if (applySidebarModifierSelection(environmentId, modifiers)) return;

      // Normal click: clear multi-selection and select single environment
      if (isMobile && document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      clearMultiSelection();
      const environment = environmentsRef.current.find((entry) => entry.id === environmentId);
      if (environment) {
        selectProjectAndEnvironment(environment.projectId, environmentId);
        // The phone drawer closes even when this is the environment already shown.
        noteDrawerNavigation();
        // Auto-start local environments on selection so a terminal can open
        if (startupActionsAllowed && startsOnSelection(environment)) {
          log.info("auto-start.started", {
            environmentId: environment.id,
            status: environment.status,
            hasWorktree: !!environment.worktreePath,
          });
          // Setup command handling (blocking, placeholder, resolve) is centralized
          // in useEnvironments.startEnvironment() for all code paths.
          startEnvironment(environment.id).catch((err) => {
            log.error("auto-start.failed", {
              environmentId: environment.id,
              error: formatLogError(err),
            });
          });
        }
        // Already-started local environments resume their backend-owned setup
        // phase from the persisted environment snapshot.
      }
    },
    [
      isMobile,
      clearMultiSelection,
      selectProjectAndEnvironment,
      startEnvironment,
      startupActionsAllowed,
    ],
  );

  const revealProject = useCallback(
    (projectId: string) => {
      if (federatedMode === "repository" && boundMachineView) {
        expandMachineProject(machineViews, boundMachineView, projectId);
      }
      setProjectCollapsed(projectId, false);
      const project = projectsById.get(projectId);
      if (project?.folder) {
        setProjectFolderCollapsed(project.folder, false);
      }
    },
    [
      boundMachineView,
      federatedMode,
      machineViews,
      projectsById,
      setProjectCollapsed,
      setProjectFolderCollapsed,
    ],
  );

  const handleSelectProject = useCallback(
    (projectId: string, options?: SelectProjectOptions) => {
      selectProject(projectId, options);
      // Choosing the project that is still loading changes no selection.
      noteDrawerNavigation();
    },
    [selectProject],
  );

  const handleSearchSelectProject = useCallback(
    (projectId: string) => {
      revealProject(projectId);
      handleSelectProject(projectId);
    },
    [handleSelectProject, revealProject],
  );

  const handleSearchSelectEnvironment = useCallback(
    (environmentId: string) => {
      const environment = environmentsRef.current.find((entry) => entry.id === environmentId);
      if (environment) {
        revealProject(environment.projectId);
      }
      handleSelectEnvironment(environmentId);
    },
    [handleSelectEnvironment, revealProject],
  );

  // The ⌘K palette's commands run the same handlers as this sidebar's rows.
  const paletteHandlers = useMemo<CommandPaletteHandlers>(
    () => ({
      startEnvironment,
      stopEnvironment,
      onAddProject: () => setShowAddProjectDialog(true),
    }),
    [startEnvironment, stopEnvironment],
  );

  const selection = useSelectedEnvironmentActions({
    selectionIds: selectedEnvironmentIds,
    localEnvironments: allEnvironments,
    machines: machineViews,
    dockerAvailable,
    stopEnvironment,
    restartEnvironment,
    deleteEnvironment,
  });

  const handleDeleteSelected = async () => {
    await selection.deleteSelected();
    // Clear all selection after deletion
    clearMultiSelection();
    setShowBulkDeleteDialog(false);
  };

  const selectionSpansMachines = selection.selected.some((entry) => entry.remote);

  const handleForkEnvironment = useCallback(
    async (environmentId: string, environmentType: EnvironmentType) => {
      if (environmentType === "local" && !startupActionsAllowed) {
        warnStartupActionsBlocked();
        return;
      }
      return forkSidebarEnvironment(environmentId, environmentType, {
        allEnvironments: environmentsRef.current,
        dockerAvailable,
        dockerReady,
        dockerCheckFailed,
        projectsById,
        forkEnvironment,
        setProjectCollapsed,
        selectProjectAndEnvironment,
      });
    },
    [
      startupActionsAllowed,
      dockerAvailable,
      dockerReady,
      dockerCheckFailed,
      forkEnvironment,
      projectsById,
      selectProjectAndEnvironment,
      setProjectCollapsed,
    ],
  );

  const handleOpenSettings = (projectId: string) => {
    setSettingsProjectId(projectId);
    setShowSettingsDialog(true);
  };

  const handleUpdateProject = createProjectUpdateHandler(loadProjects);

  const folderDialogProject = folderDialogProjectId
    ? (projectsById.get(folderDialogProjectId) ?? null)
    : null;

  // Get the project for the settings dialog
  const settingsProject = settingsProjectId
    ? projects.find((p) => p.id === settingsProjectId)
    : null;

  // This machine's home, in its colour, wherever the sidebar names machines;
  // shown even before the machine is identified, then coloured once it is.
  const boundHomeIcon = (project: Project) => (
    <MachineHomeIcon
      colorToken={boundMachineView?.colorToken}
      machineName={boundMachineView?.name ?? "This machine"}
      status="This window"
      projectIcon={project.icon}
    />
  );
  const projectIconOnly = (project: Project) =>
    project.icon ? <ProjectIconImage src={project.icon} /> : undefined;

  const renderProjectGroup = (
    project: Project,
    mixed?: {
      sortableId: string;
      machineIcon?: ReactNode;
      label?: string;
      labelClassName?: string;
      /** Its repository heading opened it and is highlighted in its place. */
      openedByHeading?: boolean;
    },
  ) => (
    <SortableProjectGroup
      key={project.id}
      sortableId={mixed?.sortableId}
      machineIcon={
        mixed
          ? mixed.machineIcon
          : federation.enabled
            ? boundHomeIcon(project)
            : projectIconOnly(project)
      }
      label={mixed?.label}
      labelClassName={mixed?.labelClassName}
      machineName={federation.enabled ? (boundMachineView?.name ?? "This machine") : undefined}
      nodeId={scope.nodeId}
      project={project}
      environments={getProjectEnvironments(project.id)}
      workingIds={workingIds}
      home={allEnvironments.find(
        (environment) =>
          environment.projectId === project.id &&
          environment.projectHome &&
          !environment.deletionRequestedAt &&
          environment.lifecycleOperation !== "deleting",
      )}
      isCollapsed={collapsedProjects.includes(project.id)}
      isSelected={
        !mixed?.openedByHeading &&
        selectedProjectId === project.id &&
        (!selectedEnvironmentId || selectedProjectHomeActive)
      }
      onToggleCollapse={() => toggleProjectCollapse(project.id)}
      selectedEnvironmentId={selectedEnvironmentId}
      onSelectProject={() => handleSelectProject(project.id)}
      onOpenBoard={() => handleSelectProject(project.id, { resetTab: true })}
      onSelectEnvironment={handleSelectEnvironment}
      onOpenSettings={() => handleOpenSettings(project.id)}
      onDeleteEnvironment={deleteEnvironment}
      onStartEnvironment={startEnvironment}
      onStopEnvironment={stopEnvironment}
      onRestartEnvironment={restartEnvironment}
      onForkEnvironment={handleForkEnvironment}
      onCreateEnvironment={() => handleOpenCreateEnvDialog(project.id)}
      onCopyToMachine={
        copySourceNodeId
          ? () => openProjectCopy({ source: { nodeId: copySourceNodeId, projectId: project.id } })
          : undefined
      }
      onAddToFolder={mixed ? undefined : () => setFolderDialogProjectId(project.id)}
      onRemoveFromFolder={
        !mixed && project.folder ? () => handleRemoveFromFolder(project.id) : undefined
      }
      isMultiSelectMode={isMultiSelectMode}
      selectedEnvironmentIds={selectedEnvironmentIds}
      reorderDisabled={recentProjectOrder}
    />
  );

  // Get the active item for drag overlay
  const activeProject = activeType === "project" ? projects.find((p) => p.id === activeId) : null;
  const activeFolderKey =
    activeType === "folder" && activeId ? parseProjectFolderDragId(activeId) : null;
  const activeFolder =
    activeFolderKey === null
      ? null
      : (projectTree.find(
          (entry): entry is ProjectFolderEntry =>
            entry.kind === "folder" && entry.key === activeFolderKey,
        ) ?? null);
  const activeEnvironment =
    activeType === "environment" ? allEnvironments.find((e) => e.id === activeId) : null;

  const renderActivityHome = (home: Environment) => (
    <ProjectHomeActivity
      key={home.id}
      home={home}
      projectName={projectsById.get(home.projectId)?.name ?? "Unknown project"}
    />
  );

  const renderActivityItem = (environment: Environment) => (
    <EnvironmentItem
      environment={environment}
      subtitle={projectsById.get(environment.projectId)?.name ?? "Unknown project"}
      isSelected={selectedEnvironmentId === environment.id}
      onSelect={handleSelectEnvironment}
      onDelete={deleteEnvironment}
      onStart={startEnvironment}
      onStop={stopEnvironment}
      onRestart={restartEnvironment}
      onFork={handleForkEnvironment}
      isMultiSelectMode={isMultiSelectMode}
      isChecked={selectedEnvironmentIds.includes(environment.id)}
    />
  );

  /** This window's own machine's projects and environments. */
  const localTree = projectsPending ? (
    <SidebarEmptyState loading />
  ) : projectsReadError ? (
    projectsReadError
  ) : projects.length === 0 ? (
    <SidebarEmptyState onAdd={() => setShowAddProjectDialog(true)} />
  ) : environmentSortMode === "activity" ? (
    <ActivityEnvironmentList
      testId="activity-environment-list"
      createTargets={projects.map((project) => ({
        key: project.id,
        name: project.name,
        onSelect: () => handleOpenCreateEnvDialog(project.id),
      }))}
      totalCount={totalEnvironmentCount}
      activeCount={workingIds.size}
      waitingCount={waitingEnvironmentCount}
      loading={environmentsPending && !environmentsFailed}
      readError={environmentsReadError}
      homes={sortEnvironmentsByActivity(
        allEnvironments,
        projects,
        activitySortOrder,
        displayedActivity,
      )
        .filter(
          (environment) =>
            environment.projectHome &&
            !environment.deletionRequestedAt &&
            environment.lifecycleOperation !== "deleting",
        )
        .map((home) => renderActivityHome(home))}
      rows={activityEnvironments.map((environment) => ({
        key: environment.id,
        environmentId: environment.id,
        selected: selectedEnvironmentId === environment.id && !isMultiSelectMode,
        content: renderActivityItem(environment),
      }))}
    />
  ) : (
    <DndContext
      sensors={sensors}
      collisionDetection={sidebarCollisionDetection}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={projectSortableItems} strategy={projectSortingStrategy}>
        {/* "Most recent" reorders projects as they are used; each slides to its new place. */}
        {projectTree.map((entry, index) =>
          entry.kind === "project" ? (
            <ReorderAnimatedItem
              key={entry.project.id}
              position={index}
              animate={recentProjectOrder}
            >
              {renderProjectGroup(entry.project)}
            </ReorderAnimatedItem>
          ) : (
            <ReorderAnimatedItem
              key={`folder:${entry.key}`}
              position={index}
              animate={recentProjectOrder}
            >
              <SortableProjectFolder
                name={entry.name}
                projectCount={entry.projects.length}
                isCollapsed={isProjectFolderCollapsed(collapsedProjectFolders, entry.name)}
                onToggleCollapse={() => toggleProjectFolderCollapse(entry.name)}
                onRename={(nextName) => handleRenameFolder(entry.name, nextName)}
                onSort={() => handleSortFolder(entry.name)}
                onUngroup={() => handleUngroupFolder(entry.name)}
                reorderDisabled={recentProjectOrder}
              >
                {entry.projects.map((project, memberIndex) => (
                  <ReorderAnimatedItem
                    key={project.id}
                    position={memberIndex}
                    animate={recentProjectOrder}
                  >
                    {renderProjectGroup(project)}
                  </ReorderAnimatedItem>
                ))}
              </SortableProjectFolder>
            </ReorderAnimatedItem>
          ),
        )}
        <SidebarRootDropZone active={activeType === "project"} />
      </SortableContext>

      <SidebarDragOverlay
        item={
          activeProject
            ? { kind: "project", name: activeProject.name }
            : activeFolder
              ? { kind: "folder", name: activeFolder.name }
              : activeEnvironment
                ? { kind: "environment", name: activeEnvironment.name }
                : null
        }
      />
    </DndContext>
  );

  const handleBoundEnvironmentDrop = (activeId: string, overId: string) => {
    const reorder = resolveSidebarReorder(
      activeId,
      overId,
      "environment",
      projects,
      allEnvironments,
    );
    if (!reorder) return;
    reorderEnvironments(reorder.projectId, reorder.ids, {
      activeId: activeId,
      overId: overId,
      side: reorder.ids.indexOf(activeId) < reorder.ids.indexOf(overId) ? "before" : "after",
    }).catch((err: unknown) => {
      log.error("reorder.persist-failed", { error: formatLogError(err) });
    });
  };

  const boundDisplayedActivity = (environmentId: string) => {
    const environment = sidebarEnvironmentsById.get(environmentId);
    return environment ? displayedActivity(environment) : undefined;
  };
  const renderFederatedActivityRow = (environmentId: string) => {
    const environment = sidebarEnvironmentsById.get(environmentId);
    return environment ? renderActivityItem(environment) : null;
  };
  const renderFederatedActivityHome = (environmentId: string) => {
    const home = allEnvironments.find((entry) => entry.id === environmentId);
    return home ? renderActivityHome(home) : null;
  };

  const boundRendering: BoundEnvironmentRendering = {
    renderEnvironment: (environmentId) => {
      const environment = sidebarEnvironmentsById.get(environmentId);
      return environment ? (
        <EnvironmentItem
          environment={environment}
          isSelected={selectedEnvironmentId === environment.id}
          onSelect={handleSelectEnvironment}
          onDelete={deleteEnvironment}
          onStart={startEnvironment}
          onStop={stopEnvironment}
          onRestart={restartEnvironment}
          onFork={handleForkEnvironment}
          isMultiSelectMode={isMultiSelectMode}
          isChecked={selectedEnvironmentIds.includes(environment.id)}
        />
      ) : null;
    },
    selectedEnvironmentId,
    workingIds,
    onDragEnd: handleBoundEnvironmentDrop,
    renderHome: (projectId) => {
      const home = allEnvironments.find(
        (environment) =>
          environment.projectId === projectId &&
          environment.projectHome &&
          !environment.deletionRequestedAt &&
          environment.lifecycleOperation !== "deleting",
      );
      return home ? (
        <ProjectHomeActivity
          home={home}
          projectName={projectsById.get(projectId)?.name ?? "Unknown project"}
          compact
        />
      ) : null;
    },
    onCreate: handleOpenCreateEnvDialog,
  };

  const groupingOptions = sidebarGroupingOptions({
    sortMode: environmentSortMode,
    compact: compactActive,
  });
  // The ordering choice exists only where environments of several machines share a list.
  // It is offered even when the command node cannot keep a Manual order, so
  // the choice is not silently missing: Manual is then disabled, says why,
  // and the menu shows the By machine order the list falls back to.
  const showOrdering =
    federation.enabled &&
    !compactActive &&
    environmentSortMode === "project" &&
    machineViews.length > 1;
  const manualOrderSupported = manualOrderAvailability === "supported";
  const shownOrdering = manualOrderSupported ? environmentOrdering : "machine";
  const manualOrderNote = {
    error: "Could not check Manual ordering. Reconnect to retry.",
    loading: "Checking whether Manual ordering is available…",
    supported: null,
    unsupported: "Update the backend to order environments by hand.",
  }[manualOrderAvailability];
  const groupingValue = groupingOptions.some((option) => option.value === shownGrouping)
    ? shownGrouping
    : "";
  const sortMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className={cn(
            "h-7 w-7",
            !compactActive && environmentSortMode === "activity" && "bg-zinc-800 text-foreground",
          )}
          title={compactActive ? "Sidebar view" : "Sort environments"}
          aria-label={
            compactActive
              ? "Sidebar view: Compact"
              : `Sort environments: ${
                  environmentSortMode === "activity"
                    ? "By activity"
                    : recentProjectOrder
                      ? "By project, most recent first"
                      : "By project"
                }`
          }
        >
          <ArrowUpDown className="h-4 w-4" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={compactActive ? "start" : "end"} className="w-44">
        {compactActive ? null : (
          <>
            <DropdownMenuLabel className="text-xs text-muted-foreground">
              Sort environments
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={environmentSortMode}
              onValueChange={(value) => {
                if (value === "project" || value === "activity") {
                  setEnvironmentSortMode(value);
                }
              }}
            >
              <DropdownMenuRadioItem value="project">By project</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="activity">By activity</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            {environmentSortMode === "project" ? (
              <>
                <DropdownMenuLabel className="text-xs text-muted-foreground">
                  Order projects
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  aria-label="Order projects"
                  value={projectSortOrder}
                  onValueChange={(value) => {
                    if (isProjectSortOrder(value)) setProjectSortOrder(value);
                  }}
                >
                  <DropdownMenuRadioItem value="recent">Most recent</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="manual">Manual</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </>
            ) : null}
            {environmentSortMode === "activity" ? (
              <>
                <DropdownMenuLabel className="text-xs text-muted-foreground">
                  Order
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={activitySortOrder}
                  onValueChange={(value) => {
                    if (value === "priority" || value === "newest" || value === "oldest") {
                      setActivitySortOrder(value);
                    }
                  }}
                >
                  <DropdownMenuRadioItem value="priority">Priority order</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="newest">Newest first</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="oldest">Oldest first</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </>
            ) : null}
            {showOrdering ? (
              <>
                <DropdownMenuLabel className="text-xs text-muted-foreground">
                  Order environments
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  aria-label="Order environments"
                  value={shownOrdering}
                  onValueChange={(value) => {
                    if (
                      manualOrderSupported &&
                      isEnvironmentOrdering(value) &&
                      value !== shownOrdering
                    ) {
                      setEnvironmentOrdering(value);
                    }
                  }}
                >
                  {ENVIRONMENT_ORDERING_OPTIONS.map((option) => (
                    <DropdownMenuRadioItem
                      key={option.value}
                      value={option.value}
                      disabled={option.value === "manual" && !manualOrderSupported}
                      aria-describedby={manualOrderNote ? manualOrderNoteId : undefined}
                    >
                      {option.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                {manualOrderNote ? (
                  <p
                    id={manualOrderNoteId}
                    className="px-2 pb-1.5 text-[11px] leading-snug text-muted-foreground"
                  >
                    {manualOrderNote}
                  </p>
                ) : null}
              </>
            ) : null}
          </>
        )}
        <DropdownMenuLabel className="text-xs text-muted-foreground">
          Sidebar view
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={groupingValue}
          onValueChange={(value) => {
            const view = sidebarViewForChoice(value);
            if (view) applySidebarView(view);
          }}
        >
          {groupingOptions.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div
      className="flex h-full flex-col"
      // Content stays one icon wide while the panel around it narrows.
      style={compactActive ? { width: COMPACT_SIDEBAR_WIDTH_PX } : undefined}
      data-sidebar-view={compactActive ? "compact" : undefined}
    >
      {/* Header - switches between normal and multi-select mode */}
      <div
        data-sidebar-header
        className={cn(
          "flex h-12 items-center border-b border-border/80 bg-chrome",
          compactActive ? "justify-center" : "justify-between gap-1.5 px-2",
        )}
      >
        {compactActive ? (
          sortMenu
        ) : (
          <LazyProjectSearchBar
            projects={projects}
            environments={sidebarEnvironments}
            allEnvironments={allEnvironments}
            onSelectProject={handleSearchSelectProject}
            onSelectEnvironment={handleSearchSelectEnvironment}
            onSelectMachineProject={handleRevealMachineProject}
            commandHandlers={paletteHandlers}
            iconOnly={isMultiSelectMode}
          />
        )}
        {compactActive ? null : isMultiSelectMode ? (
          <>
            <span className="mr-auto min-w-0 truncate text-sm font-medium text-foreground">
              {selection.selected.length} selected
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-orange-500"
                onClick={() => void selection.stopSelected()}
                title="Stop selected"
                disabled={!selection.canStopOrRestart}
              >
                <Square className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-foreground"
                onClick={() => setBulkRestartTargets(selection.restartTargets)}
                title="Restart selected"
                disabled={!selection.canStopOrRestart}
              >
                <RotateCw className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7 text-muted-foreground hover:text-failure"
                onClick={() => setShowBulkDeleteDialog(true)}
                title="Delete selected"
                disabled={!selection.canDelete}
              >
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="flex shrink-0 items-center gap-1">
              {sortMenu}
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={() => window.location.reload()}
                title="Refresh projects, environments, tabs, and layout"
                aria-label="Refresh projects, environments, tabs, and layout"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              </Button>
              {federation.enabled ? (
                // A project is added on a specific machine, chosen explicitly:
                // the window first moves to another machine, so its paths are
                // picked on that machine, never on this device.
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" className="h-7 w-7" title="Add project">
                      <Plus className="h-4 w-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-60">
                    <DropdownMenuLabel className="text-xs text-muted-foreground">
                      Add a project on
                    </DropdownMenuLabel>
                    {machineViews.map((machine) => (
                      <DropdownMenuItem
                        key={machine.connectionId}
                        disabled={!machine.bound && machine.transport !== "connected"}
                        onSelect={() => {
                          if (machine.bound) setShowAddProjectDialog(true);
                          else
                            openMachinePanel({
                              connectionId: machine.connectionId,
                              projectId: "",
                              title: "Add project",
                            });
                        }}
                      >
                        <MachineDot colorToken={machine.colorToken} machineName={machine.name} />
                        <span className="truncate">{machine.name}</span>
                        {machine.bound ? (
                          <span className="ml-auto text-[11px] text-muted-foreground">
                            This window
                          </span>
                        ) : null}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  onClick={() => setShowAddProjectDialog(true)}
                  title="Add project"
                >
                  <Plus className="h-4 w-4" />
                </Button>
              )}
            </div>
          </>
        )}
      </div>

      {compactActive ? null : <LazyMachineTiles machines={machineViews} />}
      <OrkestratorButton sidebar compact={compactActive} subtitle={orkestratorTotals} />

      {/* Projects List */}
      {compactActive && projectsReadError ? (
        projectsReadError
      ) : compactActive ? (
        <CompactRepositoryList
          machines={federation.enabled && boundMachineView ? machineViews : NO_MACHINES}
          localProjects={compactLocalProjects}
          environments={allEnvironments}
          loading={projectsLoading || projectsPending}
          onAddProject={() => setShowAddProjectDialog(true)}
          rendering={{
            ordering: environmentOrdering,
            bound: boundRendering,
            projectEnvironments: getProjectEnvironments,
          }}
        />
      ) : (
        <div ref={listScrollRef} data-sidebar-scroll className="min-h-0 flex-1 overflow-y-auto">
          <div
            data-testid="sidebar-list-content"
            className={projects.length > 0 || federation.enabled ? "pb-2" : "py-2"}
          >
            {federatedMode === "activity" ? (
              <FederatedActivityList
                machines={visibleMachines}
                order={activitySortOrder}
                renderBoundRow={renderFederatedActivityRow}
                boundActivity={boundDisplayedActivity}
                boundWorkingIds={workingIds}
                renderBoundHome={renderFederatedActivityHome}
                boundSelectedId={isMultiSelectMode ? null : selectedEnvironmentId}
                onCreateBound={handleOpenCreateEnvDialog}
                boundWaitingCount={waitingEnvironmentCount}
                boundReadError={projectsReadError ?? environmentsReadError}
              />
            ) : federatedMode === "repository" && boundMachineView ? (
              <>
                {projectsReadError}
                <RepositoryEnvironmentList
                  showEmptyState={!initialProjectsFailed}
                  machines={machineViews}
                  shownIds={repositoryShownIds}
                  listedIds={repositoryListedIds}
                  ordering={environmentOrdering}
                  projectOrder={projectSortOrder}
                  bound={boundRendering}
                  boundLoading={projectsPending}
                  onAddProject={() => setShowAddProjectDialog(true)}
                />
              </>
            ) : federatedMode === "repository" ? (
              // This window's machine is not identified yet; its tree comes first.
              <>
                {localTree}
                <RepositoryEnvironmentList
                  machines={machineViews}
                  shownIds={repositoryShownIds}
                  listedIds={repositoryListedIds}
                  ordering={environmentOrdering}
                  projectOrder={projectSortOrder}
                  bound={boundRendering}
                  showEmptyState={false}
                />
              </>
            ) : (
              localTree
            )}
          </div>
        </div>
      )}

      <SidebarBottomBar stacked={compactActive} />

      {/* Add Project Dialog */}
      <LazyAddProjectDialog
        open={showAddProjectDialog}
        onOpenChange={setShowAddProjectDialog}
        onAdd={handleAddProject}
        onCreate={handleCreateProject}
        validateGitUrl={validateGitUrl}
        defaultCloneDirectory={defaultCloneDirectory}
        existingGitUrls={projectGitUrls}
      />

      {/* Add to Folder Dialog */}
      {/* Once loaded it stays mounted, so closing it keeps its exit animation. */}
      {(folderDialogProject !== null || LazyAddToFolderDialog.isLoaded()) && (
        <LazyLoadBoundary
          loadingFallback={
            <LazyDialogLoadingFallback
              isLoading={LazyAddToFolderDialog.isLoading}
              onCancel={() => setFolderDialogProjectId(null)}
            />
          }
        >
          <LazyAddToFolderDialog
            open={folderDialogProject !== null}
            onOpenChange={(open) => {
              if (!open) setFolderDialogProjectId(null);
            }}
            projectName={folderDialogProject?.name ?? ""}
            currentFolder={folderDialogProject?.folder ?? null}
            existingFolders={projectFolderNames}
            onSubmit={async (folderName) => {
              if (!folderDialogProject) return;
              await handleAddToFolder(folderDialogProject.id, folderName);
            }}
          />
        </LazyLoadBoundary>
      )}

      {/* Create Environment Dialog */}
      <LazyCreateEnvironmentFlowDialog
        open={showCreateEnvDialog}
        onOpenChange={(open) => {
          setShowCreateEnvDialog(open);
          if (!open) setCreateEnvProjectId(null);
        }}
        projectId={createEnvProjectId}
        projectName={projects.find((project) => project.id === createEnvProjectId)?.name}
      />

      {bulkRestartTargets && (
        <LazyLoadBoundary
          loadingFallback={
            <LazyDialogLoadingFallback
              isLoading={LazyBulkRestartDialog.isLoading}
              onCancel={() => setBulkRestartTargets(null)}
            />
          }
        >
          <LazyBulkRestartDialog
            targets={bulkRestartTargets}
            showMachines={bulkRestartTargets.some((entry) => entry.remote)}
            thisMachineName={boundMachineView?.name}
            onCancel={() => setBulkRestartTargets(null)}
            onConfirm={(targets) => {
              setBulkRestartTargets(null);
              void selection.restartSelected(targets);
            }}
          />
        </LazyLoadBoundary>
      )}

      {/* Bulk Delete Confirmation Dialog */}
      <AlertDialog open={showBulkDeleteDialog} onOpenChange={setShowBulkDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {selection.selected.length} Environments</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div>
                <p>Are you sure you want to delete the following environments?</p>
                <ul className="mt-2 max-h-64 list-disc list-inside overflow-y-auto text-foreground">
                  {selection.selected.map((entry) => (
                    <li key={entry.selectionId}>
                      {entry.name}
                      {selectionSpansMachines && (
                        <span className="text-muted-foreground">
                          {" "}
                          on{" "}
                          {entry.remote?.machine.name ?? boundMachineView?.name ?? "this machine"}
                          {!isSelectedEnvironmentReachable(entry) && " (unavailable, skipped)"}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-orange-500">
                  This action cannot be undone. Running environments will be stopped first, and
                  their containers, persistent storage and recovery copies are deleted.
                </p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteSelected}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete all
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Repository Settings Dialog */}
      {settingsProject && showSettingsDialog && (
        <LazyLoadBoundary
          loadingFallback={
            <LazyDialogLoadingFallback
              label="Loading repository settings…"
              isLoading={LazyRepositorySettings.isLoading}
            />
          }
        >
          <LazyRepositorySettings
            project={settingsProject}
            open={showSettingsDialog}
            onOpenChange={setShowSettingsDialog}
            onUpdateProject={handleUpdateProject}
          />
        </LazyLoadBoundary>
      )}
    </div>
  );
}
