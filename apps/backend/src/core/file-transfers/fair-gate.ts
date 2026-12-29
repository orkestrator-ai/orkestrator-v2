import { transient } from "./errors.js";

/** A request waits this long for its turn before the caller is asked to slow down. */
const MAX_WAIT_MS = 10_000;

/**
 * Bounds the data requests this machine serves at once. Waiting transfers
 * take turns, so one with many requests cannot hold back the others.
 */
export class FairGate {
  private active = 0;
  private readonly waiting = new Map<string, Array<() => void>>();

  constructor(
    private readonly limit: number,
    private readonly maxWaiting = limit * 4,
  ) {}

  async run<T>(key: string, work: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await this.turn(key);
    else this.active += 1;
    try {
      return await work();
    } finally {
      this.next();
    }
  }

  private turn(key: string): Promise<void> {
    let queued = 0;
    for (const queue of this.waiting.values()) queued += queue.length;
    if (queued >= this.maxWaiting) throw busy();
    return new Promise((resolve, reject) => {
      const queue = this.waiting.get(key) ?? [];
      this.waiting.set(key, queue);
      const enter = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const at = queue.indexOf(enter);
        if (at >= 0) queue.splice(at, 1);
        if (queue.length === 0 && this.waiting.get(key) === queue) this.waiting.delete(key);
        reject(busy());
      }, MAX_WAIT_MS);
      queue.push(enter);
    });
  }

  /** Hands the free place to the transfer that waited longest since its last turn. */
  private next(): void {
    for (const [key, queue] of this.waiting) {
      const enter = queue.shift();
      this.waiting.delete(key);
      if (queue.length > 0) this.waiting.set(key, queue);
      if (enter) return enter();
    }
    this.active -= 1;
  }
}

function busy() {
  return transient("busy", "The other machine is busy with other transfers.");
}
