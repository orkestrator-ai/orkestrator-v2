import { expect, mock, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { createEnvironment, StorageService } from "../storage/service.js";
import type { PrMonitorEnvironmentState } from "@orkestrator/protocol/pr-monitor";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { PR_AUTO_MERGE_RESOLVE_SETTLE_MS, PrAutoMergeController } from "./pr-auto-merge.js";
import { resolveOutcome } from "./pr-resolve-retry.js";

async function withStorage(run: (storage: StorageService, dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-auto-merge-"));
  const storage = new StorageService(dir);
  try {
    await storage.init();
    await run(storage, dir);
  } finally {
    storage.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("storage keeps auto-merge across a restart and records off as an explicit false", async () => {
  await withStorage(async (storage, dir) => {
    const environment = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
    });
    expect(environment.autoMerge).toBeUndefined();
    await storage.updateEnvironment(environment.id, { autoMerge: true });
    const reopened = new StorageService(dir);
    try {
      await reopened.init();
      expect((await reopened.getEnvironment(environment.id))?.autoMerge).toBe(true);
    } finally {
      reopened.close();
    }
    // A renderer merges records field by field, so "off" must survive as a key.
    await storage.updateEnvironment(environment.id, { autoMerge: false });
    expect((await storage.getEnvironment(environment.id))?.autoMerge).toBe(false);
    await storage.updateEnvironment(environment.id, { autoMerge: "yes" as never });
    expect((await storage.getEnvironment(environment.id))?.autoMerge).toBe(false);
  });
});

test("set_environment_auto_merge persists the flag and waits for the requested monitor reading", async () => {
  await withStorage(async (storage) => {
    const environment = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
    });
    const requestRefresh = mock(async () => undefined);
    const evaluate = mock(async () => undefined);
    const context = {
      storage,
      emit: () => undefined,
      runtime: { prMonitor: { requestRefresh } },
      prAutoMerge: { evaluate },
    } as unknown as CommandContext;
    const command = createCommandRegistry().get("set_environment_auto_merge");
    expect(command).toBeDefined();

    const enabled = (await command!({ environmentId: environment.id, enabled: true }, context)) as {
      autoMerge?: boolean;
    };
    expect(enabled.autoMerge).toBe(true);
    expect((await storage.getEnvironment(environment.id))?.autoMerge).toBe(true);
    expect(requestRefresh).toHaveBeenCalledTimes(1);
    expect(evaluate).not.toHaveBeenCalled();

    const disabled = (await command!(
      { environmentId: environment.id, enabled: false },
      context,
    )) as { autoMerge?: boolean };
    expect(disabled.autoMerge).toBe(false);
    expect(requestRefresh).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledWith(environment.id);

    await expect(command!({ environmentId: environment.id }, context)).rejects.toThrow();
    // Defined in the `pull-requests` domain (plan item 7006): unknown keys are
    // dropped, not refused.
    const tolerant = (await command!(
      { environmentId: environment.id, enabled: true, extra: 1 },
      context,
    )) as { autoMerge?: boolean };
    expect(tolerant.autoMerge).toBe(true);
  });
});

test("arming stores the accepted destination and refuses a changed observation", async () => {
  await withStorage(async (storage) => {
    const url = "https://github.com/o/r/pull/1";
    const environment = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: url,
      prState: "open",
      prBaseBranch: "release",
    });
    const requestRefresh = mock(async () => undefined);
    const context = {
      storage,
      runtime: { prMonitor: { requestRefresh } },
    } as unknown as CommandContext;
    const command = createCommandRegistry().get("set_environment_auto_merge")!;
    const args = {
      environmentId: environment.id,
      enabled: true,
      expectedPrUrl: url,
      expectedTargetBranch: "main",
    };
    await expect(command({ ...args, expectedBaseRef: "main" }, context)).rejects.toThrow(
      "destination changed",
    );
    expect((await storage.getEnvironment(environment.id))?.autoMerge).toBeFalsy();
    expect(requestRefresh).not.toHaveBeenCalled();
    await command({ ...args, expectedBaseRef: "release" }, context);
    expect(await storage.getEnvironment(environment.id)).toMatchObject({
      autoMerge: true,
      autoMergeBaseRef: "release",
      autoMergeTargetBranch: "main",
    });
    await command({ environmentId: environment.id, enabled: false }, context);
    expect(await storage.getEnvironment(environment.id)).toMatchObject({
      autoMerge: false,
      autoMergeBaseRef: null,
      autoMergeTargetBranch: null,
    });
  });
});

test("set_environment_auto_merge records cleanup only with auto-merge, and each call restates it", async () => {
  await withStorage(async (storage) => {
    const environment = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
    });
    const context = {
      storage,
      emit: () => undefined,
      runtime: { prMonitor: { requestRefresh: mock(async () => undefined) } },
      prAutoMerge: { evaluate: mock(async () => undefined) },
    } as unknown as CommandContext;
    const command = createCommandRegistry().get("set_environment_auto_merge")!;

    const withCleanup = (await command(
      { environmentId: environment.id, enabled: true, cleanupAfterMerge: true },
      context,
    )) as { autoMerge?: boolean; autoMergeCleanup?: boolean };
    expect(withCleanup).toMatchObject({ autoMerge: true, autoMergeCleanup: true });

    await command({ environmentId: environment.id, enabled: true }, context);
    expect((await storage.getEnvironment(environment.id))?.autoMergeCleanup).toBe(false);

    await command(
      { environmentId: environment.id, enabled: true, cleanupAfterMerge: true },
      context,
    );
    await command(
      { environmentId: environment.id, enabled: false, cleanupAfterMerge: true },
      context,
    );
    expect(await storage.getEnvironment(environment.id)).toMatchObject({
      autoMerge: false,
      autoMergeCleanup: false,
    });

    await expect(
      command({ environmentId: environment.id, enabled: true, cleanupAfterMerge: "yes" }, context),
    ).rejects.toThrow();
  });
});

test("set_environment_auto_merge refuses cleanup for a project's home checkout", async () => {
  await withStorage(async (storage) => {
    const environment = await storage.addEnvironment({
      ...createEnvironment("project"),
      projectHome: true,
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
    });
    const context = {
      storage,
      emit: () => undefined,
      runtime: { prMonitor: { requestRefresh: mock(async () => undefined) } },
      prAutoMerge: { evaluate: mock(async () => undefined) },
    } as unknown as CommandContext;
    await expect(
      createCommandRegistry().get("set_environment_auto_merge")!(
        { environmentId: environment.id, enabled: true, cleanupAfterMerge: true },
        context,
      ),
    ).rejects.toThrow("home checkout");
    expect((await storage.getEnvironment(environment.id))?.autoMerge).not.toBe(true);
  });
});

test("a monitor refresh failure does not undo turning auto-merge on", async () => {
  await withStorage(async (storage) => {
    const environment = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
    });
    const warn = mock(() => undefined);
    const originalWarn = console.warn;
    console.warn = warn;
    try {
      const context = {
        storage,
        emit: () => undefined,
        runtime: {
          prMonitor: {
            requestRefresh: async () => {
              throw new Error("monitor unavailable");
            },
          },
        },
      } as unknown as CommandContext;
      await createCommandRegistry().get("set_environment_auto_merge")!(
        { environmentId: environment.id, enabled: true },
        context,
      );
    } finally {
      console.warn = originalWarn;
    }
    expect((await storage.getEnvironment(environment.id))?.autoMerge).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

for (const update of [
  { prState: "merged" },
  { prState: "closed" },
  { prUrl: "https://github.com/o/r/pull/2", prState: "open" },
  { branch: "main", prUrl: null, prState: null },
]) {
  test(`PR authorization is cleared durably on ${JSON.stringify(update)}`, async () => {
    await withStorage(async (storage) => {
      const env = await storage.addEnvironment({
        ...createEnvironment("project"),
        prUrl: "https://github.com/o/r/pull/1",
        prState: "open",
      });
      await storage.updateEnvironment(env.id, { autoMerge: true, autoMergeCleanup: true });
      expect((await storage.getEnvironment(env.id))?.autoMergePrUrl).toBe(env.prUrl);
      const updated = await storage.updateEnvironment(env.id, update);
      expect(updated.autoMerge).toBe(false);
      expect(updated.autoMergePrUrl).toBeNull();
      expect(updated.autoMergeCleanup).toBe(false);
      await storage.updateEnvironment(env.id, {
        prUrl: "https://github.com/o/r/pull/3",
        prState: "open",
      });
      expect((await storage.getEnvironment(env.id))?.autoMerge).toBe(false);
    });
  });
}

for (const enabled of [true, false]) {
  test(`failed automatic cleanup can be withdrawn with enabled=${enabled}`, async () => {
    await withStorage(async (storage) => {
      const env = await storage.addEnvironment({
        ...createEnvironment("project"),
        prUrl: "https://github.com/o/r/pull/1",
        prState: "open",
      });
      await storage.updateEnvironment(env.id, { autoMerge: true, autoMergeCleanup: true });
      const armed = (await storage.getEnvironment(env.id))!;
      const context = {
        storage,
        emit: () => undefined,
        runtime: {
          prMonitor: { requestRefresh: async () => undefined, invalidate: async () => undefined },
        },
        prAutoMerge: { evaluate: async () => undefined },
      } as unknown as CommandContext;
      const commands = createCommandRegistry();
      await expect(
        commands.get("merge_environment_pr")!(
          {
            environmentId: env.id,
            cleanupAfterMerge: true,
            autoMergeEnabledAt: armed.autoMergeEnabledAt,
          },
          context,
        ),
      ).rejects.toThrow();
      expect((await storage.getEnvironment(env.id))?.cleanupAfterMergeRequestedAt).toBeUndefined();
      await commands.get("set_environment_auto_merge")!(
        { environmentId: env.id, enabled },
        context,
      );
      const merged = await storage.updateEnvironment(env.id, { prState: "merged" });
      expect(merged.cleanupAfterMergeRequestedAt).toBeUndefined();
    });
  });
}

for (const prState of ["merged", "closed"] as const) {
  test(`external ${prState} preserves cleanup only for confirmed merge`, async () => {
    await withStorage(async (storage) => {
      const env = await storage.addEnvironment({
        ...createEnvironment("project"),
        prUrl: "https://github.com/o/r/pull/1",
        prState: "open",
      });
      await storage.updateEnvironment(env.id, { autoMerge: true, autoMergeCleanup: true });
      const updated = await storage.updateEnvironment(env.id, { prState });
      expect(Boolean(updated.cleanupAfterMergeRequestedAt)).toBe(prState === "merged");
      expect(updated.autoMergeCleanup).toBe(false);
    });
  });
}

test("completion of another tab cannot release a running Resolve", async () => {
  await withStorage(async (storage) => {
    const env = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
      autoMerge: true,
      autoMergeResolveRequestId: "resolve-request",
      prRecheckAfterAgentCompletionArmedAt: "armed",
    });
    const sessions = spyOn(storage, "listNativeAgentSessions");
    const context = {
      storage,
      runtime: { prMonitor: { requestRefresh: async () => undefined } },
    } as unknown as CommandContext;
    const complete = createCommandRegistry().get("pr_monitor_agent_turn_completed")!;
    try {
      sessions.mockResolvedValue([
        { environmentId: env.id, turnOutcomes: [{ requestId: "other-tab" }] },
      ] as never);
      await complete({ environmentId: env.id }, context);
      expect((await storage.getEnvironment(env.id))?.autoMergeResolveCompletedAt).toBeUndefined();
      sessions.mockResolvedValue([
        { environmentId: env.id, turnOutcomes: [{ requestId: "resolve-request" }] },
      ] as never);
      await complete({ environmentId: env.id }, context);
      const completed = (await storage.getEnvironment(env.id))?.autoMergeResolveCompletedAt;
      expect(completed).toEqual(expect.any(String));
      const earlier = new Date(Date.now() - 10000).toISOString();
      await storage.updateEnvironment(env.id, { autoMergeResolveCompletedAt: earlier });
      await complete({ environmentId: env.id }, context);
      expect((await storage.getEnvironment(env.id))?.autoMergeResolveCompletedAt).toBe(earlier);
    } finally {
      sessions.mockRestore();
    }
  });
});

test("withdrawing automatic cleanup preserves an independent manual request", async () => {
  await withStorage(async (storage) => {
    const env = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
    });
    await storage.updateEnvironment(env.id, {
      autoMerge: true,
      autoMergeCleanup: true,
      cleanupAfterMergeRequestedAt: "manual-request",
    });
    const context = {
      storage,
      runtime: { prMonitor: { requestRefresh: async () => undefined } },
      prAutoMerge: { evaluate: async () => undefined },
    } as unknown as CommandContext;
    const command = createCommandRegistry().get("set_environment_auto_merge")!;
    await command({ environmentId: env.id, enabled: false }, context);
    expect((await storage.getEnvironment(env.id))?.cleanupAfterMergeRequestedAt).toBe(
      "manual-request",
    );
    await storage.updateEnvironment(env.id, { lifecycleOperation: "merging" });
    await expect(command({ environmentId: env.id, enabled: true }, context)).rejects.toThrow(
      "merge is in progress",
    );
  });
});

test("manual Resolve does not inherit a completed automatic Resolve identity", async () => {
  await withStorage(async (storage) => {
    const env = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
      hasMergeConflicts: true,
      autoMergeResolveRequestId: "old",
      autoMergeResolveCompletedAt: new Date().toISOString(),
      autoMergeResolveHeadSha: "a".repeat(40),
    });
    await storage.armPrRecheckAfterAgentCompletion(env.id);
    expect((await storage.getEnvironment(env.id))?.autoMergeResolveRequestId).toBeUndefined();
    expect((await storage.getEnvironment(env.id))?.autoMergeResolveCompletedAt).toBeUndefined();
    expect((await storage.getEnvironment(env.id))?.autoMergeResolveHeadSha).toBeUndefined();
  });
});

test("the head a Resolve started from is kept until conflicts clear or auto-merge is restated", async () => {
  await withStorage(async (storage) => {
    const env = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
      hasMergeConflicts: true,
    });
    const head = "b".repeat(40);
    const read = async () => (await storage.getEnvironment(env.id))?.autoMergeResolveHeadSha;
    await storage.updateEnvironment(env.id, { autoMerge: true });
    await storage.updateEnvironment(env.id, { autoMergeResolveHeadSha: head });
    expect(await read()).toBe(head);
    await storage.updateEnvironment(env.id, { autoMergeResolveHeadSha: 7 as never });
    expect(await read()).toBe(head);

    await storage.updateEnvironment(env.id, { hasMergeConflicts: false });
    expect(await read()).toBeUndefined();

    await storage.updateEnvironment(env.id, {
      hasMergeConflicts: true,
      autoMergeResolveHeadSha: head,
    });
    expect(await read()).toBe(head);
    await storage.updateEnvironment(env.id, { autoMerge: true });
    expect(await read()).toBeUndefined();
  });
});

test("the consecutive Resolve episode budget persists and resets only on recovery or restating auto-merge", async () => {
  await withStorage(async (storage) => {
    const env = await storage.addEnvironment({
      ...createEnvironment("project"),
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
      hasMergeConflicts: true,
    });
    const read = async () => (await storage.getEnvironment(env.id))?.autoMergeResolveEpisodes;
    await storage.updateEnvironment(env.id, { autoMerge: true });
    await storage.updateEnvironment(env.id, { autoMergeResolveEpisodes: 9 });
    expect(await read()).toBe(9);
    await storage.armPrRecheckAfterAgentCompletion(env.id);
    expect(await read()).toBe(9);
    for (const invalid of [-1, 11, 1.5, NaN]) {
      await storage.updateEnvironment(env.id, { autoMergeResolveEpisodes: invalid });
      expect(await read()).toBe(9);
    }
    await storage.updateEnvironment(env.id, { hasMergeConflicts: false });
    expect(await read()).toBe(0);
    await storage.updateEnvironment(env.id, {
      hasMergeConflicts: true,
      autoMergeResolveEpisodes: 5,
    });
    expect(await read()).toBe(5);
    await storage.updateEnvironment(env.id, { autoMerge: true });
    expect(await read()).toBe(0);
  });
});

test("the Resolve request identity lives exactly as long as its token and episode", async () => {
  await withStorage(async (storage) => {
    const env = await storage.addEnvironment({
      ...createEnvironment("project"),
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "running",
      setupPhase: "ready",
      prUrl: "https://github.com/o/r/pull/1",
      prState: "open",
      hasMergeConflicts: true,
    });
    const read = async () => (await storage.getEnvironment(env.id))!;
    await storage.updateEnvironment(env.id, { autoMerge: true });
    const claim = {
      autoMergePrUrl: "https://github.com/o/r/pull/1",
      requestId: "auto-1",
    };
    const armed = await storage.armPrRecheckAfterAgentCompletion(env.id, claim);
    expect(armed.armedAt).toBeTruthy();
    expect(await read()).toMatchObject({
      autoMergeResolveRequestId: "auto-1",
      resolveOutcomeRequestId: "auto-1",
    });
    // Turning auto-merge off ends the reusable launch identity, not the turn's.
    await storage.updateEnvironment(env.id, { autoMerge: false });
    await storage.updateEnvironment(env.id, { autoMerge: true });
    expect((await read()).autoMergeResolveRequestId).toBeUndefined();
    expect((await read()).resolveOutcomeRequestId).toBe("auto-1");
    expect((await read()).prRecheckAfterAgentCompletionArmedAt).toBe(armed.armedAt!);
    // Consuming the token ends it.
    await storage.updateEnvironment(env.id, {
      prRecheckAfterAgentCompletionArmedAt: undefined,
      autoMergeResolveLastRequestId: "auto-1",
      autoMergeResolveBaseSha: "c".repeat(40),
      autoMergeResolveRetryReason: "head",
    });
    expect((await read()).resolveOutcomeRequestId).toBeUndefined();
    expect((await read()).autoMergeResolveLastRequestId).toBe("auto-1");
    // A manual claim points the token at its own request; its rollback puts
    // back what it replaced.
    const manual = await storage.armPrRecheckAfterAgentCompletion(env.id, { requestId: "manual" });
    expect((await read()).resolveOutcomeRequestId).toBe("manual");
    expect((await read()).autoMergeResolveRetryReason).toBeUndefined();
    await storage.disarmPrRecheckAfterAgentCompletion(
      env.id,
      manual.armedAt!,
      manual.previousArmedAt,
      manual.previousResolve,
    );
    expect(await read()).toMatchObject({
      autoMergeResolveBaseSha: "c".repeat(40),
      autoMergeResolveRetryReason: "head",
    });
    expect((await read()).resolveOutcomeRequestId).toBeUndefined();
    expect((await read()).prRecheckAfterAgentCompletionArmedAt).toBeUndefined();
    // The episode ends when conflicts clear.
    await storage.updateEnvironment(env.id, { hasMergeConflicts: false });
    const cleared = await read();
    expect(cleared.autoMergeResolveLastRequestId).toBeUndefined();
    expect(cleared.autoMergeResolveBaseSha).toBeUndefined();
    expect(cleared.autoMergeResolveRetryReason).toBeUndefined();
    // Restating auto-merge ends it too.
    await storage.updateEnvironment(env.id, {
      hasMergeConflicts: true,
      autoMergeResolveLastRequestId: "auto-2",
    });
    await storage.updateEnvironment(env.id, { autoMerge: true });
    expect((await read()).autoMergeResolveLastRequestId).toBeUndefined();
  });
});

test("an automatic Resolve survives auto-merge being restated and retries once its settled turn reads completed", async () => {
  await withStorage(async (storage) => {
    const prUrl = "https://github.com/o/r/pull/1";
    const env = await storage.addEnvironment({
      ...createEnvironment("project"),
      environmentType: "local",
      worktreePath: "/tmp/worktree",
      status: "running",
      setupPhase: "ready",
      prUrl,
      prState: "open",
      prBaseBranch: "main",
      hasMergeConflicts: true,
      prMergeability: "dirty",
    });
    await storage.updateEnvironment(env.id, { autoMerge: true });
    await storage.armPrRecheckAfterAgentCompletion(env.id, {
      autoMergePrUrl: prUrl,
      requestId: "auto-1",
    });
    // The Resolve tab ran the turn and settled; nothing recorded its outcome.
    const key = nativeAgentSessionStorageKey(env.id, "cursor", `env-${env.id}:resolve`);
    await storage.adoptNativeAgentSession({
      key,
      environmentId: env.id,
      agent: "cursor",
      logicalSessionKey: `env-${env.id}:resolve`,
      providerSessionId: "provider",
    });
    await storage.dispatchNativeAgentPromptOnce(key, "auto-1", async () => {});
    // The user turns auto-merge off and on again while it works.
    await storage.updateEnvironment(env.id, { autoMerge: false });
    await storage.updateEnvironment(env.id, { autoMerge: true });
    await storage.updateEnvironment(env.id, {
      autoMergeResolveCompletedAt: new Date(
        Date.now() - PR_AUTO_MERGE_RESOLVE_SETTLE_MS - 10_000,
      ).toISOString(),
    });
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const reads: string[] = [];
    const warnings: string[] = [];
    const reading: PrMonitorEnvironmentState = {
      environmentId: env.id,
      mode: "normal",
      checkInProgress: false,
      consecutiveErrors: 0,
      lastCheckAt: new Date().toISOString(),
      lastSuccessfulCheckAt: new Date().toISOString(),
      // Started after auto-merge was turned back on, so it may authorize.
      lastSuccessfulCheckStartedAt: new Date(Date.now() + 1_000).toISOString(),
      headSha: null,
      detectedHeadSha: head,
      baseSha: base,
      prUrl,
      prState: "open",
      hasMergeConflicts: true,
      mergeability: "dirty",
      checkSummary: null,
      viewerCanMerge: true,
    };
    const controller = new PrAutoMergeController({
      storage,
      invoke: async () => ({}) as never,
      subscribe: () => () => undefined,
      monitorState: () => reading,
      resolveSettled: async () => true,
      onWarning: (warning) => void warnings.push(warning.event),
      // Wired as the backend wires it: storage first, then one provider read.
      resolveOutcome: async (id, requestId) =>
        resolveOutcome(await storage.listNativeAgentSessions(), id, requestId, async (input) => {
          reads.push(`${input.agent}:${input.requestId}`);
          return { outcome: "completed" };
        }),
      confirmConflict: async () => ({
        url: prUrl,
        state: "open",
        headSha: head,
        baseSha: base,
        baseBranch: "main",
        hasMergeConflicts: true,
        checkSummary: null,
        checkSummaryStatus: "skipped",
      }),
    });
    try {
      await controller.evaluate(env.id);
      const after = (await storage.getEnvironment(env.id))!;
      expect(warnings).toEqual([]);
      expect(reads).toEqual(["cursor:auto-1"]);
      expect(after.autoMerge).toBe(true);
      expect(after.autoMergeError ?? null).toBeNull();
      expect(after.autoMergeResolveEpisodes).toBe(1);
      expect(after.autoMergeResolveLastRequestId).toBe("auto-1");
      expect(after.prRecheckAfterAgentCompletionArmedAt).toBeUndefined();
    } finally {
      controller.dispose();
    }
  });
});
