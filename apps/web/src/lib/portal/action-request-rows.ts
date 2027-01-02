import { MAX_ENVIRONMENT_DELETIONS } from "@orkestrator/protocol/coordinator";
import { parseProjectHomeMessage } from "@orkestrator/protocol/project-home-message";
import { parseWorkerQuestionRelay } from "@orkestrator/protocol/worker-question-relay";
import type { NodeActionRequestView } from "./portal-store";

/**
 * The request kinds this window can describe and review. A newer node can
 * store a kind this client does not know: it is never offered for approval.
 */
export const SUPPORTED_ACTION_KINDS: ReadonlySet<string> = new Set<NodeActionRequestView["kind"]>([
  "delete-environment",
  "delete-environments",
  "create-project",
  "update-project-files",
  "reveal-env-value",
  "apply-root-changes",
  "update-agents-md",
  "switch-agent-account",
  "answer-worker-question",
  "message-project-home",
  "restart-machines",
]);

/** A pending request this window cannot review: shown as a notice, never resolved here. */
export interface NodeActionRequestNotice {
  requestId: string;
  kind: string;
  problem: "unsupported" | "invalid";
}

export type ParsedActionRequestRow =
  { row: NodeActionRequestView } | { notice: NodeActionRequestNotice } | null;

const TARGET_TEXT = [
  "environmentId",
  "environmentName",
  "projectId",
  "nodeProjectId",
  "projectName",
  "location",
  "gitRemote",
  "platform",
  "accountId",
  "accountLabel",
] as const;
const ROW_TEXT = ["reason", "askedBecause", "approvalUnavailable", "state", "expiresAt"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const optionalText = (value: unknown) => value === undefined || typeof value === "string";
const optionalTextList = (value: unknown) =>
  value === undefined ||
  (Array.isArray(value) && value.every((entry) => typeof entry === "string"));

function validTarget(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.nodeId === "string" &&
    typeof value.nodeName === "string" &&
    TARGET_TEXT.every((key) => optionalText(value[key])) &&
    optionalTextList(value.files) &&
    optionalTextList(value.keys)
  );
}

/** The warnings an owner read for one environment. */
function validDeletion(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { running, openPr, uncommitted, unavailable } = value;
  return (
    typeof running === "boolean" &&
    typeof openPr === "boolean" &&
    (uncommitted === null || typeof uncommitted === "boolean") &&
    optionalText(unavailable)
  );
}

/** What a restart would interrupt on one machine; null when its owner could not read it. */
function validImpact(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isRecord(value) &&
      ["workingAgents", "waitingAgents", "activePipelines", "terminals"].every(
        (key) => typeof value[key] === "number",
      ) &&
      ["unknownAgents", "containerTerminals"].every(
        (key) => value[key] === undefined || typeof value[key] === "number",
      ))
  );
}

/** The data each kind's review renders, checked before it can reach a dialog. */
function validKindData(row: Record<string, unknown>, kind: string): boolean {
  switch (kind) {
    case "delete-environment":
      // An older owner sends no warnings for a single deletion.
      return (row.targets as Record<string, unknown>[]).every(
        (target) => target.deletion === undefined || validDeletion(target.deletion),
      );
    case "delete-environments":
      return (
        Array.isArray(row.targets) &&
        row.targets.length >= 2 &&
        row.targets.length <= MAX_ENVIRONMENT_DELETIONS &&
        row.targets.every(
          (target: unknown) =>
            isRecord(target) &&
            ["nodeId", "nodeName", "environmentId", "environmentName", "projectName"].every(
              (key) => typeof target[key] === "string" && target[key].trim().length > 0,
            ) &&
            validDeletion(target.deletion),
        )
      );
    case "update-agents-md":
      return (
        isRecord(row.agentsMd) &&
        Array.isArray(row.agentsMd.changes) &&
        row.agentsMd.changes.every(
          (change) =>
            isRecord(change) &&
            typeof change.action === "string" &&
            typeof change.text === "string" &&
            optionalText(change.replaces),
        )
      );
    case "answer-worker-question":
      return parseWorkerQuestionRelay(row.workerQuestion) !== null;
    case "message-project-home":
      return parseProjectHomeMessage(row.projectHomeMessage) !== null;
    case "restart-machines": {
      const targets = row.targets as Record<string, unknown>[];
      const machines = isRecord(row.machineRestarts) ? row.machineRestarts.machines : null;
      return (
        Array.isArray(machines) &&
        machines.length === targets.length &&
        machines.every(
          (machine, index) =>
            isRecord(machine) &&
            machine.nodeId === targets[index]!.nodeId &&
            validImpact(machine.impact),
        )
      );
    }
    case "create-project":
      return row.requestedBy === undefined || isRecord(row.requestedBy);
    default:
      return true;
  }
}

/**
 * One wire row from a node's pending list, checked on its own so a malformed
 * or newer record never hides another request or breaks the window. Null for
 * a row without even an identity, which nothing can show or resolve.
 */
export function parseActionRequestRow(value: unknown): ParsedActionRequestRow {
  if (!isRecord(value) || typeof value.requestId !== "string" || !value.requestId) return null;
  const kind = typeof value.kind === "string" ? value.kind.slice(0, 64) : "";
  const notice = (problem: NodeActionRequestNotice["problem"]) => ({
    notice: { requestId: value.requestId as string, kind, problem },
  });
  if (!SUPPORTED_ACTION_KINDS.has(kind)) return notice("unsupported");
  if (
    !Array.isArray(value.targets) ||
    value.targets.length === 0 ||
    !value.targets.every(validTarget) ||
    !ROW_TEXT.every((key) => optionalText(value[key])) ||
    (value.requestedBy !== undefined &&
      (!isRecord(value.requestedBy) || typeof value.requestedBy.projectId !== "string")) ||
    !validKindData(value, kind)
  )
    return notice("invalid");
  return { row: value as unknown as NodeActionRequestView };
}
