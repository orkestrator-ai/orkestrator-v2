import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { registrarFrom } from "../commands/registry-contracts.js";
import { registerTmuxBackendCommands } from "./commands.js";
import type { CommandContext } from "../commands/context.js";
import { TmuxBackend } from "./backend.js";
import { TmuxHookSignalManager, type TmuxHookDoorbell } from "./hook-signal.js";
import {
  TMUX_HOOK_DOORBELL_COMMAND,
  TMUX_LIFECYCLE_HOOK_INDEX,
  hookScript,
  tmuxLifecycleRingArgs,
  workspaceHookPaths,
} from "./hooks.js";
import { TmuxSession, TmuxSessionManager } from "./session-manager.js";
import {
  TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS,
  TMUX_IDLE_POLL_INTERVAL_MS,
  TMUX_IDLE_AFTER_QUIET_TICKS,
  TMUX_SIGNALLED_IDLE_INTERVAL_MS,
  type PollSnapshotExtras,
  type TmuxPollSnapshot,
} from "./shared.js";

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((r) => setImmediate(r));
};

/**
 * A container tab's poll loop driven tick by tick, with a stub doorbell and a
 * stubbed snapshot, so every wait the loop asks for and every exec it issues
 * outside the snapshot is visible.
 */
function harness(
  options: { confirmed?: boolean; lifecycleHook?: boolean; backend?: TmuxBackend } = {},
) {
  let now = 1_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const waits: Array<{ intervalMs: number; resolve: () => void }> = [];
  const backend = options.backend ?? TmuxBackend.container("c".repeat(64));
  const sessions = new TmuxSessionManager();
  const session = new TmuxSession(
    "env",
    "tab",
    backend,
    "/tmp/ork-doorbell",
    "resumed-id",
    undefined,
    {
      pollTick: (intervalMs) => new Promise<void>((resolve) => waits.push({ intervalMs, resolve })),
    },
  );
  sessions.insert("env", "tab", session);
  let rings = 0;
  let confirmed = options.confirmed ?? true;
  let ringListener: (() => void) | undefined;
  const missed = mock(() => {
    confirmed = false;
  });
  const released = mock(() => undefined);
  const doorbell: TmuxHookDoorbell = {
    rings: () => rings,
    confirmed: () => confirmed,
    missed,
    release: released,
  };
  const snapshots: Array<PollSnapshotExtras & { at: number }> = [];
  let next: Partial<TmuxPollSnapshot> = {};
  let alive = true;
  const snapshot = spyOn(backend, "pollSnapshot").mockImplementation(
    async (_paths, _transcript, extras = {}) => {
      snapshots.push({ ...extras, at: now });
      const answer: TmuxPollSnapshot = {
        pending: [],
        timeouts: [],
        transcriptSize: 0,
        ...(extras.candidatePath ? { candidateSize: null } : {}),
        ...(extras.tmux?.liveness ? { alive } : {}),
        ...(extras.tmux?.pane ? { pane: "> \n" } : {}),
        ...next,
      };
      next = {};
      return answer;
    },
  );
  const exec = spyOn(backend, "exec").mockImplementation(async (args: string[]) => ({
    status: args.includes("set-hook") ? (options.lifecycleHook === false ? 1 : 0) : alive ? 0 : 1,
    stdout: "",
    stderr: alive || args.includes("set-hook") ? "" : "can't find session: ork-tab",
  }));
  /** Execs other than the one-off session-closed ring the loop arms at start. */
  const loopExecs = () => exec.mock.calls.filter(([args]) => !args.includes("set-hook"));
  spyOn(backend, "removeDir").mockResolvedValue(undefined);
  spyOn(backend, "removeFile").mockResolvedValue(undefined);
  if (backend.kind === "local") {
    // Hook removal would touch the real disk, which `settle` does not wait for.
    spyOn(backend, "readFile").mockResolvedValue(undefined);
    spyOn(backend, "tryRemoveFile").mockResolvedValue(true);
    spyOn(backend, "tryRemoveDir").mockResolvedValue(true);
  }
  spyOn(session, "discoverTranscriptPath").mockResolvedValue(undefined);
  const emitted: Array<Record<string, unknown>> = [];
  const context = {
    emit: (_event: string, payload: Record<string, unknown>) => emitted.push(payload),
    storage: {},
    runtime: {
      tmux: {
        sessions,
        persistEnvironmentActivity: async () => undefined,
        hookSignals: {
          attach: (_id: string, _context: unknown, onRing: () => void) => {
            ringListener = onRing;
            return doorbell;
          },
        },
      },
    },
  } as unknown as CommandContext;

  /**
   * Lets the loop's current wait end by its timer, at its own due time. Only
   * the newest wait is live: a woken wait leaves its timer behind.
   */
  const elapse = async () => {
    const wait = waits.pop();
    waits.length = 0;
    if (!wait) throw new Error("the loop is not waiting");
    now += wait.intervalMs;
    wait.resolve();
    await settle();
    return wait.intervalMs;
  };
  const ringNow = () => {
    rings += 1;
    ringListener?.();
  };
  return {
    session,
    sessions,
    snapshots,
    emitted,
    exec,
    snapshot,
    loopExecs,
    missed,
    released,
    waits,
    context,
    advance: (ms: number) => {
      now += ms;
    },
    setNext: (value: Partial<TmuxPollSnapshot>) => {
      next = value;
    },
    setAlive: (value: boolean) => {
      alive = value;
    },
    ringNow,
    ring: async () => {
      ringNow();
      await settle();
    },
    elapse,
    start: async () => {
      (session as unknown as { spawnPollLoop(context: CommandContext): void }).spawnPollLoop(
        context,
      );
      await settle();
    },
    /** Runs the fast ticks after start until the loop is idle. */
    reachIdle: async () => {
      for (let tick = 0; tick < TMUX_IDLE_AFTER_QUIET_TICKS; tick += 1) await elapse();
    },
    /** The next snapshot finds the transcript named after the session, which binds it. */
    bindTranscript: async () => {
      next = { candidateSize: 0 };
      await elapse();
    },
    now: () => now,
    restore: () => {
      (session as unknown as { stopRequested: boolean }).stopRequested = true;
      for (const wait of waits.splice(0)) wait.resolve();
      clock.mockRestore();
      snapshot.mockRestore();
      exec.mockRestore();
    },
  };
}

let active: ReturnType<typeof harness> | undefined;
afterEach(async () => {
  active?.restore();
  await settle();
  active = undefined;
});

describe("tmux poll loop with a hook doorbell", () => {
  test("an idle tab sleeps to the safety read, and that read carries liveness and the pane", async () => {
    const h = (active = harness());
    await h.start();
    await h.reachIdle();
    expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_SIGNALLED_IDLE_INTERVAL_MS);
    const before = h.snapshots.length;
    await h.elapse();
    expect(h.snapshots).toHaveLength(before + 1);
    expect(h.snapshots.at(-1)?.tmux).toMatchObject({ liveness: true, pane: true });
    // Nothing else is exec'd: liveness and the pane rode in the snapshot.
    expect(h.loopExecs()).toHaveLength(0);
    expect(h.session.recentLiveness(1_000)).toBe(true);
  });

  test("a ring reads at once, but never sooner than the fast cadence after the last read", async () => {
    const h = (active = harness());
    await h.start();
    await h.reachIdle();
    await h.elapse(); // a safety read just ran
    const reads = h.snapshots.length;
    await h.ring();
    // Woken, then held for the rest of the minimum gap.
    expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_IDLE_POLL_INTERVAL_MS);
    await h.elapse();
    expect(h.snapshots).toHaveLength(reads + 1);

    // A ring long after the last read is served with no extra wait.
    expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_SIGNALLED_IDLE_INTERVAL_MS);
    h.advance(1_000);
    await h.ring();
    expect(h.snapshots).toHaveLength(reads + 2);
  });

  test("a hook file no ring announced demotes the doorbell", async () => {
    const h = (active = harness());
    await h.start();
    await h.reachIdle();
    h.setNext({ pending: ["PostToolUse-1-2.json"] });
    await h.elapse(); // safety read finds it, unannounced
    expect(h.missed).not.toHaveBeenCalled();
    await h.elapse(); // still no ring a read later
    expect(h.missed).toHaveBeenCalledTimes(1);
  });

  test("a late ring for a hook the safety read already saw is not a miss", async () => {
    const h = (active = harness());
    await h.start();
    await h.reachIdle();
    h.setNext({ pending: ["PostToolUse-1-2.json"] });
    await h.elapse();
    await h.ring();
    await h.elapse();
    expect(h.missed).not.toHaveBeenCalled();
  });

  test("without a confirmed doorbell an idle tab keeps the one-second poll in one exec", async () => {
    const h = (active = harness({ confirmed: false }));
    await h.start();
    await h.reachIdle();
    expect(h.waits.at(-1)?.intervalMs).toBe(1_000);
    for (let tick = 0; tick < 6; tick += 1) await h.elapse();
    expect(h.loopExecs()).toHaveLength(0);
    // Liveness every second idle tick, folded into that tick's snapshot.
    expect(h.snapshots.slice(-6).filter((s) => s.tmux?.liveness)).toHaveLength(3);
  });

  test("a stopped container makes every tab in it check liveness now and retire", async () => {
    const h = (active = harness());
    await h.start();
    await h.reachIdle();
    h.setAlive(false);
    expect(h.sessions.containerEnded("c".repeat(12))).toBe(1);
    await settle();
    await h.elapse(); // the minimum gap after the wake
    expect(h.snapshots.at(-1)?.tmux?.liveness).toBe(true);
    expect(h.emitted.some((payload) => payload.kind === "stopped")).toBe(true);
    expect(h.sessions.get("env", "tab")).toBeUndefined();
    expect(h.released).toHaveBeenCalledTimes(1);
  });

  test("a snapshot binds the transcript named after the session as soon as it exists", async () => {
    const h = (active = harness());
    await h.start();
    await h.elapse();
    expect(h.snapshots[0]?.candidatePath).toBe(h.session.expectedTranscriptPath());
    h.setNext({ candidateSize: 0 });
    await h.elapse();
    await h.elapse();
    expect(h.snapshots.at(-1)?.candidatePath).toBeUndefined();
    expect(h.session.status(true).transcript_path).toBe(h.session.expectedTranscriptPath());
  });
});

describe("tmux poll loop with the session-closed ring (efficiency plan 3003, L-2)", () => {
  test("a bound idle tab sleeps to the 30 s safety read once the ring is armed", async () => {
    const h = (active = harness());
    await h.start();
    const ringArms = () => h.exec.mock.calls.filter(([args]) => args.includes("set-hook"));
    // Nothing is armed until the tab is idle with a confirmed doorbell.
    expect(ringArms()).toHaveLength(0);
    await h.bindTranscript();
    await h.reachIdle();
    expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS);
    // Armed once, on the first signalled tick.
    expect(ringArms()).toEqual([[tmuxLifecycleRingArgs("tmux"), undefined, 10_000]]);
    await h.elapse();
    expect(h.snapshots.at(-1)?.tmux).toMatchObject({ liveness: true, pane: true });
    expect(h.loopExecs()).toHaveLength(0);
  });

  test("a second tab demoting the shared manager withdraws the sleeping tab's lease", async () => {
    const h = (active = harness());
    let ring = () => {};
    const manager = new TmuxHookSignalManager({
      nowMs: h.now,
      installer: {
        support: async () => "supported",
        install: async () => ring(),
      },
    });
    Object.assign(h.context.runtime.tmux, { hookSignals: manager });
    Object.assign(h.context, {
      agentTools: {
        issueTmuxHookSignal: (listener: () => void) => {
          ring = listener;
          return { url: "http://localhost/signal", token: "test", revoke: () => {} };
        },
      },
    });
    const peer = manager.attach("c".repeat(64), h.context, () => {});
    try {
      await h.start();
      await h.bindTranscript();
      await h.reachIdle();
      expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS);
      h.advance(5_000);
      expect(h.session.recentLiveness(3_000)).toBe(true);
      peer.missed();
      expect(h.session.recentLiveness(3_000)).toBeUndefined();
      await settle();
      expect(h.snapshots.at(-1)?.tmux?.liveness).toBe(true);
      expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_IDLE_POLL_INTERVAL_MS);
    } finally {
      peer.release();
      manager.shutdownAll();
    }
  });

  test("repeated rings leave direct status, startup and interactive attachment usable", async () => {
    const h = (active = harness());
    h.exec.mockImplementation(async (args) => {
      if (args.includes("has-session")) h.session.wakePollLoop({ liveness: true });
      return { status: 0, stdout: "> \n", stderr: "" };
    });
    const handlers = new Map<
      string,
      (args: Record<string, unknown>, context: unknown) => unknown
    >();
    registerTmuxBackendCommands(
      registrarFrom((name, handler) => {
        handlers.set(name, handler as (args: Record<string, unknown>, context: unknown) => unknown);
      }),
    );
    const ids = { tabId: "tab", environmentId: "env" };
    const context = {
      runtime: {
        environments: { fence: { assertNotMoving: () => {}, beginAgentWork: () => () => {} } },
        tmux: { sessions: h.sessions, interactiveTerminals: { create: () => "attached" } },
      },
      storage: { getEnvironment: async () => ({ environmentType: "local" }) },
    };
    expect(await handlers.get("claude_tmux_status")!(ids, context)).toMatchObject({
      running: true,
    });
    expect(h.loopExecs()).toHaveLength(2);
    expect(h.session.recentLiveness(3_000)).toBeUndefined();
    await (
      h.session as unknown as { waitForTuiInputReady(): Promise<void> }
    ).waitForTuiInputReady();
    expect(
      await handlers.get("claude_tmux_create_interactive_terminal")!(
        { ...ids, cols: 80, rows: 25 },
        context,
      ),
    ).toBe("attached");
  });

  test("a close during hook installation is observed by the first hooked snapshot", async () => {
    const h = (active = harness());
    await h.start();
    await h.bindTranscript();
    const exec = h.exec.getMockImplementation()!;
    h.exec.mockImplementation(async (...args) => {
      // Another session keeps this server alive, so installing the hook succeeds.
      if (args[0].includes("set-hook")) h.setAlive(false);
      return exec(...args);
    });
    await h.reachIdle();
    expect(h.emitted.some((payload) => payload.kind === "stopped")).toBe(true);
    expect(
      h.waits.some(({ intervalMs }) => intervalMs === TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS),
    ).toBe(false);
  });

  for (const wake of ["ring", "container end"] as const) {
    test(`a ${wake} withdraws a young answer and fences an in-flight snapshot`, async () => {
      const h = (active = harness());
      await h.start();
      await h.bindTranscript();
      await h.reachIdle();
      expect(h.session.recentLiveness(3_000)).toBe(true);
      const snapshot = h.snapshot.getMockImplementation()!;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.snapshot.mockImplementationOnce(async (...args) => {
        const stale = await snapshot(...args);
        await gate;
        return stale;
      });
      // Start a read at the short cadence, with a recently cached alive answer.
      h.session.wakePollLoop();
      await settle();
      if (h.waits.at(-1)?.intervalMs === TMUX_IDLE_POLL_INTERVAL_MS) await h.elapse();
      expect(h.session.recentLiveness(3_000)).toBe(true);
      try {
        h.setAlive(false);
        if (wake === "ring") await h.ring();
        else h.sessions.containerEnded("c".repeat(12));
        expect(h.session.recentLiveness(3_000)).toBeUndefined();
      } finally {
        release();
      }
      await settle();
      expect(h.session.recentLiveness(3_000)).not.toBe(true);
    });
  }

  test("a presence probe retries if a lifecycle wake invalidates its response", async () => {
    const h = (active = harness());
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.exec.mockImplementationOnce(async () => {
      await gate;
      return { status: 0, stdout: "", stderr: "" };
    });
    const probe = h.session.tmuxAlive();
    h.setAlive(false);
    h.sessions.containerEnded("c".repeat(12));
    release();
    expect(await probe).toBe(false);
    expect(h.session.recentLiveness(3_000)).toBe(false);
    expect(h.loopExecs()).toHaveLength(2);
  });

  test("a session that ends while its tab sleeps is found through the ring within 2.5 s", async () => {
    const h = (active = harness());
    await h.start();
    await h.bindTranscript();
    await h.reachIdle();
    await h.elapse(); // a safety read just ran; the next one is 30 s away
    expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS);
    const endedAt = h.now();
    h.setAlive(false);
    await h.ring(); // the server's session-closed hook
    if (!h.emitted.some((payload) => payload.kind === "stopped")) await h.elapse();
    expect(h.emitted.some((payload) => payload.kind === "stopped")).toBe(true);
    expect(h.now() - endedAt).toBeLessThanOrEqual(TMUX_SIGNALLED_IDLE_INTERVAL_MS);
    expect(h.sessions.get("env", "tab")).toBeUndefined();
  });

  test.each([true, false])(
    "a socket nobody answers on ends the session only without a tmux process (process: %s)",
    async (serverRuns) => {
      const h = (active = harness());
      await h.start();
      await h.bindTranscript();
      await h.reachIdle();
      h.setAlive(false);
      h.exec.mockImplementation(async (args: string[]) =>
        args[0] === "ps"
          ? { status: 0, stdout: serverRuns ? "1 init\n7 tmux: server\n" : "1 init\n", stderr: "" }
          : {
              status: 1,
              stdout: "",
              stderr: "error connecting to /tmp/tmux-0/default (No such file or directory)",
            },
      );
      await h.ring();
      if (!h.emitted.some((payload) => payload.kind === "stopped")) await h.elapse();
      expect(h.exec.mock.calls.some(([args]) => args[0] === "ps")).toBe(true);
      expect(h.sessions.get("env", "tab") === h.session).toBe(serverRuns);
      expect(h.emitted.some((payload) => payload.kind === "stopped")).toBe(!serverRuns);
    },
  );

  const MISSING_SOCKET = "error connecting to /tmp/tmux-501/default (No such file or directory)";
  const EXITED_SERVER = "no server running on /tmp/tmux-501/default";

  /** Answers `has-session` with `probe`, on a host without /proc that runs an unrelated tmux. */
  const answerProbe = (
    h: ReturnType<typeof harness>,
    probe: () => { status: number; stderr: string },
  ) => {
    h.setAlive(false);
    h.exec.mockImplementation(async (args: string[]) => {
      if (args[0] === "ps") return { status: 0, stdout: "1 launchd\n7 tmux\n", stderr: "" };
      if (args[0] === "sh") return { status: 3, stdout: "", stderr: "" };
      return { stdout: "", ...probe() };
    });
  };
  const stopped = (h: ReturnType<typeof harness>) =>
    h.emitted.some((payload) => payload.kind === "stopped");

  test.each([
    ["a server that exited", EXITED_SERVER],
    ["a refused connection", "error connecting to /tmp/tmux-501/default (Connection refused)"],
    [
      "a stopped container",
      `Error response from daemon: container ${"c".repeat(64)} is not running`,
    ],
    ["a removed container", "Error response from daemon: No such container: cccccccccccc"],
  ])("%s ends the session although an unrelated tmux process runs", async (_name, stderr) => {
    const h = (active = harness());
    await h.start();
    await h.bindTranscript();
    await h.reachIdle();
    answerProbe(h, () => ({ status: 1, stderr }));
    await h.ring();
    if (!stopped(h)) await h.elapse();
    expect(stopped(h)).toBe(true);
    expect(h.sessions.get("env", "tab")).toBeUndefined();
    // The answer is proof by itself; no process census is needed.
    expect(h.exec.mock.calls.some(([args]) => args[0] === "ps")).toBe(false);
  });

  // `exit-empty off` keeps a server up without sessions, and it then answers
  // `has-session` with this text instead of "can't find session".
  test.each([
    ["a container", () => TmuxBackend.container("c".repeat(64))],
    ["the host", () => TmuxBackend.local("/tmp/ork-doorbell-host")],
  ])("the last session of a server that stays up ends in %s", async (_name, backend) => {
    const h = (active = harness({ backend: backend() }));
    await h.start();
    await h.bindTranscript();
    await h.reachIdle();
    answerProbe(h, () => ({ status: 1, stderr: "no current target\n" }));
    await h.ring();
    if (!stopped(h)) await h.elapse();
    expect(stopped(h)).toBe(true);
    expect(h.sessions.get("env", "tab")).toBeUndefined();
    // The server itself answered; no process census is needed.
    expect(h.exec.mock.calls.some(([args]) => args[0] === "ps")).toBe(false);
  });

  test("a probe that proves nothing keeps the session until one confirms it ended", async () => {
    const h = (active = harness());
    await h.start();
    await h.bindTranscript();
    await h.reachIdle();
    let probes = 0;
    let probe: () => { status: number; stderr: string } = () => ({ status: 0, stderr: "" });
    answerProbe(h, () => {
      probes += 1;
      return probe();
    });
    /** Runs the loop until it has asked again, and reports whether it kept the session. */
    const keeps = async (next: typeof probe) => {
      probe = next;
      const before = probes;
      for (let read = 0; read < 4 && probes === before; read += 1) await h.elapse();
      expect(probes).toBeGreaterThan(before);
      return h.sessions.get("env", "tab") === h.session && !stopped(h);
    };
    expect(await keeps(() => ({ status: -1, stderr: "Command timed out" }))).toBe(true);
    expect(
      await keeps(() => {
        throw new Error("spawn docker ENOENT");
      }),
    ).toBe(true);
    expect(await keeps(() => ({ status: 1, stderr: MISSING_SOCKET }))).toBe(true);
    expect(await keeps(() => ({ status: 1, stderr: "Cannot connect to the Docker daemon" }))).toBe(
      true,
    );
    for (const stderr of [
      "error connecting to /tmp/tmux-501/default (Permission denied)",
      // The server went away mid-request; the next probe gets a definite answer.
      "server exited unexpectedly",
      "lost server",
    ]) {
      expect(await keeps(() => ({ status: 1, stderr }))).toBe(true);
    }
    expect(await keeps(() => ({ status: 1, stderr: "can't find session: ork-tab" }))).toBe(false);
    expect(stopped(h)).toBe(true);
  });

  test.each([false, true])(
    "peer rings during death detection preserve the replacement fence (replaced: %s)",
    async (replaced) => {
      const h = (active = harness());
      await h.start();
      await h.bindTranscript();
      await h.reachIdle();
      await h.elapse();
      expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS);
      const snapshot = h.snapshot.getMockImplementation()!;
      h.snapshot.mockImplementation(async (...args) => {
        const result = await snapshot(...args);
        h.ringNow();
        return result;
      });
      const replacement = new TmuxSession(
        "env",
        "tab",
        TmuxBackend.local("/tmp/ork-next"),
        "/tmp/ork-next",
      );
      let confirmedDeath = false;
      const exec = h.exec.getMockImplementation()!;
      h.exec.mockImplementation(async (args) => {
        const result = await exec(args);
        if (args.includes("has-session")) {
          confirmedDeath = true;
          if (replaced) h.sessions.insert("env", "tab", replacement);
          h.ringNow();
        }
        return result;
      });
      const endedAt = h.now();
      h.setAlive(false);
      await h.ring();
      if (!confirmedDeath) await h.elapse();
      expect(confirmedDeath).toBe(true);
      expect(h.sessions.get("env", "tab") === (replaced ? replacement : undefined)).toBe(true);
      expect(h.emitted.some((payload) => payload.kind === "stopped")).toBe(!replaced);
      expect(h.now() - endedAt).toBeLessThanOrEqual(TMUX_SIGNALLED_IDLE_INTERVAL_MS);
    },
  );

  test("a server that refuses the ring keeps the 2.5 s read that checks liveness", async () => {
    const h = (active = harness({ lifecycleHook: false }));
    await h.start();
    await h.bindTranscript();
    await h.reachIdle();
    expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_SIGNALLED_IDLE_INTERVAL_MS);
    // A session that ends with no ring at all is still found by that read.
    h.setAlive(false);
    await h.elapse();
    expect(h.emitted.some((payload) => payload.kind === "stopped")).toBe(true);
  });

  test("an unconfirmed doorbell keeps the 1 s poll and never arms the ring", async () => {
    const h = (active = harness({ confirmed: false }));
    await h.start();
    await h.bindTranscript();
    await h.reachIdle();
    expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_IDLE_POLL_INTERVAL_MS);
    expect(h.exec.mock.calls.some(([args]) => args.includes("set-hook"))).toBe(false);
  });

  test("mail presence takes the hooked idle answer at any age, and never after a wake", async () => {
    const h = (active = harness());
    await h.start();
    await h.bindTranscript();
    await h.reachIdle();
    await h.elapse();
    // Asleep in the hooked state: the last answer stands past the 3 s age.
    h.advance(25_000);
    expect(h.session.recentLiveness(3_000)).toBe(true);
    // A ring (any hook, or a session closing) withdraws it at once, before
    // the read it starts has answered...
    const reads = h.snapshots.length;
    h.session.wakePollLoop();
    expect(h.session.recentLiveness(3_000)).toBeUndefined();
    await settle();
    // ...and that read answers afresh and re-enters the hooked sleep.
    expect(h.snapshots).toHaveLength(reads + 1);
    expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS);
    h.advance(25_000);
    expect(h.session.recentLiveness(3_000)).toBe(true);
    // The container died (`docker events`): presence probes, and finds it gone.
    h.setAlive(false);
    h.sessions.containerEnded("c".repeat(12));
    expect(h.session.recentLiveness(3_000)).toBeUndefined();
    expect(await h.session.tmuxAlive()).toBe(false);
  });

  test("a tab before its first prompt keeps the 2.5 s read: a startup prompt rings no hook", async () => {
    const h = (active = harness());
    await h.start();
    await h.reachIdle();
    expect(h.waits.at(-1)?.intervalMs).toBe(TMUX_SIGNALLED_IDLE_INTERVAL_MS);
    h.advance(25_000);
    expect(h.session.recentLiveness(3_000)).toBeUndefined();
  });
});

describe("tmux session-closed ring", () => {
  test("arms one global session-closed slot and keeps an emptied server alive", () => {
    const args = tmuxLifecycleRingArgs("tmux");
    expect(args.slice(0, 6)).toEqual(["tmux", "set-option", "-s", "exit-empty", "off", ";"]);
    expect(args.slice(6, 9)).toEqual([
      "set-hook",
      "-g",
      `session-closed[${TMUX_LIFECYCLE_HOOK_INDEX}]`,
    ]);
    // tmux expands `#{...}` formats in run-shell: the command must carry none.
    expect(args[9]).not.toContain("#");
    expect(args[9]).toContain(`${TMUX_HOOK_DOORBELL_COMMAND} hook </dev/null`);
    expect(args[9]).toStartWith("run-shell -b '");
  });
});

describe("tmux hook script doorbell", () => {
  const workspace = workspaceHookPaths("/tmp/ork-root", "/workspace");

  test("a container hook rings after each hook file it writes, and never fails the hook", () => {
    const script = hookScript(workspace, { doorbell: true });
    const lines = script.split("\n").map((line) => line.trim());
    const rings = lines.flatMap((line, index) => (line === "ring_doorbell" ? [index] : []));
    expect(rings).toHaveLength(3);
    // Each ring follows the write it announces: two pending files and a timeout.
    expect(lines[rings[0]! - 1]).toBe(`printf '%s' "$PAYLOAD" > "$PENDING_FILE"`);
    expect(lines[rings[1]! - 1]).toBe(
      `rm -f "$PENDING_FILE" "$TIMING_FILE" "$TIMING_TMP" "$HOLD_FILE"`,
    );
    expect(lines[rings[2]! - 1]).toBe(`printf '%s' "$PAYLOAD" > "$PENDING_FILE"`);
    expect(script).toContain(
      `if [ -x ${TMUX_HOOK_DOORBELL_COMMAND} ]; then ${TMUX_HOOK_DOORBELL_COMMAND} hook </dev/null >/dev/null 2>&1 || true; fi`,
    );
  });

  test("a host hook has no doorbell", () => {
    expect(hookScript(workspace)).not.toContain(TMUX_HOOK_DOORBELL_COMMAND);
  });
});
