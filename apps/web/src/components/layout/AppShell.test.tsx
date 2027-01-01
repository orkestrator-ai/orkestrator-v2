import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { normalizeAgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import * as realResizable from "@/components/ui/resizable";
import * as realLazyFilesPanel from "@/components/files-panel/LazyFilesPanel";
import * as realStores from "@/stores";
import * as realFilesPanelChrome from "@/stores/filesPanelChromeStore";
import * as realHooks from "@/hooks";
import * as realNativeWindow from "@/lib/native/window";
import * as realActionBar from "./ActionBar";
import * as realSidebar from "./Sidebar";
import * as realOpenFileDialog from "./OpenFileDialog";
import * as realAgentInfoButton from "./AgentInfoButton";
import * as realSystemUsageIndicator from "./SystemUsageIndicator";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { environmentStore } from "@/stores/environmentStore";
import { useActiveCoordinatorConversationStore } from "@/stores/activeCoordinatorConversationStore";
import { configStore } from "@/stores/configStore";
import { prMonitorStore } from "@/stores/prMonitorStore";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { portalStore } from "@/lib/portal/portal-store";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  sharedIdDataset,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { ProjectSearchBar } from "@/components/sidebar/ProjectSearchBar";
import { requestAppShortcut, onAppShortcut } from "@/lib/app-shortcuts";
import { uiStore as uiStoreDef, useUIStore as realUIStore, type UIState } from "@/stores/uiStore";
import { useGlobalSettingsStore } from "@/stores/globalSettingsStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import type { TabInfo } from "@/types/paneLayout";

import { invoke as nativeInvoke } from "@/lib/native/backend";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { useOptionalNodeScope } from "@/lib/node-scope/providers";
import { FakeNodeClient, renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { BackendId } from "@orkestrator/protocol/federation";
import { appCommandStore } from "@/test/app-command-store";
import { SIDEBAR_SETTLE_MS } from "./useSidebarPanelMotion";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import { PINNED_SCROLL_ATTRIBUTE } from "@/lib/pinned-scroll";
import { setTransportDisconnected } from "@/lib/transport-connectivity";
import { noteDrawerNavigation } from "@/lib/mobile-shell";
import { ConnectionStatusBanner } from "./ConnectionStatusBanner";

/** Outside a node scope provider, components act for the app's command node. */
const commandNodeId = () => getWindowScope().commandScope().nodeId;

let realInfo = false;
/** Renders of the stubbed button, which re-renders only when AppShell does. */
const agentInfoRendered = mock(() => {});
/** The app command scope's UI store, which the suite renders under. */
const uiStore = () => appCommandStore(uiStoreDef);
// Captured before `mock.module("@/stores")` below rebinds the import to the mock.
const useRealUIStore = realUIStore;
const INITIAL_PROJECT_BOARD_TAB = uiStore().getState().projectBoardTab;
const realAgentInfoButtonSnapshot = { ...realAgentInfoButton };
const realSystemUsageIndicatorSnapshot = { ...realSystemUsageIndicator };
const INITIAL_PORTAL = portalStore.getState();
const INITIAL_REMOTE = useRemoteWorkspaceStore.getState();
const realResizableSnapshot = { ...realResizable };
const realLazyFilesPanelSnapshot = { ...realLazyFilesPanel };
const realStoresSnapshot = { ...realStores };
const realFilesPanelChromeSnapshot = { ...realFilesPanelChrome };
const realHooksSnapshot = { ...realHooks };
const realNativeWindowSnapshot = { ...realNativeWindow };
const realActionBarSnapshot = { ...realActionBar };
const realSidebarSnapshot = { ...realSidebar };
const realOpenFileDialogSnapshot = { ...realOpenFileDialog };

let isMobile = true;
let selectedProjectId: string | null = "project-1";
let selectedEnvironmentId: string | null = "environment-1";
let filesPanelOpen = false;
/** PR fields of the selected environment record, for the ready-to-merge title. */
let selectedEnvironmentPr: Record<string, unknown> = {};
let mountSearch = false;
const startDraggingMock = mock(async () => undefined);

function selectState<TState, TResult>(
  state: TState,
  selector?: (state: TState) => TResult,
): TResult | TState {
  return selector ? selector(state) : state;
}

mock.module("@/components/ui/resizable", () => ({
  // Forwards the scroll pin, which the real group spreads onto its own element.
  ResizablePanelGroup: ({
    children,
    [PINNED_SCROLL_ATTRIBUTE]: pinned,
  }: {
    children: React.ReactNode;
    [PINNED_SCROLL_ATTRIBUTE]?: string;
  }) => (
    <div data-testid="resizable-panel-group" {...{ [PINNED_SCROLL_ATTRIBUTE]: pinned }}>
      {children}
    </div>
  ),
  ResizablePanel: ({
    children,
    elementRef,
  }: {
    children: React.ReactNode;
    elementRef?: (element: HTMLDivElement | null) => void;
  }) => <div ref={elementRef}>{children}</div>,
  ResizableHandle: ({ disabled }: { disabled?: boolean }) => (
    <div data-testid="resize-handle" data-disabled={String(disabled ?? false)} />
  ),
}));

// The shell's layout, not the panel's lazy loading (plan item 3003), is under test here.
mock.module("@/components/files-panel/LazyFilesPanel", () => ({
  ...realLazyFilesPanelSnapshot,
  LazyFilesPanel: () => <div>Files panel</div>,
}));

mock.module("./ActionBar", () => ({
  ActionBar: ({ presentation = "bar" }: { presentation?: "bar" | "grid" }) => (
    <div data-testid="action-bar" data-presentation={presentation} />
  ),
}));

mock.module("./Sidebar", () => ({
  Sidebar: () => (
    <div>
      Sidebar
      {mountSearch && (
        <ProjectSearchBar
          projects={[]}
          environments={[]}
          onSelectProject={() => {}}
          onSelectEnvironment={() => {}}
        />
      )}
    </div>
  ),
}));
mock.module("./OpenFileDialog", () => ({
  OpenFileDialog: () => null,
  preloadOpenFileDialog: async () => undefined,
}));
// Stubbed (with restore) so the tab AppShell derives is observable as a prop
// rather than through the real popover's rendering.
mock.module("./AgentInfoButton", () => ({
  AgentInfoButton: ({ activeTab, mobile }: { activeTab: TabInfo | null; mobile?: boolean }) =>
    (agentInfoRendered(), realInfo) ? (
      <realAgentInfoButtonSnapshot.AgentInfoButton activeTab={activeTab} mobile={mobile} />
    ) : (
      <div
        data-testid="agent-info-button"
        data-node={useOptionalNodeScope()?.nodeId ?? "none"}
        data-active-tab-id={activeTab?.id ?? "none"}
        data-active-tab-type={activeTab?.type ?? "none"}
        data-mobile={String(mobile ?? false)}
      />
    ),
}));

// The real poll is exercised in its own suite; here it only needs to be
// observable as a slot so the desktop/mobile split can be asserted.
mock.module("./SystemUsageIndicator", () => ({
  SystemUsageIndicator: () => (
    <div
      data-testid="system-usage-indicator"
      data-node={useOptionalNodeScope()?.nodeId ?? "none"}
    />
  ),
}));

mock.module("@/hooks", () => ({
  ...realHooksSnapshot,
  useMediaQuery: () => isMobile,
}));

mock.module("@/stores", () => ({
  ...realStoresSnapshot,
  useFilesPanelStore: <T,>(selector?: (state: { activeTab: string }) => T) =>
    selectState({ activeTab: "changes" }, selector),
  useUIStore: <T,>(selector?: (state: UIState) => T) =>
    useRealUIStore((state) =>
      selectState({ ...state, selectedProjectId, selectedEnvironmentId }, selector),
    ),
  useProjectStore: <T,>(
    selector?: (state: { projects: Array<{ id: string; name: string }> }) => T,
  ) => selectState({ projects: [{ id: "project-1", name: "pgstack1" }] }, selector),
  useEnvironmentStore: <T,>(
    selector?: (state: {
      environments: Array<{ id: string; name: string }>;
      isDeleting: (id: string) => boolean;
    }) => T,
  ) =>
    selectState(
      {
        environments: [{ id: "environment-1", name: "feature-auth", ...selectedEnvironmentPr }],
        isDeleting: () => selectedEnvironmentPr.lifecycleOperation === "deleting",
      },
      selector,
    ),
  useConfigStore: realStoresSnapshot.useConfigStore,
}));

mock.module("@/stores/filesPanelChromeStore", () => ({
  ...realFilesPanelChromeSnapshot,
  useFilesPanelChromeStore: <T,>(selector?: (state: { isOpen: boolean }) => T) =>
    selectState({ isOpen: filesPanelOpen }, selector),
}));

mock.module("@/lib/native/window", () => ({
  ...realNativeWindowSnapshot,
  getCurrentWindow: () => ({ startDragging: startDraggingMock }),
}));

const { AppShell } = await import("./AppShell");

afterAll(() => {
  mock.module("@/components/ui/resizable", () => realResizableSnapshot);
  mock.module("@/components/files-panel/LazyFilesPanel", () => realLazyFilesPanelSnapshot);
  mock.module("@/stores", () => realStoresSnapshot);
  mock.module("@/stores/filesPanelChromeStore", () => realFilesPanelChromeSnapshot);
  mock.module("@/hooks", () => realHooksSnapshot);
  mock.module("@/lib/native/window", () => realNativeWindowSnapshot);
  mock.module("./ActionBar", () => realActionBarSnapshot);
  mock.module("./Sidebar", () => realSidebarSnapshot);
  mock.module("./OpenFileDialog", () => realOpenFileDialogSnapshot);
  mock.module("./AgentInfoButton", () => realAgentInfoButtonSnapshot);
  mock.module("./SystemUsageIndicator", () => realSystemUsageIndicatorSnapshot);
});

function seedPaneLayout(tabs: TabInfo[], activeTabId: string | null, activePaneId = "pane-a") {
  appCommandStore(paneLayoutStore).setState({
    environments: new Map([
      [
        "environment-1",
        {
          root: {
            kind: "split",
            id: "root",
            direction: "horizontal",
            children: [
              { kind: "leaf", id: "pane-a", tabs, activeTabId },
              {
                kind: "leaf",
                id: "pane-b",
                tabs: [{ id: "other-tab", type: "plain" }],
                activeTabId: "other-tab",
              },
            ],
          },
          activePaneId,
          containerId: "container-1",
        },
      ],
    ]),
    activeEnvironmentId: "environment-1",
  } as never);
}

const CLAUDE_TAB = {
  id: "claude-tab",
  type: "agent-native",
  nativeAgentData: { environmentId: "environment-1", sessionId: "session-1" },
} as TabInfo;

beforeEach(() => {
  isMobile = true;
  selectedProjectId = "project-1";
  selectedEnvironmentId = "environment-1";
  filesPanelOpen = false;
  selectedEnvironmentPr = {};
  appCommandStore(buildPipelineStore).setState({ activeBuildEnvironmentIds: new Set() });
  appCommandStore(prMonitorStore).setState({ states: new Map(), syncStatus: "idle" });
  useUIChromeStore.setState({ sidebarOpen: true });
  mountSearch = false;
  startDraggingMock.mockReset();
  document.title = "";
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    activeEnvironmentId: null,
  } as never);
});

afterEach(() => {
  cleanup();
  useMachineViewStore.setState({ grouping: "repository" });
  useActiveCoordinatorConversationStore.setState({ active: null });
  uiStore().setState({ projectBoardTab: INITIAL_PROJECT_BOARD_TAB });
  useRemoteWorkspaceStore.setState(INITIAL_REMOTE, true);
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    activeEnvironmentId: null,
  } as never);
});

describe("AppShell", () => {
  test.each([false, true])(
    "mounts no inbox or mail panel with messaging enabled (mobile: %s)",
    (mobile) => {
      isMobile = mobile;
      const store = appCommandStore(configStore);
      const { config } = store.getState();
      store.setState({
        config: {
          ...config,
          global: {
            ...config.global,
            agentMessaging: normalizeAgentMessagingSettings({ enabled: true }),
          },
        },
      });
      try {
        renderInAppCommandScope(<AppShell>Workspace</AppShell>);
        expect(
          screen.queryByRole("button", { name: /^Agent mail\b/i, hidden: true }) === null,
        ).toBe(true);
        expect(screen.queryByTestId("agent-mail-panel") === null).toBe(true);
      } finally {
        cleanup();
        store.setState({ config });
      }
    },
  );

  test.each([false, true])(
    "reads the sort menu's choices from the command node (mobile: %s)",
    async (mobile) => {
      isMobile = mobile;
      const reads = () =>
        (nativeInvoke as unknown as ReturnType<typeof mock>).mock.calls.filter(
          ([command]) => command === "get_sidebar_view_settings",
        ).length;
      const before = reads();
      renderInAppCommandScope(<AppShell>Workspace</AppShell>);
      await waitFor(() => expect(reads()).toBe(before + 1));
    },
  );

  test("an open files sheet waits for a remote scope across layout changes", () => {
    filesPanelOpen = true;
    isMobile = false;
    act(() => useRemoteWorkspaceStore.getState().open("bk_a", {}));
    const view = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    expect(screen.queryByText("Files panel") === null).toBe(true);

    isMobile = true;
    view.rerender(<AppShell>Workspace</AppShell>);
    expect(screen.queryByRole("complementary", { name: "Workspace files" }) === null).toBe(true);
    expect(screen.queryByText("Files panel") === null).toBe(true);
    expect(filesPanelOpen).toBe(true);

    // Returning to the local workspace reveals the retained sheet state.
    act(() => useRemoteWorkspaceStore.getState().showLocal());
    expect(screen.getByRole("complementary", { name: "Workspace files" })).toBeTruthy();
    expect(screen.getByText("Files panel")).toBeTruthy();
  });

  test("the desktop title bar has keep-awake between alerts and agent info, only in the desktop app", () => {
    isMobile = false;
    const original = window.orkestrator;
    try {
      const inBrowser = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
      expect(screen.queryByRole("button", { name: "Keep this computer awake" }) === null).toBe(
        true,
      );
      inBrowser.unmount();
      window.orkestrator = {
        ...original,
        keepAwake: {
          get: () => new Promise(() => {}),
          set: () => new Promise(() => {}),
          onChange: () => () => undefined,
        },
      } as unknown as Window["orkestrator"];
      renderInAppCommandScope(<AppShell>Workspace</AppShell>);
      const keepAwake = screen.getByRole("button", { name: "Keep this computer awake" });
      expect(keepAwake.previousElementSibling?.getAttribute("aria-label")).toBe("Alerts");
      expect(keepAwake.nextElementSibling).toBe(screen.getByTestId("agent-info-button"));
    } finally {
      cleanup();
      window.orkestrator = original;
    }
  });

  test("derives the mobile title and uses the grid action presentation", () => {
    const { container } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);

    expect(
      screen.getByRole("button", { name: "pgstack1 - feature-auth", hidden: true }),
    ).toBeTruthy();
    expect(screen.getByTestId("action-bar").getAttribute("data-presentation")).toBe("grid");
    expect(document.title).toBe("pgstack1 - feature-auth");
    expect(screen.getByText("Workspace")).toBeTruthy();
    expect(container.firstElementChild?.classList.contains("h-full")).toBe(true);
    expect(container.firstElementChild?.classList.contains("w-full")).toBe(true);
    expect(container.firstElementChild?.classList.contains("h-dvh")).toBe(false);
  });

  test("the mobile title shimmers the selected environment while its PR is ready to merge", () => {
    const prUrl = "https://github.com/acme/pgstack1/pull/4";
    selectedEnvironmentPr = {
      prUrl,
      prState: "open",
      hasMergeConflicts: false,
      prMergeability: "clean",
      environmentType: "local",
      status: "stopped",
    };
    appCommandStore(prMonitorStore).setState({
      syncStatus: "current",
      states: new Map([
        [
          "environment-1",
          {
            environmentId: "environment-1",
            mode: "normal",
            checkInProgress: false,
            consecutiveErrors: 0,
            lastCheckAt: "2026-10-28T10:00:00.000Z",
            lastSuccessfulCheckAt: "2026-10-28T10:00:00.000Z",
            prUrl,
            prState: "open",
            hasMergeConflicts: false,
            checkSummary: null,
          },
        ],
      ]),
    });
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);

    const title = screen.getByRole("button", { name: "pgstack1 - feature-auth", hidden: true });
    expect(title.querySelector("[data-merge-ready]")?.textContent).toBe("feature-auth");
    // The document title stays plain text.
    expect(document.title).toBe("pgstack1 - feature-auth");

    act(() =>
      appCommandStore(prMonitorStore).setState((state) => ({
        states: new Map(
          [...state.states].map(([id, reading]) => [id, { ...reading, hasMergeConflicts: true }]),
        ),
      })),
    );
    // No environment refresh follows: the monitor event must immediately veto
    // the still-clean environment snapshot on its own.
    expect(title.querySelector("[data-merge-ready]") === null).toBe(true);
    act(() =>
      appCommandStore(prMonitorStore).setState((state) => ({
        states: new Map(
          [...state.states].map(([id, reading]) => [id, { ...reading, hasMergeConflicts: false }]),
        ),
      })),
    );
    expect(title.querySelector("[data-merge-ready]")).toBeTruthy();
    act(() => appCommandStore(prMonitorStore).getState().setSyncStatus("stale"));
    expect(
      screen
        .getByRole("button", { name: "pgstack1 - feature-auth", hidden: true })
        .querySelector("[data-merge-ready]") === null,
    ).toBe(true);
  });

  test.each([
    ["needs-answer", "Waiting for your answer"],
    ["merge-conflicts", "Merge conflicts to resolve"],
    ["merge-ready", "Ready to merge"],
  ])("mobile title describes %s and clears it during deletion", async (signal, label) => {
    selectedEnvironmentPr = {
      environmentType: "local",
      status: "running",
      agentActivityState: signal === "needs-answer" ? "waiting" : "idle",
      agentActivityUpdatedAt: "2026-10-28T10:00:00Z",
      prUrl: "https://github.com/acme/repo/pull/1",
      prState: "open",
      hasMergeConflicts: signal === "merge-conflicts",
      prMergeability: signal === "merge-conflicts" ? "dirty" : "clean",
    };
    appCommandStore(prMonitorStore).setState({
      syncStatus: "current",
      states: new Map([
        [
          "environment-1",
          {
            environmentId: "environment-1",
            mode: "normal",
            checkInProgress: false,
            consecutiveErrors: 0,
            lastSuccessfulCheckAt: "2026-10-28T10:00:00Z",
            lastCheckAt: "2026-10-28T10:00:00Z",
            prUrl: selectedEnvironmentPr.prUrl as string,
            prState: "open",
            hasMergeConflicts: signal === "merge-conflicts",
            checkSummary: null,
          },
        ],
      ]),
    });
    const view = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    const title = screen.getByRole("button", { name: "pgstack1 - feature-auth", hidden: true });
    expect(title.querySelector(`[data-name-signal="${signal}"]`)).toBeTruthy();
    expect(document.getElementById(title.getAttribute("aria-describedby")!)?.textContent).toBe(
      label,
    );
    if (signal === "needs-answer") {
      act(() =>
        appCommandStore(buildPipelineStore).setState({
          activeBuildEnvironmentIds: new Set(["environment-1"]),
        }),
      );
      expect(title.querySelector('[data-name-signal="merge-ready"]')).toBeTruthy();
      act(() =>
        appCommandStore(buildPipelineStore).setState({ activeBuildEnvironmentIds: new Set() }),
      );
      expect(title.querySelector('[data-name-signal="needs-answer"]')).toBeTruthy();
    }
    fireEvent.pointerDown(title, { pointerType: "touch" });
    fireEvent.click(title);
    expect((await screen.findByRole("tooltip")).textContent).toContain(label);
    selectedEnvironmentPr = { ...selectedEnvironmentPr, lifecycleOperation: "deleting" };
    view.rerender(<AppShell>Workspace</AppShell>);
    expect(title.querySelector(".text-shimmer") === null).toBe(true);
    const describedText = (title.getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
    expect(describedText).not.toContain(label);
    expect(screen.queryByRole("tooltip")?.textContent ?? "").not.toContain(label);
  });

  for (const state of ["current", "stale", "blocked"] as const) {
    test(`selected remote title reacts to the checks setting with an unchanged ${state} PR summary`, async () => {
      const initialConfig = appCommandStore(configStore).getState().config;
      const data = sharedIdDataset("idle");
      Object.assign(data.environments["project-1"]![0]!, {
        prUrl: "https://github.com/acme/repo/pull/4",
        prState: "open",
        hasMergeConflicts: false,
        prMergeability: state === "blocked" ? "blocked" : "unstable",
        environmentType: "local",
        prMonitorConfirmed: true,
        prCheckSummary: { passed: 13, total: 14, pending: 0 },
      });
      installDesktopFake({
        list: connectionList([remoteConnection("leaf", "Leaf", "teal")]),
        datasets: { leaf: data },
      });
      useRemoteWorkspaceStore.setState({
        active: { nodeId: "bk_leaf", projectId: "project-1", environmentId: "env-1" },
      });
      try {
        appCommandStore(configStore)
          .getState()
          .updateGlobalConfig({ autoMergeRequireChecks: true });
        renderInAppCommandScope(
          <FederationProvider>
            <AppShell>Workspace</AppShell>
          </FederationProvider>,
        );
        await waitFor(() =>
          expect(portalStore.getState().nodes[0]?.environments[0]?.prMonitorConfirmed).toBe(true),
        );
        if (state === "stale") {
          act(() =>
            portalStore.store.setState((current) => ({
              nodes: current.nodes.map((node) => ({ ...node, freshness: "stale" })),
            })),
          );
        }
        const nodes = portalStore.getState().nodes;
        const title = screen.getByRole("button", { name: "app - feature", hidden: true });
        for (const requireChecks of [true, false, true]) {
          act(() =>
            appCommandStore(configStore)
              .getState()
              .updateGlobalConfig({ autoMergeRequireChecks: requireChecks }),
          );
          expect(title.querySelector("[data-merge-ready]") !== null).toBe(
            state === "current" && !requireChecks,
          );
          expect(portalStore.getState().nodes).toBe(nodes);
          expect(document.title).toBe("app - feature");
        }
      } finally {
        cleanup();
        uninstallDesktopFake();
        portalStore.store.setState(INITIAL_PORTAL, true);
        appCommandStore(configStore).setState({ config: initialConfig });
      }
    });
  }

  test("remote mobile titles stay plain for current clean summaries without monitor health", async () => {
    const data = sharedIdDataset("idle");
    Object.assign(data.environments["project-1"]![0]!, {
      prUrl: "https://github.com/acme/repo/pull/4",
      prState: "open",
      hasMergeConflicts: false,
      prMergeability: "clean",
      environmentType: "local",
    });
    installDesktopFake({
      list: connectionList([remoteConnection("leaf", "Leaf", "teal")]),
      datasets: { leaf: data },
    });
    useRemoteWorkspaceStore.setState({
      active: { nodeId: "bk_leaf", projectId: "project-1", environmentId: "env-1" },
    });
    try {
      renderInAppCommandScope(
        <FederationProvider>
          <AppShell>Workspace</AppShell>
        </FederationProvider>,
      );
      await waitFor(() => expect(portalStore.getState().nodes).toHaveLength(1));
      const node = portalStore.getState().nodes[0]!;
      expect(node.available).toBe(true);
      expect(node.freshness).toBe("current");
      expect(node.environments[0]?.prState).toBe("open");
      expect(node.environments[0]?.prHasMergeConflicts).toBe(false);
      expect(node.environments[0]?.prMergeability).toBe("clean");
      const title = screen.getByRole("button", { name: "app - feature", hidden: true });
      expect(document.title).toBe("app - feature");
      expect(title.querySelector("[data-merge-ready]") === null).toBe(true);
      // A freshly hydrated clean summary is also what a failed leaf monitor
      // or a restarted leaf can return. Neither proves a successful PR check.
      act(() =>
        portalStore.store.setState({
          nodes: portalStore.getState().nodes.map((node) => ({ ...node, freshness: "stale" })),
        }),
      );
      expect(
        screen
          .getByRole("button", { name: "app - feature", hidden: true })
          .querySelector("[data-merge-ready]") === null,
      ).toBe(true);
    } finally {
      cleanup();
      uninstallDesktopFake();
      portalStore.store.setState(INITIAL_PORTAL, true);
    }
  });

  test("derives the desktop title, uses the bar presentation, and starts window dragging", () => {
    isMobile = false;
    const { container } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);

    expect(screen.getByText("Orkestrator AI - pgstack1")).toBeTruthy();
    expect(screen.getByTestId("action-bar").getAttribute("data-presentation")).toBe("bar");
    expect(document.title).toBe("Orkestrator AI - pgstack1");

    const titleBar = container.querySelector("div[data-backend-drag-region]");
    expect(titleBar).toBeTruthy();
    expect(titleBar?.className).toContain("h-[var(--desktop-title-bar-height)]");
    // The title sits at the left, clear of the macOS traffic lights, and the
    // bar carries the same bottom rule as the toolbar below it.
    expect(titleBar?.className).toContain("justify-start");
    expect(titleBar?.className).toContain("pl-[var(--desktop-title-bar-inset)]");
    expect(titleBar?.className).toContain("border-b");
    expect(titleBar?.className).toContain("border-border/80");
    fireEvent.mouseDown(titleBar!, { button: 2 });
    expect(startDraggingMock).not.toHaveBeenCalled();
    fireEvent.mouseDown(titleBar!, { button: 0 });
    expect(startDraggingMock).toHaveBeenCalledTimes(1);
  });

  test("hides the left panel once the sidebar is toggled closed", async () => {
    isMobile = false;
    const { rerender } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    expect(screen.getByText("Sidebar")).toBeTruthy();

    expect(screen.getByTestId("resize-handle")).toBeTruthy();

    act(() => useUIChromeStore.setState({ sidebarOpen: false }));
    rerender(<AppShell>Workspace</AppShell>);
    await waitFor(() => expect(screen.queryByText("Sidebar") === null).toBe(true));
    expect(screen.queryByTestId("resize-handle") === null).toBe(true);

    act(() => useUIChromeStore.setState({ sidebarOpen: true }));
    rerender(<AppShell>Workspace</AppShell>);
    expect(screen.getByText("Sidebar")).toBeTruthy();
    expect(screen.getByTestId("resize-handle")).toBeTruthy();
  });

  test("search reveals the hidden desktop sidebar and delivers the pending request exactly once", async () => {
    isMobile = false;
    mountSearch = true;
    useUIChromeStore.setState({ sidebarOpen: false });
    const { rerender } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    expect(screen.queryByText("Sidebar") === null).toBe(true);
    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", metaKey: true });
    await waitFor(() => expect(screen.getByTestId("project-search-dialog")).toBeTruthy());
    expect(useUIChromeStore.getState().sidebarOpen).toBe(true);
    const input = screen.getByRole("combobox");
    await waitFor(() => expect(document.activeElement).toBe(input));
    // A second delivery would toggle the just-mounted search closed.
    rerender(<AppShell>Workspace</AppShell>);
    expect(screen.getByTestId("project-search-dialog")).toBeTruthy();
    act(() => {
      requestAppShortcut("search-projects");
    });
    await waitFor(() => expect(screen.queryByTestId("project-search-dialog") === null).toBe(true));
    // A later mount must not replay the consumed request.
    cleanup();
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    expect(screen.queryByTestId("project-search-dialog") === null).toBe(true);
  });

  test("search during closing reopens the sidebar and survives settling", async () => {
    isMobile = false;
    mountSearch = true;
    const settle = installControlledTimeout(SIDEBAR_SETTLE_MS, { label: "sidebar settle" });
    try {
      renderInAppCommandScope(<AppShell>Workspace</AppShell>);
      act(() => useUIChromeStore.setState({ sidebarOpen: false }));
      expect(screen.getByText("Sidebar")).toBeTruthy();
      act(() => requestAppShortcut("search-projects"));
      expect(useUIChromeStore.getState().sidebarOpen).toBe(true);
      // The reopening transition settles; the search it delivered stays open.
      // The hook restores the full width on the next animation frame.
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      await act(async () => {
        expect(settle.advance()).toBe(1);
      });
      expect(settle.pendingCount()).toBe(0);
      expect(screen.getByTestId("project-search-dialog")).toBeTruthy();
    } finally {
      settle.restore();
    }
  });

  test("compact disables the sidebar resize handle", () => {
    isMobile = false;
    useMachineViewStore.setState({ grouping: "compact" });
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    expect(screen.getByTestId("resize-handle").dataset.disabled).toBe("true");
    act(() => useMachineViewStore.setState({ grouping: "repository" }));
    expect(screen.getByTestId("resize-handle").dataset.disabled).toBe("false");
  });

  test("in compact, search stays closed and is not delivered when compact is left", async () => {
    isMobile = false;
    mountSearch = true;
    useUIChromeStore.setState({ sidebarOpen: false });
    useMachineViewStore.setState({ grouping: "compact" });
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    fireEvent.keyDown(document.body, { key: "k", code: "KeyK", metaKey: true });
    expect(useUIChromeStore.getState().sidebarOpen).toBe(false);

    act(() => {
      useMachineViewStore.setState({ grouping: "repository" });
      useUIChromeStore.setState({ sidebarOpen: true });
    });
    await waitFor(() => expect(screen.getByText("Sidebar")).toBeTruthy());
    expect(screen.queryByTestId("project-search-dialog") === null).toBe(true);
  });

  test("the rotate shortcut shows a hidden sidebar and is delivered to it once", async () => {
    isMobile = false;
    useUIChromeStore.setState({ sidebarOpen: false });
    let rotated = 0;
    function Rotator() {
      useEffect(() => onAppShortcut("rotate-sidebar-grouping", () => rotated++), []);
      return null;
    }
    const { rerender } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    fireEvent.keyDown(document.body, { key: "D", code: "KeyD", metaKey: true, shiftKey: true });
    expect(useUIChromeStore.getState().sidebarOpen).toBe(true);
    rerender(
      <AppShell>
        <Rotator />
      </AppShell>,
    );
    await waitFor(() => expect(rotated).toBe(1));
  });

  test("a closed mobile drawer drops search without opening or replaying it", () => {
    isMobile = false;
    const { rerender } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    isMobile = true;
    rerender(<AppShell>Workspace</AppShell>);
    expect(screen.queryByRole("dialog", { name: "Projects and environments" }) === null).toBe(true);
    act(() => {
      requestAppShortcut("search-projects");
    });
    expect(screen.queryByRole("dialog", { name: "Projects and environments" }) === null).toBe(true);
    const delivered = mock(() => {});
    const dispose = onAppShortcut("search-projects", delivered);
    expect(delivered).not.toHaveBeenCalled();
    dispose();
  });

  test.each([false, true])(
    "opens the compact title-bar connection menu after closing the mobile drawer (federation: %s)",
    async (federated) => {
      installDesktopFake({
        list: connectionList(federated ? [remoteConnection("leaf", "Leaf", "teal")] : []),
        datasets: federated ? { leaf: sharedIdDataset("idle") } : {},
      });
      try {
        renderInAppCommandScope(
          <FederationProvider>
            <AppShell>Workspace</AppShell>
          </FederationProvider>,
        );
        const drawer = screen.getByRole("dialog", { name: "Projects and environments" });
        fireEvent.click(
          within(drawer).getAllByRole("button", { name: "Close projects and environments" })[1]!,
        );
        expect(screen.queryAllByRole("dialog", { name: "Projects and environments" })).toHaveLength(
          0,
        );
        const trigger = await screen.findByRole("button", {
          name: federated ? /^Command node: .+\. Switch command node$/ : "Connected server: Local",
        });
        expect(screen.getByTestId("mobile-agent-info-slot").contains(trigger)).toBe(true);
        expect(trigger.classList.contains("w-9")).toBe(true);
        expect(trigger.textContent).toBe("");
        fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });

        const menu = await screen.findByRole("menu");
        if (federated) {
          fireEvent.click(within(menu).getByRole("menuitem", { name: "Manage machines…" }));
          expect(useGlobalSettingsStore.getState()).toMatchObject({
            open: true,
            section: "machines",
          });
        } else {
          expect(within(menu).getByRole("menuitem", { name: "New connection" })).toBeTruthy();
        }
      } finally {
        cleanup();
        useGlobalSettingsStore.getState().close();
        uninstallDesktopFake();
        portalStore.store.setState(INITIAL_PORTAL, true);
      }
    },
  );

  test("mounts the agent-info button in the desktop title bar outside the drag region", () => {
    isMobile = false;
    seedPaneLayout([CLAUDE_TAB], "claude-tab");
    const { container } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);

    const slot = screen.getByTestId("desktop-agent-info-slot");
    const titleBar = container.querySelector("div[data-backend-drag-region]")!;
    expect(titleBar.contains(slot)).toBe(true);
    expect(slot.contains(screen.getByTestId("agent-info-button"))).toBe(true);
    expect(screen.getByTestId("agent-info-button").getAttribute("data-mobile")).toBe("false");

    /*
     * The title bar starts a window drag on every left mouse-down. Without the
     * `no-drag` region and the mouse-down stop, clicking the button dragged the
     * window instead of opening the panel — the desktop entry point for the
     * whole feature.
     */
    fireEvent.mouseDown(screen.getByTestId("agent-info-button"), { button: 0 });
    expect(startDraggingMock).not.toHaveBeenCalled();

    // The bar itself still drags, so the guard is scoped to the button.
    fireEvent.mouseDown(titleBar, { button: 0 });
    expect(startDraggingMock).toHaveBeenCalledTimes(1);
  });

  test("mounts the agent-info button in the mobile title bar in mobile form", () => {
    seedPaneLayout([CLAUDE_TAB], "claude-tab");
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);

    const slot = screen.getByTestId("mobile-agent-info-slot");
    expect(slot.contains(screen.getByTestId("agent-info-button"))).toBe(true);
    expect(screen.getByTestId("agent-info-button").getAttribute("data-mobile")).toBe("true");
    expect(screen.queryByTestId("desktop-agent-info-slot") === null).toBe(true);
  });

  test("does not refresh open coordinator usage when unrelated pane state changes", async () => {
    isMobile = false;
    realInfo = true;
    const invokeMock = nativeInvoke as ReturnType<typeof mock>;
    invokeMock.mockImplementation(async () => null);
    uiStore().setState({ projectBoardTab: "coordinator" });
    useActiveCoordinatorConversationStore.getState().publish({
      nodeId: commandNodeId(),
      projectId: "project-1",
      tabId: "coordinator-tab",
      data: {
        platform: "claude",
        environmentId: "coordinator:workspace-1:conversation-1",
        sessionId: "session-1",
      },
    });
    try {
      renderInAppCommandScope(<AppShell>Workspace</AppShell>);
      fireEvent.click(screen.getByRole("button", { name: "Open agent information" }));
      const refreshes = () =>
        invokeMock.mock.calls.filter(
          ([command, args]) =>
            command === "get_native_agent_projection" && args?.refreshUsage === true,
        ).length;
      await waitFor(() => expect(refreshes()).toBeGreaterThan(0));
      const before = refreshes();
      await act(async () => {
        appCommandStore(paneLayoutStore).setState((state) => ({
          environments: new Map(state.environments),
        }));
      });
      expect(refreshes()).toBe(before);
    } finally {
      cleanup();
      realInfo = false;
    }
  });

  test("describes the shown coordinator conversation instead of the project home's tab", () => {
    isMobile = false;
    seedPaneLayout([CLAUDE_TAB], "claude-tab");
    uiStore().setState({ projectBoardTab: "coordinator" });
    useActiveCoordinatorConversationStore.getState().publish({
      nodeId: commandNodeId(),
      projectId: "project-1",
      tabId: "coordinator-tab",
      data: { platform: "claude", environmentId: "coordinator:workspace-1:conversation-1" },
    });
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);

    const button = screen.getByTestId("agent-info-button");
    expect(button.getAttribute("data-active-tab-id")).toBe("coordinator-tab");
    expect(button.getAttribute("data-active-tab-type")).toBe("agent-native");

    // Another board tab, or the page unmounting, returns to the environment's tab.
    act(() => uiStore().setState({ projectBoardTab: "kanban" }));
    expect(button.getAttribute("data-active-tab-id")).toBe("claude-tab");
    act(() => uiStore().setState({ projectBoardTab: "coordinator" }));
    expect(button.getAttribute("data-active-tab-id")).toBe("coordinator-tab");
    act(() =>
      useActiveCoordinatorConversationStore
        .getState()
        .clear(commandNodeId(), "project-1", "coordinator-tab"),
    );
    expect(button.getAttribute("data-active-tab-id")).toBe("claude-tab");
  });

  test("mounts the system usage meters in the desktop title bar but not in mobile", () => {
    isMobile = false;
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    const slot = screen.getByTestId("desktop-agent-info-slot");
    const meters = screen.getByTestId("system-usage-indicator");
    const separator = screen.getByTestId("title-bar-usage-separator");
    expect(slot.contains(meters)).toBe(true);
    expect(slot.contains(separator)).toBe(true);
    expect(separator.getAttribute("aria-hidden")).toBe("true");
    expect(separator.className).toContain("mx-2");
    expect(separator.className).toContain("bg-border/50");
    const slotChildren = Array.from(slot.children);
    // The connected machine's switcher comes first, left of the meters. With
    // neither federation nor saved connections it is empty, and hidden.
    const connection = screen.getByTestId("title-bar-connection");
    expect(slotChildren[0]).toBe(connection);
    expect(connection.childElementCount).toBe(0);
    expect(connection.className).toContain("empty:hidden");
    expect(slotChildren[1]).toBe(meters);
    expect(slotChildren[2]).toBe(separator);
    expect(slotChildren[3]?.contains(screen.getByTestId("agent-info-button"))).toBe(true);

    cleanup();
    isMobile = true;
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    expect(screen.queryByTestId("system-usage-indicator") === null).toBe(true);
    expect(screen.queryByTestId("title-bar-usage-separator") === null).toBe(true);
  });

  test("an in-tree node's meters and agent button are the window's own, on its scope, and switch with the shown node", async () => {
    isMobile = false;
    const windowScope = getWindowScope();
    const leafA = "bk_in-tree-a" as BackendId;
    const leafB = "bk_in-tree-b" as BackendId;
    const scopes = [] as Array<{ dispose(): void }>;
    try {
      act(() =>
        useRemoteWorkspaceStore.setState({
          active: { nodeId: leafA, projectId: "project-9", environmentId: null },
        }),
      );
      renderInAppCommandScope(<AppShell>Workspace</AppShell>);
      // Its scope is still opening: empty meters.
      expect(screen.getByTestId("node-system-usage-opening")).toBeTruthy();

      act(() => {
        scopes.push(
          windowScope.open({ role: "leaf", client: new FakeNodeClient({ nodeId: leafA }) }),
        );
        scopes.push(
          windowScope.open({ role: "leaf", client: new FakeNodeClient({ nodeId: leafB }) }),
        );
      });
      const slot = screen.getByTestId("desktop-agent-info-slot");
      await waitFor(() =>
        expect(screen.getByTestId("system-usage-indicator").getAttribute("data-node")).toBe(leafA),
      );
      expect(slot.contains(screen.getByTestId("system-usage-indicator"))).toBe(true);
      expect(screen.getByTestId("agent-info-button").getAttribute("data-node")).toBe(leafA);

      act(() =>
        useRemoteWorkspaceStore.setState({
          active: { nodeId: leafB, projectId: "project-9", environmentId: null },
        }),
      );
      expect(screen.getByTestId("system-usage-indicator").getAttribute("data-node")).toBe(leafB);
      expect(screen.getByTestId("agent-info-button").getAttribute("data-node")).toBe(leafB);

      // Back on this window's own node: its own controls, on the command scope as in the app.
      act(() => useRemoteWorkspaceStore.setState({ active: null }));
      expect(screen.getByTestId("system-usage-indicator").getAttribute("data-node")).toBe(
        commandNodeId(),
      );
    } finally {
      cleanup();
      for (const scope of scopes) scope.dispose();
    }
  });

  test.each([false, true])(
    "another node's reconnect notice stays visible beside the shell while its workspace is shown (mobile: %s)",
    async (mobile) => {
      isMobile = mobile;
      const windowScope = getWindowScope();
      const leafId = "bk_banner-leaf" as BackendId;
      const leaf = windowScope.open({
        role: "leaf",
        client: new FakeNodeClient({ nodeId: leafId }),
      });
      try {
        act(() => {
          useRemoteWorkspaceStore.setState({
            active: { nodeId: leafId, projectId: "project-9", environmentId: null },
          });
          windowScope.select({ nodeId: leafId, projectId: "project-9", environmentId: "e" });
          setTransportDisconnected("gateway-event-stream", true, leaf);
        });
        // As `App` mounts it: beside the shell, not among its portaled children,
        // whose host is hidden while another node's workspace is shown.
        renderInAppCommandScope(
          <>
            <AppShell>
              <span data-testid="command-workspace">Workspace</span>
            </AppShell>
            <ConnectionStatusBanner delayMs={0} />
          </>,
        );
        // The mobile drawer opens first and, being modal, hides the page; the
        // workspace is what is on screen once it gives way.
        act(() => noteDrawerNavigation());
        expect(
          screen.getByTestId("command-workspace").closest('[aria-hidden="true"]') === null,
        ).toBe(false);
        const banner = await screen.findByTestId("connection-status-banner");
        expect(banner.closest('[aria-hidden="true"]') === null).toBe(true);
        expect(banner.closest(".invisible") === null).toBe(true);
        // In the accessibility tree, which leaves out hidden subtrees.
        expect(screen.getAllByRole("status")).toContain(banner);
        expect(banner.textContent).toContain("Reconnecting live updates");
      } finally {
        cleanup();
        act(() => {
          setTransportDisconnected("gateway-event-stream", false, leaf);
          windowScope.select(null);
        });
        leaf.dispose();
      }
    },
  );

  test.each([false, true])(
    "a phone drawer opened again stays when the project's own home arrives (another node: %s)",
    (remote) => {
      const windowScope = getWindowScope();
      const nodeId = "bk_home-leaf" as BackendId;
      const leaf = remote
        ? windowScope.open({ role: "leaf", client: new FakeNodeClient({ nodeId }) })
        : null;
      const environments = (leaf ?? windowScope.commandScope()).store(environmentStore);
      const before = environments.getState().environments;
      const drawerShown = () =>
        screen.queryByRole("dialog", { name: "Projects and environments" }) !== null;
      const reopen = () => {
        if (drawerShown())
          fireEvent.click(
            within(screen.getByRole("dialog", { name: "Projects and environments" })).getAllByRole(
              "button",
              { name: "Close projects and environments" },
            )[0]!,
          );
        fireEvent.click(screen.getByRole("button", { name: "Open projects and environments" }));
        expect(drawerShown()).toBe(true);
      };
      try {
        selectedEnvironmentId = null;
        const { rerender } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
        const show = (environmentId: string | null) => {
          act(() => {
            if (remote)
              useRemoteWorkspaceStore.setState({
                active: { nodeId, projectId: "project-1", environmentId },
              });
            else selectedEnvironmentId = environmentId;
          });
          rerender(<AppShell>Workspace</AppShell>);
        };
        show(null);
        reopen();
        // The store has the record before the home is selected (`ensureProjectHomeInStore`).
        act(() =>
          environments.setState({
            environments: [
              { id: "home-1", projectId: "project-1", projectHome: true },
              { id: "worker-1", projectId: "project-1" },
            ] as never,
          }),
        );
        show("home-1");
        expect(drawerShown()).toBe(true);

        show(null);
        reopen();
        show("worker-1");
        expect(drawerShown()).toBe(false);
      } finally {
        cleanup();
        act(() => environments.setState({ environments: before }));
        leaf?.dispose();
      }
    },
  );

  test("resolves the active tab through the active pane of the selected environment", () => {
    // The memo walks every leaf, picks the *active* pane, then that pane's
    // active tab: a pane-b tab must not be handed to the button.
    seedPaneLayout([CLAUDE_TAB], "claude-tab", "pane-a");
    const { rerender } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    expect(screen.getByTestId("agent-info-button").getAttribute("data-active-tab-id")).toBe(
      "claude-tab",
    );
    expect(screen.getByTestId("agent-info-button").getAttribute("data-active-tab-type")).toBe(
      "agent-native",
    );

    act(() => {
      seedPaneLayout([CLAUDE_TAB], "claude-tab", "pane-b");
    });
    rerender(<AppShell>Workspace</AppShell>);
    expect(screen.getByTestId("agent-info-button").getAttribute("data-active-tab-id")).toBe(
      "other-tab",
    );
  });

  test("does not re-render for a pane-layout change in another environment", () => {
    isMobile = false;
    seedPaneLayout([CLAUDE_TAB], "claude-tab");
    const otherLayout = (activeTabId: string) => ({
      root: {
        kind: "leaf",
        id: "other-pane",
        tabs: [
          { id: "other-a", type: "plain" },
          { id: "other-b", type: "plain" },
        ],
        activeTabId,
      },
      activePaneId: "other-pane",
      containerId: "container-2",
    });
    const setOtherLayout = (activeTabId: string) =>
      appCommandStore(paneLayoutStore).setState((state) => {
        const environments = new Map(state.environments);
        environments.set("environment-2", otherLayout(activeTabId) as never);
        return { environments };
      });
    act(() => setOtherLayout("other-a"));
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    const button = screen.getByTestId("agent-info-button");
    expect(button.getAttribute("data-active-tab-id")).toBe("claude-tab");

    const before = agentInfoRendered.mock.calls.length;
    act(() => setOtherLayout("other-b"));
    act(() => setOtherLayout("other-a"));
    expect(agentInfoRendered.mock.calls.length).toBe(before);

    // The selected environment's own change still reaches the button.
    act(() => seedPaneLayout([CLAUDE_TAB], "claude-tab", "pane-b"));
    expect(agentInfoRendered.mock.calls.length).toBeGreaterThan(before);
    expect(button.getAttribute("data-active-tab-id")).toBe("other-tab");
  });

  test.each([
    [
      "no environment is selected",
      () => {
        selectedEnvironmentId = null;
        seedPaneLayout([CLAUDE_TAB], "claude-tab");
      },
    ],
    [
      "the environment has no pane state",
      () => {
        appCommandStore(paneLayoutStore).setState({
          environments: new Map(),
          activeEnvironmentId: null,
        } as never);
      },
    ],
    [
      "the active pane has no active tab",
      () => {
        seedPaneLayout([CLAUDE_TAB], null);
      },
    ],
    [
      "the active tab id matches nothing in the pane",
      () => {
        seedPaneLayout([CLAUDE_TAB], "missing-tab");
      },
    ],
  ])("hands the button no tab when %s", (_label, seed) => {
    seed();
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    expect(screen.getByTestId("agent-info-button").getAttribute("data-active-tab-id")).toBe("none");
  });

  test("falls back to the product title when selection records are unavailable", () => {
    selectedProjectId = "missing-project";
    selectedEnvironmentId = "missing-environment";
    renderInAppCommandScope(<AppShell />);

    expect(screen.getByRole("button", { name: "Orkestrator AI", hidden: true })).toBeTruthy();
    expect(document.title).toBe("Orkestrator AI");
  });

  test("keeps its content mounted when the layout crosses the mobile breakpoint", () => {
    let mounts = 0;
    function Counter() {
      const [count, setCount] = useState(0);
      useEffect(() => {
        mounts += 1;
      }, []);
      return <button onClick={() => setCount(count + 1)}>Count {count}</button>;
    }
    isMobile = false;
    const { rerender } = renderInAppCommandScope(
      <AppShell>
        <Counter />
      </AppShell>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Count 0" }));
    screen.getByRole("button", { name: "Count 1" }).focus();

    isMobile = true;
    rerender(
      <AppShell>
        <Counter />
      </AppShell>,
    );
    expect(screen.getByRole("main").contains(screen.getByText("Count 1"))).toBe(true);
    // The move between layouts keeps what the user was typing into focused.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Count 1" }));
    expect(screen.queryByRole("dialog", { name: "Projects and environments" }) === null).toBe(true);

    isMobile = false;
    rerender(
      <AppShell>
        <Counter />
      </AppShell>,
    );
    expect(screen.queryByRole("button", { name: "Open projects and environments" }) === null).toBe(
      true,
    );
    expect(screen.getByRole("main").contains(screen.getByText("Count 1"))).toBe(true);
    expect(mounts).toBe(1);
  });

  test("pins every overflow-hidden layout root between the window and the workspace", () => {
    /** `element` and its ancestors that carry the scroll pin, innermost first. */
    const pinnedChain = (element: Element) => {
      const chain: Element[] = [];
      for (let node: Element | null = element; node; node = node.parentElement) {
        if (node.hasAttribute(PINNED_SCROLL_ATTRIBUTE)) chain.push(node);
      }
      return chain;
    };

    isMobile = false;
    const desktop = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    const desktopMain = screen.getByRole("main");
    expect(desktopMain.contains(screen.getByText("Workspace"))).toBe(true);
    expect(pinnedChain(desktopMain)).toEqual([
      desktopMain,
      screen.getByTestId("resizable-panel-group"),
      desktop.container.firstElementChild!,
    ]);
    cleanup();

    isMobile = true;
    const mobile = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    // The phone's first load opens the drawer, which hides the rest from the a11y tree.
    const mobileMain = screen.getByRole("main", { hidden: true });
    expect(mobileMain.contains(screen.getByText("Workspace"))).toBe(true);
    const chain = pinnedChain(mobileMain);
    expect(chain).toHaveLength(3);
    expect(chain[0]).toBe(mobileMain);
    expect(chain[2]).toBe(mobile.container.firstElementChild!);
  });

  test("opens the mobile drawer only on a phone-sized first load", () => {
    renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    expect(screen.getByRole("dialog", { name: "Projects and environments" })).toBeTruthy();
    cleanup();

    isMobile = false;
    const { rerender } = renderInAppCommandScope(<AppShell>Workspace</AppShell>);
    isMobile = true;
    rerender(<AppShell>Workspace</AppShell>);
    expect(screen.queryByRole("dialog", { name: "Projects and environments" }) === null).toBe(true);
    const trigger = screen.getByRole("button", { name: "Open projects and environments" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Projects and environments" })).toBeTruthy();
  });
});
