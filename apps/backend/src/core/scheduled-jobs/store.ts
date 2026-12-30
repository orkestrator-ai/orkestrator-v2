import {
  SCHEDULED_JOB_LIMITS,
  scheduleOwnerProjectId,
  type ScheduledJob,
  type ScheduleOwner,
} from "@orkestrator/protocol/scheduled-jobs";
import type { StorageDatabase } from "../storage/index.js";
import { isReminderToSelf } from "./reminders.js";
import { SCHEDULE_RECEIPTS_STORE, SCHEDULED_JOBS_STORE } from "./layout.js";
import { parseScheduledJob } from "./model.js";
import { canStillFire, isRemovable } from "./retention.js";

/**
 * Scheduled jobs as rows of the backend database (`scheduled-jobs`), one row
 * per schedule, the row owner being {@link scheduleOwnerKey}.
 *
 * Every write is one {@link StorageDatabase.updateStoreRow} transaction
 * (`BEGIN IMMEDIATE`), the store's only kind of writer. That transaction is
 * what makes a claim exactly-once: SQLite's write lock serializes it across
 * every connection and process, so two backends sharing a data directory
 * cannot both move a fire to running. Mutations are synchronous and never
 * span an `await`. Reads use the uncached row API.
 *
 * A finished schedule removed on its own leaves a row in
 * `scheduled-job-receipts`, written in the transaction that removes it, so the
 * request that created it is still recognised. Only agents and coordinators
 * need one; it lives as long as its owner and is read only by id.
 */

export class ScheduledJobCapacityError extends Error {}
export class ScheduleConflictError extends Error {}

/** What is left of a removed schedule: whose it was, and nothing of its content. */
interface ScheduleReceipt {
  ownerKey: string;
  projectId: string;
}

export interface ScheduledJobStoreOptions {
  /** The backend database; called per operation so a reopened connection is used. */
  database: () => StorageDatabase;
  /** Announces a committed change (resource kind `scheduled-job`). */
  announce?: (scheduleId: string) => void;
}

export type JobMutation<T> =
  { result: T } | { result: T; value: ScheduledJob } | { result: T; delete: true };

export class ScheduledJobStore {
  constructor(private readonly options: ScheduledJobStoreOptions) {}

  get(id: string): ScheduledJob | null {
    const database = this.options.database();
    if (!database.hasStore(SCHEDULED_JOBS_STORE)) return null;
    const raw = database.rows(SCHEDULED_JOBS_STORE).get(id);
    return raw === undefined ? null : parse(raw);
  }

  list(options: { ownerKey?: string } = {}): ScheduledJob[] {
    const database = this.options.database();
    if (!database.hasStore(SCHEDULED_JOBS_STORE)) return [];
    const entries = database
      .rows(SCHEDULED_JOBS_STORE)
      .list({ values: true, ...(options.ownerKey ? { owner: options.ownerKey } : {}) });
    const jobs: ScheduledJob[] = [];
    for (const entry of entries) {
      const job = entry.value === null ? null : parse(entry.value);
      if (job) jobs.push(job);
    }
    return jobs;
  }

  /**
   * One owner's active schedules, as wakes: when each timed reminder to itself
   * is next due, earliest first, and how many others there are (another action,
   * or an event that may never happen).
   */
  selfWakes(ownerKey: string): { timers: string[]; others: number } {
    const active = this.list({ ownerKey }).filter((job) => job.state === "active");
    const timers = active
      .flatMap((job) =>
        job.nextFireAt && isReminderToSelf(job.owner, job.action) ? [job.nextFireAt] : [],
      )
      .sort();
    return { timers, others: active.length - timers.length };
  }

  /**
   * One row's read-modify-write. `mutate` sees the committed value (null when
   * absent) and must be synchronous. A schedule that is new, or that can fire
   * again, is checked against the store and per-owner bounds inside the same
   * transaction, and an insert against the receipts of removed ones. `nowMs`
   * decides which paused schedules still have a time to come.
   */
  mutate<T>(
    id: string,
    mutate: (current: ScheduledJob | null) => JobMutation<T>,
    nowMs = Date.now(),
  ): T {
    let changed = false;
    const result = this.options
      .database()
      .updateStoreRow<T>(SCHEDULED_JOBS_STORE, id, (current) => {
        const existing = current === undefined ? null : parseScheduledJob(current);
        const update = mutate(existing);
        if ("delete" in update) {
          if (current === undefined) return { result: update.result };
          changed = true;
          return { result: update.result, delete: true };
        }
        if (!("value" in update)) return { result: update.result };
        if (!existing) this.assertNotRemoved(id);
        this.assertCapacity(update.value, existing, nowMs);
        this.assertSelfTimerCapacity(update.value, existing);
        changed = !existing || existing.revision !== update.value.revision;
        return { result: update.result, value: update.value };
      });
    if (changed) this.options.announce?.(id);
    return result;
  }

  /**
   * Removes a finished schedule, leaving its receipt, unless it changed since
   * it was picked at `revision`: a change starts its retention time again.
   *
   * An operator's or a Control MCP credential's schedule leaves none. Its
   * request key is a public operation's id, which is new for every admission
   * and runs once; the operation ledger answers the repeats.
   */
  removeFinished(id: string, revision: number): boolean {
    return this.mutate<boolean>(id, (current) => {
      if (!current || current.revision !== revision || !isRemovable(current)) {
        return { result: false };
      }
      const projectId = scheduleOwnerProjectId(current.owner);
      if (current.createRequest && projectId) {
        const receipt: ScheduleReceipt = { ownerKey: current.ownerKey, projectId };
        // Nested in this row's transaction: both rows change, or neither.
        this.options.database().updateStoreRow(SCHEDULE_RECEIPTS_STORE, id, () => ({
          result: undefined,
          value: receipt,
        }));
      }
      return { result: true, delete: true };
    });
  }

  /** Refuses the id of a schedule that finished and was removed: its request was carried out. */
  assertNotRemoved(id: string): void {
    const database = this.options.database();
    if (!database.hasStore(SCHEDULE_RECEIPTS_STORE)) return;
    if (!database.rows(SCHEDULE_RECEIPTS_STORE).has(id)) return;
    throw new ScheduleConflictError(
      "requestId was already used for a schedule that has finished and has since been removed; use a new requestId for a new schedule",
    );
  }

  /** Forgets what a removed project's agents and coordinators once scheduled. */
  forgetProject(projectId: string): void {
    const database = this.options.database();
    if (!database.hasStore(SCHEDULE_RECEIPTS_STORE)) return;
    database.transaction(() => {
      const receipts = database.rows(SCHEDULE_RECEIPTS_STORE);
      for (const { key, value } of receipts.list({ values: true })) {
        if (value && receiptProject(value) === projectId) receipts.delete(key);
      }
    }, SCHEDULE_RECEIPTS_STORE);
  }

  /** Deletes every schedule of one owner, receipts included; returns the deleted ids. */
  deleteByOwner(ownerKey: string): string[] {
    const database = this.options.database();
    if (!database.hasStore(SCHEDULED_JOBS_STORE)) return [];
    const ids = database
      .rows(SCHEDULED_JOBS_STORE)
      .list({ owner: ownerKey, values: false })
      .map((entry) => entry.key);
    for (const id of ids) this.mutate(id, () => ({ result: undefined, delete: true }));
    if (database.hasStore(SCHEDULE_RECEIPTS_STORE)) {
      database.transaction(
        () => database.rows(SCHEDULE_RECEIPTS_STORE).deleteWhere({ owner: ownerKey }),
        SCHEDULE_RECEIPTS_STORE,
      );
    }
    return ids;
  }

  /** Checked under the same SQLite write lock as insertion and activation. */
  private assertSelfTimerCapacity(job: ScheduledJob, existing: ScheduledJob | null): void {
    const pendingSelfTimer = (candidate: ScheduledJob) =>
      candidate.state === "active" &&
      candidate.owner.kind === "coordinator" &&
      isReminderToSelf(candidate.owner, candidate.action);
    if (!pendingSelfTimer(job)) return;
    if (existing && existing.ownerKey === job.ownerKey && pendingSelfTimer(existing)) return;
    const pending = this.list({ ownerKey: job.ownerKey }).filter(
      (candidate) => candidate.id !== job.id && pendingSelfTimer(candidate),
    ).length;
    if (pending >= SCHEDULED_JOB_LIMITS.maxPendingSelfTimers) {
      throw new ScheduledJobCapacityError(
        `You already have ${SCHEDULED_JOB_LIMITS.maxPendingSelfTimers} pending self-timers; cancel one with cancel_schedule first`,
      );
    }
  }

  /**
   * The bounds on schedules that can still fire, for a new one and for one
   * that could not and now can (a new time, or a manual run of a finished
   * one), and for a new one also those on stored rows.
   */
  private assertCapacity(job: ScheduledJob, existing: ScheduledJob | null, nowMs: number): void {
    const counts = canStillFire(job, nowMs);
    if (existing && (!counts || canStillFire(existing, nowMs))) return;
    const limits = SCHEDULED_JOB_LIMITS;
    const { ownerKey } = job;
    const limited = job.owner.kind !== "operator";
    if (!existing) {
      const rows = this.options.database().rows(SCHEDULED_JOBS_STORE).list({ values: false });
      if (rows.length >= limits.maxStored) {
        throw new ScheduledJobCapacityError(
          `At most ${limits.maxStored} schedules can be stored, and those that failed or are paused are kept until someone deletes them; delete some first`,
        );
      }
      const owned = rows.filter((entry) => entry.owner === ownerKey).length;
      if (limited && owned >= limits.maxStoredPerOwner) {
        throw new ScheduledJobCapacityError(
          `This owner already has ${limits.maxStoredPerOwner} stored schedules, and those that failed or are paused are kept until someone deletes them. ${howToDelete(job.owner)}`,
        );
      }
    }
    if (!counts) return;
    const others = this.list().filter((other) => other.id !== job.id && canStillFire(other, nowMs));
    if (others.length >= limits.maxSchedules) {
      throw new ScheduledJobCapacityError(
        `At most ${limits.maxSchedules} active or paused schedules can exist (finished ones with nothing left to run do not count); delete one that is no longer needed first`,
      );
    }
    if (
      limited &&
      others.filter((other) => other.ownerKey === ownerKey).length >= limits.maxPerOwner
    ) {
      throw new ScheduledJobCapacityError(
        `This owner already has ${limits.maxPerOwner} active or paused schedules (finished ones with nothing left to run do not count). ${howToDelete(job.owner)}`,
      );
    }
  }
}

/** How this owner deletes a schedule, in the words of its own tools. */
function howToDelete(owner: ScheduleOwner): string {
  return owner.kind === "agent" || owner.kind === "coordinator"
    ? "List them with list_schedules, cancel one you no longer need with cancel_schedule, then try again"
    : "List them with schedule.list, delete one you no longer need with schedule.delete, then try again";
}

function receiptProject(raw: string): string | undefined {
  try {
    return (JSON.parse(raw) as ScheduleReceipt).projectId;
  } catch {
    return undefined;
  }
}

function parse(raw: string): ScheduledJob | null {
  try {
    return parseScheduledJob(JSON.parse(raw));
  } catch {
    return null;
  }
}
