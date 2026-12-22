import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * The launcher's rollback of a service update that migrated the databases.
 *
 * Runs the real launcher against fake releases that open real databases with
 * the backend's own `StorageDatabase` and `snapshotBeforeMigration`, so the
 * schema refusal and the snapshot names and contents are the ones a real
 * backend produces. Everything lives in a temporary data directory.
 */

const LAUNCHER = path.resolve(import.meta.dir, "../bin/orkestrator-launcher.js");
const STORAGE = path.resolve(import.meta.dir, "../../../apps/backend/src/core/storage");
const MAIN = "orkestrator.sqlite";
const LEDGER = "change-tracking.sqlite";

interface Release {
  /** Schema version this release supports; it migrates an older database to it. */
  main: number;
  /** The same for the change-tracking database, or null when it never opens it. */
  ledger?: number | null;
  /**
   * What happens once the databases are open: `ready` publishes readiness and
   * serves, `crash` exits first, `serve-then-crash` publishes and exits at
   * once, `hang` never gets ready and ignores SIGTERM.
   */
  outcome: "ready" | "crash" | "serve-then-crash" | "hang";
}

const ENTRY = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StorageDatabase } from ${JSON.stringify(path.join(STORAGE, "database.ts"))};
import { snapshotBeforeMigration } from ${JSON.stringify(path.join(STORAGE, "backups.ts"))};
const args = process.argv.slice(2);
if (args[0] === "toolchain") process.exit(0);
const packageRoot = path.resolve(import.meta.dir, "..");
const version = path.basename(path.resolve(packageRoot, "../.."));
const release = JSON.parse(readFileSync(path.join(packageRoot, "release.json"), "utf8"));
const dataDir = args[args.indexOf("--data-dir") + 1];
appendFileSync(path.join(dataDir, "boots"), version + "\\n");
function open(file, target, prefix) {
  const migrations = [];
  for (let next = 2; next <= target; next += 1) {
    migrations.push({
      version: next,
      up: ({ db }) => db.exec(next === 2 ? "CREATE TABLE work (note TEXT)" : "CREATE TABLE added_" + next + " (x)"),
    });
  }
  const database = new StorageDatabase(dataDir, {
    file,
    migrations,
    beforeMigrate: (opened, from) => snapshotBeforeMigration(opened, dataDir, from, Date.now(), prefix),
  });
  database.db.query("INSERT INTO work VALUES (?)").run("written by " + version);
  return database;
}
const databases = [open("orkestrator.sqlite", release.main, "pre-migration")];
if (release.ledger) databases.push(open("change-tracking.sqlite", release.ledger, "change-tracking-pre-migration"));
if (release.outcome === "crash") process.exit(1);
if (release.outcome === "hang") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
writeFileSync(path.join(dataDir, "backend-instance.json"), JSON.stringify({ pid: process.pid, appVersion: version }));
if (release.outcome === "serve-then-crash") process.exit(1);
process.on("SIGTERM", () => {
  for (const database of databases) database.close();
  process.exit(0);
});
setInterval(() => {}, 1000);
`;

let dataDir = "";
const running = new Set<ChildProcess>();

afterEach(async () => {
  for (const child of Array.from(running)) await stop(child);
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  dataDir = "";
});

const root = () => path.join(dataDir, "backend");
const inData = (file: string) => path.join(dataDir, file);
const serviceLog = () => readFileSync(inData("service.log"), "utf8");
const boots = () =>
  existsSync(inData("boots")) ? readFileSync(inData("boots"), "utf8").trim().split("\n") : [];

function createDataDir(): void {
  dataDir = mkdtempSync(path.join(tmpdir(), "ork-launcher-db-"));
}

function release(version: string, spec: Release): void {
  const pkg = path.join(root(), "releases", version, "node_modules", "orkestrator");
  mkdirSync(path.join(pkg, "bin"), { recursive: true });
  writeFileSync(path.join(pkg, "bin", "orkestrator.js"), ENTRY);
  writeFileSync(path.join(pkg, "release.json"), JSON.stringify(spec));
}

function pointAt(link: "current" | "previous", version: string): void {
  rmSync(path.join(root(), link), { force: true });
  symlinkSync(path.join(root(), "releases", version), path.join(root(), link));
}

const currentVersion = () => path.basename(readlinkSync(path.join(root(), "current")));

function writeService(): void {
  writeFileSync(
    path.join(root(), "service.json"),
    JSON.stringify({
      version: 1,
      dataDir,
      bun: process.execPath,
      bunVersion: Bun.version,
      args: [],
    }),
  );
}

function start(launcher = LAUNCHER, env: Record<string, string> = {}): ChildProcess {
  const log = openSync(inData("service.log"), "a");
  const child = spawn(process.execPath, [launcher, dataDir], {
    stdio: ["ignore", log, log],
    env: {
      ...process.env,
      ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "20",
      ORKESTRATOR_LAUNCHER_CRASH_DELAY_MS: "20",
      ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS: "5000",
      ORKESTRATOR_LAUNCHER_READY_POLL_MS: "20",
      ORKESTRATOR_LAUNCHER_STOP_TIMEOUT_MS: "50",
      ...env,
    },
  });
  closeSync(log);
  running.add(child);
  child.once("exit", () => running.delete(child));
  return child;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
}

async function until(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out; the service log is:\n${serviceLog()}`);
    await Bun.sleep(20);
  }
}

function readJson(file: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const launcherState = () => readJson(path.join(root(), "launcher-state.json"));
const recovery = () => readJson(path.join(root(), "database-recovery.json"));
/** Ready as the launcher sees it: it has cleared what it kept for a rollback. */
const settledOn = (version: string) => () =>
  launcherState()?.lastReadyVersion === version &&
  readJson(inData("backend-instance.json"))?.appVersion === version &&
  recovery() === null;

function inspect(file: string): { version: number; notes: string[] } {
  const database = new Database(inData(file), { readonly: true });
  try {
    return {
      version: (database.query("PRAGMA user_version").get() as { user_version: number })
        .user_version,
      notes: (database.query("SELECT note FROM work").all() as { note: string }[]).map(
        (row) => row.note,
      ),
    };
  } finally {
    database.close();
  }
}

const failedCopies = (file: string) =>
  readdirSync(dataDir)
    .filter((entry) => entry.startsWith(`${file}.failed-`) && !/-(wal|shm|journal)$/.test(entry))
    .sort();
const snapshots = () =>
  readdirSync(inData("backups"))
    .filter((entry) => entry.endsWith(".sqlite"))
    .sort();

/**
 * A host that ran 1.0.0, stopped it, and had 2.0.0 activated by an update:
 * the real first boot of 1.0.0 creates the databases.
 */
async function updatedHost(previous: Release, next: Release): Promise<void> {
  createDataDir();
  release("1.0.0", previous);
  release("2.0.0", next);
  writeService();
  pointAt("current", "1.0.0");
  const launcher = start();
  await until(settledOn("1.0.0"));
  await stop(launcher);
  rmSync(inData("backend-instance.json"), { force: true });
  rmSync(inData("boots"));
  pointAt("previous", "1.0.0");
  pointAt("current", "2.0.0");
}

const BEFORE = ["written by 1.0.0"];
const AFTER_ROLLBACK = ["written by 1.0.0", "written by 1.0.0"];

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
    await until(() => /1\.0\.0 did not start after the rollback/.test(serviceLog()));
    expect(inspect(MAIN).version).toBe(5);
    expect(failedCopies(MAIN)).toEqual([]);
    expect(serviceLog()).toContain("manual database recovery is needed");
    expect(serviceLog()).toContain("2.0.0 used it after the update");
  }, 60_000);

  test("another backend using the database between boots counts", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    const launcher = start(LAUNCHER, { ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "60000" });
    await until(() => typeof recovery()?.mark === "string");
    await stop(launcher);
    const database = new Database(inData(MAIN));
    database.exec("INSERT INTO work VALUES ('written by the user')");
    database.close();
    start();
    await until(() => /1\.0\.0 did not start after the rollback/.test(serviceLog()));
    expect(inspect(MAIN).notes).toContain("written by the user");
    expect(failedCopies(MAIN)).toEqual([]);
    expect(serviceLog()).toContain("another process used it after the update");
  }, 60_000);

  test("a periodic snapshot taken since the update counts", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    const launcher = start(LAUNCHER, { ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "60000" });
    await until(() => typeof recovery()?.mark === "string");
    await stop(launcher);
    writeFileSync(inData("backups/hourly-2026-12-01T00-00-00-000Z.sqlite"), "");
    start();
    await until(() => /1\.0\.0 did not start after the rollback/.test(serviceLog()));
    expect(inspect(MAIN).version).toBe(5);
    expect(failedCopies(MAIN)).toEqual([]);
  }, 60_000);
});

describe("when the database cannot be restored", () => {
  async function failedFirstBoot(): Promise<void> {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    const launcher = start(LAUNCHER, { ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "60000" });
    await until(() => typeof recovery()?.mark === "string");
    await stop(launcher);
  }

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
      const delays = () =>
        [...serviceLog().matchAll(/1\.0\.0 did not start after .* Trying again in (\d+) ms/g)].map(
          (match) => Number(match[1]),
        );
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
    await until(() => /1\.0\.0 did not start after the rollback/.test(serviceLog()));
    expect(inspect(MAIN).version).toBe(5);
  }, 60_000);

  test("attempts counted by an older launcher leave the database and say so", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    writeFileSync(
      path.join(root(), "launcher-state.json"),
      JSON.stringify({ version: 1, lastReadyVersion: "1.0.0", bootAttempts: { "2.0.0": 1 } }),
    );
    start();
    await until(() => /1\.0\.0 did not start after the rollback/.test(serviceLog()));
    expect(serviceLog()).toContain("its schema before the update was not recorded");
    expect(inspect(MAIN).version).toBe(5);
  }, 60_000);

  test("waits while another process has the database open", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    const other = new Database(inData(MAIN));
    try {
      other.query("SELECT count(*) FROM work").get();
      start();
      await until(() => /could not finish rolling back 2\.0\.0/.test(serviceLog()));
      expect(boots()).toEqual(["2.0.0", "2.0.0"]);
      expect(currentVersion()).toBe("2.0.0");
      expect(failedCopies(MAIN)).toEqual([]);
    } finally {
      other.close();
    }
    await until(settledOn("1.0.0"));
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
  }, 60_000);
});

/**
 * The launcher with its filesystem calls counted from the moment a rollback is
 * decided until it is done, killing itself with SIGKILL just before the chosen one.
 */
function interruptibleLauncher(): string {
  const shim = path.join(root(), "fs-shim.mjs");
  writeFileSync(
    shim,
    `
import * as fs from "node:fs";
import * as promises from "node:fs/promises";
export * from "node:fs";
const stopAt = Number(process.env.TEST_STOP_AT);
let count = -1;
let done = false;
function step(name, args) {
  if (done) return;
  if (count < 0) {
    if (name !== "renameSync" || !fs.readFileSync(args[0], "utf8").includes('"pending"')) return;
    count = 0;
  }
  count += 1;
  if (name === "renameSync" && args[1].endsWith("database-recovery.json") && count > 1) done = true;
  fs.appendFileSync(process.env.TEST_STEPS, name + " " + args.filter((arg) => typeof arg === "string").join(" ") + "\\n");
  if (count === stopAt) {
    // A copy cut short leaves part of the file behind.
    if (name === "copyFile") fs.writeFileSync(args[1], fs.readFileSync(args[0]).subarray(0, 5000));
    process.kill(process.pid, "SIGKILL");
  }
}
const counted = (name, call) => (...args) => {
  step(name, args);
  return call(...args);
};
export const renameSync = counted("renameSync", fs.renameSync);
export const linkSync = counted("linkSync", fs.linkSync);
export const rmSync = counted("rmSync", fs.rmSync);
export const symlinkSync = counted("symlinkSync", fs.symlinkSync);
export const chmodSync = counted("chmodSync", fs.chmodSync);
export const fsyncSync = counted("fsyncSync", fs.fsyncSync);
export const writeFileSync = counted("writeFileSync", (file, data, options) => fs.writeFileSync(file, data, options));
export const copyFile = counted("copyFile", promises.copyFile);
`,
  );
  const source = readFileSync(LAUNCHER, "utf8");
  const target = path.join(root(), "interruptible-launcher.mjs");
  const patched = source.replace(/from "node:fs(?:\/promises)?"/g, `from ${JSON.stringify(shim)}`);
  expect(patched.match(/fs-shim/g)).toHaveLength(2);
  writeFileSync(target, patched);
  return target;
}

test("a restore interrupted at any step is finished by the next start", async () => {
  const both = { main: 3, ledger: 2 } as const;
  const failing: Release = { main: 5, ledger: 4, outcome: "crash" };
  // A host whose update has used up its boots, so a start goes straight to the
  // rollback. Reused for every interruption point.
  await updatedHost({ ...both, outcome: "ready" }, failing);
  const first = start(LAUNCHER, { ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "1500" });
  await until(() => boots().length === 2 && typeof recovery()?.mark === "string");
  await stop(first);
  expect(currentVersion()).toBe("2.0.0");
  const interruptible = interruptibleLauncher();
  const saved = [
    MAIN,
    `${MAIN}-wal`,
    LEDGER,
    `${LEDGER}-wal`,
    "backend/launcher-state.json",
    "backend/database-recovery.json",
  ].filter((file) => existsSync(inData(file)));
  mkdirSync(inData("saved/backend"), { recursive: true });
  const times = new Map<string, { atime: Date; mtime: Date }>();
  for (const file of saved) {
    copyFileSync(inData(file), inData(`saved/${file}`));
    // Whole seconds, so putting the files back reproduces the recorded mark.
    times.set(file, { atime: new Date(1_700_000_000_000), mtime: new Date(1_700_000_000_000) });
  }
  const recorded = readJson(inData("saved/backend/database-recovery.json"))!;
  recorded.mark = [MAIN, `${MAIN}-wal`, LEDGER, `${LEDGER}-wal`]
    .map((file) =>
      saved.includes(file) && statSync(inData(`saved/${file}`)).size > 0
        ? `${statSync(inData(`saved/${file}`)).size}:1700000000000000000`
        : "-",
    )
    .join(" ");
  writeFileSync(inData("saved/backend/database-recovery.json"), JSON.stringify(recorded));

  function reset(): void {
    for (const entry of readdirSync(dataDir)) {
      if (
        /^(orkestrator|change-tracking)\.sqlite|^(boots|steps|backend-instance\.json)$/.test(entry)
      )
        rmSync(inData(entry), { force: true });
    }
    for (const file of saved) {
      rmSync(inData(file), { force: true });
      copyFileSync(inData(`saved/${file}`), inData(file));
      utimesSync(inData(file), times.get(file)!.atime, times.get(file)!.mtime);
    }
    pointAt("current", "2.0.0");
  }

  const env = (stopAt: number) => ({ TEST_STOP_AT: String(stopAt), TEST_STEPS: inData("steps") });
  let stopAt = 0;
  let sawPartialCopy = false;
  for (;;) {
    stopAt += 1;
    reset();
    const child = start(interruptible, env(stopAt));
    await until(() => child.signalCode !== null || settledOn("1.0.0")());
    const survived = child.signalCode === null;
    if (survived) {
      await stop(child);
    } else {
      const context = `interrupted before step ${stopAt}: ${readFileSync(inData("steps"), "utf8").trim().split("\n").at(-1)}`;
      sawPartialCopy ||= existsSync(inData(`${MAIN}.restoring`));
      // Never missing or partial: each is the failed database or the restored one.
      expect([3, 5], context).toContain(inspect(MAIN).version);
      expect([2, 4], context).toContain(inspect(LEDGER).version);
      const launcher = start();
      await until(settledOn("1.0.0"));
      await stop(launcher);
    }
    const context = `after step ${stopAt}`;
    expect(boots(), context).toEqual(["1.0.0"]);
    expect(inspect(MAIN), context).toEqual({ version: 3, notes: AFTER_ROLLBACK });
    expect(inspect(LEDGER), context).toEqual({ version: 2, notes: AFTER_ROLLBACK });
    expect(failedCopies(MAIN), context).toHaveLength(1);
    expect(inspect(failedCopies(MAIN)[0]!).version, context).toBe(5);
    expect(inspect(failedCopies(LEDGER)[0]!).version, context).toBe(4);
    expect(existsSync(inData(`${MAIN}.restoring`)), context).toBe(false);
    if (survived) break;
  }
  expect(sawPartialCopy).toBe(true);
  // Both databases, the release link, the state and the decision itself.
  expect(stopAt).toBeGreaterThan(25);
}, 180_000);
