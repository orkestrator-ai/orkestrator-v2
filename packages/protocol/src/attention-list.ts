import type { FailureSource } from "./environment-attention.js";
import { failureReason, type FailureReason } from "./failure-reasons.js";
import type { NodeEnvironmentSummary, UserRequestSummary } from "./node-summaries.js";

/**
 * What in an environment needs the user, read from its summary: the one
 * definition behind the window's alerts (`AlertObserver`, and through it the
 * title-bar count and the app icon's badge) and the coordinator's
 * `list_waiting_on_user`. Change a rule here, not in a reader, so the two
 * cannot disagree about what waits on the user.
 *
 * Content-free: tabs, times and fixed causes, never what an agent wrote.
 */

/** What a failure is about: the environment, its deletion, or an agent's turn. */
export type AttentionFailureCause = "environment" | "deletion" | "turn";

export interface AttentionTab {
  /** Absent when no tab owns the work. */
  tabId?: string;
  /** The owner's time for this occurrence; a new time is a new occurrence. */
  at?: string;
}

/** One unread failure. */
export interface UnreadFailure extends AttentionTab {
  /** Set when a build recorded a failure no tab owns; its owner said so. */
  source?: "build-pipeline";
  /** Why, when its owner stored a reason this version knows. */
  reason?: FailureReason;
}

export function failureSource({ tabId, source }: UnreadFailure): FailureSource {
  return tabId ? "agent" : (source ?? "unknown");
}

export interface EnvironmentAttentionItems {
  /** The environment's own failure, apart from its agents'. */
  problem: Exclude<AttentionFailureCause, "turn"> | null;
  /** Agent turns that failed and nobody has looked at. */
  failedTurns: UnreadFailure[];
  /**
   * Those failures are over: the environment was stopped or restarted since,
   * and only their unread markers are left. They no longer need the user.
   */
  failedTurnsSettled: boolean;
  /** An agent is stopped on a question, an approval or a prompt. */
  waiting: boolean;
  /**
   * Requests left with the user that no agent's own state shows: each stays
   * until it is answered, whoever looks at it.
   */
  requests: UserRequestSummary[];
  /** Finished work nobody has looked at. Never something that needs the user. */
  finished: AttentionTab[];
}

type AttentionFacts = Pick<
  NodeEnvironmentSummary,
  | "status"
  | "activity"
  | "deleting"
  | "deleteFailure"
  | "lifecycleFailed"
  | "alertTabs"
  | "finishedTabs"
  | "environmentFinished"
  | "environmentFinishedAt"
  | "environmentFailureAt"
  | "environmentFailureSource"
  | "environmentFailureReason"
  | "unreadReason"
  | "hasWaitingNativeTab"
  | "waitingTmuxTabs"
  | "userRequests"
>;

const attentionTab = ({
  tabId,
  activityAt,
}: {
  tabId: string;
  activityAt?: string;
}): AttentionTab => ({
  tabId,
  ...(activityAt ? { at: activityAt } : {}),
});

function reasonOf(value: unknown): Pick<UnreadFailure, "reason"> {
  const reason = failureReason(value);
  return reason ? { reason } : {};
}

/**
 * An environment's unread failures: each failed tab, then the one no tab owns.
 *
 * Work no tab owns stands beside the tabs' own and carries the owner's time
 * for it, so a later one is new. Without that time, only an older owner's one
 * reason says there was a failure, and it then covers the tabs too.
 */
export function unreadFailures(
  env: Pick<
    NodeEnvironmentSummary,
    | "alertTabs"
    | "environmentFailureAt"
    | "environmentFailureSource"
    | "environmentFailureReason"
    | "unreadReason"
  >,
): UnreadFailure[] {
  const failed: UnreadFailure[] = (env.alertTabs ?? [])
    .filter((tab) => tab.reason === "agent_failed")
    .map((tab) => ({ ...attentionTab(tab), ...reasonOf(tab.failureReason) }));
  if (env.environmentFailureAt)
    failed.push({
      at: env.environmentFailureAt,
      ...(env.environmentFailureSource ? { source: env.environmentFailureSource } : {}),
      ...reasonOf(env.environmentFailureReason),
    });
  else if (!failed.length && env.unreadReason === "agent_failed")
    failed.push(reasonOf(env.environmentFailureReason));
  return failed;
}

const failureTime = ({ at }: AttentionTab): number => {
  const time = Date.parse(at ?? "");
  return Number.isFinite(time) ? time : 0;
};

/** Newest first; one without a time counts as the oldest. */
export function newestFailuresFirst<T extends { at?: string }>(failures: readonly T[]): T[] {
  return [...failures].sort((a, b) => failureTime(b) - failureTime(a));
}

export function environmentAttentionItems(env: AttentionFacts): EnvironmentAttentionItems {
  // One being deleted asks for nothing more, unless the deletion itself failed.
  if (env.deleting || env.deleteFailure)
    return {
      problem: env.deleteFailure ? "deletion" : null,
      failedTurns: [],
      failedTurnsSettled: false,
      waiting: false,
      requests: [],
      finished: [],
    };
  const finished = (env.finishedTabs ?? []).map(attentionTab);
  if (env.environmentFinished)
    finished.push(env.environmentFinishedAt ? { at: env.environmentFinishedAt } : {});
  // Setup held for approval is recorded as a failed setup, but nothing failed.
  const setupHeld = env.userRequests?.some(({ kind }) => kind === "setup-approval");
  return {
    problem: !setupHeld && (env.status === "error" || env.lifecycleFailed) ? "environment" : null,
    failedTurns: unreadFailures(env),
    failedTurnsSettled: env.status !== "running",
    waiting:
      env.status === "running" &&
      (env.activity === "waiting" ||
        env.hasWaitingNativeTab === true ||
        (env.waitingTmuxTabs?.length ?? 0) > 0),
    // A shell prompt ends with its environment; the others outlive a stop.
    requests: (env.userRequests ?? []).filter(
      ({ kind }) => kind !== "shell" || env.status === "running",
    ),
    finished,
  };
}
