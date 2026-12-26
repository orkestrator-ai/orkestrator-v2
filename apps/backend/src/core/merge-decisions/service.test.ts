import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  buildPipelineRecord,
  finishedTests,
  MergeHarness,
  PR_URL,
  sha,
  testItem,
} from "./merge-test-support.js";
import {
  MERGE_CHECK_MAX_ERRORS,
  MERGE_CHECK_MAX_WAIT_MS,
  MERGE_CHECK_RESTART_MS,
  MERGE_CHECK_RETRY_MS,
  NOT_TESTED_REPORT,
} from "./service.js";

let harness: MergeHarness;
beforeEach(() => {
  harness = new MergeHarness();
});
afterEach(() => harness.service.stop());

/** The pipeline's test list affected by the commits it did not test. */
const affected = (file = "src/app.test.ts") => {
  harness.repo.affected = [{ from: sha("a"), file, via: "src/app.ts" }];
};
const ranFiles = () =>
  harness.repo.ran.map(({ command }) => command).filter((command) => command.includes(".test.ts"));

describe("who decides", () => {
  test("GitHub's checks decide while the setting is on or was never set", async () => {
    for (const value of [true, undefined]) {
      harness.requireChecks = value;
      expect(await harness.decide()).toEqual({ kind: "checks-required" });
    }
    expect(harness.calls).toEqual([]);
  });

  test("off, a passed pipeline merges at once when the target changed nothing relevant", async () => {
    harness.changes = { ...harness.changes, changedFiles: ["docs/other.md"] };
    expect(await harness.decide()).toEqual({ kind: "ready", report: [] });
    expect(harness.repo.ran).toEqual([]);
    expect(harness.check).toBeUndefined();
  });

  test("off, a pull request no pipeline tested merges and says so", async () => {
    harness.pipelines = [];
    expect(await harness.decide()).toEqual({ kind: "ready", report: [NOT_TESTED_REPORT] });
  });

  test("a working, failed or cancelled pipeline holds the merge with its reason", async () => {
    for (const [change, reason] of [
      [{ phase: "reviewing" }, "still working"],
      [{ phase: "paused" }, "paused"],
      [{ phase: "failed" }, "did not end successfully"],
    ] as const) {
      harness.pipelines = [buildPipelineRecord(change)];
      expect(await harness.decide()).toEqual({
        kind: "refused",
        reason: expect.stringContaining(reason),
      });
    }
    expect(harness.check).toBeUndefined();
  });

  test("another pull request on the environment is refused", async () => {
    harness.environment.prUrl = "https://github.com/acme/repo/pull/8";
    expect(await harness.decide()).toMatchObject({ kind: "refused" });
  });

  test("test gaps and failures the target has too are reported and do not hold it", async () => {
    harness.pipelines = [
      buildPipelineRecord({
        changeTests: finishedTests(
          [
            testItem("src/app.test.ts"),
            testItem("src/old.test.ts", { status: "failed", verdict: "unrelated" }),
            testItem("bun run e2e", {
              kind: "command",
              status: "unfinished",
              detail: "No browser.",
            }),
          ],
          { notCovered: ["The Windows installer."] },
        ),
      }),
    ];
    const decision = await harness.decide();
    expect(decision.kind).toBe("ready");
    const report = (decision as { report: string[] }).report.join("\n");
    expect(report).toContain("Test gap: The Windows installer.");
    expect(report).toContain("`src/old.test.ts` fails, but not because of this change.");
    expect(report).toContain("`bun run e2e` gave no result: No browser.");
  });

  test("a target branch that cannot be compared is named and does not hold it", async () => {
    harness.compareError = new Error("offline");
    expect(await harness.decide()).toEqual({
      kind: "ready",
      report: ["The latest target branch could not be compared with this change."],
    });
  });
});

describe("commits the pipeline did not test", () => {
  test("only the affected tests run first, then the pull request merges", async () => {
    harness.pipelines = [
      buildPipelineRecord({
        changeTests: finishedTests([testItem("src/app.test.ts"), testItem("src/other.test.ts")]),
      }),
    ];
    affected();
    harness.monitored = sha("b");
    expect(await harness.decide(sha("b"))).toEqual({
      kind: "testing",
      reason: "The pull request has commits the pipeline did not test.",
    });
    expect(harness.environment.prPipelineResult?.status).not.toBe("passed");
    expect(await harness.decide(sha("b"))).toMatchObject({ kind: "testing" });
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed", headSha: sha("b") });
    expect(ranFiles()).toEqual(["bun test src/app.test.ts"]);
    expect(harness.ended).toEqual(["env-1"]);
    expect(harness.environment.prPipelineResult).toMatchObject({
      status: "passed",
      source: "merge-check",
      headSha: sha("b"),
    });
    expect(await harness.decide(sha("b"))).toEqual({ kind: "ready", report: [] });
    // The build's own record stays as it ended.
    expect(harness.pipelines[0]!.changeTests!.headRef).toBe(sha("a"));
  });

  test("a check goes on after a restart", async () => {
    affected();
    await harness.decide(sha("b"));
    await harness.service.pass("env-1");
    harness.service.stop();
    harness.timers.length = 0;
    harness.service = harness.create();
    await harness.service.start();
    expect(harness.timers.map((timer) => timer.delayMs)).toContain(0);
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed" });
    expect(ranFiles()).toHaveLength(1);
  });

  test("a workspace with unpushed commits blocks it, and a later attempt starts again", async () => {
    harness.checkoutError = "The workspace has changes that are not committed.";
    await harness.decide(sha("b"));
    expect(await harness.finishCheck()).toMatchObject({ outcome: "blocked" });
    harness.monitored = sha("b");
    await harness.service.refresh("env-1");
    // It says nothing about the change, so the pull request does not read as failed.
    expect(harness.environment.prPipelineResult?.status).toBe("untested");
    expect(await harness.decide(sha("b"))).toEqual({
      kind: "refused",
      reason: "The workspace has changes that are not committed.",
    });
    harness.checkoutError = null;
    harness.now += MERGE_CHECK_RESTART_MS;
    expect(await harness.decide(sha("b"))).toMatchObject({ kind: "testing" });
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed" });
  });

  test("it waits while an agent uses the workspace, but not without end", async () => {
    harness.busy = true;
    await harness.decide(sha("b"));
    await harness.service.pass("env-1");
    expect(harness.timers.at(-1)?.delayMs).toBe(MERGE_CHECK_RETRY_MS);
    expect(harness.check?.status).toBe("running");
    harness.now += MERGE_CHECK_MAX_WAIT_MS;
    await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({ status: "finished", outcome: "blocked" });
  });

  test("a step that keeps failing ends the check instead of trying for ever", async () => {
    harness.repo.intercept = () => {
      throw new Error("runner unavailable");
    };
    await harness.decide(sha("b"));
    for (let count = 0; count < MERGE_CHECK_MAX_ERRORS; count += 1)
      await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({
      status: "finished",
      outcome: "blocked",
      reason: "The affected tests could not run: runner unavailable",
    });
  });
});

describe("a failure is settled with evidence", () => {
  test("one that repeats and passes on the target is the change's, and holds the merge", async () => {
    affected();
    harness.repo.outcomes.set("src/app.test.ts", "failed");
    harness.repo.passOnTarget.add("src/app.test.ts");
    harness.monitored = sha("b");
    await harness.decide(sha("b"));
    const check = await harness.finishCheck();
    expect(check).toMatchObject({
      outcome: "failed",
      settled: [{ target: "src/app.test.ts", result: "repeats" }],
    });
    expect(check.reason).toContain("not on the target branch, so the change causes it");
    expect(check.tests!.items[0]).toMatchObject({ status: "failed", verdict: "related" });
    // With the affected tests, then once more alone.
    expect(ranFiles()).toEqual(["bun test src/app.test.ts", "bun test src/app.test.ts"]);
    expect(harness.environment.prPipelineResult).toMatchObject({ status: "failed" });
    expect(await harness.decide(sha("b"))).toMatchObject({ kind: "refused" });
    // Not even much later without a new commit.
    harness.now += 24 * 60 * 60_000;
    expect(await harness.decide(sha("b"))).toMatchObject({ kind: "refused" });
  });

  test("one that passes alone is unreliable: reported, not held", async () => {
    affected();
    harness.repo.nextOutcomes.set("src/app.test.ts", ["failed", "passed"]);
    await harness.decide(sha("b"));
    expect(await harness.finishCheck()).toMatchObject({
      outcome: "passed",
      settled: [{ target: "src/app.test.ts", result: "unreliable" }],
    });
    expect(await harness.decide(sha("b"))).toEqual({
      kind: "ready",
      report: ["Unreliable test: `src/app.test.ts` failed, then passed when it ran alone."],
    });
  });

  test("one the target branch has too does not hold it", async () => {
    affected();
    harness.repo.outcomes.set("src/app.test.ts", "failed-on-target");
    await harness.decide(sha("b"));
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed" });
    expect(await harness.decide(sha("b"))).toMatchObject({
      kind: "ready",
      report: ["`src/app.test.ts` fails, but not because of this change."],
    });
  });

  test("a failure the pipeline left open runs again before the merge", async () => {
    harness.pipelines = [
      buildPipelineRecord({
        changeTests: finishedTests([
          testItem("src/app.test.ts", { status: "failed", verdict: "undetermined" }),
        ]),
      }),
    ];
    expect(await harness.decide()).toMatchObject({ kind: "testing" });
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed" });
    expect(await harness.decide()).toMatchObject({ kind: "ready" });
  });
});

describe("a target branch that moved", () => {
  const relevant = () => {
    harness.changes = {
      ...harness.changes,
      changedFiles: ["src/shared.ts"],
      used: { file: "src/shared.ts", use: "imported", by: "src/app.ts" },
    };
  };

  test("is merged in and the affected tests run before the merge", async () => {
    relevant();
    affected();
    expect(await harness.decide()).toEqual({
      kind: "testing",
      reason:
        "The target branch changed src/shared.ts, which src/app.ts uses. It is merged in and the affected tests run again.",
    });
    expect(await harness.finishCheck()).toMatchObject({
      outcome: "passed",
      headSha: sha("c"),
      mergedFrom: sha("a"),
    });
    expect(harness.calls.filter((call) => call.startsWith("merge "))).toEqual(["merge main f"]);
    expect(harness.repo.ran.every((run) => run.head === sha("c"))).toBe(true);
    // GitHub still shows the old commit for a moment.
    expect(await harness.decide()).toMatchObject({ kind: "testing" });
    harness.changes = { ...harness.changes, changedFiles: [], used: null };
    expect(await harness.decide(sha("c"))).toEqual({ kind: "ready", report: [] });
    // No new review or build took part.
    expect(harness.calls.filter((call) => /launch|create_build|multi_review/.test(call))).toEqual(
      [],
    );
  });

  test("a conflict goes to the existing conflict step", async () => {
    relevant();
    harness.merged = null;
    await harness.decide();
    expect(await harness.finishCheck()).toMatchObject({
      outcome: "conflict",
      reason: expect.stringContaining("conflicts with this pull request"),
    });
    expect(harness.repo.ran).toEqual([]);
    expect(await harness.decide()).toMatchObject({ kind: "refused" });
  });

  test("a suite the pipeline ran counts when the project's rules say it covers the change", async () => {
    harness.pipelines = [
      buildPipelineRecord({
        changeTests: finishedTests([testItem("mise run e2e", { kind: "command" })]),
      }),
    ];
    harness.changes = {
      ...harness.changes,
      changedFiles: ["apps/web/page.tsx"],
      config: {
        rules: JSON.stringify({ suites: [{ command: "mise run e2e", when: ["apps/web/**"] }] }),
        scheduler: null,
      },
    };
    expect(await harness.decide()).toMatchObject({
      kind: "testing",
      reason: expect.stringContaining("`mise run e2e` covers"),
    });
  });
});

describe("the stored result", () => {
  test("follows the pipeline, the pull request's commit and the check", async () => {
    await harness.service.refresh("env-1");
    expect(harness.environment.prPipelineResult).toEqual({
      status: "passed",
      prUrl: PR_URL,
      source: "build-pipeline",
      headSha: sha("a"),
    });
    harness.monitored = sha("b");
    await harness.service.refresh("env-1");
    expect(harness.environment.prPipelineResult?.status).toBe("untested");
    harness.pipelines = [];
    await harness.service.refresh("env-1");
    expect(harness.environment.prPipelineResult).toBeNull();
  });

  test("a stopped service starts nothing", async () => {
    harness.service.stop();
    await harness.service.start();
    await harness.service.refresh("env-1");
    expect(harness.changeListeners.size).toBe(0);
    expect(harness.environment.prPipelineResult).toBeUndefined();
  });
});
