/**
 * One node's change reads that node alone and re-renders only its readers
 * (R-4 of the 2026-12-05 efficiency review), and every always-mounted caller
 * of the machine views shares one projection per input change (R-7).
 */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { NODE_SUMMARY_CHANGED_EVENT } from "@orkestrator/protocol/node-summaries";
import { listen, NATIVE_EVENT_STREAM_CONNECTED_EVENT } from "@/lib/native/events";
import { portalStore } from "@/lib/portal/portal-store";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  sharedIdDataset,
  uninstallDesktopFake,
  type DesktopFake,
} from "@/test/federation-desktop-fake";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { FederationProvider, useFederationScope, usePortalNode } from "./FederationProvider";
import { machineViewBuilds, useMachineViews } from "./useMachineViews";

const A = "bk_a" as BackendId;
const B = "bk_b" as BackendId;

// The command node's event stream (`@/lib/native/events` is mocked in setup).
type Handler = (event: { payload: unknown }) => void;
const listenMock = listen as unknown as ReturnType<typeof mock>;
const handlers = new Map<string, Set<Handler>>();
function emit(event: string, payload: unknown) {
  for (const handler of Array.from(handlers.get(event) ?? [])) handler({ payload });
}

beforeEach(() => {
  listenMock.mockImplementation(async (event: string, handler: Handler) => {
    const set = handlers.get(event) ?? new Set<Handler>();
    set.add(handler);
    handlers.set(event, set);
    return () => set.delete(handler);
  });
});

afterEach(() => {
  cleanup();
  uninstallDesktopFake();
  handlers.clear();
  listenMock.mockImplementation(() => Promise.resolve(() => {}));
});

function install() {
  const datasets = { a: sharedIdDataset("idle"), b: sharedIdDataset("idle") };
  const fake = installDesktopFake({
    list: connectionList([
      remoteConnection("a", "Alpha", "teal"),
      remoteConnection("b", "Beta", "amber"),
    ]),
    datasets,
  });
  return { fake, datasets };
}

function summaryReads(fake: DesktopFake): Array<Record<string, unknown>> {
  return fake.invoke.mock.calls
    .filter(([command]) => command === "get_node_summaries")
    .map(([, args]) => (args ?? {}) as Record<string, unknown>);
}

/** Every invoke answered so far has been applied, and nothing more was asked meanwhile. */
async function settled(fake: DesktopFake) {
  for (;;) {
    const count = fake.invoke.mock.calls.length;
    await act(async () => {
      await Promise.allSettled(fake.invoke.mock.results.map((result) => result.value));
      for (let index = 0; index < 10; index++) await Promise.resolve();
    });
    if (fake.invoke.mock.calls.length === count) return;
  }
}

async function loaded(fake: DesktopFake) {
  await waitFor(() => expect(portalStore.getState().nodes).toHaveLength(2));
  await settled(fake);
}

/** Waits for the reads after `from` to be exactly `expected`, and for them to be applied. */
async function readsSettle(fake: DesktopFake, from: number, expected: unknown[]) {
  await waitFor(() => expect(summaryReads(fake).slice(from)).toEqual(expected as never));
  await settled(fake);
  expect(summaryReads(fake).slice(from)).toEqual(expected as never);
}

test("a change on node A reads node A alone, and node B's readers do not re-render", async () => {
  const { fake, datasets } = install();
  const renders = { a: 0, b: 0, scope: 0 };
  function NodeProbe({ nodeId, counter }: { nodeId: BackendId; counter: "a" | "b" }) {
    renders[counter] += 1;
    const node = usePortalNode(nodeId);
    return <output>{node?.environments[0]?.activity ?? "none"}</output>;
  }
  function ScopeProbe() {
    renders.scope += 1;
    useFederationScope();
    return null;
  }
  renderInAppCommandScope(
    <FederationProvider>
      <NodeProbe nodeId={A} counter="a" />
      <NodeProbe nodeId={B} counter="b" />
      <ScopeProbe />
    </FederationProvider>,
  );
  await loaded(fake);
  const heldB = portalStore.getState().nodes.find((node) => node.nodeId === B);
  const readsBefore = summaryReads(fake).length;
  const before = { ...renders };

  datasets.a = sharedIdDataset("working");
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A }));
  await readsSettle(fake, readsBefore, [{ nodeIds: [A] }]);

  expect(
    portalStore.getState().nodes.find((node) => node.nodeId === A)?.environments[0]?.activity,
  ).toBe("working");
  expect(portalStore.getState().nodes.find((node) => node.nodeId === B)).toBe(heldB);
  expect(renders.a).toBeGreaterThan(before.a);
  expect(renders.b).toBe(before.b);
  expect(renders.scope).toBe(before.scope);

  // A change event whose node reads back the same publishes nothing.
  const afterA = { ...renders };
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: B }));
  await readsSettle(fake, readsBefore + 1, [{ nodeIds: [B] }]);
  expect(renders).toEqual(afterA);
});

test("a reconnect, or a node the window does not hold, reads every node", async () => {
  const { fake } = install();
  renderInAppCommandScope(
    <FederationProvider>
      <span />
    </FederationProvider>,
  );
  await loaded(fake);
  const readsBefore = summaryReads(fake).length;

  // The stream may have missed per-node events while it was down.
  act(() => emit(NATIVE_EVENT_STREAM_CONNECTED_EVENT, {}));
  await readsSettle(fake, readsBefore, [{}]);

  // A node the registry gained since the last read changes its shape.
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: "bk_new" }));
  await readsSettle(fake, readsBefore + 1, [{ nodeIds: ["bk_new"] }, {}]);
});

test("five machine-view consumers share one projection per input change", async () => {
  const { fake, datasets } = install();
  const seen: unknown[][] = [[], [], [], [], []];
  function Consumer({ index }: { index: number }) {
    const machines = useMachineViews();
    seen[index]!.push(machines);
    return <output>{machines.length}</output>;
  }
  renderInAppCommandScope(
    <FederationProvider>
      {[0, 1, 2, 3, 4].map((index) => (
        <Consumer key={index} index={index} />
      ))}
    </FederationProvider>,
  );
  await loaded(fake);
  await waitFor(() => expect((seen[0]!.at(-1) as unknown[]).length).toBe(3));

  for (const key of Object.keys(machineViewBuilds) as Array<keyof typeof machineViewBuilds>) {
    machineViewBuilds[key] = 0;
  }
  datasets.a = sharedIdDataset("working");
  const readsBefore = summaryReads(fake).length;
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A }));
  await readsSettle(fake, readsBefore, [{ nodeIds: [A] }]);

  // Node A's view, the remote list and the ordered list are each built once
  // for all five consumers; node B's view and the bound machine not at all.
  expect(machineViewBuilds).toEqual({ node: 1, overlay: 0, bound: 0, remote: 1, ordered: 1 });
  const latest = seen.map((renders) => renders.at(-1));
  for (const machines of latest) expect(machines).toBe(latest[0]);
});
