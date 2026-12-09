/**
 * Contention classes in host admission (`scripts/test-tiers.ts`): tolerant work
 * starts without free CPU slots or the complete-run lock; sensitive work waits
 * for a host with room, and a running sensitive job keeps that room.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import {
  createHostTestScheduler,
  testSchedulingPolicy,
} from "../../packages/protocol/src/node/host-test-scheduler";
import { buildRunGroups } from "../../scripts/test-all";
import { createTestAdmission } from "../../scripts/test-admission";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(workers = 4, memoryMiB = 128) {
  const directory = mkdtempSync(path.join(tmpdir(), "test-contention-fixture-"));
  const scheduler = createHostTestScheduler({ directory, workers, memoryMiB });
  cleanups.push(() => {
    scheduler.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, scheduler };
}
const owner = (letter: string) => letter.repeat(64);

test("a tolerant job starts on a full host, up to twice the slot budget", () => {
  const { scheduler } = fixture(4);
  const full = scheduler.enqueue({ owner: owner("a"), workers: 4, memoryMiB: 1, tolerant: true });
  expect(scheduler.poll(full)).toMatchObject({ state: "running", workers: 4 });
  const second = scheduler.enqueue({ owner: owner("b"), workers: 4, memoryMiB: 1, tolerant: true });
  // Oversubscribed: 8 of 4 slots reserved, all of them tolerant.
  expect(scheduler.poll(second)).toMatchObject({ state: "running", workers: 4 });
  const third = scheduler.enqueue({ owner: owner("c"), workers: 1, memoryMiB: 1, tolerant: true });
  expect(scheduler.poll(third).state).toBe("queued");
  expect(scheduler.poll(third).queueReason).toContain(
    "the contention-tolerant oversubscription ceiling",
  );
  scheduler.release(full);
  expect(scheduler.poll(third).state).toBe("running");
  scheduler.release(second);
  scheduler.release(third);
});

test("a sensitive job waits until tolerant work leaves it room", () => {
  const { scheduler } = fixture(4);
  const tolerant = scheduler.enqueue({
    owner: owner("a"),
    workers: 3,
    memoryMiB: 1,
    tolerant: true,
  });
  const sensitive = scheduler.enqueue({ owner: owner("b"), workers: 2, memoryMiB: 1 });
  expect(scheduler.poll(sensitive).state).toBe("queued");
  expect(scheduler.poll(sensitive).queueReason).toContain("Waiting for worker slots");
  scheduler.release(tolerant);
  expect(scheduler.poll(sensitive)).toMatchObject({ state: "running", workers: 2 });
  scheduler.release(sensitive);
});

test("while a sensitive job runs, tolerant jobs take only the slots it left free", () => {
  const { scheduler } = fixture(4);
  const sensitive = scheduler.enqueue({ owner: owner("a"), workers: 3, memoryMiB: 1 });
  expect(scheduler.poll(sensitive).state).toBe("running");
  const fits = scheduler.enqueue({ owner: owner("b"), workers: 1, memoryMiB: 1, tolerant: true });
  expect(scheduler.poll(fits).state).toBe("running");
  const waits = scheduler.enqueue({ owner: owner("c"), workers: 2, memoryMiB: 1, tolerant: true });
  expect(scheduler.poll(waits).state).toBe("queued");
  expect(scheduler.poll(waits).queueReason).toContain(
    "worker slots a running contention-sensitive job needs",
  );
  scheduler.release(sensitive);
  // Only tolerant work is left, so the ceiling is twice the budget again.
  expect(scheduler.poll(waits)).toMatchObject({ state: "running", workers: 2 });
  scheduler.release(fits);
  scheduler.release(waits);
});

test("tolerant jobs still need their memory and still respect exclusive resources", () => {
  const { scheduler } = fixture(4, 100);
  const big = scheduler.enqueue({ owner: owner("a"), workers: 1, memoryMiB: 80, tolerant: true });
  const tooBig = scheduler.enqueue({
    owner: owner("b"),
    workers: 1,
    memoryMiB: 40,
    tolerant: true,
  });
  expect(scheduler.poll(tooBig).queueReason).toContain("estimated memory budget");
  scheduler.release(big);
  expect(scheduler.poll(tooBig).state).toBe("running");
  const holder = scheduler.enqueue({
    owner: owner("c"),
    workers: 1,
    memoryMiB: 1,
    resources: ["simulator"],
  });
  const locked = scheduler.enqueue({
    owner: owner("d"),
    workers: 1,
    memoryMiB: 1,
    resources: ["simulator"],
    tolerant: true,
  });
  expect(scheduler.poll(locked).queueReason).toContain("exclusive resource");
  scheduler.release(holder);
  expect(scheduler.poll(locked).state).toBe("running");
  scheduler.release(tooBig);
  scheduler.release(locked);
});

test("a stream of tolerant work cannot starve a waiting sensitive job", () => {
  const { scheduler } = fixture(4);
  const tolerant = { workers: 3, memoryMiB: 1, tolerant: true };
  const busy = scheduler.enqueue({ owner: owner("a"), ...tolerant });
  const sensitive = scheduler.enqueue({ owner: owner("b"), workers: 2, memoryMiB: 1 });
  for (let i = 0; i < 32; i++) {
    const overtaking = scheduler.enqueue({ owner: owner("c"), ...tolerant });
    expect(scheduler.poll(overtaking).state).toBe("running");
    scheduler.release(overtaking);
  }
  // Overtaken as often as allowed: later tolerant work now waits behind it.
  const late = scheduler.enqueue({ owner: owner("c"), ...tolerant });
  expect(scheduler.poll(late).queueReason).toContain("fair turn");
  scheduler.release(busy);
  expect(scheduler.poll(sensitive).state).toBe("running");
  // The sensitive job left 2 of 4 slots; the late job needs 3, so it waits.
  expect(scheduler.poll(late).state).toBe("queued");
  scheduler.release(sensitive);
  expect(scheduler.poll(late).state).toBe("running");
  scheduler.release(late);
});

test("a queue created before contention classes migrates; its rows stay sensitive", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "test-contention-legacy-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const legacy = new Database(path.join(directory, "queue.sqlite"), { create: true });
  legacy.exec(`CREATE TABLE jobs (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
    owner TEXT NOT NULL, pid INTEGER NOT NULL, pidBorn TEXT, child INTEGER,
    workers INTEGER NOT NULL, memory INTEGER NOT NULL, resources TEXT NOT NULL,
    state TEXT NOT NULL, queued INTEGER NOT NULL, admitted INTEGER
  ); CREATE TABLE owners (id TEXT PRIMARY KEY, served INTEGER NOT NULL);
  CREATE TABLE budget (id INTEGER PRIMARY KEY CHECK(id=1), workers INTEGER, memory INTEGER);`);
  legacy
    .query(
      "INSERT INTO jobs (id,owner,pid,workers,memory,resources,state,queued) VALUES (?,?,?,?,?,?,'running',?)",
    )
    .run("legacy", owner("a"), process.pid, 3, 1, "[]", Date.now());
  legacy.exec(`INSERT INTO owners VALUES ('${owner("a")}', 0)`);
  legacy.exec("INSERT INTO budget VALUES (1, 4, 128)");
  legacy.close();
  const scheduler = createHostTestScheduler({ directory, workers: 4, memoryMiB: 128 });
  cleanups.push(() => scheduler.close());
  // The legacy running row counts as sensitive: tolerant work fits beside it only.
  const tolerant = scheduler.enqueue({
    owner: owner("b"),
    workers: 2,
    memoryMiB: 1,
    tolerant: true,
  });
  expect(scheduler.poll(tolerant).queueReason).toContain(
    "worker slots a running contention-sensitive job needs",
  );
  expect(() =>
    scheduler.enqueue({
      owner: owner("b"),
      workers: 1,
      memoryMiB: 1,
      tolerant: "yes" as unknown as boolean,
    }),
  ).toThrow("exceeds");
});

test("repository profiles may declare a command contention-tolerant", () => {
  const policy = testSchedulingPolicy({
    version: 1,
    cooperativeCommands: [],
    commandProfiles: {
      "mise run lint": { contention: "tolerant" },
      "mise run test:browser": { contention: "sensitive" },
    },
  });
  expect(policy.profiles["mise run lint"]?.contention).toBe("tolerant");
  expect(() =>
    testSchedulingPolicy({
      version: 1,
      cooperativeCommands: [],
      commandProfiles: { "mise run lint": { contention: "relaxed" } },
    }),
  ).toThrow("Invalid test command profile");
});

test("a tolerant group neither takes the complete-run lock nor waits for one", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "test-contention-admission-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const hardware = { cores: 4, memoryMiB: 8192 };
  const env = {
    ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
    ORKESTRATOR_TEST_HOST_WORKERS: "4",
    ORKESTRATOR_TEST_HOST_MEMORY_MIB: "4096",
  };
  const worktree = () => {
    const root = mkdtempSync(path.join(tmpdir(), "test-contention-worktree-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    return root;
  };
  const options = { exclusiveSuite: true, hardware, queuePollMs: 5 };
  const first = createTestAdmission(worktree(), env, () => {}, options);
  const second = createTestAdmission(worktree(), env, () => {}, options);
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const started: string[] = [];
  const hold = (name: string) => async () => {
    started.push(name);
    await gate;
    return { status: 0 };
  };
  const group = (name: string, contention?: "tolerant") => ({
    name,
    command: "unused",
    args: [],
    workers: 1,
    ...(contention ? { contention } : {}),
  });
  const firstRuns = [
    first.run(group("sensitive"), hold("first:sensitive")),
    first.run(group("tolerant", "tolerant"), hold("first:tolerant")),
  ];
  // The first run holds the complete-run lock through its sensitive group.
  const secondSensitive = second.run(group("sensitive"), hold("second:sensitive"));
  const secondTolerant = second.run(group("tolerant", "tolerant"), hold("second:tolerant"));
  let firstClosed = false;
  try {
    const deadline = Date.now() + 10_000;
    while (!started.includes("second:tolerant") && Date.now() < deadline) await Bun.sleep(5);
    expect(started.sort()).toEqual(["first:sensitive", "first:tolerant", "second:tolerant"]);
    finish();
    await Promise.all([...firstRuns, secondTolerant]);
    first.close();
    firstClosed = true;
    expect(await secondSensitive).toMatchObject({ status: 0 });
    expect(started).toContain("second:sensitive");
  } finally {
    second.cancel();
    finish();
    await Promise.allSettled([...firstRuns, secondTolerant, secondSensitive]);
    if (!firstClosed) first.close();
    second.close();
  }
});

test("workspace and backend shards share build outputs only in the same checkout", async () => {
  const { directory } = fixture(4, 4096);
  const checkout = (name: string) => {
    const root = mkdtempSync(path.join(tmpdir(), `test-build-${name}-`));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    return root;
  };
  const root = checkout("shared");
  const otherRoot = checkout("separate");
  const env = {
    ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
    ORKESTRATOR_TEST_HOST_WORKERS: "4",
    ORKESTRATOR_TEST_HOST_MEMORY_MIB: "4096",
  };
  const options = {
    exclusiveSuite: true,
    hardware: { cores: 4, memoryMiB: 8192 },
    queuePollMs: 5,
  };
  const group = (shard: "workspace" | "backend", contention: "tolerant" | "sensitive") =>
    buildRunGroups(true, 2, false, undefined, "default", new Set([shard])).find(
      (group) => group.workspaceBuild && group.contention === contention,
    )!;
  const first = createTestAdmission(root, env, () => {}, options);
  const queue: string[] = [];
  const second = createTestAdmission(root, env, (line) => queue.push(line), options);
  const third = createTestAdmission(otherRoot, env, () => {}, options);
  const gate = Promise.withResolvers<void>();
  const started: string[] = [];
  const hold = (name: string) => async () => {
    started.push(name);
    await gate.promise;
    return { status: 0 };
  };
  const runs = [
    first.run(group("backend", "sensitive"), hold("sensitive backend")),
    second.run(group("workspace", "tolerant"), hold("tolerant workspace")),
    third.run(group("workspace", "tolerant"), hold("different checkout")),
  ];
  try {
    expect(started).toEqual(["sensitive backend", "different checkout"]);
    expect(queue.some((line) => line.includes("exclusive resource"))).toBe(true);
  } finally {
    gate.resolve();
    try {
      for (const result of await Promise.all(runs)) expect(result.status).toBe(0);
    } finally {
      first.close();
      second.close();
      third.close();
    }
  }
  expect(started).toEqual(["sensitive backend", "different checkout", "tolerant workspace"]);
});
