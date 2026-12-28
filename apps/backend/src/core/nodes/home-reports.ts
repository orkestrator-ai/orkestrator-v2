import {
  AGENT_MAIL_MAX_BODY_BYTES,
  HOME_REPORT_STATUSES,
  wasAlreadyDelivered,
  type AgentMailMessage,
} from "@orkestrator/protocol/agent-mail";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorMainConversation,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { HomeReport } from "./node-mail.js";
import { MAX_HOME_OPEN_QUESTIONS } from "@orkestrator/protocol/coordinator-surfaces";
import type { AgentMailOutboxItem, StorageService } from "../storage/index.js";

export function validMailBody(body: string) {
  return (
    typeof body === "string" &&
    body.trim().length > 0 &&
    Buffer.byteLength(body, "utf8") <= AGENT_MAIL_MAX_BODY_BYTES
  );
}

/**
 * Orkestrator will never accept this report: its handoff is gone, belongs to
 * a replaced conversation, or has too many open questions. A collector drops
 * the queued item instead of retrying it.
 */
export class HomeReportRefusedError extends Error {
  readonly name = "HomeReportRefusedError";
}

/** The handoff is still being dispatched. Retry shortly with the same report. */
export class HomeReportPendingError extends Error {
  readonly name = "HomeReportPendingError";
}

function validReporter(reporter: HomeReport["reporter"]) {
  return (
    !!reporter &&
    [reporter.coordinatorId, reporter.conversationId, reporter.mailboxIncarnationId].every(
      (value) => typeof value === "string" && value.length > 0 && value.length <= 256,
    )
  );
}

/**
 * Local and collected reports enter exactly the same inbox. The authenticated
 * link supplies the node. Only the command node's receipt can supply a
 * destination, display name or user-facing request ID.
 *
 * `sourceProjectId` is set only for a report from a project on this machine,
 * so deleting that project purges it.
 */
export async function receiveHomeReport(
  storage: StorageService,
  nodeId: BackendId,
  report: HomeReport,
  body: string,
  options: {
    sourceProjectId?: string;
    /** The leaf's outbox item this came as; its record is kept until that item is gone. */
    outboxItem?: AgentMailOutboxItem;
  } = {},
) {
  const { delegationId, originalMessageId, reportId, status, reporter } = report;
  if (
    typeof delegationId !== "string" ||
    !/^home-[a-f0-9]{64}$/.test(delegationId) ||
    typeof originalMessageId !== "string" ||
    !originalMessageId ||
    originalMessageId.length > 256 ||
    typeof reportId !== "string" ||
    !reportId.trim() ||
    reportId.length > 128 ||
    !HOME_REPORT_STATUSES.includes(status) ||
    !validReporter(reporter) ||
    !validMailBody(body)
  )
    throw new HomeReportRefusedError("Invalid project update");

  return storage.coordinators.withHomeReport(delegationId, async () => {
    const home = await storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID);
    const main = home && coordinatorMainConversation(home);
    if (!home || !main) throw new Error("Orkestrator conversation unavailable");
    const receipt = await storage.coordinators.getCompletedCoordinatorActionReceipt(
      home.id,
      delegationId,
    );
    if (!receipt && (await storage.coordinators.pendingHomeHandoff(home.id, delegationId)))
      throw new HomeReportPendingError("The handoff is still being confirmed");
    const target = receipt?.result;
    if (
      !receipt ||
      !target ||
      receipt.action !== "delegate-project-work" ||
      receipt.projectId !== home.projectId ||
      receipt.conversationId !== main.id ||
      target.mailboxIncarnationId !== main.mailboxIncarnationId ||
      target.nodeId !== nodeId ||
      target.projectId !== report.projectId ||
      target.delegationId !== delegationId ||
      target.rejected ||
      (target.messageId !== undefined && target.messageId !== originalMessageId) ||
      typeof target.label !== "string" ||
      typeof target.machine !== "string" ||
      typeof target.requestId !== "string"
    )
      throw new HomeReportRefusedError("Update does not match an active handoff");

    const sender = {
      kind: "system",
      source: "home-report",
      projectId: home.projectId,
      resourceId: delegationId,
      recipientIncarnation: main.mailboxIncarnationId,
      ...(options.sourceProjectId ? { sourceProjectId: options.sourceProjectId } : {}),
      report: {
        status,
        project: target.label,
        machine: target.machine,
        requestId: target.requestId,
        originalMessageId,
        reportId,
      },
    } as const;
    const mail = {
      toEnvironmentId: coordinatorRuntimeId(home.id, main.id),
      toTabId: main.tabId,
      requestId: reportId,
      subject: homeReportSubject(status, target.label, target.requestId, delegationId),
      body,
    };
    // A lost outbox acknowledgement may replay a report long after the answer.
    const replay: Pick<AgentMailMessage, "id" | "placement"> | null = await storage
      .replayAgentMail(sender, mail)
      .catch((error: unknown) => {
        // So long after, even, that the message is gone. It was delivered.
        if (!wasAlreadyDelivered(error) || error.messageId === undefined) throw error;
        return { id: error.messageId, placement: "injected" as const };
      });
    const work = receipt.homeWork;
    if (work?.status === "completed" || work?.status === "failed")
      return replay?.placement ?? "already-settled";
    if (
      !replay &&
      status === "question" &&
      (work?.questions.length ?? 0) >= MAX_HOME_OPEN_QUESTIONS
    )
      throw new HomeReportRefusedError(
        "Too many open questions on this request. Wait for answers before asking more.",
      );
    const tones = {
      progress: "info",
      question: "attention",
      completed: "success",
      failed: "failure",
    } as const;
    const sent =
      replay ??
      (await storage.sendAgentMail(sender, mail, {
        statusBudgetKey: delegationId,
        ...(options.outboxItem ? { outboxItem: options.outboxItem } : {}),
        notice: {
          resource: { kind: "home-delegation", id: delegationId },
          state: status,
          tone: tones[status],
        },
      }));
    if (sent.placement === "bounced")
      throw new HomeReportRefusedError("Orkestrator refused the update");
    await storage.coordinators.recordHomeWork(home.id, delegationId, {
      kind: "report",
      messageId: sent.id,
      status,
      ...(status === "question"
        ? { question: { id: sent.id, reportId, originalMessageId, asker: reporter } }
        : {}),
    });
    return sent.placement;
  });
}

/**
 * The tile heading. Two projects can share a label and a request ID, so a
 * short tag from the delegation (which hashes the project key) tells them
 * apart. Kept within Agent Mail's 200-character subject limit.
 */
export function homeReportSubject(
  status: string,
  label: string,
  requestId: string,
  delegationId: string,
) {
  const clip = (text: string, max: number) =>
    text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return [
    `${status[0]!.toUpperCase()}${status.slice(1)}`,
    clip(label, 56),
    clip(requestId, 112),
    `#${delegationId.slice(5, 11)}`,
  ].join(" · ");
}
