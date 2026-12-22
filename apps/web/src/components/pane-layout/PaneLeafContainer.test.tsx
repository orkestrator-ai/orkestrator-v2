import { beginTabLaunch, resetTabLaunches } from "@/lib/tab-launch";
import { tabLaunchStore } from "@/stores/tabLaunchStore";
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { useState } from "react";
import { expectDomAbsent } from "../../../../../tests/bounded-test-diagnostics";
import type {
  AgentMailMailboxSnapshot,
  AgentMailMessageSummary,
  AgentMailSummaryEntry,
} from "@orkestrator/protocol/agent-mail";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { agentMailStore } from "@/stores/agentMailStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import type { ChangeDiffTarget, PaneLeaf } from "@/types/paneLayout";
import { createPaneTabElementId } from "@/types/paneLayout";
import { environmentChangeResourceKey } from "@orkestrator/protocol/change-resources";
import * as realClaudeTmuxChatTab from "@/components/claude/ClaudeTmuxChatTab";
import * as realNativeAgent from "@/components/native-agent";
import * as realBrowserTab from "@/components/browser/BrowserTab";
import * as realMultiReviewTab from "@/components/review/MultiReviewTab";
import * as realFileViewerTab from "@/components/terminal/FileViewerTab";
import * as realBuildChatTab from "@/components/build-pipeline/BuildChatTab";
import * as realHooks from "@/hooks";
import { appCommandStore } from "@/test/app-command-store";

const realClaudeTmuxChatTabSnapshot = { ...realClaudeTmuxChatTab };
const realNativeAgentSnapshot = { ...realNativeAgent };
const realBrowserTabSnapshot = { ...realBrowserTab };
const realMultiReviewTabSnapshot = { ...realMultiReviewTab };
const realFileViewerTabSnapshot = { ...realFileViewerTab };
const realBuildChatTabSnapshot = { ...realBuildChatTab };
const realHooksSnapshot = { ...realHooks };
const clearPersistedVirtuosoState = mock((_persistKey: string) => undefined);

mock.module("@/hooks", () => ({
  ...realHooksSnapshot,
  clearPersistedVirtuosoState,
}));

mock.module("@dnd-kit/core", () => ({
  DndContext: ({ children }: { children: React.ReactNode }) => children,
  pointerWithin: () => [],
  rectIntersection: () => [],
  closestCenter: () => [],
  KeyboardSensor: function KeyboardSensor() {},
  PointerSensor: function PointerSensor() {},
  useSensor: () => ({}),
  useSensors: (...sensors: unknown[]) => sensors,
  KeyboardCode: {
    Down: "ArrowDown",
    Right: "ArrowRight",
    Up: "ArrowUp",
    Left: "ArrowLeft",
  },
  useDroppable: () => ({
    isOver: false,
    setNodeRef: () => {},
  }),
}));

mock.module("./DraggableTabBar", () => ({
  DraggableTabBar: ({
    onTabSelect,
    onTabRefresh,
  }: {
    onTabSelect: (tabId: string) => void;
    onTabRefresh?: (tabId: string) => void;
  }) => {
    // The tab bar renders exactly once per PaneLeafContainer render, so this
    // stands in for a render counter on the pane itself.
    paneRenderCount += 1;
    return (
      <>
        <button type="button" onClick={() => onTabSelect("tab-2")}>
          Select tab 2
        </button>
        <button type="button" onClick={() => onTabRefresh?.("tab-claude")}>
          Refresh Claude tab
        </button>
        <button type="button" onClick={() => onTabRefresh?.("tab-tmux")}>
          Refresh tmux tab
        </button>
        <button type="button" onClick={() => onTabRefresh?.("tab-codex")}>
          Refresh Codex tab
        </button>
        <button type="button" onClick={() => onTabRefresh?.("tab-opencode")}>
          Refresh OpenCode tab
        </button>
        <button type="button" onClick={() => onTabRefresh?.("tab-browser")}>
          Refresh Browser tab
        </button>
        <button type="button" onClick={() => onTabRefresh?.("tab-multi-review")}>
          Refresh Multi Review tab
        </button>
      </>
    );
  },
}));

mock.module("./DropZoneOverlay", () => ({
  DropZoneOverlay: () => null,
}));

mock.module("@/components/claude/ClaudeTmuxChatTab", () => ({
  ClaudeTmuxChatTab: ({
    tabId,
    isReviewTab,
    initialAgentModel,
    initialReasoningEffort,
    initialFastMode,
    refreshRequestId,
    ownsGlobalShortcuts,
  }: {
    tabId: string;
    isReviewTab?: boolean;
    initialAgentModel?: string;
    initialReasoningEffort?: string;
    initialFastMode?: boolean;
    refreshRequestId?: number;
    ownsGlobalShortcuts?: boolean;
  }) => (
    <div
      data-agent-model={initialAgentModel}
      data-reasoning-effort={initialReasoningEffort}
      data-fast-mode={String(initialFastMode)}
      data-refresh-request-id={refreshRequestId}
      data-review-tab={String(Boolean(isReviewTab))}
      data-owns-global-shortcuts={String(Boolean(ownsGlobalShortcuts))}
      data-testid="claude-tmux-tab"
    >
      tmux:{tabId}
    </div>
  ),
}));

/** Set to make the native-agent tab throw during render for one environment. */
let nativeAgentTabFailureEnvironment: string | null = null;
/** Bumped once per native-agent mount so remounts are observable. */
let nativeAgentMountCount = 0;

mock.module("@/components/native-agent", () => ({
  AgentNativeTab: ({
    tabId,
    data,
    isActive,
    initialPrompt,
    isReviewTab,
    reviewTestCoverage,
    initialAgentModel,
    initialReasoningEffort,
    agentHandoffId,
    consumedAgentHandoffId,
    refreshRequestId,
    ownsGlobalShortcuts,
    hiddenByLayout,
  }: {
    tabId: string;
    data: {
      platform: "claude" | "codex" | "opencode" | "cursor" | "grok";
      environmentId: string;
      sessionId?: string;
    };
    isActive: boolean;
    initialPrompt?: string;
    isReviewTab?: boolean;
    reviewTestCoverage?: string;
    initialAgentModel?: string;
    initialReasoningEffort?: string;
    agentHandoffId?: string;
    consumedAgentHandoffId?: string;
    refreshRequestId?: number;
    ownsGlobalShortcuts?: boolean;
    hiddenByLayout?: boolean;
  }) => {
    const [mountedForEnvironment] = useState(data.environmentId);
    const [mountIndex] = useState(() => ++nativeAgentMountCount);
    if (nativeAgentTabFailureEnvironment === data.environmentId) {
      throw new TypeError("transient native-agent render failure");
    }
    return (
      <div
        data-testid={`${data.platform}-tab`}
        data-tab-id={tabId}
        data-environment-id={data.environmentId}
        data-mounted-for-environment={mountedForEnvironment}
        data-mount-index={String(mountIndex)}
        data-session-id={data.sessionId}
        data-active={String(isActive)}
        data-initial-prompt={initialPrompt}
        data-agent-model={initialAgentModel}
        data-agent-handoff-id={agentHandoffId}
        data-consumed-agent-handoff-id={consumedAgentHandoffId}
        data-reasoning-effort={initialReasoningEffort}
        data-refresh-request-id={refreshRequestId}
        data-review-tab={String(Boolean(isReviewTab))}
        data-review-test-coverage={reviewTestCoverage}
        data-owns-global-shortcuts={String(Boolean(ownsGlobalShortcuts))}
        data-hidden-by-layout={String(Boolean(hiddenByLayout))}
      />
    );
  },
}));

mock.module("@/components/browser/BrowserTab", () => ({
  BrowserTab: ({
    tabId,
    environmentId,
    data,
    isActive,
    refreshRequestId,
  }: {
    tabId: string;
    environmentId: string;
    data: { url: string };
    isActive: boolean;
    refreshRequestId?: number;
  }) => (
    <div
      data-active={String(isActive)}
      data-environment-id={environmentId}
      data-refresh-request-id={refreshRequestId}
      data-url={data.url}
      data-testid="browser-tab"
    >
      browser:{tabId}
    </div>
  ),
}));

/** Set to make the Multi Review tab throw during render. */
let multiReviewTabFailure: Error | null = null;
/** Bumped once per mount so a forced remount is observable, unlike a re-render. */
let multiReviewMountCount = 0;
/** Counts renders of the whole pane so subscription breadth is observable. */
let paneRenderCount = 0;

mock.module("@/components/review/MultiReviewTab", () => ({
  MultiReviewTab: ({
    data,
    isActive,
  }: {
    data: { environmentId: string; workflowId: string };
    isActive: boolean;
  }) => {
    if (multiReviewTabFailure) throw multiReviewTabFailure;
    // A state initializer runs once per mount, so this survives re-renders and
    // only advances when the tab is genuinely torn down and recreated.
    const [mountIndex] = useState(() => ++multiReviewMountCount);
    return (
      <div
        data-testid="multi-review-tab"
        data-environment-id={data.environmentId}
        data-workflow-id={data.workflowId}
        data-mount-index={String(mountIndex)}
        data-active={String(isActive)}
      />
    );
  },
}));

mock.module("@/components/terminal/FileViewerTab", () => ({
  FileViewerTab: ({
    tabId,
    environmentId,
    filePath,
    changeDiff,
  }: {
    tabId: string;
    environmentId?: string;
    filePath: string;
    changeDiff?: ChangeDiffTarget;
  }) => (
    <div
      data-testid="file-viewer-tab"
      data-tab-id={tabId}
      data-environment-id={environmentId}
      data-file-path={filePath}
      data-change-diff={changeDiff ? JSON.stringify(changeDiff) : undefined}
    />
  ),
}));

/** Set to make the build tab throw during render, modelling a chunk failure. */
let buildChatTabFailure: Error | null = null;

mock.module("@/components/build-pipeline/BuildChatTab", () => ({
  BuildChatTab: ({
    data,
    isActive,
    ownsGlobalShortcuts,
  }: {
    data: { pipelineId: string; environmentId: string };
    isActive: boolean;
    ownsGlobalShortcuts?: boolean;
  }) =>
    buildChatTabFailure ? (
      (() => {
        throw buildChatTabFailure;
      })()
    ) : (
      <div
        data-testid="build-chat-tab"
        data-pipeline-id={data.pipelineId}
        data-environment-id={data.environmentId}
        data-active={String(isActive)}
        data-owns-global-shortcuts={String(Boolean(ownsGlobalShortcuts))}
      />
    ),
}));

mock.module("@/stores/terminalPortalStore", () => ({
  createTerminalKey: (nodeId: string, environmentId: string, tabId: string) =>
    `${nodeId}\u0000${environmentId}::${tabId}`,
  useTerminalPortalNodeId: () => "bk_pane-leaf-node",
  useTerminalPortalStore: <T,>(
    selector: (state: {
      registerPaneHost: (
        nodeId: string,
        environmentId: string,
        paneId: string,
        host: HTMLDivElement,
      ) => void;
      unregisterPaneHost: (nodeId: string, environmentId: string, paneId: string) => void;
      terminals: Map<string, unknown>;
    }) => T,
  ) =>
    selector({
      registerPaneHost: () => {},
      unregisterPaneHost: () => {},
      terminals: new Map(),
    }),
}));

const { PaneLeafContainer } = await import("./PaneLeafContainer");

function installPendingMail(environmentIds: string[], tabId: string): void {
  const summaries = new Map<string, AgentMailSummaryEntry>();
  const mailboxes = new Map<string, AgentMailMailboxSnapshot>();
  for (const environmentId of environmentIds) {
    const mailboxId = `${environmentId}\0${tabId}`;
    const message: AgentMailMessageSummary = {
      version: 1,
      id: `message-${environmentId}`,
      threadId: `thread-${environmentId}`,
      requestId: `request-${environmentId}`,
      createdAt: new Date(0).toISOString(),
      from: { kind: "user" },
      toEnvironmentId: environmentId,
      toTabId: tabId,
      toIncarnationId: `incarnation-${environmentId}`,
      bodyBytes: 5,
      trust: "user",
      injectDepth: 0,
      threadDepth: 0,
      placement: "pending-inject",
      revision: 1,
    };
    summaries.set(mailboxId, {
      mailboxId,
      projectId: "project-1",
      environmentId,
      tabId,
      unreadCount: 1,
      userUnseenCount: 1,
      agentUnackedCount: 1,
      pendingInjectCount: 1,
      failedInjectCount: 0,
      revision: 1,
    });
    mailboxes.set(mailboxId, {
      descriptor: {
        mailboxId,
        incarnationId: `incarnation-${environmentId}`,
        projectId: "project-1",
        projectName: "Project",
        environmentId,
        environmentName: environmentId,
        environmentStatus: "running",
        tabId,
        tabType: "agent-native",
        title: "Codex",
        displayName: "Codex",
        tabOrdinal: 1,
        agent: "codex",
        kind: "native",
        presence: "idle",
        injectPolicy: "idle",
        injectOverride: "idle",
        mutedInbound: false,
        mutedOutbound: false,
        unreadCount: 1,
        userUnseenCount: 1,
        agentUnackedCount: 1,
        pendingInjectCount: 1,
        failedInjectCount: 0,
        capabilities: { canPull: true, canSend: true, canInject: true },
      },
      messages: [message],
      total: 1,
      offset: 0,
      limit: 100,
      revision: 1,
    });
  }
  appCommandStore(agentMailStore).setState({
    revision: 1,
    summary: summaries,
    mailboxes,
    refreshSummary: mock(async () => undefined),
    refreshMailbox: mock(async () => undefined),
  });
}

describe("PaneLeafContainer", () => {
  afterAll(() => {
    mock.module("@/components/claude/ClaudeTmuxChatTab", () => realClaudeTmuxChatTabSnapshot);
    mock.module("@/components/native-agent", () => realNativeAgentSnapshot);
    mock.module("@/components/browser/BrowserTab", () => realBrowserTabSnapshot);
    mock.module("@/components/review/MultiReviewTab", () => realMultiReviewTabSnapshot);
    mock.module("@/components/terminal/FileViewerTab", () => realFileViewerTabSnapshot);
    mock.module("@/components/build-pipeline/BuildChatTab", () => realBuildChatTabSnapshot);
    mock.module("@/hooks", () => realHooksSnapshot);
  });

  const hiddenPane = {
    kind: "leaf" as const,
    id: "pane-hidden",
    tabs: [
      { id: "tab-1", type: "plain" as const },
      { id: "tab-2", type: "plain" as const },
    ],
    activeTabId: "tab-1",
  };

  const nativePaneForEnvironment = (environmentId: string): PaneLeaf => ({
    kind: "leaf",
    id: "shared-pane-id",
    tabs: [
      {
        id: "shared-tab-id",
        type: "agent-native",
        nativeAgentData: { platform: "codex", environmentId },
      },
    ],
    activeTabId: "shared-tab-id",
  });

  beforeEach(() => {
    cleanup();
    resetTabLaunches();

    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-visible",
          {
            root: {
              kind: "leaf",
              id: "pane-visible",
              tabs: [{ id: "visible-tab", type: "plain" }],
              activeTabId: "visible-tab",
            },
            activePaneId: "pane-visible",
            containerId: "container-visible",
          },
        ],
        [
          "env-hidden",
          {
            root: hiddenPane,
            activePaneId: "stale-pane",
            containerId: "container-hidden",
          },
        ],
      ]),
      activeEnvironmentId: "env-visible",
    });

    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-hidden",
          projectId: "project-1",
          name: "hidden",
          branch: "main",
          containerId: "container-hidden",
          status: "running",
          prUrl: null,
          prState: null,
          hasMergeConflicts: null,
          createdAt: "2024-01-01T00:00:00.000Z",
          networkAccessMode: "restricted",
          order: 0,
          environmentType: "containerized",
        },
      ],
      isLoading: false,
      error: null,
      deletingEnvironments: new Set(),
    });

    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        repositories: {},
      },
    }));
    appCommandStore(multiReviewStore).setState({ workflows: new Map() });
    appCommandStore(agentMailStore).setState(appCommandStore(agentMailStore).getInitialState());
    clearPersistedVirtuosoState.mockClear();
    nativeAgentTabFailureEnvironment = null;
    nativeAgentMountCount = 0;
    multiReviewTabFailure = null;
    multiReviewMountCount = 0;
    paneRenderCount = 0;
  });

  test("renders an embedded agent once inside its design panel with active and focus ownership", async () => {
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "embedded-pane",
      activeTabId: "design",
      tabs: [
        { id: "design", type: "design-canvas", designCanvasData: { canvasId: "canvas" } },
        {
          id: "embedded",
          type: "agent-native",
          embeddedIn: "design",
          nativeAgentData: { platform: "codex", environmentId: "env-hidden" },
        },
      ],
    };
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        ["env-hidden", { root: pane, activePaneId: pane.id, containerId: "container-hidden" }],
      ]),
    });
    renderInAppCommandScope(
      <PaneLeafContainer
        pane={pane}
        containerId="container-hidden"
        environmentId="env-hidden"
        isActive
      />,
    );
    await waitFor(() => expect(screen.getAllByTestId("codex-tab")).toHaveLength(1));
    const agent = screen.getByTestId("codex-tab");
    expect(agent.closest('[aria-label="Agent panel"]')).toBeTruthy();
    expect(agent.dataset.active).toBe("true");
    expect(agent.dataset.ownsGlobalShortcuts).toBe("false");
    fireEvent.pointerDown(agent);
    expect(agent.dataset.ownsGlobalShortcuts).toBe("true");
    fireEvent.click(screen.getAllByRole("button", { name: "Hide agent panel" })[0]!);
  });

  // Plan item 1001 (LZ-5). The first file and browser tabs this file renders:
  // later tests find their chunks loaded and never see a fallback.
  test("a loading file or browser tab shows its own placeholder, not the agent composer", async () => {
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "shaped-pane",
      activeTabId: "file-tab",
      tabs: [
        { id: "file-tab", type: "file", fileData: { filePath: "shaped.txt" } },
        {
          id: "browser-tab",
          type: "browser",
          browserData: { url: "http://localhost:3000" } as never,
        },
      ],
    };
    renderInAppCommandScope(
      <PaneLeafContainer
        pane={pane}
        containerId="container-hidden"
        environmentId="env-hidden"
        isActive
      />,
    );
    const surfaces = screen
      .getAllByTestId("tab-launch-shimmer")
      .map((shimmer) => shimmer.dataset.surface);
    expect(surfaces.toSorted()).toEqual(["browser", "file"]);
    await waitFor(() => expect(screen.getByTestId("file-viewer-tab")).toBeTruthy());
  });

  test.each([
    { id: "designer", type: "graph-designer" },
    { id: "run", type: "graph-run", graphRunData: { runId: "run-1" } },
  ] satisfies PaneLeaf["tabs"])("shows a graph outline while $type loads", (tab) => {
    renderInAppCommandScope(
      <PaneLeafContainer
        pane={{ kind: "leaf", id: "graph-pane", activeTabId: tab.id, tabs: [tab] }}
        containerId="container-hidden"
        environmentId="env-hidden"
        isActive
      />,
    );
    expect(screen.getByTestId("tab-launch-shimmer").dataset.surface).toBe("graph");
  });

  test("routes diff tabs by their change target; legacy diff tabs show the environment's current file", async () => {
    const historical: ChangeDiffTarget = {
      kind: "historical",
      diffIdentityId: "diff-1",
      title: "own.txt",
    };
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "diff-pane",
      activeTabId: "legacy-diff",
      tabs: [
        {
          id: "legacy-diff",
          type: "file",
          fileData: { filePath: "own.txt", isDiff: true, gitStatus: "M", baseBranch: "old-branch" },
        },
        {
          id: "historical-diff",
          type: "file",
          fileData: { filePath: "own.txt", isDiff: true, changeDiff: historical },
        },
        { id: "plain-file", type: "file", fileData: { filePath: "own.txt" } },
      ],
    };
    renderInAppCommandScope(
      <PaneLeafContainer
        pane={pane}
        containerId="container-hidden"
        environmentId="env-hidden"
        isActive
      />,
    );

    await waitFor(() => expect(screen.getAllByTestId("file-viewer-tab")).toHaveLength(3));
    const targets = Object.fromEntries(
      screen
        .getAllByTestId("file-viewer-tab")
        .map((tab) => [tab.getAttribute("data-tab-id"), tab.getAttribute("data-change-diff")]),
    );
    expect(JSON.parse(targets["legacy-diff"] ?? "null")).toEqual({
      kind: "live",
      resourceKey: environmentChangeResourceKey("env-hidden"),
      path: "own.txt",
      title: "own.txt",
    });
    expect(JSON.parse(targets["historical-diff"] ?? "null")).toEqual(historical);
    expect(targets["plain-file"]).toBeNull();
  });

  test("a focused launch shows shimmer until user tab selection", () => {
    beginTabLaunch("env-hidden", { tabId: "launch", title: "Run", surface: "agent" });
    const state = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")!;
    appCommandStore(paneLayoutStore).setState({
      environments: new Map(appCommandStore(paneLayoutStore).getState().environments).set(
        "env-hidden",
        {
          ...state,
          activePaneId: hiddenPane.id,
        },
      ),
    });
    renderInAppCommandScope(
      <PaneLeafContainer
        pane={hiddenPane}
        containerId="container-hidden"
        environmentId="env-hidden"
        isActive
      />,
    );
    expect(screen.getByTestId("tab-launch-shimmer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Select tab 2" }));
    expect(screen.queryByTestId("tab-launch-shimmer") === null).toBe(true);
    expect(
      appCommandStore(tabLaunchStore).getState().launches.get("env-hidden")?.[0]?.focused,
    ).toBe(false);
  });

  test("the content is the tabpanel its selected tab labels, launching or not", () => {
    renderInAppCommandScope(
      <PaneLeafContainer
        pane={hiddenPane}
        containerId="container-hidden"
        environmentId="env-hidden"
        isActive
      />,
    );
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
      createPaneTabElementId("env-hidden", hiddenPane.id, hiddenPane.activeTabId),
    );

    const state = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")!;
    act(() => {
      appCommandStore(paneLayoutStore).setState({
        environments: new Map(appCommandStore(paneLayoutStore).getState().environments).set(
          "env-hidden",
          {
            ...state,
            activePaneId: hiddenPane.id,
          },
        ),
      });
      beginTabLaunch("env-hidden", { tabId: "launch", title: "Run", surface: "agent" });
    });
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
      createPaneTabElementId("env-hidden", hiddenPane.id, "launch"),
    );
  });

  test("an empty pane has no tabpanel", () => {
    renderInAppCommandScope(
      <PaneLeafContainer
        pane={{ ...hiddenPane, tabs: [], activeTabId: null }}
        containerId="container-hidden"
        environmentId="env-hidden"
        isActive
      />,
    );
    expectDomAbsent(screen.queryByRole("tabpanel"), "empty pane panel");
  });

  test("clicking another pane relinquishes the launch focus and scopes the update", () => {
    beginTabLaunch("env-hidden", { tabId: "launch", title: "Run", surface: "agent" });
    const { container } = renderInAppCommandScope(
      <PaneLeafContainer
        pane={hiddenPane}
        containerId="container-hidden"
        environmentId="env-hidden"
        isActive
      />,
    );

    expect(container.firstElementChild?.hasAttribute("data-pane-leaf")).toBe(true);
    fireEvent.click(container.firstElementChild as HTMLElement);
    expect(
      appCommandStore(tabLaunchStore).getState().launches.get("env-hidden")?.[0]?.focused,
    ).toBe(false);
    expect(screen.queryByTestId("tab-launch-shimmer") === null).toBe(true);

    expect(
      appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")?.activePaneId,
    ).toBe("pane-hidden");
    expect(appCommandStore(paneLayoutStore).getState().activeEnvironmentId).toBe("env-visible");
  });

  test("tab selection updates the target environment without touching the active environment", () => {
    renderInAppCommandScope(
      <PaneLeafContainer
        pane={hiddenPane}
        containerId="container-hidden"
        environmentId="env-hidden"
        isActive
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Select tab 2" }));

    const envHidden = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
    expect(envHidden?.root.kind).toBe("leaf");
    if (!envHidden || envHidden.root.kind !== "leaf") {
      throw new Error("env-hidden root should be a leaf");
    }

    expect(envHidden.root.activeTabId).toBe("tab-2");
    expect(appCommandStore(paneLayoutStore).getState().activeEnvironmentId).toBe("env-visible");
  });

  test("renders ClaudeTmuxChatTab for claude-tmux tabs", async () => {
    const tmuxPane = {
      kind: "leaf" as const,
      id: "pane-tmux",
      tabs: [
        {
          id: "tab-tmux",
          type: "claude-tmux" as const,
          claudeTmuxData: { environmentId: "env-visible" },
        },
      ],
      activeTabId: "tab-tmux",
    };

    appCommandStore(paneLayoutStore).setState((s) => {
      const envs = new Map(s.environments);
      envs.set("env-visible", {
        root: tmuxPane,
        activePaneId: "pane-tmux",
        containerId: "container-visible",
      });
      return { environments: envs };
    });

    renderInAppCommandScope(
      <PaneLeafContainer
        pane={tmuxPane}
        containerId="container-visible"
        environmentId="env-visible"
        isActive
      />,
    );

    expect(await screen.findByTestId("claude-tmux-tab")).toBeDefined();
    expect(screen.getByText("tmux:tab-tmux")).toBeDefined();
  });

  test("renders authoritative mail banners above native and tmux chat tabs", async () => {
    const chatPane: PaneLeaf = {
      kind: "leaf",
      id: "pane-mail",
      tabs: [
        {
          id: "tab-native",
          type: "agent-native",
          nativeAgentData: { environmentId: "env-visible", platform: "claude" },
        },
        {
          id: "tab-tmux",
          type: "claude-tmux",
          claudeTmuxData: { environmentId: "env-visible" },
        },
      ],
      activeTabId: "tab-native",
    };
    const summaries = new Map();
    const mailboxes = new Map();
    for (const [tabId, kind, tabType] of [
      ["tab-native", "native", "agent-native"],
      ["tab-tmux", "tmux", "claude-tmux"],
    ] as const) {
      const mailboxId = `env-visible\0${tabId}`;
      const message = {
        version: 1 as const,
        id: `message-${tabId}`,
        threadId: `message-${tabId}`,
        requestId: `request-${tabId}`,
        createdAt: new Date(0).toISOString(),
        from: { kind: "user" as const },
        toEnvironmentId: "env-visible",
        toTabId: tabId,
        toIncarnationId: `incarnation-${tabId}`,
        bodyBytes: 5,
        trust: "user" as const,
        injectDepth: 0,
        threadDepth: 0,
        placement: "stored" as const,
        revision: 1,
      };
      const descriptor = {
        mailboxId,
        incarnationId: `incarnation-${tabId}`,
        projectId: "project-1",
        projectName: "Project",
        environmentId: "env-visible",
        environmentName: "Visible",
        environmentStatus: "running" as const,
        tabId,
        tabType,
        title: "Claude",
        displayName: "Claude",
        tabOrdinal: 1,
        agent: "claude" as const,
        kind,
        presence: "idle" as const,
        injectPolicy: "off" as const,
        injectOverride: "off" as const,
        mutedInbound: false,
        mutedOutbound: false,
        unreadCount: 1,
        userUnseenCount: 1,
        agentUnackedCount: 1,
        pendingInjectCount: 0,
        failedInjectCount: 0,
        capabilities: { canPull: true, canSend: true, canInject: true },
      };
      summaries.set(mailboxId, {
        mailboxId,
        projectId: "project-1",
        environmentId: "env-visible",
        tabId,
        unreadCount: 1,
        userUnseenCount: 1,
        agentUnackedCount: 1,
        pendingInjectCount: 0,
        failedInjectCount: 0,
        revision: 1,
      });
      mailboxes.set(mailboxId, {
        descriptor,
        messages: [message],
        total: 1,
        offset: 0,
        limit: 100,
        revision: 1,
      });
    }
    appCommandStore(agentMailStore).setState({
      revision: 1,
      summary: summaries,
      mailboxes,
      refreshSummary: mock(async () => undefined),
      refreshMailbox: mock(async () => undefined),
    });

    renderInAppCommandScope(
      <PaneLeafContainer
        pane={chatPane}
        containerId="container-visible"
        environmentId="env-visible"
        isActive
      />,
    );

    expect(await screen.findAllByText("1 message in inbox · pull only")).toHaveLength(2);
  });

  test("forwards the owning environment to file draft recovery", async () => {
    const filePane = {
      kind: "leaf" as const,
      id: "pane-file",
      tabs: [
        {
          id: "tab-file",
          type: "file" as const,
          fileData: {
            filePath: "src/index.ts",
            isLocalEnvironment: true,
            worktreePath: "/workspace",
          },
        },
      ],
      activeTabId: "tab-file",
    };

    renderInAppCommandScope(
      <PaneLeafContainer pane={filePane} containerId={null} environmentId="env-hidden" isActive />,
    );

    expect(await screen.findByTestId("file-viewer-tab")).toMatchObject({
      dataset: {
        tabId: "tab-file",
        environmentId: "env-hidden",
        filePath: "src/index.ts",
      },
    });
  });

  test("remounts a native agent tab when its owning environment changes", async () => {
    const view = renderInAppCommandScope(
      <PaneLeafContainer
        pane={nativePaneForEnvironment("env-first")}
        containerId="container-first"
        environmentId="env-first"
        isActive
      />,
    );

    expect((await screen.findByTestId("codex-tab")).dataset.mountedForEnvironment).toBe(
      "env-first",
    );

    view.rerender(
      <PaneLeafContainer
        pane={nativePaneForEnvironment("env-second")}
        containerId="container-second"
        environmentId="env-second"
        isActive
      />,
    );

    expect((await screen.findByTestId("codex-tab")).dataset.mountedForEnvironment).toBe(
      "env-second",
    );
  });

  test("keeps the active tab of a pane the mobile switcher hides laid out but inactive", async () => {
    const view = renderInAppCommandScope(
      <PaneLeafContainer
        pane={nativePaneForEnvironment("env-first")}
        containerId="container-first"
        environmentId="env-first"
        isActive={false}
        hiddenByLayout
      />,
    );
    const tab = await screen.findByTestId("codex-tab");
    // Laid out (no `display: none` class) so its transcript keeps its scroll
    // offset, yet not active and not taking shortcuts.
    expect(tab.closest(".absolute.inset-0")?.classList.contains("hidden")).toBe(false);
    expect(tab.dataset.active).toBe("false");
    expect(tab.dataset.ownsGlobalShortcuts).toBe("false");
    expect(tab.dataset.hiddenByLayout).toBe("true");

    // An inactive pane that the switcher does not hide still hides its tabs.
    view.rerender(
      <PaneLeafContainer
        pane={nativePaneForEnvironment("env-first")}
        containerId="container-first"
        environmentId="env-first"
        isActive={false}
      />,
    );
    const hiddenTab = await screen.findByTestId("codex-tab");
    expect(hiddenTab.closest(".absolute.inset-0")?.classList.contains("hidden")).toBe(true);
    expect(hiddenTab.dataset.hiddenByLayout).toBe("false");
  });

  test("keeps a native agent tab mounted across same-environment rerenders", async () => {
    const view = renderInAppCommandScope(
      <PaneLeafContainer
        pane={nativePaneForEnvironment("env-first")}
        containerId="container-first"
        environmentId="env-first"
        isActive
      />,
    );
    const initialMount = (await screen.findByTestId("codex-tab")).dataset.mountIndex;

    view.rerender(
      <PaneLeafContainer
        pane={nativePaneForEnvironment("env-first")}
        containerId="container-updated"
        environmentId="env-first"
        isActive
      />,
    );

    expect((await screen.findByTestId("codex-tab")).dataset.mountIndex).toBe(initialMount);
  });

  test("does not carry a dismissed mail banner into another environment", async () => {
    installPendingMail(["env-first", "env-second"], "shared-tab-id");
    const view = renderInAppCommandScope(
      <PaneLeafContainer
        pane={nativePaneForEnvironment("env-first")}
        containerId="container-first"
        environmentId="env-first"
        isActive
      />,
    );

    expect(
      await screen.findByText("1 message waiting · delivers when this agent is idle"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss agent mail notice" }));
    expectDomAbsent(
      screen.queryByText("1 message waiting · delivers when this agent is idle"),
      "dismissed agent mail notice",
    );

    view.rerender(
      <PaneLeafContainer
        pane={nativePaneForEnvironment("env-second")}
        containerId="container-second"
        environmentId="env-second"
        isActive
      />,
    );

    expect(
      await screen.findByText("1 message waiting · delivers when this agent is idle"),
    ).toBeTruthy();
  });

  test("recovers a failed native agent boundary when the environment changes", async () => {
    nativeAgentTabFailureEnvironment = "env-first";
    const originalError = console.error;
    console.error = mock(() => undefined) as typeof console.error;

    try {
      const view = renderInAppCommandScope(
        <PaneLeafContainer
          pane={nativePaneForEnvironment("env-first")}
          containerId="container-first"
          environmentId="env-first"
          isActive
        />,
      );

      expect(await screen.findByRole("alert")).toBeTruthy();
      nativeAgentTabFailureEnvironment = null;
      view.rerender(
        <PaneLeafContainer
          pane={nativePaneForEnvironment("env-second")}
          containerId="container-second"
          environmentId="env-second"
          isActive
        />,
      );

      expect(await screen.findByTestId("codex-tab")).toBeTruthy();
      expectDomAbsent(screen.queryByRole("alert"), "recovered native agent error");
    } finally {
      console.error = originalError;
      nativeAgentTabFailureEnvironment = null;
    }
  });

  test("grants global shortcut ownership only to the focused pane", async () => {
    const chatPane: PaneLeaf = {
      kind: "leaf" as const,
      id: "pane-chat",
      tabs: [
        {
          id: "tab-codex",
          type: "agent-native" as const,
          nativeAgentData: { platform: "codex", environmentId: "env-visible" },
        },
      ],
      activeTabId: "tab-codex",
    };
    appCommandStore(paneLayoutStore).setState((state) => {
      const environments = new Map(state.environments);
      environments.set("env-visible", {
        root: chatPane,
        activePaneId: "another-pane",
        containerId: "container-visible",
      });
      return { environments };
    });

    const view = renderInAppCommandScope(
      <PaneLeafContainer
        pane={chatPane}
        containerId="container-visible"
        environmentId="env-visible"
        isActive
      />,
    );

    const codexTab = await screen.findByTestId("codex-tab");

    expect(codexTab.getAttribute("data-owns-global-shortcuts")).toBe("false");

    fireEvent.click(view.container.firstElementChild as HTMLElement);
    await waitFor(() => {
      expect(codexTab.getAttribute("data-owns-global-shortcuts")).toBe("true");
    });
  });

  test("inactive panes retain their agent but release global shortcuts", async () => {
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "pane-hidden",
      activeTabId: "hidden-agent",
      tabs: [
        {
          id: "hidden-agent",
          type: "agent-native",
          nativeAgentData: { platform: "codex", environmentId: "env-visible" },
        },
      ],
    };
    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-visible", {
        root: pane,
        activePaneId: pane.id,
        containerId: "container-visible",
      }),
    }));
    const view = renderInAppCommandScope(
      <PaneLeafContainer
        pane={pane}
        containerId="container-visible"
        environmentId="env-visible"
        isActive
      />,
    );
    const agent = await screen.findByTestId("codex-tab");
    expect(agent.getAttribute("data-owns-global-shortcuts")).toBe("true");
    const mounts = nativeAgentMountCount;
    view.rerender(
      <PaneLeafContainer
        pane={pane}
        containerId="container-visible"
        environmentId="env-visible"
        isActive={false}
      />,
    );
    expect(agent.getAttribute("data-owns-global-shortcuts")).toBe("false");
    expect(nativeAgentMountCount).toBe(mounts);
    view.rerender(
      <PaneLeafContainer
        pane={pane}
        containerId="container-visible"
        environmentId="env-visible"
        isActive
      />,
    );
    expect(agent.getAttribute("data-owns-global-shortcuts")).toBe("true");
    expect(nativeAgentMountCount).toBe(mounts);
  });

  test("forwards review-tab state to native chat tabs", async () => {
    const reviewPane: PaneLeaf = {
      kind: "leaf" as const,
      id: "pane-review",
      tabs: [
        {
          id: "tab-claude",
          type: "agent-native" as const,
          isReviewTab: true,
          reviewTestCoverage: "strict",
          agentHandoffId: "handoff-claude",
          consumedAgentHandoffId: "consumed-claude",
          initialAgentModel: "claude-review",
          initialReasoningEffort: "high",
          nativeAgentData: { platform: "claude", environmentId: "env-visible" },
        },
        {
          id: "tab-tmux",
          type: "claude-tmux" as const,
          isReviewTab: true,
          initialAgentModel: "claude-tmux-review",
          initialReasoningEffort: "xhigh",
          initialFastMode: true,
          claudeTmuxData: { environmentId: "env-visible" },
        },
        {
          id: "tab-codex",
          type: "agent-native" as const,
          isReviewTab: true,
          agentHandoffId: "handoff-codex",
          consumedAgentHandoffId: "consumed-codex",
          initialAgentModel: "codex-review",
          initialReasoningEffort: "medium",
          nativeAgentData: { platform: "codex", environmentId: "env-visible" },
        },
        {
          id: "tab-opencode",
          type: "agent-native" as const,
          isReviewTab: true,
          agentHandoffId: "handoff-opencode",
          consumedAgentHandoffId: "consumed-opencode",
          initialAgentModel: "provider/opencode-review",
          initialReasoningEffort: "deep",
          nativeAgentData: { platform: "opencode", environmentId: "env-visible" },
        },
      ],
      activeTabId: "tab-claude",
    };

    renderInAppCommandScope(
      <PaneLeafContainer
        pane={reviewPane}
        containerId="container-visible"
        environmentId="env-visible"
        isActive
      />,
    );

    expect((await screen.findByTestId("claude-tab")).dataset.reviewTab).toBe("true");
    expect(screen.getByTestId("claude-tab").dataset.reviewTestCoverage).toBe("strict");
    expect((await screen.findByTestId("claude-tmux-tab")).dataset.reviewTab).toBe("true");
    expect((await screen.findByTestId("codex-tab")).dataset.reviewTab).toBe("true");
    expect((await screen.findByTestId("opencode-tab")).dataset.reviewTab).toBe("true");
    for (const provider of ["claude", "codex", "opencode"] as const) {
      const tab = await screen.findByTestId(`${provider}-tab`);
      expect(tab.dataset.agentHandoffId).toBe(`handoff-${provider}`);
      // The consumed id is what keeps a resumed tab's bootstrap prompt hidden,
      // so it has to reach the chat tab alongside the live reference.
      expect(tab.dataset.consumedAgentHandoffId).toBe(`consumed-${provider}`);
    }
    expect((await screen.findByTestId("claude-tab")).dataset).toMatchObject({
      agentModel: "claude-review",
      reasoningEffort: "high",
    });
    expect((await screen.findByTestId("claude-tmux-tab")).dataset).toMatchObject({
      agentModel: "claude-tmux-review",
      reasoningEffort: "xhigh",
      fastMode: "true",
    });
    expect((await screen.findByTestId("codex-tab")).dataset).toMatchObject({
      agentModel: "codex-review",
      reasoningEffort: "medium",
    });
    expect((await screen.findByTestId("opencode-tab")).dataset).toMatchObject({
      agentModel: "provider/opencode-review",
      reasoningEffort: "deep",
    });
  });

  test("routes Cursor and Grok through the shared native-agent boundary", async () => {
    const pane = {
      kind: "leaf" as const,
      id: "pane-acp",
      tabs: [
        {
          id: "tab-cursor",
          type: "agent-native" as const,
          initialPrompt: "Inspect this",
          nativeAgentData: {
            platform: "cursor" as const,
            environmentId: "env-visible",
            sessionId: "cursor-session",
          },
        },
        {
          id: "tab-grok",
          type: "agent-native" as const,
          nativeAgentData: {
            platform: "grok" as const,
            environmentId: "env-visible",
            sessionId: "grok-session",
          },
        },
      ],
      activeTabId: "tab-cursor",
    };

    renderInAppCommandScope(
      <PaneLeafContainer
        pane={pane}
        containerId="container-visible"
        environmentId="env-visible"
        isActive
      />,
    );

    expect((await screen.findByTestId("cursor-tab")).dataset).toMatchObject({
      tabId: "tab-cursor",
      environmentId: "env-visible",
      sessionId: "cursor-session",
      initialPrompt: "Inspect this",
      active: "true",
    });
    expect((await screen.findByTestId("grok-tab")).dataset).toMatchObject({
      tabId: "tab-grok",
      environmentId: "env-visible",
      sessionId: "grok-session",
      active: "false",
    });
  });

  test("shows a visible fallback while loading and renders a build tab", async () => {
    const pane = {
      kind: "leaf" as const,
      id: "pane-build",
      tabs: [
        {
          id: "tab-build",
          type: "claude-build" as const,
          buildTabData: {
            pipelineId: "pipeline-1",
            environmentId: "env-hidden",
            taskId: "task-1",
          },
        },
      ],
      activeTabId: "tab-build",
    };

    renderInAppCommandScope(
      <PaneLeafContainer
        pane={pane}
        environmentId="env-hidden"
        containerId="container-hidden"
        isActive
      />,
    );

    expect(screen.getByTestId("tab-launch-shimmer")).toBeTruthy();
    expect(await screen.findByTestId("build-chat-tab")).toMatchObject({
      dataset: {
        pipelineId: "pipeline-1",
        environmentId: "env-hidden",
        active: "true",
      },
    });
  });

  test("gives the build tab the keyboard only while its pane holds focus", async () => {
    const pane = {
      kind: "leaf" as const,
      id: "pane-build",
      tabs: [
        {
          id: "tab-build",
          type: "claude-build" as const,
          buildTabData: {
            pipelineId: "pipeline-1",
            environmentId: "env-visible",
            taskId: "task-1",
          },
        },
      ],
      activeTabId: "tab-build",
    };
    appCommandStore(paneLayoutStore).setState((state) => {
      const environments = new Map(state.environments);
      environments.set("env-visible", {
        root: pane,
        activePaneId: "another-pane",
        containerId: "container-visible",
      });
      return { environments };
    });

    const view = renderInAppCommandScope(
      <PaneLeafContainer
        pane={pane}
        environmentId="env-visible"
        containerId="container-visible"
        isActive
      />,
    );

    // The build transcript's find bar listens on the document, so a pane that
    // is merely visible must not claim Cmd+F from the focused one.
    const buildTab = await screen.findByTestId("build-chat-tab");
    expect(buildTab.getAttribute("data-active")).toBe("true");
    expect(buildTab.getAttribute("data-owns-global-shortcuts")).toBe("false");

    fireEvent.click(view.container.firstElementChild as HTMLElement);
    await waitFor(() => {
      expect(buildTab.getAttribute("data-owns-global-shortcuts")).toBe("true");
    });
  });

  test("scopes a tab load failure to its own pane instead of covering the app", async () => {
    buildChatTabFailure = new Error(
      "Failed to fetch dynamically imported module: /assets/build-1234.js",
    );
    const originalError = console.error;
    console.error = mock(() => undefined) as typeof console.error;
    const pane = {
      kind: "leaf" as const,
      id: "pane-build",
      tabs: [
        {
          id: "tab-build",
          type: "claude-build" as const,
          buildTabData: {
            pipelineId: "pipeline-1",
            environmentId: "env-hidden",
            taskId: "task-1",
          },
        },
      ],
      activeTabId: "tab-build",
    };

    try {
      renderInAppCommandScope(
        <PaneLeafContainer
          pane={pane}
          environmentId="env-hidden"
          containerId="container-hidden"
          isActive={false}
        />,
      );

      const alert = await screen.findByRole("alert");
      expect(screen.getByText("This part of the app failed to load")).toBeTruthy();
      // The pane is not on screen, so its failure must stay inside the pane box
      // and stay hidden rather than becoming a full-screen application modal.
      const surface = alert.parentElement!;
      expect(surface.className).toContain("absolute");
      expect(surface.className).toContain("hidden");
      expect(surface.className).not.toContain("fixed");
      // The chunk URL must never reach the DOM.
      expect(screen.queryByText(/assets\/build-1234\.js/) === null).toBe(true);
    } finally {
      console.error = originalError;
      buildChatTabFailure = null;
    }
  });

  test("shows a visible, correctly attributed failure for an active tab that throws", async () => {
    buildChatTabFailure = new Error("Cannot read properties of undefined (reading 'steps')");
    const originalError = console.error;
    console.error = mock(() => undefined) as typeof console.error;
    const pane = {
      kind: "leaf" as const,
      id: "pane-build",
      tabs: [
        {
          id: "tab-build",
          type: "claude-build" as const,
          buildTabData: {
            pipelineId: "pipeline-1",
            environmentId: "env-hidden",
            taskId: "task-1",
          },
        },
      ],
      activeTabId: "tab-build",
    };

    try {
      renderInAppCommandScope(
        <PaneLeafContainer
          pane={pane}
          environmentId="env-hidden"
          containerId="container-hidden"
          isActive
        />,
      );

      const alert = await screen.findByRole("alert");
      // The module loaded fine and then threw, so reloading for a fresh copy is
      // not the diagnosis and must not be presented as one.
      expect(screen.getByText("Something went wrong in this view")).toBeTruthy();
      expect(screen.queryByText("This part of the app failed to load") === null).toBe(true);
      expect(alert.parentElement!.className).not.toContain("hidden");
    } finally {
      console.error = originalError;
      buildChatTabFailure = null;
    }
  });

  test("recovers a failed Multi Review view at the next authoritative revision", async () => {
    const timestamp = "2026-08-17T00:00:00.000Z";
    const workflow = (backendRevision: number): MultiReviewWorkflow => ({
      version: 1,
      controller: "backend",
      id: "workflow-1",
      environmentId: "env-visible",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [],
      addressFindingsModel: { agent: "codex", model: "default" },
      phase: "reviewing",
      createdAt: timestamp,
      updatedAt: timestamp,
      backendRevision,
    });
    appCommandStore(multiReviewStore).getState().replaceWorkflow(workflow(1));
    multiReviewTabFailure = new TypeError("transient reviewer render failure");
    const originalError = console.error;
    console.error = mock(() => undefined) as typeof console.error;
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "pane-multi-review",
      tabs: [
        {
          id: "tab-multi-review",
          type: "multi-review",
          multiReviewTabData: {
            environmentId: "env-visible",
            workflowId: "workflow-1",
          },
        },
      ],
      activeTabId: "tab-multi-review",
    };

    try {
      renderInAppCommandScope(
        <PaneLeafContainer
          pane={pane}
          environmentId="env-visible"
          containerId="container-visible"
          isActive
        />,
      );

      expect(await screen.findByRole("alert")).toBeTruthy();
      multiReviewTabFailure = null;
      act(() => appCommandStore(multiReviewStore).getState().replaceWorkflow(workflow(2)));
      expect(await screen.findByTestId("multi-review-tab")).toBeTruthy();
      expect(screen.queryByRole("alert") === null).toBe(true);
    } finally {
      console.error = originalError;
      multiReviewTabFailure = null;
    }
  });

  test("clears the failed reviewer's exact persisted scroll state before retrying", async () => {
    const timestamp = "2026-08-17T00:00:00.000Z";
    const workflow = (backendRevision: number): MultiReviewWorkflow => ({
      version: 1,
      controller: "backend",
      id: "workflow-1",
      environmentId: "env-visible",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [],
      addressFindingsModel: { agent: "codex", model: "default" },
      phase: "reviewing",
      createdAt: timestamp,
      updatedAt: timestamp,
      backendRevision,
    });
    appCommandStore(multiReviewStore).getState().replaceWorkflow(workflow(1));
    multiReviewTabFailure = new TypeError("poisoned reviewer scroll state");
    const originalError = console.error;
    console.error = mock(() => undefined) as typeof console.error;
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "pane-multi-review",
      tabs: [
        {
          id: "tab-multi-review",
          type: "multi-review",
          multiReviewTabData: {
            environmentId: "env-visible",
            workflowId: "workflow-1",
            reviewerId: "reviewer-1",
          },
        },
      ],
      activeTabId: "tab-multi-review",
    };

    try {
      renderInAppCommandScope(
        <PaneLeafContainer
          pane={pane}
          environmentId="env-visible"
          containerId="container-visible"
          isActive
        />,
      );

      expect(await screen.findByRole("alert")).toBeTruthy();
      await waitFor(() => {
        expect(clearPersistedVirtuosoState).toHaveBeenCalledTimes(1);
      });
      expect(clearPersistedVirtuosoState).toHaveBeenCalledWith(
        "multi-review:workflow-1:reviewer:reviewer-1",
      );

      multiReviewTabFailure = null;
      act(() => appCommandStore(multiReviewStore).getState().replaceWorkflow(workflow(2)));
      expect(await screen.findByTestId("multi-review-tab")).toBeTruthy();
      expect(clearPersistedVirtuosoState).toHaveBeenCalledTimes(1);
    } finally {
      console.error = originalError;
      multiReviewTabFailure = null;
    }
  });

  test("remounts the Multi Review tab on refresh so it rehydrates authoritatively", async () => {
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "pane-multi-review",
      tabs: [
        {
          id: "tab-multi-review",
          type: "multi-review",
          multiReviewTabData: {
            environmentId: "env-visible",
            workflowId: "workflow-1",
          },
        },
      ],
      activeTabId: "tab-multi-review",
    };

    renderInAppCommandScope(
      <PaneLeafContainer
        pane={pane}
        environmentId="env-visible"
        containerId="container-visible"
        isActive
      />,
    );

    expect((await screen.findByTestId("multi-review-tab")).dataset.mountIndex).toBe("1");

    // Refresh has no prop to forward, so it has to tear the tab down; a stale
    // mount would keep showing the workflow snapshot the user asked to refresh.
    fireEvent.click(screen.getByRole("button", { name: "Refresh Multi Review tab" }));
    await waitFor(async () => {
      expect((await screen.findByTestId("multi-review-tab")).dataset.mountIndex).toBe("2");
    });

    fireEvent.click(screen.getByRole("button", { name: "Refresh Multi Review tab" }));
    await waitFor(async () => {
      expect((await screen.findByTestId("multi-review-tab")).dataset.mountIndex).toBe("3");
    });
  });

  test("keeps a workflow update from re-rendering panes that do not show it", async () => {
    const timestamp = "2026-08-17T00:00:00.000Z";
    const workflow = (backendRevision: number): MultiReviewWorkflow => ({
      version: 1,
      controller: "backend",
      id: "workflow-elsewhere",
      environmentId: "env-other",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [],
      addressFindingsModel: { agent: "codex", model: "default" },
      phase: "reviewing",
      createdAt: timestamp,
      updatedAt: timestamp,
      backendRevision,
    });
    const pane: PaneLeaf = {
      kind: "leaf",
      id: "pane-agents",
      tabs: [
        {
          id: "tab-claude",
          type: "agent-native",
          nativeAgentData: { platform: "claude", environmentId: "env-visible" },
        },
      ],
      activeTabId: "tab-claude",
    };

    renderInAppCommandScope(
      <PaneLeafContainer
        pane={pane}
        environmentId="env-visible"
        containerId="container-visible"
        isActive
      />,
    );
    await screen.findByTestId("claude-tab");

    // The store swaps its whole workflow map on every update, including no-op
    // refreshes, so a pane-level subscription would re-render every pane in
    // every environment on any Multi Review event.
    const rendersBefore = paneRenderCount;
    act(() => appCommandStore(multiReviewStore).getState().replaceWorkflow(workflow(1)));
    act(() => appCommandStore(multiReviewStore).getState().replaceWorkflow(workflow(2)));
    expect(paneRenderCount).toBe(rendersBefore);
  });

  test("forwards independent repeated refresh requests to every refreshable tab", async () => {
    const agentPane: PaneLeaf = {
      kind: "leaf" as const,
      id: "pane-agents",
      tabs: [
        {
          id: "tab-claude",
          type: "agent-native" as const,
          nativeAgentData: { platform: "claude", environmentId: "env-visible" },
        },
        {
          id: "tab-tmux",
          type: "claude-tmux" as const,
          claudeTmuxData: { environmentId: "env-visible" },
        },
        {
          id: "tab-codex",
          type: "agent-native" as const,
          nativeAgentData: { platform: "codex", environmentId: "env-visible" },
        },
        {
          id: "tab-opencode",
          type: "agent-native" as const,
          nativeAgentData: { platform: "opencode", environmentId: "env-visible" },
        },
        {
          id: "tab-browser",
          type: "browser" as const,
          browserData: { url: "http://localhost:3000/" },
        },
      ],
      activeTabId: "tab-claude",
    };

    renderInAppCommandScope(
      <PaneLeafContainer
        pane={agentPane}
        containerId="container-visible"
        environmentId="env-visible"
        isActive
      />,
    );

    const testIds = ["claude-tab", "claude-tmux-tab", "codex-tab", "opencode-tab", "browser-tab"];
    for (const testId of testIds) {
      expect((await screen.findByTestId(testId)).dataset.refreshRequestId).toBe("0");
    }

    fireEvent.click(screen.getByRole("button", { name: "Refresh Claude tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh tmux tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh Codex tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh OpenCode tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh Browser tab" }));
    expect((await screen.findByTestId("claude-tab")).dataset.refreshRequestId).toBe("1");
    expect((await screen.findByTestId("claude-tmux-tab")).dataset.refreshRequestId).toBe("1");
    expect((await screen.findByTestId("codex-tab")).dataset.refreshRequestId).toBe("1");
    expect((await screen.findByTestId("opencode-tab")).dataset.refreshRequestId).toBe("1");
    expect((await screen.findByTestId("browser-tab")).dataset.refreshRequestId).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Refresh Claude tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh Browser tab" }));
    expect((await screen.findByTestId("claude-tab")).dataset.refreshRequestId).toBe("2");
    expect((await screen.findByTestId("codex-tab")).dataset.refreshRequestId).toBe("1");
    expect((await screen.findByTestId("browser-tab")).dataset.refreshRequestId).toBe("2");
  });
});
