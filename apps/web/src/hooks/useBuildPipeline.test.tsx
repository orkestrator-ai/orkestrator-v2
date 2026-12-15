import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import type { BuildStepConfigs } from "@orkestrator/protocol/build-pipeline";
import * as realBackend from "@/lib/backend";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { getAllLeaves, paneLayoutStore } from "@/stores/paneLayoutStore";
import { uiStore } from "@/stores/uiStore";
import type { KanbanTask } from "@/lib/backend";
import { getWindowBuildPipelineActivation } from "@/lib/pane-selection-storage";
import {
  mockToastError as toastErrorMock,
  mockToastSuccess as toastSuccessMock,
} from "../../../../tests/mocks/sonner";
import { appCommandStore } from "@/test/app-command-store";

const realBackendSnapshot = { ...realBackend };
const startBuildPipelineMock = mock(async (_input: unknown) =>
  buildPipelineFixture({
    id: "pipeline-new",
    environmentId: "env-new",
    taskId: "task-1",
    projectId: "project-1",
  }),
);
const noOperation = { installationId: "install-1", namespace: "ns-1", operation: null };
const getTicketOperationMock = mock(async (_input: unknown): Promise<unknown> => noOperation);
const getBuildPipelineMock = mock(async (id: string) => ({
  snapshot: buildPipelineFixture({
    id,
    environmentId: "env-new",
    taskId: "task-1",
    projectId: "project-1",
  }),
}));
const getKanbanImageDataMock = mock(async (imageId: string) =>
  imageId === "image-bad" ? Promise.reject(new Error("missing image")) : `data:${imageId}`,
);

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  launchBuildPipeline: startBuildPipelineMock,
  getTicketOperation: getTicketOperationMock,
  getBuildPipeline: getBuildPipelineMock,
  getKanbanImageData: getKanbanImageDataMock,
}));

const { useBuildPipeline } = await import("./useBuildPipeline");

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const task: KanbanTask = {
  id: "task-1",
  projectId: "project-1",
  title: "Ship feature",
  description: "Implement the feature",
  acceptanceCriteria: "It works",
  kind: "feature",
  sections: {},
  status: "backlog",
  comments: [{ id: "comment-1", text: "Remember tests", createdAt: "" }],
  images: [
    { id: "image-good", filename: "good.png", createdAt: "" },
    { id: "image-bad", filename: "bad.png", createdAt: "" },
  ],
  createdAt: "",
  order: 0,
};

/** What the build launcher submits: one harness per pipeline step. */
const steps: BuildStepConfigs = {
  build: { agent: "codex", model: "gpt-5.4", reasoningEffort: "high" },
  review: { agent: "claude", model: "opus[1m]" },
  "address-findings": { agent: "codex", model: "gpt-5.4-mini", reasoningEffort: "medium" },
  verify: { agent: "opencode", model: "provider/model-a" },
  pr: { agent: "claude", model: "sonnet", reasoningEffort: "low" },
  "resolve-conflicts": { agent: "codex", model: "gpt-5.4" },
};

const githubIssue = {
  repositoryOwner: "Acme",
  repositoryName: "Widget",
  number: 7,
  url: "https://github.com/Acme/Widget/issues/7",
  title: "GitHub title",
  body: "GitHub body",
  labels: ["bug"],
  status: "open",
  comments: [],
};

const linearIssue = {
  id: "linear-id",
  identifier: "ENG-42",
  title: "Linear title",
  description: "Linear body",
  status: "In Progress",
  teamKey: "ENG",
  url: "https://linear.example/ENG-42",
  updatedAt: "2026-07-29",
  labels: [],
  comments: [],
};

function startInput() {
  return startBuildPipelineMock.mock.calls[0]?.[0] as Record<string, unknown>;
}

function ticketOperation(state: string, extra: Record<string, unknown> = {}) {
  return {
    ...noOperation,
    operation: {
      operationId: "op-1",
      revision: 1,
      stage: state,
      state,
      setup: "none",
      actions: [],
      ...extra,
    },
  };
}

function launchKeys() {
  return startBuildPipelineMock.mock.calls.map(
    (call) => (call[0] as { requestId: string }).requestId,
  );
}

const PENDING_LAUNCHES = "orkestrator.pending-build-launches.v1";

function buildTabs(environmentId: string) {
  const state = appCommandStore(paneLayoutStore).getState().environments.get(environmentId);
  return state ? getAllLeaves(state.root).flatMap((leaf) => leaf.tabs) : [];
}

describe("useBuildPipeline", () => {
  beforeEach(() => {
    cleanup();
    localStorage.clear();
    startBuildPipelineMock.mockClear();
    getTicketOperationMock.mockClear();
    getBuildPipelineMock.mockClear();
    getKanbanImageDataMock.mockClear();
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });
    appCommandStore(paneLayoutStore).setState({
      environments: new Map(),
      hydration: new Map(),
      activeEnvironmentId: null,
    });
    appCommandStore(uiStore).setState({
      selectedProjectId: null,
      selectedEnvironmentId: null,
      collapsedProjects: ["project-1"],
    });
  });

  test("starts from a Kanban revision and leaves build-tab creation to the backend", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    let pipelineId: string | undefined;
    await act(async () => {
      pipelineId = await result.current.startBuild(task, "local", "codex");
    });

    expect(pipelineId).toBe("pipeline-new");
    expect(startBuildPipelineMock).toHaveBeenCalledTimes(1);
    const input = startBuildPipelineMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(input.agentType).toBe("codex");
    expect(input.taskSnapshot).toBeUndefined();
    expect(input.revision).toBe(task.updatedAt ?? task.createdAt);
    expect(getKanbanImageDataMock).not.toHaveBeenCalled();
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-new");
    expect(appCommandStore(uiStore).getState().collapsedProjects).not.toContain("project-1");
    expect(buildTabs("env-new")).toEqual([]);
  });

  test("a start that asks not to open the environment leaves the selection alone", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    try {
      const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

      let pipelineId: string | undefined;
      await act(async () => {
        pipelineId = await result.current.startBuild(task, "local", "codex", {
          openEnvironment: false,
        });
      });

      expect(pipelineId).toBe("pipeline-new");
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
      expect(appCommandStore(uiStore).getState().collapsedProjects).toContain("project-1");
      expect(getWindowBuildPipelineActivation("env-new")).toBeNull();
      expect(appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-new")).toBe(
        true,
      );
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("a background start names the ticket in its failure toast and reports the reason", async () => {
    startBuildPipelineMock.mockRejectedValueOnce(new Error("Docker is not running"));
    const onFailure = mock((_message: string) => {});
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    let pipelineId: string | undefined;
    await act(async () => {
      pipelineId = await result.current.startBuild(task, "local", undefined, {
        openEnvironment: false,
        onFailure,
      });
    });

    expect(pipelineId).toBeUndefined();
    expect(toastErrorMock).toHaveBeenCalledWith('Failed to start the build of "Ship feature"', {
      description: "Docker is not running",
    });
    expect(onFailure).toHaveBeenCalledWith("Docker is not running");
  });

  test("arms the launching Electron window to focus the pipeline after setup", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    try {
      const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

      await act(async () => {
        await result.current.startBuild(task, "local");
      });

      expect(getWindowBuildPipelineActivation("env-new")).toBe("pipeline-new");
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("defers arming when the idempotent start response has no environment yet", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    startBuildPipelineMock.mockResolvedValueOnce(
      buildPipelineFixture({
        id: "pipeline-pending",
        environmentId: "",
        taskId: "task-1",
        projectId: "project-1",
      }),
    );
    try {
      const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

      await act(async () => {
        await result.current.startBuild(task, "local");
      });

      expect(getWindowBuildPipelineActivation("env-later")).toBeNull();
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();

      await act(async () => {
        appCommandStore(buildPipelineStore)
          .getState()
          .replacePipeline(
            buildPipelineFixture({
              id: "pipeline-pending",
              environmentId: "env-later",
              taskId: "task-1",
              projectId: "project-1",
            }),
          );
      });

      expect(getWindowBuildPipelineActivation("env-later")).toBe("pipeline-pending");
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-later");
      expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-1");
    } finally {
      if (descriptor) Object.defineProperty(window, "orkestrator", descriptor);
      else delete window.orkestrator;
    }
  });

  test("sends Linear and GitHub references without ticket bodies", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());
    await act(async () => {
      await result.current.startBuildFromLinearIssue(
        {
          id: "linear-id",
          identifier: "ENG-42",
          title: "Linear title",
          description: "Linear body",
          status: "In Progress",
          teamKey: "ENG",
          url: "https://linear.example/ENG-42",
          updatedAt: "2026-07-29",
          labels: [],
          comments: [
            {
              id: "comment-1",
              body: "A comment",
              authorName: "Ada",
              createdAt: "2026-07-29",
            },
          ],
        },
        "project-1",
        "containerized",
      );
    });
    const linear = startBuildPipelineMock.mock.calls[0]?.[0] as Record<string, any>;
    expect(linear.taskId).toBe("linear-id");
    expect(linear.source).toEqual(
      expect.objectContaining({
        type: "linear",
        issueIdentifier: "ENG-42",
      }),
    );
    expect(linear.taskSnapshot).toBeUndefined();
    startBuildPipelineMock.mockClear();
    await act(async () => {
      await result.current.startBuildFromGitHubIssue(
        {
          repositoryOwner: "Acme",
          repositoryName: "Widget",
          number: 7,
          url: "https://github.com/Acme/Widget/issues/7",
          title: "GitHub title",
          body: "GitHub body",
          labels: ["bug"],
          status: "open",
          comments: [{ id: 1, body: "Please fix", authorLogin: "grace" }],
        },
        "project-1",
        "local",
        "claude",
        {
          existingEnvironmentId: "env-existing",
          featurePlanId: "feature-1",
        },
      );
    });
    const github = startBuildPipelineMock.mock.calls[0]?.[0] as Record<string, any>;
    expect(github.taskId).toBe("github:acme/widget#7");
    expect(github.existingEnvironmentId).toBe("env-existing");
    expect(github.featurePlanId).toBe("feature-1");
    expect(github.taskSnapshot).toBeUndefined();
  });

  test("preserves supported Linear metadata without sending discussion", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuildFromLinearIssue(
        {
          ...linearIssue,
          creatorName: "Grace",
          assigneeName: "Ada",
          createdAt: "2026-07-28",
          projectName: "Desktop",
          cycleName: "July",
          comments: [
            {
              id: "comment-attributed",
              body: "Attributed comment",
              authorName: "Ada",
              createdAt: "2026-07-29",
              updatedAt: "2026-07-30",
            },
            {
              id: "comment-anonymous",
              body: "Unattributed comment",
              createdAt: "2026-07-30",
            },
          ],
        },
        "project-1",
        "local",
      );
    });

    const input = startInput() as Record<string, any>;
    expect(input.source).toEqual({
      type: "linear",
      issueId: "linear-id",
      issueIdentifier: "ENG-42",
      issueUrl: "https://linear.example/ENG-42",
      status: "In Progress",
      teamKey: "ENG",
      updatedAt: "2026-07-29",
    });
    expect(input.revision).toBe("2026-07-29");
    // Creator, assignee, and creation dates are accepted input metadata, but
    // are deliberately not invented as fields on the narrower protocol source.
    expect(input.source).not.toHaveProperty("creatorName");
    expect(input.source).not.toHaveProperty("assigneeName");
    expect(input.source).not.toHaveProperty("createdAt");
  });

  test("can omit Linear discussion while retaining issue metadata in build context", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuildFromLinearIssue(
        {
          ...linearIssue,
          comments: [
            {
              id: "comment-1",
              body: "Do not include this discussion",
              authorName: "Ada",
              createdAt: "2026-07-29",
            },
          ],
        },
        "project-1",
        "local",
        { includeComments: false },
      );
    });

    expect(startInput().includeComments).toBe(false);
  });

  test("omits optional Linear context when it is unavailable", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuildFromLinearIssue(
        {
          ...linearIssue,
          description: "",
          status: "",
          url: undefined,
          teamKey: undefined,
          comments: [],
        },
        "project-1",
        "local",
      );
    });

    const input = startInput() as Record<string, any>;
    expect(input.namingPrompt).toBeUndefined();
    expect(input.source.issueUrl).toBeUndefined();
    expect(input.source.status).toBe("");
    expect(input.source.teamKey).toBeUndefined();
  });

  test("preserves supported GitHub dates without sending discussion", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuildFromGitHubIssue(
        {
          ...githubIssue,
          authorLogin: "grace",
          assigneeLogins: ["ada", "linus"],
          createdAt: "2026-07-28",
          updatedAt: "2026-07-30",
          comments: [
            {
              id: 1,
              body: "Attributed comment",
              authorLogin: "ada",
              createdAt: "2026-07-29",
              updatedAt: "2026-07-30",
            },
            {
              id: "anonymous",
              body: "Unattributed comment",
              createdAt: "2026-07-30",
            },
          ],
        },
        "project-1",
        "local",
      );
    });

    const input = startInput() as Record<string, any>;
    expect(input.source).toEqual({
      type: "github",
      repositoryOwner: "Acme",
      repositoryName: "Widget",
      issueNumber: 7,
      issueUrl: "https://github.com/Acme/Widget/issues/7",
      status: "open",
      updatedAt: "2026-07-30",
    });
    expect(input.revision).toBe(input.source.updatedAt);
    // The protocol source identifies the issue; personal metadata and comment
    // dates stay out of that durable routing object.
    expect(input.source).not.toHaveProperty("authorLogin");
    expect(input.source).not.toHaveProperty("assigneeLogins");
    expect(input.source).not.toHaveProperty("createdAt");
  });

  test("returns undefined without creating renderer state when the backend rejects start", async () => {
    startBuildPipelineMock.mockRejectedValueOnce(new Error("backend unavailable"));
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    let pipelineId: string | undefined;
    await act(async () => {
      pipelineId = await result.current.startBuild(task, "local");
    });

    expect(pipelineId).toBeUndefined();
    expect(appCommandStore(buildPipelineStore).getState().pipelines.size).toBe(0);
    expect(appCommandStore(paneLayoutStore).getState().environments.size).toBe(0);
  });

  test("forwards the launcher's per-step configuration verbatim", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuild(task, "local", "codex", { steps });
    });

    // Verbatim: the backend, not the renderer, decides what a step means.
    expect(startInput().steps).toEqual(steps);
  });

  test("a GitHub issue build carries the same per-step configuration", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuildFromGitHubIssue(githubIssue, "project-1", "local", "claude", {
        steps,
      });
    });

    expect(startInput().steps).toEqual(steps);
    // The backend resolves the pipeline agent; the launcher's override travels as chosen.
    expect(startInput().agentType).toBe("claude");
  });

  test("the Linear entry point carries per-step launcher configuration", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    // The defaulted fourth argument preserves the existing three-argument API
    // shape while allowing the Linear launcher to configure every stage.
    expect(result.current.startBuildFromLinearIssue.length).toBe(3);
    await act(async () => {
      await result.current.startBuildFromLinearIssue(linearIssue, "project-1", "local", { steps });
    });

    expect(startInput().steps).toEqual(steps);
    expect(startInput().agentType).toBeUndefined();
  });

  test("a container launch carries the chosen network access to the new environment", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuildFromLinearIssue(linearIssue, "project-1", "containerized", {
        networkAccessMode: "full",
      });
    });

    expect(startInput().environmentOptions).toEqual({ networkAccessMode: "full" });
  });

  test("a local launch sends no network access: a worktree has no firewall", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuild(task, "local", undefined, { networkAccessMode: "full" });
    });

    expect(startInput()).not.toHaveProperty("environmentOptions");
  });

  test("sends only the launch's explicit choices, leaving defaults to the backend", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuild(task, "local");
    });

    const input = startInput();
    expect(input).not.toHaveProperty("agentType");
    expect(input).not.toHaveProperty("steps");
    expect(input).not.toHaveProperty("reviewers");
    expect(input).not.toHaveProperty("reviewPreparation");
  });

  test("an unknown-command answer fails the launch like any other error", async () => {
    startBuildPipelineMock.mockImplementationOnce(async () => {
      throw new Error("Unknown backend command: launch_ticket_build");
    });
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    let pipelineId: string | undefined;
    await act(async () => {
      pipelineId = await result.current.startBuild(task, "local");
    });

    expect(pipelineId).toBeUndefined();
    expect(toastErrorMock).toHaveBeenCalledWith("Failed to start build pipeline", {
      description: "Unknown backend command: launch_ticket_build",
    });
  });

  test("announces the start and names the reason a start failed", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.startBuild(task, "local");
    });
    expect(toastSuccessMock).toHaveBeenCalledWith("Build pipeline started");
    expect(toastErrorMock).not.toHaveBeenCalled();

    startBuildPipelineMock.mockRejectedValueOnce(new Error("backend unavailable"));
    await act(async () => {
      await result.current.startBuild(task, "local");
    });
    expect(toastErrorMock).toHaveBeenCalledWith("Failed to start build pipeline", {
      description: "backend unavailable",
    });

    toastErrorMock.mockClear();
    // A non-Error rejection still has to say something to the user.
    startBuildPipelineMock.mockRejectedValueOnce("plain string failure");
    await act(async () => {
      await result.current.startBuild(task, "local");
    });
    expect(toastErrorMock).toHaveBeenCalledWith("Failed to start build pipeline", {
      description: "plain string failure",
    });
  });

  test("a launch whose reply and status read were both lost reconciles its key after a reload", async () => {
    startBuildPipelineMock.mockRejectedValueOnce(new Error("connection lost"));
    getTicketOperationMock.mockRejectedValueOnce(new Error("connection lost"));
    const first = renderHookInAppCommandScope(() => useBuildPipeline());

    let pipelineId: string | undefined = "unset";
    await act(async () => {
      pipelineId = await first.result.current.startBuild(task, "local");
    });
    expect(pipelineId).toBeUndefined();
    const [requestId] = launchKeys();
    // The key outlives the failure, and holds no ticket content.
    const stored = localStorage.getItem(PENDING_LAUNCHES) ?? "";
    expect(stored).toContain(requestId!);
    expect(stored).not.toContain(task.title);
    expect(stored).not.toContain(task.description);

    // Still unreachable: nothing is started under a new key.
    getTicketOperationMock.mockRejectedValueOnce(new Error("connection lost"));
    await act(async () => {
      pipelineId = await first.result.current.startBuild(task, "local");
    });
    expect(pipelineId).toBeUndefined();
    expect(startBuildPipelineMock).toHaveBeenCalledTimes(1);

    // A reload: only the browser's storage survives. The first build has
    // since ended, so the backend's active-build guard no longer applies.
    first.unmount();
    cleanup();
    getTicketOperationMock.mockResolvedValueOnce(
      ticketOperation("succeeded", { pipelineId: "pipeline-new", environmentId: "env-new" }),
    );
    getBuildPipelineMock.mockResolvedValueOnce({
      snapshot: buildPipelineFixture({
        id: "pipeline-new",
        environmentId: "env-new",
        taskId: "task-1",
        projectId: "project-1",
        phase: "complete",
      }),
    });
    const reloaded = renderHookInAppCommandScope(() => useBuildPipeline());
    await act(async () => {
      pipelineId = await reloaded.result.current.startBuild(task, "local");
    });

    expect(pipelineId).toBe("pipeline-new");
    expect(startBuildPipelineMock).toHaveBeenCalledTimes(1);
    expect(getTicketOperationMock.mock.calls.at(-1)?.[0]).toEqual({
      projectId: "project-1",
      taskId: "task-1",
      requestId,
    });
    expect(appCommandStore(buildPipelineStore).getState().pipelines.has("pipeline-new")).toBe(true);
    expect(localStorage.getItem(PENDING_LAUNCHES)).toBeNull();
  });

  test("a pending launch known to have failed gives the next click a fresh key", async () => {
    startBuildPipelineMock.mockRejectedValueOnce(new Error("connection lost"));
    getTicketOperationMock.mockRejectedValueOnce(new Error("connection lost"));
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());
    await act(async () => {
      await result.current.startBuild(task, "local");
    });

    getTicketOperationMock.mockResolvedValueOnce(ticketOperation("failed"));
    let pipelineId: string | undefined;
    await act(async () => {
      pipelineId = await result.current.startBuild(task, "local");
    });

    expect(pipelineId).toBe("pipeline-new");
    const [lost, fresh] = launchKeys();
    expect(launchKeys()).toHaveLength(2);
    expect(fresh).not.toBe(lost);
    expect(getTicketOperationMock.mock.calls.at(-1)?.[0]).toMatchObject({ requestId: lost });
    expect(localStorage.getItem(PENDING_LAUNCHES)).toBeNull();
  });

  test("a pending launch that started for an older revision does not block a new build", async () => {
    startBuildPipelineMock.mockRejectedValueOnce(new Error("connection lost"));
    getTicketOperationMock.mockRejectedValueOnce(new Error("connection lost"));
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());
    await act(async () => {
      await result.current.startBuild(task, "local");
    });

    getTicketOperationMock.mockResolvedValueOnce(
      ticketOperation("succeeded", { pipelineId: "pipeline-old" }),
    );
    await act(async () => {
      await result.current.startBuild({ ...task, updatedAt: "2026-12-01" }, "local");
    });

    expect(launchKeys()).toHaveLength(2);
    expect(launchKeys()[1]).not.toBe(launchKeys()[0]);
    expect(startBuildPipelineMock.mock.calls[1]?.[0]).toMatchObject({ revision: "2026-12-01" });
    expect(getBuildPipelineMock).not.toHaveBeenCalled();
  });

  test("a launch still being admitted is reported, not started again", async () => {
    startBuildPipelineMock.mockRejectedValueOnce(new Error("connection lost"));
    getTicketOperationMock.mockResolvedValueOnce(ticketOperation("running"));
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());
    await act(async () => {
      await result.current.startBuild(task, "local");
    });

    toastErrorMock.mockClear();
    getTicketOperationMock.mockResolvedValueOnce(ticketOperation("running"));
    let pipelineId: string | undefined = "unset";
    await act(async () => {
      pipelineId = await result.current.startBuild(task, "local");
    });

    expect(pipelineId).toBeUndefined();
    expect(startBuildPipelineMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).toHaveBeenCalledWith("Failed to start build pipeline", {
      description: "This ticket's previous build request is still starting.",
    });
    expect(localStorage.getItem(PENDING_LAUNCHES)).toContain(launchKeys()[0]!);
  });

  test("navigation does not synthesize a build tab before backend layout hydration", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-nav",
      taskId: "task-nav",
      projectId: "project-nav",
      environmentId: "env-nav",
    });
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.navigateToPipeline(pipeline);
      await result.current.navigateToPipeline(pipeline);
    });

    expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-nav");
    expect(buildTabs("env-nav")).toHaveLength(0);
  });

  test("finds and focuses an existing build tab inside a nested split tree", async () => {
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-split",
          {
            containerId: null,
            activePaneId: "pane-other",
            root: {
              kind: "split",
              id: "split-root",
              direction: "horizontal",
              sizes: [40, 60],
              depth: 0,
              children: [
                {
                  kind: "leaf",
                  id: "pane-other",
                  tabs: [{ id: "terminal", type: "plain" }],
                  activeTabId: "terminal",
                },
                {
                  kind: "split",
                  id: "split-nested",
                  direction: "vertical",
                  sizes: [50, 50],
                  depth: 1,
                  children: [
                    {
                      kind: "leaf",
                      id: "pane-empty",
                      tabs: [],
                      activeTabId: null,
                    },
                    {
                      kind: "leaf",
                      id: "pane-build",
                      tabs: [
                        {
                          id: "existing-build-tab",
                          type: "claude-build",
                          buildTabData: {
                            environmentId: "env-split",
                            pipelineId: "pipeline-original",
                            taskId: "task-split",
                            isLocal: true,
                          },
                        },
                      ],
                      activeTabId: null,
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]),
      hydration: new Map(),
      activeEnvironmentId: null,
    });
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.navigateToPipeline({
        id: "pipeline-newer",
        environmentId: "env-split",
        environmentType: "local",
        projectId: "project-1",
        taskId: "task-split",
      });
    });

    const environment = appCommandStore(paneLayoutStore).getState().environments.get("env-split");
    expect(buildTabs("env-split").filter((tab) => tab.type === "claude-build")).toHaveLength(1);
    expect(environment?.activePaneId).toBe("pane-build");
    expect(
      environment &&
        getAllLeaves(environment.root).find((leaf) => leaf.id === "pane-build")?.activeTabId,
    ).toBe("existing-build-tab");
  });

  test("does not race pending hydration with renderer-owned tab creation", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-hydrated",
      taskId: "task-hydrated",
      projectId: "project-hydrated",
      environmentId: "env-hydrated",
    });
    const paneStore = appCommandStore(paneLayoutStore).getState();
    paneStore.setActiveEnvironment("env-hydrated");
    paneStore.beginHydration("env-hydrated");
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    let navigation!: Promise<void>;
    act(() => {
      navigation = result.current.navigateToPipeline(pipeline);
    });
    expect(buildTabs("env-hydrated")).toHaveLength(0);

    act(() => {
      appCommandStore(paneLayoutStore)
        .getState()
        .finishHydration("env-hydrated", {
          containerId: null,
          activePaneId: "restored",
          root: {
            kind: "leaf",
            id: "restored",
            tabs: [{ id: "restored-terminal", type: "plain" }],
            activeTabId: "restored-terminal",
          },
        });
    });
    await act(async () => {
      await navigation;
    });

    expect(buildTabs("env-hydrated").map((tab) => tab.id)).toEqual(["restored-terminal"]);
    const environment = appCommandStore(paneLayoutStore)
      .getState()
      .environments.get("env-hydrated");
    expect(environment?.activePaneId).toBe("restored");
    expect(environment && getAllLeaves(environment.root)[0]?.activeTabId).toBe("restored-terminal");
  });
});

describe("useBuildPipeline navigation", () => {
  beforeEach(() => {
    cleanup();
    startBuildPipelineMock.mockClear();
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });
    appCommandStore(paneLayoutStore).setState({
      environments: new Map(),
      hydration: new Map(),
      activeEnvironmentId: null,
    });
    appCommandStore(uiStore).setState({
      selectedProjectId: null,
      selectedEnvironmentId: null,
      collapsedProjects: ["project-1"],
    });
  });

  test("navigates to the pipeline the store holds for a task", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-known",
      environmentId: "env-known",
      taskId: "task-1",
      projectId: "project-1",
    });
    appCommandStore(buildPipelineStore).getState().replacePipeline(pipeline);
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.navigateToBuild(task);
    });

    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-known");
    expect(buildTabs("env-known")).toEqual([]);
  });

  test("does nothing when the task has no pipeline in the store", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.navigateToBuild(task);
    });

    // Silently opening an empty environment would be worse than doing nothing.
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
    expect(appCommandStore(paneLayoutStore).getState().environments.size).toBe(0);
  });

  test("ignores a pipeline that has no environment yet", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.navigateToPipeline({
        environmentId: "",
        projectId: "project-1",
        taskId: "task-1",
      });
    });

    expect(appCommandStore(paneLayoutStore).getState().environments.size).toBe(0);
  });

  test("does not create a containerized pipeline tab in the renderer", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.navigateToPipeline({
        id: "pipeline-container",
        environmentId: "env-container",
        environmentType: "containerized",
        projectId: "project-1",
        taskId: "task-1",
      });
    });

    expect(buildTabs("env-container")).toEqual([]);
  });

  test("navigates legacy pipeline references without inventing layout metadata", async () => {
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());

    await act(async () => {
      await result.current.navigateToPipeline({
        environmentId: "env-legacy",
        projectId: "project-legacy",
        taskId: "legacy-42",
      });
    });

    expect(buildTabs("env-legacy")).toEqual([]);
    expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-legacy");
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-legacy");
  });

  test("navigation never waits on a stalled pane hydration", async () => {
    appCommandStore(paneLayoutStore).setState({
      environments: new Map(),
      hydration: new Map([["env-stalled", "pending"]]),
      activeEnvironmentId: null,
    });
    const { result } = renderHookInAppCommandScope(() => useBuildPipeline());
    await act(async () => {
      await result.current.navigateToPipeline({
        id: "pipeline-stalled",
        environmentId: "env-stalled",
        environmentType: "local",
        projectId: "project-1",
        taskId: "task-1",
      });
    });

    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-stalled");
    expect(buildTabs("env-stalled")).toEqual([]);
  });
});
