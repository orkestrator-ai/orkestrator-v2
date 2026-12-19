import type { NormalizedMessage, SessionState } from "../types/index.js";

export const IDLE_TAIL_ROWS = 50;
export const IDLE_TAIL_BYTES = 256 * 1024;
export const IDLE_TAIL_TOTAL_BYTES = 16 * 1024 * 1024;
export const IDLE_TAIL_SESSIONS = 128;

interface IdleTail {
  messages: NormalizedMessage[];
  bytes: number;
}

// Only transcript routes see these rows. A failed pre-prompt read must never
// append a live turn to a partial history. Resetting the epoch drops the tail,
// except for a prompt's claim of the same unloaded history and its rollback.
// A tail therefore exists only while no full history has been installed.
const tails = new WeakMap<SessionState, IdleTail>();

export function idleTranscriptTail(session: SessionState): IdleTail | undefined {
  return tails.get(session);
}

/**
 * What a transcript read shows while the tail stands in for the history.
 *
 * Rows the session appended after eviction (an idle `/steer` pair, answered
 * without hydrating) follow the cached suffix, so a read never hides them.
 * Those rows are resident anyway, and their ids are the local overlay ids the
 * full read reproduces, so they are listed once and replaced in place. A row
 * already in the tail is not repeated. Nothing new is retained: the merged
 * array lives only for the read.
 */
export function idleTranscriptPreview(
  tail: IdleTail,
  resident: NormalizedMessage[],
): NormalizedMessage[] {
  if (resident.length === 0) return tail.messages;
  const ids = new Set(tail.messages.map((message) => message.id));
  const newer = resident.filter((message) => !ids.has(message.id));
  return newer.length ? [...tail.messages, ...newer] : tail.messages;
}

export function forgetIdleTranscriptTail(session: SessionState): void {
  tails.delete(session);
}

export function retainIdleTranscriptTail(
  session: SessionState,
  history: NormalizedMessage[],
): void {
  const messages: NormalizedMessage[] = [];
  let bytes = 2; // JSON array brackets
  for (let i = history.length - 1; i >= Math.max(0, history.length - IDLE_TAIL_ROWS); i--) {
    const row = history[i]!;
    // Live prompt ids and API message ids differ from the record uuid
    // normalizePersistedSessionMessages uses. Never guess a generated id.
    const id = previewRowId(session, row);
    if (!id) {
      // A final live-only notice need not hide the saved conversation.
      if (messages.length === 0) continue;
      break;
    }
    if (messages.some((message) => message.id === id)) break;
    const preview = id === row.id ? row : { ...row, id };
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(preview)) + (messages.length ? 1 : 0);
    } catch {
      // An unserializable tool payload must not take down the sweep timer.
      break;
    }
    if (bytes + size > IDLE_TAIL_BYTES) break;
    messages.push(preview);
    bytes += size;
  }
  if (messages.length) tails.set(session, { messages: messages.reverse(), bytes });
}

// Persisted notices and local overlays have deterministic ids of their own.
// None of these ids is an SDK uuid suitable for fork or rewind.
function previewRowId(session: SessionState, row: NormalizedMessage): string | undefined {
  if (row.sdkUuid) return row.sdkUuid;
  if (row.role === "system" && /:notice:\d+$/.test(row.id)) return row.id;
  if (session.writesLostAt && row.id === `session-writes-lost:${session.sdkSessionId}`)
    return row.id;
  return session.localTranscript?.find((entry) => entry.id === row.id)?.id;
}
