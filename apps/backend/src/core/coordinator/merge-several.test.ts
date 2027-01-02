/**
 * Merging several pull requests with one message, end to end: a user's message
 * is admitted by the native agent service, the stored permission is checked by
 * the merge, and GitHub, the agent and the merge decision are fakes.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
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
import { cancelMergeRequest } from "./merge-permissions.js";
import { CoordinatorRequestFlights } from "./request-flights.js";

type Hook = () => Promise<unknown>;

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
let notices: { state: string; body: string; deliveredAt: string }[];
let merged: number[];
/** Run while the session is prepared, GitHub is read, or a merge is decided. */
let during: { preparation?: Hook; read?: Hook; decision?: Hook };
let requestCount = 0;

function startService() {
  provider = createProviderStub("codex", {
    createSession: async () => {
      await during.preparation?.();
      return "provider-session";
    },
  });
  service = new NativeAgentService(storage, refusingInvoke, {
    provider: async () => provider.provider,
    beginCoordinatorTurn: () => () => undefined,
    coordinatorDelegationAvailable: async () => true,
    readMergeTarget: async (link) => {
      await during.read?.();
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
  during = {};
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
      decide: async (input: { prUrl: string }) => {
        await during.decision?.();
        return (
          decisions.get(Number(input.prUrl.split("/").at(-1))) ?? { kind: "ready", report: [] }
        );
      },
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

/** The backend starts again on the same data. */
async function restart() {
  await service.shutdown();
  storage = await createStorage(dataDir);
  storage.deliveredWorkflowNotices = async () => notices;
  context = {
    ...context,
    storage,
    runtime: { coordinatorRequests: new CoordinatorRequestFlights() },
  } as unknown as CommandContext;
  startService();
}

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
  /** Taken back right before it reaches the agent. */
  withdrawn?: boolean;
  recovery?: boolean;
  input?: Record<string, unknown>;
}
/** Sends one prompt to the coordinator and answers what the agent was sent. */
async function send(
  prompt: string,
  { mail = false, recovery = false, withdrawn = false, input = {} }: Turn = {},
) {
  requestCount += 1;
  await (
    service as unknown as {
      dispatchPromptInternal(
        input: Record<string, unknown>,
        prepare: unknown,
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
    withdrawn ? async () => ({ dispatch: true, stillEligible: () => false }) : undefined,
    false,
    mail,
    recovery,
  );
  return provider.send.mock.calls.at(-1)?.[1] ?? "";
}
const user = (prompt: string) => send(prompt, { input: { userInteraction: true } });
/** The newest turn finished, as an observer of its outcome records it. */
const endTurn = async () => {
  const session = (await storage.listNativeAgentSessions()).find(
    (item) => item.environmentId === RUNTIME,
  );
  (
    service as unknown as { settleArtifactTurn(session: unknown, requestId: string): void }
  ).settleArtifactTurn(session, `request-${requestCount}`);
};
const setMode = (authorizedMerge: "off" | "on-request" | "autonomous") =>
  storage.patchRepositorySettings(projectId, { authorizedMerge });
const requests = async () =>
  (await storage.coordinators.getCoordinatorWorkspace(projectId))!.conversations[0]!
    .requestedMerges ?? [];
const reportReady = (...numbers: number[]) =>
  notices.push(
    ...numbers.map((number) => ({
      state: "pr-ready",
      deliveredAt: new Date(0).toISOString(),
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
  await endTurn();
  await user("How is the other work going?");
  await restart();
  // The wake that ends the tests: neither it nor the restart extends the time.
  const wake = await send("The pull request is ready.", { mail: true });
  expect(wake).toContain("Merge requests that wait for tests: PR #8.");
  expect(await requests()).toEqual([asked!]);
  decisions.delete(8);
  expect(await mergeEach(8)).toEqual(["merged"]);
  // It waits no more, and a repeated call only reads the same answer again.
  expect(await requests()).toEqual([]);
  expect(await mergeEach(8)).toEqual(["merged"]);
  expect(merged).toEqual([8]);
  expect(await user("What is next?")).not.toContain("wait for tests");
});

test("a request that does not wait ends with its turn, and with a restart", async () => {
  await user("Merge PR #7 and #8");
  expect(await mergeEach(7)).toEqual(["merged"]);
  await endTurn();
  expect(await mergeEach(8)).toEqual([expect.stringContaining("direct user")]);
  await restart();
  expect(await mergeEach(8)).toEqual([expect.stringContaining("direct user")]);
  // Also when the restart is what cut the turn off.
  await user("Merge PR #8");
  await restart();
  expect(await requests()).toHaveLength(1);
  expect(await mergeEach(8)).toEqual([expect.stringContaining("direct user")]);
  expect(merged).toEqual([7]);
});

test("the first try of each goes in the order of the message", async () => {
  decisions.set(7, TESTING);
  await user("Merge PR #7 and #9");
  expect(await mergeEach(9)).toEqual([
    expect.stringContaining("Call github_write kind merge for #7 first"),
  ]);
  // A wait counts as a try, so it does not hold up the next one.
  expect(await mergeEach(7, 9)).toEqual([
    expect.stringContaining("merge it then without asking again"),
    "merged",
  ]);
});

test("calls at the same time still merge in the order of the message", async () => {
  await user("Merge PR #7 and #9");
  await Promise.all([mergeEach(9), mergeEach(7)]);
  expect(merged[0]).toBe(7);
  expect(await mergeEach(9)).toEqual(["merged"]);
  expect(merged).toEqual([7, 9]);
});

test("a late answer about an earlier request changes nothing about a newer one", async () => {
  decisions.set(8, TESTING);
  await user("Merge PR #8");
  const newer = "f".repeat(40);
  during.decision = async () => {
    during.decision = undefined;
    await cancelMergeRequest(storage, caller(), url(8));
    pulls.get(8)!.head = newer;
    await user("Merge PR #8");
  };
  expect(await mergeEach(8)).toEqual([expect.stringContaining("request ended, so ask them")]);
  const after = await requests();
  expect(after).toMatchObject([{ url: url(8), headSha: newer }]);
  expect(after[0]).not.toHaveProperty("waiting");
});

test("a wait nobody can be woken for says to try again", async () => {
  decisions.set(8, TESTING);
  await user("Merge PR #8");
  const follow = spyOn(storage.coordinators, "followCoordinatorPullRequest").mockRejectedValue(
    new Error("store unavailable"),
  );
  const [answer] = await mergeEach(8);
  expect(follow).toHaveBeenCalled();
  expect(answer).toContain("Call github_write kind merge again in a few minutes");
  expect(answer).not.toContain("You are woken");
  expect(await requests()).toMatchObject([{ url: url(8), waiting: true }]);
  // The next turn says the same: the request stays, and no wake is promised.
  await endTurn();
  const next = await user("How is the other work going?");
  expect(next).toContain("You are not woken for PR #8: call github_write kind merge again");
  expect(next).not.toContain("you are woken when each can merge");
  expect(await requests()).toMatchObject([{ url: url(8), waiting: true }]);
  // Once the follow can be set up, the turn after that promises the wake.
  follow.mockRestore();
  await mergeEach(8);
  await endTurn();
  expect(await user("And now?")).toContain("Nothing needs to be done now for PR #8");
  decisions.delete(8);
  expect(await mergeEach(8)).toEqual(["merged"]);
});

test("a wait follows the pull request as its environment spells it", async () => {
  const spelled = url(8).replace("acme/repo", "Acme/Repo");
  const environment = (await storage.loadEnvironments()).find((item) => item.prUrl === url(8))!;
  await storage.updateEnvironment(environment.id, { prUrl: spelled });
  decisions.set(8, TESTING);
  await user("Merge PR #8");
  await mergeEach(8);
  expect(await storage.coordinators.listCoordinatorWorkflowAssociations(projectId)).toMatchObject([
    { resourceId: environment.id, pullRequest: { prUrl: spelled } },
  ]);
});

test("a pull request reported while the message was being sent is not part of “all”", async () => {
  reportReady(7);
  during.preparation = async () => {
    await Bun.sleep(5);
    notices.push({
      state: "pr-ready",
      deliveredAt: new Date().toISOString(),
      body: `Ready.\n- Pull request: ${url(9)}\n`,
    });
  };
  await user("Merge them all");
  expect(notices).toHaveLength(2);
  expect((await requests()).map((request) => request.url)).toEqual([url(7)]);
});

test("the coordinator can take a request back, and nothing brings it back", async () => {
  decisions.set(8, TESTING);
  await user("Merge PR #8");
  await mergeEach(8);
  expect(await cancelMergeRequest(storage, caller(), url(8))).toBe(true);
  expect(await cancelMergeRequest(storage, caller(), url(8))).toBe(false);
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

test("a request stays ended when removing it failed as the setting changed", async () => {
  decisions.set(8, TESTING);
  await user("Merge PR #8");
  await mergeEach(8);
  const write = spyOn(storage.coordinators, "mutateCoordinatorWorkspace").mockRejectedValueOnce(
    new Error("store unavailable"),
  );
  await setMode("off");
  write.mockRestore();
  await setMode("on-request");
  // Still stored, but from a period that is over.
  expect(await requests()).toHaveLength(1);
  decisions.delete(8);
  expect(await mergeEach(8)).toEqual([expect.stringContaining("direct user")]);
  expect(await user("What is next?")).not.toContain("wait for tests");
});

test("a setting that changes while GitHub is read leaves the message without a request", async () => {
  during.read = async () => {
    during.read = undefined;
    await setMode("off");
    await setMode("on-request");
  };
  await user("Merge PR #7");
  expect(await requests()).toEqual([]);
  expect(await mergeEach(7)).toEqual([expect.stringContaining("direct user")]);
});

/** Runs `work` right after the next turn was admitted, before it is sent. */
function afterAdmission(work: Hook) {
  const mutate = storage.coordinators.mutateCoordinatorWorkspace.bind(storage.coordinators);
  const write = spyOn(storage.coordinators, "mutateCoordinatorWorkspace").mockImplementation(
    async (...args) => {
      write.mockRestore();
      const result = await mutate(...args);
      await work();
      return result;
    },
  );
}

test("a send that is taken back gives back only what still counts", async () => {
  await user("Merge PR #7");
  const asked = await requests();
  // Nothing happened meanwhile: the turn it interrupted has its request again.
  await send("A wake.", { mail: true, withdrawn: true });
  expect(await requests()).toEqual(asked);
  afterAdmission(async () => {
    await setMode("off");
    await setMode("on-request");
  });
  await send("A wake.", { mail: true, withdrawn: true });
  expect(await requests()).toEqual([]);
  expect(await mergeEach(7)).toEqual([expect.stringContaining("direct user")]);

  decisions.set(8, TESTING);
  await user("Merge PR #8");
  await mergeEach(8);
  afterAdmission(() => cancelMergeRequest(storage, caller(), url(8)));
  await send("A wake.", { mail: true, withdrawn: true });
  expect(await requests()).toEqual([]);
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

test("a file beside the instruction permits nothing, and the merge says so", async () => {
  const files = { userInteraction: true, attachments: [{ path: "notes.txt" }] };
  expect(await send("Merge PR #7", { input: files })).toContain("A file was attached");
  expect(await requests()).toEqual([]);
  const [answer] = await mergeEach(7);
  expect(answer).toContain("A file was attached to the merge instruction");
  expect(answer).not.toContain("direct user message");
  expect(merged).toEqual([]);
});

test("a prompt refused while the bridge is replaced makes, ends and replaces no request", async () => {
  decisions.set(8, TESTING);
  await user("Merge PR #7 and #8");
  await mergeEach(7, 8);
  await user("Merge PR #9");
  // One that waits and one of the turn that runs now.
  const before = await requests();
  expect(before.map((request) => request.url).toSorted()).toEqual([url(8), url(9)]);
  const looking = Promise.withResolvers<boolean>();
  const lookup = spyOn(service, "hasObservedLiveWork").mockReturnValue(looking.promise);
  const replacement = (
    service as unknown as { replaceBridgeForWiderPolicy(input: object): Promise<void> }
  ).replaceBridgeForWiderPolicy({
    environmentId: RUNTIME,
    agent: "codex",
    logicalSessionKey: "coordinator-coord:main",
  });
  const sends = provider.send.mock.calls.length;
  const read = mock(async () => undefined);
  during.read = read;
  for (const prompt of ["Merge PR #7", "Merge PR #8", "What is next?"])
    await expect(user(prompt)).rejects.toThrow("replacement in progress");
  expect(read).not.toHaveBeenCalled();
  expect(provider.send.mock.calls.length).toBe(sends);
  expect(await requests()).toEqual(before);
  // The running turn keeps what its own message asked for.
  expect(await mergeEach(9)).toEqual(["merged"]);
  looking.resolve(true);
  await expect(replacement).rejects.toThrow("turn is running");
  lookup.mockRestore();
  // Once it is over, a new message is admitted and counts again.
  pulls.get(7)!.state = "open";
  await user("Merge PR #7");
  expect(read).toHaveBeenCalled();
  expect((await requests()).map((request) => request.url)).toContain(url(7));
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
  await restart();
  expect(await mergeEach(7)).toEqual([expect.stringContaining("direct user")]);
  // The conversation goes on, and one pull request can be asked for as before.
  await user("Merge PR #7");
  expect(await mergeEach(7)).toEqual(["merged"]);
  expect(
    (await storage.coordinators.getCoordinatorWorkspace(projectId))!.conversations[0],
  ).not.toHaveProperty("requestedMergeUrl", url(7));
});
