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
  /** When reading everything behind these event types was last tried. */
  sweptAt(types: readonly string[]): number | null;
  /** What of an event type could not be read since then: `all` of it, or these things. */
  unread(type: string, sinceMs: number): "all" | readonly EventReading[];
  /** Whether the thing `subject` names was read since then. */
  readSince(subject: string, sinceMs: number): boolean;
  changedSince(subject: string, since: string): boolean;
  /** The automations that led to something about `reading`, oldest first. */
  chainOf(reading: Pick<EventReading, "environmentId">, causes: readonly string[]): string[];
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

/** How many things have to be counted before it fires. */
function neededCount(job: EventJob, items: readonly AutomationWaitItem[]): number {
  const { wait } = job.trigger;
  return wait === "any" ? 1 : wait === "all" ? items.length : wait;
}

function matchingItems(
  job: EventJob,
  items: readonly AutomationWaitItem[],
  event: AutomationEvent,
): AutomationWaitItem[] {
  return items.filter((item) => {
    const condition = job.trigger.on[item.condition];
    if (!condition || !automationConditionMatches(condition, event)) return false;
    return item.field === undefined || event.facts[item.field] === item.value;
  });
}

/**
 * Gives `event` one free item it matches, moving events already counted to
 * another item they match when that makes room. This is what lets "2 of
 * these" mean two things that happened, however much the conditions overlap.
 */
function placeEvent(
  job: EventJob,
  items: readonly AutomationWaitItem[],
  event: AutomationEvent,
  tried = new Set<string>(),
): boolean {
  for (const { key } of matchingItems(job, items, event)) {
    if (tried.has(key)) continue;
    tried.add(key);
    const held = job.watch.done.find((done) => done.item === key);
    if (held && !placeEvent(job, items, held.event, tried)) continue;
    if (held) held.event = event;
    else job.watch.done.push({ item: key, event });
    return true;
  }
  return false;
}

/** Counts `event`; true when everything the trigger waits for has happened. */
function collect(
  job: EventJob,
  items: readonly AutomationWaitItem[],
  event: AutomationEvent,
  occurrence = String(event.seq),
): boolean {
  const matched = matchingItems(job, items, event);
  if (matched.length === 0) return false;
  const { done } = job.watch;
  if (typeof job.trigger.wait !== "number") {
    for (const { key } of matched) {
      if (!done.some((entry) => entry.item === key)) done.push({ item: key, event });
    }
  } else if (namesItems(items)) {
    placeEvent(job, items, event);
  } else if (!done.some((entry) => entry.item === `#${occurrence}`)) {
    done.push({ item: `#${occurrence}`, event });
  }
  return done.length >= neededCount(job, items);
}

const LISTED = 5;

/** What had not happened by `deadline`, and what nobody could look at then. */
function missingAt(
  job: EventJob,
  items: readonly AutomationWaitItem[],
  deadline: number,
  feed: EventFeed,
): { outstanding: string[]; unchecked: string[] } {
  const done = new Set(job.watch.done.map(({ item }) => item));
  const missing = items
    .filter((item) => !done.has(item.key))
    .map((item) => ({
      text: describeAutomationItem(item, job.trigger),
      unread: itemUnread(job, item, deadline, feed),
    }));
  if (typeof job.trigger.wait !== "number") {
    return {
      outstanding: missing.filter((item) => !item.unread).map((item) => item.text),
      unchecked: missing.filter((item) => item.unread).map((item) => item.text),
    };
  }
  const names = missing.slice(0, LISTED).map((item) => item.text);
  const more = missing.length - names.length;
  const line = `${job.trigger.wait - job.watch.done.length} more of: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
  return missing.some((item) => item.unread)
    ? { outstanding: [], unchecked: [line] }
    : { outstanding: [line], unchecked: [] };
}

function itemUnread(
  job: EventJob,
  item: AutomationWaitItem,
  sinceMs: number,
  feed: EventFeed,
): boolean {
  const condition = job.trigger.on[item.condition]!;
  const unread = feed.unread(condition.event, sinceMs);
  if (unread === "all") return true;
  return unread.some((reading) => {
    const value = item.field && reading.facts[item.field];
    return (
      inScope(job, reading.projectId) &&
      automationConditionConcerns(condition, reading.facts) &&
      (value === undefined || value === item.value)
    );
  });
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
  missing: { outstanding: string[]; unchecked: string[] } = { outstanding: [], unchecked: [] },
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
      ...(missing.outstanding.length > 0 ? { outstanding: missing.outstanding } : {}),
      ...(missing.unchecked.length > 0 ? { unchecked: missing.unchecked } : {}),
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

const sourceOf = (subject: string) => subject.slice(0, subject.indexOf(":"));

/** Whether `event` came from a source whose own starting point was still to come. */
function beforeStart(job: EventJob, event: AutomationEvent): boolean {
  const source = sourceOf(event.subject);
  return (
    (job.watch.start?.unread.includes(source) ?? false) ||
    event.seq <= (job.watch.skip?.[source] ?? 0)
  );
}

/** The deadline, once it has passed. */
function passedDeadline(job: EventJob, nowMs: number): number | null {
  const deadline = job.watch.deadlineAt ? Date.parse(job.watch.deadlineAt) : null;
  return deadline !== null && deadline <= nowMs ? deadline : null;
}

/** Known to have happened after `deadline`. One of unknown time counts as in time. */
const isLate = (event: AutomationEvent, deadline: number | null) =>
  deadline !== null && event.occurredAt !== undefined && Date.parse(event.occurredAt) > deadline;

/**
 * Reads on from the cursor and starts at most one firing. The cursor stops
 * at the event that fired, so the events after it are considered once that
 * firing is over; a burst is worked through rather than merged or dropped.
 * What happened after a deadline is set aside until the deadline has fired.
 */
export function advanceEventJob(job: EventJob, step: EventStep): EventAdvance {
  const { feed } = step;
  if (job.state !== "active" || job.watch.armedAt === null || job.watch.finished) {
    return { fire: null, change: "none" };
  }
  const later = new Set(job.watch.later);
  const before = JSON.stringify([...later]);
  const setAside =
    later.size > 0
      ? feed.since(Math.min(...later) - 1).events.filter((event) => later.has(event.seq))
      : [];
  // One that is no longer saved cannot be looked at any more.
  const lost = later.size - setAside.length;
  if (lost > 0) {
    later.clear();
    for (const event of setAside) later.add(event.seq);
  }
  const advance = readOn(job, step, setAside, later, lost);
  if (later.size > 0) job.watch.later = [...later];
  else delete job.watch.later;
  return advance.change === "none" && JSON.stringify([...later]) !== before
    ? { ...advance, change: "cursor" }
    : advance;
}

function readOn(
  job: EventJob,
  step: EventStep,
  setAside: readonly AutomationEvent[],
  later: Set<number>,
  lost: number,
): EventAdvance {
  const { feed, nowMs } = step;
  const items = automationWaitItems(job.trigger, feed.types);
  const { events, missed } = feed.since(job.watch.cursor);
  let changed = false;
  if (missed + lost > 0) {
    pushNotice(
      job,
      {
        kind: "missed",
        title: `“${job.name}” missed some events`,
        body: `${missed + lost} saved events were removed before this automation could look at them, because more happened than can be kept. Check by hand whether any of them mattered.`,
      },
      nowMs,
    );
    job.watch.cursor += missed;
    changed = true;
  }
  const deadline = passedDeadline(job, nowMs);
  const before = job.watch.cursor;
  for (const event of [...setAside, ...events]) {
    job.watch.cursor = Math.max(job.watch.cursor, event.seq);
    later.delete(event.seq);
    if (!inScope(job, event.projectId) || beforeStart(job, event)) continue;
    if (isLate(event, deadline)) {
      later.add(event.seq);
      continue;
    }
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
  // Only once it was really looked at: silence is not the same as not knowing.
  if (
    quiet &&
    Date.parse(quiet.until) <= nowMs &&
    feed.readSince(quiet.subject, Date.parse(quiet.until))
  ) {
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
  // Only after a sweep from past the deadline: what happened while the backend
  // was stopped is found first, and counts as having happened. One that failed
  // does too: the deadline is kept, and what could not be read is named as such.
  if (deadline !== null && swept >= deadline) {
    const missing = missingAt(job, items, deadline, feed);
    return { fire: fireNow(job, "deadline", step, missing), change: "job" };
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
      item.events
        .filter((event) => !event.kept)
        .map((event): AutomationEvent => {
          const chain = step.feed.chainOf(item, event.causes ?? []);
          return {
            seq: step.feed.head,
            type: event.type,
            subject: `${source.id}:${item.subject}`,
            projectId: item.projectId,
            ...(item.environmentId ? { environmentId: item.environmentId } : {}),
            facts: { ...item.facts, ...event.facts },
            summary: event.summary.slice(0, AUTOMATION_LIMITS.summaryMaxChars),
            at: iso(step.nowMs),
            ...(event.occurredAt ? { occurredAt: event.occurredAt } : {}),
            ...(chain.length > 0 ? { chain } : {}),
          };
        }),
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

/** Whether how `reading` is now could still answer one of `conditions`, but is not known yet. */
function isOpen(
  job: EventJob,
  reading: EventReading,
  conditions: readonly AutomationCondition[],
): boolean {
  if (!inScope(job, reading.projectId)) return false;
  const unsettled = reading.deferred || reading.unreadable !== undefined;
  return conditions.some(
    (condition) =>
      (unsettled ||
        reading.events.some((event) => event.kept === true && event.type === condition.event)) &&
      automationConditionConcerns(condition, reading.facts),
  );
}

/**
 * Takes the starting point: events after the newest saved one count, and a
 * deadline runs from here. A one-time automation is also held against how
 * things are now, and fires at once when that is enough; a repeating one waits
 * for the next event.
 *
 * What could not be read at the starting point is asked again at every later
 * refresh until it could. Until then the automation goes on with the rest, so
 * nothing the readable sources publish is lost. A source read late gets its
 * own starting point: whether what it finds first is old or new is not known.
 *
 * `busy` says that a firing is running, which keeps the automation's place.
 * Returns null when nothing changed.
 */
export function armEventJob(
  job: EventJob,
  refreshed: readonly RefreshedSource[],
  step: EventStep,
  busy = false,
): { fire: ScheduleFire | null } | null {
  if (job.state !== "active" || job.watch.finished) return null;
  const sources = sourcesOf(job, refreshed);
  if (!sources) return null;
  const { feed, nowMs } = step;
  const readable = sources.filter((entry) => entry.reading.unreadable === undefined);
  const unread = sources
    .filter((entry) => !readable.includes(entry))
    .map(({ source }) => source.id);
  const expected = job.watch.start?.unread ?? [];
  const before = JSON.stringify(job.watch);
  if (
    job.watch.armedAt === null ||
    readable.some((entry) => entry.baseline && !expected.includes(entry.source.id))
  ) {
    if (busy) return null;
    disarm(job);
    job.watch.armedAt = iso(nowMs);
    job.watch.cursor = feed.head;
    job.watch.start = { seq: feed.head, unread };
    newRound(job, nowMs);
  } else if (!job.watch.start) {
    return null;
  } else {
    for (const id of expected) {
      if (!unread.includes(id)) job.watch.skip = { ...job.watch.skip, [id]: feed.head };
    }
    job.watch.start.unread = expected.filter((id) => unread.includes(id));
  }
  const fire = checkNow(job, readable, step);
  if (job.watch.finished || isStartKnown(job, readable, feed.types)) delete job.watch.start;
  if (!fire && JSON.stringify(job.watch) === before && job.state === "active") return null;
  return { fire };
}

/** Whether everything the starting point asked about has been read by now. */
function isStartKnown(
  job: EventJob,
  readable: readonly RefreshedSource[],
  types: readonly AutomationEventType[],
): boolean {
  if (job.watch.start?.unread.length) return false;
  const conditions = conditionsNow(job, types);
  return !readable.some(({ source, reading }) => {
    const own = conditions.filter((condition) =>
      source.types.some((type) => type.name === condition.event),
    );
    return reading.readings.some((item) => isOpen(job, item, own));
  });
}

/** The conditions that are held against how things are now, not only against events. */
function conditionsNow(
  job: EventJob,
  types: readonly AutomationEventType[],
): AutomationCondition[] {
  return [
    ...(job.trigger.repeat ? [] : job.trigger.on),
    ...(job.trigger.until ?? []).filter((condition) => namesSomething(condition, types)),
  ];
}

/** Counts what is already so, except what was published since and is counted as an event. */
function checkNow(
  job: EventJob,
  sources: readonly RefreshedSource[],
  step: EventStep,
): ScheduleFire | null {
  const { feed, nowMs } = step;
  const same = (left: AutomationEvent, right: AutomationEvent) =>
    left.type === right.type && left.subject === right.subject;
  const published = feed
    .since(job.watch.start?.seq ?? feed.head)
    .events.filter((event) => !beforeStart(job, event));
  const deadline = passedDeadline(job, nowMs);
  const current = currentEvents(job, sources, step).filter(
    (event) => !published.some((item) => same(item, event)) && !isLate(event, deadline),
  );
  if (!job.trigger.repeat) {
    const items = automationWaitItems(job.trigger, feed.types);
    for (const event of current) {
      if (event.chain?.includes(job.id)) continue;
      if (job.watch.done.some((done) => same(done.event, event))) continue;
      if (collect(job, items, event, `${event.type}:${event.subject}`)) {
        return fireNow(job, "already-true", step);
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
  return null;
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
