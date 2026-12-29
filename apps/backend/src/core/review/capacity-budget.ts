/**
 * How long the commands of one validation run may wait for the machine.
 * Self-contained: the validation worker embeds its source.
 *
 * Each command may wait for the whole limit. Once one has, the machine is known
 * to be full, and the rest of the run shares one short allowance instead of
 * waiting for the limit in turn. After that a command only takes what is free
 * when it asks.
 */
export function createCapacityBudget(options: {
  /** The longest one command waits. */
  limitMs: number;
  /** Tests: the wall clock the waits are measured on. */
  now?: () => number;
}) {
  const now = options.now ?? (() => Date.now());
  const { limitMs } = options;
  // What the rest of the run shares once a wait ran out.
  const sharedMs = Math.min(limitMs, 60000);
  // A cooperative runner between two groups, or just started, is queued for a
  // moment even when there is room. That is not yet a wait.
  const momentMs = Math.min(limitMs, 5000);
  let endsAt: number | undefined;
  return {
    /** One command waited in vain. Only the first starts the shared allowance. */
    expire(): void {
      endsAt ??= now() + sharedMs;
    },
    /** Whether a command that has waited since `since` gives up. */
    isOver(since: number): boolean {
      return now() - since >= limitMs || (endsAt !== undefined && now() >= endsAt);
    },
    /** What a cooperative runner that starts now may let its groups wait. */
    remainingMs(): number {
      // It reads zero as "not set", and needs a moment to ask at all.
      return endsAt === undefined
        ? limitMs
        : Math.max(1000, Math.min(limitMs, Math.floor(endsAt - now())));
    },
    /**
     * Whether a cooperative runner is to stop waiting. `waitingSince` is when
     * it was first seen with every group queued, undefined while one runs: a
     * running group is never cut off, however long the others waited.
     */
    isCooperativeOver(waitingSince: number | undefined, queuedMs: number): boolean {
      if (waitingSince === undefined) return false;
      return (
        queuedMs >= limitMs ||
        (endsAt !== undefined && now() >= Math.max(endsAt, waitingSince + momentMs))
      );
    },
  };
}
