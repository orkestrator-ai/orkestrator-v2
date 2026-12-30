import { readFile } from "node:fs/promises";

/**
 * The PID a fixture process wrote to `file`, once it is all there. A shell's
 * `>` and `writeFileSync` create the file before they write to it, so a file
 * that exists can still be empty, and `Number("")` is 0: `process.kill(0, 0)`
 * then addresses the test's own process group and always succeeds (flake
 * cases 1011, 9899 and 10713).
 */
export async function publishedPid(file: string): Promise<number | undefined> {
  const text = await readFile(file, "utf8").catch(() => "");
  return /^[1-9]\d*\n?$/.test(text) ? Number(text.trim()) : undefined;
}

/**
 * Waits until the PID can be read, or names the process by `what` when it never
 * publishes one. Keep the limit below the caller's own test budget and the
 * lifetime of its fixtures, or the test ends before the failure is named.
 */
export async function waitForPublishedPid(
  file: string,
  what: string,
  timeoutMs = 5_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pid = await publishedPid(file);
    if (pid !== undefined) return pid;
    if (Date.now() >= deadline) throw new Error(`${what} did not publish its PID`);
    await Bun.sleep(10);
  }
}
