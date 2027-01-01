import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import type { Environment, Project } from "../../../apps/web/src/types";
import * as realSortable from "@dnd-kit/sortable";
import * as realEnvironmentItem from "@/components/environments/EnvironmentItem";
import * as realBackend from "@/lib/backend";
import { mockToastError } from "../../mocks/sonner";
import { agentMailStore } from "../../../apps/web/src/stores/agentMailStore";
import { configStore } from "../../../apps/web/src/stores/configStore";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";

const realSortableSnapshot = { ...realSortable };
const realEnvironmentItemSnapshot = { ...realEnvironmentItem };
const sortableState = {
  isDragging: false,
  transform: null as { x: number; y: number; scaleX: number; scaleY: number } | null,
  dragPointerDown: mock(() => {}),
};
const openInBrowser = mock(async (_url: string) => {});
// The preload already replaces sonner with shared spies; asserting on those
// avoids a competing module mock that could leak into other suites.
const toastError = mockToastError;

mock.module("@dnd-kit/sortable", () => ({
  ...realSortableSnapshot,
  SortableContext: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="sortable-context">{children}</div>
  ),
  verticalListSortingStrategy: {},
  useSortable: mock(() => ({
    attributes: { "data-sortable-attributes": "true" },
    listeners: { onPointerDown: () => sortableState.dragPointerDown() },
    setNodeRef: () => {},
    transform: sortableState.transform,
    transition: null,
    isDragging: sortableState.isDragging,
  })),
}));

mock.module("@/components/environments/EnvironmentItem", () => ({
  EnvironmentItem: ({
    environment,
    onSelect,
  }: {
    environment: Environment;
    onSelect: (environmentId: string) => void;
  }) => (
    <button type="button" onClick={() => onSelect(environment.id)}>
      {environment.name}
    </button>
  ),
}));

type RemovalSnapshot = Awaited<ReturnType<typeof realBackend.getProjectRemoval>>;
const reviewSnapshot: RemovalSnapshot = {
  installationId: "owner",
  operation: null,
  review: { token: "review", namespace: "ns", count: 1, home: false },
};
// What the owner answers once the dialog looks up its own request ID.
let submittedSnapshot: RemovalSnapshot = reviewSnapshot;
const getProjectRemoval = mock(async (_projectId: string, requestId?: string) =>
  requestId ? submittedSnapshot : reviewSnapshot,
);
const startProjectRemoval = mock(async (..._args: string[]) => "op-1");

mock.module("@/lib/backend", () => ({
  ...realBackend,
  openInBrowser,
  getProjectRemoval,
  startProjectRemoval,
}));

const { SortableEnvironmentItem } =
  await import("../../../apps/web/src/components/sidebar/SortableEnvironmentItem");
const { SortableProjectGroup } =
  await import("../../../apps/web/src/components/sidebar/SortableProjectGroup");
const { SortableProjectFolder } =
  await import("../../../apps/web/src/components/sidebar/SortableProjectFolder");

const project: Project = {
  id: "project-1",
  name: "Project One",
  gitUrl: "https://github.com/acme/project-one.git",
  localPath: "/workspace/project-one",
  addedAt: "2026-01-01T00:00:00.000Z",
  order: 0,
};

const environment: Environment = {
  id: "env-1",
  projectId: "project-1",
  name: "Feature Env",
  branch: "feature",
  containerId: "container-1",
  status: "running",
  prUrl: null,
  prState: null,
  hasMergeConflicts: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  networkAccessMode: "restricted",
  order: 0,
  environmentType: "containerized",
};

describe("sortable sidebar items", () => {
  afterEach(() => {
    cleanup();
    sortableState.isDragging = false;
    sortableState.transform = null;
    sortableState.dragPointerDown.mockClear();
    openInBrowser.mockClear();
    openInBrowser.mockImplementation(async () => {});
    toastError.mockClear();
    appCommandStore(agentMailStore).setState(appCommandStore(agentMailStore).getInitialState());
  });

  afterAll(() => {
    mock.module("@dnd-kit/sortable", () => realSortableSnapshot);
    mock.module("@/components/environments/EnvironmentItem", () => realEnvironmentItemSnapshot);
    mock.module("@/lib/backend", () => realBackend);
  });

  test("SortableEnvironmentItem applies selected and dragging treatments", () => {
    sortableState.isDragging = true;

    const { container } = renderInAppCommandScope(
      <SortableEnvironmentItem
        environment={environment}
        isSelected={true}
        onSelect={() => {}}
        onDelete={() => {}}
        onStart={() => {}}
        onStop={() => {}}
        onRestart={() => {}}
      />,
    );

    expect(container.firstElementChild?.className).toContain("opacity-50");
    const selectedRow = Array.from(container.querySelectorAll("div")).find((element) =>
      element.className.includes("from-selected"),
    ) as HTMLElement;
    expect(selectedRow.className).toContain("before:bg-primary");
    expect(screen.getByRole("button", { name: "Feature Env" })).toBeTruthy();
  });

  test("dragged rows move without stretching to the row they hover", () => {
    // dnd-kit scales the dragged item to the size of the item it is over;
    // rows of different heights must not distort the dragged row.
    sortableState.isDragging = true;
    sortableState.transform = { x: 0, y: 40, scaleX: 1, scaleY: 3.5 };

    const { container } = renderInAppCommandScope(
      <SortableEnvironmentItem
        environment={environment}
        isSelected={false}
        onSelect={() => {}}
        onDelete={() => {}}
        onStart={() => {}}
        onStop={() => {}}
        onRestart={() => {}}
      />,
    );

    const row = container.firstElementChild as HTMLElement;
    expect(row.style.transform).toBe("translate3d(0px, 40px, 0)");
  });

  test.each([false, true])(
    "project groups preserve their size with non-unit drag scales (collapsed: %s)",
    (isCollapsed) => {
      sortableState.isDragging = true;
      sortableState.transform = { x: 12, y: 40, scaleX: 0.75, scaleY: 3.5 };

      const { container } = renderProjectGroup({ isCollapsed });

      expect((container.firstElementChild as HTMLElement).style.transform).toBe(
        "translate3d(12px, 40px, 0)",
      );
    },
  );

  test.each([false, true])(
    "folders preserve their size with non-unit drag scales (collapsed: %s)",
    (isCollapsed) => {
      sortableState.isDragging = true;
      sortableState.transform = { x: -12, y: 40, scaleX: 1.5, scaleY: 0.25 };

      const { container } = renderFolder({ isCollapsed });

      expect((container.firstElementChild as HTMLElement).style.transform).toBe(
        "translate3d(-12px, 40px, 0)",
      );
    },
  );

  test("SortableEnvironmentItem activates dragging from the grip handle only", () => {
    const { container } = renderInAppCommandScope(
      <SortableEnvironmentItem
        environment={environment}
        isSelected={false}
        onSelect={() => {}}
        onDelete={() => {}}
        onStart={() => {}}
        onStop={() => {}}
        onRestart={() => {}}
      />,
    );

    const grip = container.querySelector('button[data-sortable-attributes="true"]');
    expect(grip).not.toBeNull();

    fireEvent.pointerDown(grip!);
    expect(sortableState.dragPointerDown).toHaveBeenCalledTimes(1);

    // The row keeps its own controls (selection, and an actions button on
    // mobile), so drag activation must stay off the environment row itself.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Feature Env" }));
    expect(sortableState.dragPointerDown).toHaveBeenCalledTimes(1);
  });

  test("SortableProjectGroup renders project count, selected environment, and add action", () => {
    const onCreateEnvironment = mock(() => {});
    const onSelectProject = mock(() => {});

    renderInAppCommandScope(
      <SortableProjectGroup
        project={project}
        workingIds={new Set()}
        environments={[environment]}
        isCollapsed={false}
        isSelected={false}
        onToggleCollapse={() => {}}
        selectedEnvironmentId="env-1"
        onSelectProject={onSelectProject}
        onOpenBoard={() => {}}
        onSelectEnvironment={() => {}}
        onOpenSettings={() => {}}
        onDeleteEnvironment={() => {}}
        onStartEnvironment={() => {}}
        onStopEnvironment={() => {}}
        onRestartEnvironment={() => {}}
        onCreateEnvironment={onCreateEnvironment}
      />,
    );

    const projectButton = screen.getByRole("button", { name: /^Project One/i });
    const projectHeader = getProjectHeader(projectButton);
    expect(projectHeader.className).toContain("hover:bg-hover");
    expect(screen.getByText("0/1").className).toContain("bg-white/[0.07]");
    expect(screen.getByTestId("sortable-context")).toBeTruthy();

    // Visible on compact layouts; on desktop the header's hover (or focus)
    // reveals it, by the same CSS rule another machine's header uses.
    const addEnvironmentButton = screen.getByTitle("Create environment");
    expect(addEnvironmentButton.className).toContain("opacity-100");
    expect(addEnvironmentButton.className).toContain("md:opacity-0");
    expect(addEnvironmentButton.className).toContain("md:group-hover/project:opacity-100");
    expect(addEnvironmentButton.className).toContain("md:focus-visible:opacity-100");
    expect(projectHeader.className).toContain("group/project");

    fireEvent.click(addEnvironmentButton);
    expect(onCreateEnvironment).toHaveBeenCalled();

    fireEvent.click(projectButton);
    expect(onSelectProject).toHaveBeenCalled();
  });

  test("SortableProjectGroup keeps adjacent populated and empty projects compact", () => {
    const emptyProject = { ...project, id: "project-2", name: "Project Two", order: 1 };
    const nestedProject = { ...project, id: "project-3", name: "Project Three", order: 2 };
    const sharedProps = {
      workingIds: new Set<string>(),
      isCollapsed: false,
      isSelected: false,
      onToggleCollapse: () => {},
      selectedEnvironmentId: null,
      onSelectProject: () => {},
      onOpenBoard: () => {},
      onSelectEnvironment: () => {},
      onOpenSettings: () => {},
      onDeleteEnvironment: () => {},
      onStartEnvironment: () => {},
      onStopEnvironment: () => {},
      onRestartEnvironment: () => {},
      onCreateEnvironment: () => {},
    };
    const { container } = renderInAppCommandScope(
      <>
        <SortableProjectGroup {...sharedProps} project={project} environments={[environment]} />
        <SortableProjectGroup {...sharedProps} project={emptyProject} environments={[]} />
        <SortableProjectFolder
          name="Work"
          projectCount={1}
          isCollapsed={false}
          onToggleCollapse={() => {}}
          onRename={() => {}}
          onSort={() => {}}
          onUngroup={() => {}}
        >
          <SortableProjectGroup {...sharedProps} project={nestedProject} environments={[]} />
        </SortableProjectFolder>
      </>,
    );

    const projectWrappers = ["Project One", "Project Two", "Project Three"].map((name) => {
      const header = getProjectHeader(screen.getByRole("button", { name: new RegExp(`^${name}`) }));
      const wrapper = header.parentElement?.parentElement;
      if (!wrapper) throw new Error(`Could not locate wrapper for ${name}`);
      return wrapper;
    });
    for (const wrapper of projectWrappers) {
      const classes = wrapper.className.split(/\s+/);
      expect(classes).toContain("px-2");
      expect(classes).not.toContain("py-0.5");
    }

    const environmentList = screen.getByTestId("sortable-context");
    expect(environmentList.closest(".pb-1") === null).toBe(true);
    expect(
      container
        .querySelector('[data-project-folder-content="Work"]')
        ?.contains(projectWrappers[2]!),
    ).toBe(true);
  });

  test("SortableProjectGroup shows no agent-mail badges", () => {
    const config = structuredClone(appCommandStore(configStore).getInitialState().config);
    config.global.agentMessaging = { ...config.global.agentMessaging!, enabled: true };
    appCommandStore(configStore).setState({ config });
    appCommandStore(agentMailStore).setState({
      summary: new Map([
        [
          "env-1\0agent",
          {
            mailboxId: "env-1\0agent",
            projectId: "project-1",
            environmentId: "env-1",
            tabId: "agent",
            unreadCount: 3,
            userUnseenCount: 3,
            agentUnackedCount: 3,
            pendingInjectCount: 0,
            failedInjectCount: 1,
            revision: 1,
          },
        ],
      ]),
    });

    renderInAppCommandScope(
      <SortableProjectGroup
        project={project}
        workingIds={new Set()}
        environments={[environment]}
        isCollapsed={false}
        isSelected={false}
        onToggleCollapse={() => {}}
        selectedEnvironmentId={null}
        onSelectProject={() => {}}
        onOpenBoard={() => {}}
        onSelectEnvironment={() => {}}
        onOpenSettings={() => {}}
        onDeleteEnvironment={() => {}}
        onStartEnvironment={() => {}}
        onStopEnvironment={() => {}}
        onRestartEnvironment={() => {}}
        onCreateEnvironment={() => {}}
      />,
    );

    expect(screen.queryByLabelText("3 unread agent messages") === null).toBe(true);
    expect(screen.queryByLabelText("Agent message delivery failed") === null).toBe(true);
  });

  test("SortableProjectGroup highlights the header only when isSelected is true", () => {
    const { rerender } = renderInAppCommandScope(
      <SortableProjectGroup
        project={project}
        workingIds={new Set()}
        environments={[environment]}
        isCollapsed={false}
        isSelected={true}
        onToggleCollapse={() => {}}
        selectedEnvironmentId={null}
        onSelectProject={() => {}}
        onOpenBoard={() => {}}
        onSelectEnvironment={() => {}}
        onOpenSettings={() => {}}
        onDeleteEnvironment={() => {}}
        onStartEnvironment={() => {}}
        onStopEnvironment={() => {}}
        onRestartEnvironment={() => {}}
        onCreateEnvironment={() => {}}
      />,
    );

    let projectHeader = getProjectHeader(screen.getByRole("button", { name: /^Project One/i }));
    expect(projectHeader.className).toContain("from-selected");
    // The blue accent bar marks a selected environment, not a selected project.
    expect(projectHeader.className).not.toContain("before:bg-primary");
    expect(projectHeader.className).not.toContain("hover:bg-hover");

    rerender(
      <SortableProjectGroup
        project={project}
        workingIds={new Set()}
        environments={[environment]}
        isCollapsed={false}
        isSelected={false}
        onToggleCollapse={() => {}}
        selectedEnvironmentId={null}
        onSelectProject={() => {}}
        onOpenBoard={() => {}}
        onSelectEnvironment={() => {}}
        onOpenSettings={() => {}}
        onDeleteEnvironment={() => {}}
        onStartEnvironment={() => {}}
        onStopEnvironment={() => {}}
        onRestartEnvironment={() => {}}
        onCreateEnvironment={() => {}}
      />,
    );

    projectHeader = getProjectHeader(screen.getByRole("button", { name: /^Project One/i }));
    expect(projectHeader.className).toContain("border-transparent");
    expect(projectHeader.className).toContain("hover:bg-hover");
    expect(projectHeader.className).not.toContain("from-selected");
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

  function renderProjectGroup(
    overrides: Partial<React.ComponentProps<typeof SortableProjectGroup>> = {},
  ) {
    return renderInAppCommandScope(
      <SortableProjectGroup
        project={project}
        workingIds={new Set()}
        environments={[environment]}
        isCollapsed={false}
        isSelected={false}
        onToggleCollapse={() => {}}
        selectedEnvironmentId="env-1"
        onSelectProject={() => {}}
        onOpenBoard={() => {}}
        onSelectEnvironment={() => {}}
        onOpenSettings={() => {}}
        onDeleteEnvironment={() => {}}
        onStartEnvironment={() => {}}
        onStopEnvironment={() => {}}
        onRestartEnvironment={() => {}}
        onCreateEnvironment={() => {}}
        {...overrides}
      />,
    );
  }

  async function openProjectContextMenu(): Promise<void> {
    fireEvent.contextMenu(screen.getByRole("button", { name: /^Project One/i }));
    await screen.findByRole("menuitem", { name: "Open board" });
  }

  test("SortableProjectGroup opens a GitHub remote as a canonical repository URL", async () => {
    renderProjectGroup();
    await openProjectContextMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: "Open repo on GitHub" }));

    await waitFor(() => {
      expect(openInBrowser).toHaveBeenCalledWith("https://github.com/acme/project-one");
    });
    expect(toastError).not.toHaveBeenCalled();
  });

  test.each(["https://gitlab.com/acme/project-one.git", ""])(
    "SortableProjectGroup hides the GitHub action for unsupported remote %s",
    async (gitUrl) => {
      renderProjectGroup({ project: { ...project, gitUrl } });
      await openProjectContextMenu();

      expect(screen.queryByRole("menuitem", { name: "Open repo on GitHub" }) === null).toBe(true);
      expect(openInBrowser).not.toHaveBeenCalled();
    },
  );

  test("SortableProjectGroup reports a rejected browser launch", async () => {
    openInBrowser.mockImplementationOnce(async () => {
      throw new Error("browser unavailable");
    });
    renderProjectGroup();
    await openProjectContextMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: "Open repo on GitHub" }));

    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith("Could not open repository in browser.");
    });
  });

  test("SortableProjectGroup shows the git url and local path in a hover tooltip", async () => {
    renderProjectGroup();

    const projectButton = screen.getByRole("button", { name: /^Project One/i });
    fireEvent.mouseEnter(projectButton);

    // HoverTooltip opens after a delay and portals its content into document.body.
    await waitFor(() => {
      expect(screen.getByText("https://github.com/acme/project-one.git")).toBeTruthy();
    });
    expect(screen.getByText("/workspace/project-one")).toBeTruthy();
    expect(screen.getByText("Click to open board")).toBeTruthy();
  });

  test("SortableProjectGroup tooltip describes an empty project without a local path", async () => {
    renderProjectGroup({
      project: { ...project, localPath: null },
      environments: [],
      selectedEnvironmentId: null,
    });

    fireEvent.mouseEnter(screen.getByRole("button", { name: /^Project One/i }));

    expect(await screen.findByText("0 environments")).toBeTruthy();
    expect(screen.queryByText("/workspace/project-one") === null).toBe(true);
    expect(screen.queryByText(/running/) === null).toBe(true);
  });

  test("SortableProjectGroup tooltip pluralizes totals and reports only running environments", async () => {
    const stoppedEnvironment: Environment = {
      ...environment,
      id: "env-2",
      name: "Stopped Env",
      status: "stopped",
      order: 1,
    };
    renderProjectGroup({ environments: [environment, stoppedEnvironment] });

    fireEvent.mouseEnter(screen.getByRole("button", { name: /^Project One/i }));

    expect(await screen.findByText("0 of 2 environments active (1 running)")).toBeTruthy();
  });

  test("SortableProjectGroup tooltip omits the running summary when every environment is stopped", async () => {
    const stoppedEnvironments: Environment[] = [
      { ...environment, id: "env-1", status: "stopped" },
      { ...environment, id: "env-2", name: "Stopped Env", status: "stopped", order: 1 },
    ];
    renderProjectGroup({ environments: stoppedEnvironments });

    fireEvent.mouseEnter(screen.getByRole("button", { name: /^Project One/i }));

    expect(await screen.findByText("0 of 2 environments active", { selector: "p" })).toBeTruthy();
    expect(screen.queryByText(/running/) === null).toBe(true);
  });

  test("SortableProjectGroup renders the collapse chevron rotated when expanded", () => {
    const { container } = renderProjectGroup({ isCollapsed: false });

    const chevron = container.querySelector("svg.lucide-chevron-right");
    expect(chevron).not.toBeNull();
    expect(chevron!.getAttribute("class")).toContain("rotate-90");
  });

  test("SortableProjectGroup chevron is not rotated when collapsed", () => {
    const { container } = renderProjectGroup({ isCollapsed: true });

    const chevron = container.querySelector("svg.lucide-chevron-right");
    expect(chevron).not.toBeNull();
    expect(chevron!.getAttribute("class")).not.toContain("rotate-90");
  });

  test("SortableProjectGroup toggles collapse when the chevron is clicked", () => {
    const onToggleCollapse = mock(() => {});
    const { container } = renderProjectGroup({ onToggleCollapse });

    const chevronButton = container.querySelector("svg.lucide-chevron-right")?.closest("button");
    expect(chevronButton).toBeTruthy();

    fireEvent.click(chevronButton!);
    expect(onToggleCollapse).toHaveBeenCalled();
  });

  // The project name is also the drag handle, and dnd-kit's keyboard sensor
  // owns Enter and Space there, so the chevron is the only control a keyboard
  // user can expand a project with. Nothing inside it is text, so without its
  // own label it is announced as an unnamed button and the row becomes
  // keyboard-inoperable in practice. Querying by role and name pins the label
  // and the behaviour together.
  test("SortableProjectGroup names the chevron for the collapse state it applies", () => {
    const onToggleCollapse = mock(() => {});
    const { rerender } = renderProjectGroup({ isCollapsed: true, onToggleCollapse });

    fireEvent.click(screen.getByRole("button", { name: "Expand project Project One" }));
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Collapse project Project One" }) === null).toBe(
      true,
    );

    rerender(
      <SortableProjectGroup
        project={project}
        workingIds={new Set()}
        environments={[environment]}
        isCollapsed={false}
        isSelected={false}
        onToggleCollapse={onToggleCollapse}
        selectedEnvironmentId={null}
        onSelectProject={() => {}}
        onOpenBoard={() => {}}
        onSelectEnvironment={() => {}}
        onOpenSettings={() => {}}
        onDeleteEnvironment={() => {}}
        onStartEnvironment={() => {}}
        onStopEnvironment={() => {}}
        onRestartEnvironment={() => {}}
        onCreateEnvironment={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Collapse project Project One" }));
    expect(onToggleCollapse).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Expand project Project One" }) === null).toBe(
      true,
    );
  });

  test("SortableProjectGroup applies the dragging treatment to the project wrapper", () => {
    sortableState.isDragging = true;
    const { container } = renderProjectGroup();

    expect(container.firstElementChild?.className).toContain("opacity-50");
    expect(container.firstElementChild?.className).toContain("z-50");
  });

  function removalOperation(
    overrides: Partial<NonNullable<RemovalSnapshot["operation"]>>,
  ): NonNullable<RemovalSnapshot["operation"]> {
    return {
      operationId: "op-1",
      revision: 3,
      stage: "completed",
      state: "succeeded",
      actions: [],
      total: 1,
      deleted: 1,
      failed: 0,
      results: [{ environmentId: "env-1", state: "deleted" }],
      omitted: 0,
      ...overrides,
    };
  }

  test("SortableProjectGroup confirms project deletion and closes the dialog", async () => {
    getProjectRemoval.mockClear();
    startProjectRemoval.mockClear();
    // The owner removed the project: the lookup has no review left.
    submittedSnapshot = { installationId: "owner", operation: removalOperation({}), review: null };
    renderProjectGroup();

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Project One/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete project" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Project One");
    // The count comes from the owner's review, not the window's list.
    await waitFor(() => expect(dialog.textContent).toContain("1 environment"));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    });

    expect(startProjectRemoval).toHaveBeenCalledTimes(1);
    const [projectId, requestId, namespace, token] = startProjectRemoval.mock.calls[0]!;
    expect([projectId, namespace, token]).toEqual(["project-1", "ns", "review"]);
    // The outcome is read back by the same request ID.
    await waitFor(() => expect(getProjectRemoval).toHaveBeenCalledWith("project-1", requestId));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    // Radix transitions for a menu followed by a modal can exceed Bun's default
    // ceiling when all root UI suites are sharing a saturated runner.
  }, 15_000);

  test("SortableProjectGroup keeps the delete confirmation open after deletion fails", async () => {
    startProjectRemoval.mockClear();
    submittedSnapshot = {
      ...reviewSnapshot,
      operation: removalOperation({
        state: "partial",
        actions: ["review"],
        deleted: 0,
        failed: 1,
        results: [{ environmentId: "env-1", state: "failed" }],
      }),
    };
    renderProjectGroup();

    fireEvent.contextMenu(screen.getByRole("button", { name: /^Project One/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete project" }));
    const deleteButton = await screen.findByRole("button", { name: "Delete" });
    await waitFor(() => expect(deleteButton.hasAttribute("disabled")).toBe(false));
    await act(async () => {
      fireEvent.click(deleteButton);
    });

    await waitFor(() =>
      expect(screen.getByRole("alertdialog").textContent).toContain("Removal incomplete."),
    );
    expect(startProjectRemoval).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alertdialog").textContent).toContain("env-1 (failed)");
  }, 15_000);

  test("SortableProjectGroup add action does not also trigger project selection", () => {
    const onCreateEnvironment = mock(() => {});
    const onSelectProject = mock(() => {});
    renderProjectGroup({ onCreateEnvironment, onSelectProject });

    fireEvent.click(screen.getByTitle("Create environment"));

    expect(onCreateEnvironment).toHaveBeenCalledTimes(1);
    // The add button stops propagation so it must not select the project too.
    expect(onSelectProject).not.toHaveBeenCalled();
  });

  function renderFolder(
    overrides: Partial<Parameters<typeof SortableProjectFolder>[0]> = {},
  ): ReturnType<typeof render> {
    return renderInAppCommandScope(
      <SortableProjectFolder
        name="Work"
        projectCount={2}
        isCollapsed={false}
        onToggleCollapse={() => {}}
        onRename={() => {}}
        onSort={() => {}}
        onUngroup={() => {}}
        {...overrides}
      >
        <div>Members</div>
      </SortableProjectFolder>,
    );
  }

  async function openRenameDialog(): Promise<HTMLElement> {
    fireEvent.contextMenu(screen.getByTitle("Collapse folder Work"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename folder" }));
    return await screen.findByLabelText("Rename folder Work");
  }

  test("SortableProjectFolder offers its sort action from the context menu", async () => {
    const onSort = mock(() => {});
    renderFolder({ onSort });

    fireEvent.contextMenu(screen.getByTitle("Collapse folder Work"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Sort" }));

    expect(onSort).toHaveBeenCalledTimes(1);
  });

  test("SortableProjectFolder ignores a rename submitted with a blank draft", async () => {
    const onRename = mock(() => {});
    renderFolder({ onRename });

    const input = await openRenameDialog();
    fireEvent.change(input, { target: { value: "   " } });
    // The submit button is disabled for a blank draft, so the reachable path is
    // the form's own submit — pressing Enter in the field.
    fireEvent.submit(input.closest("form")!);

    expect(onRename).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByLabelText("Rename folder Work") === null).toBe(true));
  });

  test("SortableProjectFolder ignores a rename to the name the folder already has", async () => {
    const onRename = mock(() => {});
    renderFolder({ onRename });

    const input = await openRenameDialog();
    // Surrounding whitespace is trimmed before the comparison, so this is the
    // same name rather than a new one.
    fireEvent.change(input, { target: { value: "  Work  " } });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));

    expect(onRename).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByLabelText("Rename folder Work") === null).toBe(true));
  });

  test("SortableProjectFolder resets an abandoned rename draft when the dialog reopens", async () => {
    renderFolder();

    const input = await openRenameDialog();
    fireEvent.change(input, { target: { value: "Personal" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByLabelText("Rename folder Work") === null).toBe(true));

    // Without the resync the abandoned draft would still be there, so the next
    // rename would submit a name the user typed for a gesture they cancelled.
    const reopened = await openRenameDialog();
    expect((reopened as HTMLInputElement).value).toBe("Work");
  });

  test("SortableProjectFolder collapse controls report and toggle the folder state", () => {
    const onToggleCollapse = mock(() => {});
    const { rerender } = renderFolder({ isCollapsed: true, onToggleCollapse });

    const header = screen.getByTitle("Expand folder Work");
    expect(header.getAttribute("aria-expanded")).toBe("false");
    // Members are unmounted rather than hidden: a registered sortable node the
    // user cannot see would still resolve drops.
    expect(document.querySelector('[data-project-folder-content="Work"]') === null).toBe(true);

    fireEvent.click(header);
    expect(onToggleCollapse).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Expand folder Work" }));
    expect(onToggleCollapse).toHaveBeenCalledTimes(2);

    rerender(
      <SortableProjectFolder
        name="Work"
        projectCount={2}
        isCollapsed={false}
        onToggleCollapse={onToggleCollapse}
        onRename={() => {}}
        onSort={() => {}}
        onUngroup={() => {}}
      >
        <div>Members</div>
      </SortableProjectFolder>,
    );
    expect(screen.getByTitle("Collapse folder Work").getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[data-project-folder-content="Work"]')).not.toBeNull();
  });
});
