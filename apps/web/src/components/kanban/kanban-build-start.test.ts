import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { BuildLaunchSelection } from "@/components/build/BuildLaunchDialog";
import { appCommandScope } from "@/lib/node-scope-slots";
import { appCommandStore } from "@/test/app-command-store";
import { kanbanTask } from "@/test/kanban-task";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { kanbanStore } from "@/stores/kanbanStore";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import {
  isEnvironmentSetupFailure,
  kanbanBuildStartOptions,
  kanbanEnvironmentError,
  startKanbanBuildInBackground,
  stopWatchingSetups,
  watchEnvironmentSetup,
} from "./kanban-build-start";

const step = { agent: "claude" as const, model: "opus" };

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
    const machine = { machine: "builder", nodeId: "builder", projectId: "p-2", name: "Builder" };
    expect(kanbanBuildStartOptions(selection({ machine })).machine).toEqual(machine);
    expect(kanbanBuildStartOptions(selection()).machine).toBeUndefined();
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
});

describe("kanbanEnvironmentError", () => {
  test("names the reason a start, a pipeline or an environment failed", () => {
    expect(
      kanbanEnvironmentError({ start: { status: "failed", error: "No Docker", failedAt: "x" } }),
    ).toBe("No Docker");
    expect(kanbanEnvironmentError({ pipeline: pipeline(setupFailure) })).toBe(
      "Setup script exited 1",
    );
    expect(kanbanEnvironmentError({ environmentStatus: "error" })).toBe(
      "The environment reported an error",
    );
    expect(kanbanEnvironmentError({ environmentStatus: "running" })).toBeUndefined();
  });

  test("a start in flight hides every earlier failure", () => {
    expect(
      kanbanEnvironmentError({
        start: { status: "starting", startedAt: "x" },
        pipeline: pipeline(setupFailure),
        environmentStatus: "error",
      }),
    ).toBeUndefined();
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
  });

  test("toasts when the environment's setup fails after the start returned", () => {
    setPipeline(pipeline({}));
    watchEnvironmentSetup(scope(), "p-1", "Ship it");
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
    watchEnvironmentSetup(scope(), "p-1", "Ship it");
    setPipeline(pipeline({ phase: "building" }));
    setPipeline(pipeline(setupFailure));
    expect(mockToastError).not.toHaveBeenCalled();
  });
});
