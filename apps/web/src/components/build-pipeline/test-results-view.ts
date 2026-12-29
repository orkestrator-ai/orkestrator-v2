/**
 * How recorded test results read on a node, in the Test step and in Notes.
 * The numbers and their words come from `@orkestrator/protocol/test-results`;
 * this adds only what a surface needs to draw them.
 */
import {
  blockingChangeTestFailures,
  changeTestSizeText,
  changeTestStopWords,
  unsettledChangeTests,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { TESTS_NEED_A_LOOK } from "@orkestrator/protocol/test-gaps";
import {
  countText,
  NO_TEST_RESULT_YET,
  ranNoTests,
  type TestResults,
} from "@orkestrator/protocol/test-results";

/**
 * `none` is grey: nothing ran, so there is nothing to call a pass. `open` needs
 * a reader: an entry without a result, one already broken, a test gap, a
 * result this version does not know, or a suite that ran no tests beside others
 * that did.
 */
export type TestResultsTone = "passed" | "failed" | "open" | "none";

export function testResultsTone(state: ChangeTestState, results: TestResults): TestResultsTone {
  if (blockingChangeTestFailures(state).length > 0) return "failed";
  if (
    unsettledChangeTests(state).length > 0 ||
    results.preExisting > 0 ||
    results.gaps > 0 ||
    Object.keys(results.other).length > 0
  ) {
    return "open";
  }
  if (ranNoTests(results)) return "none";
  return results.emptySuites > 0 ? "open" : "passed";
}

/** Whether any entry has a result yet, or the step ended with nothing to run. */
export function hasTestResults(state: ChangeTestState): boolean {
  return state.status === "finished" || state.items.some((item) => item.status !== "pending");
}

/** A Test step that ended well without running a single test. */
export function testStepRanNothing(
  state: ChangeTestState | undefined,
  results: TestResults | undefined,
): boolean {
  return state !== undefined && results !== undefined && testResultsTone(state, results) === "none";
}

/** A Test node's one line: what ran, or what was chosen while nothing has. */
export function testNodeDetail(state: ChangeTestState, results: TestResults): string {
  if (state.capacityStop) return `Not completed: ${changeTestStopWords(state.capacityStop).short}`;
  if (!hasTestResults(state)) return changeTestSizeText(state);
  const { tests } = results;
  const ran =
    tests.kind === "none" && !ranNoTests(results)
      ? NO_TEST_RESULT_YET
      : tests.kind === "unknown"
        ? "Number of tests unknown"
        : countText(tests);
  return results.gaps ? `${ran} · ${results.gaps} without a pass` : ran;
}

/** Beside a Test node that let the work go on although some checks have no pass. */
export function testGapStatusWord(
  results: TestResults | undefined,
): { text: string; tone: "warning" } | undefined {
  return results?.gaps ? { text: TESTS_NEED_A_LOOK.toLowerCase(), tone: "warning" } : undefined;
}
