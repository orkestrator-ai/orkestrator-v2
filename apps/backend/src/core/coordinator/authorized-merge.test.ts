import { expect, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  coordinatorRuntimeId,
  type CoordinatorMergeRequest,
} from "@orkestrator/protocol/coordinator";
import { buildCoordinatorRules } from "@orkestrator/protocol/coordinator-context";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import type { CommandContext } from "../commands/index.js";
import type { CommandHandler } from "../commands/context.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import { registerControllerWorkflowCommands } from "../commands/registry-controller-workflows.js";
import { MergeRequestActivity } from "../merge-requests.js";
import { mergeCoordinatorPr } from "./authorized-merge.js";
import { cancelMergeRequest } from "./merge-permissions.js";
import { CHECKS_SETTLE_CALL_MS, CHECKS_SETTLE_MS } from "../git/index.js";
import { MergeLanes, type MergeDecision } from "../merge-decisions/index.js";
import type { ApprovedAgentsMdPullRequest } from "../nodes/node-action-requests.js";
import { MergeReports } from "../merge-decisions/reports.js";
import { CoordinatorRequestFlights } from "./request-flights.js";

const caller = { projectId: "project", coordinatorId: "coord", conversationId: "main" };
const url = "https://github.com/acme/repo/pull/42";
const sha = "a".repeat(40);
const repo = { full_name: "acme/repo" };
function fixture() {
  const config = { authorizedMerge: "on-request" as string | undefined };
  const requestedAt = new Date().toISOString();
  const conversation = {
    role: "main",
    id: "main",
    lastTurnOrigin: "user",
    lastTurnStartedAt: requestedAt,
    requestedMerges: [{ url, requestedAt, headSha: sha, baseBranch: "main" }] as
      CoordinatorMergeRequest[] | undefined,
  };
  const mergeActivity = new MergeRequestActivity();
  mergeActivity.beginTurn(coordinatorRuntimeId("coord", "main"), "request", requestedAt);
  const followed: Record<string, unknown>[] = [];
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
      checksPendingAt?: string;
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
    mergeRequestEpoch: async () => undefined,
    getProject: async () => ({ gitUrl: "git@github.com:acme/repo.git" }),
    loadEnvironments: async () => [],
    listBuildPipelines: async () => pipelines,
    coordinators: {
      mergeActivity,
      getCompletedCoordinatorActionReceipt: async () =>
        receipt ? { state: "completed", result: receipt } : null,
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
      mutateCoordinatorWorkspace: async (
        _projectId: string,
        mutate: (workspace: unknown) => { conversations: (typeof conversation)[] },
      ) => {
        const next = mutate({ id: "coord", projectId: "project", conversations: [conversation] });
        return Object.assign(conversation, next.conversations[0]);
      },
      followCoordinatorPullRequest: async (input: Record<string, unknown>) =>
        void followed.push(input),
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
    afterReviews: (): void | Promise<void> => {},
    /** The PUT's answer; GitHub records the merge first unless it refuses. */
    putAnswer: (): Response | Promise<Response> =>
      Response.json({ merged: true, sha: "b".repeat(40) }),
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
      await hooks.afterReviews();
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
    followed,
    pipelines,
    hooks,
    receiptState,
    fetchImpl,
    merge: () => mergeCoordinatorPr(context, caller, 42, fetchImpl),
  };
}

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
  const requests = f.conversation.requestedMerges!;
  f.conversation.requestedMerges = [{ ...requests[0]!, url: url + "1" }];
  await expect(f.merge()).rejects.toThrow("direct user");
  f.conversation.requestedMerges = requests;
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

test("autonomous may finish an AGENTS.md PR the user approved merging, never one they only opened", async () => {
  const f = fixture();
  f.config.authorizedMerge = "autonomous";
  f.conversation.lastTurnOrigin = "mail";
  // Another account's token opened it on the machine with the project copy.
  f.pull.user = { login: "someone-else" };
  let approved: ApprovedAgentsMdPullRequest | null = null;
  const asked: unknown[] = [];
  Object.assign(f.context, {
    nodeCoordination: {
      actions: {
        approvedAgentsMdPullRequest: async (...args: unknown[]) => {
          asked.push(args);
          return approved;
        },
      },
    },
  });
  await expect(f.merge()).rejects.toThrow("raised");
  approved = { covers: "opening" };
  await expect(f.merge()).rejects.toThrow("not merging it");
  expect(f.writes).toHaveLength(0);
  // The approval covers one commit into one branch; a record without them covers nothing.
  approved = { covers: "merging", baseBranch: "main" };
  await expect(f.merge()).rejects.toThrow("no record of the commit");
  approved = { covers: "merging", headSha: sha, baseBranch: "main" };
  f.pull.head.sha = "c".repeat(40);
  f.pull.changed_files = 2;
  await expect(f.merge()).rejects.toThrow("no longer holds exactly the change");
  Object.assign(f.pull, { changed_files: 1, base: { repo, ref: "release" } });
  f.pull.head.sha = sha;
  await expect(f.merge()).rejects.toThrow("targets another branch");
  expect(f.writes).toHaveLength(0);
  f.pull.base = { repo, ref: "main" };
  expect((await f.merge()).url).toBe(url);
  expect(asked[0]).toEqual(["project", url]);
});

test("autonomous refuses another commit of an AGENTS.md PR before and right at the write", async () => {
  for (const service of [true, false]) {
    const f = fixture();
    f.config.authorizedMerge = "autonomous";
    let approvedHead = "d".repeat(40);
    Object.assign(f.context, {
      // With the setting off the decision itself checks the commit; without the
      // service only the last check before the write does.
      ...(service
        ? { mergeDecisions: { lanes: new MergeLanes(), requiresChecks: async () => false } }
        : {}),
      nodeCoordination: {
        actions: {
          approvedAgentsMdPullRequest: async () => ({
            covers: "merging",
            headSha: approvedHead,
            baseBranch: "main",
          }),
        },
      },
    });
    await expect(f.merge()).rejects.toThrow("no longer holds exactly the change");
    expect(f.writes).toHaveLength(0);
    // Merged by hand meanwhile with that other commit: not this approval's merge.
    Object.assign(f.pull, {
      state: "closed",
      merged: true,
      merge_commit_sha: "b".repeat(40),
      merged_by: { login: "viewer" },
      merged_at: new Date(Date.now() + 1_000).toISOString(),
    });
    await expect(f.merge()).rejects.toThrow("not open");
    Object.assign(f.pull, { state: "open", merged: false });
    approvedHead = sha;
    expect((await f.merge()).url).toBe(url);
    expect(f.writes).toHaveLength(1);
  }
});

test("on request still merges an AGENTS.md PR the user only opened, when they ask", async () => {
  const f = fixture();
  Object.assign(f.context, {
    nodeCoordination: {
      actions: { approvedAgentsMdPullRequest: async () => ({ covers: "opening" }) },
    },
  });
  expect((await f.merge()).url).toBe(url);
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
    "Merge only what this turn's Merge permission names",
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

/** The setting is off on this machine, and its pipeline decided `decision`. */
function withPipeline(decision: MergeDecision | (() => MergeDecision), requiresChecks = false) {
  const f = fixture();
  const decided: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const environments = [{ id: "env-1", projectId: "project", prUrl: url }];
  Object.assign(f.context, {
    mergeDecisions: {
      lanes: new MergeLanes(),
      reports: new MergeReports(f.context.storage),
      requiresChecks: async () => requiresChecks,
      decide: async (input: Record<string, unknown>) => {
        decided.push(input);
        return typeof decision === "function" ? decision() : decision;
      },
    },
  });
  Object.assign(f.context.storage, {
    loadEnvironments: async () => environments,
    updateEnvironment: async (_id: string, change: Record<string, unknown>) =>
      void updates.push(change),
  });
  f.config.authorizedMerge = "autonomous";
  f.pipelines.push({
    projectId: "project",
    snapshot: { phase: "complete", shippedPullRequestUrl: url },
  });
  const merge = () => mergeCoordinatorPr(f.context, caller, 42, f.fetchImpl, async () => {});
  return { ...f, merge, decided, updates, environments };
}

/** GitHub's answer while a check it does not require failed. */
const failingChecks = (path: string) =>
  path.endsWith("/check-runs")
    ? Response.json({
        check_runs: [{ id: 1, name: "ci / slow", status: "completed", conclusion: "failure" }],
      })
    : undefined;

test("with checks not required, a passed pipeline merges past failing checks and reports them", async () => {
  const f = withPipeline({ kind: "ready", report: ["Test gap: The installer."] });
  f.pull.mergeable_state = "unstable";
  f.hooks.route = (target) => failingChecks(target.pathname);
  const report = [
    "Test gap: The installer.",
    "GitHub check “ci / slow” failed. It did not hold the merge.",
  ];
  expect(await f.merge()).toEqual({ url, method: "merge", sha: "b".repeat(40), report });
  expect(f.decided).toEqual([
    {
      environmentId: "env-1",
      prUrl: url,
      headSha: sha,
      baseRef: "main",
      origin: {
        kind: "coordinator",
        projectId: "project",
        coordinatorId: "coord",
        mode: "autonomous",
        request: "autonomous",
      },
    },
  ]);
  expect(f.updates).toEqual([{ prMergeReport: report }]);
  // A repeat reads the same answer from the receipt.
  expect(await f.merge()).toMatchObject({ report });
  expect(f.writes).toHaveLength(1);
});

test("with checks required, a failing or pending check refuses as before", async () => {
  for (const f of [
    withPipeline({ kind: "ready", report: [] }, true),
    // The setting turned on between the two reads.
    withPipeline({ kind: "checks-required" }),
  ]) {
    f.pull.mergeable_state = "unstable";
    await expect(f.merge()).rejects.toThrow("GitHub checks are failing or pending");
    expect(f.writes).toEqual([]);
  }
});

/** Finished `secondsAgo`, or still running, as GitHub's check runs say it. */
const checkRun = (name: string, secondsAgo: number | null) => ({
  id: name,
  name,
  status: secondsAgo === null ? "in_progress" : "completed",
  conclusion: secondsAgo === null ? null : "success",
  ...(secondsAgo === null
    ? {}
    : { completed_at: new Date(Date.now() - secondsAgo * 1_000).toISOString() }),
});

/** A merge whose checks change with each wait; `waits` holds how long each one took. */
function withChecks(rounds: unknown[][], requiresChecks = true) {
  const f = withPipeline({ kind: "ready", report: [] }, requiresChecks);
  const waits: number[] = [];
  let laneFree = false;
  f.hooks.route = (target) =>
    target.pathname.endsWith("/check-runs")
      ? Response.json({ check_runs: rounds[Math.min(waits.length, rounds.length - 1)] })
      : undefined;
  const merge = () =>
    mergeCoordinatorPr(f.context, caller, 42, f.fetchImpl, async (ms) => {
      waits.push(ms);
      await f.context.mergeDecisions!.lanes.run("acme/repo", async () => {
        laneFree = true;
      });
    });
  return { ...f, merge, waits, laneFree: () => laneFree };
}

test("a job that is not listed yet when the one before it passed holds the merge", async () => {
  const f = withChecks([[checkRun("build", 1)], [checkRun("build", 60), checkRun("test", null)]]);
  await expect(f.merge()).rejects.toThrow("failing or pending");
  expect(f.writes).toEqual([]);
  // Another pull request of the repository could merge during the wait.
  expect(f.laneFree()).toBe(true);
});

test("the wait after the last finished check ends by itself, and starts again when a job came", async () => {
  const alone = withChecks([[checkRun("build", 1)], [checkRun("build", 60)]]);
  expect(await alone.merge()).toMatchObject({ method: "merge" });
  expect(alone.writes).toHaveLength(1);
  expect(alone.waits).toHaveLength(1);
  expect(alone.waits[0]).toBeGreaterThan(CHECKS_SETTLE_MS - 10_000);
  expect(alone.waits[0]).toBeLessThanOrEqual(CHECKS_SETTLE_MS);

  // A second wait would outlast the tool call, so the call answers first and is repeated.
  const quick = withChecks([
    [checkRun("build", 1)],
    [checkRun("build", 60), checkRun("test", 1)],
    [checkRun("build", 120), checkRun("test", 60)],
  ]);
  await expect(quick.merge()).rejects.toThrow(
    /^Not merged yet: .*may not be listed yet.* repeating it is safe/,
  );
  expect(quick.waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(CHECKS_SETTLE_CALL_MS);
  expect([quick.waits.length, quick.writes.length]).toEqual([1, 0]);
  quick.waits.push(0);
  expect(await quick.merge()).toMatchObject({ method: "merge" });
  expect(quick.writes).toHaveLength(1);
});

test("a job found running holds the ready wake, then has the monitor read again", async () => {
  const start = (rounds: unknown[][]) => {
    const f = withChecks(rounds);
    f.follows.push({
      id: "follow",
      coordinatorId: "coord",
      kind: "pull-request",
      pullRequest: { source: "build-pipeline", prUrl: url },
    });
    const held = () => f.follows[0]?.pullRequest?.checksPendingAt;
    const refreshed: unknown[] = [];
    Object.assign(f.context.runtime, {
      prMonitor: {
        requestRefresh: async (environmentId: string) =>
          void refreshed.push([environmentId, held() !== undefined]),
      },
    });
    return { ...f, held, refreshed };
  };
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  const running = start([[checkRun("build", 1)], [checkRun("build", 60), checkRun("test", null)]]);
  await expect(running.merge()).rejects.toThrow("failing or pending");
  await settled();
  expect(running.held()).toBeString();
  // Held before the reading was asked for, so that reading is a later one.
  expect(running.refreshed).toEqual([["env-1", true]]);

  // A failed check is news of its own; nothing comes that would send the wake again.
  const failed = start([[{ ...checkRun("build", 60), conclusion: "failure" }]]);
  await expect(failed.merge()).rejects.toThrow("failing or pending");
  await settled();
  expect(failed.held()).toBeUndefined();
  expect(failed.refreshed).toEqual([]);
});

test("no wait without checks, long after them, or where checks do not decide", async () => {
  for (const f of [
    withChecks([[]]),
    withChecks([[checkRun("build", 60)]]),
    withChecks([[checkRun("build", 1)]], false),
  ]) {
    await f.merge();
    expect([f.waits.length, f.writes.length]).toEqual([0, 1]);
  }
});

test("a branch that is behind its base is refused with that reason", async () => {
  for (const requiresChecks of [true, false]) {
    const f = withChecks([[checkRun("build", 1)]], requiresChecks);
    f.pull.mergeable_state = "behind";
    await expect(f.merge()).rejects.toThrow("branch is behind main");
    expect([f.waits, f.writes]).toEqual([[], []]);
  }
});

test("a merge that needs tests first says they run by themselves, and a refusal says why", async () => {
  const logs = captureLogs();
  try {
    const testing = withPipeline({ kind: "testing", reason: "The tests are running." });
    await expect(testing.merge()).rejects.toThrow(
      "Not merged yet: The tests are running. Nothing needs to be done now: the affected tests run by themselves, so do not retry. You are woken when they end; merge it then.",
    );
    // Tests that wait for room start by themselves too, so it is no refusal.
    const held = withPipeline(HELD);
    await expect(held.merge()).rejects.toThrow(
      "Not merged yet: The machine is full. Nothing needs to be done now: the affected tests run by themselves, so do not retry. You are woken when they end; merge it then.",
    );
    expect(held.writes).toEqual([]);
    const failed = withPipeline({ kind: "refused", reason: "A test fails each time." });
    await expect(failed.merge()).rejects.toThrow("does not merge by itself: A test fails");
    expect([...testing.writes, ...failed.writes]).toEqual([]);
  } finally {
    logs.restore();
  }
});

test("GitHub still decides drafts, conflicts, requested changes and the branch's commit", async () => {
  const cases: Array<[string, (f: ReturnType<typeof withPipeline>) => void]> = [
    ["draft", (f) => void (f.pull.draft = true)],
    [
      "conflicts",
      (f) => void Object.assign(f.pull, { mergeable: false, mergeable_state: "dirty" }),
    ],
    [
      "changes",
      (f) =>
        void f.reviews.push({
          id: 1,
          state: "CHANGES_REQUESTED",
          user: { login: "reviewer" },
          author_association: "MEMBER",
          submitted_at: "2026-12-01T00:00:00Z",
        }),
    ],
  ];
  for (const [reason, change] of cases) {
    const f = withPipeline({ kind: "ready", report: [] });
    change(f);
    await expect(f.merge()).rejects.toThrow(new RegExp(reason, "i"));
    expect(f.writes).toEqual([]);
  }
  // A commit pushed after the decision is not the one that was decided on.
  const moved = withPipeline(() => {
    moved.pull.head.sha = "c".repeat(40);
    return { kind: "ready", report: [] };
  });
  await expect(moved.merge()).rejects.toThrow();
  expect(moved.writes).toEqual([]);
});

test("a merge blocked by branch protection names the required check", async () => {
  const f = withPipeline({ kind: "ready", report: [] });
  f.pull.mergeable_state = "blocked";
  f.hooks.route = (target) => {
    if (target.pathname.includes("/rules/branches/")) return Response.json([]);
    if (target.pathname.endsWith("/branches/main"))
      return Response.json({
        protection: { required_status_checks: { contexts: ["ci / slow", "ci / lint"] } },
      });
    return failingChecks(target.pathname);
  };
  await expect(f.merge()).rejects.toThrow(
    "“ci / slow” failed; “ci / lint” did not run. Tell the user which they are; trying again does not help.",
  );
  expect(f.writes).toEqual([]);
});

test("it waits a moment while GitHub recomputes the pull request after another merge", async () => {
  const f = withPipeline({ kind: "ready", report: [] });
  let reads = 0;
  f.hooks.route = (target) => {
    if (!target.pathname.endsWith("/pulls/42")) return undefined;
    reads += 1;
    return reads < 3
      ? Response.json({ ...f.pull, mergeable: null, mergeable_state: "unknown" })
      : undefined;
  };
  expect(await f.merge()).toMatchObject({ method: "merge" });
  expect(f.writes).toHaveLength(1);
});

test("without its environment, the setting here decides alone and the report says so", async () => {
  const f = withPipeline({ kind: "refused", reason: "never asked" });
  f.environments.length = 0;
  f.pull.mergeable_state = "unstable";
  expect(await f.merge()).toMatchObject({
    report: [expect.stringContaining("no pipeline or Multi Review results were found")],
  });
  expect(f.decided).toEqual([]);
});

test("a pull request on a machine that cannot answer keeps needing its checks", async () => {
  const logs = captureLogs();
  try {
    const f = withPipeline({ kind: "ready", report: [] });
    f.environments.length = 0;
    f.follows.push({
      id: "follow",
      kind: "pull-request",
      coordinatorId: "coord",
      nodeId: "bk_other",
      resourceId: "env-9",
      pullRequest: { source: "build-pipeline", prUrl: url },
    } as never);
    f.pull.mergeable_state = "unstable";
    await expect(f.merge()).rejects.toThrow("GitHub checks are failing or pending");
    f.pull.mergeable_state = "clean";
    expect(await f.merge()).not.toHaveProperty("report");
  } finally {
    logs.restore();
  }
});

test("a merge GitHub refuses leaves no report behind", async () => {
  const f = withPipeline({ kind: "ready", report: ["Test gap: The installer."] });
  f.hooks.putAnswer = () => {
    Object.assign(f.pull, { state: "open", merged: false, merge_commit_sha: null });
    Object.assign(f.pull, { merged_by: null, merged_at: null });
    return Response.json({ message: "Base branch was modified" }, { status: 405 });
  };
  await expect(f.merge()).rejects.toThrow();
  expect(f.updates).toEqual([
    { prMergeReport: ["Test gap: The installer."] },
    { prMergeReport: null },
  ]);
  // Refused before it is sent, a merge writes none at all.
  const changed = withPipeline(() => {
    changed.config.authorizedMerge = "on-request";
    return { kind: "ready", report: ["Test gap: The installer."] };
  });
  await expect(changed.merge()).rejects.toThrow();
  expect(changed.writes).toEqual([]);
  expect(changed.updates.filter((change) => change.prMergeReport !== null)).toEqual([]);
});

test("a pull request this coordinator may not merge starts no tests and no writes", async () => {
  const f = withPipeline({ kind: "ready", report: [] });
  f.pipelines.length = 0;
  f.follows.push({
    id: "follow",
    kind: "pull-request",
    coordinatorId: "coord",
    pullRequest: {
      source: "create-pr",
      prUrl: url,
      publication: { tabId: "pr", requestedAt: new Date().toISOString() },
    },
  });
  f.pull.user = { login: "someone-else" };
  await expect(f.merge()).rejects.toThrow("opened by another GitHub account");
  expect(f.decided).toEqual([]);
  expect([...f.writes, ...f.updates]).toEqual([]);
});

test("checks that cannot be read hold a merge only where checks decide", async () => {
  const unreadable = (target: URL) =>
    target.pathname.endsWith("/check-runs")
      ? Response.json({ message: "Forbidden" }, { status: 403 })
      : undefined;
  const f = withPipeline({ kind: "ready", report: [] });
  f.hooks.route = unreadable;
  expect(await f.merge()).toMatchObject({
    report: ["GitHub's checks could not be read. They did not hold the merge."],
  });
  const strict = withPipeline({ kind: "ready", report: [] }, true);
  strict.hooks.route = unreadable;
  await expect(strict.merge()).rejects.toThrow();
  expect(strict.writes).toEqual([]);
});

/**
 * The pull request's environment is on another machine, whose own registered
 * commands answer. `interfere` runs before each of them and may throw.
 */
function onAnotherMachine(
  decision: MergeDecision,
  options: {
    interfere?: (command: string, call: number) => void;
    available?: boolean;
    requiresChecks?: boolean;
    row?: Record<string, unknown>;
  } = {},
) {
  const f = withPipeline({ kind: "refused", reason: "never asked here" }, true);
  f.environments.length = 0;
  f.follows.push({
    id: "follow",
    kind: "pull-request",
    coordinatorId: "coord",
    nodeId: "bk_worker",
    resourceId: "env-9",
    pullRequest: { source: "build-pipeline", prUrl: url },
  } as never);
  const handlers = new Map<string, CommandHandler>();
  registerControllerWorkflowCommands(
    registrarFrom((name, handler) => handlers.set(name, handler)),
    { commands: new Map() },
  );
  const lanes = new MergeLanes();
  const asked: Record<string, unknown>[] = [];
  const worker = {
    storage: { getEnvironment: async (id: string) => ({ id, projectId: "p-worker", prUrl: url }) },
    mergeDecisions: {
      lanes,
      requiresChecks: async () => options.requiresChecks === true,
      decide: async (input: Record<string, unknown>) => {
        asked.push(input);
        return decision;
      },
    },
  } as unknown as CommandContext;
  const routed: string[] = [];
  Object.assign(f.context, {
    nodes: {
      status: async () => ({ nodeId: "bk_here", mode: "command" }),
      link: () => null,
    },
    nodePortal: {
      summaries: async () => ({
        nodes: [
          {
            nodeId: "bk_worker",
            available: options.available ?? true,
            view: { displayName: "Build box" },
            projects: [{ ref: { projectId: "p-worker" }, repositoryHint: "github.com/acme/repo" }],
            environments: [{ ref: { environmentId: "env-9" }, ...options.row }],
          },
        ],
      }),
      invokeOnNode: async (input: { command: string; args: Record<string, unknown> }) => {
        // What the search for the pull request's environments reads.
        if (input.command === "get_environment_snapshots")
          return {
            outcome: "ok",
            result: [
              {
                id: "env-9",
                projectId: "p-worker",
                branch: "feature",
                prUrl: url,
                prState: "open",
              },
            ],
          };
        routed.push(input.command);
        options.interfere?.(input.command, routed.length);
        return { outcome: "ok", result: await handlers.get(input.command)!(input.args, worker) };
      },
    },
  });
  /** Whether that machine's own merges of the repository can go on. */
  const laneFree = async () => {
    let ran = false;
    const next = lanes.run("acme/repo", async () => void (ran = true));
    await Bun.sleep(0);
    const free = ran;
    lanes.stop();
    await next;
    return free;
  };
  return { ...f, asked, routed, laneFree };
}

test("another machine's pipeline decides, and keeps its own merges waiting until this one is through", async () => {
  const f = onAnotherMachine({ kind: "ready", report: ["Test gap: The installer."] });
  f.pull.mergeable_state = "unstable";
  f.hooks.route = (target) => failingChecks(target.pathname);
  expect(await f.merge()).toMatchObject({
    sha: "b".repeat(40),
    report: [
      "Test gap: The installer.",
      "GitHub check “ci / slow” failed. It did not hold the merge.",
    ],
  });
  expect(f.asked).toEqual([
    {
      environmentId: "env-9",
      prUrl: url,
      headSha: sha,
      baseRef: "main",
      origin: {
        kind: "remote-coordinator",
        at: expect.any(String),
        request: "coord:autonomous",
      },
    },
  ]);
  expect(f.routed).toEqual(["prepare_controller_merge", "finish_controller_merge"]);
  expect(f.writes).toHaveLength(1);
  expect(await f.laneFree()).toBe(true);
});

test("an On request merge names the user's request, here and on another machine", async () => {
  for (const [machine, name] of [
    [withPipeline, ""],
    [onAnotherMachine, "coord:"],
  ] as const) {
    const f = machine({ kind: "ready", report: [] });
    f.config.authorizedMerge = "on-request";
    const own = f.conversation.requestedMerges![0]!.requestedAt;
    await f.merge();
    const asked = "asked" in f ? (f.asked as { origin: unknown }[]) : f.decided;
    expect(asked.map((input) => input.origin)).toEqual([
      expect.objectContaining({ request: `${name}${own}` }),
    ]);
  }
});

test("another machine's tests or refusal hold the merge there", async () => {
  const logs = captureLogs();
  try {
    const testing = onAnotherMachine({ kind: "testing", reason: "The tests are running." });
    await expect(testing.merge()).rejects.toThrow("Not merged yet: The tests are running.");
    const refused = onAnotherMachine({ kind: "refused", reason: "A test fails each time." });
    await expect(refused.merge()).rejects.toThrow("does not merge by itself: A test fails");
    expect([...testing.writes, ...refused.writes]).toEqual([]);
    expect([await testing.laneFree(), await refused.laneFree()]).toEqual([true, true]);
  } finally {
    logs.restore();
  }
});

test("only a machine that needs its checks, or does not know the question, leaves it to them", async () => {
  const logs = captureLogs();
  try {
    const machines = [
      onAnotherMachine({ kind: "checks-required" }, { requiresChecks: true }),
      onAnotherMachine(
        { kind: "ready", report: [] },
        {
          interfere: (command) => {
            throw new Error(unknownBackendCommandMessage(command));
          },
        },
      ),
    ];
    for (const f of machines) {
      f.pull.mergeable_state = "unstable";
      await expect(f.merge()).rejects.toThrow("GitHub checks are failing or pending");
      expect(f.routed).toEqual(["prepare_controller_merge"]);
      f.pull.mergeable_state = "clean";
      expect(await f.merge()).not.toHaveProperty("report");
    }
  } finally {
    logs.restore();
  }
});

test("a lost answer is asked again, and never falls back to the checks", async () => {
  const logs = captureLogs();
  try {
    const recovered = onAnotherMachine(
      { kind: "ready", report: [] },
      {
        interfere: (_command, call) => {
          if (call === 1) throw new Error("connection lost");
        },
      },
    );
    expect(await recovered.merge()).toMatchObject({ report: [] });
    const silent = onAnotherMachine(
      { kind: "ready", report: [] },
      {
        interfere: () => {
          throw new Error("connection lost");
        },
      },
    );
    await expect(silent.merge()).rejects.toThrow("Not merged yet: Build box did not say");
    expect(silent.routed).toHaveLength(3);
    expect(silent.writes).toEqual([]);
  } finally {
    logs.restore();
  }
});

test("an unreachable machine that decides by its pipeline holds the merge", async () => {
  const logs = captureLogs();
  try {
    const off = onAnotherMachine(
      { kind: "ready", report: [] },
      { available: false, row: { prRequireChecks: false } },
    );
    await expect(off.merge()).rejects.toThrow("cannot be reached");
    expect([...off.routed, ...off.writes]).toEqual([]);
    const unknown = onAnotherMachine({ kind: "ready", report: [] }, { available: false });
    expect(await unknown.merge()).not.toHaveProperty("report");
  } finally {
    logs.restore();
  }
});

// --- A user's request that outlives its message (On request) ---------------

const updated = "e".repeat(40);

/** On request, with this machine's environment and merge check for the PR. */
function requested(decision: MergeDecision | (() => MergeDecision)) {
  const f = withPipeline(decision);
  f.config.authorizedMerge = "on-request";
  const checks: Record<string, unknown>[] = [];
  Object.assign(f.context.storage, { mergeChecks: { getMergeCheck: () => checks.at(-1) ?? null } });
  /** Anything but the user starts the next turn; only what waits is left of the request. */
  const wake = () => {
    f.conversation.lastTurnOrigin = "mail";
    f.conversation.lastTurnStartedAt = new Date(Date.now() + 1).toISOString();
  };
  return { ...f, checks, wake, requests: () => f.conversation.requestedMerges ?? [] };
}

const TESTING: MergeDecision = { kind: "testing", reason: "The affected tests are running." };
const HELD: MergeDecision = { kind: "refused", reason: "The machine is full.", cause: "held" };

test("a merge postponed for tests keeps the user's request until it is done", async () => {
  for (const postponed of [TESTING, HELD]) {
    let decision: MergeDecision = postponed;
    const f = requested(() => decision);
    await expect(f.merge()).rejects.toThrow("user's request stays");
    expect(f.requests()).toMatchObject([{ url, headSha: sha, waiting: true }]);
    expect(f.followed).toMatchObject([
      { ...caller, environmentId: "env-1", prUrl: url, source: "create-pr" },
    ]);
    // A follow it makes is never evidence for an Autonomous merge.
    expect(f.followed[0]).not.toHaveProperty("publication");
    f.wake();
    decision = { kind: "ready", report: [] };
    expect(await f.merge()).toMatchObject({ url });
    expect(f.writes).toHaveLength(1);
  }
});

test("Orkestrator's own update does not end a request, and the next one builds on it", async () => {
  let decision: MergeDecision = TESTING;
  const f = requested(() => decision);
  await expect(f.merge()).rejects.toThrow("merge it then without asking again");
  f.wake();
  f.checks.push({ prUrl: url, mergedFrom: sha, headSha: updated });
  f.pull.head.sha = updated;
  await expect(f.merge()).rejects.toThrow("merge it then without asking again");
  expect(f.requests()).toMatchObject([{ headSha: updated, waiting: true }]);
  const second = "f".repeat(40);
  f.checks.push({ prUrl: url, mergedFrom: updated, headSha: second });
  f.pull.head.sha = second;
  decision = { kind: "ready", report: [] };
  expect(await f.merge()).toMatchObject({ url });
  expect(f.writes).toEqual([{ merge_method: "merge", sha: second }]);
});

test("a request ends when somebody else changes the commits or the base branch", async () => {
  const commit = requested(TESTING);
  await expect(commit.merge()).rejects.toThrow("Not merged yet");
  commit.wake();
  commit.checks.push({ prUrl: url, mergedFrom: sha, headSha: updated });
  commit.pull.head.sha = "d".repeat(40);
  await expect(commit.merge()).rejects.toThrow("changed this pull request's commits");
  expect(commit.requests()).toEqual([]);
  // Nothing was tested or pushed for the change nobody asked to merge.
  expect(commit.decided).toHaveLength(1);
  commit.pull.head.sha = sha;
  await expect(commit.merge()).rejects.toThrow("direct user");

  const base = requested(TESTING);
  await expect(base.merge()).rejects.toThrow("Not merged yet");
  base.pull.base = { repo, ref: "release" };
  await expect(base.merge()).rejects.toThrow("another branch than when the user asked");
  expect(base.requests()).toEqual([]);
  expect([...commit.writes, ...base.writes]).toEqual([]);
});

test("a commit pushed after the user asked, or right before the write, is not merged", async () => {
  const f = fixture();
  f.pull.head.sha = updated;
  await expect(f.merge()).rejects.toThrow("changed this pull request's commits");
  expect(f.writes).toEqual([]);
  // The first reads still saw the commit the user asked for.
  const late = fixture();
  late.hooks.afterReviews = () => {
    if (late.hooks.reviewsRead === 1) late.pull.head.sha = updated;
  };
  await expect(late.merge()).rejects.toThrow();
  expect(late.hooks.reviewsRead).toBeGreaterThan(0);
  expect(late.writes).toEqual([]);
});

test("a request taken back during the last read stops the merge", async () => {
  const f = fixture();
  let ended: unknown;
  f.hooks.afterReviews = async () => {
    if (f.hooks.reviewsRead === 2) ended = await cancelMergeRequest(f.context.storage, caller, url);
  };
  await expect(f.merge()).rejects.toThrow("ended before the merge was sent to GitHub");
  expect(ended).toBe(true);
  expect(f.writes).toEqual([]);
});

test("taking a request back is refused once the merge is on its way", async () => {
  const f = fixture();
  let answer: unknown;
  f.hooks.putAnswer = async () => {
    answer = await cancelMergeRequest(f.context.storage, caller, url).catch(
      (error: Error) => error.message,
    );
    return Response.json({ merged: true, sha: "b".repeat(40) });
  };
  expect(await f.merge()).toMatchObject({ url });
  expect(answer).toContain("already sent to GitHub");
  expect(f.conversation.requestedMerges).toEqual([]);
  // Afterwards there is nothing left to take back.
  expect(await cancelMergeRequest(f.context.storage, caller, url)).toBe(false);
});

test("failed tests end a request; another refusal leaves it to its turn", async () => {
  const failed = requested({ kind: "refused", reason: "A test fails.", cause: "failed" });
  await expect(failed.merge()).rejects.toThrow("A test fails.");
  expect(failed.requests()).toEqual([]);
  const other = requested({ kind: "refused", reason: "Others merge first." });
  await expect(other.merge()).rejects.toThrow("Others merge first.");
  expect(other.requests()).toHaveLength(1);
  other.wake();
  await expect(other.merge()).rejects.toThrow("direct user");
});

test("a waiting request ends after 24 hours, and with the setting", async () => {
  const f = requested(TESTING);
  await expect(f.merge()).rejects.toThrow("Not merged yet");
  f.config.authorizedMerge = "off";
  await expect(f.merge()).rejects.toThrow("Off");
  f.config.authorizedMerge = "on-request";
  f.conversation.requestedMerges = f
    .requests()
    .map((item) => ({ ...item, requestedAt: new Date(Date.now() - 24 * 3_600_000).toISOString() }));
  await expect(f.merge()).rejects.toThrow("direct user");
});

test("a request that ended while its tests started is not brought back", async () => {
  const f = requested(() => {
    f.conversation.requestedMerges = [];
    return TESTING;
  });
  await expect(f.merge()).rejects.toThrow("the user's request ended, so ask them then");
  expect(f.requests()).toEqual([]);
  expect(f.followed).toEqual([]);
});

test("a refusal names wordings for one and for several pull requests", async () => {
  const f = fixture();
  f.conversation.requestedMerges = undefined;
  const refusal = await f.merge().catch((error: Error) => error.message);
  expect(refusal).toContain("“Merge PR #42”");
  expect(refusal).toContain("“Merge PR #7, #8 and #9” or “Merge them all”");
});

test("another machine's own update keeps the request; what it cannot say does not end it", async () => {
  const attempt = async (row: Record<string, unknown>, available = true) => {
    const f = onAnotherMachine({ kind: "ready", report: [] }, { row, available });
    f.config.authorizedMerge = "on-request";
    f.pull.head.sha = updated;
    const answer = await f.merge().then(
      () => "merged",
      (error: Error) => error.message,
    );
    return { answer, requests: f.conversation.requestedMerges, asked: f.asked.length };
  };
  const result = { source: "merge-check", checkId: "check", headSha: updated };
  expect(
    await attempt({ prPipelineResult: { ...result, status: "passed", mergedFrom: sha } }),
  ).toMatchObject({ answer: "merged" });
  // Still testing, or not reachable: it may be Orkestrator's own commit.
  for (const unknown of [
    await attempt({ prPipelineResult: { ...result, status: "running", headSha: sha } }),
    await attempt({ prPipelineResult: { ...result, status: "failed", held: true, headSha: sha } }),
    await attempt({}, false),
  ]) {
    expect(unknown).toMatchObject({ requests: [{ headSha: sha }], asked: 0 });
    expect(unknown.answer).toContain("The user's request stays.");
  }
  // An older machine does not relay its own update: the user is asked again.
  expect(await attempt({ prPipelineResult: { ...result, status: "passed" } })).toMatchObject({
    answer: expect.stringContaining("changed this pull request's commits"),
    requests: [],
    asked: 0,
  });
});

test("tests on another machine keep the request and follow the pull request there", async () => {
  const f = onAnotherMachine(TESTING);
  f.config.authorizedMerge = "on-request";
  await expect(f.merge()).rejects.toThrow("merge it then without asking again");
  expect(f.conversation.requestedMerges).toMatchObject([{ waiting: true }]);
  expect(f.followed).toMatchObject([{ environmentId: "env-9", nodeId: "bk_worker" }]);
  const held = onAnotherMachine(HELD);
  held.config.authorizedMerge = "on-request";
  await expect(held.merge()).rejects.toThrow("merge it then without asking again");
  expect(held.conversation.requestedMerges).toMatchObject([{ waiting: true }]);
});
