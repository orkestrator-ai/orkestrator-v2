import {
  leanNativeAgentLiveUpdate,
  leanNativeAgentStateDelta,
  leanNativeAgentTranscriptDelta,
  type NativeAgentLeanLiveUpdate,
  type NativeAgentLeanTranscriptDelta,
} from "@orkestrator/protocol/native-agent-lean-update";
import type {
  NativeAgentLiveUpdate,
  NativeAgentSessionStateUpdate,
  NativeAgentSessionStateView,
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

/** A delta without what its base already says, for a push frame (push-events.md, D4). */
export function leanTranscriptDelta(
  delta: NativeAgentTranscriptDelta,
): NativeAgentLeanTranscriptDelta | undefined {
  const base = transcriptDeltaBases.get(delta);
  return base ? leanNativeAgentTranscriptDelta(base, delta) : undefined;
}

/**
 * The state view a snapshot replaced, when the request named it with its
 * token (network-bytes 2010). Keyed by the answer object, like the deltas.
 */
const stateSnapshotBases = new WeakMap<
  NativeAgentSessionStateUpdate,
  NativeAgentSessionStateView
>();

export function recordStateSnapshotBase(
  snapshot: NativeAgentSessionStateUpdate,
  base: NativeAgentSessionStateView,
): void {
  stateSnapshotBases.set(snapshot, base);
}

/** The fields a state snapshot changed from its base, for a push frame (push-events.md, D4). */
export function leanStateDelta(
  snapshot: NativeAgentSessionStateUpdate,
): Record<string, unknown> | undefined {
  const base = stateSnapshotBases.get(snapshot);
  if (!base || snapshot.status !== "snapshot") return undefined;
  const delta = leanNativeAgentStateDelta(base, snapshot.value);
  return delta ? { ...delta } : undefined;
}

/** The lean form of `update` for a request that sent these tokens. */
export function leanLiveUpdate(
  update: NativeAgentLiveUpdate,
  sent: { transcriptToken?: string; stateToken?: string },
): NativeAgentLeanLiveUpdate {
  return leanNativeAgentLiveUpdate(
    update,
    sent,
    (delta) => transcriptDeltaBases.get(delta),
    (snapshot) => stateSnapshotBases.get(snapshot),
  );
}
