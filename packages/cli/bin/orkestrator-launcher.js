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
 * - A release that is upgrading a database (database-upgrade.json names its
 *   process) is not held to the readiness limit but to a longer one of its own,
 *   so a slow upgrade is neither stopped nor counted as a failed boot.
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
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  readSync,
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
const READY_TIMEOUT_MS = shorterInterval("ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS", 120_000);
/** `DATABASE_UPGRADE_TIMEOUT_MS` in `packages/protocol/src/backend-startup.ts`. */
const UPGRADE_TIMEOUT_MS = shorterInterval("ORKESTRATOR_LAUNCHER_UPGRADE_TIMEOUT_MS", 30 * 60_000);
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
  servedMarker: path.join(root, "backend-served.json"),
  upgradeMarker: path.join(root, "database-upgrade.json"),
  serviceLog: path.join(root, "logs", "service.log"),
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
 * typo poll every millisecond, stretch the cadence or, as NaN, never time out.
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
 *   `snapshots` is null when they could not be listed. `servedBy` is set once
 *   anything may have served the databases since: they can then hold real
 *   work, so they are never replaced.
 * - `mark`: size and modification time of the database files when the last boot
 *   ended, to notice another process writing them between boots.
 * - `pending`: a rollback that has been decided. It is written and synced
 *   before anything changes, every step can be repeated, and no release starts
 *   while it is there, so a crash or power loss resumes it. It holds a
 *   fingerprint of each database it will replace, which is checked again just
 *   before the replacement.
 * - `failures`: tries of the rollback that failed in a row, for the delay.
 * - `restored`: the release that was rolled back to, until one is ready.
 *
 * `backend-served.json` is written by the backend before it publishes readiness
 * (`recordBackendServed`), and removed here when a baseline is captured. So it
 * says that something was ready since, even when nothing saw it: readiness
 * itself goes away with the backend that published it.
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

const ACTIONS = ["restore", "remove", "manual"];

function validRecovery(value) {
  const record = (entry) => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry);
  const names = (list) => Array.isArray(list) && list.every((name) => typeof name === "string");
  if (!record(value)) return false;
  const { baseline, pending } = value;
  if (baseline !== undefined) {
    if (!record(baseline) || !record(baseline.schemas)) return false;
    if (baseline.snapshots !== null && !names(baseline.snapshots)) return false;
  }
  if (pending === undefined) return true;
  return (
    record(pending) &&
    names([pending.failedVersion, pending.restoredVersion, pending.target, pending.at]) &&
    Array.isArray(pending.databases) &&
    pending.databases.every(
      (plan) =>
        record(plan) &&
        DATABASES.some(({ file }) => file === plan.file) &&
        ACTIONS.includes(plan.action) &&
        (plan.action === "manual" || typeof plan.failedCopy === "string") &&
        (plan.action !== "restore" || names(plan.snapshots)),
    )
  );
}

/**
 * Null only when there is no such file. One that cannot be read may hold an
 * unfinished rollback, so that throws, and no release may start.
 */
function readRecovery() {
  let text;
  try {
    text = readFileSync(layout.recoveryFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  const value = JSON.parse(text);
  if (!validRecovery(value)) throw new Error("its contents are not valid");
  return value;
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

/** Throws when the snapshots cannot be listed; no directory means there are none. */
function snapshotNames() {
  try {
    return readdirSync(layout.backups).filter((name) => name.endsWith(".sqlite"));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

/** The release that recorded being ready since the baseline was captured, or null. */
function servedSinceBaseline() {
  if (!existsSync(layout.servedMarker)) return null;
  const version = readJson(layout.servedMarker)?.version;
  return typeof version === "string" ? version : "a backend";
}

/**
 * Merges what a stopped backend left in its WAL into the database, so that a
 * process that only reads the database and closes it changes nothing on disk.
 */
function mergeWal(target) {
  const wal = statSync(`${target}-wal`, { throwIfNoEntry: false });
  if (!wal || wal.size === 0 || !existsSync(target)) return false;
  const database = new Database(target, { readwrite: true });
  try {
    database.exec("PRAGMA busy_timeout = 1000");
    database.exec("PRAGMA checkpoint_fullfsync = ON");
    if (database.query("PRAGMA wal_checkpoint(TRUNCATE)").get().busy) {
      throw new Error("another process is using it");
    }
  } finally {
    database.close();
  }
  return true;
}

/**
 * Bytes of the database header that change without any change to its content:
 * the journal mode, the change counter, and the counter and SQLite version of
 * the last write.
 */
const HEADER_BOOKKEEPING = [
  [18, 20],
  [24, 28],
  [92, 100],
];

/** A hash of the content of an open database file whose WAL has been merged. */
function fingerprint(descriptor) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  for (;;) {
    const read = readSync(descriptor, buffer, 0, buffer.length, position);
    if (read === 0) return hash.digest("hex");
    if (position === 0) for (const [from, to] of HEADER_BOOKKEEPING) buffer.fill(0, from, to);
    hash.update(buffer.subarray(0, read));
    position += read;
  }
}

function fingerprintOf(file) {
  const descriptor = openSync(file, "r");
  try {
    return fingerprint(descriptor);
  } finally {
    closeSync(descriptor);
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
  let snapshots = null;
  try {
    snapshots = snapshotNames();
  } catch (error) {
    // Unknown is not none: an earlier update's snapshot would pass for this one's.
    log(`could not list the snapshots in ${layout.backups}: ${errorText(error)}`);
  }
  // Durably gone before the new baseline is there, so that what it says is
  // always about the time since.
  rmSync(layout.servedMarker, { force: true });
  syncPath(root);
  return { version, at: new Date().toISOString(), schemas, snapshots };
}

/** Whether a database was migrated, or went missing, since `baseline` (or may have been). */
function changedSince(baseline) {
  return DATABASES.some(({ file }) => {
    const before = baseline.schemas[file];
    if (before === undefined) return true;
    try {
      const schema = schemaVersion(path.join(dataDir, file));
      return schema === null ? before > 0 : schema > (before ?? 0);
    } catch {
      return true;
    }
  });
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
    const before = baseline?.schemas[file];
    let schema;
    try {
      schema = schemaVersion(target);
    } catch (error) {
      return manual(`it could not be read (${errorText(error)})`);
    }
    // Gone, although the previous release had one.
    const missing = schema === null && before > 0;
    if (schema === null && !missing) return [];
    if (before === undefined) return manual("its schema before the update was not recorded");
    if (!missing && schema <= (before ?? 0)) return [];
    const state = missing ? "it is missing" : `it has schema ${schema}`;
    if (!baseline.snapshots) {
      return manual(
        `${state} and the snapshots from before the update could not be listed, so the one that matches is not known`,
        true,
      );
    }
    const taken = snapshotNames().filter((name) => !baseline.snapshots.includes(name));
    // Only a backend that has served for a while takes the periodic ones.
    const servedBy =
      baseline.servedBy ??
      (taken.some((name) => !name.includes("pre-migration-v")) ? "another process" : null);
    if (servedBy) {
      return manual(
        `${state} and ${servedBy} used it after the update, so ${missing ? "a snapshot can lack" : "it can hold"} newer work`,
        true,
      );
    }
    const stamp = at.replace(/[:.]/g, "-");
    const plan = {
      file,
      failedSchema: schema,
      failedCopy: `${target}.failed-${stamp}-${failedVersion}`,
      ...(missing ? {} : { fingerprint: fingerprintOf(target) }),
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

/** Decides a rollback. Throws when it cannot be decided yet; nothing has changed then. */
function decideRollback(recovery, decision) {
  // The start of the loop found the files as the last boot left them.
  let mark = recovery?.mark ?? databaseMark();
  for (const { file } of DATABASES) {
    const target = path.join(dataDir, file);
    try {
      schemaVersion(target);
    } catch {
      continue; // Reported for manual recovery below.
    }
    if (mergeWal(target)) mark = databaseMark();
  }
  const databases = planDatabases(recovery?.baseline, decision.failedVersion, decision.at);
  // A write while they were fingerprinted would count as the failed release's.
  if (databaseMark() !== mark) throw new Error("another process is writing to a database");
  return { ...recovery, version: 1, mark, pending: { ...decision, databases } };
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
 * can be applied to the database that replaces it. `swap` gets a function that
 * returns the fingerprint of that file.
 */
function withSoleAccess(target, swap) {
  // Opened before SQLite locks the file and closed after it lets go: closing
  // any descriptor of a file drops all of this process's POSIX locks on it.
  const descriptor = openSync(target, "r");
  try {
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
      swap(() => fingerprint(descriptor));
    } finally {
      database.close();
    }
  } finally {
    closeSync(descriptor);
  }
}

const inodeOf = (file) => statSync(file, { bigint: true, throwIfNoEntry: false })?.ino;

/** Carries out one planned database. Safe to repeat after stopping anywhere. */
async function recoverDatabase(plan) {
  const { file, failedCopy } = plan;
  const target = path.join(dataDir, file);
  const staged = `${target}.restoring`;
  const current = inodeOf(target);
  const kept = inodeOf(failedCopy);
  // A copy that was cut short, or that already has its final name too.
  rmSync(staged, { force: true });
  const manual = (reason) => {
    // Only a second name for the database that stays.
    if (kept !== undefined && kept === inodeOf(target)) rmSync(failedCopy, { force: true });
    return { file, outcome: "manual", needed: true, reason };
  };
  const changed = () =>
    manual(
      "another process changed it while the rollback was waiting to replace it, so it can hold newer work",
    );
  // Setting the failed database aside only adds a name for it; one rename then
  // replaces `target`. So once both names exist and differ, that has happened.
  const replaced =
    kept !== undefined && current !== kept && (plan.action === "remove" || current !== undefined);
  if (!replaced) {
    const schema = current === undefined ? null : schemaVersion(target);
    const nothingToDo = schema === null ? plan.action === "remove" : schema <= plan.schema;
    if (kept === undefined && nothingToDo) {
      // Stopped after putting back a missing one, which leaves no failed copy.
      const isSnapshot = (name) => {
        const snapshot = path.join(layout.backups, name);
        return existsSync(snapshot) && fingerprintOf(snapshot) === fingerprintOf(target);
      };
      if (plan.action === "restore" && plan.snapshots.some(isSnapshot)) {
        log(`${file} is back at schema ${plan.schema}`);
        return { file, outcome: "restored" };
      }
      log(`${file} no longer has the newer schema; leaving it as it is`);
      return { file, outcome: "unchanged" };
    }
    if (plan.action === "remove") {
      let untouched = false;
      withSoleAccess(target, (content) => {
        untouched = content() === plan.fingerprint;
        if (untouched) renameSync(target, failedCopy);
      });
      if (!untouched) return changed();
    } else {
      const snapshot = plan.snapshots.find((name) => usableSnapshot(name, plan.schema));
      if (!snapshot) {
        return manual(
          `${current === undefined ? "it is missing" : `it has schema ${schema}`} and no usable snapshot of schema ${plan.schema} was taken during the update`,
        );
      }
      log(`restoring ${file} from ${path.join(layout.backups, snapshot)}`);
      await copyFile(path.join(layout.backups, snapshot), staged, constants.COPYFILE_FICLONE);
      chmodSync(staged, 0o600);
      syncPath(staged);
      if (current === undefined) {
        // SQLite would apply what is left of the missing database to this one.
        for (const suffix of ["-wal", "-shm", "-journal"]) {
          rmSync(`${target}${suffix}`, { force: true });
        }
        syncPath(dataDir);
        // Unlike a rename, this fails when another process has created one.
        linkSync(staged, target);
        rmSync(staged, { force: true });
      } else {
        let untouched = false;
        withSoleAccess(target, (content) => {
          untouched = content() === plan.fingerprint;
          if (!untouched) return;
          if (kept === undefined) linkSync(target, failedCopy);
          syncPath(dataDir);
          renameSync(staged, target);
        });
        if (!untouched) {
          rmSync(staged, { force: true });
          return changed();
        }
      }
    }
  }
  syncPath(dataDir);
  if (inodeOf(failedCopy) === undefined) {
    log(`${file} was missing and is back at schema ${plan.schema}`);
    return { file, outcome: "restored" };
  }
  log(
    plan.action === "remove"
      ? `${file} did not exist before the update; the failed database is kept at ${failedCopy}`
      : `${file} is back at schema ${plan.schema}; the failed database (schema ${plan.failedSchema}) is kept at ${failedCopy}`,
  );
  return { file, outcome: plan.action === "remove" ? "removed" : "restored", failedCopy };
}

/** `<database>.failed-<stamp>-<version>`, as {@link planDatabases} names them. */
const FAILED_COPY =
  /^(.+\.sqlite)\.failed-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-\d[0-9A-Za-z.+-]*$/;
const SIDECAR = /-(?:wal|shm|journal)$/;

/**
 * Each is as large as the database, and an update can fail again and again.
 * Only looks at the databases this rollback set aside, and never at the copies
 * it just made (`failedCopies`) or at names the launcher does not generate.
 */
function pruneFailedCopies(failedCopies) {
  const entries = readdirSync(dataDir);
  for (const failedCopy of failedCopies) {
    const made = path.basename(failedCopy);
    const file = FAILED_COPY.exec(made)?.[1];
    if (!file) continue;
    const older = entries
      .filter((name) => FAILED_COPY.exec(name)?.[1] === file && !SIDECAR.test(name))
      .filter((name) => name !== made)
      .sort();
    for (const name of older.slice(0, Math.max(0, older.length - (KEEP_FAILED_COPIES - 1)))) {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) {
        rmSync(path.join(dataDir, `${name}${suffix}`), { force: true });
      }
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
  const { failedVersion, restoredVersion, at, installGeneration, target, reason } =
    recovery.pending;
  const done = { ...recovery, pending: undefined, failures: undefined };
  const currentVersion = () => path.basename(linked(layout.current) ?? "");
  // An install may have chosen another release while this was interrupted. The
  // plan was for going back to `restoredVersion`, so it no longer applies.
  if (![failedVersion, restoredVersion].includes(currentVersion())) {
    log(
      `not finishing the rollback of ${failedVersion}: ${currentVersion()} was installed since, so the databases are left as they are for it`,
    );
    writeRecovery(done);
    return;
  }
  const databases = [];
  for (const plan of recovery.pending.databases) {
    databases.push(
      plan.action === "manual"
        ? { file: plan.file, outcome: "manual", needed: plan.needed, reason: plan.reason }
        : await recoverDatabase(plan),
    );
  }
  try {
    pruneFailedCopies(databases.flatMap((entry) => entry.failedCopy ?? []));
  } catch (error) {
    log(`could not remove older failed databases: ${errorText(error)}`);
  }
  const manual = manualRecovery(databases);
  if (manual) log(manual);
  const current = currentVersion();
  if (current === failedVersion) pointLink(layout.current, target);
  if (current === failedVersion || current === restoredVersion) {
    state.bootAttempts[failedVersion] = 0;
    state.rollback = {
      ...(installGeneration ? { installGeneration } : {}),
      failedVersion,
      restoredVersion,
      at,
      ...(databases.length > 0 ? { databases } : {}),
      ...(reason ? { reason } : {}),
    };
    writeState(state);
  }
  // The decision may only go once what it led to is on disk.
  if (existsSync(layout.stateFile)) syncPath(layout.stateFile);
  syncPath(root);
  writeRecovery({ ...done, restored: restoredVersion, mark: databaseMark() });
}

let child = null;
/** The boot that is waited for: its version and the service it was started with. */
let boot = null;
let stopping = false;
let failedRestores = 0;
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    if (!stopping && boot && runningUpgrade(child?.pid)) giveBackBoot();
    stopping = true;
    if (child && child.exitCode === null) child.kill(signal);
    else process.exit(0);
  });
}

function publishedReadiness(pid, version) {
  const instance = readJson(layout.instance);
  return instance?.pid === pid && instance.appVersion === version;
}

/**
 * The database upgrade the backend with this pid says it is running, or null.
 * Only a marker with valid counts extends a boot, by the rule of
 * `parseDatabaseUpgradeProgress` in `packages/protocol/src/backend-startup.ts`.
 */
function runningUpgrade(pid) {
  const upgrade = readJson(layout.upgradeMarker);
  if (pid === undefined || upgrade?.pid !== pid) return null;
  const { completed, total } = upgrade;
  if (!Number.isSafeInteger(completed) || !Number.isSafeInteger(total)) return null;
  return completed >= 0 && completed <= total ? { completed, total } : null;
}

/**
 * The service is being stopped during an upgrade that still had time. The next
 * start does the upgrade again, so this boot must not bring a rollback nearer.
 * Done at the signal, because the service manager may kill the launcher before
 * the migration lets the backend exit.
 */
function giveBackBoot() {
  try {
    const state = readState(boot.service);
    if (!(state.bootAttempts[boot.version] > 0)) return;
    state.bootAttempts[boot.version] -= 1;
    writeState(state);
    log(`stopped while ${boot.version} was upgrading its database; not counted as a failed boot`);
  } catch (error) {
    log(`could not record the interrupted database upgrade: ${errorText(error)}`);
  }
}

/**
 * `ready`, `exited`, or the limit that passed: `late` for readiness, `upgrade`
 * for database upgrades. Time spent upgrading only counts towards the second.
 */
async function waitForReady(pid, version, exited) {
  const left = { late: READY_TIMEOUT_MS, upgrade: UPGRADE_TIMEOUT_MS };
  let last = performance.now();
  let reported = "";
  while (!exited()) {
    if (publishedReadiness(pid, version)) return "ready";
    const upgrade = runningUpgrade(pid);
    const limit = upgrade ? "upgrade" : "late";
    const now = performance.now();
    left[limit] -= now - last;
    last = now;
    if (left[limit] <= 0) return limit;
    const progress = upgrade ? `${upgrade.completed} of ${upgrade.total}` : "";
    if (progress && progress !== reported) {
      log(`${version} is upgrading its database: ${progress} steps complete`);
    }
    reported = progress;
    await sleep(READY_POLL_MS);
  }
  return "exited";
}

/**
 * Waits longer after each failed try in a row, also across restarts of the
 * launcher: the count is kept in `recovery` when it can be written.
 */
async function waitToRollBack(recovery, problem) {
  failedRestores = Math.max(failedRestores, Number(recovery?.failures) || 0) + 1;
  const delay = growingDelay(failedRestores);
  log(`${problem} Trying again in ${delay} ms`);
  if (recovery) {
    try {
      writeRecovery({ ...recovery, failures: failedRestores });
    } catch {
      // A full disk is one reason to be here. This process still counts.
    }
  }
  await sleep(delay);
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
  let recovery;
  try {
    recovery = readRecovery();
  } catch (error) {
    await waitToRollBack(
      null,
      `could not read ${layout.recoveryFile} (${errorText(error)}). It may record an unfinished database restore, so no release starts until it can be read. If it is damaged, compare the databases with the snapshots in ${layout.backups}, then delete it.`,
    );
    continue;
  }

  if (recovery?.pending) {
    try {
      await finishRollback(recovery, state);
      failedRestores = 0;
    } catch (error) {
      await waitToRollBack(
        recovery,
        `could not finish rolling back ${recovery.pending.failedVersion} (${errorText(error)}). No release starts until its databases are restored: another process may have one open, or the disk may be full. Snapshots are in ${layout.backups}.`,
      );
    }
    continue;
  }
  if (recovery?.baseline && !recovery.baseline.servedBy) {
    const changed = recovery.mark && recovery.mark !== databaseMark();
    const servedBy = servedSinceBaseline() ?? (changed ? "another process" : null);
    if (servedBy) {
      recovery.baseline.servedBy = servedBy;
      writeRecovery(recovery);
    }
  }

  if (version !== state.lastReadyVersion) {
    const attempts = (state.bootAttempts[version] ?? 0) + 1;
    if (attempts > MAX_BOOT_ATTEMPTS && previousTarget && previousVersion !== version) {
      log(
        `${version} did not start after ${MAX_BOOT_ATTEMPTS} attempts; rolling back to ${previousVersion}`,
      );
      try {
        writeRecovery(
          decideRollback(recovery, {
            ...(service.installGeneration ? { installGeneration: service.installGeneration } : {}),
            failedVersion: version,
            restoredVersion: previousVersion,
            target: previousTarget,
            at: new Date().toISOString(),
            ...(state.bootFailure?.version === version && state.bootFailure.reason
              ? { reason: state.bootFailure.reason }
              : {}),
          }),
        );
      } catch (error) {
        await waitToRollBack(
          recovery,
          `could not roll back ${version} yet (${errorText(error)}). Snapshots are in ${layout.backups}.`,
        );
      }
      continue;
    }
    // The first boot since a release was last ready, or of a new install. As
    // long as nothing has migrated, what the databases hold now, including any
    // work done since an earlier attempt, is what a rollback has to return to.
    if (attempts === 1 && (!recovery?.baseline || !changedSince(recovery.baseline))) {
      recovery = {
        ...recovery,
        version: 1,
        mark: undefined,
        failures: undefined,
        baseline: captureBaseline(version),
      };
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
  rmSync(layout.upgradeMarker, { force: true });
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
  boot = { version, service };
  const outcome = await waitForReady(child.pid, version, () => exited);
  boot = null;
  const ready = outcome === "ready";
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
    log(`${version} is ready`);
  }
  const { pid } = child;
  let publishedLate = false;
  if (!ready && !exited) {
    log(
      outcome === "upgrade"
        ? `the database upgrade of ${version} did not finish within ${UPGRADE_TIMEOUT_MS / 60_000} minutes; stopping it. The log is ${layout.serviceLog}`
        : `${version} missed its readiness deadline; stopping it`,
    );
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
  // Left behind when it was killed during an upgrade.
  rmSync(layout.upgradeMarker, { force: true });
  if (recovery) {
    // Ready between two polls, or while it was being stopped, is ready enough
    // to have served someone.
    if (publishedLate || publishedReadiness(pid, version) || servedSinceBaseline()) {
      if (recovery.baseline) recovery.baseline.servedBy ??= version;
    }
    for (const { file } of DATABASES) {
      try {
        mergeWal(path.join(dataDir, file));
      } catch (error) {
        log(`could not merge the WAL of ${file}: ${errorText(error)}`);
      }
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
  // Counted in the state file, so a restarted launcher does not start over.
  let exits = 1;
  if (!ready) {
    const next = readState(service);
    const last = next.bootFailure;
    if (last?.version === version && last.installGeneration === service.installGeneration) {
      exits = (Number(last.exits) || 0) + 1;
    }
    next.bootFailure = {
      version,
      exits,
      ...(service.installGeneration ? { installGeneration: service.installGeneration } : {}),
      at: new Date().toISOString(),
      ...(outcome === "upgrade" ? { reason: "database-upgrade" } : {}),
    };
    writeState(next);
  }
  // A restored release has nothing left to fall back to, so it waits longer
  // after each failure instead of repeating the same one every two seconds.
  if (!ready && recovery?.restored === version) {
    const delay = growingDelay(exits);
    const manual = manualRecovery(state.rollback?.databases ?? []);
    log(
      `${version} did not start after the rollback${manual ? `; ${manual}` : ""}. Trying again in ${delay} ms`,
    );
    await sleep(delay);
    continue;
  }
  await sleep(ready ? CRASH_DELAY_MS : RETRY_DELAY_MS);
}
