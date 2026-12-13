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
  /** Epoch ms. Terminal rows expire after {@link TICKET_OPERATION_RETENTION_MS}. */
  createdAt?: number;
}
/** A failed copy of the same ticket attempt, fenced so it cannot be restarted. */
export interface FencedCopy {
  nodeId: string;
  projectId: string;
  pipelineId: string;
}
export interface Admission extends TicketOperation {
  nodeId: string;
  source: string;
  lookup: string;
  attempt: string;
  pipelineId: string | null;
  /** When work was last handed to the destination (epoch ms). */
  dispatchedAt?: number;
  /** Failed copies this admission fenced; released if the admission never ran. */
  fenced?: FencedCopy[];
}
/**
 * Kept by the machine that owns a failed pipeline: a newer admission of the
 * same ticket attempt exists, so restarting this one would run it twice.
 */
export interface Fence {
  /** `pipelineId` and `operationId`. */
  key: string;
  pipelineId: string;
  projectId: string;
  operationId: string;
  controllerId: string;
  createdAt: number;
}
/**
 * The command node's last authoritative read of another machine's build
 * copies in one project, so an offline machine fences only the tickets it
 * may hold. Only copies that block or need a fence are kept.
 */
export interface CopyEvidence {
  /** `nodeId` and `projectId`. */
  key: string;
  nodeId: string;
  projectId: string;
  hint?: string;
  readAt: number;
  truncated: boolean;
  copies: Array<{ kind: string; id: string; attempt: string; pipelineId: string; active: boolean }>;
}
export interface Batch extends TicketOperation {
  intent: MoveIntent;
  board: string;
  retryAfter?: number;
  neighbours?: string;
  /**
   * The plan (expected versions and positions) was saved. Without it a retry
   * would adopt edits made since the drop as its baseline, so it is refused.
   */
  planned?: boolean;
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
  "ticket-fences": Fence;
  "ticket-evidence": CopyEvidence;
}
/** A request id older than this may be reused: its receipt is gone. */
export const TICKET_OPERATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SOFT_LIMIT = 2000;
const SIDE_LIMIT = 5000;

/**
 * Bounded retention, run whenever a store grows. Held or uncertain work, an
 * active provider cooldown and an admission whose fences still need releasing
 * are never dropped. Other terminal receipts expire after the retention
 * window, and past the soft limit the oldest go first. A dropped receipt
 * only loses history: admission conflicts come from held rows alone.
 */
export function retainTicketRows<K extends keyof TicketStores>(
  store: K,
  rows: TicketStores[K][],
  now = Date.now(),
) {
  const drop = (keep: (row: TicketStores[K]) => boolean, limit: number) => {
    let excess = rows.length - limit;
    for (let i = 0; i < rows.length && excess > 0;) {
      if (keep(rows[i]!)) i++;
      else {
        rows.splice(i, 1);
        excess--;
      }
    }
  };
  if (store === "ticket-fences" || store === "ticket-evidence") {
    // Oldest first: fences are appended and evidence is replaced in place.
    if (rows.length > SIDE_LIMIT) {
      const at = (row: TicketStores[K]) =>
        "readAt" in row ? row.readAt : (row as Fence).createdAt;
      const sorted = [...rows].sort((a, b) => at(a) - at(b));
      rows.splice(0, rows.length, ...sorted.slice(rows.length - SIDE_LIMIT));
    }
    return;
  }
  const protectedRow = (row: Admission | Batch) =>
    row.state === "running" ||
    row.state === "unknown" ||
    ("retryAfter" in row && (row.retryAfter ?? 0) > now) ||
    // Fences an admission that never ran still has to release.
    ("fenced" in row &&
      !!row.fenced?.length &&
      row.state === "failed" &&
      (row.stage === "rejected" || row.stage === "absent"));
  const expired = (row: Admission | Batch) =>
    now - (row.createdAt ?? 0) > TICKET_OPERATION_RETENTION_MS;
  drop((row) => protectedRow(row as Admission | Batch) || !expired(row as Admission | Batch), 0);
  drop((row) => protectedRow(row as Admission | Batch), SOFT_LIMIT);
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
    createdAt: Date.now(),
    ...executor(),
  };
}
