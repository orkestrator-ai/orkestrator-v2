import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { refreshMonitoredPullRequest } from "../src/core/commands/registry-github-pull-requests";
import { resetGitHubPullRequestCache } from "../src/core/git/github-pull-requests";
import { createCommandFixtures } from "./command-fixtures";
import {
  BASE,
  HEAD_SHA,
  TOKEN,
  apiPull,
  createFakeGitHub,
  json,
  routePullRequestDetail,
} from "./github-pull-request-fixtures";

const { createCommandRegistry, createContext, createEnvironment } = await createCommandFixtures();

const project = {
  id: "project-1",
  name: "repo",
  gitUrl: "https://github.com/acme/repo.git",
  localPath: null,
  addedAt: new Date(0).toISOString(),
  order: 0,
};

const originalFetch = globalThis.fetch;

function setup(
  globalConfig: Record<string, unknown> = { useHostGitHubCredentials: false, githubToken: TOKEN },
) {
  const { context } = createContext(createEnvironment(), { project, globalConfig });
  const fake = createFakeGitHub();
  globalThis.fetch = fake.fetchImpl;
  const commands = createCommandRegistry();
  const run = (name: string, args: Record<string, unknown>) => {
    const handler = commands.get(name);
    if (!handler) throw new Error(`Command not registered: ${name}`);
    return Promise.resolve(handler(args, context));
  };
  return { context, fake, run };
}

const ref = { owner: "acme", repo: "repo", number: 7 };

describe("GitHub pull request commands", () => {
  beforeEach(() => resetGitHubPullRequestCache());
  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetGitHubPullRequestCache();
  });

  test("registers every viewer command", () => {
    const commands = createCommandRegistry();
    for (const name of [
      "list_github_pull_requests",
      "get_github_pull_request",
      "get_github_pull_request_timeline",
      "get_github_pull_request_files",
      "get_github_pull_request_file_patch",
      "merge_github_pull_request",
      "update_github_pull_request_state",
      "change_github_pull_request_base",
      "list_github_repository_branches",
      "add_github_pull_request_comment",
      "update_github_pull_request_comment",
      "submit_github_pull_request_review",
      "add_github_pull_request_review_comment",
      "reply_github_pull_request_review_thread",
      "set_github_pull_request_thread_resolved",
      "set_github_pull_request_file_viewed",
      "set_github_pull_request_reviewers",
      "set_github_pull_request_labels",
      "change_github_pull_request_label",
      "list_github_repository_assignable_users",
      "list_github_repository_labels",
      "get_github_failed_check_log",
      "rerun_github_pull_request_failed_checks",
      "fix_github_pull_request_checks",
    ]) {
      expect(commands.has(name)).toBe(true);
    }
  });

  test("pages through the base repository's branches and returns just the names", async () => {
    const { fake, run } = setup();
    fake.on("GET", "/repos/acme/repo/branches", ({ url }) =>
      url.searchParams.get("page") === "1"
        ? json([{ name: "main", commit: { sha: HEAD_SHA } }], {
            headers: {
              link: '<https://api.github.com/repos/acme/repo/branches?page=2>; rel="next"',
            },
          })
        : json([{ name: "release/2" }]),
    );
    expect(
      await run("list_github_repository_branches", { owner: ref.owner, repo: ref.repo }),
    ).toEqual({ branches: ["main", "release/2"], truncated: false });
    expect(fake.requests).toHaveLength(2);
  });

  test("stops at 300 branch suggestions and flags the list truncated only when more remain", async () => {
    const page = (number: number) =>
      Array.from({ length: 100 }, (_, index) => ({ name: `b${number}-${index}` }));
    const next = (number: number) => ({
      headers: {
        link: `<https://api.github.com/repos/acme/repo/branches?per_page=100&page=${number}>; rel="next"`,
      },
    });
    for (const lastHasNext of [true, false]) {
      const { fake, run } = setup();
      fake.on("GET", "/repos/acme/repo/branches", ({ url }) => {
        const number = Number(url.searchParams.get("page"));
        if (number > 3) throw new Error("read past the cap");
        return number < 3 || lastHasNext ? json(page(number), next(number + 1)) : json(page(3));
      });
      const result = (await run("list_github_repository_branches", {
        owner: ref.owner,
        repo: ref.repo,
      })) as { branches: string[]; truncated: boolean };
      expect(result.branches).toHaveLength(300);
      expect(result.branches.at(-1)).toBe("b3-99");
      expect(result.truncated).toBe(lastHasNext);
      expect(fake.requests).toHaveLength(3);
    }
  });

  const changeBase = { ...ref, expectedBaseRef: "main", baseRef: "release/2" };

  test("changes only the base of an open draft, including a same-named fork branch", async () => {
    const { fake, run } = setup();
    const path = "/repos/acme/repo/pulls/7";
    const pull = apiPull({
      draft: true,
      head: { ref: "release/2", repo: { full_name: "fork/repo" } },
    });
    fake.on("GET", path, pull);
    fake.on("PATCH", path, { ...pull, base: { ...pull.base, ref: "release/2" } });
    expect(await run("change_github_pull_request_base", changeBase)).toEqual({
      baseRef: "release/2",
    });
    expect(fake.requests.map(({ method }) => method)).toEqual(["GET", "PATCH"]);
    expect(fake.requests[1]?.body).toEqual({ base: "release/2" });
    expect(fake.requests[1]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  test("refuses invalid, unchanged, same-repo source, stale and closed targets before writing", async () => {
    const { fake, run } = setup();
    for (const baseRef of ["", "main", "other:branch", "a..b", "bad name", "a//b", "branch.lock"]) {
      await expect(
        run("change_github_pull_request_base", { ...changeBase, baseRef }),
      ).rejects.toThrow();
    }
    expect(fake.requests).toHaveLength(0);
    for (const overrides of [
      { state: "closed" },
      { merged: true },
      { base: { ref: "changed" } },
      { head: { ref: "release/2", repo: { full_name: "acme/repo" } } },
    ]) {
      fake.on("GET", "/repos/acme/repo/pulls/7", apiPull(overrides));
      await expect(run("change_github_pull_request_base", changeBase)).rejects.toThrow();
    }
    expect(fake.requests.map(({ method }) => method)).toEqual(["GET", "GET", "GET", "GET"]);
  });

  test("a base moved between the check and the write is overwritten (no GitHub precondition)", async () => {
    // GitHub's PATCH has no expected-base parameter. The check runs on an
    // uncached read immediately before the write, so only an edit landing in
    // that window is lost; the documented outcome is last writer wins.
    const { fake, run } = setup();
    const path = "/repos/acme/repo/pulls/7";
    let current = "main";
    fake.on("GET", path, () => {
      const read = json(apiPull({ base: { ref: current } }));
      // Another client retargets after our read and before our PATCH.
      current = "develop";
      return read;
    });
    fake.on("PATCH", path, ({ body }) => {
      expect(current).toBe("develop");
      current = String(body?.base);
      return json(apiPull({ base: { ref: current } }));
    });
    expect(await run("change_github_pull_request_base", changeBase)).toEqual({
      baseRef: "release/2",
    });
    expect(fake.requests.map(({ method }) => method)).toEqual(["GET", "PATCH"]);
  });

  test("requires GitHub to confirm the requested base and sanitizes a refusal", async () => {
    const { fake, run } = setup();
    const path = "/repos/acme/repo/pulls/7";
    fake.on("GET", path, apiPull());
    fake.on("PATCH", path, apiPull());
    await expect(run("change_github_pull_request_base", changeBase)).rejects.toThrow(
      "did not confirm",
    );
    fake.on("PATCH", path, () => json({ message: `Denied ${TOKEN}` }, { status: 403 }));
    await expect(run("change_github_pull_request_base", changeBase)).rejects.not.toThrow(TOKEN);
  });

  test("loads a pull request with the Settings credential", async () => {
    const { fake, run } = setup();
    routePullRequestDetail(fake);
    const detail = await run("get_github_pull_request", ref);
    expect(detail).toMatchObject({ ref, title: "Add widgets" });
    expect(fake.requests[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  test("answers unchanged for a current fingerprint and today's record without one (plan item 2005)", async () => {
    const { fake, run } = setup();
    routePullRequestDetail(fake);
    const bare = (await run("get_github_pull_request", ref)) as Record<string, unknown>;
    expect(bare).toMatchObject({ ref, title: "Add widgets" });
    expect(bare).not.toHaveProperty("unchanged");
    expect(bare).not.toHaveProperty("fingerprint");

    const first = (await run("get_github_pull_request", { ...ref, knownFingerprint: "" })) as {
      unchanged: boolean;
      fingerprint: string;
      value?: unknown;
    };
    expect(first.unchanged).toBe(false);
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(first.value).toEqual(bare);

    const again = await run("get_github_pull_request", {
      ...ref,
      knownFingerprint: first.fingerprint,
    });
    expect(again).toEqual({ unchanged: true, fingerprint: first.fingerprint });

    const stale = (await run("get_github_pull_request", { ...ref, knownFingerprint: "old" })) as {
      unchanged: boolean;
      value?: unknown;
    };
    expect(stale.unchanged).toBe(false);
    expect(stale.value).toEqual(bare);
  });

  test("drops unknown argument keys (pull-requests definitions, plan item 7006)", async () => {
    const { fake, run } = setup();
    routePullRequestDetail(fake);
    const detail = await run("get_github_pull_request", { ...ref, extra: true });
    expect(detail).toMatchObject({ ref, title: "Add widgets" });
  });

  test("rejects invalid refs and values before contacting GitHub", async () => {
    const { fake, run } = setup();
    for (const bad of [
      { owner: "..", repo: "repo", number: 7 },
      { owner: "acme", repo: "re/po", number: 7 },
      { owner: "acme", repo: "repo", number: 0 },
      { owner: "acme", repo: "repo", number: "7" },
      { owner: "acme", repo: "repo" },
    ]) {
      await expect(run("get_github_pull_request", bad)).rejects.toThrow(
        "identify a GitHub pull request",
      );
    }
    await expect(
      run("merge_github_pull_request", { ...ref, method: "octopus", deleteBranch: false }),
    ).rejects.toThrow("Expected method to be one of");
    await expect(run("merge_github_pull_request", { ...ref, method: "merge" })).rejects.toThrow(
      "Expected deleteBranch to be a boolean",
    );
    await expect(
      run("submit_github_pull_request_review", {
        ...ref,
        event: "COMMENT",
        body: "x",
        comments: [{ path: "a", line: 1, side: "RIGHT", body: "x", position: 3 }],
      }),
    ).rejects.toThrow("Unexpected comments[0] field: position");
    await expect(
      run("list_github_pull_requests", { projectId: "project-1", filter: "all" }),
    ).rejects.toThrow("Expected filter to be one of");
    await expect(
      run("list_github_pull_requests", {
        projectId: "project-1",
        filter: "open",
        query: "x".repeat(300),
      }),
    ).rejects.toThrow("at most 256");
    expect(fake.requests).toEqual([]);
  });

  test.each([
    [undefined, "1"],
    [205, "3"],
  ] as const)("loads a file patch through the registry with index %s", async (index, page) => {
    const { fake, run } = setup();
    fake.on("GET", "/repos/acme/repo/pulls/7", apiPull());
    fake.on("GET", "/repos/acme/repo/pulls/7/files", [
      { filename: "a.ts", status: "added", patch: "@@ -0,0 +1 @@\n+new" },
    ]);
    const result = await run("get_github_pull_request_file_patch", {
      ...ref,
      path: "a.ts",
      headSha: HEAD_SHA,
      comparisonBase: BASE,
      ...(index === undefined ? {} : { index }),
    });
    expect(result).toMatchObject({ outcome: "loaded", comparisonBase: BASE });
    expect(
      fake
        .requestsTo("GET", "/repos/acme/repo/pulls/7/files")
        .map(({ url }) => url.searchParams.get("page")),
    ).toEqual([page]);
  });

  test("rejects malformed file-patch arguments before contacting GitHub", async () => {
    const { fake, run } = setup();
    const input = { ...ref, path: "a.ts", headSha: HEAD_SHA, comparisonBase: BASE };
    for (const [field, value] of [
      ["path", 4],
      ["headSha", false],
      ["comparisonBase", undefined],
      ["comparisonBase", { ref: "main", sha: 4 }],
      ["index", "205"],
    ] as const) {
      await expect(
        run("get_github_pull_request_file_patch", { ...input, [field]: value }),
      ).rejects.toThrow(field);
    }
    expect(fake.requests).toHaveLength(0);
  });

  test("explains a missing credential", async () => {
    const { fake, run } = setup({ useHostGitHubCredentials: false });
    await expect(run("get_github_pull_request", ref)).rejects.toThrow(
      "Add a GitHub personal access token in Settings",
    );
    expect(fake.requests).toEqual([]);
  });

  test("never echoes the token in errors", async () => {
    const { fake, run } = setup();
    routePullRequestDetail(fake);
    fake.on("GET", "/repos/acme/repo/pulls/7", () =>
      json({ message: `bad ${TOKEN}` }, { status: 401 }),
    );
    const error = await run("get_github_pull_request", ref).catch((caught: unknown) => caught);
    expect(String(error)).toContain("GitHub authentication failed");
    expect(String(error)).not.toContain(TOKEN);
  });

  test("lists the project's pull requests through one GraphQL search", async () => {
    const { fake, run } = setup();
    fake.onGraphql("PullRequestList", (request) => {
      expect((request.body?.variables as Record<string, unknown> | undefined)?.query).toBe(
        "repo:acme/repo is:pr is:closed fix sort:updated-desc",
      );
      return json({
        data: {
          viewer: { login: "viewer" },
          repository: { nameWithOwner: "acme/repo", url: "https://github.com/acme/repo" },
          search: { issueCount: 0, nodes: [] },
        },
      });
    });
    const result = await run("list_github_pull_requests", {
      projectId: "project-1",
      filter: "closed",
      query: " fix ",
    });
    expect(result).toMatchObject({ filter: "closed", pullRequests: [], hasMore: false });
    expect(result).not.toHaveProperty("fingerprint");

    const read = (await run("list_github_pull_requests", {
      projectId: "project-1",
      filter: "closed",
      query: " fix ",
      knownFingerprint: "",
    })) as { unchanged: boolean; fingerprint: string; value?: unknown };
    expect(read).toEqual({ unchanged: false, fingerprint: read.fingerprint, value: result });
    expect(
      await run("list_github_pull_requests", {
        projectId: "project-1",
        filter: "closed",
        query: " fix ",
        knownFingerprint: read.fingerprint,
      }),
    ).toEqual({ unchanged: true, fingerprint: read.fingerprint });
  });

  test("merges through the REST API", async () => {
    const { fake, run } = setup();
    fake.on("PUT", "/repos/acme/repo/pulls/7/merge", { merged: true });
    const result = await run("merge_github_pull_request", {
      ...ref,
      method: "squash",
      deleteBranch: false,
    });
    expect(result).toMatchObject({ merged: true });
  });
  for (const verified of [true, false]) {
    test(`viewer merge checks stored repository and branch ownership (${verified})`, async () => {
      const { context, fake, run } = setup();
      const branch = "hotfix-deadbeefcafe";
      // The stored environment must also own the branch namespace.
      context.storage.loadEnvironments = mock(async () => [
        createEnvironment({
          id: "deadbeef-cafe-4000-8000-000000000000",
          branch,
          prUrl: verified
            ? "https://github.com/acme/repo/pull/7"
            : "https://github.com/other/repo/pull/7",
        }),
      ]);
      fake.on(
        "GET",
        "/repos/acme/repo/pulls/7",
        apiPull({ head: { ref: branch, repo: { full_name: "acme/repo" } } }),
      );
      fake.on("PUT", "/repos/acme/repo/pulls/7/merge", { merged: true });
      fake.on(
        "DELETE",
        `/repos/acme/repo/git/refs/heads/${branch}`,
        () => new Response(null, { status: 204 }),
      );
      expect(
        await run("merge_github_pull_request", { ...ref, method: "merge", deleteBranch: true }),
      ).toMatchObject({ merged: true, branchDeleted: verified });
      expect(fake.requests.some((request) => request.method === "DELETE")).toBe(verified);
    });
  }
});

describe("refreshMonitoredPullRequest", () => {
  test("refreshes only environments whose PR URL is this pull request", async () => {
    const refresh = mock(async () => undefined);
    const context = {
      storage: {
        loadEnvironments: async () => [
          { id: "match", prUrl: "https://github.com/ACME/repo/pull/7" },
          { id: "other-number", prUrl: "https://github.com/acme/repo/pull/8" },
          { id: "other-repo", prUrl: "https://github.com/acme/other/pull/7" },
          { id: "none", prUrl: null },
        ],
      },
    };
    await refreshMonitoredPullRequest(ref, context as never, refresh as never);
    expect(refresh.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["match"]);
  });

  test("swallows failures so a merge never fails on monitor refresh", async () => {
    const context = {
      storage: {
        loadEnvironments: async () => {
          throw new Error("storage offline");
        },
      },
    };
    await expect(refreshMonitoredPullRequest(ref, context as never)).resolves.toBeUndefined();
  });
});

test("label toggle commands validate input and send only incremental intent", async () => {
  const { fake, run } = setup();
  fake.on("POST", "/repos/acme/repo/issues/7/labels", [{ name: "bug", color: "ff0000" }]);
  await run("change_github_pull_request_label", { ...ref, name: "bug", present: true });
  expect(fake.requests[0]?.body).toEqual({ labels: ["bug"] });
  await expect(
    run("change_github_pull_request_label", { ...ref, name: "bug", present: "yes" }),
  ).rejects.toThrow("boolean");
});
