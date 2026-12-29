/**
 * How the validation worker tells apart ends that look the same from outside.
 * Each function is self-contained: the worker and its control embed the source.
 */

/**
 * Whether a command ended itself because its time was up. The review browser
 * configs do that shortly before the worker's deadline, by at most a minute or
 * a fifth of their time, so that their report names the tests still running.
 * They exit 130, as after an interrupt, so only an end inside that last stretch
 * counts, and none that a person or the app asked for.
 */
export function stoppedAtItsLimit(end: {
  exitCode: number | null;
  /** The worker stopped it, for whatever reason. */
  stopped: boolean;
  elapsedMs: number;
  timeoutMs: number;
}): boolean {
  // As `reviewValidationRunOptions` (tests/playwright-review-validation.ts) sets it.
  const marginMs = Math.min(60000, end.timeoutMs / 5);
  return !end.stopped && end.exitCode === 130 && end.elapsedMs >= end.timeoutMs - marginMs;
}

/** The longest an older cooperative runner let a group wait, whatever it was told. */
export const OLD_RUNNER_WAIT_MS = 2 * 60 * 60_000;

/**
 * Whether a cooperative runner from before the `queueExpired` mark gave up
 * waiting for the machine. A branch brings its own runner, so an old one keeps
 * turning up. It exits 75 for this and for every other problem of its own, so
 * its report has to show a group that ended with exactly this message and
 * nothing before it: test output that merely contains the words is not that.
 */
export function oldRunnerGaveUp(end: {
  exitCode: number | null;
  /** The last state on the runner's channel. */
  state: string | undefined;
  output: string;
}): boolean {
  return (
    end.exitCode === 75 &&
    end.state === "incomplete" &&
    /^={72}\nINCOMPLETE {2}[^\n]+\n={72}\n(?:Tests: [^\n]*\n)?Host capacity wait expired; tests did not run$/m.test(
      end.output,
    )
  );
}

/**
 * What tells this process from a later one with the same id: when it started,
 * and on Linux during which boot. Null when that cannot be read.
 */
export function workerIdentity(runtimeRequire: NodeJS.Require, pid: number): string | null {
  try {
    if (process.platform === "linux") {
      const { readFileSync } = runtimeRequire("node:fs") as typeof import("node:fs");
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return ticks && boot ? `${boot}:${ticks}` : null;
    }
    const { spawnSync } = runtimeRequire(
      "node:child_process",
    ) as typeof import("node:child_process");
    const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1000,
      maxBuffer: 4096,
      env: { ...process.env, LC_ALL: "C" },
    });
    return result.status === 0 ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}
