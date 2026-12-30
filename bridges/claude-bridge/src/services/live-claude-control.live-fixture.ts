/**
 * Runs `live-claude-control.live-probe.ts` and says what it was waiting for
 * when it did not finish. The probe starts four Claude CLIs in turn, and each
 * start waits for a connection to api.anthropic.com; without the step, a
 * network that does not answer looked like a test that failed for no reason.
 */
import { writeSync } from "node:fs";
import { join } from "node:path";

/** Sends the probe's CLIs through this proxy, so a test can stand in for the network. */
export const LIVE_CONTROL_PROXY_ENV = "ORKESTRATOR_TEST_LIVE_CONTROL_PROXY";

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

export async function runLiveControlProbe(options: {
  deadlineMs: number;
  env?: Record<string, string>;
  /** Stops the probe early, as the deadline does. */
  stopWhen?: Promise<unknown>;
}): Promise<LiveControlProbeRun> {
  // A clean process avoids the session harness's module-wide SDK mock.
  const started = performance.now();
  const probe = Bun.spawn(
    [process.execPath, join(import.meta.dir, "live-claude-control.live-probe.ts")],
    {
      cwd: join(import.meta.dir, "..", ".."),
      env: { ...process.env, ...options.env },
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
    const step = stderr
      .split("\n")
      .filter((line) => line.startsWith(STEP_PREFIX))
      .at(-1)
      ?.slice(STEP_PREFIX.length);
    const summary =
      stoppedAfterMs === undefined
        ? `The probe exited with code ${exitCode}; its last step was ${step ?? "none"}.`
        : `The probe was stopped after ${stoppedAfterMs} ms while waiting for ${step ?? "its own start"}. ` +
          "Each Claude CLI start waits for a connection to api.anthropic.com, so check that this machine gets an answer from it.";
    return { exitCode, stdout, diagnosis: `${summary}\n${stderr}` };
  } finally {
    clearTimeout(deadline);
    if (probe.exitCode === null) probe.kill();
  }
}
