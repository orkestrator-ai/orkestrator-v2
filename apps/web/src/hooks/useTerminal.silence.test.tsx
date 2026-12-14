/**
 * The silence check after delivered input: a writable PTY can outlive an output
 * stream that stopped delivering without a disconnect. These cases pin when
 * the check reads a snapshot, what may cancel it, and how a proven miss is
 * recovered: through the transport, with the output listener left in place.
 * The transports' own recovery is covered by `web-gateway-terminal.test.ts`
 * (WebSocket input during a refresh) and
 * `web-gateway-terminal-stream-filter.test.ts` (a stalled shared stream).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { listen } from "@/lib/native/events";
import * as realBackend from "@/lib/backend";
import { installControlledTimeout } from "../../../../tests/helpers/controlled-timeout";

type Snapshot = {
  mode?: "delta" | "full";
  output: string;
  revision: number;
  generation: number;
};
type Cursor = { revision: number; generation: number };

const getTerminalSessionMock = mock(async (sessionId: string) => ({
  id: sessionId,
  running: true,
}));
const getTerminalOutputSnapshotMock = mock(
  async (_sessionId: string, _cursor?: Cursor): Promise<Snapshot> => ({
    output: "",
    revision: 0,
    generation: 1,
  }),
);
const getTerminalStateSnapshotMock = mock(
  async (_sessionId: string): Promise<realBackend.TerminalStateSnapshot | null> => null,
);
const acknowledgeTerminalSnapshotMock = mock(async () => undefined);
const writeTerminalMock = mock(async (_sessionId: string, _data: string) => true);
const createTerminalSessionMock = mock(async () => ({ sessionId: "unused", created: true }));
const noop = mock(async () => undefined);

const realBackendSnapshot = { ...realBackend };
mock.module("@/lib/backend", () => ({
  getTerminalSession: getTerminalSessionMock,
  getTerminalOutputSnapshot: getTerminalOutputSnapshotMock,
  getTerminalStateSnapshot: getTerminalStateSnapshotMock,
  acknowledgeTerminalSnapshot: acknowledgeTerminalSnapshotMock,
  rejectTerminalSnapshot: noop,
  createLocalTerminalSession: mock(async () => ({ sessionId: "unused", created: true })),
  createTerminalSession: createTerminalSessionMock,
  startLocalTerminalSession: noop,
  startTerminalSession: noop,
  closeLocalTerminalSession: noop,
  detachTerminal: noop,
  resizeLocalTerminal: noop,
  resizeTerminal: noop,
  writeLocalTerminal: mock(async () => true),
  writeTerminal: writeTerminalMock,
  resumeTerminalInput: mock(async () => true),
  claimTerminalSize: mock(async () => ({ delivered: true, applied: true })),
  releaseTerminalSize: noop,
}));

const listenMock = listen as ReturnType<typeof mock>;
const { useTerminal, TERMINAL_INPUT_SILENCE_MS } = await import("./useTerminal");

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const SESSION = "session-quiet";
const GENERATION = 4;
const decode = (data: Uint8Array) => new TextDecoder().decode(data);

function stateSnapshot(output: string, revision: number) {
  return {
    formatVersion: 1,
    mode: "state",
    output,
    pendingOutput: "",
    generation: GENERATION,
    revision,
    historyId: "history-1",
    incarnation: "incarnation-1",
    cols: 80,
    rows: 24,
    earliestSequence: 0,
    latestSequence: revision,
    historyTruncated: false,
    historyGap: false,
    completed: false,
  } as unknown as realBackend.TerminalStateSnapshot;
}

/** A backend whose output has reached `revision`, `output` being what follows `from`. */
function backendAt(revision: number, output: string, from: number) {
  getTerminalOutputSnapshotMock.mockImplementation(async (_id, cursor) => ({
    mode: "delta",
    output: cursor?.revision === from ? output : "",
    revision,
    generation: GENERATION,
  }));
}

type Applied = Array<{ kind: "replay" | "append" | "live"; text: string }>;

let emitOutput: ((payload: unknown) => void) | null = null;
const recoverTerminalOutputMock = mock((_sessionId: string) => true);
const hadOrkestrator = "orkestrator" in window;
const previousOrkestrator = window.orkestrator;

function mountTerminal(applied: Applied) {
  return renderHookInAppCommandScope(() =>
    useTerminal({
      containerId: "container-1",
      existingSessionId: SESSION,
      persistSession: true,
      replayOutputBuffer: true,
      onReplay: (data, metadata) =>
        void applied.push({ kind: metadata.append ? "append" : "replay", text: decode(data) }),
      onData: (data) => {
        applied.push({ kind: "live", text: decode(data) });
      },
    }),
  );
}

async function connectAt(applied: Applied, revision: number, text = "prompt") {
  getTerminalStateSnapshotMock.mockImplementation(async () => stateSnapshot(text, revision));
  backendAt(revision, "", -1);
  const view = mountTerminal(applied);
  await act(async () => {
    await view.result.current.connect();
  });
  // Only the silence check reads a delta from here on.
  getTerminalStateSnapshotMock.mockImplementation(async () => null);
  getTerminalOutputSnapshotMock.mockClear();
  return view;
}

function frame(text: string, revision: number) {
  return { text, revision, generation: GENERATION };
}

async function emit(payload: unknown) {
  await act(async () => {
    emitOutput!(payload);
  });
}

/** A write whose acknowledgement the test releases. */
function heldWrite() {
  const ack = Promise.withResolvers<boolean>();
  writeTerminalMock.mockImplementationOnce(() => ack.promise);
  return ack;
}

describe("useTerminal silence check after delivered input", () => {
  beforeEach(() => {
    for (const fn of [
      getTerminalSessionMock,
      getTerminalOutputSnapshotMock,
      getTerminalStateSnapshotMock,
      acknowledgeTerminalSnapshotMock,
      writeTerminalMock,
      createTerminalSessionMock,
      recoverTerminalOutputMock,
      listenMock,
    ]) {
      fn.mockClear();
    }
    getTerminalSessionMock.mockImplementation(async (sessionId: string) => ({
      id: sessionId,
      running: true,
    }));
    acknowledgeTerminalSnapshotMock.mockImplementation(async () => undefined);
    writeTerminalMock.mockImplementation(async () => true);
    recoverTerminalOutputMock.mockImplementation(() => true);
    // The app command scope's client asks the window's gateway API.
    window.orkestrator = {
      recoverTerminalOutput: recoverTerminalOutputMock,
    } as unknown as NonNullable<Window["orkestrator"]>;
    emitOutput = null;
    listenMock.mockImplementation(async (event: string, handler: (event: unknown) => void) => {
      if (event === `terminal-output-${SESSION}`) {
        emitOutput = (payload) => handler({ payload });
      }
      return () => undefined;
    });
  });

  afterEach(() => {
    cleanup();
    if (hadOrkestrator) window.orkestrator = previousOrkestrator;
    else delete window.orkestrator;
  });

  it("recovers a proven miss through the transport, keeping the listener and the shell", async () => {
    const applied: Applied = [];
    const view = await connectAt(applied, 1);
    const listens = listenMock.mock.calls.length;
    const original = emitOutput;
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      backendAt(2, "ab", 1);
      await view.result.current.write("a");
      expect(clock.advance()).toBe(1);
      await waitFor(() => expect(recoverTerminalOutputMock).toHaveBeenCalledTimes(1));
      expect(recoverTerminalOutputMock).toHaveBeenCalledWith(SESSION);
      expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1);
      expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith(SESSION, {
        revision: 1,
        generation: GENERATION,
      });
      // No listener was removed or added.
      expect(listenMock.mock.calls.length).toBe(listens);
      expect(emitOutput).toBe(original);

      // The replaced stream announces its reopen, and live output resumes.
      await emit({ desynced: true });
      await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2));
      await view.result.current.write("c");
      await emit(frame("ab", 2));
      await emit(frame("c", 3));
      clock.assertDrained();
      expect(applied).toEqual([
        { kind: "replay", text: "prompt" },
        { kind: "append", text: "ab" },
        { kind: "live", text: "c" },
      ]);
      expect(view.result.current.isConnected).toBe(true);
      expect(view.result.current.sessionId).toBe(SESSION);
      expect(createTerminalSessionMock).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      clock.restore();
    }
  });

  it("output after a delivered write cancels the check without a snapshot read", async () => {
    const applied: Applied = [];
    const view = await connectAt(applied, 1);
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      await view.result.current.write("a");
      expect(clock.pendingCount()).toBe(1);
      await emit(frame("a", 2));
      expect(clock.pendingCount()).toBe(0);
      expect(getTerminalOutputSnapshotMock).not.toHaveBeenCalled();
      expect(recoverTerminalOutputMock).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      clock.restore();
    }
  });

  it("a duplicate frame neither suppresses nor cancels the check", async () => {
    const applied: Applied = [];
    const view = await connectAt(applied, 2, "prompt+a");
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      // Before the acknowledgement...
      const ack = heldWrite();
      const writing = view.result.current.write("c");
      await emit(frame("a", 2));
      ack.resolve(true);
      await writing;
      expect(clock.pendingCount()).toBe(1);
      // ...and after it.
      await emit(frame("a", 2));
      expect(clock.pendingCount()).toBe(1);

      backendAt(3, "c", 2);
      expect(clock.advance()).toBe(1);
      await waitFor(() => expect(recoverTerminalOutputMock).toHaveBeenCalledTimes(1));
      expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1);
      expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith(SESSION, {
        revision: 2,
        generation: GENERATION,
      });
      expect(applied).toEqual([
        { kind: "replay", text: "prompt+a" },
        { kind: "append", text: "c" },
      ]);
      clock.assertDrained();
    } finally {
      view.unmount();
      clock.restore();
    }
  });

  it("an earlier keystroke's echo during the acknowledgement wait does not suppress the check", async () => {
    const applied: Applied = [];
    const view = await connectAt(applied, 1);
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      const ack = heldWrite();
      const writing = view.result.current.write("b");
      await emit(frame("a", 2));
      ack.resolve(true);
      await writing;
      expect(clock.pendingCount()).toBe(1);

      backendAt(3, "b", 2);
      expect(clock.advance()).toBe(1);
      await waitFor(() =>
        expect(applied).toEqual([
          { kind: "replay", text: "prompt" },
          { kind: "live", text: "a" },
          { kind: "append", text: "b" },
        ]),
      );
      expect(recoverTerminalOutputMock).toHaveBeenCalledTimes(1);
      clock.assertDrained();
    } finally {
      view.unmount();
      clock.restore();
    }
  });

  it("gives the last write of a quiet burst its own window", async () => {
    const applied: Applied = [];
    const view = await connectAt(applied, 3);
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      backendAt(3, "", -1);
      await view.result.current.write("a");
      // Delivered just before the first deadline: it shares the pending check.
      await view.result.current.write("\r");
      expect(clock.pendingCount()).toBe(1);
      expect(clock.advance()).toBe(1);
      await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1));
      // Nothing yet, so the Enter gets a trailing check of its own.
      await waitFor(() => expect(clock.pendingCount()).toBe(1));
      expect(recoverTerminalOutputMock).not.toHaveBeenCalled();

      // Its response arrived after the first check, and the stream missed it.
      backendAt(4, "late", 3);
      expect(clock.advance()).toBe(1);
      await waitFor(() =>
        expect(applied).toEqual([
          { kind: "replay", text: "prompt" },
          { kind: "append", text: "late" },
        ]),
      );
      expect(recoverTerminalOutputMock).toHaveBeenCalledTimes(1);
      // With no further writes, nothing is left scheduled.
      await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2));
      clock.assertDrained();
    } finally {
      view.unmount();
      clock.restore();
    }
  });

  it("keeps a quiet shell attached when echo is disabled and cancels a pending check on unmount", async () => {
    const applied: Applied = [];
    const view = await connectAt(applied, 3);
    const original = emitOutput;
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      backendAt(3, "", -1);
      await view.result.current.write("hidden");
      expect(clock.advance()).toBe(1);
      await waitFor(() => expect(acknowledgeTerminalSnapshotMock).toHaveBeenCalledTimes(2));
      expect(emitOutput).toBe(original);
      expect(recoverTerminalOutputMock).not.toHaveBeenCalled();
      expect(applied).toEqual([{ kind: "replay", text: "prompt" }]);
      clock.assertDrained();
      await view.result.current.write("more");
      expect(clock.pendingCount()).toBe(1);
      view.unmount();
      clock.assertDrained();
    } finally {
      clock.restore();
    }
  });

  it("an unmount while the check's snapshot is in flight neither recovers nor leaves a timer", async () => {
    const applied: Applied = [];
    const view = await connectAt(applied, 1);
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      const snapshot = Promise.withResolvers<Snapshot>();
      getTerminalOutputSnapshotMock.mockImplementation(() => snapshot.promise);
      await view.result.current.write("a");
      expect(clock.advance()).toBe(1);
      await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1));
      // A write delivered while the check runs waits for it.
      await view.result.current.write("b");
      expect(clock.pendingCount()).toBe(0);
      view.unmount();
      snapshot.resolve({ mode: "delta", output: "ab", revision: 2, generation: GENERATION });
      await act(async () => {
        await snapshot.promise;
      });
      expect(recoverTerminalOutputMock).not.toHaveBeenCalled();
      expect(applied).toEqual([{ kind: "replay", text: "prompt" }]);
      clock.assertDrained();
    } finally {
      clock.restore();
    }
  });

  it("a write delivered during the check's snapshot gets a trailing check", async () => {
    const applied: Applied = [];
    const view = await connectAt(applied, 1);
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      const snapshot = Promise.withResolvers<Snapshot>();
      getTerminalOutputSnapshotMock.mockImplementationOnce(() => snapshot.promise);
      await view.result.current.write("a");
      expect(clock.advance()).toBe(1);
      await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1));
      await view.result.current.write("b");
      expect(clock.pendingCount()).toBe(0);
      backendAt(1, "", -1);
      snapshot.resolve({ mode: "delta", output: "", revision: 1, generation: GENERATION });
      await waitFor(() => expect(clock.pendingCount()).toBe(1));
      expect(clock.advance()).toBe(1);
      await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(2));
      expect(recoverTerminalOutputMock).not.toHaveBeenCalled();
      await waitFor(() => expect(acknowledgeTerminalSnapshotMock).toHaveBeenCalledTimes(3));
      clock.assertDrained();
    } finally {
      view.unmount();
      clock.restore();
    }
  });

  it("a snapshot failure during the check is reported and replaces nothing", async () => {
    const applied: Applied = [];
    const view = await connectAt(applied, 1);
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      getTerminalOutputSnapshotMock.mockImplementation(async () => {
        throw new Error("snapshot unavailable");
      });
      await view.result.current.write("a");
      expect(clock.advance()).toBe(1);
      await waitFor(() =>
        expect(view.result.current.error).toBe(
          "Failed to synchronize terminal output: snapshot unavailable",
        ),
      );
      expect(recoverTerminalOutputMock).not.toHaveBeenCalled();
      expect(view.result.current.isConnected).toBe(true);
      clock.assertDrained();
    } finally {
      view.unmount();
      clock.restore();
    }
  });

  it("a transport that cannot recover still catches the terminal up from the snapshot", async () => {
    const applied: Applied = [];
    recoverTerminalOutputMock.mockImplementation(() => false);
    const view = await connectAt(applied, 1);
    const listens = listenMock.mock.calls.length;
    const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
    try {
      backendAt(2, "missed", 1);
      await view.result.current.write("a");
      expect(clock.advance()).toBe(1);
      await waitFor(() => expect(recoverTerminalOutputMock).toHaveBeenCalledTimes(1));
      expect(applied).toEqual([
        { kind: "replay", text: "prompt" },
        { kind: "append", text: "missed" },
      ]);
      expect(listenMock.mock.calls.length).toBe(listens);
      expect(view.result.current.isConnected).toBe(true);
      expect(view.result.current.error).toBeNull();
      clock.assertDrained();
    } finally {
      view.unmount();
      clock.restore();
    }
  });
});
