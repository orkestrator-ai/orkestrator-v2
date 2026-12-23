import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import type { PersistedNativeAgentSession } from "../models.js";

/**
 * The agent tab of an environment that worked last. When a pull request is
 * first seen, that is the one that opened it: detection runs as a turn ends.
 * A workflow's worker is named by its mailbox address.
 */
export function lastActiveAgentTab(
  sessions: readonly PersistedNativeAgentSession[],
  environmentId: string,
): string | null {
  const prefix = `env-${environmentId}:`;
  let latest: PersistedNativeAgentSession | null = null;
  for (const session of sessions) {
    if (session.environmentId !== environmentId || session.owner?.kind === "coordinator") continue;
    if (!session.dispatchedRequestIds?.length) continue;
    if (!latest || session.updatedAt > latest.updatedAt) latest = session;
  }
  if (!latest) return null;
  const key = latest.logicalSessionKey;
  return key.startsWith(prefix) ? key.slice(prefix.length) : pipelineWorkerTabId(key);
}
