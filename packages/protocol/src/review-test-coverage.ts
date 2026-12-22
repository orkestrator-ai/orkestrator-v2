/**
 * How strongly a code review asks for tests.
 *
 * - `strict` (the default): the review contract's original wording. Every gap
 *   in changed behaviour, edge cases, error paths and complex branches.
 * - `lenient`: a missing test is reported only with a realistic mistake it
 *   would catch and the reason nothing else would. Only findings about tests
 *   change; the standard for bugs and security stays the same.
 *
 * The app setting (Settings → Review, global `reviewTestCoverage`) applies
 * unless the project has its own (`reviewTestCoverage` in its repository
 * settings; absent is "Use app default"). A review records the mode it
 * started with, so a setting changed while it runs does not change it. Records
 * write only what differs from the default where an older reader would refuse
 * an unknown field, so a record without a mode is `strict`.
 *
 * Browser-safe. See `docs/architecture/review-preparation.md`.
 */

export const REVIEW_TEST_COVERAGE_MODES = ["strict", "lenient"] as const;

export type ReviewTestCoverageMode = (typeof REVIEW_TEST_COVERAGE_MODES)[number];

export const DEFAULT_REVIEW_TEST_COVERAGE_MODE: ReviewTestCoverageMode = "strict";

export const REVIEW_TEST_COVERAGE_LABELS: Record<ReviewTestCoverageMode, string> = {
  strict: "Strict",
  lenient: "Lenient",
};

/** One sentence per mode, shown beside the choice. */
export const REVIEW_TEST_COVERAGE_DESCRIPTIONS: Record<ReviewTestCoverageMode, string> = {
  strict:
    "Reviews ask for tests of all changed behavior, edge cases, error paths and complex branches.",
  lenient:
    "Reviews ask for a test only when it would catch a realistic mistake that nothing else catches.",
};

export function isReviewTestCoverageMode(value: unknown): value is ReviewTestCoverageMode {
  return value === "strict" || value === "lenient";
}

/** A setting or recorded mode, with a missing or unreadable one read as the default. */
export function reviewTestCoverageMode(value: unknown): ReviewTestCoverageMode {
  return isReviewTestCoverageMode(value) ? value : DEFAULT_REVIEW_TEST_COVERAGE_MODE;
}

/** The mode a new review of a project takes: the project's own choice, else the app's. */
export function resolveReviewTestCoverageMode(
  global: { reviewTestCoverage?: unknown } | null | undefined,
  repository: { reviewTestCoverage?: unknown } | null | undefined,
): ReviewTestCoverageMode {
  return isReviewTestCoverageMode(repository?.reviewTestCoverage)
    ? repository.reviewTestCoverage
    : reviewTestCoverageMode(global?.reviewTestCoverage);
}

/** Points 3 and later of the coverage review in lenient mode (`review-workflow.ts`). */
export const LENIENT_TEST_COVERAGE_STEPS = `3. Report a missing test only when you can name a realistic mistake it would catch and explain why the type checker, linter and existing tests would miss it. Prefer extending an existing test to adding one.
4. Report only gaps introduced by this change. Also report a test added by this change that could not fail for a realistic mistake, or that repeats an existing test.`;

export const LENIENT_TEST_COVERAGE_SCOPE_STEP =
  "6. State the mistake and why the existing checks would miss it in the finding itself. The same standard applies to an issue in the `testing` category that asks for a test. It applies only to findings about tests: report bugs, security problems and every other issue exactly as the code review above requires.";

/** Said to the consolidator only in lenient mode, so merging does not bring gaps back. */
export const LENIENT_TEST_COVERAGE_CONSOLIDATION_RULE =
  "This review asks for tests leniently. Carry a coverage gap, or an issue that asks for a missing test, forward only when a report names a realistic mistake the test would catch and explains why the type checker, linter and existing tests would miss it; leave out any that does not, and never add one. Carry forward a finding that a test added by this change could not fail for a realistic mistake or repeats an existing test. This is the only exception to carrying every finding forward, and it applies only to findings about tests.";
