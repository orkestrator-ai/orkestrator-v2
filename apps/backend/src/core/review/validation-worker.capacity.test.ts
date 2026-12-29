// Review validation worker: what a command keeps, reports and teaches the queue
// when the machine is full, when its time limit ends it, and when its worker dies.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { Database } from "bun:sqlite";
import { createHostTestScheduler } from "@orkestrator/protocol/node/host-test-scheduler";
import {
  isReviewValidationRun,
  newReviewValidationRun,
  REVIEW_VALIDATION_WORKER_LOST,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { capacityWaitOf } from "../test-selection/capacity.js";
import { REVIEW_VALIDATION_WORKER, validationControlRequest } from "./validation-worker.js";
import { workerIdentity } from "./validation-worker-ends.js";
import {
  cleanupReviewValidationFixtures,
  command,
  completed,
  control,
  cooperativeFixture,
  fixture,
  observeUntil,
  waitFor,
} from "./validation-worker-test-support.js";

setDefaultTimeout(60_000);
afterEach(cleanupReviewValidationFixtures);

const schedulerDirectory = (root: string) => path.join(root, ".orkestrator", "scheduler");
const schedulerFor = (root: string, workers = 1) =>
  createHostTestScheduler({
    directory: schedulerDirectory(root),
    workers,
    memoryMiB: 64,
  });
const statePath = (root: string, run: ReviewValidationRun) =>
  path.join(root, ".orkestrator", "review-artifacts", run.id, "state.json");

test("a waiting command names who holds the slots, and says how long it waited when it gives up", async () => {
  const { root, run } = await fixture([
    command("first", "true"),
    // The rest of the run does not wait for the whole limit again.
    command("second", "printf second"),
  ]);
  const scheduler = schedulerFor(root);
  const holder = scheduler.enqueue({
    owner: "b".repeat(64),
    workers: 1,
    memoryMiB: 64,
    label: "Checkout redesign",
  });
  try {
    await control(root, run, "start", { ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "2000" });
    const waiting = await observeUntil(
      root,
      run,
      (next) => next.results[0]!.queueWait !== undefined,
      5_000,
    );
    expect(waiting.results[0]!.queueWait).toMatchObject({
      kind: "slots",
      usedWorkers: 1,
      totalWorkers: 1,
      holders: [{ name: "Checkout redesign", workers: 1, commands: 1 }],
    });
    const done = await completed(root, run);
    for (const result of done.results) {
      expect(result).toMatchObject({
        status: "incomplete",
        limitation: "Host capacity wait expired; command did not run",
        stdoutPath: null,
      });
      expect(result.queueWait).toBeUndefined();
    }
    expect(done.results[0]!.capacityWaitMs).toBeGreaterThanOrEqual(2_000);
  } finally {
    scheduler.release(holder);
    scheduler.close();
  }
});

test("once one wait ran out, the rest of the run shares one more", async () => {
  const { root, run } = await fixture(
    // Two at a time, so the last pair asks only after that time is over.
    Array.from({ length: 6 }, (_, index) =>
      command(`check-${index}`, `printf ${index}`, { weight: 2 }),
    ),
  );
  const scheduler = schedulerFor(root);
  const holder = scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 64 });
  try {
    const done = await waitFor(root, run, 20_000, { ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "2000" });
    expect(done.results.map((result) => result.limitation)).toEqual(
      Array.from({ length: 6 }, () => "Host capacity wait expired; command did not run"),
    );
    // Each on a limit of its own would have waited for all of it.
    for (const result of done.results.slice(4)) expect(result.capacityWaitMs).toBeLessThan(2_000);
  } finally {
    scheduler.release(holder);
    scheduler.close();
  }
});

/** Every place in the queue is taken; the result empties it again. */
function fillQueue(root: string) {
  const scheduler = schedulerFor(root);
  const tickets = Array.from({ length: 256 }, () =>
    scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 1 }),
  );
  scheduler.close();
  return () => {
    // One statement empties the queue; 256 releases would admit 256 times.
    const queue = new Database(path.join(schedulerDirectory(root), "queue.sqlite"));
    queue.exec("PRAGMA busy_timeout=5000");
    queue.query(`DELETE FROM jobs WHERE id IN (${tickets.map(() => "?").join()})`).run(...tickets);
    queue.close();
  };
}

test("a full queue makes a command wait instead of failing it", async () => {
  const { root, run } = await fixture([command("check", "printf ran")]);
  const empty = fillQueue(root);
  try {
    await control(root, run, "start");
    const waiting = await observeUntil(
      root,
      run,
      (next) => next.results[0]!.queueReason !== undefined,
      5_000,
    );
    expect(waiting.results[0]).toMatchObject({
      status: "queued",
      queueReason: "Waiting for a place in this machine's test queue, which is full",
    });
  } finally {
    empty();
  }
  expect((await completed(root, run)).results[0]!.status).toBe("passed");
});

test("a queue another process keeps locked makes a command wait, and it runs once", async () => {
  const { root, run } = await fixture([command("check", "printf x >> .orkestrator/ran")]);
  schedulerFor(root).close();
  const holder = new Database(path.join(schedulerDirectory(root), "queue.sqlite"));
  holder.exec("BEGIN IMMEDIATE");
  try {
    await control(root, run, "start");
    const waiting = await observeUntil(
      root,
      run,
      (next) => next.results[0]!.queueReason !== undefined || next.status !== "running",
      10_000,
    );
    expect(waiting.results[0]).toMatchObject({
      status: "queued",
      queueReason: "Waiting for this machine's test queue, which is busy",
    });
  } finally {
    holder.exec("ROLLBACK");
    holder.close();
  }
  expect((await completed(root, run)).results[0]!.status).toBe("passed");
  expect(await readFile(path.join(root, ".orkestrator", "ran"), "utf8")).toBe("x");
});

/** How a runner from before the `queueExpired` mark ends, with this in its report. */
const olderRunner = (report: string) =>
  cooperativeFixture([command("suite", "bun suite.ts", { weight: 2, timeoutMs: 10_000 })], {
    "suite.ts": `import { writeFileSync } from "node:fs";
writeFileSync(process.env.ORKESTRATOR_VALIDATION_SCHEDULER_STATE!, JSON.stringify({ version: 1, timing: "wall", state: "incomplete", heartbeat: Date.now(), executionMs: 0, queuedMs: 1200 }));
console.log(${JSON.stringify(report)});
process.exitCode = 75;
`,
  });
const RULE = "=".repeat(72);
const GAVE_UP = "Host capacity wait expired; tests did not run";
const NO_COUNT = "Tests: no Bun test summary in this group's output";

test("an older runner that gave up waiting for the machine is a wait, not a failed run", async () => {
  const { root, run } = await olderRunner(
    `\n${RULE}\nINCOMPLETE  root tests  (120m 0s)\n${RULE}\n${NO_COUNT}\n${GAVE_UP}\n\nFailing groups: root tests`,
  );
  const [result] = (await completed(root, run)).results;
  expect(result!.limitation).toStartWith("Host capacity wait expired");
  // It ran out of its own two hours, not of the worker's twelve.
  expect(result!.capacityWaitMs).toBe(2 * 60 * 60_000);
});

test.each([
  ["a runner that could not work", "INCOMPLETE: no space left on device"],
  ["a test that prints the words", `expected "${GAVE_UP}"\n${GAVE_UP}`],
  [
    "a group that ran before it broke",
    `${RULE}\nINCOMPLETE  root tests  (3m 0s)\n${RULE}\n${NO_COUNT}\n(fail) reads the queue\n${GAVE_UP}`,
  ],
])("the same exit code from %s is not taken for a wait", async (_name, report) => {
  const { root, run } = await olderRunner(report);
  const done = await completed(root, run);
  expect(done.results[0]).toMatchObject({ status: "incomplete", exitCode: 75 });
  expect(done.results[0]!.limitation).toContain("(exit 75)");
  expect(capacityWaitOf(done.results[0]!, done)).toBeUndefined();
});

/** A repository's own runner, which queues its groups itself and notes each start. */
const cooperativeSuite = () =>
  cooperativeFixture([command("suite", "bun suite.ts", { weight: 2, timeoutMs: 10_000 })], {
    "suite.ts": `import { appendFileSync } from "node:fs";
import { createTestAdmission } from __MODULE__;
const admission = createTestAdmission(import.meta.dir, process.env, console.log);
const result = await admission.run({ name: "group", command: "unused", args: [], workers: 1 }, async () => { appendFileSync(".orkestrator/ran", "x"); return { status: 0 }; });
admission.close(); process.exitCode = result.status ?? 1;
`,
  });

test("a full queue makes a cooperative runner wait too, and it runs once", async () => {
  const { root, run } = await cooperativeSuite();
  const empty = fillQueue(root);
  try {
    await control(root, run, "start");
    const waiting = await observeUntil(
      root,
      run,
      (next) => next.results[0]!.queueReason !== undefined,
      20_000,
    );
    expect(waiting.results[0]).toMatchObject({
      status: "queued",
      queueReason: "Waiting for a place in this machine's test queue, which is full",
    });
  } finally {
    empty();
  }
  expect((await completed(root, run)).results[0]!.status).toBe("passed");
  expect(await readFile(path.join(root, ".orkestrator", "ran"), "utf8")).toBe("x");
});

test("a cooperative runner that never gets a place in the queue is a wait, not a failed run", async () => {
  const { root, run } = await cooperativeSuite();
  const empty = fillQueue(root);
  try {
    const done = await waitFor(root, run, 30_000, { ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "1500" });
    // The Test step keeps such a command in its queue.
    expect(capacityWaitOf(done.results[0]!, done)).toBe(done.results[0]!);
    expect(done.results[0]!.capacityWaitMs).toBeGreaterThanOrEqual(1_500);
    expect(existsSync(path.join(root, ".orkestrator", "ran"))).toBe(false);
  } finally {
    empty();
  }
});

test("the environment's name reaches whoever waits behind its command", async () => {
  const { root, run } = await fixture([
    command("holder", "while [ ! -f .orkestrator/release ]; do sleep 0.05; done", {
      timeoutMs: 30_000,
    }),
  ]);
  const { args, stdin } = validationControlRequest({
    root,
    run,
    action: "start",
    label: "payments-page",
  });
  const started = Bun.spawn([process.execPath, ...args], {
    stdin: Buffer.from(stdin),
    cwd: "/",
    stdout: "ignore",
    stderr: "ignore",
    env: {
      ...process.env,
      ORKESTRATOR_TEST_SCHEDULER_DIR: schedulerDirectory(root),
      ORKESTRATOR_TEST_HOST_WORKERS: "1",
    },
  });
  expect(await started.exited).toBe(0);
  await observeUntil(root, run, (next) => next.results[0]!.status === "running", 10_000);
  const scheduler = schedulerFor(root);
  const waiting = scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 1 });
  try {
    expect(scheduler.poll(waiting).queueWait!.holders).toMatchObject([{ name: "payments-page" }]);
  } finally {
    scheduler.release(waiting);
    scheduler.close();
    await writeFile(path.join(root, ".orkestrator", "release"), "");
  }
  expect((await completed(root, run)).results[0]!.status).toBe("passed");
});

test("a command its time limit ends teaches the queue what it used", async () => {
  const { root, run } = await fixture([
    // Asks for eight slots until measured, and keeps one core busy.
    command("busy", "while :; do :; done", { weight: 2, timeoutMs: 2_500 }),
  ]);
  const done = await waitFor(root, run, 20_000);
  expect(done.results[0]).toMatchObject({
    status: "incomplete",
    limitation: "Validation command timed out",
    reservedWorkers: 8,
  });
  expect(done.results[0]!.cpuMs).toBeGreaterThan(100);
  const queue = new Database(path.join(schedulerDirectory(root), "queue.sqlite"));
  const [usage] = queue.query<{ parallelism: number }, []>("SELECT parallelism FROM usage").all();
  queue.close();
  expect(usage!.parallelism).toBeGreaterThan(0);

  const again = { ...run, id: `${run.id}-again` };
  const repeated = await waitFor(root, again, 20_000);
  expect(repeated.results[0]!.reservedWorkers).toBeLessThan(8);
});

/** The worker with a clock that jumps ahead by `ms` once a command left a note. */
const workerWithJump = (ms: number) =>
  `const performance = { now: () => globalThis.performance.now() + (require("node:fs").existsSync(input.root + "/.orkestrator/late") ? ${ms} : 0) };\n${REVIEW_VALIDATION_WORKER}`;
const RANGE = { workers: 8, minWorkers: 3, memoryMiB: 8 };

test("a suite that stops itself just before its limit reached it, and its declared range follows its use", async () => {
  const shell = `touch .orkestrator/late; echo "$ORKESTRATOR_VALIDATION_GRANTED_WORKERS" >> .orkestrator/granted; exit 130`;
  const { root, run, git } = await fixture([command("browser", shell, { timeoutMs: 600_000 })]);
  await writeFile(
    path.join(root, ".orkestrator-test-scheduler.json"),
    JSON.stringify({ version: 1, cooperativeCommands: [], commandProfiles: { [shell]: RANGE } }),
  );
  const start = (next: ReviewValidationRun, jumpMs: number) =>
    control(root, next, "start", {}, undefined, workerWithJump(jumpMs));
  await start(run, 545_000);
  const first = (await completed(root, run)).results[0]!;
  expect(first).toMatchObject({ status: "incomplete", exitCode: 130, reservedWorkers: 8 });
  expect(first.limitation).toStartWith("Validation command timed out");

  // Hardly any processor time in nine minutes: the smallest size it declares.
  const next = newReviewValidationRun(`review-validation-${randomUUID()}`, run.plan);
  await rm(path.join(root, ".orkestrator", "late"));
  await start(next, 60_000);
  const second = (await completed(root, next)).results[0]!;
  expect(second.reservedWorkers).toBe(3);
  // An interrupt long before the limit stays one.
  expect(second.limitation).toStartWith("Validation command was interrupted");
  // It reserved less because it mostly waits, so it still runs all its workers.
  expect(await readFile(path.join(root, ".orkestrator", "granted"), "utf8")).toBe("8\n8\n");
  expect(git("status", "--porcelain")).toContain(".orkestrator-test-scheduler.json");
});

test("a declared command never reserves more than it declares, or gets more than the machine had", async () => {
  const shell = 'printf %s "$ORKESTRATOR_VALIDATION_GRANTED_WORKERS"';
  const { root, run } = await fixture([command("suite", shell)]);
  await writeFile(
    path.join(root, ".orkestrator-test-scheduler.json"),
    JSON.stringify({ version: 1, cooperativeCommands: [], commandProfiles: { [shell]: RANGE } }),
  );
  const scheduler = schedulerFor(root, 8);
  const key = createHash("sha256")
    .update(`${realpathSync(path.join(root, ".git"))}\0.\0${shell}`)
    .digest("hex");
  scheduler.recordUsage(key, 30);
  const holder = scheduler.enqueue({ owner: "b".repeat(64), workers: 4, memoryMiB: 1 });
  try {
    const done = await completed(root, run);
    expect(done.results[0]!.reservedWorkers).toBe(4);
    expect(await readFile(path.join(root, done.results[0]!.stdoutPath!), "utf8")).toBe("4");
  } finally {
    scheduler.release(holder);
    scheduler.close();
  }
});

test("a cooperative runner that gives up waiting is a wait, not a failed run", async () => {
  const { root, run } = await cooperativeSuite();
  const scheduler = schedulerFor(root);
  const holder = scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 64 });
  try {
    const done = await waitFor(root, run, 20_000, { ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "1500" });
    expect(done.results[0]!.status).toBe("incomplete");
    expect(done.results[0]!.limitation).toStartWith("Host capacity wait expired");
    expect(done.results[0]!.capacityWaitMs).toBeGreaterThanOrEqual(1_500);
  } finally {
    scheduler.release(holder);
    scheduler.close();
  }
});

test("a control that starts again finds the waiting command queued, and it runs once", async () => {
  const { root, run } = await fixture([command("check", "printf x >> .orkestrator/ran")]);
  const scheduler = schedulerFor(root);
  const holder = scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 64 });
  try {
    await control(root, run, "start");
    const queued = await observeUntil(
      root,
      run,
      (next) => next.results[0]!.status === "queued",
      5_000,
    );
    // A restarted app knows only its own record of the run, and starts it again.
    expect((await control(root, run, "start")).startedAt).toBe(queued.startedAt);
    expect((await control(root, run, "status")).results[0]!.status).toBe("queued");
  } finally {
    scheduler.release(holder);
    scheduler.close();
  }
  expect((await completed(root, run)).results[0]!.status).toBe("passed");
  expect(await readFile(path.join(root, ".orkestrator", "ran"), "utf8")).toBe("x");
});

test("a run whose worker is gone says so, apart from every other failure", async () => {
  const { root, run } = await fixture([command("check", "true")]);
  const done = await completed(root, run);
  const record = JSON.parse(await readFile(statePath(root, run), "utf8")) as {
    run: ReviewValidationRun;
    heartbeat: number;
  };
  // As a machine that went down leaves it: running, with nobody to report.
  record.run = { ...done, status: "running", completedAt: undefined };
  record.run.results[0]!.status = "queued";
  record.run.results[0]!.exitCode = null;
  record.heartbeat = Date.now() - 60_000;
  await writeFile(statePath(root, run), JSON.stringify(record));
  await expect(control(root, run, "status")).rejects.toThrow(REVIEW_VALIDATION_WORKER_LOST);
  // Cancelling confirms that the worker is gone and settles its run.
  const settled = await control(root, run, "cancel");
  expect(isReviewValidationRun(settled) && settled.status).toBe("cancelled");
  expect(settled.results[0]!.status).toBe("queued");
});

/** A run as a machine that went down leaves it, with `pid` as its worker. */
async function abandoned(root: string, run: ReviewValidationRun, worker: Record<string, unknown>) {
  const record = {
    run: { ...run, status: "running" as const },
    heartbeat: Date.now() - 60_000,
    ...worker,
  };
  await mkdir(path.dirname(statePath(root, run)), { recursive: true });
  await writeFile(statePath(root, run), JSON.stringify(record));
}

test("a lost worker is recognised although another process has its id now", async () => {
  const { root, run } = await fixture([command("check", "printf x >> .orkestrator/ran")]);
  // This test's own process plays the one that got the id: it must survive.
  await abandoned(root, run, { pid: process.pid, identity: "an earlier process" });
  await expect(control(root, run, "status")).rejects.toThrow(REVIEW_VALIDATION_WORKER_LOST);
  const settled = await control(root, run, "cancel");
  expect(settled).toMatchObject({ status: "cancelled", results: [{ status: "pending" }] });
  expect(existsSync(path.join(root, ".orkestrator", "ran"))).toBe(false);
});

test("the worker records an identity that later looks agree with", async () => {
  const { root, run } = await fixture([
    command("holder", "while [ ! -f .orkestrator/release ]; do sleep 0.05; done", {
      timeoutMs: 30_000,
    }),
  ]);
  await control(root, run, "start");
  const record = JSON.parse(await readFile(statePath(root, run), "utf8")) as {
    pid: number;
    identity: string;
  };
  expect(record.identity).toBeString();
  expect(workerIdentity(createRequire(import.meta.url), record.pid)).toBe(record.identity);
  expect(workerIdentity(createRequire(import.meta.url), process.pid)).not.toBe(record.identity);
  await writeFile(path.join(root, ".orkestrator", "release"), "");
  expect((await completed(root, run)).results[0]!.status).toBe("passed");
});

test("a claim whose worker never came up is lost to a start as well, and can be settled", async () => {
  const { root, run } = await fixture([command("check", "printf x >> .orkestrator/ran")]);
  // The machine went down between the claim and the worker's first record.
  await mkdir(path.dirname(statePath(root, run)), { recursive: true });
  await writeFile(statePath(root, run), JSON.stringify({ run, heartbeat: Date.now() - 60_000 }));
  await expect(control(root, run, "start")).rejects.toThrow(REVIEW_VALIDATION_WORKER_LOST);
  const settled = await control(root, run, "cancel");
  expect(settled.status).toBe("cancelled");
  expect(settled.results[0]!.status).toBe("pending");
  expect(existsSync(path.join(root, ".orkestrator", "ran"))).toBe(false);
});
