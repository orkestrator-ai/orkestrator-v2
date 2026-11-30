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
import {
  encodePathSegment,
  GitHubApiError,
  githubRequest,
  isRecord,
  nextLink,
  numberValue,
  optionalString,
  requestUrl,
  stringValue,
  type GitHubFetch,
  type GitHubRepositoryRef,
} from "./github.js";

export const GITHUB_REPOSITORY_LIMITS = {
  listDefault: 30,
  listMax: 100,
  body: 20_000,
  comments: 50,
  files: 300,
  jobs: 100,
  failedLogJobs: 5,
  logTailChars: 16_000,
  annotations: 10,
  annotationChars: 1_000,
  logDownloadBytes: 20 * 1024 * 1024,
  apiChars: 200_000,
  commentBody: 65_536,
  title: 1_024,
  names: 50,
} as const;

const L = GITHUB_REPOSITORY_LIMITS;
const LOG_TIMEOUT_MS = 30_000;
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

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
  const { data, response } = await githubRequest<T>(token, path, operation, {}, fetchImpl);
  return { data, next: nextLink(response.headers.get("link")) };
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
  args: { state?: string; labels?: readonly string[]; query: string; limit: number },
  fetchImpl: GitHubFetch,
): Promise<{ items: Json[]; truncated: boolean }> {
  const labels = names(args.labels, "labels")
    .map((label) => ` label:"${label.replaceAll('"', "")}"`)
    .join("");
  const q = `repo:${gitHubRepositoryName(repository)} is:${kind}${stateQualifier(args.state)}${labels} ${args.query.trim()}`;
  if (q.length > 1_000) {
    throw new GitHubApiError("The search query is too long.", { code: "validation" });
  }
  const { data } = await get<Json>(
    token,
    `/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=${args.limit}`,
    `search ${kind === "pr" ? "pull requests" : "issues"}`,
    fetchImpl,
  );
  const items = records(isRecord(data) ? data.items : undefined).map(itemSummary);
  const total = isRecord(data) ? numberValue(data.total_count, items.length) : items.length;
  return { items, truncated: total > items.length };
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
  const { data, next } = await get<unknown>(
    token,
    `${repoPath(repository)}/issues?${params}`,
    "list issues",
    fetchImpl,
  );
  // The issues list includes pull requests; keep the issues.
  const issues = records(data).filter((item) => !("pull_request" in item));
  return {
    repository: gitHubRepositoryName(repository),
    items: issues.slice(0, limit).map(itemSummary),
    truncated: issues.length > limit || next !== null,
  };
}

export async function listRepositoryPullRequests(
  token: string,
  repository: GitHubRepositoryRef,
  args: { state?: string; query?: string; limit?: number },
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  const limit = listLimit(args.limit);
  if (args.query?.trim()) {
    const found = await searchItems(
      token,
      repository,
      "pr",
      { ...args, query: args.query, limit },
      fetchImpl,
    );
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
async function latestComments(
  token: string,
  repository: GitHubRepositoryRef,
  number: number,
  count: number,
  fetchImpl: GitHubFetch,
): Promise<{ comments: Json[]; olderComments: number }> {
  if (count <= 0) return { comments: [], olderComments: 0 };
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
  const comments = all.slice(-L.comments).map(commentSummary);
  return { comments, olderComments: Math.max(0, count - comments.length) };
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
  const { comments, olderComments } = await latestComments(
    token,
    repository,
    number,
    numberValue(data.comments),
    fetchImpl,
  );
  return {
    repository: gitHubRepositoryName(repository),
    issue: {
      ...itemSummary(data),
      body: clip(stringValue(data.body), L.body),
      isPullRequest: "pull_request" in data,
      createdAt: stringValue(data.created_at),
      ...(data.closed_at ? { closedAt: stringValue(data.closed_at) } : {}),
      ...(data.state_reason ? { stateReason: stringValue(data.state_reason) } : {}),
      ...(isRecord(data.milestone) ? { milestone: stringValue(data.milestone.title) } : {}),
    },
    comments,
    olderComments,
  };
}

function latestReviews(reviews: Json[]): Json[] {
  // One row per reviewer, their latest decision; comments-only reviews count
  // only when the reviewer made no decision.
  const byAuthor = new Map<string, Json>();
  for (const review of reviews) {
    const author = login(review.user) ?? "";
    const state = stringValue(review.state);
    const previous = byAuthor.get(author);
    if (previous && state === "COMMENTED" && previous.state !== "COMMENTED") continue;
    byAuthor.set(author, {
      author: author || null,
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
  const [reviews, checkRuns, statuses, files, conversation] = await Promise.all([
    get<unknown>(token, `${base}/reviews?per_page=100`, "read reviews", fetchImpl),
    headSha
      ? get<unknown>(
          token,
          `${repoPath(repository)}/commits/${encodePathSegment(headSha)}/check-runs?per_page=100`,
          "read checks",
          fetchImpl,
        )
      : null,
    headSha
      ? get<unknown>(
          token,
          `${repoPath(repository)}/commits/${encodePathSegment(headSha)}/status`,
          "read commit statuses",
          fetchImpl,
        )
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
    latestComments(token, repository, number, numberValue(data.comments), fetchImpl),
  ]);
  const checks = [
    ...records(isRecord(checkRuns?.data) ? checkRuns.data.check_runs : undefined).map((run) => ({
      name: stringValue(run.name),
      status: stringValue(run.status),
      conclusion: optionalString(run.conclusion) ?? null,
    })),
    ...records(isRecord(statuses?.data) ? statuses.data.statuses : undefined).map((status) => ({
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
  return {
    repository: gitHubRepositoryName(repository),
    pullRequest: {
      ...itemSummary(data),
      body: clip(stringValue(data.body), L.body),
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
    reviews: latestReviews(records(reviews.data)),
    files: fileRows,
    filesTruncated: changedFiles > fileRows.length,
    comments: conversation.comments,
    olderComments: conversation.olderComments,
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

/**
 * The end of a job's log. GitHub answers the log route with a redirect to a
 * short-lived download URL on another host, which gets no credential. The
 * download is read as a stream, keeping only the tail, and stops at
 * `L.logDownloadBytes`.
 */
export async function readJobLogTail(
  token: string,
  repository: GitHubRepositoryRef,
  jobId: number,
  fetchImpl: GitHubFetch = fetch,
): Promise<string> {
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
    if (!location || !location.startsWith("https://")) return "(log unavailable)";
    response = await fetchImpl(location, { signal });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return response.status === 410 || response.status === 404
      ? "(log expired or not available)"
      : `(log unavailable: HTTP ${response.status})`;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let read = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.byteLength;
    tail = (tail + decoder.decode(value, { stream: true })).slice(-L.logTailChars);
    if (read >= L.logDownloadBytes) {
      cut = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  tail = (tail + decoder.decode()).slice(-L.logTailChars);
  const prefix = cut
    ? `(log longer than ${L.logDownloadBytes / (1024 * 1024)} MiB; this is the end of its first part)\n`
    : read > tail.length
      ? "…\n"
      : "";
  return prefix + tail;
}

/**
 * A failed job's annotations, errors first. A job is a check run with the
 * same id, and its annotations carry what the log cannot: the reason GitHub
 * never started it (billing, a missing runner, an invalid workflow), and the
 * failures a test reporter or problem matcher pinned to a file and line.
 */
async function readJobAnnotations(
  token: string,
  repository: GitHubRepositoryRef,
  jobId: number,
  fetchImpl: GitHubFetch,
): Promise<Json[]> {
  const { data } = await get<unknown>(
    token,
    `${repoPath(repository)}/check-runs/${positiveInteger(jobId, "jobId")}/annotations?per_page=50`,
    "read annotations",
    fetchImpl,
  );
  const rank = (level: string) => (level === "failure" ? 0 : level === "warning" ? 1 : 2);
  return records(data)
    .map((annotation) => ({
      level: stringValue(annotation.annotation_level),
      message: clip(stringValue(annotation.message), L.annotationChars),
      ...(optionalString(annotation.title) ? { title: stringValue(annotation.title) } : {}),
      ...(optionalString(annotation.path) && annotation.path !== ".github"
        ? { path: stringValue(annotation.path), line: numberValue(annotation.start_line) }
        : {}),
    }))
    .sort((a, b) => rank(a.level) - rank(b.level))
    .slice(0, L.annotations);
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
    const failed = jobs.filter((job) => job.conclusion === "failure").slice(0, L.failedLogJobs);
    await Promise.all(
      failed.map(async (job) => {
        const [logTail, annotations] = await Promise.all([
          readJobLogTail(token, repository, Number(job.id), fetchImpl).catch(
            () => "(log unavailable)",
          ),
          readJobAnnotations(token, repository, Number(job.id), fetchImpl).catch(() => null),
        ]);
        job.logTail = logTail;
        if (annotations?.length) job.annotations = annotations;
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

/** Strings and comments removed, so a keyword inside one does not count. */
function graphQlWithoutLiterals(query: string): string {
  return query
    .replace(/"""[\s\S]*?"""/g, " ")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, " ")
    .replace(/#[^\n]*/g, " ");
}

/** Whether a GraphQL document can change anything: any mutation or subscription keyword. */
export function graphQlChangesState(query: string): boolean {
  return /\b(?:mutation|subscription)\b/.test(graphQlWithoutLiterals(query));
}

function boundedPayload(status: number, data: unknown): Json {
  const text = JSON.stringify(data) ?? "null";
  if (text.length <= L.apiChars) return { status, data, truncated: false };
  return { status, text: text.slice(0, L.apiChars), truncated: true };
}

/**
 * A REST `GET` on api.github.com, or a GraphQL query. Only reads: the REST
 * method is fixed and a GraphQL document naming a mutation or subscription
 * is refused before anything is sent.
 */
export async function readGitHubApi(
  token: string,
  args: { path?: string; graphql?: string; variables?: Record<string, unknown> },
  fetchImpl: GitHubFetch = fetch,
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
      /\s|\.\.|[\u0000-\u001f]/.test(path) ||
      path.split("?")[0] === "/graphql"
    ) {
      throw new GitHubApiError(
        "path must be a REST path on api.github.com starting with /, such as /repos/owner/name/releases.",
        { code: "validation" },
      );
    }
    const { data, response } = await githubRequest<unknown>(
      token,
      path,
      "read the GitHub API",
      { method: "GET" },
      fetchImpl,
      { allowEmptyBody: true },
    );
    return boundedPayload(response.status, data);
  }
  if (graphql!.length > 20_000) {
    throw new GitHubApiError("The GraphQL query is too long.", { code: "validation" });
  }
  if (graphQlChangesState(graphql!)) {
    throw new GitHubApiError(
      "GraphQL mutations and subscriptions are refused here; this is a read. Use the GitHub write tools for the project's repository.",
      { code: "validation" },
    );
  }
  const { data, response } = await githubRequest<unknown>(
    token,
    "/graphql",
    "query the GitHub API",
    { method: "POST", body: JSON.stringify({ query: graphql, variables: args.variables ?? {} }) },
    fetchImpl,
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
 * (GitHub's issue routes serve both). Applied in that order; a label or
 * assignee removal that GitHub reports as absent is not an error.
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
  if (update.stateReason) patch.state_reason = update.stateReason;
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

  let latest: unknown = null;
  if (Object.keys(patch).length) {
    latest = (
      await githubRequest<unknown>(
        token,
        path,
        "update the issue",
        { method: "PATCH", body: JSON.stringify(patch) },
        fetchImpl,
      )
    ).data;
  }
  if (addLabels.length) {
    await githubRequest<unknown>(
      token,
      `${path}/labels`,
      "add labels",
      { method: "POST", body: JSON.stringify({ labels: addLabels }) },
      fetchImpl,
    );
  }
  for (const label of removeLabels) {
    try {
      await githubRequest<unknown>(
        token,
        `${path}/labels/${encodePathSegment(label)}`,
        "remove a label",
        { method: "DELETE" },
        fetchImpl,
      );
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.code === "not-found")) throw error;
    }
  }
  if (addAssignees.length) {
    await githubRequest<unknown>(
      token,
      `${path}/assignees`,
      "add assignees",
      { method: "POST", body: JSON.stringify({ assignees: addAssignees }) },
      fetchImpl,
    );
  }
  if (removeAssignees.length) {
    await githubRequest<unknown>(
      token,
      `${path}/assignees`,
      "remove assignees",
      { method: "DELETE", body: JSON.stringify({ assignees: removeAssignees }) },
      fetchImpl,
    );
  }
  if (addLabels.length || removeLabels.length || addAssignees.length || removeAssignees.length) {
    latest = (await githubRequest<unknown>(token, path, "read the issue", {}, fetchImpl)).data;
  }
  return writeResult(repository, number, latest);
}

/** `login` requests a user; `org/team` (or `team:slug`) a team of the repository's organisation. */
function reviewerPayload(values: readonly string[]): {
  reviewers: string[];
  team_reviewers: string[];
} {
  const reviewers: string[] = [];
  const teams: string[] = [];
  for (const value of names(values, "reviewers")) {
    if (value.startsWith("team:")) teams.push(value.slice(5));
    else if (value.includes("/")) teams.push(value.slice(value.indexOf("/") + 1));
    else reviewers.push(value.replace(/^@/, ""));
  }
  return { reviewers, team_reviewers: teams };
}

export async function requestRepositoryReviewers(
  token: string,
  repository: GitHubRepositoryRef,
  number: number,
  args: { add?: readonly string[]; remove?: readonly string[] },
  fetchImpl: GitHubFetch = fetch,
): Promise<Json> {
  positiveInteger(number, "number");
  const add = reviewerPayload(args.add ?? []);
  const remove = reviewerPayload(args.remove ?? []);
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
  }
  if (add.reviewers.length || add.team_reviewers.length) {
    latest = (
      await githubRequest<unknown>(
        token,
        path,
        "request reviews",
        { method: "POST", body: JSON.stringify(add) },
        fetchImpl,
        options,
      )
    ).data;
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
