/**
 * Re-attaching a terminal after an environment switch (ui-performance 3001,
 * NV-1 step 2): the xterm buffer survives the unmount, and its stream cursor
 * survives with it in a `TerminalResumeSlot`, so the next attachment asks
 * only for the output it missed. These cases pin what may and may not be
 * resumed; `useTerminal.test.tsx` covers attachment in general.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { listen } from "@/lib/native/events";
import * as realBackend from "@/lib/backend";
import { createTerminalResumeSlot, type TerminalResumeSlot } from "@/lib/terminal-resume-cursor";

type Snapshot = {
  mode?: "delta" | "full";
  reason?: "expired" | "generation-changed";
  output: string;
  revision: number;
  generation: number;
  truncated?: boolean;
};

const getTerminalSessionMock = mock(async (sessionId: string) => ({
  id: sessionId,
  running: true,
}));
const getTerminalOutputSnapshotMock = mock(
  async (
    _sessionId: string,
    _cursor?: { revision: number; generation: number },
  ): Promise<Snapshot> => ({ output: "", revision: 0, generation: 1 }),
);
const getTerminalStateSnapshotMock = mock(
  async (_sessionId: string): Promise<realBackend.TerminalStateSnapshot | null> => null,
);
const acknowledgeTerminalSnapshotMock = mock(async () => undefined);
const noop = mock(async () => undefined);

const realBackendSnapshot = { ...realBackend };
mock.module("@/lib/backend", () => ({
  getTerminalSession: getTerminalSessionMock,
  getTerminalOutputSnapshot: getTerminalOutputSnapshotMock,
  getTerminalStateSnapshot: getTerminalStateSnapshotMock,
  acknowledgeTerminalSnapshot: acknowledgeTerminalSnapshotMock,
  rejectTerminalSnapshot: noop,
  createLocalTerminalSession: mock(async () => ({ sessionId: "unused", created: true })),
  createTerminalSession: mock(async () => ({ sessionId: "unused", created: true })),
  startLocalTerminalSession: noop,
  startTerminalSession: noop,
  closeLocalTerminalSession: noop,
  detachTerminal: noop,
  resizeLocalTerminal: noop,
  resizeTerminal: noop,
  writeLocalTerminal: mock(async () => true),
  writeTerminal: mock(async () => true),
  resumeTerminalInput: mock(async () => true),
  claimTerminalSize: mock(async () => ({ delivered: true, applied: true })),
  releaseTerminalSize: noop,
}));

const listenMock = listen as ReturnType<typeof mock>;
const { useTerminal } = await import("./useTerminal");

afterAll(() => {
  mock.module("@/lib/backend", () => realBackendSnapshot);
});

const SESSION = "session-old";
const decode = (data: Uint8Array) => new TextDecoder().decode(data);

function stateSnapshot(output: string, revision: number, generation: number) {
  return {
    formatVersion: 1,
    mode: "state",
    output,
    pendingOutput: "",
    generation,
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

/** Everything the buffer was given, in order: replays and live frames alike. */
type Applied = Array<{ kind: "replay" | "append" | "live"; text: string }>;

let emitOutput: ((payload: unknown) => void) | null = null;

function mountTerminal(
  slot: TerminalResumeSlot | undefined,
  applied: Applied,
  onData?: (data: Uint8Array) => unknown,
) {
  const rendered = renderHookInAppCommandScope(() =>
    useTerminal({
      containerId: "container-1",
      existingSessionId: SESSION,
      persistSession: true,
      replayOutputBuffer: true,
      resumeSlot: slot,
      onReplay: (data, metadata) =>
        void applied.push({ kind: metadata.append ? "append" : "replay", text: decode(data) }),
      onData:
        onData ??
        ((data) => {
          applied.push({ kind: "live", text: decode(data) });
        }),
    }),
  );
  return rendered;
}

async function connect(rendered: ReturnType<typeof mountTerminal>) {
  await act(async () => {
    await rendered.result.current.connect();
  });
}

describe("useTerminal re-attach with a kept stream cursor", () => {
  beforeEach(() => {
    for (const fn of [
      getTerminalSessionMock,
      getTerminalOutputSnapshotMock,
      getTerminalStateSnapshotMock,
      acknowledgeTerminalSnapshotMock,
      listenMock,
    ]) {
      fn.mockClear();
    }
    getTerminalSessionMock.mockImplementation(async (sessionId: string) => ({
      id: sessionId,
      running: true,
    }));
    getTerminalStateSnapshotMock.mockImplementation(async () => null);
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
  });

  it("applies only the missed output when the kept cursor is current", async () => {
    const slot = createTerminalResumeSlot();
    slot.cursor = { sessionId: SESSION, generation: 4, revision: 7 };
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      mode: "delta",
      output: "missed while hidden",
      revision: 9,
      generation: 4,
    }));
    const applied: Applied = [];

    await connect(mountTerminal(slot, applied));

    await waitFor(() => expect(applied).toHaveLength(1));
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1);
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith(SESSION, {
      revision: 7,
      generation: 4,
    });
    // No state snapshot: nothing resets the screen.
    expect(getTerminalStateSnapshotMock).not.toHaveBeenCalled();
    expect(applied).toEqual([{ kind: "append", text: "missed while hidden" }]);
    expect(slot.cursor).toEqual({ sessionId: SESSION, generation: 4, revision: 9 });
  });

  it("takes the full snapshot, as before, when the backend says the cursor expired", async () => {
    const slot = createTerminalResumeSlot();
    slot.cursor = { sessionId: SESSION, generation: 4, revision: 7 };
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      mode: "full",
      reason: "expired",
      output: "raw ring",
      revision: 40,
      generation: 4,
    }));
    getTerminalStateSnapshotMock.mockImplementation(async () =>
      stateSnapshot("authoritative screen", 40, 4),
    );
    const applied: Applied = [];

    await connect(mountTerminal(slot, applied));

    await waitFor(() => expect(applied).toHaveLength(1));
    expect(getTerminalStateSnapshotMock).toHaveBeenCalledTimes(1);
    expect(applied).toEqual([{ kind: "replay", text: "authoritative screen" }]);
    expect(slot.cursor).toEqual({ sessionId: SESSION, generation: 4, revision: 40 });
  });

  it("takes the full snapshot when the output generation changed", async () => {
    const slot = createTerminalResumeSlot();
    slot.cursor = { sessionId: SESSION, generation: 4, revision: 7 };
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      mode: "full",
      reason: "generation-changed",
      output: "",
      revision: 2,
      generation: 5,
    }));
    getTerminalStateSnapshotMock.mockImplementation(async () => stateSnapshot("restarted", 2, 5));
    const applied: Applied = [];

    await connect(mountTerminal(slot, applied));

    await waitFor(() => expect(applied).toHaveLength(1));
    expect(applied).toEqual([{ kind: "replay", text: "restarted" }]);
    expect(slot.cursor).toEqual({ sessionId: SESSION, generation: 5, revision: 2 });
  });

  it("does not resume from a cursor kept for another session", async () => {
    const slot = createTerminalResumeSlot();
    slot.cursor = { sessionId: "another-session", generation: 4, revision: 7 };
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      output: "whole buffer",
      revision: 3,
      generation: 1,
    }));
    const applied: Applied = [];

    await connect(mountTerminal(slot, applied));

    await waitFor(() => expect(applied).toHaveLength(1));
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith(SESSION);
    expect(applied).toEqual([{ kind: "replay", text: "whole buffer" }]);
  });

  it("shows output produced while unmounted once, in order, after the switch back", async () => {
    const slot = createTerminalResumeSlot();
    const applied: Applied = [];
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      output: "abc",
      revision: 3,
      generation: 1,
    }));

    const first = mountTerminal(slot, applied);
    await connect(first);
    await waitFor(() => expect(applied).toHaveLength(1));
    act(() => {
      emitOutput!({ text: "d", revision: 4, generation: 1 });
    });
    await waitFor(() => expect(slot.cursor?.revision).toBe(4));
    first.unmount();

    // Revisions 5 and 6 were produced while hidden; 7 arrives live during the
    // re-attach, and 5 and 6 are also delivered live (a replaying stream).
    let releaseDelta: () => void = () => undefined;
    getTerminalOutputSnapshotMock.mockImplementation(
      () =>
        new Promise<Snapshot>((resolve) => {
          releaseDelta = () => resolve({ mode: "delta", output: "ef", revision: 6, generation: 1 });
        }),
    );
    const second = mountTerminal(slot, applied);
    // connect() settles only once the reconciliation has, so hold it open.
    const connecting = act(async () => {
      await second.result.current.connect();
    });
    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1));
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith(SESSION, {
      revision: 4,
      generation: 1,
    });
    act(() => {
      emitOutput!({ text: "e", revision: 5, generation: 1 });
      emitOutput!({ text: "f", revision: 6, generation: 1 });
      emitOutput!({ text: "g", revision: 7, generation: 1 });
    });
    releaseDelta();
    await connecting;

    await waitFor(() => expect(slot.cursor?.revision).toBe(7));
    expect(applied).toEqual([
      { kind: "replay", text: "abc" },
      { kind: "live", text: "d" },
      { kind: "append", text: "ef" },
      { kind: "live", text: "g" },
    ]);
    expect(getTerminalStateSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it("waits for writes the previous attachment started before reading the cursor", async () => {
    const slot = createTerminalResumeSlot();
    const applied: Applied = [];
    let finishParse: () => void = () => undefined;
    const slowParse = (data: Uint8Array) => {
      applied.push({ kind: "live", text: decode(data) });
      return new Promise<void>((resolve) => {
        finishParse = resolve;
      });
    };
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      output: "abc",
      revision: 3,
      generation: 1,
    }));
    const first = mountTerminal(slot, applied, slowParse);
    await connect(first);
    await waitFor(() => expect(slot.cursor?.revision).toBe(3));
    act(() => {
      emitOutput!({ text: "d", revision: 4, generation: 1 });
    });
    first.unmount();
    expect(slot.cursor?.revision).toBe(3);

    getTerminalOutputSnapshotMock.mockClear();
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      mode: "delta",
      output: "e",
      revision: 5,
      generation: 1,
    }));
    const second = mountTerminal(slot, applied);
    const connecting = act(async () => {
      await second.result.current.connect();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getTerminalOutputSnapshotMock).not.toHaveBeenCalled();

    // The frame reaches the buffer after the unmount; the cursor follows it.
    finishParse();
    await connecting;
    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1));
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith(SESSION, {
      revision: 4,
      generation: 1,
    });
    await waitFor(() => expect(slot.cursor?.revision).toBe(5));
  });

  it("keeps no cursor while a replay that was interrupted may have half-written the buffer", async () => {
    const slot = createTerminalResumeSlot();
    slot.cursor = { sessionId: SESSION, generation: 1, revision: 3 };
    let resolveSnapshot: (snapshot: Snapshot) => void = () => undefined;
    getTerminalOutputSnapshotMock.mockImplementation(
      () =>
        new Promise<Snapshot>((resolve) => {
          resolveSnapshot = resolve;
        }),
    );
    const applied: Applied = [];
    const first = mountTerminal(slot, applied);
    void first.result.current.connect();
    await waitFor(() => expect(getTerminalOutputSnapshotMock).toHaveBeenCalledTimes(1));
    expect(slot.cursor).toBeNull();
    first.unmount();
    resolveSnapshot({ mode: "delta", output: "late", revision: 5, generation: 1 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(slot.cursor).toBeNull();

    getTerminalOutputSnapshotMock.mockClear();
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      output: "whole buffer",
      revision: 5,
      generation: 1,
    }));
    await connect(mountTerminal(slot, applied));
    await waitFor(() => expect(applied.at(-1)).toEqual({ kind: "replay", text: "whole buffer" }));
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith(SESSION);
  });

  it("drops the cursor when a parser write fails", async () => {
    const slot = createTerminalResumeSlot();
    const applied: Applied = [];
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      output: "abc",
      revision: 3,
      generation: 1,
    }));
    const rendered = mountTerminal(slot, applied, () => Promise.reject(new Error("parser")));
    await connect(rendered);
    await waitFor(() => expect(slot.cursor?.revision).toBe(3));
    act(() => {
      emitOutput!({ text: "d", revision: 4, generation: 1 });
    });
    // The failure starts a recovery snapshot; until it lands nothing is kept.
    await waitFor(() => expect(getTerminalOutputSnapshotMock.mock.calls.length).toBeGreaterThan(1));
    expect(slot.cursor === null || slot.cursor.revision !== 4).toBe(true);
  });

  it("works without a slot, taking the full snapshot on every attach", async () => {
    const applied: Applied = [];
    getTerminalOutputSnapshotMock.mockImplementation(async () => ({
      output: "whole buffer",
      revision: 3,
      generation: 1,
    }));
    await connect(mountTerminal(undefined, applied));
    await waitFor(() => expect(applied).toEqual([{ kind: "replay", text: "whole buffer" }]));
    expect(getTerminalOutputSnapshotMock).toHaveBeenCalledWith(SESSION);
  });
});
