import { expect, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { buildCoordinatorRules } from "@orkestrator/protocol/coordinator-context";
import type { CommandContext } from "../commands/index.js";
import { mergeCoordinatorPr } from "./authorized-merge.js";
import { CoordinatorRequestFlights } from "./request-flights.js";
import { requestedProjectMerge, turnMayRequestMerge } from "./merge-request.js";

const caller = { projectId: "project", coordinatorId: "coord", conversationId: "main" };
const url = "https://github.com/acme/repo/pull/42";
const sha = "a".repeat(40);
const repo = { full_name: "acme/repo" };
function fixture() {
  const config = { authorizedMerge: "on-request" as string | undefined };
  const conversation = { role: "main", id: "main", lastTurnOrigin: "user", requestedMergeUrl: url };
  const follows: {
    id?: string;
    kind: string;
    coordinatorId: string;
    createdAt?: string;
    terminalNotifiedAt?: string;
    pullRequest?: {
      source: string;
      prUrl?: string;
      publication?: { tabId: string; requestedAt: string };
      reviewAssociationId?: string;
      reviewBlockedAt?: string;
    };
  }[] = [];
  const pipelines: unknown[] = [];
  let receipt: unknown;
  const receiptState = { createdAt: new Date().toISOString(), failCompletions: 0, completed: 0 };
  const storage = {
    loadConfig: async () => ({
      global: { useHostGitHubCredentials: false, githubToken: "fixture-only" },
    }),
    getRepositoryConfig: async () => config,
    getProject: async () => ({ gitUrl: "git@github.com:acme/repo.git" }),
    loadEnvironments: async () => [],
    listBuildPipelines: async () => pipelines,
    coordinators: {
      admitCoordinatorActionReceipt: async () =>
        receipt
          ? { claimed: false, receipt: { state: "completed", result: receipt } }
          : { claimed: true, receipt: { createdAt: receiptState.createdAt } },
      releaseCoordinatorActionReceipt: async () => {},
      completeCoordinatorActionReceipt: async (_id: string, _request: string, value: unknown) => {
        if (receiptState.failCompletions > 0) {
          receiptState.failCompletions -= 1;
          throw new Error("store unavailable");
        }
        receiptState.completed += 1;
        receipt = value;
      },
      updateCoordinatorWorkflowAssociation: async (
        id: string,
        mutate: (item: (typeof follows)[number]) => boolean,
      ) => {
        const item = follows.find((follow) => follow.id === id);
        if (item) mutate(item);
        return item ?? null;
      },
      getCoordinatorWorkspaceById: async () => ({
        projectId: "project",
        lifecycleState: "ready",
        conversations: [conversation],
      }),
      listCoordinatorWorkflowAssociations: async () => follows,
    },
  };
  const context = {
    storage,
    runtime: { coordinatorRequests: new CoordinatorRequestFlights() },
  } as unknown as CommandContext;
  const pull: Record<string, unknown> & { head: { repo: unknown; sha: string } } = {
    number: 42,
    state: "open",
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    user: { login: "viewer" },
    created_at: new Date(Date.now() + 1_000).toISOString(),
    base: { repo, ref: "main" },
    head: { repo, sha },
  };
  const reviews: unknown[] = [];
  const statuses: unknown[] = [];
  const writes: unknown[] = [];
  const hooks = {
    reviewsRead: 0,
    afterReviews: () => {},
    /** The PUT's answer; GitHub records the merge first unless it refuses. */
    putAnswer: (): Response => Response.json({ merged: true, sha: "b".repeat(40) }),
    /** Replaces a read's answer for a path suffix (strict readiness reads). */
    route: (_url: URL): Response | undefined => undefined,
  };
  const fetchImpl = (async (input, init) => {
    const target = new URL(String(input));
    const path = target.pathname;
    const routed = init?.method === "PUT" ? undefined : hooks.route(target);
    if (routed) return routed;
    if (init?.method === "PUT") {
      expect(path).toBe("/repos/acme/repo/pulls/42/merge");
      writes.push(JSON.parse(String(init.body)));
      Object.assign(pull, {
        state: "closed",
        merged: true,
        merge_commit_sha: "b".repeat(40),
        merged_by: { login: "viewer" },
        merged_at: new Date().toISOString(),
      });
      return hooks.putAnswer();
    }
    if (path.endsWith("/42")) return Response.json(pull);
    if (path.endsWith("/reviews")) {
      const answer = Response.json([...reviews]);
      hooks.reviewsRead += 1;
      hooks.afterReviews();
      return answer;
    }
    if (path.endsWith("/check-runs")) return Response.json({ check_runs: [] });
    if (path.endsWith("/status")) return Response.json({ statuses });
    if (path === "/user") return Response.json({ login: "viewer" });
    if (path === "/repos/acme/repo")
      return Response.json({ permissions: { push: true }, allow_squash_merge: false });
    throw Error("Unexpected GitHub path");
  }) as typeof fetch;
  return {
    config,
    conversation,
    pull,
    reviews,
    statuses,
    writes,
    context,
    follows,
    pipelines,
    hooks,
    receiptState,
    merge: () => mergeCoordinatorPr(context, caller, 42, fetchImpl),
  };
}

test("only direct requests for one project PR qualify", async () => {
  const { context } = fixture();
  for (const prompt of ["Merge PR #42", "Please merge #42.", "Could you merge " + url + "?"])
    expect(await requestedProjectMerge(context.storage, "project", prompt)).toBe(url);
  for (const prompt of [
    "Don't merge #42",
    "Merge #42 if approved",
    "Merge #42 and #43",
    "Merge https://github.com/acme/foreign/pull/42",
    "Check PR #42",
  ])
    expect(await requestedProjectMerge(context.storage, "project", prompt)).toBeUndefined();
});
test("only a fresh turn the user typed may carry a merge request", () => {
  const fresh = {
    userInteraction: true,
    mailInject: false,
    recovery: false,
    pendingDispatch: false,
    signInResend: false,
  };
  expect(turnMayRequestMerge(fresh)).toBe(true);
  for (const change of [
    { userInteraction: false },
    { mailInject: true },
    { recovery: true },
    { pendingDispatch: true },
    { signInResend: true },
  ])
    expect(turnMayRequestMerge({ ...fresh, ...change })).toBe(false);
});
test("default, disabled and invalid modes refuse even a direct request", async () => {
  const f = fixture();
  for (const mode of [undefined, "off", "invalid"]) {
    f.config.authorizedMerge = mode;
    await expect(f.merge()).rejects.toThrow("Off");
  }
  expect(f.writes).toHaveLength(0);
});
test("on request rejects a different PR, a wake and a side agent", async () => {
  const f = fixture();
  f.conversation.requestedMergeUrl = url + "1";
  await expect(f.merge()).rejects.toThrow("direct user");
  f.conversation.requestedMergeUrl = url;
  f.conversation.lastTurnOrigin = "mail";
  await expect(f.merge()).rejects.toThrow("direct user");
  f.conversation.role = "side";
  await expect(f.merge()).rejects.toThrow("main coordinator");
  expect(f.writes).toHaveLength(0);
});
test("refuses a PR converted to draft after the readiness read", async () => {
  const f = fixture();
  let reads = 0;
  Object.defineProperty(f.pull, "draft", {
    get() {
      return ++reads > 1;
    },
  });
  await expect(f.merge()).rejects.toThrow("draft");
  expect(f.writes).toHaveLength(0);
});
test("rechecks live authorization before PUT", async () => {
  const f = fixture();
  Object.defineProperty(f.pull, "mergeable", {
    get() {
      f.config.authorizedMerge = "off";
      return true;
    },
  });
  await expect(f.merge()).rejects.toThrow("Off");
  expect(f.writes).toHaveLength(0);
});
test("on request uses menu fallback, pins the head, reports and logs the merge", async () => {
  const logs = captureLogs();
  try {
    const f = fixture();
    const receipt = await f.merge();
    expect(receipt).toEqual({ url, method: "merge", sha: "b".repeat(40) });
    expect(await f.merge()).toEqual(receipt);
    expect(f.writes).toEqual([{ merge_method: "merge", sha }]);
    expect(logs.records().find((r) => r.event === "pr.merged")?.fields).toMatchObject({
      ...caller,
      number: 42,
      method: "merge",
      sha: receipt.sha,
    });
  } finally {
    logs.restore();
  }
});
const earlier = () => new Date(Date.now() - 60 * 60_000).toISOString();

function autonomous(source: "create-pr" | "multi-review") {
  const f = fixture();
  f.config.authorizedMerge = "autonomous";
  f.conversation.lastTurnOrigin = "mail";
  const requestedAt = earlier();
  if (source === "create-pr")
    f.follows.push({
      id: "follow",
      coordinatorId: "coord",
      kind: "pull-request",
      pullRequest: { source, prUrl: url, publication: { tabId: "pr-tab", requestedAt } },
    });
  else
    f.follows.push(
      { id: "review", coordinatorId: "coord", kind: "multi-review", createdAt: requestedAt },
      {
        id: "follow",
        coordinatorId: "coord",
        kind: "pull-request",
        pullRequest: { source, prUrl: url, reviewAssociationId: "review" },
      },
    );
  return f;
}

test("autonomous requires this exact PR's publication, not a resolve or watch", async () => {
  for (const source of ["create-pr", "multi-review", "build-pipeline"]) {
    const f = fixture();
    f.config.authorizedMerge = "autonomous";
    f.conversation.lastTurnOrigin = "mail";
    const follow: NonNullable<(typeof f.follows)[number]["pullRequest"]> = {
      source: "resolve-conflicts",
      prUrl: url,
    };
    f.follows.push(
      { id: "review", coordinatorId: "coord", kind: "multi-review", createdAt: earlier() },
      { id: "follow", coordinatorId: "coord", kind: "pull-request", pullRequest: follow },
    );
    await expect(f.merge()).rejects.toThrow("raised");
    if (source === "build-pipeline")
      f.pipelines.push({
        projectId: "project",
        snapshot: { phase: "complete", shippedPullRequestUrl: url },
      });
    else {
      follow.source = source;
      if (source === "create-pr") follow.publication = { tabId: "pr-tab", requestedAt: earlier() };
      else follow.reviewAssociationId = "review";
    }
    expect((await f.merge()).url).toBe(url);
  }
});

test("a publication follow without a recorded attempt is not ownership", async () => {
  const f = fixture();
  f.config.authorizedMerge = "autonomous";
  f.follows.push({
    id: "follow",
    coordinatorId: "coord",
    kind: "pull-request",
    pullRequest: { source: "create-pr", prUrl: url },
  });
  await expect(f.merge()).rejects.toThrow("raised");
  expect(f.writes).toHaveLength(0);
});

for (const source of ["create-pr", "multi-review"] as const)
  test(`autonomous refuses a PR the monitor found that another account opened (${source})`, async () => {
    // The publication was requested, but someone else opened a PR on the
    // branch first and the monitor attached it to the follow.
    const f = autonomous(source);
    f.pull.user = { login: "someone-else" };
    await expect(f.merge()).rejects.toThrow("could not confirm");
    expect(f.writes).toHaveLength(0);
    // Nor a PR opened before the publication was requested.
    f.pull.user = { login: "viewer" };
    f.pull.created_at = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    await expect(f.merge()).rejects.toThrow("could not confirm");
    expect(f.writes).toHaveLength(0);
  });

test("a build pipeline's shipped PR needs no publication evidence", async () => {
  const f = fixture();
  f.config.authorizedMerge = "autonomous";
  f.pull.user = { login: "pipeline-bot" };
  f.follows.push({
    id: "follow",
    coordinatorId: "coord",
    kind: "pull-request",
    pullRequest: { source: "build-pipeline", prUrl: url },
  });
  expect((await f.merge()).sha).toBe("b".repeat(40));
});

test("a change request raised during the readiness reads stops the merge", async () => {
  const f = fixture();
  f.hooks.afterReviews = () => {
    if (f.hooks.reviewsRead === 1)
      f.reviews.push({ user: { login: "reviewer" }, state: "CHANGES_REQUESTED" });
  };
  await expect(f.merge()).rejects.toThrow("requested changes");
  expect(f.hooks.reviewsRead).toBe(2);
  expect(f.writes).toHaveLength(0);
});

test("an Autonomous refusal for requested changes holds the follow's ready wake", async () => {
  const f = autonomous("create-pr");
  f.follows.push({
    id: "ended",
    coordinatorId: "coord",
    kind: "pull-request",
    terminalNotifiedAt: earlier(),
    pullRequest: { source: "create-pr", prUrl: url },
  });
  f.reviews.push({ user: { login: "reviewer" }, state: "CHANGES_REQUESTED" });
  await expect(f.merge()).rejects.toThrow("requested changes");
  expect(f.follows.find((item) => item.id === "follow")?.pullRequest?.reviewBlockedAt).toBeString();
  expect(
    f.follows.find((item) => item.id === "ended")?.pullRequest?.reviewBlockedAt,
  ).toBeUndefined();
  // On request has no wake to hold.
  const g = fixture();
  g.follows.push({
    id: "follow",
    coordinatorId: "coord",
    kind: "pull-request",
    pullRequest: { source: "create-pr", prUrl: url },
  });
  g.reviews.push({ user: { login: "reviewer" }, state: "CHANGES_REQUESTED" });
  await expect(g.merge()).rejects.toThrow("requested changes");
  expect(g.follows[0]?.pullRequest?.reviewBlockedAt).toBeUndefined();
});

for (const [name, lose] of [
  ["the receipt cannot be saved", (f) => (f.receiptState.failCompletions = 1)],
  [
    "the merge answer is lost",
    (f) => (f.hooks.putAnswer = () => new Response("", { status: 502 })),
  ],
  [
    "GitHub answers merged:false after merging",
    (f) => (f.hooks.putAnswer = () => Response.json({ merged: false, message: "Try again" })),
  ],
] as [string, (f: ReturnType<typeof fixture>) => unknown][])
  test(`a completed merge is kept when ${name}`, async () => {
    const logs = captureLogs();
    try {
      const f = fixture();
      lose(f);
      const expected = { url, method: "merge", sha: "b".repeat(40) };
      expect(await f.merge()).toEqual(expected);
      expect(await f.merge()).toEqual(expected);
      expect(f.writes).toHaveLength(1);
      expect(logs.records().filter((r) => r.event === "pr.merged")).toHaveLength(1);
      expect(f.receiptState.completed).toBe(1);
    } finally {
      logs.restore();
    }
  });

test("a retry after a restart recovers this request's merge from GitHub", async () => {
  const logs = captureLogs();
  try {
    const f = fixture();
    f.receiptState.createdAt = new Date(Date.now() - 60_000).toISOString();
    Object.assign(f.pull, {
      state: "closed",
      merged: true,
      merge_commit_sha: "c".repeat(40),
      merged_by: { login: "viewer" },
      merged_at: new Date().toISOString(),
    });
    expect(await f.merge()).toEqual({ url, method: "merge", sha: "c".repeat(40) });
    expect(f.writes).toHaveLength(0);
    expect(logs.records().filter((r) => r.event === "pr.merged")).toHaveLength(1);
    // A merge from before the request, or by another account, is not ours.
    const g = fixture();
    Object.assign(g.pull, {
      state: "closed",
      merged: true,
      merge_commit_sha: "c".repeat(40),
      merged_by: { login: "viewer" },
      merged_at: new Date(Date.now() - 60_000).toISOString(),
    });
    await expect(g.merge()).rejects.toThrow("not open");
    g.pull.merged_at = new Date(Date.now() + 1_000).toISOString();
    g.pull.merged_by = { login: "someone-else" };
    await expect(g.merge()).rejects.toThrow("not open");
  } finally {
    logs.restore();
  }
});
for (const [reason, change] of [
  ["draft", (f) => (f.pull.draft = true)],
  ["conflicts", (f) => (f.pull.mergeable_state = "dirty")],
  ["branch protection", (f) => (f.pull.mergeable_state = "blocked")],
  ["mergeability", (f) => (f.pull.mergeable = false)],
  [
    "requested changes",
    (f) => f.reviews.push({ user: { login: "reviewer" }, state: "CHANGES_REQUESTED" }),
  ],
  ["checks", (f) => f.statuses.push({ context: "required", state: "failure" })],
  ["checks pending", (f) => f.statuses.push({ context: "required", state: "pending" })],
  ["repository", (f) => (f.pull.head.repo = { full_name: "other/repo" })],
] as [string, (f: ReturnType<typeof fixture>) => unknown][]) {
  test("refuses " + reason, async () => {
    const f = fixture();
    change(f);
    await expect(f.merge()).rejects.toThrow(reason.split(" pending")[0]);
    expect(f.writes).toHaveLength(0);
  });
}
test("system guidance distinguishes all three modes", () => {
  const main = { kind: "main" as const, baseBranch: "main", schedulingEnabled: true };
  expect(buildCoordinatorRules(main)).toContain(
    "Authorized merge is Off. Never merge a pull request.",
  );
  expect(buildCoordinatorRules({ ...main, authorizedMerge: "on-request" })).toContain(
    "specific PR",
  );
  expect(buildCoordinatorRules({ ...main, authorizedMerge: "autonomous" })).toContain(
    "without asking",
  );
});

const nextPage = (url: URL) => {
  const next = new URL(url);
  next.searchParams.set("page", String(Number(url.searchParams.get("page") ?? "1") + 1));
  return { Link: `<${next.href}>; rel="next"` };
};
for (const [reason, message, route] of [
  [
    "check runs unavailable",
    "check runs unavailable",
    (url) => (url.pathname.endsWith("/check-runs") ? Response.json({}) : undefined),
  ],
  [
    "check runs that never end",
    "check runs incomplete",
    (url) =>
      url.pathname.endsWith("/check-runs")
        ? Response.json({ check_runs: [] }, { headers: nextPage(url) })
        : undefined,
  ],
  [
    "statuses beyond the returned list",
    "statuses incomplete",
    (url) =>
      url.pathname.endsWith("/status")
        ? Response.json({ total_count: 2, statuses: [{ context: "ci", state: "success" }] })
        : undefined,
  ],
  [
    "a check read without permission",
    "",
    (url) =>
      url.pathname.endsWith("/check-runs")
        ? Response.json({ message: "Resource not accessible by integration" }, { status: 403 })
        : undefined,
  ],
  [
    "a malformed review",
    "reviews incomplete",
    (url) =>
      url.pathname.endsWith("/reviews") ? Response.json([{ state: "APPROVED" }]) : undefined,
  ],
  [
    "a truncated review list",
    "reviews incomplete",
    (url) =>
      url.pathname.endsWith("/reviews")
        ? Response.json(
            Array.from({ length: 100 }, () => ({ user: { login: "r" }, state: "COMMENTED" })),
            { headers: nextPage(url) },
          )
        : undefined,
  ],
] as [string, string, (url: URL) => Response | undefined][])
  test(`readiness fails closed on ${reason}`, async () => {
    const f = fixture();
    f.hooks.route = route;
    await expect(f.merge()).rejects.toThrow(message);
    expect(f.writes).toHaveLength(0);
  });
