import { afterEach, expect, test } from "bun:test";
import type { MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import {
  cleanupMachines,
  fakeLinear,
  invoke,
  linearMachine,
  REVIEW,
  settledMove,
} from "./ticket-operations-test-support.js";

const original = globalThis.fetch;
afterEach(async () => {
  globalThis.fetch = original;
  await cleanupMachines();
});
const start = (h: Parameters<typeof invoke>[0], args: Record<string, unknown>) =>
  invoke<MoveSnapshot>(h, "start_linear_move", args);
const outcomes = (row: MoveSnapshot) => row.issues.map((i) => i.outcome);

test("a second drop waits behind the running batch instead of being refused", async () => {
  const { h, project } = await linearMachine();
  const linear = fakeLinear(["a", "b", "anchor"]);
  const gate = Promise.withResolvers<void>();
  linear.write = async () => {
    await gate.promise;
    return undefined;
  };
  const projectId = project.id;
  await start(h, { projectId, requestId: "one", stateId: REVIEW.id, issueIds: ["a"] });
  const second = await start(h, {
    projectId,
    requestId: "two",
    stateId: REVIEW.id,
    issueIds: ["b"],
  });
  expect(second).toMatchObject({ state: "running", stage: "queued", actions: ["refresh"] });
  gate.resolve();
  expect(outcomes(await settledMove(h, projectId, "two"))).toEqual(["moved"]);
  expect(outcomes(await settledMove(h, projectId, "one"))).toEqual(["moved"]);
  expect(linear.writes).toEqual(["a", "b"]);
});

test("a batch that failed before saving its plan offers no retry, so later edits are never overwritten", async () => {
  const { h, project } = await linearMachine();
  const linear = fakeLinear(["a", "anchor"]);
  linear.list = () => new Response(null, { status: 429, headers: { "retry-after": "1" } });
  const projectId = project.id;
  await start(h, { projectId, requestId: "one", stateId: REVIEW.id, issueIds: ["a"] });
  const failed = await settledMove(h, projectId);
  expect(failed).toMatchObject({ state: "failed", actions: ["review"] });
  h.storage.publicOperations.editTicketOperations("linear-moves", (rows) => {
    rows[0]!.retryAfter = 0;
  });
  linear.list = undefined;
  linear.card("a").updatedAt = "edited elsewhere";
  await expect(
    invoke(h, "retry_linear_move", {
      projectId,
      operationId: failed.operationId,
      revision: failed.revision,
    }),
  ).rejects.toThrow("Refresh before retrying");
  expect(linear.writes).toEqual([]);
});

test("a retry reconciles an uncertain write after the drop anchor left the lane", async () => {
  const { h, project } = await linearMachine();
  const linear = fakeLinear(["a", "b", "anchor", "other"]);
  linear.card("other").state = REVIEW;
  linear.write = async (card, input) => {
    if (card.id === "b")
      return new Response(null, { status: 429, headers: { "retry-after": "1" } });
    Object.assign(card, { state: REVIEW, sortOrder: input.sortOrder, updatedAt: "applied" });
    throw new Error("lost acknowledgement");
  };
  const projectId = project.id;
  await start(h, {
    projectId,
    requestId: "one",
    stateId: REVIEW.id,
    issueIds: ["a", "b"],
    anchor: { issueId: "anchor", before: true },
  });
  const first = await settledMove(h, projectId);
  expect(outcomes(first)).toEqual(["unknown", "failed"]);
  expect(first.actions).toContain("retry");
  linear.card("anchor").state = { id: "todo", name: "Todo" };
  h.storage.publicOperations.editTicketOperations("linear-moves", (rows) => {
    rows[0]!.retryAfter = 0;
  });
  await invoke(h, "retry_linear_move", {
    projectId,
    operationId: first.operationId,
    revision: first.revision,
  });
  const settled = await settledMove(h, projectId);
  // The applied write is recognised; the unsent one lost its place in the lane.
  expect(outcomes(settled)).toEqual(["moved", "changed"]);
  expect(linear.writes).toEqual(["a", "b"]);
});

test("a reorder is not reported done when Linear keeps the old position", async () => {
  const { h, project } = await linearMachine();
  const linear = fakeLinear(["a", "anchor", "c"]);
  linear.card("a").state = REVIEW;
  linear.card("c").state = REVIEW;
  linear.write = async (card) => {
    card.updatedAt = "applied";
    return Response.json({ data: { issueUpdate: { success: true, issue: card } } });
  };
  const projectId = project.id;
  await start(h, {
    projectId,
    requestId: "one",
    stateId: REVIEW.id,
    issueIds: ["a"],
    anchor: { issueId: "c", before: false },
  });
  const settled = await settledMove(h, projectId);
  expect(settled.state).toBe("unknown");
  expect(outcomes(settled)).toEqual(["unknown"]);
  expect(linear.writes).toEqual(["a"]);
});

test("a storage failure after a write leaves it uncertain and recoverable without resending", async () => {
  const { h, project } = await linearMachine();
  const linear = fakeLinear(["a", "anchor"]);
  const ledger = h.storage.publicOperations;
  const edit = ledger.editTicketOperations.bind(ledger);
  let failures = 0;
  ledger.editTicketOperations = ((store: never, change: never) => {
    if (store === "linear-moves" && failures > 0) {
      failures--;
      throw new Error("disk full");
    }
    return edit(store, change);
  }) as typeof ledger.editTicketOperations;
  linear.write = async () => {
    // The receipt and the batch's final state both fail to save.
    failures = 2;
    return undefined;
  };
  const projectId = project.id;
  await start(h, { projectId, requestId: "one", stateId: REVIEW.id, issueIds: ["a"] });
  const stranded = await settledMove(h, projectId);
  expect(stranded).toMatchObject({ state: "unknown", stage: "storage-error" });
  expect(outcomes(stranded)).toEqual(["unknown"]);
  expect(stranded.actions).toContain("retry");
  await invoke(h, "retry_linear_move", {
    projectId,
    operationId: stranded.operationId,
    revision: stranded.revision,
  });
  expect(outcomes(await settledMove(h, projectId))).toEqual(["moved"]);
  expect(linear.writes).toEqual(["a"]);
});

test("another board's moves are not shown or retried after relinking, and large drops are refused", async () => {
  const { h, project, key } = await linearMachine();
  const linear = fakeLinear(["a", "anchor"]);
  linear.write = async () => new Response(null, { status: 429, headers: { "retry-after": "1" } });
  const projectId = project.id;
  await start(h, { projectId, requestId: "one", stateId: REVIEW.id, issueIds: ["a"] });
  const failed = await settledMove(h, projectId);
  expect(failed.actions).toContain("retry");
  h.storage.linear.saveLinearBoardLink({ key, teamId: "other-team" }, new Set([key]));
  expect(await invoke(h, "get_linear_move", { projectId })).toBeNull();
  const named = await invoke<MoveSnapshot>(h, "get_linear_move", { projectId, requestId: "one" });
  expect(named.actions).toEqual(["review"]);
  await expect(
    start(h, {
      projectId,
      requestId: "big",
      stateId: REVIEW.id,
      issueIds: Array.from({ length: 101 }, (_, n) => `i${n}`),
    }),
  ).rejects.toThrow("Invalid Linear move");
});
