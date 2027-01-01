/** How far the tests before a merge are, for the person or coordinator who waits. */
import { MERGE_CHECK_RUNNING_REASON } from "@orkestrator/protocol/pr-merge-readiness";
import type { MergeCheckRecord } from "./record.js";

export interface CheckProgress {
  done: number;
  total: number;
}

const OPEN_RESULTS: ReadonlySet<string> = new Set(["pending", "queued", "running"]);

/**
 * Counts what this check has to run: what waits, and what its own runs took. A
 * file whose suite is listed runs with that suite, so it is not counted twice.
 * Null until something is known to run.
 */
export function checkProgress(
  record: Pick<MergeCheckRecord, "tests" | "runIds" | "validationRun">,
): CheckProgress | null {
  const own = new Set(record.runIds);
  const run = record.validationRun;
  // Entries get their result when the run ends; its commands have theirs before.
  const finished = new Set(
    (run?.results ?? []).filter((result) => !OPEN_RESULTS.has(result.status)).map(({ id }) => id),
  );
  let done = 0;
  let total = 0;
  for (const item of record.tests?.items ?? []) {
    if (item.coveredBy) continue;
    const taken = item.runId !== undefined && own.has(item.runId);
    if (item.status === "pending") {
      total += 1;
      if (taken && item.runId === run?.id && finished.has(item.commandId ?? "")) done += 1;
    } else if (taken) {
      total += 1;
      done += 1;
    }
  }
  return total > 0 ? { done, total } : null;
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
