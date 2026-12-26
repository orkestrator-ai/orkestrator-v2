/**
 * A merge check: the tests that run again before a pull request may merge
 * while "Require checks to pass" is off. One per environment, the newest one.
 *
 * Its tests are a copy of the build's or Multi Review's own list, so only what
 * later commits affect runs, and the workflow's record stays as it ended.
 */
import { isChangeTestState, type ChangeTestState } from "@orkestrator/protocol/change-tests";
import {
  isReviewPackageReference,
  isReviewValidationRun,
  type ReviewPackageReference,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";

export const MERGE_CHECK_VERSION = 1;

/**
 * - `passed`: every failure is settled, and none is the change's.
 * - `failed`: the change causes a failure.
 * - `conflict`: the target branch does not merge cleanly.
 * - `blocked`: the tests could not run; a later merge attempt starts again.
 */
export const MERGE_CHECK_OUTCOMES = ["passed", "failed", "conflict", "blocked"] as const;
export type MergeCheckOutcome = (typeof MERGE_CHECK_OUTCOMES)[number];

export interface MergeCheckRecord {
  version: typeof MERGE_CHECK_VERSION;
  id: string;
  environmentId: string;
  projectId: string;
  prUrl: string;
  targetBranch: string;
  /** The pipeline or Multi Review whose results it continues. */
  basis: string;
  status: "running" | "finished";
  outcome?: MergeCheckOutcome;
  /** Why it did not pass, for the person or coordinator who wants to merge. */
  reason?: string;
  /** The pull request's commit the tests are for. */
  headSha: string;
  /**
   * The pull request's commit before this check merged the target branch in.
   * GitHub may still report it for a moment.
   */
  mergedFrom?: string;
  /** The target branch still has to be merged into the pull request. */
  updateTarget: boolean;
  /** Sealed packages of one check are numbered. */
  round: number;
  tests?: ChangeTestState;
  /** What stands in for an agent's list where the workflow has none. */
  withoutList: string;
  validationRun?: ReviewValidationRun;
  resultPackage?: ReviewPackageReference;
  /** Failures that already ran again alone, and how that ended. */
  settled: Array<{ target: string; result: "unreliable" | "repeats" }>;
  /** The failing entry running alone now. */
  aloneId?: string;
  /** Failures whose tests pass on the target branch. */
  passOnTarget: string[];
  /** Passes in a row that failed for a reason of their own. */
  errors: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

/** Failing entries that run again alone, one after another, in one check. */
export const MAX_ALONE_RERUNS = 8;

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

export function isMergeCheckRecord(value: unknown): value is MergeCheckRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === MERGE_CHECK_VERSION &&
    [
      record.id,
      record.environmentId,
      record.projectId,
      record.prUrl,
      record.targetBranch,
      record.basis,
      record.withoutList,
      record.startedAt,
      record.updatedAt,
    ].every(text) &&
    (record.status === "running" || record.status === "finished") &&
    (record.outcome === undefined ||
      MERGE_CHECK_OUTCOMES.includes(record.outcome as MergeCheckOutcome)) &&
    /^[a-f0-9]{40}$/.test(String(record.headSha)) &&
    (record.mergedFrom === undefined || /^[a-f0-9]{40}$/.test(String(record.mergedFrom))) &&
    typeof record.updateTarget === "boolean" &&
    Number.isSafeInteger(record.round) &&
    Number.isSafeInteger(record.errors) &&
    (record.tests === undefined || isChangeTestState(record.tests)) &&
    (record.validationRun === undefined || isReviewValidationRun(record.validationRun)) &&
    (record.resultPackage === undefined || isReviewPackageReference(record.resultPackage)) &&
    Array.isArray(record.settled) &&
    Array.isArray(record.passOnTarget)
  );
}
