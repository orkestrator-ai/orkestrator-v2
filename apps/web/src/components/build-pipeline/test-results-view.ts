/**
 * How recorded test results read on a node, in the Test step and in Notes.
 * The numbers and their words come from `@orkestrator/protocol/test-results`;
 * this adds only what a surface needs to draw them.
 */
import {
  blockingChangeTestFailures,
  changeTestSizeText,
  unsettledChangeTests,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import {
  countText,
  NO_TEST_RESULT_YET,
  ranNoTests,
  type TestResults,
} from "@orkestrator/protocol/test-results";

/**
 * `none` is grey: nothing ran, so there is nothing to call a pass. `open` needs
 * a reader: an entry without a result, one already broken, or a result this
 * version does not know.
 */
export type TestResultsTone = "passed" | "failed" | "open" | "none";

export function testResultsTone(state: ChangeTestState, results: TestResults): TestResultsTone {
  if (blockingChangeTestFailures(state).length > 0) return "failed";
  if (
    unsettledChangeTests(state).length > 0 ||
    results.preExisting > 0 ||
    Object.keys(results.other).length > 0
  ) {
    return "open";
  }
  return ranNoTests(results) ? "none" : "passed";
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
  if (!hasTestResults(state)) return changeTestSizeText(state);
  const { tests } = results;
  if (tests.kind === "none" && !ranNoTests(results)) return NO_TEST_RESULT_YET;
  return tests.kind === "unknown" ? "Number of tests unknown" : countText(tests);
}
