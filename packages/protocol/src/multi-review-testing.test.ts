import { describe, expect, test } from "bun:test";
import { newChangeTestState } from "./change-tests.js";
import {
  canRunMultiReviewTests,
  joinMultiReviewTesting,
  multiReviewFailedAfterReport,
  multiReviewTestStepText,
  omitMultiReviewTestDetail,
  splitMultiReviewTesting,
  type MultiReviewTesting,
} from "./multi-review.js";
import { isMultiReviewTesting } from "./multi-review-testing.js";

const testing = (patch: Partial<MultiReviewTesting> = {}): MultiReviewTesting => ({
  order: "after-fixes",
  ...patch,
});

describe("a Multi Review's Test step", () => {
  test("accepts its own fields and refuses anything else", () => {
    expect(isMultiReviewTesting(testing())).toBe(true);
    expect(
      isMultiReviewTesting(
        testing({
          tests: newChangeTestState(),
          active: true,
          startedAt: "2026-12-23T00:00:00.000Z",
          repairs: 2,
          outcome: "blocked",
          problem: "A test failed.",
        }),
      ),
    ).toBe(true);
    for (const bad of [
      null,
      [],
      {},
      { order: "before-review" },
      { ...testing(), extra: 1 },
      { ...testing(), active: false },
      { ...testing(), repairs: -1 },
      { ...testing(), outcome: "maybe" },
      { ...testing(), startedAt: "yesterday-ish" },
      { ...testing(), problem: "x".repeat(5_000) },
      { ...testing(), tests: { items: "none" } },
    ]) {
      expect(isMultiReviewTesting(bad)).toBe(false);
    }
  });

  test("a record read moves the step beside the snapshot and back", () => {
    const snapshot = { id: "review", phase: "ready", testing: testing({ outcome: "passed" }) };
    const split = splitMultiReviewTesting(snapshot);
    expect(split.snapshot).toEqual({ id: "review", phase: "ready" } as never);
    expect(joinMultiReviewTesting(split)).toEqual(snapshot);
    const older = { id: "review", phase: "ready" };
    expect(splitMultiReviewTesting(older)).toEqual({ snapshot: older });
    expect(joinMultiReviewTesting({ snapshot: older })).toBe(older);
    expect(joinMultiReviewTesting({ testing: testing() })).toBeUndefined();
  });

  test("a list row drops the tests only", () => {
    expect(
      omitMultiReviewTestDetail(testing({ tests: newChangeTestState(), outcome: "passed" })),
    ).toEqual(testing({ outcome: "passed" }));
    expect(omitMultiReviewTestDetail(undefined)).toBeUndefined();
  });

  test("the user can start it only while the review is at rest", () => {
    const ready = { phase: "ready", testing: testing() };
    expect(canRunMultiReviewTests(ready)).toBe(true);
    expect(canRunMultiReviewTests({ ...ready, phase: "interactive" })).toBe(true);
    expect(canRunMultiReviewTests({ phase: "ready" })).toBe(false);
    expect(canRunMultiReviewTests({ ...ready, phase: "reviewing" })).toBe(false);
    expect(canRunMultiReviewTests({ ...ready, testing: testing({ active: true }) })).toBe(false);
    expect(canRunMultiReviewTests({ ...ready, addressPromptPending: true })).toBe(false);
    expect(
      canRunMultiReviewTests({ ...ready, addressFindingsSession: { status: "running" } }),
    ).toBe(false);
    expect(canRunMultiReviewTests({ ...ready, autoPrLaunch: { state: "pending" } })).toBe(false);
  });

  test("a failure after the report belongs to Address Findings or the Test step", () => {
    const failed = { phase: "failed", testing: testing() };
    const addressed = { consolidatedReport: {}, addressFindingsLaunch: { kind: "default" } };
    expect(multiReviewFailedAfterReport({ ...failed, ...addressed })).toBe(true);
    expect(multiReviewFailedAfterReport({ ...failed, testing: testing({ active: true }) })).toBe(
      true,
    );
    // Preparation, the reviewers or consolidation failed.
    expect(multiReviewFailedAfterReport(failed)).toBe(false);
    expect(multiReviewFailedAfterReport({ ...failed, consolidatedReport: {} })).toBe(false);
    expect(multiReviewFailedAfterReport({ ...failed, ...addressed, phase: "ready" })).toBe(false);
    expect(multiReviewFailedAfterReport({ ...addressed, phase: "failed" })).toBe(false);
  });

  test("says in one line where the tests stand", () => {
    expect(multiReviewTestStepText({})).toBeNull();
    expect(multiReviewTestStepText({ testing: testing() })).toContain("have not run yet");
    expect(multiReviewTestStepText({ testing: testing({ active: true }) })).toContain("Choosing");
    expect(multiReviewTestStepText({ testing: testing({ outcome: "passed" }) })).toStartWith(
      "Tests passed",
    );
    expect(
      multiReviewTestStepText({ testing: testing({ outcome: "blocked", problem: "One failed." }) }),
    ).toBe("Tests are not passing. One failed.");
  });
});
