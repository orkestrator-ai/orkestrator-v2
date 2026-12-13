import { expect, mock, test } from "bun:test";
import type { BackendClient } from "./client";
import { createLaunchesApi } from "./launches";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";

/**
 * The Build button's ticket launch (`admit_ticket_build`): a lost answer is
 * recovered only through this request's own admission receipt.
 */

const pipeline = buildPipelineFixture({ id: "p1", projectId: "project", taskId: "t1" });
const input = {
  projectId: "project",
  taskId: "t1",
  source: { type: "kanban" as const },
} as Parameters<ReturnType<typeof createLaunchesApi>["launchBuildPipeline"]>[0];

function fakeClient(answers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const invokeRaw = mock(async (command: string, args: Record<string, unknown> = {}) => {
    const answer = answers[command];
    if (!answer) throw new Error(`Unexpected ${command}`);
    return answer(args);
  });
  return { client: { invokeRaw } as unknown as BackendClient, invokeRaw };
}
const lost = new Error("connection reset");
const receipt = (fields: Record<string, unknown> = {}) => ({
  state: "started",
  pipelineId: "p1",
  nodeId: "node",
  installationId: "node",
  projectId: "project",
  ...fields,
});

test("a lost answer returns the pipeline its own request started, read by request id", async () => {
  let requestId: unknown;
  const { client, invokeRaw } = fakeClient({
    admit_ticket_build: (args) => {
      requestId = args.requestId;
      throw lost;
    },
    get_ticket_admission: () => receipt(),
    get_build_pipeline: () => ({ snapshot: pipeline }),
  });
  await expect(createLaunchesApi(client).launchBuildPipeline(input)).resolves.toEqual(pipeline);
  expect(invokeRaw.mock.calls.map(([command]) => command)).toEqual([
    "admit_ticket_build",
    "get_ticket_admission",
    "get_build_pipeline",
  ]);
  expect(invokeRaw.mock.calls[1]![1]).toMatchObject({
    nodeId: null,
    projectId: "project",
    kind: "kanban",
    ticketId: "t1",
    requestId,
  });
});

test("a receipt from another owner, project or failed pipeline keeps the original error", async () => {
  for (const mismatch of [
    receipt({ nodeId: "other" }),
    receipt({ projectId: "elsewhere" }),
    receipt({ state: "failed" }),
    receipt({ pipelineId: undefined }),
    null,
  ]) {
    const { client, invokeRaw } = fakeClient({
      admit_ticket_build: () => {
        throw lost;
      },
      get_ticket_admission: () => mismatch,
    });
    await expect(createLaunchesApi(client).launchBuildPipeline(input)).rejects.toBe(lost);
    expect(invokeRaw.mock.calls.map(([command]) => command)).not.toContain("get_build_pipeline");
  }
  // A stored pipeline for another ticket, or one that already failed, is not this launch.
  for (const stored of [
    { ...pipeline, taskId: "t2" },
    { ...pipeline, phase: "failed" },
  ]) {
    const { client } = fakeClient({
      admit_ticket_build: () => {
        throw lost;
      },
      get_ticket_admission: () => receipt(),
      get_build_pipeline: () => ({ snapshot: stored }),
    });
    await expect(createLaunchesApi(client).launchBuildPipeline(input)).rejects.toBe(lost);
  }
});

test("an unknown outcome says so instead of starting again", async () => {
  const { client, invokeRaw } = fakeClient({
    admit_ticket_build: () => {
      throw lost;
    },
    get_ticket_admission: () => receipt({ state: "unknown", pipelineId: undefined }),
  });
  await expect(createLaunchesApi(client).launchBuildPipeline(input)).rejects.toThrow(
    "Build outcome unknown",
  );
  expect(invokeRaw.mock.calls.filter(([command]) => command === "admit_ticket_build")).toHaveLength(
    1,
  );
});
