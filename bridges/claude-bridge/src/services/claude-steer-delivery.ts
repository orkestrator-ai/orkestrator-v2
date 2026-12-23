import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { NativeAgentSteerReading } from "@orkestrator/protocol/native-agent";
import type { ClaudeSteerJournalEntry, SessionState } from "../types/index.js";
import {
  forgetSteerSteps,
  startSteerBackgrounding,
  stopSteerBackgrounding,
} from "./claude-steer-background.js";
import { rolloutPath } from "./earlier-history.js";
import { eventEmitter } from "./event-emitter.js";
import { sdkSessionIdFromBridgeId, sessions } from "./session-manager-core.js";
import type { ClaudeRuntime } from "./session-manager-runtime.js";
import type { TurnState } from "./session-manager-prompt-turn.js";
import {
  MAX_STEER_JOURNAL_ENTRIES,
  readSessionPreferences,
  updateSessionPreferences,
} from "./session-preferences.js";
import { markTranscriptChanged } from "./transcript-revision.js";

// What became of a steer after the CLI took it.
//
// A steer is sent with `priority: "next"`: the CLI holds it until the current
// step ends and writes it into the next model request, or runs it as a turn of
// its own when there is no next request (`test-fixtures/claude-steer-priority.json`
// is the recording). Until then it is `waiting`, and it is no part of the
// conversation, so its transcript row is written when it is read. The live
// transcript then has the order a reload of the rollout gives.
//
// Evidence, in the order it is trusted: the CLI's `command_lifecycle` frame,
// a result that names the steer, and once the process is gone the rollout,
// which holds the steer exactly when the conversation does. Absence from the
// rollout proves nothing unless this bridge saw the process end and every
// record since is whole: after a bridge restart an old CLI may still be
// finishing, so that stays `unknown`.

/** The most of one turn's rollout searched for a steer. */
const MAX_ROLLOUT_SEARCH_BYTES = 64 * 1024 * 1024;

export function rememberSteer(session: SessionState, entry: ClaudeSteerJournalEntry): void {
  const journal = session.steerJournal ?? new Map<string, ClaudeSteerJournalEntry>();
  journal.delete(entry.requestId);
  journal.set(entry.requestId, entry);
  while (journal.size > MAX_STEER_JOURNAL_ENTRIES) {
    const oldest = journal.keys().next().value;
    if (oldest === undefined) break;
    journal.delete(oldest);
  }
  session.steerJournal = journal;
}

export function durableClaudeSessionId(session: SessionState): string | null {
  return session.sdkSessionId ?? sdkSessionIdFromBridgeId(session.id);
}

export async function persistSteerJournal(session: SessionState): Promise<boolean> {
  const sdkSessionId = durableClaudeSessionId(session);
  if (!sdkSessionId || !session.steerJournal) return false;
  try {
    await updateSessionPreferences(sdkSessionId, {
      steerJournal: Array.from(session.steerJournal.values()),
    });
    return true;
  } catch {
    return false;
  }
}

function appendSteerUserMessage(session: SessionState, text: string, requestId: string): void {
  const id = `steer:${requestId}`;
  if (session.messages.some((message) => message.id === id)) return;
  session.splitAssistantAfterSteer?.();
  const message = {
    id,
    role: "user" as const,
    content: text,
    parts: [{ type: "text" as const, content: text }],
    createdAt: new Date().toISOString(),
  };
  session.messages.push(message);
  markTranscriptChanged(session);
  session.lastActivity = new Date();
  eventEmitter.emit({ type: "message.updated", sessionId: session.id, data: { message } });
}

/** Where the rollout ends now; a steer handed over next is recorded past it. */
export async function currentRolloutOffset(session: SessionState): Promise<number | undefined> {
  const sdkSessionId = durableClaudeSessionId(session);
  const path = sdkSessionId ? await rolloutPath(sdkSessionId) : undefined;
  if (!path) return undefined;
  try {
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

/**
 * The uuid the CLI knows a steer by. It is the request id, except for one
 * offered again after it was withdrawn: the CLI silently drops a uuid it has
 * already cancelled.
 */
export function steerInputUuid(
  entry: Pick<ClaudeSteerJournalEntry, "requestId" | "inputUuid">,
): string {
  return entry.inputUuid ?? entry.requestId;
}

/** A steer as the CLI is given it. */
export function steerInputMessage(
  session: SessionState,
  uuid: string,
  text: string,
  relayed: boolean,
): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
    priority: "next",
    uuid: uuid as SDKUserMessage["uuid"],
    session_id: session.sdkSessionId,
    ...(relayed ? { isSynthetic: true } : {}),
  };
}

/** A steer already settled when its sender is answered must not read as delivered. */
export function outcomeOfReading(
  reading: ClaudeSteerJournalEntry["reading"],
): "applied" | "idle" | "unknown" {
  return reading === "unread" ? "idle" : reading === "unknown" ? "unknown" : "applied";
}

/**
 * The CLI is about to be handed this steer. Recorded before the write, because
 * the frame that says it was read can arrive before the caller continues.
 */
export function trackWaitingSteer(
  session: SessionState,
  entry: ClaudeSteerJournalEntry,
  text: string,
  relayed = false,
): void {
  (session.waitingSteers ??= new Map()).set(steerInputUuid(entry), {
    requestId: entry.requestId,
    text,
    runtime: session.claudeRuntime,
    ...(relayed ? { relayed: true as const } : {}),
  });
}

/** The CLI did not take it after all. */
export function untrackWaitingSteer(session: SessionState, uuid: string): void {
  session.waitingSteers?.delete(uuid);
  if (!session.waitingSteers?.size) stopSteerBackgrounding(session);
}

/** The CLI reports what becomes of each inbound message. */
const LIFECYCLE_CAPABILITY = "msg_lifecycle_v1";

/** The CLI holds the steer: move a long command out of its way, unless it was read already. */
export function awaitSteerReading(session: SessionState, uuid: string): void {
  // An older CLI never says when it reads one. Showing the steer at once is
  // what such a CLI always got; a turn that has not started yet has reported
  // no capabilities, and waits.
  if (session.sdkCapabilities && !session.sdkCapabilities.includes(LIFECYCLE_CAPABILITY)) {
    settleSteer(session, uuid, "read");
    return;
  }
  if (session.queryControl && session.waitingSteers?.has(uuid)) {
    startSteerBackgrounding(session, session.queryControl);
  }
}

export function settleSteer(
  session: SessionState,
  uuid: string,
  reading: Exclude<NativeAgentSteerReading, "waiting">,
): void {
  const waiting = session.waitingSteers?.get(uuid);
  if (!waiting) return;
  untrackWaitingSteer(session, uuid);
  const entry = session.steerJournal?.get(waiting.requestId);
  if (entry) entry.reading = reading;
  waiting.onSettled?.();
  // Best effort: after a restart the rollout answers the same question.
  void persistSteerJournal(session);
  if (reading === "read") {
    appendSteerUserMessage(session, waiting.text, waiting.requestId);
    return;
  }
  eventEmitter.emit({ type: "session.updated", sessionId: session.id, data: {} });
}

/** `command_lifecycle`: the CLI's own record of what became of an inbound message. */
export function handleSteerLifecycle(turn: TurnState, message: SDKMessage): void {
  const frame = message as unknown as { command_uuid?: unknown; state?: unknown };
  const { session } = turn;
  const uuid = typeof frame.command_uuid === "string" ? frame.command_uuid : "";
  const waiting = session.waitingSteers?.get(uuid);
  if (!waiting) return;
  if (frame.state === "started" || frame.state === "completed") {
    // No result ever names relayed text, so the turn stops waiting for one
    // here: the next result covers it.
    if (waiting.relayed) turn.unansweredSteerUuids.delete(uuid);
    settleSteer(session, uuid, "read");
  } else if (
    frame.state === "cancelled" ||
    frame.state === "discarded" ||
    frame.state === "refused"
  ) {
    // "Interrupt and send" took it back to send it again, and says what became
    // of it (`claude-steer-interrupt.ts`). Reported as unread meanwhile, the
    // backend would queue a second copy.
    if (waiting.takingBack) waiting.withdrawn = true;
    else withdrawSteer(turn, uuid);
  }
}

/**
 * The CLI will never deliver this steer, so the turn no longer waits for its
 * result. The interrupted turn's result then ends the turn, or, when it came
 * first and was skipped for this steer, `settleSupersededResult` does.
 */
function withdrawSteer(turn: TurnState, uuid: string): void {
  turn.unansweredSteerUuids.delete(uuid);
  settleSteer(turn.session, uuid, "unread");
}

/** After a result: every steer of this turn that it accounted for has been read. */
export function settleAnsweredSteers(turn: TurnState): void {
  for (const [uuid, { withdrawn }] of Array.from(turn.session.waitingSteers ?? [])) {
    if (withdrawn) continue;
    if (turn.steerUuids.has(uuid) && !turn.unansweredSteerUuids.has(uuid)) {
      settleSteer(turn.session, uuid, "read");
    }
  }
}

/**
 * The process has ended, so the rollout says which steers it delivered. Each
 * one stays `waiting` until that has been read.
 */
export async function settleSteersOfEndedRuntime(runtime: ClaudeRuntime): Promise<void> {
  const { session } = runtime;
  forgetSteerSteps(session);
  for (const [uuid, waiting] of Array.from(session.waitingSteers ?? [])) {
    if (waiting.runtime !== runtime) continue;
    const entry = session.steerJournal?.get(waiting.requestId);
    const found = await rolloutHoldsSteer(session.id, entry);
    settleSteer(session, uuid, found === undefined ? "unknown" : found ? "read" : "unread");
  }
}

/**
 * Whether the conversation holds the steer, or undefined when that cannot be
 * read. A record cut short (a killed process leaves one) could be the steer's
 * own, so a search that met one and found nothing proves nothing: `unread`
 * sends the steer again.
 */
async function rolloutHoldsSteer(
  sessionId: string,
  entry: ClaudeSteerJournalEntry | undefined,
): Promise<boolean | undefined> {
  const session = sessions.get(sessionId);
  const sdkSessionId = session
    ? durableClaudeSessionId(session)
    : sdkSessionIdFromBridgeId(sessionId);
  const path = entry && sdkSessionId ? await rolloutPath(sdkSessionId) : undefined;
  if (!entry || !path) return undefined;
  const uuids = [steerInputUuid(entry), ...(entry.nextInputUuid ? [entry.nextInputUuid] : [])];
  try {
    const { size } = await stat(path);
    const start = entry.rolloutOffset ?? 0;
    if (size < start || size - start > MAX_ROLLOUT_SEARCH_BYTES) return undefined;
    if (size === start) return false;
    // From the byte before, so a record that was half written at the hand-over
    // is what comes first. It predates the steer.
    const input = createReadStream(path, { start: Math.max(0, start - 1), end: size - 1 });
    let predatesSteer = start > 0;
    let incomplete = false;
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (predatesSteer) {
          predatesSteer = false;
          continue;
        }
        if (!line.trim()) continue;
        const holds = recordsSteer(line, uuids);
        if (holds) return true;
        if (holds === undefined) incomplete = true;
      }
    } finally {
      input.destroy();
    }
    return incomplete ? undefined : false;
  } catch {
    return undefined;
  }
}

/**
 * A line that puts the steer in the conversation, not one about the CLI's
 * queue. Undefined for a line that is not a whole record.
 */
function recordsSteer(line: string, uuids: readonly string[]): boolean | undefined {
  try {
    const record = JSON.parse(line) as {
      type?: unknown;
      uuid?: string;
      attachment?: { type?: unknown; source_uuid?: string };
    };
    if (record.type === "user") return uuids.includes(record.uuid ?? "");
    return (
      record.type === "attachment" &&
      record.attachment?.type === "queued_command" &&
      uuids.includes(record.attachment.source_uuid ?? "")
    );
  } catch {
    return undefined;
  }
}

/**
 * Whether the model has read a dispatched steer. A metadata read: it touches
 * no liveness clock and hydrates nothing.
 */
export async function readClaudeSteerReading(
  sessionId: string,
  requestId: string,
  /** See `readClaudeSteerDispatch`. */
  expectedRunId?: string,
): Promise<NativeAgentSteerReading> {
  const session = sessions.get(sessionId);
  let entry = session?.steerJournal?.get(requestId);
  if (!session) {
    const sdkSessionId = sdkSessionIdFromBridgeId(sessionId);
    const stored = sdkSessionId
      ? await readSessionPreferences(sdkSessionId).catch(() => undefined)
      : undefined;
    entry = stored?.steerJournal?.find((candidate) => candidate.requestId === requestId);
  }
  if (expectedRunId !== undefined && entry?.expectedRunId !== expectedRunId) return "unknown";
  if (entry && session?.waitingSteers?.has(steerInputUuid(entry))) return "waiting";
  if (!entry || (entry.state !== "dispatched" && entry.reading === undefined)) return "unknown";
  if (entry.reading !== "waiting") return entry.reading ?? "read";
  // A bridge that has since stopped handed it over.
  if (!(await rolloutHoldsSteer(sessionId, entry))) return "unknown";
  entry.reading = "read";
  return "read";
}
