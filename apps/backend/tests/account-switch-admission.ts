/**
 * Bounds how many account-switch scenarios a worker runs actively at once.
 *
 * A scenario holds its slot from boot until its host reports `settling` (only
 * the duplicate-observation window is left) or ends, whichever comes first, so
 * the settle windows still overlap. Kept free of `bun:test` and of process
 * spawning so `account-switch-admission.test.ts` can drive it directly.
 */
export const ADMISSION_TIMEOUT_MESSAGE = "Timed out waiting to start account-switch scenario";

export interface ScenarioAdmission {
  /** Slots currently held. */
  readonly active: number;
  /**
   * Waits for a slot until `deadline`, then runs `work`. `release` frees the
   * slot early and is idempotent; the slot is freed when `work` settles anyway.
   * Rejects without calling `work` when no slot frees before the deadline.
   */
  run<T>(deadline: number, work: (release: () => void) => Promise<T>): Promise<T>;
}

export function createScenarioAdmission(
  limit: number,
  now: () => number = Date.now,
): ScenarioAdmission {
  const active = new Set<Promise<void>>();
  return {
    get active() {
      return active.size;
    },
    async run(deadline, work) {
      while (active.size >= limit) {
        const remaining = deadline - now();
        if (remaining <= 0) throw new Error(ADMISSION_TIMEOUT_MESSAGE);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
        });
        try {
          await Promise.race([...active, expired]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (now() >= deadline) throw new Error(ADMISSION_TIMEOUT_MESSAGE);
      const slot = Promise.withResolvers<void>();
      active.add(slot.promise);
      const release = () => {
        if (active.delete(slot.promise)) slot.resolve();
      };
      try {
        return await work(release);
      } finally {
        release();
      }
    },
  };
}
