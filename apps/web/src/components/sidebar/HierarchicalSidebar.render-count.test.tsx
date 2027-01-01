/**
 * Efficiency item 1004 (R-1, R-2): changing one field of one environment
 * re-renders that environment's row only, not every memoised row of the
 * sidebar. Rows are counted through a memoised wrapper around the real
 * `EnvironmentItem`, so the count follows the same prop comparison the real
 * row's `memo` makes.
 *
 * Efficiency item 3002 reports two of its captures from here: the field
 * change, and opening the sidebar's largest project.
 */
import { afterAll, afterEach, beforeEach, expect, type Mock, mock, test } from "bun:test";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { memo, Profiler, type ComponentProps } from "react";
import * as realEnvironmentItem from "@/components/environments/EnvironmentItem";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { useGlobalActivityMonitor } from "@/hooks/useGlobalActivityMonitor";
import { invoke } from "@/lib/native/backend";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { reportRenderCapture, resetRenderProbe } from "@/test/react-render-probe";
import { environmentStore, projectStore, uiStore } from "@/stores";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { environmentDiffStore } from "@/stores/environmentDiffStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import type { Environment, Project } from "@/types";

const realEnvironmentItemSnapshot = { ...realEnvironmentItem };
const RealEnvironmentItem = realEnvironmentItem.EnvironmentItem;
const rowRenders = new Map<string, number>();

mock.module("@/components/environments/EnvironmentItem", () => ({
  ...realEnvironmentItemSnapshot,
  EnvironmentItem: memo(function CountedEnvironmentItem(
    props: ComponentProps<typeof RealEnvironmentItem>,
  ) {
    rowRenders.set(props.environment.id, (rowRenders.get(props.environment.id) ?? 0) + 1);
    return <RealEnvironmentItem {...props} />;
  }),
}));

afterAll(() => {
  mock.module("@/components/environments/EnvironmentItem", () => realEnvironmentItemSnapshot);
});

const { HierarchicalSidebar } = await import("./HierarchicalSidebar");

const initialUI = appCommandStore(uiStore).getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialEnvironments = appCommandStore(environmentStore).getState();
const initialActivity = appCommandStore(agentActivityStore).getState();
const initialDiffs = appCommandStore(environmentDiffStore).getState();
const initialChrome = useUIChromeStore.getState();
const invokeMock = invoke as unknown as Mock<(command: string) => Promise<unknown>>;

beforeEach(() => {
  // The sidebar mirrors the backend's diff statistics. An unusable answer is
  // read again after 0.5 to 1 s, then 2 s and 4 s, and each retry changes the
  // view's status twice, so two more commits (flaky case 10552).
  invokeMock.mockImplementation(async (command) =>
    command === "get_environment_diff_stats"
      ? { generation: "backend-1", revision: 1, entries: [] }
      : undefined,
  );
});

afterEach(() => {
  cleanup();
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
  rowRenders.clear();
  appCommandStore(uiStore).setState(initialUI, true);
  appCommandStore(projectStore).setState(initialProjects, true);
  appCommandStore(environmentStore).setState(initialEnvironments, true);
  appCommandStore(environmentDiffStore).setState(initialDiffs, true);
  appCommandStore(agentActivityStore).setState(initialActivity, true);
  useUIChromeStore.setState(initialChrome, true);
});

const project: Project = {
  id: "p",
  name: "App",
  gitUrl: "https://github.com/acme/app.git",
  localPath: null,
  addedAt: "2026-12-05T00:00:00Z",
  order: 0,
};

function environment(index: number): Environment {
  return {
    id: `env-${index}`,
    projectId: "p",
    name: `Environment ${index}`,
    branch: `branch-${index}`,
    containerId: null,
    environmentType: "local",
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-12-05T00:00:00Z",
    networkAccessMode: "restricted",
    order: index,
    agentActivityState: index % 2 === 0 ? "working" : "idle",
    agentActivityUpdatedAt: `2026-12-05T00:0${index}:00Z`,
  };
}

/** The app runs the activity projection beside the sidebar (`useNodeWorkspaceServices`). */
function ActivityMonitor() {
  useGlobalActivityMonitor();
  return null;
}

const TEN = Array.from({ length: 10 }, (_, index) => environment(index));

/** The sidebar's own first reads are in, so nothing but the test changes it. */
async function sidebarSettled(rows: number): Promise<void> {
  await waitFor(() => {
    expect(rowRenders.size).toBe(rows);
    expect(appCommandStore(environmentDiffStore).getState().syncStatus).toBe("current");
  });
  await act(async () => undefined);
}

async function renderTenEnvironmentSidebar(sortMode: "project" | "activity") {
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
  appCommandStore(projectStore).setState({ projects: [project], hasLoaded: true });
  appCommandStore(environmentStore).setState({
    environments: TEN,
    deletingEnvironments: new Set(),
  });
  useUIChromeStore.setState({ environmentSortMode: sortMode });
  let commits = 0;
  renderInAppCommandScope(
    <FederationProvider>
      <ActivityMonitor />
      <Profiler id="sidebar" onRender={() => (commits += 1)}>
        <HierarchicalSidebar />
      </Profiler>
    </FederationProvider>,
  );
  await sidebarSettled(TEN.length);
  rowRenders.clear();
  commits = 0;
  resetRenderProbe();
  return { commits: () => commits };
}

function changeOneField() {
  act(() => {
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((entry) =>
        entry.id === "env-7" ? { ...entry, prState: "open" as const } : entry,
      ),
    }));
  });
}

for (const sortMode of ["project", "activity"] as const) {
  test(`one environment's field change re-renders only its row (${sortMode} mode)`, async () => {
    const sidebar = await renderTenEnvironmentSidebar(sortMode);
    expect(screen.getAllByText(/^Environment \d$/).length).toBeGreaterThanOrEqual(10);

    changeOneField();
    await act(async () => undefined);

    const unrelatedRowRenders = [...rowRenders]
      .filter(([id]) => id !== "env-7")
      .reduce((sum, [, count]) => sum + count, 0);
    // Recorded in efficiency item 1004's Notes
    // (`git show 57152c1e1:plans/efficiency/1004-shell-rerenders-and-polls.md`).
    process.stderr.write(
      `[1004 render-count] sidebar ${sortMode}: commits=${sidebar.commits()} ` +
        `changedRow=${rowRenders.get("env-7") ?? 0} unrelatedRows=${unrelatedRowRenders}\n`,
    );
    // Efficiency 3002, capture 2
    // (`git show 57152c1e1:plans/efficiency/3002-react-compiler-decision.md`).
    reportRenderCapture(`environment-field-sidebar-${sortMode}`, {
      commits: sidebar.commits(),
      changedRowRenders: rowRenders.get("env-7") ?? 0,
      unrelatedRowRenders,
    });
    expect(unrelatedRowRenders).toBe(0);
    expect(rowRenders.get("env-7")).toBe(1);
    expect(sidebar.commits()).toBe(1);
  });
}

for (const sortMode of ["project", "activity"] as const) {
  test(`an environment that stops working changes the counts and draws no other row (${sortMode} mode)`, async () => {
    const sidebar = await renderTenEnvironmentSidebar(sortMode);
    const orkestrator = screen.getByRole("button", { name: "Orkestrator" });
    const shown = () => ({
      list: screen.queryAllByText(/^\d+\/10$/).map((count) => count.textContent),
      orkestrator: orkestrator.getAttribute("aria-description"),
    });
    const counts = (active: number) => ({
      list: [`${active}/10`],
      orkestrator: expect.stringContaining(`${active} of `),
    });
    // The even ones work.
    expect(shown()).toEqual(counts(5));

    const report = (state: "working" | "idle", time: string) =>
      act(() => {
        appCommandStore(agentActivityStore).setState((current) => ({
          containerStates: { ...current.containerStates, "env-4": state },
          containerStateUpdatedAt: { ...current.containerStateUpdatedAt, "env-4": time },
        }));
      });
    report("idle", "2026-12-05T01:00:00Z");
    expect(shown()).toEqual(counts(4));
    report("working", "2026-12-05T02:00:00Z");
    expect(shown()).toEqual(counts(5));

    expect([...rowRenders.keys()].filter((id) => id !== "env-4")).toEqual([]);
    expect(sidebar.commits()).toBe(2);
  });
}

const smallProject: Project = { ...project, id: "small", name: "Small", order: 1 };
const LARGEST_PROJECT_SIZE = 40;

test("opening the largest project renders each of its rows once", async () => {
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
  const large = Array.from({ length: LARGEST_PROJECT_SIZE }, (_, index) => environment(index));
  const small = Array.from({ length: 3 }, (_, index) => ({
    ...environment(100 + index),
    projectId: "small",
  }));
  appCommandStore(projectStore).setState({ projects: [project, smallProject], hasLoaded: true });
  appCommandStore(environmentStore).setState({
    environments: [...large, ...small],
    deletingEnvironments: new Set(),
  });
  useUIChromeStore.setState({ environmentSortMode: "project" });
  appCommandStore(uiStore).getState().setProjectCollapsed("p", true);
  let commits = 0;
  renderInAppCommandScope(
    <FederationProvider>
      <ActivityMonitor />
      <Profiler id="sidebar" onRender={() => (commits += 1)}>
        <HierarchicalSidebar />
      </Profiler>
    </FederationProvider>,
  );
  await sidebarSettled(small.length);
  expect(screen.queryByText("Environment 39") === null).toBe(true);
  rowRenders.clear();
  commits = 0;
  resetRenderProbe();

  act(() => {
    appCommandStore(uiStore).getState().toggleProjectCollapse("p");
  });
  await act(async () => undefined);

  const openedRows = large.filter((entry) => rowRenders.has(entry.id)).length;
  const smallRowRenders = small.reduce((sum, entry) => sum + (rowRenders.get(entry.id) ?? 0), 0);
  // Efficiency 3002, capture 3
  // (`git show 57152c1e1:plans/efficiency/3002-react-compiler-decision.md`).
  reportRenderCapture("open-largest-project", {
    environments: LARGEST_PROJECT_SIZE,
    commits,
    openedRows,
    openedRowRenders: large.reduce((sum, entry) => sum + (rowRenders.get(entry.id) ?? 0), 0),
    otherProjectRowRenders: smallRowRenders,
  });
  expect(screen.getByText("Environment 39")).toBeTruthy();
  expect(openedRows).toBe(LARGEST_PROJECT_SIZE);
  for (const entry of large) expect(rowRenders.get(entry.id)).toBe(1);
  expect(smallRowRenders).toBe(0);
});
