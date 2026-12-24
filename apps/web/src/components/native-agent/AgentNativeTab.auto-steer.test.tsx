/**
 * Auto-steer on the shared native tab (Settings → General → Auto-steer).
 *
 * Kept apart from the main tab suite (already far past the file-size
 * guideline). With the setting on, a plain message sent while a turn runs is
 * queued and then steered out of the queue; with it off, it only queues.
 */
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  NativeAgentSessionActionOutcome,
  NativeAgentSessionProjection,
  NativeAgentTabData,
} from "@orkestrator/protocol/native-agent";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import * as realAgentHandoff from "@/hooks/useAgentHandoff";
import { createNativeAgentSessionBackend } from "@/test/native-agent-session-backend";
import * as realBackend from "@/lib/backend";
import * as realPaneLayoutPersistence from "@/lib/pane-layout-persistence";
import * as realNativeComposeBarPaste from "@/hooks/useNativeComposeBarPaste";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { configStore } from "@/stores/configStore";
import { createSessionKey } from "@/lib/utils";
import {
  mockToastInfo,
  mockToastSuccess,
  resetSonnerMocks,
} from "../../../../../tests/mocks/sonner";
import { appCommandStore } from "@/test/app-command-store";
import { holdTimeouts } from "./held-timeouts.test-support";

const realHandoffSnapshot = { ...realAgentHandoff };
const emptyMessages: NativeMessage[] = [];
let pendingHistory: string | undefined;
let steerError: Error | undefined;
let refreshError = false;
const realBackendSnapshot = { ...realBackend };
const realPaneLayoutPersistenceSnapshot = { ...realPaneLayoutPersistence };
const realNativeComposeBarPasteSnapshot = { ...realNativeComposeBarPaste };

let providerSteers = true;
let bridgeInterruptsWaiting = true;
/** What the projection adds for one test: queue rows, waiting steers, a phase. */
let projectionExtras: Partial<NativeAgentSessionProjection<NativeMessage>> = {};

function projectionFor(agent: AgentPlatform): NativeAgentSessionProjection<NativeMessage> {
  return {
    platform: agent,
    environmentId: "env-1",
    sessionId: `${agent}-session`,
    connection: "connected",
    turn: { phase: "running" },
    messages: [],
    interactions: [],
    composerControls: [],
    composer: {
      models: [{ platform: agent, id: "model-a", label: "Model A" }],
      selectedModelId: "model-a",
      fastModeEnabled: false,
      fastModeAvailable: false,
      selectedModeId: "build",
      modes: [{ id: "build", label: "Build" }],
    },
    capabilities: {
      attachments: { files: true, images: true },
      queue: true,
      resume: false,
      fork: false,
      slashCommands: true,
      backgroundTasks: false,
      composer: { provider: true, model: true, reasoning: true, speed: true, mode: true },
      actions: {
        steer: providerSteers,
        interruptAndSend: agent === "claude",
        interruptWaitingSteer: bridgeInterruptsWaiting && agent === "claude",
      },
    },
    slashCommandCatalogue: { status: "ready", revision: 1, enhanced: true },
    slashCommands: [
      {
        name: "/review",
        id: "cursor:review",
        source: "project",
        executionKind: "bridge-template",
        bindingRevision: "v1",
      },
      {
        name: "$deploy",
        id: "cursor:deploy",
        source: "skill",
        executionKind: "structured-skill",
        bindingRevision: "v1",
      },
    ],
    revision: 1,
    generation: "generation-1",
    ...projectionExtras,
  } as NativeAgentSessionProjection<NativeMessage>;
}

const configSnapshot = appCommandStore(configStore).getState().config;

const sessionProjectionMock = mock(async (input: { agent: AgentPlatform }) => {
  if (refreshError && steerNativeAgentQueuedPromptMock.mock.calls.length)
    throw new Error("Refresh unavailable");
  return projectionFor(input.agent);
});
const dispatchNativeAgentIntentMock = mock(async () => ({
  outcome: "accepted" as const,
  requestId: "unused",
}));
const enqueuePromptQueueMessageMock = mock(async () => ({}));
let steerOutcome: NativeAgentSessionActionOutcome | null = { outcome: "applied" };
const performNativeAgentSessionActionMock = mock(async () => ({ outcome: "applied" as const }));
const interruptWaitingSteerMock = mock(
  async (_input: { requestId: string }): Promise<NativeAgentSessionActionOutcome | null> => ({
    outcome: "applied",
    reading: "waiting",
    interrupted: true,
  }),
);
const steerNativeAgentQueuedPromptMock = mock(async (_input: { messageId: string }) => {
  if (steerError) throw steerError;
  return steerOutcome;
});

mock.module("@/hooks/useAgentHandoff", () => ({
  ...realHandoffSnapshot,
  useAgentHandoff: () => ({
    ready: true,
    pendingHistory,
    displayMessages: emptyMessages,
  }),
}));
mock.module("@/hooks/useNativeComposeBarPaste", () => ({
  useNativeComposeBarPaste: () => {},
}));
// The session as the fake backend holds it; every progressive read answers from it.
const sessionBackend = createNativeAgentSessionBackend({
  readProjection: (input) => sessionProjectionMock(input),
});
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentModelCatalog: async () => [],
  awaitBridgeReady: async () => ({ status: "ready" as const, port: 4099, authToken: "token" }),
  adoptNativeAgentSession: async (input: Record<string, unknown>) => ({ ...input }),
  ensureNativeAgentSession: async (input: {
    agent: string;
    logicalSessionKey: string;
    environmentId: string;
  }) => ({ ...input, providerSessionId: `${input.agent}-session` }),
  listNativeAgentResumableSessions: async () => [],
  getAgentHandoff: async () => null,
  deleteAgentHandoff: async () => true,
  dispatchNativeAgentIntent: dispatchNativeAgentIntentMock,
  renameEnvironmentFromPrompt: async () => {},
  getFileTree: async () => [],
  getLocalFileTree: async () => [],
  ...sessionBackend.api,
  getComposeDraft: async () => null,
  saveComposeDraft: async (
    draftKey: string,
    ownerType: string,
    ownerId: string,
    value: unknown,
  ) => ({ draftKey, ownerType, ownerId, value, updatedAt: "", revision: 1 }),
  deleteComposeDraft: async () => {},
  performNativeAgentSessionAction: performNativeAgentSessionActionMock,
  enqueuePromptQueueMessage: enqueuePromptQueueMessageMock,
  steerNativeAgentQueuedPrompt: steerNativeAgentQueuedPromptMock,
  interruptNativeAgentWaitingSteer: interruptWaitingSteerMock,
  refreshNativeAgentCommands: async (input: { agent: AgentPlatform }) => ({
    outcome: "reread" as const,
    projection: projectionFor(input.agent),
  }),
}));
mock.module("@/lib/pane-layout-persistence", () => ({
  ...realPaneLayoutPersistenceSnapshot,
  flushPaneLayoutNow: async () => {},
}));

const { AgentNativeTab } = await import("./AgentNativeTab");

afterAll(() => {
  mock.module("@/hooks/useAgentHandoff", () => realHandoffSnapshot);
  mock.module("@/lib/backend", () => realBackendSnapshot);
  mock.module("@/lib/pane-layout-persistence", () => realPaneLayoutPersistenceSnapshot);
  mock.module("@/hooks/useNativeComposeBarPaste", () => realNativeComposeBarPasteSnapshot);
});

function identity(platform: NativeAgentTabData["platform"]): NativeAgentTabData {
  return {
    platform,
    environmentId: "env-1",
    containerId: "container-1",
    sessionId: `${platform}-session`,
    isLocal: false,
  };
}

function draftText(tabId: string) {
  return appCommandStore(nativeComposeStore).getState().drafts.get(createSessionKey("env-1", tabId))
    ?.text;
}

function setAutoSteer(autoSteer: boolean) {
  appCommandStore(configStore).getState().updateGlobalConfig({ autoSteer });
}

async function sendWhileRunning(tabId: string, text: string) {
  appCommandStore(nativeComposeStore)
    .getState()
    .updateDraft(createSessionKey("env-1", tabId), { text });
  renderInAppCommandScope(<AgentNativeTab tabId={tabId} data={identity("cursor")} isActive />);
  const input = await screen.findByRole("textbox");
  await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  await waitFor(() => expect(enqueuePromptQueueMessageMock).toHaveBeenCalledTimes(1));
}

function enqueuedId(): string {
  const calls = enqueuePromptQueueMessageMock.mock.calls as unknown as Array<
    [string, string, { id: string; text: string }]
  >;
  return calls[0]![2].id;
}

function enqueuedText(): string {
  const calls = enqueuePromptQueueMessageMock.mock.calls as unknown as Array<
    [string, string, { id: string; text: string }]
  >;
  return calls[0]![2].text;
}

beforeEach(() => {
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "Native agent test",
        order: 0,
        setupPhase: "ready",
      } as never,
    ],
  });
});

afterEach(() => {
  cleanup();
  steerError = undefined;
  pendingHistory = undefined;
  refreshError = false;
  steerOutcome = { outcome: "applied" };
  providerSteers = true;
  projectionExtras = {};
  resetSonnerMocks();
  appCommandStore(configStore).getState().setConfig(configSnapshot);
  steerNativeAgentQueuedPromptMock.mockClear();
  interruptWaitingSteerMock.mockClear();
  bridgeInterruptsWaiting = true;
  sessionProjectionMock.mockClear();
  dispatchNativeAgentIntentMock.mockClear();
  enqueuePromptQueueMessageMock.mockClear();
  performNativeAgentSessionActionMock.mockClear();
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  appCommandStore(nativeAgentProjectionStore).getState().reset();
});

describe("AgentNativeTab auto-steer", () => {
  test("off: a message sent during a turn is only queued", async () => {
    setAutoSteer(false);
    const tabId = "tab-auto-steer-off";
    await sendWhileRunning(tabId, "also update the docs");

    expect(enqueuedText()).toBe("also update the docs");
    await waitFor(() => expect(draftText(tabId) ?? "").toBe(""));
    expect(steerNativeAgentQueuedPromptMock).not.toHaveBeenCalled();
    expect(performNativeAgentSessionActionMock).not.toHaveBeenCalled();
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  });

  test("on: the queued message is steered into the running turn", async () => {
    setAutoSteer(true);
    const tabId = "tab-auto-steer-on";
    await sendWhileRunning(tabId, "also update the docs");

    await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
    expect(steerNativeAgentQueuedPromptMock.mock.calls[0]![0]).toMatchObject({
      messageId: enqueuedId(),
    });
    await waitFor(() =>
      expect(mockToastSuccess.mock.calls.map((call) => call[0])).toContain(
        "Steered the active Cursor Agent turn",
      ),
    );
    expect(draftText(tabId) ?? "").toBe("");
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  });

  test("on: the composer is released before steering answers", async () => {
    setAutoSteer(true);
    let answer!: () => void;
    steerNativeAgentQueuedPromptMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ outcome: "applied" } as never);
        }),
    );
    const tabId = "tab-auto-steer-detached";
    await sendWhileRunning(tabId, "steer this in");

    await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
    // Stored in the queue, so the composer is the user's again while the
    // provider takes the steer (UI-performance 2001, FB-2).
    await waitFor(() => expect(draftText(tabId) ?? "").toBe(""));
    const input = screen.getByRole("textbox");
    expect(input.getAttribute("contenteditable")).not.toBe("false");
    expect(input.getAttribute("aria-disabled")).not.toBe("true");

    await act(async () => answer());
    await waitFor(() =>
      expect(mockToastSuccess.mock.calls.map((call) => call[0])).toContain(
        "Steered the active Cursor Agent turn",
      ),
    );
  });

  test("a checked auto-steer enqueues and steers without a transcript row", async () => {
    setAutoSteer(true);
    const text = "Also update the documentation";
    const tabId = "tab-auto-steer-preflight";
    let finishCheck!: () => void;
    const beforeSend = mock(
      () =>
        new Promise<void>((resolve) => {
          finishCheck = resolve;
        }),
    );
    renderInAppCommandScope(
      <AgentNativeTab tabId={tabId} data={identity("cursor")} isActive beforeSend={beforeSend} />,
    );
    const input = await screen.findByRole("textbox");
    await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
    fireEvent.input(input, { target: { textContent: text } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(beforeSend).toHaveBeenCalledTimes(1));
    const transcript = screen.getByTestId("transcript-region");
    expect(transcript.textContent).not.toContain(text);
    expect(enqueuePromptQueueMessageMock).not.toHaveBeenCalled();

    await act(async () => finishCheck());
    await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
    expect(enqueuedText()).toBe(text);
    expect(transcript.textContent).not.toContain(text);
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  });

  test("on: a refused steer leaves the message queued and says so", async () => {
    setAutoSteer(true);
    steerOutcome = {
      outcome: "rejected",
      reason: "steer-capacity-exceeded",
      requestId: "steer-1",
      message: "Steering is full for this turn.",
    };
    await sendWhileRunning("tab-auto-steer-refused", "also update the docs");

    await waitFor(() =>
      expect(mockToastInfo.mock.calls.map((call) => call[0])).toContain(
        "The last steer attempt was refused because steering was full at the time. Your message remains queued.",
      ),
    );
    expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1);
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  });

  test("on: a provider that cannot steer still only queues", async () => {
    setAutoSteer(true);
    providerSteers = false;
    await sendWhileRunning("tab-auto-steer-unsupported", "also update the docs");

    await waitFor(() => expect(draftText("tab-auto-steer-unsupported") ?? "").toBe(""));
    expect(steerNativeAgentQueuedPromptMock).not.toHaveBeenCalled();
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  });
});

for (const outcome of ["thrown", "unknown", "null", "refresh-failed"] as const) {
  test(`auto-steer ${outcome} keeps delivery ownership and releases the composer`, async () => {
    setAutoSteer(true);
    if (outcome === "thrown") steerError = new Error("Transport unavailable");
    if (outcome === "unknown") steerOutcome = { outcome: "unknown", requestId: "steer-1" };
    if (outcome === "null") steerOutcome = null;
    if (outcome === "refresh-failed") refreshError = true;
    const tabId = `tab-${outcome}`;
    await sendWhileRunning(tabId, "also update the docs");
    await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(draftText(tabId) ?? "").toBe("");
    expect(enqueuePromptQueueMessageMock).toHaveBeenCalledTimes(1);
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
    if (outcome === "thrown")
      expect(mockToastInfo.mock.calls[0]?.[0]).toContain("saved to the queue");
    if (outcome === "null")
      expect(mockToastInfo.mock.calls[0]?.[0]).toContain("sent as the next turn");
    if (outcome === "unknown") {
      expect(mockToastInfo).not.toHaveBeenCalled();
      expect(mockToastSuccess).not.toHaveBeenCalled();
    }
    if (outcome === "refresh-failed")
      expect(mockToastSuccess.mock.calls[0]?.[0]).toBe("Steered the active Cursor Agent turn");
    refreshError = false;
    // A failed session-state read shows the connection error in place of the
    // composer until the next good read; the reads keep coming.
    const input = await screen.findByRole("textbox");
    await act(async () => {
      appCommandStore(nativeComposeStore)
        .getState()
        .updateDraft(createSessionKey("env-1", tabId), { text: "a separate follow-up" });
    });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    await waitFor(() => expect(enqueuePromptQueueMessageMock).toHaveBeenCalledTimes(2));
  });
}

test("pending handoff only queues", async () => {
  setAutoSteer(true);
  pendingHistory = "Transferred context";
  await sendWhileRunning("tab-handoff", "continue this work");
  await waitFor(() => expect(draftText("tab-handoff") ?? "").toBe(""));
  expect(steerNativeAgentQueuedPromptMock).not.toHaveBeenCalled();
});

test.each(["$deploy now", "/review changes"])(
  "command %s does not promise auto-steering",
  async (text) => {
    setAutoSteer(true);
    appCommandStore(nativeComposeStore)
      .getState()
      .updateDraft(createSessionKey("env-1", "tab-command"), { text });
    renderInAppCommandScope(
      <AgentNativeTab tabId="tab-command" data={identity("cursor")} isActive />,
    );
    await screen.findByRole("textbox");
    await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTitle("Steer the current Cursor Agent turn") === null).toBe(true);
    expect(screen.getByTitle("Add to queue")).toBeTruthy();
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    });
    await waitFor(() => expect(enqueuePromptQueueMessageMock).toHaveBeenCalledTimes(1));
    expect(steerNativeAgentQueuedPromptMock).not.toHaveBeenCalled();
  },
);

test("attachments steer by the workspace paths their text names", async () => {
  setAutoSteer(true);
  const tabId = "tab-attachment";
  appCommandStore(nativeComposeStore)
    .getState()
    .updateDraft(createSessionKey("env-1", tabId), {
      attachments: [
        { id: "file-1", type: "image", path: "/workspace/image.png", name: "image.png" },
      ],
    });
  await sendWhileRunning(tabId, "read this file");
  await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
  expect(enqueuedText()).toContain('{"name":"image.png","path":"/workspace/image.png"}');
  expect(enqueuePromptQueueMessageMock).toHaveBeenCalledTimes(1);
  expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
});

test("a prepared initial prompt waits for idle without auto-steering", async () => {
  setAutoSteer(true);
  renderInAppCommandScope(
    <AgentNativeTab
      tabId="tab-prepared"
      data={identity("cursor")}
      initialPrompt="Review this work"
      isActive
    />,
  );
  await screen.findByRole("textbox");
  await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
  expect(steerNativeAgentQueuedPromptMock).not.toHaveBeenCalled();
  expect(enqueuePromptQueueMessageMock).not.toHaveBeenCalled();
  expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
});

test("an auto-steer still being sent shows no warning, and says so only once it lasts", async () => {
  setAutoSteer(true);
  const delay = holdTimeouts(2_000);
  const answer = Promise.withResolvers<NativeAgentSessionActionOutcome>();
  steerNativeAgentQueuedPromptMock.mockImplementationOnce(() => answer.promise);
  try {
    const tabId = "tab-steer-in-flight";
    await sendWhileRunning(tabId, "also update the docs");
    await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
    const sessionKey = createSessionKey("env-1", tabId);
    const publish = (extras: typeof projectionExtras) => {
      projectionExtras = extras;
      const store = appCommandStore(nativeAgentProjectionStore).getState();
      const { recoverableDispatch: _settled, ...current } = store.projections.get(sessionKey)!;
      act(() =>
        store.setProjection(sessionKey, {
          ...current,
          ...extras,
          revision: current.revision + 1,
        } as typeof current),
      );
    };
    // The record is saved before the provider answers, so a poll reads it.
    publish({
      recoverableDispatch: {
        requestId: "steer-1",
        kind: "steer",
        createdAt: "2026-11-03T12:00:00Z",
        status: "reconciling",
      },
    });
    const warning = () => screen.queryByRole("button", { name: "Retry steer" });
    const progress = () => screen.queryByText(/Confirming delivery with/);
    expect(warning() === null && progress() === null).toBe(true);
    act(() => delay.elapse());
    expect(progress() === null).toBe(false);
    expect(warning() === null).toBe(true);

    publish({});
    await act(async () => answer.resolve({ outcome: "applied" }));
    await waitFor(() => expect(progress() === null).toBe(true));
    expect(warning() === null).toBe(true);
  } finally {
    delay.restore();
  }
});

test("a second unconfirmed steer waits its own delay before the tab mentions it", async () => {
  setAutoSteer(true);
  const delay = holdTimeouts(2_000);
  try {
    const tabId = "tab-steer-back-to-back";
    await sendWhileRunning(tabId, "also update the docs");
    await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
    const sessionKey = createSessionKey("env-1", tabId);
    const park = (requestId: string) => {
      projectionExtras = {
        recoverableDispatch: {
          requestId,
          kind: "steer",
          createdAt: "2026-11-03T12:00:00Z",
          status: "reconciling",
        },
      };
      const store = appCommandStore(nativeAgentProjectionStore).getState();
      const current = store.projections.get(sessionKey)!;
      act(() =>
        store.setProjection(sessionKey, {
          ...current,
          ...projectionExtras,
          revision: current.revision + 1,
        } as typeof current),
      );
    };
    const progress = () => screen.queryByText(/Confirming delivery with/);
    park("steer-1");
    await waitFor(() => expect(delay.pending()).toBeGreaterThan(0));
    act(() => delay.elapse());
    expect(progress() === null).toBe(false);

    // The first settled and the next parked inside the row's minimum time.
    park("steer-2");
    expect(progress() === null).toBe(true);
    expect(delay.pending()).toBeGreaterThan(0);
    act(() => delay.elapse());
    expect(progress() === null).toBe(false);
  } finally {
    delay.restore();
  }
});

test("an unknown auto-steer rehydrates backend recovery without restoring or resending the draft", async () => {
  setAutoSteer(true);
  steerOutcome = { outcome: "unknown", requestId: "steer-1" };
  const tabId = "tab-unknown-recovery";
  await sendWhileRunning(tabId, "also update the docs");
  await waitFor(() => expect(draftText(tabId) ?? "").toBe(""));
  const sessionKey = createSessionKey("env-1", tabId);
  const current = appCommandStore(nativeAgentProjectionStore)
    .getState()
    .projections.get(sessionKey)!;
  await act(async () => {
    appCommandStore(nativeAgentProjectionStore)
      .getState()
      .setProjection(sessionKey, {
        ...current,
        revision: current.revision + 1,
        recoverableDispatch: {
          requestId: "steer-1",
          kind: "steer",
          createdAt: "2026-11-03T12:00:00Z",
        },
      });
  });
  expect(await screen.findByRole("button", { name: "Retry steer" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
  expect(mockToastSuccess).not.toHaveBeenCalled();
  expect(mockToastInfo).not.toHaveBeenCalled();
  expect(enqueuePromptQueueMessageMock).toHaveBeenCalledTimes(1);
  expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1);
  expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  expect(draftText(tabId) ?? "").toBe("");
});

describe("AgentNativeTab interrupt and send", () => {
  const interruptButton = () => screen.queryByRole("button", { name: "Interrupt and send" });
  const queued = [{ id: "queued-1", text: "use the new schema" }];

  async function renderTab(
    tabId: string,
    platform: NativeAgentTabData["platform"],
    text = "stop and read this",
  ) {
    appCommandStore(nativeComposeStore)
      .getState()
      .updateDraft(createSessionKey("env-1", tabId), { text });
    const view = renderInAppCommandScope(
      <AgentNativeTab tabId={tabId} data={identity(platform)} isActive />,
    );
    await screen.findByRole("textbox");
    await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
    return view;
  }

  test("does not claim a stop Claude never confirmed", async () => {
    setAutoSteer(true);
    steerOutcome = { outcome: "applied", reading: "waiting" };
    await renderTab("tab-interrupt-unconfirmed", "claude");
    await act(async () => {
      fireEvent.click(interruptButton()!);
    });
    await waitFor(() =>
      expect(mockToastSuccess.mock.calls.map((call) => call[0])).toContain(
        "Claude will read your message after its current step",
      ),
    );
    expect(mockToastSuccess.mock.calls.map((call) => String(call[0])).join()).not.toContain(
      "Interrupted",
    );
  });

  test("a message that would auto-steer can interrupt Claude instead", async () => {
    setAutoSteer(true);
    steerOutcome = { outcome: "applied", reading: "waiting", interrupted: true };
    await renderTab("tab-interrupt", "claude");
    await act(async () => {
      fireEvent.click(interruptButton()!);
    });
    await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
    expect(steerNativeAgentQueuedPromptMock.mock.calls[0]![0]).toMatchObject({
      messageId: enqueuedId(),
      interrupt: true,
    });
    await waitFor(() =>
      expect(mockToastSuccess.mock.calls.map((call) => call[0])).toContain(
        "Interrupted Claude. It reads your message next.",
      ),
    );
  });

  test("a plain send to Claude steers without interrupting", async () => {
    setAutoSteer(true);
    steerOutcome = { outcome: "applied", reading: "waiting" };
    await renderTab("tab-no-interrupt", "claude");
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
    });
    await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
    expect(steerNativeAgentQueuedPromptMock.mock.calls[0]![0]).not.toHaveProperty("interrupt");
    await waitFor(() =>
      expect(mockToastSuccess.mock.calls.map((call) => call[0])).toContain(
        "Claude will read your message after its current step",
      ),
    );
  });

  test("a typed /steer can interrupt", async () => {
    setAutoSteer(false);
    await renderTab("tab-interrupt-command", "claude", "/steer use the new schema");
    await act(async () => {
      fireEvent.click(interruptButton()!);
    });
    await waitFor(() => expect(performNativeAgentSessionActionMock).toHaveBeenCalledTimes(1));
    const [input] = performNativeAgentSessionActionMock.mock.calls[0] as unknown as [
      { action: unknown },
    ];
    expect(input.action).toMatchObject({
      kind: "steer",
      text: "use the new schema",
      interrupt: true,
    });
  });

  test("with Auto-steer off, only the queue row offers it", async () => {
    setAutoSteer(false);
    projectionExtras = { queue: { items: queued } as never };
    await renderTab("tab-interrupt-row", "claude");
    expect(interruptButton() === null).toBe(true);
    await act(async () => {
      fireEvent.click(
        await screen.findByRole("button", { name: /^Interrupt and send queued prompt 1 of 1/ }),
      );
    });
    await waitFor(() => expect(steerNativeAgentQueuedPromptMock).toHaveBeenCalledTimes(1));
    expect(steerNativeAgentQueuedPromptMock.mock.calls[0]![0]).toMatchObject({
      messageId: "queued-1",
      interrupt: true,
    });
  });

  test.each([
    ["another agent", "cursor", "running"],
    ["no running turn", "claude", "idle"],
  ] as const)("is not offered with %s", async (_name, platform, phase) => {
    setAutoSteer(true);
    projectionExtras = { queue: { items: queued } as never, turn: { phase } };
    await renderTab(`tab-interrupt-${platform}-${phase}`, platform);
    await screen.findByText("use the new schema");
    expect(screen.queryAllByRole("button", { name: /Interrupt and send/ })).toHaveLength(0);
  });

  test("a waiting message survives a remount and leaves once it is read", async () => {
    projectionExtras = {
      waitingSteers: [
        { requestId: "steer-1", text: "check the logs", createdAt: "2026-12-22T12:00:00Z" },
      ],
    };
    const first = await renderTab("tab-waiting", "claude", "");
    expect((await screen.findByTestId("compose-waiting-message")).textContent).toContain(
      "Waiting for Claude's current step",
    );
    first.unmount();
    await renderTab("tab-waiting", "claude", "");
    expect(await screen.findByTestId("compose-waiting-message")).toBeTruthy();

    const sessionKey = createSessionKey("env-1", "tab-waiting");
    await act(async () => {
      const store = appCommandStore(nativeAgentProjectionStore).getState();
      const { waitingSteers: _read, ...current } = store.projections.get(sessionKey)!;
      projectionExtras = {};
      store.setProjection(sessionKey, { ...current, revision: current.revision + 1 });
    });
    await waitFor(() =>
      expect(screen.queryByTestId("compose-waiting-message") === null).toBe(true),
    );
  });

  test("a waiting message is not repeated beside its transcript row", async () => {
    projectionExtras = {
      waitingSteers: [
        { requestId: "steer-1", text: "check the logs", createdAt: "2026-12-22T12:00:00Z" },
        { requestId: "steer-2", text: "then the docs", createdAt: "2026-12-22T12:00:01Z" },
      ],
      messages: [
        {
          id: "steer:steer-1",
          role: "user",
          content: "check the logs",
          parts: [{ type: "text", content: "check the logs" }],
          createdAt: "2026-12-22T12:00:00Z",
          timestamp: "2026-12-22T12:00:00Z",
        } as never,
      ],
    };
    await renderTab("tab-waiting-read", "claude", "");
    // The transcript and the session state arrive in separate reads.
    await waitFor(() =>
      expect(
        screen.getAllByTestId("compose-waiting-message").map((row) => row.textContent),
      ).toEqual([expect.stringContaining("then the docs")]),
    );
  });

  const twoWaiting = [
    { requestId: "steer-1", text: "check the logs", createdAt: "2026-12-22T12:00:00Z" },
    { requestId: "steer-2", text: "then the docs", createdAt: "2026-12-22T12:00:01Z" },
  ];
  const waitingButtons = () =>
    screen.queryAllByRole("button", { name: /^Interrupt and send waiting message/ });

  test("a waiting message can be interrupted for, by its own id", async () => {
    projectionExtras = { waitingSteers: twoWaiting };
    await renderTab("tab-waiting-interrupt", "claude", "");
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: /2 of 2: then the docs$/ }));
    });
    await waitFor(() =>
      expect(mockToastSuccess.mock.calls.map((call) => call[0])).toContain(
        "Interrupted Claude. It reads your message next.",
      ),
    );
    expect(interruptWaitingSteerMock).toHaveBeenCalledTimes(1);
    expect(interruptWaitingSteerMock.mock.calls[0]![0]).toMatchObject({
      environmentId: "env-1",
      agent: "claude",
      requestId: "steer-2",
    });
    // It names the message; nothing sends the text a second time.
    expect(steerNativeAgentQueuedPromptMock).not.toHaveBeenCalled();
    expect(performNativeAgentSessionActionMock).not.toHaveBeenCalled();
  });

  test.each([
    ["was not confirmed", async () => ({ outcome: "applied", reading: "waiting" }) as const],
    ["has an unknown result", async () => ({ outcome: "unknown" }) as const],
    ["lost its reply", async () => Promise.reject(new Error("socket closed"))],
  ])("keeps the message and says why when the interrupt %s", async (_name, answer) => {
    projectionExtras = { waitingSteers: twoWaiting.slice(0, 1) };
    mockToastSuccess.mockClear();
    interruptWaitingSteerMock.mockImplementationOnce(answer);
    await renderTab("tab-waiting-problem", "claude", "");
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: /^Interrupt and send waiting/ }));
    });
    const problem = await screen.findByTestId("compose-waiting-message-problem");
    expect(problem.textContent).toMatch(/did not confirm|could not be confirmed/);
    expect(screen.getByTestId("compose-waiting-message").textContent).toContain("check the logs");
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(steerNativeAgentQueuedPromptMock).not.toHaveBeenCalled();
  });

  test("a message already given back has no button, and says where it goes", async () => {
    projectionExtras = { waitingSteers: [{ ...twoWaiting[0]!, unread: true }, twoWaiting[1]!] };
    await renderTab("tab-waiting-unread", "claude", "");
    const rows = await screen.findAllByTestId("compose-waiting-message");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Goes back to the queue"),
      expect.stringContaining("Waiting for Claude's current step"),
    ]);
    expect(waitingButtons().map((button) => button.getAttribute("aria-label"))).toEqual([
      "Interrupt and send waiting message 2 of 2: then the docs",
    ]);
  });

  test.each([
    ["a bridge or backend without the action", "claude", "running"],
    ["another agent", "cursor", "running"],
    ["no running turn", "claude", "idle"],
  ] as const)("a waiting message has no button with %s", async (_name, platform, phase) => {
    if (platform === "claude" && phase === "running") bridgeInterruptsWaiting = false;
    projectionExtras = { waitingSteers: twoWaiting, turn: { phase } };
    await renderTab(`tab-waiting-none-${platform}-${phase}`, platform, "");
    expect(await screen.findAllByTestId("compose-waiting-message")).toHaveLength(2);
    expect(waitingButtons()).toHaveLength(0);
  });
});
