/**
 * What an ACP bridge (Grok, Antigravity) reports about one session beyond the
 * shared `/status` fields: its sub-agents as background tasks, with the
 * bridge's own `cancellable` (a child is stoppable only where its agent granted
 * `capabilities.cancel`), and whether the session can fork
 * (`capabilities.fork`), which narrows a platform that offers fork.
 */
import type { NativeAgentBackgroundTaskSummary } from "@orkestrator/protocol/native-agent";
import type { ProviderCapabilityLimits } from "../agent-provider-contract.js";
import { asRecord } from "../agent-provider-runtime.js";
import { isAcpBridgeAgent } from "./bridge-agents.js";
import { normalizeClaudeBackgroundTasks } from "./claude-runtime.js";

/** Background tasks as the bridge published them, `cancellable` as it said. */
export function bridgeBackgroundTasks(
  agent: string,
  value: unknown,
): NativeAgentBackgroundTaskSummary[] | undefined {
  const tasks = normalizeClaudeBackgroundTasks(value);
  if (!tasks || !isAcpBridgeAgent(agent)) return tasks;
  const raw = asRecord(value);
  return tasks.map((task) => ({
    ...task,
    cancellable: task.cancellable === true && asRecord(raw?.[task.id])?.cancellable === true,
  }));
}

/**
 * `capabilityLimits.withoutFork` when an ACP bridge says this session cannot
 * fork. An older bridge omits the field, which narrows nothing.
 */
export function acpCapabilityLimitsField(
  agent: string,
  payload: Record<string, unknown> | undefined,
): { capabilityLimits?: ProviderCapabilityLimits } {
  if (!isAcpBridgeAgent(agent)) return {};
  return asRecord(payload?.capabilities)?.fork === false
    ? { capabilityLimits: { withoutFork: true } }
    : {};
}
