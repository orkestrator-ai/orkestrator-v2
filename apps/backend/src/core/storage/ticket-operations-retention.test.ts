import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StorageService } from "./service.js";
import { TICKET_OPERATION_RETENTION_MS, type Admission, type Batch } from "../ticket-operations.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function storage() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ork-ticket-retention-"));
  dirs.push(dir);
  const service = new StorageService(dir);
  await service.init();
  return service;
}
const old = Date.now() - TICKET_OPERATION_RETENTION_MS - 1;
function admission(n: number, state: Admission["state"], createdAt = old): Admission {
  return {
    installationId: "self",
    requestId: `r${n}`,
    key: `k${n}`,
    fingerprint: "f",
    projectId: "p",
    pid: 1,
    start: null,
    createdAt,
    operationId: `op${n}`,
    revision: 1,
    state,
    stage: state,
    nodeId: "self",
    source: `source-${n}`,
    lookup: "l",
    attempt: "a",
    pipelineId: null,
  };
}

test("growth expires old terminal receipts and trims to the soft limit, keeping held work", async () => {
  const service = await storage();
  const ledger = service.publicOperations;
  ledger.editTicketOperations("ticket-admissions", (rows) => {
    rows.push(admission(0, "unknown"), admission(1, "succeeded"));
    rows.push({
      ...admission(2, "failed"),
      stage: "rejected",
      fenced: [{ nodeId: "n", projectId: "p", pipelineId: "x" }],
    });
  });
  for (let n = 3; n < 2603; n += 100)
    ledger.editTicketOperations("ticket-admissions", (rows) => {
      for (let i = n; i < n + 100; i++) rows.push(admission(i, "succeeded"));
    });
  const rows = await ledger.ticketOperations("ticket-admissions");
  // Old, distinct tickets do not accumulate: each growth expires them.
  expect(rows.map((row) => row.operationId)).toEqual(["op0", "op2"]);
  // Recent terminal receipts stay until the soft limit, oldest dropped first.
  ledger.editTicketOperations("ticket-admissions", (all) => {
    for (let i = 10000; i < 12500; i++) all.push(admission(i, "failed", Date.now() - 1000));
  });
  const bounded = await ledger.ticketOperations("ticket-admissions");
  expect(bounded.length).toBe(2000);
  expect(bounded.slice(0, 2).map((row) => row.operationId)).toEqual(["op0", "op2"]);
  expect(bounded.at(-1)!.operationId).toBe("op12499");
});

test("held work never expires, so only held receipts can reach the cap", async () => {
  const service = await storage();
  const ledger = service.publicOperations;
  const cooling: Batch = {
    ...admission(1, "failed"),
    intent: { projectId: "p", requestId: "r", stateId: "s", issueIds: ["i"] },
    board: "b",
    retryAfter: Date.now() + 60_000,
    issues: [],
  };
  ledger.editTicketOperations("linear-moves", (rows) => {
    rows.push(cooling, { ...cooling, operationId: "expired", retryAfter: undefined });
  });
  ledger.editTicketOperations("linear-moves", (rows) => {
    rows.push({ ...cooling, operationId: "new", retryAfter: undefined, createdAt: Date.now() });
  });
  // An active cooldown outlives the retention window; an old settled batch does not.
  expect((await ledger.ticketOperations("linear-moves")).map((row) => row.operationId)).toEqual([
    "op1",
    "new",
  ]);
  expect(() =>
    ledger.editTicketOperations("ticket-admissions", (rows) => {
      for (let i = 0; i < 10001; i++) rows.push(admission(i, "running", Date.now()));
    }),
  ).toThrow("capacity");
  expect(await ledger.ticketOperations("ticket-admissions")).toEqual([]);
});
