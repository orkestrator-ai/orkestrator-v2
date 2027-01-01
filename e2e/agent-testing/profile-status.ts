import { spawnSync } from "node:child_process";

/**
 * Runs the command that prints a test profile's status as JSON.
 *
 * It blocks this process, so no timer set here can end it: with `timeoutMs` the
 * child itself is killed. Without it the call waits for as long as it takes.
 */
export function readProfileStatus<Status>(
  command: readonly [string, ...string[]],
  options: { cwd?: string; timeoutMs?: number } = {},
): Status {
  const [file, ...args] = command;
  const result = spawnSync(file, args, {
    cwd: options.cwd,
    encoding: "utf8",
    timeout: options.timeoutMs,
    killSignal: "SIGKILL",
  });
  if (result.error) {
    const { code, message } = result.error as NodeJS.ErrnoException;
    throw new Error(
      code === "ETIMEDOUT"
        ? `the profile lookup did not finish in ${options.timeoutMs} ms`
        : `the profile lookup failed: ${message}`,
    );
  }
  if (!result.stdout.trim()) throw new Error(result.stderr || "dev:status returned no manifest");
  return JSON.parse(result.stdout) as Status;
}
