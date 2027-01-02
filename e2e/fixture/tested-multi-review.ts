import { KEPT_ENTRY_NOTE_PREFIX } from "@orkestrator/protocol/fix-report-entries";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import {
  changeTests,
  testedRun,
} from "../../apps/web/src/components/build-pipeline/pipeline-test-fixture";

/**
 * Where a review that tests after its fixes stands, for `?tests=`: `waiting`
 * and `running` are the steps before a result; `passed`, `blocked` and `clean`
 * have one, the last after a report with nothing to fix. `failed` is a graph
 * engine review whose Test step failed after its graph run ended.
 */
export type TestedReviewState = "waiting" | "running" | "passed" | "blocked" | "clean" | "failed";

const BLOCKED =
  "1 listed entry failed or gave no result: test `tests/unit/invoice.test.ts` (1 failed).";

/** `workflow` in the order Review, Address Findings, Test, PR. */
export function testedMultiReview(
  workflow: MultiReviewWorkflow,
  state: TestedReviewState,
): MultiReviewWorkflow {
  const tests = changeTests();
  for (const item of tests.items) if (item.addedBy === "build") item.addedBy = "fix";
  const base: MultiReviewWorkflow = {
    ...workflow,
    id: `${workflow.id}-tests-${state}`,
    validationRun: undefined,
    autoPr: true,
    testing: { order: "after-fixes" },
    reviewPackage: {
      kind: "file",
      id: "fixture-package",
      round: 1,
      preparedAt: workflow.createdAt,
      targetBranch: workflow.targetBranch,
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      filePath: ".orkestrator/review-packages/fixture-package.json",
      sha256: "c".repeat(64),
      bytes: 2048,
      changedFileCount: 2,
      // What preparation left out of its accepted hand-over.
      limitations: [`${KEPT_ENTRY_NOTE_PREFIX}limitation: The import path has no test.`],
    },
  };
  if (state === "waiting") return base;
  const startedAt = new Date(Date.now() - 40_000).toISOString();
  const { "address-findings": fixes, ...earlier } = base.stepRuntimes ?? {};
  if (fixes) {
    base.addressFindingsLaunch = { kind: "default" };
    base.stepRuntimes = {
      ...earlier,
      "address-findings": { ...fixes, completedAt: startedAt, tokenCount: 64_000 },
    };
  }
  const completedAt = new Date(Date.now() - 10_000).toISOString();
  if (state === "running") {
    for (const item of tests.items.slice(1)) {
      item.status = "pending";
      delete item.durationMs;
    }
    return {
      ...base,
      phase: "preparing",
      validationRun: testedRun({ status: "running", startedAt, completedAt: undefined }),
      testing: {
        order: "after-fixes",
        active: true,
        startedAt,
        tests: { ...tests, status: "running" },
      },
    };
  }
  if (state === "failed") {
    return {
      ...base,
      engine: "graph",
      graphRun: { runId: "fixture-run", projectedRevision: 1, settled: true },
      phase: "failed",
      error: "The test runner stopped before any listed test finished",
      testing: { order: "after-fixes", active: true, startedAt, tests },
    };
  }
  const finished = { ...base, validationRun: testedRun({ startedAt, completedAt }) };
  if (state === "blocked") {
    tests.items[1] = {
      ...tests.items[1]!,
      status: "failed",
      detail: "1 failed: rounds each line",
    };
    return {
      ...finished,
      autoPrLaunch: { state: "skipped", requestId: "", message: `No pull request. ${BLOCKED}` },
      testing: {
        order: "after-fixes",
        startedAt,
        completedAt,
        repairs: 3,
        outcome: "blocked",
        problem: BLOCKED,
        tests,
      },
    };
  }
  return {
    ...finished,
    testing: { order: "after-fixes", startedAt, completedAt, outcome: "passed", tests },
  };
}
