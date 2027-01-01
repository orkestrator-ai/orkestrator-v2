/**
 * GitHub pull request viewer backend: list and detail reads plus the shared
 * request client used by the files, timeline and action modules.
 *
 * Reads use REST where it is enough and GraphQL where REST has no equivalent
 * (search with head/base refs, viewed state, review threads, draft toggles).
 * Polled REST GETs go through a bounded conditional-request cache: GitHub does
 * not charge a 304 against the rate limit. The cache key is a hash of the
 * credential and URL; the raw token is never stored or logged.
 */
import { createHash } from "node:crypto";
import {
  defaultMergeMethod,
  isGitHubPullRequestRef,
  type GitHubPullRequestCheck,
  type GitHubPullRequestCheckConclusion,
  type GitHubPullRequestChecksState,
  type GitHubPullRequestComment,
  type GitHubPullRequestDetail,
  type GitHubPullRequestLabel,
  type GitHubPullRequestListFilter,
  type GitHubPullRequestListItem,
  type GitHubPullRequestListResult,
  type GitHubPullRequestMergeability,
  type GitHubPullRequestMergeMethod,
  type GitHubPullRequestRef,
  type GitHubPullRequestReviewer,
  type GitHubPullRequestReviewState,
  type GitHubPullRequestState,
  type GitHubPullRequestUser,
} from "@orkestrator/protocol/github-pull-requests";
import { isFailingCheck } from "@orkestrator/protocol/github-pull-request-checks";
import { ChecksUnsettledError, checksSettleWait, latestCheckAt } from "./checks-settling.js";
import { githubGraphql } from "./github-graphql.js";
import {
  GitHubApiError,
  encodePathSegment,
  githubPaginate,
  githubRequest,
  isRecord,
  labelFromApi,
  nextLink,
  numberValue,
  optionalString,
  requestUrl,
  stringValue,
  userFromApi,
  viewerCanEditComment,
  type GitHubFetch,
} from "./github.js";

// ---------------------------------------------------------------------------
// Conditional-request cache

export type GitHubConditionalCacheEntry = {
  etag: string;
  data: unknown;
  link: string | null;
  size: number;
};

export type GitHubConditionalCache = {
  get(key: string): GitHubConditionalCacheEntry | undefined;
  set(key: string, entry: GitHubConditionalCacheEntry): void;
  clear(): void;
  readonly size: number;
};

export type GitHubConditionalCacheLimits = {
  maxEntries: number;
  /** Approximate JSON bytes retained across all entries. */
  maxBytes: number;
  /** Larger responses are not cached at all. */
  maxEntryBytes: number;
};

export const DEFAULT_CONDITIONAL_CACHE_LIMITS: GitHubConditionalCacheLimits = {
  maxEntries: 200,
  maxBytes: 16 * 1024 * 1024,
  maxEntryBytes: 1024 * 1024,
};

/** A conditional cache whose entry bound its owner can move with its workload. */
export type ResizableGitHubConditionalCache = GitHubConditionalCache & {
  /** Sets the entry bound (at least 1), evicting the least recently used at once. */
  setMaxEntries(maxEntries: number): void;
  readonly maxEntries: number;
};

/** LRU map of ETag + parsed body, bounded by entry count and bytes. */
export function createGitHubConditionalCache(
  limits: Partial<GitHubConditionalCacheLimits> = {},
): ResizableGitHubConditionalCache {
  const bounds = { ...DEFAULT_CONDITIONAL_CACHE_LIMITS, ...limits };
  const entries = new Map<string, GitHubConditionalCacheEntry>();
  let bytes = 0;
  const remove = (key: string) => {
    const existing = entries.get(key);
    if (!existing) return;
    bytes -= existing.size;
    entries.delete(key);
  };
  const evict = () => {
    for (const oldest of Array.from(entries.keys())) {
      if (entries.size <= bounds.maxEntries && bytes <= bounds.maxBytes) break;
      remove(oldest);
    }
  };
  return {
    setMaxEntries(maxEntries) {
      bounds.maxEntries = Math.max(1, Math.floor(maxEntries));
      evict();
    },
    get maxEntries() {
      return bounds.maxEntries;
    },
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      entries.delete(key);
      entries.set(key, entry);
      return entry;
    },
    set(key, entry) {
      remove(key);
      if (entry.size > bounds.maxEntryBytes) return;
      entries.set(key, entry);
      bytes += entry.size;
      evict();
    },
    clear() {
      entries.clear();
      bytes = 0;
    },
    get size() {
      return entries.size;
    },
  };
}

const sharedConditionalCache = createGitHubConditionalCache();

/** Drops every cached response; for tests and credential changes. */
export function resetGitHubPullRequestCache(): void {
  sharedConditionalCache.clear();
}

function conditionalCacheKey(token: string, url: string): string {
  return createHash("sha256").update(token).update("\0").update(url).digest("hex");
}

// ---------------------------------------------------------------------------
// Request client

export type GitHubPullRequestRequestOptions = {
  fetchImpl?: GitHubFetch;
  /** Conditional GET cache; `null` disables it. Defaults to the shared cache. */
  cache?: GitHubConditionalCache | null;
};

export type GitHubPullRequestClient = {
  token: string;
  fetchImpl: GitHubFetch;
  cache: GitHubConditionalCache | null;
};

export function pullRequestClient(
  token: string,
  options: GitHubPullRequestRequestOptions = {},
): GitHubPullRequestClient {
  return {
    token,
    fetchImpl: options.fetchImpl ?? fetch,
    cache: options.cache === undefined ? sharedConditionalCache : options.cache,
  };
}

/** GET returning the parsed body and `Link` header, revalidated through the cache. */
export async function getJson(
  client: GitHubPullRequestClient,
  pathOrUrl: string,
  operation: string,
  { cached = true }: { cached?: boolean } = {},
): Promise<{ data: unknown; link: string | null }> {
  const url = requestUrl(pathOrUrl);
  const cache = cached ? client.cache : null;
  const key = cache ? conditionalCacheKey(client.token, url) : "";
  const entry = cache?.get(key);
  const { data, response } = await githubRequest<unknown>(
    client.token,
    url,
    operation,
    entry ? { headers: { "If-None-Match": entry.etag } } : {},
    client.fetchImpl,
    { subject: "pull-request", allowNotModified: entry !== undefined },
  );
  if (response.status === 304 && entry) return { data: entry.data, link: entry.link };
  const link = response.headers.get("link");
  const etag = response.headers.get("etag");
  if (cache && etag) {
    const size = (JSON.stringify(data) ?? "").length + (link?.length ?? 0);
    cache.set(key, { etag, data, link, size });
  }
  return { data, link };
}

export async function getList(
  client: GitHubPullRequestClient,
  path: string,
  operation: string,
  maxItems: number,
  options: { cached?: boolean } = {},
): Promise<{ values: unknown[]; truncated: boolean }> {
  return githubPaginate(
    path,
    operation,
    (url) => getJson(client, url, operation, options),
    maxItems,
  );
}

export async function sendJson(
  client: GitHubPullRequestClient,
  path: string,
  operation: string,
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body?: unknown,
): Promise<unknown> {
  const { data } = await githubRequest<unknown>(
    client.token,
    path,
    operation,
    { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
    client.fetchImpl,
    { subject: "pull-request" },
  );
  return data;
}

export function graphql<T>(
  client: GitHubPullRequestClient,
  query: string,
  variables: Record<string, unknown>,
  operation: string,
): Promise<T> {
  return githubGraphql<T>(client.token, query, variables, operation, client.fetchImpl);
}

// ---------------------------------------------------------------------------
// Paths and validation

export type GitHubRepositoryCoordinates = { owner: string; repo: string };

export function assertPullRequestRef(ref: GitHubPullRequestRef): void {
  if (!isGitHubPullRequestRef(ref)) {
    throw new GitHubApiError(
      "A valid GitHub owner, repository and pull request number is required.",
      {
        code: "validation",
      },
    );
  }
}

export function assertRepositoryCoordinates(repository: GitHubRepositoryCoordinates): void {
  if (!isGitHubPullRequestRef({ ...repository, number: 1 })) {
    throw new GitHubApiError("A valid GitHub owner and repository is required.", {
      code: "validation",
    });
  }
}

export function repoPath(repository: GitHubRepositoryCoordinates): string {
  return `/repos/${encodePathSegment(repository.owner)}/${encodePathSegment(repository.repo)}`;
}

export function pullPath(ref: GitHubPullRequestRef): string {
  return `${repoPath(ref)}/pulls/${ref.number}`;
}

export function issuePath(ref: GitHubPullRequestRef): string {
  return `${repoPath(ref)}/issues/${ref.number}`;
}

const COMMIT_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export function isCommitSha(value: string): boolean {
  return COMMIT_SHA.test(value);
}

// ---------------------------------------------------------------------------
// Mappers

export function prUser(value: unknown): GitHubPullRequestUser | null {
  return userFromApi(value);
}

/** GraphQL actor `{ login avatarUrl url }`. */
export function graphqlUser(value: unknown): GitHubPullRequestUser | null {
  if (!isRecord(value)) return null;
  const login = stringValue(value.login);
  if (!login) return null;
  return {
    login,
    avatarUrl: optionalString(value.avatarUrl),
    htmlUrl: optionalString(value.url),
  };
}

export function prLabels(values: unknown): GitHubPullRequestLabel[] {
  return (Array.isArray(values) ? values : [])
    .map(labelFromApi)
    .filter((label): label is GitHubPullRequestLabel => label !== null);
}

export function prUsers(values: unknown): GitHubPullRequestUser[] {
  return (Array.isArray(values) ? values : [])
    .map(prUser)
    .filter((user): user is GitHubPullRequestUser => user !== null);
}

/** REST issue comment → viewer comment; `canEdit` is resolved by the caller. */
export function prComment(value: unknown, canEdit = false): GitHubPullRequestComment | null {
  if (!isRecord(value)) return null;
  const id = numberValue(value.id);
  const createdAt = stringValue(value.created_at);
  if (!id || !createdAt) return null;
  const updatedAt = stringValue(value.updated_at, createdAt);
  return {
    id,
    nodeId: optionalString(value.node_id),
    body: stringValue(value.body),
    htmlUrl: stringValue(value.html_url),
    author: prUser(value.user ?? value.actor),
    createdAt,
    updatedAt,
    isEdited: updatedAt !== createdAt,
    canEdit,
  };
}

export function reviewStateFromApi(value: unknown): GitHubPullRequestReviewState | null {
  switch (typeof value === "string" ? value.toUpperCase() : "") {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "COMMENTED":
      return "commented";
    case "DISMISSED":
      return "dismissed";
    case "PENDING":
      return "pending";
    default:
      return null;
  }
}

export function pullRequestState(pull: Record<string, unknown>): GitHubPullRequestState {
  if (pull.merged === true || optionalString(pull.merged_at)) return "merged";
  return pull.state === "closed" ? "closed" : "open";
}

// ---------------------------------------------------------------------------
// Shared loads

export type GitHubViewerIdentity = {
  viewer: GitHubPullRequestUser;
  /** Push, maintain or admin on the repository. */
  canWrite: boolean;
  repository: Record<string, unknown>;
};

export async function loadViewerIdentity(
  client: GitHubPullRequestClient,
  repository: GitHubRepositoryCoordinates,
): Promise<GitHubViewerIdentity> {
  const [viewerResult, repositoryResult] = await Promise.all([
    getJson(client, "/user", "load the authenticated GitHub user"),
    getJson(client, repoPath(repository), "load the repository"),
  ]);
  const viewer = prUser(viewerResult.data);
  if (!viewer) {
    throw new GitHubApiError(
      "GitHub returned an invalid authenticated user. Update the token and try again.",
    );
  }
  if (!isRecord(repositoryResult.data)) {
    throw new GitHubApiError("GitHub returned invalid repository information. Try again.");
  }
  const permissions = isRecord(repositoryResult.data.permissions)
    ? repositoryResult.data.permissions
    : {};
  return {
    viewer,
    canWrite:
      permissions.admin === true || permissions.maintain === true || permissions.push === true,
    repository: repositoryResult.data,
  };
}

export function canEditComment(
  comment: GitHubPullRequestComment,
  identity: GitHubViewerIdentity,
): boolean {
  return viewerCanEditComment(comment, identity.viewer, identity.canWrite);
}

export async function loadPullRequestRecord(
  client: GitHubPullRequestClient,
  ref: GitHubPullRequestRef,
): Promise<Record<string, unknown>> {
  const { data } = await getJson(client, pullPath(ref), `load pull request #${ref.number}`);
  if (!isRecord(data) || numberValue(data.number) !== ref.number) {
    throw new GitHubApiError(
      `GitHub returned an invalid pull request #${ref.number}. Refresh and try again.`,
    );
  }
  return data;
}

export function pullHeadSha(pull: Record<string, unknown>): string {
  const head = isRecord(pull.head) ? pull.head : {};
  return stringValue(head.sha);
}

export function pullNodeId(pull: Record<string, unknown>, ref: GitHubPullRequestRef): string {
  const nodeId = stringValue(pull.node_id);
  if (!nodeId) {
    throw new GitHubApiError(
      `GitHub did not return an id for pull request #${ref.number}. Refresh and try again.`,
    );
  }
  return nodeId;
}

// ---------------------------------------------------------------------------
// List

const MAX_LIST_RESULTS = 100;
/** Qualifiers that would widen or reorder the search beyond this repository. */
const SCOPE_QUALIFIER = /^-?(?:repo|org|user|owner|sort):/i;

export function buildPullRequestSearchQuery(
  repository: GitHubRepositoryCoordinates,
  filter: GitHubPullRequestListFilter,
  query?: string,
): string {
  const parts = [`repo:${repository.owner}/${repository.repo}`, "is:pr"];
  switch (filter) {
    case "open":
      parts.push("is:open");
      break;
    case "closed":
      parts.push("is:closed");
      break;
    case "mine":
      parts.push("is:open", "author:@me");
      break;
    case "review-requested":
      parts.push("is:open", "review-requested:@me");
      break;
  }
  const text = (query ?? "")
    .split(/\s+/)
    .filter((token) => token.length > 0 && !SCOPE_QUALIFIER.test(token));
  parts.push(...text, "sort:updated-desc");
  return parts.join(" ");
}

const LIST_QUERY = `query PullRequestList($owner: String!, $name: String!, $query: String!, $first: Int!) {
  viewer { login avatarUrl url }
  repository(owner: $owner, name: $name) { nameWithOwner url }
  search(query: $query, type: ISSUE, first: $first) {
    issueCount
    nodes {
      __typename
      ... on PullRequest {
        number
        title
        url
        state
        isDraft
        isCrossRepository
        createdAt
        updatedAt
        headRefName
        baseRefName
        author { login avatarUrl url }
        repository { nameWithOwner }
        comments { totalCount }
        labels(first: 20) { nodes { name color description } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;

function rollupState(value: unknown): GitHubPullRequestChecksState {
  switch (typeof value === "string" ? value.toUpperCase() : "") {
    case "SUCCESS":
      return "success";
    case "FAILURE":
    case "ERROR":
      return "failure";
    case "PENDING":
    case "EXPECTED":
      return "pending";
    default:
      return "none";
  }
}

function listItemFromGraphql(node: unknown, fullName: string): GitHubPullRequestListItem | null {
  if (!isRecord(node) || node.__typename !== "PullRequest") return null;
  const repository = isRecord(node.repository) ? node.repository : {};
  if (stringValue(repository.nameWithOwner).toLowerCase() !== fullName.toLowerCase()) return null;
  const number = numberValue(node.number);
  const title = stringValue(node.title);
  const htmlUrl = stringValue(node.url);
  if (!number || !htmlUrl) return null;
  const rawState = stringValue(node.state).toUpperCase();
  const state: GitHubPullRequestState =
    rawState === "MERGED" ? "merged" : rawState === "CLOSED" ? "closed" : "open";
  const labels = isRecord(node.labels) ? node.labels.nodes : [];
  const comments = isRecord(node.comments) ? node.comments : {};
  const commits =
    isRecord(node.commits) && Array.isArray(node.commits.nodes) ? node.commits.nodes : [];
  const lastCommit: unknown = commits[0];
  const commit = isRecord(lastCommit) && isRecord(lastCommit.commit) ? lastCommit.commit : null;
  const item: GitHubPullRequestListItem = {
    number,
    title,
    htmlUrl,
    state,
    isDraft: node.isDraft === true,
    author: graphqlUser(node.author),
    headRef: stringValue(node.headRefName),
    baseRef: stringValue(node.baseRefName),
    createdAt: stringValue(node.createdAt),
    updatedAt: stringValue(node.updatedAt),
    commentsCount: numberValue(comments.totalCount),
    labels: prLabels(labels),
  };
  if (typeof node.isCrossRepository === "boolean") {
    item.isCrossRepository = node.isCrossRepository;
  }
  if (commit) {
    item.checksState = rollupState(
      isRecord(commit.statusCheckRollup) ? commit.statusCheckRollup.state : null,
    );
  }
  return item;
}

/**
 * One GraphQL search: pull requests in the repository matching the filter and
 * free text, most recently updated first, capped at 100.
 */
export async function listGitHubPullRequests(
  token: string,
  repository: GitHubRepositoryCoordinates,
  filter: GitHubPullRequestListFilter,
  query?: string,
  options: GitHubPullRequestRequestOptions = {},
): Promise<GitHubPullRequestListResult> {
  assertRepositoryCoordinates(repository);
  const client = pullRequestClient(token, options);
  const data = await graphql<Record<string, unknown>>(
    client,
    LIST_QUERY,
    {
      owner: repository.owner,
      name: repository.repo,
      query: buildPullRequestSearchQuery(repository, filter, query),
      first: MAX_LIST_RESULTS,
    },
    "load pull requests",
  );
  const viewer = graphqlUser(data.viewer);
  if (!viewer) {
    throw new GitHubApiError(
      "GitHub returned an invalid authenticated user. Update the token and try again.",
    );
  }
  if (!isRecord(data.repository)) {
    throw new GitHubApiError(
      `GitHub could not find ${repository.owner}/${repository.repo}, or the token may not have access.`,
      { code: "not-found", status: 404 },
    );
  }
  const fullName = stringValue(
    data.repository.nameWithOwner,
    `${repository.owner}/${repository.repo}`,
  );
  const [owner = repository.owner, repo = repository.repo] = fullName.split("/");
  const search = isRecord(data.search) ? data.search : {};
  const nodes = Array.isArray(search.nodes) ? search.nodes : [];
  const pullRequests = nodes
    .map((node) => listItemFromGraphql(node, fullName))
    .filter((item): item is GitHubPullRequestListItem => item !== null);
  return {
    repository: {
      owner,
      repo,
      fullName,
      htmlUrl: stringValue(data.repository.url, `https://github.com/${fullName}`),
    },
    viewer,
    filter,
    pullRequests,
    hasMore: numberValue(search.issueCount) > nodes.length,
  };
}

// ---------------------------------------------------------------------------
// Detail

const MAX_REVIEWS = 300;
const MAX_DETAIL_COMMENTS = 500;
const MAX_CHECK_RUN_PAGES = 3;

function checkRunConclusion(run: Record<string, unknown>): GitHubPullRequestCheckConclusion {
  if (run.status !== "completed") return "pending";
  switch (run.conclusion) {
    case "success":
      return "success";
    case "failure":
    case "startup_failure":
      return "failure";
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "timed_out":
      return "timed-out";
    case "action_required":
      return "action-required";
    case "stale":
      return "stale";
    default:
      return "neutral";
  }
}

function statusConclusion(state: unknown): GitHubPullRequestCheckConclusion {
  switch (state) {
    case "success":
      return "success";
    case "failure":
    case "error":
      return "failure";
    default:
      return "pending";
  }
}

/** `app.slug` of GitHub Actions. Only GitHub can use it; an app's name is free text. */
const GITHUB_ACTIONS_APP = "github-actions";
const MAX_CHECK_SUMMARY_CHARS = 500;

/**
 * What a check run says about its result. Many apps put a generic title over
 * the actual reason, so a failure carries both, on one bounded line.
 */
function checkRunSummary(
  output: Record<string, unknown>,
  conclusion: GitHubPullRequestCheckConclusion,
): string | undefined {
  const title = optionalString(output.title);
  if (!isFailingCheck({ conclusion })) return title;
  const line = (text: string) => text.replace(/\s+/g, " ").trim();
  // Collapsing whitespace of a huge report is wasted work past the bound.
  const reason = line(stringValue(output.summary).slice(0, 4 * MAX_CHECK_SUMMARY_CHARS));
  const text = [line(title ?? ""), reason]
    .filter((part, index, parts) => part && parts.indexOf(part) === index)
    .join(": ");
  return text.length > MAX_CHECK_SUMMARY_CHARS
    ? `${text.slice(0, MAX_CHECK_SUMMARY_CHARS)}…`
    : text || undefined;
}

/**
 * Keep independent check runs and legacy contexts. Only revisions of the same
 * API check identity and latest statuses in one context collapse.
 */
export function mergeChecks(checkRuns: unknown[], statuses: unknown[]): GitHubPullRequestCheck[] {
  const byName = new Map<string, GitHubPullRequestCheck & { at: string }>();
  for (const value of checkRuns) {
    if (!isRecord(value)) continue;
    const name = stringValue(value.name);
    if (!name) continue;
    const at = stringValue(value.completed_at) || stringValue(value.started_at);
    const app = isRecord(value.app) ? value.app : {};
    const key =
      value.id != null
        ? `check:${value.id}`
        : `check:${app.id ?? app.slug ?? app.name ?? "unknown"}:${name}`;
    const existing = byName.get(key);
    if (existing && existing.at > at) continue;
    const conclusion = checkRunConclusion(value);
    byName.set(key, {
      name,
      context: optionalString(app.name),
      conclusion,
      detailsUrl: optionalString(value.details_url) ?? optionalString(value.html_url),
      summary: checkRunSummary(isRecord(value.output) ? value.output : {}, conclusion),
      ...(app.slug === GITHUB_ACTIONS_APP ? { githubActions: true as const } : {}),
      at,
    });
  }
  for (const value of statuses) {
    if (!isRecord(value)) continue;
    const name = stringValue(value.context);
    if (!name) continue;
    const key = `status:${name}`;
    const at = stringValue(value.updated_at) || stringValue(value.created_at);
    const existing = byName.get(key);
    if (existing && existing.at > at) continue;
    byName.set(key, {
      name,
      conclusion: statusConclusion(value.state),
      detailsUrl: optionalString(value.target_url),
      summary: optionalString(value.description),
      at,
    });
  }
  return Array.from(byName.values())
    .map(({ at: _at, ...check }) => check)
    .sort((left, right) => left.name.localeCompare(right.name));
}

export function rollUpChecks(
  checks: readonly GitHubPullRequestCheck[],
): GitHubPullRequestChecksState {
  if (checks.length === 0) return "none";
  if (checks.some(isFailingCheck)) return "failure";
  if (checks.some((check) => check.conclusion === "pending")) return "pending";
  if (checks.some((check) => check.conclusion === "success")) return "success";
  return "neutral";
}

export async function loadChecks(
  client: GitHubPullRequestClient,
  ref: GitHubPullRequestRef,
  sha: string,
  strict = false,
  now = Date.now(),
): Promise<{
  checks: GitHubPullRequestCheck[];
  unreadable: boolean;
  /** When a check last started, finished or changed; null without a usable time. */
  latestAt: string | null;
}> {
  if (!isCommitSha(sha)) return { checks: [], unreadable: false, latestAt: null };
  const commitPath = `${repoPath(ref)}/commits/${encodePathSegment(sha)}`;
  const loadRuns = async (): Promise<unknown[]> => {
    const runs: unknown[] = [];
    let next: string | null = `${commitPath}/check-runs?per_page=100`;
    for (let page = 0; next && page < MAX_CHECK_RUN_PAGES; page++) {
      const { data, link } = await getJson(client, next, "load check runs");
      if (!isRecord(data) || !Array.isArray(data.check_runs)) {
        if (strict) throw new Error("GitHub check runs unavailable.");
        break;
      }
      runs.push(...data.check_runs);
      next = nextLink(link);
    }
    if (strict && next) throw new Error("GitHub check runs incomplete.");
    return runs;
  };
  const loadStatuses = async (): Promise<unknown[]> => {
    const { data } = await getJson(
      client,
      `${commitPath}/status?per_page=100`,
      "load commit statuses",
    );
    if (
      strict &&
      (!isRecord(data) ||
        !Array.isArray(data.statuses) ||
        (typeof data.total_count === "number" && data.total_count > data.statuses.length))
    )
      throw new Error("GitHub commit statuses incomplete.");
    return isRecord(data) && Array.isArray(data.statuses) ? data.statuses : [];
  };
  let unreadable = false;
  // A token without checks/statuses read access still shows the rest of the PR.
  const tolerate = (error: unknown): unknown[] => {
    if (strict) throw error;
    if (
      error instanceof GitHubApiError &&
      (error.code === "permission" || error.code === "not-found")
    ) {
      unreadable = true;
      return [];
    }
    throw error;
  };
  const [runs, statuses] = await Promise.all([
    loadRuns().catch(tolerate),
    loadStatuses().catch(tolerate),
  ]);
  return {
    checks: mergeChecks(runs, statuses),
    unreadable,
    latestAt: latestCheckTime(runs, statuses, now),
  };
}

/** The newest usable time GitHub gives for any of these checks. */
function latestCheckTime(checkRuns: unknown[], statuses: unknown[], now: number): string | null {
  return latestCheckAt(
    [
      ...checkRuns.map((run) =>
        isRecord(run) ? stringValue(run.completed_at) || stringValue(run.started_at) : "",
      ),
      ...statuses.map((status) =>
        isRecord(status) ? stringValue(status.updated_at) || stringValue(status.created_at) : "",
      ),
    ],
    now,
  );
}

/**
 * Reviewers in first-review order, then outstanding requests. A user's state
 * is their latest approval, change request or dismissal; failing that,
 * "commented" (or "pending" for an unsubmitted review). The author is skipped.
 */
export function buildReviewers(
  ref: GitHubPullRequestRef,
  pull: Record<string, unknown>,
  reviews: readonly unknown[],
): GitHubPullRequestReviewer[] {
  const authorLogin = prUser(pull.user)?.login.toLowerCase();
  type Entry = {
    reviewer: GitHubPullRequestReviewer;
    decisive?: GitHubPullRequestReviewState;
    commented: boolean;
    pending: boolean;
  };
  const entries = new Map<string, Entry>();
  const entryFor = (user: GitHubPullRequestUser): Entry => {
    const key = user.login.toLowerCase();
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        reviewer: { login: user.login, kind: "user", avatarUrl: user.avatarUrl, requested: false },
        commented: false,
        pending: false,
      };
      entries.set(key, entry);
    }
    return entry;
  };
  for (const review of reviews) {
    if (!isRecord(review)) continue;
    const user = prUser(review.user);
    if (!user || user.login.toLowerCase() === authorLogin) continue;
    const state = reviewStateFromApi(review.state);
    if (!state) continue;
    const entry = entryFor(user);
    if (state === "commented") entry.commented = true;
    else if (state === "pending") entry.pending = true;
    else entry.decisive = state;
  }
  for (const user of prUsers(pull.requested_reviewers)) {
    entryFor(user).reviewer.requested = true;
  }
  const reviewers = Array.from(entries.values()).map((entry) => {
    const state =
      entry.decisive ?? (entry.commented ? "commented" : entry.pending ? "pending" : undefined);
    return state ? { ...entry.reviewer, state } : entry.reviewer;
  });
  for (const team of Array.isArray(pull.requested_teams) ? pull.requested_teams : []) {
    if (!isRecord(team)) continue;
    const slug = stringValue(team.slug);
    if (!slug) continue;
    reviewers.push({ login: `${ref.owner}/${slug}`, kind: "team", requested: true });
  }
  return reviewers;
}

export function mergeabilityFromApi(
  pull: Record<string, unknown>,
  state: GitHubPullRequestState,
  isDraft: boolean,
): GitHubPullRequestMergeability {
  if (state !== "open" || isDraft) return "unavailable";
  switch (pull.mergeable_state) {
    case "clean":
    case "has_hooks":
      return "clean";
    case "blocked":
      return "blocked";
    case "dirty":
      return "dirty";
    case "behind":
      return "behind";
    case "unstable":
      return "unstable";
    case "draft":
      return "unavailable";
    default:
      return "unknown";
  }
}

export function allowedMergeMethods(
  repository: Record<string, unknown>,
): GitHubPullRequestMergeMethod[] {
  const methods: GitHubPullRequestMergeMethod[] = [];
  if (repository.allow_merge_commit !== false) methods.push("merge");
  if (repository.allow_squash_merge !== false) methods.push("squash");
  if (repository.allow_rebase_merge !== false) methods.push("rebase");
  return methods;
}

export function isCrossRepositoryPull(pull: Record<string, unknown>): boolean {
  const head = isRecord(pull.head) ? pull.head : {};
  const base = isRecord(pull.base) ? pull.base : {};
  const headRepo = isRecord(head.repo) ? stringValue(head.repo.full_name) : "";
  const baseRepo = isRecord(base.repo) ? stringValue(base.repo.full_name) : "";
  // A deleted fork leaves `head.repo` null: still not this repository.
  return !headRepo || !baseRepo || headRepo.toLowerCase() !== baseRepo.toLowerCase();
}

export async function getGitHubPullRequest(
  token: string,
  ref: GitHubPullRequestRef,
  options: GitHubPullRequestRequestOptions = {},
): Promise<GitHubPullRequestDetail> {
  assertPullRequestRef(ref);
  const client = pullRequestClient(token, options);
  const pullPromise = loadPullRequestRecord(client, ref);
  const checksPromise = pullPromise.then((pull) => loadChecks(client, ref, pullHeadSha(pull)));
  const [pull, reviews, commentValues, identity, checks] = await Promise.all([
    pullPromise,
    getList(client, `${pullPath(ref)}/reviews`, "load pull request reviews", MAX_REVIEWS),
    getList(
      client,
      `${issuePath(ref)}/comments`,
      "load pull request comments",
      MAX_DETAIL_COMMENTS,
    ),
    loadViewerIdentity(client, ref),
    checksPromise,
  ]);
  return buildPullRequestDetail(ref, pull, {
    reviews: reviews.values,
    comments: commentValues.values,
    commentsTruncated: commentValues.truncated,
    identity,
    checks: checks.checks,
    checksUnreadable: checks.unreadable,
  });
}

/** The few facts a watched pull request is compared on; see `coordinator/pr-watches.ts`. */
export type GitHubPullRequestStatus = {
  title: string;
  htmlUrl: string;
  state: GitHubPullRequestState;
  isDraft: boolean;
  checksState: GitHubPullRequestChecksState;
  mergeability: GitHubPullRequestMergeability;
  /** A change request outranks an approval; dismissed and commented reviews decide nothing. */
  reviewDecision: "approved" | "changes-requested" | "none";
};

/**
 * A pull request's state, checks, mergeability and review decision, without
 * the comments, viewer identity or repository the detail view needs. Every
 * read goes through the conditional cache, so an unchanged pull request costs
 * only 304s, which GitHub does not count against the rate limit.
 */
export async function getGitHubPullRequestStatus(
  token: string,
  ref: GitHubPullRequestRef,
  options: GitHubPullRequestRequestOptions = {},
): Promise<GitHubPullRequestStatus> {
  assertPullRequestRef(ref);
  const client = pullRequestClient(token, options);
  const pull = await loadPullRequestRecord(client, ref);
  const state = pullRequestState(pull);
  const isDraft = pull.draft === true;
  // A settled pull request's checks and reviews no longer matter.
  const [checks, reviews] =
    state === "open"
      ? await Promise.all([
          loadChecks(client, ref, pullHeadSha(pull)),
          getList(client, `${pullPath(ref)}/reviews`, "load pull request reviews", MAX_REVIEWS),
        ])
      : [{ checks: [] }, { values: [] as unknown[] }];
  const reviewers = buildReviewers(ref, pull, reviews.values);
  return {
    title: stringValue(pull.title),
    htmlUrl: stringValue(
      pull.html_url,
      `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`,
    ),
    state,
    isDraft,
    checksState: rollUpChecks(checks.checks),
    mergeability: mergeabilityFromApi(pull, state, isDraft),
    reviewDecision: reviewers.some((reviewer) => reviewer.state === "changes-requested")
      ? "changes-requested"
      : reviewers.some((reviewer) => reviewer.state === "approved")
        ? "approved"
        : "none",
  };
}

/**
 * True only when GitHub positively shows that a pull request no longer exists,
 * after its own read answered 404 or 410. A 404 alone cannot tell a deleted
 * pull request from a token that lost access, so this reads the repository
 * first: only when the repository is readable with the same credential and
 * the number answers 410 (deleted) or an issue that is
 * not a pull request does it count as gone. Any other answer, including an
 * unreadable repository or one with issues turned off, is ambiguous and
 * returns false.
 */
export async function confirmGitHubPullRequestDeleted(
  token: string,
  ref: GitHubPullRequestRef,
  options: GitHubPullRequestRequestOptions = {},
): Promise<boolean> {
  assertPullRequestRef(ref);
  const client = pullRequestClient(token, options);
  try {
    const { data } = await getJson(client, repoPath(ref), "load repository", { cached: false });
    // With issues turned off the issue endpoint answers 410 for every number.
    if (!isRecord(data) || data.has_issues === false) return false;
  } catch {
    return false;
  }
  try {
    const { data } = await getJson(client, issuePath(ref), `load issue #${ref.number}`, {
      cached: false,
    });
    return (
      isRecord(data) && numberValue(data.number) === ref.number && !isRecord(data.pull_request)
    );
  } catch (error) {
    // Metadata access does not establish issue access: scoped tokens can hide
    // existing issues with 404. Only an explicit Gone response proves deletion.
    return error instanceof GitHubApiError && error.status === 410;
  }
}

export function buildPullRequestDetail(
  ref: GitHubPullRequestRef,
  pull: Record<string, unknown>,
  parts: {
    reviews: readonly unknown[];
    comments: readonly unknown[];
    commentsTruncated?: boolean;
    identity: GitHubViewerIdentity;
    checks: GitHubPullRequestCheck[];
    checksUnreadable?: boolean;
  },
): GitHubPullRequestDetail {
  const { identity } = parts;
  const head = isRecord(pull.head) ? pull.head : {};
  const base = isRecord(pull.base) ? pull.base : {};
  const state = pullRequestState(pull);
  const isDraft = pull.draft === true;
  const author = prUser(pull.user);
  const isCrossRepository = isCrossRepositoryPull(pull);
  const headRepositoryFullName =
    isCrossRepository && isRecord(head.repo) ? (optionalString(head.repo.full_name) ?? null) : null;
  const comments = parts.comments
    .map((value) => prComment(value))
    .filter((comment): comment is GitHubPullRequestComment => comment !== null)
    .map((comment) => ({ ...comment, canEdit: canEditComment(comment, identity) }));
  return {
    ref: { owner: ref.owner, repo: ref.repo, number: ref.number },
    nodeId: pullNodeId(pull, ref),
    title: stringValue(pull.title),
    body: stringValue(pull.body),
    htmlUrl: stringValue(
      pull.html_url,
      `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`,
    ),
    state,
    isDraft,
    author,
    createdAt: stringValue(pull.created_at),
    updatedAt: stringValue(pull.updated_at),
    mergedAt: optionalString(pull.merged_at) ?? null,
    closedAt: optionalString(pull.closed_at) ?? null,
    mergedBy: prUser(pull.merged_by),
    baseRef: stringValue(base.ref),
    headRef: stringValue(head.ref),
    headSha: stringValue(head.sha),
    headRepositoryFullName,
    isCrossRepository,
    additions: numberValue(pull.additions),
    deletions: numberValue(pull.deletions),
    changedFiles: numberValue(pull.changed_files),
    commitsCount: numberValue(pull.commits),
    commentsCount: numberValue(pull.comments),
    reviewCommentsCount: numberValue(pull.review_comments),
    labels: prLabels(pull.labels),
    assignees: prUsers(pull.assignees),
    reviewers: buildReviewers(ref, pull, parts.reviews),
    checks: parts.checks,
    checksState: rollUpChecks(parts.checks),
    ...(parts.checksUnreadable ? { checksUnreadable: true as const } : {}),
    comments,
    commentsTruncated: parts.commentsTruncated ?? false,
    mergeability: mergeabilityFromApi(pull, state, isDraft),
    allowedMergeMethods: allowedMergeMethods(identity.repository),
    viewer: identity.viewer,
    viewerPermissions: {
      canWrite: identity.canWrite,
      canMerge: identity.canWrite && state === "open",
      isAuthor:
        author !== null && author.login.toLowerCase() === identity.viewer.login.toLowerCase(),
    },
  };
}

export interface MergeReadinessPolicy {
  /**
   * Only `false` lets failing or pending checks GitHub does not require pass:
   * the "Require checks to pass" setting is off and the pipeline decides.
   */
  requireChecks?: boolean;
}

export function verifyMergeCandidate(
  ref: GitHubPullRequestRef,
  pull: Record<string, unknown>,
  { requireChecks }: MergeReadinessPolicy = {},
) {
  if (pull.state !== "open" || pull.merged) throw new Error("The pull request is not open.");
  if (pull.draft !== false)
    throw new Error("The pull request is a draft or its draft status is unknown.");
  const base = isRecord(pull.base) ? pull.base : {};
  const repo = isRecord(base.repo) ? base.repo : {};
  if (
    stringValue(repo.full_name).toLowerCase() !== `${ref.owner}/${ref.repo}`.toLowerCase() ||
    isCrossRepositoryPull(pull)
  )
    throw new Error("Only pull requests within this project's repository can be merged.");
  if (pull.mergeable_state === "dirty") throw new Error("The pull request has merge conflicts.");
  const expectedHeadSha = pullHeadSha(pull);
  const expectedBaseRef = stringValue(base.ref);
  if (!isCommitSha(expectedHeadSha) || !expectedBaseRef)
    throw new Error("GitHub did not confirm the PR head and base.");
  const mergeability = mergeabilityFromApi(pull, "open", false);
  const mergeable =
    pull.mergeable === true &&
    (mergeability === "clean" || (requireChecks === false && mergeability === "unstable"));
  return { expectedBaseRef, expectedHeadSha, mergeable };
}

const MERGE_HOLD = Symbol("merge-hold");

/**
 * Why GitHub would not merge a pull request `readReadyMerge` refused:
 * `pending` while it computes mergeability, as after every merge into the
 * base, and `blocked` by the branch's protection. Null for anything else.
 */
export function mergeHoldOf(error: unknown): "pending" | "blocked" | null {
  return error instanceof Error
    ? ((error as { [MERGE_HOLD]?: "pending" | "blocked" })[MERGE_HOLD] ?? null)
    : null;
}

const MERGE_CHECKS = Symbol("merge-checks");

/** The checks that made `readReadyMerge` refuse, by name. */
export interface UnpassedMergeChecks {
  failed: string[];
  /** Still running. With `failed` empty too, GitHub has not caught up yet. */
  pending: string[];
}

/** Null unless `readReadyMerge` refused because checks have to pass and do not. */
export function mergeChecksOf(error: unknown): UnpassedMergeChecks | null {
  return error instanceof Error
    ? ((error as { [MERGE_CHECKS]?: UnpassedMergeChecks })[MERGE_CHECKS] ?? null)
    : null;
}

const CHANGES_REQUESTED = Symbol("changes-requested");

/** A reviewer's outstanding change request: the merge is refused until it clears. */
export function isChangesRequestedError(error: unknown): boolean {
  return (
    error instanceof Error && (error as { [CHANGES_REQUESTED]?: true })[CHANGES_REQUESTED] === true
  );
}

function loadReviews(client: GitHubPullRequestClient, ref: GitHubPullRequestRef) {
  return getList(client, `${pullPath(ref)}/reviews`, "load pull request reviews", MAX_REVIEWS);
}

/** Fail closed on a truncated or malformed review list; refuse any outstanding change request. */
function assertReviewsAllowMerge(
  ref: GitHubPullRequestRef,
  pull: Record<string, unknown>,
  reviews: { values: unknown[]; truncated: boolean },
): void {
  if (
    reviews.truncated ||
    reviews.values.some(
      (review) => !isRecord(review) || !prUser(review.user) || !reviewStateFromApi(review.state),
    )
  )
    throw new Error("GitHub reviews incomplete.");
  if (buildReviewers(ref, pull, reviews.values).some((r) => r.state === "changes-requested"))
    throw Object.assign(new Error("A reviewer requested changes."), { [CHANGES_REQUESTED]: true });
}

/**
 * The same rule for a review list read another way (`gh api`): refuses an
 * outstanding change request and an entry it cannot read.
 */
export function assertNoRequestedChanges(ref: GitHubPullRequestRef, reviews: unknown[]): void {
  assertReviewsAllowMerge(ref, {}, { values: reviews, truncated: false });
}

/**
 * Re-read the reviews just before a merge write. The merge PUT pins the head
 * SHA, which a new review does not change, so a change request that arrived
 * while the other readiness reads were in flight is only seen here.
 */
export async function recheckMergeReviews(
  token: string,
  ref: GitHubPullRequestRef,
  pull: Record<string, unknown>,
  options: GitHubPullRequestRequestOptions,
): Promise<void> {
  assertPullRequestRef(ref);
  assertReviewsAllowMerge(ref, pull, await loadReviews(pullRequestClient(token, options), ref));
}

/**
 * Whether an open PR still has an outstanding change request, failing
 * closed (`true`) on an unreadable or incomplete review list.
 */
export async function pullRequestChangesRequested(
  token: string,
  ref: GitHubPullRequestRef,
  options: GitHubPullRequestRequestOptions,
): Promise<boolean> {
  assertPullRequestRef(ref);
  const client = pullRequestClient(token, options);
  const pull = await loadPullRequestRecord(client, ref);
  try {
    assertReviewsAllowMerge(ref, pull, await loadReviews(client, ref));
    return false;
  } catch {
    return true;
  }
}

/** What a merge of this pull request would merge now, read past every cache. */
export async function readMergeTarget(
  token: string,
  ref: GitHubPullRequestRef,
  options: Omit<GitHubPullRequestRequestOptions, "cache"> = {},
): Promise<{ state: "open" | "closed"; headSha: string; baseBranch: string }> {
  assertPullRequestRef(ref);
  const pull = await loadPullRequestRecord(
    pullRequestClient(token, { ...options, cache: null }),
    ref,
  );
  return {
    state: pull.state === "open" ? "open" : "closed",
    headSha: pullHeadSha(pull),
    baseBranch: isRecord(pull.base) ? stringValue(pull.base.ref) : "",
  };
}

/** The pull request's own branch, or null for a fork's, which is no branch of this repository. */
export async function readPullRequestHeadBranch(
  token: string,
  ref: GitHubPullRequestRef,
  options: Omit<GitHubPullRequestRequestOptions, "cache"> = {},
): Promise<string | null> {
  assertPullRequestRef(ref);
  const pull = await loadPullRequestRecord(
    pullRequestClient(token, { ...options, cache: null }),
    ref,
  );
  if (isCrossRepositoryPull(pull) || !isRecord(pull.head)) return null;
  return stringValue(pull.head.ref) || null;
}

/**
 * Whether a pull request still goes on, and into which branch, or how it ended. `unconfirmed`:
 * GitHub says it merged but does not name the merge commit yet.
 */
export async function readPullRequestEnding(
  token: string,
  ref: GitHubPullRequestRef,
  options: GitHubPullRequestRequestOptions,
): Promise<
  | { state: "open"; baseRef: string }
  | { state: "closed" }
  | { state: "unconfirmed" }
  | { state: "merged"; sha: string; headSha: string; baseRef: string }
> {
  assertPullRequestRef(ref);
  const pull = await loadPullRequestRecord(pullRequestClient(token, options), ref);
  const baseRef = isRecord(pull.base) ? stringValue(pull.base.ref) : "";
  if (pull.merged !== true)
    return pull.state === "closed" ? { state: "closed" } : { state: "open", baseRef };
  const sha = optionalString(pull.merge_commit_sha);
  if (!sha || !isCommitSha(sha)) return { state: "unconfirmed" };
  return {
    state: "merged",
    sha,
    headSha: pullHeadSha(pull),
    baseRef,
  };
}

/**
 * A merged PR's outcome, read back when a merge's own answer was lost: the
 * merge commit, the head it merged, who merged it and when, the viewer, and
 * the method the merge menu would choose. Null while the PR is not merged.
 */
export async function readMergedPullRequest(
  token: string,
  ref: GitHubPullRequestRef,
  options: GitHubPullRequestRequestOptions,
) {
  assertPullRequestRef(ref);
  const client = pullRequestClient(token, options);
  const pull = await loadPullRequestRecord(client, ref);
  const sha = optionalString(pull.merge_commit_sha);
  if (pull.merged !== true || !sha || !isCommitSha(sha)) return null;
  const identity = await loadViewerIdentity(client, ref);
  return {
    sha,
    headSha: pullHeadSha(pull),
    mergedAt: optionalString(pull.merged_at) ?? null,
    mergedBy: prUser(pull.merged_by)?.login ?? null,
    viewerLogin: identity.viewer.login,
    method: defaultMergeMethod(allowedMergeMethods(identity.repository)),
  };
}

const checkNames = (checks: readonly GitHubPullRequestCheck[]): string[] => [
  ...new Set(checks.map((check) => check.name)),
];

/**
 * Fail closed on missing reviews or checks, even when the viewer could display
 * partial data. Where checks decide, `ChecksUnsettledError` while a job that
 * depends on the last finished one may not be listed yet.
 */
export async function readReadyMerge(
  token: string,
  ref: GitHubPullRequestRef,
  options: GitHubPullRequestRequestOptions,
  { now = Date.now, ...policy }: MergeReadinessPolicy & { now?: () => number } = {},
) {
  assertPullRequestRef(ref);
  const client = pullRequestClient(token, options);
  const pull = await loadPullRequestRecord(client, ref);
  const { expectedHeadSha, expectedBaseRef, mergeable } = verifyMergeCandidate(ref, pull, policy);
  const checksDecide = policy.requireChecks !== false;
  // Before the reads: a job listed while the slower ones still run is not in the answer.
  const askedAt = now();
  const [identity, reviews, checks] = await Promise.all([
    loadViewerIdentity(client, ref),
    loadReviews(client, ref),
    // Checks that do not decide are only reported, so no failure to read them matters.
    checksDecide
      ? loadChecks(client, ref, expectedHeadSha, true, askedAt)
      : loadChecks(client, ref, expectedHeadSha).catch(() => ({
          checks: [],
          unreadable: true,
          latestAt: null,
        })),
  ]);
  assertReviewsAllowMerge(ref, pull, reviews);
  const status = rollUpChecks(checks.checks);
  if (
    checksDecide &&
    (status === "failure" || status === "pending" || pull.mergeable_state === "unstable")
  )
    throw Object.assign(new Error("GitHub checks are failing or pending."), {
      [MERGE_CHECKS]: {
        failed: checkNames(checks.checks.filter(isFailingCheck)),
        pending: checkNames(checks.checks.filter((check) => check.conclusion === "pending")),
      } satisfies UnpassedMergeChecks,
    });
  if (!mergeable) {
    // GitHub says so only where the base's protection asks for an up-to-date branch.
    if (pull.mergeable_state === "behind")
      throw new Error(
        `The pull request's branch is behind ${expectedBaseRef}, and GitHub requires it to be up to date before it can merge.`,
      );
    const error = new Error(
      "GitHub has not confirmed mergeability. Check branch protection, required checks and approvals.",
    );
    if (pull.mergeable == null || pull.mergeable_state === "unknown")
      Object.assign(error, { [MERGE_HOLD]: "pending" });
    else if (pull.mergeable_state === "blocked") Object.assign(error, { [MERGE_HOLD]: "blocked" });
    throw error;
  }
  const method = defaultMergeMethod(allowedMergeMethods(identity.repository));
  if (!method || !identity.canWrite)
    throw new Error("The GitHub credential has no permitted merge method.");
  // Last, so whatever refuses the merge for good is said at once.
  const settleMs = checksDecide ? checksSettleWait(checks.latestAt, askedAt) : 0;
  if (settleMs > 0) throw new ChecksUnsettledError(undefined, settleMs);
  return {
    method,
    expectedHeadSha,
    expectedBaseRef,
    /** The pull request's own branch. Only one of this repository gets this far. */
    headBranch: (isRecord(pull.head) && stringValue(pull.head.ref)) || null,
    viewerLogin: identity.viewer.login,
    /** Who opened the pull request, and when, as GitHub says. */
    author: prUser(pull.user)?.login ?? null,
    createdAt: optionalString(pull.created_at) ?? null,
    /** Checks do not decide, and GitHub did not say how they ended. */
    checksUnreadable: !checksDecide && checks.unreadable,
    /** Finished checks that failed; empty unless checks do not decide. */
    failedChecks: checksDecide ? [] : checkNames(checks.checks.filter(isFailingCheck)),
  };
}
