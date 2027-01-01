/**
 * Standing wakes in the mail queue (`coordinator/standing-wakes.ts`). One can
 * wait there long after the decision to send it, for the hourly limit or a
 * retry, so the queue asks again before it lets one start a turn.
 */
import type { AgentMailMessage } from "@orkestrator/protocol/agent-mail";
import {
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
} from "@orkestrator/protocol/coordinator";
import {
  isStandingWakeMail,
  standingWakeMailObsolete,
} from "@orkestrator/protocol/coordinator-standing-wake";
import type { PersistedAgentMailStore } from "./agent-mail-store.js";
import type { CoordinatorsRepository } from "./coordinators.js";

/** Whether this is a standing wake that must not start a turn any more. */
export async function isObsoleteStandingWake(
  coordinators: Pick<CoordinatorsRepository, "getCoordinatorWorkspaceById">,
  message: AgentMailMessage,
): Promise<boolean> {
  if (!isStandingWakeMail(message)) return false;
  const coordinatorId = coordinatorIdFromRuntimeId(message.toEnvironmentId);
  const conversationId = coordinatorConversationIdFromRuntimeId(message.toEnvironmentId);
  const workspace = coordinatorId
    ? await coordinators.getCoordinatorWorkspaceById(coordinatorId)
    : null;
  const conversation = workspace?.conversations.find(({ id }) => id === conversationId);
  return !conversation || standingWakeMailObsolete(conversation, message, Date.now());
}

/** Takes a message out of delivery for good. The caller saves and announces. */
export function expireMessage(
  store: PersistedAgentMailStore,
  mailboxId: string,
  message: AgentMailMessage,
  reason: string,
): void {
  message.placement = "expired";
  message.placementReason = reason;
  message.discardedAt = new Date().toISOString();
  message.revision += 1;
  store.pendingInject = store.pendingInject.filter(
    (entry) => entry.mailboxId !== mailboxId || entry.messageId !== message.id,
  );
}
