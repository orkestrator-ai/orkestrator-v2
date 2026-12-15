import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  getLinearIssue,
  listLinearIssueComments,
  listLinearIssues,
  postLinearCompletionComment,
  postLinearIssueComment,
  sanitizeLinearError,
  verifyLinearConnection,
} from "../src/core/linear/client";

const originalFetch = globalThis.fetch;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Linear backend API", () => {
  test("redacts Linear tokens, bearer tokens, and exact submitted secrets from errors", () => {
    const message = sanitizeLinearError(
      new Error("Linear rejected lin_api_secret and Bearer token-value plus custom-secret"),
      "custom-secret",
    );

    expect(message).not.toContain("lin_api_secret");
    expect(message).not.toContain("token-value");
    expect(message).not.toContain("custom-secret");
    expect(message).toContain("[redacted]");
  });

  test("verifies the connection from the viewer response", async () => {
    const fetchMock = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({ Authorization: "lin_api_secret" });
      return jsonResponse({
        data: {
          viewer: { id: "viewer-1", name: "Ada", email: "ada@example.com" },
        },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(verifyLinearConnection("lin_api_secret")).resolves.toEqual({
      id: "viewer-1",
      name: "Ada",
      email: "ada@example.com",
    });
  });

  test("reports non-JSON Linear responses without exposing request secrets", async () => {
    globalThis.fetch = mock(
      async () => new Response("not-json lin_api_secret", { status: 502 }),
    ) as unknown as typeof fetch;

    await expect(verifyLinearConnection("lin_api_secret")).rejects.toThrow(
      "Linear returned HTTP 502",
    );
  });

  test("loads every Linear issue page until Linear reports completion", async () => {
    const pageCount = 26;
    const fetchMock = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as {
        query: string;
        variables: { after: string | null };
      };
      expect(request.query).toContain("sort: [{ manual: { order: Ascending } }]");
      expect(request.query).toContain("sortOrder");
      expect(request.query).toContain("priority");
      expect(request.query).toContain("prioritySortOrder");
      expect(request.query).toContain("state { id name type position }");
      const pageIndex = request.variables.after
        ? Number(request.variables.after.replace("cursor-", ""))
        : 0;
      const nextPage = pageIndex + 1;

      return jsonResponse({
        data: {
          issues: {
            nodes: [
              {
                id: `issue-${pageIndex}`,
                identifier: `ENG-${pageIndex}`,
                title: `Issue ${pageIndex}`,
                sortOrder: pageCount - pageIndex,
                updatedAt: `2026-06-${String(pageCount - pageIndex).padStart(2, "0")}T12:00:00.000Z`,
                state: {
                  name: pageIndex % 2 === 0 ? "Todo" : "Done",
                  type: "unstarted",
                  position: pageIndex % 2,
                },
                team: { key: "ENG", name: "Engineering" },
                assignee: { name: "Ada" },
                priority: 2,
                prioritySortOrder: pageIndex,
                priorityLabel: "High",
              },
            ],
            pageInfo: {
              hasNextPage: nextPage < pageCount,
              endCursor: nextPage < pageCount ? `cursor-${nextPage}` : null,
            },
          },
        },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const issues = await listLinearIssues("lin_api_secret");

    expect(fetchMock).toHaveBeenCalledTimes(pageCount);
    expect(issues).toHaveLength(pageCount);
    expect(issues[0]).toMatchObject({
      identifier: "ENG-25",
      status: "Done",
      teamKey: "ENG",
      priority: 2,
      prioritySortOrder: 25,
      statusPosition: 1,
    });
    // ENG-0 carries position 0 and prioritySortOrder 0. Both are legitimate
    // Linear values, so the mapper must keep them rather than treat them as absent.
    expect(issues.at(-1)).toMatchObject({
      identifier: "ENG-0",
      status: "Todo",
      statusPosition: 0,
      prioritySortOrder: 0,
    });
  });

  test("orders issues by sortOrder with updatedAt and identifier tie-breakers", async () => {
    // Nodes are intentionally supplied out of order to exercise the full comparator.
    const nodes = [
      { identifier: "ENG-UND-OLD", updatedAt: "2026-06-05T12:00:00.000Z" }, // no sortOrder
      { identifier: "ENG-TIE-B", sortOrder: 5, updatedAt: "2026-06-02T12:00:00.000Z" },
      { identifier: "ENG-3", sortOrder: 2, updatedAt: "2026-06-01T12:00:00.000Z" },
      { identifier: "ENG-TIE-C", sortOrder: 5, updatedAt: "2026-06-09T12:00:00.000Z" }, // newer updatedAt
      { identifier: "ENG-UND-NEW", updatedAt: "2026-06-20T12:00:00.000Z" }, // no sortOrder
      { identifier: "ENG-1", sortOrder: 1, updatedAt: "2026-06-01T12:00:00.000Z" },
      { identifier: "ENG-TIE-A", sortOrder: 5, updatedAt: "2026-06-02T12:00:00.000Z" }, // equal sortOrder+updatedAt as ENG-TIE-B
    ].map((node, index) => ({
      id: `issue-${index}`,
      title: `Issue ${node.identifier}`,
      state: { name: "Todo", type: "unstarted" },
      team: { key: "ENG", name: "Engineering" },
      assignee: { name: "Ada" },
      priorityLabel: "High",
      ...node,
    }));

    globalThis.fetch = mock(async () =>
      jsonResponse({
        data: {
          issues: {
            nodes,
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      }),
    ) as unknown as typeof fetch;

    const issues = await listLinearIssues("lin_api_secret");

    expect(issues.map((issue) => issue.identifier)).toEqual([
      "ENG-1", // sortOrder 1
      "ENG-3", // sortOrder 2
      "ENG-TIE-C", // sortOrder 5, newest updatedAt wins
      "ENG-TIE-A", // sortOrder 5, older updatedAt, identifier tie-break before B
      "ENG-TIE-B", // sortOrder 5, older updatedAt, same updatedAt as A
      "ENG-UND-NEW", // missing sortOrder sorts last, newest updatedAt first
      "ENG-UND-OLD", // missing sortOrder sorts last
    ]);
  });

  test("fails issue pagination when Linear reports another page without a cursor", async () => {
    globalThis.fetch = mock(async () =>
      jsonResponse({
        data: {
          issues: {
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: null },
          },
        },
      }),
    ) as unknown as typeof fetch;

    await expect(listLinearIssues("lin_api_secret")).rejects.toThrow(
      "Linear issues pagination did not return a cursor",
    );
  });

  test("fails issue pagination when Linear repeats a cursor", async () => {
    const fetchMock = mock(async () =>
      jsonResponse({
        data: {
          issues: {
            nodes: [],
            pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
          },
        },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(listLinearIssues("lin_api_secret")).rejects.toThrow(
      "Linear issues pagination cursor repeated",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("reads each listed issue's labels with their Linear colours", async () => {
    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { query: string };
      expect(request.query).toContain("nodes { id name color }");
      const node = (id: string, labels: unknown) => ({
        id,
        identifier: id.toUpperCase(),
        title: id,
        sortOrder: id === "eng-1" ? 1 : 2,
        updatedAt: "2026-11-16T00:00:00.000Z",
        state: { name: "Todo", type: "unstarted", position: 1 },
        labels,
      });
      return jsonResponse({
        data: {
          issues: {
            nodes: [
              node("eng-1", {
                nodes: [
                  { id: "l-bug", name: "Bug", color: "#eb5757" },
                  { id: "l-odd", name: "Odd", color: "not-a-colour" },
                  { id: "l-empty", name: "" },
                ],
              }),
              node("eng-2", { nodes: [] }),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });
    }) as unknown as typeof fetch;

    const issues = await listLinearIssues("lin_api_secret");
    expect(issues.map((issue) => issue.issueLabels)).toEqual([
      [
        { id: "l-bug", name: "Bug", color: "#eb5757" },
        { id: "l-odd", name: "Odd" },
      ],
      [],
    ]);
  });

  test("reads each assignee's avatar image and colour, keeping only safe values", async () => {
    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { query: string };
      expect(request.query).toContain("assignee { name avatarUrl avatarBackgroundColor }");
      const node = (id: string, sortOrder: number, assignee: unknown) => ({
        id,
        identifier: id.toUpperCase(),
        title: id,
        sortOrder,
        updatedAt: "2026-11-16T00:00:00.000Z",
        state: { name: "Todo", type: "unstarted", position: 1 },
        assignee,
      });
      return jsonResponse({
        data: {
          issues: {
            nodes: [
              node("eng-1", 1, {
                name: "Ada",
                avatarUrl: "https://public.linear.app/avatars/ada.png",
                avatarBackgroundColor: "#5e6ad2",
              }),
              node("eng-2", 2, {
                name: "Grace",
                avatarUrl: null,
                avatarBackgroundColor: "#eb5757",
              }),
              node("eng-3", 3, {
                name: "Mallory",
                avatarUrl: "javascript:alert(1)",
                avatarBackgroundColor: "red; background: url(x)",
              }),
              node("eng-4", 4, { name: "Plain", avatarUrl: "http://example.com/a.png" }),
              node("eng-5", 5, null),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      });
    }) as unknown as typeof fetch;

    const issues = await listLinearIssues("lin_api_secret");
    const avatars = issues.map(({ assigneeName, assigneeAvatarUrl, assigneeAvatarColor }) => ({
      assigneeName,
      assigneeAvatarUrl,
      assigneeAvatarColor,
    }));
    expect(avatars).toEqual([
      {
        assigneeName: "Ada",
        assigneeAvatarUrl: "https://public.linear.app/avatars/ada.png",
        assigneeAvatarColor: "#5e6ad2",
      },
      { assigneeName: "Grace", assigneeAvatarUrl: undefined, assigneeAvatarColor: "#eb5757" },
      { assigneeName: "Mallory", assigneeAvatarUrl: undefined, assigneeAvatarColor: undefined },
      { assigneeName: "Plain", assigneeAvatarUrl: undefined, assigneeAvatarColor: undefined },
      { assigneeName: undefined, assigneeAvatarUrl: undefined, assigneeAvatarColor: undefined },
    ]);
    expect("assigneeAvatarUrl" in issues[1]!).toBe(false);
  });

  test("maps Linear issue details, labels, and comments", async () => {
    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { query: string };
      if (request.query.includes("OrkestratorLinearIssue(")) {
        // The detail query is a separate string from the list query, so assert
        // the ordering fields here too rather than letting the two drift apart.
        expect(request.query).toContain("prioritySortOrder");
        expect(request.query).toContain("state { name type position }");
        expect(request.query).toContain("assignee { name avatarUrl avatarBackgroundColor }");
      }
      if (request.query.includes("OrkestratorLinearIssueComments")) {
        return jsonResponse({
          data: {
            issue: {
              comments: {
                nodes: [
                  {
                    id: "comment-2",
                    body: "Second comment",
                    createdAt: "2026-06-28T12:05:00.000Z",
                    updatedAt: "2026-06-28T12:05:00.000Z",
                    user: { name: "Ada" },
                  },
                  {
                    id: "comment-1",
                    body: "First comment",
                    createdAt: "2026-06-28T12:01:00.000Z",
                    updatedAt: "2026-06-28T12:01:00.000Z",
                    user: { name: "Grace" },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }

      return jsonResponse({
        data: {
          issue: {
            id: "issue-1",
            identifier: "ENG-123",
            title: "Ship Linear integration",
            description: "Build the integration",
            sortOrder: 42,
            updatedAt: "2026-06-28T12:00:00.000Z",
            createdAt: "2026-06-20T12:00:00.000Z",
            url: "https://linear.app/acme/issue/ENG-123",
            priority: 2,
            prioritySortOrder: 17,
            priorityLabel: "High",
            state: { name: "Todo", type: "unstarted", position: 2 },
            team: { key: "ENG", name: "Engineering" },
            assignee: {
              name: "Ada",
              avatarUrl: "https://public.linear.app/avatars/ada.png",
              avatarBackgroundColor: "#5e6ad2",
            },
            creator: { name: "Grace" },
            project: { name: "Integrations" },
            cycle: { name: "Cycle 1" },
            labels: {
              nodes: [{ id: "l-1", name: "linear", color: "#4ea7fc" }, { name: "pipeline" }],
            },
          },
        },
      });
    }) as unknown as typeof fetch;

    await expect(getLinearIssue("lin_api_secret", "issue-1")).resolves.toMatchObject({
      id: "issue-1",
      identifier: "ENG-123",
      description: "Build the integration",
      sortOrder: 42,
      priority: 2,
      prioritySortOrder: 17,
      statusPosition: 2,
      creatorName: "Grace",
      assigneeName: "Ada",
      assigneeAvatarUrl: "https://public.linear.app/avatars/ada.png",
      assigneeAvatarColor: "#5e6ad2",
      projectName: "Integrations",
      cycleName: "Cycle 1",
      labels: ["linear", "pipeline"],
      issueLabels: [{ id: "l-1", name: "linear", color: "#4ea7fc" }, { name: "pipeline" }],
      comments: [
        { id: "comment-1", body: "First comment", authorName: "Grace" },
        { id: "comment-2", body: "Second comment", authorName: "Ada" },
      ],
    });
  });

  test("creates issue comments and maps the created comment", async () => {
    const fetchMock = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, string>;
      };
      expect(request.query).toContain("OrkestratorLinearIssueComment");
      expect(request.variables).toMatchObject({
        issueId: "issue-1",
        body: "New comment",
      });
      return jsonResponse({
        data: {
          commentCreate: {
            success: true,
            comment: {
              id: "comment-new",
              body: "New comment",
              createdAt: "2026-06-28T12:10:00.000Z",
              updatedAt: "2026-06-28T12:10:00.000Z",
              user: { name: "Ada" },
            },
          },
        },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      postLinearIssueComment("lin_api_secret", {
        issueId: "issue-1",
        body: " New comment ",
      }),
    ).resolves.toEqual({
      id: "comment-new",
      body: "New comment",
      createdAt: "2026-06-28T12:10:00.000Z",
      updatedAt: "2026-06-28T12:10:00.000Z",
      authorName: "Ada",
    });
  });

  test("still returns issue details when the comments fetch fails", async () => {
    const warnMock = mock(() => {});
    const originalWarn = console.warn;
    console.warn = warnMock as unknown as typeof console.warn;

    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { query: string };
      if (request.query.includes("OrkestratorLinearIssueComments")) {
        return jsonResponse({ errors: [{ message: "boom lin_api_secret" }] }, 500);
      }
      return jsonResponse({
        data: {
          issue: {
            id: "issue-1",
            identifier: "ENG-123",
            title: "Ship Linear integration",
            description: "Build the integration",
            updatedAt: "2026-06-28T12:00:00.000Z",
            createdAt: "2026-06-20T12:00:00.000Z",
            state: { name: "Todo", type: "unstarted" },
            team: { key: "ENG", name: "Engineering" },
            labels: { nodes: [] },
          },
        },
      });
    }) as unknown as typeof fetch;

    try {
      const issue = await getLinearIssue("lin_api_secret", "issue-1");
      expect(issue).toMatchObject({ id: "issue-1", title: "Ship Linear integration" });
      expect(issue.comments).toEqual([]);
      // The API key must never leak into the warning that logs the failure.
      const logged = warnMock.mock.calls.flat().join(" ");
      expect(logged).not.toContain("lin_api_secret");
    } finally {
      console.warn = originalWarn;
    }
  });

  test("paginates across multiple pages of issue comments", async () => {
    let call = 0;
    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as {
        variables: Record<string, string | null>;
      };
      call += 1;
      if (call === 1) {
        expect(request.variables.after).toBeNull();
        return jsonResponse({
          data: {
            issue: {
              comments: {
                nodes: [
                  {
                    id: "comment-1",
                    body: "First",
                    createdAt: "2026-06-28T12:01:00.000Z",
                    user: { name: "Grace" },
                  },
                ],
                pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
              },
            },
          },
        });
      }
      expect(request.variables.after).toBe("cursor-1");
      return jsonResponse({
        data: {
          issue: {
            comments: {
              nodes: [
                {
                  id: "comment-2",
                  body: "Second",
                  createdAt: "2026-06-28T12:05:00.000Z",
                  user: { name: "Ada" },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      });
    }) as unknown as typeof fetch;

    const comments = await listLinearIssueComments("lin_api_secret", "issue-1");
    expect(call).toBe(2);
    expect(comments.map((comment) => comment.id)).toEqual(["comment-1", "comment-2"]);
  });

  test("returns existing completion comments without creating duplicates", async () => {
    const fetchMock = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { query: string };
      expect(request.query).toContain("OrkestratorLinearCompletionComments");
      return jsonResponse({
        data: {
          issue: {
            comments: {
              nodes: [
                {
                  id: "comment-existing",
                  body: "Done\n\n<!-- orkestrator-linear-run:pipeline-1 -->",
                  createdAt: "2026-06-28T12:00:00.000Z",
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      postLinearCompletionComment("lin_api_secret", {
        pipelineId: "pipeline-1",
        issueId: "issue-1",
        body: "Done",
      }),
    ).resolves.toEqual({
      status: "already-posted",
      commentId: "comment-existing",
      postedAt: "2026-06-28T12:00:00.000Z",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("creates completion comments with the pipeline marker when no marker exists", async () => {
    const fetchMock = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as {
        query: string;
        variables: Record<string, string>;
      };
      if (request.query.includes("OrkestratorLinearCompletionComments")) {
        return jsonResponse({
          data: {
            issue: {
              comments: {
                nodes: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        });
      }

      expect(request.query).toContain("OrkestratorLinearCompletionComment");
      expect(request.variables.body).toContain("Build complete");
      expect(request.variables.body).toContain("<!-- orkestrator-linear-run:pipeline-1 -->");
      return jsonResponse({
        data: {
          commentCreate: {
            success: true,
            comment: { id: "comment-new", createdAt: "2026-06-28T12:05:00.000Z" },
          },
        },
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(
      postLinearCompletionComment("lin_api_secret", {
        pipelineId: "pipeline-1",
        issueId: "issue-1",
        body: "Build complete",
      }),
    ).resolves.toEqual({
      status: "posted",
      commentId: "comment-new",
      postedAt: "2026-06-28T12:05:00.000Z",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("fails completion-comment pagination when Linear omits the next cursor", async () => {
    globalThis.fetch = mock(async () =>
      jsonResponse({
        data: {
          issue: {
            comments: {
              nodes: [],
              pageInfo: { hasNextPage: true, endCursor: null },
            },
          },
        },
      }),
    ) as unknown as typeof fetch;

    await expect(
      postLinearCompletionComment("lin_api_secret", {
        pipelineId: "pipeline-1",
        issueId: "issue-1",
        body: "Build complete",
      }),
    ).rejects.toThrow("Linear comments pagination did not return a cursor");
  });
});

test("completes nested label pages for both board and detail reads", async () => {
  const labels = Array.from({ length: 30 }, (_, n) => ({
    id: `label-${n}`,
    name: `Label ${n + 1}`,
    color: "#123456",
  }));
  const calls: string[] = [];
  globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body));
    calls.push(query);
    const issue = {
      id: "issue",
      identifier: "ENG-1",
      title: "Thirty labels",
      updatedAt: "2026-11-16T00:00:00Z",
      labels: {
        nodes: labels.slice(0, 25),
        pageInfo: { hasNextPage: true, endCursor: "label-page-2" },
      },
    };
    if (query.includes("OrkestratorLinearIssueLabelPage")) {
      expect(variables).toEqual({ id: "issue", after: "label-page-2" });
      return jsonResponse({
        data: { issue: { labels: { nodes: labels.slice(25), pageInfo: { hasNextPage: false } } } },
      });
    }
    if (query.includes("OrkestratorLinearIssueComments"))
      return jsonResponse({ data: { issue: { comments: { nodes: [] } } } });
    if (query.includes("OrkestratorLinearIssues("))
      return jsonResponse({ data: { issues: { nodes: [issue] } } });
    return jsonResponse({ data: { issue } });
  }) as unknown as typeof fetch;
  expect((await listLinearIssues("key"))[0]?.issueLabels).toEqual(labels);
  const detail = await getLinearIssue("key", "issue");
  expect(detail.issueLabels).toEqual(labels);
  expect(detail.labels).toEqual(labels.map((label) => label.name));
  expect(calls.filter((query) => query.includes("OrkestratorLinearIssueLabelPage"))).toHaveLength(
    2,
  );
});
