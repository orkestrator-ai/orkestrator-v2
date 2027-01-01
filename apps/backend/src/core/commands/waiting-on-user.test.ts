import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isBuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import { APP_VERSION } from "../constants.js";
import {
  closeEnvironmentCleanupStorage,
  environmentCleanupLedger,
  MAX_ENVIRONMENT_CLEANUP_ATTEMPTS,
} from "../environments/cleanup-ledger.js";
import { listUnfinishedDeletions } from "../environments/unfinished-deletions.js";
import type { CommandContext } from "./context.js";
import { WAITING_SINCE_UNKNOWN, listWaitingOnUser } from "./waiting-on-user.js";

let dataDir: string;
beforeAll(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), "ork-waiting-"));
});
afterAll(async () => {
  closeEnvironmentCleanupStorage();
  await rm(dataDir, { recursive: true, force: true });
});

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString();
const ms = (minute: number) => Date.UTC(2026, 11, 1, 9, minute);

function environment(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    projectId: "app",
    name: `Env ${id}`,
    status: "running",
    setupPhase: "ready",
    environmentType: "local",
    worktreePath: "/work",
    createdAt: at(0),
    ...extra,
  };
}

/** A pane layout with one native Claude tab per ID. */
function layout(tabIds: string[]) {
  return {
    root: {
      kind: "leaf",
      id: "root",
      tabs: tabIds.map((id) => ({
        id,
        type: "agent-native",
        nativeAgentData: { platform: "claude", isLocal: true, environmentId: "e", sessionId: "s" },
      })),
      activeTabId: tabIds[0] ?? null,
    },
  };
}

function request(
  id: string,
  kind: string,
  title: string,
  minute: number,
  extra: Record<string, unknown> = {},
) {
  return {
    version: 1,
    id,
    provider: "claude",
    kind,
    origin: "provider",
    sessionId: "s",
    state: "pending",
    revision: 1,
    presentation: {
      title,
      questions: kind === "question" ? [{ id: "q", prompt: title, secret: extra.secret }] : [],
    },
    createdAt: ms(minute),
    updatedAt: ms(minute),
    ...extra,
  };
}

function world(options: {
  environments?: unknown[];
  workspaces?: unknown[];
  /** Persisted records: the pipeline itself is each one's `snapshot`. */
  pipelines?: {
    record: {
      id: string;
      environmentId: string;
      updatedAt: string;
      snapshot: Record<string, unknown>;
    };
  }[];
  layouts?: Record<string, unknown>;
  activity?: Record<string, string>;
  requests?: Record<string, unknown[] | Error>;
  inline?: Record<string, { id: string; label: string; since: number }[]>;
  /** Sessions whose cached view shows a pending request. */
  cached?: Record<string, unknown[]>;
  prompts?: unknown[];
  credentials?: unknown[];
  cards?: unknown[];
  actions?: unknown[] | Error;
}) {
  const reads: string[] = [];
  const context = {
    storage: {
      getDataDir: () => dataDir,
      loadProjects: async () => [
        { id: "app", name: "App", gitUrl: "https://github.com/team/app.git" },
        { id: "quiet", name: "Quiet" },
        { id: "unasked", name: "Unasked" },
      ],
      loadEnvironments: async () => options.environments ?? [],
      getPaneLayout: async (id: string) => {
        const value = options.layouts?.[id] ?? null;
        if (value instanceof Error) throw value;
        return value;
      },
      listBuildPipelineSummaries: async (projectId: string) =>
        projectId === "app" ? (options.pipelines ?? []) : [],
      // As stored: a record without a snapshot is one no storage would answer.
      getBuildPipeline: async (id: string) => {
        const row = (options.pipelines ?? []).find(({ record }) => record.id === id);
        return row ? structuredClone(row.record) : null;
      },
      coordinators: { listCoordinatorWorkspaces: async () => options.workspaces ?? [] },
    },
    nativeAgents: {
      sessionInlineQuestions: (_env: string, _agent: string, key: string) => options.inline?.[key],
      cachedProjectionSnapshot: (_env: string, _agent: string, key: string) =>
        options.cached?.[key] ? { interactions: options.cached[key] } : null,
      sessionTurnActivitySnapshot: (_env: string, _agent: string, key: string) =>
        options.activity?.[key] ?? "idle",
      sessionPendingInteractions: async ({ logicalSessionKey }: { logicalSessionKey: string }) => {
        reads.push(logicalSessionKey);
        const found = options.requests?.[logicalSessionKey] ?? [];
        if (found instanceof Error) throw found;
        return found;
      },
    },
    humanPrompts: {
      list: ({ environmentIds }: { environmentIds: string[] }) =>
        (options.prompts ?? []).filter((prompt) =>
          environmentIds.includes((prompt as { environmentId: string }).environmentId),
        ),
    },
    credentials: {
      tabSnapshot: ({ environmentId }: { environmentId: string }) => ({
        requests: environmentId === "one" ? (options.credentials ?? []) : [],
      }),
    },
    richInteractions: {
      listForConversation: (environmentId: string) =>
        environmentId === "one" ? (options.cards ?? []) : [],
    },
    nodeCoordination: {
      actions: {
        list: async () => {
          if (options.actions instanceof Error) throw options.actions;
          return options.actions ?? [];
        },
      },
    },
  } as unknown as CommandContext;
  const read = (input: Partial<Parameters<typeof listWaitingOnUser>[0]> = {}) =>
    listWaitingOnUser({ projectIds: ["app"], ...input } as never, context);
  return { context, read, reads };
}

const coordinator = (extra: Record<string, unknown> = {}, conversation = {}) => ({
  id: "coord",
  projectId: "app",
  lifecycleState: "ready",
  conversations: [
    {
      id: "main",
      role: "main",
      title: "Planning",
      tabId: "main-tab",
      agent: "claude",
      logicalSessionKey: "coordinator-coord:main",
      ...conversation,
    },
  ],
  ...extra,
});

describe("what waits on the user on one machine", () => {
  test("lists agent questions and approvals with their place, title and start, longest waiting first", async () => {
    const { read } = world({
      environments: [environment("one")],
      layouts: { one: layout(["tab-1"]) },
      workspaces: [coordinator()],
      activity: { "env-one:tab-1": "waiting", "coordinator-coord:main": "waiting" },
      requests: {
        "env-one:tab-1": [request("r1", "command-approval", "Run the migration", 5)],
        "coordinator-coord:main": [
          request("r2", "question", "Which region?", 2),
          request("r3", "question", "Already answered", 1, { state: "answered" }),
          request("r4", "question", "Paste the private deploy key", 3, { secret: true }),
        ],
      },
    });
    const answer = await read();
    expect(answer.total).toBe(3);
    // A question that asks for a secret shows only its fixed label.
    expect(JSON.stringify(answer)).not.toContain("deploy key");
    expect(answer.items).toEqual([
      expect.objectContaining({
        projectId: "app",
        coordinator: "Planning",
        tabId: "main-tab",
        kind: "question",
        title: expect.stringContaining("Which region?"),
        since: at(2),
        blocking: true,
      }),
      expect.objectContaining({ coordinator: "Planning", kind: "question", since: at(3) }),
      expect.objectContaining({
        projectId: "app",
        environmentId: "one",
        environmentName: "Env one",
        tabId: "tab-1",
        kind: "approval",
        title: expect.stringContaining("Run the migration"),
        since: at(5),
      }),
    ]);
    expect(answer.projects).toEqual([
      {
        projectId: "app",
        found: true,
        repositoryHint: "github.com/team/app",
        count: 3,
        unreadable: [],
      },
    ]);
  });

  test("a deleted environment whose files could not be removed is listed until it is gone", async () => {
    const ledger = environmentCleanupLedger(dataDir);
    await ledger.record({
      version: 1,
      environmentId: "gone",
      environmentName: "Env gone",
      projectId: "app",
      recordedAt: at(1),
      projectPath: null,
      worktreePath: "/work/private-folder",
      branch: null,
      prMerged: false,
      createdFromCommit: null,
      baseBranches: [],
      containerId: null,
      retainedContainers: [],
      volumes: [],
      stateDirectories: [],
      pending: ["state-dirs"],
      attempts: MAX_ENVIRONMENT_CLEANUP_ATTEMPTS,
      attemptedVersions: [APP_VERSION],
      lastAttemptAt: at(7),
      lastError: null,
    });
    await ledger.fail("gone", "state-dirs", "EACCES", "permission-denied");
    const { read } = world({});
    const answer = await read();
    expect(answer.items).toEqual([
      {
        id: "unfinished-deletion:gone",
        projectId: "app",
        kind: "error",
        title: 'Environment "Env gone" was not fully deleted: Permission denied',
        since: at(7),
      },
    ]);
    expect((await read({ projectIds: ["quiet"] })).items).toEqual([]);
    await ledger.complete("gone", "state-dirs");
    expect((await read()).items).toEqual([]);
  });

  test("an old unfinished deletion is listed behind more than a hundred of another project", async () => {
    const ledger = environmentCleanupLedger(dataDir);
    const ids = Array.from({ length: 101 }, (_, index) => `gone-${index}`);
    for (const [index, environmentId] of ids.entries()) {
      await ledger.record({
        version: 1,
        environmentId,
        environmentName: environmentId,
        projectId: index === 0 ? "quiet" : "app",
        recordedAt: at(1),
        projectPath: null,
        worktreePath: null,
        branch: null,
        prMerged: false,
        createdFromCommit: null,
        baseBranches: [],
        containerId: null,
        retainedContainers: [],
        volumes: [],
        stateDirectories: [],
        pending: ["state-dirs"],
        attempts: MAX_ENVIRONMENT_CLEANUP_ATTEMPTS,
        attemptedVersions: [APP_VERSION],
        // The first is the oldest.
        lastAttemptAt: at(index),
        lastError: null,
      });
    }
    try {
      const { context, read } = world({});
      const told = await listUnfinishedDeletions(context);
      expect(told).toHaveLength(101);
      expect(told.at(-1)?.environmentId).toBe("gone-0");
      expect((await read({ projectIds: ["quiet"] })).items).toMatchObject([
        { id: "unfinished-deletion:gone-0", projectId: "quiet" },
      ]);
    } finally {
      for (const id of ids) await ledger.complete(id, "state-dirs");
    }
  });

  test("a waiting agent whose request cannot be read is still listed, and an unobserved one is unreadable", async () => {
    const { read } = world({
      environments: [environment("one"), environment("two", { providerSession: true })],
      layouts: { one: layout(["tab-1"]), two: new Error("corrupt layout") },
      workspaces: [coordinator({}, { providerSessionId: "p1" })],
      activity: { "env-one:tab-1": "waiting", "coordinator-coord:main": "unknown" },
      requests: { "env-one:tab-1": new Error("bridge is down") },
    });
    const answer = await read();
    expect(answer.items).toEqual([
      expect.objectContaining({ kind: "waiting", since: null, environmentId: "one" }),
    ]);
    expect(answer.projects[0]!.unreadable.toSorted()).toEqual([
      "environment Env two",
      'the coordinator conversation "Planning"',
    ]);
    // The provider error's own text goes nowhere.
    expect(JSON.stringify(answer)).not.toContain("bridge is down");
  });

  test("a session last seen holding a request is unreadable, not clear, when the request cannot be read", async () => {
    const held = [request("r1", "question", "Which region?", 2, { blocking: false })];
    const { read } = world({
      environments: [environment("one"), environment("two"), environment("three")],
      layouts: { one: layout(["tab-1"]), two: layout(["tab-2"]), three: layout(["tab-3"]) },
      activity: { "env-one:tab-1": "working", "env-two:tab-2": "idle", "env-three:tab-3": "idle" },
      cached: { "env-one:tab-1": held, "env-two:tab-2": held, "env-three:tab-3": held },
      // The third was answered since: a read that succeeds settles it.
      requests: { "env-one:tab-1": new Error("bridge is down"), "env-two:tab-2": held },
    });
    const answer = await read();
    expect(answer.items).toEqual([
      expect.objectContaining({ environmentId: "two", kind: "question", blocking: false }),
    ]);
    expect(answer.projects[0]!.unreadable).toEqual(["an agent in Env one"]);
  });

  test("each unanswered inline question is its own item, stable across pages", async () => {
    const { read } = world({
      environments: [environment("one")],
      layouts: { one: layout(["tab-1"]) },
      inline: {
        "env-one:tab-1": ["b", "a", "c"].map((id, index) => ({
          id,
          label: "Question for you",
          since: ms(index === 2 ? 4 : 3),
        })),
      },
    });
    const first = await read({ limit: 2 });
    expect(first.total).toBe(3);
    const last = first.items.at(-1)!;
    const second = await read({ limit: 2, after: { since: last.since!, id: last.id } });
    const items = [...first.items, ...second.items];
    expect(items.map((item) => item.id.split(":").at(-1))).toEqual(["a", "b", "c"]);
    expect(items.map((item) => item.since)).toEqual([at(3), at(3), at(4)]);
    expect(items[0]).toMatchObject({ kind: "question", blocking: false, tabId: "tab-1" });
  });

  test("an idle agent costs no provider read and lists nothing", async () => {
    const { read, reads } = world({
      environments: [environment("one")],
      layouts: { one: layout(["tab-1"]) },
      workspaces: [coordinator()],
    });
    expect(await read()).toMatchObject({ items: [], total: 0 });
    expect(reads).toEqual([]);
  });

  test("errors carry fixed titles, never the stored output", async () => {
    const secret = "fatal: token ghp_secret at /home/someone";
    const { read } = world({
      environments: [
        environment("setup", {
          status: "error",
          setupPhase: "failed",
          lifecycleError: secret,
          setupCompletedAt: at(3),
        }),
        environment("approval", { setupApprovalRequired: true }),
      ],
      workspaces: [coordinator({ lifecycleState: "error", lifecycleError: secret })],
      pipelines: [
        {
          record: {
            id: "p1",
            environmentId: "approval",
            updatedAt: at(4),
            snapshot: { phase: "failed", taskTitle: "Ship the importer", error: secret },
          },
        },
      ],
    });
    const answer = await read();
    expect(answer.items.map(({ kind, title }) => `${kind}: ${title}`).toSorted()).toEqual([
      "approval: Setup commands need your approval",
      "error: Build failed: Ship the importer",
      "error: Environment setup failed",
      "error: The project coordinator failed",
    ]);
    expect(JSON.stringify(answer)).not.toContain("ghp_secret");
  });

  test("a failed turn is listed as the alerts pane lists it", async () => {
    const failed = (id: string, extra: Record<string, unknown> = {}) =>
      environment(id, {
        hasUnreadWork: true,
        unreadReason: "agent_failed",
        unreadEnvironmentReason: "agent_failed",
        unreadEnvironmentFailureAt: at(2),
        ...extra,
      });
    const { read } = world({
      environments: [
        failed("tabless"),
        failed("tabbed", {
          unreadEnvironmentReason: undefined,
          unreadSessionEntries: [
            {
              sessionKey: "env-tabbed:one",
              reason: "agent_failed",
              activityAt: at(3),
              failureReason: "interrupted-update",
            },
          ],
        }),
        // Stopped since: only the unread marker is left.
        failed("stopped", { status: "stopped" }),
        failed("built", { unreadEnvironmentFailureSource: "build-pipeline" }),
        // The build's failure is listed as the build; the graph run's is still its own.
        failed("mixed", {
          unreadEnvironmentFailures: [
            { source: "build-pipeline", at: at(1) },
            { source: "graph-run", at: at(2) },
          ],
        }),
      ],
      pipelines: [
        {
          record: {
            id: "p2",
            environmentId: "mixed",
            updatedAt: at(5),
            snapshot: { phase: "failed", taskTitle: "Ship it too" },
          },
        },
        {
          record: {
            id: "p1",
            environmentId: "built",
            updatedAt: at(4),
            snapshot: { phase: "failed", taskTitle: "Ship it" },
          },
        },
      ],
    });
    const answer = await read();
    expect(answer.items.map(({ id, tabId, since, title }) => [id, tabId, since, title])).toEqual([
      ["failed:mixed", undefined, at(2), "Failed"],
      ["failed:tabless", undefined, at(2), "Failed"],
      ["failed:tabbed:one", "one", at(3), "Interrupted by an app update"],
      ["pipeline:p1", undefined, at(4), "Build failed: Ship it"],
      ["pipeline:p2", undefined, at(5), "Build failed: Ship it too"],
    ]);
  });

  test("a build stands for its own failure and never for another agent's", async () => {
    const failed = (id: string, extra: Record<string, unknown> = {}) =>
      environment(id, {
        hasUnreadWork: true,
        unreadReason: "agent_failed",
        unreadEnvironmentReason: "agent_failed",
        unreadEnvironmentFailureAt: at(5),
        ...extra,
      });
    const run = (environmentId: string, snapshot: Record<string, unknown>) => ({
      record: {
        id: environmentId,
        environmentId,
        updatedAt: at(1),
        snapshot: { taskTitle: environmentId, sessions: [], ...snapshot },
      },
    });
    const { read } = world({
      environments: [
        failed("paused"),
        failed("older"),
        failed("worker", {
          unreadEnvironmentReason: undefined,
          unreadSessionEntries: ["pipeline-worker:s1", "s2", "chat"].map((tab) => ({
            sessionKey: `env-worker:${tab}`,
            reason: "agent_failed",
            activityAt: at(5),
          })),
        }),
      ],
      pipelines: [
        run("paused", { phase: "paused", pauseCause: "supervisor" }),
        run("older", { phase: "failed" }),
        run("worker", { phase: "failed", sessions: [{ sessionKey: "s1" }, { sessionKey: "s2" }] }),
      ],
    });
    const answer = await read();
    expect(answer.items.map(({ id }) => id)).toEqual([
      "pipeline:older",
      "pipeline:paused",
      "pipeline:worker",
      "failed:older",
      "failed:paused",
      "failed:worker:chat",
    ]);
    expect(answer.projects[0]).toMatchObject({ count: 6 });
  });

  test("a failed build says the step it stopped in, from its whole record", async () => {
    const snapshot = {
      id: "p1",
      controller: "backend",
      taskId: "task-1",
      projectId: "app",
      environmentId: "one",
      environmentType: "local",
      agentType: "claude",
      phase: "failed",
      sessions: [],
      currentSessionIndex: -1,
      iteration: 0,
      maxIterations: 3,
      createdAt: at(1),
      taskTitle: "Ship it",
      taskSnapshot: {
        title: "Ship it",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        images: [],
      },
      backendRevision: 1,
      error: "token ghp_secret was refused",
      failureContext: { phase: "verifying", kind: "stage-transition" },
    };
    // A snapshot that is not a whole pipeline is not read for a reason.
    expect(isBuildPipeline(snapshot)).toBe(true);
    const { read } = world({
      environments: [environment("one")],
      pipelines: [{ record: { id: "p1", environmentId: "one", updatedAt: at(4), snapshot } }],
    });
    const answer = await read();
    expect(answer.items.map(({ title }) => title)).toEqual([
      "Build failed in the Verify step: Ship it",
    ]);
    expect(JSON.stringify(answer)).not.toContain("ghp_secret");
  });

  test("a failure without a tab says why, as the environment's row does", async () => {
    const failed = (id: string, extra: Record<string, unknown>) =>
      environment(id, {
        hasUnreadWork: true,
        unreadReason: "agent_failed",
        unreadEnvironmentReason: "agent_failed",
        unreadEnvironmentFailureAt: at(3),
        ...extra,
      });
    const reviewSession = (minute: number) => ({
      sessionKey: "multi-review:review-1:interactive",
      reason: "agent_failed",
      activityAt: at(minute),
      failureReason: "interrupted-update",
    });
    const build = { source: "build-pipeline", at: at(3), reason: "step-verify" };
    const review = { source: "multi-review", at: at(2), reason: "review:tests-failed" };
    const pipeline = (environmentId: string) => ({
      record: {
        id: `p-${environmentId}`,
        environmentId,
        updatedAt: at(5),
        snapshot: { phase: "failed", taskTitle: environmentId },
      },
    });
    const { read } = world({
      environments: [
        failed("review", { unreadEnvironmentFailures: [{ ...review, at: at(3) }] }),
        failed("build", { unreadEnvironmentFailures: [build] }),
        failed("session", {
          unreadEnvironmentFailures: [build],
          unreadSessionEntries: [reviewSession(4)],
        }),
        // The build stands for its own failure; the older review's is still listed.
        failed("both", { unreadEnvironmentFailures: [review, build] }),
        failed("both-session", {
          unreadEnvironmentFailures: [build],
          unreadSessionEntries: [reviewSession(1)],
        }),
      ],
      pipelines: [pipeline("both"), pipeline("both-session")],
    });
    const titles = Object.fromEntries((await read()).items.map(({ id, title }) => [id, title]));
    expect(titles).toEqual({
      "failed:review": "Review failed: tests failed",
      "failed:build": "Build failed in the Verify step",
      "failed:session": "Interrupted by an app update",
      "failed:both": "Review failed: tests failed",
      "failed:both-session": "Interrupted by an app update",
      "pipeline:p-both": "Build failed: both",
      "pipeline:p-both-session": "Build failed: both-session",
    });
  });

  test("a build is listed once, only while its newest run needs the user", async () => {
    const run = (id: string, environmentId: string, snapshot: Record<string, unknown>) => ({
      record: { id, environmentId, updatedAt: at(1), snapshot: { taskTitle: id, ...snapshot } },
    });
    const { read } = world({
      environments: [
        environment("retried"),
        environment("merged", { prState: "merged" }),
        environment("paused"),
      ],
      pipelines: [
        run("old", "retried", { phase: "failed" }),
        run("new", "retried", { phase: "building" }),
        run("done", "merged", { phase: "failed" }),
        run("held", "paused", { phase: "paused", pauseCause: "supervisor" }),
        run("gone", "deleted-environment", { phase: "failed" }),
      ],
    });
    expect((await read()).items.map((item) => item.title)).toEqual(["Build paused: held"]);
  });

  test("shell prompts, credential requests, cards and coordinator requests are included without their contents", async () => {
    const { read } = world({
      environments: [environment("one")],
      prompts: [
        {
          id: "s1",
          environmentId: "one",
          tabId: "shell",
          prompt: { kind: "device-code", text: "Enter WXYZ-1234", code: "WXYZ-1234" },
          since: ms(1),
        },
      ],
      credentials: [
        { id: "c1", state: "pending", label: "Deploy key", createdAt: ms(2), expiresAt: Infinity },
        { id: "c2", state: "pending", label: "Expired", createdAt: ms(2), expiresAt: 1 },
      ],
      cards: [
        {
          request: {
            interactionId: "i1",
            origin: "agent",
            state: "open",
            submissions: 0,
            actions: [{}],
            title: "Pick a layout",
            createdAt: at(3),
          },
        },
      ],
      actions: [
        {
          requestId: "a1",
          kind: "delete-environment",
          createdAt: at(4),
          requestedBy: { projectId: "app" },
        },
        {
          requestId: "a2",
          kind: "delete-environment",
          createdAt: at(4),
          requestedBy: { projectId: "unasked" },
        },
      ],
    });
    const answer = await read();
    expect(answer.items.map(({ kind, title }) => `${kind}: ${title}`)).toEqual([
      "question: A command is waiting for you to enter a device code",
      "approval: Credential request: Deploy key",
      "question: Pick a layout",
      "approval: Approve deleting an environment",
    ]);
    expect(JSON.stringify(answer)).not.toContain("WXYZ");
  });

  test("a coordinator that stopped, or said that everything left needs the user, is one item", async () => {
    const standingInstruction = {
      id: "i1",
      text: "Build everything.",
      summary: "Everything",
      savedAt: at(1),
      sourceTurnStartedAt: at(1),
    };
    const told = async (standingWake: Record<string, unknown>, extra = {}) =>
      (
        await world({
          workspaces: [
            coordinator(
              {},
              {
                lastTurnStartedAt: at(2),
                standingInstruction,
                standingWake: { instructionId: "i1", attempts: 3, ...standingWake },
                ...extra,
              },
            ),
          ],
        }).read()
      ).items.map(({ kind, title }) => `${kind}: ${title}`);
    const stopped = { stopped: { at: at(3), reason: "no-new-work", wakes: 3 } };
    expect(await told(stopped)).toEqual([
      "waiting: The coordinator stopped. It was woken 3 times and started no new work.",
    ]);
    expect(
      await told({ needsUser: { turn: at(2), at: at(3), text: "Merge the ready ones." } }),
    ).toEqual(["waiting: Everything left needs you: Merge the ready ones."]);
    expect(await told({})).toEqual([]);
    // The user wrote to it since.
    expect(await told(stopped, { lastUserTurnStartedAt: at(4) })).toEqual([]);
  });

  test("an unreadable approval store is named under every project", async () => {
    const { read } = world({ actions: new Error("locked") });
    const answer = await read({ projectIds: ["app", "quiet"] });
    expect(answer.projects.map((project) => project.unreadable)).toEqual([
      ["coordinator approval requests"],
      ["coordinator approval requests"],
    ]);
  });

  test("titles are one bounded line", async () => {
    const { read } = world({
      environments: [environment("one")],
      inline: {
        "env-one:tab-1": [{ id: "q", label: `Choose\n\u001b[31m${"x".repeat(900)}`, since: ms(1) }],
      },
      layouts: { one: layout(["tab-1"]) },
    });
    const [item] = (await read()).items;
    expect(Array.from(item!.title)).toHaveLength(200);
    expect(item!.title).toStartWith("Choose [31mxxx");
    expect(item).toMatchObject({ kind: "question", blocking: false });
  });

  test("pages through every item with the total on each page, and never reports the home workspace", async () => {
    const environments = Array.from({ length: 7 }, (_, index) =>
      environment(`e${index}`, {
        setupApprovalRequired: true,
        // Two share a time and two have none, so the ID breaks each tie.
        setupCompletedAt: index < 5 ? at(Math.max(1, index)) : undefined,
      }),
    );
    const { read } = world({ environments });
    const seen: string[] = [];
    let after: { since: string; id: string } | null = null;
    for (;;) {
      const page: Awaited<ReturnType<typeof read>> = await read({
        projectIds: ["app", ORKESTRATOR_WORKSPACE_ID, "missing"],
        after,
        limit: 3,
      });
      expect(page.total).toBe(7);
      expect(page.projects).toEqual([
        expect.objectContaining({ projectId: "app", found: true, count: 7 }),
        { projectId: "missing", found: false, count: 0, unreadable: [] },
      ]);
      seen.push(...page.items.map((item) => item.environmentId!));
      const last = page.items.at(-1);
      if (!last) break;
      after = { since: last.since ?? WAITING_SINCE_UNKNOWN, id: last.id };
    }
    expect(seen).toEqual(["e0", "e1", "e2", "e3", "e4", "e5", "e6"]);
  });
});
