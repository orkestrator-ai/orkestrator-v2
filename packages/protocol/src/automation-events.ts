/**
 * Events and event triggers: the shared half of Automations.
 *
 * An event says that something happened to one subject (a session, a pull
 * request, a run). Which events exist, what they can be filtered on and what
 * they mean is data: every event type is one {@link AutomationEventType}
 * published by the backend's catalogue. Nothing in this module, the engine,
 * the screens, the agent tools or the CLI may name a particular event type;
 * `tests/unit/automation-generality.test.ts` fails when one does. See
 * `docs/architecture/automations.md`.
 */

export const AUTOMATION_LIMITS = Object.freeze({
  /** Conditions in one trigger, and in its `until`. */
  maxConditions: 8,
  /** Values one field may be compared with. */
  maxFieldValues: 50,
  fieldValueMaxChars: 300,
  /** Things one "wait for all" or "wait for N" can wait for. */
  maxWaitItems: 50,
  maxDeadlineMinutes: 30 * 24 * 60,
  maxQuietMinutes: 24 * 60,
  /** The most often one automation may be set to fire in an hour. */
  maxFiresPerHour: 100,
  defaultFiresPerHour: 20,
  maxWithoutProgress: 100,
  defaultWithoutProgress: 10,
  maxFailedReads: 100,
  /** Automations that may set each other off in one chain. */
  maxChainDepth: 5,
  /** Events kept; an automation that falls further behind says so. */
  maxSavedEvents: 2_000,
  /** Things one data directory remembers the last state of. */
  maxSubjects: 5_000,
  /** Origins remembered, so an automation is not set off by its own action. */
  maxCauses: 2_000,
  /** Events named in one firing; the rest are only counted. */
  maxEventsPerFire: 20,
  maxNotices: 10,
  /** Subjects whose firings without progress are counted, per automation. */
  maxStreaks: 50,
  tellMessageMaxChars: 4_000,
  summaryMaxChars: 200,
  labelMaxChars: 120,
});

// ---------------------------------------------------------------------------
// The catalogue

export interface AutomationChoice {
  value: string;
  label: string;
  /** A second line, such as the project something belongs to. */
  detail?: string;
}

export interface AutomationEventField {
  name: string;
  label: string;
  description: string;
  /** A closed set of values. */
  choices?: AutomationChoice[];
  /** The backend can list current values (`list_automation_event_choices`). */
  lookup?: true;
  /** The value names one particular thing: "wait for all" waits for each one listed. */
  identifies?: true;
  /** The value is the project it belongs to: a project's own page fills it in. */
  scope?: "project";
}

/** Someone an automation can tell, worked out when it fires. */
export interface AutomationEventTarget {
  role: string;
  label: string;
  description: string;
}

/**
 * What an event says about the work behind it, for the loop limits:
 * `problem` counts as a firing without progress, `progress` clears the count.
 */
export type AutomationEventSignal = "problem" | "progress" | "neutral";

/** One event type, as the catalogue declares it and every surface reads it. */
export interface AutomationEventType {
  /** `<area>.<what-happened>`, stable: stored in every trigger that uses it. */
  name: string;
  area: string;
  areaLabel: string;
  label: string;
  description: string;
  /** What the event is about, as a noun ("pull request"). */
  about: string;
  fields: AutomationEventField[];
  targets: AutomationEventTarget[];
  signal: AutomationEventSignal;
  /** How "already true" is decided, in words. */
  check: string;
  /** Which of its text comes from outside and is marked untrusted, if any. */
  outsideText?: string;
  /** How soon it is noticed, where people might expect it to be immediate. */
  timing?: string;
}

/** One saved event. Content-free: ids, hashes, closed choices and a composed summary. */
export interface AutomationEvent {
  seq: number;
  type: string;
  /** What it happened to, unique within the event's source. */
  subject: string;
  projectId: string;
  environmentId?: string;
  /** Values of the type's declared fields, and ids its source needs to find it again. */
  facts: Record<string, string>;
  /** One line composed by the backend, never outside text. */
  summary: string;
  /** When it was noticed. */
  at: string;
  /** The earliest it can have happened, where its source knows that. */
  occurredAt?: string;
  /** Automations whose actions led to this event, oldest first. */
  chain?: string[];
}

// ---------------------------------------------------------------------------
// Triggers

export interface AutomationCondition {
  event: string;
  /** Field name to accepted values; every named field must match one. */
  where?: Record<string, string[]>;
}

/** Any one event, every one of them, or this many. */
export type AutomationWait = "any" | "all" | number;

export interface AutomationLimitSettings {
  /** Firings an hour before the automation is paused. */
  perHour: number;
  /** Firings in a row about one thing without progress before it is paused. */
  withoutProgress: number;
  /** Failed reads in a row of what it watches before it is paused. Absent: never. */
  failedReads?: number;
  /** Say so when nothing more happens for this long after a firing. */
  quietMinutes?: number;
}

export interface AutomationEventTrigger {
  kind: "event";
  on: AutomationCondition[];
  wait: AutomationWait;
  /** Fire every time, or once. */
  repeat: boolean;
  /** Fire anyway after this long, saying what had not happened. */
  deadlineMinutes?: number;
  /** End the automation when one of these happens. */
  until?: AutomationCondition[];
  limits: AutomationLimitSettings;
  /** Display names of the event types, values and roles above, as of creation. */
  labels: Record<string, string>;
}

/** What callers pass as `on`. A value may be given bare instead of in a list. */
export interface AutomationConditionInput {
  event: string;
  where?: Record<string, string | string[]>;
}

export interface AutomationTriggerInput {
  events: AutomationConditionInput[];
  wait?: AutomationWait;
  repeat?: boolean;
  deadlineMinutes?: number;
  until?: AutomationConditionInput[];
  limits?: Partial<AutomationLimitSettings>;
}

export class AutomationInputError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wholeNumber(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new AutomationInputError(`${field} must be a whole number from 1 to ${max}`);
  }
  return value;
}

const TRIGGER_KEYS = new Set(["events", "wait", "repeat", "deadlineMinutes", "until", "limits"]);
const LIMIT_KEYS = new Set(["perHour", "withoutProgress", "failedReads", "quietMinutes"]);

function onlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, where: string) {
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown !== undefined) {
    throw new AutomationInputError(
      `${where} has no "${unknown}"; it takes ${[...allowed].join(", ")}`,
    );
  }
}

function normalizeConditions(
  raw: unknown,
  field: string,
  types: readonly AutomationEventType[],
): AutomationCondition[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new AutomationInputError(`${field} must list at least one event`);
  }
  if (raw.length > AUTOMATION_LIMITS.maxConditions) {
    throw new AutomationInputError(
      `${field} can list at most ${AUTOMATION_LIMITS.maxConditions} events`,
    );
  }
  return raw.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.event !== "string") {
      throw new AutomationInputError(`Each of ${field} needs an event name`);
    }
    onlyKeys(entry, new Set(["event", "where"]), `An entry of ${field}`);
    const type = types.find((candidate) => candidate.name === entry.event);
    if (!type) {
      throw new AutomationInputError(
        `There is no event "${entry.event.slice(0, 100)}". Events: ${types.map((item) => item.name).join(", ")}`,
      );
    }
    if (entry.where !== undefined && !isRecord(entry.where)) {
      throw new AutomationInputError("where must map field names to values");
    }
    const where: Record<string, string[]> = {};
    for (const [name, given] of Object.entries(entry.where ?? {})) {
      const declared = type.fields.find((candidate) => candidate.name === name);
      if (!declared) {
        throw new AutomationInputError(
          `${type.name} has no field "${name.slice(0, 100)}". Fields: ${type.fields.map((item) => item.name).join(", ")}`,
        );
      }
      const values = Array.isArray(given) ? (given as unknown[]) : [given];
      if (values.length === 0) continue;
      if (values.length > AUTOMATION_LIMITS.maxFieldValues) {
        throw new AutomationInputError(
          `${name} can list at most ${AUTOMATION_LIMITS.maxFieldValues} values`,
        );
      }
      where[name] = [
        ...new Set(
          values.map((value) => {
            if (
              typeof value !== "string" ||
              !value.trim() ||
              value.length > AUTOMATION_LIMITS.fieldValueMaxChars
            ) {
              throw new AutomationInputError(`${name} must be text`);
            }
            const text = value.trim();
            if (declared.choices && !declared.choices.some((choice) => choice.value === text)) {
              throw new AutomationInputError(
                `${name} must be one of ${declared.choices.map((choice) => choice.value).join(", ")}`,
              );
            }
            return text;
          }),
        ),
      ];
    }
    return {
      event: type.name,
      ...(Object.keys(where).length > 0 ? { where } : {}),
    };
  });
}

/**
 * Checks a trigger against the catalogue. The event names and fields come
 * from `types` alone, so a newly declared event type needs nothing here.
 */
export function normalizeAutomationTrigger(
  raw: unknown,
  types: readonly AutomationEventType[],
): AutomationEventTrigger {
  if (!isRecord(raw)) throw new AutomationInputError("on must be an object with events");
  onlyKeys(raw, TRIGGER_KEYS, "on");
  const on = normalizeConditions(raw.events, "on.events", types);
  const wait = raw.wait ?? "any";
  if (wait !== "any" && wait !== "all") {
    wholeNumber(
      wait,
      'wait must be "any", "all" or a count; the count',
      AUTOMATION_LIMITS.maxWaitItems,
    );
  }
  if (raw.repeat !== undefined && typeof raw.repeat !== "boolean") {
    throw new AutomationInputError("repeat must be true or false");
  }
  if (raw.limits !== undefined && !isRecord(raw.limits)) {
    throw new AutomationInputError("limits must be an object");
  }
  const limits = raw.limits ?? {};
  const until = raw.until === undefined ? [] : normalizeConditions(raw.until, "until", types);
  onlyKeys(limits, LIMIT_KEYS, "limits");
  const trigger: AutomationEventTrigger = {
    kind: "event",
    on,
    wait: wait as AutomationWait,
    repeat: raw.repeat ?? false,
    ...(raw.deadlineMinutes !== undefined
      ? {
          deadlineMinutes: wholeNumber(
            raw.deadlineMinutes,
            "deadlineMinutes",
            AUTOMATION_LIMITS.maxDeadlineMinutes,
          ),
        }
      : {}),
    ...(until.length > 0 ? { until } : {}),
    limits: {
      perHour:
        limits.perHour === undefined
          ? AUTOMATION_LIMITS.defaultFiresPerHour
          : wholeNumber(limits.perHour, "limits.perHour", AUTOMATION_LIMITS.maxFiresPerHour),
      withoutProgress:
        limits.withoutProgress === undefined
          ? AUTOMATION_LIMITS.defaultWithoutProgress
          : wholeNumber(
              limits.withoutProgress,
              "limits.withoutProgress",
              AUTOMATION_LIMITS.maxWithoutProgress,
            ),
      ...(limits.failedReads !== undefined
        ? {
            failedReads: wholeNumber(
              limits.failedReads,
              "limits.failedReads",
              AUTOMATION_LIMITS.maxFailedReads,
            ),
          }
        : {}),
      ...(limits.quietMinutes !== undefined
        ? {
            quietMinutes: wholeNumber(
              limits.quietMinutes,
              "limits.quietMinutes",
              AUTOMATION_LIMITS.maxQuietMinutes,
            ),
          }
        : {}),
    },
    labels: typeLabels([...on, ...until], types),
  };
  const items = automationWaitItems(trigger, types);
  if (items.length > AUTOMATION_LIMITS.maxWaitItems) {
    throw new AutomationInputError(
      `One automation can wait for at most ${AUTOMATION_LIMITS.maxWaitItems} things`,
    );
  }
  if (typeof trigger.wait === "number" && namesItems(items) && trigger.wait > items.length) {
    throw new AutomationInputError(
      `wait is ${trigger.wait}, but only ${items.length} things are listed`,
    );
  }
  return trigger;
}

/** The key a role's name is kept under in a trigger's `labels`. */
export const automationRoleLabelKey = (role: string): string => `role:${role}`;

/** Names of the event types, whom they can tell and any closed choices the conditions use. */
function typeLabels(
  conditions: readonly AutomationCondition[],
  types: readonly AutomationEventType[],
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const condition of conditions) {
    const type = types.find((candidate) => candidate.name === condition.event);
    if (!type) continue;
    labels[type.name] = type.label;
    for (const target of type.targets) labels[automationRoleLabelKey(target.role)] = target.label;
    for (const [name, values] of Object.entries(condition.where ?? {})) {
      const field = type.fields.find((candidate) => candidate.name === name);
      for (const value of values) {
        const choice = field?.choices?.find((candidate) => candidate.value === value);
        if (choice) labels[value] = choice.label;
      }
    }
  }
  return labels;
}

// ---------------------------------------------------------------------------
// Matching

/** One thing a trigger waits for. */
export interface AutomationWaitItem {
  /** `<condition index>` or `<condition index>:<value>`. */
  key: string;
  condition: number;
  field?: string;
  value?: string;
}

/**
 * What "all" and "N of them" count: each listed value of the first field that
 * names a particular thing, or the condition itself when none is listed.
 */
export function automationWaitItems(
  trigger: Pick<AutomationEventTrigger, "on">,
  types: readonly AutomationEventType[],
): AutomationWaitItem[] {
  return trigger.on.flatMap((condition, index): AutomationWaitItem[] => {
    const type = types.find((candidate) => candidate.name === condition.event);
    const field = type?.fields.find(
      (candidate) => candidate.identifies && condition.where?.[candidate.name]?.length,
    );
    if (!field) return [{ key: String(index), condition: index }];
    return condition.where![field.name]!.map((value) => ({
      key: `${index}:${value}`,
      condition: index,
      field: field.name,
      value,
    }));
  });
}

/** Whether any item names a particular thing, so a count means distinct things. */
export function namesItems(items: readonly AutomationWaitItem[]): boolean {
  return items.some((item) => item.value !== undefined);
}

export function automationConditionMatches(
  condition: AutomationCondition,
  event: Pick<AutomationEvent, "type" | "facts">,
): boolean {
  if (condition.event !== event.type) return false;
  return Object.entries(condition.where ?? {}).every(([field, values]) => {
    const fact = event.facts[field];
    return fact !== undefined && values.includes(fact);
  });
}

/** Whether `condition` could be about something with these facts, whatever its state. */
export function automationConditionConcerns(
  condition: AutomationCondition,
  facts: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(condition.where ?? {}).every(([field, values]) => {
    const fact = facts[field];
    return fact === undefined || values.includes(fact);
  });
}

export function automationTriggerEvents(trigger: AutomationEventTrigger): string[] {
  return [
    ...new Set([...trigger.on, ...(trigger.until ?? [])].map((condition) => condition.event)),
  ];
}

// ---------------------------------------------------------------------------
// Words

const minutesText = (minutes: number): string =>
  minutes % 1_440 === 0
    ? `${minutes / 1_440}d`
    : minutes % 60 === 0
      ? `${minutes / 60}h`
      : `${minutes}m`;

export function describeAutomationCondition(
  condition: AutomationCondition,
  labels: Readonly<Record<string, string>>,
): string {
  const name = labels[condition.event] ?? condition.event;
  const filters = Object.values(condition.where ?? {}).map((values) => {
    const shown = values.slice(0, 3).map((value) => labels[value] ?? value);
    const rest = values.length - shown.length;
    return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(" or ");
  });
  return filters.length > 0 ? `${name} (${filters.join("; ")})` : name;
}

/** Plain-language description of an event trigger, for lists and tool results. */
export function describeAutomationTrigger(trigger: AutomationEventTrigger): string {
  const conditions = trigger.on.map((item) => describeAutomationCondition(item, trigger.labels));
  const what =
    trigger.wait === "any"
      ? conditions.join(" or ")
      : trigger.wait === "all"
        ? `all of: ${conditions.join(", ")}`
        : `${trigger.wait} of: ${conditions.join(", ")}`;
  return [
    `${trigger.repeat ? "whenever" : "when"} ${what}`,
    ...(trigger.deadlineMinutes ? [`or after ${minutesText(trigger.deadlineMinutes)}`] : []),
    ...(trigger.until
      ? [
          `until ${trigger.until.map((item) => describeAutomationCondition(item, trigger.labels)).join(" or ")}`,
        ]
      : []),
  ].join(", ");
}

/** An item still being waited for, in words. */
export function describeAutomationItem(
  item: AutomationWaitItem,
  trigger: AutomationEventTrigger,
): string {
  const condition = trigger.on[item.condition];
  if (!condition) return item.value ?? item.key;
  if (item.value === undefined) return describeAutomationCondition(condition, trigger.labels);
  return `${trigger.labels[condition.event] ?? condition.event}: ${trigger.labels[item.value] ?? item.value}`;
}

// ---------------------------------------------------------------------------
// State kept on the automation's own record

export type AutomationHealth =
  | { state: "ok" }
  | {
      state: "unreadable";
      /** What could not be checked and why, without outside text. */
      message: string;
      since: string;
      /** Failed reads in a row; 0 when it was read but what it waits for is gone. */
      failures: number;
      /** When `failures` last went up. */
      countedAt: string;
    };

export type AutomationNoticeKind = "result" | "paused" | "quiet" | "missed";

/** Something an automation has to say to a person or to its owner. */
export interface AutomationNotice {
  id: string;
  at: string;
  kind: AutomationNoticeKind;
  title: string;
  body: string;
  /** `owner`: still to be mailed to the agent that made it. `alerts`: in the alerts pane. */
  channel: "owner" | "alerts";
  /** Where the event happened, when that is somewhere a person can open. */
  environmentId?: string;
  projectId?: string;
}

/** Progress of an event automation. Written with its firings, in one row. */
export interface AutomationWatchState {
  /** Null until the backend that fires has taken its starting point. */
  armedAt: string | null;
  /** The last saved event this automation has considered. */
  cursor: number;
  /** Events up to `cursor` that happened after the deadline: the next round's. */
  later?: number[];
  /**
   * Present until everything asked about at the starting point has been read.
   * `seq` is the newest event saved then, `unread` the sources not read yet.
   */
  start?: { seq: number; unread: string[] };
  /**
   * By source, the newest event found by its first successful read after the
   * starting point. Whether those came before or after it is not known.
   */
  skip?: Record<string, number>;
  /** What has happened of what it waits for. */
  done: Array<{ item: string; event: AutomationEvent }>;
  deadlineAt?: string;
  /** Set when a one-time automation fired, or `until` happened. */
  finished?: "fired" | "until";
  /** Firings in a row without progress, by subject. */
  streaks: Record<string, number>;
  /** Times of firings in the last hour. */
  recent: string[];
  health: AutomationHealth;
  quiet?: { subject: string; summary: string; since: string; until: string };
  notices: AutomationNotice[];
  /** The newest event it fired for, so a manual run has something to act on. */
  lastEvent?: AutomationEvent;
}

/** What one firing was about. */
export interface AutomationFireCause {
  reason: "event" | "already-true" | "deadline" | "manual";
  events: AutomationEvent[];
  /** All the events, when more happened than are listed. */
  total: number;
  /** What had not happened when time ran out. */
  outstanding?: string[];
  /** What could not be read when time ran out, so it may have happened. */
  unchecked?: string[];
  /** Automations behind this firing, oldest first, this one last. */
  chain: string[];
}

export function newAutomationWatchState(): AutomationWatchState {
  return {
    armedAt: null,
    cursor: 0,
    done: [],
    streaks: {},
    recent: [],
    health: { state: "ok" },
    notices: [],
  };
}
