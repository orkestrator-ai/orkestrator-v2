/**
 * One node's change reads that node alone and re-renders only its readers
 * (R-4 of the 2026-12-05 efficiency review), and every always-mounted caller
 * of the machine views shares one projection per input change (R-7).
 */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { useState } from "react";
import { FileMentionMenu } from "@/components/chat/FileMentionMenu";
import { useComposerFileMentions } from "@/hooks/useComposerFileMentions";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { NODE_SUMMARY_CHANGED_EVENT, type NodeSummary } from "@orkestrator/protocol/node-summaries";
import { listen, NATIVE_EVENT_STREAM_CONNECTED_EVENT } from "@/lib/native/events";
import { portalStore } from "@/lib/portal/portal-store";
import { invokeOnMachine } from "@/lib/portal/machine-scope";
import { getWindowScope, resetWindowScopeForTests } from "@/lib/node-scope/app-window-scope";
import { NodeScopeProvider } from "@/lib/node-scope/providers";
import { noteAuthoritativeRead } from "@/lib/node-scope/snapshot-sync";
import type { MachineView } from "@/lib/federation/aggregate";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import type { Environment, Project } from "@/types";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  sharedIdDataset,
  uninstallDesktopFake,
  type DesktopFake,
} from "@/test/federation-desktop-fake";
import { FakeNodeClient, renderInAppCommandScope } from "@/test/render-in-node-scope";
import { FederationProvider, useFederationScope, usePortalNode } from "./FederationProvider";
import {
  machineViewBuilds,
  useMachineViews,
  useRemoteMachineView,
  useRemoteMachineViews,
} from "./useMachineViews";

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
  resetWindowScopeForTests();
  uninstallDesktopFake();
  handlers.clear();
  listenMock.mockImplementation(() => Promise.resolve(() => {}));
});

function install(respondPortal?: Parameters<typeof installDesktopFake>[0]["respondPortal"]) {
  const datasets = { a: sharedIdDataset("idle"), b: sharedIdDataset("idle") };
  const fake = installDesktopFake({
    list: connectionList([
      remoteConnection("a", "Alpha", "teal"),
      remoteConnection("b", "Beta", "amber"),
    ]),
    datasets,
    respondPortal,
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

test("a reconnect queued behind a scoped read replaces stale membership", async () => {
  const scoped = Promise.withResolvers<{ nodes: NodeSummary[] }>();
  let membership: NodeSummary[] | undefined;
  const { fake } = install((command, args) => {
    if (command !== "get_node_summaries" || !membership) return;
    if (args.nodeIds) return scoped.promise;
    return { nodes: membership };
  });
  renderInAppCommandScope(
    <FederationProvider>
      <span />
    </FederationProvider>,
  );
  await loaded(fake);
  const heldA = portalStore.node(A)!;
  const heldB = portalStore.node(B)!;
  membership = [heldB];
  const from = summaryReads(fake).length;

  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A }));
  await waitFor(() => expect(summaryReads(fake).slice(from)).toEqual([{ nodeIds: [A] }]));
  act(() => {
    emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: B });
    emit(NATIVE_EVENT_STREAM_CONNECTED_EVENT, {});
  });
  await act(async () => scoped.resolve({ nodes: [heldA] }));
  await readsSettle(fake, from, [{ nodeIds: [A] }, {}]);
  expect(portalStore.getState().nodes).toEqual([heldB]);
  expect(portalStore.node(B)).toBe(heldB);
});

test.each(["rejected", "malformed envelope", "malformed row", "omitted"])(
  "a %s scoped read reconciles through a full read",
  async (failure) => {
    let membership: NodeSummary[] | undefined;
    const { fake } = install((command, args) => {
      if (command !== "get_node_summaries" || !membership) return;
      if (!args.nodeIds) return { nodes: membership };
      if (failure === "rejected") throw new Error("temporary summary failure");
      if (failure === "malformed envelope") return { nodes: null };
      if (failure === "malformed row") return { nodes: [null] };
      return { nodes: [] };
    });
    renderInAppCommandScope(
      <FederationProvider>
        <span />
      </FederationProvider>,
    );
    await loaded(fake);
    const previous = portalStore.node(A)!;
    membership = [
      {
        ...previous,
        environments: previous.environments.map((row) => ({ ...row, name: "updated" })),
      },
      portalStore.node(B)!,
    ];
    const from = summaryReads(fake).length;
    act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A }));
    await readsSettle(fake, from, [{ nodeIds: [A] }, {}]);
    expect(portalStore.node(A)?.environments[0]?.name).toBe("updated");
  },
);

test("a write through a warm leaf reads only that leaf's summary", async () => {
  const { fake } = install();
  renderInAppCommandScope(
    <FederationProvider>
      <span />
    </FederationProvider>,
  );
  await loaded(fake);
  const windowScope = getWindowScope();
  const before = summaryReads(fake).length;
  try {
    await act(async () => {
      windowScope.open({
        role: "leaf",
        client: new FakeNodeClient({ nodeId: A, invoke: { set_active_agent_account: {} } }),
        tier: "warm",
      });
      await invokeOnMachine(A, "set_active_agent_account", {
        platform: "claude",
        accountId: "work",
      });
    });
    await readsSettle(fake, before, [{ nodeIds: [A] }]);
    expect(portalStore.getState().nodes).toHaveLength(2);
  } finally {
    await act(async () => windowScope.get(A)?.dispose());
  }
});

test("changing one warm scope rebuilds only its overlay and renders only its reader", async () => {
  const { fake, datasets } = install();
  const views = new Map<BackendId, Array<MachineView | null>>();
  const lists: MachineView[][] = [];
  function Machine({ nodeId }: { nodeId: BackendId }) {
    const view = useRemoteMachineView(nodeId);
    const seen = views.get(nodeId) ?? [];
    seen.push(view);
    views.set(nodeId, seen);
    return null;
  }
  function Machines() {
    lists.push(useRemoteMachineViews());
    return null;
  }
  const open = (nodeId: BackendId, records: typeof datasets.a) => {
    const scope = getWindowScope().open({
      role: "leaf",
      client: new FakeNodeClient({ nodeId }),
      tier: "warm",
    });
    scope
      .store(projectStore)
      .getState()
      .setProjects(records.projects as unknown as Project[]);
    scope
      .store(environmentStore)
      .getState()
      .setEnvironments(records.environments["project-1"] as unknown as Environment[]);
    noteAuthoritativeRead(scope, "environment");
    return scope;
  };
  const a = open(A, datasets.a);
  open(B, datasets.b);
  renderInAppCommandScope(
    <FederationProvider>
      <Machines />
      <Machine nodeId={A} />
      <Machine nodeId={B} />
    </FederationProvider>,
  );
  await loaded(fake);
  const beforeB = views.get(B)!;
  const rendersB = beforeB.length;
  const heldB = beforeB.at(-1);
  if (!heldB) throw new Error("Node B's warm view was not rendered");
  const builds = machineViewBuilds.overlay;

  act(() => {
    const store = a.store(environmentStore).getState();
    store.setEnvironments(
      store.environments.map((environment) => ({ ...environment, name: "new name" })),
    );
  });
  expect(machineViewBuilds.overlay - builds).toBe(1);
  expect(beforeB).toHaveLength(rendersB);
  expect(lists.at(-1)?.find((view) => view.backendId === B)).toBe(heldB);
  expect(views.get(A)?.at(-1)?.environmentsByProject.get("project-1")?.[0]?.name).toBe("new name");
});

test("a coordinator can select and address the matching worker and the machines", async () => {
  const { fake, datasets } = install();
  datasets.a = {
    projects: [
      { id: "remote-copy", name: "App", gitUrl: "git@github.com:org/app.git", order: 0 },
      { id: "project-1", name: "Different app", gitUrl: "https://github.com/org/other", order: 1 },
    ],
    environments: {
      "remote-copy": [
        {
          id: "worker",
          projectId: "remote-copy",
          name: "Build",
          branch: "fix/beta-api",
          status: "running",
        },
        {
          id: "home",
          projectId: "remote-copy",
          name: "Home",
          projectHome: true,
          status: "running",
        },
      ],
      "project-1": [{ id: "wrong", projectId: "project-1", name: "Elsewhere", status: "running" }],
    },
  };
  function Composer() {
    const menu = useComposerFileMentions(undefined, undefined, {
      projectId: "project-1",
      includeRemote: true,
    });
    const [prompt, setPrompt] = useState("");
    return (
      <>
        <button onClick={() => menu.handleCursorChange(1, "@")}>Open suggestions</button>
        <button onClick={() => menu.handleCursorChange(2, "@b")}>Type b</button>
        <button onClick={() => menu.handleCursorChange(5, "@beta")}>Type beta</button>
        <FileMentionMenu
          open={menu.isMenuOpen}
          files={menu.filteredFiles}
          selectedIndex={menu.selectedIndex}
          onClose={menu.closeMenu}
          onSelect={(file) =>
            setPrompt(
              menu.serializeForLLM(`Ask @${file.filename}`, [
                { ...menu.createMention(file), start: 4 },
              ]),
            )
          }
        />
        <output>{prompt}</output>
      </>
    );
  }
  getWindowScope()
    .commandScope()
    .store(projectStore)
    .getState()
    .setProjects([
      { id: "project-1", name: "App", gitUrl: "https://github.com/org/app", order: 0 } as Project,
    ]);
  renderInAppCommandScope(
    <FederationProvider>
      <Composer />
    </FederationProvider>,
  );
  await loaded(fake);

  fireEvent.click(screen.getByRole("button", { name: "Open suggestions" }));
  const options = screen.getAllByRole("option");
  expect(options.map((option) => option.getAttribute("aria-label"))).toEqual([
    "Environment Build on Alpha",
    "Machine This computer",
    "Machine Alpha",
    "Machine Beta",
  ]);
  expect(options[0]!.textContent).toContain("fix/beta-api · Alpha");
  fireEvent.mouseDown(options[0]!, { button: 0 });
  expect(screen.getByRole("status").textContent).toBe(
    "Ask @Build (Orkestrator environment in this project; environment id: worker; node id: bk_a; branch: fix/beta-api)",
  );
  fireEvent.mouseDown(options[2]!, { button: 0 });
  expect(screen.getByRole("status").textContent).toContain(
    'Ask @machine (Orkestrator machine reference; resolve it only by "identity"',
  );
  expect(screen.getByRole("status").textContent).toContain('{"identity":{"nodeId":"bk_a"}');

  const names = () =>
    screen.getAllByRole("option").map((option) => option.getAttribute("aria-label"));
  // The worker's name matches "b" as well as Beta's does, so it keeps the first row.
  fireEvent.click(screen.getByRole("button", { name: "Type b" }));
  expect(names()).toEqual(["Environment Build on Alpha", "Machine Beta"]);
  // Its branch matches "beta" too, but the machine's name is the better match.
  fireEvent.click(screen.getByRole("button", { name: "Type beta" }));
  expect(names()).toEqual(["Machine Beta", "Environment Build on Alpha"]);
});

test.each([
  [
    "a coordinator on the command node",
    "command",
    { projectId: "project-1", includeRemote: true },
    3,
  ],
  ["an ordinary agent", "command", { projectId: "project-1" }, 0],
  // A home side conversation: its workspace id is not a project.
  ["a home side conversation", "command", { projectId: "home-workspace", includeRemote: true }, 0],
  // Its tools refuse other nodes, though the window still holds their summaries.
  ["a coordinator on a leaf", "leaf", { projectId: "project-1", includeRemote: true }, 0],
] as const)(
  "%s (%s node) is offered the machines it can address",
  async (_, role, scope, count) => {
    const { fake } = install();
    function Names() {
      const menu = useComposerFileMentions(undefined, undefined, scope);
      return (
        <>
          <button onClick={() => menu.handleCursorChange(1, "@")}>Open suggestions</button>
          <output>
            {menu.isMenuOpen
              ? `open:${menu.filteredFiles.filter((file) => file.machine).length}`
              : "closed"}
          </output>
        </>
      );
    }
    const nodeScope =
      role === "command"
        ? getWindowScope().commandScope()
        : getWindowScope().open({ role, client: new FakeNodeClient() });
    nodeScope
      .store(projectStore)
      .getState()
      .setProjects([{ id: "project-1", name: "App", order: 0 } as Project]);
    renderInAppCommandScope(
      <FederationProvider>
        <NodeScopeProvider scope={nodeScope}>
          <Names />
        </NodeScopeProvider>
      </FederationProvider>,
    );
    await loaded(fake);
    fireEvent.click(screen.getByRole("button", { name: "Open suggestions" }));
    expect(screen.getByRole("status").textContent).toBe(`open:${count}`);
  },
);

test("a change naming one project reads that project alone, keeps the other rows, and a reconnect reads the node (network-bytes 2003)", async () => {
  let scopedAnswer: NodeSummary | undefined;
  const { fake } = install((command, args) => {
    if (command === "get_node_summaries" && args.projectIds && scopedAnswer) {
      return { selfId: "bk_self", nodes: [scopedAnswer] };
    }
  });
  renderInAppCommandScope(
    <FederationProvider>
      <span />
    </FederationProvider>,
  );
  await loaded(fake);
  const held = portalStore.node(A)!;
  const projectId = held.environments[0]!.projectId;
  const others = held.environments.filter((row) => row.projectId !== projectId);
  // The command node answers only the named project's rows, and says so.
  scopedAnswer = {
    ...held,
    projectIds: [projectId],
    environments: held.environments
      .filter((row) => row.projectId === projectId)
      .map((row) => ({ ...row, name: "renamed" })),
  };
  const from = summaryReads(fake).length;
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A, epoch: 1, projectIds: [projectId] }));
  await readsSettle(fake, from, [{ nodeIds: [A], projectIds: [projectId] }]);
  const merged = portalStore.node(A)!;
  expect(merged).not.toHaveProperty("projectIds");
  expect(
    merged.environments.filter((row) => row.projectId === projectId).map((row) => row.name),
  ).toEqual(held.environments.filter((row) => row.projectId === projectId).map(() => "renamed"));
  expect(merged.environments.filter((row) => row.projectId !== projectId)).toEqual(others);

  // A reconnect may have missed any change, so the whole portal is read.
  const reconnect = summaryReads(fake).length;
  act(() => emit(NATIVE_EVENT_STREAM_CONNECTED_EVENT, {}));
  await readsSettle(fake, reconnect, [{}]);
});

test("a command node that ignores projectIds answers the whole node, which replaces the held one", async () => {
  const { fake, datasets } = install();
  renderInAppCommandScope(
    <FederationProvider>
      <span />
    </FederationProvider>,
  );
  await loaded(fake);
  const projectId = portalStore.node(A)!.environments[0]!.projectId;
  datasets.a = sharedIdDataset("working");
  const from = summaryReads(fake).length;
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A, epoch: 1, projectIds: [projectId] }));
  await readsSettle(fake, from, [{ nodeIds: [A], projectIds: [projectId] }]);
  expect(portalStore.node(A)?.environments.every((row) => row.activity === "working")).toBe(true);
});

test("held icons are named by hash and their bytes kept from the held node", async () => {
  const icon = "data:image/png;base64,AAAA";
  const iconHash = "0123456789abcdef0123456789abcdef";
  let answer: ((nodes: NodeSummary[]) => NodeSummary[]) | undefined;
  let held: NodeSummary[] = [];
  const { fake } = install((command) => {
    if (command === "get_node_summaries" && answer)
      return { selfId: "bk_self", nodes: answer(held) };
  });
  renderInAppCommandScope(
    <FederationProvider>
      <span />
    </FederationProvider>,
  );
  await loaded(fake);
  held = portalStore.getState().nodes;
  const named = (nodes: NodeSummary[], bytes: boolean) =>
    nodes.map((node) =>
      node.nodeId === A
        ? {
            ...node,
            projects: node.projects.map((project, index) =>
              index === 0 ? { ...project, iconHash, ...(bytes ? { icon } : {}) } : project,
            ),
          }
        : node,
    );
  // A read carries the icon with its name.
  answer = (nodes) => named(nodes, true);
  const from = summaryReads(fake).length;
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A, epoch: 1 }));
  await readsSettle(fake, from, [{ nodeIds: [A] }]);
  expect(portalStore.node(A)!.projects[0]!.icon).toBe(icon);
  // The next names the held icon, and the name alone keeps it.
  answer = (nodes) => named(nodes, false);
  const next = summaryReads(fake).length;
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A, epoch: 1 }));
  await readsSettle(fake, next, [{ nodeIds: [A], knownIconHashes: [iconHash] }]);
  expect(portalStore.node(A)!.projects[0]!.icon).toBe(icon);
  expect(portalStore.node(A)!.projects[0]!.iconHash).toBe(iconHash);
});
