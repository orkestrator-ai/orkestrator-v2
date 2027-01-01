/** GitHub's passed checks in place of the affected tests, and what they never do. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PrMonitorEnvironmentState } from "@orkestrator/protocol/pr-monitor";
import { PrAutoMergeController } from "../git/pr-auto-merge.js";
import {
  CHECKS_ASK_MS,
  CHECKS_ASK_PASSED_MS,
  GitHubChecks,
  type GitHubChecksReading,
  SPARED_REPORT,
} from "./github-checks.js";
import {
  buildPipelineRecord,
  finishedTests,
  MergeHarness,
  PR_URL,
  sha,
  testItem,
} from "./merge-test-support.js";
import { MERGE_CHECK_HOLD_MS, mergeReport } from "./service.js";

let harness: MergeHarness;
beforeEach(() => {
  harness = new MergeHarness();
  harness.pipelines = [
    buildPipelineRecord({
      changeTests: finishedTests([testItem("src/app.test.ts"), testItem("src/other.test.ts")]),
    }),
  ];
  harness.repo.affected = [{ from: sha("a"), file: "src/app.test.ts", via: "src/app.ts" }];
  // The pull request got a commit its pipeline did not test.
  harness.monitored = sha("b");
});
afterEach(() => harness.service.stop());

const NEW = sha("b");
const pass = () => {
  harness.githubChecks = () => ({ state: "passed" });
};
const starts = () =>
  harness.calls.filter((command) => command === "start_review_validation").length;
const cancels = () =>
  harness.calls.filter((command) => command === "cancel_review_validation").length;
const READY = { kind: "ready", report: [SPARED_REPORT] };
const FAILED_BEFORE =
  "`src/app.test.ts` failed here before GitHub's checks passed, and did not run again.";
const failingPipeline = () =>
  buildPipelineRecord({
    changeTests: finishedTests([testItem("src/app.test.ts", { status: "failed" })]),
  });

/** A check whose tests run and do not end by themselves. */
async function runningTests() {
  harness.repo.holdRuns = true;
  await harness.decide(NEW);
  await harness.service.pass("env-1");
  await harness.service.pass("env-1");
  expect(starts()).toBe(1);
  expect(harness.check).toMatchObject({ status: "running", headSha: NEW });
}

describe("before any test ran", () => {
  test("they count as the test of the newer commits", async () => {
    pass();
    expect(await harness.decide(NEW)).toEqual(READY as never);
    expect(harness.checkReads).toEqual([NEW]);
    expect(harness.check).toBeUndefined();
    expect(harness.repo.ran).toEqual([]);
  });

  test("anything less runs the affected tests, which then decide alone", async () => {
    for (const answer of [{ state: "other" } as const, new Error("gh: HTTP 502")]) {
      const own = new MergeHarness();
      own.repo.affected = harness.repo.affected;
      own.githubChecks = () => answer;
      try {
        expect(await own.decide(NEW)).toEqual({
          kind: "testing",
          reason: "The pull request has commits the pipeline did not test.",
        });
        expect(await own.finishCheck()).toMatchObject({ outcome: "passed" });
        expect(own.check).not.toHaveProperty("spared");
        // GitHub's checks still have not passed, and hold nothing.
        expect(await own.decide(NEW)).toEqual({ kind: "ready", report: [] });
      } finally {
        own.service.stop();
      }
    }
  });

  test("a failed or working pipeline is not helped by them", async () => {
    pass();
    for (const phase of ["failed", "reviewing", "paused"] as const) {
      harness.pipelines = [buildPipelineRecord({ phase })];
      expect(await harness.decide(NEW)).toMatchObject({ kind: "refused" });
    }
    expect(harness.checkReads).toEqual([]);
  });

  test("they do not explain a failure the pipeline left open", async () => {
    pass();
    harness.pipelines = [failingPipeline()];
    for (const head of [sha("a"), NEW])
      expect(await harness.decide(head)).toMatchObject({ kind: "testing" });
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed" });
    expect(harness.check).not.toHaveProperty("checksCanSpare");
    expect(harness.repo.ran.map(({ command }) => command)).toContain("bun test src/app.test.ts");
    expect(harness.checkReads).toEqual([]);
  });

  test("they add nothing to a pass for a commit nobody knows", async () => {
    pass();
    harness.pipelines = [
      buildPipelineRecord({
        changeTests: finishedTests([testItem("src/app.test.ts")], { headRef: undefined }),
      }),
    ];
    await runningTests();
    harness.now += CHECKS_ASK_MS;
    await harness.service.pass("env-1");
    expect(await harness.decide(NEW)).toMatchObject({ kind: "testing" });
    expect(harness.check).toMatchObject({ status: "running" });
    expect(harness.checkReads).toEqual([]);
    harness.repo.holdRuns = false;
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed", headSha: NEW });
    expect(harness.check).not.toHaveProperty("spared");
    // These tests passed for a known commit, which the next one's checks add to.
    harness.monitored = sha("d");
    expect(await harness.decide(sha("d"))).toEqual(READY as never);
  });

  test("they do not clear a failure found here for the same commit", async () => {
    harness.repo.outcomes.set("src/app.test.ts", "failed");
    await harness.decide(NEW);
    expect(await harness.finishCheck()).toMatchObject({ outcome: "failed" });
    pass();
    expect(await harness.decide(NEW)).toMatchObject({ kind: "refused", cause: "failed" });
  });

  test("a check that passed only just now is waited for, without starting a test", async () => {
    harness.githubChecks = () => ({ state: "unsettled", waitMs: 20_000 });
    expect(await harness.decide(NEW)).toMatchObject({ kind: "testing" });
    await harness.service.pass("env-1");
    expect(harness.timers.at(-1)?.delayMs).toBe(20_000);
    expect(harness.environment.prPipelineResult).toMatchObject({
      status: "running",
      reason: expect.stringContaining("passed only just now"),
    });
    harness.now += 20_000;
    pass();
    await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({ outcome: "passed", spared: true });
    expect(await harness.decide(NEW)).toEqual(READY as never);
    expect(starts()).toBe(0);

    // A job that did follow brings the tests back.
    const next = sha("d");
    harness.monitored = next;
    harness.githubChecks = () => ({ state: "unsettled", waitMs: 20_000 });
    await harness.decide(next);
    await harness.service.pass("env-1");
    harness.now += 20_000;
    harness.githubChecks = () => ({ state: "other" });
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed", headSha: next });
    expect(harness.repo.ran.length).toBeGreaterThan(0);
  });
});

describe("while the tests run", () => {
  test("they stop the run and everything it started, and the merge goes on", async () => {
    await runningTests();
    pass();
    harness.monitoredPassed = true;
    harness.now += CHECKS_ASK_PASSED_MS;
    await harness.service.pass("env-1");
    expect(cancels()).toBe(1);
    expect(harness.check).toMatchObject({ status: "finished", outcome: "passed", spared: true });
    expect(harness.check).not.toHaveProperty("validationRun");
    expect(harness.ended).toEqual(["env-1"]);
    expect(harness.environment.prPipelineResult).toMatchObject({ status: "passed", headSha: NEW });
    expect(await harness.decide(NEW)).toEqual(READY as never);
  });

  test("the monitor's reading ends it at once, and a merge attempt does too", async () => {
    await harness.service.start();
    await runningTests();
    pass();
    harness.monitoredPassed = true;
    harness.now += CHECKS_ASK_PASSED_MS;
    for (const listener of harness.monitorListeners) listener("env-1");
    expect(harness.timers.at(-1)?.delayMs).toBe(0);
    expect(await harness.decide(NEW)).toEqual(READY as never);
    expect(cancels()).toBe(1);
  });

  test("a run that could not be stopped is followed as before, and stopped at the next try", async () => {
    await runningTests();
    pass();
    harness.now += CHECKS_ASK_MS;
    const { intercept } = harness.repo;
    harness.repo.intercept = (command, args) => {
      if (command === "cancel_review_validation") throw new Error("It has not settled");
      return intercept(command, args);
    };
    await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({ status: "running" });
    expect(harness.check).not.toHaveProperty("spared");
    harness.repo.intercept = intercept;
    // A merge attempt asks GitHub itself, where a check started again meanwhile.
    harness.githubChecks = () => ({ state: "other" });
    harness.now += 1_000;
    expect(await harness.decide(NEW)).toMatchObject({ kind: "testing" });
    expect(cancels()).toBe(1);
    pass();
    harness.now += CHECKS_ASK_MS;
    await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({ outcome: "passed", spared: true });
    expect(starts()).toBe(1);
  });

  test("GitHub is asked now and then, not at every pass", async () => {
    await runningTests();
    const asked = harness.checkReads.length;
    for (let count = 0; count < 5; count += 1) await harness.service.pass("env-1");
    expect(harness.checkReads).toHaveLength(asked);
    harness.now += CHECKS_ASK_MS;
    await harness.service.pass("env-1");
    await harness.service.pass("env-1");
    expect(harness.checkReads).toHaveLength(asked + 1);
    expect(harness.check).toMatchObject({ status: "running" });
  });

  test("a check on hold ends too, and other readings leave its wait alone", async () => {
    await harness.service.start();
    harness.checkoutError = "The workspace has changes that are not committed.";
    await harness.decide(NEW);
    await harness.service.pass("env-1");
    expect(harness.environment.prPipelineResult).toMatchObject({
      held: true,
      retryAt: new Date(harness.now + MERGE_CHECK_HOLD_MS).toISOString(),
    });
    harness.now += CHECKS_ASK_MS;
    // The monitor sees them pass, but GitHub's own answer does not say so.
    harness.monitoredPassed = true;
    await harness.service.pass("env-1", true);
    expect(harness.check!.hold!.count).toBe(1);
    expect(harness.timers.at(-1)?.delayMs).toBe(MERGE_CHECK_HOLD_MS - CHECKS_ASK_MS);
    pass();
    harness.now += CHECKS_ASK_PASSED_MS;
    for (const listener of harness.monitorListeners) listener("env-1");
    harness.timers.at(-1)!.callback();
    await Bun.sleep(0);
    for (let tries = 0; harness.check!.status === "running" && tries < 50; tries += 1)
      await Bun.sleep(1);
    expect(harness.check).toMatchObject({ outcome: "passed", spared: true });
    expect(await harness.decide(NEW)).toEqual(READY as never);
  });

  test("a merge of the target branch is not skipped", async () => {
    pass();
    harness.changes = {
      ...harness.changes,
      changedFiles: ["src/shared.ts"],
      used: { file: "src/shared.ts", use: "imported", by: "src/app.ts" },
    };
    expect(await harness.decide(NEW)).toMatchObject({
      kind: "testing",
      reason: expect.stringContaining("It is merged in"),
    });
    // GitHub has not tested the merged commit yet.
    harness.githubChecks = (head) => ({ state: head === NEW ? "passed" : "other" });
    expect(await harness.finishCheck()).toMatchObject({ headSha: sha("c"), mergedFrom: NEW });
    expect(harness.calls).toContain("push c");
    expect(harness.check).not.toHaveProperty("spared");
    expect(harness.repo.ran.every((run) => run.head === sha("c"))).toBe(true);
  });

  test("a check from before this was recorded settles its failure by its own tests", async () => {
    harness.pipelines = [failingPipeline()];
    await runningTests();
    // A record of the older version says nothing about it either.
    expect(harness.check).not.toHaveProperty("checksCanSpare");
    harness.service.stop();
    harness.service = harness.create();
    await harness.service.start();
    pass();
    harness.monitoredPassed = true;
    harness.now += CHECKS_ASK_MS;
    await harness.service.pass("env-1");
    expect(await harness.decide(NEW)).toMatchObject({ kind: "testing" });
    expect(cancels()).toBe(0);
    harness.repo.holdRuns = false;
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed" });
    expect(harness.check).not.toHaveProperty("spared");
  });

  test("a test that failed in the run they stop is named in the merge report", async () => {
    await runningTests();
    const { intercept } = harness.repo;
    harness.repo.intercept = (command, args) => {
      const answer = intercept(command, args) as {
        results: { command: string; status: string }[];
      };
      if (command !== "status_review_validation") return answer;
      return {
        ...answer,
        results: answer.results.map((result) =>
          result.command.includes("src/app.test.ts")
            ? { ...result, status: "failed", exitCode: 1 }
            : result,
        ),
      };
    };
    await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({ status: "running" });
    pass();
    harness.now += CHECKS_ASK_MS;
    await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({ outcome: "passed", spared: true });
    expect(await harness.decide(NEW)).toEqual({
      kind: "ready",
      report: [SPARED_REPORT, FAILED_BEFORE],
    });
    // Nobody explained it, so the next commit's checks do not either.
    harness.repo.intercept = intercept;
    harness.monitored = sha("d");
    expect(await harness.decide(sha("d"))).toMatchObject({ kind: "testing" });
    expect(harness.check).not.toHaveProperty("checksCanSpare");
  });

  test.each([
    ["waits to run again alone", false],
    ["runs again alone", true],
  ])("a failed test that %s is named in the merge report", async (_name, started) => {
    harness.repo.outcomes.set("src/app.test.ts", "failed");
    await harness.decide(NEW);
    for (let count = 0; !harness.check?.aloneId && count < 10; count += 1)
      await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({ status: "running", aloneId: "item-src/app.test.ts" });
    if (started) {
      harness.repo.holdRuns = true;
      // One pass stores the run on the record, the next one starts it.
      await harness.service.pass("env-1");
      await harness.service.pass("env-1");
      expect(starts()).toBe(2);
    }
    pass();
    harness.now += CHECKS_ASK_MS;
    await harness.service.pass("env-1");
    expect(cancels()).toBe(started ? 1 : 0);
    expect(harness.check).toMatchObject({ outcome: "passed", spared: true });
    expect(await harness.decide(NEW)).toEqual({
      kind: "ready",
      report: [SPARED_REPORT, FAILED_BEFORE],
    });
  });
});

test("one failed command of several files does not say which of them failed", () => {
  const files = ["a", "b", "c", "d"].map((name) => `src/${name}.test.ts`);
  expect(mergeReport(undefined, { settled: [], spared: true, unexplained: [files] })).toEqual([
    "At least one of `src/a.test.ts`, `src/b.test.ts`, `src/c.test.ts` and 1 more failed here before GitHub's checks passed, and did not run again.",
  ]);
});

test("an older answer that comes in late does not replace a newer one", async () => {
  const answers: Array<(reading: GitHubChecksReading) => void> = [];
  const checks = new GitHubChecks({
    readChecks: () =>
      new Promise((resolve) => {
        answers.push(resolve);
      }),
    monitoredChecksPassed: () => false,
    now: () => harness.now,
  });
  const older = checks.read(harness.environment, NEW);
  const newer = checks.read(harness.environment, NEW);
  answers[1]!({ state: "other" });
  expect(await newer).toEqual({ state: "other" });
  answers[0]!({ state: "passed" });
  expect(await older).toEqual({ state: "other" });
  expect(await checks.follow(harness.environment, NEW)).toEqual({ state: "other" });
  expect(answers).toHaveLength(2);
});

describe("afterwards", () => {
  test("a check that started again at GitHub brings the tests back", async () => {
    await runningTests();
    pass();
    harness.now += CHECKS_ASK_MS;
    await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({ outcome: "passed", spared: true });
    // Right away, while the answer that ended the tests is still a fresh one.
    harness.now += 1_000;
    harness.githubChecks = () => ({ state: "other" });
    harness.repo.holdRuns = false;
    expect(await harness.decide(NEW)).toMatchObject({ kind: "testing" });
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed" });
    expect(harness.check).not.toHaveProperty("spared");
    expect(harness.repo.ran.at(-1)).toMatchObject({ head: NEW });
  });

  test("the next commit is compared with the one the tests last ran for", async () => {
    await runningTests();
    pass();
    harness.now += CHECKS_ASK_MS;
    await harness.service.pass("env-1");
    harness.repo.holdRuns = false;
    harness.githubChecks = () => ({ state: "other" });
    harness.monitored = sha("d");
    expect(await harness.decide(sha("d"))).toMatchObject({ kind: "testing" });
    await harness.finishCheck();
    expect(harness.repo.ran.at(-1)).toMatchObject({ head: sha("d") });
    expect(harness.repo.ran.map(({ command }) => command)).toContain("bun test src/app.test.ts");
  });
});

test("the progress counts what runs, and follows each command", async () => {
  await runningTests();
  const stored = () => harness.environment.prPipelineResult!;
  const { total } = stored().tests!;
  expect(stored()).toMatchObject({
    status: "running",
    since: harness.check!.startedAt,
    tests: { done: 0, total },
  });
  expect(total).toBeGreaterThan(0);
  const { intercept } = harness.repo;
  const since = "2026-12-26T10:00:30.000Z";
  let first: Record<string, unknown> = { status: "running", startedAt: since };
  harness.repo.intercept = (command, args) => {
    const answer = intercept(command, args) as { results: { status: string }[] };
    if (command !== "status_review_validation") return answer;
    const [one, ...rest] = answer.results;
    return {
      ...answer,
      results: [{ ...one, ...first }, ...rest.map((result) => ({ ...result, status: "queued" }))],
    };
  };
  await harness.service.pass("env-1");
  expect(stored().tests).toMatchObject({ done: 0, total, running: 1, failed: 0, now: { since } });
  expect(stored().tests!.now!.name).not.toBe("");
  first = { status: "failed", exitCode: 1 };
  await harness.service.pass("env-1");
  expect(stored().tests).toEqual({ done: 1, total, running: 0, failed: 1 });
  first = { status: "passed", exitCode: 0 };
  await harness.service.pass("env-1");
  expect(stored().tests).toEqual({ done: 1, total, running: 0, failed: 0 });
  expect(await harness.decide(NEW)).toEqual({
    kind: "testing",
    reason: `The affected tests are running: 1 of ${total} are done.`,
  });
  harness.repo.intercept = intercept;
  harness.repo.holdRuns = false;
  await harness.finishCheck();
  expect(stored()).not.toHaveProperty("tests");
});

test("an agent in the workspace is named as what the tests wait for", async () => {
  harness.busy = true;
  await harness.decide(NEW);
  await harness.service.pass("env-1");
  const updatedAt = harness.check!.updatedAt;
  harness.now += 30_000;
  await harness.service.pass("env-1");
  expect(harness.environment.prPipelineResult?.reason).toStartWith("An agent is working");
  // The wait still counts from where it began.
  expect(harness.check!.updatedAt).toBe(updatedAt);
  expect(await harness.decide(NEW)).toEqual({
    kind: "testing",
    reason: expect.stringContaining("An agent is working"),
  });
  harness.busy = false;
  harness.repo.holdRuns = true;
  await harness.service.pass("env-1");
  await harness.service.pass("env-1");
  expect(harness.environment.prPipelineResult?.reason).toBe("The affected tests are running.");
});

test("a coordinator gets the same answers, here and from another machine", async () => {
  const at = new Date(harness.now).toISOString();
  for (const origin of [
    { kind: "coordinator", projectId: "project", coordinatorId: "c", mode: "autonomous" },
    { kind: "remote-coordinator", at },
  ] as const) {
    const own = new MergeHarness();
    own.origin = origin;
    own.monitored = NEW;
    own.repo.affected = harness.repo.affected;
    own.repo.holdRuns = true;
    try {
      expect(await own.decide(NEW)).toMatchObject({ kind: "testing" });
      await own.service.pass("env-1");
      own.githubChecks = () => ({ state: "passed" });
      own.now += CHECKS_ASK_MS;
      expect(await own.decide(NEW)).toEqual(READY as never);
      expect(own.calls).toContain("cancel_review_validation");
      // It wakes whoever waits for the merge.
      expect(own.ended).toEqual(["env-1"]);
    } finally {
      own.service.stop();
    }
  }
});

test("Auto-merge merges on GitHub's passed checks, before and during its tests", async () => {
  for (const during of [false, true]) {
    const own = new MergeHarness();
    own.repo.affected = harness.repo.affected;
    own.repo.holdRuns = true;
    own.monitored = NEW;
    const merges: unknown[] = [];
    Object.assign(own.environment, {
      autoMergeEnabledAt: new Date(Date.now() - 1_000).toISOString(),
      hasMergeConflicts: false,
      prMergeability: "unstable",
    });
    const controller = new PrAutoMergeController({
      storage: own.storage as never,
      gate: own.service,
      invoke: (async (command: string, args: Record<string, unknown>) => {
        merges.push([command, args.expectedHeadSha]);
        return { outcome: "merged" };
      }) as never,
      subscribe: () => () => {},
      monitorState: () =>
        ({
          environmentId: "env-1",
          consecutiveErrors: 0,
          prUrl: PR_URL,
          prState: "open",
          hasMergeConflicts: false,
          lastSuccessfulCheckAt: new Date().toISOString(),
          lastSuccessfulCheckStartedAt: new Date().toISOString(),
          headSha: NEW,
          detectedHeadSha: NEW,
          mergeability: "unstable",
          checkSummary: null,
          viewerCanMerge: true,
        }) as unknown as PrMonitorEnvironmentState,
      schedule: () => 0,
      cancel: () => {},
      onWarning: () => {},
    });
    try {
      if (during) {
        await controller.evaluate("env-1");
        await own.service.pass("env-1");
        expect(merges).toEqual([]);
        expect(own.check).toMatchObject({ status: "running" });
        own.now += CHECKS_ASK_MS;
      }
      own.githubChecks = () => ({ state: "passed" });
      if (during) await own.service.pass("env-1");
      await controller.evaluate("env-1");
      expect(merges).toEqual([["merge_environment_pr", NEW]]);
    } finally {
      controller.dispose();
      own.service.stop();
    }
  }
});
