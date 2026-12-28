import { expect } from "bun:test";
import { startCheck } from "./run-check";

/**
 * A check is stopped once it has been silent for this long. Each part prints a
 * line for every step, and the long ones for every round, so on a busy machine
 * a slow check goes on and a stuck one still ends.
 */
export const silence = 60_000;
/**
 * No check goes on longer than this, whatever it prints. With `cleanup` it stays
 * below the five minutes after which the test runner stops a file that it runs
 * again alone, so that such a run still ends with a verdict.
 */
export const limit = 240_000;
/**
 * After its limit, check.sh gets this long to stop what it started. Helpers
 * that outlive it would slow every later test.
 */
export const cleanup = 30_000;

// sh is dash on Debian, Ubuntu and in the worker image, and bash on macOS and
// Arch, so what kills processes, where shells differ, runs under both on every
// host. CI has both: there a missing one fails instead of skipping.
export const shells = [["dash"], ["bash", "--posix"]] as const;
export const missing = ([shell]: readonly string[]) => !Bun.which(shell!) && !process.env.CI;

/** Runs one part of check.sh to its end, for as long as it makes progress. */
export async function runCheck(part: string, shell: readonly string[], quiet = silence) {
  const stuck = new AbortController();
  const child = startCheck(
    part,
    shell,
    AbortSignal.any([stuck.signal, AbortSignal.timeout(limit)]),
  );
  const giveUp = () => stuck.abort();
  let timer = setTimeout(giveUp, quiet);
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
    return { exitCode: await child.exited, output: stdout + stderr };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkWorker(part: string, ...shell: string[]) {
  const { exitCode, output } = await runCheck(part, shell);
  expect(exitCode, output).toBe(0);
}
