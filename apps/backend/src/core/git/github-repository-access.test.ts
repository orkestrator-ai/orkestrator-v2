import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import {
  decodeCommandResult,
  type AnyCommandDef,
  type ResultOf,
} from "@orkestrator/protocol/contract/command";
import {
  addGitHubProjectCommentCommand,
  getGitHubRepositoryIssueCommand,
  getGitHubRepositoryPullRequestCommand,
  getGitHubWorkflowRunCommand,
  listGitHubRepositoryIssuesCommand,
  listGitHubRepositoryPullRequestsCommand,
  listGitHubWorkflowRunsCommand,
  readGitHubApiCommand,
  requestGitHubProjectReviewersCommand,
  rerunGitHubProjectWorkflowRunCommand,
  updateGitHubProjectIssueCommand,
} from "@orkestrator/protocol/contract/domains/pull-requests";
import {
  addRepositoryComment,
  getRepositoryIssue,
  getRepositoryPullRequest,
  getWorkflowRun,
  GITHUB_REPOSITORY_LIMITS,
  graphQlChangesState,
  listRepositoryIssues,
  listRepositoryPullRequests,
  listWorkflowRuns,
  parseGitHubRepositoryName,
  readGitHubApi,
  requestRepositoryReviewers,
  rerunWorkflowRun,
  updateRepositoryIssue,
} from "./github-repository-access.js";
import type { GitHubFetch } from "./github.js";

/** Reads of any repository and small writes (`github-repository-access.ts`), against a fake GitHub. */

const TOKEN = "ghp_testtoken000000000000000000000000";
const REPO = { owner: "acme", name: "web" };

type Call = { method: string; url: string; auth: string | null; body: unknown };
type Route = (call: Call) => Response;

function json(value: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

/** A fake fetch: the first route whose key (`METHOD path?query` prefix) matches answers. */
function fakeGitHub(routes: Array<[string, Route]>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const call: Call = {
      method: init?.method ?? "GET",
      url,
      auth: headers.get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const parsed = new URL(url);
    const key = `${call.method} ${parsed.origin === "https://api.github.com" ? "" : parsed.origin}${parsed.pathname}${parsed.search}`;
    for (const [prefix, route] of routes) {
      if (key.startsWith(prefix)) return route(call);
    }
    return json({ message: "Not Found" }, { status: 404 });
  }) as GitHubFetch;
  return { calls, fetchImpl };
}

/** Checks a result against its command's schema, and types it as that result. */
function expectResult<C extends AnyCommandDef>(
  def: C,
  value: unknown,
): asserts value is ResultOf<C> {
  const decoded = decodeCommandResult(def, value);
  if (Result.isFailure(decoded)) throw decoded.failure;
}

const issue = (number: number, extra: Record<string, unknown> = {}) => ({
  id: number * 10,
  number,
  title: `Issue ${number}`,
  state: "open",
  html_url: `https://github.com/acme/web/issues/${number}`,
  user: { login: "ada" },
  labels: [{ name: "bug" }],
  assignees: [],
  comments: 0,
  updated_at: "2026-11-28T00:00:00Z",
  created_at: "2026-11-27T00:00:00Z",
  body: "Body",
  ...extra,
});

describe("parseGitHubRepositoryName", () => {
  test("takes owner/name", () => {
    expect(parseGitHubRepositoryName(" acme/web ")).toEqual(REPO);
    expect(parseGitHubRepositoryName("acme/web.git")).toEqual(REPO);
    expect(parseGitHubRepositoryName("my-org/my.repo_2")).toEqual({
      owner: "my-org",
      name: "my.repo_2",
    });
  });

  test.each([
    "acme",
    "acme/web/extra",
    "https://github.com/acme/web",
    "acme/..",
    "-x/web",
    "a b/c",
  ])("refuses %s", (value) => {
    expect(() => parseGitHubRepositoryName(value)).toThrow("owner/name");
  });
});

describe("reads", () => {
  test("listing issues leaves out pull requests and says when the list was cut", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      [
        "GET /repos/acme/web/issues?",
        () =>
          json([issue(1), issue(2, { pull_request: {} }), issue(3)], {
            headers: { link: '<https://api.github.com/repos/acme/web/issues?page=2>; rel="next"' },
          }),
      ],
    ]);
    const result = await listRepositoryIssues(
      TOKEN,
      REPO,
      { labels: ["bug"], limit: 5 },
      fetchImpl,
    );
    expectResult(listGitHubRepositoryIssuesCommand, result);
    expect(result.items.map((item) => item.number)).toEqual([1, 3]);
    expect(result.truncated).toBe(true);
    expect(calls[0]?.url).toContain("labels=bug");
    expect(calls[0]?.auth).toBe(`Bearer ${TOKEN}`);
  });

  test("a query searches the one repository", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      ["GET /search/issues?", () => json({ total_count: 40, items: [issue(9)] })],
    ]);
    const result = await listRepositoryPullRequests(
      TOKEN,
      REPO,
      { query: "author:ada", state: "closed", limit: 1 },
      fetchImpl,
    );
    expectResult(listGitHubRepositoryPullRequestsCommand, result);
    const q = new URL(calls[0]!.url).searchParams.get("q");
    expect(q).toBe("repo:acme/web is:pr is:closed author:ada");
    expect(result.truncated).toBe(true);
  });

  test("an issue reads its newest comments, across the last two pages when the last is short", async () => {
    const comment = (id: number) => ({
      id,
      user: { login: "bo" },
      body: `c${id}`,
      created_at: "2026-11-28T00:00:00Z",
      html_url: `https://github.com/acme/web/issues/4#issuecomment-${id}`,
    });
    const { calls, fetchImpl } = fakeGitHub([
      [
        "GET /repos/acme/web/issues/4/comments?per_page=100&page=1",
        () => json(Array.from({ length: 100 }, (_, index) => comment(index + 1))),
      ],
      [
        "GET /repos/acme/web/issues/4/comments?per_page=100&page=2",
        () => json(Array.from({ length: 20 }, (_, index) => comment(index + 101))),
      ],
      [
        "GET /repos/acme/web/issues/4",
        () => json(issue(4, { comments: 120, body: "x".repeat(30_000) })),
      ],
    ]);
    const result = await getRepositoryIssue(TOKEN, REPO, 4, fetchImpl);
    expectResult(getGitHubRepositoryIssueCommand, result);
    expect(result.comments).toHaveLength(GITHUB_REPOSITORY_LIMITS.comments);
    expect(result.comments.at(0)?.id).toBe(71);
    expect(result.comments.at(-1)?.id).toBe(120);
    expect(result.olderComments).toBe(70);
    expect(result.issue.body.length).toBeLessThan(21_000);
    expect(calls.filter((call) => call.url.includes("/comments"))).toHaveLength(2);
  });

  test("a pull request gathers checks, statuses, latest reviews and files", async () => {
    const { fetchImpl } = fakeGitHub([
      [
        "GET /repos/acme/web/pulls/7/reviews",
        () =>
          json([
            { user: { login: "bo" }, state: "CHANGES_REQUESTED", submitted_at: "1" },
            { user: { login: "bo" }, state: "COMMENTED", submitted_at: "2" },
            { user: { login: "cy" }, state: "APPROVED", submitted_at: "3" },
          ]),
      ],
      [
        "GET /repos/acme/web/pulls/7/files",
        () => json([{ filename: "a.ts", status: "modified", additions: 2, deletions: 1 }]),
      ],
      [
        "GET /repos/acme/web/pulls/7",
        () =>
          json({
            ...issue(7),
            head: { ref: "feature", sha: "abc123" },
            base: { ref: "main" },
            draft: false,
            merged: false,
            mergeable: true,
            mergeable_state: "clean",
            changed_files: 1,
            requested_reviewers: [{ login: "dee" }],
            requested_teams: [{ slug: "core" }],
          }),
      ],
      [
        "GET /repos/acme/web/commits/abc123/check-runs",
        () => json({ check_runs: [{ name: "test", status: "completed", conclusion: "failure" }] }),
      ],
      [
        "GET /repos/acme/web/commits/abc123/status",
        () => json({ statuses: [{ context: "deploy", state: "pending" }] }),
      ],
    ]);
    const result = await getRepositoryPullRequest(TOKEN, REPO, 7, fetchImpl);
    expectResult(getGitHubRepositoryPullRequestCommand, result);
    expect(result.checks).toEqual([
      { name: "test", status: "completed", conclusion: "failure" },
      { name: "deploy", status: "in_progress", conclusion: null },
    ]);
    // bo's decision outlives a later comment-only review.
    expect(result.reviews.map((review) => [review.author, review.state])).toEqual([
      ["bo", "CHANGES_REQUESTED"],
      ["cy", "APPROVED"],
    ]);
    expect(result.files).toEqual([
      { path: "a.ts", status: "modified", additions: 2, deletions: 1 },
    ]);
    expect(result.filesTruncated).toBe(false);
    expect(result.pullRequest).toMatchObject({
      headSha: "abc123",
      requestedReviewers: ["dee", "team:core"],
    });
  });

  test("workflow runs list and a run's failed job log tail, downloaded without the token", async () => {
    const longLog = `${"start\n".repeat(10_000)}the actual error\n`;
    const { calls, fetchImpl } = fakeGitHub([
      [
        "GET /repos/acme/web/actions/runs?",
        () =>
          json({
            total_count: 1,
            workflow_runs: [
              {
                id: 5,
                name: "CI",
                status: "completed",
                conclusion: "failure",
                head_branch: "main",
                head_sha: "abc",
                event: "push",
                html_url: "https://github.com/acme/web/actions/runs/5",
                created_at: "2026-11-28T00:00:00Z",
              },
            ],
          }),
      ],
      [
        "GET /repos/acme/web/actions/runs/5/jobs",
        () =>
          json({
            total_count: 2,
            jobs: [
              {
                id: 11,
                name: "test",
                status: "completed",
                conclusion: "failure",
                steps: [
                  { name: "Run tests", conclusion: "failure" },
                  { name: "Setup", conclusion: "success" },
                ],
              },
              { id: 12, name: "lint", status: "completed", conclusion: "success", steps: [] },
            ],
          }),
      ],
      [
        "GET /repos/acme/web/actions/runs/5",
        () =>
          json({
            id: 5,
            name: "CI",
            status: "completed",
            conclusion: "failure",
            head_branch: "main",
            head_sha: "abc",
            event: "push",
            html_url: "https://github.com/acme/web/actions/runs/5",
            created_at: "2026-11-28T00:00:00Z",
          }),
      ],
      [
        "GET /repos/acme/web/actions/jobs/11/logs",
        () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://logs.example.invalid/job-11?sig=1" },
          }),
      ],
      ["GET https://logs.example.invalid/job-11", () => new Response(longLog)],
      [
        "GET /repos/acme/web/check-runs/11/annotations",
        () =>
          json([
            { annotation_level: "warning", message: "Node 16 is deprecated", path: ".github" },
            {
              annotation_level: "failure",
              message: "The job was not started because recent account payments have failed.",
              path: ".github",
              start_line: 1,
            },
            {
              annotation_level: "failure",
              title: "Test failed",
              message: "x".repeat(5_000),
              path: "src/a.test.ts",
              start_line: 12,
            },
          ]),
      ],
    ]);
    const runs = await listWorkflowRuns(TOKEN, REPO, { status: "failure" }, fetchImpl);
    expectResult(listGitHubWorkflowRunsCommand, runs);
    expect(runs.runs[0]).toMatchObject({ id: 5, conclusion: "failure" });

    const run = await getWorkflowRun(TOKEN, REPO, 5, true, fetchImpl);
    expectResult(getGitHubWorkflowRunCommand, run);
    const failed = run.jobs.find((job) => job.id === 11);
    expect(failed?.failedSteps).toEqual(["Run tests"]);
    expect(failed?.logTail?.endsWith("the actual error\n")).toBe(true);
    expect(failed?.logTail?.length).toBeLessThanOrEqual(GITHUB_REPOSITORY_LIMITS.logTailChars + 10);
    expect(run.jobs.find((job) => job.id === 12)?.logTail).toBeUndefined();
    const download = calls.find((call) => call.url.startsWith("https://logs.example.invalid/"));
    expect(download?.auth).toBeNull();
    // Errors first, the workflow-level path left out, messages bounded.
    expect(failed?.annotations?.map((annotation) => annotation.level)).toEqual([
      "failure",
      "failure",
      "warning",
    ]);
    expect(failed?.annotations?.[0]).toEqual({
      level: "failure",
      message: "The job was not started because recent account payments have failed.",
    });
    expect(failed?.annotations?.[1]).toMatchObject({
      title: "Test failed",
      path: "src/a.test.ts",
      line: 12,
    });
    expect(failed?.annotations?.[1]?.message.length).toBeLessThan(
      GITHUB_REPOSITORY_LIMITS.annotationChars + 20,
    );
    expect(run.jobs.find((job) => job.id === 12)?.annotations).toBeUndefined();
  });
});

describe("the general read", () => {
  test("a REST path is a GET, and a large answer comes back cut as text", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      ["GET /repos/acme/web/releases", () => json([{ name: "x".repeat(300_000) }])],
    ]);
    const result = await readGitHubApi(TOKEN, { path: "/repos/acme/web/releases" }, fetchImpl);
    expectResult(readGitHubApiCommand, result);
    expect(calls[0]?.method).toBe("GET");
    expect(result.truncated).toBe(true);
    expect(result.data).toBeUndefined();
    expect(result.text?.length).toBe(GITHUB_REPOSITORY_LIMITS.apiChars);
  });

  test.each([
    "repos/acme/web",
    "//evil.example/x",
    "https://api.github.com/user",
    "/repos/acme/../x",
    "/graphql",
    "/repos/acme/web issues",
  ])("refuses the path %s before sending anything", async (path) => {
    const { calls, fetchImpl } = fakeGitHub([]);
    await expect(readGitHubApi(TOKEN, { path }, fetchImpl)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  test("a GraphQL query is posted; a mutation or subscription is refused", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      ["POST /graphql", () => json({ data: { viewer: { login: "ada" } } })],
    ]);
    const result = await readGitHubApi(
      TOKEN,
      { graphql: "query { viewer { login } } # mutation in a comment\n", variables: { a: 1 } },
      fetchImpl,
    );
    expect(result.data).toEqual({ data: { viewer: { login: "ada" } } });
    expect(calls[0]?.body).toEqual({
      query: "query { viewer { login } } # mutation in a comment",
      variables: { a: 1 },
    });
    for (const graphql of [
      'mutation { addStar(input: {starrableId: "x"}) { clientMutationId } }',
      "query a { x } mutation b { y }",
      "subscription { s }",
    ]) {
      await expect(readGitHubApi(TOKEN, { graphql }, fetchImpl)).rejects.toThrow("refused");
    }
    expect(calls).toHaveLength(1);
  });

  test("keywords inside strings and comments do not count", () => {
    expect(graphQlChangesState('query { search(query: "mutation") { issueCount } }')).toBe(false);
    expect(graphQlChangesState('query { a(b: """\nsubscription\n""") }')).toBe(false);
    expect(graphQlChangesState("query { a }\nmutation { b }")).toBe(true);
  });

  test("needs exactly one of path and graphql", async () => {
    const { fetchImpl } = fakeGitHub([]);
    await expect(readGitHubApi(TOKEN, {}, fetchImpl)).rejects.toThrow("exactly one");
    await expect(
      readGitHubApi(TOKEN, { path: "/user", graphql: "query { a }" }, fetchImpl),
    ).rejects.toThrow("exactly one");
  });
});

describe("writes", () => {
  test("a comment posts to the issue route, which serves pull requests too", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      [
        "POST /repos/acme/web/issues/3/comments",
        () =>
          json(
            { id: 77, html_url: "https://github.com/acme/web/issues/3#issuecomment-77" },
            { status: 201 },
          ),
      ],
    ]);
    const result = await addRepositoryComment(TOKEN, REPO, 3, "  Done  ", fetchImpl);
    expectResult(addGitHubProjectCommentCommand, result);
    expect(calls[0]?.body).toEqual({ body: "Done" });
    expect(result).toMatchObject({ number: 3, commentId: 77 });
    await expect(addRepositoryComment(TOKEN, REPO, 3, "   ", fetchImpl)).rejects.toThrow("empty");
  });

  test("an update patches fields, then labels and assignees, and ignores a label already gone", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      ["PATCH /repos/acme/web/issues/3", () => json(issue(3, { state: "closed" }))],
      ["POST /repos/acme/web/issues/3/labels", () => json([])],
      [
        "DELETE /repos/acme/web/issues/3/labels/stale",
        () => json({ message: "Label does not exist" }, { status: 404 }),
      ],
      ["POST /repos/acme/web/issues/3/assignees", () => json(issue(3))],
      [
        "GET /repos/acme/web/issues/3",
        () =>
          json(
            issue(3, {
              state: "closed",
              labels: [{ name: "done" }],
              assignees: [{ login: "ada" }],
            }),
          ),
      ],
    ]);
    const result = await updateRepositoryIssue(
      TOKEN,
      REPO,
      3,
      {
        state: "closed",
        stateReason: "completed",
        addLabels: ["done"],
        removeLabels: ["stale"],
        addAssignees: ["ada"],
      },
      fetchImpl,
    );
    expectResult(updateGitHubProjectIssueCommand, result);
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      "PATCH /repos/acme/web/issues/3",
      "POST /repos/acme/web/issues/3/labels",
      "DELETE /repos/acme/web/issues/3/labels/stale",
      "POST /repos/acme/web/issues/3/assignees",
      "GET /repos/acme/web/issues/3",
    ]);
    expect(calls[0]?.body).toEqual({ state: "closed", state_reason: "completed" });
    expect(result).toMatchObject({ state: "closed", labels: ["done"], assignees: ["ada"] });
  });

  test("an update with nothing to change sends nothing", async () => {
    const { calls, fetchImpl } = fakeGitHub([]);
    await expect(updateRepositoryIssue(TOKEN, REPO, 3, {}, fetchImpl)).rejects.toThrow(
      "Nothing to change",
    );
    expect(calls).toEqual([]);
  });

  test("reviewers split users from teams", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      [
        "POST /repos/acme/web/pulls/8/requested_reviewers",
        () =>
          json({
            html_url: "https://github.com/acme/web/pull/8",
            requested_reviewers: [{ login: "ada" }],
            requested_teams: [{ slug: "core" }],
          }),
      ],
    ]);
    const result = await requestRepositoryReviewers(
      TOKEN,
      REPO,
      8,
      { add: ["@ada", "acme/core"] },
      fetchImpl,
    );
    expectResult(requestGitHubProjectReviewersCommand, result);
    expect(calls[0]?.body).toEqual({ reviewers: ["ada"], team_reviewers: ["core"] });
  });

  test("a re-run accepts GitHub's empty 201", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      [
        "POST /repos/acme/web/actions/runs/5/rerun-failed-jobs",
        () => new Response("", { status: 201 }),
      ],
      ["POST /repos/acme/web/actions/runs/5/rerun", () => new Response("", { status: 201 })],
    ]);
    const failed = await rerunWorkflowRun(TOKEN, REPO, 5, true, fetchImpl);
    expectResult(rerunGitHubProjectWorkflowRunCommand, failed);
    expect(failed).toEqual({ repository: "acme/web", runId: 5, failedJobsOnly: true });
    await rerunWorkflowRun(TOKEN, REPO, 5, false, fetchImpl);
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/repos/acme/web/actions/runs/5/rerun-failed-jobs",
      "/repos/acme/web/actions/runs/5/rerun",
    ]);
  });
});
