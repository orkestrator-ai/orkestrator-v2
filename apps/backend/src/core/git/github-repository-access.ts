/**
 * Reads of any GitHub repository and small writes to one, for the project
 * Coordinator's GitHub tools (docs/architecture/coordinator.md, "GitHub").
 *
 * Which repository a write may touch is decided by the caller: the commands
 * pass only the project's own repository here. These functions bound
 * everything they return (list lengths, bodies, comments, files, log tails
 * and the general read), so one answer cannot fill a conversation.
 *
 * Nothing here logs; error messages carry GitHub's short reason, never a
 * body, and the command layer strips the token from them.
 */
import { Kind, OperationTypeNode, parse } from "graphql/language/index.js";
import type { GitHubCheckAnnotation } from "@orkestrator/protocol/github-pull-request-checks";
import {
  encodePathSegment,
  GitHubApiError,
  githubRequest,
  isRecord,
  nextLink,
  numberValue,
  optionalString,
  requestUrl,
  sanitizeGitHubError,
  stringValue,
  type GitHubFetch,
  type GitHubRepositoryRef,
} from "./github.js";
import { reviewerPayload as splitReviewers } from "./github-pull-request-actions.js";

export const GITHUB_REPOSITORY_LIMITS = {
  listDefault: 30,
  listMax: 100,
  body: 20_000,
  comments: 50,
  discussionChars: 80_000,
  files: 300,
  jobs: 100,
  failedLogJobs: 5,
  logTailChars: 16_000,
  annotations: 10,
  annotationChars: 1_000,
  detailPages: 3,
  issuePages: 5,
  logDownloadBytes: 20 * 1024 * 1024,
  apiChars: 200_000,
  apiResponseBytes: 1024 * 1024,
  commentBody: 65_536,
  title: 1_024,
  names: 50,
} as const;

const L = GITHUB_REPOSITORY_LIMITS;
const LOG_TIMEOUT_MS = 30_000;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const DETAIL_PAGE_BYTES = 16 * 1024 * 1024;
const API_READ_OPTIONS = { maxResponseBytes: L.apiResponseBytes, jsonOnly: true };
const SCOPE_QUALIFIER = /^[(-]*(?:repo|org|user|owner|sort|type):/i;
const TYPE_QUALIFIER = /^[(-]*is:(?:issue|pr|pull-request)\)*$/i;
const UNSUCCESSFUL_JOBS = new Set([
  "failure",
  "timed_out",
  "startup_failure",
  "action_required",
  "cancelled",
  "stale",
]);

type Json = Record<string, unknown>;

/** `owner/name` as typed by a person or a model; a URL or anything else is refused. */
export function parseGitHubRepositoryName(value: string): GitHubRepositoryRef {
  const trimmed = value.trim().replace(/\.git$/i, "");
  const [owner, name, ...rest] = trimmed.split("/");
  if (
    rest.length > 0 ||
    !owner ||
    !name ||
    !OWNER.test(owner) ||
    !NAME.test(name) ||
    name === "." ||
    name === ".."
  ) {
    throw new GitHubApiError(`Expected repository as owner/name, got "${value.slice(0, 120)}".`, {
      code: "validation",
    });
  }
  return { owner, name };
}

export function gitHubRepositoryName(ref: GitHubRepositoryRef): string {
  return `${ref.owner}/${ref.name}`;
}

function repoPath(ref: GitHubRepositoryRef): string {
  return `/repos/${encodePathSegment(ref.owner)}/${encodePathSegment(ref.name)}`;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new GitHubApiError(`${name} must be a positive integer.`, { code: "validation" });
  }
  return value;
}

function listLimit(limit: number | undefined): number {
  if (limit === undefined) return L.listDefault;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new GitHubApiError("limit must be a positive integer.", { code: "validation" });
  }
  return Math.min(limit, L.listMax);
}

function names(values: readonly string[] | undefined, what: string): string[] {
  const list = (values ?? []).map((value) => value.trim()).filter(Boolean);
  if (list.length > L.names) {
    throw new GitHubApiError(`At most ${L.names} ${what} at once.`, { code: "validation" });
  }
  for (const value of list) {
    if (value.length > 100) {
      throw new GitHubApiError(`A ${what} entry is longer than 100 characters.`, {
        code: "validation",
      });
    }
  }
  return [...new Set(list)];
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (truncated)` : text;
}

function login(value: unknown): string | null {
  return isRecord(value) ? (optionalString(value.login) ?? null) : null;
}

function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((label) =>
      typeof label === "string" ? label : isRecord(label) ? stringValue(label.name) : "",
    )
    .filter(Boolean);
}

function logins(value: unknown): string[] {
  return Array.isArray(value) ? value.map(login).filter((item): item is string => !!item) : [];
}

function itemState(item: Json): string {
  if (item.merged_at || (isRecord(item.pull_request) && item.pull_request.merged_at))
    return "merged";
  return stringValue(item.state, "open");
}

function itemSummary(item: Json): Json {
  const isPullRequest = "pull_request" in item || "head" in item;
  return {
    number: numberValue(item.number),
    title: stringValue(item.title),
    state: itemState(item),
    htmlUrl: stringValue(item.html_url),
    author: login(item.user),
    labels: labelNames(item.labels),
    updatedAt: stringValue(item.updated_at),
    ...(isPullRequest ? { isPullRequest: true } : {}),
    ...(item.draft === true ? { isDraft: true } : {}),
    ...(typeof item.comments === "number" ? { comments: item.comments } : {}),
    ...(logins(item.assignees).length ? { assignees: logins(item.assignees) } : {}),
  };
}

function commentSummary(comment: Json): Json {
  return {
    id: numberValue(comment.id),
    author: login(comment.user),
    body: clip(stringValue(comment.body), L.body),
    createdAt: stringValue(comment.created_at),
    htmlUrl: stringValue(comment.html_url),
  };
}

function records(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

async function get<T = unknown>(
  token: string,
  path: string,
  operation: string,
  fetchImpl: GitHubFetch,
): Promise<{ data: T; next: string | null }> {
  const { data, response } = await githubRequest<T>(token, path, operation, {}, fetchImpl, {
    maxResponseBytes: DETAIL_PAGE_BYTES,
  });
  return { data, next: nextLink(response.headers.get("link")) };
}

type PageRead = { rows: Json[]; truncated: boolean; error?: GitHubApiError };

async function readPages(
  token: string,
  path: string,
  operation: string,
  fetchImpl: GitHubFetch,
  options: {
    pages: number;
    field?: string;
    filter?: (row: Json) => boolean;
    limit?: number;
    optional?: boolean;
  },
): Promise<PageRead> {
  const rows: Json[] = [];
  let next: string | null = path;
  let total = 0;
  let omitted = false;
  for (let page = 0; next && page < options.pages; page++) {
    try {
      const result: { data: unknown; next: string | null } = await get(
        token,
        next,
        operation,
        fetchImpl,
      );
      const envelope = isRecord(result.data) ? result.data : {};
      const list = options.field ? envelope[options.field] : result.data;
      if (!Array.isArray(list)) {
        throw new GitHubApiError(
          `GitHub returned an invalid response while trying to ${operation}.`,
          {
            code: "github",
          },
        );
      }
      const entries = records(list.slice(0, 100));
      omitted ||= list.length > 100;
      rows.push(...(options.filter ? entries.filter(options.filter) : entries));
      total = Math.max(total, numberValue(envelope.total_count));
      next = result.next;
      if (options.limit !== undefined && rows.length >= options.limit) {
        return {
          rows: rows.slice(0, options.limit),
          truncated: omitted || next !== null || rows.length > options.limit,
        };
      }
    } catch (error) {
      if (!options.optional || !(error instanceof GitHubApiError)) throw error;
      return { rows, truncated: true, error };
    }
  }
  return { rows, truncated: omitted || next !== null || total > rows.length };
}

function stateQualifier(state: string | undefined): string {
  if (state === "closed") return " is:closed";
  if (state === "all") return "";
  return " is:open";
}

async function searchItems(
  token: string,
  repository: GitHubRepositoryRef,
  kind: "issue" | "pr",
  args: { state?: string; labels?: readonly string[]; query?: string; limit: number },
  fetchImpl: GitHubFetch,
): Promise<{ items: Json[]; truncated: boolean }> {
  const labels = names(args.labels, "labels");
  // Keep quoted phrases together while removing scope and item-type qualifiers.
  const terms = (args.query ?? "").match(/(?:"(?:[^"\\]|\\.)*"|[^\s"])+/g) ?? [];
  const query = terms.filter((term) => !SCOPE_QUALIFIER.test(term) && !TYPE_QUALIFIER.test(term));
  const q = [
    `repo:${gitHubRepositoryName(repository)} is:${kind}${stateQualifier(args.state)}`,
    ...labels.map((label) => `label:${JSON.stringify(label)}`),
    ...query,
  ].join(" ");
  if (q.length > 1_000) {
    throw new GitHubApiError("The search query is too long.", { code: "validation" });
  }
  const { data, next } = await get<Json>(
    token,
    `/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${args.limit}`,
    `search ${kind === "pr" ? "pull requests" : "issues"}`,
    fetchImpl,
  );
  const expectedRepository = requestUrl(repoPath(repository)).toLowerCase();
  const rows = records(data?.items).filter((row) => {
    if (
      stringValue(row.repository_url).toLowerCase() !== expectedRepository ||
      isRecord(row.pull_request) !== (kind === "pr")
    )
      return false;
    const availableLabels = labelNames(row.labels).map((label) => label.toLowerCase());
    return labels.every((label) => availableLabels.includes(label.toLowerCase()));
  });
  const items = rows.slice(0, args.limit).map(itemSummary);
  return {
    items,
    truncated:
      next !== null ||
      data?.incomplete_results === true ||
      numberValue(data?.total_count, rows.length) > items.length,
  };
}

export async function listRepositoryIssues(
  token: string,
  repository: GitHubRepositoryRef,
  args: { state?: string; labels?: readonly string[]; query?: string; limit?: number },
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  const limit = listLimit(args.limit);
  if (args.query?.trim()) {
    const found = await searchItems(
      token,
      repository,
      "issue",
      { ...args, query: args.query, limit },
      fetchImpl,
    );
    return { repository: gitHubRepositoryName(repository), ...found };
  }
  const labels = names(args.labels, "labels");
  const params = new URLSearchParams({
    state: args.state ?? "open",
    sort: "updated",
    direction: "desc",
    per_page: "100",
  });
  if (labels.length) params.set("labels", labels.join(","));
  const { rows, truncated } = await readPages(
    token,
    `${repoPath(repository)}/issues?${params}`,
    "list issues",
    fetchImpl,
    { pages: L.issuePages, limit, filter: (item) => !("pull_request" in item) },
  );
  return {
    repository: gitHubRepositoryName(repository),
    items: rows.map(itemSummary),
    truncated,
  };
}

export async function listRepositoryPullRequests(
  token: string,
  repository: GitHubRepositoryRef,
  args: { state?: string; labels?: readonly string[]; query?: string; limit?: number },
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  const limit = listLimit(args.limit);
  if (args.query?.trim() || args.labels?.some((label) => label.trim())) {
    const found = await searchItems(token, repository, "pr", { ...args, limit }, fetchImpl);
    return { repository: gitHubRepositoryName(repository), ...found };
  }
  const params = new URLSearchParams({
    state: args.state ?? "open",
    sort: "updated",
    direction: "desc",
    per_page: String(limit),
  });
  const { data, next } = await get<unknown>(
    token,
    `${repoPath(repository)}/pulls?${params}`,
    "list pull requests",
    fetchImpl,
  );
  return {
    repository: gitHubRepositoryName(repository),
    items: records(data).map(itemSummary),
    truncated: next !== null,
  };
}

/**
 * The newest `L.comments` conversation comments, oldest first. GitHub lists
 * them oldest first, so a long thread reads its last page (and the one before
 * when that page is short).
 */
async function readDiscussion(
  token: string,
  repository: GitHubRepositoryRef,
  number: number,
  count: number,
  originalBody: string,
  fetchImpl: GitHubFetch,
): Promise<{
  body: string;
  comments: Json[];
  olderComments: number;
  discussionTruncated: boolean;
}> {
  // Reserve space for the newest comments even if the body contains characters
  // that require JSON escapes. Charge the actual serialized comment rows.
  const body = discussionBody(originalBody);
  let remaining = L.discussionChars - JSON.stringify(body).length;
  if (count <= 0)
    return { body, comments: [], olderComments: 0, discussionTruncated: body !== originalBody };
  const base = `${repoPath(repository)}/issues/${number}/comments?per_page=100`;
  const lastPage = Math.max(1, Math.ceil(count / 100));
  const pages =
    lastPage > 1 && count % 100 !== 0 && count % 100 < L.comments
      ? [lastPage - 1, lastPage]
      : [lastPage];
  const loaded = await Promise.all(
    pages.map((page) => get<unknown>(token, `${base}&page=${page}`, "read comments", fetchImpl)),
  );
  const all = loaded.flatMap(({ data }) => records(data));
  const comments: Json[] = [];
  let discussionTruncated = body !== originalBody;
  for (const row of all.slice(-L.comments).reverse()) {
    const comment = commentSummary(row);
    let cost = JSON.stringify(comment).length + 1;
    if (cost > remaining && comments.length === 0) {
      const overhead = JSON.stringify({ ...comment, body: "" }).length - 1;
      comment.body = discussionBody(stringValue(comment.body), remaining - overhead);
      cost = JSON.stringify(comment).length + 1;
    }
    if (cost > remaining) break;
    remaining -= cost;
    comments.push(comment);
    discussionTruncated ||= comment.body !== stringValue(row.body);
  }
  const olderComments = Math.max(0, count - comments.length, all.length - comments.length);
  return {
    body,
    comments: comments.reverse(),
    olderComments,
    discussionTruncated: discussionTruncated || olderComments > 0,
  };
}

function discussionBody(value: string, budget: number = L.discussionChars / 2): string {
  const text = clip(value, L.body);
  if (JSON.stringify(text).length <= budget) return text;
  const suffix = "… (truncated)";
  if (budget < JSON.stringify(suffix).length) return "";
  let low = 0;
  let high = Math.min(text.length, budget);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (JSON.stringify(text.slice(0, middle) + suffix).length <= budget) low = middle;
    else high = middle - 1;
  }
  return text.slice(0, low) + suffix;
}

export async function getRepositoryIssue(
  token: string,
  repository: GitHubRepositoryRef,
  number: number,
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  positiveInteger(number, "number");
  const { data } = await get<unknown>(
    token,
    `${repoPath(repository)}/issues/${number}`,
    "read the issue",
    fetchImpl,
  );
  if (!isRecord(data)) throw new GitHubApiError("GitHub returned no issue.", { code: "github" });
  const { body, ...discussion } = await readDiscussion(
    token,
    repository,
    number,
    numberValue(data.comments),
    stringValue(data.body),
    fetchImpl,
  );
  return {
    repository: gitHubRepositoryName(repository),
    issue: {
      ...itemSummary(data),
      body,
      isPullRequest: "pull_request" in data,
      createdAt: stringValue(data.created_at),
      ...(data.closed_at ? { closedAt: stringValue(data.closed_at) } : {}),
      ...(data.state_reason ? { stateReason: stringValue(data.state_reason) } : {}),
      ...(isRecord(data.milestone) ? { milestone: stringValue(data.milestone.title) } : {}),
    },
    ...discussion,
  };
}

function latestReviews(reviews: Json[]): Json[] {
  // One row per reviewer, their latest decision; comments-only reviews count
  // only when the reviewer made no decision.
  const byAuthor = new Map<string, Json>();
  const priority = (state: unknown) => (state === "PENDING" ? 0 : state === "COMMENTED" ? 1 : 2);
  for (const review of reviews.toSorted((a, b) =>
    stringValue(a.submitted_at).localeCompare(stringValue(b.submitted_at)),
  )) {
    const author = login(review.user);
    if (!author) continue;
    const key = author.toLowerCase();
    const state = stringValue(review.state);
    const previous = byAuthor.get(key);
    if (!state || (previous && priority(state) < priority(previous.state))) continue;
    byAuthor.set(key, {
      author,
      state,
      submittedAt: stringValue(review.submitted_at),
    });
  }
  return [...byAuthor.values()];
}

export async function getRepositoryPullRequest(
  token: string,
  repository: GitHubRepositoryRef,
  number: number,
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  positiveInteger(number, "number");
  const base = `${repoPath(repository)}/pulls/${number}`;
  const { data } = await get<unknown>(token, base, "read the pull request", fetchImpl);
  if (!isRecord(data)) {
    throw new GitHubApiError("GitHub returned no pull request.", { code: "github" });
  }
  const head = isRecord(data.head) ? data.head : {};
  const baseRef = isRecord(data.base) ? data.base : {};
  const headSha = stringValue(head.sha);
  const changedFiles = numberValue(data.changed_files);
  const filePages = Math.min(Math.ceil(changedFiles / 100), L.files / 100);
  const commitPath = `${repoPath(repository)}/commits/${encodePathSegment(headSha)}`;
  const [reviews, checkRuns, statuses, files, conversation] = await Promise.all([
    readPages(token, `${base}/reviews?per_page=100`, "read reviews", fetchImpl, {
      pages: L.detailPages,
    }),
    headSha
      ? readPages(token, `${commitPath}/check-runs?per_page=100`, "read checks", fetchImpl, {
          pages: L.detailPages,
          field: "check_runs",
          optional: true,
        })
      : null,
    headSha
      ? readPages(token, `${commitPath}/status?per_page=100`, "read commit statuses", fetchImpl, {
          pages: L.detailPages,
          field: "statuses",
          optional: true,
        })
      : null,
    Promise.all(
      Array.from({ length: filePages }, (_, index) =>
        get<unknown>(
          token,
          `${base}/files?per_page=100&page=${index + 1}`,
          "read files",
          fetchImpl,
        ),
      ),
    ),
    readDiscussion(
      token,
      repository,
      number,
      numberValue(data.comments),
      stringValue(data.body),
      fetchImpl,
    ),
  ]);
  const checks = [
    ...(checkRuns?.rows ?? []).map((run) => ({
      name: stringValue(run.name),
      status: stringValue(run.status),
      conclusion: optionalString(run.conclusion) ?? null,
    })),
    ...(statuses?.rows ?? []).map((status) => ({
      name: stringValue(status.context),
      status: status.state === "pending" ? "in_progress" : "completed",
      conclusion: status.state === "pending" ? null : stringValue(status.state),
    })),
  ];
  const fileRows = files
    .flatMap(({ data: page }) => records(page))
    .map((file) => ({
      path: stringValue(file.filename),
      status: stringValue(file.status),
      additions: numberValue(file.additions),
      deletions: numberValue(file.deletions),
      ...(file.previous_filename ? { previousPath: stringValue(file.previous_filename) } : {}),
    }));
  const availability = (page: PageRead | null) =>
    !page || page.error ? "unavailable" : page.truncated ? "truncated" : "complete";
  const { body, ...discussion } = conversation;
  return {
    repository: gitHubRepositoryName(repository),
    pullRequest: {
      ...itemSummary(data),
      body,
      isDraft: data.draft === true,
      merged: data.merged === true,
      baseRef: stringValue(baseRef.ref),
      headRef: stringValue(head.ref),
      headSha,
      mergeable: typeof data.mergeable === "boolean" ? data.mergeable : null,
      mergeableState: stringValue(data.mergeable_state, "unknown"),
      requestedReviewers: [
        ...logins(data.requested_reviewers),
        ...records(data.requested_teams).map((team) => `team:${stringValue(team.slug)}`),
      ],
      additions: numberValue(data.additions),
      deletions: numberValue(data.deletions),
      changedFiles,
      createdAt: stringValue(data.created_at),
    },
    checks,
    checksComplete: checkRuns?.truncated === false && statuses?.truncated === false,
    checksAvailability: {
      checkRuns: availability(checkRuns),
      commitStatuses: availability(statuses),
    },
    reviews: latestReviews(reviews.rows),
    reviewsTruncated: reviews.truncated,
    files: fileRows,
    filesTruncated: changedFiles > fileRows.length,
    ...discussion,
  };
}

function runSummary(run: Json): Json {
  return {
    id: numberValue(run.id),
    name: stringValue(run.name) || stringValue(run.display_title),
    title: stringValue(run.display_title),
    status: stringValue(run.status),
    conclusion: optionalString(run.conclusion) ?? null,
    branch: stringValue(run.head_branch),
    headSha: stringValue(run.head_sha),
    event: stringValue(run.event),
    htmlUrl: stringValue(run.html_url),
    createdAt: stringValue(run.created_at),
    attempt: numberValue(run.run_attempt, 1),
  };
}

export async function listWorkflowRuns(
  token: string,
  repository: GitHubRepositoryRef,
  args: { branch?: string; status?: string; limit?: number },
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  const limit = listLimit(args.limit);
  const params = new URLSearchParams({ per_page: String(limit) });
  if (args.branch?.trim()) params.set("branch", args.branch.trim());
  if (args.status?.trim()) params.set("status", args.status.trim());
  const { data } = await get<Json>(
    token,
    `${repoPath(repository)}/actions/runs?${params}`,
    "list workflow runs",
    fetchImpl,
  );
  const runs = records(isRecord(data) ? data.workflow_runs : undefined).map(runSummary);
  const total = isRecord(data) ? numberValue(data.total_count, runs.length) : runs.length;
  return { repository: gitHubRepositoryName(repository), runs, truncated: total > runs.length };
}

export type JobLogTail =
  /** `cut`: the download stopped at its byte limit, so this is not the log's end. */
  | { status: "available"; text: string; clipped: boolean; cut: boolean }
  | { status: "missing" }
  | { status: "unavailable"; httpStatus?: number };

/**
 * The end of a job's log. GitHub answers the log route with a redirect to a
 * short-lived download URL on another host, which gets no credential. The
 * download is read as a stream, keeping only the tail, and stops at
 * `L.logDownloadBytes`.
 */
export async function downloadJobLogTail(
  token: string,
  repository: GitHubRepositoryRef,
  jobId: number,
  tailChars: number,
  fetchImpl: GitHubFetch = fetch,
): Promise<JobLogTail> {
  const signal = AbortSignal.timeout(LOG_TIMEOUT_MS);
  let response = await fetchImpl(
    requestUrl(`${repoPath(repository)}/actions/jobs/${positiveInteger(jobId, "jobId")}/logs`),
    {
      redirect: "manual",
      signal,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token.trim()}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
  );
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || !location.startsWith("https://")) return { status: "unavailable" };
    response = await fetchImpl(location, { signal });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return response.status === 410 || response.status === 404
      ? { status: "missing" }
      : { status: "unavailable", httpStatus: response.status };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let read = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const bounded = value.subarray(0, L.logDownloadBytes - read);
    read += bounded.byteLength;
    tail = (tail + decoder.decode(bounded, { stream: true })).slice(-tailChars);
    if (read >= L.logDownloadBytes) {
      cut = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  tail = (tail + decoder.decode()).slice(-tailChars);
  return { status: "available", text: tail, clipped: read > tail.length, cut };
}

const CUT_LOG_NOTICE = `(log longer than ${L.logDownloadBytes / (1024 * 1024)} MiB; this is the end of its first part)`;

/** {@link downloadJobLogTail} as one string, saying in brackets why there is no log. */
export async function readJobLogTail(
  token: string,
  repository: GitHubRepositoryRef,
  jobId: number,
  fetchImpl: GitHubFetch = fetch,
): Promise<string> {
  const tail = await downloadJobLogTail(token, repository, jobId, L.logTailChars, fetchImpl);
  if (tail.status === "missing") return "(log expired or not available)";
  if (tail.status === "unavailable") {
    return tail.httpStatus === undefined
      ? "(log unavailable)"
      : `(log unavailable: HTTP ${tail.httpStatus})`;
  }
  return (tail.cut ? `${CUT_LOG_NOTICE}\n` : tail.clipped ? "…\n" : "") + tail.text;
}

/**
 * A failed job's annotations, errors first. A job is a check run with the
 * same id, and its annotations carry what the log cannot: the reason GitHub
 * never started it (billing, a missing runner, an invalid workflow), and the
 * failures a test reporter or problem matcher pinned to a file and line.
 */
export async function readJobAnnotations(
  token: string,
  repository: GitHubRepositoryRef,
  jobId: number,
  fetchImpl: GitHubFetch,
): Promise<{
  annotations?: GitHubCheckAnnotation[];
  annotationsTruncated: boolean;
  annotationsUnavailable?: string;
}> {
  const { rows, truncated, error } = await readPages(
    token,
    `${repoPath(repository)}/check-runs/${positiveInteger(jobId, "jobId")}/annotations?per_page=50`,
    "read annotations",
    fetchImpl,
    { pages: L.detailPages, optional: true },
  );
  const rank = (level: string) => (level === "failure" ? 0 : level === "warning" ? 1 : 2);
  const annotations = rows
    .sort((a, b) => rank(stringValue(a.annotation_level)) - rank(stringValue(b.annotation_level)))
    .slice(0, L.annotations)
    .map((annotation) => ({
      level: stringValue(annotation.annotation_level),
      message: clip(stringValue(annotation.message), L.annotationChars),
      ...(optionalString(annotation.title)
        ? { title: clip(stringValue(annotation.title), L.annotationChars) }
        : {}),
      ...(optionalString(annotation.path) && annotation.path !== ".github"
        ? {
            path: clip(stringValue(annotation.path), L.annotationChars),
            line: numberValue(annotation.start_line),
          }
        : {}),
    }));
  return {
    ...(!error || annotations.length ? { annotations } : {}),
    annotationsTruncated: truncated || rows.length > annotations.length,
    ...(error ? { annotationsUnavailable: error.code } : {}),
  };
}

export async function getWorkflowRun(
  token: string,
  repository: GitHubRepositoryRef,
  runId: number,
  failedLogs: boolean,
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  positiveInteger(runId, "runId");
  const base = `${repoPath(repository)}/actions/runs/${runId}`;
  const [{ data: run }, { data: jobsData }] = await Promise.all([
    get<unknown>(token, base, "read the workflow run", fetchImpl),
    get<unknown>(token, `${base}/jobs?filter=latest&per_page=${L.jobs}`, "read jobs", fetchImpl),
  ]);
  if (!isRecord(run)) {
    throw new GitHubApiError("GitHub returned no workflow run.", { code: "github" });
  }
  const jobRecords = records(isRecord(jobsData) ? jobsData.jobs : undefined);
  const total = isRecord(jobsData) ? numberValue(jobsData.total_count, jobRecords.length) : 0;
  const jobs: Json[] = jobRecords.map((job) => ({
    id: numberValue(job.id),
    name: stringValue(job.name),
    status: stringValue(job.status),
    conclusion: optionalString(job.conclusion) ?? null,
    htmlUrl: stringValue(job.html_url),
    failedSteps: records(job.steps)
      .filter((step) => step.conclusion === "failure")
      .map((step) => stringValue(step.name)),
  }));
  if (failedLogs) {
    const failed = jobs
      .filter((job) => UNSUCCESSFUL_JOBS.has(stringValue(job.conclusion)))
      .slice(0, L.failedLogJobs);
    await Promise.all(
      failed.map(async (job) => {
        const [logTail, annotations] = await Promise.all([
          readJobLogTail(token, repository, Number(job.id), fetchImpl).catch(
            () => "(log unavailable)",
          ),
          readJobAnnotations(token, repository, Number(job.id), fetchImpl),
        ]);
        Object.assign(job, { logTail, ...annotations });
      }),
    );
  }
  return {
    repository: gitHubRepositoryName(repository),
    run: runSummary(run),
    jobs,
    jobsTruncated: total > jobs.length,
  };
}

/** Refuse documents unless every executable operation is a query. Fail closed on syntax errors. */
export function graphQlChangesState(query: string): boolean {
  try {
    const { definitions } = parse(query, { noLocation: true, maxTokens: 10_000 });
    const operations = definitions.filter(
      (definition) => definition.kind === Kind.OPERATION_DEFINITION,
    );
    return (
      operations.length === 0 ||
      operations.some((operation) => operation.operation !== OperationTypeNode.QUERY) ||
      definitions.some(
        (definition) =>
          definition.kind !== Kind.OPERATION_DEFINITION &&
          definition.kind !== Kind.FRAGMENT_DEFINITION,
      )
    );
  } catch {
    return true;
  }
}

const REST_PATH_RULE =
  "path must be a REST path on api.github.com starting with /, such as /repos/owner/name/releases.";

/** Whether a path holds `..`, as written or encoded: a URL resolves both. */
function climbs(path: string): boolean {
  return /(?:\.|%2e){2}/i.test(path);
}

function boundedPayload(status: number, data: unknown): Json {
  const text = JSON.stringify(data) ?? "null";
  if (text.length <= L.apiChars) return { status, data, truncated: false };
  return { status, text: text.slice(0, L.apiChars), truncated: true };
}

const COMPARE_PATH = /^\/repos\/([^/]+)\/([^/]+)\/compare\/(.+)$/i;
const COMPARE_FORMAT = "/repos/owner/name/compare/base...head";

function comparePathError(reason: string): GitHubApiError {
  return new GitHubApiError(`${reason} Use ${COMPARE_FORMAT}, with three dots.`, {
    code: "validation",
  });
}

/**
 * One side of a comparison: a commit, tag or branch of the repository. Git
 * allows no `..` in a name and no part that starts with a dot, so a side can
 * never climb out of the compare path.
 */
function compareSide(value: string, repository: GitHubRepositoryRef): string {
  const [first, ...rest] = value.split(":");
  // GitHub also takes `owner:branch`, which names a fork when the owner is another.
  if (rest.length > 1 || (rest.length === 1 && !sameName(first!, repository.owner)))
    throw comparePathError("A comparison covers branches, tags and commits of one repository.");
  const name = rest[0] ?? first!;
  if (
    !name ||
    name.length > 255 ||
    /[\s\u0000-\u001f\u007f\\]|\.\.|\.$/.test(name) ||
    name.split("/").some((part) => !part || part.startsWith("."))
  )
    throw comparePathError("That is not a branch, tag or commit name.");
  return encodePathSegment(value);
}

const sameName = (left: string, right: string): boolean =>
  left.toLowerCase() === right.toLowerCase();

/**
 * The path of a comparison in one of the project's `own` repositories, rebuilt
 * from its checked parts, or null when `path` is no comparison. Its `...` is
 * the one place where a path may hold consecutive dots.
 */
function comparePath(path: string, own: readonly GitHubRepositoryRef[]): string | null {
  const [pathname = "", ...query] = path.split("?");
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const match = COMPARE_PATH.exec(decoded);
  if (!match) return null;
  const [, owner, name, range] = match;
  const repository = own.find((ref) => sameName(ref.owner, owner!) && sameName(ref.name, name!));
  if (!repository)
    throw new GitHubApiError(
      own.length > 0
        ? `Only the project's own repository can be compared: ${own.map(gitHubRepositoryName).join(", ")}.`
        : "Only the project's own repository can be compared, and this project has none on GitHub.",
      { code: "validation" },
    );
  const sides = range!.split("...");
  if (sides.length !== 2) throw comparePathError("A comparison names two commits or branches.");
  const [base, head] = sides.map((side) => compareSide(side, repository));
  const search = query.length > 0 ? `?${query.join("?")}` : "";
  return `${repoPath(repository)}/compare/${base}...${head}${search}`;
}

/** What a comparison says without its patches, for one too large to return whole. */
function compactComparison(data: Json): Json {
  const commitOf = (value: unknown) => {
    const commit = isRecord(value) ? value : {};
    const detail = isRecord(commit.commit) ? commit.commit : {};
    const author = isRecord(detail.author) ? detail.author : {};
    return {
      sha: stringValue(commit.sha),
      message: clip(stringValue(detail.message).split("\n")[0] ?? "", 200),
      author: login(commit.author) ?? optionalString(author.name) ?? null,
      date: optionalString(author.date) ?? null,
    };
  };
  return {
    html_url: stringValue(data.html_url),
    status: stringValue(data.status),
    ahead_by: numberValue(data.ahead_by),
    behind_by: numberValue(data.behind_by),
    total_commits: numberValue(data.total_commits),
    base_commit: commitOf(data.base_commit),
    merge_base_commit: commitOf(data.merge_base_commit),
    commits: records(data.commits).map(commitOf),
    files: records(data.files).map((file) => ({
      filename: stringValue(file.filename),
      ...(file.previous_filename ? { previous_filename: stringValue(file.previous_filename) } : {}),
      status: stringValue(file.status),
      additions: numberValue(file.additions),
      deletions: numberValue(file.deletions),
    })),
    left_out:
      "Patches and commit details, because the whole comparison is too long. Compare fewer commits to read them.",
  };
}

/**
 * A REST `GET` on api.github.com, or an executable GraphQL query document.
 * `own` are the project's repositories, the only ones it compares commits of.
 */
export async function readGitHubApi(
  token: string,
  args: { path?: string; graphql?: string; variables?: Record<string, unknown> },
  fetchImpl: GitHubFetch = fetch,
  own: readonly GitHubRepositoryRef[] = [],
): Promise<Json> {
  const path = args.path?.trim();
  const graphql = args.graphql?.trim();
  if (!!path === !!graphql) {
    throw new GitHubApiError("Pass exactly one of path (REST GET) or graphql (a query).", {
      code: "validation",
    });
  }
  if (path) {
    if (
      !path.startsWith("/") ||
      path.startsWith("//") ||
      path.length > 2_000 ||
      /\s|[\u0000-\u001f]/.test(path) ||
      path.split("?")[0] === "/graphql"
    ) {
      throw new GitHubApiError(REST_PATH_RULE, { code: "validation" });
    }
    const comparison = comparePath(path, own);
    if (comparison) {
      const { data, response } = await githubRequest<unknown>(
        token,
        comparison,
        "compare the commits",
        { method: "GET", redirect: "manual" },
        fetchImpl,
        // Patches make it long; what does not fit an answer is left out below.
        { maxResponseBytes: DETAIL_PAGE_BYTES, jsonOnly: true },
      );
      const whole = boundedPayload(response.status, data);
      if (!whole.truncated || !isRecord(data)) return whole;
      return { ...boundedPayload(response.status, compactComparison(data)), truncated: true };
    }
    if (climbs(path)) throw new GitHubApiError(REST_PATH_RULE, { code: "validation" });
    const { data, response } = await githubRequest<unknown>(
      token,
      path,
      "read the GitHub API",
      { method: "GET", redirect: "manual" },
      fetchImpl,
      { ...API_READ_OPTIONS, allowEmptyBody: true },
    );
    return boundedPayload(response.status, data);
  }
  if (graphql!.length > 20_000) {
    throw new GitHubApiError("The GraphQL query is too long.", { code: "validation" });
  }
  if (graphQlChangesState(graphql!)) {
    throw new GitHubApiError(
      "GraphQL document refused. Supply a valid document containing only queries and their fragments.",
      { code: "validation" },
    );
  }
  const { data, response } = await githubRequest<unknown>(
    token,
    "/graphql",
    "query the GitHub API",
    {
      method: "POST",
      redirect: "manual",
      body: JSON.stringify({ query: graphql, variables: args.variables ?? {} }),
    },
    fetchImpl,
    API_READ_OPTIONS,
  );
  return boundedPayload(response.status, data);
}

// --- Writes -----------------------------------------------------------------------

function writeResult(repository: GitHubRepositoryRef, number: number, data: unknown): Json {
  const item = isRecord(data) ? data : {};
  return {
    repository: gitHubRepositoryName(repository),
    number,
    htmlUrl: stringValue(item.html_url),
    ...(item.state ? { state: itemState(item) } : {}),
    ...(Array.isArray(item.labels) ? { labels: labelNames(item.labels) } : {}),
    ...(Array.isArray(item.assignees) ? { assignees: logins(item.assignees) } : {}),
  };
}

type WriteStep = { step: string; fields?: string[]; values?: string[] };

function partialWrite(
  token: string,
  repository: GitHubRepositoryRef,
  number: number,
  latest: unknown,
  completed: WriteStep[],
  step: WriteStep,
  error: unknown,
): Json {
  if (!completed.length) throw error;
  const message = sanitizeGitHubError(error, token);
  const detail = error instanceof GitHubApiError ? error.detail : undefined;
  return {
    repository: gitHubRepositoryName(repository),
    number,
    htmlUrl: isRecord(latest) ? stringValue(latest.html_url) : "",
    outcome: "partial",
    completed,
    failed: {
      ...step,
      message: detail && !message.includes(detail) ? `${message} GitHub: ${detail}` : message,
      ...(error instanceof GitHubApiError ? { code: error.code } : {}),
    },
  };
}

export async function addRepositoryComment(
  token: string,
  repository: GitHubRepositoryRef,
  number: number,
  body: string,
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  positiveInteger(number, "number");
  const text = body.trim();
  if (!text) throw new GitHubApiError("The comment is empty.", { code: "validation" });
  if (text.length > L.commentBody) {
    throw new GitHubApiError(`A comment is at most ${L.commentBody} characters.`, {
      code: "validation",
    });
  }
  const { data } = await githubRequest<unknown>(
    token,
    `${repoPath(repository)}/issues/${number}/comments`,
    "post the comment",
    { method: "POST", body: JSON.stringify({ body: text }) },
    fetchImpl,
  );
  const comment = isRecord(data) ? data : {};
  return {
    repository: gitHubRepositoryName(repository),
    number,
    htmlUrl: stringValue(comment.html_url),
    commentId: numberValue(comment.id),
  };
}

export type RepositoryIssueUpdate = {
  title?: string;
  body?: string;
  state?: "open" | "closed";
  stateReason?: "completed" | "not_planned" | "reopened";
  addLabels?: readonly string[];
  removeLabels?: readonly string[];
  addAssignees?: readonly string[];
  removeAssignees?: readonly string[];
};

/**
 * Title, body, state, labels and assignees of an issue or pull request
 * (GitHub's issue routes serve both). A label removal can also be confirmed
 * by reading the issue when the DELETE returns 404.
 */
export async function updateRepositoryIssue(
  token: string,
  repository: GitHubRepositoryRef,
  number: number,
  update: RepositoryIssueUpdate,
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  positiveInteger(number, "number");
  const path = `${repoPath(repository)}/issues/${number}`;
  const patch: Json = {};
  if (update.title !== undefined) {
    const title = update.title.trim();
    if (!title || title.length > L.title) {
      throw new GitHubApiError(`A title is 1 to ${L.title} characters.`, { code: "validation" });
    }
    patch.title = title;
  }
  if (update.body !== undefined) {
    if (update.body.length > L.commentBody) {
      throw new GitHubApiError(`A body is at most ${L.commentBody} characters.`, {
        code: "validation",
      });
    }
    patch.body = update.body;
  }
  if (update.state) patch.state = update.state;
  if (update.stateReason) {
    if (!update.state) {
      throw new GitHubApiError("stateReason requires state.", { code: "validation" });
    }
    patch.state_reason = update.stateReason;
  }
  const addLabels = names(update.addLabels, "labels");
  const removeLabels = names(update.removeLabels, "labels");
  const addAssignees = names(update.addAssignees, "assignees");
  const removeAssignees = names(update.removeAssignees, "assignees");
  if (
    Object.keys(patch).length === 0 &&
    !addLabels.length &&
    !removeLabels.length &&
    !addAssignees.length &&
    !removeAssignees.length
  ) {
    throw new GitHubApiError("Nothing to change: name at least one field.", {
      code: "validation",
    });
  }

  const completed: WriteStep[] = [];
  let current: WriteStep = { step: "update issue fields", fields: Object.keys(patch) };
  let latest: unknown = null;
  let needsSummary = false;
  const readIssue = async () => {
    const { data } = await get(token, path, "read the issue", fetchImpl);
    if (!isRecord(data)) throw new GitHubApiError("GitHub returned no issue.", { code: "github" });
    return data;
  };
  try {
    if (Object.keys(patch).length) {
      latest = (
        await githubRequest(
          token,
          path,
          "update the issue",
          { method: "PATCH", body: JSON.stringify(patch) },
          fetchImpl,
        )
      ).data;
      completed.push(current);
    }
    if (addLabels.length) {
      current = { step: "add labels", values: addLabels };
      await githubRequest(
        token,
        `${path}/labels`,
        current.step,
        { method: "POST", body: JSON.stringify({ labels: addLabels }) },
        fetchImpl,
      );
      completed.push(current);
      needsSummary = true;
    }
    for (const label of removeLabels) {
      current = { step: "remove label", values: [label] };
      try {
        await githubRequest(
          token,
          `${path}/labels/${encodePathSegment(label)}`,
          "remove a label",
          { method: "DELETE" },
          fetchImpl,
        );
        needsSummary = true;
      } catch (error) {
        if (!(error instanceof GitHubApiError && error.code === "not-found")) throw error;
        const issue = await readIssue().catch(() => null);
        if (!Array.isArray(issue?.labels)) throw error;
        const labels = labelNames(issue.labels);
        if (
          labels.length !== issue.labels.length ||
          labels.some((name) => name.toLowerCase() === label.toLowerCase())
        )
          throw error;
        latest = issue;
        needsSummary = false;
      }
      completed.push(current);
    }
    for (const { step, values, method } of [
      { step: "add assignees", values: addAssignees, method: "POST" },
      { step: "remove assignees", values: removeAssignees, method: "DELETE" },
    ]) {
      if (!values.length) continue;
      current = { step, values };
      await githubRequest(
        token,
        `${path}/assignees`,
        step,
        { method, body: JSON.stringify({ assignees: values }) },
        fetchImpl,
      );
      completed.push(current);
      needsSummary = true;
    }
    if (needsSummary) {
      current = { step: "read issue summary" };
      latest = await readIssue();
    }
  } catch (error) {
    return partialWrite(token, repository, number, latest, completed, current, error);
  }
  return writeResult(repository, number, latest);
}

/** `login` requests a user; `org/team` (or `team:slug`) a team of the repository's organisation. */
function reviewerPayload(repository: GitHubRepositoryRef, values: readonly string[] | undefined) {
  const normalized = names(values, "reviewers").map((value) => {
    const name = value
      .replace(/^team:/, "")
      .trim()
      .replace(/^@/, "");
    return value.startsWith("team:") && !name.includes("/") ? `${repository.owner}/${name}` : name;
  });
  return splitReviewers(repository, normalized);
}

export async function requestRepositoryReviewers(
  token: string,
  repository: GitHubRepositoryRef,
  number: number,
  args: { add?: readonly string[]; remove?: readonly string[] },
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  positiveInteger(number, "number");
  const add = reviewerPayload(repository, args.add);
  const remove = reviewerPayload(repository, args.remove);
  const path = `${repoPath(repository)}/pulls/${number}/requested_reviewers`;
  const options = { subject: "pull-request" as const };
  if (
    !add.reviewers.length &&
    !add.team_reviewers.length &&
    !remove.reviewers.length &&
    !remove.team_reviewers.length
  ) {
    throw new GitHubApiError("Name at least one reviewer to add or remove.", {
      code: "validation",
    });
  }
  const completed: WriteStep[] = [];
  const reviewerNames = (payload: ReturnType<typeof reviewerPayload>) => [
    ...payload.reviewers,
    ...payload.team_reviewers.map((team) => `${repository.owner}/${team}`),
  ];
  let latest: unknown = null;
  if (remove.reviewers.length || remove.team_reviewers.length) {
    latest = (
      await githubRequest<unknown>(
        token,
        path,
        "remove review requests",
        { method: "DELETE", body: JSON.stringify(remove) },
        fetchImpl,
        options,
      )
    ).data;
    completed.push({ step: "remove review requests", values: reviewerNames(remove) });
  }
  if (add.reviewers.length || add.team_reviewers.length) {
    const step = { step: "request reviews", values: reviewerNames(add) };
    try {
      latest = (
        await githubRequest(
          token,
          path,
          step.step,
          { method: "POST", body: JSON.stringify(add) },
          fetchImpl,
          options,
        )
      ).data;
    } catch (error) {
      return partialWrite(token, repository, number, latest, completed, step, error);
    }
  }
  const pullRequest = isRecord(latest) ? latest : {};
  return {
    repository: gitHubRepositoryName(repository),
    number,
    htmlUrl: stringValue(pullRequest.html_url),
    requestedReviewers: [
      ...logins(pullRequest.requested_reviewers),
      ...records(pullRequest.requested_teams).map((team) => `team:${stringValue(team.slug)}`),
    ],
  };
}

export async function rerunWorkflowRun(
  token: string,
  repository: GitHubRepositoryRef,
  runId: number,
  failedJobsOnly: boolean,
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  positiveInteger(runId, "runId");
  await githubRequest<unknown>(
    token,
    `${repoPath(repository)}/actions/runs/${runId}/${failedJobsOnly ? "rerun-failed-jobs" : "rerun"}`,
    failedJobsOnly ? "re-run the failed jobs" : "re-run the workflow",
    { method: "POST" },
    fetchImpl,
    { allowEmptyBody: true },
  );
  return { repository: gitHubRepositoryName(repository), runId, failedJobsOnly };
}
