import { useEffect, useState } from "react";

export interface DelayedFlagOptions {
  /** How long `active` must hold before the flag turns true. */
  delayMs: number;
  /** Changing the key starts a fresh delay, even while active. */
  attemptKey?: string | null;
  /**
   * Once true, the flag stays true at least this long, even when `active`
   * ends sooner, so a spinner or label never flashes for one frame.
   */
  minVisibleMs?: number;
}

/**
 * `active`, delayed: false until `active` has held for `delayMs`, then true
 * until `active` ends and the flag has been visible for `minVisibleMs`.
 *
 * A load shorter than the delay never shows its indicator. Use it for
 * spinners and "Connecting…" labels; a skeleton stands in for content and
 * does not need it (see apps/web/AGENTS.md, "Loading states").
 */
export function useDelayedFlag(active: boolean, options: DelayedFlagOptions): boolean {
  const { delayMs, minVisibleMs = 0, attemptKey } = options;
  // When the flag turned on, or null while it is off.
  const [shownAt, setShownAt] = useState<number | null>(null);
  const [previousKey, setPreviousKey] = useState(attemptKey);
  const keyChanged = previousKey !== attemptKey;
  // Reset before committing this render. A zero-delay timer can be cancelled
  // by the next operation before it has cleared the previous timestamp.
  if (keyChanged) setPreviousKey(attemptKey);
  if (shownAt !== null && (keyChanged || (!active && minVisibleMs === 0))) {
    setShownAt(null);
  }
  const shown = shownAt !== null && !keyChanged;

  useEffect(() => {
    if (active && !shown) {
      const timer = setTimeout(() => setShownAt(Date.now()), delayMs);
      return () => clearTimeout(timer);
    }
    if (!active && shown) {
      const remaining = Math.max(0, shownAt + minVisibleMs - Date.now());
      const timer = setTimeout(() => setShownAt(null), remaining);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [active, shown, shownAt, delayMs, minVisibleMs, attemptKey]);

  // Without a minimum, the flag ends with `active` in the same render rather
  // than one timer later.
  return shown && (active || minVisibleMs > 0);
}
