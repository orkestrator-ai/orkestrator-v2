import { afterEach, beforeEach, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { readCoordinatorFor, resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import {
  installFakeReadCoordinator,
  type FakeReadEnvironment,
} from "@/lib/testing/read-coordinator";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { getWindowScope, resetWindowScopeForTests } from "./app-window-scope";
import { invokeInScope } from "./scope-transport";

const POLL_MS = 5_000;
const WINDOW_MS = 40_000;

let reads: FakeReadEnvironment;
let hostReads: number[];
let failing: boolean;

function sample() {
  return { cpuPercent: 10, ramPercent: 10, gpuPercent: null, diskPercent: 10, sampledAt: "t" };
}

beforeEach(() => {
  hostReads = [];
  failing = false;
  resetReadCoordinatorForTests();
  resetWindowScopeForTests(
    new FakeNodeClient({
      invoke: {
        get_system_usage: () => {
          hostReads.push(reads.clock.now());
          if (failing) throw new Error("node-unavailable");
          return sample();
        },
      },
    }),
  );
  reads = installFakeReadCoordinator({ random: () => 0 });
});

afterEach(() => {
  resetReadCoordinatorForTests();
  resetWindowScopeForTests();
});

/**
 * A host poll that opted into reachability evidence (as `useSystemUsage`'s
 * shared read does), reading through `invokeInScope` as a leaf's does.
 */
function subscribeHostPoll() {
  const scope = getWindowScope().commandScope();
  const coordinator = readCoordinatorFor(scope);
  coordinator.setDisconnected(true);
  const handle = coordinator.subscribe({
    key: { resource: "system-usage", target: "scope-transport-test" },
    demand: { intervalMs: POLL_MS },
    pollAfterSuccessMs: WINDOW_MS,
    read: () => invokeInScope(scope, "get_system_usage"),
  });
  return { scope, handle };
}

test("during an outage, a node's own successful host reads keep renewing its poll window", async () => {
  const { scope, handle } = subscribeHostPoll();
  try {
    await reads.clock.advance(POLL_MS * 2);
    expect(hostReads).toEqual([]);

    // One answer from this node opens the window; each polled answer renews it.
    await invokeInScope(scope, "get_system_usage");
    await reads.clock.advance(WINDOW_MS * 3);
    const last = hostReads.at(-1)!;
    expect(last).toBeGreaterThan(POLL_MS * 2 + WINDOW_MS * 2);
    expect(hostReads.length).toBeGreaterThan((WINDOW_MS * 3) / POLL_MS - 1);
  } finally {
    handle.dispose();
  }
});

test("failed host reads let the window expire, and polling stays paused", async () => {
  const { scope, handle } = subscribeHostPoll();
  try {
    await invokeInScope(scope, "get_system_usage");
    await reads.clock.advance(POLL_MS * 2);
    failing = true;
    const failedFrom = reads.clock.now();
    await reads.clock.advance(WINDOW_MS + POLL_MS);
    const count = hostReads.length;
    // Nothing read after the last successful answer's window ended.
    expect(hostReads.every((at) => at <= failedFrom + WINDOW_MS)).toBe(true);
    await reads.clock.advance(WINDOW_MS * 3);
    expect(hostReads).toHaveLength(count);
    expect(reads.clock.pending).toBe(0);
  } finally {
    handle.dispose();
  }
});

test("another node's successful read does not renew this node's window", async () => {
  const { handle } = subscribeHostPoll();
  const leaf = getWindowScope().open({
    role: "leaf",
    client: new FakeNodeClient({
      nodeId: "bk_other" as BackendId,
      invoke: { get_projects: [] },
    }),
  });
  try {
    readCoordinatorFor(leaf);
    await invokeInScope(leaf, "get_projects");
    await reads.clock.advance(WINDOW_MS);
    expect(hostReads).toEqual([]);
  } finally {
    handle.dispose();
    leaf.dispose();
  }
});
