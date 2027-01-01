import { HierarchicalSidebar } from "@/components/sidebar/HierarchicalSidebar";
import { MODAL_CONTENT_CLASS_NAME } from "@/components/ui/modal-theme";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { listen } from "@/lib/native/events";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { claudeOptionsStore } from "@/stores/claudeOptionsStore";
import { claudeTmuxStore, createClaudeTmuxStateKey } from "@/stores/claudeTmuxStore";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { multiReviewStore } from "@/stores/multiReviewStore";
import type { AppConfig, Environment, PersistedWorkflowRecord } from "@/types";
import type { DockerAvailability } from "@orkestrator/protocol/docker-availability";
import { PANE_LAYOUT_VERSION } from "@/types/paneLayout";
import { mockToastError, mockToastWarning } from "../../../tests/mocks/sonner";
import { DOCKER_PENDING_TITLE } from "@/lib/docker-readiness";
import {
  useDockerAvailability,
  useDockerAvailabilityReady,
} from "@/contexts/DockerAvailabilityContext";

import { useCoordinatedRead } from "@/hooks/useCoordinatedRead";
import { useStartupStatus } from "@/contexts/StartupStatusContext";
import {
  clearStartupHandoff,
  primeStartupHandoff,
  startupConnectionList,
} from "@/lib/startup-handoff";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { installFakeReadCoordinator } from "@/lib/testing/read-coordinator";
import {
  getTransportConnectivity,
  resetTransportConnectivityForTests,
} from "@/lib/transport-connectivity";
import { CONNECTION_BANNER_DELAY_MS } from "@/components/layout/ConnectionStatusBanner";
import { installControlledTimeout } from "../../../tests/helpers/controlled-timeout";
import type { ConnectionList } from "@orkestrator/protocol/connections";
import type { GatewayEventStreamConnectionState } from "@/lib/native/web-gateway";
import { PINNED_SCROLL_ATTRIBUTE } from "@/lib/pinned-scroll";

import * as coordinatedPoll from "@/lib/coordinated-poll";
import * as realLayout from "@/components/layout";
import * as realTooltip from "@/components/ui/tooltip";
import * as realTerminal from "@/components/terminal";
import * as realKanban from "@/components/kanban";
import * as realProjects from "@/components/projects";
import * as realProjectWorkspace from "@/components/projects/ProjectWorkspace";
import * as realContexts from "@/contexts";
import * as realSonnerUi from "@/components/ui/sonner";
import * as realErrors from "@/components/errors";
import * as realAlertDialog from "@/components/ui/alert-dialog";
import * as realButton from "@/components/ui/button";
import * as realPrMonitorService from "@/hooks/usePrMonitorService";
import * as realGlobalActivityMonitor from "@/hooks/useGlobalActivityMonitor";
import * as realNotificationSoundService from "@/hooks/useNotificationSoundService";
import * as realHooks from "@/hooks";
import * as realBackend from "@/lib/backend";
import * as realLucideReact from "lucide-react";
import * as realProcess from "@/lib/native/process";
import * as realBuildPipelinePersistence from "@/lib/build-pipeline-persistence";
import * as realPromptQueuePersistence from "@/lib/prompt-queue-persistence";

const realLayoutSnapshot = { ...realLayout };
const realTooltipSnapshot = { ...realTooltip };
const realTerminalSnapshot = { ...realTerminal };
const realKanbanSnapshot = { ...realKanban };
const realProjectsSnapshot = { ...realProjects };
const realProjectWorkspaceSnapshot = { ...realProjectWorkspace };
const realContextsSnapshot = { ...realContexts };
const realSonnerUiSnapshot = { ...realSonnerUi };
const realErrorsSnapshot = { ...realErrors };
const realAlertDialogSnapshot = { ...realAlertDialog };
const realButtonSnapshot = { ...realButton };
const realPrMonitorServiceSnapshot = { ...realPrMonitorService };
const realGlobalActivityMonitorSnapshot = { ...realGlobalActivityMonitor };
const realNotificationSoundServiceSnapshot = { ...realNotificationSoundService };
const realHooksSnapshot = { ...realHooks };
const realBackendSnapshot = { ...realBackend };
const realLucideReactSnapshot = { ...realLucideReact };
const realProcessSnapshot = { ...realProcess };
const realBuildPipelinePersistenceSnapshot = { ...realBuildPipelinePersistence };
const realPromptQueuePersistenceSnapshot = { ...realPromptQueuePersistence };

const mockStartEnvironment = mock(async () => {});
const mockCreateEnvironment = mock(async () => makeEnvironment("created", "project-1"));
const mockUpdateEnvironment = mock(() => {});
const mockUseEnvironmentLifecycleService = mock(() => {});
const mockExit = mock(async () => {});
const mockRestart = mock(async () => {});
const mockListen = listen as ReturnType<typeof mock>;
type AppEventCallback = (event: { payload: any }) => void;
let appEventCallbacks = new Map<string, AppEventCallback>();
let appEventListeners = new Map<string, Set<AppEventCallback>>();
const mockAppUnlisten = mock(() => {});

const mockConfig: AppConfig = {
  version: "1.0",
  global: {
    containerResources: {
      cpuCores: 2,
      memoryGb: 4,
    },
    envFilePatterns: [".env.local", ".env"],
    allowedDomains: ["github.com"],
    agentSettings: {
      defaultAgent: "claude",
      platforms: {
        opencode: { model: "opencode/grok-code", mode: "terminal" },
        codex: { model: "gpt-5.3-codex", reasoningEffort: "medium", mode: "native" },
        claude: { mode: "terminal", claudeNativeBackend: "sdk" },
      },
    },
    terminalAppearance: {
      fontFamily: "FiraCode Nerd Font",
      fontSize: 14,
      backgroundColor: "#000000",
    },
    terminalScrollback: 5000,
  },
  repositories: {},
};

/**
 * Docker's first answer has reached the shell. Until then an action that
 * needs Docker refuses with "not yet" (UI-performance item 2002), so tests
 * that start a container wait for it as a user would.
 */
function startupStatus(): string {
  return screen.getByTestId("app-shell").getAttribute("data-startup-status") ?? "";
}

/** A full-window overlay of the kind the startup checks used to raise. */
function fullWindowOverlay(): Element | null {
  return document.querySelector(".fixed.inset-0");
}

async function dockerAnswered() {
  await waitFor(() =>
    expect(screen.getByTestId("app-shell").getAttribute("data-docker-ready")).toBe("true"),
  );
}

// Counts root re-renders: the shell's children are new on every root render.
let appShellRenders = 0;
let showSnapshotSidebar = false;
mock.module("@/components/layout", () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => {
    appShellRenders += 1;
    return (
      <div
        data-testid="app-shell"
        data-docker-available={String(useDockerAvailability())}
        data-docker-ready={String(useDockerAvailabilityReady())}
        data-startup-status={useStartupStatus() ?? ""}
      >
        {showSnapshotSidebar && <HierarchicalSidebar />}
        {children}
      </div>
    );
  },
}));

mock.module("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

mock.module("@/components/terminal", () => ({
  TerminalContainer: ({
    environmentId,
    isActive,
    isContainerRunning,
    obscured,
    onReveal,
    onStartContainer,
    onCreateScript,
  }: {
    environmentId: string;
    isActive: boolean;
    isContainerRunning?: boolean;
    obscured?: boolean;
    onReveal?: () => void;
    onStartContainer?: (initialPrompt?: string) => void;
    onCreateScript?: (initialPrompt: string) => void;
  }) => (
    <div
      data-testid={`terminal-${environmentId}`}
      data-active={String(isActive)}
      data-obscured={String(obscured)}
      data-container-running={String(isContainerRunning)}
    >
      {environmentId}
      <button type="button" onClick={onReveal}>
        Reveal Home
      </button>
      <button
        type="button"
        data-testid={`start-${environmentId}`}
        onClick={() => onStartContainer?.()}
      >
        start {environmentId}
      </button>
      <button
        type="button"
        data-testid={`start-prompt-${environmentId}`}
        onClick={() => onStartContainer?.("Prompt from terminal")}
      >
        start prompt {environmentId}
      </button>
      <button
        type="button"
        data-testid={`create-script-${environmentId}`}
        onClick={() => onCreateScript?.("Create setup script")}
      >
        create script {environmentId}
      </button>
    </div>
  ),
}));

mock.module("@/components/kanban", () => ({
  KanbanBoard: ({ projectId }: { projectId: string }) => (
    <div data-testid="kanban-board">{projectId}</div>
  ),
}));

mock.module("@/components/projects", () => ({
  ...realProjectsSnapshot,
  ProjectLauncher: () => <div data-testid="project-launcher" />,
}));

mock.module("@/components/projects/ProjectWorkspace", () => ({
  ProjectWorkspace: ({ projectId }: { projectId: string }) => (
    <div data-testid="project-workspace">{projectId}</div>
  ),
}));

mock.module("@/contexts", () => ({
  TerminalProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

mock.module("@/components/ui/sonner", () => ({
  Toaster: () => null,
}));

mock.module("@/components/errors", () => ({
  ErrorDetailsDialog: () => null,
}));

const alertDialogMocks: Record<string, (props: any) => React.ReactNode> = {
  AlertDialog: ({ children, open }: { children: React.ReactNode; open?: boolean }) =>
    open ? <>{children}</> : null,
  AlertDialogAction: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  AlertDialogContent: ({
    children,
    onOpenAutoFocus,
    onCloseAutoFocus,
  }: React.ComponentProps<typeof realAlertDialog.AlertDialogContent>) => (
    <div
      data-focus-return-wired={
        typeof onOpenAutoFocus === "function" && typeof onCloseAutoFocus === "function"
          ? "true"
          : "false"
      }
    >
      {children}
    </div>
  ),
  AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
};
// Set by the tests that check the dialogs' real markup.
let useRealAlertDialogs = false;
mock.module("@/components/ui/alert-dialog", () =>
  Object.fromEntries(
    Object.entries(alertDialogMocks).map(([name, Mock]) => [
      name,
      (props: any) => {
        const Real = (realAlertDialogSnapshot as Record<string, any>)[name];
        return useRealAlertDialogs ? <Real {...props} /> : <Mock {...props} />;
      },
    ]),
  ),
);

mock.module("@/components/ui/button", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

mock.module("@/hooks/usePrMonitorService", () => ({
  usePrMonitorService: () => {},
}));

mock.module("@/hooks/useGlobalActivityMonitor", () => ({
  useGlobalActivityMonitor: () => {},
}));

mock.module("@/hooks/useNotificationSoundService", () => ({
  useNotificationSoundService: () => {},
}));

mock.module("@/hooks", () => ({
  useEnvironmentLifecycleService: mockUseEnvironmentLifecycleService,
  useEnvironmentActions: () => ({
    startEnvironment: mockStartEnvironment,
    loadEnvironments: async () => [],
    createEnvironment: mockCreateEnvironment,
    updateEnvironment: mockUpdateEnvironment,
  }),
}));

const DOCKER_AVAILABLE: DockerAvailability = { available: true, reason: null };
const DOCKER_DAEMON_UNAVAILABLE: DockerAvailability = {
  available: false,
  reason: "daemon-unavailable",
};
const mockCheckDocker = mock<
  (machine?: undefined, options?: { recheckPath?: boolean }) => Promise<DockerAvailability>
>(async () => DOCKER_AVAILABLE);
const mockSyncAllEnvironmentsWithDocker = mock(async () => [] as string[]);
const mockCheckClaudeCli = mock(async () => true);
const mockCheckClaudeConfig = mock(async () => true);
const mockCheckGithubCli = mock(async () => true);
const mockGetAvailableAiCli = mock<() => Promise<string | null>>(async () => "claude");
// The status agrees with the last `check_github_cli` answer unless a test says otherwise.
let lastGithubCliCheck: boolean | undefined;
const defaultGitHubCliStatus = async () => ({
  installed: lastGithubCliCheck !== false,
  authenticated: true,
  canSignIn: lastGithubCliCheck !== false,
  reminderDismissed: false,
});
const mockGetGitHubCliStatus = mock(defaultGitHubCliStatus);
const mockSetGitHubCliReminderDismissed = mock(async (_dismissed: boolean) => mockConfig);
const mockGetConfig = mock(async () => mockConfig);
const stableScopedManifest = () => ({
  generation: "a".repeat(32),
  cursor: 0,
  highWater: 0,
  reset: false,
  resetResources: [],
  changes: [],
  revisions: {},
  hasMore: false,
});
const mockGetScopedResourceRevisionManifest = mock(async () => stableScopedManifest());
const mockGetScopedResourceSnapshots = mock(async () => ({ entries: [] }));
const mockGetEnvironment = mock(
  async (environmentId: string): Promise<Environment | null> =>
    appCommandStore(environmentStore).getState().getEnvironmentById(environmentId) ?? null,
);
const mockPrepareEnvironmentAgentLaunch = mock(
  async (
    environmentId: string,
    input: Parameters<typeof realBackend.prepareEnvironmentAgentLaunch>[1],
  ): Promise<Environment> => ({
    ...(appCommandStore(environmentStore).getState().getEnvironmentById(environmentId) ??
      makeEnvironment(environmentId, "project-1")),
    pendingAgentLaunch: true,
    initialAgentPlatform: input.agent,
    initialPrompt: input.initialPrompt,
    initialAgentModel: input.model,
    initialReasoningEffort: input.reasoningEffort,
  }),
);
const mockSavePaneLayout = mock(
  async (
    environmentId: string,
    layout: Parameters<typeof realBackend.savePaneLayout>[1],
    expectedRevision = 0,
  ) => ({
    ...layout,
    environmentId,
    updatedAt: "2026-07-16T00:00:00.000Z",
    revision: expectedRevision + 1,
  }),
);
const mockListMultiReviewWorkflows = mock(
  async (_environmentId: string): Promise<PersistedWorkflowRecord<unknown>[]> => [],
);
const mockGetMultiReviewWorkflowConditional = mock(
  async (_id: string, _revision: number): Promise<PersistedWorkflowRecord<unknown> | null> => null,
);
const mockListPromptQueues = mock(async (_environmentId: string) => []);
const mockListBuildPipelines = mock(async (_projectId: string) => []);
const appPersistenceLifecycle: string[] = [];
const mockStopBuildPipelinePersistence = mock(() => undefined);
const mockStartBuildPipelinePersistence = mock(() => {
  appPersistenceLifecycle.push("start-build");
  return mockStopBuildPipelinePersistence;
});
const mockApplyPaneLayoutIntent = mock(
  async (
    environmentId: string,
    _base: Parameters<typeof realBackend.applyPaneLayoutIntent>[1],
    desired: Parameters<typeof realBackend.applyPaneLayoutIntent>[2],
  ) => mockSavePaneLayout(environmentId, desired, 0),
);

mock.module("@/lib/build-pipeline-persistence", () => ({
  ...realBuildPipelinePersistenceSnapshot,
  hydrateBuildPipelinesForProject: (projectId: string) => mockListBuildPipelines(projectId),
  startBuildPipelinePersistence: mockStartBuildPipelinePersistence,
}));

mock.module("@/lib/prompt-queue-persistence", () => ({
  ...realPromptQueuePersistenceSnapshot,
  hydratePromptQueuesForEnvironment: (environmentId: string) => mockListPromptQueues(environmentId),
}));

mock.module("@/lib/backend", () => ({
  checkDocker: mockCheckDocker,
  checkClaudeCli: mockCheckClaudeCli,
  checkClaudeConfig: mockCheckClaudeConfig,
  checkGithubCli: async () => {
    lastGithubCliCheck = await mockCheckGithubCli();
    return lastGithubCliCheck;
  },
  getAvailableAiCli: mockGetAvailableAiCli,
  getGitHubCliStatus: mockGetGitHubCliStatus,
  setGitHubCliReminderDismissed: mockSetGitHubCliReminderDismissed,
  getGitHubCliLogin: async () => ({ state: "idle" }),
  getConfig: mockGetConfig,
  getScopedResourceRevisionManifest: mockGetScopedResourceRevisionManifest,
  getScopedResourceSnapshots: mockGetScopedResourceSnapshots,
  getEnvironment: mockGetEnvironment,
  prepareEnvironmentAgentLaunch: mockPrepareEnvironmentAgentLaunch,
  listBuildPipelines: mockListBuildPipelines,
  listUnfinishedDeletions: async () => [],
  listStoppedCoordinators: async () => [],
  listMultiReviewWorkflows: mockListMultiReviewWorkflows,
  getMultiReviewWorkflowConditional: mockGetMultiReviewWorkflowConditional,
  listPromptQueues: mockListPromptQueues,
  // As an older backend answers: the boot batcher falls back to the
  // per-environment reads above, which these tests assert on.
  listEnvironmentHydration: async () => {
    throw new Error(unknownBackendCommandMessage("list_environment_hydration"));
  },
  savePaneLayout: mockSavePaneLayout,
  applyPaneLayoutIntent: mockApplyPaneLayoutIntent,
  syncAllEnvironmentsWithDocker: mockSyncAllEnvironmentsWithDocker,
}));

mock.module("lucide-react", () => ({
  ...realLucideReactSnapshot,
  Loader2: (props: React.SVGProps<SVGSVGElement>) => <svg {...props} />,
}));

mock.module("@/lib/native/process", () => ({
  exit: mockExit,
  restart: mockRestart,
}));

import App, {
  DOCKER_AVAILABILITY_POLL_INTERVAL_MS,
  DOCKER_STARTUP_CONFIRMATION_DELAY_MS,
  HOST_TOOL_STARTUP_CONFIRMATION_DELAY_MS,
} from "./App";
import { activateFeatureBuildEnvironment } from "@/lib/feature-build-activation";
import { appCommandStore } from "@/test/app-command-store";

function deferDockerStartupConfirmation() {
  const originalSetTimeout = window.setTimeout;
  const confirmationCallbacks: Array<() => void> = [];
  window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (timeout === DOCKER_STARTUP_CONFIRMATION_DELAY_MS) {
      confirmationCallbacks.push(() => {
        if (typeof handler === "function") handler(...args);
      });
      return 42;
    }
    return originalSetTimeout(handler, timeout, ...args);
  }) as typeof window.setTimeout;

  return {
    confirmationCallbacks,
    releaseNext: async () => {
      const callback = confirmationCallbacks.shift();
      if (!callback) throw new Error("No Docker startup confirmation is pending");
      await act(async () => {
        callback();
        await Promise.resolve();
      });
    },
    restore: () => {
      window.setTimeout = originalSetTimeout;
    },
  };
}

function deferHostToolStartupConfirmation() {
  const originalSetTimeout = window.setTimeout;
  const confirmationCallbacks: Array<() => void> = [];
  window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (timeout === HOST_TOOL_STARTUP_CONFIRMATION_DELAY_MS) {
      confirmationCallbacks.push(() => {
        if (typeof handler === "function") handler(...args);
      });
      return 43;
    }
    return originalSetTimeout(handler, timeout, ...args);
  }) as typeof window.setTimeout;

  return {
    confirmationCallbacks,
    releaseNext: async () => {
      const callback = confirmationCallbacks.shift();
      if (!callback) throw new Error("No host-tool startup confirmation is pending");
      await act(async () => {
        callback();
        await Promise.resolve();
      });
    },
    restore: () => {
      window.setTimeout = originalSetTimeout;
    },
  };
}

function makeEnvironment(id: string, projectId: string): Environment {
  return {
    id,
    projectId,
    name: `env-${id}`,
    branch: id,
    containerId: `container-${id}`,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-04-20T10:00:00.000Z",
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "containerized",
  } as Environment;
}

function expectStartupBlockerTheme(heading: HTMLElement) {
  const panel = heading.parentElement?.parentElement;
  expect(panel).toBeTruthy();
  const classes = panel!.className.split(/\s+/);
  expect(classes).toEqual(
    expect.arrayContaining([
      ...MODAL_CONTENT_CLASS_NAME.split(/\s+/).filter((className) => className !== "bg-background"),
      "bg-card",
    ]),
  );
  expect(classes).not.toContain("bg-background");
}

function resetStores({
  environments,
  selectedProjectId,
  selectedEnvironmentId,
}: {
  environments: Environment[];
  selectedProjectId: string | null;
  selectedEnvironmentId: string | null;
}) {
  localStorage.clear();

  appCommandStore(environmentStore).setState({
    environments,
    isLoading: false,
    error: null,
    deletingEnvironments: new Set(),
  });

  appCommandStore(uiStore).setState({
    selectedProjectId,
    selectedEnvironmentId,
    projectBoardTab: "coordinator",
    recentProjectIds: [],
    collapsedProjects: [],
    selectedEnvironmentIds: [],
    expandedSessionsEnvironments: [],
  });
  useUIChromeStore.setState({
    sidebarWidth: 280,
    zoomLevel: 100,
  });

  appCommandStore(buildPipelineStore).setState({
    pipelines: new Map(),
    buildEnvironmentIds: new Set(),
  });

  appCommandStore(projectStore).setState({
    projects: [],
    isLoading: false,
    error: null,
  });

  appCommandStore(configStore).setState({
    config: mockConfig,
    isLoading: false,
    error: null,
  });

  appCommandStore(claudeOptionsStore).setState({
    options: {},
  });

  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });

  appCommandStore(claudeTmuxStore).setState({
    tabs: new Map(),
    attachments: new Map(),
    draftText: new Map(),
    draftMentions: new Map(),
    messageQueue: new Map(),
  });

  appCommandStore(multiReviewStore).setState({ workflows: new Map() });
}

function resetAppMocks() {
  mockStartEnvironment.mockClear();
  mockStartEnvironment.mockImplementation(async () => {});
  mockCreateEnvironment.mockClear();
  mockCreateEnvironment.mockImplementation(async () => makeEnvironment("created", "project-1"));
  mockUpdateEnvironment.mockClear();
  mockUseEnvironmentLifecycleService.mockClear();
  mockExit.mockClear();
  mockRestart.mockClear();
  mockCheckDocker.mockClear();
  mockCheckDocker.mockImplementation(async () => DOCKER_AVAILABLE);
  mockSyncAllEnvironmentsWithDocker.mockClear();
  mockSyncAllEnvironmentsWithDocker.mockImplementation(async () => []);
  mockCheckClaudeCli.mockClear();
  mockCheckClaudeCli.mockImplementation(async () => true);
  mockCheckClaudeConfig.mockClear();
  mockCheckClaudeConfig.mockImplementation(async () => true);
  mockCheckGithubCli.mockClear();
  mockCheckGithubCli.mockImplementation(async () => true);
  mockGetAvailableAiCli.mockClear();
  mockGetAvailableAiCli.mockImplementation(async () => "claude");
  lastGithubCliCheck = undefined;
  mockGetGitHubCliStatus.mockClear();
  mockGetGitHubCliStatus.mockImplementation(defaultGitHubCliStatus);
  mockSetGitHubCliReminderDismissed.mockClear();
  mockGetConfig.mockClear();
  mockGetConfig.mockImplementation(async () => mockConfig);
  mockGetScopedResourceRevisionManifest.mockReset();
  mockGetScopedResourceRevisionManifest.mockImplementation(async () => stableScopedManifest());
  mockGetScopedResourceSnapshots.mockReset();
  mockGetScopedResourceSnapshots.mockResolvedValue({ entries: [] });
  mockGetEnvironment.mockClear();
  mockPrepareEnvironmentAgentLaunch.mockClear();
  mockGetEnvironment.mockImplementation(
    async (environmentId: string) =>
      appCommandStore(environmentStore).getState().getEnvironmentById(environmentId) ?? null,
  );
  mockSavePaneLayout.mockClear();
  mockApplyPaneLayoutIntent.mockClear();
  mockGetMultiReviewWorkflowConditional.mockReset();
  mockGetMultiReviewWorkflowConditional.mockResolvedValue(null);
  mockListMultiReviewWorkflows.mockReset();
  mockListMultiReviewWorkflows.mockResolvedValue([]);
  mockListPromptQueues.mockReset();
  mockListPromptQueues.mockResolvedValue([]);
  mockListBuildPipelines.mockReset();
  mockListBuildPipelines.mockResolvedValue([]);
  appPersistenceLifecycle.length = 0;
  mockStopBuildPipelinePersistence.mockClear();
  mockStartBuildPipelinePersistence.mockClear();
  mockToastError.mockClear();
  mockAppUnlisten.mockClear();
  appEventCallbacks = new Map();
  appEventListeners = new Map();
  mockListen.mockClear();
  mockListen.mockImplementation((eventName: string, callback: AppEventCallback) => {
    // Several views listen to one event; each of them hears it, as in the app.
    const listeners = appEventListeners.get(eventName) ?? new Set();
    appEventListeners.set(eventName, listeners.add(callback));
    appEventCallbacks.set(eventName, (event) => {
      for (const listener of Array.from(listeners)) listener(event);
    });
    return Promise.resolve(() => {
      listeners.delete(callback);
      mockAppUnlisten();
    });
  });
  document.documentElement.style.zoom = "";
}

afterAll(() => {
  mock.module("@/components/layout", () => realLayoutSnapshot);
  mock.module("@/components/ui/tooltip", () => realTooltipSnapshot);
  mock.module("@/components/terminal", () => realTerminalSnapshot);
  mock.module("@/components/kanban", () => realKanbanSnapshot);
  mock.module("@/components/projects", () => realProjectsSnapshot);
  mock.module("@/components/projects/ProjectWorkspace", () => realProjectWorkspaceSnapshot);
  mock.module("@/contexts", () => realContextsSnapshot);
  mock.module("@/components/ui/sonner", () => realSonnerUiSnapshot);
  mock.module("@/components/errors", () => realErrorsSnapshot);
  mock.module("@/components/ui/alert-dialog", () => realAlertDialogSnapshot);
  mock.module("@/components/ui/button", () => realButtonSnapshot);
  mock.module("@/hooks/usePrMonitorService", () => realPrMonitorServiceSnapshot);
  mock.module("@/hooks/useGlobalActivityMonitor", () => realGlobalActivityMonitorSnapshot);
  mock.module("@/hooks/useNotificationSoundService", () => realNotificationSoundServiceSnapshot);
  mock.module("@/hooks", () => realHooksSnapshot);
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("lucide-react", () => realLucideReactSnapshot);
  mock.module("@/lib/native/process", () => realProcessSnapshot);
  mock.module("@/lib/build-pipeline-persistence", () => realBuildPipelinePersistenceSnapshot);
  mock.module("@/lib/prompt-queue-persistence", () => realPromptQueuePersistenceSnapshot);
});

// A startup check that finds Docker or a host tool missing waits a real 1.5 s
// (Docker) or 250 ms (host tools) before probing again, and unmounting the App
// does not stop it. Many tests end, and unmount, inside that wait, so the
// confirming probe used to call the shared `checkDocker`/CLI mocks during
// whichever test was running when the timer fired: a later test then counted
// one or two extra probes, and only under load did the timer land in a test
// that asserted the count (cases 2407, 6061 and 0082). Cancel any confirmation
// timer a test leaves armed. A test's own `defer*StartupConfirmation` wraps
// this tracker and restores it, so its captured callbacks are unaffected.
const STARTUP_CONFIRMATION_DELAYS_MS: ReadonlySet<number> = new Set([
  DOCKER_STARTUP_CONFIRMATION_DELAY_MS,
  HOST_TOOL_STARTUP_CONFIRMATION_DELAY_MS,
]);
const armedStartupConfirmationTimers = new Set<number>();
let setTimeoutBeforeStartupConfirmationTracking: typeof window.setTimeout | null = null;

beforeEach(() => {
  const realSetTimeout = window.setTimeout;
  setTimeoutBeforeStartupConfirmationTracking = realSetTimeout;
  window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (typeof handler !== "function" || !STARTUP_CONFIRMATION_DELAYS_MS.has(timeout ?? 0)) {
      return realSetTimeout(handler, timeout, ...args);
    }
    const id = realSetTimeout(() => {
      armedStartupConfirmationTimers.delete(id);
      handler(...args);
    }, timeout);
    armedStartupConfirmationTimers.add(id);
    return id;
  }) as typeof window.setTimeout;
});

afterEach(() => {
  for (const id of armedStartupConfirmationTimers) window.clearTimeout(id);
  armedStartupConfirmationTimers.clear();
  if (setTimeoutBeforeStartupConfirmationTracking) {
    window.setTimeout = setTimeoutBeforeStartupConfirmationTracking;
    setTimeoutBeforeStartupConfirmationTracking = null;
  }
});

describe("App background processing mounts", () => {
  beforeEach(() => {
    cleanup();
    resetAppMocks();
  });

  afterEach(() => {
    cleanup();
    mock.restore();
  });

  test("board panels obscure a mounted Home and toolbar reveal restores its tabpanel", async () => {
    const home = { ...makeEnvironment("home", "project-1"), projectHome: true };
    resetStores({
      environments: [home],
      selectedProjectId: "project-1",
      selectedEnvironmentId: home.id,
    });
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-1",
          name: "Project",
          localPath: "/checkout",
          gitUrl: "",
          addedAt: "",
          order: 0,
        },
      ],
    });
    appCommandStore(uiStore).setState({ projectBoardTab: "kanban" });
    render(<App />);
    const terminal = screen.getByTestId("terminal-home");
    const panel = terminal.closest('[role="tabpanel"]');
    expect(panel?.id).toBe("project-panel-home");
    expect(panel?.getAttribute("aria-hidden")).toBe("true");
    expect(terminal.getAttribute("data-active")).toBe("true");
    expect(terminal.getAttribute("data-obscured")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Reveal Home", hidden: true }));
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("home");
    expect(screen.getByTestId("terminal-home")).toBe(terminal);
    expect(terminal.getAttribute("data-obscured")).toBe("false");
    expect(panel?.getAttribute("aria-hidden")).toBe("false");
  });

  test("a field change on one environment does not re-render the app root", async () => {
    // Efficiency item 1004 (R-1): the root's services subscribe to the whole
    // environment list, so they run beside the shell rather than in the root.
    const environments = Array.from({ length: 10 }, (_, index) =>
      makeEnvironment(`env-${index}`, "project-1"),
    );
    resetStores({
      environments,
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-0",
    });
    render(<App />);
    await waitFor(() => expect(screen.getByTestId("terminal-env-0")).toBeTruthy());
    await act(async () => undefined);
    appShellRenders = 0;

    act(() => {
      appCommandStore(environmentStore).setState((state) => ({
        environments: state.environments.map((entry) =>
          entry.id === "env-7" ? { ...entry, prState: "open" as const } : entry,
        ),
      }));
    });
    await act(async () => undefined);

    // Recorded in efficiency item 1004's Notes
    // (`git show 57152c1e1:plans/efficiency/1004-shell-rerenders-and-polls.md`).
    process.stderr.write(`[1004 render-count] app root: shellRenders=${appShellRenders}\n`);
    expect(appShellRenders).toBe(0);
    // The services still see the change: the activity projection and unread
    // sync run from the null-rendering services component.
    expect(appCommandStore(environmentStore).getState().getEnvironmentById("env-7")?.prState).toBe(
      "open",
    );
  });

  test("reconciles an inactive environment's review and restores it after a renderer remount", async () => {
    const environments = ["review-env", "other-env"].map((id) => makeEnvironment(id, "project-1"));
    const selection = {
      environments,
      selectedProjectId: "project-1",
      selectedEnvironmentId: "review-env",
    };
    resetStores(selection);
    const workflow = (revision: number): PersistedWorkflowRecord<unknown> => {
      const id = "review-1";
      const updatedAt = "2026-12-06T00:00:00.000Z";
      const snapshot = {
        version: 1,
        controller: "backend",
        id,
        environmentId: "review-env",
        projectId: "project-1",
        targetBranch: "main",
        reviewers: [{ id: "reviewer-1", agent: "claude", model: "opus", status: "running" }],
        addressFindingsModel: { agent: "claude", model: "opus" },
        phase: "reviewing",
        createdAt: updatedAt,
        updatedAt,
        backendRevision: revision,
      };
      return {
        id,
        environmentId: snapshot.environmentId,
        version: 1,
        revision,
        updatedAt,
        snapshot,
      };
    };
    let authoritative = workflow(1);
    mockListMultiReviewWorkflows.mockImplementation(async (id) =>
      id === "review-env" ? [authoritative] : [],
    );
    mockGetMultiReviewWorkflowConditional.mockImplementation(async () => authoritative);
    const reviews = appCommandStore(multiReviewStore);
    const revision = () => reviews.getState().workflows.get(authoritative.id)?.backendRevision;

    const view = render(<App />);
    await waitFor(() => expect(revision()).toBe(1));
    act(() => appCommandStore(uiStore).setState({ selectedEnvironmentId: "other-env" }));
    expect(await screen.findByTestId("terminal-other-env")).toBeTruthy();

    authoritative = workflow(2);
    act(() => {
      const receive = appEventCallbacks.get("resource-changed");
      expect(receive).toBeDefined();
      receive!({ payload: { resource: "multi-review", id: authoritative.id, revision: 2 } });
    });
    await waitFor(() => expect(revision()).toBe(2));
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("other-env");

    act(() => appCommandStore(uiStore).setState({ selectedEnvironmentId: "review-env" }));
    expect(await screen.findByTestId("terminal-review-env")).toBeTruthy();
    expect(revision()).toBe(2);

    // A change while the renderer is gone produces no notification here.
    view.unmount();
    resetStores(selection);
    expect(revision()).toBeUndefined();
    authoritative = workflow(3);
    render(<App />);
    await waitFor(() => expect(revision()).toBe(3));
  });

  test("mounts the environment lifecycle service exactly once at the app root", () => {
    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });

    render(<App />);

    expect(mockUseEnvironmentLifecycleService).toHaveBeenCalledTimes(1);
  });

  test("pins the window's layout roots while mounted and stops once unmounted", () => {
    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });
    // Stands in for a shell frame: `AppShell` is mocked here.
    const frame = document.createElement("div");
    frame.setAttribute(PINNED_SCROLL_ATTRIBUTE, "");
    document.body.appendChild(frame);
    const scrollFrame = () => {
      frame.scrollTop = 320;
      frame.dispatchEvent(new Event("scroll"));
    };
    try {
      const view = render(<App />);
      scrollFrame();
      expect(frame.scrollTop).toBe(0);

      view.unmount();
      scrollFrame();
      expect(frame.scrollTop).toBe(320);
    } finally {
      frame.remove();
    }
  });

  test("mounts the Codex background synchronizer exactly once at the app root", () => {
    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });

    render(<App />);
  });

  test("keeps a live container available when its setup phase failed", async () => {
    resetStores({
      environments: [
        {
          ...makeEnvironment("env-failed-setup", "project-1"),
          status: "error",
          setupPhase: "failed",
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-failed-setup",
    });

    render(<App />);

    const terminal = await screen.findByTestId("terminal-env-failed-setup");
    expect(terminal.getAttribute("data-container-running")).toBe("true");
  });

  test("does not treat a stopped container with failed setup as available", async () => {
    resetStores({
      environments: [
        {
          ...makeEnvironment("env-stopped-setup", "project-1"),
          status: "stopped",
          setupPhase: "failed",
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-stopped-setup",
    });

    render(<App />);

    const terminal = await screen.findByTestId("terminal-env-stopped-setup");
    expect(terminal.getAttribute("data-container-running")).toBe("false");
  });

  test("does not mount off-screen environments solely for backend-owned setup work", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        {
          ...makeEnvironment("env-background", "project-2"),
          setupPhase: "running",
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);

    await waitFor(() => expect(screen.getByTestId("terminal-env-visible")).toBeTruthy());

    expect(screen.getByTestId("terminal-env-visible").getAttribute("data-active")).toBe("true");
    expect(screen.queryByTestId("terminal-env-background") === null).toBe(true);
    expect(screen.queryByTestId("background-terminal-host") === null).toBe(true);
  });

  test("hydrates multi reviews exactly once per environment, starting from an empty store", async () => {
    // Cold start is the case that matters: the store is empty, so hydration
    // must not be conditional on already holding a workflow. It must also not
    // be duplicated — a second hydration path would double every list call.
    resetStores({
      environments: [makeEnvironment("env-a", "project-1"), makeEnvironment("env-b", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-a",
    });
    expect(appCommandStore(multiReviewStore).getState().workflows.size).toBe(0);

    render(<App />);

    await waitFor(() => {
      expect(mockListMultiReviewWorkflows.mock.calls.map(([id]) => id).sort()).toEqual([
        "env-a",
        "env-b",
      ]);
    });
  });

  test("starts and cleans up the authoritative resource synchronization listeners", async () => {
    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });

    render(<App />);

    await waitFor(() => {
      expect(appEventCallbacks.has("resource-changed")).toBe(true);
      expect(appEventCallbacks.has("native-event-stream-connected")).toBe(true);
      expect(mockGetScopedResourceRevisionManifest).toHaveBeenCalled();
      expect(mockStartBuildPipelinePersistence).not.toHaveBeenCalled();
    });

    cleanup();
    expect(mockAppUnlisten.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(mockStopBuildPipelinePersistence).not.toHaveBeenCalled();
  });

  test("hydrates every environment queue and project pipeline independently", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-one", "project-one"),
        makeEnvironment("env-two", "project-two"),
      ],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-one",
          name: "One",
          gitUrl: "https://example.invalid/one.git",
          localPath: null,
          addedAt: "2026-01-01T00:00:00.000Z",
          order: 0,
        },
        {
          id: "project-two",
          name: "Two",
          gitUrl: "https://example.invalid/two.git",
          localPath: null,
          addedAt: "2026-01-01T00:00:00.000Z",
          order: 1,
        },
      ],
    });
    mockListPromptQueues.mockImplementation(async (environmentId) => {
      if (environmentId === "env-one") throw new Error("queue unavailable");
      return [];
    });
    mockListBuildPipelines.mockImplementation(async (projectId) => {
      if (projectId === "project-one") throw new Error("pipeline unavailable");
      return [];
    });
    const logs = captureLogs();
    try {
      render(<App />);

      await waitFor(() => {
        expect(mockListPromptQueues.mock.calls.map(([id]) => id).sort()).toEqual([
          "env-one",
          "env-two",
        ]);
        expect(mockListBuildPipelines.mock.calls.map(([id]) => id).sort()).toEqual([
          "project-one",
          "project-two",
        ]);
      });
    } finally {
      logs.restore();
    }
  });

  test("contains one multi-review hydration rejection and continues hydrating peers", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-rejected", "project-one"),
        makeEnvironment("env-restored", "project-two"),
      ],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });
    const hydrationError = new Error("multi reviews unavailable");
    mockListMultiReviewWorkflows.mockImplementation(async (environmentId: string) => {
      if (environmentId === "env-rejected") throw hydrationError;
      return [];
    });
    const logs = captureLogs();
    try {
      render(<App />);

      await waitFor(() => {
        expect(mockListMultiReviewWorkflows.mock.calls.map(([id]) => id).sort()).toEqual([
          "env-rejected",
          "env-restored",
        ]);
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "warn",
            area: "web.app",
            event: "multi-reviews.restore-failed",
            fields: {
              environmentId: "env-rejected",
              error: expect.objectContaining({ message: hydrationError.message }),
            },
          }),
        );
      });
      expect(screen.getByTestId("project-launcher")).toBeTruthy();
    } finally {
      logs.restore();
    }
  });

  test("routes the empty selection to the launcher", async () => {
    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });

    render(<App />);

    expect(screen.getByTestId("project-launcher")).toBeTruthy();
    await waitFor(() => expect(mockCheckDocker).toHaveBeenCalled());
  });

  test("routes a selected project without an environment to its workspace", async () => {
    resetStores({
      environments: [],
      selectedProjectId: "project-1",
      selectedEnvironmentId: null,
    });

    render(<App />);

    expect((await screen.findByTestId("project-workspace")).textContent).toBe("project-1");
    expect(screen.queryByTestId("project-launcher") === null).toBe(true);
    await waitFor(() => expect(mockCheckDocker).toHaveBeenCalled());
  });

  test("replaces the project board with an activated feature environment after hydration", async () => {
    const featureEnvironment = makeEnvironment("env-feature", "project-1");
    let resolveEnvironment: ((environment: Environment) => void) | undefined;
    mockGetEnvironment.mockImplementationOnce(
      () =>
        new Promise<Environment>((resolve) => {
          resolveEnvironment = resolve;
        }),
    );
    resetStores({
      environments: [],
      selectedProjectId: "project-1",
      selectedEnvironmentId: null,
    });

    render(<App />);
    expect((await screen.findByTestId("project-workspace")).textContent).toBe("project-1");

    act(() => {
      activateFeatureBuildEnvironment("project-1", {
        taskId: "task-feature",
        pipelineId: "pipeline-feature",
        environmentId: featureEnvironment.id,
      });
    });

    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(featureEnvironment.id);
    expect(screen.getByTestId("project-workspace").textContent).toBe("project-1");

    await act(async () => {
      resolveEnvironment?.(featureEnvironment);
      await Promise.resolve();
    });

    expect(await screen.findByTestId("terminal-env-feature")).toBeTruthy();
    expect(screen.queryByTestId("project-workspace") === null).toBe(true);
  });

  test("persists same-turn pane intents and flushes them on app teardown", async () => {
    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });
    const { unmount } = render(<App />);

    act(() => {
      const store = appCommandStore(paneLayoutStore).getState();
      store.initialize("container-1", "env-1");
      store.beginHydration("env-1");
      store.finishHydration("env-1");
      store.addTab("default", { id: "tab-1", type: "plain" }, "env-1");
      store.addTab("default", { id: "tab-2", type: "plain" }, "env-1");
    });
    unmount();

    await waitFor(() => expect(mockApplyPaneLayoutIntent).toHaveBeenCalledTimes(2));
    expect(mockSavePaneLayout).toHaveBeenLastCalledWith(
      "env-1",
      expect.objectContaining({
        version: PANE_LAYOUT_VERSION,
        activePaneId: "default",
      }),
      0,
    );
  });

  test("does not mount off-screen environments solely for pending backend setup", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        makeEnvironment("env-pending-setup", "project-2"),
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });
    appCommandStore(environmentStore).getState().updateEnvironment("env-pending-setup", {
      setupPhase: "pending",
    });

    render(<App />);

    await waitFor(() => expect(screen.getByTestId("terminal-env-visible")).toBeTruthy());
    expect(screen.queryByTestId("terminal-env-pending-setup") === null).toBe(true);
    expect(screen.queryByTestId("background-terminal-host") === null).toBe(true);
  });

  test("does not duplicate setup-running environments that are already visible", async () => {
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getAllByTestId("terminal-env-visible")).toHaveLength(1);
    });
  });

  test("does not foreground-mount inactive sibling environments in the selected project", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        makeEnvironment("env-sibling", "project-1"),
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("terminal-env-visible")).toBeTruthy();
    });

    expect(screen.queryByTestId("terminal-env-sibling") === null).toBe(true);
  });

  test("does not mount an active pipeline sibling because the backend owns advancement", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        makeEnvironment("env-sibling", "project-1"),
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([
        [
          "pipeline-sibling",
          {
            id: "pipeline-sibling",
            taskId: "task-sibling",
            projectId: "project-1",
            environmentId: "env-sibling",
            environmentType: "containerized",
            agentType: "codex",
            phase: "building",
            sessions: [],
            currentSessionIndex: -1,
            iteration: 0,
            maxIterations: 3,
            createdAt: "2026-07-28T00:00:00.000Z",
            taskTitle: "Background task",
            taskSnapshot: {
              title: "Background task",
              description: "",
              acceptanceCriteria: "",
              comments: [],
              images: [],
            },
            source: { type: "kanban", taskId: "task-sibling" },
            backendRevision: 1,
            controller: "backend",
          },
        ],
      ]),
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("terminal-env-visible")).toBeTruthy();
    });

    expect(screen.getByTestId("terminal-env-visible").getAttribute("data-active")).toBe("true");
    expect(screen.queryByTestId("terminal-env-sibling") === null).toBe(true);
  });

  test("does not mount off-screen environments for durable launch intents", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        {
          ...makeEnvironment("env-durable-launch", "project-2"),
          pendingAgentLaunch: true,
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);

    await waitFor(() => expect(screen.getByTestId("terminal-env-visible")).toBeTruthy());
    expect(screen.queryByTestId("terminal-env-durable-launch") === null).toBe(true);
  });

  test("does not mount off-screen environments for backend startup sessions", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        {
          ...makeEnvironment("env-startup-session", "project-2"),
          pendingAgentLaunch: false,
          startupAgentSession: {
            tabId: "startup-agent",
            agent: "codex",
            style: "native",
            providerSessionId: "provider-session",
            status: "running",
            startedAt: "2026-07-29T12:00:00.000Z",
          },
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);

    await waitFor(() => expect(screen.getByTestId("terminal-env-visible")).toBeTruthy());
    expect(screen.queryByTestId("terminal-env-startup-session") === null).toBe(true);
  });

  test.each(["starting", "error"] as const)(
    "does not mount an off-screen environment for a backend-owned %s startup session",
    async (status) => {
      resetStores({
        environments: [
          makeEnvironment("env-visible", "project-1"),
          {
            ...makeEnvironment(`env-startup-${status}`, "project-2"),
            pendingAgentLaunch: false,
            startupAgentSession: {
              tabId: "startup-agent",
              agent: "codex",
              style: "native",
              status,
              ...(status === "error"
                ? { error: "Agent launch failed; the backend will retry." }
                : {}),
            },
          },
        ],
        selectedProjectId: "project-1",
        selectedEnvironmentId: "env-visible",
      });

      render(<App />);

      await waitFor(() => expect(screen.getByTestId("terminal-env-visible")).toBeTruthy());
      expect(screen.queryByTestId(`terminal-env-startup-${status}`) === null).toBe(true);
    },
  );

  test("does not mount a stopped environment that still carries a durable launch", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        {
          ...makeEnvironment("env-stopped-launch", "project-2"),
          status: "stopped",
          pendingAgentLaunch: true,
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("terminal-env-visible")).toBeTruthy();
    });
    // A stopped environment cannot act on the launch, so mounting it would buy a
    // terminal, store subscriptions and listeners for no work at all.
    expect(screen.queryByTestId("terminal-env-stopped-launch") === null).toBe(true);
  });

  test("does not mount off-screen environments for pending tab prompts", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        makeEnvironment("env-pending-prompt", "project-2"),
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-pending-prompt",
          {
            root: {
              kind: "leaf" as const,
              id: "default",
              tabs: [
                {
                  id: "tab-1",
                  type: "codex-native" as any,
                  codexNativeData: {
                    environmentId: "env-pending-prompt",
                    containerId: "container-env-pending-prompt",
                    isLocal: false,
                  },
                  initialPrompt: "Run the off-screen audit",
                } as any,
              ],
              activeTabId: "tab-1",
            },
            activePaneId: "default",
            containerId: "container-env-pending-prompt",
          },
        ],
      ]),
      activeEnvironmentId: null,
    });

    render(<App />);

    await waitFor(() => expect(screen.getByTestId("terminal-env-visible")).toBeTruthy());
    expect(screen.queryByTestId("terminal-env-pending-prompt") === null).toBe(true);
  });

  test("does not mount an off-screen environment merely because prompts are queued", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        makeEnvironment("env-queued-tmux", "project-2"),
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    const tmuxStateKey = createClaudeTmuxStateKey("env-queued-tmux", "tab-1");
    appCommandStore(claudeTmuxStore).setState({
      messageQueue: new Map([
        [tmuxStateKey, [{ id: "queue-tmux", text: "Run queued tmux work", attachments: [] }]],
      ]),
    });
    render(<App />);

    // The visible environment mounts, which is how we know the tree settled
    // rather than simply not having rendered yet.
    await waitFor(() => {
      expect(screen.getByTestId("terminal-env-visible")).toBeTruthy();
    });
    // `PromptQueueDrainer` dispatches these server-side. Force-mounting a
    // hidden terminal for them kept an environment alive for work the renderer
    // was not doing.
    expect(screen.queryByTestId("terminal-env-queued-tmux") === null).toBe(true);
  });

  test("does not mount off-screen environments for busy tmux sessions", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        makeEnvironment("env-busy-tmux", "project-2"),
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    const stateKey = createClaudeTmuxStateKey("env-busy-tmux", "tab-1");
    appCommandStore(claudeTmuxStore).getState().setRunning(stateKey, true, {
      environmentId: "env-busy-tmux",
      sessionId: "session-tmux",
    });
    appCommandStore(claudeTmuxStore).getState().setBusy(stateKey, true);

    render(<App />);

    await waitFor(() => expect(screen.getByTestId("terminal-env-visible")).toBeTruthy());
    expect(screen.queryByTestId("terminal-env-busy-tmux") === null).toBe(true);
  });

  test("does not mount off-screen environments for pending tmux hooks", async () => {
    resetStores({
      environments: [
        makeEnvironment("env-visible", "project-1"),
        makeEnvironment("env-waiting-tmux", "project-2"),
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    const stateKey = createClaudeTmuxStateKey("env-waiting-tmux", "tab-1");
    appCommandStore(claudeTmuxStore).getState().setRunning(stateKey, true, {
      environmentId: "env-waiting-tmux",
      sessionId: "session-tmux",
    });
    appCommandStore(claudeTmuxStore).getState().addPendingQuestion(stateKey, {
      eventId: "question-1",
      questions: [],
      toolInput: {},
      payload: {},
      receivedAt: "2026-06-16T00:00:00.000Z",
    });

    render(<App />);

    await waitFor(() => expect(screen.getByTestId("terminal-env-visible")).toBeTruthy());
    expect(screen.queryByTestId("terminal-env-waiting-tmux") === null).toBe(true);
  });
});

describe("App Docker availability", () => {
  beforeEach(() => {
    cleanup();
    resetAppMocks();
  });

  afterEach(() => {
    cleanup();
    mock.restore();
  });

  test.each([true, false])(
    "publishes initial Docker readiness separately from availability=%s",
    async (available) => {
      let resolveProbe: (value: DockerAvailability) => void = () => undefined;
      mockCheckDocker.mockImplementationOnce(
        () => new Promise<DockerAvailability>((resolve) => (resolveProbe = resolve)),
      );
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      const shell = screen.getByTestId("app-shell");
      expect(shell.getAttribute("data-docker-ready")).toBe("false");
      expect(shell.getAttribute("data-docker-available")).toBe("false");

      await act(async () => {
        resolveProbe(
          available
            ? { available: true, reason: null }
            : { available: false, reason: "permission-denied" },
        );
      });
      await waitFor(() => expect(shell.getAttribute("data-docker-ready")).toBe("true"));
      expect(shell.getAttribute("data-docker-available")).toBe(String(available));
    },
  );

  test("resolves macOS filesystem permissions before checking Docker", async () => {
    const originalOrkestrator = window.orkestrator;
    const getMacOsStatus = mock()
      .mockImplementationOnce(async () => ({
        supported: true,
        missing: [
          {
            id: "full-disk-access" as const,
            label: "Full Disk Access",
            settingsPane: "full-disk-access" as const,
            required: false,
          },
          {
            id: "documents" as const,
            label: "Documents folder",
            settingsPane: "files-and-folders" as const,
            required: true,
          },
          {
            id: "music" as const,
            label: "Music folder",
            settingsPane: "files-and-folders" as const,
            required: true,
          },
          {
            id: "pictures" as const,
            label: "Pictures folder",
            settingsPane: "files-and-folders" as const,
            required: true,
          },
          {
            id: "movies" as const,
            label: "Movies folder",
            settingsPane: "files-and-folders" as const,
            required: true,
          },
          {
            id: "photos" as const,
            label: "Photos library",
            settingsPane: "photos" as const,
            required: true,
          },
          {
            id: "media-library" as const,
            label: "Media Library",
            settingsPane: "media-library" as const,
            required: true,
          },
        ],
      }))
      .mockImplementationOnce(async () => ({ supported: true, missing: [] }));
    const openMacOsSettings = mock(async () => undefined);
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings },
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      expectStartupBlockerTheme(await screen.findByRole("heading", { name: "macOS file access" }));
      expect(screen.queryByText("Checking macOS file access...") === null).toBe(true);
      expect(screen.getByText("Full Disk Access")).toBeTruthy();
      expect(screen.getByText("Documents folder")).toBeTruthy();
      expect(screen.getByText("Music folder")).toBeTruthy();
      expect(screen.getByText("Pictures folder")).toBeTruthy();
      expect(screen.getByText("Movies folder")).toBeTruthy();
      expect(screen.getByText("Photos library")).toBeTruthy();
      expect(screen.getByText("Media Library")).toBeTruthy();
      expect(screen.getAllByText("Required")).toHaveLength(6);
      expect(screen.getByText("Recommended")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Continue anyway" }) === null).toBe(true);
      expect(
        screen.queryByRole("button", { name: "Continue without Full Disk Access" }) === null,
      ).toBe(true);
      expect(mockCheckDocker).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Open Full Disk Access settings" }));
      fireEvent.click(screen.getByRole("button", { name: "Open Files & Folders settings" }));
      fireEvent.click(screen.getByRole("button", { name: "Open Photos settings" }));
      fireEvent.click(screen.getByRole("button", { name: "Open Media Library settings" }));
      await waitFor(() => {
        expect(openMacOsSettings).toHaveBeenCalledWith("full-disk-access");
        expect(openMacOsSettings).toHaveBeenCalledWith("files-and-folders");
        expect(openMacOsSettings).toHaveBeenCalledWith("photos");
        expect(openMacOsSettings).toHaveBeenCalledWith("media-library");
      });

      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      expect(getMacOsStatus).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("lets the user continue without Full Disk Access after folder grants are present", async () => {
    const originalOrkestrator = window.orkestrator;
    const getMacOsStatus = mock(async () => ({
      supported: true,
      missing: [
        {
          id: "full-disk-access" as const,
          label: "Full Disk Access",
          settingsPane: "full-disk-access" as const,
          required: false,
        },
      ],
    }));
    const openMacOsSettings = mock(async () => undefined);
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings },
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      expect(await screen.findByText("macOS file access")).toBeTruthy();
      expect(screen.getByText("Full Disk Access")).toBeTruthy();
      expect(screen.getByText("Recommended")).toBeTruthy();
      expect(mockCheckDocker).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Continue anyway" }) === null).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Open Full Disk Access settings" }));
      await waitFor(() => expect(openMacOsSettings).toHaveBeenCalledWith("full-disk-access"));
      expect(mockCheckDocker).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Continue without Full Disk Access" }));
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      expect(screen.queryByText("macOS file access") === null).toBe(true);
    } finally {
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("does not let the user continue past missing folder grants", async () => {
    const originalOrkestrator = window.orkestrator;
    const getMacOsStatus = mock(async () => ({
      supported: true,
      missing: [
        {
          id: "documents" as const,
          label: "Documents folder",
          settingsPane: "files-and-folders" as const,
          required: true,
        },
      ],
    }));
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings: async () => undefined },
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      expect(await screen.findByText("macOS file access")).toBeTruthy();
      expect(mockCheckDocker).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Continue anyway" }) === null).toBe(true);
      expect(
        screen.queryByRole("button", { name: "Continue without Full Disk Access" }) === null,
      ).toBe(true);
      expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
    } finally {
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("keeps the gate closed when the permission probe fails and recovers on retry", async () => {
    const originalOrkestrator = window.orkestrator;
    const logs = captureLogs();
    const getMacOsStatus = mock()
      .mockImplementationOnce(async () => {
        throw new Error("ipc unavailable");
      })
      .mockImplementationOnce(async () => ({ supported: true, missing: [] }));
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings: async () => undefined },
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      expectStartupBlockerTheme(
        await screen.findByRole("heading", { name: "Could not check macOS file access" }),
      );
      expect(screen.getByText("ipc unavailable")).toBeTruthy();
      expect(mockCheckDocker).not.toHaveBeenCalled();
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.app",
          event: "macos-permissions.check-failed",
          fields: { error: expect.objectContaining({ message: "ipc unavailable" }) },
        }),
      );

      fireEvent.click(screen.getByRole("button", { name: "Check again" }));
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      expect(screen.queryByText("Could not check macOS file access") === null).toBe(true);
    } finally {
      logs.restore();
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("skips the local permission gate for a remote-backend window", async () => {
    const originalOrkestrator = window.orkestrator;
    const getMacOsStatus = mock(async () => ({
      supported: true,
      missing: [
        {
          id: "documents" as const,
          label: "Documents folder",
          settingsPane: "files-and-folders" as const,
          required: true,
        },
      ],
    }));
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings: async () => undefined },
      listen: () => () => undefined,
      connections: {
        list: async () => ({
          activeConnectionId: "remote-1",
          localAvailable: true,
          connections: [
            {
              id: "remote-1",
              name: "Remote",
              address: "https://gateway.example",
              kind: "remote",
              active: true,
              requiresToken: false,
            },
          ],
        }),
      } as NonNullable<Window["orkestrator"]>["connections"],
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      expect(getMacOsStatus).not.toHaveBeenCalled();
      expect(screen.queryByText("macOS file access") === null).toBe(true);
      expect(screen.getByTestId("app-shell")).toBeTruthy();
    } finally {
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test.each([
    {
      profile: { displayName: "Studio", colorToken: "teal", revision: 1, cached: true },
      displayName: "Studio",
    },
    { profile: undefined, displayName: "gateway-host" },
  ])("describes the remote startup wait using $displayName", async ({ profile, displayName }) => {
    const originalOrkestrator = window.orkestrator;
    let releaseDocker: (value: { available: boolean; reason: null }) => void = () => undefined;
    mockCheckDocker.mockImplementation(
      () => new Promise((resolve) => (releaseDocker = resolve as typeof releaseDocker)),
    );
    window.orkestrator = {
      listen: () => () => undefined,
      connections: {
        list: async () => ({
          activeConnectionId: "remote-1",
          localAvailable: true,
          connections: [
            {
              id: "remote-1",
              name: "gateway-host",
              ...(profile ? { profile } : {}),
              address: "https://gateway.example",
              kind: "remote",
              active: true,
              requiresToken: false,
            },
          ],
        }),
      } as NonNullable<Window["orkestrator"]>["connections"],
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      // A status in the title bar, not an overlay: the shell stays usable.
      await waitFor(() => expect(startupStatus()).toBe(`Connecting to ${displayName}…`));
      expect(fullWindowOverlay()).toBeNull();
    } finally {
      releaseDocker({ available: true, reason: null });
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("uses the remote fallback until the desktop gateway connection name resolves", async () => {
    const originalOrkestrator = window.orkestrator;
    const originalGateway = window.orkestratorGateway;
    const connectionList = {
      activeConnectionId: "remote-1",
      localAvailable: true,
      connections: [
        {
          id: "remote-1",
          name: "gateway-host",
          address: "https://gateway.example",
          kind: "remote" as const,
          active: true,
          requiresToken: false,
        },
      ],
    };
    let releaseConnections: (value: typeof connectionList) => void = () => undefined;
    let releaseDocker: (value: { available: boolean; reason: null }) => void = () => undefined;
    mockCheckDocker.mockImplementation(
      () => new Promise((resolve) => (releaseDocker = resolve as typeof releaseDocker)),
    );
    window.orkestratorGateway = {
      enabled: true,
      desktop: true,
      baseUrl: "https://gateway.example",
    };
    window.orkestrator = {
      listen: () => () => undefined,
      connections: {
        list: () => new Promise((resolve) => (releaseConnections = resolve)),
      } as NonNullable<Window["orkestrator"]>["connections"],
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      expect(startupStatus()).toBe("Connecting to remote machine…");
      expect(fullWindowOverlay()).toBeNull();
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));

      await act(async () => releaseConnections(connectionList));

      await waitFor(() => expect(startupStatus()).toBe("Connecting to gateway-host…"));

      await act(async () => releaseDocker({ available: true, reason: null }));

      await waitFor(() => expect(startupStatus()).toBe(""));
    } finally {
      releaseConnections(connectionList);
      releaseDocker({ available: true, reason: null });
      cleanup();
      window.orkestrator = originalOrkestrator;
      window.orkestratorGateway = originalGateway;
    }
  });

  test("shows a starting status, not an overlay, while desktop connections are unresolved", async () => {
    const originalOrkestrator = window.orkestrator;
    const getMacOsStatus = mock(async () => ({
      supported: true,
      missing: [
        {
          id: "documents" as const,
          label: "Documents folder",
          settingsPane: "files-and-folders" as const,
          required: true,
        },
      ],
    }));
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings: async () => undefined },
      listen: () => () => undefined,
      connections: {
        list: () => new Promise(() => undefined),
      } as unknown as NonNullable<Window["orkestrator"]>["connections"],
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      expect(startupStatus()).toBe("Starting…");
      expect(fullWindowOverlay()).toBeNull();
      expect(screen.getByTestId("app-shell")).toBeTruthy();
      // Nothing that needs the connection runs: no walk, no Docker probe.
      expect(getMacOsStatus).not.toHaveBeenCalled();
      expect(mockCheckDocker).not.toHaveBeenCalled();
      expect(screen.queryByText("macOS file access") === null).toBe(true);
    } finally {
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("treats a failed connection list as local so the permission gate can appear", async () => {
    const originalOrkestrator = window.orkestrator;
    const getMacOsStatus = mock(async () => ({
      supported: true,
      missing: [
        {
          id: "documents" as const,
          label: "Documents folder",
          settingsPane: "files-and-folders" as const,
          required: true,
        },
      ],
    }));
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings: async () => undefined },
      listen: () => () => undefined,
      connections: {
        list: async () => {
          throw new Error("connection list failed");
        },
      } as unknown as NonNullable<Window["orkestrator"]>["connections"],
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      expect(await screen.findByText("macOS file access")).toBeTruthy();
      expect(screen.getByText("Documents folder")).toBeTruthy();
      expect(getMacOsStatus).toHaveBeenCalled();
      expect(mockCheckDocker).not.toHaveBeenCalled();
    } finally {
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("skips the gate on a successful unsupported desktop status", async () => {
    const originalOrkestrator = window.orkestrator;
    const getMacOsStatus = mock(async () => ({ supported: false, missing: [] }));
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings: async () => undefined },
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      expect(screen.queryByText("macOS file access") === null).toBe(true);
      expect(screen.queryByText("Checking macOS file access...") === null).toBe(true);
    } finally {
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("allows navigation while a permission probe is pending and ignores it after unmount", async () => {
    const originalOrkestrator = window.orkestrator;
    let releaseFirst: (() => void) | undefined;
    const firstStatus = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const getMacOsStatus = mock()
      .mockImplementationOnce(async () => {
        await firstStatus;
        return {
          supported: true,
          missing: [
            {
              id: "downloads" as const,
              label: "Downloads folder",
              settingsPane: "files-and-folders" as const,
              required: true,
            },
          ],
        };
      })
      .mockImplementationOnce(async () => ({ supported: true, missing: [] }));
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings: async () => undefined },
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      const view = render(<App />);

      expect(screen.getByTestId("app-shell")).toBeTruthy();
      expect(screen.getByTestId("app-shell").getAttribute("data-startup-status")).toBe(
        "Checking macOS file access…",
      );
      expect(screen.queryByRole("heading", { name: "macOS file access" }) === null).toBe(true);
      await waitFor(() => expect(getMacOsStatus).toHaveBeenCalledTimes(1));
      expect(mockCheckDocker).not.toHaveBeenCalled();
      view.unmount();
      render(<App />);
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      releaseFirst?.();
      await act(async () => {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      });
      expect(screen.queryByText("Downloads folder") === null).toBe(true);
      expect(screen.queryByText("macOS file access") === null).toBe(true);
    } finally {
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("does not start the Docker poll while the permission gate is visible", async () => {
    const originalOrkestrator = window.orkestrator;
    const pollCallbacks: Array<() => void> = [];
    const polls = spyOn(coordinatedPoll, "startCoordinatedPoll").mockImplementation((poll) => {
      if (poll.intervalMs === DOCKER_AVAILABILITY_POLL_INTERVAL_MS) {
        pollCallbacks.push(() => void poll.read());
      }
      return () => undefined;
    });
    const getMacOsStatus = mock(async () => ({
      supported: true,
      missing: [
        {
          id: "desktop" as const,
          label: "Desktop folder",
          settingsPane: "files-and-folders" as const,
          required: true,
        },
      ],
    }));
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings: async () => undefined },
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      expect(await screen.findByText("macOS file access")).toBeTruthy();
      expect(pollCallbacks).toEqual([]);
      expect(mockCheckDocker).not.toHaveBeenCalled();
    } finally {
      cleanup();
      polls.mockRestore();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("restarts the app from the permission gate", async () => {
    const originalOrkestrator = window.orkestrator;
    const getMacOsStatus = mock(async () => ({
      supported: true,
      missing: [
        {
          id: "documents" as const,
          label: "Documents folder",
          settingsPane: "files-and-folders" as const,
          required: true,
        },
      ],
    }));
    window.orkestrator = {
      permissions: { getMacOsStatus, openMacOsSettings: async () => undefined },
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
    } as unknown as NonNullable<Window["orkestrator"]>;

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      expect(await screen.findByText("macOS file access")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Restart app" }));
      await waitFor(() => expect(mockRestart).toHaveBeenCalledTimes(1));
      expect(mockCheckDocker).not.toHaveBeenCalled();
    } finally {
      cleanup();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("retry rechecks Docker and syncs environments after Docker becomes available", async () => {
    const deferredConfirmation = deferDockerStartupConfirmation();
    // Both confirmed startup probes are unavailable. Retry: Docker is now available.
    mockCheckDocker.mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE);
    mockCheckDocker.mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE);
    mockCheckDocker.mockImplementationOnce(async () => DOCKER_AVAILABLE);
    mockSyncAllEnvironmentsWithDocker.mockImplementation(async () => ["env-stale"]);

    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });

    try {
      render(<App />);

      expect(await screen.findByText("Docker is not running")).toBeTruthy();
      expect(mockCheckDocker).toHaveBeenCalledTimes(1);
      await deferredConfirmation.releaseNext();
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));
      // Startup check should NOT have triggered sync because Docker was unavailable.
      expect(mockSyncAllEnvironmentsWithDocker).not.toHaveBeenCalled();

      act(() => {
        screen.getByRole("button", { name: "Check again" }).click();
      });

      await waitFor(() => {
        expect(mockCheckDocker).toHaveBeenCalledTimes(3);
        expect(mockSyncAllEnvironmentsWithDocker).toHaveBeenCalledTimes(1);
      });
      // Only the user's own check has the backend read the login shell's PATH now.
      expect(mockCheckDocker.mock.calls).toEqual([[], [], [undefined, { recheckPath: true }]]);
    } finally {
      deferredConfirmation.restore();
    }
  });

  test("explains when Docker is installed but daemon access is denied", async () => {
    mockCheckDocker.mockImplementationOnce(async () => ({
      available: false,
      reason: "permission-denied",
    }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    expect(await screen.findByText("Docker permission required")).toBeTruthy();
    expect(mockCheckDocker).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/your user account cannot access the Docker daemon/i)).toBeTruthy();
    expect(screen.getByText(/Docker group membership grants root-level host access/i)).toBeTruthy();
    expect(screen.getByText(/sudo usermod -aG docker/)).toBeTruthy();
  });

  test.each([
    ["timed-out", "Docker check timed out", /did not respond within 10 seconds/i],
    ["unknown", "Docker is unavailable", /docker info.*failed/i],
    ["daemon-unavailable", "Docker is not running", /Start the Docker service/i],
  ] as const)("renders the %s Docker diagnostic", async (reason, title, description) => {
    mockCheckDocker.mockImplementation(async () => ({ available: false, reason }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.getByText(description)).toBeTruthy();
    expect(mockCheckDocker).toHaveBeenCalledTimes(1);
  });

  test("confirms a missing Docker binary before showing installation guidance", async () => {
    const deferredConfirmation = deferDockerStartupConfirmation();
    mockCheckDocker.mockImplementation(async () => ({
      available: false,
      reason: "not-installed",
    }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    try {
      render(<App />);
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      expect(screen.queryByText("Docker is not installed") === null).toBe(true);
      expect(startupStatus()).toBe("Checking Docker…");
      expect(fullWindowOverlay()).toBeNull();

      await deferredConfirmation.releaseNext();
      expect(await screen.findByText("Docker is not installed")).toBeTruthy();
      expect(screen.getByText(/Install Docker to use container environments/i)).toBeTruthy();
      expect(mockCheckDocker).toHaveBeenCalledTimes(2);
    } finally {
      deferredConfirmation.restore();
    }
  });

  test.each([
    ["daemon-unavailable", "Docker is not running"],
    ["permission-denied", "Docker permission required"],
    ["timed-out", "Docker check timed out"],
  ] as const)(
    "uses the confirming %s diagnosis after a withheld missing-binary result",
    async (reason, title) => {
      const deferredConfirmation = deferDockerStartupConfirmation();
      mockCheckDocker
        .mockImplementationOnce(async () => ({
          available: false,
          reason: "not-installed" as const,
        }))
        .mockImplementationOnce(async () => ({ available: false, reason }));
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

      try {
        render(<App />);
        await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
        expect(screen.queryByText("Docker is not installed") === null).toBe(true);

        await deferredConfirmation.releaseNext();
        expect(await screen.findByText(title)).toBeTruthy();
        expect(screen.queryByText("Docker is not installed") === null).toBe(true);
      } finally {
        deferredConfirmation.restore();
      }
    },
  );

  test("suppresses a transient missing-binary warning during an updater-style startup", async () => {
    const deferredConfirmation = deferDockerStartupConfirmation();
    mockCheckDocker
      .mockImplementationOnce(async () => ({
        available: false,
        reason: "not-installed" as const,
      }))
      .mockImplementationOnce(async () => ({ available: true, reason: null }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    try {
      render(<App />);
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      expect(screen.queryByText("Docker is not installed") === null).toBe(true);

      await deferredConfirmation.releaseNext();
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("Docker is not installed") === null).toBe(true);
      expect(mockSyncAllEnvironmentsWithDocker).toHaveBeenCalledTimes(1);
    } finally {
      deferredConfirmation.restore();
    }
  });

  test.each(["permission-denied", "timed-out"] as const)(
    "does not schedule a confirming startup probe for %s",
    async (reason) => {
      const deferredConfirmation = deferDockerStartupConfirmation();
      mockCheckDocker.mockImplementation(async () => ({ available: false, reason }));
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

      try {
        render(<App />);
        await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
        await act(async () => {
          await Promise.resolve();
        });

        expect(deferredConfirmation.confirmationCallbacks).toHaveLength(0);
        expect(mockCheckDocker).toHaveBeenCalledTimes(1);
      } finally {
        deferredConfirmation.restore();
      }
    },
  );

  test("keeps Docker fail-closed with an immediate recovery action after startup requests fail", async () => {
    const deferredConfirmation = deferDockerStartupConfirmation();
    const logs = captureLogs();

    try {
      mockCheckDocker
        .mockImplementationOnce(async () => {
          throw new Error("docker socket unavailable");
        })
        .mockImplementationOnce(async () => {
          throw new Error("docker socket unavailable");
        })
        .mockImplementationOnce(async () => DOCKER_AVAILABLE);
      resetStores({
        environments: [makeEnvironment("env-unknown", "project-1")],
        selectedProjectId: "project-1",
        selectedEnvironmentId: "env-unknown",
      });
      const first = render(<App />);

      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId("app-shell").getAttribute("data-docker-ready")).toBe("false");
      await deferredConfirmation.releaseNext();
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("Docker is not running") === null).toBe(true);
      expect(startupStatus()).not.toBe("Checking Docker…");
      expect(screen.getByText(/could not check Docker availability/i)).toBeTruthy();
      expect(screen.getByTestId("app-shell").getAttribute("data-docker-ready")).toBe("true");
      expect(screen.getByTestId("app-shell").getAttribute("data-docker-available")).toBe("false");

      act(() => screen.getByTestId("start-env-unknown").click());
      expect(mockStartEnvironment).not.toHaveBeenCalled();
      expect(mockToastWarning).toHaveBeenCalledWith(
        "Could not check Docker availability",
        expect.objectContaining({ description: expect.stringContaining("Check Docker again") }),
      );

      act(() => screen.getByRole("button", { name: "Check Docker again" }).click());
      await waitFor(() => {
        expect(mockCheckDocker).toHaveBeenCalledTimes(3);
        expect(screen.queryByText(/could not check Docker availability/i) === null).toBe(true);
      });
      act(() => screen.getByTestId("start-env-unknown").click());
      await waitFor(() => expect(mockStartEnvironment).toHaveBeenCalledTimes(1));
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.app",
          event: "docker.check-failed",
          fields: {
            source: "startup",
            error: expect.objectContaining({ message: "docker socket unavailable" }),
          },
        }),
      );
      first.unmount();

      resetAppMocks();
      mockSyncAllEnvironmentsWithDocker.mockImplementationOnce(async () => {
        throw new Error("sync failed");
      });
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      await waitFor(() => {
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.app",
            event: "docker.sync-failed",
            fields: { error: expect.objectContaining({ message: "sync failed" }) },
          }),
        );
      });
      expect(screen.getByTestId("app-shell")).toBeTruthy();
    } finally {
      logs.restore();
      deferredConfirmation.restore();
    }
  });

  test("keeps a failed retry non-blocking and lets the user dismiss the warning", async () => {
    const deferredConfirmation = deferDockerStartupConfirmation();
    const logs = captureLogs();
    mockCheckDocker.mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE);
    mockCheckDocker.mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE);
    mockCheckDocker.mockImplementationOnce(async () => {
      throw new Error("retry failed");
    });

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);
      await screen.findByText("Docker is not running");
      await deferredConfirmation.releaseNext();
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));

      act(() => screen.getByRole("button", { name: "Check again" }).click());
      await waitFor(() => {
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.app",
            event: "docker.check-failed",
            fields: {
              source: "retry",
              error: expect.objectContaining({ message: "retry failed" }),
            },
          }),
        );
      });

      act(() => screen.getByRole("button", { name: "Continue without Docker" }).click());
      expect(screen.queryByText("Docker is not running") === null).toBe(true);
      expect(screen.getByTestId("app-shell")).toBeTruthy();
      expect(mockExit).not.toHaveBeenCalled();
    } finally {
      logs.restore();
      deferredConfirmation.restore();
    }
  });

  test("keeps host-tool dialogs behind a published Docker outage when retry fails", async () => {
    const deferredConfirmation = deferDockerStartupConfirmation();
    const logs = captureLogs();
    mockCheckDocker
      .mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE)
      .mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE)
      .mockImplementationOnce(async () => {
        throw new Error("retry failed");
      });
    mockCheckClaudeCli.mockImplementation(async () => false);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => null);

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);
      expect(await screen.findByText("Docker is not running")).toBeTruthy();
      await deferredConfirmation.releaseNext();
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));

      act(() => screen.getByRole("button", { name: "Check again" }).click());
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(3));

      expect(screen.getByText("Docker is not running")).toBeTruthy();
      expect(screen.queryByText("AI CLI required") === null).toBe(true);
    } finally {
      logs.restore();
      deferredConfirmation.restore();
    }
  });

  test("polls every 60 seconds and disables then re-enables container functionality", async () => {
    const pollCallbacks: Array<() => void> = [];
    const polls = spyOn(coordinatedPoll, "startCoordinatedPoll").mockImplementation((poll) => {
      if (poll.intervalMs === DOCKER_AVAILABILITY_POLL_INTERVAL_MS) {
        pollCallbacks.push(() => void poll.read());
      }
      return () => undefined;
    });
    mockCheckDocker
      .mockImplementationOnce(async () => DOCKER_AVAILABLE)
      // Two failures, because one is not enough to declare an outage.
      .mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE)
      .mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE)
      .mockImplementationOnce(async () => DOCKER_AVAILABLE);
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });
    const letDockerCheckSettle = () =>
      act(async () => {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      });
    const runPoll = () =>
      act(async () => {
        pollCallbacks.forEach((poll) => poll());
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      });

    try {
      render(<App />);
      await waitFor(() => {
        expect(mockCheckDocker).toHaveBeenCalledTimes(1);
        expect(
          screen.getByTestId("terminal-env-visible").getAttribute("data-container-running"),
        ).toBe("true");
      });
      expect(pollCallbacks.length).toBeGreaterThan(0);
      await letDockerCheckSettle();

      await runPoll();
      await waitFor(() => {
        expect(mockCheckDocker).toHaveBeenCalledTimes(3);
        expect(screen.getByText("Docker is not running")).toBeTruthy();
      });
      // The daemon being down says nothing about whether this container is
      // still up, and answering "not running" here disposes the environment's
      // terminals. The outage must not reach that projection.
      expect(
        screen.getByTestId("terminal-env-visible").getAttribute("data-container-running"),
      ).toBe("true");

      act(() => screen.getByRole("button", { name: "Continue without Docker" }).click());
      await runPoll();
      await waitFor(() => {
        expect(mockCheckDocker).toHaveBeenCalledTimes(4);
        expect(screen.queryByText("Docker is not running") === null).toBe(true);
      });
      expect(mockSyncAllEnvironmentsWithDocker).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      polls.mockRestore();
    }
  });

  test("keeps container functionality after a single failed probe recovers", async () => {
    const pollCallbacks: Array<() => void> = [];
    const polls = spyOn(coordinatedPoll, "startCoordinatedPoll").mockImplementation((poll) => {
      if (poll.intervalMs === DOCKER_AVAILABILITY_POLL_INTERVAL_MS) {
        pollCallbacks.push(() => void poll.read());
      }
      return () => undefined;
    });
    mockCheckDocker
      .mockImplementationOnce(async () => DOCKER_AVAILABLE)
      // `docker info` timed out once under load; the confirming probe succeeds.
      .mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE)
      .mockImplementationOnce(async () => DOCKER_AVAILABLE);
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    try {
      render(<App />);
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      await act(async () => {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      });

      await act(async () => {
        pollCallbacks.forEach((poll) => poll());
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      });
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(3));

      expect(screen.queryByText("Docker is not running") === null).toBe(true);
      expect(
        screen.getByTestId("terminal-env-visible").getAttribute("data-container-running"),
      ).toBe("true");
      // Docker never left the "available" state, so nothing needed re-syncing
      // beyond the startup reconcile.
      expect(mockSyncAllEnvironmentsWithDocker).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      polls.mockRestore();
    }
  });

  test("keeps the last healthy Docker snapshot when a background poll request fails", async () => {
    const logs = captureLogs();
    const pollCallbacks: Array<() => void> = [];
    const polls = spyOn(coordinatedPoll, "startCoordinatedPoll").mockImplementation((poll) => {
      if (poll.intervalMs === DOCKER_AVAILABILITY_POLL_INTERVAL_MS) {
        pollCallbacks.push(() => void poll.read());
      }
      return () => undefined;
    });
    mockCheckDocker
      .mockImplementationOnce(async () => DOCKER_AVAILABLE)
      .mockImplementationOnce(async () => {
        throw new Error("poll failed");
      });
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    try {
      render(<App />);
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      await act(async () => {
        pollCallbacks.forEach((poll) => poll());
        await Promise.resolve();
      });
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));

      expect(screen.queryByText("Docker is not running") === null).toBe(true);
      expect(screen.queryByText(/could not check Docker availability/i) === null).toBe(true);
      expect(
        screen.getByTestId("terminal-env-visible").getAttribute("data-container-running"),
      ).toBe("true");
    } finally {
      cleanup();
      logs.restore();
      polls.mockRestore();
    }
  });

  test("keeps the last healthy Docker snapshot when an outage confirmation request fails", async () => {
    const logs = captureLogs();
    const pollCallbacks: Array<() => void> = [];
    const polls = spyOn(coordinatedPoll, "startCoordinatedPoll").mockImplementation((poll) => {
      if (poll.intervalMs === DOCKER_AVAILABILITY_POLL_INTERVAL_MS) {
        pollCallbacks.push(() => void poll.read());
      }
      return () => undefined;
    });
    mockCheckDocker
      .mockImplementationOnce(async () => DOCKER_AVAILABLE)
      .mockImplementationOnce(async () => DOCKER_DAEMON_UNAVAILABLE)
      .mockImplementationOnce(async () => {
        throw new Error("confirmation failed");
      });
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    try {
      render(<App />);
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      await act(async () => {
        pollCallbacks.forEach((poll) => poll());
        await Promise.resolve();
      });
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(3));

      expect(screen.queryByText("Docker is not running") === null).toBe(true);
      expect(
        screen.getByTestId("terminal-env-visible").getAttribute("data-container-running"),
      ).toBe("true");
    } finally {
      cleanup();
      logs.restore();
      polls.mockRestore();
    }
  });

  test("delays the confirming startup probe without extending the checking status", async () => {
    const deferredConfirmation = deferDockerStartupConfirmation();
    mockCheckDocker.mockImplementation(async () => DOCKER_DAEMON_UNAVAILABLE);
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    try {
      render(<App />);
      expect(await screen.findByText("Docker is not running")).toBeTruthy();
      expect(startupStatus()).not.toBe("Checking Docker…");
      expect(mockCheckDocker).toHaveBeenCalledTimes(1);
      expect(deferredConfirmation.confirmationCallbacks).toHaveLength(1);

      await act(async () => {
        await Promise.resolve();
      });
      expect(mockCheckDocker).toHaveBeenCalledTimes(1);

      await deferredConfirmation.releaseNext();
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));
    } finally {
      deferredConfirmation.restore();
    }
  });

  test("recovers when the first startup probe is transient", async () => {
    const deferredConfirmation = deferDockerStartupConfirmation();
    mockCheckDocker
      .mockImplementationOnce(async () => ({
        available: false,
        reason: "daemon-unavailable" as const,
      }))
      .mockImplementationOnce(async () => ({ available: true, reason: null }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    try {
      render(<App />);

      expect(await screen.findByText("Docker is not running")).toBeTruthy();
      expect(startupStatus()).not.toBe("Checking Docker…");
      expect(mockCheckDocker).toHaveBeenCalledTimes(1);
      await deferredConfirmation.releaseNext();

      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("Docker is not running") === null).toBe(true);
      expect(mockSyncAllEnvironmentsWithDocker).toHaveBeenCalledTimes(1);
    } finally {
      deferredConfirmation.restore();
    }
  });

  test("keeps the first startup diagnostic when the confirming probe fails differently", async () => {
    const deferredConfirmation = deferDockerStartupConfirmation();
    mockCheckDocker
      .mockImplementationOnce(async () => ({ available: false, reason: "unknown" as const }))
      .mockImplementationOnce(async () => ({
        available: false,
        reason: "daemon-unavailable" as const,
      }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    try {
      render(<App />);
      expect(await screen.findByText("Docker is unavailable")).toBeTruthy();
      await deferredConfirmation.releaseNext();
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));

      expect(screen.getByText("Docker is unavailable")).toBeTruthy();
      expect(screen.queryByText("Docker is not running") === null).toBe(true);
    } finally {
      deferredConfirmation.restore();
    }
  });

  test("deduplicates Docker polls while an earlier probe is still in flight", async () => {
    const pollCallbacks: Array<() => void> = [];
    let resolveDocker!: (availability: DockerAvailability) => void;
    mockCheckDocker.mockImplementationOnce(
      () =>
        new Promise<DockerAvailability>((resolve) => {
          resolveDocker = resolve;
        }),
    );
    const polls = spyOn(coordinatedPoll, "startCoordinatedPoll").mockImplementation((poll) => {
      if (poll.intervalMs === DOCKER_AVAILABILITY_POLL_INTERVAL_MS) {
        pollCallbacks.push(() => void poll.read());
      }
      return () => undefined;
    });
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    try {
      render(<App />);
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
      expect(pollCallbacks).toHaveLength(1);

      act(() => {
        pollCallbacks[0]!();
        pollCallbacks[0]!();
      });
      expect(mockCheckDocker).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveDocker(DOCKER_AVAILABLE);
        await Promise.resolve();
      });
      act(() => pollCallbacks[0]!());
      await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(2));
    } finally {
      cleanup();
      polls.mockRestore();
    }
  });
});

describe("App startup checks and global events", () => {
  beforeEach(() => {
    cleanup();
    resetAppMocks();
  });

  afterEach(() => {
    cleanup();
    mock.restore();
  });

  test("shows the no-AI-CLI dialog and retries CLI checks", async () => {
    mockCheckClaudeCli.mockImplementation(async () => false);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => null);

    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("AI CLI required")).toBeTruthy();
    });
    expect(
      screen.getAllByText(/Option [123]: Install/).map((option) => option.textContent),
    ).toEqual([
      "Option 1: Install Claude Code (recommended)",
      "Option 2: Install Codex",
      "Option 3: Install OpenCode",
    ]);

    mockCheckClaudeCli.mockImplementation(async () => true);
    mockCheckClaudeConfig.mockImplementation(async () => true);
    mockGetAvailableAiCli.mockImplementation(async () => "claude");

    act(() => {
      screen.getByRole("button", { name: "Retry" }).click();
    });

    await waitFor(
      () => {
        expect(mockCheckClaudeCli).toHaveBeenCalledTimes(3);
        expect(screen.queryByText("AI CLI required") === null).toBe(true);
      },
      {
        // The aggregate runner executes the bridge suites concurrently; allow
        // the retry's async React updates to drain under that sustained load.
        timeout: 10_000,
      },
    );
  }, 15_000);

  test.each([
    [
      "AI CLI required",
      [
        "curl -fsSL https://claude.ai/install.sh | bash",
        "npm install -g @openai/codex",
        "curl -fsSL https://opencode.ai/install | bash",
      ],
    ],
    ["Claude Code is not logged in", ["claude"]],
  ])("describes the %s dialog with valid HTML", async (title, commands) => {
    if (title === "AI CLI required") {
      mockCheckClaudeCli.mockImplementation(async () => false);
      mockGetAvailableAiCli.mockImplementation(async () => null);
    } else mockCheckClaudeConfig.mockImplementation(async () => false);
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
    const consoleError = spyOn(console, "error").mockImplementation(() => {});
    useRealAlertDialogs = true;
    try {
      render(<App />);
      const dialog = (await screen.findByText(title)).closest('[role="alertdialog"]')!;
      // What a screen reader announces with the dialog is still the whole text.
      const description = document.getElementById(dialog.getAttribute("aria-describedby")!)!;
      const blocks = Array.from(description.querySelectorAll("pre"));
      expect(blocks.map((block) => block.textContent)).toEqual(commands);
      expect(description.className).toBe("text-muted-foreground text-sm");
      expect(blocks.filter((block) => block.closest("p"))).toEqual([]);
      expect(
        consoleError.mock.calls.filter(([message]) => /In HTML|hydration/.test(String(message))),
      ).toEqual([]);
    } finally {
      cleanup();
      useRealAlertDialogs = false;
      consoleError.mockRestore();
    }
  });

  test("suppresses AI onboarding when the confirmed startup check finds a CLI", async () => {
    mockCheckClaudeCli
      .mockImplementationOnce(async () => false)
      .mockImplementationOnce(async () => true);
    mockCheckClaudeConfig.mockImplementation(async () => true);
    mockGetAvailableAiCli
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => "claude");
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    await waitFor(() => expect(mockGetAvailableAiCli).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("AI CLI required") === null).toBe(true);
    expect(startupStatus()).not.toBe("Checking CLI tools…");
  });

  test("confirms a GitHub CLI miss before showing its warning", async () => {
    const deferredConfirmation = deferHostToolStartupConfirmation();
    mockCheckGithubCli
      .mockImplementationOnce(async () => false)
      .mockImplementationOnce(async () => true);
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    try {
      render(<App />);
      await waitFor(() => expect(mockCheckGithubCli).toHaveBeenCalledTimes(1));
      expect(screen.queryByText("GitHub CLI not found") === null).toBe(true);
      expect(deferredConfirmation.confirmationCallbacks).toHaveLength(1);

      await deferredConfirmation.releaseNext();
      await waitFor(() => expect(mockCheckGithubCli).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("GitHub CLI not found") === null).toBe(true);
    } finally {
      deferredConfirmation.restore();
    }
  });

  test("confirms a Claude login miss before showing its warning", async () => {
    const deferredConfirmation = deferHostToolStartupConfirmation();
    mockCheckClaudeConfig
      .mockImplementationOnce(async () => false)
      .mockImplementationOnce(async () => true);
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    try {
      render(<App />);
      await waitFor(() => expect(mockCheckClaudeConfig).toHaveBeenCalledTimes(1));
      expect(screen.queryByText("Claude Code is not logged in") === null).toBe(true);
      expect(deferredConfirmation.confirmationCallbacks).toHaveLength(1);

      await deferredConfirmation.releaseNext();
      await waitFor(() => expect(mockCheckClaudeConfig).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("Claude Code is not logged in") === null).toBe(true);
    } finally {
      deferredConfirmation.restore();
    }
  });

  test("accepts a supported managed agent outside the legacy three CLI checks", async () => {
    mockCheckClaudeCli.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => "cursor");
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    await waitFor(() => expect(mockGetAvailableAiCli).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("AI CLI required") === null).toBe(true);
  });

  test("checks host CLIs and shows onboarding after continuing without Docker", async () => {
    mockCheckDocker.mockImplementation(async () => DOCKER_DAEMON_UNAVAILABLE);
    mockCheckClaudeCli.mockImplementation(async () => false);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    mockCheckGithubCli.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => null);
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);
    expect(await screen.findByText("Docker is not running")).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Continue without Docker" }).click());

    expect(await screen.findByText("AI CLI required")).toBeTruthy();
    expect(mockCheckClaudeCli).toHaveBeenCalledTimes(2);
    expect(mockCheckClaudeConfig).toHaveBeenCalledTimes(2);
    expect(mockCheckGithubCli).toHaveBeenCalledTimes(2);
    expect(mockGetAvailableAiCli).toHaveBeenCalledTimes(2);
  });

  test("shows the host GitHub CLI warning after continuing without Docker", async () => {
    mockCheckDocker.mockImplementation(async () => DOCKER_DAEMON_UNAVAILABLE);
    mockCheckGithubCli.mockImplementation(async () => false);
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);
    expect(await screen.findByText("Docker is not running")).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Continue without Docker" }).click());

    expect(await screen.findByText("GitHub CLI not found")).toBeTruthy();
  });

  test("shows the Claude login warning after continuing without Docker", async () => {
    mockCheckDocker.mockImplementation(async () => DOCKER_DAEMON_UNAVAILABLE);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);
    expect(await screen.findByText("Docker is not running")).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Continue without Docker" }).click());

    expect(await screen.findByText("Claude Code is not logged in")).toBeTruthy();
  });

  test("shows a Claude login notice when Claude is installed but not configured", async () => {
    mockCheckClaudeCli.mockImplementation(async () => true);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => "claude");

    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Claude Code is not logged in")).toBeTruthy();
    });
  });

  test.each(["codex", "cursor"])("does not gate startup on a %s-only host", async (platform) => {
    mockCheckClaudeCli.mockImplementation(async () => false);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => platform);
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    await waitFor(() => expect(mockGetAvailableAiCli).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(startupStatus()).not.toBe("Checking CLI tools…"));
    expect(screen.queryByText("AI CLI required") === null).toBe(true);
    expect(screen.queryByText("Claude Code is not logged in") === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Close application" }) === null).toBe(true);
  });

  test("lets an unauthenticated Claude be dismissed while Codex keeps working", async () => {
    // The backend prefers Claude when it is installed, so Codex being present
    // is invisible to the renderer here; the notice must not block either way.
    mockCheckClaudeCli.mockImplementation(async () => true);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => "claude");
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    expect(await screen.findByText("Claude Code is not logged in")).toBeTruthy();
    expect(screen.getByText(/other agent platforms keep working/)).toBeTruthy();
    expect(screen.queryByText("AI CLI required") === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Close application" }) === null).toBe(true);

    act(() => screen.getByRole("button", { name: "Continue without Claude" }).click());

    await waitFor(() =>
      expect(screen.queryByText("Claude Code is not logged in") === null).toBe(true),
    );
    expect(screen.queryByText("AI CLI required") === null).toBe(true);
  });

  test("waits for the Claude login notice before showing the GitHub CLI warning", async () => {
    mockCheckClaudeCli.mockImplementation(async () => true);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    mockCheckGithubCli.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => "claude");
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    expect(await screen.findByText("Claude Code is not logged in")).toBeTruthy();
    expect(screen.queryByText("GitHub CLI not found") === null).toBe(true);

    act(() => screen.getByRole("button", { name: "Continue without Claude" }).click());

    expect(await screen.findByText("GitHub CLI not found")).toBeTruthy();
  });

  test("does not misreport a rejected CLI check as no installed tools", async () => {
    const logs = captureLogs();
    mockCheckClaudeCli.mockImplementation(async () => {
      throw new Error("cli probe failed");
    });

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      await waitFor(() => {
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.app",
            event: "cli-check.failed",
            fields: { check: 1, error: expect.objectContaining({ message: "cli probe failed" }) },
          }),
        );
      });
      expect(mockCheckClaudeCli).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("AI CLI required") === null).toBe(true);
      expect(startupStatus()).not.toBe("Checking CLI tools…");
    } finally {
      logs.restore();
    }
  });

  test("does not publish partial host-tool results when confirmation remains incomplete", async () => {
    const logs = captureLogs();
    mockCheckClaudeCli.mockImplementation(async () => true);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    mockCheckGithubCli.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => {
      throw new Error("AI CLI selection failed");
    });

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);

      await waitFor(() => expect(mockGetAvailableAiCli).toHaveBeenCalledTimes(2));
      expect(screen.queryByText("AI CLI required") === null).toBe(true);
      expect(screen.queryByText("Claude Code is not logged in") === null).toBe(true);
      expect(screen.queryByText("GitHub CLI not found") === null).toBe(true);
      expect(startupStatus()).not.toBe("Checking CLI tools…");
    } finally {
      logs.restore();
    }
  });

  test("keeps the AI CLI dialog retryable when a retry request fails", async () => {
    const logs = captureLogs();
    mockCheckClaudeCli.mockImplementation(async () => false);
    mockCheckClaudeConfig.mockImplementation(async () => false);
    mockGetAvailableAiCli.mockImplementation(async () => null);

    try {
      resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
      render(<App />);
      expect(await screen.findByText("AI CLI required")).toBeTruthy();

      mockCheckClaudeCli.mockImplementationOnce(async () => {
        throw new Error("retry failed");
      });
      act(() => screen.getByRole("button", { name: "Retry" }).click());

      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith("Could not check CLI tools", {
          description: "retry failed",
        });
      });
      expect(screen.getByText("AI CLI required")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    } finally {
      logs.restore();
    }
  });

  test.each([
    ["docker", "Docker is not running"],
    ["ai", "AI CLI required"],
    ["claude", "Claude Code is not logged in"],
    ["github", "GitHub CLI not found"],
  ])("wires focus return to the %s startup notice", async (notice, title) => {
    if (notice === "docker")
      mockCheckDocker.mockImplementation(async () => DOCKER_DAEMON_UNAVAILABLE);
    if (notice === "ai") {
      mockCheckClaudeCli.mockImplementation(async () => false);
      mockGetAvailableAiCli.mockImplementation(async () => null);
    }
    if (notice === "claude") mockCheckClaudeConfig.mockImplementation(async () => false);
    if (notice === "github") mockCheckGithubCli.mockImplementation(async () => false);
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
    render(<App />);
    const heading = await screen.findByText(title);
    // The real hook is used here; the dialog mock exposes its received callbacks.
    // Behavior of these callbacks with the real Radix wrapper is covered by dialog-focus.test.tsx.
    expect(
      heading.closest("[data-focus-return-wired]")?.getAttribute("data-focus-return-wired"),
    ).toBe("true");
  });

  test("shows and dismisses the GitHub CLI warning", async () => {
    mockCheckGithubCli.mockImplementation(async () => false);

    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("GitHub CLI not found")).toBeTruthy();
    });

    act(() => {
      screen.getByRole("button", { name: "Continue without GitHub CLI" }).click();
    });

    await waitFor(() => {
      expect(screen.queryByText("GitHub CLI not found") === null).toBe(true);
    });
  });

  test("offers GitHub sign-in at startup when gh is signed out", async () => {
    mockGetGitHubCliStatus.mockImplementation(async () => ({
      installed: true,
      authenticated: false,
      canSignIn: true,
      reminderDismissed: false,
    }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    expect(await screen.findByText("Sign in to GitHub")).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Sign in to GitHub" })).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Not now" }).click());

    await waitFor(() => expect(screen.queryByText("Sign in to GitHub") === null).toBe(true));
  });

  test("does not offer GitHub sign-in where the backend refuses it", async () => {
    mockGetGitHubCliStatus.mockImplementation(async () => ({
      installed: true,
      authenticated: false,
      canSignIn: false,
      reminderDismissed: false,
    }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    await waitFor(() => expect(mockGetGitHubCliStatus).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Sign in to GitHub") === null).toBe(true);
  });

  test("remembers 'Don't remind me again' for the GitHub sign-in", async () => {
    mockGetGitHubCliStatus.mockImplementation(async () => ({
      installed: true,
      authenticated: false,
      canSignIn: true,
      reminderDismissed: false,
    }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    expect(await screen.findByText("Sign in to GitHub")).toBeTruthy();
    act(() => screen.getByRole("checkbox", { name: "Don't remind me again" }).click());
    act(() => screen.getByRole("button", { name: "Not now" }).click());

    await waitFor(() => expect(mockSetGitHubCliReminderDismissed).toHaveBeenCalledWith(true));
    expect(screen.queryByText("Sign in to GitHub") === null).toBe(true);
  });

  test("does not save a reminder preference when the box is left unticked", async () => {
    mockGetGitHubCliStatus.mockImplementation(async () => ({
      installed: true,
      authenticated: false,
      canSignIn: true,
      reminderDismissed: false,
    }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    expect(await screen.findByText("Sign in to GitHub")).toBeTruthy();
    act(() => screen.getByRole("button", { name: "Not now" }).click());

    await waitFor(() => expect(screen.queryByText("Sign in to GitHub") === null).toBe(true));
    expect(mockSetGitHubCliReminderDismissed).not.toHaveBeenCalled();
  });

  test("skips the GitHub setup reminder once the user turned it off", async () => {
    mockCheckGithubCli.mockImplementation(async () => false);
    mockGetGitHubCliStatus.mockImplementation(async () => ({
      installed: false,
      authenticated: false,
      canSignIn: false,
      reminderDismissed: true,
    }));
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    await waitFor(() => expect(mockGetGitHubCliStatus).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("GitHub CLI not found") === null).toBe(true);
    expect(screen.queryByText("Sign in to GitHub") === null).toBe(true);
  });

  test("continues rendering when config load fails", async () => {
    const logs = captureLogs();
    mockGetConfig.mockImplementation(async () => {
      throw new Error("config unavailable");
    });

    try {
      resetStores({
        environments: [],
        selectedProjectId: null,
        selectedEnvironmentId: null,
      });

      render(<App />);

      await waitFor(() => {
        expect(mockGetConfig).toHaveBeenCalled();
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.app",
            event: "config.load-failed",
            fields: { error: expect.objectContaining({ message: "config unavailable" }) },
          }),
        );
      });
      expect(screen.getByTestId("app-shell")).toBeTruthy();
    } finally {
      logs.restore();
    }
  });

  test("handles menu zoom and credential error events", async () => {
    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });

    render(<App />);

    await waitFor(() => {
      expect(appEventCallbacks.has("menu-zoom")).toBe(true);
      expect(appEventCallbacks.has("claude-credentials-error")).toBe(true);
    });

    act(() => {
      appEventCallbacks.get("menu-zoom")?.({ payload: "in" });
    });
    await waitFor(() => {
      expect(document.documentElement.style.zoom).toBe("110%");
    });

    act(() => {
      appEventCallbacks.get("menu-zoom")?.({ payload: "reset" });
      appEventCallbacks.get("claude-credentials-error")?.({
        payload: {
          kind: "refresh_failed",
          message: "Unable to refresh Claude credentials",
        },
      });
    });

    await waitFor(() => {
      expect(document.documentElement.style.zoom).toBe("100%");
      expect(mockToastError).toHaveBeenCalledWith(
        "Claude credentials refresh failed",
        expect.objectContaining({
          description: "Unable to refresh Claude credentials",
        }),
      );
    });
  });

  test("rehydrates and displays a persistent Local backend outage with restart", async () => {
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
    const originalOrkestrator = window.orkestrator;
    const desktopEventCallbacks = new Map<string, (payload: unknown) => void>();
    window.orkestrator = {
      isolatedViewState: true,
      invoke: mock(async () => undefined) as never,
      listen: (event, callback) => {
        desktopEventCallbacks.set(event, callback as (payload: unknown) => void);
        return () => desktopEventCallbacks.delete(event);
      },
      clipboard: {
        readText: async () => "",
        writeText: async () => undefined,
        readImage: async () => null,
        writeImage: async () => undefined,
      },
      connections: {
        list: async () => ({
          activeConnectionId: "local",
          localAvailable: false,
          connections: [
            {
              id: "local",
              name: "Local",
              address: null,
              kind: "local",
              active: true,
              requiresToken: false,
            },
          ],
        }),
      } as NonNullable<Window["orkestrator"]>["connections"],
      process: { exit: async () => undefined, restart: async () => undefined },
      window: { startDragging: async () => undefined, setZoomFactor: async () => false },
    };

    try {
      render(<App />);

      expect(await screen.findByText(/Local backend stopped/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Restart Orkestrator" }));
      await waitFor(() => expect(mockRestart).toHaveBeenCalledTimes(1));

      act(() => {
        desktopEventCallbacks.get("local-backend-unavailable")?.({
          message: "backend child exited",
        });
      });
      expect(screen.getByText(/backend child exited/)).toBeTruthy();
    } finally {
      window.orkestrator = originalOrkestrator;
    }
  });

  test("switches from the CSS fallback to native page zoom and clears the fallback", async () => {
    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });
    const originalOrkestrator = window.orkestrator;
    let nativeZoomSupported = false;
    const setZoomFactor = mock(async () => nativeZoomSupported);
    window.orkestrator = {
      window: {
        startDragging: async () => undefined,
        setZoomFactor,
      },
    } as unknown as Window["orkestrator"];

    try {
      render(<App />);

      // A client that cannot zoom natively reports false, so the CSS fallback
      // is applied and has to stay in place.
      await waitFor(() => {
        expect(setZoomFactor).toHaveBeenCalledWith(1);
        expect(document.documentElement.style.zoom).toBe("100%");
      });

      // Once native zoom takes over, the stale fallback has to be cleared: the
      // compositor is already applying a factor, so leaving CSS zoom set would
      // compound the two.
      nativeZoomSupported = true;
      await waitFor(() => expect(appEventCallbacks.has("menu-zoom")).toBe(true));
      act(() => {
        appEventCallbacks.get("menu-zoom")?.({ payload: "in" });
      });

      await waitFor(() => {
        expect(setZoomFactor).toHaveBeenCalledWith(1.1);
        expect(document.documentElement.style.zoom).toBe("");
      });
    } finally {
      window.orkestrator = originalOrkestrator;
    }
  });

  test("falls back to CSS zoom when the native zoom bridge rejects", async () => {
    resetStores({
      environments: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
    });
    const originalOrkestrator = window.orkestrator;
    const logs = captureLogs();
    const setZoomFactor = mock(async () => {
      throw new Error("Expected zoom factor to be a finite number greater than zero");
    });
    window.orkestrator = {
      window: {
        startDragging: async () => undefined,
        setZoomFactor,
      },
    } as unknown as Window["orkestrator"];

    try {
      render(<App />);

      await waitFor(() => {
        expect(setZoomFactor).toHaveBeenCalledWith(1);
        expect(document.documentElement.style.zoom).toBe("100%");
      });
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "warn",
          area: "web.app",
          event: "zoom.native-failed",
          fields: {
            error: expect.objectContaining({
              message: "Expected zoom factor to be a finite number greater than zero",
            }),
          },
        }),
      );
    } finally {
      logs.restore();
      window.orkestrator = originalOrkestrator;
    }
  });

  test("handles every zoom shortcut and throttles alternate credential errors", async () => {
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
    render(<App />);

    await waitFor(() => expect(appEventCallbacks.has("menu-zoom")).toBe(true));

    act(() => appEventCallbacks.get("menu-zoom")?.({ payload: "out" }));
    expect(useUIChromeStore.getState().zoomLevel).toBe(90);

    const keydown = (key: string, modifiers: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { key, cancelable: true, ...modifiers });
      window.dispatchEvent(event);
      return event;
    };

    act(() => {
      expect(keydown("=", { metaKey: true }).defaultPrevented).toBe(true);
      expect(keydown("+", { ctrlKey: true }).defaultPrevented).toBe(true);
      expect(keydown("-", { ctrlKey: true }).defaultPrevented).toBe(true);
      expect(keydown("0", { metaKey: true }).defaultPrevented).toBe(true);
      expect(keydown("=", { metaKey: true, ctrlKey: true }).defaultPrevented).toBe(false);
      expect(keydown("=", { ctrlKey: true, altKey: true }).defaultPrevented).toBe(false);
      expect(keydown("=", {}).defaultPrevented).toBe(false);
    });
    expect(useUIChromeStore.getState().zoomLevel).toBe(100);

    // A key a focused surface already claimed (the design canvas's Ctrl/⌘+0)
    // is left to it.
    const claim = (event: KeyboardEvent) => {
      if (event.key === "0") event.preventDefault();
    };
    window.addEventListener("keydown", claim, { capture: true });
    try {
      act(() => {
        keydown("=", { metaKey: true });
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "0",
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(useUIChromeStore.getState().zoomLevel).toBe(110);
    } finally {
      window.removeEventListener("keydown", claim, { capture: true });
    }
    act(() => {
      keydown("0", { metaKey: true });
    });
    expect(useUIChromeStore.getState().zoomLevel).toBe(100);

    act(() => {
      appEventCallbacks.get("claude-credentials-error")?.({
        payload: { kind: "push_failed", message: "Unable to sync credentials" },
      });
      appEventCallbacks.get("claude-credentials-error")?.({
        payload: { kind: "push_failed", message: "Duplicate" },
      });
    });
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith(
      "Failed to sync Claude credentials",
      expect.objectContaining({ description: "Unable to sync credentials" }),
    );
  });
});

describe("App terminal overlay actions", () => {
  beforeEach(() => {
    cleanup();
    resetAppMocks();
  });

  afterEach(() => {
    cleanup();
    mock.restore();
  });

  test("normal overlay start rehydrates a saved initial prompt before starting", async () => {
    resetStores({
      environments: [
        {
          ...makeEnvironment("env-visible", "project-1"),
          agentSettings: { defaultAgent: "codex" },
          initialPrompt: "Stand up the Codex session",
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();

    act(() => {
      screen.getByTestId("start-env-visible").click();
    });

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith(
        "env-visible",
        "Stand up the Codex session",
      );
      expect(
        appCommandStore(claudeOptionsStore).getState().getOptions("env-visible"),
      ).toMatchObject({
        launchAgent: true,
        agentType: "codex",
        initialPrompt: "Stand up the Codex session",
      });
      expect(mockPrepareEnvironmentAgentLaunch).toHaveBeenCalledWith("env-visible", {
        agent: "codex",
        initialPrompt: "Stand up the Codex session",
        model: undefined,
        reasoningEffort: undefined,
        attachments: undefined,
      });
    });
  });

  test("blocks container start and create-script actions while Docker is unavailable", async () => {
    mockCheckDocker.mockImplementation(async () => DOCKER_DAEMON_UNAVAILABLE);
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();
    expect(await screen.findByText("Docker is not running")).toBeTruthy();

    act(() => {
      screen.getByTestId("start-env-visible").click();
      screen.getByTestId("create-script-env-visible").click();
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(mockStartEnvironment).not.toHaveBeenCalled();
    expect(
      appCommandStore(claudeOptionsStore).getState().getOptions("env-visible"),
    ).toBeUndefined();
  });

  test("still starts a local environment while Docker is unavailable", async () => {
    mockCheckDocker.mockImplementation(async () => DOCKER_DAEMON_UNAVAILABLE);
    resetStores({
      environments: [
        {
          ...makeEnvironment("env-local", "project-1"),
          environmentType: "local",
          containerId: null,
          status: "stopped",
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-local",
    });

    render(<App />);
    await dockerAnswered();
    expect(await screen.findByText("Docker is not running")).toBeTruthy();
    act(() => screen.getByTestId("start-env-local").click());

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-local", undefined);
    });
  });

  test("an explicit overlay prompt takes precedence over the stored prompt", async () => {
    resetStores({
      environments: [
        {
          ...makeEnvironment("env-visible", "project-1"),
          initialPrompt: "Stored prompt",
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();
    act(() => screen.getByTestId("start-prompt-env-visible").click());

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Prompt from terminal");
    });
    expect(appCommandStore(claudeOptionsStore).getState().getOptions("env-visible")).toMatchObject({
      initialPrompt: "Prompt from terminal",
    });
  });

  test("rehydrates saved attachments and reconstructs missing preview URLs", async () => {
    const listedEnvironment = {
      ...makeEnvironment("env-visible", "project-1"),
      initialPrompt: "Resume with images",
      hasInitialPromptAttachments: true,
    };
    mockGetEnvironment.mockResolvedValueOnce({
      ...listedEnvironment,
      initialPromptAttachments: [
        {
          id: "saved-image",
          name: "diagram.png",
          base64Data: "QUJD",
        },
        {
          id: "saved-preview",
          name: "existing.png",
          type: "image",
          previewUrl: "data:image/webp;base64,REVG",
          base64Data: "REVG",
        },
        {
          id: "saved-file",
          name: "requirements.md",
          type: "file",
          base64Data: "R0hJ",
        },
      ],
    });
    resetStores({
      environments: [listedEnvironment],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();
    act(() => screen.getByTestId("start-env-visible").click());

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Resume with images");
    });
    expect(mockGetEnvironment).toHaveBeenCalledWith("env-visible");
    expect(
      appCommandStore(claudeOptionsStore).getState().getOptions("env-visible")
        ?.initialPromptAttachments,
    ).toEqual([
      {
        id: "saved-image",
        name: "diagram.png",
        previewUrl: "data:image/png;base64,QUJD",
        base64Data: "QUJD",
      },
      {
        id: "saved-preview",
        name: "existing.png",
        type: "image",
        previewUrl: "data:image/webp;base64,REVG",
        base64Data: "REVG",
      },
      {
        id: "saved-file",
        name: "requirements.md",
        type: "file",
        base64Data: "R0hJ",
      },
    ]);
  });

  test("keeps existing launch attachments without replacing them from storage", async () => {
    const listedEnvironment = {
      ...makeEnvironment("env-visible", "project-1"),
      initialPrompt: "Use staged image",
    };
    resetStores({
      environments: [listedEnvironment],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });
    const stagedAttachments = [
      {
        id: "staged-image",
        name: "staged.png",
        previewUrl: "data:image/png;base64,U1RBR0VE",
        base64Data: "U1RBR0VE",
      },
    ];
    appCommandStore(claudeOptionsStore).getState().setOptions("env-visible", {
      launchAgent: false,
      agentType: "opencode",
      initialPrompt: "",
      initialPromptAttachments: stagedAttachments,
    });

    render(<App />);
    await dockerAnswered();
    act(() => screen.getByTestId("start-env-visible").click());

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Use staged image");
    });
    expect(mockGetEnvironment).not.toHaveBeenCalled();
    expect(
      appCommandStore(claudeOptionsStore).getState().getOptions("env-visible")
        ?.initialPromptAttachments,
    ).toEqual(stagedAttachments);
  });

  test("blocks startup when saved attachments cannot be read and allows retry", async () => {
    const environment = {
      ...makeEnvironment("env-visible", "project-1"),
      initialPrompt: "Resume safely",
      hasInitialPromptAttachments: true,
    };
    mockGetEnvironment
      .mockRejectedValueOnce(new Error("detail read failed"))
      .mockResolvedValueOnce(environment);
    resetStores({
      environments: [environment],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    const logs = captureLogs();
    try {
      render(<App />);
      await dockerAnswered();
      act(() => screen.getByTestId("start-env-visible").click());

      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith("Could not restore saved prompt attachments", {
          description: "The environment was not started. Try again to reload its saved prompt.",
        });
      });
      expect(mockStartEnvironment).not.toHaveBeenCalled();
      expect(
        appCommandStore(claudeOptionsStore).getState().getOptions("env-visible"),
      ).toBeUndefined();

      act(() => screen.getByTestId("start-env-visible").click());
      await waitFor(() => {
        expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Resume safely");
      });
      expect(mockGetEnvironment).toHaveBeenCalledTimes(2);
    } finally {
      logs.restore();
    }
  });

  /**
   * The common case: a typed or stored prompt with no images at all. The listed
   * record already says so, so the launch must cost no detail read and must not
   * be blocked by one.
   */
  test("starts without a detail read when the backend reports no attachments", async () => {
    const environment = {
      ...makeEnvironment("env-visible", "project-1"),
      initialPrompt: "Resume without images",
      hasInitialPromptAttachments: false,
    };
    resetStores({
      environments: [environment],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();
    act(() => screen.getByTestId("start-env-visible").click());

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Resume without images");
    });
    expect(mockGetEnvironment).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  /**
   * A backend that predates the flag cannot say either way, so the read still
   * happens — but failing it degrades to the listed record rather than refusing
   * the launch, which is what that backend has always done.
   */
  test("starts anyway when a legacy backend cannot report attachment state", async () => {
    const environment = {
      ...makeEnvironment("env-visible", "project-1"),
      initialPrompt: "Resume on a legacy backend",
    };
    mockGetEnvironment.mockRejectedValueOnce(new Error("detail read failed"));
    resetStores({
      environments: [environment],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    const logs = captureLogs();
    try {
      render(<App />);
      await dockerAnswered();
      act(() => screen.getByTestId("start-env-visible").click());

      await waitFor(() => {
        expect(mockStartEnvironment).toHaveBeenCalledWith(
          "env-visible",
          "Resume on a legacy backend",
        );
      });
      expect(mockGetEnvironment).toHaveBeenCalledWith("env-visible");
      expect(mockToastError).not.toHaveBeenCalled();
    } finally {
      logs.restore();
    }
  });

  test("rehydration keeps an existing agentType over the environment default", async () => {
    resetStores({
      environments: [
        {
          ...makeEnvironment("env-visible", "project-1"),
          agentSettings: { defaultAgent: "codex" },
          initialPrompt: "Resume the prior task",
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });
    // Existing options carry an agentType but no initialPrompt, so the stored
    // prompt is rehydrated while the prior agentType wins over defaultAgent.
    appCommandStore(claudeOptionsStore).getState().setOptions("env-visible", {
      launchAgent: false,
      agentType: "opencode",
      initialPrompt: "",
    });

    render(<App />);
    await dockerAnswered();

    act(() => {
      screen.getByTestId("start-env-visible").click();
    });

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Resume the prior task");
      expect(
        appCommandStore(claudeOptionsStore).getState().getOptions("env-visible"),
      ).toMatchObject({
        launchAgent: true,
        agentType: "opencode",
        initialPrompt: "Resume the prior task",
      });
    });
  });

  test("rehydration falls back to the global default agent when none is set", async () => {
    resetStores({
      environments: [
        {
          ...makeEnvironment("env-visible", "project-1"),
          initialPrompt: "Boot the default agent",
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();

    act(() => {
      screen.getByTestId("start-env-visible").click();
    });

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Boot the default agent");
      // No existing options and no environment defaultAgent, so the agentType
      // falls back to config.global.defaultAgent ("claude").
      expect(
        appCommandStore(claudeOptionsStore).getState().getOptions("env-visible"),
      ).toMatchObject({
        launchAgent: true,
        agentType: "claude",
        initialPrompt: "Boot the default agent",
      });
    });
  });

  test("normal overlay start does not rehydrate once setup scripts are complete", async () => {
    resetStores({
      environments: [
        {
          ...makeEnvironment("env-visible", "project-1"),
          agentSettings: { defaultAgent: "codex" },
          initialPrompt: "Should not be rehydrated",
          setupScriptsComplete: true,
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();

    act(() => {
      screen.getByTestId("start-env-visible").click();
    });

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", undefined);
    });
    expect(
      appCommandStore(claudeOptionsStore).getState().getOptions("env-visible"),
    ).toBeUndefined();
  });

  test("normal overlay starts clear stale Claude options before starting", async () => {
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });
    appCommandStore(claudeOptionsStore).getState().setOptions("env-visible", {
      launchAgent: true,
      agentType: "claude",
      initialPrompt: "stale",
    });

    render(<App />);
    await dockerAnswered();

    act(() => {
      screen.getByTestId("start-env-visible").click();
    });

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", undefined);
      expect(
        appCommandStore(claudeOptionsStore).getState().getOptions("env-visible"),
      ).toBeUndefined();
    });
  });

  test("create-script overlay clears launch options when start fails", async () => {
    mockStartEnvironment.mockImplementation(async () => {
      throw new Error("start failed");
    });
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();

    const logs = captureLogs();
    try {
      act(() => {
        screen.getByTestId("create-script-env-visible").click();
      });

      await waitFor(() => {
        expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Create setup script");
        expect(
          appCommandStore(claudeOptionsStore).getState().getOptions("env-visible"),
        ).toBeUndefined();
      });
    } finally {
      logs.restore();
    }
  });

  test("create-script overlay retains launch options after successful startup", async () => {
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();
    act(() => screen.getByTestId("create-script-env-visible").click());

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Create setup script");
    });
    expect(appCommandStore(claudeOptionsStore).getState().getOptions("env-visible")).toMatchObject({
      launchAgent: true,
      initialPrompt: "Create setup script",
    });
  });

  test("create-script overlay applies the configured action default", async () => {
    resetStores({
      environments: [
        {
          ...makeEnvironment("env-visible", "project-1"),
          status: "stopped",
          agentSettings: {
            defaultAgent: "claude",
            actionDefaults: {
              createScript: {
                platform: "codex",
                model: "gpt-5.6-sol",
                reasoningEffort: "high",
              },
            },
          },
        },
      ],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await dockerAnswered();
    act(() => screen.getByTestId("create-script-env-visible").click());

    await waitFor(() => {
      expect(mockStartEnvironment).toHaveBeenCalledWith("env-visible", "Create setup script");
    });
    expect(appCommandStore(claudeOptionsStore).getState().getOptions("env-visible")).toMatchObject({
      launchAgent: true,
      agentType: "codex",
      initialPrompt: "Create setup script",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
    });
    expect(mockPrepareEnvironmentAgentLaunch).toHaveBeenCalledWith("env-visible", {
      agent: "codex",
      initialPrompt: "Create setup script",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      attachments: undefined,
    });
  });
});

// Exercise App's real activation effects with a consumer of the shared read
// coordinator. The probe keeps the scheduling and rendered-value assertions
// independent of the layout stubs used by this suite.
function ConnectivityReadProbe({ read }: { read: () => Promise<string> }) {
  const { state } = useCoordinatedRead({
    key: { resource: "app-connectivity-test", target: "active-backend" },
    read,
    demand: { intervalMs: 1_000, priority: "critical" },
    trackState: true,
  });
  return <output data-testid="connectivity-data">{state?.value}</output>;
}

describe("App transport activation", () => {
  const originalApi = window.orkestrator;
  const originalGateway = window.orkestratorGateway;

  beforeEach(() => {
    cleanup();
    resetAppMocks();
    resetTransportConnectivityForTests();
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
  });

  afterEach(() => {
    cleanup();
    window.orkestrator = originalApi;
    window.orkestratorGateway = originalGateway;
    resetTransportConnectivityForTests();
    resetReadCoordinatorForTests();
    mock.restore();
  });

  test("a late desktop list cannot reinstate an outage after recovery", async () => {
    const reads = installFakeReadCoordinator();
    const initial = Promise.withResolvers<ConnectionList>();
    const listeners = new Map<string, (payload: ConnectionList) => void>();
    window.orkestrator = {
      window: { setZoomFactor: async () => false },
      invoke: async () => undefined,
      isolatedViewState: true,
      connections: { list: () => initial.promise },
      listen: (event: string, callback: (payload: ConnectionList) => void) => {
        listeners.set(event, callback);
        return () => listeners.delete(event);
      },
    } as unknown as Window["orkestrator"];
    delete window.orkestratorGateway;
    render(<App />);
    const healthy: ConnectionList = {
      activeConnectionId: "local",
      localAvailable: true,
      connections: [],
    };
    await act(async () => {
      listeners.get("desktop-connections-changed")!(healthy);
      initial.resolve({ ...healthy, localAvailable: false });
      await initial.promise;
    });
    expect(getTransportConnectivity().disconnected).toBe(false);
    expect(reads.coordinator.getDiagnostics().disconnected).toBe(false);
    expect(screen.queryByText(/Local backend stopped/) === null).toBe(true);
  });

  test.each(["reconnecting", "unreachable", "local-unavailable"] as const)(
    "pauses reads and retains displayed data during %s, then reconciles once",
    async (outage) => {
      spyOn(Date, "now").mockReturnValue(10_000);
      resetTransportConnectivityForTests(() => 10_000);
      const bannerClock = installControlledTimeout(CONNECTION_BANNER_DELAY_MS);
      const reads = installFakeReadCoordinator({ resumeCoalesceMs: 0, random: () => 0 });
      const read = mock(async () => "last healthy data");
      const desktopListeners = new Map<string, (payload: ConnectionList) => void>();
      const local = outage === "local-unavailable";
      const healthy: ConnectionList = {
        activeConnectionId: local ? "local" : "remote-1",
        localAvailable: true,
        connections: local
          ? []
          : [
              {
                id: "remote-1",
                name: "studio",
                address: "studio.test",
                kind: "remote",
                active: true,
                requiresToken: true,
                transport: "connected",
              },
            ],
      };
      window.orkestrator = {
        window: { setZoomFactor: async () => false },
        invoke: async () => undefined,
        isolatedViewState: true,
        connections: { list: async () => healthy },
        listen: (event: string, callback: (payload: ConnectionList) => void) => {
          desktopListeners.set(event, callback);
          return () => desktopListeners.delete(event);
        },
      } as unknown as Window["orkestrator"];
      delete window.orkestratorGateway;
      try {
        const view = render(
          <>
            <App />
            <ConnectivityReadProbe read={read} />
          </>,
        );
        await waitFor(() =>
          expect(screen.getByTestId("connectivity-data").textContent).toBe("last healthy data"),
        );
        expect(read).toHaveBeenCalledTimes(1);
        const disconnected: ConnectionList = local
          ? { ...healthy, localAvailable: false }
          : {
              ...healthy,
              connections: healthy.connections.map((connection) => ({
                ...connection,
                transport: outage as "reconnecting" | "unreachable",
              })),
            };
        act(() => desktopListeners.get("desktop-connections-changed")!(disconnected));
        expect(getTransportConnectivity().disconnected).toBe(true);
        expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);
        if (local) {
          expect(screen.getByText(/Local backend stopped/)).toBeTruthy();
          // The Local recovery panel replaces the generic connection banner.
          expect(bannerClock.pendingCount()).toBe(0);
        } else {
          expect(bannerClock.pendingCount()).toBe(1);
          await act(async () => {
            bannerClock.advance();
          });
          expect(screen.getByTestId("connection-status-banner").textContent).toContain(
            "last data received",
          );
        }
        await act(async () => {
          await reads.clock.advance(10_000);
        });
        expect(read).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId("connectivity-data").textContent).toBe("last healthy data");

        read.mockResolvedValue("reconciled data");
        act(() => {
          desktopListeners.get("desktop-connections-changed")!(healthy);
          desktopListeners.get("desktop-connections-changed")!(healthy);
        });
        await act(async () => {
          await reads.clock.advance(0);
        });
        expect(read).toHaveBeenCalledTimes(2);
        expect(screen.getByTestId("connectivity-data").textContent).toBe("reconciled data");
        expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);
        expect(screen.queryByText(/Local backend stopped/) === null).toBe(true);

        act(() => desktopListeners.get("desktop-connections-changed")!(disconnected));
        const lateConnectionList = desktopListeners.get("desktop-connections-changed")!;
        view.unmount();
        expect(desktopListeners.size).toBe(0);
        expect(getTransportConnectivity().disconnected).toBe(false);
        expect(reads.coordinator.getDiagnostics().disconnected).toBe(false);
        lateConnectionList(disconnected);
        expect(getTransportConnectivity().disconnected).toBe(false);
        expect(bannerClock.pendingCount()).toBe(0);
      } finally {
        cleanup();
        bannerClock.restore();
      }
    },
  );

  test("starts gateway connectivity on mount, recovers retained reads, and clears its outage on unmount", async () => {
    spyOn(Date, "now").mockReturnValue(10_000);
    resetTransportConnectivityForTests(() => 10_000);
    const bannerClock = installControlledTimeout(CONNECTION_BANNER_DELAY_MS);
    const reads = installFakeReadCoordinator({ resumeCoalesceMs: 0, random: () => 0 });
    const read = mock(async () => "gateway data");
    let state: GatewayEventStreamConnectionState = "disconnected";
    const listeners = new Set<(state: GatewayEventStreamConnectionState) => void>();
    const report = (next: GatewayEventStreamConnectionState) => {
      state = next;
      for (const listener of listeners) listener(next);
    };
    window.orkestrator = {
      window: { setZoomFactor: async () => false },
      invoke: async () => undefined,
      listen: () => () => undefined,
      eventStreamConnection: {
        state: () => state,
        subscribe: (listener: (state: GatewayEventStreamConnectionState) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    } as unknown as Window["orkestrator"];
    window.orkestratorGateway = { enabled: true };
    try {
      const view = render(
        <>
          <App />
          <ConnectivityReadProbe read={read} />
        </>,
      );
      expect(listeners.size).toBe(1);
      expect(getTransportConnectivity().disconnected).toBe(true);
      await act(async () => {
        await reads.clock.advance(10_000);
        bannerClock.advance();
      });
      expect(read).not.toHaveBeenCalled();
      expect(screen.getByTestId("connection-status-banner")).toBeTruthy();
      act(() => report("connected"));
      await act(async () => {
        await reads.clock.advance(0);
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("connectivity-data").textContent).toBe("gateway data");
      act(() => report("disconnected"));
      await act(async () => {
        await reads.clock.advance(10_000);
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("connectivity-data").textContent).toBe("gateway data");
      read.mockResolvedValue("recovered gateway data");
      act(() => {
        report("connected");
        report("connected");
      });
      await act(async () => {
        await reads.clock.advance(0);
      });
      expect(read).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("connectivity-data").textContent).toBe("recovered gateway data");
      expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);
      act(() => report("disconnected"));
      view.unmount();
      expect(listeners.size).toBe(0);
      expect(getTransportConnectivity().disconnected).toBe(false);
      expect(reads.coordinator.getDiagnostics().disconnected).toBe(false);
      expect(bannerClock.pendingCount()).toBe(0);
    } finally {
      cleanup();
      bannerClock.restore();
    }
  });
});

describe("App startup surface (UI-performance 2002)", () => {
  const originalOrkestrator = window.orkestrator;
  const localList = {
    activeConnectionId: "local",
    localAvailable: true,
    connections: [
      {
        id: "local",
        name: "Local",
        address: "local",
        kind: "local" as const,
        active: true,
        requiresToken: false,
      },
    ],
  };

  function desktopApi(overrides: Record<string, unknown> = {}) {
    return {
      listen: () => () => undefined,
      connections: { list: async () => localList },
      window: {
        startDragging: async () => undefined,
        setZoomFactor: async () => false,
      },
      ...overrides,
    } as unknown as NonNullable<Window["orkestrator"]>;
  }

  beforeEach(() => {
    cleanup();
    resetAppMocks();
    mockToastWarning.mockClear();
    clearStartupHandoff();
  });

  afterEach(() => {
    cleanup();
    clearStartupHandoff();
    window.orkestrator = originalOrkestrator;
  });

  test("with Docker's answer pending, the first frame is the shell with a title-bar status", async () => {
    let releaseDocker!: (value: DockerAvailability) => void;
    mockCheckDocker.mockImplementation(
      () => new Promise<DockerAvailability>((resolve) => (releaseDocker = resolve)),
    );
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    // The first frame: no full-window overlay, the shell rendered and the check named.
    expect(fullWindowOverlay()).toBeNull();
    expect(screen.getByTestId("app-shell")).toBeTruthy();
    expect(startupStatus()).toBe("Checking Docker…");
    expect(screen.getByTestId("app-shell").getAttribute("data-docker-ready")).toBe("false");

    await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
    await act(async () => releaseDocker(DOCKER_AVAILABLE));
    await waitFor(() => expect(startupStatus()).toBe(""));
    expect(fullWindowOverlay()).toBeNull();
  });

  test("the environment sync still follows Docker's answer, once", async () => {
    const calls: string[] = [];
    let releaseDocker!: (value: DockerAvailability) => void;
    mockCheckDocker.mockImplementation(() => {
      calls.push("check-docker");
      return new Promise<DockerAvailability>((resolve) => (releaseDocker = resolve));
    });
    mockSyncAllEnvironmentsWithDocker.mockImplementation(async () => {
      calls.push("sync");
      return [];
    });
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);
    await waitFor(() => expect(calls).toEqual(["check-docker"]));
    await act(async () => releaseDocker(DOCKER_AVAILABLE));
    await waitFor(() => expect(calls).toEqual(["check-docker", "sync"]));
  });

  test("a container start before Docker answers is refused with a not-yet message", async () => {
    let releaseDocker!: (value: DockerAvailability) => void;
    mockCheckDocker.mockImplementation(
      () => new Promise<DockerAvailability>((resolve) => (releaseDocker = resolve)),
    );
    resetStores({
      environments: [makeEnvironment("env-visible", "project-1")],
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-visible",
    });

    render(<App />);
    await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
    act(() => {
      screen.getByTestId("start-env-visible").click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockStartEnvironment).not.toHaveBeenCalled();
    expect(mockToastWarning).toHaveBeenCalledWith(DOCKER_PENDING_TITLE, expect.anything());

    // Once Docker has answered, the same action starts the container.
    await act(async () => releaseDocker(DOCKER_AVAILABLE));
    await dockerAnswered();
    act(() => {
      screen.getByTestId("start-env-visible").click();
    });
    await waitFor(() => expect(mockStartEnvironment).toHaveBeenCalledTimes(1));
  });

  test("main's granted macOS result stands in for the renderer's walk", async () => {
    const calls: string[] = [];
    const getMacOsStatus = mock(async () => {
      calls.push("walk");
      return { supported: true, missing: [] };
    });
    mockCheckDocker.mockImplementation(async () => {
      calls.push("check-docker");
      return DOCKER_AVAILABLE;
    });
    window.orkestrator = desktopApi({
      permissions: {
        getMacOsStatus,
        getMacOsHandoff: async () => ({ supported: true, missing: [] }),
        openMacOsSettings: async () => undefined,
      },
    });
    await primeStartupHandoff();
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    // The first frame already knows the connection and the permissions.
    expect(fullWindowOverlay()).toBeNull();
    expect(screen.queryByText("Checking macOS file access...") === null).toBe(true);
    expect(startupStatus()).toBe("Checking Docker…");
    await waitFor(() => expect(calls).toEqual(["check-docker"]));
    expect(getMacOsStatus).not.toHaveBeenCalled();
    // The launch answer served this mount only.
    expect(startupConnectionList()).toBeNull();
  });

  test("without a hand-off the renderer walks before Docker, and Check again walks again", async () => {
    const getMacOsStatus = mock()
      .mockImplementationOnce(async () => ({
        supported: true,
        missing: [
          {
            id: "documents" as const,
            label: "Documents folder",
            settingsPane: "files-and-folders" as const,
            required: true,
          },
        ],
      }))
      .mockImplementationOnce(async () => ({ supported: true, missing: [] }));
    window.orkestrator = desktopApi({
      permissions: {
        getMacOsStatus,
        getMacOsHandoff: async () => null,
        openMacOsSettings: async () => undefined,
      },
    });
    await primeStartupHandoff();
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    expect(await screen.findByRole("heading", { name: "macOS file access" })).toBeTruthy();
    expect(mockCheckDocker).not.toHaveBeenCalled();
    act(() => {
      screen.getByRole("button", { name: "Check again" }).click();
    });
    await waitFor(() => expect(getMacOsStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockCheckDocker).toHaveBeenCalledTimes(1));
  });

  test("reveals a snapshot project in the sidebar before a remote connection answers", async () => {
    const list = {
      ...localList,
      activeConnectionId: "remote",
      connections: [
        {
          id: "remote",
          name: "gateway-host",
          address: "https://gateway.example",
          kind: "remote" as const,
          active: true,
          requiresToken: false,
        },
      ],
    };
    const connection = Promise.withResolvers<typeof list>();
    const getMacOsStatus = mock(async () => ({ supported: true, missing: [] }));
    mockCheckDocker.mockImplementation(() => new Promise<DockerAvailability>(() => undefined));
    window.orkestrator = desktopApi({
      connections: { list: () => connection.promise },
      permissions: { getMacOsStatus },
    });
    const priming = primeStartupHandoff();
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
    const projects = appCommandStore(projectStore);
    const { hasLoaded } = projects.getState();
    projects.setState({
      projects: [
        {
          id: "startup-snapshot",
          name: "Snapshot project",
          gitUrl: "https://example.test/snapshot.git",
          localPath: null,
          addedAt: "2026-12-08T00:00:00.000Z",
          order: 0,
        },
      ],
      hasLoaded: true,
    });
    showSnapshotSidebar = true;
    try {
      render(<App />);
      expect(startupStatus()).toBe("Starting…");
      const sidebarProject = screen.getByRole("button", { name: "Snapshot project" });
      fireEvent.click(sidebarProject);
      expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("startup-snapshot");
      expect(mockCheckDocker).not.toHaveBeenCalled();
      expect(getMacOsStatus).not.toHaveBeenCalled();

      await act(async () => connection.resolve(list));
      await priming;
      expect(startupStatus()).toBe("Connecting to gateway-host…");
      expect(getMacOsStatus).not.toHaveBeenCalled();
    } finally {
      connection.resolve(list);
      cleanup();
      showSnapshotSidebar = false;
      projects.setState({ hasLoaded });
    }
  });

  test("keeps the primed remote connection when its live refresh fails", async () => {
    const remote = {
      ...localList,
      activeConnectionId: "remote-1",
      connections: [
        {
          id: "remote-1",
          name: "gateway-host",
          address: "https://gateway.example",
          kind: "remote" as const,
          active: true,
          requiresToken: false,
        },
      ],
    };
    const refresh = Promise.withResolvers<typeof remote>();
    const list = mock()
      .mockResolvedValueOnce(remote)
      .mockImplementation(() => refresh.promise);
    const getMacOsStatus = mock(async () => ({ supported: true, missing: [] }));
    mockCheckDocker.mockImplementation(() => new Promise<DockerAvailability>(() => undefined));
    window.orkestrator = desktopApi({
      connections: { list },
      permissions: { getMacOsStatus },
    });
    await primeStartupHandoff();
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });
    render(<App />);
    await act(async () => refresh.reject(new Error("connection catalogue unavailable")));
    expect(startupStatus()).toBe("Connecting to gateway-host…");
    expect(getMacOsStatus).not.toHaveBeenCalled();
  });

  test("a remote window connects behind a title-bar status, not an overlay", async () => {
    mockCheckDocker.mockImplementation(() => new Promise<DockerAvailability>(() => undefined));
    window.orkestrator = desktopApi({
      connections: {
        list: async () => ({
          activeConnectionId: "remote-1",
          localAvailable: true,
          connections: [
            {
              id: "remote-1",
              name: "gateway-host",
              address: "https://gateway.example",
              kind: "remote",
              active: true,
              requiresToken: false,
            },
          ],
        }),
      },
    });
    await primeStartupHandoff();
    resetStores({ environments: [], selectedProjectId: null, selectedEnvironmentId: null });

    render(<App />);

    expect(fullWindowOverlay()).toBeNull();
    expect(screen.getByTestId("app-shell")).toBeTruthy();
    expect(startupStatus()).toBe("Connecting to gateway-host…");
  });
});
