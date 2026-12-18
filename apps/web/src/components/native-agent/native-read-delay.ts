import { NATIVE_AGENT_READ_OVERLOADED } from "@orkestrator/protocol/native-agent";

export interface NativeReadDelay {
  /** The transcript read's genuine failure; an overload refusal is not one. */
  transcriptFailure: string | null;
  /** The session-state read's genuine failure; an overload refusal is not one. */
  stateFailure: string | null;
  /**
   * Only overload refusals stand between the view and its next answer: the
   * conversation stays readable and the tab says it is checking for updates.
   * Any genuine failure (or runtime error) keeps the error presentation.
   */
  readDelayed: boolean;
}

/** A busy backend leaves the conversation readable; genuine failures stay visible. */
export function nativeReadDelay(
  transcriptError: string | null | undefined,
  sessionStateError: string | null | undefined,
  runtimeError: string | null | undefined,
): NativeReadDelay {
  const transcriptFailure =
    transcriptError === NATIVE_AGENT_READ_OVERLOADED ? null : (transcriptError ?? null);
  const stateFailure =
    sessionStateError === NATIVE_AGENT_READ_OVERLOADED ? null : (sessionStateError ?? null);
  const readDelayed =
    !transcriptFailure &&
    !stateFailure &&
    !runtimeError &&
    (transcriptError === NATIVE_AGENT_READ_OVERLOADED ||
      sessionStateError === NATIVE_AGENT_READ_OVERLOADED);
  return { transcriptFailure, stateFailure, readDelayed };
}

/** The recovering phase's status text. */
export function nativeRecoveringLabel(label: string, readDelayed: boolean): string {
  return readDelayed ? "Checking for updates…" : `Reconnecting to ${label}…`;
}

/**
 * Retry while only overloaded re-reads (manual, so it bypasses the backoff);
 * otherwise it reconnects.
 */
export function nativeRetryAction(readDelayed: boolean): "refresh" | "connect" {
  return readDelayed ? "refresh" : "connect";
}
