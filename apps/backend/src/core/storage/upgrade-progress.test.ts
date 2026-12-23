import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DatabaseUpgradeProgress } from "@orkestrator/protocol/backend-startup";
import { openChangeLedgerDatabase } from "../change-tracking/ledger-schema.js";
import { StorageDatabase, type StorageMigration } from "./database.js";
import { openBackendDatabase, STORAGE_MIGRATIONS } from "./stores.js";

let directory = "";
beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), "ork-upgrade-progress-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const migration = (version: number, up = () => {}): StorageMigration => ({
  version,
  name: `m${version}`,
  up: ({ db }) => {
    db.exec(`CREATE TABLE added_${version} (x)`);
    up();
  },
});

function recorder() {
  const reports: Array<DatabaseUpgradeProgress | null> = [];
  return {
    reports,
    onUpgrade: (progress: DatabaseUpgradeProgress | null) => void reports.push(progress),
  };
}

test("counts the safety copy and each migration, from inside the transaction", () => {
  new StorageDatabase(directory, { migrations: [migration(2)] }).close();
  const { reports, onUpgrade } = recorder();
  let duringLast: unknown;
  new StorageDatabase(directory, {
    migrations: [migration(2), migration(3), migration(4, () => (duringLast = reports.at(-1)))],
    beforeMigrate: () => expect(reports).toEqual([{ completed: 0, total: 3 }]),
    onUpgrade,
  }).close();
  expect(duringLast).toEqual({ completed: 2, total: 3 });
  expect(reports).toEqual([
    { completed: 0, total: 3 },
    { completed: 1, total: 3 },
    { completed: 2, total: 3 },
    { completed: 3, total: 3 },
    null,
  ]);
});

test("a new or current database reports nothing", () => {
  const { reports, onUpgrade } = recorder();
  openBackendDatabase(directory, { onUpgrade }).close();
  openBackendDatabase(directory, { onUpgrade }).close();
  openChangeLedgerDatabase(directory, { onUpgrade }).close();
  openChangeLedgerDatabase(directory, { onUpgrade }).close();
  expect(reports).toEqual([]);
});

test("importing the JSON stores of an old version is an upgrade", () => {
  writeFileSync(path.join(directory, "projects.json"), "[]");
  const { reports, onUpgrade } = recorder();
  openBackendDatabase(directory, { onUpgrade }).close();
  // The base schema, every migration and the indexes; there is no database to copy first.
  const total = STORAGE_MIGRATIONS.length + 2;
  expect(reports[0]).toEqual({ completed: 0, total });
  expect(reports.at(-2)).toEqual({ completed: total, total });
  expect(reports.at(-1)).toBeNull();
});

/** The indexes built after the migrations; `store_rows_owner` is the base schema's. */
const indexesOf = (db: Database) =>
  (
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'store_rows_%' AND name <> 'store_rows_owner'",
      )
      .all() as Array<{ name: string }>
  ).map(({ name }) => name);

test.each([
  ["an index", "DROP INDEX store_rows_position"],
  ["the byte totals", "DROP TABLE store_row_byte_totals"],
])("an upgrade stopped before it built %s is finished as an upgrade", (_what, undo) => {
  const migrations = [migration(2)];
  const interrupted = new StorageDatabase(directory, { migrations });
  // What a stop between the migrations' commit and the setup after it leaves.
  interrupted.db.exec(undo);
  interrupted.close();

  const { reports, onUpgrade } = recorder();
  const finished = new StorageDatabase(directory, { migrations, onUpgrade });
  expect(indexesOf(finished.db)).toContain("store_rows_position");
  finished.close();
  expect(reports).toEqual([{ completed: 0, total: 1 }, { completed: 1, total: 1 }, null]);

  reports.length = 0;
  new StorageDatabase(directory, { migrations, onUpgrade }).close();
  expect(reports).toEqual([]);
});

test("the indexes are built while the upgrade is reported as running", () => {
  openBackendDatabase(directory).close();
  const interrupted = new StorageDatabase(directory, { migrations: STORAGE_MIGRATIONS });
  const names = indexesOf(interrupted.db);
  expect(names.length).toBeGreaterThan(1);
  for (const name of names) interrupted.db.exec(`DROP INDEX ${name}`);
  interrupted.close();

  const outside = new Database(path.join(directory, "orkestrator.sqlite"), { readonly: true });
  const built: number[] = [];
  openBackendDatabase(directory, {
    onUpgrade: () => void built.push(indexesOf(outside).length),
  }).close();
  outside.close();
  expect(built).toEqual([0, names.length, names.length]);
});

test("a newer database is refused without reporting an upgrade", () => {
  const newer = new StorageDatabase(directory, { migrations: [migration(2)] });
  newer.db.exec("DROP INDEX store_rows_position");
  newer.close();
  const { reports, onUpgrade } = recorder();
  expect(() => new StorageDatabase(directory, { onUpgrade })).toThrow();
  expect(reports).toEqual([]);
});

test("the change-tracking database reports its own upgrade", () => {
  new StorageDatabase(directory, { file: "change-tracking.sqlite" }).close();
  const { reports, onUpgrade } = recorder();
  openChangeLedgerDatabase(directory, { onUpgrade }).close();
  expect(reports).toEqual([
    { completed: 0, total: 2 },
    { completed: 1, total: 2 },
    { completed: 2, total: 2 },
    null,
  ]);
});

test.each(["beforeMigrate", "migration"])("a failed %s ends the upgrade", (step) => {
  new StorageDatabase(directory).close();
  const { reports, onUpgrade } = recorder();
  const fail = () => {
    throw new Error("broken");
  };
  expect(
    () =>
      new StorageDatabase(directory, {
        migrations: [migration(2, step === "migration" ? fail : undefined)],
        beforeMigrate: step === "beforeMigrate" ? fail : undefined,
        onUpgrade,
      }),
  ).toThrow("broken");
  expect(reports.at(-1)).toBeNull();
  expect(reports.filter((report) => report === null)).toHaveLength(1);
});

test("a listener that throws does not fail the upgrade", () => {
  new StorageDatabase(directory).close();
  const database = new StorageDatabase(directory, {
    migrations: [migration(2)],
    onUpgrade: () => {
      throw new Error("nobody reads this");
    },
  });
  expect(database.schemaVersion()).toBe(2);
  database.close();
});
