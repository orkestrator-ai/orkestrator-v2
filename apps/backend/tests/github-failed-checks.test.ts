import { describe, expect, test } from "bun:test";
import type { GitHubPullRequestCheck } from "@orkestrator/protocol/github-pull-requests";
import {
  FAILED_CHECK_LIMITS,
  failedPartOfLog,
  readFailedCheckLog,
  readFailedChecks,
  rerunFailedChecks,
} from "../src/core/git/github-failed-checks";
import {
  HEAD_SHA,
  REF,
  TOKEN,
  createFakeGitHub,
  json,
  routePullRequestDetail,
} from "./github-pull-request-fixtures";

const repository = { owner: "acme", repo: "repo" };
const at = (line: string) => `2026-12-22T10:00:00.1234567Z ${line}`;

function log(...lines: string[]): string {
  return lines.map(at).join("\r\n");
}

function check(overrides: Partial<GitHubPullRequestCheck> = {}): GitHubPullRequestCheck {
  return {
    name: "unit",
    context: "GitHub Actions",
    conclusion: "failure",
    detailsUrl: "https://github.com/acme/repo/actions/runs/50/job/11",
    ...overrides,
  };
}

function routeJob(
  fake: ReturnType<typeof createFakeGitHub>,
  jobId: number,
  text: string | null,
  overrides: Record<string, unknown> = {},
) {
  fake.on("GET", `/repos/acme/repo/actions/jobs/${jobId}`, {
    id: jobId,
    name: `unit (${jobId})`,
    workflow_name: "CI",
    status: "completed",
    conclusion: "failure",
    html_url: `https://github.com/acme/repo/actions/runs/50/job/${jobId}`,
    steps: [
      { name: "Checkout", conclusion: "success" },
      { name: "Run tests", conclusion: "failure" },
    ],
    ...overrides,
  });
  fake.on("GET", `/repos/acme/repo/check-runs/${jobId}/annotations`, [
    { annotation_level: "failure", message: "expected 1", path: "a.test.ts", start_line: 4 },
  ]);
  fake.on(
    "GET",
    `/repos/acme/repo/actions/jobs/${jobId}/logs`,
    text === null
      ? () => json({ message: "Gone" }, { status: 410 })
      : () =>
          new Response(null, {
            status: 302,
            headers: { location: `https://logs.example/${jobId}` },
          }),
  );
  fake.on("GET", `/${jobId}`, () => new Response(text ?? ""));
}

describe("the failed part of a log", () => {
  test("keeps the failed step up to its error and drops what passed and the clean-up", () => {
    const part = failedPartOfLog(
      log(
        "##[group]Run actions/checkout@v6",
        "checked out",
        "##[endgroup]",
        "##[group]Run bun test",
        "bun test",
        "##[endgroup]",
        "\u001b[31mexpected 1, got 2\u001b[0m",
        "##[error]Process completed with exit code 1.",
        "Post job cleanup.",
      ),
    );
    expect(part.text).toBe(
      "Run bun test\nbun test\nexpected 1, got 2\nError: Process completed with exit code 1.",
    );
    expect(part.truncated).toBe(true);
  });

  test("keeps every step that failed, not only the last", () => {
    const { text } = failedPartOfLog(
      log(
        "##[group]Run bun test",
        "the real failure",
        "##[error]Process completed with exit code 1.",
        "##[group]Run echo fine",
        "fine",
        "##[group]Run upload",
        "##[error]No files were found",
      ),
    );
    expect(text).toContain("the real failure");
    expect(text).toContain("Error: No files were found");
    expect(text).not.toContain("fine");
  });

  test("a log without an error marker gives its end, on whole lines", () => {
    const { text, truncated } = failedPartOfLog(log("first line", "second line", "third"), 14);
    expect(text).toBe("third");
    expect(truncated).toBe(true);
  });

  test("never exceeds its limit", () => {
    const step = ["##[group]Run x", "y".repeat(9_000), "##[error]bad"];
    const { text } = failedPartOfLog(log(...step, ...step, ...step, ...step, ...step), 4_000);
    expect(text.length).toBeLessThanOrEqual(4_000);
  });
});

describe("readFailedCheckLog", () => {
  test("reads the job, its failed steps, annotations and log", async () => {
    const fake = createFakeGitHub();
    routeJob(fake, 11, log("##[group]Run bun test", "boom", "##[error]exit 1"));
    expect(await readFailedCheckLog(TOKEN, repository, 11, fake.options)).toEqual({
      jobId: 11,
      jobName: "unit (11)",
      workflowName: "CI",
      htmlUrl: "https://github.com/acme/repo/actions/runs/50/job/11",
      failedSteps: ["Run tests"],
      annotations: [{ level: "failure", message: "expected 1", path: "a.test.ts", line: 4 }],
      log: "Run bun test\nboom\nError: exit 1",
      truncated: true,
    });
    // The download host never sees the credential.
    const download = fake.requests.find((request) => request.url.host === "logs.example");
    expect(download?.headers.get("authorization")).toBeNull();
  });

  test("says why a log is unavailable and still links to it", async () => {
    const fake = createFakeGitHub();
    routeJob(fake, 11, null);
    const expired = await readFailedCheckLog(TOKEN, repository, 11, fake.options);
    expect(expired).toMatchObject({
      jobName: "unit (11)",
      htmlUrl: "https://github.com/acme/repo/actions/runs/50/job/11",
      unavailableReason: "The log has expired or isn't available on GitHub.",
    });
    expect(expired.log).toBeUndefined();

    routeJob(fake, 11, null, { status: "in_progress" });
    expect(
      (await readFailedCheckLog(TOKEN, repository, 11, fake.options)).unavailableReason,
    ).toContain("still running");
  });

  test("an unreachable GitHub is a reason, not a failure, and never echoes the token", async () => {
    const fetchImpl = Object.assign(
      async () => {
        throw new Error(`socket ${TOKEN}`);
      },
      { preconnect: fetch.preconnect },
    ) as typeof fetch;
    const result = await readFailedCheckLog(TOKEN, repository, 11, { fetchImpl });
    expect(result.unavailableReason).toBe("GitHub could not be reached for this log.");
    expect(result.htmlUrl).toBe("https://github.com/acme/repo/runs/11");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
});

describe("readFailedChecks", () => {
  test("reports only failing checks; another CI system keeps its summary and link", async () => {
    const fake = createFakeGitHub();
    routeJob(fake, 11, log("##[error]boom"));
    const external = check({
      name: "deploy",
      context: "Vercel",
      detailsUrl: "https://vercel.example/d/1",
      summary: "Build failed",
    });
    const noJob = check({
      name: "gone",
      detailsUrl: "https://github.com/acme/repo/actions/runs/51",
    });
    const reports = await readFailedChecks(
      TOKEN,
      repository,
      [check({ name: "ok", conclusion: "success" }), check(), external, noJob],
      fake.options,
    );
    expect(reports.map((report) => report.check.name)).toEqual(["unit", "deploy", "gone"]);
    expect(reports[0]?.log?.log).toBe("Error: boom");
    expect(reports[1]).toEqual({ check: external, actions: null, log: null });
    expect(reports[2]?.log).toMatchObject({
      htmlUrl: noJob.detailsUrl,
      unavailableReason: "GitHub did not say which job this check ran in.",
    });
  });

  test("one unreadable log keeps the others, and later logs past the limit keep their link", async () => {
    const fake = createFakeGitHub();
    const checks = Array.from({ length: FAILED_CHECK_LIMITS.logs + 1 }, (_, index) => {
      const jobId = 100 + index;
      routeJob(fake, jobId, index === 1 ? null : log("##[error]boom"));
      return check({ detailsUrl: `https://github.com/acme/repo/actions/runs/50/job/${jobId}` });
    });
    const reports = await readFailedChecks(TOKEN, repository, checks, fake.options);
    expect(reports[0]?.log?.log).toBe("Error: boom");
    expect(reports[1]?.log?.log).toBeUndefined();
    expect(reports[2]?.log?.log).toBe("Error: boom");
    expect(reports.at(-1)?.log?.unavailableReason).toContain("Only the first");
    expect(fake.requestsTo("GET", "/repos/acme/repo/actions/jobs/120/logs")).toHaveLength(0);
  });
});

describe("rerunFailedChecks", () => {
  function setup(runs: Record<number, string>, links: string[]) {
    const fake = createFakeGitHub();
    routePullRequestDetail(fake);
    fake.on("GET", `/repos/acme/repo/commits/${HEAD_SHA}/check-runs`, {
      check_runs: links.map((details_url, id) => ({
        id: id + 1,
        name: `check ${id}`,
        status: "completed",
        conclusion: "failure",
        details_url,
        app: { name: "GitHub Actions" },
      })),
    });
    for (const [id, head_sha] of Object.entries(runs)) {
      fake.on("GET", `/repos/acme/repo/actions/runs/${id}`, { id: Number(id), head_sha });
      fake.on("POST", `/repos/acme/repo/actions/runs/${id}/rerun-failed-jobs`, () =>
        json({}, { status: 201 }),
      );
    }
    return fake;
  }
  const link = (run: number, job: number) =>
    `https://github.com/acme/repo/actions/runs/${run}/job/${job}`;
  const posts = (fake: ReturnType<typeof createFakeGitHub>) =>
    fake.requests
      .filter((request) => request.method === "POST" && request.url.pathname !== "/graphql")
      .map((request) => request.url.pathname);

  test("re-runs only the failed jobs, once per workflow run", async () => {
    const fake = setup({ 50: HEAD_SHA }, [
      link(50, 1),
      link(50, 2),
      "https://vercel.example/d/1",
      "https://github.com/acme/other/actions/runs/60/job/3",
    ]);
    expect(await rerunFailedChecks(TOKEN, REF, fake.options)).toEqual({
      runIds: [50],
      failures: [],
    });
    expect(posts(fake)).toEqual(["/repos/acme/repo/actions/runs/50/rerun-failed-jobs"]);
  });

  test("never re-runs a workflow of another commit", async () => {
    const fake = setup({ 50: "b".repeat(40) }, [link(50, 1)]);
    await expect(rerunFailedChecks(TOKEN, REF, fake.options)).rejects.toThrow(
      "not for the pull request's latest commit",
    );
    expect(posts(fake)).toEqual([]);
  });

  test("reports a refused run beside an accepted one", async () => {
    const fake = setup({ 50: HEAD_SHA, 51: HEAD_SHA }, [link(50, 1), link(51, 2)]);
    fake.on("POST", "/repos/acme/repo/actions/runs/51/rerun-failed-jobs", () =>
      json({ message: "This workflow is already running" }, { status: 403 }),
    );
    const result = await rerunFailedChecks(TOKEN, REF, fake.options);
    expect(result.runIds).toEqual([50]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.runId).toBe(51);
  });

  test("refuses when only other CI systems failed", async () => {
    const fake = setup({}, ["https://vercel.example/d/1"]);
    await expect(rerunFailedChecks(TOKEN, REF, fake.options)).rejects.toThrow(
      "No GitHub Actions jobs are failing",
    );
  });
});
