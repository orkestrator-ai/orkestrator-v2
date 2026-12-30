/**
 * Runs `live-claude-control.live-probe.ts` and says what it was waiting for
 * when it did not finish. The probe starts four Claude CLIs in turn, and each
 * start waits for a connection to api.anthropic.com; without the step, a
 * network that does not answer looked like a test that failed for no reason.
 */
import { writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Sends the probe's CLIs through this proxy, so a test can stand in for the network. */
export const LIVE_CONTROL_PROXY_ENV = "ORKESTRATOR_TEST_LIVE_CONTROL_PROXY";

/** Where the probe keeps its project and home; the runner makes and removes it. */
export const LIVE_CONTROL_ROOT_ENV = "ORKESTRATOR_TEST_LIVE_CONTROL_ROOT";

const STEP_PREFIX = "[live-control] waiting for ";

/** Called by the probe before each wait. Written at once, so it survives a kill. */
export function reportStep(step: string): void {
  writeSync(2, `${STEP_PREFIX}${step} (at ${Math.round(performance.now())} ms)\n`);
}

export interface LiveControlProbeRun {
  exitCode: number;
  stdout: string;
  /** Everything a failure needs to say: the step waited for, then the probe's own output. */
  diagnosis: string;
}

/** Leads a failure with the last step the probe reported, then its own output. */
export function probeDiagnosis(run: {
  exitCode: number;
  stderr: string;
  /** Set when the probe was stopped rather than ending by itself. */
  stoppedAfterMs?: number;
}): string {
  const step = run.stderr
    .split("\n")
    .filter((line) => line.startsWith(STEP_PREFIX))
    .at(-1)
    ?.slice(STEP_PREFIX.length);
  const summary =
    run.stoppedAfterMs === undefined
      ? `The probe exited with code ${run.exitCode}; its last step was ${step ?? "none"}.`
      : `The probe was stopped after ${run.stoppedAfterMs} ms while waiting for ${step ?? "its own start"}. ` +
        "Each Claude CLI start waits for a connection to api.anthropic.com, so check that this machine gets an answer from it.";
  return `${summary}\n${run.stderr}`;
}

/**
 * Ends what is left of the probe's process group. A stopped probe exits before
 * its CLIs do, and a CLI still shutting down writes its home back after it was
 * removed.
 */
async function endGroup(leader: number): Promise<void> {
  const deadline = performance.now() + 5_000;
  try {
    process.kill(-leader, "SIGKILL");
    while (performance.now() < deadline) {
      await Bun.sleep(10);
      process.kill(-leader, 0);
    }
  } catch {
    // No process of the group is left.
  }
}

export async function runLiveControlProbe(options: {
  deadlineMs: number;
  env?: Record<string, string>;
  /** Stops the probe early, as the deadline does. */
  stopWhen?: Promise<unknown>;
}): Promise<LiveControlProbeRun> {
  const root = await mkdtemp(join(tmpdir(), "claude-live-control-"));
  try {
    return await runProbeIn(root, options);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runProbeIn(
  root: string,
  options: Parameters<typeof runLiveControlProbe>[0],
): Promise<LiveControlProbeRun> {
  // A clean process avoids the session harness's module-wide SDK mock.
  const started = performance.now();
  const probe = Bun.spawn(
    [process.execPath, join(import.meta.dir, "live-claude-control.live-probe.ts")],
    {
      cwd: join(import.meta.dir, "..", ".."),
      env: { ...process.env, ...options.env, [LIVE_CONTROL_ROOT_ENV]: root },
      // Its own process group, so the CLIs it starts can be ended with it.
      detached: true,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let stoppedAfterMs: number | undefined;
  const stop = () => {
    if (probe.exitCode !== null) return;
    stoppedAfterMs ??= Math.round(performance.now() - started);
    probe.kill();
  };
  const deadline = setTimeout(stop, options.deadlineMs);
  void options.stopWhen?.then(stop);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(probe.stdout).text(),
      new Response(probe.stderr).text(),
      probe.exited,
    ]);
    return { exitCode, stdout, diagnosis: probeDiagnosis({ exitCode, stderr, stoppedAfterMs }) };
  } finally {
    clearTimeout(deadline);
    await endGroup(probe.pid);
  }
}
