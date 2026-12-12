import { afterEach, describe, expect, test } from "bun:test";

import { BACKEND_HELLO_PATH } from "@orkestrator/protocol/backend-profile";
import type { NodeRoute } from "@orkestrator/protocol/command-nodes";
import type { BackendId, RouteId } from "@orkestrator/protocol/federation";
import { relayedNodeEventName, type RelayedNodeEvent } from "@orkestrator/protocol/node-events";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";

import { NodePollSchedule } from "./node-poll-schedule.js";
import { NODE_SUMMARY_EVENT_PREFIXES } from "./node-read-model.js";
import {
  settle,
  stopTestNodeNetworks,
  TestNodeNetwork,
  type TestNode,
} from "./node-network-test-support.js";

/**
 * What a quiet leaf costs its command node (network-bytes 2015): one hello per
 * heartbeat that also says whether the command node is still attached, one
 * event stream shared by the read model and the relay, and outbox polls only
 * every few minutes while that stream stays continuous.
 */

afterEach(stopTestNodeNetworks);

const LEAF = "bk_leaf" as BackendId;
const MINUTE = 60_000;

function httpsRoute(node: TestNode): NodeRoute {
  return { id: "primary" as RouteId, kind: "https", enabled: true, origin: node.origin };
}

async function pair() {
  const network = new TestNodeNetwork();
  const command = await network.add("command", { forceRegistration: true });
  const leaf = await network.add("leaf");
  leaf.commands.set("get_projects", () => []);
  await command.service.addNode({ routes: [httpsRoute(leaf)], token: leaf.token });
  await settle(40);
  return { network, command, leaf };
}

/** One heartbeat interval (30 s) on the manual timers. */
async function heartbeat(network: TestNodeNetwork): Promise<void> {
  network.timers.runAll();
  await settle();
}

async function waitFor(check: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function attachment(command: TestNode) {
  return command.service.listNodes().then((list) => list.nodes[0]!);
}

describe("the heartbeat is one request", () => {
  test("a hello that names this command node answers whether it is attached; no list_controllers", async () => {
    const { network, command, leaf } = await pair();
    leaf.requests.length = 0;
    for (let beat = 0; beat < 4; beat += 1) await heartbeat(network);
    expect(leaf.requests).toEqual(Array.from({ length: 4 }, () => ({ path: BACKEND_HELLO_PATH })));
    expect((await attachment(command)).connection.state).toBe("connected");
    // The hello names the command node, so its contact is still recorded.
    expect(leaf.service.listControllers()[0]?.lastContactAt).not.toBe("");
  });

  test("a detached controller is still noticed at the next heartbeat", async () => {
    const { network, command, leaf } = await pair();
    await leaf.service.detachController("bk_command", { byUser: true });
    leaf.requests.length = 0;
    await heartbeat(network);
    const node = await attachment(command);
    expect(node.attachment.reason).toBe("detached-on-node");
    expect(node.connection.state).toBe("unavailable");
    expect(leaf.requests.filter((entry) => entry.command === "list_controllers")).toEqual([]);
  });

  test("a leaf from before the answer is asked list_controllers, and its detach is noticed", async () => {
    const { network, command, leaf } = await pair();
    leaf.helloOverrides = { controllerAttached: undefined };
    leaf.requests.length = 0;
    await heartbeat(network);
    expect(leaf.requests.map((entry) => entry.command ?? entry.path)).toEqual([
      BACKEND_HELLO_PATH,
      "list_controllers",
    ]);
    expect((await attachment(command)).connection.state).toBe("connected");

    await leaf.service.detachController("bk_command", { byUser: true });
    await heartbeat(network);
    expect((await attachment(command)).attachment.reason).toBe("detached-on-node");
  });
});

describe("one event stream per leaf", () => {
  test("the read model and a window's relay share it, and a change crosses once", async () => {
    const { command, leaf } = await pair();
    const streamsBefore = leaf.requests.filter((entry) => entry.path === "/__orkestrator/events");
    expect(streamsBefore).toHaveLength(1);
    expect(leaf.streams.size).toBe(1);

    const watch = command.portal.events.watch({ nodeId: LEAF, prefixes: [RESOURCE_CHANGED_EVENT] });
    await settle(40);
    // Still one open stream; the relay's portal prefixes widened it in place,
    // resuming from its cursor.
    expect(leaf.streams.size).toBe(1);
    const reopened = leaf.requests
      .filter((entry) => entry.path === "/__orkestrator/events")
      .at(-1)!;
    expect(reopened.cursor).toBeDefined();
    expect(reopened.events).toContain("change-projection-changed");

    const relayed = () =>
      command.events
        .filter((entry) => entry.event === relayedNodeEventName(LEAF))
        .map((entry) => entry.payload as RelayedNodeEvent)
        .filter((frame) => frame.kind === "event");
    leaf.emit(RESOURCE_CHANGED_EVENT, { resource: "kanban", id: "board", revision: 9 });
    await settle(40);
    expect(relayed()).toHaveLength(1);

    // The window leaves: the stream narrows back to the read model's prefixes.
    command.portal.events.unwatch(watch.watchId);
    await settle(40);
    expect(leaf.streams.size).toBe(1);
    const narrowed = leaf.requests
      .filter((entry) => entry.path === "/__orkestrator/events")
      .at(-1)!;
    expect(narrowed.events).toBe([...NODE_SUMMARY_EVENT_PREFIXES].sort().join(","));
    expect(narrowed.cursor).toBeDefined();
  });
});

describe("outbox polls while the stream is continuous", () => {
  test("slow to the bound, and return to the minute at once when the stream drops", async () => {
    const { command, leaf } = await pair();
    let now = 0;
    const schedule = new NodePollSchedule({
      continuity: (nodeId) => command.portal.readModel.streamContinuity(nodeId),
      now: () => now,
    });
    const tick = () => {
      now += MINUTE;
      return schedule.due(LEAF, "[]");
    };
    expect(command.portal.readModel.streamContinuity(LEAF)).not.toBeNull();
    expect(schedule.due(LEAF, "[]")).toBe(true);
    expect([tick(), tick(), tick(), tick()]).toEqual([false, false, false, false]);
    expect(tick()).toBe(true); // the five-minute bound
    expect(tick()).toBe(false);

    // A changed repository list goes to the leaf with the next pass.
    expect(schedule.due(LEAF, '["github.com/acme/new"]')).toBe(true);

    leaf.dropStreams();
    await settle();
    expect(command.portal.readModel.streamContinuity(LEAF)).toBeNull();
    expect(tick()).toBe(true);
    expect(tick()).toBe(true);
    // Back: this fixture leaf answers every connection as fresh, so the
    // reopened stream breaks continuity once and the next pass polls.
    await waitFor(() => command.portal.readModel.streamContinuity(LEAF) !== null);
    expect(tick()).toBe(true);
    expect(tick()).toBe(false);
  });

  test("an idle leaf sees at most three heartbeat and outbox-poll requests a minute", async () => {
    const { network, command, leaf } = await pair();
    let now = 0;
    const schedule = new NodePollSchedule({
      continuity: (nodeId) => command.portal.readModel.streamContinuity(nodeId),
      now: () => now,
    });
    schedule.due(LEAF, "[]"); // the pass at attach
    leaf.requests.length = 0;
    let polls = 0;
    const minutes = 10;
    for (let minute = 0; minute < minutes; minute += 1) {
      await heartbeat(network);
      await heartbeat(network);
      now += MINUTE;
      if (schedule.due(LEAF, "[]")) polls += 1;
    }
    // Measured: the hellos and any stream reopen this leaf answered.
    const measured = leaf.requests.length;
    expect(measured).toBe(2 * minutes);
    expect(polls).toBe(2);
    // Computed from the code: an idle poll of a leaf with no paired projects
    // and no Linear is a ticket-sync collect, a Linear read and apply, and a
    // mail collect. Before: two hellos, two list_controllers and that poll
    // every minute, eight a minute.
    const POLL_REQUESTS = 4;
    expect((measured + polls * POLL_REQUESTS) / minutes).toBeLessThanOrEqual(3);
  });
});

describe("a window's node timers (network-bytes 2016)", () => {
  test("one call renews every lease; one the command node does not hold answers unrenewed", async () => {
    const { command } = await pair();
    const relay = command.portal.events;
    const first = relay.watch({ nodeId: LEAF, prefixes: [RESOURCE_CHANGED_EVENT] });
    const second = relay.watch({ nodeId: LEAF, prefixes: ["change-projection-changed"] });
    const lost = "00000000-0000-4000-8000-000000000000";
    const answer = relay.renew([first.watchId, second.watchId, lost]);
    expect(answer.watches.map(({ watchId, renewed }) => ({ watchId, renewed }))).toEqual([
      { watchId: first.watchId, renewed: true },
      { watchId: second.watchId, renewed: true },
      { watchId: lost, renewed: false },
    ]);
    expect(answer.watches[0]!.expiresAt).toBeGreaterThanOrEqual(first.expiresAt);
    expect(() => relay.renew("not-a-list")).toThrow("watch identities");
    relay.unwatch(first.watchId);
    relay.unwatch(second.watchId);
  });

  test("one call reads every machine's host sample, each answered on its own", async () => {
    const { command, leaf } = await pair();
    const usage = { cpuPercent: 12, ramPercent: 30, sampledAt: "2026-12-12T00:00:00.000Z" };
    leaf.commands.set("get_system_usage", () => usage);
    leaf.requests.length = 0;
    const answer = await command.portal.systemUsage([LEAF, "bk_gone"]);
    expect(answer.nodes[0]).toEqual({ nodeId: LEAF, usage });
    expect(answer.nodes[1]!.nodeId).toBe("bk_gone");
    expect(answer.nodes[1]!.usage).toBeUndefined();
    expect(typeof answer.nodes[1]!.error).toBe("string");
    expect(leaf.requests.map((entry) => entry.command)).toEqual(["get_system_usage"]);
    await expect(command.portal.systemUsage(["not a node"])).rejects.toThrow("node identities");
  });
});
