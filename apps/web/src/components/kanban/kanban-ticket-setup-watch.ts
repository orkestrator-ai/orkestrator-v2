/**
 * The Kanban dialog's view of a ticket creation on the owning backend: what
 * a stored request key's ledger row means, how a created build's setup is
 * reported, and the node-scoped watch that keeps reporting it after the
 * dialog closes (`KanbanTaskDialog`).
 */
import { toast } from "sonner";
import type { TicketOperationSnapshot } from "@orkestrator/protocol/contract/domains/pipelines";
import { defineScopedSlot } from "@/lib/node-scope-slots";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { kanbanStore } from "@/stores/kanbanStore";

type TicketOperation = NonNullable<TicketOperationSnapshot["operation"]>;
export type ReadTicketOperation = (input: {
  projectId: string;
  taskId?: string;
  requestId?: string;
}) => Promise<TicketOperationSnapshot>;

export function isActiveTicketOperation(operation: Pick<TicketOperation, "state">): boolean {
  return operation.state === "admitted" || operation.state === "running";
}

/**
 * What the owning backend's ledger says about a submission's request key.
 * `get_ticket_operation` has already checked a terminal row without a ticket
 * against the board, and a key it never admitted has no row: in both cases
 * nothing was saved. Anything else (another installation, a row still in
 * progress) is uncertain and keeps the key.
 */
export function ticketOutcome(
  snapshot: TicketOperationSnapshot,
  pending: { installationId: string },
): "saved" | "absent" | "uncertain" {
  if (snapshot.installationId !== pending.installationId) return "uncertain";
  const operation = snapshot.operation;
  if (!operation) return "absent";
  if (operation.ticketId) return "saved";
  return isActiveTicketOperation(operation) ? "uncertain" : "absent";
}

/**
 * Tells the user where the build created with a ticket stands, and whether
 * its environment setup is still to be decided.
 */
export function reportTicketSetup(
  operation: TicketOperation,
  title: string,
  initial: boolean,
): "pending" | "settled" {
  const description = title ? `"${title}"` : undefined;
  if (operation.setup === "approval") {
    toast.error("Environment setup needs approval", {
      description: `Approve the setup of ${description ?? "the build"} from its ticket on the board.`,
    });
    return "settled";
  }
  if (operation.setup === "failed" || operation.state === "partial") {
    toast.error("Task saved. Review the failed build on the board.", { description });
    return "settled";
  }
  if (operation.setup === "unavailable") {
    toast.error("Task saved. Review its build on the board.", { description });
    return "settled";
  }
  if (operation.setup === "starting" || isActiveTicketOperation(operation)) {
    if (initial) toast.success("Build pipeline starting");
    return "pending";
  }
  if (operation.state !== "succeeded") {
    toast.error("Task saved. Review the failed build on the board.", { description });
    return "settled";
  }
  if (initial && operation.setup === "admitted") toast.success("Build pipeline started");
  return "settled";
}

interface TicketSetupWatch {
  timer?: ReturnType<typeof setTimeout>;
}

const ticketSetupWatches = defineScopedSlot<Map<string, TicketSetupWatch>>(
  "kanban-ticket-setup-watch",
  (scope) => {
    const watched = new Map<string, TicketSetupWatch>();
    scope.onDispose("kanban-ticket-setup-watch", () => {
      for (const watch of watched.values()) clearTimeout(watch.timer);
      watched.clear();
    });
    return watched;
  },
);
function ticketSetupWatchKey(projectId: string, requestId: string): string {
  return JSON.stringify([projectId, requestId]);
}

/**
 * Whether a ticket's setup is still being observed on `scope`. A stopped
 * watch holds no timer, so it reads nothing more.
 */
export function isObservingTicketSetup(
  scope: NodeScope,
  target: { projectId: string; requestId: string },
): boolean {
  return ticketSetupWatches(scope).has(ticketSetupWatchKey(target.projectId, target.requestId));
}
/** Poll delays: soon after the first answer, then every two seconds. */
const TICKET_SETUP_POLL_MS = [500, 1_000, 2_000];
/** About half an hour of setup before the board is left to report it. */
const MAX_TICKET_SETUP_POLLS = 900;

/**
 * Keeps observing a build created with its ticket on this node until its
 * environment setup is decided, the way `watchEnvironmentSetup` observes
 * a build on another machine. A create's pipeline is not in this window's
 * store, so the owning backend's operation is what is read. The watch belongs
 * to the node scope: closing the dialog does not stop it.
 */
export function observeTicketSetup(
  scope: NodeScope,
  read: ReadTicketOperation,
  target: {
    projectId: string;
    taskId: string;
    requestId: string;
    installationId: string;
    title: string;
  },
): void {
  if (scope.disposed) return;
  const watched = ticketSetupWatches(scope);
  const key = ticketSetupWatchKey(target.projectId, target.requestId);
  if (watched.has(key)) return;
  const watch: TicketSetupWatch = {};
  watched.set(key, watch);
  let polls = 0;
  const stop = () => {
    clearTimeout(watch.timer);
    if (watched.get(key) === watch) watched.delete(key);
  };
  const schedule = () => {
    if (watched.get(key) !== watch || scope.disposed || polls >= MAX_TICKET_SETUP_POLLS) {
      stop();
      return;
    }
    const delay = TICKET_SETUP_POLL_MS[Math.min(polls, TICKET_SETUP_POLL_MS.length - 1)];
    polls += 1;
    watch.timer = setTimeout(() => void poll(), delay);
  };
  const poll = async () => {
    try {
      const snapshot = await read({
        projectId: target.projectId,
        taskId: target.taskId,
        requestId: target.requestId,
      });
      if (watched.get(key) !== watch || scope.disposed) return;
      const operation =
        snapshot.installationId === target.installationId ? snapshot.operation : null;
      if (operation && reportTicketSetup(operation, target.title, false) === "settled") {
        stop();
        void scope
          .store(kanbanStore)
          .getState()
          .refreshTask(target.projectId, target.taskId)
          .catch(() => undefined);
        return;
      }
    } catch {
      // A transport error says nothing about setup. Ask again.
    }
    schedule();
  };
  schedule();
}
