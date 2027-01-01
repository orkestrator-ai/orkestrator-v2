/** A rollback whose filesystem calls fail, or that is killed between them. See the fixture. */
import { afterEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  AFTER_ROLLBACK,
  BEFORE,
  boots,
  cleanUp,
  currentVersion,
  dataDirectory,
  delaysAfter,
  failedCopies,
  inData,
  inspect,
  LAUNCHER,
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
  type Release,
} from "./launcher-database-fixture.js";

afterEach(cleanUp);

interface Fault {
  /** The filesystem call, and what its string arguments, joined by spaces, must match. */
  call: "copyFile" | "renameSync" | "readFileSync" | "readdirSync";
  args: string;
  code: string;
  times: number;
  /** Only once a rollback has been decided. */
  decided?: boolean;
  /** Only once the fault before this one in the list has happened. */
  afterPrevious?: boolean;
}

/** The launcher with some of its filesystem calls failing. */
function faultyLauncher(faults: Fault[]): string {
  const shim = path.join(root(), "faulty-fs.mjs");
  writeFileSync(
    shim,
    `
import * as fs from "node:fs";
import * as promises from "node:fs/promises";
export * from "node:fs";
const faults = ${JSON.stringify(faults)};
let decided = false;
const faulty = (name, call) => (...args) => {
  const text = args.filter((arg) => typeof arg === "string").join(" ");
  const fault = faults.find((entry, index) =>
    entry.call === name && entry.times > 0 && new RegExp(entry.args).test(text) &&
    (decided || !entry.decided) && (!entry.afterPrevious || faults[index - 1].times === 0));
  if (fault) {
    fault.times -= 1;
    throw Object.assign(new Error(fault.code + ": injected"), { code: fault.code });
  }
  if (name === "renameSync" && args[1].endsWith("database-recovery.json") && fs.readFileSync(args[0], "utf8").includes('"pending"')) decided = true;
  return call(...args);
};
export const renameSync = faulty("renameSync", fs.renameSync);
export const readFileSync = faulty("readFileSync", fs.readFileSync);
export const readdirSync = faulty("readdirSync", fs.readdirSync);
export const copyFile = faulty("copyFile", promises.copyFile);
`,
  );
  return launcherWithFs(shim, "faulty-launcher.mjs");
}

/** A copy of the launcher that takes its filesystem calls from `shim`. */
function launcherWithFs(shim: string, name: string): string {
  const target = path.join(root(), name);
  const patched = readFileSync(LAUNCHER, "utf8").replace(
    /from "node:fs(?:\/promises)?"/g,
    `from ${JSON.stringify(shim)}`,
  );
  expect(patched.split(JSON.stringify(shim))).toHaveLength(3);
  writeFileSync(target, patched);
  return target;
}

describe("when the filesystem fails", () => {
  test.each<[string, Fault]>([
    ["copying the snapshot", { call: "copyFile", args: "restoring", code: "ENOSPC", times: 2 }],
    [
      "recording the finished rollback",
      {
        call: "renameSync",
        args: "database-recovery\\.json$",
        code: "ENOSPC",
        times: 1,
        decided: true,
      },
    ],
  ])(
    "%s is tried again by the same launcher",
    async (_step, fault) => {
      await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
      const launcher = start(faultyLauncher([fault]));
      await until(settledOn("1.0.0"));
      expect(launcher.exitCode).toBeNull();
      expect(boots()).toEqual(["2.0.0", "2.0.0", "1.0.0"]);
      expect(serviceLog()).toContain("could not finish rolling back 2.0.0 (ENOSPC: injected)");
      expect(delaysAfter(NOT_FINISHED)).toEqual([20, 40].slice(0, fault.times));
      expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
      expect(failedCopies(MAIN)).toHaveLength(1);
    },
    60_000,
  );

  test("nothing starts while an interrupted rollback cannot be read", async () => {
    await updatedHost(
      { main: 3, ledger: 2, outcome: "ready" },
      { main: 5, ledger: 4, outcome: "crash" },
    );
    // The main database is restored, then the launcher loses sight of the plan.
    const launcher = faultyLauncher([
      { call: "copyFile", args: "change-tracking", code: "EIO", times: 1 },
      {
        call: "readFileSync",
        args: "database-recovery\\.json",
        code: "EIO",
        times: 2,
        afterPrevious: true,
      },
    ]);
    start(launcher);
    await until(settledOn("1.0.0"));
    expect(boots()).toEqual(["2.0.0", "2.0.0", "1.0.0"]);
    expect(serviceLog().match(/could not read .*database-recovery\.json \(EIO/g)).toHaveLength(2);
    expect(inspect(MAIN)).toEqual({ version: 3, notes: AFTER_ROLLBACK });
    expect(inspect(LEDGER)).toEqual({ version: 2, notes: AFTER_ROLLBACK });
    expect([...failedCopies(MAIN), ...failedCopies(LEDGER)]).toHaveLength(2);
  }, 60_000);

  test("an earlier snapshot is not used when the first listing failed", async () => {
    await updatedHost({ main: 3, outcome: "ready" }, { main: 5, outcome: "crash" });
    mkdirSync(inData("backups"), { recursive: true });
    // Recent enough for the backend's own rotation to keep it.
    const recent = `pre-migration-v3-${new Date(Date.now() - 3_600_000).toISOString().replace(/[:.]/g, "-")}.sqlite`;
    copyFileSync(inData(MAIN), inData(`backups/${recent}`));
    const launcher = start(
      faultyLauncher([{ call: "readdirSync", args: "backups$", code: "EIO", times: 1 }]),
      { ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "60000" },
    );
    await until(() => typeof recovery()?.mark === "string");
    await stop(launcher);
    expect(snapshots()).toContain(recent);
    for (const entry of snapshots())
      if (entry !== recent) writeFileSync(inData(`backups/${entry}`), "damaged".repeat(500));
    start();
    await until(() => NOT_STARTED.test(serviceLog()));
    expect(serviceLog()).toContain("could not be listed");
    expect(inspect(MAIN).version).toBe(5);
    expect(failedCopies(MAIN)).toEqual([]);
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
  return launcherWithFs(shim, "interruptible-launcher.mjs");
}

interface Interrupted {
  previous: Release;
  failing: Release;
  /** What 1.0.0 is once restored, when it differs. */
  restored?: Release;
  /** What the databases may be at any moment: a schema version, or null for no file. */
  main: (number | null)[];
  ledger: (number | null)[];
  /** Notes in the ledger after the restored release has started. */
  ledgerNotes: string[];
  /** Schema of each failed database that is kept. */
  keptMain: number[];
  keptLedger: number[];
}

const INTERRUPTED_BUDGET_MS = 180_000;

test.each<[string, Interrupted]>([
  [
    "a restore of both databases",
    {
      previous: { main: 3, ledger: 2, outcome: "ready" },
      failing: { main: 5, ledger: 4, outcome: "crash" },
      main: [3, 5],
      ledger: [2, 4],
      ledgerNotes: AFTER_ROLLBACK,
      keptMain: [5],
      keptLedger: [4],
    },
  ],
  [
    "putting back a missing database and setting a new one aside",
    {
      previous: { main: 3, outcome: "ready" },
      failing: { main: 5, ledger: 4, outcome: "delete-then-crash" },
      restored: { main: 3, ledger: 2, outcome: "ready" },
      main: [3, null],
      ledger: [4, null],
      ledgerNotes: BEFORE,
      keptMain: [],
      keptLedger: [4],
    },
  ],
])(
  "%s, interrupted at any step, is finished by the next start",
  async (_name, scenario) => {
    // A host whose update has used up its boots, so a start goes straight to the
    // rollback. Reused for every interruption point.
    await updatedHost(scenario.previous, scenario.failing, INTERRUPTED_BUDGET_MS);
    await useUpBoots();
    expect(currentVersion()).toBe("2.0.0");
    if (scenario.restored) release("1.0.0", scenario.restored);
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
      for (const entry of readdirSync(dataDirectory())) {
        if (
          /^(orkestrator|change-tracking)\.sqlite|^(boots|steps|backend-instance\.json)$/.test(
            entry,
          )
        )
          rmSync(inData(entry), { force: true });
      }
      for (const file of saved) {
        rmSync(inData(file), { force: true });
        copyFileSync(inData(`saved/${file}`), inData(file));
        utimesSync(inData(file), times.get(file)!.atime, times.get(file)!.mtime);
      }
      rmSync(path.join(root(), "backend-served.json"), { force: true });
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
        // Never partial, and never missing unless it was before.
        const version = (file: string) => (existsSync(inData(file)) ? inspect(file).version : null);
        expect(scenario.main, context).toContain(version(MAIN));
        expect(scenario.ledger, context).toContain(version(LEDGER));
        const launcher = start();
        await until(settledOn("1.0.0"));
        await stop(launcher);
      }
      const context = `after step ${stopAt}`;
      expect(boots(), context).toEqual(["1.0.0"]);
      expect(inspect(MAIN), context).toEqual({ version: 3, notes: AFTER_ROLLBACK });
      expect(inspect(LEDGER), context).toEqual({ version: 2, notes: scenario.ledgerNotes });
      const keptSchemas = (file: string) => failedCopies(file).map((name) => inspect(name).version);
      expect(keptSchemas(MAIN), context).toEqual(scenario.keptMain);
      expect(keptSchemas(LEDGER), context).toEqual(scenario.keptLedger);
      expect(existsSync(inData(`${MAIN}.restoring`)), context).toBe(false);
      if (survived) break;
    }
    expect(sawPartialCopy).toBe(true);
    // Both databases, the release link, the state and the decision itself.
    expect(stopAt).toBeGreaterThan(20);
  },
  INTERRUPTED_BUDGET_MS,
);
