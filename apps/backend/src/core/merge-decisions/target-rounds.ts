/**
 * One merge request brings the target branch in and tests it at most once.
 * Without that limit a busy target branch starts another round each time one
 * passed, and nothing merges.
 *
 * A round belongs to the request it ran for, so a new one may test again, and to
 * the branch that came in: a pull request that merges into another one now was
 * never tested with it. It counts only while the pull request still contains the
 * merge it made.
 */
import type { MergeCheckRecord, MergeOrigin, TargetRound } from "./record.js";

/** Rounds one record keeps, newest last. */
const MAX_ROUNDS = 20;

export const TARGET_MOVED_REPORT =
  "The target branch moved on after the tests. Its newest changes were not tested together with this pull request.";
export const TARGET_UNREAD_REPORT =
  "The target branch could not be read again after the tests. It may have newer changes that were not tested together with this pull request.";

/**
 * Names the request, or undefined for one that does not say which it is: a
 * machine with an older version sends no name, so its rounds are not limited.
 */
export function requestKey(origin: MergeOrigin): string | undefined {
  switch (origin.kind) {
    case "auto-merge":
      return `auto-merge:${origin.enabledAt}`;
    case "coordinator":
      return origin.request && `coordinator:${origin.coordinatorId}:${origin.request}`;
    case "remote-coordinator":
      return origin.request && `remote:${origin.request}`;
  }
}

/** The newest round this request had with this target branch, or undefined. */
export function roundFor(
  rounds: readonly TargetRound[] | undefined,
  origin: MergeOrigin,
  targetBranch: string,
): TargetRound | undefined {
  const request = requestKey(origin);
  if (request === undefined) return undefined;
  return rounds?.findLast(
    (round) => round.request === request && round.targetBranch === targetBranch,
  );
}

/** Notes that the check's target branch came in with this commit, for the request that asked. */
export function noteRound(record: MergeCheckRecord, origin: MergeOrigin, headSha: string): void {
  const request = requestKey(origin);
  if (request === undefined) return;
  record.targetRounds = mergeRounds(record.targetRounds, [
    { request, targetBranch: record.targetBranch, headSha },
  ]);
}

/** Both lists, each round once. A merge attempt can add one while a pass works on its own copy. */
export function mergeRounds(
  left: readonly TargetRound[] | undefined,
  right: readonly TargetRound[] | undefined,
): TargetRound[] {
  const rounds = new Map(
    [...(left ?? []), ...(right ?? [])].map((round) => [
      JSON.stringify([round.request, round.targetBranch, round.headSha]),
      round,
    ]),
  );
  return [...rounds.values()].slice(-MAX_ROUNDS);
}
