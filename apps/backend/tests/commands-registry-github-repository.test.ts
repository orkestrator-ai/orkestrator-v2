import { afterEach, describe, expect, mock, test } from "bun:test";

import { createCommandFixtures } from "./command-fixtures";

const { createCommandRegistry, createContext, createEnvironment } = await createCommandFixtures();

/**
 * The repository commands behind a coordinator's GitHub tools
 * (`registry-github-repository.ts`): reads may name any repository, writes
 * reach only the project's own.
 */
describe("GitHub repository commands", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function setup(gitUrl = "https://github.com/acme/repo.git") {
    const { context } = createContext(createEnvironment(), {
      project: {
        id: "project-1",
        name: "repo",
        gitUrl,
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 0,
      },
    });
    Object.assign(context.storage, {
      loadConfig: mock(async () => ({
        version: "1.0.0",
        global: { useHostGitHubCredentials: false, githubToken: "github_secret_token" },
        repositories: {},
      })),
    });
    const requests: Array<{ method: string; path: string; search?: string }> = [];
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      requests.push({ method, path: url.pathname, ...(url.search ? { search: url.search } : {}) });
      if (url.pathname.endsWith("/comments") && method === "POST") {
        return Response.json(
          { id: 1, html_url: `https://github.com${url.pathname}` },
          { status: 201 },
        );
      }
      if (url.pathname === "/search/issues") return Response.json({ total_count: 0, items: [] });
      if (url.pathname.includes("/issues") && method === "GET") return Response.json([]);
      if (url.pathname.endsWith("/assignees") && method === "POST") {
        return Response.json(
          {
            message: "Validation Failed",
            errors: [
              { field: "assignees", code: "invalid", message: "Unknown user github_secret_token" },
            ],
          },
          { status: 422 },
        );
      }
      // The token never appears in what the caller is told.
      return Response.json({ message: "Bad credentials github_secret_token" }, { status: 401 });
    }) as unknown as typeof fetch;
    return { context, commands: createCommandRegistry(), requests };
  }

  test("a read names the project's repository by default, or the one asked for", async () => {
    const { context, commands, requests } = setup();
    await commands.get("list_github_repository_issues")?.({ projectId: "project-1" }, context);
    await commands.get("list_github_repository_issues")?.(
      { projectId: "project-1", repository: "other/thing" },
      context,
    );
    expect(requests.map((request) => request.path)).toEqual([
      "/repos/acme/repo/issues",
      "/repos/other/thing/issues",
    ]);
  });

  test("a read of another repository works for a project without a GitHub remote", async () => {
    const { context, commands, requests } = setup("git@example.invalid:secret/repo.git");
    await commands.get("list_github_repository_issues")?.(
      { projectId: "project-1", repository: "other/thing" },
      context,
    );
    expect(requests.map((request) => request.path)).toEqual(["/repos/other/thing/issues"]);
    await expect(
      commands.get("list_github_repository_issues")?.({ projectId: "project-1" }, context),
    ).rejects.toThrow("Could not resolve the GitHub repository");
  });

  test("a write goes to the project's repository whatever else the arguments carry", async () => {
    const { context, commands, requests } = setup();
    await commands.get("add_github_project_comment")?.(
      {
        projectId: "project-1",
        number: 3,
        body: "Done",
        // Not part of the command; a decoder drops it and the handler never reads it.
        repository: "someone/else",
        owner: "someone",
        repo: "else",
      },
      context,
    );
    expect(requests).toEqual([{ method: "POST", path: "/repos/acme/repo/issues/3/comments" }]);
  });

  test("a write for a project without a GitHub remote is refused before anything is sent", async () => {
    const { context, commands, requests } = setup("git@example.invalid:secret/repo.git");
    await expect(
      commands.get("add_github_project_comment")?.(
        { projectId: "project-1", number: 3, body: "Done" },
        context,
      ),
    ).rejects.toThrow("Could not resolve the GitHub repository");
    expect(requests).toEqual([]);
  });

  test("an unknown project is refused for reads and writes", async () => {
    const { context, commands, requests } = setup();
    for (const [command, args] of [
      ["list_github_repository_issues", { projectId: "missing", repository: "a/b" }],
      ["read_github_api", { projectId: "missing", path: "/user" }],
      ["add_github_project_comment", { projectId: "missing", number: 1, body: "x" }],
    ] as const) {
      await expect(commands.get(command)?.(args, context)).rejects.toThrow("Project not found");
    }
    expect(requests).toEqual([]);
  });

  test("commits are compared in the project's own repository only", async () => {
    const compareIn = (world: ReturnType<typeof setup>, repository: string) =>
      Promise.resolve(
        world.commands.get("read_github_api")?.(
          { projectId: "project-1", path: `/repos/${repository}/compare/main...feature` },
          world.context,
        ),
      );
    const world = setup();
    // The fake answers 401: what matters is that the request was sent.
    await expect(compareIn(world, "acme/repo")).rejects.toThrow();
    const sent = [{ method: "GET", path: "/repos/acme/repo/compare/main...feature" }];
    expect(world.requests).toEqual(sent);
    await expect(compareIn(world, "other/thing")).rejects.toThrow(
      "own repository can be compared: acme/repo",
    );
    expect(world.requests).toEqual(sent);

    const remoteless = setup("git@example.invalid:secret/repo.git");
    await expect(compareIn(remoteless, "acme/repo")).rejects.toThrow("has none on GitHub");
    expect(remoteless.requests).toEqual([]);
  });

  test("a GitHub failure never echoes the token", async () => {
    const { context, commands } = setup();
    const failure = await Promise.resolve(
      commands.get("read_github_api")?.({ projectId: "project-1", path: "/user" }, context),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).not.toContain("github_secret_token");
  });

  test.each([undefined, "author:ada"])(
    "a pull request list decodes labels and sends them to GitHub search (%s)",
    async (query) => {
      const { context, commands, requests } = setup();
      await commands.get("list_github_repository_pull_requests")?.(
        { projectId: "project-1", labels: ["needs review"], ...(query ? { query } : {}) },
        context,
      );
      expect(requests[0]?.path).toBe("/search/issues");
      expect(new URLSearchParams(requests[0]?.search).get("q")).toBe(
        `repo:acme/repo is:pr is:open label:"needs review"${query ? ` ${query}` : ""}`,
      );
    },
  );

  test("a GitHub validation failure includes bounded field details with credentials removed", async () => {
    const { context, commands } = setup();
    const failure = await Promise.resolve(
      commands.get("update_github_project_issue")?.(
        { projectId: "project-1", number: 3, addAssignees: ["ada"] },
        context,
      ),
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("assignees invalid Unknown user [redacted]");
    expect((failure as Error).message).not.toContain("github_secret_token");
  });
});
