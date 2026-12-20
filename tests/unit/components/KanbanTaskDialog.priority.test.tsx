import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { cleanupNodeScopes, renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "../../../apps/web/src/test/app-command-store";
import type { KanbanTask } from "@/stores/kanbanStore";

/**
 * Saving priority from the ticket editor (`KanbanTaskDialog`): a save sends
 * only the fields the editor changed, so an edit that arrived from another
 * writer while it was open is kept, and the picker cannot take a new choice
 * while a save is in flight. The rest of editing is covered in
 * `KanbanTaskDialog.test.tsx`.
 */

import * as realUseBuildPipeline from "@/hooks/useBuildPipeline";
import * as realBackend from "@/lib/backend";
import { kanbanTask } from "../../../apps/web/src/test/kanban-task";
const realUseBuildPipelineSnapshot = { ...realUseBuildPipeline };
const realBackendSnapshot = { ...realBackend };

mock.module("@/hooks/useBuildPipeline", () => ({
  ...realUseBuildPipelineSnapshot,
  useBuildPipeline: () => ({ startBuild: mock(async () => undefined), navigateToBuild: mock() }),
}));
mock.module("@/lib/backend", () => ({
  ...realBackendSnapshot,
  getKanbanImageData: mock(async () => ""),
  getEnvironmentHead: mock(async () => null),
  getCachedOpenCodeModelCatalog: mock(async () => null),
}));

const { KanbanTaskDialog } = await import("@/components/kanban/KanbanTaskDialog");
const { kanbanStore } = await import("@/stores/kanbanStore");
const initialKanbanState = appCommandStore(kanbanStore).getState();

const updateTaskContent = mock(
  async (_taskId: string, _changes: Record<string, unknown>): Promise<boolean> => true,
);

function makeTask(overrides: Partial<KanbanTask> = {}): KanbanTask {
  return kanbanTask({
    id: "task-1",
    projectId: "project-1",
    title: "Prioritised ticket",
    description: "A description",
    acceptanceCriteria: "- Works",
    status: "backlog",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    comments: [],
    images: [],
    ...overrides,
  } as KanbanTask);
}

async function choosePriority(label: string) {
  const picker = screen.getByRole("combobox", { name: "Ticket priority" });
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  await screen.findByRole("listbox");
  const option = screen.getByRole("option", { name: new RegExp(`^${label}`) });
  fireEvent.pointerDown(option, { pointerType: "mouse" });
  fireEvent.pointerUp(option, { pointerType: "mouse" });
  await waitFor(() => expect(picker.textContent).toContain(label));
}

describe("saving priority from the ticket editor", () => {
  let logs: LogCapture;

  beforeEach(() => {
    logs = captureLogs();
    cleanup();
    updateTaskContent.mockReset();
    updateTaskContent.mockImplementation(async () => true);
    appCommandStore(kanbanStore).setState({ ...initialKanbanState, tasks: [], updateTaskContent });
  });

  afterEach(() => {
    cleanup();
    cleanupNodeScopes();
    appCommandStore(kanbanStore).setState({ ...initialKanbanState, tasks: [] });
    logs.restore();
  });

  afterAll(() => {
    mock.module("@/hooks/useBuildPipeline", () => realUseBuildPipelineSnapshot);
    mock.module("@/lib/backend", () => realBackendSnapshot);
    mock.restore();
  });

  test("a priority-only save sends only priority", async () => {
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await choosePriority("High");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(updateTaskContent).toHaveBeenCalledWith("task-1", { priority: "high" }),
    );
  });

  test("choosing Medium on a ticket that records no priority sends nothing", async () => {
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await choosePriority("High");
    await choosePriority("Medium");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByLabelText("Ticket text") === null).toBe(true));
    expect(updateTaskContent).not.toHaveBeenCalled();
  });

  test("a priority save keeps title, kind and text another writer changed while editing", async () => {
    const view = renderInAppCommandScope(
      <KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await choosePriority("High");
    // The board refreshes the open ticket with a remote edit.
    view.rerender(
      <KanbanTaskDialog
        task={makeTask({
          title: "Renamed elsewhere",
          kind: "work-brief",
          description: "Rewritten elsewhere",
          updatedAt: "2026-01-02T00:00:00.000Z",
        })}
        open
        onOpenChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateTaskContent).toHaveBeenCalledTimes(1));
    expect(updateTaskContent.mock.calls[0]).toEqual(["task-1", { priority: "high" }]);
  });

  test("the picker is disabled while a save is in flight, so a later choice cannot be lost", async () => {
    let finish!: (saved: boolean) => void;
    updateTaskContent.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    renderInAppCommandScope(<KanbanTaskDialog task={makeTask()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await choosePriority("Very high");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateTaskContent).toHaveBeenCalledTimes(1));
    const picker = screen.getByRole("combobox", { name: "Ticket priority" }) as HTMLButtonElement;
    expect(picker.disabled).toBe(true);
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    expect(screen.queryByRole("listbox") === null).toBe(true);
    await act(async () => finish(true));
    expect(updateTaskContent).toHaveBeenCalledTimes(1);
  });
});
