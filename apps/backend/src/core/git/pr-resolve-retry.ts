import type { Environment, PersistedNativeAgentSession } from "../models.js";

export type ResolveOutcome = "completed" | "failed" | "interrupted" | "unknown";

export function resolveOutcome(
  sessions: readonly PersistedNativeAgentSession[],
  environmentId: string,
  requestId: string,
): ResolveOutcome {
  for (const session of sessions) {
    if (session.environmentId !== environmentId) continue;
    if (session.interruptedRequestIds?.includes(requestId)) return "interrupted";
    const result = session.turnOutcomes?.find((turn) => turn.requestId === requestId);
    if (result) return result.outcome;
  }
  return "unknown";
}

export function resolveFollowUp(
  environment: Environment,
  targetBranch: string,
): string | undefined {
  const retry = environment.autoMergeResolveEpisodes ?? 0;
  if (!retry) return;
  const reason = environment.autoMergeResolveRetryReason;
  const detail =
    reason === "base"
      ? "The target branch changed since the previous attempt began. Check for new conflicts."
      : reason === "unchanged"
        ? "Neither remote commit changed. Diagnose why the previous resolution did not reach the PR before trying again."
        : reason === "head"
          ? "The PR head changed but the target did not. Check the pushed commit and whether it includes the target."
          : "Check both remote branches and the previous attempt before continuing.";
  return `Auto-merge retry ${retry}. GitHub still reports conflicts with origin/${targetBranch}. ${detail} Fetch origin, inspect the working tree and resume the original Resolve instructions, including validation, commit, push and the final target check. If blocked, ask for help before continuing.`;
}
