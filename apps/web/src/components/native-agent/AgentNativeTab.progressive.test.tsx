/**
 * Controller behaviour on the progressive view.
 *
 * The main tab suite drives the legacy joined projection. This one advertises
 * `progressiveViewVersions: [1]` so the three domain reads land independently,
 * and pins the rules that depend on that split: a cached transcript is readable
 * and editable before session state arrives, actions are not, and a refresh
 * over an authoritative snapshot never withdraws either.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  NativeAgentDiscoveryUpdate,
  NativeAgentSessionProjection,
  NativeAgentSessionStateUpdate,
  NativeAgentSessionStateView,
  NativeAgentTabData,
  NativeAgentTranscriptUpdate,
  NativeAgentTranscriptView,
  NativeAgentViewIdentity,
} from "@orkestrator/protocol/native-agent";
import { nativeAgentCapabilities } from "@orkestrator/protocol/native-agent";
import { AGENT_INTERACTION_CONTRACT_VERSION } from "@orkestrator/protocol/agent-interactions";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import * as realBackend from "@/lib/backend";
import type { AgentAccountLoginProgress } from "@orkestrator/protocol/agent-accounts";
import * as realVirtualizedMessageList from "@/components/chat/VirtualizedMessageList";
import { environmentStore } from "@/stores/environmentStore";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { installFakeReadCoordinator } from "@/lib/testing/read-coordinator";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { nativeComposeDraft, nativeComposeStore } from "@/stores/nativeComposeStore";
import {
  createAgentHandoffSnapshot,
  prependAgentHandoffHistory,
  resetAgentHandoffCache,
  type AgentHandoffSnapshot,
} from "@/lib/agent-handoff";
import { installSessionWaitClock } from "./session-wait-clock.test-support";
import type { FakeClock } from "@/lib/testing/read-coordinator";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { appCommandStore } from "@/test/app-command-store";
import { mockToast, mockToastError, resetSonnerMocks } from "../../../../../tests/mocks/sonner";

interface TestMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  parts: NativeMessage["parts"];
}

const realBackendSnapshot = { ...realBackend };
const realVirtualizedMessageListSnapshot = { ...realVirtualizedMessageList };

// The virtualizer renders nothing in jsdom, so every transcript assertion here
// would pass or fail for the wrong reason. Render the rows directly instead.
mock.module("@/components/chat/VirtualizedMessageList", () => ({
  ...realVirtualizedMessageListSnapshot,
  VirtualizedMessageList: (props: {
    messages: NativeMessage[];
    inertRows?: boolean;
    header?: unknown;
    footer?: unknown;
    emptyState?: unknown;
    computeItemKey: (index: number, message: NativeMessage) => string;
    renderMessage: (
      index: number,
      message: NativeMessage,
      previous: NativeMessage | null,
    ) => unknown;
  }) => (
    <div data-testid="progressive-transcript-list">
      {props.header as never}
      {props.messages.length === 0 ? (props.emptyState as never) : null}
      {props.messages.map((entry, index) => (
        <div
          key={props.computeItemKey(index, entry)}
          data-message-id={entry.id}
          inert={props.inertRows}
        >
          {
            props.renderMessage(
              index,
              entry,
              index > 0 ? (props.messages[index - 1] ?? null) : null,
            ) as never
          }
        </div>
      ))}
      {props.footer as never}
    </div>
  ),
}));

const identity: NativeAgentViewIdentity = {
  backendInstanceId: "backend-1",
  environmentId: "env-1",
  platform: "codex",
  logicalSessionKey: "env-env-1:tab-progressive",
  providerSessionId: "codex-session",
  sourceGeneration: "generation-1",
};

let transcriptUpdates: Array<() => Promise<NativeAgentTranscriptUpdate<TestMessage>>> = [];
let stateUpdates: Array<() => Promise<NativeAgentSessionStateUpdate>> = [];
let fallbackStateRead: (() => Promise<NativeAgentSessionStateUpdate>) | undefined;
let transcriptReads = 0;
let transcriptInputs: Array<{ freshSource?: boolean; forceSnapshot?: boolean }> = [];
let dispatched: string[] = [];
let backgroundTaskStops: string[] = [];
let discoveryRead: (() => Promise<NativeAgentDiscoveryUpdate>) | undefined;
let handoffRead: (() => Promise<AgentHandoffSnapshot | null>) | undefined;
let adoptionRead: (() => Promise<unknown>) | undefined;
let authStatusRead: (() => Promise<unknown>) | undefined;
let accountLogin: AgentAccountLoginProgress = { state: "idle" };
let replacementSessionId: string | undefined;
const resumeSessionMock = mock(async (input: { providerSessionId: string }) => ({
  ...seedProjection([]),
  sessionId: input.providerSessionId,
  revision: 10,
}));

const dispatchNativeAgentIntentMock = mock(async (input: { prompt?: string }) => {
  dispatched.push(input.prompt ?? "");
  return { outcome: "accepted" as const, requestId: "request-1" };
});
const stopNativeAgentBackgroundTaskMock = mock(async (input: { taskId: string }) => {
  backgroundTaskStops.push(input.taskId);
  return null;
});

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentSyncCapabilities: async () => ({
    historyPagingVersions: [1],
    progressiveViewVersions: [1],
  }),
  ensureNativeAgentSession: async () => ({
    providerSessionId: replacementSessionId ?? identity.providerSessionId,
    logicalSessionKey: identity.logicalSessionKey,
    environmentId: identity.environmentId,
    agent: identity.platform,
  }),
  adoptNativeAgentSession: async (
    input: Parameters<typeof realBackendSnapshot.adoptNativeAgentSession>[0],
  ) => adoptionRead?.() ?? input,
  resumeNativeAgentSession: resumeSessionMock,
  getNativeAgentAuthStatus: async () => authStatusRead?.() ?? { authenticated: false },
  getAgentAccountLogin: async () => accountLogin,
  listAgentAccounts: async () => ({
    accounts: [],
    active: { claude: "default", codex: "default" },
  }),
  getNativeAgentTranscriptUpdate: async (input: {
    freshSource?: boolean;
    forceSnapshot?: boolean;
  }) => {
    transcriptReads += 1;
    transcriptInputs.push({ freshSource: input.freshSource, forceSnapshot: input.forceSnapshot });
    const next = transcriptUpdates.shift();
    if (next) return next();
    return {
      viewVersion: 1,
      status: "unchanged",
      token: "transcript-unscripted",
      identity,
    } satisfies NativeAgentTranscriptUpdate<TestMessage>;
  },
  getNativeAgentSessionStateUpdate: async () => {
    const next = stateUpdates.shift() ?? fallbackStateRead;
    if (next) return next();
    return {
      viewVersion: 1,
      status: "unchanged",
      token: "state-unscripted",
      identity,
    } satisfies NativeAgentSessionStateUpdate;
  },
  getNativeAgentDiscoveryUpdate: async () =>
    discoveryRead
      ? discoveryRead()
      : ({
          viewVersion: 1,
          status: "snapshot",
          token: "discovery-1",
          value: { identity, sections: {} },
        } satisfies NativeAgentDiscoveryUpdate),
  getAgentHandoff: async () => {
    const snapshot = await handoffRead?.();
    return snapshot
      ? { id: snapshot.id, environmentId: snapshot.environmentId, version: 1, snapshot }
      : null;
  },
  dispatchNativeAgentIntent: dispatchNativeAgentIntentMock,
  stopNativeAgentBackgroundTask: stopNativeAgentBackgroundTaskMock,
  getNativeAgentModelCatalog: async () => [],
  listNativeAgentResumableSessions: async () => [
    { sessionId: "conversation-b", title: "Conversation B" },
  ],
  getFileTree: async () => [],
  getLocalFileTree: async () => [],
}));

const { AgentNativeTab } = await import("./AgentNativeTab");
const { PENDING_PREVIEW_CONFIRMATION_LIMIT, resetNativeAgentSyncCapabilityForTests } =
  await import("@/hooks/useNativeAgentSession");

afterAll(() => {
  resetNativeAgentSyncCapabilityForTests();
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("@/components/chat/VirtualizedMessageList", () => realVirtualizedMessageListSnapshot);
});

function tabData(): NativeAgentTabData {
  return {
    platform: identity.platform,
    environmentId: "env-1",
    containerId: "container-1",
    sessionId: identity.providerSessionId,
    isLocal: false,
  };
}

function message(id: string, content: string): TestMessage {
  return {
    id,
    role: "assistant",
    content,
    createdAt: "2026-09-09T00:00:00.000Z",
    parts: [{ type: "text", content }],
  };
}

function transcriptSnapshot(
  token: string,
  messages: TestMessage[],
  extras: Partial<NativeAgentTranscriptView<TestMessage>> = {},
): NativeAgentTranscriptUpdate<TestMessage> {
  return {
    viewVersion: 1,
    status: "snapshot",
    token,
    value: {
      identity,
      freshness: messages.length === 0 ? "empty" : "current",
      messages,
      historyEpoch: "epoch-1",
      historyComplete: true,
      ...extras,
    },
  };
}

function stateView(extras: Partial<NativeAgentSessionStateView> = {}): NativeAgentSessionStateView {
  return {
    identity,
    connection: "connected",
    turn: { phase: "idle" },
    interactions: [],
    composerControls: [],
    capabilities: nativeAgentCapabilities(identity.platform),
    notices: [],
    ...extras,
  };
}

function stateSnapshot(
  token: string,
  extras: Partial<NativeAgentSessionStateView> = {},
): NativeAgentSessionStateUpdate {
  return { viewVersion: 1, status: "snapshot", token, value: stateView(extras) };
}

function seedProjection(messages: TestMessage[]): NativeAgentSessionProjection<TestMessage> {
  return {
    platform: identity.platform,
    environmentId: "env-1",
    sessionId: identity.providerSessionId,
    connection: "connected",
    turn: { phase: "idle" },
    messages,
    interactions: [],
    composerControls: [],
    capabilities: nativeAgentCapabilities(identity.platform),
    revision: 1,
    generation: "generation-1",
  };
}

function seedTranscriptCache(
  transcriptAvailability: "unavailable" | "cached" | "current" | "empty",
) {
  appCommandStore(nativeAgentProjectionStore)
    .getState()
    .setProgressiveCache(identity.logicalSessionKey, {
      identity,
      transcriptAvailability,
      transcriptRefreshing: true,
      stateAvailability: "refreshing",
    });
}

function neverSettlingTranscript(): () => Promise<NativeAgentTranscriptUpdate<TestMessage>> {
  return () => new Promise<NativeAgentTranscriptUpdate<TestMessage>>(() => {});
}

function neverSettlingState(): () => Promise<NativeAgentSessionStateUpdate> {
  return () => new Promise<NativeAgentSessionStateUpdate>(() => {});
}

const pendingApproval: NativeAgentSessionStateView["interactions"] = [
  {
    version: AGENT_INTERACTION_CONTRACT_VERSION,
    id: "approval-1",
    provider: "codex",
    kind: "command-approval",
    origin: "interactive-native",
    sessionId: identity.providerSessionId,
    state: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    presentation: {
      title: "Approve command",
      body: "Command: rm -rf build",
      questions: [],
      confirmLabel: "Approve",
      declineLabel: "Deny",
    },
  },
];

beforeEach(() => {
  identity.providerSessionId = "codex-session";
  identity.platform = "codex";
  identity.sourceGeneration = "generation-1";
  resetNativeAgentSyncCapabilityForTests();
  transcriptUpdates = [];
  stateUpdates = [];
  fallbackStateRead = undefined;
  transcriptReads = 0;
  transcriptInputs = [];
  dispatched = [];
  backgroundTaskStops = [];
  discoveryRead = undefined;
  handoffRead = undefined;
  resetAgentHandoffCache();
  adoptionRead = undefined;
  authStatusRead = undefined;
  accountLogin = { state: "idle" };
  replacementSessionId = undefined;
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  resumeSessionMock.mockClear();
  dispatchNativeAgentIntentMock.mockClear();
  stopNativeAgentBackgroundTaskMock.mockClear();
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "Progressive test",
        order: 0,
        setupPhase: "ready",
      } as never,
    ],
  });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

afterEach(() => {
  cleanup();
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

/**
 * Advances the read coordinator's fake clock one running-turn poll at a time
 * until `assertion` holds.
 */
async function pollUntil(clock: FakeClock, assertion: () => void, polls = 10): Promise<void> {
  for (let poll = 0; ; poll += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      if (poll >= polls) throw error;
    }
    await act(() => clock.advance(500));
  }
}

function renderTab(beforeSend?: () => Promise<void | boolean>) {
  return renderInAppCommandScope(
    <AgentNativeTab tabId="tab-progressive" data={tabData()} isActive beforeSend={beforeSend} />,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

function currentDraft() {
  return nativeComposeDraft(
    appCommandStore(nativeComposeStore).getState(),
    identity.logicalSessionKey,
  );
}

async function holdMessage(text: string) {
  const composer = await screen.findByRole("textbox");
  fireEvent.input(composer, { target: { textContent: text } });
  fireEvent.keyDown(composer, { key: "Enter" });
  await waitFor(() =>
    expect(screen.getByText(/Connecting to .+… your message sends/)).toBeTruthy(),
  );
  expect(currentDraft().text).toBe(text);
  expect(dispatched).toEqual([]);
}

/** The hold ended without a send, and `text` is still the draft. */
async function expectUnsent(feedback: RegExp, text: string) {
  await waitFor(() => expect(screen.getByText(feedback)).toBeTruthy());
  expect(currentDraft().text).toBe(text);
  expect(currentDraft().heldSubmit).toBeUndefined();
  expect(screen.queryByText(/your message sends as soon as the session is ready/) === null).toBe(
    true,
  );
  expect(dispatched).toEqual([]);
}

describe("AgentNativeTab progressive controller", () => {
  test("orders cleanup notices with rowless tasks and pinned settled cards using transcript anchors", async () => {
    identity.platform = "claude";
    const launch: TestMessage = {
      ...message("launch", "Launch context"),
      createdAt: "2026-10-25T09:59:00.000Z",
      parts: [
        { type: "text", content: "Launch context" },
        {
          type: "tool-invocation",
          content: "Investigate rendering",
          toolName: "Agent",
          toolUseId: "launch-1",
          toolState: "success",
          toolArgs: { description: "Investigate rendering", run_in_background: true },
        },
      ],
    };
    transcriptUpdates = [
      async () =>
        transcriptSnapshot("transcript-1", [
          launch,
          { ...message("anchor-a", "Before cleanup"), createdAt: "2026-10-25T10:00:00.000Z" },
          { ...message("anchor-b", "After cleanup"), createdAt: "2026-10-25T10:01:00.000Z" },
        ]),
    ];
    stateUpdates = [
      async () =>
        stateSnapshot("state-1", {
          backgroundTasks: [
            {
              id: "agent-1",
              toolUseId: "launch-1",
              description: "Investigate rendering",
              status: "completed",
              settledAt: "2026-10-25T10:00:20.000Z",
            },
            {
              id: "rowless-settled",
              description: "Build the image",
              status: "completed",
              settledAt: "2026-10-25T10:00:40.000Z",
            },
            {
              id: "rowless-live",
              description: "Watch the build",
              status: "running",
              startedAt: "2026-10-25T09:00:00.000Z",
            },
            ...["orphan-1", "orphan-2"].map((id) => ({
              id,
              status: "killed" as const,
              endReason: "resume-cleanup" as const,
              settledAt: "2026-10-25T10:00:30.000Z",
            })),
          ],
        }),
    ];

    renderTab();
    await screen.findByText("2 earlier background tasks were cleaned up");
    const rows = [...screen.getByTestId("progressive-transcript-list").children].filter((row) =>
      row.hasAttribute("data-message-id"),
    );
    expect(rows.map((row) => row.getAttribute("data-message-id"))).toEqual([
      "launch",
      "anchor-a",
      "anchor-a:settled-agents",
      "resume-cleanup:anchor-a",
      "anchor-b",
      "active-agents",
    ]);
    // Both terminal cards share the real transcript anchor even though the
    // rowless task settled after the notice's own timestamp.
    expect(rows[2]?.textContent).toContain("Investigate rendering");
    expect(rows[2]?.textContent).toContain("Build the image");
    expect(rows[3]?.textContent).toContain("2 earlier background tasks were cleaned up");
    expect(rows[5]?.textContent).toContain("Watch the build");
    expect(screen.getAllByRole("button", { name: /Task Build the image/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Stop Watch the build" })).toBeTruthy();
  });

  test("keeps a Claude agent pinned when returning before task status has refreshed", async () => {
    identity.platform = "claude";
    const launch: TestMessage = {
      ...message("launch", ""),
      parts: [
        {
          type: "tool-invocation",
          content: "Investigate rendering",
          toolName: "Agent",
          toolUseId: "launch-1",
          toolState: "success",
          toolArgs: { description: "Investigate rendering", run_in_background: true },
        },
      ],
    };
    const backgroundTasks = [
      {
        id: "agent-1",
        toolUseId: "launch-1",
        description: "Investigate rendering",
        status: "running" as const,
      },
    ];
    transcriptUpdates = [async () => transcriptSnapshot("transcript-1", [launch])];
    stateUpdates = [async () => stateSnapshot("state-1", { backgroundTasks })];
    const first = renderTab();
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Agent Investigate rendering Running/ }),
      ).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: "Stop Investigate rendering" })).toBeTruthy();
    first.unmount();

    let releaseState!: () => void;
    const heldState = new Promise<NativeAgentSessionStateUpdate>((resolve) => {
      releaseState = () => resolve(stateSnapshot("state-2", { backgroundTasks }));
    });
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-2", [launch, message("newer", "Newer work")]),
    ];
    stateUpdates = [() => heldState];
    renderTab();
    try {
      await waitFor(() => expect(screen.getByText("Newer work")).toBeTruthy());
      const agent = screen.getByRole("button", { name: /Agent Investigate rendering Running/ });
      // The launch result is already successful; losing its task snapshot
      // falsely finishes the agent and moves it above the newer work.
      expect(screen.getByText("Newer work").compareDocumentPosition(agent) & 4).toBe(4);
      // Cached cards stay visible, but Stop is an action and waits for authority.
      expect(screen.queryByRole("button", { name: "Stop Investigate rendering" }) === null).toBe(
        true,
      );
      const composer = screen.getByRole("textbox");
      fireEvent.input(composer, { target: { textContent: "too early" } });
      fireEvent.keyDown(composer, { key: "Enter" });
      await waitFor(() => expect(screen.getByText(/Connecting to Claude…/)).toBeTruthy());
      expect(dispatched).toEqual([]);
      expect(backgroundTaskStops).toEqual([]);
    } finally {
      await act(async () => {
        releaseState();
        await heldState;
      });
    }
    expect(
      screen.getByRole("button", { name: /Agent Investigate rendering Running/ }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop Investigate rendering" })).toBeTruthy();
  });

  test.each(["failed-read", "unavailable-state", "runtime-restart"] as const)(
    "keeps Claude agent-card position through %s until authority returns",
    async (transition) => {
      // A running turn polls every 500 ms; a fake clock drives the polls.
      const { clock } = installFakeReadCoordinator();
      try {
        identity.platform = "claude";
        const launch: TestMessage = {
          ...message("launch", ""),
          parts: [
            {
              type: "tool-invocation",
              content: "Investigate rendering",
              toolName: "Agent",
              toolUseId: "launch-1",
              toolState: "success",
              toolArgs: { description: "Investigate rendering", run_in_background: true },
            },
          ],
        };
        const backgroundTasks = [
          {
            id: "agent-1",
            toolUseId: "launch-1",
            description: "Investigate rendering",
            status: "running" as const,
          },
        ];
        transcriptUpdates = [async () => transcriptSnapshot("transcript-1", [launch])];
        stateUpdates = [
          async () =>
            stateSnapshot("state-1", {
              backgroundTasks,
              turn: { phase: "running" },
            }),
        ];
        renderTab();
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: /Agent Investigate rendering Running/ }),
          ).toBeTruthy(),
        );
        expect(screen.getByRole("button", { name: "Stop Investigate rendering" })).toBeTruthy();

        if (transition !== "runtime-restart") {
          transcriptUpdates = [];
          stateUpdates = [
            async () =>
              transition === "failed-read"
                ? Promise.reject(new Error("status endpoint timed out"))
                : {
                    viewVersion: 1,
                    status: "unavailable",
                    retryable: true,
                    error: "status endpoint timed out",
                  },
          ];
          // Keep the outage in force across polls. An unscripted "unchanged"
          // response would restore authority before the recovery read is held.
          fallbackStateRead = stateUpdates[0];
          await pollUntil(clock, () =>
            expect(
              screen.queryByRole("button", { name: "Stop Investigate rendering" }) === null,
            ).toBe(true),
          );
          expect(
            screen.getByRole("button", { name: /Agent Investigate rendering Running/ }),
          ).toBeTruthy();
        }

        const restarted =
          transition === "runtime-restart"
            ? { ...identity, sourceGeneration: "generation-2" }
            : identity;
        let releaseState!: () => void;
        const heldState = new Promise<NativeAgentSessionStateUpdate>((resolve) => {
          releaseState = () =>
            resolve(
              stateSnapshot(
                "state-2",
                transition === "runtime-restart" ? { identity: restarted } : { backgroundTasks },
              ),
            );
        });
        transcriptUpdates = [
          async () =>
            transcriptSnapshot("transcript-2", [launch, message("newer", "Newer work")], {
              identity: restarted,
            }),
        ];
        stateUpdates = [() => heldState];
        fallbackStateRead = () => heldState;
        try {
          await pollUntil(clock, () => expect(screen.getByText("Newer work")).toBeTruthy());
          expect(
            screen.queryByRole("button", { name: "Stop Investigate rendering" }) === null,
          ).toBe(true);
          expect(backgroundTaskStops).toEqual([]);
          const running = screen.queryByRole("button", {
            name: /Agent Investigate rendering Running/,
          });
          if (transition === "runtime-restart") {
            // A new runtime must not inherit the previous generation's pin.
            expect(running === null).toBe(true);
          } else {
            expect(running).toBeTruthy();
            expect(screen.getByText("Newer work").compareDocumentPosition(running!) & 4).toBe(4);
          }
        } finally {
          await act(async () => {
            releaseState();
            await heldState;
            fallbackStateRead = undefined;
          });
        }
        if (transition === "runtime-restart") {
          await waitFor(() =>
            expect(
              screen.queryByRole("button", { name: /Agent Investigate rendering Running/ }) ===
                null,
            ).toBe(true),
          );
        } else {
          expect(
            screen.getByRole("button", { name: /Agent Investigate rendering Running/ }),
          ).toBeTruthy();
          expect(screen.getByRole("button", { name: "Stop Investigate rendering" })).toBeTruthy();
        }
      } finally {
        cleanup();
        resetReadCoordinatorForTests();
      }
    },
  );

  test("holds a send made before session state lands and sends it once it does", async () => {
    let releaseState!: () => void;
    const heldState = new Promise<NativeAgentSessionStateUpdate>((resolve) => {
      releaseState = () => resolve(stateSnapshot("state-1"));
    });
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState];

    renderTab();
    await waitFor(() => expect(screen.getByText("Readable")).toBeTruthy());

    // The composer is editable so a draft survives the wait. A send attempted
    // now is held, visibly, rather than dispatched or dropped.
    const composer = screen.getByRole("textbox");
    expect(composer.hasAttribute("disabled")).toBe(false);
    expect(composer.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.input(composer, { target: { textContent: "too early" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(/Connecting to Codex…/)).toBeTruthy());
    expect(dispatched).toEqual([]);

    await act(async () => {
      releaseState();
      await heldState;
    });
    await waitFor(() => expect(dispatched).toEqual(["too early"]));
    expect(screen.queryByText(/Connecting to Codex…/) === null).toBe(true);
  });

  test("the connection neither sends nor clears text that was only typed", async () => {
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState.promise];
    renderTab();
    await waitFor(() => expect(screen.getByText("Readable")).toBeTruthy());
    // The button is named "Send" only once the session is connected.
    const sendButton = () => screen.queryByRole("button", { name: "Send" });
    expect(sendButton() === null).toBe(true);
    fireEvent.input(screen.getByRole("textbox"), { target: { textContent: "still typing" } });
    await waitFor(() => expect(currentDraft().text).toBe("still typing"));

    await act(async () => {
      heldState.resolve(stateSnapshot("state-1"));
      await heldState.promise;
    });
    await waitFor(() => expect(sendButton() === null).toBe(false));
    expect(currentDraft().text).toBe("still typing");
    expect(screen.getByRole("textbox").textContent).toBe("still typing");
    expect(currentDraft().heldSubmit).toBeUndefined();
    expect(dispatched).toEqual([]);
  });

  test("editing the draft withdraws a held send", async () => {
    let releaseState!: () => void;
    const heldState = new Promise<NativeAgentSessionStateUpdate>((resolve) => {
      releaseState = () => resolve(stateSnapshot("state-1"));
    });
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState];

    renderTab();
    await waitFor(() => expect(screen.getByText("Readable")).toBeTruthy());

    const composer = screen.getByRole("textbox");
    fireEvent.input(composer, { target: { textContent: "first thought" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(/Connecting to Codex…/)).toBeTruthy());
    fireEvent.input(composer, { target: { textContent: "second thought" } });
    await waitFor(() => expect(screen.queryByText(/Connecting to Codex…/) === null).toBe(true));

    await act(async () => {
      releaseState();
      await heldState;
    });
    expect(dispatched).toEqual([]);
  });

  test("a failed session-state read releases a held send unsent", async () => {
    let failState!: () => void;
    const heldState = new Promise<NativeAgentSessionStateUpdate>((_resolve, reject) => {
      failState = () => reject(new Error("status endpoint timed out"));
    });
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState];

    renderTab();
    await waitFor(() => expect(screen.getByText("Readable")).toBeTruthy());

    const composer = screen.getByRole("textbox");
    fireEvent.input(composer, { target: { textContent: "never sent" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(/Connecting to Codex…/)).toBeTruthy());

    await act(async () => {
      failState();
      await heldState.catch(() => undefined);
    });
    await expectUnsent(/Couldn't read the Codex session, so nothing was sent/, "never sent");
    expect(screen.queryByText(/Connecting to Codex…/) === null).toBe(true);
  });

  test("replays a held submit as a sent row while its check runs", async () => {
    const state = deferred<NativeAgentSessionStateUpdate>();
    const check = deferred<void>();
    const beforeSend = mock(() => check.promise);
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => state.promise];
    renderTab(beforeSend);
    await holdMessage("Send after authority");
    expect(beforeSend).not.toHaveBeenCalled();

    await act(async () => state.resolve(stateSnapshot("state-1")));
    await waitFor(() => expect(beforeSend).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("transcript-region").textContent).toContain("Send after authority");
    expect(screen.getByRole("textbox").textContent).toBe("");
    expect(dispatched).toEqual([]);

    await act(async () => check.resolve());
    await waitFor(() => expect(dispatched).toEqual(["Send after authority"]));
    expect(currentDraft().heldSubmit).toBeUndefined();
  });

  test("retains a held send across an environment switch and dispatches once on return", async () => {
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState.promise];
    const view = renderTab();
    await holdMessage("survives switching");
    view.rerender(<div>Another environment is active</div>);
    await act(async () => {
      heldState.resolve(stateSnapshot("state-1"));
      await heldState.promise;
    });
    expect(currentDraft().heldSubmit?.text).toBe("survives switching");
    expect(dispatched).toEqual([]);
    stateUpdates = [async () => stateSnapshot("state-2")];
    view.rerender(<AgentNativeTab tabId="tab-progressive" data={tabData()} isActive />);
    await waitFor(() => expect(dispatched).toEqual(["survives switching"]));
    await waitFor(() => expect(currentDraft().text).toBe(""));
    expect(currentDraft().heldSubmit).toBeUndefined();
    view.rerender(<div>Another environment is active</div>);
    stateUpdates = [async () => stateSnapshot("state-3")];
    view.rerender(<AgentNativeTab tabId="tab-progressive" data={tabData()} isActive />);
    await waitFor(() => expect(screen.getByRole("textbox")).toBeTruthy());
    expect(dispatched).toEqual(["survives switching"]);
  });

  test("expires a held send after 15 seconds and ignores a late state response", async () => {
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState.promise];
    renderTab();
    await waitFor(() => expect(screen.getByText("Readable")).toBeTruthy());
    const { clock, restore } = installSessionWaitClock();
    try {
      await holdMessage("expired message");
      expect(clock.pending).toBe(1);
      await act(async () => {
        await clock.advance(14_999);
      });
      expect(currentDraft().heldSubmit).toBeTruthy();
      await act(async () => {
        await clock.advance(1);
      });
      await expectUnsent(/Codex did not respond in time, so nothing was sent/, "expired message");
      await act(async () => {
        heldState.resolve(stateSnapshot("state-late"));
        await heldState.promise;
      });
      expect(dispatched).toEqual([]);
      expect(clock.pending).toBe(0);
    } finally {
      restore();
    }
  });

  test.each(["edit", "unmount", "dispatch"] as const)(
    "cleans up the held-submit timer on %s",
    async (action) => {
      const heldState = deferred<NativeAgentSessionStateUpdate>();
      transcriptUpdates = [
        async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
      ];
      stateUpdates = [() => heldState.promise];
      const view = renderTab();
      await waitFor(() => expect(screen.getByText("Readable")).toBeTruthy());
      const { clock, restore } = installSessionWaitClock();
      try {
        await holdMessage("pending message");
        expect(clock.pending).toBe(1);
        if (action === "edit") {
          fireEvent.input(screen.getByRole("textbox"), {
            target: { textContent: "changed message" },
          });
        } else if (action === "unmount") {
          view.unmount();
        } else {
          await act(async () => {
            heldState.resolve(stateSnapshot("state-ready"));
            await heldState.promise;
          });
          await waitFor(() => expect(dispatched).toEqual(["pending message"]));
        }
        await waitFor(() => expect(clock.pending).toBe(0));
        await act(async () => {
          await clock.advance(15_000);
        });
        expect(currentDraft().submissionError).toBeUndefined();
        if (action !== "dispatch") expect(dispatched).toEqual([]);
        if (action === "unmount") expect(currentDraft().heldSubmit).toBeTruthy();
      } finally {
        restore();
      }
    },
  );

  test("expires while another environment is active and restores unsent feedback on return", async () => {
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState.promise];
    const view = renderTab();
    await holdMessage("expired while hidden");
    const heldAt = currentDraft().heldSubmit!.heldAt;
    view.rerender(<div>Another environment is active</div>);
    const now = spyOn(Date, "now").mockReturnValue(heldAt + 15_001);
    try {
      stateUpdates = [async () => stateSnapshot("state-ready")];
      view.rerender(<AgentNativeTab tabId="tab-progressive" data={tabData()} isActive />);
      await expectUnsent(
        /Codex did not respond in time, so nothing was sent/,
        "expired while hidden",
      );
      await act(async () => {
        heldState.resolve(stateSnapshot("state-late"));
        await heldState.promise;
      });
      expect(dispatched).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  test.each(["running", "cancelling", "recovering"] as const)(
    "keeps a held send through a non-queueable %s phase until idle",
    async (phase) => {
      const heldState = deferred<NativeAgentSessionStateUpdate>();
      transcriptUpdates = [
        async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
      ];
      stateUpdates = [() => heldState.promise];
      const view = renderTab();
      await holdMessage("wait for idle");
      await act(async () => {
        heldState.resolve(
          stateSnapshot("state-busy", {
            turn: { phase },
            capabilities: { ...nativeAgentCapabilities(identity.platform), queue: false },
          }),
        );
        await heldState.promise;
      });
      expect(currentDraft().heldSubmit).toBeTruthy();
      expect(dispatched).toEqual([]);
      // Remounting reads fresh authoritative state without resetting the hold's deadline.
      const heldAt = currentDraft().heldSubmit!.heldAt;
      view.unmount();
      stateUpdates = [async () => stateSnapshot("state-idle")];
      renderTab();
      expect(currentDraft().heldSubmit?.heldAt).toBe(heldAt);
      await waitFor(() => expect(dispatched).toEqual(["wait for idle"]));
      expect(currentDraft().heldSubmit).toBeUndefined();
    },
  );

  test.each(["authentication", "blocked"] as const)(
    "settles a held send with explicit feedback for %s",
    async (gate) => {
      const heldState = deferred<NativeAgentSessionStateUpdate>();
      transcriptUpdates = [
        async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
      ];
      stateUpdates = [() => heldState.promise];
      renderTab();
      await holdMessage("refused message");
      await act(async () => {
        heldState.resolve(
          stateSnapshot(
            "state-refused",
            gate === "blocked"
              ? { turn: { phase: "blocked" } }
              : { readiness: { state: "authentication-required", message: "sign in" } },
          ),
        );
        await heldState.promise;
      });
      await expectUnsent(/Nothing was sent\./, "refused message");
    },
  );

  test("an authoritative but recovering session still expires at the original deadline", async () => {
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState.promise];
    renderTab();
    await waitFor(() => expect(screen.getByText("Readable")).toBeTruthy());
    const { clock, restore } = installSessionWaitClock();
    try {
      await holdMessage("waiting for recovery");
      const heldAt = currentDraft().heldSubmit!.heldAt;
      await act(async () => {
        heldState.resolve(stateSnapshot("state-recovering", { turn: { phase: "recovering" } }));
        await heldState.promise;
      });
      expect(currentDraft().heldSubmit?.heldAt).toBe(heldAt);
      expect(clock.pending).toBe(1);
      await act(async () => {
        await clock.advance(15_000);
      });
      await expectUnsent(
        /Codex did not respond in time, so nothing was sent/,
        "waiting for recovery",
      );
    } finally {
      restore();
    }
  });

  test("waits for handoff history after session state arrives", async () => {
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    const heldHandoff = deferred<AgentHandoffSnapshot | null>();
    handoffRead = () => heldHandoff.promise;
    transcriptUpdates = [async () => transcriptSnapshot("transcript-1", [])];
    stateUpdates = [() => heldState.promise];
    renderInAppCommandScope(
      <AgentNativeTab
        tabId="tab-progressive"
        data={tabData()}
        isActive
        agentHandoffId="handoff-1"
      />,
    );
    await holdMessage("after transfer");
    await act(async () => {
      heldState.resolve(stateSnapshot("state-1"));
      await heldState.promise;
    });
    expect(currentDraft().heldSubmit).toBeTruthy();
    expect(dispatched).toEqual([]);
    await act(async () => {
      heldHandoff.resolve(
        createAgentHandoffSnapshot({
          id: "handoff-1",
          environmentId: "env-1",
          sourceProvider: "claude",
          destinationProvider: "codex",
          sourceSessionId: "source-session",
          messages: [],
        }),
      );
      await heldHandoff.promise;
    });
    await waitFor(() => expect(dispatched.length).toBe(1));
    expect(dispatched[0]).toContain("after transfer");
    expect(currentDraft().heldSubmit).toBeUndefined();
  });

  test("resuming B cancels a held send intended for A before pending state resolves", async () => {
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState.promise];
    renderTab();
    await holdMessage("only for A");
    fireEvent.click(screen.getByText("Resume session").closest("button")!);
    fireEvent.click(await screen.findByRole("button", { name: /Conversation B/ }));
    await expectUnsent(/The conversation changed, so nothing was sent/, "only for A");
    expect(resumeSessionMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      heldState.resolve(stateSnapshot("state-A"));
      await heldState.promise;
    });
    expect(dispatched).toEqual([]);
    expect(currentDraft().text).toBe("only for A");
  });

  test.each([true, false])(
    "a refused resume preserves the held send (holder visible: %s)",
    async (holderVisible) => {
      const heldState = deferred<NativeAgentSessionStateUpdate>();
      transcriptUpdates = [
        async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
      ];
      stateUpdates = [() => heldState.promise];
      const panes = appCommandStore(paneLayoutStore);
      const holderId = "tab-holder";
      panes.getState().initialize(null, "env-1");
      const pane = panes.getState().getActivePaneId("env-1")!;
      panes.getState().addTab(
        pane,
        {
          id: "tab-progressive",
          type: "agent-native",
          nativeAgentData: tabData(),
        },
        "env-1",
      );
      if (holderVisible) {
        panes.getState().addTab(
          pane,
          {
            id: holderId,
            type: "agent-native",
            nativeAgentData: { ...tabData(), sessionId: "distinct-codex-bridge-handle" },
          },
          "env-1",
        );
      }
      panes.getState().setActiveTab(pane, "tab-progressive", "env-1");
      resetSonnerMocks();
      resumeSessionMock.mockImplementationOnce(async () => {
        throw new Error(`This conversation is already open in another tab [tab=${holderId}]`);
      });

      renderTab();
      await holdMessage("send only in the source tab");
      const held = currentDraft().heldSubmit;
      expect(held).toBeTruthy();
      fireEvent.click(screen.getByText("Resume session").closest("button")!);
      fireEvent.click(await screen.findByRole("button", { name: /Conversation B/ }));
      const toast = holderVisible ? mockToast : mockToastError;
      await waitFor(() =>
        expect(toast.mock.calls[0]?.[0]).toBe("That conversation is already open in another tab"),
      );
      expect(panes.getState().findPaneWithTab("tab-progressive", "env-1")?.activeTabId).toBe(
        holderVisible ? holderId : "tab-progressive",
      );
      expect(currentDraft().heldSubmit).toBe(held);
      expect(currentDraft().submissionError).toBeUndefined();
      expect(dispatched).toEqual([]);
    },
  );

  test("a different provider session in the state response cannot receive the held text", async () => {
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState.promise];
    renderInAppCommandScope(
      <AgentNativeTab
        tabId="tab-progressive"
        data={{ ...tabData(), sessionId: undefined }}
        isActive
      />,
    );
    await holdMessage("only for original session");
    await act(async () => {
      heldState.resolve(
        stateSnapshot("state-other-session", {
          identity: { ...identity, providerSessionId: "other-session" },
        }),
      );
      await heldState.promise;
    });
    await expectUnsent(
      /The conversation changed, so nothing was sent/,
      "only for original session",
    );
  });

  test("missing-session replacement cancels a held send before replacement state arrives", async () => {
    const adoption = deferred<unknown>();
    adoptionRead = () => adoption.promise;
    replacementSessionId = "replacement-session";
    // Cached A enables the split read alongside the adoption check.
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(identity.logicalSessionKey, seedProjection([message("m1", "Readable")]));
    seedTranscriptCache("cached");
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState.promise];
    renderTab();
    await holdMessage("only for missing A");
    await act(async () => {
      adoption.reject(new Error("provider session was not found"));
      await adoption.promise.catch(() => undefined);
    });
    await expectUnsent(/The conversation changed, so nothing was sent/, "only for missing A");
    await act(async () => {
      heldState.resolve(
        stateSnapshot("replacement-state", {
          identity: { ...identity, providerSessionId: "replacement-session" },
        }),
      );
      await heldState.promise;
    });
    expect(dispatched).toEqual([]);
    expect(currentDraft().text).toBe("only for missing A");
  });

  test("rejects an image when discovery reveals a text-only model and releases the hold", async () => {
    const heldState = deferred<NativeAgentSessionStateUpdate>();
    const discovery = deferred<NativeAgentDiscoveryUpdate>();
    discoveryRead = () => discovery.promise;
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState.promise];
    appCommandStore(nativeComposeStore)
      .getState()
      .updateDraft(identity.logicalSessionKey, {
        attachments: [{ id: "image-1", type: "image", path: "/tmp/image.png", name: "image.png" }],
      });
    renderTab();
    await holdMessage("inspect this image");
    await act(async () => {
      discovery.resolve({
        viewVersion: 1,
        status: "snapshot",
        token: "models-1",
        value: {
          identity,
          sections: {
            models: {
              availability: "ready",
              revision: 1,
              value: [
                {
                  platform: "codex",
                  id: "text-only",
                  label: "Text only",
                  supportsImageInput: false,
                },
              ],
            },
          },
        },
      });
      await discovery.promise;
    });
    await act(async () => {
      heldState.resolve(
        stateSnapshot("state-1", {
          composer: {
            models: [
              { platform: "codex", id: "text-only", label: "Text only", supportsImageInput: false },
            ],
            selectedModelId: "text-only",
            modes: [],
            fastModeEnabled: null,
            fastModeAvailable: false,
          },
        }),
      );
      await heldState.promise;
    });
    await expectUnsent(
      /not supported by the selected agent and model: image.png/,
      "inspect this image",
    );
    expect(currentDraft().attachments.length).toBe(1);
  });

  test("dispatches once session state is authoritative", async () => {
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [async () => stateSnapshot("state-1")];

    renderTab();
    await waitFor(() => expect(screen.getByText("Readable")).toBeTruthy());

    const composer = screen.getByRole("textbox");
    fireEvent.input(composer, { target: { textContent: "now it can go" } });
    await waitFor(
      async () => {
        fireEvent.keyDown(composer, { key: "Enter" });
        await Promise.resolve();
        expect(dispatched).toContain("now it can go");
      },
      { timeout: 5_000 },
    );
    expect(screen.queryByText(/Connecting to Codex…/) === null).toBe(true);
  });

  test("hides a pending approval that is not authoritative yet", async () => {
    let releaseState!: () => void;
    const heldState = new Promise<NativeAgentSessionStateUpdate>((resolve) => {
      releaseState = () => resolve(stateSnapshot("state-1", { interactions: pendingApproval }));
    });
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [() => heldState];

    renderTab();
    await waitFor(() => expect(screen.getByText("Readable")).toBeTruthy());
    expect(screen.queryByText("Approve command") === null).toBe(true);

    releaseState();
    await waitFor(() => expect(screen.getByText("Approve command")).toBeTruthy());
  });

  test("keeps a pending approval on screen across a later refresh", async () => {
    transcriptUpdates = [
      async () => transcriptSnapshot("transcript-1", [message("m1", "Readable")]),
    ];
    stateUpdates = [async () => stateSnapshot("state-1", { interactions: pendingApproval })];

    // The read coordinator schedules the idle poll; a fake clock drives it.
    const { clock } = installFakeReadCoordinator();
    try {
      await keepsApprovalAcrossRefresh(clock);
    } finally {
      cleanup();
      resetReadCoordinatorForTests();
    }
  });

  async function keepsApprovalAcrossRefresh(clock: { advance(ms: number): Promise<void> }) {
    renderTab();
    await waitFor(() => expect(screen.getByText("Approve command")).toBeTruthy());

    /*
     * A poll whose transcript changes while the state read is still in flight.
     * Withdrawing authority here would unmount the approval card every poll —
     * every 500 ms while a turn is active — and the user could not click it.
     */
    let releaseState!: () => void;
    const heldState = new Promise<NativeAgentSessionStateUpdate>((resolve) => {
      releaseState = () =>
        resolve({ viewVersion: 1, status: "unchanged", token: "state-1", identity });
    });
    transcriptUpdates = [
      async () =>
        transcriptSnapshot("transcript-2", [message("m1", "Readable"), message("m2", "Newer")]),
    ];
    stateUpdates = [() => heldState];

    // The idle poll drives the second refresh; no test-only refresh hook exists
    // on the rendered tab, and the coordinator's own cadence is the point.
    await act(() => clock.advance(1_500));
    await waitFor(() => expect(screen.getByText("Newer")).toBeTruthy());
    expect(screen.getByText("Approve command")).toBeTruthy();

    releaseState();
    await waitFor(() => expect(screen.getByText("Approve command")).toBeTruthy());
  }

  test("reconciles a read-only saved tail in the same scroller and waits for state to offer actions", async () => {
    const adoption = deferred<unknown>();
    adoptionRead = () => adoption.promise;
    const state = deferred<NativeAgentSessionStateUpdate>();
    stateUpdates = [() => state.promise];
    transcriptUpdates = [
      async () =>
        transcriptSnapshot("saved", [message("a", "Saved answer")], { freshness: "cached" }),
      async () =>
        transcriptSnapshot("current", [
          message("a", "Revised answer"),
          message("b", "Latest answer"),
        ]),
    ];
    renderTab();
    await screen.findByText("Saved answer");
    const list = screen.getByTestId("progressive-transcript-list");
    list.scrollTop = 137;
    expect(screen.getByText("Saved answer").closest("[inert]")).toBeTruthy();
    expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
    expect(screen.queryByText("Approve command") === null).toBe(true);
    await holdMessage("wait for current state");
    await act(async () => adoption.resolve({ providerSessionId: identity.providerSessionId }));
    await screen.findByText("Latest answer");
    expect(screen.getAllByText("Revised answer")).toHaveLength(1);
    expect(screen.queryByText("Saved answer") === null).toBe(true);
    expect(screen.getByTestId("progressive-transcript-list")).toBe(list);
    expect(list.scrollTop).toBe(137);
    expect(screen.getByText("Revised answer").closest("[inert]") === null).toBe(true);
    expect(dispatched).toEqual([]);
    await act(async () =>
      state.resolve(
        stateSnapshot("current", { interactions: pendingApproval, turn: { phase: "blocked" } }),
      ),
    );
    await screen.findByText("Approve command");
    expect(dispatched).toEqual([]);
  });

  for (const reason of [
    "provider session was not found",
    "Native agent session provider collision",
  ]) {
    test(`withdraws the preview and follows the new mapping on ${reason}`, async () => {
      const adoption = deferred<unknown>();
      adoptionRead = () => adoption.promise;
      replacementSessionId = "replacement";
      const next = { ...identity, providerSessionId: replacementSessionId };
      const transcript = deferred<NativeAgentTranscriptUpdate<TestMessage>>();
      transcriptUpdates = [
        async () =>
          transcriptSnapshot("old", [message("a", "Old conversation")], { freshness: "cached" }),
        () => transcript.promise,
      ];
      stateUpdates = [async () => stateSnapshot("replacement", { identity: next })];
      renderTab();
      await screen.findByText("Old conversation");
      await act(async () => adoption.reject(new Error(reason)));
      await waitFor(() => expect(transcriptReads).toBe(2));
      expect(screen.queryByText("Old conversation") === null).toBe(true);
      await act(async () =>
        transcript.resolve(
          transcriptSnapshot("new", [message("b", "New conversation")], { identity: next }),
        ),
      );
      await screen.findByText("New conversation");
      expect(screen.queryByText("Old conversation") === null).toBe(true);
    });
  }

  test("a consumed transfer's saved first prompt shows without its handoff wrapper", async () => {
    const snapshot = createAgentHandoffSnapshot({
      id: "handoff-saved",
      environmentId: "env-1",
      sourceProvider: "claude",
      destinationProvider: "codex",
      sourceSessionId: "source-session",
      messages: [],
    });
    const transported = prependAgentHandoffHistory(snapshot.bootstrapPrompt, "Keep going in Codex");
    const carrier: TestMessage = {
      id: "codex-bootstrap",
      role: "user",
      content: transported,
      createdAt: "2026-09-09T00:00:00.000Z",
      parts: [{ type: "text", content: transported }],
    };
    const adoption = deferred<unknown>();
    adoptionRead = () => adoption.promise;
    transcriptUpdates = [
      async () => transcriptSnapshot("saved", [carrier], { freshness: "cached" }),
      async () => transcriptSnapshot("current", [carrier, message("a", "On it")]),
    ];
    stateUpdates = [async () => stateSnapshot("state-1")];
    renderInAppCommandScope(
      <AgentNativeTab
        tabId="tab-progressive"
        data={tabData()}
        isActive
        consumedAgentHandoffId={snapshot.id}
      />,
    );
    const wrapperShown = () =>
      screen.queryByText((text) => text.includes("orkestrator-handoff")) !== null;
    await screen.findByText("Keep going in Codex");
    expect(screen.getByText("Keep going in Codex").closest("[inert]")).toBeTruthy();
    expect(wrapperShown()).toBe(false);
    await act(async () => adoption.resolve({ providerSessionId: identity.providerSessionId }));
    await screen.findByText("On it");
    expect(screen.getAllByText("Keep going in Codex")).toHaveLength(1);
    expect(wrapperShown()).toBe(false);
  });

  test("a prompt sent once state lands shows below the saved rows until its echo replaces it", async () => {
    // State answers before the provider transcript: the composer may send,
    // and the preview stays in place for the transcript to replace.
    const transcript = deferred<NativeAgentTranscriptUpdate<TestMessage>>();
    transcriptUpdates = [
      async () =>
        transcriptSnapshot("saved", [message("a", "Saved answer")], { freshness: "cached" }),
      () => transcript.promise,
    ];
    stateUpdates = [async () => stateSnapshot("state-1")];
    renderTab();
    await screen.findByText("Saved answer");
    await waitFor(() => expect(transcriptReads).toBe(2));
    // The state read has landed; the saved rows are still the preview.
    expect(screen.getByText("Saved answer").closest("[inert]")).toBeTruthy();
    expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);

    // The send's own refresh supersedes the confirmation read; it answers.
    const echoed = transcriptSnapshot("current", [
      message("a", "Saved answer"),
      { ...message("u", "Follow-up question"), role: "user" },
    ]);
    const answerEcho = deferred<void>();
    transcriptUpdates.push(async () => {
      await answerEcho.promise;
      return echoed;
    });
    const composer = await screen.findByRole("textbox");
    fireEvent.input(composer, { target: { textContent: "Follow-up question" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(dispatched).toEqual(["Follow-up question"]));
    await screen.findByText("Follow-up question");
    expect(screen.getAllByText("Follow-up question")).toHaveLength(1);
    expect(screen.getByText("Saved answer")).toBeTruthy();
    const rows = Array.from(
      screen.getByTestId("progressive-transcript-list").querySelectorAll("[data-message-id]"),
    ).map((row) => row.getAttribute("data-message-id"));
    expect(rows[0]).toBe("a");
    expect(rows.at(-1)?.startsWith("optimistic-")).toBe(true);

    await act(async () => {
      transcript.resolve(echoed);
      answerEcho.resolve();
    });
    await waitFor(() =>
      expect(screen.getByText("Saved answer").closest("[inert]") === null).toBe(true),
    );
    expect(screen.getAllByText("Follow-up question")).toHaveLength(1);
  });

  test("a saved preview is not covered by the empty layout, a centred composer or a retry", async () => {
    const adoption = deferred<unknown>();
    adoptionRead = () => adoption.promise;
    transcriptUpdates = [
      async () =>
        transcriptSnapshot("saved", [message("a", "Saved answer")], {
          freshness: "cached",
          historyComplete: false,
          messageWindow: { limit: 1, truncated: true, canLoadEarlier: false },
        }),
    ];
    renderTab();
    await screen.findByText("Saved answer");
    expect(screen.getByTestId("compose-dock").className).not.toContain("top-1/2");
    expect(screen.queryByRole("button", { name: "Retry" }) === null).toBe(true);
    expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
    expect(screen.queryByRole("button", { name: "Load earlier messages" }) === null).toBe(true);
    await act(async () => adoption.reject(new Error("Bridge unavailable")));
    await waitFor(() => expect(screen.queryByText("Saved answer") === null).toBe(true));
  });

  test("keeps the transcript header and scroll position stable while a non-pageable preview hydrates", async () => {
    transcriptUpdates = [
      async () =>
        transcriptSnapshot("transcript-1", [message("m2", "Preview answer")], {
          historyComplete: false,
          messageWindow: {
            limit: 1,
            truncated: true,
            truncationReason: "count",
            canLoadEarlier: false,
          },
        }),
      async () =>
        transcriptSnapshot("transcript-2", [
          message("m1", "Hydrated prompt"),
          message("m2", "Preview answer"),
        ]),
    ];
    stateUpdates = [async () => stateSnapshot("state-1"), async () => stateSnapshot("state-2")];

    // The hydrated snapshot arrives with the next idle poll, on a fake clock.
    const { clock } = installFakeReadCoordinator();
    try {
      renderTab();
      const list = await screen.findByTestId("progressive-transcript-list");
      await waitFor(() => expect(screen.getByText("Preview answer")).toBeTruthy());
      expect(screen.queryByRole("button", { name: "Load earlier messages" }) === null).toBe(true);
      list.scrollTop = 137;

      await act(() => clock.advance(1_500));
      await waitFor(() => expect(screen.getByText("Hydrated prompt")).toBeTruthy());

      expect(screen.queryByRole("button", { name: "Load earlier messages" }) === null).toBe(true);
      expect(screen.getByTestId("progressive-transcript-list").scrollTop).toBe(137);
    } finally {
      cleanup();
      resetReadCoordinatorForTests();
    }
  });

  test("keeps the skeleton through an incomplete cold preview and unchanged polls until history arrives", async () => {
    const preview = transcriptSnapshot("preview", [], {
      freshness: "cached",
      historyComplete: false,
      messageWindow: { limit: 100, truncated: true, canLoadEarlier: false },
    });
    // The speculative read and the subsequent ordinary read both get the
    // detached thread's preview. The backend loads its body in the background.
    transcriptUpdates = [
      async () => preview,
      async () => preview,
      async () => ({ viewVersion: 1, status: "unchanged", token: "preview", identity }),
      async () => transcriptSnapshot("loaded", [message("m1", "Earlier answer")]),
    ];
    fallbackStateRead = async () => stateSnapshot("state-1");
    const { clock } = installFakeReadCoordinator();
    try {
      renderTab();
      await waitFor(() => expect(transcriptReads).toBe(2));
      const expectLoading = () => {
        expect(screen.getByRole("status", { name: "Loading conversation" })).toBeTruthy();
        expect(screen.getByTestId("compose-dock").className).not.toContain("top-1/2");
        expect(screen.queryByText(/Earlier messages in this conversation/) === null).toBe(true);
      };
      expectLoading();
      await act(() => clock.advance(1_500));
      await waitFor(() => expect(transcriptReads).toBe(3));
      expectLoading();
      await act(() => clock.advance(1_500));
      await waitFor(() => expect(screen.getByText("Earlier answer")).toBeTruthy());
      expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
    } finally {
      cleanup();
      resetReadCoordinatorForTests();
    }
  });

  test("shows history loading when a known conversation's session state arrives before its rows", async () => {
    // The tab does not know its id yet, but this mount already held a view of
    // the conversation, so the id session state reports has history behind it.
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(identity.logicalSessionKey, seedProjection([]));
    seedTranscriptCache("cached");
    const transcript = deferred<NativeAgentTranscriptUpdate<TestMessage>>();
    transcriptUpdates = [() => transcript.promise];
    stateUpdates = [async () => stateSnapshot("state-1")];
    renderInAppCommandScope(
      <AgentNativeTab
        tabId="tab-progressive"
        data={{ ...tabData(), sessionId: undefined }}
        isActive
      />,
    );
    await screen.findByTestId("compose-dock");
    expect(screen.getByTestId("native-transcript-skeleton")).toBeTruthy();
    await act(async () => transcript.resolve(transcriptSnapshot("empty", [])));
    await waitFor(() => expect(screen.getByTestId("compose-dock").className).toContain("top-1/2"));
    expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
  });

  test("keeps a brand-new conversation's composer centred while its session state lands first", async () => {
    const transcript = deferred<NativeAgentTranscriptUpdate<TestMessage>>();
    transcriptUpdates = [() => transcript.promise];
    stateUpdates = [async () => stateSnapshot("state-1")];
    renderInAppCommandScope(
      <AgentNativeTab
        tabId="tab-progressive"
        data={{ ...tabData(), sessionId: undefined }}
        isActive
      />,
    );
    const expectCentred = () => {
      expect(screen.getByTestId("compose-dock").className).toContain("top-1/2");
      expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
    };
    // Session state names the session the tab just created; its transcript
    // read is still out.
    await screen.findByTestId("compose-dock");
    expect(transcriptReads).toBe(1);
    expectCentred();
    await act(async () => transcript.resolve(transcriptSnapshot("empty", [])));
    expectCentred();
  });

  test("offers a retry once an incomplete cold preview stops confirming any history", async () => {
    const preview = transcriptSnapshot("preview", [], {
      freshness: "cached",
      historyComplete: false,
      messageWindow: { limit: 100, truncated: true, canLoadEarlier: false },
    });
    const unchanged = async () =>
      ({ viewVersion: 1, status: "unchanged", token: "preview", identity }) as const;
    // The backend's recovery of the preview gave up: every later read
    // confirms the same preview and nothing announces history.
    transcriptUpdates = [
      async () => preview,
      async () => preview,
      ...Array.from({ length: PENDING_PREVIEW_CONFIRMATION_LIMIT + 2 }, () => unchanged),
    ];
    fallbackStateRead = async () => stateSnapshot("state-1");
    const { clock } = installFakeReadCoordinator();
    try {
      renderTab();
      await waitFor(() => expect(transcriptReads).toBe(2));
      expect(screen.getByRole("status", { name: "Loading conversation" })).toBeTruthy();
      // An empty speculative reply has no rows to paint. The provider
      // read installs this incomplete preview and each poll repeats it.
      for (let read = 3; read <= PENDING_PREVIEW_CONFIRMATION_LIMIT + 1; read += 1) {
        await act(() => clock.advance(1_500));
        await waitFor(() => expect(transcriptReads).toBe(read));
        expect(screen.getByTestId("native-transcript-skeleton")).toBeTruthy();
      }
      await act(() => clock.advance(1_500));
      await waitFor(() => expect(transcriptReads).toBe(PENDING_PREVIEW_CONFIRMATION_LIMIT + 2));
      // The wait ended at the limit and the transcript says what happened.
      await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy());
      expect(screen.getByText(/messages did not load/)).toBeTruthy();
      expect(screen.getByText("No messages to show.")).toBeTruthy();
      expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
      expect(screen.getByTestId("compose-dock").className).not.toContain("top-1/2");
      expect(screen.queryByText(/Earlier messages in this conversation/) === null).toBe(true);

      // Further confirmations of the same preview do not restart the wait.
      const readsBefore = transcriptReads;
      await act(() => clock.advance(1_500));
      await waitFor(() => expect(transcriptReads).toBeGreaterThan(readsBefore));
      expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();

      // Retry is a forced read with a fresh wait; this one finds the history.
      transcriptUpdates = [
        async () => transcriptSnapshot("loaded", [message("m1", "Earlier answer")]),
      ];
      const inputsBefore = transcriptInputs.length;
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.getByText("Earlier answer")).toBeTruthy());
      expect(transcriptInputs.slice(inputsBefore)[0]?.forceSnapshot).toBe(true);
      expect(screen.queryByRole("button", { name: "Try again" }) === null).toBe(true);
    } finally {
      cleanup();
      resetReadCoordinatorForTests();
    }
  });

  test("an authoritative empty confirmation ends a pending preview", async () => {
    const preview = transcriptSnapshot("preview", [], {
      freshness: "cached",
      historyComplete: false,
    });
    transcriptUpdates = [
      async () => preview,
      async () => preview,
      async () => ({
        viewVersion: 1,
        status: "unchanged",
        token: "preview",
        identity,
        freshness: "empty",
      }),
    ];
    fallbackStateRead = async () => stateSnapshot("state-1");
    const { clock } = installFakeReadCoordinator();
    try {
      renderTab();
      await waitFor(() => expect(transcriptReads).toBe(2));
      expect(screen.getByTestId("native-transcript-skeleton")).toBeTruthy();
      await act(() => clock.advance(1_500));
      await waitFor(() => expect(transcriptReads).toBe(3));
      await waitFor(() =>
        expect(screen.getByTestId("compose-dock").className).toContain("top-1/2"),
      );
      expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
      expect(screen.queryByRole("button", { name: "Try again" }) === null).toBe(true);
    } finally {
      cleanup();
      resetReadCoordinatorForTests();
    }
  });

  test("a held session settles on an empty incomplete saved transcript", async () => {
    transcriptUpdates = [
      async () => transcriptSnapshot("saved", [], { freshness: "cached", historyComplete: false }),
    ];
    stateUpdates = [async () => stateSnapshot("state-1")];
    renderInAppCommandScope(
      <AgentNativeTab
        tabId="tab-progressive"
        data={tabData()}
        isActive
        sendingHeldReason="The environment is stopped."
      />,
    );
    await waitFor(() => expect(transcriptReads).toBeGreaterThanOrEqual(1));
    // No live read follows a held session, so its saved view is the answer.
    await waitFor(() => expect(screen.getByTestId("compose-dock").className).toContain("top-1/2"));
    expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
  });

  test("an unread result raised during the read for an empty tab keeps it loading until covered", async () => {
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(identity.logicalSessionKey, seedProjection([]));
    seedTranscriptCache("empty");
    const earlier = deferred<NativeAgentTranscriptUpdate<TestMessage>>();
    const confirming = deferred<NativeAgentTranscriptUpdate<TestMessage>>();
    transcriptUpdates = [() => earlier.promise, () => confirming.promise];
    stateUpdates = [async () => stateSnapshot("state-1")];
    fallbackStateRead = async () => stateSnapshot("state-2");
    renderTab();
    await waitFor(() => expect(transcriptReads).toBe(1));
    expect(transcriptInputs[0]?.freshSource).toBeUndefined();
    // The turn ends after that read went out.
    await act(async () => {
      appCommandStore(environmentStore).setState((state) => ({
        environments: state.environments.map((env) => ({
          ...env,
          hasUnreadWork: true,
          unreadSessionKeys: [identity.logicalSessionKey],
        })),
      }));
    });
    const expectLoading = () => {
      expect(screen.getByTestId("native-transcript-skeleton")).toBeTruthy();
      expect(screen.getByTestId("compose-dock").className).not.toContain("top-1/2");
    };
    await waitFor(expectLoading);
    // The earlier read answers empty; it cannot cover the result.
    await act(async () => earlier.resolve(transcriptSnapshot("empty", [])));
    await waitFor(() => expect(transcriptReads).toBe(2));
    expect(transcriptInputs[1]?.freshSource).toBe(true);
    expectLoading();
    await act(async () =>
      confirming.resolve(transcriptSnapshot("loaded", [message("m1", "New answer")])),
    );
    await screen.findByText("New answer");
    expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
  });

  test("unread activity supersedes a previously empty transcript on return", async () => {
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(identity.logicalSessionKey, seedProjection([]));
    seedTranscriptCache("empty");
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((env) => ({
        ...env,
        hasUnreadWork: true,
        unreadSessionKeys: [identity.logicalSessionKey],
      })),
    }));
    const transcript = deferred<NativeAgentTranscriptUpdate<TestMessage>>();
    transcriptUpdates = [() => transcript.promise];
    stateUpdates = [async () => stateSnapshot("state-1")];
    renderTab();
    await waitFor(() => expect(transcriptReads).toBe(1));
    expect(screen.getByTestId("native-transcript-skeleton")).toBeTruthy();
    await act(async () =>
      transcript.resolve(transcriptSnapshot("loaded", [message("m1", "New answer")])),
    );
    await screen.findByText("New answer");
    expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
  });

  test("does not shimmer while session state connects over an authoritative empty transcript", async () => {
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(identity.logicalSessionKey, seedProjection([]));
    seedTranscriptCache("empty");
    transcriptUpdates = [neverSettlingTranscript()];
    stateUpdates = [neverSettlingState()];

    renderTab();
    await waitFor(() => expect(screen.getByTestId("progressive-transcript-list")).toBeTruthy());

    // The transcript read already answered "empty", so `connecting` describes
    // session state alone and must not raise a transcript-history shimmer.
    expect(screen.queryByText("Refreshing Codex session…") === null).toBe(true);
    expect(screen.queryByTestId("session-refresh-shimmer-pinned") === null).toBe(true);
  });

  test("shimmers while a state-only empty projection's transcript is unproven", async () => {
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(identity.logicalSessionKey, seedProjection([]));
    seedTranscriptCache("unavailable");
    transcriptUpdates = [neverSettlingTranscript()];
    stateUpdates = [neverSettlingState()];

    renderTab();
    await waitFor(() => expect(screen.getByText("Refreshing Codex session…")).toBeTruthy());
    expect(screen.getByTestId("session-refresh-shimmer-pinned")).toBeTruthy();
    expect(
      screen.getByTestId("session-refresh-shimmer-transcript").getAttribute("data-active"),
    ).toBe("false");
  });

  test("keeps the visible shimmer on remount of a cached transcript until it is proved", async () => {
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(identity.logicalSessionKey, seedProjection([message("m1", "Cached")]));
    seedTranscriptCache("current");
    transcriptUpdates = [neverSettlingTranscript()];
    stateUpdates = [neverSettlingState()];

    renderTab();
    await waitFor(() => expect(screen.getByText("Cached")).toBeTruthy());
    expect(screen.getByText("Refreshing Codex session…")).toBeTruthy();
    expect(
      screen.getByTestId("session-refresh-shimmer-transcript").getAttribute("data-active"),
    ).toBe("true");
    expect(screen.queryByTestId("session-refresh-shimmer-pinned") === null).toBe(true);
  });

  test.each(["1970-01-01T00:00:00.000Z", "2026-10-27T00:00:00.000Z"])(
    "offers Claude sign-in after a prior successful reauthentication (failureAt=%s)",
    async (createdAt) => {
      identity.platform = "claude";
      accountLogin = {
        state: "succeeded",
        platform: "claude",
        mode: "reauthenticate",
        accountId: "default",
        operationId: "previous-login",
        completedAt: "2026-01-01T00:00:00.000Z",
      };
      transcriptUpdates = [async () => transcriptSnapshot("transcript-auth", [])];
      stateUpdates = [
        async () =>
          stateSnapshot("state-auth", {
            turn: { phase: "error", error: "Authentication failed. API Error: 401" },
            terminalMessages: [
              {
                id: "native-terminal:error:claude",
                role: "system",
                content: "Authentication failed. API Error: 401",
                parts: [{ type: "text", content: "Authentication failed. API Error: 401" }],
                createdAt,
              },
            ],
            notices: [
              {
                kind: "auth",
                state: "needs-auth",
                message: "Sign in again",
                occurrenceId: "new-failure",
              },
            ],
          }),
      ];
      renderTab();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: /^Sign in to Claude$/ })).toBeTruthy(),
      );
      await act(async () => {
        for (let i = 0; i < 20; i++) await Promise.resolve();
      });
      expect(screen.queryByText("Signed in. Resend your message to continue.") === null).toBe(true);
      expect(screen.getAllByRole("button", { name: /^Sign in to Claude$/ })).toHaveLength(1);
    },
  );

  test("a shared Codex refusal offers one machine sign-in inline, including after reload", async () => {
    const store = appCommandStore(environmentStore);
    store.setState({
      environments: store
        .getState()
        .environments.map((env) => ({ ...env, containerId: "container-1" })),
    });
    const prompt: TestMessage = { ...message("user-1", "hello"), role: "user" };
    for (const visit of ["first", "reload"]) {
      transcriptUpdates = [async () => transcriptSnapshot(visit, [prompt])];
      stateUpdates = [
        async () =>
          stateSnapshot("refused-" + visit, {
            turn: { phase: "error", error: "Sign-in needed" },
            notices: [
              {
                kind: "auth",
                state: "needs-auth",
                message: "Sign-in needed",
                occurrenceId: "refusal",
              },
            ],
          }),
      ];
      authStatusRead = async () => ({ state: "signed-out", signIn: { kind: "device-code" } });
      const view = renderTab();
      const action = await screen.findByRole("button", { name: "Sign in to Codex" });
      expect(screen.getByTestId("transcript-region").contains(action)).toBe(true);
      expect(screen.getByText(/updates this Codex account/)).toBeTruthy();
      expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
      view.unmount();
      appCommandStore(nativeAgentProjectionStore).getState().reset();
      resetNativeAgentSyncCapabilityForTests();
    }
  });

  test("shows a refused Codex turn's error row and sign-in banner after a reload", async () => {
    const refused =
      "unexpected status 401 Unauthorized: Incorrect API key provided: sk-fake***1234.";
    const prompt: TestMessage = {
      id: "user-1",
      role: "user",
      content: "hello",
      createdAt: "2026-10-27T00:00:00.000Z",
      parts: [{ type: "text", content: "hello" }],
    };
    // The transcript read holds only the provider's rows; the failure arrives
    // with session state, as the backend sends it.
    const failedState = () =>
      stateSnapshot("state-refused", {
        turn: { phase: "error", error: refused },
        terminalMessages: [
          {
            id: "native-terminal:error:0123456789abcdef",
            role: "system",
            content: refused,
            parts: [{ type: "text", content: refused }],
            createdAt: "1970-01-01T00:00:00.000Z",
          },
        ],
        notices: [
          {
            kind: "auth",
            state: "needs-auth",
            message: "Codex's login was refused. Sign in to Codex again to keep working.",
            occurrenceId: "refused-1",
          },
        ],
      });
    const pendingSignIn = {
      url: "https://auth.example.test/device",
      code: "REPLACEMENT-CODE",
      expiresAt: Date.now() + 60_000,
    };
    authStatusRead = async () => ({
      state: "signed-in",
      pendingSignIn,
      signIn: { kind: "browser-url" },
    });

    for (const visit of ["first load", "reload"]) {
      transcriptUpdates = [async () => transcriptSnapshot(`transcript-${visit}`, [prompt])];
      stateUpdates = [async () => failedState()];
      const view = renderTab();
      await waitFor(() =>
        expect(
          document.querySelector('[data-message-id="native-terminal:error:0123456789abcdef"]')
            ?.textContent,
        ).toContain("401 Unauthorized"),
      );
      expect(
        screen.getByText("Codex's login was refused. Sign in to Codex again to keep working."),
      ).toBeTruthy();
      expect(await screen.findByText("REPLACEMENT-CODE")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Cancel sign-in" })).toBeTruthy();
      expect(
        (
          screen.getByRole("button", {
            name: "Sign in to Codex before sending",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(true);
      view.unmount();
      // A reload starts from nothing but what the backend answers.
      appCommandStore(nativeAgentProjectionStore).getState().reset();
      resetNativeAgentSyncCapabilityForTests();
    }
  });

  // The rows travel on the state view for every platform; OpenCode also writes
  // its own inline error row, which the terminal row defers to.
  test.each(["claude", "codex", "cursor", "grok", "opencode", "pi"] as const)(
    "shows a failed %s turn's reason once, after a reload too",
    async (platform) => {
      identity.platform = platform;
      const failure = "Model request failed (HTTP 500): upstream overloaded";
      const prompt: TestMessage = {
        id: "user-1",
        role: "user",
        content: "hello",
        createdAt: "2026-10-27T00:00:00.000Z",
        parts: [{ type: "text", content: "hello" }],
      };
      const inline: TestMessage = {
        id: "error-opencode-assistant-failed",
        role: "assistant",
        content: failure,
        createdAt: "2026-10-27T00:00:01.000Z",
        parts: [{ type: "text", content: failure }],
      };
      const terminalId = "native-terminal:error:fedcba9876543210";
      for (const visit of ["first load", "reload"]) {
        transcriptUpdates = [
          async () =>
            transcriptSnapshot(
              `transcript-${platform}-${visit}`,
              platform === "opencode" ? [prompt, inline] : [prompt],
            ),
        ];
        stateUpdates = [
          async () =>
            stateSnapshot(`state-${platform}-${visit}`, {
              capabilities: nativeAgentCapabilities(platform),
              turn: { phase: "error", error: failure },
              terminalMessages: [
                {
                  id: terminalId,
                  role: "system",
                  content: failure,
                  parts: [{ type: "text", content: failure }],
                  createdAt: "1970-01-01T00:00:00.000Z",
                },
              ],
            }),
        ];
        const view = renderTab();
        await waitFor(() => expect(screen.getAllByText(failure)).toHaveLength(1));
        expect(document.querySelector(`[data-message-id="${terminalId}"]`) !== null).toBe(
          platform !== "opencode",
        );
        view.unmount();
        // A reload starts from nothing but what the backend answers.
        appCommandStore(nativeAgentProjectionStore).getState().reset();
        resetNativeAgentSyncCapabilityForTests();
      }
    },
  );

  test("does not announce refresh on every idle poll of an unavailable transcript", async () => {
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(identity.logicalSessionKey, seedProjection([]));
    seedTranscriptCache("unavailable");
    transcriptUpdates = [
      async () =>
        ({ viewVersion: 1, status: "missing" }) satisfies NativeAgentTranscriptUpdate<TestMessage>,
    ];
    stateUpdates = [async () => stateSnapshot("state-1")];

    // The read coordinator schedules the idle poll; a fake clock drives it.
    const { clock } = installFakeReadCoordinator();
    try {
      renderTab();
      await waitFor(() => expect(screen.getByTestId("progressive-transcript-list")).toBeTruthy());
      expect(screen.queryByText("Refreshing Codex session…") === null).toBe(true);
      expect(screen.queryByRole("status") === null).toBe(true);

      const readsBeforePoll = transcriptReads;
      await act(() => clock.advance(1_500));
      await waitFor(() => expect(transcriptReads).toBeGreaterThan(readsBeforePoll));
      expect(screen.queryByText("Refreshing Codex session…") === null).toBe(true);
      expect(screen.queryByRole("status") === null).toBe(true);
    } finally {
      resetReadCoordinatorForTests();
    }
  });
});

test("records establishment, row paint and composer readiness on the selected node only", async () => {
  const { selectVisit, visit, closeVisit } = await import("@/lib/open-timing");
  const { appCommandScope } = await import("@/lib/node-scope-slots");
  const nodeId = appCommandScope().nodeId;
  const owner = {};
  selectVisit(owner, { nodeId, environmentId: "env-1" }, true);
  try {
    transcriptUpdates = [async () => transcriptSnapshot("timed", [message("m1", "Visible row")])];
    stateUpdates = [async () => stateSnapshot("timed-state")];
    renderTab();
    await waitFor(() => expect(screen.getByText("Visible row")).toBeTruthy());
    const pane = visit(nodeId, "env-1")?.panes.get("tab-progressive");
    await waitFor(() => expect(pane?.paintedMs).toBeNumber());
    expect(pane?.establishedMs).toBeNumber();
    expect(pane?.unlockedMs).toBeNumber();
    expect(pane).toMatchObject({
      platform: "codex",
      rows: 1,
      status: "snapshot",
      source: "provider",
    });
  } finally {
    closeVisit(owner);
  }
});

test("a cold agent tab holds the open until it mounts, then the one record carries its stages", async () => {
  const { selectVisit, visit, closeVisit } = await import("@/lib/open-timing");
  const { LazyAgentNativeTab } = await import("./LazyAgentNativeTab");
  const { captureLogs } = await import("@orkestrator/protocol/testing/log-capture");
  const { appCommandScope } = await import("@/lib/node-scope-slots");
  const nodeId = appCommandScope().nodeId;
  const owner = {};
  const logs = captureLogs();
  selectVisit(owner, { nodeId, environmentId: "env-1" }, true);
  try {
    const v = visit(nodeId, "env-1")!;
    v.report.mountedMs = 0;
    transcriptUpdates = [async () => transcriptSnapshot("cold", [message("m1", "Cold row")])];
    stateUpdates = [async () => stateSnapshot("cold-state")];
    renderInAppCommandScope(
      <LazyAgentNativeTab
        loadingFallback={<div>Loading tab</div>}
        tabId="tab-progressive"
        data={tabData()}
        isActive
      />,
    );
    // While the code loads, the open has no pane yet but cannot settle.
    expect(v.report.tabs).toHaveLength(0);
    expect(v.waitingFor).toBe(1);
    await waitFor(() => expect(screen.getByText("Cold row")).toBeTruthy());
    expect(v.waitingFor).toBe(0);
    // Past the quiet second, exactly one record, with the tab's stages.
    await waitFor(() => expect(v.done).toBe(true), { timeout: 3_000 });
    const records = logs.records().filter((r) => r.event === "open.complete");
    expect(records).toHaveLength(1);
    const pane = JSON.parse(String(records[0]?.fields?.pane0)) as Record<string, unknown>;
    expect(pane.establishedMs).toBeNumber();
    expect(pane.paintedMs).toBeNumber();
    expect(pane.unlockedMs).toBeNumber();
  } finally {
    closeVisit(owner);
    logs.restore();
  }
});
