/**
 * ui-performance 3002 (IN-6d): a change to one ticket re-renders that ticket's
 * card only, including when a board read delivers every ticket as a fresh
 * object. Cards are counted through a wrapper that uses the real card's prop
 * comparison, so the count follows the same decision the real `memo` makes.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import { memo, type ComponentProps } from "react";
import * as realKanbanCard from "@/components/kanban/KanbanCard";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { buildPipelineStore } from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import { kanbanStore, type KanbanState, type KanbanTask } from "@/stores/kanbanStore";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";

const realKanbanCardSnapshot = { ...realKanbanCard };
const RealKanbanCard = realKanbanCard.KanbanCard;
const cardRenders = new Map<string, number>();

mock.module("@/components/kanban/KanbanCard", () => ({
  ...realKanbanCardSnapshot,
  KanbanCard: memo(function CountedKanbanCard(props: ComponentProps<typeof RealKanbanCard>) {
    cardRenders.set(props.task.id, (cardRenders.get(props.task.id) ?? 0) + 1);
    return <RealKanbanCard {...props} />;
  }, realKanbanCardSnapshot.kanbanCardPropsEqual),
}));

afterAll(() => {
  mock.module("@/components/kanban/KanbanCard", () => realKanbanCardSnapshot);
});

const { KanbanBoard } = await import("@/components/kanban/KanbanBoard");

const initialKanban = appCommandStore(kanbanStore).getState();
const initialProjects = appCommandStore(projectStore).getState();
const initialEnvironments = appCommandStore(environmentStore).getState();
const initialPipelines = appCommandStore(buildPipelineStore).getState();
const initialUI = appCommandStore(uiStore).getState();

function ticket(index: number, overrides: Partial<KanbanTask> = {}): KanbanTask {
  return {
    id: `task-${index}`,
    projectId: "project-1",
    title: `Ticket ${index}`,
    description: "",
    acceptanceCriteria: "",
    kind: "feature",
    sections: { summary: `Summary ${index}` },
    status: index % 2 === 0 ? "backlog" : "in-progress",
    comments: [],
    images: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    order: index,
    ...overrides,
  };
}

beforeEach(() => {
  appCommandStore(projectStore).setState({
    projects: [
      {
        id: "project-1",
        name: "Project",
        gitUrl: "https://github.com/acme/repo.git",
        localPath: null,
        addedAt: "2026-01-01T00:00:00.000Z",
        order: 0,
      },
    ],
    isLoading: false,
    error: null,
  });
  appCommandStore(kanbanStore).setState({
    tasks: Array.from({ length: 6 }, (_, index) => ticket(index)),
    pendingTasks: [],
    buildStarts: new Map(),
    currentProjectId: "project-1",
    tasksSource: "backend",
    taskLoadResult: "loaded",
    loadTasks: mock(async () => undefined) as unknown as KanbanState["loadTasks"],
  });
  appCommandStore(uiStore).setState({ projectBoardTab: "kanban" });
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(buildPipelineStore).setState({
    pipelines: new Map(),
    buildEnvironmentIds: new Set(),
  });
});

afterEach(() => {
  cleanup();
  cardRenders.clear();
  appCommandStore(kanbanStore).setState(initialKanban, true);
  appCommandStore(projectStore).setState(initialProjects, true);
  appCommandStore(environmentStore).setState(initialEnvironments, true);
  appCommandStore(buildPipelineStore).setState(initialPipelines, true);
  appCommandStore(uiStore).setState(initialUI, true);
});

test("a board read that changes one ticket re-renders that card only", async () => {
  renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
  expect(await screen.findByText("Ticket 5")).toBeTruthy();
  expect(cardRenders.size).toBe(6);
  cardRenders.clear();

  // A reload: every ticket is a fresh object, one has a new title.
  act(() => {
    appCommandStore(kanbanStore).setState({
      tasks: Array.from({ length: 6 }, (_, index) =>
        index === 3
          ? ticket(index, { title: "Ticket 3, renamed" })
          : structuredClone(ticket(index)),
      ),
    });
  });

  expect(screen.getByText("Ticket 3, renamed")).toBeTruthy();
  expect(Object.fromEntries(cardRenders)).toEqual({ "task-3": 1 });
});

test("an unchanged board read re-renders no card", async () => {
  renderInAppCommandScope(<KanbanBoard projectId="project-1" />);
  expect(await screen.findByText("Ticket 0")).toBeTruthy();
  cardRenders.clear();

  act(() => {
    appCommandStore(kanbanStore).setState({
      tasks: Array.from({ length: 6 }, (_, index) => structuredClone(ticket(index))),
    });
  });

  expect(cardRenders.size).toBe(0);
});
