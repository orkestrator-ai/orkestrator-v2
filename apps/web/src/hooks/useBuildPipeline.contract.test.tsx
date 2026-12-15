import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/react";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { kanbanTask } from "@/test/kanban-task";
import { mockToastError, mockToastSuccess } from "../../../../tests/mocks/sonner";
import type { BackendId } from "@orkestrator/protocol/federation";
import { PUBLIC_OPERATION_RETENTION } from "@orkestrator/protocol/public-api";
import { WindowScope } from "@/lib/node-scope/window-scope";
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
const builder = {
  machine: "bk_builder",
  nodeId: "bk_builder",
  projectId: "project-builder",
  name: "Builder",
};
const v2 = { pipelines: { min: 1, max: 2 } };
const v3 = { pipelines: { min: 1, max: 3 } };

function Build({ revision, onMachine }: { revision?: string; onMachine?: boolean } = {}) {
  const { startBuild, startBuildFromGitHubIssue } = useBuildPipeline();
  const options = {
    openEnvironment: false,
    revision,
    ...(onMachine ? { machine: builder } : {}),
  };
  return (
    <>
      <button onClick={() => void startBuild(task, "local", "codex", options)}>Build</button>
      <button
        onClick={() =>
          void startBuildFromGitHubIssue(
            {
              repositoryOwner: "org",
              repositoryName: "repository",
              number: 7,
              url: "https://example.org/org/repository/issues/7",
              title: "Issue",
              body: "",
              labels: [],
              status: "open",
              comments: [],
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
            task.projectId,
            "local",
            undefined,
            options,
          )
        }
      >
        Build issue
      </button>
    </>
  );
}

function running(installationId: string) {
  return {
    installationId,
    namespace: "ns",
    operation: {
      operationId: "op-1",
      revision: 1,
      stage: "running",
      state: "running",
      setup: "none",
      actions: [],
    },
  };
}

function storedLaunches(): Array<Record<string, unknown>> {
  return JSON.parse(localStorage.getItem(pending) ?? "[]") as Array<Record<string, unknown>>;
}

function lastError(): string {
  const options = mockToastError.mock.calls.at(-1)?.[1] as { description?: string } | undefined;
  return options?.description ?? "";
}

/** A click on `label` that waits for its failure toast. */
async function failedClick(view: { getByText: (text: string) => HTMLElement }, label = "Build") {
  const before = mockToastError.mock.calls.length;
  fireEvent.click(view.getByText(label));
  await waitFor(() => expect(mockToastError.mock.calls.length).toBe(before + 1));
  return lastError();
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

test("a node advertising only a newer pipelines range is refused before a key is saved", async () => {
  const client = new FakeNodeClient({
    domains: { pipelines: { min: 4, max: 4 } },
    invoke: { launch_ticket_build: buildPipelineFixture() },
  });
  const view = renderInNodeScope(<Build />, { client });
  expect(await failedClick(view)).toContain("supports only v4–v4. Update this app");
  expect(client.invocations).toEqual([]);
  expect(localStorage.getItem(pending)).toBeNull();
});

test("a v3 command node with a v2 leaf refuses a leaf build before a key is saved", async () => {
  const windowScope = new WindowScope();
  const command = new FakeNodeClient({
    nodeId: "bk_command" as BackendId,
    domains: v3,
    invoke: { launch_ticket_build: buildPipelineFixture() },
  });
  windowScope.open({ role: "command", client: command });
  const leaf = new FakeNodeClient({ nodeId: "bk_leaf" as BackendId, domains: v2 });
  const view = renderInNodeScope(<Build />, { role: "leaf", client: leaf, windowScope });
  expect(await failedClick(view)).toContain("The machine running the build advertises v2");
  expect(command.invocations).toEqual([]);
  expect(leaf.invocations).toEqual([]);
  expect(localStorage.getItem(pending)).toBeNull();
});

test("a v2 destination machine refuses Kanban and GitHub builds before a key is saved", async () => {
  const windowScope = new WindowScope();
  const command = new FakeNodeClient({
    domains: v3,
    invoke: { launch_ticket_build: buildPipelineFixture() },
  });
  const destination = new FakeNodeClient({ nodeId: builder.nodeId as BackendId, domains: v2 });
  windowScope.open({ role: "leaf", client: destination });
  const view = renderInNodeScope(<Build onMachine />, { client: command, windowScope });
  expect(await failedClick(view)).toContain("The machine running the build advertises v2");
  expect(await failedClick(view, "Build issue")).toContain(
    "The machine running the build advertises v2",
  );
  expect(command.invocations).toEqual([]);
  expect(destination.invocations).toEqual([]);
  expect(localStorage.getItem(pending)).toBeNull();
});

test("a legacy owner that knows neither ticket command forgets the key instead of offering a replay", async () => {
  const client = new FakeNodeClient({
    invoke: {
      launch_ticket_build: () => {
        throw new Error("Unknown backend command: launch_ticket_build");
      },
      get_ticket_operation: () => {
        throw new Error("Unknown backend command: get_ticket_operation");
      },
    },
  });
  const view = renderInNodeScope(<Build />, { client });
  expect(await failedClick(view)).toContain("does not support them. Update its backend");
  expect(localStorage.getItem(pending)).toBeNull();
  expect(await failedClick(view)).toContain("does not support them");
  const keys = client.calls("launch_ticket_build").map((call) => call.args.requestId);
  expect(keys).toHaveLength(2);
  expect(keys[0]).not.toBe(keys[1]);
  expect(localStorage.getItem(pending)).toBeNull();
});

test("an owner without the status command never replays a saved key", async () => {
  const client = new FakeNodeClient({
    invoke: {
      launch_ticket_build: buildPipelineFixture(),
      get_ticket_operation: () => {
        throw new Error("Unknown backend command: get_ticket_operation");
      },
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
      retryOffered: true,
    },
  ]);
  localStorage.setItem(pending, saved);
  expect(await failedClick(view)).toContain("does not support them");
  expect(client.calls("launch_ticket_build")).toHaveLength(0);
  expect(localStorage.getItem(pending)).toBe(saved);
});

test("a build confirmed as starting after a lost status is never replayed, even across a remount", async () => {
  let answer: (() => unknown) | null = null;
  const client = new FakeNodeClient({
    domains: v3,
    invoke: {
      launch_ticket_build: () => {
        throw new Error("Lost response");
      },
      get_ticket_operation: () => {
        if (!answer) throw new Error("Status offline");
        return answer();
      },
    },
  });
  let view = renderInNodeScope(<Build />, { client });
  await failedClick(view);
  const [original] = client.calls("launch_ticket_build");
  expect(await failedClick(view)).toContain("Press Build again");
  expect(storedLaunches()[0]).toMatchObject({ retryOffered: true });

  answer = () => running("installation-a");
  expect(await failedClick(view)).toBe("This ticket's previous build request is still starting.");
  const confirmed = storedLaunches()[0]!;
  expect(confirmed).toMatchObject({
    requestId: original!.args.requestId,
    installationId: "installation-a",
    namespace: "ns",
  });
  expect(confirmed.retryOffered).toBeUndefined();

  // A remount reads the confirmation back from storage.
  view.unmount();
  view = renderInNodeScope(<Build />, { client, windowScope: view.windowScope });
  answer = null;
  expect(await failedClick(view)).toContain("The build was already starting");
  expect(await failedClick(view)).toContain("The build was already starting");
  expect(client.calls("launch_ticket_build")).toHaveLength(1);

  answer = () => running("installation-b");
  expect(await failedClick(view)).toContain("The backend changed");
  expect(client.calls("launch_ticket_build")).toHaveLength(1);
  expect(localStorage.getItem(pending)).toBeNull();
});

for (const [name, offset] of [
  ["past receipt retention", -PUBLIC_OPERATION_RETENTION.retentionMs],
  ["saved in the future", 60_000],
] as const) {
  test(`a retry offered for a request ${name} is refused`, async () => {
    const client = new FakeNodeClient({
      domains: v3,
      invoke: {
        launch_ticket_build: () => {
          throw new Error("Lost response");
        },
        get_ticket_operation: () => {
          throw new Error("Status offline");
        },
      },
    });
    const view = renderInNodeScope(<Build />, { client });
    await failedClick(view);
    await failedClick(view);
    const [entry] = storedLaunches();
    localStorage.setItem(pending, JSON.stringify([{ ...entry, savedAt: Date.now() + offset }]));
    expect(await failedClick(view)).toContain("The original request may have expired");
    expect(client.calls("launch_ticket_build")).toHaveLength(1);
    expect(storedLaunches()[0]).toMatchObject({ requestId: entry!.requestId, retryOffered: true });
  });
}

test("a failed replay keeps the original key and its retry offer", async () => {
  const client = new FakeNodeClient({
    domains: v3,
    invoke: {
      launch_ticket_build: () => {
        throw new Error("Still lost");
      },
      get_ticket_operation: () => {
        throw new Error("Status offline");
      },
    },
  });
  const view = renderInNodeScope(<Build />, { client });
  await failedClick(view);
  await failedClick(view);
  const [entry] = storedLaunches();
  expect(await failedClick(view)).toBe(
    "Could not check the previous build. Status offline. Retry failed. Still lost",
  );
  const keys = client.calls("launch_ticket_build").map((call) => call.args.requestId);
  expect(keys).toEqual([entry!.requestId, entry!.requestId]);
  expect(storedLaunches()).toEqual([{ ...entry, retryOffered: true }]);
});
