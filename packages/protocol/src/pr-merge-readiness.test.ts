import { describe, expect, test } from "bun:test";
import {
  evaluatePrMergeReadiness,
  isPrMergeability,
  isPrMonitorPolled,
  isPrReadingConfirmedByMonitor,
  isPrReadyToMerge,
  mergeabilityFromMergeStateStatus,
  parsePrPipelineResult,
  parseRelayedPrPipelineResult,
  PR_MERGEABILITY_VALUES,
  type PrMergeReadinessSignals,
} from "./pr-merge-readiness.js";
import type { PrMonitorEnvironmentState } from "./pr-monitor.js";

function ready(overrides: Partial<PrMergeReadinessSignals> = {}): PrMergeReadinessSignals {
  return {
    prState: "open",
    hasMergeConflicts: false,
    mergeability: "clean",
    checkSummary: { passed: 3, total: 3, pending: 0 },
    fresh: true,
    ...overrides,
  };
}

describe("evaluatePrMergeReadiness", () => {
  test("an open, clean, conflict-free PR with passing checks is ready", () => {
    expect(evaluatePrMergeReadiness(ready())).toEqual({ ready: true });
    expect(isPrReadyToMerge(ready())).toBe(true);
  });

  test("a missing rollup does not veto a clean merge state", () => {
    // GitHub's merge state already accounts for required checks; the rollup is
    // fetched separately and some tokens cannot read it.
    expect(isPrReadyToMerge(ready({ checkSummary: null }))).toBe(true);
    expect(isPrReadyToMerge(ready({ checkSummary: undefined }))).toBe(true);
    expect(isPrReadyToMerge(ready({ checkSummary: { passed: 0, total: 0, pending: 0 } }))).toBe(
      true,
    );
  });

  test.each([
    ["stale mirror", { fresh: false }, "stale"],
    ["no pull request", { prState: null }, "no-pull-request"],
    ["unknown pull request", { prState: undefined }, "no-pull-request"],
    ["merged", { prState: "merged" }, "not-open"],
    ["closed", { prState: "closed" }, "not-open"],
    ["conflicting", { hasMergeConflicts: true }, "conflicts"],
    ["mergeable not yet computed", { hasMergeConflicts: null }, "mergeability-unknown"],
    ["older backend without the field", { hasMergeConflicts: undefined }, "mergeability-unknown"],
    ["merge state dirty", { mergeability: "dirty" }, "conflicts"],
    ["draft", { mergeability: "unavailable" }, "draft"],
    ["review or required check outstanding", { mergeability: "blocked" }, "blocked"],
    ["behind a base that must be up to date", { mergeability: "behind" }, "behind"],
    ["a non-required check failing or running", { mergeability: "unstable" }, "checks-not-passing"],
    ["merge state still computing", { mergeability: "unknown" }, "mergeability-unknown"],
    ["no merge state recorded", { mergeability: null }, "mergeability-unknown"],
    ["older backend without a merge state", { mergeability: undefined }, "mergeability-unknown"],
    [
      "a failing check in the rollup",
      { checkSummary: { passed: 2, total: 3, pending: 0 } },
      "checks-failing",
    ],
    [
      "a pending check in the rollup",
      { checkSummary: { passed: 2, total: 3, pending: 1 } },
      "checks-pending",
    ],
  ] as const)("%s is not ready", (_label, overrides, reason) => {
    const signals = ready(overrides as Partial<PrMergeReadinessSignals>);
    expect(evaluatePrMergeReadiness(signals)).toEqual({ ready: false, reason });
    expect(isPrReadyToMerge(signals)).toBe(false);
  });

  test("staleness wins over every other signal", () => {
    expect(
      evaluatePrMergeReadiness(ready({ fresh: false, prState: "merged", mergeability: "dirty" })),
    ).toEqual({ ready: false, reason: "stale" });
  });

  test("a credential without push, maintain or admin is not ready", () => {
    expect(evaluatePrMergeReadiness(ready({ viewerCanMerge: false }))).toEqual({
      ready: false,
      reason: "no-merge-permission",
    });
  });

  test("an unknown merge permission does not veto", () => {
    // A cold cache or an older backend must not hide every shimmer.
    expect(isPrReadyToMerge(ready({ viewerCanMerge: null }))).toBe(true);
    expect(isPrReadyToMerge(ready({ viewerCanMerge: undefined }))).toBe(true);
    expect(isPrReadyToMerge(ready({ viewerCanMerge: true }))).toBe(true);
  });

  test("conflicts and failing checks still read as such without merge permission", () => {
    expect(
      evaluatePrMergeReadiness(ready({ viewerCanMerge: false, hasMergeConflicts: true })),
    ).toEqual({ ready: false, reason: "conflicts" });
    expect(
      evaluatePrMergeReadiness(
        ready({ viewerCanMerge: false, checkSummary: { passed: 1, total: 2, pending: 0 } }),
      ),
    ).toEqual({ ready: false, reason: "checks-failing" });
  });

  test("a failing check is reported before a pending one", () => {
    expect(
      evaluatePrMergeReadiness(ready({ checkSummary: { passed: 1, total: 3, pending: 1 } })),
    ).toEqual({ ready: false, reason: "checks-failing" });
  });

  test("without required checks, failing and pending non-required checks do not block", () => {
    const relaxed = { requireChecks: false } as const;
    expect(isPrReadyToMerge(ready({ ...relaxed, mergeability: "unstable" }))).toBe(true);
    expect(
      isPrReadyToMerge(ready({ ...relaxed, checkSummary: { passed: 1, total: 3, pending: 1 } })),
    ).toBe(true);
    // Only an explicit `false` relaxes the rule.
    expect(evaluatePrMergeReadiness(ready({ mergeability: "unstable" }))).toEqual({
      ready: false,
      reason: "checks-not-passing",
    });
  });

  test("a check the build left failing counts whoever decides", () => {
    const failed = { status: "failed", source: "build-pipeline", headSha: "a".repeat(40) } as const;
    for (const requireChecks of [true, false, undefined])
      expect(evaluatePrMergeReadiness(ready({ requireChecks, pipelineResult: failed }))).toEqual({
        ready: false,
        reason: "pipeline-failed",
      });
    // A build that did not end well names no commit, and GitHub's checks decide over it.
    const { headSha: _none, ...ended } = failed;
    expect(isPrReadyToMerge(ready({ pipelineResult: ended }))).toBe(true);
    expect(isPrReadyToMerge(ready({ requireChecks: false, pipelineResult: ended }))).toBe(false);
  });

  test("without required checks, GitHub's own blocks still apply", () => {
    const relaxed = { requireChecks: false } as const;
    expect(evaluatePrMergeReadiness(ready({ ...relaxed, mergeability: "blocked" }))).toEqual({
      ready: false,
      reason: "blocked",
    });
    expect(evaluatePrMergeReadiness(ready({ ...relaxed, hasMergeConflicts: true }))).toEqual({
      ready: false,
      reason: "conflicts",
    });
    expect(evaluatePrMergeReadiness(ready({ ...relaxed, viewerCanMerge: false }))).toEqual({
      ready: false,
      reason: "no-merge-permission",
    });
  });
});

describe("mergeabilityFromMergeStateStatus", () => {
  test.each([
    ["CLEAN", "clean"],
    ["HAS_HOOKS", "clean"],
    ["BLOCKED", "blocked"],
    ["DIRTY", "dirty"],
    ["BEHIND", "behind"],
    ["UNSTABLE", "unstable"],
    ["DRAFT", "unavailable"],
    ["UNKNOWN", "unknown"],
    ["SOMETHING_NEW", "unknown"],
    ["clean", "clean"],
  ] as const)("maps %s to %s", (status, expected) => {
    expect(mergeabilityFromMergeStateStatus(status, false)).toBe(expected);
  });

  test("a draft is unavailable whatever the merge state says", () => {
    expect(mergeabilityFromMergeStateStatus("CLEAN", true)).toBe("unavailable");
    expect(mergeabilityFromMergeStateStatus(undefined, true)).toBe("unavailable");
  });

  test("no merge state is recorded as unobserved, not guessed", () => {
    expect(mergeabilityFromMergeStateStatus(undefined, undefined)).toBeNull();
    expect(mergeabilityFromMergeStateStatus(null, false)).toBeNull();
    expect(mergeabilityFromMergeStateStatus(42, false)).toBeNull();
  });
});

describe("isPrMergeability", () => {
  test("accepts every known value and rejects anything else", () => {
    for (const value of PR_MERGEABILITY_VALUES) expect(isPrMergeability(value)).toBe(true);
    expect(isPrMergeability("CLEAN")).toBe(false);
    expect(isPrMergeability("")).toBe(false);
    expect(isPrMergeability(null)).toBe(false);
    expect(isPrMergeability(1)).toBe(false);
  });
});

describe("isPrReadingConfirmedByMonitor", () => {
  const environment = {
    prUrl: "https://github.com/o/r/pull/1",
    prState: "open" as const,
    hasMergeConflicts: false,
    environmentType: "containerized",
    status: "running",
  };

  function monitor(overrides: Partial<PrMonitorEnvironmentState> = {}): PrMonitorEnvironmentState {
    return {
      environmentId: "env-1",
      mode: "normal",
      checkInProgress: false,
      consecutiveErrors: 0,
      lastCheckAt: "2026-10-30T00:00:00.000Z",
      lastSuccessfulCheckAt: "2026-10-30T00:00:00.000Z",
      prUrl: environment.prUrl,
      prState: "open",
      hasMergeConflicts: false,
      checkSummary: null,
      ...overrides,
    };
  }

  test("a current-lifetime answer that agrees with the persisted reading confirms it", () => {
    expect(isPrReadingConfirmedByMonitor(environment, monitor())).toBe(true);
  });

  test.each([
    ["no monitor entry", null],
    ["no answered check since start or resume", monitor({ lastSuccessfulCheckAt: null })],
    ["an older backend without the field", monitor({ lastSuccessfulCheckAt: undefined })],
    ["the latest check failed", monitor({ consecutiveErrors: 1 })],
    ["a different PR", monitor({ prUrl: "https://github.com/o/r/pull/2" })],
    ["a different state", monitor({ prState: "merged" })],
    ["different conflicts", monitor({ hasMergeConflicts: true })],
    ["no PR at all", monitor({ prUrl: null })],
  ] as const)("not confirmed with %s", (_label, state) => {
    expect(isPrReadingConfirmedByMonitor(environment, state)).toBe(false);
  });

  test("a stopped container cannot be polled, so it is never confirmed", () => {
    expect(isPrReadingConfirmedByMonitor({ ...environment, status: "stopped" }, monitor())).toBe(
      false,
    );
    expect(isPrMonitorPolled("local", "stopped")).toBe(true);
  });

  test("unknown conflicts are never confirmed", () => {
    expect(
      isPrReadingConfirmedByMonitor(
        { ...environment, hasMergeConflicts: null },
        monitor({ hasMergeConflicts: null }),
      ),
    ).toBe(false);
  });
});

describe("the pipeline's result", () => {
  const failing = { mergeability: "unstable", checkSummary: { passed: 1, total: 3, pending: 1 } };
  const off = (status?: "passed" | "running" | "failed" | "untested") =>
    evaluatePrMergeReadiness(
      ready({
        ...(failing as Partial<PrMergeReadinessSignals>),
        requireChecks: false,
        pipelineResult: status ? { status } : null,
      }),
    );

  test("decides while checks are not required, and nothing tested does not hold it", () => {
    expect(off("passed")).toEqual({ ready: true });
    expect(off("untested")).toEqual({ ready: true });
    expect(off()).toEqual({ ready: true });
    expect(off("running")).toEqual({ ready: false, reason: "pipeline-running" });
    expect(off("failed")).toEqual({ ready: false, reason: "pipeline-failed" });
  });

  test("is ignored while checks are required", () => {
    expect(isPrReadyToMerge(ready({ pipelineResult: { status: "failed" } }))).toBe(true);
    expect(
      isPrReadyToMerge(
        ready({
          ...(failing as Partial<PrMergeReadinessSignals>),
          pipelineResult: { status: "passed" },
        }),
      ),
    ).toBe(false);
  });

  test("a stored value is read only when it is whole", () => {
    const value = {
      status: "failed",
      prUrl: "https://github.com/o/r/pull/1",
      source: "merge-check",
      headSha: "a".repeat(40),
      checkId: "check-1",
      reason: "A test fails.",
    };
    expect(parsePrPipelineResult({ ...value, extra: "dropped" })).toEqual(value as never);
    const update = { ...value, mergedFrom: "b".repeat(40), held: true };
    expect(parsePrPipelineResult(update)).toEqual(update as never);
    expect(parsePrPipelineResult({ ...value, mergedFrom: "short", held: "yes" })).toEqual(
      value as never,
    );
    expect(parsePrPipelineResult({ ...value, headSha: "short", checkId: "a b" })).toEqual({
      status: "failed",
      prUrl: value.prUrl,
      source: "merge-check",
      reason: value.reason,
    });
    const progress = {
      ...value,
      since: "2026-12-26T10:00:00.000Z",
      tests: { done: 3, total: 12 },
      retryAt: "2026-12-26T10:05:00.000Z",
    };
    expect(parsePrPipelineResult(progress)).toEqual(progress as never);
    const detailed = {
      ...progress,
      tests: {
        done: 3,
        total: 12,
        running: 2,
        failed: 1,
        now: { name: "src/app.test.ts", since: "2026-12-26T10:01:00.000Z" },
      },
    };
    expect(parsePrPipelineResult(detailed)).toEqual(detailed as never);
    // What cannot be read is left out, and the counts stay.
    expect(
      parsePrPipelineResult({
        ...progress,
        tests: { done: 3, total: 12, running: 10, failed: -1, now: { name: " " } },
      }),
    ).toEqual(progress as never);
    for (const tests of [{ done: 3 }, { done: 13, total: 12 }, { done: -1, total: 2 }, "3 of 12"])
      expect(parsePrPipelineResult({ ...value, tests, since: "a while ago", retryAt: 5 })).toEqual(
        value as never,
      );
    for (const broken of [
      null,
      "passed",
      { ...value, status: "ok" },
      { ...value, prUrl: "" },
      { ...value, source: "ci" },
    ])
      expect(parsePrPipelineResult(broken)).toBeNull();
  });

  test("a relayed result reads without a pull request, and one that names one does not", () => {
    const relayed = { status: "failed", source: "build-pipeline" };
    expect(parseRelayedPrPipelineResult(relayed)).toEqual(relayed as never);
    expect(parseRelayedPrPipelineResult({ ...relayed, prUrl: "https://x/pull/1" })).toBeNull();
    for (const broken of [null, "failed", { ...relayed, status: "ok" }])
      expect(parseRelayedPrPipelineResult(broken)).toBeNull();
  });
});
