import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { clientEnvironmentFixture } from "@/test/environments-results";
import { uiStore } from "@/stores/uiStore";
import { onDrawerNavigation } from "@/lib/mobile-shell";
import type { Environment } from "@/types";
import { ProjectHomeActivity } from "./ProjectHomeActivity";
import { appCommandStore } from "@/test/app-command-store";

beforeEach(() => {
  appCommandStore(environmentStore).setState({
    environments: [],
    deletingEnvironments: new Set(),
    deletingStartedAt: new Map(),
  });
  appCommandStore(projectStore).setState({ deletingProjects: new Set() });
  appCommandStore(agentActivityStore).setState({
    containerStates: {},
    containerStateUpdatedAt: {},
  });
  appCommandStore(buildPipelineStore).setState({ activeBuildEnvironmentIds: new Set() });
  appCommandStore(uiStore).setState({ selectedProjectId: null, selectedEnvironmentId: null });
});
afterEach(cleanup);

test.each(["deletionError", "cleanupAfterMergeError"] as const)(
  "failed %s homes stay unavailable after a fresh store snapshot",
  (field) => {
    const home = {
      id: "home",
      projectId: "project",
      projectHome: true,
      environmentType: "local",
      status: "running",
      agentActivityState: "waiting",
      agentActivityUpdatedAt: new Date(0).toISOString(),
      hasUnreadWork: true,
    } as Environment;
    appCommandStore(environmentStore).getState().setEnvironments([home]);
    const view = renderInAppCommandScope(<ProjectHomeActivity home={home} projectName="Project" />);
    const activity = screen.getByRole("button", {
      name: "Project home needs attention",
    });
    expect(activity.getAttribute("title")).toBe("Open project home — needs attention");
    // The phone's drawer closes for this choice, not for the Home's selection.
    const navigated = mock(() => {});
    const stop = onDrawerNavigation(navigated);
    fireEvent.click(activity);
    stop();
    expect(navigated).toHaveBeenCalledTimes(1);
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("home");
    const failed = { ...home, deletionRequestedAt: "2026-11-05T12:00:00Z", [field]: "failed" };
    act(() => {
      appCommandStore(uiStore).setState({ selectedEnvironmentId: null });
      appCommandStore(environmentStore).getState().setEnvironments([failed]);
    });
    view.rerender(<ProjectHomeActivity home={failed} projectName="Project" />);
    expect(screen.queryByRole("button", { name: /Project home/ }) === null).toBe(true);
    view.unmount();
    renderInAppCommandScope(
      <ProjectHomeActivity
        home={{ ...failed, agentActivityState: "working" }}
        projectName="Project"
      />,
    );
    expect(screen.queryByRole("button", { name: /Project home/ }) === null).toBe(true);
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBeNull();
  },
);

test("a failed home says so and opens what failed", async () => {
  const at = "2026-12-22T10:00:00Z";
  const home = clientEnvironmentFixture({
    id: "home",
    projectId: "project",
    projectHome: true,
    environmentType: "local",
    status: "running",
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    unreadSessionEntries: [
      { sessionKey: "env-home:broken", reason: "agent_failed", activityAt: at },
    ],
  });
  appCommandStore(environmentStore).getState().setEnvironments([home]);
  const panes = appCommandStore(paneLayoutStore);
  panes.getState().finishHydration("home", {
    root: {
      kind: "leaf",
      id: "pane",
      activeTabId: "other",
      tabs: [
        { type: "plain", id: "other" },
        { type: "agent-native", id: "broken" },
      ],
    },
    activePaneId: "pane",
    containerId: null,
  });
  renderInAppCommandScope(<ProjectHomeActivity home={home} projectName="Project" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Project home needs attention, Agent failed" }),
  );
  await waitFor(() =>
    expect(panes.getState().findPaneWithTab("broken", "home")?.activeTabId).toBe("broken"),
  );
  expect(appCommandStore(uiStore).getState()).toMatchObject({
    selectedEnvironmentId: "home",
    projectBoardTab: "home",
  });
});
