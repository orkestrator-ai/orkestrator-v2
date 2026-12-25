import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { relayedNodeEventName } from "@orkestrator/protocol/node-events";
import type { BackendId } from "@orkestrator/protocol/federation";
import { invoke } from "@/lib/native/backend";
import { listen } from "@/lib/native/events";
import { resetNodeEventsForTests } from "@/lib/federation/node-events";
import {
  NODE_ACTION_REQUESTS_CHANGED_EVENT,
  watchActionRequests,
  type ActionQueueSnapshot,
  type ActionRequestTimers,
} from "./action-requests";
import { portalStore } from "./portal-store";

const initial = portalStore.getState();
const leaf = "bk_build" as BackendId;
const command = "bk_desk" as BackendId;
const invokeMock = invoke as unknown as ReturnType<typeof mock>;
const listenMock = listen as unknown as ReturnType<typeof mock>;
const handlers = new Map<string, Set<(event: { payload: unknown }) => void>>();
const target = { nodeId: leaf, nodeName: "Build", environmentId: "e" };
const row = (requestId: string, extra: Record<string, unknown> = {}) => ({
  requestId,
  kind: "delete-environment",
  state: "pending",
  targets: [target],
  ...extra,
});

let local: () => Promise<unknown>;
let remote: () => Promise<unknown>;
let connected: boolean;
let listed: boolean;
let watcher: ReturnType<typeof watchActionRequests> | null = null;
let snapshots: ActionQueueSnapshot[];
let timers: { ms: number; run: () => void; cleared: boolean }[];
let clock: number;

const fakeTimers: ActionRequestTimers = {
  set: (run, ms) => {
    timers.push({ ms, run, cleared: false });
    return timers.length as unknown as ReturnType<typeof setTimeout>;
  },
  clear: (handle) => {
    const timer = handle === undefined ? undefined : timers[Number(handle) - 1];
    if (timer) timer.cleared = true;
  },
  now: () => clock,
};

const empty: ActionQueueSnapshot = { pending: [], answering: new Set(), notices: [] };
const last = () => snapshots.at(-1) ?? empty;
const ids = () => last().pending.map((entry) => `${entry.owner ?? "command"}/${entry.requestId}`);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await settle();
  expect(check()).toBe(true);
}

function relay(kind: "event" | "resync" = "event") {
  for (const fn of handlers.get(relayedNodeEventName(leaf)) ?? [])
    fn({ payload: { nodeId: leaf, kind, event: NODE_ACTION_REQUESTS_CHANGED_EVENT, payload: {} } });
}

async function start() {
  await portalStore.refresh();
  watcher = watchActionRequests((snapshot) => snapshots.push(snapshot), fakeTimers);
}

beforeEach(() => {
  connected = true;
  listed = true;
  snapshots = [];
  timers = [];
  clock = Date.parse("2026-01-01T12:00:00Z");
  local = async () => [];
  remote = async () => [];
  listenMock.mockImplementation(async (name: string, handler) => {
    const listeners = handlers.get(name) ?? new Set();
    listeners.add(handler);
    handlers.set(name, listeners);
    return () => listeners.delete(handler);
  });
  invokeMock.mockImplementation(async (name: string, input: Record<string, unknown>) => {
    if (name === "get_node_status") return { mode: "command", nodeId: command };
    if (name === "get_node_summaries")
      return {
        selfId: command,
        nodes: listed
          ? [
              {
                nodeId: leaf,
                available: connected,
                view: { displayName: "Build Mac", connection: { state: "connected" } },
                projects: [],
                environments: [],
              },
            ]
          : [],
      };
    if (name === "watch_node_events") return { perNodeEvents: true, renewed: false };
    if (name === "list_node_action_requests") return local();
    if (name === "invoke_on_node" && input.command === "list_node_action_requests")
      return { outcome: "ok", result: await remote() };
    return undefined;
  });
});

afterEach(() => {
  watcher?.stop();
  watcher = null;
  resetNodeEventsForTests();
  portalStore.store.setState(initial, true);
  handlers.clear();
  listenMock.mockReset().mockImplementation(async () => () => {});
  invokeMock.mockReset().mockResolvedValue(undefined);
});

test("one owner's valid rows are published beside notices for rows it cannot review", async () => {
  remote = async () => [
    row("valid"),
    row("newer", { kind: "launch-rocket" }),
    row("no-targets", { targets: undefined }),
    row("bad-agents", { kind: "update-agents-md", agentsMd: { changes: "add" } }),
    { kind: "delete-environment" },
  ];
  local = async () => [row("command")];
  await start();
  await until(() => ids().includes("bk_build/valid") && ids().includes("command/command"));
  expect(ids().sort()).toEqual(["bk_build/valid", "command/command"]);
  expect(last().notices).toEqual([
    {
      requestId: "newer",
      kind: "launch-rocket",
      problem: "unsupported",
      owner: leaf,
      ownerName: "Build Mac",
    },
    {
      requestId: "no-targets",
      kind: "delete-environment",
      problem: "invalid",
      owner: leaf,
      ownerName: "Build Mac",
    },
    {
      requestId: "bad-agents",
      kind: "update-agents-md",
      problem: "invalid",
      owner: leaf,
      ownerName: "Build Mac",
    },
  ]);
});

test("a failed read retries with backoff, resets after a success and stops with the watcher", async () => {
  let fail = true;
  local = async () => {
    if (fail) throw new Error("offline");
    return [row("late")];
  };
  await start();
  await until(() => timers.length === 1);
  for (const expected of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    const timer = timers.at(-1)!;
    expect(timer.ms).toBe(expected);
    timer.run();
    await until(() => timers.at(-1) !== timer);
  }
  // A malformed answer counts as a failed read too.
  local = async () => ({ not: "a list" });
  timers.at(-1)!.run();
  await until(() => timers.length === 10);
  expect(timers.at(-1)!.ms).toBe(60000);
  fail = false;
  local = async () => [row("late")];
  timers.at(-1)!.run();
  await until(() => ids().includes("command/late"));
  // The next failure starts again from a second.
  fail = true;
  local = async () => {
    throw new Error("offline");
  };
  watcher!.refresh({});
  await until(() => timers.length === 11);
  expect(timers.at(-1)!.ms).toBe(1000);
  // An explicit refresh replaces a scheduled retry; stopping clears it.
  watcher!.refresh({});
  expect(timers[10]!.cleared).toBe(true);
  await until(() => timers.length === 12);
  watcher!.stop();
  expect(timers[11]!.cleared).toBe(true);
  expect(ids()).toEqual(["command/late"]);
});

test("a disconnected owner keeps its requests; one that leaves the fleet takes them", async () => {
  remote = async () => [row("kept")];
  await start();
  await until(() => ids().includes("bk_build/kept"));
  connected = false;
  await portalStore.refresh();
  expect(watcher!.ownerUnavailable(leaf)).toBe(true);
  expect(ids()).toEqual(["bk_build/kept"]);
  connected = true;
  remote = async () => [row("kept"), row("new")];
  await portalStore.refresh();
  await until(() => ids().length === 2);
  expect(watcher!.ownerUnavailable(leaf)).toBe(false);
  listed = false;
  await portalStore.refresh();
  await until(() => ids().length === 0);
});

test("a decision that ends while its owner is disconnected is not offered again until a fresh read", async () => {
  remote = async () => [row("decided")];
  await start();
  await until(() => ids().includes("bk_build/decided"));
  const decision = watcher!.dismiss({ owner: leaf, requestId: "decided" })!;
  expect(ids()).toEqual([]);
  expect(Array.from(last().answering)).toEqual([JSON.stringify([leaf, "decided"])]);
  connected = false;
  await portalStore.refresh();
  decision.finish();
  expect(ids()).toEqual([]);
  expect(last().answering.size).toBe(0);
  // Back online: the owner's list is the answer, here still pending.
  connected = true;
  await portalStore.refresh();
  await until(() => ids().includes("bk_build/decided"));
});

test("a late read from before a disconnect cannot replace the retained snapshot", async () => {
  remote = async () => [row("first")];
  await start();
  await until(() => ids().includes("bk_build/first"));
  const slow = Promise.withResolvers<unknown>();
  let reads = 0;
  remote = () => {
    reads++;
    return slow.promise;
  };
  relay();
  await until(() => reads === 1);
  connected = false;
  await portalStore.refresh();
  slow.resolve([]);
  await settle();
  expect(ids()).toEqual(["bk_build/first"]);
});

/** A request whose owner takes a decision for `ms` more. */
const expiring = (requestId: string, ms: number) =>
  row(requestId, { expiresAt: new Date(clock + ms).toISOString() });
/** Let `ms` pass, then run the timer that is due. */
function pass(ms: number) {
  clock += ms;
  const timer = timers.at(-1)!;
  expect(timer).toMatchObject({ ms, cleared: false });
  timer.run();
}

test("a request leaves the queue at its deadline, although nothing announces it", async () => {
  local = async () => [expiring("soon", 5_000), expiring("later", 600_000), row("undated")];
  await start();
  await until(() => ids().length === 3);
  local = async () => [row("undated")];
  pass(5_000);
  // Dropped before the owner answers, then the owner's list is read again.
  expect(ids()).toEqual(["command/later", "command/undated"]);
  await until(() => ids().length === 1);
  expect(ids()).toEqual(["command/undated"]);
});

test("stopping the watcher clears its expiry timer", async () => {
  local = async () => [expiring("soon", 5_000)];
  await start();
  await until(() => ids().length === 1);
  watcher!.stop();
  expect(timers.every((timer) => timer.cleared)).toBe(true);
});

test("a disconnected owner's requests expire too", async () => {
  remote = async () => [expiring("kept", 90_000)];
  await start();
  await until(() => ids().length === 1);
  connected = false;
  await portalStore.refresh();
  // Looked at every minute at least, so time spent asleep counts.
  pass(60_000);
  expect(ids()).toEqual(["bk_build/kept"]);
  pass(30_000);
  expect(ids()).toEqual([]);
});

test("an expired request gets no decision, even before its timer runs", async () => {
  local = async () => [expiring("slept", 5_000), expiring("open", 600_000)];
  await start();
  await until(() => ids().length === 2);
  clock += 60_000;
  expect(watcher!.dismiss({ requestId: "slept" })).toBeUndefined();
  expect(ids()).toEqual(["command/open"]);
  expect(watcher!.dismiss({ requestId: "open" })).toBeDefined();
});

test("an owner whose clock is behind keeps its request until it stops listing it", async () => {
  const late = expiring("late", -5_000);
  local = async () => [late];
  await start();
  await until(() => ids().length === 1);
  const before = timers.length;
  // It asks again each minute: one timer when it wakes, one after the answer.
  pass(60_000);
  await until(() => timers.length === before + 2);
  expect(ids()).toEqual(["command/late"]);
  local = async () => [];
  pass(60_000);
  await until(() => ids().length === 0);
  expect(timers.every((timer) => timer.cleared)).toBe(true);
});
