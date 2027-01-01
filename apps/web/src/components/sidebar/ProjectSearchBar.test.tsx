import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { expectDomAbsent } from "../../../../../tests/bounded-test-diagnostics";
import type { Environment, Project } from "@/types";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores";
import { agentActivityStore } from "@/stores/agentActivityStore";
import { prMonitorStore } from "@/stores/prMonitorStore";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { uiStore } from "@/stores/uiStore";
import { WORKSPACE_BAR_HEIGHT_CLASS } from "@/components/pane-layout/TabShell";
import { ProjectSearchBar, searchShortcutLabel } from "./ProjectSearchBar";
import { appCommandStore } from "@/test/app-command-store";

const initialMachineView = useMachineViewStore.getState();

const project: Project = {
  id: "project-1",
  name: "orkestrator-v2",
  gitUrl: "https://github.com/acme/orkestrator-v2.git",
  localPath: null,
  addedAt: "2026-01-01T00:00:00.000Z",
  order: 0,
};

const localEnvironment: Environment = {
  id: "env-local",
  projectId: "project-1",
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
  worktreePath: "/tmp/orkestrator-v2",
};

const containerEnvironment: Environment = {
  id: "env-container",
  projectId: "project-1",
  name: "build-modal-steps",
  branch: "build-modal-steps",
  containerId: "container-1",
  status: "stopped",
  prUrl: null,
  prState: null,
  hasMergeConflicts: null,
  createdAt: "2026-01-02T00:00:00.000Z",
  lastActivityAt: "2026-09-09T10:00:00.000Z",
  networkAccessMode: "restricted",
  order: 1,
  environmentType: "containerized",
};

function renderSearchBar(
  overrides: {
    projects?: Project[];
    environments?: Environment[];
    onSelectProject?: (projectId: string) => void;
    onSelectEnvironment?: (environmentId: string) => void;
  } = {},
) {
  const onSelectProject = mock(overrides.onSelectProject ?? (() => undefined));
  const onSelectEnvironment = mock(overrides.onSelectEnvironment ?? (() => undefined));
  const props = {
    projects: overrides.projects ?? [project],
    environments: overrides.environments ?? [localEnvironment, containerEnvironment],
    onSelectProject,
    onSelectEnvironment,
  };
  const view = renderInAppCommandScope(<ProjectSearchBar {...props} />);
  return {
    onSelectProject,
    onSelectEnvironment,
    rerender: (next: { projects?: Project[]; environments?: Environment[] }) =>
      view.rerender(
        <ProjectSearchBar
          projects={next.projects ?? props.projects}
          environments={next.environments ?? props.environments}
          onSelectProject={onSelectProject}
          onSelectEnvironment={onSelectEnvironment}
        />,
      ),
  };
}

async function openSearch() {
  fireEvent.click(screen.getByTestId("project-search-trigger"));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  return screen.getByRole("combobox", { name: "Search projects and environments" });
}

function expectActiveOption(input: HTMLElement, hitId: string) {
  expect(input.getAttribute("aria-activedescendant")).toBe(`project-search-option-${hitId}`);
  expect(screen.getByTestId(`project-search-item-${hitId}`).getAttribute("aria-selected")).toBe(
    "true",
  );
}

describe("ProjectSearchBar", () => {
  beforeEach(() => {
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => {};
    }
    useMachineViewStore.setState(initialMachineView, true);
    appCommandStore(uiStore).setState({ recentProjectIds: ["project-1"] });
    appCommandStore(configStore).setState((state) => ({
      config: {
        ...state.config,
        repositories: {
          "project-1": {
            defaultBranch: "main",
            prBaseBranch: "main",
          },
        },
      },
    }));
  });

  afterEach(() => {
    cleanup();
    useMachineViewStore.setState(initialMachineView, true);
  });

  test("keeps legacy recents as plain IDs until the backend identity is known", async () => {
    const projects = ["unranked", "legacy", "overlap", "modern"].map((id, order) => ({
      ...project,
      id,
      name: id,
      order,
    }));
    appCommandStore(uiStore).setState({ recentProjectIds: ["legacy", "overlap"] });
    useMachineViewStore.setState({ recentKeys: ["modern", "overlap"] });
    renderSearchBar({ projects, environments: [] });
    await openSearch();
    expect(screen.getAllByRole("option").map((row) => row.getAttribute("data-testid"))).toEqual([
      "project-search-item-modern",
      "project-search-item-overlap",
      "project-search-item-legacy",
      "project-search-item-unranked",
    ]);
  });

  test("sits in the sidebar header's row, taking the width its buttons leave", () => {
    renderSearchBar();

    const wrapper = screen.getByTestId("project-search-bar");
    const trigger = screen.getByTestId("project-search-trigger");
    const wrapperClasses = wrapper.className.split(" ");

    // No row of its own: no border, height or background of a separate bar.
    expect(wrapperClasses).toEqual(expect.arrayContaining(["flex", "min-w-0", "flex-1"]));
    for (const token of [
      "border-b",
      "bg-chrome",
      "shrink-0",
      ...WORKSPACE_BAR_HEIGHT_CLASS.split(" "),
    ]) {
      expect(wrapperClasses).not.toContain(token);
    }
    expect(trigger.className).toContain("h-8");
    expect(trigger.className).toContain("md:h-7");
  });

  test("renders a borderless field with the shortcut badge", () => {
    renderSearchBar();

    const trigger = screen.getByTestId("project-search-trigger");
    const triggerClasses = trigger.className.split(" ");

    expect(triggerClasses).not.toContain("border");
    expect(triggerClasses).toContain("bg-input-surface");
    expect(triggerClasses).toContain("px-2");
    expect(triggerClasses).toContain("min-w-0");
    expect(trigger.getAttribute("aria-keyshortcuts")).toBe("Meta+K Control+K");

    const badge = screen.getByTestId("project-search-shortcut");
    expect(trigger.contains(badge)).toBe(true);
    expect(badge.tagName).toBe("KBD");
    expect(badge.textContent).toBe(searchShortcutLabel());
    expect(badge.className.split(" ")).toContain("ml-auto");
  });

  describe("searchShortcutLabel", () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");

    function setPlatform(value: string) {
      Object.defineProperty(navigator, "platform", { value, configurable: true });
    }

    afterEach(() => {
      if (originalPlatform) {
        Object.defineProperty(navigator, "platform", originalPlatform);
      } else {
        delete (navigator as { platform?: string }).platform;
      }
    });

    test("uses the command glyph on Apple platforms", () => {
      setPlatform("MacIntel");
      expect(searchShortcutLabel()).toBe("⌘K");
    });

    test("spells out Ctrl elsewhere", () => {
      setPlatform("Linux x86_64");
      expect(searchShortcutLabel()).toBe("Ctrl K");
      setPlatform("Win32");
      expect(searchShortcutLabel()).toBe("Ctrl K");
    });
  });

  test("opens a palette of recent projects and environments, including containerized ones", async () => {
    renderSearchBar();
    await openSearch();

    expect(screen.getByText("Recent projects")).toBeTruthy();
    expect(screen.getByText("Recent environments")).toBeTruthy();
    expect(screen.getByTestId("project-search-item-project-1")).toBeTruthy();
    expect(screen.getByTestId("project-search-item-env-local")).toBeTruthy();
    expect(screen.getByTestId("project-search-item-env-container")).toBeTruthy();
    expect(screen.getByText("primary")).toBeTruthy();
  });

  test("a project's row without a machine is named by its content, its active count in words", async () => {
    const activity = appCommandStore(agentActivityStore);
    const initial = activity.getState();
    try {
      renderSearchBar();
      await openSearch();
      const row = screen.getByRole("option", {
        name: /^orkestrator-v2\s*0 of 2 environments active$/,
      });
      expect(row.getAttribute("data-testid")).toBe("project-search-item-project-1");
      expect(row.hasAttribute("aria-describedby")).toBe(false);
      expect(screen.getByText("0/2").getAttribute("aria-hidden")).toBe("true");

      act(() =>
        activity.setState({
          containerStates: { [localEnvironment.id]: "working" },
          containerStateUpdatedAt: { [localEnvironment.id]: "2026-09-13T09:00:00.000Z" },
        }),
      );
      const updated = screen.getByRole("option", {
        name: /^orkestrator-v2\s*1 of 2 environments active$/,
      });
      expect(updated === row).toBe(true);
      expect(screen.getByText("1/2").getAttribute("aria-hidden")).toBe("true");
    } finally {
      cleanup();
      activity.setState(initial, true);
    }
  });

  test("shimmers a result whose PR is ready to merge and stops when it is merged", async () => {
    const prUrl = "https://github.com/acme/orkestrator-v2/pull/9";
    const ready: Environment = {
      ...localEnvironment,
      prUrl,
      prState: "open",
      hasMergeConflicts: false,
      prMergeability: "clean",
    };
    const initialEnvironments = appCommandStore(environmentStore).getState().environments;
    const initialMonitor = appCommandStore(prMonitorStore).getState();
    try {
      appCommandStore(environmentStore).setState({ environments: [ready, containerEnvironment] });
      appCommandStore(prMonitorStore).setState({
        syncStatus: "current",
        states: new Map([
          [
            ready.id,
            {
              environmentId: ready.id,
              mode: "normal",
              checkInProgress: false,
              consecutiveErrors: 0,
              lastCheckAt: "2026-10-28T10:00:00.000Z",
              lastSuccessfulCheckAt: "2026-10-28T10:00:00.000Z",
              prUrl,
              prState: "open",
              hasMergeConflicts: false,
              checkSummary: null,
            },
          ],
        ]),
      });
      renderSearchBar({ environments: [ready, containerEnvironment] });
      await openSearch();

      const row = screen.getByTestId("project-search-item-env-local");
      const name = row.querySelector<HTMLElement>("[data-merge-ready]");
      expect(name?.textContent).toBe("main");
      expect(name?.classList).toContain("text-shimmer");
      const describedBy = row.getAttribute("aria-describedby");
      expect(describedBy ? document.getElementById(describedBy)?.textContent : null).toBe(
        "Ready to merge",
      );
      // Only the ready environment shimmers.
      expect(
        screen
          .getByTestId("project-search-item-env-container")
          .querySelector("[data-merge-ready]") === null,
      ).toBe(true);

      act(() =>
        appCommandStore(environmentStore).setState({
          environments: [{ ...ready, prState: "merged" }, containerEnvironment],
        }),
      );
      expect(
        screen.getByTestId("project-search-item-env-local").querySelector("[data-merge-ready]") ===
          null,
      ).toBe(true);
    } finally {
      // Unmount first so restoring the shared stores does not re-render the bar.
      cleanup();
      appCommandStore(environmentStore).setState({ environments: initialEnvironments });
      appCommandStore(prMonitorStore).setState(initialMonitor, true);
    }
  });

  test("a failing optional check stops the shimmer only while auto-merge requires checks", async () => {
    const prUrl = "https://github.com/acme/orkestrator-v2/pull/10";
    // GitHub would merge it, but a check it does not require is failing.
    const unstable: Environment = {
      ...localEnvironment,
      prUrl,
      prState: "open",
      hasMergeConflicts: false,
      prMergeability: "unstable",
    };
    const initialEnvironments = appCommandStore(environmentStore).getState().environments;
    const initialMonitor = appCommandStore(prMonitorStore).getState();
    const initialConfig = appCommandStore(configStore).getState().config;
    const readyName = () =>
      screen.getByTestId("project-search-item-env-local").querySelector("[data-merge-ready]");
    try {
      appCommandStore(environmentStore).setState({
        environments: [unstable, containerEnvironment],
      });
      appCommandStore(prMonitorStore).setState({
        syncStatus: "current",
        states: new Map([
          [
            unstable.id,
            {
              environmentId: unstable.id,
              mode: "normal",
              checkInProgress: false,
              consecutiveErrors: 0,
              lastCheckAt: "2026-10-28T10:00:00.000Z",
              lastSuccessfulCheckAt: "2026-10-28T10:00:00.000Z",
              prUrl,
              prState: "open",
              hasMergeConflicts: false,
              checkSummary: { passed: 13, total: 14, pending: 0 },
            },
          ],
        ]),
      });
      renderSearchBar({ environments: [unstable, containerEnvironment] });
      await openSearch();
      // Require checks to pass is on when absent.
      expect(readyName() === null).toBe(true);

      act(() =>
        appCommandStore(configStore)
          .getState()
          .updateGlobalConfig({ autoMergeRequireChecks: false }),
      );
      expect(readyName()?.classList).toContain("text-shimmer");

      act(() =>
        appCommandStore(configStore)
          .getState()
          .updateGlobalConfig({ autoMergeRequireChecks: true }),
      );
      expect(readyName() === null).toBe(true);
    } finally {
      cleanup();
      appCommandStore(environmentStore).setState({ environments: initialEnvironments });
      appCommandStore(prMonitorStore).setState(initialMonitor, true);
      appCommandStore(configStore).setState({ config: initialConfig });
    }
  });

  test.each([
    ["needs-answer", "Waiting for your answer"],
    ["merge-conflicts", "Merge conflicts to resolve"],
    ["merge-ready", "Ready to merge"],
  ])("search describes %s and clears it when deletion starts", async (signal, label) => {
    const initialEnvironments = appCommandStore(environmentStore).getState();
    const initialMonitor = appCommandStore(prMonitorStore).getState();
    const initialBuild = appCommandStore(buildPipelineStore).getState();
    const environment: Environment = {
      ...localEnvironment,
      agentActivityState: signal === "needs-answer" ? "waiting" : "idle",
      agentActivityUpdatedAt: "2026-10-28T10:00:00Z",
      prUrl: "https://github.com/acme/repo/pull/1",
      prState: "open",
      hasMergeConflicts: signal === "merge-conflicts",
      prMergeability: signal === "merge-conflicts" ? "dirty" : "clean",
    };
    try {
      appCommandStore(environmentStore).setState({
        environments: [environment],
        deletingEnvironments: new Set(),
      });
      appCommandStore(prMonitorStore).setState({
        syncStatus: "current",
        states: new Map([
          [
            environment.id,
            {
              environmentId: environment.id,
              mode: "normal",
              checkInProgress: false,
              consecutiveErrors: 0,
              lastSuccessfulCheckAt: "2026-10-28T10:00:00Z",
              lastCheckAt: "2026-10-28T10:00:00Z",
              prUrl: environment.prUrl,
              prState: "open",
              hasMergeConflicts: signal === "merge-conflicts",
              checkSummary: null,
            },
          ],
        ]),
      });
      renderSearchBar({ environments: [environment] });
      await openSearch();
      const row = screen.getByTestId("project-search-item-env-local");
      expect(row.querySelector(`[data-name-signal="${signal}"]`)).toBeTruthy();
      expect(document.getElementById(row.getAttribute("aria-describedby")!)?.textContent).toBe(
        label,
      );
      if (signal === "needs-answer") {
        act(() =>
          appCommandStore(buildPipelineStore).setState({
            activeBuildEnvironmentIds: new Set([environment.id]),
          }),
        );
        expect(row.querySelector('[data-name-signal="merge-ready"]')).toBeTruthy();
        act(() =>
          appCommandStore(buildPipelineStore).setState({ activeBuildEnvironmentIds: new Set() }),
        );
        expect(row.querySelector('[data-name-signal="needs-answer"]')).toBeTruthy();
      }
      act(() => appCommandStore(environmentStore).getState().setDeleting(environment.id, true));
      expect(row.querySelector(".text-shimmer") === null).toBe(true);
      expect(row.hasAttribute("aria-describedby")).toBe(false);
    } finally {
      cleanup();
      appCommandStore(buildPipelineStore).setState(initialBuild, true);
      appCommandStore(environmentStore).setState(initialEnvironments, true);
      appCommandStore(prMonitorStore).setState(initialMonitor, true);
    }
  });

  test("filters to matching environments and opens the keyboard selection", async () => {
    const { onSelectEnvironment, onSelectProject } = renderSearchBar();
    const input = await openSearch();

    fireEvent.change(input, { target: { value: "build" } });
    expect(await screen.findByTestId("project-search-item-env-container")).toBeTruthy();
    expectDomAbsent(screen.queryByTestId("project-search-item-env-local"), "unmatched local env");
    expectDomAbsent(screen.queryByTestId("project-search-item-project-1"), "unmatched project");
    expectActiveOption(input, "env-container");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectEnvironment).toHaveBeenCalledWith("env-container");
    expect(onSelectProject).not.toHaveBeenCalled();
    await waitFor(() => expectDomAbsent(screen.queryByRole("dialog"), "closed search palette"));
  });

  test("opens the environment that matches the visible query on the same tick as Enter", async () => {
    const { onSelectEnvironment } = renderSearchBar();
    const input = await openSearch();

    fireEvent.change(input, { target: { value: "build-modal-steps" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(onSelectEnvironment).toHaveBeenCalledWith("env-container");
  });

  test("cycles the type filter with Alt+Down and Alt+Up", async () => {
    renderSearchBar();
    const input = await openSearch();

    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    expect(await screen.findByLabelText("Filter results: Projects")).toBeTruthy();
    expectDomAbsent(screen.queryByTestId("project-search-item-env-local"), "hidden environment");
    expect(screen.getByTestId("project-search-item-project-1")).toBeTruthy();

    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    expect(await screen.findByLabelText("Filter results: Environments")).toBeTruthy();
    expectDomAbsent(screen.queryByTestId("project-search-item-project-1"), "hidden project");
    expect(screen.getByTestId("project-search-item-env-container")).toBeTruthy();

    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    expect(await screen.findByLabelText("Filter results: Projects")).toBeTruthy();

    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    expect(await screen.findByLabelText("Filter results: All")).toBeTruthy();
    expect(screen.getByTestId("project-search-item-env-local")).toBeTruthy();
  });

  test("starts from All and Alt+Up steps back through History, Settings and Actions to Environments", async () => {
    renderSearchBar();
    const input = await openSearch();

    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    expect(await screen.findByLabelText("Filter results: History")).toBeTruthy();
    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    expect(await screen.findByLabelText("Filter results: Settings")).toBeTruthy();
    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    expect(await screen.findByLabelText("Filter results: Actions")).toBeTruthy();
    fireEvent.keyDown(input, { key: "ArrowUp", altKey: true });
    expect(await screen.findByLabelText("Filter results: Environments")).toBeTruthy();
    expectDomAbsent(screen.queryByTestId("project-search-item-project-1"), "hidden project");
  });

  test("applies the filter chosen from the dropdown", async () => {
    renderSearchBar();
    await openSearch();

    fireEvent.pointerDown(screen.getByTestId("project-search-filter"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Environments" }));

    expect(await screen.findByLabelText("Filter results: Environments")).toBeTruthy();
    expectDomAbsent(screen.queryByTestId("project-search-item-project-1"), "hidden project");
    expect(screen.getByTestId("project-search-item-env-local")).toBeTruthy();
  });

  test("moves the highlight across project and environment rows and clamps at both ends", async () => {
    renderSearchBar();
    const input = await openSearch();

    expectActiveOption(input, "project-1");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expectActiveOption(input, "env-local");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expectActiveOption(input, "env-container");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expectActiveOption(input, "env-container");

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expectActiveOption(input, "env-local");

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expectActiveOption(input, "project-1");

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expectActiveOption(input, "project-1");
  });

  test("keeps the highlighted environment when live data reorders the list", async () => {
    const older = { ...localEnvironment, lastActivityAt: "2026-09-13T07:00:00.000Z" };
    const newer = {
      ...containerEnvironment,
      lastActivityAt: "2026-09-13T08:00:00.000Z",
    };
    const { onSelectEnvironment, rerender } = renderSearchBar({
      environments: [older, newer],
    });
    const input = await openSearch();

    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    expect(await screen.findByLabelText("Filter results: Environments")).toBeTruthy();
    expectActiveOption(input, "env-container");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expectActiveOption(input, "env-local");

    rerender({
      environments: [
        { ...newer, lastActivityAt: "2026-09-13T06:00:00.000Z" },
        { ...older, lastActivityAt: "2026-09-13T09:00:00.000Z" },
      ],
    });

    expectActiveOption(input, "env-local");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectEnvironment).toHaveBeenCalledWith("env-local");
  });

  test("falls back to the first remaining hit when the highlighted id disappears", async () => {
    const { onSelectEnvironment, rerender } = renderSearchBar();
    const input = await openSearch();

    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expectActiveOption(input, "env-container");

    rerender({ environments: [localEnvironment] });
    expectActiveOption(input, "env-local");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectEnvironment).toHaveBeenCalledWith("env-local");
  });

  test("opens a result from a mouse click", async () => {
    const { onSelectProject } = renderSearchBar();
    await openSearch();

    fireEvent.click(screen.getByTestId("project-search-item-project-1"));
    expect(onSelectProject).toHaveBeenCalledWith("project-1");
    await waitFor(() => expectDomAbsent(screen.queryByRole("dialog"), "closed search palette"));
  });

  test("resets query, filter, and highlight when the palette closes", async () => {
    renderSearchBar();
    const input = await openSearch();

    fireEvent.change(input, { target: { value: "build" } });
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    expect(await screen.findByLabelText("Filter results: Projects")).toBeTruthy();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    await waitFor(() => expectDomAbsent(screen.queryByRole("dialog"), "closed search palette"));

    const reopened = await openSearch();
    expect((reopened as HTMLInputElement).value).toBe("");
    expect(screen.getByLabelText("Filter results: All")).toBeTruthy();
    expect(screen.getByText("Recent projects")).toBeTruthy();
    expectActiveOption(reopened, "project-1");
  });

  test("resets palette state after Escape", async () => {
    renderSearchBar();
    const input = await openSearch();

    fireEvent.change(input, { target: { value: "build" } });
    fireEvent.keyDown(input, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expectDomAbsent(screen.queryByRole("dialog"), "closed search palette"));

    const reopened = await openSearch();
    expect((reopened as HTMLInputElement).value).toBe("");
    expect(screen.getByLabelText("Filter results: All")).toBeTruthy();
  });

  test("opens by button or shortcut on the environments and recents current at that moment", async () => {
    const docsProject: Project = { ...project, id: "project-2", name: "docs", order: 1 };
    const addedWhileClosed: Environment = {
      ...containerEnvironment,
      id: "env-added",
      name: "added-while-closed",
      branch: "added-while-closed",
    };
    const addedLater: Environment = {
      ...containerEnvironment,
      id: "env-later",
      name: "added-later",
      branch: "added-later",
    };
    const { onSelectProject, rerender } = renderSearchBar({ environments: [localEnvironment] });

    // Changed while closed: the button opens on them.
    rerender({
      projects: [project, docsProject],
      environments: [localEnvironment, addedWhileClosed],
    });
    act(() => appCommandStore(uiStore).setState({ recentProjectIds: ["project-2"] }));
    let input = await openSearch();
    expect(screen.getByTestId("project-search-item-env-added")).toBeTruthy();
    expectActiveOption(input, "project-2");

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expectDomAbsent(screen.queryByRole("dialog"), "closed search palette"));

    // Changed again while closed: the shortcut opens on the newest inputs.
    rerender({ projects: [project, docsProject], environments: [localEnvironment, addedLater] });
    act(() => appCommandStore(uiStore).setState({ recentProjectIds: ["project-1", "project-2"] }));
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    input = await screen.findByRole("combobox", { name: "Search projects and environments" });
    expect(screen.getByTestId("project-search-item-env-later")).toBeTruthy();
    expectDomAbsent(
      screen.queryByTestId("project-search-item-env-added"),
      "row removed while closed",
    );
    expectActiveOption(input, "project-1");

    // Live while open, with the keyboard selection held.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expectActiveOption(input, "project-2");
    rerender({ projects: [project, docsProject], environments: [localEnvironment] });
    expectDomAbsent(
      screen.queryByTestId("project-search-item-env-later"),
      "row removed while open",
    );
    expectActiveOption(input, "project-2");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectProject).toHaveBeenCalledWith("project-2");
  });

  test("shows empty-state copy for no projects, no environments, and no matches", async () => {
    renderSearchBar({ projects: [], environments: [] });
    await openSearch();
    expect(screen.getByText("No projects yet")).toBeTruthy();
    cleanup();

    renderSearchBar({ environments: [] });
    const noEnvs = await openSearch();
    fireEvent.keyDown(noEnvs, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(noEnvs, { key: "ArrowDown", altKey: true });
    expect(await screen.findByText("No environments yet")).toBeTruthy();
    cleanup();

    renderSearchBar();
    const input = await openSearch();
    fireEvent.change(input, { target: { value: "zzzz-no-match" } });
    expect(await screen.findByText("No projects or environments match that search.")).toBeTruthy();
  });

  test("opens from the command-or-control K shortcut", async () => {
    renderSearchBar();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  test("opens from Command+K in the composer and other text fields, and toggles closed", async () => {
    renderSearchBar();
    const composer = document.createElement("textarea");
    const editable = document.createElement("div");
    editable.contentEditable = "true";
    const field = document.createElement("input");
    document.body.append(composer, editable, field);
    try {
      for (const surface of [composer, editable, field]) {
        surface.focus();
        fireEvent.keyDown(surface, { key: "k", code: "KeyK", metaKey: true });
        const input = await screen.findByRole("combobox", {
          name: "Search projects and environments",
        });
        // The search field is a text field too: the same chord closes it.
        await waitFor(() => expect(document.activeElement).toBe(input));
        fireEvent.keyDown(input, { key: "k", code: "KeyK", metaKey: true });
        await waitFor(() => expectDomAbsent(screen.queryByRole("dialog"), "search closed"));
      }
    } finally {
      composer.remove();
      editable.remove();
      field.remove();
    }
  });

  describe("Control+K", () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(navigator, "platform");
    afterEach(() => {
      if (originalPlatform) Object.defineProperty(navigator, "platform", originalPlatform);
      else delete (navigator as { platform?: string }).platform;
    });

    test.each(["MacIntel", "Win32"])(
      "in a focused terminal reaches the shell (kill-line) on %s; Command+K opens search",
      async (platform) => {
        Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
        renderSearchBar();
        const xterm = document.createElement("div");
        xterm.className = "xterm";
        const helper = document.createElement("textarea");
        xterm.append(helper);
        document.body.append(xterm);
        const shellKeys: string[] = [];
        helper.addEventListener("keydown", (event) => shellKeys.push(event.key));
        try {
          helper.focus();
          fireEvent.keyDown(helper, { key: "k", code: "KeyK", ctrlKey: true });
          expect(shellKeys).toEqual(["k"]);
          expectDomAbsent(screen.queryByRole("dialog"), "search from terminal Ctrl+K");
          fireEvent.keyDown(helper, { key: "k", code: "KeyK", metaKey: true });
          expect(await screen.findByRole("dialog")).toBeTruthy();
          expect(shellKeys).toEqual(["k"]);
        } finally {
          xterm.remove();
        }
      },
    );

    test("in a text field opens search on Windows and Linux, and is kill-line on macOS", async () => {
      renderSearchBar();
      const composer = document.createElement("textarea");
      document.body.append(composer);
      try {
        Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
        composer.focus();
        fireEvent.keyDown(composer, { key: "k", code: "KeyK", ctrlKey: true });
        expectDomAbsent(screen.queryByRole("dialog"), "search from macOS Ctrl+K");
        Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true });
        fireEvent.keyDown(composer, { key: "k", code: "KeyK", ctrlKey: true });
        expect(await screen.findByRole("dialog")).toBeTruthy();
      } finally {
        composer.remove();
      }
    });
  });
});
