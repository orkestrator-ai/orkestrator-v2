/**
 * What an environment's unread badge holds, and when a success replaces a
 * failure in it (docs/architecture/unread-attention.md).
 *
 * Pure changes to one record. The caller holds the environment lease, has
 * already moved `lastActivityAt` to the event being recorded, and saves.
 *
 * A failure stays until someone sees it or the same work succeeds: a later
 * turn of the same tab, or a later run of the same source once nothing of that
 * source is still failed. Everything else leaves it, with its own time, so a
 * kept failure is never mistaken for a new one. The shown reason may be another
 * one meanwhile: a question or a wait covers a failure without settling it.
 */
import {
  isFinishedAttentionReason,
  preferredUnreadReason,
} from "@orkestrator/protocol/environment-attention";
import type {
  AgentActivitySource,
  Environment,
  EnvironmentUnreadReason,
  UnreadEnvironmentFailure,
} from "../models.js";

/** At most this many sessions are attributed to one unread badge. */
export const MAX_UNREAD_SESSION_KEYS = 32;
/** A logical session key longer than this is not attributed. */
export const MAX_UNREAD_SESSION_KEY_LENGTH = 2_048;

export type UnreadSessionEntry = NonNullable<Environment["unreadSessionEntries"]>[number];

/** A source's work that ended well while nothing of that source is still failed. */
export interface SourceSuccess {
  source: AgentActivitySource;
  /**
   * Ids of the source's completed pieces of work (a pipeline, a run, a review).
   * Failures of the tabs they ran, whose session keys carry the id, go with
   * theirs: a retried step runs in a new tab, so nothing else could.
   */
  work?: readonly string[];
}

export interface UnreadWork {
  reason: EnvironmentUnreadReason;
  /** The logical session it happened in. Without one it is environment-wide. */
  sessionKey?: string;
  /** For an environment-wide failure: what failed, when the caller knows. */
  source?: AgentActivitySource;
  /** Someone stopped the turn, or nothing shows how it ended: no success is proven. */
  stopped?: boolean;
  succeeded?: SourceSuccess;
}

/** Failures whose later success is proven, each named by its recorded time. */
export interface ProvenFailures {
  sessions: readonly { sessionKey: string; at: string }[];
  /** `finishedAt` is when the later work of that source ended. */
  source?: { source: AgentActivitySource; at: string; finishedAt: string };
}

export function isUnreadSessionKey(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= MAX_UNREAD_SESSION_KEY_LENGTH
  );
}

export function unreadSessions(environment: Environment): UnreadSessionEntry[] {
  if (!environment.hasUnreadWork) return [];
  return (
    environment.unreadSessionEntries ??
    (environment.unreadSessionKeys ?? []).filter(isUnreadSessionKey).map((sessionKey) => ({
      sessionKey,
      reason: environment.unreadReason ?? "agent_finished",
      activityAt: environment.lastActivityAt ?? new Date(0).toISOString(),
    }))
  );
}

export function unreadEnvironmentReason(
  environment: Environment,
): EnvironmentUnreadReason | undefined {
  if (!environment.hasUnreadWork) return undefined;
  return (
    environment.unreadEnvironmentReason ??
    (environment.unreadSessionKeys?.length || environment.unreadSessionOverflow
      ? undefined
      : (environment.unreadReason ?? "marked_unread"))
  );
}

const newestFailureAt = (failures: readonly UnreadEnvironmentFailure[]) =>
  failures.map(({ at }) => at).reduce((a, b) => (Date.parse(b) >= Date.parse(a) ? b : a));

/**
 * The environment-wide failures still unread. The list counts only while it
 * agrees with `unreadEnvironmentFailureAt`: a backend that predates it writes
 * that time alone, and its record then holds one failure.
 */
export function unreadEnvironmentFailures(environment: Environment): UnreadEnvironmentFailure[] {
  const reason = unreadEnvironmentReason(environment);
  if (!reason) return [];
  const at = environment.unreadEnvironmentFailureAt;
  const stored = environment.unreadEnvironmentFailures;
  if (stored?.length && at !== undefined && newestFailureAt(stored) === at) return stored;
  if (reason !== "agent_failed") return [];
  const source = environment.unreadEnvironmentFailureSource;
  return [
    {
      ...(source ? { source } : {}),
      at: at ?? environment.lastActivityAt ?? new Date(0).toISOString(),
    },
  ];
}

/** Publish the compatibility fields and the entries in the same durable write. */
function writeUnreadWork(
  environment: Environment,
  sessions: UnreadSessionEntry[],
  environmentReason: EnvironmentUnreadReason | undefined,
  failures: UnreadEnvironmentFailure[],
  overflow = false,
): void {
  environment.unreadRevision = (environment.unreadRevision ?? 0) + 1;
  environment.hasUnreadWork = sessions.length > 0 || environmentReason !== undefined || overflow;
  if (sessions.length) {
    environment.unreadSessionEntries = sessions;
    environment.unreadSessionKeys = sessions.map(({ sessionKey }) => sessionKey);
  } else {
    delete environment.unreadSessionEntries;
    delete environment.unreadSessionKeys;
  }
  if (environmentReason) environment.unreadEnvironmentReason = environmentReason;
  else delete environment.unreadEnvironmentReason;
  delete environment.unreadEnvironmentFailureSource;
  if (environmentReason && failures.length) {
    environment.unreadEnvironmentFailures = failures;
    environment.unreadEnvironmentFailureAt = newestFailureAt(failures);
  } else {
    delete environment.unreadEnvironmentFailures;
    delete environment.unreadEnvironmentFailureAt;
  }
  if (!isFinishedAttentionReason(environmentReason)) delete environment.unreadEnvironmentFinishedAt;
  if (overflow) environment.unreadSessionOverflow = true;
  else delete environment.unreadSessionOverflow;
  const reason = preferredUnreadReason(environmentReason, sessions, overflow);
  if (reason) environment.unreadReason = reason;
  else delete environment.unreadReason;
}

/** When the session's unread failure was recorded, shown or covered by a question. */
const sessionFailedAt = (entry: UnreadSessionEntry | undefined) =>
  entry?.reason === "agent_failed" ? entry.activityAt : entry?.failedAt;

/** The entries without the failures of tabs that `work` ran. */
function withoutWorkFailures(
  sessions: UnreadSessionEntry[],
  work: readonly string[] = [],
): UnreadSessionEntry[] {
  if (!work.length) return sessions;
  return sessions.flatMap((entry) => {
    if (
      sessionFailedAt(entry) === undefined ||
      !entry.sessionKey.split(":").some((part) => work.includes(part))
    )
      return [entry];
    if (entry.reason === "agent_failed") return [];
    const { failedAt: _failedAt, ...rest } = entry;
    return [rest];
  });
}

export function attributeUnreadWork(environment: Environment, work: UnreadWork): void {
  const { reason, sessionKey, source, succeeded } = work;
  const sessions = withoutWorkFailures(unreadSessions(environment), succeeded?.work);
  const environmentReason = unreadEnvironmentReason(environment);
  const overflow = environment.unreadSessionOverflow === true;
  const failures = unreadEnvironmentFailures(environment).filter(
    (failure) => !succeeded || failure.source !== succeeded.source,
  );
  if (!isUnreadSessionKey(sessionKey)) {
    const recordedAt = environment.lastActivityAt ?? new Date().toISOString();
    // The newest failure of a source stands for its earlier ones.
    const kept =
      reason === "agent_failed"
        ? [
            ...failures.filter((failure) => failure.source !== source),
            { ...(source ? { source } : {}), at: recordedAt },
          ]
        : failures;
    const next = isFinishedAttentionReason(reason) && kept.length ? "agent_failed" : reason;
    writeUnreadWork(environment, sessions, next, kept, overflow);
    if (isFinishedAttentionReason(next)) environment.unreadEnvironmentFinishedAt = recordedAt;
    return;
  }
  const remaining = sessions.filter((entry) => entry.sessionKey !== sessionKey);
  if (remaining.length >= MAX_UNREAD_SESSION_KEYS) {
    writeUnreadWork(environment, sessions, environmentReason, failures, true);
    return;
  }
  const activityAt = environment.lastActivityAt ?? new Date(0).toISOString();
  const failedAt = sessionFailedAt(sessions.find((entry) => entry.sessionKey === sessionKey));
  if (reason === "agent_failed" || failedAt === undefined) {
    remaining.push({ sessionKey, reason, activityAt });
  } else if (!isFinishedAttentionReason(reason)) {
    remaining.push({ sessionKey, reason, activityAt, failedAt });
  } else if (work.stopped) {
    remaining.push({ sessionKey, reason: "agent_failed", activityAt: failedAt });
  } else {
    remaining.push({ sessionKey, reason, activityAt });
  }
  writeUnreadWork(environment, remaining, environmentReason, failures, overflow);
}

/** An explicit dismissal of everything unread. */
export function clearUnreadWork(environment: Environment): void {
  writeUnreadWork(environment, [], undefined, []);
}

/**
 * Drops the named sessions' entries, or with none named the environment-wide
 * work, its failures included. Answers whether anything was dropped.
 */
export function acknowledgeUnreadWork(
  environment: Environment,
  sessionKeys: readonly string[] | undefined,
): boolean {
  const sessions = unreadSessions(environment);
  const environmentReason = unreadEnvironmentReason(environment);
  const acknowledged = new Set(sessionKeys);
  const remaining = sessions.filter((entry) => !acknowledged.has(entry.sessionKey));
  const remainingReason = sessionKeys?.length ? environmentReason : undefined;
  if (remaining.length === sessions.length && remainingReason === environmentReason) return false;
  writeUnreadWork(
    environment,
    remaining,
    remainingReason,
    unreadEnvironmentFailures(environment),
    environment.unreadSessionOverflow,
  );
  return true;
}

/**
 * Turns each proven failure into the finish that should have replaced it, as
 * long as it is still the one the proof was about. Answers whether any was.
 */
export function replaceProvenFailures(environment: Environment, proven: ProvenFailures): boolean {
  const stored = unreadSessions(environment);
  const failures = unreadEnvironmentFailures(environment);
  const environmentReason = unreadEnvironmentReason(environment);
  const { source } = proven;
  const sessions = stored.map((entry): UnreadSessionEntry =>
    entry.reason === "agent_failed" &&
    proven.sessions.some((it) => it.sessionKey === entry.sessionKey && it.at === entry.activityAt)
      ? { ...entry, reason: "agent_finished" }
      : entry,
  );
  const remaining = failures.filter((it) => it.source !== source?.source || it.at !== source?.at);
  if (
    remaining.length === failures.length &&
    sessions.every((entry, index) => entry === stored[index])
  )
    return false;
  const reason =
    environmentReason === "agent_failed" && !remaining.length
      ? "agent_finished"
      : environmentReason;
  writeUnreadWork(environment, sessions, reason, remaining, environment.unreadSessionOverflow);
  if (source && reason !== environmentReason)
    environment.unreadEnvironmentFinishedAt = source.finishedAt;
  return true;
}
