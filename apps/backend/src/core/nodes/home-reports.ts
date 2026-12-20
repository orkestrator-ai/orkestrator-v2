import { AGENT_MAIL_MAX_BODY_BYTES, HOME_REPORT_STATUSES } from "@orkestrator/protocol/agent-mail";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorMainConversation,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { HomeReport } from "./node-mail.js";
import type { StorageService } from "../storage/index.js";

export function validMailBody(body: string) {
  return (
    typeof body === "string" &&
    body.trim().length > 0 &&
    Buffer.byteLength(body, "utf8") <= AGENT_MAIL_MAX_BODY_BYTES
  );
}

/**
 * Local and collected reports enter exactly the same inbox. The authenticated
 * link supplies the node. Only the command node's receipt can supply a
 * destination, display name or user-facing request ID.
 */
export async function receiveHomeReport(
  storage: StorageService,
  nodeId: BackendId,
  report: HomeReport,
  body: string,
) {
  const { delegationId, originalMessageId, reportId, status } = report;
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
    !validMailBody(body)
  )
    throw new Error("Invalid project update");

  return storage.coordinators.withHomeReport(delegationId, async () => {
    const home = await storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID);
    const main = home && coordinatorMainConversation(home);
    if (!home || !main) throw new Error("Orkestrator conversation unavailable");
    const receipt = await storage.coordinators.getCompletedCoordinatorActionReceipt(
      home.id,
      delegationId,
    );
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
      throw new Error("Update does not match an active handoff");

    const sender = {
      kind: "system",
      source: "home-report",
      projectId: home.projectId,
      resourceId: delegationId,
      recipientIncarnation: main.mailboxIncarnationId,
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
      subject: `${status[0]!.toUpperCase()}${status.slice(1)} · ${target.label.slice(0, 56)} · ${target.requestId}`,
      body,
    };
    // A lost outbox acknowledgement may replay a report long after the answer.
    const replay = await storage.replayAgentMail(sender, mail);
    if (receipt.homeWork?.status === "completed" || receipt.homeWork?.status === "failed")
      return replay?.placement ?? "already-settled";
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
        notice: {
          resource: { kind: "home-delegation", id: delegationId },
          state: status,
          tone: tones[status],
        },
      }));
    if (sent.placement === "bounced") throw new Error("Orkestrator refused the update");
    await storage.coordinators.recordHomeWork(
      home.id,
      delegationId,
      sent.id,
      status,
      Boolean(replay),
    );
    return sent.placement;
  });
}
