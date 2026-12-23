/**
 * "Send and go to next" from an agent tab: the message goes exactly as Send
 * would send it, and only once it is accepted does the next tab that needs
 * the user open. Which tab that is belongs to `lib/next-attention.test.ts`.
 */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { VirtuosoMockContext } from "react-virtuoso";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type {
  NativeAgentDispatchOutcome,
  NativeAgentSessionProjection,
  NativeAgentTabData,
} from "@orkestrator/protocol/native-agent";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import { createNativeAgentSessionBackend } from "@/test/native-agent-session-backend";
import * as realBackend from "@/lib/backend";
import * as realPaneLayoutPersistence from "@/lib/pane-layout-persistence";
import * as realNativeComposeBarPaste from "@/hooks/useNativeComposeBarPaste";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { nativeComposeStore } from "@/stores/nativeComposeStore";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { createSessionKey } from "@/lib/utils";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";
import { uiStore } from "@/stores/uiStore";
import { cancelPendingAlertNavigation } from "@/lib/alert-navigation";
import { appCommandStore } from "@/test/app-command-store";
import { bugReportRuntimeId } from "@orkestrator/protocol/bug-report";
import { toast } from "sonner";

const realBackendSnapshot = { ...realBackend };
const realPaneLayoutPersistenceSnapshot = { ...realPaneLayoutPersistence };
const realNativeComposeBarPasteSnapshot = { ...realNativeComposeBarPaste };

const EARLIER: NativeMessage = {
  id: "earlier",
  createdAt: "2026-12-01T10:00:00.000Z",
  role: "assistant",
  content: "Earlier answer",
  parts: [{ type: "text", content: "Earlier answer" }],
};

interface ProjectionOptions {
  commands?: boolean;
  phase?: NativeAgentSessionProjection["turn"]["phase"];
  messages?: NativeMessage[];
}
let projectionOptions: ProjectionOptions = {};

function projectionFor(agent: AgentPlatform): NativeAgentSessionProjection<NativeMessage> {
  return {
    platform: agent,
    environmentId: "env-1",
    sessionId: `${agent}-session`,
    connection: "connected",
    turn: { phase: projectionOptions.phase ?? "idle" },
    messages: projectionOptions.messages ?? [EARLIER],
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
      slashCommands: projectionOptions.commands ?? false,
      backgroundTasks: false,
      composer: { provider: true, model: true, reasoning: true, speed: true, mode: true },
      actions: {},
    },
    ...(projectionOptions.commands
      ? { slashCommands: [{ name: "/review", description: "Review the changes" }] }
      : {}),
    revision: 1,
    generation: "generation-1",
  } as NativeAgentSessionProjection<NativeMessage>;
}

const sessionProjectionMock = mock(async (input: { agent: AgentPlatform }) =>
  projectionFor(input.agent),
);
const dispatchNativeAgentIntentMock = mock(
  async (
    input: Parameters<typeof realBackend.dispatchNativeAgentIntent>[0],
  ): Promise<NativeAgentDispatchOutcome> => ({
    outcome: "accepted" as const,
    requestId: input.requestId,
  }),
);
const enqueuePromptQueueMessageMock = mock(
  async (_queueKey: string, _environmentId: string, _message: { id: string; text: string }) => ({}),
);

let pasteOptions: Parameters<typeof realNativeComposeBarPaste.useNativeComposeBarPaste>[0];
mock.module("@/hooks/useNativeComposeBarPaste", () => ({
  useNativeComposeBarPaste: (options: typeof pasteOptions) => {
    pasteOptions = options;
  },
}));
const sessionBackend = createNativeAgentSessionBackend({
  readProjection: (input) => sessionProjectionMock(input),
});
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getNativeAgentModelCatalog: async () => [],
  awaitBridgeReady: async () => ({ status: "ready" as const, port: 4099, authToken: "token" }),
  adoptNativeAgentSession: async (input: Record<string, unknown>) => ({ ...input }),
  ensureNativeAgentSession: async (input: { agent: string }) => ({
    ...input,
    providerSessionId: `${input.agent}-session`,
  }),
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
  enqueuePromptQueueMessage: enqueuePromptQueueMessageMock,
  listUserCommands: async (environmentId: string, tabId: string) => ({
    environmentId,
    tabId,
    commands: [],
  }),
  listHumanPrompts: async () => ({ prompts: [] }),
}));
mock.module("@/lib/pane-layout-persistence", () => ({
  ...realPaneLayoutPersistenceSnapshot,
  flushPaneLayoutNow: async () => {},
}));

const { AgentNativeTab } = await import("./AgentNativeTab");

afterAll(() => {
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

const draftFor = (tabId: string) =>
  appCommandStore(nativeComposeStore).getState().drafts.get(createSessionKey("env-1", tabId));
const composerText = () => screen.getByRole("textbox").textContent;
/** Types into the composer, whatever it is editing (the draft or its follow-up). */
async function type(input: HTMLElement, text: string) {
  fireEvent.input(input, { target: { textContent: text } });
  await waitFor(() => expect(composerText()).toBe(text));
}

/** The next dispatch answers only when the test says so. */
function gateDispatch() {
  let answer!: (outcome?: Partial<NativeAgentDispatchOutcome>) => void;
  dispatchNativeAgentIntentMock.mockImplementationOnce(
    (intent) =>
      new Promise((resolve) => {
        answer = (outcome) =>
          resolve({ outcome: "accepted", requestId: intent.requestId, ...outcome } as never);
      }),
  );
  return (outcome?: Partial<NativeAgentDispatchOutcome>) => answer(outcome);
}

beforeEach(() => {
  projectionOptions = {};
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "Composer test",
        order: 0,
        setupPhase: "ready",
      } as never,
    ],
  });
});

afterEach(() => {
  cleanup();
  sessionProjectionMock.mockClear();
  sessionProjectionMock.mockImplementation(async (input) => projectionFor(input.agent));
  dispatchNativeAgentIntentMock.mockClear();
  enqueuePromptQueueMessageMock.mockClear();
  enqueuePromptQueueMessageMock.mockImplementation(async () => ({}));
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(paneLayoutStore).setState({
    environments: new Map(),
    hydration: new Map(),
    activeEnvironmentId: null,
  });
  appCommandStore(nativeComposeStore).setState({ drafts: new Map() });
  appCommandStore(nativeAgentProjectionStore).getState().reset();
  appCommandStore(uiStore).setState({ selectedEnvironmentId: null });
  cancelPendingAlertNavigation();
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  useAlertsStore.persist.clearStorage();
});

const ORIGIN = "env-1";

function tab(
  tabId: string,
  isActive = true,
  environmentId = ORIGIN,
  ownsGlobalShortcuts?: boolean,
) {
  return (
    <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 60 }}>
      <AgentNativeTab
        tabId={tabId}
        data={{ ...identity("codex"), environmentId }}
        isActive={isActive}
        ownsGlobalShortcuts={ownsGlobalShortcuts}
      />
    </VirtuosoMockContext.Provider>
  );
}

async function renderTab(tabId: string, environmentId = ORIGIN) {
  const view = renderInAppCommandScope(tab(tabId, true, environmentId));
  const input = await screen.findByRole("textbox");
  await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
  return { ...view, input };
}

function waitingIn(environmentId: string): AlertSource {
  return {
    nodeId: null,
    title: "Question awaiting an answer",
    subtitle: environmentId,
    since: 1,
    target: {
      kind: "question",
      projectId: "project-2",
      environmentId,
      tabId: "agent",
      interactionId: `${environmentId}-ask`,
    },
  };
}
const list = (...sources: AlertSource[]) =>
  act(() => useAlertsStore.getState().reconcile(() => true, sources));
const opened = () => appCommandStore(uiStore).getState().selectedEnvironmentId;
const sendAndGoToNext = (input: HTMLElement) =>
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
/** Everything the answered send still runs is promises: `act` drains them. */
const settle = () => act(async () => {});

test("Ctrl+Enter sends, and opens the waiting tab only once the message is accepted", async () => {
  const answer = gateDispatch();
  const { input } = await renderTab("next-accepted");
  list(waitingIn("env-2"));
  await type(input, "On it");
  sendAndGoToNext(input);
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0]).toMatchObject({ prompt: "On it" });
  expect(opened()).toBeNull();
  // Raised meanwhile, and older: the destination was chosen before sending.
  list({ ...waitingIn("env-3"), since: 0.5 }, waitingIn("env-2"));
  await act(async () => answer());
  await waitFor(() => expect(opened()).toBe("env-2"));
  expect(draftFor("next-accepted")).toBeUndefined();
});

test("plain Enter still sends and stays", async () => {
  const { input } = await renderTab("next-plain");
  list(waitingIn("env-2"));
  await type(input, "Just this");
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(draftFor("next-plain")).toBeUndefined());
  await settle();
  expect(opened()).toBeNull();
});

test("while the agent works the message is queued as usual, then the next tab opens", async () => {
  projectionOptions = { phase: "running" };
  const { input } = await renderTab("next-queued");
  list(waitingIn("env-2"));
  await type(input, "Afterwards");
  sendAndGoToNext(input);
  await waitFor(() => expect(enqueuePromptQueueMessageMock).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(opened()).toBe("env-2"));
  expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
});

test("a refused message stays in the composer, in this tab", async () => {
  const answer = gateDispatch();
  const { input } = await renderTab("next-refused");
  list(waitingIn("env-2"));
  await type(input, "Too soon");
  sendAndGoToNext(input);
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  await act(async () => answer({ outcome: "rejected", error: "Out of credit" } as never));
  expect(await screen.findByText("Out of credit")).toBeTruthy();
  await settle();
  expect(composerText()).toBe("Too soon");
  expect(opened()).toBeNull();
});

test("with nothing else waiting it sends, stays and says so", async () => {
  const info = spyOn(toast, "info").mockImplementation(() => "toast");
  try {
    const { input } = await renderTab("next-none");
    await type(input, "Last one");
    sendAndGoToNext(input);
    await waitFor(() => expect(info).toHaveBeenCalledTimes(1));
    expect(info.mock.calls[0]![0]).toBe("Nothing else is waiting for you");
    expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1);
    expect(opened()).toBeNull();
  } finally {
    info.mockRestore();
  }
});

test("a send held behind an earlier one goes to the next tab when it is accepted itself", async () => {
  const answer = gateDispatch();
  const { input } = await renderTab("next-held");
  list(waitingIn("env-2"));
  await type(input, "First");
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  const answerSecond = gateDispatch();
  await type(input, "Second");
  sendAndGoToNext(input);
  await act(async () => answer());
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(2));
  expect(opened()).toBeNull();
  await act(async () => answerSecond());
  await waitFor(() => expect(opened()).toBe("env-2"));
});

test("a user who left the tab while it was sending is not moved again", async () => {
  const answer = gateDispatch();
  const { input, rerender } = await renderTab("next-left");
  list(waitingIn("env-2"));
  await type(input, "Slow one");
  sendAndGoToNext(input);
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  rerender(tab("next-left", false));
  await act(async () => answer());
  await settle();
  expect(opened()).toBeNull();
});

// In a split layout the tab stays on show (`isActive`) when another pane takes over.
test.each([
  ["stays in the pane they went to", false],
  ["is not moved after coming back either", true],
])(
  "a user who focused another pane while it was sending %s",
  async (_name: string, returns: boolean) => {
    const answer = gateDispatch();
    const { input, rerender } = await renderTab("next-split");
    rerender(tab("next-split", true, ORIGIN, true));
    list(waitingIn("env-2"));
    await type(input, "Slow one");
    sendAndGoToNext(input);
    await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
    rerender(tab("next-split", true, ORIGIN, false));
    if (returns) rerender(tab("next-split", true, ORIGIN, true));
    await act(async () => answer());
    await waitFor(() => expect(draftFor("next-split")).toBeUndefined());
    await settle();
    expect(opened()).toBeNull();
  },
);

test("a composer reached with the keyboard, in a pane that is not the focused one, still moves on", async () => {
  const { input, rerender } = await renderTab("next-unfocused");
  rerender(tab("next-unfocused", true, ORIGIN, false));
  list(waitingIn("env-2"));
  await type(input, "From the keyboard");
  sendAndGoToNext(input);
  await waitFor(() => expect(opened()).toBe("env-2"));
});

test("a follow-up written while the message was sending is there when the tab is opened again", async () => {
  const attachment = {
    id: "follow-up-image",
    type: "image" as const,
    path: ".orkestrator/follow-up.png",
    name: "follow-up.png",
    previewUrl: "data:image/png;base64,iVBORw0KGgo=",
  };
  const answer = gateDispatch();
  const { input, unmount } = await renderTab("next-follow-up");
  list(waitingIn("env-2"));
  await type(input, "On it");
  sendAndGoToNext(input);
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(composerText()).toBe(""));
  await type(screen.getByRole("textbox"), "And then this");
  act(() => pasteOptions.onAttach(attachment));
  await act(async () => answer());
  await waitFor(() => expect(opened()).toBe("env-2"));
  unmount();

  await renderTab("next-follow-up");
  await waitFor(() => expect(composerText()).toBe("And then this"));
  expect(draftFor("next-follow-up")).toMatchObject({
    text: "And then this",
    attachments: [attachment],
  });
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1);
});

test("an open suggestion list takes Ctrl+Enter: nothing is sent and no tab changes", async () => {
  projectionOptions = { commands: true };
  const { input } = await renderTab("next-suggestions");
  list(waitingIn("env-2"));
  await type(input, "/rev");
  await screen.findByRole("listbox");
  sendAndGoToNext(input);
  await waitFor(() => expect(composerText()).toBe("/review "));

  // A list with no match to pick is still open.
  await type(input, "/zzz");
  sendAndGoToNext(input);
  await type(input, "@");
  sendAndGoToNext(input);
  await settle();
  expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  expect(opened()).toBeNull();
});

test("the send button's menu sends and goes to the next tab too", async () => {
  const { input } = await renderTab("next-menu");
  list(waitingIn("env-2"));
  await type(input, "From the menu");
  fireEvent.contextMenu(screen.getByRole("button", { name: "Send" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Send and go to next/ }));
  await waitFor(() => expect(opened()).toBe("env-2"));
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1);
});

test("the bug-report chat has no menu, and Ctrl+Enter there is a plain send", async () => {
  const runtime = bugReportRuntimeId("11111111-1111-4111-8111-111111111111");
  const { input } = await renderTab("next-report", runtime);
  list(waitingIn("env-2"));
  expect(screen.queryByTestId("send-button-menu-trigger") === null).toBe(true);
  await type(input, "It broke");
  sendAndGoToNext(input);
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  await settle();
  expect(opened()).toBeNull();
});
