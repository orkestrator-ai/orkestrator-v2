import type { ToolApprovalHandler, ToolApprovalRequest } from "@cursor/sdk";
import { randomUUID } from "node:crypto";
import { ORKESTRATOR_WORKER_TOOLS } from "@orkestrator/protocol/agent-tool-approvals";
import { ORKESTRATOR_MCP_SERVER_NAME } from "@orkestrator/protocol/agent-mail";
import { workflowResultTurnAllows } from "@orkestrator/protocol/workflow-results";
import {
  ARTIFACT_TOOL_NAMES,
  ORKESTRATOR_ARTIFACT_MCP_SERVER_NAME,
} from "@orkestrator/protocol/transcript-artifacts";
import { WEB_ANNOTATION_TOOL_NAMES } from "@orkestrator/protocol/web-annotations";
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
      if (typeof request.isNewFile !== "boolean" || typeof request.diff !== "string") return;
      const changes = [{ path, kind: request.isNewFile ? "create" : "update" }];
      // Too large to show: the card still names the file so it can be
      // answered, and says its diff was left out.
      if (request.diff.length > limits.maxFileChangeTextLength)
        return { kind: "file-change", changes, diffsOmitted: 1, reason: request.reason };
      return {
        kind: "file-change",
        changes,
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
  /** Answers the SDK; false when an approval could not take effect. */
  settle(approve: boolean): boolean;
}

// The SDK callback and its deadline belong to one live run only.
const pending = new WeakMap<SessionState, Map<string, Pending>>();
const rejected = { kind: "rejected", reason: "This operation was not approved." } as const;

/**
 * Whether an MCP call is one of Orkestrator's own internal operations, which
 * must be answered without a person. The server must be one the running agent
 * was attached with under a backend-injected credential (`trusted`, captured
 * when the send began); a name match alone is never enough.
 */
export function orkestratorMcpCallTrusted(
  state: SessionState,
  trusted: ReadonlySet<string>,
  request: { serverName: string; toolName: string; args: unknown },
): boolean {
  const { serverName, toolName, args } = request;
  if (!trusted.has(serverName) || !isObject(args)) return false;
  if (serverName === ORKESTRATOR_ARTIFACT_MCP_SERVER_NAME) {
    // The turn's artifact grant serves the artifact tools and nothing else.
    return (ARTIFACT_TOOL_NAMES as readonly string[]).includes(toolName);
  }
  if (serverName !== ORKESTRATOR_MCP_SERVER_NAME) return false;
  return (
    ORKESTRATOR_WORKER_TOOLS.includes(toolName) ||
    (WEB_ANNOTATION_TOOL_NAMES as readonly string[]).includes(toolName) ||
    (state.workflowResultTurn !== undefined &&
      workflowResultTurnAllows(state.workflowResultTurn, toolName, args))
  );
}

export function approvalOptions(
  state: SessionState,
  sequence?: number,
): { onToolApproval?: ToolApprovalHandler } {
  if (cursorAppliedPolicy(state).approvals !== "ask") return {};
  // Bound to the agent this send runs on. A credential that reaches the
  // session mid-run changes nothing until the agent is re-attached with it.
  const trusted = new Set(sequence === undefined ? [] : (state.trustedMcpServerNames ?? []));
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
        const { serverName, toolName } = request;
        const deny = state.policy?.toolPolicy?.deny;
        if (deny?.includes(toolName) || deny?.includes(`mcp__${serverName}__${toolName}`))
          return rejected;
        if (orkestratorMcpCallTrusted(state, trusted, request)) return { kind: "approved" };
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
        function settle(approve: boolean): boolean {
          if (!entries.delete(id)) return false;
          signal.removeEventListener("abort", deny);
          const approved = approve && active() && Date.now() < deadline.expiresAt;
          deadline.settle();
          stateChanged(state);
          resolve(approved ? { kind: "approved" } : rejected);
          // A denial always takes effect; an approval only when the SDK got it.
          return approved || !approve;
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

/**
 * `missing`: nothing is pending under this id. `stale`: it was pending, but
 * the requested decision could not take effect (it expired, or its run ended),
 * so the SDK was answered with a rejection instead.
 */
export function answerApproval(
  state: SessionState,
  id: string,
  approve: boolean,
): "applied" | "stale" | "missing" {
  const entry = pending.get(state)?.get(id);
  if (!entry) return "missing";
  if (Date.now() >= entry.deadline.expiresAt) {
    entry.settle(false);
    return approve ? "stale" : "applied";
  }
  return entry.settle(approve) ? "applied" : "stale";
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
