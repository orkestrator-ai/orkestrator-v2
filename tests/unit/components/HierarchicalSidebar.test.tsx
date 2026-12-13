import { requestAppShortcut } from "@/lib/app-shortcuts";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { useMachineViewStore } from "@/stores/machineViewStore";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import { resetEnvironmentCreateStoreForTests } from "@/stores/environmentCreateStore";
import { mockToastError } from "../../mocks/sonner";
import { AppDialogHost } from "@/components/layout/AppDialogHost";
import { portalStore } from "@/lib/portal/portal-store";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { createElement, type ComponentProps } from "react";
import type { DragEndEvent, DragStartEvent } from "@dnd-kit/core";
import { mockReadImage } from "../../mocks/clipboard";
import { restoreMatchMedia, setMobileViewport } from "../../mocks/match-media";
import { mockToastWarning } from "../../mocks/sonner";
import { claudeOptionsStore, configStore, environmentStore, projectStore, uiStore } from "@/stores";
import type { Environment, Project } from "@/types";
import { useAppDialogStore } from "@/stores/appDialogStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
// Suites seed the app command scope's stores (appCommandStore) and render under it.
import { appCommandScope } from "@/lib/node-scope-slots";
import { DockerAvailabilityProvider } from "@/contexts/DockerAvailabilityContext";
import {
  dispatchResourceChange,
  requestResourceResync,
  resetResourceSync,
} from "@/lib/resource-sync";

import * as realDndCore from "@dnd-kit/core";
import * as realUseProjects from "@/hooks/useProjects";
import * as realUseEnvironments from "@/hooks/useEnvironments";
import * as realUseEnvironmentDiffStats from "@/hooks/useEnvironmentDiffStats";
import * as realBackend from "@/lib/backend";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

const realDndCoreSnapshot = { ...realDndCore };
const realUseProjectsSnapshot = { ...realUseProjects };
const realUseEnvironmentsSnapshot = { ...realUseEnvironments };
const realUseEnvironmentDiffStatsSnapshot = { ...realUseEnvironmentDiffStats };
const realBackendSnapshot = { ...realBackend };

const project: Project = {
  id: "project-1",
  name: "Project One",
  gitUrl: "https://github.com/acme/project-one.git",
  localPath: null,
  addedAt: "2024-01-01T00:00:00.000Z",
  order: 0,
};

const createdEnvironment: Environment = {
  id: "env-created",
  projectId: "project-1",
  name: "env-created",
  branch: "main",
  containerId: "container-created",
  status: "running",
  prUrl: null,
  prState: null,
  hasMergeConflicts: null,
  createdAt: "2024-01-01T00:00:00.000Z",
  networkAccessMode: "restricted",
  order: 0,
  environmentType: "containerized",
};

const ensureProjectHomeMock = mock(async (_projectId: string): Promise<Environment> => ({
  ...createdEnvironment,
  id: "home",
  name: "project-home",
  projectHome: true,
}));
const createEnvironmentMock = mock(async () => createdEnvironment);
const forkEnvironmentMock = mock(async () => ({
  ...createdEnvironment,
  id: "env-forked",
  name: "env-created-fork",
  environmentType: "local" as const,
  containerId: null,
  delegationBaseCommit: "a".repeat(40),
  delegationBaseBranch: "main",
}));
const updateEnvironmentAgentSettingsMock = mock(
  async (...args: Parameters<typeof realBackend.updateEnvironmentAgentSettings>) => ({
    ...createdEnvironment,
    interactionMode: args[7],
  }),
);
const getContainerGitHubCredentialStatusMock = mock(async () => ({
  source: "host-cli" as const,
  available: true,
}));
const renameEnvironmentFromPromptMock = mock(async () => {});
const updateEnvironmentMock = mock(() => {});
const startEnvironmentMock = mock(async (): Promise<void> => undefined);
const loadProjectsMock = mock(async () => {
  appCommandStore(projectStore).getState().setProjects([]);
  appCommandStore(projectStore).setState({ error: null });
});
const loadEnvironmentsMock = mock(async () => {});
const deleteEnvironmentMock = mock(async (_environmentId: string) => {});
const stopEnvironmentMock = mock(async () => {});
const restartEnvironmentMock = mock(async () => {});
const reorderEnvironmentsMock = mock(async () => {});
const addProjectMock = mock(async () => {});
const createProjectFromScratchMock = mock(async () => {});
const removeProjectMock = mock(async (_projectId: string) => {});
const updateProjectMock = mock(async () => {});
const reorderProjectsMock = mock(async () => {});
const arrangeProjectsMock = mock(async (_intent: unknown) => {});
let projectsValue: Project[] = [project];
let environmentsValue: Environment[] = [];
let projectsLoadingValue = false;
type DndContextProps = ComponentProps<typeof realDndCore.DndContext>;
let dndContextProps: DndContextProps | null = null;

mock.module("@dnd-kit/core", () => ({
  ...realDndCoreSnapshot,
  DndContext: (props: DndContextProps) => {
    dndContextProps = props;
    return createElement(realDndCoreSnapshot.DndContext, props);
  },
}));

mock.module("@/hooks/useProjects", () => ({
  useProjects: () => ({
    projects: projectsValue,
    addProject: addProjectMock,
    createProjectFromScratch: createProjectFromScratchMock,
    removeProject: removeProjectMock,
    updateProject: updateProjectMock,
    reorderProjects: reorderProjectsMock,
    arrangeProjectsByIntent: arrangeProjectsMock,
    validateGitUrl: mock(async () => true),
    isLoading: projectsLoadingValue,
    loadProjects: loadProjectsMock,
  }),
}));

const environmentActions = () => ({
  loadEnvironments: loadEnvironmentsMock,
  createEnvironment: createEnvironmentMock,
  forkEnvironment: forkEnvironmentMock,
  deleteEnvironment: deleteEnvironmentMock,
  startEnvironment: startEnvironmentMock,
  stopEnvironment: stopEnvironmentMock,
  restartEnvironment: restartEnvironmentMock,
  reorderEnvironments: reorderEnvironmentsMock,
  updateEnvironment: updateEnvironmentMock,
});
mock.module("@/hooks/useEnvironments", () => ({
  useEnvironments: () => ({ ...environmentActions(), allEnvironments: environmentsValue }),
  // The create flow acts through the actions-only hook (efficiency item 1004, R-5).
  useEnvironmentActions: environmentActions,
}));

mock.module("@/hooks/useEnvironmentDiffStats", () => ({
  useEnvironmentDiffStats: mock(() => {}),
}));

mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  ensureProjectHomeEnvironment: ensureProjectHomeMock,
  getContainerGitHubCredentialStatus: getContainerGitHubCredentialStatusMock,
  renameEnvironmentFromPrompt: renameEnvironmentFromPromptMock,
  updateEnvironmentAgentSettings: updateEnvironmentAgentSettingsMock,
}));

const {
  HierarchicalSidebar,
  animateActivityRowMovement,
  createProjectUpdateHandler,
  deleteProjectAndEnvironments,
  forkSidebarEnvironment,
  resolveSidebarReorder,
  sortEnvironmentsByActivity,
} = await import("../../../apps/web/src/components/sidebar/HierarchicalSidebar");
const { resolveSidebarSelection } = await import("../../../apps/web/src/lib/sidebar-selection");

afterAll(() => {
  mock.module("@dnd-kit/core", () => realDndCoreSnapshot);
  mock.module("@/hooks/useProjects", () => realUseProjectsSnapshot);
  mock.module("@/hooks/useEnvironments", () => realUseEnvironmentsSnapshot);
  mock.module("@/hooks/useEnvironmentDiffStats", () => realUseEnvironmentDiffStatsSnapshot);
  mock.module("@/lib/backend", () => realBackendSnapshot);
  restoreMatchMedia();
});

if (typeof globalThis.ImageData === "undefined") {
  (globalThis as Record<string, unknown>).ImageData = class ImageData {
    data: Uint8ClampedArray;
    width: number;
    height: number;

    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;
const originalToDataURL = HTMLCanvasElement.prototype.toDataURL;
const originalReload = window.location.reload;

function mockActivityRowOffsetTop(
  getTop: (row: HTMLElement, index: number, rows: HTMLElement[]) => number = (_row, index) =>
    index * 40,
): () => void {
  const originalDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.dataset.environmentId && this.parentElement) {
        const rows = Array.from(
          this.parentElement.querySelectorAll<HTMLElement>("[data-environment-id]"),
        );
        return getTop(this, rows.indexOf(this), rows);
      }
      return originalDescriptor?.get?.call(this) ?? 0;
    },
  });
  return () => {
    if (originalDescriptor) {
      Object.defineProperty(HTMLElement.prototype, "offsetTop", originalDescriptor);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, "offsetTop");
    }
  };
}

describe("HierarchicalSidebar", () => {
  test("a bound repository heading leads with its tile and offers repository actions, not folder ones", async () => {
    const previousView = useMachineViewStore.getState();
    const previousNative = window.orkestrator;
    installDesktopFake({
      list: connectionList([remoteConnection("a", "Machine A", "teal")]),
      datasets: { a: { projects: [], environments: {} } },
    });
    appCommandStore(projectStore).getState().setProjects([project]);
    let view: ReturnType<typeof render> | undefined;
    try {
      view = renderInAppCommandScope(
        <FederationProvider>
          <HierarchicalSidebar />
        </FederationProvider>,
      );
      const list = await screen.findByTestId("federated-repository-list");
      const heading = within(list).getByRole("button", {
        name: "Open acme/project-one on This computer",
      });
      const tile = within(heading).getByTestId("command-node-home-icon");
      await waitFor(() => expect(tile.getAttribute("data-machine-color")).toBe("violet"));
      // No machine sections or per-project headings under the repository.
      expect(screen.queryByTestId("machine-section-header") === null).toBe(true);
      expect(within(list).getByText("1 machine")).toBeTruthy();
      fireEvent.contextMenu(heading);
      expect(screen.queryByText("Add to Folder") === null).toBe(true);
      expect(screen.getByText("Repository settings")).toBeTruthy();
      expect(arrangeProjectsMock).not.toHaveBeenCalled();
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    } finally {
      view?.unmount();
      uninstallDesktopFake();
      window.orkestrator = previousNative;
      useMachineViewStore.setState(previousView, true);
    }
  });

  test("a repository lists every checkout's environments flat, its own rows with full controls", async () => {
    const previousView = useMachineViewStore.getState();
    const previousNative = window.orkestrator;
    installDesktopFake({
      list: connectionList([remoteConnection("a", "Machine A", "teal")]),
      datasets: {
        a: {
          projects: [{ ...project, name: "Remote checkout" }],
          environments: {
            [project.id]: [{ ...createdEnvironment, id: "remote-worker", name: "Remote worker" }],
          },
        },
      },
    });
    const sameRepository = { ...project, id: "project-2", name: "Second checkout", order: 1 };
    projectsValue = [project, sameRepository];
    environmentsValue = [
      { ...createdEnvironment, id: "first-worker", name: "First worker" },
      {
        ...createdEnvironment,
        id: "second-worker",
        name: "Second worker",
        projectId: sameRepository.id,
      },
    ];
    appCommandStore(projectStore).getState().setProjects(projectsValue);
    appCommandStore(environmentStore).getState().setEnvironments(environmentsValue);
    let view: ReturnType<typeof render> | undefined;
    try {
      view = renderInAppCommandScope(
        <FederationProvider>
          <HierarchicalSidebar />
        </FederationProvider>,
      );
      const list = await screen.findByTestId("federated-repository-list");
      // Both bound checkouts contribute, but count as only one machine.
      expect(await within(list).findByText("2 machines · 3 environments")).toBeTruthy();
      expect(within(list).queryByText(/This computer · /) === null).toBe(true);
      expect(within(list).getByRole("button", { name: /^First worker, on / })).toBeTruthy();
      expect(within(list).getByRole("button", { name: /^Second worker, on / })).toBeTruthy();
      expect(await within(list).findByRole("button", { name: /^Remote worker, on / })).toBeTruthy();
      expect(
        within(list).getByRole("button", { name: "New environment in acme/project-one" }),
      ).toBeTruthy();
      // This window's own row selects in place.
      fireEvent.click(within(list).getByRole("button", { name: /^Second worker, on / }));
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("second-worker");
      // Collapse is on the keyboard now that the chevron is a + button.
      const heading = within(list).getByRole("button", {
        name: "Open acme/project-one on This computer",
      });
      fireEvent.keyDown(heading, { key: "ArrowLeft" });
      await waitFor(() =>
        expect(within(list).queryByRole("button", { name: /^First worker, on / }) === null).toBe(
          true,
        ),
      );
      fireEvent.keyDown(heading, { key: "ArrowRight" });
      expect(await within(list).findByRole("button", { name: /^First worker, on / })).toBeTruthy();
    } finally {
      view?.unmount();
      uninstallDesktopFake();
      window.orkestrator = previousNative;
      useMachineViewStore.setState(previousView, true);
    }
  });

  beforeEach(() => {
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => {};
    }
    setMobileViewport(false);
    cleanup();
    createEnvironmentMock.mockClear();
    resetEnvironmentCreateStoreForTests();
    useAppDialogStore.getState().close();
    forkEnvironmentMock.mockClear();
    updateEnvironmentAgentSettingsMock.mockClear();
    getContainerGitHubCredentialStatusMock.mockClear();
    getContainerGitHubCredentialStatusMock.mockResolvedValue({
      source: "host-cli",
      available: true,
    });
    renameEnvironmentFromPromptMock.mockClear();
    updateEnvironmentMock.mockClear();
    startEnvironmentMock.mockClear();
    loadEnvironmentsMock.mockClear();
    deleteEnvironmentMock.mockClear();
    stopEnvironmentMock.mockClear();
    restartEnvironmentMock.mockClear();
    reorderEnvironmentsMock.mockClear();
    addProjectMock.mockClear();
    createProjectFromScratchMock.mockClear();
    removeProjectMock.mockClear();
    updateProjectMock.mockClear();
    reorderProjectsMock.mockClear();
    arrangeProjectsMock.mockClear();
    arrangeProjectsMock.mockImplementation(async () => {});
    ensureProjectHomeMock.mockClear();
    appCommandStore(environmentStore).setState({
      environments: [],
      deletingEnvironments: new Set(),
      failedInitialProjectIds: new Set(),
    });
    appCommandStore(projectStore).setState({
      projects: [],
      deletingProjects: new Set(),
      hasLoaded: true,
    });
    projectsValue = [project];
    environmentsValue = [];
    projectsLoadingValue = false;
    dndContextProps = null;
    mockReadImage.mockReset();
    mockReadImage.mockImplementation(async () => ({
      rgba: async () => new Uint8Array([255, 0, 0, 255]),
      size: async () => ({ width: 1, height: 1 }),
    }));
    HTMLCanvasElement.prototype.getContext = (() => ({
      putImageData: mock(() => {}),
    })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = (() =>
      "data:image/png;base64,QUJD") as typeof HTMLCanvasElement.prototype.toDataURL;

    appCommandStore(claudeOptionsStore).setState({
      options: {},
    });
    appCommandStore(uiStore).setState({
      projectBoardTab: "coordinator",
      // A project's remembered tab outlives the test that left it, and a later
      // project click opens on it rather than the landing tab (flaky case 10122).
      projectBoardTabs: [],
      selectedProjectId: null,
      selectedEnvironmentId: null,
      recentProjectIds: [],
      collapsedProjects: [],
      projectCollapseChoices: [],
      collapsedProjectFolders: [],
      selectedEnvironmentIds: [],
      expandedSessionsEnvironments: [],
    });
    // The sort and zoom are the window's chrome (3006), shared by every node.
    useUIChromeStore.setState({
      environmentSortMode: "project",
      activitySortOrder: "priority",
      zoomLevel: 100,
    });
    appCommandStore(configStore).setState((state) => ({
      ...state,
      config: {
        ...state.config,
        global: {
          ...state.config.global,
          agentSettings: {
            ...state.config.global.agentSettings,
            defaultAgent: "claude",
            platforms: {
              ...state.config.global.agentSettings?.platforms,
              claude: { ...state.config.global.agentSettings?.platforms?.claude, mode: "terminal" },
              opencode: {
                ...state.config.global.agentSettings?.platforms?.opencode,
                mode: "terminal",
              },
              codex: { ...state.config.global.agentSettings?.platforms?.codex, mode: "native" },
            },
          },
        },
        repositories: {},
      },
      hasLoaded: true,
      isLoading: false,
      error: null,
    }));
  });

  afterEach(() => {
    cleanup();
    window.location.reload = originalReload;
  });

  afterAll(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toDataURL = originalToDataURL;
  });

  test("renders a local project icon outside federation", () => {
    const icon = "data:image/png;base64,YQ==";
    projectsValue = [{ ...project, icon }];
    renderInAppCommandScope(<HierarchicalSidebar />);
    const row = screen.getByRole("button", { name: /^Project One/ });
    expect(within(row).getByTestId("project-icon").getAttribute("src")).toBe(icon);
    expect(within(row).queryByTestId("machine-home-icon") === null).toBe(true);
  });

  test("embeds project search beside the sort, refresh and add-project controls", () => {
    const { container } = renderInAppCommandScope(<HierarchicalSidebar />);
    const header = container.querySelector<HTMLElement>("[data-sidebar-header]")!;
    expect(
      within(header).getByRole("button", { name: "Search projects and environments" }),
    ).toBeTruthy();
    expect(within(header).getByRole("button", { name: /^Sort environments/ })).toBeTruthy();
    expect(within(header).getByRole("button", { name: /^Refresh projects/ })).toBeTruthy();
    expect(within(header).getByRole("button", { name: "Add project" })).toBeTruthy();
    expect(within(header).queryAllByRole("button", { name: /^Connected server:/ })).toHaveLength(0);
  });

  test("project search remains usable and mounted during bulk selection", async () => {
    environmentsValue = [{ ...createdEnvironment, id: "env-1" }];
    renderInAppCommandScope(<HierarchicalSidebar />);
    fireEvent.click(screen.getByRole("button", { name: "Search projects and environments" }));
    const palette = await screen.findByRole("dialog", { name: "Search projects and environments" });
    // The palette's code loads with the first open, and its trigger replaces
    // the shell's (plan item 2003); bulk selection must keep this one mounted.
    // The open modal hides it from role queries, so take it by its test id.
    const search = screen.getByTestId("project-search-trigger");
    act(() => appCommandStore(uiStore).setState({ selectedEnvironmentIds: ["env-1"] }));
    expect(screen.getByRole("dialog", { name: "Search projects and environments" })).toBe(palette);
    fireEvent.keyDown(palette, { key: "Escape" });
    await waitFor(() => expect(screen.queryAllByRole("dialog")).toHaveLength(0));
    expect(screen.getByText("1 selected")).toBeTruthy();

    expect(screen.getByRole("button", { name: "Search projects and environments" })).toBe(search);
    fireEvent.click(search);
    const reopened = await screen.findByRole("dialog", {
      name: "Search projects and environments",
    });
    fireEvent.keyDown(reopened, { key: "Escape" });
    await waitFor(() => expect(screen.queryAllByRole("dialog")).toHaveLength(0));
    expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual(["env-1"]);

    act(() => requestAppShortcut("search-projects"));
    expect(
      await screen.findByRole("dialog", { name: "Search projects and environments" }),
    ).toBeTruthy();
    act(() => requestAppShortcut("search-projects"));
    await waitFor(() => expect(screen.queryAllByRole("dialog")).toHaveLength(0));
    expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual(["env-1"]);
  });

  test("expands a collapsed folder and project when a search result is chosen", async () => {
    const secondProject: Project = {
      ...project,
      id: "project-2",
      name: "Project Two",
      gitUrl: "https://github.com/acme/project-two.git",
      folder: "Work",
      order: 1,
    };
    projectsValue = [{ ...project, folder: "Work" }, secondProject];
    environmentsValue = [
      { ...createdEnvironment, id: "env-nested", name: "Nested Env", projectId: "project-1" },
    ];
    appCommandStore(uiStore).setState({
      collapsedProjects: ["project-1"],
      collapsedProjectFolders: ["Work"],
    });

    renderInAppCommandScope(<HierarchicalSidebar />);
    expect(screen.queryByRole("button", { name: /^Project One/i }) === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Search projects and environments" }));
    fireEvent.click(await screen.findByTestId("project-search-item-project-1"));

    await waitFor(() => {
      expect(appCommandStore(uiStore).getState().collapsedProjects).not.toContain("project-1");
      expect(appCommandStore(uiStore).getState().collapsedProjectFolders).not.toContain("Work");
      expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-1");
    });
    expect(screen.getByRole("button", { name: /^Project One/i })).toBeTruthy();
  });

  test("auto-starts a local environment chosen from search while revealing its collapsed project", async () => {
    projectsValue = [{ ...project, folder: "Work" }];
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-needs-start",
        name: "Needs Start",
        projectId: "project-1",
        environmentType: "local",
        containerId: null,
        worktreePath: undefined,
        status: "stopped",
      },
    ];
    appCommandStore(uiStore).setState({
      collapsedProjects: ["project-1"],
      collapsedProjectFolders: ["Work"],
    });

    renderInAppCommandScope(<HierarchicalSidebar />);
    expect(screen.queryByRole("button", { name: "Needs Start" }) === null).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Search projects and environments" }));
    fireEvent.click(await screen.findByTestId("project-search-item-env-needs-start"));

    await waitFor(() => {
      expect(appCommandStore(uiStore).getState().collapsedProjects).not.toContain("project-1");
      expect(appCommandStore(uiStore).getState().collapsedProjectFolders).not.toContain("Work");
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-needs-start");
      expect(startEnvironmentMock).toHaveBeenCalledWith("env-needs-start");
    });
    expect(screen.getByRole("button", { name: "Needs Start" })).toBeTruthy();
  });

  test("offers project and activity sorting next to refresh and persists the selection", async () => {
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.pointerDown(screen.getByRole("button", { name: "Sort environments: By project" }));
    expect(await screen.findByRole("menuitemradio", { name: "By project" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "By activity" }));

    await waitFor(() => {
      expect(useUIChromeStore.getState().environmentSortMode).toBe("activity");
      expect(screen.getByRole("button", { name: "Sort environments: By activity" })).toBeTruthy();
    });
  });

  test("offers priority, newest or oldest first only while sorting by activity", async () => {
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-older",
        name: "Older environment",
        lastActivityAt: "2026-07-20T10:00:00.000Z",
      },
      {
        ...createdEnvironment,
        id: "env-newer",
        name: "Newer environment",
        lastActivityAt: "2026-07-22T10:00:00.000Z",
      },
    ];
    const view = renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.pointerDown(screen.getByRole("button", { name: "Sort environments: By project" }));
    await screen.findByRole("menuitemradio", { name: "By project" });
    expect(screen.queryByRole("menuitemradio", { name: "Priority order" }) === null).toBe(true);
    expect(screen.queryByRole("menuitemradio", { name: "Oldest first" }) === null).toBe(true);
    view.unmount();

    useUIChromeStore.getState().setEnvironmentSortMode("activity");
    renderInAppCommandScope(<HierarchicalSidebar />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Sort environments: By activity" }));
    expect(
      (await screen.findByRole("menuitemradio", { name: "Priority order" })).getAttribute(
        "aria-checked",
      ),
    ).toBe("true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Oldest first" }));

    await waitFor(() => {
      expect(useUIChromeStore.getState().activitySortOrder).toBe("oldest");
      const rows = Array.from(
        screen.getByTestId("activity-environment-list").querySelectorAll("[data-environment-id]"),
      );
      expect(rows.map((row) => row.getAttribute("data-environment-id"))).toEqual([
        "env-older",
        "env-newer",
      ]);
    });
  });

  test("renders the activity view as newest-first two-line environment rows", () => {
    const secondProject = { ...project, id: "project-2", name: "Project Two", order: 1 };
    projectsValue = [project, secondProject];
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-older",
        name: "Older environment",
        lastActivityAt: "2026-07-20T10:00:00.000Z",
      },
      {
        ...createdEnvironment,
        id: "env-newer",
        projectId: "project-2",
        name: "Newer environment",
        lastActivityAt: "2026-07-22T10:00:00.000Z",
      },
    ];
    useUIChromeStore.getState().setEnvironmentSortMode("activity");

    renderInAppCommandScope(<HierarchicalSidebar />);

    expect(screen.getByRole("button", { name: "Create environment" })).toBeTruthy();
    const rows = Array.from(
      screen.getByTestId("activity-environment-list").querySelectorAll("[data-environment-id]"),
    );
    expect(rows.map((row) => row.getAttribute("data-environment-id"))).toEqual([
      "env-newer",
      "env-older",
    ]);
    expect(rows[0]?.textContent).toContain("Newer environment");
    expect(rows[0]?.textContent).toContain("Project Two");
    expect(rows[1]?.textContent).toContain("Older environment");
    expect(rows[1]?.textContent).toContain("Project One");
  });

  test("aligns the activity controls with the main tab bar and evenly insets the rows", () => {
    environmentsValue = [createdEnvironment];
    useUIChromeStore.getState().setEnvironmentSortMode("activity");

    renderInAppCommandScope(<HierarchicalSidebar />);

    expect(screen.getByTestId("sidebar-list-content").className).toBe("pb-2");
    expect(screen.getByTestId("activity-controls-bar").className).toContain("h-10");
    expect(screen.getByTestId("activity-controls-bar").className).toContain("md:h-8");
    expect(screen.getByTestId("activity-controls-bar").className).not.toContain("mb-1");
    expect(screen.getByTestId("activity-environment-rows").className).toContain("px-1");
    expect(screen.getByTestId("activity-environment-rows").className).toContain("pt-2");
  });

  test("keeps outer vertical padding for project, empty, and loading states", () => {
    const view = renderInAppCommandScope(<HierarchicalSidebar />);
    expect(screen.getByTestId("sidebar-list-content").className).toBe("py-2");

    projectsValue = [];
    act(() => useUIChromeStore.getState().setEnvironmentSortMode("activity"));
    view.rerender(<HierarchicalSidebar />);
    expect(screen.getByTestId("sidebar-list-content").className).toBe("py-2");
    expect(screen.getByText("No projects yet")).toBeTruthy();

    projectsLoadingValue = true;
    view.rerender(<HierarchicalSidebar />);
    expect(screen.getByTestId("sidebar-list-content").className).toBe("py-2");
    expect(screen.getByRole("status", { name: "Loading projects" })).toBeTruthy();
  });

  test("shows ordered project creation, environment count, and waiting count in the activity bar", async () => {
    const secondProject = { ...project, id: "project-2", name: "Project Two", order: 1 };
    projectsValue = [project, secondProject];
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-running",
        hasUnreadWork: true,
        lastActivityAt: "2026-07-22T10:00:00.000Z",
      },
      {
        ...createdEnvironment,
        id: "env-stopped",
        status: "stopped",
        lastActivityAt: "2026-07-21T10:00:00.000Z",
      },
      {
        ...createdEnvironment,
        id: "env-local",
        projectId: secondProject.id,
        environmentType: "local",
        containerId: null,
        status: "stopped",
        lastActivityAt: "2026-07-20T10:00:00.000Z",
      },
    ];
    useUIChromeStore.setState({ environmentSortMode: "activity" });

    renderInAppCommandScope(<HierarchicalSidebar />);

    expect(screen.getByLabelText("3 environments")).toBeTruthy();
    expect(screen.getByLabelText("1 waiting environment")).toBeTruthy();

    fireEvent.pointerDown(screen.getByRole("button", { name: "Create environment" }));
    const projectItems = await screen.findAllByRole("menuitem");
    expect(projectItems.map((item) => item.textContent)).toEqual(["Project One", "Project Two"]);

    fireEvent.click(projectItems[1]!);
    expect(
      await screen.findByRole("heading", {
        name: "Create Ork (environment) - Project Two",
      }),
    ).toBeTruthy();
  });

  test("shows completed activity from the environment record and selects the row", () => {
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-waiting",
        name: "Waiting environment",
        hasUnreadWork: true,
        lastActivityAt: "2026-07-22T10:00:00.000Z",
      },
    ];
    useUIChromeStore.setState({ environmentSortMode: "activity" });

    renderInAppCommandScope(<HierarchicalSidebar />);

    expect(screen.getByLabelText("New completed activity")).toBeTruthy();
    expect(screen.getByLabelText("1 waiting environment")).toBeTruthy();
    const row = screen
      .getByTestId("activity-environment-list")
      .querySelector('[data-environment-id="env-waiting"] [role="button"]');
    expect(row).toBeTruthy();
    fireEvent.click(row!);

    // Clearing the badge is useUnreadEnvironmentSync's job now, because the
    // badge is backend state rather than something this sidebar owns.
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-waiting");
  });

  test("requests the settings dialog from an activity row", async () => {
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-settings",
        name: "Settings environment",
        lastActivityAt: "2026-07-22T10:00:00.000Z",
      },
    ];
    useUIChromeStore.getState().setEnvironmentSortMode("activity");
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: /Settings environment/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Settings" }));

    // `AppDialogHost` renders the dialog and writes its changes to the store.
    expect(useAppDialogStore.getState().request).toMatchObject({
      kind: "environment-settings",
      environmentId: "env-settings",
    });
  });

  test("forks an environment from the activity-row context menu", async () => {
    projectsValue = [{ ...project, localPath: "/work/project-one" }];
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-source",
        name: "Source environment",
        lastActivityAt: "2026-07-22T10:00:00.000Z",
      },
    ];
    useUIChromeStore.getState().setEnvironmentSortMode("activity");
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: /Source environment/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Fork local" }));

    await waitFor(() => {
      expect(forkEnvironmentMock).toHaveBeenCalledWith("env-source", "local");
    });
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-forked");
    expect(startEnvironmentMock).toHaveBeenCalledWith("env-forked", undefined, {
      background: true,
      silent: true,
    });
  });

  test("does not select or auto-start when forking fails", async () => {
    projectsValue = [{ ...project, localPath: "/work/project-one" }];
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-source",
        name: "Source environment",
        lastActivityAt: "2026-07-22T10:00:00.000Z",
      },
    ];
    forkEnvironmentMock.mockRejectedValueOnce(new Error("published to a remote"));
    useUIChromeStore.getState().setEnvironmentSortMode("activity");
    const logs = captureLogs();
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: /Source environment/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Fork local" }));

    await waitFor(() => {
      expect(forkEnvironmentMock).toHaveBeenCalledWith("env-source", "local");
    });
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
    expect(startEnvironmentMock).not.toHaveBeenCalled();
    expect(logs.records()).toContainEqual(
      expect.objectContaining({
        level: "error",
        area: "web.sidebar",
        event: "fork.failed",
        fields: expect.objectContaining({
          environmentId: "env-source",
          error: expect.objectContaining({ message: "published to a remote" }),
        }),
      }),
    );
    logs.restore();
  });

  test("warns when Docker is unavailable for a container fork", async () => {
    mockToastWarning.mockClear();
    const setProjectCollapsed = mock(() => undefined);
    const selectProjectAndEnvironment = mock(() => undefined);
    await forkSidebarEnvironment("env-source", "containerized", {
      allEnvironments: [{ ...createdEnvironment, id: "env-source", projectId: "project-1" }],
      dockerAvailable: false,
      projectsById: new Map([["project-1", { localPath: "/work/project-one" }]]),
      forkEnvironment: forkEnvironmentMock,
      setProjectCollapsed,
      selectProjectAndEnvironment,
      startEnvironment: startEnvironmentMock,
    });

    expect(mockToastWarning).toHaveBeenCalledWith("Docker is not running", {
      description: "Start Docker before forking a container environment.",
    });
    expect(forkEnvironmentMock).not.toHaveBeenCalled();
    expect(selectProjectAndEnvironment).not.toHaveBeenCalled();
    expect(startEnvironmentMock).not.toHaveBeenCalled();
  });

  test("toasts from the activity-row menu when the project has no checkout", async () => {
    mockToastWarning.mockClear();
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-source",
        name: "Source environment",
        lastActivityAt: "2026-07-22T10:00:00.000Z",
      },
    ];
    useUIChromeStore.getState().setEnvironmentSortMode("activity");
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: /Source environment/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Fork local" }));

    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledWith("Local worktrees are unavailable", {
        description: "Add a local checkout for this project before forking locally.",
      });
    });
    expect(forkEnvironmentMock).not.toHaveBeenCalled();
    expect(startEnvironmentMock).not.toHaveBeenCalled();
  });

  test("warns when a local fork needs a project checkout", async () => {
    mockToastWarning.mockClear();
    const setProjectCollapsed = mock(() => undefined);
    const selectProjectAndEnvironment = mock(() => undefined);
    await forkSidebarEnvironment("env-source", "local", {
      allEnvironments: [{ ...createdEnvironment, id: "env-source", projectId: "project-1" }],
      dockerAvailable: true,
      projectsById: new Map([["project-1", { localPath: null }]]),
      forkEnvironment: forkEnvironmentMock,
      setProjectCollapsed,
      selectProjectAndEnvironment,
      startEnvironment: startEnvironmentMock,
    });

    expect(mockToastWarning).toHaveBeenCalledWith("Local worktrees are unavailable", {
      description: "Add a local checkout for this project before forking locally.",
    });
    expect(forkEnvironmentMock).not.toHaveBeenCalled();
    expect(selectProjectAndEnvironment).not.toHaveBeenCalled();
    expect(startEnvironmentMock).not.toHaveBeenCalled();
  });

  test("animates activity row movement and skips first, stationary, unsupported, and reduced-motion cases", () => {
    const parent = document.createElement("div");
    const row = document.createElement("div");
    const animate = mock(() => ({}) as Animation);
    parent.append(row);
    Object.defineProperty(parent, "offsetTop", { configurable: true, value: 100 });
    Object.defineProperty(row, "offsetTop", { configurable: true, value: 120 });
    parent.getBoundingClientRect = () => ({
      bottom: 500,
      height: 400,
      left: 0,
      right: 200,
      top: 100,
      width: 200,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });
    row.getBoundingClientRect = () => ({
      bottom: 160,
      height: 40,
      left: 0,
      right: 200,
      top: 120,
      width: 200,
      x: 0,
      y: 120,
      toJSON: () => ({}),
    });
    row.animate = animate;

    expect(animateActivityRowMovement(row, 100, false)).toEqual({
      top: 20,
      animation: expect.anything(),
    });
    expect(animate).toHaveBeenCalledWith(
      [{ transform: "translateY(80px)" }, { transform: "translateY(0)" }],
      {
        duration: 280,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
    );

    animate.mockClear();
    expect(animateActivityRowMovement(row, null, false)).toEqual({
      top: 20,
      animation: null,
    });
    expect(animateActivityRowMovement(row, 20, false)).toEqual({
      top: 20,
      animation: null,
    });
    expect(animateActivityRowMovement(row, 100, true)).toEqual({
      top: 20,
      animation: null,
    });
    expect(animate).not.toHaveBeenCalled();

    Object.defineProperty(row, "animate", { configurable: true, value: undefined });
    expect(animateActivityRowMovement(row, 100, false)).toEqual({
      top: 20,
      animation: null,
    });
  });

  test("keeps activity FLIP animations stable across content, scroll, layout, and rapid reorder updates", () => {
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const originalAnimate = HTMLElement.prototype.animate;
    const transforms = new Map<string, number>();
    const animationCalls = new Map<string, Array<Keyframe[]>>();
    const animations = new Map<
      string,
      { playState: AnimationPlayState; cancel: ReturnType<typeof mock> }
    >();
    const restoreOffsetTop = mockActivityRowOffsetTop();
    let viewportTop = 100;

    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.dataset.environmentId && this.parentElement) {
        const rows = Array.from(
          this.parentElement.querySelectorAll<HTMLElement>("[data-environment-id]"),
        );
        const top =
          viewportTop + rows.indexOf(this) * 40 + (transforms.get(this.dataset.environmentId) ?? 0);
        return {
          bottom: top + 40,
          height: 40,
          left: 0,
          right: 200,
          top,
          width: 200,
          x: 0,
          y: top,
          toJSON: () => ({}),
        };
      }
      if (
        Array.from(this.children).some(
          (child) => child instanceof HTMLElement && Boolean(child.dataset.environmentId),
        )
      ) {
        return {
          bottom: viewportTop + 400,
          height: 400,
          left: 0,
          right: 200,
          top: viewportTop,
          width: 200,
          x: 0,
          y: viewportTop,
          toJSON: () => ({}),
        };
      }
      return originalGetBoundingClientRect.call(this);
    };
    HTMLElement.prototype.animate = function (keyframes) {
      const id = this.dataset.environmentId!;
      const frames = keyframes as Keyframe[];
      const firstTransform = String(frames[0]?.transform ?? "");
      const offset = Number(firstTransform.match(/translateY\((-?\d+)px\)/)?.[1] ?? 0);
      transforms.set(id, offset);
      animationCalls.set(id, [...(animationCalls.get(id) ?? []), frames]);
      const animation = {
        playState: "running" as AnimationPlayState,
        cancel: mock(() => {
          transforms.delete(id);
          animation.playState = "idle";
        }),
      };
      animations.set(id, animation);
      return animation as unknown as Animation;
    };

    try {
      environmentsValue = [
        {
          ...createdEnvironment,
          id: "env-first",
          lastActivityAt: "2026-07-23T12:00:00.000Z",
        },
        {
          ...createdEnvironment,
          id: "env-second",
          lastActivityAt: "2026-07-23T11:00:00.000Z",
        },
        {
          ...createdEnvironment,
          id: "env-unchanged",
          lastActivityAt: "2026-07-23T10:00:00.000Z",
        },
      ];
      useUIChromeStore.getState().setEnvironmentSortMode("activity");

      const view = renderInAppCommandScope(<HierarchicalSidebar />);
      const list = screen.getByTestId("activity-environment-list");
      expect(animationCalls.size).toBe(0);

      // Moving the second row to the top shifts only the first and second rows.
      environmentsValue = environmentsValue.map((environment) =>
        environment.id === "env-second"
          ? { ...environment, lastActivityAt: "2026-07-23T13:00:00.000Z" }
          : environment,
      );
      view.rerender(<HierarchicalSidebar />);

      const orderedIds = Array.from(
        list.querySelectorAll<HTMLElement>("[data-environment-id]"),
        (row) => row.dataset.environmentId,
      );
      expect(orderedIds).toEqual(["env-second", "env-first", "env-unchanged"]);
      expect(animationCalls.get("env-first")?.[0]?.[0]).toEqual({ transform: "translateY(-40px)" });
      expect(animationCalls.get("env-second")?.[0]?.[0]).toEqual({ transform: "translateY(40px)" });
      expect(animationCalls.has("env-unchanged")).toBe(false);

      // A content-only update while transforms are active must not restart them.
      environmentsValue = environmentsValue.map((environment) =>
        environment.id === "env-unchanged"
          ? { ...environment, status: "stopped" as const }
          : environment,
      );
      view.rerender(<HierarchicalSidebar />);
      expect(animationCalls.get("env-first")).toHaveLength(1);
      expect(animationCalls.get("env-second")).toHaveLength(1);

      // Simulate a half-complete animation, then reverse the activity order.
      transforms.set("env-first", -20);
      transforms.set("env-second", 20);
      const firstAnimation = animations.get("env-first");
      const secondAnimation = animations.get("env-second");
      viewportTop = -250; // Scrolling and an outer layout shift cancel in list-relative geometry.
      environmentsValue = environmentsValue.map((environment) =>
        environment.id === "env-first"
          ? { ...environment, lastActivityAt: "2026-07-23T14:00:00.000Z" }
          : environment,
      );
      view.rerender(<HierarchicalSidebar />);

      expect(firstAnimation?.cancel).toHaveBeenCalledTimes(1);
      expect(secondAnimation?.cancel).toHaveBeenCalledTimes(1);
      expect(animationCalls.get("env-first")?.[1]?.[0]).toEqual({ transform: "translateY(20px)" });
      expect(animationCalls.get("env-second")?.[1]?.[0]).toEqual({
        transform: "translateY(-20px)",
      });
      expect(animationCalls.has("env-unchanged")).toBe(false);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
      HTMLElement.prototype.animate = originalAnimate;
      restoreOffsetTop();
    }
  });

  test("refreshes stable-position baselines after a preceding activity row changes height", () => {
    const originalAnimate = HTMLElement.prototype.animate;
    const rowHeights = new Map<string, number>([
      ["env-a", 40],
      ["env-b", 40],
      ["env-c", 40],
    ]);
    const restoreOffsetTop = mockActivityRowOffsetTop((_row, index, rows) =>
      rows
        .slice(0, index)
        .reduce((top, row) => top + (rowHeights.get(row.dataset.environmentId!) ?? 40), 0),
    );
    const animationCalls = new Map<string, Keyframe[]>();
    HTMLElement.prototype.animate = function (keyframes) {
      animationCalls.set(this.dataset.environmentId!, keyframes as Keyframe[]);
      return { playState: "finished" } as Animation;
    };

    try {
      environmentsValue = [
        { ...createdEnvironment, id: "env-a", lastActivityAt: "2026-07-23T12:00:00.000Z" },
        { ...createdEnvironment, id: "env-b", lastActivityAt: "2026-07-23T11:00:00.000Z" },
        { ...createdEnvironment, id: "env-c", lastActivityAt: "2026-07-23T10:00:00.000Z" },
      ];
      useUIChromeStore.getState().setEnvironmentSortMode("activity");
      const view = renderInAppCommandScope(<HierarchicalSidebar />);

      // The first row grows, moving later rows without changing their indices.
      rowHeights.set("env-a", 80);
      environmentsValue = environmentsValue.map((environment) =>
        environment.id === "env-a"
          ? { ...environment, initialPrompt: "A prompt that expands the row" }
          : environment,
      );
      view.rerender(<HierarchicalSidebar />);
      expect(animationCalls.size).toBe(0);

      environmentsValue = environmentsValue.map((environment) =>
        environment.id === "env-b"
          ? { ...environment, lastActivityAt: "2026-07-23T13:00:00.000Z" }
          : environment,
      );
      view.rerender(<HierarchicalSidebar />);

      expect(animationCalls.get("env-b")?.[0]).toEqual({ transform: "translateY(80px)" });
      expect(animationCalls.get("env-a")?.[0]).toEqual({ transform: "translateY(-40px)" });
      expect(animationCalls.has("env-c")).toBe(false);
    } finally {
      HTMLElement.prototype.animate = originalAnimate;
      restoreOffsetTop();
    }
  });

  test("does not animate activity reorder when reduced motion is preferred", () => {
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const originalAnimate = HTMLElement.prototype.animate;
    const originalMatchMedia = window.matchMedia;
    const animate = mock(() => ({ playState: "running" }) as Animation);
    const restoreOffsetTop = mockActivityRowOffsetTop();

    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.dataset.environmentId && this.parentElement) {
        const rows = Array.from(
          this.parentElement.querySelectorAll<HTMLElement>("[data-environment-id]"),
        );
        const top = rows.indexOf(this) * 40;
        return {
          bottom: top + 40,
          height: 40,
          left: 0,
          right: 200,
          top,
          width: 200,
          x: 0,
          y: top,
          toJSON: () => ({}),
        };
      }
      return originalGetBoundingClientRect.call(this);
    };
    HTMLElement.prototype.animate = animate;
    window.matchMedia = mock(() => ({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));

    try {
      environmentsValue = [
        { ...createdEnvironment, id: "env-a", lastActivityAt: "2026-07-23T12:00:00.000Z" },
        { ...createdEnvironment, id: "env-b", lastActivityAt: "2026-07-23T11:00:00.000Z" },
      ];
      useUIChromeStore.getState().setEnvironmentSortMode("activity");
      const view = renderInAppCommandScope(<HierarchicalSidebar />);

      environmentsValue = environmentsValue.map((environment) =>
        environment.id === "env-b"
          ? { ...environment, lastActivityAt: "2026-07-23T13:00:00.000Z" }
          : environment,
      );
      view.rerender(<HierarchicalSidebar />);

      expect(animate).not.toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
      HTMLElement.prototype.animate = originalAnimate;
      window.matchMedia = originalMatchMedia;
      restoreOffsetTop();
    }
  });

  test("animates existing activity rows when a row is added or removed without animating the new row", () => {
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const originalAnimate = HTMLElement.prototype.animate;
    const animatedIds: string[] = [];
    const restoreOffsetTop = mockActivityRowOffsetTop();

    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.dataset.environmentId && this.parentElement) {
        const rows = Array.from(
          this.parentElement.querySelectorAll<HTMLElement>("[data-environment-id]"),
        );
        const top = rows.indexOf(this) * 40;
        return {
          bottom: top + 40,
          height: 40,
          left: 0,
          right: 200,
          top,
          width: 200,
          x: 0,
          y: top,
          toJSON: () => ({}),
        };
      }
      return originalGetBoundingClientRect.call(this);
    };
    HTMLElement.prototype.animate = function () {
      animatedIds.push(this.dataset.environmentId!);
      return { playState: "finished" } as Animation;
    };

    try {
      environmentsValue = [
        { ...createdEnvironment, id: "env-a", lastActivityAt: "2026-07-23T12:00:00.000Z" },
        { ...createdEnvironment, id: "env-b", lastActivityAt: "2026-07-23T11:00:00.000Z" },
      ];
      useUIChromeStore.getState().setEnvironmentSortMode("activity");
      const view = renderInAppCommandScope(<HierarchicalSidebar />);

      environmentsValue = [
        ...environmentsValue,
        { ...createdEnvironment, id: "env-new", lastActivityAt: "2026-07-23T13:00:00.000Z" },
      ];
      view.rerender(<HierarchicalSidebar />);
      expect(animatedIds).toEqual(["env-a", "env-b"]);

      environmentsValue = environmentsValue.filter((environment) => environment.id !== "env-new");
      view.rerender(<HierarchicalSidebar />);
      expect(animatedIds).toEqual(["env-a", "env-b", "env-a", "env-b"]);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
      HTMLElement.prototype.animate = originalAnimate;
      restoreOffsetTop();
    }
  });

  test("sorts missing or equal activity timestamps by the existing sidebar order", () => {
    const secondProject = { ...project, id: "project-2", order: 1 };
    const environments = [
      { ...createdEnvironment, id: "env-2", order: 1 },
      { ...createdEnvironment, id: "env-3", projectId: "project-2", order: 0 },
      { ...createdEnvironment, id: "env-1", order: 0 },
      { ...createdEnvironment, id: "env-unknown-b", projectId: "missing", order: 1 },
      {
        ...createdEnvironment,
        id: "env-unknown-a",
        projectId: "missing",
        order: 0,
        lastActivityAt: "not-a-date",
      },
      { ...createdEnvironment, id: "env-tie-z", order: 2 },
      { ...createdEnvironment, id: "env-tie-a", order: 2 },
    ];

    expect(
      sortEnvironmentsByActivity(environments, [project, secondProject]).map((env) => env.id),
    ).toEqual([
      "env-1",
      "env-2",
      "env-tie-a",
      "env-tie-z",
      "env-3",
      "env-unknown-a",
      "env-unknown-b",
    ]);
    expect(environments.map((env) => env.id)).toEqual([
      "env-2",
      "env-3",
      "env-1",
      "env-unknown-b",
      "env-unknown-a",
      "env-tie-z",
      "env-tie-a",
    ]);
  });

  test("sorts exact activity and order ties by id and handles collection boundaries", () => {
    const tiedEnvironments = [
      { ...createdEnvironment, id: "env-b", lastActivityAt: "2026-07-22T10:00:00.000Z" },
      { ...createdEnvironment, id: "env-a", lastActivityAt: "2026-07-22T10:00:00.000Z" },
    ];

    expect(sortEnvironmentsByActivity([], [project])).toEqual([]);
    expect(sortEnvironmentsByActivity([createdEnvironment], [project])).toEqual([
      createdEnvironment,
    ]);
    expect(sortEnvironmentsByActivity(tiedEnvironments, [project]).map((env) => env.id)).toEqual([
      "env-a",
      "env-b",
    ]);
    expect(tiedEnvironments.map((env) => env.id)).toEqual(["env-b", "env-a"]);
  });

  test("priority order puts unread and waiting before newer idle activity, and working last", () => {
    const environments = [
      { ...createdEnvironment, id: "env-idle-new", lastActivityAt: "2026-07-23T10:00:00.000Z" },
      {
        ...createdEnvironment,
        id: "env-working",
        agentActivityState: "working" as const,
        lastActivityAt: "2026-07-21T10:00:00.000Z",
      },
      {
        ...createdEnvironment,
        id: "env-waiting",
        agentActivityState: "waiting" as const,
        lastActivityAt: "2026-07-20T10:00:00.000Z",
      },
      {
        ...createdEnvironment,
        id: "env-unread",
        hasUnreadWork: true,
        lastActivityAt: "2026-07-19T10:00:00.000Z",
      },
      { ...createdEnvironment, id: "env-idle-old", lastActivityAt: "2026-07-18T10:00:00.000Z" },
    ];

    expect(sortEnvironmentsByActivity(environments, [project]).map((env) => env.id)).toEqual([
      "env-unread",
      "env-waiting",
      "env-idle-new",
      "env-idle-old",
      "env-working",
    ]);
    expect(
      sortEnvironmentsByActivity(environments, [project], "newest").map((env) => env.id),
    ).toEqual(["env-idle-new", "env-waiting", "env-unread", "env-idle-old", "env-working"]);
  });

  test("sorts oldest activity first while keeping the sidebar order for ties", () => {
    const environments = [
      { ...createdEnvironment, id: "env-new", lastActivityAt: "2026-07-22T10:00:00.000Z" },
      { ...createdEnvironment, id: "env-tie-b", order: 1 },
      { ...createdEnvironment, id: "env-old", lastActivityAt: "2026-07-20T10:00:00.000Z" },
      { ...createdEnvironment, id: "env-tie-a", order: 0 },
    ];

    expect(
      sortEnvironmentsByActivity(environments, [project], "oldest").map((env) => env.id),
    ).toEqual(["env-tie-a", "env-tie-b", "env-old", "env-new"]);
  });

  test("selects a range using the displayed activity order", () => {
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-oldest",
        name: "Oldest environment",
        lastActivityAt: "2026-07-20T10:00:00.000Z",
      },
      {
        ...createdEnvironment,
        id: "env-newest",
        name: "Newest environment",
        lastActivityAt: "2026-07-22T10:00:00.000Z",
      },
      {
        ...createdEnvironment,
        id: "env-middle",
        name: "Middle environment",
        lastActivityAt: "2026-07-21T10:00:00.000Z",
      },
    ];
    useUIChromeStore.setState({ environmentSortMode: "activity" });
    appCommandStore(uiStore).setState({ selectedEnvironmentId: "env-newest" });

    renderInAppCommandScope(<HierarchicalSidebar />);
    fireEvent.click(screen.getByRole("button", { name: /Oldest environment/ }), { shiftKey: true });

    expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual([
      "env-newest",
      "env-middle",
      "env-oldest",
    ]);
  });

  test("reloads the workspace from the refresh button", () => {
    const reload = mock(() => undefined);
    window.location.reload = reload as unknown as typeof window.location.reload;

    renderInAppCommandScope(<HierarchicalSidebar />);

    const refreshButton = screen.getByRole("button", {
      name: "Refresh projects, environments, tabs, and layout",
    });
    const addProjectButton = screen.getByTitle("Add project");
    expect(
      refreshButton.compareDocumentPosition(addProjectButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(refreshButton);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("renders distinct loading and empty project states", () => {
    projectsValue = [];
    projectsLoadingValue = true;
    const loadingView = renderInAppCommandScope(<HierarchicalSidebar />);
    expect(screen.getByRole("status", { name: "Loading projects" })).toBeTruthy();
    expect(screen.queryByText("No projects yet") === null).toBe(true);

    loadingView.unmount();
    projectsLoadingValue = false;
    renderInAppCommandScope(<HierarchicalSidebar />);
    expect(screen.getByText("No projects yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add your first project" })).toBeTruthy();
  });

  test("shows skeleton rows, not the first-project prompt, before the first project read answers", () => {
    projectsValue = [];
    projectsLoadingValue = false;
    appCommandStore(projectStore).setState({ hasLoaded: false, error: null });
    const view = renderInAppCommandScope(<HierarchicalSidebar />);
    expect(screen.getByRole("status", { name: "Loading projects" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add your first project" }) === null).toBe(true);
    expect(screen.queryByText("No projects yet") === null).toBe(true);

    act(() => appCommandStore(projectStore).setState({ hasLoaded: true }));
    view.rerender(<HierarchicalSidebar />);
    expect(screen.queryByRole("status", { name: "Loading projects" }) === null).toBe(true);
    expect(screen.getByRole("button", { name: "Add your first project" })).toBeTruthy();
  });

  test("a failed first project read offers retry before showing an empty list", async () => {
    projectsValue = [];
    appCommandStore(projectStore).setState({ hasLoaded: false, error: "offline" });
    renderInAppCommandScope(<HierarchicalSidebar />);
    expect(screen.queryByRole("status", { name: "Loading projects" }) === null).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Could not load projects");
    expect(screen.queryByText("No projects yet") === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No projects yet")).toBeTruthy();
  });

  for (const recovered of [[], [createdEnvironment]]) {
    test(`retries a failed initial environment read with ${recovered.length} rows`, async () => {
      environmentsValue = [];
      useUIChromeStore.getState().setEnvironmentSortMode("activity");
      const store = appCommandStore(environmentStore);
      store.setState({ authoritativeProjectIds: new Set() });
      const view = renderInAppCommandScope(<HierarchicalSidebar />);
      await waitFor(() => expect(loadEnvironmentsMock).toHaveBeenCalled());
      act(() => store.getState().markInitialProjectReadFailed(project.id));
      loadEnvironmentsMock.mockImplementationOnce(async () => {
        environmentsValue = recovered;
        store.getState().mergeEnvironmentsForProject(project.id, recovered, true);
      });
      expect(screen.getByRole("alert").textContent).toContain("Could not load environments");
      expect(screen.queryByText("No environments yet") === null).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      view.rerender(<HierarchicalSidebar />);
      expect(await screen.findByText(recovered[0]?.name ?? "No environments yet")).toBeTruthy();
    });
  }

  test("the activity list shows skeleton rows until every project's environments are read", () => {
    environmentsValue = [];
    act(() => useUIChromeStore.getState().setEnvironmentSortMode("activity"));
    appCommandStore(environmentStore).setState({ authoritativeProjectIds: new Set() });
    const view = renderInAppCommandScope(<HierarchicalSidebar />);
    expect(screen.getByRole("status", { name: "Loading environments" })).toBeTruthy();
    expect(screen.queryByText("No environments yet") === null).toBe(true);

    act(() =>
      appCommandStore(environmentStore).setState({
        authoritativeProjectIds: new Set([project.id]),
      }),
    );
    view.rerender(<HierarchicalSidebar />);
    expect(screen.queryByRole("status", { name: "Loading environments" }) === null).toBe(true);
    expect(screen.getByText("No environments yet")).toBeTruthy();
  });

  test("clears multi-selection only when Escape is pressed", () => {
    environmentsValue = [
      { ...createdEnvironment, id: "env-1", name: "Environment One" },
      { ...createdEnvironment, id: "env-2", name: "Environment Two" },
    ];
    appCommandStore(uiStore).setState({ selectedEnvironmentIds: ["env-1", "env-2"] });
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.keyDown(window, { key: "Enter" });
    expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual(["env-1", "env-2"]);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual([]);
  });

  test("propagates initial prompt image attachments into launch options", async () => {
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Create environment"));

    const prompt = await screen.findByLabelText(/Initial prompt/i);
    prompt.focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));

    await screen.findByAltText(/initial-prompt-/);

    fireEvent.change(prompt, {
      target: { value: "Use this screenshot" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(createEnvironmentMock).toHaveBeenCalledWith(
        "project-1",
        undefined,
        "full",
        "Use this screenshot",
        undefined,
        "containerized",
        "Use this screenshot",
        undefined,
        undefined,
        undefined,
        expect.objectContaining({ pendingAgentLaunch: false }),
      );
      expect(updateEnvironmentAgentSettingsMock).toHaveBeenCalled();
      expect(renameEnvironmentFromPromptMock).not.toHaveBeenCalled();
      expect(startEnvironmentMock).toHaveBeenCalledWith("env-created", "Use this screenshot", {
        background: true,
        silent: true,
      });
      expect(appCommandStore(claudeOptionsStore).getState().getOptions("env-created")).toEqual(
        expect.objectContaining({
          launchAgent: true,
          agentType: "claude",
          initialPrompt: "Use this screenshot",
          initialPromptAttachments: [
            expect.objectContaining({
              base64Data: "QUJD",
              previewUrl: "data:image/png;base64,QUJD",
              name: expect.stringMatching(/^initial-prompt-.*\.png$/),
            }),
          ],
        }),
      );
    });
  });

  test("shows missing container credentials on the new row without blocking create", async () => {
    getContainerGitHubCredentialStatusMock.mockResolvedValueOnce({
      source: "host-cli",
      available: false,
    });
    createEnvironmentMock.mockImplementationOnce(async () => {
      environmentsValue = [createdEnvironment];
      return createdEnvironment;
    });
    const view = renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Create environment"));
    fireEvent.click(await screen.findByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(createEnvironmentMock).toHaveBeenCalledTimes(1));
    view.rerender(<HierarchicalSidebar />);
    expect((await screen.findByTestId("environment-create-notice")).textContent).toBe(
      "No GitHub CLI credentials found",
    );
    expect(screen.queryByRole("button", { name: "Create anyway" }) === null).toBe(true);
  });

  test("closes the create dialog before auto-start finishes", async () => {
    let resolveStart: (() => void) | undefined;
    startEnvironmentMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    );

    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Create environment"));
    await screen.findByText(/^Create Ork \(environment\)/);

    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(updateEnvironmentAgentSettingsMock).toHaveBeenCalledWith(
        "env-created",
        undefined,
        true,
        "sonnet",
        undefined,
        undefined,
        // No speed was offered for this launch, so the platform tier decides
        // rather than a one-shot Normal being pinned here.
        undefined,
        "task",
      );
      expect(renameEnvironmentFromPromptMock).not.toHaveBeenCalled();
      expect(startEnvironmentMock).toHaveBeenCalledWith("env-created", "", {
        background: true,
        silent: true,
      });
      expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
    });

    resolveStart?.();
  });

  test("closes immediately and shows a non-selectable Creating row", async () => {
    let resolveCreate: ((environment: Environment) => void) | undefined;
    createEnvironmentMock.mockImplementationOnce(
      () =>
        new Promise<Environment>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Create environment"));
    const createButton = await screen.findByRole("button", { name: "Create environment" });
    fireEvent.click(createButton);

    const placeholder = await screen.findByRole("status", { name: "Creating New environment" });
    expect(screen.queryByRole("dialog") === null).toBe(true);
    expect(placeholder.hasAttribute("tabindex")).toBe(false);
    fireEvent.click(placeholder);
    expect(startEnvironmentMock).not.toHaveBeenCalled();
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();

    await act(async () => {
      resolveCreate?.(createdEnvironment);
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(screen.queryByRole("status", { name: "Creating New environment" }) === null).toBe(
        true,
      ),
    );
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(createdEnvironment.id);
  });

  test("persists prompt naming intent before auto-starting", async () => {
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Create environment"));
    const prompt = await screen.findByLabelText(/Initial prompt/i);
    fireEvent.change(prompt, { target: { value: "Implement billing exports" } });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => {
      expect(createEnvironmentMock).toHaveBeenCalledWith(
        "project-1",
        undefined,
        "full",
        "Implement billing exports",
        undefined,
        "containerized",
        "Implement billing exports",
        undefined,
        undefined,
        undefined,
        expect.objectContaining({ interactionMode: "task", pendingAgentLaunch: true }),
      );
      expect(startEnvironmentMock).toHaveBeenCalledWith(
        "env-created",
        "Implement billing exports",
        { background: true, silent: true },
      );
      expect(renameEnvironmentFromPromptMock).not.toHaveBeenCalled();
      expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
    });
  });

  test("reopens the failed draft through the app dialog host after an immediate rejection", async () => {
    createEnvironmentMock.mockRejectedValueOnce(new Error("create failed"));
    appCommandStore(projectStore).setState({ projects: [project], hasLoaded: true });
    renderInAppCommandScope(
      <>
        <HierarchicalSidebar />
        <AppDialogHost />
      </>,
    );
    fireEvent.click(screen.getByTitle("Create environment"));
    const prompt = await screen.findByLabelText(/Initial prompt/i);
    fireEvent.change(prompt, { target: { value: "Restore this prompt" } });
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    expect(await screen.findByText(/The environment was not created/)).toBeTruthy();
    expect((screen.getByLabelText(/Initial prompt/i) as HTMLTextAreaElement).value).toBe(
      "Restore this prompt",
    );
    expect(updateEnvironmentAgentSettingsMock).not.toHaveBeenCalled();
    expect(startEnvironmentMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));
    await waitFor(() => expect(startEnvironmentMock).toHaveBeenCalledTimes(1));
  });

  test("clears and restores the create target when the dialog is cancelled and reopened", async () => {
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Create environment"));
    await screen.findByText(/^Create Ork \(environment\)/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true),
    );

    fireEvent.click(screen.getByTitle("Create environment"));
    await screen.findByText(/^Create Ork \(environment\)/);
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() =>
      expect(createEnvironmentMock).toHaveBeenCalledWith(
        "project-1",
        undefined,
        "full",
        undefined,
        undefined,
        "containerized",
        undefined,
        undefined,
        undefined,
        undefined,
        expect.objectContaining({ interactionMode: "task", pendingAgentLaunch: true }),
      ),
    );
  });

  test("routes a command-machine create request to the app dialog host", () => {
    portalStore.store.setState({ selfId: "bk_here" as never });
    try {
      renderInAppCommandScope(<HierarchicalSidebar />);
      act(() =>
        openMachineWorkspace({
          connectionId: "bk_here",
          projectId: "project-1",
          createEnvironment: true,
          title: "Project One",
        }),
      );
      expect(useAppDialogStore.getState().request).toEqual({
        kind: "create-environment",
        nodeId: appCommandScope().nodeId,
        projectId: "project-1",
      });
      expect(createEnvironmentMock).not.toHaveBeenCalled();
      expect(appCommandStore(uiStore).getState().selectedProjectId).toBeNull();
    } finally {
      useAppDialogStore.getState().close();
      portalStore.store.setState({ selfId: null });
    }
  });

  describe("the window's New environment dialog, asked for outside the sidebar", () => {
    const askForCreate = (projectId: string) =>
      useAppDialogStore.getState().open({
        kind: "create-environment",
        nodeId: appCommandScope().nodeId,
        projectId,
      });
    const forgetRequest = () => useAppDialogStore.getState().close();

    test("opens the create dialog its window asked for once config has loaded", async () => {
      appCommandStore(projectStore).setState({ projects: [project] });
      appCommandStore(configStore).setState({ hasLoaded: false });
      askForCreate("project-1");
      try {
        renderInAppCommandScope(<AppDialogHost />);
        // Its defaults come from config, so the dialog waits for it.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);

        act(() => appCommandStore(configStore).setState({ hasLoaded: true }));
        await screen.findByText(/^Create Ork \(environment\)/);
        expect(createEnvironmentMock).not.toHaveBeenCalled();
      } finally {
        forgetRequest();
      }
    });

    test.each([true, false])(
      "uses destination defaults after the initial Docker probe resolves available=%s",
      async (available) => {
        const localProject = { ...project, localPath: "/tmp/project-one" };
        const ports = [{ hostPort: 4300, containerPort: 3000, protocol: "tcp" as const }];
        projectsValue = [localProject];
        appCommandStore(projectStore).setState({ projects: [localProject] });
        appCommandStore(configStore).setState({ hasLoaded: false });
        askForCreate(project.id);
        const sidebar = (ready: boolean) => (
          <DockerAvailabilityProvider available={ready && available} ready={ready}>
            <AppDialogHost />
          </DockerAvailabilityProvider>
        );
        try {
          const view = renderInAppCommandScope(sidebar(false));
          act(() => {
            const config = appCommandStore(configStore).getState().config;
            appCommandStore(configStore)
              .getState()
              .setConfig({
                ...config,
                repositories: {
                  [project.id]: {
                    defaultBranch: "main",
                    prBaseBranch: "main",
                    lastEnvironmentType: "containerized",
                    defaultPortMappings: ports,
                    agentSettings: {
                      defaultAgent: "codex",
                      platforms: {
                        codex: { mode: "native", model: "gpt-6.1-sol", reasoningEffort: "high" },
                      },
                    },
                  },
                },
              });
          });
          // Config and projects arrived first; the initial probe is still pending.
          expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
          expect(createEnvironmentMock).not.toHaveBeenCalled();

          view.rerender(sidebar(true));
          await screen.findByText(/^Create Ork \(environment\)/);
          expect(
            screen.getByRole("button", { name: available ? /^Containerized$/ : /^Local$/ })
              .className,
          ).toContain("font-bold");
          fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

          await waitFor(() => {
            expect(createEnvironmentMock).toHaveBeenCalledWith(
              project.id,
              undefined,
              "full",
              undefined,
              available ? ports : undefined,
              available ? "containerized" : "local",
              undefined,
              undefined,
              undefined,
              undefined,
              expect.objectContaining({
                agentSettings: { defaultAgent: "codex", platforms: { codex: { mode: "native" } } },
                interactionMode: "task",
                pendingAgentLaunch: true,
              }),
            );
            expect(updateEnvironmentAgentSettingsMock).toHaveBeenCalledWith(
              createdEnvironment.id,
              undefined,
              true,
              "gpt-6.1-sol",
              "high",
              undefined,
              undefined,
              "task",
            );
          });
          await waitFor(() =>
            expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true),
          );
          // A later availability update must not replay the consumed request.
          view.rerender(sidebar(false));
          view.rerender(sidebar(true));
          expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
          expect(createEnvironmentMock).toHaveBeenCalledTimes(1);
        } finally {
          forgetRequest();
        }
      },
    );

    test("waits for both initial project hydration and an in-flight project load", async () => {
      const projects = appCommandStore(projectStore);
      projects.setState({ hasLoaded: false, projects: [] });
      askForCreate(project.id);
      try {
        renderInAppCommandScope(<AppDialogHost />);
        expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
        // A stale first list is not an answer while a newer read is in flight.
        act(() => projects.setState({ hasLoaded: true, isLoading: true }));
        expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
        expect(useAppDialogStore.getState().request).not.toBeNull();
        act(() => projects.setState({ isLoading: false, projects: [project] }));
        await screen.findByText(/^Create Ork \(environment\)/);
        expect(createEnvironmentMock).not.toHaveBeenCalled();
      } finally {
        forgetRequest();
      }
    });

    test("discards a missing destination project after projects have loaded", () => {
      const projects = appCommandStore(projectStore);
      projects.setState({ hasLoaded: true, isLoading: false, projects: [] });
      askForCreate(project.id);
      try {
        renderInAppCommandScope(<AppDialogHost />);
        expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
        // A later project refresh must not revive an already discarded request.
        act(() => projects.setState({ projects: [project] }));
        expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
        expect(createEnvironmentMock).not.toHaveBeenCalled();
      } finally {
        forgetRequest();
      }
    });

    test("keeps a create request pending when config fails until a retry loads it", async () => {
      appCommandStore(projectStore).setState({ projects: [project] });
      appCommandStore(configStore).setState({ hasLoaded: false, isLoading: true });
      askForCreate(project.id);
      try {
        const view = renderInAppCommandScope(<AppDialogHost />);
        expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
        act(() => {
          appCommandStore(configStore).getState().setError("Config could not be loaded");
          appCommandStore(configStore).getState().setLoading(false);
        });
        view.rerender(<AppDialogHost />);
        expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
        expect(createEnvironmentMock).not.toHaveBeenCalled();
        act(() => {
          const state = appCommandStore(configStore).getState();
          state.setError(null);
          state.setConfig(structuredClone(state.config));
        });
        await screen.findByText(/^Create Ork \(environment\)/);
      } finally {
        forgetRequest();
      }
    });
  });

  test("selecting a new local row during setup does not start it", async () => {
    const local = { ...createdEnvironment, environmentType: "local" as const, containerId: null };
    createEnvironmentMock.mockImplementationOnce(async () => {
      environmentsValue = [local];
      return local;
    });
    let finish!: (environment: typeof local & { interactionMode: "task" }) => void;
    updateEnvironmentAgentSettingsMock.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const view = renderInAppCommandScope(<HierarchicalSidebar />);
    fireEvent.click(screen.getByTitle("Create environment"));
    const prompt = await screen.findByLabelText(/Initial prompt/i);
    fireEvent.click(screen.getByRole("button", { name: "Local" }));
    fireEvent.change(prompt, { target: { value: "Use the attached screenshot" } });
    prompt.focus();
    document.dispatchEvent(new Event("paste", { bubbles: true, cancelable: true }));
    await screen.findByAltText(/initial-prompt-/);
    fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

    await waitFor(() => expect(updateEnvironmentAgentSettingsMock).toHaveBeenCalled());
    view.rerender(<HierarchicalSidebar />);
    fireEvent.click(await screen.findByText(local.name));
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe(local.id);
    expect(startEnvironmentMock).not.toHaveBeenCalled();
    await act(async () => finish({ ...local, interactionMode: "task" }));
    expect(updateEnvironmentAgentSettingsMock.mock.calls[0]?.[5]).toHaveLength(1);
    expect(startEnvironmentMock).toHaveBeenCalledTimes(1);
  });

  test("does not select or start a partially configured environment", async () => {
    updateEnvironmentAgentSettingsMock.mockImplementationOnce(async () => {
      throw new Error("settings failed");
    });
    getContainerGitHubCredentialStatusMock.mockResolvedValueOnce({
      source: "host-cli",
      available: false,
    });
    createEnvironmentMock.mockImplementationOnce(async () => {
      environmentsValue = [createdEnvironment];
      return createdEnvironment;
    });
    const logs = captureLogs();

    try {
      const view = renderInAppCommandScope(<HierarchicalSidebar />);
      fireEvent.click(screen.getByTitle("Create environment"));
      fireEvent.click(await screen.findByRole("button", { name: "Create environment" }));

      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.environment",
            event: "create.failed",
            fields: expect.objectContaining({
              error: expect.anything(),
            }),
          }),
        ),
      );
      view.rerender(<HierarchicalSidebar />);
      expect((await screen.findByTestId("environment-create-notice")).textContent).toBe(
        "No GitHub CLI credentials found",
      );
      expect(createEnvironmentMock).toHaveBeenCalledTimes(1);
      expect(updateEnvironmentMock).not.toHaveBeenCalled();
      expect(startEnvironmentMock).not.toHaveBeenCalled();
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
      expect(screen.queryByRole("dialog") === null).toBe(true);
      expect(mockToastError).toHaveBeenCalledWith("The environment was created but not set up", {
        description: "settings failed",
      });
    } finally {
      logs.restore();
    }
  });

  test("closes the dialog with persisted naming intent when auto-start fails", async () => {
    startEnvironmentMock.mockImplementationOnce(async () => {
      throw new Error("start failed");
    });
    const logs = captureLogs();

    try {
      renderInAppCommandScope(<HierarchicalSidebar />);
      fireEvent.click(screen.getByTitle("Create environment"));
      const prompt = await screen.findByLabelText(/Initial prompt/i);
      fireEvent.change(prompt, { target: { value: "Rename after startup" } });
      fireEvent.click(screen.getByRole("button", { name: "Create environment" }));

      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.environment",
            event: "auto-start.failed",
            fields: expect.objectContaining({
              environmentId: "env-created",
              error: expect.objectContaining({ message: "start failed" }),
            }),
          }),
        ),
      );
      expect(screen.queryByText(/^Create Ork \(environment\)/) === null).toBe(true);
      expect(createEnvironmentMock).toHaveBeenCalledWith(
        "project-1",
        undefined,
        "full",
        "Rename after startup",
        undefined,
        "containerized",
        "Rename after startup",
        undefined,
        undefined,
        undefined,
        expect.objectContaining({ interactionMode: "task", pendingAgentLaunch: true }),
      );
      expect(renameEnvironmentFromPromptMock).not.toHaveBeenCalled();
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-created");
    } finally {
      logs.restore();
    }
  });

  test("highlights the project header when the project is selected without an environment", () => {
    appCommandStore(uiStore).setState({
      selectedProjectId: "project-1",
      selectedEnvironmentId: null,
    });

    renderInAppCommandScope(<HierarchicalSidebar />);

    const header = getProjectHeader(screen.getByRole("button", { name: /^Project One/i }));
    expect(header.className).toContain("from-selected");
    // The blue accent bar marks a selected environment, not a selected project.
    expect(header.className).not.toContain("before:bg-primary");
  });

  test("does not highlight the project header when an environment is selected", () => {
    appCommandStore(uiStore).setState({
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-1",
    });

    renderInAppCommandScope(<HierarchicalSidebar />);

    const header = getProjectHeader(screen.getByRole("button", { name: /^Project One/i }));
    expect(header.className).not.toContain("from-selected");
    expect(header.className).toContain("border-transparent");
  });

  test("resyncs each project through the read-only silent snapshot path", async () => {
    // The periodic safety net is owned by resource-sync's own timer, which
    // raises a resync; the sidebar's list-sync hook no longer runs a second
    // interval of its own.
    renderInAppCommandScope(<HierarchicalSidebar />);
    await waitFor(() => expect(loadEnvironmentsMock).toHaveBeenCalled());
    loadEnvironmentsMock.mockClear();

    await act(async () => {
      requestResourceResync();
      await Promise.resolve();
    });

    expect(loadEnvironmentsMock).toHaveBeenCalledWith("project-1", {
      silent: true,
      reconcileStatus: false,
    });
  });

  test("refreshes environments when another client announces a change", async () => {
    try {
      renderInAppCommandScope(<HierarchicalSidebar />);
      await waitFor(() => expect(loadEnvironmentsMock).toHaveBeenCalled());
      loadEnvironmentsMock.mockClear();

      await act(async () => {
        dispatchResourceChange({
          resource: "environment",
          id: "env-created-elsewhere",
          revision: 1,
        });
        // Past the dispatcher's coalescing window.
        await new Promise((resolve) => setTimeout(resolve, 80));
      });

      expect(loadEnvironmentsMock).toHaveBeenCalledWith("project-1", {
        silent: true,
        reconcileStatus: false,
      });
    } finally {
      resetResourceSync();
    }
  });

  test("auto-collapses projects that have no environments after initial loading", async () => {
    renderInAppCommandScope(<HierarchicalSidebar />);

    await waitFor(() => {
      expect(appCommandStore(uiStore).getState().collapsedProjects).toContain("project-1");
    });
  });

  test("reloads project environments after the environment store is reset", async () => {
    environmentsValue = [{ ...createdEnvironment, id: "env-1" }];
    const view = renderInAppCommandScope(<HierarchicalSidebar />);
    await waitFor(() => expect(loadEnvironmentsMock).toHaveBeenCalledWith("project-1"));
    loadEnvironmentsMock.mockClear();

    environmentsValue = [];
    projectsValue = [...projectsValue];
    view.rerender(<HierarchicalSidebar />);

    await waitFor(() => expect(loadEnvironmentsMock).toHaveBeenCalledWith("project-1"));
  });

  test("continues loading other projects when one environment snapshot fails", async () => {
    projectsValue = [project, { ...project, id: "project-2", name: "Project Two", order: 1 }];
    loadEnvironmentsMock.mockImplementationOnce(async () => {
      throw new Error("snapshot failed");
    });
    const logs = captureLogs();

    try {
      renderInAppCommandScope(<HierarchicalSidebar />);

      await waitFor(() => {
        expect(loadEnvironmentsMock).toHaveBeenCalledWith("project-1");
        expect(loadEnvironmentsMock).toHaveBeenCalledWith("project-2");
      });
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.sidebar",
          event: "environments.load-failed",
          fields: expect.objectContaining({
            projectId: "project-1",
            error: expect.objectContaining({ message: "snapshot failed" }),
          }),
        }),
      );
    } finally {
      logs.restore();
    }
  });

  test("selects environment ranges, toggles members, and auto-starts an uninitialized local environment", async () => {
    environmentsValue = [
      { ...createdEnvironment, id: "env-1", name: "Environment One", order: 0 },
      { ...createdEnvironment, id: "env-2", name: "Environment Two", order: 1 },
      {
        ...createdEnvironment,
        id: "env-3",
        name: "Environment Three",
        order: 2,
        environmentType: "local",
        containerId: null,
        worktreePath: undefined,
        status: "stopped",
      },
    ];
    appCommandStore(uiStore).setState({
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-1",
    });
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByRole("button", { name: "Environment Three" }), { shiftKey: true });
    expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual([
      "env-1",
      "env-2",
      "env-3",
    ]);

    fireEvent.click(screen.getAllByRole("checkbox")[1]!);
    expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toHaveLength(2);

    act(() => {
      appCommandStore(uiStore).getState().clearMultiSelection();
    });
    fireEvent.click(screen.getByRole("button", { name: "Environment Three" }));
    await waitFor(() => expect(startEnvironmentMock).toHaveBeenCalledWith("env-3"));
  });

  test("blurs the active input before activating an environment on mobile", () => {
    setMobileViewport(true);
    environmentsValue = [{ ...createdEnvironment, id: "env-mobile", name: "Mobile Environment" }];
    const input = document.createElement("input");
    document.body.appendChild(input);
    try {
      input.focus();
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.click(screen.getByRole("button", { name: "Mobile Environment" }));

      expect(document.activeElement).not.toBe(input);
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-mobile");
    } finally {
      input.remove();
    }
  });

  test("keeps the focused input on desktop when activating an environment", () => {
    environmentsValue = [{ ...createdEnvironment, id: "env-desktop", name: "Desktop Environment" }];
    const input = document.createElement("input");
    document.body.appendChild(input);
    try {
      input.focus();
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.click(screen.getByRole("button", { name: "Desktop Environment" }));

      expect(document.activeElement).toBe(input);
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-desktop");
    } finally {
      input.remove();
    }
  });

  test("reports an automatic local environment start failure", async () => {
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-local",
        name: "Local environment",
        environmentType: "local",
        containerId: null,
        worktreePath: undefined,
        status: "stopped",
      },
    ];
    startEnvironmentMock.mockImplementationOnce(async () => {
      throw new Error("start failed");
    });
    const logs = captureLogs();

    try {
      renderInAppCommandScope(<HierarchicalSidebar />);
      fireEvent.click(screen.getByRole("button", { name: "Local environment" }));
      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.sidebar",
            event: "auto-start.failed",
            fields: expect.objectContaining({
              environmentId: "env-local",
              error: expect.objectContaining({ message: "start failed" }),
            }),
          }),
        ),
      );
      expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-local");
    } finally {
      logs.restore();
    }
  });

  test("does not auto-start local environments that are creating or already have a worktree", () => {
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-worktree",
        name: "Ready Local",
        environmentType: "local",
        worktreePath: "/tmp/project-ready",
        status: "running",
      },
      {
        ...createdEnvironment,
        id: "env-creating",
        name: "Creating Local",
        environmentType: "local",
        worktreePath: undefined,
        status: "creating",
      },
    ];
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByRole("button", { name: "Ready Local" }));
    fireEvent.click(screen.getByRole("button", { name: "Creating Local" }));

    expect(startEnvironmentMock).not.toHaveBeenCalled();
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-creating");
  });

  test("runs bulk stop, restart, and delete actions for eligible selected environments", async () => {
    environmentsValue = [
      { ...createdEnvironment, id: "env-running", name: "Running", order: 0, status: "running" },
      { ...createdEnvironment, id: "env-stopped", name: "Stopped", order: 1, status: "stopped" },
    ];
    appCommandStore(uiStore).setState({ selectedEnvironmentIds: ["env-running", "env-stopped"] });
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Stop selected"));
    await waitFor(() => expect(stopEnvironmentMock).toHaveBeenCalledWith("env-running"));
    expect(stopEnvironmentMock).not.toHaveBeenCalledWith("env-stopped");

    fireEvent.click(screen.getByTitle("Restart selected"));
    await waitFor(() => expect(restartEnvironmentMock).toHaveBeenCalledWith("env-running"));
    expect(restartEnvironmentMock).not.toHaveBeenCalledWith("env-stopped");

    fireEvent.click(screen.getByTitle("Delete selected"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete all" }));
    await waitFor(() => {
      expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-running");
      expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-stopped");
    });
    expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual([]);
  });

  test.each(["cleanupAfterMergeError", "deletionError"] as const)(
    "Retry delete forwards %s",
    async (errorField) => {
      environmentsValue = [
        {
          ...createdEnvironment,
          id: "env-failed-cleanup",
          name: "Failed Cleanup",
          [errorField]: "delete failed",
          deletionRequestedAt: "2026-01-02T00:00:00.000Z",
        },
      ];
      appCommandStore(uiStore).setState({
        selectedProjectId: "project-1",
        selectedEnvironmentId: "env-failed-cleanup",
      });
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.contextMenu(screen.getByRole("button", { name: /^Failed Cleanup/ }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Retry delete" }));
      fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

      await waitFor(() => {
        expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-failed-cleanup");
      });
    },
  );

  test("bulk-deletes a selected environment that still carries a stale merge-cleanup error", async () => {
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-failed-cleanup",
        name: "Failed Cleanup",
        cleanupAfterMergeError: "delete failed",
        deletionRequestedAt: "2026-01-02T00:00:00.000Z",
      },
    ];
    appCommandStore(uiStore).setState({
      selectedProjectId: "project-1",
      selectedEnvironmentId: "env-failed-cleanup",
      selectedEnvironmentIds: ["env-failed-cleanup"],
    });
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Delete selected"));
    fireEvent.click(await screen.findByRole("button", { name: "Delete all" }));

    await waitFor(() => {
      expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-failed-cleanup");
    });
  });

  test("a failed-cleanup row takes Cmd-click, but an in-flight delete does not", async () => {
    environmentsValue = [
      {
        ...createdEnvironment,
        id: "env-failed-cleanup",
        name: "Failed Cleanup",
        order: 0,
        cleanupAfterMergeError: "delete failed",
        deletionRequestedAt: "2026-01-02T00:00:00.000Z",
        lifecycleOperation: "deleting",
      },
      {
        ...createdEnvironment,
        id: "env-in-flight",
        name: "In Flight",
        order: 1,
        deletionRequestedAt: "2026-01-02T00:00:00.000Z",
        lifecycleOperation: "deleting",
      },
    ];
    appCommandStore(environmentStore).getState().setEnvironments(environmentsValue);
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByRole("button", { name: /^In Flight/ }), { metaKey: true });
    expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: /^Failed Cleanup/ }), { metaKey: true });
    await waitFor(() => {
      expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual([
        "env-failed-cleanup",
      ]);
    });
  });

  test("runs bulk lifecycle actions only for local environments after Docker stops", async () => {
    const containerEnvironment = {
      ...createdEnvironment,
      id: "env-container",
      name: "Container",
      order: 0,
      status: "running" as const,
    };
    const localEnvironment = {
      ...createdEnvironment,
      id: "env-local",
      name: "Local",
      order: 1,
      environmentType: "local" as const,
      containerId: null,
      worktreePath: "/tmp/project-local",
      status: "running" as const,
    };
    environmentsValue = [containerEnvironment, localEnvironment];
    appCommandStore(uiStore).setState({
      selectedEnvironmentIds: [containerEnvironment.id, localEnvironment.id],
    });
    const renderSidebar = (available: boolean) => (
      <DockerAvailabilityProvider available={available}>
        <HierarchicalSidebar />
      </DockerAvailabilityProvider>
    );
    const view = renderInAppCommandScope(renderSidebar(true));

    view.rerender(renderSidebar(false));

    fireEvent.click(screen.getByTitle("Stop selected"));
    await waitFor(() => {
      expect(stopEnvironmentMock).toHaveBeenCalledWith(localEnvironment.id);
    });
    expect(stopEnvironmentMock).not.toHaveBeenCalledWith(containerEnvironment.id);

    fireEvent.click(screen.getByTitle("Restart selected"));
    await waitFor(() => {
      expect(restartEnvironmentMock).toHaveBeenCalledWith(localEnvironment.id);
    });
    expect(restartEnvironmentMock).not.toHaveBeenCalledWith(containerEnvironment.id);
  });

  test("reports bulk action failures and still exits delete selection mode", async () => {
    environmentsValue = [
      { ...createdEnvironment, id: "env-running", name: "Running", order: 0, status: "running" },
    ];
    appCommandStore(uiStore).setState({ selectedEnvironmentIds: ["env-running"] });
    stopEnvironmentMock.mockImplementationOnce(async () => {
      throw new Error("stop failed");
    });
    restartEnvironmentMock.mockImplementationOnce(async () => {
      throw new Error("restart failed");
    });
    deleteEnvironmentMock.mockImplementationOnce(async () => {
      throw new Error("delete failed");
    });
    const logs = captureLogs();

    try {
      renderInAppCommandScope(<HierarchicalSidebar />);
      fireEvent.click(screen.getByTitle("Stop selected"));
      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.sidebar",
            event: "environment.stop-failed",
            fields: expect.objectContaining({
              environmentId: "env-running",
            }),
          }),
        ),
      );

      fireEvent.click(screen.getByTitle("Restart selected"));
      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.sidebar",
            event: "environment.restart-failed",
            fields: expect.objectContaining({
              environmentId: "env-running",
            }),
          }),
        ),
      );

      fireEvent.click(screen.getByTitle("Delete selected"));
      fireEvent.click(await screen.findByRole("button", { name: "Delete all" }));
      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.sidebar",
            event: "environment.delete-failed",
            fields: expect.objectContaining({
              environmentId: "env-running",
              error: expect.objectContaining({ message: "delete failed" }),
            }),
          }),
        ),
      );
      expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual([]);
    } finally {
      logs.restore();
    }
  });

  test("adds projects and keeps the dialog open with an actionable error after failure", async () => {
    addProjectMock.mockImplementationOnce(async () => {
      throw new Error("repository already exists");
    });
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Add project"));
    fireEvent.change(await screen.findByLabelText(/Git URL/i), {
      target: { value: "https://github.com/acme/new.git" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add project" }));

    await screen.findByText("repository already exists");
    expect(addProjectMock).toHaveBeenCalledWith(
      "https://github.com/acme/new.git",
      undefined,
      undefined,
    );
    expect(screen.getByRole("heading", { name: "Add project" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Add project" }));
    await waitFor(() => expect(addProjectMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  });

  test("creates a scratch project through the add project dialog", async () => {
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.click(screen.getByTitle("Add project"));
    fireEvent.mouseDown(await screen.findByRole("tab", { name: "Create new" }), { button: 0 });
    fireEvent.change(screen.getByLabelText(/Project path/i), {
      target: { value: "  /repos/new-project  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => {
      expect(createProjectFromScratchMock).toHaveBeenCalledWith("/repos/new-project");
    });
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(addProjectMock).not.toHaveBeenCalled();
  });

  test("keeps the scratch dialog open and propagates creation errors", async () => {
    createProjectFromScratchMock.mockRejectedValueOnce(new Error("remote creation failed"));
    const logs = captureLogs();

    try {
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.click(screen.getByTitle("Add project"));
      fireEvent.mouseDown(await screen.findByRole("tab", { name: "Create new" }), { button: 0 });
      fireEvent.change(screen.getByLabelText(/Project path/i), {
        target: { value: "/repos/new-project" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create project" }));

      expect((await screen.findByRole("alert")).textContent).toContain("remote creation failed");
      expect(createProjectFromScratchMock).toHaveBeenCalledWith("/repos/new-project");
      expect(screen.getByRole("heading", { name: "Add project" })).toBeTruthy();
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.sidebar",
          event: "project.create-failed",
          fields: expect.objectContaining({
            error: expect.objectContaining({ message: "remote creation failed" }),
          }),
        }),
      );
    } finally {
      logs.restore();
    }
  });

  test("opens repository settings from the project context menu", async () => {
    renderInAppCommandScope(<HierarchicalSidebar />);
    const projectButton = screen.getByRole("button", { name: /^Project One/i });

    fireEvent.contextMenu(projectButton);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Repository settings" }));

    // The loading overlay stands in at once, though it shows only for a load
    // slower than its delay (plan item 1001).
    expect(screen.getByTestId("lazy-dialog-loading")).toBeTruthy();
    // The dialog is a lazily imported chunk now, so resolving it is a real
    // async boundary rather than a render tick. The default 1s waitFor is not
    // enough headroom for that under a loaded parallel suite.
    await waitFor(
      () => {
        expect(
          screen.queryByLabelText("Name") || screen.queryByTestId("settings-layout"),
        ).toBeTruthy();
      },
      { timeout: 3_000 },
    );
  });

  test("forwards project changes through the project hook contract", async () => {
    const handler = createProjectUpdateHandler(updateProjectMock);
    const updatedProject = { ...project, name: "Renamed Project" };

    await handler(updatedProject);

    expect(updateProjectMock).toHaveBeenCalledWith(updatedProject);
  });

  test("deletes a project through its confirmation dialog", async () => {
    environmentsValue = [{ ...createdEnvironment, id: "env-1", name: "Environment One" }];
    renderInAppCommandScope(<HierarchicalSidebar />);

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Project One/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete project" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

    await waitFor(() => {
      expect(deleteEnvironmentMock).toHaveBeenCalledWith("env-1");
      expect(removeProjectMock).toHaveBeenCalledWith("project-1");
    });
  });

  test("keeps project deletion available for retry when an environment cannot be deleted", async () => {
    environmentsValue = [{ ...createdEnvironment, id: "env-1", name: "Environment One" }];
    deleteEnvironmentMock.mockImplementationOnce(async () => {
      throw new Error("delete failed");
    });
    const logs = captureLogs();

    try {
      renderInAppCommandScope(<HierarchicalSidebar />);
      fireEvent.contextMenu(screen.getByRole("button", { name: /^Project One/i }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Delete project" }));
      fireEvent.click(await screen.findByRole("button", { name: "Delete" }));

      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.sidebar",
            event: "project.delete-failed",
            fields: expect.objectContaining({
              projectId: "project-1",
            }),
          }),
        ),
      );
      expect(removeProjectMock).not.toHaveBeenCalled();
      expect(screen.getByRole("alertdialog")).toBeTruthy();
    } finally {
      logs.restore();
    }
  });

  test("routes project and environment drag events and ignores cancelled drops", async () => {
    const secondProject = { ...project, id: "project-2", name: "Project Two", order: 1 };
    projectsValue = [project, secondProject];
    environmentsValue = [
      { ...createdEnvironment, id: "env-1", order: 0 },
      { ...createdEnvironment, id: "env-2", order: 1 },
    ];
    renderInAppCommandScope(<HierarchicalSidebar />);

    act(() => {
      currentDndContextProps().onDragStart?.({ active: { id: "project-1" } } as DragStartEvent);
    });
    await act(async () => {
      currentDndContextProps().onDragEnd?.({
        active: { id: "project-1" },
        over: { id: "project-2" },
      } as DragEndEvent);
      await Promise.resolve();
    });
    expect(arrangeProjectsMock).toHaveBeenCalledWith({
      kind: "move",
      activeId: "project-1",
      overId: "project-2",
    });

    act(() => {
      currentDndContextProps().onDragStart?.({ active: { id: "env-1" } } as DragStartEvent);
    });
    await act(async () => {
      currentDndContextProps().onDragEnd?.({
        active: { id: "env-1" },
        over: { id: "env-2" },
      } as DragEndEvent);
      await Promise.resolve();
    });
    expect(reorderEnvironmentsMock).toHaveBeenCalledWith("project-1", ["env-2", "env-1"]);

    arrangeProjectsMock.mockClear();
    reorderEnvironmentsMock.mockClear();
    act(() => {
      currentDndContextProps().onDragStart?.({ active: { id: "env-1" } } as DragStartEvent);
    });
    act(() => {
      currentDndContextProps().onDragEnd?.({ active: { id: "env-1" }, over: null } as DragEndEvent);
    });
    expect(arrangeProjectsMock).not.toHaveBeenCalled();
    expect(reorderEnvironmentsMock).not.toHaveBeenCalled();
  });

  test("reports reorder persistence failures without leaking a rejected event promise", async () => {
    projectsValue = [project, { ...project, id: "project-2", name: "Project Two", order: 1 }];
    arrangeProjectsMock.mockImplementationOnce(async () => {
      throw new Error("reorder failed");
    });
    const logs = captureLogs();

    try {
      renderInAppCommandScope(<HierarchicalSidebar />);
      act(() => {
        currentDndContextProps().onDragStart?.({ active: { id: "project-1" } } as DragStartEvent);
      });
      await act(async () => {
        currentDndContextProps().onDragEnd?.({
          active: { id: "project-1" },
          over: { id: "project-2" },
        } as DragEndEvent);
        await Promise.resolve();
      });

      await waitFor(() =>
        expect(logs.records()).toContainEqual(
          expect.objectContaining({
            level: "error",
            area: "web.sidebar",
            event: "reorder.persist-failed",
            fields: expect.objectContaining({
              error: expect.objectContaining({ message: "reorder failed" }),
            }),
          }),
        ),
      );
    } finally {
      logs.restore();
    }
  });

  test("resolves every selection modifier and fallback branch", () => {
    const orderedIds = ["env-1", "env-2", "env-3"];
    expect(resolveSidebarSelection("missing", { shiftKey: true }, orderedIds, "env-1", [])).toEqual(
      {
        type: "toggle",
        environmentId: "missing",
      },
    );
    expect(resolveSidebarSelection("env-2", { shiftKey: true }, orderedIds, null, [])).toEqual({
      type: "range",
      ids: ["env-2"],
    });
    expect(
      resolveSidebarSelection("env-3", { shiftKey: true }, orderedIds, null, ["env-1"]),
    ).toEqual({
      type: "range",
      ids: ["env-1", "env-2", "env-3"],
    });
    expect(
      resolveSidebarSelection("env-2", { shiftKey: true }, orderedIds, "missing", ["env-1"]),
    ).toEqual({
      type: "range",
      ids: ["env-2"],
    });
    expect(
      resolveSidebarSelection("env-1", { shiftKey: true, metaKey: true }, orderedIds, "env-3", []),
    ).toEqual({
      type: "range",
      ids: ["env-1", "env-2", "env-3"],
    });
    expect(resolveSidebarSelection("env-2", { metaKey: true }, orderedIds, null, [])).toEqual({
      type: "toggle",
      environmentId: "env-2",
    });
    expect(resolveSidebarSelection("env-2", {}, orderedIds, null, [])).toEqual({
      type: "single",
      environmentId: "env-2",
    });
  });

  test("resolves project and same-project environment reorder operations", () => {
    expect(resolveSidebarReorder("project-1", "project-2", "project", [project], [])).toBeNull();

    const first = { ...createdEnvironment, id: "env-1", order: 0 };
    const second = { ...createdEnvironment, id: "env-2", order: 1 };
    const other = { ...createdEnvironment, id: "env-3", projectId: "project-2", order: 0 };
    expect(
      resolveSidebarReorder("env-1", "env-2", "environment", [project], [first, second, other]),
    ).toEqual({
      type: "environment",
      projectId: "project-1",
      ids: ["env-2", "env-1"],
    });
    expect(
      resolveSidebarReorder("env-1", "env-3", "environment", [project], [first, second, other]),
    ).toBeNull();
    expect(
      resolveSidebarReorder("missing", "env-2", "environment", [project], [first, second]),
    ).toBeNull();
    expect(
      resolveSidebarReorder("env-1", "missing", "environment", [project], [first, second]),
    ).toBeNull();
    expect(resolveSidebarReorder("project-1", "project-1", "project", [project], [])).toBeNull();
    expect(resolveSidebarReorder("project-1", "project-2", null, [project], [])).toBeNull();
  });

  test("project teardown includes a home from the latest store when the sidebar snapshot is stale", async () => {
    const home = { ...createdEnvironment, id: "new-home", projectHome: true };
    appCommandStore(environmentStore).setState({ environments: [home] });
    await deleteProjectAndEnvironments(
      project.id,
      [createdEnvironment],
      deleteEnvironmentMock,
      removeProjectMock,
      appCommandScope(),
    );
    expect(deleteEnvironmentMock.mock.calls.map(([id]) => id)).toEqual([
      createdEnvironment.id,
      home.id,
    ]);
    expect(removeProjectMock).toHaveBeenCalledWith(project.id);
  });

  test("project teardown fences activation and deletes a home admitted before teardown", async () => {
    const { ensureProjectHomeInStore } = await import("@/hooks/useFilesPanel");
    const { useProjectHomeActivation } = await import("@/hooks/useProjectHomeActivation");
    const { renderHookInAppCommandScope } = await import("@/test/render-in-node-scope");
    let resolve!: (home: Environment) => void;
    ensureProjectHomeMock.mockImplementationOnce(
      () =>
        new Promise<Environment>((done) => {
          resolve = done;
        }),
    );
    appCommandStore(projectStore).setState({ projects: [{ ...project, localPath: "/checkout" }] });
    appCommandStore(uiStore).setState({
      selectedProjectId: project.id,
      selectedEnvironmentId: createdEnvironment.id,
    });
    const pending = ensureProjectHomeInStore(project.id);
    renderHookInAppCommandScope(() => useProjectHomeActivation());
    const deleting = deleteProjectAndEnvironments(
      project.id,
      [createdEnvironment],
      deleteEnvironmentMock,
      removeProjectMock,
      appCommandScope(),
    );
    expect(appCommandStore(uiStore).getState().selectedProjectId).toBeNull();
    act(() => appCommandStore(uiStore).getState().selectProject(project.id));
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
    await expect(ensureProjectHomeInStore(project.id)).rejects.toThrow("being deleted");
    const admittedHome = {
      ...createdEnvironment,
      id: "home",
      name: "project-home",
      projectHome: true,
    };
    await act(async () => {
      resolve(admittedHome);
      await pending;
      await deleting;
    });
    expect(deleteEnvironmentMock.mock.calls.map(([id]) => id)).toEqual([
      createdEnvironment.id,
      "home",
    ]);
    expect(appCommandStore(environmentStore).getState().environments).toEqual([]);
    expect(removeProjectMock).toHaveBeenCalledTimes(1);
    expect(appCommandStore(projectStore).getState().deletingProjects.size).toBe(0);
  });

  test("hidden homes keep project attention and activity routes without inflating environment rows or search", async () => {
    const home = {
      ...createdEnvironment,
      id: "home",
      name: "project-home",
      projectHome: true,
      hasUnreadWork: true,
      agentActivityState: "waiting" as const,
      agentActivityUpdatedAt: new Date(Date.now() - 1000).toISOString(),
    };
    environmentsValue = [home, createdEnvironment];
    appCommandStore(uiStore).setState({
      selectedProjectId: project.id,
      selectedEnvironmentId: home.id,
      projectBoardTab: "home",
    });
    const view = renderInAppCommandScope(<HierarchicalSidebar />);
    expect(screen.queryByText("project-home") === null).toBe(true);
    const projectButton = screen.getByRole("button", { name: /Project One 1/ });
    expect(projectButton.getAttribute("aria-current")).toBe("page");
    fireEvent.click(projectButton);
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
    fireEvent.click(screen.getByRole("button", { name: "Project One home needs attention" }));
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("home");
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("home");
    act(() => useUIChromeStore.getState().setEnvironmentSortMode("activity"));
    expect(screen.getByLabelText("1 environment")).toBeTruthy();
    expect(screen.getByLabelText("1 waiting environment")).toBeTruthy();
    const activityHome = screen.getByRole("button", { name: "Project One home needs attention" });
    expect(within(activityHome).getByText("Project One home — needs attention")).toBeTruthy();
    const homeBell = activityHome.querySelector("svg");
    expect(homeBell?.classList.contains("fill-amber-400/20")).toBe(true);
    expect(homeBell?.classList.contains("text-amber-400")).toBe(true);
    fireEvent.click(activityHome);
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("home");
    environmentsValue = [
      { ...home, hasUnreadWork: false, agentActivityState: "working" },
      createdEnvironment,
    ];
    view.rerender(<HierarchicalSidebar />);
    expect(screen.getByRole("button", { name: "Project One home working" })).toBeTruthy();
    environmentsValue = [
      { ...home, hasUnreadWork: false, agentActivityState: "idle" },
      createdEnvironment,
    ];
    view.rerender(<HierarchicalSidebar />);
    expect(screen.queryByRole("button", { name: /Project One home/i }) === null).toBe(true);
    const zeroCounter = screen.getByLabelText("0 waiting environments");
    expect(within(zeroCounter).getByText("0")).toBeTruthy();
    expect(zeroCounter.classList.contains("text-muted-foreground")).toBe(true);
    const zeroBell = zeroCounter.querySelector("svg");
    expect(zeroBell?.classList.contains("fill-amber-400/20")).toBe(true);
    expect(zeroBell?.classList.contains("text-amber-400")).toBe(true);
    environmentsValue = [{ ...home, hasUnreadWork: false }, createdEnvironment];
    view.rerender(<HierarchicalSidebar />);
    const waitingBell = screen.getByLabelText("1 waiting environment").querySelector("svg");
    expect(waitingBell?.classList.contains("fill-amber-400/20")).toBe(true);
    expect(waitingBell?.classList.contains("text-amber-400")).toBe(true);
  });

  test("search excludes hidden homes and project deletion still includes them", async () => {
    const home = { ...createdEnvironment, id: "home", name: "project-home", projectHome: true };
    environmentsValue = [home, createdEnvironment];
    renderInAppCommandScope(<HierarchicalSidebar />);
    fireEvent.click(screen.getByRole("button", { name: "Search projects and environments" }));
    // The palette's code loads on its first open (plan item 2003).
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "project-home" } });
    expect(screen.queryByRole("option") === null).toBe(true);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    fireEvent.contextMenu(screen.getByRole("button", { name: "Project One 1" }));
    fireEvent.click(screen.getByText("Delete project"));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(removeProjectMock).toHaveBeenCalledWith(project.id));
    expect(deleteEnvironmentMock.mock.calls.map(([id]) => id)).toEqual([
      home.id,
      createdEnvironment.id,
    ]);
  });

  test("project row returns to the project's last tab; Open board opens its coordinator", () => {
    projectsValue = [project, { ...project, id: "project-2", name: "Project Two", order: 1 }];
    act(() => appCommandStore(uiStore).setState({ projectBoardTabs: [] }));
    renderInAppCommandScope(<HierarchicalSidebar />);
    for (const name of ["Project One", "Project Two"]) {
      act(() => appCommandStore(uiStore).setState({ projectBoardTab: "home" }));
      const row = screen.getByRole("button", { name });
      // A project not left on any tab yet opens on its coordinator.
      fireEvent.click(row);
      expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
      act(() => appCommandStore(uiStore).getState().setProjectBoardTab("kanban"));
      fireEvent.click(row);
      expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("kanban");
      fireEvent.contextMenu(row);
      fireEvent.click(screen.getByText("Open board"));
      expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
    }
    // Each project kept its own last tab.
    fireEvent.click(screen.getByRole("button", { name: "Project One" }));
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
    act(() => appCommandStore(uiStore).getState().setProjectBoardTab("notes"));
    fireEvent.click(screen.getByRole("button", { name: "Project Two" }));
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("coordinator");
    fireEvent.click(screen.getByRole("button", { name: "Project One" }));
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("notes");
  });

  test("deletes a project only after every environment succeeds", async () => {
    const environments = [
      { ...createdEnvironment, id: "env-1", name: "First" },
      { ...createdEnvironment, id: "env-2", name: "Second" },
    ];
    await deleteProjectAndEnvironments(
      "project-1",
      environments,
      deleteEnvironmentMock,
      removeProjectMock,
      appCommandScope(),
    );
    expect(deleteEnvironmentMock.mock.calls.map(([id]) => id)).toEqual(["env-1", "env-2"]);
    expect(removeProjectMock).toHaveBeenCalledWith("project-1");

    deleteEnvironmentMock.mockClear();
    removeProjectMock.mockClear();
    deleteEnvironmentMock.mockImplementationOnce(async () => {
      throw new Error("delete failed");
    });
    await expect(
      deleteProjectAndEnvironments(
        "project-1",
        environments,
        deleteEnvironmentMock,
        removeProjectMock,
        appCommandScope(),
      ),
    ).rejects.toThrow("Failed to delete some environments: First");
    expect(deleteEnvironmentMock).toHaveBeenCalledTimes(2);
    expect(removeProjectMock).not.toHaveBeenCalled();
  });

  test("removes empty projects and propagates project removal failures", async () => {
    await deleteProjectAndEnvironments(
      "project-1",
      [],
      deleteEnvironmentMock,
      removeProjectMock,
      appCommandScope(),
    );
    expect(deleteEnvironmentMock).not.toHaveBeenCalled();
    expect(removeProjectMock).toHaveBeenCalledWith("project-1");

    removeProjectMock.mockClear();
    removeProjectMock.mockImplementationOnce(async () => {
      throw new Error("remove failed");
    });
    await expect(
      deleteProjectAndEnvironments(
        "project-1",
        [],
        deleteEnvironmentMock,
        removeProjectMock,
        appCommandScope(),
      ),
    ).rejects.toThrow("remove failed");
  });

  test("reports every environment that fails before preserving the project", async () => {
    const environments = [
      { ...createdEnvironment, id: "env-1", name: "First" },
      { ...createdEnvironment, id: "env-2", name: "Second" },
    ];
    deleteEnvironmentMock.mockImplementationOnce(async () => {
      throw new Error("first failed");
    });
    deleteEnvironmentMock.mockImplementationOnce(async () => {
      throw new Error("second failed");
    });
    const logs = captureLogs();

    try {
      await expect(
        deleteProjectAndEnvironments(
          "project-1",
          environments,
          deleteEnvironmentMock,
          removeProjectMock,
          appCommandScope(),
        ),
      ).rejects.toThrow("Failed to delete some environments: First, Second");
      expect(deleteEnvironmentMock).toHaveBeenCalledTimes(2);
      expect(removeProjectMock).not.toHaveBeenCalled();
      expect(logs.records()).toContainEqual(
        expect.objectContaining({
          level: "error",
          area: "web.sidebar",
          event: "environment.delete-failed",
          fields: expect.objectContaining({
            environmentId: "env-1",
            error: expect.objectContaining({ message: "first failed" }),
          }),
        }),
      );
      expect(logs.lines.join("\n")).not.toContain("First");
    } finally {
      logs.restore();
    }
  });

  describe("project folders", () => {
    const secondProject: Project = {
      ...project,
      id: "project-2",
      name: "Project Two",
      gitUrl: "https://github.com/acme/project-two.git",
      order: 1,
    };

    test("files a project into a newly named folder from its context menu", async () => {
      projectsValue = [project, secondProject];
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.contextMenu(screen.getByRole("button", { name: /^Project One/i }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Add to Folder" }));

      const input = await screen.findByLabelText("Folder name");
      fireEvent.change(input, { target: { value: "  Work  " } });
      fireEvent.click(screen.getByRole("button", { name: "Add to Folder" }));

      await waitFor(() =>
        expect(arrangeProjectsMock).toHaveBeenCalledWith({
          kind: "add-to-folder",
          projectId: "project-1",
          folder: "Work",
        }),
      );
    });

    test("offers an existing folder and adds the project to it rather than making a second one", async () => {
      projectsValue = [{ ...project, folder: "Work" }, secondProject];
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.contextMenu(screen.getByRole("button", { name: /^Project Two/i }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Add to Folder" }));

      // The suggestion carries the existing spelling, which is what makes a
      // differently-cased entry join rather than create.
      fireEvent.click(await screen.findByRole("button", { name: "Work" }));
      fireEvent.click(screen.getByRole("button", { name: "Add to Folder" }));

      await waitFor(() =>
        expect(arrangeProjectsMock).toHaveBeenCalledWith({
          kind: "add-to-folder",
          projectId: "project-2",
          folder: "Work",
        }),
      );
    });

    test("renders a folder around its members and nothing around the rest", async () => {
      projectsValue = [{ ...project, folder: "Work" }, secondProject];
      renderInAppCommandScope(<HierarchicalSidebar />);

      const folderHeader = await screen.findByTitle("Collapse folder Work");
      expect(folderHeader.getAttribute("aria-expanded")).toBe("true");
      const folderContent = document.querySelector('[data-project-folder-content="Work"]');
      expect(folderContent?.textContent).toContain("Project One");
      expect(folderContent?.textContent).not.toContain("Project Two");
      expect(screen.getByRole("button", { name: /^Project Two/i })).toBeTruthy();
    });

    test("clicking the folder name contracts it, hiding its contents, and expands it again", async () => {
      projectsValue = [{ ...project, folder: "Work" }, secondProject];
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.click(await screen.findByTitle("Collapse folder Work"));

      const collapsed = await screen.findByTitle("Expand folder Work");
      expect(collapsed.getAttribute("aria-expanded")).toBe("false");
      expect(appCommandStore(uiStore).getState().collapsedProjectFolders).toEqual(["Work"]);
      expect(document.querySelector('[data-project-folder-content="Work"]') === null).toBe(true);
      expect(screen.queryByRole("button", { name: /^Project One/i }) === null).toBe(true);
      // The folder outside it is unaffected.
      expect(screen.getByRole("button", { name: /^Project Two/i })).toBeTruthy();

      fireEvent.click(collapsed);
      expect(await screen.findByTitle("Collapse folder Work")).toBeTruthy();
      expect(screen.getByRole("button", { name: /^Project One/i })).toBeTruthy();
      expect(appCommandStore(uiStore).getState().collapsedProjectFolders).toEqual([]);
    });

    test("the folder chevron toggles collapse without the drag handle intercepting the key", async () => {
      projectsValue = [{ ...project, folder: "Work" }, secondProject];
      renderInAppCommandScope(<HierarchicalSidebar />);

      // The name is also the drag handle: dnd-kit's keyboard sensor owns Enter
      // and Space there, so the chevron is the only control a keyboard user can
      // collapse the folder with.
      const chevron = await screen.findByRole("button", { name: "Collapse folder Work" });
      fireEvent.click(chevron);
      expect(appCommandStore(uiStore).getState().collapsedProjectFolders).toEqual(["Work"]);

      fireEvent.click(await screen.findByRole("button", { name: "Expand folder Work" }));
      expect(appCommandStore(uiStore).getState().collapsedProjectFolders).toEqual([]);
    });

    test("dropping a project on a folder header moves it into that folder", async () => {
      projectsValue = [{ ...project, folder: "Work" }, secondProject];
      renderInAppCommandScope(<HierarchicalSidebar />);

      act(() => {
        currentDndContextProps().onDragStart?.({
          active: { id: "project-2" },
        } as DragStartEvent);
      });
      await act(async () => {
        currentDndContextProps().onDragEnd?.({
          active: { id: "project-2" },
          over: { id: "project-folder:work" },
        } as DragEndEvent);
        await Promise.resolve();
      });

      expect(arrangeProjectsMock).toHaveBeenCalledWith({
        kind: "move",
        activeId: "project-2",
        overId: "project-folder:work",
      });
    });

    test("dragging the folder itself moves the whole group without changing membership", async () => {
      projectsValue = [{ ...project, folder: "Work" }, secondProject];
      renderInAppCommandScope(<HierarchicalSidebar />);

      act(() => {
        currentDndContextProps().onDragStart?.({
          active: { id: "project-folder:work" },
        } as DragStartEvent);
      });
      await act(async () => {
        currentDndContextProps().onDragEnd?.({
          active: { id: "project-folder:work" },
          over: { id: "project-2" },
        } as DragEndEvent);
        await Promise.resolve();
      });

      expect(arrangeProjectsMock).toHaveBeenCalledWith({
        kind: "move",
        activeId: "project-folder:work",
        overId: "project-2",
      });
    });

    test("only a foldered project offers to leave its folder", async () => {
      projectsValue = [{ ...project, folder: "Work" }, secondProject];
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.contextMenu(screen.getByRole("button", { name: /^Project Two/i }));
      expect(await screen.findByRole("menuitem", { name: "Add to Folder" })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: "Remove from Folder" }) === null).toBe(true);
      fireEvent.keyDown(document.body, { key: "Escape" });

      fireEvent.contextMenu(screen.getByRole("button", { name: /^Project One/i }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove from Folder" }));

      await waitFor(() =>
        expect(arrangeProjectsMock).toHaveBeenCalledWith({
          kind: "remove-from-folder",
          projectId: "project-1",
        }),
      );
    });

    test("removing the folder returns every member to the root", async () => {
      projectsValue = [
        { ...project, folder: "Work" },
        { ...secondProject, folder: "Work" },
      ];
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.contextMenu(await screen.findByTitle("Collapse folder Work"));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove folder" }));

      await waitFor(() =>
        expect(arrangeProjectsMock).toHaveBeenCalledWith({
          kind: "ungroup-folder",
          folder: "Work",
        }),
      );
    });

    test("sorts a folder's projects alphabetically from its context menu", async () => {
      projectsValue = [
        { ...project, id: "project-zulu", name: "Zulu", folder: "Work", order: 0 },
        { ...secondProject, id: "project-alpha", name: "alpha", folder: "Work", order: 1 },
        { ...project, id: "project-outside", name: "Outside", order: 2 },
      ];
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.contextMenu(await screen.findByTitle("Collapse folder Work"));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Sort" }));

      await waitFor(() =>
        expect(arrangeProjectsMock).toHaveBeenCalledWith({
          kind: "sort-folder",
          folder: "Work",
        }),
      );
    });

    test("sorts a collapsed folder without expanding it", async () => {
      projectsValue = [
        { ...project, id: "project-zulu", name: "Zulu", folder: "Work", order: 0 },
        { ...secondProject, id: "project-alpha", name: "Alpha", folder: "Work", order: 1 },
      ];
      appCommandStore(uiStore).setState({ collapsedProjectFolders: ["Work"] });
      renderInAppCommandScope(<HierarchicalSidebar />);

      expect(screen.queryByRole("button", { name: /^Zulu/i }) === null).toBe(true);
      fireEvent.contextMenu(await screen.findByTitle("Expand folder Work"));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Sort" }));

      await waitFor(() =>
        expect(arrangeProjectsMock).toHaveBeenCalledWith({
          kind: "sort-folder",
          folder: "Work",
        }),
      );
      expect(appCommandStore(uiStore).getState().collapsedProjectFolders).toEqual(["Work"]);
      expect(screen.getByTitle("Expand folder Work")).toBeTruthy();
    });

    test("reports folder sort failures without leaking a rejected event promise", async () => {
      projectsValue = [
        { ...project, id: "project-zulu", name: "Zulu", folder: "Work", order: 0 },
        { ...secondProject, id: "project-alpha", name: "Alpha", folder: "Work", order: 1 },
      ];
      arrangeProjectsMock.mockRejectedValueOnce(new Error("sort failed"));
      const logs = captureLogs();

      try {
        renderInAppCommandScope(<HierarchicalSidebar />);
        fireEvent.contextMenu(await screen.findByTitle("Collapse folder Work"));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Sort" }));

        await waitFor(() =>
          expect(logs.records()).toContainEqual(
            expect.objectContaining({
              level: "error",
              area: "web.sidebar",
              event: "folder.sort-failed",
              fields: expect.objectContaining({
                error: expect.objectContaining({ message: "sort failed" }),
              }),
            }),
          ),
        );
      } finally {
        logs.restore();
      }
    });

    test("renaming a folder rewrites every member", async () => {
      projectsValue = [
        { ...project, folder: "Work" },
        { ...secondProject, folder: "Work" },
      ];
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.contextMenu(await screen.findByTitle("Collapse folder Work"));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename folder" }));

      const input = await screen.findByLabelText("Rename folder Work");
      fireEvent.change(input, { target: { value: "Personal" } });
      fireEvent.click(screen.getByRole("button", { name: "Rename" }));

      await waitFor(() =>
        expect(arrangeProjectsMock).toHaveBeenCalledWith({
          kind: "rename-folder",
          folder: "Work",
          name: "Personal",
        }),
      );
    });

    test("renaming a collapsed folder keeps it collapsed under the name that was stored", async () => {
      projectsValue = [
        { ...project, folder: "Work" },
        { ...secondProject, folder: "Work" },
      ];
      appCommandStore(uiStore).setState({ collapsedProjectFolders: ["Work"] });
      renderInAppCommandScope(<HierarchicalSidebar />);

      fireEvent.contextMenu(await screen.findByTitle("Expand folder Work"));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Rename folder" }));

      const input = await screen.findByLabelText("Rename folder Work");
      // The stored name is the normalized one, so the collapse entry has to be
      // recorded against "Team Work" rather than the typed double space.
      fireEvent.change(input, { target: { value: "Team  Work" } });
      fireEvent.click(screen.getByRole("button", { name: "Rename" }));

      await waitFor(() =>
        expect(arrangeProjectsMock).toHaveBeenCalledWith({
          kind: "rename-folder",
          folder: "Work",
          name: "Team  Work",
        }),
      );
      await waitFor(() =>
        expect(appCommandStore(uiStore).getState().collapsedProjectFolders).toEqual(["Team Work"]),
      );
    });

    test("shift-range selection skips environments hidden inside a collapsed folder", async () => {
      projectsValue = [{ ...project, folder: "Work" }, secondProject];
      environmentsValue = [
        {
          ...createdEnvironment,
          id: "env-1",
          projectId: "project-1",
          name: "Environment One",
          order: 0,
        },
        {
          ...createdEnvironment,
          id: "env-2",
          projectId: "project-2",
          name: "Environment Two",
          order: 0,
        },
      ];
      appCommandStore(uiStore).setState({
        collapsedProjectFolders: ["Work"],
        selectedEnvironmentId: "env-1",
      });
      renderInAppCommandScope(<HierarchicalSidebar />);

      // "Environment One" lives inside the collapsed folder and is not on
      // screen, so the range anchored on it cannot run through it.
      expect(screen.queryByRole("button", { name: "Environment One" }) === null).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Environment Two" }), { shiftKey: true });

      expect(appCommandStore(uiStore).getState().selectedEnvironmentIds).toEqual(["env-2"]);
    });
  });
});

// The selectable project header is the nearest ancestor div carrying the
// group/project marker class used for the selected/hover treatment.
function getProjectHeader(projectButton: HTMLElement): HTMLElement {
  let node: HTMLElement | null = projectButton.parentElement;
  while (node && !node.className.includes("group/project")) {
    node = node.parentElement;
  }
  if (!node) {
    throw new Error("Could not locate project header element");
  }
  return node;
}

function currentDndContextProps(): DndContextProps {
  if (!dndContextProps) {
    throw new Error("DndContext was not rendered");
  }
  return dndContextProps;
}
