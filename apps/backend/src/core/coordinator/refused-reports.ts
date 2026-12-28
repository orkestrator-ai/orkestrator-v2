import {
  AgentMailError,
  isNoRoomCode,
  refusedForRoom,
  wasAlreadySent,
} from "@orkestrator/protocol/agent-mail";
import {
  COORDINATOR_MAIL_ADDRESS,
  coordinatorIdFromRuntimeId,
  type CoordinatorRefusedReport,
  type CoordinatorWorkflowAssociation,
} from "@orkestrator/protocol/coordinator";
import { createLogger, logErrorKind } from "@orkestrator/protocol/logger";
import type { StorageService } from "../storage/index.js";
import { CONVERSATION_LIMIT_MESSAGE } from "./conversation-records.js";

/**
 * Wakes and worker reports agent mail had no room for. Nothing is lost while
 * the store or the coordinator's mailbox is full: a wake stays owed, and a
 * report waits on the delegation it answers, until both can be sent.
 */

const log = createLogger("coordinator");

/** Reports one delegation keeps. A worker is asked for exactly one. */
const MAX_REFUSED_REPORTS = 3;

/**
 * A wake failure that is a state which passes, not a fault of this delegation:
 * no room for mail, messaging turned off, or no room to open a main. Such a
 * wake is held and retried, because it is owed again as soon as that changes.
 */
export function wakeIsHeld(error: unknown): boolean {
  if (refusedForRoom(error)) return true;
  return error instanceof AgentMailError
    ? error.code === "messaging-disabled"
    : error instanceof Error && error.message === CONVERSATION_LIMIT_MESSAGE;
}

/** Whether an earlier version gave up on this wake only for lack of room, so it is still owed. */
export function retiredForRoom(retirement: { kind: string }): boolean {
  return isNoRoomCode(retirement.kind);
}

/** The records as clients read them: a report's text is mail, not workflow state. */
export function withoutRefusedReports(
  workflows: CoordinatorWorkflowAssociation[],
): CoordinatorWorkflowAssociation[] {
  return workflows.map((item) => {
    if (!item.delegation?.refusedReports) return item;
    const { refusedReports: _refusedReports, ...delegation } = item.delegation;
    return { ...item, delegation };
  });
}

/**
 * Keep a worker's report its coordinator's mail had no room for. False when
 * nobody is owed one: this worker has no open request from that coordinator,
 * or has already left as many as a request keeps.
 */
export async function keepRefusedReport(
  storage: Pick<StorageService, "coordinators">,
  worker: { environmentId: string; tabId: string },
  report: Omit<CoordinatorRefusedReport, "at">,
): Promise<boolean> {
  const isFor = (item: CoordinatorWorkflowAssociation) =>
    !item.nodeId &&
    item.resourceId === worker.environmentId &&
    item.delegation?.workerTabId === worker.tabId &&
    (report.toEnvironmentId === COORDINATOR_MAIL_ADDRESS ||
      coordinatorIdFromRuntimeId(report.toEnvironmentId) === item.coordinatorId);
  const coordinators = storage.coordinators;
  const owed =
    (await coordinators.listOpenCoordinatorDelegations()).find(isFor) ??
    (await coordinators.listUnwokenCoordinatorDelegations()).find(isFor);
  if (!owed) return false;
  let kept = false;
  await coordinators.updateCoordinatorWorkflowAssociation(owed.id, (current) => {
    if (!current.delegation || current.delegation.wokenAt) return false;
    const reports = current.delegation.refusedReports ?? [];
    kept = reports.some(({ requestId }) => requestId === report.requestId);
    if (kept || reports.length >= MAX_REFUSED_REPORTS) return false;
    kept = true;
    current.delegation = {
      ...current.delegation,
      refusedReports: [...reports, { ...report, at: new Date().toISOString() }],
    };
    return true;
  });
  return kept;
}

/**
 * Send the reports kept for a finished request, as the worker and under its
 * own request ids, so a retry the worker makes itself is the same message.
 * Throws while they still cannot be sent. True when one reached the
 * coordinator and is therefore its wake; false when none can any more, so the
 * ordinary notice is owed.
 */
export async function sendRefusedReports(
  storage: Pick<StorageService, "sendAgentMail">,
  association: CoordinatorWorkflowAssociation,
): Promise<boolean> {
  const { delegation } = association;
  let reached = false;
  for (const { at: _at, ...report } of delegation?.refusedReports ?? []) {
    try {
      await storage.sendAgentMail(
        {
          kind: "tab",
          environmentId: association.resourceId,
          projectId: association.projectId,
          tabId: delegation!.workerTabId,
        },
        report,
      );
      reached = true;
    } catch (error) {
      if (wakeIsHeld(error)) throw error;
      if (wasAlreadySent(error)) {
        reached = true;
        continue;
      }
      // Its tab or the conversation it named is gone.
      log.warn("delegation.report-unsendable", {
        associationId: association.id,
        kind: logErrorKind(error),
      });
    }
  }
  return reached;
}
