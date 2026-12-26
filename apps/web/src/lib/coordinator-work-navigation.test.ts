import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { appCommandScope } from "@/lib/node-scope-slots";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { clientEnvironmentFixture } from "@/test/environments-results";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import {
  BUILD_PIPELINE_VERSION,
  buildPipelineStore,
  withBuildPipelineFinishedAt,
  type BuildPipeline,
} from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { uiStore } from "@/stores/uiStore";
import { onGraphRunViewRequested, takePendingGraphRunView } from "./graph-run-navigation";
import {
  openCoordinatorWorkTarget,
  type CoordinatorWorkNavigation,
} from "./coordinator-work-navigation";
import { appCommandStore } from "@/test/app-command-store";
import { createSessionKey } from "./utils";
import { invoke } from "@/lib/native/backend";
import { mockToastInfo, resetSonnerMocks } from "../../../../tests/mocks/sonner";

function seedLayout() {
  appCommandStore(paneLayoutStore).setState({
    activeEnvironmentId: "env-1",
    hydration: new Map([["env-1", "done"]]),
    environments: new Map([
      [
        "env-1",
        {
          root: {
            kind: "split",
            id: "split-1",
            direction: "horizontal",
            children: [
              {
                kind: "leaf",
                id: "pane-1",
                tabs: [{ id: "terminal-1", type: "terminal" }],
                activeTabId: "terminal-1",
              },
              {
                kind: "leaf",
                id: "pane-2",
                tabs: [
                  {
                    id: "worker-tab",
                    type: "agent-native",
                    nativeAgentData: { environmentId: "env-1", platform: "claude" },
                  },
                  {
                    id: "review-reviewer",
                    type: "multi-review",
                    multiReviewTabData: {
                      environmentId: "env-1",
                      workflowId: "review-1",
                      reviewerId: "r1",
                    },
                  },
                  {
                    id: "review-main",
                    type: "multi-review",
                    multiReviewTabData: { environmentId: "env-1", workflowId: "review-1" },
                  },
                ],
                activeTabId: "review-reviewer",
              },
            ],
            sizes: [50, 50],
          },
          activePaneId: "pane-1",
          containerId: null,
        },
      ],
    ]),
  } as never);
}

function navigation(): CoordinatorWorkNavigation & {
  [K in keyof CoordinatorWorkNavigation]: ReturnType<typeof mock>;
} {
  return {
    openPullRequest: mock(() => undefined),
    openRemote: mock(() => undefined),
    openBuild: mock(() => undefined),
  };
}

const activeTab = (paneId: string) =>
  appCommandStore(paneLayoutStore)
    .getState()
    .getAllTabs("env-1")
    .find(
      (tab) =>
        appCommandStore(paneLayoutStore).getState().findPaneWithTab(tab.id, "env-1")?.id ===
          paneId &&
        appCommandStore(paneLayoutStore).getState().findPaneWithTab(tab.id, "env-1")
          ?.activeTabId === tab.id,
    )?.id;

describe("openCoordinatorWorkTarget", () => {
  beforeEach(() => {
    seedLayout();
    appCommandStore(uiStore).setState({ selectedProjectId: null, selectedEnvironmentId: null });
  });
  afterEach(() => {
    takePendingGraphRunView();
  });

  test("a worker row selects its environment and focuses the delegated tab", () => {
    openCoordinatorWorkTarget(
      { type: "worker-tab", projectId: "project-1", environmentId: "env-1", tabId: "worker-tab" },
      navigation(),
    );
    expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-1");
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    expect(activeTab("pane-2")).toBe("worker-tab");
    expect(appCommandStore(paneLayoutStore).getState().getActivePaneId("env-1")).toBe("pane-2");
  });

  test.each([false, true])(
    "resolves an unread result from the restored layout and current record (cleared=%s)",
    (cleared) => {
      const environments = appCommandStore(environmentStore);
      const previous = environments.getState().environments;
      const panes = appCommandStore(paneLayoutStore);
      const tabKeys = ["worker-tab", "closed-tab"].map((tabId) => createSessionKey("env-1", tabId));
      try {
        environments.setState({
          environments: [
            clientEnvironmentFixture({
              hasUnreadWork: true,
              unreadReason: "agent_finished",
              unreadSessionKeys: tabKeys,
            }),
          ],
        });
        appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
        panes.setState({ hydration: new Map([["env-1", "pending"]]) });
        openCoordinatorWorkTarget(
          { type: "unread-result", projectId: "project-1", environmentId: "env-1" },
          navigation(),
        );
        expect(activeTab("pane-2")).toBe("review-reviewer");
        if (cleared) environments.getState().updateEnvironment("env-1", { hasUnreadWork: false });
        panes.getState().finishHydration("env-1");
        expect(activeTab("pane-2")).toBe(cleared ? "review-reviewer" : "worker-tab");
      } finally {
        environments.setState({ environments: previous });
      }
    },
  );

  test("a Multi Review row focuses the review's own tab, not a reviewer's", () => {
    openCoordinatorWorkTarget(
      { type: "review", projectId: "project-1", environmentId: "env-1", workflowId: "review-1" },
      navigation(),
    );
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    expect(activeTab("pane-2")).toBe("review-main");
  });

  test.each([false, true])(
    "restores a closed review tab after hydration (delayed=%s)",
    (delayed) => {
      const store = appCommandStore(paneLayoutStore).getState();
      store.removeTab("pane-2", "review-main", "env-1");
      if (delayed)
        appCommandStore(paneLayoutStore).setState({ hydration: new Map([["env-1", "pending"]]) });
      openCoordinatorWorkTarget(
        { type: "review", projectId: "project-1", environmentId: "env-1", workflowId: "review-1" },
        navigation(),
      );
      if (delayed) {
        expect(store.getAllTabs("env-1").some((t) => t.id === "multi-review:review-1")).toBe(false);
        appCommandStore(paneLayoutStore).getState().finishHydration("env-1");
      }
      expect(activeTab("pane-1")).toBe("multi-review:review-1");
      expect(
        store
          .getAllTabs("env-1")
          .filter(
            (t) =>
              t.multiReviewTabData?.workflowId === "review-1" && !t.multiReviewTabData.reviewerId,
          ),
      ).toHaveLength(1);
    },
  );

  test("a build row activates the build tab through the pipeline activation path", () => {
    const nav = navigation();
    openCoordinatorWorkTarget(
      { type: "build", projectId: "project-1", pipelineId: "pipe-1", environmentId: "env-9" },
      nav,
    );
    expect(nav.openBuild).toHaveBeenCalledWith("project-1", "pipe-1", "env-9", appCommandScope());
  });

  test("a build row opens on the scope it names", () => {
    const windowScope = new WindowScope();
    try {
      const leaf = windowScope.open({
        role: "leaf",
        client: new FakeNodeClient({ nodeId: "bk_leaf-node" as BackendId }),
      });
      const nav = navigation();
      openCoordinatorWorkTarget(
        { type: "build", projectId: "project-1", pipelineId: "pipe-1" },
        nav,
        leaf,
      );
      expect(nav.openBuild).toHaveBeenCalledWith("project-1", "pipe-1", undefined, leaf);
    } finally {
      windowScope.dispose();
    }
  });

  test("a graph run row selects its environment and asks the run view to open it", () => {
    const seen: unknown[] = [];
    const off = onGraphRunViewRequested((request) => {
      seen.push(request);
      return true;
    });
    try {
      openCoordinatorWorkTarget(
        {
          type: "graph-run",
          projectId: "project-1",
          environmentId: "env-1",
          runId: "run-1",
          title: "Ship it",
        },
        navigation(),
      );
    } finally {
      off();
    }
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    expect(seen).toEqual([
      {
        runId: "run-1",
        projectId: "project-1",
        environmentId: "env-1",
        mock: false,
        title: "Ship it",
      },
    ]);
  });

  test("a pull request row opens the pull request", () => {
    const nav = navigation();
    openCoordinatorWorkTarget({ type: "pull-request", url: "https://github.com/o/r/pull/4" }, nav);
    expect(nav.openPullRequest).toHaveBeenCalledWith("https://github.com/o/r/pull/4");
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
  });

  test("work on another node opens through that node's workspace", () => {
    const nav = navigation();
    const target = {
      type: "remote" as const,
      nodeId: "node-b",
      projectId: "remote-project",
      environmentId: "remote-env",
      title: "remote worker",
    };
    openCoordinatorWorkTarget(target, nav);
    expect(nav.openRemote).toHaveBeenCalledWith(target);
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
  });
});

test.each(["worker-tab", "build", "review", "graph-run"] as const)(
  "remote %s keeps its surface in the window's request for that node",
  async (type) => {
    const { portalStore } = await import("@/lib/portal/portal-store");
    const { useRemoteWorkspaceStore } = await import("@/stores/remoteWorkspaceStore");
    const originalPortal = portalStore.getState();
    const originalRemote = useRemoteWorkspaceStore.getState();
    const base = { projectId: "p", environmentId: "e" };
    const workTarget =
      type === "worker-tab"
        ? { ...base, type, tabId: "tab" }
        : type === "build"
          ? { ...base, type, pipelineId: "pipe" }
          : type === "review"
            ? { ...base, type, workflowId: "review" }
            : { ...base, type, runId: "run" };
    try {
      portalStore.store.setState({ selfId: "local" as never });
      openCoordinatorWorkTarget({
        type: "remote",
        nodeId: "remote",
        ...base,
        title: "Work",
        workTarget,
      });
      const request = useRemoteWorkspaceStore.getState().requests.remote!.request;
      expect(request).toHaveProperty("workTarget", workTarget);
    } finally {
      portalStore.store.setState(originalPortal, true);
      useRemoteWorkspaceStore.setState(originalRemote, true);
    }
  },
);

test("a work selection back to the command node activates its surface locally", async () => {
  const { portalStore } = await import("@/lib/portal/portal-store");
  const original = portalStore.getState();
  try {
    seedLayout();
    portalStore.store.setState({ selfId: "command" as never });
    openCoordinatorWorkTarget({
      type: "remote",
      nodeId: "command",
      projectId: "project-1",
      environmentId: "env-1",
      title: "Worker",
      workTarget: {
        type: "worker-tab",
        projectId: "project-1",
        environmentId: "env-1",
        tabId: "worker-tab",
      },
    });
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    expect(
      appCommandStore(paneLayoutStore).getState().environments.get("env-1")?.activePaneId,
    ).toBe("pane-2");
  } finally {
    portalStore.store.setState(original, true);
  }
});

describe("a named tab that may be gone", () => {
  const environments = appCommandStore(environmentStore);
  const panes = appCommandStore(paneLayoutStore);
  const nativeInvoke = invoke as unknown as ReturnType<typeof mock>;
  const layoutOf = (...ids: string[]) => ({
    version: 1,
    environmentId: "env-1",
    containerId: null,
    activePaneId: "pane",
    root: {
      kind: "leaf",
      id: "pane",
      tabs: ids.map((id) => ({ id, type: "plain" })),
      activeTabId: ids[0] ?? null,
    },
    updatedAt: "2026-12-22T00:00:00Z",
    revision: 1,
  });
  const openTab = (tabId: string, link?: true) =>
    openCoordinatorWorkTarget(
      {
        type: "worker-tab",
        projectId: "project-1",
        environmentId: "env-1",
        tabId,
        link,
      },
      navigation(),
    );
  /** Lets the layout read and what follows it settle. */
  const settle = async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  };

  beforeEach(() => {
    seedLayout();
    resetSonnerMocks();
    environments.setState({
      environments: [clientEnvironmentFixture({ id: "env-1", name: "feature" })],
    });
  });
  afterEach(() => {
    // Leaving the environment ends any link still waiting for its tab.
    appCommandStore(uiStore).getState().selectProject(null);
    nativeInvoke.mockReset();
    environments.setState({ environments: [] });
  });

  const answer = (layout: unknown) =>
    nativeInvoke.mockImplementation(async (command: string) =>
      command === "get_pane_layout" ? layout : undefined,
    );

  test.each([
    ["the saved layout lacks it", layoutOf("other")],
    ["the environment has no saved layout", null],
  ])("is reported when %s, even while the environment is stopped", async (_name, layout) => {
    panes.setState({ hydration: new Map() });
    answer(layout);
    openTab("gone", true);
    await settle();
    expect(mockToastInfo).toHaveBeenCalledWith("That tab is no longer open", {
      description: "Showing feature without it.",
    });
    // The activation is dropped: a later tab of that name does not take focus.
    panes.getState().addTab("pane-1", { id: "gone", type: "plain" } as never, "env-1");
    panes.getState().setActiveTab("pane-1", "terminal-1", "env-1");
    panes.setState({ hydration: new Map([["env-1", "done"]]) });
    expect(activeTab("pane-1")).toBe("terminal-1");
  });

  test("still opens once the layout here restores it", async () => {
    panes.setState({ hydration: new Map([["env-1", "pending"]]) });
    answer(layoutOf("worker-tab"));
    openTab("worker-tab", true);
    await settle();
    panes.getState().finishHydration("env-1");
    expect(activeTab("pane-2")).toBe("worker-tab");
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  test.each([
    [
      "its environment is still being set up",
      { setupPhase: "running" },
      async (): Promise<unknown> => null,
    ],
    [
      "its launch is still pending",
      { pendingAgentLaunch: true },
      async (): Promise<unknown> => null,
    ],
    ["the layout could not be read", {}, async () => Promise.reject(new Error("offline"))],
    ["the layout is not readable", {}, async () => ({ ...layoutOf(), root: { kind: "new" } })],
  ])("is not called gone when %s", async (_name, record, read) => {
    environments.setState({
      environments: [clientEnvironmentFixture({ id: "env-1", ...record } as never)],
    });
    nativeInvoke.mockImplementation(async (command: string) =>
      command === "get_pane_layout" ? read() : undefined,
    );
    openTab("gone", true);
    await settle();
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  test("only the latest click is reported, and only when asked", async () => {
    answer(layoutOf("other"));
    openTab("gone", true);
    openTab("worker-tab", true);
    openTab("gone-quietly");
    await settle();
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  const setEnvironment = (record: Record<string, unknown>) =>
    environments.setState({
      environments: [
        clientEnvironmentFixture({ id: "env-1", name: "feature", ...record } as never),
      ],
    });

  test.each([
    ["setupPhase", { setupPhase: "running" }, { setupPhase: "ready" }],
    ["the agent launch", { pendingAgentLaunch: true }, { pendingAgentLaunch: false }],
  ])("is reported once when %s settles without it", async (_name, during, after) => {
    setEnvironment(during);
    answer(layoutOf("other"));
    openTab("gone", true);
    await settle();
    expect(mockToastInfo).not.toHaveBeenCalled();
    setEnvironment(after);
    await settle();
    // Later changes to the environment do not ask again.
    setEnvironment({ ...after, name: "renamed" });
    await settle();
    expect(mockToastInfo.mock.calls).toEqual([
      ["That tab is no longer open", { description: "Showing feature without it." }],
    ]);
    // Nor does a later tab that reuses the ID take focus.
    panes.getState().addTab("pane-1", { id: "gone", type: "plain" } as never, "env-1");
    panes.getState().setActiveTab("pane-1", "terminal-1", "env-1");
    expect(activeTab("pane-1")).toBe("terminal-1");
  });

  test("is asked again when setup begins during the layout read", async () => {
    const read = Promise.withResolvers<unknown>();
    nativeInvoke.mockImplementation(async (command: string) =>
      command === "get_pane_layout" ? read.promise : undefined,
    );
    openTab("gone", true);
    setEnvironment({ setupPhase: "running" });
    read.resolve(layoutOf("other"));
    await settle();
    expect(mockToastInfo).not.toHaveBeenCalled();
    setEnvironment({ setupPhase: "ready" });
    await settle();
    expect(mockToastInfo).toHaveBeenCalledTimes(1);
  });

  test("a tab that setup itself opens is focused, not reported", async () => {
    setEnvironment({ setupPhase: "running" });
    answer(layoutOf("launched"));
    openTab("launched", true);
    await settle();
    panes.getState().addTab("pane-1", { id: "launched", type: "plain" } as never, "env-1");
    expect(activeTab("pane-1")).toBe("launched");
    setEnvironment({ setupPhase: "ready" });
    await settle();
    expect(mockToastInfo).not.toHaveBeenCalled();
  });

  test.each([
    [
      "another environment",
      () => appCommandStore(uiStore).getState().selectProjectAndEnvironment("project-1", "env-2"),
    ],
    [
      "another environment and back",
      () => {
        const ui = appCommandStore(uiStore).getState();
        ui.selectProjectAndEnvironment("project-1", "env-2");
        ui.selectProjectAndEnvironment("project-1", "env-1");
      },
    ],
    [
      "an environment on another machine",
      () =>
        getWindowScope().select({
          nodeId: "bk_other" as BackendId,
          projectId: "p",
          environmentId: "env-1",
        }),
    ],
  ])("a delayed lookup neither reports nor focuses over %s", async (_name, navigate) => {
    const read = Promise.withResolvers<unknown>();
    nativeInvoke.mockImplementation(async (command: string) =>
      command === "get_pane_layout" ? read.promise : undefined,
    );
    openTab("gone", true);
    navigate();
    read.resolve(layoutOf("other"));
    await settle();
    expect(mockToastInfo).not.toHaveBeenCalled();
    panes.getState().addTab("pane-1", { id: "gone", type: "plain" } as never, "env-1");
    panes.getState().setActiveTab("pane-1", "terminal-1", "env-1");
    expect(activeTab("pane-1")).toBe("terminal-1");
  });

  test.each([
    ["is reported when that machine's saved layout lacks it", () => layoutOf("other"), 1],
    [
      "is not called gone when that machine does not answer",
      () => {
        throw new Error("offline");
      },
      0,
    ],
  ])("on another machine it %s", async (_name, read, reports) => {
    const windowScope = new WindowScope();
    const client = new FakeNodeClient({ nodeId: "bk_leaf" as BackendId });
    client.respond("get_pane_layout", read);
    const leaf = windowScope.open({ role: "leaf", client });
    try {
      // The command node's environment of the same ID still has the tab.
      answer(layoutOf("gone"));
      leaf.store(environmentStore).setState({
        environments: [clientEnvironmentFixture({ id: "env-1", name: "on the leaf" })],
      });
      openCoordinatorWorkTarget(
        {
          type: "worker-tab",
          projectId: "project-1",
          environmentId: "env-1",
          tabId: "gone",
          link: true,
        },
        navigation(),
        leaf,
      );
      for (let turn = 0; turn < 5; turn += 1) await settle();
      expect(mockToastInfo.mock.calls).toEqual(
        reports
          ? [["That tab is no longer open", { description: "Showing on the leaf without it." }]]
          : [],
      );
      expect(client.calls("get_pane_layout").length).toBeGreaterThan(0);
      expect(nativeInvoke).not.toHaveBeenCalled();
      expect(leaf.store(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    } finally {
      windowScope.dispose();
    }
  });
});

describe("an unread result beside a finished build", () => {
  const RESULT_AT = "2026-12-26T10:00:00.000Z";
  const BEFORE = "2026-12-26T09:00:00.000Z";
  const AFTER = "2026-12-26T11:00:00.000Z";
  const nativeInvoke = invoke as unknown as ReturnType<typeof mock>;

  /** A build whose last stage ended at `completedAt`, as a snapshot without its envelope. */
  const snapshotOf = (completedAt: string, overrides: Partial<BuildPipeline> = {}) =>
    buildPipelineFixture({
      phase: "complete",
      backendRevision: 5,
      completionRevision: 5,
      currentSessionIndex: 0,
      sessions: [
        {
          phase: "verify",
          iteration: 0,
          sessionKey: "verify-1",
          sdkSessionId: "sdk-1",
          status: "idle",
          startedAt: "2026-12-26T08:00:00.000Z",
          completedAt,
          label: "Verify",
        },
      ],
      ...overrides,
    });

  /** The same build as the window holds it once its record was read. */
  const build = (
    completedAt: string,
    overrides: Partial<BuildPipeline> = {},
    finishedAt: string | null = completedAt,
  ) => withBuildPipelineFinishedAt(snapshotOf(completedAt, overrides), finishedAt);

  const notesTab = (pipelineId: string) => ({
    id: `notes-${pipelineId}`,
    type: "key-information",
    keyInformationTabData: {
      environmentId: "env-1",
      pipelineId,
      view: "notes",
      completionPublished: true,
      completionRevision: 5,
    },
  });

  function seed(
    scope: NodeScope,
    pipelines: BuildPipeline[],
    notes = ["pipeline-1"],
    activeTabId = "other",
  ) {
    scope.store(environmentStore).setState({
      environments: [
        clientEnvironmentFixture({
          id: "env-1",
          hasUnreadWork: true,
          unreadReason: "agent_finished",
          unreadSessionKeys: [createSessionKey("env-1", "pi")],
          unreadSessionEntries: [
            {
              sessionKey: createSessionKey("env-1", "pi"),
              reason: "agent_finished",
              activityAt: RESULT_AT,
            },
          ],
          // The finished build moved the environment's own activity on.
          lastActivityAt: AFTER,
        }),
      ],
    });
    scope.store(buildPipelineStore).setState({
      pipelines: new Map(pipelines.map((pipeline) => [pipeline.id, pipeline])),
    });
    scope.store(paneLayoutStore).setState({
      hydration: new Map([["env-1", "done"]]),
      environments: new Map([
        [
          "env-1",
          {
            root: {
              kind: "leaf",
              id: "pane",
              tabs: [
                { id: "other", type: "plain" },
                { id: "pi", type: "agent-native" },
                ...notes.map(notesTab),
              ],
              activeTabId,
            },
            activePaneId: "pane",
            containerId: null,
          },
        ],
      ]),
    } as never);
  }

  const setUnread = (
    scope: NodeScope,
    entry: { tabId: string; activityAt: string } | null,
    lastActivityAt = AFTER,
  ) =>
    scope
      .store(environmentStore)
      .getState()
      .updateEnvironment("env-1", {
        hasUnreadWork: entry !== null,
        unreadReason: entry ? "agent_finished" : undefined,
        unreadSessionKeys: entry ? [createSessionKey("env-1", entry.tabId)] : undefined,
        unreadSessionEntries: entry
          ? [
              {
                sessionKey: createSessionKey("env-1", entry.tabId),
                reason: "agent_finished",
                activityAt: entry.activityAt,
              },
            ]
          : undefined,
        lastActivityAt,
      });

  /** The payload of a backend that names unread sessions without their times. */
  const setKeysOnly = (scope: NodeScope, lastActivityAt: string) =>
    scope.store(environmentStore).getState().updateEnvironment("env-1", {
      unreadSessionEntries: undefined,
      lastActivityAt,
    });

  const choose = (scope: NodeScope, tabId: string) =>
    scope.store(paneLayoutStore).getState().setActiveTab("pane", tabId, "env-1");

  const shown = (scope: NodeScope) =>
    scope.store(paneLayoutStore).getState().findPaneWithTab("other", "env-1")?.activeTabId;

  function openRow(scope: NodeScope) {
    scope.store(uiStore).getState().selectProjectAndEnvironment("project-1", "env-1");
    openCoordinatorWorkTarget(
      { type: "unread-result", projectId: "project-1", environmentId: "env-1" },
      navigation(),
      scope,
    );
  }

  afterEach(() => {
    const scope = appCommandScope();
    scope.store(uiStore).getState().selectProject(null);
    scope.store(environmentStore).setState({ environments: [] });
    scope.store(buildPipelineStore).setState({ pipelines: new Map() });
    nativeInvoke.mockReset();
  });

  const kanban = { type: "kanban", taskId: "task-1" } as BuildPipeline["source"];
  const linear = { type: "linear", issueId: "issue-1" } as BuildPipeline["source"];
  const github = { type: "github", issueNumber: 1 } as BuildPipeline["source"];

  test.each<[string, BuildPipeline[], string[], string]>([
    ["the build finished later", [build(AFTER)], ["pipeline-1"], "notes-pipeline-1"],
    ["the result is newer", [build(BEFORE)], ["pipeline-1"], "pi"],
    ["there is no build", [], [], "pi"],
    ["the later build failed", [build(AFTER, { phase: "failed" })], ["pipeline-1"], "pi"],
    ["the later build's Notes are closed", [build(AFTER)], [], "pi"],
    [
      "the result came while the build waited for its pull request",
      [build(BEFORE, { source: github }, AFTER)],
      ["pipeline-1"],
      "notes-pipeline-1",
    ],
    [
      "the build's Kanban ticket was updated after the result",
      [build(BEFORE, { source: kanban, completionCommentPostedAt: AFTER })],
      ["pipeline-1"],
      "pi",
    ],
    [
      "an older version recorded no finish time and the last stage ended later",
      [build(AFTER, {}, null)],
      ["pipeline-1"],
      "notes-pipeline-1",
    ],
    [
      "only a queued Linear comment came later",
      [build(BEFORE, { source: linear, completionCommentPostedAt: AFTER })],
      ["pipeline-1"],
      "pi",
    ],
    [
      "two builds finished later",
      [build("2026-12-26T12:00:00.000Z"), build(AFTER, { id: "pipeline-2" })],
      ["pipeline-1", "pipeline-2"],
      "notes-pipeline-1",
    ],
    [
      "the last of two later builds has the last tab",
      [build("2026-12-26T12:00:00.000Z"), build(AFTER, { id: "pipeline-2" })],
      ["pipeline-2", "pipeline-1"],
      "notes-pipeline-1",
    ],
  ])("a row click when %s", (_name, pipelines, notes, expected) => {
    const scope = appCommandScope();
    seed(scope, pipelines, notes);
    openRow(scope);
    expect(shown(scope)).toBe(expected);
    expect(nativeInvoke).not.toHaveBeenCalled();
  });

  test("a connected machine's row uses that machine's builds", () => {
    const windowScope = new WindowScope();
    try {
      const leaf = windowScope.open({
        role: "leaf",
        client: new FakeNodeClient({ nodeId: "bk_leaf" as BackendId }),
      });
      // This machine's build of the same ID finished before the result.
      seed(appCommandScope(), [build(BEFORE)]);
      seed(leaf, [build(AFTER)]);
      openRow(leaf);
      expect(shown(leaf)).toBe("notes-pipeline-1");
      expect(shown(appCommandScope())).toBe("other");
    } finally {
      windowScope.dispose();
    }
  });

  test("a result without its own time gives way to a finished build", () => {
    const scope = appCommandScope();
    seed(scope, [build(BEFORE)]);
    // The build moved the environment's activity on just after it finished.
    setKeysOnly(scope, AFTER);
    openRow(scope);
    expect(shown(scope)).toBe("notes-pipeline-1");
    choose(scope, "other");
    openRow(scope);
    expect(shown(scope)).toBe("other");
    // Later activity may be a newer result, and these Notes were already shown.
    setKeysOnly(scope, "2026-12-26T12:00:00.000Z");
    openRow(scope);
    expect(shown(scope)).toBe("pi");
  });

  test("the Notes open once, and later clicks keep the tab the user chose", () => {
    const scope = appCommandScope();
    seed(scope, [build(AFTER)]);
    openRow(scope);
    expect(shown(scope)).toBe("notes-pipeline-1");
    choose(scope, "other");
    openRow(scope);
    expect(shown(scope)).toBe("other");

    // The build runs again and finishes: its Notes are new.
    scope
      .store(buildPipelineStore)
      .getState()
      .replacePipeline(
        build("2026-12-26T12:00:00.000Z", { backendRevision: 9, completionRevision: 9 }),
      );
    openRow(scope);
    expect(shown(scope)).toBe("notes-pipeline-1");
    choose(scope, "other");

    // A newer agent result opens its own tab.
    setUnread(scope, { tabId: "pi", activityAt: "2026-12-26T13:00:00.000Z" });
    openRow(scope);
    expect(shown(scope)).toBe("pi");
  });

  const settle = async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  };
  const answerWith = (read: () => Promise<unknown>) =>
    nativeInvoke.mockImplementation(async (command: string) =>
      command === "get_build_pipeline" ? read() : undefined,
    );
  const record = (snapshot: BuildPipeline, activityEndedAt?: string) => ({
    version: BUILD_PIPELINE_VERSION,
    id: snapshot.id,
    projectId: snapshot.projectId,
    environmentId: snapshot.environmentId,
    updatedAt: AFTER,
    activityEndedAt,
    revision: snapshot.backendRevision,
    snapshot,
  });

  test.each<[string, BuildPipeline[]]>([
    ["is not loaded yet", []],
    [
      "is held from before it finished",
      [
        snapshotOf(BEFORE, {
          phase: "verifying",
          backendRevision: 4,
          completionRevision: undefined,
        }),
      ],
    ],
    ["is held without its finish time", [snapshotOf(BEFORE)]],
  ])("a build that %s is read before a tab is chosen", async (_name, held) => {
    const scope = appCommandScope();
    const read = Promise.withResolvers<unknown>();
    seed(scope, held);
    answerWith(() => read.promise);
    openRow(scope);
    expect(shown(scope)).toBe("other");
    // The last stage ended before the result; only the record's finish time is later.
    read.resolve(record(snapshotOf(BEFORE), AFTER));
    await waitFor(() => expect(shown(scope)).toBe("notes-pipeline-1"));
    // `unchanged` would leave the finish time out.
    const reads = nativeInvoke.mock.calls.filter(([name]) => name === "get_build_pipeline");
    expect(reads).toHaveLength(1);
    if (held[0]?.phase === "complete") expect(reads[0]![1]).not.toHaveProperty("knownRevision");
  });

  test("a connected machine's unloaded build is read from that machine", async () => {
    const windowScope = new WindowScope();
    try {
      const client = new FakeNodeClient({ nodeId: "bk_leaf" as BackendId });
      client.respond("get_build_pipeline", () => record(snapshotOf(AFTER), AFTER));
      const leaf = windowScope.open({ role: "leaf", client });
      seed(leaf, []);
      openRow(leaf);
      await waitFor(() => expect(shown(leaf)).toBe("notes-pipeline-1"));
      expect(client.calls("get_build_pipeline")).toHaveLength(1);
      expect(nativeInvoke).not.toHaveBeenCalled();
      expect(appCommandScope().store(buildPipelineStore).getState().pipelines.size).toBe(0);
    } finally {
      windowScope.dispose();
    }
  });

  test.each<[string, string, string | undefined, string]>([
    ["opens a later build's Notes", "pi", AFTER, "notes-pipeline-1"],
    ["stays on screen when the build is older", "pi", BEFORE, "pi"],
    ["cleared while hidden opens nothing", "other", AFTER, "other"],
  ])("a result seen while the build is read: %s", async (_name, active, finishedAt, expected) => {
    const scope = appCommandScope();
    const read = Promise.withResolvers<unknown>();
    seed(scope, [], ["pipeline-1"], active);
    answerWith(() => read.promise);
    openRow(scope);
    // Its tab rendered (or another client showed it), which clears the entry.
    setUnread(scope, null);
    read.resolve(record(snapshotOf(BEFORE), finishedAt));
    await waitFor(() =>
      expect(scope.store(buildPipelineStore).getState().pipelines.has("pipeline-1")).toBe(true),
    );
    await waitFor(() => expect(shown(scope)).toBe(expected));
    await settle();
    expect(shown(scope)).toBe(expected);
  });

  test("a seen result does not give way to an older unread one", async () => {
    const scope = appCommandScope();
    const read = Promise.withResolvers<unknown>();
    seed(scope, [], ["pipeline-1"], "pi");
    answerWith(() => read.promise);
    openRow(scope);
    setUnread(scope, { tabId: "other", activityAt: "2026-12-26T07:00:00.000Z" });
    read.resolve(record(snapshotOf(BEFORE), BEFORE));
    await waitFor(() =>
      expect(scope.store(buildPipelineStore).getState().pipelines.has("pipeline-1")).toBe(true),
    );
    await settle();
    expect(shown(scope)).toBe("pi");
  });

  test("a build that cannot be read leaves the unread result to open", async () => {
    const scope = appCommandScope();
    seed(scope, []);
    answerWith(() => Promise.reject(new Error("offline")));
    openRow(scope);
    await waitFor(() => expect(shown(scope)).toBe("pi"));
  });

  test("a tab chosen while the build is read stays selected", async () => {
    const scope = appCommandScope();
    const read = Promise.withResolvers<unknown>();
    seed(scope, [build(BEFORE, { id: "pipeline-2" })], ["pipeline-1", "pipeline-2"]);
    answerWith(() => read.promise);
    openRow(scope);
    scope.store(paneLayoutStore).getState().setActiveTab("pane", "notes-pipeline-2", "env-1");
    read.resolve(record(snapshotOf(AFTER), AFTER));
    await waitFor(() =>
      expect(scope.store(buildPipelineStore).getState().pipelines.has("pipeline-1")).toBe(true),
    );
    expect(shown(scope)).toBe("notes-pipeline-2");
  });
});
