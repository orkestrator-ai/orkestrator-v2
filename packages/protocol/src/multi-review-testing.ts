/**
 * The Test step of a Multi Review that tests after its fixes: Review, Address
 * Findings, Test, PR.
 *
 * The step reuses the build pipeline's list, checking and settling
 * (`change-tests.ts`, `core/test-selection/`) and the same project setting
 * (`pipeline-test-order.ts`). This is only what a Multi Review records about
 * it. Every reader imports these from `multi-review.ts`, which embeds them.
 *
 * Browser-safe. See `docs/architecture/test-step.md`, "Multi Review".
 */
import {
  isPipelineValidationSummary,
  MAX_PIPELINE_VALIDATION_HISTORY,
  type PipelineValidationSummary,
} from "./build-pipeline-validation-summary.js";
import {
  changeTestSizeText,
  changeTestStopWords,
  isChangeTestState,
  type ChangeTestState,
} from "./change-tests.js";
import {
  isReviewPackageReference,
  type ReviewPackageReference,
  type ReviewValidationRun,
} from "./review-workflow.js";
import { testGapCount, TESTS_NEED_A_LOOK } from "./test-gaps.js";
import {
  noTestsReason,
  ranNoTests,
  recordedTestRuns,
  testResults,
  testResultsLine,
  type TestResults,
} from "./test-results.js";

/** Rounds of fixing that failed tests may ask for before the review stops. */
export const MULTI_REVIEW_MAX_TEST_REPAIRS = 3;

const PROBLEM_MAX_LENGTH = 4_096;

/**
 * Present only on a review that tests after its fixes; a review without it runs
 * full validation before its reviewers, as every review once did. Written when
 * the review starts, so changing the project's setting never moves a running one.
 *
 * While the Test step is the current step ({@link active}) the review's phase
 * is `preparing`, the phase whose work is a validation run and no agent turn:
 * a client that predates the step still shows it as running.
 */
export interface MultiReviewTesting {
  order: "after-fixes";
  /** The change's tests: the lists handed over, the checked list and each result. */
  tests?: ChangeTestState;
  /** The sealed results of the newest finished run. `reviewPackage` stays the reviewers' one. */
  resultPackage?: ReviewPackageReference;
  /**
   * What each run of the step gave, oldest first and at most
   * {@link MAX_PIPELINE_VALIDATION_HISTORY}. `validationRun` is only the newest
   * run; the work history reads the earlier ones here.
   */
  history?: PipelineValidationSummary[];
  /** The Test step is the current step, also while the review is paused or failed in it. */
  active?: true;
  startedAt?: string;
  completedAt?: string;
  /** Address Findings turns the step asked for since the user last started one. */
  repairs?: number;
  /** The next Address Findings turn answers the Test step, not the review. */
  repairRequested?: true;
  /** The user ran the tests without addressing the findings: they are accepted as they are. */
  accepted?: true;
  /**
   * `passed`: nothing the change has to answer for is left; its list may hold
   * test gaps. `blocked`: a failure the change caused remains, the tests were
   * stopped, or, in a review from before the rules for required checks, a test
   * has no result or the list could not be used.
   */
  outcome?: "passed" | "blocked";
  /** Why the step is blocked. */
  problem?: string;
  /** Why no pull request opens although the tests passed. */
  autoPrProblem?: string;
  /** Why the newest Address Findings turn has no list, so Orkestrator's own is used. */
  missingList?: string;
}

type TestedReview = { phase: string; testing?: MultiReviewTesting };

/** Whether this review runs only its change's tests, once, after the fixes. */
export function multiReviewTestsRunAfterFixes(workflow: Pick<TestedReview, "testing">): boolean {
  return workflow.testing !== undefined;
}

/** Whether the review's Test step has ended and nothing started it again, so the review is over. */
export function multiReviewTestStepEnded(workflow: Pick<TestedReview, "testing">): boolean {
  return workflow.testing?.outcome !== undefined && !workflow.testing.active;
}

/**
 * The round of one of the step's runs, from 0: a run after another Address
 * Findings turn belongs to the next round, and one that only finishes or
 * repeats tests stays in its round. A run in the history keeps the round it has.
 */
export function multiReviewTestRound(
  workflow: Pick<TestedReview, "testing"> & {
    stepRuntimes?: { "address-findings"?: { startedAt: string } | undefined } | undefined;
  },
  runId: string,
): number {
  const history = workflow.testing?.history ?? [];
  const kept = history.find((run) => run.runId === runId);
  if (kept) return kept.iteration;
  const last = history.at(-1);
  if (!last) return 0;
  const fixedAt = workflow.stepRuntimes?.["address-findings"]?.startedAt;
  return last.iteration + (fixedAt && Date.parse(fixedAt) > Date.parse(last.startedAt) ? 1 : 0);
}

/** Whether the Test step is the review's current step (running, paused or failed). */
export function isMultiReviewTestStep(workflow: Pick<TestedReview, "testing">): boolean {
  return workflow.testing?.active === true;
}

/**
 * Whether the review failed in a step that follows its report, Address Findings
 * or Test. The service runs those on both engines, so the report stands and
 * that step alone can be retried; an earlier failure on the graph engine
 * belongs to its graph run.
 */
export function multiReviewFailedAfterReport(
  workflow: TestedReview & { consolidatedReport?: unknown; addressFindingsLaunch?: unknown },
): boolean {
  return (
    workflow.phase === "failed" &&
    workflow.testing !== undefined &&
    (isMultiReviewTestStep(workflow) ||
      (workflow.consolidatedReport !== undefined && workflow.addressFindingsLaunch !== undefined))
  );
}

/**
 * Whether the user can start the Test step now: the review is over and nothing
 * is running. It runs without fixing anything, and repeats only the tests that
 * still need a result or whose result a later commit could change.
 */
export function canRunMultiReviewTests(
  workflow: TestedReview & {
    addressPromptPending?: boolean;
    addressFindingsSession?: { status: string };
    autoPrLaunch?: { state: string };
  },
): boolean {
  return (
    workflow.testing !== undefined &&
    !workflow.testing.active &&
    (workflow.phase === "ready" || workflow.phase === "interactive") &&
    workflow.addressPromptPending !== true &&
    workflow.addressFindingsSession?.status !== "running" &&
    workflow.autoPrLaunch?.state !== "pending"
  );
}

/** What the step's runs ran, or undefined while its list is empty. */
export function multiReviewTestResults(
  workflow: Pick<TestedReview, "testing"> & { validationRun?: ReviewValidationRun | undefined },
): TestResults | undefined {
  const { testing, validationRun } = workflow;
  return testing?.tests?.items.length
    ? testResults(testing.tests, recordedTestRuns(testing.history, validationRun))
    : undefined;
}

/**
 * What to call a Test step that let the review go on. Only tests that ran and
 * left no gap are a pass.
 */
export function multiReviewTestsEnded(
  workflow: Pick<TestedReview, "testing"> & { validationRun?: ReviewValidationRun | undefined },
): "Tests passed" | typeof TESTS_NEED_A_LOOK | "No tests ran" {
  if (testGapCount(workflow.testing?.tests) > 0) return TESTS_NEED_A_LOOK;
  const results = multiReviewTestResults(workflow);
  return !results || ranNoTests(results) ? "No tests ran" : "Tests passed";
}

/**
 * One line for a surface that shows no list: "Tests passed. 27 tests passed, 0
 * failed, 0 skipped. 3 checks passed. 90 seconds."
 */
export function multiReviewTestStepText(
  workflow: Pick<TestedReview, "testing"> & { validationRun?: ReviewValidationRun | undefined },
): string | null {
  const testing = workflow.testing;
  if (!testing) return null;
  const tests = testing.tests;
  const size = tests?.items.length ? changeTestSizeText(tests) : undefined;
  if (testing.active && tests?.capacityStop) {
    return `The tests have not run: ${changeTestStopWords(tests.capacityStop).because}.`;
  }
  if (testing.active) return size ? `Testing ${size}.` : "Choosing the tests this change needs.";
  if (testing.outcome === "passed") {
    const results = multiReviewTestResults(workflow);
    const ended = multiReviewTestsEnded(workflow);
    if (!tests || !results) {
      if (ended === TESTS_NEED_A_LOOK) return `${ended}. No tests ran.`;
      return `No tests ran. ${noTestsReason(tests) ?? "This change needs no test."}`;
    }
    const line = testResultsLine(tests, results);
    return ended === "No tests ran" ? line : `${ended}. ${line}`;
  }
  if (testing.outcome === "blocked") {
    return `Tests are not passing. ${testing.problem ?? ""}`.trim();
  }
  return "Tests have not run yet. They run after the findings are addressed.";
}

const KEYS = new Set<string>([
  "order",
  "tests",
  "resultPackage",
  "history",
  "active",
  "startedAt",
  "completedAt",
  "repairs",
  "repairRequested",
  "accepted",
  "outcome",
  "problem",
  "autoPrProblem",
  "missingList",
] satisfies Array<keyof MultiReviewTesting>);

export function isMultiReviewTesting(value: unknown): value is MultiReviewTesting {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const testing = value as Record<string, unknown>;
  const flag = (entry: unknown) => entry === undefined || entry === true;
  const date = (entry: unknown) =>
    entry === undefined || (typeof entry === "string" && Number.isFinite(Date.parse(entry)));
  const problem = (entry: unknown) =>
    entry === undefined || (typeof entry === "string" && entry.length <= PROBLEM_MAX_LENGTH);
  return (
    Object.keys(testing).every((key) => KEYS.has(key)) &&
    testing.order === "after-fixes" &&
    (testing.tests === undefined || isChangeTestState(testing.tests)) &&
    (testing.resultPackage === undefined || isReviewPackageReference(testing.resultPackage)) &&
    (testing.history === undefined ||
      (Array.isArray(testing.history) &&
        testing.history.length <= MAX_PIPELINE_VALIDATION_HISTORY &&
        testing.history.every(isPipelineValidationSummary))) &&
    flag(testing.active) &&
    date(testing.startedAt) &&
    date(testing.completedAt) &&
    (testing.repairs === undefined ||
      (Number.isSafeInteger(testing.repairs) && (testing.repairs as number) >= 0)) &&
    flag(testing.repairRequested) &&
    flag(testing.accepted) &&
    (testing.outcome === undefined ||
      testing.outcome === "passed" ||
      testing.outcome === "blocked") &&
    problem(testing.problem) &&
    problem(testing.autoPrProblem) &&
    problem(testing.missingList)
  );
}

/** A list row's copy: without the tests and earlier runs, which no list shows. */
export function omitMultiReviewTestDetail<T>(testing: T): T {
  if (typeof testing !== "object" || testing === null) return testing;
  const { tests: _tests, history: _history, ...rest } = testing as Record<string, unknown>;
  return rest as T;
}

/**
 * `snapshot` split for a record read: a client that predates the Test step
 * refuses a review with a field it does not know, and would lose the whole
 * review. The field therefore travels beside the snapshot on the record, which
 * lets unknown fields through, and `joinMultiReviewTesting` puts it back.
 */
export function splitMultiReviewTesting<T>(snapshot: T): { snapshot: T; testing?: unknown } {
  if (typeof snapshot !== "object" || snapshot === null || !("testing" in snapshot)) {
    return { snapshot };
  }
  const { testing, ...rest } = snapshot as Record<string, unknown>;
  return { snapshot: rest as T, ...(testing === undefined ? {} : { testing }) };
}

/** A record's snapshot with its Test step back in place. */
export function joinMultiReviewTesting(entry: { snapshot?: unknown; testing?: unknown }): unknown {
  const { snapshot, testing } = entry;
  return testing === undefined || typeof snapshot !== "object" || snapshot === null
    ? snapshot
    : { ...snapshot, testing };
}
