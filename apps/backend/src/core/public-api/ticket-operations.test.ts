import sharp from "sharp";
import { afterEach, expect, spyOn, test } from "bun:test";
import type { TicketOperationSnapshot } from "@orkestrator/protocol/contract/domains/pipelines";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { createBuildHarness, type BuildHarness } from "./build-test-support.js";

let build: BuildHarness;
afterEach(async () => {
  await build?.cleanup();
});
async function call<T = TicketOperationSnapshot>(
  name: string,
  input: Record<string, unknown> = {},
): Promise<T> {
  const { commands, context } = build.harness;
  return (await commands.get(name)!({ projectId: build.projectId, ...input }, context)) as T;
}
const image = {
  filename: "example.png",
  data: (
    await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } })
      .png()
      .toBuffer()
  ).toString("base64"),
};
async function draft() {
  const { installationId, namespace } = await call("get_ticket_operation");
  return {
    installationId,
    namespace,
    requestId: "create-once",
    title: "Complete",
    priority: "very-high" as const,
    description: "Text",
    acceptanceCriteria: "- check",
    images: [image],
    build: null,
  };
}
test("two clients, a discarded acknowledgement, reload and restart recover one complete create", async () => {
  build = await createBuildHarness();
  const input = await draft();
  await Promise.all([call("create_complete_ticket", input), call("create_complete_ticket", input)]);
  const latest = await call("get_ticket_operation");
  expect(latest.operation?.state).toBe("succeeded");
  const tasks = await build.harness.storage.kanban.getKanbanTasks(build.projectId);
  expect(tasks).toHaveLength(2);
  const task = tasks.find((t) => t.id === latest.operation?.ticketId)!;
  expect(task.description).toBe(input.description);
  expect(task.priority).toBe(input.priority);
  expect(task.acceptanceCriteria).toBe(input.acceptanceCriteria);
  expect(task.images).toHaveLength(1);
  expect(await build.harness.storage.kanban.getKanbanImageData(task.images[0]!.id)).toBeTruthy();
  build = await build.restart();
  expect(await call("create_complete_ticket", input)).toEqual(latest);
  await expect(call("create_complete_ticket", { ...input, priority: "low" })).rejects.toThrow(
    "different",
  );
  await expect(call("create_complete_ticket", { ...input, title: "Different" })).rejects.toThrow(
    "different",
  );
});
test("a bad second image publishes neither a partial ticket nor a build", async () => {
  build = await createBuildHarness();
  const input = await draft();
  const response = await call("create_complete_ticket", {
    ...input,
    images: [image, { ...image, data: "dGVzdA==" }],
    build: { environmentType: "local", includeComments: true },
  });
  expect(response.operation?.state).toBe("failed");
  expect(await build.harness.storage.kanban.getKanbanTasks(build.projectId)).toHaveLength(1);
  expect(await build.harness.storage.listBuildPipelines(build.projectId)).toHaveLength(0);
});
test("create and build runs with no observers and retains the frozen ticket after restart", async () => {
  build = await createBuildHarness();
  const input = {
    ...(await draft()),
    build: { environmentType: "local", agentType: "codex", includeComments: true },
  };
  await call("create_complete_ticket", input);
  const { operation } = await call("get_ticket_operation", { requestId: input.requestId });
  expect(operation?.state).toBe("succeeded");
  const pipeline = (await build.harness.storage.getBuildPipeline(operation!.pipelineId!))!
    .snapshot as BuildPipeline;
  expect(
    (await call("get_ticket_operation", { taskId: operation!.ticketId })).operation?.pipelineId,
  ).toBe(pipeline.id);
  expect(pipeline.taskSnapshot.images).toHaveLength(1);
  expect(pipeline.taskSnapshot.acceptanceCriteriaItems?.[0]?.id).toBeTruthy();
  await build.harness.storage.kanban.updateKanbanTask(operation!.ticketId!, { title: "Edited" });
  build = await build.restart();
  const replay = await call("create_complete_ticket", input);
  expect(replay.operation?.pipelineId).toBe(pipeline.id);
  const stored = await build.harness.storage.listBuildPipelines(build.projectId);
  expect(stored).toHaveLength(1);
  expect((stored[0]!.snapshot as BuildPipeline).taskSnapshot).toEqual(pipeline.taskSnapshot);
});
test("revision conflict fails before admission and same-key replay bypasses changed content", async () => {
  build = await createBuildHarness();
  const taskId = build.ticketId;
  const task = await build.harness.storage.kanban.addKanbanComment(taskId, "discussion");
  const input = {
    taskId,
    revision: task.updatedAt,
    requestId: "ordinary-once",
    environmentType: "local",
    existingEnvironmentId: "env-1",
    includeComments: false,
    source: { type: "kanban", taskId },
  };
  await expect(call("launch_ticket_build", { ...input, revision: "stale" })).rejects.toThrow(
    "changed",
  );
  const pipeline = await call<BuildPipeline>("launch_ticket_build", {
    ...input,
    taskTitle: "forged",
  });
  expect(pipeline.taskTitle).toBe(task.title);
  expect(pipeline.taskSnapshot.comments).toEqual([]);
  await build.harness.storage.kanban.updateKanbanTask(taskId, { title: "Edited" });
  expect((await call<BuildPipeline>("launch_ticket_build", input)).id).toBe(pipeline.id);
  expect((await call("get_ticket_operation", { taskId })).operation?.pipelineId).toBe(pipeline.id);
});

test("a second client reads setup and approval changes from the owner after leaving the environment", async () => {
  build = await createBuildHarness();
  const taskId = build.ticketId;
  const task = await build.harness.storage.kanban.getKanbanTask(taskId);
  const input = {
    taskId,
    revision: task!.updatedAt,
    requestId: "setup-watch",
    environmentType: "local",
    existingEnvironmentId: "env-1",
    includeComments: true,
    source: { type: "kanban", taskId },
  };
  const pipeline = await call<BuildPipeline>("launch_ticket_build", input);
  const read = async () => (await call("get_ticket_operation", { taskId })).operation;
  expect((await read())?.setup).toBe("starting");
  await build.harness.storage.updateEnvironment("env-1", {
    setupPhase: "failed",
    setupApprovalRequired: true,
  });
  expect(await read()).toMatchObject({
    pipelineId: pipeline.id,
    setup: "approval",
    actions: ["approve", "refresh"],
  });
  await build.harness.storage.updateEnvironment("env-1", { setupApprovalRequired: false });
  expect(await read()).toMatchObject({ setup: "failed", actions: ["review"] });
  await build.harness.storage.updateEnvironment("env-1", { setupPhase: "ready" });
  await build.service.advanceNow(pipeline.id);
  await build.service.advanceNow(pipeline.id);
  expect(await read()).toMatchObject({ setup: "admitted", actions: ["open"] });
  build = await build.restart();
  expect((await read())?.pipelineId).toBe(pipeline.id);
});

test("the owner reads the selected Linear revision and retains metadata when comments are excluded", async () => {
  build = await createBuildHarness();
  const revision = "2026-01-01T08:00:00.000Z";
  const source = {
    type: "linear",
    issueId: "linear-1",
    issueIdentifier: "ENG-1",
    updatedAt: revision,
  };
  build.harness.commands.set("get_linear_issue", async () => ({
    id: "linear-1",
    identifier: "ENG-1",
    title: "Stored",
    description: "Issue body",
    updatedAt: revision,
    status: "Todo",
    comments: [{ body: "Discussion" }],
  }));
  const pipeline = await call<BuildPipeline>("launch_ticket_build", {
    taskId: source.issueId,
    source,
    requestId: "linear",
    revision,
    environmentType: "local",
    existingEnvironmentId: "env-1",
    includeComments: false,
  });
  expect(pipeline.taskSnapshot).toMatchObject({
    title: "ENG-1: Stored",
    description: "Issue body",
    comments: [{ text: "Linear issue: ENG-1" }, { text: "Status: Todo" }],
    sourceRevision: revision,
  });
});

test("ticket images are read on the owner, never echoed by launch, and unavailable ones block admission", async () => {
  build = await createBuildHarness();
  const { storage } = build.harness;
  const taskId = build.ticketId;
  const task = await storage.kanban.addKanbanImage(taskId, image.filename, image.data);
  const input = {
    taskId,
    revision: task.updatedAt,
    requestId: "with-image",
    environmentType: "local",
    existingEnvironmentId: "env-1",
    includeComments: true,
    source: { type: "kanban", taskId },
  };
  const read = storage.kanban.getKanbanImageData.bind(storage.kanban);
  storage.kanban.getKanbanImageData = async () => {
    throw new Error("unavailable");
  };
  await expect(call("launch_ticket_build", input)).rejects.toThrow("unavailable");
  expect(await storage.listBuildPipelines(build.projectId)).toHaveLength(0);
  storage.kanban.getKanbanImageData = read;
  const pipeline = await call<BuildPipeline>("launch_ticket_build", input);
  expect(pipeline.taskSnapshot.images).toEqual([]);
  const stored = (await storage.getBuildPipeline(pipeline.id))!.snapshot as BuildPipeline;
  expect(stored.taskSnapshot.images).toEqual([
    { filename: image.filename, data: await read(task.images[0]!.id) },
  ]);
});

test("public launches reject stale selections and freeze criterion ids and comment choices", async () => {
  build = await createBuildHarness();
  const task = await build.harness.storage.kanban.addKanbanComment(build.ticketId, "Discussion");
  const input = {
    projectId: build.projectId,
    ticketId: task.id,
    environmentId: "env-1",
    includeComments: false,
  };
  const bad = await build.harness.call(
    "build.launch",
    { ...input, expectedRevision: "stale" },
    { requestId: "stale" },
  );
  expect(bad).toMatchObject({ ok: false, error: { code: "conflict" } });
  const good = await build.harness.call(
    "build.launch",
    { ...input, expectedRevision: task.updatedAt },
    { requestId: "selected" },
  );
  expect(good.ok).toBe(true);
  const stored = (await build.harness.storage.listBuildPipelines(build.projectId))[0]!
    .snapshot as BuildPipeline;
  expect(stored.taskSnapshot.comments).toEqual([]);
  expect(stored.taskSnapshot.acceptanceCriteriaItems?.[0]?.id).toBe(
    task.sections?.acceptanceCriteria?.[0]?.id,
  );
});

test("restart after pipeline persistence but before receipt completion reconciles by reserved id", async () => {
  build = await createBuildHarness();
  const input = {
    ...(await draft()),
    build: { environmentType: "local", agentType: "codex", includeComments: true },
  };
  const ledger = build.harness.storage.publicOperations;
  const update = ledger.updatePublicOperation.bind(ledger);
  const dropped = spyOn(ledger, "updatePublicOperation").mockImplementation((id, apply) =>
    update(id, (row) => {
      const next = apply(row);
      return next?.state === "succeeded" ? null : next;
    }),
  );
  try {
    await call("create_complete_ticket", input);
    expect((await call("get_ticket_operation")).operation?.state).toBe("running");
  } finally {
    dropped.mockRestore();
  }
  const stored = await build.harness.storage.listBuildPipelines(build.projectId);
  expect(stored).toHaveLength(1);
  build = await build.restart();
  const retry = await call("create_complete_ticket", input);
  expect(retry.operation).toMatchObject({
    state: "succeeded",
    pipelineId: (stored[0]!.snapshot as BuildPipeline).id,
  });
  expect(await build.harness.storage.listBuildPipelines(build.projectId)).toHaveLength(1);
});

test("GitHub builds bind the repository and use the owner's attributed comments", async () => {
  build = await createBuildHarness();
  await build.harness.storage.updateProject(build.projectId, {
    gitUrl: "https://github.com/acme/site.git",
  });
  const revision = "2026-01-01T08:00:00.000Z";
  const source = {
    type: "github",
    repositoryOwner: "acme",
    repositoryName: "site",
    issueNumber: 42,
    issueUrl: "https://github.com/acme/site/issues/42",
    status: "open",
    updatedAt: revision,
  };
  build.harness.commands.set("get_github_issue", async () => ({
    number: 42,
    updatedAt: revision,
    status: "open",
    htmlUrl: source.issueUrl,
    title: "Issue",
    body: "From source",
    labels: [],
    comments: [{ author: { login: "alex" }, body: "Discussion" }],
  }));
  const input = {
    requestId: "github-build",
    taskId: "github:acme/site#42",
    source,
    revision,
    includeComments: true,
    environmentType: "local",
  };
  await expect(
    call("launch_ticket_build", { ...input, source: { ...source, repositoryName: "wrong" } }),
  ).rejects.toThrow();
  const pipeline = await call<BuildPipeline>("launch_ticket_build", input);
  expect(pipeline.taskSnapshot).toMatchObject({
    description: "From source",
    comments: [{ text: "@alex: Discussion" }],
    sourceRevision: revision,
  });
});

test("destination identity is checked before saving the chosen delivery policy", async () => {
  build = await createBuildHarness();
  const { storage } = build.harness;
  const taskId = build.ticketId;
  const task = await storage.kanban.getKanbanTask(taskId);
  const { installationId, namespace } = await call("get_ticket_operation");
  const input = {
    taskId,
    source: { type: "kanban", taskId },
    revision: task!.updatedAt,
    requestId: "destination",
    environmentType: "local",
    includeComments: true,
    deliveryPolicy: "push-no-pr",
    installationId,
    namespace,
  };
  await expect(call("launch_ticket_build", { ...input, installationId: "other" })).rejects.toThrow(
    "owner changed",
  );
  expect((await storage.kanban.getKanbanTask(taskId))?.updatedAt).toBe(task!.updatedAt);
  // Linking the new pipeline is a subsequent edit. Capture the policy write itself.
  const update = storage.kanban.updateKanbanTask.bind(storage.kanban);
  let policyRevision: string | undefined;
  const writes = spyOn(storage.kanban, "updateKanbanTask").mockImplementation(async (...args) => {
    const saved = await update(...args);
    if (args[1].sections?.delivery) policyRevision = saved.updatedAt;
    return saved;
  });
  const pipeline = await call<BuildPipeline>("launch_ticket_build", input).finally(() =>
    writes.mockRestore(),
  );
  expect(pipeline.deliveryPolicy).toBe("push-no-pr");
  const saved = await storage.kanban.getKanbanTask(taskId);
  expect(saved?.sections?.delivery?.policy).toBe("push-no-pr");
  expect(policyRevision).toBeTruthy();
  expect(pipeline.taskSnapshot.sourceRevision).toBe(policyRevision);
});
