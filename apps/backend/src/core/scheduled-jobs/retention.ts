import {
  isScheduleFireSettled,
  SCHEDULED_JOB_LIMITS,
  type ScheduledJob,
} from "@orkestrator/protocol/scheduled-jobs";

/**
 * Which finished schedules leave the store on their own. Pure, like
 * `model.ts`: the scheduler picks from its list, and the store asks
 * {@link isRemovable} again inside the transaction that removes the row.
 */

/** Active, or paused and so able to be resumed. Only these count towards the limits. */
export function canStillFire(job: ScheduledJob): boolean {
  return job.state !== "completed";
}

/**
 * A one-time schedule that did what it was for, with nothing left to run or
 * to tell anyone. One that repeats, is paused, or whose last fire failed or
 * was missed stays until someone deletes it.
 */
export function isRemovable(job: ScheduledJob): boolean {
  if (canStillFire(job) || !job.fires.every(isScheduleFireSettled)) return false;
  const last = job.fires.at(-1);
  if (job.trigger.kind === "once") return last?.state === "succeeded";
  if (job.trigger.kind !== "event" || job.trigger.repeat || job.watch?.notices.length) return false;
  // One that ended because its `until` happened may never have fired.
  return last ? last.state === "succeeded" : job.watch?.finished === "until";
}

/** The ids to remove now, oldest first: past the retention time or beyond the kept count. */
export function finishedToRemove(jobs: readonly ScheduledJob[], nowMs: number): string[] {
  const newestFirst = jobs
    .filter(isRemovable)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const perOwner = new Map<string, number>();
  let kept = 0;
  const removed: string[] = [];
  for (const job of newestFirst) {
    const owned = perOwner.get(job.ownerKey) ?? 0;
    if (
      nowMs - Date.parse(job.updatedAt) > SCHEDULED_JOB_LIMITS.finishedRetentionMs ||
      owned >= SCHEDULED_JOB_LIMITS.maxFinishedPerOwner ||
      kept >= SCHEDULED_JOB_LIMITS.maxFinished
    ) {
      removed.push(job.id);
      continue;
    }
    perOwner.set(job.ownerKey, owned + 1);
    kept += 1;
  }
  return removed.reverse();
}
