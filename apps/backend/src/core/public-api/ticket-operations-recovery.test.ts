/**
 * Recovery and binding cases of the workspace ticket operations
 * (`ticket-operations.ts`): receipts whose final write failed, launches that
 * meet an active build of other content, selected discussions that fail or
 * change during the read, and setup state read after setup has passed.
 */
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

async function draft(requestId: string) {
  const { installationId, namespace } = await call("get_ticket_operation");
  return {
    installationId,
    namespace,
    requestId,
    title: "Complete",
    description: "Text",
    acceptanceCriteria: "- check",
    images: [],
    build: null,
  };
}

async function kanbanLaunch(requestId: string, extra: Record<string, unknown> = {}) {
  const task = (await build.harness.storage.kanban.getKanbanTask(build.ticketId))!;
  return {
    taskId: task.id,
    revision: task.updatedAt ?? task.createdAt,
    requestId,
    environmentType: "local",
    existingEnvironmentId: "env-1",
    includeComments: true,
    source: { type: "kanban", taskId: task.id },
    ...extra,
  };
}

test("a failed final receipt write after the ticket commit is repaired, never repeated", async () => {
  build = await createBuildHarness();
  const input = await draft("receipt-lost");
  const ledger = build.harness.storage.publicOperations;
  const update = ledger.updatePublicOperation.bind(ledger);
  let thrown = false;
  const failing = spyOn(ledger, "updatePublicOperation").mockImplementation((id, apply) =>
    update(id, (row) => {
      const next = apply(row);
      if (!thrown && next?.state === "succeeded") {
        thrown = true;
        throw new Error("disk full");
      }
      return next;
    }),
  );
  let first: TicketOperationSnapshot;
  try {
    first = await call("create_complete_ticket", input);
  } finally {
    failing.mockRestore();
  }
  expect(thrown).toBe(true);
  // The ledger recorded a failure, but the board holds the ticket: the
  // receipt names it, so no client reads this as "nothing was saved".
  expect(first.operation).toMatchObject({ state: "succeeded" });
  const ticketId = first.operation?.ticketId;
  expect(ticketId).toBeTruthy();
  const retry = await call("create_complete_ticket", input);
  expect(retry.operation?.ticketId).toBe(ticketId);
  const tasks = await build.harness.storage.kanban.getKanbanTasks(build.projectId);
  expect(tasks.filter((task) => task.title === "Complete")).toHaveLength(1);
  expect(retry.operation?.ticketRevision).toBe(
    tasks.find((task) => task.id === ticketId)!.updatedAt,
  );
});

test("a creation that saved nothing reads as terminal with no ticket", async () => {
  build = await createBuildHarness();
  const input = await draft("saved-nothing");
  const add = spyOn(build.harness.storage.kanban, "addKanbanTask").mockImplementation(async () => {
    throw new Error("board unavailable");
  });
  try {
    await call("create_complete_ticket", input);
  } finally {
    add.mockRestore();
  }
  const { operation } = await call("get_ticket_operation", { requestId: input.requestId });
  expect(operation?.state).toBe("failed");
  expect(operation?.ticketId).toBeUndefined();
  // A key the backend never admitted has no operation at all.
  expect((await call("get_ticket_operation", { requestId: "never-sent" })).operation).toBeNull();
});

test("an active build of earlier content answers no launch of the edited ticket", async () => {
  build = await createBuildHarness();
  const { storage } = build.harness;
  const first = await call<BuildPipeline>("launch_ticket_build", await kanbanLaunch("first"));

  // Same content, new request: the existing build is the answer.
  const again = await call<BuildPipeline>("launch_ticket_build", await kanbanLaunch("again"));
  expect(again.id).toBe(first.id);

  await storage.kanban.updateKanbanTask(build.ticketId, { title: "Edited while building" });
  const edited = await kanbanLaunch("edited", { deliveryPolicy: "push-no-pr" });
  await expect(call("launch_ticket_build", edited)).rejects.toThrow("active build");
  // The refused launch wrote nothing to the ticket.
  expect((await storage.kanban.getKanbanTask(build.ticketId))?.sections?.delivery).toBeUndefined();
  expect(await storage.listBuildPipelines(build.projectId)).toHaveLength(1);
  const receipt = await call("get_ticket_operation", {
    taskId: build.ticketId,
    requestId: "edited",
  });
  expect(receipt.operation).toMatchObject({ state: "failed" });
  expect(receipt.operation?.pipelineId).toBeUndefined();
});

test("setup signals of a later attempt on a reused environment do not rewrite a past build", async () => {
  build = await createBuildHarness();
  const pipeline = await call<BuildPipeline>("launch_ticket_build", await kanbanLaunch("past"));
  await build.service.advanceNow(pipeline.id);
  await build.service.advanceNow(pipeline.id);
  const read = async () =>
    (await call("get_ticket_operation", { taskId: build.ticketId })).operation;
  expect(await read()).toMatchObject({ setup: "admitted", actions: ["open"] });
  // The environment is restarted later and its new setup needs approval.
  await build.harness.storage.updateEnvironment("env-1", {
    setupPhase: "failed",
    setupApprovalRequired: true,
  });
  expect(await read()).toMatchObject({ pipelineId: pipeline.id, setup: "admitted" });
});

const REVISION = "2026-01-01T08:00:00.000Z";
const linearSource = {
  type: "linear",
  issueId: "linear-1",
  issueIdentifier: "ENG-1",
  updatedAt: REVISION,
};

function linearIssue(comments: Array<Record<string, unknown>>) {
  return {
    id: "linear-1",
    identifier: "ENG-1",
    title: "Stored",
    description: "Issue body",
    updatedAt: REVISION,
    status: "Todo",
    comments,
  };
}

function linearLaunch(requestId: string) {
  return {
    taskId: linearSource.issueId,
    source: linearSource,
    requestId,
    revision: REVISION,
    environmentType: "local",
    existingEnvironmentId: "env-1",
    includeComments: true,
  };
}

const stored = {
  id: "comment-1",
  body: "Use the new flag",
  createdAt: "2026-01-01T07:00:00.000Z",
  updatedAt: "2026-01-01T07:00:00.000Z",
};

/** Answers Linear's comment query with `comments`, or fails it. */
function linearComments(comments: Array<typeof stored> | "fail") {
  return spyOn(globalThis, "fetch").mockImplementation((async () =>
    comments === "fail"
      ? new Response(JSON.stringify({ errors: [{ message: "rate limited" }] }), { status: 429 })
      : new Response(
          JSON.stringify({
            data: {
              issue: {
                comments: {
                  nodes: comments.map(({ id, body, createdAt, updatedAt }) => ({
                    id,
                    body,
                    createdAt,
                    updatedAt,
                    user: { name: "Alex" },
                  })),
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          }),
        )) as unknown as typeof fetch);
}

test("a Linear launch that selected the discussion refuses when the comments cannot be read", async () => {
  build = await createBuildHarness();
  spyOn(build.harness.storage.kanban, "getLinearAuth").mockResolvedValue({
    apiKey: "lin_test",
  } as Awaited<ReturnType<typeof build.harness.storage.kanban.getLinearAuth>>);
  // The display read tolerates the failure with an empty list.
  build.harness.commands.set("get_linear_issue", async () => linearIssue([]));
  const fetched = linearComments("fail");
  try {
    await expect(call("launch_ticket_build", linearLaunch("comments-failed"))).rejects.toThrow(
      "comments",
    );
  } finally {
    fetched.mockRestore();
  }
  expect(await build.harness.storage.listBuildPipelines(build.projectId)).toHaveLength(0);
});

test("a Linear discussion that changes during the launch read is refused as stale", async () => {
  build = await createBuildHarness();
  spyOn(build.harness.storage.kanban, "getLinearAuth").mockResolvedValue({
    apiKey: "lin_test",
  } as Awaited<ReturnType<typeof build.harness.storage.kanban.getLinearAuth>>);
  // The first read predates the comment; the strict read and the second read see it.
  let reads = 0;
  build.harness.commands.set("get_linear_issue", async () =>
    linearIssue(reads++ === 0 ? [] : [{ ...stored, editedLater: true, body: "Changed" }]),
  );
  const fetched = linearComments([stored]);
  try {
    await expect(call("launch_ticket_build", linearLaunch("mixed"))).rejects.toThrow("changed");
    // A consistent read builds with the discussion it read.
    build.harness.commands.set("get_linear_issue", async () => linearIssue([stored]));
    const pipeline = await call<BuildPipeline>("launch_ticket_build", linearLaunch("consistent"));
    expect(pipeline.taskSnapshot.comments.map((comment) => comment.text)).toContain(
      "Alex: Use the new flag",
    );
  } finally {
    fetched.mockRestore();
  }
});

test("a GitHub discussion that changes between the issue and comment reads is refused", async () => {
  build = await createBuildHarness();
  await build.harness.storage.updateProject(build.projectId, {
    gitUrl: "https://github.com/acme/site.git",
  });
  const source = {
    type: "github",
    repositoryOwner: "acme",
    repositoryName: "site",
    issueNumber: 42,
    issueUrl: "https://github.com/acme/site/issues/42",
    status: "open",
    updatedAt: REVISION,
  };
  let reads = 0;
  build.harness.commands.set("get_github_issue", async () => ({
    number: 42,
    updatedAt: REVISION,
    status: "open",
    htmlUrl: source.issueUrl,
    title: "Issue",
    body: "From source",
    labels: [],
    comments: [
      {
        id: 1,
        author: { login: "alex" },
        body: reads++ === 0 ? "Before" : "After",
        updatedAt: REVISION,
      },
    ],
  }));
  await expect(
    call("launch_ticket_build", {
      requestId: "github-mixed",
      taskId: "github:acme/site#42",
      source,
      revision: REVISION,
      includeComments: true,
      environmentType: "local",
    }),
  ).rejects.toThrow("changed");
  expect(await build.harness.storage.listBuildPipelines(build.projectId)).toHaveLength(0);
});

test("a launch whose pipeline persisted but whose receipt was lost recovers by its reserved id", async () => {
  build = await createBuildHarness();
  const input = await kanbanLaunch("launch-lost");
  const ledger = build.harness.storage.publicOperations;
  const update = ledger.updatePublicOperation.bind(ledger);
  const dropped = spyOn(ledger, "updatePublicOperation").mockImplementation((id, apply) =>
    update(id, (row) => {
      const next = apply(row);
      return next?.state === "succeeded" ? null : next;
    }),
  );
  try {
    await call("launch_ticket_build", input);
  } finally {
    dropped.mockRestore();
  }
  const persisted = await build.harness.storage.listBuildPipelines(build.projectId);
  expect(persisted).toHaveLength(1);
  const id = (persisted[0]!.snapshot as BuildPipeline).id;
  build = await build.restart();
  expect(
    (await call("get_ticket_operation", { taskId: build.ticketId, requestId: input.requestId }))
      .operation,
  ).toMatchObject({ state: "succeeded", pipelineId: id });
  // A same-key retry answers with that pipeline; nothing else is started.
  expect((await call<BuildPipeline>("launch_ticket_build", input)).id).toBe(id);
  expect(await build.harness.storage.listBuildPipelines(build.projectId)).toHaveLength(1);
});

test("the restart reconciler reports the ticket's current revision", async () => {
  build = await createBuildHarness();
  const input = {
    ...(await draft("reconciled-revision")),
    build: {
      environmentType: "local",
      agentType: "codex",
      includeComments: true,
      deliveryPolicy: "push-no-pr",
    },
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
  } finally {
    dropped.mockRestore();
  }
  build = await build.restart();
  const { operation } = await call("get_ticket_operation", { requestId: input.requestId });
  const task = (await build.harness.storage.kanban.getKanbanTask(operation!.ticketId!))!;
  expect(task.createdAt).not.toBe(task.updatedAt);
  expect(operation?.ticketRevision).toBe(task.updatedAt);
});
