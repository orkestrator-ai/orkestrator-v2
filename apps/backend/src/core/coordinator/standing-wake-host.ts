import { usageLimitFailure } from "@orkestrator/protocol/agent-usage-limits";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { isAgentAccountPlatform } from "@orkestrator/protocol/agent-accounts";
import { goalIsRunning, sessionGoal } from "@orkestrator/protocol/native-agent-goal";
import { turnFailureCause } from "@orkestrator/protocol/provider-failures";
import type { AgentAccountAutoSwitcher } from "../agent-accounts/index.js";
import type { PersistedNativeAgentSession } from "../models.js";
import type { NativeAgentService } from "../native-agent/service.js";
import type {
  StandingWakeCapacity,
  StandingWakeEnd,
  StandingWakeHost,
  StandingWakeSession,
  StandingWakeTurnEnd,
} from "./standing-wakes.js";

export interface StandingWakeHostDependencies {
  /** The stored session record, or nothing before its first turn. */
  readSession(session: StandingWakeSession): Promise<PersistedNativeAgentSession | null>;
  nativeAgents: Pick<
    NativeAgentService,
    | "mailInjectPresence"
    | "sessionActivitySnapshot"
    | "sessionTurnActivitySnapshot"
    | "sessionTurnOutcome"
  >;
  /** The session's `ask_agents` calls still at work. */
  runningSuborks(session: StandingWakeSession): number;
  providerAllowed(platform: AgentPlatform, projectId: string): Promise<boolean>;
  limits: Pick<AgentAccountAutoSwitcher, "nextTurnLimit">;
  /** The platform's sign-in state as Settings reads it. */
  signInState(platform: AgentPlatform): Promise<string | undefined>;
}

const SIGNED_OUT: ReadonlySet<string | undefined> = new Set([
  "signed-out",
  "needs-auth",
  "expired",
]);

/** The production answers to what a standing wake asks about a live session. */
export function standingWakeHost(deps: StandingWakeHostDependencies): StandingWakeHost {
  return {
    presence: (session) => deps.nativeAgents.mailInjectPresence(session),
    runningSuborks: deps.runningSuborks,
    providerAllowed: deps.providerAllowed,
    turnEnd: (session) => turnEnd(deps, session),
    requestEnd: async (session, requestId) =>
      endOf(deps.nativeAgents, session, await deps.readSession(session), requestId),
    capacity: (session) => capacity(deps, session),
  };
}

async function turnEnd(
  { readSession, nativeAgents }: StandingWakeHostDependencies,
  session: StandingWakeSession,
): Promise<StandingWakeTurnEnd> {
  const { environmentId, agent, logicalSessionKey } = session;
  const stored = await readSession(session);
  const goal = stored ? sessionGoal(stored) : undefined;
  const rest = {
    goalRunning: goal !== undefined && goalIsRunning(goal.status),
    // The turn view reads idle while the process still works.
    backgroundWork:
      nativeAgents.sessionTurnActivitySnapshot(environmentId, agent, logicalSessionKey) ===
        "idle" &&
      nativeAgents.sessionActivitySnapshot(environmentId, agent, logicalSessionKey) === "working",
  };
  const requestId = stored?.dispatchedRequestIds?.at(-1);
  if (!requestId) return { end: "ended", ...rest };
  return { end: await endOf(nativeAgents, session, stored, requestId), ...rest };
}

async function endOf(
  nativeAgents: StandingWakeHostDependencies["nativeAgents"],
  session: StandingWakeSession,
  stored: PersistedNativeAgentSession | null,
  requestId: string,
): Promise<StandingWakeEnd> {
  if (stored?.interruptedRequestIds?.includes(requestId)) return "interrupted";
  const outcome = await nativeAgents.sessionTurnOutcome({ ...session, requestId });
  if (outcome.outcome === "pending") return "pending";
  if (outcome.outcome !== "failed") return "ended";
  if (usageLimitFailure(outcome)) return "usage-limit";
  const cause = turnFailureCause({ text: outcome.error, failureKind: outcome.failureKind });
  return cause === "authentication" ? "signed-out" : "ended";
}

async function capacity(
  { limits, signInState }: StandingWakeHostDependencies,
  { agent, environmentId }: StandingWakeSession,
): Promise<StandingWakeCapacity> {
  const signIn = await signInState(agent).catch(() => undefined);
  if (SIGNED_OUT.has(signIn)) return { state: "signed-out" };
  if (!isAgentAccountPlatform(agent)) return { state: "unknown" };
  const reading = await limits
    .nextTurnLimit(agent, environmentId)
    .catch(() => ({ status: "unreadable" as const }));
  if (reading.status === "limited") {
    return {
      state: "limited",
      ...(reading.resetsAt === undefined ? {} : { resetsAt: reading.resetsAt }),
    };
  }
  // Never spend money the user has not agreed to on a turn nobody asked for.
  if (reading.status === "would-pay") return { state: "limited" };
  return { state: reading.status === "room" && signIn === "signed-in" ? "ready" : "unknown" };
}
