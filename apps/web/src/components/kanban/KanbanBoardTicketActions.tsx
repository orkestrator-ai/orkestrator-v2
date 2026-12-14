import { useEffect, useState } from "react";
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
import { buttonVariants } from "@/components/ui/button";
import { BuildLaunchDialog, type BuildLaunchSelection } from "@/components/build/BuildLaunchDialog";
import { useBuildLaunchMachines } from "@/components/build/build-machines";
import { useBuildLaunchOptions } from "@/hooks/useBuildLaunchOptions";
import { useBuildPipeline } from "@/hooks/useBuildPipeline";
import { useLocalEnvironmentAvailable } from "@/hooks/useLocalEnvironmentAvailable";
import { useNodeScope } from "@/lib/node-scope/providers";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { kanbanStore, useKanbanStore, type KanbanTask } from "@/stores/kanbanStore";
import { startKanbanBuildInBackground } from "./kanban-build-start";
import { isKanbanBuildRunning } from "./KanbanCard";

const BODY_READ_FAILED = "Could not load this ticket's details. Try Build again.";
const TICKET_REMOVED = "This ticket was removed from the board";

/**
 * Build from a card, its menu or a linked feature story: the same launcher, "Environment
 * already exists" confirmation and start as the ticket dialog's Build…, without
 * opening the ticket first. Both confirmations read the current ticket. Like
 * the dialog's, the start returns to the board at once.
 *
 * A board row carries no description, criteria or comments (`bodyOmitted`,
 * network-bytes 2002), and a build snapshots the ticket it is given. So a
 * row without its body is read whole before anything starts, and the ticket,
 * its project and its build state are checked again after that read. A read
 * that fails, or a ticket that is gone, starts nothing.
 */
export function KanbanCardBuildLauncher({
  projectId,
  taskId,
  onClose,
}: {
  projectId: string;
  taskId: string | null;
  onClose: () => void;
}) {
  const { startBuild } = useBuildPipeline();
  const scope = useNodeScope();
  const tasks = scope.store(kanbanStore);
  const task = useKanbanStore((state) =>
    state.tasks.find((candidate) => candidate.id === taskId && candidate.projectId === projectId),
  );
  const localEnvironmentAvailable = useLocalEnvironmentAvailable(projectId);
  const machines = useBuildLaunchMachines(projectId);
  const { catalog, defaults } = useBuildLaunchOptions(projectId, task !== undefined);
  // Held rather than started at once: a ticket that already owns an
  // environment asks first, and the answer must keep the launcher's choices.
  const [confirmSelection, setConfirmSelection] = useState<{
    taskId: string;
    selection: BuildLaunchSelection;
  } | null>(null);
  const confirmationTaskExists = useKanbanStore((state) =>
    state.tasks.some(
      (candidate) => candidate.id === confirmSelection?.taskId && candidate.projectId === projectId,
    ),
  );
  const launcherTicketMissing = taskId !== null && task === undefined;
  const missingTicket =
    launcherTicketMissing || (confirmSelection !== null && !confirmationTaskExists);

  useEffect(() => {
    if (missingTicket) toast.error(TICKET_REMOVED);
    if (launcherTicketMissing) onClose();
  }, [launcherTicketMissing, missingTicket, onClose]);

  const findTask = (id: string) =>
    tasks
      .getState()
      .tasks.find((candidate) => candidate.id === id && candidate.projectId === projectId);

  // Read the whole ticket as soon as the launcher opens on a body-free row, so
  // a confirmation normally finds it already in place.
  const bodyOmitted = task?.bodyOmitted === true;
  useEffect(() => {
    if (!taskId || !bodyOmitted) return;
    void tasks
      .getState()
      .refreshTask(projectId, taskId)
      .catch(() => false);
  }, [tasks, projectId, taskId, bodyOmitted]);

  /**
   * The current, whole ticket to build, or why there is none. A body-free row
   * is read once (twice when the first read only reloaded the board).
   */
  const resolveWholeTicket = async (
    id: string,
  ): Promise<{ task: KanbanTask } | { error: string }> => {
    let target = findTask(id);
    for (let attempt = 0; target?.bodyOmitted && attempt < 2; attempt += 1) {
      await tasks
        .getState()
        .refreshTask(projectId, id)
        .catch(() => false);
      // The board switched project meanwhile: this ticket is no longer in view.
      if (scope.disposed || tasks.getState().currentProjectId !== projectId) return { error: "" };
      target = findTask(id);
    }
    if (!target) return { error: TICKET_REMOVED };
    if (target.bodyOmitted) return { error: BODY_READ_FAILED };
    return { task: target };
  };

  /** True when the ticket's build already holds it: starting another would duplicate it. */
  const buildBusy = (target: KanbanTask) => {
    if (tasks.getState().buildStarts.get(target.id)?.status === "starting") return true;
    const pipelines = scope.store(buildPipelineStore).getState().pipelines;
    const linked = target.buildPipelineId ? pipelines.get(target.buildPipelineId) : undefined;
    return linked?.taskId === target.id && isKanbanBuildRunning(linked.phase);
  };

  // The board stays in view: the environment is created in the background,
  // and a failure arrives as a toast and a red environment name on the card.
  const start = (target: KanbanTask, selection: BuildLaunchSelection) => {
    void startKanbanBuildInBackground({ scope, task: target, selection, startBuild });
  };

  const proceed = (target: KanbanTask, selection: BuildLaunchSelection) => {
    if (buildBusy(target)) {
      toast.error("This ticket's build is already running");
      return;
    }
    if (target.environmentId) {
      setConfirmSelection({ taskId: target.id, selection });
      return;
    }
    start(target, selection);
  };

  const handleConfirm = (selection: BuildLaunchSelection) => {
    if (!taskId) return;
    const target = findTask(taskId);
    onClose();
    if (!target) {
      toast.error(TICKET_REMOVED);
      return;
    }
    if (!target.bodyOmitted) {
      proceed(target, selection);
      return;
    }
    void resolveWholeTicket(target.id).then((resolved) => {
      if ("error" in resolved) {
        if (resolved.error) toast.error(resolved.error);
        return;
      }
      proceed(resolved.task, selection);
    });
  };

  return (
    <>
      <BuildLaunchDialog
        open={task !== undefined}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        catalog={catalog}
        machines={machines}
        localEnvironmentAvailable={localEnvironmentAvailable}
        deliveryPolicy={task?.sections.delivery?.policy}
        {...defaults}
        onConfirm={handleConfirm}
      />
      <AlertDialog
        open={confirmSelection !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmSelection(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Environment already exists</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmationTaskExists
                ? "This task already has an environment linked to it. Starting a new build will create an additional environment."
                : "This ticket was removed from the board."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!confirmSelection) return;
                const { selection } = confirmSelection;
                const target = findTask(confirmSelection.taskId);
                setConfirmSelection(null);
                if (!target) {
                  toast.error(TICKET_REMOVED);
                  return;
                }
                // A board reload between the two confirmations can put a
                // body-free row back: read it whole again before starting.
                if (!target.bodyOmitted) {
                  if (buildBusy(target)) toast.error("This ticket's build is already running");
                  else start(target, selection);
                  return;
                }
                void resolveWholeTicket(target.id).then((resolved) => {
                  if ("error" in resolved) {
                    if (resolved.error) toast.error(resolved.error);
                  } else if (buildBusy(resolved.task)) {
                    toast.error("This ticket's build is already running");
                  } else {
                    start(resolved.task, selection);
                  }
                });
              }}
              disabled={!confirmationTaskExists}
            >
              Start build
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** Delete… from a card's right-click menu: confirms, then removes the ticket from the board. */
export function KanbanCardDeleteConfirm({
  task,
  buildRunning,
  onCancel,
  onConfirm,
}: {
  task: KanbanTask | null;
  /** The ticket's build is still running; deleting the ticket does not stop it. */
  buildRunning: boolean;
  onCancel: () => void;
  onConfirm: (task: KanbanTask) => void;
}) {
  return (
    <AlertDialog
      open={task !== null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete this ticket?</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="font-medium text-foreground">{task?.title}</span> and its comments and
            images will be removed from the board. Its environment, branch and pull request are
            kept.
            {buildRunning && (
              <span className="mt-2 block">
                Its build is still running and carries on until you stop it.
              </span>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className={buttonVariants({ variant: "destructive" })}
            onClick={() => {
              if (task) onConfirm(task);
            }}
          >
            Delete ticket
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
