import { useState, useMemo, useCallback, useEffect } from "react";
import {
  DndContext,
  DragOverlay,
  pointerWithin,
  PointerSensor,
  useSensor,
  useSensors,
  useDroppable,
  type DragStartEvent,
  type DragEndEvent,
} from "@dnd-kit/core";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { useScopeBackend } from "@/hooks/useScopeBackend";
import {
  isPendingTicketId,
  kanbanStore,
  useKanbanStore,
  type KanbanStatus,
  type KanbanTask,
} from "@/stores/kanbanStore";
import {
  environmentStore,
  useConfigStore,
  useEnvironmentStore,
  useUIStore,
  type ProjectBoardTab,
} from "@/stores";
import {
  useBuildPipelineStore,
  isActiveBuildPhase,
  type BuildPhase,
} from "@/stores/buildPipelineStore";
import { useShallow } from "zustand/react/shallow";
import { KanbanCard, KanbanPendingCard, isKanbanBuildRunning } from "./KanbanCard";
import { KanbanCardBuildLauncher, KanbanCardDeleteConfirm } from "./KanbanBoardTicketActions";
import { TicketSyncStrip, useTicketSyncLeafStatus, useTicketSyncStatus } from "./TicketSyncStrip";
import { GraphLaunchDialog } from "@/components/graph-launch/GraphLaunchDialog";
import { openLaunchedGraphRun } from "@/components/graph-launch/open-launched-run";
import { KanbanTaskDialog } from "./KanbanTaskDialog";
import { resolveOpenTicketRequest } from "./open-ticket-request";
import { FeaturesView } from "./FeaturesView";
import { ProjectPullRequestsView } from "@/components/pull-requests";
import { LinearTicketsView } from "@/components/linear";
import { GitHubIssuesView } from "@/components/github";
import { useNodeScope, useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import type { Environment } from "@/types";

const COLUMNS: { id: KanbanStatus; label: string; color: string }[] = [
  { id: "backlog", label: "Backlog", color: "bg-zinc-500" },
  { id: "in-progress", label: "In progress", color: "bg-blue-500" },
  { id: "review", label: "Review", color: "bg-amber-500" },
  { id: "done", label: "Done", color: "bg-green-500" },
];

interface KanbanBoardProps {
  projectId: string;
}

/**
 * Whether the "Clear status" action should be offered for a task. It requires a
 * clearable link (environment, pipeline, or any build phase) AND that the build
 * is not actively running — an active build owns a live agent session that must
 * be stopped (which aborts the session) before its status can be cleared.
 */
export function canClearTaskBuildStatus(
  task: KanbanTask,
  buildPhase: BuildPhase | undefined,
  /** A build start from this window failed before any pipeline existed. */
  buildStartFailed = false,
): boolean {
  const hasClearableStatus = !!(
    task.environmentId ||
    task.buildPipelineId ||
    buildPhase ||
    buildStartFailed
  );
  return hasClearableStatus && !(buildPhase ? isActiveBuildPhase(buildPhase) : false);
}

/** Card-shaped placeholders per column while a board with nothing cached loads. */
const SKELETON_CARDS: Record<KanbanStatus, number> = {
  backlog: 3,
  "in-progress": 2,
  review: 1,
  done: 2,
};

function KanbanCardSkeleton({ index }: { index: number }) {
  return (
    <div className="relative overflow-hidden rounded-lg border border-border/60 bg-card p-3 pl-4">
      {/* Lighter than the default: a card is already the muted colour. */}
      <div className="min-w-0 pb-8">
        <Skeleton
          className={cn("bg-foreground/10", index % 2 === 0 ? "h-3.5 w-3/4" : "h-3.5 w-1/2")}
        />
        <Skeleton className="mt-2.5 h-2.5 w-full bg-foreground/10" />
        <Skeleton className="mt-1.5 h-2.5 w-2/3 bg-foreground/10" />
      </div>
      <Skeleton className="absolute bottom-3 left-4 h-2.5 w-16 bg-foreground/10" />
    </div>
  );
}

function DroppableColumn({
  column,
  tasks,
  loading,
  hasSnapshot,
  onClickTask,
  onAddTask,
  onClearTaskStatus,
  onRunGraph,
  buildPhaseByTaskId,
  environmentByTaskId,
  failedBuildStartTaskIds,
  syncedFromByControllerId,
  shareWith,
  onShareTask,
  onBuildTask,
  onDeleteTask,
}: {
  column: (typeof COLUMNS)[number];
  tasks: KanbanTask[];
  /** The board has no cards to show yet: placeholders, not "Drop tasks here". */
  loading: boolean;
  hasSnapshot: boolean;
  onClickTask: (task: KanbanTask) => void;
  onAddTask?: () => void;
  onClearTaskStatus: (task: KanbanTask) => void;
  onRunGraph?: (task: KanbanTask) => void;
  buildPhaseByTaskId: Map<string, BuildPhase>;
  environmentByTaskId: Map<string, Environment>;
  /** Tickets whose build start from this window failed. */
  failedBuildStartTaskIds: ReadonlySet<string>;
  /** On a leaf board: each command node's name, for the cards copied from it. */
  syncedFromByControllerId: ReadonlyMap<string, string>;
  shareWith?: string;
  onShareTask?: (task: KanbanTask) => void;
  onBuildTask: (task: KanbanTask) => void;
  onDeleteTask: (task: KanbanTask) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: column.id });

  return (
    <div
      ref={setNodeRef}
      className="flex h-full w-[calc(100vw-2rem)] min-w-[260px] shrink-0 flex-col sm:w-[320px] sm:min-w-[280px]"
    >
      {/* Column Header */}
      <div className="mb-2 flex h-9 items-center gap-2 border-b border-border/60 px-1 pb-2">
        <div className={`h-2 w-2 rounded-full ${column.color}`} />
        <h3 className="text-sm font-semibold text-foreground">{column.label}</h3>
        {loading ? (
          <Skeleton className="h-4 w-5" />
        ) : hasSnapshot ? (
          <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] font-medium leading-none text-muted-foreground">
            {tasks.length}
          </span>
        ) : null}
        {onAddTask && (
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Add task to ${column.label}`}
            className="ml-auto h-6 w-6 text-muted-foreground hover:text-foreground"
            onClick={onAddTask}
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>

      {/* Column Body */}
      <div
        className={`min-h-[200px] flex-1 overflow-y-auto rounded-lg p-1 transition-colors ${
          isOver ? "bg-accent/20" : "bg-transparent"
        }`}
      >
        <div className="space-y-2">
          {loading && tasks.length === 0
            ? Array.from({ length: SKELETON_CARDS[column.id] }, (_, index) => (
                <KanbanCardSkeleton key={index} index={index} />
              ))
            : null}
          {tasks.map((task) => {
            // Not yet created: shown, but not clickable, draggable or linkable.
            if (isPendingTicketId(task.id)) return <KanbanPendingCard key={task.id} task={task} />;
            const buildPhase = buildPhaseByTaskId.get(task.id);
            const environment = environmentByTaskId.get(task.id);
            return (
              <KanbanCard
                key={task.id}
                task={task}
                onClick={onClickTask}
                buildPhase={buildPhase}
                environmentId={environment?.id}
                environmentName={environment?.name}
                environmentStatus={environment?.status}
                setupApprovalRequired={setupIsHeld(environment)}
                canClearStatus={canClearTaskBuildStatus(
                  task,
                  buildPhase,
                  failedBuildStartTaskIds.has(task.id),
                )}
                onClearStatus={onClearTaskStatus}
                onRunGraph={onRunGraph}
                syncedFrom={
                  task.sync?.replica
                    ? (syncedFromByControllerId.get(task.sync.replica.controllerId) ??
                      "the command node")
                    : undefined
                }
                shareWith={shareWith}
                onShare={onShareTask}
                onBuild={onBuildTask}
                onDelete={onDeleteTask}
              />
            );
          })}
        </div>
        {tasks.length === 0 && hasSnapshot && (
          <div
            data-testid="kanban-column-empty"
            className={`flex h-20 items-center justify-center rounded-lg border border-dashed text-xs transition-colors ${
              isOver
                ? "border-primary/60 bg-primary/5 text-primary"
                : "border-border/60 text-muted-foreground"
            }`}
          >
            Drop tasks here
          </div>
        )}
      </div>
    </div>
  );
}

function setupIsHeld(environment: Environment | undefined): boolean {
  return (
    environment?.setupPhase === "failed" &&
    environment.setupApprovalRequired === true &&
    !environment.setupOverride
  );
}

export function KanbanBoard({ projectId }: KanbanBoardProps) {
  // The board's node: a launched run opens in its pane layout (plan item 4007).
  const launchScope = useScopesWithCommandFallback().scope;
  const tasks = useKanbanStore((s) => s.tasks);
  const pendingTasks = useKanbanStore((s) => s.pendingTasks);
  const loadTasks = useKanbanStore((s) => s.loadTasks);
  const taskLoadFailed = useKanbanStore(
    (s) => s.currentProjectId === projectId && s.taskLoadResult === "failed",
  );
  // Cards from the last visit, shown until the read replaces them; after a
  // failed read they may be out of date.
  const showingCachedTasks = useKanbanStore(
    (s) => s.currentProjectId === projectId && s.tasksSource === "cache",
  );
  // Nothing to show yet: the columns show placeholders rather than claiming
  // to be empty. A failed read ends the wait and says so.
  const hasSnapshot = useKanbanStore(
    (s) => s.currentProjectId === projectId && s.tasksSource !== "none",
  );
  const moveTask = useKanbanStore((s) => s.moveTask);
  const clearTaskBuildStatus = useKanbanStore((s) => s.clearTaskBuildStatus);
  const deleteTask = useKanbanStore((s) => s.deleteTask);
  const screenTab = useUIStore((s) => s.projectBoardTab);
  const setScreenTab = useUIStore((s) => s.setProjectBoardTab);

  const buildPhaseRecord = useBuildPipelineStore(
    useShallow((s) => {
      const record: Record<string, BuildPhase> = {};
      for (const pipeline of s.pipelines.values()) {
        if (pipeline.projectId === projectId) {
          record[pipeline.taskId] = pipeline.phase;
        }
      }
      return record;
    }),
  );

  // A task links to its environment directly once the build has created one;
  // before that the pipeline is the only place the id exists.
  const pipelineEnvironmentRecord = useBuildPipelineStore(
    useShallow((s) => {
      const record: Record<string, string> = {};
      for (const pipeline of s.pipelines.values()) {
        if (pipeline.projectId === projectId && pipeline.environmentId) {
          record[pipeline.taskId] = pipeline.environmentId;
        }
      }
      return record;
    }),
  );

  const environmentRecord = useEnvironmentStore(
    useShallow((s) => {
      const record: Record<string, Environment> = {};
      for (const environment of s.environments) {
        if (environment.projectId === projectId) {
          record[environment.id] = environment;
        }
      }
      return record;
    }),
  );

  const buildStarts = useKanbanStore((s) => s.buildStarts);
  const failedBuildStartTaskIds = useMemo(
    () =>
      new Set(
        Array.from(buildStarts)
          .filter(([, start]) => start.status === "failed")
          .map(([taskId]) => taskId),
      ),
    [buildStarts],
  );

  const buildPhaseByTaskId = useMemo(
    () => new Map(Object.entries(buildPhaseRecord)),
    [buildPhaseRecord],
  );

  // Load tasks from backend when project changes
  useEffect(() => {
    void loadTasks(projectId);
  }, [projectId, loadTasks]);

  const [selectedTask, setSelectedTask] = useState<KanbanTask | null>(null);
  // "Run graph…" on a card: the ticket becomes the graph's input (item 214).
  const [runGraphTask, setRunGraphTask] = useState<KanbanTask | null>(null);
  // Graphs are experimental: a card offers Run graph… only while they are on.
  const graphsEnabled = useConfigStore((s) => s.config.global.experimentalGraphs === true);
  // Read when a run launches, not subscribed: the board need not re-render on
  // every field change of every environment of the node.
  const environmentScope = useNodeScope();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  // A card's right-click Build… and Delete…: the ticket each is acting on.
  const [buildTaskId, setBuildTaskId] = useState<string | null>(null);
  const closeBuildLauncher = useCallback(() => setBuildTaskId(null), []);
  // Stable, as every card handler is: cards are memoised (ui-performance 3002).
  const openBuildLauncher = useCallback((task: KanbanTask) => setBuildTaskId(task.id), []);
  const [taskToDelete, setTaskToDelete] = useState<KanbanTask | null>(null);

  const projectTasks = useMemo(
    () => [...tasks, ...pendingTasks].filter((t) => t.projectId === projectId),
    [tasks, pendingTasks, projectId],
  );
  const boardLoading = !hasSnapshot && !taskLoadFailed;
  // Any change to the board can move another machine's sync state (behind, in
  // sync); a dismissal changes only the conflict list, so it re-reads too.
  const [syncReads, setSyncReads] = useState(0);
  const syncRevision = useMemo(() => ({ projectTasks, syncReads }), [projectTasks, syncReads]);
  const ticketSync = useTicketSyncStatus(projectId, syncRevision);
  const leafSync = useTicketSyncLeafStatus(projectId, syncRevision);
  const nodeBackend = useScopeBackend();
  const syncedFromByControllerId = useMemo(
    () =>
      new Map((leafSync?.controllers ?? []).map((entry) => [entry.controllerId, entry.nodeName])),
    [leafSync],
  );
  const shareWith = leafSync?.controllers[0]?.nodeName;
  const ticketTitles = useMemo(
    () => new Map(projectTasks.map((task) => [task.id, task.title])),
    [projectTasks],
  );
  const shareTickets = useCallback(
    async (taskIds?: string[]) => {
      try {
        const { shared } = await nodeBackend.shareTicketsWithCommandNode(projectId, taskIds);
        if (shared > 0) {
          toast.success(
            `Shared ${shared} ticket${shared === 1 ? "" : "s"} with ${shareWith ?? "the command node"}.`,
          );
        }
        await loadTasks(projectId);
        setSyncReads((count) => count + 1);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Sharing tickets failed.");
      }
    },
    [nodeBackend, projectId, shareWith, loadTasks],
  );
  const dismissConflicts = useCallback(
    async (ids?: string[]) => {
      try {
        await nodeBackend.dismissTicketSyncConflicts(projectId, ids);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Dismissing conflicts failed.");
      }
      setSyncReads((count) => count + 1);
    },
    [nodeBackend, projectId],
  );

  const tasksByColumn = useMemo(() => {
    const grouped: Record<KanbanStatus, KanbanTask[]> = {
      backlog: [],
      "in-progress": [],
      review: [],
      done: [],
    };
    for (const task of projectTasks) {
      grouped[task.status].push(task);
    }
    // Sort by order within each column
    for (const key of Object.keys(grouped) as KanbanStatus[]) {
      grouped[key].sort((a, b) => a.order - b.order);
    }
    return grouped;
  }, [projectTasks]);

  const environmentByTaskId = useMemo(() => {
    const byTaskId = new Map<string, Environment>();
    for (const task of projectTasks) {
      const environmentId = task.environmentId ?? pipelineEnvironmentRecord[task.id];
      const environment = environmentId ? environmentRecord[environmentId] : undefined;
      if (environment) byTaskId.set(task.id, environment);
    }
    return byTaskId;
  }, [projectTasks, pipelineEnvironmentRecord, environmentRecord]);

  const activeTask = useMemo(
    () => (activeTaskId ? (projectTasks.find((t) => t.id === activeTaskId) ?? null) : null),
    [activeTaskId, projectTasks],
  );
  const activeEnvironment = activeTask ? environmentByTaskId.get(activeTask.id) : undefined;

  // Refresh selectedTask from store when dialog is open
  const currentSelectedTask = useMemo(() => {
    if (!selectedTask) return null;
    return tasks.find((t) => t.id === selectedTask.id) ?? null;
  }, [selectedTask, tasks]);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

  const handleDragStart = useCallback((event: DragStartEvent) => {
    setActiveTaskId(event.active.id as string);
  }, []);

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      setActiveTaskId(null);
      const { active, over } = event;
      if (!over) return;

      const taskId = active.id as string;
      const overId = over.id as string;

      // Dropped on a column
      const targetColumn = COLUMNS.find((c) => c.id === overId);
      if (targetColumn) {
        void moveTask(taskId, targetColumn.id);
      }
    },
    [moveTask],
  );

  const handleClickTask = useCallback((task: KanbanTask) => {
    setSelectedTask(task);
    setDialogOpen(true);
  }, []);

  const openTicket = useCallback(
    (ticketId: string) => {
      const task = projectTasks.find((candidate) => candidate.id === ticketId);
      if (task) handleClickTask(task);
    },
    [projectTasks, handleClickTask],
  );

  // A ticket opened from outside the board (a tracked ticket in Settings →
  // Self-improvement) is a request in the board's store. Follow the store, so a
  // request made while the board is mounted and one that waits for the board to
  // load the ticket are handled alike. Once the board has loaded and the ticket
  // is not on it (deleted, or on another board), the request is cleared and the
  // person is told, so a click never ends silently.
  const kanbanScopeStore = launchScope.store(kanbanStore);
  useEffect(() => {
    return kanbanScopeStore.subscribe((state) => {
      const resolution = resolveOpenTicketRequest(state, projectId);
      if (resolution.kind === "open") {
        state.clearOpenTicketRequest();
        handleClickTask(resolution.task);
      } else if (resolution.kind === "missing") {
        state.clearOpenTicketRequest();
        toast.error("That ticket is no longer on this board.");
      }
    });
  }, [kanbanScopeStore, projectId, handleClickTask]);

  const shareTask = useCallback((task: KanbanTask) => void shareTickets([task.id]), [shareTickets]);

  const handleClearTaskStatus = useCallback(
    (task: KanbanTask) => {
      void clearTaskBuildStatus(task.id);
    },
    [clearTaskBuildStatus],
  );

  return (
    <div className="flex flex-col h-full bg-background">
      <Tabs
        value={screenTab}
        onValueChange={(value) => setScreenTab(value as ProjectBoardTab)}
        className="min-h-0 flex-1 gap-0"
      >
        <TabsContent
          value="kanban"
          className="m-0 min-h-0 flex-1 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <TicketSyncStrip
            status={ticketSync}
            leafStatus={leafSync}
            ticketTitles={ticketTitles}
            onOpenTicket={openTicket}
            onDismissConflicts={dismissConflicts}
            onShareAll={() => shareTickets()}
          />
          {taskLoadFailed && (
            <div className="flex items-center justify-between gap-3 border-b px-4 py-2 text-sm">
              <p role="alert">
                {showingCachedTasks
                  ? "Could not load Kanban tickets. These are from your last visit and may be out of date."
                  : "Could not load Kanban tickets."}
              </p>
              <Button size="sm" variant="outline" onClick={() => void loadTasks(projectId)}>
                Retry
              </Button>
            </div>
          )}
          {/* Columns */}
          <div className="flex-1 snap-x snap-mandatory overflow-x-auto p-3 sm:p-6">
            <DndContext
              sensors={sensors}
              collisionDetection={pointerWithin}
              onDragStart={handleDragStart}
              onDragEnd={handleDragEnd}
            >
              <div
                className="flex h-full gap-3 sm:gap-4 [&>div]:snap-center"
                role={boardLoading ? "status" : undefined}
                aria-label={boardLoading ? "Loading tickets" : undefined}
                aria-busy={boardLoading || undefined}
              >
                {COLUMNS.map((column) => (
                  <DroppableColumn
                    key={column.id}
                    column={column}
                    tasks={tasksByColumn[column.id]}
                    loading={boardLoading}
                    hasSnapshot={hasSnapshot}
                    onClickTask={handleClickTask}
                    onAddTask={
                      column.id === "backlog" ? () => setCreateDialogOpen(true) : undefined
                    }
                    onClearTaskStatus={handleClearTaskStatus}
                    onRunGraph={graphsEnabled ? setRunGraphTask : undefined}
                    buildPhaseByTaskId={buildPhaseByTaskId}
                    environmentByTaskId={environmentByTaskId}
                    failedBuildStartTaskIds={failedBuildStartTaskIds}
                    syncedFromByControllerId={syncedFromByControllerId}
                    shareWith={leafSync?.unshared ? shareWith : undefined}
                    onShareTask={shareTask}
                    onBuildTask={openBuildLauncher}
                    onDeleteTask={setTaskToDelete}
                  />
                ))}
              </div>

              <DragOverlay>
                {activeTask && (
                  <KanbanCard
                    task={activeTask}
                    onClick={() => {}}
                    isDragOverlay
                    buildPhase={buildPhaseByTaskId.get(activeTask.id)}
                    environmentId={activeEnvironment?.id}
                    environmentName={activeEnvironment?.name}
                    environmentStatus={activeEnvironment?.status}
                    setupApprovalRequired={setupIsHeld(activeEnvironment)}
                  />
                )}
              </DragOverlay>
            </DndContext>
          </div>
        </TabsContent>

        <TabsContent
          value="github"
          className="m-0 min-h-0 flex-1 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <GitHubIssuesView projectId={projectId} />
        </TabsContent>

        <TabsContent
          value="linear"
          className="m-0 min-h-0 flex-1 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <LinearTicketsView projectId={projectId} />
        </TabsContent>

        <TabsContent
          value="features"
          className="m-0 h-full min-h-0 flex-1 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <FeaturesView projectId={projectId} />
        </TabsContent>

        <TabsContent
          value="pull-requests"
          className="m-0 h-full min-h-0 flex-1 overflow-hidden data-[state=active]:flex data-[state=active]:flex-col"
        >
          <ProjectPullRequestsView projectId={projectId} />
        </TabsContent>
      </Tabs>

      {/* Task Detail Dialog */}
      <KanbanTaskDialog
        task={currentSelectedTask}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        openedFrom={selectedTask?.status}
      />

      <GraphLaunchDialog
        open={runGraphTask !== null}
        onOpenChange={(open) => {
          if (!open) setRunGraphTask(null);
        }}
        projectId={projectId}
        ticketTaskId={runGraphTask?.id ?? null}
        onLaunched={(result) =>
          openLaunchedGraphRun({
            result,
            scope: launchScope,
            ...(result.environmentId
              ? {
                  environmentName: environmentScope
                    .store(environmentStore)
                    .getState()
                    .environments.find((environment) => environment.id === result.environmentId)
                    ?.name,
                }
              : {}),
          })
        }
      />

      <KanbanCardBuildLauncher
        projectId={projectId}
        taskId={buildTaskId}
        onClose={closeBuildLauncher}
      />

      <KanbanCardDeleteConfirm
        task={taskToDelete}
        buildRunning={
          taskToDelete ? isKanbanBuildRunning(buildPhaseByTaskId.get(taskToDelete.id)) : false
        }
        onCancel={() => setTaskToDelete(null)}
        onConfirm={(task) => {
          setTaskToDelete(null);
          if (selectedTask?.id === task.id) setDialogOpen(false);
          void deleteTask(task.id);
        }}
      />

      {/* Create Task Dialog */}
      <KanbanTaskDialog
        task={null}
        open={createDialogOpen}
        onOpenChange={setCreateDialogOpen}
        createForProjectId={projectId}
      />
    </div>
  );
}
