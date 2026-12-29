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
 * Why a cooperative runner from before the `queueExpired` mark left a group out:
 * it gave up waiting for the machine, it found the queue full, which it did not
 * wait for at all, or it could not even open the queue. A branch brings its own
 * runner, so an old one keeps turning up. It exits 75 for these and for every
 * other problem of its own, so its report has to show a group that ended with
 * exactly this message and nothing before it: test output that merely contains
 * the words is not that.
 */
export function oldRunnerLeftOut(end: {
  exitCode: number | null;
  /** The last state on the runner's channel; none when it never got as far as the queue. */
  state: string | undefined;
  output: string;
}): "expired" | "full" | "busy" | undefined {
  if (end.exitCode !== 75) return undefined;
  if (end.state === undefined) {
    return /^INCOMPLETE: (?:Test capacity queue is busy|database is locked)/m.test(end.output)
      ? "busy"
      : undefined;
  }
  if (end.state !== "incomplete") return undefined;
  const group =
    /^={72}\nINCOMPLETE {2}[^\n]+\n={72}\n(?:Tests: [^\n]*\n)?(Host capacity wait expired; tests did not run|Test capacity queue is full; validation is unavailable)$/m.exec(
      end.output,
    );
  if (!group) return undefined;
  return group[1]!.startsWith("Host") ? "expired" : "full";
}

/**
 * Whether a cooperative runner's report shows a group that ran and failed: its
 * banner, or the line it prints as soon as a group ends, which is all there is
 * when the runner was stopped. A runner that marks this on its channel can still
 * miss the second group of a shared reservation.
 */
export function reportsFailedGroup(output: string): boolean {
  return /^(?:={72}\nFAIL {2}[^\n]+\n={72}|FAIL [^\n]+ finished \(\d+\/\d+, [^\n]*\))$/m.test(
    output,
  );
}

/**
 * What tells this process from a later one with the same id: when it started,
 * and on Linux during which boot. Null when that cannot be read. `ps` is asked
 * for UTC, so the answer stays the same when the system's time zone changes.
 */
export function workerIdentity(
  runtimeRequire: NodeJS.Require,
  pid: number,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    if (platform === "linux") {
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
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    return result.status === 0 ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

/** When this process started (epoch ms), or null when that cannot be read. */
export function processStartedAt(
  runtimeRequire: NodeJS.Require,
  pid: number,
  platform: NodeJS.Platform = process.platform,
): number | null {
  try {
    if (platform === "linux") {
      const { readFileSync } = runtimeRequire("node:fs") as typeof import("node:fs");
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      const boot = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      // Ticks since the boot, in 1/100 s.
      const at = boot * 1000 + ticks * 10;
      return Number.isFinite(at) ? at : null;
    }
    const { spawnSync } = runtimeRequire(
      "node:child_process",
    ) as typeof import("node:child_process");
    const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1000,
      maxBuffer: 4096,
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    const at = result.status === 0 ? Date.parse(`${result.stdout.trim()} UTC`) : Number.NaN;
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/**
 * Whether the worker that wrote this state is certainly gone. Three seconds
 * after its last sign of life its commands are too: their watchdog ends them. A
 * state from before identities were recorded says only the process id, so the
 * process that has it now is another one when it started after that last sign.
 */
export function workerIsGone(
  record: { pid?: number; identity?: string | null; heartbeat: number },
  look: {
    alive: (pid: number) => boolean;
    identity: (pid: number) => string | null;
    startedAt: (pid: number) => number | null;
  },
): boolean {
  const silentMs = Date.now() - record.heartbeat;
  // It never wrote anything itself, so there is only the time to go by.
  if (!record.pid) return silentMs > 30000;
  if (silentMs <= 3000) return false;
  if (!look.alive(record.pid)) return true;
  const current = typeof record.identity === "string" ? look.identity(record.pid) : null;
  if (current !== null) return current !== record.identity;
  const startedAt = look.startedAt(record.pid);
  return startedAt !== null && startedAt > record.heartbeat + 5000;
}

/** Signal 0 only asks whether the id is in use; it never touches the process. */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
