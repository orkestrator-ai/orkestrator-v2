import { beginTabLaunch, resetTabLaunches } from "@/lib/tab-launch";
import { tabLaunchStore } from "@/stores/tabLaunchStore";
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { countTabsTowardLimit } from "@orkestrator/protocol/pane-layout";

import { useEffect, useRef, type ReactNode } from "react";

import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";

import { MAX_TABS, TerminalProvider, useTerminalContext } from "@/contexts";

import { claudeOptionsStore } from "@/stores/claudeOptionsStore";

import { configStore } from "@/stores/configStore";

import { environmentStore } from "@/stores/environmentStore";

import { getAllLeaves, paneLayoutStore } from "@/stores/paneLayoutStore";

import { nativeComposeStore } from "@/stores/nativeComposeStore";

import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { filesPanelStore } from "@/stores/filesPanelStore";

import {
  armWindowStartupAgentActivation,
  hasWindowStartupAgentActivation,
  readStoredPaneSelection,
} from "@/lib/pane-selection-storage";

import { startPaneLayoutPersistence } from "@/lib/pane-layout-persistence";

import { createSessionKey, terminalSessionStore } from "@/stores/terminalSessionStore";

import {
  LEGACY_PANE_LAYOUT_VERSION,
  PANE_LAYOUT_VERSION,
  type PaneNode,
  type PersistedPaneLayout,
  type TabInfo,
} from "@/types/paneLayout";

import type { EnsureEnvironmentSetupResult, EnvironmentSetupSession, Session } from "@/types";

import type { CollisionDetection } from "@dnd-kit/core";

import * as realBackend from "@/lib/backend";

import * as realSetupCommands from "@/lib/setup-commands";

import * as realDndKitCore from "@dnd-kit/core";

import { buildPipelineFixture } from "@/test/build-pipeline-fixture";

import { mockToastError } from "../../../../../tests/mocks/sonner";

import * as realNativeEvents from "@/lib/native/events";

import { listen, NATIVE_EVENT_STREAM_CONNECTED_EVENT } from "@/lib/native/events";

import { MessageMarkdown } from "@/components/chat/MessageMarkdown";
import { appCommandStore } from "@/test/app-command-store";
import { resetMultiReviewPersistenceForTests } from "@/lib/multi-review-persistence";
import { clearPrefetchedPaneLayouts } from "@/lib/pane-layout-prefetch";
import { appCommandScope } from "@/lib/node-scope-slots";
import { LAST_TAB_INDEX } from "@/lib/keyboard-shortcuts";

const LEGACY_SELECTION_STORAGE_KEY = "orkestrator.pane-selection.v1";

// Mirrors the production constants in TerminalContainer.tsx. They are module
// private there, so the tests keep their own copy rather than widening the
// component's public surface for a test.
const SETUP_SESSION_BIND_RETRY_DELAY_MS = 250;

const MAX_SETUP_SESSION_BIND_ATTEMPTS = 3;

type SwallowedTimer = { handle: number; delay: number; fire: () => void };

/**
 * Deterministic timer control for the setup-session bind retries.
 *
 * `swallowDelays` names the exact delays this probe takes ownership of: those
 * timers are recorded and handed back for the test to fire explicitly, and are
 * never armed for real. Every other `setTimeout` — React's, happy-dom's,
 * `waitFor`'s — passes straight through, so the probe never asserts on, or
 * interferes with, timers it does not own.
 */
function installTimerProbe(swallowDelays: number[] = []) {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const swallow = new Set(swallowDelays);
  const delays: number[] = [];
  const swallowed: SwallowedTimer[] = [];
  const cleared: unknown[] = [];
  let nextHandle = 900_001;

  globalThis.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
    const scheduledDelay = typeof delay === "number" ? delay : 0;
    delays.push(scheduledDelay);
    if (swallow.has(scheduledDelay)) {
      const handle = nextHandle;
      nextHandle += 1;
      swallowed.push({
        handle,
        delay: scheduledDelay,
        fire: () => {
          if (typeof callback === "function") callback();
        },
      });
      return handle;
    }
    return Reflect.apply(originalSetTimeout, globalThis, [callback, delay, ...args]) as never;
  }) as unknown as typeof globalThis.setTimeout;

  globalThis.clearTimeout = ((handle: unknown) => {
    cleared.push(handle);
    if (swallowed.some((timer) => timer.handle === handle)) return;
    Reflect.apply(originalClearTimeout, globalThis, [handle]);
  }) as typeof globalThis.clearTimeout;

  return {
    /** Every delay passed to `setTimeout` while the probe was installed. */
    delays,
    /** Only the timers whose delay the probe was asked to own. */
    swallowed,
    cleared,
    restore() {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    },
  };
}

function writeStoredPaneSelection(
  environmentId: string,
  selection: { activePaneId: string; activeTabIds: Record<string, string> },
): void {
  localStorage.setItem(
    LEGACY_SELECTION_STORAGE_KEY,
    JSON.stringify({
      version: 1,
      entries: [{ environmentId, ...selection }],
    }),
  );
}

const realBackendSnapshot = { ...realBackend };

const realSetupCommandsSnapshot = { ...realSetupCommands };

const realDndKitCoreSnapshot = { ...realDndKitCore };

// `@/lib/native/events` is mocked once in tests/setup.ts and shared with every
// other suite. Snapshot it here so `afterAll` can put the module back, and
// remember the default `listen` behaviour that setup.ts installed so the
// `listenMock.mockReset()` in `beforeEach` cannot leak an implementation-less
// mock into a file that runs after this one.
const realNativeEventsSnapshot = { ...realNativeEvents };

const originalOrkestrator = window.orkestrator;

const listenMock = listen as ReturnType<typeof mock>;

const defaultListenImplementation = () => Promise.resolve(() => {});

type DndContextHarnessProps = {
  children: ReactNode;
  collisionDetection: (args: never) => Array<{ id: string }>;
  onDragStart: (event: { active: { id: string } }) => void;
  onDragOver: (event: { over: { id: string } | null }) => void;
  onDragEnd: (event: { active: { id: string }; over: { id: string } | null }) => void;
};

const pointerWithinMock = mock<CollisionDetection>((_args) => []);

const rectIntersectionMock = mock<CollisionDetection>((_args) => []);

const closestCenterMock = mock<CollisionDetection>((_args) => []);

mock.module("@dnd-kit/core", () => ({
  ...realDndKitCoreSnapshot,
  DndContext: (props: DndContextHarnessProps) => {
    return <>{props.children}</>;
  },
  pointerWithin: pointerWithinMock,
  rectIntersection: rectIntersectionMock,
  closestCenter: closestCenterMock,
}));

const markSetupScriptsCompleteMock = mock(() => {});

const getSetupCommandsMock = mock(async (): Promise<string[] | null> => null);

const ensureEnvironmentSetupMock = mock(
  async (environmentId: string): Promise<EnsureEnvironmentSetupResult> => {
    const environment = appCommandStore(environmentStore)
      .getState()
      .getEnvironmentById(environmentId)!;
    return {
      setupStarted: false,
      environment: {
        ...environment,
        setupScriptsComplete: true,
      },
    };
  },
);

const runEnvironmentSetupMock = mock(async (environmentId: string) => ({
  ...appCommandStore(environmentStore).getState().getEnvironmentById(environmentId)!,
  setupScriptsComplete: true,
}));

const getEnvironmentSetupSessionMock = mock(
  async (_environmentId: string): Promise<EnvironmentSetupSession | null> => null,
);

const awaitEnvironmentSetupSessionMock = mock(
  async (environmentId: string): Promise<EnvironmentSetupSession | null> =>
    getEnvironmentSetupSessionMock(environmentId),
);

const getSessionsByEnvironmentMock = mock(async (_environmentId: string): Promise<Session[]> => []);

const loadSessionBufferMock = mock(async (_sessionId: string): Promise<string | null> => null);

const getTerminalOutputSnapshotMock = mock(async (_sessionId: string) => ({
  mode: "full" as const,
  output: "",
  revision: 0,
  generation: 1,
  truncated: false,
}));

const acknowledgeStartupAgentSessionMock = mock(async (environmentId: string) => ({
  ...appCommandStore(environmentStore).getState().getEnvironmentById(environmentId)!,
  startupAgentSession: undefined,
}));

const savePaneLayoutMock = mock(
  async (
    environmentId: string,
    layout: Parameters<typeof realBackend.savePaneLayout>[1],
    _expectedRevision: number,
  ): Promise<PersistedPaneLayout> => ({
    ...layout,
    environmentId,
    updatedAt: "2026-01-01T00:00:00.000Z",
    revision: 1,
  }),
);

const getPaneLayoutMock = mock(
  async (_environmentId: string): Promise<PersistedPaneLayout | null> => null,
);

const deletePaneLayoutMock = mock(async (_environmentId: string, _expectedRevision?: number) => {});
const teardownTabMock = mock<typeof realBackend.teardownTab>(async () => ({ completed: true }));
const listMultiReviewWorkflowsMock = mock<typeof realBackend.listMultiReviewWorkflows>(
  async () => [],
);
const getMultiReviewWorkflowMock = mock<typeof realBackend.getMultiReviewWorkflow>(
  async () => null,
);

const writeContainerFileMock = mock(
  async (_containerId: string, filePath: string, _base64Data: string) => `/workspace/${filePath}`,
);

const writeLocalFileMock = mock(
  async (worktreePath: string, filePath: string, _base64Data: string) =>
    `${worktreePath}/${filePath}`,
);

const writeInitialPromptAttachmentsMock = mock(
  async (
    environmentId: string,
    attachments: Parameters<typeof realBackend.writeInitialPromptAttachments>[1],
  ) => {
    const environment = appCommandStore(environmentStore)
      .getState()
      .getEnvironmentById(environmentId);
    if (!environment) throw new Error(`Environment not found: ${environmentId}`);
    const usedNames = new Set<string>();
    return Promise.all(
      attachments.map(async (attachment) => {
        const sanitized = attachment.name.replace(/[^a-zA-Z0-9._-]/g, "-");
        const dot = sanitized.lastIndexOf(".");
        const stem = dot > 0 ? sanitized.slice(0, dot) : sanitized;
        const extension = dot > 0 ? sanitized.slice(dot) : "";
        let name = sanitized;
        let suffix = 2;
        while (usedNames.has(name.toLowerCase())) {
          name = `${stem}-${suffix}${extension}`;
          suffix += 1;
        }
        usedNames.add(name.toLowerCase());
        const relativePath = `.orkestrator/initial-prompt/${name}`;
        const savedPath =
          environment.environmentType === "local"
            ? await writeLocalFileMock(
                environment.worktreePath!,
                relativePath,
                attachment.base64Data,
              )
            : await writeContainerFileMock(
                environment.containerId!,
                relativePath,
                attachment.base64Data,
              );
        return { name, path: savedPath };
      }),
    );
  },
);

const publishSetupTab = (
  environmentId = "env-hidden",
  containerId: string | null = "container-hidden",
) =>
  getPaneLayoutMock.mockResolvedValue({
    version: PANE_LAYOUT_VERSION,
    environmentId,
    containerId,
    activePaneId: "default",
    root: {
      kind: "leaf",
      id: "default",
      tabs: [{ id: "default", type: "plain", isSetupTab: true }],
      activeTabId: "default",
    },
    updatedAt: "2026-01-01T00:00:00.000Z",
    revision: 1,
  } as PersistedPaneLayout);

const seedContainerSetupCommands = (environmentId = "env-hidden") => {
  appCommandStore(environmentStore).getState().updateEnvironment(environmentId, {
    setupPhase: "running",
  });
};

const seedUnboundSetupTabFor = (environmentId: string, containerId: string) => {
  appCommandStore(paneLayoutStore).setState((state) => ({
    environments: new Map(state.environments).set(environmentId, {
      root: {
        kind: "leaf",
        id: "default",
        tabs: [{ id: "default", type: "plain" as const, isSetupTab: true }],
        activeTabId: "default",
      },
      activePaneId: "default",
      containerId,
    }),
  }));
};

const seedUnboundSetupTab = () => {
  seedUnboundSetupTabFor("env-hidden", "container-hidden");
};

mock.module("@/lib/setup-commands", () => ({
  ...realSetupCommandsSnapshot,
  shouldAutoResolveSetupCommands: ({
    isLocalEnvironment,
    isLocalEnvironmentReady,
    setupCommandsResolved,
    hasPendingCommands,
  }: {
    isLocalEnvironment: boolean;
    isLocalEnvironmentReady: boolean;
    setupCommandsResolved: boolean;
    hasPendingCommands: boolean;
  }) =>
    isLocalEnvironment && isLocalEnvironmentReady && !setupCommandsResolved && !hasPendingCommands,
  markSetupScriptsComplete: markSetupScriptsCompleteMock,
}));

const launchOwner = { installationId: "owner", namespace: "ns" };
const startTabLaunch = mock(async ({ tabId }: { tabId: string }) => ({
  ...launchOwner,
  operation: { state: "succeeded", actions: [], tabId },
}));
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  tabActions: () => ({
    get_tab_action: async () => ({ ...launchOwner, operation: null }),
    list_tab_actions: async () => ({ installationId: "owner", operations: [] }),
    start_tab_launch: startTabLaunch,
  }),
  getSetupCommands: getSetupCommandsMock,
  ensureEnvironmentSetup: ensureEnvironmentSetupMock,
  runEnvironmentSetup: runEnvironmentSetupMock,
  getEnvironmentSetupSession: getEnvironmentSetupSessionMock,
  awaitEnvironmentSetupSession: awaitEnvironmentSetupSessionMock,
  getSessionsByEnvironment: getSessionsByEnvironmentMock,
  loadSessionBuffer: loadSessionBufferMock,
  getTerminalOutputSnapshot: getTerminalOutputSnapshotMock,
  acknowledgeStartupAgentSession: acknowledgeStartupAgentSessionMock,
  savePaneLayout: savePaneLayoutMock,
  getPaneLayout: getPaneLayoutMock,
  getBuildPipelineConditional: mock(async () => null),
  getBuildPipelineControl: mock(async () => null),
  getBuildPipelineLive: mock(async () => null),
  deletePaneLayout: deletePaneLayoutMock,
  teardownTab: teardownTabMock,
  listMultiReviewWorkflows: listMultiReviewWorkflowsMock,
  getMultiReviewWorkflow: getMultiReviewWorkflowMock,
  writeContainerFile: writeContainerFileMock,
  writeLocalFile: writeLocalFileMock,
  writeInitialPromptAttachments: writeInitialPromptAttachmentsMock,
}));

mock.module("@/components/pane-layout", () => ({
  PaneTree: ({ isActive }: { isActive: boolean }) => (
    <output data-testid="pane-tree-active">{String(isActive)}</output>
  ),
}));

mock.module("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  ContextMenuItem: ({
    children,
    disabled,
    onClick,
  }: {
    children: ReactNode;
    disabled?: boolean;
    onClick?: () => void;
  }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
}));

mock.module("./TerminalPortalHost", () => ({
  TerminalPortalHost: () => null,
}));

mock.module("./InitializationLogs", () => ({
  InitializationLogs: ({ containerId }: { containerId: string }) => (
    <div data-testid="initialization-logs">{containerId}</div>
  ),
}));

const { TerminalContainer } = await import("./TerminalContainer");
// The failed-setup overlay is a lazy chunk. Load it here, so that the setup
// recovery cases wait for a render and not for a first module load, which on a
// starved host outlasts Testing Library's one second (flaky case 10829).
await import("@/components/setup/SetupPendingOverlay");

describe("TerminalContainer", () => {
  afterAll(() => {
    window.orkestrator = originalOrkestrator;
    mock.module("@/lib/setup-commands", () => realSetupCommandsSnapshot);
    mock.module("@/lib/backend", () => realBackendSnapshot);
    mock.module("@dnd-kit/core", () => realDndKitCoreSnapshot);
    listenMock.mockReset();
    listenMock.mockImplementation(defaultListenImplementation);
    mock.module("@/lib/native/events", () => realNativeEventsSnapshot);
  });

  beforeEach(() => {
    cleanup();
    // Each test starts with no remembered workflow-list read and no prefetch.
    resetMultiReviewPersistenceForTests();
    clearPrefetchedPaneLayouts(appCommandScope());
    window.orkestrator = originalOrkestrator;
    pointerWithinMock.mockReset();
    pointerWithinMock.mockReturnValue([]);
    rectIntersectionMock.mockReset();
    rectIntersectionMock.mockReturnValue([]);
    closestCenterMock.mockReset();
    closestCenterMock.mockReturnValue([]);
    listenMock.mockReset();
    listenMock.mockResolvedValue(() => undefined);

    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-visible",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [{ id: "visible-tab", type: "plain" }],
              activeTabId: "visible-tab",
            },
            activePaneId: "default",
            containerId: "container-visible",
          },
        ],
      ]),
      hydration: new Map(),
      activeEnvironmentId: "env-visible",
    });

    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-visible",
          projectId: "project-1",
          name: "visible",
          branch: "main",
          containerId: "container-visible",
          status: "running",
          prUrl: null,
          prState: null,
          hasMergeConflicts: null,
          createdAt: "2024-01-01T00:00:00.000Z",
          networkAccessMode: "restricted",
          order: 0,
          environmentType: "containerized",
          setupPhase: "ready",
        },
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
          order: 1,
          environmentType: "containerized",
          setupPhase: "ready",
        },
      ],
      isLoading: false,
      error: null,
      deletingEnvironments: new Set(),
    });
    appCommandStore(terminalSessionStore).setState({
      sessions: new Map(),
      composeDraftText: new Map(),
      composeDraftImages: new Map(),
    });
    appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(),
      buildEnvironmentIds: new Set(),
    });

    markSetupScriptsCompleteMock.mockClear();
    getSetupCommandsMock.mockReset();
    getSetupCommandsMock.mockResolvedValue(null);
    ensureEnvironmentSetupMock.mockReset();
    ensureEnvironmentSetupMock.mockImplementation(async (environmentId: string) => {
      const environment = appCommandStore(environmentStore)
        .getState()
        .getEnvironmentById(environmentId)!;
      return {
        setupStarted: false,
        environment: {
          ...environment,
          setupScriptsComplete: true,
        },
      };
    });
    runEnvironmentSetupMock.mockReset();
    runEnvironmentSetupMock.mockImplementation(async (environmentId: string) => ({
      ...appCommandStore(environmentStore).getState().getEnvironmentById(environmentId)!,
      setupScriptsComplete: true,
    }));
    getEnvironmentSetupSessionMock.mockReset();
    getEnvironmentSetupSessionMock.mockResolvedValue(null);
    awaitEnvironmentSetupSessionMock.mockClear();
    getSessionsByEnvironmentMock.mockReset();
    getSessionsByEnvironmentMock.mockResolvedValue([]);
    loadSessionBufferMock.mockReset();
    loadSessionBufferMock.mockResolvedValue(null);
    getTerminalOutputSnapshotMock.mockReset();
    getTerminalOutputSnapshotMock.mockResolvedValue({
      mode: "full",
      output: "",
      revision: 0,
      generation: 1,
      truncated: false,
    });
    acknowledgeStartupAgentSessionMock.mockReset();
    acknowledgeStartupAgentSessionMock.mockImplementation(async (environmentId: string) => ({
      ...appCommandStore(environmentStore).getState().getEnvironmentById(environmentId)!,
      startupAgentSession: undefined,
    }));
    savePaneLayoutMock.mockClear();
    getPaneLayoutMock.mockReset();
    getPaneLayoutMock.mockResolvedValue(null);
    listMultiReviewWorkflowsMock.mockReset();
    listMultiReviewWorkflowsMock.mockResolvedValue([]);
    getMultiReviewWorkflowMock.mockReset();
    getMultiReviewWorkflowMock.mockResolvedValue(null);
    appCommandStore(multiReviewStore).setState({ workflows: new Map() });
    deletePaneLayoutMock.mockReset();
    deletePaneLayoutMock.mockResolvedValue(undefined);
    teardownTabMock.mockReset();
    teardownTabMock.mockResolvedValue({ completed: true });
    localStorage.clear();
    writeContainerFileMock.mockReset();
    writeLocalFileMock.mockReset();
    writeInitialPromptAttachmentsMock.mockClear();
    writeContainerFileMock.mockImplementation(
      async (_containerId: string, filePath: string) => `/workspace/${filePath}`,
    );
    writeLocalFileMock.mockImplementation(
      async (worktreePath: string, filePath: string) => `${worktreePath}/${filePath}`,
    );

    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            platforms: {
              ...state.config.global.agentSettings?.platforms,
              opencode: { mode: "terminal" },
              claude: { mode: "terminal", claudeNativeBackend: "sdk" },
              codex: { mode: "native" },
            },
          },
        },
        repositories: {},
      },
    }));

    appCommandStore(claudeOptionsStore).setState({
      options: {},
    });
  });

  /**
   * Restores a layout holding a single backend-managed setup tab (no
   * `initialCommands`, so `PersistentTerminal` treats it as attach-only).
   */
  const restoreBackendSetupTabLayout = (
    environmentOverrides: Record<string, unknown> = {},
    extraTabs: Array<Record<string, unknown>> = [],
  ) => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: null,
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [{ id: "default", type: "plain", isSetupTab: true }, ...extraTabs],
        activeTabId: "default",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((environment) =>
        environment.id === "env-hidden"
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupScriptsComplete: true,
              ...environmentOverrides,
            }
          : environment,
      ),
    }));

    return renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );
  };

  const setupTabIds = () =>
    appCommandStore(paneLayoutStore)
      .getState()
      .getAllTabs("env-hidden")
      .filter((tab) => tab.isSetupTab)
      .map((tab) => tab.id);

  /**
   * Put "env-hidden" in the state a mobile reload leaves behind: setup already
   * finished, the durable launch intent still set, a setup-only persisted layout,
   * and no transient options store to fall back on.
   */
  function setupDurableLaunchEnvironment(overrides: Record<string, unknown> = {}): void {
    const settings = overrides.agentSettings as
      | {
          defaultAgent?: "claude" | "codex" | "opencode" | "grok" | "cursor" | "pi";
          platforms?: Record<string, { mode?: "terminal" | "native" }>;
        }
      | undefined;
    const agent = settings?.defaultAgent ?? "codex";
    const mode = settings?.platforms?.[agent]?.mode ?? "native";
    const startupTab =
      mode === "native"
        ? {
            id: "startup-agent",
            type: "agent-native",
            nativeAgentData: {
              platform: agent,
              environmentId: "env-hidden",
              containerId: "container-hidden",
              isLocal: false,
            },
          }
        : { id: "startup-agent", type: agent };
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-hidden",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "default", type: "plain", isSetupTab: true },
                ...(overrides.pendingAgentLaunch === false ? [] : [startupTab]),
              ],
              activeTabId: "default",
            },
            activePaneId: "default",
            containerId: "container-hidden",
          },
        ],
      ]),
      hydration: new Map([["env-hidden", "done"]]),
      activeEnvironmentId: null,
    } as never);
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((environment) =>
        environment.id === "env-hidden"
          ? {
              ...environment,
              setupPhase: "ready",
              setupScriptsComplete: true,
              pendingAgentLaunch: true,
              initialPrompt: "Recover after mobile reload",
              initialAgentModel: "gpt-5.6-sol",
              initialReasoningEffort: "high",
              ...overrides,
            }
          : environment,
      ),
    }));
    appCommandStore(claudeOptionsStore).setState({ options: {} });
  }

  const renderHiddenTerminal = () =>
    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

  /**
   * Wait for the backend-published startup tab. One-shot launch options belong
   * to the backend session and must never be reconstructed by the renderer.
   */
  const waitForDurableAgentTab = async (type = "agent-native") => {
    let tabId: string | undefined;
    await waitFor(() => {
      const agentTab = appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .find((tab) => tab.type === type);
      expect(agentTab?.id).toBe("startup-agent");
      expect(agentTab?.initialAgentModel).toBeUndefined();
      expect(agentTab?.initialReasoningEffort).toBeUndefined();
      tabId = agentTab?.id;
    });
    return tabId!;
  };

  // Shared fixture for the setup -> startup-agent focus handoff: a local
  // environment whose backend-published agent tab already exists while the
  // setup terminal is still the surface the renderer keeps selected.
  function seedStartupFocusHandoffConfig(): void {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
        },
        repositories: {},
      },
    }));
  }

  function startupAgentTabFixture(environmentId: string) {
    return {
      id: "startup-agent",
      type: "agent-native",
      nativeAgentData: {
        platform: "codex",
        environmentId,
        isLocal: true,
      },
    };
  }

  function seedStartupFocusHandoffEnvironment(
    environmentId: string,
    options: { setupReady: boolean },
  ): void {
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((environment) =>
        environment.id === environmentId
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: `/tmp/${environmentId}-worktree`,
              setupPhase: options.setupReady ? "ready" : "running",
              setupScriptsComplete: options.setupReady,
              agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
              pendingAgentLaunch: true,
              startupAgentSession: {
                tabId: "startup-agent",
                agent: "codex",
                style: "native",
                status: "starting",
              },
            }
          : environment,
      ),
    }));
  }

  test.each(["starting", "error"] as const)(
    "does not project or clear a backend-owned %s startup session",
    async (status) => {
      setupDurableLaunchEnvironment({
        agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
        pendingAgentLaunch: true,
        startupAgentSession: {
          tabId: "startup-agent",
          agent: "codex",
          style: "native",
          status,
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          ...(status === "error" ? { error: "Agent launch failed; the backend will retry." } : {}),
        },
      });

      renderHiddenTerminal();

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

      expect(
        appCommandStore(paneLayoutStore)
          .getState()
          .getAllTabs("env-hidden")
          .some((tab) => tab.id === "startup-agent"),
      ).toBe(true);
      expect(acknowledgeStartupAgentSessionMock).not.toHaveBeenCalled();
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-hidden")
          ?.pendingAgentLaunch,
      ).toBe(true);
    },
  );

  test.each([
    {
      label: "Claude native",
      overrides: {
        agentSettings: { defaultAgent: "claude", platforms: { claude: { mode: "native" } } },
      },
      expectedType: "agent-native",
      model: "claude-fable-5[1m]",
    },
    {
      label: "OpenCode native",
      overrides: {
        agentSettings: { defaultAgent: "opencode", platforms: { opencode: { mode: "native" } } },
      },
      expectedType: "agent-native",
      model: "provider/review-model",
    },
    {
      label: "Claude terminal",
      overrides: {
        agentSettings: { defaultAgent: "claude", platforms: { claude: { mode: "terminal" } } },
      },
      expectedType: "claude",
      model: "sonnet",
    },
  ])(
    "renders the backend-published $label tab without renderer-owned launch options",
    async ({ overrides, expectedType, model }) => {
      setupDurableLaunchEnvironment({
        ...overrides,
        initialAgentModel: model,
        initialReasoningEffort: "high",
      });
      renderHiddenTerminal();

      await waitFor(() => {
        const agentTab = appCommandStore(paneLayoutStore)
          .getState()
          .getAllTabs("env-hidden")
          .find((tab) => tab.type === expectedType);
        expect(agentTab?.id).toBe("startup-agent");
        expect(agentTab?.initialAgentModel).toBeUndefined();
        expect(agentTab?.initialReasoningEffort).toBeUndefined();
      });
      expect(model).toBeTruthy();
      expect(savePaneLayoutMock).not.toHaveBeenCalled();
    },
  );

  test.each([
    { outcome: "empty", read: () => Promise.resolve(null) },
    { outcome: "rejected", read: () => Promise.reject(new Error("backend unavailable")) },
  ])(
    "a tab opened before an $outcome first hydration keeps its place and takes the container id",
    async ({ read }) => {
      // Without the id the backend refuses every save of this layout as stale.
      getPaneLayoutMock.mockImplementation(read);
      appCommandStore(paneLayoutStore).getState().setActiveEnvironment("env-hidden");
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab(
          "default",
          { id: "opened-early", type: "file", fileData: { filePath: "notes.md" } } as TabInfo,
          "env-hidden",
        );
      expect(
        appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")?.containerId,
      ).toBeNull();

      renderHiddenTerminal();

      await waitFor(() =>
        expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe(
          "done",
        ),
      );
      const pane = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(pane?.containerId).toBe("container-hidden");
      expect(pane?.root.kind === "leaf" ? pane.root.tabs.map((tab) => tab.id) : []).toContain(
        "opened-early",
      );
    },
  );

  test.each([null, new Error("backend unavailable")] as const)(
    "registers the pane environment after a %s first hydration so a later snapshot can apply",
    async (firstResult) => {
      if (firstResult instanceof Error) {
        getPaneLayoutMock.mockRejectedValue(firstResult);
      } else {
        getPaneLayoutMock.mockResolvedValue(firstResult);
      }
      appCommandStore(environmentStore).setState((state) => ({
        ...state,
        environments: state.environments.map((environment) =>
          environment.id === "env-hidden"
            ? {
                ...environment,
                agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
                setupScriptsComplete: true,
                pendingAgentLaunch: true,
              }
            : environment,
        ),
      }));

      renderHiddenTerminal();

      await waitFor(() => {
        expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe(
          "done",
        );
        expect(appCommandStore(paneLayoutStore).getState().environments.has("env-hidden")).toBe(
          true,
        );
      });

      act(() => {
        appCommandStore(paneLayoutStore)
          .getState()
          .applyAuthoritativeLayout("env-hidden", {
            containerId: "container-hidden",
            activePaneId: "default",
            backendRevision: 2,
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "default", type: "plain", isSetupTab: true },
                {
                  id: "startup-agent",
                  type: "agent-native",
                  nativeAgentData: {
                    platform: "codex",
                    environmentId: "env-hidden",
                    containerId: "container-hidden",
                    sessionId: "late-session",
                  },
                },
              ],
              activeTabId: "startup-agent",
            },
          });
      });

      const startupTab = appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .find((tab) => tab.id === "startup-agent");
      expect(startupTab).toMatchObject({
        type: "agent-native",
        nativeAgentData: { sessionId: "late-session" },
      });
    },
  );

  test("initializes a hidden environment without changing the active pane-layout environment", async () => {
    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const envHidden = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(envHidden).toBeDefined();
      expect(envHidden?.containerId).toBe("container-hidden");
      expect(envHidden?.root.kind).toBe("leaf");
      if (envHidden?.root.kind === "leaf") {
        expect(envHidden.root.tabs).toHaveLength(1);
        expect(envHidden.root.activeTabId).toBe("default");
      }
    });

    expect(appCommandStore(paneLayoutStore).getState().activeEnvironmentId).toBe("env-visible");
  });

  test("restores a backend pane layout before default tab seeding", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [{ id: "restored-tab", type: "plain", displayTitle: "Restored" }],
        activeTabId: "restored-tab",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const restored = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
      expect(restored?.activePaneId).toBe("restored-pane");
      expect(restored?.root).toMatchObject({
        kind: "leaf",
        tabs: [{ id: "restored-tab", displayTitle: "Restored" }],
      });
    });
    expect(getPaneLayoutMock).toHaveBeenCalledWith("env-hidden");
  });

  test.each([false, true])(
    "restores a review launched after the workflow list snapshot (read failure: %s)",
    async (readFails) => {
      const timestamp = "2026-01-01T00:00:00.000Z";
      const entry = {
        version: 1,
        id: "late-review",
        environmentId: "env-hidden",
        revision: 1,
        updatedAt: timestamp,
        snapshot: {
          version: 1,
          controller: "backend",
          id: "late-review",
          backendRevision: 1,
          environmentId: "env-hidden",
          projectId: "project-1",
          targetBranch: "main",
          phase: "cancelled",
          reviewers: [{ id: "reviewer", agent: "codex", model: "default", status: "cancelled" }],
          addressFindingsModel: { agent: "codex", model: "default" },
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      };
      if (readFails)
        getMultiReviewWorkflowMock.mockRejectedValue(new Error("temporarily unavailable"));
      else getMultiReviewWorkflowMock.mockResolvedValue(entry);
      getPaneLayoutMock.mockResolvedValue({
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-hidden",
        containerId: "container-hidden",
        revision: 1,
        updatedAt: timestamp,
        activePaneId: "review-pane",
        root: {
          kind: "leaf",
          id: "review-pane",
          activeTabId: "multi-review:late-review",
          tabs: [
            {
              id: "multi-review:late-review",
              type: "multi-review",
              multiReviewTabData: {
                workflowId: "late-review",
                environmentId: "env-hidden",
                isLocal: false,
              },
            },
          ],
        },
      });
      renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId="container-hidden"
            isContainerRunning
            isActive={false}
          />
        </TerminalProvider>,
      );
      await waitFor(() => {
        expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe(
          "done",
        );
        expect(
          appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")?.root,
        ).toMatchObject({
          activeTabId: "multi-review:late-review",
          tabs: [{ id: "multi-review:late-review" }],
        });
      });
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toHaveLength(1);
      expect(getMultiReviewWorkflowMock).toHaveBeenCalledWith("late-review");
      expect(deletePaneLayoutMock).not.toHaveBeenCalled();
    },
  );

  test("discards restored panes when the container stops, so the caller must not pass daemon state", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [
          { id: "restored-tab", type: "plain", displayTitle: "Restored" },
          { id: "second-tab", type: "plain", displayTitle: "Second" },
        ],
        activeTabId: "restored-tab",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });

    const renderTerminal = (isContainerRunning: boolean) => (
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning={isContainerRunning}
          isActive={false}
        />
      </TerminalProvider>
    );
    const view = renderInAppCommandScope(renderTerminal(true));

    await waitFor(() => {
      const restored = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(restored?.root).toMatchObject({
        kind: "leaf",
        tabs: [{ id: "restored-tab" }, { id: "second-tab" }],
      });
    });

    view.rerender(renderTerminal(false));

    // `isContainerRunning={false}` with a live containerId means "this
    // container stopped", and the answer is to throw the panes away. That is
    // correct for a real stop and catastrophic for a false negative, which is
    // why App.tsx feeds this from the environment's own status rather than
    // from the Docker daemon probe.
    await waitFor(() => {
      const afterStop = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(afterStop?.root).toMatchObject({ kind: "leaf", id: "default", tabs: [] });
      expect(afterStop?.activePaneId).toBe("default");
    });
  });

  test("restores the persisted layout, not a default terminal, when a stopped container starts again", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [{ id: "agent-tab", type: "plain", displayTitle: "Agent" }],
        activeTabId: "agent-tab",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });
    const renderTerminal = (isContainerRunning: boolean) => (
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning={isContainerRunning}
          isActive={false}
        />
      </TerminalProvider>
    );
    const view = renderInAppCommandScope(renderTerminal(true));
    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toMatchObject([
        { id: "agent-tab" },
      ]);
    });

    // Viewed while stopped, then started from that view.
    view.rerender(renderTerminal(false));
    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([]);
    });
    view.rerender(renderTerminal(true));

    await waitFor(() => {
      expect(getPaneLayoutMock).toHaveBeenCalledTimes(2);
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toMatchObject([
        { id: "agent-tab" },
      ]);
    });
    expect(
      appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")?.activePaneId,
    ).toBe("restored-pane");
  });

  test.each(["container-hidden", "container-replacement"])(
    "restores a native tab after stop with runtime %s without scheduling session teardown",
    async (nextContainerId) => {
      const persisted: PersistedPaneLayout = {
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-hidden",
        containerId: "container-hidden",
        activePaneId: "native-pane",
        root: {
          kind: "leaf",
          id: "native-pane",
          tabs: [
            {
              id: "native-tab",
              type: "agent-native",
              nativeAgentData: {
                platform: "claude",
                environmentId: "env-hidden",
                sessionId: "retained-session",
              },
            },
          ],
          activeTabId: "native-tab",
        },
        updatedAt: "2026-01-01T00:00:00.000Z",
        revision: 1,
      };
      getPaneLayoutMock.mockResolvedValue(persisted);
      const renderTerminal = (running: boolean, containerId = "container-hidden") => (
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId={containerId}
            isContainerRunning={running}
            isActive={false}
          />
        </TerminalProvider>
      );
      const view = renderInAppCommandScope(renderTerminal(true));
      await waitFor(() =>
        expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toMatchObject([
          { id: "native-tab" },
        ]),
      );

      // A close here would persist an intent before discovering the dead bridge.
      teardownTabMock.mockRejectedValue(new Error("bridge unavailable"));
      view.rerender(renderTerminal(false));
      await waitFor(() =>
        expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([]),
      );
      expect(teardownTabMock).not.toHaveBeenCalled();

      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment("env-hidden", { containerId: nextContainerId });
      getPaneLayoutMock.mockResolvedValue({
        ...persisted,
        containerId: nextContainerId,
        revision: 2,
      });
      view.rerender(renderTerminal(true, nextContainerId));
      await waitFor(() => {
        expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe(
          "done",
        );
        expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toMatchObject([
          {
            id: "native-tab",
            nativeAgentData: { sessionId: "retained-session", containerId: nextContainerId },
          },
        ]);
      });
      expect(teardownTabMock).not.toHaveBeenCalled();
      expect(deletePaneLayoutMock).not.toHaveBeenCalled();
    },
  );

  test("a hydration response from before stop cannot settle the next start's pending restore", async () => {
    let resolveOld!: (layout: PersistedPaneLayout | null) => void;
    let resolveNew!: (layout: PersistedPaneLayout | null) => void;
    getPaneLayoutMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    getPaneLayoutMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNew = resolve;
        }),
    );
    const renderTerminal = (running: boolean) => (
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning={running}
          isActive={false}
        />
      </TerminalProvider>
    );
    const view = renderInAppCommandScope(renderTerminal(true));
    await waitFor(() => expect(getPaneLayoutMock).toHaveBeenCalledTimes(1));
    view.rerender(renderTerminal(false));
    expect(appCommandStore(paneLayoutStore).getState().hydration.has("env-hidden")).toBe(false);
    view.rerender(renderTerminal(true));
    await waitFor(() => expect(getPaneLayoutMock).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolveOld(null);
    });
    expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("pending");
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([]);
    await act(async () => {
      resolveNew({
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-hidden",
        containerId: "container-hidden",
        activePaneId: "restored",
        revision: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
        root: {
          kind: "leaf",
          id: "restored",
          activeTabId: "survivor",
          tabs: [{ id: "survivor", type: "plain" }],
        },
      });
    });
    await waitFor(() =>
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toMatchObject([
        { id: "survivor" },
      ]),
    );
  });

  test("CAS-migrates sensitive restored browser history after hydration alone", async () => {
    const currentUrl = "https://example.com/current?token=current#live";
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [
          {
            id: "browser",
            type: "browser",
            browserData: {
              url: currentUrl,
              history: ["https://alice:secret@example.com/previous?token=old#private", currentUrl],
              historyIndex: 1,
            },
          },
        ],
        activeTabId: "browser",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 7,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => expect(savePaneLayoutMock).toHaveBeenCalledTimes(1));
    const [environmentId, persisted, expectedRevision] = savePaneLayoutMock.mock.calls[0]!;
    expect(environmentId).toBe("env-hidden");
    expect(expectedRevision).toBe(7);
    expect(persisted.root).toMatchObject({
      tabs: [
        {
          browserData: {
            url: currentUrl,
            history: ["https://example.com/previous", "https://example.com/current"],
            historyIndex: 1,
          },
        },
      ],
    });
  });

  test("revision-guard deletes a sensitive non-restorable generation snapshot", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      // The live test environment owns container-hidden, so this snapshot must
      // never be installed or rewritten as if its tabs belonged to that generation.
      containerId: "container-stale",
      activePaneId: "stale-pane",
      root: {
        kind: "leaf",
        id: "stale-pane",
        tabs: [
          {
            id: "browser",
            type: "browser",
            browserData: {
              url: "https://example.com/current",
              history: ["https://alice:secret@example.com/old?token=secret#private"],
              historyIndex: 0,
            },
          },
        ],
        activeTabId: "browser",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 9,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(deletePaneLayoutMock).toHaveBeenCalledWith("env-hidden", 9);
    });
    expect(savePaneLayoutMock).not.toHaveBeenCalled();
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "browser" })]),
    );
  });

  test("hydrates a failed local setup and renders retry and skip recovery actions", async () => {
    getTerminalOutputSnapshotMock.mockResolvedValue({
      mode: "full",
      output:
        "registry unavailable\r\n[orkestrator] setupLocal #2 (bun install) failed with exit code 17",
      revision: 9,
      generation: 1,
      truncated: false,
    });
    appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
      environmentType: "local",
      containerId: null,
      worktreePath: "/tmp/failed-local-worktree",
      status: "error",
      setupScriptsComplete: false,
      setupPhase: "failed",
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId={null}
          isContainerRunning={false}
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(getPaneLayoutMock).toHaveBeenCalledWith("env-hidden");
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
    });
    expect(await screen.findByText("Environment setup failed.")).toBeTruthy();
    const output = await screen.findByLabelText("Last lines of setup output");
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith("env-hidden:setup");
    expect(output.textContent).toContain("registry unavailable");
    expect(output.textContent).toContain("bun install) failed with exit code 17");
    expect(screen.getByRole("button", { name: /retry setup/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /skip setup/i })).toBeTruthy();
  });

  test("keeps setup recovery visible for a live container reported as errored", async () => {
    appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
      status: "error",
      setupScriptsComplete: false,
      setupPhase: "failed",
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(getPaneLayoutMock).toHaveBeenCalledWith("env-hidden");
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
    });
    expect(await screen.findByText("Environment setup failed.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /retry setup/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /skip setup/i })).toBeTruthy();
    // Laid-out tab content (native agent tabs included) is z-10. Without a higher
    // layer, a native tab's own transparent setup overlay paints over this one.
    const recoveryLayer = screen
      .getByText("Environment setup failed.")
      .closest(".inset-0.bg-background");
    expect(recoveryLayer?.classList.contains("z-20")).toBe(true);
  });

  test("hydrates and preserves a build tab inserted before the container mounts", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-pre-mount",
      environmentId: "env-hidden",
      environmentType: "containerized",
    });
    appCommandStore(buildPipelineStore).getState().replacePipeline(pipeline);
    appCommandStore(paneLayoutStore).getState().initialize("container-hidden", "env-hidden");
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "build-pipeline-pre-mount",
          type: "claude-build",
          buildTabData: {
            pipelineId: pipeline.id,
            environmentId: "env-hidden",
            taskId: pipeline.taskId,
            isLocal: false,
          },
        },
        "env-hidden",
      );
    expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBeUndefined();
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [{ id: "restored-tab", type: "plain", displayTitle: "Restored" }],
        activeTabId: "restored-tab",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(getPaneLayoutMock).toHaveBeenCalledWith("env-hidden");
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
    });
    const hydrated = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
    expect(
      hydrated && hydrated.root.kind === "leaf" ? hydrated.root.tabs.map((tab) => tab.id) : [],
    ).toEqual(["restored-tab", "build-pipeline-pre-mount"]);
    expect(hydrated?.activePaneId).toBe("restored-pane");
    expect(hydrated?.root.kind === "leaf" ? hydrated.root.activeTabId : null).toBe(
      "build-pipeline-pre-mount",
    );
  });

  /**
   * A pipeline started on an existing environment with no persisted layout
   * gets one holding only its build tab, selected (`ensureBuildPipelineTab`).
   * The default terminal seeded beside it must not take the selection, or the
   * user lands on a new terminal and that choice is persisted over the
   * backend's (todo 0048, task 4).
   */
  test("keeps a restored build-only layout's build tab selected while seeding the terminal", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-existing",
      environmentId: "env-hidden",
      environmentType: "containerized",
    });
    appCommandStore(buildPipelineStore).getState().replacePipeline(pipeline);
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          {
            id: "build-pipeline-existing",
            type: "claude-build",
            buildTabData: {
              pipelineId: pipeline.id,
              environmentId: "env-hidden",
              taskId: pipeline.taskId,
              isLocal: false,
            },
          },
        ],
        activeTabId: "build-pipeline-existing",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const state = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      const tabs = state && state.root.kind === "leaf" ? state.root.tabs : [];
      expect(tabs.map((tab) => tab.id)).toEqual(["build-pipeline-existing", "default"]);
    });
    const seeded = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")!;
    expect(seeded.root.kind === "leaf" ? seeded.root.activeTabId : null).toBe(
      "build-pipeline-existing",
    );
  });

  /**
   * The build supervisor inserts its tab as soon as the backend returns a
   * pipeline, which is always before the environment is running and therefore
   * always before this container's initial-layout effect can run. Counting that
   * tab as "already laid out" would skip the whole block: no default terminal,
   * no setup tab, and no initialize() to record the containerId that terminal
   * session keys are built from.
   */
  test("still seeds the initial layout for a fresh environment that already has a build tab", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-fresh",
      environmentId: "env-hidden",
      environmentType: "containerized",
    });
    appCommandStore(buildPipelineStore).getState().replacePipeline(pipeline);
    // Exactly what ensureBuildTab does: create the pane state, then add the tab.
    // No initialize(), because no container has mounted for this environment.
    appCommandStore(paneLayoutStore).getState().setActiveEnvironment("env-hidden");
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "build-pipeline-fresh",
          type: "claude-build",
          buildTabData: {
            pipelineId: pipeline.id,
            environmentId: "env-hidden",
            taskId: pipeline.taskId,
            isLocal: false,
          },
        },
        "env-hidden",
      );
    // A brand new environment has no persisted layout to restore.
    getPaneLayoutMock.mockResolvedValue(null);

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const state = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      const tabs = state && state.root.kind === "leaf" ? state.root.tabs : [];
      expect(tabs.some((tab) => tab.type !== "claude-build")).toBe(true);
    });

    const seeded = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")!;
    const tabIds = seeded.root.kind === "leaf" ? seeded.root.tabs.map((tab) => tab.id) : [];
    // The build tab survives the seeding rather than being replaced by it.
    expect(tabIds).toContain("build-pipeline-fresh");
    // initialize() ran, so terminal cleanup can build correct session keys.
    expect(seeded.containerId).toBe("container-hidden");
  });

  test("initialize keeps tabs added before the container mounted", () => {
    appCommandStore(paneLayoutStore).getState().setActiveEnvironment("env-hidden");
    appCommandStore(paneLayoutStore)
      .getState()
      .addTab(
        "default",
        {
          id: "build-early",
          type: "claude-build",
          buildTabData: {
            pipelineId: "pipeline-early",
            environmentId: "env-hidden",
            taskId: "task-1",
            isLocal: false,
          },
        },
        "env-hidden",
      );

    appCommandStore(paneLayoutStore).getState().initialize("container-hidden", "env-hidden");

    const state = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")!;
    const tabIds = state.root.kind === "leaf" ? state.root.tabs.map((tab) => tab.id) : [];
    // Replacing the root wholesale would drop the tab, and nothing re-adds it.
    expect(tabIds).toEqual(["build-early"]);
    expect(state.containerId).toBe("container-hidden");
  });

  test("initialize still resets an environment that has no tabs", () => {
    appCommandStore(paneLayoutStore).getState().initialize("container-hidden", "env-fresh");

    const state = appCommandStore(paneLayoutStore).getState().environments.get("env-fresh")!;
    expect(state.root.kind === "leaf" ? state.root.tabs : null).toEqual([]);
    expect(state.activePaneId).toBe("default");
    expect(state.containerId).toBe("container-hidden");
  });

  test("restores the backend pane and tab selection on a cold start", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "right",
      root: {
        kind: "split",
        id: "split",
        direction: "horizontal",
        sizes: [50, 50],
        depth: 1,
        children: [
          {
            kind: "leaf",
            id: "left",
            tabs: [
              { id: "left-a", type: "plain" },
              { id: "left-b", type: "plain" },
            ],
            activeTabId: "left-b",
          },
          {
            kind: "leaf",
            id: "right",
            tabs: [
              { id: "right-a", type: "plain" },
              { id: "right-b", type: "plain" },
            ],
            activeTabId: "right-b",
          },
        ],
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 3,
    });
    // A stale value from versions that kept focus in localStorage must not
    // override the backend-owned selection.
    writeStoredPaneSelection("env-hidden", {
      activePaneId: "left",
      activeTabIds: { left: "left-a", right: "right-a" },
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const restored = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
      expect(restored?.activePaneId).toBe("right");
      expect(restored?.root).toMatchObject({
        children: [
          { id: "left", activeTabId: "left-b" },
          { id: "right", activeTabId: "right-b" },
        ],
      });
      expect(readStoredPaneSelection("env-hidden")).toBeNull();
    });
  });

  test("migrates legacy local focus into a v2 backend layout before deleting it", async () => {
    const legacy: PersistedPaneLayout = {
      version: LEGACY_PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      // V1 intentionally persisted canonical pointers rather than real focus.
      activePaneId: "left",
      root: {
        kind: "split",
        id: "split",
        direction: "horizontal",
        sizes: [50, 50],
        depth: 1,
        children: [
          {
            kind: "leaf",
            id: "left",
            tabs: [{ id: "left-a", type: "plain" }],
            activeTabId: "left-a",
          },
          {
            kind: "leaf",
            id: "right",
            tabs: [
              { id: "right-a", type: "plain" },
              { id: "right-b", type: "plain" },
            ],
            activeTabId: "right-a",
          },
        ],
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 7,
    };
    getPaneLayoutMock.mockResolvedValue(legacy);
    writeStoredPaneSelection("env-hidden", {
      activePaneId: "right",
      activeTabIds: { left: "left-a", right: "right-b" },
    });
    savePaneLayoutMock.mockImplementationOnce(async (environmentId, layout) => ({
      ...layout,
      environmentId,
      updatedAt: "2026-01-02T00:00:00.000Z",
      revision: 8,
    }));
    const stopPersistence = startPaneLayoutPersistence({
      save: savePaneLayoutMock,
      load: getPaneLayoutMock,
      debounceMs: 5,
    });

    try {
      renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId="container-hidden"
            isContainerRunning
            isActive={false}
          />
        </TerminalProvider>,
      );

      await waitFor(() => {
        const restored = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
        expect(restored?.activePaneId).toBe("right");
        expect(restored?.root).toMatchObject({
          children: [
            { id: "left", activeTabId: "left-a" },
            { id: "right", activeTabId: "right-b" },
          ],
        });
        expect(savePaneLayoutMock).toHaveBeenCalledWith(
          "env-hidden",
          expect.objectContaining({
            version: PANE_LAYOUT_VERSION,
            activePaneId: "right",
            root: expect.objectContaining({
              children: expect.arrayContaining([
                expect.objectContaining({ id: "right", activeTabId: "right-b" }),
              ]),
            }),
          }),
          7,
        );
        expect(readStoredPaneSelection("env-hidden")).toBeNull();
      });
    } finally {
      stopPersistence();
    }
  });

  test("retains legacy focus when its v2 migration write fails", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: LEGACY_PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          { id: "first", type: "plain" },
          { id: "remembered", type: "plain" },
        ],
        activeTabId: "first",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 4,
    });
    writeStoredPaneSelection("env-hidden", {
      activePaneId: "default",
      activeTabIds: { default: "remembered" },
    });
    savePaneLayoutMock.mockRejectedValueOnce(new Error("backend unavailable"));
    const stopPersistence = startPaneLayoutPersistence({
      save: savePaneLayoutMock,
      load: getPaneLayoutMock,
      debounceMs: 5,
    });

    try {
      renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId="container-hidden"
            isContainerRunning
            isActive={false}
          />
        </TerminalProvider>,
      );

      await waitFor(() => expect(savePaneLayoutMock).toHaveBeenCalled());
      await waitFor(() => {
        expect(readStoredPaneSelection("env-hidden")).toEqual({
          activePaneId: "default",
          activeTabIds: { default: "remembered" },
        });
      });
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
      ).toBe("remembered");
    } finally {
      stopPersistence();
    }
  });

  test("falls back to the layout's own selection when nothing was remembered", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [
          { id: "restored-tab", type: "plain" },
          { id: "second-tab", type: "plain" },
        ],
        activeTabId: "restored-tab",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const restored = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
      expect(restored?.activePaneId).toBe("restored-pane");
      expect(restored?.root).toMatchObject({ activeTabId: "restored-tab" });
    });
  });

  test("rebinds a restored completed setup tab before stale cleanup can replace its PTY", async () => {
    let resolveSetupSession: ((session: EnvironmentSetupSession | null) => void) | undefined;
    getEnvironmentSetupSessionMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSetupSession = resolve;
        }),
    );
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: null,
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [
          {
            id: "default",
            type: "plain",
            isSetupTab: true,
          },
        ],
        activeTabId: "default",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((environment) =>
        environment.id === "env-hidden"
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupScriptsComplete: true,
            }
          : environment,
      ),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledWith("env-hidden");
    });
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([
      { id: "default", type: "plain", isSetupTab: true },
    ]);

    await act(async () => {
      resolveSetupSession?.({
        environmentId: "env-hidden",
        sessionId: "env-hidden:setup",
        running: false,
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:01:00.000Z",
        success: true,
        terminalRunning: true,
      });
    });

    await waitFor(() => {
      expect(
        appCommandStore(terminalSessionStore)
          .getState()
          .sessions.get(createSessionKey(null, "default", "env-hidden"))?.sessionId,
      ).toBe("env-hidden:setup");
    });
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([
      { id: "default", type: "plain", isSetupTab: true },
    ]);
  });

  test("replaces a completed setup tab that has neither a PTY nor replayable output", async () => {
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: false,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
      success: true,
      terminalRunning: false,
      hasOutput: false,
    });

    restoreBackendSetupTabLayout();

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledWith("env-hidden");
    });
    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([
        { id: "default", type: "plain" },
      ]);
    });
  });

  test("rechecks an already-bound setup tab after setup finishes", async () => {
    getEnvironmentSetupSessionMock
      .mockResolvedValueOnce({
        environmentId: "env-hidden",
        sessionId: "env-hidden:setup",
        running: true,
        startedAt: "2026-01-01T00:00:00.000Z",
        terminalRunning: false,
        hasOutput: false,
      })
      .mockResolvedValue({
        environmentId: "env-hidden",
        sessionId: "env-hidden:setup",
        running: false,
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:01:00.000Z",
        success: true,
        terminalRunning: false,
        hasOutput: false,
      });

    restoreBackendSetupTabLayout({
      setupPhase: "running",
      setupScriptsComplete: false,
    });

    await waitFor(() => {
      expect(
        appCommandStore(terminalSessionStore)
          .getState()
          .sessions.get(createSessionKey(null, "default", "env-hidden"))?.sessionId,
      ).toBe("env-hidden:setup");
    });

    act(() => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        setupPhase: "ready",
        setupScriptsComplete: true,
      });
    });

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledTimes(2);
      expect(setupTabIds()).toEqual([]);
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([
        { id: "default", type: "plain" },
      ]);
    });
  });

  test("preserves backend output and converts a completed setup tab into a terminal", async () => {
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: false,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
      success: true,
      terminalRunning: false,
      hasOutput: true,
    });
    getTerminalOutputSnapshotMock.mockResolvedValue({
      mode: "full",
      output: "cloning repository...\r\nsetup complete\r\n",
      revision: 2,
      generation: 1,
      truncated: false,
    });

    restoreBackendSetupTabLayout();

    await waitFor(() => {
      expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith("env-hidden:setup");
      expect(setupTabIds()).toEqual([]);
    });
    expect(
      appCommandStore(terminalSessionStore)
        .getState()
        .sessions.get(createSessionKey(null, "default", "env-hidden")),
    ).toEqual({ serializedBuffer: "cloning repository...\r\nsetup complete\r\n" });
  });

  test("converts a setup tab after preserving renderer-local replay", async () => {
    // The backend drops a retained setup buffer minutes after the PTY exits, so
    // `hasOutput` goes false while PersistentTerminal can still paint the
    // transcript from `serializedBuffer`. Demotion must keep that buffer while
    // removing the dead setup-session id.
    appCommandStore(terminalSessionStore)
      .getState()
      .setSession(createSessionKey(null, "default", "env-hidden"), {
        sessionId: "env-hidden:setup",
        serializedBuffer: "cloning repository...\r\nsetup complete\r\n",
      });
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: false,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
      success: true,
      terminalRunning: false,
      hasOutput: false,
    });

    restoreBackendSetupTabLayout();

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledWith("env-hidden");
    });
    await waitFor(() => {
      expect(setupTabIds()).toEqual([]);
    });
    expect(
      appCommandStore(terminalSessionStore)
        .getState()
        .sessions.get(createSessionKey(null, "default", "env-hidden")),
    ).toEqual({ serializedBuffer: "cloning repository...\r\nsetup complete\r\n" });
  });

  test("waits for durable setup history to hydrate before retiring a cold setup tab", async () => {
    let resolvePersistentBuffer: ((buffer: string | null) => void) | undefined;
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: false,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
      success: true,
      terminalRunning: false,
      hasOutput: false,
    });
    getSessionsByEnvironmentMock.mockResolvedValue([
      {
        id: "persisted-setup",
        environmentId: "env-hidden",
        containerId: "",
        tabId: "default",
        sessionType: "plain",
        status: "disconnected",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActivityAt: "2026-01-01T00:01:00.000Z",
        order: 0,
      },
    ]);
    loadSessionBufferMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePersistentBuffer = resolve;
        }),
    );

    restoreBackendSetupTabLayout();

    await waitFor(() => {
      expect(getSessionsByEnvironmentMock).toHaveBeenCalledWith("env-hidden");
      expect(loadSessionBufferMock).toHaveBeenCalledWith("persisted-setup");
    });
    // An empty renderer-local store is not authoritative while the durable
    // buffer lookup remains unresolved.
    expect(setupTabIds()).toEqual(["default"]);

    await act(async () => {
      resolvePersistentBuffer?.("cold setup history\r\n");
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        appCommandStore(terminalSessionStore)
          .getState()
          .sessions.get(createSessionKey(null, "default", "env-hidden")),
      ).toMatchObject({
        persistentSessionId: "persisted-setup",
        serializedBuffer: "cold setup history\r\n",
      });
      expect(setupTabIds()).toEqual([]);
    });
  });

  test("keeps a setup tab when durable history cannot be checked", async () => {
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: false,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
      success: true,
      terminalRunning: false,
      hasOutput: false,
    });
    getSessionsByEnvironmentMock.mockResolvedValue([
      {
        id: "persisted-setup",
        environmentId: "env-hidden",
        containerId: "",
        tabId: "default",
        sessionType: "plain",
        status: "disconnected",
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActivityAt: "2026-01-01T00:01:00.000Z",
        order: 0,
      },
    ]);
    loadSessionBufferMock.mockRejectedValue(new Error("buffer store unavailable"));

    restoreBackendSetupTabLayout();

    await waitFor(
      () => {
        expect(loadSessionBufferMock).toHaveBeenCalledTimes(MAX_SETUP_SESSION_BIND_ATTEMPTS);
      },
      { timeout: 2_000 },
    );
    expect(setupTabIds()).toEqual(["default"]);
  });

  test("converts a replayable setup tab when the backend has forgotten the session", async () => {
    // A restarted backend can lose the session record for an environment whose
    // `setupSessionId` was never persisted. That is not evidence the transcript
    // this renderer already holds is worthless.
    appCommandStore(terminalSessionStore)
      .getState()
      .setSession(createSessionKey(null, "default", "env-hidden"), {
        sessionId: "env-hidden:setup",
        serializedBuffer: "setup complete\r\n",
      });
    getEnvironmentSetupSessionMock.mockResolvedValue(null);

    restoreBackendSetupTabLayout();

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledWith("env-hidden");
    });
    await waitFor(() => {
      expect(setupTabIds()).toEqual([]);
    });
    expect(
      appCommandStore(terminalSessionStore)
        .getState()
        .sessions.get(createSessionKey(null, "default", "env-hidden")),
    ).toEqual({ serializedBuffer: "setup complete\r\n" });
  });

  test("re-dispatches a post-setup recheck that the in-flight guard turned away", async () => {
    // Setup finishing while a bind is still in flight used to lose the recheck:
    // the guard returned early without scheduling anything, and the settling
    // lookup had read the backend mid-run, so nothing ever re-examined the tab.
    let releaseFirstLookup: (() => void) | undefined;
    let lookups = 0;
    getEnvironmentSetupSessionMock.mockImplementation(async () => {
      lookups += 1;
      if (lookups === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstLookup = resolve;
        });
        return {
          environmentId: "env-hidden",
          sessionId: "env-hidden:setup",
          running: true,
          startedAt: "2026-01-01T00:00:00.000Z",
          terminalRunning: true,
          hasOutput: false,
        };
      }
      return {
        environmentId: "env-hidden",
        sessionId: "env-hidden:setup",
        running: false,
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:01:00.000Z",
        success: true,
        terminalRunning: false,
        hasOutput: false,
      };
    });

    restoreBackendSetupTabLayout({
      setupPhase: "running",
      setupScriptsComplete: false,
    });

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
      expect(releaseFirstLookup).toBeDefined();
    });

    act(() => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        setupPhase: "ready",
        setupScriptsComplete: true,
      });
    });

    await act(async () => {
      releaseFirstLookup!();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledTimes(2);
      expect(setupTabIds()).toEqual([]);
    });
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([
      { id: "default", type: "plain" },
    ]);
  });

  test("binds every restored backend-managed setup tab, not just the first", async () => {
    // Binding one tab per effect run relied on the run repeating to reach the
    // next. A tab it never reached was also never settled, and stale-tab
    // cleanup skips unsettled tabs — so the extra pane could neither attach to
    // the setup PTY nor be retired.
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: false,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:01:00.000Z",
      success: true,
      terminalRunning: true,
    });

    restoreBackendSetupTabLayout({}, [{ id: "setup-2", type: "plain", isSetupTab: true }]);

    await waitFor(() => {
      for (const tabId of ["default", "setup-2"]) {
        expect(
          appCommandStore(terminalSessionStore)
            .getState()
            .sessions.get(createSessionKey(null, tabId, "env-hidden"))?.sessionId,
        ).toBe("env-hidden:setup");
      }
    });
    expect(setupTabIds()).toEqual(["default", "setup-2"]);
  });

  test("retires a restored setup tab with no backend session even when setup never completed", async () => {
    // `setupScriptsComplete` is false and setup is not running, so there is no
    // `env-hidden:setup` PTY coming. Keeping the tab would leave a pane that
    // never connects; removing it lets the initial-layout effect seed a
    // working one.
    getEnvironmentSetupSessionMock.mockResolvedValue(null);

    restoreBackendSetupTabLayout({ setupScriptsComplete: false });

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledWith("env-hidden");
    });

    await waitFor(() => {
      expect(setupTabIds()).toEqual([]);
    });
  });

  test("defers stale setup cleanup until a pending agent launch resolves", async () => {
    getEnvironmentSetupSessionMock.mockResolvedValue(null);
    // The restored layout already carries the backend-published agent tab. The
    // renderer must wait for the backend to consume the launch intent rather
    // than clearing it as part of mounting this environment.
    restoreBackendSetupTabLayout({ pendingAgentLaunch: true }, [{ id: "agent", type: "claude" }]);

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledWith("env-hidden");
    });
    // The lookup has settled with no session, so the tab is stale by every
    // other measure — only the pending launch is holding cleanup back.
    await act(async () => {
      await Promise.resolve();
    });
    expect(setupTabIds()).toEqual(["default"]);

    await act(async () => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        pendingAgentLaunch: false,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(setupTabIds()).toEqual([]);
    });
    // Cleanup must retire only the dead setup placeholder, never the agent tab
    // the launch just reconstructed.
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .map((tab) => tab.id),
    ).toEqual(["agent"]);
  });

  test("restores a persisted build tab when its authoritative pipeline exists", async () => {
    const pipeline = buildPipelineFixture({
      id: "pipeline-restored",
      environmentId: "env-hidden",
      environmentType: "containerized",
      taskId: "task-restored",
    });
    appCommandStore(buildPipelineStore).getState().replacePipeline(pipeline);
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [
          {
            id: "restored-build",
            type: "claude-build",
            buildTabData: {
              environmentId: "stale-environment",
              pipelineId: pipeline.id,
              taskId: pipeline.taskId,
              isLocal: true,
            },
          },
        ],
        activeTabId: "restored-build",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 3,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const tabs = appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden");
      expect(tabs).toHaveLength(2);
      expect(tabs).toContainEqual(
        expect.objectContaining({
          id: "restored-build",
          type: "claude-build",
          buildTabData: {
            environmentId: "env-hidden",
            pipelineId: pipeline.id,
            taskId: pipeline.taskId,
            isLocal: false,
          },
        }),
      );
      expect(tabs).toContainEqual(
        expect.objectContaining({
          id: "default",
          type: "plain",
        }),
      );
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("restored-pane", "env-hidden"),
      ).not.toBeNull();
    });
  });

  test("filters a persisted build tab when its pipeline is absent", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [
          {
            id: "orphan-build",
            type: "claude-build",
            buildTabData: {
              environmentId: "env-hidden",
              pipelineId: "missing-pipeline",
              taskId: "missing-task",
              isLocal: false,
            },
          },
        ],
        activeTabId: "orphan-build",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 3,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const tabs = appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden");
      expect(tabs.some((tab) => tab.type === "claude-build")).toBe(false);
      expect(tabs).toContainEqual(expect.objectContaining({ type: "plain" }));
    });
  });

  test("drops a tab of the removed Looped Review feature from a restored layout", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [
          {
            id: "restored-file",
            type: "file",
            displayTitle: "README",
            fileData: {
              filePath: "README.md",
              containerId: "container-hidden",
            },
          },
          // Saved by a build that still had Looped Review.
          {
            id: "restored-looped-review",
            type: "looped-review",
            loopedReviewTabData: {
              environmentId: "env-hidden",
              workflowId: "workflow-retired",
              isLocal: false,
            },
          } as never,
        ],
        activeTabId: "restored-looped-review",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toMatchObject([
        { id: "restored-file", type: "file", displayTitle: "README" },
      ]);
    });
  });

  test.each([false, true])(
    "seeds a usable layout when every saved tab is retired (active=%s)",
    async (isActive) => {
      getPaneLayoutMock.mockResolvedValue({
        version: PANE_LAYOUT_VERSION,
        environmentId: "env-hidden",
        containerId: "container-hidden",
        activePaneId: "retired-pane",
        root: {
          kind: "leaf",
          id: "retired-pane",
          tabs: [
            {
              id: "retired-one",
              type: "looped-review",
              loopedReviewTabData: {
                workflowId: "one",
                environmentId: "env-hidden",
                isLocal: false,
              },
            } as never,
            {
              id: "retired-two",
              type: "looped-review",
              loopedReviewTabData: {
                workflowId: "two",
                environmentId: "env-hidden",
                isLocal: false,
              },
            } as never,
          ],
          activeTabId: "retired-two",
        },
        updatedAt: "2026-01-01T00:00:00.000Z",
        revision: 1,
      });
      renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId="container-hidden"
            isContainerRunning
            isActive={isActive}
          />
        </TerminalProvider>,
      );
      await waitFor(() => {
        const state = appCommandStore(paneLayoutStore).getState();
        expect(state.hydration.get("env-hidden")).toBe("done");
        const tabs = state.getAllTabs("env-hidden");
        expect(tabs.some((tab) => tab.id.startsWith("retired-"))).toBe(false);
        expect(tabs.some((tab) => tab.type === "plain")).toBe(true);
        const layout = state.environments.get("env-hidden");
        const pane = layout && state.getPane(layout.activePaneId, "env-hidden");
        expect(pane?.tabs.some((tab) => tab.id === pane.activeTabId)).toBe(true);
        expect(layout?.containerId).toBe("container-hidden");
      });
    },
  );

  test("preserves persisted review tabs when workflow hydration is unavailable", async () => {
    listMultiReviewWorkflowsMock.mockRejectedValue(new Error("workflow store unavailable"));
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "restored-pane",
      root: {
        kind: "leaf",
        id: "restored-pane",
        tabs: [
          {
            id: "restored-file",
            type: "file",
            displayTitle: "README",
            fileData: {
              filePath: "README.md",
              containerId: "container-hidden",
            },
          },
          {
            id: "restored-review",
            type: "multi-review",
            multiReviewTabData: {
              environmentId: "env-hidden",
              workflowId: "workflow-unknown",
              isLocal: false,
            },
          },
        ],
        activeTabId: "restored-file",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toMatchObject([
        { id: "restored-file", type: "file", displayTitle: "README" },
        {
          id: "restored-review",
          type: "multi-review",
          multiReviewTabData: { workflowId: "workflow-unknown" },
        },
      ]);
    });
  });

  test("completes hydration with a default layout when restore rejects", async () => {
    getPaneLayoutMock.mockRejectedValue(new Error("backend unavailable"));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toMatchObject([
        { id: "default", type: "plain" },
      ]);
    });
  });

  test("falls back to a default layout when the persisted tree is malformed", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "broken",
      root: { kind: "leaf", id: "broken", tabs: "not-an-array" },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
      expect(appCommandStore(paneLayoutStore).getState().getActivePane("env-hidden")?.id).toBe(
        "default",
      );
    });
  });

  test("rejects a layout for a stale container and seeds the current container", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "stale-container",
      activePaneId: "restored",
      root: {
        kind: "leaf",
        id: "restored",
        tabs: [{ id: "stale-tab", type: "plain" }],
        activeTabId: "stale-tab",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
      revision: 1,
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
      expect(
        appCommandStore(paneLayoutStore)
          .getState()
          .getAllTabs("env-hidden")
          .map((tab) => tab.id),
      ).toEqual(["default"]);
      expect(appCommandStore(paneLayoutStore).getState().getContainerId("env-hidden")).toBe(
        "container-hidden",
      );
    });
  });

  test("does not start a duplicate restore while hydration is pending", async () => {
    appCommandStore(paneLayoutStore).setState((state) => ({
      ...state,
      environments: new Map(state.environments).set("env-hidden", {
        root: { kind: "leaf", id: "default", tabs: [], activeTabId: null },
        activePaneId: "default",
        containerId: "container-hidden",
      }),
      hydration: new Map(state.hydration).set("env-hidden", "pending"),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await act(async () => {});
    expect(getPaneLayoutMock).not.toHaveBeenCalled();
    expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("pending");
  });

  test("finishes an in-flight hydration if the environment is deleted", async () => {
    let resolveLayout!: (layout: PersistedPaneLayout | null) => void;
    getPaneLayoutMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLayout = resolve;
        }),
    );

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );
    await waitFor(() => expect(getPaneLayoutMock).toHaveBeenCalledWith("env-hidden"));
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.filter((environment) => environment.id !== "env-hidden"),
    }));
    resolveLayout(null);

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
    });
  });

  test("does not create a Codex terminal tab when the backend owns startup", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            platforms: {
              ...state.config.global.agentSettings?.platforms,
              codex: { mode: "terminal" },
            },
          },
        },
        repositories: {},
      },
    }));

    appCommandStore(claudeOptionsStore).setState({
      options: {
        "env-hidden": {
          launchAgent: true,
          agentType: "codex",
          initialPrompt: "Review this diff",
        },
      },
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([]);
  });

  test("leaves container initial prompt attachments for the backend", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            platforms: {
              ...state.config.global.agentSettings?.platforms,
              codex: { mode: "terminal" },
            },
          },
        },
        repositories: {},
      },
    }));

    appCommandStore(claudeOptionsStore).setState({
      options: {
        "env-hidden": {
          launchAgent: true,
          agentType: "codex",
          initialPrompt: "Use this screenshot",
          initialPromptAttachments: [
            {
              id: "img-1",
              name: "screen shot.png",
              previewUrl: "data:image/png;base64,QUJD",
              base64Data: "QUJD",
            },
          ],
        },
      },
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(writeContainerFileMock).not.toHaveBeenCalled();
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([]);
  });

  test("does not persist a prompt that attachment saving left unchanged", async () => {
    appCommandStore(claudeOptionsStore).setState({
      options: {
        "env-hidden": {
          launchAgent: true,
          agentType: "codex",
          initialPrompt: "No attachments here",
          initialPromptAttachments: [],
        },
      },
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([]);
  });

  test("does not enter renderer attachment persistence when the backend owns startup", async () => {
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            platforms: {
              ...state.config.global.agentSettings?.platforms,
              codex: { ...state.config.global.agentSettings?.platforms?.codex, mode: "terminal" },
            },
          },
        },
        repositories: {},
      },
    }));
    appCommandStore(claudeOptionsStore).setState({
      options: {
        "env-hidden": {
          launchAgent: true,
          agentType: "codex",
          initialPrompt: "Use this screenshot",
          initialPromptAttachments: [
            {
              id: "img-1",
              name: "shot.png",
              previewUrl: "data:image/png;base64,QUJD",
              base64Data: "QUJD",
            },
          ],
        },
      },
    });
    const logs = captureLogs();

    try {
      renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId="container-hidden"
            isContainerRunning
            isActive={false}
          />
        </TerminalProvider>,
      );

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(writeContainerFileMock).not.toHaveBeenCalled();
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([]);
    } finally {
      logs.restore();
    }
  });

  test("leaves local initial prompt attachments for the backend", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((env) =>
        env.id === "env-hidden"
          ? {
              ...env,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
            }
          : env,
      ),
    }));

    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            platforms: {
              ...state.config.global.agentSettings?.platforms,
              codex: { mode: "terminal" },
            },
          },
        },
        repositories: {},
      },
    }));

    appCommandStore(claudeOptionsStore).setState({
      options: {
        "env-hidden": {
          launchAgent: true,
          agentType: "codex",
          initialPrompt: "Use local image",
          initialPromptAttachments: [
            {
              id: "img-1",
              name: "local.png",
              previewUrl: "data:image/png;base64,REVG",
              base64Data: "REVG",
            },
          ],
        },
      },
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(writeLocalFileMock).not.toHaveBeenCalled();
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([]);
  });

  test("leaves initial prompt images to the backend when it owns the native launch", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((env) =>
        env.id === "env-hidden"
          ? {
              ...env,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupPhase: "ready",
              setupScriptsComplete: true,
              agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
              initialPrompt: "Inspect this screenshot",
              pendingAgentLaunch: true,
            }
          : env,
      ),
    }));
    const attachments = [
      {
        id: "img-1",
        name: "race.png",
        previewUrl: "data:image/png;base64,UkFDRQ==",
        base64Data: "UkFDRQ==",
      },
    ];
    appCommandStore(claudeOptionsStore).setState({
      options: {
        "env-hidden": {
          launchAgent: true,
          agentType: "codex",
          initialPrompt: "Inspect this screenshot",
          initialPromptAttachments: attachments,
        },
      },
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    // The backend dispatches this launch and stages the images itself, so the
    // renderer must not rewrite the prompt into a list of paths — doing so also
    // clears the stored attachments, which is what left the agent with a
    // filename instead of the image.
    expect(writeLocalFileMock).not.toHaveBeenCalled();
    // Optimistic projection may drop the renderer copy; the backend still owns
    // the attachments. The rewrite path would empty them and also persist paths.
    expect(
      appCommandStore(claudeOptionsStore).getState().getOptions("env-hidden")
        ?.initialPromptAttachments ?? attachments,
    ).toEqual(attachments);
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).not.toContainEqual(
      expect.objectContaining({
        initialPrompt: expect.stringContaining(".orkestrator/initial-prompt"),
      }),
    );
  });

  test("leaves an attachment-only native launch to the backend", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((env) =>
        env.id === "env-hidden"
          ? {
              ...env,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupPhase: "ready",
              setupScriptsComplete: true,
              agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
              initialPrompt: "",
              pendingAgentLaunch: true,
            }
          : env,
      ),
    }));
    const attachments = [
      {
        id: "img-only",
        name: "image-only.png",
        previewUrl: "data:image/png;base64,SU1BR0U=",
        base64Data: "SU1BR0U=",
      },
    ];
    appCommandStore(claudeOptionsStore).setState({
      options: {
        "env-hidden": {
          launchAgent: true,
          agentType: "codex",
          initialPrompt: "",
          initialPromptAttachments: attachments,
        },
      },
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(writeLocalFileMock).not.toHaveBeenCalled();
    // Optimistic projection may drop the renderer copy; the backend still owns
    // the attachments. The rewrite path would empty them and also persist paths.
    expect(
      appCommandStore(claudeOptionsStore).getState().getOptions("env-hidden")
        ?.initialPromptAttachments ?? attachments,
    ).toEqual(attachments);
  });

  test("stands down for a native launch the repository's agent style selects", async () => {
    // The backend resolves the Claude style through the repository tier as
    // well. The renderer has to reach the same verdict from the same tier, or
    // it rewrites a prompt the backend is about to dispatch with real images.
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            platforms: {
              ...state.config.global.agentSettings?.platforms,
              claude: { ...state.config.global.agentSettings?.platforms?.claude, mode: "terminal" },
            },
          },
        },
        repositories: {
          ...state.config.repositories,
          "project-1": {
            defaultBranch: "main",
            prBaseBranch: "main",
            ...state.config.repositories["project-1"],
            agentSettings: { platforms: { claude: { mode: "native" as const } } },
          },
        },
      },
    }));
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((env) =>
        env.id === "env-hidden"
          ? {
              ...env,
              projectId: "project-1",
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupPhase: "ready",
              setupScriptsComplete: true,
              agentSettings: {
                defaultAgent: "claude",
                platforms: { claude: { mode: undefined, claudeNativeBackend: undefined } },
              },
              initialPrompt: "Inspect this screenshot",
              pendingAgentLaunch: true,
            }
          : env,
      ),
    }));
    appCommandStore(claudeOptionsStore).setState({
      options: {
        "env-hidden": {
          launchAgent: true,
          agentType: "claude",
          initialPrompt: "Inspect this screenshot",
          initialPromptAttachments: [
            {
              id: "img-repo",
              name: "repo.png",
              previewUrl: "data:image/png;base64,UkVQTw==",
              base64Data: "UkVQTw==",
            },
          ],
        },
      },
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(writeLocalFileMock).not.toHaveBeenCalled();
  });

  test("creates a regular terminal for a ready local environment when no agent is requested", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((environment) =>
        environment.id === "env-hidden"
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
            }
          : environment,
      ),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([
        {
          id: "default",
          type: "plain",
        },
      ]);
    });
  });

  test("projects a backend-created session into one stable tab without acknowledging it", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
      pendingAgentLaunch: false,
      initialPrompt: undefined,
      initialAgentModel: undefined,
      initialReasoningEffort: undefined,
      startupAgentSession: {
        tabId: "startup-agent",
        agent: "codex",
        style: "native",
        providerSessionId: "provider-session",
        status: "running",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        startedAt: "2026-07-29T12:00:00.000Z",
      },
    });
    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-hidden", {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "default", type: "plain", isSetupTab: true },
            {
              id: "startup-agent",
              type: "agent-native",
              nativeAgentData: {
                platform: "codex",
                environmentId: "env-hidden",
                containerId: "container-hidden",
                sessionId: "provider-session",
              },
              initialAgentModel: "gpt-5.6-sol",
              initialReasoningEffort: "high",
            },
          ],
          activeTabId: "startup-agent",
        },
        activePaneId: "default",
        containerId: "container-hidden",
      }),
    }));

    renderHiddenTerminal();

    await waitFor(() => {
      const tabs = appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden");
      expect(tabs.filter((tab) => tab.id === "startup-agent")).toHaveLength(1);
      expect(tabs.find((tab) => tab.id === "startup-agent")).toMatchObject({
        type: "agent-native",
        nativeAgentData: { sessionId: "provider-session" },
        initialAgentModel: "gpt-5.6-sol",
        initialReasoningEffort: "high",
      });
    });
    expect(acknowledgeStartupAgentSessionMock).not.toHaveBeenCalled();
  });

  test("activates the backend-created agent tab when local setup finishes", async () => {
    seedStartupFocusHandoffConfig();
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-hidden",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "default", type: "plain", isSetupTab: true },
                startupAgentTabFixture("env-hidden"),
              ],
              activeTabId: "default",
            },
            activePaneId: "default",
            containerId: null,
          },
        ],
      ]),
      hydration: new Map([["env-hidden", "done"]]),
      activeEnvironmentId: "env-hidden",
    } as never);
    seedStartupFocusHandoffEnvironment("env-hidden", { setupReady: false });
    appCommandStore(claudeOptionsStore).setState({ options: {} });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
      ).toBe("default");
      expect(
        appCommandStore(paneLayoutStore)
          .getState()
          .getAllTabs("env-hidden")
          .some((tab) => tab.id === "startup-agent"),
      ).toBe(true);
    });

    await act(async () => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        setupPhase: "ready",
        setupScriptsComplete: true,
      });
    });

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
      ).toBe("startup-agent");
    });
  });

  test("activates the backend-created agent tab when a prompt-less local setup finishes", async () => {
    // Production `completeEnvironmentSetup` awaits reconcileInitialLaunch, which
    // consumes `pendingAgentLaunch` before emitting setup-complete. The owed
    // handoff is the one-shot window activation armed at create time.
    seedStartupFocusHandoffConfig();
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-hidden",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "default", type: "plain", isSetupTab: true },
                startupAgentTabFixture("env-hidden"),
              ],
              activeTabId: "default",
            },
            activePaneId: "default",
            containerId: null,
          },
        ],
      ]),
      hydration: new Map([["env-hidden", "done"]]),
      activeEnvironmentId: "env-hidden",
    } as never);
    seedStartupFocusHandoffEnvironment("env-hidden", { setupReady: false });
    armWindowStartupAgentActivation("env-hidden");
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: true,
      terminalRunning: true,
      startedAt: "2026-09-14T00:00:00.000Z",
    });
    appCommandStore(claudeOptionsStore).setState({ options: {} });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
      ).toBe("default");
    });

    await act(async () => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        setupPhase: "ready",
        setupScriptsComplete: true,
        pendingAgentLaunch: false,
        startupAgentSession: undefined,
      });
    });

    await waitFor(() => {
      const pane = appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden");
      expect(pane?.tabs.map((tab) => tab.id)).toEqual(["default", "startup-agent"]);
      expect(pane?.activeTabId).toBe("startup-agent");
    });
    expect(hasWindowStartupAgentActivation("env-hidden")).toBe(false);
  });

  test("leaves a deliberately selected tab alone when local setup finishes", async () => {
    seedStartupFocusHandoffConfig();
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-hidden",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "default", type: "plain", isSetupTab: true },
                { id: "shell-2", type: "plain" },
                startupAgentTabFixture("env-hidden"),
              ],
              // The user clicked away from the setup terminal before it finished.
              activeTabId: "shell-2",
            },
            activePaneId: "default",
            containerId: null,
          },
        ],
      ]),
      hydration: new Map([["env-hidden", "done"]]),
      activeEnvironmentId: "env-hidden",
    } as never);
    seedStartupFocusHandoffEnvironment("env-hidden", { setupReady: false });
    appCommandStore(claudeOptionsStore).setState({ options: {} });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive />
      </TerminalProvider>,
    );

    await act(async () => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        setupPhase: "ready",
        setupScriptsComplete: true,
      });
    });

    // Nothing here is allowed to move the selection, so settle the effects and
    // then assert the selection never left the tab the user chose.
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
    ).toBe("shell-2");
  });

  test("consumes a prompt-less activation without stealing a deliberate non-setup tab", async () => {
    seedStartupFocusHandoffConfig();
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-hidden",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "default", type: "plain", isSetupTab: true },
                { id: "shell-2", type: "plain" },
                startupAgentTabFixture("env-hidden"),
              ],
              activeTabId: "shell-2",
            },
            activePaneId: "default",
            containerId: null,
          },
        ],
      ]),
      hydration: new Map([["env-hidden", "done"]]),
      activeEnvironmentId: "env-hidden",
    } as never);
    seedStartupFocusHandoffEnvironment("env-hidden", { setupReady: false });
    armWindowStartupAgentActivation("env-hidden");
    appCommandStore(claudeOptionsStore).setState({ options: {} });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive />
      </TerminalProvider>,
    );

    await act(async () => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        setupPhase: "ready",
        setupScriptsComplete: true,
        pendingAgentLaunch: false,
        startupAgentSession: undefined,
      });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
    ).toBe("shell-2");
    expect(hasWindowStartupAgentActivation("env-hidden")).toBe(false);
  });

  test("does not replay a consumed prompt-less handoff after remounting the same environment", async () => {
    seedStartupFocusHandoffConfig();
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-hidden",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "default", type: "plain", isSetupTab: true },
                startupAgentTabFixture("env-hidden"),
              ],
              activeTabId: "default",
            },
            activePaneId: "default",
            containerId: null,
          },
        ],
      ]),
      hydration: new Map([["env-hidden", "done"]]),
      activeEnvironmentId: "env-hidden",
    } as never);
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((environment) =>
        environment.id === "env-hidden"
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupPhase: "ready",
              setupScriptsComplete: true,
              agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
              pendingAgentLaunch: false,
              startupAgentSession: undefined,
            }
          : environment,
      ),
    }));
    armWindowStartupAgentActivation("env-hidden");
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: true,
      terminalRunning: true,
      startedAt: "2026-09-14T00:00:00.000Z",
    });
    appCommandStore(claudeOptionsStore).setState({ options: {} });

    const firstMount = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
      ).toBe("startup-agent");
    });
    expect(hasWindowStartupAgentActivation("env-hidden")).toBe(false);
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-hidden")
        ?.pendingAgentLaunch,
    ).toBeFalsy();

    await act(async () => {
      appCommandStore(paneLayoutStore).getState().setActiveTab("default", "default", "env-hidden");
    });
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
    ).toBe("default");
    firstMount.unmount();
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
    ).toBe("default");
    expect(hasWindowStartupAgentActivation("env-hidden")).toBe(false);
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-hidden")
        ?.pendingAgentLaunch,
    ).toBeFalsy();

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive />
      </TerminalProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
    ).toBe("default");
    expect(hasWindowStartupAgentActivation("env-hidden")).toBe(false);
  });

  test("hands off again after a re-arm that passes through a not-ready pending state", async () => {
    seedStartupFocusHandoffConfig();
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-hidden",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "default", type: "plain", isSetupTab: true },
                startupAgentTabFixture("env-hidden"),
              ],
              activeTabId: "default",
            },
            activePaneId: "default",
            containerId: null,
          },
        ],
      ]),
      hydration: new Map([["env-hidden", "done"]]),
      activeEnvironmentId: "env-hidden",
    } as never);
    seedStartupFocusHandoffEnvironment("env-hidden", { setupReady: true });
    appCommandStore(claudeOptionsStore).setState({ options: {} });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
      ).toBe("startup-agent");
    });

    await act(async () => {
      appCommandStore(paneLayoutStore).getState().setActiveTab("default", "default", "env-hidden");
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        setupPhase: "running",
        setupScriptsComplete: false,
        pendingAgentLaunch: true,
      });
      armWindowStartupAgentActivation("env-hidden");
    });
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
    ).toBe("default");

    await act(async () => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        setupPhase: "ready",
        setupScriptsComplete: true,
      });
    });

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
      ).toBe("startup-agent");
    });
    expect(hasWindowStartupAgentActivation("env-hidden")).toBe(false);
  });

  test("does not hand off setup focus again when the environment is reselected", async () => {
    seedStartupFocusHandoffConfig();
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-hidden",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "default", type: "plain", isSetupTab: true },
                startupAgentTabFixture("env-hidden"),
              ],
              activeTabId: "default",
            },
            activePaneId: "default",
            containerId: null,
          },
        ],
        // A second environment that also owns a startup agent. Visiting it is
        // what used to re-arm a scalar "already handed off" marker.
        [
          "env-second",
          {
            root: {
              kind: "leaf",
              id: "default",
              tabs: [{ id: "second-shell", type: "plain" }, startupAgentTabFixture("env-second")],
              activeTabId: "second-shell",
            },
            activePaneId: "default",
            containerId: null,
          },
        ],
      ]),
      hydration: new Map([
        ["env-hidden", "done"],
        ["env-second", "done"],
      ]),
      activeEnvironmentId: "env-hidden",
    } as never);
    seedStartupFocusHandoffEnvironment("env-hidden", { setupReady: true });
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: [
        ...state.environments,
        {
          ...state.environments.find((environment) => environment.id === "env-hidden")!,
          id: "env-second",
          name: "second",
          worktreePath: "/tmp/env-second-worktree",
          setupPhase: "ready",
          setupScriptsComplete: true,
          pendingAgentLaunch: false,
          startupAgentSession: undefined,
        },
      ],
    }));
    appCommandStore(claudeOptionsStore).setState({ options: {} });

    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
      ).toBe("startup-agent");
    });

    // The user goes back to the setup terminal, which keeps `isSetupTab` for
    // the life of the environment, then visits another environment and returns.
    await act(async () => {
      appCommandStore(paneLayoutStore).getState().setActiveTab("default", "default", "env-hidden");
    });
    rerender(
      <TerminalProvider>
        <TerminalContainer environmentId="env-second" containerId={null} isActive />
      </TerminalProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });
    rerender(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive />
      </TerminalProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-hidden")?.activeTabId,
    ).toBe("default");
  });

  test("keeps a single startup tab for the backend running session", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
      pendingAgentLaunch: false,
      startupAgentSession: {
        tabId: "startup-agent",
        agent: "codex",
        style: "native",
        providerSessionId: "backend-provider-session",
        status: "running",
        model: "backend-model",
        reasoningEffort: "high",
        startedAt: "2026-07-29T12:00:00.000Z",
      },
    });
    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-hidden", {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "default", type: "plain", isSetupTab: true },
            {
              id: "startup-agent",
              type: "agent-native",
              nativeAgentData: {
                platform: "codex",
                environmentId: "env-hidden",
                containerId: "container-hidden",
                sessionId: "backend-provider-session",
              },
              initialAgentModel: "backend-model",
              initialReasoningEffort: "high",
            },
          ],
          activeTabId: "startup-agent",
        },
        activePaneId: "default",
        containerId: "container-hidden",
      }),
    }));

    renderHiddenTerminal();

    await waitFor(() => {
      const startupTabs = appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .filter((tab) => tab.id === "startup-agent");
      expect(startupTabs).toHaveLength(1);
      expect(startupTabs[0]).toMatchObject({
        type: "agent-native",
        nativeAgentData: { sessionId: "backend-provider-session" },
        initialAgentModel: "backend-model",
        initialReasoningEffort: "high",
      });
      expect(startupTabs[0]?.initialPrompt).toBeUndefined();
    });
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .some((tab) => tab.id !== "startup-agent" && tab.type.endsWith("native")),
    ).toBe(false);
  });

  test("toasts each distinct startup error once and allows a later retry to re-report it", async () => {
    setupDurableLaunchEnvironment({
      name: "Hidden environment",
      startupAgentSession: {
        tabId: "startup-agent",
        agent: "codex",
        style: "native",
        status: "error",
        error: "Provider refused the launch",
      },
    });
    renderHiddenTerminal();

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("codex could not start in Hidden environment", {
        description: "Provider refused the launch",
        duration: 10_000,
      });
    });
    expect(mockToastError).toHaveBeenCalledTimes(1);

    act(() => {
      appCommandStore(environmentStore).getState().updateEnvironment("env-hidden", {
        branch: "unrelated-render",
      });
    });
    expect(mockToastError).toHaveBeenCalledTimes(1);

    act(() => {
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment("env-hidden", {
          startupAgentSession: {
            tabId: "startup-agent",
            agent: "codex",
            style: "native",
            status: "error",
            error: "Session handshake timed out",
          },
        });
    });
    await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(2));

    act(() => {
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment("env-hidden", {
          startupAgentSession: {
            tabId: "startup-agent",
            agent: "codex",
            style: "native",
            status: "starting",
          },
        });
    });
    act(() => {
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment("env-hidden", {
          startupAgentSession: {
            tabId: "startup-agent",
            agent: "codex",
            style: "native",
            status: "error",
            error: "Session handshake timed out",
          },
        });
    });
    await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(3));

    act(() => {
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment("env-hidden", {
          startupAgentSession: {
            tabId: "startup-agent",
            agent: "codex",
            style: "native",
            status: "starting",
          },
        });
    });
    act(() => {
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment("env-hidden", {
          startupAgentSession: {
            tabId: "startup-agent",
            agent: "codex",
            style: "native",
            status: "error",
          },
        });
    });
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledTimes(4);
      expect(mockToastError).toHaveBeenLastCalledWith(
        "codex could not start in Hidden environment",
        { description: "The agent could not be started.", duration: 10_000 },
      );
    });
  });

  test("stops carrying the options once the agent surface acknowledges them", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
    });
    renderHiddenTerminal();
    const tabId = await waitForDurableAgentTab();

    await act(async () => {
      appCommandStore(paneLayoutStore).getState().clearTabInitialAgentOptions(tabId, "env-hidden");
      await Promise.resolve();
    });

    const agentTab = appCommandStore(paneLayoutStore)
      .getState()
      .getAllTabs("env-hidden")
      .find((tab) => tab.id === tabId);
    expect(agentTab?.initialAgentModel).toBeUndefined();
    expect(agentTab?.initialReasoningEffort).toBeUndefined();
  });

  test("does not make a backend-owned native launch depend on renderer persistence", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
    });
    renderHiddenTerminal();
    await waitForDurableAgentTab();

    expect(savePaneLayoutMock).not.toHaveBeenCalled();
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-hidden")
        ?.pendingAgentLaunch,
    ).toBe(true);
  });

  test("leaves native launch consumption to the backend across rerenders", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
    });
    renderHiddenTerminal();
    await waitForDurableAgentTab();
    await act(async () => {
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment("env-hidden", { branch: "rerender" });
      await Promise.resolve();
    });

    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-hidden")
        ?.pendingAgentLaunch,
    ).toBe(true);
  });

  test("keeps the authoritative setup phase while representing a durable launch", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
    });

    renderHiddenTerminal();
    await waitForDurableAgentTab();

    const environment = appCommandStore(environmentStore)
      .getState()
      .getEnvironmentById("env-hidden");
    expect(environment?.pendingAgentLaunch).toBe(true);
    expect(environment?.setupPhase).toBe("ready");
  });

  test("does not resurrect a startup tab the user closed after the launch converged", async () => {
    // The state a converged backend launch leaves behind: the intent is
    // consumed, and the user has since closed the startup tab. Re-projecting it
    // here would recreate it on every render and make the close impossible.
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
      pendingAgentLaunch: false,
      startupAgentSession: {
        tabId: "startup-agent",
        agent: "codex",
        style: "native",
        providerSessionId: "provider-session",
        status: "running",
        startedAt: "2026-07-29T12:00:00.000Z",
      },
    });

    renderHiddenTerminal();
    await act(async () => {
      await Promise.resolve();
    });
    // A rerender must not find a second chance to re-project it either.
    await act(async () => {
      appCommandStore(environmentStore)
        .getState()
        .updateEnvironment("env-hidden", { branch: "rerender" });
      await Promise.resolve();
    });

    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .find((tab) => tab.id === "startup-agent"),
    ).toBeUndefined();
  });

  test("still binds the backend session to a startup tab that is still open", async () => {
    // The converged-launch guard must not cost the binding that a renderer
    // which was inactive during the launch still depends on.
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
      pendingAgentLaunch: false,
      startupAgentSession: {
        tabId: "startup-agent",
        agent: "codex",
        style: "native",
        providerSessionId: "provider-session",
        status: "running",
        startedAt: "2026-07-29T12:00:00.000Z",
      },
    });
    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-hidden", {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "default", type: "plain", isSetupTab: true },
            {
              id: "startup-agent",
              type: "agent-native",
              nativeAgentData: {
                platform: "codex",
                environmentId: "env-hidden",
                containerId: "container-hidden",
              },
            },
          ],
          activeTabId: "startup-agent",
        },
        activePaneId: "default",
        containerId: "container-hidden",
      }),
    }));

    renderHiddenTerminal();

    await waitFor(() => {
      const startupTab = appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .find((tab) => tab.id === "startup-agent");
      expect(startupTab?.nativeAgentData?.sessionId).toBe("provider-session");
    });
  });

  test("restores a backend-published native startup tab instead of manufacturing one", async () => {
    getPaneLayoutMock.mockResolvedValue({
      version: PANE_LAYOUT_VERSION,
      environmentId: "env-hidden",
      containerId: "container-hidden",
      activePaneId: "default",
      root: {
        kind: "leaf",
        id: "default",
        tabs: [
          { id: "default", type: "plain", isSetupTab: true },
          {
            id: "startup-agent",
            type: "agent-native",
            nativeAgentData: {
              platform: "codex",
              environmentId: "env-hidden",
              containerId: "container-hidden",
              sessionId: "backend-provider-session",
            },
            initialAgentModel: "gpt-5.6-sol",
            initialReasoningEffort: "high",
          },
        ],
        activeTabId: "startup-agent",
      },
      updatedAt: "2026-07-29T12:00:00.000Z",
      revision: 3,
    });
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((environment) =>
        environment.id === "env-hidden"
          ? {
              ...environment,
              agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
              setupScriptsComplete: true,
              pendingAgentLaunch: true,
              initialAgentModel: "gpt-5.6-sol",
              initialReasoningEffort: "high",
            }
          : environment,
      ),
    }));

    renderHiddenTerminal();

    await waitFor(() => {
      const tabs = appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden");
      expect(tabs.filter((tab) => tab.id === "startup-agent")).toHaveLength(1);
      expect(tabs.find((tab) => tab.id === "startup-agent")).toMatchObject({
        type: "agent-native",
        nativeAgentData: { sessionId: "backend-provider-session" },
        initialAgentModel: "gpt-5.6-sol",
        initialReasoningEffort: "high",
      });
    });
    expect(getPaneLayoutMock).toHaveBeenCalledWith("env-hidden");
    expect(savePaneLayoutMock).not.toHaveBeenCalled();
  });

  test("does not reconstruct a durable launch while the environment is not running", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning={false}
          isActive={false}
        />
      </TerminalProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    // No agent tab is rebuilt by the renderer, and the launch stays pending for
    // the backend to perform once the environment runs.
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .some((tab) => tab.type === "agent-native"),
    ).toBe(false);
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-hidden")
        ?.pendingAgentLaunch,
    ).toBe(true);
  });

  test("falls back to the global default agent when the environment has none", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { platforms: { opencode: { mode: "native" } } },
    });
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: { ...state.config.global.agentSettings, defaultAgent: "opencode" },
        },
      },
    }));

    renderHiddenTerminal();

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore)
          .getState()
          .getAllTabs("env-hidden")
          .some((tab) => tab.type === "agent-native"),
      ).toBe(true);
    });
  });

  test("treats a whitespace-only stored prompt as no prompt", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
      initialPrompt: "   \n  ",
    });

    renderHiddenTerminal();

    await waitFor(() => {
      const agentTab = appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .find((tab) => tab.type === "agent-native");
      expect(agentTab).toBeDefined();
      // A blank stored prompt must not dispatch an empty turn to the agent.
      expect(agentTab?.initialPrompt).toBeUndefined();
    });
  });

  test("finds a backend-owned agent tab nested in a split pane without relaunching", async () => {
    setupDurableLaunchEnvironment({
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
    });
    // The agent lives in the second leaf of a split, so the check must walk the
    // whole tree rather than only the root leaf.
    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-hidden",
          {
            root: {
              kind: "split",
              id: "split-1",
              direction: "horizontal",
              sizes: [50, 50],
              children: [
                {
                  kind: "leaf",
                  id: "left",
                  tabs: [{ id: "plain-1", type: "plain" }],
                  activeTabId: "plain-1",
                },
                {
                  kind: "leaf",
                  id: "right",
                  tabs: [{ id: "agent-1", type: "agent-native" }],
                  activeTabId: "agent-1",
                },
              ],
            },
            activePaneId: "left",
            containerId: "container-hidden",
          },
        ],
      ]),
      hydration: new Map([["env-hidden", "done"]]),
      activeEnvironmentId: null,
    } as never);

    renderHiddenTerminal();

    await act(async () => {
      await Promise.resolve();
    });
    // The nested agent tab satisfies the launch: no second agent tab appears.
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .map((tab) => tab.id),
    ).toEqual(["plain-1", "agent-1"]);
  });

  test("keeps the newly selected environment's panes when switching environments", async () => {
    // App.tsx renders TerminalContainer without a `key`, so selecting a
    // different environment reuses this instance and changes environmentId and
    // containerId together. That is an environment switch, not a container
    // restart: the environment being switched *to* has been working in the
    // background and must not be reset out from under the user.
    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments)
        .set("env-hidden", {
          root: {
            kind: "leaf",
            id: "default",
            tabs: [{ id: "hidden-tab", type: "plain" as const }],
            activeTabId: "hidden-tab",
          },
          activePaneId: "default",
          containerId: "container-hidden",
        })
        .set("env-visible", {
          root: {
            kind: "leaf",
            id: "default",
            tabs: [
              { id: "visible-tab", type: "plain" as const },
              { id: "visible-agent-tab", type: "codex" as const },
            ],
            activeTabId: "visible-agent-tab",
          },
          activePaneId: "default",
          containerId: "container-visible",
        }),
    }));

    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toHaveLength(1);
    });

    rerender(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
      </TerminalProvider>,
    );

    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-visible")
        .map((tab) => tab.id),
    ).toEqual(["visible-tab", "visible-agent-tab"]);
    expect(
      appCommandStore(paneLayoutStore).getState().environments.get("env-visible")?.containerId,
    ).toBe("container-visible");
  });

  test("resets panes when the container id changes within one environment", async () => {
    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-hidden", {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "hidden-tab", type: "plain" as const },
            { id: "hidden-agent-tab", type: "codex" as const },
          ],
          activeTabId: "hidden-tab",
        },
        activePaneId: "default",
        containerId: "container-hidden",
      }),
    }));

    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toHaveLength(2);
    });

    // A genuine restart: same environment, new container. The old tabs point at
    // PTYs that no longer exist, so they still have to go.
    rerender(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-restarted"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-hidden")
        .map((tab) => tab.id),
    ).not.toContain("hidden-agent-tab");
  });

  test("renders the backend-owned setup session in a plain terminal", async () => {
    seedContainerSetupCommands();
    publishSetupTab();
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: true,
      startedAt: "2024-01-01T00:00:00.000Z",
      terminalRunning: true,
    });
    appCommandStore(claudeOptionsStore).setState({
      options: {},
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const envHidden = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(envHidden?.root.kind).toBe("leaf");
      if (!envHidden || envHidden.root.kind !== "leaf") {
        throw new Error("env-hidden root should be a leaf");
      }

      expect(envHidden.root.tabs).toHaveLength(1);
      expect(envHidden.root.tabs[0]?.type).toBe("plain");
      expect(envHidden.root.tabs[0]?.initialCommands).toBeUndefined();
      expect(envHidden.root.tabs[0]?.isSetupTab).toBe(true);
    });

    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-hidden")?.setupPhase ===
        "running",
    ).toBe(true);
  });

  test("waits for the backend to publish the setup tab rather than adding one", async () => {
    appCommandStore(environmentStore)
      .getState()
      .updateEnvironment("env-hidden", { setupPhase: "running" });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
    });
    const root = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden")?.root;
    expect(root?.kind === "leaf" ? root.tabs : []).toEqual([]);
    expect(screen.getByTestId("environment-tabs-shimmer")).toBeTruthy();
  });

  test("attaches a setup tab to a backend-owned setup session", async () => {
    appCommandStore(environmentStore)
      .getState()
      .updateEnvironment("env-hidden", { setupPhase: "running" });
    publishSetupTab();
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: true,
      startedAt: "2024-01-01T00:00:00.000Z",
      terminalRunning: true,
    });
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
    }));

    appCommandStore(claudeOptionsStore).setState({
      options: {},
    });

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(getEnvironmentSetupSessionMock).toHaveBeenCalledWith("env-hidden");
    });

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().hydration.get("env-hidden")).toBe("done");
    });

    await waitFor(() => {
      const envHidden = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(envHidden?.root.kind).toBe("leaf");
      if (!envHidden || envHidden.root.kind !== "leaf") {
        throw new Error("env-hidden root should be a leaf");
      }

      expect(envHidden.root.tabs).toHaveLength(1);
      expect(envHidden.root.tabs[0]?.type).toBe("plain");
      expect(envHidden.root.tabs[0]?.isSetupTab).toBe(true);
      expect(envHidden.root.tabs[0]?.initialCommands).toBeUndefined();
      expect(
        appCommandStore(terminalSessionStore)
          .getState()
          .sessions.get(createSessionKey("container-hidden", "default", "env-hidden"))?.sessionId,
      ).toBe("env-hidden:setup");
    });
  });

  test("keeps an unbound setup tab intact while backend session binding retries", async () => {
    awaitEnvironmentSetupSessionMock
      .mockRejectedValueOnce(new Error("bind unavailable"))
      .mockImplementationOnce(() => new Promise(() => {}));
    seedUnboundSetupTab();
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(
      () => {
        expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(2);
      },
      { timeout: 2_000 },
    );
    expect(
      appCommandStore(terminalSessionStore)
        .getState()
        .sessions.get(createSessionKey("container-hidden", "default", "env-hidden")),
    ).toBeUndefined();
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([
      { id: "default", type: "plain", isSetupTab: true },
    ]);
  });

  test("retries a transient setup-session lookup failure without a reconnect", async () => {
    awaitEnvironmentSetupSessionMock
      .mockRejectedValueOnce(new Error("temporary bridge failure"))
      .mockResolvedValueOnce({
        environmentId: "env-hidden",
        sessionId: "env-hidden:setup",
        startedAt: "2026-08-05T00:00:00.000Z",
        running: true,
        terminalRunning: true,
      });
    seedUnboundSetupTab();

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(
      () => {
        expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(2);
        expect(
          appCommandStore(terminalSessionStore)
            .getState()
            .sessions.get(createSessionKey("container-hidden", "default", "env-hidden"))?.sessionId,
        ).toBe("env-hidden:setup");
      },
      { timeout: 2_000 },
    );
  });

  test("settles an unavailable setup session after the bounded retry budget", async () => {
    awaitEnvironmentSetupSessionMock
      .mockRejectedValueOnce(new Error("bridge unavailable 1"))
      .mockRejectedValueOnce(new Error("bridge unavailable 2"))
      .mockRejectedValueOnce(new Error("bridge unavailable 3"));
    seedUnboundSetupTab();

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(
      () => {
        expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(3);
        expect(
          appCommandStore(paneLayoutStore)
            .getState()
            .getAllTabs("env-hidden")
            .some((tab) => tab.isSetupTab),
        ).toBe(false);
      },
      { timeout: 2_000 },
    );
  });

  test("cancels a pending setup-session retry when unmounted", async () => {
    awaitEnvironmentSetupSessionMock.mockRejectedValueOnce(new Error("bridge unavailable"));
    seedUnboundSetupTab();

    // The retry callback's only effect is a `setState` that React discards on an
    // unmounted tree, so "the retry never ran" is true whether or not the
    // lifecycle cleanup cancelled it. Assert on the scheduled handle instead.
    const timers = installTimerProbe([SETUP_SESSION_BIND_RETRY_DELAY_MS]);
    try {
      const rendered = renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId="container-hidden"
            isContainerRunning
            isActive={false}
          />
        </TerminalProvider>,
      );

      await waitFor(() => {
        expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
        expect(timers.swallowed).toHaveLength(1);
      });

      rendered.unmount();

      expect(timers.cleared).toContain(timers.swallowed[0]!.handle);
    } finally {
      timers.restore();
    }

    expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
  });

  test("retries a transient setup-session lookup failure on stream reconnect", async () => {
    let reconnect: (() => void) | undefined;
    listenMock.mockImplementation(async (event: string, handler: () => void) => {
      if (event === NATIVE_EVENT_STREAM_CONNECTED_EVENT) reconnect = handler;
      return () => undefined;
    });
    awaitEnvironmentSetupSessionMock
      .mockRejectedValueOnce(new Error("temporary bridge failure"))
      .mockResolvedValueOnce({
        environmentId: "env-hidden",
        sessionId: "env-hidden:setup",
        startedAt: "2026-08-05T00:00:00.000Z",
        running: true,
        terminalRunning: true,
      });
    seedUnboundSetupTab();

    // Own the ordinary backoff timer so it can never fire. Without this the
    // 250ms retry produces the same second lookup, and the test stays green
    // even with the whole reconnect listener deleted.
    const timers = installTimerProbe([SETUP_SESSION_BIND_RETRY_DELAY_MS]);
    try {
      renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId="container-hidden"
            isContainerRunning
            isActive={false}
          />
        </TerminalProvider>,
      );

      await waitFor(() => {
        expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
        expect(timers.swallowed).toHaveLength(1);
        expect(reconnect).toBeDefined();
      });
      act(() => reconnect?.());
      await waitFor(
        () => {
          expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(2);
          expect(
            appCommandStore(terminalSessionStore)
              .getState()
              .sessions.get(createSessionKey("container-hidden", "default", "env-hidden"))
              ?.sessionId,
          ).toBe("env-hidden:setup");
        },
        { timeout: 2_000 },
      );
    } finally {
      timers.restore();
    }
  });

  test("does not lose a reconnect while a failed setup-session lookup is in flight", async () => {
    let reconnect: (() => void) | undefined;
    let rejectLookup: ((error: Error) => void) | undefined;
    listenMock.mockImplementation(async (event: string, handler: () => void) => {
      if (event === NATIVE_EVENT_STREAM_CONNECTED_EVENT) reconnect = handler;
      return () => undefined;
    });
    awaitEnvironmentSetupSessionMock
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLookup = reject;
          }),
      )
      .mockResolvedValueOnce({
        environmentId: "env-hidden",
        sessionId: "env-hidden:setup",
        startedAt: "2026-08-05T00:00:00.000Z",
        running: true,
        terminalRunning: true,
      });
    seedUnboundSetupTab();

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
      expect(reconnect).toBeDefined();
      expect(rejectLookup).toBeDefined();
    });
    act(() => reconnect?.());

    // The reconnect landed while the lookup was still in flight, so the retry
    // the failure schedules must be immediate rather than the ordinary backoff:
    // the reconnect generation moved on under it. Owning only the backoff delay
    // makes "no 250ms timer was scheduled" the falsifiable assertion.
    const timers = installTimerProbe([SETUP_SESSION_BIND_RETRY_DELAY_MS]);
    try {
      await act(async () => {
        rejectLookup?.(new Error("bridge disconnected during lookup"));
      });

      expect(timers.swallowed).toEqual([]);
      expect(timers.delays).toContain(0);
    } finally {
      timers.restore();
    }

    await waitFor(
      () => {
        expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(2);
        expect(
          appCommandStore(terminalSessionStore)
            .getState()
            .sessions.get(createSessionKey("container-hidden", "default", "env-hidden"))?.sessionId,
        ).toBe("env-hidden:setup");
      },
      { timeout: 2_000 },
    );
  });

  test("continues setup-session binding when the reconnect listener rejects", async () => {
    listenMock.mockRejectedValueOnce(new Error("listener unavailable"));
    awaitEnvironmentSetupSessionMock.mockResolvedValueOnce({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      startedAt: "2026-08-05T00:00:00.000Z",
      running: true,
      terminalRunning: true,
    });
    seedUnboundSetupTab();

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(listenMock).toHaveBeenCalledWith(
        NATIVE_EVENT_STREAM_CONNECTED_EVENT,
        expect.any(Function),
      );
      expect(
        appCommandStore(terminalSessionStore)
          .getState()
          .sessions.get(createSessionKey("container-hidden", "default", "env-hidden"))?.sessionId,
      ).toBe("env-hidden:setup");
    });
  });

  test("releases a reconnect listener that resolves after unmount", async () => {
    const release = mock(() => undefined);
    let resolveListener: ((release: () => void) => void) | undefined;
    listenMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveListener = resolve;
        }),
    );

    const rendered = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(listenMock).toHaveBeenCalledWith(
        NATIVE_EVENT_STREAM_CONNECTED_EVENT,
        expect.any(Function),
      );
      expect(resolveListener).toBeDefined();
    });
    rendered.unmount();
    await act(async () => {
      resolveListener?.(release);
    });

    expect(release).toHaveBeenCalledTimes(1);
  });

  test("clears pending setup-session retries and binds the new environment when the environment id changes", async () => {
    awaitEnvironmentSetupSessionMock
      .mockRejectedValueOnce(new Error("bridge unavailable"))
      .mockResolvedValueOnce({
        environmentId: "env-visible",
        sessionId: "env-visible:setup",
        startedAt: "2026-08-05T00:00:00.000Z",
        running: true,
        terminalRunning: true,
      });
    seedUnboundSetupTab();
    seedUnboundSetupTabFor("env-visible", "container-visible");

    const timers = installTimerProbe([SETUP_SESSION_BIND_RETRY_DELAY_MS]);
    try {
      const { rerender } = renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId="container-hidden"
            isContainerRunning
            isActive={false}
          />
        </TerminalProvider>,
      );

      await waitFor(() => {
        expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledWith("env-hidden");
        expect(timers.swallowed).toHaveLength(1);
      });

      // A changed environment id is a lifecycle boundary, not an unmount: the
      // component keeps its refs, so the retry armed for the old environment has
      // to be cancelled here or it fires against the new one.
      rerender(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-visible"
            containerId="container-visible"
            isContainerRunning
            isActive={false}
          />
        </TerminalProvider>,
      );

      expect(timers.cleared).toContain(timers.swallowed[0]!.handle);

      await waitFor(() => {
        expect(
          appCommandStore(terminalSessionStore)
            .getState()
            .sessions.get(createSessionKey("container-visible", "default", "env-visible"))
            ?.sessionId,
        ).toBe("env-visible:setup");
      });
      expect(
        appCommandStore(terminalSessionStore)
          .getState()
          .sessions.get(createSessionKey("container-hidden", "default", "env-hidden")),
      ).toBeUndefined();
      expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(2);
      expect(timers.swallowed).toHaveLength(1);
    } finally {
      timers.restore();
    }
  });

  test("does not bind a setup session that resolves after the environment id changed", async () => {
    let resolveLookup: ((session: EnvironmentSetupSession) => void) | undefined;
    awaitEnvironmentSetupSessionMock.mockImplementationOnce(
      () =>
        new Promise<EnvironmentSetupSession>((resolve) => {
          resolveLookup = resolve;
        }),
    );
    seedUnboundSetupTab();

    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
      expect(resolveLookup).toBeDefined();
    });

    rerender(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await act(async () => {
      resolveLookup?.({
        environmentId: "env-hidden",
        sessionId: "env-hidden:setup",
        startedAt: "2026-08-05T00:00:00.000Z",
        running: true,
        terminalRunning: true,
      });
    });

    // The lookup belongs to a lifecycle the component has already left; writing
    // its result would resurrect a session key for an environment this container
    // no longer renders.
    expect(
      appCommandStore(terminalSessionStore)
        .getState()
        .sessions.get(createSessionKey("container-hidden", "default", "env-hidden")),
    ).toBeUndefined();
    expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
  });

  test("does not schedule a setup-session retry that fails after the environment id changed", async () => {
    let rejectLookup: ((error: Error) => void) | undefined;
    awaitEnvironmentSetupSessionMock.mockImplementationOnce(
      () =>
        new Promise<EnvironmentSetupSession>((_resolve, reject) => {
          rejectLookup = reject;
        }),
    );
    seedUnboundSetupTab();

    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
      expect(rejectLookup).toBeDefined();
    });

    rerender(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    const timers = installTimerProbe([SETUP_SESSION_BIND_RETRY_DELAY_MS]);
    try {
      await act(async () => {
        rejectLookup?.(new Error("bridge lost during environment change"));
      });

      expect(timers.swallowed).toEqual([]);
    } finally {
      timers.restore();
    }

    expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
    // The stale failure must not settle the old environment's tab either: a
    // settled tab with no session is what stale-tab cleanup retires.
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toEqual([
      { id: "default", type: "plain", isSetupTab: true },
    ]);
  });

  test("a stale setup-session bind does not release the in-flight entry of a newer bind for the same tab", async () => {
    let reconnect: (() => void) | undefined;
    listenMock.mockImplementation(async (event: string, handler: () => void) => {
      if (event === NATIVE_EVENT_STREAM_CONNECTED_EVENT) reconnect = handler;
      return () => undefined;
    });
    let rejectStaleLookup: ((error: Error) => void) | undefined;
    awaitEnvironmentSetupSessionMock
      .mockImplementationOnce(
        () =>
          new Promise<EnvironmentSetupSession>((_resolve, reject) => {
            rejectStaleLookup = reject;
          }),
      )
      .mockImplementationOnce(() => new Promise<EnvironmentSetupSession>(() => {}));
    // Setup is running for both environments, so pane-layout hydration leaves
    // the seeded setup tabs alone and the second bind stays genuinely unbound.
    appCommandStore(environmentStore)
      .getState()
      .updateEnvironment("env-hidden", { setupPhase: "running" });
    appCommandStore(environmentStore)
      .getState()
      .updateEnvironment("env-visible", { setupPhase: "running" });
    seedUnboundSetupTab();
    seedUnboundSetupTabFor("env-visible", "container-visible");

    const { rerender } = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-hidden"
          containerId="container-hidden"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(1);
      expect(rejectStaleLookup).toBeDefined();
    });

    // Both environments use the tab id "default", so the stale bind and the new
    // one key the same in-flight entry.
    rerender(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive={false}
        />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(2);
      expect(reconnect).toBeDefined();
    });

    // The stale bind settles last. Its `finally` only owns the in-flight entry
    // while the request token still matches; deleting the newer bind's entry
    // would let the next rebind start a duplicate concurrent lookup.
    await act(async () => {
      rejectStaleLookup?.(new Error("stale bridge failure"));
    });

    act(() => reconnect?.());
    await act(async () => {});

    expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(2);
  });

  test("grants a fresh setup-session retry budget when a reconnect follows an exhausted one", async () => {
    // Setup is still running, so stale-tab cleanup leaves the unbound setup tab
    // in place after the first budget is exhausted and a reconnect can reach it.
    appCommandStore(environmentStore)
      .getState()
      .updateEnvironment("env-hidden", { setupPhase: "running" });
    let reconnect: (() => void) | undefined;
    listenMock.mockImplementation(async (event: string, handler: () => void) => {
      if (event === NATIVE_EVENT_STREAM_CONNECTED_EVENT) reconnect = handler;
      return () => undefined;
    });
    for (let attempt = 0; attempt < MAX_SETUP_SESSION_BIND_ATTEMPTS * 2; attempt += 1) {
      awaitEnvironmentSetupSessionMock.mockRejectedValueOnce(
        new Error(`bridge unavailable ${attempt + 1}`),
      );
    }
    seedUnboundSetupTab();

    const timers = installTimerProbe([
      SETUP_SESSION_BIND_RETRY_DELAY_MS,
      SETUP_SESSION_BIND_RETRY_DELAY_MS * 2,
    ]);
    const fireNextBackoff = async (index: number) => {
      await waitFor(() => expect(timers.swallowed).toHaveLength(index + 1));
      await act(async () => {
        timers.swallowed[index]!.fire();
      });
    };

    try {
      renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-hidden"
            containerId="container-hidden"
            isContainerRunning
            isActive={false}
          />
        </TerminalProvider>,
      );

      await fireNextBackoff(0);
      await fireNextBackoff(1);
      await waitFor(() => {
        expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(
          MAX_SETUP_SESSION_BIND_ATTEMPTS,
        );
      });
      expect(timers.swallowed.map((timer) => timer.delay)).toEqual([
        SETUP_SESSION_BIND_RETRY_DELAY_MS,
        SETUP_SESSION_BIND_RETRY_DELAY_MS * 2,
      ]);

      // Exhaustion drops the attempt counter for the tab, so the reconnect that
      // follows starts a whole new budget rather than staying exhausted. The
      // first delay proves it: 250ms is attempt 1 of a fresh budget, not a
      // continuation of the old one.
      act(() => reconnect?.());
      await fireNextBackoff(2);
      await fireNextBackoff(3);

      await waitFor(() => {
        expect(awaitEnvironmentSetupSessionMock).toHaveBeenCalledTimes(
          MAX_SETUP_SESSION_BIND_ATTEMPTS * 2,
        );
      });
      expect(timers.swallowed.map((timer) => timer.delay)).toEqual([
        SETUP_SESSION_BIND_RETRY_DELAY_MS,
        SETUP_SESSION_BIND_RETRY_DELAY_MS * 2,
        SETUP_SESSION_BIND_RETRY_DELAY_MS,
        SETUP_SESSION_BIND_RETRY_DELAY_MS * 2,
      ]);
    } finally {
      timers.restore();
    }
  });

  test("rehydrates a running backend setup session for a local environment", async () => {
    publishSetupTab("env-hidden", null);
    getEnvironmentSetupSessionMock.mockResolvedValue({
      environmentId: "env-hidden",
      sessionId: "env-hidden:setup",
      running: true,
      startedAt: "2024-01-01T00:00:00.000Z",
      terminalRunning: true,
    });

    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((env) =>
        env.id === "env-hidden"
          ? {
              ...env,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupScriptsComplete: false,
              setupPhase: "running",
            }
          : env,
      ),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const envHidden = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(envHidden?.root.kind).toBe("leaf");
      if (!envHidden || envHidden.root.kind !== "leaf") {
        throw new Error("env-hidden root should be a leaf");
      }

      expect(envHidden.root.tabs).toHaveLength(1);
      expect(envHidden.root.tabs[0]?.isSetupTab).toBe(true);
      expect(envHidden.root.tabs[0]?.initialCommands).toBeUndefined();
    });

    expect(
      appCommandStore(terminalSessionStore)
        .getState()
        .sessions.get(createSessionKey(null, "default", "env-hidden"))?.sessionId,
    ).toBe("env-hidden:setup");
    expect(
      appCommandStore(environmentStore).getState().getEnvironmentById("env-hidden")?.setupPhase ===
        "running",
    ).toBe(true);
  });

  test("auto-resolves a ready local environment whose setup completed in a prior session", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((environment) =>
        environment.id === "env-hidden"
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupScriptsComplete: true,
            }
          : environment,
      ),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(
        appCommandStore(environmentStore).getState().getEnvironmentById("env-hidden")
          ?.setupPhase !== "pending",
      ).toBe(true);
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-hidden")).toMatchObject([
        { type: "plain" },
      ]);
    });
    expect(ensureEnvironmentSetupMock).not.toHaveBeenCalled();
    expect(getSetupCommandsMock).not.toHaveBeenCalled();
  });

  test("removes a stale blank setup placeholder after setup has completed", async () => {
    appCommandStore(paneLayoutStore).setState((state) => {
      const environments = new Map(state.environments);
      environments.set("env-hidden", {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "default", type: "plain", isSetupTab: true },
            {
              id: "codex",
              type: "agent-native",
              nativeAgentData: { environmentId: "env-hidden", isLocal: true },
            },
          ],
          activeTabId: "default",
        },
        activePaneId: "default",
        containerId: null,
      });
      return { ...state, environments };
    });
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((env) =>
        env.id === "env-hidden"
          ? {
              ...env,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupScriptsComplete: true,
            }
          : env,
      ),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const envHidden = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(envHidden?.root.kind).toBe("leaf");
      if (!envHidden || envHidden.root.kind !== "leaf") {
        throw new Error("env-hidden root should be a leaf");
      }

      expect(envHidden.root.tabs).toHaveLength(1);
      expect(envHidden.root.tabs[0]?.type).toBe("agent-native");
      expect(envHidden.root.tabs[0]?.isSetupTab).toBeUndefined();
    });
    expect(ensureEnvironmentSetupMock).not.toHaveBeenCalled();
  });

  test("does not persist completion when backend setup re-run fails", async () => {
    ensureEnvironmentSetupMock.mockRejectedValue(new Error("unavailable"));

    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((env) =>
        env.id === "env-hidden"
          ? {
              ...env,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/env-hidden-worktree",
              setupScriptsComplete: false,
            }
          : env,
      ),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-hidden" containerId={null} isActive={false} />
      </TerminalProvider>,
    );

    await waitFor(() => {
      const envHidden = appCommandStore(paneLayoutStore).getState().environments.get("env-hidden");
      expect(envHidden?.root.kind).toBe("leaf");
      if (!envHidden || envHidden.root.kind !== "leaf") {
        throw new Error("env-hidden root should be a leaf");
      }

      expect(envHidden.root.tabs).toHaveLength(1);
      expect(envHidden.root.tabs[0]?.type).toBe("plain");
      expect(envHidden.root.tabs[0]?.isSetupTab).toBeUndefined();
    });

    expect(markSetupScriptsCompleteMock).not.toHaveBeenCalled();
  });

  test("selects and closes tabs only in the active pane and ignores invalid indices", async () => {
    function TabCommandHarness() {
      const { selectTab, closeActiveTab } = useTerminalContext();
      const didRunRef = useRef(false);
      useEffect(() => {
        if (!selectTab || !closeActiveTab || didRunRef.current) return;
        didRunRef.current = true;
        selectTab(-2);
        selectTab(99);
        selectTab(0);
        closeActiveTab();
      }, [closeActiveTab, selectTab]);
      return null;
    }

    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-visible", {
        root: {
          kind: "split",
          id: "split",
          direction: "horizontal",
          sizes: [50, 50],
          depth: 1,
          children: [
            {
              kind: "leaf",
              id: "left",
              tabs: [{ id: "left-only", type: "plain" }],
              activeTabId: "left-only",
            },
            {
              kind: "leaf",
              id: "right",
              tabs: [
                { id: "right-first", type: "plain" },
                { id: "right-second", type: "plain" },
              ],
              activeTabId: "right-second",
            },
          ],
        },
        activePaneId: "right",
        containerId: "container-visible",
      }),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
        <TabCommandHarness />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore)
          .getState()
          .getPane("left", "env-visible")
          ?.tabs.map((tab) => tab.id),
      ).toEqual(["left-only"]);
      expect(
        appCommandStore(paneLayoutStore)
          .getState()
          .getPane("right", "env-visible")
          ?.tabs.map((tab) => tab.id),
      ).toEqual(["right-second"]);
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("right", "env-visible")?.activeTabId,
      ).toBe("right-second");
    });
  });

  test("LAST_TAB_INDEX selects the active pane's last visible tab, past a design's agent", async () => {
    function LastTabHarness() {
      const { selectTab } = useTerminalContext();
      const didRunRef = useRef(false);
      useEffect(() => {
        if (!selectTab || didRunRef.current) return;
        didRunRef.current = true;
        selectTab(LAST_TAB_INDEX);
      }, [selectTab]);
      return null;
    }

    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-visible", {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "first", type: "plain" },
            { id: "design", type: "design-canvas", designCanvasData: { canvasId: "c1" } },
            { id: "design-agent", type: "plain", embeddedIn: "design" },
          ],
          activeTabId: "first",
        },
        activePaneId: "default",
        containerId: "container-visible",
      }),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
        <LastTabHarness />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getPane("default", "env-visible")?.activeTabId,
      ).toBe("design");
    });
  });

  test("pull request creation validates refs, deduplicates and focuses reopened tabs at the limit", async () => {
    const ref = { owner: "acme", repo: "repo", number: 7 };
    const results: boolean[] = [];
    function PullRequestHarness() {
      const { createTab } = useTerminalContext();
      return (
        <>
          <button
            onClick={() =>
              results.push(createTab!("pull-request", { pullRequest: { ref, view: "code" } }))
            }
          >
            Open PR
          </button>
          <button
            onClick={() =>
              results.push(createTab!("pull-request", { pullRequest: { ref, view: "timeline" } }))
            }
          >
            Reopen PR
          </button>
          <button
            onClick={() =>
              results.push(
                createTab!("pull-request", { pullRequest: { ref: { ...ref, number: 0 } } }),
              )
            }
          >
            Invalid PR
          </button>
          <button
            onClick={() =>
              results.push(
                createTab!("pull-request", { pullRequest: { ref: { ...ref, number: 8 } } }),
              )
            }
          >
            Another PR
          </button>
        </>
      );
    }
    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
        <PullRequestHarness />
      </TerminalProvider>,
    );
    await waitFor(() =>
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible")).toHaveLength(1),
    );
    fireEvent.click(screen.getByText("Invalid PR"));
    expect(results).toEqual([false]);
    fireEvent.click(screen.getByText("Open PR"));
    await waitFor(() =>
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible")).toHaveLength(2),
    );
    const store = appCommandStore(paneLayoutStore).getState();
    const tab = store.getAllTabs("env-visible").find((t) => t.type === "pull-request")!;
    expect(tab.pullRequestData).toMatchObject({ ref, view: "code" });
    const pane = store.findPaneWithTab(tab.id, "env-visible")!;
    act(() => {
      for (let i = 2; i < MAX_TABS; i++)
        store.addTab(pane.id, { id: `filler-${i}`, type: "plain" }, "env-visible");
    });
    fireEvent.click(screen.getByText("Another PR"));
    expect(results.at(-1)).toBe(false);
    fireEvent.click(screen.getByText("Reopen PR"));
    await waitFor(() =>
      expect(
        appCommandStore(paneLayoutStore).getState().getPane(pane.id, "env-visible")?.activeTabId,
      ).toBe(tab.id),
    );
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible")).toHaveLength(
      MAX_TABS,
    );
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-visible")
        .find((t) => t.id === tab.id)?.pullRequestData,
    ).toMatchObject({ view: "timeline", openRequest: 1 });
    expect(results).toEqual([false, true, false, true]);
  });

  test("one-shot commands keep local focus but never enter pane state or require a terminal mount", async () => {
    startTabLaunch.mockClear();
    function Run() {
      const { createTab } = useTerminalContext();
      return (
        <button
          onClick={() =>
            createTab?.("plain", { tabId: "run-once", initialCommands: ["one", "two"] })
          }
        >
          Run once
        </button>
      );
    }
    try {
      renderInAppCommandScope(
        <TerminalProvider>
          <TerminalContainer
            environmentId="env-visible"
            containerId="container-visible"
            isContainerRunning
            isActive
          />
          <Run />
        </TerminalProvider>,
      );
      const panes = appCommandStore(paneLayoutStore);
      await waitFor(() => expect(panes.getState().getAllTabs("env-visible").length).toBe(1));
      act(() => screen.getByRole("button", { name: "Run once" }).click());
      await waitFor(() =>
        expect(startTabLaunch).toHaveBeenCalledWith(
          expect.objectContaining({
            ...launchOwner,
            environmentId: "env-visible",
            tabId: "run-once",
            command: "one && two",
            tabType: "plain",
          }),
        ),
      );
      expect(
        appCommandStore(tabLaunchStore).getState().launches.get("env-visible")?.[0]?.focused,
      ).toBe(true);
      expect(
        panes
          .getState()
          .getAllTabs("env-visible")
          .some((tab) => tab.initialCommands || tab.id === "run-once"),
      ).toBe(false);
      expect(startTabLaunch).toHaveBeenCalledTimes(1);
      // Each launch is its own request: keying it by the tab id would replay an
      // earlier launch of a closed tab that reused the id.
      const sent = (startTabLaunch.mock.calls[0] as unknown[])[0] as { requestId?: string };
      expect(sent.requestId).toEqual(expect.any(String));
      expect(sent.requestId).not.toBe("run-once");
    } finally {
      resetTabLaunches();
    }
  });

  test("keeps the shared tab count synchronized as pane tabs change", async () => {
    function TabCountHarness() {
      const { createTab, tabCount } = useTerminalContext();
      return (
        <div>
          <output data-testid="shared-tab-count">{tabCount}</output>
          <button type="button" onClick={() => createTab?.("plain")}>
            Add tab through context
          </button>
        </div>
      );
    }

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
        <TabCountHarness />
      </TerminalProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("shared-tab-count").textContent).toBe("1"));
    act(() => screen.getByRole("button", { name: "Add tab through context" }).click());
    await waitFor(() => expect(screen.getByTestId("shared-tab-count").textContent).toBe("2"));
  });

  test("creates and persists a design's native agent directly inside its host at capacity", async () => {
    const environmentId = "env-hidden";
    const canvasId = "00000000-0000-4000-8000-000000000001";
    const sourceTabs: TabInfo[] = Array.from({ length: MAX_TABS - 1 }, (_, index) => ({
      id: `plain-${index}`,
      type: "plain",
    }));
    const baseline: PersistedPaneLayout = {
      version: PANE_LAYOUT_VERSION,
      environmentId,
      revision: 1,
      containerId: "container-hidden",
      activePaneId: "default",
      root: { kind: "leaf", id: "default", activeTabId: "plain-0", tabs: sourceTabs },
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    getPaneLayoutMock.mockResolvedValue(baseline);
    const store = appCommandStore(paneLayoutStore);
    const results: boolean[] = [];
    function CreateDesignHarness() {
      const { createTab, tabCount } = useTerminalContext();
      return (
        <button
          type="button"
          disabled={tabCount !== MAX_TABS - 1 || !createTab}
          onClick={() => {
            if (!createTab) return;
            results.push(
              createTab("design-canvas", { canvasId, tabId: "design", designPlacement: "current" }),
            );
            results.push(
              createTab("codex", { tabId: "agent", agentLaunchMode: "native", embedIn: "design" }),
            );
            results.push(
              createTab("codex", {
                tabId: "second-agent",
                agentLaunchMode: "native",
                embedIn: "design",
              }),
            );
            results.push(
              createTab("codex", {
                tabId: "orphan",
                agentLaunchMode: "native",
                embedIn: "missing",
              }),
            );
          }}
        >
          Create design and agent
        </button>
      );
    }
    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId={environmentId}
          containerId="container-hidden"
          isContainerRunning
          isActive
        />
        <CreateDesignHarness />
      </TerminalProvider>,
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: "Create design and agent",
    });
    await waitFor(() => expect(submit.disabled).toBe(false));
    const published: TabInfo[][] = [];
    const unsubscribe = store.subscribe((state) => published.push(state.getAllTabs(environmentId)));
    let revision = baseline.revision;
    const save = mock(
      async (_id: string, layout: Parameters<typeof realBackend.savePaneLayout>[1]) => ({
        ...baseline,
        ...layout,
        revision: ++revision,
      }),
    );
    const stopPersistence = startPaneLayoutPersistence({ save, load: getPaneLayoutMock });
    try {
      fireEvent.click(submit);
      expect(results).toEqual([true, true, false, false]);
      expect(store.getState().getActivePane(environmentId)?.activeTabId).toBe("design");
      await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
      const saved = save.mock.calls.map(([, layout]) =>
        getAllLeaves(layout.root as PaneNode).flatMap((pane) => pane.tabs),
      );
      for (const snapshots of [published, saved]) {
        expect(snapshots.every((tabs) => countTabsTowardLimit(tabs) <= MAX_TABS)).toBe(true);
        expect(snapshots.find((tabs) => tabs.some((tab) => tab.id === "agent"))).toContainEqual(
          expect.objectContaining({ id: "agent", embeddedIn: "design" }),
        );
      }
    } finally {
      unsubscribe();
      stopPersistence();
    }
  });

  test("an obscured pane ignores numbered shortcuts beyond its visible tabs", async () => {
    const onReveal = mock(() => {});
    const environmentId = "env-visible";
    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set(environmentId, {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "first", type: "plain" },
            { id: "design", type: "design-canvas", designCanvasData: { canvasId: "c1" } },
            {
              id: "agent",
              type: "agent-native",
              embeddedIn: "design",
              nativeAgentData: { platform: "codex", environmentId },
            },
          ],
          activeTabId: "first",
        },
        activePaneId: "default",
        containerId: "container-visible",
      }),
    }));
    function SelectionHarness() {
      const { selectTab } = useTerminalContext();
      return (
        <>
          <button type="button" disabled={!selectTab} onClick={() => selectTab?.(2)}>
            Select third tab
          </button>
          <button type="button" onClick={() => selectTab?.(1)}>
            Select second tab
          </button>
        </>
      );
    }
    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId={environmentId}
          containerId="container-visible"
          isContainerRunning
          isActive
          obscured
          onReveal={onReveal}
        />
        <SelectionHarness />
      </TerminalProvider>,
    );
    const third = screen.getByRole<HTMLButtonElement>("button", { name: "Select third tab" });
    await waitFor(() => expect(third.disabled).toBe(false));
    fireEvent.click(third);
    expect(onReveal).not.toHaveBeenCalled();
    expect(
      appCommandStore(paneLayoutStore).getState().getActivePane(environmentId)?.activeTabId,
    ).toBe("first");
    fireEvent.click(screen.getByRole("button", { name: "Select second tab" }));
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(
      appCommandStore(paneLayoutStore).getState().getActivePane(environmentId)?.activeTabId,
    ).toBe("design");
  });

  test("an obscured container reveals itself for context tabs and ignores close requests", async () => {
    const onReveal = mock(() => {});
    function ObscuredHarness() {
      const { createTab, selectTab, createFileTab, closeActiveTab, tabCount } =
        useTerminalContext();
      return (
        <div>
          <button type="button" onClick={() => selectTab?.(0)}>
            Select obscured tab
          </button>
          <button type="button" onClick={() => createFileTab?.("src/App.tsx")}>
            Open obscured file
          </button>
          <output data-testid="obscured-tab-count">{tabCount}</output>
          <button type="button" onClick={() => createTab?.("plain")}>
            Add tab while obscured
          </button>
          <button type="button" onClick={() => closeActiveTab?.()}>
            Close tab while obscured
          </button>
        </div>
      );
    }

    const view = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
          obscured
          onReveal={onReveal}
        />
        <ObscuredHarness />
      </TerminalProvider>,
    );

    await waitFor(() => expect(screen.getByTestId("obscured-tab-count").textContent).toBe("1"));
    act(() => screen.getByRole("button", { name: "Close tab while obscured" }).click());
    fireEvent.keyDown(window, { key: "w", metaKey: true });
    expect(onReveal).not.toHaveBeenCalled();

    act(() => screen.getByRole("button", { name: "Add tab while obscured" }).click());
    await waitFor(() => expect(screen.getByTestId("obscured-tab-count").textContent).toBe("2"));
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("pane-tree-active").textContent).toBe("false");
    act(() => screen.getByRole("button", { name: "Select obscured tab" }).click());
    act(() => screen.getByRole("button", { name: "Open obscured file" }).click());
    expect(onReveal).toHaveBeenCalledTimes(3);
    const menuClose = listenMock.mock.calls.find(([event]) => event === "menu-close-tab")?.[1] as
      (() => void) | undefined;
    expect(menuClose).toBeDefined();
    const count = appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible").length;
    act(() => menuClose?.());
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible")).toHaveLength(
      count,
    );
    view.rerender(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
          onReveal={onReveal}
        />
        <ObscuredHarness />
      </TerminalProvider>,
    );
    expect(screen.getByTestId("pane-tree-active").textContent).toBe("true");
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible")).toHaveLength(
      count,
    );
  });

  test("normalizes an absolute container path before creating a file tab", async () => {
    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
        <MessageMarkdown content="[Open file](/workspace/src/App.tsx)" />
      </TerminalProvider>,
    );

    beginTabLaunch("env-visible", { tabId: "delayed-agent", title: "Run", surface: "agent" });
    fireEvent.click(screen.getByRole("link", { name: "Open file" }));
    expect(
      appCommandStore(tabLaunchStore).getState().launches.get("env-visible")?.[0]?.focused,
    ).toBe(false);
    resetTabLaunches();

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible")).toContainEqual(
        expect.objectContaining({
          type: "file",
          fileData: expect.objectContaining({
            filePath: "src/App.tsx",
            containerId: "container-visible",
          }),
        }),
      );
    });
  });

  test("normalizes an absolute local worktree path before creating a file tab", async () => {
    appCommandStore(environmentStore).getState().updateEnvironment("env-visible", {
      containerId: null,
      environmentType: "local",
      worktreePath: "/tmp/env-visible-worktree",
    });

    function OpenFileHarness() {
      const { createFileTab } = useTerminalContext();
      const didRunRef = useRef(false);
      useEffect(() => {
        if (!createFileTab || didRunRef.current) return;
        didRunRef.current = true;
        createFileTab("/tmp/env-visible-worktree/src/App.tsx");
      }, [createFileTab]);
      return null;
    }

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-visible" containerId={null} isActive />
        <OpenFileHarness />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible")).toContainEqual(
        expect.objectContaining({
          type: "file",
          fileData: expect.objectContaining({
            filePath: "src/App.tsx",
            worktreePath: "/tmp/env-visible-worktree",
            isLocalEnvironment: true,
          }),
        }),
      );
    });
  });

  test("opens a file requested from the project board once its environment is active", async () => {
    appCommandStore(environmentStore).getState().updateEnvironment("env-visible", {
      containerId: null,
      environmentType: "local",
      worktreePath: "/tmp/env-visible-worktree",
    });
    appCommandStore(filesPanelStore)
      .getState()
      .requestFileOpen({
        environmentId: "env-visible",
        filePath: "src/App.tsx",
        options: { isDiff: true, gitStatus: "?" },
      });

    appCommandStore(filesPanelStore)
      .getState()
      .requestFileOpen({ environmentId: "env-visible", filePath: "README.md" });
    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-visible" containerId={null} isActive />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible")).toContainEqual(
        expect.objectContaining({
          type: "file",
          fileData: expect.objectContaining({ filePath: "src/App.tsx", isDiff: true }),
        }),
      );
    });
    await waitFor(() => {
      expect(appCommandStore(filesPanelStore).getState().pendingFileOpens).toEqual([]);
      expect(
        appCommandStore(paneLayoutStore)
          .getState()
          .getAllTabs("env-visible")
          .filter((tab) => tab.type === "file")
          .map((tab) => tab.fileData?.filePath),
      ).toEqual(["src/App.tsx", "README.md"]);
    });
  });

  test("leaves a file requested for another environment pending", async () => {
    appCommandStore(environmentStore).getState().updateEnvironment("env-visible", {
      containerId: null,
      environmentType: "local",
      worktreePath: "/tmp/env-visible-worktree",
    });
    const request = { environmentId: "env-other", filePath: "README.md" };
    appCommandStore(filesPanelStore).getState().requestFileOpen(request);

    const view = renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer environmentId="env-visible" containerId={null} isActive />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(
        appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible").length,
      ).toBeGreaterThan(0);
    });
    expect(appCommandStore(filesPanelStore).getState().pendingFileOpens).toEqual([request]);
    expect(
      appCommandStore(paneLayoutStore)
        .getState()
        .getAllTabs("env-visible")
        .some((tab) => tab.type === "file"),
    ).toBe(false);
    act(() => view.unmount());
    appCommandStore(filesPanelStore).getState().clearPendingFileOpen(request);
  });

  test("rejects a file tab path outside the active workspace", async () => {
    function OpenFileHarness() {
      const { createFileTab } = useTerminalContext();
      const didRunRef = useRef(false);
      useEffect(() => {
        if (!createFileTab || didRunRef.current) return;
        didRunRef.current = true;
        createFileTab("/etc/passwd");
      }, [createFileTab]);
      return null;
    }

    mockToastError.mockClear();
    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
        <OpenFileHarness />
      </TerminalProvider>,
    );

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("Could not open file", {
        description: "The link does not point to a file inside this workspace.",
      });
    });
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-visible")).toHaveLength(1);
  });

  /**
   * A Multi Review workflow outlives the tab that launched it, so the launcher
   * reattaches to an already-active one rather than failing. Asking for a
   * workflow that is still on screen must surface that tab instead of stacking
   * a second copy of the same workflow.
   */
  test("reveals an open Multi Review tab instead of duplicating its workflow", async () => {
    const results: boolean[] = [];
    function MultiReviewReattachHarness() {
      const { createTab } = useTerminalContext();
      const didRunRef = useRef(false);
      useEffect(() => {
        if (!createTab || didRunRef.current) return;
        didRunRef.current = true;
        results.push(createTab("multi-review", { multiReviewId: "workflow-1" }));
        // The reviewer transcript is a different view of the same workflow, so
        // it stays a tab of its own rather than folding into the overview.
        results.push(
          createTab("multi-review", {
            multiReviewId: "workflow-1",
            multiReviewReviewerId: "reviewer-1",
          }),
        );
      }, [createTab]);
      return null;
    }

    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-visible", {
        root: {
          kind: "split",
          id: "split",
          direction: "horizontal",
          sizes: [50, 50],
          depth: 1,
          children: [
            {
              kind: "leaf",
              id: "left",
              tabs: [
                {
                  id: "open-multi-review",
                  type: "multi-review",
                  multiReviewTabData: { environmentId: "env-visible", workflowId: "workflow-1" },
                },
              ],
              activeTabId: "open-multi-review",
            },
            {
              kind: "leaf",
              id: "right",
              tabs: [{ id: "right-only", type: "plain" }],
              activeTabId: "right-only",
            },
          ],
        },
        activePaneId: "right",
        containerId: "container-visible",
      }),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
        <MultiReviewReattachHarness />
      </TerminalProvider>,
    );

    await waitFor(() => expect(results).toEqual([true, true]));
    const layout = appCommandStore(paneLayoutStore).getState();
    // The overview request reused the open tab and focused its pane; only the
    // reviewer transcript was actually added.
    expect(layout.getPane("left", "env-visible")?.tabs.map((tab) => tab.id)).toEqual([
      "open-multi-review",
    ]);
    expect(layout.getPane("left", "env-visible")?.activeTabId).toBe("open-multi-review");
    expect(layout.environments.get("env-visible")?.activePaneId).toBe("left");
    expect(
      layout
        .getPane("right", "env-visible")
        ?.tabs.filter((tab) => tab.type === "multi-review")
        .map((tab) => tab.multiReviewTabData?.reviewerId),
    ).toEqual(["reviewer-1"]);
  });

  test("focuses a caller-owned fix tab instead of duplicating it at the tab limit", async () => {
    const results: boolean[] = [];
    function FixTabReattachHarness() {
      const { createTab } = useTerminalContext();
      const didRunRef = useRef(false);
      useEffect(() => {
        if (!createTab || didRunRef.current) return;
        didRunRef.current = true;
        const options = {
          tabId: "multi-review-fix:workflow-1",
          activateExistingTab: true,
          agentLaunchMode: "native" as const,
          resumeSessionId: "provider-fix",
          requireExistingResumeSession: true,
        };
        results.push(createTab("codex", options));
        results.push(createTab("codex", options));
      }, [createTab]);
      return null;
    }

    const filler = Array.from({ length: MAX_TABS - 1 }, (_unused, index) => ({
      id: `filler-${index}`,
      type: "plain" as const,
    }));
    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-full", {
        root: {
          kind: "leaf",
          id: "only",
          tabs: [
            {
              id: "multi-review-fix:workflow-1",
              type: "agent-native",
              nativeAgentData: {
                platform: "codex",
                environmentId: "env-full",
                sessionId: "provider-fix",
                requireExistingResumeSession: true,
              },
            },
            ...filler,
          ],
          activeTabId: "filler-0",
        },
        activePaneId: "only",
        containerId: "container-full",
      }),
    }));
    mockToastError.mockClear();

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-full"
          containerId="container-full"
          isContainerRunning
          isActive
        />
        <FixTabReattachHarness />
      </TerminalProvider>,
    );

    await waitFor(() => expect(results).toEqual([true, true]));
    const pane = appCommandStore(paneLayoutStore).getState().getPane("only", "env-full");
    expect(pane?.tabs).toHaveLength(MAX_TABS);
    expect(pane?.tabs.filter((tab) => tab.id === "multi-review-fix:workflow-1")).toHaveLength(1);
    expect(pane?.activeTabId).toBe("multi-review-fix:workflow-1");
    expect(mockToastError).not.toHaveBeenCalled();
  });

  test("rejects a colliding caller-owned tab ID unless activation is explicitly allowed", async () => {
    const results: boolean[] = [];
    function DuplicateIdHarness() {
      const { createTab } = useTerminalContext();
      const didRunRef = useRef(false);
      useEffect(() => {
        if (!createTab || didRunRef.current) return;
        didRunRef.current = true;
        results.push(
          createTab("codex", {
            tabId: "existing-agent",
            agentLaunchMode: "native",
            resumeSessionId: "provider-fix",
          }),
        );
      }, [createTab]);
      return null;
    }

    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-visible", {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "existing-agent", type: "agent-native" },
            { id: "visible-tab", type: "plain" },
          ],
          activeTabId: "visible-tab",
        },
        activePaneId: "default",
        containerId: "container-visible",
      }),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
        <DuplicateIdHarness />
      </TerminalProvider>,
    );

    await waitFor(() => expect(results).toEqual([false]));
    const pane = appCommandStore(paneLayoutStore).getState().getPane("default", "env-visible");
    expect(pane?.tabs.filter((tab) => tab.id === "existing-agent")).toHaveLength(1);
    expect(pane?.activeTabId).toBe("visible-tab");
  });

  test("rejects activation when an inconsistent layout cannot locate the existing tab's pane", async () => {
    const results: boolean[] = [];
    function MissingPaneHarness() {
      const { createTab } = useTerminalContext();
      const didRunRef = useRef(false);
      useEffect(() => {
        if (!createTab || didRunRef.current) return;
        didRunRef.current = true;
        const originalFindPaneWithTab = appCommandStore(paneLayoutStore).getState().findPaneWithTab;
        appCommandStore(paneLayoutStore).setState({ findPaneWithTab: () => null });
        results.push(
          createTab("codex", {
            tabId: "existing-agent",
            activateExistingTab: true,
            agentLaunchMode: "native",
            resumeSessionId: "provider-fix",
          }),
        );
        appCommandStore(paneLayoutStore).setState({ findPaneWithTab: originalFindPaneWithTab });
      }, [createTab]);
      return null;
    }

    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-visible", {
        root: {
          kind: "leaf",
          id: "default",
          tabs: [
            { id: "existing-agent", type: "agent-native" },
            { id: "visible-tab", type: "plain" },
          ],
          activeTabId: "visible-tab",
        },
        activePaneId: "default",
        containerId: "container-visible",
      }),
    }));

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-visible"
          containerId="container-visible"
          isContainerRunning
          isActive
        />
        <MissingPaneHarness />
      </TerminalProvider>,
    );

    await waitFor(() => expect(results).toEqual([false]));
    expect(
      appCommandStore(paneLayoutStore).getState().getPane("default", "env-visible")?.activeTabId,
    ).toBe("visible-tab");
  });

  /**
   * Reuse is deliberately resolved *before* the tab limit, because surfacing a
   * tab that already exists adds nothing to the count. A full workspace is
   * exactly when reattaching matters most, so pin both halves: the open
   * workflow is still reachable at MAX_TABS, and a genuinely new one is still
   * refused there.
   */
  test("reattaches to an open Multi Review at the tab limit but still refuses a new one", async () => {
    const results: boolean[] = [];
    function TabLimitHarness() {
      const { createTab } = useTerminalContext();
      const didRunRef = useRef(false);
      useEffect(() => {
        if (!createTab || didRunRef.current) return;
        didRunRef.current = true;
        results.push(createTab("multi-review", { multiReviewId: "workflow-1" }));
        results.push(createTab("multi-review", { multiReviewId: "workflow-2" }));
      }, [createTab]);
      return null;
    }

    const filler = Array.from({ length: MAX_TABS - 1 }, (_unused, index) => ({
      id: `filler-${index}`,
      type: "plain" as const,
    }));
    appCommandStore(paneLayoutStore).setState((state) => ({
      environments: new Map(state.environments).set("env-full", {
        root: {
          kind: "leaf",
          id: "only",
          tabs: [
            {
              id: "open-multi-review",
              type: "multi-review",
              multiReviewTabData: { environmentId: "env-full", workflowId: "workflow-1" },
            },
            ...filler,
          ],
          activeTabId: "filler-0",
        },
        activePaneId: "only",
        containerId: "container-full",
      }),
    }));
    mockToastError.mockClear();

    renderInAppCommandScope(
      <TerminalProvider>
        <TerminalContainer
          environmentId="env-full"
          containerId="container-full"
          isContainerRunning
          isActive
        />
        <TabLimitHarness />
      </TerminalProvider>,
    );

    await waitFor(() => expect(results).toEqual([true, false]));
    const layout = appCommandStore(paneLayoutStore).getState();
    const pane = layout.getPane("only", "env-full");
    // Nothing was added: the reuse focused the existing tab and the second
    // request was rejected by the limit.
    expect(pane?.tabs).toHaveLength(MAX_TABS);
    expect(
      pane?.tabs
        .filter((tab) => tab.type === "multi-review")
        .map((tab) => tab.multiReviewTabData?.workflowId),
    ).toEqual(["workflow-1"]);
    expect(pane?.activeTabId).toBe("open-multi-review");
    // Reuse must stay silent; only the refused request warns.
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenLastCalledWith(
      "Tab limit reached",
      expect.objectContaining({
        description: `You can have up to ${MAX_TABS} tabs open. Close a tab and try again.`,
      }),
    );
  });
});
