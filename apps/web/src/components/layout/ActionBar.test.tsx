import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";
import { formatPreviewIntentUri } from "@orkestrator/protocol/preview-services";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { FakeNodeClient, renderInAppCommandScope } from "@/test/render-in-node-scope";
import { NodeScopeProvider } from "@/lib/node-scope/providers";
import { portalStore } from "@/lib/portal/portal-store";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import type { BackendId } from "@orkestrator/protocol/federation";
import { createContext, useContext, useState } from "react";
import * as realAlertDialog from "@/components/ui/alert-dialog";
import * as realContextMenu from "@/components/ui/context-menu";
import * as realTooltip from "@/components/ui/tooltip";
import * as realStores from "@/stores";
import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import type { MultiReviewState } from "@/stores/multiReviewStore";
import * as realFilesPanelChrome from "@/stores/filesPanelChromeStore";
import * as realUIChrome from "@/stores/uiChromeStore";
import * as realHooks from "@/hooks";
import * as realContexts from "@/contexts";
import * as realBackend from "@/lib/backend";
import * as realKanbanStore from "@/stores/kanbanStore";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import { WORKSPACE_BAR_HEIGHT_CLASS } from "@/components/pane-layout/TabShell";
import * as realUseFileSearch from "@/hooks/useFileSearch";
import * as realPaneLayoutAuthoritative from "@/lib/pane-layout-authoritative";
import { resetTabLaunches } from "@/lib/tab-launch";
import { tabLaunchStore } from "@/stores/tabLaunchStore";
import { getAllLeaves, paneLayoutStore } from "@/stores/paneLayoutStore";
import { prMonitorStore } from "@/stores/prMonitorStore";
import { useAppDialogStore } from "@/stores/appDialogStore";
import { coordinatorActivityStore } from "@/stores/coordinatorActivityStore";
import { useMergePrRequestStore } from "@/stores/mergePrRequestStore";
import type { Environment, PrState, Project } from "@/types";
import type { ProjectBoardTab } from "@/stores";
import type { ActionDefaults } from "@orkestrator/protocol/action-defaults";
import type { MultiReviewActionResult } from "@orkestrator/protocol/multi-review";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import type { PrCheckSummary } from "@orkestrator/protocol/pr-monitor";
import type { KanbanTask, MultiReviewLaunchDefaultRows } from "@/lib/backend";
import {
  CLICK_SUPPRESSION_MS,
  restoreLongPressTimingsForTests,
  setLongPressTimingsForTests,
} from "@/hooks/useLongPressAction";
import {
  mockToastError as toastErrorMock,
  mockToastInfo as toastInfoMock,
  mockToastSuccess as toastSuccessMock,
  mockToastWarning as toastWarningMock,
} from "../../../../../tests/mocks/sonner";
import {
  installControlledTimeout,
  type ControlledTimeout,
} from "../../../../../tests/helpers/controlled-timeout";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { appCommandStore } from "@/test/app-command-store";

/** Outside a node scope provider, components act for the app's command node. */
const commandNodeId = () => getWindowScope().commandScope().nodeId;

const realAlertDialogSnapshot = { ...realAlertDialog };
const realContextMenuSnapshot = { ...realContextMenu };
const realTooltipSnapshot = { ...realTooltip };
const realStoresSnapshot = { ...realStores };
const realFilesPanelChromeSnapshot = { ...realFilesPanelChrome };
const realUIChromeSnapshot = { ...realUIChrome };
const realHooksSnapshot = { ...realHooks };
const realContextsSnapshot = { ...realContexts };
const realBackendSnapshot = { ...realBackend };
const realKanbanStoreSnapshot = { ...realKanbanStore };
const realUseFileSearchSnapshot = { ...realUseFileSearch };
const realPaneLayoutAuthoritativeSnapshot = { ...realPaneLayoutAuthoritative };

type MergeOutcome = {
  outcome: "merged" | "pending" | "unknown";
  cleanupOutcome: "not-requested" | "pending" | "completed" | "failed";
  cleanupError?: string;
};

const deleteEnvironmentMock = mock(async (_environmentId: string) => {});
const currentDeletingEnvironments = new Set<string>();
const currentDeletingProjects = new Set<string>();
const mergeEnvironmentPrMock = mock(
  async (
    _environmentId: string,
    _method: string,
    _deleteBranch: boolean,
    _cleanupAfterMerge: boolean,
  ): Promise<MergeOutcome> => ({
    outcome: "merged",
    cleanupOutcome: "not-requested",
  }),
);
const mergePrMock = mock(
  async (
    _containerId: string,
    _method: string,
    _deleteBranch: boolean,
  ): Promise<{ outcome: "merged" | "pending" | "unknown" }> => ({ outcome: "merged" }),
);
const openInEditorMock = mock(async (_containerId: string, _editor: string) => {});
const openLocalInEditorMock = mock(async (_worktreePath: string, _editor: string) => {});
const readContainerFileMock = mock(async (_containerId: string, _path: string) => ({
  content: "{}",
}));
const readLocalFileMock = mock(async (_worktreePath: string, _path: string) => ({ content: "{}" }));
// Mirrors `backend.setEnvironmentPr`; keep the parameters in step with it so
// argument assertions here cannot be written against a signature that does not
// exist.
const setEnvironmentPrBackendMock = mock(
  async (
    _environmentId: string,
    _prUrl: string,
    _prState: PrState,
    _hasMergeConflicts: boolean | null,
  ) => {},
);
const setEnvironmentPRStoreMock = mock(() => {});
const createTabMock = mock((_agent: string, _options?: unknown) => true);
const launchNativeAgentJobMock = mock(
  async (
    _input: Record<string, unknown>,
  ): Promise<Awaited<ReturnType<typeof realBackend.launchNativeAgentJob>>> => ({
    jobId: "resolve-job",
    environmentId: "env-1",
    tabId: "agent-job-resolve",
    agent: "codex",
    logicalSessionKey: "env-env-1:agent-job-resolve",
    status: "accepted",
  }),
);
const teardownTabMock = mock(async (_input: unknown) => ({ completed: true }));
const launchTerminalJobMock = mock(
  async (
    _input: Record<string, unknown>,
  ): Promise<Awaited<ReturnType<typeof realBackend.launchTerminalJob>>> => ({
    jobId: "terminal-job",
    environmentId: "env-1",
    tabId: "terminal-job-run",
    tabType: "plain",
    sessionId: "terminal-session",
    status: "started",
  }),
);
const requestPaneTabActivationMock = mock((environmentId: string, tabId: string) =>
  realPaneLayoutAuthoritativeSnapshot.requestPaneTabActivation(environmentId, tabId),
);
// The controller reaches the pane layout store imperatively, so the real store
// action is swapped rather than the module mocked: `@/stores/paneLayoutStore`
// stays real for every other suite.
const clearTabInitialPromptMock = mock((_tabId: string, _environmentId?: string) => {});
const realClearTabInitialPrompt = appCommandStore(paneLayoutStore).getState().clearTabInitialPrompt;
const enqueuePromptQueueMessageMock = mock(
  async (_queueKey: string, _environmentId: string, _message: unknown) => ({}),
);

const startedMultiReview = { id: "multi-workflow-1", phase: "reviewing" as const };
/** The backend's answer to `launch_multi_review`: it started the review and opened its tab. */
const launched = (overrides: Partial<MultiReviewActionResult> = {}) =>
  ({
    workflow: startedMultiReview,
    reused: false,
    outcome: "opened",
    ui: { status: "opened", tabId: "multi-review:multi-workflow-1", paneId: "default" },
    ...overrides,
  }) as unknown as MultiReviewActionResult;
const defaultLaunch = async (_input: unknown): Promise<MultiReviewActionResult> => launched();
const launchMultiReviewMock = mock(defaultLaunch);
// The configure dialog's defaults read: the node answers from the same saved
// Multi Review settings this file configures.
const defaultLaunchDefaults = async (
  _environmentId: string,
): Promise<MultiReviewLaunchDefaultRows> => ({
  reviewers: [
    { agent: "codex", model: "gpt-6.1-sol" },
    { agent: "claude", model: "sonnet" },
  ],
  reviewModel: { agent: "codex", model: "gpt-6.1-sol" },
  addressFindingsModel: { agent: "codex", model: "gpt-6.1-sol" },
  autoAddressFindings: currentMultiReviewSettings?.autoFix ?? false,
  autoPr: currentMultiReviewSettings?.autoPr ?? false,
});
const getMultiReviewLaunchDefaultsMock = mock(defaultLaunchDefaults);
// Existing review-only cases have no promotable source tab. Keep the new
// manual-dialog read at the backend boundary, with a valid typed answer.
const autoPipelineSourcesMock = mock(
  async (
    _environmentId: string,
  ): Promise<Awaited<ReturnType<typeof realBackend.autoPipelineSources>>> => ({
    available: false,
    sources: [],
  }),
);

/**
 * Right-click Multi Review and wait for the dialog to read the node's saved
 * defaults: its rows are not editable until that answer arrives.
 */
async function openConfiguredMultiReview() {
  fireEvent.contextMenu(screen.getByRole("button", { name: "Multi Review" }));
  await waitFor(() =>
    expect(screen.queryByTestId("multi-review-defaults-status") === null).toBe(true),
  );
}
const installMultiReviewWorkflowMock = mock((_workflow: unknown) => {});
const removeMultiReviewWorkflowMock = mock((_workflowId: string) => {});
const selectTabMock = mock((_index: number) => {});
const closeActiveTabMock = mock(() => {});
const selectEnvironmentMock = mock((_environmentId: string | null) => {});
const selectProjectMock = mock((_projectId: string | null) => {});
const setProjectCollapsedMock = mock((_projectId: string, _collapsed: boolean) => {});
const setProjectBoardTabMock = mock((_tab: string) => {});
let projectBoardActionLog: string[] = [];
const toggleFilesPanelMock = mock(() => {});
const openFilesPanelOnAllFilesMock = mock(() => {});
const selectProjectAndEnvironmentMock = mock((_projectId: string, _environmentId: string) => {});
const addEnvironmentStoreMock = mock((_environment: Environment) => {});
const getRepositoryConfigMock = mock(async (_projectId: string) => ({
  defaultBranch: "main",
  prBaseBranch: "main",
}));
const getProjectGitStatusMock = mock(async (_projectId: string) => ({
  branches: [
    { ref: "refs/remotes/origin/main", name: "origin/main", kind: "remote", remote: "origin" },
    {
      ref: "refs/remotes/origin/release/2.0",
      name: "origin/release/2.0",
      kind: "remote",
      remote: "origin",
    },
  ],
}));
const ensureProjectHomeEnvironmentMock = mock(
  async (projectId: string): Promise<Environment> =>
    ({
      id: "project-home-1",
      projectId,
      projectHome: true,
      environmentType: "local",
      worktreePath: "/tmp/repo",
      status: "running",
    }) as Environment,
);
const toggleSidebarMock = mock(() => {});
const addCommentMock = mock(async (_taskId: string, _body: string) => {});
const updateTaskMock = mock(async (_taskId: string, _updates: unknown) => {});
const viewPRMock = mock(() => {});
const setModeCreatePendingMock = mock(() => {});
const setModeMergePendingMock = mock(() => {});
const refreshFileSearchMock = mock(async () => undefined);
const armRefreshAfterAgentCompletionMock = mock(async (): Promise<string | null> => "armed-at-1");
const disarmRefreshAfterAgentCompletionMock = mock(async (_armedAt: string) => {});
const updateProjectMock = mock(async () => {});
const updateEnvironmentMock = mock(() => {});
const setEnvironmentAutoMergeMock = mock(
  async (_id: string, enabled: boolean): Promise<Environment> => ({
    ...currentEnvironment,
    autoMerge: enabled,
  }),
);
let logs: LogCapture;
const originalConsoleError = console.error;
const originalConsoleLog = console.log;
const originalConsoleWarn = console.warn;
let writeTextMock: ReturnType<typeof mock>;

const selectedEnvironment: Environment = {
  id: "env-1",
  projectId: "project-1",
  name: "feature-env",
  branch: "feature/very-long-error",
  containerId: "container-1",
  status: "running",
  prUrl: "https://github.com/org/repo/pull/1",
  prState: "merged",
  prBaseBranch: "main",
  hasMergeConflicts: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  networkAccessMode: "restricted",
  order: 0,
  environmentType: "containerized",
};

const mainDestination = {
  expectedPrUrl: "https://github.com/org/repo/pull/1",
  expectedBaseRef: "main",
  expectedTargetBranch: "main",
};

const selectedProject: Project = {
  id: "project-1",
  name: "repo",
  gitUrl: "git@github.com:org/repo.git",
  localPath: "/tmp/repo",
  addedAt: "2026-01-01T00:00:00.000Z",
  order: 0,
};

/** The environment working directly in the project's checkout. */
const projectHomeEnvironment: Environment = {
  ...selectedEnvironment,
  id: "project-home-1",
  name: "project-home",
  branch: "main",
  containerId: null,
  environmentType: "local",
  worktreePath: "/tmp/repo",
  projectHome: true,
  prUrl: null,
  prState: null,
  hasMergeConflicts: null,
};

let currentEnvironment: Environment = selectedEnvironment;
let currentCheckSummary: PrCheckSummary | null = null;
let currentUseRealPullRequest = false;
let currentSelectedEnvironmentId: string | null = selectedEnvironment.id;
let currentClaudeModel = "claude-default-model";
let currentCodexModel = "codex-default-model";
let currentClaudeFastMode: boolean | undefined;
let currentCodexFastMode: boolean | undefined;
let currentCodexReasoningEffort = "medium";
let currentOpenCodeModel = "opencode/default-model";
let currentSelectedProjectId: string | null = selectedProject.id;
/**
 * Environments and projects that exist in the store but are not the current
 * selection. Settings dialogs pin by id and read the store reactively, so a
 * pinned entity has to keep existing in the list independently of selection.
 */
let currentOtherEnvironments: Environment[] = [];
let currentOtherProjects: Project[] = [];
/** Projects removed from the store, to model a deletion while a dialog is open. */
let currentDeletedProjectIds = new Set<string>();
let currentProjectBoardTab: ProjectBoardTab = "kanban";
let currentChanges: unknown[] = [];
let currentFilesPanelOpen = false;
let currentSidebarOpen = true;
let currentReviewPrompt: string | undefined;
let currentDefaultAgent: "claude" | "opencode" | "codex" | undefined = "codex";
let currentEnabledAgentPlatforms:
  Array<"claude" | "codex" | "cursor" | "grok" | "opencode"> | undefined;
let currentActionDefaults: ActionDefaults | undefined;
let currentMultiReviewSettings: AgentSettingsTier["multiReview"];
let currentPreferredEditor: "vscode" | "cursor" | undefined = "vscode";
let currentExperimentalGraphs: boolean | undefined;
let currentExperimentalTmux: boolean | undefined;
let currentRepositoryConfig: Record<
  string,
  { prBaseBranch?: string; defaultBranch?: string; agentSettings?: AgentSettingsTier }
> = {
  "project-1": { prBaseBranch: "main" },
};
let currentWorkspaceReady = false;
let currentSetupScriptsRunning = false;
let currentTabCount = 0;
/**
 * Whether a terminal container has registered a tab factory. It is null
 * whenever the environment's terminal is not mounted or ready, which is a
 * distinct condition from having reached the tab limit.
 */
let currentCreateTabRegistered = true;
let currentKanbanNotes = "";
let currentKanbanNotesProjectId: string | null = null;
let currentTaskAssociation: {
  task: Partial<KanbanTask> | undefined;
  taskId: string | undefined;
} = { task: undefined, taskId: undefined };

function selectState<TState, TResult>(
  state: TState,
  selector?: (state: TState) => TResult,
): TResult | TState {
  return selector ? selector(state) : state;
}

function longError(prefix: string) {
  return `${prefix} ${"x".repeat(500)}\n${"y".repeat(500)}`;
}

function findErrorAlert(label: string) {
  return screen.getByText((_content, element) => element?.textContent?.startsWith(label) ?? false);
}

function expectProviderMenuOrder(action: string) {
  expect(
    screen
      .getAllByRole("button")
      .map((button) => button.textContent?.trim())
      .filter((label) => label?.startsWith(`${action} `)),
  ).toEqual([`${action} Claude`, `${action} Codex`, `${action} OpenCode`]);
}

/**
 * Points the review dialog's one agent/model/reasoning picker at a provider.
 *
 * The menu keeps itself open while the platform rail is browsed and marks the
 * rest of the dialog `aria-hidden` meanwhile, so it has to be dismissed before
 * the launch buttons are reachable again.
 */
function chooseReviewProvider(platform: string) {
  fireEvent.pointerDown(screen.getByRole("combobox", { name: "Agent, model and reasoning" }));
  fireEvent.click(screen.getByRole("button", { name: `${platform} models` }));
  fireEvent.keyDown(document.body, { key: "Escape" });
}

function confirmMerge() {
  fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));
  fireEvent.click(screen.getAllByRole("button", { name: "Merge PR" }).at(-1)!);
}

function confirmMergeAndCleanup() {
  fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));
  fireEvent.click(screen.getByRole("button", { name: "Merge & Cleanup" }));
}

/** The toolbar's single Merge PR button; its dialog repeats the name, so take the first. */
function mergePrButton(): HTMLButtonElement {
  return screen.getAllByRole("button", {
    name: /^(Merge PR|Merging\.\.\.)$/,
  })[0] as HTMLButtonElement;
}

function mergeOptions(): HTMLElement | null {
  return screen.queryByRole("group", { name: "Merge options" });
}

/** The Merge PR dialog's Resolve option, opening the dialog first when it is closed. */
function resolveOption(): HTMLButtonElement {
  if (!mergeOptions()) fireEvent.click(mergePrButton());
  return within(mergeOptions()!).getByRole("button", { name: "Resolve" }) as HTMLButtonElement;
}

const MockContextMenuState = createContext<{
  open: boolean;
  setOpen: (open: boolean) => void;
} | null>(null);

const MockAlertDialogState = createContext<{
  onOpenChange?: (open: boolean) => void;
} | null>(null);

mock.module("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({
    children,
    open,
    onOpenChange,
  }: {
    children: React.ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
  }) =>
    open ? (
      <MockAlertDialogState.Provider value={{ onOpenChange }}>
        <div data-testid="alert-dialog-root">{children}</div>
      </MockAlertDialogState.Provider>
    ) : null,
  AlertDialogAction: function MockAlertDialogAction({
    children,
    className,
    disabled,
    onClick,
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
    const state = useContext(MockAlertDialogState);
    return (
      <button
        className={className}
        disabled={disabled}
        onClick={(event) => {
          onClick?.(event);
          state?.onOpenChange?.(false);
        }}
        type="button"
      >
        {children}
      </button>
    );
  },
  AlertDialogCancel: ({
    children,
    disabled,
    onClick,
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => {
    const state = useContext(MockAlertDialogState);
    return (
      <button
        disabled={disabled}
        onClick={(event) => {
          onClick?.(event);
          state?.onOpenChange?.(false);
        }}
        type="button"
      >
        {children}
      </button>
    );
  },
  AlertDialogContent: ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => (
    <div className={className} data-testid="alert-dialog-content">
      {children}
    </div>
  ),
  AlertDialogDescription: ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => <div className={className}>{children}</div>,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));

mock.module("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => {
    const [open, setOpen] = useState(false);
    return (
      <MockContextMenuState.Provider value={{ open, setOpen }}>
        {children}
      </MockContextMenuState.Provider>
    );
  },
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => {
    const state = useContext(MockContextMenuState);
    return state?.open ? <>{children}</> : null;
  },
  ContextMenuItem: ({
    children,
    disabled,
    onClick,
    onSelect,
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onClick?: () => void;
    onSelect?: () => void;
  }) => {
    const state = useContext(MockContextMenuState);
    return (
      <button
        disabled={disabled}
        onClick={() => {
          (onSelect ?? onClick)?.();
          state?.setOpen(false);
        }}
        type="button"
      >
        {children}
      </button>
    );
  },
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => {
    const state = useContext(MockContextMenuState);
    return (
      <span
        onContextMenu={(event) => {
          event.preventDefault();
          state?.setOpen(true);
        }}
      >
        {children}
      </span>
    );
  },
}));

mock.module("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="tooltip-content">{children}</div>
  ),
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

let useRealSelection = false;
mock.module("@/stores", () => ({
  ...realStoresSnapshot,
  useConfigStore: <T,>(
    selector?: (state: {
      config: {
        global: {
          preferredEditor?: "vscode" | "cursor";
          experimentalGraphs?: boolean;
          experimentalTmux?: boolean;
          reviewInstruction?: string;
          enabledAgentPlatforms?: Array<"claude" | "codex" | "cursor" | "grok" | "opencode">;
          agentSettings?: AgentSettingsTier;
        };
        repositories: Record<string, { prBaseBranch?: string; agentSettings?: AgentSettingsTier }>;
      };
    }) => T,
  ) =>
    selectState(
      {
        config: {
          global: {
            preferredEditor: currentPreferredEditor,
            experimentalGraphs: currentExperimentalGraphs,
            experimentalTmux: currentExperimentalTmux,
            reviewInstruction: currentReviewPrompt,
            enabledAgentPlatforms: currentEnabledAgentPlatforms,
            agentSettings: {
              defaultAgent: currentDefaultAgent,
              actionDefaults: currentActionDefaults,
              multiReview: currentMultiReviewSettings,
              platforms: {
                claude: { model: currentClaudeModel, fastMode: currentClaudeFastMode },
                codex: {
                  model: currentCodexModel,
                  reasoningEffort: currentCodexReasoningEffort,
                  fastMode: currentCodexFastMode,
                },
                opencode: { model: currentOpenCodeModel },
              },
            },
          },
          repositories: currentRepositoryConfig,
        },
      },
      selector,
    ),
  useEnvironmentStore: Object.assign(
    <T,>(
      selector?: (state: {
        environments: Environment[];
        deletingEnvironments: Set<string>;
        deletingStartedAt: Map<string, string>;
        getEnvironmentById: (environmentId: string) => Environment | undefined;
        updateEnvironment: (environmentId: string, environment: Environment) => void;
        setEnvironmentPR: () => void;
      }) => T,
    ) =>
      selectState(
        {
          environments: [
            ...(currentSelectedEnvironmentId ? [currentEnvironment] : []),
            ...currentOtherEnvironments,
          ].map((environment) =>
            environment.id === currentEnvironment.id
              ? {
                  ...environment,
                  setupPhase: (currentSetupScriptsRunning
                    ? "running"
                    : currentWorkspaceReady
                      ? "ready"
                      : "pending") as Environment["setupPhase"],
                }
              : environment,
          ),
          deletingEnvironments: currentDeletingEnvironments,
          deletingStartedAt: new Map<string, string>(),
          isDeleting: (id: string) => currentDeletingEnvironments.has(id),
          getEnvironmentById: (environmentId: string) =>
            environmentId === currentEnvironment.id
              ? {
                  ...currentEnvironment,
                  setupPhase: (currentSetupScriptsRunning
                    ? "running"
                    : currentWorkspaceReady
                      ? "ready"
                      : "pending") as Environment["setupPhase"],
                }
              : undefined,
          updateEnvironment: updateEnvironmentMock,
          setEnvironmentPR: setEnvironmentPRStoreMock,
        },
        selector,
      ),
    {
      // `ensureProjectHomeInStore` publishes the home imperatively.
      getState: () => ({
        environments: [] as Environment[],
        addEnvironment: addEnvironmentStoreMock,
        updateEnvironment: updateEnvironmentMock,
      }),
    },
  ),
  useFilesPanelStore: <T,>(
    selector?: (state: { openPanelOnAllFiles: () => void; changes: unknown[] }) => T,
  ) =>
    selectState(
      { openPanelOnAllFiles: openFilesPanelOnAllFilesMock, changes: currentChanges },
      selector,
    ),
  useProjectStore: Object.assign(
    <T,>(
      selector?: (state: {
        projects: Project[];
        deletingProjects: Set<string>;
        getProjectById: (projectId: string) => Project | undefined;
      }) => T,
    ) =>
      selectState(
        {
          projects: [...currentOtherProjects, selectedProject].filter(
            (project) => !currentDeletedProjectIds.has(project.id),
          ),
          deletingProjects: currentDeletingProjects,
          getProjectById: (projectId: string) =>
            projectId === selectedProject.id && !currentDeletedProjectIds.has(projectId)
              ? selectedProject
              : currentOtherProjects.find((project) => project.id === projectId),
        },
        selector,
      ),
    {
      getState: () => ({
        projects: [...currentOtherProjects, selectedProject].filter(
          (project) => !currentDeletedProjectIds.has(project.id),
        ),
      }),
    },
  ),
  useUIStore: <T,>(
    selector?: (state: {
      selectedEnvironmentId: string | null;
      selectedProjectId: string | null;
      selectEnvironment: (environmentId: string | null) => void;
      selectProject: (projectId: string | null) => void;
      selectProjectAndEnvironment: (projectId: string, environmentId: string) => void;
      setProjectCollapsed: (projectId: string, collapsed: boolean) => void;
      projectBoardTab: ProjectBoardTab;
      setProjectBoardTab: (tab: ProjectBoardTab) => void;
    }) => T,
  ) =>
    useRealSelection
      ? realStoresSnapshot.useUIStore(selector as never)
      : selectState(
          {
            selectedEnvironmentId: currentSelectedEnvironmentId,
            selectedProjectId: currentSelectedProjectId,
            selectEnvironment: selectEnvironmentMock,
            selectProject: selectProjectMock,
            selectProjectAndEnvironment: selectProjectAndEnvironmentMock,
            setProjectCollapsed: setProjectCollapsedMock,
            projectBoardTab: currentProjectBoardTab,
            setProjectBoardTab: setProjectBoardTabMock,
          },
          selector,
        ),
  useMultiReviewStore: {
    getState: () => ({
      replaceWorkflow: installMultiReviewWorkflowMock,
      removeWorkflow: removeMultiReviewWorkflowMock,
    }),
  },
  // The action bar writes its scope's instance (plan item 3003); this def's
  // actions are the mocks the launch tests assert on.
  multiReviewStore: defineScopedStore<MultiReviewState>(
    "multi-review-action-bar-test",
    () => () => ({
      workflows: new Map(),
      replaceWorkflow: installMultiReviewWorkflowMock,
      removeWorkflow: removeMultiReviewWorkflowMock,
    }),
  ),
}));

const loadEnvironmentsMock = mock(async () => {});
mock.module("@/hooks", () => ({
  useEnvironmentActions: () => ({
    deleteEnvironment: deleteEnvironmentMock,
    loadEnvironments: loadEnvironmentsMock,
  }),
  useProjects: () => ({
    updateProject: updateProjectMock,
  }),
  usePullRequest: (options: Parameters<typeof realHooksSnapshot.usePullRequest>[0]) =>
    currentUseRealPullRequest
      ? realHooksSnapshot.usePullRequest(options)
      : {
          prUrl: currentEnvironment.prUrl,
          prState: currentEnvironment.prState,
          hasMergeConflicts: currentEnvironment.hasMergeConflicts,
          checkSummary: currentCheckSummary,
          viewPR: viewPRMock,
          setModeCreatePending: setModeCreatePendingMock,
          setModeMergePending: setModeMergePendingMock,
          armRefreshAfterAgentCompletion: armRefreshAfterAgentCompletionMock,
          disarmRefreshAfterAgentCompletion: disarmRefreshAfterAgentCompletionMock,
        },
}));

mock.module("@/hooks/useFileSearch", () => ({
  useFileSearch: () => ({
    searchFiles: () => [],
    isLoading: false,
    error: null,
    isAvailable: true,
    refresh: refreshFileSearchMock,
  }),
}));

mock.module("@/contexts", () => ({
  MAX_TABS: 10,
  useTerminalContext: () => ({
    closeActiveTab: closeActiveTabMock,
    createTab: currentCreateTabRegistered ? createTabMock : null,
    selectTab: selectTabMock,
    tabCount: currentTabCount,
  }),
}));

mock.module("@/lib/backend", () => ({
  launchNativeAgentJob: launchNativeAgentJobMock,
  launchTerminalJob: launchTerminalJobMock,
  tabActions: () => ({
    get_tab_action: async () => ({ installationId: "node", namespace: "ns", operation: null }),
    start_tab_launch: async (input: Record<string, unknown>) => {
      const { tabId } = await launchTerminalJobMock({
        ...input,
        data: String(input.command) + "\n",
      });
      return {
        installationId: "node",
        namespace: "ns",
        operation: { state: "succeeded", actions: [], tabId },
      };
    },
  }),
  teardownTab: teardownTabMock,
  mergeEnvironmentPr: mergeEnvironmentPrMock,
  mergePr: mergePrMock,
  openInEditor: openInEditorMock,
  openLocalInEditor: openLocalInEditorMock,
  readContainerFile: readContainerFileMock,
  readLocalFile: readLocalFileMock,
  setEnvironmentPr: setEnvironmentPrBackendMock,
  setEnvironmentAutoMerge: setEnvironmentAutoMergeMock,
  launchMultiReview: launchMultiReviewMock,
  getMultiReviewLaunchDefaults: getMultiReviewLaunchDefaultsMock,
  autoPipelineSources: autoPipelineSourcesMock,
  enqueuePromptQueueMessage: enqueuePromptQueueMessageMock,
  ensureProjectHomeEnvironment: ensureProjectHomeEnvironmentMock,
  getProjectGitStatus: getProjectGitStatusMock,
  getRepositoryConfig: getRepositoryConfigMock,
}));

mock.module("@/lib/pane-layout-authoritative", () => ({
  ...realPaneLayoutAuthoritativeSnapshot,
  // The suite renders without a provider, so the scope the controller passes
  // (plan item 3013) is the app's command scope, the real function's default:
  // the mock records the environment and tab only.
  requestPaneTabActivation: (environmentId: string, tabId: string) =>
    requestPaneTabActivationMock(environmentId, tabId),
}));

// The hydrator has its own test file. Snapshot and restore per the Bun mock
// rules in AGENTS.md so a non-isolated run does not leave it faked.
mock.module("@/stores/filesPanelChromeStore", () => ({
  ...realFilesPanelChromeSnapshot,
  useFilesPanelChromeStore: <T,>(
    selector?: (state: { isOpen: boolean; togglePanel: () => void }) => T,
  ) => selectState({ isOpen: currentFilesPanelOpen, togglePanel: toggleFilesPanelMock }, selector),
}));

mock.module("@/stores/uiChromeStore", () => ({
  ...realUIChromeSnapshot,
  useUIChromeStore: Object.assign(
    <T,>(selector?: (state: { sidebarOpen: boolean; toggleSidebar: () => void }) => T) =>
      selectState({ sidebarOpen: currentSidebarOpen, toggleSidebar: toggleSidebarMock }, selector),
    { getState: realUIChromeSnapshot.useUIChromeStore.getState },
  ),
}));

mock.module("@/stores/kanbanStore", () => ({
  useKanbanStore: {
    getState: () => ({
      addComment: addCommentMock,
      currentNotesProjectId: currentKanbanNotesProjectId,
      notes: currentKanbanNotes,
      updateTask: updateTaskMock,
    }),
  },
  findTaskForEnvironment: () => currentTaskAssociation,
}));

const [
  { ActionBar, ACTION_BAR_DIALOGS },
  { OpenFileDialog },
  { preloadNonTargetBranchConfirmation },
] = await Promise.all([
  import("./ActionBar.view"),
  import("./OpenFileDialog"),
  import("./useAutoMergeConfirmation"),
]);
// The launch dialogs load on their first open (plan item 2003). Loaded here,
// each opens in the same render whatever order the tests run in.
await Promise.all([
  ...Object.values(ACTION_BAR_DIALOGS).map((dialog) => dialog.preload()),
  preloadNonTargetBranchConfirmation(),
]);

afterAll(() => {
  restoreLongPressTimingsForTests();
  mock.module("@/components/ui/alert-dialog", () => realAlertDialogSnapshot);
  mock.module("@/components/ui/context-menu", () => realContextMenuSnapshot);
  mock.module("@/components/ui/tooltip", () => realTooltipSnapshot);
  mock.module("@/stores", () => realStoresSnapshot);
  mock.module("@/stores/filesPanelChromeStore", () => realFilesPanelChromeSnapshot);
  mock.module("@/stores/uiChromeStore", () => realUIChromeSnapshot);
  mock.module("@/hooks", () => realHooksSnapshot);
  mock.module("@/contexts", () => realContextsSnapshot);
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("@/lib/pane-layout-authoritative", () => realPaneLayoutAuthoritativeSnapshot);
  mock.module("@/stores/kanbanStore", () => realKanbanStoreSnapshot);
  mock.module("@/hooks/useFileSearch", () => realUseFileSearchSnapshot);
  appCommandStore(paneLayoutStore).setState({
    clearTabInitialPrompt: realClearTabInitialPrompt,
  });
});

// `useHoverTooltip` opens after 500 ms and closes after 100 ms. Tests that
// exercise a hover tooltip control both delays and advance them, rather than
// waiting them out.
type TooltipClocks = { open: ControlledTimeout; close: ControlledTimeout };

async function withTooltipClocks(run: (clocks: TooltipClocks) => Promise<void>): Promise<void> {
  const open = installControlledTimeout(500, { label: "hover tooltip open" });
  const close = installControlledTimeout(100, { label: "hover tooltip close" });
  try {
    await run({ open, close });
  } finally {
    cleanup();
    close.restore();
    open.restore();
  }
}

/** Fires the one armed tooltip timer; none armed means the gesture did not start it. */
async function fireTooltipTimer(clock: ControlledTimeout): Promise<void> {
  expect(clock.pendingCount()).toBe(1);
  await act(async () => {
    clock.advance();
  });
}

beforeEach(() => {
  useAppDialogStore.setState({ request: null });
  currentDeletingEnvironments.clear();
  currentDeletingProjects.clear();
  setLongPressTimingsForTests(15, CLICK_SUPPRESSION_MS);
  cleanup();
  logs = captureLogs();
  console.error = mock(() => {}) as typeof console.error;
  console.log = mock(() => {}) as typeof console.log;
  console.warn = mock(() => {}) as typeof console.warn;
  deleteEnvironmentMock.mockReset();
  mergeEnvironmentPrMock.mockReset();
  mergePrMock.mockReset();
  openInEditorMock.mockReset();
  openLocalInEditorMock.mockReset();
  readContainerFileMock.mockReset();
  readLocalFileMock.mockReset();
  setEnvironmentPrBackendMock.mockReset();
  setEnvironmentPRStoreMock.mockReset();
  createTabMock.mockReset();
  createTabMock.mockImplementation(() => true);
  teardownTabMock.mockReset();
  teardownTabMock.mockImplementation(async () => ({ completed: true }));
  launchNativeAgentJobMock.mockReset();
  launchNativeAgentJobMock.mockImplementation(async () => ({
    jobId: "resolve-job",
    environmentId: "env-1",
    tabId: "agent-job-resolve",
    agent: "codex" as const,
    logicalSessionKey: "env-env-1:agent-job-resolve",
    status: "accepted" as const,
  }));
  launchTerminalJobMock.mockReset();
  launchTerminalJobMock.mockImplementation(async () => ({
    jobId: "terminal-job",
    environmentId: "env-1",
    tabId: "terminal-job-run",
    tabType: "plain",
    sessionId: "terminal-session",
    status: "started" as const,
  }));
  resetTabLaunches();
  requestPaneTabActivationMock.mockReset();
  requestPaneTabActivationMock.mockImplementation((environmentId, tabId) =>
    realPaneLayoutAuthoritativeSnapshot.requestPaneTabActivation(environmentId, tabId),
  );
  enqueuePromptQueueMessageMock.mockReset();
  enqueuePromptQueueMessageMock.mockImplementation(async () => ({}));
  clearTabInitialPromptMock.mockReset();
  appCommandStore(paneLayoutStore).setState({
    clearTabInitialPrompt: clearTabInitialPromptMock,
  });
  launchMultiReviewMock.mockReset();
  launchMultiReviewMock.mockImplementation(defaultLaunch);
  autoPipelineSourcesMock.mockReset();
  autoPipelineSourcesMock.mockResolvedValue({ available: false, sources: [] });
  getMultiReviewLaunchDefaultsMock.mockReset();
  getMultiReviewLaunchDefaultsMock.mockImplementation(defaultLaunchDefaults);
  installMultiReviewWorkflowMock.mockReset();
  removeMultiReviewWorkflowMock.mockReset();
  selectTabMock.mockReset();
  closeActiveTabMock.mockReset();
  toastSuccessMock.mockReset();
  toastErrorMock.mockReset();
  toastInfoMock.mockReset();
  toastWarningMock.mockReset();
  selectEnvironmentMock.mockReset();
  selectProjectMock.mockReset();
  setProjectCollapsedMock.mockReset();
  setProjectBoardTabMock.mockReset();
  projectBoardActionLog = [];
  selectEnvironmentMock.mockImplementation((environmentId) => {
    projectBoardActionLog.push(`environment:${environmentId}`);
    currentSelectedEnvironmentId = environmentId;
  });
  selectProjectMock.mockImplementation((projectId) => {
    projectBoardActionLog.push(`project:${projectId}`);
    currentSelectedProjectId = projectId;
    currentSelectedEnvironmentId = null;
  });
  setProjectCollapsedMock.mockImplementation((projectId, collapsed) => {
    projectBoardActionLog.push(`collapsed:${projectId}:${collapsed}`);
  });
  setProjectBoardTabMock.mockImplementation((tab) => {
    projectBoardActionLog.push(`tab:${tab}`);
    currentProjectBoardTab = tab as typeof currentProjectBoardTab;
  });
  toggleFilesPanelMock.mockReset();
  openFilesPanelOnAllFilesMock.mockReset();
  selectProjectAndEnvironmentMock.mockReset();
  addEnvironmentStoreMock.mockReset();
  ensureProjectHomeEnvironmentMock.mockClear();
  getProjectGitStatusMock.mockClear();
  getRepositoryConfigMock.mockReset();
  getRepositoryConfigMock.mockImplementation(async () => ({
    defaultBranch: "main",
    prBaseBranch: "main",
  }));
  toggleSidebarMock.mockReset();
  addCommentMock.mockReset();
  updateTaskMock.mockReset();
  viewPRMock.mockReset();
  setModeCreatePendingMock.mockReset();
  setModeMergePendingMock.mockReset();
  refreshFileSearchMock.mockReset();
  armRefreshAfterAgentCompletionMock.mockReset();
  armRefreshAfterAgentCompletionMock.mockImplementation(async () => "armed-at-1");
  disarmRefreshAfterAgentCompletionMock.mockReset();
  disarmRefreshAfterAgentCompletionMock.mockImplementation(async () => {});
  updateProjectMock.mockReset();
  updateEnvironmentMock.mockReset();
  setEnvironmentAutoMergeMock.mockClear();
  mergeEnvironmentPrMock.mockImplementation(
    async (_environmentId, _method, _deleteBranch, cleanupAfterMerge) => ({
      outcome: "merged",
      cleanupOutcome: cleanupAfterMerge ? "completed" : "not-requested",
    }),
  );
  mergePrMock.mockImplementation(async () => ({ outcome: "merged" }));
  openInEditorMock.mockImplementation(async () => {});
  openLocalInEditorMock.mockImplementation(async () => {});
  readContainerFileMock.mockImplementation(async () => ({ content: "{}" }));
  readLocalFileMock.mockImplementation(async () => ({ content: "{}" }));
  setEnvironmentPrBackendMock.mockImplementation(async () => {});
  addCommentMock.mockImplementation(async () => {});
  updateTaskMock.mockImplementation(async () => {});
  writeTextMock = mock(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: writeTextMock },
    writable: true,
    configurable: true,
  });
  currentEnvironment = { ...selectedEnvironment };
  currentCheckSummary = null;
  currentUseRealPullRequest = false;
  appCommandStore(realStoresSnapshot.environmentStore).setState({
    environments: [],
    isLoading: false,
    error: null,
  });
  appCommandStore(prMonitorStore).setState({ states: new Map() });
  currentSelectedEnvironmentId = currentEnvironment.id;
  currentSelectedProjectId = selectedProject.id;
  currentOtherEnvironments = [];
  currentOtherProjects = [];
  currentDeletedProjectIds = new Set<string>();
  currentProjectBoardTab = "kanban";
  currentChanges = [];
  currentFilesPanelOpen = false;
  currentSidebarOpen = true;
  currentReviewPrompt = undefined;
  currentDefaultAgent = "codex";
  currentEnabledAgentPlatforms = undefined;
  currentActionDefaults = undefined;
  currentMultiReviewSettings = undefined;
  currentClaudeModel = "claude-default-model";
  currentCodexModel = "codex-default-model";
  currentClaudeFastMode = undefined;
  currentCodexFastMode = undefined;
  currentCodexReasoningEffort = "medium";
  currentOpenCodeModel = "opencode/default-model";
  currentPreferredEditor = "vscode";
  currentExperimentalGraphs = undefined;
  currentExperimentalTmux = undefined;
  currentRepositoryConfig = { "project-1": { prBaseBranch: "main" } };
  currentWorkspaceReady = false;
  currentSetupScriptsRunning = false;
  currentTabCount = 0;
  currentCreateTabRegistered = true;
  currentKanbanNotes = "";
  currentKanbanNotesProjectId = null;
  currentTaskAssociation = { task: undefined, taskId: undefined };
});

afterEach(() => {
  logs.restore();
  console.error = originalConsoleError;
  console.log = originalConsoleLog;
  console.warn = originalConsoleWarn;
});

describe("ActionBar grid presentation", () => {
  test("does not show tooltips when mobile toolbar controls receive focus", async () => {
    jest.useFakeTimers();
    try {
      renderInAppCommandScope(<ActionBar presentation="grid" />);

      fireEvent.focus(screen.getByRole("button", { name: "New native agent tab" }));
      await act(async () => {
        jest.advanceTimersByTime(550);
      });

      expect(screen.queryByText("New native agent tab") === null).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test("does not show regular or context-menu tooltips on mobile pointer hover", async () => {
    jest.useFakeTimers();
    try {
      renderInAppCommandScope(<ActionBar presentation="grid" />);

      const rootButton = screen.getByRole("button", { name: "New root terminal" });
      const nativeButton = screen.getByRole("button", { name: "New native agent tab" });
      fireEvent.mouseEnter(rootButton.parentElement!);
      fireEvent.mouseEnter(nativeButton);
      await act(async () => {
        jest.advanceTimersByTime(550);
      });

      // Only the button's own label carries the text; no tooltip repeats it.
      expect(screen.getAllByText("Root terminal")).toHaveLength(1);
      expect(screen.queryByText("New root terminal") === null).toBe(true);
      expect(screen.queryByText("New native agent tab") === null).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test("keeps context-menu tooltips enabled on desktop hover", async () => {
    await withTooltipClocks(async ({ open, close }) => {
      renderInAppCommandScope(<ActionBar />);

      const nativeButton = screen.getByRole("button", { name: "New native agent tab" });
      fireEvent.mouseEnter(nativeButton);
      await fireTooltipTimer(open);

      const tooltipTitle = await waitFor(() => screen.getByText("New native agent tab"));

      fireEvent.mouseLeave(nativeButton);
      fireEvent.mouseLeave(tooltipTitle.parentElement!);
      await fireTooltipTimer(close);
      await waitFor(
        () => {
          expect(screen.queryByText("New native agent tab") === null).toBe(true);
        },
        { timeout: 10_000 },
      );
    });
  }, 20_000);

  test("keeps context-menu tooltips enabled on desktop keyboard focus", async () => {
    renderInAppCommandScope(<ActionBar />);

    const nativeButton = screen.getByRole("button", { name: "New native agent tab" });
    fireEvent.focus(nativeButton);
    expect(screen.getByText("New native agent tab")).toBeTruthy();

    fireEvent.blur(nativeButton);
    await waitFor(
      () => {
        expect(screen.queryByText("New native agent tab") === null).toBe(true);
      },
      { timeout: 10_000 },
    );
    // Radix closes the portalled tooltip on a timer. Under the repository's
    // concurrent workspace run this file shares a saturated runner with the web
    // build and can exceed Bun's default 10s test ceiling despite passing in
    // about a second alone.
  }, 20_000);

  test("shows the shortcut hints that match the native, terminal, and review controls", async () => {
    await withTooltipClocks(async ({ close }) => {
      renderInAppCommandScope(<ActionBar />);

      const cases = [
        ["New native agent tab", "⌘T · Right-click for options"],
        ["New terminal tab", "⌘R · Right-click for agent CLIs"],
        ["Code review", "⌘⇧R or right-click/long-press to configure"],
      ] as const;

      for (const [accessibleName, hint] of cases) {
        const button = screen.getByRole("button", { name: accessibleName });
        fireEvent.focus(button);
        expect(screen.getByText(hint)).toBeTruthy();
        fireEvent.blur(button);
        await fireTooltipTimer(close);
        await waitFor(() => expect(screen.queryByText(hint) === null).toBe(true));
      }
    });
  });

  test("renders mobile tools as two columns with labels after their icons", () => {
    const { container } = renderInAppCommandScope(<ActionBar presentation="grid" />);

    const toolbar = container.querySelector("[data-presentation='grid']");
    expect(toolbar).toBeTruthy();
    expect(toolbar?.querySelectorAll(".grid-cols-2").length).toBeGreaterThanOrEqual(2);

    const root = screen.getByRole("button", { name: "New root terminal" });
    const native = screen.getByRole("button", { name: "New native agent tab" });
    expect(root.lastElementChild?.textContent).toBe("Root terminal");
    expect(native.lastElementChild?.textContent).toBe("New agent");
    expect(
      screen.getByRole("button", { name: "New terminal tab" }).lastElementChild?.textContent,
    ).toBe("New terminal");
    expect(
      screen
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label"))
        .filter((label) => label?.startsWith("New tab with ")),
    ).toEqual([]);
  });

  test("keeps project and environment tools visible but disabled in the empty state", () => {
    currentSelectedProjectId = null;
    currentSelectedEnvironmentId = null;
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    // Global, repository and environment settings live in the sidebar's
    // bottom bar, not in the tools.
    for (const name of ["Global settings", "Repository settings", "Environment settings"]) {
      expect(screen.queryByRole("button", { name }) === null).toBe(true);
    }
    expect(
      screen.getByRole("button", { name: "New native agent tab" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(screen.getByRole("button", { name: "New terminal tab" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByRole("button", { name: "Notes" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Kanban" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Show file panel" }).hasAttribute("disabled")).toBe(
      true,
    );
  });

  test("uses one visual variant for every mobile tool", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const createPr = screen.getByRole("button", { name: "Create PR" });
    const kanban = screen.getByRole("button", { name: "Kanban" });

    expect(createPr.getAttribute("data-variant")).toBe("ghost");
    expect(kanban.className).toContain("bg-primary");
  });

  test("shows Push changes as soon as a PR is detected, without waiting for file changes", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: null,
      hasMergeConflicts: null,
    };
    currentChanges = [];
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    fireEvent.click(screen.getByRole("button", { name: "Push changes" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ agent: "codex", title: "Git Push" }),
      ),
    );
  });

  test("keeps Push changes disabled when the environment cannot launch an agent", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      status: "stopped",
    };
    const view = renderInAppCommandScope(<ActionBar presentation="grid" />);

    expect(
      (screen.getByRole("button", { name: "Push changes" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    currentEnvironment = {
      ...currentEnvironment,
      status: "running",
    };
    currentTabCount = 10;
    view.rerender(<ActionBar presentation="grid" />);

    expect(
      (screen.getByRole("button", { name: "Push changes" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("places the mobile file-change dot inline after the Show files label", () => {
    currentChanges = [{}];
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const showFiles = screen.getByRole("button", { name: "Show file panel" });
    const labelGroup = showFiles.querySelector("span.flex");
    const label = labelGroup?.firstElementChild;
    const dot = labelGroup?.lastElementChild;

    expect(label?.textContent).toBe("Show files");
    expect(dot?.classList.contains("rounded-full")).toBe(true);
    expect(dot?.classList.contains("absolute")).toBe(false);
  });

  test("dispatches mobile project-board actions", () => {
    currentSelectedEnvironmentId = null;
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    fireEvent.click(screen.getByRole("tab", { name: "Coordinator" }));
    fireEvent.click(screen.getByRole("tab", { name: "Kanban" }));
    fireEvent.click(screen.getByRole("tab", { name: "GitHub" }));
    fireEvent.click(screen.getByRole("tab", { name: "Linear" }));
    fireEvent.click(screen.getByRole("tab", { name: "Features" }));
    fireEvent.click(screen.getByRole("tab", { name: "Notes" }));

    expect(setProjectBoardTabMock.mock.calls.map(([tab]) => tab)).toEqual([
      "coordinator",
      "kanban",
      "github",
      "linear",
      "features",
      "notes",
    ]);
  });

  test("opens project notes from an environment view", () => {
    currentProjectBoardTab = "coordinator";
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const projectNotes = screen.getByRole("button", { name: "Notes" });
    expect(projectNotes.hasAttribute("disabled")).toBe(false);

    fireEvent.click(projectNotes);

    expect(projectBoardActionLog).toEqual(["tab:notes", "environment:null"]);
    expect({
      tab: currentProjectBoardTab as string,
      environmentId: currentSelectedEnvironmentId,
    }).toEqual({ tab: "notes", environmentId: null });
  });

  test("opens a project-board tab from an environment view", () => {
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    fireEvent.click(screen.getByRole("button", { name: "Coordinator" }));

    expect(setProjectBoardTabMock).toHaveBeenCalledWith("coordinator");
    expect(selectEnvironmentMock).toHaveBeenCalledWith(null);
  });

  test("returns to an already-selected project-board tab from an environment view", () => {
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    fireEvent.click(screen.getByRole("button", { name: "Kanban" }));

    expect(setProjectBoardTabMock).toHaveBeenCalledWith("kanban");
    expect(selectEnvironmentMock).toHaveBeenCalledWith(null);
  });

  test("uses button-group semantics while the project panels are not rendered", () => {
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const navigation = screen.getByRole("group", { name: "Project navigation" });
    const kanban = screen.getByRole("button", { name: "Kanban" });

    expect(navigation).toBeTruthy();
    expect(kanban.getAttribute("aria-pressed")).toBe("true");
    expect(kanban.hasAttribute("aria-selected")).toBe(false);
    expect(kanban.hasAttribute("aria-controls")).toBe(false);

    fireEvent.keyDown(kanban, { key: "ArrowRight" });
    expect(setProjectBoardTabMock).not.toHaveBeenCalled();
    expect(selectEnvironmentMock).not.toHaveBeenCalled();
  });

  test("uses an accent state for the selected mobile board control", () => {
    currentSelectedEnvironmentId = null;
    currentProjectBoardTab = "linear";
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    expect(screen.getByRole("tablist", { name: "Project navigation" })).toBeTruthy();
    const linear = screen.getByRole("tab", { name: "Linear" });
    const kanban = screen.getByRole("tab", { name: "Kanban" });
    expect(linear.getAttribute("aria-selected")).toBe("true");
    expect(linear.getAttribute("aria-controls")).toBe("project-panel-linear");
    expect(linear.hasAttribute("aria-pressed")).toBe(false);
    expect(linear.className).toContain("bg-primary");
    expect(kanban.getAttribute("aria-selected")).toBe("false");
  });

  test("toggles the file panel from the mobile grid", () => {
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    fireEvent.click(screen.getByRole("button", { name: "Show file panel" }));

    expect(toggleFilesPanelMock).toHaveBeenCalledTimes(1);
  });

  test("uses a neutral elevated state when the file panel is selected", () => {
    currentFilesPanelOpen = true;
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const hideFiles = screen.getByRole("button", { name: "Hide file panel" });
    expect(hideFiles.getAttribute("aria-pressed")).toBe("true");
    expect(hideFiles.className).toContain("bg-elevated");
    expect(hideFiles.className).toContain("text-foreground");
    expect(hideFiles.className).not.toContain("text-blue");
  });
});

describe("ActionBar coordinator tab activity", () => {
  afterEach(() => {
    cleanup();
    appCommandStore(coordinatorActivityStore).getState().reset();
  });

  const renderTab = (state?: "working" | "waiting") => {
    appCommandStore(coordinatorActivityStore).setState({
      projects: new Map(state ? [[selectedProject.id, state]] : []),
    });
    renderInAppCommandScope(<ActionBar presentation="grid" />);
    const tab = screen.getByRole("button", { name: "Coordinator" });
    return {
      outline: tab.querySelector('[data-testid="coordinator-working-outline"]'),
      icon: tab.querySelector('[data-testid="coordinator-activity-icon"]')!,
      iconRing: tab.querySelector('[data-testid="coordinator-activity-ring"]')!,
      tab,
    };
  };

  test("while working the spinner is on the tab and the icon has no ring", () => {
    const { outline, icon, iconRing, tab } = renderTab("working");
    expect(outline?.parentElement === tab).toBe(true);
    expect(tab.className).toContain("relative");
    expect(icon.getAttribute("data-state")).toBe("idle");
    expect(iconRing.className).toContain("hidden");
    expect(iconRing.className).not.toContain("environment-working-spinner");
  });

  test("while waiting the halo stays on the icon", () => {
    const { outline, icon, iconRing, tab } = renderTab("waiting");
    expect(outline === null).toBe(true);
    expect(tab.className).not.toContain("relative");
    expect(icon.getAttribute("data-state")).toBe("waiting");
    expect(iconRing.className).toContain("animate-pulse");
  });

  test("idle shows nothing, and only the coordinator tab ever hosts the outline", () => {
    const { outline, icon, iconRing } = renderTab();
    expect(outline === null).toBe(true);
    expect(icon.getAttribute("data-state")).toBe("idle");
    expect(iconRing.className).toContain("hidden");
    cleanup();

    renderTab("working");
    expect(screen.getAllByTestId("coordinator-working-outline")).toHaveLength(1);
    const kanban = screen.getByRole("button", { name: "Kanban" });
    expect(kanban.className).not.toContain("relative");
  });

  test("the coordinator tab shows focus the same way as its neighbours", () => {
    const { tab } = renderTab("working");
    expect(tab.className).toContain("focus-hairline");
    expect(tab.className).not.toContain("forced-colors:");
    const kanban = screen.getByRole("button", { name: "Kanban" });
    expect(kanban.className).toContain("focus-hairline");
  });
});

describe("ActionBar experimental graphs", () => {
  test("hides the graph buttons while graphs are off", () => {
    renderInAppCommandScope(<ActionBar />);

    expect(screen.getByRole("button", { name: "Multi Review" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Graphs" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Run graph…" }) === null).toBe(true);
  });

  test("shows Graphs and Run graph… after Multi Review once graphs are on", () => {
    currentExperimentalGraphs = true;
    renderInAppCommandScope(<ActionBar />);

    const labels = screen
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label"))
      .filter((label) =>
        ["Multi Review", "Graphs", "Run graph…", "Run commands"].includes(label ?? ""),
      );
    expect(labels).toEqual(["Multi Review", "Graphs", "Run graph…", "Run commands"]);
  });
});

describe("ActionBar copy URL", () => {
  test("copies the selected environment port address from the toolbar button", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      entryPort: 3000,
      hostEntryPort: 49152,
    };

    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Copy URL" }));

    expect(writeTextMock).toHaveBeenCalledWith("localhost:49152");
    await waitFor(() => {
      expect(toastSuccessMock).toHaveBeenCalledWith("Copied URL", {
        description: "localhost:49152",
      });
    });
  });

  test("shows the mapped address and Ctrl+Shift+C shortcut in the tooltip", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      entryPort: 3000,
      hostEntryPort: 49152,
    };

    await withTooltipClocks(async ({ open }) => {
      renderInAppCommandScope(<ActionBar />);

      fireEvent.mouseEnter(screen.getByRole("button", { name: "Copy URL" }).parentElement!);
      await fireTooltipTimer(open);

      await waitFor(() => {
        expect(screen.getByText("localhost:49152")).toBeTruthy();
        expect(screen.getByText("Ctrl⇧C")).toBeTruthy();
      });
    });
  });

  test("copies the selected environment port address with Ctrl+Shift+C", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      entryPort: 3000,
      hostEntryPort: 49152,
    };

    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "C", code: "KeyC", ctrlKey: true, shiftKey: true });

    expect(writeTextMock).toHaveBeenCalledWith("localhost:49152");
  });

  test("ignores Ctrl+Shift+C from editable fields and terminal content", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      entryPort: 3000,
      hostEntryPort: 49152,
    };

    const { container } = renderInAppCommandScope(
      <>
        <input aria-label="Message" />
        <textarea aria-label="Description" />
        <select aria-label="Agent">
          <option>Claude</option>
        </select>
        <div aria-label="Editable content" contentEditable />
        <div contentEditable>
          <span aria-label="Nested editable content">Nested</span>
        </div>
        <div className="xterm" tabIndex={0} />
        <ActionBar />
      </>,
    );

    const directlyEditable = screen.getByLabelText("Editable content");
    Object.defineProperty(directlyEditable, "isContentEditable", {
      configurable: true,
      value: true,
    });

    fireEvent.keyDown(screen.getByLabelText("Message"), {
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(screen.getByLabelText("Description"), {
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(screen.getByLabelText("Agent"), {
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(directlyEditable, {
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(screen.getByLabelText("Nested editable content"), {
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(container.querySelector(".xterm")!, {
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      shiftKey: true,
    });

    expect(writeTextMock).not.toHaveBeenCalled();
  });

  test("does not copy the port address with extra modifiers", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      entryPort: 3000,
      hostEntryPort: 49152,
    };

    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, {
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      metaKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(window, {
      key: "C",
      code: "KeyC",
      ctrlKey: true,
      altKey: true,
      shiftKey: true,
    });

    expect(writeTextMock).not.toHaveBeenCalled();
  });

  test("shows an error toast when copying the port address fails", async () => {
    writeTextMock.mockImplementationOnce(async () => {
      throw new Error("clipboard denied");
    });
    currentEnvironment = {
      ...selectedEnvironment,
      entryPort: 3000,
      hostEntryPort: 49152,
    };

    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Copy URL" }));

    expect(writeTextMock).toHaveBeenCalledWith("localhost:49152");
    await waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith("Failed to copy URL");
    });
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("disables the toolbar button and ignores Ctrl+Shift+C when no port address is visible", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      entryPort: 3000,
      hostEntryPort: undefined,
    };

    await withTooltipClocks(async ({ open }) => {
      renderInAppCommandScope(<ActionBar />);

      const copyButton = screen.getByRole("button", { name: "No mapped URL" }) as HTMLButtonElement;
      expect(copyButton.disabled).toBe(true);
      fireEvent.mouseEnter(copyButton.parentElement!);
      await fireTooltipTimer(open);

      await waitFor(() => {
        expect(screen.getByText("No mapped URL")).toBeTruthy();
        expect(screen.queryByText("Ctrl⇧C") === null).toBe(true);
      });

      fireEvent.keyDown(window, { key: "C", code: "KeyC", ctrlKey: true, shiftKey: true });

      expect(writeTextMock).not.toHaveBeenCalled();
    });
  });
});

describe("ActionBar browser tabs", () => {
  // The tab opens on the press; its address follows once it has been looked up.
  const installBrowserTabs = () => {
    const previous = appCommandStore(paneLayoutStore).getState().environments;
    appCommandStore(paneLayoutStore).setState({
      environments: new Map(previous).set("env-1", {
        root: { kind: "leaf", id: "default", tabs: [], activeTabId: null },
        activePaneId: "default",
        containerId: "container-1",
        backendRevision: 0,
      }),
    });
    createTabMock.mockImplementation(((type: string, options?: { tabId?: string }) => {
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab(
          "default",
          { id: options?.tabId ?? "tab", type, browserData: { url: "" } } as never,
          "env-1",
        );
      return true;
    }) as never);
    return () => appCommandStore(paneLayoutStore).setState({ environments: previous });
  };
  const browserTabUrl = () => {
    const root = appCommandStore(paneLayoutStore).getState().environments.get("env-1")?.root;
    return root?.kind === "leaf" ? root.tabs[0]?.browserData?.url : undefined;
  };

  test("opens a browser tab at once, then points it at the environment's entry port", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      entryPort: 3000,
      hostEntryPort: 49152,
    };
    const restore = installBrowserTabs();
    try {
      renderInAppCommandScope(<ActionBar />);
      fireEvent.click(screen.getByRole("button", { name: "New browser tab" }));

      // Opened in the press itself, before any lookup has answered.
      expect(createTabMock).toHaveBeenCalledWith("browser", {
        tabId: expect.stringMatching(/^tab-/),
      });
      // Without an entry service the tab resolves the container's entry port,
      // as a typed address would, rather than loading the published host port.
      await waitFor(() =>
        expect(browserTabUrl()).toBe(
          formatPreviewIntentUri({
            environmentId: "env-1",
            source: "container-terminal",
            url: "http://localhost:3000/",
          }),
        ),
      );
    } finally {
      restore();
    }
  });

  test("leaves the browser tab empty when the environment has no mapped port", async () => {
    const restore = installBrowserTabs();
    try {
      renderInAppCommandScope(<ActionBar />);
      fireEvent.click(screen.getByRole("button", { name: "New browser tab" }));

      expect(createTabMock).toHaveBeenCalledTimes(1);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(browserTabUrl()).toBe("");
    } finally {
      restore();
    }
  });

  test("keeps the browser tab button visible but disabled without an environment", () => {
    currentSelectedEnvironmentId = null;
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const button = screen.getByRole("button", { name: "New browser tab" });
    expect(button.hasAttribute("disabled")).toBe(true);
    fireEvent.click(button);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("disables browser previews in the non-desktop web client", () => {
    window.orkestratorGateway = { enabled: true };
    try {
      renderInAppCommandScope(<ActionBar />);
      const button = screen.getByRole("button", { name: "New browser tab" });
      expect(button.hasAttribute("disabled")).toBe(true);
      fireEvent.click(button);
      expect(createTabMock).not.toHaveBeenCalled();
    } finally {
      delete window.orkestratorGateway;
    }
  });
});

describe("ActionBar editor and run commands", () => {
  test("opens container and local environments in the configured editor", async () => {
    const { rerender } = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));
    await waitFor(() => {
      expect(openInEditorMock).toHaveBeenCalledWith("container-1", "vscode");
    });

    currentEnvironment = {
      ...selectedEnvironment,
      environmentType: "local",
      containerId: null,
      worktreePath: "/tmp/feature-env",
    };
    rerender(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));
    await waitFor(() => {
      expect(openLocalInEditorMock).toHaveBeenCalledWith("/tmp/feature-env", "vscode");
    });
  });

  test("reports editor launch failures and clears the dialog", async () => {
    openInEditorMock.mockRejectedValueOnce(new Error("editor unavailable"));
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));

    expect(await screen.findByText("Failed to open editor")).toBeTruthy();
    expect(screen.getByText("editor unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByText("Failed to open editor") === null).toBe(true);
  });

  test("reports non-Error editor launch rejections", async () => {
    openInEditorMock.mockRejectedValueOnce("editor backend unavailable");
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));

    expect(await screen.findByText("Failed to open editor")).toBeTruthy();
    expect(screen.getByText("editor backend unavailable")).toBeTruthy();
  });

  test("loads and runs container commands from orkestrator-ai.json", async () => {
    currentWorkspaceReady = true;
    readContainerFileMock.mockImplementation(async () => ({
      content: JSON.stringify({ run: ["bun test", "bun run build"] }),
    }));
    renderInAppCommandScope(<ActionBar />);

    await waitFor(() => {
      expect(readContainerFileMock).toHaveBeenCalledWith("container-1", "orkestrator-ai.json");
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false");
    });
    fireEvent.click(screen.getByRole("button", { name: "Run commands" }));

    await waitFor(() =>
      expect(launchTerminalJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env-1",
          tabType: "plain",
          data: "bun test && bun run build\n",
        }),
      ),
    );
    expect(requestPaneTabActivationMock).toHaveBeenCalledWith("env-1", "terminal-job-run");
  });

  test("keeps the newest ActionBar launch focused when launches finish out of order", async () => {
    currentWorkspaceReady = true;
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: false,
    };
    readContainerFileMock.mockResolvedValueOnce({ content: '{"run":["bun test"]}' });

    let finishRun!: () => void;
    launchTerminalJobMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRun = () =>
            resolve({
              jobId: "run-job",
              environmentId: "env-1",
              tabId: "terminal-job-run",
              tabType: "plain",
              sessionId: "run-session",
              status: "started",
            });
        }),
    );
    let finishPush!: () => void;
    launchNativeAgentJobMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPush = () =>
            resolve({
              jobId: "push-job",
              environmentId: "env-1",
              tabId: "agent-job-push",
              agent: "codex",
              logicalSessionKey: "env-env-1:agent-job-push",
              status: "accepted",
            });
        }),
    );

    const orkestratorDescriptor = Object.getOwnPropertyDescriptor(window, "orkestrator");
    const previousEnvironments = appCommandStore(paneLayoutStore).getState().environments;
    const previousActiveEnvironmentId =
      appCommandStore(paneLayoutStore).getState().activeEnvironmentId;
    Object.defineProperty(window, "orkestrator", {
      configurable: true,
      value: { isolatedViewState: true },
    });
    appCommandStore(paneLayoutStore).setState({
      activeEnvironmentId: "env-1",
      environments: new Map([
        [
          "env-1",
          {
            activePaneId: "default",
            containerId: "container-1",
            root: {
              kind: "leaf",
              id: "default",
              tabs: [
                { id: "terminal-job-run", type: "plain" },
                {
                  id: "agent-job-push",
                  type: "agent-native",
                  nativeAgentData: { environmentId: "env-1", platform: "codex" },
                },
              ],
              activeTabId: "terminal-job-run",
            },
          },
        ],
      ]),
    });

    try {
      renderInAppCommandScope(<ActionBar />);
      const runButton = await screen.findByRole("button", { name: "Run commands" });
      await waitFor(() => expect(runButton.getAttribute("aria-disabled")).toBe("false"));

      fireEvent.click(runButton);
      fireEvent.click(screen.getByRole("button", { name: "Push changes" }));
      // Each press has focus at once, and the later press holds it.
      expect(
        appCommandStore(tabLaunchStore)
          .getState()
          .launches.get("env-1")
          ?.map(({ focused }) => focused),
      ).toEqual([false, true]);

      await act(async () => {
        finishPush();
        await Promise.resolve();
      });
      expect(appCommandStore(paneLayoutStore).getState().getActivePane("env-1")?.activeTabId).toBe(
        "agent-job-push",
      );

      await act(async () => {
        finishRun();
        await Promise.resolve();
      });
      expect(appCommandStore(paneLayoutStore).getState().getActivePane("env-1")?.activeTabId).toBe(
        "agent-job-push",
      );
    } finally {
      appCommandStore(paneLayoutStore).setState({
        environments: previousEnvironments,
        activeEnvironmentId: previousActiveEnvironmentId,
      });
      if (orkestratorDescriptor) {
        Object.defineProperty(window, "orkestrator", orkestratorDescriptor);
      } else {
        delete window.orkestrator;
      }
    }
  });

  test("loads run commands from a local worktree", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      environmentType: "local",
      containerId: null,
      worktreePath: "/tmp/feature-env",
    };
    currentWorkspaceReady = true;
    readLocalFileMock.mockImplementationOnce(async () => ({
      content: JSON.stringify({ run: ["bun test"] }),
    }));
    renderInAppCommandScope(<ActionBar />);

    await waitFor(() => {
      expect(readLocalFileMock).toHaveBeenCalledWith("/tmp/feature-env", "orkestrator-ai.json");
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false");
    });
  });

  test("keeps run commands disabled for malformed configuration and read failures", async () => {
    currentWorkspaceReady = true;
    readContainerFileMock.mockImplementationOnce(async () => ({ content: "not json" }));
    const { unmount } = renderInAppCommandScope(<ActionBar />);

    await waitFor(() => {
      expect(readContainerFileMock).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Run commands" }));
    expect(createTabMock).not.toHaveBeenCalled();
    unmount();

    readContainerFileMock.mockRejectedValueOnce(new Error("read failed"));
    renderInAppCommandScope(<ActionBar />);
    await waitFor(() => {
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.action-bar",
          event: "run-commands.read-failed",
          fields: { error: expect.objectContaining({ message: "read failed" }) },
        }),
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Run commands" }));
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("keeps run commands disabled when valid configuration has no commands", async () => {
    currentWorkspaceReady = true;
    readContainerFileMock.mockImplementationOnce(async () => ({
      content: JSON.stringify({ run: [] }),
    }));
    renderInAppCommandScope(<ActionBar />);

    await waitFor(() => {
      expect(readContainerFileMock).toHaveBeenCalledTimes(1);
    });
    const runButton = screen.getByRole("button", { name: "Run commands" });
    expect(runButton.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(runButton);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("configures an agent-authored run script in a modal", async () => {
    currentActionDefaults = {
      createScript: { platform: "claude", model: "sonnet", reasoningEffort: "high" },
    };
    renderInAppCommandScope(<ActionBar />);

    const runButton = screen.getByRole("button", { name: "Run commands" });
    fireEvent.contextMenu(runButton);

    expect(await screen.findByRole("dialog", { name: "Configure run script" })).toBeTruthy();
    expect(screen.queryByText("Create script with Claude") === null).toBe(true);
    const picker = screen.getByRole("combobox", { name: "Agent, model and reasoning" });
    expect(picker.textContent).toContain("Sonnet");
    expect(picker.textContent).toContain("High");

    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agent: "claude",
          title: "Run script",
          prompt: expect.any(String),
          modelId: "sonnet",
          reasoningId: "high",
        }),
      ),
    );
    expect(requestPaneTabActivationMock).toHaveBeenCalledWith("env-1", "agent-job-resolve");
  });

  test("opens script configuration with an explanation when launch eligibility is blocked", async () => {
    currentEnvironment = { ...currentEnvironment, status: "stopped" };
    const stopped = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    expect(await screen.findByRole("dialog", { name: "Configure run script" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("no longer running");
    expect(
      (screen.getByRole("button", { name: "Create run script" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    stopped.unmount();

    currentEnvironment = { ...selectedEnvironment };
    currentTabCount = 10;
    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    expect(await screen.findByRole("dialog", { name: "Configure run script" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("maximum number of tabs");
  });

  test("revalidates every script launch prerequisite while the dialog is open", async () => {
    const view = renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    await screen.findByRole("dialog", { name: "Configure run script" });

    currentEnvironment = { ...currentEnvironment, status: "stopped" };
    view.rerender(<ActionBar />);
    expect(screen.getByRole("alert").textContent).toContain("no longer running");

    currentEnvironment = { ...currentEnvironment, status: "running" };
    currentTabCount = 10;
    view.rerender(<ActionBar />);
    expect(screen.getByRole("alert").textContent).toContain("maximum number of tabs");

    currentTabCount = 0;
    currentCreateTabRegistered = false;
    view.rerender(<ActionBar />);
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Create run script" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test("disables a script launch when the selected environment changes", async () => {
    const view = renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    await screen.findByRole("dialog", { name: "Configure run script" });

    currentSelectedEnvironmentId = "env-2";
    currentEnvironment = { ...currentEnvironment, id: "env-2", name: "other-environment" };
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("selected environment changed");
    expect(
      (screen.getByRole("button", { name: "Create run script" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("clears script launch errors on cancel and succeeds when retried", async () => {
    launchNativeAgentJobMock.mockResolvedValueOnce({
      jobId: "script-job",
      environmentId: "env-1",
      tabId: "agent-job-script",
      agent: "codex",
      logicalSessionKey: "env-env-1:agent-job-script",
      status: "rejected",
      error: "script rejected",
    });
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    await screen.findByRole("dialog", { name: "Configure run script" });
    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("could not be created"),
    );
    expect(requestPaneTabActivationMock).toHaveBeenCalledWith("env-1", "agent-job-script");
    expect(await screen.findByRole("dialog", { name: "Configure run script" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Configure run script" }) === null).toBe(true);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    await screen.findByRole("dialog", { name: "Configure run script" });
    expect(screen.queryByRole("alert") === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));

    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Configure run script" }) === null).toBe(true),
    );
  });

  test("duplicate script submission stays busy without reporting failure", async () => {
    let finish!: () => void;
    launchNativeAgentJobMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              jobId: "script",
              environmentId: "env-1",
              tabId: "script-tab",
              agent: "codex",
              logicalSessionKey: "env-env-1:script-tab",
              status: "accepted",
            });
        }),
    );
    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    await screen.findByRole("dialog", { name: "Configure run script" });
    const submit = screen.getByRole("button", { name: "Create run script" });
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1);
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("alert") === null).toBe(true);
    finish();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Configure run script" }) === null).toBe(true),
    );
  });

  test("activates an unknown script launch but skips activation when launch throws", async () => {
    launchNativeAgentJobMock
      .mockResolvedValueOnce({
        jobId: "script-job",
        environmentId: "env-1",
        tabId: "agent-job-script-unknown",
        agent: "codex",
        logicalSessionKey: "env-env-1:agent-job-script-unknown",
        status: "unknown",
      })
      .mockRejectedValueOnce(new Error("script backend offline"));
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    await screen.findByRole("dialog", { name: "Configure run script" });
    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    await waitFor(() =>
      expect(requestPaneTabActivationMock).toHaveBeenCalledWith(
        "env-1",
        "agent-job-script-unknown",
      ),
    );

    // An accepted launch holds off a double press for TAB_LAUNCH_CLAIM_MIN_MS;
    // this one is a later press. Without the reset the outcome depended on
    // whether that window had elapsed: inside it the press was refused before
    // reaching the backend, so the throwing launch never ran (case 5701).
    resetTabLaunches();
    requestPaneTabActivationMock.mockClear();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    await screen.findByRole("dialog", { name: "Configure run script" });
    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("could not be created"),
    );
    expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2);
    const placeholderTabId = (launchNativeAgentJobMock.mock.calls[1]![0] as { tabId: string })
      .tabId;
    // Focus moves to the placeholder on the press; the thrown launch names no
    // tab of its own to activate and withdraws the placeholder.
    expect(requestPaneTabActivationMock.mock.calls).toEqual([["env-1", placeholderTabId]]);
    expect(appCommandStore(tabLaunchStore).getState().launches.size).toBe(0);
  });

  test("opens script configuration on long press without also running commands", async () => {
    currentWorkspaceReady = true;
    readContainerFileMock.mockImplementation(async () => ({
      content: JSON.stringify({ run: ["bun test"] }),
    }));
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const runButton = screen.getByRole("button", { name: "Run commands" });
    await waitFor(() => expect(runButton.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.pointerDown(runButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    fireEvent.pointerUp(runButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });

    await waitFor(
      () => expect(screen.getByRole("dialog", { name: "Configure run script" })).toBeTruthy(),
      { timeout: 10_000 },
    );
    fireEvent.click(runButton);
    expect(launchTerminalJobMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ agent: "codex", title: "Run script" }),
      ),
    );
  }, 20_000);
});

describe("ActionBar toolbar interactions", () => {
  test.each([
    ["Code review", "review"],
    ["Multi Review", "multiReview"],
    ["Run commands", "agent"],
    ["Create PR", "agent"],
    ["Merge PR", "agent"],
  ] as const)("preloads the %s launch dialog on press alone", (name, dialog) => {
    currentWorkspaceReady = true;
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: name === "Merge PR" ? "https://github.com/org/repo/pull/1" : null,
      prState: name === "Merge PR" ? "open" : null,
      hasMergeConflicts: name === "Merge PR",
    };
    const preload = spyOn(ACTION_BAR_DIALOGS[dialog], "preload");
    try {
      renderInAppCommandScope(<ActionBar />);
      const button = screen.getByRole("button", { name });
      fireEvent.pointerDown(button, { button: 0, pointerType: "touch", pointerId: 1 });
      fireEvent.pointerUp(button, { button: 0, pointerType: "touch", pointerId: 1 });
      expect(preload).toHaveBeenCalledTimes(1);
      expect(screen.queryAllByRole("dialog")).toHaveLength(0);
    } finally {
      preload.mockRestore();
    }
  });

  test("leaves global, repository and environment settings to the sidebar", () => {
    renderInAppCommandScope(<ActionBar />);

    // All three open from the sidebar's bottom bar (`SidebarBottomBar.test.tsx`)
    // and render in `GlobalSettingsHost` and `AppDialogHost`, not here.
    for (const name of ["Global settings", "Repository settings", "Environment settings"]) {
      expect(screen.queryByRole("button", { name }) === null).toBe(true);
    }
    // Docker is a section of the global settings, not a toolbar control.
    expect(screen.queryByRole("button", { name: "Docker configuration" }) === null).toBe(true);
  });

  test("preserves local controls when Docker stops", async () => {
    const renderActionBar = (available: boolean) => (
      <DockerAvailabilityProvider available={available}>
        <ActionBar />
      </DockerAvailabilityProvider>
    );
    const view = renderInAppCommandScope(renderActionBar(true));

    expect(
      (screen.getByRole("button", { name: "Open in VS Code" }) as HTMLButtonElement).disabled,
    ).toBe(false);

    view.rerender(renderActionBar(false));

    expect(
      (screen.getByRole("button", { name: "Open in VS Code" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    currentEnvironment = {
      ...selectedEnvironment,
      environmentType: "local",
      containerId: null,
      worktreePath: "/tmp/feature-env",
    };
    view.rerender(renderActionBar(false));

    const localEditorButton = screen.getByRole("button", { name: "Open in VS Code" });
    expect((localEditorButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(localEditorButton);
    await waitFor(() => {
      expect(openLocalInEditorMock).toHaveBeenCalledWith("/tmp/feature-env", "vscode");
    });
    expect(openInEditorMock).not.toHaveBeenCalled();
  });

  test("supports drag scrolling and ends dragging on mouse up or leave", () => {
    const { container } = renderInAppCommandScope(<ActionBar />);
    const toolbar = container.querySelector("[data-presentation='bar']")!;
    const scroller = toolbar.firstElementChild as HTMLDivElement;
    Object.defineProperty(scroller, "offsetLeft", { configurable: true, value: 10 });
    scroller.scrollLeft = 50;

    const mouseDown = createEvent.mouseDown(scroller, { button: 0 });
    Object.defineProperty(mouseDown, "pageX", { configurable: true, value: 110 });
    fireEvent(scroller, mouseDown);
    expect(scroller.className).toContain("cursor-grabbing");
    const mouseMove = createEvent.mouseMove(scroller);
    Object.defineProperty(mouseMove, "pageX", { configurable: true, value: 130 });
    fireEvent(scroller, mouseMove);
    expect(scroller.scrollLeft).toBe(20);

    fireEvent.mouseUp(scroller);
    expect(scroller.className).not.toContain("cursor-grabbing");
    const secondMouseDown = createEvent.mouseDown(scroller, { button: 0 });
    Object.defineProperty(secondMouseDown, "pageX", { configurable: true, value: 110 });
    fireEvent(scroller, secondMouseDown);
    fireEvent.mouseLeave(scroller);
    expect(scroller.className).not.toContain("cursor-grabbing");
  });

  test("suppresses native menus while preserving custom menus and non-HTML targets", () => {
    currentExperimentalTmux = true;
    const { container } = renderInAppCommandScope(<ActionBar presentation="grid" />);
    const rootTerminal = screen.getByRole("button", { name: "New root terminal" });
    const rootTerminalIcon = rootTerminal.querySelector("svg")!;
    const nativeButton = screen.getByRole("button", { name: "New native agent tab" });
    const nativeLabel = Array.from(nativeButton.querySelectorAll("span")).find(
      (element) => element.textContent === "New agent",
    )!;

    expect(fireEvent.contextMenu(rootTerminal)).toBe(false);
    expect(fireEvent.contextMenu(rootTerminalIcon)).toBe(true);
    fireEvent.contextMenu(nativeLabel);

    expect(screen.getByRole("button", { name: "Claude Tmux tab" })).toBeTruthy();
    expect(container.querySelector("[data-mobile-toolbar]")).toBeTruthy();
  });

  test("handles numeric, tab creation, and file-panel shortcuts", () => {
    currentTabCount = 1;
    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "3", code: "Digit3", ctrlKey: true });
    fireEvent.keyDown(window, { key: "4", code: "", ctrlKey: true });
    fireEvent.keyDown(window, { key: "t", code: "KeyT", metaKey: true });
    fireEvent.keyDown(window, { key: "m", code: "KeyM", metaKey: true });
    fireEvent.keyDown(window, { key: "e", code: "KeyE", metaKey: true });

    expect(selectTabMock.mock.calls.map(([index]) => index)).toEqual([2, 3]);
    expect(createTabMock).toHaveBeenCalledWith("agent-native");
    expect(createTabMock).not.toHaveBeenCalledWith("claude");
    expect(createTabMock).not.toHaveBeenCalledWith("opencode");
    expect(closeActiveTabMock).not.toHaveBeenCalled();
    expect(toggleFilesPanelMock).toHaveBeenCalledTimes(1);
  });

  test("toggles the left panel from the first toolbar control", () => {
    renderInAppCommandScope(<ActionBar />);

    const panelToggle = screen.getByRole("button", { name: "Hide left panel" });
    const native = screen.getByRole("button", { name: "New native agent tab" });
    // "First toolbar item": the toggle precedes the other left-side controls.
    expect(
      panelToggle.compareDocumentPosition(native) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(panelToggle);
    expect(toggleSidebarMock).toHaveBeenCalledTimes(1);
  });

  test("reflects the left panel state on the toolbar toggle", () => {
    currentSidebarOpen = false;
    renderInAppCommandScope(<ActionBar />);

    const panelToggle = screen.getByRole("button", { name: "Show left panel" });
    expect(panelToggle.getAttribute("aria-pressed")).toBe("false");
  });

  test("hides the left panel toggle in grid presentation", () => {
    renderInAppCommandScope(<ActionBar presentation="grid" />);
    expect(screen.queryByRole("button", { name: "Hide left panel" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Show left panel" }) === null).toBe(true);
  });

  test("hides the left panel toggle and its divider in the bar at a phone width", () => {
    // Another node's workspace draws the bar on a phone, where the left panel
    // is a drawer the burger button owns and the toggle would do nothing.
    const realMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === MOBILE_SHELL_MEDIA_QUERY,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      currentSidebarOpen = false;
      renderInAppCommandScope(<ActionBar />);
      expect(screen.queryByRole("button", { name: "Show left panel" }) === null).toBe(true);
      expect(screen.queryByRole("button", { name: "Hide left panel" }) === null).toBe(true);
      expect(screen.getByTestId("left-panel-toggle-divider").classList.contains("hidden")).toBe(
        true,
      );
      // The rest of the bar is still drawn.
      expect(screen.getByRole("button", { name: "New native agent tab" })).toBeTruthy();
    } finally {
      window.matchMedia = realMatchMedia;
    }
  });

  test("leaves Command+N unhandled for the desktop or browser new-window accelerator", () => {
    renderInAppCommandScope(<ActionBar />);

    const event = createEvent.keyDown(window, { key: "n", code: "KeyN", metaKey: true });
    fireEvent(window, event);

    expect(event.defaultPrevented).toBe(false);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("maps Command+R exclusively to a plain terminal tab", () => {
    renderInAppCommandScope(<ActionBar />);

    const event = createEvent.keyDown(window, { key: "r", code: "KeyR", metaKey: true });
    fireEvent(window, event);

    expect(event.defaultPrevented).toBe(true);
    expect(createTabMock.mock.calls).toEqual([["plain"]]);
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Configure code review" }) === null).toBe(true);
  });

  test("ignores out-of-range tab selection and disabled panel shortcuts", () => {
    currentSelectedEnvironmentId = null;
    currentSelectedProjectId = null;
    currentTabCount = 0;
    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "0", code: "Digit0", ctrlKey: true });
    fireEvent.keyDown(window, { key: "9", code: "Digit9", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: "e", code: "KeyE", metaKey: true });

    expect(selectTabMock).not.toHaveBeenCalled();
    expect(closeActiveTabMock).not.toHaveBeenCalled();
    expect(toggleFilesPanelMock).not.toHaveBeenCalled();
    expect(openFilesPanelOnAllFilesMock).not.toHaveBeenCalled();
  });

  test("shows the project checkout's files from the project board, starting on all files", () => {
    currentSelectedEnvironmentId = null;
    renderInAppCommandScope(<ActionBar />);

    const showFiles = screen.getByRole("button", { name: "Show file panel" });
    expect(showFiles.hasAttribute("disabled")).toBe(false);
    fireEvent.click(showFiles);
    fireEvent.keyDown(window, { key: "e", code: "KeyE", metaKey: true });

    expect(openFilesPanelOnAllFilesMock).toHaveBeenCalledTimes(2);
    expect(toggleFilesPanelMock).not.toHaveBeenCalled();
  });

  test("hides the project board's files toggle when the project has no checkout", () => {
    currentSelectedEnvironmentId = null;
    currentOtherProjects = [{ ...selectedProject, id: "project-remote", localPath: null }];
    currentSelectedProjectId = "project-remote";
    renderInAppCommandScope(<ActionBar />);

    expect(screen.queryByRole("button", { name: "Show file panel" }) === null).toBe(true);
    expect(screen.queryByRole("tab", { name: "Home" }) === null).toBe(true);
    fireEvent.keyDown(window, { key: "e", code: "KeyE", metaKey: true });
    expect(openFilesPanelOnAllFilesMock).not.toHaveBeenCalled();
  });

  test("closes an open files panel from the project board", () => {
    currentSelectedEnvironmentId = null;
    currentFilesPanelOpen = true;
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Hide file panel" }));

    expect(toggleFilesPanelMock).toHaveBeenCalledTimes(1);
    expect(openFilesPanelOnAllFilesMock).not.toHaveBeenCalled();
  });

  test("runs the environment controls on the project home above the project tabs", () => {
    currentEnvironment = projectHomeEnvironment;
    currentSelectedEnvironmentId = projectHomeEnvironment.id;
    renderInAppCommandScope(<ActionBar />);

    const toolbar = document.querySelector("[data-mobile-toolbar]")!;
    const projectRow = screen.getByTestId("project-navigation-bar");
    for (const heightClass of WORKSPACE_BAR_HEIGHT_CLASS.split(" ")) {
      expect(projectRow.classList.contains(heightClass)).toBe(true);
    }
    expect(toolbar.contains(screen.getByRole("button", { name: "New native agent tab" }))).toBe(
      true,
    );
    expect(toolbar.contains(screen.getByRole("button", { name: "Code review" }))).toBe(true);
    expect(projectRow.contains(screen.getByRole("tab", { name: "Home" }))).toBe(true);
    expect(projectRow.contains(screen.getByRole("tab", { name: "Kanban" }))).toBe(true);
    expect(projectRow.contains(screen.getByRole("tab", { name: "Notes" }))).toBe(true);
    expect(
      toolbar.compareDocumentPosition(projectRow) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Home" }));
    expect(setProjectBoardTabMock).toHaveBeenCalledWith("home");
    expect(selectEnvironmentMock).toHaveBeenCalledWith(projectHomeEnvironment.id);
  });

  test("Home navigation cannot select a locally deleting home or a tearing-down project", () => {
    currentEnvironment = projectHomeEnvironment;
    currentSelectedEnvironmentId = projectHomeEnvironment.id;
    currentDeletingEnvironments.add(projectHomeEnvironment.id);
    const view = renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("tab", { name: "Home" }));
    expect(selectEnvironmentMock).toHaveBeenLastCalledWith(null);
    currentDeletingEnvironments.clear();
    currentDeletingProjects.add(selectedProject.id);
    view.rerender(<ActionBar />);
    fireEvent.click(screen.getByRole("tab", { name: "Kanban" }));
    expect(selectEnvironmentMock).toHaveBeenLastCalledWith(null);
    currentDeletingProjects.clear();
  });

  test("keeps the project home selected when switching board tabs", () => {
    currentEnvironment = projectHomeEnvironment;
    currentSelectedEnvironmentId = projectHomeEnvironment.id;
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("tab", { name: "Coordinator" }));
    fireEvent.click(screen.getByRole("tab", { name: "Notes" }));

    expect(projectBoardActionLog).toEqual([
      "tab:coordinator",
      `environment:${projectHomeEnvironment.id}`,
      "tab:notes",
      `environment:${projectHomeEnvironment.id}`,
    ]);
  });

  test("shows the project home's tabs when a job launches from a board panel", async () => {
    currentEnvironment = projectHomeEnvironment;
    currentSelectedEnvironmentId = projectHomeEnvironment.id;
    currentProjectBoardTab = "kanban";
    currentWorkspaceReady = true;
    readLocalFileMock.mockImplementation(async () => ({
      content: JSON.stringify({ run: ["bun test"] }),
    }));
    renderInAppCommandScope(<ActionBar />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false");
    });
    fireEvent.click(screen.getByRole("button", { name: "Run commands" }));

    await waitFor(() => expect(setProjectBoardTabMock).toHaveBeenCalledWith("home"));
    expect(requestPaneTabActivationMock).toHaveBeenCalledWith(
      projectHomeEnvironment.id,
      "terminal-job-run",
    );
  });

  test("does not switch board tabs when a regular environment launches a job", async () => {
    currentWorkspaceReady = true;
    readContainerFileMock.mockImplementation(async () => ({
      content: JSON.stringify({ run: ["bun test"] }),
    }));
    renderInAppCommandScope(<ActionBar />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false");
    });
    fireEvent.click(screen.getByRole("button", { name: "Run commands" }));

    await waitFor(() => expect(requestPaneTabActivationMock).toHaveBeenCalled());
    expect(setProjectBoardTabMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("project-navigation-bar") === null).toBe(true);
  });

  test("opens a neutral native tab without routing removed provider shortcuts", () => {
    currentEnabledAgentPlatforms = ["codex"];
    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "t", code: "KeyT", metaKey: true });

    expect(createTabMock).toHaveBeenCalledWith("agent-native");
    expect(createTabMock).not.toHaveBeenCalledWith("claude");
    expect(createTabMock).not.toHaveBeenCalledWith("opencode");
  });

  test("runs commands and opens the editor from keyboard shortcuts", async () => {
    currentWorkspaceReady = true;
    readContainerFileMock.mockImplementation(async () => ({
      content: JSON.stringify({ run: ["bun test"] }),
    }));
    renderInAppCommandScope(<ActionBar />);
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false");
    });
    // The button render and the window-listener effect are separate React
    // commits. Flush the passive effect before exercising its shortcut.
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.keyDown(window, { key: "g", code: "KeyG", metaKey: true });
    fireEvent.keyDown(window, { key: "o", code: "KeyO", metaKey: true });

    await waitFor(
      () =>
        expect(launchTerminalJobMock).toHaveBeenCalledWith(
          expect.objectContaining({ tabType: "plain", data: "bun test\n" }),
        ),
      { timeout: 10_000 },
    );
    await waitFor(
      () => {
        expect(openInEditorMock).toHaveBeenCalledWith("container-1", "vscode");
      },
      { timeout: 10_000 },
    );
  }, 20_000);
});

describe("ActionBar workflow tabs", () => {
  test("does not repeat the selected project name in the environment toolbar", () => {
    renderInAppCommandScope(<ActionBar />);

    expect(screen.queryByText("repo") === null).toBe(true);
    expect(screen.queryByText("Select an environment to get started") === null).toBe(true);
  });

  test("shows the desktop empty-state guidance without a selected project", () => {
    currentSelectedProjectId = null;
    currentSelectedEnvironmentId = null;

    renderInAppCommandScope(<ActionBar />);

    expect(screen.getByText("Select an environment to get started")).toBeTruthy();
  });

  test("shows project board tabs in their own row when no environment is selected", () => {
    currentSelectedEnvironmentId = null;

    renderInAppCommandScope(<ActionBar />);

    expect(
      screen
        .getByTestId("project-navigation-bar")
        .contains(screen.getByRole("tab", { name: "Kanban" })),
    ).toBe(true);

    expect(screen.queryByText("repo") === null).toBe(true);
    expect(screen.getByRole("tab", { name: "Coordinator" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Kanban" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "GitHub" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Linear" })).toBeTruthy();
    // Notes sits between Features and Pull requests.
    const tabNames = screen.getAllByRole("tab").map((tab) => tab.textContent);
    expect(tabNames.slice(tabNames.indexOf("Features"))).toEqual([
      "Features",
      "Notes",
      "Pull requests",
    ]);

    fireEvent.click(screen.getByRole("tab", { name: "Notes" }));
    expect(setProjectBoardTabMock).toHaveBeenCalledWith("notes");
  });

  test("selecting a board tab updates the project board tab", () => {
    currentSelectedEnvironmentId = null;

    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("tab", { name: "Features" }));
    expect(setProjectBoardTabMock).toHaveBeenCalledWith("features");
  });

  test("selecting the Linear board tab updates the project board tab", () => {
    currentSelectedEnvironmentId = null;

    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("tab", { name: "Linear" }));
    expect(setProjectBoardTabMock).toHaveBeenCalledWith("linear");
  });

  test("selecting the GitHub board tab updates the project board tab", () => {
    currentSelectedEnvironmentId = null;

    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("tab", { name: "GitHub" }));
    expect(setProjectBoardTabMock).toHaveBeenCalledWith("github");
  });

  test("selecting the Kanban board tab updates the project board tab", () => {
    currentSelectedEnvironmentId = null;
    currentProjectBoardTab = "features";

    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("tab", { name: "Kanban" }));
    expect(setProjectBoardTabMock).toHaveBeenCalledWith("kanban");
  });

  test("marks the active board tab as selected based on projectBoardTab", () => {
    currentSelectedEnvironmentId = null;
    currentProjectBoardTab = "linear";

    renderInAppCommandScope(<ActionBar />);

    const linearTab = screen.getByRole("tab", { name: "Linear" });
    expect(linearTab.getAttribute("aria-selected")).toBe("true");
    expect(linearTab.className).toContain("bg-primary");
    expect(screen.getByRole("tab", { name: "Kanban" }).getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("tab", { name: "Features" }).getAttribute("aria-selected")).toBe(
      "false",
    );
  });

  test("native and terminal context menus route neutral, tmux, and CLI tabs", () => {
    currentExperimentalTmux = true;
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };

    renderInAppCommandScope(<ActionBar />);

    expect(screen.queryByRole("button", { name: "Claude Tmux tab" }) === null).toBe(true);

    fireEvent.contextMenu(screen.getByRole("button", { name: "New native agent tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Native tab" }));
    expect(createTabMock).toHaveBeenLastCalledWith("agent-native");

    fireEvent.contextMenu(screen.getByRole("button", { name: "New native agent tab" }));
    fireEvent.click(screen.getByRole("button", { name: "Claude Tmux tab" }));
    expect(createTabMock).toHaveBeenLastCalledWith("claude", { agentLaunchMode: "tmux" });

    fireEvent.contextMenu(screen.getByRole("button", { name: "New terminal tab" }));
    fireEvent.click(screen.getByRole("button", { name: "OpenCode CLI" }));
    expect(createTabMock).toHaveBeenLastCalledWith("opencode", { agentLaunchMode: "cli" });
  });

  test("hides Claude Tmux tab while experimental tmux mode is off", () => {
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "New native agent tab" }));
    expect(screen.getByRole("button", { name: "Native tab" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claude Tmux tab" }) === null).toBe(true);
  });

  test("shows enabled CLI providers on the terminal control and removes legacy provider buttons", () => {
    currentEnabledAgentPlatforms = ["claude", "codex", "cursor", "grok", "opencode"];
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "New native agent tab" }));
    expect(createTabMock).toHaveBeenLastCalledWith("agent-native");
    fireEvent.click(screen.getByRole("button", { name: "New terminal tab" }));
    expect(createTabMock).toHaveBeenLastCalledWith("plain");

    fireEvent.contextMenu(screen.getByRole("button", { name: "New terminal tab" }));
    for (const label of ["Claude CLI", "Codex CLI", "OpenCode CLI", "Grok CLI"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("button", { name: "Grok CLI" }));
    expect(createTabMock).toHaveBeenLastCalledWith("grok", { agentLaunchMode: "cli" });

    for (const legacyLabel of [
      "New tab with Claude",
      "New tab with Codex",
      "New tab with OpenCode",
      "New tab with Cursor Agent",
      "New tab with Grok Build",
    ]) {
      expect(screen.queryByRole("button", { name: legacyLabel }) === null).toBe(true);
    }
  });

  test("filters terminal CLI and Claude Tmux options using enabled providers", () => {
    currentExperimentalTmux = true;
    currentEnabledAgentPlatforms = ["codex"];
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "New native agent tab" }));
    expect(screen.getByRole("button", { name: "Native tab" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Claude Tmux tab" }) === null).toBe(true);

    fireEvent.contextMenu(screen.getByRole("button", { name: "New terminal tab" }));
    expect(screen.getByRole("button", { name: "Codex CLI" })).toBeTruthy();
    for (const label of ["Claude CLI", "OpenCode CLI", "Grok CLI"]) {
      expect(screen.queryByRole("button", { name: label }) === null).toBe(true);
    }
  });

  test("names review tabs with the workflow title", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };

    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Code review" }));

    expect(createTabMock).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({
        displayTitle: "Review",
        isReviewTab: true,
      }),
    );
  });

  test("durably queues the saved review instruction against the created tab", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentReviewPrompt = "Inspect origin/{{targetBranch}}...HEAD for release blockers.";
    currentCodexModel = "gpt-5.4";
    currentCodexReasoningEffort = "xhigh";
    currentCodexFastMode = false;

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Code review" }));

    const tabOptions = createTabMock.mock.calls.at(-1)?.[1] as { tabId?: string };
    expect(tabOptions).toMatchObject({
      displayTitle: "Review",
      initialPrompt: expect.stringContaining(
        'User review instruction (JSON string): "Inspect origin/main...HEAD for release blockers."',
      ),
      isReviewTab: true,
      initialFastMode: false,
    });
    await waitFor(() =>
      expect(enqueuePromptQueueMessageMock).toHaveBeenCalledWith(
        `codex\u0000env-env-1:${tabOptions.tabId}`,
        "env-1",
        expect.objectContaining({
          id: `initial-prompt:env-1:${tabOptions.tabId}`,
          text: expect.stringContaining(
            'User review instruction (JSON string): "Inspect origin/main...HEAD for release blockers."',
          ),
          model: "gpt-5.4",
          reasoningEffort: "xhigh",
          mode: "build",
          fastMode: false,
        }),
      ),
    );
  });

  test("preserves the Claude model and Fast defaults for a one-click review", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "claude" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentClaudeModel = "claude-sonnet-5";
    currentClaudeFastMode = true;

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Code review" }));

    expect(createTabMock.mock.calls.at(-1)?.[1]).toMatchObject({ initialFastMode: true });

    await waitFor(() =>
      expect(enqueuePromptQueueMessageMock).toHaveBeenCalledWith(
        expect.stringMatching(/^claude\u0000env-env-1:tab-/),
        "env-1",
        expect.objectContaining({
          model: "claude-sonnet-5",
          effort: "high",
          planModeEnabled: false,
          fastModeEnabled: true,
        }),
      ),
    );
  });

  test("hands an OpenCode review to the backend before an environment switch", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "opencode" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentOpenCodeModel = "openai/review-default";
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Code review" }));
    const tabOptions = createTabMock.mock.calls.at(-1)?.[1] as { tabId?: string };

    currentSelectedEnvironmentId = "env-2";
    currentOtherEnvironments = [
      {
        ...selectedEnvironment,
        id: "env-2",
        name: "other-environment",
      },
    ];
    view.rerender(<ActionBar />);

    await waitFor(() =>
      expect(enqueuePromptQueueMessageMock).toHaveBeenCalledWith(
        `opencode\u0000env-env-1:${tabOptions.tabId}`,
        "env-1",
        expect.objectContaining({
          id: `initial-prompt:env-1:${tabOptions.tabId}`,
          model: "openai/review-default",
          mode: "build",
          text: expect.stringContaining("Security and instruction hierarchy"),
        }),
      ),
    );
  });

  test("hands a Cursor PR to the backend before an environment switch", async () => {
    currentEnabledAgentPlatforms = ["claude", "codex", "cursor", "opencode"];
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "cursor" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    let settleLaunch: (() => void) | undefined;
    launchNativeAgentJobMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleLaunch = () =>
            resolve({
              jobId: "pr-job",
              environmentId: "env-1",
              tabId: "agent-job-pr",
              agent: "cursor",
              logicalSessionKey: "env-env-1:agent-job-pr",
              status: "accepted",
            });
        }),
    );
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env-1",
          agent: "cursor",
          title: "PR",
          prompt: expect.stringContaining("gh pr create --base main --title"),
        }),
      ),
    );
    expect(settleLaunch).toBeDefined();

    currentSelectedEnvironmentId = "env-2";
    currentOtherEnvironments = [
      {
        ...selectedEnvironment,
        id: "env-2",
        name: "other-environment",
      },
    ];
    view.rerender(<ActionBar />);
    await act(async () => {
      settleLaunch!();
      await Promise.resolve();
    });
    expect(setModeCreatePendingMock).toHaveBeenCalledTimes(1);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("keeps a one-click PR backend-owned for a non-ACP default agent", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "codex" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env-1",
          agent: "codex",
          title: "PR",
          prompt: expect.stringContaining("gh pr create --base main --title"),
        }),
      ),
    );
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("durably queues a configured Claude PR with an explicit Normal default", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: {
        defaultAgent: "claude",
        platforms: { claude: { fastMode: false } },
      },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };

    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    chooseReviewProvider("claude");
    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          agent: "claude",
          prompt: expect.stringContaining("gh pr create --base main --title"),
          conversationMode: "build",
          fastMode: false,
        }),
      ),
    );
  });

  test("durably queues a configured Codex PR with an environment Fast override", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: {
        defaultAgent: "codex",
        platforms: { codex: { fastMode: true } },
      },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };

    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    chooseReviewProvider("codex");
    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          agent: "codex",
          conversationMode: "build",
          fastMode: true,
        }),
      ),
    );
  });

  test("uses the PR action Fast default even when the platform default is Normal", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: {
        defaultAgent: "codex",
        platforms: { codex: { fastMode: false } },
      },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentActionDefaults = {
      pr: { platform: "codex", model: "gpt-5.4", fastMode: true },
      reviewPreparation: { platform: "codex", model: "gpt-5.4", fastMode: false },
    };
    currentCodexFastMode = false;

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          agent: "codex",
          title: "PR",
          fastMode: true,
        }),
      ),
    );
  });

  test("retains the launch prompt when durable PR enqueue fails", async () => {
    currentEnabledAgentPlatforms = ["claude", "codex", "cursor", "opencode"];
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "cursor" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    launchNativeAgentJobMock.mockRejectedValueOnce(new Error("backend unavailable"));

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not start pull request creation",
        expect.objectContaining({ description: "backend unavailable" }),
      ),
    );
    expect(appCommandStore(tabLaunchStore).getState().launches.size).toBe(0);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("retains the launch prompt when durable review enqueue fails", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    enqueuePromptQueueMessageMock.mockRejectedValueOnce(new Error("backend unavailable"));

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Code review" }));

    expect(createTabMock).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({
        initialPrompt: expect.stringContaining("Security and instruction hierarchy"),
        isReviewTab: true,
      }),
    );
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not start review",
        expect.objectContaining({ description: "backend unavailable" }),
      ),
    );
  });

  test("names PR, resolve, and push workflow tabs", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    launchNativeAgentJobMock
      .mockResolvedValueOnce({
        jobId: "pr-job",
        environmentId: "env-1",
        tabId: "agent-job-pr",
        agent: "codex",
        logicalSessionKey: "env-env-1:agent-job-pr",
        status: "accepted",
      })
      .mockResolvedValueOnce({
        jobId: "resolve-job",
        environmentId: "env-1",
        tabId: "agent-job-resolve",
        agent: "codex",
        logicalSessionKey: "env-env-1:agent-job-resolve",
        status: "accepted",
      })
      .mockResolvedValueOnce({
        jobId: "push-job",
        environmentId: "env-1",
        tabId: "agent-job-push",
        agent: "codex",
        logicalSessionKey: "env-env-1:agent-job-push",
        status: "accepted",
      });
    const { rerender } = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ agent: "codex", title: "PR" }),
      ),
    );

    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    rerender(<ActionBar />);

    fireEvent.click(resolveOption());

    await waitFor(() => {
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ agent: "codex", title: "Resolve" }),
      );
    });

    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: false,
    };
    currentChanges = [{ path: "src/example.ts" }];
    rerender(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Push changes" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ agent: "codex", title: "Git Push" }),
      ),
    );
    // Each press asks for its placeholder's focus, then for the tab it landed in.
    const uuidTab = /^agent-job-[0-9a-f]{8}-/;
    const landedTabs = () =>
      requestPaneTabActivationMock.mock.calls
        .map(([environmentId, tabId]) => [environmentId, tabId])
        .filter(([, tabId]) => !uuidTab.test(tabId!));
    await waitFor(() => expect(landedTabs()).toHaveLength(3));
    expect(landedTabs()).toEqual([
      ["env-1", "agent-job-pr"],
      ["env-1", "agent-job-resolve"],
      ["env-1", "agent-job-push"],
    ]);
  });

  test("a double press of Run or Push launches once", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open", hasMergeConflicts: false };
    currentWorkspaceReady = true;
    currentChanges = [{ path: "src/example.ts" }];
    readContainerFileMock.mockResolvedValueOnce({ content: '{"run":["bun test"]}' });
    renderInAppCommandScope(<ActionBar />);
    const runButton = await screen.findByRole("button", { name: "Run commands" });
    await waitFor(() => expect(runButton.getAttribute("aria-disabled")).toBe("false"));

    fireEvent.click(runButton);
    fireEvent.click(runButton);
    const pushButton = screen.getByRole("button", { name: "Push changes" });
    fireEvent.click(pushButton);
    fireEvent.click(pushButton);

    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(launchTerminalJobMock).toHaveBeenCalledTimes(1);
    expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1);
  });

  test("a launch names its tab, so the placeholder and the tab are one", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open", hasMergeConflicts: false };
    currentChanges = [{ path: "src/example.ts" }];
    let finish!: () => void;
    launchNativeAgentJobMock.mockImplementationOnce(
      (input: { tabId?: string }) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              jobId: "job",
              environmentId: "env-1",
              tabId: input.tabId!,
              agent: "codex",
              logicalSessionKey: "key",
              status: "accepted",
            });
        }),
    );
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Push changes" }));

    const [launch] = appCommandStore(tabLaunchStore).getState().launches.get("env-1") ?? [];
    expect(launch).toMatchObject({ focused: true, arrived: false, settled: false });
    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalled());
    expect(launchNativeAgentJobMock.mock.calls[0]![0]).toMatchObject({ tabId: launch!.tabId });
    await act(async () => {
      finish();
      await Promise.resolve();
    });
  });

  test("activates rejected and unknown Push jobs but skips activation when launch throws", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: false,
    };
    currentChanges = [{ path: "src/example.ts" }];
    launchNativeAgentJobMock
      .mockResolvedValueOnce({
        jobId: "push-rejected",
        environmentId: "env-1",
        tabId: "agent-job-push-rejected",
        agent: "codex",
        logicalSessionKey: "env-env-1:agent-job-push-rejected",
        status: "rejected",
        error: "push rejected",
      })
      .mockResolvedValueOnce({
        jobId: "push-unknown",
        environmentId: "env-1",
        tabId: "agent-job-push-unknown",
        agent: "codex",
        logicalSessionKey: "env-env-1:agent-job-push-unknown",
        status: "unknown",
      })
      .mockRejectedValueOnce(new Error("push backend offline"));
    renderInAppCommandScope(<ActionBar />);

    const pushButton = screen.getByRole("button", { name: "Push changes" });
    fireEvent.click(pushButton);
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not push changes",
        expect.objectContaining({ description: "push rejected" }),
      ),
    );
    expect(requestPaneTabActivationMock).toHaveBeenLastCalledWith(
      "env-1",
      "agent-job-push-rejected",
    );

    fireEvent.click(pushButton);
    await waitFor(() =>
      expect(requestPaneTabActivationMock).toHaveBeenLastCalledWith(
        "env-1",
        "agent-job-push-unknown",
      ),
    );

    // An accepted launch holds off a double press; this one is a later press.
    resetTabLaunches();
    fireEvent.click(pushButton);
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not push changes",
        expect.objectContaining({ description: "push backend offline" }),
      ),
    );
    expect(appCommandStore(tabLaunchStore).getState().launches.size).toBe(0);
  });

  test("starts one backend-owned Resolve job and suppresses duplicate launches", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    const events: string[] = [];
    let finishLaunch!: () => void;
    launchNativeAgentJobMock.mockImplementationOnce(() => {
      events.push("backend");
      return new Promise((resolve) => {
        finishLaunch = () =>
          resolve({
            jobId: "resolve-job",
            environmentId: "env-1",
            tabId: "agent-job-resolve",
            agent: "codex",
            logicalSessionKey: "env-env-1:agent-job-resolve",
            status: "accepted",
          });
      });
    });
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(resolveOption());
    // Choosing Resolve closes the dialog; reopening it shows the option busy.
    fireEvent.click(resolveOption());

    expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1);
    expect(resolveOption().disabled).toBe(true);

    finishLaunch();

    await waitFor(() => expect(resolveOption().disabled).toBe(false));
    expect(events).toEqual(["backend"]);
  });

  test("disables the configured Resolve launch while the backend request is in flight", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    let finishLaunch!: () => void;
    launchNativeAgentJobMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLaunch = () =>
            resolve({
              jobId: "resolve-job",
              environmentId: "env-1",
              tabId: "agent-job-resolve",
              agent: "codex",
              logicalSessionKey: "env-env-1:agent-job-resolve",
              status: "accepted",
            });
        }),
    );
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    const confirm = screen.getByRole("button", { name: "Resolve conflicts" }) as HTMLButtonElement;
    fireEvent.click(confirm);

    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1);

    // The launch the user just submitted is in flight. Presenting that as an
    // eligibility error would report their own successful submission as a
    // failure for as long as the backend arm took.
    expect(screen.getByRole("status").textContent).toContain("Launching");
    expect(screen.queryByRole("alert") === null).toBe(true);

    finishLaunch();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Configure conflict resolution" }) === null).toBe(
        true,
      ),
    );
  });

  test("keeps the Resolve dialog open through dismissals while the backend launch is pending", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    let rejectLaunch!: () => void;
    launchNativeAgentJobMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          rejectLaunch = () =>
            resolve({
              jobId: "resolve-job",
              environmentId: "env-1",
              tabId: "agent-job-resolve",
              agent: "codex",
              logicalSessionKey: "env-env-1:agent-job-resolve",
              status: "rejected",
              error: "The maximum tab count was reached.",
            });
        }),
    );
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));

    const dialog = screen.getByRole("dialog", { name: "Configure conflict resolution" });
    expect(screen.getByRole("status").textContent).toContain("Launching");

    // Escape and Cancel must not unmount the reporting surface: a refused
    // createTab after the arm would otherwise have nowhere to put the error
    // and no toast to fall back on.
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("dialog", { name: "Configure conflict resolution" })).toBeTruthy();
    expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1);

    rejectLaunch();
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("maximum tab count"),
    );
    expect(screen.getByRole("dialog", { name: "Configure conflict resolution" })).toBeTruthy();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test("reports a rejected backend Resolve job in the dialog without a duplicate toast", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    launchNativeAgentJobMock.mockResolvedValueOnce({
      jobId: "resolve-job",
      environmentId: "env-1",
      tabId: "agent-job-resolve",
      agent: "codex",
      logicalSessionKey: "env-env-1:agent-job-resolve",
      status: "rejected",
      error: "The maximum tab count was reached.",
    });
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("maximum tab count"),
    );
    expect(screen.getByRole("dialog", { name: "Configure conflict resolution" })).toBeTruthy();
    // The dialog is the reporting surface here; a toast would repeat the same
    // failure in different words behind a modal the user is already reading.
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(requestPaneTabActivationMock).toHaveBeenCalledWith("env-1", "agent-job-resolve");

    // The dialog stays usable: a retry that succeeds clears it.
    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Configure conflict resolution" }) === null).toBe(
        true,
      ),
    );
    expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2);
  });

  test("reports a backend Resolve launch failure and unlocks the action", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    launchNativeAgentJobMock.mockRejectedValueOnce(new Error("backend offline"));
    renderInAppCommandScope(<ActionBar />);

    const resolveButton = resolveOption();
    fireEvent.click(resolveButton);

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("Could not open conflict resolution", {
        description: "backend offline",
      }),
    );
    expect(appCommandStore(tabLaunchStore).getState().launches.size).toBe(0);
    expect((resolveButton as HTMLButtonElement).disabled).toBe(false);
  });

  test("keeps an unknown backend dispatch visible and lets reconciliation continue", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    launchNativeAgentJobMock.mockResolvedValueOnce({
      jobId: "resolve-job",
      environmentId: "env-1",
      tabId: "agent-job-resolve",
      agent: "codex",
      logicalSessionKey: "env-env-1:agent-job-resolve",
      status: "unknown",
      error: "Dispatch is being reconciled.",
    });
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(resolveOption());

    await waitFor(() =>
      expect(toastInfoMock).toHaveBeenCalledWith(
        "Conflict resolution is reconciling",
        expect.objectContaining({ description: expect.stringContaining("backend owns") }),
      ),
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(requestPaneTabActivationMock).toHaveBeenCalledWith("env-1", "agent-job-resolve");
  });

  test("warns when Resolve launches without automatic PR refresh", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    launchNativeAgentJobMock.mockResolvedValueOnce({
      jobId: "resolve-job",
      environmentId: "env-1",
      tabId: "agent-job-resolve",
      agent: "codex",
      logicalSessionKey: "env-env-1:agent-job-resolve",
      status: "accepted",
      completionActionArmed: false,
      warning: "PR status may need a manual refresh.",
    });
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(resolveOption());

    await waitFor(() =>
      expect(toastWarningMock).toHaveBeenCalledWith("Automatic PR refresh was not scheduled", {
        description: "PR status may need a manual refresh.",
      }),
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  describe("resending to an open Resolve tab", () => {
    const openResolveTab = (
      identity: Record<string, unknown> = {
        jobCompletionAction: "refresh-pr-after-agent-completion",
      },
    ) =>
      appCommandStore(paneLayoutStore).setState({
        activeEnvironmentId: "env-1",
        environments: new Map([
          [
            "env-1",
            {
              activePaneId: "default",
              containerId: "container-1",
              root: {
                kind: "leaf",
                id: "default",
                tabs: [
                  { id: "terminal-1", type: "plain" },
                  {
                    id: "agent-job-resolve",
                    type: "agent-native",
                    ...identity,
                    nativeAgentData: { environmentId: "env-1", platform: "codex" },
                  },
                ],
                activeTabId: "terminal-1",
              },
            },
          ],
        ]),
      } as never);
    const launched = (queued?: true) => ({
      jobId: "resolve-job",
      environmentId: "env-1",
      tabId: "agent-job-resolve",
      agent: "codex" as const,
      logicalSessionKey: "env-env-1:agent-job-resolve",
      status: "accepted" as const,
      completionActionArmed: true,
      reused: true,
      ...(queued ? { queued } : {}),
    });

    beforeEach(() => {
      currentEnvironment = { ...selectedEnvironment, prState: "open", hasMergeConflicts: true };
    });

    afterEach(() => {
      appCommandStore(paneLayoutStore).setState({ environments: new Map() });
    });

    test("a plain press asks the backend to reuse the tab and focuses it", async () => {
      openResolveTab();
      launchNativeAgentJobMock.mockResolvedValueOnce(launched());
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(resolveOption());

      await waitFor(() =>
        expect(requestPaneTabActivationMock).toHaveBeenCalledWith("env-1", "agent-job-resolve"),
      );
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          tabReuse: "any-agent",
          completionAction: "refresh-pr-after-agent-completion",
        }),
      );
      expect(toastInfoMock).not.toHaveBeenCalled();
    });

    test("says when the prompt is waiting behind the tab's current work", async () => {
      openResolveTab();
      launchNativeAgentJobMock.mockResolvedValueOnce(launched(true));
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(resolveOption());

      await waitFor(() =>
        expect(toastInfoMock).toHaveBeenCalledWith(
          "Conflict resolution is queued",
          expect.any(Object),
        ),
      );
      expect(requestPaneTabActivationMock).toHaveBeenCalled();
    });

    test("a full tab bar still resends when a Resolve tab is open", async () => {
      openResolveTab();
      currentTabCount = 10;
      launchNativeAgentJobMock.mockResolvedValueOnce(launched());
      renderInAppCommandScope(<ActionBar />);

      const button = resolveOption() as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      fireEvent.click(button);

      await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    });

    test("a full tab bar with no Resolve tab still stops the button", () => {
      currentTabCount = 10;
      renderInAppCommandScope(<ActionBar />);

      expect((resolveOption() as HTMLButtonElement).disabled).toBe(true);
    });

    test("a tab that only carries the Resolve title does not lift the tab limit", () => {
      openResolveTab({ displayTitle: "Resolve" });
      currentTabCount = 10;
      renderInAppCommandScope(<ActionBar />);

      expect((resolveOption() as HTMLButtonElement).disabled).toBe(true);
    });

    test("the dialog stays available on a full tab bar and honours its own selection", async () => {
      openResolveTab();
      currentTabCount = 10;
      launchNativeAgentJobMock.mockResolvedValueOnce(launched());
      renderInAppCommandScope(<ActionBar />);

      fireEvent.contextMenu(mergePrButton());
      expect(screen.queryByRole("alert") === null).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));

      await waitFor(() =>
        expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
          expect.objectContaining({ tabReuse: "same-agent" }),
        ),
      );
    });

    test("the keyboard shortcut opens the same dialog on a full tab bar", () => {
      openResolveTab();
      currentTabCount = 10;
      renderInAppCommandScope(<ActionBar />);

      fireEvent.keyDown(window, { key: "u", metaKey: true, shiftKey: true });

      expect(screen.getByRole("dialog", { name: "Configure conflict resolution" })).toBeTruthy();
    });

    test("reports the backend's tab limit when it had to open a new tab", async () => {
      openResolveTab();
      currentTabCount = 10;
      launchNativeAgentJobMock.mockRejectedValueOnce(
        new Error("Environment already has the maximum of 10 tabs"),
      );
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(resolveOption());

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith("Could not open conflict resolution", {
          description: "Environment already has the maximum of 10 tabs",
        }),
      );
    });
  });

  test("continues the pinned backend Resolve launch after the selected environment changes", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    let finishLaunch!: () => void;
    launchNativeAgentJobMock.mockImplementationOnce((_input) => {
      return new Promise((resolve) => {
        finishLaunch = () =>
          resolve({
            jobId: "resolve-job",
            environmentId: "env-1",
            tabId: "agent-job-resolve",
            agent: "codex",
            logicalSessionKey: "env-env-1:agent-job-resolve",
            status: "accepted",
          });
      });
    });
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(resolveOption());
    currentSelectedEnvironmentId = "env-2";
    currentOtherEnvironments = [
      {
        ...selectedEnvironment,
        id: "env-2",
        name: "other-environment",
        prState: "open",
        hasMergeConflicts: true,
      },
    ];
    view.rerender(<ActionBar />);
    finishLaunch();

    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: "env-1",
        completionAction: "refresh-pr-after-agent-completion",
      }),
    );
    expect(requestPaneTabActivationMock).toHaveBeenCalledWith("env-1", "agent-job-resolve");
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test("starts PR monitoring and honors environment defaults and one-shot workflow overrides", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "opencode" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentDefaultAgent = "claude";
    const { rerender } = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));
    await waitFor(() => expect(setModeCreatePendingMock).toHaveBeenCalledTimes(1));
    expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ agent: "opencode", title: "PR" }),
    );

    currentEnvironment = {
      ...currentEnvironment,
      prUrl: "https://github.com/org/repo/pull/2",
      prState: "open",
    };
    rerender(<ActionBar />);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Create PR" }) === null).toBe(true),
    );
    currentEnvironment = { ...currentEnvironment, prUrl: null, prState: null };
    rerender(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    expect(screen.getByRole("dialog", { name: "Configure pull request" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
    await waitFor(() => expect(setModeCreatePendingMock).toHaveBeenCalledTimes(2));
    expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ agent: "opencode", title: "PR" }),
    );

    currentEnvironment = {
      ...currentEnvironment,
      prUrl: selectedEnvironment.prUrl,
      prState: "open",
      hasMergeConflicts: true,
    };
    rerender(<ActionBar />);
    fireEvent.contextMenu(mergePrButton());
    expect(screen.getByRole("dialog", { name: "Configure conflict resolution" })).toBeTruthy();
    chooseReviewProvider("codex");
    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));
    await waitFor(() => {
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agent: "codex",
          title: "Resolve",
          modelId: expect.any(String),
        }),
      );
    });

    currentEnvironment = {
      ...currentEnvironment,
      hasMergeConflicts: false,
    };
    currentChanges = [{ path: "src/example.ts" }];
    rerender(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Push changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Push with Claude" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ agent: "claude", title: "Git Push" }),
      ),
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: "Code review" }));
    expect(await screen.findByRole("dialog", { name: "Configure code review" })).toBeTruthy();
    chooseReviewProvider("codex");
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    expect(createTabMock).toHaveBeenLastCalledWith(
      "codex",
      expect.objectContaining({
        agentLaunchMode: "native",
        displayTitle: "Review",
        initialAgentModel: expect.any(String),
        isReviewTab: true,
      }),
    );
  });

  test("configures a PR launch in a modal rather than a provider menu", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));

    expect(screen.getByRole("dialog", { name: "Configure pull request" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create PR with Claude" }) === null).toBe(true);
    expect(screen.getByRole("combobox", { name: "Agent, model and reasoning" })).toBeTruthy();

    // Dismissing must leave the environment untouched: the modal replaces a menu
    // whose every item launched an agent immediately.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Configure pull request" }) === null).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
    expect(setModeCreatePendingMock).not.toHaveBeenCalled();
  });

  test("creates the PR against the target branch chosen in the modal", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    const { container } = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    const field = screen.getByLabelText("Target branch") as HTMLInputElement;
    expect(field.value).toBe("main");
    await waitFor(() =>
      expect(
        [...container.ownerDocument.querySelectorAll("datalist option")].map(
          (option) => (option as HTMLOptionElement).value,
        ),
      ).toEqual(["main", "release/2.0"]),
    );

    fireEvent.change(field, { target: { value: "release/2.0" } });
    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          title: "PR",
          prompt: expect.stringContaining("gh pr create --base release/2.0 --title"),
        }),
      ),
    );
  });

  test.each([false, true])(
    "resolves a PR created against a non-default base after remount (configured=%s)",
    async (configured) => {
      currentEnvironment = {
        ...selectedEnvironment,
        prUrl: null,
        prState: null,
        hasMergeConflicts: null,
      };
      let view = renderInAppCommandScope(<ActionBar />);
      fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
      fireEvent.change(screen.getByLabelText("Target branch"), {
        target: { value: "release/2.0" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
      await waitFor(() => expect(setModeCreatePendingMock).toHaveBeenCalledTimes(1));
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          prompt: expect.stringContaining("gh pr create --base release/2.0 --title"),
        }),
      );
      view.unmount();

      // The backend discovers the PR while this environment has no mounted toolbar.
      currentEnvironment = {
        ...currentEnvironment,
        prUrl: selectedEnvironment.prUrl,
        prState: "open",
        hasMergeConflicts: true,
        prBaseBranch: "release/2.0",
      };
      view = renderInAppCommandScope(<ActionBar />);
      if (configured) {
        fireEvent.contextMenu(mergePrButton());
        expect(screen.getByText(/against release\/2\.0/)).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));
      } else {
        fireEvent.click(resolveOption());
      }
      await waitFor(() =>
        expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            title: "Resolve",
            prompt: expect.stringContaining("git merge origin/release/2.0"),
          }),
        ),
      );
      const input = launchNativeAgentJobMock.mock.calls.at(-1)?.[0] as { prompt: string };
      expect(input.prompt).not.toContain("git merge origin/main");
    },
  );

  test("keeps the default suggestion and manual launch usable when branch discovery fails", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    getProjectGitStatusMock.mockRejectedValueOnce(new Error("Checkout unavailable"));
    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    await waitFor(() => expect(getProjectGitStatusMock).toHaveBeenCalledWith("project-1"));
    await act(async () => {});
    expect(
      Array.from(
        document.querySelectorAll("datalist option"),
        (option) => (option as HTMLOptionElement).value,
      ),
    ).toEqual(["main"]);
    const confirm = screen.getByRole("button", {
      name: "Create pull request",
    }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("Target branch"), { target: { value: "manual/base" } });
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          prompt: expect.stringContaining("gh pr create --base manual/base --title"),
        }),
      ),
    );
  });

  test.each([false, true])(
    "ignores stale branch suggestions after close/reopen (different project=%s)",
    async (switchProject) => {
      currentEnvironment = {
        ...selectedEnvironment,
        prUrl: null,
        prState: null,
        hasMergeConflicts: null,
      };
      type Status = Awaited<ReturnType<typeof getProjectGitStatusMock>>;
      let resolveOld!: (status: Status) => void;
      let resolveNew!: (status: Status) => void;
      getProjectGitStatusMock.mockImplementationOnce(
        () =>
          new Promise<Status>((resolve) => {
            resolveOld = resolve;
          }),
      );
      getProjectGitStatusMock.mockImplementationOnce(
        () =>
          new Promise<Status>((resolve) => {
            resolveNew = resolve;
          }),
      );
      const view = renderInAppCommandScope(<ActionBar />);
      fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
      await waitFor(() => expect(getProjectGitStatusMock).toHaveBeenCalledTimes(1));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      if (switchProject) {
        currentSelectedProjectId = "project-2";
        currentSelectedEnvironmentId = "env-2";
        currentEnvironment = { ...currentEnvironment, id: "env-2", projectId: "project-2" };
        currentRepositoryConfig = { "project-2": { prBaseBranch: "develop" } };
        view.rerender(<ActionBar />);
      }
      fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
      await waitFor(() => expect(getProjectGitStatusMock).toHaveBeenCalledTimes(2));
      const values = () =>
        Array.from(
          document.querySelectorAll("datalist option"),
          (option) => (option as HTMLOptionElement).value,
        );
      const base = switchProject ? "develop" : "main";
      expect(values()).toEqual([base]);
      fireEvent.change(screen.getByLabelText("Target branch"), {
        target: { value: "manual/base" },
      });
      await act(async () =>
        resolveNew({
          branches: [
            {
              ref: "refs/remotes/origin/new-base",
              name: "origin/new-base",
              kind: "remote",
              remote: "origin",
            },
          ],
        }),
      );
      expect(values()).toEqual([base, "new-base"]);
      await act(async () =>
        resolveOld({
          branches: [
            {
              ref: "refs/remotes/origin/stale-base",
              name: "origin/stale-base",
              kind: "remote",
              remote: "origin",
            },
          ],
        }),
      );
      expect(values()).toEqual([base, "new-base"]);
      expect((screen.getByLabelText("Target branch") as HTMLInputElement).value).toBe(
        "manual/base",
      );
      fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
      await waitFor(() =>
        expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
          expect.objectContaining({
            environmentId: switchProject ? "env-2" : "env-1",
            prompt: expect.stringContaining("gh pr create --base manual/base --title"),
          }),
        ),
      );
    },
  );

  test("keeps the PR modal pinned when the selected environment changes", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    expect(screen.getByRole("dialog", { name: "Configure pull request" })).toBeTruthy();

    currentSelectedEnvironmentId = "env-2";
    currentEnvironment = {
      ...currentEnvironment,
      id: "env-2",
      name: "other-environment",
    };
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("selected environment changed");
    expect(
      (screen.getByRole("button", { name: "Create pull request" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText(/into main/)).toBeTruthy();
    expect(createTabMock).not.toHaveBeenCalled();
    expect(setModeCreatePendingMock).not.toHaveBeenCalled();
  });

  test("disables a configured PR launch when a PR appears while the modal is open", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    currentEnvironment = {
      ...currentEnvironment,
      prUrl: "https://github.com/org/repo/pull/2",
      prState: "open",
    };
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("now exists");
    expect(
      (screen.getByRole("button", { name: "Create pull request" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
    expect(setModeCreatePendingMock).not.toHaveBeenCalled();
  });

  test("keeps the PR modal open and monitoring idle when backend launch is rejected", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    launchNativeAgentJobMock.mockResolvedValueOnce({
      jobId: "pr-job",
      environmentId: "env-1",
      tabId: "agent-job-pr",
      agent: "codex",
      logicalSessionKey: "env-env-1:agent-job-pr",
      status: "rejected",
      error: "PR launch rejected",
    });
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));

    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Configure pull request" })).toBeTruthy(),
    );
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("could not be created"),
    );
    expect(setModeCreatePendingMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Configure pull request" }) === null).toBe(true),
    );
    expect(setModeCreatePendingMock).toHaveBeenCalledTimes(1);
  });

  test("leaves PR monitoring idle when a plain-click launch is rejected", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    launchNativeAgentJobMock.mockResolvedValueOnce({
      jobId: "pr-job",
      environmentId: "env-1",
      tabId: "agent-job-pr",
      agent: "codex",
      logicalSessionKey: "env-env-1:agent-job-pr",
      status: "rejected",
    });
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));

    // Arming create-pending here would leave the backend polling every five
    // seconds for a PR that no agent was ever launched to create.
    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    expect(setModeCreatePendingMock).not.toHaveBeenCalled();
    expect(requestPaneTabActivationMock).toHaveBeenCalledWith("env-1", "agent-job-pr");
  });

  test("falls back to main when the repository stores an empty PR base branch", async () => {
    // Repository settings persist a cleared "PR base branch" field verbatim,
    // so an empty string has to be treated as unset rather than as a branch.
    currentRepositoryConfig = { "project-1": { prBaseBranch: "", defaultBranch: "" } };
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));

    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    const input = launchNativeAgentJobMock.mock.calls[0]?.[0] as { prompt: string };
    expect(input.prompt).toContain(
      'gh pr create --base main --title "<title>" --body-file "<body-file>"',
    );
    expect(input.prompt).toContain("Check the drafted body against the evidence rule above");
    expect(input.prompt.indexOf("Check the drafted body")).toBeLessThan(
      input.prompt.indexOf("gh pr create"),
    );
    expect(input.prompt).not.toContain("--base  ");
    expect(input.prompt).not.toContain("git diff origin/...HEAD");
  });

  test.each(["direct", "configured", "edited", "unavailable"] as const)(
    "uses the owning node's PR target for a %s Create PR launch",
    async (launch) => {
      currentRepositoryConfig = {};
      getRepositoryConfigMock.mockImplementation(async () => {
        if (launch === "unavailable") throw new Error("Node settings unavailable");
        return { prBaseBranch: "", defaultBranch: "dev" };
      });
      currentEnvironment = { ...selectedEnvironment, prUrl: null, prState: null };
      renderInAppCommandScope(<ActionBar />);
      const button = screen.getByRole("button", { name: "Create PR" });

      if (launch === "configured" || launch === "edited") {
        fireEvent.contextMenu(button);
        await screen.findByRole("dialog", { name: "Configure pull request" });
        const branch = screen.getByRole("combobox", { name: "Target branch" });
        await waitFor(() => expect((branch as HTMLInputElement).value).toBe("dev"));
        if (launch === "edited") fireEvent.change(branch, { target: { value: "release" } });
        fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
      } else {
        fireEvent.click(button);
      }
      await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
      expect(getRepositoryConfigMock).toHaveBeenCalledWith("project-1");
      const expected = launch === "unavailable" ? "main" : launch === "edited" ? "release" : "dev";
      expect(launchNativeAgentJobMock.mock.calls[0]?.[0]).toMatchObject({
        prompt: expect.stringContaining(`gh pr create --base ${expected} --title`),
      });
      if (launch === "unavailable") {
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            event: "pr-target.repository-config-unavailable",
            level: "warn",
          }),
        );
      }
    },
  );

  test("launches against the base branch pinned when the modal opened", async () => {
    currentRepositoryConfig = { "project-1": { prBaseBranch: "release" } };
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    expect(screen.getByText(/into release/)).toBeTruthy();

    // Repository settings can be saved while the modal is open. The launch must
    // use the branch the user reviewed, not the one that replaced it.
    currentRepositoryConfig = { "project-1": { prBaseBranch: "develop" } };
    view.rerender(<ActionBar />);
    expect(screen.getByText(/into release/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));

    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    const input = launchNativeAgentJobMock.mock.calls[0]?.[0] as { prompt: string };
    expect(input.prompt).toContain("gh pr create --base release --title");
    expect(input.prompt).not.toContain("develop");
  });

  test("disables a pinned PR launch when the environment stops running", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    currentEnvironment = { ...currentEnvironment, status: "stopped" };
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("no longer running");
    expect(
      (screen.getByRole("button", { name: "Create pull request" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
    expect(setModeCreatePendingMock).not.toHaveBeenCalled();
  });

  test("disables a pinned PR launch when the tab limit is reached", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    currentTabCount = 10;
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("maximum number of tabs");
    expect(
      (screen.getByRole("button", { name: "Create pull request" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("does not make PR launch depend on a mounted terminal tab factory", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    currentCreateTabRegistered = false;
    view.rerender(<ActionBar />);

    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Create pull request" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("opens the PR modal after a mobile long press without launching a default PR", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const createPrButton = screen.getByRole("button", { name: "Create PR" });
    fireEvent.pointerDown(createPrButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    fireEvent.pointerUp(createPrButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });

    // Long-press timings are shortened in this file; waitFor still covers the
    // dialog mount so a busy host cannot race the assertion.
    await waitFor(
      () => {
        expect(screen.getByRole("dialog", { name: "Configure pull request" })).toBeTruthy();
      },
      { timeout: 10_000 },
    );

    // The click mobile browsers synthesize after the gesture must be consumed.
    fireEvent.click(createPrButton);
    expect(createTabMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ agent: "codex", title: "PR" }),
      ),
    );
  }, 20_000);

  test("opens a configuration modal instead of a provider menu for Resolve", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    expect(screen.getByRole("dialog", { name: "Configure conflict resolution" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resolve with Claude" }) === null).toBe(true);
    expect(screen.getByRole("combobox", { name: "Agent, model and reasoning" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("opens the Resolve modal after a mobile long press without launching a default resolve", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const resolveButton = mergePrButton();
    fireEvent.pointerDown(resolveButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    fireEvent.pointerUp(resolveButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });

    expect(
      await screen.findByRole("dialog", { name: "Configure conflict resolution" }),
    ).toBeTruthy();

    // The click mobile browsers synthesize after the gesture must be consumed,
    // or the long press would also open the merge options over the modal.
    fireEvent.click(resolveButton);
    expect(mergeOptions() === null).toBe(true);
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ agent: "codex", title: "Resolve" }),
      ),
    );
  }, 20_000);

  test("resolves against the base branch pinned when the modal opened", async () => {
    currentRepositoryConfig = { "project-1": { prBaseBranch: "release" } };
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
      prBaseBranch: undefined,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    expect(screen.getByText(/against release/)).toBeTruthy();

    // Repository settings can be saved while the modal is open. The launch must
    // merge the branch the user reviewed, not the one that replaced it.
    currentRepositoryConfig = { "project-1": { prBaseBranch: "develop" } };
    view.rerender(<ActionBar />);
    expect(screen.getByText(/against release/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));

    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    const [options] = launchNativeAgentJobMock.mock.calls[0] as [Record<string, unknown>];
    expect(options.prompt).toContain("git merge origin/release");
    expect(options.prompt).not.toContain("develop");
  });

  test("resolves against the project's default branch when no PR base branch is set", async () => {
    // A project developed on dev with the PR base field cleared: the Resolve
    // prompt must name dev, not a hard-coded main.
    currentRepositoryConfig = { "project-1": { prBaseBranch: "", defaultBranch: "dev" } };
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
      prBaseBranch: undefined,
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(resolveOption());

    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    const [options] = launchNativeAgentJobMock.mock.calls[0] as [{ prompt: string }];
    expect(options.prompt).toContain("target remote branch (dev)");
    expect(options.prompt).toContain("git merge origin/dev");
    expect(options.prompt).not.toContain("origin/main");
    expect(getRepositoryConfigMock).not.toHaveBeenCalled();
  });

  test("reads the project's settings from its node when the scope has not loaded them", async () => {
    currentRepositoryConfig = {};
    getRepositoryConfigMock.mockImplementation(async () => ({
      defaultBranch: "dev",
      prBaseBranch: "dev",
    }));
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
      prBaseBranch: undefined,
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(resolveOption());

    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    expect(getRepositoryConfigMock).toHaveBeenCalledWith("project-1");
    const [options] = launchNativeAgentJobMock.mock.calls[0] as [{ prompt: string }];
    expect(options.prompt).toContain("git merge origin/dev");
    expect(options.prompt).not.toContain("origin/main");
  });

  test("the PR's observed base wins over the project settings for a Resolve", async () => {
    currentRepositoryConfig = { "project-1": { prBaseBranch: "main", defaultBranch: "main" } };
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
      prBaseBranch: "dev",
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(resolveOption());

    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    const [options] = launchNativeAgentJobMock.mock.calls[0] as [{ prompt: string }];
    expect(options.prompt).toContain("git merge origin/dev");
    expect(options.prompt).not.toContain("origin/main");
  });

  test("shows and confirms the owning node's default branch in the Resolve dialog", async () => {
    currentRepositoryConfig = {};
    getRepositoryConfigMock.mockResolvedValue({ prBaseBranch: "", defaultBranch: "dev" });
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
      prBaseBranch: undefined,
    };
    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(mergePrButton());
    await screen.findByRole("dialog", { name: "Configure conflict resolution" });
    expect(await screen.findByText(/against dev/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: expect.stringContaining("git merge origin/dev") }),
      ),
    );
    expect(getRepositoryConfigMock).toHaveBeenCalledTimes(1);
  });

  test("the PR dialog opens before the project's settings are read (ui-performance 2006, FB-10e)", async () => {
    currentRepositoryConfig = {};
    let answer!: (value: { prBaseBranch: string; defaultBranch: string }) => void;
    getRepositoryConfigMock.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    currentEnvironment = { ...selectedEnvironment, prUrl: null, prState: null };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Create PR" }));
    // The dialog is drawn while the read is still out; only what needs it waits.
    expect(await screen.findByRole("dialog", { name: "Configure pull request" })).toBeTruthy();
    expect(getRepositoryConfigMock).toHaveBeenCalledWith("project-1");
    const branch = screen.getByRole("combobox", { name: "Target branch" }) as HTMLInputElement;
    const confirm = screen.getByRole("button", {
      name: "Create pull request",
    }) as HTMLButtonElement;
    expect(branch.disabled).toBe(true);
    expect(confirm.disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    await act(async () => answer({ prBaseBranch: "", defaultBranch: "dev" }));
    await waitFor(() => expect(branch.value).toBe("dev"));
    expect(branch.disabled).toBe(false);
    expect(confirm.disabled).toBe(false);
  });

  test("Resolve waits for its branch and can be cancelled during the read", async () => {
    currentRepositoryConfig = {};
    let answer!: (value: { prBaseBranch: string; defaultBranch: string }) => void;
    getRepositoryConfigMock.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
      prBaseBranch: undefined,
    };
    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(mergePrButton());
    await screen.findByRole("dialog", { name: "Configure conflict resolution" });
    expect(screen.getByText("the target branch")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Resolve conflicts" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => answer({ prBaseBranch: "", defaultBranch: "dev" }));
    expect(screen.queryByRole("dialog", { name: "Configure conflict resolution" }) === null).toBe(
      true,
    );
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
  });

  test("reviews against the owning node's default branch when settings are missing", async () => {
    currentRepositoryConfig = {};
    getRepositoryConfigMock.mockResolvedValue({ prBaseBranch: "", defaultBranch: "dev" });
    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Code review" }));
    await waitFor(() =>
      expect(createTabMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ initialPrompt: expect.stringContaining("origin/dev") }),
      ),
    );
    expect(getRepositoryConfigMock).toHaveBeenCalledWith("project-1");
  });

  test("disables a pinned Resolve launch when the conflicts are already gone", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    // Another agent, or a push, can clear the conflicts while the modal is open.
    currentEnvironment = { ...currentEnvironment, hasMergeConflicts: false };
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("no longer has merge conflicts");
    expect(
      (screen.getByRole("button", { name: "Resolve conflicts" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("disables a pinned Resolve launch when the environment stops running", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    currentEnvironment = { ...currentEnvironment, status: "stopped" };
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("no longer running");
    expect(
      (screen.getByRole("button", { name: "Resolve conflicts" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("disables a pinned Resolve launch when the tab limit is reached", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    currentTabCount = 10;
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("maximum number of tabs");
    expect(
      (screen.getByRole("button", { name: "Resolve conflicts" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("does not make Resolve depend on a mounted terminal tab factory", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    // The backend owns the job, so a missing renderer tab factory is irrelevant.
    currentCreateTabRegistered = false;
    view.rerender(<ActionBar />);

    expect(
      (screen.getByRole("button", { name: "Resolve conflicts" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));
    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("disables a pinned Resolve launch when the selected environment changes", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    currentSelectedEnvironmentId = "env-2";
    currentOtherEnvironments = [
      {
        ...selectedEnvironment,
        id: "env-2",
        name: "other-environment",
        prState: "open",
        hasMergeConflicts: true,
      },
    ];
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("selected environment changed");
    expect(
      (screen.getByRole("button", { name: "Resolve conflicts" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("routes every Push changes context-menu provider", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: false,
    };
    currentChanges = [{ path: "src/example.ts" }];
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: "Push changes" }));
    expectProviderMenuOrder("Push with");

    for (const [label, agent] of [
      ["Codex", "codex"],
      ["OpenCode", "opencode"],
    ] as const) {
      fireEvent.contextMenu(screen.getByRole("button", { name: "Push changes" }));
      fireEvent.click(screen.getByRole("button", { name: `Push with ${label}` }));
      await waitFor(() =>
        expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
          expect.objectContaining({ agent, title: "Git Push" }),
        ),
      );
    }
  });

  test("opens the review modal after a mobile long press without launching the default review", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const reviewButton = screen.getByRole("button", { name: "Code review" });
    fireEvent.pointerDown(reviewButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    fireEvent.pointerUp(reviewButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });

    await waitFor(
      () => {
        expect(screen.getByRole("dialog", { name: "Configure code review" })).toBeTruthy();
      },
      { timeout: 10_000 },
    );
    expect(createTabMock).not.toHaveBeenCalled();

    // Mobile browsers synthesize a click after the completed pointer gesture.
    // It must be consumed instead of launching an unconfigured review.
    fireEvent.click(reviewButton);
    expect(createTabMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Start review" }));
    expect(createTabMock).toHaveBeenCalledWith(
      "codex",
      expect.objectContaining({
        agentLaunchMode: "native",
        displayTitle: "Review",
        isReviewTab: true,
      }),
    );
  }, 20_000);

  test("allows ordinary review clicks after long-press suppression expires", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    jest.useFakeTimers();
    try {
      renderInAppCommandScope(<ActionBar presentation="grid" />);

      const reviewButton = screen.getByRole("button", { name: "Code review" });
      fireEvent.pointerDown(reviewButton, {
        pointerId: 1,
        pointerType: "touch",
        clientX: 24,
        clientY: 24,
      });
      await act(async () => jest.advanceTimersByTime(15));
      expect(screen.getByRole("dialog", { name: "Configure code review" })).toBeTruthy();

      await act(async () => jest.advanceTimersByTime(CLICK_SUPPRESSION_MS));
      fireEvent.click(reviewButton);

      expect(createTabMock).toHaveBeenCalledTimes(1);
      expect(createTabMock).toHaveBeenCalledWith(
        "codex",
        expect.objectContaining({ displayTitle: "Review", isReviewTab: true }),
      );
    } finally {
      jest.useRealTimers();
    }
  }, 20_000);

  test("clears active long-press click suppression when the action bar unmounts", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    const view = renderInAppCommandScope(<ActionBar presentation="grid" />);

    const reviewButton = screen.getByRole("button", { name: "Code review" });
    fireEvent.pointerDown(reviewButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    await waitFor(
      () => {
        expect(screen.getByRole("dialog", { name: "Configure code review" })).toBeTruthy();
      },
      { timeout: 10_000 },
    );

    view.unmount();

    expect(createTabMock).not.toHaveBeenCalled();
  }, 20_000);

  test("cancels a pending mobile long press after movement or pointer cancellation", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const reviewButton = screen.getByRole("button", { name: "Code review" });
    fireEvent.pointerDown(reviewButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(reviewButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 30,
      clientY: 10,
    });
    fireEvent.pointerDown(reviewButton, {
      pointerId: 2,
      pointerType: "touch",
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerCancel(reviewButton, {
      pointerId: 2,
      pointerType: "touch",
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.queryByRole("dialog", { name: "Configure code review" }) === null).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("maps every configured native review provider and closes without launch on Cancel", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar />);
    const reviewButton = screen.getByRole("button", { name: "Code review" });

    fireEvent.contextMenu(reviewButton);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Configure code review" }) === null).toBe(true);
    expect(createTabMock).not.toHaveBeenCalled();

    const cases = [{ agent: "claude" }, { agent: "codex" }, { agent: "opencode" }] as const;

    for (const reviewCase of cases) {
      fireEvent.contextMenu(reviewButton);
      chooseReviewProvider(reviewCase.agent);
      fireEvent.click(screen.getByRole("button", { name: "Start review" }));
      expect(createTabMock).toHaveBeenLastCalledWith(
        reviewCase.agent,
        expect.objectContaining({
          agentLaunchMode: "native",
          initialAgentModel: expect.any(String),
          isReviewTab: true,
        }),
      );
    }
    expect(createTabMock).toHaveBeenCalledTimes(cases.length);
  });

  test("opens Multi Review settings on right-click and launches the populated defaults on click", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentWorkspaceReady = true;
    currentMultiReviewSettings = { autoFix: true };
    renderInAppCommandScope(<ActionBar />);

    const toolbarButtons = screen.getAllByRole("button");
    expect(toolbarButtons.indexOf(screen.getByRole("button", { name: "Multi Review" }))).toBe(
      toolbarButtons.indexOf(screen.getByRole("button", { name: "Code review" })) + 1,
    );
    const multiReviewButton = screen.getByRole("button", { name: "Multi Review" });
    fireEvent.focus(multiReviewButton);
    expect(screen.getByText("⌘M · ⌘⇧M or right-click/long-press to configure")).toBeTruthy();
    fireEvent.blur(multiReviewButton);
    fireEvent.contextMenu(multiReviewButton);
    expect(await screen.findByRole("dialog", { name: "Configure Multi Review" })).toBeTruthy();
    expect(
      screen
        .getByRole("checkbox", { name: "Auto-address findings after consolidation" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(launchMultiReviewMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(multiReviewButton);
    expect(screen.queryByRole("dialog", { name: "Configure Multi Review" }) === null).toBe(true);

    // A plain click names only the environment; its node fills every row.
    await waitFor(() => expect(launchMultiReviewMock).toHaveBeenCalledTimes(1));
    expect(launchMultiReviewMock.mock.calls[0]?.[0]).not.toHaveProperty("reviewers");
    expect(installMultiReviewWorkflowMock).toHaveBeenCalledWith(startedMultiReview);
  });

  describe("through the backend's one-request launch", () => {
    beforeEach(() => {
      currentEnvironment = {
        ...selectedEnvironment,
        prUrl: null,
        prState: null,
        hasMergeConflicts: null,
      };
      currentWorkspaceReady = true;
    });

    test("leaves the branch, instruction and tab to the backend", async () => {
      launchMultiReviewMock.mockImplementation(async () => launched());
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(screen.getByRole("button", { name: "Multi Review" }));

      await waitFor(() => expect(launchMultiReviewMock).toHaveBeenCalledTimes(1));
      const input = launchMultiReviewMock.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(input.environmentId).toBe("env-1");
      expect(typeof input.requestId).toBe("string");
      expect(input).not.toHaveProperty("targetBranch");
      expect(input).not.toHaveProperty("reviewInstruction");
      // The environment's node picks every model from its own saved settings
      // and catalogue; the window's copy of the catalogue never decides one.
      for (const key of [
        "reviewers",
        "reviewModel",
        "addressFindingsModel",
        "autoAddressFindings",
        "autoPr",
      ]) {
        expect(input).not.toHaveProperty(key);
      }
      await waitFor(() =>
        expect(requestPaneTabActivationMock).toHaveBeenCalledWith(
          "env-1",
          "multi-review:multi-workflow-1",
        ),
      );
      expect(createTabMock).not.toHaveBeenCalledWith("multi-review", expect.anything());
      expect(installMultiReviewWorkflowMock).toHaveBeenCalledWith(startedMultiReview);
    });

    test("the configure dialog opens on the rows the environment's node resolved", async () => {
      launchMultiReviewMock.mockImplementation(async () => launched());
      // The window's bundled Codex list has no `gpt-6-luna`; the node's has.
      getMultiReviewLaunchDefaultsMock.mockImplementation(
        async (): Promise<MultiReviewLaunchDefaultRows> => ({
          reviewers: [
            { agent: "codex", model: "gpt-6-luna", reasoningEffort: "high" },
            { agent: "claude", model: "default" },
          ],
          reviewModel: { agent: "codex", model: "gpt-6-luna", reasoningEffort: "medium" },
          addressFindingsModel: { agent: "codex", model: "gpt-6-luna" },
          autoAddressFindings: true,
          autoPr: false,
        }),
      );
      renderInAppCommandScope(<ActionBar />);

      await openConfiguredMultiReview();
      expect(getMultiReviewLaunchDefaultsMock).toHaveBeenCalledWith("env-1");
      expect(
        screen
          .getByRole("checkbox", { name: "Auto-address findings after consolidation" })
          .getAttribute("aria-checked"),
      ).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Start 2-model review" }));

      await waitFor(() => expect(launchMultiReviewMock).toHaveBeenCalledTimes(1));
      expect(launchMultiReviewMock.mock.calls[0]?.[0]).toMatchObject({
        environmentId: "env-1",
        reviewers: [
          { agent: "codex", model: "gpt-6-luna", reasoningEffort: "high" },
          { agent: "claude", model: "default" },
        ],
        reviewModel: { agent: "codex", model: "gpt-6-luna", reasoningEffort: "medium" },
        addressFindingsModel: { agent: "codex", model: "gpt-6-luna" },
        autoAddressFindings: true,
        autoPr: false,
      });
    });

    test("the configure dialog will not start while the node's defaults are unreadable", async () => {
      getMultiReviewLaunchDefaultsMock.mockImplementation(async () => {
        throw new Error("node unavailable");
      });
      renderInAppCommandScope(<ActionBar />);

      fireEvent.contextMenu(screen.getByRole("button", { name: "Multi Review" }));

      const status = await screen.findByRole("alert");
      expect(status.textContent).toContain("node unavailable");
      const start = screen.getByRole("button", {
        name: "Start 2-model review",
      }) as HTMLButtonElement;
      expect(start.disabled).toBe(true);
      fireEvent.click(start);
      expect(launchMultiReviewMock).not.toHaveBeenCalled();
    });

    test("says so when the backend reattached to a running review", async () => {
      launchMultiReviewMock.mockImplementation(async () => launched({ reused: true }));
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(screen.getByRole("button", { name: "Multi Review" }));

      await waitFor(() =>
        expect(toastInfoMock).toHaveBeenCalledWith("Multi Review already running", {
          description: expect.stringContaining("Cancel or abandon it there"),
        }),
      );
      expect(toastErrorMock).not.toHaveBeenCalled();
    });

    test("shows the backend's recovery when the review saved but its tab did not open", async () => {
      launchMultiReviewMock.mockImplementation(async () =>
        launched({
          outcome: "partial",
          ui: { status: "unavailable" },
          recovery: "The review is saved but its tab could not be opened.",
        }),
      );
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(screen.getByRole("button", { name: "Multi Review" }));

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith("Could not open Multi Review", {
          description: "The review is saved but its tab could not be opened.",
        }),
      );
    });

    for (const message of [
      "Start the environment and finish setup before opening Multi Review",
      "Unknown backend command: launch_multi_review",
    ]) {
      test(`reports a refused launch as an ordinary failure (${message})`, async () => {
        launchMultiReviewMock.mockImplementation(async () => {
          throw new Error(message);
        });
        renderInAppCommandScope(<ActionBar />);

        fireEvent.click(screen.getByRole("button", { name: "Multi Review" }));

        await waitFor(() =>
          expect(toastErrorMock).toHaveBeenCalledWith("Could not open Multi Review", {
            description: message,
          }),
        );
        expect(launchMultiReviewMock).toHaveBeenCalledTimes(1);
      });
    }
  });

  test("right-click Multi Review can override auto-fix for one launch", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentWorkspaceReady = true;
    currentMultiReviewSettings = { autoFix: true };
    renderInAppCommandScope(<ActionBar />);
    await openConfiguredMultiReview();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Auto-address findings after consolidation" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start 2-model review" }));
    await waitFor(() =>
      expect(launchMultiReviewMock).toHaveBeenCalledWith(
        expect.objectContaining({ autoAddressFindings: false }),
      ),
    );
    expect(currentMultiReviewSettings.autoFix).toBe(true);
  });

  test("Multi Review launches carry the saved auto-PR default and a one-launch override", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentWorkspaceReady = true;
    currentMultiReviewSettings = { autoPr: true };
    renderInAppCommandScope(<ActionBar />);
    await openConfiguredMultiReview();
    const checkbox = screen.getByRole("checkbox", { name: "Auto-PR after fix or clean review" });
    expect(checkbox.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: "Start 2-model review" }));
    await waitFor(() =>
      expect(launchMultiReviewMock).toHaveBeenCalledWith(
        expect.objectContaining({ autoPr: false }),
      ),
    );
    expect(currentMultiReviewSettings.autoPr).toBe(true);
  });

  test("opens Multi Review settings on mobile long press without launching defaults", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentWorkspaceReady = true;
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const multiReviewButton = screen.getByRole("button", { name: "Multi Review" });
    fireEvent.pointerDown(multiReviewButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    fireEvent.pointerUp(multiReviewButton, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });

    await waitFor(
      () => {
        expect(screen.getByRole("dialog", { name: "Configure Multi Review" })).toBeTruthy();
      },
      { timeout: 10_000 },
    );
    expect(launchMultiReviewMock).not.toHaveBeenCalled();

    // Consume the click synthesized by mobile browsers after the gesture.
    fireEvent.click(multiReviewButton);
    expect(launchMultiReviewMock).not.toHaveBeenCalled();
  }, 20_000);

  test("suppresses a second toolbar click while Multi Review launch is in flight", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentWorkspaceReady = true;
    let resolveLaunch!: (result: MultiReviewActionResult) => void;
    launchMultiReviewMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLaunch = resolve;
        }),
    );
    renderInAppCommandScope(<ActionBar />);

    const multiReviewButton = screen.getByRole("button", { name: "Multi Review" });
    fireEvent.click(multiReviewButton);
    await waitFor(() => expect(launchMultiReviewMock).toHaveBeenCalledTimes(1));
    expect((multiReviewButton as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(multiReviewButton);
    expect(launchMultiReviewMock).toHaveBeenCalledTimes(1);

    resolveLaunch(launched());
    await waitFor(() =>
      expect(installMultiReviewWorkflowMock).toHaveBeenCalledWith(startedMultiReview),
    );
  });

  test("falls back from an absent environment and global workflow default to Claude", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: undefined },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentDefaultAgent = undefined;
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ agent: "claude", title: "PR" }),
      ),
    );
  });
});

describe("ActionBar configured action defaults", () => {
  test("launches with a repository action default", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentActionDefaults = {
      review: { platform: "opencode", model: "global-review" },
    };
    currentRepositoryConfig = {
      "project-1": {
        prBaseBranch: "main",
        agentSettings: {
          actionDefaults: {
            review: { platform: "claude", model: "repo-review", reasoningEffort: "high" },
          },
        },
      },
    };

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Code review" }));

    expect(createTabMock).toHaveBeenLastCalledWith(
      "claude",
      expect.objectContaining({
        displayTitle: "Review",
        initialAgentModel: "repo-review",
        initialReasoningEffort: "high",
      }),
    );
  });

  test("launches a one-click review with the configured Review default", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    // The app default agent is Codex; the Review default names Claude, so the
    // whole decision — platform, model and reasoning — must come from it.
    currentActionDefaults = {
      review: { platform: "claude", model: "opus[1m]", reasoningEffort: "max" },
    };

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Code review" }));

    // The tab owns the model for every follow-up turn, so passing it only to
    // the queued message would confine the configured default to the first one.
    expect(createTabMock).toHaveBeenLastCalledWith(
      "claude",
      expect.objectContaining({
        displayTitle: "Review",
        initialAgentModel: "opus[1m]",
        initialReasoningEffort: "max",
      }),
    );
    await waitFor(() =>
      expect(enqueuePromptQueueMessageMock).toHaveBeenCalledWith(
        expect.stringMatching(/^claude\u0000env-env-1:tab-/),
        "env-1",
        expect.objectContaining({ model: "opus[1m]", effort: "max" }),
      ),
    );
  });

  test("keeps a plain review click aligned with the configured Review default", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      // The environment's generic tab default is Codex, but the action-specific
      // Review default is the value shown by the right-click selector.
      agentSettings: { defaultAgent: "codex" },
    };
    currentActionDefaults = {
      review: { platform: "claude", model: "opus[1m]", reasoningEffort: "max" },
    };

    renderInAppCommandScope(<ActionBar />);
    const reviewButton = screen.getByRole("button", { name: "Code review" });
    fireEvent.contextMenu(reviewButton);

    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Configure code review" })).toBeTruthy(),
    );
    const picker = screen.getByRole("combobox", { name: "Agent, model and reasoning" });
    expect(picker.textContent).toContain("Opus");
    expect(picker.textContent).toContain("Max");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(reviewButton);

    // A plain click must launch exactly the same platform, model and effort as
    // the populated right-click selector.
    expect(createTabMock).toHaveBeenLastCalledWith(
      "claude",
      expect.objectContaining({
        displayTitle: "Review",
        initialAgentModel: "opus[1m]",
        initialReasoningEffort: "max",
      }),
    );
  });

  test("applies a default whose platform matches the environment's own agent", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      agentSettings: { defaultAgent: "claude" },
    };
    currentActionDefaults = {
      pr: { platform: "claude", model: "haiku", reasoningEffort: "low" },
    };

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));

    // Same platform, so nothing is being retargeted and the configured model
    // and reasoning level still apply.
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agent: "claude",
          title: "PR",
          modelId: "haiku",
          reasoningId: "low",
        }),
      ),
    );
  });

  test("ignores a Review default whose platform is no longer enabled", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentEnabledAgentPlatforms = ["codex"];
    currentActionDefaults = {
      review: { platform: "claude", model: "opus[1m]", reasoningEffort: "max" },
    };

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Code review" }));

    expect(createTabMock).toHaveBeenLastCalledWith(
      "codex",
      expect.objectContaining({ displayTitle: "Review" }),
    );
    // Claude's model must not be carried onto Codex; the configured Codex
    // defaults are what the launch falls back to.
    await waitFor(() =>
      expect(enqueuePromptQueueMessageMock).toHaveBeenCalledWith(
        expect.stringMatching(/^codex\u0000env-env-1:tab-/),
        "env-1",
        expect.objectContaining({
          model: "codex-default-model",
          reasoningEffort: "medium",
        }),
      ),
    );
  });

  test("keeps the dialog aligned with the click when the Review default is disabled", async () => {
    // Both surfaces read one resolver, so dropping an entry whose platform the
    // user has turned off has to drop it for the dialog as well. A dialog that
    // still opened on Claude here would offer a run the click cannot launch.
    currentEnvironment = {
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentEnabledAgentPlatforms = ["codex"];
    currentActionDefaults = {
      review: { platform: "claude", model: "opus[1m]", reasoningEffort: "max" },
    };

    renderInAppCommandScope(<ActionBar />);
    const reviewButton = screen.getByRole("button", { name: "Code review" });
    fireEvent.contextMenu(reviewButton);

    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Configure code review" })).toBeTruthy(),
    );
    const picker = screen.getByRole("combobox", { name: "Agent, model and reasoning" });
    // `gpt-6.1-sol` is the Codex catalogue's own model, so seeing it here is what
    // says the dialog moved off Claude rather than keeping Claude's entry.
    expect(picker.textContent).toContain("GPT-6.1-Sol");
    expect(picker.textContent).not.toContain("Opus");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(reviewButton);

    expect(createTabMock).toHaveBeenLastCalledWith(
      "codex",
      expect.objectContaining({ displayTitle: "Review" }),
    );
    expect(createTabMock.mock.calls.at(-1)?.[1]).not.toHaveProperty("initialAgentModel");
  });

  test("applies the configured PR default to a plain Create PR click", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "codex" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentActionDefaults = {
      pr: { platform: "claude", model: "haiku", reasoningEffort: "low" },
    };

    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Create PR" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agent: "claude",
          title: "PR",
          modelId: "haiku",
          reasoningId: "low",
        }),
      ),
    );
  });

  test("applies the configured Resolve and Push defaults", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "codex" },
      prState: "open",
      hasMergeConflicts: true,
    };
    currentActionDefaults = {
      resolve: { platform: "claude", model: "sonnet" },
      push: { platform: "opencode", model: "openai/gpt-push", reasoningEffort: "high" },
    };
    currentClaudeFastMode = false;
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(resolveOption());

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agent: "claude",
          title: "Resolve",
          modelId: "sonnet",
          fastMode: false,
        }),
      ),
    );

    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "codex" },
      prState: "open",
      hasMergeConflicts: false,
    };
    currentChanges = [{ path: "src/example.ts" }];
    view.rerender(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Push changes" }));

    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agent: "opencode",
          title: "Git Push",
          modelId: "openai/gpt-push",
          reasoningId: "high",
        }),
      ),
    );
  });

  test("keeps a context-menu agent choice ahead of the Push default", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: false,
    };
    currentChanges = [{ path: "src/example.ts" }];
    currentActionDefaults = {
      push: { platform: "opencode", model: "openai/gpt-push" },
    };
    currentClaudeFastMode = true;

    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Push changes" }));
    fireEvent.click(screen.getByText("Push with Claude"));

    // The menu picks a platform, so OpenCode's model cannot travel with it.
    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
    expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ agent: "claude", title: "Git Push", fastMode: true }),
    );
    expect(launchNativeAgentJobMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("modelId");
  });

  test("keeps a plain Create PR click aligned with the configured PR default", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      // The generic environment default must not displace the action-specific
      // value shown in the right-click dialog.
      agentSettings: { defaultAgent: "codex" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentActionDefaults = {
      pr: { platform: "claude", model: "sonnet", reasoningEffort: "high" },
    };

    renderInAppCommandScope(<ActionBar />);
    const createPrButton = screen.getByRole("button", { name: "Create PR" });
    fireEvent.contextMenu(createPrButton);

    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Configure pull request" })).toBeTruthy(),
    );
    const picker = screen.getByRole("combobox", { name: "Agent, model and reasoning" });
    expect(picker.textContent).toContain("Sonnet");
    expect(picker.textContent).toContain("High");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(createPrButton);
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agent: "claude",
          title: "PR",
          modelId: "sonnet",
          reasoningId: "high",
        }),
      ),
    );
  });

  test("opens the Code review dialog on the configured Review default", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "codex" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentActionDefaults = {
      review: { platform: "claude", model: "sonnet", reasoningEffort: "high" },
    };

    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Code review" }));

    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Configure code review" })).toBeTruthy(),
    );
    const picker = screen.getByRole("combobox", { name: "Agent, model and reasoning" });
    expect(picker.textContent).toContain("Sonnet");
    expect(picker.textContent).toContain("High");
  });

  test("keeps a plain Resolve click aligned with the configured Resolve default", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      agentSettings: { defaultAgent: "codex" },
      prState: "open",
      hasMergeConflicts: true,
    };
    currentActionDefaults = {
      resolve: { platform: "claude", model: "sonnet", reasoningEffort: "high" },
    };

    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(mergePrButton());

    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Configure conflict resolution" })).toBeTruthy(),
    );
    const picker = screen.getByRole("combobox", { name: "Agent, model and reasoning" });
    expect(picker.textContent).toContain("Sonnet");
    expect(picker.textContent).toContain("High");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(resolveOption());
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agent: "claude",
          title: "Resolve",
          modelId: "sonnet",
          reasoningId: "high",
        }),
      ),
    );
  });

  /**
   * An action left on "App default" has no entry to resolve, so the dialog has
   * to keep falling back to the environment's own agent. Only a configured
   * entry outranks it — without this the fallback could silently jump to the
   * application-level default agent instead.
   */
  test("falls back to the environment's agent when the action has no default", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      // The app default agent is Codex, so an unchanged fallback is observable.
      agentSettings: { defaultAgent: "claude" },
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
    };
    currentActionDefaults = {};

    renderInAppCommandScope(<ActionBar />);
    fireEvent.contextMenu(screen.getByRole("button", { name: "Code review" }));

    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Configure code review" })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start review" }));

    await waitFor(() =>
      expect(createTabMock).toHaveBeenLastCalledWith(
        "claude",
        expect.objectContaining({ displayTitle: "Review" }),
      ),
    );
  });
});

describe("ActionBar pull request actions", () => {
  test.each([
    {
      name: "running",
      summary: { passed: 2, total: 4, pending: 2 },
      label: "2 of 4 CI checks passed; 2 still running",
      colorClass: "text-amber-700",
      state: "running",
    },
    {
      name: "passed",
      summary: { passed: 4, total: 4, pending: 0 },
      label: "4 of 4 CI checks passed; all checks complete",
      colorClass: "text-success",
      state: "passed",
    },
    {
      name: "failed",
      summary: { passed: 3, total: 4, pending: 0 },
      label: "3 of 4 CI checks passed; 1 failed; all checks complete",
      colorClass: "text-failure",
      state: "failed",
    },
  ])("shows $name CI checks inside the View PR action", ({ summary, label, colorClass, state }) => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    currentCheckSummary = summary;
    renderInAppCommandScope(<ActionBar />);

    const status = screen.getByRole("status");
    const viewPrButton = screen.getByRole("button", { name: "View PR" });
    const visualStatus = viewPrButton.querySelector<HTMLElement>('[data-pr-check-status="visual"]');

    expect(status.textContent).toBe(label);
    expect(status.dataset.state).toBe(state);
    expect(viewPrButton.contains(status)).toBe(false);
    expect(visualStatus?.textContent).toContain(`(${summary.passed}/${summary.total})`);
    expect(visualStatus?.classList.contains(colorClass)).toBe(true);
    expect(visualStatus?.dataset.state).toBe(state);
    expect(visualStatus?.querySelector(`[data-status-icon="${state}"]`)).toBeTruthy();
  });

  test("announces when the final pending check completes unsuccessfully", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    currentCheckSummary = { passed: 3, total: 4, pending: 1 };
    const view = renderInAppCommandScope(<ActionBar />);
    const runningText = screen.getByRole("status").textContent;

    currentCheckSummary = { passed: 3, total: 4, pending: 0 };
    view.rerender(<ActionBar />);

    const completed = screen.getByRole("status");
    expect(completed.textContent).toBe("3 of 4 CI checks passed; 1 failed; all checks complete");
    expect(completed.textContent).not.toBe(runningText);
  });

  test("keeps the running state while a known failure and other checks remain", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    currentCheckSummary = { passed: 1, total: 4, pending: 2 };
    renderInAppCommandScope(<ActionBar />);

    const status = screen.getByRole("status");
    expect(status.textContent).toBe("1 of 4 CI checks passed; 1 failed; 2 still running");
    expect(status.dataset.state).toBe("running");
    const visualStatus = document.querySelector<HTMLElement>('[data-pr-check-status="visual"]');
    expect(visualStatus?.classList.contains("text-amber-700")).toBe(true);
    expect(visualStatus?.querySelector('[data-status-icon="running"]')).toBeTruthy();
  });

  test("uses compact CI indicator styling in grid presentation", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    currentCheckSummary = { passed: 2, total: 4, pending: 2 };
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const viewPrButton = screen.getByRole("button", { name: "View PR" });
    const visualStatus = viewPrButton.querySelector<HTMLElement>('[data-pr-check-status="visual"]');
    expect(visualStatus?.classList.contains("text-xs")).toBe(true);
    expect(visualStatus?.classList.contains("text-amber-700")).toBe(true);
  });

  test("renders live monitor-store updates through the real pull request hook", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    appCommandStore(realStoresSnapshot.environmentStore).setState({
      environments: [currentEnvironment],
      isLoading: false,
      error: null,
    });
    appCommandStore(prMonitorStore).setState({
      states: new Map([
        [
          currentEnvironment.id,
          {
            environmentId: currentEnvironment.id,
            mode: "normal",
            checkInProgress: false,
            checkSummary: { passed: 2, total: 4, pending: 2 },
            consecutiveErrors: 0,
            lastCheckAt: null,
            prUrl: currentEnvironment.prUrl,
            prState: "open",
            hasMergeConflicts: false,
          },
        ],
      ]),
    });
    currentUseRealPullRequest = true;
    renderInAppCommandScope(<ActionBar />);

    expect(screen.getByRole("status").textContent).toBe("2 of 4 CI checks passed; 2 still running");

    act(() => {
      appCommandStore(prMonitorStore)
        .getState()
        .applyEvent({
          environmentId: currentEnvironment.id,
          state: {
            ...appCommandStore(prMonitorStore).getState().states.get(currentEnvironment.id)!,
            checkSummary: { passed: 4, total: 4, pending: 0 },
          },
        });
    });

    expect(screen.getByRole("status").textContent).toBe(
      "4 of 4 CI checks passed; all checks complete",
    );

    act(() => {
      appCommandStore(prMonitorStore)
        .getState()
        .applyEvent({
          environmentId: currentEnvironment.id,
          state: {
            ...appCommandStore(prMonitorStore).getState().states.get(currentEnvironment.id)!,
            checkSummary: null,
          },
        });
    });

    expect(screen.queryByRole("status") === null).toBe(true);
  });

  test("marks the View PR action while the monitor mirror is stale, and clears it when current", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    appCommandStore(realStoresSnapshot.environmentStore).setState({
      environments: [currentEnvironment],
      isLoading: false,
      error: null,
    });
    appCommandStore(prMonitorStore).setState({
      syncStatus: "current",
      states: new Map([
        [
          currentEnvironment.id,
          {
            environmentId: currentEnvironment.id,
            mode: "normal",
            checkInProgress: false,
            checkSummary: null,
            consecutiveErrors: 0,
            lastCheckAt: null,
            lastSuccessfulCheckAt: "2026-10-25T10:00:00.000Z",
            prUrl: currentEnvironment.prUrl,
            prState: "open",
            hasMergeConflicts: false,
          },
        ],
      ]),
    });
    currentUseRealPullRequest = true;
    try {
      renderInAppCommandScope(<ActionBar />);
      const viewPrButton = screen.getByRole("button", { name: "View PR" });
      expect(viewPrButton.querySelector("[data-freshness]") === null).toBe(true);

      act(() => appCommandStore(prMonitorStore).getState().setSyncStatus("stale"));
      expect(viewPrButton.querySelector('[data-freshness="stale"]')).toBeTruthy();
      // The icon is visual only: the button's name is unchanged.
      expect(screen.getByRole("button", { name: "View PR" })).toBe(viewPrButton);

      act(() => appCommandStore(prMonitorStore).getState().setSyncStatus("degraded"));
      expect(viewPrButton.querySelector('[data-freshness="degraded"]')).toBeTruthy();

      act(() => appCommandStore(prMonitorStore).getState().setSyncStatus("current"));
      expect(viewPrButton.querySelector("[data-freshness]") === null).toBe(true);
    } finally {
      appCommandStore(prMonitorStore).setState({ syncStatus: "idle", states: new Map() });
    }
  });

  test.each([
    ["current", null],
    [
      "stale",
      "The last refresh of pull request status failed, so this shows the last state received. Retrying.",
    ],
    [
      "degraded",
      "Refreshing pull request status keeps failing, so this shows the last state received. It recovers on reconnect or the next check.",
    ],
  ] as const)(
    "shows the last successful observation and %s freshness in the View PR tooltip",
    async (syncStatus, detail) => {
      currentEnvironment = { ...selectedEnvironment, prState: "open" };
      appCommandStore(realStoresSnapshot.environmentStore).setState({
        environments: [currentEnvironment],
        isLoading: false,
        error: null,
      });
      const observedAt = "2026-10-25T10:07:00.000Z";
      appCommandStore(prMonitorStore).setState({
        syncStatus,
        states: new Map([
          [
            currentEnvironment.id,
            {
              environmentId: currentEnvironment.id,
              mode: "normal",
              checkInProgress: false,
              checkSummary: null,
              consecutiveErrors: 0,
              lastCheckAt: "2026-10-25T11:00:00.000Z",
              lastSuccessfulCheckAt: observedAt,
              prUrl: currentEnvironment.prUrl,
              prState: "open",
              hasMergeConflicts: false,
            },
          ],
        ]),
      });
      currentUseRealPullRequest = true;
      try {
        await withTooltipClocks(async ({ open }) => {
          renderInAppCommandScope(<ActionBar />);
          fireEvent.mouseEnter(screen.getByRole("button", { name: "View PR" }));
          await fireTooltipTimer(open);
          const formatted = new Date(observedAt).toLocaleString([], {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          });
          expect(screen.getByText(`Last successful check: ${formatted}`)).toBeTruthy();
          expect(screen.getByText("Open PR in the sidebar (⌘-click opens GitHub)")).toBeTruthy();
          if (detail) expect(screen.getByText(detail)).toBeTruthy();
          else expect(screen.queryByText(/shows the last state received/) === null).toBe(true);
          expect(screen.queryByText(observedAt) === null).toBe(true);
        });
      } finally {
        appCommandStore(prMonitorStore).setState({ syncStatus: "idle", states: new Map() });
      }
    },
  );

  test("does not show a CI indicator before GitHub reports checks", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    currentCheckSummary = { passed: 0, total: 0, pending: 0 };
    renderInAppCommandScope(<ActionBar />);

    expect(screen.queryByRole("status") === null).toBe(true);
  });

  test.each(["merged", "closed"] as const)(
    "does not show a CI indicator for a %s pull request",
    (prState) => {
      currentEnvironment = { ...selectedEnvironment, prState };
      currentCheckSummary = { passed: 4, total: 4, pending: 0 };
      renderInAppCommandScope(<ActionBar />);

      expect(screen.queryByRole("status") === null).toBe(true);
    },
  );

  test("hides Push changes for every terminal pull request state", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "merged" };
    const view = renderInAppCommandScope(<ActionBar />);

    expect(screen.queryByRole("button", { name: "Push changes" }) === null).toBe(true);

    currentEnvironment = { ...selectedEnvironment, prState: "closed" };
    view.rerender(<ActionBar />);

    expect(screen.queryByRole("button", { name: "Push changes" }) === null).toBe(true);
  });

  test("rehydrates an in-progress merge from the environment lifecycle marker", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      lifecycleOperation: "merging",
    };
    renderInAppCommandScope(<ActionBar />);

    const mergeButton = screen.getByRole("button", { name: "Merging..." });
    expect((mergeButton as HTMLButtonElement).disabled).toBe(true);
    expect(mergeButton.querySelector(".animate-spin")).toBeTruthy();
  });

  test("rehydrates an in-progress deletion by disabling cleanup", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "merged",
      lifecycleOperation: "deleting",
      deletionRequestedAt: "2026-01-02T00:00:00.000Z",
    };
    renderInAppCommandScope(<ActionBar />);

    const cleanupButton = screen.getByRole("button", { name: "Clean up" }) as HTMLButtonElement;
    expect(cleanupButton.disabled).toBe(true);
    fireEvent.click(cleanupButton);
    expect(screen.queryByRole("button", { name: "Delete environment" }) === null).toBe(true);
  });

  test("opens an active pull request in the browser", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    currentCheckSummary = { passed: 3, total: 4, pending: 1 };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "View PR" }));

    expect(viewPRMock).toHaveBeenCalledTimes(1);
  });

  test("keeps Merge PR clickable with a spinner while GitHub computes mergeability", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar />);

    const merge = mergePrButton();
    expect(merge.disabled).toBe(false);
    expect(merge.getAttribute("data-mergeability")).toBe("checking");
    expect(merge.getAttribute("aria-description")).toBe("Checking mergeability");
    expect(merge.className).toContain("bg-green-600");
    expect(merge.querySelector('[data-testid="merge-pr-checking"]')).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resolve" }) === null).toBe(true);

    fireEvent.click(merge);
    const options = within(mergeOptions()!);
    // Merging needs GitHub's answer; resolving and auto-merge do not.
    expect((options.getByRole("button", { name: "Merge PR" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (options.getByRole("button", { name: "Merge & Cleanup" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(options.getAllByText(/Available once GitHub finishes checking/)).toHaveLength(2);
    expect((options.getByRole("button", { name: "Resolve" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(
      (options.getByRole("button", { name: "Auto-merge & Cleanup" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
    expect(mergeEnvironmentPrMock).not.toHaveBeenCalled();
  });

  test("turns Merge PR red for conflicts and offers Resolve instead of merging", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    launchNativeAgentJobMock.mockResolvedValueOnce({
      jobId: "resolve-job",
      environmentId: "env-1",
      tabId: "agent-job-resolve",
      agent: "codex",
      logicalSessionKey: "env-env-1:agent-job-resolve",
      status: "accepted",
      completionActionArmed: true,
    });
    renderInAppCommandScope(<ActionBar />);

    const merge = mergePrButton();
    expect(merge.textContent).toBe("Merge PR");
    expect(merge.getAttribute("data-mergeability")).toBe("conflicts");
    expect(merge.getAttribute("aria-description")).toBe("Merge conflicts to resolve");
    expect(merge.className).toContain("bg-destructive");
    expect(merge.className).not.toContain("bg-green-600");

    fireEvent.click(merge);
    const options = within(mergeOptions()!);
    expect((options.getByRole("button", { name: "Merge PR" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(options.getAllByText("Resolve the merge conflicts before merging.")).toHaveLength(2);
    expect(options.getByRole("button", { name: "Auto-merge & Cleanup" })).toBeTruthy();

    fireEvent.click(options.getByRole("button", { name: "Resolve" }));
    expect(mergeOptions() === null).toBe(true);
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Resolve" }),
      ),
    );
  });

  test("a mergeable PR's options allow merging but not resolving", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: false,
    };
    renderInAppCommandScope(<ActionBar />);

    const merge = mergePrButton();
    expect(merge.getAttribute("data-mergeability")).toBe("mergeable");
    expect(merge.className).toContain("bg-green-600");
    expect(merge.querySelector('[data-testid="merge-pr-checking"]') === null).toBe(true);

    fireEvent.click(merge);
    const options = within(mergeOptions()!);
    expect((options.getByRole("button", { name: "Merge PR" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect((options.getByRole("button", { name: "Resolve" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(options.getByText("GitHub reports no merge conflicts to resolve.")).toBeTruthy();
    expect(options.queryByRole("button", { name: "Choose agent…" }) === null).toBe(true);
  });

  test("Choose agent… opens the Resolve configuration from the merge options", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(mergePrButton());
    fireEvent.click(within(mergeOptions()!).getByRole("button", { name: "Choose agent…" }));
    expect(mergeOptions() === null).toBe(true);
    expect(screen.getByRole("dialog", { name: "Configure conflict resolution" })).toBeTruthy();
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
  });

  test("Auto-merge & Cleanup arms auto-merge with cleanup from the merge options", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(mergePrButton());
    await act(async () => {
      fireEvent.click(
        within(mergeOptions()!).getByRole("button", { name: "Auto-merge & Cleanup" }),
      );
    });
    expect(mergeOptions() === null).toBe(true);
    await waitFor(() =>
      expect(setEnvironmentAutoMergeMock).toHaveBeenCalledWith(
        "env-1",
        true,
        true,
        mainDestination,
      ),
    );
    expect(mergeEnvironmentPrMock).not.toHaveBeenCalled();
  });

  test("an armed Auto-merge & Cleanup is shown as already on", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: false,
      autoMerge: true,
      autoMergeCleanup: true,
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(mergePrButton());
    const options = within(mergeOptions()!);
    expect(
      (options.getByRole("button", { name: "Auto-merge & Cleanup" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(options.getByText(/^Already on:/)).toBeTruthy();
  });

  test("a rejected Auto-merge & Cleanup save reports the error without a success toast", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open", hasMergeConflicts: false };
    setEnvironmentAutoMergeMock.mockImplementationOnce(async () => {
      throw new Error("backend unavailable");
    });
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(mergePrButton());
    await act(async () => {
      fireEvent.click(
        within(mergeOptions()!).getByRole("button", { name: "Auto-merge & Cleanup" }),
      );
    });
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("Could not turn on auto-merge", {
        description: "backend unavailable",
      }),
    );
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(toastWarningMock).not.toHaveBeenCalled();
  });

  test("a backend that drops the cleanup choice gets no success toast", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open", hasMergeConflicts: false };
    setEnvironmentAutoMergeMock.mockImplementationOnce(async () => ({
      ...currentEnvironment,
      autoMerge: true,
      autoMergeCleanup: false,
    }));
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(mergePrButton());
    await act(async () => {
      fireEvent.click(
        within(mergeOptions()!).getByRole("button", { name: "Auto-merge & Cleanup" }),
      );
    });
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("Auto-merge options were not saved"),
    );
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(toastWarningMock).not.toHaveBeenCalled();
  });

  test("an armed Auto-merge & Cleanup that waits on someone to act warns instead of confirming", async () => {
    // GitHub reports the PR cannot merge yet (a draft), on a confirmed reading.
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: false,
      prMergeability: "unavailable",
    };
    appCommandStore(prMonitorStore).setState({
      syncStatus: "current",
      states: new Map([
        [
          currentEnvironment.id,
          {
            environmentId: currentEnvironment.id,
            mode: "normal",
            checkInProgress: false,
            checkSummary: { passed: 3, total: 3, pending: 0 },
            consecutiveErrors: 0,
            lastCheckAt: "2026-01-01T00:00:00.000Z",
            lastSuccessfulCheckAt: "2026-01-01T00:00:00.000Z",
            prUrl: currentEnvironment.prUrl,
            prState: "open",
            hasMergeConflicts: false,
          } as never,
        ],
      ]),
    });
    setEnvironmentAutoMergeMock.mockImplementationOnce(async () => ({
      ...currentEnvironment,
      autoMerge: true,
      autoMergeCleanup: true,
    }));
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(mergePrButton());
    const options = within(mergeOptions()!);
    expect(options.getByRole("note").textContent).toBe(
      "Auto-merge will wait: The pull request is a draft.",
    );
    await act(async () => {
      fireEvent.click(options.getByRole("button", { name: "Auto-merge & Cleanup" }));
    });
    await waitFor(() =>
      expect(toastWarningMock).toHaveBeenCalledWith("Auto-merge & Cleanup is on", {
        description: "Waiting: The pull request is a draft.",
        id: "auto-merge-cleanup-env-1",
      }),
    );
    expect(toastSuccessMock).not.toHaveBeenCalled();
  });

  test("a stopped environment's Merge PR opens the options with merging and Resolve disabled", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: true,
      status: "stopped",
    };
    renderInAppCommandScope(<ActionBar />);

    const merge = mergePrButton();
    expect(merge.disabled).toBe(false);
    fireEvent.click(merge);
    const options = within(mergeOptions()!);
    for (const name of ["Merge PR", "Merge & Cleanup", "Resolve"]) {
      expect((options.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    expect(options.getAllByText("The container must be running to merge.")).toHaveLength(2);
    expect(options.getByText("The container must be running to resolve conflicts.")).toBeTruthy();
    expect(
      (options.getByRole("button", { name: "Auto-merge & Cleanup" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  // The merge options close themselves when an option starts something else;
  // a merge failure shown before must not come back when they are reopened.
  for (const option of ["Resolve", "Choose agent…", "Auto-merge & Cleanup"] as const) {
    test(`closing the merge options through ${option} clears an earlier merge error`, async () => {
      currentEnvironment = { ...selectedEnvironment, prState: "open", hasMergeConflicts: false };
      mergeEnvironmentPrMock.mockRejectedValueOnce(new Error("merge failed"));
      const view = renderInAppCommandScope(<ActionBar />);

      confirmMerge();
      await waitFor(() => findErrorAlert("Failed to merge PR:"));

      if (option !== "Auto-merge & Cleanup") {
        // Resolve and its agent picker are offered once GitHub reports conflicts.
        currentEnvironment = { ...currentEnvironment, hasMergeConflicts: true };
        view.rerender(<ActionBar />);
      }
      await act(async () => {
        fireEvent.click(within(mergeOptions()!).getByRole("button", { name: option }));
      });
      expect(mergeOptions() === null).toBe(true);
      // Close whatever the option opened, then reopen the merge options.
      if (option === "Choose agent…") {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      }
      await waitFor(() => expect(mergeOptions() === null).toBe(true));
      fireEvent.click(mergePrButton());
      expect(mergeOptions() !== null).toBe(true);
      expect(
        screen.queryByText(
          (_content, element) => element?.textContent?.startsWith("Failed to merge PR:") ?? false,
        ) === null,
      ).toBe(true);
    });
  }

  test("opens the Resolve modal from a right-click while mergeability is pending", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: null,
    };
    launchNativeAgentJobMock.mockResolvedValueOnce({
      jobId: "resolve-job",
      environmentId: "env-1",
      tabId: "agent-job-resolve",
      agent: "codex",
      logicalSessionKey: "env-env-1:agent-job-resolve",
      status: "accepted",
      completionActionArmed: true,
    });
    renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    expect(screen.getByRole("dialog", { name: "Configure conflict resolution" })).toBeTruthy();
    expect(screen.queryByRole("alert") === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Resolve conflicts" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Resolve",
          completionAction: "refresh-pr-after-agent-completion",
        }),
      ),
    );
    await waitFor(() => expect(requestPaneTabActivationMock).toHaveBeenCalled());
    expect(toastWarningMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  test("opens the Resolve modal after a long press while mergeability is pending", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: null,
    };
    renderInAppCommandScope(<ActionBar presentation="grid" />);

    const checking = mergePrButton();
    fireEvent.pointerDown(checking, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    fireEvent.pointerUp(checking, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });

    expect(
      await screen.findByRole("dialog", { name: "Configure conflict resolution" }),
    ).toBeTruthy();
    fireEvent.click(checking);
    expect(mergeOptions() === null).toBe(true);
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
  }, 20_000);

  test("suppresses a pending long press's trailing click after the PR proves mergeable", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: null,
    };
    const view = renderInAppCommandScope(<ActionBar presentation="grid" />);

    const checking = mergePrButton();
    fireEvent.pointerDown(checking, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });
    await screen.findByRole("dialog", { name: "Configure conflict resolution" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    currentEnvironment = { ...currentEnvironment, hasMergeConflicts: false };
    view.rerender(<ActionBar presentation="grid" />);
    const merge = screen.getByRole("button", { name: "Merge PR" });
    fireEvent.pointerUp(merge, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 24,
      clientY: 24,
    });
    fireEvent.click(merge);

    expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
    expect(mergeEnvironmentPrMock).not.toHaveBeenCalled();
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();

    // Only the synthesized click is consumed; a later deliberate click works.
    fireEvent.click(merge);
    expect(screen.getByTestId("alert-dialog-content")).toBeTruthy();
  });

  test("blocks a Resolve opened during the mergeability check once the PR proves clean", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      hasMergeConflicts: null,
    };
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.contextMenu(mergePrButton());
    currentEnvironment = { ...currentEnvironment, hasMergeConflicts: false };
    view.rerender(<ActionBar />);

    expect(screen.getByRole("alert").textContent).toContain("no longer has merge conflicts");
    expect(
      (screen.getByRole("button", { name: "Resolve conflicts" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("presents a closed pull request and cleanup explanation without merged-branch wording", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "closed" };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "PR closed" }));
    expect(viewPRMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Merge PR" }) === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    expect(screen.getByText(/The PR has been closed/)).toBeTruthy();
    expect(screen.queryByText(/remote branch will also be deleted/) === null).toBe(true);
  });
});

describe("ActionBar run commands", () => {
  test("loads, validates, and launches container run commands", async () => {
    currentWorkspaceReady = true;
    readContainerFileMock.mockResolvedValueOnce({
      content: JSON.stringify({ run: ["bun run dev", 42, " ", "bun test"] }),
    });

    renderInAppCommandScope(<ActionBar />);

    await waitFor(() =>
      expect(readContainerFileMock).toHaveBeenCalledWith("container-1", "orkestrator-ai.json"),
    );
    const runButton = screen.getByRole("button", { name: "Run commands" });
    await waitFor(() => expect(runButton.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(runButton);

    await waitFor(() =>
      expect(launchTerminalJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env-1",
          tabType: "plain",
          data: "bun run dev && bun test\n",
          title: "Run commands",
        }),
      ),
    );
  });

  test("re-scans run commands when the environment's agent finishes working", async () => {
    currentWorkspaceReady = true;
    currentEnvironment = { ...selectedEnvironment, agentActivityState: "idle" };
    readContainerFileMock.mockResolvedValue({ content: "{}" });
    const { rerender } = renderInAppCommandScope(<ActionBar />);

    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(1));
    const runButton = screen.getByRole("button", { name: "Run commands" });
    expect(runButton.getAttribute("aria-disabled")).toBe("true");

    // The run-script agent starts; nothing is re-read while it works.
    currentEnvironment = { ...currentEnvironment, agentActivityState: "working" };
    rerender(<ActionBar />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(readContainerFileMock).toHaveBeenCalledTimes(1);

    // The agent writes orkestrator-ai.json and goes idle.
    readContainerFileMock.mockResolvedValue({ content: '{"run":["bun run dev"]}' });
    currentEnvironment = { ...currentEnvironment, agentActivityState: "idle" };
    rerender(<ActionBar />);

    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(2));
    expect(readContainerFileMock).toHaveBeenLastCalledWith("container-1", "orkestrator-ai.json");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false"),
    );
  });

  test("re-scans run commands once per finished working period", async () => {
    currentWorkspaceReady = true;
    currentEnvironment = { ...selectedEnvironment, agentActivityState: "working" };
    readContainerFileMock.mockResolvedValue({ content: "{}" });
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(1));

    // Leaving "working" re-reads once; later non-working changes do not.
    currentEnvironment = { ...currentEnvironment, agentActivityState: "waiting" };
    rerender(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(2));

    currentEnvironment = { ...currentEnvironment, agentActivityState: "idle" };
    rerender(<ActionBar />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(readContainerFileMock).toHaveBeenCalledTimes(2);
  });

  test("re-scans when the run-script session finishes while another session keeps working", async () => {
    currentWorkspaceReady = true;
    currentEnvironment = { ...selectedEnvironment, agentActivityState: "working" };
    readContainerFileMock.mockResolvedValue({ content: "{}" });
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(1));

    fireEvent.contextMenu(screen.getByRole("button", { name: "Run commands" }));
    await screen.findByRole("dialog", { name: "Configure run script" });
    fireEvent.click(screen.getByRole("button", { name: "Create run script" }));
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ environmentId: "env-1", title: "Run script" }),
      ),
    );

    // The backend reports this session's completion while the sibling is still working.
    readContainerFileMock.mockResolvedValue({ content: '{"run":["bun run dev"]}' });
    currentEnvironment = {
      ...currentEnvironment,
      agentSessionCompletedAt: "2026-09-23T00:00:01.000Z",
    };
    rerender(<ActionBar />);

    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(2));
    expect(currentEnvironment.agentActivityState).toBe("working");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false"),
    );
  });

  test("re-scans local run commands after a native session completes", async () => {
    currentWorkspaceReady = true;
    currentEnvironment = {
      ...selectedEnvironment,
      environmentType: "local",
      containerId: null,
      status: "stopped",
      worktreePath: "/tmp/repo-worktree",
      agentActivityState: "working",
    };
    readLocalFileMock.mockResolvedValue({ content: "{}" });
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    await waitFor(() => expect(readLocalFileMock).toHaveBeenCalledTimes(1));

    readLocalFileMock.mockResolvedValue({ content: '{"run":["bun run dev"]}' });
    currentEnvironment = {
      ...currentEnvironment,
      agentSessionCompletedAt: "2026-09-23T00:00:01.000Z",
    };
    rerender(<ActionBar />);

    await waitFor(() => expect(readLocalFileMock).toHaveBeenCalledTimes(2));
    expect(readLocalFileMock).toHaveBeenLastCalledWith("/tmp/repo-worktree", "orkestrator-ai.json");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false"),
    );
  });

  test("keeps existing run commands enabled while a same-source rescan is pending", async () => {
    currentWorkspaceReady = true;
    currentEnvironment = { ...selectedEnvironment, agentActivityState: "working" };
    readContainerFileMock.mockResolvedValue({ content: '{"run":["bun test"]}' });
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    const runButton = screen.getByRole("button", { name: "Run commands" });
    await waitFor(() => expect(runButton.getAttribute("aria-disabled")).toBe("false"));

    let finishRead!: (result: { content: string }) => void;
    readContainerFileMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    currentEnvironment = {
      ...currentEnvironment,
      agentSessionCompletedAt: "2026-09-23T00:00:01.000Z",
    };
    rerender(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(2));
    expect(runButton.getAttribute("aria-disabled")).toBe("false");
    expect(runButton.querySelector(".animate-spin") === null).toBe(true);

    await act(async () => finishRead({ content: '{"run":["bun run dev"]}' }));
    expect(runButton.getAttribute("aria-disabled")).toBe("false");
  });

  test("keeps valid run commands after a failed or malformed quiet rescan", async () => {
    currentWorkspaceReady = true;
    currentEnvironment = { ...selectedEnvironment, agentActivityState: "working" };
    readContainerFileMock.mockResolvedValue({ content: '{"run":["bun test"]}' });
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    const runButton = screen.getByRole("button", { name: "Run commands" });
    await waitFor(() => expect(runButton.getAttribute("aria-disabled")).toBe("false"));

    readContainerFileMock.mockRejectedValueOnce(new Error("temporary read failure"));
    currentEnvironment = {
      ...currentEnvironment,
      agentSessionCompletedAt: "2026-09-23T00:00:01.000Z",
    };
    rerender(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.action-bar",
          event: "run-commands.read-failed",
        }),
      ),
    );
    expect(runButton.getAttribute("aria-disabled")).toBe("false");

    readContainerFileMock.mockResolvedValueOnce({ content: "{not-json" });
    currentEnvironment = {
      ...currentEnvironment,
      agentSessionCompletedAt: "2026-09-23T00:00:02.000Z",
    };
    rerender(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(3));
    await act(async () => {
      await Promise.resolve();
    });
    expect(runButton.getAttribute("aria-disabled")).toBe("false");

    fireEvent.click(runButton);
    await waitFor(() =>
      expect(launchTerminalJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ data: "bun test\n" }),
      ),
    );
  });

  test("does not rescan the new environment for the previous environment's completion", async () => {
    currentWorkspaceReady = true;
    currentEnvironment = { ...selectedEnvironment, agentActivityState: "working" };
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(1));

    currentSelectedEnvironmentId = "env-2";
    currentEnvironment = {
      ...selectedEnvironment,
      id: "env-2",
      name: "other-environment",
      containerId: "container-2",
      agentActivityState: "idle",
      agentSessionCompletedAt: "2026-09-23T00:00:01.000Z",
    };
    rerender(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(2));
    expect(readContainerFileMock).toHaveBeenLastCalledWith("container-2", "orkestrator-ai.json");
    await act(async () => {
      await Promise.resolve();
    });
    expect(readContainerFileMock).toHaveBeenCalledTimes(2);
  });

  test("loads a run script completed while its environment was inactive", async () => {
    currentWorkspaceReady = true;
    currentEnvironment = { ...selectedEnvironment, agentActivityState: "working" };
    readContainerFileMock.mockResolvedValue({ content: "{}" });
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(1));

    const firstEnvironment = currentEnvironment;
    currentSelectedEnvironmentId = "env-2";
    currentEnvironment = {
      ...selectedEnvironment,
      id: "env-2",
      name: "other-environment",
      containerId: "container-2",
      agentActivityState: "idle",
    };
    currentOtherEnvironments = [firstEnvironment];
    rerender(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(2));

    // The backend persisted the completion and the file changed off-screen.
    currentSelectedEnvironmentId = "env-1";
    currentEnvironment = {
      ...firstEnvironment,
      agentActivityState: "idle",
      agentSessionCompletedAt: "2026-09-23T00:00:01.000Z",
    };
    currentOtherEnvironments = [];
    readContainerFileMock.mockResolvedValue({ content: '{"run":["bun run dev"]}' });
    rerender(<ActionBar />);

    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(3));
    expect(readContainerFileMock).toHaveBeenLastCalledWith("container-1", "orkestrator-ai.json");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false"),
    );
  });

  test("loads local run commands from the worktree", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      environmentType: "local",
      containerId: null,
      status: "stopped",
      worktreePath: "/tmp/repo-worktree",
    };
    currentWorkspaceReady = true;
    readLocalFileMock.mockResolvedValueOnce({ content: '{"run":["bun run dev"]}' });

    renderInAppCommandScope(<ActionBar />);
    await waitFor(() =>
      expect(readLocalFileMock).toHaveBeenCalledWith("/tmp/repo-worktree", "orkestrator-ai.json"),
    );
    const runButton = screen.getByRole("button", { name: "Run commands" });
    await waitFor(() => expect(runButton.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(runButton);

    await waitFor(() =>
      expect(launchTerminalJobMock).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env-1",
          tabType: "plain",
          data: "bun run dev\n",
          title: "Run commands",
        }),
      ),
    );
  });

  test("reports a backend terminal launch failure", async () => {
    currentWorkspaceReady = true;
    // The component may re-read its configuration while mounting. Keep the
    // fixture stable for every read instead of racing a one-shot value against
    // whichever effect happens to arrive first.
    readContainerFileMock.mockResolvedValue({ content: '{"run":["bun test"]}' });
    launchTerminalJobMock.mockRejectedValueOnce(new Error("PTY unavailable"));
    renderInAppCommandScope(<ActionBar />);

    const runButton = screen.getByRole("button", { name: "Run commands" });
    await waitFor(() => expect(runButton.getAttribute("aria-disabled")).toBe("false"));
    fireEvent.click(runButton);

    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith("Could not run commands", {
        description: "PTY unavailable",
      }),
    );
  });

  test("keeps run disabled for malformed files, read failures, and setup scripts", async () => {
    currentWorkspaceReady = true;
    readContainerFileMock.mockResolvedValueOnce({ content: "{not-json" });
    const { rerender } = renderInAppCommandScope(<ActionBar />);

    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled")).toBe(
      "true",
    );

    currentEnvironment = { ...selectedEnvironment, containerId: "container-2" };
    currentSelectedEnvironmentId = currentEnvironment.id;
    readContainerFileMock.mockRejectedValueOnce(new Error("file unavailable"));
    rerender(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled")).toBe(
      "true",
    );

    currentEnvironment = { ...selectedEnvironment, containerId: "container-3" };
    currentSetupScriptsRunning = true;
    readContainerFileMock.mockResolvedValueOnce({ content: '{"run":["bun test"]}' });
    rerender(<ActionBar />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(readContainerFileMock).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Run commands" }));
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("keeps run disabled when a backend read unexpectedly returns no request", async () => {
    currentWorkspaceReady = true;
    readContainerFileMock.mockImplementationOnce(() => null as never);
    renderInAppCommandScope(<ActionBar />);

    await waitFor(() =>
      expect(readContainerFileMock).toHaveBeenCalledWith("container-1", "orkestrator-ai.json"),
    );
    expect(screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled")).toBe(
      "true",
    );
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("ignores a stale run-command response after the environment changes", async () => {
    currentWorkspaceReady = true;
    let resolveOld!: (value: { content: string }) => void;
    readContainerFileMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce({ content: '{"run":[]}' });

    const { rerender } = renderInAppCommandScope(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(1));

    currentEnvironment = {
      ...selectedEnvironment,
      id: "env-2",
      containerId: "container-2",
    };
    currentSelectedEnvironmentId = "env-2";
    rerender(<ActionBar />);
    await waitFor(() => expect(readContainerFileMock).toHaveBeenCalledTimes(2));

    resolveOld({ content: '{"run":["stale command"]}' });
    await Promise.resolve();
    await Promise.resolve();

    const runButton = screen.getByRole("button", { name: "Run commands" });
    expect(runButton.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(runButton);
    expect(createTabMock).not.toHaveBeenCalled();
  });
});

describe("ActionBar editor actions", () => {
  test("opens container and local environments in the preferred editor", async () => {
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));
    await waitFor(() => expect(openInEditorMock).toHaveBeenCalledWith("container-1", "vscode"));

    currentEnvironment = {
      ...selectedEnvironment,
      environmentType: "local",
      containerId: null,
      status: "stopped",
      worktreePath: "/tmp/repo-worktree",
    };
    rerender(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));
    await waitFor(() =>
      expect(openLocalInEditorMock).toHaveBeenCalledWith("/tmp/repo-worktree", "vscode"),
    );
  });

  test("shows and dismisses editor launch failures", async () => {
    openInEditorMock.mockRejectedValueOnce(new Error("editor CLI unavailable"));
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));
    expect(await screen.findByText("Failed to open editor")).toBeTruthy();
    expect(screen.getByText("editor CLI unavailable")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(screen.queryByText("Failed to open editor") === null).toBe(true);
  });

  test("uses the Cursor preference in the action and failure guidance", async () => {
    currentPreferredEditor = "cursor";
    openInEditorMock.mockRejectedValueOnce(new Error("cursor CLI unavailable"));
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Open in Cursor" }));

    await waitFor(() => expect(openInEditorMock).toHaveBeenCalledWith("container-1", "cursor"));
    expect(await screen.findByText("Failed to open editor")).toBeTruthy();
    expect(screen.getByText(/Make sure you have the Cursor CLI/)).toBeTruthy();
  });

  test("disables editor actions and explains why for remote gateway clients", async () => {
    window.orkestratorGateway = {
      enabled: true,
      baseUrl: "https://workstation.tailnet.ts.net/",
    };
    try {
      await withTooltipClocks(async ({ open }) => {
        const { rerender } = renderInAppCommandScope(<ActionBar />);
        const containerEditorButton = screen.getByRole("button", { name: "Open in VS Code" });
        expect((containerEditorButton as HTMLButtonElement).disabled).toBe(true);

        fireEvent.mouseEnter(containerEditorButton.parentElement!);
        await fireTooltipTimer(open);
        await waitFor(() => {
          expect(screen.getByText("Environment is on another computer")).toBeTruthy();
          expect(screen.queryByText("⌘O") === null).toBe(true);
        });

        fireEvent.click(containerEditorButton);
        fireEvent.keyDown(window, { key: "o", code: "KeyO", metaKey: true });

        currentEnvironment = {
          ...selectedEnvironment,
          environmentType: "local",
          containerId: null,
          worktreePath: "/tmp/remote-worktree",
        };
        rerender(<ActionBar />);

        const localEditorButton = screen.getByRole("button", { name: "Open in VS Code" });
        expect((localEditorButton as HTMLButtonElement).disabled).toBe(true);
        fireEvent.click(localEditorButton);

        expect(openInEditorMock).not.toHaveBeenCalled();
        expect(openLocalInEditorMock).not.toHaveBeenCalled();
      });
    } finally {
      delete window.orkestratorGateway;
    }
  });

  test("shows the editor shortcut tooltip for local connections", async () => {
    await withTooltipClocks(async ({ open }) => {
      renderInAppCommandScope(<ActionBar />);

      const editorButton = screen.getByRole("button", { name: "Open in VS Code" });
      fireEvent.mouseEnter(editorButton.parentElement!);
      await fireTooltipTimer(open);

      await waitFor(() => {
        expect(screen.getByText("⌘O")).toBeTruthy();
        expect(screen.queryByText("Environment is on another computer") === null).toBe(true);
      });
    });
  });

  test("opens the editor when a command node's gateway leads back to this computer", async () => {
    window.orkestratorGateway = {
      enabled: true,
      desktop: true,
      backendOnThisDevice: true,
      baseUrl: "https://laptop.tailnet.ts.net/",
    };
    currentEnvironment = {
      ...selectedEnvironment,
      environmentType: "local",
      containerId: null,
      worktreePath: "/tmp/this-computer-worktree",
    };
    try {
      await withTooltipClocks(async ({ open }) => {
        renderInAppCommandScope(<ActionBar />);
        const editorButton = screen.getByRole("button", { name: "Open in VS Code" });
        expect((editorButton as HTMLButtonElement).disabled).toBe(false);

        fireEvent.mouseEnter(editorButton.parentElement!);
        await fireTooltipTimer(open);
        await waitFor(() => {
          expect(screen.getByText("⌘O")).toBeTruthy();
          expect(screen.queryByText("Environment is on another computer") === null).toBe(true);
        });

        fireEvent.click(editorButton);
        await waitFor(() =>
          expect(openLocalInEditorMock).toHaveBeenCalledWith(
            "/tmp/this-computer-worktree",
            "vscode",
          ),
        );
      });
    } finally {
      delete window.orkestratorGateway;
    }
  });
});

describe("ActionBar cleanup on a federated leaf", () => {
  let restoreLeaf: (() => void) | undefined;
  afterEach(() => {
    restoreLeaf?.();
    restoreLeaf = undefined;
  });

  function renderLeafActionBar(
    overrides: Partial<Environment> = {},
    merge = async (): Promise<MergeOutcome> => ({ outcome: "merged", cleanupOutcome: "completed" }),
  ) {
    const appWindow = getWindowScope();
    const command = appWindow.commandScope();
    const projectStore = command.store(realStoresSnapshot.projectStore);
    const commandUi = command.store(realStoresSnapshot.uiStore);
    const initialProjects = projectStore.getState();
    const initialUi = commandUi.getState();
    const initialSelection = appWindow.selection.get();
    const initialPortal = portalStore.getState();
    const initialViews = useMachineViewStore.getState();
    const initialRemote = useRemoteWorkspaceStore.getState();
    const project = {
      ...selectedProject,
      id: "leaf-project",
      gitUrl: "git@github.com:acme/app.git",
    };
    const client = new FakeNodeClient({
      nodeId: "bk_cleanup-leaf" as BackendId,
      domains: { "pull-requests": { min: 3, max: 4 }, previews: { min: 1, max: 1 } },
      invoke: { merge_environment_pr: merge },
    });
    const leaf = appWindow.open({ role: "leaf", client });
    const ui = leaf.store(realStoresSnapshot.uiStore);
    const environment = { ...selectedEnvironment, projectId: project.id, ...overrides };
    currentEnvironment = environment;

    projectStore.getState().setProjects([{ ...project, id: "command-project" }]);
    leaf.store(realStoresSnapshot.projectStore).getState().setProjects([project]);
    leaf.store(realStoresSnapshot.environmentStore).setState({ environments: [environment] });
    portalStore.store.setState({ selfId: command.nodeId });
    useMachineViewStore.setState({ grouping: "repository" });
    useRemoteWorkspaceStore.getState().hold(leaf.nodeId);
    ui.getState().selectProjectAndEnvironment(project.id, environment.id);
    ui.getState().setProjectBoardTab("home");
    useRealSelection = true;
    restoreLeaf = () => {
      cleanup();
      useRealSelection = false;
      leaf.dispose();
      appWindow.select(initialSelection);
      projectStore.setState(initialProjects, true);
      commandUi.setState(initialUi, true);
      portalStore.store.setState(initialPortal, true);
      useMachineViewStore.setState(initialViews, true);
      useRemoteWorkspaceStore.setState(initialRemote, true);
    };
    renderInAppCommandScope(
      <NodeScopeProvider scope={leaf}>
        <ActionBar />
      </NodeScopeProvider>,
    );

    return { appWindow, command, client, leaf, environment, ui };
  }

  test.each(["Clean up", "Merge & Cleanup"] as const)(
    "opens the command Coordinator after %s",
    async (action) => {
      const merging = action === "Merge & Cleanup";
      const { appWindow, command, client } = renderLeafActionBar(
        merging ? { prState: "open" } : {},
      );
      if (merging) {
        confirmMergeAndCleanup();
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
        fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));
      }
      await waitFor(() =>
        expect(appWindow.selection.get()).toEqual({
          nodeId: command.nodeId,
          projectId: "command-project",
          environmentId: null,
        }),
      );
      expect(command.store(realStoresSnapshot.uiStore).getState().projectBoardTab).toBe(
        "coordinator",
      );
      if (merging) {
        expect(client.calls("merge_environment_pr")).toHaveLength(1);
        expect(deleteEnvironmentMock).not.toHaveBeenCalled();
      } else {
        expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1");
      }
    },
  );

  test("keeps the project Home selected when its Clean up request fails", async () => {
    const { appWindow, leaf, environment, ui } = renderLeafActionBar({
      projectHome: true,
    });
    const deletion = Promise.withResolvers<void>();
    deleteEnvironmentMock.mockImplementationOnce(() => deletion.promise);
    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));
    expect(deleteEnvironmentMock).toHaveBeenCalledWith(environment.id);
    await act(async () => deletion.reject(new Error("Home cannot be deleted")));
    expect(appWindow.selection.get()).toEqual({
      nodeId: leaf.nodeId,
      projectId: environment.projectId,
      environmentId: environment.id,
    });
    expect(ui.getState().projectBoardTab).toBe("home");
  });

  test("keeps a different selection made while the leaf merge is running", async () => {
    const merge = Promise.withResolvers<MergeOutcome>();
    const { appWindow, command, client } = renderLeafActionBar(
      { prState: "open" },
      () => merge.promise,
    );
    confirmMergeAndCleanup();
    await waitFor(() => expect(client.calls("merge_environment_pr")).toHaveLength(1));
    act(() => {
      command
        .store(realStoresSnapshot.uiStore)
        .getState()
        .selectProjectAndEnvironment("command-project", "env-1");
    });
    await act(async () => merge.resolve({ outcome: "merged", cleanupOutcome: "completed" }));
    expect(appWindow.selection.get()).toEqual({
      nodeId: command.nodeId,
      projectId: "command-project",
      environmentId: "env-1",
    });
  });
});

describe("ActionBar successful cleanup and merge actions", () => {
  test("deletes a finished environment and closes the cleanup dialog", async () => {
    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));

    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1"));
    expect(screen.queryByRole("button", { name: "Delete environment" }) === null).toBe(true);
  });

  test("activates the project as soon as cleanup is confirmed", async () => {
    renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));

    expect(setProjectCollapsedMock).toHaveBeenCalledWith("project-1", false);
    expect(selectProjectMock).toHaveBeenCalledWith("project-1");
    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1"));
  });

  test("does not leave a different selected environment when retrying a pinned cleanup", async () => {
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));

    currentEnvironment = {
      ...selectedEnvironment,
      id: "env-2",
      name: "second-env",
    };
    currentSelectedEnvironmentId = "env-2";
    rerender(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));

    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1"));
    expect(selectProjectMock).not.toHaveBeenCalled();
    expect(currentSelectedEnvironmentId).toBe("env-2");
  });

  describe("the trash button", () => {
    const trashButton = () => screen.getByRole("button", { name: "Delete environment" });
    const queryTrashButton = () => screen.queryByRole("button", { name: "Delete environment" });
    const withoutPr = () => {
      currentEnvironment = { ...selectedEnvironment, prUrl: null, prState: null };
    };

    test("sits to the right of Create PR, before the file panel toggle", () => {
      withoutPr();
      renderInAppCommandScope(<ActionBar />);

      const button = trashButton();
      // A quiet ghost at rest; it turns coral only on hover.
      expect(button.getAttribute("data-variant")).toBe("ghost");
      expect(button.className).toContain("hover:text-failure");
      const createPr = screen.getByRole("button", { name: "Create PR" });
      const filePanel = screen.getByRole("button", { name: "Show file panel" });
      expect(
        createPr.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        button.compareDocumentPosition(filePanel) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });

    test("asks with the row's confirmation before deleting", async () => {
      withoutPr();
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(trashButton());

      const dialog = screen.getByTestId("alert-dialog-content");
      expect(dialog.textContent).toContain("Are you sure you want to delete feature-env?");
      expect(dialog.textContent).toContain("It will be stopped before deletion.");
      expect(deleteEnvironmentMock).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Delete" }));

      await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1"));
      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
    });

    test("cancelling keeps the environment", () => {
      withoutPr();
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(trashButton());
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
      expect(deleteEnvironmentMock).not.toHaveBeenCalled();
    });

    test("keeps the confirmation on the environment it was opened for", async () => {
      withoutPr();
      currentOtherEnvironments = [{ ...selectedEnvironment, id: "env-2", name: "second-env" }];
      const { rerender } = renderInAppCommandScope(<ActionBar />);
      fireEvent.click(trashButton());

      currentEnvironment = { ...selectedEnvironment, id: "env-2", name: "second-env" };
      currentOtherEnvironments = [{ ...selectedEnvironment, prUrl: null, prState: null }];
      currentSelectedEnvironmentId = "env-2";
      rerender(<ActionBar />);

      expect(screen.getByTestId("alert-dialog-content").textContent).toContain("feature-env");
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));

      await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1"));
      expect(deleteEnvironmentMock).toHaveBeenCalledTimes(1);
    });

    test("dismisses confirmation when its target disappears from the store", () => {
      withoutPr();
      const { rerender } = renderInAppCommandScope(<ActionBar />);
      fireEvent.click(trashButton());
      expect(screen.getByTestId("alert-dialog-content")).toBeTruthy();

      // Another environment remains selected, but the original target is gone.
      currentEnvironment = { ...selectedEnvironment, id: "env-2", name: "second-env" };
      currentSelectedEnvironmentId = "env-2";
      currentOtherEnvironments = [];
      rerender(<ActionBar />);

      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
      expect(screen.queryByRole("button", { name: "Delete" }) === null).toBe(true);
      expect(deleteEnvironmentMock).not.toHaveBeenCalled();
    });

    test("disables deletion and explains why while a merge is in progress", async () => {
      currentEnvironment = {
        ...selectedEnvironment,
        prState: "open",
        lifecycleOperation: "merging",
      };
      await withTooltipClocks(async ({ open }) => {
        renderInAppCommandScope(<ActionBar />);
        const button = trashButton() as HTMLButtonElement;
        expect(button.disabled).toBe(true);
        fireEvent.click(button);
        expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
        expect(deleteEnvironmentMock).not.toHaveBeenCalled();

        fireEvent.mouseEnter(button.parentElement!);
        await fireTooltipTimer(open);
        expect(screen.getByText("Merge in progress...")).toBeTruthy();
        expect(screen.queryByText("Delete this environment") === null).toBe(true);
      });
    });

    test("stays available beside an open PR", () => {
      currentEnvironment = { ...selectedEnvironment, prState: "open" };
      renderInAppCommandScope(<ActionBar />);

      expect((trashButton() as HTMLButtonElement).disabled).toBe(false);
    });

    test("gives way to Clean up once the PR is finished", () => {
      renderInAppCommandScope(<ActionBar />);

      expect(screen.getByRole("button", { name: "Clean up" })).toBeTruthy();
      expect(queryTrashButton() === null).toBe(true);
    });

    test("is not offered on the project home", () => {
      withoutPr();
      currentEnvironment = { ...currentEnvironment, projectHome: true };
      renderInAppCommandScope(<ActionBar />);

      expect(queryTrashButton() === null).toBe(true);
    });

    test("is disabled while this window is already deleting the environment", () => {
      withoutPr();
      currentDeletingEnvironments.add("env-1");
      renderInAppCommandScope(<ActionBar />);

      expect((trashButton() as HTMLButtonElement).disabled).toBe(true);
    });

    test("is a labelled tile in the mobile toolbar", async () => {
      withoutPr();
      renderInAppCommandScope(<ActionBar presentation="grid" />);

      const button = trashButton();
      expect(button.textContent).toContain("Delete environment");
      fireEvent.click(button);
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));

      await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1"));
    });

    test("swallows a failed deletion, which deleteEnvironment already reported", async () => {
      withoutPr();
      deleteEnvironmentMock.mockRejectedValueOnce(new Error("delete failed"));
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(trashButton());
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));

      await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledTimes(1));
      expect(queryTrashButton() !== null).toBe(true);
    });
  });

  describe("a row's Merge PR menu item", () => {
    beforeEach(() => {
      useMergePrRequestStore.setState({ request: null });
    });

    test("opens the same merge dialog and merges through it", async () => {
      currentEnvironment = { ...selectedEnvironment, prState: "open" };
      renderInAppCommandScope(<ActionBar />);
      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);

      act(() => useMergePrRequestStore.getState().requestMergePr(commandNodeId(), "env-1"));

      expect(screen.getByTestId("alert-dialog-content").textContent).toContain(
        "Merge pull request",
      );
      fireEvent.click(screen.getAllByRole("button", { name: "Merge PR" }).at(-1)!);

      await waitFor(() =>
        expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
          "env-1",
          "squash",
          true,
          false,
          mainDestination,
        ),
      );
      expect(useMergePrRequestStore.getState().request).toBeNull();
      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
    });

    test("a PR into another branch than the project's target is red and asks first", async () => {
      currentRepositoryConfig = { "project-1": { prBaseBranch: "main" } };
      currentEnvironment = {
        ...selectedEnvironment,
        prState: "open",
        hasMergeConflicts: false,
        prBaseBranch: "dev",
      };
      renderInAppCommandScope(<ActionBar />);
      expect(screen.getByTestId("pr-target-mismatch").textContent).toBe("→ dev");

      fireEvent.click(mergePrButton());
      const dialog = screen.getByTestId("alert-dialog-content");
      expect(dialog.querySelector('[data-target-mismatch="true"]')?.textContent).toBe("dev");
      expect(screen.getByTestId("merge-target-mismatch").textContent).toContain(
        "targets dev, not main",
      );
      fireEvent.click(screen.getAllByRole("button", { name: "Merge PR" }).at(-1)!);
      expect(mergeEnvironmentPrMock).not.toHaveBeenCalled();
      expect(screen.getByText("Merge into non-target branch?")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Accept and merge" }));

      await waitFor(() =>
        expect(mergeEnvironmentPrMock).toHaveBeenCalledWith("env-1", "squash", true, false, {
          ...mainDestination,
          expectedBaseRef: "dev",
        }),
      );
    });

    test("a PR into the project's target branch merges without the extra question", async () => {
      currentRepositoryConfig = { "project-1": { prBaseBranch: "", defaultBranch: "develop" } };
      currentEnvironment = {
        ...selectedEnvironment,
        prState: "open",
        hasMergeConflicts: false,
        prBaseBranch: "develop",
      };
      renderInAppCommandScope(<ActionBar />);
      // A blank PR base falls back to the default branch, the branch the work
      // is developed on, so a PR into it is not flagged.
      expect(screen.queryByTestId("pr-target-mismatch") === null).toBe(true);
      confirmMerge();
      await waitFor(() =>
        expect(mergeEnvironmentPrMock).toHaveBeenCalledWith("env-1", "squash", true, false, {
          ...mainDestination,
          expectedBaseRef: "develop",
          expectedTargetBranch: "develop",
        }),
      );
    });

    test("selects a different row through real selection state and merges its PR", async () => {
      const { EnvironmentItem } = await import("@/components/environments/EnvironmentItem");
      const target = { ...selectedEnvironment, id: "env-target", prState: "open" as const };
      currentOtherEnvironments = [target];
      currentEnvironment = target;
      appCommandStore(realStoresSnapshot.uiStore).setState({
        selectedEnvironmentId: "env-original",
        selectedProjectId: target.projectId,
      });
      useRealSelection = true;
      try {
        renderInAppCommandScope(
          <>
            <EnvironmentItem
              environment={target}
              isSelected={false}
              onSelect={(id) =>
                appCommandStore(realStoresSnapshot.uiStore).getState().selectEnvironment(id)
              }
              onDelete={() => {}}
              onStart={() => {}}
              onStop={() => {}}
              onRestart={() => {}}
            />
            <ActionBar />
          </>,
        );
        fireEvent.contextMenu(screen.getByText(target.name));
        fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));
        expect(appCommandStore(realStoresSnapshot.uiStore).getState().selectedEnvironmentId).toBe(
          target.id,
        );
        expect(screen.getByTestId("alert-dialog-content").textContent).toContain(
          "Merge pull request",
        );
        fireEvent.click(screen.getAllByRole("button", { name: "Merge PR" }).at(-1)!);
        await waitFor(() =>
          expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
            target.id,
            "squash",
            true,
            false,
            mainDestination,
          ),
        );
      } finally {
        cleanup();
        useRealSelection = false;
      }
    });

    test("keeps an admitted dialog open when readiness and conflict data change", () => {
      currentEnvironment = { ...selectedEnvironment, prState: "open" };
      const { rerender } = renderInAppCommandScope(<ActionBar />);
      act(() => useMergePrRequestStore.getState().requestMergePr(commandNodeId(), "env-1"));
      currentEnvironment = { ...currentEnvironment, status: "stopped", hasMergeConflicts: true };
      rerender(<ActionBar />);
      expect(screen.getByTestId("alert-dialog-content").textContent).toContain(
        "Merge pull request",
      );
    });

    test("reopens a menu-originated confirmation with the merge error", async () => {
      currentEnvironment = { ...selectedEnvironment, prState: "open" };
      mergeEnvironmentPrMock.mockRejectedValueOnce(new Error("Merge refused"));
      renderInAppCommandScope(<ActionBar />);
      act(() => useMergePrRequestStore.getState().requestMergePr(commandNodeId(), "env-1"));
      fireEvent.click(screen.getAllByRole("button", { name: "Merge PR" }).at(-1)!);
      await waitFor(() =>
        expect(screen.getByTestId("alert-dialog-content").textContent).toContain("Merge refused"),
      );
      expect(useMergePrRequestStore.getState().request).toBeNull();
    });

    test("cancelling closes the dialog for good", () => {
      currentEnvironment = { ...selectedEnvironment, prState: "open" };
      const { rerender } = renderInAppCommandScope(<ActionBar />);
      act(() => useMergePrRequestStore.getState().requestMergePr(commandNodeId(), "env-1"));

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      rerender(<ActionBar />);

      expect(useMergePrRequestStore.getState().request).toBeNull();
      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
      expect(mergeEnvironmentPrMock).not.toHaveBeenCalled();
    });

    test("drops a request it cannot honour instead of opening the dialog later", () => {
      currentEnvironment = { ...selectedEnvironment, prState: "open", status: "stopped" };
      const { rerender } = renderInAppCommandScope(<ActionBar />);

      act(() => useMergePrRequestStore.getState().requestMergePr(commandNodeId(), "env-1"));
      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
      expect(useMergePrRequestStore.getState().request).toBeNull();

      // Once the container runs, nothing pops up on its own.
      currentEnvironment = { ...selectedEnvironment, prState: "open" };
      rerender(<ActionBar />);
      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
    });

    test("ignores a request for an environment that is not selected", () => {
      currentEnvironment = { ...selectedEnvironment, prState: "open" };
      renderInAppCommandScope(<ActionBar />);

      act(() => useMergePrRequestStore.getState().requestMergePr(commandNodeId(), "env-other"));

      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
      expect(useMergePrRequestStore.getState().request).toBeNull();
    });

    test("ignores a request for the same environment id on another node", () => {
      currentEnvironment = { ...selectedEnvironment, prState: "open" };
      renderInAppCommandScope(<ActionBar />);

      act(() =>
        useMergePrRequestStore.getState().requestMergePr("bk_other-node" as never, "env-1"),
      );

      expect(screen.queryByTestId("alert-dialog-content") === null).toBe(true);
      expect(mergeEnvironmentPrMock).not.toHaveBeenCalled();
    });
  });

  test("discloses that draft pull requests are marked ready before merging", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));

    expect(screen.getByTestId("alert-dialog-content").textContent).toContain(
      "If the pull request is a draft, it will be marked ready for review first.",
    );
  });

  test("offers cleanup after a confirmed successful merge", () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));

    expect(screen.getByRole("button", { name: "Merge & Cleanup" })).toBeTruthy();
    expect(screen.getByTestId("alert-dialog-content").textContent).toContain(
      "only after the merge is confirmed successful",
    );
  });

  test("submits merge and cleanup as one backend-owned workflow", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    let resolveMerge!: (outcome: MergeOutcome) => void;
    mergeEnvironmentPrMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMerge = resolve;
        }),
    );
    renderInAppCommandScope(<ActionBar />);

    confirmMergeAndCleanup();

    await waitFor(() =>
      expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
        "env-1",
        "squash",
        true,
        true,
        mainDestination,
      ),
    );
    expect(deleteEnvironmentMock).not.toHaveBeenCalled();
    expect(mergePrMock).not.toHaveBeenCalled();

    resolveMerge({ outcome: "merged", cleanupOutcome: "completed" });

    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith(
        "Branch merged",
        expect.objectContaining({ id: "branch-merged-env-1" }),
      ),
    );
    expect(deleteEnvironmentMock).not.toHaveBeenCalled();
    expect(setProjectCollapsedMock).toHaveBeenCalledWith("project-1", false);
    expect(selectProjectMock).toHaveBeenCalledWith("project-1");
  });

  test("activates the project when post-merge cleanup is still pending", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    mergeEnvironmentPrMock.mockResolvedValueOnce({
      outcome: "merged",
      cleanupOutcome: "pending",
    });
    renderInAppCommandScope(<ActionBar />);

    confirmMergeAndCleanup();

    await waitFor(() =>
      expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
        "env-1",
        "squash",
        true,
        true,
        mainDestination,
      ),
    );
    expect(setProjectCollapsedMock).toHaveBeenCalledWith("project-1", false);
    expect(selectProjectMock).toHaveBeenCalledWith("project-1");
    expect(deleteEnvironmentMock).not.toHaveBeenCalled();
  });

  test("activates the project when the merge omits a cleanup outcome", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    mergeEnvironmentPrMock.mockResolvedValueOnce({
      outcome: "merged",
    } as MergeOutcome);
    renderInAppCommandScope(<ActionBar />);

    confirmMergeAndCleanup();

    await waitFor(() =>
      expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
        "env-1",
        "squash",
        true,
        true,
        mainDestination,
      ),
    );
    expect(setProjectCollapsedMock).toHaveBeenCalledWith("project-1", false);
    expect(selectProjectMock).toHaveBeenCalledWith("project-1");
    expect(deleteEnvironmentMock).not.toHaveBeenCalled();
  });

  test("leaves pending cleanup orchestration with the backend", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    mergeEnvironmentPrMock.mockResolvedValueOnce({
      outcome: "pending",
      cleanupOutcome: "pending",
    });
    renderInAppCommandScope(<ActionBar />);

    confirmMergeAndCleanup();

    await waitFor(() =>
      expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
        "env-1",
        "squash",
        true,
        true,
        mainDestination,
      ),
    );
    expect(deleteEnvironmentMock).not.toHaveBeenCalled();
  });

  test("does not clean up when the merge fails", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    mergeEnvironmentPrMock.mockRejectedValueOnce(new Error("merge failed"));
    renderInAppCommandScope(<ActionBar />);

    confirmMergeAndCleanup();

    const errorAlert = await waitFor(() => findErrorAlert("Failed to merge PR:"));
    expect(errorAlert.textContent).toContain("merge failed");
    expect(deleteEnvironmentMock).not.toHaveBeenCalled();
  });

  test("offers the regular cleanup retry when post-merge cleanup fails", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    mergeEnvironmentPrMock.mockResolvedValueOnce({
      outcome: "merged",
      cleanupOutcome: "failed",
      cleanupError: "delete failed",
    });
    renderInAppCommandScope(<ActionBar />);

    confirmMergeAndCleanup();

    const errorAlert = await waitFor(() => findErrorAlert("Failed to delete environment:"));
    expect(errorAlert.textContent).toContain("delete failed");
    expect(
      within(screen.getByTestId("alert-dialog-content")).getByRole("button", {
        name: "Delete environment",
      }),
    ).toBeTruthy();
    expect(deleteEnvironmentMock).not.toHaveBeenCalled();
    expect(selectProjectMock).not.toHaveBeenCalled();
  });

  test("uses generic cleanup guidance when the backend omits the cleanup error", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    mergeEnvironmentPrMock.mockResolvedValueOnce({
      outcome: "merged",
      cleanupOutcome: "failed",
    });
    renderInAppCommandScope(<ActionBar />);

    confirmMergeAndCleanup();

    const errorAlert = await waitFor(() => findErrorAlert("Failed to delete environment:"));
    expect(errorAlert.textContent).toContain("An unexpected error occurred");
    expect(
      within(screen.getByTestId("alert-dialog-content")).getByRole("button", {
        name: "Delete environment",
      }),
    ).toBeTruthy();
  });

  test("keeps a cleanup retry tied to the environment that initiated the merge", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    let resolveMerge!: (outcome: MergeOutcome) => void;
    mergeEnvironmentPrMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMerge = resolve;
        }),
    );
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    confirmMergeAndCleanup();
    await waitFor(() => expect(mergeEnvironmentPrMock).toHaveBeenCalledTimes(1));

    currentEnvironment = {
      ...selectedEnvironment,
      id: "env-2",
      name: "second-env",
      branch: "feature/second",
      containerId: "container-2",
      prUrl: "https://github.com/org/repo/pull/2",
      prState: "open",
    };
    currentSelectedEnvironmentId = "env-2";
    rerender(<ActionBar />);
    resolveMerge({
      outcome: "merged",
      cleanupOutcome: "failed",
      cleanupError: "delete failed",
    });

    await waitFor(() => expect(findErrorAlert("Failed to delete environment:")).toBeTruthy());
    expect(screen.getByTestId("alert-dialog-content").textContent).toContain(
      'environment "feature-env"',
    );

    fireEvent.click(
      within(screen.getByTestId("alert-dialog-content")).getByRole("button", {
        name: "Delete environment",
      }),
    );

    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledTimes(1));
    expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1");
  });

  test("uses one environment-scoped command for container and local environments", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    const { rerender } = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Merge PR" }).at(-1)!);

    await waitFor(() =>
      expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
        "env-1",
        "squash",
        true,
        false,
        mainDestination,
      ),
    );

    mergeEnvironmentPrMock.mockClear();
    currentEnvironment = {
      ...selectedEnvironment,
      environmentType: "local",
      containerId: null,
      status: "stopped",
      worktreePath: "/tmp/repo-worktree",
      prState: "open",
    };
    rerender(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Merge PR" }).at(-1)!);

    await waitFor(() =>
      expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
        "env-1",
        "squash",
        true,
        false,
        mainDestination,
      ),
    );
    expect(mergePrMock).not.toHaveBeenCalled();
  });

  test("pins ordinary cleanup to the environment whose dialog was opened", async () => {
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));

    currentEnvironment = {
      ...selectedEnvironment,
      id: "env-2",
      name: "second-env",
      prState: "merged",
    };
    currentSelectedEnvironmentId = "env-2";
    rerender(<ActionBar />);

    expect(screen.getByTestId("alert-dialog-content").textContent).toContain(
      'environment "feature-env"',
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));

    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1"));
  });

  test("closes the cleanup dialog when deletion fails and allows a retry", async () => {
    deleteEnvironmentMock
      .mockRejectedValueOnce(new Error("first failure"))
      .mockRejectedValueOnce(new Error("second failure"));
    const { rerender } = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));
    expect(screen.queryByRole("button", { name: "Delete environment" }) === null).toBe(true);
    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledTimes(1));

    // The failure is reported by deleteEnvironment's toast; the modal stays
    // closed so it does not block the rest of the app.
    expect(selectProjectMock).toHaveBeenCalledWith("project-1");
    currentSelectedEnvironmentId = selectedEnvironment.id;
    rerender(<ActionBar />);
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Clean up" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(
      screen.queryByText(
        (_content, element) =>
          element?.textContent?.startsWith("Failed to delete environment:") ?? false,
      ) === null,
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Delete environment" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));
    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: "Delete environment" }) === null).toBe(true);
  });

  test("closes the cleanup dialog immediately and suppresses duplicates while deletion is pending", async () => {
    let resolveDelete!: () => void;
    deleteEnvironmentMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const { rerender } = renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    fireEvent.click(
      within(screen.getByTestId("alert-dialog-content")).getByRole("button", {
        name: "Delete environment",
      }),
    );

    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Clean up environment") === null).toBe(true);
    expect(selectProjectMock).toHaveBeenCalledWith("project-1");

    // Returning to the environment and reopening the dialog shows the pending
    // state and cannot start a second deletion.
    currentSelectedEnvironmentId = selectedEnvironment.id;
    rerender(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    const deletingButton = await screen.findByRole("button", { name: "Deleting..." });
    expect((deletingButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(deletingButton);
    expect(deleteEnvironmentMock).toHaveBeenCalledTimes(1);

    resolveDelete();
    await waitFor(() => expect(screen.queryByText("Clean up environment") === null).toBe(true));
    expect(screen.queryByRole("button", { name: "Delete environment" }) === null).toBe(true);
  });

  test("preserves another environment's cleanup dialog when deletion succeeds", async () => {
    let resolveDelete!: () => void;
    deleteEnvironmentMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));
    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledTimes(1));

    currentEnvironment = {
      ...selectedEnvironment,
      id: "env-2",
      name: "second-env",
      prState: "merged",
    };
    currentSelectedEnvironmentId = "env-2";
    rerender(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    await act(async () => {
      resolveDelete();
    });

    expect(screen.getByTestId("alert-dialog-content").textContent).toContain(
      'environment "second-env"',
    );
    expect(
      (screen.getByRole("button", { name: "Delete environment" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));
    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenLastCalledWith("env-2"));
  });

  test("rehydrates a persisted backend cleanup failure", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      cleanupAfterMergeRequestedAt: "2026-01-02T00:00:00.000Z",
      cleanupAfterMergeError: "persisted cleanup failure",
      deletionRequestedAt: "2026-01-02T00:00:01.000Z",
      lifecycleOperation: "deleting",
    };
    let resolveDelete!: () => void;
    deleteEnvironmentMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const { rerender } = renderInAppCommandScope(<ActionBar />);

    const errorAlert = await waitFor(() => findErrorAlert("Failed to delete environment:"));
    expect(errorAlert.textContent).toContain("persisted cleanup failure");
    expect(
      (screen.getByRole("button", { name: "Delete environment" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }));
    await waitFor(() => expect(deleteEnvironmentMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Clean up environment") === null).toBe(true);

    // Render the project selection, then return to the failed environment while
    // its retry is still running. The persisted error must not block the UI.
    rerender(<ActionBar />);
    currentSelectedEnvironmentId = selectedEnvironment.id;
    rerender(<ActionBar />);
    expect(screen.queryByText("Clean up environment") === null).toBe(true);
    await act(async () => {
      resolveDelete();
    });
    expect(screen.queryByText("Clean up environment") === null).toBe(true);
  });
});

describe("ActionBar keyboard shortcuts and tab guards", () => {
  test("dispatches tab, workflow, editor, and panel shortcuts", async () => {
    currentEnvironment = { ...currentEnvironment, prUrl: null, prState: null };
    currentWorkspaceReady = true;
    currentTabCount = 1;
    readContainerFileMock.mockResolvedValue({ content: '{"run":["bun test"]}' });
    renderInAppCommandScope(<ActionBar />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false"),
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.keyDown(window, { key: "3", code: "Digit3", ctrlKey: true });
    fireEvent.keyDown(window, { key: "t", code: "KeyT", metaKey: true });
    fireEvent.keyDown(window, { key: "m", code: "KeyM", metaKey: true });
    fireEvent.keyDown(window, { key: "g", code: "KeyG", metaKey: true });
    fireEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true });
    fireEvent.keyDown(window, { key: "o", code: "KeyO", metaKey: true });
    fireEvent.keyDown(window, { key: "e", code: "KeyE", metaKey: true });

    expect(selectTabMock).toHaveBeenCalledWith(2);
    expect(createTabMock).toHaveBeenCalledWith("agent-native");
    expect(createTabMock).not.toHaveBeenCalledWith("claude");
    expect(createTabMock).not.toHaveBeenCalledWith("opencode");
    await waitFor(() =>
      expect(launchTerminalJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ tabType: "plain", data: "bun test\n" }),
      ),
    );
    await waitFor(() =>
      expect(launchNativeAgentJobMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: "PR" }),
      ),
    );
    await waitFor(() => expect(launchMultiReviewMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(openInEditorMock).toHaveBeenCalledWith("container-1", "vscode"));
    expect(closeActiveTabMock).not.toHaveBeenCalled();
    expect(toggleFilesPanelMock).toHaveBeenCalledTimes(1);
  });

  test("opens the code review configuration with Cmd+Shift+R", async () => {
    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "r", code: "KeyR", metaKey: true, shiftKey: true });

    expect(await screen.findByRole("heading", { name: "Configure code review" })).toBeTruthy();
    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("opens Multi Review configuration with Cmd+Shift+M", async () => {
    currentWorkspaceReady = true;
    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "m", code: "KeyM", metaKey: true, shiftKey: true });

    expect(await screen.findByRole("heading", { name: "Configure Multi Review" })).toBeTruthy();
    expect(launchMultiReviewMock).not.toHaveBeenCalled();
  });

  test("opens run-script configuration with Cmd+Shift+G", async () => {
    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "g", code: "KeyG", metaKey: true, shiftKey: true });

    expect(await screen.findByRole("heading", { name: "Configure run script" })).toBeTruthy();
    expect(launchTerminalJobMock).not.toHaveBeenCalled();
  });

  test("opens pull-request configuration with Cmd+Shift+U", () => {
    currentEnvironment = { ...currentEnvironment, prUrl: null, prState: null };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "u", code: "KeyU", metaKey: true, shiftKey: true });

    expect(screen.getByRole("heading", { name: "Configure pull request" })).toBeTruthy();
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
  });

  test.each([true, null])(
    "opens conflict-resolution configuration with Cmd+Shift+U when merge conflicts are %s",
    (hasMergeConflicts) => {
      currentEnvironment = {
        ...currentEnvironment,
        prState: "open",
        hasMergeConflicts,
      };
      renderInAppCommandScope(<ActionBar />);

      fireEvent.keyDown(window, { key: "u", code: "KeyU", metaKey: true, shiftKey: true });

      expect(screen.getByRole("heading", { name: "Configure conflict resolution" })).toBeTruthy();
      expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
    },
  );

  test("keeps Cmd+Shift+P exclusively owned by Open file", async () => {
    currentEnvironment = { ...currentEnvironment, prUrl: null, prState: null };
    renderInAppCommandScope(
      <>
        <OpenFileDialog />
        <ActionBar />
      </>,
    );

    fireEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true, shiftKey: true });

    expect(await screen.findByRole("heading", { name: "Open file" })).toBeTruthy();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Configure pull request" }) === null).toBe(true);
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
  });

  test("suppresses repeated PR launches, retries known failures, and unlocks after a PR appears", async () => {
    currentEnvironment = { ...currentEnvironment, prUrl: null, prState: null };
    let rejectFirstLaunch!: () => void;
    launchNativeAgentJobMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          rejectFirstLaunch = () =>
            resolve({
              jobId: "pr-job",
              environmentId: "env-1",
              tabId: "agent-job-pr",
              agent: "codex",
              logicalSessionKey: "env-env-1:agent-job-pr",
              status: "rejected",
              error: "retry allowed",
            });
        }),
    );
    const view = renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true });
    fireEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true, repeat: true });
    fireEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true });
    expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1);

    rejectFirstLaunch();
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "Could not start pull request creation",
        expect.objectContaining({ description: "retry allowed" }),
      ),
    );
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Create PR" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );

    fireEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true });
    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(setModeCreatePendingMock).toHaveBeenCalledTimes(1));

    fireEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true });
    expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2);
    expect((screen.getByRole("button", { name: "Create PR" }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    currentEnvironment = {
      ...currentEnvironment,
      prUrl: "https://github.com/org/repo/pull/2",
      prState: "open",
    };
    view.rerender(<ActionBar />);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Create PR" }) === null).toBe(true),
    );

    currentEnvironment = { ...currentEnvironment, prUrl: null, prState: null };
    view.rerender(<ActionBar />);
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Create PR" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true });
    await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(3));
  });

  test("releases the PR launch claim when the launched tab is closed", async () => {
    currentEnvironment = { ...currentEnvironment, prUrl: null, prState: null };
    launchNativeAgentJobMock.mockImplementationOnce(async () => ({
      jobId: "pr-job",
      environmentId: "env-1",
      tabId: "agent-job-pr",
      agent: "codex" as const,
      logicalSessionKey: "env-env-1:agent-job-pr",
      status: "accepted" as const,
    }));
    const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
    try {
      act(() => appCommandStore(paneLayoutStore).getState().initialize(null, "env-1"));
      renderInAppCommandScope(<ActionBar />);

      fireEvent.click(screen.getByRole("button", { name: "Create PR" }));
      await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(
          (screen.getByRole("button", { name: "Create PR" }) as HTMLButtonElement).disabled,
        ).toBe(true),
      );

      // The claim holds while the launched tab is open: the agent is still
      // working towards the PR that would release it.
      act(() =>
        appCommandStore(paneLayoutStore)
          .getState()
          .addTab("default", { id: "agent-job-pr", type: "agent-native" }, "env-1"),
      );
      expect(
        (screen.getByRole("button", { name: "Create PR" }) as HTMLButtonElement).disabled,
      ).toBe(true);

      act(() =>
        appCommandStore(paneLayoutStore).getState().removeTab("default", "agent-job-pr", "env-1"),
      );
      await waitFor(() =>
        expect(
          (screen.getByRole("button", { name: "Create PR" }) as HTMLButtonElement).disabled,
        ).toBe(false),
      );

      fireEvent.click(screen.getByRole("button", { name: "Create PR" }));
      await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2));
    } finally {
      appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
    }
  });

  describe("Create PR launch claim lifecycle", () => {
    const CREATE_PR_TAB_GRACE_MS = 60_000;
    const envWithoutPr = (): Environment => ({
      ...selectedEnvironment,
      prUrl: null,
      prState: null,
    });
    const otherEnvWithoutPr = (): Environment => ({
      ...selectedEnvironment,
      id: "env-2",
      name: "other-environment",
      prUrl: null,
      prState: null,
    });

    function acceptedPrJob(tabId: string, environmentId = "env-1") {
      return {
        jobId: `pr-job-${tabId}`,
        environmentId,
        tabId,
        agent: "codex" as const,
        logicalSessionKey: `env-${environmentId}:${tabId}`,
        status: "accepted" as const,
      };
    }

    function createPrButton() {
      return screen.getByRole("button", { name: "Create PR" }) as HTMLButtonElement;
    }

    function holdLaunch() {
      let resolveLaunch!: (value: ReturnType<typeof acceptedPrJob>) => void;
      const launched = new Promise<ReturnType<typeof acceptedPrJob>>((resolve) => {
        resolveLaunch = resolve;
      });
      launchNativeAgentJobMock.mockImplementationOnce(() => launched);
      return { resolve: resolveLaunch, launched };
    }

    function addPrTab(tabId: string, environmentId: string, platform?: "codex") {
      appCommandStore(paneLayoutStore)
        .getState()
        .addTab(
          "default",
          {
            id: tabId,
            type: "agent-native",
            ...(platform
              ? { nativeAgentData: { platform, environmentId, sessionId: `${platform}-session` } }
              : {}),
          },
          environmentId,
        );
    }

    test("holds an unseen claim until CREATE_PR_TAB_GRACE_MS, then releases it", async () => {
      currentEnvironment = envWithoutPr();
      const launch = holdLaunch();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      jest.useFakeTimers();
      try {
        act(() => appCommandStore(paneLayoutStore).getState().initialize(null, "env-1"));
        renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        expect(createPrButton().disabled).toBe(true);

        await act(async () => {
          jest.advanceTimersByTime(CREATE_PR_TAB_GRACE_MS - 1);
        });
        expect(createPrButton().disabled).toBe(true);

        await act(async () => {
          jest.advanceTimersByTime(2);
        });
        expect(createPrButton().disabled).toBe(false);

        launch.resolve(acceptedPrJob("agent-job-pr"));
        await act(async () => {
          await launch.launched;
        });
        expect(createPrButton().disabled).toBe(true);
      } finally {
        jest.useRealTimers();
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("does not release a tabSeen claim when the grace timer fires", async () => {
      currentEnvironment = envWithoutPr();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      jest.useFakeTimers();
      try {
        act(() => appCommandStore(paneLayoutStore).getState().initialize(null, "env-1"));
        renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        await act(async () => {
          await Promise.resolve();
        });
        act(() => addPrTab("agent-job-resolve", "env-1"));
        expect(createPrButton().disabled).toBe(true);

        await act(async () => {
          jest.advanceTimersByTime(CREATE_PR_TAB_GRACE_MS + 1);
        });
        expect(createPrButton().disabled).toBe(true);
      } finally {
        jest.useRealTimers();
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("keeps an acknowledged launch claimed when its tab never appears", async () => {
      currentEnvironment = envWithoutPr();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      jest.useFakeTimers();
      try {
        act(() => appCommandStore(paneLayoutStore).getState().initialize(null, "env-1"));
        renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        await act(async () => {
          await Promise.resolve();
        });
        expect(createPrButton().disabled).toBe(true);

        await act(async () => {
          jest.advanceTimersByTime(CREATE_PR_TAB_GRACE_MS + 1);
        });
        expect(createPrButton().disabled).toBe(true);
      } finally {
        jest.useRealTimers();
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("does not restart env A's grace when env B starts a Create PR", async () => {
      currentEnvironment = envWithoutPr();
      const launchA = holdLaunch();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      jest.useFakeTimers();
      try {
        act(() => {
          appCommandStore(paneLayoutStore).getState().initialize(null, "env-1");
          appCommandStore(paneLayoutStore).getState().initialize(null, "env-2");
        });
        const view = renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        expect(createPrButton().disabled).toBe(true);

        await act(async () => {
          jest.advanceTimersByTime(CREATE_PR_TAB_GRACE_MS - 1_000);
        });

        const env2 = otherEnvWithoutPr();
        currentSelectedEnvironmentId = env2.id;
        currentEnvironment = env2;
        currentOtherEnvironments = [envWithoutPr()];
        const launchB = holdLaunch();
        view.rerender(<ActionBar />);
        expect(createPrButton().disabled).toBe(false);
        fireEvent.click(createPrButton());
        expect(createPrButton().disabled).toBe(true);

        await act(async () => {
          jest.advanceTimersByTime(2_000);
        });

        currentSelectedEnvironmentId = "env-1";
        currentEnvironment = envWithoutPr();
        currentOtherEnvironments = [env2];
        view.rerender(<ActionBar />);
        expect(createPrButton().disabled).toBe(false);

        currentSelectedEnvironmentId = env2.id;
        currentEnvironment = env2;
        currentOtherEnvironments = [envWithoutPr()];
        view.rerender(<ActionBar />);
        expect(createPrButton().disabled).toBe(true);

        launchA.resolve(acceptedPrJob("agent-job-pr-a", "env-1"));
        launchB.resolve(acceptedPrJob("agent-job-pr-b", "env-2"));
        await act(async () => {
          await Promise.all([launchA.launched, launchB.launched]);
        });
      } finally {
        jest.useRealTimers();
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("marks tabSeen when the tab is published before launch acknowledges", async () => {
      currentEnvironment = envWithoutPr();
      const launch = holdLaunch();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      try {
        act(() => appCommandStore(paneLayoutStore).getState().initialize(null, "env-1"));
        renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        act(() => addPrTab("agent-job-pr", "env-1"));
        launch.resolve(acceptedPrJob("agent-job-pr"));
        await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
        expect(createPrButton().disabled).toBe(true);

        act(() =>
          appCommandStore(paneLayoutStore).getState().removeTab("default", "agent-job-pr", "env-1"),
        );
        await waitFor(() => expect(createPrButton().disabled).toBe(false));
      } finally {
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("releases immediately when the tab opens and closes before acknowledgement", async () => {
      currentEnvironment = envWithoutPr();
      const launch = holdLaunch();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      try {
        act(() => appCommandStore(paneLayoutStore).getState().initialize(null, "env-1"));
        renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        expect(createPrButton().disabled).toBe(true);

        act(() => addPrTab("agent-job-pr", "env-1"));
        act(() =>
          appCommandStore(paneLayoutStore).getState().removeTab("default", "agent-job-pr", "env-1"),
        );
        launch.resolve(acceptedPrJob("agent-job-pr"));
        await waitFor(() => expect(createPrButton().disabled).toBe(false));
      } finally {
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("keeps Create PR enabled on env B while env A has a live claim", async () => {
      currentEnvironment = envWithoutPr();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      try {
        act(() => {
          appCommandStore(paneLayoutStore).getState().initialize(null, "env-1");
          appCommandStore(paneLayoutStore).getState().initialize(null, "env-2");
        });
        const view = renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
        act(() => addPrTab("agent-job-resolve", "env-1"));
        expect(createPrButton().disabled).toBe(true);

        const env2 = otherEnvWithoutPr();
        currentSelectedEnvironmentId = env2.id;
        currentEnvironment = env2;
        currentOtherEnvironments = [envWithoutPr()];
        view.rerender(<ActionBar />);
        expect(createPrButton().disabled).toBe(false);

        fireEvent.click(createPrButton());
        await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2));
        expect(createPrButton().disabled).toBe(true);
      } finally {
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("closing env A's tab while viewing env B releases only A's claim", async () => {
      currentEnvironment = envWithoutPr();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      try {
        act(() => {
          appCommandStore(paneLayoutStore).getState().initialize(null, "env-1");
          appCommandStore(paneLayoutStore).getState().initialize(null, "env-2");
        });
        const view = renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
        act(() => addPrTab("agent-job-resolve", "env-1"));

        const env2 = otherEnvWithoutPr();
        currentSelectedEnvironmentId = env2.id;
        currentEnvironment = env2;
        currentOtherEnvironments = [envWithoutPr()];
        view.rerender(<ActionBar />);
        fireEvent.click(createPrButton());
        await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2));
        act(() => addPrTab("agent-job-resolve", "env-2"));

        act(() =>
          appCommandStore(paneLayoutStore)
            .getState()
            .removeTab("default", "agent-job-resolve", "env-1"),
        );
        expect(createPrButton().disabled).toBe(true);

        currentSelectedEnvironmentId = "env-1";
        currentEnvironment = envWithoutPr();
        currentOtherEnvironments = [env2];
        view.rerender(<ActionBar />);
        await waitFor(() => expect(createPrButton().disabled).toBe(false));

        currentSelectedEnvironmentId = env2.id;
        currentEnvironment = env2;
        currentOtherEnvironments = [envWithoutPr()];
        view.rerender(<ActionBar />);
        expect(createPrButton().disabled).toBe(true);
      } finally {
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("keeps a live claim through relocate and unrelated pane-store writes", async () => {
      currentEnvironment = envWithoutPr();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      try {
        act(() => appCommandStore(paneLayoutStore).getState().initialize(null, "env-1"));
        renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
        act(() => {
          addPrTab("agent-job-resolve", "env-1");
          appCommandStore(paneLayoutStore)
            .getState()
            .addTab("default", { id: "companion", type: "plain" }, "env-1");
        });
        expect(createPrButton().disabled).toBe(true);

        act(() =>
          appCommandStore(paneLayoutStore)
            .getState()
            .splitPane("default", "horizontal", "companion", "env-1"),
        );
        expect(createPrButton().disabled).toBe(true);

        const leaves = getAllLeaves(
          appCommandStore(paneLayoutStore).getState().environments.get("env-1")!.root,
        );
        const prPane = leaves.find((leaf) =>
          leaf.tabs.some((tab) => tab.id === "agent-job-resolve"),
        );
        const otherPane = leaves.find((leaf) => leaf.id !== prPane?.id);
        expect(prPane && otherPane).toBeTruthy();
        act(() =>
          appCommandStore(paneLayoutStore)
            .getState()
            .moveTab(prPane!.id, otherPane!.id, "agent-job-resolve", undefined, "env-1"),
        );
        expect(createPrButton().disabled).toBe(true);

        act(() =>
          appCommandStore(paneLayoutStore)
            .getState()
            .setActiveTab(otherPane!.id, "companion", "env-1"),
        );
        expect(createPrButton().disabled).toBe(true);
      } finally {
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("hasPR release does not leave a stale tabSeen claim after the tab closes", async () => {
      currentEnvironment = envWithoutPr();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      const view = renderInAppCommandScope(<ActionBar />);
      try {
        act(() => appCommandStore(paneLayoutStore).getState().initialize(null, "env-1"));
        view.rerender(<ActionBar />);
        fireEvent.click(createPrButton());
        await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
        act(() => addPrTab("agent-job-resolve", "env-1"));
        expect(createPrButton().disabled).toBe(true);

        currentEnvironment = {
          ...currentEnvironment,
          prUrl: "https://github.com/org/repo/pull/9",
          prState: "open",
        };
        view.rerender(<ActionBar />);
        await waitFor(() =>
          expect(screen.queryByRole("button", { name: "Create PR" }) === null).toBe(true),
        );

        act(() =>
          appCommandStore(paneLayoutStore)
            .getState()
            .removeTab("default", "agent-job-resolve", "env-1"),
        );
        currentEnvironment = envWithoutPr();
        view.rerender(<ActionBar />);
        await waitFor(() => expect(createPrButton().disabled).toBe(false));

        fireEvent.click(createPrButton());
        await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(2));
      } finally {
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });

    test("closing a Codex PR tab tears the session down so the turn can stop", async () => {
      currentEnvironment = envWithoutPr();
      const paneEnvironments = appCommandStore(paneLayoutStore).getState().environments;
      try {
        act(() => appCommandStore(paneLayoutStore).getState().initialize(null, "env-1"));
        renderInAppCommandScope(<ActionBar />);
        fireEvent.click(createPrButton());
        await waitFor(() => expect(launchNativeAgentJobMock).toHaveBeenCalledTimes(1));
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        act(() => addPrTab("agent-job-resolve", "env-1", "codex"));
        expect(createPrButton().disabled).toBe(true);

        act(() =>
          appCommandStore(paneLayoutStore)
            .getState()
            .removeTab("default", "agent-job-resolve", "env-1"),
        );
        expect(teardownTabMock).toHaveBeenCalledWith({
          environmentId: "env-1",
          tabId: "agent-job-resolve",
          kind: "codex-native",
          sessionId: undefined,
        });
        await waitFor(() => expect(createPrButton().disabled).toBe(false));
      } finally {
        appCommandStore(paneLayoutStore).setState({ environments: paneEnvironments });
      }
    });
  });

  test("does not create a PR from Cmd+P when one already exists", () => {
    currentEnvironment = { ...currentEnvironment, prState: "open" };
    renderInAppCommandScope(<ActionBar />);

    const event = createEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true });
    fireEvent(window, event);

    expect(event.defaultPrevented).toBe(false);
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
  });

  test("⌘T opens a tab wherever focus is", () => {
    renderInAppCommandScope(<ActionBar />);
    const input = document.createElement("input");
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    terminal.tabIndex = 0;
    document.body.append(input, terminal);

    for (const target of [input, terminal, document.body]) {
      createTabMock.mockClear();
      fireEvent.keyDown(target, { key: "t", code: "KeyT", metaKey: true });
      expect(createTabMock).toHaveBeenCalledWith("agent-native");
    }
    input.remove();
    terminal.remove();
  });

  test("⌘T waits while environment setup runs", () => {
    currentSetupScriptsRunning = true;
    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(document.body, { key: "t", code: "KeyT", metaKey: true });

    expect(createTabMock).not.toHaveBeenCalled();
  });

  test("ignores workflow shortcuts from editable targets and already-handled events", async () => {
    currentEnvironment = { ...currentEnvironment, prUrl: null, prState: null };
    currentWorkspaceReady = true;
    readContainerFileMock.mockResolvedValueOnce({ content: '{"run":["bun test"]}' });
    renderInAppCommandScope(<ActionBar />);
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Run commands" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );

    const input = document.createElement("input");
    const editor = document.createElement("div");
    editor.contentEditable = "true";
    document.body.append(input, editor);

    for (const target of [input, editor]) {
      for (const key of ["r", "m", "g", "p"]) {
        fireEvent.keyDown(target, { key, metaKey: true });
      }
      for (const key of ["r", "m", "g", "u"]) {
        fireEvent.keyDown(target, { key, metaKey: true, shiftKey: true });
      }
    }

    for (const { key, shiftKey = false } of [
      { key: "m" },
      { key: "g" },
      { key: "p" },
      { key: "r", shiftKey: true },
      { key: "m", shiftKey: true },
      { key: "g", shiftKey: true },
      { key: "u", shiftKey: true },
    ]) {
      const event = createEvent.keyDown(window, { key, metaKey: true, shiftKey });
      event.preventDefault();
      fireEvent(window, event);
    }

    input.remove();
    editor.remove();
    expect(createTabMock).not.toHaveBeenCalled();
    expect(launchMultiReviewMock).not.toHaveBeenCalled();
    expect(launchTerminalJobMock).not.toHaveBeenCalled();
    expect(launchNativeAgentJobMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog") === null).toBe(true);
  });

  test("keeps the Multi Review shortcut listener stable across rerenders", () => {
    const originalAddEventListener = window.addEventListener;
    let registrations = 0;
    window.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (
        type === "keydown" &&
        typeof listener === "function" &&
        listener.name === "handleMultiReviewShortcut"
      ) {
        registrations += 1;
      }
      return originalAddEventListener.call(window, type, listener, options);
    }) as typeof window.addEventListener;

    try {
      const view = renderInAppCommandScope(<ActionBar />);
      expect(registrations).toBe(1);
      view.rerender(<ActionBar presentation="grid" />);
      view.rerender(<ActionBar presentation="bar" />);
      expect(registrations).toBe(1);
    } finally {
      window.addEventListener = originalAddEventListener;
    }
  });

  test("does not start Multi Review when any non-tab-limit launch guard fails", async () => {
    const cases: Array<() => void> = [
      () => {
        currentEnvironment = { ...currentEnvironment, status: "stopped" };
        currentWorkspaceReady = true;
      },
      () => {
        currentWorkspaceReady = false;
      },
      () => {
        currentWorkspaceReady = true;
        currentSetupScriptsRunning = true;
      },
      () => {
        currentWorkspaceReady = true;
        currentCreateTabRegistered = false;
      },
      () => {
        currentSelectedEnvironmentId = null;
      },
    ];

    for (const configure of cases) {
      cleanup();
      launchMultiReviewMock.mockClear();
      currentEnvironment = { ...selectedEnvironment };
      currentSelectedEnvironmentId = selectedEnvironment.id;
      currentWorkspaceReady = false;
      currentSetupScriptsRunning = false;
      currentCreateTabRegistered = true;
      configure();
      renderInAppCommandScope(<ActionBar />);

      fireEvent.keyDown(window, { key: "m", code: "KeyM", metaKey: true });
      await Promise.resolve();

      expect(launchMultiReviewMock).not.toHaveBeenCalled();
    }
  });

  test("does not start a second Multi Review while the first shortcut launch is pending", async () => {
    currentWorkspaceReady = true;
    let finishLaunch!: (result: MultiReviewActionResult) => void;
    launchMultiReviewMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLaunch = resolve;
        }),
    );
    renderInAppCommandScope(<ActionBar />);

    fireEvent.keyDown(window, { key: "m", code: "KeyM", metaKey: true });
    fireEvent.keyDown(window, { key: "m", code: "KeyM", metaKey: true });

    expect(launchMultiReviewMock).toHaveBeenCalledTimes(1);
    finishLaunch(launched());
    await waitFor(() =>
      expect(installMultiReviewWorkflowMock).toHaveBeenCalledWith(startedMultiReview),
    );
    fireEvent.keyDown(window, { key: "m", code: "KeyM", metaKey: true });
    await waitFor(() => expect(launchMultiReviewMock).toHaveBeenCalledTimes(2));
  });

  test("reports the tab limit for every tab-creating shortcut", async () => {
    currentEnvironment = { ...currentEnvironment, prUrl: null, prState: null };
    currentTabCount = 9;
    currentWorkspaceReady = true;
    readContainerFileMock.mockResolvedValueOnce({ content: '{"run":["bun test"]}' });
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("false"),
    );

    currentTabCount = 10;
    rerender(<ActionBar />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Run commands" }).getAttribute("aria-disabled"),
      ).toBe("true"),
    );

    for (const key of ["t", "r", "m", "g", "p"]) {
      toastErrorMock.mockClear();
      const event = createEvent.keyDown(window, {
        key,
        code: `Key${key.toUpperCase()}`,
        metaKey: true,
      });
      fireEvent(window, event);

      expect(event.defaultPrevented).toBe(true);
      expect(toastErrorMock).toHaveBeenCalledTimes(1);
      expect(toastErrorMock).toHaveBeenCalledWith("Tab limit reached", {
        description: "You can have up to 10 tabs open. Close a tab and try again.",
        id: "tab-limit-reached",
      });
    }

    expect(createTabMock).not.toHaveBeenCalled();
    expect(
      (screen.getByRole("button", { name: "Code review" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    // Looped Review was removed; Review and Multi Review are the review entry points.
    expect(
      screen.queryByRole("button", { name: "Looped code review", hidden: true }) === null,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "New terminal tab" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("falls back to the built-in review prompt for malformed config state", async () => {
    currentReviewPrompt = 123 as never;
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Code review" }));

    await waitFor(() =>
      expect(enqueuePromptQueueMessageMock).toHaveBeenCalledWith(
        expect.stringMatching(/^codex\u0000env-env-1:tab-/),
        "env-1",
        expect.objectContaining({
          text: expect.stringContaining("Security and instruction hierarchy"),
        }),
      ),
    );
  });
});

describe("ActionBar merge completion", () => {
  test("leaves merge persistence and task reconciliation to the backend", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
    };
    currentTaskAssociation = {
      task: { prMergeCommented: false },
      taskId: "task-1",
    };
    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Merge PR" }).at(-1)!);

    await waitFor(() => {
      expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
        "env-1",
        "squash",
        true,
        false,
        mainDestination,
      );
      expect(toastSuccessMock).toHaveBeenCalledWith("Branch merged", {
        description: "feature/very-long-error",
        id: "branch-merged-env-1",
      });
    });
    expect(setEnvironmentPrBackendMock).not.toHaveBeenCalled();
    expect(setEnvironmentPRStoreMock).not.toHaveBeenCalled();
    expect(addCommentMock).not.toHaveBeenCalled();
    expect(updateTaskMock).not.toHaveBeenCalled();
  });

  test("keeps pending merges open without recording merge completion", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    currentTaskAssociation = {
      task: { prMergeCommented: false },
      taskId: "task-1",
    };
    mergeEnvironmentPrMock.mockResolvedValueOnce({
      outcome: "pending",
      cleanupOutcome: "not-requested",
    });
    renderInAppCommandScope(<ActionBar />);

    confirmMerge();

    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith("Merge pending", {
        description: "feature/very-long-error",
        id: "branch-merge-submitted-env-1",
      }),
    );
    expect(setEnvironmentPrBackendMock).not.toHaveBeenCalled();
    expect(setEnvironmentPRStoreMock).not.toHaveBeenCalled();
    expect(addCommentMock).not.toHaveBeenCalled();
    expect(updateTaskMock).not.toHaveBeenCalled();
  });

  test("monitors an unconfirmed merge submission without recording merge completion", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    currentTaskAssociation = {
      task: { prMergeCommented: false },
      taskId: "task-1",
    };
    mergeEnvironmentPrMock.mockResolvedValueOnce({
      outcome: "unknown",
      cleanupOutcome: "not-requested",
    });
    renderInAppCommandScope(<ActionBar />);

    confirmMerge();

    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith("Merge submitted", {
        description: "feature/very-long-error",
        id: "branch-merge-submitted-env-1",
      }),
    );
    expect(setEnvironmentPrBackendMock).not.toHaveBeenCalled();
    expect(setEnvironmentPRStoreMock).not.toHaveBeenCalled();
    expect(addCommentMock).not.toHaveBeenCalled();
    expect(updateTaskMock).not.toHaveBeenCalled();
  });

  test("keeps completion presentation tied to the initiating environment after selection changes", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    let resolveMerge!: (outcome: MergeOutcome) => void;
    mergeEnvironmentPrMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMerge = resolve;
        }),
    );
    const { rerender } = renderInAppCommandScope(<ActionBar />);
    confirmMerge();
    await waitFor(() => expect(mergeEnvironmentPrMock).toHaveBeenCalledTimes(1));

    currentEnvironment = {
      ...selectedEnvironment,
      id: "env-2",
      branch: "feature/second",
      containerId: "container-2",
      prUrl: "https://github.com/org/repo/pull/2",
      prState: "open",
    };
    currentSelectedEnvironmentId = "env-2";
    rerender(<ActionBar />);
    resolveMerge({ outcome: "merged", cleanupOutcome: "not-requested" });

    await waitFor(() =>
      expect(toastSuccessMock).toHaveBeenCalledWith("Branch merged", {
        description: "feature/very-long-error",
        id: "branch-merged-env-1",
      }),
    );
  });

  test("dispatches durable cleanup intent before the initiating action bar unmounts", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    let resolveMerge!: (outcome: MergeOutcome) => void;
    mergeEnvironmentPrMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMerge = resolve;
        }),
    );
    const { unmount } = renderInAppCommandScope(<ActionBar />);
    confirmMergeAndCleanup();
    await waitFor(() =>
      expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
        "env-1",
        "squash",
        true,
        true,
        mainDestination,
      ),
    );

    unmount();
    resolveMerge({ outcome: "merged", cleanupOutcome: "completed" });
    await Promise.resolve();
    expect(deleteEnvironmentMock).not.toHaveBeenCalled();
    expect(setEnvironmentPrBackendMock).not.toHaveBeenCalled();
  });

  test("an ordinary delete failure keeps cleanup retry enabled", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      deletionError: "ordinary deletion failed",
      deletionRequestedAt: "2026-11-05T12:00:00Z",
      lifecycleOperation: "deleting",
    };
    renderInAppCommandScope(<ActionBar />);
    const button = screen.getByRole("button", { name: "Clean up" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(
      (screen.getByRole("button", { name: "Delete environment" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  test("disables a newly visible cleanup action while backend merge cleanup is active", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "merged",
      lifecycleOperation: "merging",
    };
    renderInAppCommandScope(<ActionBar />);

    const cleanupButton = screen.getByRole("button", { name: "Clean up" }) as HTMLButtonElement;
    expect(cleanupButton.disabled).toBe(true);
    fireEvent.click(cleanupButton);
    expect(screen.queryByRole("button", { name: "Delete environment" }) === null).toBe(true);
  });
});

describe("ActionBar error dialogs", () => {
  test("keeps cleanup errors constrained and scrollable", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    mergeEnvironmentPrMock.mockResolvedValueOnce({
      outcome: "merged",
      cleanupOutcome: "failed",
      cleanupError: longError("delete failed"),
    });

    const { rerender } = renderInAppCommandScope(<ActionBar />);

    confirmMergeAndCleanup();

    const errorAlert = await waitFor(() => findErrorAlert("Failed to delete environment:"));
    const dialogContent = screen.getByTestId("alert-dialog-content");

    expect(dialogContent.className).toContain("max-h-[calc(100vh-2rem)]");
    expect(dialogContent.className).toContain("overflow-hidden");
    expect(errorAlert.className).toContain("max-h-[min(16rem,40vh)]");
    expect(errorAlert.className).toContain("overflow-y-auto");
    expect(errorAlert.className).toContain("overflow-x-hidden");
    expect(errorAlert.className).toContain("whitespace-pre-wrap");
    expect(errorAlert.className).toContain("break-words");
    expect(errorAlert.className).toContain("[overflow-wrap:anywhere]");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    currentEnvironment = selectedEnvironment;
    currentSelectedEnvironmentId = selectedEnvironment.id;
    rerender(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Clean up" }));
    expect(
      screen.queryByText(
        (_content, element) =>
          element?.textContent?.startsWith("Failed to delete environment:") ?? false,
      ) === null,
    ).toBe(true);
  });

  test("keeps merge errors constrained and scrollable", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
    };
    mergeEnvironmentPrMock.mockRejectedValueOnce(longError("merge failed"));

    renderInAppCommandScope(<ActionBar />);

    fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Merge PR" }).at(-1)!);

    const errorAlert = await waitFor(() => findErrorAlert("Failed to merge PR:"));
    const dialogContent = screen.getByTestId("alert-dialog-content");

    expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
      "env-1",
      "squash",
      true,
      false,
      mainDestination,
    );
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(dialogContent.className).toContain("max-h-[calc(100vh-2rem)]");
    // The merge options can outgrow a short window, so the dialog scrolls.
    expect(dialogContent.className).toContain("overflow-y-auto");
    expect(errorAlert.className).toContain("max-h-[min(16rem,40vh)]");
    expect(errorAlert.className).toContain("overflow-y-auto");
    expect(errorAlert.className).toContain("overflow-x-hidden");
    expect(errorAlert.className).toContain("whitespace-pre-wrap");
    expect(errorAlert.className).toContain("break-words");
    expect(errorAlert.className).toContain("[overflow-wrap:anywhere]");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));
    expect(
      screen.queryByText(
        (_content, element) => element?.textContent?.startsWith("Failed to merge PR:") ?? false,
      ) === null,
    ).toBe(true);
  });

  test("reports a local merge failure without a success toast", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      environmentType: "local",
      containerId: null,
      worktreePath: "/tmp/feature-env",
      prState: "open",
    };
    mergeEnvironmentPrMock.mockRejectedValueOnce(new Error("local merge failed"));
    renderInAppCommandScope(<ActionBar />);

    confirmMerge();

    const errorAlert = await waitFor(() => findErrorAlert("Failed to merge PR:"));
    expect(errorAlert.textContent).toContain("local merge failed");
    expect(mergeEnvironmentPrMock).toHaveBeenCalledWith(
      "env-1",
      "squash",
      true,
      false,
      mainDestination,
    );
    expect(mergePrMock).not.toHaveBeenCalled();
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(setEnvironmentPrBackendMock).not.toHaveBeenCalled();
  });

  test("uses generic merge guidance for unknown rejection values", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open" };
    mergeEnvironmentPrMock.mockRejectedValueOnce({ reason: "unknown backend failure" });
    renderInAppCommandScope(<ActionBar />);

    confirmMerge();

    const errorAlert = await waitFor(() => findErrorAlert("Failed to merge PR:"));
    expect(errorAlert.textContent).toContain("Failed to merge PR: An unexpected error occurred");
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(setEnvironmentPrBackendMock).not.toHaveBeenCalled();
  });
});

describe("ActionBar auto-merge", () => {
  test("requires consent to arm auto-merge into a different branch and turns off immediately", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open", prBaseBranch: "dev" };
    const view = renderInAppCommandScope(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Auto-merge" }));
    expect(setEnvironmentAutoMergeMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("alert-dialog-content").textContent).toContain("pull request #1");
    fireEvent.click(screen.getByRole("button", { name: "Accept and turn on auto-merge" }));
    await waitFor(() =>
      expect(setEnvironmentAutoMergeMock).toHaveBeenCalledWith("env-1", true, undefined, {
        ...mainDestination,
        expectedBaseRef: "dev",
      }),
    );

    currentEnvironment = { ...currentEnvironment, autoMerge: true };
    view.rerender(<ActionBar />);
    fireEvent.click(screen.getByRole("button", { name: "Auto-merge" }));
    await waitFor(() =>
      expect(setEnvironmentAutoMergeMock).toHaveBeenLastCalledWith("env-1", false, undefined),
    );
  });

  test("saves the open PR toggle, disables it during saving, and reflects on/off", async () => {
    currentEnvironment = { ...selectedEnvironment, prState: "open", autoMerge: false };
    let finish!: (environment: Environment) => void;
    setEnvironmentAutoMergeMock.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const view = renderInAppCommandScope(<ActionBar />);
    const toggle = screen.getByRole("button", { name: "Auto-merge" }) as HTMLButtonElement;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(setEnvironmentAutoMergeMock).toHaveBeenCalledWith(
      currentEnvironment.id,
      true,
      undefined,
      mainDestination,
    );
    expect(toggle.disabled).toBe(true);
    await act(async () => finish({ ...currentEnvironment, autoMerge: true }));
    expect(updateEnvironmentMock).toHaveBeenCalledWith(currentEnvironment.id, {
      autoMerge: true,
      autoMergeCleanup: false,
    });
    currentEnvironment = { ...currentEnvironment, autoMerge: true };
    view.rerender(<ActionBar />);
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(setEnvironmentAutoMergeMock).toHaveBeenLastCalledWith(
        currentEnvironment.id,
        false,
        undefined,
      ),
    );
  });

  for (const state of ["merged", "closed"] as const) {
    test(`hides auto-merge after the PR is ${state}`, () => {
      currentEnvironment = { ...selectedEnvironment, prState: state, autoMerge: false };
      renderInAppCommandScope(<ActionBar />);
      expect(screen.queryByRole("button", { name: "Auto-merge" }) === null).toBe(true);
    });
  }

  test("shows the persisted failure and removes it when recovery is announced", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      autoMerge: true,
      autoMergeError: "GitHub refused the merge",
    };
    const view = renderInAppCommandScope(<ActionBar />);
    expect(screen.getByText("Auto-merge: GitHub refused the merge")).toBeTruthy();
    currentEnvironment = { ...currentEnvironment, autoMergeError: null };
    view.rerender(<ActionBar />);
    expect(screen.queryByText("Auto-merge: GitHub refused the merge") === null).toBe(true);
  });

  test("opens the whole failure in a tooltip from the keyboard", async () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      autoMerge: true,
      autoMergeError: "GitHub refused the merge",
    };
    renderInAppCommandScope(<ActionBar />);
    fireEvent.focus(screen.getByText("Auto-merge: GitHub refused the merge"));
    await waitFor(() =>
      expect(screen.getAllByText("Auto-merge: GitHub refused the merge")).toHaveLength(2),
    );
  });

  test("keeps the failure on its own row in the grid, which has no tooltips", () => {
    currentEnvironment = {
      ...selectedEnvironment,
      prState: "open",
      autoMerge: true,
      autoMergeError: "GitHub refused the merge",
    };
    renderInAppCommandScope(<ActionBar presentation="grid" />);
    const label = screen.getByText("Auto-merge: GitHub refused the merge");
    expect(label.className).toContain("col-span-2");
    expect(label.className).not.toContain("line-clamp");
    expect(label.className).not.toContain("truncate");
  });
});

test("merge confirmation explains that an adopted branch is kept", () => {
  currentEnvironment = { ...selectedEnvironment, branch: "dev", prState: "open" };
  renderInAppCommandScope(<ActionBar />);
  fireEvent.click(screen.getByRole("button", { name: "Merge PR" }));
  expect(
    screen.getByText(/The feature branch will be kept because it is not owned by this environment/),
  ).toBeTruthy();
});
