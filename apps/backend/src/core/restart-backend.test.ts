import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import type { ProcessTreeChild } from "./process-tree.js";
import { BackendRuntime } from "./backend-runtime.js";
import {
  resolveContainerOwnership,
  resetContainerOwnershipCache,
} from "./containers/lifecycle-service.js";
import { dockerOwnerNamespace } from "./containers/ownership.js";
import { CoordinatorService } from "./coordinator/service.js";
import { NativeAgentService, nativeAgentSessionStorageKey } from "./native-agent/service.js";
import {
  createProviderStub,
  refusingInvoke,
} from "./native-agent/service-projection-test-support.js";
import { createPublicApiHarness, type PublicApiHarness } from "./public-api/test-support.js";
import { createEnvironment, createProject } from "./storage/service.js";
import type { CommandContext } from "./commands/index.js";
import { stopEnvironmentOnce } from "./commands/environment.js";
import { restartEnvironmentBackend } from "./restart-backend.js";
import { BackendRestartingError } from "./environments/replacement-fence.js";

let harness: PublicApiHarness;
let context: CommandContext;
let projectId: string;
let canTerminate = true;
const terminate = mock(async (_child: ProcessTreeChild) => canTerminate);
const started = mock((_environmentId: string, _agent: string) => {});
function own(key: string, number: number) {
  const child = { pid: fakePid(number) } as ChildProcessWithoutNullStreams;
  context.runtime.localServers.adoptProcess(key, child);
  return child;
}
beforeEach(async () => {
  harness = await createPublicApiHarness();
  const { storage } = harness;
  const { projectPath } = await harness.createRepository("repo");
  canTerminate = true;
  started.mockClear();
  terminate.mockClear();
  projectId = (await storage.addProject(createProject("project", projectPath))).id;
  const runtime = new BackendRuntime({
    emit: () => {},
    localServers: { terminateProcessTree: terminate },
  });
  context = {
    ...harness.context,
    runtime,
    coordinators: new CoordinatorService(storage, () => ({
      enabled: true,
      running: true,
      error: null,
    })),
    nativeAgents: new NativeAgentService(storage, refusingInvoke, {
      environmentFence: runtime.environments.fence,
      provider: async ({ environmentId, agent }) => {
        started(environmentId, agent);
        return createProviderStub(agent).provider;
      },
    }),
  };
});
afterEach(async () => {
  resetContainerOwnershipCache();
  await context.nativeAgents?.shutdown();
  canTerminate = true;
  await context.runtime.localServers.shutdown();
  context.runtime.shutdown();
  await harness.cleanup();
});

test("a local restart replaces all owned trees and cached providers, leaving a sibling untouched", async () => {
  const { storage, runtime, nativeAgents } = context;
  const { id } = await storage.addEnvironment({
    ...createEnvironment(projectId, { environmentType: "local" }),
    worktreePath: harness.root,
    status: "running",
  });
  const resetProviders = mock((_id: string) => {});
  context.resetWorkflowProviders = resetProviders;
  const terminals = spyOn(runtime.terminals, "terminateSessionsForEnvironment");
  const first = own("claude:" + id, 1);
  const second = own("codex:" + id, 2);
  const sibling = own("codex:" + id + "-other", 3);
  await nativeAgents!.startRuntimeProvider(id, "codex");
  await nativeAgents!.startRuntimeProvider(id, "pi");
  const end = runtime.environments.fence.beginAgentWork(id);
  try {
    await restartEnvironmentBackend(id, context, async () => {
      expect(() => runtime.environments.fence.beginAgentWork(id)).toThrow("restarting");
      runtime.environments.fence.beginAgentWork(id + "-other")();
      await stopEnvironmentOnce(id, context, () => {});
      expect(nativeAgents!.cachedAgents(id)).toEqual([]);
      await storage.updateEnvironment(id, { status: "running" });
    });
  } finally {
    end();
  }
  // Once before teardown and again after the old runtime is down, so a lookup
  // in between cannot keep the retired bridge.
  expect(resetProviders.mock.calls).toEqual([[id], [id]]);
  expect(terminals.mock.calls).toEqual([[id]]);
  expect(terminate.mock.calls.map(([child]) => child)).toEqual([first, second]);
  expect(runtime.localServers.process("codex:" + id + "-other")).toBe(sibling);
  expect(nativeAgents!.cachedAgents(id)).toEqual(["claude", "codex", "pi"]);
  expect(started.mock.calls).toHaveLength(5);
  expect((await storage.getEnvironment(id))?.worktreePath).toBe(harness.root);
});

test("an auxiliary shutdown failure is reported without leaving the stuck bridge in place", async () => {
  const { storage, runtime } = context;
  const { id } = await storage.addEnvironment({
    ...createEnvironment(projectId, { environmentType: "local" }),
    worktreePath: harness.root,
    status: "running",
  });
  own("codex:" + id, 1);
  spyOn(runtime.terminals, "terminateSessionsForEnvironment").mockResolvedValueOnce(["terminal"]);
  await expect(
    restartEnvironmentBackend(id, context, async () => {
      await stopEnvironmentOnce(id, context, () => {});
      await storage.updateEnvironment(id, { status: "running" });
    }),
  ).rejects.toThrow("terminal process did not stop");
  expect(terminate).toHaveBeenCalledTimes(1);
  expect(started.mock.calls).toEqual([[id, "codex"]]);
  runtime.environments.fence.beginAgentWork(id)();
});

test("an unverified local command worker fails the restart after the bridge is still replaced", async () => {
  const { storage, runtime } = context;
  const { id } = await storage.addEnvironment({
    ...createEnvironment(projectId, { environmentType: "local" }),
    worktreePath: harness.root,
    status: "running",
  });
  own("codex:" + id, 1);
  spyOn(storage.publicOperations, "listActivePublicOperations").mockRejectedValue(
    new Error("store unavailable"),
  );
  let replaced = false;
  await expect(
    restartEnvironmentBackend(id, context, async () => {
      replaced = true;
      await storage.updateEnvironment(id, { status: "running" });
    }),
  ).rejects.toThrow("Exec workers could not be verified stopped");
  expect(replaced).toBe(true);
  expect(started.mock.calls).toEqual([[id, "codex"]]);
  // The fence is released, so the user can retry.
  runtime.environments.fence.beginAgentWork(id)();
});

test("the container restart drops checked addresses only for its owner before bringing providers up", async () => {
  const containerId = "0123456789abcdef";
  const { id } = await context.storage.addEnvironment({
    ...createEnvironment(projectId),
    containerId,
    status: "running",
  });
  const owner = dockerOwnerNamespace(context.storage.getDataDir());
  expect(
    await resolveContainerOwnership(containerId, context, {
      run: async () => ({ stdout: owner + "\trunning", stderr: "" }),
    }),
  ).toMatchObject({ verdict: "owned" });
  const memo = context.runtime.localServers.containerConnections;
  for (const cid of [containerId, "fedcba9876543210"])
    memo.rememberStart("claude", cid, { authToken: "test", hostPort: 4231 });
  await restartEnvironmentBackend(id, context, async () => {
    expect(memo.checked("claude", containerId)).toBeUndefined();
    expect(memo.checked("claude", "fedcba9876543210")).toBeDefined();
    expect(started).not.toHaveBeenCalled();
  });
  expect(started.mock.calls).toEqual([[id, "claude"]]);
});

test("a container restart brings back a bridge whose checked address expired or whose provider was evicted", async () => {
  const containerId = "00112233aabbccdd";
  const { id } = await context.storage.addEnvironment({
    ...createEnvironment(projectId),
    containerId,
    status: "running",
  });
  const owner = dockerOwnerNamespace(context.storage.getDataDir());
  await resolveContainerOwnership(containerId, context, {
    run: async () => ({ stdout: owner + "\trunning", stderr: "" }),
  });
  const memo = context.runtime.localServers.containerConnections;
  // A workflow-only bridge started long ago: its reuse entry is gone, and no
  // native provider is cached for it.
  memo.rememberStart("codex", containerId, { authToken: "t", hostPort: 4232 });
  memo.forget("codex", containerId);
  expect(memo.checked("codex", containerId)).toBeUndefined();
  // A sibling container's bridge, and an agent never used here, stay untouched.
  memo.rememberStart("pi", "ffeeddccbbaa9988", { authToken: "t", hostPort: 4233 });
  await restartEnvironmentBackend(id, context, async () => {});
  expect(started.mock.calls).toEqual([[id, "codex"]]);
});

test("the coordinator restart keeps the session and only retires the named conversation", async () => {
  const { storage, coordinators, runtime } = context;
  const { workspace } = await coordinators!.ensure(projectId);
  const conversation = workspace.conversations[0]!;
  const id = coordinatorRuntimeId(workspace.id, conversation.id);
  const restart = () =>
    harness.commands.get("restart_coordinator_backend")!(
      { projectId, conversationId: conversation.id },
      context,
    );
  await expect(restart()).rejects.toThrow("assigned conversation");
  await coordinators!.assignConversationAgent(projectId, conversation.id, "claude");
  const { logicalSessionKey } = conversation;
  const key = nativeAgentSessionStorageKey(id, "claude", logicalSessionKey);
  await storage.adoptNativeAgentSession({
    key,
    environmentId: id,
    agent: "claude",
    logicalSessionKey,
    providerSessionId: "thread",
    origin: "coordinator",
    executionPolicy: "coordinator-read-only",
    owner: { kind: "coordinator", projectId, coordinatorId: workspace.id },
  });
  const child = own("claude:" + id, 1);
  const sibling = own("claude:" + coordinatorRuntimeId(workspace.id, "other"), 2);
  const revoke = mock(() => {});
  context.controlMcp = {
    revokeCoordinatorCredentials: revoke,
  } as unknown as CommandContext["controlMcp"];
  await coordinators!.setPaused(projectId, true);
  await expect(restart()).rejects.toThrow("Resume");
  expect(terminate).not.toHaveBeenCalled();
  await coordinators!.setPaused(projectId, false);
  canTerminate = false;
  await expect(restart()).rejects.toThrow("did not exit");
  expect(started).not.toHaveBeenCalled();
  expect(runtime.localServers.process("claude:" + id)).toBe(child);
  canTerminate = true;
  await restart();
  expect(terminate.mock.calls.map(([owned]) => owned)).toEqual([child, child]);
  expect(
    runtime.localServers.process("claude:" + coordinatorRuntimeId(workspace.id, "other")),
  ).toBe(sibling);
  expect(revoke).toHaveBeenCalledWith(workspace.id, conversation.id);
  expect(started.mock.calls).toEqual([[id, "claude"]]);
  expect((await storage.getNativeAgentSession(key))?.providerSessionId).toBe("thread");
  runtime.environments.fence.beginAgentWork(id)();
});

test("a coordinator close and restart of one conversation exclude each other", async () => {
  const { storage, coordinators, runtime } = context;
  const { workspace } = await coordinators!.ensure(projectId);
  const conversation = workspace.conversations[0]!;
  const id = coordinatorRuntimeId(workspace.id, conversation.id);
  await coordinators!.assignConversationAgent(projectId, conversation.id, "claude");
  const restart = () =>
    harness.commands.get("restart_coordinator_backend")!(
      { projectId, conversationId: conversation.id },
      context,
    );
  // A close in progress holds the runtime: no fresh child or credential.
  const releaseClose = runtime.environments.fence.beginRuntimeClose(id);
  await expect(restart()).rejects.toThrow("being closed");
  releaseClose();
  expect(started).not.toHaveBeenCalled();
  // A close that became durable after the restart validated it is honoured
  // inside the fence, before anything is stopped or started.
  const open = await storage.coordinators.getCoordinatorWorkspace(projectId);
  await coordinators!.closeConversation(projectId, conversation.id).catch(() => undefined);
  const closed = await storage.coordinators.getCoordinatorWorkspace(projectId);
  const read = spyOn(storage.coordinators, "getCoordinatorWorkspace")
    .mockResolvedValueOnce(open)
    .mockResolvedValue(closed);
  const child = own("claude:" + id, 1);
  try {
    await expect(restart()).rejects.toThrow("closed or reassigned");
  } finally {
    read.mockRestore();
  }
  expect(started).not.toHaveBeenCalled();
  expect(terminate).not.toHaveBeenCalled();
  expect(runtime.localServers.process("claude:" + id)).toBe(child);
  // And a close is refused while the restart holds the runtime.
  const gate = Promise.withResolvers<void>();
  const held = runtime.environments.fence.withBackendRestart(id, () => gate.promise);
  await Bun.sleep(0);
  expect(() => runtime.environments.fence.beginRuntimeClose(id)).toThrow("restarting");
  gate.resolve();
  await held;
  runtime.environments.fence.beginRuntimeClose(id)();
});

test("an ordinary stop rejects a provider lookup still in flight with a retryable restart error", async () => {
  const { storage } = context;
  const { id } = await storage.addEnvironment({
    ...createEnvironment(projectId, { environmentType: "local" }),
    worktreePath: harness.root,
    status: "running",
  });
  const gate = Promise.withResolvers<void>();
  const service = new NativeAgentService(storage, refusingInvoke, {
    environmentFence: context.runtime.environments.fence,
    provider: async ({ agent }) => {
      await gate.promise;
      return createProviderStub(agent).provider;
    },
  });
  try {
    const lookup = service.startRuntimeProvider(id, "codex").catch((error: unknown) => error);
    await Bun.sleep(0);
    await service.environmentRuntimeStopped(id);
    gate.resolve();
    const error = await lookup;
    expect(error).toBeInstanceOf(BackendRestartingError);
    expect(service.cachedAgents(id)).toEqual([]);
  } finally {
    await service.shutdown();
  }
});

test("a coordinator restart whose fresh provider fails still stopped the old bridge and releases the fence", async () => {
  const { coordinators, runtime } = context;
  const { workspace } = await coordinators!.ensure(projectId);
  const conversation = workspace.conversations[0]!;
  const id = coordinatorRuntimeId(workspace.id, conversation.id);
  await coordinators!.assignConversationAgent(projectId, conversation.id, "claude");
  const child = own("claude:" + id, 1);
  started.mockImplementationOnce(() => {
    throw new Error("bridge did not start");
  });
  await expect(
    harness.commands.get("restart_coordinator_backend")!(
      { projectId, conversationId: conversation.id },
      context,
    ),
  ).rejects.toThrow("bridge did not start");
  expect(terminate.mock.calls.map(([owned]) => owned)).toEqual([child]);
  expect(runtime.localServers.process("claude:" + id)).toBeUndefined();
  runtime.environments.fence.beginAgentWork(id)();
  runtime.environments.fence.beginRuntimeClose(id)();
});

test("a coordinator restart clears an earlier startup error through the production retry path", async () => {
  const { storage, coordinators } = context;
  const { workspace } = await coordinators!.ensure(projectId);
  const conversation = workspace.conversations[0]!;
  const id = coordinatorRuntimeId(workspace.id, conversation.id);
  await coordinators!.assignConversationAgent(projectId, conversation.id, "claude");
  await storage.coordinators.mutateCoordinatorWorkspace(projectId, (current) => ({
    ...current!,
    conversations: current!.conversations.map((item) =>
      item.id === conversation.id ? { ...item, startupError: "bridge failed" } : item,
    ),
  }));
  const snapshot = (await harness.commands.get("restart_coordinator_backend")!(
    { projectId, conversationId: conversation.id },
    context,
  )) as { workspace: { conversations: { id: string; startupError?: string }[] } };
  expect(
    snapshot.workspace.conversations.find((item) => item.id === conversation.id)?.startupError,
  ).toBeUndefined();
  expect(started.mock.calls).toEqual([[id, "claude"]]);
});
