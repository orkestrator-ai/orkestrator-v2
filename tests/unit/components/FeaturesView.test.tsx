import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { ReactNode } from "react";
import * as realVirtualizedMessageList from "@/components/chat/VirtualizedMessageList";
import * as realNativeComposeDock from "@/components/chat/NativeComposeDock";
import * as realNativeMessage from "@/components/chat/NativeMessage";
import * as realHooks from "@/hooks";
import * as realUseBuildPipeline from "@/hooks/useBuildPipeline";
import * as realUseEnvironments from "@/hooks/useEnvironments";
import * as realBackend from "@/lib/backend";
import {
  stripFeaturePlannerStateBlocks,
  stripStoryRefinementStateBlocks,
} from "@/lib/feature-planner";

import { kanbanTask } from "@/test/kanban-task";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { featurePlanStore, type FeaturePlanState } from "@/stores/featurePlanStore";
import { kanbanStore, type KanbanState } from "@/stores/kanbanStore";
import { projectStore } from "@/stores/projectStore";
import type { FeaturePlan, FeaturePlanMessage, FeatureStoryCard } from "@/lib/backend";
import type { KanbanTask } from "@/stores/kanbanStore";
import type { Environment } from "@/types";
import { mockToastError, mockToastWarning } from "../../mocks/sonner";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import { installControlledTimeout } from "../../helpers/controlled-timeout";

const realVirtualizedMessageListSnapshot = { ...realVirtualizedMessageList };
const realNativeComposeDockSnapshot = { ...realNativeComposeDock };
const realNativeMessageSnapshot = { ...realNativeMessage };
const realHooksSnapshot = { ...realHooks };
const realUseBuildPipelineSnapshot = { ...realUseBuildPipeline };
const realUseEnvironmentsSnapshot = { ...realUseEnvironments };
const realBackendSnapshot = { ...realBackend };
const defaultConfigSnapshot = structuredClone(appCommandStore(configStore).getState().config);

const startBuildMock = mock(async () => undefined);
type AgentOption = { agent: string; tier: string; reason?: string };
const ENFORCED_AGENTS: AgentOption[] = [
  { agent: "codex", tier: "enforced" },
  { agent: "claude", tier: "enforced" },
];
const listFeatureAgentsMock = mock(async (): Promise<AgentOption[]> => ENFORCED_AGENTS);
const convertFeatureStoriesMock = mock(async (_featureId: string) => undefined as unknown);
// Each Build test stubs the backend's one-request launch it needs.
const unknownFeaturePlanBuild = async (_input: unknown): Promise<unknown> => {
  throw new Error("start_feature_plan_build was not stubbed by this test");
};
const startFeaturePlanBuildMock = mock(unknownFeaturePlanBuild);
const addTaskMock = mock(
  async (_projectId: string, _title: string, _description: string) => "task-1",
);
const updateTaskMock = mock(async () => undefined);
const createFeatureMock = mock(async (_projectId: string) => undefined as string | undefined);
const appendMessageMock = mock(
  async (
    _featureId: string,
    _role: FeaturePlanMessage["role"],
    _content: string,
    _stateApplication?: FeaturePlanMessage["stateApplication"],
    _modelId?: string,
  ) => undefined as FeaturePlan | undefined,
);
const appendStoryMessageMock = mock(
  async (
    _featureId: string,
    _storyId: string,
    _role: FeaturePlanMessage["role"],
    _content: string,
    _stateApplication?: FeaturePlanMessage["stateApplication"],
    _modelId?: string,
  ) => undefined as FeaturePlan | undefined,
);
const updateFeatureMock = mock(
  async (_id: string, _updates: Partial<FeaturePlan>) => undefined as FeaturePlan | undefined,
);
const deleteTaskMock = mock(async (_taskId: string) => undefined);
const loadFeaturesMock = mock(async () => true);
const startPlanningMock = mock(
  async (_featureId: string, _kind: "feature" | "story", _userMessage: string, _storyId?: string) =>
    ({ operationId: "planning-1" }) as never,
);
const retryPlanningMock = mock(
  async (_featureId: string) => ({ operationId: "planning-1" }) as never,
);
const cancelPlanningMock = mock(async (_featureId: string) => true);
const createEnvironmentMock = mock(async () => makeEnvironment());
const startEnvironmentMock = mock(async () => undefined);
const getEnvironmentMock = mock(async () => null as Environment | null);
const updateEnvironmentAgentSettingsMock = mock(async (environmentId: string) =>
  makeEnvironment({ id: environmentId }),
);
const getLocalCodexServerStatusMock = mock(async () => ({
  running: true,
  port: 4100,
  pid: 10,
  authToken: "local-token",
}));
const startLocalCodexServerMock = mock(async () => ({
  port: 4100,
  pid: 10,
  authToken: "local-token",
}));
const getCodexServerStatusMock = mock(async () => ({
  running: true,
  hostPort: 4200,
  authToken: "container-token",
}));
const startCodexServerMock = mock(async () => ({
  hostPort: 4200,
  authToken: "container-token",
}));
const getComposeDraftMock = mock(
  async (_draftKey: string) => null as Awaited<ReturnType<typeof realBackend.getComposeDraft>>,
);
const saveComposeDraftMock = mock(
  async (
    draftKey: string,
    ownerType: "environment" | "project",
    ownerId: string,
    value: unknown,
  ) => ({
    draftKey,
    ownerType,
    ownerId,
    value,
    revision: 1,
    updatedAt: NOW,
  }),
);
const deleteComposeDraftMock = mock(async (_draftKey: string) => undefined);
const scrollToBottomMock = mock(() => undefined);
const useVirtuosoScrollStateMock = mock((_options: unknown) => ({
  isAtBottom: true,
  isAtBottomRef: { current: true },
  scrollToBottom: scrollToBottomMock,
  virtuosoRef: { current: null },
  scrollProps: {},
}));

// Stub the heavy chat children so the (briefly-rendered) chat tab is cheap to mount.
mock.module("@/components/chat/VirtualizedMessageList", () => ({
  VirtualizedMessageList: ({
    messages,
    renderMessage,
    resolvePreviousMessage,
    computeItemKey,
    footer,
  }: {
    messages: Array<{ id: string }>;
    renderMessage: (index: number, message: never, previousMessage: never) => ReactNode;
    resolvePreviousMessage?: (
      messages: readonly { id: string }[],
      index: number,
    ) => { id: string } | null;
    computeItemKey: (index: number, message: { id: string }) => string;
    footer?: ReactNode;
  }) => (
    <div
      data-testid="virtualized-list"
      data-has-previous-resolver={resolvePreviousMessage ? "true" : "false"}
    >
      {messages.map((message, index) => (
        <div key={message.id} data-item-key={computeItemKey(index, message)}>
          {renderMessage(
            index,
            message as never,
            // Mirror the real list so the panel's resolver actually runs here.
            (resolvePreviousMessage
              ? resolvePreviousMessage(messages, index)
              : messages[index - 1]) as never,
          )}
        </div>
      ))}
      {footer}
    </div>
  ),
}));
mock.module("@/components/chat/NativeComposeDock", () => ({
  NativeComposeDock: ({
    children,
    topAccessory,
  }: {
    children?: ReactNode;
    topAccessory?: ReactNode;
  }) => (
    <div>
      {topAccessory}
      {children}
    </div>
  ),
}));
mock.module("@/components/chat/NativeMessage", () => ({
  NativeMessage: ({
    message,
    previousMessage,
  }: {
    message: { id: string; content: string; modelId?: string };
    previousMessage?: { id: string };
  }) => (
    <div
      data-testid={`native-message-${message.id}`}
      data-previous-id={previousMessage?.id ?? ""}
      data-model-id={message.modelId ?? ""}
    >
      {message.content}
    </div>
  ),
}));

mock.module("@/hooks", () => ({
  ...realHooksSnapshot,
  useVirtuosoScrollState: useVirtuosoScrollStateMock,
}));
mock.module("@/hooks/useBuildPipeline", () => ({
  useBuildPipeline: () => ({ startBuild: startBuildMock }),
}));
mock.module("@/hooks/useEnvironments", () => ({
  useEnvironments: () => ({
    createEnvironment: createEnvironmentMock,
    startEnvironment: startEnvironmentMock,
  }),
}));
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  listFeatureAgents: listFeatureAgentsMock,
  convertFeatureStories: convertFeatureStoriesMock,
  startFeaturePlanBuild: startFeaturePlanBuildMock,
  getEnvironment: getEnvironmentMock,
  updateEnvironmentAgentSettings: updateEnvironmentAgentSettingsMock,
  getLocalCodexServerStatus: getLocalCodexServerStatusMock,
  startLocalCodexServer: startLocalCodexServerMock,
  getCodexServerStatus: getCodexServerStatusMock,
  startCodexServer: startCodexServerMock,
  getComposeDraft: getComposeDraftMock,
  saveComposeDraft: saveComposeDraftMock,
  deleteComposeDraft: deleteComposeDraftMock,
}));

const { FEATURE_CHAT_DRAFT_SAVE_DELAY_MS, FeaturesView, NativeStyleChatPanel } =
  await import("@/components/kanban/FeaturesView");

afterAll(() => {
  mock.module("@/components/chat/VirtualizedMessageList", () => realVirtualizedMessageListSnapshot);
  mock.module("@/components/chat/NativeComposeDock", () => realNativeComposeDockSnapshot);
  mock.module("@/components/chat/NativeMessage", () => realNativeMessageSnapshot);
  mock.module("@/hooks", () => realHooksSnapshot);
  mock.module("@/hooks/useBuildPipeline", () => realUseBuildPipelineSnapshot);
  mock.module("@/hooks/useEnvironments", () => realUseEnvironmentsSnapshot);
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const NOW = "2026-01-01T00:00:00.000Z";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function makeStory(overrides: Partial<FeatureStoryCard> = {}): FeatureStoryCard {
  return {
    id: "story-1",
    title: "Story 1",
    description: "Story description",
    acceptanceCriteria: ["criterion one"],
    messages: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function featureWithStories(overrides: Partial<FeaturePlan> = {}): FeaturePlan {
  return {
    id: "feature-1",
    projectId: "project-1",
    title: "My Feature",
    status: "stories",
    summary: "",
    messages: [],
    stories: [makeStory()],
    createdAt: NOW,
    updatedAt: NOW,
    order: 0,
    ...overrides,
  };
}

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return kanbanTask({
    id: "task-1",
    projectId: "project-1",
    title: "Task",
    description: "",
    acceptanceCriteria: "",
    status: "backlog",
    comments: [],
    images: [],
    createdAt: NOW,
    order: 0,
    ...overrides,
  });
}

function makeEnvironment(overrides: Partial<Environment> = {}): Environment {
  return {
    id: "env-feature",
    projectId: "project-1",
    name: "feature-env",
    branch: "main",
    containerId: "container-feature",
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: NOW,
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "containerized",
    ...overrides,
  };
}

function seedExistingCodexEnvironment(environment: Environment = makeEnvironment()) {
  appCommandStore(environmentStore).setState({ environments: [environment] });
}

function chatFeature(overrides: Partial<FeaturePlan> = {}): FeaturePlan {
  return featureWithStories({
    status: "collecting",
    stories: [],
    codexEnvironmentId: "env-feature",
    codexSessionId: "session-existing",
    ...overrides,
  });
}

function planningRecord(
  overrides: Partial<NonNullable<FeaturePlan["planning"]>> = {},
): NonNullable<FeaturePlan["planning"]> {
  return {
    version: 1,
    operationId: "planning-1",
    featureId: "feature-1",
    projectId: "project-1",
    kind: "feature",
    userMessage: "Please plan this",
    phase: "running",
    startedAt: NOW,
    updatedAt: NOW,
    backendRevision: 1,
    ...overrides,
  };
}

function openStory(title = "Story 1") {
  fireEvent.click(
    screen.getByRole("button", {
      name: `${title} Story description 1 acceptance criteria`,
    }),
  );
}

function updateFeatureInStore(
  featureId: string,
  updates: Partial<FeaturePlan>,
): FeaturePlan | undefined {
  const feature = appCommandStore(featurePlanStore)
    .getState()
    .features.find((candidate) => candidate.id === featureId);
  if (!feature) return undefined;
  const updated = { ...feature, ...updates };
  appCommandStore(featurePlanStore).setState((state) => ({
    features: state.features.map((candidate) => (candidate.id === featureId ? updated : candidate)),
  }));
  return updated;
}

function appendFeatureMessageInStore(
  featureId: string,
  role: FeaturePlanMessage["role"],
  content: string,
  stateApplication?: FeaturePlanMessage["stateApplication"],
  modelId?: string,
): FeaturePlan | undefined {
  const feature = appCommandStore(featurePlanStore)
    .getState()
    .features.find((candidate) => candidate.id === featureId);
  if (!feature) return undefined;
  return updateFeatureInStore(featureId, {
    messages: [
      ...feature.messages,
      {
        id: `${role}-${feature.messages.length + 1}`,
        role,
        content,
        createdAt: NOW,
        ...(modelId ? { modelId } : {}),
        ...(stateApplication ? { stateApplication } : {}),
      },
    ],
  });
}

function appendStoryMessageInStore(
  featureId: string,
  storyId: string,
  role: FeaturePlanMessage["role"],
  content: string,
  stateApplication?: FeaturePlanMessage["stateApplication"],
  modelId?: string,
): FeaturePlan | undefined {
  const feature = appCommandStore(featurePlanStore)
    .getState()
    .features.find((candidate) => candidate.id === featureId);
  if (!feature) return undefined;
  return updateFeatureInStore(featureId, {
    stories: feature.stories.map((story) =>
      story.id === storyId
        ? {
            ...story,
            messages: [
              ...story.messages,
              {
                id: `${role}-${story.messages.length + 1}`,
                role,
                content,
                createdAt: NOW,
                ...(modelId ? { modelId } : {}),
                ...(stateApplication ? { stateApplication } : {}),
              },
            ],
          }
        : story,
    ),
  });
}

function seedStores(featureOrFeatures: FeaturePlan | FeaturePlan[]) {
  const features = Array.isArray(featureOrFeatures) ? featureOrFeatures : [featureOrFeatures];
  appCommandStore(projectStore).setState({
    projects: [
      {
        id: "project-1",
        name: "Project",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: null,
        addedAt: NOW,
        order: 0,
      },
    ],
    isLoading: false,
    error: null,
  });
  appCommandStore(featurePlanStore).setState({
    features,
    isLoading: false,
    currentProjectId: "project-1",
    loadFeatures: loadFeaturesMock as unknown as FeaturePlanState["loadFeatures"],
    createFeature: createFeatureMock as unknown as FeaturePlanState["createFeature"],
    updateFeature: updateFeatureMock as unknown as FeaturePlanState["updateFeature"],
    appendMessage: appendMessageMock as unknown as FeaturePlanState["appendMessage"],
    appendStoryMessage: appendStoryMessageMock as unknown as FeaturePlanState["appendStoryMessage"],
    startPlanning: startPlanningMock as unknown as FeaturePlanState["startPlanning"],
    retryPlanning: retryPlanningMock as unknown as FeaturePlanState["retryPlanning"],
    cancelPlanning: cancelPlanningMock as unknown as FeaturePlanState["cancelPlanning"],
  });
  appCommandStore(kanbanStore).setState({
    tasks: [makeTask()],
    currentProjectId: "project-1",
    tasksSource: "backend",
    addTask: addTaskMock as unknown as KanbanState["addTask"],
    deleteTask: deleteTaskMock as unknown as KanbanState["deleteTask"],
    updateTask: updateTaskMock as unknown as KanbanState["updateTask"],
  });
}

/**
 * Unmount the view and let its reconcile monitors finish reacting.
 *
 * `FeaturesView` keeps one abortable monitor per active conversation, and its
 * effect cleanup aborts them on unmount — but abort only takes effect at the
 * monitor's next checkpoint, which sits behind an already-issued status or
 * transcript promise. Without draining those checkpoints here, a monitor left
 * over from one test resumed *inside the next one*, calling the freshly cleared
 * `getSessionStatus`/`getSessionMessages` mocks and making call-count
 * assertions depend on how loaded the machine was. Draining runs each straggler
 * to its abort check while its own test's mocks are still installed.
 */
async function drainReconcileMonitors(): Promise<void> {
  cleanup();
  // Three turns: one for the in-flight request's continuation, one for the poll
  // timer that resolves early on abort, one for the loop's own re-check.
  for (let turn = 0; turn < 3; turn += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
    });
  }
}

/** Lets the mocked draft read and feature load chain finish: they settle on microtasks. */
async function settleDraftRestore() {
  await act(async () => {
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
  });
}

/** Waits for the planning-agent list; a send is refused until it has answered. */
async function agentsReady() {
  const picker = screen.getByRole("button", { name: "Planning agent" });
  await waitFor(() => expect(picker.textContent).toContain("Codex"));
}

afterEach(async () => {
  await drainReconcileMonitors();
});

beforeEach(() => {
  cleanup();
  mockToastError.mockClear();
  mockToastWarning.mockClear();
  startBuildMock.mockClear();
  startBuildMock.mockImplementation(async () => undefined);
  listFeatureAgentsMock.mockReset();
  listFeatureAgentsMock.mockImplementation(async () => ENFORCED_AGENTS);
  convertFeatureStoriesMock.mockReset();
  convertFeatureStoriesMock.mockResolvedValue(undefined);
  addTaskMock.mockClear();
  addTaskMock.mockImplementation(async () => "task-1");
  updateTaskMock.mockClear();
  createFeatureMock.mockClear();
  createFeatureMock.mockImplementation(async (projectId) => {
    const created = featureWithStories({
      id: "feature-new",
      projectId,
      title: "",
      status: "collecting",
      stories: [],
      order: appCommandStore(featurePlanStore).getState().features.length,
    });
    appCommandStore(featurePlanStore).setState((state) => ({
      features: [...state.features, created],
    }));
    return created.id;
  });
  appendMessageMock.mockClear();
  appendMessageMock.mockImplementation(
    async (featureId, role, content, stateApplication, modelId) =>
      appendFeatureMessageInStore(featureId, role, content, stateApplication, modelId),
  );
  appendStoryMessageMock.mockClear();
  appendStoryMessageMock.mockImplementation(
    async (featureId, storyId, role, content, stateApplication, modelId) =>
      appendStoryMessageInStore(featureId, storyId, role, content, stateApplication, modelId),
  );
  updateFeatureMock.mockClear();
  updateFeatureMock.mockImplementation(async (featureId, updates) =>
    updateFeatureInStore(featureId, updates),
  );
  deleteTaskMock.mockClear();
  deleteTaskMock.mockImplementation(async () => undefined);
  loadFeaturesMock.mockReset();
  loadFeaturesMock.mockResolvedValue(true);
  startPlanningMock.mockReset();
  startPlanningMock.mockResolvedValue({ operationId: "planning-1" } as never);
  retryPlanningMock.mockReset();
  retryPlanningMock.mockResolvedValue({ operationId: "planning-1" } as never);
  cancelPlanningMock.mockReset();
  cancelPlanningMock.mockResolvedValue(true);
  createEnvironmentMock.mockClear();
  createEnvironmentMock.mockImplementation(async () => makeEnvironment());
  startEnvironmentMock.mockClear();
  startEnvironmentMock.mockImplementation(async () => undefined);
  getEnvironmentMock.mockClear();
  getEnvironmentMock.mockImplementation(async () => null);
  updateEnvironmentAgentSettingsMock.mockClear();
  updateEnvironmentAgentSettingsMock.mockImplementation(async (environmentId) =>
    makeEnvironment({ id: environmentId }),
  );
  getLocalCodexServerStatusMock.mockClear();
  getLocalCodexServerStatusMock.mockImplementation(async () => ({
    running: true,
    port: 4100,
    pid: 10,
    authToken: "local-token",
  }));
  startLocalCodexServerMock.mockClear();
  startLocalCodexServerMock.mockImplementation(async () => ({
    port: 4100,
    pid: 10,
    authToken: "local-token",
  }));
  getCodexServerStatusMock.mockClear();
  getCodexServerStatusMock.mockImplementation(async () => ({
    running: true,
    hostPort: 4200,
    authToken: "container-token",
  }));
  startCodexServerMock.mockClear();
  startCodexServerMock.mockImplementation(async () => ({
    hostPort: 4200,
    authToken: "container-token",
  }));
  getComposeDraftMock.mockReset();
  getComposeDraftMock.mockResolvedValue(null);
  saveComposeDraftMock.mockReset();
  saveComposeDraftMock.mockImplementation(async (draftKey, ownerType, ownerId, value) => ({
    draftKey,
    ownerType,
    ownerId,
    value,
    revision: 1,
    updatedAt: NOW,
  }));
  deleteComposeDraftMock.mockReset();
  deleteComposeDraftMock.mockResolvedValue(undefined);
  scrollToBottomMock.mockClear();
  useVirtuosoScrollStateMock.mockClear();
  useVirtuosoScrollStateMock.mockImplementation(() => ({
    isAtBottom: true,
    isAtBottomRef: { current: true },
    scrollToBottom: scrollToBottomMock,
    virtuosoRef: { current: null },
    scrollProps: {},
  }));
  appCommandStore(configStore).setState({
    config: structuredClone(defaultConfigSnapshot),
    isLoading: false,
    error: null,
  });
  appCommandStore(environmentStore).setState({
    environments: [],
    isLoading: false,
    error: null,
    deletingEnvironments: new Set(),
  });
  appCommandStore(featurePlanStore).setState({ chatDrafts: new Map() });
  appCommandStore(buildPipelineStore).setState({
    pipelines: new Map(),
    buildEnvironmentIds: new Set(),
  });
});

describe("FeaturesView message drafts", () => {
  test("does not delete backend drafts when the feature snapshot fails to load", async () => {
    loadFeaturesMock.mockResolvedValueOnce(false);
    getComposeDraftMock.mockResolvedValueOnce({
      draftKey: "feature-chat:project-1:all",
      ownerType: "project",
      ownerId: "project-1",
      value: { "feature:feature-1": "Keep after feature load failure" },
      revision: 2,
      updatedAt: NOW,
    });
    seedStores([]);
    const draftSave = installControlledTimeout(FEATURE_CHAT_DRAFT_SAVE_DELAY_MS, {
      label: "feature chat draft save",
    });
    try {
      renderInAppCommandScope(<FeaturesView projectId="project-1" />);

      await waitFor(() => expect(getComposeDraftMock).toHaveBeenCalled());
      await settleDraftRestore();
      // The failed load left the drafts unhydrated, so no save can ever arm.
      expect(draftSave.pendingCount()).toBe(0);
      expect(deleteComposeDraftMock).not.toHaveBeenCalled();
      expect(saveComposeDraftMock).not.toHaveBeenCalled();
    } finally {
      cleanup();
      draftSave.restore();
    }
  });

  test("a Retry after a failed plan read merges saved drafts before any save", async () => {
    loadFeaturesMock.mockResolvedValueOnce(false);
    getComposeDraftMock.mockResolvedValueOnce({
      draftKey: "feature-chat:project-1:all",
      ownerType: "project",
      ownerId: "project-1",
      value: {
        "feature:feature-1": "First saved draft",
        "feature:feature-2": "Second saved draft",
      },
      revision: 2,
      updatedAt: NOW,
    });
    seedStores([chatFeature(), chatFeature({ id: "feature-2", title: "Second", order: 1 })]);
    appCommandStore(featurePlanStore).setState({ loadFailed: true });
    const view = renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    await settleDraftRestore();
    // The failed read shows its alert and hides the empty-state copy.
    expect(screen.getByRole("alert").textContent).toContain("Could not refresh features");
    expect(screen.queryByText("Create a feature to start discovery.") === null).toBe(true);
    const composer = () =>
      screen.getByPlaceholderText(
        "Describe the feature or answer the agent...",
      ) as HTMLTextAreaElement;
    fireEvent.change(composer(), { target: { value: "Edited after the failure" } });

    appCommandStore(featurePlanStore).setState({ loadFailed: false });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(loadFeaturesMock).toHaveBeenCalledTimes(2));
    await settleDraftRestore();
    // The edit made here wins; the other conversation's saved draft is kept.
    expect(composer().value).toBe("Edited after the failure");
    expect(appCommandStore(featurePlanStore).getState().chatDrafts.get("feature:feature-2")).toBe(
      "Second saved draft",
    );
    view.unmount();
    await waitFor(() => expect(saveComposeDraftMock).toHaveBeenCalled());
    expect(saveComposeDraftMock.mock.calls.at(-1)![3]).toEqual({
      "feature:feature-1": "Edited after the failure",
      "feature:feature-2": "Second saved draft",
    });
    expect(deleteComposeDraftMock).not.toHaveBeenCalled();
  });

  test("leaving before the plans load lays edits over the saved record", async () => {
    loadFeaturesMock.mockResolvedValueOnce(false);
    getComposeDraftMock.mockResolvedValueOnce({
      draftKey: "feature-chat:project-1:all",
      ownerType: "project",
      ownerId: "project-1",
      value: { "feature:feature-2": "Other conversation" },
      revision: 2,
      updatedAt: NOW,
    });
    seedStores(chatFeature());
    const view = renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    fireEvent.change(screen.getByPlaceholderText("Describe the feature or answer the agent..."), {
      target: { value: "Unsaved edit" },
    });
    view.unmount();
    await waitFor(() => expect(saveComposeDraftMock).toHaveBeenCalled());
    expect(saveComposeDraftMock.mock.calls.at(-1)![3]).toEqual({
      "feature:feature-1": "Unsaved edit",
      "feature:feature-2": "Other conversation",
    });
  });

  test("a failed draft read never writes the record", async () => {
    getComposeDraftMock.mockRejectedValueOnce(new Error("draft store offline"));
    seedStores(chatFeature());
    const view = renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    await settleDraftRestore();
    fireEvent.change(screen.getByPlaceholderText("Describe the feature or answer the agent..."), {
      target: { value: "Kept in memory" },
    });
    view.unmount();
    await settleDraftRestore();
    expect(saveComposeDraftMock).not.toHaveBeenCalled();
    expect(deleteComposeDraftMock).not.toHaveBeenCalled();
  });

  test("waits for feature loading before restoring and persisting backend drafts", async () => {
    const featureLoad = deferred<boolean>();
    loadFeaturesMock.mockImplementationOnce(() => featureLoad.promise);
    getComposeDraftMock.mockResolvedValueOnce({
      draftKey: "feature-chat:project-1:all",
      ownerType: "project",
      ownerId: "project-1",
      value: { "feature:feature-1": "Wait for features" },
      revision: 2,
      updatedAt: NOW,
    });
    seedStores(chatFeature());
    const draftSave = installControlledTimeout(FEATURE_CHAT_DRAFT_SAVE_DELAY_MS, {
      label: "feature chat draft save",
    });
    try {
      renderInAppCommandScope(<FeaturesView projectId="project-1" />);
      await waitFor(() => expect(getComposeDraftMock).toHaveBeenCalled());
      await settleDraftRestore();
      // Hydration waits for the feature load, so no save is armed before it.
      expect(draftSave.pendingCount()).toBe(0);
      expect(deleteComposeDraftMock).not.toHaveBeenCalled();

      featureLoad.resolve(true);
      await waitFor(() =>
        expect(
          (
            screen.getByPlaceholderText(
              "Describe the feature or answer the agent...",
            ) as HTMLTextAreaElement
          ).value,
        ).toBe("Wait for features"),
      );
      // Once the features load, the restored drafts hydrate and a save arms.
      await waitFor(() => expect(draftSave.pendingCount()).toBe(1));
    } finally {
      cleanup();
      draftSave.restore();
    }
  });

  test("restores feature chat drafts from backend persistence", async () => {
    getComposeDraftMock.mockResolvedValueOnce({
      draftKey: "feature-chat:project-1:all",
      ownerType: "project",
      ownerId: "project-1",
      value: { "feature:feature-1": "Recovered backend draft" },
      revision: 2,
      updatedAt: NOW,
    });
    seedStores(chatFeature());

    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    await waitFor(() =>
      expect(
        (
          screen.getByPlaceholderText(
            "Describe the feature or answer the agent...",
          ) as HTMLTextAreaElement
        ).value,
      ).toBe("Recovered backend draft"),
    );
  });

  test("flushes a changed feature chat draft when the view unmounts before debounce", async () => {
    seedStores(chatFeature());
    const view = renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    const composer = screen.getByPlaceholderText("Describe the feature or answer the agent...");

    fireEvent.change(composer, { target: { value: "Persist before unmount" } });
    view.unmount();

    await waitFor(() =>
      expect(saveComposeDraftMock).toHaveBeenCalledWith(
        "feature-chat:project-1:all",
        "project",
        "project-1",
        { "feature:feature-1": "Persist before unmount" },
        // 0 because hydration found no stored draft, and hydration is ordered
        // ahead of this save. It used to assert 1: the save ran before hydration
        // published, inheriting the cursor a previous mount had left behind.
        0,
      ),
    );
  });

  test("restores an unfinished feature message after remounting", () => {
    seedStores(chatFeature());
    const view = renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    const composer = screen.getByPlaceholderText("Describe the feature or answer the agent...");

    fireEvent.change(composer, { target: { value: "A half-finished feature message" } });
    view.unmount();
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    expect(
      (
        screen.getByPlaceholderText(
          "Describe the feature or answer the agent...",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("A half-finished feature message");
  });

  test("restores an unfinished story message after remounting and reopening the story", () => {
    seedStores(featureWithStories());
    const view = renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    openStory();
    const composer = screen.getByPlaceholderText(
      "Refine the story, description, or acceptance criteria...",
    );

    fireEvent.change(composer, { target: { value: "Keep this story thought" } });
    view.unmount();
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    openStory();

    expect(
      (
        screen.getByPlaceholderText(
          "Refine the story, description, or acceptance criteria...",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("Keep this story thought");
  });

  test("keeps feature drafts isolated while switching conversations", async () => {
    seedStores([
      chatFeature({ id: "feature-1", title: "First Feature", order: 0 }),
      chatFeature({ id: "feature-2", title: "Second Feature", order: 1 }),
    ]);
    appCommandStore(featurePlanStore).setState({
      chatDrafts: new Map([
        ["feature:feature-1", "first feature draft"],
        ["feature:feature-2", "second feature draft"],
      ]),
    });
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    expect(
      (
        screen.getByPlaceholderText(
          "Describe the feature or answer the agent...",
        ) as HTMLTextAreaElement
      ).value,
    ).toBe("first feature draft");
    fireEvent.click(screen.getByRole("button", { name: /Second Feature/ })!);
    await waitFor(() =>
      expect(
        (
          screen.getByPlaceholderText(
            "Describe the feature or answer the agent...",
          ) as HTMLTextAreaElement
        ).value,
      ).toBe("second feature draft"),
    );
    fireEvent.click(screen.getByRole("button", { name: /First Feature/ })!);
    await waitFor(() =>
      expect(
        (
          screen.getByPlaceholderText(
            "Describe the feature or answer the agent...",
          ) as HTMLTextAreaElement
        ).value,
      ).toBe("first feature draft"),
    );
  });

  test("clears only the submitted feature and story drafts", async () => {
    seedStores(chatFeature());
    seedExistingCodexEnvironment();
    appCommandStore(featurePlanStore).setState({
      chatDrafts: new Map([
        ["feature:feature-1", "send feature"],
        ["feature:other", "leave feature"],
      ]),
    });
    const first = renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    await agentsReady();
    fireEvent.click(screen.getByTitle("Send message"));
    await waitFor(() =>
      expect(startPlanningMock).toHaveBeenCalledWith(
        "feature-1",
        "feature",
        "send feature",
        undefined,
        "codex",
      ),
    );
    expect(appCommandStore(featurePlanStore).getState().getChatDraft("feature:feature-1")).toBe("");
    expect(appCommandStore(featurePlanStore).getState().getChatDraft("feature:other")).toBe(
      "leave feature",
    );
    first.unmount();

    seedStores(
      featureWithStories({
        codexEnvironmentId: "env-feature",
        codexSessionId: "session-existing",
      }),
    );
    seedExistingCodexEnvironment();
    appCommandStore(featurePlanStore).setState({
      chatDrafts: new Map([
        ["feature:feature-1:story:story-1", "send story"],
        ["feature:feature-1", "leave chat"],
      ]),
    });
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    openStory();
    await agentsReady();
    fireEvent.click(screen.getByTitle("Send message"));

    await waitFor(() =>
      expect(startPlanningMock).toHaveBeenCalledWith(
        "feature-1",
        "story",
        "send story",
        "story-1",
        "codex",
      ),
    );
    expect(
      appCommandStore(featurePlanStore).getState().getChatDraft("feature:feature-1:story:story-1"),
    ).toBe("");
    expect(appCommandStore(featurePlanStore).getState().getChatDraft("feature:feature-1")).toBe(
      "leave chat",
    );
  });

  test("restores the exact feature draft and reports a rejected planning start", async () => {
    startPlanningMock.mockResolvedValueOnce(undefined as never);
    seedStores(chatFeature());
    appCommandStore(featurePlanStore).setState({
      chatDrafts: new Map([["feature:feature-1", "  keep my exact wording  "]]),
    });
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    await agentsReady();
    fireEvent.click(screen.getByTitle("Send message"));

    await waitFor(() =>
      expect(startPlanningMock).toHaveBeenCalledWith(
        "feature-1",
        "feature",
        "keep my exact wording",
        undefined,
        "codex",
      ),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByPlaceholderText(
            "Describe the feature or answer the agent...",
          ) as HTMLTextAreaElement
        ).value,
      ).toBe("  keep my exact wording  "),
    );
    expect(mockToastError).toHaveBeenCalledWith("Feature planning failed to start", {
      description: "The backend refused the planning request.",
    });
  });

  test("restores the exact story draft and reports a rejected refinement start", async () => {
    startPlanningMock.mockResolvedValueOnce(undefined as never);
    seedStores(featureWithStories());
    appCommandStore(featurePlanStore).setState({
      chatDrafts: new Map([["feature:feature-1:story:story-1", "  preserve story spacing  "]]),
    });
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    openStory();

    await agentsReady();
    fireEvent.click(screen.getByTitle("Send message"));

    await waitFor(() =>
      expect(startPlanningMock).toHaveBeenCalledWith(
        "feature-1",
        "story",
        "preserve story spacing",
        "story-1",
        "codex",
      ),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByPlaceholderText(
            "Refine the story, description, or acceptance criteria...",
          ) as HTMLTextAreaElement
        ).value,
      ).toBe("  preserve story spacing  "),
    );
    expect(mockToastError).toHaveBeenCalledWith("Story refinement failed to start", {
      description: "The backend refused the planning request.",
    });
  });
});

describe("FeaturesView backend-owned planning controls", () => {
  test("projects active planning as working and blocks compose and refresh", () => {
    seedStores(chatFeature({ planning: planningRecord() }));

    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    expect(screen.getByText("Agent is working...")).toBeTruthy();
    expect(screen.getByTitle("Send message").hasAttribute("disabled")).toBe(true);
    const refresh = screen.getByTitle("Refresh planning status");
    expect(refresh.hasAttribute("disabled")).toBe(true);
    fireEvent.click(refresh);
    expect(loadFeaturesMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Check again" }) === null).toBe(true);
  });

  test("shows failed planning recovery and wires retry and stop", async () => {
    seedStores(
      chatFeature({
        title: "Search feature",
        planning: planningRecord({
          phase: "failed",
          failure: {
            code: "provider",
            message: "Codex bridge disconnected",
            occurredAt: NOW,
            retryPhase: "running",
          },
        }),
      }),
    );

    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    expect(screen.getByRole("alert").textContent).toContain(
      "Search feature: Codex bridge disconnected",
    );
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(retryPlanningMock).toHaveBeenCalledWith("feature-1"));
    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    await waitFor(() => expect(cancelPlanningMock).toHaveBeenCalledWith("feature-1"));
  });

  test("reports retry and stop failures from the planning recovery controls", async () => {
    retryPlanningMock.mockResolvedValueOnce(undefined as never);
    cancelPlanningMock.mockResolvedValueOnce(false);
    seedStores(
      chatFeature({
        planning: planningRecord({
          phase: "failed",
          failure: {
            code: "provider",
            message: "Planning needs attention",
            occurredAt: NOW,
            retryPhase: "running",
          },
        }),
      }),
    );
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Feature planning retry failed", {
        description: "The backend refused the retry request.",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop waiting" }));
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Failed to stop feature planning", {
        description: "The backend did not cancel the planning request.",
      }),
    );
  });

  test("refreshes idle planning state and reports refresh failure", async () => {
    seedStores(chatFeature());
    loadFeaturesMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    fireEvent.click(screen.getByTitle("Refresh planning status"));

    await waitFor(() => expect(loadFeaturesMock).toHaveBeenCalledTimes(2));
    expect(mockToastError).toHaveBeenCalledWith("Failed to refresh feature planning", {
      description: "The latest backend state could not be loaded.",
    });
  });
});

describe("FeaturesView conversation ordering", () => {
  test("shows the feature with the most recent user message first", () => {
    seedStores([
      featureWithStories({
        id: "feature-old",
        title: "Older user message",
        order: 0,
        messages: [
          {
            id: "old-user",
            role: "user",
            content: "An older request",
            createdAt: "2026-01-02T00:00:00.000Z",
          },
          {
            id: "new-assistant",
            role: "assistant",
            content: "A newer assistant reply",
            createdAt: "2026-01-04T00:00:00.000Z",
          },
        ],
      }),
      featureWithStories({
        id: "feature-recent",
        title: "Recent user message",
        order: 1,
        messages: [
          {
            id: "recent-user",
            role: "user",
            content: "The latest request",
            createdAt: "2026-01-03T00:00:00.000Z",
          },
        ],
      }),
    ]);

    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    const featureButtons = within(screen.getByRole("complementary"))
      .getAllByRole("button")
      .filter((button) => button.textContent?.includes("user message"));
    expect(featureButtons.map((button) => button.textContent)).toEqual([
      expect.stringContaining("Recent user message"),
      expect.stringContaining("Older user message"),
    ]);
  });

  test("uses the latest valid user timestamp across multiple messages", () => {
    seedStores([
      featureWithStories({
        id: "feature-a",
        title: "Feature A",
        order: 5,
        messages: [
          { id: "a-1", role: "user", content: "old", createdAt: "2026-01-02T00:00:00.000Z" },
          { id: "a-bad", role: "user", content: "bad", createdAt: "not-a-date" },
          { id: "a-2", role: "user", content: "new", createdAt: "2026-01-05T00:00:00.000Z" },
        ],
      }),
      featureWithStories({
        id: "feature-b",
        title: "Feature B",
        order: 0,
        messages: [
          { id: "b-1", role: "user", content: "middle", createdAt: "2026-01-04T00:00:00.000Z" },
        ],
      }),
    ]);

    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    const buttons = within(screen.getByRole("complementary"))
      .getAllByRole("button")
      .filter((button) => button.textContent?.startsWith("Feature "));
    expect(buttons.map((button) => button.textContent?.slice(0, 9))).toEqual([
      "Feature A",
      "Feature B",
    ]);
  });

  test("falls back to persisted order for tied, missing, and invalid user timestamps", () => {
    seedStores([
      featureWithStories({
        id: "valid-later-order",
        title: "Valid later order",
        order: 5,
        messages: [
          { id: "v1", role: "user", content: "same", createdAt: "2026-01-03T00:00:00.000Z" },
        ],
      }),
      featureWithStories({
        id: "valid-earlier-order",
        title: "Valid earlier order",
        order: 1,
        messages: [
          { id: "v2", role: "user", content: "same", createdAt: "2026-01-03T00:00:00.000Z" },
        ],
      }),
      featureWithStories({
        id: "invalid-later-order",
        title: "Invalid later order",
        order: 2,
        messages: [{ id: "i1", role: "user", content: "bad", createdAt: "invalid" }],
      }),
      featureWithStories({
        id: "missing-earlier-order",
        title: "Missing earlier order",
        order: 0,
        messages: [{ id: "assistant", role: "assistant", content: "reply", createdAt: NOW }],
      }),
    ]);

    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    const titles = [
      "Valid earlier order",
      "Valid later order",
      "Missing earlier order",
      "Invalid later order",
    ];
    const ordered = within(screen.getByRole("complementary"))
      .getAllByRole("button")
      .map((button) => titles.find((title) => button.textContent?.includes(title)))
      .filter(Boolean);
    expect(ordered).toEqual(titles);
  });

  test("filters other projects and does not let nested story activity change feature order", () => {
    seedStores([
      featureWithStories({
        id: "feature-first",
        title: "First project feature",
        order: 0,
        stories: [
          makeStory({
            messages: [
              {
                id: "story-new",
                role: "user",
                content: "nested activity",
                createdAt: "2026-01-09T00:00:00.000Z",
              },
            ],
          }),
        ],
      }),
      featureWithStories({
        id: "feature-second",
        title: "Second project feature",
        order: 1,
      }),
      featureWithStories({
        id: "other-project",
        projectId: "project-2",
        title: "Other project feature",
        order: 0,
        messages: [
          {
            id: "other-new",
            role: "user",
            content: "newest",
            createdAt: "2026-01-10T00:00:00.000Z",
          },
        ],
      }),
    ]);

    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    expect(screen.queryByText("Other project feature") === null).toBe(true);
    const buttons = within(screen.getByRole("complementary"))
      .getAllByRole("button")
      .filter((button) => button.textContent?.includes("project feature"));
    expect(buttons.map((button) => button.textContent)).toEqual([
      expect.stringContaining("First project feature"),
      expect.stringContaining("Second project feature"),
    ]);
  });

  test("retains the selected feature when message activity reorders the list", async () => {
    const featureA = featureWithStories({
      id: "feature-a",
      title: "Feature A",
      stories: [],
      status: "collecting",
      order: 0,
    });
    const featureB = featureWithStories({
      id: "feature-b",
      title: "Feature B",
      order: 1,
      messages: [
        { id: "b-old", role: "user", content: "old", createdAt: "2026-01-02T00:00:00.000Z" },
      ],
    });
    seedStores([featureA, featureB]);
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    fireEvent.click(screen.getByRole("button", { name: /Feature B/ }));
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Stories" }).getAttribute("aria-selected")).toBe(
        "true",
      );
    });

    act(() => {
      appCommandStore(featurePlanStore).setState({
        features: [
          {
            ...featureA,
            messages: [
              {
                id: "a-new",
                role: "user",
                content: "new",
                createdAt: "2026-01-05T00:00:00.000Z",
              },
            ],
          },
          featureB,
        ],
      });
    });

    const buttons = within(screen.getByRole("complementary"))
      .getAllByRole("button")
      .filter((button) => button.textContent?.startsWith("Feature "));
    expect(buttons[0]?.textContent).toContain("Feature A");
    expect(screen.getByRole("tab", { name: "Stories" }).getAttribute("aria-selected")).toBe("true");
  });
});

describe("FeaturesView lifecycle and navigation", () => {
  test("shows loading state instead of a false empty state while feature loading is pending", async () => {
    seedStores([]);
    appCommandStore(featurePlanStore).setState({ isLoading: true });
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    expect(screen.getByRole("status", { name: "Loading features" })).toBeTruthy();
    expect(screen.queryByText("Create a feature to start discovery.") === null).toBe(true);
    expect(screen.queryByText("Select or create a feature.") === null).toBe(true);

    act(() => appCommandStore(featurePlanStore).setState({ isLoading: false }));
    await waitFor(() =>
      expect(screen.getByText("Create a feature to start discovery.")).toBeTruthy(),
    );
    expect(screen.getByText("Select or create a feature.")).toBeTruthy();
  });

  test("loads each project, filters the rerendered project, and renders the empty state", async () => {
    seedStores([]);
    const view = renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    expect(screen.getByText("Create a feature to start discovery.")).toBeTruthy();
    expect(screen.getByText("Select or create a feature.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "New feature" })).toBeTruthy();
    await waitFor(() => expect(loadFeaturesMock).toHaveBeenCalledWith("project-1"));

    act(() => {
      appCommandStore(featurePlanStore).setState({
        features: [
          featureWithStories({
            id: "project-1-feature",
            title: "Project one",
            projectId: "project-1",
          }),
          featureWithStories({
            id: "project-2-feature",
            title: "Project two",
            projectId: "project-2",
          }),
        ],
      });
    });
    view.rerender(<FeaturesView projectId="project-2" />);

    await waitFor(() => expect(loadFeaturesMock).toHaveBeenCalledWith("project-2"));
    expect(screen.getByRole("button", { name: /Project two/ })).toBeTruthy();
    expect(screen.queryByText("Project one") === null).toBe(true);
  });

  test("creates and selects a new feature while preserving the chat default", async () => {
    seedStores([]);
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    fireEvent.click(screen.getByRole("button", { name: "New feature" }));

    await waitFor(() => expect(createFeatureMock).toHaveBeenCalledWith("project-1"));
    await waitFor(() => expect(screen.getByText("new feature")).toBeTruthy());
    expect(screen.getByRole("tab", { name: "Chat" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Stories" }).hasAttribute("disabled")).toBe(true);
  });

  test("leaves the current selection unchanged when feature creation returns no id", async () => {
    createFeatureMock.mockImplementationOnce(async () => undefined);
    seedStores(featureWithStories({ title: "Existing feature" }));
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    fireEvent.click(screen.getByRole("button", { name: "New feature" }));

    await waitFor(() => expect(createFeatureMock).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("button", { name: /Existing feature/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Stories" }).getAttribute("aria-selected")).toBe("true");
  });

  test("selects chat or stories according to the selected feature", async () => {
    seedStores([
      featureWithStories({
        id: "without",
        title: "Without stories",
        stories: [],
        status: "collecting",
        order: 0,
      }),
      featureWithStories({ id: "with", title: "With stories", order: 1 }),
    ]);
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    expect(screen.getByRole("tab", { name: "Chat" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /With stories/ })!);
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Stories" }).getAttribute("aria-selected")).toBe(
        "true",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: /Without stories/ })!);
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Chat" }).getAttribute("aria-selected")).toBe("true"),
    );
  });

  test("opens each story once and closes it with its close control", async () => {
    seedStores(
      featureWithStories({
        stories: [
          makeStory({ id: "story-1", title: "Story One" }),
          makeStory({ id: "story-2", title: "Story Two" }),
        ],
      }),
    );
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Story One Story description 1 acceptance criteria",
      }),
    );
    expect(screen.getByRole("tab", { name: "Story One" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.getByRole("heading", { name: "Story One" })).toBeTruthy();

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Stories" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Story One Story description 1 acceptance criteria",
      }),
    );
    expect(screen.getAllByRole("tab", { name: "Story One" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Close Story One" }));
    await waitFor(() =>
      expect(screen.queryByRole("tab", { name: "Story One" }) === null).toBe(true),
    );
    expect(screen.getByRole("tab", { name: "Stories" }).getAttribute("aria-selected")).toBe("true");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Story Two Story description 1 acceptance criteria",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Close Story Two" }));
    await waitFor(() =>
      expect(screen.queryByRole("tab", { name: "Story Two" }) === null).toBe(true),
    );
  });

  test("recovers when the active story is removed without changing the feature id", async () => {
    const feature = featureWithStories({
      stories: [
        makeStory({ id: "story-1", title: "Story One" }),
        makeStory({ id: "story-2", title: "Story Two" }),
      ],
    });
    seedStores(feature);
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    fireEvent.click(screen.getByRole("button", { name: /Story One/ }));

    act(() => {
      appCommandStore(featurePlanStore).setState({
        features: [{ ...feature, stories: [feature.stories[1]!] }],
      });
    });

    await waitFor(() =>
      expect(screen.queryByRole("tab", { name: "Story One" }) === null).toBe(true),
    );
    expect(screen.getByRole("tab", { name: "Stories" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: /Story Two/ })).toBeTruthy();
  });

  test("falls back to Chat when the selected feature loses its final story", async () => {
    const feature = featureWithStories();
    seedStores(feature);
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    expect(screen.getByRole("tab", { name: "Stories" }).getAttribute("aria-selected")).toBe("true");

    act(() => {
      appCommandStore(featurePlanStore).setState({
        features: [{ ...feature, stories: [], status: "collecting" }],
      });
    });

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Chat" }).getAttribute("aria-selected")).toBe("true"),
    );
    expect(screen.getByRole("tab", { name: "Stories" }).hasAttribute("disabled")).toBe(true);
  });

  test("renders blank-title and story-count boundaries", () => {
    seedStores([
      featureWithStories({ id: "empty", title: "", status: "collecting", stories: [], order: 0 }),
      featureWithStories({
        id: "one",
        title: "One story feature",
        stories: [makeStory()],
        order: 1,
      }),
      featureWithStories({
        id: "two",
        title: "Two story feature",
        stories: [makeStory({ id: "one" }), makeStory({ id: "two" })],
        order: 2,
      }),
    ]);
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    const blankButton = screen.getByText("new feature").closest("button")!;
    expect(blankButton.textContent).not.toContain("0 stor");
    expect(screen.getByRole("button", { name: /One story feature/ })?.textContent).toContain(
      "1 story",
    );
    expect(screen.getByRole("button", { name: /Two story feature/ })?.textContent).toContain(
      "2 stories",
    );
  });

  test("truncates visible story titles beyond 24 characters and exposes the full name", async () => {
    const exact = "123456789012345678901234";
    const long = `${exact}5`;
    seedStores(
      featureWithStories({
        stories: [makeStory({ id: "exact", title: exact }), makeStory({ id: "long", title: long })],
      }),
    );
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);

    fireEvent.click(
      screen.getByRole("button", {
        name: `${exact} Story description 1 acceptance criteria`,
      }),
    );
    expect(screen.getByRole("tab", { name: exact }).textContent).toBe(exact);
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Stories" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: `${long} Story description 1 acceptance criteria`,
      }),
    );
    expect(screen.getByRole("tab", { name: long }).textContent).toBe(`${exact}...`);
  });
});

describe("NativeStyleChatPanel", () => {
  function renderPanel(overrides: Partial<Parameters<typeof NativeStyleChatPanel>[0]> = {}) {
    const props: Parameters<typeof NativeStyleChatPanel>[0] = {
      messages: [],
      stripState: stripFeaturePlannerStateBlocks,
      persistKey: "panel-key",
      draft: "",
      setDraft: mock(() => undefined),
      isRunning: false,
      loadingText: "Working...",
      placeholder: "Type a message",
      onSend: mock(() => undefined),
      ...overrides,
    };
    return { ...renderInAppCommandScope(<NativeStyleChatPanel {...props} />), props };
  }

  test("strips planner state, drops empty messages, and wires normalized message metadata", () => {
    renderPanel({
      messages: [
        {
          id: "visible",
          role: "user",
          content: `Visible reply
<feature_planner_state>{"phase":"collecting"}</feature_planner_state>`,
          createdAt: "2026-01-02T00:00:00.000Z",
        },
        {
          id: "state-only",
          role: "assistant",
          content: `<feature_planner_state>{"phase":"collecting"}</feature_planner_state>`,
          createdAt: "2026-01-02T00:00:01.000Z",
        },
        {
          id: "second",
          role: "assistant",
          content: "Second reply",
          createdAt: "2026-01-02T00:00:02.000Z",
          modelId: "gpt-5.3-codex",
        },
      ],
    });

    expect(screen.getByTestId("native-message-visible").textContent).toBe("Visible reply");
    expect(screen.queryByTestId("native-message-state-only") === null).toBe(true);
    expect(screen.getByTestId("native-message-second").dataset.previousId).toBe("visible");
    // The panel opts into block-level continuity, so an empty assistant
    // placeholder cannot become a row's attribution anchor.
    expect(screen.getByTestId("virtualized-list").dataset.hasPreviousResolver).toBe("true");
    expect(screen.getByTestId("native-message-second").dataset.modelId).toBe("gpt-5.3-codex");
    expect(screen.getByTestId("native-message-visible").parentElement?.dataset.itemKey).toBe(
      "visible",
    );
    expect(useVirtuosoScrollStateMock).toHaveBeenCalledWith({
      isActive: true,
      persistKey: "panel-key",
      activation: "latest",
    });
  });

  test("uses the story-state stripper for story conversations", () => {
    renderPanel({
      stripState: stripStoryRefinementStateBlocks,
      messages: [
        {
          id: "story-message",
          role: "assistant",
          content: `Refined.
<story_refinement>{"storyId":"story-1"}</story_refinement>`,
          createdAt: NOW,
        },
      ],
    });

    expect(screen.getByTestId("native-message-story-message").textContent).toBe("Refined.");
  });

  test("shows the scroll accessory only away from the bottom", () => {
    useVirtuosoScrollStateMock.mockImplementationOnce(() => ({
      isAtBottom: false,
      isAtBottomRef: { current: false },
      scrollToBottom: scrollToBottomMock,
      virtuosoRef: { current: null },
      scrollProps: {},
    }));
    renderPanel();

    fireEvent.click(screen.getByRole("button", { name: "Scroll to bottom of conversation" }));
    expect(scrollToBottomMock).toHaveBeenCalledTimes(1);
  });

  test("omits the scroll accessory while already at the bottom", () => {
    renderPanel();

    expect(
      screen.queryByRole("button", {
        name: "Scroll to bottom of conversation",
      }) === null,
    ).toBe(true);
  });

  test("wires optional refresh and disables it while running", () => {
    const onRefresh = mock(() => undefined);
    const view = renderPanel({ onRefresh });

    fireEvent.click(screen.getByTitle("Refresh planning status"));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    view.rerender(<NativeStyleChatPanel {...view.props} isRunning />);
    const refresh = screen.getByTitle("Refresh planning status");
    expect(refresh.hasAttribute("disabled")).toBe(true);
    fireEvent.click(refresh);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Working...")).toBeTruthy();

    view.rerender(<NativeStyleChatPanel {...view.props} onRefresh={undefined} />);
    expect(screen.queryByTitle("Refresh planning status") === null).toBe(true);
  });

  test("sends the original draft by button and Enter but not Shift+Enter", () => {
    const onSend = mock(() => undefined);
    const setDraft = mock(() => undefined);
    renderPanel({ draft: "  hello  ", onSend, setDraft });
    const textarea = screen.getByPlaceholderText("Type a message");

    fireEvent.change(textarea, { target: { value: "changed" } });
    expect(setDraft).toHaveBeenCalledWith("changed");
    fireEvent.click(screen.getByTitle("Send message"));
    fireEvent.keyDown(textarea, { key: "Enter" });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });

    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onSend).toHaveBeenNthCalledWith(1, "  hello  ");
    expect(onSend).toHaveBeenNthCalledWith(2, "  hello  ");
  });

  test("blocks whitespace and running drafts", () => {
    const whitespaceSend = mock(() => undefined);
    const first = renderPanel({ draft: "   ", onSend: whitespaceSend });
    const whitespaceButton = screen.getByTitle("Send message");
    expect(whitespaceButton.hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(screen.getByPlaceholderText("Type a message"), { key: "Enter" });
    expect(whitespaceSend).not.toHaveBeenCalled();

    first.unmount();
    const runningSend = mock(() => undefined);
    renderPanel({ draft: "ready", onSend: runningSend, isRunning: true });
    const runningButton = screen.getByTitle("Send message");
    expect(runningButton.hasAttribute("disabled")).toBe(true);
    fireEvent.click(runningButton);
    fireEvent.keyDown(screen.getByPlaceholderText("Type a message"), { key: "Enter" });
    expect(runningSend).not.toHaveBeenCalled();
  });
});

describe("FeaturesView ticket actions", () => {
  test("offers conversion for legacy stories without launching a plan", () => {
    seedStores(featureWithStories());
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    expect(screen.getByRole("button", { name: "Convert to tickets" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Build" }) === null).toBe(true);
    expect(startFeaturePlanBuildMock).not.toHaveBeenCalled();
  });
  test("each linked story has its own build action and reads the current board title", async () => {
    seedStores(
      featureWithStories({
        stories: [
          makeStory({ ticketId: "task-1" }),
          makeStory({ id: "story-2", ticketId: "task-2" }),
        ],
      }),
    );
    appCommandStore(kanbanStore).setState({
      tasks: [makeTask(), makeTask({ id: "task-2", title: "Second", status: "in-progress" })],
    });
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    expect(screen.getByRole("button", { name: "Build Task" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Build Second" })).toBeTruthy();
    const picker = screen.getByRole("button", { name: "Planning agent" });
    await waitFor(() => expect(picker.textContent).toContain("Codex"));
    fireEvent.keyDown(picker, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Claude Code" }));
    await waitFor(() => expect(picker.textContent).toContain("Claude Code"));
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Chat" }), { button: 0 });
    fireEvent.change(
      await screen.findByPlaceholderText("Describe the feature or answer the agent..."),
      {
        target: { value: "Plan the next story" },
      },
    );
    fireEvent.click(screen.getByTitle("Send message"));
    await waitFor(() =>
      expect(startPlanningMock).toHaveBeenCalledWith(
        "feature-1",
        "feature",
        "Plan the next story",
        undefined,
        "claude",
      ),
    );
    expect(startFeaturePlanBuildMock).not.toHaveBeenCalled();
  });
  test("waits for the agent list before sending, then plans with the only eligible agent", async () => {
    const answer = deferred<AgentOption[]>();
    listFeatureAgentsMock.mockImplementation(() => answer.promise);
    seedStores(featureWithStories({ status: "collecting", stories: [] }));
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    const picker = screen.getByRole("button", { name: "Planning agent" });
    expect(picker.textContent).toContain("Loading agents");
    fireEvent.change(
      await screen.findByPlaceholderText("Describe the feature or answer the agent..."),
      { target: { value: "Plan it" } },
    );
    fireEvent.click(screen.getByTitle("Send message"));
    expect(startPlanningMock).not.toHaveBeenCalled();
    await act(async () => answer.resolve([{ agent: "claude", tier: "enforced" }]));
    await waitFor(() => expect(picker.textContent).toContain("Claude Code"));
    fireEvent.click(screen.getByTitle("Send message"));
    await waitFor(() =>
      expect(startPlanningMock).toHaveBeenCalledWith(
        "feature-1",
        "feature",
        "Plan it",
        undefined,
        "claude",
      ),
    );
  });

  test("a failed agent list is an error with a retry, not an empty list", async () => {
    listFeatureAgentsMock.mockImplementationOnce(async () => {
      throw new Error("backend offline");
    });
    seedStores(featureWithStories());
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    expect((await screen.findByRole("alert")).textContent).toBe("Could not load planning agents.");
    const picker = screen.getByRole("button", { name: "Planning agent" });
    expect(picker.textContent).toContain("Agents unavailable");
    expect(picker.textContent).not.toContain("No eligible agents");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(picker.textContent).toContain("Codex"));
    expect(screen.queryByText("Could not load planning agents.") === null).toBe(true);
    expect(listFeatureAgentsMock).toHaveBeenCalledTimes(2);
  });

  test("shows each agent's read-only caveat in the menu and on the picker", async () => {
    listFeatureAgentsMock.mockImplementation(async () => [
      { agent: "codex", tier: "enforced" },
      { agent: "claude", tier: "advisory", reason: "Sandbox unavailable on this host." },
      { agent: "opencode", tier: "provider-configured" },
    ]);
    seedStores(featureWithStories({ agent: "claude" }));
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    const picker = screen.getByRole("button", { name: "Planning agent" });
    await waitFor(() => expect(picker.textContent).toContain("Claude Code"));
    expect(picker.getAttribute("title")).toBe("Sandbox unavailable on this host.");
    fireEvent.keyDown(picker, { key: "Enter" });
    const claude = await screen.findByRole("menuitemradio", { name: /Claude Code/ });
    expect(claude.textContent).toContain("Sandbox unavailable on this host.");
    expect(screen.getByRole("menuitemradio", { name: /OpenCode/ }).textContent).toContain(
      "provider's configuration",
    );
    expect(screen.getByRole("menuitemradio", { name: /Codex/ }).textContent).toBe("Codex");
  });

  test("an open story tab follows a rename on the board", async () => {
    seedStores(
      featureWithStories({ stories: [makeStory({ title: "Old title", ticketId: "task-1" })] }),
    );
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    fireEvent.click(screen.getByRole("button", { name: /^Task / }));
    expect(screen.getByRole("tab", { name: "Task" })).toBeTruthy();
    act(() => appCommandStore(kanbanStore).setState({ tasks: [makeTask({ title: "Renamed" })] }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Renamed" })).toBeTruthy());
    expect(screen.queryByRole("tab", { name: "Old title" }) === null).toBe(true);
  });

  test("converts unlinked and deleted-ticket stories, then reloads the board and features", async () => {
    const loadTasks = mock(async () => undefined);
    seedStores(
      featureWithStories({
        stories: [makeStory({ ticketId: "task-gone" }), makeStory({ id: "story-2" })],
      }),
    );
    appCommandStore(kanbanStore).setState({
      currentProjectId: "project-1",
      tasksSource: "backend",
      taskLoadResult: "loaded",
      loadTasks: loadTasks as unknown as KanbanState["loadTasks"],
    });
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    expect(screen.getByText("2 saved stories have no Kanban ticket.")).toBeTruthy();
    loadFeaturesMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Convert to tickets" }));
    await waitFor(() => expect(convertFeatureStoriesMock).toHaveBeenCalledWith("feature-1"));
    await waitFor(() => expect(loadTasks).toHaveBeenCalledWith("project-1"));
    expect(loadFeaturesMock).toHaveBeenCalledWith("project-1");

    convertFeatureStoriesMock.mockRejectedValueOnce(new Error("planning is running"));
    fireEvent.click(screen.getByRole("button", { name: "Convert to tickets" }));
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("Could not convert stories", {
        description: "planning is running",
      }),
    );
  });

  test("a story's Build submits the linked Kanban ticket, not the story id", async () => {
    seedStores(featureWithStories({ stories: [makeStory({ ticketId: "task-1" })] }));
    appCommandStore(projectStore).setState(({ projects }) => ({
      projects: projects.map((project) => ({ ...project, localPath: "/fixture" })),
    }));
    renderInAppCommandScope(<FeaturesView projectId="project-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Build Task" }));
    expect(await screen.findByRole("dialog", { name: "Configure build" })).toBeTruthy();
    expect(startBuildMock).not.toHaveBeenCalled();
    const dialog = within(screen.getByRole("dialog", { name: "Configure build" }));
    fireEvent.click(dialog.getByRole("radio", { name: /Local/ }));
    fireEvent.click(dialog.getByRole("button", { name: "Start build" }));
    await waitFor(() =>
      expect(startBuildMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: "task-1", projectId: "project-1", createdAt: NOW }),
        "local",
        expect.any(String),
        expect.objectContaining({ openEnvironment: false }),
      ),
    );
    expect(startFeaturePlanBuildMock).not.toHaveBeenCalled();
  });
});
