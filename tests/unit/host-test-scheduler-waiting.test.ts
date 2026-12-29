/**
 * What waiting costs the host queue, and what a waiting command does while the
 * queue cannot answer. The clock is a fake, and a second connection plays the
 * process that holds the queue's lock: nothing here waits for time to pass.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { startUncollectedProcess } from "@orkestrator/protocol/testing/uncollected-process";
import {
  createHostTestScheduler,
  HOST_TEST_QUEUE_BROKEN,
  hostTestQueueRetryReason,
} from "../../packages/protocol/src/node/host-test-scheduler";
import { createTestAdmission } from "../../scripts/test-admission";

const MINUTE = 60_000;
const BUSY = "Waiting for this machine's test queue, which is busy";
const HARDWARE = { cores: 8, memoryMiB: 65_536 };
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function queue() {
  const directory = mkdtempSync(path.join(tmpdir(), "test-waiting-fixture-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const host = { at: 1_800_000_000_000 };
  const file = path.join(directory, "queue.sqlite");
  const open = (options: Parameters<typeof createHostTestScheduler>[0] = {}) => {
    const scheduler = createHostTestScheduler({
      directory,
      workers: 8,
      memoryMiB: 16_384,
      hardware: HARDWARE,
      now: () => host.at,
      readLoad: () => undefined,
      lockWaitMs: 1,
      ...options,
    });
    cleanups.push(() => scheduler.close());
    return scheduler;
  };
  const sql = <T>(use: (db: Database) => T): T => {
    const db = new Database(file);
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  /** Another process that keeps the queue's write lock until it is told to stop. */
  const lock = () => {
    const holder = new Database(file);
    holder.exec("BEGIN IMMEDIATE");
    let held = true;
    const free = () => {
      if (!held) return;
      held = false;
      holder.exec("ROLLBACK");
      holder.close();
    };
    cleanups.push(free);
    return free;
  };
  const request = (owner: string, workers = 8) => ({
    owner: owner.repeat(64),
    workers,
    memoryMiB: 1,
  });
  return { directory, host, open, sql, lock, request };
}

const errorOf = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

describe("a queue another process keeps locked", () => {
  test("still tells every waiting command where it stands, and moves on afterwards", () => {
    const { host, open, lock, request } = queue();
    const scheduler = open();
    const running = scheduler.enqueue(request("a"));
    const waiting = scheduler.enqueue(request("b"));
    const free = lock();
    for (let second = 0; second < 5; second += 1) {
      host.at += 1_000;
      expect(scheduler.poll(waiting)).toMatchObject({ state: "queued" });
    }
    free();
    scheduler.release(running);
    expect(scheduler.poll(waiting).state).toBe("running");
  });

  test("asks a new command and a Run now to come back, instead of failing them", () => {
    const { open, lock, request } = queue();
    const scheduler = open();
    scheduler.enqueue(request("a"));
    const waiting = scheduler.enqueue(request("b"));
    const free = lock();
    expect(hostTestQueueRetryReason(errorOf(() => scheduler.enqueue(request("c"))))).toBe(BUSY);
    expect(hostTestQueueRetryReason(errorOf(() => scheduler.forceAdmit(waiting)))).toBe(BUSY);
    free();
    expect(scheduler.poll(scheduler.enqueue(request("c"))).state).toBe("queued");
    expect(scheduler.forceAdmit(waiting)).toBe(true);
    expect(scheduler.poll(waiting).state).toBe("running");
  });

  test("gives up after the time one step may wait, however the pauses fall", () => {
    const { open, lock, request } = queue();
    open().enqueue(request("a"));
    const steady = { at: 0, pauses: [] as number[] };
    const scheduler = open({
      lockWaitMs: 250,
      lockClock: {
        now: () => steady.at,
        pause: (ms) => {
          steady.pauses.push(ms);
          steady.at += ms;
        },
      },
    });
    const free = lock();
    steady.at = 0;
    steady.pauses = [];
    expect(hostTestQueueRetryReason(errorOf(() => scheduler.enqueue(request("b"))))).toBe(BUSY);
    expect(steady.at).toBeCloseTo(250, 6);
    expect(Math.min(...steady.pauses)).toBeGreaterThan(0);
    // Each pause is short, so the lock is found soon after it is free again.
    expect(Math.max(...steady.pauses)).toBeLessThanOrEqual(17);
    expect(steady.pauses.length).toBeGreaterThanOrEqual(15);
    free();
    expect(scheduler.poll(scheduler.enqueue(request("b"))).state).toBe("queued");
  });

  test("gets back what a worker holds whose work was given away", () => {
    const { open, sql, request } = queue();
    const scheduler = open();
    // The worker is there, but frozen: a process of its own that never ends here.
    const frozen = spawn("sleep", ["60"], { stdio: "ignore" });
    cleanups.push(() => frozen.kill("SIGKILL"));
    const ids = ["a", "a", "c"].map((owner) => scheduler.enqueue(request(owner, 2)));
    sql((db) => db.query("UPDATE jobs SET pid=?, pidBorn=NULL").run(frozen.pid!));
    const waiting = scheduler.enqueue(request("b", 8));
    expect(scheduler.poll(waiting).state).toBe("queued");
    scheduler.releaseWorker("a".repeat(64), frozen.pid!);
    // Another workspace's ticket is not touched, whoever holds it.
    expect(
      sql((db) => db.query("SELECT id FROM jobs WHERE id != ? ORDER BY sequence").all(waiting)),
    ).toEqual([{ id: ids[2] }]);
    scheduler.releaseWorker("c".repeat(64), frozen.pid!);
    expect(scheduler.poll(waiting).state).toBe("running");
  });

  test("hears later what started and what ended meanwhile, in that order", () => {
    const { open, lock, request, sql } = queue();
    const scheduler = open();
    const first = scheduler.enqueue(request("a", 4));
    const second = scheduler.enqueue(request("a", 4));
    const waiting = scheduler.enqueue(request("b"));
    const free = lock();
    scheduler.registerChild(first, fakePid(1));
    scheduler.registerChild(second, fakePid(2));
    scheduler.release(second);
    free();
    expect(scheduler.poll(waiting).state).toBe("queued");
    const rows = sql((db) =>
      db.query("SELECT id, child, state FROM jobs WHERE child IS NOT NULL").all(),
    );
    expect(rows).toContainEqual({ id: first, child: fakePid(1), state: "running" });
    expect(rows).not.toContainEqual({ id: second, child: fakePid(2), state: "running" });
  });

  test("can be opened by one more process", () => {
    const { open, lock, request } = queue();
    open().enqueue(request("a"));
    const free = lock();
    const other = open({ workers: 2 });
    expect(other.capacity()).toEqual({ workers: 8, memoryMiB: 16_384 });
    free();
    expect(other.poll(other.enqueue(request("b"))).state).toBe("queued");
  });

  test("is broken once nobody got a write in for ten minutes, and says so", () => {
    const { host, open, lock, request } = queue();
    const scheduler = open();
    scheduler.enqueue(request("a"));
    const waiting = scheduler.enqueue(request("b"));
    const free = lock();
    host.at += 1_000;
    expect(scheduler.poll(waiting).state).toBe("queued");
    host.at += 10 * MINUTE - 1;
    expect(scheduler.poll(waiting).state).toBe("queued");
    // Another process wrote something: the queue is slow, not broken.
    free();
    open().enqueue(request("c"));
    const again = lock();
    host.at += 1_000;
    expect(scheduler.poll(waiting).state).toBe("queued");
    host.at += 10 * MINUTE;
    for (const ask of [() => scheduler.poll(waiting), () => scheduler.enqueue(request("d"))]) {
      const error = errorOf(ask);
      expect(String((error as Error).message)).toStartWith(`${HOST_TEST_QUEUE_BROKEN} 10 minutes`);
      expect(hostTestQueueRetryReason(error)).toBeUndefined();
    }
    again();
  });

  /**
   * A queue whose lock is refused while `refusals` lasts. The system's SQLite on
   * macOS does not keep to its own limit, so what is asked of it is recorded.
   */
  function refusing(lockWaitMs: number) {
    const fixture = queue();
    const lock = { refusals: 0, tries: 0, timeouts: [] as string[] };
    class Refusing extends Database {
      override exec(...args: Parameters<Database["exec"]>) {
        const timeout = /busy_timeout\s*=\s*(\d+)/.exec(args[0]);
        if (timeout) lock.timeouts.push(timeout[1]!);
        if (args[0] === "BEGIN IMMEDIATE") {
          lock.tries += 1;
          if (lock.refusals-- > 0)
            throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        }
        return super.exec(...args);
      }
    }
    const real = createRequire(import.meta.url);
    const scheduler = createHostTestScheduler(
      {
        directory: fixture.directory,
        workers: 8,
        memoryMiB: 16_384,
        hardware: HARDWARE,
        now: () => fixture.host.at,
        readLoad: () => undefined,
        lockWaitMs,
      },
      ((name: string) =>
        name === "bun:sqlite" ? { Database: Refusing } : real(name)) as NodeJS.Require,
    );
    cleanups.push(() => {
      lock.refusals = 0;
      scheduler.close();
    });
    lock.tries = 0;
    return { ...fixture, scheduler, lock };
  }

  test("is asked for its lock again and again, and never through SQLite's own waiting", () => {
    const { scheduler, lock, request } = refusing(10_000);
    lock.refusals = 2;
    expect(scheduler.poll(scheduler.enqueue(request("a"))).state).toBe("running");
    expect(lock.tries).toBeGreaterThanOrEqual(3);
    expect(lock.timeouts.every((timeout) => timeout === "0")).toBe(true);
    expect(lock.timeouts).not.toHaveLength(0);
  });

  test("refuses a request once the limit is over, and does nothing of it", () => {
    const { scheduler, lock, request, sql } = refusing(20);
    lock.refusals = Number.POSITIVE_INFINITY;
    expect(hostTestQueueRetryReason(errorOf(() => scheduler.enqueue(request("a"))))).toBe(BUSY);
    expect(sql((db) => db.query("SELECT id FROM jobs").all())).toEqual([]);
    // A look that may as well happen later does not wait at all.
    lock.refusals = 0;
    scheduler.enqueue(request("a"));
    const waiting = scheduler.enqueue(request("b"));
    lock.refusals = Number.POSITIVE_INFINITY;
    lock.tries = 0;
    expect(scheduler.poll(waiting).state).toBe("queued");
    expect(lock.tries).toBeLessThanOrEqual(1);
  });

  test("keeps nothing of a step that failed half-way", () => {
    const { scheduler, request, sql } = refusing(20);
    sql((db) =>
      db.exec("CREATE TRIGGER refuse BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'no'); END"),
    );
    expect(() => scheduler.enqueue(request("a"))).toThrow("no");
    expect(sql((db) => db.query("SELECT id FROM owners").all())).toEqual([]);
    sql((db) => db.exec("DROP TRIGGER refuse"));
    expect(scheduler.poll(scheduler.enqueue(request("a"))).state).toBe("running");
  });

  test("any other error of the queue is reported at once", () => {
    const { open, request, sql } = queue();
    const scheduler = open();
    sql((db) => db.exec("DROP TABLE owners"));
    const error = errorOf(() => scheduler.enqueue(request("a")));
    expect((error as Error).message).toContain("no such table");
    expect(hostTestQueueRetryReason(error)).toBeUndefined();
  });
});

describe("the cost of waiting", () => {
  test("a full queue of 256 is looked at once a second, by one of those who wait", () => {
    const { host, open, sql, lock, request } = queue();
    // Four processes share the queue, and all but one command waits.
    const processes = Array.from({ length: 4 }, () => open());
    const tickets = Array.from({ length: 256 }, (_, index) => {
      const scheduler = processes[index % processes.length]!;
      return { scheduler, id: scheduler.enqueue(request(index ? "b" : "a")) };
    });
    const [running, ...waiting] = tickets;
    sql((db) =>
      db.exec(`CREATE TABLE looks (at INTEGER);
        CREATE TRIGGER seen AFTER INSERT ON lastLook BEGIN INSERT INTO looks VALUES (NEW.at); END;`),
    );
    const looks = () =>
      sql((db) => db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM looks").get())!
        .count;
    for (let second = 1; second <= 3; second += 1) {
      host.at += 1_000;
      for (const { scheduler, id } of waiting) scheduler.poll(id);
      expect(looks()).toBe(second);
    }
    // Until the next look is due nobody needs the lock at all.
    const free = lock();
    host.at += 999;
    for (let round = 0; round < 3; round += 1)
      for (const { scheduler, id } of waiting) expect(scheduler.poll(id).state).toBe("queued");
    free();
    expect(looks()).toBe(3);
    // And what ends is noticed at once, by whoever is next.
    running!.scheduler.release(running!.id);
    expect(waiting.filter(({ scheduler, id }) => scheduler.poll(id).state === "running")).toEqual([
      waiting[0]!,
    ]);
  });

  test("a waiting command that sees room starts, whoever looked last", () => {
    const { host, open, request } = queue();
    const load = { busyCores: 1, cores: 8, freeMemoryMiB: 60_000, totalMemoryMiB: 65_536 };
    const blind = open();
    const seeing = open({ readLoad: () => load });
    blind.enqueue(request("a"));
    const first = blind.enqueue(request("b", 1));
    const second = seeing.enqueue(request("c", 1));
    host.at += 10 * MINUTE;
    expect(blind.poll(first).state).toBe("queued");
    expect(seeing.poll(second).state === "running" || blind.poll(first).state === "running").toBe(
      true,
    );
  });

  test.skipIf(process.platform === "win32")(
    "the processes behind the tickets are told apart with one look at all of them",
    () => {
      const { open, sql } = queue();
      const children = [1, 2].map(() => spawn("sleep", ["60"], { stdio: "ignore" }));
      cleanups.push(() => children.forEach((child) => child.kill("SIGKILL")));
      const [mine, reused] = children.map((child) => child.pid!);
      const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(mine)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
      });
      // A small container image may come without it.
      if (ps.error) return;
      open();
      sql((db) => {
        const insert = db.query(
          "INSERT INTO jobs (id,owner,pid,pidBorn,workers,memory,resources,state,queued) VALUES (?,?,?,?,1,1,'[]','running',0)",
        );
        insert.run("mine", "a".repeat(64), mine!, ps.stdout.trim());
        insert.run("reused", "b".repeat(64), reused!, "Thu Jan  1 00:00:00 1970");
      });
      open({ platform: "darwin" });
      expect(sql((db) => db.query("SELECT id FROM jobs").all())).toEqual([{ id: "mine" }]);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a ticket outlives a change of the system's time zone",
    () => {
      const { open, sql } = queue();
      const child = spawn("sleep", ["60"], { stdio: "ignore" });
      cleanups.push(() => child.kill("SIGKILL"));
      const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(child.pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", TZ: "ABC-5:45" },
      });
      if (ps.error) return;
      open();
      sql((db) =>
        db
          .query(
            "INSERT INTO jobs (id,owner,pid,pidBorn,workers,memory,resources,state,queued) VALUES ('mine',?,?,?,1,1,'[]','running',0)",
          )
          .run("a".repeat(64), child.pid!, ps.stdout.trim()),
      );
      open({ platform: "darwin" });
      expect(sql((db) => db.query("SELECT id FROM jobs").all())).toEqual([{ id: "mine" }]);
    },
  );
});

describe.skipIf(process.platform === "win32")("a process that ended but was not collected", () => {
  async function uncollected() {
    const { pid, stop } = await startUncollectedProcess();
    cleanups.push(stop);
    return pid;
  }
  const insert = (db: Database, row: { pid: number; state: string; child?: number }) =>
    db
      .query(
        "INSERT INTO jobs (id,owner,pid,child,workers,memory,resources,state,queued) VALUES ('old',?,?,?,1,1,'[]',?,0)",
      )
      .run("a".repeat(64), row.pid, row.child ?? null, row.state);
  const left = (db: Database) => db.query("SELECT id FROM jobs").all();

  test("holds no ticket any more", async () => {
    const { open, sql } = queue();
    const pid = await uncollected();
    open();
    // Its start is not on record, which alone would leave it unsure who it is.
    sql((db) => insert(db, { pid, state: "running" }));
    open();
    expect(sql(left)).toEqual([]);
  });

  test("holds no slots as the last of a stopped command", async () => {
    const { open, sql } = queue();
    const pid = await uncollected();
    // The start as this system's queue records it.
    const recorder = open();
    const id = recorder.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 1 });
    expect(recorder.poll(id).state).toBe("running");
    recorder.registerChild(id, pid);
    recorder.release(id);
    open();
    expect(sql(left)).toEqual([]);
  });

  test("holds no slots either when its start could not be read", async () => {
    const { open, sql } = queue();
    const pid = await uncollected();
    open();
    sql((db) => insert(db, { pid: fakePid(1), child: pid, state: "draining" }));
    open();
    expect(sql(left)).toEqual([]);
  });

  test("while one that still runs keeps them, and gets no signal", () => {
    const { open, sql } = queue();
    const child = spawn("sleep", ["60"], { stdio: "ignore", detached: true });
    cleanups.push(() => child.kill("SIGKILL"));
    open();
    sql((db) => insert(db, { pid: fakePid(1), child: child.pid!, state: "draining" }));
    open();
    expect(sql(left)).toEqual([{ id: "old" }]);
    expect(process.kill(child.pid!, 0)).toBe(true);
    expect(child.signalCode).toBeNull();
  });
});

describe("a runner's group", () => {
  function runner() {
    const fixture = queue();
    const { directory, host } = fixture;
    const channel = path.join(directory, "channel.json");
    const lines: string[] = [];
    const admission = createTestAdmission(
      directory,
      {
        ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
        ORKESTRATOR_TEST_HOST_WORKERS: "8",
        ORKESTRATOR_TEST_HOST_MEMORY_MIB: "16384",
        ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "43200000",
        ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel,
      },
      (line) => lines.push(line),
      { usageScope: "x", hardware: HARDWARE, now: () => host.at, queuePollMs: 1, lockWaitMs: 1 },
    );
    cleanups.push(() => admission.close());
    let ran = 0;
    const run = () =>
      admission.run({ name: "group", command: "unused", args: [], workers: 2 }, async () => {
        ran += 1;
        return { status: 0 };
      });
    const busy = async () => {
      for (let look = 0; look < 2_000 && !lines.some((line) => line.endsWith(BUSY)); look += 1)
        await Bun.sleep(1);
      return lines.some((line) => line.endsWith(BUSY));
    };
    const published = () => JSON.parse(readFileSync(channel, "utf8")) as Record<string, unknown>;
    return { ...fixture, admission, run, busy, published, ran: () => ran };
  }

  test("waits for a locked queue and runs once", async () => {
    const { lock, run, busy, published, ran } = runner();
    const free = lock();
    const waiting = run();
    expect(await busy()).toBe(true);
    expect(published()).toMatchObject({ state: "queued", queueReason: BUSY });
    expect(ran()).toBe(0);
    free();
    expect((await waiting).status).toBe(0);
    expect(ran()).toBe(1);
  });

  /** A runner that finds a queue of an older version locked; each look at the clock takes `stepMs`. */
  function opening(timeoutMs: number, stepMs: number) {
    const { directory, open, sql, lock } = queue();
    open();
    sql((db) => db.exec("DROP TABLE lastLook"));
    const free = lock();
    const channel = path.join(directory, "channel.json");
    const lines: string[] = [];
    const host = { at: 1_800_000_000_000, look: () => {} };
    const create = () =>
      createTestAdmission(
        directory,
        {
          ORKESTRATOR_TEST_SCHEDULER_DIR: directory,
          ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: String(timeoutMs),
          ORKESTRATOR_VALIDATION_SCHEDULER_STATE: channel,
        },
        (line) => lines.push(line),
        {
          usageScope: "x",
          hardware: HARDWARE,
          now: () => {
            host.look();
            return (host.at += stepMs);
          },
          queuePollMs: 0.1,
          lockWaitMs: 1,
          openWaitMs: 1,
        },
      );
    const published = () => JSON.parse(readFileSync(channel, "utf8")) as Record<string, unknown>;
    return { host, create, free, lines, published };
  }

  test("a runner waits for a queue it cannot open yet, and goes on once it can", async () => {
    const { host, create, free, lines, published } = opening(720 * MINUTE, 1);
    let looks = 0;
    const waiting: unknown[] = [];
    // It blocks while it waits, so the clock it reads is the only way in.
    host.look = () => {
      looks += 1;
      if (looks !== 4) return;
      waiting.push(published());
      free();
    };
    const admission = create();
    cleanups.push(() => admission.close());
    expect(waiting).toMatchObject([{ state: "queued", queueReason: BUSY }]);
    expect(lines.filter((line) => line.endsWith(BUSY))).toHaveLength(1);
    const group = { name: "group", command: "unused", args: [], workers: 1 };
    expect((await admission.run(group, async () => ({ status: 0 }))).status).toBe(0);
  });

  test("a runner that never can says whether its time ran out or the queue is broken", () => {
    const expired = opening(5 * MINUTE, MINUTE);
    expect(String(errorOf(expired.create))).toContain("Host capacity wait expired");
    expect(expired.published()).toMatchObject({ state: "incomplete", queueExpired: true });
    const broken = opening(720 * MINUTE, MINUTE);
    expect(String(errorOf(broken.create))).toContain(`${HOST_TEST_QUEUE_BROKEN} 10 minutes`);
    expect(broken.published()).toMatchObject({ state: "incomplete", queueBroken: true });
  });

  test("ends with a clear error when the queue is broken, and says it never ran", async () => {
    const { host, lock, run, busy, published, ran, admission } = runner();
    const free = lock();
    const waiting = run();
    expect(await busy()).toBe(true);
    host.at += 10 * MINUTE;
    const result = await waiting;
    expect(result).toMatchObject({ status: 75, infrastructureError: true });
    expect(result.output).toStartWith(HOST_TEST_QUEUE_BROKEN);
    expect(ran()).toBe(0);
    free();
    admission.close();
    expect(published()).toMatchObject({ state: "incomplete", queueBroken: true });
  });
});
