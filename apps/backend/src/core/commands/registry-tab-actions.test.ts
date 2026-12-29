import {
  APPROVE_PLAN_PROMPT,
  implementPlanPrompt,
} from "@orkestrator/protocol/git-workflow-prompts";
import { PromptRejectedError } from "../agent-provider-contract.js";
import {
  reviewDigest,
  type TabActionSnapshot,
} from "@orkestrator/protocol/contract/domains/native-sessions";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import { buildTerminalAgentLaunchCommand } from "@orkestrator/protocol/terminal-agent-launch";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCommandRegistry } from "./registry.js";
import type { CommandContext } from "./context.js";
import { StorageService } from "../storage/service.js";
import { withShellLaunchNotes } from "../terminal-project-notes.js";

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
      updateProjectionControls: mock(async (_input?: { update: { mode: string } }) => ({
        ...view,
        composer: { selectedModeId: "build" },
      })),
      dispatchIntent: mock(
        async (_input?: Record<string, unknown>): Promise<Record<string, unknown>> => ({
          outcome: "accepted",
        }),
      ),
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
    // The switch to Build is reverted when nothing was sent, so the plan card
    // and its retry come back.
    expect(a.service.updateProjectionControls).toHaveBeenCalledTimes(2);
    expect(a.service.updateProjectionControls.mock.calls[1]).toEqual([
      expect.objectContaining({ update: { mode: "plan" } }),
    ]);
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
    expect(a.service.updateProjectionControls).toHaveBeenCalledTimes(2);
  });

  async function reviewInput(
    a: ReturnType<typeof client>,
    kind: string,
    reviewed: Record<string, unknown> = message,
    implementation = APPROVE_PLAN_PROMPT,
  ) {
    return {
      ...(await a.args(kind)),
      kind,
      agent: "codex",
      sessionId,
      messageId: String(reviewed.id),
      reviewHash: reviewDigest(reviewed),
      ...(kind === "implement" ? { implementation } : {}),
    };
  }

  test("a retired request id stays inspect-only and blocks another key for the same review", async () => {
    await seed();
    const a = client();
    a.service.dispatchIntent.mockImplementationOnce(async () => ({
      outcome: "rejected",
      error: "lost",
      requestIdRetired: true,
    }));
    const input = await reviewInput(a, "address");
    const first = await a.invoke("start_reviewed_prompt", input);
    expect(first.operation?.state).toBe("interrupted");
    expect(first.operation?.actions).toEqual(["inspect"]);
    storage.close();
    storage = new StorageService(dataDir);
    await storage.init();
    const b = client();
    expect((await b.read("address")).operation?.actions).toEqual(["inspect"]);
    await expect(
      b.invoke("start_reviewed_prompt", { ...input, requestId: "second-key" }),
    ).rejects.toThrow("attention");
    expect(b.service.dispatchIntent).not.toHaveBeenCalled();
  });

  test("a definite provider refusal is not submitted and the same review may be retried", async () => {
    await seed();
    const a = client();
    a.service.dispatchIntent.mockImplementationOnce(async () => ({
      outcome: "rejected",
      error: "refused",
    }));
    const input = await reviewInput(a, "address");
    expect((await a.invoke("start_reviewed_prompt", input)).operation?.actions).toEqual(["review"]);
    const retry = await a.invoke("start_reviewed_prompt", { ...input, requestId: "retry" });
    expect(retry.operation?.state).toBe("succeeded");
  });

  test("implement retries after the Build switch succeeded but dispatch was refused", async () => {
    await seed();
    const a = client();
    let mode = "plan";
    a.service.getProjection.mockImplementation(async () => ({
      ...view,
      composer: { selectedModeId: mode },
    }));
    a.service.updateProjectionControls.mockImplementation(
      async (input?: { update: { mode: string } }) => {
        mode = input!.update.mode;
        return { ...view, composer: { selectedModeId: mode } };
      },
    );
    a.service.dispatchIntent.mockImplementationOnce(async () => ({
      outcome: "rejected",
      error: "refused",
    }));
    const input = await reviewInput(a, "implement");
    expect((await a.invoke("start_reviewed_prompt", input)).operation?.actions).toEqual(["review"]);
    // The refusal came after dispatch began, so the session stays in Build.
    expect(mode).toBe("build");
    const retry = await a.invoke("start_reviewed_prompt", { ...input, requestId: "retry" });
    expect(retry.operation?.state).toBe("succeeded");
    expect(a.service.dispatchIntent).toHaveBeenCalledTimes(2);
    expect(a.service.dispatchIntent.mock.calls[1]).toEqual([
      expect.objectContaining({ requestId: retry.operation!.operationId, mode: "build" }),
    ]);
    // Build was already confirmed; the retry did not write the controls again.
    expect(a.service.updateProjectionControls).toHaveBeenCalledTimes(1);
  });

  test("the generic Approve plan prompt implements a turn with a finished plan card", async () => {
    await seed();
    const a = client();
    const planned = {
      ...message,
      parts: [{ toolUseId: "plan1", toolName: "create_plan", toolState: "success", toolArgs: {} }],
    };
    a.service.getProjection.mockImplementation(async () => ({ ...view, messages: [planned] }));
    a.service.updateProjectionControls.mockImplementation(async () => ({
      ...view,
      messages: [planned],
      composer: { selectedModeId: "build" },
    }));
    const input = await reviewInput(a, "implement", planned);
    const done = await a.invoke("start_reviewed_prompt", input);
    expect(done.operation?.state).toBe("succeeded");
    expect(a.service.dispatchIntent).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: APPROVE_PLAN_PROMPT }),
    );
    const pending = {
      ...planned,
      id: "pending-plan",
      parts: [{ toolUseId: "plan2", toolName: "create_plan", toolState: "pending" }],
    };
    a.service.getProjection.mockImplementation(async () => ({ ...view, messages: [pending] }));
    const refused = await a.invoke("start_reviewed_prompt", {
      ...(await reviewInput(a, "implement", pending)),
      requestId: "pending",
    });
    expect(refused.operation?.state).toBe("failed");
    expect(a.service.dispatchIntent).toHaveBeenCalledTimes(1);
  });

  test("a native text edit under the same message id invalidates the review", async () => {
    await seed();
    const a = client();
    const reviewed = { ...message, parts: [{ type: "text", content: "Fix the parser" }] };
    const edited = { ...message, parts: [{ type: "text", content: "Delete the parser" }] };
    a.service.getProjection.mockImplementation(async () => ({ ...view, messages: [edited] }));
    const result = await a.invoke(
      "start_reviewed_prompt",
      await reviewInput(a, "address", reviewed),
    );
    expect(result.operation?.state).toBe("failed");
    expect(a.service.dispatchIntent).not.toHaveBeenCalled();
  });

  test("only the forking call receives the provider draft, never a replay or the ledger", async () => {
    await seed();
    const a = client();
    a.service.forkProjectionSession.mockImplementationOnce(async () => ({
      sessionId: "private-fork",
      controls: { modelId: "selected-model" },
      draft: "edit me @file",
    }));
    const input = { ...(await a.args("fork")), agent: "codex", sessionId };
    const forked = (await a.invoke("start_session_fork", input)) as TabActionSnapshot & {
      draft?: string;
    };
    expect(forked.operation?.state).toBe("succeeded");
    expect(forked.draft).toBe("edit me @file");
    const replay = (await a.invoke("start_session_fork", input)) as typeof forked;
    expect(replay.draft).toBeUndefined();
    expect(JSON.stringify(await a.read("fork"))).not.toContain("edit me");
  });

  test("a failure between the provider fork and its checkpoint is inspect-only", async () => {
    await seed();
    const a = client();
    const save = storage.publicOperations.savePendingFork.bind(storage.publicOperations);
    let fail = true;
    storage.publicOperations.savePendingFork = async (...params) => {
      if (fail) {
        fail = false;
        throw new Error("disk full");
      }
      return save(...params);
    };
    const input = { ...(await a.args("fork")), agent: "codex", sessionId };
    const result = await a.invoke("start_session_fork", input);
    // The child may exist at the provider, but nothing recorded it: the user
    // inspects provider history rather than the backend forking again.
    expect(result.operation?.state).toBe("interrupted");
    expect(result.operation?.actions).toEqual(["inspect"]);
    await expect(
      a.invoke("start_session_fork", { ...input, requestId: "again" }),
    ).resolves.toBeDefined();
    expect(a.service.forkProjectionSession).toHaveBeenCalledTimes(2);
    expect(a.service.adoptSession).toHaveBeenCalledTimes(1);
  });

  test("collection keeps a namespace whose fork child still awaits adoption", async () => {
    await seed();
    const a = client();
    a.service.adoptSession.mockImplementationOnce(async () => {
      throw new Error("offline");
    });
    const input = { ...(await a.args("fork")), agent: "codex", sessionId };
    const failed = await a.invoke("start_session_fork", input);
    expect(failed.operation?.actions).toEqual(["finish-fork"]);
    const later = Date.now() + 400 * 24 * 60 * 60 * 1000;
    await storage.publicOperations.publicOperationNamespaces(later);
    const collected = await storage.publicOperations.collectPublicOperations(later);
    expect(collected.retired).not.toContain(failed.namespace);
    storage.close();
    storage = new StorageService(dataDir);
    await storage.init();
    const b = client();
    const done = await b.invoke("finish_session_fork", {
      ...target,
      operationId: failed.operation!.operationId,
      installationId: failed.installationId,
    });
    expect(done.operation?.state).toBe("succeeded");
    expect(b.service.adoptSession).toHaveBeenCalledTimes(1);
    expect(b.service.forkProjectionSession).not.toHaveBeenCalled();
    // Once adopted, nothing pins it any more.
    const after = await storage.publicOperations.collectPublicOperations(later);
    expect(after.retired).toContain(failed.namespace);
  });

  describe("startup launches", () => {
    async function startup(a: ReturnType<typeof client>) {
      const env = await storage.updateEnvironment(target.environmentId, {
        pendingAgentLaunch: true,
      });
      return {
        environmentId: env.id,
        tabId: "startup-agent",
        requestId: "startup-" + env.startupLaunchGeneration,
        tabType: "codex",
        activateTab: "setup-handoff",
        data: "codex 'opening'\n",
        registry: a.registry,
      };
    }
    const readStartup = (c: ReturnType<typeof client>) =>
      c.invoke("get_tab_action", { ...target, tabId: "startup-agent", kind: "launch" });
    function pty(a: ReturnType<typeof client>, bootstrapped = false) {
      const create = mock(async () => ({ sessionId: "pty", bootstrapped }));
      const bootstrap = mock(async () => ({ bootstrapped: true }));
      a.registry.set("create_local_terminal_session", create);
      a.registry.set("start_local_terminal_session", async () => undefined);
      a.registry.set("bootstrap_terminal_session", bootstrap);
      return { create, bootstrap };
    }

    test("a transient failure before the PTY write is retried, not cleared", async () => {
      const a = client();
      const { create, bootstrap } = pty(a);
      create.mockImplementationOnce(async () => {
        throw new Error("spawn failed");
      });
      const { registry: _, ...args } = await startup(a);
      const error = await a.invoke("launch_terminal_job", args).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(PromptRejectedError);
      expect((await readStartup(a)).operation?.actions).toEqual(["review"]);
      await a.invoke("launch_terminal_job", args);
      expect(bootstrap).toHaveBeenCalledTimes(1);
      expect((await readStartup(a)).operation?.state).toBe("succeeded");
    });

    test("a retry is the same launch when the project notes became readable in between", async () => {
      const a = client();
      const { create, bootstrap } = pty(a);
      create.mockImplementationOnce(async () => {
        throw new Error("spawn failed");
      });
      const { registry: _, ...args } = await startup(a);
      // As the launch reconciler builds the line, again for every attempt.
      const line = async () => {
        const initialPrompt = await withShellLaunchNotes(storage, args.environmentId, "opening");
        return `${buildTerminalAgentLaunchCommand({ tabType: "codex", initialPrompt })}\n`;
      };
      const notes = spyOn(storage.kanban, "getProjectNotes");
      notes.mockRejectedValue(new Error("disk I/O error"));
      const first = await line();
      notes.mockRestore();
      const second = await line();
      expect(second).not.toBe(first);
      await expect(a.invoke("launch_terminal_job", { ...args, data: first })).rejects.toThrow(
        "the backend will retry",
      );
      await a.invoke("launch_terminal_job", { ...args, data: second });
      expect(bootstrap).toHaveBeenCalledTimes(1);
      expect(bootstrap).toHaveBeenCalledWith({ sessionId: "pty", data: second }, expect.anything());
      expect((await readStartup(a)).operation?.state).toBe("succeeded");
    });

    test("a restart before the effect reclaims the generation; one after it stays inspect-only", async () => {
      const a = client();
      const gate = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      const { create } = pty(a);
      create.mockImplementationOnce(async () => {
        reached.resolve();
        await gate.promise;
        return { sessionId: "pty", bootstrapped: false };
      });
      const { registry: _, ...args } = await startup(a);
      const original = a.invoke("launch_terminal_job", args).catch(() => null);
      await reached.promise;
      const row = (await readStartup(a)).operation!;
      expect(row.stage).toBe("preparing");
      const generation = Number(args.requestId.slice("startup-".length));
      await storage.publicOperations.updatePublicOperation(row.operationId, (old) => ({
        ...old,
        generation: "previous",
        resolved: { kind: "launch", startupGeneration: generation },
      }));
      const b = client();
      const { bootstrap } = pty(b);
      try {
        await b.invoke("launch_terminal_job", args);
      } finally {
        gate.resolve();
        await original;
      }
      // The reclaimed run delivered once; the stale owner lost its claim
      // before it reached the effect.
      expect(bootstrap).toHaveBeenCalledTimes(1);
      expect((await readStartup(b)).operation?.state).toBe("succeeded");
    });

    test("a write that may have happened is never replayed after a restart", async () => {
      const a = client();
      const gate = Promise.withResolvers<void>();
      const written = Promise.withResolvers<void>();
      const { bootstrap } = pty(a);
      bootstrap.mockImplementationOnce(async () => {
        written.resolve();
        await gate.promise;
        return { bootstrapped: true };
      });
      const { registry: _, ...args } = await startup(a);
      const original = a.invoke("launch_terminal_job", args).catch(() => null);
      await written.promise;
      const row = (await readStartup(a)).operation!;
      const generation = Number(args.requestId.slice("startup-".length));
      await storage.publicOperations.updatePublicOperation(row.operationId, (old) => ({
        ...old,
        generation: "previous",
        resolved: { kind: "launch", startupGeneration: generation },
      }));
      try {
        await expect(client().invoke("launch_terminal_job", args)).rejects.toBeInstanceOf(
          PromptRejectedError,
        );
      } finally {
        gate.resolve();
        await original;
      }
      expect(bootstrap).toHaveBeenCalledTimes(1);
    });

    test("a later generation cannot claim an earlier generation's live PTY", async () => {
      const a = client();
      const { bootstrap } = pty(a);
      const { registry: _, ...first } = await startup(a);
      await a.invoke("launch_terminal_job", first);
      await storage.updateEnvironment(target.environmentId, { pendingAgentLaunch: false });
      const b = client();
      const live = pty(b, true);
      const { registry: __, ...second } = await startup(b);
      expect(second.requestId).not.toBe(first.requestId);
      await expect(b.invoke("launch_terminal_job", second)).rejects.toThrow("Another session");
      expect(live.bootstrap).not.toHaveBeenCalled();
      expect(bootstrap).toHaveBeenCalledTimes(1);
    });
  });

  test("project notes never make a line too long to launch; the user's own text can", async () => {
    const a = client();
    const bootstrap = mock(async () => ({ bootstrapped: true }));
    a.registry.set("create_local_terminal_session", async () => ({ sessionId: "pty" }));
    a.registry.set("start_local_terminal_session", async () => undefined);
    a.registry.set("bootstrap_terminal_session", bootstrap);
    const line = (initialPrompt: string) =>
      buildTerminalAgentLaunchCommand({ tabType: "codex", initialPrompt })!;
    // The quotes are escaped, and count as they are typed.
    const quotes = '"'.repeat(10);
    const longest = quotes + "x".repeat(499_999 - line(quotes).length);
    expect(line(longest)).toHaveLength(499_999);
    const base = { ...(await a.args("launch")), tabType: "codex" };
    const notes = spyOn(storage.kanban, "getProjectNotes");
    notes.mockRejectedValue(new Error("disk I/O error"));
    try {
      const fits = await a.invoke("start_tab_launch", { ...base, initialPrompt: longest });
      expect(fits.operation?.state).toBe("succeeded");
      expect(bootstrap).toHaveBeenCalledWith(
        { sessionId: "pty", data: `${line(longest)}\n` },
        expect.anything(),
      );
      const refused = await a.invoke("start_tab_launch", {
        ...base,
        requestId: "second",
        initialPrompt: `${longest}x`,
      });
      expect(refused.operation?.state).toBe("failed");
      expect(bootstrap).toHaveBeenCalledTimes(1);
    } finally {
      notes.mockRestore();
    }
  });

  test("relaunching a closed tab id runs a new launch; a live PTY there is refused", async () => {
    const a = client();
    const bootstrap = mock(async () => ({ bootstrapped: true }));
    let bootstrapped = false;
    a.registry.set("create_local_terminal_session", async () => ({
      sessionId: "pty",
      bootstrapped,
    }));
    a.registry.set("start_local_terminal_session", async () => undefined);
    a.registry.set("bootstrap_terminal_session", bootstrap);
    const base = { ...(await a.args("launch")), tabType: "plain", command: "echo one" };
    expect((await a.invoke("start_tab_launch", base)).operation?.state).toBe("succeeded");
    // The tab was closed and its PTY is gone: a new request is a new launch.
    const again = { ...base, requestId: "second", command: "echo two" };
    expect((await a.invoke("start_tab_launch", again)).operation?.state).toBe("succeeded");
    expect(bootstrap).toHaveBeenCalledTimes(2);
    // A PTY that already ran its bootstrap is not this request's delivery.
    bootstrapped = true;
    const live = await a.invoke("start_tab_launch", { ...base, requestId: "third" });
    expect(live.operation?.actions).toEqual(["review"]);
    expect(bootstrap).toHaveBeenCalledTimes(2);
  });
});
