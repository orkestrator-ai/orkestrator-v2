import { describe, test, expect, beforeEach, mock } from "bun:test";
import { configureLogger } from "@orkestrator/protocol/logger";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { act, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { configStore } from "../../../apps/web/src/stores/configStore";
import { buildPipelineStore } from "../../../apps/web/src/stores/buildPipelineStore";
import { environmentStore } from "../../../apps/web/src/stores/environmentStore";
import { claudeOptionsStore } from "../../../apps/web/src/stores/claudeOptionsStore";
import { uiStore } from "../../../apps/web/src/stores/uiStore";
import { useErrorDialogStore } from "../../../apps/web/src/stores/errorDialogStore";
import { projectStore } from "../../../apps/web/src/stores/projectStore";

import { paneLayoutStore } from "../../../apps/web/src/stores/paneLayoutStore";
import { mockToastError, mockToastInfo, mockToastSuccess } from "../../mocks/sonner";
import type {
  Environment,
  EnvironmentType,
  NetworkAccessMode,
  PortMapping,
  StartEnvironmentResult,
} from "../../../apps/web/src/types";
import { createMockEnvironment, createMockProject } from "../utils/testFactories";
import {
  DEFAULT_TERMINAL_APPEARANCE,
  DEFAULT_TERMINAL_SCROLLBACK,
} from "../../../apps/web/src/constants/terminal";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function seedBuildPipeline(environmentId: string): string {
  const id = "pipeline-1";
  appCommandStore(buildPipelineStore)
    .getState()
    .replacePipeline({
      id,
      taskId: "task-1",
      projectId: "project-1",
      environmentId,
      environmentType: "local",
      agentType: "claude",
      phase: "building",
      sessions: [],
      currentSessionIndex: -1,
      iteration: 0,
      maxIterations: 3,
      createdAt: "2026-07-29T08:00:00.000Z",
      taskTitle: "Task",
      taskSnapshot: {
        title: "Task",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        images: [],
      },
      source: { type: "kanban", taskId: "task-1" },
      backendRevision: 1,
      controller: "backend",
    });
  return id;
}

// Mock backend module BEFORE importing the hook
const mockGetEnvironments = mock<(projectId: string) => Promise<Environment[]>>(() =>
  Promise.resolve([]),
);
const mockGetEnvironmentSnapshots = mock<(projectId: string) => Promise<Environment[]>>(() =>
  Promise.resolve([]),
);
const mockGetEnvironment = mock<(environmentId: string) => Promise<Environment | null>>(() =>
  Promise.resolve(null),
);
const mockGetEnvironmentSetupSession = mock(() => Promise.resolve(null));
const mockCreateEnvironment = mock<
  (
    projectId: string,
    name?: string,
    networkAccessMode?: NetworkAccessMode,
    initialPrompt?: string,
    portMappings?: PortMapping[],
    environmentType?: EnvironmentType,
    namingPrompt?: string,
    buildPipelineId?: string,
  ) => Promise<Environment>
>((projectId) =>
  Promise.resolve(createMockEnvironment({ id: "new-env-id", projectId, name: "test-env" })),
);
const mockForkEnvironment = mock<
  (environmentId: string, environmentType: EnvironmentType) => Promise<Environment>
>((_environmentId, environmentType) =>
  Promise.resolve(
    createMockEnvironment({
      id: "forked-env-id",
      projectId: "project-1",
      name: "test-env-fork",
      environmentType,
      delegationBaseCommit: "a".repeat(40),
      delegationBaseBranch: "main",
    }),
  ),
);
const mockDeleteEnvironment = mock<(environmentId: string) => Promise<void>>(() =>
  Promise.resolve(),
);
const mockStartEnvironment = mock<(environmentId: string) => Promise<StartEnvironmentResult>>(() =>
  Promise.resolve({}),
);
const mockStartEnvironmentInBackground = mock<(environmentId: string) => Promise<void>>(() =>
  Promise.resolve(),
);
const mockRestartEnvironment = mock((id: string) => mockGetEnvironment(id));
const mockStopEnvironment = mock<(environmentId: string) => Promise<void>>(() => Promise.resolve());
const mockSyncEnvironmentStatus = mock<(environmentId: string) => Promise<Environment>>(
  (environmentId) =>
    Promise.resolve(
      createMockEnvironment({ id: environmentId, containerId: "container-123", status: "running" }),
    ),
);
const mockReorderEnvironments = mock<
  (projectId: string, environmentIds: string[]) => Promise<Environment[]>
>(() => Promise.resolve([]));
const mockUpdatePortMappings = mock<
  (environmentId: string, portMappings: PortMapping[]) => Promise<Environment>
>((environmentId) => Promise.resolve(createMockEnvironment({ id: environmentId })));
const mockClearEnvironmentPr = mock<(environmentId: string) => Promise<void>>(() =>
  Promise.resolve(),
);

mock.module("@/lib/backend", () => ({
  getEnvironments: mockGetEnvironments,
  getEnvironmentSnapshots: mockGetEnvironmentSnapshots,
  // `loadEnvironments` reads conditionally (plan item 2005, PL-1); these
  // answer as a backend without revisions would, through the list mocks.
  getEnvironmentsConditional: async (projectId: string) => ({
    status: "changed" as const,
    rows: await mockGetEnvironments(projectId),
    knowledge: null,
  }),
  getEnvironmentSnapshotsConditional: async (projectId: string) => ({
    status: "changed" as const,
    rows: await mockGetEnvironmentSnapshots(projectId),
    knowledge: null,
  }),
  getEnvironment: mockGetEnvironment,
  getEnvironmentSetupSession: mockGetEnvironmentSetupSession,
  createEnvironment: mockCreateEnvironment,
  forkEnvironment: mockForkEnvironment,
  deleteEnvironment: mockDeleteEnvironment,
  startEnvironment: mockStartEnvironment,
  startEnvironmentInBackground: mockStartEnvironmentInBackground,
  restartEnvironment: mockRestartEnvironment,
  stopEnvironment: mockStopEnvironment,
  syncEnvironmentStatus: mockSyncEnvironmentStatus,
  reorderEnvironments: mockReorderEnvironments,
  updatePortMappings: mockUpdatePortMappings,
  clearEnvironmentPr: mockClearEnvironmentPr,
}));

// Capture the event listener callback registered via listen()
import { listen } from "@/lib/native/events";
const mockListen = listen as ReturnType<typeof mock>;

// The suite seeds the app command scope's stores (appCommandStore).
import { appCommandScope } from "@/lib/node-scope-slots";

// Import hook AFTER mocking
import {
  reconcileEnvironmentSetupSnapshots,
  useEnvironmentLifecycleService,
  useEnvironments,
} from "../../../apps/web/src/hooks/useEnvironments";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

describe("useEnvironments", () => {
  beforeEach(() => {
    // Reset store between tests
    appCommandStore(environmentStore).setState({
      environments: [],
      isLoading: false,
      error: null,
      deletingEnvironments: new Set(),
    });
    appCommandStore(uiStore).setState({
      selectedProjectId: null,
      selectedEnvironmentId: null,
      recentProjectIds: [],
      collapsedProjects: [],
      selectedEnvironmentIds: [],
    });
    appCommandStore(paneLayoutStore).setState({
      environments: new Map(),
      activeEnvironmentId: null,
    });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });
    useErrorDialogStore.setState({ error: null });
    appCommandStore(projectStore).setState({ projects: [] });
    appCommandStore(claudeOptionsStore).setState({ options: {} });
    appCommandStore(configStore).setState({
      config: {
        version: "1.0",
        global: {
          containerResources: { cpuCores: 2, memoryGb: 4 },
          envFilePatterns: [".env.local", ".env"],
          allowedDomains: [],
          terminalAppearance: { ...DEFAULT_TERMINAL_APPEARANCE },
          terminalScrollback: DEFAULT_TERMINAL_SCROLLBACK,
        },
        repositories: {},
      },
      isLoading: false,
      error: null,
    });

    // Reset mocks
    mockGetEnvironments.mockClear();
    mockGetEnvironmentSnapshots.mockClear();
    mockGetEnvironment.mockClear();
    mockGetEnvironmentSetupSession.mockClear();
    mockCreateEnvironment.mockClear();
    mockForkEnvironment.mockClear();
    mockDeleteEnvironment.mockClear();
    mockStartEnvironment.mockClear();
    mockStartEnvironmentInBackground.mockClear();
    mockRestartEnvironment.mockReset();
    mockRestartEnvironment.mockImplementation((id: string) => mockGetEnvironment(id));
    mockStopEnvironment.mockClear();
    mockSyncEnvironmentStatus.mockClear();
    mockReorderEnvironments.mockClear();
    mockUpdatePortMappings.mockClear();
    mockClearEnvironmentPr.mockClear();
    mockListen.mockClear();
    mockToastSuccess.mockClear();

    // Reset to default implementations
    mockGetEnvironments.mockImplementation(() => Promise.resolve([]));
    mockGetEnvironmentSnapshots.mockImplementation(() => Promise.resolve([]));
    mockGetEnvironment.mockImplementation(() => Promise.resolve(null));
    mockGetEnvironmentSetupSession.mockImplementation(() => Promise.resolve(null));
    mockCreateEnvironment.mockImplementation((projectId) =>
      Promise.resolve(createMockEnvironment({ id: "new-env-id", projectId, name: "test-env" })),
    );
    mockForkEnvironment.mockImplementation((_environmentId, environmentType) =>
      Promise.resolve(
        createMockEnvironment({
          id: "forked-env-id",
          projectId: "project-1",
          name: "test-env-fork",
          environmentType,
          delegationBaseCommit: "a".repeat(40),
          delegationBaseBranch: "main",
        }),
      ),
    );
    mockDeleteEnvironment.mockImplementation(() => Promise.resolve());
    mockStartEnvironment.mockImplementation(() => Promise.resolve({}));
    mockStartEnvironmentInBackground.mockImplementation(() => Promise.resolve());
    mockStopEnvironment.mockImplementation(() => Promise.resolve());
    mockSyncEnvironmentStatus.mockImplementation((environmentId) =>
      Promise.resolve(
        createMockEnvironment({
          id: environmentId,
          containerId: "container-123",
          status: "running",
        }),
      ),
    );
    mockReorderEnvironments.mockImplementation(() => Promise.resolve([]));
    mockUpdatePortMappings.mockImplementation((environmentId) =>
      Promise.resolve(createMockEnvironment({ id: environmentId })),
    );
    mockClearEnvironmentPr.mockImplementation(() => Promise.resolve());
    mockListen.mockImplementation(() => Promise.resolve(() => {}));
  });

  test("returns empty environments when no projectId", () => {
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    expect(result.current.environments).toEqual([]);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  test("loads environments when projectId is provided", async () => {
    const mockEnvs: Environment[] = [
      createMockEnvironment({ id: "env-1", projectId: "project-1", name: "test-env-1" }),
    ];
    mockGetEnvironments.mockImplementation(() => Promise.resolve(mockEnvs));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.environments).toHaveLength(1);
    });

    expect(mockGetEnvironments).toHaveBeenCalledWith("project-1");
    expect(result.current.environments[0]?.id).toBe("env-1");
  });

  test("does not discard an environment created after a snapshot request began", async () => {
    const snapshot = createDeferred<Environment[]>();
    mockGetEnvironmentSnapshots.mockImplementation(() => snapshot.promise);
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    let refreshPromise!: Promise<void>;
    act(() => {
      refreshPromise = result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });
    expect(mockGetEnvironmentSnapshots).toHaveBeenCalledWith("project-1");

    let environment!: Environment;
    await act(async () => {
      environment = await result.current.createEnvironment(
        "project-1",
        undefined,
        "full",
        undefined,
        undefined,
        "local",
        undefined,
        "pipeline-1",
      );
    });

    await act(async () => {
      snapshot.resolve([]);
      await refreshPromise;
    });

    expect(appCommandStore(environmentStore).getState().getEnvironmentById(environment.id)).toEqual(
      environment,
    );
  });

  test("does not discard an environment when a snapshot runs during creation", async () => {
    const creation = createDeferred<Environment>();
    const snapshot = createDeferred<Environment[]>();
    mockCreateEnvironment.mockImplementation(() => creation.promise);
    mockGetEnvironmentSnapshots.mockImplementation(() => snapshot.promise);
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    let creationPromise!: Promise<Environment>;
    act(() => {
      creationPromise = result.current.createEnvironment(
        "project-1",
        undefined,
        "full",
        undefined,
        undefined,
        "local",
        undefined,
        "pipeline-1",
      );
    });
    expect(mockCreateEnvironment).toHaveBeenCalled();

    let refreshPromise!: Promise<void>;
    act(() => {
      refreshPromise = result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });
    expect(mockGetEnvironmentSnapshots).toHaveBeenCalledWith("project-1");

    const environment = createMockEnvironment({
      id: "env-created",
      projectId: "project-1",
      environmentType: "local",
      buildPipelineId: "pipeline-1",
    });
    await act(async () => {
      creation.resolve(environment);
      await creationPromise;
    });

    await act(async () => {
      snapshot.resolve([]);
      await refreshPromise;
    });

    expect(appCommandStore(environmentStore).getState().getEnvironmentById(environment.id)).toEqual(
      environment,
    );
  });

  test("silently refreshes read-only snapshots without changing loading or error state", async () => {
    const refreshedEnvironment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "created-in-another-client",
    });
    mockGetEnvironmentSnapshots.mockImplementation(() => Promise.resolve([refreshedEnvironment]));
    appCommandStore(environmentStore).setState({
      error: "Existing visible error",
      isLoading: false,
    });

    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await act(async () => {
      await result.current.loadEnvironments("project-1", { silent: true, reconcileStatus: false });
    });

    expect(result.current.allEnvironments).toEqual([refreshedEnvironment]);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe("Existing visible error");
    expect(mockGetEnvironmentSnapshots).toHaveBeenCalledWith("project-1");
    expect(mockGetEnvironments).not.toHaveBeenCalled();
  });

  test("keeps visible state unchanged when a silent snapshot refresh fails", async () => {
    const logs = captureLogs();
    mockGetEnvironmentSnapshots.mockImplementation(() =>
      Promise.reject(new Error("snapshot unavailable")),
    );
    appCommandStore(environmentStore).setState({
      error: "Existing visible error",
      isLoading: false,
    });
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    try {
      await act(async () => {
        await result.current.loadEnvironments("project-1", {
          silent: true,
          reconcileStatus: false,
        });
      });
    } finally {
      logs.restore();
    }

    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe("Existing visible error");
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "warn",
        area: "web.environment",
        event: "list.refresh-failed",
        fields: expect.objectContaining({
          projectId: "project-1",
          error: expect.objectContaining({ message: "snapshot unavailable" }),
        }),
      }),
    );
  });

  test("createEnvironment creates an environment successfully", async () => {
    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let createdEnv: Environment | undefined;
    await act(async () => {
      createdEnv = await result.current.createEnvironment("project-1");
    });

    expect(mockCreateEnvironment.mock.calls[0]![0]).toBe("project-1");
    expect(createdEnv?.id).toBe("new-env-id");
    expect(result.current.allEnvironments).toHaveLength(1);
    expect(result.current.error).toBeNull();
    // lastEnvironmentType is backend-owned: the create command records it and
    // the resulting config announcement refreshes the store.
    expect(
      appCommandStore(configStore).getState().config.repositories["project-1"]?.lastEnvironmentType,
    ).toBeUndefined();
  });

  test("createEnvironment forwards optional creation parameters", async () => {
    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));
    const portMappings = [{ hostPort: 5173, containerPort: 5173, protocol: "tcp" as const }];

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.createEnvironment(
        "project-1",
        undefined,
        "restricted",
        undefined,
        portMappings,
        "containerized",
        "Build task\n\nShip the feature",
      );
    });

    expect(mockCreateEnvironment).toHaveBeenCalledWith(
      "project-1",
      undefined,
      "restricted",
      undefined,
      portMappings,
      "containerized",
      "Build task\n\nShip the feature",
      undefined,
    );
  });

  test("forkEnvironment creates an environment from the source", async () => {
    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let forked: Environment | undefined;
    await act(async () => {
      forked = await result.current.forkEnvironment("env-1", "local");
    });

    expect(mockForkEnvironment).toHaveBeenCalledWith("env-1", "local");
    expect(forked?.id).toBe("forked-env-id");
    expect(forked?.environmentType).toBe("local");
    expect(
      result.current.allEnvironments.some((environment) => environment.id === "forked-env-id"),
    ).toBe(true);
    expect(
      appCommandStore(configStore).getState().config.repositories["project-1"]?.lastEnvironmentType,
    ).toBeUndefined();
  });

  test("forkEnvironment sets error, toasts, and cleans up creation state on failure", async () => {
    const existing = createMockEnvironment({ id: "env-1", projectId: "project-1" });
    appCommandStore(environmentStore).setState({
      environments: [existing],
      isLoading: false,
      error: null,
    });
    mockForkEnvironment.mockImplementation(() => Promise.reject(new Error("Failed to fork")));
    mockGetEnvironmentSnapshots.mockImplementation(() => Promise.resolve([]));
    mockToastError.mockClear();

    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.forkEnvironment("env-1", "local");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    expect(thrownError?.message).toBe("Failed to fork");
    expect(result.current.error).toBe("Failed to fork");
    expect(mockToastError).toHaveBeenCalledWith("Failed to fork environment", expect.any(Object));
    expect(
      result.current.allEnvironments.some((environment) => environment.id === "forked-env-id"),
    ).toBe(false);

    await act(async () => {
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });

    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1"),
    ).toBeUndefined();
  });

  test("createEnvironment sets error on failure", async () => {
    const expectedError = new Error("Failed to create");
    mockCreateEnvironment.mockImplementation(() => Promise.reject(expectedError));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.createEnvironment("project-1");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    // Verify the correct error was thrown
    expect(thrownError).toBeDefined();
    expect(thrownError?.message).toBe("Failed to create");

    expect(result.current.error).toBe("Failed to create");
  });

  test("deleteEnvironment deletes an environment successfully", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));
    const pipelineId = seedBuildPipeline("env-1");

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.deleteEnvironment("env-1");
    });

    expect(mockDeleteEnvironment).toHaveBeenCalledWith("env-1");
    expect(result.current.allEnvironments).toHaveLength(0);
    expect(result.current.error).toBeNull();
    expect(appCommandStore(buildPipelineStore).getState().pipelines.has(pipelineId)).toBe(false);
  });

  test("deleteEnvironment activates the project as soon as cleanup starts", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
    });
    const deferred = createDeferred<void>();
    mockDeleteEnvironment.mockImplementationOnce(() => deferred.promise);
    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });
    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));
    appCommandStore(uiStore).setState({
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-1",
      collapsedProjects: ["project-1"],
    });

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let deletePromise: Promise<void> = Promise.resolve();
    act(() => {
      deletePromise = result.current.deleteEnvironment("env-1");
    });

    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
    expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-1");
    expect(appCommandStore(uiStore).getState().collapsedProjects).toEqual([]);

    deferred.resolve();
    await act(async () => {
      await deletePromise;
    });
  });

  test("deleteEnvironment drops the environment and its unread marker with it", async () => {
    const deleted = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
      hasUnreadWork: true,
    });
    const kept = createMockEnvironment({
      id: "env-keep",
      projectId: "project-1",
      name: "keep",
      hasUnreadWork: true,
    });

    appCommandStore(environmentStore).setState({
      environments: [deleted, kept],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([deleted, kept]));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.deleteEnvironment("env-1");
    });

    // The marker is a field on the record, so there is nothing left to prune.
    expect(
      appCommandStore(environmentStore)
        .getState()
        .environments.filter((environment) => environment.hasUnreadWork)
        .map((environment) => environment.id),
    ).toEqual(["env-keep"]);
  });

  test("deleteEnvironment keeps the environment and its work when the backend delete fails", async () => {
    mockDeleteEnvironment.mockImplementation(() => Promise.reject(new Error("Failed to delete")));

    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });
    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));
    appCommandStore(uiStore).setState({
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-1",
    });
    const pipelineId = seedBuildPipeline("env-1");

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await expect(result.current.deleteEnvironment("env-1")).rejects.toThrow("Failed to delete");
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith("Failed to delete environment", {
      description: expect.stringContaining("Failed to delete"),
      action: { label: "Details", onClick: expect.any(Function) },
    });
    const toastOptions = mockToastError.mock.calls[0]![1] as {
      description: string;
      action: { onClick: () => void };
    };
    expect(toastOptions.description).toContain("test-env");
    act(() => {
      toastOptions.action!.onClick();
    });
    expect(useErrorDialogStore.getState().error?.title).toBe("Failed to delete environment");
    expect(useErrorDialogStore.getState().error?.message).toBe("Failed to delete");
    expect(appCommandStore(environmentStore).getState().getEnvironmentById("env-1")).toBeDefined();
    expect(appCommandStore(buildPipelineStore).getState().pipelines.has(pipelineId)).toBe(true);
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-1");
  });

  test("deleteEnvironment leaves immediately even when a stale merge-cleanup error is present", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
      cleanupAfterMergeError: "delete failed",
      lifecycleOperation: "deleting",
      deletionRequestedAt: "2026-01-02T00:00:00.000Z",
    });
    const deferred = createDeferred<void>();
    mockDeleteEnvironment.mockImplementationOnce(() => deferred.promise);
    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });
    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));
    appCommandStore(uiStore).setState({
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-1",
    });

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let deletePromise: Promise<void> = Promise.resolve();
    act(() => {
      deletePromise = result.current.deleteEnvironment("env-1");
    });

    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
    expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-1");

    deferred.resolve();
    await act(async () => {
      await deletePromise;
    });
  });

  test("deleteEnvironment sets error on failure", async () => {
    const expectedError = new Error("Failed to delete");
    mockDeleteEnvironment.mockImplementation(() => Promise.reject(expectedError));

    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.deleteEnvironment("env-1");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    // Verify the correct error was thrown
    expect(thrownError).toBeDefined();
    expect(thrownError?.message).toBe("Failed to delete");

    expect(result.current.error).toBe("Failed to delete");
    expect(result.current.allEnvironments).toHaveLength(1);
  });

  test.each([
    ["startEnvironment", "start", "start"],
    ["stopEnvironment", "stop", "stop"],
    ["restartEnvironment", "restart", "stop"],
    ["restartEnvironment", "restart", "start"],
    ["deleteEnvironment", "delete", "delete"],
  ] as const)(
    "%s retains error context after switching projects (%s, failing %s)",
    async (operation, verb, failingStep) => {
      const environment = createMockEnvironment({
        id: "env-origin",
        projectId: "project-origin",
        name: "Original environment",
        status: "running",
      });
      const otherEnvironment = createMockEnvironment({
        id: "env-other",
        projectId: "project-other",
        name: "Other environment",
      });
      appCommandStore(projectStore).setState({
        projects: [
          createMockProject({ id: environment.projectId, name: "Original project" }),
          createMockProject({ id: otherEnvironment.projectId, name: "Other project" }),
        ],
      });
      appCommandStore(environmentStore).setState({ environments: [environment, otherEnvironment] });
      appCommandStore(uiStore).setState({
        selectedProjectId: environment.projectId,
        selectedEnvironmentId: environment.id,
      });
      mockGetEnvironments.mockImplementation((projectId) =>
        Promise.resolve(projectId === environment.projectId ? [environment] : [otherEnvironment]),
      );
      const failure = createDeferred<never>();
      const failingBackend =
        operation === "restartEnvironment"
          ? mockRestartEnvironment
          : {
              start: mockStartEnvironment,
              stop: mockStopEnvironment,
              delete: mockDeleteEnvironment,
            }[failingStep];
      failingBackend.mockImplementation(() => failure.promise);
      const { result, rerender } = renderHookInAppCommandScope(
        ({ projectId }) => useEnvironments(projectId),
        {
          initialProps: { projectId: environment.projectId },
        },
      );
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      const initialPrompt = "Keep this initial prompt available for recovery";
      const message = `Provisioning failed: ${"x".repeat(80)}`;
      let outcome!: Promise<unknown>;
      act(() => {
        const pending =
          operation === "startEnvironment"
            ? result.current.startEnvironment(environment.id, initialPrompt)
            : result.current[operation](environment.id);
        // Handle rejection immediately while the backend call is still pending.
        outcome = pending.then(
          () => undefined,
          (error: unknown) => error,
        );
      });
      await waitFor(() => expect(failingBackend).toHaveBeenCalledWith(environment.id));

      act(() => {
        appCommandStore(uiStore).setState({
          selectedProjectId: otherEnvironment.projectId,
          selectedEnvironmentId: otherEnvironment.id,
        });
      });
      rerender({ projectId: otherEnvironment.projectId });
      await waitFor(() => expect(result.current.environments[0]?.id).toBe(otherEnvironment.id));
      await act(async () => {
        failure.reject(new Error(message));
        expect(await outcome).toMatchObject({ message });
      });

      expect(mockToastError).toHaveBeenCalledTimes(1);
      expect(mockToastError).toHaveBeenCalledWith(`Failed to ${verb} environment`, {
        description: `Original project / Original environment: Provisioning failed: ${"x".repeat(29)}...`,
        action: { label: "Details", onClick: expect.any(Function) },
      });
      const toastOptions = mockToastError.mock.calls[0]?.[1] as {
        action: { onClick: () => void };
      };
      act(() => {
        // Details must retain the toast's identity even if its source disappears later.
        appCommandStore(environmentStore).setState({ environments: [otherEnvironment] });
        appCommandStore(projectStore).setState({ projects: [] });
        toastOptions.action.onClick();
      });
      expect(useErrorDialogStore.getState().error).toMatchObject({
        title: `Failed to ${verb} environment`,
        message,
        initialPrompt: operation === "startEnvironment" ? initialPrompt : undefined,
        context: { project: "Original project", environment: "Original environment" },
      });
    },
  );

  test.each([true, false])(
    "start failure falls back to environment identity without a project (environment exists: %s)",
    async (environmentExists) => {
      if (environmentExists) {
        appCommandStore(environmentStore).setState({
          environments: [createMockEnvironment({ id: "env-orphan", name: "Orphan environment" })],
        });
      }
      mockStartEnvironment.mockRejectedValue(new Error("Start rejected"));
      const { result } = renderHookInAppCommandScope(() => useEnvironments(null));
      await act(async () => {
        await expect(result.current.startEnvironment("env-orphan")).rejects.toThrow(
          "Start rejected",
        );
      });

      const identity = environmentExists ? "Orphan environment" : "env-orphan";
      expect(mockToastError).toHaveBeenCalledTimes(1);
      expect(mockToastError.mock.calls[0]?.[1]).toMatchObject({
        description: `${identity}: Start rejected`,
      });
      const toastOptions = mockToastError.mock.calls[0]?.[1] as {
        action: { onClick: () => void };
      };
      act(() => toastOptions.action.onClick());
      expect(useErrorDialogStore.getState().error).toMatchObject({
        title: "Failed to start environment",
        message: "Start rejected",
        initialPrompt: undefined,
        context: { project: undefined, environment: identity },
      });
    },
  );

  test("startEnvironment starts an environment and updates status", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
      containerId: "container-123",
      status: "stopped",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));
    mockGetEnvironment.mockImplementation(() =>
      Promise.resolve(createMockEnvironment({ ...existingEnv, status: "running" })),
    );

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.startEnvironment("env-1");
    });

    expect(mockStartEnvironment).toHaveBeenCalledWith("env-1");
    expect(mockGetEnvironment).toHaveBeenCalledWith("env-1");
  });

  test("hands background starts to the backend without awaiting Docker provisioning", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-background",
      projectId: "project-1",
      status: "stopped",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    mockGetEnvironments.mockResolvedValue([existingEnv]);

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => {
      await result.current.startEnvironment("env-background", "Launch after setup", {
        background: true,
        silent: true,
      });
    });

    expect(mockStartEnvironmentInBackground).toHaveBeenCalledWith("env-background");
    expect(mockStartEnvironment).not.toHaveBeenCalled();
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-background")?.status,
    ).toBe("creating");
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-background")?.setupPhase,
    ).not.toBe("ready");
  });

  test("never reports success for a background start, even without silent", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-background-not-silent",
      projectId: "project-1",
      status: "stopped",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    mockGetEnvironments.mockResolvedValue([existingEnv]);

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => {
      await result.current.startEnvironment(existingEnv.id, undefined, { background: true });
    });

    // Acceptance is not completion. "Environment started" here would be a claim
    // the backend has not yet earned; the real outcome arrives through the
    // persisted status and lifecycleError.
    expect(mockStartEnvironmentInBackground).toHaveBeenCalledWith(existingEnv.id);
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  test("reports background admission failures without claiming setup readiness", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-background-rejected",
      projectId: "project-1",
      status: "stopped",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    mockStartEnvironmentInBackground.mockRejectedValue(new Error("background start rejected"));
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.startEnvironment(existingEnv.id, undefined, {
          background: true,
          silent: true,
        });
      });
    } catch (error) {
      thrownError = error as Error;
    }

    const state = appCommandStore(environmentStore).getState();
    expect(thrownError?.message).toBe("background start rejected");
    expect(state.getEnvironmentById(existingEnv.id)?.setupPhase).not.toBe("ready");
    expect(state.getEnvironmentById(existingEnv.id)?.status).toBe("error");
    expect(mockToastError).toHaveBeenCalledWith("Failed to start environment", expect.any(Object));
  });

  test("reports a retry's durable failure after a background admission rejection", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-background-reject-retry",
      projectId: "project-1",
      status: "stopped",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    let admission = 0;
    mockStartEnvironmentInBackground.mockImplementation(() => {
      admission += 1;
      return admission === 1
        ? Promise.reject(new Error("background start rejected"))
        : Promise.resolve();
    });
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await act(async () => {
      await expect(
        result.current.startEnvironment(existingEnv.id, undefined, {
          background: true,
          silent: true,
        }),
      ).rejects.toThrow("background start rejected");
    });
    expect(mockToastError).toHaveBeenCalledTimes(1);

    await act(async () => {
      await result.current.startEnvironment(existingEnv.id, undefined, {
        background: true,
        silent: true,
      });
    });

    mockGetEnvironmentSnapshots.mockResolvedValue([
      {
        ...existingEnv,
        status: "error",
        lifecycleError: "Environment start failed.",
      },
    ]);
    await act(async () => {
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });

    // The admission failure is immediate and the retry's backend-owned failure
    // is durable. Each outcome is reported once.
    expect(mockToastError).toHaveBeenCalledTimes(2);
    expect(appCommandStore(environmentStore).getState().error).toBe("Environment start failed.");
  });

  test("does not let a pre-retry snapshot restore the prior lifecycle failure", async () => {
    const environment = createMockEnvironment({
      id: "env-stale-retry-snapshot",
      projectId: "project-1",
      status: "error",
      lifecycleError: "Environment start failed.",
      pendingAgentLaunch: true,
    });
    const staleSnapshot = createDeferred<Environment[]>();
    appCommandStore(environmentStore).setState({
      environments: [environment],
    });
    mockGetEnvironmentSnapshots.mockImplementation(() => staleSnapshot.promise);
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    let loadPromise!: Promise<void>;
    act(() => {
      loadPromise = result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });
    await waitFor(() => expect(mockGetEnvironmentSnapshots).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.startEnvironment(environment.id, undefined, {
        background: true,
        silent: true,
      });
    });
    await act(async () => {
      staleSnapshot.resolve([environment]);
      await loadPromise;
    });

    const state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById(environment.id)).toMatchObject({
      status: "creating",
      lifecycleError: null,
      pendingAgentLaunch: true,
    });
    expect(state.getEnvironmentById(environment.id)?.setupPhase).not.toBe("ready");
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test("startEnvironment projects authoritative ready state when there are no setup commands", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "local-env",
      containerId: null,
      status: "stopped",
      environmentType: "local",
      worktreePath: undefined,
    });
    const startedEnv = createMockEnvironment({
      ...existingEnv,
      status: "running",
      worktreePath: "/tmp/local-env",
      setupScriptsComplete: true,
      setupPhase: "ready",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));
    mockStartEnvironment.mockImplementation(() => Promise.resolve({}));
    mockGetEnvironment.mockImplementation(() => Promise.resolve(startedEnv));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.startEnvironment("env-1");
    });

    const state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById("env-1")).toMatchObject({
      setupScriptsComplete: true,
      setupPhase: "ready",
    });
  });

  test("startEnvironment does not clobber completed backend setup with a stale started result", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "local-env",
      containerId: null,
      status: "stopped",
      environmentType: "local",
      worktreePath: undefined,
      setupScriptsComplete: false,
      setupPhase: "pending",
    });
    const completedEnv = createMockEnvironment({
      ...existingEnv,
      status: "running",
      worktreePath: "/tmp/local-env",
      setupScriptsComplete: true,
      setupPhase: "ready",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));
    mockStartEnvironment.mockImplementation(() =>
      Promise.resolve({
        setupStarted: true,
        setupSessionId: "env-1:setup",
      }),
    );
    mockGetEnvironment.mockImplementation(() => Promise.resolve(completedEnv));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.startEnvironment("env-1");
    });

    const state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById("env-1")).toMatchObject({
      setupScriptsComplete: true,
      setupPhase: "ready",
    });
  });

  test("startEnvironment keeps an authoritative completion event handled mid-flight", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "local-env",
      containerId: null,
      status: "stopped",
      environmentType: "local",
      worktreePath: undefined,
      setupScriptsComplete: false,
      setupPhase: "pending",
    });
    const refreshedEnv = createMockEnvironment({
      ...existingEnv,
      status: "running",
      worktreePath: "/tmp/local-env",
      setupScriptsComplete: false,
      setupPhase: "running",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));
    mockStartEnvironment.mockImplementation(() =>
      Promise.resolve({
        setupStarted: true,
        setupSessionId: "env-1:setup",
      }),
    );
    // Simulate a setup-completion event landing while startEnvironment awaits
    // its follow-up read. The event's full environment is authoritative.
    mockGetEnvironment.mockImplementation(() => {
      const store = appCommandStore(environmentStore).getState();
      store.updateEnvironment("env-1", {
        setupScriptsComplete: true,
        setupPhase: "ready",
      });
      return Promise.resolve({
        ...refreshedEnv,
        setupScriptsComplete: true,
        setupPhase: "ready",
      });
    });

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.startEnvironment("env-1");
    });

    const state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById("env-1")).toMatchObject({
      setupScriptsComplete: true,
      setupPhase: "ready",
    });
  });

  test("start lines carry ids and status, never names, branches or paths", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "secret-environment-name",
      branch: "secret-branch",
      worktreePath: "/secret/worktree",
      status: "stopped",
    });
    appCommandStore(environmentStore).setState({
      environments: [environment],
      isLoading: false,
      error: null,
    });
    mockGetEnvironments.mockImplementation(() => Promise.resolve([environment]));
    mockStartEnvironment.mockImplementation(() =>
      Promise.resolve({ setupStarted: true, setupSessionId: "env-1:setup" }),
    );
    mockGetEnvironment.mockImplementation(() =>
      Promise.resolve({ ...environment, status: "running" }),
    );
    const logs = captureLogs();
    configureLogger({ level: "debug" });

    try {
      const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));
      await act(async () => {
        await result.current.startEnvironment("env-1");
      });
    } finally {
      logs.restore();
    }

    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "info",
        area: "web.environment",
        event: "start.snapshot-read",
        fields: expect.objectContaining({
          environmentId: "env-1",
          status: "stopped",
          hasWorktree: true,
        }),
      }),
    );
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "debug",
        area: "web.environment",
        event: "start.environment-refreshed",
        fields: expect.objectContaining({
          environmentId: "env-1",
          status: "running",
        }),
      }),
    );
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "info",
        area: "terminal.setup",
        event: "session.bind-from-environment",
        fields: expect.objectContaining({
          environmentId: "env-1",
          nextSessionId: "env-1:setup",
        }),
      }),
    );
    expect(logs.lines.join("\n")).not.toContain("secret");
  });

  test("startEnvironment sets error on failure", async () => {
    const expectedError = new Error("Failed to start");
    mockStartEnvironment.mockImplementation(() => Promise.reject(expectedError));

    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
      containerId: "container-123",
      status: "stopped",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.startEnvironment("env-1");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    // Verify the correct error was thrown
    expect(thrownError).toBeDefined();
    expect(thrownError?.message).toBe("Failed to start");

    expect(result.current.error).toBe("Failed to start");
    // Status should be set to error
    expect(result.current.allEnvironments[0]?.status).toBe("error");
  });

  test("stopEnvironment stops an environment and updates status", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
      containerId: "container-123",
      status: "running",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.stopEnvironment("env-1");
    });

    expect(mockStopEnvironment).toHaveBeenCalledWith("env-1");
    expect(result.current.allEnvironments[0]?.status).toBe("stopped");
  });

  test("stopEnvironment sets error on failure", async () => {
    const expectedError = new Error("Failed to stop");
    mockStopEnvironment.mockImplementation(() => Promise.reject(expectedError));

    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
      containerId: "container-123",
      status: "running",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.stopEnvironment("env-1");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    // Verify the correct error was thrown
    expect(thrownError).toBeDefined();
    expect(thrownError?.message).toBe("Failed to stop");

    expect(result.current.error).toBe("Failed to stop");
  });

  test("syncEnvironmentStatus updates environment data", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
      containerId: null,
      status: "stopped",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    await act(async () => {
      await result.current.syncEnvironmentStatus("env-1");
    });

    expect(mockSyncEnvironmentStatus).toHaveBeenCalledWith("env-1");
    // The mock returns a running status with containerId
    expect(result.current.allEnvironments[0]?.status).toBe("running");
    expect(result.current.allEnvironments[0]?.containerId).toBe("container-123");
  });

  test("syncEnvironmentStatus leaves state unchanged when synchronization fails", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    mockSyncEnvironmentStatus.mockImplementation(() =>
      Promise.reject(new Error("docker unavailable")),
    );
    const logs = captureLogs();
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    try {
      let synced: Environment | undefined;
      await act(async () => {
        synced = await result.current.syncEnvironmentStatus("env-1");
      });
      expect(synced).toBeUndefined();
    } finally {
      logs.restore();
    }

    expect(result.current.allEnvironments).toEqual([existingEnv]);
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "error",
        area: "web.environment",
        event: "status-sync.failed",
        fields: expect.objectContaining({
          environmentId: "env-1",
          error: expect.objectContaining({ message: "docker unavailable" }),
        }),
      }),
    );
  });

  test("restartEnvironment stops, disconnects, and starts the environment", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    mockGetEnvironment.mockImplementation(() =>
      Promise.resolve({ ...existingEnv, status: "running" }),
    );
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await act(async () => {
      await result.current.restartEnvironment("env-1");
    });

    expect(mockRestartEnvironment).toHaveBeenCalledWith("env-1");
    expect(mockStartEnvironment).not.toHaveBeenCalled();
    expect(result.current.allEnvironments[0]?.status).toBe("running");
  });

  test("restartEnvironment records an error when stopping fails", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    mockRestartEnvironment.mockImplementation(() => Promise.reject(new Error("stop failed")));
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.restartEnvironment("env-1");
      });
    } catch (error) {
      thrownError = error as Error;
    }

    expect(thrownError?.message).toBe("stop failed");
    expect(result.current.error).toBe("stop failed");
    expect(result.current.allEnvironments[0]?.status).toBe("error");
  });

  test("restartEnvironment reports a start failure after stop succeeds", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-restart-start-fails",
      projectId: "project-1",
      status: "running",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    mockRestartEnvironment.mockRejectedValue(new Error("replacement start failed"));
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.restartEnvironment(existingEnv.id);
      });
    } catch (error) {
      thrownError = error as Error;
    }

    expect(mockRestartEnvironment).toHaveBeenCalledWith(existingEnv.id);
    expect(mockStartEnvironment).not.toHaveBeenCalled();
    expect(thrownError?.message).toBe("replacement start failed");
    expect(result.current.error).toBe("replacement start failed");
    expect(result.current.allEnvironments[0]?.status).toBe("error");
  });

  test("restartEnvironment reports a session-disconnect failure after stop succeeds", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-restart-disconnect-fails",
      projectId: "project-1",
      status: "running",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    mockRestartEnvironment.mockRejectedValueOnce(new Error("session disconnect failed"));
    {
      const { result } = renderHookInAppCommandScope(() => useEnvironments(null));
      let thrownError: Error | undefined;
      try {
        await act(async () => {
          await result.current.restartEnvironment(existingEnv.id);
        });
      } catch (error) {
        thrownError = error as Error;
      }

      expect(mockRestartEnvironment).toHaveBeenCalledWith(existingEnv.id);
      expect(mockStartEnvironment).not.toHaveBeenCalled();
      expect(thrownError?.message).toBe("session disconnect failed");
      expect(result.current.error).toBe("session disconnect failed");
      expect(result.current.allEnvironments[0]?.status).toBe("error");
    }
  });

  test("setEnvironmentPR updates PR state", async () => {
    const existingEnv = createMockEnvironment({ id: "env-1", projectId: "project-1" });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await act(async () => {
      await result.current.setEnvironmentPR("env-1", "https://github.com/acme/repo/pull/1", "open");
    });

    expect(result.current.allEnvironments[0]).toMatchObject({
      prUrl: "https://github.com/acme/repo/pull/1",
      prState: "open",
    });
  });

  test("setEnvironmentPR reports persistence failures", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-pr-failure",
      projectId: "project-1",
    });
    const originalSetEnvironmentPR = appCommandStore(environmentStore).getState().setEnvironmentPR;
    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      setEnvironmentPR: () => {
        throw new Error("PR persistence failed");
      },
    });

    try {
      const { result } = renderHookInAppCommandScope(() => useEnvironments(null));
      let thrownError: Error | undefined;
      try {
        await act(async () => {
          await result.current.setEnvironmentPR(
            existingEnv.id,
            "https://github.com/acme/repo/pull/2",
            "open",
          );
        });
      } catch (error) {
        thrownError = error as Error;
      }

      expect(thrownError?.message).toBe("PR persistence failed");
      expect(result.current.error).toBe("PR persistence failed");
      expect(mockToastError).toHaveBeenCalledWith("Failed to set PR URL", expect.any(Object));
    } finally {
      appCommandStore(environmentStore).setState({
        setEnvironmentPR: originalSetEnvironmentPR,
      });
    }
  });

  test("reorderEnvironments persists and merges the backend order", async () => {
    const first = createMockEnvironment({ id: "env-1", projectId: "project-1", order: 0 });
    const second = createMockEnvironment({ id: "env-2", projectId: "project-1", order: 1 });
    appCommandStore(environmentStore).setState({ environments: [first, second] });
    mockReorderEnvironments.mockImplementation(() =>
      Promise.resolve([
        { ...second, order: 0 },
        { ...first, order: 1 },
      ]),
    );
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await act(async () => {
      await result.current.reorderEnvironments("project-1", ["env-2", "env-1"]);
    });

    expect(mockReorderEnvironments).toHaveBeenCalledWith(
      "project-1",
      ["env-2", "env-1"],
      undefined,
    );
    expect(result.current.allEnvironments.map((environment) => environment.id)).toEqual([
      "env-2",
      "env-1",
    ]);
  });

  test("reorderEnvironments reloads the authoritative order after persistence fails", async () => {
    const first = createMockEnvironment({ id: "env-1", projectId: "project-1", order: 0 });
    const second = createMockEnvironment({ id: "env-2", projectId: "project-1", order: 1 });
    appCommandStore(environmentStore).setState({ environments: [first, second] });
    mockReorderEnvironments.mockImplementation(() => Promise.reject(new Error("write failed")));
    mockGetEnvironments.mockImplementation(() => Promise.resolve([first, second]));
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.reorderEnvironments("project-1", ["env-2", "env-1"]);
      });
    } catch (error) {
      thrownError = error as Error;
    }

    expect(thrownError?.message).toBe("write failed");
    expect(mockGetEnvironments).toHaveBeenCalledWith("project-1");
    expect(result.current.allEnvironments.map((environment) => environment.id)).toEqual([
      "env-1",
      "env-2",
    ]);
  });

  test("updatePortMappings updates the environment and reports failures", async () => {
    const existingEnv = createMockEnvironment({ id: "env-1", projectId: "project-1" });
    const portMappings: PortMapping[] = [{ hostPort: 3000, containerPort: 3000, protocol: "tcp" }];
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    mockUpdatePortMappings.mockImplementation(() =>
      Promise.resolve({ ...existingEnv, portMappings }),
    );
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await act(async () => {
      await result.current.updatePortMappings("env-1", portMappings);
    });
    expect(result.current.allEnvironments[0]?.portMappings).toEqual(portMappings);

    mockUpdatePortMappings.mockImplementation(() =>
      Promise.reject(new Error("port update failed")),
    );
    let thrownError: Error | undefined;
    try {
      await act(async () => {
        await result.current.updatePortMappings("env-1", []);
      });
    } catch (error) {
      thrownError = error as Error;
    }
    expect(thrownError?.message).toBe("port update failed");
    expect(result.current.error).toBe("port update failed");
  });

  test("exposes direct environment updates", () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "before",
    });
    appCommandStore(environmentStore).setState({ environments: [existingEnv] });
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    act(() => {
      result.current.updateEnvironment("env-1", { name: "after" });
    });

    expect(result.current.allEnvironments[0]?.name).toBe("after");
  });

  test("getEnvironmentsByProjectId filters environments correctly", async () => {
    const envs: Environment[] = [
      createMockEnvironment({ id: "env-1", projectId: "project-1", name: "test-env-1" }),
      createMockEnvironment({ id: "env-2", projectId: "project-2", name: "test-env-2" }),
    ];

    appCommandStore(environmentStore).setState({
      environments: envs,
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation((projectId) =>
      Promise.resolve(envs.filter((e) => e.projectId === projectId)),
    );

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    // environments should only show project-1's environments
    expect(result.current.environments).toHaveLength(1);
    expect(result.current.environments[0]?.projectId).toBe("project-1");

    // allEnvironments should show all
    expect(result.current.allEnvironments).toHaveLength(2);

    // getEnvironmentsByProjectId should filter correctly
    const project1Envs = result.current.getEnvironmentsByProjectId("project-1");
    expect(project1Envs).toHaveLength(1);
    expect(project1Envs[0]?.id).toBe("env-1");
  });

  test("useEnvironments alone registers no setup lifecycle or reconnect listeners", async () => {
    const eventNames: string[] = [];
    mockListen.mockImplementation((eventName: string) => {
      eventNames.push(eventName);
      return Promise.resolve(() => {});
    });

    renderHookInAppCommandScope(() => useEnvironments(null));

    await waitFor(() => expect(eventNames).toContain("environment-renamed"));
    expect(eventNames).not.toContain("environment-setup-started");
    expect(eventNames).not.toContain("environment-setup-complete");
    expect(eventNames).not.toContain("native-event-stream-connected");
  });

  test("handles load error gracefully", async () => {
    mockGetEnvironments.mockImplementation(() => Promise.reject(new Error("Network error")));

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(result.current.error).toBe("Network error");
    expect(result.current.environments).toEqual([]);
  });

  test("applies backend-owned setup start and completion events", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      environmentType: "local",
      setupScriptsComplete: false,
      setupPhase: "pending",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    const callbacks = new Map<string, (event: { payload: any }) => void>();
    mockListen.mockImplementation(
      (eventName: string, callback: (event: { payload: any }) => void) => {
        callbacks.set(eventName, callback);
        return Promise.resolve(() => {});
      },
    );
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());

    await waitFor(() => {
      expect(callbacks.has("environment-setup-started")).toBe(true);
      expect(callbacks.has("environment-setup-complete")).toBe(true);
    });

    act(() => {
      callbacks.get("environment-setup-started")?.({
        payload: {
          environment_id: "env-1",
          session_id: "setup-1",
          environment: { ...environment, setupPhase: "running" },
        },
      });
    });
    let state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById("env-1")?.setupPhase).toBe("running");

    const completedEnvironment = {
      ...environment,
      setupScriptsComplete: true,
      setupPhase: "ready" as const,
    };
    act(() => {
      callbacks.get("environment-setup-complete")?.({
        payload: { environment_id: "env-1", success: true, environment: completedEnvironment },
      });
    });
    state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById("env-1")).toMatchObject({
      setupScriptsComplete: true,
      setupPhase: "ready",
    });
  });

  test("reconciles a missed setup-completion event from the backend snapshot", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({
      environments: [environment],
    });
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      setupScriptsComplete: true,
      setupPhase: "ready",
    });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    const state = appCommandStore(environmentStore).getState();
    expect(mockGetEnvironment).toHaveBeenCalledWith("env-1");
    expect(state.getEnvironmentById("env-1")).toMatchObject({
      setupScriptsComplete: true,
      setupPhase: "ready",
    });
    expect(mockGetEnvironmentSetupSession).not.toHaveBeenCalled();
  });

  test("rehydrates a late background-start failure from the authoritative snapshot", async () => {
    const environment = createMockEnvironment({
      id: "env-late-background-failure",
      projectId: "project-1",
      status: "creating",
      setupScriptsComplete: false,
      setupPhase: "pending",
    });
    appCommandStore(environmentStore).setState({
      environments: [environment],
    });
    const previousProjects = appCommandStore(projectStore).getState().projects;
    appCommandStore(projectStore).setState({
      projects: [createMockProject({ id: "project-1", name: "orkestrator-v2" })],
    });
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      status: "error",
      setupPhase: "failed",
      lifecycleError: "Docker provisioning failed",
    });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());
    appCommandStore(projectStore).setState({ projects: previousProjects });

    const state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById(environment.id)).toMatchObject({
      status: "error",
      setupPhase: "failed",
      lifecycleError: "Docker provisioning failed",
    });
    expect(state.error).toBe("Docker provisioning failed");
    expect(mockToastError).toHaveBeenCalledTimes(1);
    const toastOptions = mockToastError.mock.calls[0]?.[1] as {
      action?: { onClick?: () => void };
    };
    act(() => {
      toastOptions.action?.onClick?.();
    });
    expect(mockToastError.mock.calls[0]?.[1]).toMatchObject({
      description: "orkestrator-v2 / mock-env: Docker provisioning failed",
    });
    expect(useErrorDialogStore.getState().error).toMatchObject({
      title: "Failed to start environment",
      message: "Docker provisioning failed",
      context: { project: "orkestrator-v2", environment: "mock-env" },
    });
  });

  test("reports each persisted lifecycle failure once and rearms after it clears", async () => {
    const environment = createMockEnvironment({
      id: "env-repeated-background-failure",
      projectId: "project-1",
      status: "error",
      lifecycleError: "Git worktree creation failed",
    });
    mockGetEnvironmentSnapshots.mockResolvedValue([environment]);
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await act(async () => {
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });
    expect(mockToastError).toHaveBeenCalledTimes(1);

    mockGetEnvironmentSnapshots.mockResolvedValue([{ ...environment, lifecycleError: null }]);
    await act(async () => {
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });

    mockGetEnvironmentSnapshots.mockResolvedValue([environment]);
    await act(async () => {
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });
    expect(mockToastError).toHaveBeenCalledTimes(2);
  });

  test("reports a foreground start failure once when the backend persists it too", async () => {
    const environment = createMockEnvironment({
      id: "env-foreground-start-failure",
      projectId: "project-1",
      status: "stopped",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockStartEnvironment.mockRejectedValue(new Error("Docker daemon is not running"));
    // The backend persists its own sanitized wording for the very same failure,
    // and announcing it drives a silent list refetch.
    mockGetEnvironmentSnapshots.mockResolvedValue([
      { ...environment, status: "error", lifecycleError: "Environment start failed." },
    ]);
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await act(async () => {
      await expect(result.current.startEnvironment(environment.id)).rejects.toThrow(
        "Docker daemon is not running",
      );
    });
    await act(async () => {
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError.mock.calls[0]?.[0]).toBe("Failed to start environment");

    // A later failure for a different reason is a new thing to say.
    mockGetEnvironmentSnapshots.mockResolvedValue([
      { ...environment, status: "error", lifecycleError: "Git worktree creation failed" },
    ]);
    await act(async () => {
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });
    expect(mockToastError).toHaveBeenCalledTimes(2);
  });

  test("reports a foreground restart failure once, under the restart title", async () => {
    const environment = createMockEnvironment({
      id: "env-foreground-restart-failure",
      projectId: "project-1",
      status: "running",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockRestartEnvironment.mockRejectedValue(new Error("container start failed"));
    mockGetEnvironmentSnapshots.mockResolvedValue([
      { ...environment, status: "error", lifecycleError: "Environment start failed." },
    ]);
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await act(async () => {
      await expect(result.current.restartEnvironment(environment.id)).rejects.toThrow(
        "container start failed",
      );
    });
    await act(async () => {
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });

    // One actionable toast for one failure: not "start", "restart" and "start".
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError.mock.calls[0]?.[0]).toBe("Failed to restart environment");
  });

  test("forgets reported failures for environments that no longer exist", async () => {
    const environment = createMockEnvironment({
      id: "env-pruned-failure",
      projectId: "project-1",
      status: "error",
      lifecycleError: "Git worktree creation failed",
    });
    const refresh = (result: { current: ReturnType<typeof useEnvironments> }) =>
      act(async () => {
        await result.current.loadEnvironments("project-1", {
          silent: true,
          reconcileStatus: false,
        });
      });
    mockGetEnvironmentSnapshots.mockResolvedValue([environment]);
    const { result } = renderHookInAppCommandScope(() => useEnvironments(null));

    await refresh(result);
    expect(mockToastError).toHaveBeenCalledTimes(1);

    // The report map is module-global and lives for the process lifetime, so a
    // deleted environment must take its entry with it.
    mockGetEnvironmentSnapshots.mockResolvedValue([]);
    await refresh(result);

    mockGetEnvironmentSnapshots.mockResolvedValue([environment]);
    await refresh(result);
    expect(mockToastError).toHaveBeenCalledTimes(2);
  });

  test("clears a stale lifecycle failure from a snapshot that omits the field", async () => {
    const environment = createMockEnvironment({
      id: "env-cleared-lifecycle-error",
      projectId: "project-1",
      status: "error",
      lifecycleError: "Docker provisioning failed",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    // A cleared failure is normalized to undefined, and JSON.stringify drops
    // undefined keys, so the healthy snapshot arrives with the key absent.
    const healthy: Environment = { ...environment, status: "stopped" };
    delete (healthy as { lifecycleError?: string | null }).lifecycleError;
    mockGetEnvironment.mockResolvedValue(healthy);

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(mockGetEnvironment).toHaveBeenCalledWith(environment.id);
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById(environment.id)
        ?.lifecycleError,
    ).toBeNull();

    // Left stale, the environment would stay a reconciliation target forever.
    mockGetEnvironment.mockClear();
    await reconcileEnvironmentSetupSnapshots(appCommandScope());
    expect(mockGetEnvironment).not.toHaveBeenCalled();
  });

  test("targets a failed environment that is neither creating nor running", async () => {
    const environment = createMockEnvironment({
      id: "env-error-status-target",
      projectId: "project-1",
      status: "error",
      lifecycleError: "Environment start failed.",
    });
    appCommandStore(environmentStore).setState({
      environments: [environment],
    });
    mockGetEnvironment.mockResolvedValue(environment);

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(mockGetEnvironment).toHaveBeenCalledWith(environment.id);
    // A failed start has no setup plan, so nothing reads a setup session.
    expect(mockGetEnvironmentSetupSession).not.toHaveBeenCalled();
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById(environment.id),
    ).toMatchObject({
      status: "error",
      lifecycleError: "Environment start failed.",
    });
  });

  test("drops the pending agent launch when a start failure is reconciled", async () => {
    const environment = createMockEnvironment({
      id: "env-failed-launch-intent",
      projectId: "project-1",
      status: "creating",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      status: "error",
      lifecycleError: "Docker provisioning failed",
    });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    // A launch that can never happen must not survive, or it auto-dispatches
    // the original prompt the next time this env is started.
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById(environment.id)
        ?.pendingAgentLaunch,
    ).toBe(false);
  });

  test("reports a lifecycle failure carried by a setup-started event", async () => {
    const environment = createMockEnvironment({
      id: "env-setup-started-failure",
      projectId: "project-1",
      status: "creating",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    const callbacks = new Map<string, (event: { payload: any }) => void>();
    mockListen.mockImplementation(
      (eventName: string, callback: (event: { payload: any }) => void) => {
        callbacks.set(eventName, callback);
        return Promise.resolve(() => {});
      },
    );
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(callbacks.has("environment-setup-started")).toBe(true));

    act(() => {
      callbacks.get("environment-setup-started")?.({
        payload: {
          environment_id: environment.id,
          session_id: "setup-1",
          environment: {
            ...environment,
            status: "error",
            lifecycleError: "Docker provisioning failed",
          },
        },
      });
    });

    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError.mock.calls[0]?.[0]).toBe("Failed to start environment");
    expect(appCommandStore(environmentStore).getState().error).toBe("Docker provisioning failed");
  });

  test("reports a lifecycle failure carried by a setup-complete event", async () => {
    const environment = createMockEnvironment({
      id: "env-setup-complete-failure",
      projectId: "project-1",
      status: "creating",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    let completeCallback: ((event: { payload: any }) => void) | undefined;
    mockListen.mockImplementation(
      (eventName: string, callback: (event: { payload: any }) => void) => {
        if (eventName === "environment-setup-complete") completeCallback = callback;
        return Promise.resolve(() => {});
      },
    );
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(completeCallback).toBeDefined());

    act(() => {
      completeCallback?.({
        payload: {
          environment_id: environment.id,
          success: false,
          environment: {
            ...environment,
            status: "error",
            setupPhase: "failed",
            lifecycleError: "Docker provisioning failed",
          },
        },
      });
    });

    const state = appCommandStore(environmentStore).getState();
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(state.getEnvironmentById(environment.id)?.setupPhase).toBe("failed");
    expect(state.getEnvironmentById(environment.id)?.pendingAgentLaunch).toBe(false);
  });

  test("does not report a persisted failure until an authoritative read delivers it", async () => {
    const environment = createMockEnvironment({
      id: "env-mount-time-failure",
      projectId: "project-1",
      status: "error",
      lifecycleError: "Environment start failed.",
    });
    // The environment store has no persisted state, so in the real app this
    // array is still empty when the service mounts. Reporting is owned by the
    // reads that deliver environments, not by mounting.
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironmentSnapshots.mockResolvedValue([environment]);

    const { result } = renderHookInAppCommandScope(() => {
      useEnvironmentLifecycleService();
      return useEnvironments(null);
    });
    await waitFor(() => expect(mockListen).toHaveBeenCalled());
    expect(mockToastError).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.loadEnvironments("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    });
    expect(mockToastError).toHaveBeenCalledTimes(1);
  });

  test("keeps the failed setup phase from a setup completion event", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      setupScriptsComplete: false,
      setupPhase: "running",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    let completeCallback: ((event: { payload: any }) => void) | undefined;
    mockListen.mockImplementation(
      (eventName: string, callback: (event: { payload: any }) => void) => {
        if (eventName === "environment-setup-complete") completeCallback = callback;
        return Promise.resolve(() => {});
      },
    );
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(completeCallback).toBeDefined());

    act(() => {
      completeCallback?.({
        payload: {
          environment_id: "env-1",
          success: false,
          error: "setup failed",
          environment: { ...environment, setupPhase: "failed" },
        },
      });
    });

    const state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById("env-1")).toMatchObject({
      setupScriptsComplete: false,
      setupPhase: "failed",
    });
  });

  test("clears the durable agent launch when setup fails", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    let completeCallback: ((event: { payload: any }) => void) | undefined;
    mockListen.mockImplementation(
      (eventName: string, callback: (event: { payload: any }) => void) => {
        if (eventName === "environment-setup-complete") completeCallback = callback;
        return Promise.resolve(() => {});
      },
    );
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(completeCallback).toBeDefined());

    act(() => {
      completeCallback?.({
        payload: { environment_id: "env-1", success: false, error: "setup failed" },
      });
    });

    // A launch that can never happen must not survive as durable state, or it
    // auto-dispatches the original prompt the next time this env is started.
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.pendingAgentLaunch,
    ).toBe(false);
  });

  test("keeps the durable agent launch when setup succeeds", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    let completeCallback: ((event: { payload: any }) => void) | undefined;
    mockListen.mockImplementation(
      (eventName: string, callback: (event: { payload: any }) => void) => {
        if (eventName === "environment-setup-complete") completeCallback = callback;
        return Promise.resolve(() => {});
      },
    );
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(completeCallback).toBeDefined());

    act(() => {
      completeCallback?.({ payload: { environment_id: "env-1", success: true } });
    });

    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.pendingAgentLaunch,
    ).toBe(true);
  });

  test("skips reconciliation entirely when no environment is awaiting setup or a launch", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        createMockEnvironment({ id: "env-1", projectId: "project-1", status: "running" }),
      ],
    });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(mockGetEnvironment).not.toHaveBeenCalled();
  });

  test("skips a stopped environment that still carries a durable launch", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        createMockEnvironment({
          id: "env-1",
          projectId: "project-1",
          status: "stopped",
          pendingAgentLaunch: true,
        }),
      ],
    });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(mockGetEnvironment).not.toHaveBeenCalled();
  });

  test("does not reconcile a running environment only because setup scripts are incomplete", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(mockGetEnvironment).not.toHaveBeenCalled();
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.setupPhase,
    ).toBe(environment.setupPhase);
  });

  test("reconciles an environment targeted only by running setup scripts", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      setupScriptsComplete: true,
      setupPhase: "ready",
    });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(mockGetEnvironment).toHaveBeenCalledWith("env-1");
  });

  test("reconciles an environment targeted only by its startup agent session", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: true,
      setupPhase: "ready",
      pendingAgentLaunch: false,
      startupAgentSession: {
        tabId: "startup-agent",
        agent: "codex",
        style: "native",
        status: "running",
        providerSessionId: "session-1",
      },
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      startupAgentSession: {
        ...environment.startupAgentSession!,
        status: "error",
        error: "Agent session stopped",
      },
    });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(mockGetEnvironment).toHaveBeenCalledWith("env-1");
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.startupAgentSession,
    ).toMatchObject({
      providerSessionId: "session-1",
      status: "error",
      error: "Agent session stopped",
    });
  });

  test("leaves the store untouched when the snapshot read returns nothing", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue(null);

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(appCommandStore(environmentStore).getState().getEnvironmentById("env-1")).toMatchObject({
      setupScriptsComplete: false,
      setupPhase: "running",
    });
    expect(mockGetEnvironmentSetupSession).not.toHaveBeenCalled();
  });

  test("survives a rejected snapshot read and stays usable afterwards", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    const logs = captureLogs();
    try {
      mockGetEnvironment.mockRejectedValueOnce(new Error("offline"));
      await reconcileEnvironmentSetupSnapshots(appCommandScope());
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "warn",
          area: "web.environment",
          event: "setup-snapshot.reconcile-failed",
          fields: expect.objectContaining({
            environmentId: "env-1",
            error: expect.objectContaining({ message: "offline" }),
          }),
        }),
      );
    } finally {
      logs.restore();
    }

    // The singleton must have been released, or reconciliation is wedged for the
    // rest of the session.
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      setupScriptsComplete: true,
      setupPhase: "ready",
    });
    await reconcileEnvironmentSetupSnapshots(appCommandScope());
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.setupPhase,
    ).toBe("ready");
  });

  test("marks the workspace ready from an authoritative ready snapshot", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      setupScriptsComplete: true,
      setupPhase: "ready",
    });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(appCommandStore(environmentStore).getState().getEnvironmentById("env-1")).toMatchObject({
      setupScriptsComplete: true,
      setupPhase: "ready",
    });
    expect(mockGetEnvironmentSetupSession).not.toHaveBeenCalled();
  });

  test("keeps the setup gate closed for an authoritative running snapshot", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue(environment);

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.setupPhase,
    ).toBe("running");
  });

  test("does not unblock the workspace for an authoritative failed snapshot", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue({ ...environment, setupPhase: "failed" });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.setupPhase,
    ).toBe("failed");
  });

  test("keeps authoritative running state without consulting setup sessions", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue(environment);
    mockGetEnvironmentSetupSession.mockResolvedValue(null);

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.setupPhase,
    ).toBe("running");
    expect(mockGetEnvironmentSetupSession).not.toHaveBeenCalled();
  });

  test("applies the latest authoritative setup snapshot", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: true,
      setupPhase: "ready",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      setupScriptsComplete: false,
      setupPhase: "running",
    });

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    const state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById("env-1")).toMatchObject({
      setupScriptsComplete: false,
      setupPhase: "running",
    });
    expect(mockGetEnvironmentSetupSession).not.toHaveBeenCalled();
  });

  test("reconciles every awaiting environment in one pass", async () => {
    const first = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    const second = createMockEnvironment({
      id: "env-2",
      projectId: "project-1",
      status: "running",
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [first, second] });
    mockGetEnvironment.mockImplementation((id: string) =>
      Promise.resolve({
        ...(id === "env-1" ? first : second),
        setupScriptsComplete: true,
        setupPhase: "ready" as const,
      }),
    );

    await reconcileEnvironmentSetupSnapshots(appCommandScope());

    expect(mockGetEnvironment).toHaveBeenCalledWith("env-1");
    expect(mockGetEnvironment).toHaveBeenCalledWith("env-2");
    const state = appCommandStore(environmentStore).getState();
    expect(state.getEnvironmentById("env-1")?.setupPhase).toBe("ready");
    expect(state.getEnvironmentById("env-2")?.setupPhase).toBe("ready");
  });

  test("coalesces concurrent reconciles but still runs one more pass for the later trigger", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    const firstRead = createDeferred<Environment | null>();
    mockGetEnvironment.mockImplementationOnce(() => firstRead.promise);
    mockGetEnvironment.mockImplementation(() =>
      Promise.resolve({ ...environment, setupScriptsComplete: true, setupPhase: "ready" }),
    );

    const first = reconcileEnvironmentSetupSnapshots(appCommandScope());
    const second = reconcileEnvironmentSetupSnapshots(appCommandScope());
    // Both callers share the in-flight pass rather than issuing duplicate reads.
    expect(second).toBe(first);
    expect(mockGetEnvironment).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstRead.resolve(environment);
      await first;
      await Promise.resolve();
    });

    // The second trigger arrived after the first pass had already read, so it must
    // be answered by a fresh read rather than the stale snapshot.
    await waitFor(() => {
      expect(mockGetEnvironment).toHaveBeenCalledTimes(2);
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-1")?.setupPhase,
      ).toBe("ready");
    });
  });

  test("reconciles when the gateway stream reconnects and when the page becomes visible", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      setupScriptsComplete: true,
      setupPhase: "ready",
    });
    const listened: string[] = [];
    // `listen` hands every handler a native event; the stream-connected one has no payload.
    type ConnectedHandler = (event: { payload: undefined }) => void;
    let connectedCallback: ConnectedHandler | undefined;
    mockListen.mockImplementation((eventName: string, callback: ConnectedHandler) => {
      listened.push(eventName);
      if (eventName === "native-event-stream-connected") connectedCallback = callback;
      return Promise.resolve(() => {});
    });

    const { unmount } = renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(listened).toContain("native-event-stream-connected"));
    expect(connectedCallback).toBeDefined();

    await act(async () => {
      connectedCallback?.({ payload: undefined });
      await Promise.resolve();
    });
    await waitFor(() => expect(mockGetEnvironment).toHaveBeenCalledWith("env-1"));

    // pageshow and online are the mobile-resume signals; visibilitychange only
    // reconciles when the document actually became visible again.
    for (const eventName of ["pageshow", "online"] as const) {
      mockGetEnvironment.mockClear();
      await act(async () => {
        window.dispatchEvent(new Event(eventName));
        await Promise.resolve();
      });
      await waitFor(() => expect(mockGetEnvironment).toHaveBeenCalledWith("env-1"));
    }

    mockGetEnvironment.mockClear();
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    await waitFor(() => expect(mockGetEnvironment).toHaveBeenCalledWith("env-1"));

    // After unmount the DOM listeners must be gone.
    await act(async () => {
      await reconcileEnvironmentSetupSnapshots(appCommandScope());
    });
    unmount();
    mockGetEnvironment.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("online"));
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(mockGetEnvironment).not.toHaveBeenCalled();
  });

  test("does not reconcile when the document is being hidden", async () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      status: "running",
      setupScriptsComplete: false,
      setupPhase: "running",
      pendingAgentLaunch: true,
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    mockGetEnvironment.mockResolvedValue({
      ...environment,
      setupScriptsComplete: true,
      setupPhase: "ready",
    });
    mockListen.mockImplementation(() => Promise.resolve(() => {}));

    const visibility = Object.getOwnPropertyDescriptor(Document.prototype, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    try {
      renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });
      // Backgrounding is not a resume signal; reading snapshots there would burn
      // requests on a page that is about to be suspended.
      expect(mockGetEnvironment).not.toHaveBeenCalled();
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
      if (visibility) Object.defineProperty(Document.prototype, "visibilityState", visibility);
    }
  });

  test("activates the project when the selected environment starts deleting", () => {
    const environment = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "test-env",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    appCommandStore(uiStore).setState({
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-1",
      collapsedProjects: ["project-1"],
    });

    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());

    act(() => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-1", {
        lifecycleOperation: "deleting",
        deletionRequestedAt: "2026-01-02T00:00:00.000Z",
      });
    });

    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
    expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-1");
    expect(appCommandStore(uiStore).getState().collapsedProjects).toEqual([]);
  });

  test("can disable rename events while keeping setup lifecycle listeners", async () => {
    const eventNames: string[] = [];
    mockListen.mockImplementation((eventName: string) => {
      eventNames.push(eventName);
      return Promise.resolve(() => {});
    });
    // Setup lifecycle listeners are registered once by the app-root service
    // hook; useEnvironments only owns the optional rename listener.
    renderHookInAppCommandScope(() => {
      useEnvironmentLifecycleService();
      useEnvironments(null, { listenForRenameEvents: false });
    });

    await waitFor(() => expect(eventNames).toContain("environment-setup-complete"));
    expect(eventNames).not.toContain("environment-renamed");
  });

  test("toasts for an async Codex question in an inactive environment", async () => {
    const callbacks = new Map<string, (event: { payload: unknown }) => void>();
    mockListen.mockImplementation((eventName: string, callback: (event: never) => void) => {
      callbacks.set(eventName, callback as (event: { payload: unknown }) => void);
      return Promise.resolve(() => {});
    });
    const environment = createMockEnvironment({
      id: "env-question",
      projectId: "project-1",
      name: "Background work",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-active" });
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(callbacks.has("native-agent-async-question")).toBe(true));

    act(() => {
      callbacks.get("native-agent-async-question")?.({
        payload: { environment_id: environment.id, session_key: "codex-session" },
      });
    });

    expect(mockToastInfo).toHaveBeenCalledWith("Codex has a question", {
      description: "Open Background work to answer it.",
    });
  });

  test("does not toast when the owning Codex tab is visible", async () => {
    let callback: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, listener: (event: never) => void) => {
      if (eventName === "native-agent-async-question") {
        callback = listener as (event: { payload: unknown }) => void;
      }
      return Promise.resolve(() => {});
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-active" });
    appCommandStore(paneLayoutStore).getState().initialize(null, "env-active");
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "question-tab",
          type: "agent-native",
          nativeAgentData: { environmentId: "env-active", platform: "codex" },
        },
        "env-active",
      );
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(callback).toBeDefined());

    act(() => {
      callback?.({
        payload: { environment_id: "env-active", session_key: "env-env-active:question-tab" },
      });
    });

    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  test("toasts when the selected environment is showing a different tab", async () => {
    let callback: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, listener: (event: never) => void) => {
      if (eventName === "native-agent-async-question") {
        callback = listener as (event: { payload: unknown }) => void;
      }
      return Promise.resolve(() => {});
    });
    const environment = createMockEnvironment({
      id: "env-active",
      projectId: "project-1",
      name: "Current work",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-active" });
    appCommandStore(paneLayoutStore).getState().initialize(null, "env-active");
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab("default", { id: "terminal-tab", type: "plain" }, "env-active");
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(callback).toBeDefined());

    act(() => {
      callback?.({
        payload: { environment_id: "env-active", session_key: "env-env-active:question-tab" },
      });
    });

    expect(mockToastInfo).toHaveBeenCalledWith("Codex has a question", {
      description: "Open Current work to answer it.",
    });
  });

  test("names the asking agent from the event without a loaded tab", async () => {
    let callback: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, listener: (event: never) => void) => {
      if (eventName === "native-agent-async-question") {
        callback = listener as (event: { payload: unknown }) => void;
      }
      return Promise.resolve(() => {});
    });
    const environment = createMockEnvironment({
      id: "env-claude-question",
      projectId: "project-1",
      name: "Claude work",
    });
    appCommandStore(environmentStore).setState({ environments: [environment] });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-active" });
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(callback).toBeDefined());

    act(() => {
      callback?.({
        payload: {
          environment_id: environment.id,
          session_key: "env-env-claude-question:closed-tab",
          agent: "claude",
        },
      });
    });

    expect(mockToastInfo).toHaveBeenCalledWith("Claude Code has a question", {
      description: "Open Claude work to answer it.",
    });
  });

  test("falls back to the owning tab, then a generic name, for an unknown agent", async () => {
    let callback: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementation((eventName: string, listener: (event: never) => void) => {
      if (eventName === "native-agent-async-question") {
        callback = listener as (event: { payload: unknown }) => void;
      }
      return Promise.resolve(() => {});
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-active" });
    appCommandStore(paneLayoutStore).getState().initialize(null, "env-other");
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "pi-tab",
          type: "agent-native",
          nativeAgentData: { environmentId: "env-other", platform: "pi" },
        },
        "env-other",
      );
    renderHookInAppCommandScope(() => useEnvironmentLifecycleService());
    await waitFor(() => expect(callback).toBeDefined());

    act(() => {
      callback?.({
        payload: {
          environment_id: "env-other",
          session_key: "env-env-other:pi-tab",
          agent: "future-agent",
        },
      });
      callback?.({
        payload: {
          environment_id: "env-other",
          session_key: "env-env-other:missing-tab",
          agent: "future-agent",
        },
      });
    });

    expect(mockToastInfo.mock.calls.map(([title]) => title)).toEqual([
      "Pi has a question",
      "Agent has a question",
    ]);
  });

  test("disposes listeners that finish registering after unmount", async () => {
    const resolvers: Array<(unlisten: () => void) => void> = [];
    const unlisteners = [
      mock(() => {}),
      mock(() => {}),
      mock(() => {}),
      mock(() => {}),
      mock(() => {}),
    ];
    mockListen.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const { unmount } = renderHookInAppCommandScope(() => {
      useEnvironmentLifecycleService();
      useEnvironments(null);
    });
    await waitFor(() => expect(resolvers).toHaveLength(4));

    unmount();
    await act(async () => {
      resolvers[0]?.(unlisteners[0]!);
      resolvers[1]?.(unlisteners[1]!);
      resolvers[2]?.(unlisteners[2]!);
      resolvers[3]?.(unlisteners[3]!);
      await Promise.resolve();
      resolvers[4]?.(unlisteners[4]!);
      await Promise.resolve();
    });

    expect(unlisteners[0]).toHaveBeenCalledTimes(1);
    expect(unlisteners[1]).toHaveBeenCalledTimes(1);
    expect(unlisteners[2]).toHaveBeenCalledTimes(1);
    expect(unlisteners[3]).toHaveBeenCalledTimes(1);
    expect(unlisteners[4]).toHaveBeenCalledTimes(1);
  });

  // --- environment-renamed event listener tests ---

  test("environment-renamed event updates name and branch in store", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "old-name",
      branch: "old-name",
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));

    // Capture the listener callback when listen is called
    let capturedCallback: ((event: unknown) => void) | null = null;
    mockListen.mockImplementation((eventName: string, cb: (event: unknown) => void) => {
      if (eventName === "environment-renamed") {
        capturedCallback = cb;
      }
      return Promise.resolve(() => {});
    });

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    // The listener should have been registered
    expect(capturedCallback).not.toBeNull();

    // Fire the event
    act(() => {
      capturedCallback!({
        payload: {
          environment_id: "env-1",
          new_name: "new-name",
          new_branch: "new-name",
        },
      });
    });

    // The store should be updated
    const updated = result.current.allEnvironments.find((e) => e.id === "env-1");
    expect(updated?.name).toBe("new-name");
    expect(updated?.branch).toBe("new-name");
  });

  test("environment-renamed event clears local PR state without a backend clear when branch changes", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "old-name",
      branch: "old-branch",
      prUrl: "https://github.com/test/repo/pull/42",
      prState: "open" as Environment["prState"],
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));

    let capturedCallback: ((event: unknown) => void) | null = null;
    mockListen.mockImplementation((eventName: string, cb: (event: unknown) => void) => {
      if (eventName === "environment-renamed") {
        capturedCallback = cb;
      }
      return Promise.resolve(() => {});
    });

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    expect(capturedCallback).not.toBeNull();

    // Fire renamed event with a different branch
    act(() => {
      capturedCallback!({
        payload: {
          environment_id: "env-1",
          new_name: "new-name",
          new_branch: "new-branch",
        },
      });
    });

    // PR state should be cleared
    const updated = result.current.allEnvironments.find((e) => e.id === "env-1");
    expect(updated?.prUrl).toBeNull();
    expect(updated?.prState).toBeNull();

    // The backend clears PR state in the rename write itself; a second clear
    // from every connected client could wipe a PR found for the new branch.
    expect(mockClearEnvironmentPr).not.toHaveBeenCalled();
  });

  test("environment-renamed event does not clear PR state when branch unchanged", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "old-name",
      branch: "same-branch",
      prUrl: "https://github.com/test/repo/pull/42",
      prState: "open" as Environment["prState"],
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));

    let capturedCallback: ((event: unknown) => void) | null = null;
    mockListen.mockImplementation((eventName: string, cb: (event: unknown) => void) => {
      if (eventName === "environment-renamed") {
        capturedCallback = cb;
      }
      return Promise.resolve(() => {});
    });

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    // Fire renamed event with the same branch (only name changed)
    act(() => {
      capturedCallback!({
        payload: {
          environment_id: "env-1",
          new_name: "new-name",
          new_branch: "same-branch",
        },
      });
    });

    // PR state should be preserved
    const updated = result.current.allEnvironments.find((e) => e.id === "env-1");
    expect(updated?.prUrl).toBe("https://github.com/test/repo/pull/42");
    expect(updated?.prState).toBe("open");

    // clearEnvironmentPr should NOT have been called
    expect(mockClearEnvironmentPr).not.toHaveBeenCalled();
  });

  test("environment-renamed event does not clear PR state when no existing PR", async () => {
    const existingEnv = createMockEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "old-name",
      branch: "old-branch",
      prUrl: null,
      prState: null,
    });

    appCommandStore(environmentStore).setState({
      environments: [existingEnv],
      isLoading: false,
      error: null,
    });

    mockGetEnvironments.mockImplementation(() => Promise.resolve([existingEnv]));

    let capturedCallback: ((event: unknown) => void) | null = null;
    mockListen.mockImplementation((eventName: string, cb: (event: unknown) => void) => {
      if (eventName === "environment-renamed") {
        capturedCallback = cb;
      }
      return Promise.resolve(() => {});
    });

    const { result } = renderHookInAppCommandScope(() => useEnvironments("project-1"));

    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });

    // Fire renamed event with a different branch but no existing PR
    act(() => {
      capturedCallback!({
        payload: {
          environment_id: "env-1",
          new_name: "new-name",
          new_branch: "new-branch",
        },
      });
    });

    // clearEnvironmentPr should NOT have been called (no PR to clear)
    expect(mockClearEnvironmentPr).not.toHaveBeenCalled();
  });
});
