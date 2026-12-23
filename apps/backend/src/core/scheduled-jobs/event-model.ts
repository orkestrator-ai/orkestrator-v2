import {
  AUTOMATION_LIMITS,
  automationConditionConcerns,
  automationConditionMatches,
  automationTriggerEvents,
  automationWaitItems,
  describeAutomationItem,
  namesItems,
  newAutomationWatchState,
  type AutomationCondition,
  type AutomationEvent,
  type AutomationEventTrigger,
  type AutomationEventType,
  type AutomationNotice,
  type AutomationWaitItem,
  type AutomationWatchState,
} from "@orkestrator/protocol/automation-events";
import {
  scheduleOwnerProjectId,
  type ScheduleFire,
  type ScheduledJob,
} from "@orkestrator/protocol/scheduled-jobs";
import type { EventReading, RefreshedSource } from "../automation-events/index.js";

/**
 * Pure state transitions of an event automation. Like `model.ts`, everything
 * here runs inside one single-row storage transaction. How far through the
 * saved events the automation has read (`watch.cursor`), what it has counted
 * so far and the firing that results are written together, which is why one
 * event can never fire one automation twice.
 *
 * Nothing here knows any particular event: what an event means comes from its
 * catalogue entry (`types`).
 */

/** What a decision needs to know about saved events. */
export interface EventFeed {
  types: readonly AutomationEventType[];
  head: number;
  since(cursor: number): { events: AutomationEvent[]; missed: number };
  /** When everything behind these event types was last read. */
  sweptAt(types: readonly string[]): number | null;
  changedSince(subject: string, since: string): boolean;
}

/** One transition's fixed inputs. */
export interface EventStep {
  feed: EventFeed;
  nowMs: number;
  /** The backend process that runs what fires. */
  token: string;
}

export interface EventJob extends ScheduledJob {
  trigger: AutomationEventTrigger;
  watch: AutomationWatchState;
}

export interface EventAdvance {
  fire: ScheduleFire | null;
  /** `cursor`: only bookkeeping moved, which nobody watches. */
  change: "none" | "cursor" | "job";
}

const HOUR_MS = 60 * 60_000;
/** A lagging cursor is written on its own once it is this far behind. */
const CURSOR_LAG = 500;
/** Failed reads closer together than this count once. */
const FAILURE_SPACING_MS = 45_000;

const iso = (ms: number) => new Date(ms).toISOString();

export function isEventJob(job: ScheduledJob): job is EventJob {
  return job.watch !== undefined && job.trigger.kind === "event";
}

/** Agents and coordinators only hear about their own project. */
function inScope(job: ScheduledJob, projectId: string): boolean {
  const own = scheduleOwnerProjectId(job.owner);
  return own === undefined || own === projectId;
}

/** Starts over: the next refresh gives it a new starting point. */
export function disarm(job: EventJob): void {
  job.watch = {
    ...newAutomationWatchState(),
    notices: job.watch.notices,
    ...(job.watch.lastEvent ? { lastEvent: job.watch.lastEvent } : {}),
  };
}

// ---------------------------------------------------------------------------
// Saying something

export function pushNotice(
  job: EventJob,
  notice: Pick<AutomationNotice, "kind" | "title" | "body"> &
    Partial<Pick<AutomationNotice, "channel" | "environmentId" | "projectId">>,
  nowMs: number,
): void {
  const person = job.owner.kind === "operator" || job.owner.kind === "control-mcp";
  const projectId = notice.projectId ?? scheduleOwnerProjectId(job.owner);
  const taken = new Set(job.watch.notices.map((item) => item.id));
  let index = 0;
  while (taken.has(`${job.id}:${nowMs}:${index}`)) index += 1;
  const saved: AutomationNotice = {
    id: `${job.id}:${nowMs}:${index}`,
    at: iso(nowMs),
    kind: notice.kind,
    title: notice.title.slice(0, 200),
    body: notice.body.slice(0, 2_000),
    channel: notice.channel ?? (person ? "alerts" : "owner"),
    ...(notice.environmentId ? { environmentId: notice.environmentId } : {}),
    ...(projectId ? { projectId } : {}),
  };
  job.watch.notices = [...job.watch.notices, saved].slice(-AUTOMATION_LIMITS.maxNotices);
}

/** Pauses at a limit and says why. */
function stopAtLimit(
  job: EventJob,
  reason: "limit-reached" | "source-unreadable",
  message: string,
  nowMs: number,
): void {
  job.state = "paused";
  job.pausedReason = reason;
  job.pausedMessage = message.slice(0, 500);
  pushNotice(
    job,
    {
      kind: "paused",
      title: `“${job.name}” was paused`,
      body: `${message} It does nothing until it is resumed.`,
    },
    nowMs,
  );
}

// ---------------------------------------------------------------------------
// Counting

function newRound(job: EventJob, nowMs: number): void {
  job.watch.done = [];
  const minutes = job.trigger.deadlineMinutes;
  if (minutes) job.watch.deadlineAt = iso(nowMs + minutes * 60_000);
  else delete job.watch.deadlineAt;
}

/** Counts `event`; true when everything the trigger waits for has happened. */
function collect(
  job: EventJob,
  items: readonly AutomationWaitItem[],
  event: AutomationEvent,
): boolean {
  const { wait } = job.trigger;
  const distinct = wait === "all" || namesItems(items);
  const matched = items.filter((item) => {
    const condition = job.trigger.on[item.condition];
    if (!condition || !automationConditionMatches(condition, event)) return false;
    return item.field === undefined || event.facts[item.field] === item.value;
  });
  for (const item of matched) {
    const key = distinct ? item.key : `${item.key}#${event.seq}`;
    if (!job.watch.done.some((done) => done.item === key)) {
      job.watch.done.push({ item: key, event });
    }
  }
  const needed = wait === "any" ? 1 : wait === "all" ? items.length : wait;
  return matched.length > 0 && job.watch.done.length >= needed;
}

/**
 * Checks the hourly, loop and progress limits for a firing about `events`,
 * counting it. Returns why it may not fire.
 */
function overLimit(
  job: EventJob,
  events: readonly AutomationEvent[],
  chain: readonly string[],
  step: EventStep,
): string | null {
  const { perHour, withoutProgress } = job.trigger.limits;
  job.watch.recent = job.watch.recent.filter((at) => step.nowMs - Date.parse(at) < HOUR_MS);
  if (job.watch.recent.length >= perHour) {
    return `It fired ${job.watch.recent.length} times within an hour, which is its limit.`;
  }
  if (chain.length > AUTOMATION_LIMITS.maxChainDepth) {
    return `${chain.length - 1} automations set each other off in a row, which looks like a loop.`;
  }
  const streaks = { ...job.watch.streaks };
  for (const event of events) {
    const signal = step.feed.types.find((type) => type.name === event.type)?.signal;
    // Something that keeps going wrong, or keeps being caused by automations.
    if (signal !== "problem" && !event.chain?.length) continue;
    const count = (streaks[event.subject] ?? 0) + 1;
    if (count > withoutProgress) {
      return `It fired ${withoutProgress} times in a row about the same thing without progress: ${event.summary}.`;
    }
    streaks[event.subject] = count;
  }
  job.watch.streaks = Object.fromEntries(
    Object.entries(streaks)
      .sort((left, right) => right[1] - left[1])
      .slice(0, AUTOMATION_LIMITS.maxStreaks),
  );
  return null;
}

/** Starts a firing for what was counted, or pauses at a limit. */
function fireNow(
  job: EventJob,
  reason: "event" | "already-true" | "deadline",
  step: EventStep,
  outstanding: string[] = [],
): ScheduleFire | null {
  const { nowMs, token } = step;
  const events = [
    ...new Map(
      job.watch.done.map(({ event }) => [`${event.seq}:${event.type}:${event.subject}`, event]),
    ).values(),
  ];
  const chain = [...new Set([...events.flatMap((event) => event.chain ?? []), job.id])];
  const refused = overLimit(job, reason === "deadline" ? [] : events, chain, step);
  if (refused) {
    stopAtLimit(job, "limit-reached", refused, nowMs);
    return null;
  }
  job.fireCount += 1;
  const fire: ScheduleFire = {
    fireId: `${job.id}@event-${job.fireCount}`,
    kind: "event",
    scheduledFor: iso(nowMs),
    state: "running",
    attempts: 1,
    claimedBy: token,
    heartbeatAt: iso(nowMs),
    startedAt: iso(nowMs),
    cause: {
      reason,
      events: events.slice(-AUTOMATION_LIMITS.maxEventsPerFire),
      total: events.length,
      ...(outstanding.length > 0 ? { outstanding } : {}),
      chain,
    },
  };
  job.fires.push(fire);
  job.watch.recent = [...job.watch.recent, iso(nowMs)];
  delete job.watch.quiet;
  const last = events.at(-1);
  if (last) {
    job.watch.lastEvent = last;
    const minutes = job.trigger.limits.quietMinutes;
    if (job.trigger.repeat && minutes) {
      job.watch.quiet = {
        subject: last.subject,
        summary: last.summary,
        since: iso(nowMs),
        until: iso(nowMs + minutes * 60_000),
      };
    }
  }
  newRound(job, nowMs);
  if (!job.trigger.repeat) {
    job.watch.finished = "fired";
    delete job.watch.deadlineAt;
  }
  return fire;
}

// ---------------------------------------------------------------------------
// Moving forward

/**
 * Reads on from the cursor and starts at most one firing. The cursor stops
 * at the event that fired, so the events after it are considered once that
 * firing is over; a burst is worked through rather than merged or dropped.
 */
export function advanceEventJob(job: EventJob, step: EventStep): EventAdvance {
  const { feed, nowMs } = step;
  if (job.state !== "active" || job.watch.armedAt === null || job.watch.finished) {
    return { fire: null, change: "none" };
  }
  const items = automationWaitItems(job.trigger, feed.types);
  const { events, missed } = feed.since(job.watch.cursor);
  let changed = false;
  if (missed > 0) {
    pushNotice(
      job,
      {
        kind: "missed",
        title: `“${job.name}” missed some events`,
        body: `${missed} saved events were removed before this automation could look at them, because more happened than can be kept. Check by hand whether any of them mattered.`,
      },
      nowMs,
    );
    job.watch.cursor += missed;
    changed = true;
  }
  const before = job.watch.cursor;
  for (const event of events) {
    job.watch.cursor = event.seq;
    if (!inScope(job, event.projectId)) continue;
    if (job.watch.quiet?.subject === event.subject) {
      delete job.watch.quiet;
      changed = true;
    }
    if (
      job.watch.streaks[event.subject] !== undefined &&
      feed.types.find((type) => type.name === event.type)?.signal === "progress"
    ) {
      delete job.watch.streaks[event.subject];
      changed = true;
    }
    const ends = (job.trigger.until ?? []).some((condition) =>
      automationConditionMatches(condition, event),
    );
    // What this automation caused itself never sets it off again.
    const own = event.chain?.includes(job.id) ?? false;
    const counted = job.watch.done.length;
    const fire = !own && collect(job, items, event) ? fireNow(job, "event", step) : null;
    changed ||= job.watch.done.length !== counted;
    if (ends) {
      job.watch.finished = "until";
      job.watch.lastEvent = event;
      delete job.watch.deadlineAt;
      delete job.watch.quiet;
    }
    if (fire || ends || (job.state as string) !== "active") return { fire, change: "job" };
  }
  const swept = feed.sweptAt(automationTriggerEvents(job.trigger)) ?? 0;
  const quiet = job.watch.quiet;
  if (quiet && Date.parse(quiet.until) <= nowMs && swept >= Date.parse(quiet.until)) {
    if (!feed.changedSince(quiet.subject, quiet.since)) {
      pushNotice(
        job,
        {
          kind: "quiet",
          title: `Nothing has happened since “${job.name}” fired`,
          body: `It fired for: ${quiet.summary}. Nothing about it has changed in ${job.trigger.limits.quietMinutes} minutes, so whoever was told may be stuck.`,
        },
        nowMs,
      );
    }
    delete job.watch.quiet;
    changed = true;
  }
  const deadline = job.watch.deadlineAt ? Date.parse(job.watch.deadlineAt) : null;
  // Only after a sweep from past the deadline: what happened while the backend
  // was stopped is found first, and counts as having happened.
  if (deadline !== null && deadline <= nowMs && swept >= deadline) {
    const done = new Set(job.watch.done.map(({ item }) => item));
    const outstanding = items
      .filter((item) => !done.has(item.key))
      .map((item) => describeAutomationItem(item, job.trigger));
    return { fire: fireNow(job, "deadline", step, outstanding), change: "job" };
  }
  if (changed) return { fire: null, change: "job" };
  if (feed.head - before > CURSOR_LAG) {
    job.watch.cursor = feed.head;
    return { fire: null, change: "cursor" };
  }
  return { fire: null, change: "none" };
}

/** Whether `advanceEventJob` could do anything at `nowMs`, and when it next could. */
export function eventAttentionAt(job: EventJob, seenHead: number, head: number): number | null {
  if (job.state !== "active" || job.watch.armedAt === null || job.watch.finished) return null;
  if (head > seenHead) return 0;
  const times = [job.watch.deadlineAt, job.watch.quiet?.until].flatMap((at) =>
    at ? [Date.parse(at)] : [],
  );
  return times.length > 0 ? Math.min(...times) : null;
}

// ---------------------------------------------------------------------------
// Refreshes

function sourcesOf(job: EventJob, sources: readonly RefreshedSource[]): RefreshedSource[] | null {
  const names = automationTriggerEvents(job.trigger);
  const found = sources.filter((entry) =>
    entry.source.types.some((type) => names.includes(type.name)),
  );
  const covered = names.every((name) =>
    found.some((entry) => entry.source.types.some((type) => type.name === name)),
  );
  return covered ? found : null;
}

function currentEvents(
  job: EventJob,
  sources: readonly RefreshedSource[],
  step: EventStep,
): AutomationEvent[] {
  const settled = (reading: EventReading) =>
    !reading.deferred && reading.unreadable === undefined && inScope(job, reading.projectId);
  return sources.flatMap(({ source, reading }) =>
    reading.readings.filter(settled).flatMap((item) =>
      item.events.map((event): AutomationEvent => ({
        seq: step.feed.head,
        type: event.type,
        subject: `${source.id}:${item.subject}`,
        projectId: item.projectId,
        ...(item.environmentId ? { environmentId: item.environmentId } : {}),
        facts: { ...item.facts, ...event.facts },
        summary: event.summary.slice(0, AUTOMATION_LIMITS.summaryMaxChars),
        at: iso(step.nowMs),
      })),
    ),
  );
}

/** Whether a condition is about particular things rather than anything of a kind. */
function namesSomething(
  condition: AutomationCondition,
  types: readonly AutomationEventType[],
): boolean {
  return (
    types
      .find((type) => type.name === condition.event)
      ?.fields.some((field) => field.identifies && condition.where?.[field.name]?.length) ?? false
  );
}

/**
 * Takes the starting point: events after the newest saved one count. A
 * one-time automation that names particular things is also checked against
 * how they are now, and fires at once when its condition already holds. A
 * repeating one waits for the next event. Returns null when a source it needs
 * was not read in this refresh, or needs no new starting point.
 */
export function armEventJob(
  job: EventJob,
  refreshed: readonly RefreshedSource[],
  step: EventStep,
): { fire: ScheduleFire | null } | null {
  if (job.state !== "active" || job.watch.finished) return null;
  const sources = sourcesOf(job, refreshed);
  if (!sources || sources.some((entry) => entry.reading.unreadable !== undefined)) return null;
  if (job.watch.armedAt !== null && !sources.some((entry) => entry.baseline)) return null;
  const { feed, nowMs } = step;
  disarm(job);
  job.watch.armedAt = iso(nowMs);
  job.watch.cursor = feed.head;
  newRound(job, nowMs);
  const current = currentEvents(job, sources, step);
  if (!job.trigger.repeat) {
    const items = automationWaitItems(job.trigger, feed.types).filter(
      (item) => item.value !== undefined,
    );
    for (const event of current) {
      if (collectCurrent(job, items, event, feed.types)) {
        return { fire: fireNow(job, "already-true", step) };
      }
    }
  }
  const over = current.find((event) =>
    (job.trigger.until ?? []).some(
      (condition) =>
        namesSomething(condition, feed.types) && automationConditionMatches(condition, event),
    ),
  );
  if (over) {
    job.watch.finished = "until";
    job.watch.lastEvent = over;
    delete job.watch.deadlineAt;
  }
  return { fire: null };
}

/** `collect` over the named items only, against what the whole trigger needs. */
function collectCurrent(
  job: EventJob,
  named: readonly AutomationWaitItem[],
  event: AutomationEvent,
  types: readonly AutomationEventType[],
): boolean {
  if (named.length === 0) return false;
  collect(job, named, event);
  const { wait } = job.trigger;
  const needed =
    wait === "any" ? 1 : wait === "all" ? automationWaitItems(job.trigger, types).length : wait;
  return job.watch.done.length >= needed;
}

/** What stops the automation from being checked right now, if anything. */
export function eventJobProblem(
  job: EventJob,
  refreshed: readonly RefreshedSource[],
  types: readonly AutomationEventType[],
): string | null {
  const names = automationTriggerEvents(job.trigger);
  for (const { source, reading } of refreshed) {
    const conditions = [...job.trigger.on, ...(job.trigger.until ?? [])].filter((condition) =>
      source.types.some((type) => type.name === condition.event),
    );
    if (conditions.length === 0) continue;
    if (reading.unreadable !== undefined) {
      const area = source.types.find((type) => names.includes(type.name))?.areaLabel;
      return `${area ?? "What it watches"}: ${reading.unreadable}`;
    }
    const concerned = reading.readings.filter(
      (item) =>
        inScope(job, item.projectId) &&
        conditions.some((condition) => automationConditionConcerns(condition, item.facts)),
    );
    const failed = concerned.filter((item) => item.unreadable !== undefined);
    // One unreadable thing among many matters only when it was asked for by name.
    const named = conditions.some((condition) => namesSomething(condition, types));
    if (failed.length > 0 && (named || failed.length === concerned.length)) {
      return failed[0]!.unreadable!;
    }
  }
  return null;
}

/** Things it still waits for by name, for the caller to check they exist. */
export function outstandingItems(
  job: EventJob,
  types: readonly AutomationEventType[],
): Array<AutomationWaitItem & { event: string; label: string }> {
  const done = new Set(job.watch.done.map(({ item }) => item));
  return automationWaitItems(job.trigger, types).flatMap((item) =>
    item.value === undefined || done.has(item.key)
      ? []
      : [
          {
            ...item,
            event: job.trigger.on[item.condition]!.event,
            label: describeAutomationItem(item, job.trigger),
          },
        ],
  );
}

/** Records whether it can be checked. Returns whether the record changed. */
export function recordHealth(
  job: EventJob,
  problem: { message: string; failedRead: boolean } | null,
  nowMs: number,
): boolean {
  if (job.state !== "active" || job.watch.finished) return false;
  const health = job.watch.health;
  if (!problem) {
    if (health.state === "ok") return false;
    job.watch.health = { state: "ok" };
    return true;
  }
  const message = problem.message.slice(0, 500);
  if (health.state === "ok") {
    job.watch.health = {
      state: "unreadable",
      message,
      since: iso(nowMs),
      failures: problem.failedRead ? 1 : 0,
      countedAt: iso(nowMs),
    };
  } else {
    const due = nowMs - Date.parse(health.countedAt) >= FAILURE_SPACING_MS;
    const failures = !problem.failedRead ? 0 : due ? health.failures + 1 : health.failures;
    if (health.message === message && health.failures === failures) return false;
    job.watch.health = {
      ...health,
      message,
      failures,
      ...(due ? { countedAt: iso(nowMs) } : {}),
    };
  }
  const limit = job.trigger.limits.failedReads;
  if (limit && job.watch.health.state === "unreadable" && job.watch.health.failures >= limit) {
    stopAtLimit(
      job,
      "source-unreadable",
      `What it watches could not be read ${limit} times in a row. ${message}`,
      nowMs,
    );
  }
  return true;
}
