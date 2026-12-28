import { expect } from "bun:test";
import { startCheck } from "./run-check";

/**
 * A check is stopped once it has been silent for this long. Each part prints a
 * line for every step, for every round of a long one and every few seconds of a
 * wait that gets on, so on a busy machine a slow check goes on and a stuck one
 * still ends.
 */
export const silence = 60_000;
/**
 * No check goes on longer than this, whatever it prints. The longest one took 66
 * seconds at a load average of 57.
 */
export const limit = 150_000;
/**
 * After its limit, check.sh gets this long to stop what it started. Helpers
 * that outlive it would slow every later test.
 */
export const cleanup = 30_000;
/**
 * The test runner gives a file that it runs again alone five minutes, and no
 * verdict after that (`RERUN_FILE_TIMEOUT_MS` in scripts/test-all.ts). Once one
 * check of a file was stopped, the others get only what is left of this.
 */
const fileLimit = 5 * 60_000 - cleanup - 5_000;

// sh is dash on Debian, Ubuntu and in the worker image, and bash on macOS and
// Arch, so what kills processes, where shells differ, runs under both on every
// host. CI has both: there a missing one fails instead of skipping.
export const shells = [["dash"], ["bash", "--posix"]] as const;
export const missing = ([shell]: readonly string[]) => !Bun.which(shell!) && !process.env.CI;

/**
 * What a check wrote, ending with the step that failed. Of a long output, a test
 * runner may show only the end, and what goes wrong while check.sh cleans up
 * comes after the reason. The lines about waits and rounds, which start with
 * "...", are no steps: they would hide the one that they belong to.
 */
function explain(part: string, [shell]: readonly string[], stdout: string, stderr: string) {
  const lines = stdout.split("\n");
  const reason = lines.findLast((line) => line.startsWith("FAILED: "));
  const step = lines.findLast((line) => /^(ok )?- /.test(line)) ?? "its start";
  return `${stderr}${stdout.trimEnd()}\n${part} under ${shell}, after "${step}": ${reason ?? "no reason given"}`;
}

/** Runs one part of check.sh to its end, for as long as it makes progress. */
async function runCheck(part: string, shell: readonly string[], quiet: number, most: number) {
  const stuck = new AbortController();
  const stop = AbortSignal.any([stuck.signal, AbortSignal.timeout(most)]);
  const child = startCheck(part, shell, stop);
  const giveUp = () => stuck.abort();
  // Building the fixture prints nothing, so a shorter `quiet` starts after it.
  let timer = setTimeout(giveUp, silence);
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let text = "";
    for await (const chunk of stream) {
      clearTimeout(timer);
      timer = setTimeout(giveUp, quiet);
      text += decoder.decode(chunk, { stream: true });
    }
    return text;
  };
  try {
    const [stdout, stderr] = await Promise.all([read(child.stdout), read(child.stderr)]);
    const exitCode = await child.exited;
    return { exitCode, output: explain(part, shell, stdout, stderr), stopped: stop.aborted };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What runs the checks of one test file. Each file makes its own, because files
 * that run in one process share this module.
 *
 * As long as no check is stopped, the file may take as long as it needs: on a
 * busy machine, healthy checks add up to minutes. After one was stopped, the file
 * has failed, and what matters is that it says so in time.
 */
export function workerChecks({ quiet = silence, file = fileLimit } = {}) {
  const began = performance.now();
  let failed = false;
  return async (part: string, ...shell: string[]) => {
    const left = failed ? Math.ceil(file - (performance.now() - began)) : limit;
    if (left <= 0) {
      throw new Error(`${part} did not run: an earlier check was stopped and the time is up`);
    }
    const { exitCode, output, stopped } = await runCheck(part, shell, quiet, Math.min(limit, left));
    failed ||= stopped;
    expect(exitCode, output).toBe(0);
  };
}
