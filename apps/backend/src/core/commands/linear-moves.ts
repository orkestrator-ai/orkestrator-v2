import {
  getLinearMoveCommand,
  retryLinearMoveCommand,
  startLinearMoveCommand,
  type MoveIntent,
  type MoveSnapshot,
} from "@orkestrator/protocol/contract/domains/kanban";
import {
  LINEAR_MOVE_LIMIT,
  planLinearDrop,
} from "@orkestrator/protocol/contract/domains/kanban/linear-order";
import {
  getLinearBoardOptions,
  getLinearIssueWithIds,
  issueIsOnBoard,
  linearKeyFingerprint,
  LinearRateLimit,
  listLinearIssues,
  updateLinearIssue,
} from "../linear/index.js";
import { intentFingerprint, operationStatus, requestKey } from "../public-api/operation-ledger.js";
import { executor, newTicketOperation, running, type Batch } from "../ticket-operations.js";
import type { CommandContext } from "./context.js";
import type { CommandRegistrar } from "./registry-types.js";
import { requireLinearApiKey } from "./validation.js";
import { requireProjectLinearBoard } from "./registry-linear-boards.js";

const store = "linear-moves";
/**
 * `binding` is the project's current board. A batch from another board, or
 * one whose plan was never saved, offers review only: a retry would write to
 * the wrong board, or adopt edits made since the drop as its baseline.
 */
function snapshot(row: Batch, binding: string = row.board): MoveSnapshot {
  const { installationId, requestId, issues } = row;
  const retryable =
    row.planned === true &&
    binding === row.board &&
    issues.some((i) => i.outcome === "failed" || i.outcome === "unknown");
  return {
    ...operationStatus(row),
    installationId,
    requestId,
    issues: issues.map(({ issueId, outcome, sortOrder, updatedAt }) => ({
      issueId,
      outcome,
      ...(sortOrder !== undefined ? { sortOrder } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    })),
    actions:
      row.state === "running"
        ? ["refresh"]
        : row.state === "succeeded"
          ? []
          : retryable
            ? ["retry", "review"]
            : ["review"],
  };
}
async function connection(context: CommandContext, projectId: string) {
  const { board, key } = await requireProjectLinearBoard(context, projectId);
  const token = await requireLinearApiKey(context);
  return {
    board,
    token,
    binding: intentFingerprint("linear.move", [key, board, linearKeyFingerprint(token)]),
  };
}
function settle(row: Batch) {
  const count = row.issues.filter((i) => i.outcome === "moved").length;
  row.state =
    count === row.issues.length
      ? "succeeded"
      : row.issues.some((i) => i.outcome === "unknown")
        ? "unknown"
        : count
          ? "partial"
          : "failed";
  row.stage = row.state;
}
/** A write that may have reached Linear is only ever reconciled, never resent. */
function abandon(row: Batch) {
  for (const item of row.issues) {
    if (item.outcome === "writing") item.outcome = "unknown";
    if (item.outcome === "pending") item.outcome = "failed";
  }
  settle(row);
}
function interrupt(row: Batch) {
  if (row.state !== "running" || running(row)) return;
  abandon(row);
  row.revision++;
}
function update(context: CommandContext, row: Batch) {
  context.storage.publicOperations.editTicketOperations(store, (rows) => {
    const index = rows.findIndex((x) => x.operationId === row.operationId);
    if (rows[index]?.revision !== row.revision) throw new Error("Move ownership changed");
    rows[index] = structuredClone({ ...row, revision: row.revision + 1 });
  });
  row.revision++;
}
function checkLimit(rows: Batch[]) {
  if (rows.some((x) => x.retryAfter && x.retryAfter > Date.now()))
    throw new LinearRateLimit(Math.max(...rows.map((x) => x.retryAfter ?? 0)));
}
async function run(context: CommandContext, row: Batch) {
  const { projectId, intent } = row;
  const { stateId, issueIds, anchor } = intent;
  const ledger = context.storage.publicOperations;
  const check = async () => {
    checkLimit(await ledger.ticketOperations(store));
    const current = await connection(context, projectId);
    if (current.binding !== row.board) throw new Error("Board changed");
    return current;
  };
  const timeout = () => AbortSignal.timeout(30_000);
  const failed = (error: unknown) => {
    if (error instanceof LinearRateLimit) row.retryAfter = error.until;
  };
  try {
    const { token, board } = await check();
    const list = await listLinearIssues(token, board, timeout());
    const byId = new Map(list.map((issue) => [issue.id, issue]));
    const lane = list.filter((issue) => issue.stateId === stateId);
    const neighbours = () =>
      intentFingerprint(
        "linear.move",
        lane
          .filter((issue) => !row.issues.some((item) => item.issueId === issue.id))
          .map((issue) => [issue.id, issue.sortOrder]),
      );
    // A renumbered lane puts the anchor and its neighbours in the batch, so the
    // fingerprint above no longer covers them. The plan still holds only while
    // the anchor is in the lane and every renumbered neighbour sits where it
    // was or where the plan put it (only there once its write is confirmed).
    // A dropped card's confirmed write must still be in place too.
    const arranged = () => {
      if (anchor && byId.get(anchor.issueId)?.stateId !== stateId) return false;
      return row.issues.every((item) => {
        const dropped = issueIds.includes(item.issueId);
        if (dropped && item.outcome !== "moved") return true;
        const current = byId.get(item.issueId);
        if (current?.stateId !== stateId) return false;
        if (item.sortOrder === undefined || current.sortOrder === item.sortOrder) return true;
        return !dropped && item.outcome !== "moved" && current.sortOrder === item.from;
      });
    };
    // Planning reads the drop's anchor once. A retry reconciles the saved plan
    // even when the anchor has since left the lane, but a lane that no longer
    // matches the plan marks every unwritten issue changed below.
    if (!row.planned) {
      const options = await getLinearBoardOptions(token, board.teamId, timeout());
      if (!options.states.some((s) => s.id === stateId)) throw new Error("Invalid destination");
      const dropped = issueIds.flatMap((id) => byId.get(id) ?? []);
      if (
        anchor &&
        (!lane.some((i) => i.id === anchor.issueId) || issueIds.includes(anchor.issueId))
      )
        throw new Error("Drop target changed");
      const orders =
        anchor === undefined ? null : planLinearDrop({ issues: lane }, dropped, anchor);
      if (orders && new Set([...orders.keys(), ...issueIds]).size > LINEAR_MOVE_LIMIT)
        throw new Error("Lane too large to renumber");
      for (const id of orders?.keys() ?? [])
        if (!issueIds.includes(id)) row.issues.push({ issueId: id, outcome: "pending" });
      for (const item of row.issues) {
        const before = byId.get(item.issueId);
        if (!before) {
          item.outcome = "changed";
          continue;
        }
        item.expected = before.updatedAt;
        item.sortOrder = orders?.get(item.issueId);
        if (!issueIds.includes(item.issueId) && before.sortOrder !== undefined)
          item.from = before.sortOrder;
      }
      if (anchor !== undefined) row.neighbours = neighbours();
      row.planned = true;
      row.stage = "moving";
      update(context, row);
    }
    const shifted =
      anchor !== undefined &&
      ((row.neighbours !== undefined && row.neighbours !== neighbours()) || !arranged());
    // One active batch per backend. Serial writes avoid racing a provider cooldown
    // and make the single in-flight issue unambiguous across process death.
    for (const item of row.issues) {
      if (item.outcome === "moved" || item.outcome === "changed") continue;
      if (row.retryAfter && row.retryAfter > Date.now()) break;
      const { issueId, sortOrder } = item;
      const placed = (issue: { stateId?: string; sortOrder?: number }) =>
        issue.stateId === stateId && (sortOrder === undefined || issue.sortOrder === sortOrder);
      let wrote = false;
      try {
        await check();
        const current = await getLinearIssueWithIds(token, issueId, timeout());
        if (current.id !== issueId || !issueIsOnBoard(current, board)) {
          item.outcome = "changed";
          continue;
        }
        if (placed(current)) {
          item.outcome = "moved";
          item.updatedAt = current.updatedAt;
          continue;
        }
        if (shifted || current.updatedAt !== item.expected) {
          item.outcome = "changed";
          continue;
        }
        // An ambiguous request may still arrive. Only reconcile it, never send it again.
        if (item.outcome === "unknown" || item.outcome === "writing") {
          item.outcome = "unknown";
          continue;
        }
        await check();
        item.outcome = "writing";
        update(context, row);
        let result = await updateLinearIssue(
          token,
          issueId,
          {
            ...(current.stateId !== stateId ? { stateId } : {}),
            ...(sortOrder !== undefined ? { sortOrder } : {}),
          },
          timeout(),
        );
        wrote = true;
        if (result.id !== issueId) throw new Error("Unexpected issue");
        // A reorder is confirmed only by its position: read it back once when
        // the answer omits or contradicts it.
        if (!placed(result)) result = await getLinearIssueWithIds(token, issueId, timeout());
        if (result.id !== issueId || !placed(result)) {
          item.outcome = "unknown";
          continue;
        }
        item.outcome = "moved";
        item.updatedAt = result.updatedAt;
        item.sortOrder = result.sortOrder ?? sortOrder;
      } catch (error) {
        failed(error);
        if (item.outcome !== "unknown")
          item.outcome =
            item.outcome === "writing" && (wrote || !(error instanceof LinearRateLimit))
              ? "unknown"
              : "failed";
      } finally {
        update(context, row);
      }
    }
  } catch (error) {
    failed(error);
  }
  abandon(row);
  update(context, row);
}
/**
 * After a storage failure, close the batch from its last durable state:
 * a write that may have been sent becomes unknown, an unsent one failed.
 */
function recoverStorageFailure(context: CommandContext, row: Batch) {
  try {
    context.storage.publicOperations.editTicketOperations(store, (rows) => {
      const current = rows.find((x) => x.operationId === row.operationId);
      const { pid, start } = executor();
      if (current?.state !== "running" || current.pid !== pid || current.start !== start) return;
      abandon(current);
      current.stage = "storage-error";
      current.revision++;
    });
  } catch {
    /* Recovery reads the last durable revision after restart. */
  }
}
// Batches queue per backend and run one at a time, in the order they started.
const queues = new WeakMap<object, Promise<void>>();
function launch(context: CommandContext, row: Batch) {
  const result = snapshot(row);
  const owner = context.storage;
  const next = (queues.get(owner) ?? Promise.resolve())
    .then(() => run(context, row))
    .catch(() => recoverStorageFailure(context, row));
  queues.set(owner, next);
  return result;
}
function validate({ issueIds, stateId, anchor }: MoveIntent) {
  if (
    !issueIds.length ||
    issueIds.length > LINEAR_MOVE_LIMIT ||
    new Set(issueIds).size !== issueIds.length ||
    [...issueIds, stateId, ...(anchor ? [anchor.issueId] : [])].some(
      (id) => !id.trim() || id.length > 128,
    )
  )
    throw new Error("Invalid Linear move");
}
export function registerLinearMoves(register: CommandRegistrar) {
  register(startLinearMoveCommand, async (intent, context) => {
    validate(intent);
    const { projectId, requestId } = intent;
    const { instanceId } = await context.storage.previewServices.getPreviewBackendIdentity();
    const key = requestKey(
      "operator",
      "linear.move",
      JSON.stringify([instanceId, projectId]),
      requestId,
    );
    const fingerprint = intentFingerprint("linear.move", intent);
    const ledger = context.storage.publicOperations;
    const replay = (row: Batch) => {
      if (row.fingerprint !== fingerprint) throw new Error("Linear request id already used");
      return snapshot(row);
    };
    const previous = (await ledger.ticketOperations(store)).find((r) => r.key === key);
    if (previous)
      return ledger.editTicketOperations(store, (rows) => {
        const current = rows.find((r) => r.key === key)!;
        interrupt(current);
        return replay(current);
      });
    const { binding } = await connection(context, projectId);
    const candidate: Batch = {
      ...newTicketOperation(instanceId, projectId, requestId, key, fingerprint),
      board: binding,
      intent,
      issues: intent.issueIds.map((issueId) => ({ issueId, outcome: "pending" })),
    };
    const row = ledger.editTicketOperations(store, (rows) => {
      const existing = rows.find((r) => r.key === key);
      if (existing) return existing;
      rows.forEach(interrupt);
      checkLimit(rows);
      // Another batch may be running: this one waits behind it.
      if (rows.some((r) => running(r))) candidate.stage = "queued";
      rows.push(candidate);
      return candidate;
    });
    return row.operationId === candidate.operationId ? launch(context, row) : replay(row);
  });
  register(getLinearMoveCommand, async ({ projectId, requestId }, context) => {
    const { instanceId } = await context.storage.previewServices.getPreviewBackendIdentity();
    const ledger = context.storage.publicOperations;
    // The latest move is the current board's: a relinked project never shows
    // another board's results. A request id names one move exactly.
    const binding = await connection(context, projectId).then(
      (current) => current.binding,
      () => null,
    );
    if (requestId === undefined && binding === null) return null;
    const row = (await ledger.ticketOperations(store)).findLast(
      (r) =>
        r.installationId === instanceId &&
        r.projectId === projectId &&
        (requestId === undefined ? r.board === binding : requestId === r.requestId),
    );
    if (!row) return null;
    if (row.state === "running" && !running(row))
      return ledger.editTicketOperations(store, (rows) => {
        const current = rows.find((r) => r.operationId === row.operationId)!;
        interrupt(current);
        return snapshot(current, binding ?? "");
      });
    return snapshot(row, binding ?? "");
  });
  register(retryLinearMoveCommand, async ({ projectId, operationId, revision }, context) => {
    const { instanceId } = await context.storage.previewServices.getPreviewBackendIdentity();
    const { binding } = await connection(context, projectId);
    const row = context.storage.publicOperations.editTicketOperations(store, (rows) => {
      const target = rows.find(
        (r) =>
          r.installationId === instanceId &&
          r.projectId === projectId &&
          r.operationId === operationId,
      );
      if (!target || target.board !== binding) throw new Error("Move not available");
      if (target.revision !== revision || !snapshot(target, binding).actions.includes("retry"))
        return null;
      checkLimit(rows);
      rows.forEach(interrupt);
      if (
        rows.findLast((r) => r.projectId === projectId && r.installationId === instanceId) !==
        target
      )
        throw new Error("A newer move exists. Refresh the board.");
      Object.assign(target, executor());
      target.state = "running";
      target.stage = "reconciling";
      target.revision++;
      return target;
    });
    if (!row) throw new Error("Move changed. Refresh before retrying.");
    return launch(context, row);
  });
}
