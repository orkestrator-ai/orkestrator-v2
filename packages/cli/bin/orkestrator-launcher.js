#!/usr/bin/env bun
/**
 * The process launchd or systemd runs for a standalone backend installed with
 * `orkestrator service install`.
 *
 * It starts `<dataDir>/backend/current`, with the Bun and serve arguments in
 * `service.json`, and supervises it:
 *
 * - A release that has not reached readiness (a backend-instance.json naming
 *   its process and version) gets two boots. After that the launcher points
 *   `current` back at `previous` and records the rollback, which the restored
 *   backend reports as the outcome of its update. A release restored this way
 *   runs with the Bun and serve arguments it had before the install that replaced it.
 * - An older release refuses a database with a newer schema. So a rollback also
 *   puts back each database the failed release migrated, from the snapshot the
 *   backend took just before migrating, and keeps the failed one beside it
 *   (see "Database recovery" below).
 * - Each boot that exits without reaching readiness is recorded, so
 *   `service install` can stop waiting and report it.
 * - When the backend exits after writing `restart-requested` (its self-update
 *   just switched `current`), the launcher starts the new release at once.
 * - SIGTERM and SIGINT are forwarded; the launcher then exits with the
 *   backend's status, and the service manager decides what happens next.
 *
 * This file is copied out of the release into `<dataDir>/backend/launcher.js`,
 * so it must not import anything outside Node's and Bun's built-ins. It
 * repeats the layout in `packages/protocol/src/node/standalone-service.ts`.
 */
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import path from "node:path";

const MAX_BOOT_ATTEMPTS = 2;
const READY_TIMEOUT_MS = Number(process.env.ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS ?? 120_000);
const READY_POLL_MS = shorterInterval("ORKESTRATOR_LAUNCHER_READY_POLL_MS", 500);
const RETRY_DELAY_MS = Number(process.env.ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS ?? 2_000);
const CRASH_DELAY_MS = Number(process.env.ORKESTRATOR_LAUNCHER_CRASH_DELAY_MS ?? 5_000);
/** The longest wait between starts of a restored release, or tries of a restore. */
const MAX_RETRY_DELAY_MS = 5 * 60 * 1000;
const STOP_TIMEOUT_MS = Number(process.env.ORKESTRATOR_LAUNCHER_STOP_TIMEOUT_MS ?? 10_000);
const TOOLCHAIN_TIMEOUT_MS = 20 * 60 * 1000;

const dataDir = path.resolve(process.argv[2] ?? "");
if (!process.argv[2]) {
  console.error("usage: launcher.js <data-dir>");
  process.exit(2);
}
const root = path.join(dataDir, "backend");
const layout = {
  current: path.join(root, "current"),
  previous: path.join(root, "previous"),
  serviceFile: path.join(root, "service.json"),
  stateFile: path.join(root, "launcher-state.json"),
  restartMarker: path.join(root, "restart-requested"),
  recoveryFile: path.join(root, "database-recovery.json"),
  backups: path.join(dataDir, "backups"),
  instance: path.join(dataDir, "backend-instance.json"),
};

function log(message) {
  console.error(`[launcher] ${new Date().toISOString()} ${message}`);
}

/**
 * A test-only override that can only shorten `fallback`: a positive integer
 * no larger than it. Anything else (empty, not a number, zero, negative,
 * fractional or longer) keeps `fallback` and says so, rather than letting a
 * typo poll every millisecond or stretch the cadence.
 */
function shorterInterval(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (raw.trim() !== "" && Number.isSafeInteger(value) && value > 0 && value <= fallback) {
    return value;
  }
  log(
    `ignoring ${name}=${JSON.stringify(raw.slice(0, 32))}: it must be a positive integer of at most ${fallback}; using ${fallback} ms`,
  );
  return fallback;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function readState(service) {
  const value = readJson(layout.stateFile) ?? {};
  return {
    version: 1,
    ...(service.installGeneration ? { installGeneration: service.installGeneration } : {}),
    lastReadyVersion: typeof value.lastReadyVersion === "string" ? value.lastReadyVersion : null,
    bootAttempts:
      (!service.installGeneration || value.installGeneration === service.installGeneration) &&
      value.bootAttempts &&
      typeof value.bootAttempts === "object"
        ? value.bootAttempts
        : {},
    rollback: value.rollback ?? null,
    bootFailure: value.bootFailure ?? null,
  };
}

function writeState(state) {
  const temporary = `${layout.stateFile}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, layout.stateFile);
}

function linked(link) {
  try {
    return readlinkSync(link);
  } catch {
    return null;
  }
}

function pointLink(link, target) {
  const temporary = `${link}.${process.pid}.tmp`;
  rmSync(temporary, { force: true });
  symlinkSync(target, temporary);
  renameSync(temporary, link);
}

function entryOf(release) {
  return path.join(release, "node_modules", "orkestrator", "bin", "orkestrator.js");
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readService(version, previousVersion) {
  const service = readJson(layout.serviceFile);
  if (!service || typeof service.bun !== "string" || !Array.isArray(service.args)) {
    log(`${layout.serviceFile} is missing or invalid; run \`orkestrator service install\``);
    process.exit(1);
  }

  // current === previous also covers a crash between publishing the new
  // service.json and switching current. Restore the recorded runtime for
  // later updates and service restarts, leaving the install's args intact.
  const target = service.rollbackTarget;
  if (target?.version === version && previousVersion === version && Array.isArray(target.args)) {
    if (
      typeof target.bun === "string" &&
      typeof target.bunVersion === "string" &&
      (service.bun !== target.bun || service.bunVersion !== target.bunVersion)
    ) {
      service.bun = target.bun;
      service.bunVersion = target.bunVersion;
      const temporary = `${layout.serviceFile}.${process.pid}.tmp`;
      try {
        writeFileSync(temporary, `${JSON.stringify(service, null, 2)}\n`, { mode: 0o600 });
        renameSync(temporary, layout.serviceFile);
      } catch (error) {
        // Boot the restored release anyway; the next boot retries the write.
        try {
          rmSync(temporary, { force: true });
        } catch {}
        log(
          `could not record the restored runtime in ${layout.serviceFile}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { ...service, args: target.args };
  }
  return service;
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Doubles from the retry delay up to {@link MAX_RETRY_DELAY_MS}. */
function growingDelay(failures) {
  return Math.min(RETRY_DELAY_MS * 2 ** Math.min(failures - 1, 30), MAX_RETRY_DELAY_MS);
}

/*
 * Database recovery.
 *
 * `database-recovery.json` exists from the first boot of a release that has
 * never been ready until some release becomes ready:
 *
 * - `baseline`: each database's schema version, and the snapshots that
 *   existed, before that first boot. On a rollback a database
 *   with a newer schema was migrated by the failed release, and a snapshot of
 *   the recorded version that was not there before is its matching copy.
 *   `servedBy` is set once anything may have served the databases since: they
 *   can then hold real work, so they are never replaced.
 * - `mark`: size and modification time of the database files when the last boot
 *   ended, to notice another process writing them between boots.
 * - `pending`: a rollback that has been decided. It is written and synced
 *   before anything changes, every step can be repeated, and no release starts
 *   while it is there, so a crash or power loss resumes it.
 * - `restored`: the release that was rolled back to, until one is ready.
 *
 * It is not part of `launcher-state.json` because other writers of that file
 * keep only the fields they know.
 */

/** Names as in `apps/backend/src/core/storage/backups.ts` (`snapshotBeforeMigration`). */
const DATABASES = [
  { file: "orkestrator.sqlite", prefix: "pre-migration" },
  { file: "change-tracking.sqlite", prefix: "change-tracking-pre-migration" },
];
const KEEP_FAILED_COPIES = 2;

function readRecovery() {
  const value = readJson(layout.recoveryFile);
  return value && typeof value === "object" ? value : null;
}

function syncPath(file) {
  const descriptor = openSync(file, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function writeRecovery(recovery) {
  const temporary = `${layout.recoveryFile}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(recovery, null, 2)}\n`, { mode: 0o600 });
  syncPath(temporary);
  renameSync(temporary, layout.recoveryFile);
  syncPath(root);
}

/** `PRAGMA user_version`, or null when there is no such file. Throws when it cannot be read. */
function schemaVersion(file) {
  if (!existsSync(file)) return null;
  const read = (options) => {
    const database = new Database(file, options);
    try {
      database.exec("PRAGMA busy_timeout = 5000");
      return database.query("PRAGMA user_version").get().user_version;
    } finally {
      database.close();
    }
  };
  try {
    return read({ readonly: true });
  } catch {
    // Some SQLite builds cannot open a WAL database read-only without its -shm.
    return read({ readwrite: true });
  }
}

function snapshotNames() {
  try {
    return readdirSync(layout.backups).filter((name) => name.endsWith(".sqlite"));
  } catch {
    return [];
  }
}

function databaseMark() {
  return DATABASES.flatMap(({ file }) => [file, `${file}-wal`])
    .map((file) => {
      const stat = statSync(path.join(dataDir, file), { bigint: true, throwIfNoEntry: false });
      // A reader can leave an empty WAL behind.
      return stat && stat.size > 0n ? `${stat.size}:${stat.mtimeNs}` : "-";
    })
    .join(" ");
}

function captureBaseline(version) {
  const schemas = {};
  for (const { file } of DATABASES) {
    try {
      schemas[file] = schemaVersion(path.join(dataDir, file));
    } catch (error) {
      // Not recorded, so a rollback leaves this database alone.
      log(`could not read the schema version of ${file}: ${errorText(error)}`);
    }
  }
  return { version, at: new Date().toISOString(), schemas, snapshots: snapshotNames() };
}

/**
 * What a rollback has to do to each database: nothing (left out), `restore` it
 * from a snapshot, `remove` one that did not exist before the update, or
 * report it for `manual` recovery.
 */
function planDatabases(baseline, failedVersion, at) {
  return DATABASES.flatMap(({ file, prefix }) => {
    const target = path.join(dataDir, file);
    const manual = (reason, needed = false) => [{ file, action: "manual", reason, needed }];
    let schema;
    try {
      schema = schemaVersion(target);
    } catch (error) {
      return manual(`it could not be read (${errorText(error)})`);
    }
    if (schema === null) return [];
    const before = baseline?.schemas?.[file];
    if (before === undefined) return manual("its schema before the update was not recorded");
    if (schema <= (before ?? 0)) return [];
    const taken = snapshotNames().filter((name) => !baseline.snapshots.includes(name));
    // Only a backend that has served for a while takes the periodic ones.
    const servedBy =
      baseline.servedBy ??
      (taken.some((name) => !name.includes("pre-migration-v")) ? "another process" : null);
    if (servedBy) {
      return manual(
        `it has schema ${schema} and ${servedBy} used it after the update, so it can hold newer work`,
        true,
      );
    }
    const stamp = at.replace(/[:.]/g, "-");
    const plan = {
      file,
      failedSchema: schema,
      failedCopy: `${target}.failed-${stamp}-${failedVersion}`,
    };
    // No file, or one without a schema, before the update: nothing to put back.
    if (!before) return [{ ...plan, action: "remove", schema: 0 }];
    const snapshots = taken
      .filter((name) => name.startsWith(`${prefix}-v${before}-`))
      .sort()
      .reverse();
    return [{ ...plan, action: "restore", schema: before, snapshots }];
  });
}

/** Whether `name` is a sound snapshot of schema `version`. */
function usableSnapshot(name, version) {
  try {
    const database = new Database(path.join(layout.backups, name), { readonly: true });
    try {
      if (database.query("PRAGMA user_version").get().user_version !== version) return false;
      const rows = database.query("PRAGMA quick_check").all();
      return rows.length === 1 && Object.values(rows[0])[0] === "ok";
    } finally {
      database.close();
    }
  } catch (error) {
    log(`snapshot ${name} is unusable: ${errorText(error)}`);
    return false;
  }
}

/**
 * Runs `swap` while this process alone has the database at `target` open.
 * Leaving WAL mode fails while any other connection exists, and merges the WAL
 * into the file, so what gets set aside is one complete file and no old WAL
 * can be applied to the database that replaces it.
 */
function withSoleAccess(target, swap) {
  const database = new Database(target, { readwrite: true });
  try {
    database.exec("PRAGMA busy_timeout = 1000");
    database.exec("PRAGMA checkpoint_fullfsync = ON");
    const mode = () => database.query("PRAGMA journal_mode").get().journal_mode;
    database.query("PRAGMA journal_mode = DELETE").get();
    database.exec("BEGIN EXCLUSIVE");
    if (mode() !== "delete" || existsSync(`${target}-wal`)) {
      throw new Error("another process opened it");
    }
    rmSync(`${target}-shm`, { force: true });
    swap();
  } finally {
    database.close();
  }
}

/** Carries out one planned database. Safe to repeat after stopping anywhere. */
async function recoverDatabase(plan) {
  const { file, failedCopy } = plan;
  const target = path.join(dataDir, file);
  const staged = `${target}.restoring`;
  const current = statSync(target, { bigint: true, throwIfNoEntry: false });
  const kept = statSync(failedCopy, { bigint: true, throwIfNoEntry: false });
  // Setting the failed database aside only adds a name for it; one rename then
  // replaces `target`. So once both names exist and differ, that has happened.
  const replaced =
    kept && (plan.action === "remove" ? !current : current && current.ino !== kept.ino);
  if (!replaced) {
    // A copy that was cut short.
    rmSync(staged, { force: true });
    if (!kept && (!current || schemaVersion(target) <= plan.schema)) {
      log(`${file} no longer has the newer schema; leaving it as it is`);
      return { file, outcome: "unchanged" };
    }
    if (plan.action === "remove") {
      withSoleAccess(target, () => renameSync(target, failedCopy));
    } else {
      const snapshot = plan.snapshots.find((name) => usableSnapshot(name, plan.schema));
      if (!snapshot) {
        return {
          file,
          outcome: "manual",
          needed: true,
          reason: `it has schema ${plan.failedSchema} and no usable snapshot of schema ${plan.schema} was taken during the update`,
        };
      }
      log(`restoring ${file} from ${path.join(layout.backups, snapshot)}`);
      await copyFile(path.join(layout.backups, snapshot), staged, constants.COPYFILE_FICLONE);
      chmodSync(staged, 0o600);
      syncPath(staged);
      withSoleAccess(target, () => {
        if (!kept) linkSync(target, failedCopy);
        syncPath(dataDir);
        renameSync(staged, target);
      });
    }
  }
  syncPath(dataDir);
  log(
    plan.action === "remove"
      ? `${file} did not exist before the update; the failed database is kept at ${failedCopy}`
      : `${file} is back at schema ${plan.schema}; the failed database (schema ${plan.failedSchema}) is kept at ${failedCopy}`,
  );
  return { file, outcome: plan.action === "remove" ? "removed" : "restored", failedCopy };
}

/** Each is as large as the database, and an update can fail again and again. */
function pruneFailedCopies() {
  for (const { file } of DATABASES) {
    const copies = readdirSync(dataDir).filter((name) => name.startsWith(`${file}.failed-`));
    for (const name of copies.sort().slice(0, -KEEP_FAILED_COPIES)) {
      rmSync(path.join(dataDir, name), { force: true });
    }
  }
}

function manualRecovery(databases) {
  const entries = databases.filter((entry) => entry.outcome === "manual");
  if (entries.length === 0) return null;
  const steps = entries.map((entry) => `${entry.file}: ${entry.reason}`);
  const need = entries.some((entry) => entry.needed) ? "is" : "may be";
  return `manual database recovery ${need} needed (${steps.join("; ")}). To recover, stop the service, replace the database with the matching pre-migration snapshot from ${layout.backups}, and delete its -wal and -shm files`;
}

/** Finishes a decided rollback: the databases first, then the release. */
async function finishRollback(recovery, state) {
  const { failedVersion, restoredVersion, at, installGeneration } = recovery.pending;
  const databases = [];
  for (const plan of recovery.pending.databases) {
    databases.push(
      plan.action === "manual"
        ? { file: plan.file, outcome: "manual", needed: plan.needed, reason: plan.reason }
        : await recoverDatabase(plan),
    );
  }
  try {
    pruneFailedCopies();
  } catch (error) {
    log(`could not remove older failed databases: ${errorText(error)}`);
  }
  const manual = manualRecovery(databases);
  if (manual) log(manual);
  // An install may have chosen another release while this was interrupted.
  const current = path.basename(linked(layout.current) ?? "");
  if (current === failedVersion) pointLink(layout.current, recovery.pending.target);
  if (current === failedVersion || current === restoredVersion) {
    state.bootAttempts[failedVersion] = 0;
    state.rollback = {
      ...(installGeneration ? { installGeneration } : {}),
      failedVersion,
      restoredVersion,
      at,
      ...(databases.length > 0 ? { databases } : {}),
    };
    writeState(state);
  }
  // The decision may only go once what it led to is on disk.
  if (existsSync(layout.stateFile)) syncPath(layout.stateFile);
  syncPath(root);
  recovery.pending = undefined;
  recovery.restored = restoredVersion;
  recovery.mark = databaseMark();
  writeRecovery(recovery);
}

let child = null;
let stopping = false;
let failedRestores = 0;
let failedBoots = { version: null, exits: 0 };
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    stopping = true;
    if (child && child.exitCode === null) child.kill(signal);
    else process.exit(0);
  });
}

function publishedReadiness(pid, version) {
  const instance = readJson(layout.instance);
  return instance?.pid === pid && instance.appVersion === version;
}

async function waitForReady(pid, version, exited) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline && !exited()) {
    if (publishedReadiness(pid, version)) return true;
    await sleep(READY_POLL_MS);
  }
  return false;
}

while (!stopping) {
  const target = linked(layout.current);
  if (!target) {
    log(`${layout.current} does not point at a release`);
    process.exit(1);
  }
  const release = path.resolve(root, target);
  const version = path.basename(release);
  const previousTarget = linked(layout.previous);
  const previousVersion = previousTarget ? path.basename(previousTarget) : null;
  // Self-update replaces the file while this supervisor stays alive.
  const service = readService(version, previousVersion);
  const state = readState(service);
  let recovery = readRecovery();

  if (recovery?.pending) {
    try {
      await finishRollback(recovery, state);
      failedRestores = 0;
    } catch (error) {
      failedRestores += 1;
      const delay = growingDelay(failedRestores);
      log(
        `could not finish rolling back ${recovery.pending.failedVersion} (${errorText(error)}). No release starts until its databases are restored: another process may have one open, or the disk may be full. Snapshots are in ${layout.backups}. Trying again in ${delay} ms`,
      );
      await sleep(delay);
    }
    continue;
  }
  if (recovery?.baseline && recovery.mark && recovery.mark !== databaseMark()) {
    recovery.baseline.servedBy ??= "another process";
    writeRecovery(recovery);
  }

  if (version !== state.lastReadyVersion) {
    const attempts = (state.bootAttempts[version] ?? 0) + 1;
    if (attempts > MAX_BOOT_ATTEMPTS && previousTarget && previousVersion !== version) {
      log(
        `${version} did not start after ${MAX_BOOT_ATTEMPTS} attempts; rolling back to ${previousVersion}`,
      );
      const at = new Date().toISOString();
      writeRecovery({
        ...recovery,
        pending: {
          ...(service.installGeneration ? { installGeneration: service.installGeneration } : {}),
          failedVersion: version,
          restoredVersion: previousVersion,
          target: previousTarget,
          at,
          databases: planDatabases(recovery?.baseline, version, at),
        },
      });
      continue;
    }
    // The first boot since a release was last ready: nothing has migrated yet.
    if (attempts === 1 && !recovery?.baseline) {
      recovery = { ...recovery, version: 1, baseline: captureBaseline(version) };
      writeRecovery(recovery);
    }
    state.bootAttempts[version] = attempts;
    writeState(state);
  }

  const entry = entryOf(release);
  // Idempotent and quick when nothing changed; a new release installs its pins.
  const toolchain = spawnSync(service.bun, [entry, "toolchain", "install", "--data-dir", dataDir], {
    stdio: ["ignore", "ignore", "inherit"],
    timeout: TOOLCHAIN_TIMEOUT_MS,
  });
  if (toolchain.status !== 0) log(`toolchain install for ${version} failed; starting anyway`);

  rmSync(layout.restartMarker, { force: true });
  if (recovery?.mark) {
    recovery.mark = undefined;
    writeRecovery(recovery);
  }
  log(`starting ${version}`);
  let exited = false;
  child = spawn(
    service.bun,
    [entry, "serve", ...service.args, "--data-dir", dataDir, "--standalone-updater", root],
    { stdio: "inherit", env: process.env },
  );
  const exit = new Promise((resolve) =>
    child.once("exit", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    }),
  );
  const ready = await waitForReady(child.pid, version, () => exited);
  if (ready) {
    // From here the databases hold this release's work, and nothing may replace
    // them. Forget the baseline before recording readiness, so that stopping in
    // between cannot leave one a later rollback would use.
    if (recovery) {
      rmSync(layout.recoveryFile, { force: true });
      syncPath(root);
      recovery = null;
    }
    const next = readState(service);
    next.lastReadyVersion = version;
    next.bootAttempts = {};
    next.bootFailure = null;
    writeState(next);
    failedBoots = { version: null, exits: 0 };
    log(`${version} is ready`);
  }
  const { pid } = child;
  let publishedLate = false;
  if (!ready && !exited) {
    log(`${version} missed its readiness deadline; stopping it`);
    publishedLate = publishedReadiness(pid, version);
    child.kill("SIGTERM");
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (!exited && Date.now() < deadline) {
      await Promise.race([exit, sleep(Math.min(READY_POLL_MS, STOP_TIMEOUT_MS))]);
      publishedLate ||= publishedReadiness(pid, version);
    }
    if (!exited) child.kill("SIGKILL");
  }
  const { code, signal } = await exit;
  child = null;
  if (recovery) {
    // Ready between two polls, or while it was being stopped, is ready enough
    // to have served someone.
    if (publishedLate || publishedReadiness(pid, version)) {
      if (recovery.baseline) recovery.baseline.servedBy ??= version;
    }
    recovery.mark = databaseMark();
    writeRecovery(recovery);
  }
  if (stopping) process.exit(code ?? 0);
  if (existsSync(layout.restartMarker)) {
    log(`${version} exited to restart into ${path.basename(linked(layout.current) ?? "")}`);
    continue;
  }
  log(`${version} exited (code ${code ?? "none"}, signal ${signal ?? "none"})`);
  if (!ready) {
    failedBoots = {
      version,
      exits: failedBoots.version === version ? failedBoots.exits + 1 : 1,
    };
    const next = readState(service);
    next.bootFailure = {
      ...failedBoots,
      ...(service.installGeneration ? { installGeneration: service.installGeneration } : {}),
      at: new Date().toISOString(),
    };
    writeState(next);
  }
  // A restored release has nothing left to fall back to, so it waits longer
  // after each failure instead of repeating the same one every two seconds.
  if (!ready && recovery?.restored === version) {
    const delay = growingDelay(failedBoots.exits);
    const manual = manualRecovery(state.rollback?.databases ?? []);
    log(
      `${version} did not start after the rollback${manual ? `; ${manual}` : ""}. Trying again in ${delay} ms`,
    );
    await sleep(delay);
    continue;
  }
  await sleep(ready ? CRASH_DELAY_MS : RETRY_DELAY_MS);
}
