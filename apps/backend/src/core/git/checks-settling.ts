/**
 * The gap between two dependent CI jobs. GitHub lists a job only once the jobs
 * it needs have ended, so for a moment every listed check has passed while the
 * next one is still to come. Every merge that needs GitHub's checks waits that
 * moment out, counted from the last check that finished: a coordinator's own
 * merge and an approved AGENTS.md update through `readReadyMerge`, Auto-merge
 * through `assertChecksSettled` (`commands/merge-checks.ts`).
 *
 * Nobody has to act on it: the coordinator's merge waits in the call
 * (`retryWhileChecksSettle`), the other two try again by themselves.
 */

/** Long enough for GitHub to list the next job, and for a small clock difference. */
export const CHECKS_SETTLE_MS = 45_000;
/**
 * An app may report any finish time. One further ahead than clocks differ says
 * nothing about now, and must not hold a merge until that day.
 */
const MAX_CLOCK_DIFFERENCE_MS = 5 * 60_000;
/** Jobs that end one after another each start the wait again; then the caller is told. */
const SETTLE_ATTEMPTS = 5;

/** The checks may not all be listed, or have not all passed: nothing failed, so try again. */
export class ChecksUnsettledError extends Error {
  constructor(
    message = "GitHub's checks passed only just now, and a job that depends on them may not be listed yet.",
    /** When trying again makes sense. */
    readonly waitMs = CHECKS_SETTLE_MS,
  ) {
    super(message);
  }
}

/** The newest of GitHub's UTC times, which sort as text; null without one. */
export function latestCheckAt(times: readonly unknown[]): string | null {
  return (
    times.reduce<string>(
      (newest, at) => (typeof at === "string" && at > newest ? at : newest),
      "",
    ) || null
  );
}

/** How long another check may still appear after the last one finished at `latestAt`; 0 when none. */
export function checksSettleWait(latestAt: string | null, now: number): number {
  const age = now - Date.parse(latestAt ?? "");
  if (!Number.isFinite(age) || age < -MAX_CLOCK_DIFFERENCE_MS) return 0;
  return Math.max(0, CHECKS_SETTLE_MS - Math.max(0, age));
}

/** Runs `work` again after each such wait, a bounded number of times. */
export async function retryWhileChecksSettle<T>(
  work: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = Bun.sleep,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof ChecksUnsettledError) || attempt >= SETTLE_ATTEMPTS) throw error;
      await sleep(error.waitMs);
    }
  }
}
