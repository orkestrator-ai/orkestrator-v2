import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { getWindowScope, resetWindowScopeForTests } from "@/lib/node-scope/app-window-scope";
import { invokeInScope } from "@/lib/node-scope/scope-transport";
import { getNodeConnectivity, setTransportDisconnected } from "@/lib/transport-connectivity";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { READ_RETRY_MAX_MS, resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import {
  FakeClock,
  flushMicrotasks,
  installFakeReadCoordinator,
  type FakeReadEnvironment,
} from "@/lib/testing/read-coordinator";
import {
  SYSTEM_USAGE_IDLE_STALE_AFTER_MS,
  SYSTEM_USAGE_STALE_AFTER_MS,
  USAGE_READ_TIMEOUT_MS,
  useEnvironmentProcessUsage,
  useSystemUsage,
  useMachineSystemUsage,
  type UsageView,
} from "./useSystemUsage";
import type { EnvironmentProcessUsageSnapshot, SystemUsageSnapshot } from "@/lib/backend";

import { portalStore } from "@/lib/portal/portal-store";
import type { BackendId } from "@orkestrator/protocol/federation";
import { resetNodeSystemUsageForTests } from "@/lib/federation/node-system-usage";

const nativeInvokeMock = nativeInvoke as ReturnType<typeof mock>;

/**
 * `get_nodes_system_usage` as a command node answers it: each machine's own
 * routed `get_system_usage`, settled on its own (network-bytes 2016).
 */
async function batchedUsage(args: Record<string, unknown>) {
  return {
    nodes: await Promise.all(
      (args.nodeIds as BackendId[]).map(async (nodeId) => {
        try {
          return { nodeId, usage: await portalStore.invokeOnNode(nodeId, "get_system_usage") };
        } catch (error) {
          return { nodeId, error: error instanceof Error ? error.message : String(error) };
        }
      }),
    ),
  };
}

let reads: FakeReadEnvironment;
let usageCalls: number[];
let processCalls: number[];
let nextUsage: () => Promise<unknown>;

async function advance(ms: number) {
  await act(async () => {
    await flushMicrotasks();
    await reads.clock.advance(ms);
  });
}

function sample(cpuPercent: number) {
  return {
    cpuPercent,
    ramPercent: 40,
    gpuPercent: null,
    diskPercent: 50,
    sampledAt: new Date(Date.UTC(2026, 8, 25, 10, 0, cpuPercent)).toISOString(),
  };
}

const views = new Map<string, UsageView<SystemUsageSnapshot>>();

function Meter({ id, intervalMs, active }: { id: string; intervalMs: number; active?: boolean }) {
  views.set(id, useSystemUsage({ intervalMs, active }));
  return null;
}

const processViews = new Map<string, UsageView<EnvironmentProcessUsageSnapshot>>();

function Processes({ intervalMs }: { intervalMs: number }) {
  processViews.set("processes", useEnvironmentProcessUsage({ intervalMs }));
  return null;
}

beforeEach(() => {
  reads = installFakeReadCoordinator();
  usageCalls = [];
  processCalls = [];
  views.clear();
  let cpu = 0;
  nextUsage = async () => sample((cpu += 1));
  nativeInvokeMock.mockReset();
  nativeInvokeMock.mockImplementation(async (command: string, args: Record<string, unknown>) => {
    if (command === "get_nodes_system_usage") return batchedUsage(args);
    if (command === "get_system_usage") {
      usageCalls.push(reads.clock.now());
      return nextUsage();
    }
    if (command === "get_environment_process_usage") {
      processCalls.push(reads.clock.now());
      return { environments: [], sampledAt: new Date().toISOString() };
    }
    return undefined;
  });
});

afterEach(() => {
  cleanup();
  resetNodeSystemUsageForTests();
  resetReadCoordinatorForTests();
  mock.restore();
});

describe("useSystemUsage", () => {
  test("a fresh transcript read restores shared host polling during a stream outage", async () => {
    const client = new FakeNodeClient({ invoke: { get_native_agent_projection: {} } });
    resetReadCoordinatorForTests();
    resetWindowScopeForTests(client);
    reads = installFakeReadCoordinator();
    const scope = getWindowScope().commandScope();
    const projection = () => invokeInScope(scope, "get_native_agent_projection");
    try {
      render(
        <>
          <Meter id="title" intervalMs={5_000} />
          <Meter id="tile" intervalMs={30_000} />
          <Processes intervalMs={5_000} />
        </>,
      );
      await advance(0);
      setTransportDisconnected("gateway-event-stream", true);
      await advance(45_000);
      expect(views.get("title")?.stale).toBe(true);
      expect(usageCalls).toEqual([0]);

      const clear = scope.prefetched.prime([
        { command: "get_native_agent_projection", args: {}, snapshot: {} },
      ]);
      await projection();
      clear();
      await expect(invokeInScope(scope, "get_missing")).rejects.toThrow();
      await advance(0);
      expect(usageCalls).toEqual([0]);

      await Promise.all([projection(), projection()]);
      await advance(0);
      expect(usageCalls).toEqual([0, 45_000]);
      expect(views.get("title")?.stale).toBe(false);
      expect(views.get("tile")?.sample?.cpuPercent).toBe(2);
      expect(getNodeConnectivity(scope).disconnected).toBe(true);
      await advance(5_000);
      expect(usageCalls).toEqual([0, 45_000, 50_000]);
      expect(processCalls).toEqual([0]);

      reads.document.setVisibility("hidden");
      await projection();
      await advance(15_000);
      expect(usageCalls).toHaveLength(3);
      reads.document.setVisibility("visible");
      await advance(0);
      expect(usageCalls.at(-1)).toBe(65_000);

      nextUsage = async () => {
        throw new Error("offline");
      };
      await advance(SYSTEM_USAGE_IDLE_STALE_AFTER_MS);
      expect(views.get("title")?.stale).toBe(true);
      const count = usageCalls.length;
      await advance(90_000);
      expect(usageCalls).toHaveLength(count);
      nextUsage = async () => sample(75);
      setTransportDisconnected("gateway-event-stream", false);
      await advance(2_000);
      expect(views.get("title")?.sample?.cpuPercent).toBe(75);
      expect(processCalls).toHaveLength(2);
    } finally {
      cleanup();
      resetReadCoordinatorForTests();
      resetWindowScopeForTests();
    }
  });

  test("a leaf scope's meter resumes on that leaf's own answers during its stream outage", async () => {
    // A leaf's coordinator runs on the real clock; drive it with a fake one.
    const clock = new FakeClock();
    const realSetTimeout = globalThis.setTimeout;
    const spies = [
      spyOn(performance, "now").mockImplementation(() => clock.now()),
      spyOn(globalThis, "setTimeout").mockImplementation(((
        callback: () => void,
        delayMs?: number,
      ) => clock.setTimeout(callback, delayMs ?? 0)) as unknown as typeof setTimeout),
      spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) =>
        clock.clearTimeout(handle)) as unknown as typeof clearTimeout),
    ];
    const leafCalls: number[] = [];
    let leafFails = false;
    const leaf = getWindowScope().open({
      role: "leaf",
      client: new FakeNodeClient({
        nodeId: "bk_leaf" as BackendId,
        invoke: {
          get_system_usage: () => {
            leafCalls.push(clock.now());
            if (leafFails) throw new Error("node-unavailable");
            return sample(60);
          },
          get_projects: [],
        },
      }),
    });
    const tick = (ms: number) =>
      act(async () => {
        await flushMicrotasks();
        await clock.advance(ms);
      });
    function LeafMeter() {
      views.set("leaf", useSystemUsage({ intervalMs: 5_000, scope: leaf }));
      return null;
    }
    const view = () => views.get("leaf")!;
    try {
      render(<LeafMeter />);
      await tick(0);
      expect(leafCalls).toEqual([0]);
      act(() => setTransportDisconnected("gateway-event-stream", true, leaf));
      await tick(45_000);
      expect(leafCalls).toEqual([0]);
      expect(view().stale).toBe(true);

      // Another node answering says nothing about this one.
      await invokeInScope(getWindowScope().commandScope(), "get_projects").catch(() => undefined);
      await tick(5_000);
      expect(leafCalls).toEqual([0]);

      // This leaf answers: its meter polls again and keeps itself going.
      await invokeInScope(leaf, "get_projects");
      await tick(0);
      expect(leafCalls).toEqual([0, 50_000]);
      await tick(SYSTEM_USAGE_IDLE_STALE_AFTER_MS * 2);
      expect(leafCalls.at(-1)).toBe(50_000 + SYSTEM_USAGE_IDLE_STALE_AFTER_MS * 2);
      expect(view().stale).toBe(false);
      expect(view().sample?.cpuPercent).toBe(60);
      expect(getNodeConnectivity(leaf).disconnected).toBe(true);
      // The command scope's coordinator was never involved.
      expect(usageCalls).toEqual([]);

      // Once its answers stop, the window lapses and the figure ages out.
      leafFails = true;
      await tick(SYSTEM_USAGE_IDLE_STALE_AFTER_MS + 5_000);
      const count = leafCalls.length;
      await tick(SYSTEM_USAGE_IDLE_STALE_AFTER_MS * 2);
      expect(leafCalls).toHaveLength(count);
      expect(view().stale).toBe(true);
    } finally {
      cleanup();
      for (const spy of spies) spy.mockRestore();
      expect(globalThis.setTimeout).toBe(realSetTimeout);
      leaf.dispose();
    }
  });

  test("title bar and popover combine into one read at the fastest cadence", async () => {
    const { rerender } = render(<Meter id="title" intervalMs={5_000} />);
    expect(usageCalls).toEqual([0]);
    await advance(10_000);
    expect(usageCalls).toEqual([0, 5_000, 10_000]);

    // Popover opens at 11 s: its 3 s demand wins; no extra read on open because
    // the shared sample is younger than the new cadence.
    await advance(1_000);
    rerender(
      <>
        <Meter id="title" intervalMs={5_000} />
        <Meter id="popover" intervalMs={3_000} />
      </>,
    );
    await advance(0);
    expect(usageCalls).toEqual([0, 5_000, 10_000]);
    expect(views.get("popover")?.sample?.cpuPercent).toBe(3);
    await advance(9_000);
    expect(usageCalls).toEqual([0, 5_000, 10_000, 14_000, 17_000, 20_000]);
    // Both consumers show the same sample: one physical read per window.
    expect(views.get("title")?.sampledAt).toBe(views.get("popover")?.sampledAt);

    // Closing the faster consumer restores the title bar's five seconds.
    rerender(<Meter id="title" intervalMs={5_000} />);
    await advance(15_000);
    expect(usageCalls).toEqual([0, 5_000, 10_000, 14_000, 17_000, 20_000, 25_000, 30_000, 35_000]);
  });

  test("an inactive consumer adds no demand", async () => {
    render(
      <>
        <Meter id="title" intervalMs={5_000} />
        <Meter id="popover" intervalMs={3_000} active={false} />
      </>,
    );
    await advance(10_000);
    expect(usageCalls).toEqual([0, 5_000, 10_000]);
    expect(views.get("popover")?.sample).toBeNull();
  });

  test("hidden documents read nothing; return reconciles once", async () => {
    render(
      <>
        <Meter id="title" intervalMs={5_000} />
        <Meter id="popover" intervalMs={3_000} />
      </>,
    );
    expect(usageCalls).toEqual([0]);
    act(() => reads.document.setVisibility("hidden"));
    await advance(120_000);
    expect(usageCalls).toEqual([0]);
    act(() => reads.document.setVisibility("visible"));
    // Focus arriving with visibility is coalesced into the same reconcile.
    act(() => reads.window.dispatch("focus"));
    await advance(2_000);
    expect(usageCalls).toHaveLength(2);
  });

  test("a failed refresh keeps the sample and its time; it becomes stale only by age", async () => {
    render(<Meter id="title" intervalMs={5_000} />);
    await advance(0);
    const first = views.get("title")!;
    expect(first.sample?.cpuPercent).toBe(1);
    expect(first.stale).toBe(false);

    nextUsage = async () => {
      throw new Error("backend unavailable");
    };
    await advance(5_000);
    const failed = views.get("title")!;
    expect(failed.failed).toBe(true);
    expect(failed.sampledAt).toBe(first.sampledAt);
    expect(failed.observedAt).toBe(first.observedAt);
    expect(failed.stale).toBe(false);

    await advance(SYSTEM_USAGE_STALE_AFTER_MS - 5_000 + 1);
    expect(views.get("title")!.stale).toBe(true);
    expect(views.get("title")!.sampledAt).toBe(first.sampledAt);
  });

  test("a malformed sample is a failed read, never a new measurement", async () => {
    nextUsage = async () => ({ cpuPercent: "high" });
    render(<Meter id="title" intervalMs={5_000} />);
    await advance(0);
    expect(views.get("title")!.sample).toBeNull();
    expect(views.get("title")!.failed).toBe(true);
  });

  test("a read that never answers fails on time and sends no more until it settles", async () => {
    let release!: (value: unknown) => void;
    nextUsage = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    render(<Meter id="title" intervalMs={5_000} />);
    await advance(USAGE_READ_TIMEOUT_MS - 1);
    expect(views.get("title")!.failed).toBe(false);
    await advance(1);
    expect(views.get("title")!.failed).toBe(true);

    // Retries fail without adding requests that could never be aborted.
    await advance(120_000);
    expect(usageCalls).toHaveLength(1);
    expect(views.get("title")!.failed).toBe(true);

    // The late answer describes the past, so it is dropped; the next retry is new.
    const stuck = release;
    nextUsage = async () => sample(42);
    stuck(sample(7));
    await advance(0);
    expect(views.get("title")!.sample).toBeNull();
    await advance(READ_RETRY_MAX_MS);
    expect(usageCalls.length).toBeGreaterThan(1);
    expect(views.get("title")!.sample?.cpuPercent).toBe(42);
    expect(views.get("title")!.failed).toBe(false);
  });

  test("the read's timer is released when the read answers", async () => {
    render(<Meter id="title" intervalMs={5_000} />);
    await advance(0);
    const timers = reads.clock.pending;
    await advance(20_000);
    expect(usageCalls).toHaveLength(5);
    expect(reads.clock.pending).toBe(timers);
  });

  test("a timed-out request that later rejects releases the outstanding guard", async () => {
    let reject!: (error: Error) => void;
    nextUsage = () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      });
    render(<Meter id="title" intervalMs={5_000} />);
    await advance(USAGE_READ_TIMEOUT_MS + READ_RETRY_MAX_MS);
    expect(usageCalls).toHaveLength(1);
    expect(views.get("title")!.failed).toBe(true);
    reject(new Error("late transport failure"));
    nextUsage = async () => sample(42);
    await advance(READ_RETRY_MAX_MS);
    expect(usageCalls.length).toBeGreaterThan(1);
    expect(views.get("title")!.sample?.cpuPercent).toBe(42);
    expect(views.get("title")!.failed).toBe(false);
  });

  test("an outstanding request does not block reads of a new server", async () => {
    reads.coordinator.setConnection("local");
    nextUsage = () => new Promise(() => {});
    render(<Meter id="title" intervalMs={5_000} />);
    await advance(USAGE_READ_TIMEOUT_MS);
    expect(views.get("title")!.failed).toBe(true);

    nextUsage = async () => sample(42);
    act(() => reads.coordinator.setConnection("remote"));
    await advance(2_000);
    expect(usageCalls).toHaveLength(2);
    expect(views.get("title")!.sample?.cpuPercent).toBe(42);
    expect(views.get("title")!.failed).toBe(false);
  });

  test("failed holds while a retry is in flight, so the view does not flicker", async () => {
    nextUsage = async () => {
      throw new Error("backend unavailable");
    };
    render(<Meter id="title" intervalMs={5_000} />);
    await advance(0);
    expect(views.get("title")!.failed).toBe(true);

    let release!: (value: unknown) => void;
    nextUsage = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    // A first failure retries at the healthy cadence.
    await advance(5_000);
    expect(usageCalls).toHaveLength(2);
    expect(views.get("title")!.failed).toBe(true);

    release(sample(9));
    await advance(0);
    expect(views.get("title")!.failed).toBe(false);
    expect(views.get("title")!.sample?.cpuPercent).toBe(9);
  });

  test("a backend without the command reports failed; it is not left looking like loading", async () => {
    nextUsage = async () => {
      throw new Error("Unknown backend command: get_system_usage");
    };
    render(<Meter id="title" intervalMs={5_000} />);
    await advance(60_000);
    expect(usageCalls).toHaveLength(1);
    expect(views.get("title")!.failed).toBe(true);
  });

  test("a server switch discards the old backend's sample and a late answer", async () => {
    reads.coordinator.setConnection("local");
    let release!: (value: unknown) => void;
    nextUsage = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    render(<Meter id="title" intervalMs={5_000} />);
    const lateAnswer = release;
    nextUsage = async () => sample(42);
    act(() => reads.coordinator.setConnection("remote"));
    await advance(2_000);
    expect(usageCalls).toHaveLength(2);
    expect(views.get("title")!.sample?.cpuPercent).toBe(42);
    lateAnswer(sample(7));
    await advance(0);
    expect(views.get("title")!.sample?.cpuPercent).toBe(42);
  });

  test("a budgeted partial enumeration reaches consumers before the client deadline", async () => {
    const partial: EnvironmentProcessUsageSnapshot = {
      environments: [
        {
          environmentId: "completed",
          environmentName: "Completed probe",
          projectId: "p",
          environmentType: "containerized",
          processes: [],
          totalCpuPercent: 0,
          totalRssKb: 0,
          processCount: 0,
          truncated: false,
        },
        {
          environmentId: "skipped",
          environmentName: "Budget exhausted",
          projectId: "p",
          environmentType: "containerized",
          processes: [],
          totalCpuPercent: 0,
          totalRssKb: 0,
          processCount: 0,
          truncated: true,
        },
      ],
      sampledAt: new Date().toISOString(),
      truncated: true,
    };
    nativeInvokeMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          reads.clock.setTimeout(() => resolve(partial), 12_000);
        }),
    );
    render(<Processes intervalMs={3_000} />);
    await advance(12_000);
    expect(processViews.get("processes")?.sample).toEqual(partial);
    expect(processViews.get("processes")?.failed).toBe(false);
    expect(processViews.get("processes")?.sample?.truncated).toBe(true);
  });

  test("process usage is a separate demand-driven key", async () => {
    const { rerender } = render(<Meter id="title" intervalMs={5_000} />);
    await advance(6_000);
    expect(processCalls).toEqual([]);
    rerender(
      <>
        <Meter id="title" intervalMs={5_000} />
        <Processes intervalMs={3_000} />
      </>,
    );
    await advance(6_000);
    expect(processCalls).toEqual([6_000, 9_000, 12_000]);
    // The host meters kept their own cadence.
    expect(usageCalls).toEqual([0, 5_000, 10_000]);
    rerender(<Meter id="title" intervalMs={5_000} />);
    await advance(30_000);
    expect(processCalls).toHaveLength(3);
  });
});

function MachineMeter({ id, bound }: { id: string; bound: boolean }) {
  views.set(id, useMachineSystemUsage({ nodeId: id as BackendId, bound, intervalMs: 5_000 }));
  return null;
}

for (const boundId of ["bk_self", "bk_workspace"]) {
  test(`bound usage on ${boundId} shares the title meter; other nodes keep separate routed reads`, async () => {
    const routed = spyOn(portalStore, "invokeOnNode").mockImplementation(
      async (nodeId) =>
        sample(nodeId === "bk_self" ? 21 : nodeId === "bk_workspace" ? 31 : 41) as never,
    );
    const remoteId = boundId === "bk_self" ? "bk_workspace" : "bk_self";
    render(
      <>
        <Meter id="title" intervalMs={5_000} />
        <MachineMeter id={boundId} bound />
        <MachineMeter id={remoteId} bound={false} />
        <MachineMeter id="bk_other" bound={false} />
      </>,
    );
    await advance(0);
    expect(usageCalls).toEqual([0]);
    expect(views.get(boundId)?.sample).toEqual(views.get("title")?.sample);
    expect(routed).toHaveBeenCalledWith(remoteId, "get_system_usage");
    expect(routed).toHaveBeenCalledWith("bk_other", "get_system_usage");
    expect(routed).toHaveBeenCalledTimes(2);
    expect(views.get(remoteId)?.sample?.cpuPercent).toBe(remoteId === "bk_self" ? 21 : 31);
    expect(views.get("bk_other")?.sample?.cpuPercent).toBe(41);
    await advance(5_000);
    expect(usageCalls).toEqual([0, 5_000]);
    expect(routed).toHaveBeenCalledTimes(4);
  });
}

test("remounting before the timeout reuses the pending machine request", async () => {
  const routed = spyOn(portalStore, "invokeOnNode").mockImplementation(
    () => new Promise<SystemUsageSnapshot>(() => {}) as never,
  );
  const { rerender } = render(<MachineMeter id="bk_pending" bound={false} />);
  await advance(1_000);
  rerender(<></>);
  await advance(1_000);
  rerender(<MachineMeter id="bk_pending" bound={false} />);
  await advance(1_000);
  expect(routed).toHaveBeenCalledTimes(1);
});

test("unresponsive machine reads stay bounded across retries and remounts, then recover", async () => {
  let release!: (value: SystemUsageSnapshot) => void;
  const routed = spyOn(portalStore, "invokeOnNode").mockImplementation(
    () =>
      new Promise<SystemUsageSnapshot>((resolve) => {
        release = resolve;
      }) as never,
  );
  const { rerender } = render(<MachineMeter id="bk_hung" bound={false} />);
  await advance(USAGE_READ_TIMEOUT_MS + READ_RETRY_MAX_MS * 4);
  expect(views.get("bk_hung")?.failed).toBe(true);
  expect(routed).toHaveBeenCalledTimes(1);
  rerender(<></>);
  await advance(READ_RETRY_MAX_MS);
  rerender(<MachineMeter id="bk_hung" bound={false} />);
  await advance(READ_RETRY_MAX_MS * 2);
  expect(routed).toHaveBeenCalledTimes(1);
  await act(async () => {
    release(sample(17));
    await flushMicrotasks();
  });
  routed.mockImplementation(async () => sample(23) as never);
  await advance(READ_RETRY_MAX_MS);
  expect(views.get("bk_hung")?.failed).toBe(false);
  expect(views.get("bk_hung")?.sample?.cpuPercent).toBe(23);
});

test("switching connections starts a fresh machine read and fences the old answer", async () => {
  reads.coordinator.setConnection("first");
  let release!: (value: SystemUsageSnapshot) => void;
  const routed = spyOn(portalStore, "invokeOnNode").mockImplementation(
    () =>
      new Promise<SystemUsageSnapshot>((resolve) => {
        release = resolve;
      }) as never,
  );
  render(<MachineMeter id="bk_remote" bound={false} />);
  await advance(USAGE_READ_TIMEOUT_MS);
  const oldRelease = release;
  routed.mockImplementation(async () => sample(25) as never);
  act(() => reads.coordinator.setConnection("second"));
  await advance(2_000);
  expect(routed).toHaveBeenCalledTimes(2);
  expect(views.get("bk_remote")?.sample?.cpuPercent).toBe(25);
  await act(async () => {
    oldRelease(sample(7));
    await flushMicrotasks();
  });
  expect(views.get("bk_remote")?.sample?.cpuPercent).toBe(25);
});
