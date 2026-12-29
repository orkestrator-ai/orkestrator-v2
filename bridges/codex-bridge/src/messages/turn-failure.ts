import {
  interruptionNoticeText,
  parseNativeAgentInterruption,
  type NativeAgentInterruption,
} from "@orkestrator/protocol/native-agent";
import type { TurnStopCause } from "../sessions/turn-stops.js";
import type { NormalizedPart } from "./types.js";

/**
 * How a failed Codex turn explains itself in the transcript.
 *
 * app-server ends a turn the provider refused (a ChatGPT login refusing
 * `gpt-5.4`, say) with `status: "failed"` and the provider's response body as
 * the error message, before any item streams. Without a row the turn read as
 * idle with an empty reply, and the reason survived only in the session
 * status, which the next turn replaces. The rollout keeps the same error on
 * its `task_complete` record, so a reloaded transcript shows it too.
 */

/** Longest reason shown; a provider body can be large. */
export const MAX_TURN_FAILURE_CHARS = 2_000;

/** Same id live and on replay, so a turn holds one failure line. */
export function turnFailureItemId(turnId: string): string {
  return `turn-error:${turnId}`;
}

/** Same id live and on replay, so an interrupted turn holds one interruption row. */
export function turnInterruptionItemId(turnId: string): string {
  return `turn-interrupted:${turnId}`;
}

/**
 * Who stopped a turn, from the rollout's `turn_aborted` reason: Codex writes
 * `interrupted` for a `turn/interrupt` (the Stop button, or a tab closing its
 * turn) and for a turn its own shutdown cut short, which only the bridge's
 * record tells apart ({@link replayedInterruptionPart}), and `replaced` when a
 * new turn took over. Anything else is the provider's own doing. A reason other than
 * `interrupted` is kept as the row's bounded `reason` label.
 */
export function rolloutInterruption(reason: unknown): NativeAgentInterruption {
  // `interrupted` is the Stop itself and adds nothing; the live row has no reason either.
  const label =
    reason === "interrupted"
      ? undefined
      : parseNativeAgentInterruption({ source: "user", reason })?.reason;
  const source = reason === "interrupted" ? "user" : reason === "replaced" ? "session" : "provider";
  return { source, ...(label ? { reason: label } : {}) };
}

/**
 * The reload's interruption row for a `turn_aborted` record, as the live turn
 * writes it. `recorded` is what the bridge knows about the turn
 * (`sessions/turn-stops.ts`): a turn lost with its process gets no row, because
 * nobody stopped it and its error already says what happened.
 */
export function replayedInterruptionPart(
  reason: unknown,
  recorded: TurnStopCause | undefined,
): NormalizedPart | undefined {
  if (reason !== "interrupted" || !recorded) return interruptionPart(rolloutInterruption(reason));
  return recorded === "restart" ? undefined : interruptionPart({ source: recorded });
}

function interruptionPart(interruption: NativeAgentInterruption): NormalizedPart {
  return {
    type: "status",
    content: interruptionNoticeText(interruption),
    severity: "info",
    interruption,
  };
}

/**
 * The human sentence in a turn error. A JSON provider body
 * (`{"type":"error","status":400,"error":{"message":"…"}}`) gives its
 * `error.message`; anything else is shown as it came, trimmed and bounded.
 */
export function turnFailureText(message: string): string {
  const raw = message.trim();
  let text = raw;
  if (raw.startsWith("{")) {
    try {
      const body = JSON.parse(raw) as { error?: unknown; message?: unknown };
      const nested =
        body.error && typeof body.error === "object"
          ? (body.error as { message?: unknown }).message
          : undefined;
      const candidate = typeof nested === "string" ? nested : body.message;
      if (typeof candidate === "string" && candidate.trim()) text = candidate.trim();
    } catch {
      // Not JSON after all: show it as it came.
    }
  }
  if (!text) text = "Codex ended the turn on an error.";
  return text.length > MAX_TURN_FAILURE_CHARS
    ? `${text.slice(0, MAX_TURN_FAILURE_CHARS - 1)}…`
    : text;
}
