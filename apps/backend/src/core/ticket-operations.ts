import { randomUUID } from "node:crypto";
import type { MoveIntent, MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import type { PublicOperationRecord } from "./public-api/operation-ledger.js";
import { isRecordedProcessAlive, processStartIdentity } from "./process-identity.js";

type Status = Required<Pick<PublicOperationRecord, "operationId" | "stage" | "state" | "revision">>;
export interface TicketOperation extends Status {
  installationId: string;
  requestId: string;
  key: string;
  fingerprint: string;
  projectId: string;
  pid: number;
  start: string | null;
}
export interface Admission extends TicketOperation {
  nodeId: string;
  source: string;
  lookup: string;
  attempt: string;
  pipelineId: string | null;
}
export interface Batch extends TicketOperation {
  intent: MoveIntent;
  board: string;
  retryAfter?: number;
  neighbours?: string;
  issues: Array<{
    issueId: string;
    outcome: MoveSnapshot["issues"][number]["outcome"];
    sortOrder?: number;
    updatedAt?: string;
    expected?: string;
  }>;
}
export interface TicketStores {
  "ticket-admissions": Admission;
  "linear-moves": Batch;
}
let startIdentity: string | null | undefined;
export function executor() {
  if (startIdentity === undefined) startIdentity = processStartIdentity(process.pid);
  return { pid: process.pid, start: startIdentity };
}
export function running(row: TicketOperation) {
  return row.state === "running" && isRecordedProcessAlive(row.pid, row.start);
}
export function newTicketOperation(
  installationId: string,
  projectId: string,
  requestId: string,
  key: string,
  fingerprint: string,
): TicketOperation {
  if (!requestId.trim() || requestId.length > 128) throw new Error("Invalid request id");
  return {
    installationId,
    projectId,
    requestId,
    key,
    fingerprint,
    operationId: randomUUID(),
    revision: 1,
    state: "running",
    stage: "admitted",
    ...executor(),
  };
}
