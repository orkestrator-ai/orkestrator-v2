import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { PlanningBridgeConnection } from "./planning.js";
import {
  FakeProvider,
  HEAD,
  PLANNER_REPLY,
  addProject,
  fakeGit,
  harness,
} from "./planning-test-support.js";

/**
 * Feature planning's hold on the project checkout: when it refreshes, how
 * long it keeps Git from moving it, and which bridge and agent read it.
 */
describe("FeaturePlanningService checkout", () => {
  test("a coordinator turn on a current checkout does not hold planning back", async () => {
    // A coordinator's launch_feature_plan runs inside its own turn.
    const git = fakeGit({ isCheckoutBusy: async () => true });
    const context = await harness({ serviceOptions: { projectGit: git } });
    try {
      await addProject(context.storage, context.dataDir);
      await context.start({ kind: "feature", userMessage: "Plan" });
      expect((await context.record())?.phase).toBe("running");
      expect(context.provider.sends).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("a checkout behind under a running turn waits, then fast-forwards and dispatches", async () => {
    let turnRunning = true;
    let behind = 2;
    const status = () =>
      ({
        branch: "main",
        headCommit: behind ? "b".repeat(40) : HEAD,
        upstream: "origin/main",
        upstreamCommit: HEAD,
        ahead: 0,
        behind,
        trackedChanges: 0,
        untrackedChanges: 0,
        repositoryOperationBlockedReason: null,
        remoteState: "fresh",
      }) as never;
    const git = fakeGit({
      isCheckoutBusy: async () => turnRunning,
      fetch: async () => status(),
      status: async () => status(),
      sync: async () => {
        behind = 0;
        return status();
      },
    });
    const context = await harness({ serviceOptions: { projectGit: git } });
    try {
      await addProject(context.storage, context.dataDir);
      await context.start({ kind: "feature", userMessage: "Plan" });
      expect((await context.record())?.phase).toBe("dispatching");
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("dispatching");
      expect(context.provider.sends).toHaveLength(0);
      expect(behind).toBe(2);

      turnRunning = false;
      await context.service.advanceNow(context.featureId);
      expect(behind).toBe(0);
      expect((await context.record())?.phase).toBe("running");
      expect(context.provider.sends).toHaveLength(1);
    } finally {
      await context.dispose();
    }
  });

  test("a busy checkout past the environment deadline fails with a retry", async () => {
    const git = fakeGit({ isMutationActive: () => true });
    const context = await harness({
      serviceOptions: { projectGit: git, environmentReadyDeadlineMs: 60_000 },
    });
    try {
      await addProject(context.storage, context.dataDir);
      await context.start({ kind: "feature", userMessage: "Plan" });
      const waiting = (await context.record())!;
      expect(waiting.phase).toBe("dispatching");
      await context.storage.kanban.mutateFeaturePlanning(
        context.featureId,
        waiting.operationId,
        (_plan, current) => {
          current.attemptStartedAt = new Date(0).toISOString();
        },
      );
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.failure).toMatchObject({
        code: "environment",
        retryPhase: "dispatching",
      });
      expect(context.provider.sends).toHaveLength(0);
    } finally {
      await context.dispose();
    }
  });

  test("the checkout stays reserved from the refresh until the dispatch is recorded", async () => {
    const git = fakeGit();
    const context = await harness({ serviceOptions: { projectGit: git } });
    const seen: Array<{ at: string; reserved: number; dispatchId?: string }> = [];
    const create = context.provider.createSession.bind(context.provider);
    context.provider.createSession = async (...args) => {
      seen.push({ at: "session", reserved: git.reserved() });
      return create(...args);
    };
    context.provider.onSendStart = () => {
      // Synchronous hook: the record is read after the send returns below.
      seen.push({ at: "send", reserved: git.reserved() });
    };
    try {
      await addProject(context.storage, context.dataDir);
      await context.start({ kind: "feature", userMessage: "Plan" });
      expect(seen).toEqual([
        { at: "session", reserved: 1 },
        { at: "send", reserved: 1 },
      ]);
      expect(git.calls.slice(0, 3)).toEqual(["fetch", "reserve", "release"]);
      expect(git.reserved()).toBe(0);
      // From here on the recorded dispatch is what keeps the checkout busy.
      const active = await context.storage.kanban.listActiveFeaturePlanning();
      expect(active.some((turn) => turn.dispatchId)).toBe(true);
    } finally {
      await context.dispose();
    }
  });

  test("a checkout moved between the refresh and the reservation is refreshed again", async () => {
    let moved = true;
    const git = fakeGit({
      status: async () =>
        ({
          branch: moved ? "other" : "main",
          headCommit: HEAD,
          upstream: "origin/main",
          behind: 0,
          remoteState: "fresh",
        }) as never,
    });
    const context = await harness({ serviceOptions: { projectGit: git } });
    try {
      await addProject(context.storage, context.dataDir);
      await context.start({ kind: "feature", userMessage: "Plan" });
      expect(context.provider.sends).toHaveLength(0);
      expect(git.reserved()).toBe(0);
      expect((await context.record())?.phase).toBe("dispatching");

      moved = false;
      await context.service.advanceNow(context.featureId);
      expect(context.provider.sends).toHaveLength(1);
      // Every reservation taken, including the ones given back, was released.
      expect(git.calls.filter((call) => call === "reserve").length).toBe(
        git.calls.filter((call) => call === "release").length,
      );
      expect(git.reserved()).toBe(0);
    } finally {
      await context.dispose();
    }
  });

  test("a turn past its deadline stays active until the provider confirms it stopped", async () => {
    const context = await harness({ serviceOptions: { replyDeadlineMs: 60_000 } });
    try {
      await context.start({ kind: "feature", userMessage: "Plan" });
      const running = (await context.record())!;
      await context.storage.kanban.mutateFeaturePlanning(
        context.featureId,
        running.operationId,
        (_plan, current) => {
          current.dispatchedAt = new Date(0).toISOString();
        },
      );
      // The provider ignores the first abort and keeps working.
      await context.service.advanceNow(context.featureId);
      expect(context.provider.aborted).toEqual(["session-existing"]);
      expect((await context.record())?.phase).toBe("running");
      expect(
        (await context.storage.kanban.listActiveFeaturePlanning()).map((turn) => turn.featureId),
      ).toEqual([context.featureId]);
      // Asked again only after the abort interval, not on every pass.
      await context.service.advanceNow(context.featureId);
      expect(context.provider.aborted).toHaveLength(1);

      context.provider.activityState = "idle";
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBe("failed");
      expect(await context.storage.kanban.listActiveFeaturePlanning()).toEqual([]);
    } finally {
      await context.dispose();
    }
  });

  test("each fresh dispatch re-admits the bridge and a moved checkout gets a new session", async () => {
    const connections: PlanningBridgeConnection[] = [];
    const providers = [new FakeProvider(), new FakeProvider()];
    const starts: string[] = [];
    const context = await harness({
      admitBridges: true,
      serviceOptions: {
        projectGit: fakeGit(),
        createProvider: (connection) => {
          connections.push(connection);
          return providers[connections.length - 1]!;
        },
      },
      invoke:
        () =>
        async <T>(command: string) => {
          if (command.startsWith("start_local_")) {
            starts.push(command);
            return { port: 4100, authToken: "bridge-token" } as T;
          }
          return [] as T;
        },
    });
    const settle = async (provider: FakeProvider) => {
      provider.reply(PLANNER_REPLY);
      await context.service.advanceNow(context.featureId);
      await context.service.advanceNow(context.featureId);
      expect((await context.record())?.phase).toBeUndefined();
    };
    try {
      const moved = path.join(context.dataDir, "moved");
      await fs.mkdir(moved);
      await addProject(context.storage, context.dataDir);

      await context.start({ kind: "feature", userMessage: "First" });
      await settle(providers[0]!);
      await context.start({ kind: "feature", userMessage: "Second" });
      await settle(providers[0]!);
      // Admission ran for both turns and answered with the same bridge.
      expect(starts).toEqual(["start_local_codex_server_cmd", "start_local_codex_server_cmd"]);
      expect(connections).toHaveLength(1);
      expect(providers[0]!.created).toHaveLength(1);
      expect(providers[0]!.sends).toHaveLength(2);

      await context.storage.updateProject("project-1", { localPath: moved });
      await context.start({ kind: "feature", userMessage: "Third" });
      expect(connections).toHaveLength(2);
      expect(connections[1]!.directory).toBe(await fs.realpath(moved));
      expect(providers[0]!.disposeCount).toBe(1);
      expect(providers[1]!.created).toHaveLength(1);
      expect(providers[1]!.sends).toHaveLength(1);
      // A fresh session in the new directory is given the whole transcript.
      expect(providers[1]!.sends[0]!.prompt).toContain("Persisted transcript");
    } finally {
      await context.dispose();
    }
  });
});

describe("FeaturePlanningService agent", () => {
  test("a request naming no agent runs on an eligible one, not a fixed default", async () => {
    const context = await harness();
    try {
      const config = await context.storage.loadConfig();
      await context.storage.saveConfig({
        ...config,
        global: { ...config.global, enabledAgentPlatforms: ["claude"] },
      });
      await context.service.start({
        featureId: context.featureId,
        kind: "feature",
        userMessage: "Plan",
      });
      expect((await context.record())?.agent).toBe("claude");
    } finally {
      await context.dispose();
    }
  });

  test("the plan's own agent is kept while it is still eligible", async () => {
    const context = await harness();
    try {
      await context.storage.kanban.updateFeaturePlan(context.featureId, { agent: "claude" });
      await context.service.start({
        featureId: context.featureId,
        kind: "feature",
        userMessage: "Plan",
      });
      expect((await context.record())?.agent).toBe("claude");
    } finally {
      await context.dispose();
    }
  });
});
