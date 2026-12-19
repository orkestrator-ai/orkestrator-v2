import { expect, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { buildCoordinatorRules } from "@orkestrator/protocol/coordinator-context";
import type { CommandContext } from "../commands/index.js";
import { mergeCoordinatorPr } from "./authorized-merge.js";
import { CoordinatorRequestFlights } from "./request-flights.js";
import { requestedProjectMerge } from "./merge-request.js";

const caller = { projectId: "project", coordinatorId: "coord", conversationId: "main" };
const url = "https://github.com/acme/repo/pull/42";
const sha = "a".repeat(40);
const repo = { full_name: "acme/repo" };
function fixture() {
  const config = { authorizedMerge: "on-request" as string | undefined };
  const conversation = { role: "main", id: "main", lastTurnOrigin: "user", requestedMergeUrl: url };
  const follows: {
    kind: string;
    coordinatorId: string;
    pullRequest: { source: string; prUrl: string };
  }[] = [];
  const pipelines: unknown[] = [];
  let receipt: unknown;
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
          : { claimed: true, receipt: { createdAt: "now" } },
      releaseCoordinatorActionReceipt: async () => {},
      completeCoordinatorActionReceipt: async (_id: string, _request: string, value: unknown) => {
        receipt = value;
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
  const pull = {
    number: 42,
    state: "open",
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    base: { repo, ref: "main" },
    head: { repo, sha },
  };
  const reviews: unknown[] = [];
  const statuses: unknown[] = [];
  const writes: unknown[] = [];
  const fetchImpl = (async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === "PUT") {
      expect(path).toBe("/repos/acme/repo/pulls/42/merge");
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ merged: true, sha: "b".repeat(40) });
    }
    if (path.endsWith("/42")) return Response.json(pull);
    if (path.endsWith("/reviews")) return Response.json(reviews);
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
test("autonomous requires this exact PR's publication, not a resolve or watch", async () => {
  for (const source of ["create-pr", "multi-review", "build-pipeline"]) {
    const f = fixture();
    f.config.authorizedMerge = "autonomous";
    f.conversation.lastTurnOrigin = "mail";
    const follow = { source: "resolve-conflicts", prUrl: url };
    f.follows.push({ coordinatorId: "coord", kind: "pull-request", pullRequest: follow });
    await expect(f.merge()).rejects.toThrow("raised");
    if (source === "build-pipeline")
      f.pipelines.push({
        projectId: "project",
        snapshot: { phase: "complete", shippedPullRequestUrl: url },
      });
    else follow.source = source;
    expect((await f.merge()).url).toBe(url);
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
