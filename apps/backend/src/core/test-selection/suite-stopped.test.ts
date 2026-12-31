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
    // Without a look the worker's word stands, as before.
    expect(ending(empty, said).item.gap).toStartWith(said.limitation);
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
