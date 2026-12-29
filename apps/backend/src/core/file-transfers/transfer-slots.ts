import { transient } from "./errors.js";

/** Large transfers one machine takes part in at once; the rest wait their turn. */
const LARGE_PER_MACHINE = 3;
/** Small ones have places of their own, so that a large one never holds them up. */
const SMALL_PER_MACHINE = 12;
const SMALL_BYTES = 64 * 1024 * 1024;

interface Waiting {
  machines: string[];
  lane: "large" | "small";
  enter(): void;
}

/** Shares each machine between the transfers it takes part in, first come first served. */
export class TransferSlots {
  private readonly used = new Map<string, number>();
  private waiting: Waiting[] = [];

  private free(machines: readonly string[], lane: Waiting["lane"]): boolean {
    const limit = lane === "large" ? LARGE_PER_MACHINE : SMALL_PER_MACHINE;
    return machines.every((id) => (this.used.get(`${lane}/${id}`) ?? 0) < limit);
  }

  private take(machines: readonly string[], lane: Waiting["lane"]): () => void {
    const change = (by: number) => {
      for (const id of machines) {
        const key = `${lane}/${id}`;
        this.used.set(key, (this.used.get(key) ?? 0) + by);
      }
    };
    change(1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      change(-1);
      const still: Waiting[] = [];
      for (const each of this.waiting)
        if (this.free(each.machines, each.lane)) each.enter();
        else still.push(each);
      this.waiting = still;
    };
  }

  tryAcquire(machines: readonly string[], bytes: number): (() => void) | null {
    const unique = Array.from(new Set(machines));
    const lane = bytes > SMALL_BYTES ? "large" : "small";
    return this.free(unique, lane) ? this.take(unique, lane) : null;
  }

  acquire(machines: readonly string[], bytes: number, signal: AbortSignal): Promise<() => void> {
    const now = this.tryAcquire(machines, bytes);
    if (now) return Promise.resolve(now);
    const unique = Array.from(new Set(machines));
    const lane = bytes > SMALL_BYTES ? "large" : "small";
    return new Promise((resolve, reject) => {
      const entry: Waiting = {
        machines: unique,
        lane,
        enter: () => {
          signal.removeEventListener("abort", abort);
          resolve(this.take(unique, lane));
        },
      };
      const abort = () => {
        this.waiting = this.waiting.filter((each) => each !== entry);
        reject(transient("stopped", "The transfer was stopped."));
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiting.push(entry);
    });
  }
}
