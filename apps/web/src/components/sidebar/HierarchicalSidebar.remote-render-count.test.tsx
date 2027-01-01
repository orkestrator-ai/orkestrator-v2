/**
 * The active counts of the multi-machine lists follow every environment, but
 * a change to one environment draws no other row, whichever machine either is
 * on. Rows are counted where both kinds meet, at `EnvironmentRow`: a render of
 * `EnvironmentItem` or `RemoteEnvironmentItem` renders it. The single-machine
 * lists are counted in `HierarchicalSidebar.render-count.test.tsx`.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { environmentKey, environmentRef, type BackendId } from "@orkestrator/protocol/federation";
import * as realEnvironmentRow from "@/components/environments/EnvironmentRow";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { portalStore } from "@/lib/portal/portal-store";
import { environmentStore, projectStore, uiStore } from "@/stores";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import {
  claimSidebarAction,
  releaseSidebarAction,
  useSidebarActionStore,
} from "@/stores/sidebarActionStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import { appCommandStore } from "@/test/app-command-store";
import {
  connectionList,
  installDesktopFake,
  remoteConnection,
  uninstallDesktopFake,
} from "@/test/federation-desktop-fake";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment, Project } from "@/types";

const realEnvironmentRowSnapshot = { ...realEnvironmentRow };
const RealEnvironmentRow = realEnvironmentRow.EnvironmentRow;
const rowRenders = new Map<string, number>();

mock.module("@/components/environments/EnvironmentRow", () => ({
  ...realEnvironmentRowSnapshot,
  EnvironmentRow: function CountedEnvironmentRow(props: ComponentProps<typeof RealEnvironmentRow>) {
    const id = props.facts.environmentId;
    rowRenders.set(id, (rowRenders.get(id) ?? 0) + 1);
    return <RealEnvironmentRow {...props} />;
  },
}));

afterAll(() => {
  mock.module("@/components/environments/EnvironmentRow", () => realEnvironmentRowSnapshot);
});

const { HierarchicalSidebar } = await import("./HierarchicalSidebar");

const initialView = useMachineViewStore.getState();
const initialUI = appCommandStore(uiStore).getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialEnvironments = appCommandStore(environmentStore).getState();
const initialActivity = appCommandStore(agentActivityStore).getState();
const initialRemote = useRemoteWorkspaceStore.getState();
const initialChrome = useUIChromeStore.getState();

beforeEach(() => {
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  uninstallDesktopFake();
  rowRenders.clear();
  useSidebarActionStore.setState({ pending: new Set() });
  useMachineViewStore.setState(initialView, true);
  appCommandStore(uiStore).setState(initialUI, true);
  appCommandStore(projectStore).setState(initialProjects, true);
  appCommandStore(environmentStore).setState(initialEnvironments, true);
  appCommandStore(agentActivityStore).setState(initialActivity, true);
  useRemoteWorkspaceStore.setState(initialRemote, true);
  useUIChromeStore.setState(initialChrome, true);
});

const GIT_URL = "git@github.com:acme/app.git";
const localProject = {
  id: "p1",
  name: "app",
  gitUrl: GIT_URL,
  localPath: "/work/app",
  addedAt: "2026-01-01T00:00:00.000Z",
  order: 0,
} as Project;

const localEnvironment = (id: string, order: number, activity: "working" | "idle") =>
  ({
    id,
    projectId: "p1",
    name: id,
    branch: id,
    containerId: null,
    environmentType: "local",
    status: "running",
    worktreePath: `/work/app/${id}`,
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    networkAccessMode: "restricted",
    order,
    agentActivityState: activity,
    agentActivityUpdatedAt: "2026-12-05T00:00:00Z",
  }) as Environment;

const leaf = (...environments: Array<[id: string, activity: "working" | "idle"]>) => ({
  projects: [{ id: "rp", name: "app", gitUrl: GIT_URL, order: 0 }],
  environments: {
    rp: environments.map(([id, activity]) => ({
      id,
      projectId: "rp",
      name: id,
      status: "running",
      environmentType: "local",
      agentActivityState: activity,
    })),
  },
});

/** Two of this window's environments, three on machine A and one on machine B; three work. */
async function renderFleet(sortMode: "project" | "activity") {
  const environments = [localEnvironment("l1", 0, "working"), localEnvironment("l2", 1, "idle")];
  installDesktopFake({
    list: connectionList([
      remoteConnection("a", "Machine A", "teal"),
      remoteConnection("b", "Machine B", "rose"),
    ]),
    datasets: {
      a: leaf(["a1", "working"], ["a2", "idle"], ["a3", "idle"]),
      b: leaf(["b1", "working"]),
    },
    respondPortal: (command) =>
      command === "get_projects"
        ? [localProject]
        : command === "get_environments" || command === "get_environment_snapshots"
          ? environments
          : command === "get_environment_diff_stats"
            ? { generation: "backend-1", revision: 1, entries: [] }
            : undefined,
  });
  appCommandStore(projectStore).getState().setProjects([localProject]);
  appCommandStore(environmentStore).getState().setEnvironments(environments);
  useMachineViewStore.setState({
    grouping: "repository",
    machineFilter: [],
    collapsedMachines: [],
    collapsedProjectKeys: [],
    collapsedFolderKeys: [],
    revealedProject: null,
    recentKeys: [],
  });
  useUIChromeStore.setState({ environmentSortMode: sortMode });
  renderInAppCommandScope(
    <FederationProvider>
      <HierarchicalSidebar />
    </FederationProvider>,
  );
}

const LIST = { project: "federated-repository-list", activity: "federated-activity-list" };

for (const sortMode of ["project", "activity"] as const) {
  test(`one environment's change updates the counts and draws no other row of any machine (${sortMode} mode)`, async () => {
    await renderFleet(sortMode);
    const counts = () => ({
      list: within(screen.getByTestId(LIST[sortMode])).getByText(/\d+\/\d+/).textContent,
      orkestrator: screen
        .getByRole("button", { name: "Orkestrator" })
        .getAttribute("aria-description"),
    });
    const active = (count: number) => ({
      list: sortMode === "project" ? `3 machines · ${count}/6 environments` : `${count}/6`,
      orkestrator: `3 machines, ${count} of 6 environments active`,
    });
    await waitFor(() => expect(counts()).toEqual(active(3)));
    expect([...rowRenders.keys()].sort()).toEqual(["a1", "a2", "a3", "b1", "l1", "l2"]);
    await act(async () => undefined);

    // Each change is applied and counted in one go, so no read that is still
    // settling can add a render of its own.
    const change = (id: string, count: number, apply: () => void) => {
      rowRenders.clear();
      act(apply);
      expect(counts()).toEqual(active(count));
      expect([...rowRenders.keys()].filter((drawn) => drawn !== id)).toEqual([]);
    };

    const a1 = environmentKey(environmentRef("bk_a" as BackendId, "a1"));
    change("a1", 2, () => void claimSidebarAction(a1));
    expect(rowRenders.has("a1")).toBe(true);
    change("a1", 3, () => releaseSidebarAction(a1));

    change("l1", 2, () => void claimSidebarAction("l1"));
    change("l1", 3, () => releaseSidebarAction("l1"));

    const report = (state: "working" | "idle", time: string) => () =>
      appCommandStore(agentActivityStore).setState((current) => ({
        containerStates: { ...current.containerStates, l1: state },
        containerStateUpdatedAt: { ...current.containerStateUpdatedAt, l1: time },
      }));
    change("l1", 2, report("idle", "2026-12-05T01:00:00Z"));
    change("l1", 3, report("working", "2026-12-05T02:00:00Z"));

    // A read of machine A brings new objects for all of its environments.
    change("a2", 4, () =>
      portalStore.store.setState((current) => ({
        nodes: current.nodes.map((node) => {
          if (node.nodeId !== "bk_a") return node;
          const read = structuredClone(node);
          return {
            ...read,
            loadedAt: 2,
            environments: read.environments.map((environment) =>
              environment.ref.environmentId === "a2"
                ? { ...environment, activity: "working" as const }
                : environment,
            ),
          };
        }),
      })),
    );
    expect(rowRenders.has("a2")).toBe(true);
  });
}
