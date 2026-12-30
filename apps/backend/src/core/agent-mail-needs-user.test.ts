/**
 * Mail a worker marks for the user. The mark says who should see it now; it
 * changes nothing about when or how often the coordinator gets it.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { AgentMailError, type AgentMailMessage } from "@orkestrator/protocol/agent-mail";
import { MailWorld, type MailActor } from "./agent-mail-world-test-support.js";
import { AgentToolsServer } from "./agent-tools.js";
import { WorkerTabCloseAdmission } from "./worker-tab-close-admission.js";
import { NodeCoordination } from "./nodes/node-coordination.js";
import type { OutboxItem } from "./nodes/node-mail.js";

const LINK = "Approve it: https://example.invalid/approve/1";
const worlds: MailWorld[] = [];
const servers: AgentToolsServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const world of worlds.splice(0)) await world.close();
});

async function create(): Promise<MailWorld> {
  const world = await MailWorld.create();
  worlds.push(world);
  return world;
}

async function agentTools(world: MailWorld, actor: MailActor) {
  const server = new AgentToolsServer(world.storage, "127.0.0.1");
  servers.push(server);
  await server.start();
  const { url, token } = server.connection(
    actor.environmentId,
    world.projectId,
    "host",
    actor.tabId,
  );
  return async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const text = await response.text();
    const line = text.split("\n").find((entry) => entry.startsWith("data: "));
    const { result } = JSON.parse(line ? line.slice("data: ".length) : text) as {
      result: { isError?: boolean; structuredContent?: Record<string, unknown> };
    };
    expect(result.isError ?? false).toBe(false);
    return result.structuredContent as { message: AgentMailMessage; deliveryHint: string };
  };
}

async function inbox(world: MailWorld, actor: MailActor) {
  return (await world.storage.getAgentMailMailbox(actor.environmentId, actor.tabId)).messages;
}

async function attention(world: MailWorld, actor: MailActor) {
  const summary = await world.storage.getAgentMailSummary();
  return summary.mailboxes.find(
    (entry) => entry.environmentId === actor.environmentId && entry.tabId === actor.tabId,
  )?.attentionCount;
}

describe("a worker's message marked for the user", () => {
  test("is there for the user at once, and stays the coordinator's held mail until the turn ends", async () => {
    const world = await create();
    const worker = await world.addEnvironment("worker", { launched: true });
    const main = await world.main();
    const call = await agentTools(world, worker);

    const sent = await call("send_message", {
      requestId: "link",
      toEnvironmentId: "coordinator",
      body: LINK,
      needsUser: true,
    });
    expect(sent.deliveryHint).toContain("the user sees it now");
    await world.deliver();

    expect(await inbox(world, main)).toMatchObject([
      { needsUser: true, placement: "inject-held", placementReason: "delegation-running" },
    ]);
    expect(await attention(world, main)).toBe(1);
    // Neither a wake for the coordinator nor the worker's final report.
    expect(world.wakes(main)).toBe(0);
    expect(await world.storage.coordinators.listOpenCoordinatorDelegations()).toHaveLength(1);

    // An ordinary message beside it is held as before, and both make one wake.
    await call("send_message", {
      requestId: "progress",
      toEnvironmentId: "coordinator",
      body: "still working",
    });
    await world.finishTurn(worker);
    expect(world.received(main)).toEqual([LINK, "still working"]);
    expect(world.wakes(main)).toBe(1);
    await world.finishTurn(main);
    expect(world.wakes(main)).toBe(1);

    // Delivery to the coordinator is not the user looking at it.
    expect(await attention(world, main)).toBe(1);
    await world.storage.markAgentMailSeen(main.environmentId, main.tabId, sent.message.id);
    expect(await attention(world, main)).toBe(0);
  });

  test("does not interrupt the coordinator's running turn", async () => {
    const world = await create();
    const peer = await world.addEnvironment("peer");
    const main = await world.main();
    world.startTurn(main);
    const call = await agentTools(world, peer);
    await call("send_message", {
      requestId: "link",
      toEnvironmentId: "coordinator",
      body: LINK,
      needsUser: true,
    });
    await world.deliver();
    expect(await attention(world, main)).toBe(1);
    expect(world.steered(main)).toEqual([]);
    expect(world.wakes(main)).toBe(0);
  });

  test("a reply can carry the mark too", async () => {
    const world = await create();
    const worker = await world.addEnvironment("worker");
    const main = await world.main();
    const asked = await world.delegate(main, worker, "publish it");
    const call = await agentTools(world, worker);
    const replied = await call("reply_message", {
      requestId: "answer",
      messageId: asked.id,
      body: LINK,
      needsUser: true,
    });
    expect(replied.deliveryHint).toContain("the user sees it now");
    expect(await inbox(world, main)).toMatchObject([
      { needsUser: true, replyToMessageId: asked.id },
    ]);
  });

  test("is refused as other content when a retry changes the mark", async () => {
    const world = await create();
    const worker = await world.addEnvironment("worker");
    const sender = {
      kind: "tab" as const,
      projectId: world.projectId,
      environmentId: worker.environmentId,
      tabId: worker.tabId,
    };
    const input = { requestId: "r", toEnvironmentId: "coordinator", toTabId: "", body: LINK };
    const first = await world.storage.sendAgentMail(sender, { ...input, needsUser: true });
    expect((await world.storage.sendAgentMail(sender, { ...input, needsUser: true })).id).toBe(
      first.id,
    );
    await expect(world.storage.sendAgentMail(sender, input)).rejects.toThrow("different content");
  });

  test("has no effect on mail that is not for a coordinator, and the sender is told", async () => {
    const world = await create();
    const peer = await world.addEnvironment("peer");
    const other = await world.addEnvironment("other");
    const call = await agentTools(world, peer);
    const sent = await call("send_message", {
      requestId: "link",
      toEnvironmentId: other.environmentId,
      toTabId: other.tabId,
      body: LINK,
      needsUser: true,
    });
    expect(sent.deliveryHint).toContain("needsUser had no effect");
    expect((await inbox(world, other))[0]).not.toHaveProperty("needsUser");

    const reply = await agentTools(world, other);
    const replied = await reply("reply_message", {
      requestId: "answer",
      messageId: sent.message.id,
      body: LINK,
      needsUser: true,
    });
    expect(replied.deliveryHint).toContain("needsUser had no effect");
    const stored = (await inbox(world, peer)).find((item) => item.id === replied.message.id);
    expect(stored).toBeDefined();
    expect(stored).not.toHaveProperty("needsUser");
  });

  test("a coordinator that takes no mail shows the user nothing, and the sender is told", async () => {
    const world = await create();
    const worker = await world.addEnvironment("worker");
    const main = await world.main();
    const asked = await world.delegate(main, worker, "publish it");
    await world.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, {
      mutedInbound: true,
    });
    const call = await agentTools(world, worker);
    const marked = { body: LINK, needsUser: true };
    for (const answer of [
      await call("send_message", {
        requestId: "link",
        toEnvironmentId: "coordinator",
        ...marked,
      }),
      await call("reply_message", { requestId: "answer", messageId: asked.id, ...marked }),
    ]) {
      expect(answer.message.placement).toBe("bounced");
      expect(answer.deliveryHint).toContain("the user was not shown it");
      expect(answer.deliveryHint).not.toContain("sees it now");
    }
    expect(await inbox(world, main)).toEqual([]);
  });

  test("keeps the mark while the mail store has no room for it", async () => {
    const world = await create();
    const worker = await world.addEnvironment("worker", { launched: true });
    const main = await world.main();
    const call = await agentTools(world, worker);
    const full = spyOn(world.storage, "sendAgentMail").mockRejectedValueOnce(
      new AgentMailError("store-full", "No room"),
    );
    try {
      await call("send_message", {
        requestId: "link",
        toEnvironmentId: "coordinator",
        body: LINK,
        needsUser: true,
      });
    } finally {
      full.mockRestore();
    }
    await world.finishTurn(worker);
    expect(await inbox(world, main)).toMatchObject([{ needsUser: true, requestId: "link" }]);
  });
});

describe("a worker on another node", () => {
  /** This world as the command node, collecting `items` from a leaf. */
  function commandNode(world: MailWorld, items: Array<Partial<OutboxItem>>) {
    let pending = items;
    return new NodeCoordination({
      storage: world.storage,
      nodes: {
        listControllers: () => [],
        mostRecentControllerId: () => undefined,
        selfIdentity: async () => "bk_cmd",
        link: () => ({
          connected: true,
          invoke: async <T>(command: string): Promise<T> => {
            if (command !== "collect_node_outbox") return {} as T;
            const batch = pending;
            pending = [];
            return { items: batch, more: false } as T;
          },
        }),
        getNode: async () => ({ displayName: "Leaf" }),
        subscribe: () => () => undefined,
        listNodes: async () => ({ nodes: [] }),
      } as never,
      portal: { readModel: { onNodeEvent: () => () => undefined } } as never,
      invoke: async () => undefined as never,
      emit: () => undefined,
    });
  }
  const item = (main: MailActor, overrides: Partial<OutboxItem> = {}): Partial<OutboxItem> => ({
    seq: 1,
    requestId: "link",
    createdAt: "",
    fromEnvironmentId: "leaf-env",
    fromTabId: "startup-agent",
    toCoordinator: { environmentId: main.environmentId, tabId: main.tabId },
    body: LINK,
    bytes: LINK.length,
    ...overrides,
  });

  test("its mark arrives with the message, which stays held while its request is open", async () => {
    const world = await create();
    const main = await world.main();
    const association = await world.storage.coordinators.saveCoordinatorWorkflowAssociation({
      id: "remote-launch",
      projectId: world.projectId,
      coordinatorId: world.coordinatorId,
      conversationId: main.conversationId!,
      kind: "environment",
      resourceId: "leaf-env",
      nodeId: "bk_leaf",
      requestId: "launch-remote",
      createdAt: new Date().toISOString(),
    });
    await world.storage.coordinators.openCoordinatorDelegation(
      new WorkerTabCloseAdmission(),
      association.id,
      "startup-agent",
    );
    const instance = commandNode(world, [item(main, { needsUser: true })]);
    await instance.collector.collect("bk_leaf" as never);
    instance.collector.dispose();
    expect(await inbox(world, main)).toMatchObject([
      { needsUser: true, placement: "inject-held", from: { kind: "node", nodeId: "bk_leaf" } },
    ]);
    expect(await attention(world, main)).toBe(1);
  });

  test("a leaf that predates the mark, or its coordinator, sends ordinary mail", async () => {
    const world = await create();
    const main = await world.main();
    world.startTurn(main);
    const instance = commandNode(world, [
      item(main),
      item(main, { seq: 2, requestId: "two", needsUser: true, fromCoordinator: true }),
    ]);
    await instance.collector.collect("bk_leaf" as never);
    instance.collector.dispose();
    const messages = await inbox(world, main);
    expect(messages).toHaveLength(2);
    for (const message of messages) expect(message).not.toHaveProperty("needsUser");
  });

  test("an item this node delivered before it knew the mark is still the same item", async () => {
    const world = await create();
    const main = await world.main();
    world.startTurn(main);
    for (const needsUser of [undefined, true as const]) {
      const instance = commandNode(world, [item(main, needsUser ? { needsUser } : {})]);
      expect(await instance.collector.collect("bk_leaf" as never)).toBe(true);
      instance.collector.dispose();
    }
    expect(await inbox(world, main)).toHaveLength(1);
  });

  test("the leaf queues the mark, and keeps it when its own coordinator takes the mail back", async () => {
    const world = await create();
    const worker = await world.addEnvironment("worker");
    const instance = new NodeCoordination({
      storage: world.storage,
      nodes: {
        listControllers: () => [
          { controllerId: "bk_cmd", displayName: "Command", lastContactAt: "" },
        ],
        mostRecentControllerId: () => "bk_cmd",
        selfIdentity: async () => "bk_leaf",
        subscribe: () => () => undefined,
        listNodes: async () => ({ nodes: [] }),
      } as never,
      portal: { readModel: { onNodeEvent: () => () => undefined } } as never,
      invoke: async () => undefined as never,
      emit: () => undefined,
    });
    const call = await agentTools(world, worker);
    const queued = await call("send_message", {
      requestId: "link",
      toEnvironmentId: "coordinator",
      body: LINK,
      needsUser: true,
    });
    expect(queued.deliveryHint).toContain("the user is shown it there");
    const { items } = await instance.leafMail.collect("bk_cmd" as never, 0);
    expect(items).toMatchObject([{ needsUser: true, body: LINK }]);
    await instance.returnOutboxMail("bk_cmd" as never, items[0]!.seq);
    expect(await inbox(world, await world.main())).toMatchObject([{ needsUser: true }]);
  });
});
