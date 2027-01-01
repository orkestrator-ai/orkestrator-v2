/**
 * Calls a workflow-result connection the way an OpenCode server does: the
 * bound session in the registration's header, the calling session in each
 * `tools/call`.
 */
import { WORKFLOW_RESULT_SESSION_HEADER } from "./result-session.js";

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

export async function openCodeRpc(
  connection: { url: string; token: string },
  method: string,
  params: Record<string, unknown> = {},
  session: {
    /** The header's session; null sends none. */
    bound?: string | null;
    /** The session OpenCode says is calling; null says none. */
    caller?: string | null;
  } = {},
): Promise<OpenCodeRpcAnswer> {
  const bound = session.bound === undefined ? OPENCODE_TEST_SESSION : session.bound;
  const caller = session.caller === undefined ? OPENCODE_TEST_SESSION : session.caller;
  const response = await fetch(connection.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${connection.token}`,
      Accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(bound === null ? {} : { [WORKFLOW_RESULT_SESSION_HEADER]: bound }),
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
