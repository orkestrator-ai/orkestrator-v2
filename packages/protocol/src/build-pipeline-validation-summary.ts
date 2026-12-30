/**
 * The summary a workflow keeps of a validation run it replaced: a build's
 * `validationHistory` and a Multi Review's `testing.history`.
 *
 * Its own module because `multi-review.ts` needs the guard and the CLI client
 * imports that file: `build-pipeline.ts` reaches `effect`, which the client
 * must never load (`packages/cli/tests/client-imports.test.ts`).
 *
 * Browser-safe.
 */
import type { ReviewValidationRun } from "./review-validation.js";
import {
  isReviewValidationTestSummary,
  type ReviewValidationTestSummary,
} from "./review-validation-tests.js";
import {
  isValidationFailureSummary,
  type ValidationFailureSummary,
} from "./validation-failure-triage.js";

/**
 * What an older forward pass's validation run keeps once a later pass
 * replaced `BuildPipeline.validationRun`: enough for its Prepare node's
 * chips and a read-only Tests view with each command's test counts. Output is
 * not in it: its files belong to the environment, and the end of it is kept
 * apart (`docs/architecture/work-history.md`, "Kept test output").
 */
export interface PipelineValidationSummary {
  /** The run's own id (`ReviewValidationRun.id`). */
  runId: string;
  /** The round the run validated. */
  iteration: number;
  /** A run archived while planned or running was stopped, so it reads `cancelled`. */
  status: "completed" | "cancelled" | "failed";
  /** The commit the plan was discovered at. */
  headRef: string;
  startedAt: string;
  completedAt?: string;
  /** Bounded to {@link MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH}. */
  error?: string;
  /** Set when the user skipped the run. */
  skipped?: boolean;
  commands: PipelineValidationCommandSummary[];
  /**
   * The failing tests the run's review package classified
   * (`ReviewPackageReference.failureSummary`). The loop breaker compares
   * rounds with it, and other pipelines on the same merge-base read it.
   */
  failures?: ValidationFailureSummary;
}

export interface PipelineValidationCommandSummary {
  id: string;
  /** Bounded to {@link MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH}. */
  command: string;
  /** What ran instead of {@link command}, when that differed; bounded like it. */
  executedCommand?: string;
  status: ReviewValidationRun["results"][number]["status"];
  exitCode: number | null;
  /** Running time; {@link queuedMs} is not in it. */
  durationMs: number;
  /** Time it waited, for the machine and for its own run; absent when the run recorded none. */
  queuedMs?: number;
  /** The part of {@link queuedMs} spent in the machine's test queue; absent when not recorded. */
  machineWaitMs?: number;
  /** Tests the output reported running (`ReviewValidationResult.testsRun`). */
  testsRun?: number;
  /** Its test counts. Absent when the output gave none, or an older version kept the summary. */
  testSummary?: ReviewValidationTestSummary;
}

/** The newest replaced validation runs a record keeps; older summaries are dropped. */
export const MAX_PIPELINE_VALIDATION_HISTORY = 20;
/** The longest command line or error a validation summary copies. */
export const MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH = 1_000;

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isIsoDate(value: unknown): value is string {
  return (
    typeof value === "string" && ISO_DATE_PATTERN.test(value) && Number.isFinite(Date.parse(value))
  );
}

const VALIDATION_RESULT_STATUSES = new Set<string>([
  "pending",
  "queued",
  "running",
  "passed",
  "failed",
  "skipped",
  "incomplete",
]);

function isBoundedSummaryText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH;
}

function isPipelineValidationCommandSummary(
  value: unknown,
): value is PipelineValidationCommandSummary {
  return (
    isRecord(value) &&
    isNonBlankString(value.id) &&
    value.id.length <= 64 &&
    isBoundedSummaryText(value.command) &&
    (value.executedCommand === undefined || isBoundedSummaryText(value.executedCommand)) &&
    VALIDATION_RESULT_STATUSES.has(value.status as string) &&
    (value.exitCode === null || Number.isSafeInteger(value.exitCode)) &&
    isNonNegativeInteger(value.durationMs) &&
    (value.queuedMs === undefined || isNonNegativeInteger(value.queuedMs)) &&
    (value.machineWaitMs === undefined || isNonNegativeInteger(value.machineWaitMs)) &&
    (value.testsRun === undefined || isNonNegativeInteger(value.testsRun)) &&
    (value.testSummary === undefined || isReviewValidationTestSummary(value.testSummary))
  );
}

export function isPipelineValidationSummary(value: unknown): value is PipelineValidationSummary {
  return (
    isRecord(value) &&
    isNonBlankString(value.runId) &&
    value.runId.length <= 200 &&
    /^[a-zA-Z0-9_-]+$/.test(value.runId) &&
    isNonNegativeInteger(value.iteration) &&
    (value.status === "completed" || value.status === "cancelled" || value.status === "failed") &&
    typeof value.headRef === "string" &&
    value.headRef.length <= 64 &&
    isIsoDate(value.startedAt) &&
    (value.completedAt === undefined || isIsoDate(value.completedAt)) &&
    (value.error === undefined || isBoundedSummaryText(value.error)) &&
    (value.skipped === undefined || typeof value.skipped === "boolean") &&
    Array.isArray(value.commands) &&
    value.commands.length <= 32 &&
    value.commands.every(isPipelineValidationCommandSummary) &&
    (value.failures === undefined || isValidationFailureSummary(value.failures))
  );
}
