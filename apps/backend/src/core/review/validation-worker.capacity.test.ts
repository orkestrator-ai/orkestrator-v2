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

test("an older runner that met a full queue did not wait for hours, and is no failed run", async () => {
  const { root, run } = await olderRunner(
    `${RULE}\nINCOMPLETE  root tests  (0m 1s)\n${RULE}\n${NO_COUNT}\nTest capacity queue is full; validation is unavailable`,
  );
  const done = await completed(root, run);
  expect(done.results[0]!.limitation).toStartWith("Test capacity queue is full");
  expect(done.results[0]!.capacityWaitMs).toBe(1_200);
  expect(capacityWaitOf(done.results[0]!, done)).toBe(done.results[0]!);
});

const NO_ROOM_FOR_ALL =
  "One or more groups did not run, because the machine had no room for them, and another one failed";
/** A failed command keeps its evidence, and is no wait although a part of it only waited. */
function expectFailedGroup(run: ReviewValidationRun, limitation = NO_ROOM_FOR_ALL) {
  const result = run.results[0]!;
  expect(result.status).toBe("failed");
  expect(result.exitCode).toBeGreaterThan(0);
  expect(result.limitation).toStartWith(limitation);
  expect(result.stdoutPath).toBeString();
  expect(capacityWaitOf(result, run)).toBeUndefined();
}

test("an older runner's failed group stays a failure beside one that gave up waiting", async () => {
  const { root, run } = await olderRunner(
    `${RULE}\nFAIL  unit tests  (3m 0s)\n${RULE}\n(fail) adds\n\n${RULE}\nINCOMPLETE  root tests  (120m 0s)\n${RULE}\n${NO_COUNT}\n${GAVE_UP}`,
  );
  expectFailedGroup(await completed(root, run));
});

const SCHEDULER_MODULE = JSON.stringify(
  path.resolve(import.meta.dir, "../../../../../packages/protocol/src/node/host-test-scheduler.ts"),
);
test.each([
  [
    "failed before the other's wait ended",
    `await admission.run(group("fails"), async () => ({ status: 1 }));
const other = createHostTestScheduler({ directory: process.env.ORKESTRATOR_TEST_SCHEDULER_DIR, workers: 1 });
const holder = other.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 1 });
await admission.run(group("waits"), waits);
other.release(holder); other.close();
process.exitCode = 75;`,
  ],
  [
    "failed after the other's wait had ended",
    `let expired = () => {};
const ended = new Promise((resolve) => { expired = resolve; });
await Promise.all([
  admission.run(group("fails"), async () => { await ended; return { status: 1 }; }),
  admission.run(group("waits"), waits).then(expired),
]);
process.exitCode = 1;`,
  ],
])("a cooperative runner's group that %s is a failure", async (_name, body) => {
  const { root, run } = await cooperativeFixture(
    [command("suite", "bun suite.ts", { weight: 2, timeoutMs: 30_000 })],
    {
      "suite.ts": `import { appendFileSync } from "node:fs";
import { createHostTestScheduler } from ${SCHEDULER_MODULE};
import { createTestAdmission } from __MODULE__;
const admission = createTestAdmission(import.meta.dir, process.env, console.log);
const group = (name) => ({ name, command: "unused", args: [], workers: 1 });
const waits = async () => { appendFileSync(".orkestrator/ran", "x"); return { status: 0 }; };
${body}
admission.close();
`,
    },
  );
  const done = await waitFor(root, run, 30_000, {
    ORKESTRATOR_TEST_HOST_WORKERS: "1",
    ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "1500",
  });
  expectFailedGroup(done);
  expect(existsSync(path.join(root, ".orkestrator", "ran"))).toBe(false);
});

test("a cooperative runner's failed group stays a failure beside a broken queue", async () => {
  const { root, run } = await cooperativeFixture(
    [command("suite", "bun suite.ts", { weight: 2, timeoutMs: 10_000 })],
    {
      "suite.ts": `import { writeFileSync } from "node:fs";
writeFileSync(process.env.ORKESTRATOR_VALIDATION_SCHEDULER_STATE!, JSON.stringify({ version: 1, timing: "wall", state: "incomplete", queueBroken: true, groupFailed: true, heartbeat: Date.now(), executionMs: 900, queuedMs: 1200 }));
process.exitCode = 75;
`,
    },
  );
  expectFailedGroup(
    await completed(root, run),
    "One or more groups did not run, because this machine's test queue did not answer",
  );
});

test("a group that reached its time limit is named beside one the machine had no room for", async () => {
  const ends = (extra: string) => `import { writeFileSync } from "node:fs";
writeFileSync(process.env.ORKESTRATOR_VALIDATION_SCHEDULER_STATE!, JSON.stringify({ version: 1, timing: "wall", state: "incomplete", queueExpired: true, groupTimedOut: true, ${extra} heartbeat: Date.now(), executionMs: 900, queuedMs: 1200 }));
process.exitCode = 75;
`;
  const { root, run } = await cooperativeFixture(
    [
      command("slow", "bun slow.ts", { weight: 1, timeoutMs: 10_000 }),
      command("both", "bun both.ts", { weight: 1, timeoutMs: 10_000 }),
    ],
    { "slow.ts": ends(""), "both.ts": ends("groupFailed: true,") },
  );
  const [slow, both] = (await completed(root, run)).results;
  const missed = "One or more groups did not run, because the machine had no room for them";
  // Nothing failed, so it is no failure; but it did not merely wait for room.
  expect(slow).toMatchObject({ status: "incomplete" });
  expect(slow!.limitation).toStartWith(`${missed}, and another one reached its time limit`);
  expect(capacityWaitOf(slow!, run)).toBeUndefined();
  expect(both).toMatchObject({ status: "failed" });
  expect(both!.limitation).toStartWith(
    `${missed}, and another one failed, and another one reached its time limit`,
  );
});

/** A queue of an older version that another process keeps locked, so nobody can bring it up to date. */
function lockOldQueue(root: string) {
  schedulerFor(root).close();
  const holder = new Database(path.join(schedulerDirectory(root), "queue.sqlite"));
  holder.exec("DROP TABLE lastLook; BEGIN IMMEDIATE");
  return () => {
    holder.exec("ROLLBACK");
    holder.close();
  };
}

test("a queue that cannot even be opened is a wait with one limit, and the worker keeps reporting", async () => {
  const { root, run } = await fixture([command("check", "printf x >> .orkestrator/ran")]);
  const free = lockOldQueue(root);
  try {
    await control(root, run, "start", { ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "4000" });
    const waiting = await observeUntil(
      root,
      run,
      (next) => (next.results[0]!.queuedMs ?? 0) > 1_000,
      10_000,
    );
    expect(waiting.results[0]!.queueReason).toBe(
      "Waiting for this machine's test queue, which is busy",
    );
    const done = await completed(root, run);
    const result = done.results[0]!;
    expect(result.limitation).toBe("Host capacity wait expired; command did not run");
    expect(result.startedAt).toBeUndefined();
    expect(result.capacityWaitMs).toBeGreaterThanOrEqual(4_000);
    expect(result.capacityWaitMs).toBeLessThan(10_000);
    expect(capacityWaitOf(result, done)).toBe(result);
  } finally {
    free();
  }
  expect(existsSync(path.join(root, ".orkestrator", "ran"))).toBe(false);
});

test("a cooperative runner that cannot open the queue is a wait, not a failed run", async () => {
  const { root, run } = await cooperativeFixture(
    [command("suite", "bun suite.ts", { weight: 2, timeoutMs: 20_000 })],
    {
      // The queue is locked only now, after the worker opened it.
      "suite.ts": `import { Database } from "bun:sqlite";
import { createTestAdmission } from __MODULE__;
const holder = new Database(process.env.ORKESTRATOR_TEST_SCHEDULER_DIR + "/queue.sqlite");
holder.exec("PRAGMA busy_timeout=5000; DROP TABLE lastLook; BEGIN IMMEDIATE");
try { createTestAdmission(import.meta.dir, process.env, console.log); }
catch (error) { console.log("INCOMPLETE: " + error.message); process.exitCode = 75; }
holder.exec("ROLLBACK"); holder.close();
`,
    },
  );
  const done = await waitFor(root, run, 30_000, { ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "2000" });
  expect(done.results[0]!.limitation).toStartWith("Host capacity wait expired");
  expect(capacityWaitOf(done.results[0]!, done)).toBe(done.results[0]!);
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

test("a command that starts early runs only the workers there was room for", async () => {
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
  // It used so little that it reserves its smallest size, though it runs eight workers.
  scheduler.recordUsage(key, 2);
  const holder = scheduler.enqueue({ owner: "b".repeat(64), workers: 8, memoryMiB: 1 });
  // Room for three more workers at 80% of eight processors, and for no fourth.
  const load = "{ busyCores: 3, cores: 8, freeMemoryMiB: 32768, totalMemoryMiB: 65536 }";
  const worker = REVIEW_VALIDATION_WORKER.replace(
    "createScheduler({ openWaitMs: QUEUE_OPEN_WAIT_MS })",
    `createScheduler({ openWaitMs: QUEUE_OPEN_WAIT_MS, readLoad: () => (${load}) })`,
  );
  expect(worker).not.toBe(REVIEW_VALIDATION_WORKER);
  try {
    await control(root, run, "start", {}, undefined, worker);
    await observeUntil(root, run, (next) => next.results[0]!.queueReason !== undefined, 10_000);
    const queue = new Database(path.join(schedulerDirectory(root), "queue.sqlite"));
    queue.exec("PRAGMA busy_timeout=5000");
    // As if both had been there for eleven minutes.
    queue.exec("UPDATE jobs SET queued=queued-660000, admitted=admitted-660000");
    queue.close();
    const done = await observeUntil(root, run, (next) => next.status === "completed", 20_000);
    expect(done.results[0]!.reservedWorkers).toBe(3);
    expect(await readFile(path.join(root, done.results[0]!.stdoutPath!), "utf8")).toBe("3");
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

test("a state without an identity gives its worker's id up once a later process has it", async () => {
  const { root, run } = await fixture([command("check", "printf x >> .orkestrator/ran")]);
  const bornAt = Date.now() - process.uptime() * 1_000;
  // Written while this test's process ran, so it may be the worker.
  await abandoned(root, run, { pid: process.pid, heartbeat: bornAt + 1_000 });
  await expect(control(root, run, "cancel")).rejects.toThrow("Validation control failed");
  await abandoned(root, run, { pid: process.pid, heartbeat: bornAt - 60_000 });
  expect((await control(root, run, "cancel")).status).toBe("cancelled");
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
