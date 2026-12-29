/**
 * Clears unread work without its tab being shown: "Mark as read" in an
 * environment's menu, and the failure of a tab that was closed. Loaded when
 * one of them is used.
 *
 * The backend refuses a clear whose activity token is no longer the
 * environment's (`set_environment_unread`), so each clear is decided from the
 * record as it is now and decided again when it was refused. What arrived
 * after the user looked is therefore never cleared with the rest.
 */
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { isFinishedAttentionReason } from "@orkestrator/protocol/environment-attention";
import { environmentStore } from "@/stores/environmentStore";
import type { Environment } from "@/types";

/** The environment's own machine, wherever it is. */
export interface UnreadOwner {
  getEnvironment(environmentId: string): Promise<Environment | null>;
  setEnvironmentUnread(
    environmentId: string,
    unread: boolean,
    expectedLastActivityAt?: string | null,
    sessionKeys?: readonly string[],
  ): Promise<Environment>;
}

type UnreadSession = NonNullable<Environment["unreadSessionEntries"]>[number];

/** Activity that keeps moving is left for the next click, not chased. */
const MAX_CLEAR_ATTEMPTS = 4;

const activityToken = (record: Environment): string | null => record.lastActivityAt ?? null;

function unreadSessions(record: Environment): Pick<UnreadSession, "sessionKey" | "activityAt">[] {
  return (
    record.unreadSessionEntries ??
    (record.unreadSessionKeys ?? []).map((sessionKey) => ({
      sessionKey,
      activityAt: record.lastActivityAt ?? "",
    }))
  );
}

/** Whether `at` is known and not after `seen`. */
function coveredBy(at: string | undefined, seen: string | null): boolean {
  const time = Date.parse(at ?? "");
  const until = Date.parse(seen ?? "");
  return Number.isFinite(time) && Number.isFinite(until) && time <= until;
}

interface ClearSelection {
  sessionKeys: string[];
  /** The work no tab owns. */
  environment: boolean;
}

async function clearSelected(
  owner: UnreadOwner,
  environmentId: string,
  select: (record: Environment) => ClearSelection,
): Promise<Environment | null> {
  let record = await owner.getEnvironment(environmentId);
  for (let attempt = 0; record?.hasUnreadWork && attempt < MAX_CLEAR_ATTEMPTS; attempt++) {
    const token = activityToken(record);
    const { sessionKeys, environment } = select(record);
    if (sessionKeys.length) {
      record = await owner.setEnvironmentUnread(environmentId, false, token, sessionKeys);
      if (activityToken(record) !== token) continue;
    }
    if (environment) {
      record = await owner.setEnvironmentUnread(environmentId, false, token, []);
      if (activityToken(record) !== token) continue;
    }
    break;
  }
  return record;
}

/**
 * Marks as read what the environment's row showed: everything unread up to
 * `seenActivityAt`, the row's own `lastActivityAt`. A failure recorded since
 * stays, and so does work without a time once anything newer has happened.
 */
export async function markEnvironmentRead(
  owner: UnreadOwner,
  environmentId: string,
  seenActivityAt: string | null,
): Promise<Environment | null> {
  const nothingSince = (record: Environment) => activityToken(record) === seenActivityAt;
  const record = await clearSelected(owner, environmentId, (current) => {
    const all = nothingSince(current);
    const reason = current.unreadEnvironmentReason;
    const recordedAt =
      reason === "agent_failed"
        ? current.unreadEnvironmentFailureAt
        : isFinishedAttentionReason(reason)
          ? current.unreadEnvironmentFinishedAt
          : undefined;
    return {
      sessionKeys: unreadSessions(current)
        .filter(({ activityAt }) => all || coveredBy(activityAt, seenActivityAt))
        .map(({ sessionKey }) => sessionKey),
      environment: all || coveredBy(recordedAt, seenActivityAt),
    };
  });
  // Work past the owner's bound on unread sessions names no session, so only
  // an outright dismissal clears it.
  if (record?.unreadSessionOverflow && nothingSince(record))
    return owner.setEnvironmentUnread(environmentId, false);
  return record;
}

/**
 * Clears the named sessions' unread work, each only while it is still the work
 * the user was told about (`at`; unknown when the row had no time for it).
 */
export function clearUnreadSessions(
  owner: UnreadOwner,
  environmentId: string,
  sessions: readonly { sessionKey: string; at?: string }[],
): Promise<Environment | null> {
  const told = new Map(sessions.map(({ sessionKey, at }) => [sessionKey, at]));
  return clearSelected(owner, environmentId, (record) => ({
    sessionKeys: unreadSessions(record)
      .filter(({ sessionKey, activityAt }) => {
        if (!told.has(sessionKey)) return false;
        const at = told.get(sessionKey);
        return at === undefined || coveredBy(activityAt, at);
      })
      .map(({ sessionKey }) => sessionKey),
    environment: false,
  }));
}

/** Shows a clear in this window at once; the owner's own announcement follows. */
export function applyUnreadRecord(scope: NodeScope, record: Environment | null): void {
  if (!record) return;
  const store = scope.store(environmentStore).getState();
  const current = store.getEnvironmentById(record.id);
  if (!current || (current.unreadRevision ?? 0) > (record.unreadRevision ?? 0)) return;
  store.updateEnvironment(record.id, {
    hasUnreadWork: record.hasUnreadWork === true,
    unreadReason: record.unreadReason,
    unreadSessionKeys: record.unreadSessionKeys,
    unreadSessionEntries: record.unreadSessionEntries,
    unreadEnvironmentReason: record.unreadEnvironmentReason,
    unreadEnvironmentFailureAt: record.unreadEnvironmentFailureAt,
    unreadEnvironmentFailureSource: record.unreadEnvironmentFailureSource,
    unreadEnvironmentFinishedAt: record.unreadEnvironmentFinishedAt,
    unreadSessionOverflow: record.unreadSessionOverflow,
    unreadRevision: record.unreadRevision,
  });
}
