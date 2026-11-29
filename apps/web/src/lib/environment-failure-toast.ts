import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedSlot } from "@/lib/node-scope-slots";

type Reporter = "lifecycle" | "pipeline";

const MAX_UNPAIRED_REPORTS = 256;
const unpairedReports = defineScopedSlot(
  "environment-failure-toast",
  () => new Map<string, Reporter>(),
);

/**
 * Setup failure reaches the window through two independent projections.
 * The first reporter to see it owns the toast and the second consumes its
 * claim. A single reporter can still see distinct failures on later attempts.
 */
export function claimEnvironmentFailureToast(
  scope: NodeScope,
  environmentId: string,
  reporter: Reporter,
): boolean {
  const reports = unpairedReports(scope);
  const previous = reports.get(environmentId);
  reports.delete(environmentId);
  if (previous && previous !== reporter) return false;

  reports.set(environmentId, reporter);
  const oldest = reports.keys().next().value;
  if (reports.size > MAX_UNPAIRED_REPORTS && oldest !== undefined) reports.delete(oldest);
  return true;
}

export function resetEnvironmentFailureToast(scope: NodeScope, environmentId: string): void {
  unpairedReports(scope).delete(environmentId);
}
