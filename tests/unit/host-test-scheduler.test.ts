import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import {
  createHostTestScheduler,
  HOST_TEST_SCHEDULER_SOURCE,
  testSchedulingPolicy,
  VALIDATION_RUN_NOW_SUFFIX,
} from "../../packages/protocol/src/node/host-test-scheduler";
import {
  ADAPTIVE_RESERVATION_ENV,
  AGGREGATE_PRESSURE_GATE_ENV,
  AGGREGATE_PRESSURE_MAX_ENV,
  AGGREGATE_PRESSURE_SETTLE_ENV,
  AGGREGATE_SUITE_RESOURCE,
  createTestAdmission,
  groupUsageKey,
  readHostPressure,
  type HostPressure,
} from "../../scripts/test-admission";
import { createTestTimingsDirectory, runAllTests } from "../../scripts/test-all";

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

test("a group deadline that passes while queued releases the ticket and starts no child", async () => {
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
        deadline: 5_000,
      },
      async () => {
        started = true;
        return { status: 0 };
      },
    );
    wall = 6_000;
    const result = await pending;
    expect(started).toBe(false);
    expect(result).toMatchObject({ status: 75, infrastructureError: true });
    expect(result.output).toContain("deadline passed while waiting for host capacity");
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

test("an admitted group's watchdog is trimmed to what is left of its deadline", async () => {
  const { directory } = fixture({ workers: 2, memoryMiB: 4096 });
  let wall = 1_000;
  const admission = createTestAdmission(
    directory,
    { ORKESTRATOR_TEST_SCHEDULER_DIR: directory },
    () => {},
    { now: () => wall },
  );
  const received: (number | undefined)[] = [];
  const execute = async (group: { timeoutMs?: number }) => {
    received.push(group.timeoutMs);
    return { status: 0 };
  };
  try {
    wall = 4_000;
    await admission.run(
      { name: "rerun a", command: "unused", args: [], timeoutMs: 300_000, deadline: 5_000 },
      execute,
    );
    await admission.run(
      { name: "rerun b", command: "unused", args: [], timeoutMs: 500, deadline: 5_000 },
      execute,
    );
    await admission.run({ name: "plain", command: "unused", args: [], timeoutMs: 700 }, execute);
    expect(received).toEqual([1_000, 500, 700]);
  } finally {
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

test("forced admission bypasses worker and memory budgets while preserving exclusive resources", () => {
  const { scheduler, request } = fixture();
  const holder = scheduler.enqueue({ ...request, resources: ["simulator"] });
  const exclusive = scheduler.enqueue({ ...request, resources: ["simulator"] });
  expect(scheduler.forceAdmit(exclusive)).toBe(false);
  expect(scheduler.poll(exclusive)).toMatchObject({
    state: "queued",
    blockedOn: ["simulator"],
    queueReason: expect.stringContaining("exclusive resource"),
  });
  const forced = scheduler.enqueue({ ...request });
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
  expect(scheduler.poll(exclusive).state).toBe("queued");
  scheduler.release(forced);
  expect(scheduler.poll(exclusive).state).toBe("running");
  scheduler.release(exclusive);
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
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const scheduler = (${HOST_TEST_SCHEDULER_SOURCE})(${JSON.stringify({ directory, workers: request.workers, memoryMiB: 128 })}); const id = scheduler.enqueue(${JSON.stringify(request)}); console.log(id); setInterval(() => {}, 1000);`,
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
  const second = createTestAdmission(worktree(), env, () => {}, { exclusiveSuite: true, hardware });
  const affected = createTestAdmission(worktree(), env, () => {}, { hardware });
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const started: string[] = [];
  const group = (name: string) => ({ name, command: "unused", args: [], workers: 1 });
  const hold = (name: string) => async () => {
    started.push(name);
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
  await Bun.sleep(300);
  expect(started.sort()).toEqual(["affected:a", "first:a", "first:b"]);
  finish();
  await Promise.all([...firstRuns, affectedRun]);
  expect(await secondRun).toMatchObject({ status: 0 });
  expect(started).toContain("second:a");
  first.close();
  second.close();
  affected.close();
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
const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
scheduler.registerChild(ticket, child.pid);
console.log(child.pid); setInterval(() => {}, 1000);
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
      `const scheduler = (${HOST_TEST_SCHEDULER_SOURCE})(${JSON.stringify({ directory, workers: request.workers, memoryMiB: 128 })}); const id = scheduler.enqueue(${JSON.stringify(request)}); console.log(id); setInterval(() => {}, 1000);`,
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
  const admission = createTestAdmission(
    directory,
    {
      ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
      ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel,
    },
    () => {},
  );
  const group = { name: "timing", command: "unused", args: [], exclusive: true };
  await Bun.sleep(350); // setup before the first group
  await admission.run(group, async () => ({ status: 0 }));
  await Bun.sleep(350); // idle gap between groups
  await admission.run(group, async () => ({ status: 0 }));
  admission.close();
  const value = JSON.parse(readFileSync(channel, "utf8")) as { queuedMs: number };
  expect(value.queuedMs).toBeLessThan(200);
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

// Learned group CPU, adaptive reservations and the experimental pressure gate.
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

test("only undisturbed groups that ran at least a second teach the scheduler", async () => {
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
      await run({ status: 0, cpu, timeoutReason: "absolute" }),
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

describe("experimental aggregate pressure gate", () => {
  const calm: HostPressure = { cpuSomeAvg10: 2, memorySomeAvg10: 0, memoryAvailablePercent: 60 };

  /** A pressure reader that counts how often the gate consulted it. */
  const watched = (sample: () => HostPressure | undefined) => {
    let reads = 0;
    return { read: () => (reads++, sample()), reads: () => reads };
  };
  /** Waits for the gate to have judged the host a few more times. */
  const judged = (probe: ReturnType<typeof watched>, more = 3) => {
    const target = probe.reads() + more;
    return until(() => probe.reads() >= target, 10_000);
  };
  /**
   * A wall clock that counts its reads. The queue loop reads it on every pass,
   * so a few more reads prove the gate condition was weighed a few more times.
   */
  const countedClock = () => {
    let reads = 0;
    const read = () => (reads++, Date.now());
    const passes = (more = 5) => {
      const target = reads + more;
      return until(() => reads >= target, 10_000);
    };
    return { read, passes };
  };

  function setup(workers = 8) {
    const { directory } = fixture({ workers, memoryMiB: 16384 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runs: Array<{ close: () => void; cancel: () => void }> = [];
    const start = (
      env: NodeJS.ProcessEnv,
      readPressure?: () => HostPressure | undefined,
      lines: string[] = [],
      now?: () => number,
    ) => {
      const admission = createTestAdmission(
        worktreeRoot(),
        { ORKESTRATOR_TEST_SCHEDULER_DIR: directory, ...env },
        (line) => lines.push(line),
        // Poll and re-read pressure quickly: these tests wait for the gate to
        // have been weighed several times, not for real PSI averages to move.
        {
          exclusiveSuite: true,
          readPressure,
          usageScope: SCOPE,
          now,
          queuePollMs: 5,
          pressureCheckMs: 10,
        },
      );
      runs.push(admission);
      let started = false;
      const finished = admission.run(
        { name: "suite", command: "unused", args: [], workers: 1 },
        async () => {
          started = true;
          await gate;
          return { status: 0 };
        },
      );
      return { admission, finished, started: () => started, lines };
    };
    const finish = async (...pending: Array<Promise<unknown>>) => {
      release();
      await Promise.all(pending);
      for (const run of runs) run.close();
    };
    return { directory, start, finish, release };
  }
  const enabled = { [AGGREGATE_PRESSURE_GATE_ENV]: "1", [AGGREGATE_PRESSURE_SETTLE_ENV]: "0" };

  test("default: a second complete run waits however calm the host is", async () => {
    const { directory, start, finish } = setup();
    const probe = watched(() => calm);
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const second = start({}, probe.read);
    const wrongValue = start({ [AGGREGATE_PRESSURE_GATE_ENV]: "true" }, probe.read);
    const waiting = (run: { lines: string[] }) =>
      until(() => run.lines.some((line) => line.includes("exclusive resource held by worktree")));
    expect(await waiting(second)).toBe(true);
    expect(await waiting(wrongValue)).toBe(true);
    expect(second.started()).toBe(false);
    expect(wrongValue.started()).toBe(false);
    expect(probe.reads()).toBe(0);
    expect(queuedJobs(directory).filter((job) => job.state === "queued")).toHaveLength(2);
    second.admission.cancel();
    wrongValue.admission.cancel();
    await finish(first.finished, second.finished, wrongValue.finished);
  });

  test("a calm host admits a second complete run beside the first, and no third", async () => {
    const { directory, start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const lines: string[] = [];
    const second = start(enabled, () => calm, lines);
    expect(await until(second.started)).toBe(true);
    expect(
      lines.some((line) => line.startsWith("ADMITTING suite alongside another complete run")),
    ).toBe(true);
    // The two runs hold different complete-run locks.
    const held = queuedJobs(directory).map((job) => job.resources);
    expect(new Set(held).size).toBe(2);
    const probe = watched(() => calm);
    const third = start(enabled, probe.read);
    // The gate says yes to the third run as well, so it moves to the overflow
    // lock, which the second run holds: it queues there, again.
    const queuedBehind = () =>
      third.lines.filter((line) => line.includes("exclusive resource held by worktree")).length;
    expect(await until(() => queuedBehind() >= 2)).toBe(true);
    expect(probe.reads()).toBeGreaterThan(0);
    expect(third.started()).toBe(false);
    third.admission.cancel();
    await finish(first.finished, second.finished, third.finished);
  });

  test("pressure above the threshold keeps the mutex until it clears", async () => {
    const { start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    let sample: HostPressure = { ...calm, cpuSomeAvg10: 35 };
    const probe = watched(() => sample);
    const second = start(enabled, probe.read);
    expect(await judged(probe)).toBe(true);
    expect(second.started()).toBe(false);
    sample = { ...calm, cpuSomeAvg10: 19.9 };
    expect(await until(second.started)).toBe(true);
    await finish(first.finished, second.finished);
  });

  test("the threshold is tunable", async () => {
    const { start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const probe = watched(() => calm);
    const second = start({ ...enabled, [AGGREGATE_PRESSURE_MAX_ENV]: "1" }, probe.read);
    expect(await judged(probe)).toBe(true);
    expect(second.started()).toBe(false);
    second.admission.cancel();
    await finish(first.finished, second.finished);
  });

  test("a missing, failing or non-finite reading fails closed", async () => {
    const { start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const probes = [
      watched(() => undefined),
      watched(() => {
        throw new Error("EACCES");
      }),
      watched(() => ({ ...calm, cpuSomeAvg10: Number.NaN })),
    ];
    const runs = probes.map((probe) => start(enabled, probe.read));
    for (const probe of probes) expect(await judged(probe)).toBe(true);
    for (const run of runs) {
      expect(run.started()).toBe(false);
      run.admission.cancel();
    }
    await finish(first.finished, ...runs.map((run) => run.finished));
  });

  test("too little free memory keeps the mutex", async () => {
    const { start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    const lowMemory = watched(() => ({ ...calm, memoryAvailablePercent: 10 }));
    const stalled = watched(() => ({ ...calm, memorySomeAvg10: 8 }));
    const second = start(enabled, lowMemory.read);
    const third = start(enabled, stalled.read);
    expect(await judged(lowMemory)).toBe(true);
    expect(await judged(stalled)).toBe(true);
    expect(second.started()).toBe(false);
    expect(third.started()).toBe(false);
    second.admission.cancel();
    third.admission.cancel();
    await finish(first.finished, second.finished, third.finished);
  });

  test("calm must hold for the whole settle window, and one hot sample restarts it", async () => {
    const { start, finish } = setup();
    const first = start({});
    expect(await until(first.started)).toBe(true);
    // A fake wall clock makes the window exact; the gate reads it at most every 250 ms.
    let clock = 1_000;
    let sample: HostPressure = calm;
    const probe = watched(() => sample);
    const second = start(
      { ...enabled, [AGGREGATE_PRESSURE_SETTLE_ENV]: "2500" },
      probe.read,
      [],
      () => clock,
    );
    const tick = async (to: number, next?: HostPressure) => {
      clock = to;
      if (next) sample = next;
      expect(await judged(probe, 1)).toBe(true);
    };
    expect(probe.reads()).toBe(1); // judged calm at 1000, synchronously on enqueue
    await tick(2_000);
    await tick(3_000);
    expect(second.started()).toBe(false);
    await tick(3_400, { ...calm, cpuSomeAvg10: 90 }); // one hot sample
    await tick(3_800, calm); // calm again since 3800; calm since 1000 would already qualify
    await tick(5_800);
    expect(second.started()).toBe(false);
    await tick(6_400);
    expect(await until(second.started)).toBe(true);
    await finish(first.finished, second.finished);
  });

  test("a wait on another exclusive resource is not excused, however calm the host is", async () => {
    const { directory, start, finish } = setup();
    const other = "b".repeat(64);
    const queueOn = createHostTestScheduler({ directory, workers: 8, memoryMiB: 16384 });
    const [hostResource] = queueOn.resources(other, ["host:shared-device"]);
    // Neither holder is a complete run: one holds an inherited host resource,
    // the other the whole host. Each run below inherits that host resource.
    const holders = [
      { resources: [hostResource!], label: "an inherited host resource" },
      { resources: ["*"], label: "a whole-host reservation" },
    ];
    try {
      for (const holder of holders) {
        const hold = queueOn.enqueue({
          owner: other,
          workers: 1,
          memoryMiB: 1,
          resources: holder.resources,
        });
        expect(queueOn.poll(hold).state).toBe("running");
        const probe = watched(() => calm);
        const clock = countedClock();
        const lines: string[] = [];
        const run = start(
          { ...enabled, ORKESTRATOR_VALIDATION_RESOURCES: JSON.stringify([hostResource]) },
          probe.read,
          lines,
          clock.read,
        );
        expect(
          await until(() => lines.some((line) => line.includes("exclusive resource held by"))),
        ).toBe(true);
        // Give a gate that would wrongly open every chance to.
        expect(await clock.passes()).toBe(true);
        expect(probe.reads(), holder.label).toBe(0);
        expect(
          lines.some((line) => line.startsWith("ADMITTING")),
          holder.label,
        ).toBe(false);
        expect(run.started(), holder.label).toBe(false);
        // Still queued on the primary complete-run lock, not the overflow lock.
        const queued = queuedJobs(directory).filter((job) => job.state === "queued");
        expect(queued, holder.label).toHaveLength(1);
        const suiteLocks = (JSON.parse(queued[0]!.resources) as string[]).filter(
          (resource) => resource !== hostResource && !resource.startsWith("worktree:"),
        );
        expect(suiteLocks, holder.label).toEqual(
          queueOn.resources(other, [AGGREGATE_SUITE_RESOURCE]),
        );
        run.admission.cancel();
        await run.finished;
        queueOn.release(hold);
      }
    } finally {
      queueOn.close();
      await finish();
    }
  });

  test("a wait on both the suite lock and another resource is not excused", async () => {
    const { directory, start, finish } = setup();
    const other = "b".repeat(64);
    const queueOn = createHostTestScheduler({ directory, workers: 8, memoryMiB: 16384 });
    const [hostResource] = queueOn.resources(other, ["host:shared-device"]);
    const first = start({ ORKESTRATOR_VALIDATION_RESOURCES: JSON.stringify([hostResource]) });
    try {
      expect(await until(first.started)).toBe(true);
      const probe = watched(() => calm);
      const clock = countedClock();
      const lines: string[] = [];
      const second = start(
        { ...enabled, ORKESTRATOR_VALIDATION_RESOURCES: JSON.stringify([hostResource]) },
        probe.read,
        lines,
        clock.read,
      );
      expect(
        await until(() => lines.some((line) => line.includes("exclusive resource held by"))),
      ).toBe(true);
      expect(await clock.passes()).toBe(true);
      // The overflow lock would not free the host resource, so there is nothing to excuse.
      expect(probe.reads()).toBe(0);
      expect(lines.some((line) => line.startsWith("ADMITTING"))).toBe(false);
      expect(second.started()).toBe(false);
      second.admission.cancel();
      await finish(first.finished, second.finished);
    } finally {
      queueOn.close();
    }
  });

  test("without a holder there is nothing to excuse and the gate never reads pressure", async () => {
    const { start, finish } = setup();
    const probe = watched(() => calm);
    const only = start(enabled, probe.read);
    expect(await until(only.started)).toBe(true);
    await finish(only.finished);
    expect(probe.reads()).toBe(0);
  });

  test("an affected or concurrent-allowed run takes no complete-run lock, gate or not", async () => {
    const { directory } = fixture({ workers: 4, memoryMiB: 8192 });
    const probe = watched(() => calm);
    const admission = createTestAdmission(
      worktreeRoot(),
      { ORKESTRATOR_TEST_SCHEDULER_DIR: directory, ...enabled },
      () => {},
      { readPressure: probe.read, usageScope: SCOPE },
    );
    try {
      let seen: ReturnType<typeof queuedJobs> = [];
      await admission.run({ name: "suite", command: "unused", args: [], workers: 1 }, async () => {
        seen = queuedJobs(directory);
        return { status: 0 };
      });
      expect(JSON.parse(seen[0]!.resources)).toHaveLength(1);
      expect(probe.reads()).toBe(0);
    } finally {
      admission.close();
    }
  });
});
