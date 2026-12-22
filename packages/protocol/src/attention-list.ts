import type { NodeEnvironmentSummary } from "./node-summaries.js";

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

export interface EnvironmentAttentionItems {
  /** The environment's own failure, apart from its agents'. */
  problem: Exclude<AttentionFailureCause, "turn"> | null;
  /** Agent turns that failed and nobody has looked at. */
  failedTurns: AttentionTab[];
  /**
   * Those failures are over: the environment was stopped or restarted since,
   * and only their unread markers are left. They no longer need the user.
   */
  failedTurnsSettled: boolean;
  /** An agent is stopped on a question, an approval or a prompt. */
  waiting: boolean;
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
  | "environmentFailureAt"
  | "unreadReason"
  | "hasWaitingNativeTab"
  | "waitingTmuxTabs"
>;

const attentionTab = ({ tabId, activityAt }: { tabId: string; activityAt?: string }) => ({
  tabId,
  ...(activityAt ? { at: activityAt } : {}),
});

export function environmentAttentionItems(env: AttentionFacts): EnvironmentAttentionItems {
  // One being deleted asks for nothing more, unless the deletion itself failed.
  if (env.deleting || env.deleteFailure)
    return {
      problem: env.deleteFailure ? "deletion" : null,
      failedTurns: [],
      failedTurnsSettled: false,
      waiting: false,
      finished: [],
    };
  const failed = (env.alertTabs ?? [])
    .filter((tab) => tab.reason === "agent_failed")
    .map(attentionTab);
  const finished = (env.finishedTabs ?? []).map(attentionTab);
  return {
    problem: env.status === "error" || env.lifecycleFailed ? "environment" : null,
    // A failure no tab owns carries the owner's time for it, so a later one is new.
    failedTurns:
      failed.length || env.unreadReason !== "agent_failed"
        ? failed
        : [env.environmentFailureAt ? { at: env.environmentFailureAt } : {}],
    failedTurnsSettled: env.status !== "running",
    waiting:
      env.status === "running" &&
      (env.activity === "waiting" ||
        env.hasWaitingNativeTab === true ||
        (env.waitingTmuxTabs?.length ?? 0) > 0),
    finished: finished.length || !env.environmentFinished ? finished : [{}],
  };
}
