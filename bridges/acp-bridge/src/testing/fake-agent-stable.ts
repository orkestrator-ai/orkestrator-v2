import { appendFileSync } from "node:fs";
import {
  holdTurnFile,
  isObject,
  whenFileExists,
  write,
  type JsonObject,
} from "./fake-agent-context.js";

/** Request ids the fake agent uses for its own requests in these scenarios. */
const ELICITATION_REQUEST_ID = 950;
const CHILD_PERMISSION_REQUEST_ID = 951;

let pendingPrompt: number | undefined;

function update(sessionId: string, value: JsonObject): void {
  write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } });
}

function endTurn(text: string): void {
  if (pendingPrompt === undefined) return;
  update("fake-session", { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  write({ jsonrpc: "2.0", id: pendingPrompt, result: { stopReason: "end_turn" } });
  pendingPrompt = undefined;
}

/**
 * Stable ACP (SDK 2.9+) scenarios, driven by the prompt text:
 *
 * - `STABLE_UPDATES:<json array>` sends each element as a `session/update`:
 *   a bare update goes to the session, `{ sessionId, update }` to that child
 *   session (or `{ notification: { method, params } }` as a notification).
 *   With a hold file configured, `{ waitForRelease: N }` waits for its
 *   numbered stage file before emitting the next frame.
 * - `ELICIT:<json params>` sends `elicitation/create` and reports the answer.
 * - `CHILD_PERMISSION:<child session id>` announces the child and sends a
 *   permission request under its session id, then reports the answer.
 * - `NOT_FOUND` answers the prompt with ACP's `-32002`.
 */
export function handleStableScenario(message: JsonObject): boolean {
  if (message.id === ELICITATION_REQUEST_ID && ("result" in message || "error" in message)) {
    if (process.env.FAKE_ACP_ELICITATION_FILE) {
      appendFileSync(process.env.FAKE_ACP_ELICITATION_FILE, `${JSON.stringify(message)}\n`);
    }
    endTurn(`elicited:${JSON.stringify(message.result ?? message.error)}`);
    return true;
  }
  if (message.id === CHILD_PERMISSION_REQUEST_ID && "result" in message) {
    endTurn(`child-permission:${JSON.stringify(message.result)}`);
    return true;
  }
  if (message.method !== "session/prompt" || typeof message.id !== "number") return false;
  const params = message.params as { prompt?: Array<{ text?: unknown }> } | undefined;
  const prompt = typeof params?.prompt?.[0]?.text === "string" ? params.prompt[0].text : "";
  if (prompt.startsWith("STABLE_UPDATES:")) {
    const frames = JSON.parse(prompt.slice("STABLE_UPDATES:".length)) as JsonObject[];
    const emit = (start: number) => {
      for (let index = start; index < frames.length; index += 1) {
        const frame = frames[index]!;
        if (holdTurnFile && typeof frame.waitForRelease === "number") {
          whenFileExists(`${holdTurnFile}.${frame.waitForRelease}`, () => emit(index + 1));
          return;
        }
        if (isObject(frame.notification)) {
          write({ jsonrpc: "2.0", ...frame.notification });
        } else if (typeof frame.sessionId === "string" && isObject(frame.update)) {
          update(frame.sessionId, frame.update);
        } else {
          update("fake-session", frame);
        }
      }
      write({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
    };
    emit(0);
    return true;
  }
  if (prompt.startsWith("ELICIT:")) {
    pendingPrompt = message.id;
    write({
      jsonrpc: "2.0",
      id: ELICITATION_REQUEST_ID,
      method: "elicitation/create",
      params: { sessionId: "fake-session", ...(JSON.parse(prompt.slice(7)) as JsonObject) },
    });
    return true;
  }
  if (prompt.startsWith("CHILD_PERMISSION:")) {
    const child = prompt.slice("CHILD_PERMISSION:".length);
    pendingPrompt = message.id;
    update("fake-session", {
      sessionUpdate: "subagent_update",
      sessionId: child,
      title: "Reviewer",
      state: { state: "running" },
    });
    update(child, {
      sessionUpdate: "tool_call",
      toolCallId: "call_1",
      title: "Edit notes.md",
      kind: "edit",
      status: "pending",
    });
    write({
      jsonrpc: "2.0",
      id: CHILD_PERMISSION_REQUEST_ID,
      method: "session/request_permission",
      params: {
        sessionId: child,
        toolCall: {
          toolCallId: "call_1",
          kind: "edit",
          title: "Edit notes.md",
          locations: [{ path: "/work/notes.md" }],
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return true;
  }
  if (prompt === "NOT_FOUND") {
    write({
      jsonrpc: "2.0",
      id: message.id,
      error: {
        code: -32002,
        message: "Resource not found: /private/path",
        data: { sessionId: "fake-session" },
      },
    });
    return true;
  }
  return false;
}
