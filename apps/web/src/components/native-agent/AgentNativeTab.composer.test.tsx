/**
 * The composer at Send (UI-performance item 2001, FB-1 and FB-2).
 *
 * A typed prompt leaves the composer the moment it is sent: as a transcript
 * row while it is dispatched, or as a queue chip while it is enqueued. The
 * composer is empty and editable meanwhile, a second Send waits for the
 * first, and a prompt that is not delivered comes back without losing what
 * was typed since. Also the established-session layout (LZ-8a), and the scroll
 * to its error that a clicked failure asks the tab for.
 */
import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { VirtuosoMockContext } from "react-virtuoso";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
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
import { errorViewStore, requestErrorView } from "@/lib/native-interaction-navigation";
import { appCommandScope } from "@/lib/node-scope-slots";
import { TranscriptScrollController } from "@/lib/transcript-scroll/transcript-scroll-controller";
import { createSessionKey } from "@/lib/utils";
import { appCommandStore } from "@/test/app-command-store";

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
  acceptsFiles?: boolean;
  phase?: NativeAgentSessionProjection["turn"]["phase"];
  messages?: NativeMessage[];
  queue?: Array<{ id: string; text: string; command?: unknown }>;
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
      attachments: { files: projectionOptions.acceptsFiles ?? true, images: true },
      queue: true,
      resume: false,
      fork: false,
      slashCommands: false,
      backgroundTasks: false,
      composer: { provider: true, model: true, reasoning: true, speed: true, mode: true },
      actions: {},
    },
    ...(projectionOptions.queue ? { queue: { items: [...projectionOptions.queue] } } : {}),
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

mock.module("@/hooks/useNativeComposeBarPaste", () => ({
  useNativeComposeBarPaste: () => {},
}));
const uploadedImage = {
  name: "photo.png",
  path: "/workspace/.orkestrator/prompt-attachments/batch/photo.png",
};
const uploadPromptFile = mock(async () => uploadedImage);
const getPromptTransferMock = mock(async (): Promise<never> => {
  throw new Error("No transfer in these tests");
});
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
  uploadPromptFile,
  getPromptTransfer: getPromptTransferMock,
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
const transcript = () => screen.getByTestId("transcript-region");
const rowsWith = (text: string) => (transcript().textContent ?? "").split(text).length - 1;

async function renderTab(tabId: string, beforeSend?: () => Promise<boolean>) {
  const view = renderInAppCommandScope(
    <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 60 }}>
      <AgentNativeTab tabId={tabId} data={identity("codex")} isActive beforeSend={beforeSend} />
    </VirtuosoMockContext.Provider>,
  );
  const input = await screen.findByRole("textbox");
  await waitFor(() => expect(sessionProjectionMock).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
  return { ...view, input };
}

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
  uploadPromptFile.mockClear();
  getPromptTransferMock.mockClear();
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
});

test("leaving a tab releases mail without clearing or submitting its focused draft", async () => {
  const tabId = "composer-mail";
  const { input, client, rerender } = await renderTab(tabId);
  const focus = spyOn(document, "hasFocus").mockReturnValue(true);
  const invoke = spyOn(client, "invokeRaw");
  const reports = () =>
    invoke.mock.calls
      .filter(([command]) => command === "report_mail_draft_focus")
      .map(([, args]) => args?.draftKey);
  try {
    input.focus();
    await type(input, "   ");
    expect(reports()).toEqual([]);
    await type(input, "a draft");
    await type(input, "a draft still being edited");
    const key = "codex:env-1:env-env-1%3Acomposer-mail";
    expect(reports()).toEqual([key]);
    rerender(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 60 }}>
        <AgentNativeTab tabId={tabId} data={identity("codex")} isActive={false} />
      </VirtuosoMockContext.Provider>,
    );
    expect(reports()).toEqual([key, null]);
    expect(draftFor(tabId)?.text).toBe("a draft still being edited");
    expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  } finally {
    invoke.mockRestore();
    focus.mockRestore();
  }
});

test("a visible split pane without shortcut ownership still holds mail while its draft is focused", async () => {
  const tabId = "composer-split";
  const tab = (props: { ownsGlobalShortcuts?: boolean; hiddenByLayout?: boolean }) => (
    <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 60 }}>
      <AgentNativeTab tabId={tabId} data={identity("codex")} isActive {...props} />
    </VirtuosoMockContext.Provider>
  );
  const { input, client, rerender } = await renderTab(tabId);
  const focus = spyOn(document, "hasFocus").mockReturnValue(true);
  const invoke = spyOn(client, "invokeRaw");
  const reports = () =>
    invoke.mock.calls
      .filter(([command]) => command === "report_mail_draft_focus")
      .map(([, args]) => args?.draftKey);
  const key = "codex:env-1:env-env-1%3Acomposer-split";
  try {
    // The other pane owns shortcuts; the person tabbed into this one.
    rerender(tab({ ownsGlobalShortcuts: false }));
    input.focus();
    await type(input, "typed in the other pane");
    expect(reports()).toEqual([key]);
    // The mobile switcher covers the pane but keeps it laid out.
    rerender(tab({ ownsGlobalShortcuts: false, hiddenByLayout: true }));
    expect(reports()).toEqual([key, null]);
    rerender(tab({ ownsGlobalShortcuts: false }));
    input.focus();
    expect(reports()).toEqual([key, null, key]);
    input.blur();
    expect(reports()).toEqual([key, null, key, null]);
    expect(draftFor(tabId)?.text).toBe("typed in the other pane");
  } finally {
    invoke.mockRestore();
    focus.mockRestore();
  }
});

test("a shown, unchanged submitted copy names its request in the hold; an edit drops it", async () => {
  const tabId = "composer-submitted";
  appCommandStore(nativeComposeStore).getState().updateDraft(createSessionKey("env-1", tabId), {
    text: "sent before the reload",
    requestId: "request-sent",
  });
  const { input, client } = await renderTab(tabId);
  const focus = spyOn(document, "hasFocus").mockReturnValue(true);
  const invoke = spyOn(client, "invokeRaw");
  const reports = () =>
    invoke.mock.calls
      .filter(([command]) => command === "report_mail_draft_focus")
      .map(([, args]) => [args?.draftKey, args?.submittedRequestId]);
  const key = "codex:env-1:env-env-1%3Acomposer-submitted";
  try {
    // The tab may already have focused its input on mount; start from a blur.
    input.blur();
    input.focus();
    expect(reports().at(-1)).toEqual([key, "request-sent"]);
    const before = reports().length;
    // Editing makes it a new message: the composer drops the request id, and
    // the hold is reported again at once without it.
    await type(input, "sent before the reload, then edited");
    expect(draftFor(tabId)?.requestId).toBeUndefined();
    expect(reports().slice(before)).toEqual([[key, undefined]]);
  } finally {
    invoke.mockRestore();
    focus.mockRestore();
  }
});

test("Enter waits for a local upload, then dispatches the saved workspace image", async () => {
  const { input } = await renderTab("composer-upload");
  await type(input, "Inspect");
  const gate = Promise.withResolvers<typeof uploadedImage>();
  uploadPromptFile.mockImplementationOnce(() => gate.promise);
  fireEvent.pointerDown(screen.getByRole("button", { name: "Add attachment" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Upload local file" }));
  const picker = screen.getByLabelText("Choose local file");
  fireEvent.change(picker, { target: { files: [new File(["image"], "photo.png")] } });
  await waitFor(() =>
    expect(uploadPromptFile).toHaveBeenCalledWith("env-1", "photo.png", "aW1hZ2U="),
  );
  expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(true);
  fireEvent.keyDown(input, { key: "Enter" });
  expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  await act(async () => gate.resolve(uploadedImage));
  await screen.findByRole("button", { name: "Remove photo.png" });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0]).toMatchObject({
    prompt: expect.stringContaining(uploadedImage.path),
    attachments: [{ type: "image", path: uploadedImage.path, filename: uploadedImage.name }],
  });
});

/** Starts an upload of `photo.png` that settles only when the test says so. */
function heldUpload() {
  const gate = Promise.withResolvers<typeof uploadedImage>();
  uploadPromptFile.mockImplementationOnce(() => gate.promise);
  fireEvent.change(screen.getByLabelText("Choose local file"), {
    target: { files: [new File(["image"], "photo.png")] },
  });
  return async () => {
    await act(async () => gate.resolve(uploadedImage));
    await screen.findByRole("button", { name: "Remove photo.png" });
  };
}

test("Retry says why it waits while a file-only upload is in flight", async () => {
  projectionOptions = {
    messages: [
      {
        id: "native-terminal:error:fixture",
        createdAt: "2026-11-19T10:00:00.000Z",
        role: "system",
        content: "Fetch failed",
        parts: [],
      },
    ],
  };
  await renderTab("composer-upload-retry");
  const retry = () => screen.getByRole<HTMLButtonElement>("button", { name: "Retry" });
  await waitFor(() => expect(retry().disabled).toBe(false));
  const finish = heldUpload();
  await waitFor(() => expect(retry().disabled).toBe(true));
  expect(screen.getByText("Wait for the file upload to finish.")).toBeTruthy();
  fireEvent.click(retry());
  expect(dispatchNativeAgentIntentMock).not.toHaveBeenCalled();
  await finish();
  // The file now occupies the composer, which Retry would not send.
  expect(screen.queryByText("Wait for the file upload to finish.") === null).toBe(true);
  expect(screen.getByText("Send or clear the message in the composer first.")).toBeTruthy();
});

test("a queued command cannot be loaded into a composer whose upload is in flight", async () => {
  projectionOptions = {
    phase: "running",
    queue: [{ id: "queued-1", text: "/compact", command: { name: "compact" } }],
  };
  await renderTab("composer-upload-queue-edit");
  const edit = await screen.findByRole("button", { name: /Edit queued prompt/ });
  const finish = heldUpload();
  await waitFor(() => expect(uploadPromptFile).toHaveBeenCalledTimes(1));
  const transferReads = getPromptTransferMock.mock.calls.length;
  fireEvent.click(edit);
  // Refused before the transfer starts, so the queued item is never taken.
  await act(async () => {
    await Promise.resolve();
  });
  expect(getPromptTransferMock.mock.calls.length).toBe(transferReads);
  await finish();
  expect(composerText()).not.toContain("/compact");
  expect(draftFor("composer-upload-queue-edit")?.attachments).toEqual([
    expect.objectContaining({ name: uploadedImage.name, path: uploadedImage.path }),
  ]);
  expect(screen.getByText("/compact")).toBeTruthy();
});

test("an image-only session receives the uploaded document as a path in prompt text", async () => {
  projectionOptions = { acceptsFiles: false };
  const { input } = await renderTab("composer-upload-by-path");
  const path = "/workspace/.orkestrator/prompt-attachments/batch/notes.md";
  uploadPromptFile.mockImplementationOnce(async () => ({
    name: "notes.md",
    path,
    relativePath: path.slice("/workspace/".length),
  }));
  await type(input, "Read");
  fireEvent.change(screen.getByLabelText("Choose local file"), {
    target: { files: [new File(["data"], "notes.md")] },
  });
  await waitFor(() => expect(composerText()).toContain("@notes.md"));
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0]).toMatchObject({
    prompt: "Read [@notes.md](.orkestrator/prompt-attachments/batch/notes.md)",
    attachments: [],
  });
});

test("Send empties and releases the composer before the dispatch answers", async () => {
  const answer = gateDispatch();
  const tabId = "composer-released";
  const { input } = await renderTab(tabId);
  await type(input, "First prompt");
  fireEvent.keyDown(input, { key: "Enter" });

  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  expect(rowsWith("First prompt")).toBe(1);
  expect(composerText()).toBe("");
  expect(input.getAttribute("contenteditable")).not.toBe("false");
  // The draft itself waits in the store under the dispatch's request id.
  const sent = draftFor(tabId);
  expect(sent?.text).toBe("First prompt");
  expect(sent?.requestId).toBe(dispatchNativeAgentIntentMock.mock.calls[0]![0].requestId);

  await act(async () => answer());
  await waitFor(() => expect(draftFor(tabId)).toBeUndefined());
  expect(composerText()).toBe("");
});

test("a second Send waits for the first and is sent once it has been accepted", async () => {
  const answer = gateDispatch();
  const tabId = "composer-second-send";
  const { input } = await renderTab(tabId);
  await type(input, "First prompt");
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));

  await type(input, "Second prompt");
  expect(draftFor(tabId)?.followUp?.text).toBe("Second prompt");
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Enter" });
  // Never beside the first: it waits, and says so.
  expect(await screen.findByText(/Your next message sends as soon as Codex has/)).toBeTruthy();
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1);

  await act(async () => answer());
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(2));
  const [first, second] = dispatchNativeAgentIntentMock.mock.calls.map(([intent]) => intent);
  expect(first).toMatchObject({ prompt: "First prompt" });
  expect(second).toMatchObject({ prompt: "Second prompt" });
  expect(second!.requestId).not.toBe(first!.requestId);
  await waitFor(() => expect(draftFor(tabId)).toBeUndefined());
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(2);
});

test("an unchanged draft proceeds once the pre-send check finishes", async () => {
  const check = Promise.withResolvers<boolean>();
  const beforeSend = mock(() => check.promise);
  const { input } = await renderTab("composer-preflight-proceeds", beforeSend);
  await type(input, "First prompt");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(beforeSend).toHaveBeenCalledTimes(1);
  expect(rowsWith("First prompt")).toBe(1);
  expect(composerText()).toBe("");
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(0);

  await act(async () => check.resolve(true));
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1);
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0]).toMatchObject({ prompt: "First prompt" });
});

test("an edit and second Send during preflight cancel both sends and return the combined draft", async () => {
  const check = Promise.withResolvers<boolean>();
  const beforeSend = mock(() => check.promise);
  const tabId = "composer-preflight-edited";
  const { input } = await renderTab(tabId, beforeSend);
  await type(input, "First prompt");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(beforeSend).toHaveBeenCalledTimes(1);
  await type(input, "More context");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByText(/Your next message sends as soon as Codex has/)).toBeTruthy();

  await act(async () => check.resolve(true));
  expect(screen.getByText(/The draft changed while preparing to send/)).toBeTruthy();
  expect(screen.queryByText(/Your next message sends as soon as Codex has/) === null).toBe(true);
  expect(draftFor(tabId)?.text).toBe("First prompt\n\nMore context");
  expect(draftFor(tabId)?.followUp).toBeUndefined();
  expect(rowsWith("First prompt")).toBe(0);
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(0);

  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  expect(dispatchNativeAgentIntentMock.mock.calls[0]![0]).toMatchObject({
    prompt: "First prompt\n\nMore context",
  });
});

test.each(["declines", "unmounts"] as const)(
  "a preflight that %s preserves both drafts and releases the held send",
  async (settlement) => {
    const check = Promise.withResolvers<boolean>();
    const beforeSend = mock(() => check.promise);
    const tabId = "composer-preflight-abandoned";
    const { input, unmount } = await renderTab(tabId, beforeSend);
    await type(input, "First prompt");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(beforeSend).toHaveBeenCalledTimes(1);
    await type(input, "Second prompt");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText(/Your next message sends as soon as Codex has/)).toBeTruthy();

    if (settlement === "unmounts") {
      unmount();
      // A remount must recover the draft even before the abandoned check settles.
      await renderTab(tabId, beforeSend);
    }
    await act(async () => check.resolve(settlement === "unmounts"));
    expect(composerText()).toBe("First prompt");
    expect(screen.getByTestId("composer-follow-up-notice")).toBeTruthy();
    expect(draftFor(tabId)?.followUp?.text).toBe("Second prompt");
    expect(draftFor(tabId)?.heldSubmit).toBeUndefined();
    expect(rowsWith("First prompt")).toBe(0);
    expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(0);
  },
);

test.each([
  { outcome: "rejected", error: "Not now" },
  { outcome: "unknown", origin: "provider" },
  { outcome: "unknown", origin: "transport" },
] satisfies Partial<NativeAgentDispatchOutcome>[])(
  "a held second send stays a visible follow-up after $outcome $origin",
  async (outcome) => {
    const answer = gateDispatch();
    const tabId = "composer-second-send-unconfirmed";
    const { input } = await renderTab(tabId);
    await type(input, "First prompt");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
    await type(input, "Second prompt");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByText(/Your next message sends as soon as Codex has/)).toBeTruthy();

    await act(async () => answer(outcome));
    expect(
      screen.getByText(/Your next message was kept as a follow-up because delivery/),
    ).toBeTruthy();
    expect(screen.queryByText(/Your next message sends as soon as Codex has/) === null).toBe(true);
    expect(composerText()).toBe("First prompt");
    expect(screen.getByTestId("composer-follow-up-notice")).toBeTruthy();
    expect(draftFor(tabId)?.followUp?.text).toBe("Second prompt");
    expect(draftFor(tabId)?.heldSubmit).toBeUndefined();
    expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1);
  },
);

test("a refused prompt comes back without its row, keeps the follow-up and retries under its id", async () => {
  const answer = gateDispatch();
  const tabId = "composer-refused";
  const { input } = await renderTab(tabId);
  await type(input, "First prompt");
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  const requestId = dispatchNativeAgentIntentMock.mock.calls[0]![0].requestId;
  await type(input, "Typed meanwhile");

  await act(async () => answer({ outcome: "rejected", error: "Not now" } as never));
  expect(await screen.findByText("Not now")).toBeTruthy();
  expect(rowsWith("First prompt")).toBe(0);
  expect(composerText()).toBe("First prompt");
  // Nothing was sent again, and the follow-up waits beside it.
  expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("composer-follow-up-notice")).toBeTruthy();
  expect(draftFor(tabId)).toMatchObject({
    text: "First prompt",
    requestId,
    followUp: { text: "Typed meanwhile" },
  });

  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(2));
  expect(dispatchNativeAgentIntentMock.mock.calls[1]![0]).toMatchObject({
    prompt: "First prompt",
    requestId,
  });
  // Delivered now, so the follow-up becomes the draft.
  await waitFor(() => expect(composerText()).toBe("Typed meanwhile"));
  expect(draftFor(tabId)?.followUp).toBeUndefined();
  expect(draftFor(tabId)?.requestId).toBeUndefined();
});

test("the user can join a set-aside follow-up to the returned prompt", async () => {
  const answer = gateDispatch();
  const tabId = "composer-join";
  const { input } = await renderTab(tabId);
  await type(input, "First prompt");
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(dispatchNativeAgentIntentMock).toHaveBeenCalledTimes(1));
  await type(input, "and this");
  await act(async () => answer({ outcome: "rejected", error: "Not now" } as never));
  await screen.findByText("Not now");

  fireEvent.click(
    within(screen.getByTestId("composer-follow-up-notice")).getByRole("button", {
      name: "Add it to this message",
    }),
  );
  await waitFor(() => expect(draftFor(tabId)?.text).toBe("First prompt\n\nand this"));
  expect(composerText()).toContain("First prompt");
  expect(composerText()).toContain("and this");
  // A new prompt: the refused one's request id goes with the edit.
  expect(draftFor(tabId)?.requestId).toBeUndefined();
  expect(draftFor(tabId)?.followUp).toBeUndefined();
});

test("a queued message shows as a chip at once and hands over to the queue's row", async () => {
  projectionOptions = { phase: "running" };
  let store!: () => void;
  enqueuePromptQueueMessageMock.mockImplementationOnce(
    (_key, _env, message) =>
      new Promise((resolve) => {
        store = () => {
          projectionOptions = { ...projectionOptions, queue: [message] };
          resolve({});
        };
      }),
  );
  const tabId = "composer-queue-chip";
  const { input } = await renderTab(tabId);
  await type(input, "Queue me");
  fireEvent.keyDown(input, { key: "Enter" });

  await waitFor(() => expect(enqueuePromptQueueMessageMock).toHaveBeenCalledTimes(1));
  const chip = screen.getByTestId("compose-queue-item");
  expect(chip.textContent).toContain("Queue me");
  expect(chip.textContent).toContain("Adding to queue…");
  expect(composerText()).toBe("");
  expect(rowsWith("Queue me")).toBe(0);
  const queuedId = enqueuePromptQueueMessageMock.mock.calls[0]![2].id;

  await act(async () => store());
  await waitFor(() => expect(draftFor(tabId)).toBeUndefined());
  const rows = screen.getAllByTestId("compose-queue-item");
  expect(rows).toHaveLength(1);
  expect(rows[0]!.textContent).toContain("Queue me");
  expect(rows[0]!.textContent).not.toContain("Adding to queue…");
  expect(projectionOptions.queue?.[0]?.id).toBe(queuedId);
});

test("a message the queue refuses comes back to the composer", async () => {
  projectionOptions = { phase: "running" };
  let refuse!: () => void;
  enqueuePromptQueueMessageMock.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        refuse = () => reject(new Error("The queue is full"));
      }),
  );
  const tabId = "composer-queue-refused";
  const { input } = await renderTab(tabId);
  await type(input, "Queue me");
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(screen.getByTestId("compose-queue-item")).toBeTruthy());

  await act(async () => refuse());
  expect(await screen.findByText("The queue is full")).toBeTruthy();
  expect(screen.queryByTestId("compose-queue-item") === null).toBe(true);
  expect(composerText()).toBe("Queue me");
  expect(draftFor(tabId)?.text).toBe("Queue me");
});

test("an established conversation not yet read opens in the bottom layout with a skeleton", async () => {
  let read!: () => void;
  const snapshotReady = new Promise<void>((resolve) => {
    read = resolve;
  });
  sessionProjectionMock.mockImplementation(async (input) => {
    await snapshotReady;
    return projectionFor(input.agent);
  });
  renderInAppCommandScope(
    <VirtuosoMockContext.Provider value={{ viewportHeight: 600, itemHeight: 60 }}>
      <AgentNativeTab tabId="composer-established" data={identity("codex")} isActive />
    </VirtuosoMockContext.Provider>,
  );
  const skeleton = await screen.findByTestId("native-transcript-skeleton");
  expect(skeleton.getAttribute("role")).toBe("status");
  expect(skeleton.getAttribute("aria-label")).toBe("Loading conversation");
  expect(screen.getByTestId("compose-dock").className).not.toContain("top-1/2");
  expect(screen.queryByText(/No messages yet/) === null).toBe(true);

  await act(async () => read());
  await waitFor(() => expect(screen.getByText("Earlier answer")).toBeTruthy());
  expect(screen.queryByTestId("native-transcript-skeleton") === null).toBe(true);
  expect(screen.getByTestId("compose-dock").className).not.toContain("top-1/2");
});

test("a reader who had scrolled up is taken to the error a clicked failure asks for", async () => {
  const toLatest = spyOn(TranscriptScrollController.prototype, "navigateToLatest");
  try {
    const tabId = "composer-failed-turn";
    await renderTab(tabId);
    await waitFor(() => expect(screen.getByText("Earlier answer")).toBeTruthy());
    fireEvent.wheel(screen.getByTestId("virtuoso-scroller"), { deltaY: -20 });
    toLatest.mockClear();

    // Another tab's failure leaves the reader alone.
    act(() => requestErrorView(appCommandScope(), { environmentId: "env-1", tabId: "other" }));
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(toLatest).not.toHaveBeenCalledWith("smooth");

    act(() => requestErrorView(appCommandScope(), { environmentId: "env-1", tabId }));
    await waitFor(() => expect(toLatest).toHaveBeenCalledWith("smooth"));
    // The list was there to be scrolled.
    expect(toLatest.mock.results.at(-1)?.value).toBe(true);
    expect(appCommandStore(errorViewStore).getState().target).toBeNull();
  } finally {
    toLatest.mockRestore();
    appCommandStore(errorViewStore).setState({ target: null });
  }
});
