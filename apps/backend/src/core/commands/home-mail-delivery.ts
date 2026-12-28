import {
  AgentMailError,
  normalizeAgentMessagingSettings,
  wasAlreadyDelivered,
  type AgentMailMessage,
  type AgentMailSystemSource,
} from "@orkestrator/protocol/agent-mail";
import {
  COORDINATOR_MAIL_ADDRESS,
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorConversationRunnable,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { ResultOf } from "@orkestrator/protocol/contract/command";
import type { deliverHomeProjectWorkCommand } from "@orkestrator/protocol/contract/domains/node-mail";
import { projectMatchesDirectoryKey } from "../coordinator/index.js";
import type { CommandContext } from "./context.js";

export type HomeMailOutcome = ResultOf<typeof deliverHomeProjectWorkCommand>["outcome"];

/**
 * Outcomes where the owner confirmed it sent nothing. A delegation's receipt
 * is released on them, so the same request ID can deliver once the cause is
 * fixed; every other outcome is stored and replayed so it is never sent twice.
 * `rejected` belongs here too when it names no message ({@link sentNothing}).
 */
export const HOME_MAIL_NO_SEND: ReadonlySet<HomeMailOutcome> = new Set([
  "unavailable",
  "messaging-disabled",
  "paused",
  "controls-off",
  "startup-failed",
  "no-agent",
]);

/**
 * Whether an owner's answer proves that nothing was sent and nothing is kept
 * under the request ID. A muted inbox answers `rejected` with no message; an
 * older owner records a bounce and names it, and would replay that bounce for
 * the same request ID after the inbox is unmuted.
 */
export function sentNothing(answer: { outcome: HomeMailOutcome; messageId?: string }): boolean {
  return (
    HOME_MAIL_NO_SEND.has(answer.outcome) ||
    (answer.outcome === "rejected" && answer.messageId === undefined)
  );
}

/**
 * Sends Orkestrator's mail to a project's main coordinator, starting it if
 * needed. Runs on the owning backend. The mail injector owns the only prompt
 * dispatch, including the cold start. Never send a separate startup prompt.
 * `messageId` is absent only for an outcome that sent nothing; `sent` also when
 * an earlier attempt delivered a message that is no longer kept.
 */
export async function deliverToMainCoordinator(
  context: CommandContext,
  input: {
    controllerId: string;
    projectId: string;
    repositoryKey: string;
    /** The idempotency key: a retry replays the message stored under it. */
    requestId: string;
    source: Extract<AgentMailSystemSource, "home-delegation" | "home-status-question">;
    subject: string;
    body: string;
    homeReports?: true;
  },
): Promise<{ outcome: HomeMailOutcome; messageId?: string; sent?: AgentMailMessage }> {
  const { outcome, sent, messageId = sent?.id } = await deliverOnce(context, input);
  return {
    outcome,
    ...(messageId !== undefined ? { messageId } : {}),
    ...(sent ? { sent } : {}),
  };
}

async function deliverOnce(
  context: CommandContext,
  input: Parameters<typeof deliverToMainCoordinator>[1],
): Promise<{ outcome: HomeMailOutcome; messageId?: string; sent?: AgentMailMessage }> {
  const { projectId, repositoryKey } = input;
  const { storage, coordinators } = context;
  const project =
    projectId === ORKESTRATOR_WORKSPACE_ID ? null : await storage.getProject(projectId);
  if (!coordinators || !project) return { outcome: "unavailable" };

  const sender = {
    kind: "system",
    source: input.source,
    controllerId: input.controllerId,
    repositoryKey,
    projectId,
    resourceId: input.requestId,
    ...(input.homeReports ? { homeReports: true as const } : {}),
  } as const;
  const mail = {
    requestId: input.requestId,
    toEnvironmentId: COORDINATOR_MAIL_ADDRESS,
    toTabId: "",
    subject: input.subject,
    body: input.body,
  };
  // A retried node write must not even reopen a main the user has since closed.
  let sent: AgentMailMessage | null;
  try {
    sent = await storage.replayAgentMail(sender, mail);
  } catch (error) {
    // Handed over long enough ago that only its record is left.
    if (!wasAlreadyDelivered(error)) throw error;
    return {
      outcome: "delivered",
      ...(error.messageId !== undefined ? { messageId: error.messageId } : {}),
    };
  }
  if (!sent) {
    // The command node resolved the key from cached summaries. A project whose
    // repository changed in place under the same id is not the one it named.
    if (!projectMatchesDirectoryKey(project, repositoryKey)) return { outcome: "unavailable" };
    const settings = normalizeAgentMessagingSettings(
      (await storage.loadConfig()).global.agentMessaging,
    );
    if (!settings.enabled || settings.paused) return { outcome: "messaging-disabled" };
    try {
      const snapshot = await coordinators.ensure(projectId);
      if (snapshot.workspace.lifecycleState !== "ready") return { outcome: "paused" };
      if (!snapshot.controlMcp.running) return { outcome: "controls-off" };
      const { workspace, main } = await coordinators.ensureMainConversation(projectId);
      if (!coordinatorConversationRunnable(workspace, main)) return { outcome: "startup-failed" };
      if (!main.agent || !(await coordinators.mainCanTakeWork(projectId, main.agent)))
        return { outcome: "no-agent" };
    } catch {
      return { outcome: "startup-failed" };
    }
    try {
      sent = await storage.sendAgentMail(sender, mail);
    } catch (error) {
      // A muted inbox: the one policy that refuses this sender at a project's
      // main. The store checks it as it stores the send and keeps nothing, so
      // the same request ID delivers after the user unmutes the inbox.
      if (error instanceof AgentMailError && error.code === "policy-denied")
        return { outcome: "rejected" };
      throw error;
    }
  }
  if (sent.placement === "pending-inject") {
    try {
      await context.drainAgentMail?.();
      sent = await storage.getAgentMailMessage(sent.toEnvironmentId, sent.toTabId, sent.id);
    } catch {
      return { outcome: "verifying", sent };
    }
  }
  if (sent.placement === "injected") return { outcome: "delivered", sent };
  // Recorded by an older version, whose bounce answers this request ID for good.
  if (sent.placement === "bounced") return { outcome: "rejected", sent };
  if (sent.placement !== "pending-inject") return { outcome: "held", sent };
  const reason = sent.placementReason;
  if (reason === "verifying") return { outcome: "verifying", sent };
  // A start that recorded a startup error is not retried by the drain until
  // someone retries the conversation, so "will retry automatically" is wrong.
  if (await startupBlocked(context, projectId, sent)) return { outcome: "startup-blocked", sent };
  return { outcome: reason === "retrying" ? reason : "queued", sent };
}

async function startupBlocked(
  context: CommandContext,
  projectId: string,
  sent: { toEnvironmentId: string; toTabId: string },
): Promise<boolean> {
  try {
    const workspace = await context.storage.coordinators.getCoordinatorWorkspace(projectId);
    const addressed = workspace?.conversations.find(
      (conversation) =>
        coordinatorRuntimeId(workspace.id, conversation.id) === sent.toEnvironmentId &&
        conversation.tabId === sent.toTabId,
    );
    return Boolean(addressed?.startupError);
  } catch {
    return false;
  }
}
