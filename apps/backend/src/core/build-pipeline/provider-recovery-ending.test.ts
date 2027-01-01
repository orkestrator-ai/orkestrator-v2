/**
 * A build that waits for an account has not ended: its ticket and source hear
 * nothing until it does, and it goes on only in a checkout nobody else uses
 * (`provider-recovery.ts`, `reconcileTerminalState`, `workspace-writers.ts`).
 */
import { describe, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { WorkspaceWriters } from "../workspace-writers.js";
import type { StepSignIn } from "./provider-recovery.js";
import { buildPipelineObligation } from "./scheduling.js";
import {
  mutateStored,
  pipeline,
  startBuilding,
  withService,
  type FakeProvider,
} from "./service-test-support.js";
import { commit, FakeRepository, testList, withNewOrderBuild } from "./test-step-test-support.js";

const SIGNED_OUT = { error: "refused", failureReason: "authentication" };
const BILLING = { error: "no credit", failureReason: "billing" };

function signedOutMachine() {
  const login: StepSignIn = { ranOn: "a", next: "a", signedIn: false, busy: false };
  return {
    read: async () => ({ ...login }),
    signIn: (next: string) => Object.assign(login, { next, signedIn: true }),
  };
}

/** Every session answers `state.failure` while it is set, and none has a result. */
function stopping(provider: FakeProvider, state: { failure: typeof SIGNED_OUT | null }) {
  provider.structured = async () => null as never;
  Object.assign(provider, {
    observeSession: async () =>
      state.failure ? { status: "error", ...state.failure } : { status: "running" },
  });
}

const waiting = (value: BuildPipeline) => value.providerRecovery?.pending?.state === "account";

describe("the ticket and source of a build that waits", () => {
  test("a board ticket stays where it is, and moves once when the build ends", async () => {
    const machine = signedOutMachine();
    await withService(
      async (service, storage, provider, invocations, controls) => {
        controls.kanbanTasks.set("task-1", { id: "task-1", status: "backlog", comments: [] });
        const { started } = await startBuilding(service, storage, {
          taskId: "task-1",
          source: { type: "kanban", taskId: "task-1" },
        });
        const ticket = () => controls.kanbanTasks.get("task-1")!;
        expect(ticket().status).toBe("in-progress");
        const comments = ticket().comments.length;
        const state: { failure: typeof SIGNED_OUT | null } = { failure: SIGNED_OUT };
        stopping(provider, state);
        for (let pass = 0; pass < 3; pass += 1) await service.advanceNow(started.id);
        let current = await pipeline(storage, started.id);
        expect(current.phase).toBe("failed");
        expect(waiting(current)).toBe(true);
        expect(buildPipelineObligation(current)).toBe("account-wait");
        expect(current.completionCommentStatus).toBeUndefined();
        expect(ticket().status).toBe("in-progress");
        expect(ticket().comments).toHaveLength(comments);

        machine.signIn("b");
        state.failure = null;
        await service.advanceNow(started.id);
        expect((await pipeline(storage, started.id)).phase).toBe("building");
        state.failure = BILLING;
        const moves = () =>
          invocations.filter(
            ({ command, args }) => command === "update_kanban_task" && args.status === "backlog",
          ).length;
        expect(moves()).toBe(0);
        for (let pass = 0; pass < 5; pass += 1) await service.advanceNow(started.id);
        current = await pipeline(storage, started.id);
        expect(current.phase).toBe("failed");
        expect(current.completionCommentStatus).toBe("posted");
        expect(ticket().status).toBe("backlog");
        expect(moves()).toBe(1);
      },
      { stepSignIn: machine.read },
    );
  });

  test("an issue gets one comment, when the wait ends without an account", async () => {
    await withService(
      async (service, storage, provider, invocations) => {
        const { started } = await startBuilding(service, storage, {
          source: {
            type: "github",
            repositoryOwner: "acme",
            repositoryName: "repo",
            issueNumber: 1,
            issueUrl: "https://github.com/acme/repo/issues/1",
            status: "open",
          },
        });
        stopping(provider, { failure: SIGNED_OUT });
        const posted = () =>
          invocations.filter(({ command }) => command === "post_github_completion_comment").length;
        for (let pass = 0; pass < 3; pass += 1) await service.advanceNow(started.id);
        expect(waiting(await pipeline(storage, started.id))).toBe(true);
        expect(posted()).toBe(0);

        await mutateStored(storage, started.id, (snapshot) => {
          snapshot.providerRecovery!.pending!.since = new Date(0).toISOString();
        });
        for (let pass = 0; pass < 3; pass += 1) await service.advanceNow(started.id);
        const ended = await pipeline(storage, started.id);
        expect(ended.error).toContain("no longer waits for an account");
        expect(ended.completionCommentStatus).toBe("posted");
        expect(posted()).toBe(1);
      },
      { stepSignIn: signedOutMachine().read },
    );
  });

  test("a later build of the ticket keeps its column when the waiting one gives up", async () => {
    await withService(
      async (service, storage, provider, _invocations, controls) => {
        controls.kanbanTasks.set("task-1", { id: "task-1", status: "backlog", comments: [] });
        const { started } = await startBuilding(service, storage, {
          taskId: "task-1",
          source: { type: "kanban", taskId: "task-1" },
        });
        stopping(provider, { failure: SIGNED_OUT });
        await service.advanceNow(started.id);
        const held = await pipeline(storage, started.id);
        expect(waiting(held)).toBe(true);
        const later: BuildPipeline = {
          ...held,
          id: "later-build",
          createdAt: new Date(Date.parse(held.createdAt) + 60_000).toISOString(),
        };
        const list = storage.listAllBuildPipelines.bind(storage);
        storage.listAllBuildPipelines = async () => {
          const records = await list();
          return [...records, { ...records[0]!, id: later.id, snapshot: later }];
        };
        await service.advanceNow(started.id);
        const ended = await pipeline(storage, started.id);
        expect(ended.error).toContain("no longer waits for an account");
        expect(ended.completionCommentStatus).toBe("posted");
        expect(controls.kanbanTasks.get("task-1")!.status).toBe("in-progress");
      },
      { stepSignIn: signedOutMachine().read },
    );
  });
});

test("a graph run that uses the checkout keeps the step waiting, and costs it nothing", async () => {
  const machine = signedOutMachine();
  let graph: { writers: number; readers: number } | null = { writers: 0, readers: 0 };
  let writers: WorkspaceWriters | undefined;
  await withService(
    async (service, storage, provider) => {
      await writers!.ready();
      const { started } = await startBuilding(service, storage);
      const state: { failure: typeof SIGNED_OUT | null } = { failure: SIGNED_OUT };
      stopping(provider, state);
      await service.advanceNow(started.id);
      const held = await pipeline(storage, started.id);
      expect(waiting(held)).toBe(true);

      machine.signIn("b");
      state.failure = null;
      // A Build step writes, so a reader keeps it out as a writer does.
      for (graph of [{ writers: 1, readers: 0 }, { writers: 0, readers: 1 }, null]) {
        await service.advanceNow(started.id);
        expect(await pipeline(storage, started.id)).toEqual(held);
      }

      graph = { writers: 0, readers: 0 };
      await service.advanceNow(started.id);
      const current = await pipeline(storage, started.id);
      expect(current.phase).toBe("building");
      expect(current.providerRecovery?.accountContinuations).toBe(1);
      expect(writers!.externalHold("env-1")).toMatchObject({ writers: 1 });
    },
    {
      stepSignIn: machine.read,
      workspaceWriters: (storage) => {
        writers = new WorkspaceWriters(storage);
        writers.setGraphHoldProbe(() => graph);
        return writers;
      },
    },
  );
  writers?.dispose();
});

test("a build that tests after its fixes opens its one reviewer once after the sign-in", async () => {
  const machine = signedOutMachine();
  const repo = new FakeRepository();
  repo.handovers = [{ list: testList(["src/app.test.ts"]), commit: commit("a") }];
  let signedIn = false;
  await withNewOrderBuild(
    repo,
    async (build) => {
      const create = build.provider.createSession.bind(build.provider);
      build.provider.createSession = async (phase, label, options) => {
        if (phase === "review" && !signedIn) throw new Error("Claude isn't signed in");
        return create(phase, label, options);
      };
      const failed = await build.until(({ phase }) => phase === "failed");
      expect(failed.failureContext?.phase).toBe("reviewing");
      expect(failed.providerRecovery).toMatchObject({
        phase: "reviewing",
        pending: { state: "account" },
      });
      expect(failed.providerRecovery!.pending).not.toHaveProperty("sessionId");
      expect(failed.sessions.map(({ phase }) => phase)).toEqual(["build"]);

      signedIn = true;
      machine.signIn("b");
      expect((await build.pass()).phase).toBe("reviewing");
      const done = await build.until(({ phase }) => phase === "complete");
      expect(done.sessions.filter(({ phase }) => phase === "review")).toHaveLength(1);
      expect(build.provider.created.filter(({ phase }) => phase === "review")).toHaveLength(1);
      expect(build.provider.created.filter(({ phase }) => phase === "build")).toHaveLength(1);
    },
    {},
    { stepSignIn: machine.read },
  );
});
