import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CommandContext } from "../src/core/commands/context.js";
import { TmuxBackend } from "../src/core/tmux/backend.js";
import type { TmuxHookDoorbell } from "../src/core/tmux/hook-signal.js";
import { TmuxSession, TmuxSessionManager } from "../src/core/tmux/session-manager.js";
import type { ExecOutput } from "../src/core/tmux/shared.js";

/**
 * Drives the *real* claude-tmux tab poll loop (`TmuxSession`) of one idle,
 * bound tab on a manual clock, with every process it would spawn answered by
 * a fake, and counts those spawns (efficiency plan 3003, L-2 and L-5).
 *
 * - A local tab's spawns are its `tmux` invocations (the hook listings and
 *   transcript size are in-process `fs` calls).
 * - A container tab's spawns are its `docker exec`s: the combined poll
 *   snapshot, any separate `has-session`, and the one-off lifecycle hook.
 *
 * Mail presence is driven beside the loop as the backend runs it: every 2 s
 * it asks the tab's status with `livenessMaxAgeMs: 3_000`
 * (`prompt-queue-drainer.ts`), which takes the loop's recent liveness answer
 * or spawns its own `has-session`. Its answers are reported, so a cadence
 * change that saves loop spawns but makes presence probe (or answer
 * differently) shows up here.
 *
 * Nothing real is touched: the tab's transcript is a temporary file, the
 * hook directories do not exist, and no tmux, Docker or Claude runs.
 */

export interface TmuxTabFixture {
  /** Idle time measured after the loop has gone idle. */
  windowMs: number;
  /** Mail presence cadence and the liveness age it accepts. */
  presenceIntervalMs: number;
  presenceLivenessMaxAgeMs: number;
}

export const DEFAULT_TMUX_TAB_FIXTURE: TmuxTabFixture = {
  windowMs: 5 * 60_000,
  presenceIntervalMs: 2_000,
  presenceLivenessMaxAgeMs: 3_000,
};

export interface TmuxTabCounts {
  /** Every process the loop and presence spawned in the window, per idle minute. */
  spawnsPerIdleMinute: number;
  /** Of which: spawned by the poll loop (snapshot, liveness, pane). */
  loopSpawns: number;
  /** Of which: `has-session` probes mail presence had to make itself. */
  presenceProbes: number;
  /** Poll ticks the loop ran in the window. */
  ticks: number;
  /** Presence answers in the window, and how many said the tab is alive. */
  presenceAnswers: number;
  presenceAlive: number;
}

/**
 * `container-signalled` has a confirmed hook doorbell and a tmux server that
 * accepts the session-closed ring; `-unhooked` refuses it (an old tmux), so
 * the tab must keep the read that checks liveness.
 */
export type TmuxTabMode =
  "local" | "container-unsignalled" | "container-signalled" | "container-signalled-unhooked";

export interface TmuxTabBaselineResult {
  fixture: TmuxTabFixture;
  modes: Record<TmuxTabMode, TmuxTabCounts>;
}

type Wait = { dueAt: number; resolve: () => void };

const settle = async () => {
  for (let index = 0; index < 20; index += 1) await new Promise((r) => setImmediate(r));
};

/** One tab in `mode`, driven through its warm-up and then `windowMs` of idle time. */
async function driveTab(mode: TmuxTabMode, fixture: TmuxTabFixture): Promise<TmuxTabCounts> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ork-tmux-baseline-"));
  const transcript = path.join(directory, "transcript.jsonl");
  await writeFile(transcript, "");
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  const waits: Wait[] = [];
  const backend =
    mode === "local" ? TmuxBackend.local(directory) : TmuxBackend.container("c".repeat(64));
  const session = new TmuxSession(
    "env-baseline",
    "tab-baseline",
    backend,
    path.join(directory, "runtime"),
    "baseline-session",
    undefined,
    {
      now: () => now,
      pollTick: (intervalMs) =>
        new Promise<void>((resolve) => waits.push({ dueAt: now + intervalMs, resolve })),
    },
  );
  const internals = session as unknown as {
    transcript: { bindTail(filePath: string): void };
    spawnPollLoop(context: CommandContext): void;
    stopRequested: boolean;
    discoverTranscriptPath(): Promise<undefined>;
  };
  internals.transcript.bindTail(transcript);
  internals.discoverTranscriptPath = async () => undefined;

  let spawns = 0;
  let presenceProbes = 0;
  let probing = false;
  backend.exec = async (args: string[]): Promise<ExecOutput> => {
    spawns += 1;
    if (probing) presenceProbes += 1;
    if (mode === "local") return localTmux(args);
    if (mode === "container-signalled-unhooked" && args.includes("set-hook"))
      return { status: 1, stdout: "", stderr: "" };
    return containerExec(args);
  };

  const sessions = new TmuxSessionManager();
  sessions.insert("env-baseline", "tab-baseline", session);
  const doorbell: TmuxHookDoorbell = {
    rings: () => 0,
    confirmed: () => mode.startsWith("container-signalled"),
    missed: () => undefined,
    release: () => undefined,
  };
  const context = {
    emit: () => undefined,
    storage: {},
    runtime: {
      tmux: {
        sessions,
        persistEnvironmentActivity: async () => undefined,
        hookSignals: { attach: () => doorbell },
      },
    },
  } as unknown as CommandContext;

  try {
    internals.spawnPollLoop(context);
    await settle();
    // Warm-up: well past the quiet ticks that make the loop idle.
    const warmUntil = now + 30_000;
    while (now < warmUntil) await step(warmUntil);

    spawns = 0;
    presenceProbes = 0;
    const startedAt = now;
    let ticks = 0;
    let presenceAnswers = 0;
    let presenceAlive = 0;
    let nextPresenceAt = now + fixture.presenceIntervalMs;
    const endAt = startedAt + fixture.windowMs;
    while (now < endAt) {
      await waitingLoop();
      const wait = waits.at(-1);
      const loopDue = wait?.dueAt ?? Number.POSITIVE_INFINITY;
      if (nextPresenceAt <= loopDue && nextPresenceAt <= endAt) {
        now = nextPresenceAt;
        nextPresenceAt += fixture.presenceIntervalMs;
        // `claude_tmux_status` with `livenessMaxAgeMs` (tmux/commands.ts).
        const recent = session.recentLiveness(fixture.presenceLivenessMaxAgeMs);
        let alive = recent;
        if (alive === undefined) {
          probing = true;
          alive = await session.tmuxAlive().catch(() => false);
          probing = false;
        }
        presenceAnswers += 1;
        if (alive) presenceAlive += 1;
        continue;
      }
      if (loopDue > endAt) {
        now = endAt;
        break;
      }
      ticks += 1;
      await step(endAt);
    }
    const loopSpawns = spawns - presenceProbes;
    return {
      spawnsPerIdleMinute: (spawns * 60_000) / fixture.windowMs,
      loopSpawns,
      presenceProbes,
      ticks,
      presenceAnswers,
      presenceAlive,
    };
  } finally {
    internals.stopRequested = true;
    for (const wait of waits.splice(0)) wait.resolve();
    await settle();
    Date.now = realNow;
    await rm(directory, { recursive: true, force: true });
  }

  /** Real file reads settle on the I/O loop, not as microtasks: wait for the loop to park. */
  async function waitingLoop(): Promise<void> {
    for (let attempt = 0; attempt < 2_000 && waits.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }

  /** Lets the loop's newest wait end at its due time (never past `limit`). */
  async function step(limit: number): Promise<void> {
    await waitingLoop();
    const wait = waits.pop();
    waits.length = 0;
    if (!wait) throw new Error("the tmux loop is not waiting");
    now = Math.min(Math.max(now, wait.dueAt), Math.max(now, limit));
    wait.resolve();
    await settle();
  }
}

/** A live, idle tmux session: every tmux command succeeds; a pane is a prompt. */
function localTmux(args: string[]): ExecOutput {
  if (args.includes("capture-pane")) return { status: 0, stdout: "> \n", stderr: "" };
  return { status: 0, stdout: "", stderr: "" };
}

/** The container side of one `docker exec`: the poll snapshot script, or a tmux command. */
function containerExec(args: string[]): ExecOutput {
  const script = args[0] === "sh" && args[1] === "-c" ? (args[2] ?? "") : "";
  if (!script.includes("__ork_pending__")) return localTmux(args);
  const lines = ["__ork_pending__", "__ork_timeout__", "__ork_size__", "0"];
  if (script.includes("__ork_candidate__")) lines.push("__ork_candidate__", "missing");
  if (script.includes("__ork_alive__")) lines.push("__ork_alive__", "1");
  let stdout = `${lines.join("\n")}\n`;
  const nonce = /__ork_pane_([A-Za-z0-9]{16,64})__/.exec(script)?.[1];
  if (nonce) stdout += `__ork_pane_${nonce}__\n> \n\n__ork_pane_end_${nonce}__ 0\n`;
  return { status: 0, stdout, stderr: "" };
}

export async function runTmuxTabBaseline(
  fixture: TmuxTabFixture = DEFAULT_TMUX_TAB_FIXTURE,
): Promise<TmuxTabBaselineResult> {
  return {
    fixture,
    modes: {
      local: await driveTab("local", fixture),
      "container-unsignalled": await driveTab("container-unsignalled", fixture),
      "container-signalled": await driveTab("container-signalled", fixture),
      "container-signalled-unhooked": await driveTab("container-signalled-unhooked", fixture),
    },
  };
}
