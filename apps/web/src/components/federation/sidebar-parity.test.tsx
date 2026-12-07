/**
 * The sidebar's empty states and drag card look the same on this window's
 * tree and the repository list (to-do 2190 (retired), task 7),
 * and another machine's rows look the same from its summary and from its
 * warm or live scope (plan item 5007).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  toNodeEnvironmentSummary,
  toNodeProjectSummary,
} from "@orkestrator/protocol/node-summaries";
import type { BackendId } from "@orkestrator/protocol/federation";
import { FederatedActivityList } from "./FederatedSidebarSections";
import { NO_BOUND_ROWS } from "./federation-ui-test-fixture";
import { RepositoryEnvironmentList } from "./RepositoryEnvironmentList";
import type { MachineView } from "@/lib/federation/aggregate";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { HierarchicalSidebar } from "@/components/sidebar/HierarchicalSidebar";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { noteAuthoritativeRead } from "@/lib/node-scope/snapshot-sync";
import { portalStore } from "@/lib/portal/portal-store";
import { FakeNodeClient, renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment, Project } from "@/types";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  uninstallDesktopFake,
  type MachineDataset,
} from "@/test/federation-desktop-fake";
import { appCommandStore } from "@/test/app-command-store";

const initialView = useMachineViewStore.getState();
const initialUI = appCommandStore(uiStore).getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialEnvironments = appCommandStore(environmentStore).getState();
const initialRemote = useRemoteWorkspaceStore.getState();

function renderSidebar(dataset: MachineDataset) {
  installDesktopFake({
    list: connectionList([remoteConnection("a", "Machine A", "teal")]),
    datasets: { a: dataset },
    respondPortal: (command) =>
      command === "get_projects" ||
      command === "get_environments" ||
      command === "get_environment_snapshots"
        ? []
        : undefined,
  });
  appCommandStore(projectStore).getState().setProjects([]);
  appCommandStore(environmentStore).getState().setEnvironments([]);
  useMachineViewStore.setState({
    grouping: "repository",
    machineFilter: [],
    collapsedMachines: [],
    collapsedProjectKeys: [],
    collapsedFolderKeys: [],
    revealedProject: null,
    recentKeys: [],
  });
  renderInAppCommandScope(
    <FederationProvider>
      <HierarchicalSidebar />
    </FederationProvider>,
  );
}

/** Starts a keyboard drag on a sortable element, as the sidebar's sensors accept it. */
async function startKeyboardDrag(handle: HTMLElement): Promise<void> {
  handle.focus();
  fireEvent.keyDown(handle, { code: "Space", key: " " });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

beforeEach(() => {
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
  useRemoteWorkspaceStore.setState({ active: null });
  appCommandStore(uiStore).setState({
    selectedProjectId: null,
    selectedEnvironmentId: null,
    recentProjectIds: [],
    collapsedProjects: [],
  });
  useUIChromeStore.setState({
    environmentSortMode: "project",
  });
});

let leafScope: NodeScope | null = null;

afterEach(() => {
  cleanup();
  if (leafScope && !leafScope.disposed) leafScope.dispose();
  leafScope = null;
  uninstallDesktopFake();
  useMachineViewStore.setState(initialView, true);
  appCommandStore(uiStore).setState(initialUI, true);
  appCommandStore(projectStore).setState(initialProjects, true);
  appCommandStore(environmentStore).setState(initialEnvironments, true);
  useRemoteWorkspaceStore.setState(initialRemote, true);
});

test("an empty repository list offers this window's Add Project, as this window's own tree does", async () => {
  renderSidebar({ projects: [], environments: {} });
  const list = await screen.findByTestId("federated-repository-list");
  await waitFor(() => expect(within(list).getByText("No projects yet")).toBeTruthy());
  fireEvent.click(within(list).getByRole("button", { name: "Add your first project" }));
  expect(await screen.findByRole("dialog", { name: "Add project" })).toBeTruthy();
});

test("dragging another machine's environment shows the drag card in the repository list", async () => {
  renderSidebar({
    projects: [{ id: "remote-1", name: "Remote one", order: 0 }],
    environments: {
      "remote-1": [
        { id: "env-1", projectId: "remote-1", name: "first", status: "running", order: 0 },
        { id: "env-2", projectId: "remote-1", name: "second", status: "running", order: 1 },
      ],
    },
  });
  const handle = await screen.findByRole("button", { name: "Reorder first" });
  expect(screen.queryByTestId("sidebar-drag-overlay") === null).toBe(true);
  await startKeyboardDrag(handle);
  const overlay = await screen.findByTestId("sidebar-drag-overlay");
  expect(overlay.textContent).toBe("first");
  // The card outlives the drop for its animation; it must not take the next press.
  expect(overlay.closest(".pointer-events-none") === null).toBe(false);
  fireEvent.keyDown(document, { code: "Escape", key: "Escape" });
  await waitFor(() => expect(screen.queryByTestId("sidebar-drag-overlay") === null).toBe(true));
});

for (const source of ["bound", "remote"] as const) {
  test(`the empty repository list waits for ${source} projects before offering Add Project`, async () => {
    installDesktopFake({ list: connectionList([]), datasets: {} });
    const machine: MachineView = {
      connectionId: "a",
      backendId: "bk_a" as BackendId,
      name: "Machine A",
      colorToken: "teal",
      bound: false,
      freshness: "current",
      transport: "connected",
      projects: [],
      environmentsByProject: new Map(),
      truncated: false,
      loadedAt: null,
    };
    const boundMachine = { ...machine, connectionId: "bound", bound: true, loadedAt: 1 };
    function List({ loading, shown = true }: { loading: boolean; shown?: boolean }) {
      return (
        <FederationProvider>
          <RepositoryEnvironmentList
            machines={
              source === "remote"
                ? [boundMachine, { ...machine, loadedAt: loading ? null : 1 }]
                : [boundMachine]
            }
            shownIds={new Set(source === "remote" && shown ? ["bound", "a"] : ["bound"])}
            ordering="machine"
            bound={NO_BOUND_ROWS}
            boundLoading={source === "bound" && loading}
            onAddProject={() => {}}
          />
        </FederationProvider>
      );
    }
    const view = renderInAppCommandScope(<List loading />);
    expect(screen.getByRole("status", { name: "Loading projects" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add your first project" }) === null).toBe(true);
    view.rerender(<List loading={false} />);
    expect(screen.getByText("No projects yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add your first project" })).toBeTruthy();
    if (source === "remote") {
      view.rerender(<List loading shown={false} />);
      expect(screen.queryByRole("status", { name: "Loading projects" }) === null).toBe(true);
      expect(screen.getByRole("button", { name: "Add your first project" })).toBeTruthy();
    }
  });
}

test("federated activity distinguishes a first read, an unavailable machine and an empty snapshot", () => {
  const nodeId = "bk_remote" as BackendId;
  const machine: MachineView = {
    connectionId: "remote",
    backendId: nodeId,
    colorToken: "teal",
    name: "Build machine",
    bound: false,
    freshness: "current",
    transport: "connected",
    loadedAt: null,
    truncated: false,
    projects: [],
    environmentsByProject: new Map(),
  };
  const list = (machines: MachineView[]) => (
    <FederatedActivityList machines={machines} renderBoundRow={() => "Local work"} />
  );
  const view = renderInAppCommandScope(list([machine]));
  expect(screen.getByRole("status", { name: "Loading environments" })).toBeTruthy();
  const offline: MachineView = { ...machine, transport: "unreachable" };
  const boundId = "bk_bound" as BackendId;
  const bound: MachineView = {
    ...machine,
    name: "Local",
    connectionId: "bound",
    backendId: boundId,
    bound: true,
    boundEnvironmentsComplete: true,
    loadedAt: 1,
    projects: [toNodeProjectSummary(boundId, { id: "p", name: "Local project" }, 0)!],
    environmentsByProject: new Map([
      [
        "p",
        [toNodeEnvironmentSummary(boundId, { id: "env", projectId: "p", name: "Local work" })!],
      ],
    ]),
  };
  view.rerender(list([offline, bound]));
  expect(screen.getByRole("alert").textContent).toContain("Build machine");
  expect(screen.getByText("Local work")).toBeTruthy();
  expect(screen.queryByRole("status", { name: "Loading environments" }) === null).toBe(true);
  view.rerender(list([{ ...machine, loadedAt: 1 }]));
  expect(screen.getByText("No environments yet")).toBeTruthy();
});

// Exercise the actual home list and its private activitySortKey adapter, including
// build-active homes whose displayed activity differs from their agent snapshot.
for (const order of ["priority", "newest", "oldest"] as const) {
  test(`activity homes retain merged and working groups in ${order} order`, () => {
    const nodeId = "bk_bound" as BackendId;
    const states = [
      { id: "merged-working", prState: "merged", agentActivityState: "working" },
      { id: "working-unread", agentActivityState: "working", hasUnreadWork: true },
      { id: "merged-unread", prState: "merged", hasUnreadWork: true },
      { id: "idle", agentActivityState: "idle" },
      { id: "building", agentActivityState: "idle", buildActive: true },
      { id: "deleted", deletionRequestedAt: "2026-11-01" },
      { id: "ordinary", projectHome: false },
    ];
    const projects = states.map(({ id }, index) =>
      toNodeProjectSummary(nodeId, { id, name: id }, index)!,
    );
    const machine: MachineView = {
      connectionId: "bound",
      colorToken: "teal",
      backendId: nodeId,
      name: "This window",
      bound: true,
      freshness: "current",
      transport: "connected",
      loadedAt: 1,
      truncated: false,
      projects,
      environmentsByProject: new Map(
        states.map((state) => [
          state.id,
          [
            toNodeEnvironmentSummary(nodeId, {
              projectId: state.id,
              projectHome: true,
              lastActivityAt: "2026-11-01T10:00:00Z",
              ...state,
            })!,
          ],
        ]),
      ),
    };
    renderInAppCommandScope(
      <FederatedActivityList
        machines={[machine]}
        order={order}
        renderBoundRow={() => null}
        renderBoundHome={(id) => <button data-testid="sorted-home">{id}</button>}
      />,
    );
    expect(screen.getAllByTestId("sorted-home").map((home) => home.textContent)).toEqual([
      "idle",
      "working-unread",
      "building",
      "merged-unread",
      "merged-working",
    ]);
  });
}

// Plan item 5007: a node whose scope the window holds warm or live draws its
// rows from that scope's stores, and every other node from its summary.
const scopeProject = {
  id: "project-1",
  name: "app",
  gitUrl: "https://github.com/o/app.git",
  localPath: "/work/app",
  addedAt: "2026-10-01T00:00:00Z",
  order: 0,
};

function scopeEnvironment(id: string, order: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    projectId: "project-1",
    name: id,
    branch: id,
    environmentType: "local",
    status: "running",
    agentActivityState: "idle",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    containerId: null,
    createdAt: "2026-10-01T00:00:00Z",
    networkAccessMode: "restricted",
    order,
    ...extra,
  };
}

function overlayDataset(): MachineDataset {
  return {
    projects: [scopeProject],
    environments: {
      "project-1": [
        scopeEnvironment("alpha", 0, { agentActivityState: "waiting", hasUnreadWork: true }),
        scopeEnvironment("beta", 1, { agentMailUnread: 2 }),
        scopeEnvironment("gamma", 2, { prUrl: "https://github.com/o/app/pull/3", prState: "open" }),
      ],
    },
  };
}

/** Machine A's scope on the app's window, holding `dataset`'s records as the node's own. */
function openLeafScope(dataset: MachineDataset, tier: "warm" | "live" = "warm"): NodeScope {
  const scope = getWindowScope().open({
    role: "leaf",
    client: new FakeNodeClient({ nodeId: "bk_a" as BackendId }),
    tier,
  });
  leafScope = scope;
  act(() => {
    scope
      .store(projectStore)
      .getState()
      .setProjects(dataset.projects as unknown as Project[]);
    scope
      .store(environmentStore)
      .getState()
      .setEnvironments(Object.values(dataset.environments).flat() as unknown as Environment[]);
    noteAuthoritativeRead(scope, "environment");
  });
  return scope;
}

function machineARows(): string[] {
  return screen.getAllByTestId("federated-environment-row").map((row) => row.textContent ?? "");
}

function machineASection(): string {
  return Array.from(document.querySelectorAll("[data-project-folder]"))
    .map((entry) => entry.outerHTML)
    .join("");
}

test("another machine's rows are the same from its summary and from its warm scope, and a tier change keeps them", async () => {
  renderSidebar(overlayDataset());
  await screen.findByRole("button", { name: /^alpha, on Machine A/ });
  const fromSummary = machineASection();
  expect(fromSummary).toContain("alpha");
  const rowElement = screen.getByRole("button", { name: /^beta, on Machine A/ });

  const scope = openLeafScope(overlayDataset());
  expect(machineASection()).toBe(fromSummary);
  // The same element: the row was not remounted when its source changed.
  expect(screen.getByRole("button", { name: /^beta, on Machine A/ })).toBe(rowElement);

  act(() => scope.setTier("live"));
  expect(machineASection()).toBe(fromSummary);
  act(() => scope.setTier("suspended"));
  expect(machineASection()).toBe(fromSummary);
  act(() => scope.setTier("warm"));
  expect(machineASection()).toBe(fromSummary);
  expect(screen.getByRole("button", { name: /^beta, on Machine A/ })).toBe(rowElement);
});

test("a rename in the warm scope shows before the next summary, and the summary takes over when it suspends", async () => {
  const dataset = overlayDataset();
  renderSidebar(dataset);
  await screen.findByRole("button", { name: /^alpha, on Machine A/ });
  const scope = openLeafScope(overlayDataset());
  const before = portalStore.getState().nodes;

  act(() => scope.store(environmentStore).getState().updateEnvironment("beta", { name: "beta-2" }));
  expect(await screen.findByRole("button", { name: /^beta-2, on Machine A/ })).toBeTruthy();
  // No summary was read for it.
  expect(portalStore.getState().nodes).toBe(before);
  const rows = machineARows();
  expect(rows).toHaveLength(3);
  expect(["alpha", "beta-2", "gamma"].every((name, index) => rows[index]!.startsWith(name))).toBe(
    true,
  );

  // Suspended, the scope no longer hears its node: the summary is the row again.
  act(() => scope.setTier("suspended"));
  expect(await screen.findByRole("button", { name: /^beta, on Machine A/ })).toBeTruthy();
  // The summary catches up on its own.
  dataset.environments["project-1"]![1] = scopeEnvironment("beta", 1, {
    name: "beta-2",
    agentMailUnread: 2,
  });
  await act(() => portalStore.refresh());
  expect(await screen.findByRole("button", { name: /^beta-2, on Machine A/ })).toBeTruthy();
});
