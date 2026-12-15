import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/react";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { kanbanTask } from "@/test/kanban-task";
import { mockToastError, mockToastSuccess } from "../../../../tests/mocks/sonner";
import { useBuildPipeline } from "./useBuildPipeline";

const pending = "orkestrator.pending-build-launches.v1";
const task = kanbanTask({
  id: "task-1",
  projectId: "project-1",
  title: "Story ticket",
  description: "",
  acceptanceCriteria: "",
  status: "backlog",
  comments: [],
  images: [],
  createdAt: "2026-12-10T10:00:00Z",
  order: 0,
});
function Build({ revision }: { revision?: string } = {}) {
  const { startBuild } = useBuildPipeline();
  return (
    <button
      onClick={() => void startBuild(task, "local", "codex", { openEnvironment: false, revision })}
    >
      Build
    </button>
  );
}
afterEach(() => {
  cleanupNodeScopes();
  localStorage.removeItem(pending);
  mockToastError.mockClear();
  mockToastSuccess.mockClear();
});

test("a v2 command node refuses the build before saving a phantom launch, then reconnects on v3", async () => {
  const client = new FakeNodeClient({
    domains: { pipelines: { min: 1, max: 2 } },
    invoke: { launch_ticket_build: buildPipelineFixture() },
  });
  const view = renderInNodeScope(<Build />, { client });
  fireEvent.click(view.getByText("Build"));
  await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
  fireEvent.click(view.getByText("Build"));
  await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(2));
  expect(mockToastError.mock.calls.at(-1)?.[1]).toMatchObject({
    description: expect.stringContaining("Update"),
  });
  expect(client.invocations).toEqual([]);
  expect(localStorage.getItem(pending)).toBeNull();
  client.setHello({ domains: { pipelines: { min: 1, max: 3 } } });
  fireEvent.click(view.getByText("Build"));
  await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledTimes(1));
  expect(client.calls("launch_ticket_build")).toMatchObject([
    {
      args: {
        projectId: task.projectId,
        taskId: task.id,
        revision: task.createdAt,
        source: { type: "kanban", taskId: task.id },
      },
      envelope: { version: 3 },
    },
  ]);
});

test("an unavailable status read offers a retry that can only replay the same request", async () => {
  let started = false;
  const client = new FakeNodeClient({
    domains: { pipelines: { min: 1, max: 3 } },
    invoke: {
      launch_ticket_build: () => {
        if (started) return buildPipelineFixture();
        started = true;
        throw new Error("Lost response");
      },
      get_ticket_operation: () => {
        throw new Error("Status offline");
      },
    },
  });
  const view = renderInNodeScope(<Build />, { client });
  const click = () => fireEvent.click(view.getByText("Build"));
  click();
  await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
  const original = client.calls("launch_ticket_build")[0]!.args;
  expect(mockToastError.mock.calls[0]?.[1]).toMatchObject({
    description: expect.stringContaining("Status offline"),
  });
  click();
  await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(2));
  expect(mockToastError.mock.calls[1]?.[1]).toMatchObject({
    description: expect.stringContaining("Status offline. Press Build again"),
  });
  expect(client.calls("launch_ticket_build")).toHaveLength(1);
  expect(client.calls("get_ticket_operation")[1]?.args).toEqual({
    projectId: task.projectId,
    taskId: task.id,
    requestId: original.requestId,
  });
  view.rerender(<Build revision="changed" />);
  click();
  await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(3));
  expect(client.calls("launch_ticket_build")).toHaveLength(1);
  view.rerender(<Build />);
  click();
  await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledTimes(1));
  expect(client.calls("launch_ticket_build").map((call) => call.args)).toEqual([
    original,
    original,
  ]);
  expect(localStorage.getItem(pending)).toBeNull();
});

test("a pre-upgrade pending entry survives v2 and reconciles after reconnecting to v3", async () => {
  const client = new FakeNodeClient({
    domains: { pipelines: { min: 1, max: 2 } },
    invoke: {
      get_ticket_operation: { installationId: "fixture", namespace: "ns", operation: null },
      launch_ticket_build: buildPipelineFixture(),
    },
  });
  const view = renderInNodeScope(<Build />, { client });
  const saved = JSON.stringify([
    {
      key: JSON.stringify([view.scope.nodeId, null, task.projectId, task.id]),
      requestId: "old-key",
      revision: task.createdAt,
      fingerprint: "old",
      savedAt: Date.now(),
    },
  ]);
  localStorage.setItem(pending, saved);
  fireEvent.click(view.getByText("Build"));
  await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
  expect(localStorage.getItem(pending)).toBe(saved);
  client.setHello({ domains: { pipelines: { min: 1, max: 3 } } });
  fireEvent.click(view.getByText("Build"));
  await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledTimes(1));
  expect(client.calls("get_ticket_operation")[0]?.args).toEqual({
    taskId: task.id,
    projectId: task.projectId,
    requestId: "old-key",
  });
  expect(client.calls("launch_ticket_build")).toHaveLength(1);
  expect(localStorage.getItem(pending)).toBeNull();
});
