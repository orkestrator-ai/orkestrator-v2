import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { kanbanTask } from "@/test/kanban-task";
import { FeatureStoriesPanel, featureBuildTicket } from "@/components/kanban/FeatureStoriesPanel";
import type { FeaturePlan, FeatureStoryCard } from "@/lib/backend";
import { kanbanStore, type KanbanState, type KanbanTask } from "@/stores/kanbanStore";

const NOW = "2026-01-01T00:00:00.000Z";
const initialKanbanState = appCommandStore(kanbanStore).getState();

function story(overrides: Partial<FeatureStoryCard> = {}): FeatureStoryCard {
  return {
    id: "story-1",
    title: "Refined story title",
    description: "Refined story description",
    acceptanceCriteria: ["one", "two", "three"],
    messages: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function plan(overrides: Partial<FeaturePlan> = {}): FeaturePlan {
  return {
    id: "feature-1",
    projectId: "project-1",
    title: "Feature",
    status: "stories",
    summary: "",
    messages: [],
    stories: [story()],
    createdAt: NOW,
    updatedAt: NOW,
    order: 0,
    ...overrides,
  };
}

function ticket(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return kanbanTask({
    id: "task-1",
    projectId: "project-1",
    title: "Ticket as first built",
    description: "Ticket description",
    acceptanceCriteria: "- only one",
    status: "in-progress",
    comments: [],
    images: [],
    createdAt: NOW,
    order: 0,
    ...overrides,
  });
}

function setBoard(state: Partial<KanbanState>) {
  appCommandStore(kanbanStore).setState({ currentProjectId: "project-1", ...state });
}

function renderPanel(feature: FeaturePlan, board: KanbanTask[] = []) {
  const onOpenStory = mock((_id: string) => {});
  const onOpenTicket = mock((_task: KanbanTask) => {});
  renderInAppCommandScope(
    <FeatureStoriesPanel
      feature={feature}
      board={new Map(board.map((task) => [task.id, task]))}
      onOpenStory={onOpenStory}
      onOpenTicket={onOpenTicket}
    />,
  );
  return { onOpenStory, onOpenTicket };
}

function storyRow() {
  return within(screen.getByRole("list", { name: "Stories" })).getByRole("article");
}

describe("FeatureStoriesPanel", () => {
  beforeEach(() => {
    cleanup();
    appCommandStore(kanbanStore).setState({ ...initialKanbanState, tasks: [] });
  });

  afterEach(() => {
    cleanup();
    appCommandStore(kanbanStore).setState({ ...initialKanbanState, tasks: [] });
  });

  test("rows show the story as refined, not the built ticket's text", () => {
    setBoard({ tasksSource: "backend", taskLoadResult: "loaded" });
    renderPanel(plan({ buildTaskId: "task-1" }), [ticket()]);
    const row = storyRow();
    expect(within(row).getByText("Refined story title")).toBeTruthy();
    expect(within(row).getByText("Refined story description")).toBeTruthy();
    expect(within(row).getByText("3 criteria")).toBeTruthy();
    expect(within(row).queryByText("Ticket as first built") === null).toBe(true);
    // The story's state is the plan ticket's, shown once more on the ticket row.
    expect(within(row).getByText("In progress")).toBeTruthy();
    const built = screen.getByRole("region", { name: "Build ticket" });
    expect(within(built).getByText("Ticket as first built")).toBeTruthy();
    expect(within(built).getByText(/Refining a story changes the plan/)).toBeTruthy();
  });

  test("a story without a description or criteria still renders its title", () => {
    renderPanel(plan({ stories: [story({ description: "", acceptanceCriteria: [] })] }));
    const row = storyRow();
    expect(within(row).getByText("Refined story title")).toBeTruthy();
    expect(within(row).getByText("0 criteria")).toBeTruthy();
    expect(within(row).getByText("Draft")).toBeTruthy();
  });

  test("the plan ticket is loading until the board is read", () => {
    setBoard({ tasksSource: "none", taskLoadResult: null });
    renderPanel(plan({ buildTaskId: "task-1" }));
    expect(within(storyRow()).getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("alert") === null).toBe(true);
  });

  test("a failed board read shows a Retry for the board and an unavailable ticket", () => {
    const loadTasks = mock(async (_projectId: string) => {});
    setBoard({
      tasksSource: "none",
      taskLoadResult: "failed",
      loadTasks: loadTasks as unknown as KanbanState["loadTasks"],
    });
    renderPanel(plan({ buildTaskId: "task-1" }));
    expect(screen.getByRole("alert").textContent).toContain("Could not refresh Kanban");
    expect(within(storyRow()).getByText("Ticket unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(loadTasks).toHaveBeenCalledWith("project-1");
  });

  test("an unbuilt plan shows no board alert even when the board failed", () => {
    setBoard({ tasksSource: "none", taskLoadResult: "failed" });
    renderPanel(plan());
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(screen.queryByRole("region", { name: "Build ticket" }) === null).toBe(true);
  });

  test("opening the build ticket and refining a story call their handlers", () => {
    setBoard({ tasksSource: "backend", taskLoadResult: "loaded" });
    const built = ticket();
    const { onOpenStory, onOpenTicket } = renderPanel(plan({ buildTaskId: "task-1" }), [built]);
    fireEvent.click(
      within(screen.getByRole("region", { name: "Build ticket" })).getByRole("button", {
        name: /^Ticket as first built/,
      }),
    );
    expect(onOpenTicket).toHaveBeenCalledWith(built);
    fireEvent.click(within(storyRow()).getByRole("button", { name: "Refine" }));
    expect(onOpenStory).toHaveBeenCalledWith("story-1");
  });
});

describe("featureBuildTicket", () => {
  const board = new Map([["task-1", ticket({ status: "done" })]]);

  test("follows the plan's recorded build ticket", () => {
    expect(featureBuildTicket({}, board, true).status).toBe("draft");
    expect(featureBuildTicket({ buildTaskId: "task-1" }, board, true).status).toBe("done");
    expect(featureBuildTicket({ buildTaskId: "gone" }, board, false).status).toBe("loading");
    expect(featureBuildTicket({ buildTaskId: "gone" }, board, true).status).toBe("unavailable");
  });
});
