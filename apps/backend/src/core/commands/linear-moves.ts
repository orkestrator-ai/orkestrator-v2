import {
  getLinearMoveCommand,
  planLinearDrop,
  retryLinearMoveCommand,
  startLinearMoveCommand,
  type MoveIntent,
  type MoveSnapshot,
} from "@orkestrator/protocol/contract/domains/kanban";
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
const limit = 100;
function snapshot(row: Batch): MoveSnapshot {
  const { installationId, requestId, issues } = row;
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
          : issues.some((i) => i.outcome === "failed" || i.outcome === "unknown")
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
function interrupt(row: Batch) {
  if (row.state !== "running" || running(row)) return;
  for (const item of row.issues) {
    if (item.outcome === "writing") item.outcome = "unknown";
    if (item.outcome === "pending") item.outcome = "failed";
  }
  settle(row);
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
    const options = await getLinearBoardOptions(token, board.teamId, timeout());
    if (!options.states.some((s) => s.id === stateId)) throw new Error("Invalid destination");
    const list = await listLinearIssues(token, board, timeout());
    const byId = new Map(list.map((issue) => [issue.id, issue]));
    const lane = list.filter((issue) => issue.stateId === stateId);
    const dropped = issueIds.flatMap((id) => byId.get(id) ?? []);
    if (anchor && (!lane.some((i) => i.id === anchor.issueId) || issueIds.includes(anchor.issueId)))
      throw new Error("Drop target changed");
    const neighbours = () =>
      intentFingerprint(
        "linear.move",
        lane
          .filter((issue) => !row.issues.some((item) => item.issueId === issue.id))
          .map((issue) => [issue.id, issue.sortOrder]),
      );
    const shifted = row.neighbours !== undefined && row.neighbours !== neighbours();
    if (!row.issues.some((i) => i.expected)) {
      const orders =
        anchor === undefined ? null : planLinearDrop({ issues: lane }, dropped, anchor);
      if (orders && new Set([...orders.keys(), ...issueIds]).size > limit)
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
      }
      if (anchor !== undefined) row.neighbours = neighbours();
      row.stage = "moving";
      update(context, row);
    }
    // One active batch per backend. Serial writes avoid racing a provider cooldown
    // and make the single in-flight issue unambiguous across process death.
    for (const item of row.issues) {
      if (item.outcome === "moved" || item.outcome === "changed") continue;
      if (row.retryAfter && row.retryAfter > Date.now()) break;
      const { issueId, sortOrder } = item;
      try {
        await check();
        const current = await getLinearIssueWithIds(token, issueId, timeout());
        if (current.id !== issueId || !issueIsOnBoard(current, board)) {
          item.outcome = "changed";
          continue;
        }
        if (
          current.stateId === stateId &&
          (sortOrder === undefined || current.sortOrder === sortOrder)
        ) {
          item.outcome = "moved";
          item.updatedAt = current.updatedAt;
          continue;
        }
        if (shifted || current.updatedAt !== item.expected) {
          item.outcome = "changed";
          continue;
        }
        // An ambiguous request may still arrive. Only reconcile it, never send it again.
        if (item.outcome === "unknown") continue;
        await check();
        item.outcome = "writing";
        update(context, row);
        const updated = await updateLinearIssue(
          token,
          issueId,
          {
            ...(current.stateId !== stateId ? { stateId } : {}),
            ...(sortOrder !== undefined ? { sortOrder } : {}),
          },
          timeout(),
        );
        if (updated.id !== issueId || updated.stateId !== stateId)
          throw new Error("Unexpected issue");
        item.outcome = "moved";
        item.updatedAt = updated.updatedAt;
        item.sortOrder = updated.sortOrder ?? sortOrder;
      } catch (error) {
        failed(error);
        if (item.outcome !== "unknown")
          item.outcome =
            item.outcome === "writing" && !(error instanceof LinearRateLimit)
              ? "unknown"
              : "failed";
      } finally {
        update(context, row);
      }
    }
  } catch (error) {
    failed(error);
  }
  for (const item of row.issues) if (item.outcome === "pending") item.outcome = "failed";
  settle(row);
  update(context, row);
}
function launch(context: CommandContext, row: Batch) {
  const result = snapshot(row);
  void run(context, row).catch(() => {
    // A storage failure must not trigger more writes. Preserve the last durable fence.
    try {
      context.storage.publicOperations.editTicketOperations(store, (rows) => {
        const current = rows.find((x) => x.operationId === row.operationId);
        if (current?.revision === row.revision) {
          current.state = "unknown";
          current.stage = "storage-error";
          current.revision++;
        }
      });
    } catch {
      /* Recovery reads the last durable revision after restart. */
    }
  });
  return result;
}
function validate({ issueIds, stateId, anchor }: MoveIntent) {
  if (
    !issueIds.length ||
    issueIds.length > limit ||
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
      if (rows.some((r) => running(r)))
        throw new Error("A Linear move is already in progress. Refresh and try again.");
      rows.push(candidate);
      return candidate;
    });
    return row.operationId === candidate.operationId ? launch(context, row) : replay(row);
  });
  register(getLinearMoveCommand, async ({ projectId, requestId }, context) => {
    const { instanceId } = await context.storage.previewServices.getPreviewBackendIdentity();
    const ledger = context.storage.publicOperations;
    const row = (await ledger.ticketOperations(store)).findLast(
      (r) =>
        r.installationId === instanceId &&
        r.projectId === projectId &&
        (requestId === undefined || requestId === r.requestId),
    );
    if (!row) return null;
    if (row.state === "running" && !running(row))
      return ledger.editTicketOperations(store, (rows) => {
        const current = rows.find((r) => r.operationId === row.operationId)!;
        interrupt(current);
        return snapshot(current);
      });
    return snapshot(row);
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
      if (target.revision !== revision || !snapshot(target).actions.includes("retry")) return null;
      checkLimit(rows);
      rows.forEach(interrupt);
      if (
        rows.findLast((r) => r.projectId === projectId && r.installationId === instanceId) !==
        target
      )
        throw new Error("A newer move exists. Refresh the board.");
      if (rows.some((r) => running(r))) throw new Error("Linear is busy");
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
