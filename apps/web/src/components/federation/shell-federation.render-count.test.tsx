/**
 * Efficiency item 2010 (R-4, the remainder 2009 could not take): the shell's
 * always-mounted components read only the portal slices they show, never the
 * whole portal state, so a change to a node one of them does not show does
 * not re-render it.
 *
 * - The agent info popover reads the scope (multi-machine on, the bound
 *   machine's name).
 * - The dialog host's machine dialog reads the one node it names.
 * - The sidebar reads the scope, the command node's ID and whether the portal
 *   has loaded. The full sidebar shows each machine's tile, while the
 *   compact sidebar reads the machines that contribute repository rows.
 */
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { Profiler, type ReactNode } from "react";
import { BACKEND_PROFILE_CHANGED_EVENT } from "@orkestrator/protocol/backend-profile";
import type { ConnectionSummary } from "@orkestrator/protocol/connections";
import type { BackendId } from "@orkestrator/protocol/federation";
import { NODE_SUMMARY_CHANGED_EVENT } from "@orkestrator/protocol/node-summaries";
import { AgentInfoButton, preloadAgentInfoPopover } from "@/components/layout/AgentInfoButton";
import { AppDialogHost } from "@/components/layout/AppDialogHost";
import { AppShell } from "@/components/layout/AppShell";
import { HierarchicalSidebar } from "@/components/sidebar/HierarchicalSidebar";
import * as dialogUi from "@/components/ui/dialog";
import { TerminalProvider } from "@/contexts/TerminalContext";
import { listen } from "@/lib/native/events";
import { resetWindowScopeForTests } from "@/lib/node-scope/app-window-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { useAppDialogStore } from "@/stores/appDialogStore";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { appCommandStore } from "@/test/app-command-store";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  SELF_NODE_ID,
  sharedIdDataset,
  uninstallDesktopFake,
  type DesktopFake,
} from "@/test/federation-desktop-fake";
import {
  cleanupNodeScopes,
  FakeNodeClient,
  renderInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";
import { FederationProvider } from "./FederationProvider";

const A = "bk_a" as BackendId;
const B = "bk_b" as BackendId;

// The command node's event stream (`@/lib/native/events` is mocked in setup).
type Handler = (event: { payload: unknown }) => void;
const listenMock = listen as unknown as ReturnType<typeof mock>;
const handlers = new Map<string, Set<Handler>>();
function emit(event: string, payload: unknown) {
  for (const handler of Array.from(handlers.get(event) ?? [])) handler({ payload });
}

const initialDialogs = useAppDialogStore.getState();
const initialView = useMachineViewStore.getState();
const initialRemote = useRemoteWorkspaceStore.getState();
const initialUI = appCommandStore(uiStore).getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialEnvironments = appCommandStore(environmentStore).getState();

beforeEach(() => {
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
  listenMock.mockImplementation(async (event: string, handler: Handler) => {
    const set = handlers.get(event) ?? new Set<Handler>();
    set.add(handler);
    handlers.set(event, set);
    return () => set.delete(handler);
  });
});

afterEach(() => {
  cleanup();
  cleanupNodeScopes();
  mock.restore();
  resetWindowScopeForTests();
  uninstallDesktopFake();
  handlers.clear();
  listenMock.mockImplementation(() => Promise.resolve(() => {}));
  useAppDialogStore.setState(initialDialogs, true);
  useMachineViewStore.setState(initialView, true);
  useRemoteWorkspaceStore.setState(initialRemote, true);
  appCommandStore(uiStore).setState(initialUI, true);
  appCommandStore(projectStore).setState(initialProjects, true);
  appCommandStore(environmentStore).setState(initialEnvironments, true);
});

/** A command node with two other machines, Alpha and Beta. */
function install({
  betaProjectless = false,
  respondPortal,
}: {
  betaProjectless?: boolean;
  respondPortal?: Parameters<typeof installDesktopFake>[0]["respondPortal"];
} = {}) {
  const alpha = remoteConnection("a", "Alpha", "teal");
  const beta = remoteConnection("b", "Beta", "amber");
  const datasets = {
    a: sharedIdDataset("idle"),
    b: betaProjectless ? { projects: [], environments: {} } : sharedIdDataset("idle"),
  };
  const fake = installDesktopFake({
    list: connectionList([alpha, beta]),
    datasets,
    respondPortal: (command, args) => {
      const response = respondPortal?.(command, args);
      if (response !== undefined) return response;
      // The sidebar's own node has nothing in it.
      if (
        command === "get_projects" ||
        command === "get_environments" ||
        command === "get_environment_snapshots"
      ) {
        return [];
      }
      if (command === "open_node_workspace") return NEVER_ISSUED;
      return undefined;
    },
  });
  return { fake, datasets, alpha, beta };
}

/** A machine workspace that is never issued, so a dialog aimed at it stays on "Connecting to …". */
const NEVER_ISSUED: Promise<never> = new Promise(() => undefined);

/**
 * Every invoke answered so far has been applied, and nothing more was asked
 * meanwhile. A workspace that is never issued is not waited for.
 */
async function settled(fake: DesktopFake) {
  for (;;) {
    const count = fake.invoke.mock.calls.length;
    await act(async () => {
      await Promise.allSettled(
        fake.invoke.mock.results
          .filter((_, index) => fake.invoke.mock.calls[index]?.[0] !== "open_node_workspace")
          .map((result) => result.value as unknown),
      );
      for (let index = 0; index < 10; index++) await Promise.resolve();
    });
    if (fake.invoke.mock.calls.length === count) return;
  }
}

/** Renders `children` under the provider and counts the commits of their subtree. */
function renderCounted(children: ReactNode) {
  let commits = 0;
  renderInAppCommandScope(
    <FederationProvider>
      <Profiler id="probe" onRender={() => (commits += 1)}>
        {children}
      </Profiler>
    </FederationProvider>,
  );
  return {
    commits: () => commits,
    reset: () => {
      commits = 0;
    },
  };
}

/** Beta's environment changes on Beta, and the command node announces it. */
async function changeBeta(
  fake: DesktopFake,
  datasets: ReturnType<typeof install>["datasets"],
): Promise<void> {
  const held = portalStore.getState().nodes.find((node) => node.nodeId === B);
  datasets.b = sharedIdDataset("working");
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: B }));
  await waitFor(() =>
    expect(portalStore.getState().nodes.find((node) => node.nodeId === B)).not.toBe(held),
  );
  await settled(fake);
}

/** A portal field none of the three shell components reads. */
function bumpOutcomes() {
  act(() =>
    portalStore.store.setState((state) => ({ outcomesRevision: state.outcomesRevision + 1 })),
  );
}

async function portalLoaded(fake: DesktopFake) {
  await waitFor(() => expect(portalStore.getState().nodes).toHaveLength(2));
  await settled(fake);
}

test("the agent info popover re-renders for the bound machine's name, not for another node", async () => {
  const { fake, datasets } = install();
  await preloadAgentInfoPopover();
  const probe = renderCounted(<AgentInfoButton activeTab={null} />);
  await portalLoaded(fake);
  fireEvent.click(screen.getByRole("button", { name: /^(Open|Close) agent information$/ }));
  await waitFor(() =>
    expect(screen.getByTestId("connection-path").textContent).toContain(
      "On This computer, the node this client is connected to.",
    ),
  );
  await settled(fake);
  probe.reset();

  await changeBeta(fake, datasets);
  bumpOutcomes();
  await settled(fake);
  expect(probe.commits()).toBe(0);

  // The bound machine's name arrives through the provider's context, which
  // React does not report to a nested Profiler; the panel's text shows it.
  act(() =>
    emit(BACKEND_PROFILE_CHANGED_EVENT, {
      revision: 2,
      displayName: "Build Mac",
      colorToken: "violet",
      updatedAt: "t2",
    }),
  );
  await waitFor(() =>
    expect(screen.getByTestId("connection-path").textContent).toContain(
      "On Build Mac, the node this client is connected to.",
    ),
  );
});

test("the standalone machine dialog ignores unrelated portal changes and follows its node", async () => {
  const { fake, datasets, alpha } = install();
  const probe = renderCounted(<AppDialogHost />);
  await portalLoaded(fake);
  act(() =>
    useAppDialogStore.getState().open({ nodeId: A, kind: "create-environment", projectId: "p" }),
  );
  expect(await screen.findByText("Connecting to Alpha…")).toBeTruthy();
  await settled(fake);
  probe.reset();

  await changeBeta(fake, datasets);
  bumpOutcomes();
  await settled(fake);
  expect(probe.commits()).toBe(0);

  (alpha.profile as NonNullable<ConnectionSummary["profile"]>).displayName = "Alpha Studio";
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A }));
  expect(await screen.findByText("Connecting to Alpha Studio…")).toBeTruthy();
  expect(probe.commits()).toBeGreaterThan(0);
});

test("the shell updates its active workspace without committing the dialog for another node", async () => {
  const { fake, datasets, alpha } = install();
  datasets.b.projects[0]!.name = "Beta project";
  let dialogCommits = 0;
  const DialogDescription = dialogUi.DialogDescription;
  // Put the probe inside the real host so an AppShell commit alone cannot count.
  spyOn(dialogUi, "DialogDescription").mockImplementation((props) =>
    props.role === "status" ? (
      <Profiler id="connecting-dialog" onRender={() => (dialogCommits += 1)}>
        <DialogDescription {...props} />
      </Profiler>
    ) : (
      <DialogDescription {...props} />
    ),
  );
  renderInAppCommandScope(
    <FederationProvider>
      <TerminalProvider>
        <AppShell />
      </TerminalProvider>
    </FederationProvider>,
  );
  await portalLoaded(fake);
  act(() =>
    useRemoteWorkspaceStore.getState().open(B, { projectId: "project-1", environmentId: "env-1" }),
  );
  await waitFor(() => expect(document.title).toContain("Beta project"));
  act(() =>
    useAppDialogStore
      .getState()
      .open({ nodeId: A, kind: "create-environment", projectId: "project-1" }),
  );
  expect(await screen.findByText("Connecting to Alpha…")).toBeTruthy();
  await settled(fake);
  dialogCommits = 0;

  datasets.b.projects[0]!.name = "Beta project renamed";
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: B }));
  await waitFor(() => expect(document.title).toContain("Beta project renamed"));
  await settled(fake);
  expect(dialogCommits).toBe(0);

  (alpha.profile as NonNullable<ConnectionSummary["profile"]>).displayName = "Alpha Studio";
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A }));
  expect(await screen.findByText("Connecting to Alpha Studio…")).toBeTruthy();
  expect(dialogCommits).toBeGreaterThan(0);
});

test("the sidebar does not re-render for a portal change outside the slices it reads", async () => {
  const { fake } = install();
  appCommandStore(projectStore).getState().setProjects([]);
  appCommandStore(environmentStore).getState().setEnvironments([]);
  useMachineViewStore.setState({ grouping: "repository", machineFilter: [] });
  const probe = renderCounted(<HierarchicalSidebar />);
  await portalLoaded(fake);
  await screen.findByTestId("federated-repository-list");
  await settled(fake);
  probe.reset();

  // The command node's status changes; the nodes, its ID and the loaded flag
  // do not. The whole-state hook re-rendered the sidebar for this. (The
  // outcome revision is not used here: each machine's unknown-outcomes
  // notice, inside the sidebar, reads it on purpose.)
  const status = portalStore.getState().status;
  expect(status).not.toBeNull();
  act(() =>
    portalStore.store.setState({
      status: { ...status!, registrationEnabled: !status!.registrationEnabled },
    }),
  );
  await settled(fake);
  expect(probe.commits()).toBe(0);
});

test("the compact sidebar ignores a projectless machine and shows repository updates", async () => {
  const { fake, datasets, beta } = install({ betaProjectless: true });
  useMachineViewStore.setState({ grouping: "compact", machineFilter: [] });
  const probe = renderCounted(<HierarchicalSidebar />);
  await portalLoaded(fake);
  const rail = screen.getByTestId("compact-repository-list");
  expect(within(rail).getByRole("button", { name: "app" })).toBeTruthy();
  probe.reset();

  (beta.profile as NonNullable<ConnectionSummary["profile"]>).displayName = "Beta Studio";
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: B }));
  await waitFor(() =>
    expect(portalStore.getState().nodes.find((node) => node.nodeId === B)?.view.displayName).toBe(
      "Beta Studio",
    ),
  );
  await settled(fake);
  expect(probe.commits()).toBe(0);

  datasets.a.projects[0]!.name = "Alpha app";
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: A }));
  expect(await within(rail).findByRole("button", { name: "Alpha app" })).toBeTruthy();
  expect(probe.commits()).toBeGreaterThan(0);

  datasets.b.projects = [{ id: "beta-project", name: "Beta app", order: 0 }];
  act(() => emit(NODE_SUMMARY_CHANGED_EVENT, { nodeId: B }));
  expect(await within(rail).findByRole("button", { name: "Beta app" })).toBeTruthy();
});

test("the sidebar waits for the portal's first snapshot before hydrating loaded projects", async () => {
  const snapshot = Promise.withResolvers<{ selfId: BackendId; nodes: [] }>();
  const { fake } = install({
    respondPortal: (command) => (command === "get_node_summaries" ? snapshot.promise : undefined),
  });
  const client = new FakeNodeClient({
    invoke: {
      get_projects: [
        { id: "local", name: "Local project", gitUrl: "", localPath: "/local", order: 0 },
      ],
      get_environments: [],
    },
  });
  const environmentsRequested = () => client.calls("get_environments").length;
  const { scope } = renderInNodeScope(
    <FederationProvider>
      <HierarchicalSidebar />
    </FederationProvider>,
    { client },
  );
  await waitFor(() => {
    const { hasLoaded, isLoading, projects } = scope.store(projectStore).getState();
    expect(hasLoaded && !isLoading && projects[0]?.id === "local").toBe(true);
  });
  expect(portalStore.getState().loaded).toBe(false);
  expect(environmentsRequested()).toBe(0);

  await act(async () => snapshot.resolve({ selfId: SELF_NODE_ID, nodes: [] }));
  await settled(fake);
  expect(portalStore.getState().loaded).toBe(true);
  expect(environmentsRequested()).toBe(1);
  expect(scope.store(environmentStore).getState().authoritativeProjectIds.has("local")).toBe(true);
});
