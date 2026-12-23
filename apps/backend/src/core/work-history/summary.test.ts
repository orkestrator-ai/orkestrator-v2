import { describe, expect, test } from "bun:test";
import { isWorkRecord, WORK_HISTORY_LIMITS } from "@orkestrator/protocol/work-history";
import { MAX_WORK_RECORD_BYTES, summarizeBuild, summarizeReview } from "./summary.js";
import { build, minute, PRIVATE, review, session, testRun } from "./test-support.js";

const NOW = new Date(minute(500));
const RECORD = { id: "pipeline-1", projectId: "project-1", environmentId: "environment-1" };
const ENVIRONMENT = { name: "timings", prUrl: null, prState: null };

function summary(...[pipeline, context]: [ReturnType<typeof build>, object?]) {
  const record = summarizeBuild(RECORD, pipeline, {
    now: NOW,
    endedAt: minute(60),
    environment: ENVIRONMENT,
    ...context,
  });
  // Whatever goes in, what is stored fits the schema and holds no content.
  expect(isWorkRecord(record)).toBe(true);
  expect(JSON.stringify(record)).not.toContain(PRIVATE);
  return record;
}

const times = (steps: readonly { step: string; startedAt: string; endedAt: string }[]) =>
  steps.map(({ step, startedAt, endedAt }) => [step, startedAt, endedAt]);

describe("a build", () => {
  test("that validates before every review keeps each round's steps, waits and tests", () => {
    const record = summary(
      build({
        iteration: 1,
        sessions: [
          session("build", 5, 15),
          session("review", 21, 25, { label: "Review 1", reviewPassId: "pass" }),
          session("review", 21, 27, {
            label: "Review 2",
            reviewPassId: "pass",
            reviewerOutcome: "failed",
          }),
          session("review", 27, 29, { label: "Consolidation", reviewPassId: "pass" }),
          session("address-findings", 29, 33),
          session("verify", 33, 35, { verificationResult: "fail" }),
          session("rework", 35, 40, { iteration: 1 }),
          session("verify", 50, 55, { iteration: 1, verificationResult: "pass" }),
          session("pr", 55, 58, { iteration: 1 }),
        ],
        validationHistory: [
          {
            runId: "run-1",
            iteration: 0,
            status: "completed",
            headRef: "a".repeat(40),
            startedAt: minute(15),
            completedAt: minute(21),
            error: PRIVATE,
            commands: [
              {
                id: "test",
                command: "mise run test",
                status: "failed",
                exitCode: 1,
                durationMs: 120_000,
                queuedMs: 180_000,
              },
            ],
          },
        ],
        validationRun: testRun("run-2", 40, 50, [
          {
            command: "mise run test",
            durationMs: 300_000,
            queuedMs: 240_000,
            testsRun: 40,
            testSummary: { passed: 39, failed: 0, skipped: 1, source: "junit" },
          },
          { command: "mise run lint", durationMs: 20_000, queuedMs: 0 },
        ]),
        shippedPullRequestUrl: "https://github.com/acme/app/pull/7",
      }),
      {
        ticketNumber: "1165",
        environment: {
          name: "timings",
          prUrl: "https://github.com/acme/app/pull/7",
          prState: "merged",
        },
        change: { filesChanged: 9, additions: 120, deletions: 4, truncated: false },
      },
    );

    expect(record).toMatchObject({
      kind: "build",
      ticket: { id: "ticket-1", number: "1165", title: "Keep the timings" },
      outcome: "completed",
      reachedStep: "pr",
      rounds: 2,
      testOrder: "before-review",
      startedAt: minute(0),
      endedAt: minute(60),
      elapsedMs: 3_600_000,
      waitedMs: 420_000,
      change: { files: 9, additions: 120, deletions: 4 },
      pullRequest: { url: "https://github.com/acme/app/pull/7", state: "merged" },
    });
    expect(times(record.steps)).toEqual([
      ["setup", minute(0), minute(5)],
      ["build", minute(5), minute(15)],
      ["tests", minute(15), minute(21)],
      ["review", minute(21), minute(27)],
      ["consolidation", minute(27), minute(29)],
      ["address-findings", minute(29), minute(33)],
      ["verify", minute(33), minute(35)],
      ["rework", minute(35), minute(40)],
      ["tests", minute(40), minute(50)],
      ["verify", minute(50), minute(55)],
      ["pr", minute(55), minute(58)],
    ]);
    expect(record.steps[3]).toMatchObject({ reviewers: 2, result: "completed", round: 1 });
    expect(record.steps[6]).toMatchObject({ result: "failed" });
    // Waiting is kept apart from running, and nobody measured an agent step's.
    expect(record.steps[8]).toMatchObject({ round: 2, waitedMs: 240_000, runId: "run-2" });
    expect(record.steps[1]!.waitedMs).toBe("unknown");
    expect(record.tests.runs).toMatchObject([
      { id: "run-1", round: 1, result: "failed", waitedMs: 180_000, ranMs: 120_000 },
      { id: "run-2", round: 2, result: "passed", waitedMs: 240_000, ranMs: 320_000 },
    ]);
    // A summary from an earlier round kept no counts.
    expect(record.tests.runs[0]!.commands[0]!.tests).toBe("unknown");
    expect(record.tests.runs[1]!.commands[0]).toEqual({
      command: "mise run test",
      result: "passed",
      exitCode: 0,
      waitedMs: 240_000,
      ranMs: 300_000,
      tests: { ran: 40, passed: 39, failed: 0, skipped: 1 },
    });
  });

  test("that tests after the fixes keeps its Test step and what was chosen", () => {
    const record = summary(
      build({
        testOrder: "after-fixes",
        sessions: [
          session("build", 5, 15),
          session("review", 15, 20),
          session("address-findings", 20, 25),
          session("verify", 32, 35, { verificationResult: "pass" }),
        ],
        validationRun: testRun("change-tests-1", 25, 32, [
          { command: "bun test ./a.test.ts", durationMs: 90_000, queuedMs: 30_000 },
        ]),
        changeTests: {
          version: 1,
          status: "finished",
          items: [
            {
              id: "a",
              kind: "file",
              target: `src/${PRIVATE}.test.ts`,
              reason: PRIVATE,
              addedBy: "agent",
              status: "passed",
            },
            {
              id: "b",
              kind: "check",
              target: "mise run lint",
              reason: PRIVATE,
              addedBy: "project-rule",
              status: "passed",
            },
          ],
          suiteFiles: 5_208,
          notes: [PRIVATE],
          notCovered: [],
          runs: [],
          attempts: 1,
        } as never,
      }),
    );
    expect(record.testOrder).toBe("after-fixes");
    expect(record.steps.map((entry) => entry.step)).toEqual([
      "setup",
      "build",
      "review",
      "address-findings",
      "tests",
      "verify",
    ]);
    expect(record.tests.selected).toMatchObject({
      files: 1,
      checks: 1,
      passed: 2,
      failed: 0,
      suiteFiles: 5_208,
    });
    expect(record.pullRequest).toBe("none");
  });

  test("that failed says which step it reached, and nothing of the error", () => {
    const record = summary(
      build({
        phase: "failed",
        error: PRIVATE,
        failureContext: { phase: "verifying", kind: "stage-transition", prompt: PRIVATE },
        sessions: [session("build", 5, 15)],
      }),
    );
    expect(record).toMatchObject({
      outcome: "failed",
      reachedStep: "verify",
      failureKind: "stage-transition",
    });
  });

  test("that was cancelled in a step ends that step as cancelled", () => {
    const record = summary(
      build({
        phase: "failed",
        cancelledAt: minute(30),
        sessions: [session("build", 5, 15), session("review", 15, undefined)],
      }),
    );
    expect(record).toMatchObject({ outcome: "cancelled", reachedStep: "review" });
    expect(record.steps.at(-1)).toMatchObject({
      result: "cancelled",
      endedAt: "unknown",
      elapsedMs: "unknown",
    });
  });

  test("that never got past setup says so", () => {
    expect(summary(build({ phase: "failed" })).steps).toMatchObject([
      { step: "setup", result: "failed", startedAt: minute(0), endedAt: minute(60) },
    ]);
  });

  test("deleted before it finished is stopped, on the step it was running", () => {
    expect(summary(build({ phase: "preparing-package", testOrder: "after-fixes" }))).toMatchObject({
      outcome: "stopped",
      reachedStep: "tests",
    });
    expect(summary(build({ phase: "paused", pausedFromPhase: "building" })).reachedStep).toBe(
      "build",
    );
  });

  test("keeps the run a restart replaced, and marks the steps it made history", () => {
    const record = summary(
      build({
        sessions: [
          session("build", 5, 15),
          session("review", 21, 25, { supersededBy: "rewind-1" }),
          session("review", 40, 45),
        ],
        rewinds: [
          {
            id: "rewind-1",
            at: minute(30),
            fromPhase: "reviewing",
            fromIteration: 0,
            iteration: 0,
            step: { kind: "session", phase: "review" },
            supersededSessions: 1,
            validationRun: testRun("run-1", 15, 21, [{ command: "test", status: "failed" }]),
          },
        ],
        longChecks: [
          {
            id: "long-check-1",
            name: PRIVATE,
            phase: "build",
            iteration: 0,
            sessionKey: "build-5",
            status: "passed",
            startedAt: minute(6),
            settledAt: minute(14),
            run: testRun("long-check-1", 6, 14, [
              { command: "bun run parity", durationMs: 400_000, queuedMs: 5_000 },
            ]),
          },
        ],
      }),
    );
    expect(record.tests.runs.map(({ id, source, result }) => [id, source, result])).toEqual([
      ["long-check-1", "long-check", "passed"],
      ["run-1", "tests", "failed"],
    ]);
    expect(record.steps.filter((entry) => entry.step === "review").map((s) => s.result)).toEqual([
      "superseded",
      "completed",
    ]);
  });

  test("says unknown for what an older record never held, and invents no time", () => {
    const record = summary(
      build({
        createdAt: undefined as never,
        sessions: [session("build", 5, undefined, { startedAt: "not a date" })],
        validationRun: testRun("run-1", 15, 21, [{ command: "test", durationMs: 1_000 }]),
      }),
      { endedAt: undefined, environment: null },
    );
    expect(record).toMatchObject({
      startedAt: "unknown",
      endedAt: "unknown",
      elapsedMs: "unknown",
      waitedMs: "unknown",
      environmentName: "unknown",
      pullRequest: "unknown",
      change: { files: "unknown", additions: "unknown", deletions: "unknown" },
      ticket: { number: "unknown" },
    });
    expect(record.tests.runs[0]!.commands[0]).toMatchObject({ waitedMs: "unknown", ranMs: 1_000 });
  });

  test("a cut-short change count gives only the package's file count", () => {
    const record = summary(build({ reviewPackage: { changedFileCount: 12 } as never }), {
      change: { filesChanged: 3, additions: 5, deletions: 0, truncated: true },
    });
    expect(record.change).toEqual({ files: 12, additions: "unknown", deletions: "unknown" });
  });

  test("names Linear and GitHub tickets by their own number", () => {
    const source = { type: "linear", issueId: "i", issueIdentifier: "ENG-7" } as const;
    expect(summary(build({ source })).ticket).toMatchObject({ number: "ENG-7" });
  });

  test("stays within its size, dropping the oldest runs", () => {
    const record = summary(
      build({
        sessions: Array.from({ length: 300 }, (_, index) => session("rework", index, index + 1)),
        rewinds: Array.from({ length: 50 }, (_, index) => ({
          fromIteration: 0,
          validationRun: testRun(
            `run-${index}`,
            index,
            index + 1,
            Array.from({ length: 60 }, () => ({ command: `run ${"x".repeat(900)}` })),
          ),
        })) as never,
      }),
    );
    expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThanOrEqual(MAX_WORK_RECORD_BYTES);
    expect(record.steps).toHaveLength(WORK_HISTORY_LIMITS.steps);
    expect(record.tests.runs.at(-1)).toMatchObject({ id: "run-49", omittedCommands: 20 });
    expect(record.omitted!.runs).toBe(50 - record.tests.runs.length);
  });
});

describe("commands", () => {
  const stored = (command: string) =>
    summary(build({ validationRun: testRun("run-1", 1, 2, [{ command }]) })).tests.runs[0]!
      .commands[0]!.command;

  test("keep what ran, without inline code or values that could be secrets", () => {
    expect(stored("mise run test:files -- a.test.ts b.test.ts")).toBe(
      "mise run test:files -- a.test.ts b.test.ts",
    );
    expect(stored(`API=${PRIVATE} CI=1 bun test ./a.test.ts`)).toBe(
      "API=… CI=… bun test ./a.test.ts",
    );
    expect(stored(`API="${PRIVATE} two" bun test`)).toBe("API=… bun test");
    expect(stored(`bun -e "console.log('${PRIVATE}')"`)).toBe("bun -e …");
    expect(stored(`python3 -c '${PRIVATE}' && ls`)).toBe("python3 -c …");
    expect(stored(`bun --eval=${PRIVATE}`)).toBe("bun --eval=…");
    expect(stored(`bash <<'EOF'\n${PRIVATE}\nEOF`)).toBe("bash <<…");
    expect(stored(`set -e\n${PRIVATE}`)).toBe("set -e …");
    expect(stored(`deploy --token ${PRIVATE} --dry-run`)).toBe("deploy --token … --dry-run");
    expect(stored(`curl -H "Authorization: ${PRIVATE}" https://example.invalid`)).toBe(
      "curl -H … https://example.invalid",
    );
    expect(stored("x".repeat(2_000))).toHaveLength(WORK_HISTORY_LIMITS.command);
  });
});

describe("a Multi Review", () => {
  const RECORD_REVIEW = { id: "review-1", environmentId: "environment-1" };
  const reviewed = (overrides = {}, context = {}) => {
    const record = summarizeReview(RECORD_REVIEW, review(overrides), {
      now: NOW,
      environment: ENVIRONMENT,
      ...context,
    });
    expect(isWorkRecord(record)).toBe(true);
    expect(JSON.stringify(record)).not.toContain(PRIVATE);
    return record;
  };

  test("keeps the same details as a build", () => {
    const record = reviewed();
    expect(record).toMatchObject({
      kind: "multi-review",
      outcome: "completed",
      reachedStep: "consolidation",
      endedAt: minute(24),
      rounds: 1,
      testOrder: "unknown",
      ticket: "unknown",
      waitedMs: 60_000,
    });
    expect(times(record.steps)).toEqual([
      ["preparation", minute(0), minute(3)],
      ["tests", minute(3), minute(11)],
      ["review", minute(12), minute(20)],
      ["consolidation", minute(20), minute(24)],
    ]);
    expect(record.steps[2]).toMatchObject({ reviewers: 2, result: "completed" });
    expect(record.tests.runs[0]!.commands[0]).toMatchObject({
      ranMs: 240_000,
      waitedMs: 60_000,
      tests: { ran: 12, passed: "unknown", failed: "unknown", skipped: "unknown" },
    });
  });

  test("picks up a Test step's fields once a review has them", () => {
    const record = reviewed({
      testOrder: "after-fixes",
      stepRuntimes: { test: { startedAt: minute(30), completedAt: minute(35) } },
      validationHistory: [
        { runId: "earlier", iteration: 0, status: "completed", startedAt: minute(1), commands: [] },
      ],
    });
    expect(record.testOrder).toBe("after-fixes");
    expect(record.steps.map((entry) => entry.step)).toContain("test");
    expect(record.tests.runs.map((run) => run.id)).toEqual(["earlier", "run-1"]);
  });

  test("that failed, was cancelled or was deleted says where it stopped", () => {
    const failed = reviewed({ phase: "failed", error: PRIVATE });
    expect(failed).toMatchObject({ outcome: "failed", reachedStep: "consolidation" });
    // Its record says when that turn stopped, not that it worked.
    expect(failed.steps.at(-1)!.result).toBe("unknown");
    expect(
      reviewed({ phase: "cancelled", stepRuntimes: {}, validationRun: undefined }),
    ).toMatchObject({ outcome: "cancelled", reachedStep: "review" });
    expect(reviewed({ phase: "addressing-findings" }, { endedAt: minute(40) })).toMatchObject({
      outcome: "stopped",
      reachedStep: "address-findings",
      endedAt: minute(40),
    });
  });
});
