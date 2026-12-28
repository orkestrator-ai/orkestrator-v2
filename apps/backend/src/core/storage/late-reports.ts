import type {
  CoordinatorDelegation,
  CoordinatorWorkflowAssociation,
} from "@orkestrator/protocol/coordinator";

/**
 * What a delegation's record says about reports that reach its coordinator
 * late: those agent mail had no room for (`refusedReports`), and those still
 * in another node's outbox.
 */

/** A delegation's record without the reports it kept, once nothing more is owed for it. */
export function withoutKeptReports(delegation: CoordinatorDelegation): CoordinatorDelegation {
  const {
    refusedReports: _refusedReports,
    refusedReportSent: _refusedReportSent,
    ...rest
  } = delegation;
  return rest;
}

interface WokenOptions {
  /** Refuse while a kept report is on the record: nothing sends it once this is stamped. */
  unlessReportWaits?: boolean;
  /** The worker's report waits in its node's outbox, up to this item, and is the wake from there. */
  outboxWaitingThrough?: number;
}

/**
 * The delegation with its wake delivered, so a retry after a crash cannot send
 * a second one. Null when `unlessReportWaits` and a report is still kept: one
 * kept since the wake pass read the record was promised to the coordinator.
 */
export function wokenDelegation(
  delegation: CoordinatorDelegation,
  { unlessReportWaits, outboxWaitingThrough }: WokenOptions,
): CoordinatorDelegation | null {
  if (unlessReportWaits && delegation.refusedReports?.length) return null;
  return {
    ...withoutKeptReports(delegation),
    wokenAt: new Date().toISOString(),
    ...(outboxWaitingThrough !== undefined ? { outboxWaitingThrough } : {}),
  };
}

/**
 * The last item of its node's outbox that answers a request made to this
 * worker before the one `association` opens now, if any still waited there
 * when that request closed. The mail store does not hold those for the new
 * request.
 */
export function earlierOutboxThrough(
  workflows: readonly CoordinatorWorkflowAssociation[],
  association: CoordinatorWorkflowAssociation,
  workerTabId: string,
): Pick<CoordinatorDelegation, "earlierOutboxThrough"> {
  if (association.nodeId === undefined) return {};
  let through = 0;
  for (const { delegation, ...item } of workflows) {
    if (
      item.nodeId !== association.nodeId ||
      item.coordinatorId !== association.coordinatorId ||
      item.resourceId !== association.resourceId ||
      delegation?.workerTabId !== workerTabId
    )
      continue;
    through = Math.max(
      through,
      delegation.outboxWaitingThrough ?? 0,
      delegation.earlierOutboxThrough ?? 0,
    );
  }
  return through > 0 ? { earlierOutboxThrough: through } : {};
}
