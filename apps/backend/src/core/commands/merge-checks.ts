/**
 * GitHub's checks right before an Auto-merge is sent. The PR monitor's reading
 * that started the merge can be a minute old and carries no finish times, so
 * this asks once more, with the same `gh` read the monitor uses.
 */
import { ChecksUnsettledError, checksSettleWait } from "../git/index.js";
import { getPrMonitorCheckRequest, parsePrMonitorCheckRollup } from "./pr-monitor.js";
import type { GhCliRunner } from "./review.js";

/** Throws `ChecksUnsettledError` unless every check passed and no further one may still appear. */
export async function assertChecksSettled(
  prUrl: string,
  runGh: GhCliRunner,
  expectedHeadSha: string | undefined,
  now = Date.now(),
): Promise<void> {
  const stdout = await runGh(getPrMonitorCheckRequest(prUrl).args, 30_000);
  const { summary, latestAt } = parsePrMonitorCheckRollup(stdout, expectedHeadSha);
  if (summary.passed < summary.total)
    throw new ChecksUnsettledError("GitHub checks are failing or pending.");
  const waitMs = checksSettleWait(latestAt, now);
  if (waitMs > 0) throw new ChecksUnsettledError(undefined, waitMs);
}
