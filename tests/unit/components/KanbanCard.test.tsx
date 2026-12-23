import { buildPipelineStore } from "@/stores/buildPipelineStore";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import * as realDndCore from "@dnd-kit/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { kanbanStore, type KanbanTask } from "@/stores/kanbanStore";
import type { ComponentProps } from "react";
import { ticketContentFromSections } from "@orkestrator/protocol/ticket-sections";

const realDndCoreSnapshot = { ...realDndCore };
const draggableState = {
  isDragging: false,
  setNodeRef: mock(() => {}),
};

mock.module("@dnd-kit/core", () => ({
  ...realDndCoreSnapshot,
  useDraggable: mock(() => ({
    attributes: {},
    listeners: {},
    setNodeRef: draggableState.setNodeRef,
    transform: null,
    isDragging: draggableState.isDragging,
  })),
}));

// The real context menu is Radix-portal + pointer driven, which behaves
// inconsistently across the shared Bun test process (act configuration and the
// global mock installed by EnvironmentItem.test.tsx both leak in). Mock it
// locally with the same shape EnvironmentItem uses so this suite is
// deterministic regardless of file execution order.
mock.module("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="context-menu-content">{children}</div>
  ),
  ContextMenuItem: ({
    children,
    disabled,
    onClick,
    onSelect,
  }: {
    children: React.ReactNode;
    disabled?: boolean;
    onClick?: () => void;
    onSelect?: () => void;
  }) => (
    <div
      role="menuitem"
      aria-disabled={disabled ? "true" : undefined}
      onClick={
        disabled
          ? undefined
          : () => {
              onClick?.();
              onSelect?.();
            }
      }
    >
      {children}
    </div>
  ),
  ContextMenuSeparator: () => <hr />,
}));

import { KanbanCard } from "@/components/kanban/KanbanCard";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import { kanbanTask } from "../../../apps/web/src/test/kanban-task";

const DndContext = realDndCoreSnapshot.DndContext;

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return kanbanTask({
    id: "task-1",
    projectId: "project-1",
    title: "Stuck build task",
    description: "Needs reset",
    acceptanceCriteria: "",
    status: "backlog",
    comments: [],
    images: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    order: 0,
    ...overrides,
  });
}

function renderCard(task: KanbanTask, props: Partial<ComponentProps<typeof KanbanCard>> = {}) {
  return renderInAppCommandScope(
    <DndContext>
      <KanbanCard task={task} onClick={() => {}} {...props} />
    </DndContext>,
  );
}

describe("KanbanCard ticket sections", () => {
  afterEach(cleanup);

  test("shows the first prose section, not the headed description mirror", () => {
    renderCard(
      makeTask({
        ...ticketContentFromSections("work-brief", { problem: "Tickets are blobs." }),
      }),
    );
    expect(screen.getByText("Tickets are blobs.")).toBeTruthy();
    expect(screen.queryByText(/## Problem/) === null).toBe(true);
  });

  test("shows a criteria tally once Verify has checked something", () => {
    const check = {
      status: "passed" as const,
      evidence: "e",
      checkedAt: "2026-10-28T00:00:00.000Z",
      source: "verify" as const,
    };
    renderCard(
      makeTask({
        ...ticketContentFromSections("feature", {
          acceptanceCriteria: [
            { id: "ac-1", text: "A", check },
            { id: "ac-2", text: "B" },
          ],
        }),
      }),
    );
    expect(screen.getByTestId("kanban-card-criteria").textContent).toBe("1/2");
    cleanup();
    renderCard(makeTask({ acceptanceCriteria: "- A\n- B" }));
    expect(screen.queryByTestId("kanban-card-criteria") === null).toBe(true);
  });

  test("shows when the ticket was last updated, with the exact times as its tooltip", () => {
    // Past the whole minute, as the card's clock reads time to the minute.
    const updatedAt = new Date(Date.now() - 3 * 3600 * 1000 - 120_000).toISOString();
    renderCard(makeTask({ updatedAt }));
    const time = screen.getByTestId("kanban-card-updated-at");
    expect(time.textContent).toBe("Updated 3h ago");
    expect(time.getAttribute("datetime")).toBe(updatedAt);
    expect(time.getAttribute("title")).toContain("Updated ");
    expect(time.getAttribute("title")).toContain("Created ");
    expect(time.getAttribute("title")).not.toContain("Invalid");
  });
});

describe("KanbanCard", () => {
  afterEach(() => {
    cleanup();
    draggableState.isDragging = false;
    draggableState.setNodeRef.mockClear();
  });

  afterAll(() => {
    mock.module("@dnd-kit/core", () => realDndCoreSnapshot);
  });

  test("right-click menu can clear a linked build status", async () => {
    const task = makeTask({ environmentId: "env-1", buildPipelineId: "pipeline-1" });
    const onClearStatus = mock(() => {});

    renderCard(task, {
      canClearStatus: true,
      onClearStatus,
      buildPhase: "paused",
    });

    fireEvent.contextMenu(screen.getByText("Stuck build task"));

    await waitFor(() => {
      expect(screen.getByText("Clear status")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Clear status"));

    expect(onClearStatus).toHaveBeenCalledWith(task);
  });

  test("right-click menu opens, builds and deletes the ticket", () => {
    const task = makeTask();
    const onClick = mock(() => {});
    const onBuild = mock(() => {});
    const onDelete = mock(() => {});
    renderCard(task, { onClick, onBuild, onDelete });

    const menu = screen.getByTestId("context-menu-content");
    const items = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
    expect(items).toEqual(["Open", "Build…", "Delete…"]);

    fireEvent.click(within(menu).getByRole("menuitem", { name: "Open" }));
    expect(onClick).toHaveBeenCalledTimes(1);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Build…" }));
    expect(onBuild).toHaveBeenCalledWith(task);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete…" }));
    expect(onDelete).toHaveBeenCalledWith(task);
  });

  test("right-click Build… is off, with the reason, while the ticket's build runs", () => {
    const onBuild = mock(() => {});
    renderCard(makeTask({ environmentId: "env-1" }), {
      onBuild,
      onDelete: () => {},
      buildPhase: "building",
    });

    const build = within(screen.getByTestId("context-menu-content")).getByRole("menuitem", {
      name: /Build…/,
    });
    expect(build.getAttribute("aria-disabled")).toBe("true");
    expect(build.textContent).toContain("A build of this ticket is still running");
    fireEvent.click(build);
    expect(onBuild).not.toHaveBeenCalled();
  });

  test("the drag preview has no right-click menu", () => {
    renderCard(makeTask(), { isDragOverlay: true, onBuild: () => {}, onDelete: () => {} });
    expect(screen.queryByTestId("context-menu-content") === null).toBe(true);
  });

  test("does not render clear status menu item for unlinked cards", () => {
    renderCard(makeTask(), { canClearStatus: false });

    expect(screen.queryByText("Clear status") === null).toBe(true);
  });

  test("does not render clear status menu item while a build is active", () => {
    // canClearStatus is computed by KanbanBoard; an actively-building card is
    // passed canClearStatus={false} so the action is never offered mid-build.
    renderCard(makeTask({ environmentId: "env-1" }), {
      canClearStatus: false,
      buildPhase: "building",
    });

    expect(screen.queryByText("Clear status") === null).toBe(true);
  });

  test("shows the linked environment name in the card footer", () => {
    renderCard(makeTask({ environmentId: "env-1", comments: [] }), {
      environmentName: "attach-images-to",
    });

    expect(screen.getByText("attach-images-to")).toBeTruthy();
  });

  test("separates the comment count from the environment name when both are shown", () => {
    renderCard(
      makeTask({
        environmentId: "env-1",
        comments: [
          {
            id: "c-1",
            text: "hi",
            createdAt: "2026-01-01T00:00:00.000Z",
          } as KanbanTask["comments"][number],
        ],
      }),
      { environmentName: "fix-provider-icons" },
    );

    expect(screen.getByText("1")).toBeTruthy();
    expect(screen.getByText("fix-provider-icons")).toBeTruthy();
    expect(screen.getByText("|")).toBeTruthy();
  });

  test("renders no footer at all when there is neither a comment nor an environment", () => {
    renderCard(makeTask());

    expect(screen.queryByText("|") === null).toBe(true);
  });

  test("gives the card the accent colour of the column it sits in", () => {
    const { container } = renderCard(makeTask({ status: "review" }));

    expect(container.querySelector(".bg-amber-500")).toBeTruthy();
  });

  test("the Open affordance opens the task without needing the card body click", () => {
    const onClick = mock(() => {});
    renderCard(makeTask(), { onClick });

    fireEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(onClick).toHaveBeenCalledTimes(1);
  });

  test("reserves an action row and keeps the actions visible without hovering", () => {
    renderCard(makeTask({ description: "" }));

    const card = screen.getByTestId("kanban-card");
    expect(
      card.querySelector(".flex-wrap")?.contains(screen.getByRole("button", { name: "Open" })),
    ).toBe(true);
    expect(screen.getByRole("button", { name: "Open" }).className).not.toContain("opacity-0");
    expect(screen.getByRole("button", { name: /Task actions/ }).className).not.toContain(
      "opacity-0",
    );
  });

  test("the Open task dropdown command invokes the card callback exactly once", () => {
    const onClick = mock(() => {});
    renderCard(makeTask(), { onClick });

    fireEvent.pointerDown(screen.getByRole("button", { name: /Task actions/ }));
    const menu = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]');
    expect(menu).toBeTruthy();
    fireEvent.click(within(menu!).getByRole("menuitem", { name: "Open task" }));

    expect(onClick).toHaveBeenCalledTimes(1);
  });

  test("the Clear status dropdown command does not open the task", () => {
    const task = makeTask({ environmentId: "env-1" });
    const onClick = mock(() => {});
    const onClearStatus = mock(() => {});
    renderCard(task, { canClearStatus: true, onClick, onClearStatus });

    fireEvent.pointerDown(screen.getByRole("button", { name: /Task actions/ }));
    const menu = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]');
    expect(menu).toBeTruthy();
    fireEvent.click(within(menu!).getByRole("menuitem", { name: "Clear status" }));

    expect(onClearStatus).toHaveBeenCalledTimes(1);
    expect(onClearStatus).toHaveBeenCalledWith(task);
    expect(onClick).not.toHaveBeenCalled();
  });

  test("Run graph… hands the ticket to the launcher without opening the task", () => {
    const task = makeTask();
    const onClick = mock(() => {});
    const onRunGraph = mock(() => {});
    renderCard(task, { onClick, onRunGraph });

    fireEvent.pointerDown(screen.getByRole("button", { name: /Task actions/ }));
    const menu = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]');
    expect(menu).toBeTruthy();
    fireEvent.click(within(menu!).getByRole("menuitem", { name: "Run graph…" }));

    expect(onRunGraph).toHaveBeenCalledWith(task);
    expect(onClick).not.toHaveBeenCalled();
  });

  test("the dropdown omits Clear status when clearing is not allowed", async () => {
    renderCard(makeTask(), { canClearStatus: false });

    fireEvent.pointerDown(screen.getByRole("button", { name: /Task actions/ }));
    const menu = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]');
    expect(menu).toBeTruthy();
    expect(within(menu!).getByRole("menuitem", { name: "Open task" })).toBeTruthy();
    expect(within(menu!).queryByRole("menuitem", { name: "Clear status" }) === null).toBe(true);

    fireEvent.keyDown(menu!, { key: "Escape" });
    await waitFor(() => {
      expect(document.querySelector('[data-slot="dropdown-menu-content"]') === null).toBe(true);
    });
  });

  test("renders a size-matched placeholder while dragging and restores the card afterward", () => {
    draggableState.isDragging = true;
    const task = makeTask({
      title: "A title long enough to wrap across two lines on the source card",
      description: "Two lines of detail",
    });
    const view = renderCard(task, { environmentName: "attach-images-to" });

    const placeholder = screen.getByTestId("kanban-card-drop-placeholder");
    expect(screen.queryByTestId("kanban-card") === null).toBe(true);
    expect(placeholder.querySelector("h4")?.className).toContain("line-clamp-2");
    expect(placeholder.querySelector(".pl-4")).toBeTruthy();
    expect(placeholder.querySelector("[inert]")?.textContent).toContain("Open");
    expect(draggableState.setNodeRef).toHaveBeenCalled();

    draggableState.isDragging = false;
    view.rerender(
      <DndContext>
        <KanbanCard task={task} onClick={() => {}} environmentName="attach-images-to" />
      </DndContext>,
    );

    expect(screen.getByTestId("kanban-card")).toBeTruthy();
    expect(screen.queryByTestId("kanban-card-drop-placeholder") === null).toBe(true);
  });

  test("the drag placeholder keeps the same wrapping label row as the card", () => {
    const labels = ["x".repeat(50), "y".repeat(50), "z".repeat(50), "extra"];
    draggableState.isDragging = true;
    renderCard(makeTask({ labels }));
    const placeholder = screen.getByTestId("kanban-card-drop-placeholder");
    const row = within(placeholder).getByTestId("kanban-card-labels");
    expect(row.className).toContain("flex-wrap");
    expect(within(row).getAllByTestId("kanban-card-label")).toHaveLength(3);
    expect(within(row).getByText("+1")).toBeTruthy();
    expect(placeholder.querySelector(".invisible")?.contains(row)).toBe(true);
  });

  test("the drag overlay copy carries no interactive controls", () => {
    renderCard(makeTask({ environmentId: "env-1" }), {
      isDragOverlay: true,
      canClearStatus: true,
      environmentName: "attach-images-to",
    });

    expect(screen.getByText("attach-images-to")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open" }) === null).toBe(true);
    expect(screen.queryByRole("button", { name: /Task actions/ }) === null).toBe(true);
  });
});

test.each([
  ["after-fixes", "preparing-package", "Testing"],
  ["after-fixes", "reworking", "Fixing"],
  [undefined, "preparing-package", "Preparing Package"],
] as const)("a build with test order %s in %s is badged %s", (testOrder, phase, label) => {
  const previous = appCommandStore(buildPipelineStore).getState().pipelines;
  const pipeline = {
    id: "p-1",
    taskId: "task-1",
    phase,
    testOrder,
    createdAt: "2026-02-01",
  } as BuildPipeline;
  try {
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map([[pipeline.id, pipeline]]) });
    renderCard(makeTask({ buildPipelineId: "p-1" }));
    expect(screen.getByText(label)).toBeTruthy();
  } finally {
    cleanup();
    appCommandStore(buildPipelineStore).setState({ pipelines: previous });
  }
});

test.each([undefined, "current"])(
  "the badge uses one current pipeline with link %s despite older runs",
  (buildPipelineId) => {
    const previous = appCommandStore(buildPipelineStore).getState().pipelines;
    const older = {
      id: "old",
      taskId: "task-1",
      phase: "complete",
      createdAt: "2026-01-01",
      delivery: { policy: "push-no-pr" },
    } as BuildPipeline;
    const current = {
      id: "current",
      taskId: "task-1",
      phase: "creating-pr",
      createdAt: "2026-02-01",
      delivery: { policy: "open-pr" },
    } as BuildPipeline;
    try {
      appCommandStore(buildPipelineStore).setState({
        pipelines: new Map([
          [older.id, older],
          [current.id, current],
        ]),
      });
      renderCard(makeTask({ buildPipelineId }), { buildPhase: "complete" });
      expect(screen.getByText("Creating PR")).toBeTruthy();
      expect(screen.queryByText("Pushing") === null).toBe(true);
    } finally {
      cleanup();
      appCommandStore(buildPipelineStore).setState({ pipelines: previous });
    }
  },
);

describe("KanbanCard labels", () => {
  afterEach(cleanup);

  test("shows each label of the ticket, folding the rest into a count", () => {
    renderCard(makeTask({ title: "Recurring job fails", labels: ["improvement"] }));
    expect(screen.getByTestId("kanban-card-label").textContent).toBe("improvement");
    cleanup();
    renderCard(makeTask({ labels: ["a", "b", "c", "d", "e"] }));
    expect(screen.getAllByTestId("kanban-card-label").map((el) => el.textContent)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(within(screen.getByTestId("kanban-card-labels")).getByText("+2")).toBeTruthy();
  });

  test("shows no label row for a ticket without labels", () => {
    renderCard(makeTask());
    expect(screen.queryByTestId("kanban-card-labels") === null).toBe(true);
  });
});

describe("KanbanCard environment failures", () => {
  afterEach(() => {
    cleanup();
    appCommandStore(kanbanStore).setState({ buildStarts: new Map() });
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map() });
  });

  const environmentLabel = () => screen.getByTestId("kanban-card-environment");

  test("a healthy environment name stays muted", () => {
    renderCard(makeTask({ environmentId: "env-1" }), {
      environmentName: "fix-provider-icons",
      environmentStatus: "running",
    });
    expect(environmentLabel().getAttribute("data-environment-error")).toBeNull();
    expect(environmentLabel().className).not.toContain("text-failure");
  });

  test("a failed build start before any environment exists shows a red placeholder", () => {
    appCommandStore(kanbanStore).setState({
      buildStarts: new Map([
        ["task-1", { status: "failed", error: "Docker is not running", failedAt: "2026-11-29" }],
      ]),
    });
    renderCard(makeTask());
    expect(environmentLabel().textContent).toBe("Environment failed");
    expect(environmentLabel().className).toContain("text-failure");
    expect(environmentLabel().getAttribute("title")).toBe("Environment: Docker is not running");
  });

  test("a pipeline that failed setting up its environment paints the name red", () => {
    const failed = {
      id: "p-1",
      taskId: "task-1",
      environmentId: "env-1",
      phase: "failed",
      error: "Environment setup script failed",
      failureContext: { phase: "waiting-for-setup", kind: "stage-transition" },
      createdAt: "2026-11-29",
    } as BuildPipeline;
    appCommandStore(buildPipelineStore).setState({ pipelines: new Map([[failed.id, failed]]) });
    renderCard(makeTask({ environmentId: "env-1", buildPipelineId: "p-1" }), {
      environmentName: "kanban-build",
    });
    expect(environmentLabel().textContent).toBe("kanban-build");
    expect(environmentLabel().getAttribute("data-environment-error")).toBe("true");
    expect(environmentLabel().className).toContain("text-failure");
  });

  test("a build that failed after setup, or was cancelled during it, does not", () => {
    const pipelines = [
      {
        id: "p-1",
        taskId: "task-1",
        phase: "failed",
        error: "Review failed",
        failureContext: { phase: "reviewing", kind: "stage-transition" },
        createdAt: "2026-11-29",
      },
      {
        id: "p-2",
        taskId: "task-2",
        phase: "failed",
        error: "Build cancelled",
        cancelledAt: "2026-11-29",
        failureContext: { phase: "creating-environment", kind: "stage-transition" },
        createdAt: "2026-11-29",
      },
    ] as BuildPipeline[];
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map(pipelines.map((pipeline) => [pipeline.id, pipeline])),
    });
    for (const pipeline of pipelines) {
      renderCard(makeTask({ id: pipeline.taskId, buildPipelineId: pipeline.id }), {
        environmentName: "kanban-build",
      });
      expect(environmentLabel().getAttribute("data-environment-error")).toBeNull();
      cleanup();
    }
  });

  test("an environment that reports an error paints the name red", () => {
    renderCard(makeTask({ environmentId: "env-1" }), {
      environmentName: "kanban-build",
      environmentStatus: "error",
    });
    expect(environmentLabel().className).toContain("text-failure");
  });

  test("a replacement failure leaves the previous healthy environment name muted", () => {
    appCommandStore(kanbanStore).setState({
      buildStarts: new Map([
        ["task-1", { status: "failed", error: "Remote setup failed", failedAt: "2026-11-29" }],
      ]),
    });
    renderCard(makeTask({ environmentId: "env-1" }), {
      environmentName: "previous-environment",
      environmentStatus: "running",
    });
    expect(environmentLabel().textContent).toBe("previous-environment");
    expect(environmentLabel().className).not.toContain("text-failure");
    const error = screen.getByTestId("kanban-card-build-error");
    expect(error.textContent).toBe("Environment failed");
    expect(error.className).toContain("text-failure");
    expect(error.getAttribute("title")).toBe("Environment: Remote setup failed");
  });

  test("a start in flight hides the earlier failure, disables Build… and removes Clear status from both menus", () => {
    appCommandStore(kanbanStore).setState({
      buildStarts: new Map([["task-1", { status: "starting", startedAt: "2026-11-29" }]]),
    });
    renderCard(makeTask({ environmentId: "env-1" }), {
      environmentName: "kanban-build",
      environmentStatus: "error",
      onBuild: () => {},
      canClearStatus: true,
      onClearStatus: () => {},
    });
    expect(environmentLabel().getAttribute("data-environment-error")).toBeNull();
    const build = within(screen.getByTestId("context-menu-content")).getByRole("menuitem", {
      name: /Build…/,
    });
    expect(build.getAttribute("aria-disabled")).toBe("true");
    expect(build.textContent).toContain("This ticket's build is starting");
    expect(screen.getByRole("button", { name: /^Building / }).hasAttribute("disabled")).toBe(true);
    expect(
      within(screen.getByTestId("context-menu-content")).queryByRole("menuitem", {
        name: "Clear status",
      }) === null,
    ).toBe(true);
    fireEvent.pointerDown(screen.getByRole("button", { name: /Task actions/ }));
    const menu = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]');
    expect(menu).toBeTruthy();
    expect(within(menu!).queryByRole("menuitem", { name: "Clear status" }) === null).toBe(true);
  });
});

test("an unlinked card follows its task's newest pipeline as pipelines are written (1004, R-11)", () => {
  const previous = appCommandStore(buildPipelineStore).getState().pipelines;
  const pipeline = (id: string, taskId: string, phase: string, createdAt: string) =>
    ({ id, taskId, phase, createdAt, delivery: { policy: "open-pr" } }) as BuildPipeline;
  const other = pipeline("other", "task-2", "creating-pr", "2026-03-01");
  const first = pipeline("first", "task-1", "reviewing", "2026-01-01");
  try {
    appCommandStore(buildPipelineStore).setState({
      pipelines: new Map([
        [other.id, other],
        [first.id, first],
      ]),
    });
    renderCard(makeTask(), { buildPhase: "complete" });
    expect(screen.getByText("Reviewing")).toBeTruthy();

    const newer = pipeline("newer", "task-1", "creating-pr", "2026-02-01");
    act(() => {
      appCommandStore(buildPipelineStore).setState({
        pipelines: new Map([
          [other.id, other],
          [first.id, first],
          [newer.id, newer],
        ]),
      });
    });
    expect(screen.getByText("Creating PR")).toBeTruthy();
    expect(screen.queryByText("Reviewing") === null).toBe(true);
  } finally {
    cleanup();
    appCommandStore(buildPipelineStore).setState({ pipelines: previous });
  }
});
