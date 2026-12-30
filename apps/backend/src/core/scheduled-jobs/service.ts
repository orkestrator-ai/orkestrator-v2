import { randomBytes } from "node:crypto";
import { isReminderToSelf } from "./reminders.js";
import { canonicalJson } from "@orkestrator/protocol/public-api";
import { parseGraphLaunchRequest } from "@orkestrator/protocol/graphs/launch";
import { hostTimeZone } from "@orkestrator/protocol/schedule-time";
import {
  AutomationInputError,
  automationTriggerEvents,
  newAutomationWatchState,
  normalizeAutomationTrigger,
  type AutomationChoice,
  type AutomationNotice,
  type AutomationTriggerInput,
} from "@orkestrator/protocol/automation-events";
import {
  fillAutomationTemplate,
  isAutomationTemplateUse,
  type AutomationCatalogueListing,
  type AutomationTemplate,
  type AutomationTemplateUse,
} from "@orkestrator/protocol/automation-templates";
import {
  EVENT_JOB_RECORD_VERSION,
  nextScheduleSlot,
  normalizeScheduleTrigger,
  normalizeTellAction,
  normalizeTimeZone,
  SCHEDULED_JOB_LIMITS,
  SCHEDULED_JOB_RECORD_VERSION,
  ScheduleInputError,
  scheduleActionEnvironmentIds,
  scheduleActionProjectId,
  scheduleOwnerKey,
  scheduleOwnerProjectId,
  summarizeScheduledJob,
  type ScheduleAction,
  type ScheduleFire,
  type ScheduleGraphLaunch,
  type ScheduleOwner,
  type ScheduleState,
  type ScheduleTrigger,
  type ScheduleTriggerInput,
  type ScheduledJob,
  type ScheduledJobSummary,
} from "@orkestrator/protocol/scheduled-jobs";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import type { AutomationEventService, EventRefresh } from "../automation-events/index.js";
import {
  armEventJob,
  disarm,
  eventJobProblem,
  isEventJob,
  outstandingItems,
  recordHealth,
  type EventFeed,
  type EventJob,
} from "./event-model.js";
import { requestDigest, ScheduleAuthorityError, type ScheduledJobExecutor } from "./executor.js";
import {
  claimDueFire,
  cloneJob,
  finishJobIfDone,
  heartbeatFire,
  nextAttentionAt,
  pauseJob,
  requestManualFire,
  resumeJob,
  reviveForRoom,
  settleFire,
  ScheduleStateError,
  touchJob,
  type FireResult,
} from "./model.js";
import { finishedToRemove } from "./retention.js";
import { ScheduleConflictError, type JobMutation, type ScheduledJobStore } from "./store.js";

/**
 * The backend's scheduler for scheduled jobs.
 *
 * Timing is entirely backend-owned. One timer is armed for the earliest
 * moment any schedule needs attention, capped at {@link SAFETY_TICK_MS} so a
 * schedule written by another backend sharing the data directory, a clock
 * change or a host sleep is noticed promptly. Each tick claims due fires one
 * schedule row at a time, in a storage transaction, then executes the claims
 * outside any transaction, with a heartbeat, and settles each outcome in a
 * second transaction.
 *
 * Only the backend holding the registry writer lease fires
 * (`isWriter`): the same single-writer guard container reconciliation uses.
 * Any backend may create and edit schedules; the writer picks the change up
 * within one safety tick.
 */

export const SAFETY_TICK_MS = 30_000;
const MAX_CONCURRENT_FIRES = 4;
/** Finished schedules removed in one tick, each in its own transaction. */
const MAX_REMOVALS_PER_TICK = 50;

export type ScheduleActor = ScheduleOwner;

export interface ScheduleCreateInput extends ScheduleTriggerInput {
  /** An event trigger, instead of a time, or a template to fill in. */
  on?: AutomationTriggerInput | AutomationTemplateUse;
  name?: string;
  timeZone?: string;
  catchUpMinutes?: number;
  paused?: boolean;
  /** Required, except that a template brings its own. */
  action?: ScheduleAction;
}

/** A creation whose template, if it named one, has been filled in. */
type FilledCreateInput = Omit<ScheduleCreateInput, "on"> & {
  on?: AutomationTriggerInput;
  action: ScheduleAction;
  from?: { template: AutomationTemplate; subject?: string };
};

export interface ScheduleUpdateInput extends ScheduleTriggerInput {
  on?: AutomationTriggerInput;
  name?: string;
  timeZone?: string;
  catchUpMinutes?: number;
  action?: ScheduleAction;
  expectedRevision?: number;
}

export interface ScheduleListFilter {
  /**
   * A project's schedules: those its agents or coordinator own, and those
   * whose action names the project or, with {@link projectEnvironmentIds},
   * one of its environments.
   */
  projectId?: string;
  /**
   * The environments of `projectId`, resolved by the caller from storage, so
   * a prompt or mail into one of them counts as the project's. Never taken
   * from request input.
   */
  projectEnvironmentIds?: ReadonlySet<string>;
  environmentId?: string;
  state?: ScheduleState;
  ownerKind?: ScheduleOwner["kind"];
}

export class ScheduleNotFoundError extends Error {}

export interface ScheduledJobServiceOptions {
  store: ScheduledJobStore;
  executor: ScheduledJobExecutor;
  /** Saved events and their sources. Absent: only timed schedules exist. */
  events?: AutomationEventService;
  /** Ready-made automations a caller can name instead of a trigger. */
  templates?: readonly AutomationTemplate[];
  /** Whether this backend holds the single-writer lease and may fire. */
  isWriter?: () => boolean;
  /**
   * Whether scheduling is turned on (it is experimental). Read once per tick;
   * while it is off nothing is claimed, so due fires wait and then catch up
   * or are skipped under each schedule's catch-up window.
   */
  enabled?: () => boolean | Promise<boolean>;
  now?: () => number;
  defaultTimeZone?: () => string;
  /** Human label of an owner, for lists. */
  ownerLabel?: (owner: ScheduleOwner) => Promise<string> | string;
  log?: (warning: ScheduledJobWarning, error?: unknown) => void;
}

/**
 * A service step that failed. `event` is a `scheduler` log event; the job or
 * fire id, when the step has one, is the only detail.
 */
export interface ScheduledJobWarning {
  event:
    | "tick.failed"
    | "job.claim-failed"
    | "job.remove-failed"
    | "job.refresh-failed"
    | "fire.heartbeat-failed"
    | "fire.outcome-record-failed"
    | "notice.delivery-failed";
  jobId?: string;
  fireId?: string;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Refuses a coordinator's one-shot self-timer set too far ahead. Returns
 * whether the schedule is a coordinator self-timer at all.
 */
function assertSelfTimerDelay(
  owner: ScheduleOwner,
  action: ScheduleAction,
  trigger: ScheduledJob["trigger"],
  now: number,
): boolean {
  if (owner.kind !== "coordinator" || !isReminderToSelf(owner, action)) return false;
  if (
    trigger.kind === "once" &&
    Date.parse(trigger.at) - now > SCHEDULED_JOB_LIMITS.maxSelfTimerDelayMs
  ) {
    throw new ScheduleInputError(
      `A self-timer can be set at most ${SCHEDULED_JOB_LIMITS.maxSelfTimerDelayMs / 86_400_000} days ahead`,
    );
  }
  return true;
}

export class ScheduledJobService {
  private readonly token = `${process.pid}-${randomBytes(6).toString("hex")}`;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private stopping = false;
  private ticking: Promise<void> | null = null;
  private rerun = false;
  /** Whether the timers an earlier version lost to a full mail store were looked for. */
  private revived = false;
  /** Finished schedules that cannot be aged, each reported once per run. */
  private readonly unreadable = new Set<string>();
  /** The last tick's reading of `enabled`. */
  private enabled = true;
  private readonly inFlight = new Map<string, Promise<void>>();
  /** The newest saved event each event job was last held against. */
  private readonly seenHead = new Map<string, number>();
  private telling: Promise<void> | null = null;

  constructor(private readonly options: ScheduledJobServiceOptions) {
    this.now = options.now ?? Date.now;
    options.events?.attach(
      () => this.eventInterest(),
      (refresh) => this.eventsRefreshed(refresh),
    );
  }

  // -------------------------------------------------------------------------
  // Lifecycle

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.options.events?.start();
    this.wake();
  }

  /** Stops timers; fires already running finish (their claims stay valid). */
  async stop(): Promise<void> {
    this.started = false;
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.options.events?.stop();
    await this.ticking?.catch(() => undefined);
    await this.telling;
    await Promise.allSettled(this.inFlight.values());
  }

  /** Re-evaluates now, e.g. after a change or a host resume. */
  wake(): void {
    if (!this.started) return;
    // What the feature was switched off for is forgotten at the next refresh.
    this.options.events?.hint();
    this.reevaluate();
  }

  private reevaluate(): void {
    if (!this.started) return;
    if (this.ticking) {
      this.rerun = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ticking = this.tick()
      .catch((error: unknown) => this.options.log?.({ event: "tick.failed" }, error))
      .finally(() => {
        this.ticking = null;
        if (this.rerun) {
          this.rerun = false;
          this.reevaluate();
        } else {
          this.arm();
        }
      });
  }

  /** One pass: claim and start everything due. Exposed for tests. */
  async tick(): Promise<void> {
    if (!(this.options.isWriter?.() ?? true)) return;
    this.enabled = (await this.options.enabled?.()) ?? true;
    if (!this.enabled) return;
    const now = this.now();
    const feed = this.eventFeed();
    let jobs = this.options.store.list();
    if (this.reviveTimers(jobs, now)) jobs = this.options.store.list();
    this.forgetSeen(jobs);
    this.tellOwners(jobs);
    for (const job of jobs) {
      if (this.inFlight.size >= MAX_CONCURRENT_FIRES) break;
      if (this.inFlight.has(job.id)) continue;
      const attention = nextAttentionAt(job, this.eventProgress(job, feed));
      if (attention === null || attention > now) continue;
      let claimed: ScheduleFire | null = null;
      try {
        claimed = this.write(job.id, (current) => {
          if (!current) return { result: null };
          const claim = claimDueFire(current, now, this.token, feed);
          return claim.job ? { result: claim.fire, value: claim.job } : { result: null };
        });
      } catch (error) {
        this.options.log?.({ event: "job.claim-failed", jobId: job.id }, error);
        continue;
      }
      if (claimed) {
        // The rest of a burst is looked at once this firing is over.
        this.seenHead.delete(job.id);
        this.startFire(job.id, claimed);
      } else if (feed) {
        this.seenHead.set(job.id, feed.head);
      }
    }
    this.removeFinished(jobs, now);
  }

  /** Old finished one-shots leave on their own; what is over the batch waits for the next tick. */
  private removeFinished(jobs: readonly ScheduledJob[], now: number): void {
    const { remove, unreadable } = finishedToRemove(jobs, now);
    for (const id of unreadable) {
      if (this.unreadable.has(id)) continue;
      this.unreadable.add(id);
      this.options.log?.(
        { event: "job.remove-failed", jobId: id },
        new Error("The record's owner or time of last change cannot be read"),
      );
    }
    for (const { id, revision } of remove.slice(0, MAX_REMOVALS_PER_TICK)) {
      try {
        this.options.store.removeFinished(id, revision);
      } catch (error) {
        this.options.log?.({ event: "job.remove-failed", jobId: id }, error);
      }
    }
  }

  /** Once per run: self-timers an earlier version gave up on for lack of room. */
  private reviveTimers(jobs: readonly ScheduledJob[], now: number): boolean {
    if (this.revived) return false;
    this.revived = true;
    let changed = false;
    for (const job of jobs) {
      if (!reviveForRoom(job, now)) continue;
      try {
        this.write(job.id, (current) => {
          const next = current && reviveForRoom(current, now);
          return next ? { result: undefined, value: next } : { result: undefined };
        });
        changed = true;
      } catch (error) {
        this.options.log?.({ event: "job.claim-failed", jobId: job.id }, error);
      }
    }
    return changed;
  }

  // -------------------------------------------------------------------------
  // Events

  private eventFeed(): EventFeed | undefined {
    const events = this.options.events;
    if (!events) return undefined;
    return {
      types: events.types(),
      head: events.head(),
      since: (cursor) => events.since(cursor),
      sweptAt: (types) => events.sweptAt(types),
      unread: (type, sinceMs) => events.unread(type, sinceMs),
      readSince: (subject, sinceMs) => events.readSince(subject, sinceMs),
      changedSince: (subject, since) => events.changedSince(subject, since),
      chainOf: (reading, causes) => events.chainOf(reading, causes),
    };
  }

  private eventProgress(
    job: ScheduledJob,
    feed: EventFeed | undefined,
  ): { seenHead: number; head: number } | undefined {
    if (!feed) return undefined;
    return { seenHead: this.seenHead.get(job.id) ?? -1, head: feed.head };
  }

  private forgetSeen(jobs: readonly ScheduledJob[]): void {
    if (this.seenHead.size <= jobs.length) return;
    const known = new Set(jobs.map((job) => job.id));
    for (const id of this.seenHead.keys()) if (!known.has(id)) this.seenHead.delete(id);
  }

  /** The event types something active is waiting for. */
  private eventInterest(): ReadonlySet<string> {
    const wanted = new Set<string>();
    for (const job of this.options.store.list()) {
      if (job.state !== "active" || job.trigger.kind !== "event") continue;
      for (const type of automationTriggerEvents(job.trigger)) wanted.add(type);
    }
    return wanted;
  }

  /**
   * Gives new and resumed automations their starting point, notes which can
   * be checked, and looks at what was published.
   */
  private async eventsRefreshed(refresh: EventRefresh): Promise<void> {
    const feed = this.eventFeed();
    if (!feed) return;
    for (const job of this.options.store.list()) {
      if (!isEventJob(job) || job.state !== "active" || job.watch.finished) continue;
      try {
        const problem = await this.eventProblem(job, refresh, feed);
        const now = this.now();
        const fire = this.write<ScheduleFire | null>(job.id, (current) => {
          if (!current || !isEventJob(current)) return { result: null };
          const next = cloneJob(current) as EventJob;
          // A running fire keeps its automation's place until it is over.
          const busy = next.fires.some((item) => item.state === "running");
          const step = { feed, nowMs: now, token: this.token };
          const armed = armEventJob(next, refresh.sources, step, busy);
          const changed = recordHealth(next, problem, now);
          if (!armed && !changed) return { result: null };
          finishJobIfDone(next);
          touchJob(next, now);
          return { result: armed?.fire ?? null, value: next };
        });
        if (fire) this.startFire(job.id, fire);
      } catch (error) {
        this.options.log?.({ event: "job.refresh-failed", jobId: job.id }, error);
      }
    }
    // Deadlines wait for a sweep, so look again even when nothing was published.
    this.seenHead.clear();
    this.reevaluate();
  }

  private async eventProblem(
    job: EventJob,
    refresh: EventRefresh,
    feed: EventFeed,
  ): Promise<{ message: string; failedRead: boolean } | null> {
    const unread = eventJobProblem(job, refresh.sources, feed.types);
    if (unread) return { message: unread, failedRead: true };
    const projectId = scheduleOwnerProjectId(job.owner);
    for (const item of outstandingItems(job, feed.types)) {
      const exists = await this.options.events?.exists(
        item.event,
        item.field!,
        item.value!,
        projectId,
      );
      if (exists === false) {
        return {
          message: `${item.label} no longer exists, so it cannot happen.`,
          failedRead: false,
        };
      }
    }
    return null;
  }

  /** Mails agents and coordinators what their automations have to say. */
  private tellOwners(jobs: readonly ScheduledJob[]): void {
    const waiting = jobs.flatMap((job) =>
      isEventJob(job)
        ? job.watch.notices
            .filter((notice) => notice.channel === "owner")
            .map((notice) => ({ job, notice }))
        : [],
    );
    if (waiting.length === 0 || this.telling) return;
    this.telling = (async () => {
      for (const { job, notice } of waiting) await this.tellOwner(job, notice);
    })().finally(() => {
      this.telling = null;
    });
  }

  private async tellOwner(job: ScheduledJob, notice: AutomationNotice): Promise<void> {
    let told = true;
    try {
      await this.options.executor.tellOwner(job, notice);
    } catch (error) {
      this.options.log?.({ event: "notice.delivery-failed", jobId: job.id }, error);
      told = false;
    }
    this.write(job.id, (current) => {
      if (!current || !isEventJob(current)) return { result: undefined };
      const next = cloneJob(current) as EventJob;
      // An owner that cannot be reached any more: a person sees it instead.
      next.watch.notices = next.watch.notices.flatMap((item) =>
        item.id !== notice.id ? [item] : told ? [] : [{ ...item, channel: "alerts" as const }],
      );
      touchJob(next, this.now());
      return { result: undefined, value: next };
    });
  }

  /** Resolves when every fire started so far has settled. Tests only. */
  async idle(): Promise<void> {
    while (this.ticking || this.telling || this.inFlight.size > 0) {
      await this.ticking?.catch(() => undefined);
      await this.telling;
      await Promise.allSettled(this.inFlight.values());
    }
  }

  private arm(): void {
    if (!this.started) return;
    let delay = SAFETY_TICK_MS;
    const now = this.now();
    const canClaim =
      this.enabled &&
      (this.options.isWriter?.() ?? true) &&
      this.inFlight.size < MAX_CONCURRENT_FIRES;
    const feed = this.eventFeed();
    for (const job of canClaim ? this.options.store.list() : []) {
      if (this.inFlight.has(job.id)) continue;
      const attention = nextAttentionAt(job, this.eventProgress(job, feed));
      if (attention === null) continue;
      if (isEventJob(job) && attention <= now && this.seenHead.get(job.id) === feed?.head) {
        // Something is due and waits for a sweep from after it. When that sweep
        // came and could not read it, the next ordinary one looks again.
        const swept = feed?.sweptAt(automationTriggerEvents(job.trigger)) ?? 0;
        if (swept < attention) this.options.events?.refresh();
        continue;
      }
      delay = Math.min(delay, Math.max(0, attention - now));
    }
    this.timer = setTimeout(() => this.wake(), Math.max(delay, 50));
    (this.timer as { unref?: () => void }).unref?.();
  }

  private startFire(scheduleId: string, fire: ScheduleFire): void {
    const run = this.runFire(scheduleId, fire).finally(() => {
      this.inFlight.delete(scheduleId);
      this.reevaluate();
    });
    this.inFlight.set(scheduleId, run);
  }

  private async runFire(scheduleId: string, fire: ScheduleFire): Promise<void> {
    const job = this.options.store.get(scheduleId);
    if (!job) return;
    const heartbeat = setInterval(() => {
      try {
        this.write(scheduleId, (current) => {
          const next = current && heartbeatFire(current, fire.fireId, this.token, this.now());
          return next ? { result: undefined, value: next } : { result: undefined };
        });
      } catch (error) {
        this.options.log?.({ event: "fire.heartbeat-failed", fireId: fire.fireId }, error);
      }
    }, SCHEDULED_JOB_LIMITS.fireHeartbeatMs);
    (heartbeat as { unref?: () => void }).unref?.();
    let result: FireResult;
    try {
      result = await this.options.executor.execute(job, fire, (base) => {
        this.write(scheduleId, (current) => {
          const next = current && cloneJob(current);
          const held = next?.fires.find((item) => item.fireId === fire.fireId);
          if (!next || !held || held.state !== "running" || held.claimedBy !== this.token) {
            throw new Error("The launch fire claim was lost before dispatch");
          }
          held.outcome = { ...held.outcome, ...base };
          touchJob(next, this.now());
          return { result: undefined, value: next };
        });
      });
    } catch (error) {
      result = {
        ok: false,
        error: {
          code: "fire-failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    } finally {
      clearInterval(heartbeat);
    }
    // A failure while this backend shuts down is usually the shutdown itself
    // (commands refuse new work). Leave the fire running: its heartbeat goes
    // stale and the next backend re-claims it under the same request key.
    if (!result.ok && this.stopping) return;
    try {
      this.write(scheduleId, (current) => {
        const next = current && settleFire(current, fire.fireId, this.token, result, this.now());
        return next ? { result: undefined, value: next } : { result: undefined };
      });
    } catch (error) {
      this.options.log?.({ event: "fire.outcome-record-failed", fireId: fire.fireId }, error);
    }
  }

  // -------------------------------------------------------------------------
  // Reads

  /** What an automation can wait for, as every surface shows it. */
  catalogue(): AutomationCatalogueListing {
    return {
      events: this.options.events?.types() ?? [],
      templates: [...(this.options.templates ?? [])],
    };
  }

  /** Current values of one field of an event. */
  async choices(event: string, field: string, projectId?: string): Promise<AutomationChoice[]> {
    return (await this.options.events?.choices(event, field, projectId ? { projectId } : {})) ?? [];
  }

  list(actor: ScheduleActor, filter: ScheduleListFilter = {}): ScheduledJobSummary[] {
    return this.options.store
      .list()
      .filter((job) => canSee(actor, job))
      .filter((job) => matches(job, filter))
      .sort((left, right) => sortKey(left).localeCompare(sortKey(right)))
      .map(summarizeScheduledJob);
  }

  get(actor: ScheduleActor, scheduleId: string): ScheduledJob {
    const job = this.options.store.get(scheduleId);
    if (!job || !canSee(actor, job)) throw new ScheduleNotFoundError("Schedule not found");
    const { createRequest: _createRequest, ...visible } = job;
    return visible as ScheduledJob;
  }

  // -------------------------------------------------------------------------
  // Mutations

  /** One row's change, with the limits judged by this service's clock. */
  private write<T>(id: string, change: (current: ScheduledJob | null) => JobMutation<T>): T {
    return this.options.store.mutate(id, change, this.now());
  }

  /** Refuses what `owner` could not run, or an event it cannot wait for, before anything is stored. */
  async validateFor(
    owner: ScheduleOwner,
    input: Pick<ScheduleCreateInput, "on" | "action">,
  ): Promise<void> {
    const filled = this.fillTemplate(owner, input);
    const action = normalizeAction(filled.action);
    const trigger = filled.on ? await this.eventTrigger(owner, filled) : undefined;
    if (trigger) this.assertRole(action, trigger);
    await this.options.executor.validate(owner, action, trigger);
  }

  /**
   * Creates a schedule owned by `owner`. With `requestKey` the creation is
   * idempotent: the same key and intent return the same schedule, the same
   * key with a different intent is a conflict, and so is any repeat once the
   * schedule finished and was removed.
   */
  async create(
    owner: ScheduleOwner,
    input: ScheduleCreateInput,
    requestKey?: string,
  ): Promise<{ job: ScheduledJob; replayed: boolean }> {
    const now = this.now();
    const timeZone = normalizeTimeZone(input.timeZone, this.defaultTimeZone());
    const catchUpMinutes = normalizeCatchUp(input.catchUpMinutes);
    const given = input.action === undefined ? null : normalizeAction(input.action);
    const ownerKey = scheduleOwnerKey(owner);
    const fingerprint = requestDigest(
      canonicalJson({
        name: input.name ?? null,
        at: input.at ?? null,
        cron: input.cron ?? null,
        everySeconds: input.everySeconds ?? null,
        startAt: input.startAt ?? null,
        timeZone: input.timeZone ?? null,
        catchUpMinutes: input.catchUpMinutes ?? null,
        paused: input.paused ?? false,
        ...(input.on === undefined ? {} : { on: input.on }),
        action: given,
      }),
    );
    const id = requestKey
      ? `sch_${requestDigest("schedule", ownerKey, requestKey).slice(0, 20)}`
      : `sch_${randomBytes(10).toString("hex")}`;
    if (requestKey) {
      const prior = this.options.store.get(id);
      if (prior) return this.replay(prior, fingerprint);
      // Before the time is read: "+2h" would be a new time on a late repeat.
      this.options.store.assertNotRemoved(id);
    }
    const filled = this.fillTemplate(owner, input);
    const action = normalizeAction(filled.action);
    const trigger = filled.on
      ? await this.eventTrigger(owner, filled)
      : normalizeScheduleTrigger(input, timeZone, now);
    assertSelfTimerDelay(owner, action, trigger, now);
    this.assertRole(action, trigger);
    await this.options.executor.validate(owner, action, trigger);
    const ownerLabel = (await this.options.ownerLabel?.(owner)) ?? defaultOwnerLabel(owner);
    const nextFireAt = nextScheduleSlot(trigger, timeZone, now);
    const job: ScheduledJob = {
      version: trigger.kind === "event" ? EVENT_JOB_RECORD_VERSION : SCHEDULED_JOB_RECORD_VERSION,
      id,
      name: (input.name?.trim() || templateName(filled, trigger) || defaultName(action)).slice(
        0,
        SCHEDULED_JOB_LIMITS.nameMaxChars,
      ),
      owner,
      ownerKey,
      ownerLabel,
      trigger,
      timeZone,
      action,
      catchUpMinutes,
      state: input.paused ? "paused" : "active",
      ...(input.paused ? { pausedReason: "user" as const } : {}),
      nextFireAt: nextFireAt === null ? null : iso(nextFireAt),
      fires: [],
      fireCount: 0,
      revision: 1,
      createdAt: iso(now),
      updatedAt: iso(now),
      ...(requestKey ? { createRequest: { key: requestKey, fingerprint } } : {}),
      ...(trigger.kind === "event" ? { watch: newAutomationWatchState() } : {}),
      ...(filled.from ? { template: filled.from.template.id } : {}),
    };
    const outcome = this.write(id, (current) => {
      if (current) return { result: { job: current, inserted: false } };
      return { result: { job, inserted: true }, value: job };
    });
    this.wakeFor(outcome.job);
    if (!outcome.inserted) return this.replay(outcome.job, fingerprint);
    return { job: this.strip(outcome.job), replayed: false };
  }

  /**
   * What `input` asks for in full. A template's inputs become an ordinary
   * trigger and action here, and nothing after this knows one was used. An
   * agent or coordinator can only mean its own project, so that is filled in.
   */
  private fillTemplate(
    owner: ScheduleOwner,
    input: Pick<ScheduleCreateInput, "on" | "action">,
  ): FilledCreateInput {
    const { on } = input;
    if (!isAutomationTemplateUse(on)) {
      if (!input.action) throw new ScheduleInputError("action is required");
      return { ...input, on, action: input.action };
    }
    const other = Object.keys(on).find((key) => key !== "template" && key !== "values");
    if (other !== undefined) {
      throw new ScheduleInputError(
        `A template takes only values. To change its ${other.slice(0, 100)}, give events instead`,
      );
    }
    const templates = this.options.templates ?? [];
    const template = templates.find((item) => item.id === on.template);
    if (!template) {
      throw new ScheduleInputError(
        `There is no template "${String(on.template).slice(0, 100)}". Templates: ${templates.map((item) => item.id).join(", ") || "none"}`,
      );
    }
    const own = scheduleOwnerProjectId(owner);
    const types = this.options.events?.types() ?? [];
    const scoped = template.inputs.filter(
      (item) =>
        item.kind === "field" &&
        types
          .find((type) => type.name === item.event)
          ?.fields.find(({ name }) => name === item.field)?.scope === "project",
    );
    const values = {
      ...(own ? Object.fromEntries(scoped.map(({ name }) => [name, own])) : {}),
      ...on.values,
    };
    try {
      const filled = fillAutomationTemplate(template, values);
      return {
        ...input,
        on: filled.on,
        // Checked by `normalizeAction`, like an action a caller wrote.
        action: input.action ?? (filled.action as unknown as ScheduleAction),
        from: { template, ...(filled.subject ? { subject: filled.subject } : {}) },
      };
    } catch (error) {
      if (error instanceof AutomationInputError) throw new ScheduleInputError(error.message);
      throw error;
    }
  }

  private async eventTrigger(
    owner: ScheduleOwner,
    input: ScheduleTriggerInput & { on?: AutomationTriggerInput },
  ): Promise<ScheduleTrigger> {
    if (
      input.at !== undefined ||
      input.cron !== undefined ||
      input.everySeconds !== undefined ||
      input.startAt !== undefined
    ) {
      throw new ScheduleInputError("Give either a time or an event to fire on, not both");
    }
    const events = this.options.events;
    if (!events) throw new ScheduleInputError("Events are unavailable on this backend");
    try {
      return await events.labelled(
        normalizeAutomationTrigger(input.on, events.types()),
        scheduleOwnerProjectId(owner),
      );
    } catch (error) {
      if (error instanceof AutomationInputError) throw new ScheduleInputError(error.message);
      throw error;
    }
  }

  /** A role to tell has to exist on every event that can fire the automation. */
  private assertRole(action: ScheduleAction, trigger: ScheduleTrigger): void {
    if (action.kind !== "tell" || action.to.kind !== "event" || trigger.kind !== "event") return;
    const { role } = action.to;
    for (const { event } of trigger.on) {
      const type = this.options.events?.types().find((item) => item.name === event);
      if (type?.targets.some((target) => target.role === role)) continue;
      const roles = type?.targets.map((target) => target.role).join(", ");
      throw new ScheduleInputError(
        `${event} has no "${role}" to tell. ${roles ? `It has: ${roles}` : "Tell a tab or the owner instead"}`,
      );
    }
  }

  /** Looks at a changed job now, reading its events first when it has any. */
  private wakeFor(job: ScheduledJob): void {
    if (job.trigger.kind === "event") this.options.events?.refresh();
    this.wake();
  }

  private replay(
    prior: ScheduledJob,
    fingerprint: string,
  ): { job: ScheduledJob; replayed: boolean } {
    if (prior.createRequest && prior.createRequest.fingerprint !== fingerprint) {
      throw new ScheduleConflictError("requestId was already used to create a different schedule");
    }
    return { job: this.strip(prior), replayed: true };
  }

  async update(
    actor: ScheduleActor,
    scheduleId: string,
    input: ScheduleUpdateInput,
  ): Promise<ScheduledJob> {
    const existing = this.requireManageable(actor, scheduleId);
    const now = this.now();
    const action = input.action ? normalizeAction(input.action) : undefined;
    const retimed =
      input.at !== undefined || input.cron !== undefined || input.everySeconds !== undefined;
    const onEvents = existing.trigger.kind === "event";
    if (input.on ? !onEvents : onEvents && (retimed || input.startAt !== undefined)) {
      throw new ScheduleInputError(
        "An automation cannot change between a time and an event; create a new one instead",
      );
    }
    if (isAutomationTemplateUse(input.on)) {
      throw new ScheduleInputError("A template is for a new automation; give events instead");
    }
    const trigger = input.on ? await this.eventTrigger(existing.owner, input) : undefined;
    if (action || trigger) this.assertRole(action ?? existing.action, trigger ?? existing.trigger);
    if (action) {
      if (scheduleOwnerKey(actor) !== existing.ownerKey) {
        throw new ScheduleAuthorityError(
          "Only the schedule's owner can change its action; it always runs as its owner",
        );
      }
      await this.options.executor.validate(existing.owner, action, trigger ?? existing.trigger);
    }
    const job = this.write(scheduleId, (current) => {
      if (!current) throw new ScheduleNotFoundError("Schedule not found");
      if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
        throw new ScheduleConflictError(
          `The schedule changed (revision ${current.revision}); reload it and try again`,
        );
      }
      const next = markedByActor(cloneJob(current), actor);
      if (input.name !== undefined) {
        const name = input.name.trim();
        if (!name) throw new ScheduleInputError("name must not be empty");
        next.name = name.slice(0, SCHEDULED_JOB_LIMITS.nameMaxChars);
      }
      if (input.timeZone !== undefined)
        next.timeZone = normalizeTimeZone(input.timeZone, next.timeZone);
      if (input.catchUpMinutes !== undefined)
        next.catchUpMinutes = normalizeCatchUp(input.catchUpMinutes);
      if (action) next.action = action;
      if (trigger && isEventJob(next)) {
        next.trigger = trigger as EventJob["trigger"];
        disarm(next);
        if (next.state === "completed") next.state = "active";
      }
      if (retimed) {
        next.trigger = normalizeScheduleTrigger(input, next.timeZone, now);
        assertSelfTimerDelay(next.owner, next.action, next.trigger, now);
      } else if (input.startAt !== undefined) {
        throw new ScheduleInputError("startAt goes with everySeconds");
      } else if (action && current.state !== "completed") {
        // A new action can make the schedule a self-timer, with its delay limit.
        assertSelfTimerDelay(next.owner, next.action, next.trigger, now);
      }
      if ((retimed || input.timeZone !== undefined) && !isEventJob(next)) {
        const slot = nextScheduleSlot(next.trigger, next.timeZone, now);
        next.nextFireAt = slot === null ? null : iso(slot);
        // A finished one-shot given a new time runs again.
        if (next.state === "completed" && slot !== null) next.state = "active";
      }
      finishJobIfDone(next);
      touchJob(next, now);
      return { result: next, value: next };
    });
    this.wakeFor(job);
    return this.strip(job);
  }

  /** Clears something an automation showed to a person. */
  dismissNotice(actor: ScheduleActor, scheduleId: string, noticeId: string): ScheduledJob {
    this.requireManageable(actor, scheduleId);
    const job = this.write(scheduleId, (current) => {
      if (!current) throw new ScheduleNotFoundError("Schedule not found");
      if (!isEventJob(current)) return { result: current };
      const next = cloneJob(current) as EventJob;
      next.watch.notices = next.watch.notices.filter((notice) => notice.id !== noticeId);
      if (next.watch.notices.length === current.watch.notices.length) return { result: current };
      touchJob(next, this.now());
      return { result: next, value: next };
    });
    return this.strip(job);
  }

  pause(actor: ScheduleActor, scheduleId: string): ScheduledJob {
    this.requireManageable(actor, scheduleId);
    const job = this.write(scheduleId, (current) => {
      if (!current) throw new ScheduleNotFoundError("Schedule not found");
      if (current.state === "paused") return { result: current };
      if (current.state === "completed") {
        throw new ScheduleStateError("This schedule has completed; there is nothing to pause");
      }
      const next = pauseJob(cloneJob(current), "user", undefined, this.now());
      return { result: next, value: next };
    });
    this.wake();
    return this.strip(job);
  }

  resume(actor: ScheduleActor, scheduleId: string): ScheduledJob {
    this.requireManageable(actor, scheduleId);
    const job = this.write(scheduleId, (current) => {
      if (!current) throw new ScheduleNotFoundError("Schedule not found");
      if (current.state === "active") return { result: current };
      const next = markedByActor(resumeJob(current, this.now()), actor);
      return { result: next, value: next };
    });
    this.wakeFor(job);
    return this.strip(job);
  }

  /** Fires once now, outside the schedule; the regular slots are unchanged. */
  runNow(actor: ScheduleActor, scheduleId: string): { job: ScheduledJob; fire: ScheduleFire } {
    this.requireManageable(actor, scheduleId);
    const result = this.write(scheduleId, (current) => {
      if (!current) throw new ScheduleNotFoundError("Schedule not found");
      const request = requestManualFire(current, this.now());
      return request.job
        ? { result: { job: request.job, fire: request.fire }, value: request.job }
        : { result: { job: current, fire: request.fire } };
    });
    this.wake();
    return { job: this.strip(result.job), fire: result.fire };
  }

  delete(actor: ScheduleActor, scheduleId: string): { scheduleId: string; deleted: boolean } {
    const job = this.options.store.get(scheduleId);
    if (!job) return { scheduleId, deleted: false };
    if (!canManage(actor, job)) throw new ScheduleNotFoundError("Schedule not found");
    const deleted = this.write(scheduleId, (current) =>
      current ? { result: true, delete: true } : { result: false },
    );
    return { scheduleId, deleted };
  }

  // -------------------------------------------------------------------------
  // Lifecycle of what schedules point at

  /**
   * An environment was deleted: schedules its agents own are deleted with it
   * (their authority, mailbox and credential are gone, and environment
   * deletion removes everything environment-scoped), and other owners'
   * schedules that target it are paused for a person to review.
   */
  environmentDeleted(environmentId: string): { deleted: string[]; paused: string[] } {
    const deleted = this.options.store.deleteByOwner(`env:${environmentId}`);
    const paused = this.pauseWhere(
      (job) => scheduleActionEnvironmentIds(job.action).includes(environmentId),
      `Environment ${environmentId} was deleted`,
    );
    return { deleted, paused };
  }

  /**
   * A coordinator conversation closed. A side conversation's schedules go with
   * it. The main coordinator's schedules belong to the project's coordinator,
   * not to one conversation: they keep running as whichever conversation is
   * main next, the way its open delegations move over.
   */
  coordinatorConversationClosed(coordinatorId: string, conversationId: string): string[] {
    // A side conversation's schedules are keyed by its runtime id (`scheduleOwnerKey`).
    return this.options.store.deleteByOwner(coordinatorRuntimeId(coordinatorId, conversationId));
  }

  /** A project was removed: its coordinator's schedules go; schedules aimed at it pause. */
  projectRemoved(projectId: string): { deleted: string[]; paused: string[] } {
    const deleted: string[] = [];
    for (const job of this.options.store.list()) {
      if (job.owner.kind === "coordinator" && job.owner.projectId === projectId) {
        if (
          this.write(job.id, (current) =>
            current ? { result: true, delete: true } : { result: false },
          )
        ) {
          deleted.push(job.id);
        }
      }
    }
    this.options.store.forgetProject(projectId);
    const paused = this.pauseWhere(
      (job) => scheduleActionProjectId(job.action) === projectId,
      `Project ${projectId} was removed`,
    );
    return { deleted, paused };
  }

  private pauseWhere(predicate: (job: ScheduledJob) => boolean, message: string): string[] {
    const paused: string[] = [];
    for (const job of this.options.store.list()) {
      if (job.state !== "active" || !predicate(job)) continue;
      const changed = this.write(job.id, (current) => {
        if (!current || current.state !== "active") return { result: false };
        return {
          result: true,
          value: pauseJob(cloneJob(current), "target-deleted", message, this.now()),
        };
      });
      if (changed) paused.push(job.id);
    }
    return paused;
  }

  // -------------------------------------------------------------------------

  private requireManageable(actor: ScheduleActor, scheduleId: string): ScheduledJob {
    const job = this.options.store.get(scheduleId);
    if (!job || !canManage(actor, job)) throw new ScheduleNotFoundError("Schedule not found");
    return job;
  }

  private strip(job: ScheduledJob): ScheduledJob {
    const { createRequest: _createRequest, ...visible } = job;
    return visible as ScheduledJob;
  }

  private defaultTimeZone(): string {
    return this.options.defaultTimeZone?.() ?? hostTimeZone();
  }
}

// ---------------------------------------------------------------------------
/**
 * A coordinator turn the user did not start that changes or resumes a
 * schedule makes its fires arise from agent mail, whatever started the turn
 * that created it. Nothing clears the mark: a later user turn may leave the
 * content that mail put there.
 */
function markedByActor(job: ScheduledJob, actor: ScheduleActor): ScheduledJob {
  if (
    actor.kind !== "coordinator" ||
    actor.turnOrigin !== "mail" ||
    job.owner.kind !== "coordinator" ||
    job.owner.turnOrigin === "mail"
  ) {
    return job;
  }
  return { ...job, owner: { ...job.owner, turnOrigin: "mail" } };
}

// Visibility: the operator sees and manages everything; every other owner only
// its own schedules. A main coordinator also manages its side agents'.

function canSee(actor: ScheduleActor, job: ScheduledJob): boolean {
  return canManage(actor, job);
}

function canManage(actor: ScheduleActor, job: ScheduledJob): boolean {
  if (actor.kind === "operator") return true;
  const owner = job.owner;
  switch (actor.kind) {
    case "control-mcp":
      return owner.kind === "control-mcp" && owner.credentialId === actor.credentialId;
    case "agent":
      // Sibling tabs already share the environment, its worktree and its user.
      return owner.kind === "agent" && owner.environmentId === actor.environmentId;
    case "coordinator":
      if (owner.kind !== "coordinator" || owner.coordinatorId !== actor.coordinatorId) return false;
      if (actor.role === "main") return true;
      return owner.role === "side" && owner.conversationId === actor.conversationId;
  }
}

/**
 * The environments a job acts in or writes to. Wider than
 * `scheduleActionEnvironmentIds`, which decides what pauses with an
 * environment: a message to a closed tab reaches a person instead.
 */
function reachedEnvironmentIds(job: ScheduledJob): string[] {
  const { action } = job;
  return action.kind === "tell" && action.to.kind === "tab"
    ? [action.to.environmentId]
    : scheduleActionEnvironmentIds(action);
}

function matches(job: ScheduledJob, filter: ScheduleListFilter): boolean {
  if (filter.state && job.state !== filter.state) return false;
  if (filter.ownerKind && job.owner.kind !== filter.ownerKind) return false;
  if (filter.projectId) {
    const projects = [scheduleOwnerProjectId(job.owner), scheduleActionProjectId(job.action)];
    const environments = filter.projectEnvironmentIds;
    const targetsEnvironment =
      environments !== undefined && reachedEnvironmentIds(job).some((id) => environments.has(id));
    const watches =
      job.trigger.kind === "event" &&
      job.trigger.on.some((condition) =>
        Object.values(condition.where ?? {}).some((values) =>
          values.some((value) => value === filter.projectId || environments?.has(value)),
        ),
      );
    if (!projects.includes(filter.projectId) && !targetsEnvironment && !watches) return false;
  }
  if (filter.environmentId) {
    const owned = job.owner.kind === "agent" && job.owner.environmentId === filter.environmentId;
    if (!owned && !reachedEnvironmentIds(job).includes(filter.environmentId)) return false;
  }
  return true;
}

function sortKey(job: ScheduledJob): string {
  const rank = job.state === "active" ? "0" : job.state === "paused" ? "1" : "2";
  return `${rank}${job.nextFireAt ?? "9"}${job.createdAt}`;
}

function normalizeCatchUp(value: number | undefined): number {
  if (value === undefined) return SCHEDULED_JOB_LIMITS.defaultCatchUpMinutes;
  if (!Number.isInteger(value) || value < 0 || value > SCHEDULED_JOB_LIMITS.maxCatchUpMinutes) {
    throw new ScheduleInputError(
      `catchUpMinutes must be a whole number from 0 to ${SCHEDULED_JOB_LIMITS.maxCatchUpMinutes}`,
    );
  }
  return value;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !value.trim())
    throw new ScheduleInputError(`${field} is required`);
  if (value.length > max)
    throw new ScheduleInputError(`${field} must be at most ${max} characters`);
  return value;
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return requireText(value, field, max).trim();
}

function requireId(value: unknown, field: string): string {
  const text = requireText(value, field, 200).trim();
  if (!ID_PATTERN.test(text)) throw new ScheduleInputError(`${field} is not a valid id`);
  return text;
}

/** Validates the shape of an action; who may run it is the executor's question. */
export function normalizeAction(raw: unknown): ScheduleAction {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ScheduleInputError("action must be an object");
  }
  const action = raw as Record<string, unknown>;
  const mode = optionalText(action.mode, "mode", 10);
  if (mode !== undefined && mode !== "plan" && mode !== "build") {
    throw new ScheduleInputError("mode must be plan or build");
  }
  const nodeId = optionalText(action.nodeId, "nodeId", 200);
  switch (action.kind) {
    case "action": {
      const name = requireText(action.action, "action.action", 100).trim();
      if (!/^[a-z][a-z0-9_.-]*$/.test(name))
        throw new ScheduleInputError("action.action is not an action name");
      const input = action.input ?? {};
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new ScheduleInputError("action.input must be an object");
      }
      if (Buffer.byteLength(JSON.stringify(input)) > SCHEDULED_JOB_LIMITS.actionInputMaxBytes) {
        throw new ScheduleInputError("action.input is too large");
      }
      const cleaned = { ...(input as Record<string, unknown>) };
      // The fire supplies its own stable request key.
      delete cleaned.requestId;
      return { kind: "action", action: name, input: cleaned };
    }
    case "prompt":
      return {
        kind: "prompt",
        environmentId: requireId(action.environmentId, "action.environmentId"),
        tabId: requireId(action.tabId, "action.tabId"),
        prompt: requireText(action.prompt, "action.prompt", SCHEDULED_JOB_LIMITS.promptMaxChars),
        ...(mode ? { mode: mode as "plan" | "build" } : {}),
        ...(nodeId ? { nodeId } : {}),
      };
    case "launch": {
      const type = optionalText(action.type, "action.type", 20);
      if (type !== undefined && type !== "local" && type !== "container") {
        throw new ScheduleInputError("action.type must be local or container");
      }
      const baseBranch = optionalText(action.baseBranch, "action.baseBranch", 500);
      const baseCommit = optionalText(action.baseCommit, "action.baseCommit", 40);
      if (baseCommit && !/^[0-9a-f]{40}$/i.test(baseCommit)) {
        throw new ScheduleInputError("action.baseCommit must be a full 40-character commit");
      }
      if (baseCommit && !baseBranch)
        throw new ScheduleInputError("action.baseCommit needs action.baseBranch");
      const name = optionalText(action.name, "action.name", 200);
      const model = optionalText(action.model, "action.model", 500);
      const reasoning = optionalText(action.reasoning, "action.reasoning", 100);
      return {
        kind: "launch",
        projectId: requireId(action.projectId, "action.projectId"),
        agent: requireText(action.agent, "action.agent", 40).trim(),
        prompt: requireText(action.prompt, "action.prompt", SCHEDULED_JOB_LIMITS.promptMaxChars),
        ...(type ? { type: type as "local" | "container" } : {}),
        ...(name ? { name } : {}),
        ...(model ? { model } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(mode ? { mode: mode as "plan" | "build" } : {}),
        ...(baseBranch ? { baseBranch } : {}),
        ...(baseCommit ? { baseCommit: baseCommit.toLowerCase() } : {}),
        ...(nodeId ? { nodeId } : {}),
      };
    }
    case "graph": {
      const raw = action.request;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ScheduleInputError("action.request must be a graph launch request");
      }
      if (Buffer.byteLength(JSON.stringify(raw)) > SCHEDULED_JOB_LIMITS.actionInputMaxBytes) {
        throw new ScheduleInputError("action.request is too large");
      }
      // The fire supplies its own stable request key; a schedule never saves defaults.
      const {
        requestId: _requestId,
        saveDefaults: _saveDefaults,
        ...rest
      } = raw as Record<string, unknown>;
      let request: ScheduleGraphLaunch;
      try {
        request = parseGraphLaunchRequest(rest);
      } catch (error) {
        throw new ScheduleInputError(
          `action.request: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return { kind: "graph", request };
    }
    case "tell":
      return normalizeTellAction(action, normalizeAction);
    default:
      throw new ScheduleInputError("action.kind must be action, prompt, launch, graph or tell");
  }
}

/** A template's own name with what the automation is about, as far as that has a name. */
function templateName({ from }: FilledCreateInput, trigger: ScheduleTrigger): string | undefined {
  if (!from) return undefined;
  const about =
    trigger.kind === "event" && from.subject !== undefined
      ? trigger.labels[from.subject]
      : undefined;
  return about ? `${from.template.name}: ${about}` : from.template.name;
}

function defaultName(action: ScheduleAction): string {
  switch (action.kind) {
    case "action": {
      const subject = action.input.subject;
      return typeof subject === "string" && subject.trim() ? subject.trim() : action.action;
    }
    case "prompt":
      return `Prompt ${action.tabId}`;
    case "launch":
      return `Launch ${action.agent}`;
    case "graph": {
      const ref = action.request.ref;
      return `Graph ${ref.scope === "project" ? ref.path : ref.id}`;
    }
    case "tell": {
      const line = action.message.split("\n", 1)[0]!.trim();
      return line.length > 60 ? `${line.slice(0, 59)}…` : line;
    }
  }
}

export function defaultOwnerLabel(owner: ScheduleOwner): string {
  switch (owner.kind) {
    case "operator":
      return "You";
    case "control-mcp":
      return `MCP: ${owner.label ?? owner.credentialId}`;
    case "agent":
      return `Agent ${owner.tabId} in ${owner.environmentId}`;
    case "coordinator":
      return owner.role === "main" ? "Coordinator" : "Coordinator side agent";
  }
}
