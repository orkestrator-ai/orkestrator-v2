/**
 * Per-test results of one validation command, for the Tests table's
 * expandable rows.
 *
 * The validation worker collects them after the command exits, from the JUnit
 * XML reports the command wrote (into `ORKESTRATOR_TEST_REPORT_DIR` or a
 * runner's default report folder) or, when there are none, from the test
 * lines the runner printed. It saves them beside the command's output as
 * `validation-NN.tests.json`, and `get_review_validation_tests` reads them back
 * with the verdicts the failure triage gave each failing test.
 *
 * This is evidence for a reader, never a verdict: a command's status comes
 * from its exit code alone, and a command whose output names no tests simply
 * has no list.
 */
import {
  isValidationCheckCause,
  VALIDATION_FAILURE_VERDICTS,
  type ValidationCheckCause,
  type ValidationFailureVerdict,
} from "./validation-failure-triage.js";

export const REVIEW_VALIDATION_TEST_STATUSES = ["passed", "failed", "skipped"] as const;
export type ReviewValidationTestStatus = (typeof REVIEW_VALIDATION_TEST_STATUSES)[number];

/**
 * - `junit`: JUnit XML reports the command wrote.
 * - `output`: test lines and totals the runner printed (Bun, Vitest, Jest,
 *   Playwright, pytest, unittest, Go, Cargo).
 */
export const REVIEW_VALIDATION_TEST_SOURCES = ["junit", "output"] as const;
export type ReviewValidationTestSource = (typeof REVIEW_VALIDATION_TEST_SOURCES)[number];

/** Most tests one command's list keeps. Failures are kept first. */
export const REVIEW_VALIDATION_TESTS_MAX = 20_000;
/** Most failing tests that keep a message. */
export const REVIEW_VALIDATION_TEST_MESSAGES_MAX = 1_000;
export const REVIEW_VALIDATION_TEST_MESSAGE_MAX_LENGTH = 4_000;
export const REVIEW_VALIDATION_TEST_NAME_MAX_LENGTH = 500;
export const REVIEW_VALIDATION_TEST_FILE_MAX_LENGTH = 1_024;
export const REVIEW_VALIDATION_TEST_GROUPS_MAX = 8;
export const REVIEW_VALIDATION_TEST_RUNNER_MAX_LENGTH = 32;
/** Most triaged failures one report carries. */
export const REVIEW_VALIDATION_TEST_VERDICTS_MAX = 100;
/** Size bound of a saved `validation-NN.tests.json`. */
export const REVIEW_VALIDATION_TESTS_FILE_MAX_BYTES = 16 * 1024 * 1024;
/** Most files a summary counts one by one, and the size of that list. */
export const REVIEW_VALIDATION_TEST_SUMMARY_FILES_MAX = 200;
export const REVIEW_VALIDATION_TEST_SUMMARY_FILES_MAX_BYTES = 8 * 1024;

/**
 * A program, a shared library or a system package that is missing on the
 * machine a test ran on. A path is cut to its last two parts, without a user's
 * home folder.
 */
export interface ReviewValidationMissing {
  kind: "program" | "library" | "package";
  name: string;
}

/** What a look on the machine found for a name someone gave as missing. */
export interface ReviewValidationLookedFor {
  name: string;
  /** `unknown` when it could not be checked there. */
  state: "missing" | "installed" | "unknown";
  /** The change edits it in a list of the project's packages, so an install provides it. */
  projectDependency?: true;
}

/**
 * What a failed command names as missing where it stopped, looked up on the
 * machine and in the change.
 */
export interface ReviewValidationStoppedBy {
  missing: ReviewValidationMissing[];
  /** Why that does not explain the failure, in a sentence. Absent when it does. */
  refused?: string;
}

export const REVIEW_VALIDATION_MISSING_MAX = 8;
export const REVIEW_VALIDATION_LOOK_FOR_MAX = 50;
export const REVIEW_VALIDATION_MISSING_NAME_MAX_LENGTH = 300;

export interface ReviewValidationTestCase {
  /**
   * The test file, or the runner's top-level group when it names no file (a
   * Go package, a Java class, a Cargo test binary). Null when neither is known.
   */
  file: string | null;
  /** Enclosing groups below the file, outermost first (`describe` blocks, classes). */
  groups: string[];
  name: string;
  status: ReviewValidationTestStatus;
  durationMs?: number;
  /**
   * Set when the runner reported only a total for a file (Vitest's default
   * reporter): this row stands for `count` tests of that status.
   */
  count?: number;
  /** The start of a failing test's error, as the runner reported it. */
  message?: string;
  /**
   * What this failing test's own error says is missing and is: checked on the
   * machine that ran it. Only for a reader that asked (`lookFor`).
   */
  missing?: ReviewValidationMissing[];
  /** The names in `lookFor` that this failing test's own output says are missing. */
  namesMissing?: string[];
  /** What reported it: `junit`, or the runner whose output named it. */
  runner: string;
  /**
   * Whether all tests of this row's file ran: true when the runner showed that
   * the file was done, false when it was or may have been left partway. Absent
   * when nothing says, as in most JUnit reports.
   */
  fileComplete?: boolean;
  /**
   * Set beside `fileComplete: true` when only this shows it: the runner went on to
   * this file. It shows nothing when nobody asked for that file, because a test may
   * have started a run of its own.
   */
  nextFile?: string;
  /**
   * The command was stopped before its runner showed that the clean-up after this test
   * ended. pytest gives a test's result before that.
   */
  cleanupOpen?: true;
}

export interface ReviewValidationTestSummary {
  passed: number;
  failed: number;
  skipped: number;
  source: ReviewValidationTestSource;
  /** A collection limit or unreadable report prevented complete counts. */
  partial?: boolean;
  /**
   * The runner ran tests that it neither named nor counted (Go without `-v`, a
   * test program that crashed), so the real numbers may be higher.
   */
  lowerBound?: boolean;
  /**
   * Counts per test file, files with a failure first, so that a file which ran
   * again in a later run is counted once ({@link ReviewValidationTestFileCounts}).
   */
  files?: ReviewValidationTestFileCounts[];
  /** `files` was cut at its bound, or some tests named no file. */
  filesOmitted?: boolean;
}

/** Path, then passed, failed and skipped tests. */
export type ReviewValidationTestFileCounts = [
  file: string,
  passed: number,
  failed: number,
  skipped: number,
];

/** What the worker saves as `validation-NN.tests.json`. */
export interface ReviewValidationTestFile {
  version: 1;
  summary: ReviewValidationTestSummary;
  tests: ReviewValidationTestCase[];
  /** Tests the summary counts but the list dropped at its bound. */
  omitted: number;
}

/** The failure triage's verdict on one failing test of this command. */
export interface ReviewValidationTestVerdict {
  file: string | null;
  name: string;
  outcome: "failed" | "flaky";
  verdict: ValidationFailureVerdict;
  reasons: string[];
}

/** `get_review_validation_tests`: one command's per-test results. */
export interface ReviewValidationTestReport {
  resultId: string;
  status: "pending" | "queued" | "running" | "passed" | "failed" | "skipped" | "incomplete";
  /** Absent when the command named no tests the worker could read. */
  summary?: ReviewValidationTestSummary;
  tests: ReviewValidationTestCase[];
  omitted: number;
  /** From the review package's failure triage, when one was sealed for this run. */
  verdicts?: ReviewValidationTestVerdict[];
  /** The triage found that the listed failures do not explain the whole failure. */
  unattributed?: boolean;
  /** `unattributed` says only that the triage left out failures beyond its bound. */
  verdictsOmitted?: true;
  /** The output names an error outside any test, which the listed tests need not show. */
  outsideTests?: true;
  /** Why this format, lint, type or guard check failed, from the same triage. */
  check?: ValidationCheckCause;
  /** One entry for each name in `lookFor`. */
  lookedFor?: ReviewValidationLookedFor[];
  /** What the whole command stopped for. Only for a reader that asked (`lookFor`). */
  stoppedBy?: ReviewValidationStoppedBy;
}

const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const uint = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const bounded = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length <= max && !v.includes("\0");

const missingName = (v: unknown): v is string =>
  bounded(v, REVIEW_VALIDATION_MISSING_NAME_MAX_LENGTH) && v.length > 0;
const listOf = (v: unknown, max: number, check: (entry: unknown) => boolean): boolean =>
  v === undefined || (Array.isArray(v) && v.length <= max && v.every(check));

/** Names of programs, libraries or packages that some output gives as missing. */
export function isReviewValidationMissingList(value: unknown): value is ReviewValidationMissing[] {
  return (
    value !== undefined &&
    listOf(
      value,
      REVIEW_VALIDATION_MISSING_MAX,
      (entry) =>
        object(entry) &&
        ["program", "library", "package"].includes(String(entry.kind)) &&
        missingName(entry.name),
    )
  );
}

export function isReviewValidationTestSummary(
  value: unknown,
): value is ReviewValidationTestSummary {
  return (
    object(value) &&
    uint(value.passed) &&
    uint(value.failed) &&
    uint(value.skipped) &&
    (value.partial === undefined || typeof value.partial === "boolean") &&
    (value.lowerBound === undefined || typeof value.lowerBound === "boolean") &&
    (value.files === undefined ||
      (Array.isArray(value.files) &&
        value.files.length <= REVIEW_VALIDATION_TEST_SUMMARY_FILES_MAX &&
        value.files.every(
          (entry) =>
            Array.isArray(entry) &&
            entry.length === 4 &&
            bounded(entry[0], REVIEW_VALIDATION_TEST_FILE_MAX_LENGTH) &&
            entry.slice(1).every(uint),
        ))) &&
    (value.filesOmitted === undefined || typeof value.filesOmitted === "boolean") &&
    REVIEW_VALIDATION_TEST_SOURCES.includes(value.source as ReviewValidationTestSource)
  );
}

export function isReviewValidationTestCase(value: unknown): value is ReviewValidationTestCase {
  return (
    object(value) &&
    (value.file === null || bounded(value.file, REVIEW_VALIDATION_TEST_FILE_MAX_LENGTH)) &&
    Array.isArray(value.groups) &&
    value.groups.length <= REVIEW_VALIDATION_TEST_GROUPS_MAX &&
    value.groups.every((group) => bounded(group, REVIEW_VALIDATION_TEST_NAME_MAX_LENGTH)) &&
    bounded(value.name, REVIEW_VALIDATION_TEST_NAME_MAX_LENGTH) &&
    REVIEW_VALIDATION_TEST_STATUSES.includes(value.status as ReviewValidationTestStatus) &&
    (value.durationMs === undefined || uint(value.durationMs)) &&
    (value.count === undefined || (uint(value.count) && value.count >= 1)) &&
    (value.message === undefined ||
      bounded(value.message, REVIEW_VALIDATION_TEST_MESSAGE_MAX_LENGTH)) &&
    (value.missing === undefined || isReviewValidationMissingList(value.missing)) &&
    listOf(value.namesMissing, REVIEW_VALIDATION_MISSING_MAX, missingName) &&
    (value.fileComplete === undefined || typeof value.fileComplete === "boolean") &&
    (value.nextFile === undefined ||
      bounded(value.nextFile, REVIEW_VALIDATION_TEST_FILE_MAX_LENGTH)) &&
    (value.cleanupOpen === undefined || value.cleanupOpen === true) &&
    bounded(value.runner, REVIEW_VALIDATION_TEST_RUNNER_MAX_LENGTH)
  );
}

function isVerdict(value: unknown): value is ReviewValidationTestVerdict {
  return (
    object(value) &&
    (value.file === null || bounded(value.file, REVIEW_VALIDATION_TEST_FILE_MAX_LENGTH)) &&
    bounded(value.name, 1_000) &&
    (value.outcome === "failed" || value.outcome === "flaky") &&
    VALIDATION_FAILURE_VERDICTS.includes(value.verdict as ValidationFailureVerdict) &&
    Array.isArray(value.reasons) &&
    value.reasons.length <= 32 &&
    value.reasons.every((reason) => bounded(reason, 64))
  );
}

export function isReviewValidationTestReport(value: unknown): value is ReviewValidationTestReport {
  return (
    object(value) &&
    typeof value.resultId === "string" &&
    ["pending", "queued", "running", "passed", "failed", "skipped", "incomplete"].includes(
      String(value.status),
    ) &&
    (value.summary === undefined || isReviewValidationTestSummary(value.summary)) &&
    Array.isArray(value.tests) &&
    value.tests.length <= REVIEW_VALIDATION_TESTS_MAX &&
    value.tests.every(isReviewValidationTestCase) &&
    uint(value.omitted) &&
    (value.unattributed === undefined || typeof value.unattributed === "boolean") &&
    (value.verdictsOmitted === undefined || value.verdictsOmitted === true) &&
    (value.outsideTests === undefined || value.outsideTests === true) &&
    (value.check === undefined || isValidationCheckCause(value.check)) &&
    listOf(
      value.lookedFor,
      REVIEW_VALIDATION_LOOK_FOR_MAX,
      (entry) =>
        object(entry) &&
        missingName(entry.name) &&
        ["missing", "installed", "unknown"].includes(String(entry.state)) &&
        (entry.projectDependency === undefined || entry.projectDependency === true),
    ) &&
    (value.stoppedBy === undefined ||
      (object(value.stoppedBy) &&
        isReviewValidationMissingList(value.stoppedBy.missing) &&
        (value.stoppedBy.refused === undefined || bounded(value.stoppedBy.refused, 500)))) &&
    (value.verdicts === undefined ||
      (Array.isArray(value.verdicts) &&
        value.verdicts.length <= REVIEW_VALIDATION_TEST_VERDICTS_MAX &&
        value.verdicts.every(isVerdict)))
  );
}
