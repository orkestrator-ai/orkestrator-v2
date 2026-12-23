import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";
import type { PersistedNativeAgentSession } from "../models.js";

/** What the monitor last saw for one environment, kept to know when that changed. */
export interface PrSighting {
  url: string | null;
  /** When the last check that saw this began. */
  at: string;
  /** When the last check that saw something else began; null when there was none. */
  since: string | null;
}

export function nextPrSighting(
  previous: PrSighting | null,
  url: string | null,
  at: string,
): PrSighting {
  return previous?.url === url ? { ...previous, at } : { url, at, since: previous?.at ?? null };
}

/**
 * The agent tab that opened an environment's pull request, or null when that
 * is not certain. It is the only tab that ever worked there, or the only one
 * that worked since the last check that did not find the pull request
 * (`since`). With several candidates nobody is named: telling a person is
 * better than sending another agent to work on something it knows nothing about.
 * A workflow's worker is named by its mailbox address.
 */
export function pullRequestOpenerTab(
  sessions: readonly PersistedNativeAgentSession[],
  environmentId: string,
  since: string | null = null,
): string | null {
  const worked = sessions.filter(
    (session) =>
      session.environmentId === environmentId &&
      session.owner?.kind !== "coordinator" &&
      (session.dispatchedRequestIds?.length ?? 0) > 0,
  );
  const candidates =
    worked.length > 1 && since !== null
      ? worked.filter(
          (session) => session.activityTurn?.state === "active" || session.updatedAt >= since,
        )
      : worked;
  if (candidates.length !== 1) return null;
  const key = candidates[0]!.logicalSessionKey;
  const prefix = `env-${environmentId}:`;
  return key.startsWith(prefix) ? key.slice(prefix.length) : pipelineWorkerTabId(key);
}
