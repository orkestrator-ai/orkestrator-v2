/**
 * The SDK's local transport retry, as session state (`onConnectionStateChange`,
 * SDK 1.5.3).
 *
 * The SDK goes quiet for the whole retry: no update, no message. Without this a
 * reconnecting run looks exactly like a stalled one. `reconnecting` arrives
 * once a retry is committed (after the stall detector's wait); `connected`
 * once that retried attempt makes progress. The first connect never fires, and
 * a healthy run that only receives heartbeats fires neither.
 *
 * While reconnecting the session shows a notice and idle detaching is paused
 * (`idleDetachDue`): releasing the agent mid-retry would dispose the very
 * executor that is retrying. `connected` restarts the idle clock from then.
 *
 * The callback is not persisted by the SDK, so it is passed on create, on
 * resume and on every send. It runs on the SDK's retry loop: synchronous, no
 * awaits, never throws.
 */
import type { SDKConnectionState } from "@cursor/sdk";
import {
  CURSOR_RECONNECTING_NOTICE_ID,
  clearConditionNotice,
  setConditionNotice,
} from "./runtime-notices.js";
import { stateChanged } from "./state-revision.js";
import type { SessionState } from "./state.js";

/** The listener a session hands the SDK; one per session is enough. */
export function connectionStateListener(state: SessionState): (change: SDKConnectionState) => void {
  return (change) => {
    try {
      applyConnectionState(state, change);
    } catch {
      // A listener failure must not reach the SDK's retry loop.
    }
  };
}

export function applyConnectionState(
  state: SessionState,
  change: SDKConnectionState,
  now: number = Date.now(),
): void {
  if (state.closed) return;
  if (change.state === "reconnecting") {
    const attempt = Number.isSafeInteger(change.attempt) && change.attempt > 0 ? change.attempt : 1;
    const trigger = change.trigger
      ? {
          ...(typeof change.trigger.errorClass === "string"
            ? { errorClass: change.trigger.errorClass.slice(0, 64) }
            : {}),
          ...(change.trigger.stallAborted === true ? { stallAborted: true } : {}),
        }
      : undefined;
    state.connection = {
      attempt,
      since: state.connection?.since ?? now,
      ...(trigger && Object.keys(trigger).length > 0 ? { trigger } : {}),
    };
    setConditionNotice(state, {
      id: CURSOR_RECONNECTING_NOTICE_ID,
      code: "reconnecting",
      method: "onConnectionStateChange",
      severity: "warning",
      source: "provider",
      message: `Reconnecting to Cursor (attempt ${attempt})`,
      ...(trigger
        ? {
            detail: [
              trigger.errorClass,
              trigger.stallAborted ? "the stall detector aborted the attempt" : undefined,
            ]
              .filter(Boolean)
              .join("; "),
          }
        : {}),
    });
    return;
  }
  if (change.state === "connected") {
    const wasReconnecting = state.connection !== undefined;
    state.connection = undefined;
    // The retry was not idleness: start the idle clock again from now.
    if (wasReconnecting) state.lastAccessed = Math.max(state.lastAccessed, now);
    clearConditionNotice(state, CURSOR_RECONNECTING_NOTICE_ID);
    if (wasReconnecting) stateChanged(state);
  }
}

/**
 * The run ended (or the agent went away) while the SDK still reported a
 * retry. Nothing is left to reconnect, so the notice and the pause go with it.
 */
export function clearConnectionState(state: SessionState, now: number = Date.now()): void {
  if (state.connection === undefined) return;
  state.connection = undefined;
  state.lastAccessed = Math.max(state.lastAccessed, now);
  clearConditionNotice(state, CURSOR_RECONNECTING_NOTICE_ID);
  stateChanged(state);
}
