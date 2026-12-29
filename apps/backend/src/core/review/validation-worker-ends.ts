/**
 * How the validation worker tells apart ends that look the same from outside.
 * Each function is self-contained: the worker and its control embed the source.
 */
import type { NamedProcess, WorkerProcesses } from "./validation-worker-record.js";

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
 * Whether a finished runner's report shows a group that its time limit ended. An
 * older runner does not mark this on its channel. A group that waited too long
 * for the machine is not one.
 */
export function reportsTimedOutGroup(output: string): boolean {
  return /^Group watchdog fired \((?:absolute|no-progress)\) in [^\n]+\.$/m.test(output);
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

/**
 * Whether a process is still there. Signal 0 only asks whether the id is in use;
 * it never touches the process. One that has ended keeps its id until its parent
 * collects it, which in a container may be never, so that one does not count.
 */
export function processIsAlive(
  runtimeRequire: NodeJS.Require,
  pid: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
  try {
    if (platform === "linux") {
      const { readFileSync } = runtimeRequire("node:fs") as typeof import("node:fs");
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
    }
    const { spawnSync } = runtimeRequire(
      "node:child_process",
    ) as typeof import("node:child_process");
    const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 1000,
      maxBuffer: 4096,
    });
    return !(result.status === 0 && result.stdout.trim().startsWith("Z"));
  } catch {
    // Nothing more is known than that the id is in use.
    return true;
  }
}

/** How a control says since when a worker is silent, and whether its process has ended. */
export function lostWorkerNote(heartbeat: number, ended: boolean): string {
  return ` (last sign of life ${new Date(heartbeat).toISOString()}, process ${ended ? "ended" : "still there"})`;
}

/** Reads {@link lostWorkerNote} back; undefined when a message holds none. */
export function readLostWorkerNote(
  message: string,
): { since: string; processEnded: boolean } | undefined {
  const match =
    /\(last sign of life (\d{4}-\d\d-\d\dT[\d:.]+Z), process (ended|still there)\)/.exec(message);
  return match ? { since: match[1]!, processEnded: match[2] === "ended" } : undefined;
}

/** One process as the system lists it. */
export interface ListedProcess {
  pid: number;
  parent: number;
  group: number;
  /** As {@link workerIdentity} says it; null when the system does not. */
  identity?: string | null;
}

/**
 * Every process that has not ended, or null when the system does not say. One
 * that is there but cannot be read makes the whole answer unknown: it could be
 * the last of a command that still runs. Another user's process cannot be.
 */
export function listProcesses(
  runtimeRequire: NodeJS.Require,
  platform: NodeJS.Platform = process.platform,
): ListedProcess[] | null {
  try {
    if (platform === "linux") {
      const fs = runtimeRequire("node:fs") as typeof import("node:fs");
      const hasEnded = (error: unknown) =>
        ["ENOENT", "ESRCH"].includes(String((error as NodeJS.ErrnoException).code));
      let boot = "";
      try {
        boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      } catch {
        // The identities stay unknown.
      }
      return fs.readdirSync("/proc").flatMap((name) => {
        if (!/^\d+$/.test(name)) return [];
        let stat: string;
        try {
          stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
        } catch (error) {
          if (hasEnded(error)) return [];
          if (["EACCES", "EPERM"].includes(String((error as NodeJS.ErrnoException).code))) {
            try {
              if (fs.statSync(`/proc/${name}`).uid !== process.getuid?.()) return [];
            } catch (reason) {
              if (hasEnded(reason)) return [];
            }
          }
          throw error;
        }
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (/^[ZX]/.test(fields[0] ?? "")) return [];
        return [
          {
            pid: Number(name),
            parent: Number(fields[1]),
            group: Number(fields[2]),
            identity: boot && fields[19] ? `${boot}:${fields[19]}` : null,
          },
        ];
      });
    }
    const { spawnSync } = runtimeRequire(
      "node:child_process",
    ) as typeof import("node:child_process");
    const result = spawnSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat=,lstart="], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    if (result.status !== 0) return null;
    const listed = result.stdout.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+[^\sZ]\S*(?:\s+(.*\S))?\s*$/.exec(line);
      return match
        ? [
            {
              pid: Number(match[1]),
              parent: Number(match[2]),
              group: Number(match[3]),
              identity: match[4] ?? null,
            },
          ]
        : [];
    });
    return listed.length > 0 ? listed : null;
  } catch {
    return null;
  }
}

/**
 * Whether everything that a worker had running has ended, once the worker itself
 * is gone or can do nothing more. Its processes are on record because they no
 * longer hang under it when it is gone.
 *
 * Each command's own watchdog ends it, unless the shell that leads the command
 * ended first: that takes the watchdog along. Then what is left of the group is
 * ended here. It is still the recorded one when a member of it was there before
 * the record was written, because no other group can get its id until it is empty.
 */
export function workerLeftNothing(
  record: WorkerProcesses & { at: number },
  system: {
    list: () => ListedProcess[] | null;
    startedAt: (pid: number) => number | null;
    signal: (pid: number, signal: "SIGKILL") => void;
  },
): boolean {
  if (record.groups.length === 0 && record.processes.length === 0) return true;
  const all = system.list();
  if (!all) return false;
  const byId = new Map(all.map((entry) => [entry.pid, entry]));
  // What is not known counts as the same one: a second start could run twice.
  const isSame = (named: NamedProcess, entry: ListedProcess): boolean =>
    !named.identity || !entry.identity || named.identity === entry.identity;
  let left = record.processes.some((named) => {
    const entry = byId.get(named.pid);
    return entry !== undefined && isSame(named, entry);
  });
  for (const named of record.groups) {
    const leader = byId.get(named.pid);
    if (leader && !isSame(named, leader)) continue;
    const members = all.filter((entry) => entry.group === named.pid);
    if (members.length === 0) continue;
    left = true;
    if (leader) continue;
    const isOnRecord = members.some((entry) => {
      const startedAt = system.startedAt(entry.pid);
      return startedAt !== null && startedAt <= record.at;
    });
    if (!isOnRecord) continue;
    try {
      system.signal(-named.pid, "SIGKILL");
    } catch {
      // It ended meanwhile.
    }
  }
  return !left;
}

/**
 * Ends a worker that gives no sign of life but whose process is still there,
 * together with every process it started, and answers whether nothing of it is
 * left. Only then may its commands run again.
 *
 * It signals nothing unless the process that has the worker's id started when the
 * worker did. The worker is stopped first, so that it can start nothing between
 * the look at its processes and their end; then its processes are, until a look
 * finds no new one. What cannot be proven to be the worker is left alone: the
 * mark its caller wrote (`fenced`) keeps it and its commands from going on, and
 * the answer is true once it has no process left under it.
 *
 * Everything it is about to end is remembered first. When that takes longer than
 * this waits, the worker is gone afterwards and its processes hang under nobody,
 * so only that record still tells the next caller to go on waiting for them.
 */
export function endSilentWorker(
  record: { pid?: number; identity?: string | null; fenced?: number },
  system: {
    /** This process, which is never signalled. */
    self: number;
    identity: (pid: number) => string | null;
    list: () => ListedProcess[] | null;
    /** Signals a process, or with a negative id a process group. */
    signal: (pid: number, signal: "SIGSTOP" | "SIGCONT" | "SIGKILL") => void;
    wait: (ms: number) => void;
    /** Keeps what is about to be ended. When it throws, nothing is ended. */
    remember: (left: WorkerProcesses) => void;
  },
): boolean {
  const { pid } = record;
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1 || pid === system.self) return false;
  const send = (target: number, signal: "SIGSTOP" | "SIGCONT" | "SIGKILL"): void => {
    try {
      system.signal(target, signal);
    } catch {
      // It ended meanwhile.
    }
  };
  /** The worker's processes at this moment, without the worker. */
  const below = (): ListedProcess[] | null => {
    const all = system.list();
    if (!all) return null;
    const known = new Set([pid]);
    for (let before = 0; before !== known.size;) {
      before = known.size;
      for (const entry of all) if (known.has(entry.parent)) known.add(entry.pid);
    }
    return all.filter((entry) => entry.pid !== pid && known.has(entry.pid));
  };
  const isTheWorker = (): boolean =>
    typeof record.identity === "string" && system.identity(pid) === record.identity;
  if (!isTheWorker()) {
    // A worker from before the mark does not look at it.
    if (record.fenced !== 1) return false;
    for (let look = 0; look < 10; look++) {
      const left = below();
      if (!left) return false;
      if (left.length === 0) return true;
      system.wait(400);
    }
    return false;
  }
  send(pid, "SIGSTOP");
  // The id cannot change hands while its process is held, so this look settles it.
  if (!isTheWorker()) {
    send(pid, "SIGCONT");
    return false;
  }
  const pids = new Set([pid]);
  const seen: ListedProcess[] = [];
  // A group is ours when a process of ours leads it.
  const groups = new Set<number>();
  const alone = new Set([pid]);
  let listed = true;
  for (let look = 0; look < 10; look++) {
    const found = below();
    if (!found) {
      listed = false;
      break;
    }
    const added = found.filter((entry) => !pids.has(entry.pid));
    if (added.length === 0) break;
    for (const entry of added) pids.add(entry.pid);
    seen.push(...added);
    for (const entry of added) {
      if (entry.group === entry.pid) {
        groups.add(entry.pid);
        send(-entry.pid, "SIGSTOP");
      } else if (!groups.has(entry.group)) {
        alone.add(entry.pid);
        send(entry.pid, "SIGSTOP");
      }
    }
  }
  const named = (entry: ListedProcess): NamedProcess => ({
    pid: entry.pid,
    identity: entry.identity ?? null,
  });
  try {
    system.remember({
      groups: seen.filter((entry) => groups.has(entry.pid)).map(named),
      processes: seen.filter((entry) => !groups.has(entry.pid)).map(named),
    });
  } catch {
    // Its commands end by the mark, as those of an unproven one do.
    for (const target of alone) send(target, "SIGCONT");
    for (const group of groups) send(-group, "SIGCONT");
    return false;
  }
  // Each is held until its one end, so none of these ids can change hands first.
  for (const target of alone) send(target, "SIGKILL");
  for (const group of groups) send(-group, "SIGKILL");
  // Without a look at its processes their own watchdog has to end them, and the
  // next call finds the worker gone.
  if (!listed) return false;
  for (let look = 0; look < 30; look++) {
    const all = system.list();
    if (!all) return false;
    if (!all.some((entry) => pids.has(entry.pid) || groups.has(entry.group))) return true;
    system.wait(100);
  }
  return false;
}
