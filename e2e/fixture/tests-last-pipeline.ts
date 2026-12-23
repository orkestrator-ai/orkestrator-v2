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
