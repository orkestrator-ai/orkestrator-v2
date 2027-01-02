import { describe, expect, test } from "bun:test";
import type { PipelineValidationSummary } from "./build-pipeline-validation-summary.js";
import {
  newChangeTestState,
  splitSuiteDetail,
  type ChangeTestItem,
  type ChangeTestState,
} from "./change-tests.js";
import {
  countText,
  noTestsReason,
  passedWithoutTests,
  pullRequestResultRule,
  ranNoTests,
  ranWithoutTests,
  recordedTestRuns,
  testCommandCount,
  testCommandCountText,
  testDurationText,
  testResults,
  testResultsLine,
  testResultsText,
  testRunCount,
  type TestCommandResult,
} from "./test-results.js";

const command = (
  id: string,
  extra: Partial<PipelineValidationSummary["commands"][number]> = {},
): PipelineValidationSummary["commands"][number] => ({
  id,
  command: `run ${id}`,
  status: "passed",
  exitCode: 0,
  durationMs: 30_000,
  ...extra,
});

const counted = (
  passed: number,
  failed = 0,
  skipped = 0,
  files?: [string, number, number, number][],
) => ({
  testSummary: {
    passed,
    failed,
    skipped,
    source: "junit" as const,
    ...(files ? { files } : {}),
  },
});

const run = (
  runId: string,
  commands: PipelineValidationSummary["commands"],
): PipelineValidationSummary => ({
  runId,
  iteration: 0,
  status: "completed",
  headRef: "a".repeat(40),
  startedAt: "2026-12-25T10:00:00.000Z",
  commands,
});

let nextId = 0;
const item = (
  kind: ChangeTestItem["kind"],
  target: string,
  ref: [string, string] | undefined,
  extra: Partial<ChangeTestItem> = {},
): ChangeTestItem => ({
  id: `t${++nextId}`,
  kind,
  target,
  addedBy: "build",
  reason: "",
  status: "passed",
  ...(ref ? { runId: ref[0], commandId: ref[1] } : {}),
  ...extra,
});
const state = (items: ChangeTestItem[], extra: Partial<ChangeTestState> = {}): ChangeTestState => ({
  ...newChangeTestState(),
  status: "finished",
  items,
  ...extra,
});

describe("test results", () => {
  test("leads with the tests that ran, then suites, checks and time", () => {
    const results = testResults(
      state([
        item("command", "run tests", ["r1", "test-01"]),
        item("check", "lint", ["r1", "c1"]),
        item("check", "format", ["r1", "c2"]),
        item("check", "types", ["r1", "c3"]),
      ]),
      [
        run("r1", [
          command("test-01", counted(27)),
          command("c1", { durationMs: 20_000 }),
          command("c2", { durationMs: 20_000 }),
          command("c3", { durationMs: 20_000 }),
        ]),
      ],
    );
    expect(testResultsText(results)).toBe(
      "27 tests passed, 0 failed, 0 skipped. 1 suite and 3 checks passed. 90 seconds.",
    );
  });

  test("a file that ran again after a fix is counted once, with its last result", () => {
    const results = testResults(
      state([
        item("file", "src/a.test.ts", ["r1", "test-01"]),
        item("file", "src/b.test.ts", ["r2", "test-01"]),
      ]),
      [
        run("r1", [
          command("test-01", {
            status: "failed",
            ...counted(10, 1, 0, [
              ["src/b.test.ts", 3, 1, 0],
              ["src/a.test.ts", 7, 0, 0],
            ]),
          }),
        ]),
        run("r2", [command("test-01", counted(4, 0, 0, [["src/b.test.ts", 4, 0, 0]]))]),
      ],
    );
    expect(results.tests).toEqual({
      kind: "counted",
      passed: 11,
      failed: 0,
      skipped: 0,
      atLeast: false,
    });
  });

  test("a file that went on after a stop counts the tests of both runs", () => {
    const continued = {
      runs: 1,
      rest: 325,
      total: 752,
      kept: { passed: 425, skipped: 2 },
    };
    const entries = [
      item("file", "a.test.ts", ["run-2", "c1"], { continued }),
      item("file", "b.test.ts", ["run-1", "c1"]),
    ];
    const runs = [
      run("run-1", [
        command(
          "c1",
          counted(430, 0, 2, [
            ["a.test.ts", 425, 0, 2],
            ["b.test.ts", 5, 0, 0],
          ]),
        ),
      ]),
      run("run-2", [command("c1", counted(325, 0, 0, [["a.test.ts", 325, 0, 0]]))]),
    ];
    expect(testResults(state(entries), runs).tests).toEqual({
      kind: "counted",
      passed: 755,
      failed: 0,
      skipped: 2,
      atLeast: false,
    });
    // The entries of one package share a command, and its tests count once.
    const both = entries.map((one) => ({ ...one, runId: "run-2", continued }));
    expect(testResults(state(both), runs.slice(1)).tests).toMatchObject({
      passed: 750,
      skipped: 2,
    });
  });

  test("what a filter left out of a continued run is not counted as skipped", () => {
    // Vitest reports those tests so, and its own totals hold them.
    const continued = {
      runs: 1,
      rest: 325,
      total: 752,
      kept: { passed: 427, skipped: 0 },
      ran: { passed: 325, skipped: 0 },
    };
    const entries = [item("file", "a.test.ts", ["run-1", "c1"], { continued })];
    const first = run("run-1", [command("c1", counted(325, 0, 427, [["a.test.ts", 325, 0, 427]]))]);
    const all = { kind: "counted", passed: 752, failed: 0, skipped: 0, atLeast: false };
    expect(testResults(state(entries), [first]).tests).toEqual(all as never);
    // A suite that ran all of it later, with a report, takes its place.
    const suite = counted(752, 0, 0, [["a.test.ts", 752, 0, 0]]);
    const runs = [first, run("run-2", [command("c1", suite)])];
    const both = [...entries, item("command", "all", ["run-2", "c1"])];
    expect(testResults(state(both), runs).tests).toEqual(all as never);
  });

  test("a file at the root that ran again leaves its namesakes counted", () => {
    const results = testResults(
      state([
        item("file", "src/index.test.ts", ["r1", "test-01"]),
        item("file", "index.test.ts", ["r2", "test-01"]),
      ]),
      [
        run("r1", [
          command("test-01", {
            status: "failed",
            ...counted(6, 1, 0, [
              ["src/index.test.ts", 5, 0, 0],
              ["index.test.ts", 1, 1, 0],
            ]),
          }),
        ]),
        run("r2", [command("test-01", counted(2, 0, 0, [["index.test.ts", 2, 0, 0]]))]),
      ],
    );
    expect(results.tests).toMatchObject({ kind: "counted", passed: 7, failed: 0 });
  });

  test("gives no total when several reported paths could be the repeated file", () => {
    const results = testResults(
      state([
        item("command", "bun test", ["r1", "test-01"]),
        item("file", "packages/a/src/x.test.ts", ["r2", "test-01"]),
      ]),
      [
        run("r1", [
          command("test-01", {
            status: "failed",
            ...counted(3, 1, 0, [
              ["src/x.test.ts", 1, 1, 0],
              ["x.test.ts", 2, 0, 0],
            ]),
          }),
        ]),
        run("r2", [command("test-01", counted(2))]),
      ],
    );
    expect(results.tests).toEqual({ kind: "unknown", reason: "ran-again" });
  });

  test("a check that passed while tests wait does not say that no tests ran", () => {
    const results = testResults(
      state([
        item("check", "lint", ["r1", "c1"]),
        item("file", "a.test.ts", undefined, { status: "pending" }),
      ]),
      [run("r1", [command("c1")])],
    );
    expect(ranNoTests(results)).toBe(false);
    expect(testResultsText(results)).toStartWith("No test has a result yet. 1 check passed.");
  });

  test("a note about the list is not why a suite found no test", () => {
    const list = state([item("command", "make test", ["r1", "test-01"])], {
      notes: ["The list grew to include src/b.test.ts."],
    });
    expect(ranNoTests(testResults(list, [run("r1", [command("test-01", counted(0))])]))).toBe(true);
    expect(noTestsReason(list)).toBe(
      "The tests that were chosen ran, and their commands found no test.",
    );
  });

  test("a suite that ran again counts only its last run", () => {
    const results = testResults(state([item("command", "cargo test", ["r2", "test-01"])]), [
      run("r1", [command("test-01", { status: "failed", ...counted(45, 1) })]),
      run("r2", [command("test-01", counted(46))]),
    ]);
    expect(results.tests).toMatchObject({ passed: 46, failed: 0 });
  });

  test("gives no total when an earlier run does not say what the repeated file gave", () => {
    const results = testResults(
      state([
        item("command", "bun test", ["r1", "test-01"]),
        item("file", "src/b.test.ts", ["r2", "test-01"]),
      ]),
      [
        run("r1", [command("test-01", counted(10, 1))]),
        run("r2", [command("test-01", counted(4))]),
      ],
    );
    expect(results.tests).toEqual({ kind: "unknown", reason: "ran-again" });
    expect(testResultsText(results)).toStartWith("The number of tests is unknown");
  });

  test("unknown, none and zero are different answers", () => {
    const one = (extra: Partial<PipelineValidationSummary["commands"][number]>) =>
      testResults(state([item("command", "make test", ["r1", "test-01"])]), [
        run("r1", [command("test-01", extra)]),
      ]);
    expect(testResultsText(one({}))).toStartWith("The number of tests is unknown");
    expect(ranNoTests(one({}))).toBe(false);
    expect(testResultsText(one(counted(0)))).toStartWith("No tests ran.");
    expect(ranNoTests(one(counted(0)))).toBe(true);
    expect(testResultsText(one(counted(0, 0, 3)))).toStartWith(
      "0 tests passed, 0 failed, 3 skipped.",
    );
  });

  test("a command without a count makes the total a lower bound and says so", () => {
    const results = testResults(
      state([
        item("command", "cargo test", ["r1", "test-01"]),
        item("command", "make test", ["r1", "test-02"]),
      ]),
      [run("r1", [command("test-01", counted(5)), command("test-02")])],
    );
    expect(testResultsText(results)).toStartWith("At least 5 tests passed, 0 failed, 0 skipped.");
    expect(testResultsText(results)).toContain("1 command did not say how many tests ran.");
  });

  test("a record without its runs reads unknown", () => {
    const results = testResults(state([item("file", "a.test.ts", ["gone", "test-01"])]), []);
    expect(results.tests).toEqual({ kind: "unknown", reason: "not-recorded" });
    expect(results.missingRuns).toBe(true);
  });

  test("only checks is no test run, with the reason", () => {
    const list = state([item("check", "lint", ["r1", "c1"])], {
      submission: {
        tests: [],
        checks: ["lint"],
        testFilesCommand: null,
        fullSuiteCommand: null,
        notCovered: [],
        noTestsReason: "Only documentation changed.",
      },
    });
    const results = testResults(list, [run("r1", [command("c1")])]);
    expect(ranNoTests(results)).toBe(true);
    expect(testResultsText(results)).toStartWith("No tests ran. 1 check passed.");
    expect(noTestsReason(list)).toBe("Only documentation changed.");
  });

  test("a status this version does not know is named, not counted as passed", () => {
    const results = testResults(
      state([item("command", "cargo test", undefined, { status: "ran-no-tests" as never })]),
      [],
    );
    expect(results.suites.passed).toBe(0);
    expect(testResultsText(results)).toContain("1 ran no tests.");
  });

  test("a failure that is not the change's is named apart", () => {
    const results = testResults(
      state([
        item("command", "suite", ["r1", "test-01"], { status: "failed", verdict: "unrelated" }),
      ]),
      [run("r1", [command("test-01", { status: "failed", ...counted(3, 1) })])],
    );
    expect(testResultsText(results)).toContain("1 failed without this change too.");
  });

  test("nor is a check that fails on the target branch too", () => {
    const check = item("check", "lint", ["r1", "check-01"], {
      status: "failed",
      verdict: "unrelated",
      alreadyBroken: true,
    });
    const results = testResults(state([check]), [
      run("r1", [command("check-01", { status: "failed" })]),
    ]);
    expect(testResultsText(results)).toContain("1 failed without this change too.");
  });
});

describe("one command's count", () => {
  const result = (extra: Partial<TestCommandResult>): TestCommandResult => ({
    ...command("x"),
    ...extra,
  });
  test.each([
    [counted(2, 1, 0), "2 tests passed, 1 failed, 0 skipped"],
    [counted(0), "No tests ran"],
    [{}, "Number of tests unknown"],
    [{ testsRun: 12 }, "12 tests passed, 0 failed"],
    [{ testsRun: 12, status: "failed" as const }, "Number of tests unknown"],
    [{ status: "running" as const }, ""],
    [
      { testSummary: { ...counted(2).testSummary, lowerBound: true } },
      "At least 2 tests passed, 0 failed, 0 skipped",
    ],
  ])("%j", (extra, text) => {
    expect(testCommandCountText(result(extra))).toBe(text);
  });

  test("a partial summary of nothing is unknown, not none", () => {
    expect(
      testCommandCount(result({ testSummary: { ...counted(0).testSummary, partial: true } })).kind,
    ).toBe("unknown");
  });
});

test("the newest run replaces its own summary", () => {
  const newest = { id: "r1", plan: {}, results: [] } as never;
  expect(recordedTestRuns([run("r1", []), run("r0", [])], newest)).toHaveLength(2);
});

test.each([
  [400, "under 1 second"],
  [1_000, "1 second"],
  [90_000, "90 seconds"],
  [185_000, "3 minutes 5 seconds"],
  [3_900_000, "1 hour 5 minutes"],
])("%d ms", (ms, text) => {
  expect(testDurationText(ms)).toBe(text);
});

describe("one earlier run", () => {
  const list = state([item("check", "run lint", undefined)]);
  test.each([
    [
      "adds up its test commands and leaves its checks out",
      [command("a", counted(20, 2)), command("b", counted(6)), command("lint")],
      "26 tests passed, 2 failed, 0 skipped",
    ],
    [
      "gives a lower bound when one command gave no count",
      [command("a", counted(20)), command("b")],
      "At least 20 tests passed, 0 failed, 0 skipped",
    ],
    ["reads unknown without any count", [command("a")], "Number of tests unknown"],
    ["ran no tests when it ran only checks", [command("lint")], "No tests ran"],
  ] as const)("%s", (_name, commands, expected) => {
    expect(countText(testRunCount(run("r1", [...commands]), list))).toBe(expected);
  });
});

describe("results that are not a pass", () => {
  const gap = "It failed, and the cause is unclear.";

  test("a gap counts neither as passed nor as open", () => {
    const list = state([
      item("command", "suite", ["r1", "test-01"], { status: "failed", gap }),
      item("check", "lint", ["r1", "c1"], { status: "unfinished", gap }),
      item("check", "types", ["r1", "c2"]),
    ]);
    const results = testResults(list, [
      run("r1", [
        command("test-01", { status: "failed", ...counted(3, 1) }),
        command("c1", { status: "incomplete" }),
        command("c2"),
      ]),
    ]);
    expect(results).toMatchObject({
      gaps: 2,
      suites: { passed: 0, failed: 0 },
      checks: { passed: 1, failed: 0 },
      unfinished: 0,
    });
    expect(testResultsText(results)).toContain("2 without a pass need a look.");
    expect(pullRequestResultRule(list, results)).toContain("never count it as passed");
  });

  test("the tests of a part count, and its file does not count as passed", () => {
    const part = {
      tests: ["a"],
      sections: [],
      passed: { runId: "r1", commandId: "test-01", passed: 11, skipped: 1 },
    };
    const results = testResults(
      state([
        item("file", "src/big.test.ts", ["r1", "test-01"], { status: "unfinished", part }),
        item("file", "src/a.test.ts", ["r1", "test-02"]),
      ]),
      // The runner reports what its filter left out as skipped.
      [run("r1", [command("test-01", counted(11, 0, 739)), command("test-02", counted(4))])],
    );
    expect(results).toMatchObject({ parts: 1, unfinished: 0, gaps: 0 });
    expect(testResultsText(results)).toBe(
      "15 tests passed, 0 failed, 1 skipped. 1 test file ran only in part, which is no pass of the whole file. 60 seconds.",
    );
  });

  test("a part whose file runs again in a later suite is taken out with its own numbers", () => {
    const part = {
      tests: ["a"],
      sections: [],
      passed: { runId: "r1", commandId: "test-01", passed: 12, skipped: 0 },
    };
    const of = (...files: [string, number, number, number][]) =>
      testResults(
        state([
          item("file", "src/big.test.ts", ["r1", "test-01"], { status: "unfinished", part }),
          item("command", "run suite", ["r2", "test-01"]),
        ]),
        [
          run("r1", [command("test-01", counted(12, 0, 738, files))]),
          run("r2", [command("test-01", counted(747, 0, 3, [["src/big.test.ts", 747, 0, 3]]))]),
        ],
      ).tests;
    const again = { kind: "counted", passed: 747, failed: 0, skipped: 3, atLeast: false } as const;
    expect(of(["src/big.test.ts", 12, 0, 738])).toEqual(again);
    // A runner that lists a whole package, or none of its files by this name.
    expect(of(["src/big.test.ts", 12, 0, 700], ["src/other.test.ts", 0, 0, 38])).toEqual(again);
    expect(of(["src/lib.test.ts", 12, 0, 738])).toEqual(again);
  });

  test("a machine problem that is no gap yet is named, not only counted", () => {
    const results = testResults(
      state([
        item("command", "cargo test", ["r1", "test-01"], {
          status: "unfinished",
          machineProblem: "The tool `cargo` is missing on this machine.",
        }),
        item("file", "a.test.ts", undefined, { status: "unfinished" }),
      ]),
      [run("r1", [command("test-01", { status: "failed", exitCode: 127 })])],
    );
    const text = testResultsText(results);
    expect(text).toContain("1 stopped by a problem on this machine.");
    expect(text).toContain("1 without a result.");
    expect(ranNoTests(results)).toBe(false);
  });

  test("a suite that ran no tests is not a passed suite, whichever rules judged it", () => {
    const results = testResults(state([item("command", "suite", ["r1", "test-01"])]), [
      run("r1", [command("test-01", counted(0, 0, 4))]),
    ]);
    expect(results).toMatchObject({ emptySuites: 1, suites: { passed: 0 } });
    expect(testResultsText(results)).toContain("1 suite ran no tests.");
  });

  test("a gap of the list gives its own reason, which is not repeated", () => {
    const list = state([], { listGap: "No step named a test.", notes: ["A note."] });
    expect(noTestsReason(list)).toBeUndefined();
  });

  test("a suite whose failed file is still open is not counted as passed", () => {
    const suite = item("command", "suite", ["r1", "test-01"], { detail: splitSuiteDetail(1) });
    const runs = [run("r1", [command("test-01", { status: "failed", ...counted(3, 1) })])];
    const file = (status: ChangeTestItem["status"]) =>
      item("file", "a.test.ts", ["r1", "test-01"], { status });
    expect(testResults(state([suite, file("failed")]), runs).suites.passed).toBe(0);
    expect(testResults(state([suite, file("passed")]), runs).suites.passed).toBe(1);
  });

  test("the reason the list was checked with comes before every other", () => {
    const list = state([], { noTestsReason: "Only a rename.", notes: ["A note."] });
    expect(noTestsReason(list)).toBe("Only a rename.");
    expect(testResultsLine(list, testResults(list, []))).toBe(
      "No tests ran. Why no test ran: Only a rename.",
    );
  });

  test.each([
    ["counted none", { testsRun: 0 }, true],
    ["a zero summary", counted(0), true],
    ["every test skipped", counted(0, 0, 4), true],
    ["a failure", counted(0, 1), false],
    ["a pass", counted(1), false],
    ["no count", {}, undefined],
    [
      "nothing in the part that was read",
      { testSummary: { ...counted(0).testSummary, partial: true as const } },
      undefined,
    ],
    [
      "nothing in the part that was read, but the runner counted none",
      { testsRun: 0, testSummary: { ...counted(0).testSummary, partial: true as const } },
      true,
    ],
  ])("ran without tests: %s", (_name, extra, expected) => {
    expect(ranWithoutTests(command("x", extra))).toBe(expected as boolean);
    expect(passedWithoutTests(command("x", extra))).toBe(expected === true);
    expect(passedWithoutTests(command("x", { ...extra, status: "failed" }))).toBe(false);
  });
});
