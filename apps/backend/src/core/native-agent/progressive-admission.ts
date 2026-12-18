import { NATIVE_AGENT_READ_OVERLOADED } from "@orkestrator/protocol/native-agent";
import { ProviderUnavailableError } from "./service-shared.js";
import { monotonicMs } from "./progressive-metrics.js";

const MAX_SOURCES = 8;
const MAX_QUEUE = 64;
const MAX_QUEUE_BYTES = 256 * 1024;
const WAIT_MS = 1000;

const cancellations = new WeakSet<Error>();

/**
 * A read refused because its request stopped (shutdown, environment removal),
 * as opposed to a provider failure. Drain waiters swallow provider failures but
 * must propagate this, or they would start new source work after the stop.
 */
export function progressiveReadCancelled(): ProviderUnavailableError {
  const error = new ProviderUnavailableError("Native agent read stopped");
  cancellations.add(error);
  return error;
}

export function isProgressiveReadCancelled(error: unknown): boolean {
  return error instanceof Error && cancellations.has(error);
}

type Limit = "source" | "keyWaiters" | "totalWaiters" | "queue" | "deadline" | "observerQueue";
type Slot = { domain: "transcript" | "state" | "action"; started: number };
type Waiting = {
  promise: Promise<unknown>;
  sessionKey: string;
  bytes: number;
  until: number;
  timer: ReturnType<typeof setTimeout>;
  start(): void;
  reject(error: Error): void;
};

/** One slot per distinct source. Only bounded, content-free samples leave this scheduler. */
export class ProgressiveAdmission {
  private readonly slots = new Map<string, Slot>();
  private readonly waiting = new Map<string, Waiting>();
  private bytes = 0;
  private readonly limits: Record<Limit, number> = {
    source: 0,
    keyWaiters: 0,
    totalWaiters: 0,
    queue: 0,
    deadline: 0,
    observerQueue: 0,
  };
  private readonly recent: {
    limit: Limit;
    at: number;
    slots: ReturnType<ProgressiveAdmission["ages"]>;
  }[] = [];

  constructor(
    private readonly visible: (session: string) => boolean,
    private readonly now = monotonicMs,
    /** Finished slots held for a follow-up read; they count as busy. */
    private readonly reserved: () => number = () => 0,
  ) {}

  private ages() {
    const now = this.now();
    return Array.from(this.slots.values(), ({ domain, started }) => ({
      domain,
      ageMs: Math.max(0, Math.round(now - started)),
    }));
  }

  diagnostics() {
    return {
      limits: { ...this.limits },
      queued: this.waiting.size,
      slots: this.ages(),
      recent: this.recent.slice(),
    };
  }

  private record(limit: Limit) {
    this.limits[limit]++;
    if (this.recent.length >= 32) this.recent.shift();
    this.recent.push({ limit, at: Date.now(), slots: this.ages() });
  }

  overload(limit: Limit) {
    this.record(limit);
    return new ProviderUnavailableError(
      limit === "observerQueue"
        ? "Native agent observation is overloaded"
        : NATIVE_AGENT_READ_OVERLOADED,
    );
  }

  get busy() {
    return this.slots.size;
  }

  start(key: string) {
    const suffix = key.split("\0progressive-v1\0").at(-1) ?? "";
    this.slots.set(key, {
      domain: suffix.startsWith("transcript:")
        ? "transcript"
        : suffix.startsWith("mcp-action:")
          ? "action"
          : "state",
      started: this.now(),
    });
  }

  get full() {
    return this.busy + this.reserved() >= MAX_SOURCES;
  }

  // The caller joins duplicates through the normal waiter limits. A queued
  // request holds only the read closure and bounded keys, never a result.
  pending(key: string) {
    return this.waiting.get(key)?.promise;
  }

  enqueue<T>(key: string, sessionKey: string, run: () => Promise<T>): Promise<T> {
    this.record("source");
    const bytes = 2 * (key.length + sessionKey.length);
    if (this.waiting.size >= MAX_QUEUE || this.bytes + bytes > MAX_QUEUE_BYTES)
      return Promise.reject(this.overload("queue"));
    const deferred = Promise.withResolvers<T>();
    const entry: Waiting = {
      promise: deferred.promise,
      sessionKey,
      bytes,
      until: this.now() + WAIT_MS,
      timer: setTimeout(() => {
        if (this.remove(key)) deferred.reject(this.overload("deadline"));
      }, WAIT_MS),
      start: () => {
        try {
          deferred.resolve(run());
        } catch (error) {
          deferred.reject(error);
        }
      },
      reject: deferred.reject,
    };
    this.bytes += bytes;
    this.waiting.set(key, entry);
    return deferred.promise;
  }

  private remove(key: string) {
    const item = this.waiting.get(key);
    if (item) {
      clearTimeout(item.timer);
      this.bytes -= item.bytes;
      this.waiting.delete(key);
    }
    return item;
  }

  finish(key: string) {
    if (this.release(key)) this.drain();
  }

  /** Free a source slot without admitting queued work; follow with {@link drain}. */
  release(key: string) {
    return this.slots.delete(key);
  }

  drain() {
    // FIFO within a priority. Promote older work halfway to expiry so a
    // continuous stream of active views cannot starve other sessions.
    while (!this.full && this.waiting.size) {
      const now = this.now();
      const entries = Array.from(this.waiting);
      const [next] =
        entries.find(
          ([, item]) => item.until - now <= WAIT_MS / 2 || this.visible(item.sessionKey),
        ) ?? entries[0]!;
      const item = this.remove(next)!;
      if (now >= item.until) item.reject(this.overload("deadline"));
      else item.start();
    }
  }

  cancel(sessionKey?: string) {
    for (const [key, item] of Array.from(this.waiting)) {
      if (sessionKey !== undefined && item.sessionKey !== sessionKey) continue;
      this.remove(key);
      item.reject(progressiveReadCancelled());
    }
  }

  clear() {
    this.cancel();
    this.slots.clear();
    this.recent.length = 0;
    for (const key of Object.keys(this.limits) as Limit[]) this.limits[key] = 0;
  }
}
