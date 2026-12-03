/**
 * The interruption row: one `status` part per stopped turn, carrying the
 * provider-neutral `interruption` cause (docs/architecture/agent-engines.md,
 * "Provider-neutral turn shapes") and its shared wording in `content`, so an
 * older renderer shows the same sentence.
 */
import {
  interruptionNoticeText,
  type NativeAgentInterruption,
} from "@orkestrator/protocol/native-agent";
import {
  MAX_PARTS_PER_MESSAGE,
  isObject,
  type BridgeStatusPart,
  type SessionState,
} from "./acp-context.js";
import { currentAssistantMessage, notePartMutation } from "./acp-rows.js";
import { markTranscriptChanged } from "./acp-state-revision.js";

/**
 * Who stopped a turn that ended `cancelled`. The user's Stop (the cancel route
 * reserves the turn's sequence) and a closing tab are the bridge's own; any
 * other cancellation came from the bridge's limits or the agent. Grok names
 * a refused permission as the cause (`_meta.cancellationCategory: "PermissionRejected"`).
 */
export function turnInterruption(
  state: Pick<
    SessionState,
    | "closing"
    | "retryCancelledPromptSequence"
    | "systemCancelledPromptSequence"
    | "expiredRequestPromptSequence"
  >,
  result: unknown,
  promptSequence: number,
): NativeAgentInterruption {
  const meta = isObject(result) && isObject(result._meta) ? result._meta : undefined;
  const permissionDenied = meta?.cancellationCategory === "PermissionRejected";
  const systemCancelled =
    state.systemCancelledPromptSequence === promptSequence ||
    state.expiredRequestPromptSequence === promptSequence;
  const source: NativeAgentInterruption["source"] = state.closing
    ? "session"
    : state.retryCancelledPromptSequence === promptSequence
      ? "user"
      : systemCancelled
        ? "system"
        : "provider";
  return { source, ...(permissionDenied ? { reason: "permission_denied" } : {}) };
}

/** Append the turn's interruption row once; a second call for the turn is a no-op. */
export function appendInterruptionRow(
  state: SessionState,
  interruption: NativeAgentInterruption,
  promptSequence: number,
): void {
  if (state.outputTruncated) return;
  const sourcePartId = `interruption:${promptSequence}`;
  const last = state.messages.at(-1);
  if (last?.parts.some((part) => part.sourcePartId === sourcePartId)) return;
  const owner = currentAssistantMessage(state);
  if (owner.parts.length >= MAX_PARTS_PER_MESSAGE) {
    state.droppedParts += 1;
    state.transcriptTruncated = true;
    return;
  }
  const part: BridgeStatusPart = {
    type: "status",
    content: interruptionNoticeText(interruption),
    severity: "info",
    interruption,
    sourcePartId,
    sourceMessageId: owner.id,
    createdAt: new Date().toISOString(),
  };
  owner.parts.push(part);
  state.uncheckedTranscriptBytes += Buffer.byteLength(JSON.stringify(part));
  notePartMutation(state, part);
  markTranscriptChanged(state);
}
