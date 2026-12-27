import { describe, expect, test } from "bun:test";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import type { ScheduledJob } from "@orkestrator/protocol/scheduled-jobs";
import { ScheduledJobStore } from "../scheduled-jobs/store.js";
import { buildPipelineStatus } from "./build-pipeline-status.js";
import { readCoordinatorPendingWork, type CoordinatorPendingStorage } from "./pending-work.js";
import { multiReviewStatus } from "./status-wakes.js";

const NOW = Date.parse("2026-12-27T12:00:00.000Z");
const AT = "2026-12-27T11:50:00.000Z";

interface World {
  builds?: Record<string, unknown>;
  reviews?: Record<string, unknown>;
  runs?: Record<string, unknown>;
  jobs?: Partial<ScheduledJob>[];
  scheduling?: boolean;
  statusWakes?: "off" | "settled" | "stages";
  authorizedMerge?: "off" | "on-request" | "autonomous";
  suborks?: number;
}

function association(
  kind: string,
  resourceId: string,
  overrides: Partial<CoordinatorWorkflowAssociation> = {},
) {
  return {
    id: `association-${kind}-${resourceId}`,
    coordinatorId: "coordinator-1",
    projectId: "project-1",
    kind,
    resourceId,
    requestId: `request-${resourceId}`,
    createdAt: AT,
    ...overrides,
  } as CoordinatorWorkflowAssociation;
}

const told = (key: string, notifiedAt = AT) => ({ statusNotice: { key, notifiedAt } });
const snapshot = (value: unknown) => (value ? ({ snapshot: value } as never) : null);

function read(workflows: CoordinatorWorkflowAssociation[], world: World = {}) {
  const storage = {
    loadConfig: async () => ({
      global: {
        agentMessaging: { enabled: true, coordinatorStatusWakes: world.statusWakes ?? "settled" },
        experimentalScheduling: world.scheduling ?? true,
      },
      repositories: { "project-1": { authorizedMerge: world.authorizedMerge } },
    }),
    getBuildPipeline: async (id: string) => snapshot(world.builds?.[id]),
    getMultiReviewWorkflow: async (id: string) => snapshot(world.reviews?.[id]),
    graphRuns: { getGraphRun: async (id: string) => world.runs?.[id] ?? null },
    scheduledJobStore: () =>
      Object.assign(Object.create(ScheduledJobStore.prototype), {
        list: ({ ownerKey }: { ownerKey: string }) =>
          ownerKey === "coordinator:coordinator-1" ? (world.jobs ?? []) : [],
      }),
    coordinators: {},
  } as unknown as CoordinatorPendingStorage;
  return readCoordinatorPendingWork(
    storage,
    workflows,
    { coordinatorId: "coordinator-1", projectId: "project-1", suborks: world.suborks },
    NOW,
  );
}

const nothing = { pending: {}, stopped: {}, quiet: {}, readyPullRequests: 0 };

describe("readCoordinatorPendingWork", () => {
  test("counts only this coordinator's live records", async () => {
    const builds = { p: { phase: "building" } };
    const live = association("build-pipeline", "p");
    expect((await read([live], { builds })).pending).toEqual({ builds: 1 });
    for (const over of [
      { coordinatorId: "coordinator-2" },
      { terminalNotifiedAt: AT },
      { pending: true },
      { remoteGoneAt: AT },
      { nodeRelease: { at: AT, reason: "forgotten" as const } },
    ])
      expect(await read([{ ...live, ...over }], { builds })).toEqual(nothing);
    // A record whose pipeline is gone wakes nobody, and an unknown kind is skipped.
    expect(await read([live])).toEqual(nothing);
    expect(await read([association("newer-kind", "x")])).toEqual(nothing);
  });

  test("a paused build is not a wake once its pause was told", async () => {
    const paused = { phase: "paused", pauseCause: "supervisor", error: "Provider failed" };
    const key = buildPipelineStatus(paused, "p")!.key;
    const builds = { p: paused, user: { phase: "paused", pauseCause: "user" } };
    expect((await read([association("build-pipeline", "p")], { builds })).pending).toEqual({
      builds: 1,
    });
    const result = await read(
      [association("build-pipeline", "p", told(key)), association("build-pipeline", "user")],
      { builds },
    );
    expect(result).toEqual({ ...nothing, stopped: { builds: 2 } });
  });

  test("a review counts while it runs, and not once it waits for a decision", async () => {
    const ready = { phase: "ready", consolidatedReport: { issues: [{ severity: "P1" }] } };
    const key = multiReviewStatus(ready, "r")!.key;
    const running = { r: { phase: "reviewing", reviewers: [] } };
    expect((await read([association("multi-review", "r")], { reviews: running })).pending).toEqual({
      reviews: 1,
    });
    // Its report has just landed and the notice is on its way.
    expect(
      (await read([association("multi-review", "r")], { reviews: { r: ready } })).pending,
    ).toEqual({ reviews: 1 });
    expect(
      await read([association("multi-review", "r", told(key))], { reviews: { r: ready } }),
    ).toEqual(nothing);
    // Address Findings started after that report: it runs again.
    expect(
      (
        await read([association("multi-review", "r", told(key))], {
          reviews: { r: { phase: "addressing-findings" } },
        })
      ).pending,
    ).toEqual({ reviews: 1 });
    expect(
      (await read([association("multi-review", "r")], { reviews: { r: { phase: "paused" } } }))
        .stopped,
    ).toEqual({ reviews: 1 });
  });

  test("a review's PR session counts until its pull request is followed, or an hour passed", async () => {
    const clean = {
      phase: "ready",
      autoPr: true,
      consolidatedReport: { issues: [] },
      autoPrLaunch: { state: "launched", basis: "clean-review", tabId: "pr" },
    };
    const started = multiReviewStatus(clean, "r")!;
    expect(started.state).toBe("pr-started");
    const reviews = { r: clean };
    const review = association("multi-review", "r", told(started.key));
    expect((await read([review], { reviews })).pending).toEqual({ reviews: 1 });
    const follow = association("pull-request", "env-1", {
      pullRequest: { source: "multi-review", reviewAssociationId: review.id },
    });
    expect((await read([review, follow], { reviews })).pending).toEqual({ pullRequests: 1 });
    const old = association("multi-review", "r", told(started.key, "2026-12-27T10:00:00.000Z"));
    expect(await read([old], { reviews })).toEqual(nothing);
    const closed = association("multi-review", "r", {
      ...told(started.key.replace("pr-started", "pr-closed")),
    });
    expect(await read([closed], { reviews })).toEqual(nothing);
  });

  test("pull requests are told apart by what they wait for", async () => {
    const pr = (id: string, key?: string, follow: object = {}) =>
      association("pull-request", id, {
        ...(key ? told(`${key}:hash`) : {}),
        pullRequest: { source: "create-pr", ...follow },
      });
    const result = await read([
      pr("new"),
      pr("open", "open"),
      pr("ready", "ready"),
      pr("tested", "ready:check-1"),
      pr("conflicts", "conflicts"),
      pr("resolving", "conflicts", { resolve: { tabId: "t", requestedAt: AT } }),
      pr("failing", "checks-failed"),
      // Held for a reviewer: it wakes once the change request clears.
      pr("review", "ready", { reviewBlockedAt: AT }),
    ]);
    expect(result).toEqual({
      pending: { pullRequests: 4 },
      stopped: { pullRequests: 2 },
      quiet: {},
      readyPullRequests: 2,
    });
  });

  test("with status wakes off, reviews and pull requests are not counted on", async () => {
    const workflows = [
      association("build-pipeline", "p"),
      association("multi-review", "r"),
      association("pull-request", "env-1"),
    ];
    const world: World = {
      statusWakes: "off",
      builds: { p: { phase: "building" } },
      reviews: { r: { phase: "reviewing" } },
    };
    expect(await read(workflows, world)).toEqual({
      ...nothing,
      pending: { builds: 1 },
      quiet: { reviews: 1, pullRequests: 1 },
    });
    // Autonomous merge keeps its project's notices on.
    expect((await read(workflows, { ...world, authorizedMerge: "autonomous" })).pending).toEqual({
      builds: 1,
      reviews: 1,
      pullRequests: 1,
    });
  });

  test("work on another node counts by what was last told", async () => {
    const remote = (kind: string, id: string, key?: string) =>
      association(kind, id, { nodeId: "node-1", ...(key ? told(key) : {}) });
    const result = await read([
      remote("build-pipeline", "a"),
      remote("build-pipeline", "b", "paused:building:0:x"),
      remote("multi-review", "c", "stalled:x"),
      remote("multi-review", "d", "ready:x"),
    ]);
    expect(result.pending).toEqual({ builds: 1, reviews: 1 });
    expect(result.stopped).toEqual({ builds: 1, reviews: 1 });
  });

  test("graph runs, feature plans and suborks count too", async () => {
    const result = await read(
      [
        association("graph-run", "g"),
        association("graph-run", "gone"),
        association("feature-plan", "f"),
        association("feature-plan", "failed", told("failed:x")),
      ],
      {
        runs: { g: { status: "complete", usage: { agentSessions: 1, tokens: 1 } } },
        suborks: 2,
      },
    );
    expect(result.pending).toEqual({ graphRuns: 1, featurePlans: 1, suborks: 2 });
  });

  test("timers are this coordinator's active reminders, with the earliest named", async () => {
    const owner = {
      kind: "coordinator",
      projectId: "project-1",
      coordinatorId: "coordinator-1",
      conversationId: "conversation-1",
      role: "main",
    } as const;
    const remind = {
      kind: "action",
      action: "send_message",
      input: { toEnvironmentId: "coordinator", body: "Check" },
    } as const;
    const jobs: Partial<ScheduledJob>[] = [
      { owner, action: remind, state: "active", nextFireAt: "2026-12-27T15:00:00.000Z" },
      { owner, action: remind, state: "active", nextFireAt: "2026-12-27T13:00:00.000Z" },
      { owner, action: remind, state: "completed", nextFireAt: null },
      // It waits for an event, which may never come.
      { owner, action: remind, state: "active", nextFireAt: null },
      {
        owner,
        action: { kind: "prompt", environmentId: "env-1", tabId: "tab-1", prompt: "Go" },
        state: "active",
        nextFireAt: "2026-12-27T12:30:00.000Z",
      },
    ];
    expect(await read([], { jobs })).toEqual({
      ...nothing,
      pending: { timers: 2 },
      nextTimerAt: "2026-12-27T13:00:00.000Z",
      otherSchedules: 2,
    });
    // Nothing fires while scheduling is off.
    expect(await read([], { jobs, scheduling: false })).toEqual(nothing);
  });
});
