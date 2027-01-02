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
 * No check goes on longer than this, whatever it prints. The longest one took 81
 * seconds on a Mac with 18 cores at a load average above 200.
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
export const dash = ["dash"] as const;
export const bash = ["bash", "--posix"] as const;
export const shells = [dash, bash] as const;
export const missing = ([shell]: readonly string[]) => !Bun.which(shell!) && !process.env.CI;

/**
 * Collects text, but of a long one only the start and the end, each up to `most`
 * characters. A check that prints without end would otherwise fill up a string
 * until the test fails with "RangeError: Out of memory" instead of a reason.
 */
export function collector(most = 1_000_000) {
  let start = "";
  let end = "";
  let left = 0;
  return {
    add(text: string) {
      const room = most - start.length;
      start += text.slice(0, room);
      end += text.slice(room);
      // Not at every chunk, as each cut copies the end.
      if (end.length > 2 * most) {
        left += end.length - most;
        end = end.slice(-most);
      }
    },
    text: () => (left > 0 ? `${start}\n... ${left} characters left out\n${end}` : start + end),
  };
}

/**
 * What a check wrote, ending with the step that failed. Of a long output, a test
 * runner may show only the end, and what goes wrong while check.sh cleans up
 * comes after the reason. The lines about waits and rounds, which start with
 * "...", are no steps: they would hide the one that they belong to.
 */
function explain(
  part: string,
  [shell]: readonly string[],
  stdout: string,
  stderr: string,
  killed: boolean,
) {
  const lines = stdout.split("\n");
  const reason = lines.findLast((line) => line.startsWith("FAILED: "));
  const step = lines.findLast((line) => /^(ok )?- /.test(line)) ?? "its start";
  const end = killed ? " (it did not end when it was stopped, and was killed)" : "";
  return `${stderr}${stdout.trimEnd()}\n${part} under ${shell}, after "${step}": ${reason ?? "no reason given"}${end}`;
}

/**
 * Runs one part of check.sh to its end, for as long as it makes progress. With
 * `talking`, it is stopped that long after its first output, whatever it prints.
 */
async function runCheck(
  part: string,
  shell: readonly string[],
  quiet: number,
  most: number,
  talking?: number,
  grace?: number,
) {
  const stuck = new AbortController();
  const stop = AbortSignal.any([stuck.signal, AbortSignal.timeout(most)]);
  const child = startCheck(part, shell, stop, grace);
  const giveUp = () => stuck.abort();
  // Building the fixture prints nothing, so a shorter `quiet` starts after it.
  let timer = setTimeout(giveUp, silence);
  // So does `talking`: on a busy machine the fixture alone can take that long.
  let talked: ReturnType<typeof setTimeout> | undefined;
  const read = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    const collected = collector();
    for await (const chunk of stream) {
      clearTimeout(timer);
      timer = setTimeout(giveUp, quiet);
      if (talking !== undefined) talked ??= setTimeout(giveUp, talking);
      collected.add(decoder.decode(chunk, { stream: true }));
    }
    return collected.text();
  };
  try {
    const [stdout, stderr] = await Promise.all([read(child.stdout), read(child.stderr)]);
    const exitCode = await child.exited;
    const stopped = stop.aborted;
    const killed = stopped && child.signalCode === "SIGKILL";
    return { exitCode, output: explain(part, shell, stdout, stderr, killed), stopped };
  } finally {
    clearTimeout(timer);
    clearTimeout(talked);
    // Nothing goes on when reading failed. After the end of a check this does nothing.
    stuck.abort();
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
export function workerChecks({
  quiet = silence,
  file = fileLimit,
  talking,
  grace,
}: { quiet?: number; file?: number; talking?: number; grace?: number } = {}) {
  const began = performance.now();
  let failed = false;
  return async (part: string, ...shell: string[]) => {
    const left = failed ? Math.ceil(file - (performance.now() - began)) : limit;
    if (left <= 0) {
      throw new Error(`${part} did not run: an earlier check was stopped and the time is up`);
    }
    const { exitCode, output, stopped } = await runCheck(
      part,
      shell,
      quiet,
      Math.min(limit, left),
      talking,
      grace,
    );
    failed ||= stopped;
    expect(exitCode, output).toBe(0);
  };
}
