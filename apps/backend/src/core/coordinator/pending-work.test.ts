import { describe, expect, test } from "bun:test";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import { FEATURE_PLANNING_RECORD_VERSION } from "@orkestrator/protocol/feature-planning";
import type { ScheduledJob } from "@orkestrator/protocol/scheduled-jobs";
import { ScheduledJobStore } from "../scheduled-jobs/store.js";
import { humanActivation, humanRun } from "../graph/node-human-test-support.js";
import { buildPipelineStatus } from "./build-pipeline-status.js";
import { featurePlanCoordinatorStatus } from "./feature-plan-status.js";
import { readCoordinatorPendingWork, type CoordinatorPendingStorage } from "./pending-work.js";
import { multiReviewStatus } from "./status-wakes.js";
import { CoordinatorWorkReadings, REMOTE_WORK_UNREADABLE_MS } from "./work-readings.js";

const NOW = Date.parse("2026-12-27T12:00:00.000Z");
const AT = "2026-12-27T11:50:00.000Z";

interface World {
  builds?: Record<string, unknown>;
  reviews?: Record<string, unknown>;
  runs?: Record<string, unknown>;
  plans?: Record<string, unknown>;
  jobs?: Partial<ScheduledJob>[];
  scheduling?: boolean;
  statusWakes?: "off" | "settled" | "stages";
  authorizedMerge?: "off" | "on-request" | "autonomous";
  suborks?: number;
  requestedMerges?: string[];
  readings?: CoordinatorWorkReadings;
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
    kanban: { getFeaturePlan: async (id: string) => world.plans?.[id] ?? null },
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
    {
      coordinatorId: "coordinator-1",
      projectId: "project-1",
      suborks: world.suborks,
      requestedMerges: world.requestedMerges,
      readings: "readings" in world ? world.readings : new CoordinatorWorkReadings(),
    },
    NOW,
  );
}

const nothing = { pending: {}, stopped: {}, quiet: {}, unsure: {}, readyPullRequests: 0 };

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

  test("a build that pauses again for the same reason is a wake again", async () => {
    const paused = (retryAt: string) => ({
      phase: "paused",
      pauseCause: "supervisor",
      error: "The environment did not answer",
      validationRun: { id: "run-1", unread: { tries: 30, retryAt, exhausted: true } },
    });
    const { key } = buildPipelineStatus(paused(AT), "p")!;
    const build = association("build-pipeline", "p", told(key));
    expect(await read([build], { builds: { p: paused(AT) } })).toEqual({
      ...nothing,
      stopped: { builds: 1 },
    });
    expect(await read([build], { builds: { p: paused("2026-12-27T13:00:00.000Z") } })).toEqual({
      ...nothing,
      pending: { builds: 1 },
    });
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

  test("a review that stopped by itself is a wake until its stop was told", async () => {
    const r = {
      phase: "paused",
      error: "The environment did not answer",
      validationRun: { id: "run-1", unread: { tries: 30, retryAt: AT, exhausted: true } },
    };
    const status = multiReviewStatus(r, "r")!;
    expect(status).toMatchObject({ state: "paused", tone: "attention", terminal: false });
    expect(status.details.join(" ")).toContain("The environment did not answer");
    const review = association("multi-review", "r");
    const reported = association("multi-review", "r", told(status.key));
    expect(await read([review], { reviews: { r } })).toEqual({
      ...nothing,
      pending: { reviews: 1 },
    });
    expect(await read([reported], { reviews: { r } })).toEqual({
      ...nothing,
      stopped: { reviews: 1 },
    });
    // Stopped once more after a resume, it is news again.
    const later = {
      id: "run-1",
      unread: { tries: 30, retryAt: "2026-12-27T13:00:00.000Z", exhausted: true },
    };
    expect(multiReviewStatus({ ...r, validationRun: later }, "r")!.key).not.toBe(status.key);

    // The same on another node.
    const remote = { ...reported, nodeId: "node-1" };
    const place = (value: unknown, item = remote) => {
      const readings = new CoordinatorWorkReadings();
      if (value) readings.note(item, { snapshot: value }, NOW);
      return read([item], { readings });
    };
    expect((await place(r, { ...remote, statusNotice: undefined })).pending).toEqual({
      reviews: 1,
    });
    expect((await place(r)).stopped).toEqual({ reviews: 1 });
    expect((await place(undefined)).stopped).toEqual({ reviews: 1 });
    expect((await place({ phase: "preparing" })).pending).toEqual({ reviews: 1 });
  });

  test("a review's reported PR session is no sure wake: its tab may end without a pull request", async () => {
    const clean = {
      phase: "ready",
      autoPr: true,
      consolidatedReport: { issues: [] },
      autoPrLaunch: { state: "launched", basis: "clean-review", tabId: "pr" },
    };
    const started = multiReviewStatus(clean, "r")!;
    expect(started.state).toBe("pr-started");
    const reviews = { r: clean };
    // The start itself is still to be reported.
    expect((await read([association("multi-review", "r")], { reviews })).pending).toEqual({
      reviews: 1,
    });
    const review = association("multi-review", "r", told(started.key));
    expect(await read([review], { reviews })).toEqual({ ...nothing, unsure: { reviews: 1 } });
    const remote = { ...review, nodeId: "node-1" };
    expect(await read([remote])).toEqual({ ...nothing, unsure: { reviews: 1 } });
    const follow = association("pull-request", "env-1", {
      pullRequest: { source: "multi-review", reviewAssociationId: review.id },
    });
    for (const item of [review, remote])
      expect(await read([item, follow], { reviews })).toEqual({
        ...nothing,
        pending: { pullRequests: 1 },
      });
    const old = association("multi-review", "r", told(started.key, "2026-12-27T10:00:00.000Z"));
    expect(await read([old], { reviews })).toEqual(nothing);
    expect(await read([{ ...old, nodeId: "node-1" }])).toEqual(nothing);
    const closed = association("multi-review", "r", {
      ...told(started.key.replace("pr-started", "pr-closed")),
    });
    expect(await read([closed], { reviews })).toEqual(nothing);
  });

  test("a review at work again counts beside the pull request it opened earlier", async () => {
    const review = association("multi-review", "r", told("pr-opened:x"));
    const follow = association("pull-request", "env-1", {
      ...told("ready:hash"),
      pullRequest: { source: "multi-review", reviewAssociationId: review.id },
    });
    for (const phase of ["addressing-findings", "consolidating"])
      expect(await read([review, follow], { reviews: { r: { phase } } })).toEqual({
        ...nothing,
        pending: { reviews: 1 },
        readyPullRequests: 1,
      });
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
      // Held for the reviewer who asked for changes.
      pr("review", "ready", { reviewBlockedAt: AT }),
      // Told ready, but a merge met a running check: it is told once more.
      pr("rechecked", "ready", { checksPendingAt: AT }),
      // Open with nothing to report, until someone reviews or updates it.
      pr("unreviewed", "open", { heldReason: "blocked" }),
      pr("draft", "opened", { heldReason: "draft" }),
      // The checks GitHub waits for may still pass.
      pr("checks", "required-checks", { heldReason: "blocked" }),
    ]);
    expect(result).toEqual({
      pending: { pullRequests: 4 },
      stopped: { pullRequests: 5 },
      quiet: {},
      unsure: { pullRequests: 1 },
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

  test("a merge the user asked for counts by its own notices, not as waiting for the user", async () => {
    const prUrl = "https://github.com/acme/repo/pull/7";
    const follow = (key: string) =>
      association("pull-request", "env-1", {
        ...told(`${key}:hash`),
        pullRequest: { source: "create-pr", prUrl },
      });
    const world: World = {
      statusWakes: "off",
      authorizedMerge: "on-request",
      requestedMerges: [prUrl.replace("acme/repo", "Acme/Repo")],
    };
    // Its tests run, and their end is told even with status wakes off.
    expect(await read([follow("open")], world)).toEqual({
      ...nothing,
      pending: { pullRequests: 1 },
    });
    // Told ready: the coordinator merges it.
    expect(await read([follow("ready")], world)).toEqual({ ...nothing, requestedPullRequests: 1 });
    // Without the request both are as before.
    const without = { ...world, requestedMerges: [] };
    expect(await read([follow("open")], without)).toEqual({
      ...nothing,
      quiet: { pullRequests: 1 },
    });
    expect(await read([follow("ready")], without)).toEqual({ ...nothing, readyPullRequests: 1 });
  });

  test("work on another node counts by its machine's last answer", async () => {
    const build = association("build-pipeline", "p", { nodeId: "node-1" });
    const place = (snapshot: unknown, age = 0, item = build) => {
      const readings = new CoordinatorWorkReadings();
      const answer = snapshot === undefined ? "unavailable" : snapshot && { snapshot };
      readings.note(item, answer as never, NOW - age);
      return read([item], { readings });
    };
    const paused = { phase: "paused", pauseCause: "supervisor", error: "Provider failed" };
    const key = buildPipelineStatus(paused, "p")!.key;
    expect(await place({ phase: "building" })).toEqual({ ...nothing, pending: { builds: 1 } });
    // Resumed since the pause that was last told.
    expect(await place({ phase: "building" }, 0, { ...build, ...told(key) })).toEqual({
      ...nothing,
      pending: { builds: 1 },
    });
    expect(await place(paused)).toEqual({ ...nothing, pending: { builds: 1 } });
    expect(await place(paused, 0, { ...build, ...told(key) })).toEqual({
      ...nothing,
      stopped: { builds: 1 },
    });
    const unsure = { ...nothing, unsure: { builds: 1 } };
    for (const silent of [undefined, { phase: "building" }, paused]) {
      expect((await place(silent, REMOTE_WORK_UNREADABLE_MS - 1)).unsure).toEqual({});
      expect(await place(silent, REMOTE_WORK_UNREADABLE_MS)).toEqual(unsure);
    }
    // An end does not go stale.
    for (const over of [{ phase: "complete" }, { phase: "failed" }, null])
      expect(await place(over, 10 * REMOTE_WORK_UNREADABLE_MS)).toEqual(nothing);
    // Nothing read in this process, and no way to ask.
    expect(await read([build], { readings: undefined })).toEqual(unsure);

    const review = association("multi-review", "r", { nodeId: "node-1" });
    expect(await place(null, 0, review)).toEqual(nothing);
    expect(await place({ phase: "paused" }, 0, review)).toEqual({
      ...nothing,
      stopped: { reviews: 1 },
    });
    expect(await place({ phase: "reviewing" }, REMOTE_WORK_UNREADABLE_MS, review)).toEqual({
      ...nothing,
      unsure: { reviews: 1 },
    });
  });

  test("a phase this build does not know is no answer from another node", async () => {
    const build = association("build-pipeline", "p", { nodeId: "node-1" });
    const readings = new CoordinatorWorkReadings();
    const started = NOW - REMOTE_WORK_UNREADABLE_MS;
    readings.note(build, { snapshot: { phase: "building" } }, started);
    for (let at = started + 60_000; at <= NOW; at += 60_000)
      readings.note(build, { snapshot: { phase: "deploying" } }, at);
    expect(await read([build], { readings })).toEqual({ ...nothing, unsure: { builds: 1 } });
    readings.note(build, { snapshot: { phase: "verifying" } }, NOW);
    expect((await read([build], { readings })).pending).toEqual({ builds: 1 });
  });

  test("a restarted build does not keep the end read before it", async () => {
    const readings = new CoordinatorWorkReadings();
    const build = association("build-pipeline", "p", { nodeId: "node-1" });
    readings.note(build, { snapshot: { phase: "failed" } }, NOW - 60 * 60_000);
    expect(await read([build], { readings })).toEqual(nothing);
    expect(
      (await read([{ ...build, statusWakeEpisode: "restart" }], { readings })).pending,
    ).toEqual({ builds: 1 });
    readings.retain([{ ...build, terminalNotifiedAt: AT }]);
    expect((await read([build], { readings })).pending).toEqual({ builds: 1 });
  });

  test("a build that ended is not counted, and one that cannot be read is unsure", async () => {
    const build = association("build-pipeline", "p");
    for (const phase of ["complete", "failed"])
      expect(await read([build], { builds: { p: { phase } } })).toEqual(nothing);
    for (const unreadable of ["unreadable", { phase: "deploying" }])
      expect(await read([build], { builds: { p: unreadable } })).toEqual({
        ...nothing,
        unsure: { builds: 1 },
      });
    const failedStart = association("build-pipeline", "pending:request-1", { nodeId: "node-1" });
    expect(await read([failedStart])).toEqual(nothing);
  });

  test("work on another node not read yet counts by what was last told", async () => {
    const remote = (kind: string, id: string, key?: string) =>
      association(kind, id, { nodeId: "node-1", ...(key ? told(key) : {}) });
    const result = await read([
      remote("build-pipeline", "a"),
      remote("build-pipeline", "b", "paused:building:0:x"),
      remote("multi-review", "c", "stalled:x"),
      // Settled: they wait for a decision, or for nothing at all.
      ...["ready", "fix-done", "pr-opened", "pr-merged", "pr-closed"].map((state) =>
        remote("multi-review", state, `${state}:x`),
      ),
    ]);
    expect(result).toEqual({
      ...nothing,
      pending: { builds: 1, reviews: 1 },
      stopped: { builds: 1 },
    });
    // Address Findings started there after its last notice, until the next one.
    const addressed = (addressingStartedAt: string) =>
      read([{ ...remote("multi-review", "e", "ready:x"), addressingStartedAt }]);
    expect((await addressed("2026-12-27T11:55:00.000Z")).pending).toEqual({ reviews: 1 });
    expect(await addressed("2026-12-27T11:45:00.000Z")).toEqual(nothing);
  });

  test("a graph run counts while it runs, and is stopped while it waits for a person", async () => {
    const run = (overrides: Parameters<typeof humanRun>[2]) =>
      read([association("graph-run", "g")], {
        runs: { g: humanRun("env-1", "project-1", overrides) },
      });
    const running = { ...nothing, pending: { graphRuns: 1 } };
    expect(await run({ status: "running" })).toEqual(running);
    // It ended, and that notice is on its way.
    expect(await run({ status: "complete" })).toEqual(running);
    expect(await run({ activations: [humanActivation("first", AT)] })).toEqual({
      ...nothing,
      stopped: { graphRuns: 1 },
    });
    expect(await run({ activations: [humanActivation("first", AT, { answered: true })] })).toEqual(
      running,
    );
    expect(await read([association("graph-run", "gone")])).toEqual(nothing);
  });

  test("a feature plan counts until its reply or failure was told, and again on a retry", async () => {
    const plan = (phase: string, failedAt = AT) => ({
      id: "f",
      projectId: "project-1",
      title: "Checkout",
      status: "collecting",
      stories: [],
      messages: [{ id: "operation-1", role: "user", content: "Plan it" }],
      planning: {
        version: FEATURE_PLANNING_RECORD_VERSION,
        operationId: "operation-1",
        featureId: "f",
        projectId: "project-1",
        kind: "feature",
        userMessage: "Plan it",
        phase,
        startedAt: AT,
        updatedAt: failedAt,
        backendRevision: 0,
        ...(phase === "failed"
          ? {
              failure: {
                code: "provider",
                message: "No answer",
                occurredAt: failedAt,
                retryPhase: "dispatching",
              },
            }
          : {}),
      },
    });
    const observed = featurePlanCoordinatorStatus(plan("failed") as never, "operation-1");
    if (!observed || !("status" in observed)) throw new Error("Expected a failed status");
    expect(observed.status.state).toBe("failed");
    const planning = (over: Partial<CoordinatorWorkflowAssociation> = {}) =>
      association("feature-plan", "f", { featurePlan: { operationId: "operation-1" }, ...over });
    const reported = planning(told(observed.status.key));
    const counted = { ...nothing, pending: { featurePlans: 1 } };
    expect(await read([planning()], { plans: { f: plan("running") } })).toEqual(counted);
    expect(await read([planning()], { plans: { f: plan("failed") } })).toEqual(counted);
    expect(await read([reported], { plans: { f: plan("failed") } })).toEqual(nothing);
    // The user retried the same exchange; then it failed once more.
    expect(await read([reported], { plans: { f: plan("running") } })).toEqual(counted);
    expect(
      await read([reported], { plans: { f: plan("failed", "2026-12-27T11:58:00.000Z") } }),
    ).toEqual(counted);
    expect(await read([planning()])).toEqual(nothing);
  });

  test("running suborks count", async () => {
    expect((await read([], { suborks: 2 })).pending).toEqual({ suborks: 2 });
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
