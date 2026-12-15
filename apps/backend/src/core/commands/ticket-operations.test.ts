import { afterEach, expect, test } from "bun:test";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { randomUUID } from "node:crypto";
import type { MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import type { BuildPipeline, StartBuildPipelineInput } from "@orkestrator/protocol/build-pipeline";
import { createPublicApiHarness, type PublicApiHarness } from "../public-api/test-support.js";
import { reconcileTicketAdmissions } from "../ticket-admission.js";
import { createProject } from "../storage/service.js";
import { linearBoardLinkKey } from "../storage/linear.js";
import { launchRequest, serveLinearIssues } from "./ticket-operations-test-support.js";

const nodes: PublicApiHarness[] = [];
const original = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = original;
  for (const h of nodes.splice(0)) await h.cleanup();
});
async function node() {
  const h = await createPublicApiHarness();
  nodes.push(h);
  const project = await h.storage.addProject(
    createProject("https://example.org/org/repository.git"),
  );
  const { instanceId } = await h.storage.previewServices.getPreviewBackendIdentity();
  return { h, project, nodeId: instanceId };
}
async function restart(h: PublicApiHarness) {
  const next = await h.restart();
  nodes[nodes.indexOf(h)] = next;
  return next;
}
async function invoke<T = unknown>(
  h: PublicApiHarness,
  name: string,
  args: Record<string, unknown>,
) {
  return (await h.commands.get(name)!(args, h.context)) as T;
}

test("two clients race across isolated destinations, lose a reply and rediscover the owner after restart", async () => {
  const home = await node(),
    a = await node(),
    b = await node();
  let online = true;
  let dispatched = 0;
  const fleet = {
    mode: () => "command",
    link: (id: string) => {
      const dest = [a, b].find((d) => d.nodeId === id);
      if (!dest || !online) return null;
      return {
        invokeCommand: async ({ name }: { name: string }, args: Record<string, unknown>) => {
          const result = await invoke(dest.h, name, args);
          if (name === "execute_ticket_build") {
            dispatched++;
            if (dispatched > 1) return result;
            online = false;
            throw new Error("lost acknowledgement");
          }
          return result;
        },
      };
    },
  };
  Object.assign(home.h.context, { nodes: fleet });
  for (const dest of [a, b]) {
    serveLinearIssues(dest.h);
    Object.assign(dest.h.context, {
      nodes: { listControllers: () => [{ controllerId: home.nodeId }] },
      buildPipelines: {
        async start(
          input: StartBuildPipelineInput,
          _coordinator: unknown,
          ticketOperationId: string,
          reservedId: string,
        ) {
          const pipeline: BuildPipeline = {
            ...input,
            id: reservedId,
            ticketOperationId,
            environmentId: "",
            phase: "creating-environment",
            sessions: [],
            currentSessionIndex: -1,
            iteration: 0,
            maxIterations: 2,
            controller: "backend",
            backendRevision: 1,
            createdAt: new Date().toISOString(),
          };
          await dest.h.storage.saveBuildPipeline(pipeline.id, input.projectId, "", 1, pipeline, 0);
          return pipeline;
        },
      },
    });
  }
  const request = (dest: typeof a) => launchRequest(dest);
  const admissions = (h: PublicApiHarness) =>
    h.storage.publicOperations.ticketOperations("ticket-admissions");
  await expect(
    invoke(a.h, "get_ticket_build_outcome", {
      controllerId: b.nodeId,
      ownerId: a.nodeId,
      projectId: a.project.id,
      operationId: randomUUID(),
      pipelineId: null,
    }),
  ).rejects.toThrow("not attached");
  const starts = [request(a), request(b)];
  const results = await Promise.allSettled(
    starts.map((args) => invoke(home.h, "launch_ticket_build", args)),
  );
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(dispatched).toBe(1);
  const next = await restart(home.h);
  Object.assign(next.context, { nodes: fleet });
  expect((await admissions(next))[0]).toMatchObject({ state: "unknown" });
  await expect(
    invoke(next, "launch_ticket_build", {
      ...request(a),
      nodeId: null,
      projectId: home.project.id,
    }),
  ).rejects.toThrow("unknown");
  online = true;
  await reconcileTicketAdmissions(next.context);
  const status = (await admissions(next))[0]!;
  expect(status).toMatchObject({ state: "running", stage: "creating-environment" });
  const winner = starts.find((s) => s.nodeId === status.nodeId)!;
  const owner = [a, b].find((d) => d.nodeId === winner.nodeId)!;
  // The destination ran the launch under the caller's key, though its reply was lost.
  const receipt = await invoke<{ operation: { state: string; pipelineId: string } }>(
    owner.h,
    "get_ticket_operation",
    { projectId: winner.projectId, taskId: "issue", requestId: winner.requestId },
  );
  expect(receipt.operation).toMatchObject({ state: "succeeded", pipelineId: status.pipelineId });
  online = false;
  await reconcileTicketAdmissions(next.context);
  expect((await admissions(next))[0]).toMatchObject({
    state: "unknown",
    pipelineId: status.pipelineId,
  });
  online = true;
  expect(await invoke(next, "launch_ticket_build", winner)).toMatchObject({
    id: status.pipelineId,
  });
  await expect(
    invoke(next, "launch_ticket_build", request(winner.nodeId === a.nodeId ? b : a)),
  ).rejects.toThrow("reserved");
  expect(dispatched).toBe(1);
  const independent = launchRequest(a, "another");
  expect(await invoke(next, "launch_ticket_build", independent)).toMatchObject({
    taskId: "another",
  });
  const distinct = { ...request(b), existingEnvironmentId: "other" };
  expect(await invoke(next, "launch_ticket_build", distinct)).toMatchObject({ taskId: "issue" });
  expect(dispatched).toBe(3);
  await expect(
    invoke(next, "launch_ticket_build", { ...winner, environmentType: "containerized" }),
  ).rejects.toThrow("different choices");
});

async function finish(h: PublicApiHarness, projectId: string) {
  for (let n = 0; n < 100; n++) {
    const row = await invoke<MoveSnapshot>(h, "get_linear_move", { projectId });
    if (row.state !== "running") return row;
    await Bun.sleep(5);
  }
  throw new Error("Move did not settle");
}
test("Linear moves use fresh ordering, survive disconnect and reconcile uncertain writes without overwriting edits", async () => {
  const { h, project } = await node();
  const projectId = project.id;
  const key = linearBoardLinkKey(project);
  h.storage.linear.saveLinearBoardLink({ key, teamId: "team" }, new Set([key]));
  await h.storage.kanban.saveLinearAuth("fixture", { id: "viewer", name: "Viewer" });
  const state = { id: "review", name: "Review" };
  const cards = ["a", "b", "c", "d", "anchor"].map((id, n) => ({
    id,
    identifier: id,
    title: id,
    team: { id: "team" },
    state: n === 4 ? state : { id: "todo", name: "Todo" },
    sortOrder: 100 + n,
    updatedAt: "original",
  }));
  const writes: string[] = [];
  const gate = Promise.withResolvers<void>();
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    const card = cards.find((i) => i.id === variables.id)!;
    const reply = (data: unknown) => Response.json({ data });
    if (query.includes("BoardOptions"))
      return reply({ team: { id: "team", states: { nodes: [state] } } });
    if (query.includes("LinearIssues")) return reply({ issues: { nodes: cards } });
    if (query.includes("WithIds")) return reply({ issue: card });
    if (!query.includes("IssueUpdate")) throw new Error("Unexpected operation");
    await gate.promise;
    writes.push(card.id);
    if (card.id === "c")
      return new Response(null, { status: 429, headers: { "retry-after": "20" } });
    Object.assign(card, { state, sortOrder: variables.input.sortOrder, updatedAt: "applied" });
    if (card.id === "b") throw new Error("lost acknowledgement");
    return reply({ issueUpdate: { success: true, issue: card } });
  }) as typeof fetch;
  const intent = {
    projectId,
    requestId: "one",
    issueIds: ["a", "b", "c", "d"],
    stateId: "review",
    anchor: { issueId: "anchor", before: true },
  };
  const [first, second] = await Promise.all(
    [1, 2].map(() => invoke<MoveSnapshot>(h, "start_linear_move", intent)),
  );
  expect(first!.operationId).toBe(second!.operationId);
  gate.resolve();
  const settled = await finish(h, projectId);
  expect(writes).toEqual(["a", "b", "c"]);
  expect(cards[0]!.sortOrder).toBe(100);
  expect(cards[1]!.sortOrder).toBe(101);
  expect(settled.issues.map((i) => i.outcome)).toEqual(["moved", "unknown", "failed", "failed"]);
  const next = await restart(h);
  expect(await invoke(next, "get_linear_move", { projectId })).toEqual(settled);
  const retry = { projectId, operationId: settled.operationId, revision: settled.revision };
  await expect(invoke(next, "retry_linear_move", retry)).rejects.toThrow("rate limit");
  next.storage.publicOperations.editTicketOperations("linear-moves", (rows) => {
    rows[0]!.retryAfter = 0;
  });
  cards[2]!.updatedAt = "edited";
  await invoke(next, "retry_linear_move", retry);
  const final = await finish(next, projectId);
  expect(final.issues.map((i) => i.outcome)).toEqual(["moved", "moved", "changed", "moved"]);
  expect(writes).toEqual(["a", "b", "c", "d"]);
  expect(await invoke(next, "start_linear_move", intent)).toEqual(final);
  await expect(invoke(next, "start_linear_move", { ...intent, stateId: "other" })).rejects.toThrow(
    "already used",
  );
  next.storage.publicOperations.editTicketOperations("linear-moves", (rows) => {
    const row = rows[0]!;
    row.pid = fakePid(7);
    row.state = "running";
    row.issues[0]!.outcome = "writing";
    row.issues[1]!.outcome = "pending";
  });
  const afterCrash = await restart(next);
  const recovered = await invoke<MoveSnapshot>(afterCrash, "get_linear_move", { projectId });
  expect(recovered.issues.map((i) => i.outcome)).toEqual(["unknown", "failed", "changed", "moved"]);
  expect(writes).toEqual(["a", "b", "c", "d"]);
});
