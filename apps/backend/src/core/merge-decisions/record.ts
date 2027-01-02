/**
 * A merge check: the tests that run again before a pull request may merge
 * while "Require checks to pass" is off. One per environment, the newest one.
 *
 * Its tests are a copy of the build's or Multi Review's own list, so only what
 * later commits affect runs, and the workflow's record stays as it ended.
 */
import { isChangeTestState, type ChangeTestState } from "@orkestrator/protocol/change-tests";
import type { TicketChecks } from "../test-selection/index.js";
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
 * - `blocked`: nobody asks for this merge any more, or the pull request moved
 *   on; the next merge attempt starts again at once.
 */
export const MERGE_CHECK_OUTCOMES = ["passed", "failed", "conflict", "blocked"] as const;
export type MergeCheckOutcome = (typeof MERGE_CHECK_OUTCOMES)[number];

/**
 * Who asked for the merge. A check pushes the merged target branch only while
 * that request still stands.
 *
 * - `auto-merge`: the environment's switch, as it was turned on at `enabledAt`.
 * - `coordinator`: this machine's coordinator under the project's
 *   "Authorized merge" mode.
 * - `remote-coordinator`: another machine's coordinator, which asked at `at`.
 *   Its permission cannot be read here, so the request lapses after a while.
 */
export type MergeOrigin =
  | { kind: "auto-merge"; enabledAt: string }
  | {
      kind: "coordinator";
      projectId: string;
      coordinatorId: string;
      mode: "on-request" | "autonomous";
      /**
       * Which of the user's requests it is (`CoordinatorMergeRequest.requestedAt`),
       * or `autonomous` for the one standing permission.
       */
      request?: string;
    }
  | {
      kind: "remote-coordinator";
      at: string;
      /** Names the request on that machine; absent from one with an older version. */
      request?: string;
    };

/** This target branch came into the pull request with this commit, for this request. */
export interface TargetRound {
  /** `requestKey` in `target-rounds.ts`. */
  request: string;
  targetBranch: string;
  headSha: string;
}

/** Something outside the change keeps the check from going on; it tries again by itself. */
export interface MergeCheckHold {
  reason: string;
  /**
   * Holds in a row (`MergeCheckRecord.holds`), which the wait before the next
   * try grows with, unless the machine had no room: that names its own time.
   */
  count: number;
  /** When it is tried again. */
  until: string;
}

export interface MergeCheckRecord {
  version: typeof MERGE_CHECK_VERSION;
  id: string;
  environmentId: string;
  projectId: string;
  prUrl: string;
  targetBranch: string;
  /**
   * The pull request's branch, when the environment is recorded on another one:
   * an agent switched its checkout, and Git works on that branch.
   */
  headBranch?: string;
  /** The pipeline or Multi Review whose results it continues. */
  basis: string;
  /** Which of that workflow's results it continues; newer results replace the check. */
  evidence: string;
  /** The newest merge attempt that wants it. */
  origin: MergeOrigin;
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
  /**
   * The merge commit this check made in the workspace, until it is pushed. Only
   * this commit is pushed after a restart, never another one found there.
   */
  createdMerge?: string;
  /** The target branch still has to be merged into the pull request. */
  updateTarget: boolean;
  /** Every request that had the target branch brought in, also by earlier checks. */
  targetRounds?: TargetRound[];
  /**
   * GitHub's passed checks can stand in for these tests: the results it continues
   * are for a known earlier commit and left no failure nobody explained. Absent
   * also on a check from before this was recorded, which then runs its tests.
   */
  checksCanSpare?: true;
  /** It ended because GitHub's checks passed for this commit, not by its own tests. */
  spared?: true;
  /**
   * What had failed when GitHub's checks ended it, and nobody looked at again: the
   * targets of each failed command. Its entries alone do not show that.
   */
  unexplained?: string[][];
  /** What it waits for before its tests start, while that is no hold yet. */
  waitsFor?: string;
  /** Sealed packages of one check are numbered. */
  round: number;
  tests?: ChangeTestState;
  /** What stands in for an agent's list where the workflow has none. */
  withoutList: string;
  /** What the build's ticket asks to run; without it a refused command would run here. */
  ticketChecks?: TicketChecks;
  /** Entries that were a test gap already, which the same result keeps them. */
  knownGaps: string[];
  /** The runs this check started, which its progress counts. */
  runIds?: string[];
  /** A run of this check gave some entry a result. */
  produced?: true;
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
  /** Holds since a run last gave results that count. */
  holds?: number;
  /** Set while the check waits for something outside the change. */
  hold?: MergeCheckHold;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const optionalText = (value: unknown): boolean => value === undefined || text(value);
const optionalMark = (value: unknown): boolean => value === undefined || value === true;
const commit = (value: unknown): boolean => /^[a-f0-9]{40}$/.test(String(value));

export function isMergeOrigin(value: unknown): value is MergeOrigin {
  if (typeof value !== "object" || value === null) return false;
  const origin = value as Record<string, unknown>;
  switch (origin.kind) {
    case "auto-merge":
      return text(origin.enabledAt);
    case "coordinator":
      return (
        text(origin.projectId) &&
        text(origin.coordinatorId) &&
        (origin.mode === "on-request" || origin.mode === "autonomous") &&
        optionalText(origin.request)
      );
    case "remote-coordinator":
      return text(origin.at) && optionalText(origin.request);
    default:
      return false;
  }
}

function isHold(value: unknown): value is MergeCheckHold {
  if (typeof value !== "object" || value === null) return false;
  const hold = value as Record<string, unknown>;
  return text(hold.reason) && text(hold.until) && Number.isSafeInteger(hold.count);
}

function areTargetRounds(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (round) => text(round?.request) && text(round?.targetBranch) && commit(round?.headSha),
    )
  );
}

const areTargetGroups = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every((group) => Array.isArray(group) && group.length > 0 && group.every(text));

function isTicketChecks(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const checks = value as Record<string, unknown>;
  const notes = (entries: unknown): boolean =>
    Array.isArray(entries) && entries.every((entry) => text(entry?.text) && text(entry?.why));
  return (
    Array.isArray(checks.commands) &&
    checks.commands.every(text) &&
    notes(checks.refused) &&
    notes(checks.notRunnable) &&
    (checks.quoted === undefined ||
      (Array.isArray(checks.quoted) &&
        checks.quoted.every(
          (quote) =>
            text(quote?.text) &&
            Array.isArray(quote.passages) &&
            quote.passages.every(
              (passage: { text?: unknown; intro?: unknown } | null) =>
                text(passage?.text) && optionalText(passage?.intro),
            ),
        ))) &&
    (checks.external === undefined || checks.external === true)
  );
}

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
      record.evidence,
      record.withoutList,
      record.startedAt,
      record.updatedAt,
    ].every(text) &&
    (record.status === "running" || record.status === "finished") &&
    (record.outcome === undefined ||
      MERGE_CHECK_OUTCOMES.includes(record.outcome as MergeCheckOutcome)) &&
    isMergeOrigin(record.origin) &&
    optionalText(record.headBranch) &&
    commit(record.headSha) &&
    (record.mergedFrom === undefined || commit(record.mergedFrom)) &&
    (record.createdMerge === undefined || commit(record.createdMerge)) &&
    (record.hold === undefined || isHold(record.hold)) &&
    typeof record.updateTarget === "boolean" &&
    (record.targetRounds === undefined || areTargetRounds(record.targetRounds)) &&
    optionalMark(record.checksCanSpare) &&
    optionalMark(record.spared) &&
    (record.unexplained === undefined || areTargetGroups(record.unexplained)) &&
    optionalText(record.waitsFor) &&
    (record.runIds === undefined || (Array.isArray(record.runIds) && record.runIds.every(text))) &&
    Number.isSafeInteger(record.round) &&
    Number.isSafeInteger(record.errors) &&
    (record.tests === undefined || isChangeTestState(record.tests)) &&
    (record.validationRun === undefined || isReviewValidationRun(record.validationRun)) &&
    (record.resultPackage === undefined || isReviewPackageReference(record.resultPackage)) &&
    (record.ticketChecks === undefined || isTicketChecks(record.ticketChecks)) &&
    (record.holds === undefined || Number.isSafeInteger(record.holds)) &&
    Array.isArray(record.knownGaps) &&
    record.knownGaps.every(text) &&
    Array.isArray(record.settled) &&
    Array.isArray(record.passOnTarget)
  );
}

/**
 * Whether `current` still runs for what `next` asks. It does not when the pull
 * request or the results it continues are others, or when it is on hold for a
 * commit the pull request no longer has.
 */
export function runningCheckStands(current: MergeCheckRecord, next: MergeCheckRecord): boolean {
  return (
    current.status === "running" &&
    current.prUrl === next.prUrl &&
    current.basis === next.basis &&
    current.evidence === next.evidence &&
    (current.hold === undefined ||
      current.headSha === next.headSha ||
      current.mergedFrom === next.headSha)
  );
}
