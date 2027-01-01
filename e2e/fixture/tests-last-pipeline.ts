import { KEPT_ENTRY_NOTE_PREFIX } from "@orkestrator/protocol/fix-report-entries";
import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import {
  changeTests,
  testedRun,
} from "../../apps/web/src/components/build-pipeline/pipeline-test-fixture";

type Stage = (
  phase: PipelineSession["phase"],
  key: string,
  start: number,
  duration: number | null,
  overrides?: Partial<PipelineSession>,
) => PipelineSession;

/**
 * A build in the order Build, Review, Fix, Test, Verify, PR. `running` stops it
 * in its Test step after a repair; otherwise it finished after a clean review.
 */
export function testsLastPipeline(
  running: boolean,
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  const run = testedRun({
    status: running ? "running" : "completed",
    startedAt: at(240),
    completedAt: running ? undefined : at(300),
  });
  if (running) {
    delete run.results[1]!.testSummary;
    run.results[1] = { ...run.results[1]!, status: "running", exitCode: null };
  }
  const list = changeTests();
  if (running) {
    list.status = "running";
    for (const item of list.items) {
      if (item.kind === "check") continue;
      item.status = "pending";
      delete item.durationMs;
      delete item.runId;
      delete item.commandId;
    }
  }
  const sessions = [
    stage("build", "build", 0, 100, {
      implementationReport: {
        complete: true,
        summary: "Rounded totals per line instead of per invoice.",
        filesChanged: ["src/totals.ts", "tests/unit/totals.test.ts"],
        commandsRun: [
          {
            command: "bun test tests/unit/totals.test.ts",
            result: "passed",
            summary: "12 passed.",
          },
        ],
        notes: [
          `${KEPT_ENTRY_NOTE_PREFIX}failed check \`bun test tests/browser/invoice.test.ts\` (The browser did not start.)`,
          "The old rounding helper stays for the archive import.",
        ],
        limitations: [],
      },
    }),
    stage("review", "review", 110, 60),
    ...(running ? [stage("address-findings", "fix", 180, 50)] : []),
    ...(running ? [] : [stage("verify", "verify", 310, 40), stage("pr", "ship", 360, 20)]),
  ];
  return {
    testOrder: "after-fixes",
    phase: running ? "preparing-package" : "complete",
    sessions,
    currentSessionIndex: sessions.length - 1,
    validationRun: run,
    changeTests: list,
  };
}

/**
 * A build in its Test step on a machine other pipelines fill. Its command waits
 * in the queue, or with `stopped` waited so long that the step did not complete.
 */
export function fullMachinePipeline(
  stopped: boolean,
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  const pipeline = testsLastPipeline(true, stage, at);
  const run = pipeline.validationRun!;
  const list = pipeline.changeTests!;
  const waiting = { exitCode: null, durationMs: 0, startedAt: undefined };
  const waitedMs = stopped ? 12 * 60 * 60_000 : 7 * 60_000;
  run.results[1] = stopped
    ? {
        ...run.results[1]!,
        ...waiting,
        status: "incomplete",
        queuedMs: waitedMs,
        capacityWaitMs: waitedMs,
        limitation: "Host capacity wait expired; command did not run",
      }
    : {
        ...run.results[1]!,
        ...waiting,
        status: "queued",
        queuedMs: waitedMs,
        queueReason:
          "Waiting for worker slots; 16/16 slots and 16384/42598 MiB reserved; needs 1-4 slots and 4096 MiB.",
        queueWait: {
          kind: "slots",
          usedWorkers: 16,
          totalWorkers: 16,
          neededWorkers: 1,
          usedMemoryMiB: 16_384,
          totalMemoryMiB: 42_598,
          neededMemoryMiB: 4_096,
          holders: [
            { name: "invoice-export", workers: 8, commands: 1, since: Date.parse(at(-9_000)) },
            { name: "checkout-redesign", workers: 8, commands: 1, since: Date.parse(at(-6_600)) },
          ],
          startsItselfAt: Date.parse(at(240 + 600)),
        },
      };
  if (stopped) {
    run.status = "completed";
    run.completedAt = at(240 + waitedMs / 1_000);
    list.status = "listed";
    for (const item of list.items) {
      if (item.status === "pending") item.capacityWaitMs = waitedMs;
    }
    list.capacityStop = {
      reason:
        "The machine had no room for 2 tests and checks this change needs within 12 hours, so the change is not tested. The tests are queued again by themselves and run as soon as there is room.",
      at: at(240 + waitedMs / 1_000),
      retryAt: at(840 + waitedMs / 1_000),
    };
  }
  return pipeline;
}

/** A build whose Test step did not complete, because each of its runners was lost. */
export function lostRunnerPipeline(
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  const pipeline = fullMachinePipeline(true, stage, at);
  const list = pipeline.changeTests!;
  const run = pipeline.validationRun!;
  const reason =
    "The test runner stopped before this finished, for example because the machine restarted.";
  run.status = "failed";
  run.error = reason;
  const { queuedMs: _queued, capacityWaitMs: _waited, ...left } = run.results[1]!;
  run.results[1] = { ...left, status: "pending", limitation: null };
  for (const item of list.items) {
    if (item.status !== "pending") continue;
    delete item.capacityWaitMs;
    item.unstarted = { runs: 5, reason, cause: "runner-lost" };
    item.rerunReason = `It had not started: ${reason}`;
  }
  list.capacityStop = {
    ...list.capacityStop!,
    cause: "runner-lost",
    reason: `In 5 runs in a row 2 tests and checks this change needs could not start, so the change is not tested. The tests are queued again by themselves. The last run: ${reason}`,
  };
  return pipeline;
}

/** A build in its Test step whose runner has given no sign of life for a while. */
export function silentRunnerPipeline(
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  const pipeline = fullMachinePipeline(false, stage, at);
  const list = pipeline.changeTests!;
  const since = at(300);
  list.runs = [
    {
      runId: pipeline.validationRun!.id,
      headRef: list.headRef!,
      startedAt: at(240),
      items: list.items.length,
      lost: { tries: 0, since, retryAt: at(420) },
    },
  ];
  return pipeline;
}

/** A finished build whose list holds checks without a pass, one for each common reason. */
export function gapTestPipeline(
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  const list = changeTests({ rules: "required", status: "finished" });
  const entry = { addedBy: "orkestrator", headRef: list.headRef! } as const;
  list.items.push(
    {
      ...entry,
      id: "t4",
      kind: "command",
      target: "npm run e2e -- checkout",
      reason: "The ticket asks for it.",
      ticket: true,
      status: "failed",
      verdict: "undetermined",
      detail: "Failed: checkout pays with a saved card",
      gap: "It still failed after one fix, and the cause is unclear: checkout pays with a saved card.",
      durationMs: 41_000,
      attempts: 2,
    },
    {
      ...entry,
      id: "t5",
      kind: "command",
      target: "docker compose run --rm migrations",
      reason: "The ticket asks for it.",
      ticket: true,
      status: "unfinished",
      machineProblem: "The program docker is not installed on this machine.",
      gap: "The program docker is not installed on this machine.",
    },
    ...["apple", "card", "invoice", "transfer"].map((name) => ({
      ...entry,
      id: `live-${name}`,
      kind: "file" as const,
      target: `tests/live/${name}.test.ts`,
      reason: "Uses src/totals.ts",
      status: "skipped" as const,
      gap: "Every test in this file skipped itself.",
    })),
  );
  return {
    ...testsLastPipeline(false, stage, at),
    testRules: "required",
    changeTests: list,
  };
}

/**
 * A finished build whose change still breaks a check after the last Fix, so its
 * pull request opened and is not ready.
 */
export function notReadyPipeline(
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  const list = changeTests({ rules: "required", status: "finished" });
  list.items.push({
    id: "t4",
    kind: "check",
    target: "bun run lint",
    addedBy: "build",
    reason: "Lint",
    status: "failed",
    verdict: "related",
    caused: true,
    fixAsked: true,
    unrepaired: true,
    headRef: list.headRef!,
    attempts: 3,
    durationMs: 4_100,
    detail:
      "Exit code 1. Its error names `src/totals.ts`, which this change added. The error: src/totals.ts:12:7: error: 'rounded' is assigned a value but never used",
  });
  return {
    ...testsLastPipeline(false, stage, at),
    testRules: "required",
    changeTests: list,
  };
}

/** An older build, paused because a listed file skipped every test in it. */
export function skippedTestPipeline(
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  const list = changeTests();
  list.items[1] = {
    ...list.items[1]!,
    target: "tests/live/invoice.test.ts",
    status: "skipped",
    detail: "Every test in this file skipped itself.",
  };
  list.items.push({
    id: "t4",
    kind: "command",
    target: "bun run test:docker",
    addedBy: "build",
    reason: "Covers the container export.",
    status: "skipped",
    detail: "On demand, not run: no changed file matches docker/**.",
  });
  return {
    ...testsLastPipeline(true, stage, at),
    phase: "paused",
    pausedFromPhase: "preparing-package",
    error:
      "Fix committed nothing and tests still have no result: tests/live/invoice.test.ts. Resume to send them to Fix again, restart an earlier step, or cancel the build.",
    validationRun: testedRun({ startedAt: at(240), completedAt: at(300) }),
    changeTests: list,
  };
}

/** A finished build of a change that needs no test. */
export function untestedPipeline(
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  return {
    ...testsLastPipeline(false, stage, at),
    validationRun: undefined,
    changeTests: changeTests({
      items: [],
      runs: [],
      notes: ["Only documentation changed, and no test reads it."],
      notCovered: [],
    }),
  };
}

/** A finished build whose suite failed, was fixed and ran again. */
export function twiceTestedPipeline(
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  const suite = "cargo test --workspace";
  const list = changeTests({ suiteFiles: undefined, notCovered: [] });
  list.items = [
    {
      ...list.items[0]!,
      kind: "command",
      target: suite,
      reason: "The change is in Rust.",
      attempts: 2,
      rerunReason: "It failed, and a fix followed.",
    },
    { ...list.items[2]!, target: "cargo clippy" },
  ];
  const run = testedRun({ startedAt: at(320), completedAt: at(400) });
  run.results[0]!.command = "cargo clippy";
  run.results[1] = {
    ...run.results[1]!,
    command: suite,
    durationMs: 78_000,
    testSummary: { passed: 46, failed: 0, skipped: 1, source: "output" },
  };
  const sessions = [
    stage("build", "build", 0, 100),
    stage("review", "review", 110, 60),
    stage("address-findings", "fix", 250, 50),
    stage("verify", "verify", 410, 40),
    stage("pr", "ship", 460, 20),
  ];
  return {
    testOrder: "after-fixes",
    phase: "complete",
    sessions,
    currentSessionIndex: sessions.length - 1,
    validationHistory: [
      {
        runId: "first-run",
        iteration: 0,
        status: "completed",
        headRef: "b".repeat(40),
        startedAt: at(180),
        completedAt: at(240),
        commands: [
          {
            id: "test-01",
            command: suite,
            status: "failed",
            exitCode: 101,
            durationMs: 61_000,
            testsRun: 46,
            testSummary: { passed: 44, failed: 2, skipped: 1, source: "output" },
          },
        ],
      },
    ],
    validationRun: run,
    changeTests: list,
  };
}
