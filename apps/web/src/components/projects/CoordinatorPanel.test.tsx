import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { forgetRememberedCoordinators } from "@/test/coordinator-snapshots";
import { VirtuosoMockContext } from "react-virtuoso";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import {
  coordinatorRuntimeId,
  type CoordinatorSnapshot,
  type ProjectGitStatus,
  type ProjectGitSwitchConfirmation,
} from "@orkestrator/protocol/coordinator";
import { decideUpstreamMergeOffer } from "@orkestrator/protocol/coordinator-upstream-merge";
import type { HumanPromptEntry } from "@orkestrator/protocol/human-prompts";
import type {
  NativeAgentDispatchOutcome,
  NativeAgentSessionProjection,
} from "@orkestrator/protocol/native-agent";
import type { Environment } from "@/types";
import { createNativeAgentSessionBackend } from "@/test/native-agent-session-backend";
import * as realBackend from "@/lib/backend";
import * as realNativeAgent from "@/components/native-agent";
import type { AgentMailMailboxSnapshot } from "@orkestrator/protocol/agent-mail";
import { agentMailStore } from "@/stores/agentMailStore";
import { environmentStore } from "@/stores/environmentStore";
import { configStore } from "@/stores/configStore";
import { SentFirstPrompt } from "@/components/native-agent/FirstPromptPending";
import type { CoordinatorOpeningPrompt } from "@/components/native-agent/startup-prompt-preview";
import { useCoordinatorLaunches } from "./useCoordinatorLaunches";
import { nativeComposeStore, type NativeComposeDraft } from "@/stores/nativeComposeStore";
import { useActiveCoordinatorConversationStore } from "@/stores/activeCoordinatorConversationStore";
import { projectStore } from "@/stores/projectStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { useNativeNoticeDismissalStore } from "@/stores/nativeNoticeDismissalStore";
import {
  coordinatorPaneLayoutStore,
  selectCoordinatorPaneLayout,
} from "@/stores/coordinatorPaneLayoutStore";
import {
  LEGACY_UPSTREAM_DECLINE_KEY,
  resetUpstreamCheckForTests,
} from "@/lib/coordinator-upstream-check";
import {
  clearLegacyPersistedState,
  readLegacyPersistedState,
  writeLegacyPersistedState,
} from "@/lib/legacy-local-state";
import {
  collectCoordinatorLeaves,
  focusedCoordinatorConversationId,
  moveCoordinatorConversation,
  reconcileCoordinatorLayout,
  splitCoordinatorPaneAtEdge,
} from "@/lib/coordinator-pane-layout";
import { dispatchResourceChange } from "@/lib/resource-sync";
import { resetNativeAgentSyncCapabilityForTests } from "@/hooks/useNativeAgentSession";
import * as paneTree from "./CoordinatorPaneTree";
import { createSessionKey } from "@/lib/utils";

import { portalStore } from "@/lib/portal/portal-store";
import * as nodeEvents from "@/lib/federation/node-events";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { useAppDialogStore } from "@/stores/appDialogStore";

/** Outside a node scope provider, components act for the app's command node. */
const commandNodeId = () => getWindowScope().commandScope().nodeId;

const backendSnapshot = { ...realBackend };
const nativeAgentSnapshot = { ...realNativeAgent };
let useRealAgentTab = false;
const initialConfig = appCommandStore(configStore).getState().config;
const pause = mock(async (): Promise<CoordinatorSnapshot> => {
  throw new Error("pause failed");
});
const select = mock(async (): Promise<CoordinatorSnapshot> => {
  throw new Error("select failed");
});
const resume = mock(async (): Promise<CoordinatorSnapshot> => {
  throw new Error("resume failed");
});
const createConversation = mock(async (): Promise<CoordinatorSnapshot> => {
  throw new Error("create failed");
});
const closeConversation = mock(async (): Promise<CoordinatorSnapshot> => {
  throw new Error("close failed");
});
const clearStandingInstruction = mock(
  async (
    _projectId: string,
    _conversationId: string,
    _instructionId: string,
  ): Promise<CoordinatorSnapshot> => {
    throw new Error("clear failed");
  },
);
let ensuredSnapshot: CoordinatorSnapshot;
let ensuredGit: ProjectGitStatus;
let ensureFailure: Error | null = null;

const gitStatus: ProjectGitStatus = {
  projectId: "project-1",
  repositoryRoot: "/checkout",
  revision: 1,
  branch: "main",
  detached: false,
  unborn: false,
  headCommit: "a".repeat(40),
  upstream: null,
  remote: null,
  ahead: null,
  behind: null,
  remoteState: "unknown",
  fetchedAt: null,
  trackedChanges: 0,
  untrackedChanges: 0,
  conflicts: 0,
  mergeInProgress: false,
  rebaseInProgress: false,
  sequencerInProgress: false,
  operationState: "idle",
  repositoryOperationBlockedReason: null,
  branches: [{ ref: "refs/heads/main", name: "main", kind: "local" }],
  lastError: null,
};

const snapshot: CoordinatorSnapshot = {
  workspace: {
    version: 1,
    id: "coordinator-1",
    projectId: "project-1",
    executionPolicy: "coordinator-read-only",
    lifecycleState: "ready",
    conversations: [
      {
        id: "conversation-1",
        tabId: "coordinator-tab",
        logicalSessionKey: "coordinator-coordinator-1:conversation-1",
        agent: "codex",
        title: "First",
        createdAt: new Date(0).toISOString(),
        mailboxIncarnationId: "incarnation-1",
      },
    ],
    selectedConversationId: "conversation-1",
    repositoryContextRevision: 0,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    repositoryStatus: gitStatus,
  },
  projectPath: "/checkout",
  providerAvailability: {
    codex: { tier: "enforced", available: true, delegation: true },
    claude: { tier: "enforced", available: true, delegation: true },
  },
  controlMcp: { enabled: true, running: true, error: null },
  workflows: [],
};
ensuredSnapshot = snapshot;
ensuredGit = gitStatus;
const ensure = mock(async () => {
  if (ensureFailure) throw ensureFailure;
  return ensuredSnapshot;
});
const getGit = mock(async () => ensuredGit);
const switchBranch = mock(async () => ensuredGit);
const preparedSwitch: ProjectGitSwitchConfirmation = {
  token: "confirm-token",
  projectId: "project-1",
  ref: "refs/heads/feature",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  trackedChanges: 1,
  untrackedFiles: 5,
  nestedRepositories: [],
  dirtySubmodules: [],
  requiresEnhancedConfirmation: false,
};
let nextPreparedSwitch: ProjectGitSwitchConfirmation = preparedSwitch;
const prepareSwitch = mock(async (_projectId: string, ref: string) => ({
  ...nextPreparedSwitch,
  ref,
}));
const syncGit = mock(async () => ensuredGit);
const fetchGit = mock(async () => ensuredGit);
/** Conditional view reads: a stand-in owner that stamps by body identity. */
let viewRevision = 0;
let viewBody: CoordinatorSnapshot | null = null;
const getCoordinatorView = mock(
  async (
    _projectId: string,
    known: { generation: string; revision: number } | null,
  ): Promise<unknown> => {
    if (ensuredSnapshot !== viewBody) {
      viewBody = ensuredSnapshot;
      viewRevision += 1;
    }
    if (known && known.generation === "view-gen" && known.revision === viewRevision) {
      return { status: "unchanged", generation: "view-gen", revision: viewRevision };
    }
    return {
      status: "snapshot",
      generation: "view-gen",
      revision: viewRevision,
      snapshot: viewBody,
    };
  },
);
const assignAgent = mock(async () => ensuredSnapshot);

const firstUpstreamTip = "b".repeat(40);
const checkUpstream = mock(async (): Promise<unknown> => null);

function storedLayout() {
  return selectCoordinatorPaneLayout("project-1")(
    appCommandStore(coordinatorPaneLayoutStore).getState(),
  )!;
}
const runCommand = mock(async () => undefined);
const launchEnvironmentId = coordinatorRuntimeId("coordinator-1", "conversation-1");
const launchSessionKey = createSessionKey(launchEnvironmentId, "coordinator-tab");
const openingPrompt = "Inspect the repository";
function launchProjection(
  phase: NativeAgentSessionProjection["turn"]["phase"],
  messages: unknown[] = [],
  revision = 1,
): NativeAgentSessionProjection {
  return {
    platform: "claude",
    environmentId: launchEnvironmentId,
    sessionId: "claude-session",
    connection: phase === "recovering" ? "connecting" : "connected",
    turn: { phase },
    messages,
    interactions: [],
    composerControls: [],
    capabilities: {
      attachments: { files: false, images: false },
      queue: false,
      resume: false,
      fork: false,
      slashCommands: false,
      backgroundTasks: false,
      composer: { provider: true, model: true, reasoning: true, speed: true, mode: true },
    },
    revision,
    generation: "launch-test",
  };
}
const getAgentProjection = mock(async (): Promise<NativeAgentSessionProjection> =>
  launchProjection("idle"),
);
const dispatchIntent = mock(
  async (
    input: Parameters<typeof realBackend.dispatchNativeAgentIntent>[0],
  ): Promise<NativeAgentDispatchOutcome> => ({
    outcome: "accepted" as const,
    requestId: input.requestId,
  }),
);

function prepareUnassignedLaunch() {
  const conversation = { ...snapshot.workspace.conversations[0]!, agent: undefined };
  ensuredSnapshot = {
    ...snapshot,
    workspace: { ...snapshot.workspace, conversations: [conversation] },
  };
  const assignedSnapshot: CoordinatorSnapshot = {
    ...snapshot,
    workspace: {
      ...snapshot.workspace,
      conversations: [{ ...conversation, agent: "claude" }],
    },
  };
  assignAgent.mockImplementation(async () => assignedSnapshot);
  return assignedSnapshot;
}

async function refreshCoordinator(assignedSnapshot: CoordinatorSnapshot, revision: number) {
  const reads = getCoordinatorView.mock.calls.length;
  await act(async () => {
    ensuredSnapshot = {
      ...assignedSnapshot,
      workspace: {
        ...assignedSnapshot.workspace,
        conversations: assignedSnapshot.workspace.conversations.map((conversation) => ({
          ...conversation,
          title: `Refreshed ${revision}`,
        })),
      },
    };
    dispatchResourceChange({
      resource: "coordinator",
      id: "project-1",
      projectId: "project-1",
      revision,
    });
  });
  await waitFor(() => expect(getCoordinatorView.mock.calls.length).toBeGreaterThan(reads));
  await screen.findByRole("tab", { name: `Refreshed ${revision}, Claude Code` });
}

let workerPromptsForTest: HumanPromptEntry[] = [];
const listHumanPrompts = mock(async (_ids: readonly string[]) => ({
  prompts: workerPromptsForTest,
}));
// The conversation's session as the fake backend holds it.
const sessionBackend = createNativeAgentSessionBackend({
  readProjection: () => getAgentProjection(),
});
mock.module("@/lib/backend", () => ({
  ...backendSnapshot,
  getLocalFileTree: mock(async () => []),
  getNativeAgentModelCatalog: mock(async () => [
    { platform: "claude", id: "claude-sonnet-5", label: "Claude Sonnet" },
  ]),
  ensureProjectCoordinator: ensure,
  getProjectCoordinatorView: getCoordinatorView,
  getProjectGitStatus: getGit,
  fetchProjectGit: fetchGit,
  checkCoordinatorUpstreamMerge: checkUpstream,
  switchProjectGitBranch: switchBranch,
  prepareProjectGitBranchSwitch: prepareSwitch,
  syncProjectGit: syncGit,
  pauseProjectCoordinator: pause,
  resumeProjectCoordinator: resume,
  selectCoordinatorConversation: select,
  createCoordinatorConversation: createConversation,
  closeCoordinatorConversation: closeConversation,
  clearCoordinatorStandingInstruction: clearStandingInstruction,
  listHumanPrompts,
  assignCoordinatorConversationAgent: assignAgent,
  ensureNativeAgentSession: async (
    input: Parameters<typeof realBackend.ensureNativeAgentSession>[0],
  ) => ({
    ...input,
    providerSessionId: "claude-session",
  }),
  ...sessionBackend.api,
  dismissNativeAgentSuggestedPrompt: async () => ({
    ...(await getAgentProjection()),
    suggestedPrompt: undefined,
    revision: 51,
  }),
  dispatchNativeAgentIntent: dispatchIntent,
  runUserCommand: runCommand,
}));

const renderAgentNativeTab = mock((props: Record<string, unknown>) => (
  <div
    data-testid="native-agent"
    data-tab-id={String(props.tabId ?? "")}
    data-owns-shortcuts={String(props.ownsGlobalShortcuts ?? "")}
    data-coordinator-project-id={String(props.coordinatorProjectId ?? "")}
    data-platform={String((props.data as { platform?: string } | undefined)?.platform ?? "")}
    data-available-platforms={(props.availablePlatforms as string[] | undefined)?.join(",") ?? ""}
    data-initial-prompt={
      (props.coordinatorOpeningPrompt as CoordinatorOpeningPrompt | undefined)?.text ?? ""
    }
    data-initial-model={String(props.initialAgentModel ?? "")}
    data-platform-notes={JSON.stringify(props.platformNotes ?? {})}
    data-platform-badges={JSON.stringify(props.platformBadges ?? {})}
  >
    {props.coordinatorOpeningPrompt && props.data && !props.onAssignPlatform ? (
      <button
        type="button"
        onClick={() => {
          const opening = props.coordinatorOpeningPrompt as CoordinatorOpeningPrompt;
          const settle = props.onCoordinatorOpeningPromptSettled as (requestId: string) => void;
          settle(opening.requestId);
        }}
      >
        Settle opening message
      </button>
    ) : null}
    {props.onAssignPlatform ? (
      <button
        type="button"
        onClick={() => {
          void (
            props.onAssignPlatform as (
              platform: string,
              prompt: string,
              options: Record<string, unknown>,
            ) => Promise<void>
          )("claude", "Inspect the repository", { modelId: "opus", fastMode: false }).catch(
            () => undefined,
          );
        }}
      >
        Assign claude
      </button>
    ) : null}
  </div>
));

mock.module("@/components/native-agent", () => ({
  ...nativeAgentSnapshot,
  AgentNativeTab: (props: Parameters<typeof realNativeAgent.AgentNativeTab>[0]) =>
    useRealAgentTab ? (
      <nativeAgentSnapshot.AgentNativeTab {...props} />
    ) : (
      renderAgentNativeTab(props as unknown as Record<string, unknown>)
    ),
}));

import { CoordinatorPanel } from "./CoordinatorPanel";
import { COORDINATOR_FOCUS_PROBE_MIN_INTERVAL_MS } from "./useCoordinatorPanelData";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { ProjectWorkspace } from "./ProjectWorkspace";
import { uiStore } from "@/stores";
import { appCommandStore } from "@/test/app-command-store";
import { useAsyncUtilHangWatchdog } from "@/test/async-util-hang-watchdog";

beforeEach(forgetRememberedCoordinators);

describe("CoordinatorPanel", () => {
  // Every `waitFor` here waits for a state the panel reaches (a select call, a
  // store write); Testing Library's 1 s default made a starved host's delay a
  // failure (case 1326), so it is only a hang watchdog now.
  useAsyncUtilHangWatchdog();
  beforeEach(() => {
    useRealAgentTab = false;
    resetNativeAgentSyncCapabilityForTests();
    getAgentProjection.mockReset();
    getAgentProjection.mockImplementation(async () => launchProjection("idle"));
    dispatchIntent.mockReset();
    dispatchIntent.mockImplementation(async (input) => ({
      outcome: "accepted" as const,
      requestId: input.requestId,
    }));
    appCommandStore(configStore).setState({ config: initialConfig });
    appCommandStore(nativeComposeStore)
      .getState()
      .clearDraft(createSessionKey("coordinator:coordinator-1:conversation-1", "coordinator-tab"));
    pause.mockClear();
    select.mockClear();
    resume.mockClear();
    createConversation.mockClear();
    closeConversation.mockClear();
    ensure.mockClear();
    getGit.mockClear();
    switchBranch.mockClear();
    prepareSwitch.mockClear();
    nextPreparedSwitch = preparedSwitch;
    syncGit.mockReset();
    syncGit.mockImplementation(async () => ensuredGit);
    fetchGit.mockReset();
    fetchGit.mockImplementation(async () => ensuredGit);
    getCoordinatorView.mockClear();
    viewBody = null;
    assignAgent.mockClear();
    renderAgentNativeTab.mockClear();
    ensuredSnapshot = snapshot;
    ensuredGit = gitStatus;
    ensureFailure = null;
    appCommandStore(projectStore).setState({
      projects: [
        {
          id: "project-1",
          name: "Project",
          gitUrl: "https://example.invalid/repo.git",
          localPath: "/checkout",
          addedAt: new Date(0).toISOString(),
          order: 0,
        },
      ],
    });
    appCommandStore(uiStore).setState({ projectBoardTab: "coordinator" });
    appCommandStore(nativeAgentProjectionStore).getState().reset();
    useNativeNoticeDismissalStore.getState().clear();
    appCommandStore(coordinatorPaneLayoutStore).getState().reset();
    clearLegacyPersistedState(LEGACY_UPSTREAM_DECLINE_KEY);
    resetUpstreamCheckForTests();
    checkUpstream.mockReset();
    // The backend's decision over its own fetch (`check_coordinator_upstream_merge`).
    checkUpstream.mockImplementation(async () =>
      decideUpstreamMergeOffer((await fetchGit()) as ProjectGitStatus),
    );
    runCommand.mockClear();
  });

  test("forwards the project id to the coordinator native-agent tab", async () => {
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);

    const agent = await screen.findByTestId("native-agent");
    expect(agent.closest("[data-agent-scope]")?.id).toBe("project-panel-coordinator");
    expect(agent.getAttribute("data-coordinator-project-id")).toBe("project-1");
    expect(renderAgentNativeTab.mock.calls.at(-1)?.[0]).toMatchObject({
      coordinatorProjectId: "project-1",
    });
  });

  test("publishes its focused conversation for the agent information button until unmounted", async () => {
    const view = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);

    await screen.findByTestId("native-agent");
    await waitFor(() =>
      expect(useActiveCoordinatorConversationStore.getState().active).toEqual({
        nodeId: commandNodeId(),
        projectId: "project-1",
        tabId: "coordinator-tab",
        data: {
          platform: "codex",
          environmentId: coordinatorRuntimeId("coordinator-1", "conversation-1"),
          isLocal: true,
          sessionId: undefined,
        },
      }),
    );

    view.unmount();
    expect(useActiveCoordinatorConversationStore.getState().active).toBe(null);
  });

  test("republishes a provider session ID attached after the conversation mounts", async () => {
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await waitFor(() =>
      expect(useActiveCoordinatorConversationStore.getState().active?.tabId).toBe(
        "coordinator-tab",
      ),
    );
    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [
          { ...snapshot.workspace.conversations[0]!, providerSessionId: "attached-session" },
        ],
      },
    };
    act(() =>
      dispatchResourceChange({
        resource: "coordinator",
        id: "project-1",
        projectId: "project-1",
        revision: 2,
      }),
    );
    await waitFor(() =>
      expect(useActiveCoordinatorConversationStore.getState().active?.data.sessionId).toBe(
        "attached-session",
      ),
    );
  });

  test.each([true, false])(
    "shows stored mail guidance with platform availability %s",
    async (available) => {
      const conversation = { ...snapshot.workspace.conversations[0]!, agent: undefined };
      ensuredSnapshot = {
        ...snapshot,
        workspace: { ...snapshot.workspace, conversations: [conversation] },
        ...(!available ? { providerAvailability: {} } : {}),
        workflowStore: "near-limit",
      };
      const environmentId = coordinatorRuntimeId(snapshot.workspace.id, conversation.id);
      const mailboxId = `${environmentId}\0${conversation.tabId}`;
      const mailboxIdentity = {
        mailboxId,
        projectId: snapshot.workspace.projectId,
        environmentId,
        tabId: conversation.tabId,
      };
      const counts = {
        unreadCount: 2,
        userUnseenCount: 2,
        agentUnackedCount: 2,
        pendingInjectCount: 0,
        failedInjectCount: 0,
      };
      const mailbox: AgentMailMailboxSnapshot = {
        descriptor: {
          ...mailboxIdentity,
          ...counts,
          incarnationId: conversation.mailboxIncarnationId,
          projectName: "Project",
          environmentName: "Coordinator",
          environmentStatus: "running",
          tabType: "agent-native",
          title: conversation.title,
          displayName: conversation.title,
          tabOrdinal: 1,
          agent: null,
          kind: "native",
          capabilities: { canPull: false, canSend: false, canInject: false },
          injectPolicy: "off",
          presence: "unknown",
          mutedInbound: false,
          mutedOutbound: false,
        },
        messages: ["first", "second"].map((id) => ({
          version: 1,
          id,
          threadId: `thread-${id}`,
          requestId: `request-${id}`,
          createdAt: "2026-11-05T12:00:00.000Z",
          from: { kind: "user" },
          toEnvironmentId: environmentId,
          toTabId: conversation.tabId,
          toIncarnationId: conversation.mailboxIncarnationId,
          bodyBytes: 5,
          trust: "user",
          injectDepth: 0,
          threadDepth: 0,
          placement: "stored",
          placementReason: "recipient-cannot-inject",
          revision: 1,
        })),
        total: counts.unreadCount,
        offset: 0,
        limit: 100,
        revision: 1,
      };
      appCommandStore(agentMailStore).setState({
        summary: new Map([[mailboxId, { ...mailboxIdentity, ...counts, revision: 1 }]]),
        mailboxes: new Map([[mailboxId, mailbox]]),
        refreshSummary: async () => undefined,
        refreshMailbox: async () => undefined,
      });
      try {
        renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
        expect(
          await screen.findByText(
            available
              ? "2 messages in inbox · waiting for an agent"
              : "2 messages in inbox · enable a qualified agent in Settings",
          ),
        ).toBeTruthy();
        // The panel-wide warning shares the conversation's stack instead of covering it.
        const stackOf = (label: string) =>
          screen.getByLabelText(label).closest("[data-floating-notice-stack]");
        expect(stackOf("Agent mail")).toBeTruthy();
        expect(stackOf("Work records nearly full") === stackOf("Agent mail")).toBe(true);
      } finally {
        appCommandStore(agentMailStore).setState(appCommandStore(agentMailStore).getInitialState());
      }
    },
  );

  test("an unassigned conversation offers every qualified platform and binds on first send", async () => {
    const unassignedConversation = {
      ...snapshot.workspace.conversations[0]!,
      agent: undefined,
    };
    ensuredSnapshot = {
      ...snapshot,
      workspace: { ...snapshot.workspace, conversations: [unassignedConversation] },
    };
    const assignedSnapshot: CoordinatorSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [{ ...unassignedConversation, agent: "claude" }],
      },
    };
    assignAgent.mockImplementation(async () => assignedSnapshot);

    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    const agent = await screen.findByTestId("native-agent");
    // The composer, not a locked provider: this is the state the user reported
    // as "locked to codex".
    expect(agent.getAttribute("data-platform")).toBe("");
    expect(agent.getAttribute("data-available-platforms")).toBe("claude,codex");
    const unassignedTab = screen.getByRole("tab", { name: "First, no agent chosen yet" });
    expect(unassignedTab.querySelector("svg.text-muted-foreground")).toBeTruthy();
    expect(screen.getByText("Choose agent")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
    await waitFor(() =>
      expect(assignAgent).toHaveBeenCalledWith("project-1", "conversation-1", "claude"),
    );
    const assigned = await screen.findByTestId("native-agent");
    await waitFor(() => expect(assigned.getAttribute("data-platform")).toBe("claude"));
    // The first prompt and its model reach the newly bound tab rather than
    // being discarded with the composer.
    expect(assigned.getAttribute("data-initial-prompt")).toBe("Inspect the repository");
    expect(assigned.getAttribute("data-initial-model")).toBe("opus");
  });

  test("only settlement of its own send releases the opening prompt", async () => {
    const assignedSnapshot = prepareUnassignedLaunch();
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
    await waitFor(() =>
      expect(screen.getByTestId("native-agent").getAttribute("data-platform")).toBe("claude"),
    );
    const expectPrompt = (prompt: string) =>
      expect(screen.getByTestId("native-agent").getAttribute("data-initial-prompt")).toBe(prompt);
    expectPrompt(openingPrompt);
    for (const [index, phase] of (
      ["recovering", "error", "running", "blocked", "idle"] as const
    ).entries()) {
      act(() => {
        appCommandStore(nativeAgentProjectionStore)
          .getState()
          .setProjection(
            launchSessionKey,
            launchProjection(
              phase,
              [{ id: "unrelated-row", role: "user", content: "Other prompt", parts: [] }],
              index + 1,
            ),
          );
      });
      expectPrompt(openingPrompt);
    }
    await refreshCoordinator(assignedSnapshot, 2);
    expectPrompt(openingPrompt);
    fireEvent.click(screen.getByRole("button", { name: "Settle opening message" }));
    await waitFor(() => expectPrompt(""));
    await refreshCoordinator(assignedSnapshot, 3);
    expectPrompt("");
  });

  test("the real tab dispatches the opening prompt once after a delayed authoritative read", async () => {
    useRealAgentTab = true;
    appCommandStore(configStore)
      .getState()
      .updateGlobalConfig({
        enabledAgentPlatforms: ["claude"],
        agentSettings: { defaultAgent: "claude" },
      });
    const assignedSnapshot = prepareUnassignedLaunch();
    let resolveRead!: (projection: NativeAgentSessionProjection) => void;
    const pendingRead = new Promise<NativeAgentSessionProjection>((resolve) => {
      resolveRead = resolve;
    });
    getAgentProjection.mockImplementationOnce(() => pendingRead);
    const panel = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    const input = await screen.findByRole("textbox");
    fireEvent.input(input, { target: { textContent: openingPrompt } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(getAgentProjection).toHaveBeenCalledTimes(1));
    expect(dispatchIntent).not.toHaveBeenCalled();

    await refreshCoordinator(assignedSnapshot, 2);
    panel.rerender(<CoordinatorPanel projectId="project-1" />);
    await refreshCoordinator(assignedSnapshot, 3);
    expect(dispatchIntent).not.toHaveBeenCalled();

    await act(async () => resolveRead(launchProjection("idle")));
    await waitFor(() => expect(dispatchIntent).toHaveBeenCalledTimes(1));
    expect(dispatchIntent.mock.calls[0]?.[0]).toMatchObject({
      agent: "claude",
      environmentId: launchEnvironmentId,
      logicalSessionKey: launchSessionKey,
      prompt: openingPrompt,
      requestId: expect.any(String),
    });

    // An authoritative turn after settlement cannot replay the launch.
    await refreshCoordinator(assignedSnapshot, 4);
    panel.rerender(<CoordinatorPanel projectId="project-1" />);
    act(() => {
      appCommandStore(nativeAgentProjectionStore)
        .getState()
        .setProjection(launchSessionKey, launchProjection("running", [], 2));
    });
    await refreshCoordinator(assignedSnapshot, 5);
    expect(dispatchIntent).toHaveBeenCalledTimes(1);
  });

  test("a caveat on an available platform reaches the picker, an unavailable one does not", async () => {
    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [{ ...snapshot.workspace.conversations[0]!, agent: undefined }],
      },
      providerAvailability: {
        codex: { tier: "enforced", available: true, delegation: true },
        pi: {
          tier: "enforced",
          available: true,
          reason: "Pi has no MCP client.",
          delegation: false,
        },
        cursor: {
          tier: "provider-configured",
          available: true,
          reason: "Cursor applies the restriction.",
          delegation: true,
        },
        grok: {
          tier: "advisory",
          available: false,
          reason: "Grok is only asked to comply.",
          delegation: true,
        },
      },
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    const agent = await screen.findByTestId("native-agent");
    const notes = JSON.parse(agent.getAttribute("data-platform-notes") ?? "{}");
    expect(notes.pi).toBe("Pi has no MCP client.");
    // The reason is passed as written: the tier pill says whether the boundary
    // is verified, so the note does not repeat it.
    expect(notes.cursor).toBe("Cursor applies the restriction.");
    expect(JSON.stringify(notes)).not.toContain("cannot verify");
    expect(notes.codex).toBeUndefined();
    expect(notes.grok).toBeUndefined();
    // Every available platform's tier is named, and an unavailable one has none.
    const badges = JSON.parse(agent.getAttribute("data-platform-badges") ?? "{}");
    expect(badges.codex).toMatchObject({ label: "Read-only · Enforced", tone: "positive" });
    expect(badges.pi).toMatchObject({ label: "Read-only · Enforced", tone: "positive" });
    expect(badges.cursor).toMatchObject({
      label: "Read-only · Provider-configured",
      tone: "caution",
    });
    expect(badges.cursor.description).toContain("no way for Orkestrator to verify");
    expect(badges.grok).toBeUndefined();
  });

  test("refreshes the messaging notice after config changes without remounting", async () => {
    const notice = /Delegation unavailable: agent messaging is off/;
    ensuredSnapshot = { ...snapshot, agentMessaging: { enabled: true } };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByRole("button", { name: /^Pause$/ });
    expect(screen.queryByText(notice) === null).toBe(true);
    for (const enabled of [false, true]) {
      const reads = getCoordinatorView.mock.calls.length;
      act(() => {
        ensuredSnapshot = { ...snapshot, agentMessaging: { enabled } };
        dispatchResourceChange({ resource: "config", id: "global", revision: enabled ? 2 : 1 });
      });
      await waitFor(() => expect(getCoordinatorView.mock.calls.length).toBeGreaterThan(reads));
      await waitFor(() => expect(screen.queryByText(notice) !== null).toBe(!enabled));
    }
  });

  test("says delegation is unavailable while agent messaging is off", async () => {
    const notice = /Delegation unavailable: agent messaging is off/;
    // An older backend says nothing about the setting, which is not "off".
    ensuredSnapshot = { ...snapshot, agentMessaging: undefined };
    const { unmount } = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByRole("button", { name: /^Pause$/ });
    expect(screen.queryByText(notice) === null).toBe(true);
    unmount();
    cleanup();

    ensuredSnapshot = { ...snapshot, agentMessaging: { enabled: true } };
    const second = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByRole("button", { name: /^Pause$/ });
    expect(screen.queryByText(notice) === null).toBe(true);
    second.unmount();
    cleanup();

    ensuredSnapshot = { ...snapshot, agentMessaging: { enabled: false } };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    expect(await screen.findByText(notice)).toBeTruthy();
    // It stands alongside the Control MCP warning rather than replacing it.
    expect(screen.queryByText(/Orchestration controls are unavailable/) === null).toBe(true);
    cleanup();

    ensuredSnapshot = {
      ...snapshot,
      agentMessaging: { enabled: false },
      controlMcp: { enabled: false, running: false, error: null },
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    expect(await screen.findByText(notice)).toBeTruthy();
    expect(screen.getByText(/Orchestration controls are unavailable/)).toBeTruthy();
  });

  test("explains an assigned conversation whose platform became unavailable", async () => {
    ensuredSnapshot = {
      ...snapshot,
      providerAvailability: {
        codex: {
          tier: "enforced",
          available: false,
          reason: "Codex is turned off in settings.",
          delegation: true,
        },
      },
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    expect(await screen.findByText("Codex is turned off in settings.")).toBeTruthy();
    expect(screen.getByText(/Codex is unavailable for Coordinator/)).toBeTruthy();
  });

  const behindGit = (overrides: Partial<ProjectGitStatus> = {}): ProjectGitStatus => ({
    ...gitStatus,
    upstream: "origin/main",
    upstreamCommit: firstUpstreamTip,
    remote: "origin",
    ahead: 0,
    behind: 3,
    remoteState: "fresh",
    fetchedAt: new Date(0).toISOString(),
    ...overrides,
  });
  const mergeDialog = () => screen.queryByRole("alertdialog");
  // Fetches after the panel's own fetch-on-open, which lands after first render.
  const fetchesAfterOpen = async () => {
    await waitFor(() => expect(fetchGit).toHaveBeenCalled());
    return fetchGit.mock.calls.length;
  };

  test("a node owning message sync gets the first launch without a panel fetch or merge", async () => {
    prepareUnassignedLaunch();
    ensuredSnapshot = { ...ensuredSnapshot!, backendMessageSync: true };
    ensuredGit = behindGit();
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
    await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
    expect(checkUpstream).not.toHaveBeenCalled();
    expect(syncGit).not.toHaveBeenCalled();
  });

  test("legacy node merges upstream commits before the first prompt without asking", async () => {
    prepareUnassignedLaunch();
    ensuredGit = behindGit();
    const order: string[] = [];
    syncGit.mockImplementation(async () => {
      order.push("sync");
      return behindGit({ behind: 0, headCommit: firstUpstreamTip });
    });
    assignAgent.mockImplementation(async () => {
      order.push("assign");
      return ensuredSnapshot;
    });

    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
    await waitFor(() => expect(order).toEqual(["sync", "assign"]));
    expect(mergeDialog() === null).toBe(true);
    // There is no setting to show: every mergeable checkout is merged.
    expect(screen.queryByRole("button", { name: "Always merge upstream commits" }) === null).toBe(
      true,
    );
  });

  test("deletes the browser's copy of earlier releases' declines", async () => {
    prepareUnassignedLaunch();
    ensuredGit = behindGit();
    writeLegacyPersistedState(LEGACY_UPSTREAM_DECLINE_KEY, {
      declines: [
        { projectId: "project-1", upstream: "origin/main", upstreamCommit: firstUpstreamTip },
      ],
    });
    expect(readLegacyPersistedState(LEGACY_UPSTREAM_DECLINE_KEY)).not.toBeNull();
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
    await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
    // A decline from before no longer holds the checkout back.
    expect(syncGit).toHaveBeenCalledTimes(1);
    expect(readLegacyPersistedState(LEGACY_UPSTREAM_DECLINE_KEY)).toBeNull();
  });

  describe("against a backend that decides the merge", () => {
    test("an automatic offer merges without asking, then starts", async () => {
      prepareUnassignedLaunch();
      const status = behindGit({ behind: 2 });
      checkUpstream.mockImplementation(async () => ({ offer: true, status, automatic: true }));
      const order: string[] = [];
      syncGit.mockImplementation(async () => {
        order.push("sync");
        return behindGit({ behind: 0, headCommit: firstUpstreamTip });
      });
      assignAgent.mockImplementation(async () => {
        order.push("assign");
        return ensuredSnapshot;
      });
      renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
      await screen.findByTestId("native-agent");
      fetchGit.mockClear();
      fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
      await waitFor(() => expect(order).toEqual(["sync", "assign"]));
      expect(fetchGit).not.toHaveBeenCalled();
      expect(mergeDialog() === null).toBe(true);
    });

    test("an offer from an older backend that would have asked is merged too", async () => {
      prepareUnassignedLaunch();
      checkUpstream.mockImplementation(async () => ({ offer: true, status: behindGit() }));
      renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
      await screen.findByTestId("native-agent");
      fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
      await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
      expect(syncGit).toHaveBeenCalledTimes(1);
      expect(mergeDialog() === null).toBe(true);
    });

    test("an automatic sync failure reports the error and still sends", async () => {
      useRealAgentTab = true;
      appCommandStore(configStore)
        .getState()
        .updateGlobalConfig({
          enabledAgentPlatforms: ["claude"],
          agentSettings: { defaultAgent: "claude" },
        });
      prepareUnassignedLaunch();
      checkUpstream.mockImplementation(async () => ({
        offer: true,
        status: behindGit(),
        automatic: true,
      }));
      syncGit.mockRejectedValueOnce(new Error("Automatic fast-forward refused"));
      renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
      const input = await screen.findByRole("textbox");
      fireEvent.input(input, { target: { textContent: "Send despite the failed merge" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(await screen.findByText("Automatic fast-forward refused")).toBeTruthy();
      await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
      expect(mergeDialog() === null).toBe(true);
    });

    test("a fast-forward the backend made after a slow fetch is not synced again", async () => {
      prepareUnassignedLaunch();
      checkUpstream.mockImplementation(async () => ({
        offer: false,
        reason: "fast-forwarded",
        status: behindGit({ behind: 0, headCommit: firstUpstreamTip }),
      }));
      renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
      await screen.findByTestId("native-agent");
      fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
      await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
      expect(syncGit).not.toHaveBeenCalled();
      expect(screen.queryByText(/commits? behind/) === null).toBe(true);
      expect(mergeDialog() === null).toBe(true);
    });

    test.each(["turn-running", "declined", "blocked"] as const)(
      "sends without merging when the backend answers %s",
      async (reason) => {
        prepareUnassignedLaunch();
        checkUpstream.mockImplementation(async () => ({
          offer: false,
          reason,
          status: null,
        }));
        renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
        await screen.findByTestId("native-agent");
        fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
        await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
        expect(syncGit).not.toHaveBeenCalled();
        expect(mergeDialog() === null).toBe(true);
        expect(checkUpstream).toHaveBeenCalledWith("project-1");
      },
    );
  });

  test.each([
    { label: "up to date", status: { behind: 0 } },
    { label: "without an upstream", status: { upstream: null, behind: null, ahead: null } },
    { label: "diverged", status: { ahead: 2, behind: 1 } },
    { label: "with tracked changes", status: { trackedChanges: 1 } },
    { label: "with untracked files", status: { untrackedChanges: 1 } },
    {
      label: "mid-merge",
      status: {
        mergeInProgress: true,
        repositoryOperationBlockedReason: "Finish the current merge first.",
      },
    },
  ] satisfies { label: string; status: Partial<ProjectGitStatus> }[])(
    "starts without merging when the checkout is $label",
    async ({ status }) => {
      prepareUnassignedLaunch();
      ensuredGit = behindGit(status);
      renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
      await screen.findByTestId("native-agent");
      const fetches = await fetchesAfterOpen();
      fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
      await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
      // The pre-send fetch still ran; it found nothing that could be merged.
      expect(fetchGit.mock.calls.length).toBe(fetches + 1);
      expect(mergeDialog() === null).toBe(true);
      expect(syncGit).not.toHaveBeenCalled();
    },
  );

  test("a failed pre-start fetch still assigns without merging", async () => {
    prepareUnassignedLaunch();
    ensuredGit = behindGit();
    fetchGit.mockRejectedValue(new Error("offline"));
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
    await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
    expect(mergeDialog() === null).toBe(true);
    expect(syncGit).not.toHaveBeenCalled();
  });

  test("a rejected fast-forward reports the error and still starts the conversation", async () => {
    useRealAgentTab = true;
    appCommandStore(configStore)
      .getState()
      .updateGlobalConfig({
        enabledAgentPlatforms: ["claude"],
        agentSettings: { defaultAgent: "claude" },
      });
    prepareUnassignedLaunch();
    ensuredGit = behindGit({ behind: 2 });
    syncGit.mockRejectedValueOnce(new Error("Fast-forward refused"));
    const { container } = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    const input = await screen.findByRole("textbox");
    fireEvent.input(input, { target: { textContent: "Inspect my draft after syncing" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByText("Fast-forward refused")).toBeTruthy();
    expect(syncGit).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
    expect(container.querySelector(".animate-spin") === null).toBe(true);
    expect(mergeDialog() === null).toBe(true);
  });

  describe("the first prompt while its upstream check runs", () => {
    const prompt = "Start while the check runs";
    const otherTab = {
      ...snapshot.workspace.conversations[0]!,
      id: "conversation-2",
      tabId: "coordinator-tab-2",
      title: "Second",
      agent: undefined,
      role: "side" as const,
    };

    /** A main coordinator with no agent, its panel open and its next fetch held. */
    async function sendHeldFirstPrompt(draft?: Partial<NativeComposeDraft>) {
      useRealAgentTab = true;
      appCommandStore(configStore)
        .getState()
        .updateGlobalConfig({
          enabledAgentPlatforms: ["claude"],
          agentSettings: { defaultAgent: "claude" },
        });
      const assigned = prepareUnassignedLaunch();
      ensuredSnapshot = {
        ...ensuredSnapshot,
        workspace: {
          ...ensuredSnapshot.workspace,
          conversations: [...ensuredSnapshot.workspace.conversations, otherTab],
        },
      };
      const assignedSnapshot = {
        ...assigned,
        workspace: {
          ...assigned.workspace,
          conversations: [...assigned.workspace.conversations, otherTab],
        },
      };
      assignAgent.mockImplementation(async () => {
        ensuredSnapshot = assignedSnapshot;
        return assignedSnapshot;
      });
      ensuredGit = behindGit();
      const view = renderInAppCommandScope(
        <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 60 }}>
          <CoordinatorPanel projectId="project-1" />
        </VirtuosoMockContext.Provider>,
      );
      const input = await screen.findByRole("textbox");
      await fetchesAfterOpen();
      let finishFetch!: (value: ProjectGitStatus) => void;
      fetchGit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFetch = resolve;
          }),
      );
      if (draft) {
        act(() =>
          appCommandStore(nativeComposeStore).getState().updateDraft(launchSessionKey, draft),
        );
      } else {
        fireEvent.input(input, { target: { textContent: prompt } });
      }
      fireEvent.keyDown(input, { key: "Enter" });
      await screen.findByTestId("first-prompt-sent");
      return {
        ...view,
        assignedSnapshot,
        finishFetch: (value: ProjectGitStatus) => finishFetch(value),
      };
    }
    const draftText = () =>
      appCommandStore(nativeComposeStore).getState().drafts.get(launchSessionKey)?.text;
    const composerText = () => screen.getByRole("textbox").textContent;

    test("is drawn as sent, and is dispatched once after the check and the merge", async () => {
      const order: string[] = [];
      syncGit.mockImplementation(async () => {
        order.push("sync");
        return behindGit({ behind: 0, headCommit: firstUpstreamTip });
      });
      let accept!: () => void;
      dispatchIntent.mockImplementation(
        (input) =>
          new Promise((resolve) => {
            order.push("dispatch");
            accept = () => resolve({ outcome: "accepted" as const, requestId: input.requestId });
          }),
      );
      const { finishFetch } = await sendHeldFirstPrompt();
      const sent = screen.getByTestId("first-prompt-sent");
      expect(sent.textContent).toContain(prompt);
      expect(sent.textContent).toContain("Launching Claude");
      expect(composerText()).toBe("");
      expect(draftText()).toBe(prompt);
      expect(screen.queryByRole("group", { name: "Starter prompts" }) === null).toBe(true);
      expect(assignAgent).not.toHaveBeenCalled();

      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      fireEvent.click(screen.getByRole("button", { name: "Start agent" }));
      await act(async () => finishFetch(behindGit()));
      await waitFor(() => expect(dispatchIntent).toHaveBeenCalledTimes(1));
      // Still the one sent message, with nothing back in the composer, until accepted.
      expect(order).toEqual(["sync", "dispatch"]);
      expect(assignAgent).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("transcript-region").textContent?.split(prompt).length).toBe(2);
      expect(composerText()).toBe("");
      await act(async () => accept());
      await waitFor(() => expect(draftText()).toBeUndefined());
      expect(dispatchIntent.mock.calls[0]?.[0].prompt).toBe(prompt);
      expect(dispatchIntent).toHaveBeenCalledTimes(1);
    });

    const fullDraft = {
      text: "Read @notes.ts",
      mentions: [{ id: "notes", filename: "notes.ts", relativePath: "src/notes.ts" }],
      attachments: [
        {
          id: "image",
          type: "image" as const,
          path: "/tmp/fixture.png",
          name: "fixture.png",
          previewUrl: "data:image/png;base64,AAAA",
        },
      ],
      annotations: [{ id: "note", text: "Selected line", comment: "Explain this line" }],
    };

    test("a failed assignment after remount returns the whole draft and gives a reason", async () => {
      const { finishFetch } = await sendHeldFirstPrompt(fullDraft);
      fireEvent.click(screen.getByRole("tab", { name: "Second, no agent chosen yet" }));
      await waitFor(() => expect(screen.queryByTestId("first-prompt-sent") === null).toBe(true));
      fireEvent.click(screen.getByRole("tab", { name: "First, no agent chosen yet" }));
      await screen.findByTestId("first-prompt-sent");
      assignAgent.mockRejectedValueOnce(new Error("Claude could not be assigned"));
      await act(async () => finishFetch(gitStatus));
      const failure = await screen.findByText("Claude could not be assigned");
      expect(failure.getAttribute("role")).toBe("alert");
      expect(screen.queryByTestId("first-prompt-sent") === null).toBe(true);
      expect(composerText()).toBe(fullDraft.text);
      expect(
        appCommandStore(nativeComposeStore).getState().drafts.get(launchSessionKey),
      ).toMatchObject(fullDraft);
      expect(dispatchIntent).not.toHaveBeenCalled();
    });

    test("passes the whole draft through handoff and restores it on a definitive refusal", async () => {
      getAgentProjection.mockImplementation(async () => {
        const projection = launchProjection("idle");
        return {
          ...projection,
          capabilities: { ...projection.capabilities, attachments: { images: true, files: true } },
        };
      });
      let refuse!: () => void;
      dispatchIntent.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            refuse = () =>
              resolve({ outcome: "rejected", error: "Provider refused this opening message" });
          }),
      );
      const { finishFetch } = await sendHeldFirstPrompt(fullDraft);
      expect(
        screen.getByTestId("first-prompt-sent").querySelectorAll('img[src^="data:image/png"]'),
      ).toHaveLength(1);
      await act(async () => finishFetch(gitStatus));
      await waitFor(() => expect(dispatchIntent).toHaveBeenCalledTimes(1));
      const sent = dispatchIntent.mock.calls[0]?.[0];
      expect(sent?.prompt).toContain("src/notes.ts");
      expect(sent?.prompt).toContain("Explain this line");
      expect(sent?.attachments).toEqual([
        { type: "image", path: "/tmp/fixture.png", filename: "fixture.png" },
      ]);
      expect(
        screen.getByTestId("transcript-region").querySelectorAll('img[src^="data:image/png"]'),
      ).toHaveLength(1);
      expect(composerText()).toBe("");
      await act(async () => refuse());
      expect(await screen.findByText("Provider refused this opening message")).toBeTruthy();
      expect(composerText()).toBe(fullDraft.text);
      expect(
        appCommandStore(nativeComposeStore).getState().drafts.get(launchSessionKey),
      ).toMatchObject(fullDraft);
      expect(screen.getByTestId("compose-image-attachment")).toBeTruthy();
      expect(screen.getByTestId("compose-annotation-count")).toBeTruthy();
    });

    test("clears the whole first-prompt draft from the composer once it is accepted", async () => {
      getAgentProjection.mockImplementation(async () => {
        const projection = launchProjection("idle");
        return {
          ...projection,
          capabilities: { ...projection.capabilities, attachments: { images: true, files: true } },
        };
      });
      let accept!: () => void;
      dispatchIntent.mockImplementationOnce(
        (input) =>
          new Promise((resolve) => {
            accept = () => resolve({ outcome: "accepted", requestId: input.requestId });
          }),
      );
      const { finishFetch } = await sendHeldFirstPrompt(fullDraft);
      await act(async () => finishFetch(gitStatus));
      await waitFor(() => expect(dispatchIntent).toHaveBeenCalledTimes(1));
      expect(composerText()).toBe("");
      await act(async () => accept());
      await waitFor(() =>
        expect(appCommandStore(nativeComposeStore).getState().drafts.has(launchSessionKey)).toBe(
          false,
        ),
      );
      expect(composerText()).toBe("");
    });

    test("keeps a long first prompt expanded through assignment and dispatch", async () => {
      const text = Array.from({ length: 40 }, (_, index) => `Opening line ${index + 1}`).join("\n");
      const { finishFetch } = await sendHeldFirstPrompt({ text });
      fireEvent.click(
        within(screen.getByTestId("first-prompt-sent")).getByRole("button", { name: "show more" }),
      );
      expect(screen.getByRole("button", { name: "show less" }).getAttribute("aria-expanded")).toBe(
        "true",
      );
      let accept!: () => void;
      dispatchIntent.mockImplementationOnce(
        (input) =>
          new Promise((resolve) => {
            accept = () => resolve({ outcome: "accepted", requestId: input.requestId });
          }),
      );
      await act(async () => finishFetch(gitStatus));
      await waitFor(() => expect(dispatchIntent).toHaveBeenCalledTimes(1));
      expect(
        within(screen.getByTestId("transcript-region"))
          .getByRole("button", { name: "show less" })
          .getAttribute("aria-expanded"),
      ).toBe("true");
      await act(async () => accept());
    });

    test("two held first prompts in different projects have independent expansion", () => {
      const text = Array.from({ length: 40 }, (_, index) => `Opening line ${index + 1}`).join("\n");
      const prompt = { requestId: "first-send", text, createdAt: new Date(0).toISOString() };
      renderInAppCommandScope(
        <>
          <section aria-label="First conversation">
            <SentFirstPrompt
              platform="claude"
              sessionKey="project-a-conversation"
              prompt={prompt}
              attachments={[]}
            />
          </section>
          <section aria-label="Second conversation">
            <SentFirstPrompt
              platform="claude"
              sessionKey="project-b-conversation"
              prompt={{ ...prompt, requestId: "second-send" }}
              attachments={[]}
            />
          </section>
        </>,
      );
      const first = within(screen.getByRole("region", { name: "First conversation" }));
      const second = within(screen.getByRole("region", { name: "Second conversation" }));
      fireEvent.click(first.getByRole("button", { name: "show more" }));
      expect(first.getByRole("button", { name: "show less" }).getAttribute("aria-expanded")).toBe(
        "true",
      );
      expect(second.getByRole("button", { name: "show more" }).getAttribute("aria-expanded")).toBe(
        "false",
      );
    });

    test("is still shown, and not sent again, after its composer remounts", async () => {
      const { finishFetch } = await sendHeldFirstPrompt();
      fireEvent.click(screen.getByRole("tab", { name: "Second, no agent chosen yet" }));
      await waitFor(() => expect(screen.queryByTestId("first-prompt-sent") === null).toBe(true));
      fireEvent.click(screen.getByRole("tab", { name: "First, no agent chosen yet" }));
      expect((await screen.findByTestId("first-prompt-sent")).textContent).toContain(prompt);
      expect(composerText()).toBe("");
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
      await act(async () => finishFetch(gitStatus));
      await waitFor(() => expect(dispatchIntent).toHaveBeenCalledTimes(1));
      expect(assignAgent).toHaveBeenCalledTimes(1);
    });

    test("another window binding the agent does not send it before the check", async () => {
      const { finishFetch, assignedSnapshot } = await sendHeldFirstPrompt();
      await refreshCoordinator(assignedSnapshot, 2);
      expect(screen.getByTestId("first-prompt-sent").textContent).toContain(prompt);
      expect(composerText()).toBe("");
      expect(dispatchIntent).not.toHaveBeenCalled();
      expect(draftText()).toBe(prompt);
      await act(async () => finishFetch(gitStatus));
      await waitFor(() => expect(dispatchIntent).toHaveBeenCalledTimes(1));
    });

    test("returns the draft visibly when another window has already started a turn", async () => {
      const { finishFetch, assignedSnapshot } = await sendHeldFirstPrompt();
      const other = {
        id: "other-window-user",
        role: "user",
        content: "Another window sent this",
        parts: [{ type: "text", content: "Another window sent this" }],
        createdAt: new Date(0).toISOString(),
      };
      const running = launchProjection("running", [other], 10);
      getAgentProjection.mockImplementation(async () => running);
      await refreshCoordinator(assignedSnapshot, 2);
      act(() =>
        appCommandStore(nativeAgentProjectionStore)
          .getState()
          .setProjection(launchSessionKey, running),
      );
      expect(composerText()).toBe("");
      await act(async () => finishFetch(gitStatus));
      expect(
        await screen.findByText(
          "Another turn is already active. Send the opening message when it finishes.",
        ),
      ).toBeTruthy();
      expect(composerText()).toBe(prompt);
      expect(dispatchIntent).not.toHaveBeenCalled();
    });

    test.each(["held", "authentication", "connection error"] as const)(
      "returns ownership of the ready draft on %s",
      async (gate) => {
        const { finishFetch, assignedSnapshot } = await sendHeldFirstPrompt();
        const view =
          gate === "held"
            ? {
                ...assignedSnapshot,
                workspace: { ...assignedSnapshot.workspace, lifecycleState: "paused" as const },
              }
            : assignedSnapshot;
        assignAgent.mockResolvedValueOnce(view);
        if (gate === "authentication") {
          getAgentProjection.mockImplementation(async () => ({
            ...launchProjection("idle"),
            readiness: { state: "authentication-required", message: "Sign in" },
          }));
        } else if (gate === "connection error") {
          getAgentProjection.mockImplementation(async () => ({
            ...launchProjection("error"),
            connection: "error",
          }));
        }
        await act(async () => finishFetch(gitStatus));
        if (gate === "connection error") {
          expect(
            await screen.findByText("Reconnect before sending the opening message."),
          ).toBeTruthy();
          expect(draftText()).toBe(prompt);
          getAgentProjection.mockImplementation(async () => launchProjection("idle", [], 2));
          fireEvent.click(screen.getByRole("button", { name: "Retry" }));
          await screen.findByRole("textbox");
        }
        await waitFor(() => expect(composerText()).toBe(prompt));
        expect(screen.getByTestId("transcript-region").textContent).not.toContain(prompt);
        expect(dispatchIntent).not.toHaveBeenCalled();
      },
    );
  });

  test("a declined first-prompt check releases its claim without assigning", async () => {
    let finishCheck!: (proceed: false | undefined) => void;
    const confirmUpstreamMerge = () =>
      new Promise<false | undefined>((resolve) => {
        finishCheck = resolve;
      });
    function LaunchHarness() {
      const { pendingLaunches, startConversation } = useCoordinatorLaunches({
        projectId: "project-1",
        snapshot,
        setSnapshot: () => undefined,
        confirmUpstreamMerge,
      });
      return (
        <button
          type="button"
          onClick={() => {
            void startConversation(
              snapshot.workspace.conversations[0]!,
              "claude",
              { fastMode: false },
              openingPrompt,
            );
          }}
        >
          {pendingLaunches.size ? "Opening message pending" : "Send opening message"}
        </button>
      );
    }
    const compose = appCommandStore(nativeComposeStore);
    compose.getState().updateDraft(launchSessionKey, { text: openingPrompt });
    renderInAppCommandScope(<LaunchHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Send opening message" }));
    await screen.findByRole("button", { name: "Opening message pending" });
    await act(async () => finishCheck(false));
    expect(screen.getByRole("button", { name: "Send opening message" })).toBeTruthy();
    expect(assignAgent).not.toHaveBeenCalled();
    expect(compose.getState().drafts.get(launchSessionKey)?.text).toBe(openingPrompt);
    expect(dispatchIntent).not.toHaveBeenCalled();
  });

  describe("follow-up messages to the main coordinator", () => {
    const sendFollowUp = async (text: string) => {
      const input = await screen.findByRole("textbox");
      await waitFor(() => expect(input.getAttribute("contenteditable")).not.toBe("false"));
      fireEvent.input(input, { target: { textContent: text } });
      fireEvent.keyDown(input, { key: "Enter" });
      return input;
    };
    const sentPrompts = () =>
      dispatchIntent.mock.calls.map((call) => (call[0] as { prompt?: string }).prompt);
    const renderAssigned = async (platform: "claude" | "codex" = "claude") => {
      useRealAgentTab = true;
      appCommandStore(configStore)
        .getState()
        .updateGlobalConfig({
          enabledAgentPlatforms: [platform],
          agentSettings: { defaultAgent: platform },
        });
      ensuredSnapshot = {
        ...snapshot,
        workspace: {
          ...snapshot.workspace,
          conversations: [
            {
              ...snapshot.workspace.conversations[0]!,
              role: "main",
              agent: platform,
              providerSessionId: `${platform}-session`,
            },
          ],
        },
      };
      const view = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
      await waitFor(() => expect(getAgentProjection).toHaveBeenCalled());
      return view;
    };

    test("a slow fetch permits one send at the timeout and cannot send again on completion", async () => {
      ensuredGit = behindGit();
      await renderAssigned();
      await fetchesAfterOpen();
      let finishFetch!: (value: ProjectGitStatus) => void;
      fetchGit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFetch = resolve;
          }),
      );
      const timeout = installControlledTimeout(5_000, { label: "upstream preflight" });
      try {
        await sendFollowUp("Send despite a slow remote");
        expect(timeout.pendingCount()).toBe(1);
        expect(dispatchIntent).not.toHaveBeenCalled();
        await act(async () => {
          expect(timeout.advance()).toBe(1);
        });
        await waitFor(() => expect(sentPrompts()).toEqual(["Send despite a slow remote"]));
        await act(async () => finishFetch(behindGit()));
        expect(dispatchIntent).toHaveBeenCalledTimes(1);
        expect(syncGit).not.toHaveBeenCalled();
        expect(mergeDialog() === null).toBe(true);
      } finally {
        expect(timeout.restore()).toBe(0);
      }
    });

    test("a suggestion added during fetch remains in the draft", async () => {
      getAgentProjection.mockImplementation(async () => ({
        ...launchProjection("idle", [
          {
            id: "previous",
            role: "assistant",
            content: "Ready",
            parts: [],
            createdAt: new Date(0).toISOString(),
          },
        ]),
        suggestedPrompt: "Also run the tests",
      }));
      await renderAssigned();
      await fetchesAfterOpen();
      act(() =>
        appCommandStore(nativeAgentProjectionStore)
          .getState()
          .setProjection(launchSessionKey, {
            ...launchProjection(
              "idle",
              [
                {
                  id: "previous",
                  role: "assistant",
                  content: "Ready",
                  parts: [],
                  createdAt: new Date(0).toISOString(),
                },
              ],
              50,
            ),
            suggestedPrompt: "Also run the tests",
          }),
      );
      let finishFetch!: (value: ProjectGitStatus) => void;
      fetchGit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFetch = resolve;
          }),
      );
      await sendFollowUp("Inspect this");
      fireEvent.click(await screen.findByRole("button", { name: "Suggested: Also run the tests" }));
      await act(async () => finishFetch(gitStatus));
      expect(
        await screen.findByText(
          "The draft changed while preparing to send. Review it and send again.",
        ),
      ).toBeTruthy();
      expect(dispatchIntent).not.toHaveBeenCalled();
      expect(
        appCommandStore(nativeComposeStore).getState().drafts.get(launchSessionKey)?.text,
      ).toBe("Inspect this\n\nAlso run the tests");
      fireEvent.keyDown(await screen.findByRole("textbox"), { key: "Enter" });
      await waitFor(() => expect(sentPrompts()).toEqual(["Inspect this\n\nAlso run the tests"]));
    });

    test("unmount during the fetch settles without sending or merging; a remount can retry", async () => {
      ensuredGit = behindGit();
      const view = await renderAssigned();
      await fetchesAfterOpen();
      let finishFetch!: (value: ProjectGitStatus) => void;
      fetchGit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFetch = resolve;
          }),
      );
      await sendFollowUp("Keep across remount");
      await act(async () => view.unmount());
      await act(async () => finishFetch(behindGit()));
      expect(dispatchIntent).not.toHaveBeenCalled();
      expect(syncGit).not.toHaveBeenCalled();
      expect(
        appCommandStore(nativeComposeStore).getState().drafts.get(launchSessionKey)?.text,
      ).toBe("Keep across remount");
      await renderAssigned();
      expect(dispatchIntent).not.toHaveBeenCalled();
      fireEvent.keyDown(await screen.findByRole("textbox"), { key: "Enter" });
      await waitFor(() => expect(sentPrompts()).toEqual(["Keep across remount"]));
      expect(syncGit).toHaveBeenCalledTimes(1);
    });

    test.each(["fetch", "sync"] as const)(
      "unmount explicitly settles the %s preflight",
      async (stage) => {
        ensuredGit = behindGit();
        const view = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
        await screen.findByTestId("native-agent");
        await fetchesAfterOpen();
        let finishFetch!: (value: ProjectGitStatus) => void;
        let finishSync!: (value: ProjectGitStatus) => void;
        if (stage === "fetch")
          fetchGit.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finishFetch = resolve;
              }),
          );
        else
          syncGit.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                finishSync = resolve;
              }),
          );
        const beforeSend = renderAgentNativeTab.mock.calls.at(-1)![0].beforeSend as () => Promise<
          void | boolean
        >;
        let pending!: Promise<void | boolean>;
        act(() => {
          pending = beforeSend();
        });
        if (stage === "sync") await waitFor(() => expect(syncGit).toHaveBeenCalledTimes(1));
        await act(async () => view.unmount());
        if (stage === "fetch") {
          await expect(pending).resolves.toBe(false);
          await act(async () => finishFetch(behindGit()));
          expect(syncGit).not.toHaveBeenCalled();
        } else {
          await act(async () => finishSync(behindGit({ behind: 0 })));
          await expect(pending).resolves.toBe(false);
        }
      },
    );

    test("ignores an empty message before upstream preflight", async () => {
      ensuredGit = behindGit();
      await renderAssigned();
      const fetches = await fetchesAfterOpen();
      await sendFollowUp("  ");
      await act(async () => {});
      expect(
        appCommandStore(nativeComposeStore).getState().drafts.get(launchSessionKey)
          ?.submissionError,
      ).toBeUndefined();
      expect(fetchGit.mock.calls.length).toBe(fetches);
      expect(syncGit).not.toHaveBeenCalled();
      expect(dispatchIntent).not.toHaveBeenCalled();
      expect(mergeDialog() === null).toBe(true);
    });

    test.each(["attachment", "command"] as const)(
      "rejects %s locally before upstream preflight",
      async (kind) => {
        ensuredGit = behindGit();
        if (kind === "attachment")
          getAgentProjection.mockImplementation(async () => ({
            ...launchProjection("idle"),
            platform: "codex",
            sessionId: "codex-session",
          }));
        await renderAssigned(kind === "attachment" ? "codex" : "claude");
        const fetches = await fetchesAfterOpen();
        if (kind === "attachment")
          act(() =>
            appCommandStore(nativeComposeStore)
              .getState()
              .updateDraft(launchSessionKey, {
                attachments: [
                  { id: "unsupported", name: "notes.pdf", path: "/notes.pdf", type: "file" },
                ],
              }),
          );
        if (kind === "command")
          act(() =>
            appCommandStore(nativeComposeStore)
              .getState()
              .updateDraft(launchSessionKey, {
                annotations: [{ id: "a1", text: "Reference", comment: "" }],
              }),
          );
        await sendFollowUp(kind === "command" ? "!git status" : "Read the attachment");
        await waitFor(() =>
          expect(
            appCommandStore(nativeComposeStore).getState().drafts.get(launchSessionKey)
              ?.submissionError,
          ).toBeTruthy(),
        );
        expect(fetchGit.mock.calls.length).toBe(fetches);
        expect(syncGit).not.toHaveBeenCalled();
        expect(dispatchIntent).not.toHaveBeenCalled();
        expect(mergeDialog() === null).toBe(true);
      },
    );

    test("the send button passes through upstream preflight", async () => {
      ensuredGit = behindGit();
      await renderAssigned();
      const input = await screen.findByRole("textbox");
      fireEvent.input(input, { target: { textContent: "Send with the button" } });
      fireEvent.click(screen.getByTitle("Send"));
      await waitFor(() => expect(sentPrompts()).toEqual(["Send with the button"]));
      expect(syncGit).toHaveBeenCalledTimes(1);
    });

    test("busy admission at the merge sends without syncing", async () => {
      ensuredGit = behindGit();
      await renderAssigned();
      syncGit.mockRejectedValueOnce(
        new Error("Stop the active coordinator turn before changing the checkout"),
      );
      await sendFollowUp("Continue after busy refusal");
      await waitFor(() => expect(sentPrompts()).toEqual(["Continue after busy refusal"]));
      expect(
        screen.queryByText("Stop the active coordinator turn before changing the checkout") ===
          null,
      ).toBe(true);
    });

    test("waits for a background checkout sync before sending", async () => {
      ensuredGit = behindGit();
      await renderAssigned();
      let finish!: () => void;
      syncGit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(behindGit({ behind: 0 }));
          }),
      );
      const sending = sendFollowUp("Continue after background sync");
      await waitFor(() => expect(syncGit).toHaveBeenCalledTimes(1));
      expect(sentPrompts()).toEqual([]);
      finish();
      await sending;
      await waitFor(() => expect(sentPrompts()).toEqual(["Continue after background sync"]));
    });

    test("merges, then sends, without asking", async () => {
      ensuredGit = behindGit();
      const order: string[] = [];
      syncGit.mockImplementation(async () => {
        order.push("sync");
        return behindGit({ behind: 0, headCommit: firstUpstreamTip });
      });
      dispatchIntent.mockImplementation(async (input) => {
        order.push("send");
        return { outcome: "accepted" as const, requestId: input.requestId };
      });
      await renderAssigned();
      await sendFollowUp("Plan the next step");
      await waitFor(() => expect(order).toEqual(["sync", "send"]));
      expect(sentPrompts()).toEqual(["Plan the next step"]);
      expect(mergeDialog() === null).toBe(true);
    });

    test("each send merges whatever upstream commits arrived since the last", async () => {
      ensuredGit = behindGit();
      syncGit.mockImplementation(async () => behindGit({ behind: 0 }));
      await renderAssigned();
      await sendFollowUp("First follow-up");
      await waitFor(() => expect(sentPrompts()).toEqual(["First follow-up"]));
      expect(syncGit).toHaveBeenCalledTimes(1);

      // Nothing new: sent without merging.
      ensuredGit = behindGit({ behind: 0 });
      await sendFollowUp("Second follow-up");
      await waitFor(() => expect(sentPrompts()).toEqual(["First follow-up", "Second follow-up"]));
      expect(syncGit).toHaveBeenCalledTimes(1);

      // A new upstream commit is merged again.
      ensuredGit = behindGit({ behind: 4, upstreamCommit: "c".repeat(40) });
      await sendFollowUp("Third follow-up");
      await waitFor(() => expect(sentPrompts()).toHaveLength(3));
      expect(syncGit).toHaveBeenCalledTimes(2);
      expect(mergeDialog() === null).toBe(true);
    });

    test("a failed merge reports the error and still sends", async () => {
      ensuredGit = behindGit();
      syncGit.mockRejectedValueOnce(new Error("Fast-forward refused"));
      await renderAssigned();
      await sendFollowUp("Send this anyway");
      expect(await screen.findByText("Fast-forward refused")).toBeTruthy();
      await waitFor(() => expect(sentPrompts()).toEqual(["Send this anyway"]));
    });

    test("a ! command runs without merging", async () => {
      ensuredGit = behindGit();
      await renderAssigned();
      const fetches = await fetchesAfterOpen();
      await sendFollowUp("!git status");
      await waitFor(() => expect(runCommand).toHaveBeenCalledTimes(1));
      expect(fetchGit.mock.calls.length).toBe(fetches);
      expect(mergeDialog() === null).toBe(true);
    });

    test("does not merge while a coordinator turn is running", async () => {
      ensuredGit = behindGit();
      await renderAssigned();
      act(() => {
        appCommandStore(nativeAgentProjectionStore)
          .getState()
          .setProjection(launchSessionKey, launchProjection("running", [], 50));
      });
      const fetches = await fetchesAfterOpen();
      await sendFollowUp("Sent after the turn");
      // The checkout cannot change under a running turn, so nothing is fetched
      // or merged; the composer's own busy rules decide what happens to it.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(fetchGit.mock.calls.length).toBe(fetches);
      expect(mergeDialog() === null).toBe(true);
    });
  });

  test("side agents never merge", async () => {
    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [
          {
            ...snapshot.workspace.conversations[0]!,
            role: "side",
            sideOrdinal: 1,
            agent: undefined,
          },
        ],
      },
    };
    ensuredGit = behindGit();
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    expect(renderAgentNativeTab.mock.calls.at(-1)?.[0].beforeSend).toBeUndefined();
    const fetches = await fetchesAfterOpen();
    fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
    await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
    expect(fetchGit.mock.calls.length).toBe(fetches);
  });

  test("reports an assignment failure without binding the conversation", async () => {
    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [{ ...snapshot.workspace.conversations[0]!, agent: undefined }],
      },
    };
    assignAgent.mockImplementation(async () => {
      throw new Error("assignment failed");
    });
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    fireEvent.click(screen.getByRole("button", { name: "Assign claude" }));
    await waitFor(() => expect(assignAgent).toHaveBeenCalledTimes(1));
    // Still unassigned, so the user can retry or pick a different platform.
    const agent = await screen.findByTestId("native-agent");
    expect(agent.getAttribute("data-platform")).toBe("");
  });

  afterEach(() => {
    cleanup();
    resetReadCoordinatorForTests();
  });
  afterAll(() => {
    mock.module("@/lib/backend", () => backendSnapshot);
    mock.module("@/components/native-agent", () => nativeAgentSnapshot);
  });

  test("reports selection and pause failures", async () => {
    const first = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    fireEvent.click(screen.getByRole("tab", { name: "First, Codex" }));
    expect(await screen.findByText("select failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(pause).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("pause failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close First" }));
    expect(await screen.findByText("close failed")).toBeTruthy();
    first.unmount();

    ensuredSnapshot = {
      ...snapshot,
      workspace: { ...snapshot.workspace, lifecycleState: "paused" },
    };
    const paused = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Resume" }));
    expect(await screen.findByText("resume failed")).toBeTruthy();
    paused.unmount();

    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [],
        selectedConversationId: null,
      },
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    // With no main open, the action starts the main coordinator.
    const newConversation = await screen.findAllByRole("button", { name: "Start Coordinator" });
    fireEvent.click(newConversation.at(-1)!);
    expect(await screen.findByText("create failed")).toBeTruthy();
  });

  test("pins the main coordinator first and offers side agents once it is open", async () => {
    const base = snapshot.workspace.conversations[0]!;
    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [
          {
            ...base,
            id: "side-1",
            tabId: "coordinator-side-1",
            title: "Side 1",
            role: "side",
            sideOrdinal: 1,
          },
          { ...base, title: "Coordinator", role: "main" },
        ],
      },
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    const main = await screen.findByRole("tab", { name: "Coordinator, main, Codex" });
    const side = screen.getByRole("tab", { name: "Side 1, Codex" });
    expect(main.compareDocumentPosition(side) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("button", { name: "New side agent" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start Coordinator" }) === null).toBe(true);
  });

  test("selects a conversation from the full tab shell and shows its agent brand", async () => {
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);

    const selectionButton = await screen.findByRole("tab", { name: "First, Codex" });
    expect(selectionButton.querySelector("svg.text-emerald-400")).toBeTruthy();

    const tabShell = selectionButton.parentElement;
    expect(tabShell).toBeTruthy();
    fireEvent.click(tabShell!);

    await waitFor(() => expect(select).toHaveBeenCalledWith("project-1", "conversation-1"));
  });

  test("renders missing-checkout, unavailable, paused, startup-error, and dirty states", async () => {
    appCommandStore(projectStore).setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, localPath: null })),
    }));
    const first = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    expect(screen.getByText("Connect a local checkout")).toBeTruthy();
    first.unmount();

    appCommandStore(projectStore).setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, localPath: "/checkout" })),
    }));
    ensuredSnapshot = {
      ...snapshot,
      providerAvailability: {
        codex: { tier: "enforced", available: false, reason: "Sign in first", delegation: true },
      },
    };
    const unavailable = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    expect(await screen.findByText("Sign in first")).toBeTruthy();
    unavailable.unmount();

    ensuredSnapshot = {
      ...snapshot,
      workspace: { ...snapshot.workspace, lifecycleState: "paused" },
    };
    const paused = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    expect(await screen.findByText(/Coordination is paused/)).toBeTruthy();
    paused.unmount();

    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        lifecycleState: "error",
        lastStartupError: "bridge failed",
      },
    };
    const failed = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    expect(await screen.findByText("bridge failed")).toBeTruthy();
    failed.unmount();

    ensuredSnapshot = snapshot;
    ensuredGit = {
      ...gitStatus,
      trackedChanges: 2,
      repositoryOperationBlockedReason:
        "Commit or discard local checkout changes before switching or syncing.",
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    expect(await screen.findByText(/2 tracked/)).toBeTruthy();
    expect(screen.getByRole("combobox").hasAttribute("disabled")).toBe(false);
  });

  test("missing checkout opens this node's Repository settings", () => {
    appCommandStore(projectStore).setState((state) => ({
      projects: state.projects.map((project) => ({ ...project, localPath: null })),
    }));
    useAppDialogStore.setState({ request: null });
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Repository settings" }));
    expect(useAppDialogStore.getState().request).toEqual({
      kind: "repository-settings",
      nodeId: commandNodeId(),
      projectId: "project-1",
    });
    useAppDialogStore.setState({ request: null });
  });

  test("a project this node does not have is not reported as a missing checkout", async () => {
    // Ids are per node: another node's project id shown under this scope.
    appCommandStore(projectStore).setState({ hasLoaded: false, isLoading: true });
    const loading = renderInAppCommandScope(<CoordinatorPanel projectId="other-node-project" />);
    expect(screen.getByRole("status").textContent).toContain("Loading project");
    loading.unmount();

    appCommandStore(projectStore).setState({ hasLoaded: true, isLoading: false });
    try {
      renderInAppCommandScope(<CoordinatorPanel projectId="other-node-project" />);
      expect(screen.getByText("Project not found on this machine")).toBeTruthy();
      expect(screen.queryByText("Connect a local checkout") === null).toBe(true);
      // Repository settings could not find the project and would close at once.
      expect(screen.queryByRole("button", { name: "Repository settings" }) === null).toBe(true);
      expect(screen.getByRole("button", { name: "Reload projects" })).toBeTruthy();
    } finally {
      appCommandStore(projectStore).setState({ hasLoaded: false, isLoading: false });
    }
  });

  test("rehydrates from the backend after remount and shows load failures", async () => {
    const first = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await first.findByTestId("native-agent");
    first.unmount();
    const second = renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await second.findByTestId("native-agent");
    expect(ensure).toHaveBeenCalledTimes(2);
    second.unmount();

    ensureFailure = new Error("checkout disappeared");
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    expect(await screen.findByText("Coordinator unavailable")).toBeTruthy();
    expect(screen.getByText("checkout disappeared")).toBeTruthy();
  });

  test("unmounts the previous project's chat before loading the next project", async () => {
    const rendered = renderInAppCommandScope(<ProjectWorkspace projectId="project-1" />);
    await screen.findByTestId("native-agent");
    appCommandStore(projectStore).setState((state) => ({
      projects: [
        ...state.projects,
        {
          ...state.projects[0]!,
          id: "project-2",
          name: "Second project",
          localPath: "/second-checkout",
        },
      ],
    }));
    ensureFailure = new Error("second checkout disappeared");

    rendered.rerender(<ProjectWorkspace projectId="project-2" />);

    expect(await screen.findByText("second checkout disappeared")).toBeTruthy();
    expect(screen.queryByTestId("native-agent") === null).toBe(true);
  });

  test("rehydrates on focus and exposes authoritative branch and sync controls", async () => {
    ensuredGit = {
      ...gitStatus,
      upstream: "origin/main",
      remote: "origin",
      behind: 1,
      ahead: 0,
      remoteState: "fresh",
      branches: [
        ...gitStatus.branches,
        { ref: "refs/remotes/origin/feature", name: "origin/feature", kind: "remote" },
      ],
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    expect(screen.getByRole("button", { name: "Sync" })).toBeTruthy();
    expect(screen.getByRole("combobox").textContent).toContain("main");

    const callsAfterLoad = getGit.mock.calls.length;
    // A focus right after opening is served by the opening read.
    fireEvent.focus(window);
    await act(async () => Promise.resolve());
    expect(getGit.mock.calls.length).toBe(callsAfterLoad);
    // Later, focus and visibility arriving together probe once, not twice.
    const now = Date.now();
    const nowSpy = spyOn(Date, "now").mockImplementation(
      () => now + COORDINATOR_FOCUS_PROBE_MIN_INTERVAL_MS + 1,
    );
    try {
      fireEvent.focus(window);
      document.dispatchEvent(new Event("visibilitychange"));
      await waitFor(() => expect(getGit.mock.calls.length).toBe(callsAfterLoad + 1));
      await waitFor(() => expect(getCoordinatorView).toHaveBeenCalled());
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(getGit.mock.calls.length).toBe(callsAfterLoad + 1);
    } finally {
      nowSpy.mockRestore();
    }

    fireEvent.click(screen.getByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "origin/feature" }));
    await waitFor(() =>
      expect(switchBranch).toHaveBeenCalledWith("project-1", "refs/remotes/origin/feature", {}),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    await waitFor(() => expect(syncGit).toHaveBeenCalledWith("project-1"));
  });

  test("keeps branch switching available without an upstream and confirms dirty discard", async () => {
    ensuredGit = {
      ...gitStatus,
      trackedChanges: 1,
      untrackedChanges: 2,
      repositoryOperationBlockedReason:
        "Commit or discard local checkout changes before switching or syncing.",
      branches: [
        ...gitStatus.branches,
        { ref: "refs/heads/feature", name: "feature", kind: "local" },
      ],
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");

    const branchPicker = screen.getByRole("combobox");
    expect(branchPicker.hasAttribute("disabled")).toBe(false);
    expect(screen.getByText("No upstream configured")).toBeTruthy();

    fireEvent.click(branchPicker);
    fireEvent.click(await screen.findByRole("option", { name: "feature" }));
    expect(await screen.findByText("Discard changes and switch branch?")).toBeTruthy();
    await waitFor(() =>
      expect(prepareSwitch).toHaveBeenCalledWith("project-1", "refs/heads/feature"),
    );
    expect(screen.getByRole("alertdialog").textContent).toContain(
      "1 tracked changes and 5 untracked files",
    );
    expect(switchBranch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Keep changes" }));
    expect(switchBranch).not.toHaveBeenCalled();

    fireEvent.click(branchPicker);
    fireEvent.click(await screen.findByRole("option", { name: "feature" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard and switch" }));
    await waitFor(() =>
      expect(switchBranch).toHaveBeenCalledWith("project-1", "refs/heads/feature", {
        confirmationToken: "confirm-token",
        includeNestedRepositories: false,
      }),
    );
  });

  test("does not promise a discard confirmation when switching is blocked by a merge", async () => {
    ensuredGit = {
      ...gitStatus,
      trackedChanges: 2,
      mergeInProgress: true,
      repositoryOperationBlockedReason: "Finish the current merge first.",
      branches: [
        ...gitStatus.branches,
        { ref: "refs/heads/feature", name: "feature", kind: "local" },
      ],
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    expect(screen.getByRole("combobox").hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/2 tracked/)).toBeTruthy();
    expect(screen.getByText("Finish the current merge first.")).toBeTruthy();
    expect(screen.queryByText(/switching branches will ask before discarding/) === null).toBe(true);
    expect(screen.queryByText("Discard changes and switch branch?") === null).toBe(true);
  });

  test("disables Git mutations during an active turn", async () => {
    ensuredGit = {
      ...gitStatus,
      upstream: "origin/main",
      remote: "origin",
      behind: 1,
      ahead: 0,
      remoteState: "fresh",
    };
    const sessionKey = createSessionKey(
      coordinatorRuntimeId("coordinator-1", "conversation-1"),
      "coordinator-tab",
    );
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(sessionKey, {
        platform: "codex",
        environmentId: "coordinator:coordinator-1:conversation-1",
        connection: "connected",
        turn: { phase: "running" },
        messages: [],
        interactions: [],
        composerControls: [],
        capabilities: {},
        revision: 1,
        generation: "test",
      } as never);

    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    expect(screen.getByRole("combobox").hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Sync" }).hasAttribute("disabled")).toBe(true);
    cleanup();

    act(() => {
      appCommandStore(nativeAgentProjectionStore)
        .getState()
        .setProjection(sessionKey, {
          ...appCommandStore(nativeAgentProjectionStore).getState().projections.get(sessionKey)!,
          turn: { phase: "idle" },
          revision: 2,
        });
    });
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    expect(screen.getByRole("combobox").hasAttribute("disabled")).toBe(false);
  });

  test("shows no repository context notice when a context-change event arrives", async () => {
    const contextEvent = (revision: number, branch: string, commitChar: string) => ({
      revision,
      branch,
      headCommit: commitChar.repeat(40),
      occurredAt: new Date(revision).toISOString(),
    });
    const expectNoContextNotice = () => {
      expect(screen.queryByText(/Repository context changed/) === null).toBe(true);
      expect(screen.queryByText(/Earlier analysis may be stale/) === null).toBe(true);
      expect(screen.queryByText(/\(context r\d+\)/) === null).toBe(true);
      expect(
        screen.queryByRole("button", { name: "Dismiss repository context notice" }) === null,
      ).toBe(true);
    };
    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        repositoryContextRevision: 1,
        repositoryContextEvents: [contextEvent(1, "main", "b")],
      },
    };

    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByTestId("native-agent");
    expectNoContextNotice();

    // A later merge on the base branch arrives as a new, unacknowledged
    // context revision on the next authoritative read.
    const reads = getCoordinatorView.mock.calls.length;
    await act(async () => {
      ensuredSnapshot = {
        ...ensuredSnapshot,
        workspace: {
          ...ensuredSnapshot.workspace,
          repositoryContextRevision: 2,
          repositoryContextEvents: [
            ...(ensuredSnapshot.workspace.repositoryContextEvents ?? []),
            contextEvent(2, "main", "c"),
          ],
          conversations: ensuredSnapshot.workspace.conversations.map((conversation) => ({
            ...conversation,
            title: "After context change",
          })),
        },
      };
      dispatchResourceChange({
        resource: "coordinator",
        id: "project-1",
        projectId: "project-1",
        revision: 2,
      });
    });
    await waitFor(() => expect(getCoordinatorView.mock.calls.length).toBeGreaterThan(reads));
    await screen.findAllByRole("tab", { name: "After context change, Codex" });
    expectNoContextNotice();
    cleanup();

    // Nor with no conversation selected.
    ensuredSnapshot = {
      ...ensuredSnapshot,
      workspace: {
        ...ensuredSnapshot.workspace,
        conversations: [],
        selectedConversationId: null,
      },
    };
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await screen.findByText(/No Coordinator is open/);
    expectNoContextNotice();
  });

  describe("the workers' prompts banner", () => {
    const running = {
      id: "running",
      coordinatorId: "coordinator-1",
      projectId: "project-1",
      conversationId: "conversation-1",
      kind: "environment" as const,
      resourceId: "worker-env",
      requestId: "running",
      createdAt: new Date().toISOString(),
      delegation: {
        requestedAt: new Date().toISOString(),
        workerTabId: "worker-tab",
        state: "running" as const,
        request: { summary: "Fix the parser", agent: "claude" as const },
      },
    };
    const worker = { id: "worker-env", projectId: "project-1", name: "api-fix" } as Environment;
    const previousEnvironments = appCommandStore(environmentStore).getState().environments;

    beforeEach(() => {
      workerPromptsForTest = [];
      listHumanPrompts.mockClear();
      appCommandStore(environmentStore).setState({ environments: [worker] });
      ensuredSnapshot = { ...snapshot, workflows: [running] };
    });
    afterEach(() => {
      workerPromptsForTest = [];
      appCommandStore(environmentStore).setState({ environments: previousEnvironments });
    });

    test.each([
      ["local", 1400],
      ["local", 390],
    ] as const)(
      "populated %s coordinator DOM at %ipx keeps prompts and controls without Work UI",
      async (_route, width) => {
        const happyDOM = (window as unknown as { happyDOM: { setURL(url: string): void } })
          .happyDOM;
        const previousURL = window.location.href;
        const previousWidth = window.innerWidth;
        try {
          happyDOM.setURL("http://localhost/");
          Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
          ensuredSnapshot = {
            ...snapshot,
            workflowStore: "near-limit",
            workflows: [
              running,
              ...(["build-pipeline", "multi-review", "graph-run"] as const).map((kind) => ({
                ...running,
                id: kind,
                kind,
                resourceId: kind,
              })),
            ],
          };
          workerPromptsForTest = [
            {
              id: "waiting",
              environmentId: worker.id,
              tabId: "worker-tab",
              source: "agent-tool",
              since: new Date().toISOString(),
              prompt: { kind: "secret", wantsEnter: false, text: "Password:", key: "secret" },
            },
          ];
          renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
          await screen.findByTestId("native-agent");
          await screen.findByRole("button", { name: "Open api-fix" });
          expect(screen.getByRole("button", { name: /^Pause$/ })).toBeTruthy();
          expect(screen.getByText("Coordinator work records are nearly full.")).toBeTruthy();
          expect(screen.queryByRole("complementary", { name: /^Work$/ }) === null).toBe(true);
          expect(screen.queryByRole("button", { name: /^(Show|Hide) work$/i }) === null).toBe(true);
          expect(document.querySelector("[data-coordinator-work]") === null).toBe(true);
          expect(screen.queryByText(/next wake/i) === null).toBe(true);
          fireEvent.click(screen.getByRole("button", { name: "Open api-fix" }));
          await waitFor(() =>
            expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(worker.id),
          );
        } finally {
          cleanup();
          happyDOM.setURL(previousURL);
          Object.defineProperty(window, "innerWidth", { configurable: true, value: previousWidth });
        }
      },
    );

    test("fetches only this coordinator's materialized local workers, deduplicating environments", async () => {
      ensuredSnapshot = {
        ...snapshot,
        workflows: [
          running,
          { ...running, id: "duplicate" },
          { ...running, id: "build", kind: "build-pipeline", resourceId: "build-env" },
          { ...running, id: "review", kind: "multi-review", resourceId: "review-env" },
          { ...running, id: "pending", resourceId: "pending-env", pending: true },
          { ...running, id: "foreign", resourceId: "foreign-env", coordinatorId: "other" },
          { ...running, id: "remote", resourceId: "remote-env", nodeId: "bk_leaf" },
        ],
      };
      renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
      await screen.findByTestId("native-agent");
      await waitFor(() => expect(listHumanPrompts).toHaveBeenCalled());
      expect(
        listHumanPrompts.mock.calls.every(([ids]) => ids.length === 1 && ids[0] === worker.id),
      ).toBe(true);
    });

    test("remote prompt Open targets its node, project, environment and tab and disconnect removes it", async () => {
      const priorPortal = portalStore.getState();
      const priorRemote = useRemoteWorkspaceStore.getState();
      const node = {
        nodeId: "bk_leaf",
        available: true,
        loadedAt: 1,
        view: { displayName: "Build box" },
        environments: [
          {
            ref: { backendId: "bk_leaf", environmentId: "worker-env" },
            projectId: "leaf-project",
            name: "remote-api",
            status: "running",
          },
        ],
      };
      const invoke = spyOn(portalStore, "invokeOnNode").mockResolvedValue({
        prompts: [
          {
            id: "remote-prompt",
            environmentId: "worker-env",
            tabId: "worker-tab",
            source: "agent-tool",
            since: new Date().toISOString(),
            prompt: {
              kind: "secret",
              wantsEnter: false,
              text: "Remote password:",
              key: "remote-secret",
            },
          },
        ],
      });
      const subscribe = spyOn(nodeEvents, "subscribeNodeEvents").mockReturnValue(() => {});
      portalStore.store.setState({ selfId: "bk_cmd" as never, nodes: [node] as never });
      ensuredSnapshot = { ...snapshot, workflows: [{ ...running, nodeId: "bk_leaf" }] };
      try {
        renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
        const open = await screen.findByRole("button", { name: "Open remote-api on Build box" });
        expect(invoke).toHaveBeenCalledWith("bk_leaf", "list_human_prompts", {
          environmentIds: ["worker-env"],
        });
        fireEvent.click(open);
        expect(useRemoteWorkspaceStore.getState().active).toMatchObject({
          nodeId: "bk_leaf",
          projectId: "leaf-project",
          environmentId: "worker-env",
        });
        expect(
          useRemoteWorkspaceStore.getState().requests["bk_leaf"]?.request.workTarget,
        ).toMatchObject({
          environmentId: "worker-env",
          tabId: "worker-tab",
        });
        act(() => portalStore.store.setState({ nodes: [{ ...node, available: false }] as never }));
        await waitFor(() => expect(screen.queryByText(/Remote password:/) === null).toBe(true));
        expect(
          screen.queryByRole("button", { name: "Open remote-api on Build box" }) === null,
        ).toBe(true);
      } finally {
        cleanup();
        invoke.mockRestore();
        subscribe.mockRestore();
        portalStore.store.setState(priorPortal, true);
        useRemoteWorkspaceStore.setState(priorRemote, true);
      }
    });

    test("the prompt banner's Open goes to the waiting worker's tab", async () => {
      workerPromptsForTest = [
        {
          id: "tool-1",
          environmentId: "worker-env",
          tabId: "worker-tab",
          source: "agent-tool",
          since: new Date().toISOString(),
          prompt: { kind: "secret", wantsEnter: false, text: "Password:", key: "secret" },
        },
      ];
      renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
      await screen.findByTestId("native-agent");
      fireEvent.click(await screen.findByRole("button", { name: "Open api-fix" }));
      await waitFor(() =>
        expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("worker-env"),
      );
    });
  });

  test("shows a side agent split into its own tab group beside the main coordinator", async () => {
    const base = snapshot.workspace.conversations[0]!;
    const side = {
      ...base,
      id: "side-1",
      tabId: "coordinator-side-1",
      logicalSessionKey: "coordinator-coordinator-1:side-1",
      title: "Side 1",
      role: "side" as const,
      sideOrdinal: 1,
    };
    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [{ ...base, title: "Coordinator", role: "main" }, side],
        selectedConversationId: "conversation-1",
      },
    };
    // What dragging the side tab onto the right edge of the group leaves behind.
    const single = reconcileCoordinatorLayout(null, ["conversation-1", "side-1"]);
    const split = splitCoordinatorPaneAtEdge(
      single,
      single.activePaneId,
      "right",
      "side-1",
      single.activePaneId,
    );
    appCommandStore(coordinatorPaneLayoutStore).getState().setLayout("project-1", split);

    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);

    await waitFor(() => expect(screen.getAllByTestId("native-agent")).toHaveLength(2));
    const agents = screen.getAllByTestId("native-agent");
    expect(agents.map((agent) => agent.getAttribute("data-tab-id"))).toEqual([
      "coordinator-tab",
      "coordinator-side-1",
    ]);
    // Each group has its own strip, holding only its own tab.
    const mainPane = agents[0]!.closest("[data-coordinator-pane]")!;
    const sidePane = agents[1]!.closest("[data-coordinator-pane]")!;
    expect(mainPane).not.toBe(sidePane);
    expect(mainPane.textContent).toContain("Coordinator");
    expect(mainPane.textContent).not.toContain("Side 1");
    expect(sidePane.textContent).toContain("Side 1");
    // The backend's selection is revealed: the main's group owns shortcuts.
    await waitFor(() => expect(agents[0]!.getAttribute("data-owns-shortcuts")).toBe("true"));
    expect(agents[1]!.getAttribute("data-owns-shortcuts")).toBe("false");

    // Working in the side group focuses it and selects its conversation.
    fireEvent.click(agents[1]!);
    await waitFor(() => expect(select).toHaveBeenCalledWith("project-1", "side-1"));
    expect(screen.getAllByTestId("native-agent")[1]!.getAttribute("data-owns-shortcuts")).toBe(
      "true",
    );
  });

  function setupGroups() {
    const base = snapshot.workspace.conversations[0]!;
    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [
          { ...base, role: "main", title: "Coordinator" },
          {
            ...base,
            id: "side-1",
            tabId: "side-tab",
            role: "side",
            title: "Side 1",
            sideOrdinal: 1,
          },
          {
            ...base,
            id: "side-2",
            tabId: "side-tab-2",
            role: "side",
            title: "Side 2",
            sideOrdinal: 2,
          },
        ],
      },
    };
    const single = reconcileCoordinatorLayout(
      null,
      ensuredSnapshot.workspace.conversations.map((item) => item.id),
    );
    const split = splitCoordinatorPaneAtEdge(
      single,
      single.activePaneId,
      "right",
      "side-1",
      single.activePaneId,
    );
    appCommandStore(coordinatorPaneLayoutStore).getState().setLayout("project-1", split);
    return split;
  }

  test("switching the front conversation keeps the panel-wide notice's element", async () => {
    const base = snapshot.workspace.conversations[0]!;
    ensuredSnapshot = {
      ...snapshot,
      workflowStore: "full",
      workspace: {
        ...snapshot.workspace,
        conversations: [
          { ...base, role: "main", title: "Coordinator" },
          {
            ...base,
            id: "side-1",
            tabId: "side-tab",
            role: "side",
            title: "Side 1",
            sideOrdinal: 1,
          },
        ],
      },
    };
    select.mockImplementationOnce(async () => {
      ensuredSnapshot = {
        ...ensuredSnapshot,
        workspace: { ...ensuredSnapshot.workspace, selectedConversationId: "side-1" },
      };
      return ensuredSnapshot;
    });
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await waitFor(() =>
      expect(screen.getByTestId("native-agent").getAttribute("data-tab-id")).toBe(
        "coordinator-tab",
      ),
    );
    const notice = await screen.findByRole("alert", { name: "Work records full" });
    const pane = screen.getByTestId("native-agent").closest("[data-coordinator-pane]")!;
    expect(pane.contains(notice)).toBe(true);

    fireEvent.click(screen.getByRole("tab", { name: /^Side 1/ }));
    await waitFor(() =>
      expect(screen.getByTestId("native-agent").getAttribute("data-tab-id")).toBe("side-tab"),
    );
    expect(notice.isConnected).toBe(true);
    expect(screen.getByRole("alert", { name: "Work records full" }) === notice).toBe(true);
  });

  test("keeps the newest pane intent through deferred selection answers and view reads", async () => {
    setupGroups();
    const initial = ensuredSnapshot;
    let resolveSide!: (value: CoordinatorSnapshot) => void;
    let resolveMain!: (value: CoordinatorSnapshot) => void;
    select.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSide = resolve;
        }),
    );
    select.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMain = resolve;
        }),
    );
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await waitFor(() => expect(screen.getAllByTestId("native-agent")).toHaveLength(2));
    const agents = screen.getAllByTestId("native-agent");
    fireEvent.click(agents[1]!);
    fireEvent.click(agents[0]!);
    expect(select).toHaveBeenCalledTimes(1);
    const sideSelected = {
      ...initial,
      workspace: { ...initial.workspace, selectedConversationId: "side-1" },
    };
    ensuredSnapshot = sideSelected;
    await act(async () => {
      resolveSide(sideSelected);
    });
    await waitFor(() => expect(select).toHaveBeenLastCalledWith("project-1", "conversation-1"));
    // An authoritative reconciliation snapshot of B must not steal focus while A waits.
    const reads = getCoordinatorView.mock.calls.length;
    await act(async () => {
      dispatchResourceChange({
        resource: "coordinator",
        id: "project-1",
        projectId: "project-1",
        revision: 1,
      });
    });
    await waitFor(() => expect(getCoordinatorView.mock.calls.length).toBeGreaterThan(reads));
    expect(screen.getAllByTestId("native-agent")[0]!.getAttribute("data-owns-shortcuts")).toBe(
      "true",
    );
    ensuredSnapshot = initial;
    await act(async () => {
      resolveMain(initial);
    });
    await waitFor(() =>
      expect(screen.getAllByTestId("native-agent")[0]!.getAttribute("data-owns-shortcuts")).toBe(
        "true",
      ),
    );
    expect(focusedCoordinatorConversationId(storedLayout())).toBe("conversation-1");
    expect(select).toHaveBeenCalledTimes(2);
  });

  test("focus entry and stopped pointer bubbling transfer shortcut ownership", async () => {
    setupGroups();
    select.mockImplementationOnce(async () => {
      ensuredSnapshot = {
        ...ensuredSnapshot,
        workspace: { ...ensuredSnapshot.workspace, selectedConversationId: "side-1" },
      };
      return ensuredSnapshot;
    });
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await waitFor(() => expect(screen.getAllByTestId("native-agent")).toHaveLength(2));
    const agents = screen.getAllByTestId("native-agent");
    fireEvent.focusIn(agents[1]!, { relatedTarget: agents[0] });
    await waitFor(() => expect(select).toHaveBeenCalledWith("project-1", "side-1"));
    expect(agents[1]!.getAttribute("data-owns-shortcuts")).toBe("true");
    await waitFor(() =>
      expect(useActiveCoordinatorConversationStore.getState().active).toMatchObject({
        tabId: ensuredSnapshot.workspace.conversations.find(
          (conversation) => conversation.id === "side-1",
        )!.tabId,
        data: { environmentId: coordinatorRuntimeId("coordinator-1", "side-1") },
      }),
    );
    const stop = (event: Event) => event.stopPropagation();
    agents[0]!.addEventListener("pointerdown", stop);
    fireEvent.pointerDown(agents[0]!);
    await waitFor(() => expect(select).toHaveBeenLastCalledWith("project-1", "conversation-1"));
    expect(agents[0]!.getAttribute("data-owns-shortcuts")).toBe("true");
    await waitFor(() =>
      expect(useActiveCoordinatorConversationStore.getState().active).toMatchObject({
        tabId: "coordinator-tab",
        data: { environmentId: coordinatorRuntimeId("coordinator-1", "conversation-1") },
      }),
    );
    agents[0]!.removeEventListener("pointerdown", stop);
  });

  test.each(["split", "move"])(
    "a drag %s selects its newly focused conversation",
    async (action) => {
      const layout = setupGroups();
      let changeLayout!: Parameters<typeof paneTree.CoordinatorPaneTree>[0]["onLayoutChange"];
      const original = paneTree.CoordinatorPaneTree;
      const treeSpy = spyOn(paneTree, "CoordinatorPaneTree").mockImplementation((props) => {
        changeLayout = props.onLayoutChange;
        return original(props);
      });
      try {
        select.mockImplementationOnce(async () => ({
          ...ensuredSnapshot,
          workspace: { ...ensuredSnapshot.workspace, selectedConversationId: "side-2" },
        }));
        renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
        await waitFor(() => expect(screen.getAllByTestId("native-agent")).toHaveLength(2));
        const [left, right] = collectCoordinatorLeaves(layout.root);
        act(() =>
          changeLayout((current) =>
            action === "split"
              ? splitCoordinatorPaneAtEdge(current, left!.id, "bottom", "side-2", left!.id)
              : moveCoordinatorConversation(current, left!.id, right!.id, "side-2"),
          ),
        );
        await waitFor(() => expect(select).toHaveBeenCalledWith("project-1", "side-2"));
        expect(focusedCoordinatorConversationId(storedLayout())).toBe("side-2");
      } finally {
        treeSpy.mockRestore();
      }
    },
  );

  test("New side agent from a non-focused group places and focuses the created conversation there", async () => {
    const layout = setupGroups();
    select.mockImplementationOnce(async () => ensuredSnapshot);
    const [, right] = collectCoordinatorLeaves(layout.root);
    const created = {
      ...ensuredSnapshot.workspace.conversations[1]!,
      id: "side-3",
      tabId: "side-tab-3",
      title: "Side 3",
      sideOrdinal: 3,
    };
    createConversation.mockImplementationOnce(async () => {
      ensuredSnapshot = {
        ...ensuredSnapshot,
        workspace: {
          ...ensuredSnapshot.workspace,
          conversations: [...ensuredSnapshot.workspace.conversations, created],
          selectedConversationId: created.id,
        },
      };
      return ensuredSnapshot;
    });
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await waitFor(() => expect(screen.getAllByTestId("native-agent")).toHaveLength(2));
    const sidePane = screen.getAllByTestId("native-agent")[1]!.closest("[data-coordinator-pane]")!;
    const newButton = Array.from(sidePane.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("New side agent"),
    )!;
    select.mockClear();
    fireEvent.pointerDown(newButton);
    fireEvent.focus(newButton);
    fireEvent.click(newButton);
    await waitFor(() => expect(screen.getByRole("tab", { name: "Side 3, Codex" })).toBeTruthy());
    await waitFor(() => expect(focusedCoordinatorConversationId(storedLayout())).toBe("side-3"));
    const stored = storedLayout();
    expect(stored.activePaneId).toBe(right!.id);
    expect(collectCoordinatorLeaves(stored.root)[1]!.conversationIds).toEqual(["side-1", "side-3"]);
    // Pressing in the strip no longer selects the group's front tab on the way.
    expect(select.mock.calls.some((call) => (call as unknown[])[1] === "side-1")).toBe(false);
  });

  test("New side agent names the empty unassigned side agents for the backend to close", async () => {
    const base = snapshot.workspace.conversations[0]!;
    const side = (id: string, sideOrdinal: number) => ({
      ...base,
      id,
      tabId: `tab-${id}`,
      title: `Side ${sideOrdinal}`,
      role: "side" as const,
      sideOrdinal,
      agent: undefined,
    });
    ensuredSnapshot = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [
          { ...base, role: "main" as const },
          side("side-empty", 1),
          side("side-typed", 2),
        ],
      },
    };
    const typedKey = createSessionKey(
      coordinatorRuntimeId(snapshot.workspace.id, "side-typed"),
      "tab-side-typed",
    );
    appCommandStore(nativeComposeStore).getState().updateDraft(typedKey, { text: "Not sent yet" });
    createConversation.mockImplementationOnce(async () => ensuredSnapshot);
    try {
      renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
      await screen.findByTestId("native-agent");
      const newButton = screen
        .getAllByRole("button")
        .find((button) => button.textContent?.includes("New side agent"))!;
      fireEvent.click(newButton);
      await waitFor(() => expect(createConversation).toHaveBeenCalled());
      expect(createConversation.mock.calls[0] as unknown[]).toEqual([
        "project-1",
        undefined,
        ["side-empty"],
      ]);
    } finally {
      appCommandStore(nativeComposeStore).getState().clearDraft(typedKey);
    }
  });

  test("closing the only tab of a split group collapses the group", async () => {
    const base = snapshot.workspace.conversations[0]!;
    const side = {
      ...base,
      id: "side-1",
      tabId: "coordinator-side-1",
      title: "Side 1",
      role: "side" as const,
      sideOrdinal: 1,
    };
    const both = {
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [{ ...base, title: "Coordinator", role: "main" as const }, side],
      },
    };
    ensuredSnapshot = both;
    const single = reconcileCoordinatorLayout(null, ["conversation-1", "side-1"]);
    appCommandStore(coordinatorPaneLayoutStore)
      .getState()
      .setLayout(
        "project-1",
        splitCoordinatorPaneAtEdge(
          single,
          single.activePaneId,
          "right",
          "side-1",
          single.activePaneId,
        ),
      );
    closeConversation.mockImplementationOnce(async () => ({
      ...both,
      workspace: {
        ...both.workspace,
        conversations: [
          both.workspace.conversations[0]!,
          { ...side, closedAt: new Date(1).toISOString() },
        ],
      },
    }));

    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    await waitFor(() => expect(screen.getAllByTestId("native-agent")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Close Side 1" }));

    await waitFor(() => expect(screen.getAllByTestId("native-agent")).toHaveLength(1));
    expect(document.querySelectorAll("[data-coordinator-pane]")).toHaveLength(1);
  });

  test("clearing an instruction that was replaced says so and shows the one that stands", async () => {
    const withInstruction = (id: string, summary: string): CoordinatorSnapshot => ({
      ...snapshot,
      workspace: {
        ...snapshot.workspace,
        conversations: [
          {
            ...snapshot.workspace.conversations[0]!,
            standingInstruction: {
              id,
              text: summary,
              summary,
              savedAt: "2027-01-01T00:10:00.000Z",
              sourceTurnStartedAt: "2027-01-01T00:10:00.000Z",
            },
          },
        ],
      },
    });
    ensuredSnapshot = withInstruction("instruction-1", "Build the backlog");
    clearStandingInstruction.mockImplementationOnce(async () =>
      withInstruction("instruction-2", "Build the next backlog"),
    );
    renderInAppCommandScope(<CoordinatorPanel projectId="project-1" />);
    const strip = await screen.findByRole("region", { name: "Standing instruction" });
    expect(strip.textContent).toContain("Build the backlog");
    fireEvent.click(within(strip).getByRole("button", { name: "Clear" }));
    expect(await screen.findByText(/Nothing was cleared/)).toBeTruthy();
    expect(clearStandingInstruction).toHaveBeenCalledWith(
      "project-1",
      "conversation-1",
      "instruction-1",
    );
    expect(screen.getByRole("region", { name: "Standing instruction" }).textContent).toContain(
      "Build the next backlog",
    );
  });
});
