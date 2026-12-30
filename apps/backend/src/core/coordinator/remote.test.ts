/**
 * Coordinator work on another node, on the real mail world: delegations to a
 * leaf worker settle from that node's state, a held report is released as the
 * wake, and a leaf's workflow reaches the coordinator as a status wake. Only
 * the leaf is simulated (`FakeRemote`).
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  AGENT_MAIL_LOOP_BUDGET_REASON,
  AgentMailError,
  normalizeAgentMessagingSettings,
} from "@orkestrator/protocol/agent-mail";
import type { AgentTabState } from "@orkestrator/protocol/agent-registry";

import { MailWorld } from "../agent-mail-world-test-support.js";
import type { CommandContext } from "../commands/context.js";
import type {
  CoordinatorRemoteAccess,
  MailCollection,
  RemoteWorkerState,
  RemoteWorkflowRecord,
} from "./remote.js";
import { nodeWorkerTurnChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import { bridgeRemoteCoordinatorEvents } from "../nodes/node-coordinator-remote.js";
import { NodeMailCollector } from "../nodes/node-mail-collector.js";
import { statusOnNode } from "./status-wakes.js";
import { assertNoOutstandingDelegation } from "./worker-mail.js";
import { WorkerTabCloseAdmission } from "../worker-tab-close-admission.js";

class FakeRemote implements CoordinatorRemoteAccess {
  available = true;
  environment: Exclude<RemoteWorkerState, "unavailable">["environment"] = "running";
  tab: AgentTabState | "unknown" = "working";
  workflows = new Map<string, RemoteWorkflowRecord>();
  excerpt: string | undefined;
  requestPending = false;
  backgroundWorkPending = false;
  goalRunning = false;
  collected: string[] = [];

  async workerState(): Promise<RemoteWorkerState> {
    if (!this.available) return "unavailable";
    return {
      environment: this.environment,
      tab: this.tab,
      name: "remote-worker",
      requestPending: this.requestPending,
      backgroundWorkPending: this.backgroundWorkPending,
      goalRunning: this.goalRunning,
    };
  }

  async collectMail(
    nodeId: string,
    _from?: { environmentId: string; tabId: string },
  ): Promise<MailCollection> {
    this.collected.push(nodeId);
    return true;
  }

  async lastAssistantExcerpt(): Promise<string | undefined> {
    return this.excerpt;
  }

  async workflow(_nodeId: string, _kind: string, id: string) {
    if (!this.available) return "unavailable" as const;
    return this.workflows.get(id) ?? null;
  }

  async environmentPr() {
    return {};
  }

  async nodeName(): Promise<string> {
    return "Build box";
  }
}

const worlds: MailWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  setSystemTime();
});

async function remoteWorld() {
  // Notices are delivered at once rather than after a coalescing window.
  const world = await MailWorld.create({ statusWakes: { coalesceMs: 0 } });
  worlds.push(world);
  const remote = new FakeRemote();
  world.coordinator.setRemoteAccess(remote);
  const main = await world.main();
  const association = await world.storage.coordinators.saveCoordinatorWorkflowAssociation({
    id: "remote-delegation",
    projectId: world.projectId,
    coordinatorId: world.coordinatorId,
    conversationId: main.conversationId!,
    kind: "environment",
    resourceId: "leaf-env",
    nodeId: "bk_leaf",
    requestId: "launch-remote",
    baseBranch: "main",
    baseCommit: "a".repeat(40),
    createdAt: new Date().toISOString(),
  });
  await world.storage.coordinators.openCoordinatorDelegation(
    new WorkerTabCloseAdmission(),
    association.id,
    "startup-agent",
  );
  return { world, remote, main, association };
}

async function delegationState(world: MailWorld, id: string) {
  const associations = await world.storage.coordinators.listCoordinatorWorkflowAssociations(
    world.projectId,
  );
  return associations.find((entry) => entry.id === id)?.delegation;
}

describe("remote waiting episodes", () => {
  async function waitingOnRemote() {
    const fixture = await remoteWorld();
    fixture.remote.tab = "waiting";
    await fixture.world.coordinator.reconcileWorkflowNotifications();
    expect((await delegationState(fixture.world, fixture.association.id))?.waiting).toBeDefined();
    return fixture;
  }

  for (const [label, leave] of [
    ["idle", (remote: FakeRemote) => (remote.tab = "idle")],
    ["working", (remote: FakeRemote) => (remote.tab = "working")],
    ["a stopped tab", (remote: FakeRemote) => (remote.tab = "stopped")],
    ["a stopped environment", (remote: FakeRemote) => (remote.environment = "stopped")],
  ] as const) {
    test(`${label} ends the episode`, async () => {
      const { world, remote, association } = await waitingOnRemote();
      leave(remote);
      await world.coordinator.reconcileWorkflowNotifications();
      expect((await delegationState(world, association.id))?.waiting).toBeUndefined();
    });
  }

  for (const [label, unreadable] of [
    ["an unreadable tab", (remote: FakeRemote) => (remote.tab = "unknown")],
    ["an unreachable node", (remote: FakeRemote) => (remote.available = false)],
  ] as const) {
    test(`${label} does not end the episode`, async () => {
      const { world, remote, association } = await waitingOnRemote();
      unreadable(remote);
      await world.coordinator.reconcileWorkflowNotifications();
      expect((await delegationState(world, association.id))?.waiting).toBeDefined();
    });
  }
});

describe("remote delegations", () => {
  test("close when the remote worker's turn ends, and wake the coordinator once", async () => {
    const { world, remote, main, association } = await remoteWorld();

    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    expect((await delegationState(world, association.id))?.state).toBe("running");

    remote.tab = "idle";
    remote.excerpt = "All green.";
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    await world.deliver();

    const delegation = await delegationState(world, association.id);
    expect(delegation).toMatchObject({ state: "completed", wakeKind: "notice" });
    expect(delegation?.wokenAt).toBeDefined();
    const [notice] = world.received(main);
    expect(notice).toContain("Worker environment leaf-env on Build box (nodeId bk_leaf)");
    expect(notice).toContain('"nodeId": "bk_leaf"');
    expect(notice).toContain("Last message: All green.");
    expect(world.wakes(main)).toBe(1);
    // The tile opens this worker on its own node, not a local id of the same name.
    const stored = await world.storage.getAgentMailMailbox(main.environmentId, main.tabId);
    const message = await world.storage.getAgentMailMessage(
      main.environmentId,
      main.tabId,
      stored.messages.at(-1)!.id,
    );
    expect(message.notice?.resource).toMatchObject({
      kind: "agent-tab",
      environmentId: "leaf-env",
      nodeId: "bk_leaf",
    });
  });

  test("an idle turn between a goal's iterations is not the worker's answer", async () => {
    const { world, remote, main, association } = await remoteWorld();
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");

    remote.tab = "idle";
    remote.goalRunning = true;
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    expect((await delegationState(world, association.id))?.state).toBe("running");
    expect(world.wakes(main)).toBe(0);

    // The goal stopped: nothing will start another turn.
    remote.goalRunning = false;
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    expect((await delegationState(world, association.id))?.state).toBe("completed");
  });

  test("idle remote turns hold while background work runs, then close when it ends", async () => {
    const { world, remote, main, association } = await remoteWorld();
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    remote.tab = "idle";
    remote.backgroundWorkPending = true;
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    setSystemTime(new Date(Date.now() + 60_000));
    await world.coordinator.reconcileWorkerDelegations();
    expect((await delegationState(world, association.id))?.state).toBe("running");
    expect(world.wakes(main)).toBe(0);
    remote.backgroundWorkPending = false;
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    expect((await delegationState(world, association.id))?.state).toBe("completed");
  });

  test("remote background holds restart on resumed work and expire after two minutes", async () => {
    const { world, remote, main, association } = await remoteWorld();
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    remote.tab = "idle";
    remote.backgroundWorkPending = true;
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    setSystemTime(new Date(Date.now() + 60_000));
    remote.tab = "working";
    await world.coordinator.reconcileWorkerDelegations();
    setSystemTime(new Date(Date.now() + 40 * 60_000));
    remote.tab = "idle";
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    expect((await delegationState(world, association.id))?.state).toBe("running");
    setSystemTime(new Date(Date.now() + 120_000));
    await world.coordinator.reconcileWorkerDelegations();
    expect(await delegationState(world, association.id)).toMatchObject({
      state: "completed",
      backgroundWorkTimeoutMs: 120_000,
    });
    await world.deliver();
    expect(world.received(main)[0]).toContain("none of it reported for 2 minutes");
  });

  test("an unreachable node changes nothing, and a worker never seen working waits out the grace", async () => {
    const { world, remote, association } = await remoteWorld();
    remote.available = false;
    remote.environment = "missing";
    await world.coordinator.reconcileWorkerDelegations();
    expect((await delegationState(world, association.id))?.state).toBe("running");

    remote.available = true;
    remote.environment = "running";
    remote.tab = "idle";
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    expect((await delegationState(world, association.id))?.state).toBe("running");

    setSystemTime(new Date(Date.now() + 60_000));
    await world.coordinator.reconcileWorkerDelegations();
    expect((await delegationState(world, association.id))?.state).toBe("completed");
  });

  test("a deleted or failed remote environment closes the delegation", async () => {
    const { world, remote, association } = await remoteWorld();
    remote.environment = "error";
    await world.coordinator.reconcileWorkerDelegations();
    expect((await delegationState(world, association.id))?.state).toBe("failed");
  });

  test("a held report from the remote worker is released as the wake", async () => {
    const { world, remote, main, association } = await remoteWorld();
    const report = await world.storage.sendAgentMail(
      {
        kind: "node",
        nodeId: "bk_leaf",
        nodeName: "Build box",
        role: "agent",
        projectId: world.projectId,
        environmentId: "leaf-env",
        tabId: "startup-agent",
        title: "remote-worker",
      },
      {
        requestId: "report",
        toEnvironmentId: main.environmentId,
        toTabId: main.tabId,
        body: "Finished: tests pass.",
      },
    );
    expect(report.placement).toBe("inject-held");
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    await world.deliver();
    expect(world.wakes(main)).toBe(0);

    remote.tab = "idle";
    remote.backgroundWorkPending = true;
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    await world.deliver();

    expect((await delegationState(world, association.id))?.wakeKind).toBe("report");
    expect(world.received(main)).toEqual(["Finished: tests pass."]);
  });

  test("a request the worker has not read yet keeps it open, and its mail is collected before a close", async () => {
    const { world, remote, association } = await remoteWorld();
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    remote.tab = "idle";
    remote.requestPending = true;
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    expect((await delegationState(world, association.id))?.state).toBe("running");
    remote.environment = "stopped";
    setSystemTime(new Date(Date.now() + 60_000));
    await world.coordinator.reconcileWorkerDelegations();
    expect((await delegationState(world, association.id))?.state).toBe("running");
    expect(remote.collected).toEqual([]);

    remote.environment = "running";
    remote.requestPending = false;
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    expect((await delegationState(world, association.id))?.state).toBe("completed");
    expect(remote.collected).toEqual(["bk_leaf"]);
  });

  test("a new remote request starts a fresh budget for that worker's reports", async () => {
    const { world, main } = await remoteWorld();
    const config = await world.storage.loadConfig();
    await world.storage.updateGlobalConfig({
      ...config.global,
      agentMessaging: { ...config.global.agentMessaging!, autonomousWakeBudget: 2 },
    });
    const report = (requestId: string) =>
      world.storage.sendAgentMail(
        {
          kind: "node",
          nodeId: "bk_leaf",
          nodeName: "Build box",
          role: "agent",
          projectId: world.projectId,
          environmentId: "other-env",
          tabId: "startup-agent",
          title: null,
        },
        { requestId, toEnvironmentId: main.environmentId, toTabId: main.tabId, body: requestId },
      );
    await report("r1");
    await report("r2");
    expect((await report("r3")).placementReason).toBe(AGENT_MAIL_LOOP_BUDGET_REASON);
    await world.storage.startRemoteWorkerBudget(main, {
      nodeId: "bk_leaf",
      environmentId: "other-env",
      tabId: "startup-agent",
    });
    expect((await report("r4")).placement).toBe("pending-inject");
  });

  for (const failure of ["collect", "deliver", "ack"]) {
    test(`a failed outbox ${failure} keeps the delegation open until one report wake`, async () => {
      const { world, remote, main, association } = await remoteWorld();
      let failed = false;
      let queued = true;
      const collector = new NodeMailCollector({
        retryDelayMs: 60_000,
        selfId: async () => "bk_cmd" as never,
        nodeName: async () => "Build box",
        link: () => ({
          connected: true,
          invoke: async <T>(command: string) => {
            if (
              !failed &&
              command ===
                (failure === "collect"
                  ? "collect_node_outbox"
                  : failure === "ack"
                    ? "ack_node_outbox"
                    : "none")
            ) {
              failed = true;
              throw new Error("temporary");
            }
            if (command === "collect_node_outbox")
              return {
                items: queued
                  ? [
                      {
                        seq: 1,
                        requestId: "report",
                        createdAt: "",
                        fromEnvironmentId: "leaf-env",
                        fromTabId: "startup-agent",
                        body: "Tests pass.",
                        bytes: 11,
                      },
                    ]
                  : [],
                more: false,
              } as T;
            queued = false;
            return {} as T;
          },
        }),
        deliver: async (input) => {
          if (!failed && failure === "deliver") {
            failed = true;
            throw new Error("temporary");
          }
          await world.storage.sendAgentMail(
            {
              kind: "node",
              ...input.from,
              role: "agent",
              projectId: world.projectId,
              title: "worker",
            },
            {
              requestId: input.requestId,
              toEnvironmentId: main.environmentId,
              toTabId: main.tabId,
              body: input.body,
            },
          );
        },
      });
      remote.collectMail = (id, from) =>
        from ? collector.collectFrom(id as never, from) : collector.collect(id as never);
      try {
        await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
        remote.tab = "idle";
        await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
        await world.deliver();
        expect(failed).toBe(true);
        expect((await delegationState(world, association.id))?.state).toBe("running");
        expect(world.wakes(main)).toBe(0);
        await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
        await world.deliver();
        await world.coordinator.reconcileWorkerDelegations();
        await world.deliver();
        expect((await delegationState(world, association.id))?.wakeKind).toBe("report");
        expect(world.wakes(main)).toBe(1);
        expect(world.received(main).join(" ")).toContain("Tests pass.");
      } finally {
        collector.dispose();
      }
    });
  }

  test("another sender's undeliverable outbox item does not hold the worker's report", async () => {
    const { world, remote, main, association } = await remoteWorld();
    const outbox = [
      {
        seq: 1,
        requestId: "switch-notice",
        createdAt: "",
        fromEnvironmentId: "machine",
        fromTabId: "auto-switch",
        body: "Claude Code moved to another account.",
        bytes: 37,
      },
      {
        seq: 2,
        requestId: "report",
        createdAt: "",
        fromEnvironmentId: "leaf-env",
        fromTabId: "startup-agent",
        body: "Tests pass.",
        bytes: 11,
      },
    ];
    let pending = outbox;
    const collector = new NodeMailCollector({
      retryDelayMs: 60_000,
      selfId: async () => "bk_cmd" as never,
      nodeName: async () => "Build box",
      link: () => ({
        connected: true,
        invoke: async <T>(command: string, args: Record<string, unknown> = {}) => {
          if (command === "collect_node_outbox") return { items: pending, more: false } as T;
          const acked = (args.sequences as number[] | undefined) ?? [];
          pending = pending.filter((entry) => !acked.includes(entry.seq));
          return {} as T;
        },
      }),
      deliver: async (input) => {
        // A mailbox that refuses this item every time, as a full one did.
        if (input.from.environmentId === "machine") throw new Error("mailbox-backlog-full");
        await world.storage.sendAgentMail(
          { kind: "node", ...input.from, role: "agent", projectId: world.projectId, title: "w" },
          {
            requestId: input.requestId,
            toEnvironmentId: main.environmentId,
            toTabId: main.tabId,
            body: input.body,
          },
        );
      },
    });
    remote.collectMail = (id, from) =>
      from ? collector.collectFrom(id as never, from) : collector.collect(id as never);
    try {
      await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
      remote.tab = "idle";
      await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
      await world.deliver();
      expect(pending.map((entry) => entry.seq)).toEqual([1]);
      expect((await delegationState(world, association.id))?.wakeKind).toBe("report");
      expect(world.wakes(main)).toBe(1);
      expect(world.received(main).join(" ")).toContain("Tests pass.");
    } finally {
      collector.dispose();
    }
  });

  test("a new request is accepted while the worker's report waits for room, and the report wakes once", async () => {
    const { world, remote, main, association } = await remoteWorld();
    let full = true;
    let pending = [
      {
        seq: 1,
        requestId: "report",
        createdAt: "",
        fromEnvironmentId: "leaf-env",
        fromTabId: "startup-agent",
        body: "Tests pass.",
        bytes: 11,
      },
    ];
    const collector = new NodeMailCollector({
      retryDelayMs: 60_000,
      selfId: async () => "bk_cmd" as never,
      nodeName: async () => "Build box",
      link: () => ({
        connected: true,
        invoke: async <T>(command: string, args: Record<string, unknown> = {}) => {
          if (command === "collect_node_outbox") return { items: pending, more: false } as T;
          const acked = (args.sequences as number[] | undefined) ?? [];
          pending = pending.filter((entry) => !acked.includes(entry.seq));
          return {} as T;
        },
      }),
      deliver: async (input) => {
        if (full) throw new AgentMailError("store-full", "No room");
        await world.storage.sendAgentMail(
          { kind: "node", ...input.from, role: "agent", projectId: world.projectId, title: "w" },
          {
            requestId: input.requestId,
            toEnvironmentId: main.environmentId,
            toTabId: main.tabId,
            body: input.body,
          },
          { outboxItem: { nodeId: input.from.nodeId, seq: input.seq } },
        );
      },
    });
    remote.collectMail = (id, from) =>
      from ? collector.collectFrom(id as never, from) : collector.collect(id as never);
    const ask = () =>
      assertNoOutstandingDelegation(
        { storage: world.storage, coordinators: world.coordinator } as unknown as CommandContext,
        (item) => item.id === association.id,
      );
    try {
      await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
      // Mid-turn, a second request is still refused.
      await expect(ask()).rejects.toThrow("outstanding coordinator delegation");

      remote.tab = "idle";
      await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
      expect((await delegationState(world, association.id))?.state).toBe("running");
      await ask();
      expect((await delegationState(world, association.id))?.state).toBe("completed");
      await world.deliver();
      expect(world.wakes(main)).toBe(0);
      expect(pending).toHaveLength(1);

      // The new request is open and running before there is room.
      const second = await world.storage.coordinators.saveCoordinatorWorkflowAssociation({
        ...association,
        id: "remote-second",
        requestId: "second-request",
      });
      await world.storage.coordinators.openCoordinatorDelegation(
        new WorkerTabCloseAdmission(),
        second.id,
        "startup-agent",
      );
      expect((await delegationState(world, second.id))?.earlierOutboxThrough).toBe(1);
      remote.tab = "working";

      full = false;
      await collector.collect("bk_leaf" as never);
      await world.coordinator.reconcileWorkerDelegations();
      await world.deliver();
      // The late report is the first request's wake; it does not wait for the second turn.
      expect(pending).toEqual([]);
      expect(world.received(main)).toHaveLength(1);
      expect(world.received(main)[0]).toContain("Tests pass.");
      expect((await delegationState(world, second.id))?.state).toBe("running");

      // Nor does it answer the second request, whose silent end is told.
      await world.finishTurn(main);
      await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
      remote.tab = "idle";
      await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
      await world.deliver();
      expect((await delegationState(world, second.id))?.wakeKind).toBe("notice");
      expect(world.received(main)).toHaveLength(2);
      expect(world.received(main)[1]).toContain("without sending a report");
    } finally {
      collector.dispose();
    }
  });

  test("a follow-up admitted while collecting outbox mail invalidates the idle outcome", async () => {
    const { world, remote, main, association } = await remoteWorld();
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    remote.tab = "idle";
    let release!: () => void;
    let collecting!: () => void;
    const started = new Promise<void>((resolve) => {
      collecting = resolve;
    });
    remote.collectMail = async () => {
      collecting();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return true;
    };
    const settling = world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    await started;
    // Admission uses a new identity even within the same clock millisecond.
    await world.storage.withAgentMailWorkerAdmission("node:bk_leaf:leaf-env", async () => {
      world.coordinator.noteRemoteRequest(association.id);
      remote.tab = "working";
    });
    release();
    await settling;
    expect((await delegationState(world, association.id))?.state).toBe("running");
    expect(world.wakes(main)).toBe(0);
    remote.collectMail = async () => true;
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    remote.tab = "idle";
    await world.coordinator.settleRemoteWorker("bk_leaf", "leaf-env");
    await world.deliver();
    expect((await delegationState(world, association.id))?.state).toBe("completed");
    expect(world.wakes(main)).toBe(1);
  });

  test("a local turn end never settles a remote delegation with the same environment ID", async () => {
    const { world, association } = await remoteWorld();
    await world.coordinator.settleWorkerDelegations({
      environmentId: "leaf-env",
      tabId: "startup-agent",
      state: "completed",
    });
    expect((await delegationState(world, association.id))?.state).toBe("running");
  });
});

describe("a remote worker's turn end, from its node's event to the wake", () => {
  const REPORT = "Finished: tests pass.";
  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  /** The production bridge and settlement; only the timers and the leaf are stand-ins. */
  async function bridgedWorld() {
    const fixture = await remoteWorld();
    const { world, main, association } = fixture;
    const due: Array<{ callback: () => void; ms: number }> = [];
    let settling: Promise<unknown> = Promise.resolve();
    let listener!: (event: string, payload: unknown, nodeId: string) => void;
    const stop = bridgeRemoteCoordinatorEvents({
      onNodeEvent: (next) => {
        listener = next;
        return () => undefined;
      },
      settleRemoteWorker: (...args) => {
        const settled = world.coordinator.settleRemoteWorker(...args);
        settling = settled;
        return settled;
      },
      noteRemoteWorkflowChange: () => undefined,
      timers: {
        setTimeout: (callback, ms) => due.push({ callback, ms }),
        clearTimeout: () => undefined,
      },
    });
    stops.push(stop);
    const askedAt = Date.parse((await delegationState(world, association.id))!.requestedAt);
    return {
      ...fixture,
      due,
      /** The clock, in milliseconds since the coordinator asked. */
      at: (ms: number) => setSystemTime(new Date(askedAt + ms)),
      turn: (completed: boolean) =>
        listener(
          nodeWorkerTurnChangedEvent.name,
          { environmentId: "leaf-env", ...(completed ? { completedTabId: "startup-agent" } : {}) },
          "bk_leaf",
        ),
      changed: () =>
        listener(RESOURCE_CHANGED_EVENT, { resource: "environment", id: "leaf-env" }, "bk_leaf"),
      /** Run what is scheduled now, and deliver what that released. */
      fire: async () => {
        for (const { callback } of due.splice(0)) callback();
        await settling;
        await Promise.resolve();
        await world.deliver();
      },
      report: (requestId: string, body: string) =>
        world.storage.sendAgentMail(
          {
            kind: "node",
            nodeId: "bk_leaf",
            nodeName: "Build box",
            role: "agent",
            projectId: world.projectId,
            environmentId: "leaf-env",
            tabId: "startup-agent",
            title: "remote-worker",
          },
          { requestId, toEnvironmentId: main.environmentId, toTabId: main.tabId, body },
        ),
    };
  }
  test("a worker that resumes before the read still delivers its report, once", async () => {
    const { world, main, association, remote, at, turn, fire, report } = await bridgedWorld();
    at(20_000);
    await report("report", REPORT);
    turn(true);
    turn(false);
    remote.tab = "working";
    await fire();
    expect(await delegationState(world, association.id)).toMatchObject({
      state: "completed",
      wakeKind: "report",
    });
    expect(world.received(main)).toEqual([REPORT]);

    remote.tab = "idle";
    turn(true);
    await fire();
    expect(world.wakes(main)).toBe(1);
  });

  test("a worker that resumes without having reported stays open, and its progress mail held", async () => {
    const { world, main, association, remote, at, turn, changed, fire, report } =
      await bridgedWorld();
    at(20_000);
    turn(true);
    turn(false);
    remote.tab = "working";
    await fire();
    expect((await delegationState(world, association.id))?.state).toBe("running");
    // Sent in the next turn, so the completed one does not release it.
    await report("progress", "Still going.");
    changed();
    await fire();
    expect((await delegationState(world, association.id))?.state).toBe("running");
    expect(world.wakes(main)).toBe(0);
  });

  test("a turn completed before a follow-up request does not answer it", async () => {
    const { world, main, association, remote, at, turn, fire, report } = await bridgedWorld();
    at(20_000);
    await report("report", REPORT);
    turn(true);
    world.coordinator.noteRemoteRequest(association.id);
    remote.tab = "working";
    await fire();
    expect((await delegationState(world, association.id))?.state).toBe("running");
    expect(world.wakes(main)).toBe(0);
  });

  test("a quick answer inside the start grace is delivered on its turn's end", async () => {
    const { world, main, remote, due, at, turn, fire, report } = await bridgedWorld();
    at(5_000);
    remote.tab = "idle";
    await report("report", REPORT);
    turn(true);
    await fire();
    expect(world.received(main)).toEqual([REPORT]);
    expect(due).toEqual([]);
  });

  test("a node that does not say a turn completed is looked at once more when the grace ends", async () => {
    const { world, main, association, remote, due, at, changed, fire, report } =
      await bridgedWorld();
    at(5_000);
    remote.tab = "idle";
    await report("report", REPORT);
    changed();
    await fire();
    expect((await delegationState(world, association.id))?.state).toBe("running");
    expect(due.map(({ ms }) => ms)).toEqual([10_000]);
    at(15_000);
    await fire();
    expect(world.received(main)).toEqual([REPORT]);
    expect(due).toEqual([]);
  });
});

describe("remote workflow status wakes", () => {
  test("a build pipeline on a leaf wakes the coordinator with calls that name the node", async () => {
    const { world, remote, main } = await remoteWorld();
    await world.storage.coordinators.saveCoordinatorWorkflowAssociation({
      id: "remote-build",
      projectId: world.projectId,
      coordinatorId: world.coordinatorId,
      conversationId: main.conversationId!,
      kind: "build-pipeline",
      resourceId: "pipeline-9",
      nodeId: "bk_leaf",
      requestId: "build-remote",
      createdAt: new Date().toISOString(),
    });
    remote.workflows.set("pipeline-9", {
      snapshot: {
        id: "pipeline-9",
        environmentId: "leaf-env",
        phase: "complete",
        verificationResult: "pass",
        taskTitle: "Fix the parser",
      },
      revision: 3,
      updatedAt: new Date().toISOString(),
    });

    await world.coordinator.statusWakes.observeWorkflow("build-pipeline", "pipeline-9", "bk_leaf");
    await world.deliver();

    const [notice] = world.carriers(main).flat();
    expect(notice?.notice).toMatchObject({ state: "completed", tone: "success" });
    expect(notice?.body).toContain("Runs on Build box (nodeId bk_leaf).");
    expect(notice?.body).toContain(
      'get_build_pipeline { "nodeId": "bk_leaf", "pipelineId": "pipeline-9" }',
    );
    expect(notice?.subject).toContain("remote-worker on Build box");
    // The same ID on this node is a different workflow.
    await world.coordinator.statusWakes.observeWorkflow("build-pipeline", "pipeline-9");
    await world.deliver();
    expect(world.wakes(main)).toBe(1);
  });

  test("statusOnNode names the node in every suggested call", () => {
    const status = statusOnNode(
      {
        key: "k",
        state: "ready",
        tone: "attention",
        terminal: false,
        headline: "is ready",
        details: ["3 findings"],
        tools: [
          'get_multi_review { "workflowId": "w" }',
          'address_multi_review { "workflowId": "w" }',
        ],
        mode: "settled",
      },
      "bk_leaf",
      "Build box",
    );
    expect(status.tools).toEqual([
      'get_multi_review { "nodeId": "bk_leaf", "workflowId": "w" }',
      'address_multi_review { "nodeId": "bk_leaf", "workflowId": "w" }',
    ]);
    expect(status.details[0]).toBe("Runs on Build box (nodeId bk_leaf).");
  });
});

for (const outcome of [
  "missing",
  "failed",
  "cancelled",
  "complete",
  "unavailable",
  "provisioned",
] as const) {
  test(`background reconciliation resolves remote creation provenance: ${outcome}`, async () => {
    const { world, remote, main } = await remoteWorld();
    const config = await world.storage.loadConfig();
    await world.storage.updateGlobalConfig({
      ...config.global,
      agentMessaging: {
        ...normalizeAgentMessagingSettings(config.global.agentMessaging),
        coordinatorStatusWakes: "off",
      },
    });
    const association = await world.storage.coordinators.saveCoordinatorWorkflowAssociation({
      id: "background-origin",
      projectId: world.projectId,
      coordinatorId: world.coordinatorId,
      conversationId: main.conversationId!,
      kind: "build-pipeline",
      resourceId: "background-build",
      nodeId: "bk_leaf",
      requestId: "background-build",
      createsEnvironment: true,
      // A delivered terminal notice must not prevent origin reconciliation.
      terminalNotifiedAt: new Date().toISOString(),
      createdAt: "2026-10-01T00:00:00.000Z",
    });
    if (outcome === "unavailable") remote.available = false;
    else if (outcome !== "missing")
      remote.workflows.set("background-build", {
        snapshot: {
          id: "background-build",
          coordinatorLaunchId: association.id,
          phase: outcome === "provisioned" ? "complete" : outcome,
          ...(outcome === "provisioned" ? { environmentId: "created-on-leaf" } : {}),
        },
        revision: 2,
        updatedAt: new Date().toISOString(),
      });
    await world.coordinator.statusWakes.reconcile();
    const updated = (
      await world.storage.coordinators.listCoordinatorWorkflowAssociations(world.projectId)
    ).find((record) => record.id === association.id)!;
    if (outcome === "provisioned") {
      expect(updated.createdEnvironmentId).toBe("created-on-leaf");
      expect(updated.environmentCreationSettledAt).toBeUndefined();
    } else {
      expect(updated.createdEnvironmentId).toBeUndefined();
      expect(Boolean(updated.environmentCreationSettledAt)).toBe(outcome !== "unavailable");
    }
  });
}

test("an explicitly restarted remote admission can provision after its earlier no-environment failure settled", async () => {
  const { world, remote, main } = await remoteWorld();
  const launch = await world.storage.coordinators.saveCoordinatorWorkflowAssociation({
    id: "restart-origin",
    projectId: world.projectId,
    coordinatorId: world.coordinatorId,
    conversationId: main.conversationId!,
    kind: "build-pipeline",
    resourceId: "restart-build",
    nodeId: "bk_leaf",
    requestId: "restart-build",
    createsEnvironment: true,
    environmentCreationSettledAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
    // The restart's normal bookkeeping has cleared terminalNotifiedAt.
  });
  remote.workflows.set("restart-build", {
    snapshot: { coordinatorLaunchId: launch.id, phase: "creating-environment" },
    revision: 2,
  });
  await world.coordinator.statusWakes.reconcile();
  let receipt = (
    await world.storage.coordinators.listCoordinatorWorkflowAssociations(world.projectId)
  ).find((row) => row.id === launch.id)!;
  expect(receipt.environmentCreationSettledAt).toBeUndefined();
  remote.workflows.set("restart-build", {
    snapshot: {
      coordinatorLaunchId: launch.id,
      phase: "starting-environment",
      environmentId: "created-after-restart",
    },
    revision: 3,
  });
  await world.coordinator.statusWakes.reconcile();
  receipt = (
    await world.storage.coordinators.listCoordinatorWorkflowAssociations(world.projectId)
  ).find((row) => row.id === launch.id)!;
  expect(receipt.createdEnvironmentId).toBe("created-after-restart");
});
