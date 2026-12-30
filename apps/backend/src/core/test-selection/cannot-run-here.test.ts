import { describe, expect, test } from "bun:test";
import {
  CHANGE_TEST_LIMITS,
  countChangeTests,
  isChangeTestState,
  needsChangeTestPass,
  newChangeTestState,
  askFixFor,
  type ChangeTestItem,
  type ChangeTestState,
  type SubmittedTestList,
} from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { testGapSection } from "@orkestrator/protocol/test-gaps";
import { checkTestList } from "./checker.js";
import { recordTestGaps } from "./gaps.js";
import { judgeAgain } from "./settle.js";
import {
  entry,
  handed,
  list,
  report,
  runAll,
  scanOf,
  suiteReport,
  targets,
  type SuiteTest,
} from "./test-selection-test-support.js";

const SUITE = "npm test";
const FILE = "src/app.test.ts";

const suiteList = (claims?: SubmittedTestList["cannotRunHere"]) =>
  list([], {
    tests: [{ kind: "command", target: SUITE, reason: "Covers it." }],
    checks: [],
    ...(claims ? { cannotRunHere: claims } : {}),
  });

/** A suite that runs again after each repair, with the tests it has each time. */
function suiteOf(...runs: Array<SuiteTest[] | ReviewValidationTestReport>) {
  const { state } = checkTestList({
    state: handed(suiteList(), "build", newChangeTestState("required")),
    scan: scanOf(),
  });
  let count = 0;
  const run = (
    tests: SuiteTest[] | ReviewValidationTestReport,
    outcome: Partial<ReviewValidationResult> = {},
  ): ChangeTestItem => {
    const item = entry(state, SUITE);
    if (count > 0) {
      item.status = "pending";
      delete item.gap;
    }
    count += 1;
    const names = (state.cannotRunHere ?? []).map((claim) => claim.missing);
    const found = Array.isArray(tests) ? suiteReport(tests, names, ["git"]) : tests;
    const failed = found.tests.some((one) => one.status === "failed");
    runAll(
      state,
      scanOf(),
      () => (failed ? { status: "failed", exitCode: 1, ...outcome } : outcome),
      () => found,
    );
    expect(isChangeTestState(JSON.parse(JSON.stringify(state)))).toBe(true);
    recordTestGaps(state);
    return item;
  };
  for (const tests of runs) run(tests);
  return { state, run, item: entry(state, SUITE) };
}

const sandbox = (test: string, is: SuiteTest["is"] = "undetermined"): SuiteTest => ({
  test,
  is,
  lacks: ["bwrap", "socat"],
});

describe("a suite some of whose tests need what this machine lacks", () => {
  test("is a gap at once when that is all that fails, and names what is missing", () => {
    const { state, item } = suiteOf([
      { test: "adds", is: "passed" },
      sandbox("refuses"),
      // The change reaching it does not put the tool on the machine.
      sandbox("reads", "related"),
    ]);
    expect(needsChangeTestPass(item)).toBe(false);
    expect(item.fixAsked).toBeUndefined();
    expect(item.gap).toBe(
      "The tools `bwrap` and `socat` are missing on this machine. Cannot run here: tools > refuses; tools > reads.",
    );
    expect(testGapSection(state)).toContain("The tools `bwrap` and `socat` are missing");
  });

  test("goes to Fix for a test that fails for another reason, which is all it is asked about", () => {
    const { item } = suiteOf([sandbox("refuses", "related"), { test: "adds", is: "undetermined" }]);
    expect(item.gap).toBeUndefined();
    expect(item).toMatchObject({ status: "failed", verdict: "undetermined" });
    expect(item.machineProblem).toBeUndefined();
    expect(item.detail).toBe(
      "Failed: tools > adds. 1 more cannot run here: The tools `bwrap` and `socat` are missing on this machine.",
    );
    expect(item.failures).toEqual([
      { file: "tests/tools.test.ts", test: "tools > adds", open: true },
    ]);
  });

  test("a caused failure beside them is Fix's, and once it passes the others are the gap", () => {
    const { run, item } = suiteOf([{ test: "adds", is: "related" }, sandbox("refuses")]);
    expect(needsChangeTestPass(item)).toBe(true);
    expect(item.detail).toStartWith("Failed: tools > adds.");
    askFixFor([item]);
    run([{ test: "adds", is: "passed" }, sandbox("refuses")]);
    expect(needsChangeTestPass(item)).toBe(false);
    expect(item.gap).toStartWith("The tools `bwrap` and `socat` are missing on this machine.");
    expect(item.gap).not.toContain("adds");
  });

  test("is named as a gap when it fails without the change too, and stays pre-existing", () => {
    const known = { ...sandbox("refuses", "unrelated"), reasons: ["failed-on-merge-base"] };
    const { state, item } = suiteOf([{ test: "adds", is: "passed" }, known]);
    expect(item).toMatchObject({ status: "failed", verdict: "unrelated", alreadyBroken: true });
    expect(needsChangeTestPass(item)).toBe(false);
    expect(testGapSection(state)).toContain(
      "The tools `bwrap` and `socat` are missing on this machine. Cannot run here, with or without the change: tools > refuses.",
    );
    // One entry is counted once.
    expect(countChangeTests(state)).toMatchObject({ preExisting: 0, gaps: 1 });
    // Beside one the change reaches, the gap names what either lacks.
    const both = suiteOf([
      { test: "opens", is: "related", lacks: ["zork"] },
      { ...known, lacks: ["bwrap"] },
    ]);
    expect(both.item.gap).toStartWith("The tools `zork` and `bwrap` are missing");
    // Without anything missing it is only the target branch's failure, as before.
    const { lacks: _lacks, ...plain } = known;
    expect(suiteOf([plain]).item.gap).toBeUndefined();
  });

  test("a file that fails without the change too is named the same way", () => {
    const found = suiteReport([
      { ...sandbox("refuses", "unrelated"), file: FILE, reasons: ["failed-on-merge-base"] },
    ]);
    const { state } = checkTestList({
      state: handed(list([FILE], { checks: [] }), "build", newChangeTestState("required")),
      scan: scanOf({}, [FILE]),
    });
    runAll(
      state,
      scanOf({}, [FILE]),
      () => ({ status: "failed", exitCode: 1 }),
      () => found,
    );
    recordTestGaps(state);
    expect(entry(state, FILE)).toMatchObject({
      verdict: "unrelated",
      alreadyBroken: true,
      gap: "The tools `bwrap` and `socat` are missing on this machine. Its tests that need it fail here.",
    });
  });

  test("a failure no test explains keeps it from being a gap of the machine", () => {
    const found = suiteReport([sandbox("refuses", "related")]);
    for (const [more, outcome] of [
      [{ unattributed: true }, {}],
      [{ summary: { ...found.summary!, failed: 2 } }, {}],
      [{ summary: { ...found.summary!, partial: true } }, {}],
      [{}, { limitation: "One or more groups did not run" }],
    ] as const) {
      const { run, item } = suiteOf();
      run({ ...found, ...more }, outcome);
      expect(item).toMatchObject({ status: "failed", verdict: "undetermined" });
      expect(item.machineProblem).toBeUndefined();
      expect(item.gap).toBeUndefined();
    }
    // More failures than the triage lists are all in the results themselves.
    const { run, item } = suiteOf();
    run({ ...found, unattributed: true, verdictsOmitted: true });
    expect(item.gap).toContain("Cannot run here");
  });

  test("a test that passes here without the change is an ordinary failure", () => {
    const { item } = suiteOf([
      { ...sandbox("refuses", "related"), reasons: ["passed-on-merge-base"] },
    ]);
    expect(needsChangeTestPass(item)).toBe(true);
    expect(item.machineProblem).toBeUndefined();
  });

  test("a test of one name that lacks nothing in another browser is an ordinary failure", () => {
    const found = suiteReport([sandbox("opens", "related")]);
    const [first] = found.tests;
    const { missing: _missing, ...plain } = first!;
    const { run, item } = suiteOf();
    run({ ...found, tests: [first!, plain] });
    expect(needsChangeTestPass(item)).toBe(true);
  });

  test("a file on the list is judged the same way", () => {
    const { state } = checkTestList({
      state: handed(list([FILE], { checks: [] }), "build", newChangeTestState("required")),
      scan: scanOf({}, [FILE]),
    });
    const found = report({ [FILE]: "failed" });
    found.tests[0]!.missing = [{ kind: "library", name: "libgtk-4.so.1" }];
    runAll(
      state,
      scanOf({}, [FILE]),
      () => ({ status: "failed", exitCode: 1 }),
      () => found,
    );
    recordTestGaps(state);
    expect(entry(state, FILE).gap).toBe(
      "The library `libgtk-4.so.1` is missing on this machine. Its tests that need it fail here.",
    );
  });

  test("a suite with a report per file sends only the caused file to Fix", () => {
    const found = suiteReport([
      { test: "adds", is: "related", file: "src/a.test.ts" },
      { ...sandbox("refuses"), file: "src/b.test.ts" },
    ]);
    found.summary!.source = "junit";
    const { state } = suiteOf(found);
    expect(targets(state)).toEqual(["src/a.test.ts", "src/b.test.ts"]);
    expect(needsChangeTestPass(entry(state, "src/a.test.ts"))).toBe(true);
    expect(entry(state, "src/b.test.ts").gap).toStartWith("The tools `bwrap` and `socat`");
  });

  test("a list from before the rules for required checks is judged as before", () => {
    const { state } = checkTestList({ state: handed(suiteList()), scan: scanOf() });
    runAll(
      state,
      scanOf(),
      () => ({ status: "failed", exitCode: 1 }),
      () => suiteReport([sandbox("refuses", "related")]),
    );
    expect(entry(state, SUITE)).toMatchObject({ verdict: "related", caused: true });
    expect(entry(state, SUITE).machineProblem).toBeUndefined();
    expect(entry(state, SUITE).failures).toBeUndefined();
  });
});

describe("what a change answers for in a suite", () => {
  const caused: SuiteTest = { test: "adds", is: "related" };
  const repaired: SuiteTest = { test: "adds", is: "passed" };
  const slow: SuiteTest = { test: "slow", is: "undetermined" };

  test("ends once the test it broke passed, whatever else fails", () => {
    const { run, item } = suiteOf([caused, slow]);
    expect(needsChangeTestPass(item)).toBe(true);
    askFixFor([item]);
    run([repaired, slow]);
    expect(item).toMatchObject({ status: "failed", verdict: "undetermined" });
    expect(item.caused).toBeUndefined();
    expect(needsChangeTestPass(item)).toBe(false);
    expect(item.gap).toStartWith("It failed, and the cause is unclear.");
  });

  test("a failure Fix was never shown gets its one look", () => {
    const { run, item } = suiteOf([caused]);
    askFixFor([item]);
    run([repaired, slow]);
    expect(needsChangeTestPass(item)).toBe(false);
    expect(item.fixAsked).toBeUndefined();
    expect(item.gap).toBeUndefined();
    askFixFor([item]);
    run([repaired, slow]);
    expect(item.gap).toEndWith("One Fix did not settle it.");
  });

  test("goes on while that test fails for a reason the evidence cannot place", () => {
    const { run, item } = suiteOf([caused, slow]);
    run([{ ...caused, is: "undetermined" }, slow]);
    expect(needsChangeTestPass(item)).toBe(true);
    run([{ ...caused, is: "unrelated" }, slow]);
    expect(needsChangeTestPass(item)).toBe(false);
  });

  test("goes on when that test is gone, and nothing else hides it", () => {
    const { run, item } = suiteOf([caused, slow]);
    run([{ test: "other", is: "passed" }, slow]);
    expect(needsChangeTestPass(item)).toBe(true);
    run([{ test: "other", is: "passed" }, sandbox("refuses")]);
    expect(needsChangeTestPass(item)).toBe(true);
    expect(item.gap).toBeUndefined();
    expect(item.detail).toContain("Failed before, and not in the results any more: tools > adds.");
  });

  test("goes on when the suite fails without naming a test", () => {
    const { run, item } = suiteOf([caused, slow]);
    run(
      { resultId: "", status: "failed", tests: [], omitted: 0 },
      { status: "failed", exitCode: 1 },
    );
    expect(needsChangeTestPass(item)).toBe(true);
  });

  test("a runner that only counts its passes shows a repair by leaving the test out", () => {
    const { run, item } = suiteOf([caused, slow]);
    const found = suiteReport([slow]);
    run({ ...found, summary: { ...found.summary!, passed: 1 } });
    expect(needsChangeTestPass(item)).toBe(false);
  });

  test("a run in which nothing passed repairs nothing", () => {
    const { run, item } = suiteOf([caused, slow]);
    run([slow]);
    expect(needsChangeTestPass(item)).toBe(true);
    run([sandbox("refuses")]);
    expect(needsChangeTestPass(item)).toBe(true);
    expect(item.gap).toBeUndefined();
  });

  test("a JUnit report names every pass, so one that names none repairs nothing", () => {
    for (const passed of [0, 3]) {
      const { state, run } = suiteOf([caused, slow]);
      const found = suiteReport([sandbox("refuses")]);
      run({ ...found, summary: { ...found.summary!, source: "junit", passed } });
      expect([passed, state.items.some(needsChangeTestPass)]).toEqual([passed, true]);
    }
  });

  test("a record that does not say which test it was answers as a whole until it passes", () => {
    const { run, item } = suiteOf([caused, slow]);
    delete item.failures;
    run([repaired, slow]);
    expect(needsChangeTestPass(item)).toBe(true);
    // A tool that is missing still releases it, as before.
    run([repaired, sandbox("refuses")]);
    expect(needsChangeTestPass(item)).toBe(false);
    expect(item.gap).toEndWith("Before that it failed in code this change touches.");
    run([repaired]);
    expect(item).toMatchObject({ status: "passed" });
    expect(item.caused).toBeUndefined();
  });

  test("more failures than a record holds answer as a whole", () => {
    const many = Array.from({ length: CHANGE_TEST_LIMITS.failures + 1 }, (_, index) => ({
      test: `case ${index}`,
      is: "related" as const,
    }));
    const { run, item } = suiteOf(many);
    expect(item.failures).toBeUndefined();
    expect(needsChangeTestPass(item)).toBe(true);
    run([{ test: "case 0", is: "passed" }, slow]);
    expect(needsChangeTestPass(item)).toBe(true);
  });

  test("the files a suite is split into take over what each answered for", () => {
    const split = (tests: SuiteTest[]) => {
      const found = suiteReport(tests);
      found.summary!.source = "junit";
      return found;
    };
    const a = { file: "src/a.test.ts", test: "adds" };
    const b = { file: "src/b.test.ts", test: "slow", is: "undetermined" as const };
    const first = suiteReport([{ ...a, is: "related" }, b]);
    const again = suiteOf(first, split([{ ...a, is: "undetermined" }, b])).state;
    expect(needsChangeTestPass(entry(again, a.file))).toBe(true);
    expect(needsChangeTestPass(entry(again, b.file))).toBe(false);
    // Repaired, it leaves the other file to be judged by itself.
    const repairedFile = suiteOf(first, split([{ ...a, is: "passed" }, b])).state;
    expect(needsChangeTestPass(entry(repairedFile, b.file))).toBe(false);
    // Gone, it is answered for by what is left, as before.
    const gone = suiteOf(first, split([{ ...b, test: "new", is: "passed" }, b])).state;
    expect(needsChangeTestPass(entry(gone, b.file))).toBe(true);
  });

  test("a suite is not split while no file is left to answer for a test that is gone", () => {
    const junit = (tests: SuiteTest[]) => {
      const found = suiteReport(tests);
      found.summary!.source = "junit";
      return found;
    };
    const a = { file: "src/a.test.ts", test: "adds" };
    const b = { ...sandbox("refuses"), file: "src/b.test.ts" };
    const other: SuiteTest = { file: "src/c.test.ts", test: "other", is: "passed" };
    const { state, run, item } = suiteOf(
      suiteReport([{ ...a, is: "related" }, b]),
      junit([other, b]),
    );
    expect(targets(state)).toEqual([]);
    expect(item).toMatchObject({ status: "failed", caused: true });
    expect(needsChangeTestPass(item)).toBe(true);
    expect(item.detail).toContain("Failed before, and not in the results any more: tools > adds.");
    run(junit([{ ...a, is: "passed" }, b]));
    expect(state.items.some(needsChangeTestPass)).toBe(false);
    expect(item.gap).toStartWith("The tools `bwrap` and `socat` are missing on this machine.");
    // The file it was in takes it over, though all that is left there lacks a tool.
    const same = suiteOf(
      suiteReport([{ ...a, is: "related" }, b]),
      junit([other, { ...b, file: a.file }]),
    ).state;
    expect(needsChangeTestPass(entry(same, a.file))).toBe(true);
  });
});

describe("what a Fix says cannot run here", () => {
  const claim = (missing: string, test = "refuses") => [{ test, missing }];
  const said = (state: ChangeTestState) => state.cannotRunHere;
  const handOver = (state: ChangeTestState, claims: SubmittedTestList["cannotRunHere"]) =>
    Object.assign(state, handed(suiteList(claims), "fix", state));

  test("counts once the test's output and the machine say the same", () => {
    const failing: SuiteTest = { test: "refuses", is: "related", says: ["bwrap"] };
    const { state, run, item } = suiteOf([failing]);
    expect(needsChangeTestPass(item)).toBe(true);
    handOver(state, claim("bwrap", "tools > refuses"));
    run([failing]);
    expect(item.gap).toStartWith("The tool `bwrap` is missing on this machine.");
    expect(said(state)).toEqual([{ test: "tools > refuses", missing: "bwrap", holds: true }]);
  });

  test("settles recorded results of tests with long names within what a record holds", () => {
    const failing = ["a", "b", "c"].map((letter): SuiteTest => ({
      test: letter.repeat(250),
      is: "related",
      says: ["bwrap"],
    }));
    const { state, item } = suiteOf(failing);
    handOver(
      state,
      failing.flatMap(({ test }) => claim("bwrap", test)),
    );
    judgeAgain(state, item, suiteReport(failing, ["bwrap"]));
    expect(item.machineProblem).toBe("The tool `bwrap` is missing on this machine.");
    expect(item.detail).toHaveLength(CHANGE_TEST_LIMITS.note);
    expect(isChangeTestState(JSON.parse(JSON.stringify(state)))).toBe(true);
  });

  test("a path it gives is shown without the folder that names a user", () => {
    const missing = "/home/alice/zork";
    const failing: SuiteTest = { test: "refuses", is: "related", says: [missing] };
    const { state, run, item } = suiteOf([failing]);
    handOver(state, claim(missing));
    run([failing]);
    expect(item.gap).toStartWith("The tool `~/zork` is missing on this machine.");
    expect(testGapSection(state)).not.toContain("alice");
  });

  test.each<[string, string, SuiteTest, string]>([
    [
      "a program that is installed",
      "git",
      { test: "refuses", is: "related", says: ["git"] },
      "`git` is installed on this machine.",
    ],
    [
      "one its output does not name",
      "bwrap",
      { test: "refuses", is: "related" },
      "The test's own output does not say that `bwrap` is missing.",
    ],
    [
      "a test that passes without the change",
      "bwrap",
      {
        test: "refuses",
        is: "related",
        says: ["bwrap"],
        reasons: ["passed-on-merge-base"],
      },
      "It passes on this machine without the change.",
    ],
    [
      "a test that is not in the results",
      "bwrap",
      { test: "reads", is: "related", says: ["bwrap"] },
      "No failing test of that name is in the results.",
    ],
  ])("changes nothing for %s, and says why", (_, missing, failing, problem) => {
    const { state, run, item } = suiteOf([failing]);
    const before = structuredClone({ ...item, attempts: 0 });
    handOver(state, claim(missing));
    run([failing]);
    expect({ ...item, attempts: 0 }).toMatchObject({
      status: before.status,
      verdict: before.verdict!,
      detail: before.detail!,
    });
    expect(needsChangeTestPass(item)).toBe(true);
    expect(said(state)).toEqual([{ test: "refuses", missing, problem }]);
  });

  test("a claim made again is checked again, and the record stays bounded", () => {
    const { state } = suiteOf([{ test: "refuses", is: "related" }]);
    state.cannotRunHere = [{ test: "refuses", missing: "bwrap", problem: "No." }];
    handOver(state, claim("bwrap"));
    expect(said(state)).toEqual(claim("bwrap"));
    handOver(
      state,
      Array.from({ length: 80 }, (_, index) => ({ test: `t${index}`, missing: "x" })),
    );
    expect(said(state)).toHaveLength(CHANGE_TEST_LIMITS.cannotRunHere);
    expect(isChangeTestState(state)).toBe(true);
  });
});
