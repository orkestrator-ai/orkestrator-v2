/**
 * Pull request status wakes on the real mail world: a coordinator that raised
 * a pull request (`create_pr`), ran `resolve_conflicts` on it, or launched the
 * review whose auto-PR opened it hears once per state change, and nothing
 * about a PR the user raised. Storage, routes, budgets and the injection drain
 * are production code; only the agents, the PR monitor, the clock and the
 * timers are simulated.
 */
import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import type { AgentActivityState } from "@orkestrator/protocol/agent-activity";
import type { AgentMessagingSettings } from "@orkestrator/protocol/agent-mail";
import type { CoordinatorPullRequestFollow } from "@orkestrator/protocol/coordinator";
import type { PrCheckSummary } from "@orkestrator/protocol/pr-monitor";
import { MailWorld, type MailActor } from "../agent-mail-world-test-support.js";
import { turnMergeRequest } from "./merge-request.js";
import { prKeyTag, type CoordinatorPrHealth } from "./pr-status.js";
import { REQUIRED_CHECKS_GRACE_MS } from "./required-checks-watch.js";
import {
  COORDINATOR_CHECKS_REREAD_MS,
  COORDINATOR_RESOLVE_REFRESH_WAIT_MS,
  COORDINATOR_RESOLVE_START_GRACE_MS,
  COORDINATOR_STATUS_COALESCE_MS,
  CoordinatorStatusWakes,
  type CoordinatorStatusWakeTimers,
} from "./status-wakes.js";
import { createEnvironment, type StorageService } from "../storage/service.js";
import { multiReviewAddressFindingsIdentity } from "../review/address-findings-identity.js";
import type { Environment } from "../models.js";

class ManualTimers implements CoordinatorStatusWakeTimers {
  private current = Date.now();
  private nextId = 0;
  private due: Array<{ id: number; at: number; callback: () => void }> = [];

  constructor() {
    setSystemTime(new Date(this.current));
  }

  now = (): number => this.current;

  setTimeout = (callback: () => void, delayMs: number): unknown => {
    this.nextId += 1;
    this.due.push({ id: this.nextId, at: this.current + delayMs, callback });
    return this.nextId;
  };

  clearTimeout = (handle: unknown): void => {
    this.due = this.due.filter((entry) => entry.id !== handle);
  };

  advance(milliseconds: number): void {
    this.current += milliseconds;
    setSystemTime(new Date(this.current));
    const ready = this.due
      .filter((entry) => entry.at <= this.current)
      .sort((left, right) => left.at - right.at);
    this.due = this.due.filter((entry) => entry.at > this.current);
    for (const entry of ready) entry.callback();
  }

  count(): number {
    return this.due.length;
  }
}

const PR_URL = "https://github.com/org/repo/pull/7";

let world: MailWorld | null = null;
let timers: ManualTimers;
/** What this node's PR monitor has announced, per environment. */
let health: Map<string, CoordinatorPrHealth>;
let activity: Map<string, AgentActivityState | "unknown">;
/** GitHub's answer for a review-blocked follow (`pullRequestChangesRequested`). */
let changesRequested: { blocked: boolean; asked: number };
/** GitHub's answer for a pull request its branch protection blocks (`unmetRequiredChecks`). */
let requiredChecks: string | null;

afterEach(async () => {
  await world?.close();
  world = null;
  setSystemTime();
});

async function createWorld(settings: Partial<AgentMessagingSettings> = {}): Promise<MailWorld> {
  timers = new ManualTimers();
  health = new Map();
  activity = new Map();
  changesRequested = { blocked: true, asked: 0 };
  requiredChecks = null;
  world = await MailWorld.create({
    statusWakes: {
      timers,
      pullRequestChangesRequested: async () => {
        changesRequested.asked += 1;
        return changesRequested.blocked;
      },
      unmetRequiredChecks: async () => requiredChecks,
      workerActivity: async (environmentId, tabId) =>
        activity.get(`${environmentId}:${tabId}`) ?? "unknown",
      lastAssistantExcerpt: async () => undefined,
      waitingBlocker: async () => undefined,
      prMonitorHealth: (environment: Environment) => health.get(environment.id) ?? {},
    },
  });
  if (Object.keys(settings).length > 0) {
    const config = await world.storage.loadConfig();
    await world.storage.updateGlobalConfig({
      ...config.global,
      agentMessaging: { ...config.global.agentMessaging!, ...settings },
    });
  }
  return world;
}

async function settle(current: MailWorld): Promise<void> {
  await current.coordinator.reconcileWorkflowNotifications();
  await current.deliver();
  await current.coordinator.statusWakes.settled();
  timers.advance(COORDINATOR_STATUS_COALESCE_MS + 1);
  await current.deliver();
}

async function follow(
  current: MailWorld,
  worker: MailActor,
  source: CoordinatorPullRequestFollow["source"],
  extra: {
    prUrl?: string;
    resolve?: { tabId: string; requestedAt: string };
    publication?: { tabId: string; requestedAt: string };
    seedNoticeKey?: string;
  } = {},
  requestId = `pr-follow:${source}`,
) {
  const main = await current.main();
  return current.storage.coordinators.followCoordinatorPullRequest({
    projectId: current.projectId,
    coordinatorId: current.coordinatorId,
    conversationId: main.conversationId!,
    environmentId: worker.environmentId,
    requestId,
    source,
    ...extra,
  });
}

/** The PR monitor's reading: the environment record plus its announced health. */
async function monitor(
  current: MailWorld,
  worker: MailActor,
  record: Partial<Environment>,
  monitorHealth: { confirmed?: boolean; checks?: PrCheckSummary } = {},
): Promise<void> {
  await current.storage.updateEnvironment(worker.environmentId, record);
  health.set(worker.environmentId, {
    ...(monitorHealth.confirmed ? { prMonitorConfirmed: true } : {}),
    ...(monitorHealth.checks ? { prCheckSummary: monitorHealth.checks } : {}),
    lastSuccessfulCheckAt: new Date(timers.now()).toISOString(),
    lastSuccessfulCheckStartedAt: new Date(timers.now()).toISOString(),
  });
}

function states(current: MailWorld, actor: MailActor): Array<string | undefined> {
  return current.carriers(actor).flatMap((turn) => turn.map((carrier) => carrier.notice?.state));
}

async function followOf(current: MailWorld, worker: MailActor) {
  return (
    await current.storage.coordinators.listCoordinatorWorkflowAssociations(current.projectId)
  ).find((item) => item.kind === "pull-request" && item.resourceId === worker.environmentId);
}

describe("followed-worker filter", () => {
  test("a follow noted while a sweep reads the store is not dropped from the event filter", async () => {
    timers = new ManualTimers();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    const storage = {
      coordinators: {
        getCoordinatorReconciliationState: async () => {
          reads += 1;
          if (reads === 1) await gate;
          return { workspaces: [], workflows: [] };
        },
        // The sweep ends with the worker-outcome watch's one batched write.
        updateCoordinatorWorkflowAssociations: async () => undefined,
      },
      loadConfig: async () => ({ global: {} }),
      addResourceChangeListener: () => () => undefined,
    } as unknown as StorageService;
    const wakes = new CoordinatorStatusWakes(storage, { timers });
    const sweep = wakes.reconcile();
    while (reads === 0) await new Promise((resolve) => setImmediate(resolve));
    // create_pr writes its follow and notes it while the sweep's read is in flight.
    wakes.notePullRequestFollowed("env-new");
    release();
    await sweep;
    // Forget the note's own debounce; the filter (`followed`) is what is under test.
    wakes.stop();
    expect(timers.count()).toBe(0);
    wakes.notePullRequestChange("env-new");
    expect(timers.count()).toBe(1);
    // A worker nobody follows still costs nothing.
    wakes.notePullRequestChange("env-other");
    expect(timers.count()).toBe(1);
  });
});

describe("pull request status wakes", () => {
  test.each([false, true])(
    "a PR wakes once per state change until merge (hidden: %s)",
    async (hidden) => {
      const current = await createWorld();
      const coordinator = await current.main();
      const worker = await current.addEnvironment("pr-env");
      await follow(current, worker, "create-pr", {
        publication: { tabId: "pr-tab", requestedAt: new Date(timers.now()).toISOString() },
      });
      if (hidden)
        await current.storage.coordinators.updateCoordinatorWorkflowAssociations([
          {
            associationId: (await followOf(current, worker))!.id,
            mutate: (association) => {
              association.workHiddenAt = new Date().toISOString();
              return true;
            },
          },
        ]);

      // The PR tab is still working: no pull request, no news.
      await settle(current);
      expect(current.wakes(coordinator)).toBe(0);

      await monitor(current, worker, { prUrl: PR_URL, prState: "open", hasMergeConflicts: null });
      await settle(current);
      expect(states(current, coordinator)).toEqual(["pr-opened"]);
      const [opened] = current.carriers(coordinator)[0]!;
      expect(opened).toMatchObject({
        kind: "notice",
        notice: {
          resource: { kind: "pull-request", id: worker.environmentId, label: "pr-env" },
          state: "pr-opened",
          tone: "success",
        },
      });
      expect(opened!.subject).toBe("Pull request pr-env is open");
      expect(opened!.body).toContain(`Pull request: ${PR_URL}`);
      expect(opened!.body).toContain(
        `get_environment { "environmentId": "${worker.environmentId}" }`,
      );
      expect((await followOf(current, worker))?.pullRequest?.prUrl).toBe(PR_URL);
      await current.finishTurn(coordinator);

      // The same reading again, however often, is not news.
      await settle(current);
      await settle(current);
      expect(current.wakes(coordinator)).toBe(1);

      await monitor(current, worker, { hasMergeConflicts: true, prMergeability: "dirty" });
      await settle(current);
      expect(states(current, coordinator)).toEqual(["pr-opened", "pr-conflicts"]);
      expect(current.received(coordinator)[1]).toContain(
        `resolve_conflicts { "environmentId": "${worker.environmentId}" }`,
      );
      await current.finishTurn(coordinator);

      // Conflicts fixed, checks still running: recorded, not woken.
      await monitor(
        current,
        worker,
        { hasMergeConflicts: false, prMergeability: "blocked" },
        { confirmed: true, checks: { passed: 1, total: 2, pending: 1 } },
      );
      await settle(current);
      expect(current.wakes(coordinator)).toBe(2);

      await monitor(
        current,
        worker,
        { prMergeability: "blocked" },
        { confirmed: true, checks: { passed: 1, total: 2, pending: 0 } },
      );
      await settle(current);
      expect(states(current, coordinator).at(-1)).toBe("pr-checks-failed");
      expect(current.received(coordinator)[2]).toContain("1 failed");
      await current.finishTurn(coordinator);

      await monitor(
        current,
        worker,
        { prMergeability: "clean" },
        { confirmed: true, checks: { passed: 2, total: 2, pending: 0 } },
      );
      await settle(current);
      expect(states(current, coordinator).at(-1)).toBe("pr-ready");
      expect(current.received(coordinator)[3]).toContain("Authorized merge");
      await current.finishTurn(coordinator);

      // The tab finished and the monitor temporarily lost confirmation.
      // The persisted URL still proves publication across a restart.
      timers.advance(COORDINATOR_RESOLVE_START_GRACE_MS + 1);
      await current.restart();
      await monitor(current, worker, { prMergeability: "unknown" });
      await settle(current);
      expect(current.wakes(coordinator)).toBe(4);

      await monitor(current, worker, { prState: "merged" }, { confirmed: true });
      await settle(current);
      expect(states(current, coordinator)).toEqual([
        "pr-opened",
        "pr-conflicts",
        "pr-checks-failed",
        "pr-ready",
        "pr-merged",
      ]);
      expect((await followOf(current, worker))?.terminalNotifiedAt).toBeDefined();
      await current.finishTurn(coordinator);
      await current.restart();
      await settle(current);
      expect(current.wakes(coordinator)).toBe(5);
    },
  );

  test("a follow records why its pull request waits for someone, until that changes", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    await follow(current, worker, "create-pr");
    const passed = { passed: 2, total: 2, pending: 0 };
    const held = async (
      record: Partial<Environment>,
      reading: Parameters<typeof monitor>[3] = { confirmed: true, checks: passed },
    ) => {
      await monitor(current, worker, record, reading);
      await settle(current);
      return (await followOf(current, worker))?.pullRequest?.heldReason;
    };
    const open = { prUrl: PR_URL, prState: "open", hasMergeConflicts: false } as const;
    // Its required review is missing: said once as open, and then nothing comes.
    expect(await held({ ...open, prMergeability: "blocked" })).toBe("blocked");
    expect(await held({ prMergeability: "behind" })).toBe("behind");
    expect(states(current, coordinator)).toEqual(["pr-opened"]);
    // GitHub recomputing says nothing either way.
    expect(await held({ prMergeability: "unknown" }, {})).toBe("behind");
    expect(
      await held(
        { prMergeability: "blocked" },
        { confirmed: true, checks: { passed: 1, total: 2, pending: 1 } },
      ),
    ).toBeUndefined();
    expect(await held({ prMergeability: "blocked" })).toBe("blocked");
    expect(await held({ prMergeability: "clean" })).toBeUndefined();
  });

  test("a state that recurs after a fix wakes again; re-observing one episode does not", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    await follow(current, worker, "create-pr");
    await monitor(current, worker, { prUrl: PR_URL, prState: "open", hasMergeConflicts: null });
    await settle(current);
    await current.finishTurn(coordinator);
    const conflicts = () =>
      monitor(current, worker, { hasMergeConflicts: true, prMergeability: "dirty" });
    const quiet = () =>
      monitor(
        current,
        worker,
        { hasMergeConflicts: false, prMergeability: "blocked" },
        { confirmed: true, checks: { passed: 1, total: 2, pending: 1 } },
      );
    const failing = () =>
      monitor(
        current,
        worker,
        { hasMergeConflicts: false, prMergeability: "blocked" },
        { confirmed: true, checks: { passed: 1, total: 2, pending: 0 } },
      );
    /** One state change, then the same episode seen again by a restarted backend. */
    const step = async (change: () => Promise<void>) => {
      await change();
      await settle(current);
      await current.finishTurn(coordinator);
      await current.restart();
      await settle(current);
      await settle(current);
    };
    await step(conflicts);
    await step(quiet);
    await step(conflicts);
    await step(quiet);
    await step(failing);
    await step(quiet);
    await step(failing);
    expect(states(current, coordinator)).toEqual([
      "pr-opened",
      "pr-conflicts",
      "pr-conflicts",
      "pr-checks-failed",
      "pr-checks-failed",
    ]);
    expect(current.wakes(coordinator)).toBe(5);
    // Eight recorded states (opened, then seven changes, quiet ones included).
    expect((await followOf(current, worker))?.pullRequest?.notices).toBe(8);
  });

  test("Merge and Cleanup: a merge recorded just before the worker is deleted still wakes once", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    const gone = await current.addEnvironment("gone-env");
    await follow(current, worker, "create-pr");
    await follow(current, gone, "create-pr", {}, "pr-follow:gone");
    for (const actor of [worker, gone])
      await monitor(current, actor, { prUrl: PR_URL, prState: "open", hasMergeConflicts: null });
    await settle(current);
    await current.finishTurn(coordinator);
    expect(current.wakes(coordinator)).toBe(1);

    // The merge write and the deletion land before any observation runs.
    await current.storage.updateEnvironment(worker.environmentId, { prState: "merged" });
    await current.coordinator.statusWakes.captureFinalPullRequest(
      (await current.storage.getEnvironment(worker.environmentId))!,
    );
    await current.storage.removeEnvironment(worker.environmentId);
    // A worker deleted with its PR still open is simply no longer followed.
    await current.coordinator.statusWakes.captureFinalPullRequest(
      (await current.storage.getEnvironment(gone.environmentId))!,
    );
    await current.storage.removeEnvironment(gone.environmentId);
    await settle(current);
    await current.restart();
    await settle(current);

    expect(states(current, coordinator).slice(-1)).toEqual(["pr-merged"]);
    expect(current.wakes(coordinator)).toBe(2);
    const [merged] = current.carriers(coordinator)[1]!;
    expect(merged!.subject).toBe("Pull request pr-env was merged and its environment deleted");
    for (const actor of [worker, gone])
      expect((await followOf(current, actor))?.terminalNotifiedAt).toBeDefined();
  });

  test("a follow that already ended still records the merge when its worker is deleted", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    const replaced = await current.addEnvironment("replaced-env");
    await follow(current, worker, "create-pr");
    await follow(current, replaced, "create-pr", { prUrl: PR_URL }, "pr-follow:replaced");
    await monitor(current, worker, { prUrl: PR_URL, prState: "open", hasMergeConflicts: null });
    await monitor(current, replaced, { prUrl: PR_URL, prState: "open", hasMergeConflicts: null });
    await settle(current);
    await current.finishTurn(coordinator);
    await monitor(current, worker, { prState: "merged" });
    await monitor(current, replaced, { prState: "merged" });
    await settle(current);
    expect((await followOf(current, worker))?.terminalNotifiedAt).toBeDefined();
    const wakes = current.wakes(coordinator);
    const terminalAt = (await followOf(current, worker))?.terminalNotifiedAt;
    timers.advance(2 * 60 * 60_000);

    await current.coordinator.statusWakes.captureFinalPullRequest(
      (await current.storage.getEnvironment(worker.environmentId))!,
    );
    // The worker has moved on to another pull request: not the followed one's end.
    await current.coordinator.statusWakes.captureFinalPullRequest({
      ...(await current.storage.getEnvironment(replaced.environmentId))!,
      prUrl: `${PR_URL}0`,
    });
    await settle(current);

    expect((await followOf(current, worker))?.pullRequest?.final).toMatchObject({
      prUrl: PR_URL,
      prState: "merged",
      name: "pr-env",
    });
    expect((await followOf(current, worker))?.terminalNotifiedAt).toBe(terminalAt);
    expect((await followOf(current, replaced))?.pullRequest?.final).toBeUndefined();
    expect(current.wakes(coordinator)).toBe(wakes);
  });

  test("a PR the user raised has no follow and wakes nobody", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("user-pr");
    await monitor(current, worker, { prUrl: PR_URL, prState: "open", hasMergeConflicts: true });
    await settle(current);
    await monitor(current, worker, { prState: "merged" });
    await settle(current);
    expect(current.wakes(coordinator)).toBe(0);
  });

  test("Finished work only sends no PR wakes, and still ends a merged follow", async () => {
    const current = await createWorld({ coordinatorStatusWakes: "off" });
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    await follow(current, worker, "create-pr");
    await monitor(current, worker, { prUrl: PR_URL, prState: "open", hasMergeConflicts: true });
    await settle(current);
    await monitor(current, worker, { prState: "merged" });
    await settle(current);
    expect(current.wakes(coordinator)).toBe(0);
    expect((await followOf(current, worker))?.terminalNotifiedAt).toBeDefined();
  });

  test("a finished Resolve tab wakes once, after the PR monitor's recheck, with its state", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    await monitor(
      current,
      worker,
      {
        prUrl: PR_URL,
        prState: "open",
        hasMergeConflicts: true,
        prMergeability: "dirty",
        prRecheckAfterAgentCompletionArmedAt: new Date(timers.now()).toISOString(),
      },
      { confirmed: true },
    );
    const tab = "agent-job-resolve";
    await follow(current, worker, "resolve-conflicts", {
      prUrl: PR_URL,
      resolve: { tabId: tab, requestedAt: new Date(timers.now()).toISOString() },
    });
    activity.set(`${worker.environmentId}:${tab}`, "working");
    // While the Resolve tab runs, the conflict it is fixing is not news.
    await settle(current);
    expect(current.wakes(coordinator)).toBe(0);
    expect((await followOf(current, worker))?.pullRequest?.resolve?.seenWorkingAt).toBeDefined();

    // The turn ended; the monitor has not rechecked yet, so the report waits.
    activity.set(`${worker.environmentId}:${tab}`, "idle");
    await settle(current);
    expect(current.wakes(coordinator)).toBe(0);
    expect((await followOf(current, worker))?.pullRequest?.resolve?.finishedAt).toBeDefined();

    // The recheck lands: no conflicts, the refresh disarmed, checks green.
    await monitor(
      current,
      worker,
      {
        hasMergeConflicts: false,
        prMergeability: "clean",
        prRecheckAfterAgentCompletionArmedAt: undefined,
      },
      { confirmed: true, checks: { passed: 4, total: 4, pending: 0 } },
    );
    await settle(current);
    expect(states(current, coordinator)).toEqual(["resolve-finished"]);
    const [report] = current.carriers(coordinator)[0]!;
    expect(report!.subject).toBe(
      "Pull request pr-env Resolve tab finished; the pull request is ready to merge",
    );
    expect(report!.body).toContain(
      `get_tab_transcript { "environmentId": "${worker.environmentId}", "tabId": "${tab}" }`,
    );
    expect(report!.body).not.toContain("had not rechecked");
    await current.finishTurn(coordinator);

    // The report already said "ready": the same state is not sent again.
    await settle(current);
    await current.restart();
    await settle(current);
    expect(current.wakes(coordinator)).toBe(1);
    expect((await followOf(current, worker))?.pullRequest?.resolve?.notifiedAt).toBeDefined();
  });

  test("a Resolve tab whose recheck never lands reports the last reading after the bounded wait", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    await monitor(current, worker, {
      prUrl: PR_URL,
      prState: "open",
      hasMergeConflicts: true,
      prRecheckAfterAgentCompletionArmedAt: new Date(timers.now()).toISOString(),
    });
    const tab = "agent-job-resolve";
    await follow(current, worker, "resolve-conflicts", {
      prUrl: PR_URL,
      resolve: { tabId: tab, requestedAt: new Date(timers.now()).toISOString() },
    });
    activity.set(`${worker.environmentId}:${tab}`, "working");
    await settle(current);
    activity.set(`${worker.environmentId}:${tab}`, "idle");
    await settle(current);
    expect(current.wakes(coordinator)).toBe(0);

    // A stale monitor: its last answer predates the turn's end.
    health.set(worker.environmentId, { lastSuccessfulCheckAt: new Date(0).toISOString() });
    timers.advance(COORDINATOR_RESOLVE_REFRESH_WAIT_MS);
    await current.coordinator.statusWakes.settled();
    await settle(current);
    expect(states(current, coordinator)).toEqual(["resolve-finished"]);
    expect(current.received(coordinator)[0]).toContain("still conflicts");
    expect(current.received(coordinator)[0]).toContain("had not rechecked");
  });

  test("a Resolve turn too short to see is reported after the start grace", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    await monitor(
      current,
      worker,
      { prUrl: PR_URL, prState: "open", hasMergeConflicts: false, prMergeability: "blocked" },
      { confirmed: true },
    );
    const tab = "agent-job-resolve";
    await follow(current, worker, "resolve-conflicts", {
      prUrl: PR_URL,
      resolve: { tabId: tab, requestedAt: new Date(timers.now()).toISOString() },
    });
    // Idle from the first look: it may not have started yet.
    activity.set(`${worker.environmentId}:${tab}`, "idle");
    await settle(current);
    expect(current.wakes(coordinator)).toBe(0);
    timers.advance(COORDINATOR_RESOLVE_START_GRACE_MS);
    await current.coordinator.statusWakes.settled();
    await settle(current);
    expect(states(current, coordinator)).toEqual(["resolve-finished"]);
    expect(current.received(coordinator)[0]).toContain("no longer reports conflicts");
  });

  test("a review joining a create_pr follow is found by its own request; one of them reports", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("review-env");
    const fix = { sessionKey: "fix", startedAt: "2026-10-16T10:10:00Z", status: "idle" };
    await current.storage.saveMultiReviewWorkflow("review-1", worker.environmentId, 1, {
      id: "review-1",
      environmentId: worker.environmentId,
      projectId: current.projectId,
      reviewers: [],
      autoPr: true,
      phase: "interactive",
      addressFindingsSession: fix,
      autoPrLaunch: {
        state: "launched",
        requestId: "pr",
        tabId: "pr-tab",
        addressFindingsIdentity: multiReviewAddressFindingsIdentity(fix),
      },
    });
    const main = await current.main();
    await current.storage.coordinators.saveCoordinatorWorkflowAssociation({
      id: "association-review-1",
      projectId: current.projectId,
      coordinatorId: current.coordinatorId,
      conversationId: main.conversationId!,
      kind: "multi-review",
      resourceId: "review-1",
      requestId: "request-review-1",
      createdAt: new Date().toISOString(),
    });
    // The coordinator also called create_pr, so a follow already exists.
    await follow(current, worker, "create-pr");
    await monitor(current, worker, { prUrl: PR_URL, prState: "open", hasMergeConflicts: null });
    await settle(current);
    const joined = await followOf(current, worker);
    expect(joined?.requestId).toBe("pr-follow:create-pr");
    expect(joined?.requestAliases?.map((alias) => alias.requestId)).toContain(
      "pr-follow:review:association-review-1",
    );
    expect(joined?.pullRequest?.reviewAssociationId).toBe("association-review-1");
    await current.finishTurn(coordinator);
    await monitor(current, worker, { hasMergeConflicts: true, prMergeability: "dirty" });
    await settle(current);
    await current.finishTurn(coordinator);
    await monitor(current, worker, { prState: "closed" });
    await settle(current);
    await settle(current);
    // The review's pr-opened is not repeated by the follow, and its pr-closed
    // is left to the follow: each state is heard once.
    expect(states(current, coordinator)).toEqual(["pr-opened", "pr-conflicts", "pr-closed"]);
    const follows = (
      await current.storage.coordinators.listCoordinatorWorkflowAssociations(current.projectId)
    ).filter((item) => item.kind === "pull-request");
    expect(follows).toHaveLength(1);
  });

  test("a review's auto-PR is followed after its pr-opened, without repeating it", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("review-env");
    const fix = { sessionKey: "fix", startedAt: "2026-10-16T10:10:00Z", status: "idle" };
    await current.storage.saveMultiReviewWorkflow("review-1", worker.environmentId, 1, {
      id: "review-1",
      environmentId: worker.environmentId,
      projectId: current.projectId,
      reviewers: [],
      autoPr: true,
      phase: "interactive",
      addressFindingsSession: fix,
      autoPrLaunch: {
        state: "launched",
        requestId: "pr",
        tabId: "pr-tab",
        addressFindingsIdentity: multiReviewAddressFindingsIdentity(fix),
      },
    });
    const main = await current.main();
    await current.storage.coordinators.saveCoordinatorWorkflowAssociation({
      id: "association-review-1",
      projectId: current.projectId,
      coordinatorId: current.coordinatorId,
      conversationId: main.conversationId!,
      kind: "multi-review",
      resourceId: "review-1",
      requestId: "request-review-1",
      createdAt: new Date().toISOString(),
    });
    await monitor(current, worker, { prUrl: PR_URL, prState: "open", hasMergeConflicts: null });
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-opened"]);
    expect(current.carriers(coordinator)[0]![0]!.notice?.resource.kind).toBe("multi-review");
    const followed = await followOf(current, worker);
    expect(followed?.pullRequest).toMatchObject({
      source: "multi-review",
      prUrl: PR_URL,
      reviewAssociationId: "association-review-1",
    });
    await current.finishTurn(coordinator);
    await settle(current);
    expect(current.wakes(coordinator)).toBe(1);

    // Later changes come from the follow, once each; the review stays quiet.
    await monitor(current, worker, { hasMergeConflicts: true, prMergeability: "dirty" });
    await settle(current);
    await current.finishTurn(coordinator);
    await monitor(current, worker, { prState: "closed" });
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-opened", "pr-conflicts", "pr-closed"]);
    expect(
      current
        .carriers(coordinator)
        .slice(1)
        .flat()
        .map((carrier) => carrier.notice?.resource.kind),
    ).toEqual(["pull-request", "pull-request"]);
  });
});

for (const ending of ["idle", "unknown"] as const) {
  test(`a PR tab ending ${ending} without a URL reports once across restart`, async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("failed-pr");
    const tabId = "pr-tab";
    await follow(current, worker, "create-pr", {
      publication: { tabId, requestedAt: new Date(timers.now()).toISOString() },
    });
    activity.set(`${worker.environmentId}:${tabId}`, "working");
    await settle(current);
    expect(current.wakes(coordinator)).toBe(0);
    activity.set(`${worker.environmentId}:${tabId}`, ending);
    await current.restart();
    await settle(current);
    await settle(current);
    await current.restart();
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-not-created"]);
    expect(current.received(coordinator)[0]).toContain("get_tab_transcript");
    expect((await followOf(current, worker))?.terminalNotifiedAt).toBeDefined();
  });
}

/** Every pull-request follow on the worker, oldest first. */
async function followsOf(current: MailWorld, worker: MailActor) {
  return (
    await current.storage.coordinators.listCoordinatorWorkflowAssociations(current.projectId)
  ).filter((item) => item.kind === "pull-request" && item.resourceId === worker.environmentId);
}

/** A create_pr follow whose PR opened, then a finished tab and an elapsed grace. */
async function publishedFollow(current: MailWorld, worker: MailActor, tabId = "pr-tab") {
  await follow(current, worker, "create-pr", {
    publication: { tabId, requestedAt: new Date(timers.now()).toISOString() },
  });
  await monitor(current, worker, { prUrl: PR_URL, prState: "open", hasMergeConflicts: null });
  await settle(current);
  activity.set(`${worker.environmentId}:${tabId}`, "idle");
  timers.advance(COORDINATOR_RESOLVE_START_GRACE_MS + 1);
}

test("a followed PR whose URL disappears from the worker ends its follow quietly, once", async () => {
  const current = await createWorld();
  const coordinator = await current.main();
  const worker = await current.addEnvironment("vanished-pr");
  await publishedFollow(current, worker);
  expect(states(current, coordinator)).toEqual(["pr-opened"]);
  await current.finishTurn(coordinator);

  // The monitor stopped finding the PR and cleared the record (applyNotFound).
  await monitor(current, worker, {
    prUrl: undefined,
    prState: undefined,
    hasMergeConflicts: undefined,
  });
  await settle(current);
  const ended = await followOf(current, worker);
  expect(ended?.terminalNotifiedAt).toBeDefined();
  // Not a failed publication: the tab did open a PR.
  expect(states(current, coordinator)).toEqual(["pr-opened"]);

  // Later sweeps, across a restart, neither re-end nor report it.
  await current.restart();
  await settle(current);
  await settle(current);
  expect(current.wakes(coordinator)).toBe(1);
  expect((await followOf(current, worker))?.terminalNotifiedAt).toBe(ended?.terminalNotifiedAt);
});

test.each(["failed", "published"] as const)(
  "a new create_pr after the followed URL cleared is followed on its own (%s)",
  async (outcome) => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("reused-worker");
    await publishedFollow(current, worker);
    expect(states(current, coordinator)).toEqual(["pr-opened"]);
    await current.finishTurn(coordinator);

    // The URL clears and a new create_pr registers before any sweep sees it.
    await monitor(current, worker, {
      prUrl: undefined,
      prState: undefined,
      hasMergeConflicts: undefined,
    });
    const tabId = "pr-tab-2";
    activity.set(`${worker.environmentId}:${tabId}`, "working");
    const second = await follow(
      current,
      worker,
      "create-pr",
      { publication: { tabId, requestedAt: new Date(timers.now()).toISOString() } },
      "pr-follow:second",
    );
    const [first, fresh] = await followsOf(current, worker);
    expect(first?.terminalNotifiedAt).toBeDefined();
    expect(fresh?.id).toBe(second.id);
    expect(fresh?.pullRequest?.prUrl).toBeUndefined();
    expect(fresh?.pullRequest?.publication?.tabId).toBe(tabId);
    // A retry of the same request finds the new follow, not the old one.
    expect((await follow(current, worker, "create-pr", {}, "pr-follow:second")).id).toBe(second.id);
    await settle(current);
    expect(current.wakes(coordinator)).toBe(1);

    if (outcome === "failed") {
      activity.set(`${worker.environmentId}:${tabId}`, "idle");
      await settle(current);
      await current.restart();
      await settle(current);
      expect(states(current, coordinator)).toEqual(["pr-opened", "pr-not-created"]);
      expect(current.received(coordinator)[1]).toContain(`"tabId": "${tabId}"`);
    } else {
      const next = `${PR_URL}8`;
      await monitor(current, worker, { prUrl: next, prState: "open", hasMergeConflicts: null });
      await settle(current);
      await current.finishTurn(coordinator);
      activity.set(`${worker.environmentId}:${tabId}`, "idle");
      await monitor(current, worker, { prState: "merged" }, { confirmed: true });
      await settle(current);
      await current.restart();
      await settle(current);
      expect(states(current, coordinator)).toEqual(["pr-opened", "pr-opened", "pr-merged"]);
      expect(current.received(coordinator)[1]).toContain(`Pull request: ${next}`);
      expect(current.received(coordinator)[2]).toContain(`Pull request: ${next}`);
    }
    expect((await followsOf(current, worker)).every((item) => item.terminalNotifiedAt)).toBe(true);
  },
);

test("below settled mode a reading with no status keeps a published follow until its merge", async () => {
  const current = await createWorld({ coordinatorStatusWakes: "off" });
  const coordinator = await current.main();
  const worker = await current.addEnvironment("quiet-pr");
  await publishedFollow(current, worker);
  expect((await followOf(current, worker))?.pullRequest?.prUrl).toBe(PR_URL);

  // A reading that keeps the URL but has no state yields no status: with the
  // tab idle past grace, the follow still stays live.
  await current.restart();
  await monitor(current, worker, { prState: undefined, prMergeability: "unknown" });
  await settle(current);
  expect((await followOf(current, worker))?.terminalNotifiedAt).toBeUndefined();

  await monitor(current, worker, { prState: "merged" }, { confirmed: true });
  await settle(current);
  expect((await followOf(current, worker))?.terminalNotifiedAt).toBeDefined();
  expect(current.wakes(coordinator)).toBe(0);
});

test("a queued Resolve remains pending beyond the start grace", async () => {
  const current = await createWorld();
  const coordinator = await current.main();
  const worker = await current.addEnvironment("queued-resolve");
  await monitor(current, worker, { prUrl: PR_URL, prState: "open", hasMergeConflicts: true });
  const tabId = "slow-resolve";
  const association = await follow(current, worker, "resolve-conflicts", {
    resolve: { tabId, requestedAt: new Date(timers.now()).toISOString() },
  });
  await current.storage.coordinators.updateCoordinatorWorkflowAssociation(
    association.id,
    (item) => {
      item.nodeId = "bk_leaf";
      return true;
    },
  );
  let pending = true;
  let tab: "idle" | "working" = "idle";
  current.coordinator.setRemoteAccess({
    workerState: async () => ({ environment: "running", tab, requestPending: pending }),
    pullRequestReading: async () => ({
      reading: {
        prUrl: PR_URL,
        prState: "open",
        hasMergeConflicts: true,
        mergeability: "dirty",
        checkSummary: null,
        viewerCanMerge: null,
        confirmed: true,
        recheckArmed: false,
        requireChecks: true,
        pipelineResult: null,
        mergeReport: [],
      },
    }),
    nodeName: async () => "Leaf",
    environmentPr: async () => ({}),
    workflow: async () => null,
    lastAssistantExcerpt: async () => undefined,
  });
  timers.advance(COORDINATOR_RESOLVE_START_GRACE_MS * 2);
  await settle(current);
  expect(current.wakes(coordinator)).toBe(0);
  expect((await followOf(current, worker))?.pullRequest?.resolve?.finishedAt).toBeUndefined();
  pending = false;
  tab = "working";
  await settle(current);
  expect(current.wakes(coordinator)).toBe(0);
  tab = "idle";
  await settle(current);
  expect(states(current, coordinator)).toEqual(["resolve-finished"]);
});

describe("Authorized merge: Autonomous", () => {
  const READY: Partial<Environment> = {
    prUrl: PR_URL,
    prState: "open",
    hasMergeConflicts: false,
    prMergeability: "clean",
  };
  const PASSING = { confirmed: true, checks: { passed: 2, total: 2, pending: 0 } };

  async function autonomous(current: MailWorld) {
    await current.storage.patchRepositorySettings(current.projectId, {
      authorizedMerge: "autonomous",
    });
  }

  test("delivers a followed PR's readiness even with status wakes Off", async () => {
    const current = await createWorld({ coordinatorStatusWakes: "off" });
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    await follow(current, worker, "create-pr", { prUrl: PR_URL });
    await autonomous(current);
    await monitor(current, worker, READY, PASSING);
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-ready"]);
  });

  test("Off and On request projects still hear nothing with status wakes Off", async () => {
    for (const mode of ["off", "on-request"] as const) {
      const current = await createWorld({ coordinatorStatusWakes: "off" });
      const coordinator = await current.main();
      const worker = await current.addEnvironment("pr-env");
      await follow(current, worker, "create-pr", { prUrl: PR_URL });
      await current.storage.patchRepositorySettings(current.projectId, { authorizedMerge: mode });
      await monitor(current, worker, READY, PASSING);
      await settle(current);
      expect(current.wakes(coordinator)).toBe(0);
      await current.close();
      world = null;
    }
  });

  test("a review-blocked ready wake is held until the change request clears, then sent once", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    const followed = await follow(current, worker, "create-pr", { prUrl: PR_URL });
    await autonomous(current);
    await monitor(current, worker, READY, PASSING);
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-ready"]);
    await current.finishTurn(coordinator);

    // The merge was refused for an advisory change request.
    await current.storage.coordinators.updateCoordinatorWorkflowAssociation(followed.id, (item) => {
      item.pullRequest = { ...item.pullRequest!, reviewBlockedAt: new Date().toISOString() };
      return true;
    });
    await settle(current);
    timers.advance(60_001);
    await settle(current);
    expect(current.wakes(coordinator)).toBe(1);
    expect(changesRequested.asked).toBe(2);

    // Asked at most once a minute.
    changesRequested.blocked = false;
    await settle(current);
    expect(changesRequested.asked).toBe(2);
    expect(current.wakes(coordinator)).toBe(1);

    timers.advance(60_001);
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-ready", "pr-ready"]);
    expect((await followOf(current, worker))?.pullRequest?.reviewBlockedAt).toBeUndefined();
    await current.finishTurn(coordinator);
    await settle(current);
    expect(current.wakes(coordinator)).toBe(2);
  });

  for (const dated of [true, false])
    test(`a job no reading saw running still sends one new ready wake (${dated ? "dated readings" : "a machine that does not date them"})`, async () => {
      const current = await createWorld();
      const coordinator = await current.main();
      const worker = await current.addEnvironment("pr-env");
      const followed = await follow(current, worker, "create-pr", { prUrl: PR_URL });
      await autonomous(current);
      const green = async () => {
        await monitor(current, worker, READY, PASSING);
        if (!dated) delete health.get(worker.environmentId)!.lastSuccessfulCheckStartedAt;
      };
      await green();
      await settle(current);
      expect(states(current, coordinator)).toEqual(["pr-ready"]);
      await current.finishTurn(coordinator);

      // The merge met a running job after that reading.
      timers.advance(1_000);
      await current.storage.coordinators.updateCoordinatorWorkflowAssociation(
        followed.id,
        (item) => {
          item.pullRequest = {
            ...item.pullRequest!,
            checksPendingAt: new Date(timers.now()).toISOString(),
          };
          return true;
        },
      );
      await settle(current);
      await settle(current);
      expect(current.wakes(coordinator)).toBe(1);

      // The job ended before the next reading, which is green as well.
      timers.advance(dated ? 1_000 : COORDINATOR_CHECKS_REREAD_MS);
      await green();
      await settle(current);
      expect(states(current, coordinator)).toEqual(["pr-ready", "pr-ready"]);
      expect((await followOf(current, worker))?.pullRequest?.checksPendingAt).toBeUndefined();
      await current.finishTurn(coordinator);
      await green();
      await settle(current);
      expect(current.wakes(coordinator)).toBe(2);
    });

  test("a review-blocked PR that changes state is reported as usual and ends the hold", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    const followed = await follow(current, worker, "create-pr", { prUrl: PR_URL });
    await autonomous(current);
    await monitor(current, worker, READY, PASSING);
    await settle(current);
    await current.finishTurn(coordinator);
    await current.storage.coordinators.updateCoordinatorWorkflowAssociation(followed.id, (item) => {
      item.pullRequest = { ...item.pullRequest!, reviewBlockedAt: new Date().toISOString() };
      return true;
    });
    await monitor(current, worker, { hasMergeConflicts: true, prMergeability: "dirty" }, PASSING);
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-ready", "pr-conflicts"]);
    expect((await followOf(current, worker))?.pullRequest?.reviewBlockedAt).toBeUndefined();
  });

  async function buildButtonPr(current: MailWorld, mode: "off" | "on-request" | "autonomous") {
    // A Build button pipeline's worker: no coordinator workflow names it.
    const environment = createEnvironment(current.projectId, {
      name: "button-pr",
      environmentType: "local",
      buildPipelineId: "button",
    });
    await current.storage.addEnvironment(environment);
    const worker = { environmentId: environment.id } as MailActor;
    await current.storage.saveBuildPipeline("button", current.projectId, worker.environmentId, 1, {
      id: "button",
      environmentId: worker.environmentId,
      projectId: current.projectId,
      phase: "complete",
      shippedPullRequestUrl: PR_URL,
    });
    await current.storage.patchRepositorySettings(current.projectId, { authorizedMerge: mode });
    await monitor(current, worker, READY, PASSING);
    return worker;
  }

  async function pullRequestFollows(current: MailWorld) {
    return (
      await current.storage.coordinators.listCoordinatorWorkflowAssociations(current.projectId)
    ).filter((item) => item.kind === "pull-request");
  }

  test("Off and On request projects do not follow Build button PRs", async () => {
    for (const mode of ["off", "on-request"] as const) {
      const current = await createWorld();
      const coordinator = await current.main();
      await buildButtonPr(current, mode);
      await settle(current);
      expect(await pullRequestFollows(current)).toHaveLength(0);
      expect(current.wakes(coordinator)).toBe(0);
      await current.close();
      world = null;
    }
  });

  test("a reopened Build button PR is followed again and reports its readiness once", async () => {
    const current = await createWorld();
    const coordinator = await current.main();
    const worker = await buildButtonPr(current, "autonomous");
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-ready"]);
    await current.finishTurn(coordinator);

    await monitor(current, worker, { prState: "closed" }, PASSING);
    await settle(current);
    expect(states(current, coordinator).at(-1)).toBe("pr-closed");
    await current.finishTurn(coordinator);
    expect((await pullRequestFollows(current)).every((item) => item.terminalNotifiedAt)).toBe(true);

    await monitor(current, worker, READY, PASSING);
    await settle(current);
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-ready", "pr-closed", "pr-ready"]);
    const follows = await pullRequestFollows(current);
    expect(follows).toHaveLength(2);
    expect(follows.filter((item) => !item.terminalNotifiedAt)).toHaveLength(1);
  });
});

for (const requiredFailed of [0, 1])
  test(`without required checks, a blocked pull request names its check once and wakes when it can merge, requiredFailed=${requiredFailed}`, async () => {
    const current = await createWorld();
    const config = await current.storage.loadConfig();
    await current.storage.updateGlobalConfig({ ...config.global, autoMergeRequireChecks: false });
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    await follow(current, worker, "create-pr", {
      publication: { tabId: "pr-tab", requestedAt: new Date(timers.now()).toISOString() },
    });
    const failing = { passed: 1, total: 2, pending: 0, requiredFailed };
    const read = (mergeability: "blocked" | "unstable", checks: PrCheckSummary = failing) =>
      monitor(
        current,
        worker,
        {
          prUrl: PR_URL,
          prState: "open",
          hasMergeConflicts: false,
          prMergeability: mergeability,
          prPipelineResult: { status: "passed", prUrl: PR_URL, source: "build-pipeline" },
        },
        { confirmed: true, checks },
      );
    requiredChecks = "“ci / lint” did not run.";
    await read("blocked");
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-opened"]);
    await current.finishTurn(coordinator);
    // Long enough blocked that the check is not only starting.
    for (let count = 0; count < 4; count += 1) {
      timers.advance(REQUIRED_CHECKS_GRACE_MS + 1);
      await read("blocked");
      await settle(current);
    }
    expect(states(current, coordinator)).toEqual(["pr-opened", "pr-required-checks"]);
    await current.finishTurn(coordinator);
    await read("unstable", { ...failing, requiredFailed: 0 });
    await settle(current);
    expect(states(current, coordinator)).toEqual(["pr-opened", "pr-required-checks", "pr-ready"]);
  });

describe("Authorized merge: On request, while a merge waits for tests", () => {
  const HEAD = "a".repeat(40);
  const check = (
    status: "running" | "passed" | "failed",
    more: { held?: boolean; headSha?: string; prUrl?: string } = {},
  ) => ({
    prPipelineResult: {
      status,
      prUrl: PR_URL,
      source: "merge-check" as const,
      headSha: HEAD,
      checkId: "check-1",
      ...more,
    },
  });
  const OPEN: Partial<Environment> = {
    prUrl: PR_URL,
    prState: "open",
    hasMergeConflicts: false,
    prMergeability: "clean",
  };

  /** A followed PR whose merge the user asked for and Orkestrator postponed. */
  async function postponed(settings: Partial<AgentMessagingSettings> = {}) {
    const current = await createWorld(settings);
    const config = await current.storage.loadConfig();
    await current.storage.updateGlobalConfig({ ...config.global, autoMergeRequireChecks: false });
    await current.storage.patchRepositorySettings(current.projectId, {
      authorizedMerge: "on-request",
    });
    const coordinator = await current.main();
    const worker = await current.addEnvironment("pr-env");
    const requests = async () =>
      (await current.storage.coordinators.getCoordinatorWorkspace(
        current.projectId,
      ))!.conversations.find((item) => item.id === coordinator.conversationId)!.requestedMerges ??
      [];
    await current.storage.coordinators.mutateCoordinatorWorkspace(
      current.projectId,
      (workspace) => ({
        ...workspace!,
        conversations: workspace!.conversations.map((conversation) => ({
          ...conversation,
          requestedMerges: [
            {
              url: PR_URL,
              requestedAt: new Date(timers.now()).toISOString(),
              headSha: HEAD,
              baseBranch: "main",
              waiting: true as const,
            },
          ],
        })),
      }),
    );
    await follow(current, worker, "create-pr", {
      prUrl: PR_URL,
      seedNoticeKey: `open:${prKeyTag(PR_URL)}`,
    });
    const observe = async (record: Partial<Environment>) => {
      await monitor(current, worker, { ...OPEN, ...record }, { confirmed: true });
      await settle(current);
    };
    await observe(check("running"));
    expect(current.wakes(coordinator)).toBe(0);
    return { current, coordinator, worker, requests, observe };
  }

  test("its ready notice says that the user already asked, even with status wakes Off", async () => {
    const { current, coordinator, requests, observe } = await postponed({
      coordinatorStatusWakes: "off",
    });
    await observe(check("passed"));
    expect(states(current, coordinator)).toEqual(["pr-ready"]);
    const [body] = current.received(coordinator);
    expect(body).toContain("The user already asked you to merge it.");
    expect(body).not.toContain("tell the user it is ready and wait");
    expect(await requests()).toHaveLength(1);
    // The notice was given to this conversation, so “Merge them all” can find it.
    const given = await current.storage.deliveredWorkflowNotices(
      coordinator.environmentId,
      coordinator.tabId,
      await incarnationOf(current),
      "pull-request",
    );
    expect(given).toMatchObject([{ state: "pr-ready" }]);
    expect(given[0]!.body).toContain(`\n- Pull request: ${PR_URL}\n`);
  });

  async function incarnationOf(current: MailWorld) {
    const workspace = await current.storage.coordinators.getCoordinatorWorkspace(current.projectId);
    return workspace!.conversations.find((item) => item.role === "main")!.mailboxIncarnationId;
  }

  test("“Merge them all” covers the notices this conversation was really given", async () => {
    const { current, coordinator, observe } = await postponed();
    await current.storage.updateProject(current.projectId, {
      gitUrl: "https://github.com/org/repo.git",
    });
    const all = async () =>
      (await turnMergeRequest(
        {
          storage: current.storage,
          now: timers.now(),
          readTarget: async () => ({ state: "open", headSha: HEAD, baseBranch: "main" }),
        },
        {
          projectId: current.projectId,
          runtimeId: coordinator.environmentId,
          prompt: "Merge them all",
          mayGrant: true,
          submittedAt: timers.now(),
        },
      ))!.requests.map((request) => request.url);
    expect(await all()).toEqual([]);
    await observe(check("passed"));
    expect(await all()).toEqual([PR_URL]);
    // The coordinator still works on that notice, so the next one is not given yet.
    const second = PR_URL.replace("/7", "/8");
    const other = await current.addEnvironment("second-pr");
    await follow(current, other, "create-pr", { prUrl: second }, "pr-follow:second");
    const passed = check("passed", { prUrl: second });
    await monitor(current, other, { ...OPEN, prUrl: second, ...passed }, { confirmed: true });
    await settle(current);
    expect(await all()).toEqual([PR_URL]);
    await current.finishTurn(coordinator);
    timers.advance(5 * 60_000);
    await settle(current);
    expect(await all()).toEqual([PR_URL, second]);
    // Another conversation in the same tab was never told.
    await current.storage.coordinators.mutateCoordinatorWorkspace(
      current.projectId,
      (workspace) => ({
        ...workspace!,
        conversations: workspace!.conversations.map((conversation) => ({
          ...conversation,
          mailboxIncarnationId: "replacement",
        })),
      }),
    );
    await current.storage.synchronizeAgentMailboxes();
    expect(await all()).toEqual([]);
  });

  test("its ready notice stays here when others go to a command node", async () => {
    const { current, coordinator, observe } = await postponed();
    const queued: unknown[] = [];
    current.coordinator.noticeRouter.setOutbox({
      routeNotice: async () => ({
        kind: "command-node",
        controllerId: "bk_command",
        controllerName: "Command",
      }),
      queueNotice: async (_controllerId, item) => void queued.push(item.subject),
    });
    await observe(check("passed"));
    expect(states(current, coordinator)).toEqual(["pr-ready"]);
    expect(queued).toEqual([]);
  });

  test("its ready notice comes when the environment spells the repository differently", async () => {
    const { current, coordinator, observe } = await postponed({ coordinatorStatusWakes: "off" });
    const prUrl = PR_URL.replace("org/repo", "Org/Repo");
    await observe({ prUrl, ...check("passed", { prUrl }) });
    expect(states(current, coordinator)).toEqual(["pr-ready"]);
    expect(current.received(coordinator)[0]).toContain("The user already asked you to merge it.");
  });

  test("a failed check of another commit does not end the request", async () => {
    const { requests, observe } = await postponed();
    await observe(check("failed", { headSha: "c".repeat(40) }));
    expect(await requests()).toHaveLength(1);
  });

  test("a reading from before the user asked again does not end the new request", async () => {
    const { current, requests, observe } = await postponed();
    const [before] = await requests();
    const renewed = {
      ...before!,
      requestedAt: new Date(timers.now() + 1).toISOString(),
      headSha: "d".repeat(40),
    };
    let asked: Promise<unknown> | undefined;
    const readHealth = health.get.bind(health);
    health.get = (environmentId) => {
      asked ??= current.storage.coordinators.mutateCoordinatorWorkspace(
        current.projectId,
        (workspace) => ({
          ...workspace!,
          conversations: workspace!.conversations.map((conversation) => ({
            ...conversation,
            requestedMerges: [renewed],
          })),
        }),
      );
      return readHealth(environmentId);
    };
    // The next read of the reading waits until the user has asked again.
    const loadConfig = current.storage.loadConfig.bind(current.storage);
    const config = spyOn(current.storage, "loadConfig").mockImplementation(async () => {
      await asked;
      return loadConfig();
    });
    try {
      await observe(check("failed"));
    } finally {
      config.mockRestore();
    }
    expect(asked).toBeDefined();
    expect(await requests()).toEqual([renewed]);
  });

  test.each([
    ["the tests fail", check("failed"), "pr-tests-failed"],
    ["it is closed", { prState: "closed" as const }, "pr-closed"],
    ["it is merged", { prState: "merged" as const }, "pr-merged"],
  ])("the request ends when %s", async (_why, record, state) => {
    const { current, coordinator, requests, observe } = await postponed();
    await observe(record);
    expect(await requests()).toEqual([]);
    expect(states(current, coordinator)).toEqual([state]);
  });

  test("tests that could not run yet do not end the request", async () => {
    const { requests, observe } = await postponed();
    await observe(check("failed", { held: true }));
    expect(await requests()).toHaveLength(1);
  });

  test("after 24 hours, or once the setting changed, readiness is only reported", async () => {
    const late = await postponed();
    timers.advance(24 * 60 * 60_000);
    await late.observe(check("passed"));
    expect(late.current.received(late.coordinator).at(-1)).toContain("tell the user it is ready");
    await late.current.close();
    const off = await postponed();
    await off.current.storage.patchRepositorySettings(off.current.projectId, {
      authorizedMerge: "off",
    });
    await off.observe(check("passed"));
    expect(await off.requests()).toEqual([]);
    expect(off.current.received(off.coordinator).at(-1)).toContain("tell the user it is ready");
  });
});
