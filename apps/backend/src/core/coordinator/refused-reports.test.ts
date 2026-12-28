/**
 * Wakes and worker reports agent mail had no room for, on the real mail world:
 * nothing is given up on while the store or the mailbox is full, and each one
 * reaches the coordinator exactly once when there is room again.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AgentMailError, type AgentMailRefusalCode } from "@orkestrator/protocol/agent-mail";
import { COORDINATOR_MAIL_ADDRESS } from "@orkestrator/protocol/coordinator";

import { MailWorld, type MailActor } from "../agent-mail-world-test-support.js";
import { AgentToolsServer } from "../agent-tools.js";
import { keepRefusedReport } from "./refused-reports.js";

const worlds: MailWorld[] = [];
const servers: AgentToolsServer[] = [];
let now: number;
let clock: ReturnType<typeof spyOn>;
beforeEach(() => {
  now = Date.now();
  clock = spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(async () => {
  clock.mockRestore();
  for (const server of servers.splice(0)) await server.stop();
  for (const world of worlds.splice(0)) await world.close();
});

const NO_ROOM: AgentMailRefusalCode[] = ["store-full", "mailbox-backlog-full"];

async function create(options: Parameters<typeof MailWorld.create>[0] = {}): Promise<MailWorld> {
  const world = await MailWorld.create(options);
  worlds.push(world);
  return world;
}

/** Refuse every message for lack of room, until `mockRestore`. */
function noRoom(world: MailWorld, code: AgentMailRefusalCode) {
  return spyOn(world.storage, "sendAgentMail").mockImplementation((async () => {
    throw new AgentMailError(code, "No room");
  }) as typeof world.storage.sendAgentMail);
}

async function delegation(world: MailWorld, worker: MailActor) {
  const associations = await world.storage.coordinators.listCoordinatorWorkflowAssociations(
    world.projectId,
  );
  return associations.find((item) => item.id === `launch-${worker.environmentId}`)!.delegation!;
}

async function runPasses(world: MailWorld, passes: number): Promise<void> {
  for (let pass = 0; pass < passes; pass += 1) await world.coordinator.deliverDelegationWakes();
}

async function toolCaller(world: MailWorld, worker: MailActor) {
  const server = new AgentToolsServer(world.storage, "127.0.0.1");
  servers.push(server);
  await server.start();
  const { url, token } = server.connection(
    worker.environmentId,
    world.projectId,
    "host",
    worker.tabId,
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
    const body = JSON.parse(line ? line.slice("data: ".length) : text) as {
      result: { structuredContent?: Record<string, unknown>; isError?: boolean };
    };
    return body.result;
  };
}

describe("a finished worker's wake there was no room for", () => {
  for (const code of NO_ROOM) {
    test(`is held for as long as ${code} lasts, then delivered once`, async () => {
      const world = await create({ delegations: { wakeRetireMinMs: 0 } });
      const main = await world.main();
      const worker = await world.addEnvironment("worker", { launched: true });
      const full = noRoom(world, code);
      await world.finishTurn(worker);
      await runPasses(world, 25);
      now += 3 * 24 * 60 * 60_000;
      await runPasses(world, 1);
      const held = await delegation(world, worker);
      expect(held.state).toBe("completed");
      expect(held.wokenAt).toBeUndefined();
      expect(held.wakeRetirement).toBeUndefined();

      full.mockRestore();
      await runPasses(world, 2);
      expect((await delegation(world, worker)).wakeFailedAt).toBeUndefined();
      await world.deliver();
      expect(world.received(main)).toHaveLength(1);
      expect(world.received(main)[0]).toContain("without sending a report");
    });

    test(`is recovered when an earlier version gave up on it over ${code}`, async () => {
      const world = await create();
      const main = await world.main();
      const worker = await world.addEnvironment("worker", { launched: true });
      const id = `launch-${worker.environmentId}`;
      await world.storage.coordinators.closeCoordinatorDelegation(id, "completed");
      await world.storage.coordinators.updateCoordinatorWorkflowAssociation(id, (current) => {
        current.delegation = {
          ...current.delegation!,
          wakeRetirement: { attempts: 10, kind: code },
        };
        return true;
      });
      await world.restart();
      await runPasses(world, 1);
      await world.deliver();
      expect(world.received(main)).toHaveLength(1);
      expect(world.received(main)[0]).toContain("without sending a report");
      expect(world.received(main)[0]).not.toContain("will not be tried again");
    });
  }
});

describe("a worker's report there was no room for", () => {
  for (const code of NO_ROOM) {
    test(`is kept on ${code} and reaches the coordinator once, in place of the notice`, async () => {
      const world = await create();
      const main = await world.main();
      const worker = await world.addEnvironment("worker", { launched: true });
      const call = await toolCaller(world, worker);
      const report = {
        requestId: "report-1",
        toEnvironmentId: COORDINATOR_MAIL_ADDRESS,
        body: "The fix is ready.",
      };
      const full = noRoom(world, code);
      const answer = await call("send_message", report);
      expect(answer.isError).not.toBe(true);
      expect(answer.structuredContent).toMatchObject({
        placement: "waiting-for-room",
        deliveryHint: expect.stringContaining("do not send it again"),
      });
      // A worker that sends it again anyway leaves one report, not two.
      expect((await call("send_message", report)).isError).not.toBe(true);
      expect((await delegation(world, worker)).refusedReports).toHaveLength(1);

      await world.finishTurn(worker);
      expect((await delegation(world, worker)).wokenAt).toBeUndefined();
      full.mockRestore();

      await runPasses(world, 2);
      await world.deliver();
      expect(world.received(main)).toEqual(["The fix is ready."]);
      const woken = await delegation(world, worker);
      expect(woken.wokenAt).toBeString();
      expect(woken.refusedReports).toBeUndefined();

      // The worker's own late retry is the same message.
      expect((await call("send_message", report)).isError).not.toBe(true);
      await world.finishTurn(main);
      expect(world.received(main)).toEqual(["The fix is ready."]);
    });
  }

  test("survives a restart", async () => {
    const world = await create();
    const main = await world.main();
    const worker = await world.addEnvironment("worker", { launched: true });
    const call = await toolCaller(world, worker);
    const full = noRoom(world, "store-full");
    await call("send_message", {
      requestId: "report-1",
      toEnvironmentId: COORDINATOR_MAIL_ADDRESS,
      body: "Written before the restart.",
    });
    await world.finishTurn(worker);
    full.mockRestore();
    await world.restart();
    await runPasses(world, 1);
    await world.deliver();
    expect(world.received(main)).toEqual(["Written before the restart."]);
  });

  test("a reply to the coordinator's request is kept the same way, and the request is read", async () => {
    const world = await create();
    const main = await world.main();
    const worker = await world.addEnvironment("worker", { launched: true });
    const asked = await world.send(main, worker, "How far are you?");
    const call = await toolCaller(world, worker);
    const full = noRoom(world, "store-full");
    const reply = spyOn(world.storage, "replyAgentMail").mockImplementation((async () => {
      throw new AgentMailError("store-full", "No room");
    }) as typeof world.storage.replyAgentMail);
    const answer = await call("reply_message", {
      requestId: "reply-1",
      messageId: asked.id,
      body: "Nearly there.",
    });
    expect(answer.structuredContent).toMatchObject({ placement: "waiting-for-room" });
    full.mockRestore();
    reply.mockRestore();
    const { ackedAt } = await world.storage.getAgentMailMessage(
      worker.environmentId,
      worker.tabId,
      asked.id,
    );
    expect(ackedAt).toBeString();
    await world.finishTurn(worker);
    await world.deliver();
    expect(world.received(main)).toEqual(["Nearly there."]);
  });

  test("a report that can never be sent leaves the ordinary notice", async () => {
    const world = await create();
    const main = await world.main();
    const worker = await world.addEnvironment("worker", { launched: true });
    const id = `launch-${worker.environmentId}`;
    await world.storage.coordinators.updateCoordinatorWorkflowAssociation(id, (current) => {
      current.delegation = {
        ...current.delegation!,
        refusedReports: [
          {
            requestId: "report-1",
            toEnvironmentId: "coordinator:gone:gone",
            toTabId: "gone",
            body: "To a conversation that is gone.",
            at: new Date(now).toISOString(),
          },
        ],
      };
      return true;
    });
    await world.finishTurn(worker);
    await world.deliver();
    expect(world.received(main)).toHaveLength(1);
    expect(world.received(main)[0]).toContain("without sending a report");
    expect((await delegation(world, worker)).wokenAt).toBeString();
  });

  test("is refused when no coordinator is waiting for it", async () => {
    const world = await create();
    const peer = await world.addEnvironment("peer");
    const call = await toolCaller(world, peer);
    const full = noRoom(world, "store-full");
    const answer = await call("send_message", {
      requestId: "unasked",
      toEnvironmentId: COORDINATOR_MAIL_ADDRESS,
      body: "Nobody asked.",
    });
    full.mockRestore();
    expect(answer.isError).toBe(true);
  });

  test("a request keeps a bounded number, and clients never read their text", async () => {
    const world = await create();
    const worker = await world.addEnvironment("worker", { launched: true });
    const keep = (requestId: string) =>
      keepRefusedReport(world.storage, worker, {
        requestId,
        toEnvironmentId: COORDINATOR_MAIL_ADDRESS,
        toTabId: "",
        body: "Private report text.",
      });
    expect([await keep("a"), await keep("b"), await keep("c"), await keep("d")]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(await keep("a")).toBe(true);
    const snapshot = await world.coordinator.ensure(world.projectId);
    expect(snapshot.workflows).toHaveLength(1);
    expect(JSON.stringify(snapshot)).not.toContain("Private report text.");
  });
});

describe("a status or pull request notice there was no room for", () => {
  const PR_URL = "https://github.com/org/repo/pull/9";

  for (const code of NO_ROOM) {
    test(`is sent once after ${code} passes, restart or not`, async () => {
      const world = await create({ statusWakes: { coalesceMs: 0 } });
      const main = await world.main();
      const merged = await world.addEnvironment("merged");
      const built = await world.addEnvironment("built");
      const pipeline = (phase: string) => ({
        id: "pipeline-1",
        environmentId: built.environmentId,
        projectId: world.projectId,
        phase,
      });
      await world.storage.saveBuildPipeline(
        "pipeline-1",
        world.projectId,
        built.environmentId,
        1,
        pipeline("building"),
      );
      const owned = {
        projectId: world.projectId,
        coordinatorId: world.coordinatorId,
        conversationId: main.conversationId!,
        createdAt: new Date(now).toISOString(),
      };
      await world.storage.coordinators.saveCoordinatorWorkflowAssociation({
        ...owned,
        id: "worker",
        kind: "environment",
        resourceId: merged.environmentId,
        requestId: "worker",
      });
      await world.storage.coordinators.saveCoordinatorWorkflowAssociation({
        ...owned,
        id: "pipeline",
        kind: "build-pipeline",
        resourceId: "pipeline-1",
        requestId: "pipeline",
      });
      await world.coordinator.reconcileWorkflowNotifications();
      await world.coordinator.statusWakes.settled();

      const full = noRoom(world, code);
      await world.storage.updateEnvironment(merged.environmentId, {
        prUrl: PR_URL,
        prState: "merged",
      });
      await world.storage.saveBuildPipeline(
        "pipeline-1",
        world.projectId,
        built.environmentId,
        2,
        pipeline("complete"),
      );
      for (let pass = 0; pass < 5; pass += 1) {
        await world.coordinator.reconcileWorkflowNotifications();
        await world.coordinator.statusWakes.settled();
        now += 60 * 60_000;
      }
      expect(full.mock.calls.length).toBeGreaterThan(0);
      full.mockRestore();
      if (code === "store-full") await world.restart();

      const subjects = async () => {
        const inbox = await world.storage.getAgentMailMailbox(main.environmentId, main.tabId);
        return inbox.messages.map((message) => message.subject);
      };
      for (let pass = 0; pass < 3; pass += 1) {
        await world.coordinator.reconcileWorkflowNotifications();
        await world.coordinator.statusWakes.settled();
      }
      const sent = await subjects();
      expect(sent.filter((subject) => subject?.includes("was merged"))).toHaveLength(1);
      expect(sent.filter((subject) => subject?.includes("pipeline"))).toHaveLength(1);
      expect(sent).toHaveLength(2);
    });
  }
});
