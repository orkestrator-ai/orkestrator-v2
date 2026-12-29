import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";

import { forwardRef, useEffect, useImperativeHandle, useRef as useReactRef } from "react";

import { paneLayoutStore } from "@/stores/paneLayoutStore";

import {
  claudeTmuxStore,
  createClaudeTmuxStateKey,
  type TmuxQueuedMessage,
} from "@/stores/claudeTmuxStore";

import { environmentStore } from "@/stores/environmentStore";

import { configStore } from "@/stores/configStore";

import { agentModelCatalogStore } from "@/stores/agentModelCatalogStore";

import { uiStore } from "@/stores/uiStore";

import { promptDraftStore } from "@/stores/promptDraftStore";

import { clearPersistedVirtuosoState } from "@/hooks/useVirtuosoScrollState";
import { resetTranscriptArtifactCapabilities } from "@/hooks/useTranscriptArtifactCapabilities";

import * as realTmuxClient from "@/lib/claude-tmux-client";

import * as realBackend from "@/lib/backend";

import type { ClaudeMessage as ClaudeMessageType, ClaudeModel } from "@/lib/claude-types";

import * as realInteractiveTerminal from "@/components/claude/ClaudeTmuxInteractiveTerminal";

import * as realFileMentionMenu from "@/components/chat/FileMentionMenu";

import * as realReactVirtuoso from "react-virtuoso";

import { ADDRESS_ALL_REVIEW_PROMPT } from "@orkestrator/protocol/git-workflow-prompts";

import { type AgentMailMessage } from "@orkestrator/protocol/agent-mail";
import { renderAgentMailCarrier } from "@orkestrator/protocol/agent-mail-carrier";

import { mockReadImage } from "../../mocks/clipboard";

import { restoreMatchMedia, setMobileViewport } from "../../mocks/match-media";

import type { ClaudeModelCatalogSnapshot, Environment, FileCandidate } from "@/types";

import { seedQueuedPrompt } from "@/stores/testing/queue-projection";

import {
  applyPromptQueueSnapshot,
  promptQueueKey,
  resetPromptQueueRevisions,
} from "@/lib/prompt-queue-persistence";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import { createTmuxPromptTransferBackend } from "../../mocks/tmux-prompt-transfer";
import { appCommandScope } from "@/lib/node-scope-slots";
import { errorViewStore, requestErrorView } from "@/lib/native-interaction-navigation";
import { useNoReactActOrTimerWarnings } from "@/test/react-warning-guard";

const realTmuxClientSnapshot = { ...realTmuxClient };

const realBackendSnapshot = { ...realBackend };

const realInteractiveTerminalSnapshot = { ...realInteractiveTerminal };

const realFileMentionMenuSnapshot = { ...realFileMentionMenu };

const realReactVirtuosoSnapshot = { ...realReactVirtuoso };

const VIRTUOSO_WINDOW_SIZE = 25;

let lastVirtuosoProps: Record<string, any> | null = null;

/** Renders of the Virtuoso stub, a direct child that re-renders with the tab root. */
const virtuosoRendered = mock(() => {});

let dateNowSpy: ReturnType<typeof spyOn> | undefined;

/** The tab's store key: tmux state is keyed by (environment, tab), never a bare tab id. */
const TMUX_STATE_KEY = createClaudeTmuxStateKey("env-1", "tab-1");

const virtuosoScrollToIndexMock = mock(() => {});

const virtuosoScrollToMock = mock((_location: { top?: number; behavior?: string }) => {});

const virtuosoGetStateMock = mock((callback: (snapshot: any) => void) => {
  callback({ ranges: [], scrollTop: 0 });
});

const getFileTreeMock = mock(async (_containerId: string): Promise<realBackend.FileNode[]> => []);

const getLocalFileTreeMock = mock(
  async (_worktreePath: string): Promise<realBackend.FileNode[]> => [],
);

const writeContainerFileMock = mock(async () => {});

const writeLocalFileMock = mock(async () => "/tmp/worktrees/env/.orkestrator/clipboard/test.png");

const renameEnvironmentFromPromptMock = mock(async () => {});

const openInBrowserMock = mock(async () => {});

const patchGlobalConfigMock = mock(async (global: any) => ({
  version: "1.0",
  global,
  repositories: {},
}));

const getClaudeModelCatalogMock = mock(
  async (environmentId: string, _forceRefresh?: boolean): Promise<ClaudeModelCatalogSnapshot> => ({
    environmentId,
    models: appCommandStore(agentModelCatalogStore).getState().claudeModels,
    source: "fallback",
    fetchedAt: "2026-07-25T12:00:00.000Z",
    stale: false,
  }),
);

const getComposeDraftMock = mock(async () => null);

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
    updatedAt: new Date(0).toISOString(),
  }),
);

const deleteComposeDraftMock = mock(async () => undefined);

const enqueuePromptQueueMessageMock = mock(
  async (queueKey: string, environmentId: string, message: { id: string }) =>
    promptQueueSnapshot(queueKey, environmentId, [
      ...appCommandStore(claudeTmuxStore)
        .getState()
        .getQueuedMessages(promptQueueSessionKey(queueKey)),
      message,
    ]),
);

const removePromptQueueMessageMock = mock(
  async (queueKey: string, environmentId: string, messageId: string) => {
    const current = appCommandStore(claudeTmuxStore)
      .getState()
      .getQueuedMessages(promptQueueSessionKey(queueKey));
    return {
      removed: current.find((message) => message.id === messageId) ?? null,
      queue: promptQueueSnapshot(
        queueKey,
        environmentId,
        current.filter((message) => message.id !== messageId),
      ),
    };
  },
);

const movePromptQueueMessageMock = mock(
  async (queueKey: string, environmentId: string, messageId: string, direction: "up" | "down") => {
    const messages = [
      ...appCommandStore(claudeTmuxStore)
        .getState()
        .getQueuedMessages(promptQueueSessionKey(queueKey)),
    ];
    const index = messages.findIndex((message) => message.id === messageId);
    const target = direction === "up" ? index - 1 : index + 1;
    if (index >= 0 && target >= 0 && target < messages.length) {
      [messages[index], messages[target]] = [messages[target]!, messages[index]!];
    }
    return promptQueueSnapshot(queueKey, environmentId, messages);
  },
);

let promptQueueRevision = 1;

const promptQueueSessionKey = (queueKey: string) => queueKey.slice(queueKey.indexOf("\u0000") + 1);

const promptQueueSnapshot = (
  queueKey: string,
  environmentId: string,
  messages: Array<{ id: string }>,
) => ({
  queueKey,
  environmentId,
  messages,
  updatedAt: "2026-01-01T00:00:00.000Z",
  revision: promptQueueRevision++,
});

// Editing a queued prompt and interrupting a turn run on the owning backend.
const transfers = createTmuxPromptTransferBackend({
  queue: (sessionKey) => appCommandStore(claudeTmuxStore).getState().getQueuedMessages(sessionKey),
  snapshot: (queueKey, environmentId, messages) =>
    promptQueueSnapshot(queueKey, environmentId, messages),
  interrupt: (tabId, environmentId) => interruptSessionMock(tabId, environmentId),
});

const retryPromptQueueDispatchMock = mock(async (queueKey: string) => {
  const sessionKey = promptQueueSessionKey(queueKey);
  return promptQueueSnapshot(
    queueKey,
    "env-1",
    appCommandStore(claudeTmuxStore).getState().getQueuedMessages(sessionKey),
  );
});

function publishTmuxQueueSnapshot(
  sessionKey: string,
  dispatchError?: {
    requestId: string;
    messageId: string;
    messageFingerprint: string;
    message: string;
    failedAt: string;
  },
): void {
  const store = appCommandStore(claudeTmuxStore).getState();
  const messages = store.getQueuedMessages(sessionKey);
  applyPromptQueueSnapshot<TmuxQueuedMessage>(
    {
      // Queue revisions and dispatch errors are cached per node scope.
      scope: appCommandScope(),
      agent: "claude-tmux",
      getQueues: () => appCommandStore(claudeTmuxStore).getState().messageQueue,
      setQueue: (key, nextMessages) => {
        const next = new Map(appCommandStore(claudeTmuxStore).getState().messageQueue);
        next.set(key, nextMessages);
        appCommandStore(claudeTmuxStore).setState({ messageQueue: next });
      },
      environmentIdFor: () => "env-1",
    },
    {
      queueKey: promptQueueKey("claude-tmux", sessionKey),
      environmentId: "env-1",
      messages,
      ...(dispatchError ? { dispatchError } : {}),
      updatedAt: "2026-08-04T10:00:00.000Z",
      revision: promptQueueRevision++,
    },
  );
}

// Status payloads carry only the fields each case exercises, plus the
// observation generation the backend stamps alongside a status.
type TmuxStatusFixture = Partial<realTmuxClient.TmuxStatus> & { observation_generation?: string };

const startSessionMock = mock(
  async (
    _tabId: string,
    _environmentId: string,
    _options?: Parameters<typeof realTmuxClient.startSession>[2],
  ): Promise<TmuxStatusFixture> => ({
    tab_id: "tab-1",
    environment_id: "env-1",
    session_id: "session-1",
    tmux_session: "orkestrator-env1-tab1",
    running: true,
    transcript_path: null,
    resumed: false,
    busy: false,
    permission_mode: "bypassPermissions",
    fast_mode: false,
  }),
);

const getStatusMock = mock(
  async (_tabId: string, _environmentId: string): Promise<TmuxStatusFixture | null> => null,
);

const getTranscriptMock = mock(
  async (_tabId: string, _environmentId: string): Promise<realTmuxClient.TranscriptLine[]> => [],
);

const getTranscriptPageMock = mock(
  async (
    tabId: string,
    environmentId: string,
    _before?: string,
  ): Promise<realTmuxClient.TranscriptPage> => ({
    lines: await getTranscriptMock(tabId, environmentId),
    earlierCursor: null,
  }),
);

const getPendingHooksMock = mock(
  async (_tabId: string, _environmentId: string): Promise<realTmuxClient.TmuxPendingHook[]> => [],
);

let subscribedHandler: ((event: realTmuxClient.TmuxEvent) => void) | null = null;

const subscribeMock = mock(async (handler: (event: realTmuxClient.TmuxEvent) => void) => {
  subscribedHandler = handler;
  return () => {
    subscribedHandler = null;
  };
});

const stopSessionMock = mock(async () => {});

const interruptSessionMock = mock(async (_tabId: string, _environmentId?: string) => {});

const capturePaneMock = mock(async (_tabId?: string, _environmentId?: string) => "");

const sendKeysMock = mock(async (_tabId: string, _keys: string[], _environmentId?: string) => {});

const answerSelectionPromptMock = mock(
  async (_tabId: string, _environmentId: string, _input: unknown) => {},
);

const replyHookMock = mock(
  async (
    _tabId: string,
    _eventKind: realTmuxClient.HookEventKind,
    _eventId: string,
    _response: unknown,
    _environmentId?: string,
  ) => {},
);

const holdHookMock = mock(
  async (
    _tabId: string,
    _eventKind: realTmuxClient.HookEventKind,
    _eventId: string,
    _held: boolean,
    _environmentId?: string,
  ): Promise<realTmuxClient.TmuxHookHoldOutcome> => ({ result: "settled" }),
);

const submitMock = mock(async (_tabId: string, _text: string, _environmentId?: string) => {});

const switchModelMock = mock(async (_tabId: string, _model: string, _environmentId?: string) => {});

const switchEffortMock = mock(
  async (_tabId: string, _effort: string, _environmentId?: string) => {},
);

const switchFastModeMock = mock(
  async (_tabId: string, _fastMode: boolean, _environmentId?: string) => {},
);

const switchPlanModeMock = mock(
  async (_tabId: string, planMode: boolean, _environmentId?: string): Promise<string> =>
    planMode ? "plan" : "bypassPermissions",
);

const answerPreToolUseMock = mock(
  async (
    _tabId: string,
    _eventId: string,
    _decision: "approve" | "block",
    _reason?: string,
    _environmentId?: string,
  ) => {},
);

const listPreviousSessionsMock = mock(async () => [
  {
    session_id: "resume-1",
    title: "Previous audit",
    last_activity_unix: Math.floor(Date.now() / 1000),
    message_count: 7,
  },
]);

const interactiveTerminalRenderMock = mock(
  ({
    tabId,
    isActive,
    className,
    containerId,
    worktreePath,
  }: {
    tabId: string;
    isActive: boolean;
    className?: string;
    containerId?: string | null;
    worktreePath?: string | null;
  }) => (
    <div
      data-testid="tmux-interactive-terminal"
      data-tab-id={tabId}
      data-active={String(isActive)}
      data-container-id={containerId ?? ""}
      data-worktree-path={worktreePath ?? ""}
      className={className}
    />
  ),
);

mock.module("@/lib/claude-tmux-client", () => ({
  ...realTmuxClientSnapshot,
  startSession: startSessionMock,
  getStatus: getStatusMock,
  // These fixtures answer the way a backend that predates paging does; the
  // client reads that array as a page with nothing before it.
  getTranscriptPage: (tabId: string, environmentId: string, before?: string) =>
    getTranscriptPageMock(tabId, environmentId, before),
  getPendingHooks: getPendingHooksMock,
  subscribe: subscribeMock,
  stopSession: stopSessionMock,
  interruptSession: (tabId: string, environmentId?: string) =>
    interruptSessionMock(tabId, environmentId),
  capturePane: (tabId: string, environmentId?: string) => capturePaneMock(tabId, environmentId),
  sendKeys: (tabId: string, keys: string[], environmentId?: string) =>
    sendKeysMock(tabId, keys, environmentId),
  answerSelectionPrompt: (tabId: string, environmentId: string, input: unknown) =>
    answerSelectionPromptMock(tabId, environmentId, input),
  switchModel: (tabId: string, model: string, environmentId?: string) =>
    switchModelMock(tabId, model, environmentId),
  switchEffort: (tabId: string, effort: string, environmentId?: string) =>
    switchEffortMock(tabId, effort, environmentId),
  switchFastMode: (tabId: string, fastMode: boolean, environmentId?: string) =>
    switchFastModeMock(tabId, fastMode, environmentId),
  switchPlanMode: (tabId: string, planMode: boolean, environmentId?: string) =>
    switchPlanModeMock(tabId, planMode, environmentId),
  replyHook: (
    tabId: string,
    eventKind: realTmuxClient.HookEventKind,
    eventId: string,
    response: unknown,
    environmentId?: string,
  ) => replyHookMock(tabId, eventKind, eventId, response, environmentId),
  holdHook: (
    tabId: string,
    eventKind: realTmuxClient.HookEventKind,
    eventId: string,
    held: boolean,
    environmentId?: string,
  ) => holdHookMock(tabId, eventKind, eventId, held, environmentId),
  submit: (tabId: string, text: string, environmentId?: string) =>
    submitMock(tabId, text, environmentId),
  answerPreToolUse: (
    tabId: string,
    eventId: string,
    decision: "approve" | "block",
    reason?: string,
    environmentId?: string,
  ) => answerPreToolUseMock(tabId, eventId, decision, reason, environmentId),
  listPreviousSessions: listPreviousSessionsMock,
}));

mock.module("@/components/claude/ClaudeTmuxInteractiveTerminal", () => ({
  ClaudeTmuxInteractiveTerminal: interactiveTerminalRenderMock,
}));

const tabActionOwner = { installationId: "installation-1", namespace: "namespace-1" };
const startReviewedPromptMock = mock(async (input: { tabId: string }) => ({
  ...tabActionOwner,
  operation: {
    operationId: "operation-1",
    revision: 2,
    stage: "submitted",
    state: "succeeded",
    actions: [],
    tabId: input.tabId,
  },
}));
const getTabActionMock = mock(async () => ({ ...tabActionOwner, operation: null }));

mock.module("@/lib/backend", () => ({
  tabActions: () => ({
    get_tab_action: getTabActionMock,
    start_reviewed_prompt: startReviewedPromptMock,
  }),
  enqueuePromptQueueMessage: enqueuePromptQueueMessageMock,
  removePromptQueueMessage: removePromptQueueMessageMock,
  movePromptQueueMessage: movePromptQueueMessageMock,
  retryPromptQueueDispatch: retryPromptQueueDispatchMock,
  getFileTree: getFileTreeMock,
  getLocalFileTree: getLocalFileTreeMock,
  writeContainerFile: writeContainerFileMock,
  writeLocalFile: writeLocalFileMock,
  renameEnvironmentFromPrompt: renameEnvironmentFromPromptMock,
  openInBrowser: openInBrowserMock,
  patchGlobalConfig: patchGlobalConfigMock,
  getClaudeModelCatalog: getClaudeModelCatalogMock,
  getComposeDraft: async (draftKey: string) =>
    (await transfers.getComposeDraft(draftKey)) ??
    (getComposeDraftMock as (key: string) => Promise<unknown>)(draftKey),
  getPromptTransfer: transfers.getPromptTransfer,
  startPromptTransfer: transfers.startPromptTransfer,
  getPromptQueue: transfers.getPromptQueue,
  saveComposeDraft: saveComposeDraftMock,
  deleteComposeDraft: deleteComposeDraftMock,
}));

mock.module("@/components/chat/FileMentionMenu", () => ({
  FileMentionMenu: ({ files }: { files: FileCandidate[] }) => (
    <div>
      {files.map((file) => (
        <div key={file.relativePath}>{file.filename}</div>
      ))}
    </div>
  ),
}));

mock.module("react-virtuoso", () => ({
  ...realReactVirtuosoSnapshot,
  Virtuoso: forwardRef<any, any>((props, ref) => {
    virtuosoRendered();
    useEffect(() => {
      lastVirtuosoProps = props;
    }, [props]);
    const scrollerRef = useReactRef<HTMLDivElement>(null);

    useImperativeHandle(
      ref,
      () => ({
        scrollToIndex: virtuosoScrollToIndexMock,
        scrollTo: virtuosoScrollToMock,
        getState: virtuosoGetStateMock,
      }),
      [],
    );

    // Destructured so the effect depends on the two callbacks rather than the
    // whole props object, which is a new identity on every render.
    const { scrollerRef: reportScrollerRef, atBottomStateChange } = props;
    useEffect(() => {
      reportScrollerRef?.(scrollerRef.current);
      atBottomStateChange?.(true);
      return () => reportScrollerRef?.(null);
    }, [reportScrollerRef, atBottomStateChange, scrollerRef]);

    const data = props.data ?? [];
    const offset = Math.max(0, data.length - VIRTUOSO_WINDOW_SIZE);
    const visibleData = data.slice(offset);
    const Footer = props.components?.Footer;
    const Header = props.components?.Header;
    const EmptyPlaceholder = props.components?.EmptyPlaceholder;

    return (
      <div data-testid="virtuoso-mock" ref={scrollerRef}>
        {Header ? <Header context={props.context} /> : null}
        {data.length === 0 && EmptyPlaceholder ? (
          <EmptyPlaceholder context={props.context} />
        ) : (
          visibleData.map((item: any, localIndex: number) => {
            const index = offset + localIndex;
            return (
              <div key={props.computeItemKey?.((props.firstItemIndex ?? 0) + index, item) ?? index}>
                {props.itemContent((props.firstItemIndex ?? 0) + index, item)}
              </div>
            );
          })
        )}
        {Footer ? <Footer context={props.context} /> : null}
      </div>
    );
  }),
}));

const { ClaudeTmuxChatTab } = await import("@/components/claude/ClaudeTmuxChatTab");

const { parseTmuxAgentObservation } = await import("@orkestrator/protocol/tmux-observation");

if (typeof globalThis.ImageData === "undefined") {
  (globalThis as Record<string, unknown>).ImageData = class ImageData {
    data: Uint8ClampedArray;
    width: number;
    height: number;

    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;

const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;

const originalActiveElementDescriptor = Object.getOwnPropertyDescriptor(
  Document.prototype,
  "activeElement",
);

const putImageDataMock = mock(() => {});

function mockRunningTmuxStatus(pane = "") {
  getStatusMock.mockImplementation(async () => ({
    tab_id: "tab-1",
    environment_id: "env-1",
    session_id: "session-existing",
    tmux_session: "orkestrator-env1-tab1",
    running: true,
    transcript_path: "/tmp/session-existing.jsonl",
    resumed: false,
    busy: false,
    permission_mode: "bypassPermissions",
    fast_mode: false,
    observation_generation: "generation-1",
    observation: generatedObservation(pane, 1),
  }));
}

function generatedObservation(pane: string, revision: number) {
  return {
    ...parseTmuxAgentObservation(pane, revision, "2026-08-04T12:00:00.000Z"),
    generation: "generation-1",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function adoptMockedPaneObservation(revision = 1) {
  const pane = await capturePaneMock();
  appCommandStore(claudeTmuxStore)
    .getState()
    .setObservation(TMUX_STATE_KEY, generatedObservation(pane, revision));
}

function expectSelectionAnswer(optionIndex: number) {
  expect(answerSelectionPromptMock).toHaveBeenCalledWith("tab-1", "env-1", {
    expectedGeneration: "generation-1",
    expectedRevision: 1,
    expectedPromptFingerprint: expect.any(String),
    optionIndex,
  });
}

function seedPane(
  initialPrompt?: string,
  initialAgentModel?: string,
  initialReasoningEffort?: string,
) {
  appCommandStore(paneLayoutStore).setState({
    environments: new Map([
      [
        "env-1",
        {
          root: {
            kind: "leaf",
            id: "default",
            activeTabId: "tab-1",
            tabs: [
              {
                id: "tab-1",
                type: "claude-tmux",
                initialPrompt,
                initialAgentModel,
                initialReasoningEffort,
                claudeTmuxData: { environmentId: "env-1" },
              },
            ],
          },
          activePaneId: "default",
          containerId: "container-1",
        },
      ],
    ]),
    activeEnvironmentId: "env-1",
  });
}

function seedEnvironment(overrides: Partial<Environment> = {}) {
  appCommandStore(environmentStore).setState({
    environments: [
      {
        id: "env-1",
        projectId: "project-1",
        name: "20260528-123456",
        branch: "20260528-123456",
        containerId: "container-1",
        status: "running",
        prUrl: null,
        prState: null,
        hasMergeConflicts: null,
        createdAt: "2026-05-28T12:34:56.000Z",
        networkAccessMode: "full",
        order: 0,
        environmentType: "containerized",
        ...overrides,
      },
    ],
  });
}

// Even a null status completes hydration asynchronously after the initial render.
async function renderHydratedTab() {
  await act(async () => {
    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );
  });
}

describe("ClaudeTmuxChatTab", () => {
  afterEach(() => {
    cleanup();
    // The command scope outlives the tab. A retry timestamp from one test's
    // clock can be years ahead of the next test's Date.now().
    resetTranscriptArtifactCapabilities();
    dateNowSpy?.mockRestore();
    dateNowSpy = undefined;
    resetPromptQueueRevisions();
  });
  useNoReactActOrTimerWarnings();

  afterAll(() => {
    mock.module("@/lib/claude-tmux-client", () => realTmuxClientSnapshot);
    mock.module("@/lib/backend", () => realBackendSnapshot);
    mock.module(
      "@/components/claude/ClaudeTmuxInteractiveTerminal",
      () => realInteractiveTerminalSnapshot,
    );
    mock.module("@/components/chat/FileMentionMenu", () => realFileMentionMenuSnapshot);
    mock.module("react-virtuoso", () => realReactVirtuosoSnapshot);
    restoreMatchMedia();
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
    delete (document as { activeElement?: Element }).activeElement;
    if (originalActiveElementDescriptor) {
      Object.defineProperty(Document.prototype, "activeElement", originalActiveElementDescriptor);
    }
  });

  beforeEach(() => {
    setMobileViewport(false);
    resetPromptQueueRevisions();
    startReviewedPromptMock.mockClear();
    getTabActionMock.mockClear();
    transfers.reset();
    getFileTreeMock.mockReset();
    getFileTreeMock.mockResolvedValue([]);
    getLocalFileTreeMock.mockReset();
    getLocalFileTreeMock.mockResolvedValue([]);
    delete (document as { activeElement?: Element }).activeElement;
    if (originalActiveElementDescriptor) {
      Object.defineProperty(Document.prototype, "activeElement", originalActiveElementDescriptor);
    }
    writeContainerFileMock.mockReset();
    writeContainerFileMock.mockImplementation(async () => {});
    writeLocalFileMock.mockReset();
    writeLocalFileMock.mockImplementation(
      async () => "/tmp/worktrees/env/.orkestrator/clipboard/test.png",
    );
    mockReadImage.mockReset();
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    putImageDataMock.mockReset();
    HTMLCanvasElement.prototype.getContext = (() => ({
      putImageData: putImageDataMock,
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = (() =>
      "data:image/png;base64,QUJD") as typeof HTMLCanvasElement.prototype.toDataURL;
    renameEnvironmentFromPromptMock.mockReset();
    renameEnvironmentFromPromptMock.mockImplementation(async () => {});
    openInBrowserMock.mockReset();
    openInBrowserMock.mockImplementation(async () => {});
    patchGlobalConfigMock.mockReset();
    patchGlobalConfigMock.mockImplementation(async (global: any) => ({
      version: "1.0",
      global,
      repositories: {},
    }));
    getClaudeModelCatalogMock.mockReset();
    getClaudeModelCatalogMock.mockImplementation(async (environmentId: string) => ({
      environmentId,
      models: appCommandStore(agentModelCatalogStore).getState().claudeModels,
      source: "fallback" as const,
      fetchedAt: "2026-07-25T12:00:00.000Z",
      stale: false,
    }));
    getComposeDraftMock.mockReset();
    getComposeDraftMock.mockImplementation(async () => null);
    saveComposeDraftMock.mockReset();
    saveComposeDraftMock.mockImplementation(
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
        updatedAt: new Date(0).toISOString(),
      }),
    );
    deleteComposeDraftMock.mockReset();
    deleteComposeDraftMock.mockImplementation(async () => undefined);
    enqueuePromptQueueMessageMock.mockReset();
    enqueuePromptQueueMessageMock.mockImplementation(
      async (queueKey: string, environmentId: string, message: { id: string }) =>
        promptQueueSnapshot(queueKey, environmentId, [
          ...appCommandStore(claudeTmuxStore)
            .getState()
            .getQueuedMessages(promptQueueSessionKey(queueKey)),
          message,
        ]),
    );
    removePromptQueueMessageMock.mockReset();
    removePromptQueueMessageMock.mockImplementation(
      async (queueKey: string, environmentId: string, messageId: string) => {
        const current = appCommandStore(claudeTmuxStore)
          .getState()
          .getQueuedMessages(promptQueueSessionKey(queueKey));
        return {
          removed: current.find((message) => message.id === messageId) ?? null,
          queue: promptQueueSnapshot(
            queueKey,
            environmentId,
            current.filter((message) => message.id !== messageId),
          ),
        };
      },
    );
    movePromptQueueMessageMock.mockReset();
    movePromptQueueMessageMock.mockImplementation(
      async (
        queueKey: string,
        environmentId: string,
        messageId: string,
        direction: "up" | "down",
      ) => {
        const messages = [
          ...appCommandStore(claudeTmuxStore)
            .getState()
            .getQueuedMessages(promptQueueSessionKey(queueKey)),
        ];
        const index = messages.findIndex((message) => message.id === messageId);
        const target = direction === "up" ? index - 1 : index + 1;
        if (index >= 0 && target >= 0 && target < messages.length) {
          [messages[index], messages[target]] = [messages[target]!, messages[index]!];
        }
        return promptQueueSnapshot(queueKey, environmentId, messages);
      },
    );
    retryPromptQueueDispatchMock.mockReset();
    retryPromptQueueDispatchMock.mockImplementation(async (queueKey: string) => {
      const sessionKey = promptQueueSessionKey(queueKey);
      return promptQueueSnapshot(
        queueKey,
        "env-1",
        appCommandStore(claudeTmuxStore).getState().getQueuedMessages(sessionKey),
      );
    });
    startSessionMock.mockClear();
    getStatusMock.mockClear();
    getStatusMock.mockImplementation(async () => null);
    getTranscriptMock.mockClear();
    getTranscriptMock.mockImplementation(async () => []);
    getPendingHooksMock.mockClear();
    getPendingHooksMock.mockImplementation(async () => []);
    subscribedHandler = null;
    lastVirtuosoProps = null;
    virtuosoScrollToIndexMock.mockClear();
    virtuosoScrollToMock.mockClear();
    virtuosoGetStateMock.mockClear();
    virtuosoGetStateMock.mockImplementation((callback: (snapshot: any) => void) => {
      callback({ ranges: [], scrollTop: 0 });
    });
    subscribeMock.mockClear();
    stopSessionMock.mockClear();
    interruptSessionMock.mockClear();
    capturePaneMock.mockClear();
    sendKeysMock.mockClear();
    answerSelectionPromptMock.mockClear();
    replyHookMock.mockClear();
    holdHookMock.mockClear();
    submitMock.mockClear();
    switchModelMock.mockClear();
    switchEffortMock.mockClear();
    switchFastModeMock.mockClear();
    switchPlanModeMock.mockClear();
    answerPreToolUseMock.mockClear();
    listPreviousSessionsMock.mockClear();
    interactiveTerminalRenderMock.mockClear();
    capturePaneMock.mockImplementation(async () => "");
    submitMock.mockImplementation(async () => {});
    switchModelMock.mockImplementation(async () => {});
    switchEffortMock.mockImplementation(async () => {});
    switchFastModeMock.mockImplementation(async () => {});
    switchPlanModeMock.mockImplementation(
      async (_tabId: string, planMode: boolean, _environmentId?: string) =>
        planMode ? "plan" : "bypassPermissions",
    );
    listPreviousSessionsMock.mockImplementation(async () => [
      {
        session_id: "resume-1",
        title: "Previous audit",
        last_activity_unix: Math.floor(Date.now() / 1000),
        message_count: 7,
      },
    ]);
    appCommandStore(claudeTmuxStore).setState({
      tabs: new Map(),
      attachments: new Map(),
      draftText: new Map(),
      draftMentions: new Map(),
      messageQueue: new Map(),
      effortLevels: new Map(),
    });
    appCommandStore(promptDraftStore).getState().reset();
    // The tmux tab prefers the live SDK model list shared via the claude
    // store; keep it empty by default so tests exercise the fallback list.
    appCommandStore(agentModelCatalogStore).setState({
      claudeModels: [],
      claudeModelCatalogs: new Map(),
    });
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: { platforms: { claude: { model: "claude-sonnet-4-6" } } },
        },
        repositories: {},
      },
    }));
    clearPersistedVirtuosoState("claude-tmux-tab-1");
    clearPersistedVirtuosoState("claude-tmux-env:env-1:tab:tab-1");
    appCommandStore(environmentStore).setState({
      environments: [],
      isLoading: false,
      error: null,
      deletingEnvironments: new Set(),
    });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });
    seedPane("Run the audit");
  });

  test("jumps to the bottom when reactivated after an environment switch", async () => {
    const { rerender } = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    const scroller = await screen.findByTestId("virtuoso-mock");
    act(() => {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -20 }));
    });

    const callsBeforeSwitch = virtuosoScrollToIndexMock.mock.calls.length;
    const scrollToCallsBeforeSwitch = virtuosoScrollToMock.mock.calls.length;
    act(() => {
      appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-2" });
    });
    rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive={false}
      />,
    );
    act(() => {
      appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-1" });
    });
    rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    // The index jump is immediate; the scroll into the footer follows on the
    // controller's next animation frame, which a loaded host can deliver after
    // the first check passes. Wait for both writes of this reactivation.
    await waitFor(() => {
      expect(virtuosoScrollToIndexMock.mock.calls.length).toBeGreaterThan(callsBeforeSwitch);
      expect(virtuosoScrollToMock.mock.calls.length).toBeGreaterThan(scrollToCallsBeforeSwitch);
      expect(virtuosoScrollToMock.mock.calls.at(-1)).toEqual([
        { top: 10_000_000, behavior: "auto" },
      ]);
    });
  });

  test("scrolls a reader who had scrolled up to the error a clicked failure asks for", async () => {
    getTranscriptMock.mockImplementation(async () => [
      {
        type: "user",
        uuid: "prompt",
        timestamp: "2026-11-05T10:00:00.000Z",
        message: { role: "user", content: "Run the audit now" },
      },
    ]);
    mockRunningTmuxStatus();
    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );
    await screen.findByText("Run the audit now");
    act(() => {
      screen
        .getByTestId("virtuoso-mock")
        .dispatchEvent(new WheelEvent("wheel", { deltaY: -20, bubbles: true }));
    });
    virtuosoScrollToIndexMock.mockClear();

    act(() => requestErrorView(appCommandScope(), { environmentId: "env-1", tabId: "tab-1" }));

    await waitFor(() =>
      expect(virtuosoScrollToIndexMock).toHaveBeenCalledWith(
        expect.objectContaining({ index: "LAST" }),
      ),
    );
    expect(appCommandStore(errorViewStore).getState().target).toBeNull();
  });

  test("never starts a session from a tab's opening prompt; the backend owns it", async () => {
    // A tab that still carries an opening prompt in its layout (an older
    // window, or one published before the backend consumed it) must not
    // submit it. start_tab_launch owns opening prompts.
    seedPane("Run the audit");
    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    // The start screen appears only once hydration has answered, which is
    // exactly where the old renderer auto-start fired.
    expect(await screen.findByRole("button", { name: "Start fresh" })).toBeTruthy();
    expect(startSessionMock).not.toHaveBeenCalled();

    act(() => {
      subscribedHandler?.({
        kind: "started",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        resumed: false,
        fast_mode: false,
      });
      subscribedHandler?.({
        kind: "initial-prompt-sent",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
      });
    });

    await waitFor(() => {
      expect(appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).busy).toBe(true);
    });
    expect(startSessionMock).not.toHaveBeenCalled();
  });

  test("does not set busy when the backend emits a warning instead of initial-prompt-sent", async () => {
    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByRole("button", { name: "Start fresh" })).toBeTruthy();
    act(() => {
      subscribedHandler?.({
        kind: "started",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        resumed: false,
        fast_mode: false,
      });
      subscribedHandler?.({
        kind: "warning",
        tab_id: "tab-1",
        environment_id: "env-1",
        message: "Failed to send initial prompt: tmux session stopped",
      });
    });

    // Busy must remain false — the warning path must not flip the spinner on.
    expect(appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).busy).toBe(false);
  });

  test("shows Start fresh without relaunching when a backend-launched session stops", async () => {
    seedPane("Run the audit");
    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByRole("button", { name: "Start fresh" })).toBeTruthy();
    act(() => {
      subscribedHandler?.({
        kind: "started",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        resumed: false,
        fast_mode: false,
      });
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Start fresh" }) === null).toBe(true),
    );
    act(() => {
      subscribedHandler?.({
        kind: "stopped",
        tab_id: "tab-1",
        environment_id: "env-1",
      });
    });

    expect(await screen.findByRole("button", { name: "Start fresh" })).toBeTruthy();
    expect(startSessionMock).not.toHaveBeenCalled();
  });

  test("Start fresh starts without an opening prompt", async () => {
    seedPane("Run the audit");
    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Start fresh" }));
    await waitFor(() => expect(startSessionMock).toHaveBeenCalledTimes(1));
    expect(startSessionMock.mock.calls[0]?.[2]).not.toHaveProperty("initialPrompt");
    expect(startSessionMock.mock.calls[0]?.[2]).toMatchObject({ resumeSessionId: undefined });
  });

  test("surfaces session start failures and allows a fresh retry", async () => {
    seedPane();
    startSessionMock.mockImplementationOnce(async () => {
      throw new Error("failed to launch tmux");
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Start fresh" }));
    expect(await screen.findByText("Error: failed to launch tmux")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Start fresh" }));
    await waitFor(() => expect(startSessionMock).toHaveBeenCalledTimes(2));
  });

  test("surfaces event subscription failures", async () => {
    seedPane();
    subscribeMock.mockImplementationOnce(async () => {
      throw new Error("event stream unavailable");
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByText("Error: event stream unavailable")).toBeTruthy();
  });

  test("cleans up an event subscription that resolves after unmount", async () => {
    let resolveSubscribe!: (unlisten: () => void) => void;
    const unlisten = mock(() => {
      subscribedHandler = null;
    });
    subscribeMock.mockImplementationOnce(async (handler) => {
      subscribedHandler = handler;
      return await new Promise<() => void>((resolve) => {
        resolveSubscribe = resolve;
      });
    });

    const { unmount } = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => expect(subscribeMock).toHaveBeenCalledTimes(1));
    unmount();

    await act(async () => {
      resolveSubscribe(unlisten);
      await Promise.resolve();
    });

    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  test("does not poll or expose raw pane text in native chat mode", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => expect(subscribeMock).toHaveBeenCalledTimes(1));
    expect(capturePaneMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Show TUI" }) === null).toBe(true);
  });

  test("shows elapsed thinking status only while the session is busy and running", async () => {
    const stateKey = createClaudeTmuxStateKey("env-1", "tab-1");
    const busyStartedAt = 1_000_000;
    dateNowSpy = spyOn(Date, "now").mockReturnValue(busyStartedAt);
    appCommandStore(claudeTmuxStore).getState().setBusy(stateKey, true, busyStartedAt);
    dateNowSpy.mockReturnValue(busyStartedAt + 65_000);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(screen.queryByRole("status") === null).toBe(true);

    act(() => {
      appCommandStore(claudeTmuxStore).getState().setRunning(stateKey, true, {
        environmentId: "env-1",
        sessionId: "session-1",
      });
    });

    const indicator = await screen.findByRole("status");
    expect(indicator.textContent).toBe("Claude is thinking...");
    expect(screen.getByText("1m 5s")).toBeTruthy();

    act(() => {
      appCommandStore(claudeTmuxStore).getState().setBusy(stateKey, false);
    });

    await waitFor(() => expect(screen.queryByRole("status") === null).toBe(true));
  });

  test("ticks the elapsed text without re-rendering the tab root while busy", async () => {
    const stateKey = createClaudeTmuxStateKey("env-1", "tab-1");
    const busyStartedAt = 1_000_000;
    let now = busyStartedAt + 65_000;
    dateNowSpy = spyOn(Date, "now").mockImplementation(() => now);
    // The elapsed clock's one-second interval is captured so each tick runs on
    // demand; intervals at any other period stay real.
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const secondTicks = new Map<object, () => void>();
    const setIntervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((
      callback: () => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (delay !== 1000) return realSetInterval(callback, delay, ...args);
      const handle = {};
      secondTicks.set(handle, callback);
      return handle;
    }) as typeof setInterval);
    const clearIntervalSpy = spyOn(globalThis, "clearInterval").mockImplementation(((
      handle?: ReturnType<typeof setInterval>,
    ) => {
      if (!secondTicks.delete(handle as unknown as object)) realClearInterval(handle);
    }) as typeof clearInterval);
    try {
      appCommandStore(claudeTmuxStore).getState().setBusy(stateKey, true, busyStartedAt);
      appCommandStore(claudeTmuxStore).getState().setRunning(stateKey, true, {
        environmentId: "env-1",
        sessionId: "session-1",
      });

      renderInAppCommandScope(
        <ClaudeTmuxChatTab
          tabId="tab-1"
          data={{ environmentId: "env-1", containerId: "container-1" }}
          isActive
        />,
      );
      expect((await screen.findByRole("status")).textContent).toBe("Claude is thinking...");
      expect(screen.getByText("1m 5s")).toBeTruthy();
      // Let mount-time hydration and subscriptions settle before counting.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      // Exactly one one-second interval, the elapsed clock, is armed.
      expect(secondTicks.size).toBe(1);

      // One-second ticks over a controlled clock: the tick re-reads `Date.now`,
      // so each shown value is exact.
      const before = virtuosoRendered.mock.calls.length;
      for (const expected of ["1m 6s", "1m 7s"]) {
        now += 1000;
        await act(async () => {
          for (const tick of secondTicks.values()) tick();
        });
        expect(screen.getByText(expected)).toBeTruthy();
      }
      expect(virtuosoRendered.mock.calls.length - before).toBe(0);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  test("hides the thinking status when the backend reports the session stopped", async () => {
    const stateKey = createClaudeTmuxStateKey("env-1", "tab-1");
    appCommandStore(claudeTmuxStore).getState().setRunning(stateKey, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    appCommandStore(claudeTmuxStore).getState().setBusy(stateKey, true);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect((await screen.findByRole("status")).textContent).toBe("Claude is thinking...");
    await waitFor(() => expect(subscribedHandler).not.toBeNull());

    act(() => {
      subscribedHandler?.({
        kind: "stopped",
        tab_id: "tab-1",
        environment_id: "env-1",
      });
    });

    await waitFor(() => expect(screen.queryByRole("status") === null).toBe(true));
    expect(appCommandStore(claudeTmuxStore).getState().getTab(stateKey)).toMatchObject({
      running: false,
      busy: false,
    });
  });

  test("captures transcript search only for the focused native chat", async () => {
    mockRunningTmuxStatus();
    const view = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        ownsGlobalShortcuts
      />,
    );

    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: /terminal/i }) as HTMLButtonElement).disabled,
      ).toBe(false);
    });

    fireEvent.keyDown(document, {
      key: "f",
      code: "KeyF",
      metaKey: true,
    });
    expect(screen.getByRole("search", { name: "Find in agent chat" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("search", { name: "Find in agent chat" }) === null).toBe(true);

    view.rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        ownsGlobalShortcuts={false}
      />,
    );
    fireEvent.keyDown(document, {
      key: "f",
      code: "KeyF",
      metaKey: true,
    });
    expect(screen.queryByRole("search", { name: "Find in agent chat" }) === null).toBe(true);

    view.rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive={false}
      />,
    );
    fireEvent.keyDown(document, {
      key: "f",
      code: "KeyF",
      metaKey: true,
    });
    expect(screen.queryByRole("search", { name: "Find in agent chat" }) === null).toBe(true);

    view.rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        ownsGlobalShortcuts
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /terminal/i }));
    expect(screen.getByTestId("tmux-interactive-terminal")).toBeTruthy();
    fireEvent.keyDown(document, {
      key: "f",
      code: "KeyF",
      metaKey: true,
    });
    expect(screen.queryByRole("search", { name: "Find in agent chat" }) === null).toBe(true);
  });

  test("a focused tmux draft holds mail in a visible pane, with or without shortcut ownership", async () => {
    mockRunningTmuxStatus();
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    const tab = (isActive: boolean, ownsGlobalShortcuts?: boolean) => (
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive={isActive}
        ownsGlobalShortcuts={ownsGlobalShortcuts}
      />
    );
    const view = renderInAppCommandScope(tab(true, false));
    const focus = spyOn(document, "hasFocus").mockReturnValue(true);
    const invoke = spyOn(view.client, "invokeRaw");
    const reports = () =>
      invoke.mock.calls
        .filter(([command]) => command === "report_mail_draft_focus")
        .map(([, args]) => args?.draftKey);
    const key = `claude-tmux:env-1:${encodeURIComponent(TMUX_STATE_KEY)}`;
    try {
      const textarea = (await screen.findByPlaceholderText(/@ to mention/)) as HTMLTextAreaElement;
      act(() => textarea.focus());
      // An empty or whitespace-only composer holds nothing.
      fireEvent.change(textarea, { target: { value: "   " } });
      expect(reports()).toEqual([]);
      // The other pane owns shortcuts; this one was reached by keyboard.
      fireEvent.change(textarea, { target: { value: "still typing" } });
      await waitFor(() => expect(reports()).toEqual([key]));
      // Laid out off screen, or behind another tab, releases it.
      view.rerender(tab(false));
      await waitFor(() => expect(reports()).toEqual([key, null]));
      expect(textarea.value).toBe("still typing");
      view.rerender(tab(true, true));
      act(() => textarea.focus());
      await waitFor(() => expect(reports()).toEqual([key, null, key]));
    } finally {
      invoke.mockRestore();
      focus.mockRestore();
    }
  });

  test("surfaces Claude tmux agent tokens in native rows", async () => {
    getTranscriptMock.mockImplementation(async () => [
      {
        type: "assistant",
        uuid: "assistant-agent-1",
        timestamp: "2026-06-25T18:20:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "agent-1",
              name: "Agent",
              input: {
                description: "Review API-client source modules group 1",
                subagent_type: "Explore",
                prompt: "Read the API client modules and report issues.",
              },
            },
          ],
        },
      },
    ]);
    const pane = `
Running 1 Explore agent...
└ Review API-client source modules group 1 · 8 tool uses · 20.4k tokens
`;
    mockRunningTmuxStatus(pane);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByText("20.4k tokens")).toBeTruthy();
    expect(screen.queryByText("8 tool uses") === null).toBe(true);
    expect(screen.queryByText("0 updates") === null).toBe(true);
  });

  describe("delivered mail", () => {
    function mailCarrier(id: string, subject: string): string {
      return renderAgentMailCarrier({
        version: 1,
        id,
        threadId: id,
        requestId: `request-${id}`,
        createdAt: "2026-11-05T10:00:00.000Z",
        from: {
          kind: "tab",
          projectId: "project-1",
          environmentId: "env-2",
          tabId: "startup-agent",
          incarnationId: "incarnation-1",
          agent: "codex",
          title: "Codex 1",
        },
        toEnvironmentId: "env-1",
        toTabId: "tab-1",
        toIncarnationId: "incarnation-2",
        subject,
        body: `The body of ${subject}`,
        bodyBytes: 20,
        trust: "same-project",
        injectDepth: 0,
        threadDepth: 0,
        placement: "injected",
        revision: 1,
      } satisfies AgentMailMessage);
    }

    const userLine = (
      uuid: string,
      content: NonNullable<realTmuxClient.TranscriptLine["message"]>["content"],
    ): realTmuxClient.TranscriptLine => ({
      type: "user",
      uuid,
      timestamp: "2026-11-05T10:00:00.000Z",
      message: { role: "user", content },
    });

    const renderedRows = () =>
      lastVirtuosoProps?.data.map((message: any) => [message.id, message.role]);

    const renderTab = () =>
      renderInAppCommandScope(
        <ClaudeTmuxChatTab
          tabId="tab-1"
          data={{ environmentId: "env-1", containerId: "container-1" }}
          isActive
        />,
      );

    test("draws a stored delivery as tiles, whichever way the row holds its text", async () => {
      const unreadable =
        '<orkestrator-peer-message version="1">\n<orkestrator-peer-payload-json>\n{not json}\n' +
        "</orkestrator-peer-payload-json>\n</orkestrator-peer-message>";
      getTranscriptMock.mockImplementation(async () => [
        userLine("typed", "An ordinary prompt"),
        userLine("batch", `${mailCarrier("a", "First")}\n\n${mailCarrier("b", "Second")}`),
        // tmux pastes each line feed as a carriage return.
        userLine("blocks", [
          { type: "text", text: mailCarrier("c", "Third").replaceAll("\n", "\r") },
        ]),
        userLine("broken", unreadable),
      ]);
      mockRunningTmuxStatus();

      const view = renderTab();

      expect(await screen.findByText("First")).toBeTruthy();
      expect(screen.getByText("Second")).toBeTruthy();
      expect(screen.getByText("Third")).toBeTruthy();
      expect(renderedRows()).toEqual([
        ["typed", "user"],
        ["peer-mail-a", "system"],
        ["peer-mail-b", "system"],
        ["peer-mail-c", "system"],
        ["system-peer-mail-unreadable:broken:0", "system"],
      ]);
      expect(view.container.querySelectorAll("[data-mail-tile]")).toHaveLength(3);
      expect(screen.getByText(/could not be read for display here/)).toBeTruthy();
      expect(view.container.textContent).not.toContain("orkestrator-peer");
    });

    test("draws mail that arrives live, then again from the transcript after a remount", async () => {
      getTranscriptMock.mockImplementation(async () => []);
      mockRunningTmuxStatus();
      const view = renderTab();
      await waitFor(() => expect(subscribedHandler).not.toBeNull());

      const delivery = userLine("delivered", mailCarrier("live", "Arrived live"));
      act(() => {
        subscribedHandler?.({
          kind: "transcript-line",
          tab_id: "tab-1",
          environment_id: "env-1",
          session_id: "session-existing",
          line: delivery,
        });
      });
      expect(await screen.findByText("Arrived live")).toBeTruthy();

      // Switching away unmounts the tab; the row is all that comes back.
      view.unmount();
      getTranscriptMock.mockImplementation(async () => [delivery]);
      appCommandStore(claudeTmuxStore).setState({ tabs: new Map() });
      renderTab();

      expect(await screen.findByText("Arrived live")).toBeTruthy();
      expect(renderedRows()).toEqual([["peer-mail-live", "system"]]);
    });
  });

  test("keeps successful background launches active while they remain in the tmux roster", async () => {
    getTranscriptMock.mockImplementation(async () => [
      {
        type: "assistant",
        uuid: "assistant-agent-1",
        timestamp: "2026-06-25T18:20:00.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "agent-1",
              name: "Agent",
              input: {
                description: "Review db-api test correctness",
                subagent_type: "Explore",
                prompt: "Read the db-api tests and report issues.",
              },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "agent-result-1",
        timestamp: "2026-06-25T18:21:06.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "agent-1",
              content: "done",
            },
          ],
        },
      },
    ]);
    const pane = `
● main
○ Explore  Review db-api test correctness                 1m 6s · ↓ 45.7k tokens
`;
    mockRunningTmuxStatus(pane);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByText("45.7k tokens")).toBeTruthy();
    expect(screen.getByText("Active")).toBeTruthy();
    expect(screen.queryByText("0 tools") === null).toBe(true);
    expect(screen.queryByText("0 updates") === null).toBe(true);
  });

  test("forwards the worktree path to the interactive terminal for local environments", async () => {
    getStatusMock.mockImplementation(async () => ({
      tab_id: "tab-1",
      environment_id: "env-1",
      session_id: "session-existing",
      tmux_session: "orkestrator-env1-tab1",
      running: true,
      transcript_path: "/tmp/session-existing.jsonl",
      resumed: false,
      busy: false,
    }));
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-1",
          projectId: "project-1",
          name: "Local env",
          branch: "main",
          containerId: null,
          status: "running",
          prUrl: null,
          prState: null,
          hasMergeConflicts: null,
          createdAt: new Date().toISOString(),
          networkAccessMode: "restricted",
          order: 0,
          environmentType: "local",
          worktreePath: "/tmp/local-repo",
        },
      ],
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab tabId="tab-1" data={{ environmentId: "env-1", isLocal: true }} isActive />,
    );

    const terminalButton = await waitFor(() => {
      const button = screen.getByRole("button", { name: /terminal/i });
      expect((button as HTMLButtonElement).disabled).toBe(false);
      return button;
    });

    fireEvent.click(terminalButton);

    const terminal = screen.getByTestId("tmux-interactive-terminal");
    expect(terminal.getAttribute("data-worktree-path")).toBe("/tmp/local-repo");
    expect(terminal.getAttribute("data-container-id")).toBe("");
  });

  test("passes transcript updates through the virtualized message window", async () => {
    getStatusMock.mockImplementation(async () => ({
      tab_id: "tab-1",
      environment_id: "env-1",
      session_id: "session-existing",
      tmux_session: "orkestrator-env1-tab1",
      running: true,
      transcript_path: "/tmp/session-existing.jsonl",
      resumed: false,
      busy: false,
    }));

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => expect(subscribedHandler).not.toBeNull());

    act(() => {
      subscribedHandler?.({
        kind: "transcript-line",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-existing",
        line: {
          type: "assistant",
          uuid: "a-new",
          timestamp: "2026-05-15T12:02:00.000Z",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Streaming chunk" }],
          },
        },
      });
    });

    await waitFor(() => {
      expect(lastVirtuosoProps?.data.map((message: any) => message.content)).toContain(
        "Streaming chunk",
      );
    });
    expect(lastVirtuosoProps?.followOutput(true)).toBe("auto");
  });

  test("windows large tmux transcripts through Virtuoso instead of rendering every message", async () => {
    getStatusMock.mockImplementation(async () => ({
      tab_id: "tab-1",
      environment_id: "env-1",
      session_id: "session-existing",
      tmux_session: "orkestrator-env1-tab1",
      running: true,
      transcript_path: "/tmp/session-existing.jsonl",
      resumed: false,
      busy: false,
    }));
    getTranscriptMock.mockImplementation(async () =>
      Array.from({ length: 100 }, (_, index) => ({
        type: index % 2 === 0 ? "user" : "assistant",
        uuid: `msg-${index}`,
        timestamp: `2026-05-15T12:${String(index).padStart(2, "0")}:00.000Z`,
        message: {
          role: index % 2 === 0 ? "user" : "assistant",
          content: `Message ${index}`,
        },
      })),
    );

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => {
      expect(lastVirtuosoProps?.data).toHaveLength(100);
    });
    expect(screen.getAllByText(/^Message \d+$/)).toHaveLength(VIRTUOSO_WINDOW_SIZE);
    expect(screen.queryByText("Message 0") === null).toBe(true);
    expect(screen.getByText("Message 99")).toBeTruthy();
  });

  test("retries stale hydration three times before showing the start screen", async () => {
    const stateKey = createClaudeTmuxStateKey("env-1", "tab-1");
    let attempt = 0;
    getStatusMock.mockImplementation(async () => {
      attempt += 1;
      appCommandStore(claudeTmuxStore)
        .getState()
        .setBusy(stateKey, attempt % 2 === 1);
      return null;
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => expect(getStatusMock).toHaveBeenCalledTimes(3));
    expect(await screen.findByRole("button", { name: "Start fresh" })).toBeTruthy();
    expect(startSessionMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/Failed to refresh Claude tmux tab/) === null).toBe(true);
  });

  test("clears stale transcript and hooks for a matching status without a session id", async () => {
    const stateKey = createClaudeTmuxStateKey("env-1", "tab-1");
    const store = appCommandStore(claudeTmuxStore).getState();
    store.setRunning(stateKey, true, {
      environmentId: "env-1",
      sessionId: "stale-session",
    });
    store.applyTranscriptLine(stateKey, {
      type: "assistant",
      uuid: "stale-message",
      message: { role: "assistant", content: "Stale transcript" },
    });
    store.addPendingApproval(stateKey, {
      eventId: "stale-approval",
      toolName: "Bash",
      toolInput: { command: "bun test" },
      payload: {},
      receivedAt: new Date().toISOString(),
    });
    getStatusMock.mockImplementation(async () => ({
      tab_id: "tab-1",
      environment_id: "env-1",
      session_id: null,
      tmux_session: "orkestrator-env1-tab1",
      running: true,
      transcript_path: null,
      resumed: false,
      busy: true,
      permission_mode: "plan",
    }));

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => {
      const tab = appCommandStore(claudeTmuxStore).getState().getTab(stateKey);
      expect(tab.running).toBe(true);
      expect(tab.sessionId).toBeNull();
      expect(tab.busy).toBe(true);
      expect(tab.messages).toEqual([]);
      expect(tab.pendingApprovals).toEqual([]);
    });
    expect(getTranscriptMock).not.toHaveBeenCalled();
    expect(getPendingHooksMock).not.toHaveBeenCalled();
    expect(startSessionMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Plan" })).toBeTruthy();
  });

  test("hydrates a running backend session and replays missed transcript before auto-starting", async () => {
    getStatusMock.mockImplementation(async () => ({
      tab_id: "tab-1",
      environment_id: "env-1",
      session_id: "session-existing",
      tmux_session: "orkestrator-env1-tab1",
      running: true,
      transcript_path: "/tmp/session-existing.jsonl",
      resumed: false,
      busy: false,
      permission_mode: "plan",
      fast_mode: false,
    }));
    getTranscriptMock.mockImplementation(async () => [
      {
        type: "user",
        uuid: "u-1",
        timestamp: "2026-05-15T12:00:00.000Z",
        message: { role: "user", content: "Run the audit" },
      },
      {
        type: "assistant",
        uuid: "a-1",
        timestamp: "2026-05-15T12:01:00.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Final result: tests pass." }],
        },
      },
    ]);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => {
      const tab = appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY);
      expect(tab.sessionId).toBe("session-existing");
      expect(tab.messages.map((m) => m.content)).toEqual([
        "Run the audit",
        "Final result: tests pass.",
      ]);
      expect(tab.busy).toBe(false);
      expect(screen.getByRole("button", { name: "Plan" })).toBeTruthy();
    });

    expect(startSessionMock).not.toHaveBeenCalled();
    act(() => {
      subscribedHandler?.({
        kind: "stopped",
        tab_id: "tab-1",
        environment_id: "env-1",
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(startSessionMock).not.toHaveBeenCalled();
  });

  test("rehydrates missed informational events from the authoritative tmux status", async () => {
    getStatusMock.mockImplementation(async () => ({
      tab_id: "tab-1",
      environment_id: "env-1",
      session_id: "session-existing",
      tmux_session: "orkestrator-env1-tab1",
      running: true,
      transcript_path: "/tmp/session-existing.jsonl",
      resumed: false,
      busy: false,
      permission_mode: "bypassPermissions",
      fast_mode: false,
      info_events: [
        {
          id: "missed-notification",
          kind: "Notification",
          message: "Finished a background check",
          receivedAt: "2026-05-15T12:02:00.000Z",
        },
        {
          id: "missed-stop",
          kind: "Stop",
          message: "Claude finished responding",
          receivedAt: "2026-05-15T12:03:00.000Z",
        },
      ],
    }));

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => {
      expect(appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).infoEvents).toEqual(
        [
          {
            id: "missed-notification",
            kind: "Notification",
            message: "Finished a background check",
            receivedAt: "2026-05-15T12:02:00.000Z",
          },
          {
            id: "missed-stop",
            kind: "Stop",
            message: "Claude finished responding",
            receivedAt: "2026-05-15T12:03:00.000Z",
          },
        ],
      );
    });
    expect(screen.queryByText("Finished a background check") === null).toBe(true);
  });

  test("does not let a stale hydration response overwrite a live fast-mode event", async () => {
    const firstStatus = deferred<any>();
    let statusReads = 0;
    getStatusMock.mockImplementation(async () => {
      statusReads += 1;
      if (statusReads === 1) return await firstStatus.promise;
      return {
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-existing",
        tmux_session: "orkestrator-env1-tab1",
        running: true,
        transcript_path: "/tmp/session-existing.jsonl",
        resumed: false,
        busy: false,
        permission_mode: "bypassPermissions",
        fast_mode: true,
      };
    });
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
              claude: { ...state.config.global.agentSettings?.platforms?.claude, model: "default" },
            },
          },
        },
      },
    }));

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => expect(subscribedHandler).not.toBeNull());
    act(() => {
      subscribedHandler?.({
        kind: "fast-mode-changed",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-existing",
        fast_mode: true,
      });
      firstStatus.resolve({
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-existing",
        tmux_session: "orkestrator-env1-tab1",
        running: true,
        transcript_path: "/tmp/session-existing.jsonl",
        resumed: false,
        busy: false,
        permission_mode: "bypassPermissions",
        fast_mode: false,
      });
    });

    await waitFor(() => expect(getStatusMock).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: /Default.*⚡/ })).toBeTruthy();
  });

  test("refresh requests replace the transcript with the latest backend snapshot", async () => {
    seedPane();
    mockRunningTmuxStatus();
    let transcript: realTmuxClient.TranscriptLine[] = [
      {
        type: "assistant",
        uuid: "stale-message",
        message: { role: "assistant", content: "Stale client copy" },
      },
    ];
    getTranscriptMock.mockImplementation(async () => transcript);

    const { rerender } = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={0}
      />,
    );

    await screen.findByText("Stale client copy");
    transcript = [
      {
        type: "assistant",
        uuid: "server-message",
        message: { role: "assistant", content: "Updated by another client" },
      },
    ];

    rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={1}
      />,
    );

    await screen.findByText("Updated by another client");
    expect(screen.queryByText("Stale client copy") === null).toBe(true);
    expect(getStatusMock).toHaveBeenCalledTimes(2);
  });

  describe("paged transcript", () => {
    const line = (uuid: string, content: string): realTmuxClient.TranscriptLine => ({
      type: "assistant",
      uuid,
      message: { role: "assistant", content },
    });
    const renderTab = (refreshRequestId = 0) => (
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={refreshRequestId}
      />
    );
    const button = () => screen.queryByRole("button", { name: "Load earlier messages" });

    beforeEach(() => {
      seedPane();
      mockRunningTmuxStatus();
      getTranscriptPageMock.mockClear();
    });
    afterEach(() => {
      getTranscriptPageMock.mockReset();
      getTranscriptPageMock.mockImplementation(async (tabId, environmentId) => ({
        lines: await getTranscriptMock(tabId, environmentId),
        earlierCursor: null,
      }));
    });

    test("opens on the tail with one read, and pages earlier history in on request", async () => {
      getTranscriptPageMock.mockImplementation(async (_tab, _env, before) =>
        before === undefined
          ? { lines: [line("tail", "Tail message")], earlierCursor: "s:200" }
          : { lines: [line("older", "Older message")], earlierCursor: null },
      );

      renderInAppCommandScope(renderTab());

      await screen.findByText("Tail message");
      expect(getTranscriptPageMock).toHaveBeenCalledTimes(1);
      expect(getTranscriptPageMock.mock.calls[0]).toEqual(["tab-1", "env-1", undefined]);
      expect(screen.queryByText("Older message") === null).toBe(true);

      fireEvent.click(button()!);

      await screen.findByText("Older message");
      expect(getTranscriptPageMock.mock.calls[1]).toEqual(["tab-1", "env-1", "s:200"]);
      expect(screen.getByText("Tail message")).toBeTruthy();
      // That page reached the file's start.
      await waitFor(() => expect(button()).toBeNull());
    });

    test("earlier history remains loadable after a stopped event", async () => {
      getTranscriptPageMock.mockImplementation(async (_tab, _env, before) =>
        before === undefined
          ? { lines: [line("tail", "Tail message")], earlierCursor: "s:200" }
          : { lines: [line("older", "Older message")], earlierCursor: null },
      );
      renderInAppCommandScope(renderTab());
      await screen.findByText("Tail message");
      await act(async () => {
        subscribedHandler?.({ kind: "stopped", tab_id: "tab-1", environment_id: "env-1" });
      });
      fireEvent.click(button()!);
      await screen.findByText("Older message");
      await waitFor(() => expect(button()).toBeNull());
    });

    test("a transcript that fits one page offers nothing earlier", async () => {
      getTranscriptPageMock.mockImplementation(async () => ({
        lines: [line("only", "The whole transcript")],
        earlierCursor: null,
      }));

      renderInAppCommandScope(renderTab());

      await screen.findByText("The whole transcript");
      expect(button()).toBeNull();
    });

    test("a backend that predates paging answers whole, with no earlier history", async () => {
      getTranscriptMock.mockImplementation(async () => [
        line("whole-1", "First of everything"),
        line("whole-2", "Last of everything"),
      ]);

      renderInAppCommandScope(renderTab());

      await screen.findByText(/Last of everything/);
      expect(screen.getByText(/First of everything/)).toBeTruthy();
      expect(button()).toBeNull();
    });

    test("restarts from the tail when the transcript was replaced under its cursor", async () => {
      getTranscriptPageMock.mockImplementation(async () => ({
        lines: [line("tail", "Tail message")],
        earlierCursor: "s:200",
      }));
      renderInAppCommandScope(renderTab());
      await screen.findByText("Tail message");

      getTranscriptPageMock.mockImplementation(async (_tab, _env, before) =>
        before === undefined
          ? { lines: [line("new-tail", "New tail message")], earlierCursor: null }
          : { lines: [], earlierCursor: null, expired: true },
      );
      fireEvent.click(button()!);

      await screen.findByText("New tail message");
      expect(screen.queryByText("Tail message") === null).toBe(true);
    });

    test("an empty tail after cursor expiry preserves visible history", async () => {
      getTranscriptPageMock.mockImplementation(async () => ({
        lines: [line("tail", "Tail message")],
        earlierCursor: "s:200",
      }));
      renderInAppCommandScope(renderTab());
      await screen.findByText("Tail message");
      getTranscriptPageMock.mockImplementation(async (_tab, _env, before) =>
        before === undefined
          ? { lines: [], earlierCursor: null }
          : { lines: [], earlierCursor: null, expired: true },
      );
      fireEvent.click(button()!);
      await waitFor(() => expect(button()).toBeNull());
      expect(screen.getByText("Tail message")).toBeTruthy();
    });

    test("reports a failed page and leaves the control to retry", async () => {
      getTranscriptPageMock.mockImplementation(async (_tab, _env, before) => {
        if (before !== undefined) throw new Error("exec failed");
        return { lines: [line("tail", "Tail message")], earlierCursor: "s:200" };
      });
      renderInAppCommandScope(renderTab());
      await screen.findByText("Tail message");

      fireEvent.click(button()!);

      await screen.findByText(/Failed to load earlier messages: .*exec failed/);
      expect(screen.getByText("Tail message")).toBeTruthy();
      await waitFor(() => expect(button()?.hasAttribute("disabled")).toBe(false));
    });

    test("takes the session's mode from the page when no line in it set one", async () => {
      getTranscriptPageMock.mockImplementation(async () => ({
        lines: [line("tail", "Tail message")],
        earlierCursor: "s:200",
        permissionMode: "plan",
      }));

      renderInAppCommandScope(renderTab());

      await screen.findByText("Tail message");
      await screen.findByRole("button", { name: "Plan" });
    });

    test("a reopen on a mounted store keeps the rows the reader paged in", async () => {
      getTranscriptPageMock.mockImplementation(async (_tab, _env, before) =>
        before === undefined
          ? { lines: [line("tail", "Tail message")], earlierCursor: "s:200" }
          : { lines: [line("older", "Older message")], earlierCursor: "s:100" },
      );
      const first = renderInAppCommandScope(renderTab());
      await screen.findByText("Tail message");
      fireEvent.click(button()!);
      await screen.findByText("Older message");
      first.unmount();

      renderInAppCommandScope(renderTab());

      await waitFor(() => expect(getTranscriptPageMock.mock.calls.at(-1)?.[2]).toBeUndefined());
      await screen.findByText("Tail message");
      expect(screen.getByText("Older message")).toBeTruthy();
      expect(button()).toBeTruthy();
    });
  });

  test("reports manual refresh failures without clearing the current transcript", async () => {
    seedPane();
    mockRunningTmuxStatus();
    getTranscriptMock.mockResolvedValue([
      {
        type: "assistant",
        uuid: "current-message",
        message: { role: "assistant", content: "Keep the current transcript" },
      },
    ]);

    const { rerender } = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={0}
      />,
    );
    await screen.findByText("Keep the current transcript");
    getTranscriptMock.mockRejectedValue(new Error("transcript unavailable"));

    rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={1}
      />,
    );

    expect(
      await screen.findByText("Failed to refresh Claude tmux tab: transcript unavailable"),
    ).toBeTruthy();
    expect(screen.getByText("Keep the current transcript")).toBeTruthy();
  });

  test("clears tmux state when a manual refresh confirms the session is missing", async () => {
    seedPane();
    mockRunningTmuxStatus();
    getTranscriptMock.mockResolvedValue([
      {
        type: "assistant",
        uuid: "current-message",
        message: { role: "assistant", content: "Session transcript" },
      },
    ]);

    const { rerender } = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={0}
      />,
    );
    await screen.findByText("Session transcript");
    getStatusMock.mockResolvedValue(null);

    rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={1}
      />,
    );

    await waitFor(() => {
      const tab = appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY);
      expect(tab.running).toBe(false);
      expect(tab.messages).toEqual([]);
    });
    expect(screen.queryByText("Session transcript") === null).toBe(true);
  });

  test("does not overwrite a live tmux event with an older refresh snapshot", async () => {
    seedPane();
    mockRunningTmuxStatus();
    getTranscriptMock.mockResolvedValue([
      {
        type: "assistant",
        uuid: "current-message",
        message: { role: "assistant", content: "Current transcript" },
      },
    ]);
    const { rerender } = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={0}
      />,
    );
    await screen.findByText("Current transcript");
    await waitFor(() => expect(subscribedHandler).not.toBeNull());

    let resolveTranscript!: (lines: realTmuxClient.TranscriptLine[]) => void;
    const transcriptPromise = new Promise<realTmuxClient.TranscriptLine[]>((resolve) => {
      resolveTranscript = resolve;
    });
    getTranscriptMock.mockImplementation(() => transcriptPromise);
    rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={1}
      />,
    );
    await waitFor(() => expect(getTranscriptMock).toHaveBeenCalledTimes(2));

    act(() => {
      subscribedHandler?.({
        kind: "transcript-line",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-existing",
        line: {
          type: "assistant",
          uuid: "live-message",
          message: { role: "assistant", content: "Live event wins" },
        },
      });
    });
    await screen.findByText("Live event wins");

    await act(async () => {
      resolveTranscript([]);
      await transcriptPromise;
    });

    expect(
      await screen.findByText(
        "Failed to refresh Claude tmux tab: Claude tmux session changed while refreshing; try again",
      ),
    ).toBeTruthy();
    expect(screen.getByText("Live event wins")).toBeTruthy();
  });

  test("hydrates backend busy state and pending hook prompts", async () => {
    getStatusMock.mockImplementation(async () => ({
      tab_id: "tab-1",
      environment_id: "env-1",
      session_id: "session-existing",
      tmux_session: "orkestrator-env1-tab1",
      running: true,
      transcript_path: "/tmp/session-existing.jsonl",
      resumed: false,
      busy: true,
    }));
    getPendingHooksMock.mockImplementation(async () => [
      {
        id: "q-hook",
        kind: "PreToolUse",
        payload: {
          tool_name: "AskUserQuestion",
          tool_input: {
            questions: [
              {
                question: "Which framework?",
                header: "Framework",
                options: [{ label: "React" }],
                multiSelect: false,
              },
            ],
          },
        },
      },
      {
        id: "perm-hook",
        kind: "PermissionRequest",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "bun test" },
          permission_suggestions: [],
        },
      },
      {
        id: "question-permission-hook",
        kind: "PermissionRequest",
        payload: {
          tool_name: "AskUserQuestion",
          tool_input: {
            questions: [
              {
                question: "Which framework?",
                header: "Framework",
                options: [{ label: "React" }],
                multiSelect: false,
              },
            ],
          },
          permission_suggestions: [],
        },
      },
    ]);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => {
      const tab = appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY);
      expect(tab.busy).toBe(true);
      expect(tab.pendingQuestions).toHaveLength(1);
      expect(tab.pendingQuestions[0]!.eventId).toBe("q-hook");
      expect(tab.pendingPermissions).toHaveLength(1);
      expect(tab.pendingPermissions[0]!.eventId).toBe("perm-hook");
    });
    await waitFor(() => {
      expect(replyHookMock).toHaveBeenCalledWith(
        "tab-1",
        "PermissionRequest",
        "question-permission-hook",
        expect.objectContaining({
          hookSpecificOutput: expect.objectContaining({
            hookEventName: "PermissionRequest",
            decision: expect.objectContaining({
              behavior: "allow",
            }),
          }),
        }),
        "env-1",
      );
    });
    expect(startSessionMock).not.toHaveBeenCalled();
  });

  test("hydrates ExitPlanMode with its authoritative deadline", async () => {
    const requestedAt = 1_900_000_000_000;
    dateNowSpy = spyOn(Date, "now").mockReturnValue(requestedAt);
    getStatusMock.mockImplementation(async () => ({
      tab_id: "tab-1",
      environment_id: "env-1",
      session_id: "session-existing",
      tmux_session: "orkestrator-env1-tab1",
      running: true,
      transcript_path: "/tmp/session-existing.jsonl",
      resumed: false,
      busy: true,
    }));
    getPendingHooksMock.mockImplementation(async () => [
      {
        id: "plan-hydrated",
        kind: "PreToolUse",
        requestedAt,
        expiresAt: requestedAt + 90_000,
        payload: {
          tool_name: "ExitPlanMode",
          tool_input: { plan: "Ship it" },
        },
      },
    ]);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(
      await within(
        await screen.findByRole("group", { name: "Claude plan ready for review" }),
      ).findByLabelText("Time remaining 1:30"),
    ).toBeTruthy();
    expect(
      appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).pendingPlans[0],
    ).toMatchObject({
      requestedAt,
      expiresAt: requestedAt + 90_000,
    });
  });

  test("hydrates pending hook snapshot as authoritative and clears stale prompts", async () => {
    appCommandStore(claudeTmuxStore).getState().addPendingApproval(TMUX_STATE_KEY, {
      eventId: "stale",
      toolName: "Bash",
      toolInput: {},
      payload: {},
      receivedAt: new Date().toISOString(),
    });
    getStatusMock.mockImplementation(async () => ({
      tab_id: "tab-1",
      environment_id: "env-1",
      session_id: "session-existing",
      tmux_session: "orkestrator-env1-tab1",
      running: true,
      transcript_path: "/tmp/session-existing.jsonl",
      resumed: false,
      busy: false,
    }));

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => {
      const tab = appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY);
      expect(tab.pendingApprovals).toEqual([]);
    });
  });

  test("routes live lifecycle and actionable hook events into authoritative state", async () => {
    const requestedAt = 1_900_000_000_000;
    const expiresAt = requestedAt + 90_000;
    dateNowSpy = spyOn(Date, "now").mockReturnValue(requestedAt);
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );
    await waitFor(() => expect(subscribedHandler).not.toBeNull());

    act(() => {
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "prompt-submit",
        event_kind: "UserPromptSubmit",
        payload: {},
      });
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "question-live",
        event_kind: "PreToolUse",
        requested_at: requestedAt,
        expires_at: expiresAt,
        payload: {
          tool_name: "AskUserQuestion",
          tool_input: {
            questions: [
              {
                question: "Which framework?",
                header: "Framework",
                options: [{ label: "React" }],
                multiSelect: false,
              },
            ],
          },
        },
      });
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "plan-live",
        event_kind: "PreToolUse",
        requested_at: requestedAt,
        expires_at: expiresAt,
        payload: {
          tool_name: "ExitPlanMode",
          tool_input: { plan: "Ship the implementation" },
        },
      });
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "approval-live",
        event_kind: "PreToolUse",
        requested_at: requestedAt,
        expires_at: expiresAt,
        payload: {
          tool_name: "Bash",
          tool_input: { command: "bun test" },
        },
      });
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "permission-live",
        event_kind: "PermissionRequest",
        requested_at: requestedAt,
        expires_at: expiresAt,
        payload: {
          tool_name: "Write",
          tool_input: { file_path: "/tmp/result.txt" },
          permission_suggestions: [],
        },
      });
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "elicitation-live",
        event_kind: "Elicitation",
        requested_at: requestedAt,
        expires_at: expiresAt,
        payload: {
          mcp_server_name: "docs-mcp",
          message: "Choose a format",
          mode: "form",
          requested_schema: {
            type: "object",
            properties: { format: { type: "string", title: "Format" } },
          },
        },
      });
    });

    const tab = appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY);
    expect(tab.busy).toBe(true);
    expect(tab.pendingQuestions.map((item) => item.eventId)).toEqual(["question-live"]);
    expect(tab.pendingPlans.map((item) => item.eventId)).toEqual(["plan-live"]);
    expect(tab.pendingApprovals.map((item) => item.eventId)).toEqual(["approval-live"]);
    expect(tab.pendingPermissions.map((item) => item.eventId)).toEqual(["permission-live"]);
    expect(tab.pendingElicitations.map((item) => item.eventId)).toEqual(["elicitation-live"]);
    expect(tab.pendingElicitations[0]).toMatchObject({
      mcpServerName: "docs-mcp",
      message: "Choose a format",
    });
    expect(screen.getByText("Claude wants to use a tool")).toBeTruthy();
    expect(screen.getByText("Claude needs permission")).toBeTruthy();
    expect(screen.getByText("MCP server requested input")).toBeTruthy();
    for (const name of [
      "Claude needs your input",
      "Claude plan ready for review",
      "Claude wants to use Bash",
      "Claude needs permission",
      "Claude MCP input request",
    ]) {
      expect(
        within(screen.getByRole("group", { name })).getByLabelText("Time remaining 1:30"),
      ).toBeTruthy();
    }
  });

  test("pauses a terminal-mode countdown through the hook and shows the moved deadline", async () => {
    const requestedAt = Date.now();
    const heldAt = requestedAt + 1_000;
    const payload = { tool_name: "Write", tool_input: { file_path: "/tmp/x" } };
    holdHookMock.mockImplementationOnce(async () => ({
      result: "applied",
      hook: {
        id: "permission-hold",
        kind: "PermissionRequest",
        payload,
        requestedAt,
        expiresAt: heldAt + 24 * 60 * 60_000,
        hold: { available: true, heldAt },
      },
    }));
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );
    await waitFor(() => expect(subscribedHandler).not.toBeNull());
    act(() => {
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "permission-hold",
        event_kind: "PermissionRequest",
        requested_at: requestedAt,
        expires_at: requestedAt + 5 * 60_000,
        hold: { available: true },
        payload,
      });
    });

    const card = screen.getByRole("group", { name: "Claude needs permission" });
    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: /^Pause countdown/ }));
    });
    expect(holdHookMock).toHaveBeenCalledWith(
      "tab-1",
      "PermissionRequest",
      "permission-hold",
      true,
      "env-1",
    );
    await waitFor(() =>
      expect(within(card).getByRole("button", { name: "Resume countdown" })).toBeTruthy(),
    );
    expect(
      appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).pendingPermissions[0],
    ).toMatchObject({
      expiresAt: heldAt + 24 * 60 * 60_000,
      hold: { available: true, heldAt },
    });
  });

  test("keeps busy during SubagentStop and clears it on top-level Stop", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    appCommandStore(claudeTmuxStore).getState().setBusy(TMUX_STATE_KEY, true);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => expect(subscribedHandler).not.toBeNull());

    act(() => {
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "subagent-stop",
        event_kind: "SubagentStop",
        payload: {},
      });
    });
    expect(appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).busy).toBe(true);

    act(() => {
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "stop",
        event_kind: "Stop",
        payload: {},
      });
    });
    expect(appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).busy).toBe(false);
  });

  test("a turn that ends in StopFailure stops the thinking indicator", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    appCommandStore(claudeTmuxStore).getState().setBusy(TMUX_STATE_KEY, true);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => expect(subscribedHandler).not.toBeNull());

    act(() => {
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "prompt",
        event_kind: "UserPromptSubmit",
        payload: {},
      });
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "failure",
        event_kind: "StopFailure",
        payload: { message: "API Error: 400 fake refusal" },
      });
    });
    expect(appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).busy).toBe(false);
    expect(
      appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).infoEvents.at(-1),
    ).toMatchObject({
      kind: "StopFailure",
      message: "API Error: 400 fake refusal",
    });
  });

  test("does not render non-actionable hook notifications above the transcript", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => expect(subscribedHandler).not.toBeNull());

    act(() => {
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "session-start",
        event_kind: "SessionStart",
        payload: {},
      });
      subscribedHandler?.({
        kind: "hook",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "notification",
        event_kind: "Notification",
        payload: { message: "Background note" },
      });
    });

    expect(appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).infoEvents).toEqual([
      expect.objectContaining({
        id: "notification",
        kind: "Notification",
        message: "Background note",
      }),
    ]);
    expect(screen.queryByText("SessionStart") === null).toBe(true);
    expect(screen.queryByText("Background note") === null).toBe(true);
  });

  test("collapses re-delivered informational hooks and keeps a dismissal sticky", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );
    await waitFor(() => expect(subscribedHandler).not.toBeNull());

    const deliver = (message: string) => {
      act(() => {
        subscribedHandler?.({
          kind: "hook",
          tab_id: "tab-1",
          environment_id: "env-1",
          session_id: "session-1",
          event_id: "notification",
          event_kind: "Notification",
          payload: { message },
          requested_at: 1_700_000_000_000,
        });
      });
    };
    const infoEvents = () =>
      appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).infoEvents;

    // The backend de-duplicates its retained snapshot but still emits a frame
    // per delivery, so a re-delivery must replace rather than stack.
    deliver("Background note");
    deliver("Background note");
    expect(infoEvents()).toEqual([
      expect.objectContaining({ id: "notification", message: "Background note" }),
    ]);

    act(() => {
      appCommandStore(claudeTmuxStore).getState().dismissInfoEvent(TMUX_STATE_KEY, "notification");
    });
    expect(infoEvents()).toEqual([]);

    // Dismissal means "I have seen this". Neither another live delivery nor an
    // authoritative rehydration may bring the card back.
    deliver("Background note");
    expect(infoEvents()).toEqual([]);
    act(() => {
      appCommandStore(claudeTmuxStore)
        .getState()
        .replacePendingHooks(TMUX_STATE_KEY, {
          approvals: [],
          questions: [],
          plans: [],
          permissions: [],
          elicitations: [],
          infoEvents: [
            {
              id: "notification",
              kind: "Notification",
              message: "Background note",
              receivedAt: new Date(1_700_000_000_000).toISOString(),
            },
            {
              id: "other",
              kind: "Notification",
              message: "Still new",
              receivedAt: new Date(1_700_000_000_000).toISOString(),
            },
          ],
        });
    });
    expect(infoEvents()).toEqual([expect.objectContaining({ id: "other", message: "Still new" })]);
  });

  test("removes each pending hook card when the backend reports a timeout", async () => {
    const store = appCommandStore(claudeTmuxStore).getState();
    store.setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    store.addPendingApproval(TMUX_STATE_KEY, {
      eventId: "pre-timeout",
      toolName: "Bash",
      toolInput: {},
      payload: {},
      receivedAt: new Date().toISOString(),
    });
    store.addPendingQuestion(TMUX_STATE_KEY, {
      eventId: "pre-timeout",
      questions: [],
      toolInput: {},
      payload: {},
      receivedAt: new Date().toISOString(),
    });
    store.addPendingPlan(TMUX_STATE_KEY, {
      eventId: "pre-timeout",
      plan: "Pending plan",
      planFilePath: null,
      allowedPrompts: [],
      toolInput: {},
      payload: {},
      receivedAt: new Date().toISOString(),
    });
    store.addPendingPermission(TMUX_STATE_KEY, {
      eventId: "permission-timeout",
      toolName: "Bash",
      toolInput: {},
      permissionSuggestions: [],
      payload: {},
      receivedAt: new Date().toISOString(),
    });
    store.addPendingElicitation(TMUX_STATE_KEY, {
      eventId: "elicitation-timeout",
      mcpServerName: "docs-mcp",
      message: "Input needed",
      mode: "form",
      url: null,
      requestedSchema: null,
      payload: {},
      receivedAt: new Date().toISOString(),
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );
    await waitFor(() => expect(subscribedHandler).not.toBeNull());

    act(() => {
      subscribedHandler?.({
        kind: "hook-timed-out",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "pre-timeout",
        event_kind: "PreToolUse",
      });
      subscribedHandler?.({
        kind: "hook-timed-out",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "permission-timeout",
        event_kind: "PermissionRequest",
      });
      subscribedHandler?.({
        kind: "hook-timed-out",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        event_id: "elicitation-timeout",
        event_kind: "Elicitation",
      });
    });

    const tab = appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY);
    expect(tab.pendingApprovals).toEqual([]);
    expect(tab.pendingQuestions).toEqual([]);
    expect(tab.pendingPlans).toEqual([]);
    expect(tab.pendingPermissions).toEqual([]);
    expect(tab.pendingElicitations).toEqual([]);
  });

  test("does not rewrite non-file @ references in tmux prompts", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    const textarea = (await screen.findByPlaceholderText(/@ to mention/)) as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: {
        value: "Install @opencode-ai/sdk and contact @example.com",
        selectionStart: "Install @opencode-ai/sdk and contact @example.com".length,
        selectionEnd: "Install @opencode-ai/sdk and contact @example.com".length,
      },
    });

    submitMock.mockClear();
    fireEvent.click(screen.getByTitle("Send (↵)"));

    await waitFor(() => {
      expect(submitMock).toHaveBeenCalledWith(
        "tab-1",
        "Install @opencode-ai/sdk and contact @example.com",
        "env-1",
      );
    });
  });

  async function selectFastMode() {
    fireEvent.pointerDown(screen.getByRole("button", { name: /Default.*· High/ }));
    const option = await screen.findByRole("menuitemradio", { name: /^Fast Lower latency/ });
    await act(async () => {
      fireEvent.click(option);
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    });
  }

  test("passes a pre-launch fast-mode selection to the new tmux session", async () => {
    seedPane();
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
              claude: { ...state.config.global.agentSettings?.platforms?.claude, model: "default" },
            },
          },
        },
      },
    }));

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByRole("button", { name: "Start fresh" })).toBeTruthy();
    await selectFastMode();
    fireEvent.click(screen.getByRole("button", { name: "Start fresh" }));

    await waitFor(() => {
      expect(startSessionMock).toHaveBeenCalledWith(
        "tab-1",
        "env-1",
        expect.objectContaining({ model: "default", fastMode: true }),
      );
    });
    expect(switchFastModeMock).not.toHaveBeenCalled();
  });

  test("locks competing tmux controls while a fast-mode switch is pending", async () => {
    const pendingSwitch = deferred<void>();
    switchFastModeMock.mockImplementationOnce(async () => await pendingSwitch.promise);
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
              claude: { ...state.config.global.agentSettings?.platforms?.claude, model: "default" },
            },
          },
        },
      },
    }));
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await selectFastMode();

    await waitFor(() => {
      expect(screen.getByPlaceholderText(/Ask Claude anything/)).toHaveProperty("disabled", true);
      expect(screen.getByRole("button", { name: "Terminal" })).toHaveProperty("disabled", true);
      expect(screen.getByRole("button", { name: "Interrupt" })).toHaveProperty("disabled", true);
      expect(screen.getByRole("button", { name: /Default.*· High/ })).toHaveProperty(
        "disabled",
        true,
      );
    });
    expect(submitMock).not.toHaveBeenCalled();

    await act(async () => pendingSwitch.resolve());
    await waitFor(() => {
      expect(screen.getByPlaceholderText(/Ask Claude anything/)).toHaveProperty("disabled", false);
      expect(screen.getByRole("button", { name: /⚡/ })).toBeTruthy();
    });
  });

  test("offers Opus in the tmux fallback catalog", async () => {
    seedPane();
    appCommandStore(agentModelCatalogStore).setState({ claudeModels: [] });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByRole("button", { name: "Start fresh" })).toBeTruthy();
    fireEvent.pointerDown(screen.getByRole("button", { name: /Sonnet/ }));

    expect(await screen.findByText("Opus")).toBeTruthy();
    expect(screen.queryByText(/Opus 4\.8/) === null).toBe(true);
  });

  test("projects a successful catalog refresh after the initiating tab unmounts", async () => {
    seedPane();
    const pendingCatalog = deferred<{
      environmentId: string;
      models: ClaudeModel[];
      source: "sdk";
      fetchedAt: string;
      stale: false;
    }>();
    const discoveredModel = { id: "claude-opus-5", name: "Claude Opus 5" };
    getClaudeModelCatalogMock.mockImplementationOnce(async () => pendingCatalog.promise);

    const view = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    await waitFor(() => {
      expect(getClaudeModelCatalogMock).toHaveBeenCalledWith("env-1", false);
    });
    view.unmount();
    pendingCatalog.resolve({
      environmentId: "env-1",
      models: [discoveredModel],
      source: "sdk",
      fetchedAt: "2026-07-25T12:00:00.000Z",
      stale: false,
    });

    await waitFor(() => {
      expect(appCommandStore(agentModelCatalogStore).getState().claudeModels).toEqual([
        discoveredModel,
      ]);
      expect(appCommandStore(agentModelCatalogStore).getState().getClaudeModels("env-1")).toEqual([
        discoveredModel,
      ]);
    });
  });

  test("ignores an older catalog response after a newer refresh completes", async () => {
    seedPane();
    const olderCatalog = deferred<any>();
    const newerModel = { id: "claude-newest", name: "Newest Claude" };
    getClaudeModelCatalogMock
      .mockImplementationOnce(async () => olderCatalog.promise)
      .mockResolvedValueOnce({
        environmentId: "env-1",
        models: [newerModel],
        source: "sdk",
        fetchedAt: "2026-07-25T12:01:00.000Z",
        stale: false,
      });

    const view = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={0}
      />,
    );
    await waitFor(() => {
      expect(getClaudeModelCatalogMock).toHaveBeenCalledTimes(1);
    });

    view.rerender(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        refreshRequestId={1}
      />,
    );
    await waitFor(() => {
      expect(appCommandStore(agentModelCatalogStore).getState().claudeModels).toEqual([newerModel]);
    });

    olderCatalog.resolve({
      environmentId: "env-1",
      models: [{ id: "claude-stale", name: "Stale Claude" }],
      source: "sdk",
      fetchedAt: "2026-07-25T12:00:00.000Z",
      stale: false,
    });
    await act(async () => {
      await olderCatalog.promise;
      await Promise.resolve();
    });

    expect(appCommandStore(agentModelCatalogStore).getState().claudeModels).toEqual([newerModel]);
  });

  test("uses the SDK list as-is when it already includes the Default sentinel", async () => {
    seedPane();
    appCommandStore(agentModelCatalogStore).setState({
      claudeModels: [
        {
          id: "default",
          name: "Default (SDK)",
          description: "from the SDK",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high"],
        },
        { id: "claude-newer-haiku", name: "Newer Haiku" },
      ] as ClaudeModel[],
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByRole("button", { name: "Start fresh" })).toBeTruthy();
    // The SDK's own default entry wins over the fallback sentinel.
    expect(screen.getByRole("button", { name: /Default \(SDK\)/ })).toBeTruthy();
  });

  test("switches the running tmux TUI between plan and build mode", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    const planButton = screen.getByRole("button", {
      name: /Build/,
    }) as HTMLButtonElement;

    expect(planButton.disabled).toBe(false);
    fireEvent.pointerDown(planButton);
    const planOption = await screen.findByRole("menuitem", { name: "Plan" });
    await act(async () => {
      fireEvent.click(planOption);
    });

    await waitFor(() => {
      expect(switchPlanModeMock).toHaveBeenCalledWith("tab-1", true, "env-1");
      expect(screen.getByRole("button", { name: "Plan" })).toBeTruthy();
    });

    fireEvent.pointerDown(screen.getByRole("button", { name: "Plan" }));
    const buildOption = await screen.findByRole("menuitem", { name: "Build" });
    await act(async () => {
      fireEvent.click(buildOption);
    });

    await waitFor(() => {
      expect(switchPlanModeMock).toHaveBeenLastCalledWith("tab-1", false, "env-1");
      expect(screen.getByRole("button", { name: "Build" })).toBeTruthy();
    });
  });

  test("keeps build mode and restores controls when a mode switch fails", async () => {
    switchPlanModeMock.mockImplementationOnce(async () => {
      throw new Error("mode switch failed");
    });
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: "Build" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Plan" }));

    expect(await screen.findByText("Error: mode switch failed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Build" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Terminal" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Interrupt" })).toHaveProperty("disabled", false);
  });

  test("starts a previous session from the resume picker", async () => {
    seedPane();

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Resume previous session/ }));
    expect(await screen.findByText("Previous audit")).toBeTruthy();
    fireEvent.click(screen.getByText("Previous audit"));

    await waitFor(() => {
      expect(startSessionMock).toHaveBeenCalledWith("tab-1", "env-1", {
        initialPrompt: undefined,
        model: "sonnet",
        effort: "high",
        fastMode: undefined,
        resumeSessionId: "resume-1",
        replaceExisting: true,
      });
    });
  });

  test("interrupts the running tmux session from the header", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Interrupt" }));

    // The owning backend sends the interrupt once it has reviewed the queue.
    await waitFor(() => expect(interruptSessionMock).toHaveBeenCalledWith("tab-1", "env-1"));
    expect(interruptSessionMock).toHaveBeenCalledTimes(1);
    expect(stopSessionMock).not.toHaveBeenCalled();
  });

  test("reorders and removes queued tmux prompts from the queue dialog", async () => {
    const stateKey = createClaudeTmuxStateKey("env-1", "tab-1");
    const store = appCommandStore(claudeTmuxStore).getState();
    store.setRunning(stateKey, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    store.setBusy(stateKey, true);
    seedQueuedPrompt(store, stateKey, { id: "queue-1", text: "first queued", attachments: [] });
    seedQueuedPrompt(store, stateKey, { id: "queue-2", text: "second queued", attachments: [] });
    seedQueuedPrompt(store, stateKey, { id: "queue-3", text: "third queued", attachments: [] });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.click(screen.getByText("+3 queued"));
    await screen.findByText("first queued");

    fireEvent.click(screen.getAllByTitle("Move down")[0]!);
    await waitFor(() => {
      expect(
        appCommandStore(claudeTmuxStore)
          .getState()
          .getQueuedMessages(stateKey)
          .map((message) => message.text),
      ).toEqual(["second queued", "first queued", "third queued"]);
    });

    fireEvent.click(screen.getAllByTitle("Remove queued prompt")[1]!);
    await waitFor(() => {
      expect(
        appCommandStore(claudeTmuxStore)
          .getState()
          .getQueuedMessages(stateKey)
          .map((message) => message.text),
      ).toEqual(["second queued", "third queued"]);
    });
    expect(screen.queryByText("first queued") === null).toBe(true);
  });

  test("surfaces a parked tmux dispatch error and retries it explicitly", async () => {
    const stateKey = createClaudeTmuxStateKey("env-1", "tab-1");
    const store = appCommandStore(claudeTmuxStore).getState();
    store.setRunning(stateKey, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    store.setBusy(stateKey, true);
    seedQueuedPrompt(store, stateKey, {
      id: "queue-1",
      text: "review the ambiguous submit",
      attachments: [],
    });
    publishTmuxQueueSnapshot(stateKey, {
      requestId: "request-1",
      messageId: "queue-1",
      messageFingerprint: "a".repeat(64),
      message: "Submission may have partially completed. Review the pane before retrying.",
      failedAt: "2026-08-04T10:00:00.000Z",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    const blockedIndicator = await screen.findByRole("button", {
      name: /1 queued prompts blocked: Submission may have partially completed/,
    });
    fireEvent.click(blockedIndicator);
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Review the pane before retrying.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(retryPromptQueueDispatchMock).toHaveBeenCalledWith(
        promptQueueKey("claude-tmux", stateKey),
        { requestId: "request-1", messageFingerprint: "a".repeat(64) },
      );
      expect(
        screen.getByText("+1 queued").closest("button")?.getAttribute("aria-label") === null,
      ).toBe(true);
    });
  });

  test("reports queue dialog mutation failures and keeps the projected queue intact", async () => {
    movePromptQueueMessageMock.mockRejectedValue(new Error("move storage unavailable"));
    removePromptQueueMessageMock.mockRejectedValue(new Error("remove storage unavailable"));
    const stateKey = createClaudeTmuxStateKey("env-1", "tab-1");
    const store = appCommandStore(claudeTmuxStore).getState();
    store.setRunning(stateKey, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    store.setBusy(stateKey, true);
    seedQueuedPrompt(store, stateKey, {
      id: "queue-1",
      text: "first queued",
      attachments: [],
    });
    seedQueuedPrompt(store, stateKey, {
      id: "queue-2",
      text: "second queued",
      attachments: [],
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.click(screen.getByText("+2 queued"));
    fireEvent.click((await screen.findAllByTitle("Move down"))[0]!);
    expect(
      await screen.findByText("Failed to move queued prompt: move storage unavailable"),
    ).toBeTruthy();

    // The owning backend refuses to move the prompt into the draft.
    transfers.refuseMoves(true);
    fireEvent.click(screen.getByText("first queued"));
    expect(
      await screen.findByText(
        "Failed to edit queued prompt: The queue or draft changed, or this prompt cannot be moved. Check both before editing.",
      ),
    ).toBeTruthy();

    fireEvent.click(screen.getAllByTitle("Remove queued prompt")[0]!);
    expect(
      await screen.findByText("Failed to remove queued prompt: remove storage unavailable"),
    ).toBeTruthy();
    expect(
      appCommandStore(claudeTmuxStore)
        .getState()
        .getQueuedMessages(stateKey)
        .map((message) => message.id),
    ).toEqual(["queue-1", "queue-2"]);
  });

  test("interrupt promotes the next queued tmux prompt to the draft", async () => {
    const stateKey = createClaudeTmuxStateKey("env-1", "tab-1");
    const store = appCommandStore(claudeTmuxStore).getState();
    store.setRunning(stateKey, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    store.setBusy(stateKey, true);
    seedQueuedPrompt(store, stateKey, {
      id: "queue-first",
      text: "edit after interrupt",
      attachments: [],
    });
    seedQueuedPrompt(store, stateKey, {
      id: "queue-second",
      text: "stay queued",
      attachments: [],
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.click(screen.getByTitle("Interrupt current response"));

    await waitFor(() => {
      expect(
        (screen.getByPlaceholderText(/Ask Claude anything/) as HTMLTextAreaElement).value,
      ).toBe("edit after interrupt");
      expect(
        appCommandStore(claudeTmuxStore)
          .getState()
          .getQueuedMessages(stateKey)
          .map((m) => m.text),
      ).toEqual(["stay queued"]);
      expect(appCommandStore(claudeTmuxStore).getState().getTab(stateKey).busy).toBe(false);
    });
    expect(interruptSessionMock).toHaveBeenCalledWith("tab-1", "env-1");
    expect(submitMock).not.toHaveBeenCalled();
  });

  test("shows interrupt errors without clearing busy state", async () => {
    interruptSessionMock.mockImplementationOnce(async () => {
      throw new Error("interrupt failed");
    });
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    appCommandStore(claudeTmuxStore).getState().setBusy(TMUX_STATE_KEY, true);

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.click(screen.getByTitle("Interrupt current response"));

    // The owning backend could not confirm the interrupt it sent.
    expect(
      await screen.findByText(
        "PromptQueueActionError: Interrupt unconfirmed. Check the turn and saved draft before continuing.",
      ),
    ).toBeTruthy();
    expect(interruptSessionMock).toHaveBeenCalledWith("tab-1", "env-1");
    expect(appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).busy).toBe(true);
  });

  test("attributes a compacted reply once and dates it from the block's first message", async () => {
    // The tab compacts consecutive assistant messages, keeping the earliest
    // timestamp, so a `user → placeholder → content` turn reaches the renderer
    // as one row whose duration is measured from the placeholder's arrival.
    const messages: ClaudeMessageType[] = [
      {
        id: "msg-user",
        role: "user" as const,
        content: "Question",
        parts: [{ type: "text" as const, content: "Question" }],
        createdAt: "2026-03-07T12:00:00.000Z",
      },
      {
        id: "msg-empty",
        role: "assistant" as const,
        content: "",
        parts: [],
        createdAt: "2026-03-07T12:00:20.000Z",
        modelId: "claude-test-model",
      },
      {
        id: "msg-content",
        role: "assistant" as const,
        content: "Answer",
        parts: [{ type: "text" as const, content: "Answer" }],
        createdAt: "2026-03-07T12:00:45.000Z",
        modelId: "claude-test-model",
      },
    ];
    const current = appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY);
    appCommandStore(claudeTmuxStore).setState({
      tabs: new Map([
        [
          TMUX_STATE_KEY,
          {
            ...current,
            environmentId: "env-1",
            sessionId: "session-1",
            running: true,
            busy: false,
            messages,
          },
        ],
      ]),
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByText("Answer")).toBeTruthy();
    expect(screen.getAllByText("claude-test-model")).toHaveLength(1);
    expect(screen.getByText(/responded in 20s/)).toBeTruthy();
  });

  test("review tabs submit the shared Address all follow-up prompt", async () => {
    const message: ClaudeMessageType = {
      id: "msg-review-complete",
      role: "assistant" as const,
      content: "Review complete",
      parts: [{ type: "text" as const, content: "Review complete" }],
      createdAt: "2026-03-07T12:00:00.000Z",
    };
    const store = appCommandStore(claudeTmuxStore).getState();
    const current = store.getTab(TMUX_STATE_KEY);
    appCommandStore(claudeTmuxStore).setState({
      tabs: new Map([
        [
          TMUX_STATE_KEY,
          {
            ...current,
            environmentId: "env-1",
            sessionId: "session-1",
            running: true,
            busy: false,
            messages: [message],
          },
        ],
      ]),
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
        isReviewTab
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Address all" }));

    // The backend owns the mode switch and the submission, bound to the
    // reviewed session and message; the tab never types the prompt itself.
    await waitFor(() => {
      expect(startReviewedPromptMock).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId: "env-1",
          tabId: "tab-1",
          agent: "claude",
          sessionId: "session-1",
          kind: "tmux-address",
          messageId: "msg-review-complete",
        }),
      );
    });
    expect(submitMock).not.toHaveBeenCalledWith("tab-1", ADDRESS_ALL_REVIEW_PROMPT, "env-1");
  });

  test("submits a first tmux prompt without renderer-owned environment naming", async () => {
    const callOrder: string[] = [];
    renameEnvironmentFromPromptMock.mockImplementationOnce(async () => {
      callOrder.push("rename");
    });
    submitMock.mockImplementationOnce(async () => {
      callOrder.push("submit");
    });
    seedEnvironment();
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    const textarea = screen.getByPlaceholderText(/Ask Claude anything/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Implement the billing export" } });
    fireEvent.click(screen.getByTitle("Send (↵)"));

    await waitFor(() => {
      expect(submitMock).toHaveBeenCalledWith("tab-1", "Implement the billing export", "env-1");
    });
    expect(renameEnvironmentFromPromptMock).not.toHaveBeenCalled();
    expect(callOrder).toEqual(["submit"]);
  });

  test("leaves compact timestamp naming to the tmux backend", async () => {
    seedEnvironment({
      name: "202604151234567",
      branch: "202604151234567",
    });
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    const textarea = screen.getByPlaceholderText(/Ask Claude anything/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Implement the billing export" } });
    fireEvent.click(screen.getByTitle("Send (↵)"));

    await waitFor(() => {
      expect(submitMock).toHaveBeenCalledWith("tab-1", "Implement the billing export", "env-1");
    });
    expect(renameEnvironmentFromPromptMock).not.toHaveBeenCalled();
  });

  test("does not rename a custom-named environment before submitting a tmux prompt", async () => {
    seedEnvironment({ name: "custom-env", branch: "custom-env" });
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    const textarea = screen.getByPlaceholderText(/Ask Claude anything/) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Keep this branch name" } });
    fireEvent.click(screen.getByTitle("Send (↵)"));

    await waitFor(() => {
      expect(submitMock).toHaveBeenCalledWith("tab-1", "Keep this branch name", "env-1");
    });
    expect(renameEnvironmentFromPromptMock).not.toHaveBeenCalled();
  });

  test("renders compacted assistant messages and passes compacted previousMessage", async () => {
    const store = appCommandStore(claudeTmuxStore).getState();
    store.setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    store.applyTranscriptLine(TMUX_STATE_KEY, {
      type: "user",
      uuid: "u1",
      timestamp: "2026-01-01T00:00:00Z",
      message: { role: "user", content: "inspect" },
    });
    store.applyTranscriptLine(TMUX_STATE_KEY, {
      type: "assistant",
      uuid: "a1",
      timestamp: "2026-01-01T00:00:01Z",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu1", name: "Read", input: {} }],
      },
    });
    store.applyTranscriptLine(TMUX_STATE_KEY, {
      type: "assistant",
      uuid: "a2",
      timestamp: "2026-01-01T00:00:02Z",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu2", name: "Grep", input: {} }],
      },
    });
    store.applyTranscriptLine(TMUX_STATE_KEY, {
      type: "assistant",
      uuid: "a3",
      timestamp: "2026-01-01T00:00:03Z",
      message: { role: "assistant", content: "done" },
    });

    await renderHydratedTab();

    const renderedMessages = lastVirtuosoProps?.data ?? [];
    expect(renderedMessages.map((message: { id: string }) => message.id)).toEqual([
      "u1",
      "a1",
      "a1:text-block:1",
    ]);
    expect(
      renderedMessages[1]!.parts.map((part: ClaudeMessageType["parts"][number]) => part.type),
    ).toEqual(["tool-group"]);
    expect(renderedMessages[1]!.parts[0]?.type).toBe("tool-group");
    if (renderedMessages[1]!.parts[0]?.type === "tool-group") {
      expect(
        renderedMessages[1]!.parts[0].parts.map(
          (part: ClaudeMessageType["parts"][number]) => part.toolName,
        ),
      ).toEqual(["Read", "Grep"]);
    }
    expect(
      renderedMessages[2]!.parts.map((part: ClaudeMessageType["parts"][number]) => part.type),
    ).toEqual(["text"]);
    expect(screen.getAllByText("Read").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Grep").length).toBeGreaterThan(0);
    expect(screen.getByText("done")).toBeTruthy();
  });

  test("pins active task-group agents in tmux transcript data and releases them in place on success", async () => {
    const store = appCommandStore(claudeTmuxStore).getState();
    store.setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    store.applyTranscriptLine(TMUX_STATE_KEY, {
      type: "assistant",
      uuid: "assistant-agent",
      timestamp: "2026-01-01T00:00:01Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Parent started" },
          {
            type: "tool_use",
            id: "agent-1",
            name: "Agent",
            input: { description: "Tmux worker" },
          },
          { type: "text", text: "Parent continued" },
        ],
      },
    });
    store.applyTranscriptLine(TMUX_STATE_KEY, {
      type: "assistant",
      uuid: "assistant-later",
      timestamp: "2026-01-01T00:00:30Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Later response" }],
      },
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect((lastVirtuosoProps?.data ?? []).map((message: any) => message.id)).toEqual([
      "assistant-agent",
      "assistant-agent:text-block:2",
      "active-agents",
    ]);

    act(() => {
      store.applyTranscriptLine(TMUX_STATE_KEY, {
        type: "user",
        uuid: "agent-result",
        timestamp: "2026-01-01T00:00:31Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "agent-1",
              content: "done",
              is_error: false,
            },
          ],
        },
      });
    });

    /*
     * The card is released where it was pinned, not back at the launch row it
     * came from: the reader was watching it at the bottom, and dropping it back
     * up the transcript the instant it finishes moves the thing being read.
     */
    await waitFor(() => {
      const renderedMessages = lastVirtuosoProps?.data ?? [];
      expect(renderedMessages.map((message: any) => message.id)).toEqual([
        "assistant-agent",
        "assistant-agent:text-block:2",
        "assistant-agent:text-block:2:settled-agents",
      ]);
      expect(
        renderedMessages.map((message: any) => message.parts.map((part: any) => part.type)),
      ).toEqual([["text"], ["text", "text"], ["task-group"]]);
    });
  });

  test("renders each task tool call with the task list the backend derived", async () => {
    const store = appCommandStore(claudeTmuxStore).getState();
    store.setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });

    // tmux mode derives nothing: the backend that reads the transcript replays
    // the task tools and stamps the resulting list on each result line.
    const applyCall = (
      uuid: string,
      timestamp: string,
      toolUse: Extract<realTmuxClient.TranscriptContent, { type: "tool_use" }>,
      result: string,
      taskSnapshot: unknown,
    ) => {
      store.applyTranscriptLine(TMUX_STATE_KEY, {
        type: "assistant",
        uuid,
        timestamp,
        message: { role: "assistant", content: [toolUse] },
      });
      store.applyTranscriptLine(TMUX_STATE_KEY, {
        type: "user",
        uuid: `${uuid}-result`,
        timestamp,
        taskSnapshots: { [toolUse.id]: taskSnapshot },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolUse.id, content: result }],
        },
      } as Parameters<typeof store.applyTranscriptLine>[1]);
    };

    applyCall(
      "task-create-1",
      "2026-01-01T00:00:01Z",
      {
        type: "tool_use",
        id: "task-create-1",
        name: "TaskCreate",
        input: { subject: "Inspect renderer" },
      },
      "Task #1 created successfully: Inspect renderer",
      {
        items: [{ id: "1", subject: "Inspect renderer", status: "pending" }],
        complete: true,
        changedTaskId: "1",
      },
    );
    applyCall(
      "task-update-1",
      "2026-01-01T00:00:02Z",
      {
        type: "tool_use",
        id: "task-update-1",
        name: "TaskUpdate",
        input: { taskId: "1", status: "completed" },
      },
      "Updated task #1 status",
      {
        items: [{ id: "1", subject: "Inspect renderer", status: "completed" }],
        complete: true,
        changedTaskId: "1",
      },
    );

    await renderHydratedTab();

    const renderedMessages = lastVirtuosoProps?.data ?? [];
    expect(renderedMessages).toHaveLength(1);
    expect(renderedMessages[0]!.parts[0]?.type).toBe("tool-group");
    if (renderedMessages[0]!.parts[0]?.type === "tool-group") {
      const parts = renderedMessages[0]!.parts[0].parts as ClaudeMessageType["parts"];
      // Both calls survive — nothing is collapsed away — and each carries the
      // list as it stood at that point.
      expect(parts.map((part) => part.toolName)).toEqual(["TaskCreate", "TaskUpdate"]);
      expect(parts.at(-1)?.taskSnapshot?.items).toEqual([
        { id: "1", subject: "Inspect renderer", status: "completed" },
      ]);
    }
    expect(screen.getByText("Task Update")).toBeTruthy();
  });

  test("uses absolute navigation when the pane does not expose its highlight", async () => {
    const pane = `
  1. Allow once
  2. Allow this session
  3. Deny

Enter to select · ↑/↓ to navigate · Esc to cancel
`;
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    appCommandStore(claudeTmuxStore)
      .getState()
      .setObservation(TMUX_STATE_KEY, generatedObservation(pane, 1));

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByText("Claude is asking for a choice")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expectSelectionAnswer(2);
    });
  });

  test("shows an error and re-enables selection controls when tmux key submission fails", async () => {
    answerSelectionPromptMock.mockImplementationOnce(async () => {
      throw new Error("tmux unavailable");
    });
    capturePaneMock.mockImplementation(
      async () => `
› 1. No, exit
  2. Yes, I accept

Enter to confirm · Esc to cancel
`,
    );
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    await adoptMockedPaneObservation();

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByText("Claude is asking for a choice")).toBeTruthy();
    const yesButton = screen.getByRole("button", {
      name: /Yes, I accept/,
    }) as HTMLButtonElement;
    fireEvent.click(yesButton);
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    expect(await screen.findByText("Error: tmux unavailable")).toBeTruthy();
    await waitFor(() => {
      expect(yesButton.disabled).toBe(false);
    });
  });

  test("restores a prompt when the backend re-observes it after key submission", async () => {
    capturePaneMock.mockImplementation(
      async () => `
› 1. No, exit
  2. Yes, I accept

Enter to confirm · Esc to cancel
`,
    );
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    await adoptMockedPaneObservation();

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByText("Claude is asking for a choice")).toBeTruthy();
    await waitFor(() => expect(subscribeMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /Yes, I accept/ }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expectSelectionAnswer(1);
      expect(
        appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).observation.prompt,
      ).toBeNull();
    });
    const repeatedObservation = generatedObservation(await capturePaneMock(), 2);
    act(() => {
      if (!subscribedHandler) throw new Error("tmux subscription was not established");
      subscribedHandler({
        kind: "observation",
        tab_id: "tab-1",
        environment_id: "env-1",
        session_id: "session-1",
        observation: repeatedObservation,
      });
    });
    expect(appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).observation).toEqual(
      repeatedObservation,
    );
    expect(screen.getByText("Claude is asking for a choice")).toBeTruthy();
  });

  test("defaults to navigate mode when no input-mode hint is present", async () => {
    capturePaneMock.mockImplementation(
      async () => `
  1. Kill stale tmux before launch (Recommended)
› 2. Always kill before launch

Enter to select · Esc to cancel
`,
    );
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    await adoptMockedPaneObservation();

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    expect(await screen.findByText("Claude is asking for a choice")).toBeTruthy();

    // Submitting the already-selected option should send only Enter (delta = 0).
    fireEvent.click(screen.getByRole("button", { name: /Always kill before launch/ }));
    expect(answerSelectionPromptMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Submit" }));

    await waitFor(() => {
      expectSelectionAnswer(1);
    });
  });

  test("restores unfinished plan feedback after the tmux tab remounts", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    appCommandStore(claudeTmuxStore)
      .getState()
      .addPendingPlan(TMUX_STATE_KEY, {
        eventId: "plan-remount",
        plan: "Keep the pending plan",
        planFilePath: null,
        allowedPrompts: [],
        toolInput: { plan: "Keep the pending plan" },
        payload: {},
        receivedAt: new Date().toISOString(),
      });

    const view = renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.change(screen.getByPlaceholderText("What should Claude change?"), {
      target: { value: "Preserve this unfinished feedback" },
    });

    view.unmount();
    await renderHydratedTab();

    expect(
      (screen.getByPlaceholderText("What should Claude change?") as HTMLTextAreaElement).value,
    ).toBe("Preserve this unfinished feedback");
  });

  test("keeps a plan pending when its response cannot be delivered", async () => {
    appCommandStore(claudeTmuxStore).getState().setRunning(TMUX_STATE_KEY, true, {
      environmentId: "env-1",
      sessionId: "session-1",
    });
    appCommandStore(claudeTmuxStore)
      .getState()
      .addPendingPlan(TMUX_STATE_KEY, {
        eventId: "plan-retry",
        plan: "Retryable plan",
        planFilePath: null,
        allowedPrompts: [],
        toolInput: { plan: "Retryable plan" },
        payload: {},
        receivedAt: new Date().toISOString(),
      });
    replyHookMock.mockImplementationOnce(async () => {
      throw new Error("bridge down");
    });

    renderInAppCommandScope(
      <ClaudeTmuxChatTab
        tabId="tab-1"
        data={{ environmentId: "env-1", containerId: "container-1" }}
        isActive
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve plan" }));

    expect(await screen.findByText("Error: bridge down")).toBeTruthy();
    expect(
      appCommandStore(claudeTmuxStore).getState().getTab(TMUX_STATE_KEY).pendingPlans,
    ).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Approve plan" })).toBeTruthy();
  });
});
