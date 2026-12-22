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
  // The base schema and every migration; there is no database to copy first.
  expect(reports[0]).toEqual({ completed: 0, total: STORAGE_MIGRATIONS.length + 1 });
  expect(reports.at(-1)).toBeNull();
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
