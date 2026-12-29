/** Ends of a validation command that look the same from outside. */
import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { startUncollectedProcess } from "@orkestrator/protocol/testing/uncollected-process";
import { reviewValidationRunOptions } from "../../../../../tests/playwright-review-validation.js";
import {
  endSilentWorker,
  type ListedProcess,
  listProcesses,
  lostWorkerNote,
  oldRunnerLeftOut,
  processIsAlive,
  processStartedAt,
  readLostWorkerNote,
  reportsFailedGroup,
  reportsTimedOutGroup,
  stoppedAtItsLimit,
  workerIdentity,
  workerIsGone,
  workerLeftNothing,
} from "./validation-worker-ends.js";
import { COMMAND_GUARD } from "./validation-worker.js";
import type { WorkerProcesses } from "./validation-worker-record.js";

const runtimeRequire = createRequire(import.meta.url);

const MINUTE = 60_000;
const end = { exitCode: 130, stopped: false, elapsedMs: 0, timeoutMs: 20 * MINUTE };

test.each([1_000, 10_000, MINUTE, 5 * MINUTE, 20 * MINUTE, 720 * MINUTE])(
  "a browser suite's own stop before a limit of %d ms counts as reaching it",
  (timeoutMs) => {
    // Its configuration loads a moment after the command started.
    for (const loadedAfterMs of [0, timeoutMs / 10]) {
      const { globalTimeout } = reviewValidationRunOptions(
        "line",
        {
          ORKESTRATOR_REVIEW_VALIDATION: "1",
          ORKESTRATOR_VALIDATION_DEADLINE_MS: String(timeoutMs),
        },
        loadedAfterMs,
      );
      const elapsedMs = loadedAfterMs + globalTimeout!;
      expect(stoppedAtItsLimit({ ...end, elapsedMs, timeoutMs })).toBe(true);
    }
  },
);

const RULE = "=".repeat(72);
const banner = (status: string, name: string) => `${RULE}\n${status}  ${name}  (3m 0s)\n${RULE}\n`;
const FULL = "Test capacity queue is full; validation is unavailable";

test("an older runner's report says whether it gave up, met a full queue or could not open it", () => {
  const left = { exitCode: 75, state: "incomplete" };
  const report = (message: string) => `${banner("INCOMPLETE", "root tests")}${message}\n`;
  expect(
    oldRunnerLeftOut({ ...left, output: report("Host capacity wait expired; tests did not run") }),
  ).toBe("expired");
  expect(oldRunnerLeftOut({ ...left, output: report(FULL) })).toBe("full");
  const unopened = { exitCode: 75, state: undefined };
  expect(
    oldRunnerLeftOut({ ...unopened, output: "INCOMPLETE: Test capacity queue is busy; retry\n" }),
  ).toBe("busy");
  // Test output that holds the words, another exit code and another problem do not.
  for (const other of [
    { ...left, output: `expected "${FULL}"\n${FULL}` },
    { ...left, output: report(`(fail) fills the queue\n${FULL}`) },
    { ...left, exitCode: 1, output: report(FULL) },
    { ...left, state: "completed", output: report(FULL) },
    { ...unopened, output: "INCOMPLETE: no space left on device" },
  ]) {
    expect(oldRunnerLeftOut(other)).toBeUndefined();
  }
});

test("a failed group is recognised by its banner or its own line, not by a test's words", () => {
  expect(reportsFailedGroup(banner("FAIL", "unit tests"))).toBe(true);
  expect(reportsFailedGroup("FAIL unit tests finished (1/2, 3.0s)\n")).toBe(true);
  expect(reportsFailedGroup(banner("INCOMPLETE", "unit tests"))).toBe(false);
  expect(reportsFailedGroup("FAIL src/app.test.ts\n(fail) works")).toBe(false);
});

test("a group that its time limit ended is recognised, and one that waited too long is not", () => {
  const fired = (kind: string) => `Group watchdog fired (${kind}) in unit tests.\n`;
  expect(reportsTimedOutGroup(fired("absolute"))).toBe(true);
  expect(reportsTimedOutGroup(fired("no-progress"))).toBe(true);
  expect(reportsTimedOutGroup(fired("waiting"))).toBe(false);
  expect(reportsTimedOutGroup(`expected "${fired("absolute")}"`)).toBe(false);
});

test("what a control says of a lost worker can be read back", () => {
  const at = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
  for (const processEnded of [true, false]) {
    expect(readLostWorkerNote(`lost${lostWorkerNote(at, processEnded)}. Try again`)).toEqual({
      since: "2026-01-02T03:04:05.678Z",
      processEnded,
    });
  }
  expect(readLostWorkerNote("lost. It is gone.")).toBeUndefined();
});

test("a process that ended counts as gone, although nobody collected it", async () => {
  if (process.platform === "win32") return;
  const { pid, parent, stop } = await startUncollectedProcess();
  try {
    expect(processIsAlive(runtimeRequire, pid)).toBe(false);
    expect(process.kill(pid, 0)).toBe(true);
    expect(processIsAlive(runtimeRequire, parent)).toBe(true);
    const listed = listProcesses(runtimeRequire)!;
    expect(listed.find((entry) => entry.pid === parent)?.identity).toBe(
      workerIdentity(runtimeRequire, parent),
    );
    expect(listed.some((entry) => entry.pid === pid)).toBe(false);
  } finally {
    stop();
  }
});

test.skipIf(process.platform === "win32")(
  "a command ends once its worker did, although nobody collected the worker and no mark was left",
  async () => {
    const { pid, parent, stop } = await startUncollectedProcess();
    // Bounded by itself, should the guard fail.
    const guarded = (worker: number) =>
      spawn(
        "bash",
        ["-c", `${COMMAND_GUARD} sleep 30`, "guarded", "", String(worker), "", "/no/such/mark"],
        { detached: true, stdio: "ignore" },
      );
    const [orphan, kept] = [guarded(pid), guarded(parent)];
    try {
      const signal = await new Promise((resolve) => orphan.once("exit", (_c, by) => resolve(by)));
      expect(signal).toBe("SIGKILL");
      expect(kept.exitCode ?? kept.signalCode).toBeNull();
    } finally {
      for (const shell of [orphan, kept]) {
        if (shell.exitCode === null && shell.signalCode === null)
          process.kill(-shell.pid!, "SIGKILL");
      }
      stop();
    }
  },
);

/** Linux's record of processes, with files that cannot be read. */
function procfs(stats: Record<string, string | { code: string; uid?: number }>) {
  const fail = (code: string) => {
    throw Object.assign(new Error(code), { code });
  };
  return ((name: string) => {
    if (name !== "node:fs") return runtimeRequire(name);
    return {
      readdirSync: () => ["self", ...Object.keys(stats)],
      readFileSync: (file: string) => {
        if (file.endsWith("boot_id")) return "boot\n";
        const found = stats[file.split("/")[2]!]!;
        return typeof found === "string" ? found : fail(found.code);
      },
      statSync: (file: string) => ({
        uid: (stats[file.split("/")[2]!] as { uid?: number }).uid ?? process.getuid?.(),
      }),
    };
  }) as unknown as NodeJS.Require;
}
const statLine = (parent: number, group: number, state = "S") =>
  `7 (a) b) ${state} ${parent} ${group} ${Array(16).fill(0).join(" ")} 4711 0`;

test("on Linux a process that cannot be read makes the list unknown, unless it ended or is another user's", () => {
  const listed = [{ pid: 7, parent: 1, group: 7, identity: "boot:4711" }];
  const others = { "8": statLine(1, 8, "Z"), "9": { code: "ENOENT" }, "10": { code: "ESRCH" } };
  const list = (more: Parameters<typeof procfs>[0]) =>
    listProcesses(procfs({ "7": statLine(1, 7), ...others, ...more }), "linux");
  expect(list({})).toEqual(listed);
  expect(list({ "11": { code: "EIO" } })).toBeNull();
  if (process.platform === "win32") return;
  expect(list({ "11": { code: "EACCES" } })).toBeNull();
  expect(list({ "11": { code: "EACCES", uid: process.getuid!() + 1 } })).toEqual(listed);
});

/** A made-up system: its processes, and every signal it was sent. */
function system(processes: ListedProcess[]) {
  const table = new Map(processes.map((entry) => [entry.pid, entry]));
  const held = new Set<number>();
  const sent: Array<[number, string]> = [];
  const fake = {
    table,
    held,
    sent,
    /** What still runs does this whenever the table is read. */
    meanwhile: () => {},
    self: fakePid(99),
    identity: (pid: number) => (table.has(pid) ? `born-${pid}` : null),
    list: (): ListedProcess[] | null => {
      fake.meanwhile();
      return [...table.values()];
    },
    signal: (target: number, signal: "SIGSTOP" | "SIGCONT" | "SIGKILL") => {
      sent.push([target, signal]);
      for (const entry of table.values()) {
        if (target < 0 ? entry.group !== -target : entry.pid !== target) continue;
        if (signal === "SIGKILL") table.delete(entry.pid);
        else if (signal === "SIGSTOP") held.add(entry.pid);
        else held.delete(entry.pid);
      }
    },
    wait: () => {},
    /** What it was told to keep, each time before anything was ended. */
    remembered: [] as WorkerProcesses[],
    remember: (left: WorkerProcesses) => {
      expect(sent.some(([, signal]) => signal === "SIGKILL")).toBe(false);
      fake.remembered.push(left);
    },
    startedAt: (_pid: number): number | null => 0,
  };
  return fake;
}
const [WORKER, SHELL, CHILD, STRAY, LATE] = [1, 2, 3, 4, 5].map((n) => fakePid(n)) as [
  number,
  number,
  number,
  number,
  number,
];
const worker = { pid: WORKER, parent: 1, group: WORKER };
const shell = { pid: SHELL, parent: WORKER, group: SHELL };
const child = { pid: CHILD, parent: SHELL, group: SHELL };
/** Somebody else's, in a group of its own. */
const stray = { pid: STRAY, parent: 1, group: STRAY };
const mine = { pid: WORKER, identity: `born-${WORKER}`, fenced: 1 };

test("a silent worker is held first, and ends with everything it started and nothing else", () => {
  const host = system([worker, shell, child, stray]);
  expect(endSilentWorker(mine, host)).toBe(true);
  expect(host.sent[0]).toEqual([WORKER, "SIGSTOP"]);
  expect([...host.table.keys()]).toEqual([STRAY]);
  expect(host.sent.some(([target]) => Math.abs(target) === STRAY)).toBe(false);
  // Everything is held before the first of them is killed.
  const kills = host.sent.findIndex(([, signal]) => signal === "SIGKILL");
  expect(host.sent.slice(kills).every(([, signal]) => signal === "SIGKILL")).toBe(true);
});

test("a command it starts up to the last moment is found as well", () => {
  const host = system([worker]);
  // The shell, not yet held at the first look, starts one more in its own group.
  host.table.set(SHELL, shell);
  host.meanwhile = () => {
    if (host.table.has(SHELL) && !host.held.has(SHELL))
      host.table.set(LATE, { pid: LATE, parent: SHELL, group: LATE });
  };
  expect(endSilentWorker(mine, host)).toBe(true);
  expect(host.table.size).toBe(0);
  expect(host.sent).toContainEqual([-LATE, "SIGKILL"]);
});

test("a process that is not proven to be the worker gets no signal", () => {
  for (const identity of [null, undefined, "born-earlier"]) {
    const host = system([worker, shell]);
    expect(endSilentWorker({ ...mine, identity }, host)).toBe(false);
    expect(host.sent).toEqual([]);
    // Its commands ended by the mark: it can do nothing more, whoever it is.
    host.table.delete(SHELL);
    expect(endSilentWorker({ ...mine, identity }, host)).toBe(true);
    // An older worker does not know the mark.
    expect(endSilentWorker({ ...mine, identity, fenced: undefined }, host)).toBe(false);
    expect(host.sent).toEqual([]);
  }
});

test("an id that changed hands just before the first signal is let go again", () => {
  const host = system([worker]);
  let looks = 0;
  host.identity = () => (++looks === 1 ? mine.identity : "born-later");
  expect(endSilentWorker(mine, host)).toBe(false);
  expect(host.sent).toEqual([
    [WORKER, "SIGSTOP"],
    [WORKER, "SIGCONT"],
  ]);
});

test("it never ends itself, an unknown process or one it cannot see the end of", () => {
  const host = system([worker]);
  for (const pid of [undefined, 0, 1, -5, host.self]) {
    expect(endSilentWorker({ ...mine, pid }, host)).toBe(false);
  }
  expect(host.sent).toEqual([]);
  expect(endSilentWorker(mine, { ...host, list: () => null })).toBe(false);
  const stuck = system([worker]);
  expect(endSilentWorker(mine, { ...stuck, signal: () => {} })).toBe(false);
});

test("what a worker leaves behind is on record before it ends, and holds its work until it ended", () => {
  const named = ({ pid }: ListedProcess) => ({ pid, identity: `born-${pid}` });
  const [first, second, other] = [shell, child, stray].map((entry) => ({
    ...entry,
    identity: `born-${entry.pid}`,
  })) as [ListedProcess, ListedProcess, ListedProcess];
  const host = system([worker, first, second, other]);
  const { signal } = host;
  // The command cannot be ended yet, as one that waits for a disk.
  host.signal = (target, kind) => {
    if (kind !== "SIGKILL" || target === WORKER) signal(target, kind);
  };
  expect(endSilentWorker(mine, host)).toBe(false);
  expect(host.table.has(WORKER)).toBe(false);
  expect(host.remembered).toEqual([{ groups: [named(shell)], processes: [named(child)] }]);
  // The worker is gone now, but its command is not.
  const record = { ...host.remembered[0]!, at: 1 };
  expect(workerLeftNothing(record, host)).toBe(false);
  expect(workerLeftNothing(record, { ...host, list: () => null })).toBe(false);
  host.table.delete(SHELL);
  expect(workerLeftNothing(record, host)).toBe(false);
  host.table.delete(CHILD);
  expect(workerLeftNothing(record, host)).toBe(true);
  // Another process that got one of the ids is not the command.
  host.table.set(SHELL, { ...shell, identity: "born-later" });
  host.table.set(CHILD, { ...child, group: STRAY, identity: "born-later" });
  expect(workerLeftNothing(record, host)).toBe(true);
});

test("nothing is ended when what is left could not be put on record", () => {
  const host = system([worker, shell, child]);
  host.remember = () => {
    throw new Error("The disk is full");
  };
  expect(endSilentWorker(mine, host)).toBe(false);
  expect(host.table.size).toBe(3);
  expect(host.held.size).toBe(0);
});

test("a command whose shell ended, and its watchdog with it, is ended when it is the recorded one", () => {
  const record = { groups: [{ pid: SHELL, identity: "x" }], processes: [], at: 1_000 };
  const host = system([child]);
  host.startedAt = () => 1_001;
  expect(workerLeftNothing(record, host)).toBe(false);
  expect(host.sent).toEqual([]);
  host.startedAt = () => 1_000;
  expect(workerLeftNothing(record, host)).toBe(false);
  expect(host.sent).toEqual([[-SHELL, "SIGKILL"]]);
  expect(workerLeftNothing(record, host)).toBe(true);
});

test("a worker keeps its identity when the system's time zone changes", () => {
  // A small container image may come without it.
  if (spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)]).status !== 0) return;
  const before = process.env.TZ;
  try {
    const seen = ["UTC", "ABC-5:45", "XYZ8"].map((zone) => {
      process.env.TZ = zone;
      return [
        workerIdentity(runtimeRequire, process.pid, "darwin"),
        processStartedAt(runtimeRequire, process.pid, "darwin"),
      ];
    });
    expect(seen[0]![0]).toBeString();
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("a process's start is read on this system", () => {
  const startedAt = processStartedAt(runtimeRequire, process.pid);
  if (startedAt === null) return;
  expect(Math.abs(Date.now() - process.uptime() * 1_000 - startedAt)).toBeLessThan(5_000);
});

test("a worker is gone only when that is certain", () => {
  const look = { alive: () => true, identity: () => null, startedAt: () => null };
  const silent = (ms: number) => ({ pid: 1, heartbeat: Date.now() - ms });
  const dead = { ...look, alive: () => false };
  expect(workerIsGone(silent(MINUTE), dead)).toBe(true);
  // Its commands' watchdog needs a moment as well.
  expect(workerIsGone(silent(1_000), dead)).toBe(false);
  expect(workerIsGone(silent(MINUTE), look)).toBe(false);
  // Another process has its id: by its identity, or without one by its start.
  const named = { ...silent(MINUTE), identity: "then" };
  expect(workerIsGone(named, { ...look, identity: () => "now" })).toBe(true);
  expect(workerIsGone(named, { ...look, identity: () => "then" })).toBe(false);
  const since = (ms: number) => ({ ...look, startedAt: () => Date.now() - ms });
  expect(workerIsGone(silent(MINUTE), since(30_000))).toBe(true);
  expect(workerIsGone(silent(MINUTE), since(2 * MINUTE))).toBe(false);
  // It never wrote a state of its own.
  expect(workerIsGone({ heartbeat: Date.now() - MINUTE }, look)).toBe(true);
  expect(workerIsGone({ heartbeat: Date.now() - 10_000 }, look)).toBe(false);
});

test("an interrupt long before the limit, a stop from outside and any other end do not", () => {
  expect(stoppedAtItsLimit({ ...end, elapsedMs: 19 * MINUTE - 1 })).toBe(false);
  const late = { ...end, elapsedMs: 19.5 * MINUTE };
  expect(stoppedAtItsLimit(late)).toBe(true);
  expect(stoppedAtItsLimit({ ...late, stopped: true })).toBe(false);
  for (const exitCode of [0, 1, 75, null]) {
    expect(stoppedAtItsLimit({ ...late, exitCode })).toBe(false);
  }
});
