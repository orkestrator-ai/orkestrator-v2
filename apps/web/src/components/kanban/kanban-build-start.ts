import { toast } from "sonner";
import {
  isCancelledBuildPipeline,
  type BuildPhase,
  type BuildPipeline,
} from "@orkestrator/protocol/build-pipeline";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { BuildLaunchSelection } from "@/components/build/BuildLaunchDialog";
import type { useBuildPipeline } from "@/hooks/useBuildPipeline";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedSlot } from "@/lib/node-scope-slots";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { kanbanStore, type KanbanBuildStart, type KanbanTask } from "@/stores/kanbanStore";
import type { EnvironmentStatus } from "@/types";

const log = createLogger("web.kanban");

/**
 * The `startBuild` options a Kanban ticket's build launcher selection becomes.
 * Both of the dialog's start paths (an existing ticket, and one created just
 * now) pass exactly this, so a launcher choice cannot reach one and not the other.
 */
export function kanbanBuildStartOptions(selection: BuildLaunchSelection) {
  return {
    steps: selection.steps,
    reviewers: selection.reviewers,
    reviewPreparation: selection.reviewPreparation,
    deliveryPolicy: selection.deliveryPolicy,
    networkAccessMode: selection.networkAccessMode,
    machine: selection.machine,
  };
}

/** The phases in which a pipeline is still creating, starting or setting up its environment. */
const ENVIRONMENT_SETUP_PHASES = new Set<BuildPhase>([
  "creating-environment",
  "starting-environment",
  "waiting-for-setup",
]);

/**
 * True when a pipeline failed while creating, starting or setting up its
 * environment. A cancel is not a failure of the environment.
 */
export function isEnvironmentSetupFailure(
  pipeline: Pick<BuildPipeline, "phase" | "error" | "failureContext" | "cancelledAt">,
): boolean {
  return (
    pipeline.phase === "failed" &&
    !isCancelledBuildPipeline(pipeline) &&
    pipeline.failureContext !== undefined &&
    ENVIRONMENT_SETUP_PHASES.has(pipeline.failureContext.phase)
  );
}

/**
 * Why a ticket's environment is in trouble, or `undefined` when it is not. The
 * card paints the environment name red for any reason this returns:
 *
 * - a build this window started from the ticket failed before the backend
 *   admitted or provisioned it (including a start on another machine);
 * - the ticket's pipeline failed while creating, starting or setting up its
 *   environment, which also holds after a reload;
 * - the linked environment itself reports an error.
 *
 * A start still in flight hides an earlier failure: it is the new attempt.
 */
export function kanbanEnvironmentError({
  start,
  pipeline,
  environmentStatus,
}: {
  start?: KanbanBuildStart;
  pipeline?: Pick<BuildPipeline, "phase" | "error" | "failureContext" | "cancelledAt">;
  environmentStatus?: EnvironmentStatus;
}): string | undefined {
  if (start?.status === "starting") return undefined;
  if (start?.status === "failed") return start.error;
  if (pipeline && isEnvironmentSetupFailure(pipeline)) {
    return pipeline.error ?? "The environment could not be set up";
  }
  if (environmentStatus === "error") return "The environment reported an error";
  return undefined;
}

type StartBuild = ReturnType<typeof useBuildPipeline>["startBuild"];

/**
 * Starts a ticket's build without waiting for its environment, and keeps the
 * user on the board wherever the build runs.
 *
 * Creating and starting the environment happens inside the backend's start
 * call, which can take minutes, so the caller returns at once and this
 * settles in the background: the ticket is `starting` meanwhile, a failure
 * shows a toast and leaves the ticket `failed`, and a local pipeline that then
 * fails its environment setup toasts too ({@link watchEnvironmentSetup}).
 * The pipeline itself is the backend's, so nothing here is needed for it to
 * carry on while the board is unmounted.
 */
export function startKanbanBuildInBackground({
  scope,
  task,
  selection,
  startBuild,
}: {
  scope: NodeScope;
  task: KanbanTask;
  selection: BuildLaunchSelection;
  startBuild: StartBuild;
}): Promise<void> {
  const kanban = scope.store(kanbanStore);
  kanban.getState().setBuildStart(task.id, {
    status: "starting",
    startedAt: new Date().toISOString(),
  });
  let failure: string | undefined;
  const fail = (error: string) =>
    kanban.getState().setBuildStart(task.id, {
      status: "failed",
      error,
      failedAt: new Date().toISOString(),
    });
  const run = async () => {
    try {
      const pipelineId = await startBuild(
        task,
        selection.environmentType,
        selection.steps.build.agent,
        {
          ...kanbanBuildStartOptions(selection),
          openEnvironment: false,
          onFailure: (message) => {
            failure = message;
          },
        },
      );
      if (!pipelineId) {
        // The hook has already shown its toast.
        fail(failure ?? "The build could not be started");
        return;
      }
      kanban.getState().setBuildStart(task.id, null);
      // A pipeline on another machine is not in this scope's store.
      if (!selection.machine) watchEnvironmentSetup(scope, pipelineId, task.title);
    } catch (error) {
      // The hook reports its own failures; this covers a throw it did not.
      log.error("build.start-failed", { taskId: task.id, error: formatLogError(error) });
      toast.error(`Failed to start the build of "${task.title}"`, {
        description: error instanceof Error ? error.message : undefined,
      });
      fail(error instanceof Error ? error.message : "The build could not be started");
    }
  };
  return run();
}

interface SetupWatchState {
  readonly watched: Map<string, string>;
  unsubscribe: (() => void) | null;
}

/** Bound on pipelines watched at once; the oldest is dropped first. */
const MAX_WATCHED_SETUPS = 64;

const setupWatches = defineScopedSlot<SetupWatchState>("kanban-build-setup-watch", (scope) => {
  const state: SetupWatchState = { watched: new Map(), unsubscribe: null };
  scope.onDispose("kanban-build-setup-watch", () => clearSetupWatches(state));
  return state;
});

function settleSetupWatch(state: SetupWatchState, pipeline: BuildPipeline | undefined, id: string) {
  if (!pipeline) return;
  if (ENVIRONMENT_SETUP_PHASES.has(pipeline.phase)) return;
  const title = state.watched.get(id);
  state.watched.delete(id);
  if (title !== undefined && isEnvironmentSetupFailure(pipeline)) {
    toast.error(`The environment for "${title}" could not be set up`, {
      description: pipeline.error,
    });
  }
  if (state.watched.size === 0) {
    state.unsubscribe?.();
    state.unsubscribe = null;
  }
}

/**
 * Toasts if a pipeline that started successfully then fails while its
 * environment is still setting up (the setup script runs after the start call
 * returns). It stops watching as soon as the pipeline leaves setup.
 */
export function watchEnvironmentSetup(scope: NodeScope, pipelineId: string, title: string): void {
  const state = setupWatches(scope);
  const pipelines = scope.store(buildPipelineStore);
  state.watched.delete(pipelineId);
  state.watched.set(pipelineId, title);
  while (state.watched.size > MAX_WATCHED_SETUPS) {
    const oldest = state.watched.keys().next().value;
    if (oldest === undefined) break;
    state.watched.delete(oldest);
  }
  if (!state.unsubscribe) {
    state.unsubscribe = pipelines.subscribe((next, previous) => {
      for (const id of Array.from(state.watched.keys())) {
        const pipeline = next.pipelines.get(id);
        if (pipeline !== previous.pipelines.get(id)) settleSetupWatch(state, pipeline, id);
      }
    });
  }
  settleSetupWatch(state, pipelines.getState().pipelines.get(pipelineId), pipelineId);
}

function clearSetupWatches(state: SetupWatchState): void {
  state.unsubscribe?.();
  state.unsubscribe = null;
  state.watched.clear();
}

/** Stops every setup watch of `scope`'s node; tests call it in `afterEach`. */
export function stopWatchingSetups(scope: NodeScope): void {
  clearSetupWatches(setupWatches(scope));
}
