import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { MobileAppShellLayout } from "@/components/layout/MobileAppShellLayout";
import { useProjectHomeActivation } from "@/hooks/useProjectHomeActivation";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { environmentStore, projectStore, uiStore, useEnvironmentStore, useUIStore } from "@/stores";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { selectOnNode } from "@/test/node-selection";
import { appCommandStore } from "@/test/app-command-store";
import type { Environment, Project } from "@/types";
import { HierarchicalSidebar } from "./HierarchicalSidebar";

const initialView = useMachineViewStore.getState();
const initialChrome = useUIChromeStore.getState();
const initialUI = appCommandStore(uiStore).getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialEnvironments = appCommandStore(environmentStore).getState();
const initialRemote = useRemoteWorkspaceStore.getState();

const localProject = {
  id: "local",
  name: "local-app",
  gitUrl: "git@github.com:acme/local-app.git",
  localPath: "/local",
  order: 0,
} as Project;
const localHome = {
  id: "local-home",
  projectId: localProject.id,
  name: "local-app Home",
  projectHome: true,
  environmentType: "local",
  status: "running",
  worktreePath: localProject.localPath,
} as Environment;

beforeEach(() => {
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
  useRemoteWorkspaceStore.setState({ active: null });
  appCommandStore(uiStore).setState({
    selectedProjectId: null,
    selectedEnvironmentId: null,
    recentProjectIds: [],
    collapsedProjects: [],
  });
  appCommandStore(projectStore).getState().setProjects([localProject]);
  appCommandStore(environmentStore).getState().setEnvironments([]);
  useUIChromeStore.setState({ environmentSortMode: "project" });
  useMachineViewStore.setState({
    grouping: "repository",
    machineFilter: [],
    collapsedMachines: [],
    collapsedProjectKeys: [],
    collapsedFolderKeys: [],
    openedRepository: null,
    revealedProject: null,
    recentKeys: [],
  });
});

afterEach(() => {
  cleanup();
  uninstallDesktopFake();
  act(() => getWindowScope().select(null));
  useMachineViewStore.setState(initialView, true);
  useUIChromeStore.setState(initialChrome, true);
  appCommandStore(uiStore).setState(initialUI, true);
  appCommandStore(projectStore).setState(initialProjects, true);
  appCommandStore(environmentStore).setState(initialEnvironments, true);
  useRemoteWorkspaceStore.setState(initialRemote, true);
});

/** The phone layout over the real selection, with the real sidebar in its drawer. */
function PhoneShell() {
  useProjectHomeActivation();
  const projectId = useUIStore((state) => state.selectedProjectId);
  const environmentId = useUIStore((state) => state.selectedEnvironmentId);
  const remote = useRemoteWorkspaceStore((state) => state.active);
  const localHomeSelected = useEnvironmentStore((state) =>
    state.environments.some((entry) => entry.id === environmentId && entry.projectHome === true),
  );
  return (
    <MobileAppShellLayout
      selectedNodeId={remote?.nodeId}
      selectedProjectId={remote ? remote.projectId : projectId}
      selectedEnvironmentId={remote ? remote.environmentId : environmentId}
      selectedEnvironmentIsHome={remote ? remote.projectHome === true : localHomeSelected}
      title="Workspace"
      filesPanelOpen={false}
      centralPanelStyle={{}}
      actionBar={null}
      agentInfoButton={null}
      filesPanel={null}
      onTitleBarMouseDown={() => {}}
      sidebar={<HierarchicalSidebar />}
    />
  );
}

/** By id: a menu or palette above the drawer hides it from role queries. */
const drawerOpen = () => document.getElementById("mobile-projects-drawer") !== null;

const clickHeading = (name: string | RegExp) => async () => {
  fireEvent.click(await screen.findByRole("button", { name }));
};
const openBoard = (name: string | RegExp) => async () => {
  fireEvent.contextMenu(await screen.findByRole("button", { name }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Open board" }));
};
const search = (query: string) => async () => {
  fireEvent.click(await screen.findByTestId("project-search-trigger"));
  const input = await screen.findByRole("combobox", { name: "Search projects and environments" });
  fireEvent.change(input, { target: { value: query } });
  fireEvent.click(
    await screen.findByRole("option", { name: new RegExp(`^${query}, project on `) }),
  );
};

const LOCAL_REPOSITORY = /^Open acme\/local-app on /;
const LEAF_REPOSITORY = "Open telegram-scraper on leaf";

for (const { control, machines, leaf, choose } of [
  { control: "project row", machines: 1, leaf: false, choose: clickHeading("local-app") },
  { control: "project row's Open board", machines: 1, leaf: false, choose: openBoard("local-app") },
  {
    control: "repository heading",
    machines: 2,
    leaf: false,
    choose: clickHeading(LOCAL_REPOSITORY),
  },
  {
    control: "repository heading's Open board",
    machines: 2,
    leaf: false,
    choose: openBoard(LOCAL_REPOSITORY),
  },
  { control: "search result", machines: 2, leaf: false, choose: search("local-app") },
  {
    control: "another machine's repository heading",
    machines: 2,
    leaf: true,
    choose: clickHeading(LEAF_REPOSITORY),
  },
  {
    control: "another machine's Open board",
    machines: 2,
    leaf: true,
    choose: openBoard(LEAF_REPOSITORY),
  },
  {
    control: "another machine's search result",
    machines: 2,
    leaf: true,
    choose: search("telegram-scraper"),
  },
]) {
  test(`choosing the project that is still loading again closes the phone's drawer (${control})`, async () => {
    const home = Promise.withResolvers<Environment>();
    let homeExists = false;
    installDesktopFake({
      list: connectionList(machines > 1 ? [remoteConnection("leaf", "leaf", "teal")] : []),
      datasets:
        machines > 1
          ? {
              leaf: {
                projects: [{ id: "tg", name: "telegram-scraper", order: 0 }],
                environments: {},
              },
            }
          : {},
      respondPortal: (command) => {
        if (command === "get_projects") return [localProject];
        if (command === "get_environments" || command === "get_environment_snapshots") {
          return homeExists ? [localHome] : [];
        }
        if (command === "ensure_project_home_environment") return home.promise;
        return undefined;
      },
    });
    /** The project on screen and its environment, on whichever machine it is. */
    const shown = () => {
      const remote = useRemoteWorkspaceStore.getState().active;
      if (remote) return [remote.projectId, remote.environmentId];
      const { selectedProjectId, selectedEnvironmentId } = appCommandStore(uiStore).getState();
      return [selectedProjectId, selectedEnvironmentId];
    };
    const projectId = leaf ? "tg" : localProject.id;
    const homeId = leaf ? "tg-home" : localHome.id;

    renderInAppCommandScope(
      <FederationProvider>
        <PhoneShell />
      </FederationProvider>,
    );
    expect(drawerOpen()).toBe(true);
    await choose();
    await waitFor(() => expect(drawerOpen()).toBe(false));

    fireEvent.click(await screen.findByRole("button", { name: "Open projects and environments" }));
    expect(drawerOpen()).toBe(true);
    await choose();
    await waitFor(() => expect(drawerOpen()).toBe(false));
    expect(shown()).toEqual([projectId, null]);

    // Its Home arriving leaves the drawer closed.
    await act(async () => {
      homeExists = true;
      if (leaf) {
        selectOnNode("bk_leaf", { projectId, environmentId: homeId, projectHome: true });
      } else {
        home.resolve(localHome);
      }
    });
    await waitFor(() => expect(shown()).toEqual([projectId, homeId]));
    expect(drawerOpen()).toBe(false);
  });
}
