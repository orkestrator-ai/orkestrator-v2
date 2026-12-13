import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createPublicApiHarness, type PublicApiHarness } from "../public-api/test-support.js";
import { createProject } from "../storage/service.js";
import { createDesignHarness, deferred, type DesignHarness } from "./test-support.js";
import type { DesignLaunchProgress } from "@orkestrator/protocol/contract/domains/design";
import { operator, reconcileOffline } from "../public-api/ownership-test-support.js";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";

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
