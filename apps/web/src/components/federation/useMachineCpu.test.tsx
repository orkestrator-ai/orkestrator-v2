import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import {
  resetReadCoordinatorForTests,
  setReadCoordinatorScopeHidden,
} from "@/lib/read-coordinator";
import {
  flushMicrotasks,
  installFakeReadCoordinator,
  type FakeReadEnvironment,
} from "@/lib/testing/read-coordinator";
import { portalLayoutStore } from "@/lib/portal/portal-layout";
import { portalStore } from "@/lib/portal/portal-store";
import { emptyPortalLayout } from "@orkestrator/protocol/portal-layout";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { useMemo } from "react";
import { inMachineOrder } from "@/lib/federation/sidebar-layout";
import { usePortalLayout } from "@/lib/portal/portal-layout";
import { machineTextClass } from "@/lib/federation/machine-colors";
import type { MachineView } from "@/lib/federation/aggregate";
import { FederationProvider, useFederationScope, usePortalSelfId } from "./FederationProvider";
import { SYSTEM_USAGE_IDLE_STALE_AFTER_MS } from "@/hooks/useSystemUsage";
import {
  MACHINE_CPU_POLL_INTERVAL_MS,
  useMachineCpu,
  useMachineScopeLookup,
} from "./useMachineCpu";
import { useMachineViews } from "./useMachineViews";
import { resetNodeSystemUsageForTests } from "@/lib/federation/node-system-usage";

const invokeMock = nativeInvoke as ReturnType<typeof mock>;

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

function summary(id: string, colorToken: string, state = "connected") {
  return {
    nodeId: id,
    view: {
      nodeId: id,
      displayName: id,
      colorToken,
      connection: { state, epoch: 1 },
    },
    projects: [],
    environments: [],
    truncated: false,
    freshness: "current",
    loadedAt: 1,
  };
}

let reads: FakeReadEnvironment;
let nodes: ReturnType<typeof summary>[];
let machineOrder: string[];
let usageCalls: string[];
let unreachable: Set<string>;
let leafScopes: NodeScope[];
let pendingRoutedSamples: Map<string, Promise<ReturnType<typeof sample>>>;

function sample(cpuPercent: number) {
  return {
    cpuPercent,
    ramPercent: 10,
    gpuPercent: null,
    diskPercent: 10,
    sampledAt: "2026-11-02T10:00:00.000Z",
  };
}

beforeEach(() => {
  reads = installFakeReadCoordinator();
  nodes = [summary("bk_a", "blue"), summary("bk_b", "rose")];
  machineOrder = [];
  usageCalls = [];
  unreachable = new Set();
  leafScopes = [];
  pendingRoutedSamples = new Map();
  portalStore.store.setState({ selfId: null, status: null, nodes: [], loaded: false });
  portalLayoutStore.setState({ layout: emptyPortalLayout(), loaded: false, error: null });
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
    switch (command) {
      case "get_node_status":
        return { nodeId: "bk_self", mode: "command", controllers: [] };
      case "get_node_summaries":
        return { selfId: "bk_self", nodes };
      case "get_backend_profile":
        return { revision: 1, displayName: "Desk", colorToken: "violet", updatedAt: "t" };
      case "get_portal_layout":
        return { revision: 1, machineOrder };
      case "get_system_usage":
        usageCalls.push("bk_self");
        return sample(41.6);
      case "get_nodes_system_usage":
        return batchedUsage(args);
      case "invoke_on_node": {
        const nodeId = String(args.nodeId);
        usageCalls.push(nodeId);
        if (unreachable.has(nodeId)) throw new Error("node-unavailable");
        return {
          outcome: "ok",
          result: await (pendingRoutedSamples.get(nodeId) ?? sample(nodeId === "bk_a" ? 7 : 93)),
        };
      }
      default:
        return undefined;
    }
  });
});

afterEach(() => {
  cleanup();
  resetNodeSystemUsageForTests();
  for (const scope of leafScopes) scope.dispose();
  resetReadCoordinatorForTests();
  portalStore.store.setState({ selfId: null, status: null, nodes: [], loaded: false });
});

function labels() {
  return screen.getAllByRole("img").map((reading) => reading.getAttribute("aria-label"));
}

/**
 * Each machine's figure, in machine order, read through the hooks the machine
 * tiles use: the command node first, then the order the command node keeps.
 */
function Readings() {
  const { enabled } = useFederationScope();
  const selfId = usePortalSelfId();
  const views = useMachineViews();
  const { machineOrder: order } = usePortalLayout();
  const machines = useMemo(
    () => inMachineOrder(views, (machine) => machine.connectionId, order, selfId),
    [order, selfId, views],
  );
  const scopeOf = useMachineScopeLookup();
  if (!enabled || machines.length < 2) return null;
  return (
    <div data-testid="machine-cpu-probe">
      {machines.map((machine) => (
        <Reading key={machine.connectionId} machine={machine} scope={scopeOf(machine)} />
      ))}
    </div>
  );
}

function Reading({ machine, scope }: { machine: MachineView; scope: NodeScope | null }) {
  const { cpu } = useMachineCpu({
    nodeId: machine.backendId,
    bound: machine.bound,
    connected: machine.bound || machine.transport === "connected",
    scope,
  });
  const reading = cpu === null ? "—" : `${Math.round(cpu)}%`;
  return (
    <span
      role="img"
      aria-label={`${machine.name} CPU usage: ${cpu === null ? "unavailable" : reading}`}
      className={machineTextClass(machine.colorToken)}
    >
      {reading}
    </span>
  );
}

const renderReadings = () =>
  renderInAppCommandScope(
    <FederationProvider>
      <Readings />
    </FederationProvider>,
  );

test("shows each machine's CPU in its colour, the command node first, then the stored order", async () => {
  machineOrder = ["bk_b", "bk_self", "bk_a"];
  renderReadings();
  await waitFor(() =>
    expect(labels()).toEqual(["Desk CPU usage: 42%", "bk_b CPU usage: 93%", "bk_a CPU usage: 7%"]),
  );
  const [desk, rose] = screen.getAllByRole("img");
  expect(desk!.textContent).toBe("42%");
  expect(desk!.className).toContain("text-violet-500");
  expect(rose!.className).toContain("text-rose-500");
});

test("a machine that is not connected is never read and shows no figure", async () => {
  nodes = [summary("bk_a", "blue"), summary("bk_b", "rose", "unavailable")];
  renderReadings();
  await waitFor(() =>
    expect(labels()).toEqual([
      "Desk CPU usage: 42%",
      "bk_a CPU usage: 7%",
      "bk_b CPU usage: unavailable",
    ]),
  );
  expect(usageCalls).not.toContain("bk_b");
  expect(screen.getAllByRole("img")[2]!.textContent).toBe("—");
});

test("a machine that stops answering ages out alone, without holding up the others", async () => {
  renderReadings();
  await waitFor(() => expect(labels()).toContain("bk_b CPU usage: 93%"));
  unreachable.add("bk_b");
  await act(async () => {
    await reads.clock.advance(SYSTEM_USAGE_IDLE_STALE_AFTER_MS + 1_000);
  });
  expect(labels()).toEqual([
    "Desk CPU usage: 42%",
    "bk_a CPU usage: 7%",
    "bk_b CPU usage: unavailable",
  ]);
});

test("nothing is read with one machine", async () => {
  nodes = [];
  renderReadings();
  await waitFor(() => expect(portalStore.getState().loaded).toBe(true));
  expect(screen.queryByTestId("machine-cpu-probe") === null).toBe(true);
  expect(usageCalls).toEqual([]);
});

test("a connected machine loses its figure and polling when it disconnects while mounted", async () => {
  renderReadings();
  await waitFor(() => expect(labels()).toContain("bk_b CPU usage: 93%"));
  act(() =>
    portalStore.store.setState((state) => ({
      nodes: state.nodes.map((node) =>
        node.nodeId === "bk_b"
          ? {
              ...node,
              view: { ...node.view, connection: { ...node.view.connection, state: "unavailable" } },
            }
          : node,
      ),
    })),
  );
  expect(labels()).toContain("bk_b CPU usage: unavailable");
  const before = usageCalls.filter((id) => id === "bk_b").length;
  await act(async () => {
    await reads.clock.advance(MACHINE_CPU_POLL_INTERVAL_MS * 2);
  });
  expect(usageCalls.filter((id) => id === "bk_b")).toHaveLength(before);
  expect(labels()).toContain("Desk CPU usage: 42%");
  expect(labels()).toContain("bk_a CPU usage: 7%");
});

test("a new first registry machine merges into the order like Settings", async () => {
  nodes.unshift(summary("bk_new", "teal"));
  machineOrder = ["bk_a", "bk_self", "bk_b"];
  renderReadings();
  await waitFor(() =>
    expect(labels()).toEqual([
      "Desk CPU usage: 42%",
      "bk_a CPU usage: 7%",
      "bk_new CPU usage: 93%",
      "bk_b CPU usage: 93%",
    ]),
  );
});

/** A leaf scope for `nodeId` in the app's window, as `InTreeWorkspace` opens one. */
function openLeafScope(nodeId: string, cpuPercent: number): NodeScope {
  const client = new FakeNodeClient({
    nodeId: nodeId as BackendId,
    invoke: { get_system_usage: () => sample(cpuPercent) },
  });
  const scope = getWindowScope().open({ role: "leaf", client, tier: "live" });
  leafScopes.push(scope);
  return scope;
}

test("a machine shown in the window is read on its own scope", async () => {
  const scope = openLeafScope("bk_b", 55);
  renderReadings();
  await waitFor(() => expect(labels()).toContain("bk_b CPU usage: 55%"));
  expect(usageCalls).not.toContain("bk_b");
  expect(scope.client.nodeId).toBe("bk_b" as BackendId);
});

test("a machine whose scope is hidden keeps its figure, read through the command node", async () => {
  const scope = openLeafScope("bk_b", 55);
  renderReadings();
  await waitFor(() => expect(labels()).toContain("bk_b CPU usage: 55%"));
  // Switching away, as the scope lifecycle does: the scope's reads pause.
  act(() => {
    scope.setTier("warm");
    setReadCoordinatorScopeHidden(scope, true);
  });
  await waitFor(() => expect(labels()).toContain("bk_b CPU usage: 93%"));
  // Still current past the staleness window: the command node keeps polling.
  await act(async () => {
    await reads.clock.advance(SYSTEM_USAGE_IDLE_STALE_AFTER_MS + 1_000);
  });
  expect(labels()).toContain("bk_b CPU usage: 93%");
  expect(usageCalls.filter((id) => id === "bk_b").length).toBeGreaterThan(1);
});

for (const tier of ["warm", "suspended"] as const) {
  test(`a ${tier} machine returning live uses its leaf sample and stops routed polling`, async () => {
    const scope = openLeafScope("bk_b", 55);
    scope.setTier(tier);
    setReadCoordinatorScopeHidden(scope, true);
    renderReadings();
    await waitFor(() => expect(labels()).toContain("bk_b CPU usage: 93%"));

    // Hold the next command-node refresh open across the return to the leaf.
    let release!: (value: ReturnType<typeof sample>) => void;
    pendingRoutedSamples.set(
      "bk_b",
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await act(async () => {
      await reads.clock.advance(MACHINE_CPU_POLL_INTERVAL_MS);
    });
    expect(usageCalls.filter((id) => id === "bk_b")).toHaveLength(2);
    expect(labels()).toContain("bk_b CPU usage: 93%");

    act(() => {
      scope.setTier("live");
      setReadCoordinatorScopeHidden(scope, false);
    });
    await waitFor(() => expect(labels()).toContain("bk_b CPU usage: 55%"));

    await act(async () => {
      release(sample(12));
      await flushMicrotasks();
    });
    expect(labels()).toContain("bk_b CPU usage: 55%");

    // Several routed polling intervals pass; only the other machines keep reading.
    pendingRoutedSamples.delete("bk_b");
    const commandReads = usageCalls.filter((id) => id === "bk_self").length;
    await act(async () => {
      await reads.clock.advance(MACHINE_CPU_POLL_INTERVAL_MS + 1_000);
    });
    expect(usageCalls.filter((id) => id === "bk_b")).toHaveLength(2);
    expect(usageCalls.filter((id) => id === "bk_self").length).toBeGreaterThan(commandReads);
    expect(labels()).toContain("bk_b CPU usage: 55%");
  });
}

test("idle tiles read the shared host sample no faster than the closed title-bar meters", async () => {
  renderReadings();
  await waitFor(() => expect(labels()).toContain("bk_b CPU usage: 93%"));
  const before = usageCalls.length;
  // Under one idle cadence nothing reads again: a five-second tile would have
  // held the shared read (and the title bar's) at five seconds (PL-6b).
  await act(async () => {
    await reads.clock.advance(MACHINE_CPU_POLL_INTERVAL_MS - 1);
  });
  expect(usageCalls.length).toBe(before);
  expect(MACHINE_CPU_POLL_INTERVAL_MS).toBeGreaterThan(5_000);
  // Still shown as current between idle reads.
  expect(labels()).toContain("bk_b CPU usage: 93%");
  await act(async () => {
    await reads.clock.advance(1);
  });
  expect(usageCalls.length).toBeGreaterThan(before);
});

test("six machine tiles read usage with one request per cadence (network-bytes 2016)", async () => {
  nodes = ["a", "b", "c", "d", "e", "f"].map((id) => summary(`bk_${id}`, "blue"));
  const batches = () =>
    invokeMock.mock.calls.filter(([command]) => command === "get_nodes_system_usage");
  renderReadings();
  await waitFor(() => expect(labels()).toHaveLength(7));
  await waitFor(() => expect(labels()).toContain("bk_f CPU usage: 93%"));
  const first = batches();
  expect(first).toHaveLength(1);
  expect(((first[0]![1] as { nodeIds: string[] }).nodeIds ?? []).toSorted()).toEqual(
    nodes.map((node) => node.nodeId),
  );
  // The fake command node answers the batch with each machine's routed read:
  // six, all inside that one request from the window.
  expect(invokeMock.mock.calls.filter(([command]) => command === "invoke_on_node")).toHaveLength(6);
  await act(async () => {
    await reads.clock.advance(MACHINE_CPU_POLL_INTERVAL_MS);
  });
  expect(batches()).toHaveLength(2);
});

/** Marks `nodeId` unavailable in the command node's summaries, as a lost route does. */
function markRouteUnavailable(nodeId: string) {
  act(() =>
    portalStore.store.setState((state) => ({
      nodes: state.nodes.map((node) =>
        node.nodeId === nodeId
          ? {
              ...node,
              view: { ...node.view, connection: { ...node.view.connection, state: "unavailable" } },
            }
          : node,
      ),
    })),
  );
}

test("a shown machine its own scope still reads keeps its figure when the command node's route drops", async () => {
  openLeafScope("bk_b", 55);
  renderReadings();
  await waitFor(() => expect(labels()).toContain("bk_b CPU usage: 55%"));
  markRouteUnavailable("bk_b");
  // The tile follows the shown scope's own reads, as the title bar does.
  expect(labels()).toContain("bk_b CPU usage: 55%");
  await act(async () => {
    await reads.clock.advance(MACHINE_CPU_POLL_INTERVAL_MS + 1_000);
  });
  expect(labels()).toContain("bk_b CPU usage: 55%");
  // Never through the command node, whose route is down.
  expect(usageCalls).not.toContain("bk_b");
});

test("a shown machine whose own reads fail shows no figure when the command node's route is down", async () => {
  let leafReads = 0;
  const client = new FakeNodeClient({
    nodeId: "bk_b" as BackendId,
    invoke: {
      get_system_usage: () => {
        leafReads += 1;
        throw new Error("node-unavailable");
      },
    },
  });
  nodes = [summary("bk_a", "blue"), summary("bk_b", "rose", "unavailable")];
  leafScopes.push(getWindowScope().open({ role: "leaf", client, tier: "live" }));
  renderReadings();
  await waitFor(() => expect(leafReads).toBeGreaterThan(0));
  await act(async () => {
    await flushMicrotasks();
  });
  expect(labels()).toContain("bk_b CPU usage: unavailable");
  expect(usageCalls).not.toContain("bk_b");
});
