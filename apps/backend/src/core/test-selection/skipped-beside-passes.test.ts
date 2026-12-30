/**
 * A command that failed although its report shows no failure, while one of its
 * files skipped itself. A runner that refuses such a file looks the same as a
 * crash, so the file runs alone before the passes beside it count.
 */
import { describe, expect, test } from "bun:test";
import {
  isChangeTestState,
  newChangeTestState,
  openChangeTests,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import type { ReviewValidationResult } from "@orkestrator/protocol/review-workflow";
import { testGapSection } from "@orkestrator/protocol/test-gaps";
import { testResults } from "@orkestrator/protocol/test-results";
import { checkTestList } from "./checker.js";
import { recordTestGaps } from "./gaps.js";
import { runnableItems } from "./planner.js";
import { MAX_TEST_RUN_ATTEMPTS, requeueUnfinished } from "./settle.js";
import { summarizeTestResults } from "./summary.js";
import {
  A,
  B,
  entry,
  handed,
  list,
  report,
  runAll,
  scanOf,
} from "./test-selection-test-support.js";

const PASSES = ["src/a.test.ts", "src/b.test.ts"];
const SKIPS = "src/live.test.ts";
const FILES = [...PASSES, SKIPS];
type Status = "passed" | "failed" | "skipped";

/** A list of the three files, and a runner that says how each command ends. */
function change(files = FILES) {
  const scan = scanOf({}, files);
  const { state } = checkTestList({
    state: handed(list(files, { checks: [] }), "build", newChangeTestState("required")),
    scan,
  });
  /** The files each command of each run held. */
  const ran: string[][][] = [];
  const run = (
    exitCode: (held: string[]) => number | null,
    statuses: Record<string, Status> = {},
    overrides: Parameters<typeof report>[1] = {},
  ) => {
    const commands: string[][] = [];
    ran.push(commands);
    const held = (command: string) => files.filter((file) => command.includes(file));
    const done = runAll(
      state,
      scan,
      (command) => {
        const names = held(command);
        commands.push(names);
        const code = exitCode(names);
        const counts = names.map((file) => statusOf(file, statuses));
        const count = (status: Status) => counts.filter((one) => one === status).length;
        return {
          exitCode: code,
          status: code === 0 ? "passed" : "failed",
          testSummary: {
            passed: count("passed"),
            failed: count("failed"),
            skipped: count("skipped"),
            source: "junit",
            files: names.map((file, index) => [
              file,
              Number(counts[index] === "passed"),
              Number(counts[index] === "failed"),
              Number(counts[index] === "skipped"),
            ]),
          },
        } satisfies Partial<ReviewValidationResult>;
      },
      (command) =>
        report(
          Object.fromEntries(held(command).map((file) => [file, statusOf(file, statuses)])),
          overrides,
        ),
    );
    requeueUnfinished(state);
    expect(isChangeTestState(state)).toBe(true);
    return done;
  };
  return { state, run, ran, scan };
}

const statusOf = (file: string, statuses: Record<string, Status>): Status =>
  statuses[file] ?? (file === SKIPS ? "skipped" : "passed");
const statuses = (state: ChangeTestState) => state.items.map((item) => item.status);
/** Exits 1 for a command with a file that skipped itself, as a strict runner does. */
const refusesSkips = (held: string[]) => (held.includes(SKIPS) ? 1 : 0);

describe("a file that skipped itself beside files that passed", () => {
  test("runs alone once, and its refusal keeps the passes without another run", () => {
    const { state, run, ran } = change();
    const first = run(refusesSkips);
    // Nothing counts as passed on a guess.
    expect(statuses(state)).toEqual(["unfinished", "unfinished", "pending"]);
    expect(runnableItems(state).map((item) => item.target)).toEqual([SKIPS]);

    const second = run(refusesSkips);
    expect(ran).toEqual([[FILES], [[SKIPS]]]);
    expect(statuses(state)).toEqual(["passed", "passed", "skipped"]);
    expect(runnableItems(state)).toEqual([]);
    for (const file of PASSES) {
      expect(entry(state, file)).toMatchObject({ runId: first.id, attempts: 1, headRef: A });
      expect(entry(state, file).rerunReason).toBeUndefined();
    }

    // The skipped file is still named as not tested, once, and nothing else is.
    recordTestGaps(state);
    expect(openChangeTests(state)).toEqual([]);
    const summary = summarizeTestResults(state);
    expect(summary).toMatchObject({ outcome: "passed-with-gaps", didNotFinish: [], failed: [] });
    expect(summary.gaps).toEqual([
      `${SKIPS}: Every test in this file skipped itself. Nothing in it was tested.`,
    ]);
    const section = testGapSection(state);
    expect(section.split(SKIPS)).toHaveLength(2);
    for (const file of PASSES) expect(section).not.toContain(file);
    expect(testResults(state, [first, second]).tests).toMatchObject({
      kind: "counted",
      passed: 2,
      failed: 0,
      skipped: 1,
    });
  });

  test("a runner that accepts the skip explains nothing, so the others run again", () => {
    const { state, run, ran } = change();
    // Something beside the skip makes the command fail, and no test names it.
    const crashes = (held: string[]) => (held.includes(PASSES[1]!) ? 1 : 0);
    run(crashes);
    run(crashes);
    expect(statuses(state)).toEqual(["pending", "pending", "skipped"]);
    run(crashes);
    expect(ran).toEqual([[FILES], [[SKIPS]], [PASSES]]);
    expect(statuses(state)).toEqual(["failed", "failed", "skipped"]);
    expect(entry(state, PASSES[0]!).detail).toContain("without naming a failing test");
  });

  test("another exit code than the skip alone gives is a failure of its own", () => {
    const { state, run } = change();
    run(() => 5);
    run(() => 1);
    expect(statuses(state)).toEqual(["pending", "pending", "skipped"]);
  });

  test("a command that runs the other files as well proves nothing about the skip", () => {
    const { state, run } = change();
    run(refusesSkips);
    run(refusesSkips, {}, { tests: report({ [PASSES[0]!]: "passed", [SKIPS]: "skipped" }).tests });
    expect(statuses(state)).toEqual(["pending", "pending", "skipped"]);
  });

  test("a file that did not load answers for the failure", () => {
    const { state, run } = change();
    const reported = report({ [PASSES[0]!]: "passed", [SKIPS]: "skipped" });
    run(() => 1, {}, { tests: reported.tests });
    expect(statuses(state)).toEqual(["passed", "failed", "skipped"]);
    expect(runnableItems(state)).toEqual([]);
  });

  test("an error outside every test is no skip, and the skipped file stays one", () => {
    const { state, run } = change();
    const outside = report({ "unhandled errors": "failed" });
    const reported = report({
      [PASSES[0]!]: "passed",
      [PASSES[1]!]: "passed",
      [SKIPS]: "skipped",
    });
    run(
      () => 1,
      {},
      {
        tests: [...reported.tests, ...outside.tests],
        verdicts: outside.verdicts!,
        summary: { passed: 2, failed: 1, skipped: 1, source: "junit" },
      },
    );
    expect(statuses(state)).toEqual(["failed", "failed", "skipped"]);
  });

  test("a report that is not the whole account keeps no pass", () => {
    const cut = { passed: 2, failed: 0, skipped: 1, source: "junit" as const };
    for (const overrides of [
      { summary: { ...cut, partial: true } },
      { summary: { ...cut, lowerBound: true } },
      { omitted: 1 },
      { summary: { ...cut, source: "output" as const } },
    ]) {
      const { state, run } = change();
      run(() => 1, {}, overrides);
      for (const file of PASSES) expect(entry(state, file).status).not.toBe("passed");
      expect(entry(state, SKIPS).skipCheck).toBeUndefined();
    }
  });

  test("a file that no longer skips itself decides nothing for the others", () => {
    const { state, run } = change();
    run(refusesSkips);
    run(() => 1, { [SKIPS]: "failed" });
    expect(statuses(state)).toEqual(["pending", "pending", "failed"]);
    expect(entry(state, SKIPS).skipCheck).toBeUndefined();
  });

  test("the last try still settles the passes, and leaves them open when it cannot", () => {
    for (const [alone, expected] of [
      [1, "passed"],
      [0, "unfinished"],
    ] as const) {
      const { state, run } = change();
      state.attempts = MAX_TEST_RUN_ATTEMPTS - 1;
      run(() => 1);
      run(() => alone);
      expect(statuses(state)).toEqual([expected, expected, "skipped"]);
    }
  });

  test("after a repair it runs apart from the start, so one run settles all", () => {
    const { state, run } = change();
    run(refusesSkips);
    run(refusesSkips);
    const scan = scanOf(
      {
        head: B,
        since: [
          {
            headRef: A,
            ancestor: true,
            changedFiles: ["src/app.ts"],
            globalChanges: [],
            affected: PASSES.map((file) => ({ file, via: "src/app.ts", reason: "imports" })),
          },
        ],
      },
      FILES,
    );
    const next = checkTestList({ state, scan }).state;
    const commands: string[] = [];
    runAll(
      next,
      scan,
      (command) => {
        commands.push(command);
        return command.includes(SKIPS) ? { status: "failed", exitCode: 1 } : {};
      },
      (command) =>
        command.includes(SKIPS)
          ? report({ [SKIPS]: "skipped" })
          : report({ [PASSES[0]!]: "passed", [PASSES[1]!]: "passed" }),
    );
    expect(commands).toHaveLength(2);
    expect(requeueUnfinished(next)).toBe(0);
    expect(statuses(next)).toEqual(["passed", "passed", "skipped"]);
  });

  test("a new commit before the check ends it: the passes were for the old one", () => {
    const { state, run } = change();
    run(refusesSkips);
    const next = checkTestList({ state, scan: scanOf({ head: B }, FILES) }).state;
    expect(statuses(next)).toEqual(["pending", "pending", "pending"]);
    expect(runnableItems(next)).toHaveLength(3);
  });
});
