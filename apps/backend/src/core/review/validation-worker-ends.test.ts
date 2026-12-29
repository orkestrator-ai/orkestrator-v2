/** Ends of a validation command that look the same from outside. */
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { reviewValidationRunOptions } from "../../../../../tests/playwright-review-validation.js";
import {
  oldRunnerLeftOut,
  processStartedAt,
  reportsFailedGroup,
  stoppedAtItsLimit,
  workerIdentity,
  workerIsGone,
} from "./validation-worker-ends.js";

const runtimeRequire = createRequire(import.meta.url);

const MINUTE = 60_000;
const end = { exitCode: 130, stopped: false, elapsedMs: 0, timeoutMs: 20 * MINUTE };

test.each([1_000, 10_000, MINUTE, 5 * MINUTE, 20 * MINUTE, 720 * MINUTE])(
  "a browser suite's own stop before a limit of %d ms counts as reaching it",
  (timeoutMs) => {
    // Its configuration loads a moment after the command started.
    for (const loadedAfterMs of [0, timeoutMs / 10]) {
      const { globalTimeout } = reviewValidationRunOptions(
        "line",
        {
          ORKESTRATOR_REVIEW_VALIDATION: "1",
          ORKESTRATOR_VALIDATION_DEADLINE_MS: String(timeoutMs),
        },
        loadedAfterMs,
      );
      const elapsedMs = loadedAfterMs + globalTimeout!;
      expect(stoppedAtItsLimit({ ...end, elapsedMs, timeoutMs })).toBe(true);
    }
  },
);

const RULE = "=".repeat(72);
const banner = (status: string, name: string) => `${RULE}\n${status}  ${name}  (3m 0s)\n${RULE}\n`;
const FULL = "Test capacity queue is full; validation is unavailable";

test("an older runner's report says whether it gave up, met a full queue or could not open it", () => {
  const left = { exitCode: 75, state: "incomplete" };
  const report = (message: string) => `${banner("INCOMPLETE", "root tests")}${message}\n`;
  expect(
    oldRunnerLeftOut({ ...left, output: report("Host capacity wait expired; tests did not run") }),
  ).toBe("expired");
  expect(oldRunnerLeftOut({ ...left, output: report(FULL) })).toBe("full");
  const unopened = { exitCode: 75, state: undefined };
  expect(
    oldRunnerLeftOut({ ...unopened, output: "INCOMPLETE: Test capacity queue is busy; retry\n" }),
  ).toBe("busy");
  // Test output that holds the words, another exit code and another problem do not.
  for (const other of [
    { ...left, output: `expected "${FULL}"\n${FULL}` },
    { ...left, output: report(`(fail) fills the queue\n${FULL}`) },
    { ...left, exitCode: 1, output: report(FULL) },
    { ...left, state: "completed", output: report(FULL) },
    { ...unopened, output: "INCOMPLETE: no space left on device" },
  ]) {
    expect(oldRunnerLeftOut(other)).toBeUndefined();
  }
});

test("a failed group is recognised by its banner or its own line, not by a test's words", () => {
  expect(reportsFailedGroup(banner("FAIL", "unit tests"))).toBe(true);
  expect(reportsFailedGroup("FAIL unit tests finished (1/2, 3.0s)\n")).toBe(true);
  expect(reportsFailedGroup(banner("INCOMPLETE", "unit tests"))).toBe(false);
  expect(reportsFailedGroup("FAIL src/app.test.ts\n(fail) works")).toBe(false);
});

test("a worker keeps its identity when the system's time zone changes", () => {
  // A small container image may come without it.
  if (spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)]).status !== 0) return;
  const before = process.env.TZ;
  try {
    const seen = ["UTC", "ABC-5:45", "XYZ8"].map((zone) => {
      process.env.TZ = zone;
      return [
        workerIdentity(runtimeRequire, process.pid, "darwin"),
        processStartedAt(runtimeRequire, process.pid, "darwin"),
      ];
    });
    expect(seen[0]![0]).toBeString();
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("a process's start is read on this system", () => {
  const startedAt = processStartedAt(runtimeRequire, process.pid);
  if (startedAt === null) return;
  expect(Math.abs(Date.now() - process.uptime() * 1_000 - startedAt)).toBeLessThan(5_000);
});

test("a worker is gone only when that is certain", () => {
  const look = { alive: () => true, identity: () => null, startedAt: () => null };
  const silent = (ms: number) => ({ pid: 1, heartbeat: Date.now() - ms });
  const dead = { ...look, alive: () => false };
  expect(workerIsGone(silent(MINUTE), dead)).toBe(true);
  // Its commands' watchdog needs a moment as well.
  expect(workerIsGone(silent(1_000), dead)).toBe(false);
  expect(workerIsGone(silent(MINUTE), look)).toBe(false);
  // Another process has its id: by its identity, or without one by its start.
  const named = { ...silent(MINUTE), identity: "then" };
  expect(workerIsGone(named, { ...look, identity: () => "now" })).toBe(true);
  expect(workerIsGone(named, { ...look, identity: () => "then" })).toBe(false);
  const since = (ms: number) => ({ ...look, startedAt: () => Date.now() - ms });
  expect(workerIsGone(silent(MINUTE), since(30_000))).toBe(true);
  expect(workerIsGone(silent(MINUTE), since(2 * MINUTE))).toBe(false);
  // It never wrote a state of its own.
  expect(workerIsGone({ heartbeat: Date.now() - MINUTE }, look)).toBe(true);
  expect(workerIsGone({ heartbeat: Date.now() - 10_000 }, look)).toBe(false);
});

test("an interrupt long before the limit, a stop from outside and any other end do not", () => {
  expect(stoppedAtItsLimit({ ...end, elapsedMs: 19 * MINUTE - 1 })).toBe(false);
  const late = { ...end, elapsedMs: 19.5 * MINUTE };
  expect(stoppedAtItsLimit(late)).toBe(true);
  expect(stoppedAtItsLimit({ ...late, stopped: true })).toBe(false);
  for (const exitCode of [0, 1, 75, null]) {
    expect(stoppedAtItsLimit({ ...late, exitCode })).toBe(false);
  }
});
