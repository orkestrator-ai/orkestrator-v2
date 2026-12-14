/**
 * The environment reservation of exclusive toolbar Git workflows (Create PR,
 * Push Changes, Resolve Conflicts): what releases it, what keeps it, and that
 * the workflow snapshot agrees with admission. Split from
 * `git-workflows.test.ts`, which covers launch, replay and restart.
 */
import { afterEach, expect, test } from "bun:test";
import type { GitWorkflowSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import {
  holdsEnvironmentReservation,
  requestKey,
  TURN_ENDED_WITHOUT_OUTCOME,
  type PublicOperationRecord,
} from "./operation-ledger.js";
import { operator, reconcileOffline } from "./ownership-test-support.js";
import { cleanupSessionHarnesses, setActivity, setup } from "./test-provider.js";
import type { PublicApiHarness } from "./test-support.js";

afterEach(cleanupSessionHarnesses);

function client(h: PublicApiHarness, workflow = "pr.create") {
  const invoke = async (command: string, args: Record<string, unknown>) =>
    (await h.commands.get(command)!(args, h.context)) as GitWorkflowSnapshot;
  const target = { environmentId: "env-1", workflow };
  return {
    read: (args = {}) => invoke("get_git_workflow", { ...target, ...args }),
    start: (args: Record<string, unknown>) => invoke("start_git_workflow", { ...target, ...args }),
  };
}

async function enableAgents(h: PublicApiHarness, agents: string[]) {
  const config = await h.storage.loadConfig();
  await h.storage.saveConfig({
    ...config,
    global: { ...config.global, enabledAgentPlatforms: agents as never },
  });
}

test("an ended Create PR turn on an unqualified provider releases the environment", async () => {
  const { harness, stub, service } = await setup("cursor");
  await enableAgents(harness, ["claude", "cursor"]);
  harness.commands.set("pr_monitor_watch", async () => undefined);
  const api = client(harness);
  const { namespace, installationId } = await api.read();
  const first = await api.start({ namespace, installationId, requestId: "a", agent: "cursor" });
  expect(first.operation?.dispatch).toBe("accepted");
  expect(first).toMatchObject({ canStart: false, busy: true });
  const tabId = first.operation!.tabId!;

  stub.setStatus(async () => "idle");
  setActivity(service, "cursor", tabId, stub.sends[0]!.sessionId, "idle");
  const ended = await reconcileOffline(harness, first.operation!.operationId);
  // Success is not proven for this provider, so the run stays `unknown`...
  expect(ended.state).toBe("unknown");
  expect(ended.execution?.state).toBe("unsupported");
  // ...but nothing runs for it, so it neither holds the environment nor polls.
  const after = await api.read();
  expect(after).toMatchObject({ canStart: true, busy: false });
  expect(after.operation?.actions).not.toContain("refresh");
  expect(after.operation?.actions).toContain("start");
  const second = await api.start({ namespace, installationId, requestId: "b", agent: "cursor" });
  expect(second.operation?.operationId).not.toBe(first.operation!.operationId);
  expect(stub.sends).toHaveLength(2);
});

test("only a turn that provably ended stops holding the reservation", () => {
  const record = (patch: Partial<PublicOperationRecord>): PublicOperationRecord =>
    ({
      action: "pr.create",
      state: "unknown",
      resources: { environmentId: "env-1" },
      ...patch,
    }) as PublicOperationRecord;
  const alive = () => true;
  const gone = () => false;
  expect(
    holdsEnvironmentReservation(
      record({ execution: { state: "unknown", reason: TURN_ENDED_WITHOUT_OUTCOME } }),
    ),
  ).toBe(false);
  expect(holdsEnvironmentReservation(record({ execution: { state: "unsupported" } }))).toBe(false);
  // A parked dispatch may still run: it keeps the environment.
  expect(
    holdsEnvironmentReservation(
      record({
        dispatch: { state: "unknown", recoverable: true },
        execution: { state: "unknown", reason: "Dispatch is not confirmed; retry or discard it" },
      }),
    ),
  ).toBe(true);
  expect(holdsEnvironmentReservation(record({ state: "running" }))).toBe(true);
  const admitted = record({
    state: "admitted",
    resolved: { ownerPid: fakePid(1), ownerStart: "start" },
  });
  expect(holdsEnvironmentReservation(admitted, alive)).toBe(true);
  expect(holdsEnvironmentReservation(admitted, gone)).toBe(false);
  // A review never reserves the environment, nor does a finished run.
  expect(holdsEnvironmentReservation(record({ action: "review.start", state: "running" }))).toBe(
    false,
  );
  expect(holdsEnvironmentReservation(record({ state: "succeeded" }))).toBe(false);
});

test("a failed monitor watch is retried by the offline pass without resending", async () => {
  const { harness, stub } = await setup();
  let failures = 1;
  let watches = 0;
  harness.commands.set("pr_monitor_watch", async () => {
    watches++;
    if (failures-- > 0) throw new Error("monitor unavailable");
  });
  const writer = operator(harness);
  const started = await writer.call("pr.create", { environmentId: "env-1" }, { requestId: "w" });
  const operationId = started.receipt!.operationId;
  expect(started.receipt?.dispatch?.state).toBe("accepted");
  expect(watches).toBe(1);
  // No client reads; the backend's own pass arms the watch it lost.
  writer.disconnect();
  await reconcileOffline(harness, operationId);
  expect(watches).toBe(2);
  await reconcileOffline(harness, operationId);
  expect(watches).toBe(2);
  expect(stub.sends).toHaveLength(1);
});

test("availability follows another authority's reservation, and a review stays available", async () => {
  const { harness, stub } = await setup();
  harness.commands.set("pr_monitor_watch", async () => undefined);
  const delegated = operator(harness, { authority: "control-mcp:other" });
  const held = await delegated.call(
    "pr.create",
    { environmentId: "env-1" },
    { requestId: "delegated" },
  );
  expect(held.ok).toBe(true);
  const mine = await client(harness).read();
  // The operator cannot see the delegated run, only that the workflow is held.
  expect(mine).toMatchObject({ operation: null, canStart: false, busy: true });
  // An older receipt of the operator's own does not hide the reservation.
  const review = client(harness, "review.start");
  const { namespace, installationId } = await review.read();
  const first = await review.start({ namespace, installationId, requestId: "r1" });
  expect(first.operation?.state).toBe("running");
  expect(first).toMatchObject({ canStart: true, busy: false });
  const second = await review.start({ namespace, installationId, requestId: "r2" });
  expect(second.operation?.operationId).not.toBe(first.operation?.operationId);
  expect(stub.sends).toHaveLength(3);
  delegated.disconnect();
});

for (const workflow of ["pr.push", "pr.resolve"] as const) {
  test(`concurrent ${workflow} requests from two clients start one agent`, async () => {
    const { harness, stub } = await setup();
    const env = (await harness.storage.getEnvironment("env-1"))!;
    await harness.storage.updateEnvironment("env-1", {
      ...env,
      prUrl: "https://example.invalid/pr/1",
      prState: "open",
      hasMergeConflicts: true,
      prBaseBranch: "main",
    });
    const a = client(harness, workflow);
    const b = client(harness, workflow);
    const { namespace, installationId } = await a.read();
    const results = await Promise.allSettled([
      a.start({ namespace, installationId, requestId: "first" }),
      b.start({ namespace, installationId, requestId: "second" }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((result) => result.status === "rejected");
    expect(String((refused as PromiseRejectedResult).reason)).toContain("already in progress");
    expect(stub.sends).toHaveLength(1);
    expect(await b.read()).toMatchObject({ canStart: false, busy: true });
  });
}

test("a Create PR admitted by a process that is gone does not block the environment", async () => {
  const { harness, stub } = await setup();
  harness.commands.set("pr_monitor_watch", async () => undefined);
  const api = client(harness);
  const { namespace, installationId } = await api.read();
  const scope = "environment:env-1";
  const { record } = await harness.storage.publicOperations.admitPublicOperation({
    authority: "operator",
    action: "pr.create",
    scope,
    requestId: "crashed",
    namespace,
    requestKey: requestKey("operator", "pr.create", scope, "crashed"),
    fingerprint: "f".repeat(64),
    resolved: { agent: "claude", ownerPid: fakePid(7), ownerStart: "gone" },
    resources: { environmentId: "env-1" },
    generation: "a-previous-generation",
    now: Date.now(),
  });
  expect(record.state).toBe("admitted");
  const snapshot = await api.read();
  expect(snapshot).toMatchObject({ canStart: true, busy: false });
  const started = await api.start({ namespace, installationId, requestId: "after-restart" });
  expect(started.operation?.dispatch).toBe("accepted");
  expect(stub.sends).toHaveLength(1);
  const closed = await harness.storage.publicOperations.getPublicOperation(record.operationId);
  expect(closed.status === "found" && closed.record.state).toBe("interrupted");
});

test("closing the Create PR tab mid-turn still settles the operation", async () => {
  const { harness, stub, service } = await setup();
  harness.commands.set("pr_monitor_watch", async () => undefined);
  const api = client(harness);
  const { namespace, installationId } = await api.read();
  const { operation } = await api.start({ namespace, installationId, requestId: "closed-tab" });
  const tabId = operation!.tabId!;
  setActivity(service, "claude", tabId, stub.sends[0]!.sessionId, "working");
  expect((await reconcileOffline(harness, operation!.operationId)).state).toBe("running");
  // The tab goes away; its conversation is retained and its turn ends.
  const layout = await harness.storage.getPaneLayout("env-1");
  expect(JSON.stringify(layout)).toContain(tabId);
  if (!layout) throw new Error("Missing pane layout");
  const withoutTab = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(withoutTab);
    if (!node || typeof node !== "object") return node;
    const entries = Object.entries(node).map(([key, value]) => [
      key,
      key === "tabs" && Array.isArray(value)
        ? value.filter((tab) => !JSON.stringify(tab).includes(tabId)).map(withoutTab)
        : key === "activeTabId" && value === tabId
          ? null
          : withoutTab(value),
    ]);
    return Object.fromEntries(entries);
  };
  await harness.storage.savePaneLayout(
    "env-1",
    { ...layout!, root: withoutTab(layout!.root) as typeof layout.root },
    layout!.revision ?? 0,
  );
  expect(JSON.stringify(await harness.storage.getPaneLayout("env-1"))).not.toContain(tabId);
  stub.setStatus(async () => "idle");
  setActivity(service, "claude", tabId, stub.sends[0]!.sessionId, "idle");
  const settled = await reconcileOffline(harness, operation!.operationId);
  expect(["succeeded", "interrupted"]).toContain(settled.state);
  expect(await api.read()).toMatchObject({ canStart: true, busy: false });
  expect(stub.sends).toHaveLength(1);
});
