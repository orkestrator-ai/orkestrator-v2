/**
 * Holds every timeout of exactly `delayMs` until `elapse()`, and leaves all
 * others (the read coordinator's, Testing Library's) real, so a test can pass
 * one known delay without waiting for it. Call `restore()` when done.
 */
export function holdTimeouts(delayMs: number) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const held = new Map<number, () => void>();
  let nextHandle = -1;
  globalThis.setTimeout = ((handler: () => void, delay?: number, ...args: unknown[]) => {
    if (delay !== delayMs) return realSetTimeout(handler, delay, ...args);
    const handle = nextHandle--;
    held.set(handle, handler);
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: number) => {
    if (typeof handle === "number" && held.delete(handle)) return;
    realClearTimeout(handle);
  }) as unknown as typeof clearTimeout;
  return {
    /** The delay has passed for everything held so far. */
    elapse: () => {
      const due = Array.from(held.values());
      held.clear();
      for (const handler of due) handler();
    },
    pending: () => held.size,
    restore: () => {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}
