import { Database } from "bun:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childEnvironment } from "../../../tests/helpers/child-environment";

/**
 * The launcher's rollback of a service update that migrated the databases.
 *
 * Runs the real launcher against fake releases that open real databases with
 * the backend's own `StorageDatabase`, `snapshotBeforeMigration` and
 * `recordBackendServed`, so the schema refusal, the snapshot names and contents
 * and the record of readiness are the ones a real backend produces. Everything
 * lives in a temporary data directory. Every file using this fixture calls
 * `cleanUp` after each test.
 *
 * The launcher's readiness and upgrade limits run on a clock that stands still
 * until a fake release moves it (`slowMs`, `hang`). On the real clock a slow disk
 * used up the limits while a healthy release opened its databases (flake 11131).
 * `launcher.test.ts` runs the same launcher on the real clock.
 */

export const LAUNCHER = path.resolve(import.meta.dir, "../bin/orkestrator-launcher.js");
const STORAGE = path.resolve(import.meta.dir, "../../../apps/backend/src/core/storage");
const STANDALONE = path.resolve(
  import.meta.dir,
  "../../../packages/protocol/src/node/standalone-service.ts",
);
export const MAIN = "orkestrator.sqlite";
export const LEDGER = "change-tracking.sqlite";

export type Outcome =
  "ready" | "crash" | "serve-then-crash" | "serve-then-stop" | "hang" | "delete-then-crash";

export interface Release {
  /** Schema version this release supports; it migrates an older database to it. */
  main: number;
  /** The same for the change-tracking database, or null when it never opens it. */
  ledger?: number | null;
  /**
   * What happens once the databases are open: `ready` publishes readiness and
   * serves, `crash` exits first, `serve-then-crash` publishes and exits at
   * once, `serve-then-stop` publishes and shuts down cleanly at once, which
   * takes the readiness away again, `hang` never gets ready, however much time
   * passes on the launcher's clock, and ignores SIGTERM, `delete-then-crash`
   * deletes the main database and exits.
   */
  outcome: Outcome;
  /** The outcome of every boot after this release's first, when it differs. */
  later?: Outcome;
  /**
   * How long its last main migration blocks the process, as a large upgrade
   * does, on the launcher's clock.
   */
  slowMs?: number;
  /** Written as the upgrade marker, with its process, once the databases are open. */
  marker?: Record<string, unknown>;
}

/** How far a release moves the launcher's clock at a time. */
export const CLOCK_STEP_MS = 100;

/**
 * Preloaded into the launcher, whose limits are the only thing it measures with
 * `performance.now`. Notes each time it has handed out, for `pass` in `ENTRY`.
 */
const CLOCK = `
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const clock = path.join(import.meta.dir, "launcher-clock");
performance.now = () => {
  const now = Number(readFileSync(clock, "utf8"));
  writeFileSync(clock + "-seen", String(now));
  return now;
};
`;

const ENTRY = `
import { appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { recordBackendServed, recordDatabaseUpgrade, standaloneLayout } from ${JSON.stringify(STANDALONE)};
import { StorageDatabase } from ${JSON.stringify(path.join(STORAGE, "database.ts"))};
import { snapshotBeforeMigration } from ${JSON.stringify(path.join(STORAGE, "backups.ts"))};
const args = process.argv.slice(2);
if (args[0] === "toolchain") process.exit(0);
const packageRoot = path.resolve(import.meta.dir, "..");
const version = path.basename(path.resolve(packageRoot, "../.."));
const release = JSON.parse(readFileSync(path.join(packageRoot, "release.json"), "utf8"));
const dataDir = args[args.indexOf("--data-dir") + 1];
appendFileSync(path.join(dataDir, "boots"), version + "\\n");
const boot = readFileSync(path.join(dataDir, "boots"), "utf8").split("\\n").filter((line) => line === version).length;
const outcome = boot > 1 && release.later ? release.later : release.outcome;
// Lets time pass on the launcher's clock. Each step waits until the launcher has
// seen it, so none is missed, and blocks for good once the launcher has given up.
function pass(ms) {
  const clock = path.join(dataDir, "launcher-clock");
  for (let passed = 0; passed < ms; passed += ${CLOCK_STEP_MS}) {
    const now = Number(readFileSync(clock, "utf8")) + ${CLOCK_STEP_MS};
    writeFileSync(clock + ".next", String(now));
    renameSync(clock + ".next", clock);
    while (Number(readFileSync(clock + "-seen", "utf8")) < now) Bun.sleepSync(5);
  }
}
function open(file, target, prefix) {
  const migrations = [];
  for (let next = 2; next <= target; next += 1) {
    migrations.push({
      version: next,
      up: ({ db }) => {
        db.exec(next === 2 ? "CREATE TABLE work (note TEXT)" : "CREATE TABLE added_" + next + " (x)");
        if (release.slowMs && file === "orkestrator.sqlite" && next === target) pass(release.slowMs);
      },
    });
  }
  const database = new StorageDatabase(dataDir, {
    file,
    migrations,
    beforeMigrate: (opened, from) => snapshotBeforeMigration(opened, dataDir, from, Date.now(), prefix),
    onUpgrade: (progress) => recordDatabaseUpgrade(standaloneLayout(dataDir), progress),
  });
  database.db.query("INSERT INTO work VALUES (?)").run("written by " + version);
  return database;
}
const databases = [open("orkestrator.sqlite", release.main, "pre-migration")];
if (release.ledger) databases.push(open("change-tracking.sqlite", release.ledger, "change-tracking-pre-migration"));
if (release.marker) {
  writeFileSync(standaloneLayout(dataDir).upgradeMarker, JSON.stringify({ pid: process.pid, ...release.marker }));
}
if (outcome === "crash") process.exit(1);
if (outcome === "delete-then-crash") {
  rmSync(path.join(dataDir, "orkestrator.sqlite"));
  process.exit(1);
}
if (outcome === "hang") {
  process.on("SIGTERM", () => {});
  pass(Infinity);
}
await recordBackendServed(dataDir, version);
writeFileSync(path.join(dataDir, "backend-instance.json"), JSON.stringify({ pid: process.pid, appVersion: version }));
if (outcome === "serve-then-crash") process.exit(1);
if (outcome === "serve-then-stop") {
  databases[0].db.query("INSERT INTO work VALUES (?)").run("served by " + version);
  for (const database of databases) database.close();
  rmSync(path.join(dataDir, "backend-instance.json"));
  process.exit(0);
}
process.on("SIGTERM", () => {
  for (const database of databases) database.close();
  process.exit(0);
});
setInterval(() => {}, 1000);
`;

/** What a test gets from the runner, unless it passes its own to `updatedHost`. */
const TEST_BUDGET_MS = 60_000;
/** Kept back from a test's budget, so `until` can still report the service log. */
const REPORT_MS = 5_000;

let dataDir = "";
/** When the waits of the current test end, whatever is still happening. */
let deadline = 0;
const running = new Set<ChildProcess>();

export async function cleanUp(): Promise<void> {
  for (const child of Array.from(running)) await stop(child);
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  dataDir = "";
}

export const dataDirectory = () => dataDir;
export const root = () => path.join(dataDir, "backend");
export const inData = (file: string) => path.join(dataDir, file);
/** How much time has passed on the launcher's clock, over all its boots. */
export const launcherTime = () => Number(readFileSync(inData("launcher-clock"), "utf8"));
export const serviceLog = () => readFileSync(inData("service.log"), "utf8");
export const boots = () =>
  existsSync(inData("boots")) ? readFileSync(inData("boots"), "utf8").trim().split("\n") : [];

export function createDataDir(budgetMs = TEST_BUDGET_MS): void {
  deadline = Date.now() + budgetMs - REPORT_MS;
  dataDir = mkdtempSync(path.join(tmpdir(), "ork-launcher-db-"));
  writeFileSync(inData("launcher-clock"), "0");
  writeFileSync(inData("launcher-clock-seen"), "0");
  writeFileSync(inData("launcher-clock.js"), CLOCK);
}

export function release(version: string, spec: Release): void {
  const pkg = path.join(root(), "releases", version, "node_modules", "orkestrator");
  mkdirSync(path.join(pkg, "bin"), { recursive: true });
  writeFileSync(path.join(pkg, "bin", "orkestrator.js"), ENTRY);
  writeFileSync(path.join(pkg, "release.json"), JSON.stringify(spec));
}

export function pointAt(link: "current" | "previous", version: string): void {
  rmSync(path.join(root(), link), { force: true });
  symlinkSync(path.join(root(), "releases", version), path.join(root(), link));
}

export const currentVersion = () => path.basename(readlinkSync(path.join(root(), "current")));

export function writeService(installGeneration?: string): void {
  writeFileSync(
    path.join(root(), "service.json"),
    JSON.stringify({
      version: 1,
      dataDir,
      bun: process.execPath,
      bunVersion: Bun.version,
      args: [],
      ...(installGeneration ? { installGeneration } : {}),
    }),
  );
}

export function start(launcher = LAUNCHER, env: Record<string, string> = {}): ChildProcess {
  const log = openSync(inData("service.log"), "a");
  const child = spawn(
    process.execPath,
    ["--preload", inData("launcher-clock.js"), launcher, dataDir],
    {
      stdio: ["ignore", log, log],
      env: childEnvironment({
        ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "20",
        ORKESTRATOR_LAUNCHER_CRASH_DELAY_MS: "20",
        ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS: "5000",
        ORKESTRATOR_LAUNCHER_READY_POLL_MS: "20",
        ORKESTRATOR_LAUNCHER_STOP_TIMEOUT_MS: "50",
        ...env,
      }),
    },
  );
  closeSync(log);
  running.add(child);
  child.once("exit", () => running.delete(child));
  return child;
}

export async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
}

/**
 * Gives up once nothing has happened for 20 seconds: no line in the service log
 * (slow database operations write one too) and no boot. Time passing on the
 * launcher's clock does not count: it does so in a launcher that never gives up,
 * too. A launcher that keeps retrying always has something happening, so all waits
 * of a test also end together just before its own budget does. The runner's timeout
 * would not show the service log.
 */
export async function until(predicate: () => boolean): Promise<void> {
  const progress = () => `${serviceLog().length} ${boots().length}`;
  let last = progress();
  let since = Date.now();
  while (!predicate()) {
    const now = progress();
    if (now !== last) [last, since] = [now, Date.now()];
    const problem =
      Date.now() - since > 20_000
        ? "nothing happened for 20 seconds"
        : Date.now() > deadline
          ? "the test is almost out of time"
          : null;
    if (problem) throw new Error(`${problem}; the service log is:\n${serviceLog()}`);
    await Bun.sleep(20);
  }
}

export function readJson(file: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export const launcherState = () => readJson(path.join(root(), "launcher-state.json"));
export const upgradeMarker = () => readJson(path.join(root(), "database-upgrade.json"));
export const recovery = () => readJson(path.join(root(), "database-recovery.json"));
/** Ready as the launcher sees it: it has cleared what it kept for a rollback. */
export const settledOn = (version: string) => () =>
  launcherState()?.lastReadyVersion === version &&
  readJson(inData("backend-instance.json"))?.appVersion === version &&
  recovery() === null;

export function inspect(file: string): { version: number; notes: string[] } {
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

export const failedCopies = (file: string) =>
  readdirSync(dataDir)
    .filter((entry) => entry.startsWith(`${file}.failed-`) && !/-(wal|shm|journal)$/.test(entry))
    .sort();
export const snapshots = () =>
  readdirSync(inData("backups"))
    .filter((entry) => entry.endsWith(".sqlite"))
    .sort();

/**
 * A host that ran 1.0.0, stopped it, and had 2.0.0 activated by an update:
 * the real first boot of 1.0.0 creates the databases. A test whose timeout is not
 * 60 seconds passes it as `budgetMs`.
 */
export async function updatedHost(
  previous: Release,
  next: Release,
  budgetMs?: number,
): Promise<void> {
  createDataDir(budgetMs);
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

/** An updated host whose new release has failed its first boot, with the launcher stopped. */
export async function failedFirstBoot(
  previous: Release = { main: 3, outcome: "ready" },
  next: Release = { main: 5, outcome: "crash" },
  launcherFile = LAUNCHER,
  env: Record<string, string> = {},
): Promise<void> {
  await updatedHost(previous, next);
  const launcher = start(launcherFile, { ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "60000", ...env });
  await until(() => typeof recovery()?.mark === "string");
  await stop(launcher);
}

/** Both boots of the new release, with the launcher stopped before it rolls back. */
export async function useUpBoots(): Promise<void> {
  const launcher = start(LAUNCHER, { ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "1500" });
  await until(() => boots().length === 2 && typeof recovery()?.mark === "string");
  await stop(launcher);
}

export function writeAsUser(): void {
  const database = new Database(inData(MAIN));
  database.exec("INSERT INTO work VALUES ('written by the user')");
  database.close();
}

/** The delays in the log lines that match `message`, in order. */
export const delaysAfter = (message: RegExp) =>
  serviceLog()
    .split("\n")
    .filter((line) => message.test(line))
    .map((line) => Number(/Trying again in (\d+) ms/.exec(line)?.[1]));
export const NOT_STARTED = /1\.0\.0 did not start after the rollback/;
export const NOT_FINISHED = /could not finish rolling back 2\.0\.0/;

export const BEFORE = ["written by 1.0.0"];
export const AFTER_ROLLBACK = ["written by 1.0.0", "written by 1.0.0"];
