import { write, type JsonObject } from "./fake-agent-context.js";

let pending: number | undefined;

/**
 * `PLANSWITCH` switches the agent to plan mode by itself and ends the turn.
 * `PLANEXIT` asks for a plan to be approved the way Grok does when it is in
 * plan mode, then ends the turn with the answer it got as its message.
 */
export function handlePlanExit(message: JsonObject): boolean {
  if (message.id === 976 && pending !== undefined && message.result) {
    const id = pending;
    pending = undefined;
    const { outcome } = message.result as { outcome?: string };
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fake-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Plan ${outcome}` },
        },
      },
    });
    write({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return true;
  }
  if (message.method !== "session/prompt" || typeof message.id !== "number") return false;
  const params = message.params as { prompt?: Array<{ text?: string }> };
  if (params.prompt?.[0]?.text?.startsWith("PLANSWITCH")) {
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fake-session",
        update: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
      },
    });
    write({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
    return true;
  }
  if (!params.prompt?.[0]?.text?.startsWith("PLANEXIT")) return false;
  pending = message.id;
  write({
    jsonrpc: "2.0",
    id: 976,
    method: "x.ai/exit_plan_mode",
    params: {
      sessionId: "fake-session",
      toolCallId: `plan-exit-${message.id}`,
      planContent: "1. Do it",
    },
  });
  return true;
}
