/** The launcher's limits while a release upgrades its databases. See the fixture. */
import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { DATABASE_UPGRADE_TIMEOUT_MS } from "@orkestrator/protocol/backend-startup";
import {
  boots,
  cleanUp,
  CLOCK_STEP_MS,
  currentVersion,
  inData,
  inspect,
  LAUNCHER,
  launcherState,
  launcherTime,
  MAIN,
  recovery,
  release,
  serviceLog,
  settledOn,
  start,
  stop,
  until,
  updatedHost,
  upgradeMarker,
} from "./launcher-database-fixture.js";

afterEach(cleanUp);

const READY_LIMIT = { ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS: "3000" };
const READY_DEFAULT = /(?<="ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS", )120_000/;
const UPGRADE_DEFAULT = /(?<="ORKESTRATOR_LAUNCHER_UPGRADE_TIMEOUT_MS",\s+)(\d+) \* 60_000/;
/** On the launcher's clock; see the fixture. */
const READY_LIMIT_MS = 3_000;
const UPGRADE_LIMIT_MS = 600;
const OLD = { main: 3, outcome: "ready" } as const;

/**
 * Both boots of a release that never got ready had the whole limit and no more.
 * At the start and the end of each, the release can be a step ahead of the launcher.
 * `upgradeMs` is what an upgrade that did finish took in all, outside the limit.
 */
function expectBothBootsHeldTo(limitMs: number, upgradeMs = 0): void {
  // A step right as an upgrade starts or ends can count towards either limit.
  const either = upgradeMs > 0 ? CLOCK_STEP_MS : 0;
  const expected = 2 * limitMs + upgradeMs;
  expect(launcherTime()).toBeGreaterThanOrEqual(expected - either);
  expect(launcherTime()).toBeLessThanOrEqual(expected + 4 * CLOCK_STEP_MS + either);
}

test("the launcher's upgrade limit is the one the desktop uses", () => {
  const source = readFileSync(LAUNCHER, "utf8");
  const [, minutes] = UPGRADE_DEFAULT.exec(source) ?? [];
  expect(Number(minutes) * 60_000).toBe(DATABASE_UPGRADE_TIMEOUT_MS);
});

test("waits for a database upgrade that takes longer than the readiness limit", async () => {
  await updatedHost(OLD, { main: 5, outcome: "ready", slowMs: 5_000 });
  start(undefined, READY_LIMIT);
  await until(() => settledOn("2.0.0")() || settledOn("1.0.0")());
  expect(currentVersion()).toBe("2.0.0");
  expect(boots()).toEqual(["2.0.0"]);
  expect(inspect(MAIN).version).toBe(5);
  expect(launcherState()?.bootFailure).toBeNull();
  expect(upgradeMarker()).toBeNull();
  // The safety copy and migration 4 were done while migration 5 ran.
  expect(serviceLog()).toContain("2.0.0 is upgrading its database: 2 of 3 steps complete");
  expect(serviceLog()).not.toContain("missed its readiness deadline");
}, 60_000);

test("a release that stalls after its upgrade is still held to the readiness limit", async () => {
  await updatedHost(OLD, { main: 5, outcome: "hang", slowMs: 1_500 });
  start(undefined, READY_LIMIT);
  await until(settledOn("1.0.0"));
  expect(serviceLog()).toContain("2.0.0 missed its readiness deadline");
  expect(launcherState()?.rollback).toMatchObject({ failedVersion: "2.0.0" });
  expect(launcherState()?.rollback).not.toHaveProperty("reason");
  expectBothBootsHeldTo(READY_LIMIT_MS, 1_500);
}, 60_000);

test("stops an upgrade at its own limit, says so, and restores the database", async () => {
  await updatedHost(OLD, { main: 5, outcome: "ready", slowMs: 30_000 });
  start(undefined, {
    ...READY_LIMIT,
    ORKESTRATOR_LAUNCHER_UPGRADE_TIMEOUT_MS: String(UPGRADE_LIMIT_MS),
  });
  await until(settledOn("1.0.0"));
  expect(boots()).toEqual(["2.0.0", "2.0.0", "1.0.0"]);
  expect(serviceLog()).toMatch(
    /the database upgrade of 2\.0\.0 did not finish within .*service\.log/,
  );
  expect(serviceLog()).not.toContain("missed its readiness deadline");
  expect(launcherState()?.rollback).toMatchObject({
    failedVersion: "2.0.0",
    reason: "database-upgrade",
  });
  // Killed inside the transaction, so nothing of the upgrade was kept.
  expect(inspect(MAIN).version).toBe(3);
  expect(upgradeMarker()).toBeNull();
  expectBothBootsHeldTo(UPGRADE_LIMIT_MS);
}, 60_000);

test("stopping the service during an upgrade does not count as a failed boot", async () => {
  // Cannot finish before the test has stopped it.
  await updatedHost(OLD, { main: 5, outcome: "ready", slowMs: 3_600_000 });
  // More often than the boots it has.
  for (let round = 0; round < 3; round += 1) {
    const launcher = start();
    await until(() => upgradeMarker() !== null);
    await stop(launcher);
    expect(launcherState()?.bootAttempts["2.0.0"]).toBe(0);
    // Nothing was migrated: this release dies of the SIGTERM the launcher passes on.
    expect(inspect(MAIN).version).toBe(3);
  }
  release("2.0.0", { main: 5, outcome: "ready", slowMs: 1_500 });
  start();
  await until(settledOn("2.0.0"));
  expect(launcherState()?.rollback).toBeNull();
  expect(inspect(MAIN).version).toBe(5);
  expect(recovery()).toBeNull();
}, 60_000);

/** The launcher with its own limits, not the overrides, short enough to wait for. */
function shortLauncher(): string {
  let source = readFileSync(LAUNCHER, "utf8");
  for (const [limit, ms] of [
    [READY_DEFAULT, String(READY_LIMIT_MS)],
    [UPGRADE_DEFAULT, String(UPGRADE_LIMIT_MS)],
  ] as const) {
    expect(source).toMatch(limit);
    source = source.replace(limit, ms);
  }
  const file = inData("short-launcher.js");
  writeFileSync(file, source);
  return file;
}

test.each(["30m", "", "Infinity"])(
  "a release stuck in its upgrade is stopped when the limit is set to %j",
  async (value) => {
    await updatedHost(OLD, { main: 5, outcome: "ready", slowMs: 30_000 });
    start(shortLauncher(), { ...READY_LIMIT, ORKESTRATOR_LAUNCHER_UPGRADE_TIMEOUT_MS: value });
    await until(settledOn("1.0.0"));
    expect(launcherState()?.rollback).toMatchObject({ reason: "database-upgrade" });
    expect(serviceLog()).toContain(
      `ignoring ORKESTRATOR_LAUNCHER_UPGRADE_TIMEOUT_MS=${JSON.stringify(value)}`,
    );
    expectBothBootsHeldTo(UPGRADE_LIMIT_MS);
  },
  60_000,
);

test.each(["30m", "", "Infinity"])(
  "a release that never gets ready is stopped when the limit is set to %j",
  async (value) => {
    await updatedHost(OLD, { main: 3, outcome: "hang" });
    start(shortLauncher(), { ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS: value });
    await until(settledOn("1.0.0"));
    expect(serviceLog()).toContain("2.0.0 missed its readiness deadline");
    expect(serviceLog()).toContain(
      `ignoring ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS=${JSON.stringify(value)}`,
    );
    expectBothBootsHeldTo(READY_LIMIT_MS);
  },
  60_000,
);

test.each([
  ["no counts", {}],
  ["counts that are not numbers", { completed: "1", total: "3" }],
  ["more steps done than there are", { completed: 4, total: 3 }],
])(
  "a marker with %s does not extend the readiness limit",
  async (_what, marker) => {
    await updatedHost(OLD, { main: 3, outcome: "hang", marker });
    start(undefined, READY_LIMIT);
    await until(settledOn("1.0.0"));
    expect(serviceLog()).toContain("2.0.0 missed its readiness deadline");
    expect(serviceLog()).not.toContain("is upgrading its database");
    expect(launcherState()?.rollback).not.toHaveProperty("reason");
    expectBothBootsHeldTo(READY_LIMIT_MS);
  },
  60_000,
);
