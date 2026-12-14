import { useState, useMemo, useCallback, useEffect, useRef, type ReactNode } from "react";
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
import { PageHeader } from "@/components/ui/page-header";
import { Picker } from "@/components/ui/picker";
import { TicketList, TicketListError } from "@/components/tickets/TicketList";
import { TicketStatus, ticketStatuses } from "@/components/tickets/TicketStatus";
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

const COLUMNS = (["backlog", "in-progress", "review", "done"] as const).map((id) => ({
  id,
  label: ticketStatuses[id].label,
}));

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

// Own the selection with the scroll port. Returning to the tab mounts both at Backlog.
function BoardColumns({ boardLoading, children }: { boardLoading: boolean; children: ReactNode }) {
  const columnsRef = useRef<HTMLDivElement>(null);
  const [visibleColumn, setVisibleColumn] = useState<KanbanStatus>("backlog");
  return (
    <>
      <div className="border-b border-border px-4 py-2 @2xl:hidden">
        <PageHeader
          size="section"
          title="Kanban"
          actions={
            <Picker
              label="Jump to column"
              value={visibleColumn}
              options={COLUMNS.map(({ id, label }) => ({
                value: id,
                label: label + " column",
              }))}
              onChange={(id) => {
                const index = COLUMNS.findIndex((column) => column.id === id);
                columnsRef.current?.children[index]?.scrollIntoView({
                  inline: "center",
                  block: "nearest",
                });
              }}
            />
          }
        />
      </div>
      {/* In a compact pane exactly one column fills the scroll port. Track swipes too. */}
      <div
        className="flex-1 snap-x snap-mandatory overflow-x-auto p-3 @2xl:p-6"
        onScroll={({ currentTarget }) => {
          const range = currentTarget.scrollWidth - currentTarget.clientWidth;
          if (range <= 0) setVisibleColumn("backlog");
          else
            setVisibleColumn(
              COLUMNS[Math.round((currentTarget.scrollLeft / range) * (COLUMNS.length - 1))]?.id ??
                "backlog",
            );
        }}
      >
        <div
          ref={columnsRef}
          className="flex h-full gap-3 @2xl:gap-4 [&>div]:snap-center"
          role={boardLoading ? "status" : undefined}
          aria-label={boardLoading ? "Loading tickets" : undefined}
          aria-busy={boardLoading || undefined}
        >
          {children}
        </div>
      </div>
    </>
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
      className="flex h-full w-full min-w-0 shrink-0 flex-col sm:w-[320px] @max-2xl:w-full @5xl:flex-1"
    >
      <div className="mb-2 border-b border-border px-1 pb-2">
        <PageHeader
          size="section"
          title={<TicketStatus status={column.id} heading />}
          count={
            loading ? <Skeleton className="h-3 w-3" /> : hasSnapshot ? tasks.length : undefined
          }
          actions={
            onAddTask && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Add task to ${column.label}`}
                className="ml-auto h-6 w-6 text-muted-foreground hover:text-foreground"
                onClick={onAddTask}
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            )
          }
        />
      </div>

      {/* Column Body */}
      <div
        className={`min-h-0 flex-1 overflow-y-auto rounded-lg p-1 transition-colors ${
          isOver ? "bg-accent/20" : "bg-transparent"
        }`}
      >
        <TicketList
          label={column.label + " tickets"}
          items={tasks}
          cards
          loading={loading}
          skeletonCount={SKELETON_CARDS[column.id]}
          empty={
            hasSnapshot && (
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
            )
          }
          renderItem={(task) => {
            // Not yet created: shown, but not clickable, draggable or linkable.
            if (isPendingTicketId(task.id)) return <KanbanPendingCard task={task} />;
            const buildPhase = buildPhaseByTaskId.get(task.id);
            const environment = environmentByTaskId.get(task.id);
            return (
              <KanbanCard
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
          }}
        />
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
  // A ticket's Build and Delete actions: the ticket each is acting on.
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
    <div className="@container flex flex-col h-full bg-background">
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
            <TicketListError
              message={
                showingCachedTasks
                  ? "Could not load Kanban tickets. These are from your last visit and may be out of date."
                  : "Could not load Kanban tickets."
              }
              onRetry={() => void loadTasks(projectId)}
            />
          )}
          <DndContext
            sensors={sensors}
            collisionDetection={pointerWithin}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
          >
            <BoardColumns boardLoading={boardLoading}>
              {COLUMNS.map((column) => (
                <DroppableColumn
                  key={column.id}
                  column={column}
                  tasks={tasksByColumn[column.id]}
                  loading={boardLoading}
                  hasSnapshot={hasSnapshot}
                  onClickTask={handleClickTask}
                  onAddTask={column.id === "backlog" ? () => setCreateDialogOpen(true) : undefined}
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
            </BoardColumns>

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
          <FeaturesView projectId={projectId} onOpenTicket={handleClickTask} />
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
