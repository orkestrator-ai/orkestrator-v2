import {
  leanNativeAgentLiveUpdate,
  type NativeAgentLeanLiveUpdate,
} from "@orkestrator/protocol/native-agent-lean-update";
import type {
  NativeAgentLiveUpdate,
  NativeAgentTranscriptDelta,
  NativeAgentTranscriptView,
} from "@orkestrator/protocol/native-agent";

/**
 * The view each transcript delta was computed against, so the live-update
 * command can answer a lean client (network-bytes 2006) without the read
 * path's return type changing. Keyed by the delta object, which is built per
 * request, so an entry lives exactly as long as its answer.
 */
const transcriptDeltaBases = new WeakMap<NativeAgentTranscriptDelta, NativeAgentTranscriptView>();

export function recordTranscriptDeltaBase(
  delta: NativeAgentTranscriptDelta,
  base: NativeAgentTranscriptView,
): void {
  transcriptDeltaBases.set(delta, base);
}

/** The lean form of `update` for a request that sent these tokens. */
export function leanLiveUpdate(
  update: NativeAgentLiveUpdate,
  sent: { transcriptToken?: string; stateToken?: string },
): NativeAgentLeanLiveUpdate {
  return leanNativeAgentLiveUpdate(update, sent, (delta) => transcriptDeltaBases.get(delta));
}
