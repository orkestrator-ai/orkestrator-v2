import type { BackendId } from "@orkestrator/protocol/federation";

/**
 * The HTTP requests this window spends on deletions on other machines. A
 * plain-HTTP browser allows about six connections per origin and the window's
 * event streams hold two or more (docs/architecture/remote-gateway.md,
 * "Browser connection capacity"), so approvals and the reads that follow a
 * deletion have at most this many open together.
 */
const MAX_CONNECTIONS = 2;

/**
 * Runs one job at a time for each key and `limit` jobs in all. Keys take
 * turns: a free place goes to the job whose keys have waited longest. A job
 * can give its place back before it ends (`release`, safe to repeat), and has
 * to before it waits for another place.
 */
export function createSlots(limit: number) {
  const busy = new Set<string>();
  const lastStart = new Map<string, number>();
  let active = 0;
  let starts = 0;
  let waiting: Array<{ keys: string[]; start: () => void }> = [];
  const startNext = () => {
    while (active < limit) {
      const last = (job: { keys: string[] }) =>
        Math.max(0, ...job.keys.map((key) => lastStart.get(key) ?? 0));
      const [job] = waiting
        .filter(({ keys }) => !keys.some((key) => busy.has(key)))
        .sort((a, b) => last(a) - last(b));
      if (!job) return;
      waiting = waiting.filter((entry) => entry !== job);
      active += 1;
      starts += 1;
      for (const key of job.keys) {
        busy.add(key);
        lastStart.set(key, starts);
      }
      job.start();
    }
  };
  return async <T>(keys: string[], run: (release: () => void) => Promise<T>): Promise<T> => {
    await new Promise<void>((start) => {
      waiting.push({ keys, start });
      startNext();
    });
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      active -= 1;
      for (const key of keys) busy.delete(key);
      startNext();
    };
    try {
      return await run(release);
    } finally {
      release();
    }
  };
}

/** Shared by everything in this window: a later popup or selection waits its turn too. */
export const inDeletionSlot = createSlots(MAX_CONNECTIONS);

/**
 * One short read about a deletion, from `machine` or from the command node.
 * One machine is asked one thing at a time, so one that does not answer
 * leaves the other place to the rest.
 */
export function readInSlot<T>(machine: BackendId | undefined, read: () => Promise<T>): Promise<T> {
  return inDeletionSlot([`read:${machine ?? ""}`], read);
}
