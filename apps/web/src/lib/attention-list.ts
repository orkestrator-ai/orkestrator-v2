import { environmentKey, environmentRef, type BackendId } from "@orkestrator/protocol/federation";
import type { WindowAlert } from "@/stores/alertsStore";

/**
 * The window's list of what needs attention: which of the alerts rows belong to
 * each filter, and which of them need the user right now. The alerts pane, the
 * title-bar count and the app icon's badge are all read from here, so they
 * cannot disagree. "Send and go to next" walks the same list through
 * {@link rowsToVisitNext}; anything else that walks it should use
 * {@link rowsForFilter} with {@link needsUserNow} rather than its own rule.
 *
 * What counts in one environment is decided by its owner's summary
 * (`@orkestrator/protocol/attention-list`); this module only sorts the rows.
 */
export const ATTENTION_FILTERS = [
  "needs-you",
  "questions",
  "failures",
  "accounts",
  "automations",
  "finished",
] as const;

export type AttentionFilter = (typeof ATTENTION_FILTERS)[number];
export type AttentionCounts = Record<AttentionFilter, number>;

export function isAttentionFilter(value: unknown): value is AttentionFilter {
  return ATTENTION_FILTERS.includes(value as AttentionFilter);
}

const FILTER_FOR_KIND: Record<
  WindowAlert["target"]["kind"],
  Exclude<AttentionFilter, "needs-you">
> = {
  question: "questions",
  error: "failures",
  deletion: "failures",
  coordinator: "failures",
  account: "accounts",
  automation: "automations",
  finished: "finished",
};

/** The rows a filter lists, newest first as the store keeps them. */
export function rowsForFilter(rows: readonly WindowAlert[], filter: AttentionFilter) {
  return rows.filter((row) => {
    if (row.removed) return false;
    const kind = FILTER_FOR_KIND[row.target.kind];
    return filter === "needs-you" ? kind !== "finished" : kind === filter;
  });
}

/**
 * The row still asks something of the user. A question asks until it is
 * answered, however often it was opened; a failure, an account or something an
 * automation reported until it is
 * read or cleared; finished work never does.
 */
export function needsUserNow(row: WindowAlert): boolean {
  if (row.removed) return false;
  if (row.target.kind === "finished") return false;
  return row.target.kind === "question" ? row.active : !row.read;
}

/** The row is counted by its own filter: it needs the user, or is work not yet viewed. */
export function isOutstanding(row: WindowAlert): boolean {
  return row.target.kind === "finished" ? !row.removed && !row.read : needsUserNow(row);
}

/** The agent tab a message is sent from. */
export interface AttentionOrigin {
  nodeId: BackendId;
  environmentId: string;
  tabId: string;
}

type EnvironmentTarget = Extract<
  WindowAlert["target"],
  { projectId: string; environmentId: string }
>;

/** The alert is about an environment the window can open. */
export function inEnvironment(target: WindowAlert["target"]): target is EnvironmentTarget {
  return target.kind === "question" || target.kind === "error" || target.kind === "finished";
}

/**
 * Opening the row can reach a tab: it names one, or an agent's wait will once
 * the owner's registry answers. Setup approval, an environment's own failure
 * and work no tab owns would open the environment alone, what an automation
 * reported opens in a dialog, a stopped coordinator opens its project, and an
 * unfinished deletion has nothing to open.
 */
export function leadsToTab({ target }: WindowAlert): boolean {
  if (!inEnvironment(target)) return false;
  return !!target.tabId || (target.kind === "question" && !target.request);
}

/** Someone who waits comes before a failure, and a failure before finished work. */
const VISIT_ORDER = { question: 0, error: 1, finished: 2 } as const;

/**
 * Where "Send and go to next" can take the user from `origin`, best first:
 * waiting, then failed, then finished, oldest first within each. Unlike the
 * sidebar's activity order, which puts unread work above waiting work.
 *
 * Never the tab being sent from. A row of the same environment whose tab is
 * unknown or only guessed is left out too: it would open that same tab. A row
 * that leads to no tab ({@link leadsToTab}) is not a destination on any machine.
 */
export function rowsToVisitNext(
  rows: readonly WindowAlert[],
  origin: AttentionOrigin,
  commandNodeId: BackendId,
): WindowAlert[] {
  const ranked = rows.flatMap((row) => {
    const { target } = row;
    if (!inEnvironment(target)) return [];
    if (!isOutstanding(row) || !leadsToTab(row)) return [];
    if (
      (row.nodeId ?? commandNodeId) === origin.nodeId &&
      target.environmentId === origin.environmentId &&
      (!target.tabId || target.provisional || target.tabId === origin.tabId)
    )
      return [];
    return [{ row, rank: VISIT_ORDER[target.kind] }];
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.row.at - b.row.at).map(({ row }) => row);
}

export function countAttention(rows: readonly WindowAlert[]): AttentionCounts {
  const counts: AttentionCounts = {
    "needs-you": 0,
    questions: 0,
    failures: 0,
    accounts: 0,
    automations: 0,
    finished: 0,
  };
  for (const row of rows) {
    if (!isOutstanding(row)) continue;
    counts[FILTER_FOR_KIND[row.target.kind]] += 1;
    if (needsUserNow(row)) counts["needs-you"] += 1;
  }
  return counts;
}

/**
 * The environments behind {@link needsUserNow}, each once however many of its
 * agents wait. An account belongs to a machine rather than an environment, an
 * automation reports something without an environment waiting, a coordinator
 * belongs to a project, and an environment whose deletion did not finish is
 * gone, so none of them is one. Keys name the machine by its real id, so two
 * windows that reach one environment by different routes report the same key.
 */
export function environmentsNeedingUser(
  rows: readonly WindowAlert[],
  commandNodeId: BackendId,
): string[] {
  const keys = new Set<string>();
  for (const row of rows) {
    if (!inEnvironment(row.target) || !needsUserNow(row)) continue;
    keys.add(environmentKey(environmentRef(row.nodeId ?? commandNodeId, row.target.environmentId)));
  }
  return Array.from(keys).sort();
}
