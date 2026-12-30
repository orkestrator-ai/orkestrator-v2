/**
 * Merging several pull requests with one message, end to end: a user's message
 * is admitted by the native agent service, the stored permission is checked by
 * the merge, and GitHub, the agent and the merge decision are fakes.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_WORKSPACE_VERSION,
  coordinatorRuntimeId,
  stripCoordinatorContext,
} from "@orkestrator/protocol/coordinator";
import { PROVIDER_FAILURE_RETRY_ID_PREFIX } from "@orkestrator/protocol/provider-failures";
import type { CommandContext } from "../commands/index.js";
import { MergeLanes, type MergeDecision } from "../merge-decisions/index.js";
import { MergeReports } from "../merge-decisions/reports.js";
import {
  createProviderStub,
  createStorage,
  refusingInvoke,
} from "../native-agent/service-projection-test-support.js";
import { NativeAgentService } from "../native-agent/service.js";
import { createEnvironment, createProject, type StorageService } from "../storage/service.js";
import { mergeCoordinatorPr } from "./authorized-merge.js";
import { dropMergeRequest } from "./merge-permissions.js";
import { CoordinatorRequestFlights } from "./request-flights.js";

const RUNTIME = coordinatorRuntimeId("coord", "main");
const url = (number: number) => `https://github.com/acme/repo/pull/${number}`;
const shaOf = (number: number) => number.toString(16).padStart(40, "0");

let dataDir: string;
let storage: StorageService;
let service: NativeAgentService;
let projectId: string;
let provider: ReturnType<typeof createProviderStub>;
let context: CommandContext;
let pulls: Map<number, { state: string; head: string; base: string }>;
let decisions: Map<number, MergeDecision>;
let notices: { state: string; body: string }[];
let merged: number[];
let requestCount = 0;

function startService() {
  provider = createProviderStub("codex");
  service = new NativeAgentService(storage, refusingInvoke, {
    provider: async () => provider.provider,
    beginCoordinatorTurn: () => () => undefined,
    coordinatorDelegationAvailable: async () => true,
    readMergeTarget: async (link) => {
      const pull = pulls.get(Number(link.split("/").at(-1)));
      return pull
        ? {
            state: pull.state === "open" ? "open" : "closed",
            headSha: pull.head,
            baseBranch: pull.base,
          }
        : null;
    },
  });
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-merge-several-"));
  storage = await createStorage(dataDir);
  await storage.updateGlobalConfig({
    ...(await storage.loadConfig()).global,
    useHostGitHubCredentials: false,
    githubToken: "fixture-only",
  });
  const checkout = path.join(dataDir, "checkout");
  await fs.mkdir(checkout);
  const project = await storage.addProject(
    createProject("https://github.com/acme/repo.git", checkout),
  );
  projectId = project.id;
  await storage.patchRepositorySettings(projectId, { authorizedMerge: "on-request" });
  const now = new Date(0).toISOString();
  await storage.coordinators.mutateCoordinatorWorkspace(projectId, () => ({
    version: COORDINATOR_WORKSPACE_VERSION,
    id: "coord",
    projectId,
    executionPolicy: COORDINATOR_EXECUTION_POLICY,
    lifecycleState: "ready",
    conversations: [
      {
        id: "main",
        role: "main",
        tabId: "coordinator-tab",
        logicalSessionKey: "coordinator-coord:main",
        agent: "codex",
        title: "Coordinator",
        createdAt: now,
        mailboxIncarnationId: "incarnation",
      },
    ],
    selectedConversationId: "main",
    repositoryContextRevision: 1,
    createdAt: now,
    updatedAt: now,
  }));
  pulls = new Map();
  decisions = new Map();
  notices = [];
  merged = [];
  for (const number of [7, 8, 9]) {
    pulls.set(number, { state: "open", head: shaOf(number), base: "main" });
    await storage.addEnvironment({
      ...createEnvironment(projectId, { name: `env-${number}` }),
      prUrl: url(number),
      prState: "open",
    });
  }
  storage.deliveredWorkflowNotices = async () => notices;
  context = {
    storage,
    runtime: { coordinatorRequests: new CoordinatorRequestFlights() },
    mergeDecisions: {
      lanes: new MergeLanes(),
      reports: new MergeReports(storage),
      requiresChecks: async () => false,
      decide: async (input: { prUrl: string }) =>
        decisions.get(Number(input.prUrl.split("/").at(-1))) ?? { kind: "ready", report: [] },
    },
  } as unknown as CommandContext;
  startService();
});

afterEach(async () => {
  await service.shutdown();
  await fs.rm(dataDir, { recursive: true, force: true });
});

const repo = { full_name: "acme/repo" };
const github = (async (input, init) => {
  const { pathname } = new URL(String(input));
  if (pathname === "/user") return Response.json({ login: "viewer" });
  if (pathname === "/repos/acme/repo")
    return Response.json({ permissions: { push: true }, allow_squash_merge: false });
  const number = Number(/\/pulls\/(\d+)/.exec(pathname)?.[1]);
  const pull = pulls.get(number);
  if (init?.method === "PUT" && pull) {
    merged.push(number);
    pull.state = "closed";
    return Response.json({ merged: true, sha: "b".repeat(40) });
  }
  if (pathname.endsWith("/reviews")) return Response.json([]);
  if (pathname.endsWith("/check-runs")) return Response.json({ check_runs: [] });
  if (pathname.endsWith("/status")) return Response.json({ statuses: [] });
  if (!pull) throw new Error(`Unexpected GitHub path ${pathname}`);
  return Response.json({
    number,
    state: pull.state,
    draft: false,
    mergeable: true,
    mergeable_state: "clean",
    user: { login: "viewer" },
    created_at: new Date().toISOString(),
    base: { repo, ref: pull.base },
    head: { repo, sha: pull.head },
  });
}) as typeof fetch;

const caller = () => ({ projectId, coordinatorId: "coord", conversationId: "main" });
/** What the coordinator hears for each merge it tries. */
const mergeEach = async (...numbers: number[]) => {
  const results: string[] = [];
  for (const number of numbers)
    results.push(
      await mergeCoordinatorPr(context, caller(), number, github, async () => {}).then(
        () => "merged",
        (error: Error) => error.message,
      ),
    );
  return results;
};

interface Turn {
  mail?: boolean;
  recovery?: boolean;
  input?: Record<string, unknown>;
}
/** Sends one prompt to the coordinator and answers what the agent was sent. */
async function send(prompt: string, { mail = false, recovery = false, input = {} }: Turn = {}) {
  requestCount += 1;
  await (
    service as unknown as {
      dispatchPromptInternal(
        input: Record<string, unknown>,
        prepare: undefined,
        ambiguous: boolean,
        mail: boolean,
        recovery: boolean,
      ): Promise<unknown>;
    }
  ).dispatchPromptInternal(
    {
      environmentId: RUNTIME,
      agent: "codex",
      logicalSessionKey: "coordinator-coord:main",
      requestId: `request-${requestCount}`,
      prompt,
      ...input,
    },
    undefined,
    false,
    mail,
    recovery,
  );
  return provider.send.mock.calls.at(-1)?.[1] ?? "";
}
const user = (prompt: string) => send(prompt, { input: { userInteraction: true } });
const requests = async () =>
  (await storage.coordinators.getCoordinatorWorkspace(projectId))!.conversations[0]!
    .requestedMerges ?? [];
const reportReady = (...numbers: number[]) =>
  notices.push(
    ...numbers.map((number) => ({
      state: "pr-ready",
      body: `Ready.\n- Pull request: ${url(number)}\n`,
    })),
  );

const TESTING: MergeDecision = { kind: "testing", reason: "The affected tests are running." };

test("one message merges each pull request it names, in that turn and no other", async () => {
  const sent = await user("Merge PR #7, #8 and #9");
  expect(sent).toContain("the user asked to merge PR #7, PR #8, PR #9,");
  // The transcript still shows only what the user typed.
  expect(stripCoordinatorContext(sent)).toContain("Merge PR #7, #8 and #9");
  expect(stripCoordinatorContext(sent)).not.toContain("Merge permission");
  expect(await mergeEach(7, 8)).toEqual(["merged", "merged"]);
  await user("Thanks. What is next?");
  expect(await mergeEach(9)).toEqual([expect.stringContaining("direct user message")]);
  expect(merged).toEqual([7, 8]);
});

test("one request as before still works, and nothing it does not name merges", async () => {
  await user("Merge PR #7");
  expect(await mergeEach(8, 7)).toEqual([expect.stringContaining("direct user"), "merged"]);
});

test("all merges exactly the open ones that were reported ready", async () => {
  for (const prompt of ["Merge them all", "Yes to all, merge please"]) {
    notices = [];
    merged = [];
    for (const pull of pulls.values()) pull.state = "open";
    pulls.get(8)!.state = "closed";
    reportReady(7, 8);
    await user(prompt);
    expect((await requests()).map((request) => request.url)).toEqual([url(7)]);
    expect(await mergeEach(9)).toEqual([expect.stringContaining("direct user")]);
  }
  expect(await mergeEach(7)).toEqual(["merged"]);
});

test("a count that differs merges nothing and names the ready ones", async () => {
  reportReady(7, 8);
  expect(await user("Merge all three")).toContain("reported ready to merge here: PR #7, PR #8.");
  expect(await requests()).toEqual([]);
  expect(await mergeEach(7, 8)).toHaveLength(2);
  expect(merged).toEqual([]);
});

test("a refusal or a wait for one does not stop the others", async () => {
  decisions.set(7, { kind: "refused", reason: "A test fails.", cause: "failed" });
  decisions.set(8, TESTING);
  await user("Merge PR #7, #8 and #9");
  expect(await mergeEach(7, 8, 9)).toEqual([
    expect.stringContaining("A test fails."),
    expect.stringContaining("merge it then without asking again"),
    "merged",
  ]);
  expect((await requests()).filter((request) => request.waiting)).toMatchObject([{ url: url(8) }]);
});

test("a postponed merge outlives other turns, mail and a restart, and then merges once", async () => {
  decisions.set(8, TESTING);
  await user("Merge PR #8");
  await mergeEach(8);
  const [asked] = await requests();
  await user("How is the other work going?");
  await service.shutdown();
  storage = await createStorage(dataDir);
  storage.deliveredWorkflowNotices = async () => notices;
  context = { ...context, storage };
  startService();
  // The wake that ends the tests: neither it nor the restart extends the time.
  const wake = await send("The pull request is ready.", { mail: true });
  expect(wake).toContain("Merge requests that wait for tests: PR #8.");
  expect(await requests()).toEqual([asked!]);
  decisions.delete(8);
  expect(await mergeEach(8)).toEqual(["merged"]);
});

test("the coordinator can take a request back, and nothing brings it back", async () => {
  decisions.set(8, TESTING);
  await user("Merge PR #8");
  await mergeEach(8);
  expect(await dropMergeRequest(storage, caller(), url(8))).toBe(true);
  expect(await dropMergeRequest(storage, caller(), url(8))).toBe(false);
  decisions.delete(8);
  await send("The pull request is ready.", { mail: true });
  expect(await mergeEach(8)).toEqual([expect.stringContaining("direct user")]);
});

test("leaving On request ends every request, also when it is turned on again", async () => {
  decisions.set(8, TESTING);
  await user("Merge PR #8 and #9");
  await mergeEach(8);
  await storage.patchRepositorySettings(projectId, { authorizedMerge: "autonomous" });
  await storage.patchRepositorySettings(projectId, { authorizedMerge: "on-request" });
  expect(await requests()).toEqual([]);
  // Another setting of the project ends nothing.
  await user("Merge PR #9");
  await storage.patchRepositorySettings(projectId, { prBaseBranch: "main" });
  expect(await requests()).toHaveLength(1);
});

const SOURCES: [string, () => Turn][] = [
  ["an agent or a caller without user interaction", () => ({})],
  ["a worker's mail, a wake or a timer", () => ({ mail: true, input: { userInteraction: true } })],
  ["the recovery of a turn", () => ({ recovery: true, input: { userInteraction: true } })],
  [
    "a resend after a sign-in",
    () => ({ input: { userInteraction: true, signInResendOf: `request-${requestCount}` } }),
  ],
  [
    "a retry after a failure",
    () => {
      // The failure it retries is not what this test is about.
      const { promptDispatch } = service as unknown as {
        promptDispatch: { isCurrentProviderFailure: () => Promise<boolean> };
      };
      promptDispatch.isCurrentProviderFailure = async () => true;
      const requestId = `${PROVIDER_FAILURE_RETRY_ID_PREFIX}${requestCount}`;
      return { input: { userInteraction: true, requestId } };
    },
  ],
  [
    "a message with an attachment",
    () => ({ input: { userInteraction: true, attachments: [{ path: "notes.txt" }] } }),
  ],
];

test.each(SOURCES)("%s grants and extends nothing", async (_source, turn) => {
  decisions.set(8, TESTING);
  await user("Merge PR #8");
  await mergeEach(8);
  const before = await requests();
  reportReady(7, 9);
  for (const prompt of ["Merge PR #7", "Merge PR #8", "Merge them all"]) {
    // It really reached the agent, so nothing but the permission check held it back.
    expect(await send(prompt, turn())).toContain(prompt);
    expect(await requests()).toEqual(before);
  }
  expect(await mergeEach(7, 9)).toEqual([
    expect.stringContaining("direct user"),
    expect.stringContaining("direct user"),
  ]);
});

test("a restart grants nothing to the turn it interrupts or to an older record", async () => {
  // What an older version stored for a request.
  await storage.coordinators.mutateCoordinatorWorkspace(projectId, (workspace) => ({
    ...workspace!,
    conversations: workspace!.conversations.map((conversation) => ({
      ...conversation,
      lastTurnOrigin: "user" as const,
      lastTurnStartedAt: "2026-12-30T10:00:00.000Z",
      requestedMergeUrl: url(7),
    })),
  }));
  storage = await createStorage(dataDir);
  storage.deliveredWorkflowNotices = async () => notices;
  context = { ...context, storage };
  await service.shutdown();
  startService();
  expect(await mergeEach(7)).toEqual([expect.stringContaining("direct user")]);
  // The conversation goes on, and one pull request can be asked for as before.
  await user("Merge PR #7");
  expect(await mergeEach(7)).toEqual(["merged"]);
  expect(
    (await storage.coordinators.getCoordinatorWorkspace(projectId))!.conversations[0],
  ).not.toHaveProperty("requestedMergeUrl", url(7));
});
