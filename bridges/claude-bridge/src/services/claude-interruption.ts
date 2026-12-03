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
 * The shape and wording are the shared `NativeAgentInterruption` and
 * `interruptionNoticeText` ("Provider-neutral turn shapes" in
 * docs/architecture/agent-engines.md).
 */
import {
  type NativeAgentInterruption,
  interruptionNoticeText,
  parseNativeAgentInterruption,
} from "@orkestrator/protocol/native-agent";

export { interruptionNoticeText };

/** The cause a row carries when no `Interrupt` hook said otherwise. */
export const DEFAULT_CLAUDE_INTERRUPTION: NativeAgentInterruption = Object.freeze({
  source: "user",
});

/** How long a hook's cause waits for its row, or a row for its hook. */
export const INTERRUPT_CAUSE_PAIRING_MS = 60_000;

/** The cause an `Interrupt` hook input names, or undefined when it is not one. */
export function interruptionFromHookInput(input: unknown): NativeAgentInterruption | undefined {
  if (!input || typeof input !== "object") return undefined;
  const hook = input as Record<string, unknown>;
  if (hook.hook_event_name !== "Interrupt") return undefined;
  return parseNativeAgentInterruption({ source: hook.source, reason: hook.reason, via: hook.via });
}
