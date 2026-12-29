/** Tests the machine had no room for, and commands that are too long for their limit. */
import { describe, expect, test } from "bun:test";
import {
  handOverTests,
  isChangeTestState,
  newChangeTestState,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { HOST_TEST_QUEUE_BROKEN } from "@orkestrator/protocol/node/host-test-scheduler";
import {
  newReviewValidationRun,
  type ReviewValidationResult,
} from "@orkestrator/protocol/review-workflow";
import {
  CAPACITY_RETRY_MS,
  capacityRetryDue,
  clearCapacityStop,
  hoursText,
  isPaused,
  MAX_CAPACITY_WAIT_MS,
  MAX_UNSTARTED_RUNS,
  pauseUnstarted,
  stopForCapacity,
} from "./capacity.js";
import { checkTestList } from "./checker.js";
import { MAX_TIME_LIMIT_MINUTES, parseChangeTestConfig } from "./config.js";
import { recordTestGaps, recordWaitingTestsAsGaps } from "./gaps.js";
import { planTestRun } from "./planner.js";
import type { ChangeTestScan } from "./scanner.js";
import {
  LOST_WORKER,
  markRunStarted,
  requeueForRetry,
  requeueUnfinished,
  settleTestRun,
} from "./settle.js";
import { unsettledReason } from "./summary.js";
import { B, entry, handed, list, report, runAll, scanOf } from "./test-selection-test-support.js";

const HOUR = 60 * 60_000;
const NOW = Date.parse("2026-12-26T10:00:00.000Z");
const FILE = "src/app.test.ts";

const noRoom = (waitedMs: number): Partial<ReviewValidationResult> => ({
  status: "incomplete",
  exitCode: null,
  startedAt: undefined,
  durationMs: 0,
  capacityWaitMs: waitedMs,
  limitation: "Host capacity wait expired; command did not run",
});

function checked(files = [FILE], scan?: ChangeTestScan): { state: ChangeTestState } {
  const state = handOverTests(newChangeTestState("required"), "build", list(files, { checks: [] }));
  return checkTestList({ state, scan: scan ?? scanOf({}, files) });
}

describe("a test the machine had no room for", () => {
  test("stays queued, uses up no try and is no gap, however often it waits", () => {
    const { state } = checked();
    const scan = scanOf({}, [FILE]);
    for (let round = 1; round <= 5; round += 1) {
      runAll(state, scan, () => noRoom(HOUR));
      expect(entry(state, FILE)).toMatchObject({
        status: "pending",
        attempts: 0,
        capacityWaitMs: round * HOUR,
      });
      requeueUnfinished(state);
      expect(stopForCapacity(state, NOW)).toBe(false);
    }
    expect(state.attempts).toBe(0);
    recordTestGaps(state, true);
    expect(entry(state, FILE).gap).toBeUndefined();
    expect(unsettledReason(state)).toBeDefined();
    expect(isChangeTestState(JSON.parse(JSON.stringify(state)))).toBe(true);
    // The wait is over once it ran.
    runAll(state, scan);
    expect(entry(state, FILE)).toMatchObject({ status: "passed" });
    expect(entry(state, FILE).capacityWaitMs).toBeUndefined();
  });

  test("ends the step as not completed at the overall limit, and is due again by itself", () => {
    const { state } = checked();
    runAll(state, scanOf({}, [FILE]), () => noRoom(MAX_CAPACITY_WAIT_MS));
    expect(stopForCapacity(state, NOW)).toBe(true);
    expect(state.capacityStop!.reason).toContain(
      "had no room for one test this change needs within 12 hours, so the change is not tested",
    );
    expect(entry(state, FILE)).toMatchObject({ status: "pending" });
    expect(isChangeTestState(JSON.parse(JSON.stringify(state)))).toBe(true);
    expect(capacityRetryDue(state, NOW + CAPACITY_RETRY_MS - 1)).toBe(false);
    expect(capacityRetryDue(state, NOW + CAPACITY_RETRY_MS)).toBe(true);
    clearCapacityStop(state);
    expect(state.capacityStop).toBeUndefined();
    expect(entry(state, FILE).capacityWaitMs).toBeUndefined();
    expect(capacityRetryDue(state, NOW + HOUR)).toBe(false);
  });

  test("a test left to a wider command without room waits like that command", () => {
    const { state } = checked();
    const planned = planTestRun({
      state,
      scan: scanOf({}, [FILE]),
      config: parseChangeTestConfig({ rules: null, scheduler: null }),
      listDirectory: "lists",
    })!;
    const run = newReviewValidationRun("run-1", planned.plan);
    markRunStarted(state, run, planned.itemsByCommand);
    const [own] = run.results;
    run.status = "completed";
    run.results = [
      {
        ...own!,
        status: "incomplete",
        limitation: "Covering validation wide did not pass; command did not run",
      },
      { ...own!, ...noRoom(2 * HOUR), id: "wide" },
    ];
    settleTestRun(state, run, new Map());
    expect(entry(state, FILE)).toMatchObject({ status: "pending", capacityWaitMs: 2 * HOUR });
  });

  test("any other missing result keeps its meaning", () => {
    const { state } = checked();
    const scan = scanOf({}, [FILE]);
    for (let round = 0; round < 3; round += 1) {
      runAll(state, scan, () => ({
        status: "incomplete",
        exitCode: null,
        limitation: "Validation output limit exceeded",
      }));
      requeueUnfinished(state);
    }
    expect(entry(state, FILE)).toMatchObject({ status: "unfinished", attempts: 3 });
    expect(entry(state, FILE).capacityWaitMs).toBeUndefined();
    recordTestGaps(state, true);
    expect(entry(state, FILE).gap).toBeDefined();
  });

  test("is reported as a gap once its pull request is merged already", () => {
    const { state } = checked();
    runAll(state, scanOf({}, [FILE]), () => noRoom(HOUR));
    recordWaitingTestsAsGaps(state);
    expect(entry(state, FILE).gap).toBeDefined();
  });

  test("names a length of time in words", () => {
    expect([60_000, 45 * 60_000, HOUR, 12 * HOUR, 2 * HOUR + 60_000].map(hoursText)).toEqual([
      "1 minute",
      "45 minutes",
      "1 hour",
      "12 hours",
      "2 hours 1 minute",
    ]);
  });
});

test("a broken test queue is no try either, and says what is wrong once the step ends", () => {
  const { state } = checked();
  const broken = `${HOST_TEST_QUEUE_BROKEN} 10 minutes, so this did not run; another process keeps it locked`;
  for (let count = 0; count < MAX_UNSTARTED_RUNS; count += 1) {
    expect(stopForCapacity(state, NOW)).toBe(false);
    runAll(state, scanOf({}, [FILE]), () => ({ ...noRoom(0), limitation: broken }));
    requeueUnfinished(state);
  }
  expect(entry(state, FILE)).toMatchObject({ status: "pending", attempts: 0 });
  expect(stopForCapacity(state, NOW)).toBe(true);
  expect(state.capacityStop!.reason).toEndWith(`The last run: ${broken}.`);
  expect(state.capacityStop!.cause).toBe("queue-broken");
});

describe("a command that never started", () => {
  test.each([
    "The validation worker did not start, so this command never ran",
    "Git status could not be read",
    "An error nobody has seen yet",
  ])("stays queued without a gap, then ends the step as not completed: %s", (limitation) => {
    const { state } = checked();
    const scan = scanOf({}, [FILE]);
    const never = { ...noRoom(0), capacityWaitMs: undefined, limitation };
    for (let runs = 1; runs <= MAX_UNSTARTED_RUNS; runs += 1) {
      expect(stopForCapacity(state, NOW)).toBe(false);
      runAll(state, scan, () => never);
      requeueUnfinished(state);
      expect(entry(state, FILE)).toMatchObject({
        status: "pending",
        attempts: 0,
        unstarted: { runs, reason: `${limitation}.`, cause: "not-started" },
      });
    }
    recordTestGaps(state, true);
    expect(entry(state, FILE).gap).toBeUndefined();
    expect(stopForCapacity(state, NOW)).toBe(true);
    expect(state.capacityStop!.cause).toBe("not-started");
    expect(isChangeTestState(JSON.parse(JSON.stringify(state)))).toBe(true);
  });

  test.each([
    "Stopped by the user before it started; validation is incomplete",
    "Validation working directory does not exist in the workspace",
  ])("is judged as before when it was not to run: %s", (limitation) => {
    const { state } = checked();
    runAll(state, scanOf({}, [FILE]), () => ({ ...noRoom(0), limitation }));
    expect(entry(state, FILE)).toMatchObject({ status: "unfinished", attempts: 1 });
  });

  test("shares the fate of the wider command it was left to", () => {
    const { state } = checked();
    const planned = planTestRun({
      state,
      scan: scanOf({}, [FILE]),
      config: parseChangeTestConfig({ rules: null, scheduler: null }),
      listDirectory: "lists",
    })!;
    const run = newReviewValidationRun("run-1", planned.plan);
    markRunStarted(state, run, planned.itemsByCommand);
    const [own] = run.results;
    run.status = "completed";
    run.results = [
      { ...own!, status: "incomplete", limitation: "Covering validation wide did not pass" },
      { ...own!, ...noRoom(0), id: "wide", limitation: "Git status could not be read" },
    ];
    settleTestRun(state, run, new Map());
    expect(entry(state, FILE)).toMatchObject({
      status: "pending",
      unstarted: { runs: 1, reason: "Git status could not be read." },
    });
  });

  test.each([
    ["Test capacity queue is full; validation is unavailable", "no-room"],
    ["Test capacity queue is busy; command did not run", "queue-broken"],
  ] as const)(
    "a refused place in the queue counts and keeps its real wait: %s",
    (limitation, cause) => {
      const { state } = checked();
      const scan = scanOf({}, [FILE]);
      runAll(state, scan, () => ({ ...noRoom(2_000), limitation }));
      expect(entry(state, FILE)).toMatchObject({
        status: "pending",
        attempts: 0,
        capacityWaitMs: 2_000,
        unstarted: { runs: 1, cause },
      });
      runAll(state, scan, () => ({ ...noRoom(3_000), limitation }));
      expect(entry(state, FILE)).toMatchObject({ capacityWaitMs: 5_000, unstarted: { runs: 2 } });
      runAll(state, scan);
      expect(entry(state, FILE)).toMatchObject({ status: "passed" });
      expect(entry(state, FILE).unstarted).toBeUndefined();
    },
  );

  test("pauses longer after each run, but not after a lost worker", () => {
    const { state } = checked();
    const scan = scanOf({}, [FILE]);
    const pauses: Array<number | undefined> = [];
    for (let runs = 1; runs < MAX_UNSTARTED_RUNS; runs += 1) {
      runAll(state, scan, () => ({ ...noRoom(0), limitation: "Git status could not be read" }));
      pauseUnstarted(state, NOW);
      pauses.push(state.startAfter ? Date.parse(state.startAfter) - NOW : undefined);
    }
    expect(pauses).toEqual([undefined, 30_000, 60_000, 120_000]);
    expect(isPaused(state, NOW + 119_999)).toBe(true);
    expect(isPaused(state, NOW + 120_000)).toBe(false);
    // The clock was set back: nobody waits for hours.
    expect(isPaused(state, NOW - HOUR)).toBe(false);
    entry(state, FILE).unstarted!.cause = "runner-lost";
    pauseUnstarted(state, NOW);
    expect(state.startAfter).toBeUndefined();
  });
});

describe("a command whose group failed while others had no room", () => {
  const OTHER = "src/other.test.ts";
  const missed: Partial<ReviewValidationResult> = {
    status: "failed",
    exitCode: 1,
    capacityWaitMs: HOUR,
    limitation:
      "One or more groups did not run, because the machine had no room for them, and another one failed; inspect captured output",
  };

  test("records the failure and keeps the file that never ran queued", () => {
    const { state } = checked([FILE, OTHER]);
    runAll(
      state,
      scanOf({}, [FILE, OTHER]),
      () => missed,
      () => report({ [FILE]: "failed" }),
    );
    requeueUnfinished(state);
    expect(entry(state, FILE)).toMatchObject({ status: "failed", verdict: "related" });
    expect(entry(state, OTHER)).toMatchObject({
      status: "pending",
      attempts: 0,
      capacityWaitMs: HOUR,
    });
    recordTestGaps(state, true);
    expect(entry(state, OTHER).gap).toBeUndefined();
    expect(unsettledReason(state)).toBeDefined();
  });

  test("a suite stays failed itself, since the files it named are not all of it", () => {
    const SUITE = "bun run all-tests";
    const { state } = checkTestList({
      state: handOverTests(
        newChangeTestState("required"),
        "build",
        list([], { tests: [{ kind: "command", target: SUITE, reason: "All." }], checks: [] }),
      ),
      scan: scanOf(),
    });
    runAll(
      state,
      scanOf(),
      () => missed,
      () => {
        const found = report({ [FILE]: "failed" });
        found.verdicts = found.verdicts!.map((one) => ({ ...one, verdict: "unrelated" }));
        return found;
      },
    );
    const suite = entry(state, SUITE);
    expect(suite).toMatchObject({ status: "failed", verdict: "undetermined" });
    expect(suite.detail).toContain("One or more groups did not run");
    expect(entry(state, FILE)).toBeUndefined();
  });
});

describe("a run whose worker is gone", () => {
  const lose = (
    state: ChangeTestState,
    scan: ChangeTestScan,
    left: Partial<ReviewValidationResult> = {},
  ) => {
    const planned = planTestRun({
      state,
      scan,
      config: parseChangeTestConfig(scan.config),
      listDirectory: "lists",
    })!;
    const run = newReviewValidationRun(`run-${state.runs.length + 1}`, planned.plan);
    markRunStarted(state, run, planned.itemsByCommand);
    run.status = "failed";
    run.error = LOST_WORKER;
    run.results = run.results.map((result) => ({ ...result, ...left }));
    settleTestRun(state, run, new Map());
    requeueUnfinished(state);
  };

  test("leaves what had not started in the queue without a used try", () => {
    const { state } = checked();
    lose(state, scanOf({}, [FILE]));
    expect(entry(state, FILE)).toMatchObject({ status: "pending", attempts: 0 });
  });

  // Only its heartbeat was late: it obeyed the cancel and wrote down the rest.
  const cancelled = (limitation: string, extra: Partial<ReviewValidationResult> = {}) => ({
    status: "incomplete" as const,
    limitation,
    ...extra,
  });
  const startedAt = new Date(NOW).toISOString();

  test.each([
    ["waiting for the machine", cancelled("Validation was cancelled while queued")],
    ["not looked at yet", cancelled("Validation was cancelled before this command started")],
    // Its runner was up, but every group still waited.
    ["a waiting runner", cancelled("Validation was cancelled", { startedAt, durationMs: 0 })],
  ])("costs no try when the worker was alive after all: %s", (_name, left) => {
    const { state } = checked();
    for (let count = 0; count < 2; count += 1) {
      lose(state, scanOf({}, [FILE]), left);
      expect(entry(state, FILE)).toMatchObject({ status: "pending", attempts: 0 });
      expect(entry(state, FILE).machineRetried).toBeUndefined();
    }
  });

  test("a command that was running when it was cancelled did use its try", () => {
    const { state } = checked();
    const left = cancelled("Validation was cancelled", { startedAt, durationMs: 4_000 });
    lose(state, scanOf({}, [FILE]), left);
    expect(entry(state, FILE)).toMatchObject({
      status: "pending",
      attempts: 1,
      machineRetried: true,
    });
  });

  test("one that ran a group and queued for its next one did use its try as well", () => {
    const { state } = checked();
    const left = { status: "queued" as const, startedAt, durationMs: 4_000, queuedMs: HOUR };
    lose(state, scanOf({}, [FILE]), left);
    expect(entry(state, FILE)).toMatchObject({ attempts: 1, machineRetried: true });
    lose(state, scanOf({}, [FILE]), left);
    expect(entry(state, FILE)).toMatchObject({ status: "unfinished", attempts: 2 });
  });

  test("ends the step as not completed when every worker is lost, and never as a gap", () => {
    const { state } = checked();
    const scan = scanOf({}, [FILE]);
    for (let runs = 1; runs <= MAX_UNSTARTED_RUNS; runs += 1) {
      expect(stopForCapacity(state, NOW)).toBe(false);
      lose(state, scan);
      expect(entry(state, FILE)).toMatchObject({
        status: "pending",
        attempts: 0,
        unstarted: { runs, reason: LOST_WORKER, cause: "runner-lost" },
      });
    }
    expect(state.attempts).toBe(0);
    expect(stopForCapacity(state, NOW)).toBe(true);
    expect(state.capacityStop!.reason).toStartWith(
      "In 5 runs in a row one test this change needs could not start, so the change is not tested. The tests are queued again by themselves.",
    );
    expect(isChangeTestState(JSON.parse(JSON.stringify(state)))).toBe(true);
    recordTestGaps(state, true);
    expect(entry(state, FILE).gap).toBeUndefined();
    // The next attempt counts afresh, and a worker that lives runs it.
    expect(capacityRetryDue(state, NOW + CAPACITY_RETRY_MS)).toBe(true);
    clearCapacityStop(state);
    expect(entry(state, FILE).unstarted).toBeUndefined();
    runAll(state, scan);
    expect(entry(state, FILE)).toMatchObject({ status: "passed" });
  });

  test("counts only runs in a row, and the hours they waited", () => {
    const { state } = checked();
    const scan = scanOf({}, [FILE]);
    for (let count = 1; count < MAX_UNSTARTED_RUNS; count += 1) {
      lose(state, scan, { status: "queued", capacityWaitMs: HOUR });
    }
    // This worker lived to say that the machine is full.
    runAll(state, scan, () => noRoom(HOUR));
    expect(entry(state, FILE).unstarted).toBeUndefined();
    lose(state, scan, { status: "queued", capacityWaitMs: HOUR });
    expect(entry(state, FILE).capacityWaitMs).toBe((MAX_UNSTARTED_RUNS + 1) * HOUR);
    expect(stopForCapacity(state, NOW)).toBe(false);
    lose(state, scan, { status: "queued", capacityWaitMs: MAX_CAPACITY_WAIT_MS });
    expect(stopForCapacity(state, NOW)).toBe(true);
    // The hours were spent without room, but this time the runner was lost.
    expect(state.capacityStop!.cause).toBe("runner-lost");
    expect(state.capacityStop!.reason).toStartWith("In 2 runs in a row one test");
  });

  test("a command that did start stays judged by its own tries", () => {
    const { state } = checked();
    const running = { status: "running" as const, startedAt, durationMs: 4_000 };
    lose(state, scanOf({}, [FILE]), running);
    lose(state, scanOf({}, [FILE]), running);
    expect(entry(state, FILE)).toMatchObject({ status: "unfinished", attempts: 2 });
  });
});

describe("a command that reaches its time limit", () => {
  const SUITE = "bun run long-suite";
  const suite = (scan = scanOf()) => {
    const state = handOverTests(
      newChangeTestState("required"),
      "build",
      list([], { tests: [{ kind: "command", target: SUITE, reason: "Covers it." }], checks: [] }),
    );
    return { scan, state: checkTestList({ state, scan }).state };
  };
  const timedOut = (silentMs = 1_000): Partial<ReviewValidationResult> => ({
    status: "incomplete",
    exitCode: null,
    limitation: "Validation command timed out",
    startedAt: new Date(NOW).toISOString(),
    durationMs: HOUR,
    executionUpdatedAt: new Date(NOW + HOUR).toISOString(),
    lastOutputAt: new Date(NOW + HOUR - silentMs).toISOString(),
    testsRun: 1_234,
  });

  test("runs once more unchanged and not a third time, and says how far it got", () => {
    const { state, scan } = suite();
    runAll(state, scan, () => timedOut());
    requeueUnfinished(state);
    expect(entry(state, SUITE).status).toBe("pending");
    runAll(state, scan, () => timedOut());
    requeueUnfinished(state);
    const item = entry(state, SUITE);
    expect(item).toMatchObject({ status: "unfinished", timedOut: { runs: 2 } });
    expect(item.detail).toMatch(/^Too long for its time limit of .*, 2 times at this commit\./);
    expect(item.detail).toContain("still making progress when it was stopped, after 1,234 tests");
    expect(item.detail).toContain("`timeLimits`");
    // Handing the same list over again at this commit does not bring it back.
    const again = checkTestList({
      state: handed(
        list([], { tests: [{ kind: "command", target: SUITE, reason: "Covers it." }] }),
        "fix",
        state,
      ),
      scan,
    }).state;
    expect(entry(again, SUITE).status).toBe("unfinished");
    // The person's own Retry does.
    expect(requeueForRetry(again)).toBe(1);
    expect(entry(again, SUITE).timedOut).toBeUndefined();
  });

  test("says when it was silent instead", () => {
    const { state, scan } = suite();
    runAll(state, scan, () => timedOut(20 * 60_000));
    expect(entry(state, SUITE).detail).toContain("It had printed nothing for 20 minutes");
  });

  test("runs again at another commit", () => {
    const { state, scan } = suite();
    for (let count = 0; count < 2; count += 1) {
      runAll(state, scan, () => timedOut());
      requeueUnfinished(state);
    }
    const next = checkTestList({
      state: handed(
        list([], { tests: [{ kind: "command", target: SUITE, reason: "Covers it." }] }),
        "fix",
        state,
      ),
      scan: scanOf({ head: B, changedFiles: [{ path: "bun.lock", deleted: false }] }),
    }).state;
    expect(entry(next, SUITE).status).toBe("pending");
  });

  test("has the limit the project sets for it", () => {
    const rules = (minutes: unknown) =>
      JSON.stringify({ version: 1, timeLimits: [{ command: SUITE, minutes }] });
    const planned = (minutes: number) => {
      const { state, scan } = suite(scanOf({ config: { rules: rules(minutes), scheduler: null } }));
      return planTestRun({
        state,
        scan,
        config: parseChangeTestConfig(scan.config),
        listDirectory: "lists",
      })!.plan.commands[0]!.timeoutMs;
    };
    expect(planned(240)).toBe(4 * HOUR);
    expect(planned(MAX_TIME_LIMIT_MINUTES)).toBe(12 * HOUR);
    for (const wrong of [0, 1.5, "90", MAX_TIME_LIMIT_MINUTES + 1]) {
      const { problem, timeLimits } = parseChangeTestConfig({
        rules: rules(wrong),
        scheduler: null,
      });
      expect(problem).toContain("timeLimits[0].minutes must be a whole number from 1 to 720");
      expect(timeLimits).toEqual([]);
    }
  });
});
