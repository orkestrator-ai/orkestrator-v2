import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { sha256Hex } from "@orkestrator/protocol/graphs/sha256";
import { toast } from "sonner";
import * as backend from "@/lib/backend";
import type {
  KanbanTask,
  KanbanStatus,
  KanbanComment,
  KanbanImage,
  ProjectNotes,
} from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createKanbanApi } from "@/lib/backend/kanban";
import {
  UNKNOWN_LIST_REVISION,
  type ListRevisionKnowledge,
} from "@/lib/backend/projects-environments";
import { ticketUpdatedAt } from "@orkestrator/protocol/ticket-sync";
import { createWorkflowsApi } from "@/lib/backend/workflows";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import { scopedStoreHook } from "@/lib/node-scope/scoped-store";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { createLogger, formatLogError } from "@/lib/logger";
import { DEFAULT_TICKET_KIND, parseTicketMarkdown } from "@orkestrator/protocol/ticket-sections";

const log = createLogger("web.kanban");

export type { KanbanTask, KanbanStatus, KanbanComment, KanbanImage, ProjectNotes };

function showHeldTicketMove(): void {
  toast.info("This ticket is still being built", {
    description: "Its column follows the build until the build ends.",
  });
}

function wasRestoredByRemoteBuild(previous: KanbanTask, current: KanbanTask) {
  const revision = current.sync?.rejectedStatusRevision;
  return revision !== undefined && previous.sync?.revs.status === revision;
}

/**
 * Find the kanban task ID associated with an environment of `scope`'s node.
 * Checks the kanban store first, then falls back to the build pipeline store.
 * Returns the task (if found in kanban store) and the task ID.
 */
export function findTaskForEnvironment(
  environmentId: string,
  scope: NodeScope,
): {
  task: KanbanTask | undefined;
  taskId: string | undefined;
} {
  const kanbanState = scope.store(kanbanStore).getState();
  const task = kanbanState.tasks.find((t) => t.environmentId === environmentId);
  if (task) return { task, taskId: task.id };
  const pipeline = Array.from(scope.store(buildPipelineStore).getState().pipelines.values()).find(
    (p) =>
      p.environmentId === environmentId && (p.source === undefined || p.source.type === "kanban"),
  );
  return { task: undefined, taskId: pipeline?.taskId };
}

/**
 * A build this window started from a ticket and has not yet heard back about.
 * The launch runs in the background so the board stays usable while the
 * environment is created; `failed` keeps the reason until the next start, a
 * Clear status or the ticket's deletion.
 */
export type KanbanBuildStart =
  { status: "starting"; startedAt: string } | { status: "failed"; error: string; failedAt: string };

/** Bound on remembered build starts; the oldest is dropped first. */
export const MAX_KANBAN_BUILD_STARTS = 256;

/**
 * Boards remembered for a quick return, the open one included. Leaving a
 * board keeps its last cards; the least recently opened is dropped first.
 */
export const MAX_CACHED_KANBAN_BOARDS = 4;

/** How long a node that refused the one-ticket read gets board reads only. */
export const TICKET_READ_RETRY_MS = 10 * 60_000;

const PENDING_TICKET_PREFIX = "pending-ticket:";
const PENDING_COMMENT_PREFIX = "pending-comment:";

/**
 * Whether `id` names a ticket shown before the backend has created it. The
 * backend assigns ticket ids: such an id must never reach a backend call, a
 * link or a drag.
 */
export function isPendingTicketId(id: string): boolean {
  return id.startsWith(PENDING_TICKET_PREFIX);
}

/** Whether `id` names a comment shown before the backend has saved it. */
export function isPendingCommentId(id: string): boolean {
  return id.startsWith(PENDING_COMMENT_PREFIX);
}

function temporaryId(prefix: string): string {
  return `${prefix}${crypto.randomUUID()}`;
}

// Match the ID the backend derives from add_kanban_task's requestId. A
// resource refresh can observe that ticket before the mutation reply arrives.
export function kanbanCreateResultId(projectId: string, requestId: string): string {
  const hex = sha256Hex(`ticket:${projectId}\0${requestId}`);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Where the open board's cards came from: nothing yet, the board's cards from
 * the last visit (possibly stale until the read answers), or a read.
 */
export type KanbanTasksSource = "none" | "cache" | "backend";

export interface KanbanState {
  tasks: KanbanTask[];
  /** Unsaved cards for board presentation only. */
  pendingTasks: KanbanTask[];
  /** Background build starts by ticket id, for this window only (never persisted). */
  buildStarts: Map<string, KanbanBuildStart>;
  isLoading: boolean;
  currentProjectId: string | null;
  taskLoadResult: "loaded" | "failed" | null;
  /** Where `tasks` came from for `currentProjectId`. */
  tasksSource: KanbanTasksSource;
  notes: string;
  notesRevision: number;
  /** Versions of the notes set aside for the user to choose from. */
  notesUndecided: number;
  notesLoading: boolean;
  /** A successful snapshot exists for currentNotesProjectId, even during refresh. */
  notesLoaded: boolean;
  /** Why the last notes load failed, including background refresh failures. */
  notesError: string | null;
  currentNotesProjectId: string | null;
  /**
   * A ticket something outside the board (Settings → Self-improvement) asked
   * to open. The board opens it once it is mounted and has loaded the ticket,
   * then clears the request, so the board need not be on screen when it is set.
   */
  openTicketRequest: { projectId: string; ticketId: string } | null;

  requestOpenTicket: (projectId: string, ticketId: string) => void;
  clearOpenTicketRequest: () => void;

  /** Records the ticket's build start as in flight or failed, or forgets it (`null`). */
  setBuildStart: (taskId: string, start: KanbanBuildStart | null) => void;

  // Task actions
  loadTasks: (projectId: string) => Promise<void>;
  /**
   * Re-reads one ticket of the open, loaded board after a change named it
   * (PL-3) and updates, adds or removes that card alone. Reads the whole
   * board instead when the board is not loaded and settled, when the read
   * fails, or when the node predates the one-ticket read.
   */
  refreshTask: (projectId: string, taskId: string) => Promise<boolean>;
  /**
   * Shows the ticket at once under a temporary id, then replaces it with the
   * backend's record. Resolves to the backend's id, or undefined (after a
   * toast, with the card removed) when creating failed.
   */
  addTask: (projectId: string, title: string, description: string) => Promise<string | undefined>;
  updateTask: (
    taskId: string,
    updates: Partial<
      Pick<
        KanbanTask,
        | "title"
        | "description"
        | "acceptanceCriteria"
        | "status"
        | "environmentId"
        | "buildPipelineId"
        | "prUrl"
        | "prState"
        | "prMergeCommented"
      >
    >,
  ) => Promise<boolean>;
  /** Save an edit of the ticket's title, priority, kind and markdown. Resolves false when it failed. */
  updateTaskContent: (
    taskId: string,
    content: Parameters<typeof backend.updateKanbanTaskContent>[1],
  ) => Promise<boolean>;
  clearTaskBuildStatus: (taskId: string) => Promise<void>;
  pendingBuildStatusClear: (taskId: string) => Promise<void> | undefined;
  deleteTask: (taskId: string) => Promise<void>;
  moveTask: (taskId: string, newStatus: KanbanStatus) => Promise<void>;
  /** Appends the comment at once; resolves false (after a toast, comment removed) on failure. */
  addComment: (taskId: string, text: string) => Promise<boolean>;
  deleteComment: (taskId: string, commentId: string) => Promise<void>;
  addImage: (taskId: string, filename: string, data: string) => Promise<boolean>;
  deleteImage: (taskId: string, imageId: string) => Promise<void>;

  // Notes actions
  loadNotes: (projectId: string) => Promise<void>;
  saveNotes: (
    projectId: string,
    content: string,
    expectedRevision: number,
  ) => Promise<number | null>;
}

/**
 * `scope`'s Kanban commands: the suites' mocked `@/lib/backend` named exports
 * on the app's command scope, otherwise the scope's own node.
 */
function kanbanApi(scope: NodeScope) {
  return {
    ...backendApiForScope(scope, createKanbanApi, {
      getKanbanTasks: backend.getKanbanTasks,
      getKanbanBoard: backend.getKanbanBoard,
      getKanbanTask: backend.getKanbanTask,
      addKanbanTask: backend.addKanbanTask,
      updateKanbanTask: backend.updateKanbanTask,
      updateKanbanTaskContent: backend.updateKanbanTaskContent,
      deleteKanbanTask: backend.deleteKanbanTask,
      addKanbanComment: backend.addKanbanComment,
      deleteKanbanComment: backend.deleteKanbanComment,
      addKanbanImage: backend.addKanbanImage,
      deleteKanbanImage: backend.deleteKanbanImage,
      getProjectNotes: backend.getProjectNotes,
      saveProjectNotes: backend.saveProjectNotes,
    }),
    ...backendApiForScope(scope, createWorkflowsApi, {
      clearTaskBuildStatus: backend.clearTaskBuildStatus,
    }),
  };
}

/**
 * The open project's Kanban board and notes, per node: tickets belong to the
 * node that holds the project (plan item 3011).
 */
/**
 * A board read's rows, keeping a whole ticket the store already holds in place
 * of its body-free row while the ticket is unchanged (the same `updatedAt` and
 * sync sequence): an open ticket keeps its body through a board read
 * (network-bytes 2002).
 */
function keepHeldBodies(rows: KanbanTask[], held: readonly KanbanTask[]): KanbanTask[] {
  if (!rows.some((row) => row.bodyOmitted)) return rows;
  const whole = new Map(
    held.filter((task) => !task.bodyOmitted).map((task) => [task.id, task] as const),
  );
  if (whole.size === 0) return rows;
  return rows.map((row) => {
    const task = row.bodyOmitted ? whole.get(row.id) : undefined;
    return task &&
      ticketUpdatedAt(task) === ticketUpdatedAt(row) &&
      (task.sync?.seq ?? 0) === (row.sync?.seq ?? 0) &&
      task.ticketNumber === row.ticketNumber &&
      task.status === row.status &&
      task.order === row.order
      ? task
      : row;
  });
}

/**
 * How many comments a card shows: a body-free row carries the count apart
 * from its (empty) comments, plus any the store is still adding.
 */
export function kanbanCommentCount(task: KanbanTask): number {
  return task.bodyOmitted ? (task.commentCount ?? 0) + task.comments.length : task.comments.length;
}

export const kanbanStore = defineScopedStore<KanbanState>("kanban", (scope) => (set, get) => {
  /** Read per call, so a suite's module mock installed later is seen. */
  const api = () => kanbanApi(scope);
  // Keep one candidate per visible ticket until a later status revision
  // settles it. Other viewers of the board did not attempt this move.
  const requestedStatusRevisions = new Map<string, number>();
  const clearingBuildStatuses = new Map<string, Promise<void>>();
  // Setting a version aside or settling it changes the notes' `undecided`
  // without a new revision, so answers with the same revision are ordered by
  // when they were asked for.
  let notesRequests = 0;
  let notesReads = 0;
  let shownNotesRequest = 0;
  const showNotes = (request: number, note: Partial<ProjectNotes>): void => {
    const revision = note.revision ?? 0;
    const shown = get().notesRevision;
    if (revision < shown || (revision === shown && request < shownNotesRequest)) return;
    shownNotesRequest = request;
    set({
      notes: note.content ?? "",
      notesRevision: revision,
      notesUndecided: note.undecided ?? 0,
    });
  };
  type BoardSnapshot = {
    tasks: KanbanTask[];
    complete: boolean;
    read: object | null;
    writes: number;
    /**
     * The Kanban store revision `tasks` were read at, while nothing has
     * changed them since: the next read names it and an unchanged store
     * answers without rows (network-bytes 2002).
     */
    known?: ListRevisionKnowledge | null;
  };
  // Least recently opened first, with a slot for the current board even
  // before its first read. An evicted board's response cannot reinsert it.
  const boards = new Map<string, BoardSnapshot>();
  const pendingDeletes = new Set<string>();
  const pendingComments = new Map<string, KanbanComment[]>();
  const pendingCreates = new Map<string, { card: KanbanTask; resultId: string }>();

  const withPendingEdits = (tasks: readonly KanbanTask[]): KanbanTask[] =>
    tasks
      .filter((task) => !pendingDeletes.has(task.id))
      .map((task) => {
        const comments = pendingComments.get(task.id);
        return comments?.length ? { ...task, comments: [...task.comments, ...comments] } : task;
      });

  const projection = (projectId: string, tasks: KanbanTask[]) => {
    const saved = new Set(tasks.map((task) => task.id));
    return {
      tasks: withPendingEdits(tasks),
      pendingTasks: Array.from(pendingCreates.values())
        .filter(({ card, resultId }) => card.projectId === projectId && !saved.has(resultId))
        .map(({ card }) => card),
    };
  };

  const publish = (projectId: string) => {
    const state = get();
    if (state.currentProjectId === projectId || state.currentProjectId === null) {
      set(projection(projectId, boards.get(projectId)?.tasks ?? state.tasks));
    }
  };

  // Until when the node is taken not to know `get_kanban_task` (an older
  // backend refused it): changes read the board, as before, without asking
  // again. It is asked again after a while, since the node may be upgraded.
  let ticketReadUnsupportedUntil = 0;

  /**
   * `create` adds a missing ticket and leaves a present one; `update` replaces
   * a present one; `upsert` does either (a one-ticket read). A record older
   * than the card (a lower sync sequence) never replaces it.
   */
  const applyTicket = (
    projectId: string,
    taskId: string,
    updated: KanbanTask | null,
    mode: "update" | "create" | "upsert" = "update",
  ) => {
    const apply = (tasks: KanbanTask[]) => {
      const prior = tasks.find((task) => task.id === taskId);
      if (!updated) return tasks.filter((task) => task.id !== taskId);
      if (!prior) return mode === "update" ? tasks : [...tasks, updated];
      if (mode === "create") return tasks;
      if ((prior.sync?.seq ?? 0) > (updated.sync?.seq ?? 0)) return tasks;
      return tasks.map((task) => (task.id === taskId ? updated : task));
    };
    const board = boards.get(projectId);
    if (board) {
      const next = apply(board.tasks);
      if (next !== board.tasks) {
        board.tasks = next;
        board.writes += 1;
        board.known = null;
      }
      publish(projectId);
    } else if (get().currentProjectId === null || get().currentProjectId === projectId) {
      set(projection(projectId, apply(get().tasks)));
    }
  };

  // Some callers open a ticket without a board read. Capture its saved form
  // before applying an overlay so rollback works in that path as well.
  const ensureTicketSnapshot = (task: KanbanTask) => {
    if (boards.has(task.projectId)) return;
    rememberBoard(task.projectId, {
      tasks: get().tasks.filter((record) => record.projectId === task.projectId),
      complete: false,
      read: null,
      writes: 0,
    });
  };

  // A status move this window asked for is settled once a record shows a
  // later status revision, or the ticket is gone; a rejected one says so.
  const settleStatusRequests = (
    ids: Iterable<string>,
    current: (id: string) => KanbanTask | undefined,
  ) => {
    let restored = false;
    for (const id of ids) {
      const revision = requestedStatusRevisions.get(id);
      if (revision === undefined) continue;
      const task = current(id);
      if (!task || (task.sync?.revs.status ?? 0) > revision) {
        requestedStatusRevisions.delete(id);
        restored ||= task?.sync?.rejectedStatusRevision === revision;
      }
    }
    if (restored) showHeldTicketMove();
  };

  const rememberBoard = (
    projectId: string,
    board: BoardSnapshot,
    current = get().currentProjectId,
  ) => {
    boards.delete(projectId);
    boards.set(projectId, board);
    if (boards.size > MAX_CACHED_KANBAN_BOARDS) {
      const oldest = Array.from(boards.keys()).find((id) => id !== current);
      if (oldest !== undefined) boards.delete(oldest);
    }
  };

  return {
    tasks: [],
    pendingTasks: [],
    buildStarts: new Map(),
    isLoading: false,
    currentProjectId: null,
    taskLoadResult: null,
    tasksSource: "none",
    notes: "",
    notesRevision: 0,
    notesUndecided: 0,
    notesLoading: false,
    notesLoaded: false,
    notesError: null,
    currentNotesProjectId: null,
    openTicketRequest: null,

    requestOpenTicket: (projectId, ticketId) => set({ openTicketRequest: { projectId, ticketId } }),
    clearOpenTicketRequest: () => set({ openTicketRequest: null }),

    setBuildStart: (taskId, start) =>
      set((state) => {
        if (!start && !state.buildStarts.has(taskId)) return state;
        const buildStarts = new Map(state.buildStarts);
        buildStarts.delete(taskId);
        if (start) buildStarts.set(taskId, start);
        while (buildStarts.size > MAX_KANBAN_BUILD_STARTS) {
          const oldest = buildStarts.keys().next().value;
          if (oldest === undefined) break;
          buildStarts.delete(oldest);
        }
        return { buildStarts };
      }),

    loadTasks: async (projectId) => {
      const previous = get();
      const switching = previous.currentProjectId !== projectId;
      if (switching) requestedStatusRevisions.clear();
      const board = boards.get(projectId) ?? {
        tasks: previous.tasks.filter((task) => task.projectId === projectId),
        complete: false,
        read: null,
        writes: 0,
      };
      // The new board is most recent, including when it has no snapshot yet.
      const read = {};
      board.read = read;
      const writes = board.writes;
      rememberBoard(projectId, board, projectId);
      set({
        isLoading: true,
        currentProjectId: projectId,
        taskLoadResult: null,
        ...(switching
          ? {
              ...projection(projectId, board.tasks),
              tasksSource: board.complete ? "cache" : "none",
            }
          : {}),
      });
      const isLatest = () => boards.get(projectId) === board && board.read === read;
      try {
        const known = board.complete ? board.known : null;
        const answer = await api().getKanbanBoard(projectId, known ?? UNKNOWN_LIST_REVISION);
        if (!isLatest()) return;
        // Unchanged: the rows held are the rows the store holds.
        const tasks =
          answer.status === "unchanged" ? board.tasks : keepHeldBodies(answer.rows, board.tasks);
        const active = get().currentProjectId === projectId;
        // A read started before a saved mutation may still contain the old
        // ticket. Keep the settled snapshot and request a new read if visible.
        if (writes !== board.writes) {
          if (active) await get().loadTasks(projectId);
          return;
        }
        board.tasks = tasks.filter((task) => task.projectId === projectId);
        board.complete = true;
        board.known =
          answer.status === "unchanged"
            ? { generation: answer.generation, revision: answer.revision }
            : answer.knowledge;
        if (active) {
          if (requestedStatusRevisions.size > 0) {
            const byId = new Map(tasks.map((task) => [task.id, task]));
            settleStatusRequests(Array.from(requestedStatusRevisions.keys()), (id) => byId.get(id));
          }
          set({
            ...projection(projectId, board.tasks),
            isLoading: false,
            taskLoadResult: "loaded",
            tasksSource: "backend",
          });
        }
      } catch (error) {
        log.error("tasks.load-failed", { projectId, error: formatLogError(error) });
        if (isLatest() && get().currentProjectId === projectId) {
          set({ isLoading: false, taskLoadResult: "failed" });
        }
      }
    },

    refreshTask: async (projectId, taskId) => {
      const readTicket = async (retried: boolean): Promise<boolean> => {
        const board = boards.get(projectId);
        const state = get();
        if (state.currentProjectId !== projectId) return false;
        // Only a settled board read takes a one-ticket update; a board still
        // loading or failed reads the board, which this ticket is in.
        if (
          Date.now() < ticketReadUnsupportedUntil ||
          !board?.complete ||
          state.taskLoadResult !== "loaded"
        ) {
          await get().loadTasks(projectId);
          return false;
        }
        const read = board.read;
        const writes = board.writes;
        let ticket: KanbanTask | null;
        try {
          ticket = await api().getKanbanTask(projectId, taskId);
        } catch (error) {
          if (incompatibility(error, "get_kanban_task")?.code === "unknown-command") {
            ticketReadUnsupportedUntil = Date.now() + TICKET_READ_RETRY_MS;
          } else {
            log.warn("task.refresh-failed", { projectId, taskId, error: formatLogError(error) });
          }
          if (boards.get(projectId) !== board || get().currentProjectId !== projectId) return false;
          await get().loadTasks(projectId);
          return false;
        }
        // A board read started since this one: it was sent after the change
        // and holds this ticket too. A dropped board takes nothing.
        if (
          boards.get(projectId) !== board ||
          board.read !== read ||
          get().currentProjectId !== projectId
        ) {
          return false;
        }
        // A mutation answered meanwhile may hold a newer record than this
        // read: read the ticket once more, then fall back to the board.
        if (board.writes !== writes) {
          if (!retried) return readTicket(true);
          await get().loadTasks(projectId);
          return false;
        }
        const current = ticket?.projectId === projectId ? ticket : null;
        applyTicket(projectId, taskId, current, "upsert");
        if (get().currentProjectId === projectId) {
          settleStatusRequests([taskId], () => current ?? undefined);
        }
        return true;
      };
      return readTicket(false);
    },

    addTask: async (projectId, title, description) => {
      const requestId = crypto.randomUUID();
      const temporary = `${PENDING_TICKET_PREFIX}${requestId}`;
      const now = new Date().toISOString();
      const lastOrder = [...get().tasks, ...get().pendingTasks]
        .filter((task) => task.projectId === projectId && task.status === "backlog")
        .reduce((highest, task) => Math.max(highest, task.order), -1);
      const card: KanbanTask = {
        id: temporary,
        projectId,
        title,
        description,
        acceptanceCriteria: "",
        kind: DEFAULT_TICKET_KIND,
        sections: description ? parseTicketMarkdown(description) : {},
        status: "backlog",
        comments: [],
        images: [],
        createdAt: now,
        updatedAt: now,
        order: lastOrder + 1,
      };
      pendingCreates.set(temporary, { card, resultId: kanbanCreateResultId(projectId, requestId) });
      publish(projectId);
      try {
        const task = await api().addKanbanTask(projectId, title, description, requestId);
        pendingCreates.delete(temporary);
        applyTicket(projectId, task.id, task, "create");
        return task.id;
      } catch (error) {
        pendingCreates.delete(temporary);
        publish(projectId);
        log.error("task.add-failed", { projectId, error: formatLogError(error) });
        toast.error("Could not create ticket", {
          description: "What you typed is kept in the new-ticket form, so you can retry.",
        });
        return undefined;
      }
    },

    updateTask: async (taskId, updates) => {
      if (isPendingTicketId(taskId)) return false;
      try {
        const updated = await api().updateKanbanTask(
          taskId,
          updates.title,
          updates.description,
          updates.acceptanceCriteria,
          updates.status,
          updates.environmentId,
          updates.buildPipelineId,
          updates.prUrl,
          updates.prState,
          updates.prMergeCommented,
        );
        applyTicket(updated.projectId, taskId, updated);
        return true;
      } catch (error) {
        log.error("task.update-failed", { taskId, error: formatLogError(error) });
        toast.error("Could not save the ticket");
        return false;
      }
    },

    updateTaskContent: async (taskId, content) => {
      if (isPendingTicketId(taskId)) return false;
      try {
        const updated = await api().updateKanbanTaskContent(taskId, content);
        applyTicket(updated.projectId, taskId, updated);
        return true;
      } catch (error) {
        log.error("task.content-update-failed", { taskId, error: formatLogError(error) });
        toast.error("Could not save the ticket", {
          description: "Your edit is still in the editor, so you can retry.",
        });
        return false;
      }
    },

    pendingBuildStatusClear: (taskId) => clearingBuildStatuses.get(taskId),
    clearTaskBuildStatus: async (taskId) => {
      if (isPendingTicketId(taskId)) return;
      const start = get().buildStarts.get(taskId);
      if (start?.status === "starting") return;
      const pending = clearingBuildStatuses.get(taskId);
      if (pending) return pending;

      const clearing = async () => {
        try {
          const { task: updated } = await api().clearTaskBuildStatus(taskId);
          if (scope.disposed) return;
          // A launch reserved during this clear waits for it before calling the backend.
          scope.store(buildPipelineStore).getState().removePipelinesForTask(taskId);
          set((state) => {
            const buildStarts = new Map(state.buildStarts);
            if (buildStarts.get(taskId) === start) buildStarts.delete(taskId);
            return { buildStarts };
          });
          applyTicket(updated.projectId, taskId, updated);
        } catch (error) {
          log.error("task.build-status-clear-failed", { taskId, error: formatLogError(error) });
          toast.error("Could not clear build status", {
            description: "The task is still linked, so it is safe to retry.",
          });
        } finally {
          clearingBuildStatuses.delete(taskId);
        }
      };
      const result = Promise.resolve().then(clearing);
      clearingBuildStatuses.set(taskId, result);
      return result;
    },

    deleteTask: async (taskId) => {
      if (isPendingTicketId(taskId) || pendingDeletes.has(taskId)) return;
      const removed = get().tasks.find((task) => task.id === taskId);
      if (removed) ensureTicketSnapshot(removed);
      pendingDeletes.add(taskId);
      if (removed) publish(removed.projectId);
      try {
        await api().deleteKanbanTask(taskId);
        if (removed) applyTicket(removed.projectId, taskId, null);
        get().setBuildStart(taskId, null);
        pendingComments.delete(taskId);
      } catch (error) {
        log.error("task.delete-failed", { taskId, error: formatLogError(error) });
        toast.error("Could not delete ticket", {
          description: "The ticket is still on the board.",
        });
      } finally {
        pendingDeletes.delete(taskId);
        if (removed) publish(removed.projectId);
      }
    },

    moveTask: async (taskId, newStatus) => {
      if (isPendingTicketId(taskId)) return;
      const task = get().tasks.find((t) => t.id === taskId);
      if (!task || task.status === newStatus) return;

      // Optimistic update: immediately move the card in the UI
      const previousStatus = task.status;
      set((state) => ({
        tasks: state.tasks.map((t) => (t.id === taskId ? { ...t, status: newStatus } : t)),
      }));

      try {
        const updated = await api().updateKanbanTask(
          taskId,
          undefined,
          undefined,
          undefined,
          newStatus,
        );
        const current =
          boards.get(task.projectId)?.tasks.find((t) => t.id === taskId) ??
          get().tasks.find((t) => t.id === taskId);
        // The correction can arrive through the board refresh before the
        // mutation response. Keep the newer snapshot in that case.
        if (!current) return;
        const newer = (current.sync?.seq ?? 0) > (updated.sync?.seq ?? 0);
        if (!newer) {
          applyTicket(updated.projectId, taskId, updated);
        }
        const revision = updated.sync?.revs.status;
        if (updated.status !== newStatus || (newer && wasRestoredByRemoteBuild(updated, current))) {
          showHeldTicketMove();
        } else if (revision !== undefined && (current.sync?.revs.status ?? 0) <= revision) {
          requestedStatusRevisions.set(taskId, revision);
        }
      } catch (error) {
        log.error("task.move-failed", { taskId, error: formatLogError(error) });
        // Rollback on failure
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? { ...t, status: previousStatus } : t)),
        }));
      }
    },

    addComment: async (taskId, text) => {
      if (isPendingTicketId(taskId)) return false;
      const comment: KanbanComment = {
        id: temporaryId(PENDING_COMMENT_PREFIX),
        text,
        createdAt: new Date().toISOString(),
      };
      const task = get().tasks.find((record) => record.id === taskId);
      if (task) ensureTicketSnapshot(task);
      pendingComments.set(taskId, [...(pendingComments.get(taskId) ?? []), comment]);
      if (task) publish(task.projectId);
      const settle = () => {
        const remaining = (pendingComments.get(taskId) ?? []).filter((c) => c.id !== comment.id);
        if (remaining.length) pendingComments.set(taskId, remaining);
        else pendingComments.delete(taskId);
      };
      try {
        const updated = await api().addKanbanComment(taskId, text);
        settle();
        applyTicket(updated.projectId, taskId, updated);
        return true;
      } catch (error) {
        log.error("comment.add-failed", { taskId, error: formatLogError(error) });
        settle();
        if (task) publish(task.projectId);
        toast.error("Could not add comment", {
          description: "It is back in the comment box, so you can retry.",
        });
        return false;
      }
    },

    deleteComment: async (taskId, commentId) => {
      if (isPendingTicketId(taskId) || isPendingCommentId(commentId)) return;
      try {
        const updated = await api().deleteKanbanComment(taskId, commentId);
        applyTicket(updated.projectId, taskId, updated);
      } catch (error) {
        log.error("comment.delete-failed", { taskId, commentId, error: formatLogError(error) });
      }
    },

    addImage: async (taskId, filename, data) => {
      if (isPendingTicketId(taskId)) return false;
      try {
        const updated = await api().addKanbanImage(taskId, filename, data);
        applyTicket(updated.projectId, taskId, updated);
        return true;
      } catch (error) {
        log.error("image.add-failed", { taskId, error: formatLogError(error) });
        toast.error("Could not save the image");
        return false;
      }
    },

    deleteImage: async (taskId, imageId) => {
      if (isPendingTicketId(taskId)) return;
      try {
        const updated = await api().deleteKanbanImage(taskId, imageId);
        applyTicket(updated.projectId, taskId, updated);
      } catch (error) {
        log.error("image.delete-failed", { taskId, imageId, error: formatLogError(error) });
      }
    },

    loadNotes: async (projectId) => {
      // Refreshes retain the last successful snapshot and the live editor. Only
      // a project switch clears content and requires a new successful load.
      const sameProject = get().currentNotesProjectId === projectId;
      set({
        ...(!sameProject
          ? { notes: "", notesRevision: 0, notesUndecided: 0, notesLoaded: false }
          : {}),
        notesLoading: true,
        notesError: null,
        currentNotesProjectId: projectId,
      });
      const request = ++notesRequests;
      // A newer read of this project, or another project's, settles the state.
      const latest = () => get().currentNotesProjectId === projectId && request === notesReads;
      notesReads = request;
      try {
        const result = await api().getProjectNotes(projectId);
        if (get().currentNotesProjectId !== projectId) return;
        showNotes(request, result);
        set({ notesLoaded: true, ...(latest() ? { notesLoading: false, notesError: null } : {}) });
      } catch (error) {
        log.error("notes.load-failed", { projectId, error: formatLogError(error) });
        // Initial failures remain disabled; refresh failures retain the known
        // snapshot and draft while exposing the retry action.
        if (latest()) {
          set({
            notesLoading: false,
            notesError: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },

    saveNotes: async (projectId, content, expectedRevision) => {
      const request = ++notesRequests;
      try {
        const { note, conflict } = await api().saveProjectNotes(
          projectId,
          content,
          expectedRevision,
        );
        if (get().currentNotesProjectId === projectId) showNotes(request, note);
        return conflict ? null : (note.revision ?? 0);
      } catch (error) {
        log.error("notes.save-failed", { projectId, error: formatLogError(error) });
        throw error;
      }
    },
  };
});

/** Reads the nearest node scope's board; other code uses `scope.store(kanbanStore)`. */
export const useKanbanStore = scopedStoreHook(kanbanStore);
