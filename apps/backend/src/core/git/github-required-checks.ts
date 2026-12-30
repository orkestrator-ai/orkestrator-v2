/**
 * Which checks the base branch requires that a pull request does not pass, by
 * name: from classic branch protection and from rulesets.
 *
 * Read only when GitHub blocks a merge while Orkestrator's own setting does
 * not ask for checks, so the coordinator can say what stands in the way.
 */
import { isFailingCheck } from "@orkestrator/protocol/github-pull-request-checks";
import type { GitHubPullRequestRef } from "@orkestrator/protocol/github-pull-requests";
import {
  assertPullRequestRef,
  getJson,
  loadChecks,
  loadPullRequestRecord,
  pullHeadSha,
  pullRequestClient,
  repoPath,
  type GitHubPullRequestClient,
  type GitHubPullRequestRequestOptions,
} from "./github-pull-requests.js";
import { encodePathSegment } from "./github.js";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const names = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];

async function requiredContexts(
  client: GitHubPullRequestClient,
  ref: GitHubPullRequestRef,
  branch: string,
): Promise<{ required: string[]; unread?: unknown }> {
  const segment = encodePathSegment(branch);
  const read = async (path: string, operation: string): Promise<unknown> =>
    (await getJson(client, `${repoPath(ref)}/${path}`, operation)).data;
  const settled = await Promise.allSettled([
    read(`branches/${segment}`, "load the base branch"),
    read(`rules/branches/${segment}?per_page=100`, "load the base branch's rules"),
  ]);
  // One of the two answers; an account without access to the other still learns something.
  if (settled.every((entry) => entry.status === "rejected"))
    throw (settled[0] as PromiseRejectedResult).reason;
  const [protection, rules] = settled.map((entry) =>
    entry.status === "fulfilled" ? entry.value : null,
  );
  const required =
    isRecord(protection) && isRecord(protection.protection)
      ? protection.protection.required_status_checks
      : null;
  const found = isRecord(required) ? names(required.contexts) : [];
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!isRecord(rule) || rule.type !== "required_status_checks" || !isRecord(rule.parameters))
      continue;
    const checks = rule.parameters.required_status_checks;
    if (!Array.isArray(checks)) continue;
    found.push(...names(checks.map((check) => (isRecord(check) ? check.context : undefined))));
  }
  const failed = settled.find((entry) => entry.status === "rejected");
  return {
    required: [...new Set(found)],
    ...(failed ? { unread: (failed as PromiseRejectedResult).reason } : {}),
  };
}

export interface UnmetRequiredChecks {
  headSha: string;
  /** Finished without passing. */
  failed: string[];
  /** Never reported for this commit. */
  missing: string[];
  pending: string[];
  /** Any check of this commit still runs, required or not. */
  running: boolean;
  /** When a check of this commit last started or finished, and when the pull request was opened. */
  latestCheckAt: string | null;
  createdAt: string | null;
  /** Why branch protection or the rulesets could not be read, so names may be missing. */
  unread?: unknown;
}

export async function readUnmetRequiredChecks(
  token: string,
  ref: GitHubPullRequestRef,
  options: GitHubPullRequestRequestOptions,
): Promise<UnmetRequiredChecks> {
  assertPullRequestRef(ref);
  const client = pullRequestClient(token, options);
  const pull = await loadPullRequestRecord(client, ref);
  const base = isRecord(pull.base) && typeof pull.base.ref === "string" ? pull.base.ref : "";
  const headSha = pullHeadSha(pull);
  const [{ required, unread }, { checks, latestAt }] = await Promise.all([
    requiredContexts(client, ref, base),
    loadChecks(client, ref, headSha, true),
  ]);
  const unmet: UnmetRequiredChecks = {
    headSha,
    failed: [],
    missing: [],
    pending: [],
    running: checks.some((check) => check.conclusion === "pending"),
    latestCheckAt: latestAt,
    createdAt: typeof pull.created_at === "string" ? pull.created_at : null,
    ...(unread === undefined ? {} : { unread }),
  };
  for (const name of required) {
    const runs = checks.filter((check) => check.name === name);
    if (runs.length === 0) unmet.missing.push(name);
    else if (runs.some(isFailingCheck)) unmet.failed.push(name);
    else if (runs.some((check) => check.conclusion === "pending")) unmet.pending.push(name);
  }
  return unmet;
}

/** Check names for a sentence, bounded. */
export const quoteChecks = (checks: readonly string[]): string => {
  const shown = checks.slice(0, 8).map((name) => `“${name.replace(/\s+/g, " ").slice(0, 120)}”`);
  return `${shown.join(", ")}${checks.length > shown.length ? ` and ${checks.length - shown.length} more` : ""}`;
};

/** One sentence naming the checks, or null when none stands in the way. */
export function requiredChecksMessage(
  unmet: Pick<UnmetRequiredChecks, "failed" | "missing" | "pending">,
): string | null {
  const parts = [
    ...(unmet.failed.length > 0 ? [`${quoteChecks(unmet.failed)} failed`] : []),
    ...(unmet.missing.length > 0 ? [`${quoteChecks(unmet.missing)} did not run`] : []),
    ...(unmet.pending.length > 0 ? [`${quoteChecks(unmet.pending)} did not finish yet`] : []),
  ];
  return parts.length > 0
    ? `The branch protection on GitHub requires checks this pull request does not pass: ${parts.join("; ")}.`
    : null;
}
