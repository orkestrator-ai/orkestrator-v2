/**
 * Ties a workflow-result connection to the one agent session it was made for.
 *
 * OpenCode registers an MCP server for a whole directory, and a sub-agent
 * inherits the permission rules of the session that started it. So the
 * attempt's own credential cannot tell its session from a sub-agent of it.
 * OpenCode names the calling session in every `tools/call`
 * (`params._meta["ai.opencode/sessionID"]`). When the OpenCode provider
 * dispatches a turn, it has the attempt's credential signed for the turn's
 * session (`AgentToolConnection.sessionToken`), and a call from any other
 * session, or from none, is refused. The owner is part of the signature, so
 * nothing in a request can name another one.
 *
 * The calling session's id only ever narrows what the signed credential
 * allows: OpenCode says it identifies the session and authenticates nothing.
 */
import { McpServer } from "@modelcontextprotocol/server";
import type { StructuredOutputProvider } from "@orkestrator/protocol/structured-output";

const OPENCODE_SESSION_META_KEY = "ai.opencode/sessionID";
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Whether a credential can be signed for this session id. */
export function isResultSessionId(value: string): boolean {
  return SESSION_ID_PATTERN.test(value);
}

/**
 * Whether this provider's result connections belong to one session, so its
 * agents are given no result key and its graph outputs take short tool names.
 */
export function usesSessionBoundResults(provider: StructuredOutputProvider | undefined): boolean {
  return provider === "opencode";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A call the bound session did not make. */
export interface ForeignSessionCall {
  /** The tool it named, when it named one. */
  tool?: string;
  /** False when the call named no session at all. */
  named: boolean;
}

/** The first `tools/call` of a request body that the bound session did not make. */
export function foreignSessionCall(
  body: unknown,
  sessionId: string,
): ForeignSessionCall | undefined {
  for (const message of Array.isArray(body) ? body : [body]) {
    const request = record(message);
    if (request?.method !== "tools/call") continue;
    const params = record(request.params);
    const caller = record(params?._meta)?.[OPENCODE_SESSION_META_KEY];
    if (caller === sessionId) continue;
    return {
      ...(typeof params?.name === "string" ? { tool: params.name } : {}),
      named: typeof caller === "string",
    };
  }
  return undefined;
}

/** Why a refused call was refused, for the user. Holds no key and no session id. */
export function foreignSessionReason(call: Pick<ForeignSessionCall, "named">): string {
  return call.named
    ? "the call came from another session, such as a sub-agent, and only the session that owns this attempt may use its result tools"
    : "the call did not say which session made it, so it could not be matched to the session that owns this attempt";
}

/** A server that answers every tool call with the refusal and runs nothing. */
export function createForeignSessionServer(call: Pick<ForeignSessionCall, "named">): McpServer {
  const server = new McpServer(
    { name: "orkestrator-workflow-result", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const refusal = {
    ok: false,
    error: {
      code: "capability_denied",
      nextAction: "stop",
      message: `Refused: ${foreignSessionReason(call)}. Nothing was stored. If another agent started you, return your findings to it as text instead.`,
    },
  };
  server.server.setRequestHandler("tools/list", () => ({ tools: [] }));
  server.server.setRequestHandler("tools/call", () => ({
    content: [{ type: "text" as const, text: JSON.stringify(refusal) }],
    structuredContent: refusal,
    isError: true,
  }));
  return server;
}
