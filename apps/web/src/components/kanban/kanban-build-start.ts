import { toast } from "sonner";
import {
  isCancelledBuildPipeline,
  type BuildPhase,
  type BuildPipeline,
} from "@orkestrator/protocol/build-pipeline";
import { createLogger, formatLogError } from "@/lib/logger";
import type { BuildLaunchSelection } from "@/components/build/BuildLaunchDialog";
import type { BuildLaunchMachineChoice } from "@/components/build/build-machines";
import type { useBuildPipeline } from "@/hooks/useBuildPipeline";
import { createBuildPipelinesApi } from "@/lib/backend/build-pipelines";
import { machineBackendClient, scopeBackendClient } from "@/lib/backend/client";
import { claimEnvironmentFailureToast } from "@/lib/environment-failure-toast";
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
    ...(selection.includeComments !== undefined
      ? { includeComments: selection.includeComments }
      : {}),
    reviewers: selection.reviewers,
    reviewPreparation: selection.reviewPreparation,
    deliveryPolicy: selection.deliveryPolicy,
    networkAccessMode: selection.networkAccessMode,
    machine: selection.machine,
  };
}

/**
 * Whether Create & Build launches the build after the ticket is saved rather
 * than with it: on another machine, or on a leaf (an in-tree leaf scope, or a
 * window connected directly to a leaf: `scopeNodeIsLeaf`), whose Kanban
 * builds the command node admits (docs/architecture/backend-operations.md,
 * "Ticket build admission"). A leaf refuses a build in `create_complete_ticket`.
 */
export function launchesAfterSave(
  selection: BuildLaunchSelection | undefined,
  onLeaf: boolean,
): boolean {
  return !!selection && (!!selection.machine || onLeaf);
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
  if (pipeline.phase !== "failed" || isCancelledBuildPipeline(pipeline)) return false;
  if (pipeline.failureContext) return ENVIRONMENT_SETUP_PHASES.has(pipeline.failureContext.phase);
  // Older records may have only the setup runner's error. Use explicit setup
  // wording so failures in a later stage aren't inferred from a stale phase.
  return /^(?:environment setup(?: script)?|setup script) (?:failed\b|exited\b)/i.test(
    pipeline.error?.trim() ?? "",
  );
}

export function kanbanEnvironmentError({
  environmentStatus,
  setupApprovalRequired,
}: {
  environmentStatus?: EnvironmentStatus;
  setupApprovalRequired?: boolean;
}): string | undefined {
  if (setupApprovalRequired) return "Environment setup needs approval";
  if (environmentStatus === "error") return "The environment reported an error";
  return undefined;
}

export function pipelineSetupError(
  pipeline: Pick<BuildPipeline, "phase" | "error" | "failureContext" | "cancelledAt"> | undefined,
): string | undefined {
  if (pipeline && isEnvironmentSetupFailure(pipeline)) {
    return pipeline.error ?? "The environment could not be set up";
  }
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
 * shows a toast and leaves the ticket `failed`. The admitted pipeline is
 * watched on the machine that owns it ({@link watchEnvironmentSetup}).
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
  if (kanban.getState().buildStarts.get(task.id)?.status === "starting") {
    return Promise.resolve();
  }
  const attempt: KanbanBuildStart = {
    status: "starting",
    startedAt: new Date().toISOString(),
  };
  kanban.getState().setBuildStart(task.id, attempt);
  const isCurrent = () => !scope.disposed && kanban.getState().buildStarts.get(task.id) === attempt;
  let failure: string | undefined;
  const finish = (error?: string) => {
    if (!isCurrent()) return;
    kanban
      .getState()
      .setBuildStart(
        task.id,
        error ? { status: "failed", error, failedAt: new Date().toISOString() } : null,
      );
  };
  const run = async () => {
    try {
      const clearing = kanban.getState().pendingBuildStatusClear(task.id);
      let current = task;
      if (clearing) {
        await clearing;
        // The clear unlinked the old build and moved the ticket's revision;
        // a launch with the revision from before it is rejected as stale.
        current = kanban.getState().tasks.find((candidate) => candidate.id === task.id) ?? task;
      }
      if (!isCurrent()) return;
      const pipelineId = await startBuild(
        current,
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
        finish(failure ?? "The build could not be started");
        return;
      }
      if (!isCurrent()) return;
      if (!selection.machine) finish();
      watchEnvironmentSetup(scope, pipelineId, {
        title: task.title,
        machine: selection.machine,
        // Remote projections live on the destination. Keep the pending
        // guard until setup settles, and project a failure onto this ticket.
        onSettled: selection.machine ? finish : undefined,
      });
    } catch (error) {
      if (scope.disposed) return;
      // The hook reports its own failures; this covers a throw it did not.
      log.error("build.start-failed", { taskId: task.id, error: formatLogError(error) });
      toast.error(`Failed to start the build of "${task.title}"`, {
        description: error instanceof Error ? error.message : undefined,
      });
      finish(error instanceof Error ? error.message : "The build could not be started");
    }
  };
  return run();
}

interface SetupWatch {
  title: string;
  machine?: BuildLaunchMachineChoice;
  onSettled?: (error?: string) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface SetupWatchState {
  readonly watched: Map<string, SetupWatch>;
  unsubscribe: (() => void) | null;
}

/** Bound on pipelines watched at once; the oldest is dropped first. */
export const MAX_WATCHED_SETUPS = 64;
const REMOTE_SETUP_POLL_MS = 2_000;

const setupWatches = defineScopedSlot<SetupWatchState>("kanban-build-setup-watch", (scope) => {
  const state: SetupWatchState = { watched: new Map(), unsubscribe: null };
  scope.onDispose("kanban-build-setup-watch", () => clearSetupWatches(state));
  return state;
});

function pruneLocalSubscription(state: SetupWatchState) {
  if (state.unsubscribe && !Array.from(state.watched.values()).some((watch) => !watch.machine)) {
    state.unsubscribe?.();
    state.unsubscribe = null;
  }
}

function removeSetupWatch(state: SetupWatchState, key: string, watch: SetupWatch, error?: string) {
  state.watched.delete(key);
  clearTimeout(watch.timer);
  pruneLocalSubscription(state);
  watch.onSettled?.(error);
}

function settleSetupWatch(
  scope: NodeScope,
  state: SetupWatchState,
  key: string,
  watch: SetupWatch,
  pipeline: BuildPipeline | undefined,
) {
  const phase = pipeline?.phase === "paused" ? pipeline.pausedFromPhase : pipeline?.phase;
  if (phase && ENVIRONMENT_SETUP_PHASES.has(phase)) return;
  const error = pipelineSetupError(pipeline);
  removeSetupWatch(state, key, watch, error);
  if (
    error &&
    (watch.machine ||
      !pipeline?.environmentId ||
      claimEnvironmentFailureToast(scope, pipeline.environmentId, "pipeline"))
  ) {
    toast.error(`The environment for "${watch.title}" could not be set up`, {
      description: error,
    });
  }
}

/**
 * Toasts if a pipeline that started successfully then fails while its
 * environment is still setting up (the setup script runs after the start call
 * returns). The watcher belongs to the originating node scope, so leaving the
 * board does not interrupt it.
 */
export function watchEnvironmentSetup(
  scope: NodeScope,
  pipelineId: string,
  options: Omit<SetupWatch, "timer">,
): void {
  const state = setupWatches(scope);
  const key = options.machine ? JSON.stringify([options.machine.machine, pipelineId]) : pipelineId;
  if (state.watched.has(key)) return;
  const watch: SetupWatch = { ...options };
  state.watched.set(key, watch);
  if (state.watched.size > MAX_WATCHED_SETUPS) {
    const oldest = state.watched.entries().next().value;
    if (oldest) removeSetupWatch(state, oldest[0], oldest[1]);
  }

  if (options.machine) {
    const api = createBuildPipelinesApi(
      machineBackendClient(scopeBackendClient(scope), options.machine.machine),
    );
    let revision: number | undefined;
    const read = async () => {
      try {
        const snapshot = await api.getBuildPipelineControl<BuildPipeline>(pipelineId, revision, "");
        if (state.watched.get(key) !== watch) return;
        if (!snapshot) {
          settleSetupWatch(scope, state, key, watch, undefined);
        } else if (!("unchanged" in snapshot) || !snapshot.unchanged) {
          const record = "record" in snapshot ? snapshot.record : snapshot;
          revision = record.revision;
          settleSetupWatch(scope, state, key, watch, record.snapshot);
        }
      } catch {
        // A disconnected machine can still be working. Recover from its next
        // authoritative snapshot rather than interpreting a transport error as removal.
      }
      if (state.watched.get(key) === watch)
        watch.timer = setTimeout(() => void read(), REMOTE_SETUP_POLL_MS);
    };
    void read();
    return;
  }

  const pipelines = scope.store(buildPipelineStore);
  if (!state.unsubscribe) {
    state.unsubscribe = pipelines.subscribe((next, previous) => {
      for (const [id, entry] of Array.from(state.watched)) {
        if (entry.machine) continue;
        const pipeline = next.pipelines.get(id);
        if (pipeline !== previous.pipelines.get(id))
          settleSetupWatch(scope, state, id, entry, pipeline);
      }
    });
  }
  settleSetupWatch(scope, state, key, watch, pipelines.getState().pipelines.get(pipelineId));
}

function clearSetupWatches(state: SetupWatchState): void {
  state.unsubscribe?.();
  state.unsubscribe = null;
  for (const watch of state.watched.values()) clearTimeout(watch.timer);
  state.watched.clear();
}

/** Stops every setup watch of `scope`'s node; tests call it in `afterEach`. */
export function stopWatchingSetups(scope: NodeScope): void {
  clearSetupWatches(setupWatches(scope));
}
