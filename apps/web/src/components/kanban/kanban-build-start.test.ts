import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { BuildLaunchSelection } from "@/components/build/BuildLaunchDialog";
import {
  applyEnvironmentSetupComplete,
  reconcileEnvironmentLifecycleErrors,
} from "@/hooks/useEnvironments";
import { appCommandScope } from "@/lib/node-scope-slots";
import { portalStore } from "@/lib/portal/portal-store";
import { appCommandStore } from "@/test/app-command-store";
import { kanbanTask } from "@/test/kanban-task";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import { kanbanStore } from "@/stores/kanbanStore";
import type { Environment } from "@/types";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import {
  isEnvironmentSetupFailure,
  kanbanBuildStartOptions,
  kanbanEnvironmentError,
  launchesAfterSave,
  MAX_WATCHED_SETUPS,
  pipelineSetupError,
  startKanbanBuildInBackground,
  stopWatchingSetups,
  watchEnvironmentSetup,
} from "./kanban-build-start";

const step = { agent: "claude" as const, model: "opus" };
const builder = { machine: "builder", nodeId: "builder", projectId: "p-2", name: "Builder" };

function selection(overrides: Partial<BuildLaunchSelection> = {}): BuildLaunchSelection {
  return {
    environmentType: "containerized",
    steps: { build: step, review: step } as unknown as BuildLaunchSelection["steps"],
    reviewers: [step],
    reviewPreparation: step,
    deliveryPolicy: "open-pr",
    ...overrides,
  };
}

describe("kanbanBuildStartOptions", () => {
  test("carries the launcher's network access choice to startBuild", () => {
    const options = kanbanBuildStartOptions(selection({ networkAccessMode: "full" }));
    expect(options.networkAccessMode).toBe("full");
    expect(options.deliveryPolicy).toBe("open-pr");
    expect(options.reviewers).toEqual([step]);
    expect(options.reviewPreparation).toEqual(step);
  });

  test("passes no network access when the launcher chose none (a local worktree)", () => {
    expect(
      kanbanBuildStartOptions(selection({ environmentType: "local" })).networkAccessMode,
    ).toBeUndefined();
  });

  test("carries the machine the launcher chose, and nothing for this machine", () => {
    expect(kanbanBuildStartOptions(selection({ machine: builder })).machine).toEqual(builder);
    expect(kanbanBuildStartOptions(selection()).machine).toBeUndefined();
  });
});

describe("launchesAfterSave", () => {
  test("launches a build on another machine after the ticket is saved", () => {
    expect(launchesAfterSave(selection({ machine: builder }), "command")).toBe(true);
  });

  test("launches every build from a leaf after saving, so the command node admits it", () => {
    expect(launchesAfterSave(selection(), "leaf")).toBe(true);
  });

  test("builds with the save on the command node's own machine", () => {
    expect(launchesAfterSave(selection(), "command")).toBe(false);
  });

  test("launches nothing when no build was chosen", () => {
    expect(launchesAfterSave(undefined, "leaf")).toBe(false);
  });
});

function pipeline(overrides: Partial<BuildPipeline>): BuildPipeline {
  return {
    id: "p-1",
    taskId: "task-1",
    projectId: "project-1",
    phase: "waiting-for-setup",
    createdAt: "2026-11-29T00:00:00.000Z",
    ...overrides,
  } as BuildPipeline;
}

const setupFailure = {
  phase: "failed",
  error: "Setup script exited 1",
  failureContext: { phase: "waiting-for-setup", kind: "stage-transition" },
} as const;

describe("isEnvironmentSetupFailure", () => {
  test("is a failure in any phase that creates, starts or sets up the environment", () => {
    for (const phase of ["creating-environment", "starting-environment", "waiting-for-setup"]) {
      expect(
        isEnvironmentSetupFailure(
          pipeline({
            phase: "failed",
            failureContext: { phase, kind: "stage-transition" } as BuildPipeline["failureContext"],
          }),
        ),
      ).toBe(true);
    }
  });

  test("is not a later stage's failure, a cancel, or a pipeline still running", () => {
    expect(
      isEnvironmentSetupFailure(
        pipeline({
          phase: "failed",
          failureContext: { phase: "building", kind: "stage-transition" },
        }),
      ),
    ).toBe(false);
    expect(
      isEnvironmentSetupFailure(pipeline({ ...setupFailure, cancelledAt: "2026-11-29" })),
    ).toBe(false);
    expect(isEnvironmentSetupFailure(pipeline({ phase: "creating-environment" }))).toBe(false);
  });

  test("uses explicit setup wording for legacy records with no failure context", () => {
    const legacy = pipeline({ phase: "failed", error: "Setup script exited 1" });
    expect(pipelineSetupError(legacy)).toBe("Setup script exited 1");
    expect(pipelineSetupError({ ...legacy, error: "Review failed" })).toBeUndefined();
    expect(
      pipelineSetupError({
        ...legacy,
        failureContext: { phase: "building", kind: "stage-transition" },
      }),
    ).toBeUndefined();
  });
});

describe("kanbanEnvironmentError", () => {
  test("names the linked environment's error or approval hold", () => {
    expect(kanbanEnvironmentError({ environmentStatus: "error" })).toBe(
      "The environment reported an error",
    );
    expect(kanbanEnvironmentError({ environmentStatus: "running" })).toBeUndefined();
    expect(
      kanbanEnvironmentError({ environmentStatus: "running", setupApprovalRequired: true }),
    ).toBe("Environment setup needs approval");
  });
});

describe("startKanbanBuildInBackground", () => {
  const scope = () => appCommandScope();
  const task = kanbanTask({
    id: "task-1",
    projectId: "project-1",
    title: "Ship it",
    description: "",
    acceptanceCriteria: "",
    status: "backlog",
    order: 0,
    createdAt: "2026-11-29T00:00:00.000Z",
    comments: [],
    images: [],
  });

  beforeEach(() => {
    mockToastError.mockClear();
    appCommandStore(kanbanStore).setState({ buildStarts: new Map() });
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
  });
  afterEach(() => {
    stopWatchingSetups(scope());
    appCommandStore(kanbanStore).setState({ buildStarts: new Map() });
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
  });

  test("marks the ticket starting at once, never opens the environment, and clears on success", async () => {
    let resolve!: (id: string | undefined) => void;
    const startBuild = mock(
      (..._args: unknown[]) => new Promise<string | undefined>((done) => (resolve = done)),
    );
    const settled = startKanbanBuildInBackground({
      scope: scope(),
      task,
      selection: selection(),
      startBuild: startBuild as never,
    });
    expect(appCommandStore(kanbanStore).getState().buildStarts.get(task.id)?.status).toBe(
      "starting",
    );
    expect(startBuild.mock.calls[0]?.[3]).toEqual(
      expect.objectContaining({ openEnvironment: false }),
    );
    resolve("p-1");
    await settled;
    expect(appCommandStore(kanbanStore).getState().buildStarts.has(task.id)).toBe(false);
  });

  test("records the hook's reason when the start fails", async () => {
    const startBuild = mock(async (...args: unknown[]) => {
      (args[3] as { onFailure?: (message: string) => void }).onFailure?.("No Docker");
      return undefined;
    });
    await startKanbanBuildInBackground({
      scope: scope(),
      task,
      selection: selection(),
      startBuild: startBuild as never,
    });
    expect(appCommandStore(kanbanStore).getState().buildStarts.get(task.id)).toEqual(
      expect.objectContaining({ status: "failed", error: "No Docker" }),
    );
  });

  test("reserves the start immediately but waits for a clear already sent to the backend", async () => {
    let clearFinished!: () => void;
    const clear = new Promise<void>((resolve) => (clearFinished = resolve));
    const store = appCommandStore(kanbanStore);
    const original = store.getState().pendingBuildStatusClear;
    store.setState({ pendingBuildStatusClear: () => clear });
    const startBuild = mock(async () => "p-1");
    try {
      const started = startKanbanBuildInBackground({
        scope: scope(),
        task,
        selection: selection(),
        startBuild,
      });
      expect(store.getState().buildStarts.get(task.id)?.status).toBe("starting");
      expect(startBuild).not.toHaveBeenCalled();
      clearFinished();
      await started;
      expect(startBuild).toHaveBeenCalledTimes(1);
    } finally {
      store.setState({ pendingBuildStatusClear: original });
    }
  });

  test("a start that waited for a clear launches the cleared ticket's revision", async () => {
    let clearFinished!: () => void;
    const clear = new Promise<void>((resolve) => (clearFinished = resolve));
    const store = appCommandStore(kanbanStore);
    const original = store.getState().pendingBuildStatusClear;
    const originalTasks = store.getState().tasks;
    const linked = { ...task, updatedAt: "2026-11-29T01:00:00.000Z", buildPipelineId: "p-old" };
    store.setState({ pendingBuildStatusClear: () => clear, tasks: [linked] });
    const startBuild = mock(async (..._args: unknown[]) => "p-1");
    try {
      const started = startKanbanBuildInBackground({
        scope: scope(),
        task: linked,
        selection: selection(),
        startBuild: startBuild as never,
      });
      // The backend's answer to the clear: unlinked, with a newer revision.
      const cleared = { ...task, updatedAt: "2026-11-29T02:00:00.000Z" };
      store.setState({ tasks: [cleared] });
      clearFinished();
      await started;
      expect(startBuild).toHaveBeenCalledTimes(1);
      expect(startBuild.mock.calls[0]?.[0]).toEqual(cleared);
    } finally {
      store.setState({ pendingBuildStatusClear: original, tasks: originalTasks });
    }
  });

  test("a throw the hook did not catch still toasts and records the failure", async () => {
    const startBuild = mock(async () => {
      throw new Error("bridge exploded");
    });
    await startKanbanBuildInBackground({
      scope: scope(),
      task,
      selection: selection(),
      startBuild: startBuild as never,
    });
    expect(mockToastError).toHaveBeenCalledWith('Failed to start the build of "Ship it"', {
      description: "bridge exploded",
    });
    expect(appCommandStore(kanbanStore).getState().buildStarts.get(task.id)?.status).toBe("failed");
  });

  test("reads a remote admission on its owning machine, recovers after a failed read and reports setup failure once", async () => {
    const clock = installControlledTimeout(2_000, { label: "remote Kanban setup watch" });
    const record = (snapshot: BuildPipeline, revision: number) => ({
      id: snapshot.id,
      revision,
      snapshot,
    });
    const remoteId = "remote-1";
    const waiting = pipeline({ id: remoteId });
    const failed = pipeline({ ...setupFailure, id: remoteId });
    const route = spyOn(portalStore, "invokeOnNode")
      .mockResolvedValueOnce({ unchanged: false, record: record(waiting, 1), messagePatches: [] })
      .mockRejectedValueOnce(new Error("Builder disconnected"))
      .mockResolvedValueOnce({ unchanged: true, revision: 1 })
      .mockResolvedValueOnce(record(failed, 2));
    try {
      await startKanbanBuildInBackground({
        scope: scope(),
        task,
        selection: selection({ machine: builder }),
        startBuild: mock(async () => remoteId),
      });
      const starts = appCommandStore(kanbanStore).getState;
      expect(starts().buildStarts.get(task.id)?.status).toBe("starting");
      await waitFor(() =>
        expect(route).toHaveBeenCalledWith("builder", "get_build_pipeline", {
          pipelineId: remoteId,
          knownDetailFingerprint: "",
        }),
      );
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await waitFor(() => expect(clock.pendingCount()).toBe(1));
        expect(mockToastError).not.toHaveBeenCalled();
        clock.advance();
      }
      await waitFor(() =>
        expect(starts().buildStarts.get(task.id)).toMatchObject({
          status: "failed",
          error: "Setup script exited 1",
        }),
      );
      expect(route).toHaveBeenLastCalledWith("builder", "get_build_pipeline", {
        pipelineId: remoteId,
        knownRevision: 1,
        knownDetailFingerprint: "",
      });
      expect(mockToastError).toHaveBeenCalledTimes(1);
      expect(mockToastError).toHaveBeenCalledWith(
        'The environment for "Ship it" could not be set up',
        { description: "Setup script exited 1" },
      );
      expect(appCommandStore(buildPipelineStore).getState().pipelines.size).toBe(0);
      clock.assertDrained();
    } finally {
      stopWatchingSetups(scope());
      route.mockRestore();
      clock.restore();
    }
  });
});

describe("watchEnvironmentSetup", () => {
  const scope = () => appCommandScope();
  const setPipeline = (value: BuildPipeline) =>
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map([[value.id, value]]) });

  beforeEach(() => {
    mockToastError.mockClear();
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
  });
  afterEach(() => {
    stopWatchingSetups(scope());
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
    appCommandStore(environmentStore).setState({ environments: [], error: null });
    reconcileEnvironmentLifecycleErrors(scope());
    appCommandStore(kanbanStore).setState({ tasks: [] });
    mock.restore();
  });

  test("toasts when the environment's setup fails after the start returned", () => {
    setPipeline(pipeline({}));
    watchEnvironmentSetup(scope(), "p-1", { title: "Ship it" });
    expect(mockToastError).not.toHaveBeenCalled();
    setPipeline(pipeline(setupFailure));
    expect(mockToastError).toHaveBeenCalledWith(
      'The environment for "Ship it" could not be set up',
      {
        description: "Setup script exited 1",
      },
    );
    // Settled: a later change is not reported again.
    setPipeline(pipeline({ ...setupFailure, error: "again" }));
    expect(mockToastError).toHaveBeenCalledTimes(1);
  });

  test("stops watching quietly once the build is past setup", () => {
    setPipeline(pipeline({}));
    watchEnvironmentSetup(scope(), "p-1", { title: "Ship it" });
    setPipeline(pipeline({ phase: "building" }));
    setPipeline(pipeline(setupFailure));
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test("keeps a paused setup watched and reports an uncontextualized failure after resume", () => {
    setPipeline(pipeline({}));
    watchEnvironmentSetup(scope(), "p-1", { title: "Ship it" });
    setPipeline(pipeline({ phase: "paused", pausedFromPhase: "waiting-for-setup" }));
    setPipeline(pipeline({}));
    setPipeline(pipeline({ phase: "failed", error: "Setup script exited 1" }));
    expect(mockToastError).toHaveBeenCalledTimes(1);
  });

  for (const first of ["lifecycle", "pipeline"] as const) {
    test(`reports one ticket toast when the ${first} projection arrives first`, () => {
      const environment = {
        id: "env-1",
        projectId: "project-1",
        name: "build-env",
        status: "running",
      } as Environment;
      appCommandStore(environmentStore).setState({ environments: [environment] });
      appCommandStore(kanbanStore).setState({
        tasks: [
          kanbanTask({
            id: "task-1",
            title: "Ship it",
            environmentId: environment.id,
            projectId: environment.projectId,
            description: "",
            acceptanceCriteria: "",
            status: "backlog",
            order: 0,
            createdAt: "",
            comments: [],
            images: [],
          }),
        ],
      });
      setPipeline(pipeline({ environmentId: environment.id }));
      watchEnvironmentSetup(scope(), "p-1", { title: "Ship it" });

      const applyLifecycle = () =>
        applyEnvironmentSetupComplete(
          {
            environment_id: environment.id,
            success: false,
            environment: {
              ...environment,
              status: "error",
              setupPhase: "failed",
              lifecycleError: "Workspace setup did not finish",
            },
          },
          scope(),
        );
      const applyPipeline = () =>
        setPipeline(pipeline({ ...setupFailure, environmentId: environment.id }));
      if (first === "lifecycle") {
        applyLifecycle();
        applyPipeline();
      } else {
        applyPipeline();
        applyLifecycle();
      }
      expect(mockToastError).toHaveBeenCalledTimes(1);
      expect(mockToastError.mock.calls[0]?.[0]).toBe(
        'The environment for "Ship it" could not be set up',
      );
    });
  }

  function trackSubscription() {
    const store = appCommandStore(buildPipelineStore);
    const subscribe = store.subscribe;
    const unsubscribe = mock(() => {});
    spyOn(store, "subscribe").mockImplementation((listener) => {
      const dispose = subscribe(listener);
      return () => {
        unsubscribe();
        dispose();
      };
    });
    return { store, unsubscribe };
  }

  test("releases the store subscription when the watched pipeline is removed", () => {
    const { store, unsubscribe } = trackSubscription();
    setPipeline(pipeline({}));
    watchEnvironmentSetup(scope(), "p-1", { title: "Ship it" });
    store.getState().removePipelinesForTask("task-1");
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    setPipeline(pipeline(setupFailure));
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test("evicts the oldest watch at the cap and unsubscribes after the remaining pipelines are removed", () => {
    const { store, unsubscribe } = trackSubscription();
    const pipelines = Array.from({ length: MAX_WATCHED_SETUPS + 1 }, (_, index) =>
      pipeline({ id: `pipeline-${index}` }),
    );
    store.setState({ pipelines: new Map(pipelines.map((value) => [value.id, value])) });
    for (const value of pipelines) watchEnvironmentSetup(scope(), value.id, { title: value.id });
    store.setState({
      pipelines: new Map(
        pipelines.map((value) => [
          value.id,
          value.id === "pipeline-0" ? { ...value, ...setupFailure } : value,
        ]),
      ),
    });
    expect(mockToastError).not.toHaveBeenCalled();
    expect(unsubscribe).not.toHaveBeenCalled();
    store.getState().removePipelinesForTask("task-1");
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
