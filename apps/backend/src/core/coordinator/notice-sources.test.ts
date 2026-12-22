/**
 * The existing notices take the routing rule: status wakes and watched pull
 * requests reach whoever `CoordinatorNoticeRouter` says, and only a new event
 * starts a coordinator. The hierarchy itself is `notice-hierarchy.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { CoordinatorNoticeRoute } from "@orkestrator/protocol/coordinator-notices";
import { MailWorld, type MailActor } from "../agent-mail-world-test-support.js";
import { CoordinatorNoticeRouter } from "./notice-router.js";
import { CoordinatorPullRequestWatches } from "./pr-watches.js";
import type { OutboxItem } from "../nodes/node-mail.js";

const worlds: MailWorld[] = [];

async function world(): Promise<MailWorld> {
  const created = await MailWorld.create();
  worlds.push(created);
  return created;
}

afterEach(async () => {
  await Promise.all(worlds.splice(0).map((item) => item.close()));
});

/** A pipeline the main coordinator started, about to end. */
async function ownedPipeline(
  target: MailWorld,
): Promise<{ worker: MailActor; pipelineId: string }> {
  const main = await target.main();
  const worker = await target.addEnvironment("build-env");
  const pipelineId = "pipeline-1";
  await target.storage.saveBuildPipeline(pipelineId, target.projectId, worker.environmentId, 1, {
    id: pipelineId,
    environmentId: worker.environmentId,
    projectId: target.projectId,
    taskTitle: "Fix the parser",
    iteration: 1,
    phase: "building",
  });
  await target.storage.coordinators.saveCoordinatorWorkflowAssociation({
    id: `association-${pipelineId}`,
    projectId: target.projectId,
    coordinatorId: target.coordinatorId,
    conversationId: main.conversationId!,
    kind: "build-pipeline",
    resourceId: pipelineId,
    requestId: `request-${pipelineId}`,
    createdAt: new Date().toISOString(),
  });
  return { worker, pipelineId };
}

async function endPipeline(target: MailWorld, worker: MailActor, pipelineId: string) {
  await target.storage.saveBuildPipeline(pipelineId, target.projectId, worker.environmentId, 2, {
    id: pipelineId,
    environmentId: worker.environmentId,
    projectId: target.projectId,
    taskTitle: "Fix the parser",
    iteration: 1,
    phase: "complete",
    verificationResult: "pass",
  });
}

async function openMains(target: MailWorld): Promise<number> {
  const workspace = await target.storage.coordinators.getCoordinatorWorkspace(target.projectId);
  return (
    workspace?.conversations.filter((item) => item.role === "main" && !item.closedAt).length ?? 0
  );
}

function upTo(queued: Array<Partial<OutboxItem>>, route: CoordinatorNoticeRoute) {
  return {
    routeNotice: async () => route,
    queueNotice: async (_controllerId: string, item: Partial<OutboxItem>) => {
      queued.push(item);
    },
  };
}

const COMMAND: CoordinatorNoticeRoute = {
  kind: "command-node",
  controllerId: "bk_command",
  controllerName: "Command",
};

describe("a status wake", () => {
  test("on a leaf goes to the command node, and is counted as sent", async () => {
    const target = await world();
    const queued: Array<Partial<OutboxItem>> = [];
    target.coordinator.noticeRouter.setOutbox(upTo(queued, COMMAND));
    const { worker, pipelineId } = await ownedPipeline(target);
    await endPipeline(target, worker, pipelineId);
    await target.coordinator.statusWakes.observeWorkflow("build-pipeline", pipelineId);
    await target.deliver();

    expect(queued).toHaveLength(1);
    expect(queued[0]?.coordinatorNotice).toMatchObject({ kind: "repository", createSession: true });
    const main = await target.main();
    const inbox = await target.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    expect(inbox.messages).toHaveLength(0);
    // The same state observed again is not another notice.
    await target.coordinator.statusWakes.observeWorkflow("build-pipeline", pipelineId);
    expect(queued).toHaveLength(1);
  });

  test("standalone, a new event with no main running starts one", async () => {
    const target = await world();
    const { worker, pipelineId } = await ownedPipeline(target);
    await target.closeMain();
    expect(await openMains(target)).toBe(0);
    await endPipeline(target, worker, pipelineId);
    await target.coordinator.statusWakes.observeWorkflow("build-pipeline", pipelineId);
    expect(await openMains(target)).toBe(1);
    const main = await target.main();
    const inbox = await target.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    expect(inbox.messages).toHaveLength(1);
  });

  test("a sweep of older state starts nothing, and sends it when one opens", async () => {
    const target = await world();
    const { worker, pipelineId } = await ownedPipeline(target);
    await target.closeMain();
    await endPipeline(target, worker, pipelineId);

    await target.coordinator.statusWakes.reconcile();
    expect(await openMains(target)).toBe(0);

    await target.coordinator.ensureMainConversation(target.projectId);
    await target.coordinator.statusWakes.reconcile();
    const main = await target.main();
    const inbox = await target.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    expect(inbox.messages).toHaveLength(1);
  });

  test("a sweep on a leaf tells the command node not to start anything either", async () => {
    const target = await world();
    const queued: Array<Partial<OutboxItem>> = [];
    target.coordinator.noticeRouter.setOutbox(upTo(queued, COMMAND));
    const { worker, pipelineId } = await ownedPipeline(target);
    await endPipeline(target, worker, pipelineId);
    await target.coordinator.statusWakes.reconcile();
    expect(queued[0]?.coordinatorNotice).toMatchObject({
      kind: "repository",
      createSession: false,
    });
  });

  test("a worker's waiting notice stays with the coordinator that delegated to it", async () => {
    const target = await world();
    const queued: Array<Partial<OutboxItem>> = [];
    target.coordinator.noticeRouter.setOutbox(upTo(queued, COMMAND));
    const router = target.coordinator.noticeRouter;
    const delivered = await router.deliver({
      projectId: target.projectId,
      audience: "delegator",
      createSession: false,
      resourceId: "env-1",
      requestId: () => "status:waiting",
      upwardRequestId: "status:waiting",
      subject: "Worker waiting",
      body: "It is waiting on an approval.",
    });
    expect(delivered).toBe(true);
    expect(queued).toHaveLength(0);
  });
});

describe("a watched pull request", () => {
  async function watching(target: MailWorld, router: CoordinatorNoticeRouter) {
    await target.storage.updateProject(target.projectId, {
      gitUrl: "https://github.com/acme/app.git",
    });
    let now = Date.parse("2030-01-01T10:00:00.000Z");
    const reads: number[] = [];
    const state = {
      checksState: "pending",
      reviewDecision: "none",
      fail: false,
      merged: new Set<number>(),
    };
    const watches = new CoordinatorPullRequestWatches({
      storage: target.storage,
      noticeRouter: router,
      coalesceMs: 0,
      now: () => now,
      token: async () => "token",
      readStatus: async (_token, ref) => {
        if (state.fail) throw new Error("temporary read failure");
        reads.push(ref.number);
        return {
          title: "Add the watch",
          htmlUrl: "https://github.com/acme/app/pull/7",
          state: state.merged.has(ref.number) ? "merged" : "open",
          isDraft: false,
          checksState: state.checksState,
          mergeability: "blocked",
          reviewDecision: state.reviewDecision,
        } as never;
      },
      confirmDeleted: async () => false,
    });
    await watches.watch(target.projectId, { owner: "acme", repo: "app", number: 7 }, "rendered");
    return {
      watches,
      state,
      /** The pull requests read successfully, in order. */
      reads: () => reads,
      advance: () => {
        now += 60 * 60_000;
      },
    };
  }

  /** Mail with nothing to do with any pull request wakes the main coordinator. */
  async function wake(target: MailWorld, body: string) {
    const main = await target.main();
    const before = target.wakes(main);
    await target.coordinator.noticeRouter.deliver({
      projectId: target.projectId,
      createSession: false,
      resourceId: "pipeline-1",
      requestId: () => body,
      upwardRequestId: body,
      subject: "Pipeline finished",
      body,
    });
    await target.deliver();
    expect(target.wakes(main)).toBe(before + 1);
  }

  /** The notice states each of the main coordinator's wakes carried. */
  function states(target: MailWorld, main: MailActor): string[][] {
    return target
      .carriers(main)
      .map((turn) => turn.flatMap(({ notice }) => (notice ? [notice.state] : [])));
  }

  test("goes up from a leaf", async () => {
    const target = await world();
    const queued: Array<Partial<OutboxItem>> = [];
    target.coordinator.noticeRouter.setOutbox(upTo(queued, COMMAND));
    const { watches, state, advance } = await watching(target, target.coordinator.noticeRouter);
    await watches.sweep();
    advance();
    state.checksState = "success";
    await watches.sweep();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.requestId).toContain("pr-watch:");
    // Awareness: the command node may neither wake nor start a coordinator for it.
    expect(queued[0]?.coordinatorNotice).toMatchObject({ createSession: false, rideAlong: true });

    advance();
    state.merged.add(7);
    await watches.sweep();
    expect(queued).toHaveLength(2);
    expect(queued[1]?.coordinatorNotice).toMatchObject({ createSession: true });
    expect(queued[1]?.coordinatorNotice).not.toHaveProperty("rideAlong");
  });

  test("a change to its checks starts no coordinator", async () => {
    const target = await world();
    const { watches, state, advance } = await watching(target, target.coordinator.noticeRouter);
    await watches.sweep();
    await target.closeMain();
    advance();
    state.checksState = "failure";
    await watches.sweep();
    expect(await openMains(target)).toBe(0);
  });

  test("a change to its checks waits for the coordinator's next wake; a merge is one", async () => {
    const target = await world();
    const { watches, state, advance } = await watching(target, target.coordinator.noticeRouter);
    await watches.sweep();
    const main = await target.main();
    // More changes than one resource may wake a coordinator for in a row.
    for (let change = 0; change < 20; change++) {
      advance();
      state.checksState = change % 2 ? "success" : "failure";
      await watches.sweep();
    }
    await target.deliver();
    expect(target.wakes(main)).toBe(0);
    const waiting = await target.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    expect(waiting.messages).toHaveLength(20);
    expect(waiting.messages.every((message) => message.rideAlong === true)).toBe(true);
    // Only the latest still waits; each change replaced the one before it.
    expect(waiting.messages.filter((message) => message.placement === "pending-inject")).toEqual([
      expect.objectContaining({ subject: expect.stringContaining("checks passing") }),
    ]);

    advance();
    state.merged.add(7);
    await watches.sweep();
    await target.deliver();
    // The changes before it spent none of the budget that would hold it.
    expect(target.wakes(main)).toBe(1);
    const after = await target.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    const merged = after.messages.find((message) => message.notice?.state === "pr-merged");
    expect(merged?.placement).toBe("injected");
    expect(states(target, main)).toEqual([["pr-merged"]]);
    expect(after.messages.filter((message) => message.placement === "pending-inject")).toEqual([]);

    // Nothing about the merged pull request is left for a later, unrelated wake.
    await target.finishTurn(main);
    await wake(target, "unrelated");
    expect(target.wakes(main)).toBe(2);
    expect(target.carriers(main)[1]!.map((carrier) => carrier.body)).toEqual(["unrelated"]);
  });

  test("a wake carries the latest of more changes than one batch holds, with the whole state", async () => {
    const target = await world();
    const { watches, state, advance } = await watching(target, target.coordinator.noticeRouter);
    await watches.sweep();
    const main = await target.main();
    for (let change = 0; change < 14; change++) {
      advance();
      state.checksState = change % 2 ? "pending" : "failure";
      await watches.sweep();
    }
    advance();
    state.reviewDecision = "approved";
    await watches.sweep();
    await wake(target, "unrelated");

    expect(target.wakes(main)).toBe(1);
    const updates = target.carriers(main)[0]!.filter((carrier) => carrier.notice);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.body).toContain("acme/app: approved.");
    // The review change says nothing of the checks, and no earlier notice will.
    expect(updates[0]!.body).toContain(
      "Current state: open, checks running, no merge conflicts, approved.",
    );
  });

  test("a merge retires only its own pull request's waiting changes", async () => {
    const target = await world();
    const { watches, state, advance } = await watching(target, target.coordinator.noticeRouter);
    await watches.watch(target.projectId, { owner: "acme", repo: "app", number: 8 }, "rendered");
    await watches.sweep();
    const main = await target.main();
    advance();
    state.checksState = "failure";
    await watches.sweep();
    advance();
    state.merged.add(7);
    await watches.sweep();
    await target.deliver();
    expect(
      target.carriers(main)[0]!.map(({ notice }) => [notice?.pullRequest?.number, notice?.state]),
    ).toEqual([
      [8, "pr-checks-failed"],
      [7, "pr-merged"],
    ]);
  });

  test("a pull request watched again after it ended reports as usual", async () => {
    const target = await world();
    const { watches, state, advance } = await watching(target, target.coordinator.noticeRouter);
    await watches.sweep();
    const main = await target.main();
    advance();
    state.merged.add(7);
    await watches.sweep();
    await target.deliver();
    await target.finishTurn(main);

    state.merged.delete(7);
    advance();
    await watches.watch(target.projectId, { owner: "acme", repo: "app", number: 7 }, "opened");
    await watches.sweep();
    advance();
    state.checksState = "failure";
    await watches.sweep();
    await wake(target, "unrelated");
    expect(states(target, main)).toEqual([["pr-merged"], ["pr-checks-failed"]]);
  });

  test("a change left with a closed main does not follow its merge into the new one", async () => {
    const target = await world();
    const { watches, state, advance } = await watching(target, target.coordinator.noticeRouter);
    await watches.sweep();
    advance();
    state.checksState = "failure";
    await watches.sweep();
    await target.closeMain();
    advance();
    state.merged.add(7);
    await watches.sweep();
    await target.deliver();
    const main = await target.main();
    await target.finishTurn(main);
    await wake(target, "unrelated");
    expect(states(target, main).flat()).not.toContain("pr-checks-failed");
    const inbox = await target.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    expect(inbox.messages.filter((message) => message.placement === "pending-inject")).toEqual([]);
  });

  test("a merge seen by a later sweep is a new event and starts a coordinator", async () => {
    const target = await world();
    const { watches, state, advance } = await watching(target, target.coordinator.noticeRouter);
    await watches.sweep();
    await target.closeMain();
    advance();
    state.merged.add(7);
    await watches.sweep();
    expect(await openMains(target)).toBe(1);
  });

  test("the first sweep after a restart compares older state, so it starts nothing", async () => {
    const target = await world();
    const before = await watching(target, target.coordinator.noticeRouter);
    await before.watches.sweep();
    await target.closeMain();

    const after = await watching(target, target.coordinator.noticeRouter);
    // A no-op sweep must not consume this watch's startup baseline.
    await after.watches.sweep();
    before.advance();
    after.advance();
    after.state.merged.add(7);
    await after.watches.sweep();
    expect(await openMains(target)).toBe(0);
    expect(after.reads()).toContain(7);
  });
  test("failed and capped startup reads keep a separate baseline for every watch", async () => {
    const target = await world();
    const before = await watching(target, target.coordinator.noticeRouter);
    for (let number = 8; number <= 22; number++)
      await before.watches.watch(
        target.projectId,
        { owner: "acme", repo: "app", number },
        "rendered",
      );
    await before.watches.sweep();
    before.advance();
    await before.watches.sweep();
    await target.closeMain();
    const after = await watching(target, target.coordinator.noticeRouter);
    after.advance();
    after.state.fail = true;
    await after.watches.sweep();
    after.advance();
    after.state.fail = false;
    for (let number = 7; number <= 14; number++) after.state.merged.add(number);
    await after.watches.sweep();
    await after.watches.sweep();
    expect(new Set(after.reads()).size).toBe(16);
    expect(await openMains(target)).toBe(0);
    after.advance();
    after.state.merged.add(15);
    await after.watches.sweep();
    expect(await openMains(target)).toBe(1);
  });
});
