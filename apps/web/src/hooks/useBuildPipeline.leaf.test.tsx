import { afterEach, expect, test } from "bun:test";
import { act } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { WindowScope } from "@/lib/node-scope/window-scope";
import type { KanbanTask } from "@/lib/backend";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { cleanupNodeScopes, FakeNodeClient, renderInNodeScope } from "@/test/render-in-node-scope";
import { useBuildPipeline } from "./useBuildPipeline";

/**
 * A build started from a leaf's workspace: the window's command node admits a
 * Kanban or Linear build and runs it on the leaf; the leaf owns its record.
 */

afterEach(cleanupNodeScopes);

const LEAF = "bk_leaf" as BackendId;
const task: KanbanTask = {
  id: "task-1",
  projectId: "project-leaf",
  title: "Ship feature",
  description: "",
  acceptanceCriteria: "",
  kind: "feature",
  sections: {},
  status: "backlog",
  comments: [],
  images: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  order: 0,
};
const started = buildPipelineFixture({
  id: "pipeline-leaf",
  projectId: "project-leaf",
  taskId: "task-1",
  environmentId: "env-leaf",
});

function renderOnLeaf() {
  const windowScope = new WindowScope();
  const command = new FakeNodeClient({
    nodeId: "bk_command" as BackendId,
    invoke: { launch_ticket_build: started },
  });
  windowScope.open({ role: "command", client: command });
  const leaf = new FakeNodeClient({ nodeId: LEAF, invoke: { launch_ticket_build: started } });
  let hook: ReturnType<typeof useBuildPipeline> | undefined;
  function Probe() {
    hook = useBuildPipeline();
    return null;
  }
  renderInNodeScope(<Probe />, { role: "leaf", client: leaf, windowScope });
  return { command, leaf, hook: () => hook! };
}

test("a Kanban build from a leaf's workspace is admitted by the command node for that leaf", async () => {
  const { command, leaf, hook } = renderOnLeaf();

  let pipelineId: string | undefined;
  await act(async () => {
    pipelineId = await hook().startBuild(task, "local", undefined, { openEnvironment: false });
  });

  expect(pipelineId).toBe("pipeline-leaf");
  expect(leaf.calls("launch_ticket_build")).toHaveLength(0);
  const [launch] = command.calls("launch_ticket_build");
  expect(launch!.args).toMatchObject({
    nodeId: LEAF,
    projectId: "project-leaf",
    taskId: "task-1",
    revision: task.createdAt,
    source: { type: "kanban", taskId: "task-1" },
  });
});

test("a GitHub build from a leaf's workspace goes straight to the leaf", async () => {
  const { command, leaf, hook } = renderOnLeaf();

  await act(async () => {
    await hook().startBuildFromGitHubIssue(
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
      "project-leaf",
      "local",
      undefined,
      { openEnvironment: false },
    );
  });

  expect(command.calls("launch_ticket_build")).toHaveLength(0);
  const [launch] = leaf.calls("launch_ticket_build");
  expect(launch!.args.nodeId).toBeUndefined();
});

test("a Kanban build from a window connected directly to a leaf goes to the leaf, which relays it to its command node", async () => {
  // The window's own node is the leaf: there is no command node client in it.
  // The leaf relays the launch to its one command node, which admits it for
  // this leaf and runs it here (backend: ticket-launch-relay.test.ts).
  const leaf = new FakeNodeClient({ nodeId: LEAF, invoke: { launch_ticket_build: started } });
  let hook: ReturnType<typeof useBuildPipeline> | undefined;
  function Probe() {
    hook = useBuildPipeline();
    return null;
  }
  const { windowScope } = renderInNodeScope(<Probe />, { role: "command", client: leaf });
  expect(windowScope.commandScope().nodeId).toBe(LEAF);

  let pipelineId: string | undefined;
  await act(async () => {
    pipelineId = await hook!.startBuild(task, "local", undefined, { openEnvironment: false });
  });

  expect(pipelineId).toBe("pipeline-leaf");
  const launches = leaf.calls("launch_ticket_build");
  expect(launches).toHaveLength(1);
  // The leaf's own launch: no other machine named, the ticket at the revision shown.
  expect(launches[0]!.args.nodeId).toBeUndefined();
  expect(launches[0]!.args).toMatchObject({
    projectId: "project-leaf",
    taskId: "task-1",
    revision: task.createdAt,
    source: { type: "kanban", taskId: "task-1" },
  });
  expect(typeof launches[0]!.args.requestId).toBe("string");
});
