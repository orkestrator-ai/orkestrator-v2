/**
 * Efficiency item 1004 (R-1, R-5): changing one field of an environment that
 * is not selected does not re-render the action bar. The bar renders with the
 * real stores here (its own test file replaces them with static fakes, which
 * cannot show a subscription).
 */
import { afterEach, expect, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import { Profiler } from "react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { environmentStore, projectStore, uiStore } from "@/stores";
import type { Environment, Project } from "@/types";
import { TerminalProvider } from "@/contexts";
import { ActionBar } from "./ActionBar.view";

const initialUI = appCommandStore(uiStore).getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialEnvironments = appCommandStore(environmentStore).getState();

afterEach(() => {
  cleanup();
  appCommandStore(uiStore).setState(initialUI, true);
  appCommandStore(projectStore).setState(initialProjects, true);
  appCommandStore(environmentStore).setState(initialEnvironments, true);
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
  };
}

test("a field change on an unselected environment does not re-render the action bar", async () => {
  appCommandStore(projectStore).setState({ projects: [project], hasLoaded: true });
  appCommandStore(environmentStore).setState({
    environments: Array.from({ length: 10 }, (_, index) => environment(index)),
    deletingEnvironments: new Set(),
  });
  appCommandStore(uiStore).setState({ selectedProjectId: "p", selectedEnvironmentId: "env-0" });
  let commits = 0;
  renderInAppCommandScope(
    <TerminalProvider>
      <Profiler id="action-bar" onRender={() => (commits += 1)}>
        <ActionBar />
      </Profiler>
    </TerminalProvider>,
  );
  await act(async () => undefined);
  await act(async () => undefined);
  commits = 0;

  act(() => {
    appCommandStore(environmentStore).setState((state) => ({
      environments: state.environments.map((entry) =>
        entry.id === "env-7" ? { ...entry, prState: "open" as const } : entry,
      ),
    }));
  });
  await act(async () => undefined);

  // Recorded in efficiency item 1004's Notes
  // (`git show 57152c1e1:plans/efficiency/1004-shell-rerenders-and-polls.md`).
  process.stderr.write(`[1004 render-count] action bar: commits=${commits}\n`);
  expect(commits).toBe(0);
});
