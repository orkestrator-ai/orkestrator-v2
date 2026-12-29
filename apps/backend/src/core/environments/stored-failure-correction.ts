/**
 * Corrects the unread failures an older backend kept after the same work had
 * already succeeded (docs/architecture/unread-attention.md, "Marks stored
 * before the rule"). Runs once per data directory, in the background after
 * startup, and rings nothing.
 *
 * An entry's own time proves nothing: that backend moved it forward each time
 * a later turn left the failure in place. So the proof comes from the session's
 * and the pipelines' own records, and a failure without one stays.
 *
 * It shares the main thread with startup, so it takes one environment at a
 * time, copies only that environment's pipelines, and yields in between.
 */
import { isBuildPipeline, isCancelledBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type {
  Environment,
  PersistedBuildPipeline,
  PersistedNativeAgentSession,
} from "../models.js";
import {
  failuresReplacedBy,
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
  | "listBuildPipelinesForEnvironment"
  | "replaceProvenEnvironmentFailures"
>;

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

const tabKey = (environmentId: string, sessionKey: string) => `${environmentId}\0${sessionKey}`;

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
  /** Every session that has used the tab. */
  owned: readonly PersistedNativeAgentSession[],
): boolean {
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

/** The environment's completed pipelines, and whether none of its others is still failed. */
function completedPipelines(pipelines: readonly PersistedBuildPipeline[]) {
  const work: { id: string; endedAt: string }[] = [];
  let settled = true;
  for (const { id, snapshot, activityEndedAt } of pipelines) {
    // One this build cannot read may be failed.
    if (!isBuildPipeline(snapshot)) settled = false;
    else if (snapshot.phase === "failed" && !isCancelledBuildPipeline(snapshot)) settled = false;
    // Without its own end time, a record's last save may be much later.
    else if (snapshot.phase === "complete" && activityEndedAt)
      work.push({ id, endedAt: activityEndedAt });
  }
  return { work, settled };
}

/** The failures of `environment` whose later success the records prove. */
function provenFailures(
  environment: Environment,
  sessionsByTab: ReadonlyMap<string, readonly PersistedNativeAgentSession[]>,
  pipelines: readonly PersistedBuildPipeline[],
): ProvenFailures {
  const byPipelines = failuresReplacedBy(environment, {
    source: "build-pipeline",
    ...completedPipelines(pipelines),
  });
  const byTurns = unreadSessions(environment).flatMap(({ sessionKey, reason, activityAt }) =>
    reason === "agent_failed" &&
    tabSucceededSince(environment, sessionsByTab.get(tabKey(environment.id, sessionKey)) ?? [])
      ? [{ sessionKey, at: activityAt }]
      : [],
  );
  return { ...byPipelines, sessions: [...byPipelines.sessions, ...byTurns] };
}

export class StoredFailureCorrection {
  private stopped = false;

  constructor(private readonly storage: CorrectionStorage) {}

  /**
   * Checks every environment with an unread failure once, yielding before each.
   * A stop in between, or an environment that cannot be written, leaves the
   * correction due again at the next start.
   */
  async run(): Promise<void> {
    if (this.storage.isEnvironmentCorrectionDone(CORRECTION)) return;
    const failed = (await this.storage.readEnvironmentsSnapshot()).filter(
      (environment) =>
        unreadEnvironmentFailures(environment).length > 0 ||
        unreadSessions(environment).some(({ reason }) => reason === "agent_failed"),
    );
    if (failed.length) {
      const failedTabs = new Set(
        failed.flatMap((environment) =>
          unreadSessions(environment).map(({ sessionKey }) => tabKey(environment.id, sessionKey)),
        ),
      );
      const sessionsByTab = new Map<string, PersistedNativeAgentSession[]>();
      for (const session of await this.storage.readNativeAgentSessionsSnapshot()) {
        const key = tabKey(session.environmentId, session.logicalSessionKey);
        if (!failedTabs.has(key)) continue;
        const owned = sessionsByTab.get(key);
        if (owned) owned.push(session);
        else sessionsByTab.set(key, [session]);
      }
      const errors: unknown[] = [];
      for (const environment of failed) {
        await yieldToEventLoop();
        if (this.stopped) return;
        try {
          const pipelines = await this.storage.listBuildPipelinesForEnvironment(
            environment.projectId,
            environment.id,
          );
          const proven = provenFailures(environment, sessionsByTab, pipelines);
          if (proven.sessions.length || proven.source)
            await this.storage.replaceProvenEnvironmentFailures(environment.id, proven);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw errors[0];
    }
    if (!this.stopped) this.storage.recordEnvironmentCorrectionDone(CORRECTION);
  }

  stop(): void {
    this.stopped = true;
  }
}
