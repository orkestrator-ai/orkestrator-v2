import { afterEach, expect, test } from "bun:test";
import { AGENT_MAIL_MAX_BODY_BYTES } from "@orkestrator/protocol/agent-mail";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { MailWorld } from "../agent-mail-world-test-support.js";
import { NodeCoordination } from "./node-coordination.js";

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
  const state = { offline: false, leaf: false, changed: false };
  const command = (node: string, name: string, args: Record<string, unknown> = {}) => {
    const id = String(args.environmentId);
    if (name === "get_backend_profile") return { displayName: "Desk" };
    if (name === "get_environment")
      return {
        id,
        name: "worker-" + id,
        projectId: id === "foreign" ? "other" : node === "self" ? project.id : "copy",
        projectHome: id === "home" || (state.changed && id === "changed"),
        status: node === "self" ? "running" : "stopped",
        prState: node === "leaf" ? "open" : "merged",
      };
    if (name === "get_environment_uncommitted_paths") {
      if (id === "no-git") throw new Error("offline");
      return { paths: node === "leaf" ? ["private-file"] : [] };
    }
    if (name === "delete_environment") {
      writes.push(node + "/" + id);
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
        const result = command(nodeId, name, args);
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
  const mail = async () => {
    const { messages } = await world.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    expect(messages).toHaveLength(1);
    return (
      await world.storage.getAgentMailMessage(main.environmentId, main.tabId, messages[0]!.id)
    ).body;
  };
  return { create, actions: instance.actions, state, writes, mail };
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
