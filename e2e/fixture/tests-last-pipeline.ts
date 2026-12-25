import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import {
  changeTests,
  validationRun,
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
  const run = validationRun({
    id: "listed-tests",
    status: running ? "running" : "completed",
    startedAt: at(240),
    completedAt: running ? undefined : at(300),
  });
  const list = changeTests();
  if (running) {
    list.status = "running";
    for (const item of list.items) {
      item.status = "pending";
      delete item.durationMs;
    }
    list.items[0] = {
      ...list.items[0]!,
      status: "passed",
      durationMs: 1_840,
    };
  }
  const sessions = [
    stage("build", "build", 0, 100, {
      implementationReport: {
        complete: true,
        summary: "Rounded totals per line instead of per invoice.",
        filesChanged: ["src/totals.ts", "tests/unit/totals.test.ts"],
        commandsRun: [],
        notes: [],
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

/** The same build paused on a check its ticket names, which failed for an unclear cause. */
export function blockedTestPipeline(
  stage: Stage,
  at: (seconds: number) => string,
): Partial<BuildPipeline> {
  const list = changeTests({ rules: "required", status: "finished" });
  list.items.push({
    id: "t4",
    kind: "command",
    target: "npm run e2e -- checkout",
    addedBy: "orkestrator",
    reason: "The ticket asks for it.",
    ticket: true,
    status: "failed",
    verdict: "undetermined",
    detail: "Failed: checkout pays with a saved card",
    headRef: list.headRef!,
    durationMs: 41_000,
    attempts: 2,
  });
  return {
    ...skippedTestPipeline(stage, at),
    testRules: "required",
    error:
      "Fix committed nothing and these checks still block the build: `npm run e2e -- checkout`.",
    changeTests: list,
  };
}

/** The same build paused, because a listed file skipped every test in it. */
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
    validationRun: validationRun({
      id: "listed-tests",
      status: "completed",
      startedAt: at(240),
      completedAt: at(300),
    }),
    changeTests: list,
  };
}
