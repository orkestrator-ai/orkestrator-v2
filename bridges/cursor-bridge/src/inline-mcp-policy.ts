/**
 * Inline MCP servers the team's MCP policy refused (SDK 1.5.3).
 *
 * `AgentOptions.mcpServers` is how this bridge hands Cursor the Orkestrator
 * server (and, without project settings, the user's). Since 1.5.3 a server the
 * team's policy refuses fails the workspace start with
 * `InlineMcpServersBlockedError` instead of being skipped. The class is not
 * exported, so it is matched on `name`, through the SDK's `cause` wrapping. Its
 * `servers` names each refused server and why: `teamPolicy`, or
 * `teamNetworkAllowlist` when the server's address is not on the team's
 * network allowlist.
 *
 * The bridge shows a notice naming them, so the user knows why the
 * Orkestrator tools are missing, and leaves them out of the next attach under
 * the same MCP configuration, so the session still starts without them.
 */
import { findNamedError } from "./provider-failure.js";
import { CURSOR_INLINE_MCP_BLOCKED_NOTICE_ID, setConditionNotice } from "./runtime-notices.js";
import type { SessionState } from "./state.js";

export const INLINE_MCP_SERVERS_BLOCKED_ERROR = "InlineMcpServersBlockedError";
const MAX_BLOCKED_SERVERS = 32;
const MAX_SERVER_NAME_LENGTH = 128;

export interface InlineMcpServerBlock {
  name: string;
  /** `teamPolicy` or `teamNetworkAllowlist`; anything else as the SDK said it. */
  reason: string;
}

/** The refused servers, when `error` is (or wraps) the SDK's refusal. */
export function inlineMcpServersBlocked(error: unknown): InlineMcpServerBlock[] | undefined {
  const refusal = findNamedError(error, INLINE_MCP_SERVERS_BLOCKED_ERROR);
  if (!refusal) return undefined;
  const servers = Array.isArray(refusal.servers) ? refusal.servers : [];
  const blocked: InlineMcpServerBlock[] = [];
  for (const server of servers.slice(0, MAX_BLOCKED_SERVERS)) {
    if (typeof server !== "object" || server === null) continue;
    const { name, reason } = server as Record<string, unknown>;
    if (typeof name !== "string" || name.length === 0) continue;
    blocked.push({
      name: name.slice(0, MAX_SERVER_NAME_LENGTH),
      reason: typeof reason === "string" && reason.length > 0 ? reason.slice(0, 64) : "unknown",
    });
  }
  return blocked;
}

function reasonText(reason: string): string {
  if (reason === "teamNetworkAllowlist") return "not on the team network allowlist";
  if (reason === "teamPolicy") return "blocked by team MCP policy";
  return reason;
}

/**
 * Record a refusal: the notice, and the names the next attach leaves out.
 * False when `error` is not a refusal. Synchronous; never throws.
 */
export function noteInlineMcpServersBlocked(
  state: SessionState,
  error: unknown,
  configKey: string | undefined,
): boolean {
  const blocked = inlineMcpServersBlocked(error);
  if (!blocked) return false;
  const names = [...new Set(blocked.map((server) => server.name))];
  if (configKey !== undefined) {
    const previous =
      state.blockedInlineMcp?.configKey === configKey ? state.blockedInlineMcp.names : [];
    state.blockedInlineMcp = { configKey, names: [...new Set([...previous, ...names])] };
  }
  const described =
    blocked.length > 0
      ? blocked.map((server) => `${server.name} (${reasonText(server.reason)})`).join(", ")
      : "unnamed servers";
  setConditionNotice(state, {
    id: CURSOR_INLINE_MCP_BLOCKED_NOTICE_ID,
    code: "config-not-applied",
    method: "mcpServers",
    // The Orkestrator server carries the agent's own tools: without it the
    // session runs, but cannot report, ask or hand work back.
    severity: names.includes("orkestrator") ? "error" : "warning",
    source: "provider",
    subject: names.join(", "),
    message: `Cursor's team MCP policy refused ${described}; the session runs without ${
      names.length === 1 ? "it" : "them"
    }`,
    detail: blocked.map((server) => `${server.name}: ${server.reason}`).join("; "),
  });
  return true;
}

/**
 * The servers an attach under `configKey` should leave out. Empty once the
 * MCP configuration changes: a new configuration is asked about afresh.
 */
export function blockedInlineMcpNames(state: SessionState, configKey: string): string[] {
  return state.blockedInlineMcp?.configKey === configKey ? state.blockedInlineMcp.names : [];
}
