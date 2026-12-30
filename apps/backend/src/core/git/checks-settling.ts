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
/**
 * How long one call may work and wait together. Providers give up on a tool call
 * after about a minute, and a merge must not go out after its caller gave up.
 */
export const CHECKS_SETTLE_CALL_MS = 50_000;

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

/** Milliseconds, or null for no time and for one no clock difference explains. */
function usableTime(at: unknown, now: number): number | null {
  const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
  return Number.isFinite(time) && time - now <= MAX_CLOCK_DIFFERENCE_MS ? time : null;
}

/**
 * The newest of GitHub's times that says something about `now`; null without
 * one. An unusable time is passed over, so it cannot hide a job that just ended.
 */
export function latestCheckAt(times: readonly unknown[], now: number): string | null {
  let latest: { at: string; time: number } | null = null;
  for (const at of times) {
    const time = usableTime(at, now);
    if (time !== null && (!latest || time > latest.time)) latest = { at: at as string, time };
  }
  return latest?.at ?? null;
}

/**
 * How long another check may still appear after the last one finished at
 * `latestAt`; 0 when none. `now` is the time right before the checks were asked
 * for: a later one would count a wait during which nobody looked.
 */
export function checksSettleWait(latestAt: string | null, now: number): number {
  const time = usableTime(latestAt, now);
  return time === null ? 0 : Math.max(0, CHECKS_SETTLE_MS - Math.max(0, now - time));
}

/**
 * Runs `work` again after each such wait, as long as the next wait still ends
 * within `CHECKS_SETTLE_CALL_MS`. Then the caller is told to ask again.
 */
export async function retryWhileChecksSettle<T>(
  work: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = Bun.sleep,
): Promise<T> {
  let used = 0;
  for (;;) {
    const startedAt = performance.now();
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof ChecksUnsettledError)) throw error;
      used += performance.now() - startedAt + error.waitMs;
      if (used > CHECKS_SETTLE_CALL_MS)
        throw new ChecksUnsettledError(
          `Not merged yet: ${error.message} Nothing was sent to GitHub. Ask for the merge again in ${Math.ceil(error.waitMs / 1000)} seconds; repeating it is safe.`,
          error.waitMs,
        );
      await sleep(error.waitMs);
    }
  }
}
