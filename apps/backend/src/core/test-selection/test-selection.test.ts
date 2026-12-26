import { describe, expect, test } from "bun:test";
import {
  blockingChangeTestFailures,
  handOverTests,
  isChangeTestState,
  newChangeTestState,
  unsettledChangeTests,
  type ChangeTestState,
  type SubmittedTestList,
} from "@orkestrator/protocol/change-tests";
import {
  newReviewValidationRun,
  type ReviewValidationResult,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import {
  checkTestList,
  EMPTY_TEST_LIST_PROBLEM,
  NO_TEST_FILES_COMMAND_PROBLEM,
} from "./checker.js";
import { parseChangeTestConfig } from "./config.js";
import { MAX_INLINE_COMMAND_LENGTH, planTestRun } from "./planner.js";
import type { ChangeTestScan } from "./scanner.js";
import { markRunStarted, requeueUnfinished, settleTestRun } from "./settle.js";
import { relatedFailureReason, summarizeTestResults, unsettledReason } from "./summary.js";

const NO_RULES = { rules: null, scheduler: null };

const A = "a".repeat(40);
const B = "b".repeat(40);

function scanOf(overrides: Partial<ChangeTestScan> = {}, tests: string[] = []): ChangeTestScan {
  const direct = overrides.direct ?? [];
  return {
    head: A,
    mergeBase: "0".repeat(40),
    changedFiles: [{ path: "src/app.ts", deleted: false }],
    globalChanges: [],
    testFileCount: 100,
    browserTestCount: 0,
    bunProject: true,
    direct,
    untested: [],
    files: [...new Set([...tests, ...direct.map((use) => use.file)])].map((file) => ({
      file,
      package: ".",
      runner: "bun" as const,
    })),
    missing: [],
    directories: [],
    since: [],
    config: { rules: null, scheduler: null },
    incomplete: false,
    ...overrides,
  };
}

function list(files: string[], overrides: Partial<SubmittedTestList> = {}): SubmittedTestList {
  return {
    tests: files.map((target) => ({ kind: "file" as const, target, reason: "Covers it." })),
    checks: ["lint"],
    testFilesCommand: null,
    fullSuiteCommand: "all",
    notCovered: [],
    noTestsReason: null,
    ...overrides,
  };
}

const handed = (
  submitted: SubmittedTestList,
  by: "build" | "fix" = "build",
  state?: ChangeTestState,
) => handOverTests(state, by, submitted);
const targets = (state: ChangeTestState, kind = "file") =>
  state.items.filter((item) => item.kind === kind).map((item) => item.target);
const entry = (state: ChangeTestState, target: string) =>
  state.items.find((item) => item.target === target)!;

/** Runs everything pending, with one outcome per command. */
function runAll(
  state: ChangeTestState,
  scan: ChangeTestScan,
  outcome: (command: string) => Partial<ReviewValidationResult> = () => ({}),
  report: (command: string) => ReviewValidationTestReport | undefined = () => undefined,
): ReviewValidationRun {
  const planned = planTestRun({
    state,
    scan,
    config: parseChangeTestConfig(scan.config),
    listDirectory: "lists",
  })!;
  const run = newReviewValidationRun(`run-${state.runs.length + 1}`, planned.plan);
  markRunStarted(state, run, planned.itemsByCommand);
  run.status = "completed";
  run.results = run.results.map((result) => ({
    ...result,
    status: "passed",
    exitCode: 0,
    durationMs: 1_000,
    ...outcome(result.command),
  }));
  const reports = new Map<string, ReviewValidationTestReport>();
  for (const result of run.results) {
    const found = report(result.command);
    if (found) reports.set(result.id, found);
  }
  settleTestRun(state, run, reports);
  return run;
}

function report(
  files: Record<string, "passed" | "failed" | "skipped">,
  overrides: Partial<ReviewValidationTestReport> = {},
): ReviewValidationTestReport {
  const tests = Object.entries(files).map(([file, status]) => ({
    file,
    groups: [],
    name: `${file} case`,
    status,
    durationMs: 5,
    runner: "junit",
  }));
  const count = (status: string) => tests.filter((one) => one.status === status).length;
  return {
    resultId: "",
    status: "passed",
    summary: {
      passed: count("passed"),
      failed: count("failed"),
      skipped: count("skipped"),
      source: "junit",
    },
    tests,
    omitted: 0,
    verdicts: tests
      .filter((one) => one.status === "failed")
      .map((one) => ({
        file: one.file,
        name: one.name,
        outcome: "failed",
        verdict: "related",
        reasons: ["imports-changed-code"],
      })),
    ...overrides,
  };
}

describe("checking a handed-over list", () => {
  test("adds an omitted test that uses the change directly, and an agent cannot take it off", () => {
    const scan = scanOf(
      { direct: [{ file: "src/user.test.ts", via: "src/app.ts", reason: "imports" }] },
      ["src/app.test.ts"],
    );
    const first = checkTestList({ state: handed(list(["src/app.test.ts"])), scan });
    expect(first.problem).toBeUndefined();
    expect(targets(first.state)).toEqual(["src/app.test.ts", "src/user.test.ts"]);
    expect(entry(first.state, "src/user.test.ts").addedBy).toBe("orkestrator");
    expect(isChangeTestState(first.state)).toBe(true);

    const second = checkTestList({
      state: handed(list(["src/app.test.ts"]), "fix", first.state),
      scan: scanOf({}, ["src/app.test.ts", "src/user.test.ts"]),
    });
    expect(targets(second.state)).toContain("src/user.test.ts");
  });

  test("merges Build's and Fix's lists, so the list covers the whole change", () => {
    const state = handed(list(["src/fix.test.ts"]), "fix", handed(list(["src/app.test.ts"])));
    const checked = checkTestList({
      state,
      scan: scanOf({}, ["src/app.test.ts", "src/fix.test.ts"]),
    });
    expect(targets(checked.state)).toEqual(["src/app.test.ts", "src/fix.test.ts"]);
    expect(checked.state.handovers).toBeUndefined();
  });

  test("an empty list on a code change is a problem even with a reason, until asked once", () => {
    const empty = list([], { noTestsReason: "It is trivial." });
    const scan = scanOf({ testFileCount: 0 });
    const checked = checkTestList({ state: handed(empty), scan });
    expect(checked.problem).toBe(EMPTY_TEST_LIST_PROBLEM);
    expect(checkTestList({ state: newChangeTestState(), scan }).problem).toBe(
      EMPTY_TEST_LIST_PROBLEM,
    );
    const asked = { ...handed(empty), listProblem: EMPTY_TEST_LIST_PROBLEM };
    const direct = [{ file: "src/a.test.ts", via: "src/app.ts", reason: "imports" as const }];
    const accepted = checkTestList({ state: asked, scan: scanOf({ direct }) });
    expect(accepted.problem).toBeUndefined();
    expect(accepted.state.notCovered[0]).toContain("It is trivial.");
    // With nothing to run, a reason never passes, whether or not the project has tests.
    expect(checkTestList({ state: asked, scan }).problem).toBe(EMPTY_TEST_LIST_PROBLEM);
    expect(checkTestList({ state: asked, scan: scanOf() }).problem).toBe(EMPTY_TEST_LIST_PROBLEM);
  });

  test("where nobody can correct the list, what was found runs and the rest is a gap", () => {
    const changedFiles = ["src/app.ts", "app/main.py"].map((path) => ({ path, deleted: false }));
    const direct = [{ file: "src/a.test.ts", via: "src/app.ts", reason: "imports" as const }];
    const state = newChangeTestState();
    const found = checkTestList({
      state,
      scan: scanOf({ changedFiles, direct }),
      nobodyCorrects: true,
    });
    expect(found.problem).toBeUndefined();
    expect(targets(found.state)).toEqual(["src/a.test.ts"]);
    expect(found.state.notCovered[0]).toContain("none is known for app/main.py");
    const none = checkTestList({ state, scan: scanOf({ changedFiles }), nobodyCorrects: true });
    expect(none.problem).toBeUndefined();
    expect(none.state.notCovered[0]).toBe(
      "Orkestrator found no test it could run for this change.",
    );
  });

  test("a reason does not cover code nobody can trace, unless a project rule names it", () => {
    const asked = {
      ...handed(list([], { noTestsReason: "No tests here." })),
      listProblem: EMPTY_TEST_LIST_PROBLEM,
    };
    const changedFiles = ["src/app.ts", "app/main.py"].map((path) => ({ path, deleted: false }));
    const direct = [{ file: "src/a.test.ts", via: "src/app.ts", reason: "imports" as const }];
    const scan = scanOf({ changedFiles, direct });
    expect(checkTestList({ state: asked, scan }).problem).toBe(EMPTY_TEST_LIST_PROBLEM);
    const rules = JSON.stringify({ suites: [{ when: ["app/**"], command: "pytest" }] });
    const ruled = { ...scan, config: { rules, scheduler: null } };
    expect(checkTestList({ state: asked, scan: ruled }).problem).toBeUndefined();
  });

  test("an on-demand suite this change does not need cannot stand for a test", () => {
    const scheduler = JSON.stringify({
      commandProfiles: { "bun run e2e": { onDemand: { when: ["docker/**"] } } },
    });
    const only = list([], {
      tests: [{ kind: "command", target: "bun run e2e", reason: "Covers it." }],
    });
    const scan = scanOf({ config: { rules: null, scheduler } });
    const checked = checkTestList({ state: handed(only), scan });
    expect(checked.problem).toBe(EMPTY_TEST_LIST_PROBLEM);
    expect(targets(checked.state, "command")).toEqual([]);
    expect(checked.state.notCovered.join()).toContain("`bun run e2e`: not run");
    const docker = { ...scan, changedFiles: [{ path: "docker/run.sh", deleted: false }] };
    const needed = checkTestList({ state: handed(only), scan: docker });
    expect(needed.problem).toBeUndefined();
    expect(targets(needed.state, "command")).toEqual(["bun run e2e"]);
  });

  test("needs a command for test files Bun does not run", () => {
    const scan = scanOf({
      bunProject: false,
      files: [{ file: "tests/test_app.py", package: ".", runner: "other" }],
    });
    expect(checkTestList({ state: handed(list(["tests/test_app.py"])), scan }).problem).toBe(
      NO_TEST_FILES_COMMAND_PROBLEM,
    );
    const answered = handed(list(["tests/test_app.py"], { testFilesCommand: "pytest {files}" }));
    expect(checkTestList({ state: answered, scan }).problem).toBeUndefined();
  });

  test("says what it cannot trace instead of claiming coverage", () => {
    const { state } = checkTestList({
      state: handed(list(["src/app.test.ts"], { notCovered: ["The error banner."] })),
      scan: scanOf(
        {
          changedFiles: [
            { path: "src/app.ts", deleted: false },
            { path: "scripts/run.py", deleted: false },
          ],
          browserTestCount: 4,
          untested: ["src/app.ts"],
          incomplete: true,
        },
        ["src/app.test.ts"],
      ),
    });
    const said = state.notCovered.join("\n");
    expect(said).toContain("Browser tests drive the whole app");
    expect(said).toContain("cannot trace tests for scripts/run.py");
    expect(said).toContain("No test uses these changed files directly: src/app.ts.");
    expect(said).toContain("ran out of time");
    expect(said).toContain("The error banner.");
  });

  test("shared settings without a project rule run the full suite once, not each file too", () => {
    const { state } = checkTestList({
      state: handed(list(["src/app.test.ts"])),
      scan: scanOf({ globalChanges: ["bun.lock"] }, ["src/app.test.ts"]),
    });
    expect(targets(state, "command")).toEqual(["all"]);
    expect(entry(state, "src/app.test.ts").coveredBy).toBe(entry(state, "all").id);
    expect(state.notes.join()).toContain("full suite because the change edits shared settings");
    const unknown = checkTestList({
      state: handed(list(["src/app.test.ts"], { fullSuiteCommand: null })),
      scan: scanOf({ globalChanges: ["bun.lock"] }, ["src/app.test.ts"]),
    });
    expect(unknown.state.notCovered.join()).toContain("no full suite command is known");
  });

  test("a widely used file names itself as the reason, and does not become the full suite", () => {
    const direct = Array.from({ length: 40 }, (_, index) => ({
      file: `src/t${index}.test.ts`,
      via: "src/app.ts",
      reason: "imports" as const,
    }));
    const { state } = checkTestList({
      state: handed(list(["src/app.test.ts"])),
      scan: scanOf({ direct }, ["src/app.test.ts"]),
    });
    expect(targets(state, "command")).toEqual([]);
    expect(targets(state)).toHaveLength(41);
    expect(state.notes.join()).toContain("src/app.ts (40 test files)");
  });

  test("a list past the record's bound becomes the full suite and says so", () => {
    const direct = Array.from({ length: 1_600 }, (_, index) => ({
      file: `src/t${index}.test.ts`,
      via: "src/app.ts",
      reason: "imports" as const,
    }));
    const { state } = checkTestList({
      state: handed(list(["src/app.test.ts"])),
      scan: scanOf({ direct }, ["src/app.test.ts"]),
    });
    expect(targets(state, "command")).toEqual(["all"]);
    expect(targets(state)).toContain("src/app.test.ts");
    expect(state.notes.join()).toContain("The list grew to the full suite: 1601 test files");
    expect(isChangeTestState(state)).toBe(true);
  });

  test("a listed file that does not exist stays open; a newer list may drop it", () => {
    const scan = scanOf({ missing: ["src/typo.test.ts"] }, ["src/app.test.ts"]);
    const { state } = checkTestList({
      state: handed(list(["src/app.test.ts", "src/typo.test.ts"])),
      scan,
    });
    expect(unsettledReason(state)).toContain("src/typo.test.ts");
    const next = checkTestList({ state: handed(list(["src/app.test.ts"]), "fix", state), scan });
    expect(targets(next.state)).toEqual(["src/app.test.ts"]);
  });

  test("browser tests a project rule marks as unrunnable are reported, not listed", () => {
    const rules = JSON.stringify({
      runners: [{ files: ["e2e/**"], command: null, reason: "they need a live backend" }],
      checks: ["lint"],
    });
    const { state } = checkTestList({
      state: handed(list(["src/app.test.ts", "e2e/live.spec.ts"])),
      scan: scanOf({ config: { rules, scheduler: null } }, ["src/app.test.ts", "e2e/live.spec.ts"]),
    });
    expect(targets(state)).toEqual(["src/app.test.ts"]);
    expect(state.notCovered.join()).toContain("e2e/live.spec.ts: not run, because they need");
  });
});

describe("keeping results across commits", () => {
  const files = ["src/app.test.ts", "src/other.test.ts"];
  const ran = () => {
    const scan = scanOf({}, files);
    const { state } = checkTestList({ state: handed(list(files)), scan });
    runAll(state, scan);
    return state;
  };
  const later = (overrides: Partial<ChangeTestScan["since"][number]> = {}) =>
    scanOf(
      {
        head: B,
        since: [
          {
            headRef: A,
            ancestor: true,
            changedFiles: ["src/app.ts"],
            globalChanges: [],
            affected: [],
            ...overrides,
          },
        ],
      },
      files,
    );

  test("a passed test runs again only when a later commit could affect it", () => {
    const { state } = checkTestList({
      state: ran(),
      scan: later({
        affected: [{ file: "src/app.test.ts", via: "src/app.ts", reason: "imports" }],
      }),
    });
    expect(entry(state, "src/app.test.ts")).toMatchObject({
      status: "pending",
      rerunReason: "A later commit changed src/app.ts, which this test uses.",
    });
    expect(entry(state, "src/other.test.ts")).toMatchObject({ status: "passed", headRef: A });
    // Checks cover the whole project, so any commit repeats them.
    expect(entry(state, "lint").status).toBe("pending");
  });

  test("nothing is kept once the branch was rewritten", () => {
    const { state } = checkTestList({ state: ran(), scan: later({ ancestor: false }) });
    expect(state.items.every((item) => item.status === "pending")).toBe(true);
    expect(entry(state, "src/app.test.ts").rerunReason).toContain("rewritten");
  });

  test("the same commit repeats nothing", () => {
    const { state } = checkTestList({ state: ran(), scan: scanOf({}, files) });
    expect(state.items.every((item) => item.status === "passed")).toBe(true);
    expect(
      planTestRun({
        state,
        scan: scanOf({}, files),
        config: parseChangeTestConfig(NO_RULES),
        listDirectory: "lists",
      }),
    ).toBeNull();
  });
});

describe("recording a run", () => {
  const files = ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"];
  const checked = () => {
    const scan = scanOf({}, files);
    return { scan, state: checkTestList({ state: handed(list(files)), scan }).state };
  };
  const isTests = (command: string) => command.startsWith("bun test");

  test("a failed group blames only the file that failed", () => {
    const { scan, state } = checked();
    runAll(
      state,
      scan,
      (command) => (isTests(command) ? { status: "failed", exitCode: 1 } : {}),
      (command) =>
        isTests(command)
          ? report({
              "src/a.test.ts": "passed",
              "src/b.test.ts": "failed",
              "src/c.test.ts": "skipped",
            })
          : undefined,
    );
    expect(entry(state, "src/a.test.ts").status).toBe("passed");
    expect(entry(state, "src/b.test.ts")).toMatchObject({ status: "failed", verdict: "related" });
    expect(entry(state, "src/c.test.ts").status).toBe("skipped");
    expect(relatedFailureReason(state)).toContain("src/b.test.ts");
    expect(summarizeTestResults(state)).toMatchObject({
      outcome: "unfinished",
      skippedThemselves: ["src/c.test.ts"],
    });
    expect(unsettledReason(state)).toContain("src/c.test.ts");
  });

  test("a file that skipped itself blocks, and runs again only with a reason to", () => {
    const { scan, state } = checked();
    runAll(state, scan, undefined, (command) =>
      isTests(command)
        ? report({
            "src/a.test.ts": "passed",
            "src/b.test.ts": "passed",
            "src/c.test.ts": "skipped",
          })
        : undefined,
    );
    expect(unsettledChangeTests(state).map((item) => item.target)).toEqual(["src/c.test.ts"]);
    expect(requeueUnfinished(state)).toBe(0);
    const later = scanOf(
      {
        head: B,
        since: [{ headRef: A, ancestor: true, changedFiles: [], globalChanges: [], affected: [] }],
      },
      files,
    );
    const next = checkTestList({ state, scan: later });
    expect(entry(next.state, "src/c.test.ts")).toMatchObject({
      status: "pending",
      rerunReason: "Every test in it skipped itself at aaaaaaaaa.",
    });
    expect(entry(next.state, "src/a.test.ts").status).toBe("passed");
  });

  test("a runner that refuses a skipped file does not fail the files beside it", () => {
    const { scan, state } = checked();
    runAll(
      state,
      scan,
      (command) => (isTests(command) ? { status: "failed", exitCode: 1 } : {}),
      (command) =>
        isTests(command)
          ? report({
              "src/a.test.ts": "passed",
              "src/b.test.ts": "passed",
              "src/c.test.ts": "skipped",
            })
          : undefined,
    );
    expect(blockingChangeTestFailures(state)).toEqual([]);
    expect(entry(state, "src/c.test.ts").status).toBe("skipped");
    // Their own pass is not certain from a failed command, so they run again.
    expect(requeueUnfinished(state)).toBe(2);
  });

  test("a command the worker skipped takes the meaning the worker gave it", () => {
    const scan = scanOf();
    const tests = ["run all", "run part", "run other", "run e2e"].map((target) => ({
      kind: "command" as const,
      target,
      reason: "Covers it.",
    }));
    const { state } = checkTestList({ state: handed(list([], { tests })), scan });
    const planned = planTestRun({
      state,
      scan,
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: "lists",
    })!.plan.commands;
    const id = (command: string) => planned.find((one) => one.command === command)!.id;
    const skipped = (limitation: string) =>
      ({ status: "skipped", exitCode: null, limitation }) as const;
    runAll(state, scan, (command) =>
      command === "run part"
        ? skipped(`Covered by ${id("run all")} (repository-declared coverage)`)
        : command === "run other"
          ? skipped(`Covered by ${id("run e2e")} (identical command)`)
          : command === "run e2e"
            ? skipped("On demand, not run: no changed file matches docker/**.")
            : {},
    );
    expect(entry(state, "run part")).toMatchObject({
      status: "passed",
      detail: "Ran as part of `run all`.",
    });
    expect(entry(state, "run e2e").status).toBe("skipped");
    expect(state.notCovered.join()).toContain("On demand, not run");
    // Covered by something that did not pass covers nothing.
    expect(unsettledChangeTests(state).map((item) => item.target)).toEqual(["run other"]);
    expect(requeueUnfinished(state)).toBe(1);
  });

  test("a time limit keeps the finished files and queues the rest again", () => {
    const { scan, state } = checked();
    runAll(
      state,
      scan,
      (command) =>
        isTests(command)
          ? { status: "incomplete", exitCode: null, limitation: "Stopped at its time limit." }
          : {},
      (command) =>
        isTests(command)
          ? report({ "src/a.test.ts": "passed" }, { status: "incomplete" })
          : undefined,
    );
    expect(entry(state, "src/a.test.ts").status).toBe("passed");
    expect(unsettledReason(state)).toContain("Stopped at its time limit.");
    expect(requeueUnfinished(state)).toBe(2);
    const plan = planTestRun({
      state,
      scan,
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: "lists",
    })!.plan;
    expect(plan.commands.map(({ command }) => command)).toEqual([
      "bun test ./src/b.test.ts ./src/c.test.ts",
    ]);
  });

  test("a failure no test explains stays open against the change", () => {
    const { scan, state } = checked();
    runAll(state, scan, (command) => (isTests(command) ? { status: "failed", exitCode: 1 } : {}));
    for (const file of files) {
      expect(entry(state, file)).toMatchObject({ status: "failed", verdict: "undetermined" });
    }
  });

  test("a passed run that never named a file does not count as that file's pass", () => {
    const { scan, state } = checked();
    runAll(state, scan, undefined, (command) =>
      isTests(command)
        ? report({ "src/a.test.ts": "passed", "src/b.test.ts": "passed" })
        : undefined,
    );
    expect(entry(state, "src/c.test.ts").status).toBe("unfinished");
  });

  test("a failed suite is split into its failing files, so a repair repeats only those", () => {
    const scan = scanOf({ globalChanges: ["bun.lock"] }, files);
    const { state } = checkTestList({ state: handed(list(files)), scan });
    runAll(
      state,
      scan,
      (command) => (command === "all" ? { status: "failed", exitCode: 1 } : {}),
      (command) =>
        command === "all"
          ? report({
              "src/a.test.ts": "passed",
              "src/b.test.ts": "failed",
              "src/z.test.ts": "failed",
            })
          : undefined,
    );
    expect(entry(state, "all").status).toBe("passed");
    // The report does not show this one, and the suite failed.
    expect(entry(state, "src/c.test.ts").status).toBe("unfinished");
    expect(entry(state, "src/a.test.ts").status).toBe("passed");
    expect(entry(state, "src/b.test.ts").status).toBe("failed");
    expect(entry(state, "src/z.test.ts")).toMatchObject({
      status: "failed",
      addedBy: "orkestrator",
    });
  });

  test.each([
    ["cut off", { summary: { passed: 0, failed: 1, skipped: 0, source: "junit", partial: true } }],
    ["not all named", { summary: { passed: 0, failed: 2, skipped: 0, source: "junit" } }],
    ["read from the output", { summary: { passed: 0, failed: 1, skipped: 0, source: "output" } }],
    ["with a failure nobody could attribute", { unattributed: true }],
  ] as Array<[string, Partial<ReviewValidationTestReport>]>)(
    "a failed suite whose report is %s stays failed",
    (_, overrides) => {
      const scan = scanOf({ globalChanges: ["bun.lock"] }, files);
      const { state } = checkTestList({ state: handed(list(files)), scan });
      runAll(
        state,
        scan,
        (command) => (command === "all" ? { status: "failed", exitCode: 1 } : {}),
        (command) =>
          command === "all" ? report({ "src/b.test.ts": "failed" }, overrides) : undefined,
      );
      expect(entry(state, "all").status).toBe("failed");
      expect(blockingChangeTestFailures(state).map((item) => item.target)).toContain("all");
    },
  );

  test("named failures the change did not cause do not excuse an unexplained one", () => {
    const scan = scanOf({ globalChanges: ["bun.lock"] }, files);
    const { state } = checkTestList({ state: handed(list(files)), scan });
    const old = report({ "src/b.test.ts": "failed" });
    runAll(
      state,
      scan,
      (command) => (command === "all" ? { status: "failed", exitCode: 1 } : {}),
      (command) =>
        command === "all"
          ? {
              ...old,
              unattributed: true,
              verdicts: old.verdicts!.map((one) => ({
                ...one,
                verdict: "unrelated" as const,
                reasons: ["failed-on-merge-base"],
              })),
            }
          : undefined,
    );
    expect(entry(state, "all")).toMatchObject({ status: "failed", verdict: "undetermined" });
  });

  test("a full suite without a result runs again as one, without its files beside it", () => {
    const scan = scanOf({ globalChanges: ["bun.lock"] }, files);
    const { state } = checkTestList({ state: handed(list(files)), scan });
    const commands = () =>
      planTestRun({
        state,
        scan,
        config: parseChangeTestConfig(NO_RULES),
        listDirectory: "lists",
      })!.plan.commands.map(({ command }) => command);
    expect(commands()).toEqual(["lint", "all"]);
    runAll(state, scan, (command) =>
      command === "all"
        ? { status: "incomplete", exitCode: null, limitation: "Stopped at its time limit." }
        : {},
    );
    expect(requeueUnfinished(state)).toBe(files.length + 1);
    expect(commands()).toEqual(["all"]);
    runAll(state, scan);
    expect(state.items.every((item) => item.status === "passed")).toBe(true);
  });

  test("runs in bounded groups and names long lists through a file", () => {
    const many = Array.from(
      { length: 700 },
      (_, index) => `src/a/much/deeper/directory/for/module-${index}.test.ts`,
    );
    const scan = scanOf({}, many);
    const { state } = checkTestList({ state: handed(list(many.slice(0, 400))), scan });
    const planned = planTestRun({
      state,
      scan,
      config: parseChangeTestConfig(NO_RULES),
      listDirectory: ".orkestrator/lists",
    })!;
    expect(planned.plan.commands.length).toBeLessThanOrEqual(30);
    expect(planned.deferred).toBe(0);
    expect(planned.listFiles.length).toBeGreaterThan(0);
    for (const { command } of planned.plan.commands) {
      expect(command.length).toBeLessThanOrEqual(MAX_INLINE_COMMAND_LENGTH);
    }
    // The last group is short enough to name its files in the command itself.
    const named = [
      ...planned.listFiles.map(({ contents }) => contents),
      ...planned.plan.commands.map(({ command }) => command),
    ].flatMap((text) => text.match(/module-\d+\.test\.ts/g) ?? []);
    expect(new Set(named).size).toBe(400);
  });
});

describe("a project's test rules", () => {
  const scheduler = JSON.stringify({
    commandProfiles: { "bun run e2e": { onDemand: { when: ["docker/**"] } } },
  });

  test("reports an unreadable file and still uses the on-demand suites", () => {
    const config = parseChangeTestConfig({
      rules: JSON.stringify({ runners: [{ files: ["a"], command: "run it" }] }),
      scheduler,
    });
    expect(config.problem).toContain("must contain {files}");
    expect(config.declared).toBe(false);
    expect(config.onDemand).toEqual([{ command: "bun run e2e", when: ["docker/**"] }]);
    const broken = parseChangeTestConfig({ rules: "{", scheduler: "{" });
    expect(broken.problem).toContain(".orkestrator-change-tests.json could not be read");
    expect(broken.problem).toContain(".orkestrator-test-scheduler.json could not be read");
    expect(parseChangeTestConfig(NO_RULES).problem).toBeUndefined();
  });

  test("an unreadable scheduler file leaves the project's own rules in force", () => {
    const config = parseChangeTestConfig({ rules: '{"checks":["lint"]}', scheduler: "{" });
    expect(config).toMatchObject({ declared: true, checks: ["lint"], onDemand: [] });
    expect(config.problem).toContain(".orkestrator-test-scheduler.json");
  });

  test("a change that edits the rules says so", () => {
    const { state } = checkTestList({
      state: handed(list(["src/app.test.ts"])),
      scan: scanOf(
        {
          changedFiles: [
            { path: "src/app.ts", deleted: false },
            { path: ".orkestrator-change-tests.json", deleted: false },
          ],
        },
        ["src/app.test.ts"],
      ),
    });
    expect(state.notes.join()).toContain("edits the project's own test rules");
  });
});
