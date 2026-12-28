import {
  AgentMailError,
  isNoRoomCode,
  refusedForRoom,
  wasAlreadyDelivered,
  type AgentMailRefusalCode,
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
    if (!item.delegation?.refusedReports && !item.delegation?.refusedReportSent) return item;
    const {
      refusedReports: _refusedReports,
      refusedReportSent: _refusedReportSent,
      ...delegation
    } = item.delegation;
    return { ...item, delegation };
  });
}

type WorkerAddress = { environmentId: string; tabId: string };
/** What a worker asked to send: `toEnvironmentId` and `toTabId` are absent on a reply. */
type ReportRequest = Pick<
  CoordinatorRefusedReport,
  "requestId" | "subject" | "body" | "replyToMessageId"
> &
  Partial<Pick<CoordinatorRefusedReport, "toEnvironmentId" | "toTabId">>;

/** The same normal form the mail store matches a retry by. */
function normalized<T extends ReportRequest>(report: T): T {
  const { subject: given, ...rest } = report;
  const subject = given?.trim();
  return {
    ...rest,
    requestId: report.requestId.trim(),
    ...(subject ? { subject } : {}),
  } as T;
}

function sameReport(kept: CoordinatorRefusedReport, report: ReportRequest): boolean {
  return (
    kept.body === report.body &&
    kept.subject === report.subject &&
    kept.replyToMessageId === report.replyToMessageId &&
    // A reply's destination follows from the message it answers.
    (kept.replyToMessageId !== undefined ||
      (kept.toEnvironmentId === report.toEnvironmentId && kept.toTabId === (report.toTabId ?? "")))
  );
}

/** The kept report with this request id, whichever request it was kept for. */
function keptAlready(
  delegations: readonly CoordinatorWorkflowAssociation[],
  worker: WorkerAddress,
  report: ReportRequest,
): boolean {
  for (const { nodeId, resourceId, delegation } of delegations) {
    if (nodeId || resourceId !== worker.environmentId || delegation?.workerTabId !== worker.tabId)
      continue;
    const kept = delegation.refusedReports?.find((item) => item.requestId === report.requestId);
    if (!kept) continue;
    if (sameReport(kept, report)) return true;
    throw new AgentMailError(
      "idempotency-conflict",
      "requestId was already used with different content",
    );
  }
  return false;
}

/**
 * Whether this very report is already kept, so a retry is answered without
 * sending it. Throws the mail store's own conflict when its request id was
 * kept with other content: the store has no record of it yet to compare with.
 */
export async function refusedReportIsKept(
  storage: Pick<StorageService, "coordinators">,
  worker: WorkerAddress,
  report: ReportRequest,
): Promise<boolean> {
  const request = normalized(report);
  return (
    keptAlready(await storage.coordinators.listOpenCoordinatorDelegations(), worker, request) ||
    keptAlready(await storage.coordinators.listUnwokenCoordinatorDelegations(), worker, request)
  );
}

/**
 * Keep a worker's report its coordinator's mail had no room for. False when
 * nobody is owed one: this worker has no open request from that coordinator,
 * or has already left as many as a request keeps. Throws when the request id
 * is kept with other content.
 */
export async function keepRefusedReport(
  storage: Pick<StorageService, "coordinators">,
  worker: WorkerAddress,
  given: Omit<CoordinatorRefusedReport, "at">,
): Promise<boolean> {
  const report = normalized(given);
  if (await refusedReportIsKept(storage, worker, report)) return true;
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
    kept = keptAlready([current], worker, report);
    const reports = current.delegation.refusedReports ?? [];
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

/** Refusals no later attempt can change: the tab, thread or conversation it needs is gone. */
const UNSENDABLE: ReadonlySet<AgentMailRefusalCode> = new Set<AgentMailRefusalCode>([
  "recipient-not-found",
  "recipient-superseded",
  "sender-not-found",
  "message-not-found",
  "policy-denied",
  "capability-denied",
  "hop-limit",
  "idempotency-conflict",
]);

/**
 * Send the reports kept for a finished request, as the worker and under its
 * own request ids, so a retry the worker makes itself is the same message.
 * Each is read from the record as it stands and leaves it once sent, so one
 * kept meanwhile is sent too and a pass that stops halfway repeats nothing.
 * Throws when one still cannot be sent; it stays kept for the next pass. True
 * when one reached the coordinator and is therefore its wake; false when none
 * can any more, so the ordinary notice is owed.
 */
export async function sendRefusedReports(
  storage: Pick<StorageService, "coordinators" | "sendAgentMail">,
  { id: associationId, delegation: read }: CoordinatorWorkflowAssociation,
): Promise<boolean> {
  const coordinators = storage.coordinators;
  // One kept since this was read is found when the wake is stamped.
  if (!read?.refusedReports?.length) return read?.refusedReportSent === true;
  for (;;) {
    const association = await coordinators.updateCoordinatorWorkflowAssociation(
      associationId,
      () => false,
    );
    const delegation = association?.delegation;
    const next = delegation?.refusedReports?.[0];
    if (!association || !delegation || !next) return delegation?.refusedReportSent === true;
    const reached = await sendRefusedReport(storage, association, next);
    await coordinators.updateCoordinatorWorkflowAssociation(associationId, (current) => {
      if (!current.delegation) return false;
      const { refusedReports, ...rest } = current.delegation;
      const left = (refusedReports ?? []).filter(({ requestId }) => requestId !== next.requestId);
      current.delegation = {
        ...rest,
        ...(left.length ? { refusedReports: left } : {}),
        ...(reached ? { refusedReportSent: true as const } : {}),
      };
      return true;
    });
  }
}

/** False when it can never be sent. */
async function sendRefusedReport(
  storage: Pick<StorageService, "sendAgentMail">,
  association: CoordinatorWorkflowAssociation,
  { at: _at, parent, ...report }: CoordinatorRefusedReport,
): Promise<boolean> {
  try {
    await storage.sendAgentMail(
      {
        kind: "tab",
        environmentId: association.resourceId,
        projectId: association.projectId,
        tabId: association.delegation!.workerTabId,
      },
      report,
      { answersDelegation: association.id, ...(parent ? { replyParent: parent } : {}) },
    );
    return true;
  } catch (error) {
    if (wasAlreadyDelivered(error)) return true;
    // Anything else may pass, such as a failed read: the wake's own retry has it.
    if (!(error instanceof AgentMailError) || !UNSENDABLE.has(error.code)) throw error;
    log.warn("delegation.report-unsendable", {
      associationId: association.id,
      kind: logErrorKind(error),
    });
    return false;
  }
}
