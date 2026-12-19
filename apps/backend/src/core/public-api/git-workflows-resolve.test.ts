/**
 * Resolve Conflicts reuse of an open Resolve tab, model reporting, lost
 * replies and saved model aliases for the toolbar's backend-started Git
 * workflows. Split from `git-workflows.test.ts`.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import type { GitWorkflowSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { reconcileOffline } from "./ownership-test-support.js";
import { cleanupSessionHarnesses, setActivity, setup } from "./test-provider.js";
import type { PublicApiHarness } from "./test-support.js";

afterEach(cleanupSessionHarnesses);

function client(h: PublicApiHarness, workflow: string) {
  const invoke = async (command: string, args: Record<string, unknown>) =>
    (await h.commands.get(command)!(args, h.context)) as GitWorkflowSnapshot;
  const target = { environmentId: "env-1", workflow };
  return {
    read: (args = {}) => invoke("get_git_workflow", { ...target, ...args }),
    async start(requestId: string, args: Record<string, unknown> = {}) {
      const { namespace, installationId } = await invoke("get_git_workflow", target);
      return invoke("start_git_workflow", {
        ...target,
        namespace,
        installationId,
        requestId,
        ...args,
      });
    },
  };
}

async function withOpenPullRequest(h: PublicApiHarness) {
  const env = (await h.storage.getEnvironment("env-1"))!;
  await h.storage.updateEnvironment("env-1", {
    ...env,
    prUrl: "https://example.invalid/pr/1",
    prState: "open",
    hasMergeConflicts: true,
    prBaseBranch: "main",
  });
}

async function saveSettings(
  h: PublicApiHarness,
  projectId: string,
  agentSettings: Record<string, unknown>,
  enabled = ["claude", "codex"],
) {
  const config = await h.storage.loadConfig();
  await h.storage.saveConfig({
    ...config,
    global: { ...config.global, enabledAgentPlatforms: enabled as never },
    repositories: {
      ...config.repositories,
      [projectId]: {
        // A saved repository entry always carries its branches; the config
        // read validates them.
        defaultBranch: "main",
        prBaseBranch: "main",
        ...config.repositories?.[projectId],
        agentSettings,
      } as never,
    },
  });
}

function recordLaunches(h: PublicApiHarness) {
  const launches: Record<string, unknown>[] = [];
  const job = h.commands.get("launch_native_agent_job")!;
  h.commands.set("launch_native_agent_job", async (args, ctx) => {
    launches.push(args);
    return job(args, ctx);
  });
  return launches;
}

async function operationRecord(h: PublicApiHarness, operationId: string) {
  const found = await h.storage.publicOperations.getPublicOperation(operationId);
  if (found.status !== "found") throw new Error("Missing operation");
  return found.record;
}

/** Open a Resolve tab and let its first turn finish, so the next press may reuse it. */
async function finishedResolveTab(
  context: Awaited<ReturnType<typeof setup>>,
  args: Record<string, unknown> = {},
) {
  const { harness, stub, service } = context;
  const first = await client(harness, "pr.resolve").start("first", args);
  expect(first.operation?.dispatch).toBe("accepted");
  const tabId = first.operation!.tabId!;
  stub.setStatus(async () => "idle");
  setActivity(service, "claude", tabId, stub.sends[0]!.sessionId, "idle");
  expect((await reconcileOffline(harness, first.operation!.operationId)).state).toBe("succeeded");
  return tabId;
}

test("a plain Resolve press continues the open Resolve tab on its own agent; a choice reuses only its agent", async () => {
  const context = await setup();
  const { harness, stub, projectId } = context;
  await withOpenPullRequest(harness);
  await saveSettings(harness, projectId, {});
  const launches = recordLaunches(harness);
  const tabId = await finishedResolveTab(context);
  expect(launches[0]).toMatchObject({ tabReuse: "any-agent" });
  // The action default now names another agent; a plain press keeps the tab's.
  await saveSettings(harness, projectId, { actionDefaults: { resolve: { platform: "codex" } } });
  const plain = await client(harness, "pr.resolve").start("plain");
  expect(launches[1]).toMatchObject({ agent: "codex", tabReuse: "any-agent" });
  for (const number of [1, 2]) {
    expect(stub.provider.send).toHaveBeenNthCalledWith(
      number,
      expect.any(String),
      expect.stringContaining("Stay in Build mode"),
      expect.objectContaining({ mode: "build", preventPlanMode: true }),
    );
  }
  expect(plain.operation?.tabId).toBe(tabId);
  expect(stub.sends).toHaveLength(2);
  const record = await operationRecord(harness, plain.operation!.operationId);
  expect(record.result?.selection).toMatchObject({ agent: "claude" });

  // An explicit choice is applied to a tab of that agent or to none.
  stub.setStatus(async () => "idle");
  setActivity(context.service, "claude", tabId, stub.sends[0]!.sessionId, "idle");
  await reconcileOffline(harness, plain.operation!.operationId);
  await client(harness, "pr.resolve").start("explicit", { agent: "claude" });
  expect(launches[2]).toMatchObject({ agent: "claude", tabReuse: "same-agent" });
});

test("a reused Resolve tab reports the model its conversation runs, not a changed default", async () => {
  const context = await setup();
  const { harness, projectId } = context;
  await withOpenPullRequest(harness);
  harness.commands.set("get_native_agent_model_catalog", async () => [
    { platform: "claude", id: "opus", label: "Opus" },
    { platform: "claude", id: "haiku", label: "Haiku" },
  ]);
  await saveSettings(harness, projectId, { claude: { model: "opus" } });
  const tabId = await finishedResolveTab(context);
  const session = await harness.storage.getNativeAgentSession(
    nativeAgentSessionStorageKey("env-1", "claude", `env-env-1:${tabId}`),
  );
  const running = session?.controls?.modelId ?? "opus";
  await saveSettings(harness, projectId, { claude: { model: "haiku" } });
  const again = await client(harness, "pr.resolve").start("again");
  expect(again.operation?.tabId).toBe(tabId);
  const record = await operationRecord(harness, again.operation!.operationId);
  const selection = record.result?.selection as { agent: string; model: string } | undefined;
  expect(selection).toMatchObject({ agent: "claude", model: running });
  expect(selection?.model).not.toBe("haiku");
});

test("a repeated plain Resolve press while the first runs is refused, never queued twice", async () => {
  const { harness, stub } = await setup();
  await withOpenPullRequest(harness);
  const first = await client(harness, "pr.resolve").start("first");
  expect(first.operation?.state).toBe("running");
  await expect(client(harness, "pr.resolve").start("second")).rejects.toThrow(
    "already in progress",
  );
  expect(await client(harness, "pr.resolve").read()).toMatchObject({
    canStart: false,
    busy: true,
  });
  expect(stub.sends).toHaveLength(1);
});

test("a receipt write that fails after a reused tab accepted Resolve follows that tab", async () => {
  const context = await setup();
  const { harness, stub } = context;
  await withOpenPullRequest(harness);
  const tabId = await finishedResolveTab(context);
  const settle = spyOn(harness.storage, "settleNativeAgentJobRequest");
  settle.mockImplementationOnce(async () => {
    throw new Error("receipt write lost");
  });
  try {
    const again = await client(harness, "pr.resolve").start("lost-receipt");
    expect(again.operation).toMatchObject({ dispatch: "accepted", tabId });
    expect(stub.sends).toHaveLength(2);
    // The same key replays the accepted run and sends nothing further.
    const replay = await client(harness, "pr.resolve").start("lost-receipt");
    expect(replay.operation?.operationId).toBe(again.operation!.operationId);
    expect(stub.sends).toHaveLength(2);
  } finally {
    settle.mockRestore();
  }
});

test("restart recovery finds a reused Resolve tab from its durable queue receipt", async () => {
  const context = await setup();
  const { harness } = context;
  await withOpenPullRequest(harness);
  const tabId = await finishedResolveTab(context);
  const again = await client(harness, "pr.resolve").start("recover");
  const operationId = again.operation!.operationId;
  // As if the backend exited between the provider's acceptance and the
  // operation's own update: no dispatch, the synthetic tab, an old generation.
  await harness.storage.publicOperations.updatePublicOperation(operationId, (current) => {
    const { dispatch: _dispatch, ...rest } = current;
    return {
      ...rest,
      state: "running",
      stage: "dispatching",
      generation: "a-previous-generation",
      // The process that owned it is gone.
      resolved: { ...current.resolved, ownerPid: fakePid(3), ownerStart: "gone" },
      resources: { ...current.resources, tabId: "agent-job-synthetic", sessionId: undefined },
    };
  });
  const recovered = await reconcileOffline(harness, operationId);
  expect(recovered.resources.tabId).toBe(tabId);
  expect(recovered.dispatch?.state).toBe("accepted");
});

test("saved action models named by a catalogue alias launch from the toolbar and the CLI", async () => {
  const { harness, stub, projectId } = await setup();
  harness.commands.set("get_native_agent_model_catalog", async () => [
    {
      platform: "claude",
      id: "sonnet",
      label: "Sonnet",
      aliases: ["claude-sonnet-5"],
      reasoning: [{ id: "high", label: "High" }],
    },
  ]);
  await saveSettings(harness, projectId, {
    actionDefaults: { review: { platform: "claude", model: "claude-sonnet-5" } },
  });
  const workspace = await client(harness, "review.start").start("alias-ui");
  expect(workspace.operation?.dispatch).toBe("accepted");
  const cli = await harness.call("review.start", { environmentId: "env-1" }, { requestId: "c" });
  expect(cli.ok).toBe(true);
  const explicit = await harness.call(
    "review.start",
    { environmentId: "env-1", agent: "claude", model: "claude-sonnet-5", reasoning: "high" },
    { requestId: "explicit" },
  );
  expect(explicit.ok).toBe(true);
  expect(stub.sends).toHaveLength(3);
});

for (const workflow of ["pr.push", "review.start"] as const) {
  test(`a lost ${workflow} reply after dispatch follows journal evidence`, async () => {
    const { harness, stub } = await setup();
    await withOpenPullRequest(harness);
    const job = harness.commands.get("launch_native_agent_job")!;
    harness.commands.set("launch_native_agent_job", async (args, ctx) => {
      await job(args, ctx);
      throw new Error("acknowledgement lost");
    });
    const api = client(harness, workflow);
    const started = await api.start("lost");
    expect(started.operation?.dispatch).toBe("accepted");
    expect(started.operation?.state).toBe("running");
    expect((await api.start("lost")).operation?.operationId).toBe(started.operation!.operationId);
    expect(stub.sends).toHaveLength(1);
  });
}
