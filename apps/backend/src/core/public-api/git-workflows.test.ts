import { LENIENT_TEST_COVERAGE_STEPS } from "@orkestrator/protocol/review-test-coverage";
import { AmbiguousPromptDispatchError } from "../agent-provider-contract.js";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { afterEach, expect, test } from "bun:test";
import type { GitWorkflowSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import {
  operator,
  checkColdReaders,
  checkLostAcknowledgement,
  reconcileOffline,
} from "./ownership-test-support.js";
import { setup, cleanupSessionHarnesses, setActivity } from "./test-provider.js";
import type { PublicApiHarness } from "./test-support.js";

afterEach(cleanupSessionHarnesses);

const target = { environmentId: "env-1", workflow: "pr.create" };
function client(h: PublicApiHarness) {
  const invoke = async (command: string, args: Record<string, unknown>) =>
    (await h.commands.get(command)!(args, h.context)) as GitWorkflowSnapshot;
  return {
    read: (args = {}) => invoke("get_git_workflow", { ...target, ...args }),
    start: (args: Record<string, unknown>) => invoke("start_git_workflow", { ...target, ...args }),
  };
}
test("concurrent clients, a lost acknowledgement and restart retain one Create PR dispatch", async () => {
  const { harness, stub, service } = await setup();
  const a = client(harness);
  const b = client(harness);
  const { namespace, installationId } = await a.read();
  const request = { namespace, installationId, requestId: "first", targetBranch: "release" };
  const watches: unknown[] = [];
  harness.commands.set("pr_monitor_watch", async (args) => {
    watches.push(args);
  });
  const results = await Promise.allSettled([
    a.start(request),
    b.start({ ...request, requestId: "second" }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(stub.sends).toHaveLength(1);
  expect(stub.sends[0]!.prompt).toContain("git fetch origin release");
  expect(watches).toEqual([{ environmentId: "env-1", mode: "create-pending" }]);
  const winner = results[0]!.status === "fulfilled" ? "first" : "second";
  const snapshot = await b.read();
  expect(snapshot.canStart).toBe(false);
  expect(snapshot.operation).toMatchObject({
    state: "running",
    dispatch: "accepted",
    actions: ["refresh", "inspect"],
  });
  expect(snapshot.operation!.tabId).toStartWith("agent-job-");
  expect(JSON.stringify(snapshot)).not.toContain("release");
  const op = snapshot.operation!.operationId;
  expect((await b.start({ ...request, requestId: winner })).operation?.operationId).toBe(op);
  await expect(b.start({ ...request, requestId: winner, targetBranch: "changed" })).rejects.toThrow(
    "different request",
  );
  const competing = await harness.call(
    "pr.create",
    { environmentId: "env-1" },
    { requestId: "third" },
  );
  expect(!competing.ok && competing.error.code).toBe("busy");
  await service.shutdown();
  const next = await harness.restart();
  try {
    next.commands.set("pr_monitor_watch", async (args) => {
      watches.push(args);
    });
    const recovered = await client(next).read({ requestId: winner });
    expect(recovered.installationId).toBe(installationId);
    expect(recovered.operation).toMatchObject({
      operationId: op,
      tabId: snapshot.operation!.tabId,
    });
    expect(
      (await client(next).start({ ...request, requestId: winner })).operation?.operationId,
    ).toBe(op);
    expect(stub.sends).toHaveLength(1);
  } finally {
    await next.cleanup();
  }
});
test("workspace and public requests share server defaults and explicit review overrides", async () => {
  const { harness, stub, projectId } = await setup();
  const api = client(harness);
  const { namespace, installationId } = await api.read();
  const config = await harness.storage.loadConfig();
  await harness.storage.saveConfig({
    ...config,
    global: { ...config.global, reviewInstruction: "Inspect {{targetBranch}}" },
    repositories: {
      ...config.repositories,
      [projectId]: {
        ...config.repositories?.[projectId],
        defaultBranch: "dev",
        prBaseBranch: "stable",
        agentSettings: {
          actionDefaults: {
            review: { platform: "claude", model: "opus", reasoningEffort: "high", fastMode: true },
          },
        },
      },
    },
  });
  harness.commands.set("get_native_agent_model_catalog", async () => [
    {
      platform: "claude",
      id: "opus",
      label: "Opus",
      supportsSpeed: true,
      reasoning: [{ id: "high", label: "High" }],
    },
  ]);
  const launches: Record<string, unknown>[] = [];
  const job = harness.commands.get("launch_native_agent_job")!;
  harness.commands.set("launch_native_agent_job", async (args, ctx) => {
    launches.push(args);
    return job(args, ctx);
  });
  const input = { environmentId: "env-1" };
  for (const override of [
    {},
    { agent: "claude", model: "opus", reasoning: "high", fastMode: false, targetBranch: "release" },
  ]) {
    const id = String(launches.length);
    const started = await api.start({
      workflow: "review.start",
      namespace,
      installationId,
      requestId: "ui-" + id,
      ...override,
    });
    expect(started.operation?.dispatch).toBe("accepted");
    const other = await harness.call(
      "review.start",
      { ...input, ...override },
      { requestId: "cli-" + id },
    );
    expect(other.ok).toBe(true);
    expect(stub.sends.at(-1)?.prompt).toBe(stub.sends.at(-2)?.prompt);
    expect(stub.sends.at(-1)?.prompt).toContain("Inspect " + (override.targetBranch ?? "stable"));
    for (const launch of launches.slice(-2))
      expect(launch).toMatchObject({
        agent: "claude",
        modelId: "opus",
        reasoningId: "high",
        fastMode: override.fastMode ?? true,
        reviewTab: true,
      });
  }
});
test("a single review asks for tests in the project's mode, or the app's", async () => {
  const { harness, stub } = await setup();
  const { projectId } = (await harness.storage.getEnvironment("env-1"))!;
  const review = async (requestId: string) => {
    const started = await harness.call("review.start", { environmentId: "env-1" }, { requestId });
    expect(started.ok).toBe(true);
    return stub.sends.at(-1)!.prompt.includes(LENIENT_TEST_COVERAGE_STEPS);
  };
  expect(await review("default")).toBe(false);
  await harness.storage.patchGlobalConfig({ reviewTestCoverage: "lenient" });
  expect(await review("app")).toBe(true);
  await harness.storage.patchRepositoryConfig(projectId, { reviewTestCoverage: "strict" });
  expect(await review("project")).toBe(false);
});

test("rejects another installation, arbitrary actions and ineligible Resolve or Push", async () => {
  const { harness, stub } = await setup();
  const api = client(harness);
  const { namespace, installationId } = await api.read();
  const request = { namespace, installationId, requestId: "attempt" };
  await expect(api.start({ ...request, installationId: "wrong" })).rejects.toThrow();
  for (const workflow of ["pr.resolve", "pr.push", "project.remove"])
    await expect(api.start({ ...request, workflow })).rejects.toThrow();
  expect(stub.sends).toHaveLength(0);
});

test("a missing job reply after dispatch follows journal evidence and arms the PR monitor", async () => {
  const { harness, stub } = await setup();
  const api = client(harness);
  const { namespace, installationId } = await api.read();
  const job = harness.commands.get("launch_native_agent_job")!;
  harness.commands.set("launch_native_agent_job", async (args, ctx) => {
    await job(args, ctx);
    throw new Error("acknowledgement lost");
  });
  let watches = 0;
  harness.commands.set("pr_monitor_watch", async () => {
    watches++;
  });
  const request = { namespace, installationId, requestId: "lost" };
  expect((await api.start(request)).operation?.dispatch).toBe("accepted");
  expect((await api.start(request)).operation?.dispatch).toBe("accepted");
  expect(stub.sends).toHaveLength(1);
  expect(watches).toBe(1);
});

test("a parked Create PR retains the exact opening prompt through restart with no automatic repeat", async () => {
  const { harness, stub, service } = await setup();
  const api = client(harness);
  const { namespace, installationId } = await api.read();
  stub.setSend(async () => {
    throw new AmbiguousPromptDispatchError("unconfirmed");
  });
  const request = { namespace, installationId, requestId: "parked" };
  const { operation } = await api.start(request);
  expect(operation?.dispatch).toBe("unknown");
  expect(operation?.actions).toContain("retry");
  expect(operation?.actions).toContain("discard");
  await service.shutdown();
  const next = await harness.restart();
  try {
    const recovered = await client(next).start(request);
    expect(recovered.operation?.operationId).toBe(operation!.operationId);
    const session = await next.storage.getNativeAgentSession(
      nativeAgentSessionStorageKey("env-1", "claude", "env-env-1:" + operation!.tabId),
    );
    expect(session?.pendingDispatch?.prompt).toBe(stub.sends[0]!.prompt);
    expect(session?.pendingDispatch?.requestId).toBe(operation!.operationId);
    await expect(client(next).start({ ...request, requestId: "another" })).rejects.toThrow(
      "already in progress",
    );
    expect(stub.sends).toHaveLength(1);
  } finally {
    await next.cleanup();
  }
});

test("inactive PR creation settles offline and reload and late observers recover the same revision", async () => {
  const { harness, stub, service } = await setup();
  const env = (await harness.storage.getEnvironment("env-1"))!;
  await harness.storage.addEnvironment({ ...env, id: "env-2", name: "other", branch: "other" });
  const watches: unknown[] = [];
  harness.commands.set("pr_monitor_watch", async (args) => {
    watches.push(args);
  });
  const receipt = await checkLostAcknowledgement(
    harness,
    "pr.create",
    { environmentId: "env-1" },
    "missing-reply",
    () => stub.sends.length,
  );
  const first = operator(harness);
  const read = (reader: typeof first) => reader.command("get_git_workflow", target);
  const initial = (await first.render(read)) as GitWorkflowSnapshot;
  expect(initial.operation?.operationId).toBe(receipt.operationId);
  expect(initial.operation?.actions).toContain("refresh");
  expect(
    await first.command("get_git_workflow", { ...target, environmentId: "env-2" }),
  ).toMatchObject({ operation: null, canStart: true });
  const other = operator(harness, { authority: "control-mcp:other" });
  const refused = await other.call(
    "pr.create",
    { environmentId: "env-1" },
    { requestId: "other-writer" },
  );
  expect(!refused.ok && refused.error.code).toBe("busy");
  const invisible = await other.call("run.get", { operationId: receipt.operationId });
  expect(!invisible.ok && invisible.error.code).toBe("not-found");
  other.disconnect();
  first.disconnect();
  stub.setStatus(async () => "idle");
  setActivity(service, "claude", initial.operation!.tabId!, stub.sends[0]!.sessionId, "idle");
  const settled = await reconcileOffline(harness, receipt.operationId);
  expect(settled.state).toBe("succeeded");
  expect(settled.revision!).toBeGreaterThan(initial.operation!.revision);
  expect(stub.provider.abort).not.toHaveBeenCalled();
  expect(watches).toHaveLength(1);
  await checkColdReaders(
    () => operator(harness),
    read,
    {
      operation: {
        operationId: receipt.operationId,
        revision: settled.revision,
        state: "succeeded",
        actions: ["start", "inspect"],
      },
    },
    first,
  );
  expect(stub.sends).toHaveLength(1);
});

test("an explicit retry recovers the parked prompt and starts monitoring without a reader", async () => {
  const { harness, stub } = await setup();
  let watches = 0;
  harness.commands.set("pr_monitor_watch", async () => {
    watches++;
  });
  const api = client(harness);
  const { namespace, installationId } = await api.read();
  stub.setSend(async () => {
    throw new AmbiguousPromptDispatchError("unconfirmed");
  });
  const { operation } = await api.start({ namespace, installationId, requestId: "uncertain" });
  expect(operation?.dispatch).toBe("unknown");
  expect(watches).toBe(0);
  const operationId = operation!.operationId;
  stub.setSend(async () => undefined);
  const reader = operator(harness);
  const retry = await reader.call("run.retry", { operationId }, { requestId: "retry" });
  expect(retry.ok).toBe(true);
  reader.disconnect();
  expect((await reconcileOffline(harness, operationId)).dispatch?.state).toBe("accepted");
  await reconcileOffline(harness, operationId);
  expect(watches).toBe(1);
  expect(stub.sends.map((send) => send.requestId)).toEqual([operationId, operationId]);
  expect(stub.sends[1]!.prompt).toBe(stub.sends[0]!.prompt);
});
