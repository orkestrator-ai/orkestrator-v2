import {
  isScheduleFireSettled,
  nextScheduleSlot,
  SCHEDULED_JOB_LIMITS,
  type ScheduledJob,
} from "@orkestrator/protocol/scheduled-jobs";

/**
 * Which finished schedules leave the store on their own. Pure, like
 * `model.ts`: the scheduler picks from its list, and the store asks
 * {@link isRemovable} again inside the transaction that removes the row.
 */

/**
 * Whether anything can still run: a fire that is waiting or running (also a
 * manual run of a finished schedule), a later slot, or an event. A paused
 * one-shot whose time has passed cannot be resumed, so it is spent until it
 * gets a new time. Only schedules that can still fire count towards the limits.
 */
export function canStillFire(job: ScheduledJob, nowMs: number): boolean {
  if (!job.fires.every(isScheduleFireSettled) || job.state === "active") return true;
  if (job.state !== "paused") return false;
  return job.trigger.kind !== "once" || nextScheduleSlot(job.trigger, job.timeZone, nowMs) !== null;
}

/**
 * A one-time schedule that did what it was for, with nothing left to run or
 * to tell anyone. One that repeats, is paused, or whose last fire failed or
 * was missed stays until someone deletes it.
 */
export function isRemovable(job: ScheduledJob): boolean {
  if (job.state !== "completed" || !job.fires.every(isScheduleFireSettled)) return false;
  const last = job.fires.at(-1);
  if (job.trigger.kind === "once") return last?.state === "succeeded";
  if (job.trigger.kind !== "event" || job.trigger.repeat || job.watch?.notices.length) return false;
  // One that ended because its `until` happened may never have fired.
  return last ? last.state === "succeeded" : job.watch?.finished === "until";
}

export interface FinishedSelection {
  /**
   * What to remove now, oldest first: past the retention time or beyond the
   * kept count. The choice holds only for the revision it was made on.
   */
  remove: Array<Pick<ScheduledJob, "id" | "revision">>;
  /** Ids of finished schedules whose record does not say how old they are, or whose; kept. */
  unreadable: string[];
}

export function finishedToRemove(jobs: readonly ScheduledJob[], nowMs: number): FinishedSelection {
  const unreadable: string[] = [];
  const finished: Array<{ job: ScheduledJob; changedMs: number }> = [];
  for (const job of jobs) {
    if (!isRemovable(job)) continue;
    // `parseScheduledJob` does not check these two fields.
    const changedMs = Date.parse(job.updatedAt);
    if (Number.isFinite(changedMs) && typeof job.ownerKey === "string") {
      finished.push({ job, changedMs });
    } else {
      unreadable.push(job.id);
    }
  }
  finished.sort((left, right) => right.changedMs - left.changedMs);
  const perOwner = new Map<string, number>();
  let kept = 0;
  const remove: FinishedSelection["remove"] = [];
  for (const { job, changedMs } of finished) {
    const owned = perOwner.get(job.ownerKey) ?? 0;
    if (
      nowMs - changedMs > SCHEDULED_JOB_LIMITS.finishedRetentionMs ||
      owned >= SCHEDULED_JOB_LIMITS.maxFinishedPerOwner ||
      kept >= SCHEDULED_JOB_LIMITS.maxFinished
    ) {
      remove.push({ id: job.id, revision: job.revision });
      continue;
    }
    perOwner.set(job.ownerKey, owned + 1);
    kept += 1;
  }
  return { remove: remove.reverse(), unreadable };
}
