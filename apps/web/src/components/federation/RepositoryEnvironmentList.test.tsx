import {
  addPendingEnvironmentCreate,
  removePendingEnvironmentCreate,
} from "@/stores/environmentCreateStore";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { COORDINATOR_ACTIVITY_COMMAND } from "@orkestrator/protocol/coordinator-activity";
import {
  environmentKey,
  environmentRef,
  projectKey,
  projectRef,
  type BackendId,
} from "@orkestrator/protocol/federation";
import { emptyPortalLayout } from "@orkestrator/protocol/portal-layout";
import type { MachineView } from "@/lib/federation/aggregate";
import type { FederatedEnvironment } from "@/lib/federation/summaries";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { portalLayoutStore } from "@/lib/portal/portal-layout";
import { portalStore } from "@/lib/portal/portal-store";
import { coordinatorActivityStore } from "@/stores/coordinatorActivityStore";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useAppDialogStore } from "@/stores/appDialogStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { claimSidebarAction, releaseSidebarAction } from "@/stores/sidebarActionStore";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  sharedIdDataset,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { appCommandStore } from "@/test/app-command-store";
import { FederationProvider } from "./FederationProvider";
import { machineView, renderWithFederation } from "./federation-ui-test-fixture";
import {
  RepositoryEnvironmentList,
  type BoundEnvironmentRendering,
} from "./RepositoryEnvironmentList";
import { repositoryCollapseKey } from "./useRevealMachineProject";

const REPO = "github.com/acme/app";
const invokeMock = nativeInvoke as unknown as ReturnType<typeof mock>;
const MACHINE_VIEW_STORAGE_KEY = "machine-view-storage";
const INITIAL_MACHINE_VIEW_STATE = useMachineViewStore.getState();
const INITIAL_REMOTE_WORKSPACE_STATE = useRemoteWorkspaceStore.getState();

/** Which machine and project the window's New Environment dialog was asked for. */
function createRequest() {
  const { request } = useAppDialogStore.getState();
  return request?.kind === "create-environment"
    ? { nodeId: request.nodeId as string, projectId: request.projectId }
    : null;
}

function environment(node: string, projectId: string, id: string, order: number) {
  const ref = environmentRef(node as BackendId, id);
  return {
    ref,
    key: environmentKey(ref),
    projectId,
    name: id,
    order,
    status: "running",
    activity: "idle",
    hasUnreadWork: false,
    deleting: false,
    deleteFailure: null,
    deletingSince: null,
    isProjectHome: false,
  } satisfies FederatedEnvironment;
}

function remote(
  id: string,
  name: string,
  colorToken: string,
  environments: FederatedEnvironment[],
  repositoryHint: string | null = REPO,
): MachineView {
  const ref = projectRef(id as BackendId, "project-1");
  return machineView({
    connectionId: id,
    backendId: id as BackendId,
    name,
    colorToken,
    projects: [
      {
        ref,
        key: projectKey(ref),
        name: `${name} app`,
        order: 0,
        ...(repositoryHint ? { repositoryHint } : {}),
      },
    ],
    environmentsByProject: new Map([["project-1", environments]]),
  });
}

function bound(overrides: Partial<BoundEnvironmentRendering> = {}): BoundEnvironmentRendering {
  return {
    renderEnvironment: (id) => <span>{id}</span>,
    selectedEnvironmentId: null,
    workingIds: new Set(),
    onDragEnd: () => undefined,
    onCreate: () => undefined,
    ...overrides,
  };
}

beforeEach(async () => {
  localStorage.removeItem(MACHINE_VIEW_STORAGE_KEY);
  useMachineViewStore.setState(INITIAL_MACHINE_VIEW_STATE, true);
  useRemoteWorkspaceStore.setState(INITIAL_REMOTE_WORKSPACE_STATE, true);
  installDesktopFake({
    list: connectionList([remoteConnection("a", "Machine A", "teal")]),
    datasets: { a: sharedIdDataset("idle") },
  });
  await portalStore.refresh();
  portalLayoutStore.setState({ layout: emptyPortalLayout(), loaded: true, error: null });
});

afterEach(() => {
  cleanup();
  appCommandStore(coordinatorActivityStore).getState().reset();
  useAppDialogStore.getState().close();
  uninstallDesktopFake();
  useMachineViewStore.setState(INITIAL_MACHINE_VIEW_STATE, true);
  useRemoteWorkspaceStore.setState(INITIAL_REMOTE_WORKSPACE_STATE, true);
  portalLayoutStore.setState({ layout: emptyPortalLayout(), loaded: false, error: null });
});

function fleet() {
  const laptop = remote("bk_laptop", "laptop", "blue", [
    environment("bk_laptop", "project-1", "b1", 0),
    environment("bk_laptop", "project-1", "b2", 1),
  ]);
  const studio = remote("bk_studio", "studio", "violet", [
    environment("bk_studio", "project-1", "m1", 0),
  ]);
  return [studio, laptop];
}

const rowNames = () =>
  screen
    .getAllByTestId("federated-environment-row")
    .map((row) => within(row).getByText(/^[bm]\d$/).textContent);

test("a repository lists every machine's environments directly under its heading", () => {
  const machines = fleet();
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={machines}
      shownIds={new Set(["bk_studio", "bk_laptop"])}
      ordering="machine"
      bound={bound()}
    />,
  );
  // No member headings, machine sections or project rows between heading and rows.
  expect(screen.queryByTestId("federated-project") === null).toBe(true);
  expect(screen.queryByTestId("machine-section-header") === null).toBe(true);
  expect(screen.getByText("2 machines · 0/3 environments")).toBeTruthy();
  expect(rowNames()).toEqual(["m1", "b1", "b2"]);
  // Each row's marker carries its own machine's colour.
  const rows = screen.getAllByTestId("federated-environment-row");
  expect(rows.map((row) => row.getAttribute("data-machine"))).toEqual([
    "bk_studio",
    "bk_laptop",
    "bk_laptop",
  ]);
});

test("a repository with no environments shows only its machine count", () => {
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={[remote("bk_studio", "studio", "violet", [])]}
      shownIds={new Set(["bk_studio"])}
      ordering="machine"
      bound={bound()}
    />,
  );
  const heading = screen.getByRole("button", { name: /^Open .* on studio/ });
  expect(within(heading).getByText("1 machine")).toBeTruthy();
  expect(screen.queryByText(/environments/) === null).toBe(true);
});

test("the + button opens New environment for the repository; the keyboard collapses too", () => {
  const machines = fleet();
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={machines}
      shownIds={new Set(["bk_studio", "bk_laptop"])}
      ordering="machine"
      bound={bound()}
    />,
  );
  const add = screen.getByRole("button", { name: "New environment in acme/app" });
  // A repository heading's chevron is a project's, never a folder's.
  expect(screen.queryByRole("button", { name: /Collapse folder/ }) === null).toBe(true);
  fireEvent.click(add);
  // No command node copy here, so it opens on the first machine shown.
  expect(createRequest()).toEqual({ nodeId: "bk_studio", projectId: "project-1" });

  const heading = screen.getByRole("button", { name: "Open acme/app on studio" });
  const chevron = screen.getByTestId("repository-collapse-toggle");
  expect(chevron.getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(heading, { key: "ArrowLeft" });
  expect(screen.queryAllByTestId("federated-environment-row")).toHaveLength(0);
  // The keyboard and the chevron drive the same state.
  expect(chevron.getAttribute("aria-expanded")).toBe("false");
  expect(chevron.getAttribute("aria-label")).toBe("Expand project acme/app");
  fireEvent.keyDown(heading, { key: "ArrowRight" });
  expect(screen.getAllByTestId("federated-environment-row")).toHaveLength(3);
  expect(chevron.getAttribute("aria-label")).toBe("Collapse project acme/app");
});

test("the + button of the window's own copy opens this window's dialog", () => {
  const onCreate = mock((_projectId: string) => undefined);
  const ref = projectRef("bk_self" as BackendId, "local-project");
  const local = machineView({
    connectionId: "bk_self",
    backendId: ref.backendId,
    name: "Desk",
    bound: true,
    projects: [{ ref, key: projectKey(ref), name: "app", order: 0, repositoryHint: REPO }],
    environmentsByProject: new Map([
      ["local-project", [environment("bk_self", "local-project", "l1", 0)]],
    ]),
  });
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={[local, ...fleet()]}
      shownIds={new Set(["bk_self", "bk_studio", "bk_laptop"])}
      ordering="machine"
      bound={bound({ onCreate })}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "New environment in acme/app" }));
  expect(onCreate).toHaveBeenCalledWith("local-project");
  expect(screen.getByTestId("repository-environment-row").textContent).toContain("l1");
});

test("Manual follows the stored order across machines; By machine keeps machine runs", () => {
  const machines = fleet();
  portalLayoutStore.setState({
    layout: {
      ...emptyPortalLayout(),
      manualOrderSupported: true,
      environmentOrder: {
        [REPO]: [
          environmentKey(environmentRef("bk_laptop" as BackendId, "b2")),
          environmentKey(environmentRef("bk_studio" as BackendId, "m1")),
          environmentKey(environmentRef("bk_laptop" as BackendId, "b1")),
        ],
      },
    },
    loaded: true,
    error: null,
  });
  const view = renderWithFederation(
    <RepositoryEnvironmentList
      machines={machines}
      shownIds={new Set(["bk_studio", "bk_laptop"])}
      ordering="manual"
      bound={bound()}
    />,
  );
  expect(rowNames()).toEqual(["b2", "m1", "b1"]);
  view.rerender(
    <RepositoryEnvironmentList
      machines={machines}
      shownIds={new Set(["bk_studio", "bk_laptop"])}
      ordering="machine"
      bound={bound()}
    />,
  );
  expect(rowNames()).toEqual(["m1", "b1", "b2"]);
});

test("a machine the filter hides takes its environments, and its heading's count, with it", () => {
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={fleet()}
      shownIds={new Set(["bk_laptop"])}
      ordering="machine"
      bound={bound()}
    />,
  );
  expect(rowNames()).toEqual(["b1", "b2"]);
  expect(screen.getByText("1 machine · 0/2 environments")).toBeTruthy();
});

test("a heading counts exactly the rows whose ring turns, and says it in words", () => {
  const working = (id: string, extra: Partial<FederatedEnvironment> = {}) => ({
    ...environment("bk_laptop", "project-1", id, 0),
    activity: "working" as const,
    ...extra,
  });
  const laptop = remote("bk_laptop", "laptop", "blue", [
    working("b1"),
    { ...environment("bk_laptop", "project-1", "b2", 1), buildActive: true },
    environment("bk_laptop", "project-1", "b3", 2),
    { ...environment("bk_laptop", "project-1", "b4", 3), activity: "waiting" },
    working("b5", { status: "stopped", environmentType: "containerized" }),
    working("b6", { deleting: true }),
    working("b7", { isProjectHome: true }),
  ]);
  const local = {
    ...remote("bk_self", "Desk", "teal", [
      environment("bk_self", "project-1", "l1", 0),
      { ...environment("bk_self", "project-1", "l2", 1), activity: "working" as const },
    ]),
    bound: true,
  };
  const list = (machines: MachineView[]) => (
    <RepositoryEnvironmentList
      machines={machines}
      shownIds={new Set(["bk_self", "bk_laptop"])}
      ordering="machine"
      // This window's stores know more than its summary: l1 works, l2 no longer does.
      bound={bound({ workingIds: new Set(["l1"]) })}
    />
  );
  const view = renderWithFederation(list([local, laptop]));
  const heading = screen.getByRole("button", { name: /^Open acme\/app on / });
  const turning = () =>
    screen
      .getAllByTestId("environment-status-marker")
      .filter((marker) => marker.getAttribute("data-state") === "working").length;
  // Two remote rows turn; the window's own row is drawn by its stub.
  expect(turning()).toBe(2);
  expect(within(heading).getByText("2 machines · 3/8 environments")).toBeTruthy();
  const description = () =>
    heading
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent);
  expect(description()).toContain("2 machines, 3 of 8 environments active");

  // An action in flight on a row replaces its ring by a spinner; the count follows.
  const key = environmentKey(environmentRef("bk_laptop" as BackendId, "b1"));
  act(() => void claimSidebarAction(key));
  expect(turning()).toBe(1);
  expect(within(heading).getByText("2 machines · 2/8 environments")).toBeTruthy();
  act(() => releaseSidebarAction(key));
  expect(within(heading).getByText("2 machines · 3/8 environments")).toBeTruthy();

  // The other machine cannot be reached: its rows still count, and none is active.
  view.rerender(
    <FederationProvider>
      {list([local, { ...laptop, transport: "unreachable" }])}
    </FederationProvider>,
  );
  expect(turning()).toBe(0);
  expect(within(heading).getByText("2 machines · 1/8 environments")).toBeTruthy();
});

test("a project with no repository is its own heading, named by the project", () => {
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={[
        remote(
          "bk_studio",
          "studio",
          "violet",
          [environment("bk_studio", "project-1", "m1", 0)],
          null,
        ),
      ]}
      shownIds={new Set(["bk_studio"])}
      ordering="machine"
      bound={bound()}
    />,
  );
  expect(screen.getByRole("button", { name: "Open studio app on studio" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "New environment in studio app" })).toBeTruthy();
});

test("the heading menu reaches each other machine's copy for a new environment", async () => {
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={fleet()}
      shownIds={new Set(["bk_studio", "bk_laptop"])}
      ordering="machine"
      bound={bound()}
    />,
  );
  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: "Open acme/app on studio" }));
  });
  const menu = await screen.findByRole("menu");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "New environment on laptop" }));
  expect(createRequest()).toEqual({ nodeId: "bk_laptop", projectId: "project-1" });
});

test("the heading menu lists the other machines in machine order, whatever the repository order", async () => {
  const [studio, laptop] = fleet();
  const tower = remote("bk_tower", "tower", "amber", []);
  // The stored repository order names tower's copy before laptop's. Its
  // revision keeps it when the fake command node's own layout is read.
  portalLayoutStore.setState({
    layout: {
      ...emptyPortalLayout(),
      revision: 99,
      repositoryOrder: [studio!, tower, laptop!].map((machine) => machine.projects[0]!.key),
    },
    loaded: true,
    error: null,
  });
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={[studio!, laptop!, tower]}
      shownIds={new Set(["bk_studio", "bk_laptop", "bk_tower"])}
      ordering="machine"
      bound={bound()}
    />,
  );
  await act(async () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: "Open acme/app on studio" }));
  });
  const menu = await screen.findByRole("menu");
  expect(
    within(menu)
      .getAllByRole("menuitem", { name: /^New environment on / })
      .map((item) => item.textContent),
  ).toEqual(["New environment on laptop", "New environment on tower"]);
});

function renderFleet() {
  renderWithFederation(
    <RepositoryEnvironmentList
      machines={fleet()}
      shownIds={new Set(["bk_studio", "bk_laptop"])}
      ordering="machine"
      bound={bound()}
    />,
  );
  const folder = document.querySelector<HTMLElement>("[data-project-folder]")!;
  return {
    folder,
    heading: () => screen.getByRole("button", { name: "Open acme/app on studio" }),
    add: () => screen.getByRole("button", { name: "New environment in acme/app" }),
    chevron: () => within(folder).getByTestId("repository-collapse-toggle"),
  };
}

test("shows a pending create below a collapsed repository without opening its children", () => {
  const { add, chevron } = renderFleet();
  fireEvent.click(chevron());
  fireEvent.click(add());
  const request = createRequest()!;
  let id!: string;
  act(() => {
    id = addPendingEnvironmentCreate({
      nodeId: request.nodeId as BackendId,
      projectId: request.projectId,
      name: "New worker",
      environmentType: "local",
    });
  });
  try {
    expect(screen.getByRole("status", { name: "Creating New worker" })).toBeTruthy();
    expect(chevron().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryAllByTestId("federated-environment-row")).toHaveLength(0);
  } finally {
    act(() => removePendingEnvironmentCreate(id));
  }
});

test("the chevron right of the + hides and shows the project's environments", () => {
  const { folder, heading, add, chevron } = renderFleet();
  // The chevron sits immediately after the +, last in the row.
  expect(add().nextElementSibling).toBe(chevron());
  expect(chevron().parentElement!.lastElementChild).toBe(chevron());
  expect(chevron().getAttribute("aria-expanded")).toBe("true");
  expect(chevron().getAttribute("aria-label")).toBe("Collapse project acme/app");
  expect(chevron().querySelector("svg")!.getAttribute("class")).toContain("rotate-90");

  fireEvent.click(chevron());
  expect(screen.queryAllByTestId("federated-environment-row")).toHaveLength(0);
  expect(chevron().getAttribute("aria-expanded")).toBe("false");
  expect(chevron().getAttribute("aria-label")).toBe("Expand project acme/app");
  expect(chevron().querySelector("svg")!.getAttribute("class")).not.toContain("rotate-90");
  // The heading, its subtitle and its + stay.
  expect(heading()).toBeTruthy();
  expect(within(folder).getByText("2 machines · 0/3 environments")).toBeTruthy();
  expect(add()).toBeTruthy();

  fireEvent.click(chevron());
  expect(screen.getAllByTestId("federated-environment-row")).toHaveLength(3);
  expect(chevron().getAttribute("aria-expanded")).toBe("true");
  expect(chevron().getAttribute("aria-label")).toBe("Collapse project acme/app");
});

test("the chevron only toggles: it neither opens, drags nor creates, and they never toggle", () => {
  const { heading, add, chevron } = renderFleet();
  expect(chevron().tagName).toBe("BUTTON");
  expect(chevron().getAttribute("type")).toBe("button");
  // Not the drag handle: the heading carries the sortable attributes.
  expect(chevron().getAttribute("aria-roledescription")).toBe(null);
  fireEvent.click(chevron());
  expect(useRemoteWorkspaceStore.getState().requests).toEqual({});

  fireEvent.click(chevron());
  fireEvent.click(add());
  expect(createRequest()).toEqual({ nodeId: "bk_studio", projectId: "project-1" });
  expect(useRemoteWorkspaceStore.getState().requests).toEqual({});
  expect(chevron().getAttribute("aria-expanded")).toBe("true");

  useAppDialogStore.getState().close();
  fireEvent.click(heading());
  expect(useRemoteWorkspaceStore.getState().requests.bk_studio?.request).toMatchObject({
    projectId: "project-1",
  });
  expect(createRequest()).toBeNull();
  expect(chevron().getAttribute("aria-expanded")).toBe("true");
  expect(screen.getAllByTestId("federated-environment-row")).toHaveLength(3);
});

test("the chevron, the context menu and the heading's arrow keys agree", async () => {
  const { folder, heading, chevron } = renderFleet();
  const key = repositoryCollapseKey(folder.getAttribute("data-project-folder")!);

  fireEvent.click(chevron());
  expect(useMachineViewStore.getState().collapsedFolderKeys).toContain(key);
  await act(async () => {
    fireEvent.contextMenu(heading());
  });
  let menu = await screen.findByRole("menu");
  fireEvent.click(within(menu).getByRole("menuitem", { name: "Expand" }));
  expect(chevron().getAttribute("aria-expanded")).toBe("true");
  expect(useMachineViewStore.getState().collapsedFolderKeys).not.toContain(key);

  // Right on an expanded heading leaves it as it is; Left collapses it.
  fireEvent.keyDown(heading(), { key: "ArrowRight" });
  expect(chevron().getAttribute("aria-expanded")).toBe("true");
  fireEvent.keyDown(heading(), { key: "ArrowLeft" });
  expect(chevron().getAttribute("aria-expanded")).toBe("false");
  await act(async () => {
    fireEvent.contextMenu(heading());
  });
  menu = await screen.findByRole("menu");
  expect(within(menu).getByRole("menuitem", { name: "Expand" })).toBeTruthy();
  expect(within(menu).queryByRole("menuitem", { name: "Collapse" }) === null).toBe(true);
});

test("rehydrates a collapse saved by the repository chevron", async () => {
  const { folder, chevron } = renderFleet();
  const key = repositoryCollapseKey(folder.getAttribute("data-project-folder")!);
  fireEvent.click(chevron());
  const snapshot = localStorage.getItem(MACHINE_VIEW_STORAGE_KEY)!;
  expect(JSON.parse(snapshot).state.collapsedFolderKeys).toContain(key);

  // Discard in-memory collapse state and restore the snapshot overwritten by the reset.
  cleanup();
  useMachineViewStore.setState(INITIAL_MACHINE_VIEW_STATE, true);
  expect(useMachineViewStore.getState().collapsedFolderKeys).not.toContain(key);
  localStorage.setItem(MACHINE_VIEW_STORAGE_KEY, snapshot);
  await useMachineViewStore.persist.rehydrate();

  const again = renderFleet();
  expect(again.heading()).toBeTruthy();
  expect(again.chevron().getAttribute("aria-label")).toBe("Expand project acme/app");
  expect(again.chevron().getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryAllByTestId("federated-environment-row")).toHaveLength(0);
});

function boundCopy() {
  const ref = projectRef("bk_self" as BackendId, "local-project");
  return machineView({
    connectionId: "bk_self",
    backendId: ref.backendId,
    name: "Desk",
    bound: true,
    projects: [{ ref, key: projectKey(ref), name: "app", order: 0, repositoryHint: REPO }],
    environmentsByProject: new Map([["local-project", []]]),
  });
}

test("the coordinator's activity rings the repository heading's tile", async () => {
  invokeMock.mockImplementation(async (command: string) =>
    command === COORDINATOR_ACTIVITY_COMMAND ? { projects: { "local-project": "working" } } : [],
  );
  try {
    renderWithFederation(
      <RepositoryEnvironmentList
        machines={[boundCopy(), ...fleet()]}
        shownIds={new Set(["bk_self", "bk_studio", "bk_laptop"])}
        ordering="machine"
        bound={bound()}
      />,
    );
    const icon = () =>
      within(screen.getByTestId("federated-repository-list")).getByTestId(
        "coordinator-activity-icon",
      );
    await waitFor(() => expect(icon().dataset.state).toBe("working"));
    // The tile sits inside the ring, and the heading names the state in text.
    expect(within(icon()).getByTestId("command-node-home-icon")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /^Open acme\/app.*, Coordinator working$/ }),
    ).toBeTruthy();

    act(() =>
      appCommandStore(coordinatorActivityStore).setState({
        projects: new Map([["local-project", "waiting"]]),
      }),
    );
    expect(icon().dataset.state).toBe("waiting");
    expect(
      screen.getByRole("button", { name: /^Open acme\/app.*, Coordinator waiting for you$/ }),
    ).toBeTruthy();

    act(() => appCommandStore(coordinatorActivityStore).setState({ projects: new Map() }));
    expect(icon().dataset.state).toBe("idle");
    expect(screen.queryByRole("button", { name: /Coordinator/ }) === null).toBe(true);
  } finally {
    invokeMock.mockReset();
  }
});

test("the heading follows the default remote coordinator across transitions and same-id copies", () => {
  const [studio, laptop] = fleet();
  const view = (activity?: "waiting" | "working", offline = false) => (
    <RepositoryEnvironmentList
      machines={[
        {
          ...studio!,
          projects: [
            { ...studio!.projects[0]!, ...(activity ? { coordinatorActivity: activity } : {}) },
          ],
          ...(offline ? { freshness: "stale" as const } : {}),
        },
        { ...laptop!, projects: [{ ...laptop!.projects[0]!, coordinatorActivity: "working" }] },
      ]}
      shownIds={new Set(["bk_studio", "bk_laptop"])}
      ordering="machine"
      bound={bound()}
    />
  );
  const rendered = renderWithFederation(view());
  const icon = () => screen.getByTestId("coordinator-activity-icon");
  act(() =>
    appCommandStore(coordinatorActivityStore).setState({
      projects: new Map([["project-1", "working"]]),
    }),
  );
  expect(icon().dataset.state).toBe("idle");
  rendered.rerender(view("working"));
  expect(screen.getByTestId("coordinator-activity-ring").className).toContain(
    "environment-working-spinner",
  );
  expect(screen.getByRole("button", { name: /Coordinator working$/ })).toBeTruthy();
  rendered.rerender(view("waiting"));
  expect(icon().dataset.state).toBe("waiting");
  rendered.rerender(view("working", true));
  expect(icon().dataset.state).toBe("idle");
  rendered.rerender(view());
  expect(icon().dataset.state).toBe("idle");
});
