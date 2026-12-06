/**
 * Shell-call line-change badges: which calls open which probe windows, and
 * where the measurement lands.
 *
 * The probe itself (git snapshots and diffs) is covered in
 * `packages/protocol`; here it is a recorder whose `endObservation` answers what the test
 * says, so the wiring can be checked without a repository.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import type { MeasuredWorkspaceChange } from "@orkestrator/protocol/tool-diff";
import { newSessionState } from "./agent-session.js";
import {
  trackCommandChanges,
  useCommandChangeProbeForTests,
  type CommandChangeProbe,
} from "./command-changes.js";
import { workingDirectory } from "./config.js";
import {
  COMMAND_CHANGE_PERSIST_DELAY_MS,
  delayedPersistArmedForTests,
  drainPersistence,
  loadPersistedState,
  persistBarrier,
  reopenPersistenceForTests,
  schedulePersist,
  useCommandChangeTimerForTests,
  usePersistenceFsForTests,
} from "./persistence.js";
import { dispatchPrompt } from "./prompt.js";
import { clientSessionKeys, sessions, type BridgeToolPart, type SessionState } from "./state.js";
import { fakeAgent } from "./testing/fake-agent.js";
import { applyInteractionUpdate } from "./translate.js";

type ProbeCall =
  | { method: "prime"; cwd: string }
  | { method: "begin"; cwd: string; id: string; baseline?: boolean }
  | { method: "note"; cwd: string; id: string }
  | { method: "endObservation"; id: string }
  | { method: "discard"; id: string };

interface RecordingProbe extends CommandChangeProbe {
  calls: ProbeCall[];
  results: Map<string, MeasuredWorkspaceChange>;
}

function recordingProbe(): RecordingProbe {
  const calls: ProbeCall[] = [];
  const results = new Map<string, MeasuredWorkspaceChange>();
  return {
    calls,
    results,
    prime: async (cwd) => void calls.push({ method: "prime", cwd }),
    begin: async (cwd, id, options) =>
      void calls.push({
        method: "begin",
        cwd,
        id,
        baseline: options?.baseline,
      }),
    note: async (cwd, id) => void calls.push({ method: "note", cwd, id }),
    endObservation: async (id) => {
      calls.push({ method: "endObservation", id });
      const change = results.get(id);
      return change
        ? {
            change,
            boundary: { before: "prior-observation", after: "after-terminal" },
            overlap: "none-observed",
            omittedReasons: [],
          }
        : undefined;
    },
    discard: (id) => void calls.push({ method: "discard", id }),
  };
}

const CHANGE: MeasuredWorkspaceChange = {
  additions: 3,
  deletions: 1,
  files: [{ path: "src/a.ts", additions: 3, deletions: 1 }],
};

let probe: RecordingProbe;
let restoreProbe: () => void;

beforeEach(() => {
  probe = recordingProbe();
  restoreProbe = useCommandChangeProbeForTests(probe);
});

afterEach(() => {
  restoreProbe();
});

function shellCall(command: string, workingDirectory?: string) {
  return {
    type: "shell",
    args: { command, ...(workingDirectory ? { workingDirectory } : {}) },
  };
}

function shellResult(command: string) {
  return {
    ...shellCall(command),
    result: {
      status: "success",
      value: {
        exitCode: 0,
        signal: "",
        stdout: "",
        stderr: "",
        executionTime: 1,
      },
    },
  };
}

/** Feed an update to both the transcript and the tracker, as `onDelta` does. */
function feed(
  state: SessionState,
  tracker: ReturnType<typeof trackCommandChanges>,
  update: object,
) {
  tracker.observe(update);
  applyInteractionUpdate(state, update);
}

function toolPart(state: SessionState, callId: string): BridgeToolPart | undefined {
  for (const message of state.messages) {
    for (const part of message.parts) {
      if (part.type === "tool-invocation" && part.toolUseId === callId) return part;
    }
  }
  return undefined;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("shell calls", () => {
  test("primes at turn start, opens a baseline window, and badges the card", async () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    probe.results.set("c1", CHANGE);

    feed(state, tracker, {
      type: "tool-call-started",
      callId: "c1",
      toolCall: shellCall("sed -i x a"),
    });
    feed(state, tracker, {
      type: "tool-call-completed",
      callId: "c1",
      toolCall: shellResult("sed -i x a"),
    });
    const revision = state.revision;
    await settle();

    expect(probe.calls).toEqual([
      { method: "prime", cwd: workingDirectory },
      { method: "begin", cwd: workingDirectory, id: "c1", baseline: true },
      { method: "endObservation", id: "c1" },
    ]);
    expect(toolPart(state, "c1")?.commandChanges).toEqual(CHANGE);
    expect(state.revision).toBe(revision + 1);
  });

  test("runs in the call's own working directory, resolved against the workspace", () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    tracker.observe({
      type: "tool-call-started",
      callId: "rel",
      toolCall: shellCall("ls", "pkg"),
    });
    tracker.observe({
      type: "tool-call-started",
      callId: "abs",
      toolCall: shellCall("ls", "/elsewhere/repo"),
    });

    expect(probe.calls.filter((call) => call.method === "begin")).toEqual([
      {
        method: "begin",
        cwd: path.resolve(workingDirectory, "pkg"),
        id: "rel",
        baseline: true,
      },
      { method: "begin", cwd: "/elsewhere/repo", id: "abs", baseline: true },
    ]);
  });

  test("leaves an untouched worktree without a badge", async () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    probe.results.set("c1", { additions: 0, deletions: 0, files: [] });

    feed(state, tracker, {
      type: "tool-call-started",
      callId: "c1",
      toolCall: shellCall("ls"),
    });
    feed(state, tracker, {
      type: "tool-call-completed",
      callId: "c1",
      toolCall: shellResult("ls"),
    });
    await settle();

    expect(toolPart(state, "c1")).toBeDefined();
    expect(toolPart(state, "c1")?.commandChanges).toBeUndefined();
  });

  test("waits for complete arguments rather than opening on a partial call", () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    tracker.observe({
      type: "partial-tool-call",
      callId: "c1",
      toolCall: shellCall("ls", "/ho"),
    });
    expect(probe.calls.filter((call) => call.method === "begin")).toEqual([]);

    tracker.observe({
      type: "tool-call-started",
      callId: "c1",
      toolCall: shellCall("ls", "/home"),
    });
    tracker.observe({
      type: "tool-call-started",
      callId: "c1",
      toolCall: shellCall("ls", "/home"),
    });
    expect(probe.calls.filter((call) => call.method === "begin")).toEqual([
      { method: "begin", cwd: "/home", id: "c1", baseline: true },
    ]);
  });

  test("measures a call once even when its completion is re-reported", async () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    const completed = { type: "tool-call-completed", callId: "c1", toolCall: shellResult("x") };
    tracker.observe({ type: "tool-call-started", callId: "c1", toolCall: shellCall("x") });
    tracker.observe(completed);
    tracker.observe(completed);
    await settle();

    expect(probe.calls.map((call) => call.method)).toEqual(["prime", "begin", "endObservation"]);
  });

  test("still measures a call whose start was never reported", async () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    probe.results.set("c1", CHANGE);

    feed(state, tracker, {
      type: "tool-call-completed",
      callId: "c1",
      toolCall: shellResult("x"),
    });
    await settle();

    expect(probe.calls.slice(1)).toEqual([
      { method: "begin", cwd: workingDirectory, id: "c1", baseline: true },
      { method: "endObservation", id: "c1" },
    ]);
    expect(toolPart(state, "c1")?.commandChanges).toEqual(CHANGE);
  });

  test("badges a sub-agent's shell card", async () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    probe.results.set("child", CHANGE);
    const nested = (taskUpdate: object) => ({
      type: "tool-call-delta",
      callId: "task-1",
      taskUpdate,
    });

    feed(
      state,
      tracker,
      nested({
        type: "tool-call-started",
        callId: "child",
        toolCall: shellCall("x"),
      }),
    );
    feed(
      state,
      tracker,
      nested({
        type: "tool-call-completed",
        callId: "child",
        toolCall: shellResult("x"),
      }),
    );
    await settle();

    const part = toolPart(state, "child");
    expect(part?.parentTaskUseId).toBe("task-1");
    expect(part?.commandChanges).toEqual(CHANGE);
  });

  test("skips a command that runs in the background", () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    tracker.observe({
      type: "tool-call-started",
      callId: "bg",
      toolCall: {
        type: "shell",
        args: { command: "npm run dev", isBackground: true },
      },
    });
    expect(probe.calls.map((call) => call.method)).toEqual(["prime"]);
  });

  test("does not touch a session closed before the measurement arrived", async () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    probe.results.set("c1", CHANGE);
    feed(state, tracker, {
      type: "tool-call-started",
      callId: "c1",
      toolCall: shellCall("x"),
    });
    state.closed = true;
    feed(state, tracker, {
      type: "tool-call-completed",
      callId: "c1",
      toolCall: shellResult("x"),
    });
    await settle();

    expect(toolPart(state, "c1")?.commandChanges).toBeUndefined();
  });
});

describe("other tools", () => {
  test("notes file edits so the next command's baseline excludes them", async () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    for (const [callId, type] of [
      ["e1", "edit"],
      ["w1", "write"],
      ["d1", "delete"],
    ] as const) {
      tracker.observe({
        type: "tool-call-started",
        callId,
        toolCall: { type, args: { path: "a" } },
      });
      tracker.observe({
        type: "tool-call-completed",
        callId,
        toolCall: { type, args: { path: "a" } },
      });
    }
    await settle();

    expect(probe.calls.slice(1)).toEqual([
      { method: "note", cwd: workingDirectory, id: "e1" },
      { method: "endObservation", id: "e1" },
      { method: "note", cwd: workingDirectory, id: "w1" },
      { method: "endObservation", id: "w1" },
      { method: "note", cwd: workingDirectory, id: "d1" },
      { method: "endObservation", id: "d1" },
    ]);
  });

  test("ignores tools that change nothing", () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    tracker.observe({
      type: "tool-call-started",
      callId: "r1",
      toolCall: { type: "read", args: {} },
    });
    tracker.observe({
      type: "tool-call-completed",
      callId: "r1",
      toolCall: { type: "read", args: {} },
    });
    tracker.observe({
      type: "tool-call-started",
      toolCall: shellCall("no id"),
    });
    tracker.observe(null);
    expect(probe.calls.map((call) => call.method)).toEqual(["prime"]);
  });

  test("closing the turn drops windows whose completion never arrived", () => {
    const state = newSessionState();
    const tracker = trackCommandChanges(state);
    tracker.observe({
      type: "tool-call-started",
      callId: "lost",
      toolCall: shellCall("x"),
    });
    tracker.observe({
      type: "tool-call-started",
      callId: "done",
      toolCall: shellCall("y"),
    });
    tracker.observe({
      type: "tool-call-completed",
      callId: "done",
      toolCall: shellResult("y"),
    });
    tracker.close();

    expect(probe.calls.filter((call) => call.method === "discard")).toEqual([
      { method: "discard", id: "lost" },
    ]);
  });

  test("is inert without a probe", () => {
    restoreProbe();
    restoreProbe = useCommandChangeProbeForTests(null);
    const tracker = trackCommandChanges(newSessionState());
    tracker.observe({
      type: "tool-call-started",
      callId: "c1",
      toolCall: shellCall("x"),
    });
    tracker.close();
    expect(probe.calls).toEqual([]);
  });
});

describe("a dispatched turn", () => {
  test("measures the turn's shell calls and closes what it left open", async () => {
    const state = newSessionState();
    state.status = "running";
    probe.results.set("c1", CHANGE);
    const agent = fakeAgent({
      updates: [
        {
          type: "tool-call-started",
          callId: "c1",
          toolCall: shellCall("sed -i x a"),
        },
        {
          type: "tool-call-completed",
          callId: "c1",
          toolCall: shellResult("sed -i x a"),
        },
        {
          type: "tool-call-started",
          callId: "c2",
          toolCall: shellCall("sleep 100"),
        },
      ],
    });

    const handle = await dispatchPrompt(state, agent, {
      prompt: "go",
      images: [],
    });
    await handle.completion;
    await settle();

    expect(probe.calls[0]).toEqual({ method: "prime", cwd: workingDirectory });
    expect(toolPart(state, "c1")?.commandChanges).toEqual(CHANGE);
    expect(probe.calls).toContainEqual({ method: "discard", id: "c2" });
  });
});

describe("persistence", () => {
  let stateRoot: string;
  const previousStateDir = process.env.CURSOR_BRIDGE_STATE_DIR;

  beforeEach(async () => {
    sessions.clear();
    clientSessionKeys.clear();
    stateRoot = await mkdtemp(path.join(tmpdir(), "cursor-bridge-command-changes-"));
    process.env.CURSOR_BRIDGE_STATE_DIR = stateRoot;
  });

  afterEach(async () => {
    reopenPersistenceForTests();
    sessions.clear();
    clientSessionKeys.clear();
    if (previousStateDir === undefined) delete process.env.CURSOR_BRIDGE_STATE_DIR;
    else process.env.CURSOR_BRIDGE_STATE_DIR = previousStateDir;
    await rm(stateRoot, { recursive: true, force: true });
  });

  /** Count published snapshots: each one ends in exactly one rename. */
  function countPublications(): { count: () => number; restore: () => void } {
    let renames = 0;
    const restore = usePersistenceFsForTests({
      rename: async (from, to) => {
        renames += 1;
        await rename(from, to);
      },
    });
    return { count: () => renames, restore };
  }

  function runShell(
    state: SessionState,
    tracker: ReturnType<typeof trackCommandChanges>,
    id: string,
  ) {
    probe.results.set(id, CHANGE);
    feed(state, tracker, { type: "tool-call-started", callId: id, toolCall: shellCall(id) });
    feed(state, tracker, { type: "tool-call-completed", callId: id, toolCall: shellResult(id) });
  }

  async function readPublishedChanges(): Promise<string> {
    const stateFile = path.join(stateRoot, "state.json");
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const saved = await readFile(stateFile, "utf8").catch(() => "");
      if (saved.includes("commandChanges")) return saved;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("The command changes were never published");
  }

  function controlCommandChangeTimer() {
    const clock = new ManualClock();
    const restore = useCommandChangeTimerForTests((fire) => {
      const timer = clock.setTimeout(fire, COMMAND_CHANGE_PERSIST_DELAY_MS);
      return () => clock.clearTimeout(timer);
    });
    return { clock, restore };
  }

  test("B-12: a burst of commands that change files persists once, after a short delay", async () => {
    const state = newSessionState();
    sessions.set(state.id, state);
    const tracker = trackCommandChanges(state);
    const publications = countPublications();
    try {
      for (let index = 0; index < 8; index += 1) runShell(state, tracker, `c${index}`);
      await settle();
      // Every measurement has landed on its card; none has been written yet.
      for (let index = 0; index < 8; index += 1) {
        expect(toolPart(state, `c${index}`)?.commandChanges).toEqual(CHANGE);
      }
      expect(publications.count()).toBe(0);
      expect(delayedPersistArmedForTests()).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, COMMAND_CHANGE_PERSIST_DELAY_MS + 50));
      const stateFile = path.join(stateRoot, "state.json");
      const deadline = Date.now() + 2_000;
      while (publications.count() < 1) {
        if (Date.now() >= deadline) throw new Error("The delayed write never ran");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      // One write for the whole burst; nothing is left armed to write again.
      await new Promise((resolve) => setTimeout(resolve, COMMAND_CHANGE_PERSIST_DELAY_MS + 50));
      expect(publications.count()).toBe(1);
      const saved = await readFile(stateFile, "utf8");
      for (let index = 0; index < 8; index += 1) expect(saved).toContain(`"c${index}"`);
      expect(delayedPersistArmedForTests()).toBe(false);
    } finally {
      publications.restore();
    }
  });

  test("B-12: any other write covers a pending command change and cancels the delayed one", async () => {
    const state = newSessionState();
    sessions.set(state.id, state);
    const tracker = trackCommandChanges(state);
    const publications = countPublications();
    try {
      runShell(state, tracker, "c1");
      await settle();
      expect(delayedPersistArmedForTests()).toBe(true);
      // Other triggers are unchanged: they write at once, without the delay.
      schedulePersist();
      await persistBarrier();
      expect(publications.count()).toBe(1);
      expect(delayedPersistArmedForTests()).toBe(false);
      expect(await readFile(path.join(stateRoot, "state.json"), "utf8")).toContain(
        "commandChanges",
      );
      await new Promise((resolve) => setTimeout(resolve, COMMAND_CHANGE_PERSIST_DELAY_MS + 50));
      expect(publications.count()).toBe(1);
    } finally {
      publications.restore();
    }
  });

  test("B-12: a staggered burst writes once, 250 ms after its last completion", async () => {
    const timer = controlCommandChangeTimer();
    const state = newSessionState();
    sessions.set(state.id, state);
    const tracker = trackCommandChanges(state);
    const publications = countPublications();
    try {
      runShell(state, tracker, "c1");
      await settle();
      timer.clock.advance(240);
      runShell(state, tracker, "c2");
      await settle();
      timer.clock.advance(20);
      runShell(state, tracker, "c3");
      await settle();
      timer.clock.advance(COMMAND_CHANGE_PERSIST_DELAY_MS - 1);
      await settle();
      expect(publications.count()).toBe(0);
      expect(delayedPersistArmedForTests()).toBe(true);

      timer.clock.advance(1);
      const saved = await readPublishedChanges();
      for (const id of ["c1", "c2", "c3"]) expect(saved).toContain(`"${id}"`);
      expect(publications.count()).toBe(1);
      expect(delayedPersistArmedForTests()).toBe(false);
      await drainPersistence();
    } finally {
      timer.restore();
      publications.restore();
    }
  });

  test("B-12: a failed immediate publication leaves a delayed attempt pending", async () => {
    const timer = controlCommandChangeTimer();
    const state = newSessionState();
    sessions.set(state.id, state);
    const tracker = trackCommandChanges(state);
    let attempts = 0;
    const restore = usePersistenceFsForTests({
      rename: async (from, to) => {
        attempts += 1;
        if (attempts === 1) throw new Error("simulated rename failure");
        await rename(from, to);
      },
    });
    try {
      runShell(state, tracker, "c1");
      await settle();
      expect(delayedPersistArmedForTests()).toBe(true);
      await expect(persistBarrier()).rejects.toThrow();
      expect(attempts).toBe(1);
      expect(delayedPersistArmedForTests()).toBe(true);

      timer.clock.advance(COMMAND_CHANGE_PERSIST_DELAY_MS);
      expect(await readPublishedChanges()).toContain('"c1"');
      expect(attempts).toBe(2);
      expect(delayedPersistArmedForTests()).toBe(false);
      await drainPersistence();
    } finally {
      timer.restore();
      restore();
    }
  });

  test.each([false, true])(
    "B-12: re-arms a queued command write and promotes it for a mandatory barrier (%s)",
    async (requireBarrier) => {
      const timer = controlCommandChangeTimer();
      const state = newSessionState();
      sessions.set(state.id, state);
      const tracker = trackCommandChanges(state);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const promoted = Promise.withResolvers<void>();
      const publish = Promise.withResolvers<void>();
      let attempts = 0;
      const restore = usePersistenceFsForTests({
        rename: async (from, to) => {
          attempts += 1;
          if (attempts === 1) {
            started.resolve();
            await release.promise;
          } else if (attempts === 2 && requireBarrier) {
            promoted.resolve();
            await publish.promise;
          }
          await rename(from, to);
        },
      });
      const immediate = persistBarrier();
      try {
        await started.promise;
        runShell(state, tracker, "c1");
        await settle();
        timer.clock.advance(COMMAND_CHANGE_PERSIST_DELAY_MS);
        runShell(state, tracker, "c2");
        await settle();

        const barrier = requireBarrier ? persistBarrier() : undefined;
        release.resolve();
        await immediate;
        if (barrier) {
          let barrierSettled = false;
          const completion = barrier.then(() => {
            barrierSettled = true;
            return "resolved";
          });
          expect(await Promise.race([completion, promoted.promise.then(() => "writing")])).toBe(
            "writing",
          );
          await settle();
          expect(barrierSettled).toBe(false);
          publish.resolve();
          await completion;
          const published = await readFile(path.join(stateRoot, "state.json"), "utf8");
          expect(published).toContain('"c1"');
          expect(published).toContain('"c2"');
          expect(attempts).toBe(2);
          expect(delayedPersistArmedForTests()).toBe(false);
          timer.clock.advance(COMMAND_CHANGE_PERSIST_DELAY_MS);
          await settle();
          expect(attempts).toBe(2);
          return;
        }
        await settle();
        expect(attempts).toBe(1);
        expect(delayedPersistArmedForTests()).toBe(true);

        timer.clock.advance(COMMAND_CHANGE_PERSIST_DELAY_MS);
        expect(await readPublishedChanges()).toContain('"c2"');
        expect(attempts).toBe(2);
      } finally {
        release.resolve();
        publish.resolve();
        await drainPersistence();
        timer.restore();
        restore();
      }
    },
  );

  test("B-12: shutdown drains a pending command change and disarms the delay", async () => {
    const state = newSessionState();
    sessions.set(state.id, state);
    const tracker = trackCommandChanges(state);
    runShell(state, tracker, "c1");
    await settle();
    expect(delayedPersistArmedForTests()).toBe(true);
    await drainPersistence();
    expect(delayedPersistArmedForTests()).toBe(false);
    expect(await readFile(path.join(stateRoot, "state.json"), "utf8")).toContain("commandChanges");
  });

  test("a measured badge is saved and survives a bridge restart", async () => {
    const state = newSessionState();
    sessions.set(state.id, state);
    const tracker = trackCommandChanges(state);
    probe.results.set("c1", CHANGE);
    feed(state, tracker, {
      type: "tool-call-started",
      callId: "c1",
      toolCall: shellCall("x"),
    });
    feed(state, tracker, {
      type: "tool-call-completed",
      callId: "c1",
      toolCall: shellResult("x"),
    });
    await settle();

    // The measurement schedules its own write: nothing else in this test does,
    // so the badge reaching disk before any drain is that write.
    const stateFile = path.join(stateRoot, "state.json");
    const deadline = Date.now() + 2_000;
    while (!(await readFile(stateFile, "utf8").catch(() => "")).includes("commandChanges")) {
      if (Date.now() >= deadline) throw new Error("The measured badge was never saved");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await drainPersistence();
    sessions.clear();
    await loadPersistedState();

    const restored = sessions.get(state.id);
    expect(restored && toolPart(restored, "c1")?.commandChanges).toEqual(CHANGE);
  });
});
