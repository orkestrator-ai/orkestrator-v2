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
/**
 * A failed or complete copy of the same ticket attempt, fenced so it cannot
 * be restarted.
 */
export interface FencedCopy {
  nodeId: string;
  projectId: string;
  pipelineId: string;
}
export interface Admission extends TicketOperation {
  nodeId: string;
  source: string;
  attempt: string;
  /** The ticket, so a recorded build can be kept as evidence of its machine's copies. */
  kind?: string;
  ticketId?: string;
  pipelineId: string | null;
  /** When work was last handed to the destination (epoch ms). */
  dispatchedAt?: number;
  /** Terminal copies this admission fenced; released if the admission never ran. */
  fenced?: FencedCopy[];
}
/**
 * Kept by the machine that owns a failed or complete pipeline: a newer
 * admission of the same ticket attempt exists, so restarting this one would
 * run it twice. Never evicted: a full store refuses new fences instead.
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
  copies: Array<{
    kind: string;
    id: string;
    attempt: string;
    pipelineId: string;
    active: boolean;
    /** The copy's build admission key, which the owner's build service deduplicates on. */
    admissionKey?: string;
  }>;
  /**
   * Compact identities (`evidenceIdentity`) of the copies past the detailed
   * list's limit, so a copy seen online still blocks its own attempt once
   * the machine is offline. `truncated` means even these overflowed.
   */
  overflow?: string[];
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
    /**
     * A renumbered neighbour's position when the drop was planned. Until its
     * write is confirmed it must be here or at its planned `sortOrder`.
     */
    from?: number;
  }>;
}
export interface TicketStores {
  "ticket-admissions": Admission;
  "linear-moves": Batch;
  "ticket-fences": Fence;
  "ticket-evidence": CopyEvidence;
}
/**
 * Refusal from a machine attached to more than one command node: each sees
 * only its own admissions, so neither can guarantee one build per ticket.
 */
export const MULTIPLE_CONTROLLERS =
  "This machine is attached to more than one command node, so no single command node can guarantee one build per ticket. Detach the other command node, or start the build from a machine attached to only one.";
/** A request id older than this may be reused: its receipt is gone. */
export const TICKET_OPERATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SOFT_LIMIT = 2000;
const SIDE_LIMIT = 5000;
/** Rows a ticket store may hold. Growth past this is refused. */
export const TICKET_STORE_MAX_ROWS = 10_000;
/**
 * Bytes a ticket store may reach by growing. Updates to rows it already holds
 * (a planned move's expected versions and results, an admission's outcome)
 * are never refused, so the megabyte above this, to the nominal 15 MiB, is
 * reserved for them.
 */
export const TICKET_STORE_ADMIT_BYTES = 14 * 1024 * 1024;
/** Fences one machine keeps. A full store refuses a new fence (and so the admission). */
export const TICKET_FENCE_LIMIT = SIDE_LIMIT;

const rowBytes = (row: unknown) => Buffer.byteLength(JSON.stringify(row));

/**
 * Bounded retention, run whenever a store grows; returns the store's encoded
 * size. Held or uncertain work, an active provider cooldown and an admission
 * whose fences still need releasing are never dropped, and nor is a fence.
 * Every other terminal receipt is dropped once it is older than the
 * retention window, on any write that grows the store. Past the soft limit
 * (2,000 rows) or {@link TICKET_STORE_ADMIT_BYTES}, the oldest go first even
 * inside the window, so request-key replay within the window is best-effort
 * on a large store. A dropped receipt only loses history: admission conflicts
 * come from held rows alone.
 */
export function retainTicketRows<K extends keyof TicketStores>(
  store: K,
  rows: TicketStores[K][],
  now = Date.now(),
  maxBytes = TICKET_STORE_ADMIT_BYTES,
): number {
  if (store === "ticket-fences") return rowBytes(rows);
  const at = (row: TicketStores[K]) =>
    "readAt" in row ? row.readAt : ((row as Admission | Batch).createdAt ?? 0);
  const protectedRow = (row: TicketStores[K]) => {
    if (store === "ticket-evidence") return false;
    const op = row as Admission | Batch;
    return (
      op.state === "running" ||
      op.state === "unknown" ||
      ("retryAfter" in op && (op.retryAfter ?? 0) > now) ||
      // Fences an admission that never ran still has to release.
      ("fenced" in op &&
        !!op.fenced?.length &&
        op.state === "failed" &&
        (op.stage === "rejected" || op.stage === "absent"))
    );
  };
  // Oldest first: evidence is replaced in place and receipts are appended,
  // but an edit may have reordered them.
  const order = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row }) => !protectedRow(row))
    .sort((a, b) => at(a.row) - at(b.row) || a.index - b.index);
  const doomed = new Set<TicketStores[K]>();
  const limit = store === "ticket-evidence" ? SIDE_LIMIT : SOFT_LIMIT;
  let count = rows.length;
  for (const { row } of order) {
    const expired = store !== "ticket-evidence" && now - at(row) > TICKET_OPERATION_RETENTION_MS;
    if (!expired && count <= limit) continue;
    doomed.add(row);
    count--;
  }
  // Byte pressure reclaims further terminal receipts, oldest first, before
  // the caller refuses growth.
  const sizes = new Map(rows.map((row) => [row, rowBytes(row)]));
  let bytes = 2 + rows.reduce((sum, row) => (doomed.has(row) ? sum : sum + sizes.get(row)! + 1), 0);
  for (const { row } of order) {
    if (bytes <= maxBytes) break;
    if (doomed.has(row)) continue;
    doomed.add(row);
    bytes -= sizes.get(row)! + 1;
  }
  if (doomed.size) {
    const kept = rows.filter((row) => !doomed.has(row));
    rows.splice(0, rows.length, ...kept);
  }
  return bytes;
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
