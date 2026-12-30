/**
 * Hang evidence for tests that wait on a short-lived child process.
 *
 * Flakes 0093 and 0210 (`docs/tests/flaky-tests/agent-bridges/`) were tests
 * that waited for a one-shot child (`/bin/sh -c …`, `fake-codex-app-server.mjs
 * --version`) and, only in the aggregate suite, reached the whole 60 s test
 * budget: Bun 1.4.4 could lose a child's pipe end or exit, so `close` never
 * fired. Bun 1.5.0 fixed that. Flake 10305 is still open: its child was reaped
 * with exit code 0 and yet `exit` never fired, which that fault has not been
 * shown to cause. The report stays for a recurrence, which must say whether the
 * child was still alive and which of `exit` and `close` fired. A plain timeout
 * says neither.
 *
 * `watchChildProcess` records the child's lifecycle as it happens, and
 * `withChildHangReport` rejects before the test's own budget with that record,
 * so a recurrence fails with the evidence instead of a bare timeout. The
 * deadline is a watchdog, not an assertion: it sits below the 60 s floor of
 * `tests/default-test-timeout.ts` and far above the milliseconds these
 * children take, and it never decides a passing outcome.
 */
import type { ChildProcess } from "node:child_process";

/** Below the 60 s per-test floor, so the report is what fails the test. */
export const CHILD_HANG_WATCHDOG_MS = 45_000;

export interface ChildProcessWatch {
  /** One line naming what was and was not seen; content-free. */
  report(): string;
  stop(): void;
}

interface ChildLifecycle {
  label: string;
  startedAt: number;
  pid?: number;
  spawnedAt?: number;
  exitAt?: number;
  exit?: string;
  closeAt?: number;
  error?: string;
  stdoutBytes: number;
  stderrBytes: number;
  stdoutEnded: boolean;
  stderrEnded: boolean;
}

export function watchChildProcess(child: ChildProcess, label: string): ChildProcessWatch {
  const state: ChildLifecycle = {
    label,
    startedAt: Date.now(),
    pid: child.pid,
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutEnded: false,
    stderrEnded: false,
  };
  child.once("spawn", () => {
    state.spawnedAt = Date.now();
  });
  child.once("exit", (code, signal) => {
    state.exitAt = Date.now();
    state.exit = `code=${code} signal=${signal}`;
  });
  child.once("close", () => {
    state.closeAt = Date.now();
  });
  child.once("error", (error) => {
    state.error = error.name;
  });
  child.stdout?.on("data", (chunk: Buffer | string) => {
    state.stdoutBytes += Buffer.byteLength(chunk);
  });
  child.stdout?.once("end", () => {
    state.stdoutEnded = true;
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    state.stderrBytes += Buffer.byteLength(chunk);
  });
  child.stderr?.once("end", () => {
    state.stderrEnded = true;
  });

  const since = (at: number | undefined) =>
    at === undefined ? "never" : `+${at - state.startedAt}ms`;
  return {
    stop: () => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
    report: () =>
      [
        `${state.label}: pid=${state.pid ?? "none"}`,
        `alive=${isAlive(child)}`,
        `spawn=${since(state.spawnedAt)}`,
        `exit=${state.exit === undefined ? "never" : `${since(state.exitAt)} (${state.exit})`}`,
        `close=${since(state.closeAt)}`,
        `exitCode=${child.exitCode} signalCode=${child.signalCode}`,
        `stdout=${state.stdoutBytes}B${state.stdoutEnded ? " ended" : " open"}`,
        `stderr=${state.stderrBytes}B${state.stderrEnded ? " ended" : " open"}`,
        ...(state.error ? [`error=${state.error}`] : []),
      ].join(" "),
  };
}

/**
 * Settles with `work`, or rejects after {@link CHILD_HANG_WATCHDOG_MS} with the
 * reports of the children watched so far, captured before stopping them.
 * The signal lets work awaiting preparation refuse to spawn after timeout.
 */
export async function withChildHangReport<T>(
  work: (signal: AbortSignal) => Promise<T>,
  watches: readonly ChildProcessWatch[],
  timeoutMs = CHILD_HANG_WATCHDOG_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const watchdog = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const report = watches.map((watch) => watch.report()).join("; ") || "no child was spawned";
      const error = new Error(`child process did not settle within ${timeoutMs} ms: ${report}`);
      reject(error);
      controller.abort(error);
      for (const watch of watches) watch.stop();
    }, timeoutMs);
  });
  try {
    return await Promise.race([work(controller.signal), watchdog]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the child still exists (a zombie counts), by the handle we spawned.
 * Signal 0 only probes; it delivers nothing.
 */
function isAlive(child: ChildProcess): string {
  if (child.pid === undefined) return "never-spawned";
  if (child.exitCode !== null || child.signalCode !== null) return "reaped";
  try {
    process.kill(child.pid, 0);
    return "yes";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "no" : "unknown";
  }
}
