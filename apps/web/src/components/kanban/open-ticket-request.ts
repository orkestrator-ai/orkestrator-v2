import type { KanbanTask } from "@/lib/backend";

/** The part of the Kanban store a request is resolved against. */
export interface OpenTicketRequestState {
  openTicketRequest: { projectId: string; ticketId: string } | null;
  tasks: KanbanTask[];
  currentProjectId: string | null;
  taskLoadResult: "loaded" | "failed" | null;
}

export type OpenTicketResolution =
  /** No request, or one for another project's board. */
  | { kind: "none" }
  /** The board has yet to load this project's tickets successfully. */
  | { kind: "wait" }
  | { kind: "open"; task: KanbanTask }
  /** The board has loaded and the ticket is not on it. */
  | { kind: "missing"; ticketId: string };

/**
 * Decides what the board for `projectId` does with the pending request to open
 * a ticket. A request waits for a successful load of the requested project.
 */
export function resolveOpenTicketRequest(
  state: OpenTicketRequestState,
  projectId: string,
): OpenTicketResolution {
  const request = state.openTicketRequest;
  if (!request || request.projectId !== projectId) return { kind: "none" };
  if (state.taskLoadResult !== "loaded" || state.currentProjectId !== projectId) {
    return { kind: "wait" };
  }
  const task = state.tasks.find(
    (candidate) => candidate.id === request.ticketId && candidate.projectId === projectId,
  );
  if (task) return { kind: "open", task };
  return { kind: "missing", ticketId: request.ticketId };
}
