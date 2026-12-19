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
// append a live turn to a partial history. Resetting the epoch drops the tail.
const tails = new WeakMap<SessionState, IdleTail>();

export function idleTranscriptTail(session: SessionState): IdleTail | undefined {
  return tails.get(session);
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
