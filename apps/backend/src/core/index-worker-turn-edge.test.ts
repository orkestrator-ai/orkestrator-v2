/**
 * A worker's turn can end while its background commands still run. Its bridge
 * then keeps reporting `working` and only adds `readyForInput`, so there is no
 * `working → idle` transition to see: on 2026-12-29 a worker's report stayed
 * held for minutes because of that, until the 60 s sweep. These tests drive the
 * production observer and wiring with exactly those readings.
 */
import { expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { OrkestratorBackend } from "./index.js";
import { nodeWorkerTurnChangedEvent } from "@orkestrator/protocol/contract/domains/events";
import type { PersistedNativeAgentSession } from "./native-agent/service-shared.js";

type SessionInput = { key?: string; owner?: "environment" | "coordinator" };
type Reading = { state: "working" | "waiting" | "idle"; ready?: boolean };

async function withBackend(
  run: (input: {
    read: (reading: Reading, session?: SessionInput) => Promise<void>;
    calls: string[];
    /** Turn changes announced to the command nodes that control this one. */
    announced: unknown[];
    holdGoal: (value: boolean) => void;
    controlledByNode: (value: boolean) => void;
    /** Whether a coordinator request for the tab still waits for a turn. */
    requestPending: (value: boolean) => void;
  }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-worker-turn-edge-"));
  const announced: unknown[] = [];
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: (event: string, payload: unknown) => {
      if (event === nodeWorkerTurnChangedEvent.name) announced.push(payload);
    },
  });
  const internal = backend as unknown as {
    nativeAgents: {
      launches: { recordActivity: (...args: unknown[]) => Promise<unknown> };
      goals: { holdsTurnEnd: (key: string) => boolean };
    };
    coordinators: {
      settleWorkerDelegations: (input: { tabId?: string }) => Promise<void>;
      noteWorkerTurnRan: (input: { tabId: string }) => Promise<void>;
      noteWorkerActivity: () => Promise<void>;
    };
    nodes: { listControllers: () => unknown[] };
    agentMail: { drainInjects: () => Promise<void> };
    context: {
      storage: {
        recordNativeAgentActivityTurn: () => Promise<void>;
        recordEnvironmentSessionCompletion: () => Promise<void>;
        hasUndeliveredCoordinatorRequest: () => Promise<boolean>;
      };
    };
  };
  const calls: string[] = [];
  let controlled = false;
  let pending = false;
  const spies = [
    spyOn(internal.coordinators, "settleWorkerDelegations").mockImplementation(async (input) => {
      calls.push(`settle:${input.tabId}`);
    }),
    spyOn(internal.coordinators, "noteWorkerTurnRan").mockImplementation(async (input) => {
      calls.push(`ran:${input.tabId}`);
    }),
    // The transition path has its own tests; only the turn edges count here.
    spyOn(internal.coordinators, "noteWorkerActivity").mockResolvedValue(undefined),
    spyOn(internal.nodes, "listControllers").mockImplementation(() => (controlled ? [{}] : [])),
    spyOn(internal.agentMail, "drainInjects").mockImplementation(async () => {
      calls.push("drain");
    }),
    spyOn(internal.context.storage, "recordNativeAgentActivityTurn").mockResolvedValue(undefined),
    spyOn(internal.context.storage, "recordEnvironmentSessionCompletion").mockResolvedValue(
      undefined,
    ),
    spyOn(internal.context.storage, "hasUndeliveredCoordinatorRequest").mockImplementation(
      async () => pending,
    ),
  ];
  let goal = false;
  const goals = spyOn(internal.nativeAgents.goals, "holdsTurnEnd").mockImplementation(() => goal);
  const read = async (
    { state, ready }: Reading,
    { key = "env-env-1:tab-1", owner = "environment" }: SessionInput = {},
  ) => {
    const session = {
      key: `session:${key}`,
      environmentId: "env-1",
      agent: "claude",
      logicalSessionKey: key,
      providerSessionId: "provider-1",
    } as unknown as PersistedNativeAgentSession;
    // `completionPending` true: a continuation is owed, so nothing else rings.
    await internal.nativeAgents.launches.recordActivity(
      new Map(),
      session,
      state,
      false,
      owner,
      ready,
      undefined,
      ready ? true : undefined,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  try {
    await run({
      read,
      calls,
      announced,
      holdGoal: (value) => (goal = value),
      controlledByNode: (value) => (controlled = value),
      requestPending: (value) => (pending = value),
    });
  } finally {
    for (const spy of [...spies, goals]) spy.mockRestore();
    try {
      await backend.shutdown();
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }
}

/** A completed turn is announced once the store has been read. */
async function waitForCount(items: unknown[], count: number): Promise<void> {
  for (let waited = 0; items.length < count && waited < 2_000; waited += 5) await Bun.sleep(5);
  expect(items).toHaveLength(count);
}

const ENDED = ["ran:tab-1", "settle:tab-1", "drain"];

test("a turn that ends with background work running settles its delegation, then drains, once", async () => {
  await withBackend(async ({ read, calls }) => {
    await read({ state: "working" });
    expect(calls).toEqual([]);
    await read({ state: "working", ready: true });
    expect(calls).toEqual(ENDED);
    // The bridge repeats the same reading for as long as the command runs.
    await read({ state: "working", ready: true });
    await read({ state: "working", ready: true });
    expect(calls).toEqual(ENDED);
  });
});

test("a worker that resumes by itself settles nothing until that turn ends too", async () => {
  await withBackend(async ({ read, calls }) => {
    await read({ state: "working" });
    await read({ state: "working", ready: true });
    await read({ state: "working" });
    expect(calls).toEqual([...ENDED, "ran:tab-1"]);
    await read({ state: "working", ready: true });
    expect(calls).toEqual([...ENDED, "ran:tab-1", ...ENDED]);
  });
});

test("a turn that ends straight after an answered prompt settles too", async () => {
  await withBackend(async ({ read, calls }) => {
    await read({ state: "waiting" });
    await read({ state: "working", ready: true });
    expect(calls.filter((call) => call === "settle:tab-1")).toHaveLength(1);
  });
});

test("the first reading after a restart is not a turn that ended here", async () => {
  await withBackend(async ({ read, calls }) => {
    await read({ state: "working", ready: true });
    expect(calls).toEqual([]);
  });
});

test("a turn its goal loop will follow up settles nothing", async () => {
  await withBackend(async ({ read, calls, holdGoal }) => {
    holdGoal(true);
    await read({ state: "working" });
    await read({ state: "working", ready: true });
    expect(calls).toEqual(["ran:tab-1"]);
  });
});

test("a coordinator's own turn and a workflow's session settle nothing", async () => {
  await withBackend(async ({ read, calls }) => {
    for (const session of [
      { key: "coordinator:one", owner: "coordinator" as const },
      { key: "workflow:one" },
    ]) {
      await read({ state: "working" }, session);
      await read({ state: "working", ready: true }, session);
    }
    expect(calls).toEqual([]);
  });
});

test("the command nodes that control this one are told of the turn change, and nobody else", async () => {
  await withBackend(async ({ read, announced, controlledByNode }) => {
    await read({ state: "working" });
    await read({ state: "working", ready: true });
    expect(announced).toEqual([]);
    controlledByNode(true);
    await read({ state: "working" });
    expect(announced).toEqual([{ environmentId: "env-1" }]);
    await read({ state: "working", ready: true });
    await waitForCount(announced, 2);
    expect(announced[1]).toEqual({ environmentId: "env-1", completedTabId: "tab-1" });
    // An ordinary turn end says so too.
    await read({ state: "working" });
    await read({ state: "idle" });
    await waitForCount(announced, 4);
    expect(announced[3]).toEqual({ environmentId: "env-1", completedTabId: "tab-1" });
  });
});

test("command nodes are not told a turn completed while a request or a goal still follows it", async () => {
  await withBackend(async ({ read, announced, controlledByNode, holdGoal, requestPending }) => {
    controlledByNode(true);
    requestPending(true);
    await read({ state: "working" });
    await read({ state: "working", ready: true });
    await waitForCount(announced, 1);
    requestPending(false);
    holdGoal(true);
    await read({ state: "working" });
    await read({ state: "working", ready: true });
    await waitForCount(announced, 3);
    expect(announced).toEqual(Array.from({ length: 3 }, () => ({ environmentId: "env-1" })));
  });
});
