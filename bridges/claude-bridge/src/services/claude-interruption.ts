/**
 * Who stopped a Claude turn, and why.
 *
 * Claude Code 2.1.335 fires an `Interrupt` hook (`InterruptHookInput` in the
 * Agent SDK's `sdk.d.ts`) once when an interrupt ends the main conversation's
 * turn: `source` (`user` | `session` | `system`), `reason` (`stop` |
 * `permission_denied` | `rewind` | `other`) and, where known, `via`
 * (`terminal` | `client`). Its output is ignored. It does not fire where the
 * work goes on by itself or the CLI is exiting, so a hard stop that ends the
 * process leaves the row on its default.
 *
 * The CLI writes only its "[Request interrupted by user]" marker into the
 * rollout, so the cause is live-only: a reload rebuilds the row with the
 * default `{ source: "user" }`.
 *
 * The wording matches the shared `interruptionNoticeText` that Phase 3 adds to
 * `packages/protocol` (output/upgrade/shapes.md section 1), so an older
 * renderer that shows `content` reads the same words.
 */
import type { ClaudeInterruption, ClaudeInterruptionSource } from "../types/index.js";

/** The cause a row carries when no `Interrupt` hook said otherwise. */
export const DEFAULT_CLAUDE_INTERRUPTION: ClaudeInterruption = Object.freeze({ source: "user" });

/** How long a hook's cause waits for its row, or a row for its hook. */
export const INTERRUPT_CAUSE_PAIRING_MS = 60_000;

const SOURCES: ReadonlySet<string> = new Set<ClaudeInterruptionSource>([
  "user",
  "session",
  "system",
  "provider",
]);
const MAX_INTERRUPTION_FIELD_LENGTH = 64;

function boundedToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const token = value.trim();
  if (!token || token.length > MAX_INTERRUPTION_FIELD_LENGTH || /[^\w.-]/.test(token)) {
    return undefined;
  }
  return token;
}

/** The cause an `Interrupt` hook input names, or undefined when it is not one. */
export function interruptionFromHookInput(input: unknown): ClaudeInterruption | undefined {
  if (!input || typeof input !== "object") return undefined;
  const hook = input as Record<string, unknown>;
  if (hook.hook_event_name !== "Interrupt") return undefined;
  if (typeof hook.source !== "string" || !SOURCES.has(hook.source)) return undefined;
  const reason = boundedToken(hook.reason);
  const via = boundedToken(hook.via);
  return {
    source: hook.source as ClaudeInterruptionSource,
    ...(reason ? { reason } : {}),
    ...(via ? { via } : {}),
  };
}

const SOURCE_TEXT: Record<ClaudeInterruptionSource, string> = {
  user: "Interrupted by user",
  session: "Stopped by the session",
  system: "Stopped by the system",
  provider: "Stopped by the provider",
};

const REASON_SUFFIX: Record<string, string> = {
  permission_denied: " (permission denied)",
  rewind: " (rewind)",
};

/** The interruption row's text, in the shared wording. */
export function interruptionNoticeText(interruption?: ClaudeInterruption): string {
  if (!interruption) return "Interrupted";
  const suffix = interruption.reason ? (REASON_SUFFIX[interruption.reason] ?? "") : "";
  return `${SOURCE_TEXT[interruption.source]}${suffix}`;
}
