import { RESOLVE_BUILD_INSTRUCTION } from "@orkestrator/protocol/pr-prompt";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { Environment, PersistedNativeAgentSession } from "../models.js";
import { latestRequestOf } from "../native-agent/index.js";

/**
 * How the turn behind an armed Resolve ended. `pending` means ask again on a
 * later reading; `unknown` means the outcome cannot be established.
 */
export type ResolveOutcome = "completed" | "failed" | "interrupted" | "pending" | "unknown";

/** A provider-backed outcome read for one turn, such as `NativeAgentService.sessionTurnOutcome`. */
export type ResolveTurnOutcomeReader = (input: {
  environmentId: string;
  agent: AgentPlatform;
  logicalSessionKey: string;
  requestId: string;
}) => Promise<{ outcome: "completed" | "failed" | "pending" | "unknown" }>;

/**
 * The outcome of the Resolve that `requestId` started. A usage-limit resend
 * carries the same work under a derived ID, so the latest request of that
 * lineage answers: a stopped turn the resend then finished has completed.
 * Without a recorded outcome, `readTurn` asks the provider once the turn has
 * settled and records the answer durably.
 */
export async function resolveOutcome(
  sessions: readonly PersistedNativeAgentSession[],
  environmentId: string,
  requestId: string,
  readTurn?: ResolveTurnOutcomeReader,
): Promise<ResolveOutcome> {
  for (const session of sessions) {
    if (session.environmentId !== environmentId) continue;
    const latest = latestRequestOf(session, requestId);
    if (!latest) continue;
    if (session.interruptedRequestIds?.includes(latest)) return "interrupted";
    const recorded = session.turnOutcomes?.find((turn) => turn.requestId === latest);
    if (recorded) return recorded.outcome;
    if (!readTurn) return "unknown";
    try {
      return (
        await readTurn({
          environmentId,
          agent: session.agent,
          logicalSessionKey: session.logicalSessionKey,
          requestId: latest,
        })
      ).outcome;
    } catch {
      return "pending";
    }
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
  return `Auto-merge retry ${retry}. GitHub still reports conflicts with origin/${targetBranch}. ${detail} Fetch origin, inspect the working tree and resume the original Resolve instructions, including validation, commit, push and the final target check. If blocked, ask for help before continuing. ${RESOLVE_BUILD_INSTRUCTION}`;
}
