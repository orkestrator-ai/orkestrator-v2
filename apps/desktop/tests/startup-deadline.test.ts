import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { DatabaseUpgradeProgress } from "@orkestrator/protocol/backend-startup";
import {
  recordDatabaseUpgrade,
  setDesktopService,
  standaloneLayout,
} from "@orkestrator/protocol/node/standalone-service";
import { BackendProcess } from "../electron/backend-process";
import { awaitServiceRoute } from "../electron/service-backend";
import { STARTUP_LIMITS } from "../electron/startup-deadline";
import { StorageDatabase } from "../../backend/src/core/storage/database";

/**
 * The desktop starting a backend that upgrades its database: a real child that
 * runs the backend's own `StorageDatabase` with an artificially slow migration,
 * which holds its event loop as a real one does. The limits are shortened.
 */

const BACKEND = path.resolve(import.meta.dir, "../../backend/src/core");
const started: BackendProcess[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(started.splice(0).map((backend) => backend.stop()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ork-startup-deadline-"));
  directories.push(directory);
  return directory;
}

async function launch(options: {
  migrationMs: number;
  /** Never becomes ready once the database is open. */
  stall?: boolean;
  limits: { readyMs: number; upgradeMs: number };
  current?: boolean;
}) {
  const root = await temporaryDirectory();
  new StorageDatabase(root).close();
  const entry = path.join(root, "backend.ts");
  await writeFile(
    entry,
    `
import { writeFileSync } from "node:fs";
import { StorageDatabase } from ${JSON.stringify(path.join(BACKEND, "storage/database.ts"))};
import { createDatabaseUpgradeReporter } from ${JSON.stringify(path.join(BACKEND, "backend-startup-progress.ts"))};
process.on("SIGTERM", () => process.exit(0));
const migrations = ${
      options.current
        ? "[]"
        : `[2, 3].map((version) => ({
  version,
  name: "slow",
  up: ({ db }) => {
    db.exec("CREATE TABLE added_" + version + " (x)");
    if (version === 3) Bun.sleepSync(${options.migrationMs});
  },
}))`
    };
new StorageDatabase(${JSON.stringify(root)}, {
  migrations,
  onUpgrade: createDatabaseUpgradeReporter((text) => process.stdout.write(text)),
});
setInterval(() => {}, 1000);
if (!${options.stall === true}) {
  const authFile = ${JSON.stringify(path.join(root, "auth.json"))};
  writeFileSync(authFile, JSON.stringify({ token: "fake-backend-token-1234567890" }));
  process.stdout.write(JSON.stringify({
    type: "orkestrator-backend-ready", url: "http://127.0.0.1:1/", authFile, bindAddress: "127.0.0.1", port: 1,
  }) + "\\n");
}
`,
  );
  await mkdir(path.join(root, "bin"));
  const bun = path.join(root, "bin", "bun");
  await writeFile(bun, `#!/bin/sh\nexec '${process.execPath}' '${entry}'\n`);
  await chmod(bun, 0o755);
  const backend = new BackendProcess();
  started.push(backend);
  const reports: Array<DatabaseUpgradeProgress | null> = [];
  const ready = backend.start({
    isDev: false,
    appVersion: "9.9.9",
    appRoot: root,
    resourceRoot: root,
    dataDir: root,
    gatewayPort: 0,
    onEvent: () => undefined,
    startupLimits: options.limits,
    onDatabaseUpgrade: (progress) => reports.push(progress),
  });
  ready.catch(() => undefined);
  return { root, ready, reports };
}

const schemaOf = (root: string) => {
  const database = new Database(path.join(root, "orkestrator.sqlite"), { readonly: true });
  try {
    return database.query("PRAGMA user_version").get();
  } finally {
    database.close();
  }
};

test("the limits are 30 seconds to become ready and 30 minutes of upgrading", () => {
  expect(STARTUP_LIMITS).toEqual({ readyMs: 30_000, upgradeMs: 1_800_000 });
});

test("waits for a database upgrade that takes longer than the readiness limit", async () => {
  const { root, ready, reports } = await launch({
    migrationMs: 7_000,
    limits: { readyMs: 5_000, upgradeMs: 30_000 },
  });
  await ready;
  expect(schemaOf(root)).toEqual({ user_version: 3 });
  expect(reports).toEqual([
    { completed: 0, total: 2 },
    { completed: 1, total: 2 },
    { completed: 2, total: 2 },
    null,
  ]);
}, 30_000);

test("a stall after the upgrade still fails at the readiness limit", async () => {
  const { ready, reports } = await launch({
    migrationMs: 100,
    stall: true,
    limits: { readyMs: 5_000, upgradeMs: 60_000 },
  });
  await expect(ready).rejects.toThrow("Timed out waiting for the backend service");
  expect(reports.at(-1)).toBeNull();
}, 30_000);

test("without an upgrade nothing is reported", async () => {
  const { ready, reports } = await launch({
    migrationMs: 0,
    current: true,
    limits: { readyMs: 20_000, upgradeMs: 60_000 },
  });
  await ready;
  expect(reports).toEqual([]);
}, 30_000);

test("an upgrade that passes its own limit fails with where the logs are", async () => {
  const { root, ready } = await launch({
    migrationMs: 3_000,
    limits: { readyMs: 20_000, upgradeMs: 500 },
  });
  await expect(ready).rejects.toThrow(
    /^The database upgrade did not finish within .*The logs are in /,
  );
  await expect(ready).rejects.toThrow(path.join(root, "logs"));
}, 30_000);

test("a desktop attached to a service waits for the service's upgrade", async () => {
  const dataDir = await temporaryDirectory();
  const layout = standaloneLayout(dataDir);
  await mkdir(layout.root, { recursive: true });
  await setDesktopService(dataDir, true);
  const { signal } = new AbortController();
  // Not running at all: refused at once, as before.
  await expect(awaitServiceRoute(dataDir, signal)).rejects.toThrow("local service is unavailable");

  recordDatabaseUpgrade(layout, { completed: 1, total: 3 });
  const reports: Array<DatabaseUpgradeProgress | null> = [];
  const waiting = awaitServiceRoute(dataDir, signal, {
    limits: { readyMs: 600, upgradeMs: 20_000 },
    onDatabaseUpgrade: (progress) => {
      reports.push(progress);
      if (progress) setTimeout(() => recordDatabaseUpgrade(layout, null), 1_000);
    },
  });
  // Nothing serves here, so after the upgrade the normal limit ends the wait.
  await expect(waiting).rejects.toThrow("local service is unavailable");
  expect(reports).toEqual([{ completed: 1, total: 3 }, null]);

  recordDatabaseUpgrade(layout, { completed: 1, total: 3 });
  await expect(
    awaitServiceRoute(dataDir, signal, { limits: { readyMs: 600, upgradeMs: 100 } }),
  ).rejects.toThrow(layout.logs);
}, 30_000);
