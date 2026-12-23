import { environmentKey, environmentRef, type BackendId } from "@orkestrator/protocol/federation";
import type { WindowAlert } from "@/stores/alertsStore";

/**
 * The window's list of what needs attention: which of the alerts rows belong to
 * each filter, and which of them need the user right now. The alerts pane, the
 * title-bar count and the app icon's badge are all read from here, so they
 * cannot disagree. Anything else that walks the same list (a "next one that
 * needs you" action) should use {@link rowsForFilter} with
 * {@link needsUserNow} rather than its own rule.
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
 * agents wait. An account belongs to a machine rather than an environment, and
 * an automation reports something without an environment waiting, so neither is
 * one. Keys name the machine by its real id, so two windows that
 * reach one environment by different routes report the same key.
 */
export function environmentsNeedingUser(
  rows: readonly WindowAlert[],
  commandNodeId: BackendId,
): string[] {
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.target.kind === "account" || row.target.kind === "automation" || !needsUserNow(row))
      continue;
    keys.add(environmentKey(environmentRef(row.nodeId ?? commandNodeId, row.target.environmentId)));
  }
  return Array.from(keys).sort();
}
