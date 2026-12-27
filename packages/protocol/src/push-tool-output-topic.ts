/**
 * The `tool-output` topic's keys and parts (docs/architecture/push-events.md).
 * Apart from `push-events.ts`, which a renderer loads at startup: only an
 * expanded, running tool row needs these.
 *
 * Browser-safe: no Node or Bun imports.
 */
import {
  PUSH_LIMITS,
  formatNativeSessionPushKey,
  parseNativeSessionPushKey,
  pushUtf8Bytes,
  type NativeSessionPushKey,
  type PushTopic,
} from "./push-events.js";

/**
 * One tool call's output in a native session; an expanded, running row
 * subscribes to it (docs/architecture/push-events.md, "The `tool-output`
 * topic"). The frame says the output moved; the row reads it with the bounded
 * `get_native_agent_tool_output`.
 */
export const TOOL_OUTPUT_PUSH_TOPIC = "tool-output" satisfies PushTopic;
/** The only part a `tool-output` frame names. */
export const TOOL_OUTPUT_PUSH_PARTS = ["output"] as const;
export type ToolOutputPushPart = (typeof TOOL_OUTPUT_PUSH_PARTS)[number];
/** A tool call id longer than this (UTF-8) makes no key. */
export const TOOL_OUTPUT_PUSH_TOOL_ID_MAX_BYTES = 256;

export interface ToolOutputPushKey extends NativeSessionPushKey {
  toolUseId: string;
  messageId?: string;
}

/**
 * The last segment carries the call ID and, for occurrence-aware clients,
 * the transcript row ID. A literal colon separates the encoded fields.
 */
export function formatToolOutputPushKey(key: ToolOutputPushKey): string {
  const occurrence = key.messageId === undefined ? "" : `:${encodeURIComponent(key.messageId)}`;
  return `${formatNativeSessionPushKey(key)}/${encodeURIComponent(key.toolUseId)}${occurrence}`;
}

export function parseToolOutputPushKey(key: string): ToolOutputPushKey | null {
  if (pushUtf8Bytes(key) > PUSH_LIMITS.maxKeyBytes) return null;
  const last = key.lastIndexOf("/");
  if (last <= 0 || last === key.length - 1) return null;
  const fields = key.slice(last + 1).split(":");
  if (fields.length > 2) return null;
  let toolUseId: string;
  let messageId: string | undefined;
  try {
    toolUseId = decodeURIComponent(fields[0]!);
    messageId = fields[1] === undefined ? undefined : decodeURIComponent(fields[1]);
  } catch {
    return null;
  }
  if (!toolUseId.trim() || pushUtf8Bytes(toolUseId) > TOOL_OUTPUT_PUSH_TOOL_ID_MAX_BYTES)
    return null;
  if (messageId !== undefined && (!messageId.trim() || pushUtf8Bytes(messageId) > 512)) return null;
  const session = parseNativeSessionPushKey(key.slice(0, last));
  if (!session) return null;
  const parsed = { ...session, toolUseId, ...(messageId === undefined ? {} : { messageId }) };
  return formatToolOutputPushKey(parsed) === key ? parsed : null;
}
