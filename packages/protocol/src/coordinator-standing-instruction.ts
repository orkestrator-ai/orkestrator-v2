/**
 * A main coordinator's standing instruction: the user's request to keep
 * working through a body of work ("build all the tickets", "get as much done as
 * you can tonight"), saved outside the conversation so that a compaction or a
 * restart cannot lose it, and shown to the user, who can clear it
 * (docs/architecture/coordinator.md, "Standing work").
 *
 * It grants no permission. One record per main conversation; a new one replaces
 * the old. The fields the backend's later wake of an idle coordinator needs are
 * stored here: whether it is active, since when (`savedAt`), and from which
 * user message (`sourceTurnStartedAt`, the start of the turn the user began).
 *
 * Browser-safe.
 */

/** The tool a coordinator saves and finishes it with. */
export const STANDING_INSTRUCTION_TOOL = "standing_instruction";

export const STANDING_INSTRUCTION_LIMITS = {
  /** The user's words. */
  textMaxChars: 2000,
  summaryMaxChars: 200,
  /** An end given in words. */
  endsWhenMaxChars: 300,
  /** How much of the words the per-turn context line carries. */
  contextTextChars: 500,
} as const;

export type StandingInstructionEnder = "user" | "coordinator";

export interface CoordinatorStandingInstruction {
  /** The user's own words. */
  text: string;
  /** One line. */
  summary: string;
  /** The instruction stops counting at this time (ISO). */
  endsAt?: string;
  /** An end in words, for the coordinator to judge. */
  endsWhen?: string;
  /** Since when it stands (ISO). */
  savedAt: string;
  /** `lastTurnStartedAt` of the user turn whose message asked for it. */
  sourceTurnStartedAt: string;
  /** Set when a later user turn changed it. */
  changedAt?: string;
  /** Set once the user cleared it or the coordinator finished it. */
  endedAt?: string;
  endedBy?: StandingInstructionEnder;
}

export type StandingInstructionState = "active" | "expired" | "finished" | "cleared";

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max * 4
    ? value.trim().slice(0, max)
    : undefined;
}

function time(value: unknown): string | undefined {
  return typeof value === "string" && ISO_TIME.test(value) && Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

/**
 * Reads what a store or a peer holds. Anything malformed is no instruction, so
 * a damaged record never reaches a coordinator's prompt.
 */
export function parseStandingInstruction(
  value: unknown,
): CoordinatorStandingInstruction | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const words = text(record.text, STANDING_INSTRUCTION_LIMITS.textMaxChars);
  const summary = text(record.summary, STANDING_INSTRUCTION_LIMITS.summaryMaxChars);
  const savedAt = time(record.savedAt);
  const sourceTurnStartedAt = time(record.sourceTurnStartedAt);
  if (!words || !summary || !savedAt || !sourceTurnStartedAt) return undefined;
  const endsAt = time(record.endsAt);
  const endsWhen = text(record.endsWhen, STANDING_INSTRUCTION_LIMITS.endsWhenMaxChars);
  const changedAt = time(record.changedAt);
  const endedAt = time(record.endedAt);
  const endedBy =
    record.endedBy === "user" || record.endedBy === "coordinator" ? record.endedBy : undefined;
  return {
    text: words,
    summary,
    ...(endsAt ? { endsAt } : {}),
    ...(endsWhen ? { endsWhen } : {}),
    savedAt,
    sourceTurnStartedAt,
    ...(changedAt ? { changedAt } : {}),
    ...(endedAt && endedBy ? { endedAt, endedBy } : {}),
  };
}

export function standingInstructionState(
  instruction: CoordinatorStandingInstruction,
  now: number,
): StandingInstructionState {
  if (instruction.endedAt) return instruction.endedBy === "user" ? "cleared" : "finished";
  if (instruction.endsAt && Date.parse(instruction.endsAt) <= now) return "expired";
  return "active";
}

/** When it stopped counting, for an instruction that is not active. */
export function standingInstructionEndedAt(
  instruction: CoordinatorStandingInstruction,
  now: number,
): string | undefined {
  const state = standingInstructionState(instruction, now);
  if (state === "active") return undefined;
  return state === "expired" ? instruction.endsAt : instruction.endedAt;
}

/** The instruction, only while it counts. What a coordinator is told and a wake reads. */
export function activeStandingInstruction(
  value: unknown,
  now: number,
): CoordinatorStandingInstruction | undefined {
  const instruction = parseStandingInstruction(value);
  return instruction && standingInstructionState(instruction, now) === "active"
    ? instruction
    : undefined;
}

/** What the coordinator's next turn is told about an instruction that stopped counting. */
export interface CoordinatorStandingInstructionEnd {
  by: "user" | "time";
  summary: string;
}

/**
 * The instruction that stopped counting after the turn before this one began
 * and that the coordinator did not end itself: its next turn says so once.
 */
export function standingInstructionEndNotice(
  value: unknown,
  now: number,
  previousTurnStartedAt: string | undefined,
): CoordinatorStandingInstructionEnd | undefined {
  const instruction = parseStandingInstruction(value);
  if (!instruction || !previousTurnStartedAt) return undefined;
  const state = standingInstructionState(instruction, now);
  if (state !== "cleared" && state !== "expired") return undefined;
  const endedAt = standingInstructionEndedAt(instruction, now);
  if (!endedAt || Date.parse(endedAt) <= Date.parse(previousTurnStartedAt)) return undefined;
  return { by: state === "cleared" ? "user" : "time", summary: instruction.summary };
}

/** The refusal a turn the user did not start gets. */
export const STANDING_INSTRUCTION_USER_TURN_REFUSAL =
  "Not saved: a standing instruction can be saved or changed only in a turn the user started with their own message. Mail, status messages and timers cannot. Ask the user, or wait for their message. You may still finish one.";
