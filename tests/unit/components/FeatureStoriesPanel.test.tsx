import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { kanbanTask } from "@/test/kanban-task";
import { FeatureStoriesPanel, storyTicket } from "@/components/kanban/FeatureStoriesPanel";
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
  const onBuild = mock((_taskId: string) => {});
  renderInAppCommandScope(
    <FeatureStoriesPanel
      feature={feature}
      board={new Map(board.map((task) => [task.id, task]))}
      onOpenStory={onOpenStory}
      onOpenTicket={onOpenTicket}
      onBuild={onBuild}
    />,
  );
  return { onOpenStory, onOpenTicket, onBuild };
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

  test("a linked story reads its own ticket's current text and state", () => {
    setBoard({ tasksSource: "backend", taskLoadResult: "loaded" });
    renderPanel(plan({ stories: [story({ ticketId: "task-1" })] }), [ticket()]);
    const row = storyRow();
    expect(within(row).getByText("Ticket as first built")).toBeTruthy();
    expect(within(row).getByText("Ticket description")).toBeTruthy();
    expect(within(row).getByText("1 criterion")).toBeTruthy();
    expect(within(row).getByText("In progress")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Build Ticket as first built" })).toBeTruthy();
    expect(screen.getByText("0 of 1 done")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Build ticket" }) === null).toBe(true);
  });

  test("an unlinked story is a draft with no build or refine action", () => {
    renderPanel(plan({ stories: [story({ description: "", acceptanceCriteria: [] })] }));
    const row = storyRow();
    expect(within(row).getByText("Refined story title")).toBeTruthy();
    expect(within(row).getByText("0 criteria")).toBeTruthy();
    expect(within(row).getByText("Draft")).toBeTruthy();
    expect(within(row).queryByRole("button", { name: /^Build/ }) === null).toBe(true);
    expect(within(row).queryByRole("button", { name: "Refine" }) === null).toBe(true);
  });

  test("a linked story is loading until the board is read", () => {
    setBoard({ tasksSource: "none", taskLoadResult: null });
    renderPanel(plan({ stories: [story({ ticketId: "task-1" })] }));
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
    renderPanel(plan({ stories: [story({ ticketId: "task-1" })] }));
    expect(screen.getByRole("alert").textContent).toContain("Could not refresh Kanban");
    expect(within(storyRow()).getByText("Ticket unavailable")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(loadTasks).toHaveBeenCalledWith("project-1");
  });

  test("a plan with no linked tickets shows no board alert even when the board failed", () => {
    setBoard({ tasksSource: "none", taskLoadResult: "failed" });
    renderPanel(plan());
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(screen.queryByRole("region", { name: "Build ticket" }) === null).toBe(true);
  });

  test("building, refining and opening a legacy plan ticket call their handlers", () => {
    setBoard({ tasksSource: "backend", taskLoadResult: "loaded" });
    const linked = ticket();
    const legacy = ticket({ id: "task-plan", title: "Whole plan ticket", status: "review" });
    const { onOpenStory, onOpenTicket, onBuild } = renderPanel(
      plan({ buildTaskId: "task-plan", stories: [story({ ticketId: "task-1" })] }),
      [linked, legacy],
    );
    const built = screen.getByRole("region", { name: "Build ticket" });
    expect(within(built).getByText("Review")).toBeTruthy();
    fireEvent.click(within(built).getByRole("button", { name: /^Whole plan ticket/ }));
    expect(onOpenTicket).toHaveBeenCalledWith(legacy);
    fireEvent.click(within(storyRow()).getByRole("button", { name: "Refine" }));
    expect(onOpenStory).toHaveBeenCalledWith("story-1");
    fireEvent.click(
      within(storyRow()).getByRole("button", { name: "Build Ticket as first built" }),
    );
    expect(onBuild).toHaveBeenCalledWith("task-1");
  });
});

describe("storyTicket", () => {
  const board = new Map([["task-1", ticket({ status: "done" })]]);

  test("follows the story's own ticket", () => {
    expect(storyTicket({}, board, true).status).toBe("draft");
    expect(storyTicket({ ticketId: "task-1" }, board, true).status).toBe("done");
    expect(storyTicket({ ticketId: "gone" }, board, false).status).toBe("loading");
    expect(storyTicket({ ticketId: "gone" }, board, true).status).toBe("unavailable");
  });
});
