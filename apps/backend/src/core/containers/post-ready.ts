/**
 * Independent steps a container start runs once its boot is ready
 * (efficiency report D-1, plan item 2002). They used to run one after
 * another; none reads another's result, so they now run together.
 */
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("docker");

/** One named step; best-effort steps catch their own failures. */
export type PostReadyGroup = readonly [name: string, run: () => Promise<unknown>];

/**
 * Runs every group at once and waits for all of them, so a failing group
 * never stops or hides another's work. Rejects with the first failure in
 * list order (the one the serial order would have reported) after every
 * group has settled; any later failure is logged by name.
 */
export async function runPostReadyGroups(groups: readonly PostReadyGroup[]): Promise<void> {
  const outcomes = await Promise.allSettled(groups.map(([, run]) => run()));
  let first: { error: unknown } | undefined;
  outcomes.forEach((outcome, index) => {
    if (outcome.status !== "rejected") return;
    if (!first) {
      first = { error: outcome.reason };
      return;
    }
    log.warn("start.post-ready-failed", {
      group: groups[index]![0],
      error: formatLogError(outcome.reason),
    });
  });
  if (first) throw first.error;
}
