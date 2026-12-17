import { expect, test } from "bun:test";
import { coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import { NATIVE_AGENT_ACTIVITY_EVENT } from "@orkestrator/protocol/native-agent-observation";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import { NodeReadModel, type ReadModelNodes } from "./node-read-model.js";
import { settle } from "./node-network-test-support.js";

// Coordinator activity on another node's project summaries: the activity-only
// refresh, its ordering against full hydrates, and leaves that predate the
// summary field (they answer `list_coordinator_activity` only).

const LEAF = "bk_leaf" as BackendId;
const COORDINATOR = coordinatorRuntimeId("coord", "chat");

type Handler = (args: Record<string, unknown>) => unknown;

interface Consumer {
  onOpen?: (info: { resumed: boolean }) => void;
  onEvent: (event: string, payload: unknown) => void;
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/**
 * One leaf behind a fake link and a fake event hub, so a test controls each
 * answer's timing, the connection's epoch and the stream's events.
 */
function leafHarness() {
  let epoch = 1;
  let connected = true;
  const handlers = new Map<string, Handler>();
  const calls: string[] = [];
  const listeners = new Set<() => void>();
  const consumers: Array<{ epoch: number; consumer: Consumer }> = [];
  const link = {
    get connected() {
      return connected;
    },
    get view() {
      return { epoch };
    },
    hello: null,
    invoke: async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
      calls.push(command);
      const handler = handlers.get(command);
      if (!handler) throw new Error(`Unknown command: ${command}`);
      return (await handler(args ?? {})) as T;
    },
    transport: () => null,
  };
  const nodes: ReadModelNodes = {
    selfIdentity: async () => "bk_command" as BackendId,
    selfProfile: async () => ({ displayName: "Command" }),
    listNodes: async () =>
      ({
        nodes: [{ nodeId: LEAF, connection: { state: connected ? "connected" : "disconnected" } }],
      }) as never,
    link: (nodeId) => (nodeId === LEAF ? link : null),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    recordProfile: async () => undefined,
  };
  const eventHub = {
    subscribe: (_nodeId: BackendId, streamEpoch: number, consumer: Consumer) => {
      consumers.push({ epoch: streamEpoch, consumer });
      return { close: () => undefined };
    },
    stop: () => undefined,
  };
  handlers.set("get_environment_snapshots", () => []);
  const model = new NodeReadModel({
    nodes,
    emit: () => undefined,
    eventHub: eventHub as never,
    reconcileMs: 60_000,
  });
  const latest = () => consumers.filter((entry) => entry.epoch === epoch).at(-1)!.consumer;
  return {
    model,
    handlers,
    calls,
    count: (command: string) => calls.filter((call) => call === command).length,
    /** The stream opened fresh: the one hydrate per connection. */
    open: async () => {
      latest().onOpen?.({ resumed: false });
      await settle(10);
    },
    emit: async (event: string, payload: unknown) => {
      latest().onEvent(event, payload);
      await settle(10);
    },
    reconnect: async () => {
      epoch += 1;
      connected = true;
      for (const listener of Array.from(listeners)) listener();
      await settle(10);
    },
    disconnect: async () => {
      connected = false;
      for (const listener of Array.from(listeners)) listener();
      await settle(10);
    },
    activity: async (projectId = "p1") =>
      (await model.summaries([LEAF])).nodes[0]!.projects.find(
        (project) => project.ref.projectId === projectId,
      )?.coordinatorActivity,
    freshness: async () => (await model.summaries([LEAF])).nodes[0]!.freshness,
  };
}

const transitionHint = { environment_id: COORDINATOR, state: "working", previous_state: "idle" };

test("a leaf without summary activity shows its running coordinator on connect and keeps it across full reads", async () => {
  const h = leafHarness();
  let snapshot: Record<string, string> = { p1: "working" };
  h.handlers.set("get_projects", () => [
    { id: "p1", name: "One" },
    { id: "p2", name: "Two" },
  ]);
  h.handlers.set("list_coordinator_activity", () => ({ projects: snapshot }));
  try {
    await h.model.start();
    await h.open();
    // A turn already running when the connection opened is visible at once.
    expect(await h.activity("p1")).toBe("working");
    expect(await h.activity("p2")).toBeUndefined();

    // The periodic reconcile's read and a coordinator-prompt hint are both
    // full reads; neither clears a turn that is still running.
    await h.model.requestHydrate(LEAF);
    expect(await h.activity("p1")).toBe("working");
    await h.emit(RESOURCE_CHANGED_EVENT, { resource: "coordinator-prompt", id: "p1" });
    expect(await h.activity("p1")).toBe("working");

    // An authoritative empty snapshot ends it.
    snapshot = {};
    await h.model.requestHydrate(LEAF);
    expect(await h.activity("p1")).toBeUndefined();
    expect(await h.freshness()).toBe("current");
  } finally {
    h.model.stop();
  }
});

test("a leaf whose rows carry activity is not asked for a snapshot on a full read", async () => {
  const h = leafHarness();
  h.handlers.set("get_projects", () => [{ id: "p1", name: "One", coordinatorActivity: "waiting" }]);
  h.handlers.set("list_coordinator_activity", () => ({ projects: { p1: "working" } }));
  try {
    await h.model.start();
    await h.open();
    expect(await h.activity()).toBe("waiting");
    await h.model.requestHydrate(LEAF);
    expect(await h.activity()).toBe("waiting");
    expect(h.count("list_coordinator_activity")).toBe(0);
  } finally {
    h.model.stop();
  }
});

test("a leaf that answers neither field nor snapshot still hydrates, idle", async () => {
  const h = leafHarness();
  h.handlers.set("get_projects", () => [{ id: "p1", name: "One" }]);
  try {
    await h.model.start();
    await h.open();
    expect(h.count("list_coordinator_activity")).toBe(1);
    expect(await h.activity()).toBeUndefined();
    expect(await h.freshness()).toBe("current");
  } finally {
    h.model.stop();
  }
});

test("coordinator turn edges refresh activity, unrelated hints do not", async () => {
  const h = leafHarness();
  h.handlers.set("get_projects", () => [{ id: "p1", name: "One", coordinatorActivity: "working" }]);
  h.handlers.set("list_coordinator_activity", () => ({ projects: { p1: "waiting" } }));
  try {
    await h.model.start();
    await h.open();
    const projectReads = h.count("get_projects");
    // A transcript content hint is not a turn edge.
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, { ...transitionHint, reason: "content" });
    // A worker environment's edge is not the coordinator's.
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, { ...transitionHint, environment_id: "env-1" });
    expect(h.count("list_coordinator_activity")).toBe(0);
    expect(await h.activity()).toBe("working");

    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, transitionHint);
    expect(h.count("list_coordinator_activity")).toBe(1);
    expect(await h.activity()).toBe("waiting");
    expect(h.count("get_projects")).toBe(projectReads);
  } finally {
    h.model.stop();
  }
});

test("a coordinator question can appear and clear without a turn edge on the leaf", async () => {
  const h = leafHarness();
  let snapshot: Record<string, string> = {};
  h.handlers.set("get_projects", () => [{ id: "p1", name: "One" }]);
  h.handlers.set("list_coordinator_activity", () => ({ projects: snapshot }));
  const hint = {
    environment_id: COORDINATOR,
    state: "idle",
    previous_state: "idle",
    reason: "content",
    cause: "content-revision",
  };
  try {
    await h.model.start();
    await h.open();
    const reads = h.count("get_projects");
    snapshot = { p1: "waiting" };
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, hint);
    expect(await h.activity()).toBe("waiting");
    snapshot = {};
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, hint);
    expect(await h.activity()).toBeUndefined();
    expect(h.count("get_projects")).toBe(reads);
  } finally {
    h.model.stop();
  }
});

test("a failed activity read keeps the last observation", async () => {
  const h = leafHarness();
  h.handlers.set("get_projects", () => [{ id: "p1", name: "One", coordinatorActivity: "working" }]);
  h.handlers.set("list_coordinator_activity", () => {
    throw new Error("unreadable");
  });
  try {
    await h.model.start();
    await h.open();
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, transitionHint);
    expect(h.count("list_coordinator_activity")).toBe(1);
    expect(await h.activity()).toBe("working");
    expect(await h.freshness()).toBe("current");
  } finally {
    h.model.stop();
  }
});

test("a turn edge during a slow full read is applied after it, so the older rows do not win", async () => {
  const h = leafHarness();
  let activity = "working";
  let gate: ReturnType<typeof deferred> | null = null;
  h.handlers.set("get_projects", async () => {
    // The rows are what the leaf held when it was asked.
    const rows = [{ id: "p1", name: "One", coordinatorActivity: activity }];
    if (gate) await gate.promise;
    return rows;
  });
  h.handlers.set("list_coordinator_activity", () => ({ projects: { p1: activity } }));
  try {
    await h.model.start();
    await h.open();
    expect(await h.activity()).toBe("working");

    gate = deferred();
    const full = h.model.requestHydrate(LEAF);
    await settle(10);
    activity = "waiting";
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, transitionHint);
    // Held behind the full read, not run beside it.
    expect(h.count("list_coordinator_activity")).toBe(0);
    gate.release();
    await full;
    await settle(10);
    expect(h.count("list_coordinator_activity")).toBe(1);
    expect(await h.activity()).toBe("waiting");
  } finally {
    gate?.release();
    h.model.stop();
  }
});

test("a full read asked for during an activity read is not downgraded by a later edge", async () => {
  const h = leafHarness();
  let gate: ReturnType<typeof deferred> | null = null;
  h.handlers.set("get_projects", () => [{ id: "p1", name: "One", coordinatorActivity: "working" }]);
  h.handlers.set("list_coordinator_activity", async () => {
    if (gate) await gate.promise;
    return { projects: { p1: "working" } };
  });
  try {
    await h.model.start();
    await h.open();
    const projectReads = h.count("get_projects");

    gate = deferred();
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, transitionHint);
    expect(h.count("list_coordinator_activity")).toBe(1);
    await h.emit(RESOURCE_CHANGED_EVENT, { resource: "project", id: "p1" });
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, transitionHint);
    expect(h.count("get_projects")).toBe(projectReads);
    gate.release();
    await settle(20);
    // One full read follows, which covers the later edge too.
    expect(h.count("get_projects")).toBe(projectReads + 1);
    expect(h.count("list_coordinator_activity")).toBe(1);
  } finally {
    gate?.release();
    h.model.stop();
  }
});

test("a late activity answer from a connection that reconnected or dropped is ignored", async () => {
  const h = leafHarness();
  let snapshot: Record<string, string> = { p1: "waiting" };
  let gate: ReturnType<typeof deferred> | null = null;
  let rows = [{ id: "p1", name: "One", coordinatorActivity: "working" }];
  h.handlers.set("get_projects", () => rows);
  h.handlers.set("list_coordinator_activity", async () => {
    const answer = { projects: snapshot };
    if (gate) await gate.promise;
    return answer;
  });
  try {
    await h.model.start();
    await h.open();
    expect(await h.activity()).toBe("working");

    // Reconnected mid-read: the old connection's answer is not applied.
    gate = deferred();
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, transitionHint);
    await h.reconnect();
    gate.release();
    await settle(10);
    expect(await h.activity()).toBe("working");

    // The new connection's own hydrate is what counts.
    gate = null;
    rows = [{ id: "p1", name: "One", coordinatorActivity: "waiting" }];
    await h.open();
    expect(await h.activity()).toBe("waiting");

    // Dropped mid-read: the answer is not applied either, and the node is stale.
    gate = deferred();
    snapshot = {};
    await h.emit(NATIVE_AGENT_ACTIVITY_EVENT, transitionHint);
    await h.disconnect();
    gate.release();
    await settle(10);
    expect(await h.freshness()).toBe("stale");
    expect(await h.activity()).toBe("waiting");
  } finally {
    gate?.release();
    h.model.stop();
  }
});
