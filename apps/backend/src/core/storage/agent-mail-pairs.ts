import {
  agentMailboxId,
  nodeMailSenderKey,
  type AgentMailMessage,
} from "@orkestrator/protocol/agent-mail";

/** One key for a budget pair, whichever side sent. */
export function mailPairKey(firstId: string, secondId: string): string {
  return firstId < secondId ? `${firstId}\n${secondId}` : `${secondId}\n${firstId}`;
}

/**
 * Who a routed message is budgeted as: the sending tab's mailbox, or for a
 * workflow status notice its resource's stand-in (`statusBudgetKey`).
 */
export function budgetSenderOf(message: AgentMailMessage): string | null {
  if (message.from.kind === "tab" || message.from.kind === "coordinator") {
    return agentMailboxId(message.from.environmentId, message.from.tabId);
  }
  if (message.statusBudgetKey) return message.statusBudgetKey;
  if (message.from.kind === "node") return nodeMailSenderKey(message.from);
  return null;
}
