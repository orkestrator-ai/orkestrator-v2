import { afterEach, expect, test } from "bun:test";
import { AGENT_MAIL_MAX_BODY_BYTES } from "@orkestrator/protocol/agent-mail";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { MailWorld } from "../agent-mail-world-test-support.js";
import { NodeActionRequests, type NodeActionRequest } from "./node-action-requests.js";
import { NodeCoordination } from "./node-coordination.js";
import { NodeOutcomeUnknownError } from "./node-link.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const local = (environmentId: string) => ({ nodeId: "self", environmentId });
const remote = (environmentId: string) => ({ nodeId: "leaf", environmentId });

async function setup() {
  const world = await MailWorld.create();
  cleanup.push(() => world.close());
  const main = await world.main();
  const project = await world.storage.updateProject(world.projectId, {
    gitUrl: "https://example.invalid/team/site.git",
  });
  const writes: string[] = [];
  const state = {
    offline: false,
    leaf: false,
    changed: false,
    /** Changes after the review: new changes, a new PR, a start, an unreadable worktree. */
    dirty: new Set<string>(),
    pr: new Set<string>(),
    started: new Set<string>(),
    unreadable: new Set<string>(),
    renamed: new Set<string>(),
    /** Environments that are no longer there. */
    gone: new Set<string>(),
    /** A delete that waits until the test releases it. */
    hold: null as Promise<void> | null,
  };
  const command = (node: string, name: string, args: Record<string, unknown> = {}) => {
    const id = String(args.environmentId);
    if (name === "get_backend_profile") return { displayName: "Desk" };
    if (name === "get_environment") {
      if (state.gone.has(id)) return null;
      return {
        id,
        name:
          id === "multiline"
            ? "worker\n#9: deleted\u2028#10: deleted"
            : (state.renamed.has(id) ? "renamed-" : "worker-") + id,
        projectId: id === "foreign" ? "other" : node === "self" ? project.id : "copy",
        projectHome: id === "home" || (state.changed && id === "changed"),
        status: node === "self" || state.started.has(id) ? "running" : "stopped",
        prState: node === "leaf" || state.pr.has(id) ? "open" : "merged",
      };
    }
    if (name === "get_environment_uncommitted_paths") {
      if (id === "no-git" || state.unreadable.has(id)) throw new Error("offline");
      return { paths: node === "leaf" || state.dirty.has(id) ? ["private-file"] : [] };
    }
    if (name === "delete_environment") {
      writes.push(node + "/" + id);
      if (id === "held" && state.hold) return state.hold;
      if (id === "busy") throw new Error("Merge in progress");
      if (id.startsWith("long")) throw new Error("界".repeat(200));
      return;
    }
    throw new Error(name);
  };
  const instance = new NodeCoordination({
    storage: world.storage,
    emit: () => {},
    nodes: {
      selfIdentity: async () => "self",
      isLeaf: () => state.leaf,
      subscribe: () => () => {},
      listNodes: async () => ({ nodes: [] }),
    } as never,
    portal: {
      readModel: { onNodeEvent: () => () => {} },
      summaries: async () => ({
        nodes: [
          {
            nodeId: "leaf",
            available: !state.offline,
            view: { displayName: "Build box" },
            projects: [
              {
                ref: { projectId: "copy" },
                name: "Site",
                repositoryHint: repositoryHint(project.gitUrl),
              },
            ],
            environments: [
              { ref: { environmentId: "one" }, projectId: "copy", name: "worker-one" },
            ],
          },
        ],
      }),
      invokeOnNode: async ({
        command: name,
        args,
        nodeId,
      }: {
        command: string;
        args: Record<string, unknown>;
        nodeId: string;
      }) => {
        if (state.leaf || state.offline) throw new Error("Unexpected route");
        const result = await command(nodeId, name, args);
        if (name === "delete_environment" && args.environmentId === "thrown")
          throw new NodeOutcomeUnknownError("Link dropped after the write was sent.");
        if (name === "delete_environment" && args.environmentId === "lost")
          return { outcome: "unknown" };
        return { outcome: "ok", result };
      },
    } as never,
    invoke: async (name, args) => command("self", name, args) as never,
  });
  cleanup.unshift(async () => instance.collector.dispose());
  const requestedBy = {
    projectId: project.id,
    coordinatorEnvironmentId: main.environmentId,
    coordinatorTabId: main.tabId,
  };
  const create = (...targets: unknown[]) =>
    instance.createActionRequest({ kind: "delete-environments", targets, requestedBy });
  const keyed = (requestId: string | undefined, ...targets: unknown[]) =>
    instance.createActionRequest({
      kind: "delete-environments",
      ...(requestId ? { requestId } : {}),
      targets,
      requestedBy,
      reason: "Clean up",
    });
  const mail = async () => {
    const { messages } = await world.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    expect(messages).toHaveLength(1);
    return (
      await world.storage.getAgentMailMessage(main.environmentId, main.tabId, messages[0]!.id)
    ).body;
  };
  return {
    create,
    keyed,
    instance,
    requestedBy,
    actions: instance.actions,
    state,
    writes,
    mail,
    world,
  };
}

test("one owner-built review, one decision and one mail for local and remote namesakes", async () => {
  const { create, actions, writes, mail } = await setup();
  const request = await create(
    { ...local("one"), nodeName: "forged" },
    remote("one"),
    local("no-git"),
  );
  expect(await actions.list({ pendingOnly: true })).toHaveLength(1);
  expect(request.targets).toMatchObject([
    {
      nodeName: "Desk",
      environmentName: "worker-one",
      deletion: { running: true, uncommitted: false, openPr: false },
    },
    {
      nodeName: "Build box",
      projectName: "Site",
      environmentName: "worker-one",
      deletion: { running: false, uncommitted: true, openPr: true },
    },
    { deletion: { uncommitted: null } },
  ]);
  expect(JSON.stringify(request)).not.toContain("private-file");
  expect(writes).toEqual([]);
  expect(await actions.resolve(request.requestId, "approve")).toMatchObject({
    state: "executed",
    result: { code: "deleted" },
  });
  expect(writes.sort()).toEqual(["leaf/one", "self/no-git", "self/one"]);
  await expect(actions.resolve(request.requestId, "approve")).rejects.toThrow("already executed");
  const body = await mail();
  expect(body).toContain("(leaf/one): deleted");
  expect(body).toContain("(self/one): deleted");
});

test("a decline deletes nothing, and an unattended grant cannot authorize a batch", async () => {
  const { create, actions, writes, mail } = await setup();
  const request = await create(local("one"), remote("one"));
  await expect(
    actions.runUnattended({ ...request, requestId: "other", authorizedBy: "self-timer" }, null),
  ).rejects.toThrow("explicit user approval");
  await actions.resolve(request.requestId, "reject");
  await expect(actions.resolve(request.requestId, "approve")).rejects.toThrow("already rejected");
  expect(writes).toEqual([]);
  expect(await mail()).toContain("user rejected");
});

test("failures, protected targets and an ambiguous write do not stop later deletions or retry", async () => {
  const { create, actions, writes, mail, state } = await setup();
  const request = await create(
    local("busy"),
    remote("lost"),
    local("home"),
    remote("foreign"),
    remote("changed"),
    remote("ok"),
    local("ok"),
  );
  state.changed = true;
  const result = await actions.resolve(request.requestId, "approve");
  expect(result.state).toBe("outcome-unknown");
  expect(result.result?.deletions?.map((d) => d.status)).toEqual([
    "failed",
    "outcome-unknown",
    "failed",
    "failed",
    "failed",
    "deleted",
    "deleted",
  ]);
  expect(writes.sort()).toEqual(["leaf/lost", "leaf/ok", "self/busy", "self/ok"]);
  const body = await mail();
  expect(body).toContain("Merge in progress");
  expect(body).toContain("Check before retrying");
  expect(body).toContain("Not a worker");
  expect(body).toContain("(self/ok): deleted");
});

for (const scenario of ["disconnect", "handover", "reconnect"]) {
  test(`${scenario} cannot authorize an unverified remote or prevent a local deletion`, async () => {
    const { create, actions, writes, mail, state } = await setup();
    state.offline = scenario === "reconnect";
    const request = await create(remote("one"), local("ok"));
    state.offline = scenario === "disconnect";
    state.leaf = scenario === "handover";
    expect((await actions.list({ pendingOnly: true }))[0]).not.toHaveProperty(
      "approvalUnavailable",
    );
    expect(await actions.resolve(request.requestId, "approve")).toMatchObject({ state: "failed" });
    expect(writes).toEqual(["self/ok"]);
    expect(await mail()).toContain("(leaf/one): failed — Machine unavailable.");
  });
}

test("invalid batches never create a request and the maximum batch still fits one mail", async () => {
  const { create, actions, mail } = await setup();
  const targets = Array.from({ length: 64 }, (_, i) => local("long" + i + "界".repeat(180)));
  for (const input of [
    [],
    [local("a")],
    [local("a"), local("a")],
    [local("a"), {}],
    [...targets, local("extra")],
  ])
    await expect(create(...input)).rejects.toThrow();
  expect(await actions.list()).toEqual([]);
  const request = await create(...targets);
  await actions.resolve(request.requestId, "approve");
  const body = await mail();
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(AGENT_MAIL_MAX_BODY_BYTES);
  expect(body).toContain("#64: failed");
});

test("a warning that appeared after the review stops only that deletion", async () => {
  const { create, actions, writes, mail, state } = await setup();
  const request = await create(
    local("dirty"),
    local("pr"),
    remote("started"),
    local("unreadable"),
    local("ok"),
  );
  expect(request.targets.map((t) => t.deletion?.uncommitted)).toEqual([
    false,
    false,
    true,
    false,
    false,
  ]);
  state.dirty.add("dirty");
  state.pr.add("pr");
  state.started.add("started");
  state.unreadable.add("unreadable");
  const result = await actions.resolve(request.requestId, "approve");
  expect(result.state).toBe("failed");
  expect(result.result?.deletions?.map((d) => d.status)).toEqual([
    "failed",
    "failed",
    "failed",
    "failed",
    "deleted",
  ]);
  expect(writes).toEqual(["self/ok"]);
  const body = await mail();
  expect(body).toContain("uncommitted changes the review did not show");
  expect(body).toContain("open pull request the review did not show");
  expect(body).toContain("started running after the review");
  expect(body).toContain("Could not recheck its uncommitted changes");
});

test("a thrown lost reply is reported as unknown and never retried", async () => {
  const { create, actions, writes, mail } = await setup();
  const request = await create(remote("thrown"), local("ok"));
  const result = await actions.resolve(request.requestId, "approve");
  expect(result.state).toBe("outcome-unknown");
  expect(result.result?.deletions?.map((d) => d.status)).toEqual(["outcome-unknown", "deleted"]);
  expect(writes.sort()).toEqual(["leaf/thrown", "self/ok"]);
  expect(await mail()).toContain("(leaf/thrown): outcome-unknown — Lost the reply");
});

test("line breaks in an ID are refused and in a name cannot add mail rows", async () => {
  const { create, actions, mail } = await setup();
  for (const id of ["evil\n#2: deleted", "evil\u2028#2: deleted", "evil\r"])
    await expect(create(local(id), local("ok"))).rejects.toThrow("needs a nodeId");
  expect(await actions.list()).toEqual([]);
  const request = await create(local("multiline"), local("ok"));
  await actions.resolve(request.requestId, "approve");
  const rows = (await mail()).split(/\n|\u2028|\u2029/);
  expect(rows.filter((line) => /^#\d+/.test(line))).toHaveLength(2);
  expect(rows.some((line) => line.startsWith("#9"))).toBe(false);
});

test("a retried batch returns its first request, never a second approval", async () => {
  const { keyed, actions, state } = await setup();
  const [a, b] = await Promise.all([
    keyed("key-1", local("one"), remote("one")),
    keyed("key-1", local("one"), remote("one")),
  ]);
  expect(b.requestId).toBe(a.requestId);
  // A warning that changed since does not turn a retry into a new request.
  state.dirty.add("one");
  expect((await keyed("key-1", local("one"), remote("one"))).requestId).toBe("key-1");
  // Without a key, an identical pending batch is the same request.
  const unkeyed = await keyed(undefined, local("two"), remote("two"));
  expect((await keyed(undefined, local("two"), remote("two"))).requestId).toBe(unkeyed.requestId);
  await expect(keyed("key-1", local("one"), remote("two"))).rejects.toThrow("different payload");
  expect(await actions.list({ pendingOnly: true })).toHaveLength(2);
  await actions.resolve("key-1", "reject");
  expect(await keyed("key-1", local("one"), remote("one"))).toMatchObject({
    requestId: "key-1",
    state: "rejected",
  });
  expect(await actions.list({ pendingOnly: true })).toHaveLength(1);
});

test("a restart settles an interrupted batch once, from its saved progress", async () => {
  const { create, actions, writes, state, world } = await setup();
  let release = () => {};
  state.hold = new Promise<void>((resolve) => (release = resolve));
  const request = await create(local("ok"), local("held"), ...["q1", "q2", "q3", "q4"].map(local));
  const approving = actions.resolve(request.requestId, "approve");
  const progress = async () => {
    const stored = (await world.storage.nodes.loadNodeActionRequests()) as NodeActionRequest[];
    return stored.find((r) => r.requestId === request.requestId)?.result?.deletions ?? [];
  };
  // Wait until the held write is saved as in flight and the first target settled.
  for (let i = 0; i < 200; i += 1) {
    const saved = await progress();
    if (saved[0]?.status === "deleted" && saved[1]?.status === "outcome-unknown") break;
    await Bun.sleep(5);
  }
  const snapshot = (await world.storage.nodes.loadNodeActionRequests()) as NodeActionRequest[];
  const saved = snapshot.find((r) => r.requestId === request.requestId)!;
  expect(saved.state).toBe("approved");
  expect(saved.result?.deletions?.slice(0, 2).map((d) => d.status)).toEqual([
    "deleted",
    "outcome-unknown",
  ]);
  // The batch is still running here; simulate the restart from this snapshot.
  let store: unknown = structuredClone(snapshot);
  const notified: NodeActionRequest[] = [];
  const restart = () =>
    new NodeActionRequests({
      load: async () => structuredClone(store),
      save: async (requests) => {
        store = structuredClone(requests);
      },
      emit: () => {},
      executors: {},
      notify: async (r) => {
        notified.push(r);
      },
    });
  const writesBefore = writes.length;
  const recovered = (await restart().get(request.requestId))!;
  expect(recovered.state).toBe("outcome-unknown");
  expect(recovered.result?.code).toBe("interrupted");
  // Saved outcomes are kept; a target never reached is not attempted, never failed.
  expect(recovered.result?.deletions?.map((d) => d.status)).toEqual(
    saved.result!.deletions!.map((d) => d.status),
  );
  expect(recovered.result?.deletions?.[0]?.status).toBe("deleted");
  expect(recovered.result?.deletions?.[1]?.status).toBe("outcome-unknown");
  expect(notified).toHaveLength(1);
  // A second start finds the settled record and sends nothing.
  await restart().list();
  expect(notified).toHaveLength(1);
  expect(writes.length).toBe(writesBefore);
  release();
  await approving;
});

const single = (h: Awaited<ReturnType<typeof setup>>, target: object, requestId?: string) =>
  h.instance.createActionRequest({
    kind: "delete-environment",
    ...(requestId ? { requestId } : {}),
    targets: [{ nodeName: "this node", environmentName: "asked", ...target }],
    requestedBy: h.requestedBy,
  });

test("a single request carries the project, machine and warnings a batch shows", async () => {
  const h = await setup();
  expect((await single(h, local("one"))).targets).toMatchObject([
    {
      nodeName: "Desk",
      environmentName: "worker-one",
      projectName: expect.any(String),
      deletion: { running: true, uncommitted: false, openPr: false },
    },
  ]);
  expect((await single(h, remote("one"))).targets).toMatchObject([
    {
      nodeName: "Build box",
      projectName: "Site",
      deletion: { running: false, uncommitted: true, openPr: true },
    },
  ]);
  // One the owner cannot read keeps its names, and its status stays unknown.
  h.state.offline = true;
  const [unread] = (await single(h, remote("one"))).targets;
  expect(unread).toMatchObject({
    nodeName: "this node",
    projectName: "Site",
    environmentName: "asked",
  });
  expect(unread).not.toHaveProperty("deletion");
  expect(h.writes).toEqual([]);
});

test("a retried single request is the first one, although its warnings changed", async () => {
  const h = await setup();
  await single(h, local("one"), "key");
  h.state.dirty.add("one");
  expect((await single(h, local("one"), "key")).targets[0]?.deletion?.uncommitted).toBe(false);
  expect(await h.actions.list({ pendingOnly: true })).toHaveLength(1);
});

test("a single deletion is refused for a warning the review did not show", async () => {
  const h = await setup();
  const dirty = await single(h, local("dirty"));
  const clean = await single(h, local("clean"));
  h.state.dirty.add("dirty");
  expect(await h.actions.resolve(dirty.requestId, "approve")).toMatchObject({
    state: "failed",
    result: { message: expect.stringContaining("uncommitted changes the review did not show") },
  });
  expect(await h.actions.resolve(clean.requestId, "approve")).toMatchObject({ state: "executed" });
  expect(h.writes).toEqual(["self/clean"]);
});

test("a single deletion is refused once its environment was renamed", async () => {
  const h = await setup();
  const requests = [await single(h, local("one")), await single(h, remote("one"))];
  h.state.renamed.add("one");
  for (const { requestId } of requests)
    expect(await h.actions.resolve(requestId, "approve")).toMatchObject({
      state: "failed",
      result: { message: expect.stringContaining("changed since the request") },
    });
  expect(h.writes).toEqual([]);
});

test("two requests for one environment delete it once, and both are settled", async () => {
  const h = await setup();
  const first = await single(h, local("shared"));
  const second = await single(h, local("shared"));
  const batch = await h.create(local("shared"), local("other"));
  expect(await h.actions.resolve(first.requestId, "approve")).toMatchObject({ state: "executed" });
  h.state.gone.add("shared");
  expect(await h.actions.resolve(second.requestId, "approve")).toMatchObject({
    state: "stale",
    result: { message: "“worker-shared” on Desk had already been deleted." },
  });
  const settled = await h.actions.resolve(batch.requestId, "approve");
  expect(settled.result?.deletions).toMatchObject([
    { status: "failed", reason: "It no longer exists." },
    { status: "deleted" },
  ]);
  expect(h.writes).toEqual(["self/shared", "self/other"]);
});

test("each deletion marks the asking coordinator's watch, unless it failed", async () => {
  const h = await setup();
  const { coordinators } = h.world.storage;
  const main = await h.world.main();
  const watch = (environmentId: string, nodeId?: string) =>
    coordinators.saveCoordinatorWorkflowAssociation({
      id: `watch-${nodeId ?? "self"}-${environmentId}`,
      projectId: h.world.projectId,
      coordinatorId: h.world.coordinatorId,
      conversationId: main.conversationId!,
      kind: "environment",
      resourceId: environmentId,
      ...(nodeId ? { nodeId } : {}),
      requestId: `launch-${nodeId ?? "self"}-${environmentId}`,
      createdAt: new Date().toISOString(),
    });
  await watch("batch");
  await watch("batch", "leaf");
  await watch("busy");
  await watch("lost", "leaf");
  await watch("single");
  await watch("lone", "leaf");
  await watch("untouched");
  const batch = await h.create(local("batch"), remote("batch"), local("busy"), remote("lost"));
  await h.actions.resolve(batch.requestId, "approve");
  for (const target of [local("single"), remote("lone")]) {
    const { requestId } = await single(h, target);
    await h.actions.resolve(requestId, "approve");
  }
  const marked = (await coordinators.listAllCoordinatorWorkflowAssociations())
    .filter((item) => item.workerOutcome?.deletionRequestedAt)
    .map((item) => item.id)
    .sort();
  // "lost" may have been deleted; "busy" was not.
  expect(marked).toEqual([
    "watch-leaf-batch",
    "watch-leaf-lone",
    "watch-leaf-lost",
    "watch-self-batch",
    "watch-self-single",
  ]);
});
