/**
 * Review validation worker: one whose process is there but does nothing. Each
 * test freezes the worker it started itself, by the process id in that worker's
 * own state, and old age is written into the state instead of waited for.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createHostTestScheduler } from "@orkestrator/protocol/node/host-test-scheduler";
import {
  newReviewValidationRun,
  REVIEW_VALIDATION_WORKER_LOST,
  REVIEW_VALIDATION_WORKER_SILENT_MS,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { processIsAlive, readLostWorkerNote, workerIdentity } from "./validation-worker-ends.js";
import { createWorkerRecords } from "./validation-worker-record.js";
import { REVIEW_VALIDATION_WORKER } from "./validation-worker.js";
import {
  cleanupReviewValidationFixtures,
  command,
  control,
  cooperativeFixture,
  fixture,
  observeUntil,
  workersDirectory,
} from "./validation-worker-test-support.js";
import { WORKSPACE_LOCK_LOOKS } from "./workspace-lock.js";
import { shellWord, waitForFileCommand } from "../../../../../tests/helpers/fake-script-wait.js";

setDefaultTimeout(60_000);
const runtimeRequire = createRequire(import.meta.url);
/** Each frozen process and its identity: once it ended, another one can get its id. */
const frozen = new Map<number, { identity: string; group: boolean; guard: ChildProcess }>();
/**
 * Wakes the process should this one be killed before it does. A stopped process
 * counts no time, and its own watchdog can be stopped with it. The guard's input
 * ends with this process, however that ends, and the guard has a group of its own.
 */
const guardFrozen = (pid: number, identity: string, group: boolean) => {
  const guard = spawn(
    process.execPath,
    [
      "-e",
      `import { createRequire } from "node:module";
       import { workerIdentity } from ${JSON.stringify(path.join(import.meta.dir, "validation-worker-ends.ts"))};
       for await (const _ of Bun.stdin.stream()) {}
       const known = workerIdentity(createRequire(${JSON.stringify(import.meta.url)}), ${pid});
       if (known === ${JSON.stringify(identity)}) process.kill(${group ? -pid : pid}, "SIGCONT");`,
    ],
    { detached: true, stdio: ["pipe", "ignore", "ignore"] },
  );
  guard.unref();
  return guard;
};
const noteFrozen = (pid: number, group = false) => {
  const identity = workerIdentity(runtimeRequire, pid);
  if (identity === null) throw new Error(`Process ${pid} cannot be named, so it is not frozen`);
  frozen.set(pid, { identity, group, guard: guardFrozen(pid, identity, group) });
};
const freeze = (pid: number, group = false) => {
  noteFrozen(pid, group);
  process.kill(group ? -pid : pid, "SIGSTOP");
};
const wake = (pid: number) => {
  const known = frozen.get(pid);
  frozen.delete(pid);
  if (known && workerIdentity(runtimeRequire, pid) === known.identity)
    process.kill(known.group ? -pid : pid, "SIGCONT");
  known?.guard.kill("SIGKILL");
};
afterEach(async () => {
  for (const pid of frozen.keys()) wake(pid);
  await cleanupReviewValidationFixtures();
});

const SHORT_WAIT = { ORKESTRATOR_VALIDATION_STOP_WAIT_MS: "1000" };
/**
 * Says which process it is, and then runs until it is ended. A frozen worker
 * ends nothing, so it also ends by itself, should the test stop meanwhile.
 */
const ENDLESS = `echo $$ > .orkestrator/endless; ${waitForFileCommand(".orkestrator/never-written", ".orkestrator")}`;

const directoryOf = (root: string, run: ReviewValidationRun) =>
  path.join(root, ".orkestrator", "review-artifacts", run.id);
const stateOf = (root: string, run: ReviewValidationRun) =>
  JSON.parse(readFileSync(path.join(directoryOf(root, run), "state.json"), "utf8")) as {
    pid: number;
    identity: string | null;
    heartbeat: number;
    run: ReviewValidationRun;
  };
const isRunning = (pid: number) => processIsAlive(runtimeRequire, pid);

async function until(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out");
    await Bun.sleep(20);
  }
}

/** The process id a command of this run wrote down. */
async function processIn(root: string, name: string): Promise<number> {
  const file = path.join(root, ".orkestrator", name);
  await until(() => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"));
  const pid = Number(readFileSync(file, "utf8"));
  expect(isRunning(pid)).toBe(true);
  return pid;
}

/** Starts a run whose first command never ends, and freezes its worker. */
async function frozenRun(commands = [command("endless", ENDLESS, { timeoutMs: 60_000 })]) {
  const { root, run } = await fixture(commands);
  await control(root, run);
  const running = await processIn(root, "endless");
  // The command can speak before its worker has recorded it. The next heartbeat
  // comes after that, so what is frozen is a worker that knows its command.
  const spoken = Date.now();
  await until(() => stateOf(root, run).heartbeat > spoken);
  const { pid, identity } = stateOf(root, run);
  expect(workerIdentity(runtimeRequire, pid)).toBe(identity);
  freeze(pid);
  /** Makes the worker silent for this long. */
  const silentFor = (ms: number) =>
    writeFileSync(
      path.join(directoryOf(root, run), "state.json"),
      JSON.stringify({ ...stateOf(root, run), heartbeat: Date.now() - ms }),
    );
  return { root, run, pid, silentFor, running };
}

test("one that hangs says since when, and that its process is still there", async () => {
  const { root, run, silentFor } = await frozenRun();
  silentFor(40_000);
  const { heartbeat } = stateOf(root, run);
  const error = await control(root, run, "status").catch((reason: Error) => reason);
  expect((error as Error).message).toStartWith(REVIEW_VALIDATION_WORKER_LOST);
  expect(readLostWorkerNote((error as Error).message)).toEqual({
    since: new Date(heartbeat).toISOString(),
    processEnded: false,
  });
});

test("stopping the run ends a worker that hangs, and the command it had running", async () => {
  const { root, run, pid, running } = await frozenRun([
    command("endless", ENDLESS, { timeoutMs: 60_000 }),
    command("after", "printf no > after", { dependsOn: ["endless"] }),
  ]);
  const cancelled = await control(root, run, "cancel", SHORT_WAIT);
  expect(cancelled.status).toBe("cancelled");
  expect(isRunning(pid)).toBe(false);
  expect(isRunning(running)).toBe(false);
  expect(existsSync(path.join(root, "after"))).toBe(false);
  // The workspace is free for the next run.
  expect(existsSync(path.join(root, ".orkestrator/review-artifacts/.validation-lock"))).toBe(false);
});

test("stopping one command works as well, and says which one was stopped", async () => {
  const { root, run, pid, running } = await frozenRun();
  const stopped = await control(root, run, "stop-command", SHORT_WAIT, "endless");
  expect(stopped).toMatchObject({
    status: "cancelled",
    error: "The validation worker did not answer and was ended",
    results: [{ id: "endless", status: "incomplete" }],
  });
  expect(stopped.results[0]!.limitation).toStartWith("Stopped by the user");
  expect(isRunning(pid)).toBe(false);
  expect(isRunning(running)).toBe(false);
});

test("a worker that is only slow to answer is not ended", async () => {
  const { root, run, pid } = await frozenRun();
  const stopping = control(root, run, "cancel", { ORKESTRATOR_VALIDATION_STOP_WAIT_MS: "8000" });
  await until(() => existsSync(path.join(directoryOf(root, run), "cancel")));
  wake(pid);
  const cancelled = await stopping;
  // It obeyed and said so itself.
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.error ?? "").not.toContain("uncertain");
  expect(existsSync(path.join(directoryOf(root, run), "fenced"))).toBe(false);
});

/** What the worker said of itself outside the workspace. */
const recordsIn = (root: string) =>
  createWorkerRecords(runtimeRequire, workersDirectory(realpathSync(root)));
const forgetWorker = (root: string, run: ReviewValidationRun) =>
  recordsIn(root).forget(realpathSync(directoryOf(root, run)));

/** Takes the proof that this process is the worker away. */
function unproven(root: string, run: ReviewValidationRun, more: object = {}) {
  forgetWorker(root, run);
  writeFileSync(
    path.join(directoryOf(root, run), "state.json"),
    JSON.stringify({ ...stateOf(root, run), ...more }),
  );
}

test.each([
  ["cannot be named", { identity: null }],
  // Whoever can write to the workspace can write this, for any process.
  ["only the workspace's state names", {}],
])("a process that %s is never signalled, and the stop works all the same", async (_name, more) => {
  const { root, run, pid, running } = await frozenRun();
  unproven(root, run, more);
  // The mark ends the command, and the worker as soon as it wakes.
  expect((await control(root, run, "cancel", SHORT_WAIT)).status).toBe("cancelled");
  expect(isRunning(running)).toBe(false);
  expect(isRunning(pid)).toBe(true);
  wake(pid);
  await until(() => !isRunning(pid));
  expect(stateOf(root, run).run.status).toBe("cancelled");
});

test("another run takes the workspace from it without a signal, and its place in the queue as well", async () => {
  const exclusive = { resources: ["workspace:build"], timeoutMs: 60_000 };
  const { root, run, pid, running, silentFor } = await frozenRun([
    command("endless", ENDLESS, exclusive),
  ]);
  forgetWorker(root, run);
  silentFor(REVIEW_VALIDATION_WORKER_SILENT_MS + 60_000);
  const next = newReviewValidationRun(`review-validation-${crypto.randomUUID()}`, {
    ...run.plan,
    commands: [command("next", "printf next", exclusive)],
  });
  // The looks that tell a hanging worker from a machine that slept, without the wait.
  const impatient = REVIEW_VALIDATION_WORKER.replace(
    JSON.stringify(WORKSPACE_LOCK_LOOKS),
    JSON.stringify({ lookMs: 10, silentLooks: 2 }),
  );
  expect(impatient).not.toBe(REVIEW_VALIDATION_WORKER);
  await control(root, next, "start", {}, undefined, impatient);
  const ended = await observeUntil(
    root,
    next,
    (seen) => !["planned", "running"].includes(seen.status),
    30_000,
  );
  expect(ended.results[0]).toMatchObject({ status: "passed" });
  expect(isRunning(running)).toBe(false);
  expect(isRunning(pid)).toBe(true);
});

test("a run is not settled while a command of its lost worker still runs", async () => {
  const { root, run, pid, running, silentFor } = await frozenRun();
  // Held with its watchdog, so nothing ends it for now.
  freeze(running, true);
  process.kill(pid, "SIGKILL");
  await until(() => !isRunning(pid));
  silentFor(60_000);
  await expect(control(root, run, "cancel", SHORT_WAIT)).rejects.toThrow(
    "Validation control failed",
  );
  expect(stateOf(root, run).run.status).toBe("running");
  wake(running);
  await until(() => !isRunning(running));
  expect((await control(root, run, "cancel", SHORT_WAIT)).status).toBe("cancelled");
});

test("a worker held just before it writes its state does not bring the settled run back", async () => {
  const { root, run } = await fixture([command("endless", ENDLESS, { timeoutMs: 60_000 })]);
  const held = path.join(root, ".orkestrator", "held");
  // It holds itself between its last look for the mark and the write, once told to.
  const holding = `
    const files = require("node:fs");
    const { renameSync } = files;
    files.renameSync = (from, to) => {
      if (String(to).endsWith("/state.json") && files.existsSync(input.root + "/.orkestrator/hold") && !files.existsSync(input.root + "/.orkestrator/held")) {
        files.writeFileSync(input.root + "/.orkestrator/held", "");
        process.kill(process.pid, "SIGSTOP");
      }
      return renameSync(from, to);
    };
    ${REVIEW_VALIDATION_WORKER}`;
  await control(root, run, "start", {}, undefined, holding);
  const running = await processIn(root, "endless");
  const { pid } = stateOf(root, run);
  noteFrozen(pid);
  writeFileSync(path.join(root, ".orkestrator", "hold"), "");
  await until(() => existsSync(held));
  forgetWorker(root, run);
  expect((await control(root, run, "cancel", SHORT_WAIT)).status).toBe("cancelled");
  expect(isRunning(running)).toBe(false);
  const settled = readFileSync(path.join(directoryOf(root, run), "state.json"), "utf8");
  wake(pid);
  await until(() => !isRunning(pid));
  expect(readFileSync(path.join(directoryOf(root, run), "state.json"), "utf8")).toBe(settled);
});

test("one from before the mark that cannot be proven either keeps its run", async () => {
  const { root, run, pid } = await frozenRun();
  unproven(root, run, { fenced: undefined, identity: null });
  await expect(control(root, run, "cancel", SHORT_WAIT)).rejects.toThrow(
    "Validation control failed",
  );
  expect(isRunning(pid)).toBe(true);
  expect(stateOf(root, run).run.status).toBe("running");
});

test("one that wakes after its work was given away does nothing more", async () => {
  const { root, run, pid, running } = await frozenRun([
    command("endless", ENDLESS, { timeoutMs: 60_000 }),
    command("after", "printf no > after", { dependsOn: ["endless"] }),
  ]);
  const given = JSON.stringify({ ...stateOf(root, run), given: "away" });
  writeFileSync(path.join(directoryOf(root, run), "state.json"), given);
  writeFileSync(path.join(directoryOf(root, run), "fenced"), "");
  wake(pid);
  await until(() => !isRunning(pid) && !isRunning(running));
  expect(existsSync(path.join(root, "after"))).toBe(false);
  expect(readFileSync(path.join(directoryOf(root, run), "state.json"), "utf8")).toBe(given);
});

test("a command whose worker was replaced while its shell started never begins", async () => {
  const { root, run } = await fixture([command("late", "printf no > late")]);
  await mkdir(directoryOf(root, run), { recursive: true });
  // The login scripts take a while, and the mark appears meanwhile.
  await writeFile(
    path.join(root, ".bash_profile"),
    `echo $$ > ${shellWord(path.join(root, ".orkestrator/shell"))}\n` +
      `${waitForFileCommand(shellWord(path.join(directoryOf(root, run), "fenced")), shellWord(directoryOf(root, run)))}\n`,
  );
  await control(root, run, "start", { HOME: root });
  const shell = await processIn(root, "shell");
  const { pid } = stateOf(root, run);
  freeze(pid);
  writeFileSync(path.join(directoryOf(root, run), "fenced"), "");
  await until(() => !isRunning(shell));
  expect(existsSync(path.join(root, "late"))).toBe(false);
});

describe("a suite with a failed group and one the machine has no room for", () => {
  const scripts = {
    "groups.ts": `import { createTestAdmission } from __MODULE__;
const admission = createTestAdmission(import.meta.dir, process.env, console.log);
const group = (name, workers, status) => admission.run({ name, command: "unused", args: [], workers }, async () => ({ status }));
const results = await Promise.all([group("small", 1, 1), group("large", 8, 0)]);
admission.close(); process.exitCode = results.some(result => result.status !== 0) ? 1 : 0;
`,
  };
  const hasEnded = (run: ReviewValidationRun) => !["planned", "running"].includes(run.status);
  const withSuite = async (
    extra: Parameters<typeof command>[2],
    check: (root: string, run: ReviewValidationRun) => Promise<void>,
  ) => {
    const { root, run } = await cooperativeFixture(
      [command("groups", "bun groups.ts", { weight: 2, timeoutMs: 60_000, ...extra })],
      scripts,
    );
    const scheduler = createHostTestScheduler({
      directory: path.join(root, ".orkestrator", "scheduler"),
      workers: 8,
      memoryMiB: 16_384,
      // The first to open the queue sets its size, which this machine would cap.
      hardware: { cores: 8, memoryMiB: 32_768 },
    });
    // One slot stays free: enough for the small group, never for the large one.
    const blocker = scheduler.enqueue({ owner: "b".repeat(64), workers: 7, memoryMiB: 1 });
    try {
      await control(root, run, "start", { ORKESTRATOR_TEST_FAILURE_WAIT_MS: "300" });
      await check(root, run);
    } finally {
      scheduler.release(blocker);
      scheduler.close();
    }
  };

  test("ends for its failure when somebody waits to repair it", async () => {
    await withSuite({ endsForFailure: true }, async (root, run) => {
      const ended = await observeUntil(root, run, hasEnded, 20_000);
      expect(ended.results[0]).toMatchObject({ status: "failed" });
      expect(ended.results[0]!.limitation).toContain("the machine had no room for them");
      expect(ended.results[0]!.limitation).toContain("another one failed");
      expect(await readFile(path.join(root, ended.results[0]!.stdoutPath!), "utf8")).toContain(
        "small",
      );
    });
  });

  test("goes on waiting when nobody does, so that the other group runs at all", async () => {
    await withSuite({}, async (root, run) => {
      await observeUntil(root, run, (next) => next.results[0]!.startedAt !== undefined, 20_000);
      // Far more than the wait after which the test above ends it.
      await Bun.sleep(3_000);
      expect(await control(root, run, "status")).toMatchObject({ status: "running" });
      await control(root, run, "cancel");
    });
  });
});
