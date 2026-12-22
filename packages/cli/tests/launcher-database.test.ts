/** What a rollback does to the databases, and when it leaves them alone. See the fixture. */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { recordBackendServed } from "@orkestrator/protocol/node/standalone-service";
import {
  AFTER_ROLLBACK,
  BEFORE,
  boots,
  cleanUp,
  currentVersion,
  dataDirectory,
  delaysAfter,
  failedCopies,
  failedFirstBoot,
  inData,
  inspect,
  LAUNCHER,
  launcherState,
  LEDGER,
  MAIN,
  NOT_FINISHED,
  NOT_STARTED,
  pointAt,
  readJson,
  recovery,
  release,
  root,
  serviceLog,
  settledOn,
  snapshots,
  start,
  stop,
  until,
  updatedHost,
  useUpBoots,
  writeAsUser,
  writeService,
} from "./launcher-database-fixture.js";

afterEach(cleanUp);

describe("rolling back an update that migrated the database", () => {
  test("restores the database from before the update and keeps the failed one", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    start();
    await until(settledOn("1.0.0"));
    expect(boots()).toEqual(["2.0.0", "2.0.0", "1.0.0"]);
    // The snapshot, plus what the restored release wrote on this boot.
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
    const [kept, ...others] = failedCopies(MAIN);
    expect(others).toEqual([]);
    expect(inspect(kept!)).toEqual({
      version: 5,
      notes: [...BEFORE, "written by 2.0.0", "written by 2.0.0"],
    });
    expect(statSync(inData(MAIN)).mode & 0o777).toBe(0o600);
    expect(serviceLog()).toContain(inData(kept!));
    expect(launcherState()?.rollback).toMatchObject({
      failedVersion: "2.0.0",
      restoredVersion: "1.0.0",
      databases: [{ file: MAIN, outcome: "restored", failedCopy: inData(kept!) }],
    });
    // Copied, not moved: the snapshot stays for a manual recovery.
    expect(snapshots()).toHaveLength(1);
    expect(existsSync(inData(`${MAIN}.restoring`))).toBe(false);
  }, 60_000);

  test("restores the change-tracking database to its own earlier version", async () => {
    await updatedHost(
      { main: 3, ledger: 2, outcome: "ready" },
      { main: 4, ledger: 6, outcome: "crash" },
    );
    start();
    await until(settledOn("1.0.0"));
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
    expect(inspect(LEDGER)).toEqual({ version: 2, notes: AFTER_ROLLBACK });
    expect(inspect(failedCopies(MAIN)[0]!).version).toBe(4);
    expect(inspect(failedCopies(LEDGER)[0]!).version).toBe(6);
  }, 60_000);

  test("restores only the database whose schema changed", async () => {
    await updatedHost(
      { main: 3, ledger: 2, outcome: "ready" },
      { main: 3, ledger: 4, outcome: "crash" },
    );
    const before = statSync(inData(MAIN)).ino;
    start();
    await until(settledOn("1.0.0"));
    expect(statSync(inData(MAIN)).ino).toBe(before);
    expect(failedCopies(MAIN)).toEqual([]);
    expect(inspect(LEDGER)).toEqual({ version: 2, notes: AFTER_ROLLBACK });
  }, 60_000);

  test("sets aside a database that did not exist before the update", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 3, ledger: 4, outcome: "crash" });
    // The restored release would refuse version 4 when it first opens it.
    release("1.0.0", { main: 3, ledger: 2, outcome: "ready" });
    start();
    await until(settledOn("1.0.0"));
    expect(inspect(LEDGER)).toEqual({ version: 2, notes: BEFORE });
    expect(inspect(failedCopies(LEDGER)[0]!).version).toBe(4);
  }, 60_000);

  test("leaves the databases untouched when no schema changed", async () => {
    await updatedHost(
      { main: 3, ledger: 2, outcome: "ready" },
      { main: 3, ledger: 2, outcome: "crash" },
    );
    const before = [MAIN, LEDGER].map((file) => statSync(inData(file)).ino);
    start();
    await until(settledOn("1.0.0"));
    expect([MAIN, LEDGER].map((file) => statSync(inData(file)).ino)).toEqual(before);
    expect([...failedCopies(MAIN), ...failedCopies(LEDGER)]).toEqual([]);
    expect(inspect(MAIN).notes).toEqual([
      "written by 1.0.0",
      "written by 2.0.0",
      "written by 2.0.0",
      "written by 1.0.0",
    ]);
    expect(launcherState()?.rollback).not.toHaveProperty("databases");
  }, 60_000);

  test("restores after a release that hung had to be killed with its WAL unmerged", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "hang" });
    start(LAUNCHER, { ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS: "1500" });
    await until(settledOn("1.0.0"));
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
    expect(inspect(failedCopies(MAIN)[0]!)).toEqual({
      version: 5,
      notes: [...BEFORE, "written by 2.0.0", "written by 2.0.0"],
    });
  }, 60_000);

  test("keeps the two newest failed databases", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    // Within the backend's own age limit, which a boot applies too.
    const [oldest, older] = [2, 1].map((days) =>
      new Date(Date.now() - days * 86_400_000).toISOString().replace(/[:.]/g, "-"),
    );
    for (const stamp of [oldest, older]) {
      writeFileSync(inData(`${MAIN}.failed-${stamp}-2.0.0`), "older");
    }
    start();
    await until(settledOn("1.0.0"));
    const kept = failedCopies(MAIN);
    expect(kept).toHaveLength(2);
    expect(kept[0]).toContain(older!);
    expect(inspect(kept[1]!).version).toBe(5);
  }, 60_000);

  test("retention only removes copies the launcher made, with their sidecars", async () => {
    await updatedHost({ main: 3, ledger: 2, outcome: "ready" }, { main: 5, outcome: "crash" });
    const stamp = (days: number) =>
      new Date(Date.now() - days * 86_400_000).toISOString().replace(/[:.]/g, "-");
    const oldest = `${MAIN}.failed-${stamp(3)}-2.0.0`;
    const older = `${MAIN}.failed-${stamp(2)}-2.0.0`;
    const others = [
      // By hand, and sorting after any time.
      `${MAIN}.failed-by-hand`,
      `${MAIN}.failed-z1`,
      `${MAIN}.failed-z2`,
      // Of a database this rollback does not touch.
      ...[3, 2, 1].map((days) => `${LEDGER}.failed-${stamp(days)}-2.0.0`),
    ];
    for (const name of [oldest, `${oldest}-wal`, `${oldest}-shm`, older, `${older}-wal`, ...others])
      writeFileSync(inData(name), "older");
    start();
    await until(settledOn("1.0.0"));
    const { failedCopy } = launcherState()!.rollback.databases[0];
    expect(
      readdirSync(dataDirectory())
        .filter((name) => name.includes(".failed-"))
        .sort(),
    ).toEqual([path.basename(failedCopy), older, `${older}-wal`, ...others].sort());
    expect(inspect(path.basename(failedCopy)).version).toBe(5);
  }, 60_000);

  test("restores a migrated database that the failed release then deleted", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "delete-then-crash" });
    start();
    await until(settledOn("1.0.0"));
    expect(boots()).toEqual(["2.0.0", "2.0.0", "1.0.0"]);
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
    expect(failedCopies(MAIN)).toEqual([]);
    expect(launcherState()?.rollback.databases).toEqual([{ file: MAIN, outcome: "restored" }]);
  }, 60_000);
});

describe("another install after a failed boot", () => {
  test("starts from what the databases hold by then when nothing had migrated", async () => {
    await failedFirstBoot({ main: 3, outcome: "ready" }, { main: 3, outcome: "crash" });
    writeAsUser();
    // Installed again, now as a build that migrates before it fails.
    release("2.0.0", { main: 5, outcome: "crash" });
    writeService("second-install");
    start();
    await until(settledOn("1.0.0"));
    expect(inspect(MAIN)).toEqual({
      version: 3,
      notes: [...BEFORE, "written by 2.0.0", "written by the user", "written by 1.0.0"],
    });
    expect(inspect(failedCopies(MAIN)[0]!).version).toBe(5);
  }, 60_000);

  test("still returns to before the first install when that had migrated", async () => {
    await failedFirstBoot();
    release("2.0.1", { main: 6, outcome: "crash" });
    pointAt("current", "2.0.1");
    writeService("second-install");
    start();
    await until(settledOn("1.0.0"));
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
    expect(inspect(failedCopies(MAIN)[0]!).version).toBe(6);
  }, 60_000);

  test("a rollback that was waiting leaves the databases for a release installed since", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    const other = new Database(inData(MAIN));
    try {
      other.query("SELECT count(*) FROM work").get();
      const launcher = start();
      await until(() => NOT_FINISHED.test(serviceLog()));
      await stop(launcher);
    } finally {
      other.close();
    }
    release("3.0.0", { main: 5, outcome: "ready" });
    pointAt("current", "3.0.0");
    writeService("second-install");
    start();
    await until(settledOn("3.0.0"));
    expect(serviceLog()).toContain("3.0.0 was installed since");
    expect(inspect(MAIN)).toEqual({
      version: 5,
      notes: [...BEFORE, "written by 2.0.0", "written by 2.0.0", "written by 3.0.0"],
    });
    expect(failedCopies(MAIN)).toEqual([]);
    expect(launcherState()?.rollback).toBeNull();
  }, 60_000);
});

describe("a database that may hold newer work is never replaced", () => {
  test("a release that was ready once keeps its database when it later fails", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "ready" });
    start();
    await until(settledOn("2.0.0"));
    release("2.0.0", { main: 5, outcome: "crash" });
    process.kill(readJson(inData("backend-instance.json"))!.pid, "SIGKILL");
    await until(() => boots().length >= 5);
    expect(currentVersion()).toBe("2.0.0");
    expect(inspect(MAIN).version).toBe(5);
    expect(failedCopies(MAIN)).toEqual([]);
  }, 60_000);

  test("readiness the launcher did not see in time still counts", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "serve-then-crash" });
    // One look per boot, before the release can have published anything.
    start(LAUNCHER, { ORKESTRATOR_LAUNCHER_READY_POLL_MS: "500" });
    await until(() => NOT_STARTED.test(serviceLog()));
    expect(inspect(MAIN).version).toBe(5);
    expect(failedCopies(MAIN)).toEqual([]);
    expect(serviceLog()).toContain("manual database recovery is needed");
    expect(serviceLog()).toContain("2.0.0 used it after the update");
  }, 60_000);

  test("readiness that came and went between two looks counts", async () => {
    await updatedHost(
      { main: 3, outcome: "ready" },
      { main: 5, outcome: "serve-then-stop", later: "crash" },
    );
    start(LAUNCHER, { ORKESTRATOR_LAUNCHER_READY_POLL_MS: "500" });
    await until(() => NOT_STARTED.test(serviceLog()));
    expect(boots().slice(0, 3)).toEqual(["2.0.0", "2.0.0", "1.0.0"]);
    expect(inspect(MAIN).notes).toContain("served by 2.0.0");
    expect(failedCopies(MAIN)).toEqual([]);
    expect(serviceLog()).toContain("2.0.0 used it after the update");
  }, 60_000);

  test("readiness recorded while no launcher was running counts", async () => {
    await failedFirstBoot();
    await recordBackendServed(dataDirectory(), "2.0.0");
    start();
    await until(() => NOT_STARTED.test(serviceLog()));
    expect(inspect(MAIN).version).toBe(5);
    expect(failedCopies(MAIN)).toEqual([]);
    expect(serviceLog()).toContain("2.0.0 used it after the update");
  }, 60_000);

  test("a write while the rollback waits for the database counts", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    const other = new Database(inData(MAIN));
    try {
      other.query("SELECT count(*) FROM work").get();
      start();
      await until(() => NOT_FINISHED.test(serviceLog()));
      other.exec("INSERT INTO work VALUES ('written by the user')");
    } finally {
      other.close();
    }
    await until(() => NOT_STARTED.test(serviceLog()));
    expect(inspect(MAIN).version).toBe(5);
    expect(inspect(MAIN).notes).toContain("written by the user");
    expect(failedCopies(MAIN)).toEqual([]);
    expect(existsSync(inData(`${MAIN}.restoring`))).toBe(false);
    expect(serviceLog()).toContain("manual database recovery is needed");
    expect(launcherState()?.rollback.databases).toMatchObject([
      {
        file: MAIN,
        outcome: "manual",
        needed: true,
        reason: expect.stringContaining("another process changed it"),
      },
    ]);
  }, 60_000);

  test("another backend using the database between boots counts", async () => {
    await failedFirstBoot();
    writeAsUser();
    start();
    await until(() => NOT_STARTED.test(serviceLog()));
    expect(inspect(MAIN).notes).toContain("written by the user");
    expect(failedCopies(MAIN)).toEqual([]);
    expect(serviceLog()).toContain("another process used it after the update");
  }, 60_000);

  test("a periodic snapshot taken since the update counts", async () => {
    await failedFirstBoot();
    writeFileSync(inData("backups/hourly-2026-12-01T00-00-00-000Z.sqlite"), "");
    start();
    await until(() => NOT_STARTED.test(serviceLog()));
    expect(inspect(MAIN).version).toBe(5);
    expect(failedCopies(MAIN)).toEqual([]);
  }, 60_000);
});

describe("when the database cannot be restored", () => {
  test.each(["missing", "damaged", "from another version"])(
    "a %s snapshot is reported and the starts back off",
    async (problem) => {
      await failedFirstBoot();
      const snapshot = inData(`backups/${snapshots()[0]}`);
      if (problem === "missing") unlinkSync(snapshot);
      if (problem === "damaged") writeFileSync(snapshot, "not a database at all".repeat(500));
      if (problem === "from another version") {
        const database = new Database(snapshot);
        database.exec("PRAGMA user_version = 4");
        database.close();
      }
      start();
      const delays = () => delaysAfter(NOT_STARTED);
      await until(() => delays().length >= 4);
      expect(delays().slice(0, 4)).toEqual([20, 40, 80, 160]);
      expect(serviceLog()).toContain("manual database recovery is needed");
      expect(serviceLog()).toContain(inData("backups"));
      expect(inspect(MAIN).version).toBe(5);
      expect(launcherState()?.rollback.databases).toMatchObject([
        { file: MAIN, outcome: "manual", needed: true },
      ]);
    },
    60_000,
  );

  test("falls back to the other snapshot of the same update", async () => {
    await failedFirstBoot();
    const damaged = inData("backups/pre-migration-v3-2999-01-01T00-00-00-000Z.sqlite");
    writeFileSync(damaged, "not a database at all".repeat(500));
    start();
    await until(settledOn("1.0.0"));
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
  }, 60_000);

  test("a snapshot from before the update is not taken for this one's", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    mkdirSync(inData("backups"), { recursive: true });
    const old = "pre-migration-v3-2026-01-01T00-00-00-000Z.sqlite";
    copyFileSync(inData(MAIN), inData(`backups/${old}`));
    const launcher = start(LAUNCHER, { ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "60000" });
    await until(() => typeof recovery()?.mark === "string");
    await stop(launcher);
    for (const entry of snapshots()) if (entry !== old) unlinkSync(inData(`backups/${entry}`));
    copyFileSync(inData(MAIN), inData(`backups/${old}`));
    start();
    await until(() => NOT_STARTED.test(serviceLog()));
    expect(inspect(MAIN).version).toBe(5);
  }, 60_000);

  test("attempts counted by an older launcher leave the database and say so", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    writeFileSync(
      path.join(root(), "launcher-state.json"),
      JSON.stringify({ version: 1, lastReadyVersion: "1.0.0", bootAttempts: { "2.0.0": 1 } }),
    );
    start();
    await until(() => NOT_STARTED.test(serviceLog()));
    expect(serviceLog()).toContain("its schema before the update was not recorded");
    expect(inspect(MAIN).version).toBe(5);
  }, 60_000);

  test("waits while another process has the database open", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    const other = new Database(inData(MAIN));
    try {
      other.query("SELECT count(*) FROM work").get();
      start();
      await until(() => NOT_FINISHED.test(serviceLog()));
      expect(boots()).toEqual(["2.0.0", "2.0.0"]);
      expect(currentVersion()).toBe("2.0.0");
      expect(failedCopies(MAIN)).toEqual([]);
    } finally {
      other.close();
    }
    await until(settledOn("1.0.0"));
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
  }, 60_000);

  test("a restored release waits longer each time across launcher restarts", async () => {
    await failedFirstBoot();
    unlinkSync(inData(`backups/${snapshots()[0]}`));
    const first = start();
    await until(() => delaysAfter(NOT_STARTED).length >= 2);
    await stop(first);
    const before = delaysAfter(NOT_STARTED).length;
    start();
    await until(() => delaysAfter(NOT_STARTED).length >= before + 2);
    const delays = delaysAfter(NOT_STARTED);
    expect(delays).toEqual(delays.map((_, index) => 20 * 2 ** index));
  }, 60_000);

  test("a waiting rollback waits longer each time across launcher restarts", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    const other = new Database(inData(MAIN));
    try {
      other.query("SELECT count(*) FROM work").get();
      const first = start();
      await until(() => delaysAfter(NOT_FINISHED).length >= 2 && recovery()?.failures >= 2);
      await stop(first);
      const before = delaysAfter(NOT_FINISHED).length;
      start();
      await until(() => delaysAfter(NOT_FINISHED).length >= before + 1);
      const delays = delaysAfter(NOT_FINISHED);
      expect(delays).toEqual(delays.map((_, index) => 20 * 2 ** index));
    } finally {
      other.close();
    }
    await until(settledOn("1.0.0"));
  }, 60_000);

  test("a missing database without a snapshot is reported before an empty one is made", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "delete-then-crash" });
    await useUpBoots();
    unlinkSync(inData(`backups/${snapshots()[0]}`));
    start();
    await until(settledOn("1.0.0"));
    const log = serviceLog();
    expect(log).toContain("manual database recovery is needed (orkestrator.sqlite: it is missing");
    expect(log.indexOf("it is missing")).toBeLessThan(log.lastIndexOf("starting 1.0.0"));
    expect(launcherState()?.rollback.databases).toMatchObject([
      { file: MAIN, outcome: "manual", needed: true },
    ]);
  }, 60_000);

  test("a damaged recovery file stops every start until someone looks", async () => {
    await failedFirstBoot();
    const file = path.join(root(), "database-recovery.json");
    const unreadable = /could not read .*database-recovery\.json/;
    const good = readFileSync(file, "utf8");
    for (const damaged of [good.slice(0, 40), '{"pending":{}}']) {
      const seen = delaysAfter(unreadable).length;
      writeFileSync(file, damaged);
      const launcher = start();
      await until(() => delaysAfter(unreadable).length >= seen + 3);
      expect(delaysAfter(unreadable).slice(seen, seen + 3)).toEqual([20, 40, 80]);
      await stop(launcher);
      expect(readFileSync(file, "utf8")).toBe(damaged);
    }
    expect(boots()).toEqual(["2.0.0"]);
    writeFileSync(file, good);
    start();
    await until(settledOn("1.0.0"));
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
  }, 60_000);
});
