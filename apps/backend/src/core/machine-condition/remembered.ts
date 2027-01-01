import { runWithTimeout } from "../abortable-timing.js";

/** `work`'s answer, or `otherwise` when it fails or takes longer than `timeoutMs`. */
export function within<T>(
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>,
  otherwise: T,
): Promise<T> {
  return runWithTimeout((signal) => work(signal), { timeoutMs }).catch(() => otherwise);
}

export interface RememberedOptions<T> {
  /** How long one caller waits for the probe. */
  timeoutMs: number;
  /** What that caller gets when the probe fails or is still running then. */
  otherwise: T;
  /** How long an answer is used again. */
  keepMs: (value: T) => number;
  now?: () => number;
}

/**
 * A probe whose answer is used again for a while. Callers share the one that
 * runs: a hung one is waited for by each and never started a second time.
 */
export function remembered<T>(
  probe: () => Promise<T>,
  { timeoutMs, otherwise, keepMs, now = () => performance.now() }: RememberedOptions<T>,
): () => Promise<T> {
  let kept: { value: T; until: number } | undefined;
  let running: Promise<T> | undefined;
  return () => {
    if (kept && now() < kept.until) return Promise.resolve(kept.value);
    running ??= probe()
      .catch(() => otherwise)
      .then((value) => {
        kept = { value, until: now() + keepMs(value) };
        return value;
      })
      .finally(() => {
        running = undefined;
      });
    const answer = running;
    return within(timeoutMs, () => answer, otherwise);
  };
}
