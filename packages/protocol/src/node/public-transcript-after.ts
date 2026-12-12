import { createHash } from "node:crypto";
import type { PublicTranscriptMessage } from "../public-api-resources.js";

/**
 * The `after` cursor of `session.transcript`: what a follower already holds,
 * so the newest-page read can answer with only the rows that are new or were
 * revised since (public-cli.md, "Transcripts").
 *
 * The cursor is opaque to clients and carries no content: a 6-byte digest of
 * the session and history epoch it was issued for, a 6-byte digest of the
 * newest held message's id (the anchor), and a 6-byte digest of each of the
 * newest `TRANSCRIPT_AFTER_HELD_ROWS` held messages as the client saw them.
 * The backend keeps no state per follower; a read compares its current
 * window against these digests.
 *
 * - Rows after the anchor are new.
 * - A held row whose digest changed is revised. Only the newest
 *   `TRANSCRIPT_AFTER_HELD_ROWS` rows ending at the anchor are compared; an
 *   edit further back is not reported (it is outside what a follower prints
 *   as current).
 * - A different session or epoch, or an anchor no longer in the window, is a
 *   `reset`: the caller answers with the whole newest page instead.
 */

/** Held rows whose revisions an `after` read reports. Bounds the cursor. */
export const TRANSCRIPT_AFTER_HELD_ROWS = 32;

const DIGEST_BYTES = 6;
const PREFIX = "ta1.";
/** Prefix plus base64url of the scope, anchor and held digests. */
export const TRANSCRIPT_AFTER_CURSOR_MAX_CHARS =
  PREFIX.length + Math.ceil(((2 + TRANSCRIPT_AFTER_HELD_ROWS) * DIGEST_BYTES * 4) / 3);

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest().subarray(0, DIGEST_BYTES);
}

function scopeDigest(sessionId: string, historyEpoch: string): Buffer {
  return digest(`scope\0${sessionId}\0${historyEpoch}`);
}

function idDigest(id: string): Buffer {
  return digest(`id\0${id}`);
}

/** Digest of a message exactly as the public page shows it. */
function rowDigest(message: PublicTranscriptMessage): Buffer {
  return digest(
    JSON.stringify([
      message.id,
      message.role,
      message.createdAt,
      message.text,
      message.textTruncated,
      message.parts,
    ]),
  );
}

type DecodedCursor = { scope: Buffer; anchor: Buffer; held: Buffer[] };

/** Undefined when `value` is not a cursor this version issued. */
export function decodeTranscriptAfterCursor(value: string): DecodedCursor | undefined {
  if (!value.startsWith(PREFIX) || value.length > TRANSCRIPT_AFTER_CURSOR_MAX_CHARS) {
    return undefined;
  }
  const body = value.slice(PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return undefined;
  const bytes = Buffer.from(body, "base64url");
  if (bytes.length % DIGEST_BYTES !== 0) return undefined;
  const count = bytes.length / DIGEST_BYTES - 2;
  if (count < 1 || count > TRANSCRIPT_AFTER_HELD_ROWS) return undefined;
  const at = (index: number) => bytes.subarray(index * DIGEST_BYTES, (index + 1) * DIGEST_BYTES);
  return {
    scope: at(0),
    anchor: at(1),
    held: Array.from({ length: count }, (_, index) => at(index + 2)),
  };
}

/**
 * The cursor for a client that now holds `held` (oldest first) as its newest
 * messages; undefined when it holds none, since there is nothing to anchor.
 */
export function encodeTranscriptAfterCursor(
  sessionId: string,
  historyEpoch: string,
  held: readonly PublicTranscriptMessage[],
): string | undefined {
  const newest = held.at(-1);
  if (!newest) return undefined;
  const rows = held.slice(-TRANSCRIPT_AFTER_HELD_ROWS);
  return `${PREFIX}${Buffer.concat([
    scopeDigest(sessionId, historyEpoch),
    idDigest(newest.id),
    ...rows.map(rowDigest),
  ]).toString("base64url")}`;
}

export type TranscriptAfterDelta =
  { kind: "after"; messages: PublicTranscriptMessage[] } | { kind: "reset" };

/**
 * The rows of `window` (oldest first) a holder of `cursor` has not seen in
 * their current form, oldest first.
 */
export function transcriptAfterDelta(
  cursor: DecodedCursor,
  sessionId: string,
  historyEpoch: string,
  window: readonly PublicTranscriptMessage[],
): TranscriptAfterDelta {
  if (!cursor.scope.equals(scopeDigest(sessionId, historyEpoch))) return { kind: "reset" };
  let anchor = -1;
  for (let index = window.length - 1; index >= 0; index -= 1) {
    if (idDigest(window[index]!.id).equals(cursor.anchor)) {
      anchor = index;
      break;
    }
  }
  if (anchor < 0) return { kind: "reset" };
  const messages: PublicTranscriptMessage[] = [];
  const firstCompared = Math.max(0, anchor - cursor.held.length + 1);
  for (let index = firstCompared; index <= anchor; index += 1) {
    const held = cursor.held[cursor.held.length - 1 - (anchor - index)]!;
    if (!rowDigest(window[index]!).equals(held)) messages.push(window[index]!);
  }
  messages.push(...window.slice(anchor + 1));
  return { kind: "after", messages };
}
