import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createPublicApiHarness, type PublicApiHarness } from "../public-api/test-support.js";
import { createProject } from "../storage/service.js";
import { createDesignHarness, deferred, type DesignHarness } from "./test-support.js";
import type { DesignLaunchProgress } from "@orkestrator/protocol/contract/domains/design";
import { operator, reconcileOffline } from "../public-api/ownership-test-support.js";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { tabInitialPromptRequestId } from "@orkestrator/protocol/tab-initial-prompt";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import type { DesignOperationStatus } from "@orkestrator/protocol/design-operations";
import { NativeAgentPromptQueueDispatcher } from "../native-agent/prompt-queue-dispatcher.js";
import {
  nativeAgentSessionStorageKey,
  type DispatchNativeAgentPromptInput,
  type NativeAgentRuntimeProvider,
} from "../native-agent/service-shared.js";

let h: PublicApiHarness;
let fixture: DesignHarness;
let input: Record<string, unknown>;
const environmentId = "design-env";
function call<T = DesignLaunchProgress>(name: string, args: Record<string, unknown> = {}) {
  return Promise.resolve(
    h.commands.get(name)!({ environmentId, ...args }, h.context),
  ) as Promise<T>;
}
const read = () =>
  call<{ operations: DesignLaunchProgress[]; namespace: string; installationId: string }>(
    "design_get_launch",
  );
beforeEach(async () => {
  fixture = await createDesignHarness();
  h = await createPublicApiHarness({ context: { design: fixture.service } });
  const project = await h.storage.addProject(createProject("https://example.invalid/design.git"));
  await h.storage.addEnvironment({
    id: environmentId,
    projectId: project.id,
    name: "design",
    branch: "main",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    setupScriptsComplete: true,
    setupPhase: "ready",
  });
  const { namespace, installationId } = await read();
  input = {
    namespace,
    installationId,
    requestId: crypto.randomUUID(),
    name: "Private name",
    preset: "mobile",
    agent: "claude",
    brief: "Private brief",
    attachments: [{ type: "image", path: "/private/example.png" }],
  };
});
afterEach(async () => {
  await fixture.close();
  await h.cleanup();
});

test("lost acknowledgement, inactive tab, concurrent replay and restart share one queued opening", async () => {
  const gate = deferred(),
    entered = deferred();
  const enqueue = h.storage.enqueuePromptQueueMessage.bind(h.storage);
  const sends = spyOn(h.storage, "enqueuePromptQueueMessage").mockImplementation(
    async (...args) => {
      entered.resolve();
      await gate.promise;
      const q = await enqueue(...args);
      throw new Error("lost reply " + q.revision);
    },
  );
  const launch = call("design_launch", input);
  try {
    await Promise.race([entered.promise, launch]);
    expect((await read()).operations[0]?.stage).toBe("queue-agent");
    expect((await call("design_launch", input)).actions).toEqual(["refresh"]);
    await expect(call("design_launch", { ...input, brief: "changed" })).rejects.toThrow(
      "different request",
    );
  } finally {
    gate.resolve();
  }
  const saved = await launch;
  expect(saved.state).toBe("succeeded");
  expect(sends).toHaveBeenCalledTimes(1);
  expect(sends.mock.calls[0]?.[2]).toMatchObject({
    text: expect.stringContaining("Private brief"),
    attachments: input.attachments,
  });
  const canvas = await fixture.service.get(saved.canvasId!, environmentId);
  expect(canvas.frames[0]).toMatchObject({ width: 390, height: 844, id: saved.frameId });
  const row = await h.storage.publicOperations.getPublicOperation(saved.operationId);
  expect(JSON.stringify(row)).not.toMatch(/Private|example.png/);
  h = await h.restart();
  h.context.design = await fixture.restart();
  expect((await read()).operations).toEqual([saved]);
  expect(await call("design_launch", input)).toEqual(saved);
  expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(1);
});
test("a failed link is repaired without dispatching again", async () => {
  const fail = spyOn(fixture.service, "linkSession").mockRejectedValueOnce(new Error("busy"));
  const saved = await call("design_launch", input);
  expect(saved.actions).toContain("retry-link");
  fail.mockRestore();
  const args = {
    requestId: saved.requestId,
    operationId: saved.operationId,
    installationId: input.installationId,
  };
  await expect(call("design_retry_link", { ...args, installationId: "foreign" })).rejects.toThrow();
  const repaired = await Promise.all([
    call("design_retry_link", args),
    call("design_retry_link", args),
  ]);
  expect(repaired.map((r) => r.state)).toEqual(["succeeded", "succeeded"]);
  expect((await call("design_launch", input)).canvasId).toBe(saved.canvasId);
  expect(
    (await fixture.service.loadFor(saved.canvasId!, environmentId)).record.sessions,
  ).toHaveLength(1);
  expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(1);
});
test("uncertain enqueue survives restart and never resends", async () => {
  const enqueue = spyOn(h.storage, "enqueuePromptQueueMessage").mockRejectedValue(
    new Error("offline"),
  );
  const saved = await call("design_launch", input);
  expect(saved.stage).toBe("queue-uncertain");
  expect((await call("design_launch", input)).actions).toEqual(["open"]);
  expect(enqueue).toHaveBeenCalledTimes(1);
  const ledger = h.storage.publicOperations;
  const update = ledger.updatePublicOperation.bind(ledger);
  spyOn(ledger, "updatePublicOperation").mockImplementation((id, mutate) =>
    update(id, (row) => {
      const next = mutate(row);
      return next?.stage === "queue-uncertain"
        ? { ...row, resolved: { ...row.resolved, ownerPid: fakePid(1) } }
        : next;
    }),
  );
  // Drop the final ledger write, then shut down without issuing any further reads.
  const crashed = await call("design_launch", { ...input, requestId: crypto.randomUUID() });
  expect(crashed.state).toBe("running");
  h = await h.restart();
  h.context.design = await fixture.restart();
  expect((await reconcileOffline(h, crashed.operationId)).stage).toBe("queue-uncertain");
  expect((await read()).operations.find((op) => op.requestId === crashed.requestId)).toMatchObject({
    stage: "queue-uncertain",
    state: "interrupted",
    canvasId: crashed.canvasId,
  });
  expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(0);
});
for (const edited of ["link", "document", null]) {
  test("pre-dispatch failure protects edited resources: " + edited, async () => {
    const load = h.storage.loadConfig.bind(h.storage);
    let count = 0;
    spyOn(h.storage, "loadConfig").mockImplementation(async () => {
      if (++count === 2) {
        if (edited) {
          const saved = (await read()).operations[0]!;
          if (edited === "document")
            await fixture.service.runOnce(environmentId, "user", {
              canvasId: saved.canvasId!,
              input: { kind: "rename_canvas", name: "Concurrent edit" },
              preconditions: { canvasRevision: 1 },
            });
          else
            await fixture.service.linkSession(environmentId, saved.canvasId!, {
              platform: "codex",
              role: "design",
              tabId: "other",
            });
        }
        throw new Error("config unavailable");
      }
      return load();
    });
    const saved = await call("design_launch", { ...input, preset: "none" });
    expect(saved.stage).toBe(edited ? "retained" : "rolled-back");
    expect(Boolean(saved.canvasId)).toBe(Boolean(edited));
    expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(0);
  });
}
test("blank and context-only designs need no prompt", async () => {
  for (const agent of [null, "claude"]) {
    const saved = await call("design_launch", {
      ...input,
      requestId: crypto.randomUUID(),
      preset: "none",
      agent,
      brief: "",
      attachments: [],
    });
    expect(saved.state).toBe("succeeded");
    expect(Boolean(saved.tabId)).toBe(Boolean(agent));
    expect(saved.frameId).toBeNull();
  }
  expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(0);
  expect((await read()).operations).toHaveLength(2);
});

for (const stage of [
  "reserve",
  "create-document",
  "prepare-agent",
  "queue-agent",
  "link-session",
]) {
  test(
    "all clients can disconnect at " + stage + " and rediscover the completed workspace",
    async () => {
      const writer = operator(h),
        observer = operator(h);
      const ledger = h.storage.publicOperations;
      const update = ledger.updatePublicOperation.bind(ledger);
      const entered = deferred(),
        release = deferred();
      spyOn(ledger, "updatePublicOperation").mockImplementation(async (id, mutate) => {
        const row = await update(id, mutate);
        if (row?.stage === stage && row.state === "running") {
          entered.resolve();
          await release.promise;
        }
        return row;
      });
      const args = { ...input, environmentId, preset: "desktop", agent: "codex" };
      const work = writer.command("design_launch", args);
      try {
        await Promise.race([work, entered.promise]);
        writer.disconnect();
        expect(
          await observer.render((client) => client.command("design_get_launch", { environmentId })),
        ).toMatchObject({ operations: [{ stage, actions: ["refresh"] }] });
        expect(
          await observer.command("design_get_launch", {
            environmentId: "other",
            requestId: input.requestId,
          }),
        ).toMatchObject({ operations: [] });
        observer.disconnect();
      } finally {
        release.resolve();
      }
      await work;
      observer.reload();
      const snapshot = await observer.command("design_get_launch", { environmentId });
      expect(snapshot).toMatchObject({
        operations: [{ state: "succeeded", stage: "completed", linkId: expect.any(String) }],
      });
      expect(await observer.command("design_launch", args)).toEqual((await read()).operations[0]);
      const queues = await h.storage.listPromptQueues(environmentId);
      expect(queues).toHaveLength(1);
      expect(queues[0]?.messages).toHaveLength(1);
    },
  );
}

/** Leave the launch stuck at `stage` with a dead owner, as a crash there would. */
async function crashAt(stage: string, args: Record<string, unknown>) {
  const ledger = h.storage.publicOperations;
  const update = ledger.updatePublicOperation.bind(ledger);
  const entered = deferred();
  let frozen = false;
  spyOn(ledger, "updatePublicOperation").mockImplementation((id, mutate) => {
    // The process is gone: its next ledger write never happens.
    if (frozen) return new Promise(() => undefined);
    return update(id, (row) => {
      const next = mutate(row);
      if (next?.stage !== stage) return next;
      frozen = true;
      entered.resolve();
      return { ...next, resolved: { ...next.resolved, ownerPid: fakePid(1) } };
    });
  });
  void call("design_launch", args).catch(() => undefined);
  await entered.promise;
}

test("a create that outlasts one wait is observed until it commits and then hands over", async () => {
  const execute = fixture.service.execute.bind(fixture.service);
  let waits = 0;
  spyOn(fixture.service, "execute").mockImplementation(async (...args) => {
    if (++waits === 1)
      return { ...(await fixture.service.status(args[0], args[1], args[2])), state: "executing" };
    return execute(...args);
  });
  const saved = await call("design_launch", input);
  expect(waits).toBeGreaterThanOrEqual(2);
  expect(saved).toMatchObject({ state: "succeeded", linkId: expect.any(String) });
  expect(saved.canvasId).toBeTruthy();
  const queues = await h.storage.listPromptQueues(environmentId);
  expect(queues).toHaveLength(1);
  expect(queues[0]?.messages).toHaveLength(1);
  expect(
    (await fixture.service.loadFor(saved.canvasId!, environmentId)).record.sessions,
  ).toHaveLength(1);
});

test("a create that ends without committing names no canvas", async () => {
  for (const state of ["expired", "canceled", "rejected"] as const) {
    const once = spyOn(fixture.service, "execute").mockImplementationOnce(
      async (...[, canvasId, token]) =>
        ({ token, canvasId, state, kind: "create_canvas" }) as unknown as DesignOperationStatus,
    );
    const saved = await call("design_launch", { ...input, requestId: crypto.randomUUID() });
    expect(saved).toMatchObject({ state: "failed", canvasId: null, actions: [] });
    once.mockRestore();
  }
  expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(0);
});

test("an unknown create stays observable and settles from the canvas record", async () => {
  const execute = fixture.service.execute.bind(fixture.service);
  // Not run at all: the canvas never commits, so the outcome stays unknown.
  const once = spyOn(fixture.service, "execute").mockImplementationOnce(
    async (environment, canvasId, token) => ({
      ...(await fixture.service.status(environment, canvasId, token)),
      state: "unknown",
    }),
  );
  const pending = await call("design_launch", input);
  expect(pending).toMatchObject({ state: "unknown", stage: "create-document", tabId: null });
  expect(pending.actions).toEqual(["refresh"]);
  once.mockRestore();
  // Committed, but its outcome was lost: a read settles it with the canvas kept.
  spyOn(fixture.service, "execute").mockImplementationOnce(async (...args) => ({
    ...(await execute(...args)),
    state: "unknown",
  }));
  const committed = await call("design_launch", { ...input, requestId: crypto.randomUUID() });
  expect(committed).toMatchObject({ state: "interrupted", stage: "create-document" });
  expect(committed.actions).toEqual(["open"]);
  expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(0);
});

test("a failed stage write after the hand-off still links, or leaves a repair", async () => {
  const ledger = h.storage.publicOperations;
  const update = ledger.updatePublicOperation.bind(ledger);
  const failLinkStage = () =>
    spyOn(ledger, "updatePublicOperation").mockImplementation((id, mutate) =>
      update(id, (row) => {
        const next = mutate(row);
        if (next?.stage === "link-session" && next.state === "running")
          throw new Error("ledger busy");
        return next;
      }),
    );
  const write = failLinkStage();
  const linked = await call("design_launch", input);
  expect(linked).toMatchObject({ state: "succeeded", linkId: expect.any(String) });
  expect(linked.tabId).toBeTruthy();
  write.mockRestore();

  failLinkStage();
  const link = spyOn(fixture.service, "linkSession").mockRejectedValueOnce(new Error("busy"));
  const args = { ...input, requestId: crypto.randomUUID() };
  const stranded = await call("design_launch", args);
  expect(stranded).toMatchObject({ state: "partial", stage: "link-session" });
  expect(stranded.actions).toEqual(["open", "retry-link"]);
  link.mockRestore();
  const observer = operator(h);
  const repaired = await observer.command("design_retry_link", {
    environmentId,
    requestId: stranded.requestId,
    operationId: stranded.operationId,
    installationId: input.installationId,
  });
  expect(repaired).toMatchObject({ state: "succeeded", linkId: expect.any(String) });
  const queues = await h.storage.listPromptQueues(environmentId);
  expect(queues).toHaveLength(2);
  expect(queues.every((queue) => queue.messages.length === 1)).toBe(true);
});

test("the reserved tab stays private while compensation can still delete the canvas", async () => {
  const ledger = h.storage.publicOperations;
  const update = ledger.updatePublicOperation.bind(ledger);
  const entered = deferred(),
    release = deferred();
  spyOn(ledger, "updatePublicOperation").mockImplementation(async (id, mutate) => {
    const row = await update(id, mutate);
    if (row?.stage === "prepare-agent" && row.state === "running") {
      entered.resolve();
      await release.promise;
    }
    return row;
  });
  const load = h.storage.loadConfig.bind(h.storage);
  let count = 0;
  spyOn(h.storage, "loadConfig").mockImplementation(async () => {
    if (++count === 2) throw new Error("config unavailable");
    return load();
  });
  const work = call("design_launch", { ...input, preset: "none" });
  try {
    await Promise.race([work, entered.promise]);
    const running = (await read()).operations[0]!;
    expect(running).toMatchObject({ stage: "prepare-agent", tabId: null });
    const row = await ledger.getPublicOperation(running.operationId);
    expect(row.status === "found" && row.record.resources.tabId).toBeFalsy();
  } finally {
    release.resolve();
  }
  expect(await work).toMatchObject({ stage: "rolled-back", canvasId: null, tabId: null });
  expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(0);
});

for (const preset of ["mobile", "desktop"]) {
  test("pre-dispatch failure rolls back an untouched " + preset + " canvas", async () => {
    const load = h.storage.loadConfig.bind(h.storage);
    let count = 0;
    spyOn(h.storage, "loadConfig").mockImplementation(async () => {
      if (++count === 2) throw new Error("config unavailable");
      return load();
    });
    const saved = await call("design_launch", { ...input, preset });
    expect(saved).toMatchObject({ state: "failed", stage: "rolled-back", canvasId: null });
    expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(0);
  });
}

test("a restart during linking offers a link repair that never resends the brief", async () => {
  spyOn(fixture.service, "linkSession").mockRejectedValue(new Error("busy"));
  await crashAt("link-session", input);
  h = await h.restart();
  h.context.design = await fixture.restart();
  const interrupted = (await read()).operations[0]!;
  expect(interrupted).toMatchObject({ state: "interrupted", stage: "link-session" });
  expect(interrupted.tabId).toBeTruthy();
  expect(interrupted.actions).toEqual(["open", "retry-link"]);
  const repaired = await call("design_retry_link", {
    requestId: interrupted.requestId,
    operationId: interrupted.operationId,
    installationId: (await read()).installationId,
  });
  expect(repaired).toMatchObject({ state: "succeeded", linkId: expect.any(String) });
  const queues = await h.storage.listPromptQueues(environmentId);
  expect(queues).toHaveLength(1);
  expect(queues[0]?.messages).toHaveLength(1);
});

for (const brief of ["Private brief", ""]) {
  test("a restart before the hand-off keeps the canvas: brief " + Boolean(brief), async () => {
    await crashAt("prepare-agent", {
      ...input,
      brief,
      attachments: brief ? input.attachments : [],
    });
    h = await h.restart();
    h.context.design = await fixture.restart();
    const interrupted = (await read()).operations[0]!;
    expect(interrupted.state).toBe("interrupted");
    expect(interrupted.canvasId).toBeTruthy();
    // With a brief nothing was sent and there is no conversation to link; a
    // context-only launch has one to link.
    expect(interrupted.actions).toEqual(brief ? ["open"] : ["open", "retry-link"]);
    expect(Boolean(interrupted.tabId)).toBe(!brief);
    expect(await h.storage.listPromptQueues(environmentId)).toHaveLength(0);
  });
}

test("the opening brief dispatches once the inactive environment is ready, with no tab mounted", async () => {
  await h.storage.updateEnvironment(environmentId, { status: "stopped" });
  const saved = await call("design_launch", input);
  expect(saved.state).toBe("succeeded");
  const identity = {
    environmentId,
    agent: "claude" as const,
    logicalSessionKey: nativeTabLogicalSessionKey(environmentId, saved.tabId!),
  };
  const session = await h.storage.getOrCreateNativeAgentSession(
    {
      ...identity,
      key: nativeAgentSessionStorageKey(environmentId, "claude", identity.logicalSessionKey),
    },
    async () => "provider-1",
  );
  const dispatchPrompt = spyOn(
    { dispatch: async (_input: DispatchNativeAgentPromptInput) => session },
    "dispatch",
  );
  const dispatcher = new NativeAgentPromptQueueDispatcher({
    storage: h.storage,
    isStopped: () => false,
    trackScan: (task) => task,
    refreshProjection: async () => null,
    queueSessionObservedBusy: () => false,
    assertEnvironmentLive: async (id) => {
      const environment = await h.storage.getEnvironment(id);
      if (environment?.status !== "running") throw new Error("Environment is not running");
      return environment;
    },
    ensureSession: async () => session,
    provider: async () => ({ status: async () => "idle" }) as unknown as NativeAgentRuntimeProvider,
    dispatchPrompt,
    dispatchQueuedAsyncQuestionAnswer: async () => {
      throw new Error("unexpected steer");
    },
    recordObservedTurnOutcome: async () => undefined,
    settleAmbiguousDispatch: async () => "confirmed",
    settleAmbiguousSteer: async () => "dispatched",
    wakeWaitingSteers: () => undefined,
  });
  await dispatcher.drainPromptQueueForSession(identity);
  expect(dispatchPrompt).not.toHaveBeenCalled();
  await h.storage.updateEnvironment(environmentId, { status: "running" });
  await dispatcher.drainPromptQueueForSession(identity);
  await Promise.all(dispatcher.pendingDrains());
  expect(dispatchPrompt).toHaveBeenCalledTimes(1);
  const sent = dispatchPrompt.mock.calls[0]![0];
  expect(sent.requestId).toBe(tabInitialPromptRequestId(environmentId, saved.tabId!));
  expect(sent.prompt).toContain("Private brief");
  await dispatcher.drainPromptQueueForSession(identity);
  expect(dispatchPrompt).toHaveBeenCalledTimes(1);
});

test("launch history pages to its end and stops at an unknown cursor", async () => {
  const launched: string[] = [];
  for (let index = 0; index < 21; index++) {
    const saved = await call("design_launch", {
      ...input,
      requestId: crypto.randomUUID(),
      preset: "none",
      agent: null,
      brief: "",
      attachments: [],
    });
    launched.push(saved.operationId);
  }
  type Page = { operations: DesignLaunchProgress[]; more: boolean };
  const first = await call<Page>("design_get_launch");
  expect(first.operations).toHaveLength(20);
  expect(first.more).toBe(true);
  const second = await call<Page>("design_get_launch", {
    before: first.operations.at(-1)!.operationId,
  });
  expect(second.operations).toHaveLength(1);
  expect(second.more).toBe(false);
  expect(new Set([...first.operations, ...second.operations].map((op) => op.operationId))).toEqual(
    new Set(launched),
  );
  const unknown = await call<Page>("design_get_launch", {
    before: launched[0]!.replace(/.$/, (c) => (c === "0" ? "1" : "0")),
  });
  expect(unknown).toMatchObject({ operations: [], more: false });
});
