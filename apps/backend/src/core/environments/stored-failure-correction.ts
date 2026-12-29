/**
 * Corrects the unread failures an older backend kept after the same work had
 * already succeeded (docs/architecture/unread-attention.md, "Marks stored
 * before the rule"). Runs once per data directory, in the background after
 * startup, and rings nothing.
 *
 * An entry's own time proves nothing: that backend moved it forward each time
 * a later turn left the failure in place. So the proof comes from the session's
 * and the pipelines' own records, and a failure without one stays.
 */
import { isBuildPipeline, isCancelledBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type {
  Environment,
  PersistedBuildPipeline,
  PersistedNativeAgentSession,
} from "../models.js";
import {
  type ProvenFailures,
  type StorageService,
  unreadEnvironmentFailures,
  unreadSessions,
} from "../storage/index.js";

const CORRECTION = "failures-kept-after-success";

/**
 * Agents whose `completed` outcome can be believed after the fact. The other
 * bridges can restore a turn that was cut short as plainly idle, which was
 * then recorded as completed.
 */
const TRUSTED_OUTCOME_AGENTS: ReadonlySet<string> = new Set(["claude", "codex", "opencode"]);

type CorrectionStorage = Pick<
  StorageService,
  | "isEnvironmentCorrectionDone"
  | "recordEnvironmentCorrectionDone"
  | "readEnvironmentsSnapshot"
  | "readNativeAgentSessionsSnapshot"
  | "listAllBuildPipelines"
  | "replaceProvenEnvironmentFailures"
>;

/** The request ids of a session's turns whose end lit the badge. */
function announcedRequests(environment: Environment, sessionKey: string): Set<string> {
  const requests = new Set<string>();
  for (const key of environment.agentAttentionKeys ?? []) {
    if (!key.startsWith('["native-turn",')) continue;
    try {
      const [, session, , requestId] = JSON.parse(key) as unknown[];
      if (session === sessionKey && typeof requestId === "string") requests.add(requestId);
    } catch {
      // Not a key this build writes: no evidence.
    }
  }
  return requests;
}

/** Whether the tab's newest turn is recorded as completed, after one that failed. */
function tabSucceededSince(
  environment: Environment,
  sessionKey: string,
  sessions: readonly PersistedNativeAgentSession[],
): boolean {
  const owned = sessions.filter(
    (it) => it.environmentId === environment.id && it.logicalSessionKey === sessionKey,
  );
  // Two agents have used this tab: which of them failed is not recorded.
  if (owned.length !== 1) return false;
  const session = owned[0]!;
  const latest = session.dispatchedRequestIds?.at(-1);
  const newest = session.turnOutcomes?.at(-1);
  if (
    !TRUSTED_OUTCOME_AGENTS.has(session.agent) ||
    latest === undefined ||
    newest?.requestId !== latest ||
    newest.outcome !== "completed" ||
    session.interruptedRequestIds?.includes(latest) ||
    session.pendingDispatch ||
    session.pendingSteer ||
    session.activityTurn?.state === "active" ||
    session.openCodeIncompleteTurnNotice ||
    session.usageLimitStop ||
    // A goal that could not send its next turn failed after the newest one.
    [session.goal, ...(session.goalHistory ?? [])].some(
      (goal) => goal?.statusReason === "continuation-failed",
    )
  )
    return false;
  const announced = announcedRequests(environment, session.key);
  return (
    announced.has(latest) &&
    session.turnOutcomes!.some(
      (it) => it.requestId !== latest && it.outcome === "failed" && announced.has(it.requestId),
    )
  );
}

/** The environment's completed pipelines, unless one of its pipelines is still failed. */
function completedPipelines(
  environmentId: string,
  pipelines: readonly PersistedBuildPipeline[],
): { id: string; endedAt: string }[] {
  const completed: { id: string; endedAt: string }[] = [];
  for (const record of pipelines) {
    if (record.environmentId !== environmentId) continue;
    const { snapshot } = record;
    // One this build cannot read may be failed.
    if (!isBuildPipeline(snapshot)) return [];
    if (snapshot.phase === "failed" && !isCancelledBuildPipeline(snapshot)) return [];
    // Without its own end time, a record's last save may be much later.
    if (snapshot.phase === "complete" && record.activityEndedAt)
      completed.push({ id: record.id, endedAt: record.activityEndedAt });
  }
  return completed;
}

/** The failures of `environment` whose later success the records prove. */
export function provenFailures(
  environment: Environment,
  sessions: readonly PersistedNativeAgentSession[],
  pipelines: readonly PersistedBuildPipeline[],
): ProvenFailures {
  const completed = completedPipelines(environment.id, pipelines);
  const endedAfter = (at: string, only?: readonly string[]) =>
    completed.find(
      ({ id, endedAt }) => (!only || only.includes(id)) && Date.parse(endedAt) > Date.parse(at),
    );
  const failure = unreadEnvironmentFailures(environment).find(
    ({ source }) => source === "build-pipeline",
  );
  const later = failure && endedAfter(failure.at);
  return {
    sessions: unreadSessions(environment)
      .filter(
        ({ sessionKey, reason, activityAt }) =>
          reason === "agent_failed" &&
          (tabSucceededSince(environment, sessionKey, sessions) ||
            endedAfter(activityAt, sessionKey.split(":")) !== undefined),
      )
      .map(({ sessionKey, activityAt }) => ({ sessionKey, at: activityAt })),
    ...(later
      ? { source: { source: "build-pipeline", at: failure.at, finishedAt: later.endedAt } }
      : {}),
  };
}

export class StoredFailureCorrection {
  private stopped = false;

  constructor(private readonly storage: CorrectionStorage) {}

  /**
   * Checks every environment with an unread failure once. An environment that
   * cannot be written leaves the correction due again at the next start.
   */
  async run(): Promise<void> {
    if (this.storage.isEnvironmentCorrectionDone(CORRECTION)) return;
    const failed = (await this.storage.readEnvironmentsSnapshot()).filter(
      (environment) =>
        unreadEnvironmentFailures(environment).length > 0 ||
        unreadSessions(environment).some(({ reason }) => reason === "agent_failed"),
    );
    if (failed.length) {
      const [sessions, pipelines] = await Promise.all([
        this.storage.readNativeAgentSessionsSnapshot(),
        this.storage.listAllBuildPipelines(),
      ]);
      const errors: unknown[] = [];
      for (const environment of failed) {
        if (this.stopped) return;
        const proven = provenFailures(environment, sessions, pipelines);
        if (!proven.sessions.length && !proven.source) continue;
        await this.storage
          .replaceProvenEnvironmentFailures(environment.id, proven)
          .catch((error: unknown) => errors.push(error));
      }
      if (errors.length) throw errors[0];
    }
    if (!this.stopped) this.storage.recordEnvironmentCorrectionDone(CORRECTION);
  }

  stop(): void {
    this.stopped = true;
  }
}
