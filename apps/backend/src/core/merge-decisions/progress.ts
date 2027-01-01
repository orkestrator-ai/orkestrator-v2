/** How far the tests before a merge are, for the person or coordinator who waits. */
import type { ChangeTestItem } from "@orkestrator/protocol/change-tests";
import {
  MERGE_CHECK_RUNNING_REASON,
  PR_PIPELINE_TEST_NAME_MAX,
  type PrPipelineTests,
} from "@orkestrator/protocol/pr-merge-readiness";
import type { MergeCheckRecord } from "./record.js";

const OPEN_RESULTS: ReadonlySet<string> = new Set(["pending", "queued", "running"]);

/** What one command runs: its only test, or the first of several. */
function testName(targets: readonly string[]): string {
  const more = targets.length > 1 ? ` and ${targets.length - 1} more` : "";
  return `${targets[0]!.slice(0, PR_PIPELINE_TEST_NAME_MAX - more.length)}${more}`;
}

/** The earliest start first. A command without a usable start time comes after every dated one. */
function byStart(left: { startedMs: number }, right: { startedMs: number }): number {
  const leftDated = Number.isFinite(left.startedMs);
  const rightDated = Number.isFinite(right.startedMs);
  if (leftDated && rightDated) return left.startedMs - right.startedMs;
  return Number(rightDated) - Number(leftDated);
}

/**
 * Counts what this check has to run: what waits, and what its own runs took. A
 * file whose suite is listed runs with that suite, so it is not counted twice.
 * Null until something is known to run.
 */
export function checkProgress(
  record: Pick<MergeCheckRecord, "tests" | "runIds" | "validationRun" | "aloneId">,
): PrPipelineTests | null {
  const own = new Set(record.runIds);
  const run = record.validationRun;
  // Entries get their result when the run ends; its commands have theirs before.
  const results = new Map((run?.results ?? []).map((result) => [result.id, result]));
  const resultOf = (item: ChangeTestItem) =>
    item.runId === run?.id && item.commandId !== undefined
      ? results.get(item.commandId)
      : undefined;
  let done = 0;
  let total = 0;
  let failed = 0;
  let running = 0;
  const runningTargets = new Map<string, string[]>();
  for (const item of record.tests?.items ?? []) {
    if (item.coveredBy) continue;
    const taken = item.runId !== undefined && own.has(item.runId);
    if (item.status === "pending") {
      total += 1;
      const result = taken ? resultOf(item) : undefined;
      const finished = result !== undefined && !OPEN_RESULTS.has(result.status);
      if (finished) done += 1;
      else if (result?.status === "running" && run?.status === "running") {
        running += 1;
        runningTargets.set(result.id, [...(runningTargets.get(result.id) ?? []), item.target]);
      }
      // A failure that runs again on its own is one until that run clears it.
      if (finished ? result.status === "failed" : item.id === record.aloneId) failed += 1;
    } else if (taken) {
      total += 1;
      done += 1;
      if (item.status === "failed") failed += 1;
    }
  }
  if (total === 0) return null;
  // The longest running one shows whether something is stuck.
  const [now] = [...runningTargets]
    .map(([id, targets]) => {
      const since = results.get(id)?.startedAt;
      const startedMs = Date.parse(since ?? "");
      return { name: testName(targets), since, startedMs };
    })
    .sort(byStart);
  return {
    done,
    total,
    running,
    failed,
    ...(now ? { now: { name: now.name, ...(now.since ? { since: now.since } : {}) } } : {}),
  };
}

/** What a merge attempt is told while the tests run. */
export function runningReason(record: MergeCheckRecord): string {
  const progress = checkProgress(record);
  return (
    record.waitsFor ??
    (progress
      ? `The affected tests are running: ${progress.done} of ${progress.total} are done.`
      : MERGE_CHECK_RUNNING_REASON)
  );
}
