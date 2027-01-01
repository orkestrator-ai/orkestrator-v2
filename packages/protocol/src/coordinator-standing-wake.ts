/**
 * What the backend remembers about waking an idle main coordinator whose
 * standing instruction is active (docs/architecture/coordinator.md, "Waking an
 * idle coordinator"). It sits beside the instruction on the conversation, so
 * the count and the delays carry on after a restart.
 *
 * It belongs to one instruction by id: after a new save, every reader sees no
 * record, which is how a changed instruction starts the count again.
 *
 * Browser-safe.
 */
import type { AgentMailMessageSummary } from "./agent-mail.js";
import type { CoordinatorConversation } from "./coordinator.js";
import {
  activeStandingInstruction,
  type CoordinatorStandingInstruction,
} from "./coordinator-standing-instruction.js";

/** How much the coordinator may say about what the user must decide. */
export const STANDING_NEEDS_USER_MAX_CHARS = 500;

/**
 * Why no further wake is sent: wakes in a row started no new work, or the
 * limit on unattended wakes (Settings, Agent Messaging) was reached.
 */
export const STANDING_WAKE_STOP_REASONS = ["no-new-work", "wake-budget"] as const;
export type StandingWakeStopReason = (typeof STANDING_WAKE_STOP_REASONS)[number];

export interface CoordinatorStandingWake {
  /** {@link CoordinatorStandingInstruction.id} this is about. */
  instructionId: string;
  /** Wakes in a row that started no new work. */
  attempts: number;
  /** The newest turn ended and nothing is due to wake it, since when. */
  idle?: { turn: string; since: string };
  lastWake?: {
    at: string;
    /** The turn that was the newest when it was sent. */
    turn: string;
    requestId: string;
    /** Its turn could not run or never started, so it was taken off the count. */
    uncounted?: true;
    /** It was uncounted because its mail was not delivered: the next one is spaced out. */
    undelivered?: true;
    /**
     * The account read as having room when it was sent, and has not read as full
     * or signed out since. If its turn still could not run, "has room" is no
     * reason to try again at once.
     */
    hadRoom?: true;
    /** Some open work was in doubt then, so its return to "running" is not new work. */
    doubtful?: true;
  };
  /** Wakes in a row whose turn could not run, which spaces the next one. */
  blocked?: number;
  /** No more wakes until something changes. */
  stopped?: { at: string; reason: StandingWakeStopReason; wakes: number };
  /** The coordinator said that everything left needs the user, in this turn. */
  needsUser?: { turn: string; at: string; text: string };
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function time(value: unknown): string | undefined {
  return typeof value === "string" && ISO_TIME.test(value) && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

function count(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 1_000
    ? (value as number)
    : undefined;
}

/**
 * Reads what a store or a peer holds for this instruction. A part that cannot
 * be read is dropped on its own: the worst outcome is one more wake or a later
 * one. A record without a readable count is no record.
 */
export function parseStandingWake(
  value: unknown,
  instructionId: string,
): CoordinatorStandingWake | undefined {
  const source = record(value);
  const attempts = count(source?.attempts);
  if (!source || source.instructionId !== instructionId || attempts === undefined) return undefined;
  const idle = record(source.idle);
  const idleTurn = time(idle?.turn);
  const since = time(idle?.since);
  const last = record(source.lastWake);
  const lastAt = time(last?.at);
  const lastTurn = time(last?.turn);
  const stopped = record(source.stopped);
  const stoppedAt = time(stopped?.at);
  const reason = STANDING_WAKE_STOP_REASONS.find((item) => item === stopped?.reason);
  const needs = record(source.needsUser);
  const needsTurn = time(needs?.turn);
  const needsAt = time(needs?.at);
  const words = typeof needs?.text === "string" ? needs.text.trim() : "";
  const blocked = count(source.blocked);
  return {
    instructionId,
    attempts,
    ...(idleTurn && since ? { idle: { turn: idleTurn, since } } : {}),
    ...(lastAt && lastTurn && typeof last?.requestId === "string"
      ? {
          lastWake: {
            at: lastAt,
            turn: lastTurn,
            requestId: last.requestId.slice(0, 256),
            ...(last.uncounted === true ? { uncounted: true as const } : {}),
            ...(last.undelivered === true ? { undelivered: true as const } : {}),
            ...(last.hadRoom === true ? { hadRoom: true as const } : {}),
            ...(last.doubtful === true ? { doubtful: true as const } : {}),
          },
        }
      : {}),
    ...(blocked ? { blocked } : {}),
    ...(stoppedAt && reason
      ? { stopped: { at: stoppedAt, reason, wakes: count(stopped?.wakes) ?? attempts } }
      : {}),
    ...(needsTurn && needsAt && words
      ? {
          needsUser: {
            turn: needsTurn,
            at: needsAt,
            text: words.slice(0, STANDING_NEEDS_USER_MAX_CHARS),
          },
        }
      : {}),
  };
}

type WakeFields = Pick<
  CoordinatorConversation,
  | "standingInstruction"
  | "standingWake"
  | "lastTurnStartedAt"
  | "lastUserTurnStartedAt"
  | "statusTurn"
>;

/**
 * The newest turn that counts here. A status question from Orkestrator may only
 * read and reply, so it changes nothing and the turn before it still stands.
 */
export function standingWakeTurn(
  conversation: Pick<CoordinatorConversation, "lastTurnStartedAt" | "statusTurn">,
): string | undefined {
  return conversation.statusTurn
    ? conversation.statusTurn.previousTurnStartedAt
    : conversation.lastTurnStartedAt;
}

const STANDING_WAKE_REQUEST_PREFIX = "standing-wake-";

/** The request id of one wake's mail, which also ties that mail to the stored record. */
export function standingWakeRequestId(unique: string): string {
  return `${STANDING_WAKE_REQUEST_PREFIX}${unique}`;
}

type WakeMail = Pick<
  AgentMailMessageSummary,
  "from" | "requestId" | "placementReason" | "userReleasedAt"
>;

/** Whether this mail is a standing wake. Only the backend sends as `system`. */
export function isStandingWakeMail(mail: Pick<WakeMail, "from" | "requestId">): boolean {
  return mail.from.kind === "system" && mail.requestId.startsWith(STANDING_WAKE_REQUEST_PREFIX);
}

/**
 * Why a wake still waits after a dispatch of its own. That attempt may have
 * recorded a turn on the conversation, so a newer turn says nothing then.
 */
const ATTEMPTED_REASONS: ReadonlySet<string | undefined> = new Set([
  "retrying",
  "verifying",
  "parked",
]);

/**
 * Whether a wake still waiting for delivery must not start a turn any more: its
 * instruction ended or was replaced, the count started again, the user wrote,
 * or another turn ran since it was sent. Mail can wait for an hour (the hourly
 * limit), and the user's words in it must not outlive what they said since.
 */
export function standingWakeMailObsolete(
  conversation: WakeFields,
  mail: WakeMail,
  now: number,
): boolean {
  const instruction = activeStandingInstruction(conversation.standingInstruction, now);
  const last =
    instruction && parseStandingWake(conversation.standingWake, instruction.id)?.lastWake;
  if (!last || last.requestId !== mail.requestId) return true;
  if (Date.parse(conversation.lastUserTurnStartedAt ?? "") > Date.parse(last.at)) return true;
  return (
    !mail.userReleasedAt &&
    !ATTEMPTED_REASONS.has(mail.placementReason) &&
    standingWakeTurn(conversation) !== last.turn
  );
}

/** What the user is shown about an active instruction nobody is working on. */
export type StandingWakeNotice =
  | { kind: "stopped"; at: string; reason: StandingWakeStopReason; wakes: number }
  | { kind: "needs-user"; at: string; text: string };

/**
 * The notice an active instruction has now, or undefined. A message from the
 * user after the stop ends it at once, before the backend next looks.
 */
export function standingWakeNotice(
  conversation: WakeFields,
  now: number,
): { instruction: CoordinatorStandingInstruction; notice: StandingWakeNotice } | undefined {
  const instruction = activeStandingInstruction(conversation.standingInstruction, now);
  const wake = instruction && parseStandingWake(conversation.standingWake, instruction.id);
  if (!instruction || !wake) return undefined;
  if (wake.needsUser && wake.needsUser.turn === standingWakeTurn(conversation)) {
    const { at, text } = wake.needsUser;
    return { instruction, notice: { kind: "needs-user", at, text } };
  }
  const { stopped } = wake;
  if (!stopped) return undefined;
  const prompted = Date.parse(conversation.lastUserTurnStartedAt ?? "");
  if (prompted > Date.parse(stopped.at)) return undefined;
  return { instruction, notice: { kind: "stopped", ...stopped } };
}

/** Why the coordinator stopped, as a sentence for the user. */
export function standingWakeStopText(reason: StandingWakeStopReason, wakes: number): string {
  return reason === "no-new-work"
    ? `It was woken ${wakes} ${wakes === 1 ? "time" : "times"} and started no new work.`
    : "It reached the limit on automatic wakes without a message from you.";
}
