/**
 * "Resume at reset": what a native tab knows about the usage limit that stopped
 * its last turn, and when the work may continue. Pure, so the backend that sends
 * and the card that explains it cannot disagree. See
 * docs/architecture/agent-accounts.md ("Resuming at the reset").
 *
 * The record lives on the native agent session. It belongs to one stopped turn:
 * once another request is dispatched it says nothing any more.
 */
import type { AgentAccountPlatform } from "./agent-accounts.js";
import {
  fiveHourWindow,
  generalWeeklyWindow,
  limitConfirmedUsedUp,
  usageLimitReading,
} from "./agent-account-auto-switch.js";
import type { PlanUsageSnapshot } from "./plan-usage.js";

/** A resume this late is not sent by itself: the user is asked again. */
export const USAGE_LIMIT_RESUME_MAX_LATE_MS = 24 * 60 * 60_000;
/** Providers publish a reset a little before it takes effect. */
export const USAGE_LIMIT_RESUME_GRACE_MS = 30_000;

/**
 * - `available`: the reset is known and nothing is set. The user may set it.
 * - `scheduled`: the work continues once the limit resets.
 * - `ask`: it was set but was not sent, and the user decides whether it still should be.
 * - `unavailable`: no resume can be offered; `reason` says why.
 */
export const USAGE_LIMIT_STOP_STATES = ["available", "scheduled", "ask", "unavailable"] as const;
export type UsageLimitStopState = (typeof USAGE_LIMIT_STOP_STATES)[number];

export const USAGE_LIMIT_STOP_REASONS = [
  /** `ask`: the reset passed more than a day before the work could continue. */
  "late",
  /** `ask`: the provider or the environment refused the send; nothing was sent. */
  "not-sent",
  /** The work was already continued as often as is allowed. */
  "resend-limit",
  /** The account's usage could not be read. */
  "usage-unreadable",
  /** The 5-hour and weekly limits have room, so some other limit stopped the turn. */
  "other-limit",
  /** The limit is used up and the provider names no reset. */
  "no-reset-time",
  /** The session signs in by itself, so this machine cannot read its usage. */
  "own-login",
  /** Continuing now would be paid for rather than come out of the plan. */
  "would-pay",
  /** The provider lost track of the send, so it is not repeated. */
  "send-unknown",
] as const;
export type UsageLimitStopReason = (typeof USAGE_LIMIT_STOP_REASONS)[number];

/** Why a resume whose time has come has not gone out yet. */
export const USAGE_LIMIT_RESUME_WAITS = [
  "usage-unreadable",
  "still-limited",
  "environment",
] as const;
export type UsageLimitResumeWait = (typeof USAGE_LIMIT_RESUME_WAITS)[number];

/** What a tab shows about the limit that stopped it. Content-free. */
export interface UsageLimitStopView {
  /** The stopped turn. */
  requestId: string;
  state: UsageLimitStopState;
  /** ISO 8601. Absent when it is not known. */
  resetsAt?: string;
  reason?: UsageLimitStopReason;
  stoppedAt: string;
  /** When the resume was set, by the user or by the setting. */
  setAt?: string;
  /** Set by the automatic setting rather than by a click. */
  automatic?: boolean;
  waitingFor?: UsageLimitResumeWait;
  /**
   * Counts the changes to this record. Cancelling restores the content the record
   * had before, so only this tells a client that holds an answer which is newer.
   */
  revision?: number;
}

export interface UsageLimitStopRecord extends UsageLimitStopView {
  providerSessionId: string;
}

const MAX_ID_LENGTH = 512;

function isId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_ID_LENGTH;
}

function isTime(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && Number.isFinite(Date.parse(value));
}

function oneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return (values as readonly unknown[]).includes(value);
}

/** Stored and peer values are untrusted; an unreadable one reads as absent. */
export function parseUsageLimitStopView(value: unknown): UsageLimitStopView | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  if (!isId(entry.requestId) || !isTime(entry.stoppedAt)) return undefined;
  if (!oneOf(USAGE_LIMIT_STOP_STATES, entry.state)) return undefined;
  // A resume needs a time to happen at, and an offer needs one to name.
  if ((entry.state === "available" || entry.state === "scheduled") && !isTime(entry.resetsAt)) {
    return undefined;
  }
  return {
    requestId: entry.requestId,
    state: entry.state,
    stoppedAt: entry.stoppedAt,
    ...(isTime(entry.resetsAt) ? { resetsAt: entry.resetsAt } : {}),
    ...(oneOf(USAGE_LIMIT_STOP_REASONS, entry.reason) ? { reason: entry.reason } : {}),
    ...(isTime(entry.setAt) ? { setAt: entry.setAt } : {}),
    ...(entry.automatic === true ? { automatic: true } : {}),
    ...(oneOf(USAGE_LIMIT_RESUME_WAITS, entry.waitingFor) ? { waitingFor: entry.waitingFor } : {}),
    ...(Number.isSafeInteger(entry.revision) && (entry.revision as number) > 0
      ? { revision: entry.revision as number }
      : {}),
  };
}

/** The revision a change to `stop` is stored under. */
export function nextUsageLimitStopRevision(stop: UsageLimitStopView | undefined): number {
  return (stop?.revision ?? 0) + 1;
}

/** Of two views of one stopped turn, the one stored last; the first when they are equal. */
export function newerUsageLimitStop<T extends UsageLimitStopView>(first: T, second: T): T {
  return (second.revision ?? 0) > (first.revision ?? 0) ? second : first;
}

/** The parts of a native agent session a stop record is judged against. */
interface StoppedSession {
  providerSessionId: string;
  dispatchedRequestIds?: readonly string[];
  interruptedRequestIds?: readonly string[];
  usageLimitStop?: unknown;
}

/**
 * The session's stop record, only while the stopped turn is still the last thing
 * that happened in this conversation.
 */
export function currentUsageLimitStop(session: StoppedSession): UsageLimitStopRecord | undefined {
  const view = parseUsageLimitStopView(session.usageLimitStop);
  if (!view) return undefined;
  const { providerSessionId } = session.usageLimitStop as Record<string, unknown>;
  if (
    providerSessionId !== session.providerSessionId ||
    session.dispatchedRequestIds?.at(-1) !== view.requestId ||
    session.interruptedRequestIds?.includes(view.requestId)
  ) {
    return undefined;
  }
  return { ...view, providerSessionId: session.providerSessionId };
}

/** The record without a pending resume: what cancelling, or the user's own message, leaves. */
export function withoutPendingResume(record: UsageLimitStopRecord): UsageLimitStopRecord {
  const {
    setAt: _setAt,
    automatic: _automatic,
    waitingFor: _waiting,
    reason: _reason,
    ...rest
  } = record;
  return { ...rest, state: "available" };
}

/** Epoch ms from which lateness counts: the reset, or a later moment the user set it at. */
function resumeBase(record: Pick<UsageLimitStopView, "resetsAt" | "setAt">): number {
  const resetsAt = Date.parse(record.resetsAt ?? "");
  const setAt = Date.parse(record.setAt ?? "");
  return Math.max(Number.isFinite(resetsAt) ? resetsAt : 0, Number.isFinite(setAt) ? setAt : 0);
}

/** Epoch ms at which a scheduled resume is first tried. */
export function usageLimitResumeDueAt(record: Pick<UsageLimitStopView, "resetsAt">): number {
  return Date.parse(record.resetsAt ?? "") + USAGE_LIMIT_RESUME_GRACE_MS;
}

/** Whether a scheduled resume is too late to be sent without asking. */
export function usageLimitResumeIsLate(
  record: Pick<UsageLimitStopView, "resetsAt" | "setAt">,
  now: number,
): boolean {
  return now > resumeBase(record) + USAGE_LIMIT_RESUME_MAX_LATE_MS;
}

/** Whether a stop's reset lies ahead. An unknown reset does not. */
export function usageLimitResetIsAhead(
  record: Pick<UsageLimitStopView, "resetsAt">,
  now: number,
): boolean {
  return Date.parse(record.resetsAt ?? "") > now;
}

/** What one reading of an account says about whether a stopped turn could run now. */
export type UsageLimitRoomReading =
  /** A limit that counts is used up. `resetsAt` (epoch ms) is absent when the provider named none. */
  | { status: "limited"; resetsAt?: number }
  | { status: "room" }
  /** The plan has no room on another limit, and paid usage would cover the turn. */
  | { status: "would-pay" }
  | { status: "unreadable" };

/**
 * Read one snapshot for a resume. Both general limits may be used up, and then
 * the later reset counts, because the turn needs room on both. A reset the
 * provider did not name stays unknown: it is never estimated from the length of
 * the window, unlike for `usageLimitReading`.
 */
export function usageLimitRoomReading(
  platform: AgentAccountPlatform,
  snapshot: PlanUsageSnapshot | undefined,
  now: number,
): UsageLimitRoomReading {
  if (!snapshot || snapshot.status !== "ok" || snapshot.stale === true) {
    return { status: "unreadable" };
  }
  const weekly = generalWeeklyWindow(platform, snapshot.windows);
  const fiveHour = fiveHourWindow(platform, snapshot.windows);
  const usedUp = [weekly, fiveHour].filter(
    (window) =>
      window !== undefined &&
      limitConfirmedUsedUp(usageLimitReading(platform, { ...snapshot, windows: [window] }, now)),
  );
  if (usedUp.length > 0) {
    const resets = usedUp.map((window) => Date.parse(window?.resetsAt ?? ""));
    return resets.every((reset) => Number.isFinite(reset) && reset > now)
      ? { status: "limited", resetsAt: Math.max(...resets) }
      : { status: "limited" };
  }
  const general = [weekly, fiveHour].filter((window) => window !== undefined);
  // A window with no percentage says nothing about room, unless it has started over.
  const readable = general.every(
    (window) =>
      (typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)) ||
      Date.parse(window.resetsAt ?? "") <= now,
  );
  if (general.length === 0 || !readable) return { status: "unreadable" };
  return usageLimitReading(platform, snapshot, now).wouldPay
    ? { status: "would-pay" }
    : { status: "room" };
}

/** What the tab asks the backend to do with a stop. */
export const USAGE_LIMIT_RESUME_ACTIONS = ["schedule", "now", "cancel"] as const;
export type UsageLimitResumeAction = (typeof USAGE_LIMIT_RESUME_ACTIONS)[number];
