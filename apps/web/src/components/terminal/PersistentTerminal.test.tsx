import { KeyboardShortcutsDialog } from "@/components/layout/KeyboardShortcutsDialog";
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { InAppCommandScope, renderInAppCommandScope } from "@/test/render-in-node-scope";
import { render } from "@testing-library/react";
import { StrictMode, useCallback, useState } from "react";
import * as realSessionStore from "@/stores/sessionStore";
import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import * as realTerminalPortalStore from "@/stores/terminalPortalStore";
import * as realClipboardImagePaste from "@/hooks/useClipboardImagePaste";
import { invoke } from "@/lib/native/backend";
import { startOpenEnvironmentSeed } from "@/lib/open-environment-seed";
import { appCommandScope } from "@/lib/node-scope-slots";
import { createTerminalResumeSlot } from "@/lib/terminal-resume-cursor";
import { TERMINAL_RESIZE_INTERVAL_MS } from "@/lib/terminal-resize-coalescer";
import { disposeBackgroundWriteScheduler } from "@/lib/terminal-background-writes";
import { bindOsc52ClipboardGestures, installOsc52ClipboardHandler } from "@/lib/terminal-osc52";
import { mockReadText, mockWriteText } from "../../../../../tests/mocks/clipboard";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import {
  emitViewportChange,
  restoreMatchMedia,
  setMobileViewport,
} from "../../../../../tests/mocks/match-media";
import {
  installControlledTimeout,
  type ControlledTimeout,
} from "../../../../../tests/helpers/controlled-timeout";

// Mock modules that require a real backend runtime or have side effects.
// IMPORTANT: Do NOT mock @/stores (barrel) or @/lib/backend here — doing so
// pollutes the Bun module cache and breaks other test files that share
// those modules.  Instead we use the real stores with controlled state and
// let @/lib/backend fall through to the global @/lib/native/backend mock
// registered in tests/setup.ts.

// @/lib/native/clipboard is centrally mocked in tests/setup.ts.

const resizeMock = mock(async (_cols: number, _rows: number) => true);
const claimSizeMock = mock(async (_cols: number, _rows: number) => true);
const connectMock = mock(async () => {});
const reconnectMock = mock(async () => {});
const writeMock = mock(async (_data: string) => {});
const markBootstrappedMock = mock((_sessionId: string) => true);
const invokeMock = invoke as ReturnType<typeof mock>;
const bootstrapWrites = (): string[] =>
  invokeMock.mock.calls
    .filter(([command]) => command === "bootstrap_terminal_session")
    .map(([, args]) => (args as { data: string }).data);
let portalTerminal: MockTerminal | undefined;
let terminalOnData: ((data: Uint8Array) => void) | undefined;
let terminalInputHandler: ((data: string) => void) | undefined;
let terminalOscHandler: ((data: string) => boolean) | undefined;
let terminalInputDisposables: Array<{ dispose: ReturnType<typeof mock> }> = [];
let terminalKeyHandler: ((event: KeyboardEvent) => boolean) | undefined;
type MockUseTerminalOptions = {
  containerId?: string | null;
  onData?: (data: Uint8Array) => void;
  onReplay?: (
    data: Uint8Array,
    metadata: {
      preserveExisting: boolean;
      append?: boolean;
      degraded?: "snapshot-error" | "truncated";
      error?: string;
    },
  ) => void;
  resumeSlot?: unknown;
  terminalKey?: string;
  user?: string;
  existingSessionId?: string | null;
  replayOutputBuffer?: boolean;
  attachExistingOnly?: boolean;
  trackEnvironmentActivity?: boolean;
  onReconnectRequest?: () => void;
};
let lastUseTerminalOptions: MockUseTerminalOptions | undefined;
let useTerminalOptionsHistory: MockUseTerminalOptions[] = [];
let useTerminalSessionId: string | null = "session-1";
let useTerminalIsConnected = true;
let useTerminalIsConnecting = false;
let useTerminalBootstrapped = false;
let clipboardImagePasteOptions:
  | {
      onImageSaved: (filePath: string) => Promise<void>;
      onError: (message: string) => void;
    }
  | undefined;
const composeBarPropsMock = mock(
  (_props: { environmentId?: string; sessionKey: string; className?: string }) => {},
);
let composeBarOptions:
  | {
      isOpen: boolean;
      onSend: (
        images: Array<{
          id: string;
          dataUrl: string;
          base64Data: string;
          width: number;
          height: number;
        }>,
        text: string,
      ) => Promise<void>;
      showAddressAll?: boolean;
      onAddressAll?: () => void;
      className?: string;
    }
  | undefined;

mock.module("@/hooks/useTerminal", () => ({
  useTerminal: (options: MockUseTerminalOptions) => {
    const [locallyBootstrapped, setLocallyBootstrapped] = useState<{
      sessionId: string;
      containerId?: string | null;
    } | null>(null);
    const markBootstrapped = useCallback(
      (sessionId: string) => {
        const accepted = markBootstrappedMock(sessionId);
        if (accepted) setLocallyBootstrapped({ sessionId, containerId: options.containerId });
        return accepted;
      },
      [options.containerId],
    );
    lastUseTerminalOptions = options;
    useTerminalOptionsHistory.push(options);
    terminalOnData = options.onData;
    return {
      sessionId: useTerminalSessionId,
      bootstrapped:
        useTerminalBootstrapped ||
        (locallyBootstrapped?.sessionId === useTerminalSessionId &&
          locallyBootstrapped?.containerId === options.containerId),
      isConnected: useTerminalIsConnected,
      isConnecting: useTerminalIsConnecting,
      error: null,
      connect: connectMock,
      disconnect: mock(async () => {}),
      reconnect: reconnectMock,
      markBootstrapped,
      resize: resizeMock,
      claimSize: claimSizeMock,
      write: writeMock,
    };
  },
}));

mock.module("@/hooks/useAgentState", () => ({
  useAgentState: () => {},
}));

const realClipboardImagePasteSnapshot = { ...realClipboardImagePaste };
mock.module("@/hooks/useClipboardImagePaste", () => ({
  useClipboardImagePaste: (options: {
    onImageSaved: (filePath: string) => Promise<void>;
    onError: (message: string) => void;
  }) => {
    clipboardImagePasteOptions = options;
  },
}));

// @/lib/terminal-paste is NOT mocked — let the real module load.
// Its clipboard dependency is centrally mocked in tests/setup.ts.

// --- Stores that need custom mock behavior (unique paths, no conflicts) ---

const persistentSessionStore = {
  createSession: mock(async () => ({ id: "persistent-1" })),
  updateSessionActivity: mock(async () => {}),
  getSessionsByEnvironment: (_envId: string): Record<string, unknown>[] => [],
  updateSessionStatus: mock(async () => {}),
  isLoadingEnvironment: () => false,
  loadSessionsForEnvironment: mock(async (environmentId: string) => {
    const current = persistentSessionStore.sessionSnapshotGenerations.get(environmentId) ?? 0;
    const generations = new Map(persistentSessionStore.sessionSnapshotGenerations);
    generations.set(environmentId, current + 1);
    persistentSessionStore.sessionSnapshotGenerations = generations;
  }),
  // Functions used by useEnvironments.ts (must be present to avoid undefined errors)
  disconnectEnvironmentSessions: mock(async () => {}),
  deleteSessionsByEnvironment: mock(async () => {}),
  deleteSession: mock(async () => {}),
  saveSessionBuffer: mock(async () => {}),
  loadSessionBuffer: mock(async (): Promise<string | null> => null),
  syncSessionsWithContainer: mock(async () => {}),
  renameSession: mock(async () => {}),
  reorderSessions: mock(async () => {}),
  clearAllSessions: mock(() => {}),
  setError: mock(() => {}),
  addSession: mock(() => {}),
  updateSession: mock(() => {}),
  removeSession: mock(() => {}),
  getSession: mock(() => undefined),
  sessions: new Map(),
  loadingEnvironments: new Set(),
  sessionSnapshotGenerations: new Map([["env-1", 1]]),
  error: null,
};

const realSessionStoreSnapshot = { ...realSessionStore };
const realTerminalPortalStoreSnapshot = { ...realTerminalPortalStore };
// The component reads the store through narrow selectors, so the mock has to
// honor them — and through `getState()`, which the session-list retry uses to
// ask whether a snapshot actually landed.
const useSessionStoreMock = Object.assign(
  (selector?: (state: typeof persistentSessionStore) => unknown) =>
    selector ? selector(persistentSessionStore) : persistentSessionStore,
  { getState: () => persistentSessionStore },
);
// The component's imperative reads go through its scope's instance of the
// def (plan item 3010), so the def's state is the same mock object.
const sessionStoreMock = defineScopedStore<typeof persistentSessionStore>(
  "session-test-mock",
  () => () => persistentSessionStore,
);
mock.module("@/stores/sessionStore", () => ({
  sessionStore: sessionStoreMock,
  useSessionStore: useSessionStoreMock,
}));

afterAll(() => {
  mock.module("@/stores/sessionStore", () => realSessionStoreSnapshot);
  mock.module("@/stores/terminalPortalStore", () => realTerminalPortalStoreSnapshot);
  mock.module("@/hooks/useClipboardImagePaste", () => realClipboardImagePasteSnapshot);
  restoreMatchMedia();
});

let storedContainerElement: HTMLDivElement;
let portalTerminalIsOpened = true;

const portalStoreActions = {
  markTerminalOpened: mock(() => {
    portalTerminalIsOpened = true;
  }),
  setTerminalContainer: mock(
    (_nodeId: string, _environmentId: string, _tabId: string, containerElement: HTMLDivElement) => {
      storedContainerElement = containerElement;
    },
  ),
  setTerminalPane: mock(() => {}),
  recreateTerminal: mock(() => null),
  clearTerminalsForEnvironment: mock(() => {}),
  disposeTerminal: mock(() => {}),
};

/** The component selects actions as well as data, so both live in the state. */
const portalStoreState = () => ({
  ...portalStoreActions,
  terminals: new Map([
    [
      "env-1::tab-1",
      {
        containerElement: storedContainerElement,
        isOpened: portalTerminalIsOpened,
      },
    ],
  ]),
});

const useTerminalPortalStoreMock = (<T,>(
  selector?: (state: ReturnType<typeof portalStoreState>) => T,
) => {
  if (!selector) {
    return portalStoreActions;
  }

  return selector(portalStoreState());
}) as any;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

// The component's own backoffs: the connection and session-list retries start
// at 250 ms and double (the connection gives up after its third attempt), and
// each launch attempt waits 300 ms. Tests that exercise them control these
// delays instead of sleeping through them, which also turns a quiet-window
// sleep into evidence: an advanced clock with nothing armed cannot fire later.
const FIRST_RETRY_MS = 250;
const SECOND_RETRY_MS = 500;
const THIRD_RETRY_MS = 1000;
const BOOTSTRAP_DELAY_MS = 300;
/** The visibility redraw's last refit, armed once its PTY size bounce has finished. */
const REDRAW_FINAL_REFRESH_MS = 50;
/** For async queries while the 1 s clock (Testing Library's default timeout) is controlled. */
const QUERY_TIMEOUT = { timeout: 2_000 };

type TerminalClocks = {
  at: (delayMs: number) => ControlledTimeout;
  /** Timers armed across every controlled delay. */
  pending: () => number;
  restore: () => void;
};

let terminalClocks: TerminalClocks | undefined;

/** Installed before rendering; afterEach restores real time after cleanup. */
function installTerminalClocks(...delays: number[]): TerminalClocks {
  const clocks = new Map(
    delays.map((delayMs) => [
      delayMs,
      installControlledTimeout(delayMs, { label: `PersistentTerminal ${delayMs} ms backoff` }),
    ]),
  );
  terminalClocks = {
    at: (delayMs) => {
      const clock = clocks.get(delayMs);
      if (!clock) throw new Error(`No controlled clock at ${delayMs} ms`);
      return clock;
    },
    pending: () => Array.from(clocks.values()).reduce((sum, c) => sum + c.pendingCount(), 0),
    restore: () => {
      // Each install wraps the previous one's setTimeout; unwind in reverse.
      for (const clock of Array.from(clocks.values()).reverse()) clock.restore();
    },
  };
  return terminalClocks;
}

/** Drains the promise chains and React work already in motion. */
async function settleTerminal(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Lets the next launch attempt go out: waits for it to be scheduled, then fires it. */
async function releaseBootstrapAttempt(clocks: TerminalClocks): Promise<void> {
  const clock = clocks.at(BOOTSTRAP_DELAY_MS);
  await waitFor(() => expect(clock.pendingCount()).toBe(1));
  await advanceClock(clock);
}

/** Fires the timers armed at one controlled delay, then settles what they started. */
async function advanceClock(clock: ControlledTimeout): Promise<number> {
  let ran = 0;
  await act(async () => {
    ran = clock.advance();
  });
  await settleTerminal();
  return ran;
}

function interceptDisconnectedNoticeTimer() {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const handle = 910_003;
  let callback: (() => void) | undefined;
  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 3_000 && typeof handler === "function") {
      callback = () => handler(...args);
      return handle;
    }
    return Reflect.apply(originalSetTimeout, globalThis, [handler, delay, ...args]) as never;
  }) as unknown as typeof globalThis.setTimeout;
  globalThis.clearTimeout = ((timer: unknown) => {
    if (timer === handle) {
      callback = undefined;
      return;
    }
    Reflect.apply(originalClearTimeout, globalThis, [timer]);
  }) as typeof globalThis.clearTimeout;
  return {
    hasTimer: () => callback !== undefined,
    fire: () => {
      const pending = callback;
      callback = undefined;
      pending?.();
    },
    restore: () => {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    },
  };
}

useTerminalPortalStoreMock.getState = () => ({
  ...portalStoreActions,
  getTerminal: () => ({ terminal: portalTerminal }),
  terminals: new Map(),
});

mock.module("@/stores/terminalPortalStore", () => ({
  createTerminalKey: (_nodeId: string, environmentId: string, tabId: string) =>
    `${environmentId}::${tabId}`,
  useTerminalPortalStore: useTerminalPortalStoreMock,
}));

mock.module("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => children,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => children,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuItem: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuSeparator: () => null,
}));

mock.module("@/components/terminal/ComposeBar", () => ({
  ComposeBar: ({
    environmentId,
    sessionKey,
    isOpen,
    onSend,
    showAddressAll,
    onAddressAll,
    className,
  }: {
    environmentId?: string;
    sessionKey: string;
    isOpen: boolean;
    onSend: (
      images: Array<{
        id: string;
        dataUrl: string;
        base64Data: string;
        width: number;
        height: number;
      }>,
      text: string,
    ) => Promise<void>;
    showAddressAll?: boolean;
    onAddressAll?: () => void;
    className?: string;
  }) => {
    composeBarPropsMock({ environmentId, sessionKey, className });
    composeBarOptions = { isOpen, onSend, showAddressAll, onAddressAll, className };
    return showAddressAll ? (
      <button type="button" onClick={onAddressAll}>
        Address all
      </button>
    ) : null;
  },
}));

// --- Real stores: import directly and control via setState in beforeEach ---
import { createSessionKey, terminalSessionStore } from "@/stores/terminalSessionStore";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { ADDRESS_ALL_REVIEW_PROMPT } from "@orkestrator/protocol/git-workflow-prompts";
import { ROOT_TERMINAL_USER } from "@/constants/terminal";
import { createXtermTerminal } from "@/lib/terminal-xterm";
import { appCommandStore } from "@/test/app-command-store";

const { PersistentTerminal } = await import("./PersistentTerminal");

type MockTerminal = {
  cols: number;
  rows: number;
  modes: {
    applicationCursorKeysMode: boolean;
  };
  options: Record<string, unknown>;
  refresh: ReturnType<typeof mock>;
  focus: ReturnType<typeof mock>;
  loadAddon: ReturnType<typeof mock>;
  hasSelection: ReturnType<typeof mock>;
  getSelection: ReturnType<typeof mock>;
  selectAll: ReturnType<typeof mock>;
  onSelectionChange: ReturnType<typeof mock>;
  onData: ReturnType<typeof mock>;
  input: ReturnType<typeof mock>;
  attachCustomKeyEventHandler: ReturnType<typeof mock>;
  open: ReturnType<typeof mock>;
  clear: ReturnType<typeof mock>;
  reset: ReturnType<typeof mock>;
  write: ReturnType<typeof mock>;
  scrollToBottom: ReturnType<typeof mock>;
  parser: {
    registerOscHandler: ReturnType<typeof mock>;
  };
};

const findAddon = {
  onDidChangeResults: mock(
    (listener: (event: { resultIndex: number; resultCount: number }) => void) => {
      findResultsListener = listener;
      return {
        dispose: () => {
          if (findResultsListener === listener) findResultsListener = undefined;
        },
      };
    },
  ),
  findNext: mock((_term: string) => true),
  findPrevious: mock((_term: string) => true),
  clearDecorations: mock(() => {}),
};
let findResultsListener:
  ((event: { resultIndex: number; resultCount: number }) => void) | undefined;
mock.module("@xterm/addon-search", () => ({
  SearchAddon: class {
    constructor() {
      return findAddon;
    }
  },
}));

function createMockTerminal(): MockTerminal {
  return {
    cols: 80,
    rows: 24,
    modes: {
      applicationCursorKeysMode: false,
    },
    options: {
      fontSize: 14,
      theme: {},
      scrollback: 5000,
      fontFamily: "Fira Code",
    },
    refresh: mock(() => {}),
    focus: mock(() => {}),
    loadAddon: mock(() => {}),
    hasSelection: mock(() => false),
    getSelection: mock(() => ""),
    selectAll: mock(() => {}),
    onSelectionChange: mock(() => ({ dispose: mock(() => {}) })),
    onData: mock((handler: (data: string) => void) => {
      terminalInputHandler = handler;
      const disposable = { dispose: mock(() => {}) };
      terminalInputDisposables.push(disposable);
      return disposable;
    }),
    input: mock((data: string) => terminalInputHandler?.(data)),
    attachCustomKeyEventHandler: mock((handler: (event: KeyboardEvent) => boolean) => {
      terminalKeyHandler = handler;
    }),
    open: mock(() => {}),
    clear: mock(() => {}),
    reset: mock(() => {}),
    write: mock((_data: unknown, callback?: () => void) => callback?.()),
    scrollToBottom: mock(() => {}),
    parser: {
      registerOscHandler: mock((_: number, handler: (data: string) => boolean) => {
        terminalOscHandler = handler;
        return { dispose: mock(() => {}) };
      }),
    },
  };
}

/**
 * Creates mock terminal data. Uses structural typing — the mock satisfies the
 * PersistentTerminalData interface shape without importing the real xterm types.
 */
function createTerminalData(options?: {
  containerId?: string | null;
  environmentId?: string;
  serializedBuffer?: string;
  /** `false` for an xterm created by this page load (a reload), not one being remounted. */
  isOpened?: boolean;
}) {
  storedContainerElement = document.createElement("div");
  const xtermNode = document.createElement("div");
  xtermNode.className = "xterm";
  storedContainerElement.appendChild(xtermNode);

  portalTerminal = createMockTerminal();
  return {
    nodeId: "bk_persistent-terminal-node",
    tabId: "tab-1",
    containerId: options?.containerId ?? "container-1",
    environmentId: options?.environmentId ?? "env-1",
    terminal: portalTerminal,
    fitAddon: { fit: mock(() => {}) },
    serializeAddon: { serialize: mock(() => options?.serializedBuffer ?? "") },
    webLinksAddon: {},
    portalElement: document.createElement("div"),
    containerElement: storedContainerElement,
    currentPaneId: "pane-1",
    isOpened: options?.isOpened ?? true,
  } as unknown as Parameters<typeof PersistentTerminal>[0]["terminalData"];
}

const originalSetTerminalSession = appCommandStore(terminalSessionStore).getState().setSession;

/** Keep a fresh PTY from becoming a restored-session shortcut during readiness assertions. */
function holdSessionPersistence(): void {
  appCommandStore(terminalSessionStore).setState({ setSession: mock(() => {}) });
}

describe("PersistentTerminal", () => {
  beforeEach(() => {
    composeBarPropsMock.mockClear();
    setMobileViewport(false);
    portalTerminalIsOpened = true;
    cleanup();
    resizeMock.mockReset();
    resizeMock.mockImplementation(async () => true);
    claimSizeMock.mockReset();
    claimSizeMock.mockImplementation(async () => true);
    connectMock.mockReset();
    connectMock.mockImplementation(async () => {});
    reconnectMock.mockReset();
    reconnectMock.mockImplementation(async () => {});
    writeMock.mockClear();
    markBootstrappedMock.mockClear();
    markBootstrappedMock.mockImplementation(() => true);
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string) =>
      command === "bootstrap_terminal_session"
        ? { bootstrapped: true, delivered: true, duplicate: false }
        : undefined,
    );
    terminalOnData = undefined;
    terminalInputHandler = undefined;
    terminalOscHandler = undefined;
    terminalInputDisposables = [];
    terminalKeyHandler = undefined;
    lastUseTerminalOptions = undefined;
    useTerminalOptionsHistory = [];
    useTerminalSessionId = "session-1";
    useTerminalIsConnected = true;
    useTerminalIsConnecting = false;
    useTerminalBootstrapped = false;
    clipboardImagePasteOptions = undefined;
    composeBarOptions = undefined;
    mockReadText.mockReset();
    mockReadText.mockImplementation(() => Promise.resolve(""));
    mockWriteText.mockClear();
    portalStoreActions.markTerminalOpened.mockClear();
    portalStoreActions.setTerminalContainer.mockClear();
    portalStoreActions.setTerminalPane.mockClear();
    portalStoreActions.recreateTerminal.mockClear();
    persistentSessionStore.createSession.mockClear();
    persistentSessionStore.updateSessionActivity.mockClear();
    persistentSessionStore.updateSessionStatus.mockClear();
    persistentSessionStore.loadSessionsForEnvironment.mockClear();
    // mockClear leaves the implementation in place, and the retry tests below
    // install a failing one, so reset it rather than leaking it into siblings.
    persistentSessionStore.loadSessionsForEnvironment.mockImplementation(async (environmentId) => {
      const current = persistentSessionStore.sessionSnapshotGenerations.get(environmentId) ?? 0;
      const generations = new Map(persistentSessionStore.sessionSnapshotGenerations);
      generations.set(environmentId, current + 1);
      persistentSessionStore.sessionSnapshotGenerations = generations;
    });
    persistentSessionStore.saveSessionBuffer.mockClear();
    persistentSessionStore.loadSessionBuffer.mockClear();
    persistentSessionStore.loadSessionBuffer.mockImplementation(
      async (): Promise<string | null> => null,
    );
    persistentSessionStore.getSessionsByEnvironment = () => [];
    persistentSessionStore.sessionSnapshotGenerations = new Map([["env-1", 1]]);

    // Reset real stores to controlled state
    appCommandStore(terminalSessionStore).setState({
      sessions: new Map(),
      composeDraftText: new Map(),
      composeDraftImages: new Map(),
    });

    appCommandStore(configStore).setState({
      config: {
        version: "1.0",
        global: {
          containerResources: { cpuCores: 2, memoryGb: 4 },
          envFilePatterns: [],
          allowedDomains: [],
          agentSettings: {
            defaultAgent: "claude",
            platforms: {
              opencode: { model: "", mode: "terminal" },
              codex: { model: "", reasoningEffort: "medium", mode: "native" },
              claude: { mode: "terminal", claudeNativeBackend: "sdk" },
            },
          },
          terminalAppearance: {
            fontFamily: "Fira Code",
            fontSize: 14,
            backgroundColor: "#000000",
          },
          terminalScrollback: 5000,
        },
        repositories: {},
      },
    });

    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-1",
          projectId: "project-1",
          name: "test-env",
          branch: "main",
          containerId: "container-1",
          status: "running",
          prUrl: null,
          prState: null,
          hasMergeConflicts: null,
          createdAt: "2024-01-01T00:00:00.000Z",
          networkAccessMode: "restricted",
          order: 0,
          environmentType: "containerized",
        },
      ],
      isLoading: false,
      error: null,
      deletingEnvironments: new Set<string>(),
    });

    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-1",
          {
            root: {
              kind: "leaf",
              id: "pane-1",
              tabs: [{ id: "tab-1", type: "claude" }],
              activeTabId: "tab-1",
            },
            activePaneId: "stale-pane",
            containerId: "container-1",
          },
        ],
        [
          "env-2",
          {
            root: {
              kind: "leaf",
              id: "pane-2",
              tabs: [{ id: "tab-2", type: "plain" }],
              activeTabId: "tab-2",
            },
            activePaneId: "pane-2",
            containerId: "container-2",
          },
        ],
      ]),
      activeEnvironmentId: "env-2",
    });
  });

  afterEach(() => {
    disposeBackgroundWriteScheduler();
    cleanup();
    appCommandStore(terminalSessionStore).setState({ setSession: originalSetTerminalSession });
    terminalClocks?.restore();
    terminalClocks = undefined;
    delete window.orkestrator;
  });

  it("applies scrollback changes to the terminal that is already mounted", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );
    expect(terminal.options.scrollback).toBe(5000);
    act(() =>
      appCommandStore(configStore).getState().updateGlobalConfig({ terminalScrollback: 7000 }),
    );
    await waitFor(() => expect(terminal.options.scrollback).toBe(7000));
  });

  it("publishes geometry for a visible non-focused split pane in the focused window", async () => {
    const originalHasFocus = document.hasFocus;
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true });
    window.orkestrator = { isolatedViewState: true } as Window["orkestrator"];
    try {
      renderInAppCommandScope(
        <PersistentTerminal
          terminalData={createTerminalData()}
          tabId="tab-1"
          tabType="plain"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive
          isFocused={false}
          isFirstTab={false}
          paneId="pane-1"
        />,
      );

      await waitFor(() => expect(resizeMock).toHaveBeenCalledWith(80, 24));
    } finally {
      Object.defineProperty(document, "hasFocus", {
        configurable: true,
        value: originalHasFocus,
      });
    }
  });

  it("suppresses every regular-terminal geometry path in a background window", async () => {
    const originalHasFocus = document.hasFocus;
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
    window.orkestrator = { isolatedViewState: true } as Window["orkestrator"];
    const terminalData = createTerminalData();
    // Reattaching the opened terminal runs the visibility redraw, which bounces
    // the PTY size and only then arms its final refit. The armed timer is the
    // signal that the bounce is over; running it covers the refit as well.
    const finalRefresh = installControlledTimeout(REDRAW_FINAL_REFRESH_MS, {
      label: "PersistentTerminal visibility redraw final refresh",
    });
    try {
      renderInAppCommandScope(
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType="plain"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive
          isFocused={false}
          isFirstTab={false}
          paneId="pane-1"
        />,
      );

      await waitFor(() => expect(terminalData.fitAddon.fit).toHaveBeenCalled());
      await waitFor(() => expect(finalRefresh.pendingCount()).toBe(1));
      await advanceClock(finalRefresh);
      expect(resizeMock).not.toHaveBeenCalled();
    } finally {
      finalRefresh.restore();
      Object.defineProperty(document, "hasFocus", {
        configurable: true,
        value: originalHasFocus,
      });
    }
  });

  it("does not force a redraw when opening a fresh terminal already visible", async () => {
    portalTerminalIsOpened = false;
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      const resizeCalls = resizeMock.mock.calls as unknown as Array<[number, number]>;
      expect(resizeCalls.some(([cols, rows]) => cols === 80 && rows === 25)).toBe(false);
    });
  });

  it("forces a redraw when an opened terminal DOM is reattached on mount", async () => {
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(resizeMock).toHaveBeenCalledWith(80, 25);
      expect(resizeMock).toHaveBeenCalledWith(80, 24);
    });
  });

  it("forces a redraw when the DOM node is reattached without a remount", async () => {
    const props = {
      terminalData: createTerminalData(),
      tabId: "tab-1",
      tabType: "claude" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
    };
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);

    await waitFor(() => {
      expect(resizeMock).toHaveBeenCalledWith(80, 25);
    });
    resizeMock.mockClear();

    // A pane move recreates the portal target: the xterm container is detached
    // and the tab is handed a new pane id, with no unmount in between. None of
    // the visibility inputs change, so only the reattach can trigger the redraw.
    storedContainerElement.remove();
    view.rerender(<PersistentTerminal {...props} paneId="pane-2" />);

    await waitFor(() => {
      expect(resizeMock).toHaveBeenCalledWith(80, 25);
      expect(resizeMock).toHaveBeenCalledWith(80, 24);
    });
  });

  it("does not repeat the redraw while the DOM node stays put", async () => {
    const props = {
      terminalData: createTerminalData(),
      tabId: "tab-1",
      tabType: "claude" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
    };
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);

    await waitFor(() => {
      expect(resizeMock).toHaveBeenCalledWith(80, 25);
    });
    resizeMock.mockClear();

    view.rerender(<PersistentTerminal {...props} isFocused={false} />);
    await act(async () => {
      await Promise.resolve();
    });

    const bounced = (resizeMock.mock.calls as unknown as Array<[number, number]>).some(
      ([cols, rows]) => cols === 80 && rows === 25,
    );
    expect(bounced).toBe(false);
  });

  it("opens and registers a fresh xterm container before connecting", async () => {
    portalTerminalIsOpened = false;
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;

    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(terminal.open).toHaveBeenCalledTimes(1);
      expect(portalStoreActions.markTerminalOpened).toHaveBeenCalledWith(
        "bk_persistent-terminal-node",
        "env-1",
        "tab-1",
      );
      expect(portalStoreActions.setTerminalContainer).toHaveBeenCalledWith(
        "bk_persistent-terminal-node",
        "env-1",
        "tab-1",
        expect.any(HTMLDivElement),
      );
      expect(connectMock).toHaveBeenCalledTimes(1);
    });
    const openedContainer = terminal.open.mock.calls[0]?.[0] as HTMLElement;
    expect(openedContainer.parentElement).toBe(
      Array.from(view.container.querySelectorAll("div")).find((element) =>
        element.className.includes("absolute inset-x-0 top-0"),
      ) ?? null,
    );
  });

  it("retries the terminal connection after the Strict Mode mount probe cancels it", async () => {
    portalTerminalIsOpened = false;
    useTerminalIsConnected = false;
    let resolveFirstAttempt: () => void = () => {};
    let resolveSecondAttempt: () => void = () => {};
    connectMock
      .mockImplementationOnce(
        async () =>
          new Promise<void>((resolve) => {
            resolveFirstAttempt = resolve;
          }),
      )
      .mockImplementationOnce(
        async () =>
          new Promise<void>((resolve) => {
            resolveSecondAttempt = resolve;
          }),
      );
    const clocks = installTerminalClocks(FIRST_RETRY_MS, SECOND_RETRY_MS);

    render(
      <StrictMode>
        <InAppCommandScope>
          <PersistentTerminal
            terminalData={createTerminalData()}
            tabId="tab-1"
            tabType="plain"
            containerId="container-1"
            environmentId="env-1"
            isEnvironmentVisible
            isActive
            isFocused
            isFirstTab={false}
            paneId="pane-1"
          />
        </InAppCommandScope>
      </StrictMode>,
    );

    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(2));

    // The cancelled probe and its replacement have the same target string. A
    // target-only completion guard would let the stale first promise clear the
    // second attempt's in-flight marker and start an overlapping third call.
    await act(async () => {
      resolveFirstAttempt();
    });
    await settleTerminal();
    // Neither an immediate call nor a backoff retry: run any armed retry.
    await advanceClock(clocks.at(FIRST_RETRY_MS));
    await advanceClock(clocks.at(SECOND_RETRY_MS));
    expect(connectMock).toHaveBeenCalledTimes(2);

    useTerminalIsConnected = true;
    await act(async () => {
      resolveSecondAttempt();
      await Promise.resolve();
    });
  });

  it("uses the fallback connection for an already-open disconnected terminal", async () => {
    useTerminalIsConnected = false;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(1));
  });

  it("cancels a pending retry when the terminal target changes", async () => {
    useTerminalIsConnected = false;
    connectMock.mockImplementation(async () => {
      if (connectMock.mock.calls.length >= 2) {
        useTerminalIsConnected = true;
      }
    });
    const terminalData = createTerminalData();
    const props = {
      terminalData,
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
    };
    const clocks = installTerminalClocks(FIRST_RETRY_MS, SECOND_RETRY_MS);
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);

    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(1));

    // useTerminal sets this true while probing the backend, then false when the
    // attempt settles. The retry is delayed, so changing targets first must
    // cancel it and spend the next call on the replacement target.
    useTerminalIsConnecting = true;
    view.rerender(<PersistentTerminal {...props} />);
    useTerminalIsConnecting = false;
    view.rerender(<PersistentTerminal {...props} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(clocks.at(FIRST_RETRY_MS).pendingCount()).toBe(1);

    useTerminalSessionId = "replacement-session";
    act(() => {
      appCommandStore(terminalSessionStore)
        .getState()
        .setSession(createSessionKey("container-1", "tab-1", "env-1"), {
          sessionId: "replacement-session",
        });
    });
    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(2));
    await settleTerminal();
    // The first target's retry was cancelled, not merely outrun.
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(FIRST_RETRY_MS));
    await advanceClock(clocks.at(SECOND_RETRY_MS));
    expect(connectMock).toHaveBeenCalledTimes(2);
  });

  it("recovers from a transient failure against the same terminal target", async () => {
    useTerminalIsConnected = false;
    let attempt = 0;
    connectMock.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        return;
      }
      useTerminalIsConnected = true;
    });
    const clocks = installTerminalClocks(FIRST_RETRY_MS, SECOND_RETRY_MS);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(clocks.at(FIRST_RETRY_MS).pendingCount()).toBe(1));
    expect(connectMock).toHaveBeenCalledTimes(1);
    await advanceClock(clocks.at(FIRST_RETRY_MS));
    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(2));
    expect(useTerminalIsConnected).toBe(true);

    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(SECOND_RETRY_MS));
    expect(connectMock).toHaveBeenCalledTimes(2);
  });

  it("bounds automatic retries when the same terminal target keeps failing", async () => {
    useTerminalIsConnected = false;
    // A fourth attempt would back off for 1 s, so control that delay too. It is
    // also Testing Library's default timeout, so the queries here name another.
    const clocks = installTerminalClocks(FIRST_RETRY_MS, SECOND_RETRY_MS, THIRD_RETRY_MS);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(clocks.at(FIRST_RETRY_MS).pendingCount()).toBe(1), QUERY_TIMEOUT);
    expect(connectMock).toHaveBeenCalledTimes(1);
    await advanceClock(clocks.at(FIRST_RETRY_MS));
    await waitFor(() => expect(clocks.at(SECOND_RETRY_MS).pendingCount()).toBe(1), QUERY_TIMEOUT);
    expect(connectMock).toHaveBeenCalledTimes(2);
    await advanceClock(clocks.at(SECOND_RETRY_MS));
    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(3), QUERY_TIMEOUT);

    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(THIRD_RETRY_MS));
    expect(connectMock).toHaveBeenCalledTimes(3);
  });

  it("adopts a freshly published session id without probing again, then reconnects once", async () => {
    // The real hook reports no session until it has resolved one, so the very
    // first attempt is made against a null session. Starting the mock there is
    // what makes the adoption transition below observable at all.
    useTerminalSessionId = null;
    useTerminalIsConnected = false;
    const terminalData = createTerminalData();
    const props = {
      terminalData,
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
    };
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);

    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(1));

    // The hook resolves a session and reports itself connected. The component
    // publishes that id into the terminal store, which feeds straight back in
    // as existingSessionId. That is this connection being adopted, not a second
    // target, so it must not start another probe.
    useTerminalSessionId = "session-1";
    useTerminalIsConnected = true;
    view.rerender(<PersistentTerminal {...props} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(
      appCommandStore(terminalSessionStore)
        .getState()
        .sessions.get(createSessionKey("container-1", "tab-1", "env-1"))?.sessionId,
    ).toBe("session-1");

    // Losing that connection is a genuine reason to attach again, and the
    // fallback effect is the only automatic path that will do it.
    useTerminalIsConnected = false;
    view.rerender(<PersistentTerminal {...props} />);
    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(2));

    // Once. A failure that settles against the same session must not loop.
    useTerminalIsConnecting = true;
    view.rerender(<PersistentTerminal {...props} />);
    useTerminalIsConnecting = false;
    view.rerender(<PersistentTerminal {...props} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(connectMock).toHaveBeenCalledTimes(2);
  });

  it("stops probing a dead attach-only setup session instead of looping", async () => {
    // A backend-managed setup tab attaches to an existing PTY and never creates
    // a replacement. When that PTY is gone useTerminal settles by returning --
    // it sets an error, leaves isConnected false and flips isConnecting back to
    // false -- rather than throwing, which is the shape that flooded the log.
    act(() => {
      appCommandStore(terminalSessionStore)
        .getState()
        .setSession(createSessionKey("container-1", "tab-1", "env-1"), {
          sessionId: "dead-setup-session",
        });
    });
    useTerminalSessionId = null;
    useTerminalIsConnected = false;
    const terminalData = createTerminalData();
    const props = {
      terminalData,
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
      isSetupTab: true,
    };
    const clocks = installTerminalClocks(FIRST_RETRY_MS, SECOND_RETRY_MS);
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);

    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(1));
    expect(lastUseTerminalOptions?.attachExistingOnly).toBe(true);

    useTerminalIsConnecting = true;
    view.rerender(<PersistentTerminal {...props} />);
    useTerminalIsConnecting = false;
    view.rerender(<PersistentTerminal {...props} />);
    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(FIRST_RETRY_MS));
    await advanceClock(clocks.at(SECOND_RETRY_MS));

    expect(connectMock).toHaveBeenCalledTimes(1);
  });

  it("treats backend-managed agent terminals as attach-only and never bootstraps them", async () => {
    useTerminalSessionId = "backend-job-session";
    useTerminalIsConnected = true;
    useTerminalBootstrapped = false;
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    const terminalData = createTerminalData();
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="startup-agent"
        tabType="codex"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
        backendManagedTerminal={true}
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.attachExistingOnly).toBe(true));
    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(BOOTSTRAP_DELAY_MS));
    expect(bootstrapWrites()).toEqual([]);
  });

  it("attaches a backend-managed terminal to the authoritative pane session", async () => {
    act(() => {
      appCommandStore(terminalSessionStore)
        .getState()
        .setSession(createSessionKey("container-1", "tab-1", "env-1"), {
          sessionId: "stale-renderer-session",
        });
    });
    const terminalData = createTerminalData();
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
        backendManagedTerminal={true}
        backendTerminalSessionId="authoritative-backend-session"
      />,
    );

    await waitFor(() => {
      expect(lastUseTerminalOptions?.attachExistingOnly).toBe(true);
      expect(lastUseTerminalOptions?.existingSessionId).toBe("authoritative-backend-session");
    });
  });

  it("waits for a pane-published backend session instead of adopting renderer-local state", async () => {
    const sessionKey = createSessionKey("container-1", "tab-1", "env-1");
    act(() => {
      appCommandStore(terminalSessionStore).getState().setSession(sessionKey, {
        sessionId: "stale-renderer-session",
      });
    });
    useTerminalSessionId = null;
    useTerminalIsConnected = false;
    const props = {
      terminalData: createTerminalData(),
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
      backendManagedTerminal: true,
    };
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);

    await waitFor(() => {
      expect(lastUseTerminalOptions?.attachExistingOnly).toBe(true);
      expect(lastUseTerminalOptions?.existingSessionId).toBeUndefined();
    });

    view.rerender(
      <PersistentTerminal {...props} backendTerminalSessionId="newly-published-backend-session" />,
    );

    await waitFor(() => {
      expect(lastUseTerminalOptions?.existingSessionId).toBe("newly-published-backend-session");
      expect(connectMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it("rearms the connection gate for a new container while already disconnected", async () => {
    useTerminalIsConnected = false;
    useTerminalSessionId = null;
    const terminalData = createTerminalData();
    const props = {
      terminalData,
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
    };
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);

    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(1));

    useTerminalIsConnecting = true;
    view.rerender(<PersistentTerminal {...props} />);
    useTerminalIsConnecting = false;
    view.rerender(<PersistentTerminal {...props} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(connectMock).toHaveBeenCalledTimes(1);

    // A recreated container is a different backend PTY. Nothing else the
    // fallback effect watches changes here -- it is already disconnected and
    // not connecting -- so the target itself has to be what rearms it.
    view.rerender(<PersistentTerminal {...props} containerId="container-2" />);
    await waitFor(() => expect(connectMock).toHaveBeenCalledTimes(2));
    expect(lastUseTerminalOptions?.containerId).toBe("container-2");
  });

  it("forwards the environment identity to terminal compose draft persistence", () => {
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    expect(composeBarPropsMock).toHaveBeenCalledWith({
      environmentId: "env-1",
      sessionKey: "container-1:tab-1",
      className: undefined,
    });
  });

  it("fits without focusing the terminal when activated on mobile", async () => {
    setMobileViewport(true);
    const terminalData = createTerminalData();

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(terminalData.fitAddon.fit).toHaveBeenCalled();
    });
    expect(terminalData.terminal.focus).not.toHaveBeenCalled();
  });

  it("shows mobile terminal keys and sends their control sequences to the PTY", async () => {
    setMobileViewport(true);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    const expectedKeys = [
      ["Escape", "\u001b"],
      ["Tab", "\t"],
      ["Control C", "\u0003"],
      ["Up arrow", "\u001b[A"],
      ["Down arrow", "\u001b[B"],
      ["Left arrow", "\u001b[D"],
      ["Right arrow", "\u001b[C"],
    ] as const;

    for (const [name] of expectedKeys) {
      fireEvent.click(screen.getByRole("button", { name }));
    }

    expect(writeMock.mock.calls.map(([data]) => data)).toEqual(
      expectedKeys.map(([, data]) => data),
    );
  });

  it("does not render the terminal key bar on desktop", () => {
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    expect(screen.queryByRole("toolbar", { name: "Terminal keys" }) === null).toBe(true);
  });

  it("uses application cursor sequences for mobile arrow keys when the terminal requests them", () => {
    setMobileViewport(true);
    const terminalData = createTerminalData();
    Object.defineProperty(terminalData.terminal.modes, "applicationCursorKeysMode", {
      value: true,
    });

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    for (const name of ["Up arrow", "Down arrow", "Left arrow", "Right arrow"]) {
      fireEvent.click(screen.getByRole("button", { name }));
    }

    expect(writeMock.mock.calls.map(([data]) => data)).toEqual([
      "\u001bOA",
      "\u001bOB",
      "\u001bOD",
      "\u001bOC",
    ]);
  });

  it("hides mobile keys while inactive and disables them while disconnected", () => {
    setMobileViewport(true);
    const terminalData = createTerminalData();
    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive={false}
        isFocused={false}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    expect(screen.queryByRole("toolbar", { name: "Terminal keys" }) === null).toBe(true);

    useTerminalIsConnected = false;
    view.rerender(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    const terminalKeyButtons = screen
      .getAllByRole("button")
      .filter((button) => button.closest('[role="toolbar"]'));
    expect(terminalKeyButtons).toHaveLength(7);
    expect(terminalKeyButtons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
  });

  it("reserves safe-area space and raises the compose bar above mobile keys", () => {
    setMobileViewport(true);
    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    const terminalHost = Array.from(view.container.querySelectorAll("div")).find((element) =>
      element.className.includes("absolute inset-x-0 top-0"),
    );
    expect(terminalHost?.className).toContain("bottom-[calc(3rem+env(safe-area-inset-bottom))]");
    expect(composeBarOptions?.className).toBe("bottom-[calc(3.5rem+env(safe-area-inset-bottom))]");
  });

  it("records mobile-key activity once within the throttle window", async () => {
    setMobileViewport(true);
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "connected-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "connected",
        hasLaunchedCommand: false,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Up arrow" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Up arrow" }));
    fireEvent.click(screen.getByRole("button", { name: "Down arrow" }));

    await waitFor(() =>
      expect(persistentSessionStore.updateSessionActivity).toHaveBeenCalledWith(
        "connected-session",
      ),
    );
    expect(persistentSessionStore.updateSessionActivity).toHaveBeenCalledTimes(1);
  });

  it("claims the shared terminal size when typing, but not on every keystroke", async () => {
    setMobileViewport(true);
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "connected-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "connected",
        hasLaunchedCommand: false,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: "Up arrow" })).toBeTruthy());
    // Fitting the pane on mount is layout, which only updates a size this
    // window already owns: it never claims.
    expect(claimSizeMock).not.toHaveBeenCalled();
    const deviceStatusReply = "\x1b[0n";
    act(() => terminalInputHandler?.(deviceStatusReply));
    expect(writeMock).toHaveBeenCalledWith(deviceStatusReply);
    expect(claimSizeMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Up arrow" }));
    fireEvent.click(screen.getByRole("button", { name: "Down arrow" }));
    // Two keys inside the claim interval send one claim, not one per key.
    await waitFor(() => expect(claimSizeMock).toHaveBeenCalledTimes(1));
  });

  it("publishes the write function only for connected terminals", async () => {
    const onWrite = mock((_write: (data: string) => Promise<void>) => {});
    const connectedView = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
        onWrite={onWrite}
      />,
    );

    await waitFor(() => expect(onWrite).toHaveBeenCalledTimes(1));
    connectedView.unmount();
    onWrite.mockClear();
    useTerminalIsConnected = false;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
        onWrite={onWrite}
      />,
    );

    await act(async () => {});
    expect(onWrite).not.toHaveBeenCalled();
  });

  it("focuses the terminal when activated on desktop", async () => {
    const terminalData = createTerminalData();

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(terminalData.terminal.focus).toHaveBeenCalled();
    });
  });

  it("does not focus when the viewport widens past the mobile breakpoint", async () => {
    setMobileViewport(true);
    const terminalData = createTerminalData();

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(terminalData.fitAddon.fit).toHaveBeenCalled();
    });

    await act(async () => {
      emitViewportChange(false);
    });

    expect(terminalData.terminal.focus).not.toHaveBeenCalled();
  });

  it("forces a redraw when the environment becomes visible again", async () => {
    const terminalData = createTerminalData();
    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={false}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(resizeMock).toHaveBeenCalled();
    });

    resizeMock.mockClear();

    view.rerender(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(resizeMock).toHaveBeenCalledWith(80, 25);
      expect(resizeMock).toHaveBeenCalledWith(80, 24);
    });
  });

  it("leaves a terminal in a hidden pane at its size until the pane shows", () => {
    // A pane the mobile switcher hides is under `display: none`, where the fit
    // addon would read the container as 100px wide and shrink the PTY with it.
    const frames: FrameRequestCallback[] = [];
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    const originalGetClientRects = HTMLElement.prototype.getClientRects;
    let paneHidden = true;
    window.requestAnimationFrame = ((callback: FrameRequestCallback) =>
      frames.push(callback)) as typeof window.requestAnimationFrame;
    HTMLElement.prototype.getClientRects = function getClientRects(this: HTMLElement) {
      return paneHidden ? ([] as unknown as DOMRectList) : originalGetClientRects.call(this);
    };
    const runFrames = () =>
      act(() => {
        for (const frame of frames.splice(0)) frame(0);
      });
    try {
      const terminalData = createTerminalData();
      renderInAppCommandScope(
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType="plain"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive={false}
          isFocused={false}
          isFirstTab={false}
          paneId="pane-1"
        />,
      );
      runFrames();
      expect(terminalData.fitAddon.fit).not.toHaveBeenCalled();
      expect(resizeMock).not.toHaveBeenCalled();

      paneHidden = false;
      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      runFrames();
      expect(terminalData.fitAddon.fit).toHaveBeenCalled();
      expect(resizeMock).toHaveBeenCalledWith(80, 24);
    } finally {
      window.requestAnimationFrame = originalRequestAnimationFrame;
      HTMLElement.prototype.getClientRects = originalGetClientRects;
    }
  });

  describe("layout resizes", () => {
    // A real ResizeObserver and real frames, driven by hand: each observer
    // callback schedules a fit for the next frame, as a drag does.
    let frames: FrameRequestCallback[] = [];
    let observerCallbacks: Array<() => void> = [];
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    const originalCancelAnimationFrame = window.cancelAnimationFrame;
    const originalResizeObserver = globalThis.ResizeObserver;

    let now: number;
    let clock: ControlledTimeout;
    let restoreNow: () => void;

    beforeEach(() => {
      frames = [];
      observerCallbacks = [];
      now = 0;
      const clockSource = spyOn(performance, "now").mockImplementation(() => now);
      restoreNow = () => clockSource.mockRestore();
      clock = installControlledTimeout(TERMINAL_RESIZE_INTERVAL_MS, { label: "layout resize" });
      window.requestAnimationFrame = ((callback: FrameRequestCallback) =>
        frames.push(callback)) as typeof window.requestAnimationFrame;
      window.cancelAnimationFrame = ((handle: number) => {
        frames[handle - 1] = () => {};
      }) as typeof window.cancelAnimationFrame;
      globalThis.ResizeObserver = class {
        constructor(callback: () => void) {
          observerCallbacks.push(() => callback());
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    });

    afterEach(() => {
      cleanup();
      clock.restore();
      restoreNow();
      window.requestAnimationFrame = originalRequestAnimationFrame;
      window.cancelAnimationFrame = originalCancelAnimationFrame;
      globalThis.ResizeObserver = originalResizeObserver;
    });

    const runFrames = () =>
      act(() => {
        const due = frames;
        frames = [];
        for (const frame of due) frame(0);
      });
    const observeResize = () =>
      act(() => {
        for (const callback of observerCallbacks) callback();
      });

    async function advanceLayoutClock() {
      now += TERMINAL_RESIZE_INTERVAL_MS;
      return advanceClock(clock);
    }

    function renderPlainTerminal() {
      portalTerminalIsOpened = false;
      const terminalData = createTerminalData();
      const view = (active: boolean) => (
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType="plain"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive={active}
          isFocused={active}
          isFirstTab={false}
          paneId="pane-1"
        />
      );
      const rendered = renderInAppCommandScope(view(true));
      runFrames();
      return { ...terminalData, update: (active = true) => rendered.rerender(view(active)) };
    }

    it("sends no resize for observer callbacks whose columns and rows are unchanged", async () => {
      const terminalData = renderPlainTerminal();
      await waitFor(() => expect(resizeMock).toHaveBeenCalledWith(80, 24));
      resizeMock.mockClear();
      const fit = terminalData.fitAddon.fit as ReturnType<typeof mock>;
      const fitsBefore = fit.mock.calls.length;

      for (let frame = 0; frame < 20; frame += 1) {
        observeResize();
        runFrames();
      }
      expect(await advanceLayoutClock()).toBe(0);

      // The terminal still fitted every frame; only the backend was spared.
      expect(fit.mock.calls.length - fitsBefore).toBe(20);
      expect(resizeMock).not.toHaveBeenCalled();
    });

    it("sends far fewer resizes than frames during a drag, ending at the final size", async () => {
      const terminalData = renderPlainTerminal();
      await waitFor(() => expect(resizeMock).toHaveBeenCalledWith(80, 24));
      resizeMock.mockClear();
      const terminal = portalTerminal!;
      const fit = terminalData.fitAddon.fit as ReturnType<typeof mock>;
      // Each fit follows the drag: one column wider per frame.
      fit.mockImplementation(() => {
        terminal.cols += 1;
      });

      for (let frame = 0; frame < 40; frame += 1) {
        observeResize();
        runFrames();
      }
      expect(terminal.cols).toBe(120);

      await advanceLayoutClock();
      expect(resizeMock).toHaveBeenLastCalledWith(120, 24);
      expect(resizeMock.mock.calls.length).toBeLessThanOrEqual(3);

      // Typing claims the size even though the layout already published it:
      // a claim is about ownership, not size.
      fit.mockImplementation(() => {});
      claimSizeMock.mockClear();
      act(() => {
        terminalKeyHandler?.(new KeyboardEvent("keydown", { key: "x" }));
      });
      await waitFor(() => expect(claimSizeMock).toHaveBeenCalledWith(120, 24));
    });

    it.each(["transport failure", "ownership refusal"])(
      "retries the same final size after %s",
      async () => {
        renderPlainTerminal();
        await act(async () => {});
        portalTerminal!.cols = 90;
        resizeMock.mockResolvedValueOnce(false);
        observeResize();
        runFrames();
        expect(await advanceLayoutClock()).toBe(1);
        expect(resizeMock).toHaveBeenLastCalledWith(90, 24);
        resizeMock.mockClear();

        observeResize();
        runFrames();
        expect(await advanceLayoutClock()).toBe(1);
        expect(resizeMock).toHaveBeenCalledTimes(1);
        expect(resizeMock).toHaveBeenCalledWith(90, 24);
      },
    );

    it("republishes the fitted geometry after the session connects", async () => {
      useTerminalIsConnected = false;
      resizeMock.mockResolvedValueOnce(false);
      const { update } = renderPlainTerminal();
      await act(async () => {});
      expect(resizeMock).toHaveBeenCalledWith(80, 24);
      resizeMock.mockClear();

      useTerminalIsConnected = true;
      update();
      runFrames();
      expect(resizeMock).toHaveBeenCalledWith(80, 24);
    });

    it("publishes the final layout after an intervening claim", async () => {
      const applied: number[] = [];
      const claim = Promise.withResolvers<boolean>();
      resizeMock.mockImplementation(async (cols) => {
        applied.push(cols);
        return true;
      });
      claimSizeMock.mockImplementationOnce(async (cols) => {
        const accepted = await claim.promise;
        applied.push(cols);
        return accepted;
      });
      renderPlainTerminal();
      await act(async () => {});

      portalTerminal!.cols = 90;
      observeResize();
      runFrames();
      expect(clock.pendingCount()).toBe(1);
      act(() => terminalKeyHandler?.(new KeyboardEvent("keydown", { key: "x" })));
      expect(claimSizeMock).toHaveBeenCalledWith(90, 24);
      expect(clock.pendingCount()).toBe(0);

      portalTerminal!.cols = 80;
      observeResize();
      runFrames();
      expect(await advanceLayoutClock()).toBe(0);
      expect(applied).toEqual([80]);
      await act(async () => claim.resolve(true));
      expect(applied).toEqual([80, 90, 80]);
    });

    it("republishes on focus, ownership and session changes", async () => {
      const { update } = renderPlainTerminal();
      await act(async () => {});
      expect(resizeMock).toHaveBeenCalledWith(80, 24);

      resizeMock.mockClear();
      act(() => window.dispatchEvent(new Event("focus")));
      runFrames();
      await act(async () => {});
      expect(resizeMock).toHaveBeenCalledWith(80, 24);

      update(false);
      runFrames();
      await act(async () => {});
      resizeMock.mockClear();
      update(true);
      runFrames();
      await act(async () => {});
      expect(resizeMock).toHaveBeenCalledWith(80, 24);

      resizeMock.mockClear();
      useTerminalSessionId = "replacement";
      update();
      runFrames();
      expect(resizeMock).toHaveBeenCalledWith(80, 24);
    });
  });

  it("clicking the terminal updates the active pane for its own environment", async () => {
    const { container } = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    fireEvent.click(container.querySelector("div[style]") as HTMLElement);

    expect(
      appCommandStore(paneLayoutStore).getState().environments.get("env-1")?.activePaneId,
    ).toBe("pane-1");
    expect(appCommandStore(paneLayoutStore).getState().activeEnvironmentId).toBe("env-2");
  });

  it("keeps only one input handler attached to a persistent xterm instance", async () => {
    const terminalData = createTerminalData();

    const view = renderInAppCommandScope(
      <>
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType="claude"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible={true}
          isActive={true}
          isFocused={true}
          isFirstTab={false}
          paneId="pane-1"
        />
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType="claude"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible={true}
          isActive={true}
          isFocused={true}
          isFirstTab={false}
          paneId="pane-1"
        />
      </>,
    );

    await waitFor(() => {
      expect(terminalInputDisposables.length).toBeGreaterThanOrEqual(2);
    });

    const activeDisposable = terminalInputDisposables.at(-1);
    expect(activeDisposable).toBeDefined();
    for (const staleDisposable of terminalInputDisposables.slice(0, -1)) {
      expect(staleDisposable.dispose).toHaveBeenCalledTimes(1);
    }
    expect(activeDisposable!.dispose).not.toHaveBeenCalled();

    view.unmount();

    expect(activeDisposable!.dispose).toHaveBeenCalledTimes(1);
  });

  it("passes the root terminal user to the terminal hook for root tabs", async () => {
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="root"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(lastUseTerminalOptions?.user).toBe(ROOT_TERMINAL_USER);
    });
  });

  it.each([
    ["claude", true],
    ["opencode", true],
    ["codex", true],
    ["pi", true],
    ["plain", false],
    ["root", false],
  ] as const)(
    "sets environment activity tracking for %s terminal tabs",
    async (tabType, expected) => {
      renderInAppCommandScope(
        <PersistentTerminal
          terminalData={createTerminalData()}
          tabId="tab-1"
          tabType={tabType}
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible={true}
          isActive={true}
          isFocused={true}
          isFirstTab={false}
          paneId="pane-1"
        />,
      );

      await waitFor(() => {
        expect(lastUseTerminalOptions?.trackEnvironmentActivity).toBe(expected);
        expect(lastUseTerminalOptions?.terminalKey).toBe("tab-1");
        expect(lastUseTerminalOptions?.replayOutputBuffer).toBe(true);
      });
    },
  );

  it("replays backend setup output even when a setup tab has a serialized xterm buffer", async () => {
    const setupSessionKey = createSessionKey(null, "tab-1", "env-1");
    appCommandStore(terminalSessionStore).getState().setSession(setupSessionKey, {
      sessionId: "env-1:setup",
      serializedBuffer: "\u001b[?25h",
    });
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((environment) =>
        environment.id === "env-1"
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/worktree",
            }
          : environment,
      ),
    }));

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId={null}
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        isSetupTab
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(
        useTerminalOptionsHistory.some(
          (options) =>
            options.existingSessionId === "env-1:setup" &&
            options.attachExistingOnly === true &&
            options.replayOutputBuffer === true,
        ),
      ).toBe(true);
    });
  });

  it("replaces a plain terminal with an authoritative backend replay", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    const replay = new TextEncoder().encode("authoritative output\r\n");

    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(replay, { preserveExisting: false });
    });

    expect(terminal.clear).toHaveBeenCalledTimes(1);
    expect(terminal.reset).toHaveBeenCalledTimes(1);
    expect(terminal.write).toHaveBeenCalledWith(replay, expect.any(Function));
    expect(terminal.scrollToBottom).toHaveBeenCalledTimes(1);
  });

  it("treats an empty authoritative replay as a valid cleared transcript", async () => {
    const sessionKey = createSessionKey("container-1", "tab-1", "env-1");
    appCommandStore(terminalSessionStore).getState().setSession(sessionKey, {
      sessionId: "existing-session",
      serializedBuffer: "durable history that must be replaced",
    });
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    const emptyReplay = new Uint8Array();

    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(emptyReplay, { preserveExisting: false });
    });

    expect(terminal.clear).toHaveBeenCalledTimes(1);
    expect(terminal.reset).toHaveBeenCalledTimes(1);
    expect(terminal.write).toHaveBeenCalledWith(emptyReplay, expect.any(Function));
    expect(terminal.write).toHaveBeenCalledTimes(1);
    expect(new TextDecoder().decode(terminal.write.mock.calls[0]![0] as Uint8Array)).toBe("");
    expect(terminal.scrollToBottom).toHaveBeenCalledTimes(1);
  });

  it("prepends durable history when replaying a newly-created replacement session", async () => {
    const sessionKey = createSessionKey("container-1", "tab-1", "env-1");
    appCommandStore(terminalSessionStore).getState().setSession(sessionKey, {
      sessionId: "exited-session",
      serializedBuffer: "durable history\r\n",
    });
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());

    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(new TextEncoder().encode("replacement output\r\n"), {
        preserveExisting: true,
      });
    });

    const replayData = terminal.write.mock.calls.at(-1)?.[0];
    expect(replayData).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(replayData as Uint8Array)).toBe(
      "durable history\r\nreplacement output\r\n",
    );
    expect(terminal.clear).toHaveBeenCalledTimes(1);
    expect(terminal.reset).toHaveBeenCalledTimes(1);
    expect(terminal.scrollToBottom).toHaveBeenCalledTimes(1);
  });

  it("prepends late durable history without losing interim live output", async () => {
    let resolvePersistentBuffer: ((buffer: string | null) => void) | undefined;
    persistentSessionStore.loadSessionBuffer.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolvePersistentBuffer = resolve;
        }),
    );
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "persistent-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "disconnected",
        hasLaunchedCommand: false,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive={false}
        isFocused={false}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(lastUseTerminalOptions?.onReplay).toBeDefined();
      expect(resolvePersistentBuffer).toBeDefined();
    });
    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(new TextEncoder().encode("replacement output\r\n"), {
        preserveExisting: true,
      });
    });
    expect(new TextDecoder().decode(terminal.write.mock.calls.at(-1)?.[0] as Uint8Array)).toBe(
      "replacement output\r\n",
    );

    const writes: Array<() => void> = [];
    let screen = "replacement output\r\n";
    terminal.reset.mockImplementation(() => {
      screen = "";
    });
    terminal.write.mockImplementation((data: string | Uint8Array, parsed?: () => void) => {
      writes.push(() => {
        screen += typeof data === "string" ? data : new TextDecoder().decode(data);
        parsed?.();
      });
    });
    act(() => {
      terminalOnData?.(new TextEncoder().encode("interim live output\r\n"));
    });
    expect(writes).toHaveLength(0);
    await act(async () => {
      resolvePersistentBuffer!("late durable history\r\n");
    });
    act(() => {
      for (const parse of writes.splice(0)) parse();
    });
    expect(screen).toBe("late durable history\r\nreplacement output\r\ninterim live output\r\n");

    await waitFor(() => {
      const replayData = terminal.write.mock.calls.at(-1)?.[0];
      expect(new TextDecoder().decode(replayData as Uint8Array)).toBe(
        "late durable history\r\nreplacement output\r\ninterim live output\r\n",
      );
    });
  });

  it("restores durable history and keeps live output visible when snapshot synchronization fails", async () => {
    const sessionKey = createSessionKey("container-1", "tab-1", "env-1");
    appCommandStore(terminalSessionStore).getState().setSession(sessionKey, {
      sessionId: "existing-session",
      serializedBuffer: "\u001b[32mdurable terminal view\u001b[0m\r\n",
    });
    const terminalData = createTerminalData({ isOpened: false });
    const terminal = terminalData.terminal as unknown as MockTerminal;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(new Uint8Array(), {
        preserveExisting: false,
        degraded: "snapshot-error",
        error: "backend detail that should not be exposed",
      });
    });

    expect(terminal.clear).toHaveBeenCalledTimes(1);
    expect(terminal.reset).toHaveBeenCalledTimes(1);
    expect(new TextDecoder().decode(terminal.write.mock.calls.at(-1)?.[0] as Uint8Array)).toBe(
      "\u001b[32mdurable terminal view\u001b[0m\r\n",
    );
    expect(screen.getByRole("status").textContent).toContain(
      "Terminal history could not be synchronized",
    );
    expect(screen.getByRole("status").textContent).not.toContain("backend detail");

    const live = new TextEncoder().encode("live after failure\r\n");
    act(() => {
      void terminalOnData?.(live);
    });
    expect(terminal.write).toHaveBeenLastCalledWith(live, expect.any(Function));
  });

  // ui-performance 3001, NV-1 step 2: a terminal remounted after an
  // environment switch keeps the xterm buffer it already shows.
  function renderRemountedTerminal(
    terminalData: ReturnType<typeof createTerminalData>,
    overrides: Partial<Parameters<typeof PersistentTerminal>[0]> = {},
  ) {
    return renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
        {...overrides}
      />,
    );
  }

  it("hands the xterm's kept stream cursor slot to its attachment", async () => {
    const terminalData = createTerminalData();
    const resumeSlot = { cursor: null, settled: Promise.resolve() };
    Object.assign(terminalData, { resumeSlot });

    renderRemountedTerminal(terminalData);

    await waitFor(() => expect(lastUseTerminalOptions?.resumeSlot).toBe(resumeSlot));
  });

  const seedWarning =
    "Some archived terminal output is unavailable. Current output is synchronized.";

  function startSeed(environmentId: string) {
    invokeMock.mockImplementationOnce(async (command: string) => {
      expect(command).toBe("open_environment");
      return {
        layout: null,
        focusedTabId: "tab-1",
        focused: {
          kind: "terminal",
          terminal: {
            sessionId: "session-1",
            snapshot: {
              formatVersion: 1,
              mode: "state",
              output: "seed output",
              pendingOutput: "",
              generation: 2,
              revision: 41,
              historyId: "history",
              incarnation: "incarnation",
              cols: 80,
              rows: 24,
              earliestSequence: 0,
              latestSequence: 5,
              historyTruncated: false,
              historyGap: true,
              completed: false,
            },
          },
        },
      };
    });
    expect(startOpenEnvironmentSeed(environmentId, appCommandScope())).toBe(true);
  }

  it("hands seed output and its cursor to attachment and retains the history warning across a delta", async () => {
    const terminalData = createTerminalData();
    const resumeSlot = createTerminalResumeSlot();
    Object.assign(terminalData, { resumeSlot });
    startSeed("env-1");
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const parser = Promise.withResolvers<() => void>();
    terminal.write.mockImplementationOnce((_data: Uint8Array, callback: () => void) =>
      parser.resolve(callback),
    );
    renderRemountedTerminal(terminalData);
    const callback = await parser.promise;
    expect(resumeSlot.cursor).toBeNull();
    expect(lastUseTerminalOptions?.resumeSlot).toBe(resumeSlot);
    await act(async () => {
      callback();
      await resumeSlot.settled;
    });
    expect(resumeSlot.cursor).toEqual({ sessionId: "session-1", generation: 2, revision: 41 });
    // The seed set the warning before this act began, so React renders it on its
    // own schedule, which on a busy host is after the act.
    expect(await screen.findByText(seedWarning)).toBeTruthy();
    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(new TextEncoder().encode("delta"), {
        preserveExisting: true,
        append: true,
      });
    });
    expect(screen.getByText(seedWarning)).toBeTruthy();
    expect(terminal.reset).toHaveBeenCalledTimes(1);

    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(new TextEncoder().encode("replacement"), {
        preserveExisting: false,
      });
    });
    expect(screen.queryByText(seedWarning) === null).toBe(true);
    expect(terminal.reset).toHaveBeenCalledTimes(2);
    expect(
      terminal.write.mock.calls.map(([data]) => new TextDecoder().decode(data as Uint8Array)),
    ).toEqual(["seed output", "delta", "replacement"]);
  });

  it.each([
    ["root", { tabType: "root" }],
    ["setup", { isSetupTab: true }],
    ["backend-managed", { backendManagedTerminal: true }],
  ] as const)("does not seed a %s terminal", async (kind, overrides) => {
    const environmentId = `seed-disabled-${kind}`;
    const terminalData = createTerminalData({ environmentId });
    const resumeSlot = createTerminalResumeSlot();
    Object.assign(terminalData, { resumeSlot });
    startSeed(environmentId);
    const terminal = terminalData.terminal as unknown as MockTerminal;
    await act(async () => {
      renderRemountedTerminal(terminalData, { environmentId, ...overrides });
    });
    expect(terminal.write).not.toHaveBeenCalled();
    expect(resumeSlot.cursor).toBeNull();
  });

  it("appends output missed while detached without resetting the screen or scrolling to the bottom", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    renderRemountedTerminal(terminalData);
    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    terminal.scrollToBottom.mockClear();

    const missed = new TextEncoder().encode("missed while hidden\r\n");
    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(missed, { preserveExisting: true, append: true });
    });

    expect(terminal.write).toHaveBeenLastCalledWith(missed, expect.any(Function));
    expect(terminal.clear).not.toHaveBeenCalled();
    expect(terminal.reset).not.toHaveBeenCalled();
    expect(terminal.scrollToBottom).not.toHaveBeenCalled();
  });

  it("keeps a remounted xterm's own buffer instead of replaying its saved copy when synchronization fails", async () => {
    const sessionKey = createSessionKey("container-1", "tab-1", "env-1");
    appCommandStore(terminalSessionStore).getState().setSession(sessionKey, {
      sessionId: "existing-session",
      serializedBuffer: "saved at unmount\r\n",
    });
    const terminalData = createTerminalData({ isOpened: true });
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const initial = renderRemountedTerminal(terminalData);
    await act(async () => {
      await lastUseTerminalOptions!.onData!(new TextEncoder().encode("retained output"));
    });
    initial.unmount();
    renderRemountedTerminal(terminalData);
    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());

    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(new Uint8Array(), {
        preserveExisting: false,
        degraded: "snapshot-error",
      });
    });

    expect(terminal.clear).not.toHaveBeenCalled();
    expect(terminal.reset).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain(
      "Terminal history could not be synchronized",
    );
  });

  it("preserves the current xterm parser when snapshot synchronization fails without durable history", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(new Uint8Array(), {
        preserveExisting: false,
        degraded: "snapshot-error",
        error: "snapshot failed",
      });
    });

    expect(terminal.clear).not.toHaveBeenCalled();
    expect(terminal.reset).not.toHaveBeenCalled();
    expect(terminal.write).not.toHaveBeenCalled();

    const live = new TextEncoder().encode("post-failure live output\r\n");
    act(() => {
      void terminalOnData?.(live);
    });
    expect(terminal.write).toHaveBeenLastCalledWith(live, expect.any(Function));
  });

  it("preserves newer rendered output when snapshot synchronization fails with an older durable checkpoint", async () => {
    const sessionKey = createSessionKey("container-1", "tab-1", "env-1");
    appCommandStore(terminalSessionStore).getState().setSession(sessionKey, {
      sessionId: "existing-session",
      serializedBuffer: "older durable checkpoint\r\n",
    });
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    const currentOutput = new TextEncoder().encode("newer live terminal state\r\n");
    act(() => {
      void terminalOnData?.(currentOutput);
    });

    terminal.clear.mockClear();
    terminal.reset.mockClear();
    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(new Uint8Array(), {
        preserveExisting: false,
        degraded: "snapshot-error",
        error: "snapshot failed",
      });
    });

    expect(terminal.clear).not.toHaveBeenCalled();
    expect(terminal.reset).not.toHaveBeenCalled();
    expect(terminal.write).toHaveBeenLastCalledWith(currentOutput, expect.any(Function));
  });

  it("uses only valid durable serialization when the backend snapshot is truncated", async () => {
    const sessionKey = createSessionKey("container-1", "tab-1", "env-1");
    appCommandStore(terminalSessionStore).getState().setSession(sessionKey, {
      sessionId: "existing-session",
      serializedBuffer: "\u001b[?25hvalid \u{1F642} checkpoint\r\n",
    });
    const terminalData = createTerminalData({ isOpened: false });
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const arbitraryTail = new Uint8Array([0x9b, 0x33, 0x31, 0x6d, 0xf0, 0x9f, 0x99]);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    act(() => {
      lastUseTerminalOptions!.onReplay!(arbitraryTail, {
        preserveExisting: false,
        degraded: "truncated",
      });
    });

    expect(terminal.clear).toHaveBeenCalledTimes(1);
    expect(terminal.reset).toHaveBeenCalledTimes(1);
    expect(new TextDecoder().decode(terminal.write.mock.calls.at(-1)?.[0] as Uint8Array)).toBe(
      "\u001b[?25hvalid \u{1F642} checkpoint\r\n",
    );
    expect(terminal.write).not.toHaveBeenCalledWith(arbitraryTail);
    expect(screen.getByRole("status").textContent).toContain("Terminal history was truncated");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss terminal warning" }));

    expect(screen.queryByRole("status") === null).toBe(true);
  });

  describe("warning dismissal", () => {
    const renderForWarnings = (tabType: "plain" | "claude" = "plain") => {
      const terminalData = createTerminalData();
      renderInAppCommandScope(
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType={tabType}
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive
          isFocused
          isFirstTab={false}
          paneId="pane-1"
        />,
      );
      return terminalData.terminal as unknown as MockTerminal;
    };

    const replay = (degraded: "truncated" | "snapshot-error") => {
      act(() => {
        lastUseTerminalOptions!.onReplay!(new Uint8Array(), {
          preserveExisting: true,
          degraded,
        });
      });
    };

    const dismiss = () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss terminal warning" }));
    };

    it("keeps the replay warning dismissed when the same degradation is observed again", async () => {
      renderForWarnings();
      await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());

      replay("truncated");
      expect(screen.getByRole("status").textContent).toContain("Terminal history was truncated");
      dismiss();
      expect(screen.queryByRole("status") === null).toBe(true);

      // A truncated backend ring is re-reported by every later reconciliation.
      // The banner must not come back for a warning the user already closed.
      replay("truncated");
      replay("truncated");

      expect(screen.queryByRole("status") === null).toBe(true);
    });

    it("surfaces a different degradation after an earlier warning was dismissed", async () => {
      renderForWarnings();
      await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());

      replay("truncated");
      dismiss();
      expect(screen.queryByRole("status") === null).toBe(true);

      replay("snapshot-error");

      expect(screen.getByRole("status").textContent).toContain(
        "Terminal history could not be synchronized",
      );
    });

    it("returns focus to the terminal when a warning is dismissed", async () => {
      const terminal = renderForWarnings();
      await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());

      replay("truncated");
      terminal.focus.mockClear();
      dismiss();

      expect(terminal.focus).toHaveBeenCalledTimes(1);
    });

    it("exposes the dismiss control as a focusable button named for its action", async () => {
      renderForWarnings();
      await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());

      replay("truncated");
      const control = screen.getByRole("button", { name: "Dismiss terminal warning" });
      control.focus();

      // A real button carries native Enter/Space activation, so naming and
      // focusability are what the keyboard path actually depends on.
      expect(control.tagName).toBe("BUTTON");
      expect(control.getAttribute("type")).toBe("button");
      expect(document.activeElement === control).toBe(true);
    });

    it("dismisses the bootstrap warning independently and then reveals the replay warning", async () => {
      invokeMock.mockImplementation(async (command: string) =>
        command === "bootstrap_terminal_session"
          ? { bootstrapped: false, delivered: false, duplicate: false }
          : undefined,
      );
      const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
      renderForWarnings("claude");
      await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());

      replay("truncated");
      act(() => {
        terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
      });
      await releaseBootstrapAttempt(clocks);
      await releaseBootstrapAttempt(clocks);
      await releaseBootstrapAttempt(clocks);

      // The bootstrap warning takes the bounded retry budget to appear, and it
      // takes precedence over the replay warning already on screen.
      await waitFor(() =>
        expect(screen.getByRole("status").textContent).toContain("launch command could not start"),
      );

      dismiss();

      // Dismissing the bootstrap warning must uncover the replay warning it was
      // covering, not suppress both.
      expect(screen.getByRole("status").textContent).toContain("Terminal history was truncated");

      dismiss();

      expect(screen.queryByRole("status") === null).toBe(true);
    });
  });

  describe("disconnected notice", () => {
    const disconnectedProps = (terminalData: ReturnType<typeof createTerminalData>) => ({
      terminalData,
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
    });

    it("waits until connecting stops, outranks warnings, and restores them after reconnect", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = true;
        connectMock.mockImplementation(() => new Promise(() => {}));
        const terminalData = createTerminalData();
        const props = disconnectedProps(terminalData);
        const view = renderInAppCommandScope(<PersistentTerminal {...props} />);

        await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
        act(() => {
          lastUseTerminalOptions!.onReplay!(new Uint8Array(), {
            preserveExisting: true,
            degraded: "truncated",
          });
        });
        expect(screen.getByRole("status").textContent).toContain("Terminal history was truncated");
        expect(timer.hasTimer()).toBe(false);

        useTerminalIsConnecting = false;
        view.rerender(<PersistentTerminal {...props} />);
        await waitFor(() => expect(timer.hasTimer()).toBe(true));
        act(() => timer.fire());

        expect(screen.getByRole("status").textContent).toContain("not accepting input");
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        expect(reconnectMock).toHaveBeenCalledTimes(1);
        await waitFor(() =>
          expect((terminalData.terminal as unknown as MockTerminal).focus).toHaveBeenCalled(),
        );
        expect(screen.getByRole("status").textContent).toContain("Terminal history was truncated");
      } finally {
        timer.restore();
      }
    });

    it("keeps dismissal for one outage and resets it after a successful connection", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        connectMock.mockImplementation(() => new Promise(() => {}));
        const terminalData = createTerminalData();
        const props = disconnectedProps(terminalData);
        const view = renderInAppCommandScope(<PersistentTerminal {...props} />);

        await waitFor(() => expect(timer.hasTimer()).toBe(true));
        act(() => timer.fire());
        fireEvent.click(screen.getByRole("button", { name: "Dismiss disconnected notice" }));
        expect(screen.queryByRole("status") === null).toBe(true);

        useTerminalIsConnected = true;
        view.rerender(<PersistentTerminal {...props} />);
        useTerminalIsConnected = false;
        view.rerender(<PersistentTerminal {...props} />);
        await waitFor(() => expect(timer.hasTimer()).toBe(true));
        act(() => timer.fire());

        expect(screen.getByRole("status").textContent).toContain("not accepting input");
      } finally {
        timer.restore();
      }
    });

    it("converts an attach-only setup tab without reconnecting to its dead session", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        useTerminalSessionId = "env-1:setup";
        connectMock.mockImplementation(() => new Promise(() => {}));
        appCommandStore(paneLayoutStore).setState((state) => ({
          ...state,
          activeEnvironmentId: "env-1",
          environments: new Map(state.environments).set("env-1", {
            root: {
              kind: "leaf",
              id: "pane-1",
              tabs: [{ id: "tab-1", type: "plain", isSetupTab: true }],
              activeTabId: "tab-1",
            },
            activePaneId: "pane-1",
            containerId: "container-1",
          }),
        }));
        const sessionKey = createSessionKey("container-1", "tab-1", "env-1");
        appCommandStore(terminalSessionStore).getState().setSession(sessionKey, {
          sessionId: "env-1:setup",
        });
        const terminalData = createTerminalData({ serializedBuffer: "saved setup output\r\n" });
        renderInAppCommandScope(
          <PersistentTerminal {...disconnectedProps(terminalData)} isSetupTab />,
        );

        await waitFor(() => expect(timer.hasTimer()).toBe(true));
        act(() => timer.fire());
        // The real parent removes `isSetupTab` in the same store transaction,
        // causing useTerminal to drop its dead attach-only result. Mirror that
        // next render before the click-triggered store update is observed.
        useTerminalSessionId = null;
        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));

        expect(reconnectMock).not.toHaveBeenCalled();
        expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-1")).toEqual([
          { id: "tab-1", type: "plain" },
        ]);
        expect(
          appCommandStore(terminalSessionStore).getState().sessions.get(sessionKey)?.sessionId,
        ).toBeUndefined();
        expect(
          appCommandStore(terminalSessionStore).getState().sessions.get(sessionKey)
            ?.serializedBuffer,
        ).toBe("saved setup output\r\n");
      } finally {
        timer.restore();
      }
    });

    // A backend restart clears a launched tab's session id, and the renderer may
    // not create a shell for such a tab itself.
    const LAUNCHED_SHELL_RESTART_MS = 1_250;
    const launchCalls = () =>
      invokeMock.mock.calls.filter(([command]) => command === "launch_terminal_job");

    it("gives a launched tab whose shell is gone a new shell without a notice", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      const restart = installControlledTimeout(LAUNCHED_SHELL_RESTART_MS, {
        label: "PersistentTerminal launched shell restart",
      });
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        useTerminalSessionId = null;
        invokeMock.mockImplementation(async (command: string) =>
          command === "launch_terminal_job"
            ? {
                jobId: "job-1",
                environmentId: "env-1",
                tabId: "tab-1",
                tabType: "plain",
                sessionId: "replacement-session",
                status: "started",
              }
            : undefined,
        );
        renderInAppCommandScope(
          <PersistentTerminal
            {...disconnectedProps(createTerminalData())}
            backendManagedTerminal
          />,
        );

        await waitFor(() => expect(restart.pendingCount()).toBe(1));
        await advanceClock(restart);

        expect(launchCalls()).toHaveLength(1);
        const [, args] = launchCalls()[0]!;
        expect(args).toMatchObject({ environmentId: "env-1", tabId: "tab-1", tabType: "plain" });
        // A new shell, not a second run of the tab's original command.
        expect(args).not.toHaveProperty("data");
        // Once per dead target: no further automatic attempt is queued.
        expect(restart.pendingCount()).toBe(0);
        expect(screen.queryByRole("status") === null).toBe(true);
      } finally {
        restart.restore();
        timer.restore();
      }
    });

    it("shows the notice once a launched tab's new shell cannot be started", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      const restart = installControlledTimeout(LAUNCHED_SHELL_RESTART_MS, {
        label: "PersistentTerminal launched shell restart",
      });
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        useTerminalSessionId = null;
        invokeMock.mockImplementation(async (command: string) => {
          if (command === "launch_terminal_job") {
            throw new Error("Environment is not running with setup complete");
          }
          return undefined;
        });
        renderInAppCommandScope(
          <PersistentTerminal
            {...disconnectedProps(createTerminalData())}
            backendManagedTerminal
          />,
        );

        await waitFor(() => expect(restart.pendingCount()).toBe(1));
        // The notice waits while the automatic start is in flight.
        await advanceClock(restart);
        await waitFor(() => expect(timer.hasTimer()).toBe(true));
        act(() => timer.fire());

        expect(launchCalls()).toHaveLength(1);
        expect(restart.pendingCount()).toBe(0);
        expect(screen.getByRole("status").textContent).toContain(
          "Reconnect starts a new shell in this tab",
        );
      } finally {
        restart.restore();
        timer.restore();
      }
    });

    const statusCalls = () =>
      invokeMock.mock.calls.filter(([command]) => command === "get_terminal_session");
    const launchedResult = (sessionId: string) => ({
      jobId: "job-1",
      environmentId: "env-1",
      tabId: "tab-1",
      tabType: "plain",
      sessionId,
      status: "started",
    });
    const installLaunchedShellRestart = () =>
      installControlledTimeout(LAUNCHED_SHELL_RESTART_MS, {
        label: "PersistentTerminal launched shell restart",
      });

    it("reattaches a retained session id whose shell restarted under the same id", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      const restart = installLaunchedShellRestart();
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        invokeMock.mockImplementation(async (command: string) => {
          if (command === "get_terminal_session") return { id: "stable-session", running: false };
          if (command === "launch_terminal_job") return launchedResult("stable-session");
          return undefined;
        });
        renderInAppCommandScope(
          <PersistentTerminal
            {...disconnectedProps(createTerminalData())}
            backendManagedTerminal
            backendTerminalSessionId="stable-session"
          />,
        );

        await waitFor(() => expect(restart.pendingCount()).toBe(1));
        await advanceClock(restart);

        await waitFor(() => expect(reconnectMock).toHaveBeenCalledTimes(1));
        expect(statusCalls()).toHaveLength(1);
        expect(launchCalls()).toHaveLength(1);
        expect(launchCalls()[0]![1]).not.toHaveProperty("data");
      } finally {
        restart.restore();
        timer.restore();
      }
    });

    it("attaches without a launch when another window already restarted the shell", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      const restart = installLaunchedShellRestart();
      try {
        // This window used up its attach retries against a stopped shell; by the
        // time its restart checks, another window has started it again.
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        invokeMock.mockImplementation(async (command: string) => {
          if (command === "get_terminal_session") return { id: "stable-session", running: true };
          if (command === "launch_terminal_job") return launchedResult("stable-session");
          return undefined;
        });
        renderInAppCommandScope(
          <PersistentTerminal
            {...disconnectedProps(createTerminalData())}
            backendManagedTerminal
            backendTerminalSessionId="stable-session"
          />,
        );

        await waitFor(() => expect(restart.pendingCount()).toBe(1));
        await advanceClock(restart);

        await waitFor(() => expect(reconnectMock).toHaveBeenCalledTimes(1));
        expect(launchCalls()).toHaveLength(0);
        // The banner stays down while the restart is in flight and after it.
        expect(screen.queryByRole("status") === null).toBe(true);
      } finally {
        restart.restore();
        timer.restore();
      }
    });

    it("explains Reconnect starts a new shell when a retained id's restart fails", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      const restart = installLaunchedShellRestart();
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        invokeMock.mockImplementation(async (command: string) => {
          if (command === "get_terminal_session") return { id: "stable-session", running: false };
          if (command === "launch_terminal_job") throw new Error("Environment is stopped");
          return undefined;
        });
        renderInAppCommandScope(
          <PersistentTerminal
            {...disconnectedProps(createTerminalData())}
            backendManagedTerminal
            backendTerminalSessionId="stable-session"
          />,
        );

        await waitFor(() => expect(restart.pendingCount()).toBe(1));
        await advanceClock(restart);
        await waitFor(() => expect(timer.hasTimer()).toBe(true));
        act(() => timer.fire());

        expect(launchCalls()).toHaveLength(1);
        expect(reconnectMock).not.toHaveBeenCalled();
        expect(screen.getByRole("status").textContent).toContain(
          "This terminal's shell is no longer running. Reconnect starts a new shell in this tab.",
        );
      } finally {
        restart.restore();
        timer.restore();
      }
    });

    it("does not launch a restart whose terminal went away while its status was read", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      const restart = installLaunchedShellRestart();
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        let resolveStatus: (value: { id: string; running: boolean }) => void = () => {};
        invokeMock.mockImplementation(async (command: string) => {
          if (command === "get_terminal_session") {
            return new Promise((resolve) => {
              resolveStatus = resolve;
            });
          }
          if (command === "launch_terminal_job") return launchedResult("replacement-session");
          return undefined;
        });
        const view = renderInAppCommandScope(
          <PersistentTerminal
            {...disconnectedProps(createTerminalData())}
            backendManagedTerminal
            backendTerminalSessionId="dead-session"
          />,
        );

        await waitFor(() => expect(restart.pendingCount()).toBe(1));
        await advanceClock(restart);
        await waitFor(() => expect(statusCalls()).toHaveLength(1));
        // The user closes the tab while the status read is still pending.
        view.unmount();
        await act(async () => {
          resolveStatus({ id: "dead-session", running: false });
        });
        await settleTerminal();

        expect(launchCalls()).toHaveLength(0);
        expect(reconnectMock).not.toHaveBeenCalled();
      } finally {
        restart.restore();
        timer.restore();
      }
    });

    it("re-raises the notice after a manual Reconnect cannot start a new shell", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      const restart = installLaunchedShellRestart();
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        useTerminalSessionId = null;
        invokeMock.mockImplementation(async (command: string) => {
          if (command === "launch_terminal_job") throw new Error("Environment is stopped");
          return undefined;
        });
        renderInAppCommandScope(
          <PersistentTerminal
            {...disconnectedProps(createTerminalData())}
            backendManagedTerminal
          />,
        );
        await waitFor(() => expect(restart.pendingCount()).toBe(1));
        await advanceClock(restart);
        await waitFor(() => expect(timer.hasTimer()).toBe(true));
        act(() => timer.fire());

        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        expect(screen.queryByRole("status") === null).toBe(true);
        await waitFor(() => expect(launchCalls()).toHaveLength(2));
        await waitFor(() =>
          expect(mockToastError).toHaveBeenCalledWith("Could not start a new shell", {
            description: "Environment is stopped",
          }),
        );
        // The failed start leaves the tab with a Reconnect button again.
        await waitFor(() => expect(timer.hasTimer()).toBe(true));
        act(() => timer.fire());
        expect(screen.getByRole("status").textContent).toContain(
          "Reconnect starts a new shell in this tab",
        );
        expect(launchCalls()[1]![1]).not.toHaveProperty("data");
        expect(reconnectMock).not.toHaveBeenCalled();
      } finally {
        restart.restore();
        timer.restore();
      }
    });

    it("leaves a new session id to the pane snapshot after a manual Reconnect", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      const restart = installLaunchedShellRestart();
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        useTerminalSessionId = null;
        let launches = 0;
        invokeMock.mockImplementation(async (command: string) => {
          if (command !== "launch_terminal_job") return undefined;
          launches += 1;
          if (launches === 1) throw new Error("Environment is stopped");
          return launchedResult("replacement-session");
        });
        renderInAppCommandScope(
          <PersistentTerminal
            {...disconnectedProps(createTerminalData())}
            backendManagedTerminal
          />,
        );
        await waitFor(() => expect(restart.pendingCount()).toBe(1));
        await advanceClock(restart);
        await waitFor(() => expect(timer.hasTimer()).toBe(true));
        act(() => timer.fire());

        fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
        await waitFor(() => expect(launchCalls()).toHaveLength(2));
        await settleTerminal();

        // The new id arrives through the pane snapshot, which connects it.
        expect(reconnectMock).not.toHaveBeenCalled();
        expect(mockToastError).not.toHaveBeenCalled();
      } finally {
        restart.restore();
        timer.restore();
      }
    });

    it("routes the input-failure toast's Reconnect through the new-shell recovery", async () => {
      const timer = interceptDisconnectedNoticeTimer();
      const restart = installLaunchedShellRestart();
      try {
        useTerminalIsConnected = false;
        useTerminalIsConnecting = false;
        useTerminalSessionId = null;
        let launches = 0;
        invokeMock.mockImplementation(async (command: string) => {
          if (command !== "launch_terminal_job") return undefined;
          launches += 1;
          if (launches === 1) throw new Error("Environment is stopped");
          return launchedResult("replacement-session");
        });
        renderInAppCommandScope(
          <PersistentTerminal
            {...disconnectedProps(createTerminalData())}
            backendManagedTerminal
          />,
        );
        await waitFor(() => expect(restart.pendingCount()).toBe(1));
        await advanceClock(restart);
        await waitFor(() => expect(launchCalls()).toHaveLength(1));

        // What the toast's Reconnect action calls once typing into the dead tab fails.
        const onReconnectRequest = lastUseTerminalOptions?.onReconnectRequest;
        expect(onReconnectRequest).toBeDefined();
        act(() => onReconnectRequest!());

        await waitFor(() => expect(launchCalls()).toHaveLength(2));
        expect(launchCalls()[1]![1]).toMatchObject({ tabId: "tab-1", tabType: "plain" });
        expect(launchCalls()[1]![1]).not.toHaveProperty("data");
      } finally {
        restart.restore();
        timer.restore();
      }
    });

    it("keeps the hook's own Reconnect for terminals the renderer can recreate", async () => {
      useTerminalIsConnected = true;
      renderInAppCommandScope(<PersistentTerminal {...disconnectedProps(createTerminalData())} />);
      await waitFor(() => expect(lastUseTerminalOptions).toBeDefined());
      expect(lastUseTerminalOptions?.onReconnectRequest).toBeUndefined();
    });
  });

  it("preserves xterm parser state and discards a truncated tail when no durable history exists", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const arbitraryTail = new Uint8Array([0x9b, 0x33, 0x31, 0x6d, 0xf0, 0x9f]);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    act(() => {
      lastUseTerminalOptions!.onReplay!(arbitraryTail, {
        preserveExisting: false,
        degraded: "truncated",
      });
    });

    expect(terminal.clear).not.toHaveBeenCalled();
    expect(terminal.reset).not.toHaveBeenCalled();
    expect(terminal.write).not.toHaveBeenCalled();
    expect(terminal.write).not.toHaveBeenCalledWith(arbitraryTail);
    expect(screen.getByRole("status").textContent).toContain("Earlier output may be unavailable");
  });

  it("opens earlier output and returns to the live terminal", async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === "get_terminal_history_page") {
        return {
          formatVersion: 1,
          historyId: "history",
          rows: [{ id: "1:0", text: "retained output" }],
          previousCursor: null,
          earliestAvailable: true,
          historyTruncated: false,
          historyGap: true,
        };
      }
      return undefined;
    });
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open earlier terminal output" }));
    expect(await screen.findByText("retained output")).toBeDefined();
    expect(screen.getByRole("status").textContent).toContain("Archive has a gap");
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    expect(screen.queryByRole("region", { name: "Earlier terminal output" }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "Open earlier terminal output" })).toBeDefined();
  });

  it("reveals the history button only while the pointer is in the top-right corner", () => {
    const { container } = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );
    const historyButton = screen.getByRole("button", { name: "Open earlier terminal output" });
    const terminalElement = container.querySelector(".inset-x-0") as HTMLElement;
    const rect = { top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600 };
    terminalElement.getBoundingClientRect = () => ({ ...rect, x: 0, y: 0, toJSON: () => rect });

    expect(historyButton.classList.contains("hover-fine:opacity-0")).toBe(true);
    expect(historyButton.classList.contains("hover-fine:pointer-events-none")).toBe(true);
    fireEvent.mouseMove(terminalElement, { clientX: 780, clientY: 20 });
    expect(historyButton.classList.contains("hover-fine:opacity-0")).toBe(false);
    expect(historyButton.classList.contains("hover-fine:pointer-events-none")).toBe(false);
    // Moving onto the sibling toolbar must not hide it during terminal leave.
    fireEvent.mouseLeave(terminalElement, { relatedTarget: historyButton });
    expect(historyButton.classList.contains("hover-fine:opacity-0")).toBe(false);
    fireEvent.mouseEnter(historyButton, { relatedTarget: terminalElement });
    expect(historyButton.classList.contains("hover-fine:pointer-events-none")).toBe(false);
    fireEvent.mouseLeave(historyButton, { relatedTarget: terminalElement });
    fireEvent.mouseEnter(terminalElement, { clientX: 780, clientY: 40 });
    expect(historyButton.classList.contains("hover-fine:opacity-0")).toBe(false);
    fireEvent.mouseMove(terminalElement, { clientX: 100, clientY: 300 });
    expect(historyButton.classList.contains("hover-fine:opacity-0")).toBe(true);
    fireEvent.mouseMove(terminalElement, { clientX: 780, clientY: 20 });
    fireEvent.mouseLeave(terminalElement, { relatedTarget: document.body });
    expect(historyButton.classList.contains("hover-fine:opacity-0")).toBe(true);
  });

  it("keeps history usable alongside manual setup completion in the shared toolbar", async () => {
    setMobileViewport(true);
    const onSetupComplete = mock(() => {});
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab
        paneId="pane-1"
        isSetupTab
        onSetupComplete={onSetupComplete}
      />,
    );
    const history = screen.getByRole("button", { name: "Open earlier terminal output" });
    const setup = screen.getByRole("button", { name: "Mark setup complete" });
    expect(history.parentElement === setup.parentElement).toBe(true);
    expect(history.parentElement?.classList.contains("pointer-events-none")).toBe(true);
    fireEvent.click(history);
    expect(screen.getByRole("region", { name: "Earlier terminal output" })).toBeDefined();
    expect(onSetupComplete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Return to live terminal" }));
    fireEvent.click(setup);
    expect(onSetupComplete).toHaveBeenCalledWith({ persistSetupComplete: false });
    expect(screen.queryByRole("button", { name: "Mark setup complete" }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "Open earlier terminal output" })).toBeDefined();
  });

  it("replaces a truncated tail with late durable history plus post-snapshot live output", async () => {
    let resolvePersistentBuffer: ((buffer: string | null) => void) | undefined;
    persistentSessionStore.loadSessionBuffer.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolvePersistentBuffer = resolve;
        }),
    );
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "persistent-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "disconnected",
        hasLaunchedCommand: false,
      },
    ];
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const truncatedTail = new TextEncoder().encode("possibly overlapping tail\r\n");
    const live = new TextEncoder().encode("live after snapshot\r\n");

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(lastUseTerminalOptions?.onReplay).toBeDefined();
      expect(resolvePersistentBuffer).toBeDefined();
    });
    act(() => {
      lastUseTerminalOptions!.onReplay!(truncatedTail, {
        preserveExisting: false,
        degraded: "truncated",
      });
      terminalOnData?.(live);
    });

    await act(async () => {
      resolvePersistentBuffer!("durable checkpoint\r\n");
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(new TextDecoder().decode(terminal.write.mock.calls.at(-1)?.[0] as Uint8Array)).toBe(
        "durable checkpoint\r\nlive after snapshot\r\n",
      );
    });
    expect(screen.getByRole("status").textContent).toContain("Terminal history was truncated");
  });

  it.each(["null", "reject"] as const)(
    "retains interim output when a delayed durable buffer resolves with %s",
    async (outcome) => {
      let resolvePersistentBuffer: ((buffer: string | null) => void) | undefined;
      let rejectPersistentBuffer: ((error: Error) => void) | undefined;
      persistentSessionStore.loadSessionBuffer.mockImplementation(
        () =>
          new Promise<string | null>((resolve, reject) => {
            resolvePersistentBuffer = resolve;
            rejectPersistentBuffer = reject;
          }),
      );
      persistentSessionStore.getSessionsByEnvironment = () => [
        {
          id: "persistent-session",
          environmentId: "env-1",
          containerId: "container-1",
          tabId: "tab-1",
          sessionType: "plain",
          status: "disconnected",
          hasLaunchedCommand: false,
        },
      ];
      const terminalData = createTerminalData();
      const terminal = terminalData.terminal as unknown as MockTerminal;

      renderInAppCommandScope(
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType="plain"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive
          isFocused
          isFirstTab={false}
          paneId="pane-1"
        />,
      );

      await waitFor(() => {
        expect(lastUseTerminalOptions?.onReplay).toBeDefined();
        expect(resolvePersistentBuffer).toBeDefined();
      });
      const replacement = new TextEncoder().encode("replacement\r\n");
      const interim = new TextEncoder().encode("interim\r\n");
      act(() => {
        lastUseTerminalOptions!.onReplay!(replacement, { preserveExisting: true });
        terminalOnData?.(interim);
      });

      await act(async () => {
        if (outcome === "null") {
          resolvePersistentBuffer!(null);
        } else {
          rejectPersistentBuffer!(new Error("storage unavailable"));
        }
        await Promise.resolve();
      });

      expect(terminal.clear).toHaveBeenCalledTimes(1);
      expect(terminal.reset).toHaveBeenCalledTimes(1);
      expect(terminal.write.mock.calls.map((call) => call[0])).toContain(replacement);
      expect(terminal.write.mock.calls.map((call) => call[0])).toContain(interim);
      if (outcome === "reject") {
        expect(screen.getByRole("status").textContent).toContain(
          "Saved terminal history could not be loaded",
        );
      }
    },
  );

  it("bounds output retained while a durable buffer load is hung", async () => {
    let resolvePersistentBuffer: ((buffer: string | null) => void) | undefined;
    persistentSessionStore.loadSessionBuffer.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolvePersistentBuffer = resolve;
        }),
    );
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "persistent-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "disconnected",
        hasLaunchedCommand: false,
      },
    ];
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(lastUseTerminalOptions?.onReplay).toBeDefined();
      expect(resolvePersistentBuffer).toBeDefined();
    });
    await act(async () => {
      await lastUseTerminalOptions!.onReplay!(new Uint8Array(), { preserveExisting: true });
      terminalOnData?.(new Uint8Array(600 * 1024));
      terminalOnData?.(new Uint8Array(600 * 1024));
    });

    expect(screen.getByRole("status").textContent).toContain("Current output was retained");
    const resetCountBeforeResolution = terminal.reset.mock.calls.length;

    await act(async () => {
      resolvePersistentBuffer!("late history");
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        appCommandStore(terminalSessionStore).getState().sessions.get("container-1:tab-1")
          ?.serializedBuffer,
      ).toBe("late history");
    });
    expect(terminal.reset).toHaveBeenCalledTimes(resetCountBeforeResolution);
  });

  it("uses replayed plain-terminal output for local workspace readiness", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((environment) =>
        environment.id === "env-1"
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/worktree",
            }
          : environment,
      ),
    }));
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData({ containerId: null })}
        tabId="tab-1"
        tabType="plain"
        containerId={null}
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    act(() => {
      lastUseTerminalOptions!.onReplay!(new TextEncoder().encode("$ "), {
        preserveExisting: false,
      });
    });

    await waitFor(() => {
      expect(onReady).toHaveBeenCalledWith({
        persistSetupComplete: false,
        workspaceReady: true,
      });
    });
  });

  it.each([
    ["zsh arrow", "➜ "],
    ["alternate prompt", "❯ "],
    ["dollar prompt", "$ "],
    ["percent prompt", "% "],
    ["long completed startup output", `${"x".repeat(501)}\n`],
  ])("recognizes %s as first-tab local readiness", async (_label, output) => {
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((environment) =>
        environment.id === "env-1"
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/worktree",
            }
          : environment,
      ),
    }));
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData({ containerId: null })}
        tabId="tab-1"
        tabType="plain"
        containerId={null}
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    act(() => {
      void terminalOnData?.(new TextEncoder().encode(output));
    });
    await waitFor(() => {
      expect(onReady).toHaveBeenCalledWith({
        persistSetupComplete: false,
        workspaceReady: true,
      });
    });
  });

  it("keeps local readiness detection working after truncating noisy startup output", async () => {
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((environment) =>
        environment.id === "env-1"
          ? {
              ...environment,
              containerId: null,
              environmentType: "local",
              worktreePath: "/tmp/worktree",
            }
          : environment,
      ),
    }));
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData({ containerId: null })}
        tabId="tab-1"
        tabType="plain"
        containerId={null}
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    act(() => {
      terminalOnData?.(new TextEncoder().encode("x".repeat(1500)));
      terminalOnData?.(new TextEncoder().encode("\n$ "));
    });
    await waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["a zsh prompt", "➜ "],
    ["a workspace path", "ready in /workspace/project"],
    ["substantial shell output", "x".repeat(101)],
  ])("marks a non-first tab ready after %s", async (_label, output) => {
    holdSessionPersistence();
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        initialCommands={["echo non-first-ready"]}
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(terminalOnData).toBeDefined());
    await settleTerminal();
    await advanceClock(clocks.at(BOOTSTRAP_DELAY_MS));
    expect(bootstrapWrites()).toEqual([]);
    expect(clocks.pending()).toBe(0);
    act(() => {
      void terminalOnData?.(new TextEncoder().encode(output));
    });
    await releaseBootstrapAttempt(clocks);
    await waitFor(() => {
      expect(bootstrapWrites()).toContain("echo non-first-ready\n");
    });
  });

  it("uses replayed setup output for container workspace readiness", async () => {
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab
        isSetupTab
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    await waitFor(() => expect(lastUseTerminalOptions?.onReplay).toBeDefined());
    act(() => {
      lastUseTerminalOptions!.onReplay!(
        new TextEncoder().encode(
          "Container setup completed successfully!\n=== Workspace Ready ===\n",
        ),
        { preserveExisting: false },
      );
    });

    await waitFor(() => {
      expect(onReady).toHaveBeenCalledWith({
        persistSetupComplete: true,
        workspaceReady: true,
      });
    });
  });

  it("handles terminal copy, select-all, and paste shortcuts", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    terminal.hasSelection.mockImplementation(() => true);
    terminal.getSelection.mockImplementation(() => "selected text");
    mockReadText.mockImplementation(() => Promise.resolve("pasted text"));

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(terminalKeyHandler).toBeDefined());

    expect(terminalKeyHandler!(new KeyboardEvent("keydown", { key: "c", metaKey: true }))).toBe(
      false,
    );
    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith("selected text");
    });

    expect(terminalKeyHandler!(new KeyboardEvent("keydown", { key: "a", metaKey: true }))).toBe(
      false,
    );
    expect(terminal.selectAll).toHaveBeenCalled();

    const pasteEvent = new KeyboardEvent("keydown", { key: "v", metaKey: true });
    const preventDefault = mock(() => {});
    Object.defineProperty(pasteEvent, "preventDefault", { value: preventDefault });
    expect(terminalKeyHandler!(pasteEvent)).toBe(false);

    await waitFor(() => {
      expect(preventDefault).toHaveBeenCalled();
      expect(writeMock).toHaveBeenCalledWith("pasted text");
    });
  });

  it.each(["metaKey", "ctrlKey"])(
    "yields %s+Shift+/ to the dialog without PTY input",
    async (modifier) => {
      renderInAppCommandScope(
        <>
          <KeyboardShortcutsDialog />
          <PersistentTerminal
            terminalData={createTerminalData()}
            tabId="tab-1"
            tabType="plain"
            containerId="container-1"
            environmentId="env-1"
            isEnvironmentVisible
            isActive
            isFocused
            isFirstTab={false}
            paneId="pane-1"
          />
        </>,
      );
      await waitFor(() => expect(terminalKeyHandler).toBeDefined());
      writeMock.mockClear();
      const event = new KeyboardEvent("keydown", {
        key: modifier === "ctrlKey" ? "?" : "/",
        code: "Slash",
        shiftKey: true,
        [modifier]: true,
        bubbles: true,
        cancelable: true,
      });
      const handled = terminalKeyHandler!(event);
      // xterm only emits input for keys its custom handler accepts.
      if (handled) terminalInputHandler?.("\x1f");
      expect(handled).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      fireEvent(window, event);
      await screen.findByRole("dialog", { name: "Keyboard shortcuts" });
      expect(writeMock).not.toHaveBeenCalled();
    },
  );

  it("sends Shift+Enter as LF without letting xterm submit the prompt", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="codex"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(terminalKeyHandler).toBeDefined());
    const preventDefault = mock(() => {});
    const event = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true });
    Object.defineProperty(event, "preventDefault", { value: preventDefault });

    expect(terminalKeyHandler!(event)).toBe(false);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(terminal.input).toHaveBeenCalledWith("\n");
    expect(writeMock).toHaveBeenCalledWith("\n");

    writeMock.mockClear();
    expect(terminalKeyHandler!(new KeyboardEvent("keydown", { key: "Enter" }))).toBe(true);
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("contains clipboard copy failures", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    terminal.hasSelection.mockImplementation(() => true);
    terminal.getSelection.mockImplementation(() => "selected text");
    mockWriteText.mockRejectedValueOnce(new Error("clipboard unavailable"));
    const logs = captureLogs();

    try {
      renderInAppCommandScope(
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType="plain"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive
          isFocused
          isFirstTab={false}
          paneId="pane-1"
        />,
      );

      await waitFor(() => expect(terminalKeyHandler).toBeDefined());
      expect(terminalKeyHandler!(new KeyboardEvent("keydown", { key: "c", metaKey: true }))).toBe(
        false,
      );
      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "terminal",
            event: "clipboard.copy-failed",
            fields: expect.objectContaining({
              source: "PersistentTerminal",
              error: expect.objectContaining({ message: "clipboard unavailable" }),
            }),
          }),
        ),
      );
      // The selection itself never reaches a log line.
      expect(logs.lines.join("\n")).not.toContain("selected text");
    } finally {
      logs.restore();
    }
  });

  it("reports clipboard image errors without throwing", () => {
    const logs = captureLogs();

    try {
      renderInAppCommandScope(
        <PersistentTerminal
          terminalData={createTerminalData()}
          tabId="tab-1"
          tabType="plain"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive
          isFocused
          isFirstTab={false}
          paneId="pane-1"
        />,
      );

      clipboardImagePasteOptions?.onError("image too large");
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "terminal",
          event: "clipboard.image-failed",
          fields: expect.objectContaining({
            source: "PersistentTerminal",
            error: expect.objectContaining({ message: "image too large" }),
          }),
        }),
      );
    } finally {
      logs.restore();
    }
  });

  it("handles compose, tab-switch, signal, and modifier keyboard branches", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    terminal.hasSelection.mockImplementation(() => false);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(terminalKeyHandler).toBeDefined();
      expect(composeBarOptions).toBeDefined();
    });

    expect(terminalKeyHandler!(new KeyboardEvent("keyup", { key: "v", metaKey: true }))).toBe(true);
    expect(terminalKeyHandler!(new KeyboardEvent("keydown", { key: "w", metaKey: true }))).toBe(
      false,
    );
    expect(
      terminalKeyHandler!(
        new KeyboardEvent("keydown", { key: "2", code: "Digit2", ctrlKey: true }),
      ),
    ).toBe(false);
    expect(terminalKeyHandler!(new KeyboardEvent("keydown", { key: "c", ctrlKey: true }))).toBe(
      true,
    );
    expect(
      terminalKeyHandler!(
        new KeyboardEvent("keydown", { key: "c", ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(true);
    expect(
      terminalKeyHandler!(new KeyboardEvent("keydown", { key: "c", metaKey: true, altKey: true })),
    ).toBe(true);

    act(() => {
      expect(terminalKeyHandler!(new KeyboardEvent("keydown", { key: "i", metaKey: true }))).toBe(
        false,
      );
    });
    await waitFor(() => expect(composeBarOptions?.isOpen).toBe(true));

    const composePaste = new KeyboardEvent("keydown", { key: "v", metaKey: true });
    const preventDefault = mock(() => {});
    Object.defineProperty(composePaste, "preventDefault", { value: preventDefault });
    expect(terminalKeyHandler!(composePaste)).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("resets launch readiness when the terminal moves to a replacement container", async () => {
    holdSessionPersistence();
    const terminalData = createTerminalData();
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        initialCommands={["echo ready"]}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(terminalOnData).toBeDefined());
    act(() => {
      void terminalOnData?.(new TextEncoder().encode("❯ "));
    });
    await releaseBootstrapAttempt(clocks);
    await waitFor(() => expect(bootstrapWrites()).toContain("echo ready\n"), { timeout: 1_000 });

    invokeMock.mockClear();
    useTerminalSessionId = "session-container-2";
    view.rerender(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-2"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        initialCommands={["echo ready"]}
        paneId="pane-1"
      />,
    );

    await settleTerminal();
    await advanceClock(clocks.at(BOOTSTRAP_DELAY_MS));
    expect(bootstrapWrites()).toEqual([]);
    expect(lastUseTerminalOptions?.containerId).toBe("container-2");
    act(() => {
      void terminalOnData?.(new TextEncoder().encode("replacement ❯ "));
    });
    await settleTerminal();
    expect(bootstrapWrites()).toEqual([]);
    await releaseBootstrapAttempt(clocks);
    expect(bootstrapWrites()).toEqual(["echo ready\n"]);
    expect(invokeMock).toHaveBeenCalledWith("bootstrap_terminal_session", {
      sessionId: "session-container-2",
      data: "echo ready\n",
    });
  });

  it("sends compose images sequentially before normalized single-line text", async () => {
    const terminalData = createTerminalData();

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(composeBarOptions).toBeDefined());
    writeMock.mockClear();

    const image = (id: string) => ({
      id,
      dataUrl: "",
      base64Data: "",
      width: 1,
      height: 1,
    });
    await act(async () => {
      await composeBarOptions!.onSend(
        [image("/tmp/one.png"), image("/tmp/two.png")],
        "  first line\nsecond line\r\nthird line  ",
      );
    });

    expect((writeMock as any).mock.calls.map((call: unknown[]) => call[0])).toEqual([
      "/tmp/one.png",
      "\r",
      "/tmp/two.png",
      "\r",
      "first line second line third line",
      "\r",
    ]);
    expect(terminalData.terminal.focus).toHaveBeenCalled();
  });

  it("writes escaped local image paths from the image paste hook", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-1",
          projectId: "project-1",
          name: "local-env",
          branch: "main",
          containerId: null,
          status: "running",
          prUrl: null,
          prState: null,
          hasMergeConflicts: null,
          createdAt: "2024-01-01T00:00:00.000Z",
          networkAccessMode: "restricted",
          order: 0,
          environmentType: "local",
          worktreePath: "/tmp/local-env",
        },
      ],
    });

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData({ containerId: null })}
        tabId="tab-1"
        tabType="plain"
        containerId={null}
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(clipboardImagePasteOptions).toBeDefined());
    await act(async () => {
      await clipboardImagePasteOptions!.onImageSaved("/tmp/local env/image one.png");
    });

    expect(writeMock).toHaveBeenCalledWith("/tmp/local\\ env/image\\ one.png ");
  });

  it("keeps the live xterm buffer when a terminal moves panes", async () => {
    const terminalData = createTerminalData({ serializedBuffer: "pane-buffer" });
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    view.rerender(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-2"
      />,
    );

    await waitFor(() => {
      expect(terminal.refresh).toHaveBeenCalled();
      expect(terminal.clear).not.toHaveBeenCalled();
      expect(terminal.write).not.toHaveBeenCalled();
    });
  });

  it("orders hidden queued bytes before an authoritative reset and later live output", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const writes: Array<() => void> = [];
    let screen = "";
    terminal.reset.mockImplementation(() => {
      screen = "";
    });
    terminal.write.mockImplementation((data: string | Uint8Array, parsed?: () => void) => {
      writes.push(() => {
        screen += typeof data === "string" ? data : new TextDecoder().decode(data);
        parsed?.();
      });
    });

    const props = {
      terminalData,
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isFirstTab: false,
      paneId: "pane-1",
    };
    const view = renderInAppCommandScope(
      <PersistentTerminal {...props} isActive isFocused={false} isEnvironmentVisible={false} />,
    );
    await act(async () => {
      terminalOnData?.(new TextEncoder().encode("old"));
      expect(writes).toHaveLength(0); // Active tab in a hidden environment.
      const replay = lastUseTerminalOptions!.onReplay!(new TextEncoder().encode("snapshot"), {
        preserveExisting: false,
      });
      expect(terminal.reset).not.toHaveBeenCalled();
      view.rerender(<PersistentTerminal {...props} isActive isFocused isEnvironmentVisible />);
      terminalOnData?.(new TextEncoder().encode("later"));
      // Reveal may be committed after act, so explicitly apply the writes in
      // separate turns while keeping the fake parser asynchronous.
      for (const parse of writes.splice(0)) parse();
      await replay;
    });
    act(() => {
      for (const parse of writes.splice(0)) parse();
    });
    expect(screen).toBe("snapshotlater");
  });

  it("does not let a gesture after reveal authorize queued clipboard output", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const clipboard = mock(async (_text: string) => {});
    // Register against the same terminal instance PersistentTerminal receives.
    Object.assign(terminal, { loadAddon: () => {} });
    const addon = installOsc52ClipboardHandler(terminalData.terminal, { writeText: clipboard });
    let keydown: ((event: Event) => void) | undefined;
    const host = {
      addEventListener: (name: string, callback: (event: Event) => void) => {
        if (name === "keydown") keydown = callback;
      },
      removeEventListener() {},
    } as unknown as HTMLElement;
    const writes: Array<() => void> = [];
    terminal.write.mockImplementation((data: Uint8Array | string, parsed?: () => void) => {
      writes.push(() => {
        if (data instanceof Uint8Array) terminalOscHandler?.(new TextDecoder().decode(data));
        parsed?.();
      });
    });

    const props = {
      terminalData,
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isFirstTab: false,
      paneId: "pane-1",
    };
    const view = renderInAppCommandScope(
      <PersistentTerminal {...props} isActive={false} isFocused={false} isEnvironmentVisible />,
    );
    try {
      act(() => {
        terminalOnData?.(new TextEncoder().encode("c;aGlkZGVu"));
      });
      expect(writes).toHaveLength(0);
      view.rerender(<PersistentTerminal {...props} isActive isFocused isEnvironmentVisible />);
      bindOsc52ClipboardGestures(terminalData.terminal, host);
      keydown?.({ isTrusted: true } as Event);
      act(() => {
        for (const parse of writes.splice(0)) parse();
      });
      expect(clipboard).not.toHaveBeenCalled();

      // The same trusted gesture can still authorize a new visible response.
      act(() => {
        terminalOnData?.(new TextEncoder().encode("c;dmlzaWJsZQ=="));
      });
      act(() => {
        for (const parse of writes.splice(0)) parse();
      });
      expect(clipboard).toHaveBeenCalledWith("visible");
    } finally {
      view.unmount();
      addon.dispose();
    }
  });

  it("recreates the terminal when the persisted container has lost xterm DOM", async () => {
    const terminalData = createTerminalData();
    storedContainerElement.textContent = "";

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(portalStoreActions.recreateTerminal).toHaveBeenCalledWith(
        "bk_persistent-terminal-node",
        "env-1",
        "tab-1",
        createXtermTerminal,
      );
    });
  });

  it("adopts the container that holds the opened xterm instead of recreating it", async () => {
    const terminalData = createTerminalData();
    // A second open left the store pointing at an empty container while the
    // xterm element stayed in the first one.
    storedContainerElement.textContent = "";
    const emptyStoredContainer = storedContainerElement;
    const openedContainer = document.createElement("div");
    const xtermElement = document.createElement("div");
    xtermElement.className = "xterm";
    openedContainer.appendChild(xtermElement);
    (portalTerminal as unknown as { element: HTMLElement }).element = xtermElement;

    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(portalStoreActions.setTerminalContainer).toHaveBeenCalledWith(
        "bk_persistent-terminal-node",
        "env-1",
        "tab-1",
        openedContainer,
      );
    });
    expect(portalStoreActions.recreateTerminal).not.toHaveBeenCalled();
    expect(portalTerminal!.open).not.toHaveBeenCalled();
    expect(view.container.contains(xtermElement)).toBe(true);
    expect(view.container.contains(emptyStoredContainer)).toBe(false);
  });

  it("does not open an xterm a second time before the store reports it opened", async () => {
    portalTerminalIsOpened = false;
    const terminalData = createTerminalData({ isOpened: false });
    const openedContainer = storedContainerElement;
    const xtermElement = openedContainer.querySelector<HTMLElement>(".xterm")!;
    (portalTerminal as unknown as { element: HTMLElement }).element = xtermElement;

    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(portalStoreActions.markTerminalOpened).toHaveBeenCalled();
    });
    expect(portalTerminal!.open).not.toHaveBeenCalled();
    expect(portalStoreActions.recreateTerminal).not.toHaveBeenCalled();
    expect(view.container.contains(xtermElement)).toBe(true);
  });

  it("launches Codex terminal mode with one-shot model, effort, speed, and prompt", async () => {
    appCommandStore(paneLayoutStore).setState((state) => {
      const environments = new Map(state.environments);
      const environment = environments.get("env-1")!;
      if (environment.root.kind !== "leaf") throw new Error("expected leaf");
      environments.set("env-1", {
        ...environment,
        root: {
          ...environment.root,
          tabs: environment.root.tabs.map((tab) => ({
            ...tab,
            initialAgentModel: "gpt-review",
            initialReasoningEffort: "high",
            initialFastMode: false,
          })),
        },
      });
      return { environments };
    });

    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="codex"
        containerId="container-1"
        environmentId="env-1"
        initialPrompt={"Fix the failing tests"}
        initialAgentModel="gpt-review"
        initialReasoningEffort="high"
        initialFastMode={false}
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await releaseBootstrapAttempt(clocks);
    await waitFor(() => {
      expect(bootstrapWrites()).toContain(
        'codex --model "gpt-review" --config "model_reasoning_effort=\\"high\\"" --config "service_tier=\\"default\\"" "Fix the failing tests"\n',
      );
    });
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-1")[0]).toMatchObject({
      initialAgentModel: undefined,
      initialReasoningEffort: undefined,
      initialFastMode: undefined,
    });
  });

  it("retains one-shot launch options until the environment is ready, then consumes them", async () => {
    // The whole point of the tab-level options is that they outlive a renderer
    // reload that happens before the agent command runs. A terminal tab waits on
    // a PTY readiness marker, so this is the longest-lived unconsumed window in
    // the app — and the one a test must pin, or the retention could be deleted
    // without any suite noticing.
    appCommandStore(paneLayoutStore).setState((state) => {
      const environments = new Map(state.environments);
      const environment = environments.get("env-1")!;
      if (environment.root.kind !== "leaf") throw new Error("expected leaf");
      environments.set("env-1", {
        ...environment,
        root: {
          ...environment.root,
          tabs: environment.root.tabs.map((tab) => ({
            ...tab,
            initialAgentModel: "gpt-review",
            initialReasoningEffort: "high",
          })),
        },
      });
      return { environments };
    });

    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="codex"
        containerId="container-1"
        environmentId="env-1"
        initialPrompt="Fix the failing tests"
        initialAgentModel="gpt-review"
        initialReasoningEffort="high"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
      />,
    );

    // A first container tab with no prior session waits for the setup marker
    // before it is allowed to launch, so nothing has run yet.
    await act(async () => {
      await Promise.resolve();
    });
    expect(writeMock).not.toHaveBeenCalled();
    expect(clocks.pending()).toBe(0);
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-1")[0]).toMatchObject({
      initialAgentModel: "gpt-review",
      initialReasoningEffort: "high",
    });

    await act(async () => {
      terminalOnData?.(new TextEncoder().encode("=== Workspace Ready ===\n"));
      await Promise.resolve();
    });

    await releaseBootstrapAttempt(clocks);
    await waitFor(() => {
      expect(bootstrapWrites()).toContain(
        'codex --model "gpt-review" --config "model_reasoning_effort=\\"high\\"" "Fix the failing tests"\n',
      );
    });
    expect(appCommandStore(paneLayoutStore).getState().getAllTabs("env-1")[0]).toMatchObject({
      initialAgentModel: undefined,
      initialReasoningEffort: undefined,
    });
  });

  it("creates persistent sessions for local terminals with an empty container id", async () => {
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-1",
          projectId: "project-1",
          name: "local-env",
          branch: "main",
          containerId: null,
          status: "running",
          prUrl: null,
          prState: null,
          hasMergeConflicts: null,
          createdAt: "2024-01-01T00:00:00.000Z",
          networkAccessMode: "restricted",
          order: 0,
          environmentType: "local",
          worktreePath: "/tmp/local-env",
        },
      ],
    });

    appCommandStore(paneLayoutStore).setState({
      environments: new Map([
        [
          "env-1",
          {
            root: {
              kind: "leaf",
              id: "pane-1",
              tabs: [{ id: "tab-1", type: "claude" }],
              activeTabId: "tab-1",
            },
            activePaneId: "pane-1",
            containerId: null,
          },
        ],
      ]),
      activeEnvironmentId: "env-1",
    });

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData({ containerId: null })}
        tabId="tab-1"
        tabType="claude"
        containerId={null}
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(persistentSessionStore.createSession).toHaveBeenCalledWith(
        "env-1",
        "",
        "tab-1",
        "claude",
      );
    });
  });

  it("marks a reused container as ready when setup reports it is already set up", async () => {
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    await act(async () => {
      terminalOnData?.(new TextEncoder().encode("Workspace already set up.\n"));
    });

    await waitFor(() => {
      expect(onReady).toHaveBeenCalled();
    });

    expect(onReady).toHaveBeenCalledWith({
      persistSetupComplete: true,
      workspaceReady: true,
    });
  });

  it("does not persist completion when container setup fails", async () => {
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    await act(async () => {
      terminalOnData?.(
        new TextEncoder().encode("=== Workspace Setup Failed ===\n=== Workspace Ready ===\n"),
      );
    });

    await waitFor(() => {
      expect(onReady).toHaveBeenCalledWith({
        persistSetupComplete: false,
        workspaceReady: true,
      });
    });
  });

  it("marks workspace ready when a reconnected first tab buffer contains setup completion", async () => {
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );
    appCommandStore(terminalSessionStore).setState({
      sessions: new Map([
        [
          "container-1:tab-1",
          {
            sessionId: "existing-session-1",
            hasLaunchedCommand: false,
            serializedBuffer: "Container setup completed successfully!\n=== Workspace Ready ===\n",
          },
        ],
      ]),
    });

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    await waitFor(() => {
      expect(onReady).toHaveBeenCalledWith({
        persistSetupComplete: true,
        workspaceReady: true,
      });
    });

    await act(async () => {
      await Promise.resolve();
    });

    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("keeps setup detection active when reconnecting an unfinished first tab", async () => {
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );
    appCommandStore(terminalSessionStore).setState({
      sessions: new Map([
        [
          "container-1:tab-1",
          {
            sessionId: "existing-session-1",
            hasLaunchedCommand: false,
            serializedBuffer: "Installing dependencies...\n",
          },
        ],
      ]),
    });

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    await act(async () => {
      terminalOnData?.(new TextEncoder().encode("=== Workspace Ready ===\n"));
    });

    await waitFor(() => {
      expect(onReady).toHaveBeenCalledWith({
        persistSetupComplete: true,
        workspaceReady: true,
      });
    });
  });

  it("stores a replacement PTY session id over a stale existing id", async () => {
    appCommandStore(terminalSessionStore).setState({
      sessions: new Map([
        [
          "container-1:tab-1",
          {
            sessionId: "stale-session",
            hasLaunchedCommand: false,
          },
        ],
      ]),
      composeDraftText: new Map(),
      composeDraftImages: new Map(),
    });

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(
        appCommandStore(terminalSessionStore).getState().sessions.get("container-1:tab-1")
          ?.sessionId,
      ).toBe("session-1");
    });
  });

  it("only signals setup completion when the OSC success marker arrives", async () => {
    const onSetupComplete = mock((_payload: { persistSetupComplete: boolean }) => {});

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        isSetupTab={true}
        onSetupComplete={onSetupComplete}
      />,
    );

    await act(async () => {
      expect(terminalOscHandler?.("unexpected")).toBe(true);
    });
    expect(onSetupComplete).not.toHaveBeenCalled();

    await act(async () => {
      expect(terminalOscHandler?.("setup_done")).toBe(true);
    });
    expect(onSetupComplete).toHaveBeenCalledWith({ persistSetupComplete: true });
  });

  it("signals completion without persistence when the OSC failure marker arrives", async () => {
    const onSetupComplete = mock((_payload: { persistSetupComplete: boolean }) => {});

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        isSetupTab={true}
        onSetupComplete={onSetupComplete}
      />,
    );

    await act(async () => {
      expect(terminalOscHandler?.("setup_failed")).toBe(true);
    });
    expect(onSetupComplete).toHaveBeenCalledWith({ persistSetupComplete: false });
  });

  it("treats the manual setup-complete button as a runtime-only override", async () => {
    const onSetupComplete = mock((_payload: { persistSetupComplete: boolean }) => {});
    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        isSetupTab={true}
        onSetupComplete={onSetupComplete}
      />,
    );

    await act(async () => {
      fireEvent.click(view.getByText("Mark setup complete"));
    });

    expect(onSetupComplete).toHaveBeenCalledWith({ persistSetupComplete: false });
  });

  it("hides the manual setup-complete button once the environment records setup as done", async () => {
    // `isSetupTab` now survives a pane-layout restore, and `setupCompleteRef` is
    // only ever set by a live OSC marker — so it resets to false on every mount.
    // Without the authoritative check, a reload would re-offer "Mark setup
    // complete" for setup that finished long ago.
    appCommandStore(environmentStore).setState((state) => ({
      ...state,
      environments: state.environments.map((environment) =>
        environment.id === "env-1" ? { ...environment, setupScriptsComplete: true } : environment,
      ),
    }));

    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        isSetupTab={true}
        onSetupComplete={mock(() => {})}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(view.queryByText("Mark setup complete") === null).toBe(true);
  });

  it("still offers the manual setup-complete button while setup is unfinished", async () => {
    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        isSetupTab={true}
        onSetupComplete={mock(() => {})}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(view.queryByText("Mark setup complete")).not.toBeNull();
  });

  it("emits success and failure OSC markers for setup completion", async () => {
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        initialCommands={["false", "echo ok"]}
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
        isSetupTab={true}
      />,
    );

    let setupWrite: string | undefined;
    await releaseBootstrapAttempt(clocks);
    await waitFor(() => {
      const writes = bootstrapWrites();
      setupWrite = writes.find(
        (entry: unknown) =>
          typeof entry === "string" && entry.includes("(false && echo ok) && printf"),
      );
      expect(setupWrite).toBeDefined();
    });

    expect(setupWrite).toBeDefined();
    expect(setupWrite).toContain("setup_done");
    expect(setupWrite).toContain("|| printf");
    expect(setupWrite).toContain("setup_failed");
  });

  it("launches first container setup commands without waiting for workspace-ready output", async () => {
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        initialCommands={["/usr/local/bin/workspace-setup.sh"]}
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        isSetupTab={true}
      />,
    );

    await releaseBootstrapAttempt(clocks);
    await waitFor(() => {
      const writes = bootstrapWrites();
      expect(
        writes.some(
          (entry: unknown) =>
            typeof entry === "string" &&
            entry.includes("/usr/local/bin/workspace-setup.sh") &&
            entry.includes("setup_done"),
        ),
      ).toBe(true);
    });
  });

  it("waits for hidden output to parse before persisting the buffer on cleanup", async () => {
    const terminalData = createTerminalData();
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const writes: Array<() => void> = [];
    let screen = "persisted-buffer";
    (terminalData.serializeAddon.serialize as ReturnType<typeof mock>).mockImplementation(
      () => screen,
    );
    terminal.write.mockImplementation((data: string | Uint8Array, parsed?: () => void) => {
      writes.push(() => {
        screen += typeof data === "string" ? data : new TextDecoder().decode(data);
        parsed?.();
      });
    });
    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive={false}
        isFocused={false}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );
    await waitFor(() => expect(persistentSessionStore.createSession).toHaveBeenCalled());
    act(() => {
      terminalOnData?.(new TextEncoder().encode("-hidden-tail"));
    });
    expect(writes).toHaveLength(0);
    view.unmount();
    expect(persistentSessionStore.saveSessionBuffer).not.toHaveBeenCalled();
    act(() => {
      for (const parse of writes.splice(0)) parse();
    });
    await waitFor(() => {
      expect(persistentSessionStore.saveSessionBuffer).toHaveBeenCalledWith(
        "persistent-1",
        "persisted-buffer-hidden-tail",
      );
    });
  });

  it("does not upload an unchanged buffer twice for the same persistent session", async () => {
    const terminalData = createTerminalData();
    let screen = "seeded-screen";
    (terminalData.serializeAddon.serialize as ReturnType<typeof mock>).mockImplementation(
      () => screen,
    );
    const mountAndUnmount = async () => {
      const view = renderInAppCommandScope(
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType="plain"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive
          isFocused
          isFirstTab={false}
          paneId="pane-1"
        />,
      );
      await waitFor(() => expect(persistentSessionStore.createSession).toHaveBeenCalled());
      view.unmount();
      cleanup();
    };

    await mountAndUnmount();
    await waitFor(() =>
      expect(persistentSessionStore.saveSessionBuffer).toHaveBeenCalledWith(
        "persistent-1",
        "seeded-screen",
      ),
    );
    const savesAfterFirst = persistentSessionStore.saveSessionBuffer.mock.calls.length;

    // The same xterm, the same screen: nothing new to upload.
    await mountAndUnmount();
    expect(persistentSessionStore.saveSessionBuffer.mock.calls.length).toBe(savesAfterFirst);

    screen = "seeded-screen-and-more";
    await mountAndUnmount();
    await waitFor(() =>
      expect(persistentSessionStore.saveSessionBuffer).toHaveBeenLastCalledWith(
        "persistent-1",
        "seeded-screen-and-more",
      ),
    );
  });

  it("contains serialization failures during cleanup", async () => {
    const terminalData = createTerminalData();
    const serialize = terminalData.serializeAddon.serialize as unknown as ReturnType<typeof mock>;
    serialize.mockImplementation(() => {
      throw new Error("serializer unavailable");
    });
    const logs = captureLogs();

    try {
      const view = renderInAppCommandScope(
        <PersistentTerminal
          terminalData={terminalData}
          tabId="tab-1"
          tabType="claude"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible
          isActive
          isFocused
          isFirstTab={false}
          paneId="pane-1"
        />,
      );
      await waitFor(() => expect(terminalInputHandler).toBeDefined());

      view.unmount();

      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "terminal",
          event: "buffer.serialize-failed",
          fields: expect.objectContaining({
            error: expect.objectContaining({ message: "serializer unavailable" }),
          }),
        }),
      );
      expect(terminalInputDisposables[0]?.dispose).toHaveBeenCalled();
    } finally {
      logs.restore();
    }
  });

  it("does not replace a durable buffer with a substantially shorter cleanup snapshot", async () => {
    const sessionKey = createSessionKey("container-1", "tab-1", "env-1");
    const durableBuffer = "x".repeat(100);
    appCommandStore(terminalSessionStore).setState({
      sessions: new Map([
        [
          sessionKey,
          {
            sessionId: "session-existing",
            serializedBuffer: durableBuffer,
            hasLaunchedCommand: false,
          },
        ],
      ]),
    });
    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData({ serializedBuffer: "too-short" })}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(persistentSessionStore.createSession).toHaveBeenCalled());
    view.unmount();

    expect(
      appCommandStore(terminalSessionStore).getState().sessions.get(sessionKey)?.serializedBuffer,
    ).toBe(durableBuffer);
    expect(persistentSessionStore.saveSessionBuffer).not.toHaveBeenCalled();
  });

  it("loads persistent buffer when restoring an existing session", async () => {
    persistentSessionStore.loadSessionBuffer.mockImplementation(async () => "restored-buffer");
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "existing-persistent-1",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "claude",
        status: "disconnected",
        hasLaunchedCommand: true,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(persistentSessionStore.loadSessionBuffer).toHaveBeenCalledWith(
        "existing-persistent-1",
      );
    });

    await waitFor(() => {
      const sessions = appCommandStore(terminalSessionStore).getState().sessions;
      const session = sessions.get("container-1:tab-1");
      expect(session?.serializedBuffer).toBe("restored-buffer");
    });
  });

  it("loads durable history on a cold backend-managed mount with a pane session id", async () => {
    useTerminalSessionId = null;
    useTerminalIsConnected = false;
    act(() => {
      appCommandStore(terminalSessionStore)
        .getState()
        .setSession(createSessionKey("container-1", "tab-1", "env-1"), {
          sessionId: "stale-renderer-session",
        });
    });
    persistentSessionStore.loadSessionBuffer.mockResolvedValue("completed job output\r\n");
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "saved-job-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "disconnected",
        hasLaunchedCommand: true,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
        backendManagedTerminal
        backendTerminalSessionId="dead-previous-generation-session"
      />,
    );

    await waitFor(() => {
      expect(lastUseTerminalOptions).toMatchObject({
        attachExistingOnly: true,
        existingSessionId: "dead-previous-generation-session",
      });
      expect(persistentSessionStore.loadSessionBuffer).toHaveBeenCalledWith("saved-job-session");
      expect(
        appCommandStore(terminalSessionStore)
          .getState()
          .sessions.get(createSessionKey("container-1", "tab-1", "env-1"))?.serializedBuffer,
      ).toBe("completed job output\r\n");
    });
  });

  it("restores a saved setup terminal after an empty xterm remounts without a live PTY", async () => {
    useTerminalSessionId = null;
    useTerminalIsConnected = false;
    persistentSessionStore.sessionSnapshotGenerations = new Map();
    const hydration = deferred<void>();
    persistentSessionStore.loadSessionsForEnvironment.mockImplementationOnce(
      async () => hydration.promise,
    );
    const savedHistory = "saved setup output\r\n\u001b[32m❯\u001b[0m ";
    const buffer = deferred<string>();
    persistentSessionStore.loadSessionBuffer.mockReturnValue(buffer.promise);
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "saved-setup-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "connected",
        hasLaunchedCommand: false,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];
    const terminalData = createTerminalData({ isOpened: false });
    const terminal = terminalData.terminal as unknown as MockTerminal;
    const props = {
      terminalData,
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: true,
      paneId: "pane-1",
      isSetupTab: true,
    };
    const first = renderInAppCommandScope(<PersistentTerminal {...props} />);

    await act(async () => {
      await Promise.resolve();
    });
    expect(persistentSessionStore.loadSessionBuffer).not.toHaveBeenCalled();
    expect(lastUseTerminalOptions?.attachExistingOnly).toBe(true);

    persistentSessionStore.sessionSnapshotGenerations = new Map([["env-1", 1]]);
    await act(async () => {
      hydration.resolve();
      await hydration.promise;
    });

    await waitFor(() =>
      expect(persistentSessionStore.loadSessionBuffer).toHaveBeenCalledWith("saved-setup-session"),
    );
    first.unmount();
    const view = renderInAppCommandScope(
      <PersistentTerminal {...props} terminalData={{ ...terminalData, isOpened: true }} />,
    );
    await act(async () => {
      buffer.resolve(savedHistory);
      await buffer.promise;
    });

    await waitFor(() => {
      const writes = terminal.write.mock.calls.map(([data]) =>
        data instanceof Uint8Array ? new TextDecoder().decode(data) : String(data),
      );
      expect(writes).toContain("saved setup output\r\n\u001b[32m❯\u001b[0m ");
    });

    // A later checkpoint must not re-clear a terminal that has already painted.
    // Periodic buffer saves keep republishing serializedBuffer, and the direct
    // paint resets the parser, so repeating it would wipe the visible output.
    const resetsAfterPaint = terminal.reset.mock.calls.length;
    act(() => {
      appCommandStore(terminalSessionStore)
        .getState()
        .setSerializedBuffer(
          createSessionKey("container-1", "tab-1", "env-1"),
          "saved setup output\r\nnewer checkpoint\r\n",
        );
    });
    view.rerender(<PersistentTerminal {...props} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(terminal.reset.mock.calls.length).toBe(resetsAfterPaint);
    const writesAfter = terminal.write.mock.calls.map(([data]) =>
      data instanceof Uint8Array ? new TextDecoder().decode(data) : String(data),
    );
    expect(writesAfter).not.toContain("saved setup output\r\nnewer checkpoint\r\n");
  });

  it("marks workspace ready when an asynchronously restored first-tab buffer contains setup completion", async () => {
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );
    persistentSessionStore.loadSessionBuffer.mockImplementation(
      async () => "Container setup completed successfully!\n=== Workspace Ready ===\n",
    );
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "existing-setup-session-1",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "disconnected",
        hasLaunchedCommand: false,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    await waitFor(() => {
      expect(onReady).toHaveBeenCalledWith({
        persistSetupComplete: true,
        workspaceReady: true,
      });
    });
  });

  it("does not persist completion when an asynchronously restored first-tab buffer contains setup failure", async () => {
    const onReady = mock(
      (_payload: { persistSetupComplete: boolean; workspaceReady?: boolean }) => {},
    );
    persistentSessionStore.loadSessionBuffer.mockImplementation(
      async () => "=== Workspace Setup Failed ===\n=== Workspace Ready ===\n",
    );
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "existing-failed-setup-session-1",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "disconnected",
        hasLaunchedCommand: false,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={true}
        paneId="pane-1"
        onReady={onReady}
      />,
    );

    await waitFor(() => {
      expect(onReady).toHaveBeenCalledWith({
        persistSetupComplete: false,
        workspaceReady: true,
      });
    });
  });

  it("updates session status to connected when reconnecting a disconnected session", async () => {
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "disconnected-session-1",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "claude",
        status: "disconnected",
        hasLaunchedCommand: false,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(persistentSessionStore.updateSessionStatus).toHaveBeenCalledWith(
        "disconnected-session-1",
        "connected",
      );
    });
  });

  it("does not update session status when existing session is already connected", async () => {
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "connected-session-1",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "claude",
        status: "connected",
        hasLaunchedCommand: false,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    // Wait for session creation effect to settle
    await waitFor(() => {
      expect(persistentSessionStore.loadSessionsForEnvironment).toHaveBeenCalled();
    });

    expect(persistentSessionStore.updateSessionStatus).not.toHaveBeenCalled();
  });

  it("contains persistent-session list failures", async () => {
    persistentSessionStore.loadSessionsForEnvironment.mockImplementationOnce(async () => {
      throw new Error("list failed");
    });

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(persistentSessionStore.loadSessionsForEnvironment).toHaveBeenCalledWith("env-1");
    });
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("retries the session list until the store publishes a snapshot", async () => {
    // Everything downstream gates on a successful snapshot newer than the one
    // observed at mount. Without a retry a failed list wedges the terminal for
    // the rest of its mount: no persistent session, so the buffer is never saved.
    persistentSessionStore.sessionSnapshotGenerations = new Map();
    let attempts = 0;
    persistentSessionStore.loadSessionsForEnvironment.mockImplementation(async () => {
      attempts += 1;
      if (attempts < 2) {
        throw new Error("list failed");
      }
      persistentSessionStore.sessionSnapshotGenerations = new Map([["env-1", 1]]);
    });
    const clocks = installTerminalClocks(FIRST_RETRY_MS, SECOND_RETRY_MS);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(clocks.at(FIRST_RETRY_MS).pendingCount()).toBe(1));
    expect(persistentSessionStore.sessionSnapshotGenerations.has("env-1")).toBe(false);
    await advanceClock(clocks.at(FIRST_RETRY_MS));
    await waitFor(() => {
      expect(persistentSessionStore.sessionSnapshotGenerations.has("env-1")).toBe(true);
    });

    // The retry chain stops once a snapshot lands: the next attempt would back
    // off 500ms after the second call, and no retry is armed to make it.
    const callsAtSnapshot = persistentSessionStore.loadSessionsForEnvironment.mock.calls.length;
    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(SECOND_RETRY_MS));
    expect(persistentSessionStore.loadSessionsForEnvironment.mock.calls.length).toBe(
      callsAtSnapshot,
    );
  });

  it("does not reuse an old snapshot while the current hydration is pending or failed", async () => {
    persistentSessionStore.sessionSnapshotGenerations = new Map([["env-1", 7]]);
    const initialHydration = deferred<void>();
    let attempts = 0;
    persistentSessionStore.loadSessionsForEnvironment.mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {
        return initialHydration.promise;
      }
      persistentSessionStore.sessionSnapshotGenerations = new Map([["env-1", 8]]);
    });
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "fresh-persistent-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "connected",
        hasLaunchedCommand: false,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];
    const clocks = installTerminalClocks(FIRST_RETRY_MS);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(persistentSessionStore.loadSessionsForEnvironment).toHaveBeenCalledTimes(1);
    });
    expect(persistentSessionStore.createSession).not.toHaveBeenCalled();
    expect(persistentSessionStore.loadSessionBuffer).not.toHaveBeenCalled();

    await act(async () => {
      initialHydration.reject(new Error("fresh list failed"));
      try {
        await initialHydration.promise;
      } catch {
        // The component contains the failure and retries it.
      }
    });

    // Failed, with the retry armed: the old snapshot is still not used.
    await waitFor(() => expect(clocks.at(FIRST_RETRY_MS).pendingCount()).toBe(1));
    expect(persistentSessionStore.createSession).not.toHaveBeenCalled();
    expect(persistentSessionStore.loadSessionBuffer).not.toHaveBeenCalled();
    await advanceClock(clocks.at(FIRST_RETRY_MS));

    await waitFor(() => {
      expect(persistentSessionStore.loadSessionsForEnvironment).toHaveBeenCalledTimes(2);
      expect(persistentSessionStore.loadSessionBuffer).toHaveBeenCalledWith(
        "fresh-persistent-session",
      );
    });
    expect(persistentSessionStore.createSession).not.toHaveBeenCalled();
  });

  it("stops retrying the session list after unmount", async () => {
    persistentSessionStore.sessionSnapshotGenerations = new Map();
    persistentSessionStore.loadSessionsForEnvironment.mockImplementation(async () => {
      throw new Error("list failed");
    });
    // The 1 s clock is also Testing Library's default timeout: name another.
    const clocks = installTerminalClocks(FIRST_RETRY_MS, SECOND_RETRY_MS, THIRD_RETRY_MS);

    const view = renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(clocks.at(FIRST_RETRY_MS).pendingCount()).toBe(1), QUERY_TIMEOUT);
    await advanceClock(clocks.at(FIRST_RETRY_MS));
    await waitFor(() => expect(clocks.at(SECOND_RETRY_MS).pendingCount()).toBe(1), QUERY_TIMEOUT);
    expect(persistentSessionStore.loadSessionsForEnvironment.mock.calls.length).toBe(2);

    view.unmount();
    const callsAtUnmount = persistentSessionStore.loadSessionsForEnvironment.mock.calls.length;
    // Unmounting cancels the armed retry; running the later backoffs anyway
    // proves nothing was left behind to fire.
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(SECOND_RETRY_MS));
    await advanceClock(clocks.at(THIRD_RETRY_MS));
    expect(persistentSessionStore.loadSessionsForEnvironment.mock.calls.length).toBe(
      callsAtUnmount,
    );
  });

  it("contains persistent-session creation failures", async () => {
    persistentSessionStore.createSession.mockImplementationOnce(async () => {
      throw new Error("create failed");
    });

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(persistentSessionStore.createSession).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("contains persistent-session status update failures", async () => {
    persistentSessionStore.updateSessionStatus.mockImplementationOnce(async () => {
      throw new Error("status failed");
    });
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "disconnected-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "disconnected",
        hasLaunchedCommand: false,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      expect(persistentSessionStore.updateSessionStatus).toHaveBeenCalledWith(
        "disconnected-session",
        "connected",
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("contains throttled persistent-session activity update failures", async () => {
    persistentSessionStore.updateSessionActivity.mockImplementationOnce(async () => {
      throw new Error("activity failed");
    });
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "connected-session",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "plain",
        status: "connected",
        hasLaunchedCommand: false,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible
        isActive
        isFocused
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(terminalInputHandler).toBeDefined());
    act(() => terminalInputHandler?.("input"));
    await waitFor(() => {
      expect(persistentSessionStore.updateSessionActivity).toHaveBeenCalledWith(
        "connected-session",
      );
    });
  });

  it("restores the persistent session identity without a renderer launch latch", async () => {
    persistentSessionStore.getSessionsByEnvironment = () => [
      {
        id: "launched-session-1",
        environmentId: "env-1",
        containerId: "container-1",
        tabId: "tab-1",
        sessionType: "claude",
        status: "connected",
        hasLaunchedCommand: true,
        lastActivityAt: "2024-01-01T00:00:00.000Z",
        createdAt: "2024-01-01T00:00:00.000Z",
        order: 0,
      },
    ];

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => {
      const sessions = appCommandStore(terminalSessionStore).getState().sessions;
      const session = sessions.get("container-1:tab-1");
      expect(session?.persistentSessionId).toBe("launched-session-1");
    });
  });

  it("fills the editable compose draft with Address all and never presses Enter", async () => {
    useTerminalBootstrapped = true;
    appCommandStore(terminalSessionStore).setState({
      sessions: new Map([["container-1:tab-1", { sessionId: "session-1" }]]),
      composeDraftText: new Map(),
      composeDraftImages: new Map(),
    });

    const terminalData = createTerminalData();
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={terminalData}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        isReviewTab
        paneId="pane-1"
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Address all" }));

    // A raw PTY cannot show that its agent is idle and in Build mode, so the
    // prompt becomes a draft the user sends explicitly.
    await waitFor(() =>
      expect(
        appCommandStore(terminalSessionStore).getState().getComposeDraftText("container-1:tab-1"),
      ).toBe(ADDRESS_ALL_REVIEW_PROMPT),
    );
    expect(writeMock).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.some((call) => call[0] === "start_reviewed_prompt")).toBe(false);
  });

  it("flattens multiline compose text before writing it to Claude Code", async () => {
    useTerminalBootstrapped = true;
    appCommandStore(terminalSessionStore).setState({
      sessions: new Map([["container-1:tab-1", { sessionId: "session-1" }]]),
      composeDraftText: new Map(),
      composeDraftImages: new Map(),
    });

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await waitFor(() => expect(composeBarOptions).toBeDefined());
    await act(async () => {
      await composeBarOptions!.onSend([], "First line\n\nSecond line");
    });

    expect(writeMock.mock.calls.slice(-2)).toEqual([["First line Second line"], ["\r"]]);
  });

  it("shows Address all in the same mount after backend bootstrap succeeds", async () => {
    let attempts = 0;
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "bootstrap_terminal_session") return undefined;
      attempts += 1;
      return attempts === 1
        ? { bootstrapped: false, delivered: false, duplicate: false }
        : { bootstrapped: true, delivered: true, duplicate: false };
    });
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        isReviewTab
        paneId="pane-1"
      />,
    );

    act(() => {
      terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
    });
    await releaseBootstrapAttempt(clocks);
    await releaseBootstrapAttempt(clocks);

    expect(await screen.findByRole("button", { name: "Address all" })).toBeTruthy();
    expect(attempts).toBe(2);
    expect(markBootstrappedMock).toHaveBeenCalledWith("session-1");
  });

  it("retries a rejected bootstrap request and publishes the later success", async () => {
    let attempts = 0;
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "bootstrap_terminal_session") return undefined;
      attempts += 1;
      if (attempts === 1) throw new Error("PTY is still starting");
      return { bootstrapped: true, delivered: true, duplicate: false };
    });
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        isReviewTab
        paneId="pane-1"
      />,
    );
    act(() => {
      terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
    });
    await releaseBootstrapAttempt(clocks);
    await releaseBootstrapAttempt(clocks);

    await screen.findByRole("button", { name: "Address all" });
    expect(attempts).toBe(2);
    expect(markBootstrappedMock).toHaveBeenCalledWith("session-1");
  });

  it("surfaces a launch warning after bounded unsuccessful bootstrap attempts", async () => {
    invokeMock.mockImplementation(async (command: string) =>
      command === "bootstrap_terminal_session"
        ? { bootstrapped: false, delivered: false, duplicate: false }
        : undefined,
    );
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    act(() => {
      terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
    });
    await releaseBootstrapAttempt(clocks);
    await releaseBootstrapAttempt(clocks);
    await releaseBootstrapAttempt(clocks);

    const warning = await screen.findByRole("status");
    expect(warning.textContent).toContain("launch command could not start");
    expect(bootstrapWrites()).toHaveLength(3);
    expect(markBootstrappedMock).not.toHaveBeenCalled();
    // The bound is three attempts: no fourth is scheduled.
    expect(clocks.pending()).toBe(0);
  });

  it("cancels a scheduled bootstrap retry when the terminal unmounts", async () => {
    invokeMock.mockImplementation(async (command: string) =>
      command === "bootstrap_terminal_session"
        ? { bootstrapped: false, delivered: false, duplicate: false }
        : undefined,
    );

    const clock = installControlledTimeout(300, { label: "PersistentTerminal bootstrap flush" });
    try {
      const view = renderInAppCommandScope(
        <PersistentTerminal
          terminalData={createTerminalData()}
          tabId="tab-1"
          tabType="claude"
          containerId="container-1"
          environmentId="env-1"
          isEnvironmentVisible={true}
          isActive={true}
          isFocused={true}
          isFirstTab={false}
          paneId="pane-1"
        />,
      );

      act(() => {
        terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
      });
      await act(async () => {
        clock.advance();
        await Promise.resolve();
      });
      await waitFor(() => expect(bootstrapWrites()).toHaveLength(1));
      view.unmount();
      act(() => clock.advance());

      expect(bootstrapWrites()).toHaveLength(1);
      expect(markBootstrappedMock).not.toHaveBeenCalled();
    } finally {
      clock.restore();
    }
  });

  it("ignores a bootstrap completion from a replaced terminal session", async () => {
    let resolveFirst!: (result: {
      bootstrapped: boolean;
      delivered: boolean;
      duplicate: boolean;
    }) => void;
    let attempts = 0;
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "bootstrap_terminal_session") return undefined;
      attempts += 1;
      if (attempts === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { bootstrapped: true, delivered: true, duplicate: false };
    });

    const props = {
      terminalData: createTerminalData(),
      tabId: "tab-1",
      tabType: "claude" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
    };
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);
    act(() => {
      terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
    });
    await releaseBootstrapAttempt(clocks);
    await waitFor(() => expect(bootstrapWrites()).toHaveLength(1));

    useTerminalSessionId = "session-2";
    view.rerender(<PersistentTerminal {...props} />);
    await act(async () => {
      resolveFirst({ bootstrapped: true, delivered: true, duplicate: false });
    });
    await releaseBootstrapAttempt(clocks);

    await waitFor(() => expect(markBootstrappedMock).toHaveBeenCalledWith("session-2"));
    expect(markBootstrappedMock).not.toHaveBeenCalledWith("session-1");
  });

  it("does not re-issue the launch when an equal initialCommands array is cloned", async () => {
    /*
     * Every authoritative pane-layout refresh hands down a fresh copy of
     * `initialCommands`. Depending on that identity re-armed the bootstrap
     * effect while the first request was still in flight, and only the
     * backend's own dedup stopped the command running twice.
     */
    let resolveFirst!: (result: {
      bootstrapped: boolean;
      delivered: boolean;
      duplicate: boolean;
    }) => void;
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "bootstrap_terminal_session") return undefined;
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    });

    const terminalData = createTerminalData();
    const props = (initialCommands: string[]) => ({
      terminalData,
      tabId: "tab-1",
      tabType: "plain" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      initialCommands,
      paneId: "pane-1",
    });

    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    const view = renderInAppCommandScope(<PersistentTerminal {...props(["echo ready"])} />);
    act(() => {
      void terminalOnData?.(new TextEncoder().encode("workspace $ "));
    });
    await releaseBootstrapAttempt(clocks);
    await waitFor(() => expect(bootstrapWrites()).toHaveLength(1));

    // Equal contents, brand new array — exactly what `pane-layout-restore`
    // produces on every refresh.
    view.rerender(<PersistentTerminal {...props(["echo ready"])} />);
    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(BOOTSTRAP_DELAY_MS));

    expect(bootstrapWrites()).toEqual(["echo ready\n"]);

    await act(async () => {
      resolveFirst({ bootstrapped: true, delivered: true, duplicate: false });
    });
    await waitFor(() => expect(markBootstrappedMock).toHaveBeenCalledWith("session-1"));
    expect(bootstrapWrites()).toHaveLength(1);
  });

  it("treats a duplicate backend bootstrap as delivered", async () => {
    // The backend answers a repeat request with `delivered: false` because it
    // wrote nothing — but `bootstrapped: true` because the launch is already
    // recorded. Reading `delivered` here would retry a command that ran.
    invokeMock.mockImplementation(async (command: string) =>
      command === "bootstrap_terminal_session"
        ? { bootstrapped: true, delivered: false, duplicate: true }
        : undefined,
    );
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );
    act(() => {
      terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
    });
    await releaseBootstrapAttempt(clocks);

    await waitFor(() => expect(markBootstrappedMock).toHaveBeenCalledWith("session-1"));
    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(BOOTSTRAP_DELAY_MS));
    expect(bootstrapWrites()).toHaveLength(1);
    expect(screen.queryByRole("status") === null).toBe(true);
  });

  it("stops retrying once a bootstrap attempt succeeds", async () => {
    let attempts = 0;
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "bootstrap_terminal_session") return undefined;
      attempts += 1;
      return attempts === 1
        ? { bootstrapped: false, delivered: false, duplicate: false }
        : { bootstrapped: true, delivered: true, duplicate: false };
    });
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);

    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="claude"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );
    act(() => {
      terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
    });
    await releaseBootstrapAttempt(clocks);
    await releaseBootstrapAttempt(clocks);

    await waitFor(() => expect(markBootstrappedMock).toHaveBeenCalledWith("session-1"));
    // The bound is three attempts; without a stop the chain would reach it.
    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(BOOTSTRAP_DELAY_MS));
    expect(attempts).toBe(2);
    expect(bootstrapWrites()).toHaveLength(2);
    expect(screen.queryByRole("status") === null).toBe(true);
  });

  it("stays quiet when a mid-flight disconnect rejects the bootstrap publish", async () => {
    /*
     * `markBootstrapped` returns false when the terminal disconnected or moved
     * to another session while the request was in flight. The launch itself
     * landed, so there is nothing to warn about — and the reconnect rehydrates
     * `bootstrapped` from the backend.
     */
    markBootstrappedMock.mockImplementation(() => false);
    invokeMock.mockImplementation(async (command: string) =>
      command === "bootstrap_terminal_session"
        ? { bootstrapped: true, delivered: true, duplicate: false }
        : undefined,
    );

    const props = {
      terminalData: createTerminalData(),
      tabId: "tab-1",
      tabType: "claude" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
    };
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);
    act(() => {
      terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
    });
    await releaseBootstrapAttempt(clocks);

    await waitFor(() => expect(markBootstrappedMock).toHaveBeenCalledWith("session-1"));
    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(BOOTSTRAP_DELAY_MS));
    expect(screen.queryByRole("status") === null).toBe(true);
    expect(bootstrapWrites()).toHaveLength(1);

    // The reconnect reads `bootstrapped` back from the backend session record,
    // so the tab settles without ever launching again.
    useTerminalBootstrapped = true;
    view.rerender(<PersistentTerminal {...props} />);
    await settleTerminal();
    expect(clocks.pending()).toBe(0);
    await advanceClock(clocks.at(BOOTSTRAP_DELAY_MS));
    expect(bootstrapWrites()).toHaveLength(1);
    expect(screen.queryByRole("status") === null).toBe(true);
  });

  it("clears a stale launch warning when the terminal moves to a new session", async () => {
    invokeMock.mockImplementation(async (command: string) =>
      command === "bootstrap_terminal_session"
        ? { bootstrapped: false, delivered: false, duplicate: false }
        : undefined,
    );

    const props = {
      terminalData: createTerminalData(),
      tabId: "tab-1",
      tabType: "claude" as const,
      containerId: "container-1",
      environmentId: "env-1",
      isEnvironmentVisible: true,
      isActive: true,
      isFocused: true,
      isFirstTab: false,
      paneId: "pane-1",
    };
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    const view = renderInAppCommandScope(<PersistentTerminal {...props} />);
    act(() => {
      terminalOnData?.(new TextEncoder().encode("shell output ".repeat(12)));
    });
    await releaseBootstrapAttempt(clocks);
    await releaseBootstrapAttempt(clocks);
    await releaseBootstrapAttempt(clocks);

    const warning = await screen.findByRole("status");
    expect(warning.textContent).toContain("launch command could not start");

    // The warning names a session that no longer exists; leaving it up would
    // report a failure against a terminal that has not tried yet.
    useTerminalSessionId = "session-2";
    view.rerender(<PersistentTerminal {...props} />);
    expect(screen.queryByRole("status") === null).toBe(true);
  });

  it("launches Codex terminal mode without an initial prompt", async () => {
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="codex"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await releaseBootstrapAttempt(clocks);
    await waitFor(() => {
      expect(bootstrapWrites()).toContain("codex\n");
    });
  });

  it("escapes quotes and dollar signs in Codex prompts", async () => {
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="codex"
        containerId="container-1"
        environmentId="env-1"
        initialPrompt={'Use "$HOME" for the config path'}
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await releaseBootstrapAttempt(clocks);
    await waitFor(() => {
      expect(bootstrapWrites()).toContain('codex "Use \\"\\$HOME\\" for the config path"\n');
    });
  });

  it("preserves newlines in Codex prompts", async () => {
    const clocks = installTerminalClocks(BOOTSTRAP_DELAY_MS);
    renderInAppCommandScope(
      <PersistentTerminal
        terminalData={createTerminalData()}
        tabId="tab-1"
        tabType="codex"
        containerId="container-1"
        environmentId="env-1"
        initialPrompt={"Fix line one\nand line two"}
        isEnvironmentVisible={true}
        isActive={true}
        isFocused={true}
        isFirstTab={false}
        paneId="pane-1"
      />,
    );

    await releaseBootstrapAttempt(clocks);
    await waitFor(() => {
      expect(bootstrapWrites()).toContain('codex "Fix line one\nand line two"\n');
    });
  });

  describe("find", () => {
    const terminalView = (data = createTerminalData(), visible = true) => (
      <PersistentTerminal
        terminalData={data}
        tabId="tab-1"
        tabType="plain"
        containerId="container-1"
        environmentId="env-1"
        isEnvironmentVisible={visible}
        isActive
        isFocused={visible}
        isFirstTab={false}
        paneId="pane-1"
      />
    );
    const renderTerminal = () => renderInAppCommandScope(terminalView());
    const press = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { cancelable: true, bubbles: true, ...init });
      const stopPropagation = spyOn(event, "stopPropagation");
      let handled: boolean | undefined;
      act(() => {
        handled = terminalKeyHandler?.(event);
      });
      return { event, handled, stopPropagation };
    };

    it("releases search when the environment hides with its terminal still active", async () => {
      const data = createTerminalData();
      const view = renderInAppCommandScope(terminalView(data));
      press({ key: "f", metaKey: true });
      await waitFor(() => expect(findResultsListener).toBeDefined());
      fireEvent.change(screen.getByRole("textbox", { name: "Find in terminal" }), {
        target: { value: "warning" },
      });
      findAddon.clearDecorations.mockClear();
      view.rerender(terminalView(data, false));
      expect(findResultsListener).toBeUndefined();
      expect(findAddon.clearDecorations).toHaveBeenCalledTimes(1);
      findAddon.findPrevious.mockClear();
      view.rerender(terminalView(data));
      await waitFor(() =>
        expect(findAddon.findPrevious).toHaveBeenCalledWith(
          "warning",
          expect.objectContaining({ incremental: true }),
        ),
      );
      expect(findResultsListener).toBeDefined();
    });

    it("reports an add-on failure and searches the retained query on retry", async () => {
      renderTerminal();
      portalTerminal!.loadAddon.mockImplementationOnce(() => {
        throw new Error("load failed");
      });
      press({ key: "f", metaKey: true });
      const input = screen.getByRole("textbox", { name: "Find in terminal" });
      fireEvent.change(input, { target: { value: "warning" } });
      expect((await screen.findByRole("alert")).textContent).toContain("Find unavailable");
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(findAddon.findPrevious).toHaveBeenLastCalledWith(
          "warning",
          expect.objectContaining({ incremental: true }),
        ),
      );
      expect(screen.queryByRole("alert") === null).toBe(true);
      expect(document.activeElement === input).toBe(true);
    });

    it("opens on Cmd+F and Ctrl+Shift+F, and leaves Ctrl+F to the shell", async () => {
      renderTerminal();
      expect(press({ key: "f", ctrlKey: true }).handled).toBe(true);
      expect(screen.queryAllByRole("search")).toHaveLength(0);

      const opened = press({ key: "f", metaKey: true });
      expect(opened.handled).toBe(false);
      expect(opened.event.defaultPrevented).toBe(true);
      // A chat in another pane listens on the document for the same chord.
      expect(opened.stopPropagation).toHaveBeenCalled();
      const input = screen.getByRole("textbox", { name: "Find in terminal" });
      expect(document.activeElement === input).toBe(true);

      fireEvent.click(screen.getByRole("button", { name: "Close find" }));
      expect(screen.queryAllByRole("search")).toHaveLength(0);
      press({ key: "F", ctrlKey: true, shiftKey: true });
      expect(screen.queryAllByRole("search")).toHaveLength(1);
    });

    it("searches as you type, moves with Enter and returns focus on Escape", async () => {
      renderTerminal();
      press({ key: "f", metaKey: true });
      const input = screen.getByRole("textbox", { name: "Find in terminal" });
      await waitFor(() => expect(findResultsListener).toBeDefined());
      fireEvent.change(input, { target: { value: "error" } });
      await waitFor(() =>
        expect(findAddon.findPrevious).toHaveBeenLastCalledWith(
          "error",
          expect.objectContaining({ incremental: true }),
        ),
      );
      act(() => findResultsListener!({ resultIndex: 2, resultCount: 3 }));
      expect(screen.getByText("3 of 3")).toBeDefined();
      act(() => findResultsListener!({ resultIndex: -1, resultCount: 1_000 }));
      expect(screen.getByText("1000+")).toBeDefined();

      findAddon.findPrevious.mockClear();
      fireEvent.keyDown(input, { key: "Enter" });
      expect(findAddon.findPrevious).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
      expect(findAddon.findNext).toHaveBeenCalledTimes(1);

      portalTerminal!.focus.mockClear();
      findAddon.clearDecorations.mockClear();
      fireEvent.keyDown(input, { key: "Escape" });
      expect(screen.queryAllByRole("search")).toHaveLength(0);
      expect(findAddon.clearDecorations).toHaveBeenCalled();
      expect(portalTerminal!.focus).toHaveBeenCalled();
    });
  });
});
