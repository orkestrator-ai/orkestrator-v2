import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  isHandledSdkMessageType,
  isKnownInternalSdkMessageType,
  sessionHealth,
} from "../../types/index.js";
import { noteSteerStepFrame } from "../claude-steer-background.js";
import { handleSteerLifecycle } from "../claude-steer-delivery.js";
import { observeClaudeMessage } from "../diagnostics.js";
import { debugLog, isDebugLoggingEnabled } from "../logger.js";
import type { TurnState } from "../session-manager-prompt-turn.js";
import { handleAssistantMessage } from "./assistant.js";
import type { PromptMessageHandler } from "./context.js";
import { handleInitMessage } from "./init.js";
import { LEAF_MESSAGE_HANDLERS } from "./leaf.js";
import { handleResultMessage, settleSupersededResult } from "./result.js";
import { handleSystemMessage } from "./system.js";
import { handleUserMessage } from "./user.js";

/** `init` is the one `system` subtype with a module of its own. */
function handleSystemFrame(turn: TurnState, message: SDKMessage): Promise<void> {
  return message.type === "system" && message.subtype === "init"
    ? handleInitMessage(turn, message)
    : handleSystemMessage(turn, message);
}

/** What became of a steer, and the end of a turn that was waiting only for it. */
function handleLifecycleFrame(turn: TurnState, message: SDKMessage): Promise<void> | undefined {
  handleSteerLifecycle(turn, message);
  return settleSupersededResult(turn);
}

/**
 * Whether the CLI has gone on after its last result: it took an input, or its
 * root loop resumed by itself. A result of that work is then still to come.
 */
function startsRootWork(message: SDKMessage): boolean {
  const frame = message as { type: string; state?: unknown; parent_tool_use_id?: unknown };
  if (frame.type === "command_lifecycle") return frame.state === "started";
  return (frame.type === "assistant" || frame.type === "stream_event") && !frame.parent_tool_use_id;
}

/**
 * Everything the table does not claim.
 *
 * `HANDLED_SDK_MESSAGE_TYPES` is a `Record` over the SDK's own union, so a
 * type it does not name is an SDK addition and is counted; a type it names
 * as `false` is a documented gap this bridge has not filled yet and is
 * counted too — the point is that neither is silent. Names only: an SDK
 * message body carries prompts, file contents and tool output.
 */
function handleUnknownMessage(turn: TurnState, message: SDKMessage): void {
  // An internal CLI frame outside the SDK's union that the bridge has read and
  // needs nothing from. Not drift: counting it flagged every prompt as an
  // unrecognised event.
  if (isKnownInternalSdkMessageType(message.type)) return;
  sessionHealth(turn.session).recordUnknown(
    isHandledSdkMessageType(message.type)
      ? `unconsumed:${message.type}`
      : String(message.type ?? "(untyped)"),
  );
}

const MESSAGE_HANDLERS: Partial<
  Record<SDKMessage["type"] | "command_lifecycle", PromptMessageHandler>
> = {
  ...LEAF_MESSAGE_HANDLERS,
  system: handleSystemFrame,
  assistant: handleAssistantMessage,
  user: handleUserMessage,
  result: handleResultMessage,
  // Outside the SDK's union, see `KNOWN_INTERNAL_SDK_MESSAGE_TYPES`.
  command_lifecycle: handleLifecycleFrame,
};

/** The handler for one SDK frame, by its `type`. */
export function promptMessageHandler(type: unknown): PromptMessageHandler {
  return (
    (typeof type === "string" && Object.hasOwn(MESSAGE_HANDLERS, type)
      ? MESSAGE_HANDLERS[type as SDKMessage["type"]]
      : undefined) ?? handleUnknownMessage
  );
}

/** One SDK frame routed to this turn by the runtime's single consumer. */
export async function handleTurnMessage(turn: TurnState, message: SDKMessage): Promise<void> {
  const { sessionId, abortController, stream, diagnostics } = turn;
  if (abortController.signal.aborted) {
    return;
  }

  turn.sdkMessageCount += 1;
  // A superseded turn still draws frames for its own tools, after its
  // diagnostics have closed.
  if (diagnostics && !turn.queryEnded) observeClaudeMessage(diagnostics, message);
  // Fires once per streamed delta — i.e. per token. Both the object
  // literal and the write are guarded, not just the write.
  if (isDebugLoggingEnabled()) {
    debugLog("[session-manager] SDK event received", {
      sessionId,
      type: message.type,
      subtype: "subtype" in message ? message.subtype : undefined,
      sdkMessageCount: turn.sdkMessageCount,
    });
  }

  // Deltas are coalesced; everything else must observe them in order, so
  // settle the pending snapshot before handling a non-delta message.
  if (message.type !== "stream_event") stream.flushStreamedAssistantMessage();

  noteSteerStepFrame(turn.session, message);
  if (startsRootWork(message)) turn.supersededResult = undefined;

  // Await handlers that must complete work before processing the next frame.
  const handled = promptMessageHandler(message.type)(turn, message);
  if (handled) await handled;
}
