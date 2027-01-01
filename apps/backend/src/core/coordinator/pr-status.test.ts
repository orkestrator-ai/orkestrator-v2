import { describe, expect, test } from "bun:test";
import { pullRequestStateFromNotice } from "@orkestrator/protocol/coordinator";
import { toNodeEnvironmentSummary } from "@orkestrator/protocol/node-summaries";
import {
  coordinatorMergeTests,
  coordinatorPrFields,
  failedRequiredChecksMessage,
  prHeldReason,
  prKeyTag,
  prReadingFrom,
  pullRequestStatus,
  resolveFinishedStatus,
  summaryPrHealth,
  type CoordinatorPrReading,
} from "./pr-status.js";

const URL = "https://github.com/org/repo/pull/7";

function reading(change: Partial<CoordinatorPrReading> = {}): CoordinatorPrReading {
  return {
    prUrl: URL,
    prState: "open",
    hasMergeConflicts: false,
    mergeability: "clean",
    checkSummary: { passed: 3, total: 3, pending: 0 },
    viewerCanMerge: true,
    confirmed: true,
    recheckArmed: false,
    requireChecks: true,
    pipelineResult: null,
    mergeReport: [],
    ...change,
  };
}

/** Feed readings through the reducer as the observer does: a key is sent once. */
function run(readings: CoordinatorPrReading[]): string[] {
  let previous: string | undefined;
  const sent: string[] = [];
  for (const next of readings) {
    const result = pullRequestStatus(next, "env-1", previous);
    if (!result || result.status.key === previous) continue;
    if (result.wake) sent.push(result.status.state);
    previous = result.status.key;
  }
  return sent;
}

describe("pull request status", () => {
  test("the Work panel reads a follow's end from the key of its recorded notice", () => {
    const end = (change: Partial<CoordinatorPrReading>) =>
      pullRequestStateFromNotice(
        pullRequestStatus(reading(change), "env-1", undefined)!.status.key,
      );
    expect(end({ prState: "merged" })).toBe("merged");
    expect(end({ prState: "closed" })).toBe("closed");
    expect(end({})).toBeUndefined();
    expect(pullRequestStateFromNotice(undefined)).toBeUndefined();
  });

  test("an open pull request is held while only a person or a new commit moves it", () => {
    const pending = { passed: 1, total: 2, pending: 1 };
    const cases: Array<[Partial<CoordinatorPrReading>, ReturnType<typeof prHeldReason>]> = [
      [{ mergeability: "blocked" }, "blocked"],
      [{ mergeability: "blocked", requireChecks: false }, "blocked"],
      [{ mergeability: "unavailable", checkSummary: pending }, "draft"],
      [{ mergeability: "behind" }, "behind"],
      [{ viewerCanMerge: false }, "no-merge-permission"],
      // Checks still running settle it without anyone.
      [{ mergeability: "blocked", checkSummary: pending }, null],
      [{ mergeability: "unstable", checkSummary: pending }, null],
      // News of its own.
      [{}, null],
      [{ mergeability: "dirty" }, null],
      [{ prState: "merged" }, null],
      // Inconclusive: what was known stands.
      [{ confirmed: false }, undefined],
      [{ hasMergeConflicts: null, mergeability: null }, undefined],
      [{ prUrl: null }, undefined],
    ];
    for (const [change, held] of cases) expect(prHeldReason(reading(change))).toBe(held);
  });

  test("wakes once per state change, never for an unknown reading in between", () => {
    const pending = reading({
      mergeability: "blocked",
      checkSummary: { passed: 1, total: 3, pending: 2 },
    });
    expect(
      run([
        reading({ prUrl: null, prState: null }),
        reading({ hasMergeConflicts: null, mergeability: null, confirmed: false }),
        reading({ hasMergeConflicts: null, mergeability: null, confirmed: false }),
        reading({ hasMergeConflicts: true, mergeability: "dirty" }),
        reading({ hasMergeConflicts: true, mergeability: "dirty" }),
        pending,
        reading({ mergeability: "unstable", checkSummary: { passed: 1, total: 3, pending: 1 } }),
        pending,
        reading({ mergeability: "unstable", checkSummary: { passed: 2, total: 3, pending: 0 } }),
        // GitHub recomputing after a push is not a change.
        reading({ hasMergeConflicts: null, mergeability: "unknown", confirmed: false }),
        reading(),
        reading({ hasMergeConflicts: null, mergeability: "unknown" }),
        reading(),
        reading({ prState: "merged" }),
      ]),
    ).toEqual([
      "pr-opened",
      "pr-conflicts",
      "pr-checks-failed",
      "pr-checks-failed",
      "pr-ready",
      "pr-merged",
    ]);
  });

  test("only a required check failing wakes; GitHub not saying which counts every failure", () => {
    const optional = reading({
      mergeability: "unstable",
      checkSummary: { passed: 2, total: 3, pending: 0, requiredFailed: 0 },
    });
    const required = reading({
      mergeability: "blocked",
      checkSummary: { passed: 1, total: 3, pending: 0, requiredFailed: 1 },
    });
    expect(run([reading({ mergeability: "blocked", checkSummary: null }), optional])).toEqual([
      "pr-opened",
    ]);
    const quiet = pullRequestStatus(optional, "env-1", `opened:${prKeyTag(URL)}`)!;
    expect(quiet).toMatchObject({ wake: false, status: { state: "pr-open" } });
    expect(quiet.status.details.join("\n")).toContain("1 failed (0 required)");

    const failed = pullRequestStatus(required, "env-1", quiet.status.key)!;
    expect(failed).toMatchObject({
      wake: true,
      status: { state: "pr-checks-failed", headline: "has failing required checks" },
    });
    expect(failed.status.details.join("\n")).toContain("2 failed (1 required)");
    expect(failed.status.details.join("\n")).not.toContain("may not be required");

    // An older node, or GitHub not answering: every failing check counts.
    const unknown = pullRequestStatus(
      reading({ mergeability: "unstable", checkSummary: { passed: 2, total: 3, pending: 0 } }),
      "env-1",
      quiet.status.key,
    )!;
    expect(unknown.status).toMatchObject({
      state: "pr-checks-failed",
      headline: "has failing checks",
    });
    expect(unknown.status.details.join("\n")).toContain("1 failed (required unknown)");
    expect(unknown.status.details.join("\n")).toContain("A check failed (it may not be required)");
  });

  test("a first reading that already needs action carries the URL instead of opened", () => {
    const conflicts = pullRequestStatus(reading({ hasMergeConflicts: true }), "env-1", undefined)!;
    expect(conflicts.status.state).toBe("pr-conflicts");
    expect(conflicts.status.details[0]).toBe(`Pull request: ${URL}`);
    expect(conflicts.status.tools).toEqual([
      'get_environment { "environmentId": "env-1" }',
      'resolve_conflicts { "environmentId": "env-1" }',
    ]);
    expect(pullRequestStatus(reading(), "env-1", undefined)!.status.state).toBe("pr-ready");
  });

  test("closed and merged end the follow; every key names the PR", () => {
    const closed = pullRequestStatus(reading({ prState: "closed" }), "env-1", undefined)!;
    expect(closed.status).toMatchObject({ state: "pr-closed", terminal: true, tone: "info" });
    const merged = pullRequestStatus(reading({ prState: "merged" }), "env-1", undefined)!;
    expect(merged.status).toMatchObject({ state: "pr-merged", terminal: true, tone: "success" });
    const other = pullRequestStatus(
      reading({ prState: "merged", prUrl: `${URL}0` }),
      "env-1",
      undefined,
    )!;
    expect(other.status.key).not.toBe(merged.status.key);
  });

  test("ready needs the monitor's confirmation and the merge permission", () => {
    expect(
      pullRequestStatus(reading({ confirmed: false }), "env-1", `opened:${prKeyTag(URL)}`)?.status
        .state,
    ).toBeUndefined();
    expect(
      pullRequestStatus(reading({ viewerCanMerge: false }), "env-1", undefined)?.status.state,
    ).toBe("pr-opened");
  });

  test("a finished Resolve tab reports the state it left the PR in", () => {
    const resolve = { tabId: "agent-job-1", requestedAt: "2026-10-31T10:00:00Z" };
    const cleared = resolveFinishedStatus(reading(), "env-1", resolve, true);
    expect(cleared).toMatchObject({ state: "resolve-finished", tone: "success" });
    expect(cleared.headline).toContain("ready to merge");
    const still = resolveFinishedStatus(
      reading({ hasMergeConflicts: true, recheckArmed: true }),
      "env-1",
      resolve,
      false,
    );
    expect(still.headline).toContain("still conflicts");
    expect(still.tools).toContain('resolve_conflicts { "environmentId": "env-1" }');
    expect(still.details.join("\n")).toContain("had not rechecked");
    expect(still.key).toBe(cleared.key);
  });
});

describe("coordinator environment PR fields", () => {
  test("states and counts from the record and the monitor, nothing for a worker without a PR", () => {
    expect(coordinatorPrFields(prReadingFrom({ prUrl: null, prState: null }))).toEqual({});
    const fields = coordinatorPrFields(
      prReadingFrom(
        { prUrl: URL, prState: "open", hasMergeConflicts: false, prMergeability: "clean" },
        { prMonitorConfirmed: true, prCheckSummary: { passed: 2, total: 4, pending: 1 } },
      ),
    );
    expect(fields).toEqual({
      prHasMergeConflicts: false,
      prMergeability: "clean",
      prChecks: { passed: 2, failed: 1, requiredFailed: null, pending: 1, total: 4 },
      prReadyToMerge: false,
      prNotReadyReason: "checks-failing",
    });
    expect(
      coordinatorPrFields(
        prReadingFrom(
          { prUrl: URL, prState: "open", hasMergeConflicts: false, prMergeability: "clean" },
          { prMonitorConfirmed: true },
        ),
      ),
    ).toMatchObject({ prReadyToMerge: true, prChecks: null });
    // The relayed count survives the reading, clamped to the failing checks.
    expect(
      coordinatorPrFields(
        prReadingFrom(
          { prUrl: URL, prState: "open", hasMergeConflicts: false, prMergeability: "unstable" },
          {
            prMonitorConfirmed: true,
            prCheckSummary: { passed: 1, total: 3, pending: 0, requiredFailed: 5 },
          },
        ),
      ).prChecks,
    ).toEqual({ passed: 1, failed: 2, requiredFailed: 2, pending: 0, total: 3 });
  });

  test("a merge that waits for repeated tests says how far they are", () => {
    const since = "2027-01-01T10:00:00.000Z";
    const check = {
      status: "running",
      prUrl: URL,
      source: "merge-check",
      reason: "The affected tests are running.",
      since,
      tests: { done: 4, total: 9, running: 2, failed: 1, now: { name: "src/a.test.ts", since } },
    };
    const mergeTests = (result: unknown, required = false) =>
      coordinatorMergeTests(
        prReadingFrom(
          { prUrl: URL, prState: "open", prPipelineResult: result },
          { prRequireChecks: required },
        ),
      );
    expect(mergeTests(check)).toEqual({
      prMergeTests: {
        state: "running",
        startedAt: since,
        done: 4,
        running: 2,
        left: 3,
        total: 9,
        failed: 1,
        now: { name: "src/a.test.ts", since },
        reason: check.reason,
      },
    });
    // A check that waits for room, one on hold, and one of an older machine.
    expect(mergeTests({ ...check, tests: undefined })).toMatchObject({
      prMergeTests: { state: "waiting", reason: check.reason },
    });
    expect(
      mergeTests({ ...check, status: "failed", held: true, retryAt: since }).prMergeTests,
    ).toMatchObject({ state: "on-hold", retryAt: since });
    expect(mergeTests({ ...check, tests: { done: 4, total: 9 } }).prMergeTests).toMatchObject({
      done: 4,
      left: 5,
    });
    // Nothing waits: GitHub's checks decide, it ended, or the build itself still runs.
    expect(mergeTests(check, true)).toEqual({});
    expect(mergeTests({ ...check, status: "passed" })).toEqual({});
    expect(mergeTests({ ...check, source: "build-pipeline" })).toEqual({});
  });

  test("another node's row vouches only while that node is connected and current", () => {
    const row = {
      prState: "open",
      prHasMergeConflicts: false,
      prMergeability: "clean",
      prMonitorConfirmed: true,
    };
    const ready = (node: Record<string, unknown>) =>
      coordinatorPrFields(prReadingFrom(row, summaryPrHealth(node, row))).prReadyToMerge;
    expect(ready({ available: true, freshness: "current" })).toBe(true);
    expect(ready({ available: false, freshness: "current" })).toBe(false);
    expect(ready({ available: true, freshness: "stale" })).toBe(false);
  });

  test("another node's row keeps the pipeline result it relays without a pull request", () => {
    const fields = (status: "passed" | "failed") => {
      const row = toNodeEnvironmentSummary("bk_worker" as never, {
        id: "env-9",
        projectId: "project",
        name: "worker",
        status: "running",
        prUrl: URL,
        prState: "open",
        hasMergeConflicts: false,
        prMergeability: "clean",
        prPipelineResult: { status, prUrl: URL, source: "build-pipeline" },
      });
      expect(row!.prPipelineResult).not.toHaveProperty("prUrl");
      const relayed = { ...row, prMonitorConfirmed: true, prRequireChecks: false };
      return coordinatorPrFields(
        prReadingFrom(relayed, summaryPrHealth({ available: true, freshness: "current" }, relayed)),
      );
    };
    expect(fields("failed")).toMatchObject({ prReadyToMerge: false, prPipelineStatus: "failed" });
    expect(fields("passed")).toMatchObject({ prReadyToMerge: true, prPipelineStatus: "passed" });
    // A record's own result for an earlier pull request is still left out.
    const earlier = { status: "failed", prUrl: `${URL}1`, source: "build-pipeline" };
    expect(prReadingFrom({ prUrl: URL, prPipelineResult: earlier }).pipelineResult).toBeNull();
  });
});

describe("a machine that does not require checks", () => {
  const off = (change: Partial<CoordinatorPrReading> = {}) =>
    reading({ requireChecks: false, ...change });
  const result = (status: "passed" | "running" | "failed" | "untested", checkId?: string) => ({
    status,
    source: checkId ? ("merge-check" as const) : ("build-pipeline" as const),
    ...(checkId ? { checkId } : {}),
  });

  test("is told ready while GitHub's checks fail, are pending or never ran", () => {
    for (const checkSummary of [
      { passed: 1, total: 3, pending: 0, requiredFailed: 0 },
      { passed: 1, total: 3, pending: 2 },
      null,
    ]) {
      const status = pullRequestStatus(
        off({ mergeability: "unstable", checkSummary, pipelineResult: result("passed") }),
        "env-1",
        undefined,
      )!;
      expect(status).toMatchObject({ wake: true, status: { state: "pr-ready" } });
      expect(status.status.details.join("\n")).toContain("pipeline's own results decide");
    }
    expect(run([reading({ mergeability: "unstable", checkSummary: null })])).toEqual(["pr-opened"]);
  });

  test("a merge check in between makes ready news again, and its failure is told once", () => {
    const failed = off({
      pipelineResult: { ...result("failed", "check-2"), reason: "A test fails each time." },
    });
    expect(
      run([
        off({ pipelineResult: result("untested") }),
        off({ pipelineResult: result("running", "check-1") }),
        off({ pipelineResult: result("passed", "check-1") }),
        off({ pipelineResult: result("passed", "check-1") }),
        failed,
        failed,
      ]),
    ).toEqual(["pr-ready", "pr-ready", "pr-tests-failed"]);
    expect(pullRequestStatus(failed, "env-1", undefined)!.status.details.join("\n")).toContain(
      "A test fails each time.",
    );
  });

  test("a pipeline's own failure or work is not ready, and the pipeline reports it", () => {
    for (const status of ["failed", "running"] as const) {
      const value = pullRequestStatus(off({ pipelineResult: result(status) }), "env-1", undefined)!;
      expect(value.status.state).toBe("pr-opened");
    }
  });

  test("names the required checks that block it, once they are known", () => {
    const blocked = off({ mergeability: "blocked", pipelineResult: result("passed") });
    const opened = pullRequestStatus(blocked, "env-1", undefined)!;
    expect(opened.status.state).toBe("pr-opened");
    const named = pullRequestStatus(
      blocked,
      "env-1",
      opened.status.key,
      false,
      "“ci / lint” did not run.",
    )!;
    expect(named).toMatchObject({ wake: true, status: { state: "pr-required-checks" } });
    expect(named.status.details.join("\n")).toContain("“ci / lint” did not run.");
  });

  test("a required check that failed is told as the block, not as failed checks too", () => {
    const blocked = off({
      mergeability: "blocked",
      checkSummary: { passed: 1, total: 2, pending: 0, requiredFailed: 1 },
      pipelineResult: result("passed"),
    });
    const told = pullRequestStatus(blocked, "env-1", undefined)!.status.key;
    expect(pullRequestStatus(blocked, "env-1", told)!.wake).toBe(false);
    const message = failedRequiredChecksMessage(blocked);
    expect(message).toBe("A check that GitHub requires failed.");
    expect(pullRequestStatus(blocked, "env-1", told, false, message)).toMatchObject({
      wake: true,
      status: { state: "pr-required-checks" },
    });
    expect(failedRequiredChecksMessage(off())).toBeNull();
  });

  test("the merged notice carries the merge report, and the fields say what decides", () => {
    const merged = pullRequestStatus(
      off({ prState: "merged", mergeReport: ["Test gap: The installer."] }),
      "env-1",
      undefined,
    )!;
    expect(merged.status.details.join("\n")).toContain("Merge report: Test gap: The installer.");
    expect(coordinatorPrFields(off())).toMatchObject({
      prChecksRequired: false,
      prPipelineStatus: "none",
    });
    expect(coordinatorPrFields(reading())).not.toHaveProperty("prChecksRequired");
  });

  test("a machine that does not say keeps needing its checks", () => {
    const environment = { prUrl: URL, prState: "open", hasMergeConflicts: false };
    expect(prReadingFrom(environment).requireChecks).toBe(true);
    expect(prReadingFrom(environment, { prRequireChecks: false }).requireChecks).toBe(false);
  });
});
