/**
 * Coalesces concurrent observations of the same thing (who listens on a port)
 * without ever handing a caller an observation that began before it asked.
 *
 * A caller joins a run only in the synchronous turn that started it: every
 * caller in that turn was triggered by an event the backend had already
 * received when the run began. A caller in a later turn may be reacting to
 * something that happened after the run looked (a dev server restarted), so
 * it waits for that run to settle and shares the next one with every other
 * caller that arrived meanwhile. At most one run per key is active and one
 * more is queued.
 */
export class FreshCoalescer<T> {
  private readonly running = new Map<string, { promise: Promise<T>; joinable: boolean }>();
  private readonly queued = new Map<string, Promise<T>>();

  run(key: string, work: () => Promise<T>): Promise<T> {
    const current = this.running.get(key);
    if (!current) return this.start(key, work);
    if (current.joinable) return current.promise;
    const pending = this.queued.get(key);
    if (pending) return pending;
    const next = current.promise
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (this.queued.get(key) === next) this.queued.delete(key);
        return this.run(key, work);
      });
    this.queued.set(key, next);
    return next;
  }

  private start(key: string, work: () => Promise<T>): Promise<T> {
    const promise: Promise<T> = work().finally(() => {
      if (this.running.get(key)?.promise === promise) this.running.delete(key);
    });
    const entry = { promise, joinable: true };
    this.running.set(key, entry);
    // Microtasks run before the event loop delivers any new I/O.
    queueMicrotask(() => {
      entry.joinable = false;
    });
    return entry.promise;
  }
}
