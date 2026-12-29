import { describe, expect, test } from "bun:test";
import {
  MAX_PIPELINE_VALIDATION_HISTORY,
  type PipelineValidationSummary,
} from "./build-pipeline.js";
import { newChangeTestState } from "./change-tests.js";
import {
  canRunMultiReviewTests,
  joinMultiReviewTesting,
  multiReviewFailedAfterReport,
  multiReviewTestRound,
  multiReviewTestStepEnded,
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

const kept = (runId: string, iteration = 0, minute = 0): PipelineValidationSummary => ({
  runId,
  iteration,
  status: "completed",
  headRef: "a".repeat(40),
  startedAt: new Date(Date.UTC(2026, 11, 24, 0, minute)).toISOString(),
  commands: [{ id: "test-01", command: "bun test", status: "failed", exitCode: 1, durationMs: 5 }],
});
const history = (length: number) => Array.from({ length }, (_, index) => kept(`run-${index}`));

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
          history: history(MAX_PIPELINE_VALIDATION_HISTORY),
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
      { ...testing(), history: history(MAX_PIPELINE_VALIDATION_HISTORY + 1) },
      { ...testing(), history: [{ runId: "run-1" }] },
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

  test("a run after another Address Findings turn is the next round", () => {
    const fixed = (minute: number) => ({
      stepRuntimes: { "address-findings": { startedAt: kept("", 0, minute).startedAt } },
    });
    expect(multiReviewTestRound({ testing: testing() }, "first")).toBe(0);
    const review = { testing: testing({ history: [kept("first", 0, 10), kept("second", 1, 30)] }) };
    // Its own Address Findings turn came before the newest run, then another one after it.
    expect(multiReviewTestRound({ ...review, ...fixed(20) }, "third")).toBe(1);
    expect(multiReviewTestRound({ ...review, ...fixed(40) }, "third")).toBe(2);
    expect(multiReviewTestRound({ ...review, ...fixed(40) }, "second")).toBe(1);
    expect(multiReviewTestRound(review, "third")).toBe(1);
  });

  test("has ended only with an outcome, and not while it runs again", () => {
    expect(multiReviewTestStepEnded({})).toBe(false);
    expect(multiReviewTestStepEnded({ testing: testing() })).toBe(false);
    expect(multiReviewTestStepEnded({ testing: testing({ outcome: "blocked" }) })).toBe(true);
    expect(
      multiReviewTestStepEnded({ testing: testing({ outcome: "passed", active: true }) }),
    ).toBe(false);
  });

  test("a list row drops the tests and earlier runs only", () => {
    expect(
      omitMultiReviewTestDetail(
        testing({ tests: newChangeTestState(), history: history(1), outcome: "passed" }),
      ),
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
    const at = "2026-12-26T10:00:00.000Z";
    const waiting = {
      ...newChangeTestState(),
      capacityStop: { reason: "No room.", at, retryAt: at },
    };
    expect(multiReviewTestStepText({ testing: testing({ active: true, tests: waiting }) })).toBe(
      "The tests have not run: the machine had no room for them.",
    );
    for (const [cause, because] of [
      ["runner-lost", "their runner was lost each time before they could start"],
      ["queue-broken", "the machine's test queue did not answer"],
    ] as const) {
      const tests = { ...waiting, capacityStop: { ...waiting.capacityStop, cause } };
      expect(multiReviewTestStepText({ testing: testing({ active: true, tests }) })).toBe(
        `The tests have not run: ${because}.`,
      );
    }
    // Nothing ran, which is not a pass.
    expect(multiReviewTestStepText({ testing: testing({ outcome: "passed" }) })).toBe(
      "No tests ran. This change needs no test.",
    );
    const tests = {
      ...newChangeTestState(),
      status: "finished" as const,
      items: [
        {
          id: "t1",
          kind: "command" as const,
          target: "cargo test",
          addedBy: "prepare" as const,
          reason: "",
          status: "passed" as const,
          runId: "run-1",
          commandId: "test-01",
        },
      ],
    };
    const history = [
      {
        runId: "run-1",
        iteration: 0,
        status: "completed" as const,
        headRef: "a".repeat(40),
        startedAt: "2026-12-25T10:00:00.000Z",
        commands: [
          {
            id: "test-01",
            command: "cargo test",
            status: "passed" as const,
            exitCode: 0,
            durationMs: 90_000,
            testSummary: { passed: 46, failed: 0, skipped: 1, source: "output" as const },
          },
        ],
      },
    ];
    expect(
      multiReviewTestStepText({ testing: testing({ outcome: "passed", tests, history }) }),
    ).toBe("Tests passed. 46 tests passed, 0 failed, 1 skipped. 1 suite passed. 90 seconds.");
    const gap = "It failed, and the cause is unclear.";
    expect(
      multiReviewTestStepText({
        testing: testing({
          outcome: "passed",
          tests: { ...tests, items: [{ ...tests.items[0]!, status: "failed", gap }] },
          history,
        }),
      }),
    ).toBe(
      "Tests need a look. 46 tests passed, 0 failed, 1 skipped. 1 without a pass needs a look. 90 seconds.",
    );
    expect(
      multiReviewTestStepText({
        testing: testing({
          outcome: "passed",
          tests: {
            ...tests,
            noTestsReason: "Only a rename.",
            items: [{ ...tests.items[0]!, kind: "check", runId: undefined, commandId: undefined }],
          },
        }),
      }),
    ).toBe("No tests ran. 1 check passed. Why no test ran: Only a rename.");
    expect(
      multiReviewTestStepText({ testing: testing({ outcome: "blocked", problem: "One failed." }) }),
    ).toBe("Tests are not passing. One failed.");
  });
});
