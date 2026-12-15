import {
  summarizePendingInteractions,
  type AgentPendingInteractionSummary,
} from "@orkestrator/protocol/agent-registry";
import type { BuildPipelineAgent } from "@orkestrator/protocol/build-pipeline";
import type { NativeAgentService } from "./service.js";

type PendingSource = Pick<
  NativeAgentService,
  "sessionInlineQuestion" | "sessionTurnActivitySnapshot" | "sessionPendingInteractions"
>;

/**
 * What the agent registry says a native session is waiting on: its parked
 * questions and approvals, plus its unanswered inline questions.
 *
 * Inline questions never park the turn and have nothing to fetch, so a session
 * whose turn is not waiting answers from the activity observer alone, with no
 * provider read. A waiting turn adds its parked requests, led by the first
 * parked one (it blocks the agent) and counting both kinds.
 */
export async function nativeRegistryPending(
  native: PendingSource,
  environmentId: string,
  agent: BuildPipelineAgent,
  logicalSessionKey: string,
): Promise<AgentPendingInteractionSummary | undefined> {
  const inline = native.sessionInlineQuestion(environmentId, agent, logicalSessionKey);
  if (native.sessionTurnActivitySnapshot(environmentId, agent, logicalSessionKey) !== "waiting") {
    return inline;
  }
  const requests = await native.sessionPendingInteractions({
    environmentId,
    agent,
    logicalSessionKey,
  });
  const blocking = requests && summarizePendingInteractions(requests);
  if (!blocking) return inline;
  return inline ? { ...blocking, count: blocking.count + inline.count } : blocking;
}
