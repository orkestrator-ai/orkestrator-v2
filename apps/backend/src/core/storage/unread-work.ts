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
import { failureReason, type FailureReason } from "@orkestrator/protocol/failure-reasons";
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

/** Pieces of one source's work (pipelines, runs, reviews) that ended well. */
export interface CompletedWork {
  source: AgentActivitySource;
  /**
   * Their ids. The failures of the tabs they ran go with them, also while a
   * sibling is still failed: a retried step runs in a new tab, and no later
   * completion names this work again.
   */
  work: readonly string[];
  /** Nothing of the source is still failed, so its environment-wide failure goes too. */
  settled: boolean;
}

export interface UnreadWork {
  reason: EnvironmentUnreadReason;
  /** The logical session it happened in. Without one it is environment-wide. */
  sessionKey?: string;
  /** For an environment-wide failure: what failed, when the caller knows. */
  source?: AgentActivitySource;
  /** For a failure: why, when the caller knows. */
  failureReason?: FailureReason;
  /** Someone stopped the turn, or nothing shows how it ended: no success is proven. */
  stopped?: boolean;
  completed?: CompletedWork;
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

const newestFailure = (failures: readonly UnreadEnvironmentFailure[]) =>
  failures.reduce((a, b) => (Date.parse(b.at) >= Date.parse(a.at) ? b : a));

const newestFailureAt = (failures: readonly UnreadEnvironmentFailure[]) =>
  newestFailure(failures).at;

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

/** The failure `unreadEnvironmentFailureAt` is the time of, as far as the record says. */
export function newestUnreadEnvironmentFailure(
  environment: Environment,
): UnreadEnvironmentFailure | undefined {
  const failures = unreadEnvironmentFailures(environment);
  return failures.length ? newestFailure(failures) : undefined;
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

/**
 * Whether the piece of work `id` of `source` ran the session itself. Only the
 * keys that source gives its own sessions count, with the id where it puts it:
 * another tab's key may hold the same text anywhere else.
 */
function ranSession(
  environmentId: string,
  source: AgentActivitySource,
  id: string,
  sessionKey: string,
): boolean {
  const tab = `env-${environmentId}:`;
  switch (source) {
    case "build-pipeline":
      // A step opened in a tab, and the step's own session.
      return (
        sessionKey.startsWith(`${tab}build-pipeline-session:${id}:`) ||
        sessionKey.startsWith(`${id}:`)
      );
    case "graph-run":
      return (
        sessionKey.startsWith(`${tab}graph-run-session:${id}:`) ||
        sessionKey.startsWith(`graph:${id}:`)
      );
    case "multi-review":
      return (
        sessionKey === `${tab}multi-review-fix:${id}` ||
        sessionKey.startsWith(`${tab}multi-review-fix:${id}:`) ||
        sessionKey.startsWith(`${tab}multi-review-review:${id}:`) ||
        sessionKey.startsWith(`multi-review:${id}:`)
      );
    default:
      return false;
  }
}

const withoutFailure = ({
  failedAt: _failedAt,
  failureReason: _failureReason,
  ...entry
}: UnreadSessionEntry): UnreadSessionEntry => entry;

/** The field as stored: only a known reason, so nothing else can ever reach a record. */
const reasonField = (value: unknown): { failureReason?: FailureReason } => {
  const reason = failureReason(value);
  return reason ? { failureReason: reason } : {};
};

/** The entries without the failures of tabs that `completed` ran. */
function withoutWorkFailures(
  environment: Environment,
  completed: CompletedWork | undefined,
): UnreadSessionEntry[] {
  const sessions = unreadSessions(environment);
  if (!completed?.work.length) return sessions;
  const { source, work } = completed;
  return sessions.flatMap((entry) => {
    if (
      sessionFailedAt(entry) === undefined ||
      !work.some((id) => ranSession(environment.id, source, id, entry.sessionKey))
    )
      return [entry];
    return entry.reason === "agent_failed" ? [] : [withoutFailure(entry)];
  });
}

export function attributeUnreadWork(environment: Environment, work: UnreadWork): void {
  const { reason, sessionKey, source, completed } = work;
  const why = failureReason(work.failureReason);
  const sessions = withoutWorkFailures(environment, completed);
  const environmentReason = unreadEnvironmentReason(environment);
  const overflow = environment.unreadSessionOverflow === true;
  const failures = unreadEnvironmentFailures(environment).filter(
    (failure) => !completed?.settled || failure.source !== completed.source,
  );
  if (!isUnreadSessionKey(sessionKey)) {
    const recordedAt = environment.lastActivityAt ?? new Date().toISOString();
    // The newest failure of a source stands for its earlier ones.
    const kept =
      reason === "agent_failed"
        ? [
            ...failures.filter((failure) => failure.source !== source),
            { ...(source ? { source } : {}), at: recordedAt, ...(why ? { reason: why } : {}) },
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
  const earlier = sessions.find((entry) => entry.sessionKey === sessionKey);
  const failedAt = sessionFailedAt(earlier);
  if (reason === "agent_failed") {
    remaining.push({ sessionKey, reason, activityAt, ...reasonField(why) });
  } else if (failedAt === undefined) {
    remaining.push({ sessionKey, reason, activityAt });
  } else if (!isFinishedAttentionReason(reason)) {
    remaining.push({
      sessionKey,
      reason,
      activityAt,
      failedAt,
      ...reasonField(earlier?.failureReason),
    });
  } else if (work.stopped) {
    remaining.push({
      sessionKey,
      reason: "agent_failed",
      activityAt: failedAt,
      ...reasonField(earlier?.failureReason),
    });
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
 * The unread failures that work of `source` which ended well afterwards
 * replaces: those of the tabs it ran and, when `settled` says nothing of the
 * source is still failed, the source's own. For completions no activity edge
 * announces, so each is judged by when it ended.
 */
export function failuresReplacedBy(
  environment: Environment,
  {
    source,
    work,
    settled,
  }: {
    source: AgentActivitySource;
    work: readonly { id: string; endedAt: string }[];
    settled: boolean;
  },
): ProvenFailures {
  const endedAfter = (at: string) =>
    work.filter(({ endedAt }) => Date.parse(endedAt) > Date.parse(at));
  const failure = settled
    ? unreadEnvironmentFailures(environment).find((it) => it.source === source)
    : undefined;
  const later = failure && endedAfter(failure.at)[0];
  return {
    sessions: unreadSessions(environment).flatMap((entry) => {
      const at = sessionFailedAt(entry);
      return at !== undefined &&
        endedAfter(at).some(({ id }) => ranSession(environment.id, source, id, entry.sessionKey))
        ? [{ sessionKey: entry.sessionKey, at }]
        : [];
    }),
    ...(later ? { source: { source, at: failure.at, finishedAt: later.endedAt } } : {}),
  };
}

/**
 * Turns each proven failure into the finish that should have replaced it, as
 * long as it is still the one the proof was about. One covered by a question
 * leaves the question. Answers whether any was replaced.
 */
export function replaceProvenFailures(environment: Environment, proven: ProvenFailures): boolean {
  const stored = unreadSessions(environment);
  const failures = unreadEnvironmentFailures(environment);
  const environmentReason = unreadEnvironmentReason(environment);
  const { source } = proven;
  const sessions = stored.map((entry): UnreadSessionEntry => {
    const at = sessionFailedAt(entry);
    if (
      at === undefined ||
      !proven.sessions.some((it) => it.sessionKey === entry.sessionKey && it.at === at)
    )
      return entry;
    return entry.reason === "agent_failed"
      ? { ...withoutFailure(entry), reason: "agent_finished" }
      : withoutFailure(entry);
  });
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
