import { describe, expect, test } from "bun:test";
import {
  isChangeTestState,
  needsChangeTestPass,
  newChangeTestState,
} from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationStoppedBy,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { testGapSection } from "@orkestrator/protocol/test-gaps";
import { checkTestList } from "./checker.js";
import { recordTestGaps } from "./gaps.js";
import { requeueUnfinished } from "./settle.js";
import {
  entry,
  handed,
  list,
  report,
  runAll,
  scanOf,
  suiteReport,
} from "./test-selection-test-support.js";

const SUITE = "make image-tests";
const DOCKER: ReviewValidationStoppedBy = { missing: [{ kind: "program", name: "docker" }] };
const GTK: ReviewValidationStoppedBy = { missing: [{ kind: "library", name: "libgtk-3.so.0" }] };
const PRESENT: ReviewValidationStoppedBy = {
  ...DOCKER,
  refused: "Its output says that `docker` is missing, but it is installed here.",
};
const empty: ReviewValidationTestReport = {
  resultId: "",
  status: "failed",
  tests: [],
  omitted: 0,
};

/** A suite that ends the same way each time it runs, up to where its gap would be recorded. */
function ending(
  found: ReviewValidationTestReport,
  outcome: Partial<ReviewValidationResult> = {},
  strict = true,
) {
  const { state } = checkTestList({
    state: handed(
      list([], { tests: [{ kind: "command", target: SUITE, reason: "Covers it." }], checks: [] }),
      "build",
      newChangeTestState(strict ? "required" : undefined),
    ),
    scan: scanOf(),
  });
  let runs = 0;
  do {
    runs += 1;
    runAll(
      state,
      scanOf(),
      () => ({ status: "failed", exitCode: 1, limitation: null, ...outcome }),
      () => found,
    );
  } while (requeueUnfinished(state) > 0);
  recordTestGaps(state);
  expect(isChangeTestState(JSON.parse(JSON.stringify(state)))).toBe(true);
  return { state, item: entry(state, SUITE), runs };
}

describe("a suite that stops before its first test", () => {
  test.each([
    ["a program", DOCKER, "The tool `docker` is missing on this machine."],
    ["a library", GTK, "The library `libgtk-3.so.0` is missing on this machine."],
  ])("for %s this machine lacks is a gap that names it", (_, stoppedBy, words) => {
    const { state, item, runs } = ending({ ...empty, stoppedBy });
    expect(item.gap).toBe(`${words} A second try gave the same.`);
    expect(runs).toBe(2);
    expect(needsChangeTestPass(item)).toBe(false);
    expect(item.fixAsked).toBeUndefined();
    expect(testGapSection(state)).toContain(words);
  });

  test("for a program that is there stays a failure for Fix, and says so", () => {
    const { item, runs } = ending({ ...empty, stoppedBy: PRESENT });
    expect(item).toMatchObject({ status: "failed", verdict: "undetermined" });
    expect(item.detail).toBe(`Exit code 1. ${PRESENT.refused}`);
    expect(item.machineProblem).toBeUndefined();
    expect(item.gap).toBeUndefined();
    expect(runs).toBe(1);
  });

  test("the look also overrules what the worker read from an exit code of 127", () => {
    const said = { exitCode: 127, limitation: "The tool `docker` is missing on this machine." };
    expect(ending({ ...empty, stoppedBy: PRESENT }, said).item).toMatchObject({
      status: "failed",
      detail: `Exit code 127. ${PRESENT.refused}`,
    });
    expect(ending({ ...empty, stoppedBy: DOCKER }, said).item.gap).toStartWith(said.limitation);
  });

  const SILENT = "A tool this command needs is missing on this machine.";
  test.each([
    ["the general words for exit code 127", SILENT],
    ["another tool, which nobody looked up", "The tool `zork` is missing on this machine."],
  ])("the names that were looked up count, not %s", (_, limitation) => {
    const { state, item } = ending({ ...empty, stoppedBy: GTK }, { exitCode: 127, limitation });
    const words = "The library `libgtk-3.so.0` is missing on this machine.";
    expect(item.gap).toBe(`${words} A second try gave the same.`);
    expect(testGapSection(state)).toContain(words);
    expect(testGapSection(state)).not.toContain(limitation);
  });

  test.each([
    ["names nothing", SILENT, ""],
    [
      "names one that was not looked up",
      "The tool `zork` is missing on this machine.",
      "Its output says that `zork` is missing. ",
    ],
  ])("an exit code of 127 whose output %s proves nothing", (_, limitation, named) => {
    const { item, runs } = ending(empty, { exitCode: 127, limitation });
    expect(item).toMatchObject({ status: "failed", verdict: "undetermined" });
    expect(item.detail).toBe(
      `Exit code 127. ${named}Nothing confirms that only a missing tool stopped it.`,
    );
    expect(item.machineProblem).toBeUndefined();
    expect(item.gap).toBeUndefined();
    expect(needsChangeTestPass(item)).toBe(false);
    expect(runs).toBe(1);
  });

  test("Docker's own refusal needs no look, and one about a tool does not overrule it", () => {
    const limitation = "Docker cannot be used on this machine: its socket does not exist.";
    for (const found of [empty, { ...empty, stoppedBy: PRESENT }]) {
      const { item, runs } = ending(found, { limitation });
      expect(item.gap).toBe(`${limitation} A second try gave the same.`);
      expect(runs).toBe(2);
    }
  });

  test("without anything named it is a failure like any other", () => {
    expect(ending(empty).item).toMatchObject({ status: "failed", detail: "Exit code 1." });
  });

  test("a workflow from before these rules finishes as it began", () => {
    expect(ending({ ...empty, stoppedBy: DOCKER }, {}, false).item).toMatchObject({
      status: "failed",
      detail: "Exit code 1.",
    });
  });
});

describe("a suite in which a test ran and failed", () => {
  test("stays failed, whatever its end names as missing", () => {
    const failing = suiteReport([
      { test: "lists", is: "passed" },
      { test: "adds", is: "related" },
    ]);
    const { item } = ending({ ...failing, stoppedBy: DOCKER });
    expect(item).toMatchObject({ status: "failed", verdict: "related" });
    expect(item.detail).toBe("Failed: tools > adds. The tool `docker` is missing on this machine.");
    expect(needsChangeTestPass(item)).toBe(true);
    expect(item.gap).toBeUndefined();
  });

  test("is not excused as known when a part may have stopped for something else", () => {
    const known = suiteReport([
      { test: "adds", is: "unrelated", reasons: ["failed-on-merge-base"] },
    ]);
    const limitation = "The tool `zork` is missing on this machine.";
    expect(ending(known).item).toMatchObject({ verdict: "unrelated" });
    for (const [found, outcome] of [
      [known, { exitCode: 127, limitation }],
      [{ ...known, stoppedBy: PRESENT }, {}],
    ] as const) {
      expect(ending(found, outcome).item).toMatchObject({
        status: "failed",
        verdict: "undetermined",
      });
    }
    // Nor when every test that failed lacks a tool here.
    const lacking = suiteReport([{ test: "adds", is: "undetermined", lacks: ["bwrap"] }]);
    expect(ending(lacking).item.gap).toBeDefined();
    const { item } = ending(lacking, { exitCode: 127, limitation });
    expect(item.gap).toBeUndefined();
    expect(item.machineProblem).toBeUndefined();
    expect(item.detail).toContain("Its output says that `zork` is missing.");
  });

  test("also when only the count of the result knows of it", () => {
    const testSummary = { passed: 2, failed: 1, skipped: 0, source: "output" as const };
    const { item } = ending({ ...empty, stoppedBy: DOCKER }, { testSummary });
    expect(item).toMatchObject({ status: "failed" });
    expect(item.machineProblem).toBeUndefined();
    expect(item.detail).toBe(
      "1 test failed, but no name was recorded. The tool `docker` is missing on this machine.",
    );
  });

  test("a failing file is not replaced by the rest of a suite that never ran", () => {
    const { state, item } = ending({
      ...report({ "src/a.test.ts": "failed" }),
      stoppedBy: GTK,
    });
    expect(item).toMatchObject({ status: "failed" });
    expect(state.items.map((one) => one.target)).toEqual([SUITE]);
  });
});
