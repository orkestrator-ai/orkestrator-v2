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

type Call = {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
  redirect?: RequestRedirect;
};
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
      redirect: init?.redirect,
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

const pull = (number: number, extra: Record<string, unknown> = {}) =>
  issue(number, { head: { ref: "feature", sha: "abc123" }, base: { ref: "main" }, ...extra });

const nextPage = (path: string): ResponseInit => ({
  headers: { link: `<https://api.github.com${path}>; rel="next"` },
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
  test("listing issues walks past a page of pull requests and stops at the requested limit", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      [
        "GET /repos/acme/web/issues?page=2",
        () => json([issue(1), issue(2, { pull_request: {} }), issue(3), issue(4)]),
      ],
      [
        "GET /repos/acme/web/issues?",
        () =>
          json(
            Array.from({ length: 100 }, (_, index) => issue(index + 100, { pull_request: {} })),
            nextPage("/repos/acme/web/issues?page=2"),
          ),
      ],
    ]);
    const result = await listRepositoryIssues(
      TOKEN,
      REPO,
      { labels: ["bug"], limit: 2 },
      fetchImpl,
    );
    expectResult(listGitHubRepositoryIssuesCommand, result);
    expect(result.items.map((item) => item.number)).toEqual([1, 3]);
    expect(result.truncated).toBe(true);
    expect(calls[0]?.url).toContain("labels=bug");
    expect(calls[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(calls).toHaveLength(2);
  });

  test("an issue feed with more mixed pages than the budget reports truncation", async () => {
    const path = "/repos/acme/web/issues";
    const { calls, fetchImpl } = fakeGitHub([
      [
        `GET ${path}?`,
        ({ url }) => {
          const page = Number(new URL(url).searchParams.get("page") ?? 1);
          return json([issue(page, { pull_request: {} })], nextPage(`${path}?page=${page + 1}`));
        },
      ],
    ]);
    expect(await listRepositoryIssues(TOKEN, REPO, {}, fetchImpl)).toMatchObject({
      items: [],
      truncated: true,
    });
    expect(calls).toHaveLength(GITHUB_REPOSITORY_LIMITS.issuePages);
  });

  test.each([
    undefined,
    'author:ada repo:"other/thing" -org:other type:issue is:issue "login screen"',
  ])(
    "pull request label search verifies repository, type and labels for query %s",
    async (query) => {
      const own = issue(9, {
        repository_url: "https://api.github.com/repos/ACME/Web",
        pull_request: {},
        labels: [{ name: "needs review" }, { name: "bug" }],
      });
      const { calls, fetchImpl } = fakeGitHub([
        [
          "GET /search/issues?",
          () =>
            json({
              total_count: 4,
              items: [
                {
                  ...own,
                  repository_url: "https://api.github.com/repos/other/thing",
                  title: "other repo",
                },
                { ...own, pull_request: undefined, title: "an issue" },
                { ...own, labels: [{ name: "bug" }], title: "another label" },
                own,
              ],
            }),
        ],
      ]);
      const result = await listRepositoryPullRequests(
        TOKEN,
        REPO,
        { query, labels: ["needs review", "bug"], state: "closed", limit: 5 },
        fetchImpl,
      );
      expectResult(listGitHubRepositoryPullRequestsCommand, result);
      const q = new URL(calls[0]!.url).searchParams.get("q");
      expect(q).toBe(
        `repo:acme/web is:pr is:closed label:"needs review" label:"bug"${query ? ' author:ada "login screen"' : ""}`,
      );
      expect(result.items.map((item) => item.title)).toEqual([own.title]);
      expect(result.truncated).toBe(true);
    },
  );

  test("a search reports incomplete results even when the returned count matches", async () => {
    const { fetchImpl } = fakeGitHub([
      [
        "GET /search/issues?",
        () =>
          json({
            total_count: 1,
            incomplete_results: true,
            items: [issue(1, { repository_url: "https://api.github.com/repos/acme/web" })],
          }),
      ],
    ]);
    const result = await listRepositoryIssues(TOKEN, REPO, { query: "crash", limit: 1 }, fetchImpl);
    expectResult(listGitHubRepositoryIssuesCommand, result);
    expect(result.items).toHaveLength(1);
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

  test.each(["issue", "pullRequest"] as const)(
    "a %s budgets the serialized body and newest comments together",
    async (kind) => {
      const body = "\u0001".repeat(GITHUB_REPOSITORY_LIMITS.body);
      const discussion = { body, comments: GITHUB_REPOSITORY_LIMITS.comments };
      const { fetchImpl } = fakeGitHub([
        [
          "GET /repos/acme/web/issues/7/comments?",
          () =>
            json(
              Array.from({ length: discussion.comments }, (_, index) => ({ id: index + 1, body })),
            ),
        ],
        ["GET /repos/acme/web/issues/7", () => json(issue(7, discussion))],
        ["GET /repos/acme/web/pulls/7/reviews?", () => json([])],
        ["GET /repos/acme/web/pulls/7", () => json(pull(7, { ...discussion, head: null }))],
      ]);
      const read = kind === "issue" ? getRepositoryIssue : getRepositoryPullRequest;
      const result = await read(TOKEN, REPO, 7, fetchImpl);
      const details = result[kind] as { body: string };
      const comments = result.comments as Array<{ id: number; body: string }>;
      expect(
        JSON.stringify(details.body).length + JSON.stringify(comments).length - 1,
      ).toBeLessThanOrEqual(GITHUB_REPOSITORY_LIMITS.discussionChars);
      expect(comments.at(-1)?.id).toBe(discussion.comments);
      expect(result.olderComments).toBe(discussion.comments - comments.length);
      expect(result.discussionTruncated).toBe(true);
    },
  );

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

  test("later pages contribute review decisions and failing checks from both sources", async () => {
    const reviews = "/repos/acme/web/pulls/7/reviews";
    const checks = "/repos/acme/web/commits/abc123/check-runs";
    const statuses = "/repos/acme/web/commits/abc123/status";
    const review = (state: string, day: number, login = "ada") => ({
      state,
      user: { login },
      submitted_at: `2026-11-0${day}T00:00:00Z`,
    });
    const { fetchImpl } = fakeGitHub([
      [
        `GET ${reviews}?page=2`,
        () => json([review("CHANGES_REQUESTED", 3, "Ada"), review("APPROVED", 2)]),
      ],
      [
        `GET ${reviews}?per_page=100`,
        () => json([review("APPROVED", 1)], nextPage(`${reviews}?page=2`)),
      ],
      [
        `GET ${checks}?page=2`,
        () =>
          json({
            total_count: 2,
            check_runs: [{ name: "lint", status: "completed", conclusion: "failure" }],
          }),
      ],
      [
        `GET ${checks}?per_page=100`,
        () =>
          json(
            {
              total_count: 2,
              check_runs: [{ name: "test", status: "completed", conclusion: "success" }],
            },
            nextPage(`${checks}?page=2`),
          ),
      ],
      [
        `GET ${statuses}?page=2`,
        () => json({ total_count: 2, statuses: [{ context: "deploy", state: "failure" }] }),
      ],
      [
        `GET ${statuses}?per_page=100`,
        () =>
          json(
            { total_count: 2, statuses: [{ context: "package", state: "success" }] },
            nextPage(`${statuses}?page=2`),
          ),
      ],
      ["GET /repos/acme/web/pulls/7", () => json(pull(7))],
    ]);
    const result = await getRepositoryPullRequest(TOKEN, REPO, 7, fetchImpl);
    expectResult(getGitHubRepositoryPullRequestCommand, result);
    expect(result.reviews).toEqual([
      { author: "Ada", state: "CHANGES_REQUESTED", submittedAt: "2026-11-03T00:00:00Z" },
    ]);
    expect(result.reviewsTruncated).toBe(false);
    expect(result.checksComplete).toBe(true);
    expect(
      result.checks.filter((check) => check.conclusion === "failure").map((check) => check.name),
    ).toEqual(["lint", "deploy"]);
  });

  test.each([403, 404])(
    "keeps pull request details when either optional check source returns %i",
    async (status) => {
      const { fetchImpl } = fakeGitHub([
        ["GET /repos/acme/web/pulls/7/reviews?", () => json([])],
        ["GET /repos/acme/web/pulls/7", () => json(pull(7))],
        [
          "GET /repos/acme/web/commits/abc123/check-runs?",
          () =>
            status === 403
              ? json({ message: "Denied" }, { status })
              : json({
                  check_runs: [{ name: "test", status: "completed", conclusion: "success" }],
                }),
        ],
        [
          "GET /repos/acme/web/commits/abc123/status?",
          () =>
            status === 404
              ? json({ message: "Not Found" }, { status })
              : json({ statuses: [{ context: "deploy", state: "success" }] }),
        ],
      ]);
      const result = await getRepositoryPullRequest(TOKEN, REPO, 7, fetchImpl);
      expectResult(getGitHubRepositoryPullRequestCommand, result);
      expect(result.pullRequest.number).toBe(7);
      expect(result.checks.map((check) => check.name)).toEqual([
        status === 403 ? "deploy" : "test",
      ]);
      expect(result.checksComplete).toBe(false);
      expect(result.checksAvailability).toEqual(
        status === 403
          ? { checkRuns: "unavailable", commitStatuses: "complete" }
          : { checkRuns: "complete", commitStatuses: "unavailable" },
      );
    },
  );

  test("reports both exhausted pagination and a larger upstream count", async () => {
    const paginate = (path: string, data: unknown): [string, Route] => [
      `GET ${path}?`,
      ({ url }) =>
        json(
          data,
          nextPage(`${path}?page=${Number(new URL(url).searchParams.get("page") ?? 1) + 1}`),
        ),
    ];
    const { calls, fetchImpl } = fakeGitHub([
      paginate("/repos/acme/web/pulls/7/reviews", []),
      paginate("/repos/acme/web/commits/abc123/check-runs", { check_runs: [] }),
      [
        "GET /repos/acme/web/commits/abc123/status?",
        () => json({ statuses: [], total_count: 500 }),
      ],
      ["GET /repos/acme/web/pulls/7", () => json(pull(7))],
    ]);
    const result = await getRepositoryPullRequest(TOKEN, REPO, 7, fetchImpl);
    expect(result).toMatchObject({
      reviewsTruncated: true,
      checksComplete: false,
      checksAvailability: { checkRuns: "truncated", commitStatuses: "truncated" },
    });
    expect(calls.filter(({ url }) => url.includes("/reviews?"))).toHaveLength(
      GITHUB_REPOSITORY_LIMITS.detailPages,
    );
    expect(calls.filter(({ url }) => url.includes("/check-runs?"))).toHaveLength(
      GITHUB_REPOSITORY_LIMITS.detailPages,
    );
  });

  test("timed-out jobs receive diagnostics and later annotation pages influence the ranking", async () => {
    const path = "/repos/acme/web/check-runs/11/annotations";
    const { calls, fetchImpl } = fakeGitHub([
      [
        "GET /repos/acme/web/actions/runs/5/jobs?",
        () =>
          json({
            jobs: [
              { id: 11, conclusion: "timed_out" },
              { id: 12, conclusion: "success" },
            ],
          }),
      ],
      ["GET /repos/acme/web/actions/runs/5", () => json({ id: 5 })],
      ["GET /repos/acme/web/actions/jobs/11/logs", () => new Response("runner stalled")],
      [
        `GET ${path}?`,
        ({ url }) => {
          const page = Number(new URL(url).searchParams.get("page") ?? 1);
          const annotations =
            page === 2
              ? [{ annotation_level: "failure", message: "The runner stopped responding" }]
              : Array.from({ length: 50 }, () => ({
                  annotation_level: "warning",
                  message: "A warning",
                }));
          return json(annotations, nextPage(`${path}?page=${page + 1}`));
        },
      ],
    ]);
    const result = await getWorkflowRun(TOKEN, REPO, 5, true, fetchImpl);
    expectResult(getGitHubWorkflowRunCommand, result);
    const [failed, passed] = result.jobs;
    expect(failed).toMatchObject({ logTail: "runner stalled", annotationsTruncated: true });
    expect(failed?.annotations).toHaveLength(GITHUB_REPOSITORY_LIMITS.annotations);
    expect(failed?.annotations?.[0]?.level).toBe("failure");
    expect(passed?.logTail).toBeUndefined();
    expect(calls.some(({ url }) => url.includes("/12/"))).toBe(false);
    expect(calls.filter(({ url }) => url.includes(path))).toHaveLength(
      GITHUB_REPOSITORY_LIMITS.detailPages,
    );
  });

  test.each([403, 200])(
    "distinguishes unavailable and empty annotations with HTTP %i and no log",
    async (status) => {
      const { fetchImpl } = fakeGitHub([
        [
          "GET /repos/acme/web/actions/runs/5/jobs?",
          () => json({ jobs: [{ id: 11, conclusion: "startup_failure" }] }),
        ],
        ["GET /repos/acme/web/actions/runs/5", () => json({ id: 5 })],
        ["GET /repos/acme/web/actions/jobs/11/logs", () => new Response(null, { status: 404 })],
        [
          "GET /repos/acme/web/check-runs/11/annotations?",
          () => (status === 403 ? json({ message: "Denied" }, { status }) : json([])),
        ],
      ]);
      const result = await getWorkflowRun(TOKEN, REPO, 5, true, fetchImpl);
      expectResult(getGitHubWorkflowRunCommand, result);
      const job = result.jobs[0];
      expect(job?.logTail).toBe("(log expired or not available)");
      expect(job?.annotations).toEqual(status === 403 ? undefined : []);
      expect(job?.annotationsUnavailable).toBe(status === 403 ? "permission" : undefined);
      expect(job?.annotationsTruncated).toBe(status === 403);
    },
  );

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

  test("a JSON stream is cancelled when decoded bytes cross the API limit", async () => {
    const chunk = new Uint8Array(64 * 1024).fill(32);
    let reads = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads++;
          controller.enqueue(chunk);
          if (reads === 160) controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const { fetchImpl } = fakeGitHub([
      ["GET /user", () => new Response(body, { headers: { "content-type": "application/json" } })],
    ]);
    await expect(readGitHubApi(TOKEN, { path: "/user" }, fetchImpl)).rejects.toThrow("byte limit");
    expect(reads).toBe(GITHUB_REPOSITORY_LIMITS.apiResponseBytes / chunk.byteLength + 1);
    expect(cancelled).toBe(true);
  });

  test("rejects an archive redirect and rejects a binary body before reading it", async () => {
    let read = false;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          read = true;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const { calls, fetchImpl } = fakeGitHub([
      [
        "GET /repos/acme/web/tarball",
        () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://downloads.example.invalid/web.tar.gz" },
          }),
      ],
      [
        "GET /binary",
        () => new Response(body, { headers: { "content-type": "application/octet-stream" } }),
      ],
    ]);
    await expect(
      readGitHubApi(TOKEN, { path: "/repos/acme/web/tarball" }, fetchImpl),
    ).rejects.toThrow("redirected");
    expect(calls.map(({ redirect, url }) => [redirect, new URL(url).host])).toEqual([
      ["manual", "api.github.com"],
    ]);
    await expect(readGitHubApi(TOKEN, { path: "/binary" }, fetchImpl)).rejects.toThrow("non-JSON");
    expect(read).toBe(false);
    expect(cancelled).toBe(true);
  });

  test("a successful status with interrupted JSON reports a network error, while an empty body succeeds", async () => {
    let reads = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (reads++ === 0) controller.enqueue(new TextEncoder().encode('{"value":'));
          else controller.error(new Error("connection reset"));
        },
      },
      { highWaterMark: 0 },
    );
    const { fetchImpl } = fakeGitHub([
      ["GET /user", () => new Response(body, { headers: { "content-type": "application/json" } })],
      ["GET /empty", () => new Response(null, { status: 204 })],
    ]);
    await expect(readGitHubApi(TOKEN, { path: "/user" }, fetchImpl)).rejects.toMatchObject({
      code: "network",
    });
    expect(await readGitHubApi(TOKEN, { path: "/empty" }, fetchImpl)).toEqual({
      status: 204,
      data: null,
      truncated: false,
    });
  });

  test.each([
    "repos/acme/web",
    "//evil.example/x",
    "https://api.github.com/user",
    "/repos/acme/../x",
    "/graphql",
    "/repos/acme/web issues",
    "/repos/acme/%2e%2e/x",
    "/repos/acme/.%2E/x",
  ])("refuses the path %s before sending anything", async (path) => {
    const { calls, fetchImpl } = fakeGitHub([]);
    await expect(readGitHubApi(TOKEN, { path }, fetchImpl)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  describe("a comparison of commits", () => {
    const own = [{ owner: "acme", name: "web" }];
    const compared = { status: "ahead", ahead_by: 1, behind_by: 0, commits: [], files: [] };
    const compare = async (
      path: string,
      github = fakeGitHub([["GET /repos/", () => json(compared)]]),
    ) => {
      const result = await readGitHubApi(TOKEN, { path }, github.fetchImpl, own);
      const sent = github.calls.map(({ method, url }) => [method, new URL(url).pathname]);
      return { result, sent, query: new URL(github.calls[0]!.url).search };
    };

    test.each([
      ["/repos/acme/web/compare/abc123...def456", "abc123...def456"],
      ["/repos/Acme/Web/compare/main...feature/login", "main...feature%2Flogin"],
      ["/repos/acme/web/compare/main%2E%2E%2Efeature%2Flogin", "main...feature%2Flogin"],
      ["/repos/acme/web/compare/v1.0.0...acme:main", "v1.0.0...acme%3Amain"],
    ])("reads %s", async (path, range) => {
      const { result, sent } = await compare(path);
      expect(result).toEqual({ status: 200, data: compared, truncated: false });
      expect(sent).toEqual([["GET", `/repos/acme/web/compare/${range}`]]);
    });

    test("keeps the page asked for", async () => {
      const { query } = await compare("/repos/acme/web/compare/a...b?per_page=10&page=2");
      expect(query).toBe("?per_page=10&page=2");
    });

    test.each([
      [
        "/repos/other/web/compare/a...b",
        "Only the project's own repository can be compared: acme/web",
      ],
      ["/repos/other/web/compare/a%2e%2e%2eb", "Only the project's own repository"],
      ["/repos/acme/web/compare/a..b", "/repos/owner/name/compare/base...head, with three dots"],
      ["/repos/acme/web/compare/a", "with three dots"],
      ["/repos/acme/web/compare/a...b...c", "with three dots"],
      ["/repos/acme/web/compare/a....b", "not a branch, tag or commit name"],
      ["/repos/acme/web/compare/...b", "not a branch, tag or commit name"],
      ["/repos/acme/web/compare/a.../../../x", "not a branch, tag or commit name"],
      ["/repos/acme/web/compare/a...%2e%2e/x", "with three dots"],
      ["/repos/acme/web/compare/a...b%20c", "not a branch, tag or commit name"],
      ["/repos/acme/web/compare/main...fork:main", "of one repository"],
      ["/repos/acme/web/compare/main...acme:web:main", "of one repository"],
      ["/repositories/1/compare/a...b", "REST path"],
      ["/repos/acme/web/x/../compare/a...b", "REST path"],
    ])("refuses %s and says why", async (path, reason) => {
      const github = fakeGitHub([]);
      await expect(compare(path, github)).rejects.toThrow(reason);
      expect(github.calls).toEqual([]);
    });

    test("is refused for a project with no repository on GitHub", async () => {
      const { calls, fetchImpl } = fakeGitHub([]);
      await expect(
        readGitHubApi(TOKEN, { path: "/repos/acme/web/compare/a...b" }, fetchImpl),
      ).rejects.toThrow("this project has none on GitHub");
      expect(calls).toEqual([]);
    });

    test("one too long to return whole keeps the commits and files, without patches", async () => {
      const commit = (sha: string, message: string) => ({
        sha,
        author: { login: "ada" },
        commit: { message, author: { name: "Ada", date: "2026-01-01T00:00:00Z" } },
      });
      const long = {
        ...compared,
        total_commits: 1,
        base_commit: commit("base", "Base"),
        merge_base_commit: commit("fork", "Fork"),
        commits: [commit("head", "Add login\n\nLong body")],
        files: [
          {
            filename: "a.ts",
            status: "modified",
            additions: 3,
            deletions: 1,
            // Over the 1 MiB other reads may download.
            patch: "x".repeat(2_000_000),
          },
        ],
      };
      const { result } = await compare(
        "/repos/acme/web/compare/a...b",
        fakeGitHub([["GET /repos/", () => json(long)]]),
      );
      expect(result.truncated).toBe(true);
      expect(result.data).toMatchObject({
        status: "ahead",
        ahead_by: 1,
        merge_base_commit: { sha: "fork" },
        commits: [{ sha: "head", message: "Add login", author: "ada" }],
        files: [{ filename: "a.ts", status: "modified", additions: 3, deletions: 1 }],
        left_out: expect.stringContaining("Compare fewer commits"),
      });
      expect(JSON.stringify(result)).not.toContain("xxx");
    });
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
      "mutation { placeholder }",
      "query A { x } mutation B { y }",
      "subscription { s }",
      "query {",
      "fragment F on User { login }",
      "type Viewer { login: String }",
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

  test.each([
    '# notes with " and """\rquery Q { viewer { login } }\r\n# trailing "\n',
    'query Q { search(query: "value # mutation and \\"quoted\\"") { issueCount } }',
    'query Q { search(query: """value # subscription\r\n next""") { issueCount } }',
    "query Q { viewer { ...UserFields } } fragment UserFields on User { login }",
    "{ viewer { login } }",
  ])("accepts a valid read document with GraphQL lexical boundaries (%#)", async (graphql) => {
    const { calls, fetchImpl } = fakeGitHub([["POST /graphql", () => json({ data: {} })]]);
    expect(graphQlChangesState(graphql)).toBe(false);
    await readGitHubApi(TOKEN, { graphql }, fetchImpl);
    expect(calls.map(({ body }) => body)).toEqual([{ query: graphql.trim(), variables: {} }]);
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
      "GET /repos/acme/web/issues/3",
      "POST /repos/acme/web/issues/3/assignees",
      "GET /repos/acme/web/issues/3",
    ]);
    expect(calls[0]?.body).toEqual({ state: "closed", state_reason: "completed" });
    expect(result).toMatchObject({ state: "closed", labels: ["done"], assignees: ["ada"] });
  });

  test.each([true, false])(
    "a removal 404 is idempotent only if the label is absent (attached=%s)",
    async (attached) => {
      const { calls, fetchImpl } = fakeGitHub([
        [
          "DELETE /repos/acme/web/issues/3/labels/bug",
          () => json({ message: "Not Found" }, { status: 404 }),
        ],
        [
          "GET /repos/acme/web/issues/3",
          () => json(issue(3, { labels: attached ? [{ name: "BUG" }] : [] })),
        ],
      ]);
      const result = updateRepositoryIssue(TOKEN, REPO, 3, { removeLabels: ["bug"] }, fetchImpl);
      if (attached) await expect(result).rejects.toMatchObject({ code: "not-found" });
      else expect(await result).toMatchObject({ labels: [] });
      expect(calls.map(({ method }) => method)).toEqual(["DELETE", "GET"]);
    },
  );

  test.each(["add labels", "read issue summary"])(
    "an issue write reports confirmed steps if it fails at %s",
    async (step) => {
      const { fetchImpl } = fakeGitHub([
        ["PATCH /repos/acme/web/issues/3", () => json(issue(3, { state: "closed" }))],
        [
          "POST /repos/acme/web/issues/3/labels",
          () =>
            step === "add labels"
              ? json(
                  {
                    message: "Validation Failed",
                    errors: [
                      { field: "labels", code: "invalid", message: `Unknown label ${TOKEN}` },
                    ],
                  },
                  { status: 422 },
                )
              : json([{ name: "fix" }]),
        ],
        [
          "GET /repos/acme/web/issues/3",
          () => json({ message: "GitHub unavailable" }, { status: 503 }),
        ],
      ]);
      const result = await updateRepositoryIssue(
        TOKEN,
        REPO,
        3,
        { state: "closed", addLabels: ["fix"] },
        fetchImpl,
      );
      expectResult(updateGitHubProjectIssueCommand, result);
      expect(result).toMatchObject({
        outcome: "partial",
        completed: [
          { step: "update issue fields", fields: ["state"] },
          ...(step === "read issue summary" ? [{ step: "add labels", values: ["fix"] }] : []),
        ],
        failed: { step, code: step === "add labels" ? "validation" : "github" },
      });
      if (step === "add labels")
        expect(result.failed?.message).toContain("labels invalid Unknown label [redacted]");
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    },
  );

  test("an update with nothing to change sends nothing", async () => {
    const { calls, fetchImpl } = fakeGitHub([]);
    await expect(updateRepositoryIssue(TOKEN, REPO, 3, {}, fetchImpl)).rejects.toThrow(
      "Nothing to change",
    );
    expect(calls).toEqual([]);
  });

  test("stateReason requires state before issuing any requests", async () => {
    const { calls, fetchImpl } = fakeGitHub([]);
    await expect(
      updateRepositoryIssue(
        TOKEN,
        REPO,
        3,
        { stateReason: "completed", addLabels: ["fix"] },
        fetchImpl,
      ),
    ).rejects.toThrow("stateReason requires state");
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
      { add: ["@ada", "ACME/core", "team:core"] },
      fetchImpl,
    );
    expectResult(requestGitHubProjectReviewersCommand, result);
    expect(calls[0]?.body).toEqual({ reviewers: ["ada"], team_reviewers: ["core"] });
  });

  test.each(["other/core", "team:other/core", "team:", "@", "acme/", "team: "])(
    "refuses reviewer %j before adding or removing anyone",
    async (value) => {
      const { calls, fetchImpl } = fakeGitHub([]);
      for (const args of [
        { add: [value], remove: ["ada"] },
        { remove: [value], add: ["ada"] },
      ]) {
        await expect(
          requestRepositoryReviewers(TOKEN, REPO, 8, args, fetchImpl),
        ).rejects.toMatchObject({ code: "validation" });
      }
      expect(calls).toEqual([]);
    },
  );

  test("a reviewer replacement reports a confirmed withdrawal when adding fails", async () => {
    const { calls, fetchImpl } = fakeGitHub([
      [
        "DELETE /repos/acme/web/pulls/8/requested_reviewers",
        () => new Response(null, { status: 204 }),
      ],
      [
        "POST /repos/acme/web/pulls/8/requested_reviewers",
        () => json({ message: "Denied" }, { status: 403 }),
      ],
    ]);
    const result = await requestRepositoryReviewers(
      TOKEN,
      REPO,
      8,
      { remove: ["ada", "acme/core"], add: ["bo"] },
      fetchImpl,
    );
    expectResult(requestGitHubProjectReviewersCommand, result);
    expect(result).toMatchObject({
      outcome: "partial",
      completed: [{ step: "remove review requests", values: ["ada", "acme/core"] }],
      failed: { step: "request reviews", values: ["bo"], code: "permission" },
    });
    expect(calls.map(({ method }) => method)).toEqual(["DELETE", "POST"]);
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
