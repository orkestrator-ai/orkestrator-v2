import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { projectKey, projectRef, type BackendId } from "@orkestrator/protocol/federation";
import { expectDomAbsent } from "../../../../../tests/bounded-test-diagnostics";
import { FederationProvider } from "@/components/federation/FederationProvider";
import type { MachineView } from "@/lib/federation/aggregate";
import {
  SELF_NODE_ID,
  OUTCOME_UNKNOWN,
  type InvokeCall,
  connectionList,
  installDesktopFake,
  remoteConnection,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { portalStore } from "@/lib/portal/portal-store";
import { onGlobalSettingsRequest } from "@/lib/settings-navigation";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { configStore } from "@/stores/configStore";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores/uiStore";
import type { Environment, Project } from "@/types";
import { ProjectSearchBar } from "./ProjectSearchBar";
import { selectOnNode } from "@/test/node-selection";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { noteAuthoritativeRead } from "@/lib/node-scope/snapshot-sync";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { appCommandStore } from "@/test/app-command-store";

const INITIAL_MACHINE_VIEW_STATE = useMachineViewStore.getState();
const INITIAL_REMOTE_WORKSPACE_STATE = useRemoteWorkspaceStore.getState();

const localProject: Project = {
  id: "ork-local",
  name: "orkestrator-v2",
  gitUrl: "https://github.com/acme/orkestrator-v2.git",
  localPath: "/code/orkestrator-v2",
  addedAt: "2026-01-01T00:00:00.000Z",
  order: 0,
};

const localEnvironment: Environment = {
  id: "env-local",
  projectId: "ork-local",
  name: "main",
  branch: "main",
  containerId: null,
  status: "running",
  prUrl: null,
  prState: null,
  hasMergeConflicts: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastActivityAt: "2026-09-13T08:00:00.000Z",
  networkAccessMode: "restricted",
  order: 0,
  environmentType: "local",
};

const LAPTOP = remoteConnection("laptop", "laptop", "teal");
const STUDIO = remoteConnection("studio", "studio", "rose", { transport: "unreachable" });

function install(respond?: (call: InvokeCall) => unknown) {
  return installDesktopFake({
    list: connectionList([LAPTOP, STUDIO]),
    respond,
    datasets: {
      laptop: {
        projects: [
          {
            id: "tg",
            name: "telegram-scraper",
            gitUrl: "git@github.com:acme/telegram-scraper.git",
            order: 0,
          },
          {
            id: "ork-3",
            name: "orkestrator-v2",
            gitUrl: "https://github.com/acme/orkestrator-v2.git",
            order: 1,
            defaultBranch: "develop",
          },
        ],
        environments: {
          "ork-3": [
            {
              id: "run",
              projectId: "ork-3",
              name: "run-desktop-app",
              branch: "develop",
              status: "stopped",
              environmentType: "local",
              worktreePath: "/Users/someone/worktrees/run-desktop-wt",
            },
          ],
        },
      },
      studio: {
        projects: [
          {
            id: "ork-m",
            name: "orkestrator-v2",
            gitUrl: "https://github.com/acme/orkestrator-v2.git",
            order: 0,
          },
        ],
        environments: {},
      },
    },
  });
}

function renderSearch(projects = [localProject], environments = [localEnvironment]) {
  const onSelectProject = mock((_projectId: string) => undefined);
  const onSelectEnvironment = mock((_environmentId: string) => undefined);
  const onSelectMachineProject = mock((_machine: MachineView, _projectId: string) => undefined);
  renderInAppCommandScope(
    <FederationProvider>
      <ProjectSearchBar
        projects={projects}
        environments={environments}
        onSelectProject={onSelectProject}
        onSelectEnvironment={onSelectEnvironment}
        onSelectMachineProject={onSelectMachineProject}
      />
    </FederationProvider>,
  );
  return { onSelectProject, onSelectEnvironment, onSelectMachineProject };
}

async function openAndType(query: string) {
  fireEvent.click(screen.getByTestId("project-search-trigger"));
  const input = await screen.findByRole("combobox", { name: "Search projects and environments" });
  fireEvent.change(input, { target: { value: query } });
  return input;
}

function option(name: string | RegExp) {
  return screen.findByRole("option", { name });
}

describe("ProjectSearchBar across machines", () => {
  beforeEach(() => {
    if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
    localStorage.removeItem("machine-view-storage");
    useMachineViewStore.setState(INITIAL_MACHINE_VIEW_STATE, true);
    useRemoteWorkspaceStore.setState(INITIAL_REMOTE_WORKSPACE_STATE, true);
    appCommandStore(uiStore).setState({ recentProjectIds: [] });
    appCommandStore(configStore).setState((state) => ({
      config: { ...state.config, repositories: {} },
    }));
    install();
  });

  afterEach(() => {
    cleanup();
    uninstallDesktopFake();
    useMachineViewStore.setState(INITIAL_MACHINE_VIEW_STATE, true);
    useRemoteWorkspaceStore.setState(INITIAL_REMOTE_WORKSPACE_STATE, true);
    localStorage.removeItem("machine-view-storage");
  });

  for (const state of ["current", "stale", "blocked"] as const) {
    test(`remote search hit reacts to the checks setting with an unchanged ${state} PR summary`, async () => {
      const initialConfig = appCommandStore(configStore).getState().config;
      try {
        appCommandStore(configStore)
          .getState()
          .updateGlobalConfig({ autoMergeRequireChecks: true });
        renderSearch();
        await openAndType("run-desktop");
        await option("run-desktop-app, environment of orkestrator-v2 on laptop");
        act(() =>
          portalStore.store.setState((current) => ({
            nodes: current.nodes.map((node) =>
              node.nodeId !== "bk_laptop"
                ? node
                : {
                    ...node,
                    freshness: state === "stale" ? "stale" : "current",
                    environments: node.environments.map((environment) => ({
                      ...environment,
                      environmentType: "local",
                      prState: "open",
                      prHasMergeConflicts: false,
                      prMergeability: state === "blocked" ? "blocked" : "unstable",
                      prMonitorConfirmed: true,
                      prCheckSummary: { passed: 13, total: 14, pending: 0 },
                    })),
                  },
            ),
          })),
        );
        const nodes = portalStore.getState().nodes;
        const row = await option(
          new RegExp("run-desktop-app, environment of orkestrator-v2 on laptop"),
        );
        for (const requireChecks of [true, false, true]) {
          act(() =>
            appCommandStore(configStore)
              .getState()
              .updateGlobalConfig({ autoMergeRequireChecks: requireChecks }),
          );
          expect(row.querySelector("[data-merge-ready]") !== null).toBe(
            state === "current" && !requireChecks,
          );
          expect(portalStore.getState().nodes).toBe(nodes);
        }
      } finally {
        cleanup();
        appCommandStore(configStore).setState({ config: initialConfig });
      }
    });
  }

  test("finds another machine's project with no environments in the one merged list", async () => {
    const { onSelectMachineProject } = renderSearch();
    const input = await openAndType("tel");
    const row = await option("telegram-scraper, project on laptop");
    expect(within(row).getByText("laptop")).toBeTruthy();
    expect(within(row).getByTestId("machine-dot")).toBeTruthy();
    expectDomAbsent(screen.queryByText("Other machines"), "separate machines section");
    expectDomAbsent(
      screen.queryByText("No projects or environments match that search."),
      "no-match message",
    );

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectMachineProject).toHaveBeenCalledTimes(1);
    const [machine, projectId] = onSelectMachineProject.mock.calls[0]!;
    expect([machine.name, projectId]).toEqual(["laptop", "tg"]);
    // Opened on its machine as well, as its sidebar row opens it.
    expect(useRemoteWorkspaceStore.getState().active).toMatchObject({
      nodeId: "bk_laptop",
      projectId: "tg",
      environmentId: null,
    });
    expect(useRemoteWorkspaceStore.getState().requests.bk_laptop?.request).toMatchObject({
      projectId: "tg",
      landingTab: "coordinator",
    });
  });

  test("a project's row shows its active count and describes the row with it in words", async () => {
    const activity = appCommandStore(agentActivityStore);
    const initial = activity.getState();
    try {
      renderSearch();
      await openAndType("orkestrator");
      const remote = await option("orkestrator-v2, project on laptop");
      const local = await option("orkestrator-v2, project on This computer");
      const count = (row: HTMLElement) => ({
        shown: within(row).getByText(/^\d+\/\d+$/).textContent,
        description: document.getElementById(row.getAttribute("aria-describedby") ?? "")
          ?.textContent,
      });
      const idle = { shown: "0/1", description: "0 of 1 environment active" };
      const working = { shown: "1/1", description: "1 of 1 environment active" };
      expect([count(remote), count(local)]).toEqual([idle, idle]);

      // The other machine's environment starts working, by its summary.
      act(() =>
        portalStore.store.setState((current) => ({
          nodes: current.nodes.map((node) =>
            node.nodeId === "bk_laptop"
              ? {
                  ...node,
                  environments: node.environments.map((environment) => ({
                    ...environment,
                    activity: "working" as const,
                  })),
                }
              : node,
          ),
        })),
      );
      expect([count(remote), count(local)]).toEqual([working, idle]);

      // This machine's starts too, by its live activity.
      act(() =>
        activity.setState({
          containerStates: { [localEnvironment.id]: "working" },
          containerStateUpdatedAt: { [localEnvironment.id]: "2026-09-13T09:00:00.000Z" },
        }),
      );
      expect([count(remote), count(local)]).toEqual([working, working]);
    } finally {
      cleanup();
      activity.setState(initial, true);
    }
  });

  test("search opens a paired checkout on its machine without a Coordinator hint", async () => {
    const store = appCommandStore(projectStore);
    const initial = store.getState();
    try {
      store.getState().setProjects([localProject]);
      renderSearch();
      await openAndType("orkestrator");
      fireEvent.click(await option("orkestrator-v2, project on laptop"));
      expect(useRemoteWorkspaceStore.getState().requests.bk_laptop?.request).toEqual({
        projectId: "ork-3",
      });
    } finally {
      act(() => store.setState(initial, true));
    }
  });

  test("lists a project once per machine, each labelled, offline rows greyed with the note", async () => {
    renderSearch();
    await openAndType("orkestrator");
    await option("orkestrator-v2, project on laptop");
    const rows = screen
      .getAllByRole("option")
      .filter((row) => row.getAttribute("data-testid")?.startsWith("project-search-item"));
    const projectRows = rows.filter((row) => /, project on /.test(row.getAttribute("aria-label")!));
    expect(projectRows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "orkestrator-v2, project on This computer",
      "orkestrator-v2, project on laptop",
      "orkestrator-v2, project on studio, offline",
    ]);
    const offline = projectRows[2]!;
    expect(offline.getAttribute("data-availability")).toBe("offline");
    expect(offline.className).toContain("opacity-60");
    expect(within(offline).getByTestId("project-search-availability").textContent).toBe("offline");
    expect(screen.getByTestId("federated-search-incomplete")).toBeTruthy();
  });

  test("remote rows match on branch and worktree directory and show primary from the leaf", async () => {
    renderSearch();
    await openAndType("run-desktop-wt");
    const row = await option("run-desktop-app, environment of orkestrator-v2 on laptop");
    // laptop sent its configured default branch, so its develop worktree is primary.
    expect(within(row).getByText("primary")).toBeTruthy();
  });

  test("Alt+Down and the machine filter apply to other machines' rows", async () => {
    renderSearch();
    const input = await openAndType("orkestrator");
    await option("run-desktop-app, environment of orkestrator-v2 on laptop");

    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    expect(await screen.findByLabelText("Filter results: Projects")).toBeTruthy();
    expectDomAbsent(
      screen.queryByRole("option", { name: /run-desktop-app/ }),
      "remote environment under the projects filter",
    );
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    expect(await screen.findByLabelText("Filter results: Environments")).toBeTruthy();
    expectDomAbsent(
      screen.queryByRole("option", { name: "orkestrator-v2, project on laptop" }),
      "remote project under the environments filter",
    );
    // Actions, Settings and History, then back to All.
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    expect(await screen.findByLabelText("Filter results: All")).toBeTruthy();

    fireEvent.pointerDown(screen.getByTestId("project-search-filter"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /laptop/ }));
    expect(await screen.findByLabelText("Filter results: All, laptop")).toBeTruthy();
    await waitFor(() =>
      expectDomAbsent(
        screen.queryByRole("option", { name: "orkestrator-v2, project on This computer" }),
        "this machine's project under the laptop filter",
      ),
    );
    expect(screen.getByRole("option", { name: "orkestrator-v2, project on laptop" })).toBeTruthy();
    // studio is out of scope, so its absence no longer makes the results incomplete.
    expectDomAbsent(screen.queryByTestId("federated-search-incomplete"), "incomplete note");

    fireEvent.pointerDown(screen.getByTestId("project-search-filter"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^This machine/ }));
    expect(await screen.findByLabelText("Filter results: All, This computer")).toBeTruthy();
    await waitFor(() =>
      expectDomAbsent(
        screen.queryByRole("option", { name: "orkestrator-v2, project on laptop" }),
        "laptop project under the this-machine filter",
      ),
    );
  });

  for (const scope of ["remote", "local"] as const) {
    test(`an empty ${scope} machine keeps query-specific no-match copy`, async () => {
      if (scope === "remote") {
        uninstallDesktopFake();
        installDesktopFake({
          list: connectionList([LAPTOP]),
          datasets: { laptop: { projects: [], environments: {} } },
        });
      }
      renderSearch(scope === "local" ? [] : [localProject], []);
      const input = await openAndType("telegram");
      await waitFor(() => expect(portalStore.getState().nodes.length).toBeGreaterThan(0));
      fireEvent.pointerDown(screen.getByTestId("project-search-filter"));
      fireEvent.click(
        await screen.findByRole("menuitemradio", {
          name: scope === "remote" ? /laptop/ : /^This machine/,
        }),
      );
      expect(
        await screen.findByText("No projects or environments match that search."),
      ).toBeTruthy();
      expectDomAbsent(screen.queryByText("No projects yet"), "global empty-state copy");
      fireEvent.change(input, { target: { value: "" } });
      expect(
        await screen.findByText(
          scope === "remote" ? "No projects on laptop" : "No projects on this machine",
        ),
      ).toBeTruthy();
    });
  }

  test("shows the initial empty state when no machine has projects", async () => {
    uninstallDesktopFake();
    installDesktopFake({
      list: connectionList([LAPTOP]),
      datasets: { laptop: { projects: [], environments: {} } },
    });
    renderSearch([], []);
    await openAndType("");
    expect(await screen.findByText("No projects yet")).toBeTruthy();
  });

  test("arrow keys traverse local and remote projects before Enter reveals and opens the remote project", async () => {
    const { onSelectProject, onSelectEnvironment, onSelectMachineProject } = renderSearch();
    const input = await openAndType("orkestrator");
    const local = await option("orkestrator-v2, project on This computer");
    const remote = await option("orkestrator-v2, project on laptop");

    expect(local.getAttribute("aria-selected")).toBe("true");
    for (const [key, selected, unselected] of [
      ["ArrowDown", remote, local],
      ["ArrowUp", local, remote],
      ["ArrowDown", remote, local],
    ] as const) {
      fireEvent.keyDown(input, { key });
      expect(selected.getAttribute("aria-selected")).toBe("true");
      expect(unselected.getAttribute("aria-selected")).toBe("false");
      expect(input.getAttribute("aria-activedescendant")).toBe(selected.id);
    }
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectMachineProject).toHaveBeenCalledTimes(1);
    expect(onSelectMachineProject).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "bk_laptop" }),
      "ork-3",
    );
    expect(useRemoteWorkspaceStore.getState().active).toMatchObject({
      nodeId: "bk_laptop",
      projectId: "ork-3",
    });
    expect(onSelectProject).not.toHaveBeenCalled();
    expect(onSelectEnvironment).not.toHaveBeenCalled();
    expectDomAbsent(screen.queryByRole("combobox"), "palette after remote project selection");
  });

  test("arrow keys traverse local and remote environments before Enter opens the remote workspace", async () => {
    const { onSelectProject, onSelectEnvironment, onSelectMachineProject } = renderSearch();
    const input = await openAndType("orkestrator");
    await option("run-desktop-app, environment of orkestrator-v2 on laptop");
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    const local = await option("main, environment of orkestrator-v2 on This computer");
    const remote = await option("run-desktop-app, environment of orkestrator-v2 on laptop");

    expect(local.getAttribute("aria-selected")).toBe("true");
    for (const [key, selected, unselected] of [
      ["ArrowDown", remote, local],
      ["ArrowUp", local, remote],
      ["ArrowDown", remote, local],
    ] as const) {
      fireEvent.keyDown(input, { key });
      expect(selected.getAttribute("aria-selected")).toBe("true");
      expect(unselected.getAttribute("aria-selected")).toBe("false");
      expect(input.getAttribute("aria-activedescendant")).toBe(selected.id);
    }
    fireEvent.keyDown(input, { key: "Enter" });
    expect(useRemoteWorkspaceStore.getState().active).toMatchObject({
      nodeId: "bk_laptop",
      projectId: "ork-3",
      environmentId: "run",
    });
    expect(onSelectProject).not.toHaveBeenCalled();
    expect(onSelectEnvironment).not.toHaveBeenCalled();
    expect(onSelectMachineProject).not.toHaveBeenCalled();
    expectDomAbsent(screen.queryByRole("combobox"), "palette after remote environment selection");
  });

  for (const close of ["Escape", "selection"] as const) {
    test(`closing via ${close} resets the machine filter when the palette reopens`, async () => {
      renderSearch();
      const input = await openAndType("orkestrator");
      await option("orkestrator-v2, project on laptop");
      fireEvent.pointerDown(screen.getByTestId("project-search-filter"));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /laptop/ }));
      expect(await screen.findByLabelText("Filter results: All, laptop")).toBeTruthy();
      expectDomAbsent(
        screen.queryByRole("option", { name: "orkestrator-v2, project on This computer" }),
        "local project while scoped to laptop",
      );

      if (close === "Escape") fireEvent.keyDown(input, { key: "Escape" });
      else fireEvent.click(await option("orkestrator-v2, project on laptop"));
      expectDomAbsent(screen.queryByRole("combobox"), "closed palette");

      await openAndType("orkestrator");
      expect(await screen.findByLabelText("Filter results: All")).toBeTruthy();
      expect(await option("orkestrator-v2, project on This computer")).toBeTruthy();
      expect(await option("orkestrator-v2, project on laptop")).toBeTruthy();
      expect(await option("orkestrator-v2, project on studio, offline")).toBeTruthy();
      fireEvent.pointerDown(screen.getByTestId("project-search-filter"));
      expect(
        (await screen.findByRole("menuitemradio", { name: "All machines" })).getAttribute(
          "aria-checked",
        ),
      ).toBe("true");
    });
  }

  test("a remote environment opens on its machine and is recorded as recently used", async () => {
    const { onSelectEnvironment } = renderSearch();
    await openAndType("run-desktop");
    fireEvent.click(await option("run-desktop-app, environment of orkestrator-v2 on laptop"));
    expect(onSelectEnvironment).not.toHaveBeenCalled();
    expect(useRemoteWorkspaceStore.getState().active?.nodeId).toBe("bk_laptop");
    expect(useMachineViewStore.getState().recentKeys).toContain(
      projectKey(projectRef("bk_laptop" as BackendId, "ork-3")),
    );
  });

  test("the empty-query recent list includes a recently used remote project first", async () => {
    useMachineViewStore.setState({
      recentKeys: [projectKey(projectRef("bk_laptop" as BackendId, "tg"))],
    });
    renderSearch();
    fireEvent.click(screen.getByTestId("project-search-trigger"));
    await option("telegram-scraper, project on laptop");
    const projectRows = screen
      .getAllByRole("option")
      .filter((row) => /, project on /.test(row.getAttribute("aria-label") ?? ""));
    expect(projectRows[0]!.getAttribute("aria-label")).toBe("telegram-scraper, project on laptop");
    expect(screen.getByText("Recent projects")).toBeTruthy();
  });
  test("qualifies legacy local recents behind machine recents without duplicating rows", async () => {
    const localProjects = ["unranked", "legacy-second", "tg", "overlap", "modern"].map(
      (id, order) => ({ ...localProject, id, name: id, order }),
    );
    appCommandStore(uiStore).setState({ recentProjectIds: ["tg", "legacy-second", "overlap"] });
    useMachineViewStore.setState({
      recentKeys: [
        projectKey(projectRef("bk_laptop" as BackendId, "tg")),
        projectKey(projectRef(SELF_NODE_ID, "modern")),
        projectKey(projectRef(SELF_NODE_ID, "overlap")),
      ],
    });
    renderSearch(localProjects, []);
    await openAndType("");
    await option("telegram-scraper, project on laptop");
    const labels = screen
      .getAllByRole("option")
      .filter((row) => /, project on /.test(row.getAttribute("aria-label") ?? ""))
      .map((row) => row.getAttribute("aria-label"));
    expect(labels).toEqual([
      "telegram-scraper, project on laptop",
      "modern, project on This computer",
      "overlap, project on This computer",
      "tg, project on This computer",
      "legacy-second, project on This computer",
      "unranked, project on This computer",
      "orkestrator-v2, project on laptop",
      "orkestrator-v2, project on studio, offline",
    ]);
  });

  test("navigation in another node's workspace leads the empty-query recent results", async () => {
    renderSearch();
    await openAndType("telegram");
    await option("telegram-scraper, project on laptop");
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    act(() => {
      useRemoteWorkspaceStore.getState().open("bk_laptop", { projectId: "tg" });
      selectOnNode("bk_laptop", { projectId: "ork-3", environmentId: "run" });
    });
    await openAndType("");
    const rows = screen.getAllByRole("option");
    expect(
      rows
        .find((row) => /, project on /.test(row.getAttribute("aria-label") ?? ""))
        ?.getAttribute("aria-label"),
    ).toBe("orkestrator-v2, project on laptop");
    expect(
      rows
        .find((row) => /, environment of /.test(row.getAttribute("aria-label") ?? ""))
        ?.getAttribute("aria-label"),
    ).toBe("run-desktop-app, environment of orkestrator-v2 on laptop");
  });

  for (const state of ["loading", "truncated"] as const) {
    test(`empty-query recent results warn about a ${state} machine with no rows`, async () => {
      renderSearch();
      await openAndType("");
      await option("telegram-scraper, project on laptop");
      act(() =>
        portalStore.store.setState((current) => ({
          nodes: current.nodes.map((node) =>
            node.nodeId === "bk_studio"
              ? {
                  ...node,
                  available: true,
                  view: {
                    ...node.view,
                    connection: { ...node.view.connection, state: "connected" },
                  },
                  freshness: state === "loading" ? "initializing" : "current",
                  loadedAt: state === "loading" ? null : 1,
                  truncated: state === "truncated",
                  projects: [],
                  environments: [],
                }
              : node,
          ),
        })),
      );
      expect(screen.getByTestId("federated-search-incomplete")).toBeTruthy();
      fireEvent.pointerDown(screen.getByTestId("project-search-filter"));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /laptop/ }));
      await waitFor(() =>
        expectDomAbsent(
          screen.queryByTestId("federated-search-incomplete"),
          "incomplete note for a complete machine",
        ),
      );
    });
  }

  test("a forgotten frozen owner leaves History unavailable until explicitly refreshed", async () => {
    renderSearch();
    await waitFor(() =>
      expect(portalStore.getState().nodes.some((node) => node.nodeId === "bk_laptop")).toBe(true),
    );
    const layouts = appCommandStore(paneLayoutStore).getState();
    act(() => {
      layouts.initialize(null, localEnvironment.id);
      layouts.addTab(
        layouts.getActivePaneId(localEnvironment.id)!,
        {
          id: "local-history",
          type: "agent-native",
          displayTitle: "unique-history",
        },
        localEnvironment.id,
      );
      useRemoteWorkspaceStore
        .getState()
        .open("bk_laptop", { projectId: "ork-3", environmentId: "run" });
    });
    await openAndType("unique-history");
    act(() => {
      portalStore.store.setState((state) => ({
        nodes: state.nodes.filter((node) => node.nodeId !== "bk_laptop"),
      }));
      useRemoteWorkspaceStore.getState().closeNode("bk_laptop");
    });
    await screen.findByText("Open tabs could not be searched.");
    expectDomAbsent(
      screen.queryByTestId("command-palette-history-local-history"),
      "local fallback",
    );
    fireEvent.click(screen.getByRole("button", { name: "Use what is shown" }));
    await screen.findByTestId("command-palette-history-local-history");
    act(() =>
      layouts.removeTab(
        layouts.getActivePaneId(localEnvironment.id)!,
        "local-history",
        localEnvironment.id,
      ),
    );
  });

  for (const dockerAvailable of [true, false]) {
    test(
      dockerAvailable
        ? "sends remote Stop once after the shown workspace changes"
        : "Docker recovery targets the failed check's machine",
      async () => {
        const fake = install((call) =>
          call.command === "run_environment_lifecycle" ? OUTCOME_UNKNOWN : undefined,
        );
        renderSearch([localProject], [{ ...localEnvironment, id: "run" }]);
        await waitFor(() =>
          expect(portalStore.getState().nodes.some((node) => node.nodeId === "bk_laptop")).toBe(
            true,
          ),
        );
        act(() => {
          portalStore.store.setState((state) => ({
            nodes: state.nodes.map((node) =>
              node.nodeId !== "bk_laptop"
                ? node
                : {
                    ...node,
                    environments: node.environments.map((environment) => ({
                      ...environment,
                      environmentType: "containerized",
                      status: "running",
                      dockerAvailable,
                    })),
                  },
            ),
          }));
          useRemoteWorkspaceStore
            .getState()
            .open("bk_laptop", { projectId: "ork-3", environmentId: "run" });
        });
        const input = await openAndType(dockerAvailable ? "stop" : "start environment");
        const row = await screen.findByTestId(
          `command-palette-item-environment.${dockerAvailable ? "stop" : "start"}`,
        );
        const requested = mock((_section, _machine) => undefined);
        const unsubscribe = onGlobalSettingsRequest(requested);
        try {
          if (dockerAvailable) fireEvent.click(row);
          act(() => useRemoteWorkspaceStore.getState().closeNode("bk_laptop"));
          if (dockerAvailable) {
            fireEvent.click(await screen.findByTestId("command-palette-confirm-run"));
            await waitFor(() =>
              expect(fake.callsTo("laptop", "run_environment_lifecycle")).toEqual([
                {
                  connectionId: "laptop",
                  command: "run_environment_lifecycle",
                  args: expect.objectContaining({ kind: "stop", environmentIds: ["run"] }),
                },
              ]),
            );
            expect(fake.outcomes).toHaveLength(1);
            expect(
              fake.calls.filter((call) => call.command === "run_environment_lifecycle"),
            ).toHaveLength(1);
          } else {
            expect(row.textContent).toContain("Open Docker settings");
            fireEvent.keyDown(input, { key: "Enter" });
            expect(requested).toHaveBeenCalledWith("docker", "bk_laptop");
          }
        } finally {
          unsubscribe();
        }
      },
    );
  }

  test("a remote History row and the Changes panel route to the frozen remote scope", async () => {
    renderSearch();
    await waitFor(() =>
      expect(portalStore.getState().nodes.some((node) => node.nodeId === "bk_laptop")).toBe(true),
    );
    const scope = getWindowScope().open({
      role: "leaf",
      client: new FakeNodeClient({ nodeId: "bk_laptop" as BackendId }),
      tier: "warm",
    });
    try {
      const layouts = scope.store(paneLayoutStore).getState();
      act(() => {
        layouts.initialize(null, "run");
        layouts.addTab(
          layouts.getActivePaneId("run")!,
          { id: "remote-tab", type: "agent-native", displayTitle: "unique-history" },
          "run",
        );
        useRemoteWorkspaceStore
          .getState()
          .open("bk_laptop", { projectId: "ork-3", environmentId: "run" });
      });
      await openAndType("unique-history");
      fireEvent.click(await screen.findByTestId("command-palette-history-remote-tab"));
      const remote = useRemoteWorkspaceStore.getState();
      expect(remote.active?.nodeId).toBe("bk_laptop");
      expect(remote.requests["bk_laptop"]?.request.workTarget).toMatchObject({
        type: "worker-tab",
        projectId: "ork-3",
        environmentId: "run",
        tabId: "remote-tab",
      });
      await openAndType("open changes");
      fireEvent.click(await screen.findByTestId("command-palette-item-environment.open-changes"));
      expect(useRemoteWorkspaceStore.getState().requests["bk_laptop"]?.request).toMatchObject({
        environmentId: "run",
        filesPanelTab: "changes",
      });
    } finally {
      scope.dispose();
    }
  });

  test("a disconnected past-session owner refuses activation and relists on reconnect", async () => {
    renderSearch();
    await waitFor(() =>
      expect(portalStore.getState().nodes.some((node) => node.nodeId === "bk_laptop")).toBe(true),
    );
    const list = mock(async () => [
      { sessionId: "remote-past", title: "Unique past conversation" },
    ]);
    const client = new FakeNodeClient({
      nodeId: "bk_laptop" as BackendId,
      invoke: {
        list_native_agent_resumable_sessions: list,
        get_pane_layout: null,
        save_pane_layout: { revision: 1 },
      },
    });
    const scope = getWindowScope().open({ role: "leaf", client, tier: "warm" });
    const layouts = scope.store(paneLayoutStore).getState();
    const setTransport = (state: "connected" | "unavailable") =>
      act(() =>
        portalStore.store.setState((current) => ({
          nodes: current.nodes.map((node) =>
            node.nodeId === "bk_laptop"
              ? { ...node, view: { ...node.view, connection: { ...node.view.connection, state } } }
              : node,
          ),
        })),
      );
    try {
      act(() => {
        scope.store(environmentStore).setState({
          environments: [{ ...localEnvironment, id: "run", projectId: "ork-3" }],
        });
        layouts.initialize(null, "run");
        layouts.addTab(
          layouts.getActivePaneId("run")!,
          {
            id: "remote-chat",
            type: "agent-native",
            nativeAgentData: { platform: "codex", environmentId: "run", isLocal: true },
          },
          "run",
        );
        useRemoteWorkspaceStore
          .getState()
          .open("bk_laptop", { projectId: "ork-3", environmentId: "run" });
      });
      const query = await openAndType("unique past");
      const row = await screen.findByTestId("command-palette-session-remote-past");
      fireEvent.keyDown(query, { key: "ArrowDown" });
      expect(query.getAttribute("aria-activedescendant")).toBe(row.id);

      setTransport("unavailable");
      expect(await screen.findByText("laptop is offline.")).toBeTruthy();
      fireEvent.keyDown(query, { key: "Enter" });
      expect(layouts.getAllTabs("run").map((tab) => tab.id)).toEqual(["remote-chat"]);
      expect(client.invocations.some(({ command }) => command === "save_pane_layout")).toBe(false);

      setTransport("connected");
      fireEvent.click(await screen.findByTestId("command-palette-session-remote-past"));
      await waitFor(() =>
        expect(client.invocations.some(({ command }) => command === "save_pane_layout")).toBe(true),
      );
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      scope.dispose();
    }
  });

  test("a forgotten machine filter falls back to all machines", async () => {
    renderSearch();
    await openAndType("orkestrator");
    await option("orkestrator-v2, project on laptop");
    fireEvent.pointerDown(screen.getByTestId("project-search-filter"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /laptop/ }));
    expect(await screen.findByLabelText("Filter results: All, laptop")).toBeTruthy();
    act(() =>
      portalStore.store.setState((state) => ({
        nodes: state.nodes.filter((node) => node.nodeId !== "bk_laptop"),
      })),
    );
    expect(await screen.findByLabelText("Filter results: All")).toBeTruthy();
    expect(await option("orkestrator-v2, project on This computer")).toBeTruthy();
    expect(await option("orkestrator-v2, project on studio, offline")).toBeTruthy();
  });

  for (const availability of ["offline", "stale"] as const) {
    test(`greyed ${availability} project accepts Enter and its environment accepts a click`, async () => {
      const { onSelectMachineProject, onSelectProject, onSelectEnvironment } = renderSearch();
      const input = await openAndType("telegram");
      await option("telegram-scraper, project on laptop");
      act(() =>
        portalStore.store.setState((state) => ({
          nodes: state.nodes.map((node) =>
            node.nodeId === "bk_laptop"
              ? {
                  ...node,
                  freshness: "stale",
                  available: availability !== "offline",
                  view: {
                    ...node.view,
                    connection: {
                      ...node.view.connection,
                      state: availability === "offline" ? "unavailable" : "connected",
                    },
                  },
                }
              : node,
          ),
        })),
      );
      const row = await option(`telegram-scraper, project on laptop, ${availability}`);
      expect(row.className).toContain("opacity-60");
      fireEvent.keyDown(input, { key: "Enter" });
      expect(onSelectMachineProject).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "bk_laptop" }),
        "tg",
      );
      expect(useRemoteWorkspaceStore.getState().active).toMatchObject({
        nodeId: "bk_laptop",
        projectId: "tg",
      });
      expect(onSelectProject).not.toHaveBeenCalled();
      await openAndType("run-desktop");
      fireEvent.click(
        await option(`run-desktop-app, environment of orkestrator-v2 on laptop, ${availability}`),
      );
      expect(useRemoteWorkspaceStore.getState().active).toMatchObject({
        nodeId: "bk_laptop",
        projectId: "ork-3",
        environmentId: "run",
      });
      expect(onSelectEnvironment).not.toHaveBeenCalled();
    });
  }
  test("a machine whose scope the window holds warm is searched from that scope's stores", async () => {
    renderSearch();
    await openAndType("run-desktop");
    await option("run-desktop-app, environment of orkestrator-v2 on laptop");
    const summaries = portalStore.getState().nodes;
    // laptop's scope, holding its own records with an environment renamed since the summary.
    const scope = getWindowScope().open({
      role: "leaf",
      client: new FakeNodeClient({ nodeId: "bk_laptop" as BackendId }),
      tier: "warm",
    });
    try {
      act(() => {
        scope
          .store(projectStore)
          .getState()
          .setProjects([
            {
              id: "tg",
              name: "telegram-scraper",
              gitUrl: "git@github.com:acme/telegram-scraper.git",
              localPath: null,
              addedAt: "2026-01-01T00:00:00.000Z",
              order: 0,
            },
            {
              id: "ork-3",
              name: "orkestrator-v2",
              gitUrl: "https://github.com/acme/orkestrator-v2.git",
              localPath: null,
              addedAt: "2026-01-01T00:00:00.000Z",
              order: 1,
            },
          ]);
        scope
          .store(environmentStore)
          .getState()
          .setEnvironments([
            {
              ...localEnvironment,
              id: "run",
              projectId: "ork-3",
              name: "ship-desktop-app",
              branch: "develop",
              status: "stopped",
              worktreePath: "/Users/someone/worktrees/run-desktop-wt",
            } as Environment,
          ]);
        noteAuthoritativeRead(scope, "environment");
      });
      const input = screen.getByRole("combobox", { name: "Search projects and environments" });
      fireEvent.change(input, { target: { value: "ship-desktop" } });
      await option("ship-desktop-app, environment of orkestrator-v2 on laptop");
      expect(portalStore.getState().nodes).toBe(summaries);
    } finally {
      scope.dispose();
    }
  });
});
