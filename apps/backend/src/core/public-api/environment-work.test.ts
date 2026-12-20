import { afterEach, beforeEach, expect, test, setDefaultTimeout } from "bun:test";
import type { EnvironmentWork } from "@orkestrator/protocol/contract/domains/environments";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { createPublicApiHarness, type PublicApiHarness } from "./test-support.js";

setDefaultTimeout(30000);
let h: PublicApiHarness;
let projectId: string;
let owner: { installationId: string; namespace: string };
const invoke = async (name: string, args: Record<string, unknown>) =>
  h.commands.get(name)!(args, h.context);
async function read(kind: string, targetId: string, requestId?: string) {
  return (await invoke("get_environment_work", {
    kind,
    targetId,
    ...(requestId ? { requestId } : {}),
  })) as typeof owner & { operation: EnvironmentWork | null };
}
beforeEach(async () => {
  h = await createPublicApiHarness();
  const { projectPath } = await h.createRepository("repo");
  const added = await h.call<{ project: { id: string } }>(
    "project.add",
    { path: projectPath },
    { requestId: "add-repo" },
  );
  if (!added.ok) throw new Error(added.error.message);
  projectId = added.result.project.id;
  const { installationId, namespace } = await read("create", projectId);
  owner = { installationId, namespace };
});
afterEach(async () => {
  await h.cleanup();
});
function launch(requestId: string, start = false) {
  return {
    ...owner,
    requestId,
    start,
    environmentType: "local",
    source: {
      kind: "create",
      projectId,
      name: requestId,
      networkAccessMode: "restricted",
      initialPrompt: "private text",
      initialPromptAttachments: [] as unknown[],
      portMappings: [],
      interactionMode: "task",
      agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
      pendingAgentLaunch: false,
    },
  };
}
async function create(requestId: string) {
  return ((await invoke("launch_environment", launch(requestId))) as { id: string }).id;
}

test("a lost response and concurrent same-key calls converge across reload without starting a stopped create", async () => {
  const first = await create("once");
  await Promise.all([create("once"), create("once")]);
  h = await h.restart();
  expect(await create("once")).toBe(first);
  expect(
    (await h.storage.getEnvironmentsByProject(projectId)).map((e) => [e.id, e.status]),
  ).toEqual([[first, "stopped"]]);
  const input = launch("once");
  input.source.name = "changed";
  await expect(invoke("launch_environment", input)).rejects.toThrow("different request");
  expect((await read("create", projectId)).operation).toMatchObject({
    environmentId: first,
    state: "succeeded",
  });
  await expect(
    invoke("launch_environment", { ...launch("other"), installationId: "wrong" }),
  ).rejects.toThrow("installation");
});

test("opening files and settings precede startup and survive an inactive client, without leaking into receipts", async () => {
  const input = launch("opening", true);
  input.source.pendingAgentLaunch = true;
  const file = { id: "a", name: "notes.txt", type: "file", base64Data: "YWJj" };
  input.source.initialPromptAttachments = [{ ...file, base64Data: "" }];
  await expect(invoke("launch_environment", input)).rejects.toThrow("attachments");
  expect(await h.storage.getEnvironmentsByProject(projectId)).toHaveLength(0);
  input.source.initialPromptAttachments = [file];
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  h.commands.set("start_environment", async ({ environmentId }) => {
    calls++;
    const env = await h.storage.getEnvironment(String(environmentId));
    expect(env).toMatchObject({
      initialPromptAttachments: [file],
      initialPrompt: "private text",
      pendingAgentLaunch: true,
      interactionMode: "task",
      agentSettings: { defaultAgent: "codex" },
    });
    await gate.promise;
    await h.storage.updateEnvironment(String(environmentId), {
      status: "running",
      setupPhase: "failed",
      setupApprovalRequired: true,
    });
  });
  try {
    await invoke("launch_environment", input);
    await invoke("launch_environment", input);
    expect(calls).toBe(1);
    expect((await read("create", projectId)).operation?.stage).toBe("starting");
  } finally {
    gate.resolve();
  }
  for (let i = 0; i < 100 && (await read("create", projectId)).operation?.stage === "starting"; i++)
    await Bun.sleep(10);
  const result = await read("create", projectId);
  expect(result.operation?.actions).toContain("approve");
  const records = await h.storage.publicOperations.findPublicOperationsByRequest("opening", {
    authority: "operator",
  });
  expect(JSON.stringify(records)).not.toContain("private text");
  expect(JSON.stringify(records)).not.toContain("YWJj");
});

test("moves preserve new rows and unrelated moves and refuse a missing anchor", async () => {
  const a = await create("left"),
    b = await create("right"),
    c = await create("three"),
    d = await create("four");
  const move = (activeId: string, overId: string) =>
    invoke("arrange_environment", { projectId, activeId, overId, side: "before" });
  await Promise.all([move(b, a), move(d, c)]);
  await expect(move(d, "missing")).rejects.toThrow("order changed");
  expect(
    (await h.storage.getEnvironmentsByProject(projectId))
      .sort((x, y) => x.order - y.order)
      .map((e) => e.id),
  ).toEqual([b, a, d, c]);
});

test("bulk outcomes survive restart and an interrupted startup never replays", async () => {
  const id = await create("bulk");
  const batch = {
    ...owner,
    kind: "stop",
    requestId: "stop-all",
    environmentIds: [id, "missing"],
    background: false,
  };
  await invoke("run_environment_lifecycle", batch);
  h = await h.restart();
  expect((await read("stop", id)).operation?.state).toBe("succeeded");
  expect((await read("stop", "missing")).operation?.state).toBe("failed");
  const active = await h.storage.publicOperations.findPublicOperationsByRequest("stop-all", {
    authority: "operator",
  });
  expect(active.records).toHaveLength(2);
  const original = active.records[0]!;
  const { requestKey, intentFingerprint } = await import("./operation-ledger.js");
  const scope = "workspace:restart:" + id;
  const requestId = "lost-start";
  const { record } = await h.storage.publicOperations.admitPublicOperation({
    authority: "operator",
    generation: "old",
    scope,
    requestId,
    action: "environment.start",
    requestKey: requestKey("operator", "environment.start", scope, requestId),
    fingerprint: intentFingerprint("environment.start", { kind: "restart", environmentIds: [id] }),
    resolved: { workspaceLifecycle: "restart", ownerPid: fakePid(3) },
    resources: { environmentId: id, projectId },
    namespace: original.namespace,
  });
  await h.storage.publicOperations.updatePublicOperation(record.operationId, (row) => ({
    ...row,
    state: "running",
    stage: "starting",
  }));
  expect((await read("restart", id)).operation).toMatchObject({
    state: "interrupted",
    stage: "starting",
    actions: ["review"],
  });
  await invoke("run_environment_lifecycle", {
    ...batch,
    kind: "restart",
    requestId,
    environmentIds: [id],
  });
  expect((await h.storage.getEnvironment(id))?.status).toBe("stopped");
});

async function settled(kind: string, targetId: string) {
  for (let i = 0; i < 300; i++) {
    const { operation } = await read(kind, targetId);
    if (operation && !operation.actions.includes("refresh")) return operation;
    await Bun.sleep(25);
  }
  throw new Error("Lifecycle did not settle");
}

test("local worktree launch, fork and restart are owner tasks even with no observer", async () => {
  const { id } = (await invoke("launch_environment", launch("real", true))) as { id: string };
  expect((await settled("create", projectId)).state).toBe("succeeded");
  const fork = {
    ...owner,
    source: { kind: "fork", environmentId: id },
    environmentType: "local",
    requestId: "fork",
    start: true,
  };
  const child = (await invoke("launch_environment", fork)) as { id: string };
  expect((await settled("fork", id)).state).toBe("succeeded");
  expect(await invoke("launch_environment", fork)).toMatchObject({ id: child.id });
  expect((await h.storage.getEnvironment(child.id))?.worktreePath).toBeTruthy();
  const disconnect = h.storage.disconnectEnvironmentSessions.bind(h.storage);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let calls = 0;
  h.storage.disconnectEnvironmentSessions = async (key) => {
    calls++;
    entered.resolve();
    await gate.promise;
    return disconnect(key);
  };
  const args = {
    ...owner,
    kind: "restart",
    environmentIds: [id],
    requestId: "restart",
    background: true,
  };
  await invoke("run_environment_lifecycle", args);
  try {
    await entered.promise;
    expect((await h.storage.getEnvironment(id))?.status).toBe("stopped");
    expect((await read("restart", id)).operation?.stage).toBe("reconciling-sessions");
    // The real stop/start runs under the restart fence: other work is refused.
    const { fence } = h.context.runtime.environments;
    expect(() => fence.assertAcceptsAgentWork(id)).toThrow("The backend is restarting");
    expect(() => fence.beginMutation(id)).toThrow("The backend is restarting");
    await invoke("run_environment_lifecycle", args);
    expect(
      await invoke("run_environment_lifecycle", { ...args, kind: "stop", requestId: "conflict" }),
    ).toMatchObject([{ operation: { stage: "busy", state: "failed" } }]);
  } finally {
    gate.resolve();
  }
  expect((await settled("restart", id)).state).toBe("succeeded");
  expect((await h.storage.getEnvironment(id))?.status).toBe("running");
  expect(() => h.context.runtime.environments.fence.assertAcceptsAgentWork(id)).not.toThrow();
  await invoke("run_environment_lifecycle", args);
  expect(calls).toBe(1);
  for (const environmentId of [child.id, id]) await invoke("delete_environment", { environmentId });
});

test("a new owner reports the saved create at startup and never runs an uncertain start again", async () => {
  // Simulate an owner that vanished after handing off startup. No task can
  // publish a late outcome into the replacement harness.
  h.commands.set("start_environment", () => new Promise<never>(() => {}));
  const args = launch("vanished", true);
  const created = (await invoke("launch_environment", args)) as { id: string };
  expect(created).toMatchObject({ ownerManagedLaunch: true });
  expect(created).not.toHaveProperty("launchRequest");
  const operation = (await read("create", projectId)).operation!;
  await h.storage.publicOperations.updatePublicOperation(operation.operationId, (row) => ({
    ...row,
    resolved: { ...row.resolved, ownerPid: fakePid(4) },
    generation: "dead-owner",
  }));
  h = await h.restart();
  expect((await read("create", projectId)).operation).toMatchObject({
    state: "interrupted",
    stage: "starting",
    environmentId: created.id,
    actions: ["review"],
  });
  // The replay reports the recorded interruption instead of success; the
  // client reads the same request to show the environment it created.
  await expect(invoke("launch_environment", args)).rejects.toThrow(
    "Review the stopped environment before starting it.",
  );
  expect(await h.storage.getEnvironment(created.id)).toMatchObject({ status: "stopped" });
  expect(await h.storage.getEnvironmentsByProject(projectId)).toHaveLength(1);
});

test("a create that fails before saving names its cause in the error and the receipt", async () => {
  await h.storage.updateProject(projectId, { localPath: "" });
  await expect(invoke("launch_environment", launch("no-path"))).rejects.toThrow(
    "Project has no local path",
  );
  const { operation } = await read("create", projectId, "no-path");
  expect(operation).toMatchObject({ state: "failed", stage: "creating", actions: ["review"] });
  expect(operation?.failure).toContain("Project has no local path");
  expect(operation?.failure).not.toContain("private text");
  expect(await h.storage.getEnvironmentsByProject(projectId)).toHaveLength(0);
});

test("a stop ends a pending public setup so a later workspace start is admitted", async () => {
  const id = await create("public-setup");
  h.commands.set("start_environment", async ({ environmentId }) => {
    await h.storage.updateEnvironment(String(environmentId), { status: "running" });
  });
  const started = await h.call("environment.start", { environmentId: id }, { requestId: "cli" });
  if (!started.ok) throw new Error(started.error.message);
  expect(started.receipt).toMatchObject({ state: "running", stage: "setup" });
  const run = (kind: string, requestId: string) =>
    invoke("run_environment_lifecycle", {
      ...owner,
      kind,
      requestId,
      environmentIds: [id],
      background: kind !== "stop",
    }) as Promise<{ operation: EnvironmentWork | null }[]>;
  // Start waits for setup; stop may interrupt it.
  expect((await run("start", "early-start"))[0]?.operation).toMatchObject({
    state: "failed",
    stage: "busy",
  });
  expect((await run("stop", "stop-setup"))[0]?.operation?.state).toBe("succeeded");
  const cli = await h.storage.publicOperations.findPublicOperationsByRequest("cli", {
    authority: "operator",
  });
  expect(cli.records[0]).toMatchObject({ state: "interrupted" });
  const after = (await run("start", "after-stop"))[0]?.operation;
  expect(after?.state).toBe("running");
  expect(after?.stage).not.toBe("busy");
});

test("a restart interrupts a stalled setup or opening agent instead of being refused as busy", async () => {
  const { id } = (await invoke("launch_environment", launch("stalled-opening", true))) as {
    id: string;
  };
  expect((await settled("create", projectId)).state).toBe("succeeded");
  // A later launch reached its opening agent, whose first prompt never answers.
  const { requestKey, intentFingerprint } = await import("./operation-ledger.js");
  const scope = `workspace:create:${projectId}`;
  const { record: opening } = await h.storage.publicOperations.admitPublicOperation({
    authority: "operator",
    generation: h.storage.getResourceGeneration(),
    scope,
    requestId: "stalled",
    action: "environment.create",
    requestKey: requestKey("operator", "environment.create", scope, "stalled"),
    fingerprint: intentFingerprint("environment.create", { requestId: "stalled" }),
    resolved: { workspaceLifecycle: "create", start: true, agent: true },
    resources: { environmentId: id, projectId },
    namespace: owner.namespace,
  });
  await h.storage.publicOperations.updatePublicOperation(opening.operationId, (row) => ({
    ...row,
    state: "running",
    stage: "opening-agent",
  }));
  await h.storage.updateEnvironment(id, {
    status: "running",
    setupPhase: "ready",
    startupAgentSession: {
      tabId: "startup-agent",
      agent: "codex",
      style: "native",
      status: "starting",
    },
  } as never);
  const restart = (await invoke("run_environment_lifecycle", {
    ...owner,
    kind: "restart",
    requestId: "recover",
    environmentIds: [id],
    background: false,
  })) as { operation: EnvironmentWork | null }[];
  expect(restart[0]?.operation?.stage).not.toBe("busy");
  expect(restart[0]?.operation?.state).not.toBe("failed");
  expect((await settled("restart", id)).state).toBe("succeeded");
  const rows = await h.storage.publicOperations.listActivePublicOperations();
  expect(rows.some((row) => row.operationId === opening.operationId)).toBe(false);
  const settledOpening = await h.storage.publicOperations.findPublicOperationsByRequest("stalled", {
    authority: "operator",
  });
  expect(settledOpening.records[0]?.state).toBe("failed");
  expect(settledOpening.records[0]?.error?.message).toContain("stopped before startup finished");
  await invoke("delete_environment", { environmentId: id });
});

test("a retried opening agent keeps its receipt active and settles from the final outcome", async () => {
  const id = await create("opening-retry");
  const { requestKey, intentFingerprint } = await import("./operation-ledger.js");
  const generation = h.storage.getResourceGeneration();
  async function opening(requestId: string) {
    const scope = `workspace:create:${projectId}`;
    const { record } = await h.storage.publicOperations.admitPublicOperation({
      authority: "operator",
      generation,
      scope,
      requestId,
      action: "environment.create",
      requestKey: requestKey("operator", "environment.create", scope, requestId),
      fingerprint: intentFingerprint("environment.create", { requestId }),
      resolved: { workspaceLifecycle: "create", start: true, agent: true },
      resources: { environmentId: id, projectId },
      namespace: owner.namespace,
    });
    await h.storage.publicOperations.updatePublicOperation(record.operationId, (row) => ({
      ...row,
      state: "running",
      stage: "opening-agent",
    }));
  }
  const failedAttempt = {
    tabId: "startup-agent",
    agent: "codex",
    style: "native",
    status: "error",
    error: "Agent launch failed; the backend will retry.",
  } as const;
  await h.storage.updateEnvironment(id, {
    status: "running",
    setupPhase: "ready",
    pendingAgentLaunch: true,
    startupAgentSession: failedAttempt,
  } as never);
  await opening("retrying");
  expect((await read("create", projectId, "retrying")).operation).toMatchObject({
    state: "running",
    stage: "opening-agent",
    actions: ["refresh"],
  });
  await h.storage.updateEnvironment(id, {
    pendingAgentLaunch: false,
    startupAgentSession: undefined,
  } as never);
  expect((await read("create", projectId, "retrying")).operation).toMatchObject({
    state: "succeeded",
  });
  // A rejected prompt clears the pending launch: that error is final.
  await h.storage.updateEnvironment(id, {
    pendingAgentLaunch: false,
    startupAgentSession: { ...failedAttempt, error: "The agent rejected the initial prompt: no" },
  } as never);
  await opening("rejected");
  const rejected = (await read("create", projectId, "rejected")).operation;
  expect(rejected).toMatchObject({ state: "failed", actions: ["review"] });
  expect(rejected?.failure).toContain("rejected the initial prompt");
});

test("a batch keeps each target's admission failure instead of an empty row", async () => {
  const a = await create("batch-a"),
    b = await create("batch-b");
  const stop = (environmentIds: string[]) =>
    invoke("run_environment_lifecycle", {
      ...owner,
      kind: "stop",
      requestId: "mixed",
      environmentIds,
      background: false,
    }) as Promise<{ environmentId: string; operation: EnvironmentWork | null }[]>;
  await stop([b]);
  const rows = await stop([a, b]);
  expect(rows.find((row) => row.environmentId === a)?.operation?.state).toBe("succeeded");
  const conflict = rows.find((row) => row.environmentId === b)?.operation;
  expect(conflict).toMatchObject({ state: "failed", stage: "admission", actions: ["review"] });
  expect(conflict?.failure).toContain("different request");
});

test("a reloaded client discovers the latest work on each environment without a mutation", async () => {
  const id = await create("observed");
  await h.storage.updateProject(projectId, { localPath: "" });
  await invoke("run_environment_lifecycle", {
    ...owner,
    kind: "stop",
    requestId: "observed-stop",
    environmentIds: [id],
    background: false,
  });
  const listed = (await invoke("list_environment_work", { environmentIds: [id, "missing"] })) as {
    installationId: string;
    operations: EnvironmentWork[];
  };
  expect(listed.installationId).toBe(owner.installationId);
  expect(listed.operations).toEqual([
    expect.objectContaining({ kind: "stop", environmentId: id, state: "succeeded" }),
  ]);
  const fresh = await create("observed-launch").catch(() => null);
  expect(fresh).toBeNull();
  await expect(invoke("list_environment_work", { environmentIds: [id, id] })).rejects.toThrow(
    "Invalid environment selection",
  );
});

test("an environment detail read carries the owner-managed selection guard", async () => {
  const id = await create("detail");
  const detail = (await invoke("get_environment", { environmentId: id })) as Record<
    string,
    unknown
  >;
  expect(detail.ownerManagedLaunch).toBe(true);
  expect(detail).not.toHaveProperty("launchRequest");
});
