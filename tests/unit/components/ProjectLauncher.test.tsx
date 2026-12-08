import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ComponentProps } from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import * as realUseProjects from "@/hooks/useProjects";
import * as realCreateEnvironmentFlow from "@/components/environments/CreateEnvironmentFlowDialog";
import { uiStore } from "@/stores/uiStore";
import type { Project } from "@/types";

const realUseProjectsSnapshot = { ...realUseProjects };
const realCreateEnvironmentFlowSnapshot = { ...realCreateEnvironmentFlow };
let projectsValue: Project[] = [];
let isLoadingValue = false;
type FlowProps = ComponentProps<typeof realCreateEnvironmentFlow.CreateEnvironmentFlowDialog>;
let flowProps: FlowProps | null = null;

mock.module("@/hooks/useProjects", () => ({
  useProjects: () => ({ projects: projectsValue, isLoading: isLoadingValue }),
}));

mock.module("@/components/environments/CreateEnvironmentFlowDialog", () => ({
  CreateEnvironmentFlowDialog: (props: FlowProps) => {
    flowProps = props;
    return props.open ? (
      <button type="button" onClick={() => props.onOpenChange(false)}>
        Close create flow
      </button>
    ) : null;
  },
}));

import {
  ProjectLauncher,
  ProjectLauncherContent,
  resolveRecentProjects,
} from "@/components/projects/ProjectLauncher";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

function makeProject(
  index: number,
  addedAt = `2026-07-${String(index).padStart(2, "0")}T00:00:00.000Z`,
): Project {
  return {
    id: `project-${index}`,
    name: `Project ${index}`,
    gitUrl: `https://github.com/acme/project-${index}.git`,
    localPath: index === 1 ? `/work/project-${index}` : null,
    addedAt,
    order: index,
  };
}

beforeEach(() => {
  projectsValue = [];
  isLoadingValue = false;
  flowProps = null;
  appCommandStore(uiStore).setState({
    selectedProjectId: null,
    selectedEnvironmentId: null,
    recentProjectIds: [],
  });
});

afterEach(cleanup);

afterAll(() => {
  mock.module("@/hooks/useProjects", () => realUseProjectsSnapshot);
  mock.module(
    "@/components/environments/CreateEnvironmentFlowDialog",
    () => realCreateEnvironmentFlowSnapshot,
  );
});

describe("ProjectLauncher", () => {
  test("resolves five projects in recent order and fills missing history by date added", () => {
    const projects = Array.from({ length: 7 }, (_, index) => makeProject(index + 1));

    expect(
      resolveRecentProjects(projects, [
        "deleted-project",
        "project-2",
        "project-5",
        "project-2",
      ]).map((project) => project.id),
    ).toEqual(["project-2", "project-5", "project-7", "project-6", "project-4"]);
  });

  test("handles empty input, bounds valid history, and falls back to order for invalid or equal dates", () => {
    expect(resolveRecentProjects([], ["missing"])).toEqual([]);

    const projects = Array.from({ length: 7 }, (_, index) =>
      makeProject(index + 1, index < 2 ? "invalid" : "2026-01-01T00:00:00.000Z"),
    );
    expect(
      resolveRecentProjects(
        projects,
        projects.map((project) => project.id),
      ).map((project) => project.id),
    ).toEqual(["project-1", "project-2", "project-3", "project-4", "project-5"]);

    expect(resolveRecentProjects(projects.slice(0, 3), []).map((project) => project.id)).toEqual([
      "project-1",
      "project-2",
      "project-3",
    ]);
  });

  test("opens the project row and keeps its environment action separate", () => {
    const onOpenProject = mock(() => {});
    const onCreateEnvironment = mock(() => {});
    const projects = [makeProject(1), makeProject(2)];

    renderInAppCommandScope(
      <ProjectLauncherContent
        projects={projects}
        isLoading={false}
        onOpenProject={onOpenProject}
        onCreateEnvironment={onCreateEnvironment}
      />,
    );

    expect(screen.getByText("/work/project-1")).toBeTruthy();
    expect(screen.getByText("https://github.com/acme/project-2.git")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open Project 1" }));
    expect(onOpenProject).toHaveBeenCalledWith("project-1");
    expect(onCreateEnvironment).not.toHaveBeenCalled();

    onOpenProject.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Create environment for Project 1" }));
    expect(onCreateEnvironment).toHaveBeenCalledWith("project-1");
    expect(onOpenProject).not.toHaveBeenCalled();
  });

  test("renders clear loading and no-project states", () => {
    const props = {
      projects: [],
      onOpenProject: () => {},
      onCreateEnvironment: () => {},
    };

    const loadingView = renderInAppCommandScope(<ProjectLauncherContent {...props} isLoading />);
    expect(screen.getByText("Loading projects...")).toBeTruthy();
    loadingView.unmount();

    renderInAppCommandScope(<ProjectLauncherContent {...props} isLoading={false} />);
    expect(screen.getByText("No projects yet")).toBeTruthy();
  });

  test("offers retry after an initial failure instead of the first-project prompt", () => {
    const retry = mock(() => {});
    renderInAppCommandScope(
      <ProjectLauncherContent
        projects={[]}
        isLoading={false}
        onRetryProjects={retry}
        onOpenProject={() => {}}
        onCreateEnvironment={() => {}}
      />,
    );
    expect(screen.getByRole("alert").textContent).toBe("Could not load projects.");
    expect(screen.queryByText("No projects yet") === null).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  test("keeps available projects visible while a refresh is loading", () => {
    renderInAppCommandScope(
      <ProjectLauncherContent
        projects={[makeProject(1)]}
        isLoading
        onOpenProject={() => {}}
        onCreateEnvironment={() => {}}
      />,
    );

    expect(screen.getByRole("button", { name: "Open Project 1" })).toBeTruthy();
    expect(screen.queryByText("Loading projects...") === null).toBe(true);
  });

  test("integrates recent project selection and opens and closes the shared create flow", async () => {
    projectsValue = [makeProject(1), makeProject(2)];
    appCommandStore(uiStore).setState({ recentProjectIds: ["project-2"] });

    renderInAppCommandScope(<ProjectLauncher />);

    const projectButtons = screen.getAllByRole("button", { name: /^Open Project/ });
    expect(projectButtons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Open Project 2",
      "Open Project 1",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Open Project 2" }));
    expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-2");
    expect(appCommandStore(uiStore).getState().recentProjectIds[0]).toBe("project-2");

    fireEvent.click(screen.getByRole("button", { name: "Create environment for Project 1" }));
    // The flow loads with its first open (plan item 2003).
    expect(await screen.findByRole("button", { name: "Close create flow" })).toBeTruthy();
    expect(flowProps).toMatchObject({
      open: true,
      projectId: "project-1",
      projectName: "Project 1",
    });

    fireEvent.click(screen.getByRole("button", { name: "Close create flow" }));
    expect(screen.queryByRole("button", { name: "Close create flow" }) === null).toBe(true);
    expect(flowProps?.projectId).toBeNull();
    // Closing resets the id, so the name lookup must resolve to nothing rather
    // than to a stale project's name.
    expect(flowProps?.projectName).toBeUndefined();
  });
});
