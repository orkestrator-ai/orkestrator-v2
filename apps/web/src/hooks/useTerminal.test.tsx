import { isDesktopStartupMessage } from "@orkestrator/protocol/debug-logging";
import { applyTerminalSeed } from "@/components/terminal/use-terminal-open-seed";
import { createTerminalResumeSlot } from "@/lib/terminal-resume-cursor";
import { resetLogger } from "@/lib/logger";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import {
  cleanupNodeScopes,
  FakeNodeClient,
  renderHookInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";
import {
  listen,
  listenOn,
  NATIVE_EVENT_STREAM_CONNECTED_EVENT,
  TERMINAL_EVENT_STREAM_CONNECTED_EVENT,
} from "@/lib/native/events";
import * as realBackend from "@/lib/backend";
import {
  mockToastDismiss as toastDismissMock,
  mockToastError as toastErrorMock,
} from "../../../../tests/mocks/sonner";
import { installControlledTimeout } from "../../../../tests/helpers/controlled-timeout";

import {
  TERMINAL_INPUT_CLOSED_MESSAGE,
  TERMINAL_INPUT_NOT_DELIVERED_MESSAGE,
} from "@orkestrator/protocol/terminal-input-sequencer";

type TestTerminalOutputSnapshot = Omit<realBackend.TerminalOutputSnapshot, "truncated"> & {
  truncated?: boolean;
};

const getTerminalSessionMock = mock(
  async (_sessionId: string): Promise<realBackend.TerminalSessionStatus | null> => ({
    id: "session-old",
    running: true,
  }),
);
const createLocalTerminalSessionMock = mock(
  async (
    _environmentId: string,
    _cols: number,
    _rows: number,
    _track?: boolean,
    _terminalKey?: string,
  ) => ({
    sessionId: "session-new-local",
    created: true,
  }),
);
const startLocalTerminalSessionMock = mock(async (_sessionId: string) => undefined);
const closeLocalTerminalSessionMock = mock(async (_sessionId: string) => undefined);
const createTerminalSessionMock = mock(
  async (
    _containerId: string,
    _cols: number,
    _rows: number,
    _user?: string,
    _track?: boolean,
    _environmentId?: string,
    _terminalKey?: string,
  ) => ({
    sessionId: "session-new-container",
    created: true,
  }),
);
const startTerminalSessionMock = mock(async (_sessionId: string) => undefined);
const getTerminalOutputSnapshotMock = mock(
  async (_sessionId: string): Promise<TestTerminalOutputSnapshot> => ({
    output: "",
    revision: 0,
    generation: 1,
  }),
);
const getTerminalStateSnapshotMock = mock(
  async (_sessionId: string): Promise<realBackend.TerminalStateSnapshot | null> => null,
);
const acknowledgeTerminalSnapshotMock = mock(
  async (_sessionId: string, _snapshot: { generation: number; revision: number }) => undefined,
);
const rejectTerminalSnapshotMock = mock(async () => undefined);
const detachTerminalMock = mock(async (_sessionId: string) => undefined);
const resizeLocalTerminalMock = mock(
  async (
    _sessionId: string,
    _cols: number,
    _rows: number,
  ): Promise<{ delivered: boolean; applied?: boolean } | undefined> => undefined,
);
const resizeTerminalMock = mock(
  async (
    _sessionId: string,
    _cols: number,
    _rows: number,
  ): Promise<{ delivered: boolean; applied?: boolean } | undefined> => undefined,
);
// Both resolve to the backend's delivery verdict, so the default is a
// keystroke that actually reached a shell.
const writeLocalTerminalMock = mock(async (_sessionId: string, _data: string) => true);
const writeTerminalMock = mock(async (_sessionId: string, _data: string) => true);
const resumeTerminalInputMock = mock(
  async (_sessionId: string, _options?: { local?: boolean }) => true,
);
// Modern backends report whether the claim applied.
const claimTerminalSizeMock = mock(
  async (
    _sessionId: string,
    _cols: number,
    _rows: number,
    _clientId: string,
  ): Promise<{ delivered: boolean; applied?: boolean } | "unsupported"> => ({
    delivered: true,
    applied: true,
  }),
);
const releaseTerminalSizeMock = mock(async (_sessionId: string, _clientId: string) => undefined);

const realBackendSnapshot = { ...realBackend };
mock.module("@/lib/backend", () => ({
  getTerminalSession: getTerminalSessionMock,
  createLocalTerminalSession: createLocalTerminalSessionMock,
  startLocalTerminalSession: startLocalTerminalSessionMock,
  closeLocalTerminalSession: closeLocalTerminalSessionMock,
  createTerminalSession: createTerminalSessionMock,
  startTerminalSession: startTerminalSessionMock,
  getTerminalOutputSnapshot: getTerminalOutputSnapshotMock,
  getTerminalStateSnapshot: getTerminalStateSnapshotMock,
  acknowledgeTerminalSnapshot: acknowledgeTerminalSnapshotMock,
  rejectTerminalSnapshot: rejectTerminalSnapshotMock,
  detachTerminal: detachTerminalMock,
  resizeLocalTerminal: resizeLocalTerminalMock,
  resizeTerminal: resizeTerminalMock,
  writeLocalTerminal: writeLocalTerminalMock,
  writeTerminal: writeTerminalMock,
  resumeTerminalInput: resumeTerminalInputMock,
  claimTerminalSize: claimTerminalSizeMock,
  releaseTerminalSize: releaseTerminalSizeMock,
}));

const listenMock = listen as ReturnType<typeof mock>;
const listenOnMock = listenOn as ReturnType<typeof mock>;
const unlistenMock = mock(() => undefined);

const { decodeTerminalOutputPayload, useTerminal } = await import("./useTerminal");
const { terminalSizeClientId } = await import("@/lib/terminal-size-client");

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

describe("Desktop leaf terminal output readiness", () => {
  afterEach(cleanupNodeScopes);

  it("recovers a quiet final chunk after the first route opens past the readiness deadline", async () => {
    // The suite-wide event mock skips the readiness wait. Exercise the real
    // implementation once without replacing the mock shared by other tests.
    const eventsModulePath = "../lib/native/events.ts?real";
    const realEvents = (await import(eventsModulePath)) as typeof import("@/lib/native/events");
    listenOnMock.mockImplementationOnce(realEvents.listenOn);
    const ready = Promise.withResolvers<void>();
    let snapshot = { output: "initial", generation: 1, revision: 1, truncated: false };
    const client = new FakeNodeClient({
      invoke: {
        get_terminal_session: { id: "leaf-shell", running: true },
        get_terminal_state_snapshot: null,
        get_terminal_output_snapshot: () => snapshot,
        terminal_snapshot_applied: undefined,
        release_terminal_size: undefined,
      },
    });
    client.terminal.outputReady = () => ready.promise;
    let text = "";
    function TerminalHarness() {
      const terminal = useTerminal({
        existingSessionId: "leaf-shell",
        containerId: "leaf-container",
        attachExistingOnly: true,
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: (data, { append }) => {
          text = (append ? text : "") + new TextDecoder().decode(data);
        },
      });
      return <button onClick={() => void terminal.connect()}>Connect</button>;
    }
    const deadline = installControlledTimeout(realEvents.NATIVE_EVENT_STREAM_READY_TIMEOUT_MS);
    try {
      const pane = renderInNodeScope(<TerminalHarness />, { role: "leaf", client });
      fireEvent.click(pane.getByRole("button", { name: "Connect" }));
      await waitFor(() => expect(deadline.pendingCount()).toBe(1));
      await act(async () => expect(deadline.advance()).toBe(1));
      await waitFor(() => expect(text).toBe("initial"));
      snapshot = { ...snapshot, output: "initial and the last chunk", revision: 2 };
      await act(async () => {
        ready.resolve();
        client.emitTerminalOutput("leaf-shell", { text: "", desynced: true });
      });
      await waitFor(() => expect(text).toBe("initial and the last chunk"));
    } finally {
      deadline.restore();
    }
  });
});

describe("useTerminal reconnect behavior", () => {
  beforeEach(() => {
    getTerminalSessionMock.mockClear();
    createLocalTerminalSessionMock.mockClear();
    startLocalTerminalSessionMock.mockClear();
    closeLocalTerminalSessionMock.mockClear();
    createTerminalSessionMock.mockClear();
    startTerminalSessionMock.mockClear();
    getTerminalOutputSnapshotMock.mockClear();
    getTerminalStateSnapshotMock.mockClear();
    acknowledgeTerminalSnapshotMock.mockClear();
    rejectTerminalSnapshotMock.mockClear();
    detachTerminalMock.mockClear();
    resizeLocalTerminalMock.mockClear();
    resizeTerminalMock.mockClear();
    writeLocalTerminalMock.mockClear();
    writeTerminalMock.mockClear();
    resumeTerminalInputMock.mockClear();
    claimTerminalSizeMock.mockClear();
    releaseTerminalSizeMock.mockClear();
    toastErrorMock.mockClear();
    toastDismissMock.mockClear();
    listenMock.mockClear();
    unlistenMock.mockClear();

    getTerminalSessionMock.mockImplementation(async (sessionId: string) => ({
      id: sessionId,
      running: true,
    }));
    createLocalTerminalSessionMock.mockImplementation(async () => ({
      sessionId: "session-new-local",
      created: true,
    }));
    startLocalTerminalSessionMock.mockImplementation(async () => undefined);
    closeLocalTerminalSessionMock.mockImplementation(async () => undefined);
    createTerminalSessionMock.mockImplementation(async () => ({
      sessionId: "session-new-container",
      created: true,
    }));
    startTerminalSessionMock.mockImplementation(async () => undefined);
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      output: "",
      revision: 0,
      generation: 1,
    }));
    getTerminalStateSnapshotMock.mockImplementation(async () => null);
    detachTerminalMock.mockImplementation(async () => undefined);
    resizeLocalTerminalMock.mockImplementation(async () => undefined);
    resizeTerminalMock.mockImplementation(async () => undefined);
    writeLocalTerminalMock.mockImplementation(async () => true);
    writeTerminalMock.mockImplementation(async () => true);
    resumeTerminalInputMock.mockImplementation(async () => true);
    claimTerminalSizeMock.mockImplementation(async () => ({ delivered: true, applied: true }));
    releaseTerminalSizeMock.mockImplementation(async () => undefined);
    listenMock.mockImplementation(async () => unlistenMock);
  });

  afterEach(() => {
    cleanup();
  });

  // Browser SSE reopen and WebSocket snapshot-required/desync all arrive
  // through the output listener, without an app-wide connected notification.
  const recoveryEvents = [
    NATIVE_EVENT_STREAM_CONNECTED_EVENT,
    TERMINAL_EVENT_STREAM_CONNECTED_EVENT,
    "terminal-output-session-old",
  ];
  function captureRecovery(eventName: string): () => void {
    let recover: (() => void) | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event === eventName) {
        recover = () =>
          handler({
            payload: event.startsWith("terminal-output-") ? { desynced: true } : undefined,
          });
      }
      return unlistenMock;
    });
    return () => {
      expect(recover).toBeDefined();
      recover!();
    };
  }

  it("reconnects to a running existing local terminal session without restarting it", async () => {
    getTerminalSessionMock.mockResolvedValue({ id: "session-old", running: true });

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: null,
        environmentId: "env-1",
        isLocal: true,
        existingSessionId: "session-old",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    await waitFor(() => expect(result.current.sessionId).toBe("session-old"));
    expect(getTerminalSessionMock).toHaveBeenCalledWith("session-old");
    expect(createLocalTerminalSessionMock).not.toHaveBeenCalled();
    expect(startLocalTerminalSessionMock).not.toHaveBeenCalled();
    expect(listenMock).toHaveBeenCalledWith(
      "terminal-output-session-old",
      expect.any(Function),
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it("hydrates the bootstrap state from a running existing session", async () => {
    getTerminalSessionMock.mockResolvedValue({
      id: "session-old",
      running: true,
      bootstrapped: true,
    });

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    expect(result.current.sessionId).toBe("session-old");
    expect(result.current.bootstrapped).toBe(true);
  });

  it("publishes the bootstrap state returned by a newly created session", async () => {
    createTerminalSessionMock.mockImplementation(async () => ({
      sessionId: "session-new-container",
      created: true,
      bootstrapped: true,
    }));

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    expect(result.current.bootstrapped).toBe(true);
  });

  it("publishes the bootstrap state returned by a stale-session replacement", async () => {
    getTerminalSessionMock.mockResolvedValue({ id: "session-old", running: false });
    createTerminalSessionMock.mockImplementation(async () => ({
      sessionId: "session-replacement",
      created: true,
      bootstrapped: true,
    }));

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    expect(result.current.sessionId).toBe("session-replacement");
    expect(result.current.bootstrapped).toBe(true);
  });

  it("marks only the currently connected session as bootstrapped", async () => {
    createTerminalSessionMock.mockImplementation(async () => ({
      sessionId: "session-new-container",
      created: true,
      bootstrapped: false,
    }));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });
    expect(result.current.bootstrapped).toBe(false);

    act(() => {
      expect(result.current.markBootstrapped("stale-session")).toBe(false);
    });
    expect(result.current.bootstrapped).toBe(false);

    act(() => {
      expect(result.current.markBootstrapped("session-new-container")).toBe(true);
    });
    expect(result.current.bootstrapped).toBe(true);
  });

  it("keeps bootstrap state false when session creation fails", async () => {
    createTerminalSessionMock.mockRejectedValue(new Error("create failed"));

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    expect(result.current.sessionId).toBeNull();
    expect(result.current.bootstrapped).toBe(false);
    expect(result.current.error).toBe("create failed");
  });

  it("resets bootstrap state immediately when disconnecting", async () => {
    createTerminalSessionMock.mockImplementation(async () => ({
      sessionId: "session-new-container",
      created: true,
      bootstrapped: true,
    }));

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });
    expect(result.current.bootstrapped).toBe(true);

    await act(async () => {
      await result.current.disconnect();
    });
    expect(result.current.bootstrapped).toBe(false);
  });

  it("attaches once to a backend-owned setup session while preparation is running before its PTY exists", async () => {
    const received: Uint8Array[] = [];
    let emitLiveOutput: ((event: { payload: number[] }) => void) | undefined;
    listenMock.mockImplementation(async (eventName, handler) => {
      if (eventName === "terminal-output-env-1:setup") {
        emitLiveOutput = handler;
      }
      return unlistenMock;
    });
    const outputListenerCalls = () =>
      listenMock.mock.calls.filter(([eventName]) => eventName === "terminal-output-env-1:setup");
    const reconnectListenerCalls = () =>
      listenMock.mock.calls.filter(
        ([eventName]) => eventName === NATIVE_EVENT_STREAM_CONNECTED_EVENT,
      );

    const { result, rerender } = renderHookInAppCommandScope(
      ({ existingSessionId }: { existingSessionId?: string }) =>
        useTerminal({
          containerId: "container-1",
          environmentId: "env-1",
          isLocal: false,
          existingSessionId,
          persistSession: true,
          attachExistingOnly: true,
          replayOutputBuffer: true,
          onData: (data) => received.push(data),
          onReplay: (data) => received.push(data),
        }),
      { initialProps: { existingSessionId: undefined as string | undefined } },
    );

    await act(async () => {
      await result.current.connect();
    });

    expect(createTerminalSessionMock).not.toHaveBeenCalled();
    expect(startTerminalSessionMock).not.toHaveBeenCalled();
    expect(listenMock).not.toHaveBeenCalled();

    getTerminalSessionMock.mockResolvedValue({ id: "env-1:setup", running: true });
    getTerminalOutputSnapshotMock.mockResolvedValue({
      output: "[orkestrator] Starting environment setup\r\n",
      revision: 1,
      generation: 1,
    });

    rerender({ existingSessionId: "env-1:setup" });
    await act(async () => {
      await result.current.connect();
    });

    await waitFor(() => {
      expect(result.current.sessionId).toBe("env-1:setup");
      expect(result.current.isConnected).toBe(true);
    });
    expect(createTerminalSessionMock).not.toHaveBeenCalled();
    expect(startTerminalSessionMock).not.toHaveBeenCalled();
    expect(getTerminalSessionMock).toHaveBeenCalledTimes(1);
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1);
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith("env-1:setup");
    expect(outputListenerCalls()).toHaveLength(1);
    expect(reconnectListenerCalls()).toHaveLength(1);
    expect(listenMock).toHaveBeenCalledWith(
      "terminal-output-env-1:setup",
      expect.any(Function),
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(new TextDecoder().decode(received[0])).toBe(
      "[orkestrator] Starting environment setup\r\n",
    );

    act(() => {
      emitLiveOutput?.({
        payload: Array.from(new TextEncoder().encode("Cloning repository...\r\n")),
      });
    });
    expect(new TextDecoder().decode(received[1])).toBe("Cloning repository...\r\n");

    // PersistentTerminal may rerender and re-run its connection effect while
    // preparation advances. A logically running pre-PTY setup session must
    // remain connected rather than replaying its buffer and subscribing again.
    rerender({ existingSessionId: "env-1:setup" });
    await act(async () => {
      await result.current.connect();
      await result.current.connect();
    });

    expect(result.current.isConnected).toBe(true);
    expect(result.current.error).toBeNull();
    expect(getTerminalSessionMock).toHaveBeenCalledTimes(1);
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1);
    expect(outputListenerCalls()).toHaveLength(1);
    expect(reconnectListenerCalls()).toHaveLength(1);
    expect(unlistenMock).not.toHaveBeenCalled();
  });

  it("replaces a stale existing local terminal session and starts the replacement", async () => {
    getTerminalSessionMock.mockResolvedValue({ id: "session-old", running: false });
    createLocalTerminalSessionMock.mockResolvedValue({
      sessionId: "session-new-local",
      created: true,
    });

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: null,
        environmentId: "env-1",
        isLocal: true,
        existingSessionId: "session-old",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    await waitFor(() => expect(result.current.sessionId).toBe("session-new-local"));
    expect(getTerminalSessionMock).toHaveBeenCalledWith("session-old");
    expect(createLocalTerminalSessionMock).toHaveBeenCalledWith("env-1", 80, 24, false, undefined);
    expect(startLocalTerminalSessionMock).toHaveBeenCalledWith("session-new-local");
    expect(listenMock).toHaveBeenCalledWith(
      "terminal-output-session-new-local",
      expect.any(Function),
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it("ignores overlapping connect calls before React connection state updates", async () => {
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        isLocal: false,
        persistSession: true,
      }),
    );

    await act(async () => {
      await Promise.all([result.current.connect(), result.current.connect()]);
    });

    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));
    expect(createTerminalSessionMock).toHaveBeenCalledTimes(1);
    expect(startTerminalSessionMock).toHaveBeenCalledTimes(1);
    expect(listenMock).toHaveBeenCalledTimes(1);
    expect(listenMock).toHaveBeenCalledWith(
      "terminal-output-session-new-container",
      expect.any(Function),
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it("forwards environment activity tracking to local and container session creation", async () => {
    const local = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: null,
        environmentId: "env-local",
        isLocal: true,
        persistSession: true,
        trackEnvironmentActivity: true,
      }),
    );

    await act(async () => {
      await local.result.current.connect();
    });
    expect(createLocalTerminalSessionMock).toHaveBeenCalledWith(
      "env-local",
      80,
      24,
      true,
      undefined,
    );
    local.unmount();

    const container = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-container",
        isLocal: false,
        persistSession: true,
        trackEnvironmentActivity: true,
      }),
    );

    await act(async () => {
      await container.result.current.connect();
    });
    expect(createTerminalSessionMock).toHaveBeenCalledWith(
      "container-1",
      80,
      24,
      undefined,
      true,
      "env-container",
      undefined,
    );
    container.unmount();
  });

  it("preserves environment activity tracking when replacing stale local and container sessions", async () => {
    getTerminalSessionMock.mockImplementation(async (sessionId: string) => ({
      id: sessionId,
      running: false,
    }));

    const local = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: null,
        environmentId: "env-local",
        isLocal: true,
        existingSessionId: "session-stale-local",
        persistSession: true,
        trackEnvironmentActivity: true,
      }),
    );

    await act(async () => {
      await local.result.current.connect();
    });
    expect(getTerminalSessionMock).toHaveBeenCalledWith("session-stale-local");
    expect(createLocalTerminalSessionMock).toHaveBeenCalledWith(
      "env-local",
      80,
      24,
      true,
      undefined,
    );
    local.unmount();

    const container = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-container",
        isLocal: false,
        existingSessionId: "session-stale-container",
        persistSession: true,
        trackEnvironmentActivity: true,
      }),
    );

    await act(async () => {
      await container.result.current.connect();
    });
    expect(getTerminalSessionMock).toHaveBeenCalledWith("session-stale-container");
    expect(createTerminalSessionMock).toHaveBeenCalledWith(
      "container-1",
      80,
      24,
      undefined,
      true,
      "env-container",
      undefined,
    );
    container.unmount();
  });

  it("does not attach an event listener from a stale in-flight connect after unmount", async () => {
    let resolveCreateSession: (result: { sessionId: string; created: boolean }) => void = () => {};
    createTerminalSessionMock.mockImplementation(
      async () =>
        new Promise<{ sessionId: string; created: boolean }>((resolve) => {
          resolveCreateSession = resolve;
        }),
    );

    const { result, unmount } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-1",
        terminalKey: "tab-1",
        isLocal: false,
        persistSession: true,
      }),
    );

    let connectPromise!: Promise<void>;
    act(() => {
      connectPromise = result.current.connect();
    });
    act(() => {
      unmount();
    });
    resolveCreateSession({ sessionId: "session-after-unmount", created: true });

    await act(async () => {
      await connectPromise;
    });

    expect(listenMock).not.toHaveBeenCalled();
    expect(startTerminalSessionMock).not.toHaveBeenCalled();
    // Persistent stable sessions are backend-owned and may already have been
    // adopted by another renderer by the time this stale create resolves.
    expect(detachTerminalMock).not.toHaveBeenCalled();
  });

  it("does not release a stable session adopted while its creator start is pending", async () => {
    let rejectStartSession: (error: Error) => void = () => {};
    createTerminalSessionMock
      .mockResolvedValueOnce({ sessionId: "shared-session", created: true })
      .mockResolvedValueOnce({ sessionId: "shared-session", created: false });
    startTerminalSessionMock
      .mockImplementationOnce(
        async () =>
          new Promise<undefined>((_resolve, reject) => {
            rejectStartSession = reject;
          }),
      )
      .mockResolvedValueOnce(undefined);

    const { result, unmount } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-1",
        terminalKey: "tab-1",
        isLocal: false,
        persistSession: true,
      }),
    );

    let connectPromise!: Promise<void>;
    act(() => {
      connectPromise = result.current.connect();
    });

    await waitFor(() => {
      expect(listenMock).toHaveBeenCalledWith(
        "terminal-output-shared-session",
        expect.any(Function),
        expect.objectContaining({ signal: expect.anything() }),
      );
    });

    const adopter = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-1",
        terminalKey: "tab-1",
        isLocal: false,
        persistSession: true,
      }),
    );
    await act(async () => {
      await adopter.result.current.connect();
    });
    expect(adopter.result.current.isConnected).toBe(true);

    act(() => {
      unmount();
    });
    rejectStartSession(new Error("backend start failed"));

    await act(async () => {
      await connectPromise;
    });

    expect(detachTerminalMock).not.toHaveBeenCalled();
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(adopter.result.current.sessionId).toBe("shared-session");
    adopter.unmount();
  });

  it("disconnects the current container terminal and removes its listener", async () => {
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        isLocal: false,
        persistSession: false,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));

    await act(async () => {
      await result.current.disconnect();
    });

    expect(unlistenMock).toHaveBeenCalledTimes(1);
    expect(detachTerminalMock).toHaveBeenCalledWith("session-new-container");
    expect(result.current.sessionId).toBeNull();
    expect(result.current.isConnected).toBe(false);
  });

  it("resizes and writes through the connected container session", async () => {
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        isLocal: false,
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));

    await act(async () => {
      await result.current.resize(132, 43);
      await result.current.write("echo ok\r");
    });

    // Every size update names this window, so the backend can tell its
    // owner's layout changes from another client's.
    expect(resizeTerminalMock).toHaveBeenCalledWith(
      "session-new-container",
      132,
      43,
      terminalSizeClientId(),
    );
    expect(writeTerminalMock).toHaveBeenCalledWith("session-new-container", "echo ok\r");
  });

  it("reports a resize that was not delivered or applied as unsuccessful", async () => {
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({ containerId: "container-1", isLocal: false, persistSession: true }),
    );
    expect(await result.current.resize(132, 43)).toBe(false);
    await act(async () => result.current.connect());
    resizeTerminalMock.mockResolvedValueOnce({ delivered: false });
    expect(await result.current.resize(132, 43)).toBe(false);
    resizeTerminalMock.mockResolvedValueOnce({ delivered: true, applied: false });
    expect(await result.current.resize(132, 43)).toBe(false);
    resizeTerminalMock.mockRejectedValueOnce(new Error("Session not found"));
    expect(await result.current.resize(132, 43)).toBe(false);
    resizeTerminalMock.mockResolvedValueOnce({ delivered: true, applied: true });
    expect(await result.current.resize(132, 43)).toBe(true);
    expect(await result.current.resize(132, 43)).toBe(true); // Legacy acknowledgement.
  });

  it("claims the size through its own command, for container and local sessions alike", async () => {
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({ containerId: "container-1", isLocal: false, persistSession: true }),
    );
    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));

    await act(async () => {
      await result.current.claimSize(132, 43);
    });

    expect(claimTerminalSizeMock).toHaveBeenCalledWith(
      "session-new-container",
      132,
      43,
      terminalSizeClientId(),
    );
    expect(resizeTerminalMock).not.toHaveBeenCalled();
  });

  it("falls back to an ordinary resize once, and then always, on a backend without claims", async () => {
    claimTerminalSizeMock.mockImplementation(async () => "unsupported");
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({ containerId: "container-1", isLocal: false, persistSession: true }),
    );
    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));

    await act(async () => {
      await result.current.claimSize(132, 43);
      await result.current.claimSize(100, 30);
    });

    expect(claimTerminalSizeMock).toHaveBeenCalledTimes(1);
    expect(resizeTerminalMock.mock.calls.map((call) => call.slice(1, 3))).toEqual([
      [132, 43],
      [100, 30],
    ]);
  });

  it("gives up the size when the view stops showing the session, keeping the session", async () => {
    const { result, unmount } = renderHookInAppCommandScope(() =>
      useTerminal({ containerId: "container-1", isLocal: false, persistSession: true }),
    );
    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));
    expect(releaseTerminalSizeMock).not.toHaveBeenCalled();

    unmount();

    await waitFor(() =>
      expect(releaseTerminalSizeMock).toHaveBeenCalledWith(
        "session-new-container",
        terminalSizeClientId(),
      ),
    );
    expect(detachTerminalMock).not.toHaveBeenCalled();
  });

  it("drains a queued resize and an in-flight claim before releasing on teardown", async () => {
    const resizeGate = Promise.withResolvers<undefined>();
    const claimGate = Promise.withResolvers<"unsupported">();
    resizeTerminalMock.mockImplementationOnce(() => resizeGate.promise);
    claimTerminalSizeMock.mockImplementationOnce(() => claimGate.promise);
    const { result, unmount } = renderHookInAppCommandScope(() =>
      useTerminal({ containerId: "container-1", isLocal: false, persistSession: true }),
    );
    await act(async () => result.current.connect());
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));

    const resize = result.current.resize(132, 43);
    const claim = result.current.claimSize(80, 24);
    expect(resizeTerminalMock).toHaveBeenCalledTimes(1);
    expect(claimTerminalSizeMock).toHaveBeenCalledTimes(1);
    unmount();
    claimGate.resolve("unsupported"); // A retired view also skips the legacy fallback.
    await claim;
    expect(resizeTerminalMock).toHaveBeenCalledTimes(1);
    expect(releaseTerminalSizeMock).not.toHaveBeenCalled();

    resizeGate.resolve(undefined);
    await resize;
    await waitFor(() => expect(releaseTerminalSizeMock).toHaveBeenCalledTimes(1));
  });

  it("orders a replacement view's claim after the previous view's release", async () => {
    const releaseGate = Promise.withResolvers<undefined>();
    releaseTerminalSizeMock.mockImplementationOnce(() => releaseGate.promise);
    const options = { containerId: "container-1", isLocal: false, persistSession: true };
    const first = renderHookInAppCommandScope(() => useTerminal(options));
    await act(async () => first.result.current.connect());
    await waitFor(() => expect(first.result.current.sessionId).toBe("session-new-container"));
    first.unmount();
    await waitFor(() => expect(releaseTerminalSizeMock).toHaveBeenCalledTimes(1));

    const replacement = renderHookInAppCommandScope(() => useTerminal(options));
    await act(async () => replacement.result.current.connect());
    await waitFor(() => expect(replacement.result.current.sessionId).toBe("session-new-container"));
    const claim = replacement.result.current.claimSize(132, 43);
    expect(claimTerminalSizeMock).not.toHaveBeenCalled();
    releaseGate.resolve(undefined);
    await claim;
    expect(claimTerminalSizeMock).toHaveBeenCalledTimes(1);
  });

  it("releases the old sizing attachment when the current session becomes null", async () => {
    const { result, rerender } = renderHookInAppCommandScope(
      ({ containerId }) => useTerminal({ containerId, isLocal: false, persistSession: true }),
      { initialProps: { containerId: "container-1" } },
    );
    await act(async () => result.current.connect());
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));
    const oldResize = result.current.resize;
    rerender({ containerId: "container-2" });
    await waitFor(() => expect(result.current.sessionId).toBeNull());
    await oldResize(132, 43);
    expect(resizeTerminalMock).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(releaseTerminalSizeMock).toHaveBeenCalledWith(
        "session-new-container",
        terminalSizeClientId(),
      ),
    );
  });

  it("uses local terminal operations for local resize, write, and disconnect", async () => {
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: null,
        environmentId: "env-1",
        isLocal: true,
        persistSession: false,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-local"));

    await act(async () => {
      await result.current.resize(100, 30);
      await result.current.write("pwd\r");
      await result.current.disconnect();
    });

    expect(resizeLocalTerminalMock).toHaveBeenCalledWith(
      "session-new-local",
      100,
      30,
      terminalSizeClientId(),
    );
    expect(writeLocalTerminalMock).toHaveBeenCalledWith("session-new-local", "pwd\r");
    expect(closeLocalTerminalSessionMock).toHaveBeenCalledWith("session-new-local");
  });

  it.each([true, false])(
    "waits for seed parsing before dealing with the attachment (same session: %s)",
    async (sameSession) => {
      const resumeSlot = createTerminalResumeSlot();
      const parsed = Promise.withResolvers<void>();
      const listening = Promise.withResolvers<void>();
      listenMock.mockImplementation(async (event) => {
        if (event.startsWith("terminal-output")) listening.resolve();
        return unlistenMock;
      });
      applyTerminalSeed(
        {
          environmentId: "env-1",
          tabId: "tab-1",
          sessionId: sameSession ? "session-old" : "replaced-session",
          snapshot: {
            formatVersion: 1,
            mode: "state",
            output: "seed",
            pendingOutput: "",
            generation: 1,
            revision: 4,
            historyId: "history",
            incarnation: "incarnation",
            cols: 80,
            rows: 24,
            earliestSequence: 0,
            latestSequence: 4,
            historyTruncated: false,
            historyGap: false,
            completed: false,
          },
        },
        resumeSlot,
        () => false,
        () => parsed.promise,
      );

      getTerminalOutputSnapshotMock.mockResolvedValueOnce({
        output: sameSession ? "delta" : "replacement",
        revision: 5,
        generation: 1,
        ...(sameSession ? { mode: "delta" as const } : {}),
      });
      const replay = mock((_data: Uint8Array, _metadata: unknown) => {});
      const { result } = renderHookInAppCommandScope(() =>
        useTerminal({
          containerId: "container-1",
          existingSessionId: "session-old",
          persistSession: true,
          attachExistingOnly: true,
          replayOutputBuffer: true,
          resumeSlot,
          onReplay: replay,
        }),
      );
      await act(async () => {
        const connected = result.current.connect();
        await listening.promise;
        expect(getTerminalOutputSnapshotMock).not.toHaveBeenCalled();
        parsed.resolve();
        await connected;
      });

      if (sameSession) {
        expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith("session-old", {
          generation: 1,
          revision: 4,
        });
        expect(replay).toHaveBeenCalledWith(
          new TextEncoder().encode("delta"),
          expect.objectContaining({ append: true }),
        );
      } else {
        expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith("session-old");
        expect(replay).toHaveBeenCalledWith(
          new TextEncoder().encode("replacement"),
          expect.objectContaining({ preserveExisting: false }),
        );
      }
    },
  );

  it("attaches the listener before replaying an authoritative snapshot", async () => {
    const callOrder: string[] = [];
    getTerminalSessionMock.mockResolvedValue({ id: "env-1:setup", running: true });
    getTerminalOutputSnapshotMock.mockImplementation(async () => {
      callOrder.push("getSnapshot");
      return { output: "replayed setup output", revision: 1, generation: 1 };
    });
    listenMock.mockImplementation(async () => {
      callOrder.push("listen");
      return unlistenMock;
    });
    const received: Uint8Array[] = [];

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        isLocal: false,
        existingSessionId: "env-1:setup",
        persistSession: true,
        attachExistingOnly: true,
        replayOutputBuffer: true,
        onReplay: (data) => received.push(data),
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    await waitFor(() => expect(result.current.sessionId).toBe("env-1:setup"));
    expect(callOrder).toEqual(["listen", "listen", "listen", "getSnapshot"]);
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith("env-1:setup");
    expect(new TextDecoder().decode(received[0])).toBe("replayed setup output");
  });

  it("deduplicates live output emitted while a second client fetches its snapshot", async () => {
    let liveHandler:
      | ((event: { payload: { data: number[]; revision: number; generation: number } }) => void)
      | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event.startsWith("terminal-output-")) liveHandler = handler;
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock.mockImplementation(async () => {
      liveHandler?.({
        payload: {
          data: Array.from(new TextEncoder().encode("already in snapshot")),
          revision: 1,
          generation: 1,
        },
      });
      liveHandler?.({
        payload: {
          data: Array.from(new TextEncoder().encode("new live output")),
          revision: 2,
          generation: 1,
        },
      });
      return { output: "authoritative buffer", revision: 1, generation: 1 };
    });
    const replayed: string[] = [];
    const received: string[] = [];

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: null,
        environmentId: "env-1",
        isLocal: true,
        terminalKey: "plain-tab",
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: (data) => replayed.push(new TextDecoder().decode(data)),
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    expect(createLocalTerminalSessionMock).toHaveBeenCalledWith(
      "env-1",
      80,
      24,
      false,
      "plain-tab",
    );
    expect(replayed).toEqual(["authoritative buffer"]);
    expect(received).toEqual(["new live output"]);
  });

  it("deduplicates structured output delivered after the snapshot completes", async () => {
    let outputHandler:
      | ((event: { payload: { data: number[]; revision: number; generation: number } }) => void)
      | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event.startsWith("terminal-output-")) outputHandler = handler;
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock.mockResolvedValue({
      output: "through revision two",
      revision: 2,
      generation: 7,
    });
    const received: string[] = [];

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );

    await act(async () => {
      await result.current.connect();
    });
    act(() => {
      outputHandler?.({
        payload: {
          data: Array.from(new TextEncoder().encode("duplicate")),
          revision: 2,
          generation: 7,
        },
      });
      outputHandler?.({
        payload: {
          data: Array.from(new TextEncoder().encode("next")),
          revision: 3,
          generation: 7,
        },
      });
    });

    expect(received).toEqual(["next"]);
  });

  it("rehydrates output missed while the native event stream was disconnected", async () => {
    let reconnectHandler: (() => void) | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event === NATIVE_EVENT_STREAM_CONNECTED_EVENT) {
        reconnectHandler = () => handler({ payload: undefined });
      }
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock
      .mockResolvedValueOnce({
        output: "before disconnect",
        revision: 1,
        generation: 4,
      })
      .mockResolvedValueOnce({
        mode: "delta",
        output: "\r\nmissed output",
        revision: 2,
        generation: 4,
      });
    const replayed: string[] = [];
    const received: string[] = [];

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: (data) => replayed.push(new TextDecoder().decode(data)),
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });
    act(() => reconnectHandler?.());

    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2));
    expect(getTerminalOutputSnapshotMock).toHaveBeenLastCalledWith("session-old", {
      revision: 1,
      generation: 4,
    });
    expect(replayed).toEqual(["before disconnect", "\r\nmissed output"]);
    expect(received).toEqual([]);
  });

  it("recovers a quiet desktop terminal from its reconnect notification without authoritative resync", async () => {
    let reconnectHandler: (() => void) | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event === TERMINAL_EVENT_STREAM_CONNECTED_EVENT) {
        reconnectHandler = () => handler({ payload: undefined });
      }
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock
      .mockResolvedValueOnce({
        output: "before disconnect",
        revision: 1,
        generation: 4,
      })
      .mockResolvedValueOnce({
        mode: "delta",
        output: "\r\nmissed output",
        revision: 2,
        generation: 4,
      });
    const replayed: string[] = [];
    const received: string[] = [];

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: (data) => replayed.push(new TextDecoder().decode(data)),
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });
    act(() => reconnectHandler?.());

    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2));
    expect(getTerminalOutputSnapshotMock).toHaveBeenLastCalledWith("session-old", {
      revision: 1,
      generation: 4,
    });
    expect(replayed).toEqual(["before disconnect", "\r\nmissed output"]);
    expect(received).toEqual([]);
  });

  for (const recoveryEvent of recoveryEvents) {
    for (const isLocal of [true, false]) {
      it(`releases a stopped ${isLocal ? "local" : "container"} session on ${recoveryEvent}`, async () => {
        const recover = captureRecovery(recoveryEvent);
        const { result } = renderHookInAppCommandScope(() =>
          useTerminal({
            containerId: isLocal ? null : "container-1",
            environmentId: "env-1",
            isLocal,
            existingSessionId: "session-old",
            persistSession: true,
            replayOutputBuffer: true,
          }),
        );
        await act(async () => {
          await result.current.connect();
        });
        act(() => {
          result.current.markBootstrapped("session-old");
        });
        expect(result.current.isConnected).toBe(true);
        expect(result.current.bootstrapped).toBe(true);

        getTerminalSessionMock.mockResolvedValue({ id: "session-old", running: false });
        await act(async () => {
          recover();
        });

        expect(result.current.isConnected).toBe(false);
        expect(result.current.isConnecting).toBe(false);
        expect(result.current.sessionId).toBeNull();
        expect(result.current.bootstrapped).toBe(false);
        expect(unlistenMock).toHaveBeenCalled();
        expect(closeLocalTerminalSessionMock).not.toHaveBeenCalled();
        expect(detachTerminalMock).not.toHaveBeenCalled();

        await act(async () => {
          await result.current.connect();
        });
        const replacement = isLocal ? "session-new-local" : "session-new-container";
        expect(
          isLocal ? createLocalTerminalSessionMock : createTerminalSessionMock,
        ).toHaveBeenCalledTimes(1);
        expect(
          isLocal ? startLocalTerminalSessionMock : startTerminalSessionMock,
        ).toHaveBeenCalledWith(replacement);
        expect(result.current.sessionId).toBe(replacement);
        expect(result.current.isConnected).toBe(true);
      });
    }

    for (const status of ["running", "null", "rejected", "different-session"] as const) {
      it(`retains the attachment for a ${status} liveness response on ${recoveryEvent}`, async () => {
        const recover = captureRecovery(recoveryEvent);
        const { result } = renderHookInAppCommandScope(() =>
          useTerminal({
            containerId: null,
            environmentId: "env-1",
            isLocal: true,
            existingSessionId: "session-old",
            persistSession: true,
            replayOutputBuffer: true,
          }),
        );
        await act(async () => {
          await result.current.connect();
        });
        getTerminalSessionMock.mockClear();
        if (status === "rejected")
          getTerminalSessionMock.mockRejectedValue(new Error("unavailable"));
        else
          getTerminalSessionMock.mockResolvedValue(
            status === "null"
              ? null
              : {
                  id: status === "different-session" ? "another-session" : "session-old",
                  running: status === "running",
                },
          );
        await act(async () => {
          recover();
        });
        expect(getTerminalSessionMock).toHaveBeenCalledTimes(1);
        expect(getTerminalSessionMock).toHaveBeenCalledWith("session-old");
        expect(result.current.isConnected).toBe(true);
        expect(result.current.sessionId).toBe("session-old");
        expect(result.current.error).toBeNull();
        expect(createLocalTerminalSessionMock).not.toHaveBeenCalled();
        expect(closeLocalTerminalSessionMock).not.toHaveBeenCalled();
        expect(unlistenMock).not.toHaveBeenCalled();
        expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2);
      });
    }

    it(`keeps backend-owned attach-only sessions on ${recoveryEvent}`, async () => {
      const recover = captureRecovery(recoveryEvent);
      const { result } = renderHookInAppCommandScope(() =>
        useTerminal({
          containerId: null,
          environmentId: "env-1",
          isLocal: true,
          existingSessionId: "session-old",
          attachExistingOnly: true,
          persistSession: true,
          replayOutputBuffer: true,
        }),
      );
      await act(async () => {
        await result.current.connect();
      });
      getTerminalSessionMock.mockClear();
      getTerminalSessionMock.mockResolvedValue({ id: "session-old", running: false });
      await act(async () => {
        recover();
      });
      expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2);
      expect(getTerminalSessionMock).not.toHaveBeenCalled();
      expect(result.current.isConnected).toBe(true);
      expect(result.current.sessionId).toBe("session-old");
      expect(createLocalTerminalSessionMock).not.toHaveBeenCalled();
    });
  }

  for (const change of ["unmount", "session", "target", "reconnect"] as const) {
    it(`ignores a late stopped-session probe after ${change}`, async () => {
      const recover = captureRecovery("terminal-output-session-old");
      let resolveStatus!: (status: realBackend.TerminalSessionStatus) => void;
      const pendingStatus = new Promise<realBackend.TerminalSessionStatus>((resolve) => {
        resolveStatus = resolve;
      });
      const { result, rerender, unmount } = renderHookInAppCommandScope(
        ({ environmentId, existingSessionId }) =>
          useTerminal({
            containerId: null,
            environmentId,
            isLocal: true,
            existingSessionId,
            persistSession: true,
            replayOutputBuffer: true,
          }),
        { initialProps: { environmentId: "env-1", existingSessionId: "session-old" } },
      );
      await act(async () => {
        await result.current.connect();
      });
      getTerminalSessionMock.mockImplementationOnce(() => pendingStatus);
      await act(async () => {
        recover();
      });
      expect(getTerminalSessionMock).toHaveBeenCalledTimes(2);
      if (change === "unmount") {
        unmount();
      } else {
        if (change === "reconnect") {
          // Reattach the same id: checking only the session id cannot fence the
          // previous generation's result.
          await act(async () => {
            await result.current.reconnect();
          });
        } else {
          rerender({
            environmentId: change === "target" ? "env-2" : "env-1",
            existingSessionId: change === "session" ? "session-successor" : "session-old",
          });
          await act(async () => {
            await result.current.connect();
          });
        }
        expect(result.current.isConnected).toBe(true);
      }
      const successor = result.current.sessionId;
      const disposalsBeforeResult = unlistenMock.mock.calls.length;
      const closesBeforeResult = closeLocalTerminalSessionMock.mock.calls.length;
      await act(async () => {
        resolveStatus({ id: "session-old", running: false });
        await pendingStatus;
      });
      expect(unlistenMock).toHaveBeenCalledTimes(disposalsBeforeResult);
      expect(closeLocalTerminalSessionMock).toHaveBeenCalledTimes(closesBeforeResult);
      expect(detachTerminalMock).not.toHaveBeenCalled();
      expect(result.current.sessionId).toBe(successor);
      if (change !== "unmount") {
        expect(result.current.isConnected).toBe(true);
        await act(async () => {
          await result.current.write("healthy");
        });
        expect(writeLocalTerminalMock).toHaveBeenLastCalledWith(successor, "healthy");
      }
    });
  }

  it("replaces the view when a live event belongs to a new output generation", async () => {
    let outputHandler:
      | ((event: { payload: { data: number[]; revision: number; generation: number } }) => void)
      | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event.startsWith("terminal-output-")) outputHandler = handler;
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock
      .mockResolvedValueOnce({
        output: "old process output",
        revision: 8,
        generation: 1,
      })
      .mockResolvedValueOnce({
        output: "replacement process output",
        revision: 1,
        generation: 2,
      });
    const replayed: string[] = [];
    const received: string[] = [];

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: (data) => replayed.push(new TextDecoder().decode(data)),
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });
    act(() => {
      outputHandler?.({
        payload: {
          data: Array.from(new TextEncoder().encode("replacement process output")),
          revision: 1,
          generation: 2,
        },
      });
    });

    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2));
    expect(replayed).toEqual(["old process output", "replacement process output"]);
    expect(received).toEqual([]);
  });

  it("preserves the current view on snapshot failure and retries after reconnect", async () => {
    let outputHandler: ((event: { payload: number[] }) => void) | undefined;
    let reconnectHandler: (() => void) | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event === NATIVE_EVENT_STREAM_CONNECTED_EVENT) {
        reconnectHandler = () => handler({ payload: undefined });
      } else if (event.startsWith("terminal-output-")) {
        outputHandler = handler;
      }
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock
      .mockRejectedValueOnce(new Error("snapshot unavailable"))
      .mockResolvedValueOnce({
        output: "authoritative after retry",
        revision: 2,
        generation: 5,
      });
    const replayed: Array<{
      output: string;
      degraded?: "snapshot-error" | "truncated";
      error?: string;
    }> = [];
    const received: string[] = [];

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: (data, metadata) =>
          replayed.push({
            output: new TextDecoder().decode(data),
            degraded: metadata.degraded,
            error: metadata.error,
          }),
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    expect(replayed).toEqual([
      {
        output: "",
        degraded: "snapshot-error",
        error: "snapshot unavailable",
      },
    ]);
    expect(result.current.isConnected).toBe(true);
    expect(result.current.error).toContain("snapshot unavailable");
    act(() => {
      outputHandler?.({
        payload: Array.from(new TextEncoder().encode("legacy live output")),
      });
    });
    expect(received).toEqual(["legacy live output"]);

    act(() => reconnectHandler?.());
    await waitFor(() =>
      expect(replayed).toEqual([
        {
          output: "",
          degraded: "snapshot-error",
          error: "snapshot unavailable",
        },
        {
          output: "authoritative after retry",
          degraded: undefined,
          error: undefined,
        },
      ]),
    );
    // The error clears once the backend has the acknowledgement, after the replay.
    await waitFor(() => expect(result.current.error).toBeNull());
  });

  it("buffers output emitted between listener registration and the first snapshot", async () => {
    const received: string[] = [];
    listenMock.mockImplementation(async (event, handler) => {
      if (event.startsWith("terminal-output-")) {
        handler({
          payload: {
            data: Array.from(new TextEncoder().encode("already snapshotted")),
            revision: 1,
            generation: 3,
          },
        });
      }
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock.mockResolvedValue({
      output: "already snapshotted",
      revision: 1,
      generation: 3,
    });

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    expect(received).toEqual([]);
  });

  it("starts but does not claim ownership of a reused stable replacement session", async () => {
    getTerminalSessionMock.mockResolvedValue({
      id: "stable-session",
      running: false,
    });
    createTerminalSessionMock.mockResolvedValue({
      sessionId: "stable-session",
      created: false,
    });

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "stable-session",
        persistSession: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    expect(startTerminalSessionMock).toHaveBeenCalledWith("stable-session");
    expect(detachTerminalMock).not.toHaveBeenCalled();
  });

  it("does not destroy a reused stable session when its connect becomes stale", async () => {
    let resolveCreateSession: (result: { sessionId: string; created: boolean }) => void = () => {};
    createTerminalSessionMock.mockImplementation(
      async () =>
        new Promise((resolve) => {
          resolveCreateSession = resolve;
        }),
    );

    const { result, unmount } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: false,
      }),
    );
    let connectPromise!: Promise<void>;
    act(() => {
      connectPromise = result.current.connect();
    });
    unmount();
    resolveCreateSession({ sessionId: "shared-session", created: false });
    await act(async () => {
      await connectPromise;
    });

    expect(detachTerminalMock).not.toHaveBeenCalled();
    expect(startTerminalSessionMock).not.toHaveBeenCalled();
    expect(listenMock).not.toHaveBeenCalled();
  });

  it("validates terminal targets before creating sessions", async () => {
    const local = renderHookInAppCommandScope(() =>
      useTerminal({ containerId: null, isLocal: true }),
    );
    await act(async () => {
      await local.result.current.connect();
    });
    expect(local.result.current.error).toBe("No environment ID provided for local environment");
    local.unmount();

    const container = renderHookInAppCommandScope(() =>
      useTerminal({ containerId: null, isLocal: false }),
    );
    await act(async () => {
      await container.result.current.connect();
    });
    expect(container.result.current.error).toBe("No container ID provided");
    expect(createLocalTerminalSessionMock).not.toHaveBeenCalled();
    expect(createTerminalSessionMock).not.toHaveBeenCalled();
  });

  it("cleans up a newly created session when startup fails", async () => {
    startTerminalSessionMock.mockRejectedValue(new Error("start failed"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: false,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    expect(detachTerminalMock).toHaveBeenCalledWith("session-new-container");
    expect(result.current.sessionId).toBeNull();
    expect(result.current.error).toBe("start failed");
  });

  it("cleans up a newly created session when listener registration fails", async () => {
    listenMock.mockRejectedValue(new Error("listener failed"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: false,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    expect(detachTerminalMock).toHaveBeenCalledWith("session-new-container");
    expect(startTerminalSessionMock).not.toHaveBeenCalled();
    expect(result.current.error).toBe("listener failed");
  });

  it("surfaces create failures without trying to clean up an unknown session", async () => {
    createTerminalSessionMock.mockRejectedValue(new Error("create failed"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    expect(detachTerminalMock).not.toHaveBeenCalled();
    expect(listenMock).not.toHaveBeenCalled();
    expect(result.current.error).toBe("create failed");
  });

  it("coalesces reconnect notifications while a reconciliation is in flight", async () => {
    let reconnectHandler: (() => void) | undefined;
    let resolveSecondSnapshot: (snapshot: {
      output: string;
      revision: number;
      generation: number;
    }) => void = () => {};
    listenMock.mockImplementation(async (event, handler) => {
      if (event === NATIVE_EVENT_STREAM_CONNECTED_EVENT) {
        reconnectHandler = () => handler({ payload: undefined });
      }
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock
      .mockResolvedValueOnce({ output: "initial", revision: 1, generation: 1 })
      .mockImplementationOnce(
        async () =>
          new Promise((resolve) => {
            resolveSecondSnapshot = resolve;
          }),
      )
      .mockResolvedValueOnce({ output: "latest", revision: 3, generation: 1 });

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });
    await act(async () => {
      reconnectHandler?.();
      await Promise.resolve();
    });
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2);
    act(() => {
      reconnectHandler?.();
      reconnectHandler?.();
    });

    resolveSecondSnapshot({ output: "middle", revision: 2, generation: 1 });
    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(3));
  });

  it("surfaces an error when an attach-only session is not running", async () => {
    getTerminalSessionMock.mockResolvedValue({ id: "env-1:setup", running: false });
    getTerminalOutputSnapshotMock.mockResolvedValue({
      output: "partial setup output",
      revision: 1,
      generation: 1,
    });

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        isLocal: false,
        existingSessionId: "env-1:setup",
        persistSession: true,
        attachExistingOnly: true,
        replayOutputBuffer: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    await waitFor(() =>
      expect(result.current.error).toBe("Backend terminal session is not running"),
    );
    expect(result.current.isConnected).toBe(false);
    // Never falls back to creating a replacement session.
    expect(createTerminalSessionMock).not.toHaveBeenCalled();
    expect(startTerminalSessionMock).not.toHaveBeenCalled();
    // The buffer is still replayed and the listener attached before the guard.
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith("env-1:setup");
    expect(listenMock).toHaveBeenCalledWith(
      "terminal-output-env-1:setup",
      expect.any(Function),
      expect.objectContaining({ signal: expect.anything() }),
    );
  });

  it("does not explicitly detach a dead attach-only session when reconnecting", async () => {
    getTerminalSessionMock.mockResolvedValue({ id: "env-1:setup", running: false });
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "env-1:setup",
        persistSession: true,
        attachExistingOnly: true,
        replayOutputBuffer: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
      await result.current.reconnect();
    });

    expect(detachTerminalMock).not.toHaveBeenCalled();
    expect(getTerminalSessionMock).toHaveBeenCalledTimes(2);
    expect(result.current.isConnected).toBe(false);
    expect(result.current.error).toBe("Backend terminal session is not running");
  });

  it("replays and deduplicates output for the replacement session on the reconnect fallback", async () => {
    getTerminalSessionMock.mockResolvedValue({ id: "session-old", running: true });
    let replacementOutputHandler:
      | ((event: { payload: { data: number[]; revision: number; generation: number } }) => void)
      | undefined;
    getTerminalOutputSnapshotMock.mockImplementation(async () => {
      replacementOutputHandler?.({
        payload: {
          data: Array.from(new TextEncoder().encode("already replayed")),
          revision: 1,
          generation: 1,
        },
      });
      replacementOutputHandler?.({
        payload: {
          data: Array.from(new TextEncoder().encode("after snapshot")),
          revision: 2,
          generation: 1,
        },
      });
      return {
        output: "fallback replay output",
        revision: 1,
        generation: 1,
      };
    });
    createTerminalSessionMock.mockResolvedValue({
      sessionId: "session-new-container",
      created: true,
    });
    let listenCalls = 0;
    listenMock.mockImplementation(async (event, handler) => {
      listenCalls += 1;
      // Fail the first attach (existing session) to drop into the fallback path.
      if (listenCalls === 1) throw new Error("listen failed");
      if (event.startsWith("terminal-output-")) {
        replacementOutputHandler = handler;
      }
      return unlistenMock;
    });
    const replayed: Array<{
      output: string;
      preserveExisting: boolean;
    }> = [];
    const received: string[] = [];

    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        isLocal: false,
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: (data, metadata) =>
          replayed.push({
            output: new TextDecoder().decode(data),
            preserveExisting: metadata.preserveExisting,
          }),
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));
    expect(createTerminalSessionMock).toHaveBeenCalled();
    expect(startTerminalSessionMock).toHaveBeenCalledWith("session-new-container");
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith("session-new-container");
    expect(listenMock).toHaveBeenCalledWith(
      "terminal-output-session-new-container",
      expect.any(Function),
      expect.objectContaining({ signal: expect.anything() }),
    );
    expect(replayed).toEqual([
      {
        output: "fallback replay output",
        preserveExisting: true,
      },
    ]);
    expect(received).toEqual(["after snapshot"]);
  });

  it("lets a stale snapshot dispose only its own listeners after a successor connects", async () => {
    let resolveOldSnapshot: (snapshot: {
      output: string;
      revision: number;
      generation: number;
    }) => void = () => {};
    const oldOutputUnlisten = mock(() => undefined);
    const oldReconnectUnlisten = mock(() => undefined);
    const newOutputUnlisten = mock(() => undefined);
    const newReconnectUnlisten = mock(() => undefined);
    const newOutput: Array<
      (event: { payload: { data: number[]; revision: number; generation: number } }) => void
    > = [];
    let listenIndex = 0;
    listenMock.mockImplementation(async (event, handler) => {
      const current = listenIndex++;
      if (current === 3 && event.startsWith("terminal-output-")) {
        newOutput.push(handler);
      }
      return (
        [
          oldOutputUnlisten,
          oldReconnectUnlisten,
          unlistenMock,
          newOutputUnlisten,
          newReconnectUnlisten,
          unlistenMock,
        ][current] ?? unlistenMock
      );
    });
    getTerminalOutputSnapshotMock.mockImplementation(async (sessionId: string) => {
      if (sessionId === "session-old") {
        return new Promise((resolve) => {
          resolveOldSnapshot = resolve;
        });
      }
      return {
        output: "new snapshot",
        revision: 1,
        generation: 2,
      };
    });
    const received: string[] = [];
    const { result, rerender } = renderHookInAppCommandScope(
      ({ existingSessionId }) =>
        useTerminal({
          containerId: "container-1",
          existingSessionId,
          persistSession: true,
          replayOutputBuffer: true,
          onData: (data) => received.push(new TextDecoder().decode(data)),
        }),
      { initialProps: { existingSessionId: "session-old" } },
    );

    let oldConnect!: Promise<void>;
    act(() => {
      oldConnect = result.current.connect();
    });
    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith("session-old"));

    rerender({ existingSessionId: "session-new" });
    await act(async () => {
      await result.current.connect();
    });
    expect(result.current.sessionId).toBe("session-new");
    expect(oldOutputUnlisten).toHaveBeenCalledTimes(1);
    expect(oldReconnectUnlisten).toHaveBeenCalledTimes(1);

    resolveOldSnapshot({ output: "old snapshot", revision: 1, generation: 1 });
    await act(async () => {
      await oldConnect;
    });

    expect(newOutputUnlisten).not.toHaveBeenCalled();
    expect(newReconnectUnlisten).not.toHaveBeenCalled();
    act(() => {
      newOutput[0]?.({
        payload: {
          data: Array.from(new TextEncoder().encode("still live")),
          revision: 2,
          generation: 2,
        },
      });
    });
    expect(received).toEqual(["still live"]);
  });

  it("invalidates a pending local create when the environment identity changes", async () => {
    let resolveOldCreate: (result: { sessionId: string; created: boolean }) => void = () => {};
    createLocalTerminalSessionMock.mockImplementation(async (environmentId: string) => {
      if (environmentId === "env-old") {
        return new Promise((resolve) => {
          resolveOldCreate = resolve;
        });
      }
      return { sessionId: "session-new-env", created: true };
    });
    const { result, rerender } = renderHookInAppCommandScope(
      ({ environmentId }) =>
        useTerminal({
          containerId: null,
          environmentId,
          isLocal: true,
          terminalKey: "tab-1",
          persistSession: true,
        }),
      { initialProps: { environmentId: "env-old" } },
    );

    let oldConnect!: Promise<void>;
    act(() => {
      oldConnect = result.current.connect();
    });
    await waitFor(() =>
      expect(createLocalTerminalSessionMock).toHaveBeenCalledWith(
        "env-old",
        80,
        24,
        false,
        "tab-1",
      ),
    );

    rerender({ environmentId: "env-new" });
    await act(async () => {
      await result.current.connect();
    });
    resolveOldCreate({ sessionId: "session-old-env", created: true });
    await act(async () => {
      await oldConnect;
    });

    expect(result.current.sessionId).toBe("session-new-env");
    expect(startLocalTerminalSessionMock).toHaveBeenCalledTimes(1);
    expect(startLocalTerminalSessionMock).toHaveBeenCalledWith("session-new-env");
    expect(closeLocalTerminalSessionMock).not.toHaveBeenCalledWith("session-old-env");
    expect(listenMock).not.toHaveBeenCalledWith(
      "terminal-output-session-old-env",
      expect.any(Function),
    );
  });

  it("keeps the connection when its published session feeds back as existingSessionId", async () => {
    const listenerUnlisten = mock(() => undefined);
    listenMock.mockResolvedValue(listenerUnlisten);
    const { result, rerender } = renderHookInAppCommandScope(
      ({ existingSessionId }: { existingSessionId?: string }) =>
        useTerminal({
          containerId: "container-1",
          environmentId: "env-1",
          terminalKey: "tab-1",
          existingSessionId,
          persistSession: true,
        }),
      {
        initialProps: {
          existingSessionId: undefined as string | undefined,
        },
      },
    );
    await act(async () => {
      await result.current.connect();
    });
    expect(result.current.sessionId).toBe("session-new-container");

    rerender({ existingSessionId: "session-new-container" });

    expect(result.current.sessionId).toBe("session-new-container");
    expect(result.current.isConnected).toBe(true);
    expect(listenerUnlisten).not.toHaveBeenCalled();
    expect(detachTerminalMock).not.toHaveBeenCalled();
  });

  it("cancels listener and snapshot work immediately when disconnected mid-connect", async () => {
    let resolveSnapshot: (snapshot: {
      output: string;
      revision: number;
      generation: number;
    }) => void = () => {};
    const outputUnlisten = mock(() => undefined);
    const reconnectUnlisten = mock(() => undefined);
    listenMock.mockResolvedValueOnce(outputUnlisten).mockResolvedValueOnce(reconnectUnlisten);
    getTerminalOutputSnapshotMock.mockImplementation(
      async () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
    );
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-1",
        terminalKey: "tab-1",
        persistSession: true,
        replayOutputBuffer: true,
      }),
    );

    let connectPromise!: Promise<void>;
    act(() => {
      connectPromise = result.current.connect();
    });
    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      await result.current.disconnect();
    });

    expect(outputUnlisten).toHaveBeenCalledTimes(1);
    expect(reconnectUnlisten).toHaveBeenCalledTimes(1);
    expect(detachTerminalMock).toHaveBeenCalledWith("session-new-container");
    expect(result.current.sessionId).toBeNull();

    resolveSnapshot({ output: "stale", revision: 1, generation: 1 });
    await act(async () => {
      await connectPromise;
    });
    expect(startTerminalSessionMock).not.toHaveBeenCalled();
    expect(result.current.isConnected).toBe(false);
  });

  it("cancels the output listener while lifecycle listener registration is pending", async () => {
    let resolveLifecycleListen: (unlisten: () => void) => void = () => {};
    const outputUnlisten = mock(() => undefined);
    const reconnectUnlisten = mock(() => undefined);
    listenMock.mockResolvedValueOnce(outputUnlisten).mockImplementationOnce(
      async () =>
        new Promise((resolve) => {
          resolveLifecycleListen = resolve;
        }),
    );
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-1",
        terminalKey: "tab-1",
        persistSession: true,
        replayOutputBuffer: true,
      }),
    );

    let connectPromise!: Promise<void>;
    act(() => {
      connectPromise = result.current.connect();
    });
    await waitFor(() => expect(listenMock).toHaveBeenCalledTimes(2));
    await act(async () => {
      await result.current.disconnect();
    });
    expect(outputUnlisten).toHaveBeenCalledTimes(1);

    resolveLifecycleListen(reconnectUnlisten);
    await act(async () => {
      await connectPromise;
    });

    expect(reconnectUnlisten).toHaveBeenCalledTimes(1);
    expect(startTerminalSessionMock).not.toHaveBeenCalled();
    expect(result.current.sessionId).toBeNull();
  });

  it("invalidates a create that has not published a session when disconnected", async () => {
    let resolveCreate: (result: { sessionId: string; created: boolean }) => void = () => {};
    createTerminalSessionMock.mockImplementation(
      async () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-1",
        terminalKey: "tab-1",
        persistSession: true,
      }),
    );

    let connectPromise!: Promise<void>;
    act(() => {
      connectPromise = result.current.connect();
    });
    await act(async () => {
      await result.current.disconnect();
    });
    resolveCreate({ sessionId: "adoptable-session", created: true });
    await act(async () => {
      await connectPromise;
    });

    expect(listenMock).not.toHaveBeenCalled();
    expect(startTerminalSessionMock).not.toHaveBeenCalled();
    expect(detachTerminalMock).not.toHaveBeenCalled();
    expect(result.current.isConnecting).toBe(false);
  });

  it("cleans up the output listener when lifecycle listener registration fails", async () => {
    const outputUnlisten = mock(() => undefined);
    listenMock
      .mockResolvedValueOnce(outputUnlisten)
      .mockRejectedValueOnce(new Error("lifecycle listener failed"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: false,
        replayOutputBuffer: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    expect(outputUnlisten).toHaveBeenCalledTimes(1);
    expect(detachTerminalMock).toHaveBeenCalledWith("session-new-container");
    expect(result.current.error).toBe("lifecycle listener failed");
  });

  it("removes the reconnect listener even when the output disposer throws", async () => {
    const outputUnlisten = mock(() => {
      throw new Error("output disposer failed");
    });
    const reconnectUnlisten = mock(() => undefined);
    listenMock.mockResolvedValueOnce(outputUnlisten).mockResolvedValueOnce(reconnectUnlisten);
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-1",
        terminalKey: "tab-1",
        persistSession: true,
        replayOutputBuffer: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
      await result.current.disconnect();
    });

    expect(outputUnlisten).toHaveBeenCalledTimes(1);
    expect(reconnectUnlisten).toHaveBeenCalledTimes(1);
    expect(result.current.sessionId).toBeNull();
  });

  it("does not create a replacement when attach-only listener registration fails", async () => {
    listenMock.mockRejectedValueOnce(new Error("attach unavailable"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "setup-session",
        attachExistingOnly: true,
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
    });

    expect(createTerminalSessionMock).not.toHaveBeenCalled();
    expect(result.current.sessionId).toBeNull();
    expect(result.current.error).toBe("attach unavailable");
    expect(toastErrorMock).toHaveBeenCalled();
  });

  it("cleans the partial existing attachment when replacement attachment also fails", async () => {
    const existingOutputUnlisten = mock(() => undefined);
    listenMock
      .mockResolvedValueOnce(existingOutputUnlisten)
      .mockRejectedValueOnce(new Error("existing lifecycle failed"))
      .mockRejectedValueOnce(new Error("replacement output failed"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        environmentId: "env-1",
        terminalKey: "tab-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    expect(existingOutputUnlisten).toHaveBeenCalledTimes(1);
    expect(createTerminalSessionMock).toHaveBeenCalledTimes(1);
    expect(result.current.sessionId).toBeNull();
    expect(result.current.error).toContain("replacement output failed");
  });

  it("performs a bounded follow-up reconciliation for a buffered revision gap", async () => {
    let outputHandler:
      | ((event: { payload: { data: number[]; revision: number; generation: number } }) => void)
      | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event.startsWith("terminal-output-")) outputHandler = handler;
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock
      .mockResolvedValueOnce({ output: "one", revision: 1, generation: 1 })
      .mockResolvedValueOnce({ output: "still one", revision: 1, generation: 1 })
      .mockResolvedValueOnce({ output: "one-two", revision: 2, generation: 1 });
    const received: string[] = [];
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    act(() => {
      outputHandler?.({
        payload: {
          data: Array.from(new TextEncoder().encode("three")),
          revision: 3,
          generation: 1,
        },
      });
    });

    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(3));
    expect(received).toEqual(["three"]);
  });

  it("retries reconciliation after two snapshots remain behind a buffered gap", async () => {
    let outputHandler:
      | ((event: { payload: { data: number[]; revision: number; generation: number } }) => void)
      | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event.startsWith("terminal-output-")) outputHandler = handler;
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock
      .mockResolvedValueOnce({ output: "one", revision: 1, generation: 1 })
      .mockResolvedValueOnce({ output: "still one", revision: 1, generation: 1 })
      .mockResolvedValueOnce({ output: "still one again", revision: 1, generation: 1 })
      .mockResolvedValueOnce({ output: "one through three", revision: 3, generation: 1 });
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    act(() => {
      outputHandler?.({ payload: { data: [51], revision: 3, generation: 1 } });
    });

    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(4));
    expect(acknowledgeTerminalSnapshotMock.mock.calls.at(-1)?.[1]).toMatchObject({
      revision: 3,
      generation: 1,
    });
  });

  it("cancels a queued reconciliation retry when the connection generation is disposed", async () => {
    let outputHandler:
      | ((event: { payload: { data: number[]; revision: number; generation: number } }) => void)
      | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event.startsWith("terminal-output-")) outputHandler = handler;
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock.mockResolvedValue({
      output: "still one",
      revision: 1,
      generation: 1,
    });
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });
    act(() => {
      outputHandler?.({ payload: { data: [51], revision: 3, generation: 1 } });
    });
    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(3));
    // The backend keeps answering an older revision, so a retry is queued every
    // TERMINAL_RECONCILE_RETRY_MS (100 ms) from here on. A loaded host can let
    // one fire before the disconnect below (case 0782), so the invariant is the
    // count at disposal, not the count `waitFor` happened to observe.
    const readsAtDisposal = getTerminalOutputSnapshotMock.mock.calls.length;

    await act(async () => {
      await result.current.disconnect();
      // Longer than the retry delay: a retry that disposal missed would land here.
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(readsAtDisposal);
  });

  it("drops an overflowing pending buffer and recovers from an authoritative snapshot", async () => {
    let outputHandler:
      | ((event: { payload: { data: number[]; revision: number; generation: number } }) => void)
      | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event.startsWith("terminal-output-")) outputHandler = handler;
      return unlistenMock;
    });
    let resolveInitial!: (snapshot: TestTerminalOutputSnapshot) => void;
    getTerminalOutputSnapshotMock
      .mockImplementationOnce(
        () =>
          new Promise<TestTerminalOutputSnapshot>((resolve) => {
            resolveInitial = resolve;
          }),
      )
      .mockResolvedValue({ output: "authoritative", revision: 1_025, generation: 1 });
    const received: string[] = [];
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );
    let connecting!: Promise<void>;
    act(() => {
      connecting = result.current.connect();
    });
    await waitFor(() => expect(outputHandler).toBeDefined());
    act(() => {
      for (let revision = 1; revision <= 1_025; revision += 1) {
        outputHandler?.({ payload: { data: [120], revision, generation: 1 } });
      }
      resolveInitial({ output: "stale", revision: 0, generation: 1 });
    });
    await act(async () => {
      await connecting;
    });

    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2));
    expect(received).toEqual([]);
    act(() => {
      outputHandler?.({ payload: { data: [121], revision: 1_026, generation: 1 } });
    });
    expect(received).toEqual(["y"]);
  });

  it("decodes the backend's bytesBase64 wire payload during a live attachment", async () => {
    let outputHandler:
      | ((event: {
          payload: { bytesBase64: string; revision: number; generation: number };
        }) => void)
      | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event === "terminal-output-session-old") outputHandler = handler;
      return unlistenMock;
    });
    const received: string[] = [];
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    act(() => {
      outputHandler?.({
        payload: {
          bytesBase64: btoa("native base64 output"),
          revision: 1,
          generation: 1,
        },
      });
    });

    expect(received).toEqual(["native base64 output"]);
  });

  it("delivers both Uint8Array wire payload forms without cursors", async () => {
    let outputHandler:
      ((event: { payload: Uint8Array | { bytes: Uint8Array } }) => void) | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event === "terminal-output-session-old") outputHandler = handler;
      return unlistenMock;
    });
    const received: string[] = [];
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        onData: (data) => received.push(new TextDecoder().decode(data)),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    act(() => {
      outputHandler?.({
        payload: new TextEncoder().encode("direct bytes"),
      });
      outputHandler?.({
        payload: { bytes: new TextEncoder().encode("nested bytes") },
      });
    });

    // Cursorless payloads cannot be deduplicated, so both forms must be
    // delivered in arrival order even though neither carries a revision.
    expect(received).toEqual(["direct bytes", "nested bytes"]);
  });

  it("rehydrates the authoritative snapshot after a gateway desync notice", async () => {
    let outputHandler: ((event: { payload: { desynced: true } }) => void) | undefined;
    listenMock.mockImplementation(async (event, handler) => {
      if (event === "terminal-output-session-old") outputHandler = handler;
      return unlistenMock;
    });
    getTerminalOutputSnapshotMock
      .mockResolvedValueOnce({
        output: "before gap",
        revision: 1,
        generation: 1,
      })
      .mockResolvedValueOnce({
        output: "after gap",
        revision: 4,
        generation: 1,
      });
    const replayed: string[] = [];
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: (data) => replayed.push(new TextDecoder().decode(data)),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    act(() => {
      outputHandler?.({ payload: { desynced: true } });
    });

    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2));
    expect(replayed).toEqual(["before gap", "after gap"]);
  });

  it("does not acknowledge or advance an unsafe truncated snapshot", async () => {
    getTerminalOutputSnapshotMock.mockResolvedValue({
      output: "bounded tail",
      revision: 9,
      generation: 2,
      truncated: true,
    });
    const replayed: Array<{
      output: string;
      degraded?: "snapshot-error" | "truncated";
    }> = [];
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: (data, metadata) =>
          replayed.push({
            output: new TextDecoder().decode(data),
            degraded: metadata.degraded,
          }),
      }),
    );
    await act(async () => {
      await result.current.connect();
    });

    expect(replayed).toEqual([{ output: "", degraded: "snapshot-error" }]);
    expect(acknowledgeTerminalSnapshotMock).not.toHaveBeenCalled();
    expect(rejectTerminalSnapshotMock).toHaveBeenCalledWith("session-old");
  });

  it("applies a safe current-state snapshot after raw history rollover", async () => {
    getTerminalOutputSnapshotMock.mockResolvedValue({
      output: "unsafe bounded tail",
      revision: 2_050,
      generation: 7,
      truncated: true,
    });
    getTerminalStateSnapshotMock.mockResolvedValue({
      formatVersion: 1,
      mode: "state",
      output: "initial-marker\r\nfinal-marker",
      pendingOutput: "",
      generation: 7,
      revision: 2_050,
      historyId: "history",
      incarnation: "incarnation",
      cols: 80,
      rows: 24,
      earliestSequence: 1_000,
      latestSequence: 2_050,
      historyTruncated: true,
      historyGap: false,
      completed: true,
    });
    const applied: Array<{ output: string; truncated?: boolean }> = [];
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        existingSessionId: "session-old",
        persistSession: true,
        replayOutputBuffer: true,
        onReplay: async (data, metadata) => {
          await Promise.resolve();
          applied.push({
            output: new TextDecoder().decode(data),
            truncated: metadata.historyTruncated,
          });
        },
      }),
    );

    await act(async () => result.current.connect());

    expect(applied).toEqual([{ output: "initial-marker\r\nfinal-marker", truncated: true }]);
    expect(acknowledgeTerminalSnapshotMock).toHaveBeenCalledWith("session-old", {
      formatVersion: 1,
      mode: "state",
      output: "initial-marker\r\nfinal-marker",
      pendingOutput: "",
      generation: 7,
      revision: 2_050,
      historyId: "history",
      incarnation: "incarnation",
      cols: 80,
      rows: 24,
      earliestSequence: 1_000,
      latestSequence: 2_050,
      historyTruncated: true,
      historyGap: false,
      completed: true,
    });
  });

  it("contains resize and write failures without dropping the active session", async () => {
    resizeTerminalMock.mockRejectedValueOnce(new Error("resize failed"));
    writeTerminalMock.mockRejectedValueOnce(new Error("write failed"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
      await result.current.resize(120, 40);
      await result.current.write("input");
    });

    expect(result.current.sessionId).toBe("session-new-container");
    expect(result.current.isConnected).toBe(true);
    expect(toastErrorMock).toHaveBeenCalledWith("Terminal input failed", {
      id: "terminal-input-session-new-container",
      description:
        "write failed. Check the terminal before resuming: part of your last input may have reached the shell.",
      action: { label: "Resume input", onClick: expect.any(Function) },
      cancel: { label: "Reconnect", onClick: expect.any(Function) },
    });
  });

  it("offers a reconnect button that rebuilds the session a failed write left closed", async () => {
    writeTerminalMock.mockRejectedValueOnce(new Error(TERMINAL_INPUT_CLOSED_MESSAGE));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
      await result.current.write("input");
    });

    detachTerminalMock.mockClear();
    createTerminalSessionMock.mockClear();
    startTerminalSessionMock.mockClear();
    const [, options] = toastErrorMock.mock.calls.at(-1) as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(options.action.label).toBe("Reconnect");

    // Only a restarted session reopens the gateway's input queue, so the action
    // has to detach and start rather than merely re-attach.
    getTerminalSessionMock.mockImplementation(async (sessionId: string) => ({
      id: sessionId,
      running: false,
    }));
    await act(async () => {
      options.action.onClick();
      await waitFor(() => expect(startTerminalSessionMock).toHaveBeenCalled());
    });

    expect(detachTerminalMock).toHaveBeenCalledWith("session-new-container");
    expect(createTerminalSessionMock).toHaveBeenCalled();
    expect(result.current.isConnected).toBe(true);
  });

  for (const isLocal of [false, true]) {
    it(`resumes ${isLocal ? "local" : "container"} input without restarting the shell`, async () => {
      const writeMock = isLocal ? writeLocalTerminalMock : writeTerminalMock;
      writeMock.mockRejectedValueOnce(new Error("write timed out"));
      const { result } = renderHookInAppCommandScope(() =>
        useTerminal({
          containerId: isLocal ? null : "container-1",
          environmentId: "env-1",
          isLocal,
          persistSession: true,
        }),
      );
      await act(async () => {
        await result.current.connect();
        await result.current.write("input");
      });
      const sessionId = isLocal ? "session-new-local" : "session-new-container";
      const [, options] = toastErrorMock.mock.calls.at(-1) as [
        string,
        { id: string; action: { label: string; onClick: (event: Event) => void } },
      ];
      expect(options.action.label).toBe("Resume input");

      detachTerminalMock.mockClear();
      closeLocalTerminalSessionMock.mockClear();
      const event = new Event("click", { cancelable: true });
      await act(async () => {
        options.action.onClick(event);
        await waitFor(() => expect(toastDismissMock).toHaveBeenCalledWith(options.id));
      });

      // Sonner would dismiss on click; the toast stays until resume succeeds.
      expect(event.defaultPrevented).toBe(true);
      expect(resumeTerminalInputMock).toHaveBeenCalledWith(sessionId, { local: isLocal });
      expect(detachTerminalMock).not.toHaveBeenCalled();
      expect(closeLocalTerminalSessionMock).not.toHaveBeenCalled();
      expect(result.current.sessionId).toBe(sessionId);
    });
  }

  it("keeps the toast open when there was nothing to resume", async () => {
    writeTerminalMock.mockRejectedValueOnce(new Error("write failed"));
    resumeTerminalInputMock.mockImplementationOnce(async () => false);
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
      await result.current.write("input");
    });
    const [, options] = toastErrorMock.mock.calls.at(-1) as [
      string,
      { action: { onClick: (event: Event) => void } },
    ];
    await act(async () => {
      options.action.onClick(new Event("click", { cancelable: true }));
      await waitFor(() => expect(resumeTerminalInputMock).toHaveBeenCalled());
      // Let the resume promise settle before checking it left the toast alone.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(toastDismissMock).not.toHaveBeenCalled();
  });

  it("reports a failed local terminal write against its own session", async () => {
    writeLocalTerminalMock.mockRejectedValueOnce(new Error("local write failed"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: null,
        environmentId: "env-1",
        isLocal: true,
        persistSession: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
      await result.current.write("pwd\r");
    });

    expect(writeLocalTerminalMock).toHaveBeenCalledWith("session-new-local", "pwd\r");
    expect(toastErrorMock).toHaveBeenCalledWith("Terminal input failed", {
      id: "terminal-input-session-new-local",
      description:
        "local write failed. Check the terminal before resuming: part of your last input may have reached the shell.",
      action: { label: "Resume input", onClick: expect.any(Function) },
      cancel: { label: "Reconnect", onClick: expect.any(Function) },
    });
  });

  it("describes a write rejection that is not an Error", async () => {
    // The browser gateway rethrows whatever reason it was disposed with, which
    // is not required to be an Error.
    writeTerminalMock.mockImplementationOnce(() => Promise.reject("gateway replaced"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );
    await act(async () => {
      await result.current.connect();
      await result.current.write("input");
    });

    expect(toastErrorMock).toHaveBeenCalledWith("Terminal input failed", {
      id: "terminal-input-session-new-container",
      description:
        "gateway replaced. Check the terminal before resuming: part of your last input may have reached the shell.",
      action: { label: "Resume input", onClick: expect.any(Function) },
      cancel: { label: "Reconnect", onClick: expect.any(Function) },
    });
  });

  it("reports rather than silently drops input issued with no active session", async () => {
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        terminalKey: "tab-1",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.write("input");
      await result.current.resize(120, 40);
    });

    expect(writeTerminalMock).not.toHaveBeenCalled();
    expect(resizeTerminalMock).not.toHaveBeenCalled();
    // A terminal with no session still renders its replayed scrollback, so
    // dropping this silently is indistinguishable from a working shell that
    // simply echoed nothing. It falls back to the tab's own toast id.
    expect(toastErrorMock).toHaveBeenCalledWith("Terminal input failed", {
      id: "terminal-input-tab-1",
      description: "This terminal is not connected to a running shell.",
      action: { label: "Reconnect", onClick: expect.any(Function) },
    });
  });

  it("does not report normal type-ahead while a terminal connection is pending", async () => {
    let resolveCreate:
      ((value: { sessionId: string; created: boolean; bootstrapped: boolean }) => void) | undefined;
    createTerminalSessionMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        terminalKey: "tab-1",
        persistSession: true,
      }),
    );

    let connection: Promise<void> | undefined;
    await act(async () => {
      connection = result.current.connect();
      await Promise.resolve();
    });
    expect(result.current.isConnecting).toBe(true);

    await act(async () => {
      await result.current.write("typed early");
    });
    expect(toastErrorMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveCreate?.({
        sessionId: "session-after-type-ahead",
        created: true,
        bootstrapped: false,
      });
      await connection;
    });
    expect(result.current.isConnected).toBe(true);
  });

  it("reports input the backend refused in band without throwing", async () => {
    // `terminal_write` answers `{ delivered: false }` when the PTY is gone, so
    // the promise resolves and only the payload says the keystroke was dropped.
    writeTerminalMock.mockResolvedValueOnce(false);
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
      await result.current.write("input");
    });

    expect(writeTerminalMock).toHaveBeenCalledWith("session-new-container", "input");
    expect(toastErrorMock).toHaveBeenCalledWith("Terminal input failed", {
      id: "terminal-input-session-new-container",
      description: "The shell for this terminal is no longer running.",
      action: { label: "Reconnect", onClick: expect.any(Function) },
    });
  });

  it("reports a no-session fault once and recovers after a connected write", async () => {
    resetLogger();
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({ containerId: "container-1", persistSession: true }),
    );
    try {
      await act(async () => {
        await result.current.write("x");
        await result.current.write("x");
      });
      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        "[terminal] input.undelivered scope=container-1 kind=no-session",
      ]);
      expect(writeTerminalMock).not.toHaveBeenCalled();
      await act(async () => {
        await result.current.connect();
        await result.current.write("x");
      });
      expect(warn.mock.calls.map(([line]) => String(line))).toEqual([
        "[terminal] input.undelivered scope=container-1 kind=no-session",
        expect.stringContaining(
          "throttle.recovered site=input.undelivered scope=container-1 failures=2 kinds=1 suppressed=1",
        ),
      ]);
    } finally {
      warn.mockRestore();
      resetLogger();
    }
  });

  it("keeps one warning for a dead terminal however many keystrokes, in the console only", async () => {
    resetLogger();
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    writeTerminalMock.mockImplementation(async () => false);
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );
    const lines = () => warn.mock.calls.map(([line]) => String(line));

    try {
      await act(async () => {
        await result.current.connect();
        for (let keystroke = 0; keystroke < 25; keystroke += 1) {
          await result.current.write("x");
        }
      });
      expect(writeTerminalMock).toHaveBeenCalledTimes(25);
      expect(lines()).toEqual([
        "[terminal] input.undelivered scope=container-1 kind=not-delivered sessionId=session-new-container",
      ]);
      // The desktop saves only its exact startup markers from a renderer.
      expect(isDesktopStartupMessage(lines()[0]!)).toBe(false);

      writeTerminalMock.mockImplementation(async () => true);
      await act(async () => {
        await result.current.write("x");
        await result.current.write("x");
      });
      expect(lines().slice(1)).toEqual([
        "[terminal] throttle.recovered site=input.undelivered scope=container-1 failures=25 kinds=1 suppressed=24 faultSeconds=0",
      ]);
    } finally {
      warn.mockRestore();
      resetLogger();
    }
  });

  for (const isLocal of [false, true]) {
    for (const refusal of [TERMINAL_INPUT_NOT_DELIVERED_MESSAGE, TERMINAL_INPUT_CLOSED_MESSAGE]) {
      for (const message of [
        refusal,
        `Error invoking remote method 'orkestrator:invoke': Error: ${refusal}`,
      ]) {
        it(`offers only Reconnect for ${isLocal ? "local" : "container"} refusal: ${message}`, async () => {
          const writeMock = isLocal ? writeLocalTerminalMock : writeTerminalMock;
          writeMock.mockRejectedValueOnce(new Error(message));
          const { result } = renderHookInAppCommandScope(() =>
            useTerminal({
              containerId: isLocal ? null : "container-1",
              environmentId: "env-1",
              isLocal,
              persistSession: true,
            }),
          );
          await act(async () => {
            await result.current.connect();
            await result.current.write("input");
          });
          expect(toastErrorMock).toHaveBeenCalledWith("Terminal input failed", {
            id: `terminal-input-session-new-${isLocal ? "local" : "container"}`,
            description: message,
            action: { label: "Reconnect", onClick: expect.any(Function) },
          });
          expect(resumeTerminalInputMock).not.toHaveBeenCalled();
        });
      }
    }
  }

  it("stays quiet when the backend confirms the keystroke reached a shell", async () => {
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );

    await act(async () => {
      await result.current.connect();
      await result.current.write("input");
    });

    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it("suppresses the expected session-not-found resize error during teardown", async () => {
    const logs = captureLogs();
    resizeTerminalMock.mockRejectedValueOnce(new Error("Session not found"));
    const { result } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: "container-1",
        persistSession: true,
      }),
    );

    try {
      await act(async () => {
        await result.current.connect();
        await result.current.resize(120, 40);
      });

      expect(logs.records().map((record) => record.event)).not.toContain("session.resize-failed");
      expect(toastErrorMock).not.toHaveBeenCalled();

      resizeTerminalMock.mockRejectedValueOnce(new Error("resize failed"));
      await act(async () => {
        await result.current.resize(121, 41);
      });
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "terminal",
          event: "session.resize-failed",
          fields: expect.objectContaining({
            error: expect.objectContaining({ message: "resize failed" }),
          }),
        }),
      );
    } finally {
      logs.restore();
    }
  });

  it("does not terminate a backend-owned persistent session when renderer props change", async () => {
    const { result, rerender } = renderHookInAppCommandScope(
      ({ containerId }) =>
        useTerminal({
          containerId,
          isLocal: false,
          persistSession: true,
        }),
      { initialProps: { containerId: "container-1" } },
    );

    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));

    rerender({ containerId: "container-2" });

    await waitFor(() => expect(unlistenMock).toHaveBeenCalledTimes(1));
    expect(detachTerminalMock).not.toHaveBeenCalled();
    expect(unlistenMock).toHaveBeenCalledTimes(1);
    expect(result.current.sessionId).toBeNull();
  });

  it("releases only renderer consumption when an ephemeral terminal unmounts", async () => {
    const { result, unmount } = renderHookInAppCommandScope(() =>
      useTerminal({ containerId: "container-1", persistSession: false }),
    );
    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-container"));

    unmount();

    expect(unlistenMock).toHaveBeenCalledTimes(1);
    expect(detachTerminalMock).not.toHaveBeenCalled();
    expect(closeLocalTerminalSessionMock).not.toHaveBeenCalled();
  });

  it("releases only renderer consumption when a local ephemeral terminal unmounts", async () => {
    const { result, unmount } = renderHookInAppCommandScope(() =>
      useTerminal({
        containerId: null,
        environmentId: "env-1",
        isLocal: true,
        persistSession: false,
      }),
    );
    await act(async () => {
      await result.current.connect();
    });
    await waitFor(() => expect(result.current.sessionId).toBe("session-new-local"));

    unmount();

    expect(unlistenMock).toHaveBeenCalledTimes(1);
    expect(detachTerminalMock).not.toHaveBeenCalled();
    expect(closeLocalTerminalSessionMock).not.toHaveBeenCalled();
  });
});

describe("decodeTerminalOutputPayload", () => {
  it("supports base64, legacy byte arrays, and desync notices", () => {
    expect(new TextDecoder().decode(decodeTerminalOutputPayload(btoa("base64"))!)).toBe("base64");
    expect(
      new TextDecoder().decode(
        decodeTerminalOutputPayload({ bytesBase64: btoa("object base64") })!,
      ),
    ).toBe("object base64");
    expect([...decodeTerminalOutputPayload([0, 127, 255])!]).toEqual([0, 127, 255]);
    const directBytes = new Uint8Array([4, 5, 6]);
    expect(decodeTerminalOutputPayload(directBytes)).toBe(directBytes);
    const nestedBytes = new Uint8Array([7, 8, 9]);
    expect(decodeTerminalOutputPayload({ bytes: nestedBytes })).toBe(nestedBytes);
    expect([...decodeTerminalOutputPayload({ bytes: [1, 2, 3] })!]).toEqual([1, 2, 3]);
    expect(decodeTerminalOutputPayload({ desynced: true })).toBeNull();
  });
});
