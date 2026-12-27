/**
 * Fetching feature code while the window is idle, after the first paint
 * (ui-performance plan item 1001). Preloading loads code only: a preload
 * function must never read from the backend.
 */

/** Fetches one feature's code; resolves (or rejects) once the fetch settles. */
export type IdlePreload = () => Promise<unknown>;

/**
 * Where a host has no `requestIdleCallback` (Safari, some test DOMs), how long
 * after the previous step the next one runs. Long enough that first paint and
 * the startup reads have had their turn.
 */
export const IDLE_TIMER_FALLBACK_MS = 1_000;
/** With `requestIdleCallback`, the longest a step waits for an idle period. */
export const IDLE_CALLBACK_TIMEOUT_MS = 5_000;

const NOOP = () => undefined;

/** Runs `callback` in the next idle period, or after the timer fallback. Returns a cancel. */
export function whenIdle(callback: () => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(() => callback(), { timeout: IDLE_CALLBACK_TIMEOUT_MS });
    return () => {
      if (typeof cancelIdleCallback === "function") cancelIdleCallback(handle);
    };
  }
  const handle = setTimeout(callback, IDLE_TIMER_FALLBACK_MS);
  return () => clearTimeout(handle);
}

/**
 * Runs `callback` once the frame that is about to be drawn has been painted:
 * a `requestAnimationFrame` callback runs just before the paint, and a task
 * queued from it runs after. Returns a cancel.
 */
export function afterNextPaint(callback: () => void): () => void {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  if (typeof requestAnimationFrame !== "function") {
    timeout = setTimeout(callback, 0);
    return () => clearTimeout(timeout);
  }
  const frame = requestAnimationFrame(() => {
    timeout = setTimeout(callback, 0);
  });
  return () => {
    cancelAnimationFrame(frame);
    if (timeout !== undefined) clearTimeout(timeout);
  };
}

interface NetworkInformationLike {
  saveData?: boolean;
  effectiveType?: string;
}

/**
 * True when the browser reports a data-saving or very slow connection, where
 * fetching code the user may never use costs them. Intent preloads (a hover
 * or focus on the trigger) still run there: the user is about to use it.
 * WebKit has no `navigator.connection`, so the iOS app reports a cellular,
 * hotspot or Low Data Mode connection itself.
 */
export function prefersReducedDataUse(): boolean {
  if (typeof window !== "undefined" && window.__orkestratorReducedDataUse === true) return true;
  if (typeof navigator === "undefined") return false;
  const connection = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  if (!connection) return false;
  return (
    connection.saveData === true ||
    connection.effectiveType === "slow-2g" ||
    connection.effectiveType === "2g"
  );
}

/**
 * Fetches `preloads` in order, one at a time, each in its own idle period
 * after the first paint, so the list never competes with the user's work.
 * A failed preload is ignored: the feature's own boundary meets the failure
 * again on first use and offers its reload. A connection that becomes limited
 * part way ends the list. Returns a stop for the owner.
 */
export function runIdlePreloads(preloads: readonly IdlePreload[]): () => void {
  if (preloads.length === 0 || prefersReducedDataUse()) return NOOP;
  let stopped = false;
  let cancelWait: () => void = NOOP;
  let index = 0;
  const scheduleStep = () => {
    cancelWait = whenIdle(() => {
      cancelWait = NOOP;
      if (stopped || prefersReducedDataUse()) return;
      const preload = preloads[index++];
      if (!preload) return;
      let settled: Promise<unknown>;
      try {
        settled = preload();
      } catch {
        settled = Promise.resolve();
      }
      void settled
        .catch(() => undefined)
        .then(() => {
          if (!stopped && index < preloads.length) scheduleStep();
        });
    });
  };
  cancelWait = afterNextPaint(() => {
    if (!stopped) scheduleStep();
  });
  return () => {
    stopped = true;
    cancelWait();
  };
}

/**
 * The handlers that start a trigger's preload on intent: the pointer arriving,
 * keyboard focus, or the press itself (which arrives before the click).
 */
export function intentPreloadHandlers(preload: IdlePreload): {
  onPointerEnter: () => void;
  onFocus: () => void;
  onPointerDown: () => void;
} {
  const start = () => void preload().catch(() => undefined);
  return { onPointerEnter: start, onFocus: start, onPointerDown: start };
}
