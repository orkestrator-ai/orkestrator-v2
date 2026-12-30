import { describe, expect, test } from "bun:test";
import { isWorkRecord, WORK_HISTORY_LIMITS } from "@orkestrator/protocol/work-history";
import { summarizeValidationRun } from "../build-pipeline/validation-history.js";
import {
  MAX_WORK_RECORD_BYTES,
  reviewHasEnded,
  reviewLastStartedAt,
  summarizeBuild,
  summarizeReview,
} from "./summary.js";
import {
  build,
  minute,
  PRIVATE,
  review,
  session,
  testedReview,
  testItem,
  testRun,
} from "./test-support.js";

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
  test("shows each command's wait for the machine apart from its other waiting", () => {
    const record = summary(
      build({
        iteration: 1,
        // Kept by a version that did not measure the machine's part.
        validationHistory: [
          {
            runId: "run-1",
            iteration: 0,
            status: "completed",
            headRef: "a".repeat(40),
            startedAt: minute(15),
            completedAt: minute(21),
            commands: [
              {
                id: "test",
                command: "mise run test",
                status: "passed",
                exitCode: 0,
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
            machineWaitMs: 200_000,
          },
          { command: "mise run lint", durationMs: 20_000, queuedMs: 30_000, machineWaitMs: 0 },
        ]),
      }),
    );
    const waits = record.tests.runs.map((run) => ({
      run: [run.waitedMs, run.machineWaitMs],
      commands: run.commands.map((command) => [command.waitedMs, command.machineWaitMs]),
    }));
    expect(waits).toEqual([
      { run: [180_000, "unknown"], commands: [[180_000, "unknown"]] },
      {
        run: [270_000, 200_000],
        commands: [
          [240_000, 200_000],
          [30_000, 0],
        ],
      },
    ]);
    // The older run's 180 s has an unknown machine part, so the whole has too.
    expect([record.waitedMs, record.machineWaitMs]).toEqual([450_000, "unknown"]);
  });

  test("adds up the machine's wait only when every command that waited has one", () => {
    const waits = (...commands: Record<string, unknown>[]) => {
      const record = summary(
        build({
          validationRun: testRun(
            "run-1",
            40,
            50,
            commands.map((command) => ({ command: "mise run test", ...command })),
          ),
        }),
      );
      const [run] = record.tests.runs;
      return {
        run: [run!.waitedMs, run!.machineWaitMs],
        record: [record.waitedMs, record.machineWaitMs],
      };
    };
    const both = (...pair: (number | "unknown" | undefined)[]) => ({ run: pair, record: pair });
    const known = { queuedMs: 240_000, machineWaitMs: 200_000 };

    expect(waits(known, { queuedMs: 60_000, machineWaitMs: 50_000 })).toEqual(
      both(300_000, 250_000),
    );
    expect(waits({ queuedMs: 180_000 }, { queuedMs: 0, machineWaitMs: 0 })).toEqual(
      both(180_000, "unknown"),
    );
    expect(waits({ queuedMs: 180_000 }, known)).toEqual(both(420_000, "unknown"));
    // A command that never waited, or whose wait nobody recorded, hides nothing.
    expect(waits({ queuedMs: 0 }, {}, known)).toEqual(both(240_000, 200_000));
  });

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
      machineWaitMs: "unknown",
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

  test("cancelled beside a long check ends in its own step, not in the check", () => {
    const record = summary(
      build({
        phase: "failed",
        cancelledAt: minute(30),
        sessions: [session("build", 5, undefined)],
        longChecks: [
          {
            id: "long-check-1",
            name: PRIVATE,
            phase: "build",
            iteration: 0,
            sessionKey: "build-5",
            status: "incomplete",
            startedAt: minute(10),
            settledAt: minute(30),
            run: testRun("long-check-1", 10, 30, [{ command: "bun run parity" }], {
              status: "cancelled",
            }),
          },
        ],
      }),
    );
    expect(record).toMatchObject({ outcome: "cancelled", reachedStep: "build" });
    expect(record.steps.map(({ step, result }) => [step, result])).toEqual([
      ["setup", "completed"],
      ["build", "cancelled"],
      ["long-check", "cancelled"],
    ]);
    expect(record.tests.runs).toMatchObject([{ id: "long-check-1", source: "long-check" }]);
  });

  test("shows the command that ran, also once a later round archived the run", () => {
    const run = testRun("run-1", 15, 21, [
      { command: "mise run test", executedCommand: "bun test ./a.test.ts" },
    ]);
    const live = summary(build({ validationRun: run }));
    const archived = summary(
      build({ validationHistory: [summarizeValidationRun(run, 0, false)!], iteration: 1 }),
    );
    expect(live.tests.runs[0]!.commands[0]!.command).toBe("bun test ./a.test.ts");
    expect(archived.tests.runs[0]!.commands[0]!.command).toBe("bun test ./a.test.ts");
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
            Array.from({ length: 60 }, () => ({
              command: `bun test ${"./a.test.ts ".repeat(90)}`,
            })),
          ),
        })) as never,
      }),
    );
    expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThanOrEqual(MAX_WORK_RECORD_BYTES);
    expect(record.steps).toHaveLength(WORK_HISTORY_LIMITS.steps);
    expect(record.tests.runs.at(-1)).toMatchObject({ id: "run-49", omittedCommands: 20 });
    expect(record.omitted!.runs).toBe(50 - record.tests.runs.length);
  });

  test("stays within its size in bytes when one run and the steps are too much", () => {
    // Three bytes a character, so a count of characters would let it through.
    const record = summary(
      build({
        sessions: Array.from({ length: 200 }, (_, index) => session("rework", index, index + 1)),
        validationRun: testRun(
          "run-1",
          300,
          301,
          Array.from({ length: 40 }, () => ({
            command: `bun test ./${"測".repeat(130)}/a.ts ./${"測".repeat(130)}/b.ts`,
          })),
        ),
      }),
    );
    expect(Buffer.byteLength(JSON.stringify(record))).toBeLessThanOrEqual(MAX_WORK_RECORD_BYTES);
    const [run] = record.tests.runs;
    expect(run!.commands[0]!.command).toContain("測");
    expect(run!.omittedCommands).toBe(40 - run!.commands.length);
    expect(run!.omittedCommands).toBeGreaterThan(0);

    // Steps alone can be too much: each names its run.
    const steps = summary(
      build({
        rewinds: Array.from({ length: 200 }, (_, index) => ({
          fromIteration: 0,
          validationRun: testRun(`${index}-${"測".repeat(230)}`, index, index + 1, []),
        })) as never,
      }),
    );
    expect(Buffer.byteLength(JSON.stringify(steps))).toBeLessThanOrEqual(MAX_WORK_RECORD_BYTES);
    // 200 runs and the setup step went in; the newest steps are the ones kept.
    expect(steps.omitted!.steps).toBe(201 - steps.steps.length);
    expect(steps.steps.at(-1)!.runId).toStartWith("199-");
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
    expect(stored(`set -e\n${PRIVATE}`)).toBe("set …");
    expect(stored(`bun test ${"./a.test.ts ".repeat(90)}`)).toHaveLength(
      WORK_HISTORY_LIMITS.command,
    );
  });

  test("keep how a tool was called, through task runners and wrappers", () => {
    for (const command of [
      "cd apps/web && bun run --cwd apps/web typecheck",
      "mise run test:logged -- --name web -- mise run test:files -- --parallel=4 ./a.test.ts",
      "timeout 600 npx vitest run src/a.test.ts --reporter=junit",
      "python3 -m pytest tests/unit",
      "go test ./... -run TestFoo",
      "cargo test my_test -- --nocapture",
      "make -j8 test",
    ]) {
      expect(stored(command)).toBe(command);
    }
  });

  test.each([
    // Shells: the program is the argument.
    [`bash -c 'echo ${PRIVATE} | tool login --password-stdin'`, "bash …"],
    [`sh -lc "${PRIVATE}"`, "sh …"],
    [`/bin/zsh -c ${PRIVATE}`, "/bin/zsh …"],
    [`fish -c '${PRIVATE}'`, "fish …"],
    [`pwsh -Command ${PRIVATE}`, "pwsh …"],
    [`powershell.exe -EncodedCommand ${PRIVATE}`, "powershell.exe …"],
    [`cmd /c ${PRIVATE}`, "cmd …"],
    [`bash scripts/run.sh ${PRIVATE}`, "bash scripts/run.sh …"],
    [`mise exec -- bash -c '${PRIVATE}'`, "mise exec -- bash …"],
    [`CI=1 npx sh -c ${PRIVATE}`, "CI=… npx sh …"],
    // Input: a pipe, a here-document, a here-string, a substitution.
    [`echo ${PRIVATE} | tool login --password-stdin`, "echo … | tool …"],
    [`printf ${PRIVATE} | bun run deploy`, "printf … | bun run deploy"],
    [`bash <<'EOF'\n${PRIVATE}\nEOF`, "bash …"],
    [`bun run login <<< ${PRIVATE}`, "bun run login …"],
    [`bun test $(echo ${PRIVATE})`, "bun test …"],
    [`bun test ${PRIVATE}\\ ${PRIVATE}`, "bun test …"],
    [`bun test "${PRIVATE}`, "bun test …"],
    // Arguments nobody can vouch for.
    [`deploy --token ${PRIVATE} --dry-run`, "deploy …"],
    [`curl -H "Authorization: ${PRIVATE}" https://example.invalid`, "curl …"],
    [`docker login -u me -p ${PRIVATE}`, "docker …"],
    [`bun run deploy ${PRIVATE}`, "bun run deploy …"],
    [`bun run deploy --otp ${PRIVATE}`, "bun run deploy --otp …"],
    [`bun run deploy --auth-token=${PRIVATE}`, "bun run deploy --auth-token=…"],
    [`node -p${PRIVATE}`, "node …"],
  ])("%s is kept as %s", (command, expected) => {
    expect(stored(command)).toBe(expected);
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
      testOrder: "before-review",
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

  test("whose last step nobody saw end has an unknown end, not an earlier step's", () => {
    const [running] = review().reviewers;
    expect(
      reviewed({
        phase: "cancelled",
        stepRuntimes: { prepare: { startedAt: minute(0), completedAt: minute(3) } },
        reviewers: [{ ...running!, status: "cancelled", completedAt: undefined }],
      }),
    ).toMatchObject({
      outcome: "cancelled",
      reachedStep: "review",
      endedAt: "unknown",
      elapsedMs: "unknown",
    });
  });

  describe("with a Test step", () => {
    const run = (extra = {}, results = [{ command: "mise run test", durationMs: 60_000 }]) =>
      testRun("run-2", 31, 40, results, extra);
    const tested = (testing = {}, overrides = {}, context = {}) => {
      const workflow = testedReview(testing, overrides);
      const record = summarizeReview(RECORD_REVIEW, workflow, {
        now: NOW,
        environment: ENVIRONMENT,
        // The save that recorded it came later than the step's end.
        endedAt: minute(50),
        ...context,
      });
      expect(isWorkRecord(record)).toBe(true);
      expect(JSON.stringify(record)).not.toContain(PRIVATE);
      return { record, ended: reviewHasEnded(workflow) };
    };

    test("keeps the step's times, waiting and commands, and ends with it", () => {
      const { record, ended } = tested();
      expect(ended).toBe(true);
      expect(record).toMatchObject({
        outcome: "completed",
        reachedStep: "tests",
        testOrder: "after-fixes",
        rounds: 1,
        endedAt: minute(41),
        waitedMs: 120_000,
        tests: {
          runs: [
            {
              id: "run-2",
              result: "passed",
              waitedMs: 120_000,
              ranMs: 360_000,
              commands: [{ command: "mise run test", result: "passed", exitCode: 0 }],
            },
          ],
          selected: { files: 1, passed: 1, failed: 0, noResult: 0, suiteFiles: 400 },
        },
      });
      expect(record).not.toHaveProperty("failureKind");
      expect(times(record.steps)).toEqual([
        ["preparation", minute(0), minute(3)],
        ["review", minute(12), minute(20)],
        ["consolidation", minute(20), minute(24)],
        ["address-findings", minute(25), minute(30)],
        ["tests", minute(31), minute(40)],
      ]);
      expect(record.steps.at(-1)).toMatchObject({ waitedMs: 120_000, runId: "run-2" });
    });

    test.each([
      ["a test failed", "failed", {}, "failed", "tests-failed"],
      ["a test gave no result", "incomplete", {}, "incomplete", "tests-unfinished"],
      ["they were stopped", "incomplete", { status: "cancelled" }, "cancelled", "tests-stopped"],
    ] as const)("has failed when %s", (_name, status, extra, result, failureKind) => {
      const { record, ended } = tested(
        {
          outcome: "blocked",
          problem: PRIVATE,
          tests: testItem(status === "failed" ? "failed" : "unfinished"),
        },
        { validationRun: run(extra, [{ command: "mise run test", status } as never]) },
      );
      expect(ended).toBe(true);
      expect(record).toMatchObject({
        outcome: "failed",
        failureKind,
        reachedStep: "tests",
        endedAt: minute(41),
        tests: {
          runs: [{ result, commands: [{ result: status }] }],
          selected: status === "failed" ? { failed: 1, noResult: 0 } : { failed: 0, noResult: 1 },
        },
      });
      expect(record.steps.at(-1)).toMatchObject({ step: "tests", result });
    });

    test("counts a gap apart from what passed", () => {
      const tests = testItem("failed");
      tests.items[0]!.gap = "It failed, and the cause is unclear.";
      expect(tested({ tests }).record.tests.selected).toMatchObject({
        passed: 0,
        failed: 0,
        noResult: 0,
        gaps: 1,
      });
    });

    test("keeps the runs its repairs replaced, each in its round", () => {
      const first = summarizeValidationRun(
        testRun("run-1", 6, 9, [
          { command: "mise run test", status: "failed", exitCode: 1, queuedMs: 30_000 },
        ]),
        0,
        false,
      )!;
      // The newest run is in the history too once its step has ended.
      const second = summarizeValidationRun(run(), 1, false)!;
      for (const history of [[first], [first, second]]) {
        const { record } = tested({ history });
        expect(record).toMatchObject({ outcome: "completed", rounds: 2 });
        expect(record.waitedMs).toBe(150_000);
        expect(record.tests.runs).toMatchObject([
          { id: "run-1", round: 1, result: "failed", waitedMs: 30_000 },
          { id: "run-2", round: 2, result: "passed", waitedMs: 120_000 },
        ]);
        // The full run, not its summary, which counts no tests.
        expect(record.tests.runs[1]!.commands[0]!.tests).toMatchObject({ ran: 12 });
      }
    });

    test("adds up the machine's wait of every round, apart from all waiting", () => {
      const first = (machineWaitMs?: number) =>
        summarizeValidationRun(
          testRun("run-1", 6, 9, [
            { command: "mise run test", status: "failed", queuedMs: 30_000, machineWaitMs },
          ]),
          0,
          false,
        )!;
      const validationRun = testRun("run-2", 31, 40, [
        { command: "mise run test", queuedMs: 120_000, machineWaitMs: 70_000 },
      ]);
      const waits = (history: ReturnType<typeof first>[]) => {
        const { record } = tested({ history }, { validationRun });
        return {
          runs: record.tests.runs.map((entry) => entry.machineWaitMs),
          record: [record.waitedMs, record.machineWaitMs],
        };
      };
      expect(waits([first(10_000)])).toEqual({
        runs: [10_000, 70_000],
        record: [150_000, 80_000],
      });
      expect(waits([first()])).toEqual({
        runs: ["unknown", 70_000],
        record: [150_000, "unknown"],
      });
    });

    describe("lists its Address Findings turns", () => {
      const failed = (id: string, start: number, round: number) =>
        summarizeValidationRun(
          testRun(id, start, start + 2, [{ command: "mise run test", status: "failed" }]),
          round,
          false,
        )!;
      const turn = (start: number, end?: number) => ({
        startedAt: minute(start),
        ...(end === undefined ? {} : { completedAt: minute(end) }),
        prompt: PRIVATE,
        error: PRIVATE,
      });
      const turnsOf = (
        addressFindingsTurns: unknown,
        history: ReturnType<typeof failed>[],
        workflow = testedReview({ history }),
      ) => {
        const record = summarizeReview({ ...RECORD_REVIEW, addressFindingsTurns }, workflow, {
          now: NOW,
          environment: ENVIRONMENT,
          endedAt: minute(50),
        });
        expect(isWorkRecord(record)).toBe(true);
        expect(JSON.stringify(record)).not.toContain(PRIVATE);
        const turns = record.steps
          .filter((entry) => entry.step === "address-findings")
          .map(({ round, startedAt, endedAt, result }) => [round, startedAt, endedAt, result]);
        return { record, turns };
      };

      test("every one, with its start, end and round", () => {
        const { record, turns } = turnsOf(
          [turn(4, 6), turn(10, 12), turn(16)],
          [failed("a", 7, 0), failed("b", 13, 1), failed("c", 20, 2)],
        );
        expect(turns).toEqual([
          [1, minute(4), minute(6), "completed"],
          [2, minute(10), minute(12), "completed"],
          [3, minute(16), "unknown", "unfinished"],
          [4, minute(25), minute(30), "completed"],
        ]);
        expect(record).toMatchObject({ outcome: "completed", reachedStep: "tests" });
      });

      test("in the round noted for it, also when the run before it is gone", () => {
        const { record, turns } = turnsOf(
          [turn(4, 6), { ...turn(10, 12), round: 2 }, { ...turn(25), round: 5 }],
          [failed("d", 20, 3)],
        );
        expect(turns).toEqual([
          [1, minute(4), minute(6), "completed"],
          [2, minute(10), minute(12), "completed"],
          [5, minute(25), minute(30), "completed"],
        ]);
        expect(record.rounds).toBe(5);
      });

      test("a single one once, also when it was kept as well", () => {
        const single = [[1, minute(25), minute(30), "completed"]];
        for (const kept of [undefined, [], [turn(25, 30)], [turn(25)], PRIVATE, [PRIVATE, null]]) {
          expect(turnsOf(kept, []).turns).toEqual(single);
        }
      });

      test("in one round when it tests before its reviewers", () => {
        const { "address-findings": fix } = testedReview().stepRuntimes!;
        const workflow = review({
          phase: "interactive",
          stepRuntimes: { ...review().stepRuntimes, "address-findings": fix },
        });
        const { record, turns } = turnsOf([turn(21, 23)], [], workflow);
        expect(turns.map(([round]) => round)).toEqual([1, 1]);
        expect(record.rounds).toBe(1);
      });
    });

    test("says so when the step ran nothing", () => {
      const nothing = { validationRun: undefined };
      const passed = tested({ tests: undefined }, nothing).record;
      expect(passed).toMatchObject({ outcome: "completed", reachedStep: "tests" });
      expect(passed.steps.at(-1)).toMatchObject({
        step: "tests",
        startedAt: minute(30),
        endedAt: minute(41),
        result: "passed",
      });
      const unusable = tested(
        { outcome: "blocked", tests: { ...testItem("pending"), listProblem: PRIVATE } },
        nothing,
      ).record;
      expect(unusable).toMatchObject({ outcome: "failed", failureKind: "test-list" });
      expect(unusable.steps.at(-1)).toMatchObject({ step: "tests", result: "incomplete" });
    });

    test("puts a step that ran nothing in the round of the repair it follows", () => {
      const failedRun = (start: number) =>
        summarizeValidationRun(
          testRun("run-1", start, start + 1, [{ command: "mise run test", status: "failed" }]),
          0,
          false,
        )!;
      // Its Address Findings turn ran from 25 to 30, after the first run and before the second.
      for (const [start, round] of [
        [7, 2],
        [27, 1],
      ] as const) {
        const { record } = tested(
          { tests: undefined, history: [failedRun(start)] },
          { validationRun: undefined },
        );
        expect(record.steps.at(-1)).toMatchObject({
          step: "tests",
          round,
          startedAt: minute(30),
          result: "passed",
        });
        expect(record.steps.at(-1)).not.toHaveProperty("runId");
        expect(record.rounds).toBe(round);
      }
    });

    test("has not ended before the step has, whatever its phase says", () => {
      const waiting = { outcome: undefined, completedAt: undefined };
      const none = { ...waiting, startedAt: undefined, tests: undefined };
      for (const phase of ["ready", "interactive"] as const) {
        // Resting on its report, or after an Address Findings turn that was stopped.
        const { record, ended } = tested(none, { phase, validationRun: undefined });
        expect(ended).toBe(false);
        expect(record).toMatchObject({ outcome: "stopped", reachedStep: "address-findings" });
      }
      for (const overrides of [
        { phase: "preparing" },
        { phase: "paused", pausedFromPhase: "preparing" },
      ]) {
        const { record, ended } = tested({ ...waiting, active: true }, overrides);
        expect(ended).toBe(false);
        expect(record).toMatchObject({ outcome: "stopped", reachedStep: "tests" });
      }
    });

    test("that failed or was cancelled in the step ends there", () => {
      const waiting = { outcome: undefined, completedAt: undefined };
      const failed = tested({ ...waiting, active: true }, { phase: "failed", error: PRIVATE });
      expect(failed.ended).toBe(true);
      expect(failed.record).toMatchObject({
        outcome: "failed",
        reachedStep: "tests",
        endedAt: minute(50),
      });
      // Cancelled before its first run started.
      const { record } = tested(waiting, { phase: "cancelled", validationRun: undefined });
      expect(record).toMatchObject({ outcome: "cancelled", reachedStep: "tests" });
      expect(record.steps.at(-1)).toMatchObject({ step: "tests", result: "cancelled" });
    });

    test("last started when the step did, so running it again moves the end", () => {
      const again = testedReview({ startedAt: minute(60) }, { validationRun: undefined });
      expect(reviewLastStartedAt(again)).toBe(minute(60));
    });
  });
});
