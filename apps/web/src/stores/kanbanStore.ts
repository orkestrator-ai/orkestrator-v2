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

/**
 * Where the open board's cards came from: nothing yet, the board's cards from
 * the last visit (possibly stale until the read answers), or a read.
 */
export type KanbanTasksSource = "none" | "cache" | "backend";

export interface KanbanState {
  tasks: KanbanTask[];
  /** Background build starts by ticket id, for this window only (never persisted). */
  buildStarts: Map<string, KanbanBuildStart>;
  isLoading: boolean;
  currentProjectId: string | null;
  taskLoadResult: "loaded" | "failed" | null;
  /** Where `tasks` came from for `currentProjectId`. */
  tasksSource: KanbanTasksSource;
  notes: string;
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
  ) => Promise<void>;
  /** Save an edit of the ticket's title, kind and markdown. Resolves false when it failed. */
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
  addImage: (taskId: string, filename: string, data: string) => Promise<void>;
  deleteImage: (taskId: string, imageId: string) => Promise<void>;

  // Notes actions
  loadNotes: (projectId: string) => Promise<void>;
  saveNotes: (projectId: string, content: string) => Promise<void>;
}

/**
 * `scope`'s Kanban commands: the suites' mocked `@/lib/backend` named exports
 * on the app's command scope, otherwise the scope's own node.
 */
function kanbanApi(scope: NodeScope) {
  return {
    ...backendApiForScope(scope, createKanbanApi, {
      getKanbanTasks: backend.getKanbanTasks,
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
export const kanbanStore = defineScopedStore<KanbanState>("kanban", (scope) => (set, get) => {
  /** Read per call, so a suite's module mock installed later is seen. */
  const api = () => kanbanApi(scope);
  // Keep one candidate per visible ticket until a later status revision
  // settles it. Other viewers of the board did not attempt this move.
  const requestedStatusRevisions = new Map<string, number>();
  const clearingBuildStatuses = new Map<string, Promise<void>>();
  let taskLoadSequence = 0;
  /**
   * The last cards of recently opened boards, least recently opened first
   * (`MAX_CACHED_KANBAN_BOARDS`). The open board's entry is refreshed when
   * the user leaves it.
   */
  const cachedBoards = new Map<string, KanbanTask[]>();
  /** Advances whenever `tasks` changes to another project's board. */
  let boardGeneration = 0;
  /** Tickets removed on screen whose delete has not answered yet. */
  const pendingDeletes = new Set<string>();
  /** Comments shown on screen whose save has not answered yet, by ticket. */
  const pendingComments = new Map<string, KanbanComment[]>();

  const rememberBoard = (projectId: string, tasks: readonly KanbanTask[]) => {
    cachedBoards.delete(projectId);
    cachedBoards.set(
      projectId,
      tasks.filter((task) => task.projectId === projectId && !isPendingTicketId(task.id)),
    );
    while (cachedBoards.size > MAX_CACHED_KANBAN_BOARDS) {
      const oldest = cachedBoards.keys().next().value;
      if (oldest === undefined) break;
      cachedBoards.delete(oldest);
    }
  };

  /** A read's tickets with this window's unanswered edits laid over them. */
  const withPendingEdits = (tasks: readonly KanbanTask[]): KanbanTask[] =>
    tasks
      .filter((task) => !pendingDeletes.has(task.id))
      .map((task) => {
        const comments = pendingComments.get(task.id);
        if (!comments?.length) return task;
        const saved = new Set(task.comments.map((comment) => comment.id));
        const unsaved = comments.filter((comment) => !saved.has(comment.id));
        return unsaved.length ? { ...task, comments: [...task.comments, ...unsaved] } : task;
      });

  return {
    tasks: [],
    buildStarts: new Map(),
    isLoading: false,
    currentProjectId: null,
    taskLoadResult: null,
    tasksSource: "none",
    notes: "",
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
      const sequence = ++taskLoadSequence;
      const previous = get();
      if (previous.currentProjectId !== projectId) {
        requestedStatusRevisions.clear();
        // Keep the board being left, and show this one's last cards (if any)
        // until the read below replaces them.
        if (previous.currentProjectId !== null && previous.tasksSource !== "none") {
          rememberBoard(previous.currentProjectId, previous.tasks);
        }
        boardGeneration += 1;
        const cached = cachedBoards.get(projectId);
        if (cached) rememberBoard(projectId, cached);
        // Without a cached board the previous cards stay until the read
        // answers; the board shows only this project's, so it shows none.
        set({
          isLoading: true,
          currentProjectId: projectId,
          taskLoadResult: null,
          ...(cached ? { tasks: cached } : {}),
          tasksSource: cached ? "cache" : "none",
        });
      } else {
        set({ isLoading: true, taskLoadResult: null });
      }
      try {
        const tasks = await api().getKanbanTasks(projectId);
        // A newer load supersedes this one, even for the same project.
        if (sequence !== taskLoadSequence) {
          // An answer for a board the user has left refreshes only its cache.
          if (get().currentProjectId !== projectId && cachedBoards.has(projectId)) {
            cachedBoards.set(projectId, tasks);
          }
        } else {
          if (requestedStatusRevisions.size > 0) {
            const byId = new Map(tasks.map((task) => [task.id, task]));
            let restored = false;
            for (const [id, revision] of Array.from(requestedStatusRevisions)) {
              const current = byId.get(id);
              if (!current || (current.sync?.revs.status ?? 0) > revision) {
                requestedStatusRevisions.delete(id);
                restored ||= current?.sync?.rejectedStatusRevision === revision;
              }
            }
            if (restored) showHeldTicketMove();
          }
          // Tickets still being created stay on the board until they answer.
          const creating = get().tasks.filter(
            (task) => isPendingTicketId(task.id) && task.projectId === projectId,
          );
          set({
            tasks: [...withPendingEdits(tasks), ...creating],
            isLoading: false,
            taskLoadResult: "loaded",
            tasksSource: "backend",
          });
        }
      } catch (error) {
        log.error("tasks.load-failed", { projectId, error: formatLogError(error) });
        if (sequence === taskLoadSequence) {
          set({ isLoading: false, taskLoadResult: "failed" });
        }
      }
    },

    addTask: async (projectId, title, description) => {
      const temporary = temporaryId(PENDING_TICKET_PREFIX);
      const generation = boardGeneration;
      const now = new Date().toISOString();
      set((state) => {
        const lastOrder = state.tasks
          .filter((task) => task.projectId === projectId && task.status === "backlog")
          .reduce((highest, task) => Math.max(highest, task.order), -1);
        const placeholder: KanbanTask = {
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
        return { tasks: [...state.tasks, placeholder] };
      });
      try {
        const task = await api().addKanbanTask(projectId, title, description);
        set((state) => {
          const shown = state.tasks.some((t) => t.id === temporary);
          const listed = state.tasks.some((t) => t.id === task.id);
          if (shown) {
            return {
              tasks: listed
                ? state.tasks.filter((t) => t.id !== temporary)
                : state.tasks.map((t) => (t.id === temporary ? task : t)),
            };
          }
          // The placeholder went with a board change; add the ticket only to
          // the board it was created on.
          return generation === boardGeneration && !listed
            ? { tasks: [...state.tasks, task] }
            : state;
        });
        return task.id;
      } catch (error) {
        log.error("task.add-failed", { projectId, error: formatLogError(error) });
        set((state) => ({ tasks: state.tasks.filter((t) => t.id !== temporary) }));
        toast.error("Could not create ticket", {
          description: "What you typed is kept in the new-ticket form, so you can retry.",
        });
        return undefined;
      }
    },

    updateTask: async (taskId, updates) => {
      if (isPendingTicketId(taskId)) return;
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
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? updated : t)),
        }));
      } catch (error) {
        log.error("task.update-failed", { taskId, error: formatLogError(error) });
      }
    },

    updateTaskContent: async (taskId, content) => {
      if (isPendingTicketId(taskId)) return false;
      try {
        const updated = await api().updateKanbanTaskContent(taskId, content);
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? updated : t)),
        }));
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
            return {
              buildStarts,
              tasks: state.tasks.map((t) => (t.id === taskId ? updated : t)),
            };
          });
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
      const removed = get().tasks.find((t) => t.id === taskId);
      const generation = boardGeneration;
      // Off the board at once; a refresh while the delete is in flight must
      // not bring it back.
      pendingDeletes.add(taskId);
      set((state) => ({ tasks: state.tasks.filter((t) => t.id !== taskId) }));
      try {
        await api().deleteKanbanTask(taskId);
        get().setBuildStart(taskId, null);
        pendingComments.delete(taskId);
      } catch (error) {
        log.error("task.delete-failed", { taskId, error: formatLogError(error) });
        // Back where it was, unless the board changed or a refresh already
        // holds a newer copy.
        if (removed && generation === boardGeneration) {
          set((state) =>
            state.tasks.some((t) => t.id === taskId) ? state : { tasks: [...state.tasks, removed] },
          );
        }
        toast.error("Could not delete ticket", {
          description: "The ticket is still on the board.",
        });
      } finally {
        pendingDeletes.delete(taskId);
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
        const current = get().tasks.find((t) => t.id === taskId);
        // The correction can arrive through the board refresh before the
        // mutation response. Keep the newer snapshot in that case.
        if (!current) return;
        const newer = (current.sync?.seq ?? 0) > (updated.sync?.seq ?? 0);
        if (!newer) {
          set((state) => ({
            tasks: state.tasks.map((t) => (t.id === taskId ? updated : t)),
          }));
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
      const withoutComment = (task: KanbanTask): KanbanTask => ({
        ...task,
        comments: task.comments.filter((c) => c.id !== comment.id),
      });
      pendingComments.set(taskId, [...(pendingComments.get(taskId) ?? []), comment]);
      set((state) => ({
        tasks: state.tasks.map((t) =>
          t.id === taskId ? { ...t, comments: [...t.comments, comment] } : t,
        ),
      }));
      const settle = () => {
        const remaining = (pendingComments.get(taskId) ?? []).filter((c) => c.id !== comment.id);
        if (remaining.length) pendingComments.set(taskId, remaining);
        else pendingComments.delete(taskId);
      };
      try {
        const updated = await api().addKanbanComment(taskId, text);
        settle();
        // The backend's record holds the saved comment; others still in
        // flight stay on top of it.
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.id === taskId ? (withPendingEdits([updated])[0] ?? updated) : t,
          ),
        }));
        return true;
      } catch (error) {
        log.error("comment.add-failed", { taskId, error: formatLogError(error) });
        settle();
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? withoutComment(t) : t)),
        }));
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
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? updated : t)),
        }));
      } catch (error) {
        log.error("comment.delete-failed", { taskId, commentId, error: formatLogError(error) });
      }
    },

    addImage: async (taskId, filename, data) => {
      if (isPendingTicketId(taskId)) return;
      try {
        const updated = await api().addKanbanImage(taskId, filename, data);
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? updated : t)),
        }));
      } catch (error) {
        log.error("image.add-failed", { taskId, error: formatLogError(error) });
      }
    },

    deleteImage: async (taskId, imageId) => {
      if (isPendingTicketId(taskId)) return;
      try {
        const updated = await api().deleteKanbanImage(taskId, imageId);
        set((state) => ({
          tasks: state.tasks.map((t) => (t.id === taskId ? updated : t)),
        }));
      } catch (error) {
        log.error("image.delete-failed", { taskId, imageId, error: formatLogError(error) });
      }
    },

    loadNotes: async (projectId) => {
      // Refreshes retain the last successful snapshot and the live editor. Only
      // a project switch clears content and requires a new successful load.
      const sameProject = get().currentNotesProjectId === projectId;
      set({
        ...(!sameProject ? { notes: "", notesLoaded: false } : {}),
        notesLoading: true,
        notesError: null,
        currentNotesProjectId: projectId,
      });
      try {
        const result = await api().getProjectNotes(projectId);
        if (get().currentNotesProjectId === projectId) {
          set({ notes: result.content, notesLoaded: true, notesLoading: false, notesError: null });
        }
      } catch (error) {
        log.error("notes.load-failed", { projectId, error: formatLogError(error) });
        // Initial failures remain disabled; refresh failures retain the known
        // snapshot and draft while exposing the retry action.
        if (get().currentNotesProjectId === projectId) {
          set({
            notesLoading: false,
            notesError: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },

    saveNotes: async (projectId, content) => {
      try {
        await api().saveProjectNotes(projectId, content);
        if (get().currentNotesProjectId === projectId) {
          set({ notes: content });
        }
      } catch (error) {
        log.error("notes.save-failed", { projectId, error: formatLogError(error) });
        throw error;
      }
    },
  };
});

/** Reads the nearest node scope's board; other code uses `scope.store(kanbanStore)`. */
export const useKanbanStore = scopedStoreHook(kanbanStore);
