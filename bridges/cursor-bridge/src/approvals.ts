import type { ToolApprovalHandler, ToolApprovalRequest } from "@cursor/sdk";
import { randomUUID } from "node:crypto";
import { ORKESTRATOR_WORKER_TOOLS } from "@orkestrator/protocol/agent-tool-approvals";
import { ORKESTRATOR_MCP_SERVER_NAME } from "@orkestrator/protocol/agent-mail";
import { workflowResultTurnAllows } from "@orkestrator/protocol/workflow-results";
import { InteractionDeadline } from "@orkestrator/protocol/agent-interaction-deadline";
import {
  AGENT_INTERACTION_DEFAULT_TIMEOUT_MS,
  AGENT_INTERACTION_LIMITS as limits,
} from "@orkestrator/protocol/agent-interactions";
import { PROMPT_TIMEOUT_MS } from "./config.js";
import { cursorAppliedPolicy } from "./execution-policy.js";
import { isObject, nonBlank, type SessionState } from "./state.js";
import { stateChanged } from "./state-revision.js";

// Use the same approval envelope as Pi and Codex. No session grant or
// permission rule can stand in for an SDK escalation.
function describe(request: ToolApprovalRequest) {
  switch (request.kind) {
    case "shell":
      if (!nonBlank(request.command) || !nonBlank(request.workingDirectory)) return;
      return {
        kind: "command",
        command: request.command,
        cwd: request.workingDirectory,
        reason: request.reason,
      };
    case "write":
    case "delete": {
      if (!nonBlank(request.path) || request.path.length > limits.maxFileChangePathLength) return;
      const path = request.path;
      if (request.kind === "delete")
        return { kind: "file-change", changes: [{ path, kind: "delete" }] };
      if (
        typeof request.isNewFile !== "boolean" ||
        typeof request.diff !== "string" ||
        request.diff.length > limits.maxFileChangeTextLength
      )
        return;
      return {
        kind: "file-change",
        changes: [{ path, kind: request.isNewFile ? "create" : "update" }],
        diffs: [request.isNewFile ? { path, newText: request.diff } : { path, diff: request.diff }],
        reason: request.reason,
      };
    }
    case "read":
      if (!nonBlank(request.path)) return;
      return { kind: "permission", title: "Read outside the workspace", reason: request.path };
    case "mcp":
      if (!nonBlank(request.serverName) || !nonBlank(request.toolName) || !isObject(request.args))
        return;
      return {
        kind: "permission",
        title: "Approve MCP tool",
        reason: JSON.stringify({
          server: request.serverName,
          tool: request.toolName,
          arguments: request.args,
        }),
      };
    default:
      return;
  }
}

interface Pending {
  details: NonNullable<ReturnType<typeof describe>>;
  deadline: InteractionDeadline;
  bytes: number;
  settle(approve: boolean): void;
}

// The SDK callback and its deadline belong to one live run only.
const pending = new WeakMap<SessionState, Map<string, Pending>>();
const rejected = { kind: "rejected", reason: "This operation was not approved." } as const;

export function approvalOptions(
  state: SessionState,
  sequence?: number,
): { onToolApproval?: ToolApprovalHandler } {
  if (cursorAppliedPolicy(state).approvals !== "ask") return {};
  return {
    // Only a send can authorize an operation. The agent-level handler keeps
    // the SDK in ask mode during attachment and rejects unowned requests.
    onToolApproval: async (request, { signal }) => {
      const turnDeadline =
        state.turnStartedAt === undefined ? undefined : state.turnStartedAt + PROMPT_TIMEOUT_MS;
      const active = () =>
        sequence !== undefined &&
        sequence === state.promptSequence &&
        state.status === "running" &&
        !state.closed &&
        !state.turnCancelRequested &&
        state.pendingCancelPromptSequence !== sequence &&
        !signal.aborted &&
        (turnDeadline === undefined || Date.now() < turnDeadline) &&
        cursorAppliedPolicy(state).approvals === "ask";
      if (!active()) return rejected;
      if (request.kind === "mcp") {
        const { serverName, toolName, args } = request;
        const deny = state.policy?.toolPolicy?.deny;
        if (deny?.includes(toolName) || deny?.includes(`mcp__${serverName}__${toolName}`))
          return rejected;
        // A same-named project server without an injected connection, or a
        // server removed by team policy during attach, is not trusted.
        if (
          serverName === ORKESTRATOR_MCP_SERVER_NAME &&
          isObject(args) &&
          state.mcpServerNames?.includes(serverName) &&
          (state.agentMcp ||
            (process.env.ORKESTRATOR_AGENT_MCP_URL?.trim() &&
              process.env.ORKESTRATOR_AGENT_MCP_TOKEN?.trim())) &&
          (ORKESTRATOR_WORKER_TOOLS.includes(toolName) ||
            (state.workflowResultTurn &&
              workflowResultTurnAllows(state.workflowResultTurn, toolName, args)))
        ) {
          return { kind: "approved" };
        }
      }
      const entries = pending.get(state) ?? new Map<string, Pending>();
      if (entries.size >= limits.maxPendingRequests) return rejected;
      const details = describe(request);
      if (!details) return rejected;
      // Reject oversized operations instead of asking about a shortened command.
      const summary = { ...details, diffs: undefined };
      const bytes = Buffer.byteLength(JSON.stringify(details)) + 1024;
      if (
        JSON.stringify(summary).length > limits.maxTextLength - 256 ||
        bytes + Array.from(entries.values()).reduce((sum, item) => sum + item.bytes, 0) >
          limits.maxSerializedPayloadBytes - 1024
      )
        return rejected;
      const id = randomUUID();
      return new Promise((resolve) => {
        const deny = () => settle(false);
        const deadline = new InteractionDeadline({
          onExpire: deny,
          expiresAt: Math.min(
            Date.now() + AGENT_INTERACTION_DEFAULT_TIMEOUT_MS,
            turnDeadline ?? Infinity,
          ),
          providerLimitAt: () => turnDeadline,
          unref: true,
        });
        function settle(approve: boolean) {
          if (!entries.delete(id)) return;
          signal.removeEventListener("abort", deny);
          deadline.settle();
          stateChanged(state);
          resolve(
            approve && active() && Date.now() < deadline.expiresAt
              ? { kind: "approved" }
              : rejected,
          );
        }
        entries.set(id, { details, deadline, bytes, settle });
        pending.set(state, entries);
        signal.addEventListener("abort", deny, { once: true });
        stateChanged(state);
      });
    },
  };
}

export function approvalsBody(state: SessionState) {
  return {
    revision: state.revision,
    approvals: Array.from(pending.get(state) ?? [], ([approvalId, { details, deadline }]) => ({
      ...details,
      approvalId,
      requestedAt: deadline.requestedAt,
      expiresAt: deadline.expiresAt,
      hold: deadline.hold(),
    })),
  };
}

export function hasApprovals(state: SessionState) {
  return Boolean(pending.get(state)?.size);
}

export function denyApprovals(state: SessionState) {
  for (const entry of Array.from(pending.get(state)?.values() ?? [])) entry.settle(false);
}

export function answerApproval(state: SessionState, id: string, approve: boolean) {
  const entry = pending.get(state)?.get(id);
  if (!entry) return false;
  entry.settle(approve);
  return true;
}

export function holdApproval(state: SessionState, id: string, held: boolean) {
  const entry = pending.get(state)?.get(id);
  if (!entry || Date.now() >= entry.deadline.expiresAt) {
    entry?.settle(false);
    return { status: "stale" };
  }
  const { deadline } = entry;
  const status = deadline.setHeld(held);
  if (status === "applied") stateChanged(state);
  return { status, expiresAt: deadline.expiresAt, hold: deadline.hold() };
}
