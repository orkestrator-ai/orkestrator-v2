import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import {
  createHostTestScheduler,
  HOST_TEST_SCHEDULER_SOURCE,
  hasValidationRunNowRequest,
  testSchedulingPolicy,
  VALIDATION_RUN_NOW_MS,
  VALIDATION_RUN_NOW_STARTUP_MS,
  VALIDATION_RUN_NOW_SUFFIX,
} from "../../packages/protocol/src/node/host-test-scheduler";
import * as fs from "node:fs";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import {
  ADAPTIVE_RESERVATION_ENV,
  AGGREGATE_SUITE_OVERFLOW_RESOURCE,
  AGGREGATE_SUITE_RESOURCE,
  createTestAdmission,
  groupUsageKey,
  readHostPressure,
} from "../../scripts/test-admission";
import { createTestTimingsDirectory, runAllTests } from "../../scripts/test-all";
import { TEST_WAIT_STATE_ENV } from "../../scripts/test-wait-state";

const cleanups: Array<() => void> = [];
function fixture(
  options: {
    workers: number;
    memoryMiB: number;
    hardware?: { cores: number; memoryMiB: number };
  } = { workers: 2, memoryMiB: 128 },
) {
  const directory = mkdtempSync(path.join(tmpdir(), "test-admission-fixture-"));
  const scheduler = createHostTestScheduler({ directory, ...options });
  cleanups.push(() => {
    scheduler.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const request = {
    owner: "a".repeat(64),
    workers: scheduler.capacity().workers,
    memoryMiB: options.memoryMiB,
  };
  return { directory, scheduler, request };
}
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

test("the host budget defaults to every core and may oversubscribe up to four slots per core", () => {
  const cores = Math.max(1, availableParallelism());
  // Zero is not a positive request, so it selects the default instead of the environment.
  expect(fixture({ workers: 0, memoryMiB: 128 }).scheduler.capacity().workers).toBe(
    Math.min(256, cores),
  );
  expect(fixture({ workers: 10_000, memoryMiB: 128 }).scheduler.capacity().workers).toBe(
    Math.min(256, cores * 4),
  );
});

test("injected hardware replaces this host's cores and memory in the defaults and ceilings", () => {
  const hardware = { cores: 3, memoryMiB: 10_000 };
  // Defaults: every injected core, and 65% of the injected memory.
  expect(fixture({ workers: 0, memoryMiB: 0, hardware }).scheduler.capacity()).toEqual({
    workers: 3,
    memoryMiB: 6500,
  });
  // Ceilings: four slots per injected core, and no more memory than the default.
  expect(fixture({ workers: 10_000, memoryMiB: 1_000_000, hardware }).scheduler.capacity()).toEqual(
    { workers: 12, memoryMiB: 6500 },
  );
});

test("workspace wildcards isolate worktrees and host resources still exclude them", () => {
  const { scheduler } = fixture();
  const a = "a".repeat(64),
    b = "b".repeat(64);
  const request = { owner: a, workers: 1, memoryMiB: 1 };
  const first = scheduler.enqueue({
    ...request,
    resources: scheduler.resources(a, ["workspace:*"]),
  });
  const other = scheduler.enqueue({
    ...request,
    owner: b,
    resources: scheduler.resources(b, ["workspace:dist"]),
  });
  expect(scheduler.poll(other).state).toBe("running");
  scheduler.release(other);
  const same = scheduler.enqueue({
    ...request,
    resources: scheduler.resources(a, ["workspace:dist"]),
  });
  expect(scheduler.poll(same).queueReason).toContain("exclusive resource");
  scheduler.release(same);
  scheduler.release(first);
  const host = scheduler.enqueue({
    ...request,
    resources: scheduler.resources(a, ["host:tcp:1422"]),
  });
  const blocked = scheduler.enqueue({
    ...request,
    owner: b,
    resources: scheduler.resources(b, ["host:tcp:1422"]),
  });
  expect(scheduler.poll(blocked).state).toBe("queued");
  scheduler.release(host);
  expect(scheduler.poll(blocked).state).toBe("running");
  scheduler.release(blocked);
});

test("interleaved cohort siblings use spare slots with a finite bypass budget", () => {
  const { scheduler } = fixture();
  const request = {
    owner: "a".repeat(64),
    workers: 1,
    memoryMiB: 1,
    resources: ["*"],
    cohort: "a".repeat(36),
  };
  const first = scheduler.enqueue(request);
  const outside = scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 1 });
  for (let i = 0; i < 32; i++) {
    const sibling = scheduler.enqueue(request);
    expect(scheduler.poll(sibling).state).toBe("running");
    expect(scheduler.poll(outside).state).toBe("queued");
    scheduler.release(sibling);
  }
  const overflow = scheduler.enqueue(request);
  expect(scheduler.poll(overflow).state).toBe("queued");
  scheduler.release(first);
  expect(scheduler.poll(outside).state).toBe("running");
  scheduler.release(outside);
  expect(scheduler.poll(overflow).state).toBe("running");
  scheduler.release(overflow);
});

test("a different worktree cannot share a cohort's resource exemption", () => {
  const { scheduler } = fixture();
  const request = {
    owner: "a".repeat(64),
    workers: 1,
    memoryMiB: 1,
    cohort: "a".repeat(36),
    resources: ["*"],
  };
  const first = scheduler.enqueue(request);
  const outside = scheduler.enqueue({ ...request, owner: "b".repeat(64) });
  expect(scheduler.poll(outside).state).toBe("queued");
  scheduler.release(first);
  scheduler.release(outside);
});

test("a queue deadline that passes while queued releases the ticket and starts no child", async () => {
  const { scheduler, directory } = fixture({ workers: 2, memoryMiB: 4096 });
  const blocker = scheduler.enqueue({ owner: "b".repeat(64), workers: 2, memoryMiB: 1 });
  // The wall clock jumps past the deadline once the group is queued, so the
  // next queue poll (one 100 ms poll interval) sees it expire.
  let wall = 1_000;
  const admission = createTestAdmission(
    directory,
    { ORKESTRATOR_TEST_SCHEDULER_DIR: directory, ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "7200000" },
    () => {},
    { now: () => wall },
  );
  let started = false;
  try {
    const pending = admission.run(
      {
        name: "rerun f",
        command: "unused",
        args: [],
        workers: 1,
        timeoutMs: 300_000,
        queueDeadline: 5_000,
      },
      async () => {
        started = true;
        return { status: 0 };
      },
    );
    wall = 6_000;
    const result = await pending;
    expect(started).toBe(false);
    // All of it was waiting, so a caller charges none of it to running time.
    expect(result).toMatchObject({ status: 75, infrastructureError: true, queuedMs: 5_000 });
    expect(result.output).toContain("No time left to wait for host capacity");
    // The queued ticket was released: with the blocker gone, a request for
    // the whole host runs at once instead of queuing behind it.
    scheduler.release(blocker);
    const whole = scheduler.enqueue({ owner: "c".repeat(64), workers: 2, memoryMiB: 1 });
    expect(scheduler.poll(whole).state).toBe("running");
    scheduler.release(whole);
  } finally {
    scheduler.release(blocker);
    admission.cancel();
    admission.close();
  }
});

test("capacity freed after the queue deadline starts no child", async () => {
  const { scheduler, directory } = fixture({ workers: 2, memoryMiB: 4096 });
  const blocker = scheduler.enqueue({ owner: "b".repeat(64), workers: 2, memoryMiB: 1 });
  let wall = 1_000;
  const admission = createTestAdmission(
    directory,
    { ORKESTRATOR_TEST_SCHEDULER_DIR: directory },
    () => {},
    { now: () => wall },
  );
  let started = false;
  try {
    const pending = admission.run(
      { name: "rerun a.test.ts", command: "unused", args: [], workers: 2, queueDeadline: 5_000 },
      async () => {
        started = true;
        return { status: 0 };
      },
    );
    // Both happen between two polls, so the next one is granted, but too late.
    wall = 6_000;
    scheduler.release(blocker);
    expect(await pending).toMatchObject({
      status: 75,
      infrastructureError: true,
      queuedMs: 5_000,
      output: expect.stringContaining("No time left to wait for host capacity"),
    });
    expect(started).toBe(false);
    // The refused grant holds nothing: the whole host is free again.
    const whole = scheduler.enqueue({ owner: "c".repeat(64), workers: 2, memoryMiB: 1 });
    expect(scheduler.poll(whole).state).toBe("running");
    scheduler.release(whole);
  } finally {
    scheduler.release(blocker);
    admission.cancel();
    admission.close();
  }
});

test("waiting for the host leaves an admitted group its whole running limit", async () => {
  const { scheduler, directory } = fixture({ workers: 2, memoryMiB: 4096 });
  const blocker = scheduler.enqueue({ owner: "b".repeat(64), workers: 2, memoryMiB: 1 });
  let wall = 1_000;
  const admission = createTestAdmission(
    directory,
    { ORKESTRATOR_TEST_SCHEDULER_DIR: directory },
    () => {},
    { now: () => wall },
  );
  const received: (number | undefined)[] = [];
  try {
    const pending = admission.run(
      {
        name: "rerun a",
        command: "unused",
        args: [],
        workers: 2,
        timeoutMs: 300_000,
        queueDeadline: 1_000_000,
      },
      async (group) => {
        received.push(group.timeoutMs);
        return { status: 0 };
      },
    );
    // Another build held the host for most of what used to be the budget.
    wall = 900_000;
    scheduler.release(blocker);
    expect(await pending).toMatchObject({ status: 0, queuedMs: 899_000 });
    expect(received).toEqual([300_000]);
  } finally {
    scheduler.release(blocker);
    admission.close();
  }
});

test("a wrapped run reports its wait to the wrapper, and only its wait", async () => {
  const { scheduler, directory } = fixture({ workers: 2, memoryMiB: 4096 });
  const blocker = scheduler.enqueue({ owner: "b".repeat(64), workers: 2, memoryMiB: 1 });
  const file = path.join(directory, "wrapper.wait");
  let clock = 100;
  const admission = createTestAdmission(
    directory,
    { ORKESTRATOR_TEST_SCHEDULER_DIR: directory, [TEST_WAIT_STATE_ENV]: file },
    () => {},
    { clock: () => clock },
  );
  const waited = () => (JSON.parse(readFileSync(file, "utf8")) as { waitedMs: number }).waitedMs;
  try {
    const pending = admission.run(
      { name: "web", command: "unused", args: [], workers: 2 },
      async () => {
        clock = 1_700; // 400 ms of running
        return { status: 0 };
      },
    );
    expect(waited()).toBe(0);
    clock = 1_300; // 1,200 ms queued behind the other build
    scheduler.release(blocker);
    await pending;
    expect(waited()).toBe(1_200);
  } finally {
    scheduler.release(blocker);
    admission.close();
  }
});

test("parallel group clocks measure wall time and exclude startup and idle gaps", async () => {
  const { scheduler, directory } = fixture({ workers: 2, memoryMiB: 4096 });
  const blocker = scheduler.enqueue({ owner: "b".repeat(64), workers: 2, memoryMiB: 1 });
  const channel = path.join(directory, "wall-clock.json");
  let now = 100;
  const admission = createTestAdmission(
    directory,
    { ORKESTRATOR_TEST_SCHEDULER_DIR: directory, ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel },
    () => {},
    { clock: () => now },
  );
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let started = 0;
  now = 200; // setup is not charged
  const jobs = ["a", "b"].map((name) =>
    admission.run({ name, command: "unused", args: [], workers: 1 }, async () => {
      started++;
      await gate;
      return { status: 0 };
    }),
  );
  try {
    now = 500;
    scheduler.release(blocker);
    const deadline = Date.now() + 3000;
    while (started < 2 && Date.now() < deadline) await Bun.sleep(10);
    expect(started).toBe(2);
    now = 800;
    finish();
    await Promise.all(jobs);
    now = 1200; // finalization is not charged
    admission.close();
    expect(JSON.parse(readFileSync(channel, "utf8"))).toMatchObject({
      version: 1,
      timing: "wall",
      state: "completed",
      queuedMs: 300,
      executionMs: 300,
    });
  } finally {
    scheduler.release(blocker);
    finish();
    admission.cancel();
    await Promise.all(jobs);
  }
});

test("repository scheduling profiles are bounded and use exact command declarations", () => {
  expect(
    testSchedulingPolicy({
      version: 1,
      cooperativeCommands: ["full"],
      commandProfiles: {
        full: { resources: ["*"], covers: ["changed"] },
        lint: { workers: 1, memoryMiB: 128, noProgressTimeoutMs: 300_000 },
      },
    }).profiles.lint?.workers,
  ).toBe(1);
  expect(
    testSchedulingPolicy({
      version: 1,
      cooperativeCommands: [],
      commandProfiles: { lint: { noProgressTimeoutMs: 300_000 } },
    }).profiles.lint?.noProgressTimeoutMs,
  ).toBe(300_000);
  const accepted = testSchedulingPolicy({ version: 1, cooperativeCommands: [] });
  // Profiles are keyed by an attacker-irrelevant but prototype-sensitive string;
  // a null prototype keeps `profiles["constructor"]` a miss rather than a hit.
  expect(Object.getPrototypeOf(accepted.profiles)).toBeNull();
  expect(accepted.profiles["toString"]).toBeUndefined();
  const overflow = (count: number) => Array.from({ length: count }, (_, index) => `c${index}`);
  for (const invalid of [
    null,
    "config",
    [],
    { version: 2, cooperativeCommands: [] },
    { version: 1 },
    { version: 1, cooperativeCommands: "full" },
    { version: 1, cooperativeCommands: [""] },
    { version: 1, cooperativeCommands: ["x".repeat(1025)] },
    { version: 1, cooperativeCommands: overflow(33) },
    { version: 1, cooperativeCommands: [], commandProfiles: [] },
    { version: 1, cooperativeCommands: [], commandProfiles: null },
    {
      version: 1,
      cooperativeCommands: [],
      commandProfiles: Object.fromEntries(overflow(33).map((key) => [key, {}])),
    },
    { version: 1, cooperativeCommands: [], commandProfiles: { ["x".repeat(1025)]: {} } },
    { version: 1, cooperativeCommands: [], commandProfiles: { "": {} } },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: null } },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: [] } },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: { workers: 0 } } },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: { workers: 65 } } },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: { workers: 1.5 } } },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: { minWorkers: 0 } } },
    {
      version: 1,
      cooperativeCommands: [],
      commandProfiles: { invalid: { workers: 2, minWorkers: 3 } },
    },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: { memoryMiB: 0 } } },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: { memoryMiB: 1048577 } } },
    {
      version: 1,
      cooperativeCommands: [],
      commandProfiles: { invalid: { noProgressTimeoutMs: 999 } },
    },
    {
      version: 1,
      cooperativeCommands: [],
      commandProfiles: { invalid: { noProgressTimeoutMs: 7_200_001 } },
    },
    {
      version: 1,
      cooperativeCommands: [],
      commandProfiles: { invalid: { noProgressTimeoutMs: 1_000.5 } },
    },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: { resources: [42] } } },
    { version: 1, cooperativeCommands: [], commandProfiles: { invalid: { covers: [42] } } },
    {
      version: 1,
      cooperativeCommands: [],
      commandProfiles: { invalid: { covers: overflow(33) } },
    },
  ])
    expect(() => testSchedulingPolicy(invalid)).toThrow();
});

test("a queue created before the bypass column migrates and keeps admitting", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "test-admission-legacy-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, "queue.sqlite");
  // The scheduler directory is versioned `v1` and is deliberately shared with
  // worktrees running older builds, so an older row shape must still migrate.
  const legacy = new Database(databasePath, { create: true });
  legacy.exec(`CREATE TABLE jobs (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
    owner TEXT NOT NULL, pid INTEGER NOT NULL, child INTEGER,
    workers INTEGER NOT NULL, memory INTEGER NOT NULL, resources TEXT NOT NULL,
    state TEXT NOT NULL, queued INTEGER NOT NULL, admitted INTEGER
  ); CREATE TABLE owners (id TEXT PRIMARY KEY, served INTEGER NOT NULL);
  CREATE TABLE budget (id INTEGER PRIMARY KEY CHECK(id=1), workers INTEGER, memory INTEGER);`);
  legacy
    .query(
      "INSERT INTO jobs (id,owner,pid,workers,memory,resources,state,queued) VALUES (?,?,?,?,?,?,'running',?)",
    )
    .run("legacy", "a".repeat(64), process.pid, 1, 1, "[]", Date.now());
  legacy.exec("INSERT INTO owners VALUES ('" + "a".repeat(64) + "', 0)");
  legacy.exec("INSERT INTO budget VALUES (1, 2, 128)");
  legacy.close();
  const scheduler = createHostTestScheduler({ directory, workers: 2, memoryMiB: 128 });
  cleanups.push(() => scheduler.close());
  // The retained legacy reservation keeps the budget frozen at its own values.
  expect(scheduler.capacity()).toEqual({ workers: 2, memoryMiB: 128 });
  const id = scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 1 });
  expect(scheduler.poll(id).state).toBe("running");
  // Read-write, not readonly: SQLite in WAL mode needs to initialise its shared
  // index, which a readonly handle cannot do.
  const reader = new Database(databasePath);
  expect(reader.query("SELECT bypasses FROM jobs WHERE id='legacy'").get()).toEqual({
    bypasses: 0,
  });
  reader.close();
  scheduler.release(id);
});

test("small jobs backfill around a capacity-blocked waiter a bounded number of times", () => {
  const { scheduler } = fixture();
  const first = scheduler.enqueue({ owner: "a".repeat(64), workers: 1, memoryMiB: 100 });
  const heavy = scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 100 });
  expect(scheduler.poll(heavy).queueReason).toContain("estimated memory budget");
  for (let i = 0; i < 32; i++) {
    const small = scheduler.enqueue({ owner: "c".repeat(64), workers: 1, memoryMiB: 1 });
    expect(scheduler.poll(small).state).toBe("running");
    scheduler.release(small);
  }
  // The waiter has been overtaken as often as allowed and now holds its turn.
  const late = scheduler.enqueue({ owner: "c".repeat(64), workers: 1, memoryMiB: 1 });
  expect(scheduler.poll(late).queueReason).toContain("fair turn");
  scheduler.release(first);
  expect(scheduler.poll(heavy).state).toBe("running");
  expect(scheduler.poll(late).state).toBe("running");
  scheduler.release(heavy);
  scheduler.release(late);
});

test("a busy host admits an elastic request with the free slots above its floor", () => {
  const { scheduler } = fixture({ workers: 4, memoryMiB: 128 });
  const blocker = scheduler.enqueue({ owner: "b".repeat(64), workers: 3, memoryMiB: 1 });
  const rigid = scheduler.enqueue({ owner: "a".repeat(64), workers: 2, memoryMiB: 1 });
  expect(scheduler.poll(rigid).queueReason).toContain("needs 2 slots");
  const floored = scheduler.enqueue({
    owner: "c".repeat(64),
    workers: 4,
    minWorkers: 2,
    memoryMiB: 1,
  });
  expect(scheduler.poll(floored).queueReason).toContain("needs 2-4 slots");
  const elastic = scheduler.enqueue({
    owner: "d".repeat(64),
    workers: 4,
    minWorkers: 1,
    memoryMiB: 1,
  });
  // Only the grant is reserved, so the host stays exactly full.
  expect(scheduler.poll(elastic)).toMatchObject({ state: "running", workers: 1 });
  scheduler.release(blocker);
  expect(scheduler.poll(rigid)).toMatchObject({ state: "running", workers: 2 });
  expect(scheduler.poll(floored).state).toBe("queued");
  scheduler.release(elastic);
  expect(scheduler.poll(floored)).toMatchObject({ state: "running", workers: 2 });
  expect(() =>
    scheduler.enqueue({ owner: "a".repeat(64), workers: 2, minWorkers: 3, memoryMiB: 1 }),
  ).toThrow("exceeds");
  scheduler.release(rigid);
  scheduler.release(floored);
});

test("backfill that leaves a waiter's lock alone is never charged against it", () => {
  const { scheduler } = fixture({ workers: 4, memoryMiB: 128 });
  const request = { workers: 1, memoryMiB: 1 };
  const holder = scheduler.enqueue({ ...request, owner: "a".repeat(64), resources: ["simulator"] });
  const waiter = scheduler.enqueue({ ...request, owner: "b".repeat(64), resources: ["simulator"] });
  for (let i = 0; i < 40; i++) {
    const small = scheduler.enqueue({ ...request, owner: "c".repeat(64) });
    expect(scheduler.poll(small).state).toBe("running");
    scheduler.release(small);
  }
  expect(scheduler.poll(waiter).queueReason).toContain("exclusive resource");
  scheduler.release(holder);
  expect(scheduler.poll(waiter).state).toBe("running");
  scheduler.release(waiter);
});

test("measured command usage sizes later requests from recent history", () => {
  const { scheduler } = fixture();
  const key = "e".repeat(64);
  expect(scheduler.estimateWorkers(key)).toBeUndefined();
  scheduler.recordUsage(key, 1.2);
  scheduler.recordUsage(key, 3.4);
  expect(scheduler.estimateWorkers(key)).toBe(4);
  // Only the latest five runs count, so an old spike ages out.
  for (let i = 0; i < 5; i++) scheduler.recordUsage(key, 0.3);
  expect(scheduler.estimateWorkers(key)).toBe(1);
  scheduler.recordUsage("not-a-digest", 2);
  scheduler.recordUsage(key, Number.NaN);
  expect(scheduler.estimateWorkers("not-a-digest")).toBeUndefined();
  expect(scheduler.estimateWorkers(key)).toBe(1);
});

test("workspace exclusion also covers commands without named resources; legacy locks stay global", () => {
  const { scheduler } = fixture();
  const owner = "a".repeat(64);
  const request = { owner, workers: 1, memoryMiB: 1 };
  const first = scheduler.enqueue({
    ...request,
    resources: scheduler.resources(owner, ["workspace:*"]),
  });
  const empty = scheduler.enqueue(request);
  expect(scheduler.poll(empty).state).toBe("queued");
  scheduler.release(first);
  scheduler.release(empty);
  expect(scheduler.resources(owner, ["*"])).toEqual(["*"]);
  expect(scheduler.resources(owner, ["database"])).toEqual(
    scheduler.resources("b".repeat(64), ["host:database"]),
  );
});

test("the scheduler factory remains self-contained after production bundling", async () => {
  const { directory } = fixture();
  const build = await Bun.build({
    entrypoints: [
      path.resolve(import.meta.dir, "../../packages/protocol/src/node/host-test-scheduler.ts"),
    ],
    target: "bun",
    minify: true,
  });
  expect(build.success).toBe(true);
  const module = await import(
    "data:text/javascript;base64," + Buffer.from(await build.outputs[0]!.text()).toString("base64")
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const scheduler = (${module.HOST_TEST_SCHEDULER_SOURCE})(${JSON.stringify({ directory })}); console.log(scheduler.capacity().workers); scheduler.close();`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(errors).toBe("");
  expect(code).toBe(0);
  expect(Number(output.trim())).toBeGreaterThan(0);
});

test("linked worktrees never concurrently overwrite the same timing profile", () => {
  const { directory } = fixture();
  const first = path.join(directory, "first"),
    second = path.join(directory, "second");
  mkdirSync(first);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: first, stdio: "ignore" });
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  git("worktree", "add", "--detach", second, "HEAD");
  const a = createTestTimingsDirectory(first),
    b = createTestTimingsDirectory(second);
  try {
    expect(a).not.toBe(b);
    expect(createTestTimingsDirectory(first)).toBe(a);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("host ceiling, fair worktree turns, and FIFO prevent heavy request starvation", () => {
  const { scheduler, request } = fixture();
  const first = scheduler.enqueue(request);
  const otherWorktree = scheduler.enqueue({ ...request, owner: "b".repeat(64) });
  const sameWorktree = scheduler.enqueue(request);
  expect(scheduler.poll(first).state).toBe("running");
  expect(scheduler.poll(sameWorktree).state).toBe("queued");
  expect(scheduler.poll(otherWorktree).state).toBe("queued");
  scheduler.release(first);
  expect(scheduler.poll(otherWorktree).state).toBe("running");
  expect(scheduler.poll(sameWorktree).state).toBe("queued");
  scheduler.release(otherWorktree);
  expect(scheduler.poll(sameWorktree).state).toBe("running");
  scheduler.release(sameWorktree);
});

test("resource exclusion, queue bounds, cancellation and frozen budgets", () => {
  const { scheduler, request, directory } = fixture();
  const first = scheduler.enqueue({
    ...request,
    workers: 1,
    memoryMiB: 1,
    resources: ["simulator"],
  });
  const next = scheduler.enqueue({
    ...request,
    workers: 1,
    memoryMiB: 1,
    resources: ["simulator"],
  });
  expect(scheduler.poll(next).state).toBe("queued");
  const lower = createHostTestScheduler({ directory, workers: 1, memoryMiB: 1 });
  expect(lower.capacity()).toEqual(scheduler.capacity());
  lower.close();
  scheduler.release(next);
  expect(() => scheduler.poll(next)).toThrow("will not be repeated");
  expect(() => scheduler.enqueue({ ...request, memoryMiB: 129 })).toThrow("exceeds");
  const queued = Array.from({ length: 255 }, () => scheduler.enqueue(request));
  expect(() => scheduler.enqueue(request)).toThrow("queue is full");
  for (const id of queued) scheduler.release(id);
  scheduler.release(first);
});

test("forced admission bypasses worker and memory budgets and exclusive resource conflicts", () => {
  const { scheduler, request } = fixture();
  const holder = scheduler.enqueue({ ...request, resources: ["simulator"] });
  const exclusive = scheduler.enqueue({ ...request, resources: ["simulator"] });
  expect(scheduler.poll(exclusive)).toMatchObject({
    state: "queued",
    blockedOn: ["simulator"],
    queueReason: expect.stringContaining("exclusive resource"),
  });
  const forced = scheduler.enqueue({ ...request, resources: ["simulator"] });
  expect(scheduler.poll(forced).state).toBe("queued");
  expect(scheduler.forceAdmit(forced)).toBe(true);
  expect(scheduler.poll(forced)).toMatchObject({
    state: "running",
    workers: request.workers,
    queueReason: undefined,
  });
  expect(scheduler.forceAdmit(forced)).toBe(true);
  expect(scheduler.forceAdmit("unknown")).toBe(false);
  scheduler.release(holder);
  // The forced job still holds its reservation and blocks later admission.
  expect(scheduler.poll(exclusive).blockedOn).toEqual(["simulator"]);
  scheduler.release(forced);
  expect(scheduler.poll(exclusive).state).toBe("running");
  scheduler.release(exclusive);
});

test("forcing one group past another run's suite lock does not let the rest of its run overlap", () => {
  // Spare slots and memory, and no pressure gate: only the suite lock holds
  // the second run back.
  const { scheduler } = fixture({ workers: 8, memoryMiB: 1024 });
  const suite = (owner: string, cohort: string) => ({
    owner,
    cohort,
    workers: 1,
    memoryMiB: 1,
    resources: scheduler.resources(owner, [
      AGGREGATE_SUITE_RESOURCE,
      AGGREGATE_SUITE_OVERFLOW_RESOURCE,
    ]),
  });
  const runA = suite("a".repeat(64), "a".repeat(36));
  const runB = suite("b".repeat(64), "b".repeat(36));
  const holder = scheduler.enqueue(runA);
  expect(scheduler.poll(holder).state).toBe("running");
  const forced = scheduler.enqueue(runB);
  const suiteLock = scheduler.poll(forced);
  expect(suiteLock.state).toBe("queued");
  expect(suiteLock.blockedOn).toHaveLength(1);
  expect(scheduler.forceAdmit(forced)).toBe(true);
  expect(scheduler.poll(forced).state).toBe("running");
  // A later group of the same run still waits for the other run's lock.
  const later = scheduler.enqueue(runB);
  expect(scheduler.poll(later)).toMatchObject({
    state: "queued",
    blockedOn: suiteLock.blockedOn,
  });
  // Still after the forced group finishes: it left no run-wide claim behind.
  scheduler.release(forced);
  expect(scheduler.poll(later)).toMatchObject({
    state: "queued",
    blockedOn: suiteLock.blockedOn,
  });
  // The first run's groups were never held back by the forced one.
  const continuing = scheduler.enqueue(runA);
  expect(scheduler.poll(continuing).state).toBe("running");
  scheduler.release(continuing);
  scheduler.release(holder);
  scheduler.releaseAggregateCohort(runA.cohort);
  expect(scheduler.poll(later).state).toBe("running");
  scheduler.release(later);
  scheduler.releaseAggregateCohort(runB.cohort);
});

test("one cooperative Run request admits just one group with host capacity held", async () => {
  const { scheduler, directory, request } = fixture();
  const holder = scheduler.enqueue(request);
  const channel = path.join(directory, "scheduler-0.json");
  const blocked = new Map(
    ["first", "second", "late"].map((name) => [name, Promise.withResolvers<void>()]),
  );
  const admission = createTestAdmission(
    directory,
    {
      ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
      ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel,
    },
    (line) => {
      const name = /^QUEUED (\w+): Waiting for (?:worker slots|estimated memory budget)/.exec(
        line,
      )?.[1];
      if (name) blocked.get(name)?.resolve();
    },
    { queuePollMs: 20 },
  );
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const starts: string[] = [];
  const run = (name: string) =>
    admission.run({ name, command: "unused", args: [], workers: request.workers }, async () => {
      starts.push(name);
      started.resolve();
      await finish.promise;
      return { status: 0 };
    });
  const groups = [run("first"), run("second")];
  try {
    await Promise.all([blocked.get("first")!.promise, blocked.get("second")!.promise]);
    expect(starts).toEqual([]);
    const { runNowEpoch } = JSON.parse(readFileSync(channel, "utf8"));
    writeFileSync(channel + VALIDATION_RUN_NOW_SUFFIX, runNowEpoch + ":" + (Date.now() + 5000));
    await started.promise;
    const projection = JSON.parse(readFileSync(channel, "utf8"));
    expect(projection.runNowAcceptedEpoch).toBe(runNowEpoch);
    expect(projection.runNowEpoch).toBe(runNowEpoch + 1);
    expect(starts).toHaveLength(1);
    finish.resolve();
    expect(await Promise.race(groups)).toMatchObject({ status: 0 });
    groups.push(run("late"));
    await blocked.get("late")!.promise;
    expect(starts).toHaveLength(1);
    expect(scheduler.poll(holder).state).toBe("running");
  } finally {
    finish.resolve();
    scheduler.release(holder);
    await Promise.allSettled(groups);
    admission.close();
  }
});

test("a startup Run request lasts through cooperative setup; a queue-wait request stays short", () => {
  const { directory } = fixture();
  const file = path.join(directory, "scheduler-0.json" + VALIDATION_RUN_NOW_SUFFIX);
  const request = (epoch: number, lifetime: number) => {
    writeFileSync(file, epoch + ":" + (Date.now() + lifetime));
    return hasValidationRunNowRequest(fs, file, epoch);
  };
  // Longer than a queue wait's lifetime, so a slow suite still finds it.
  expect(request(0, VALIDATION_RUN_NOW_MS + 10_000)).toBe(true);
  expect(request(0, VALIDATION_RUN_NOW_STARTUP_MS - 1000)).toBe(true);
  expect(request(0, VALIDATION_RUN_NOW_STARTUP_MS + 1000)).toBe(false);
  expect(request(1, VALIDATION_RUN_NOW_MS - 1000)).toBe(true);
  expect(request(1, VALIDATION_RUN_NOW_MS + 1000)).toBe(false);
  expect(request(0, -1)).toBe(false);
  writeFileSync(file, "0:" + (Date.now() + 1000));
  expect(hasValidationRunNowRequest(fs, file, 1)).toBe(false);
});

test("a startup Run request admits only a multi-group suite's first group, however late it polls", async () => {
  const { scheduler, directory, request } = fixture();
  const holder = scheduler.enqueue(request);
  const channel = path.join(directory, "scheduler-0.json");
  // Written at the click, long before the suite's setup ends; beyond the
  // lifetime of a queue-wait request, so only the startup lifetime admits it.
  writeFileSync(
    channel + VALIDATION_RUN_NOW_SUFFIX,
    "0:" + (Date.now() + VALIDATION_RUN_NOW_MS + 20_000),
  );
  const blocked = new Map(["second", "late"].map((name) => [name, Promise.withResolvers<void>()]));
  // A queued group reads the wall clock on every admission poll, so counting
  // reads proves polls happened without guessing how long they take.
  let clockReads = 0;
  let pollsSeen: { target: number; resolve: () => void } | undefined;
  const afterClockReads = (count: number) => {
    const seen = Promise.withResolvers<void>();
    pollsSeen = { target: clockReads + count, resolve: seen.resolve };
    return seen.promise;
  };
  const admission = createTestAdmission(
    directory,
    {
      ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
      ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel,
    },
    (line) => {
      const name = /^QUEUED (\w+): Waiting for (?:worker slots|estimated memory budget)/.exec(
        line,
      )?.[1];
      if (name) blocked.get(name)?.resolve();
    },
    {
      queuePollMs: 20,
      now: () => {
        clockReads += 1;
        if (pollsSeen && clockReads >= pollsSeen.target) {
          pollsSeen.resolve();
          pollsSeen = undefined;
        }
        return Date.now();
      },
    },
  );
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const starts: string[] = [];
  const run = (name: string) =>
    admission.run({ name, command: "unused", args: [], workers: request.workers }, async () => {
      starts.push(name);
      started.resolve();
      await finish.promise;
      return { status: 0 };
    });
  const groups = [run("first"), run("second")];
  try {
    // Admitted at once, not only once the request falls within a queue
    // wait's lifetime.
    const admitted = await Promise.race([
      started.promise.then(() => true),
      Bun.sleep(VALIDATION_RUN_NOW_MS).then(() => false),
    ]);
    expect(admitted).toBe(true);
    const projection = JSON.parse(readFileSync(channel, "utf8"));
    expect(projection.runNowAcceptedEpoch).toBe(1);
    expect(projection.runNowEpoch).toBe(2);
    expect(starts).toHaveLength(1);
    // The other group stays queued over several polls although the startup
    // request is still valid.
    await blocked.get("second")!.promise;
    await afterClockReads(10);
    expect(starts).toHaveLength(1);
    finish.resolve();
    expect(await Promise.race(groups)).toMatchObject({ status: 0 });
    groups.push(run("late"));
    await blocked.get("late")!.promise;
    expect(starts).toHaveLength(1);
    expect(scheduler.poll(holder).state).toBe("running");
  } finally {
    finish.resolve();
    scheduler.release(holder);
    await Promise.allSettled(groups);
    admission.close();
  }
});

test("cooperative constituents share exclusive resources without exposing them to other runs", () => {
  const { scheduler, request } = fixture();
  const cohort = "a".repeat(36);
  const first = scheduler.enqueue({
    ...request,
    workers: 1,
    memoryMiB: 1,
    resources: ["*"],
    cohort,
  });
  const second = scheduler.enqueue({
    ...request,
    workers: 1,
    memoryMiB: 1,
    resources: ["*"],
    cohort,
  });
  expect(scheduler.poll(second).state).toBe(request.workers >= 2 ? "running" : "queued");
  const outside = scheduler.enqueue({
    ...request,
    owner: "b".repeat(64),
    workers: 1,
    memoryMiB: 1,
  });
  expect(scheduler.poll(outside).state).toBe("queued");
  scheduler.release(first);
  expect(scheduler.poll(second).state).toBe("running");
  expect(scheduler.poll(outside).state).toBe("queued");
  scheduler.release(second);
  expect(scheduler.poll(outside).state).toBe("running");
  scheduler.release(outside);
});

test("independent processes share admission; a dead owner is recovered without redispatch", async () => {
  const { scheduler, directory, request } = fixture();
  scheduler.timing.lookMs = 0;
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const scheduler = (${HOST_TEST_SCHEDULER_SOURCE})(${JSON.stringify({ directory, workers: request.workers, memoryMiB: 128 })}); const id = scheduler.enqueue(${JSON.stringify(request)}); console.log(id); setTimeout(() => process.exit(1), 180_000);`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const reader = child.stdout.getReader();
    const chunk = await reader.read();
    expect(new TextDecoder().decode(chunk.value).trim()).toMatch(/^[a-f0-9-]{36}$/);
    reader.releaseLock();
    const next = scheduler.enqueue({ ...request, owner: "b".repeat(64) });
    expect(scheduler.poll(next).state).toBe("queued");
    child.kill("SIGKILL");
    await child.exited;
    expect(scheduler.poll(next).state).toBe("running");
    scheduler.release(next);
  } finally {
    child.kill();
    await child.exited;
  }
});

test("separate runners queue without starting children and cancellation removes their ticket", async () => {
  const { directory } = fixture();
  const env = { ORKESTRATOR_TEST_SCHEDULER_DIR: directory };
  const a = createTestAdmission(directory, env, () => {}),
    b = createTestAdmission(directory, env, () => {});
  let finish!: () => void,
    started = false;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const group = { name: "fixture", command: "unused", args: [], exclusive: true };
  const running = a.run(group, async () => {
    started = true;
    await gate;
    return { status: 0 };
  });
  expect(started).toBe(true);
  let duplicateStarted = false;
  const pending = b.run(group, async () => {
    duplicateStarted = true;
    return { status: 0 };
  });
  await Bun.sleep(150);
  expect(duplicateStarted).toBe(false);
  b.cancel();
  expect(await pending).toMatchObject({ status: 75, infrastructureError: true });
  finish();
  expect(await running).toMatchObject({ status: 0 });
  a.close();
  b.close();
});

test("complete aggregate runs from different worktrees never overlap", async () => {
  // Three one-worker groups need 3 GiB together. Match the fixture's budget
  // when each admission opens the empty queue and reseeds it.
  const hardware = { cores: 4, memoryMiB: 8192 };
  const budget = { workers: 4, memoryMiB: 4096 };
  const { directory } = fixture({ ...budget, hardware });
  const env = {
    ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
    ORKESTRATOR_TEST_HOST_WORKERS: String(budget.workers),
    ORKESTRATOR_TEST_HOST_MEMORY_MIB: String(budget.memoryMiB),
  };
  const worktree = () => {
    const root = mkdtempSync(path.join(tmpdir(), "test-admission-worktree-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    return root;
  };
  const first = createTestAdmission(worktree(), env, () => {}, { exclusiveSuite: true, hardware });
  const secondQueued = Promise.withResolvers<void>();
  const second = createTestAdmission(
    worktree(),
    env,
    (line) => {
      if (line.startsWith("QUEUED a:")) secondQueued.resolve();
    },
    { exclusiveSuite: true, hardware },
  );
  const affected = createTestAdmission(worktree(), env, () => {}, { hardware });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const started: string[] = [];
  const allStarted = Promise.withResolvers<void>();
  const group = (name: string) => ({ name, command: "unused", args: [], workers: 1 });
  const hold = (name: string) => async () => {
    if (started.push(name) === 3) allStarted.resolve();
    await gate;
    return { status: 0 };
  };
  // Groups of one run share the lease.
  const firstRuns = [
    first.run(group("a"), hold("first:a")),
    first.run(group("b"), hold("first:b")),
  ];
  const secondRun = second.run(group("a"), hold("second:a"));
  const affectedRun = affected.run(group("a"), hold("affected:a"));
  let firstClosed = false;
  try {
    await Promise.all([allStarted.promise, secondQueued.promise]);
    expect(started.sort()).toEqual(["affected:a", "first:a", "first:b"]);
    finish();
    await Promise.all([...firstRuns, affectedRun]);
    expect(started).not.toContain("second:a");
    first.close();
    firstClosed = true;
    expect(await secondRun).toMatchObject({ status: 0 });
    expect(started).toContain("second:a");
  } finally {
    second.cancel();
    finish();
    await Promise.allSettled([...firstRuns, affectedRun, secondRun]);
    if (!firstClosed) first.close();
    second.close();
    affected.close();
  }
});

test("unconfigured nested aggregate commands report incomplete instead of deadlocking", async () => {
  const lines: string[] = [];
  expect(
    await runAllTests({
      env: { ORKESTRATOR_TEST_PARENT_RESERVATION: "parent-run" },
      log: (line) => lines.push(line),
    }),
  ).toBe(75);
  expect(lines.join("\n")).toContain("avoided double reservation");
});

test("dead-owner cleanup drains the registered child group before returning capacity", async () => {
  const { scheduler, directory, request } = fixture();
  const owner = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
const scheduler = (${HOST_TEST_SCHEDULER_SOURCE})(${JSON.stringify({ directory, workers: request.workers, memoryMiB: 128 })});
const ticket = scheduler.enqueue(${JSON.stringify(request)});
const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 180_000)"], { detached: true, stdio: "ignore" });
scheduler.registerChild(ticket, child.pid);
console.log(child.pid); setTimeout(() => process.exit(1), 180_000);
`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  let childPid: number | undefined;
  try {
    const reader = owner.stdout.getReader();
    childPid = Number(new TextDecoder().decode((await reader.read()).value).trim());
    reader.releaseLock();
    expect(Number.isSafeInteger(childPid) && childPid > 1).toBe(true);
    const next = scheduler.enqueue({ ...request, owner: "b".repeat(64) });
    expect(scheduler.poll(next).state).toBe("queued");
    owner.kill("SIGKILL");
    await owner.exited;
    const deadline = Date.now() + 3000;
    while (scheduler.poll(next).state === "queued" && Date.now() < deadline) await Bun.sleep(20);
    expect(scheduler.poll(next).state).toBe("running");
    expect(() => process.kill(-childPid!, 0)).toThrow();
    scheduler.release(next);
  } finally {
    owner.kill("SIGKILL");
    await owner.exited;
    if (childPid && Number.isSafeInteger(childPid) && childPid > 1) {
      try {
        process.kill(-childPid, "SIGKILL");
      } catch {}
    }
  }
});

test("a reused owner pid releases capacity instead of stranding it", async () => {
  const { scheduler, directory, request } = fixture();
  const owner = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const scheduler = (${HOST_TEST_SCHEDULER_SOURCE})(${JSON.stringify({ directory, workers: request.workers, memoryMiB: 128 })}); const id = scheduler.enqueue(${JSON.stringify(request)}); console.log(id); setTimeout(() => process.exit(1), 180_000);`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const reader = owner.stdout.getReader();
    const id = new TextDecoder().decode((await reader.read()).value).trim();
    reader.releaseLock();
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    owner.kill("SIGKILL");
    await owner.exited;
    // Simulate pid reuse: the dead owner's pid now belongs to an unrelated live
    // process, so only the birth token can tell them apart.
    const db = new Database(path.join(directory, "queue.sqlite"));
    try {
      db.query("UPDATE jobs SET pid=?, pidBorn=? WHERE id=?").run(
        process.pid,
        "unrelated-live-process",
        id,
      );
    } finally {
      db.close();
    }
    const next = scheduler.enqueue({ ...request, owner: "b".repeat(64) });
    expect(scheduler.poll(next).state).toBe("running");
    scheduler.release(next);
  } finally {
    owner.kill("SIGKILL");
    await owner.exited;
  }
});

test("admission queue time excludes runner setup and idle gaps", async () => {
  const { directory } = fixture();
  const channel = path.join(directory, "channel.json");
  // Only the test moves this clock, so the time a busy host really takes to
  // admit a group cannot reach the totals. Every span is a different power of
  // ten: a wrong total shows which one was counted.
  const SETUP_MS = 1,
    WAIT_MS = 10,
    RUN_MS = 100,
    IDLE_MS = 1_000,
    TEARDOWN_MS = 10_000;
  let elapsed = 0;
  const admission = createTestAdmission(
    directory,
    {
      ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
      ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel,
    },
    (line) => {
      // The group has joined the queue here and is not admitted yet.
      if (line === "QUEUED timing: waiting for host capacity") elapsed += WAIT_MS;
    },
    { clock: () => elapsed },
  );
  const published = () => {
    const { queuedMs, executionMs } = JSON.parse(readFileSync(channel, "utf8")) as {
      queuedMs: number;
      executionMs: number;
    };
    return { queuedMs, executionMs };
  };
  const group = { name: "timing", command: "unused", args: [], exclusive: true };
  const execute = async () => {
    elapsed += RUN_MS;
    return { status: 0 };
  };
  try {
    elapsed += SETUP_MS; // before the first group
    expect((await admission.run(group, execute)).status).toBe(0);
    expect(published()).toEqual({ queuedMs: WAIT_MS, executionMs: RUN_MS });
    elapsed += IDLE_MS; // between groups
    expect((await admission.run(group, execute)).status).toBe(0);
    elapsed += TEARDOWN_MS; // after the last group
  } finally {
    admission.close();
  }
  expect(published()).toEqual({ queuedMs: 2 * WAIT_MS, executionMs: 2 * RUN_MS });
});

test("a failed publish in the admission finally does not discard a group's result", async () => {
  const { directory } = fixture();
  const channelDirectory = path.join(directory, "channel");
  mkdirSync(channelDirectory);
  const channel = path.join(channelDirectory, "state.json");
  const admission = createTestAdmission(
    directory,
    {
      ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
      ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel,
    },
    () => {},
  );
  const group = { name: "fixture", command: "unused", args: [], exclusive: true };
  expect((await admission.run(group, async () => ({ status: 0 }))).status).toBe(0);
  rmSync(channelDirectory, { recursive: true, force: true });
  // The channel can no longer be written; the run must still resolve rather than
  // reject and lose the group's result.
  const result = await admission.run(group, async () => ({ status: 0 }));
  expect(result).toMatchObject({ status: 75, infrastructureError: true });
  admission.close();
});

test("cooperative admission continues on a dirty worktree and still refuses a moved HEAD", async () => {
  const { directory } = fixture();
  const worktree = path.join(directory, "worktree");
  mkdirSync(worktree);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: worktree,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  const head = git("rev-parse", "HEAD").trim();
  writeFileSync(path.join(worktree, "dirty.txt"), "changed\n");
  const notes: string[] = [];
  const channel = path.join(directory, "channel.json");
  let wall = 1_000;
  const admission = createTestAdmission(
    worktree,
    {
      ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
      ORKESTRATOR_VALIDATION_HEAD_REF: head,
      ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel,
    },
    (line) => {
      notes.push(line);
      // This diagnostic comes from the post-admission repository checks.
      if (line.includes("worktree is dirty")) wall += 2_000;
    },
    { now: () => wall, clock: () => wall },
  );
  const group = { name: "fixture", command: "unused", args: [], exclusive: true };
  try {
    const result = await admission.run(group, async () => ({ status: 0 }));
    expect(result).toMatchObject({ status: 0, queuedMs: 0 });
    expect(notes.some((line) => line.includes("worktree is dirty"))).toBe(true);
    expect(JSON.parse(readFileSync(channel, "utf8"))).toMatchObject({
      queuedMs: 0,
      executionMs: 2_000,
    });

    git("add", "dirty.txt");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "moved");
    const stale = await admission.run(group, async () => ({ status: 0 }));
    expect(stale).toMatchObject({ status: 75, infrastructureError: true });
    expect(String(stale.output)).toContain("Repository changed while queued");
  } finally {
    admission.close();
  }
});

// Learned group CPU and adaptive reservations. The pressure gate's tests are in
// test-admission-pressure-gate.test.ts.
const SCOPE = "test-scope";
// These tests reason about one fixed budget: 8 slots and 16 GiB on a host with
// 8 cores and 32 GiB. createTestAdmission opens its own scheduler on the
// fixture's directory, and a scheduler that opens with no job queued reseeds
// the budget from its own options, so the admission pins the same budget and
// hardware. Left to the defaults it took the build host's cores and memory: 4
// slots on a 4-CPU runner, which capped the 6-worker plan at 4. (Under Happy
// DOM, Bun's os.availableParallelism() reads navigator.hardwareConcurrency,
// which Happy DOM fixes at 8; that hid the dependency until this file moved
// to the node-only root set.)
const USAGE_HARDWARE = { cores: 8, memoryMiB: 32768 };
const USAGE_BUDGET = { workers: 8, memoryMiB: 16384 };
const usageFixture = () => fixture({ ...USAGE_BUDGET, hardware: USAGE_HARDWARE });
const usageEnv = (directory: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
  ORKESTRATOR_TEST_HOST_WORKERS: String(USAGE_BUDGET.workers),
  ORKESTRATOR_TEST_HOST_MEMORY_MIB: String(USAGE_BUDGET.memoryMiB),
  ...extra,
});
const usageOptions = { usageScope: SCOPE, hardware: USAGE_HARDWARE };
const usageGroup = { name: "usage group", command: "unused", args: [] as string[], workers: 6 };
const usageKeyFor = (group = usageGroup, tier = "default") => groupUsageKey(SCOPE, group, tier);
const queuedJobs = (directory: string) => {
  const db = new Database(path.join(directory, "queue.sqlite"), { readonly: true });
  try {
    return db
      .query<
        {
          workers: number;
          minWorkers: number | null;
          memory: number;
          resources: string;
          state: string;
        },
        []
      >("SELECT workers, minWorkers, memory, resources, state FROM jobs ORDER BY sequence")
      .all();
  } finally {
    db.close();
  }
};
const worktreeRoot = () => {
  const root = mkdtempSync(path.join(tmpdir(), "test-admission-worktree-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const until = async (condition: () => boolean, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await Bun.sleep(10);
  return condition();
};

test("an undisturbed measured group records its parallelism and reports it, with the default reservation unchanged", async () => {
  const { directory, scheduler } = usageFixture();
  const lines: string[] = [];
  const admission = createTestAdmission(
    worktreeRoot(),
    usageEnv(directory),
    (line) => lines.push(line),
    usageOptions,
  );
  let seen: ReturnType<typeof queuedJobs> = [];
  let measureCpu: boolean | undefined;
  try {
    // The admission sees the pinned budget whatever host runs the test.
    expect(admission.capacity).toEqual(USAGE_BUDGET);
    // History exists, but the adaptive switch is off: the plan is reserved as always.
    scheduler.recordUsage(usageKeyFor(), 0.5);
    const result = await admission.run(usageGroup, async (group) => {
      measureCpu = group.measureCpu;
      seen = queuedJobs(directory);
      return { status: 0, cpu: { ms: 4_200, spanMs: 3_000 } };
    });
    expect(measureCpu).toBe(true);
    expect(seen).toHaveLength(1);
    // The whole 6-worker plan fits the 8-slot budget, so it is reserved as planned.
    expect(seen[0]).toMatchObject({ workers: 6, minWorkers: null, state: "running" });
    expect(lines.filter((line) => line.startsWith("RUNNING"))).toEqual([
      expect.stringMatching(/^RUNNING usage group \(6 worker slots; waited \d+\.\ds\)$/),
    ]);
    expect(result.observedCores).toBeCloseTo(1.4, 5);
    expect(result.reservedSlots).toBe(6);
    expect(result.queuedMs).toBeGreaterThanOrEqual(0);
    // Busiest of the last runs, rounded up: the earlier 0.5 and this 1.4.
    expect(scheduler.estimateWorkers(usageKeyFor())).toBe(2);
  } finally {
    admission.close();
  }
});

test("groups that ran too short, failed or were disturbed do not teach the scheduler", async () => {
  const { directory, scheduler } = usageFixture();
  const admission = createTestAdmission(
    worktreeRoot(),
    usageEnv(directory),
    () => {},
    usageOptions,
  );
  const cpu = { ms: 9_000, spanMs: 3_000 };
  const run = (
    result: Parameters<typeof admission.run>[1] extends (g: never) => Promise<infer R> ? R : never,
  ) => admission.run(usageGroup, async () => result);
  try {
    const disturbed = [
      await run({ status: 1, cpu }),
      await run({ status: 1, cpu: { ms: 900, spanMs: 999 }, timeoutReason: "absolute" }),
      // It waited for the machine, which says nothing about its use.
      await run({ status: 1, cpu: { ms: 90_000, spanMs: 90_000 }, timeoutReason: "waiting" }),
      // Stopped by something else than its time limit, maybe still setting up.
      await run({ status: 1, cpu, timeoutReason: "no-progress" }),
      await run({ status: 0, cpu, outputLimitExceeded: true }),
      await run({ status: 0, cpu, infrastructureError: true }),
      await run({ status: 0, cpu: { ms: 900, spanMs: 999 } }),
      await run({ status: 0 }),
    ];
    for (const result of disturbed) {
      expect(result.observedCores).toBeUndefined();
      expect(result.reservedSlots).toBeUndefined();
      // The admission wait is reported whatever the outcome.
      expect(result.queuedMs).toBeGreaterThanOrEqual(0);
    }
    expect(scheduler.estimateWorkers(usageKeyFor())).toBeUndefined();
    // A cancelled run is not learned from either.
    const cancelling = admission.run(usageGroup, async () => {
      admission.cancel();
      return { status: 0, cpu };
    });
    expect((await cancelling).observedCores).toBeUndefined();
    expect(scheduler.estimateWorkers(usageKeyFor())).toBeUndefined();
  } finally {
    admission.close();
  }
});

test("a group that reaches its time limit reserves what it used the next time", async () => {
  const { directory } = usageFixture();
  const admission = createTestAdmission(
    worktreeRoot(),
    usageEnv(directory, { [ADAPTIVE_RESERVATION_ENV]: "1" }),
    () => {},
    usageOptions,
  );
  const wide = { ...usageGroup, workers: 8 };
  const reserved: number[] = [];
  const run = (reason: "absolute" | "no-progress", ms: number, spanMs: number) =>
    admission.run(wide, async () => {
      reserved.push(queuedJobs(directory)[0]!.workers);
      return { status: 1, timeoutReason: reason, cpu: { ms, spanMs } };
    });
  try {
    // One of its eight slots.
    const first = await run("absolute", 9_000, 10_000);
    // It counts for the next reservation, not as an undisturbed measurement.
    expect(first.observedCores).toBeUndefined();
    await run("no-progress", 70_000, 40_000);
    await run("absolute", 9_000, 10_000);
    expect(reserved).toEqual([8, 1, 2]);
  } finally {
    admission.close();
  }
});

test("a group that is stopped is measured before it ends", async () => {
  const { directory, scheduler } = usageFixture();
  let at = 0;
  const cpu = new Map<number, number>();
  const start = (ranMs: number, shared = false) => {
    const child = fakePid(ranMs + (shared ? 1 : 0));
    const admission = createTestAdmission(worktreeRoot(), usageEnv(directory), () => {}, {
      ...usageOptions,
      clock: () => at,
      readTreeCpu: () => cpu,
    });
    const run = admission.run(
      usageGroup,
      async (group) => {
        group.onSpawn!(child);
        at += ranMs;
        cpu.set(child, ranMs * 2.5);
        // As the runner does when it is told to stop.
        admission.measureBeforeStop();
        cpu.clear();
        admission.cancel();
        return { status: null, cpu: { ms: 1, spanMs: ranMs } };
      },
      { shared },
    );
    return run.finally(() => admission.close());
  };
  // Too short to have left its setup, and one group of a shared reservation.
  await start(29_999);
  await start(40_000, true);
  expect(scheduler.estimateWorkers(usageKeyFor())).toBeUndefined();
  await start(30_000);
  expect(scheduler.estimateWorkers(usageKeyFor())).toBe(3);
});

test("a group waits for a place in a full queue, can be cancelled there and says when time ran out", async () => {
  const { directory, scheduler } = usageFixture();
  const fill = () => {
    const tickets = Array.from({ length: 256 }, () =>
      scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 1 }),
    );
    return () => {
      const queue = new Database(path.join(directory, "queue.sqlite"));
      queue
        .query(`DELETE FROM jobs WHERE id IN (${tickets.map(() => "?").join()})`)
        .run(...tickets);
      queue.close();
    };
  };
  let at = 0;
  let ran = 0;
  const lines: string[] = [];
  const channel = path.join(directory, "channel.json");
  const open = () =>
    createTestAdmission(
      worktreeRoot(),
      usageEnv(directory, { ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel }),
      (line) => lines.push(line),
      { ...usageOptions, now: () => at, queuePollMs: 1 },
    );
  const run = (admission: ReturnType<typeof open>) =>
    admission.run(usageGroup, async () => {
      ran += 1;
      return { status: 0 };
    });
  const full = () => lines.some((line) => line.endsWith("test queue, which is full"));
  const published = () =>
    JSON.parse(readFileSync(channel, "utf8")) as {
      state: string;
      queueExpired?: boolean;
      groupTimedOut?: boolean;
    };

  const empty = fill();
  const first = open();
  try {
    const waiting = run(first);
    expect(await until(full)).toBe(true);
    expect(published()).toMatchObject({ state: "queued" });
    expect(ran).toBe(0);
    empty();
    expect((await waiting).status).toBe(0);
    expect(ran).toBe(1);
  } finally {
    first.close();
  }

  let emptyAgain = fill();
  try {
    lines.length = 0;
    const second = open();
    const cancelled = run(second);
    expect(await until(full)).toBe(true);
    second.cancel();
    expect(await cancelled).toMatchObject({
      status: 75,
      output: "Validation was cancelled while queued",
    });
    second.close();
    expect(published().queueExpired).toBeUndefined();

    // A group's own limit is kept apart from the wait for a place.
    emptyAgain();
    const limited = open();
    await limited.run(usageGroup, async () => ({ status: 1, timeoutReason: "absolute" as const }));
    limited.close();
    expect(published()).toMatchObject({ state: "incomplete", groupTimedOut: true });
    emptyAgain = fill();

    lines.length = 0;
    const third = open();
    const expired = run(third);
    expect(await until(full)).toBe(true);
    at += 24 * 60 * 60_000;
    expect(await expired).toMatchObject({
      status: 75,
      output: "Host capacity wait expired; tests did not run",
      queuedMs: 24 * 60 * 60_000,
    });
    third.close();
    expect(published()).toMatchObject({ state: "incomplete", queueExpired: true });
    expect(published().groupTimedOut).toBeUndefined();
    expect(ran).toBe(1);
  } finally {
    emptyAgain();
  }
}, 30_000);

test("a group's usage key is shared across worktrees and separates what changes its CPU use", () => {
  const timings = (name: string) => [
    "test",
    "--timings",
    `/tmp/orkestrator-test-timings.abc.${name}/root.json`,
  ];
  const base = { ...usageGroup, args: timings("one") };
  const key = usageKeyFor(base);
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(usageKeyFor({ ...base, args: timings("two") })).toBe(key);
  expect(usageKeyFor(base, "slow")).not.toBe(key);
  expect(groupUsageKey("other-repository", base, "default")).not.toBe(key);
  expect(usageKeyFor({ ...base, workers: 4 })).not.toBe(key);
  expect(usageKeyFor({ ...base, args: [...base.args, "--changed=main"] })).not.toBe(key);
  expect(usageKeyFor({ ...base, name: "another group" })).not.toBe(key);
});

test("adaptive reservation is off by default and unaffected by history", async () => {
  const { directory, scheduler } = usageFixture();
  scheduler.recordUsage(usageKeyFor(), 0.3);
  for (const env of [
    usageEnv(directory),
    usageEnv(directory, { [ADAPTIVE_RESERVATION_ENV]: "0" }),
    usageEnv(directory, { [ADAPTIVE_RESERVATION_ENV]: "true" }),
  ]) {
    const admission = createTestAdmission(worktreeRoot(), env, () => {}, usageOptions);
    let seen: ReturnType<typeof queuedJobs> = [];
    try {
      await admission.run(usageGroup, async () => {
        seen = queuedJobs(directory);
        return { status: 0 };
      });
      expect(seen).toHaveLength(1);
      // History of 0.3 cores is ignored: the full 6-worker plan, with no elastic floor.
      expect(seen[0]).toMatchObject({ workers: 6, minWorkers: null });
    } finally {
      admission.close();
    }
  }
});

test("adaptive reservation sizes a group from its last runs, bounded by the plan, with an elastic floor", async () => {
  const { directory, scheduler } = usageFixture();
  const lines: string[] = [];
  const admission = createTestAdmission(
    worktreeRoot(),
    usageEnv(directory, { [ADAPTIVE_RESERVATION_ENV]: "1" }),
    (line) => lines.push(line),
    usageOptions,
  );
  const reserved = async (group = usageGroup) => {
    let seen: ReturnType<typeof queuedJobs> = [];
    await admission.run(group, async () => {
      seen = queuedJobs(directory);
      return { status: 0 };
    });
    return seen[0];
  };
  try {
    // No history: the plan, with no floor, exactly as without the switch. Six
    // planned workers fit the 8-slot budget, and their 6 x 1 GiB fits 16 GiB.
    expect(await reserved()).toMatchObject({ workers: 6, minWorkers: null, memory: 6144 });
    expect(lines.filter((line) => line.startsWith("RUNNING"))[0]).toMatch(
      /^RUNNING usage group \(6 worker slots; waited \d+\.\ds\)$/,
    );
    // Busiest of the last five runs, rounded up.
    for (const parallelism of [0.4, 2.2, 1.1]) scheduler.recordUsage(usageKeyFor(), parallelism);
    // Only CPU slots adapt: the group still starts all six planned Bun
    // workers, so memory, which is not elastic, is reserved for six.
    expect(await reserved()).toMatchObject({ workers: 3, minWorkers: 1, memory: 6144 });
    expect(lines.filter((line) => line.startsWith("RUNNING"))[1]).toContain("(3 worker slots;");
    expect(lines.filter((line) => line.startsWith("RUNNING"))[1]).toContain(
      "adaptive: learned 3 of 6 planned",
    );
    // A group that learned it needs one core still reserves memory for its plan.
    const single = { ...usageGroup, name: "single core" };
    for (let run = 0; run < 5; run += 1) scheduler.recordUsage(usageKeyFor(single), 0.2);
    expect(await reserved(single)).toMatchObject({ workers: 1, minWorkers: 1, memory: 6144 });
    // Never above the plan.
    scheduler.recordUsage(usageKeyFor(), 40);
    expect(await reserved()).toMatchObject({ workers: 6, minWorkers: 2 });
    // An exclusive group keeps its whole-host reservation.
    const exclusive = { ...usageGroup, name: "exclusive", exclusive: true };
    scheduler.recordUsage(usageKeyFor(exclusive), 1);
    expect((await reserved(exclusive))?.resources).toBe('["*"]');
  } finally {
    admission.close();
  }
});

test("a mostly waiting group starts on a busy host only when adaptive reservation is on", async () => {
  const { directory, scheduler } = usageFixture();
  scheduler.recordUsage(usageKeyFor(), 3.5); // learned: 4 of 6 planned
  const hold = scheduler.enqueue({ owner: "b".repeat(64), workers: 6, memoryMiB: 1 });
  const run = (env: NodeJS.ProcessEnv) => {
    const lines: string[] = [];
    const admission = createTestAdmission(
      worktreeRoot(),
      usageEnv(directory, env),
      (line) => lines.push(line),
      usageOptions,
    );
    let started = false;
    const finished = admission.run(usageGroup, async () => {
      started = true;
      return { status: 0 };
    });
    return { admission, lines, finished, started: () => started };
  };
  const off = run({});
  const on = run({ [ADAPTIVE_RESERVATION_ENV]: "1" });
  try {
    expect(await until(on.started)).toBe(true);
    // 2 of 8 slots are free: the floor (1) lets it start with them.
    expect(on.lines.find((line) => line.startsWith("RUNNING"))).toContain("(2 worker slots;");
    await on.finished;
    // The default run has been told why it waits, and has not started.
    expect(await until(() => off.lines.some((line) => line.includes("worker slots")))).toBe(true);
    expect(off.started()).toBe(false);
    off.admission.cancel();
    expect(await off.finished).toMatchObject({ status: 75, infrastructureError: true });
  } finally {
    scheduler.release(hold);
    on.admission.close();
    off.admission.close();
  }
});

test("host pressure is read from /proc, and anything unreadable is not pressure data", () => {
  const proc = mkdtempSync(path.join(tmpdir(), "test-admission-proc-"));
  cleanups.push(() => rmSync(proc, { recursive: true, force: true }));
  mkdirSync(path.join(proc, "pressure"));
  const write = (file: string, text: string) => writeFileSync(path.join(proc, file), text);
  write("pressure/cpu", "some avg10=12.50 avg60=3.00 avg300=1.00 total=1\n");
  write(
    "pressure/memory",
    "some avg10=0.25 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
  );
  write("meminfo", "MemTotal:       16000000 kB\nMemFree: 100 kB\nMemAvailable:    4000000 kB\n");
  expect(readHostPressure(proc, "linux")).toEqual({
    cpuSomeAvg10: 12.5,
    memorySomeAvg10: 0.25,
    memoryAvailablePercent: 25,
  });
  expect(readHostPressure(proc, "darwin")).toBeUndefined();
  expect(readHostPressure(path.join(proc, "missing"), "linux")).toBeUndefined();
  write("pressure/cpu", "no pressure here\n");
  expect(readHostPressure(proc, "linux")).toBeUndefined();
  write("pressure/cpu", "some avg10=1.00 avg60=3.00 avg300=1.00 total=1\n");
  write("meminfo", "MemTotal: 0 kB\nMemAvailable: 0 kB\n");
  expect(readHostPressure(proc, "linux")).toBeUndefined();
  write("meminfo", "MemTotal: 100 kB\n");
  expect(readHostPressure(proc, "linux")).toBeUndefined();
});
