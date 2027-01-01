/**
 * Calls a workflow-result connection the way an OpenCode server does: the
 * attempt's credential signed for the session that owns it, and the calling
 * session in each `tools/call`.
 */

export const OPENCODE_TEST_SESSION = "ses_test_owner";

export interface OpenCodeRpcAnswer {
  status: number;
  text: string;
  result?: {
    tools?: Array<{ name: string; inputSchema?: Record<string, unknown> }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
  error?: unknown;
}

/** What these calls need of an `AgentToolConnection`. */
export interface OpenCodeTestConnection {
  url: string;
  token: string;
  sessionToken?: (sessionId: string) => string;
}

export async function openCodeRpc(
  connection: OpenCodeTestConnection,
  method: string,
  params: Record<string, unknown> = {},
  session: {
    /** The session the credential is signed for; null sends the unbound one. */
    bound?: string | null;
    /** The session OpenCode says is calling; null says none. */
    caller?: string | null;
    /** Sent as well, as a client that tries to name another owner would. */
    headers?: Record<string, string>;
  } = {},
): Promise<OpenCodeRpcAnswer> {
  const bound = session.bound === undefined ? OPENCODE_TEST_SESSION : session.bound;
  const caller = session.caller === undefined ? OPENCODE_TEST_SESSION : session.caller;
  const token =
    bound === null || !connection.sessionToken ? connection.token : connection.sessionToken(bound);
  const response = await fetch(connection.url, {
    method: "POST",
    headers: {
      ...session.headers,
      Authorization: `Bearer ${token}`,
      Accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params: {
        ...params,
        ...(method === "tools/call" && caller !== null
          ? { _meta: { "ai.opencode/sessionID": caller } }
          : {}),
      },
    }),
  });
  const text = await response.text();
  const payload = response.headers.get("content-type")?.startsWith("text/event-stream")
    ? text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length)
    : text;
  const parsed = payload ? (JSON.parse(payload) as Partial<OpenCodeRpcAnswer>) : {};
  return { ...parsed, status: response.status, text };
}
