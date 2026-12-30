/**
 * Deterministic time for recurring-work tests and the baseline harness.
 *
 * One manual clock drives both the monotonic `now()` the scheduler and
 * services read and the timers they arm. {@link ManualTime.advance} fires due
 * callbacks in due order, moving the clock to each one's due time first, and
 * drains microtasks between them so promise continuations observe the time
 * they would have in production. Nothing here sleeps.
 */

type ManualTimer = {
  id: number;
  dueAt: number;
  callback: () => void;
  intervalMs: number | null;
};

export class ManualTime {
  private current: number;
  private readonly timers = new Map<number, ManualTimer>();
  private nextId = 1;

  constructor(start = 0) {
    this.current = start;
  }

  readonly now = (): number => this.current;

  /** Timer factory in the recurring scheduler's `{ set, clear }` shape. */
  readonly timerFactory: {
    set(callback: () => void, delayMs: number): unknown;
    clear(handle: unknown): void;
  } = {
    set: (callback, delayMs) => this.setTimeout(callback, delayMs),
    clear: (handle) => this.clear(handle),
  };

  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.timers.set(id, {
      id,
      dueAt: this.current + Math.max(0, delayMs),
      callback,
      intervalMs: null,
    });
    return id;
  }

  setInterval(callback: () => void, intervalMs: number): number {
    const id = this.nextId++;
    const period = Math.max(1, intervalMs);
    this.timers.set(id, { id, dueAt: this.current + period, callback, intervalMs: period });
    return id;
  }

  clear(handle: unknown): void {
    if (typeof handle === "number") this.timers.delete(handle);
  }

  get pendingTimers(): number {
    return this.timers.size;
  }

  /**
   * Advances the clock by `ms`, firing every timer that falls due on the way
   * (including ones armed by earlier callbacks), with microtasks drained after
   * each callback.
   */
  async advance(ms: number): Promise<void> {
    const target = this.current + Math.max(0, ms);
    while (true) {
      // Continuations queued before this call (a resolved gate, a settled
      // run) arm their timers at the current time, as they would in production.
      await flushMicrotasks();
      const next = this.earliest();
      if (!next || next.dueAt > target) break;
      this.current = Math.max(this.current, next.dueAt);
      if (next.intervalMs === null) this.timers.delete(next.id);
      else next.dueAt += next.intervalMs;
      next.callback();
      await flushMicrotasks();
    }
    this.current = target;
    await flushMicrotasks();
  }

  /**
   * Moves the clock without firing timers, as a suspended host would; the
   * next {@link advance} (even by 0) fires everything that became overdue.
   */
  jump(ms: number): void {
    this.current += Math.max(0, ms);
  }

  private earliest(): ManualTimer | undefined {
    let best: ManualTimer | undefined;
    for (const timer of this.timers.values()) {
      if (!best || timer.dueAt < best.dueAt || (timer.dueAt === best.dueAt && timer.id < best.id)) {
        best = timer;
      }
    }
    return best;
  }
}

/** Lets queued promise continuations run. Bounded; uses no timers. */
export async function flushMicrotasks(rounds = 50): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
  settled: boolean;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const result: Deferred<T> = {
    promise: new Promise<T>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    }),
    resolve: (value) => {
      result.settled = true;
      resolve(value);
    },
    reject: (error) => {
      result.settled = true;
      reject(error);
    },
    settled: false,
  };
  return result;
}

/**
 * How long real work may stay in flight before {@link settleKeyedWork} calls it
 * hung: a watchdog below the 60 s test budget, not a speed check.
 */
const SETTLE_HANG_MS = 30_000;

/**
 * Settles keyed workflow work that mixes a manual scheduler clock with real
 * storage I/O: fires what is due now, then yields to the event loop until no
 * run is in flight for two consecutive checks. It never advances time, and it
 * throws when a run is still in flight after {@link SETTLE_HANG_MS}: going on
 * without it would advance the manual clock past work the disk is still doing.
 */
export async function settleKeyedWork(
  time: ManualTime,
  owners: readonly { schedulingStatus(): { inFlight: number } | null }[],
  options: { allowInFlight?: number } = {},
): Promise<void> {
  // Runs a test deliberately holds open (a hung provider) do not count.
  const allowed = options.allowInFlight ?? 0;
  const hungAt = performance.now() + SETTLE_HANG_MS;
  let quiet = 0;
  while (quiet < 2) {
    await time.advance(0);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const inFlight = owners.reduce(
      (sum, owner) => sum + (owner.schedulingStatus()?.inFlight ?? 0),
      0,
    );
    quiet = inFlight > allowed ? 0 : quiet + 1;
    if (quiet === 0 && performance.now() >= hungAt) {
      throw new Error(`${inFlight} run(s) still in flight, ${allowed} allowed`);
    }
  }
}

/** Advances a manual clock in steps, settling real I/O between them. */
export async function advanceKeyedWork(
  time: ManualTime,
  owners: readonly { schedulingStatus(): { inFlight: number } | null }[],
  totalMs: number,
  stepMs = 250,
  options: { allowInFlight?: number } = {},
): Promise<void> {
  await settleKeyedWork(time, owners, options);
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    await time.advance(Math.min(stepMs, totalMs - elapsed));
    await settleKeyedWork(time, owners, options);
  }
}
