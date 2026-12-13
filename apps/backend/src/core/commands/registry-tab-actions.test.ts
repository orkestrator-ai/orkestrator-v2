import { implementPlanPrompt } from "@orkestrator/protocol/git-workflow-prompts";
import {
  reviewDigest,
  type TabActionSnapshot,
} from "@orkestrator/protocol/contract/domains/native-sessions";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCommandRegistry } from "./registry.js";
import type { CommandContext } from "./context.js";
import { StorageService } from "../storage/service.js";

describe("tab operations", () => {
  let dataDir: string;
  let storage: StorageService;

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-terminal-job-restart-"));
    storage = new StorageService(dataDir);
    await storage.init();
    await storage.addEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "Ready environment",
      branch: "main",
      containerId: null,
      status: "running",
      setupPhase: "ready",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
      worktreePath: dataDir,
    });
  });

  afterEach(async () => {
    storage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const target = { environmentId: "env-1", tabId: "tab-review" };
  const sessionId = "private-session";
  const message = { id: "answer", role: "assistant", content: "Ready", planReview: true };
  const view = {
    sessionId,
    turn: { phase: "idle" },
    messages: [message],
    interactions: [],
    composer: { selectedModeId: "plan" },
  };
  function client() {
    const registry = createCommandRegistry();
    const service = {
      getProjection: mock(async () => view),
      updateProjectionControls: mock(async () => ({
        ...view,
        composer: { selectedModeId: "build" },
      })),
      dispatchIntent: mock(async () => ({ outcome: "accepted" })),
      forkProjectionSession: mock(async () => ({
        sessionId: "private-fork",
        controls: { modelId: "selected-model" },
      })),
      adoptSession: mock(async (input: { logicalSessionKey: string; providerSessionId: string }) =>
        storage.adoptNativeAgentSession({
          key: nativeAgentSessionStorageKey(target.environmentId, "codex", input.logicalSessionKey),
          environmentId: target.environmentId,
          logicalSessionKey: input.logicalSessionKey,
          agent: "codex",
          providerSessionId: input.providerSessionId,
          origin: "interactive-native",
        }),
      ),
    };
    const context = {
      storage,
      nativeAgents: service,
      runtime: { tabLaunchShutdown: new AbortController() },
    } as unknown as CommandContext;
    const invoke = async (name: string, input: Record<string, unknown>) =>
      (await registry.get(name)!(input, context)) as TabActionSnapshot;
    const read = (kind: string) => invoke("get_tab_action", { ...target, kind });
    async function args(kind: string) {
      const { namespace, installationId } = await read(kind);
      return { ...target, requestId: "action-1", namespace, installationId };
    }
    return { registry, service, invoke, read, args };
  }
  async function seed() {
    const logicalSessionKey = nativeTabLogicalSessionKey(target.environmentId, target.tabId);
    await storage.ensureNativeAgentJobTab({
      ...target,
      agent: "codex",
      providerSessionId: sessionId,
      isReviewTab: true,
    });
    await storage.adoptNativeAgentSession({
      key: nativeAgentSessionStorageKey(target.environmentId, "codex", logicalSessionKey),
      environmentId: target.environmentId,
      logicalSessionKey,
      agent: "codex",
      providerSessionId: sessionId,
      origin: "interactive-native",
    });
  }
  test("two clients observe one launch through setup, lost reply, remount and backend restart", async () => {
    const one = client(),
      two = client();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const bootstrap = mock(async () => {
      started.resolve();
      await gate.promise;
      return { bootstrapped: true };
    });
    one.registry.set("create_local_terminal_session", async () => ({ sessionId: "pty" }));
    one.registry.set("start_local_terminal_session", async () => undefined);
    one.registry.set("bootstrap_terminal_session", bootstrap);
    const args = { ...(await one.args("launch")), tabType: "plain", command: "echo private" };
    await expect(
      one.invoke("start_tab_launch", { ...args, installationId: "wrong-node" }),
    ).rejects.toThrow("identity");
    await storage.updateEnvironment(target.environmentId, { setupPhase: "running" });
    const lost = one.invoke("start_tab_launch", args);
    for (let tries = 0; tries < 100; tries++) {
      if ((await two.read("launch")).operation?.stage === "waiting-ready") break;
      await Bun.sleep(5);
    }
    expect((await two.read("launch")).operation?.stage).toBe("waiting-ready");
    expect(bootstrap).not.toHaveBeenCalled();
    await storage.updateEnvironment(target.environmentId, { setupPhase: "ready" });
    await started.promise;
    const running = await two.invoke("start_tab_launch", args);
    expect(running.operation?.stage).toBe("launching");
    await expect(two.invoke("start_tab_launch", { ...args, command: "different" })).rejects.toThrow(
      /different request/,
    );
    gate.resolve();
    await lost;
    storage.close();
    storage = new StorageService(dataDir);
    await storage.init();
    const reloaded = client();
    const result = await reloaded.invoke("start_tab_launch", args);
    expect(result.operation?.state).toBe("succeeded");
    expect(result.operation!.revision).toBeGreaterThan(running.operation!.revision);
    expect(await reloaded.read("launch")).toEqual(result);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });
  test("after adoption fails a different client finishes the same private child after restart", async () => {
    await seed();
    const a = client();
    a.service.adoptSession.mockImplementationOnce(async () => {
      throw new Error("offline");
    });
    const input = { ...(await a.args("fork")), agent: "codex", sessionId };
    const failed = await a.invoke("start_session_fork", input);
    expect(failed.operation?.actions).toEqual(["finish-fork"]);
    storage.close();
    storage = new StorageService(dataDir);
    await storage.init();
    const b = client();
    const pending = await b.read("fork");
    expect(pending).toEqual(failed);
    expect(JSON.stringify(pending)).not.toContain("private");
    const done = await b.invoke("finish_session_fork", {
      ...target,
      operationId: pending.operation!.operationId,
      installationId: pending.installationId,
    });
    expect(done.operation?.state).toBe("succeeded");
    const destination = nativeTabLogicalSessionKey(target.environmentId, done.operation!.tabId);
    expect(
      (
        await storage.getNativeAgentSession(
          nativeAgentSessionStorageKey(target.environmentId, "codex", destination),
        )
      )?.providerSessionId,
    ).toBe("private-fork");
    expect(b.service.adoptSession).toHaveBeenCalledWith(
      expect.objectContaining({
        logicalSessionKey: nativeTabLogicalSessionKey(target.environmentId, done.operation!.tabId),
        providerSessionId: "private-fork",
        controls: { modelId: "selected-model" },
      }),
    );
    expect(await b.invoke("start_session_fork", input)).toEqual(done);
    expect(b.service.forkProjectionSession).not.toHaveBeenCalled();
    expect(a.service.forkProjectionSession).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await storage.getPaneLayout(target.environmentId))).not.toContain(
      "initialPrompt",
    );
  });
  test.each(["implement", "address"])(
    "%s checks message and confirmed controls before a single dispatch",
    async (kind) => {
      await seed();
      const a = client();
      const input = {
        ...(await a.args(kind)),
        kind,
        agent: "codex",
        sessionId,
        messageId: message.id,
        reviewHash: reviewDigest(message),
        ...(kind === "implement"
          ? { implementation: "The plan is approved. Exit plan mode and implement it." }
          : {}),
      };
      const run = (overrides: Record<string, unknown>) =>
        a.invoke("start_reviewed_prompt", { ...input, ...overrides });
      expect((await run({ reviewHash: "stale" })).operation?.state).toBe("failed");
      expect(a.service.updateProjectionControls).not.toHaveBeenCalled();
      a.service.updateProjectionControls.mockImplementationOnce(async () => view);
      expect((await run({ requestId: "bad-mode" })).operation?.state).toBe("failed");
      expect(a.service.dispatchIntent).not.toHaveBeenCalled();
      const success = await run({ requestId: "ok" });
      expect(success.operation?.state).toBe("succeeded");
      expect(await run({ requestId: "ok" })).toEqual(success);
      await expect(run({ requestId: "concurrent-click" })).rejects.toThrow("attention");
      expect(a.service.dispatchIntent).toHaveBeenCalledTimes(1);
      expect(a.service.dispatchIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          requireProviderSessionId: sessionId,
          mode: "build",
          requireSessionMode: "build",
          requestId: success.operation!.operationId,
        }),
      );
    },
  );

  test("a dead owner after a PTY write is inspect-only even for another request key", async () => {
    const a = client();
    const args = { ...(await a.args("launch")), tabType: "plain", command: "run" };
    const gate = Promise.withResolvers<void>();
    const written = Promise.withResolvers<void>();
    a.registry.set("create_local_terminal_session", async () => ({ sessionId: "pty" }));
    a.registry.set("start_local_terminal_session", async () => undefined);
    const bootstrap = mock(async () => {
      written.resolve();
      await gate.promise;
      return { bootstrapped: true };
    });
    a.registry.set("bootstrap_terminal_session", bootstrap);
    const original = a.invoke("start_tab_launch", args).catch(() => null);
    await written.promise;
    const running = (await a.read("launch")).operation!;
    await storage.publicOperations.updatePublicOperation(running.operationId, (row) => ({
      ...row,
      generation: "previous",
      resolved: { kind: "launch" },
    }));
    try {
      const b = client();
      const interrupted = await b.invoke("start_tab_launch", args);
      expect(interrupted.operation?.actions).toEqual(["inspect"]);
      await expect(b.invoke("start_tab_launch", { ...args, requestId: "repeat" })).rejects.toThrow(
        "attention",
      );
    } finally {
      gate.resolve();
      await original;
    }
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect((await a.read("launch")).operation?.state).toBe("interrupted");
  });
  test("a setup handoff with a lost reply cannot bootstrap the same opening prompt again", async () => {
    const a = client();
    const env = await storage.updateEnvironment(target.environmentId, { pendingAgentLaunch: true });
    a.registry.set("create_local_terminal_session", async () => ({ sessionId: "pty" }));
    a.registry.set("start_local_terminal_session", async () => undefined);
    const bootstrap = mock(async () => ({ bootstrapped: true }));
    a.registry.set("bootstrap_terminal_session", bootstrap);
    const args = {
      environmentId: env.id,
      tabId: "startup-agent",
      requestId: "startup-" + env.startupLaunchGeneration,
      tabType: "codex",
      activateTab: "setup-handoff",
      data: "codex 'opening'\n",
    };
    await a.invoke("launch_terminal_job", args);
    storage.close();
    storage = new StorageService(dataDir);
    await storage.init();
    await client().invoke("launch_terminal_job", args);
    expect(bootstrap).toHaveBeenCalledTimes(1);
  });

  test("the last plan body must still match after controls settle, even under the same message id", async () => {
    await seed();
    const a = client();
    const plan = (body: string) => ({
      ...message,
      parts: [
        {
          toolUseId: "plan1",
          toolName: "create_plan",
          toolState: "success",
          toolArgs: { plan: body },
        },
      ],
    });
    const before = plan("original");
    const changed = plan("changed");
    a.service.getProjection.mockImplementation(async () => ({ ...view, messages: [before] }));
    a.service.updateProjectionControls.mockImplementationOnce(async () => ({
      ...view,
      composer: { selectedModeId: "build" },
      messages: [changed],
    }));
    const args = {
      ...(await a.args("implement")),
      kind: "implement",
      agent: "codex",
      sessionId,
      messageId: before.id,
      reviewHash: reviewDigest(before),
      implementation: implementPlanPrompt({ key: "tool:plan1" }, "original"),
    };
    expect((await a.invoke("start_reviewed_prompt", args)).operation?.actions).toEqual(["review"]);
    expect(a.service.updateProjectionControls).toHaveBeenCalledTimes(1);
    expect(a.service.dispatchIntent).not.toHaveBeenCalled();
    expect(
      (
        await a.invoke("start_reviewed_prompt", {
          ...args,
          requestId: "changed-body",
          implementation: implementPlanPrompt({ key: "tool:plan1" }, "forged"),
        })
      ).operation?.state,
    ).toBe("failed");
    expect(a.service.updateProjectionControls).toHaveBeenCalledTimes(1);
  });

  test("a terminal follow-up requires a review tab on the exact visible output generation", async () => {
    const a = client();
    const args = {
      ...(await a.args("terminal-address")),
      kind: "terminal-address",
      agent: "codex",
      sessionId: "pty",
      messageId: "1:3",
      reviewHash: "cursor",
    };
    const write = mock((_line: string) => {});
    const context = {
      storage,
      runtime: {
        terminals: {
          sessionConfig: () => ({
            kind: "local",
            trackEnvironmentActivity: true,
            environmentId: target.environmentId,
          }),
          isBootstrapped: () => true,
          sessionIdForStableKey: () => "pty",
          outputGeneration: () => 2,
          outputRevision: () => 3,
          process: () => ({ write }),
          recordInputActivity: mock(() => {}),
        },
      },
    } as unknown as CommandContext;
    const start = async (input: typeof args) =>
      (await a.registry.get("start_reviewed_prompt")!(input, context)) as TabActionSnapshot;
    expect((await start(args)).operation?.state).toBe("failed");
    await storage.ensureTerminalJobTab({
      ...target,
      type: "codex",
      isReviewTab: true,
      terminalSessionId: "pty",
    });
    expect((await start({ ...args, requestId: "stale" })).operation?.state).toBe("failed");
    expect(write).not.toHaveBeenCalled();
    const fresh = { ...args, requestId: "fresh", messageId: "2:3" };
    expect((await start(fresh)).operation?.state).toBe("succeeded");
    await start(fresh);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
