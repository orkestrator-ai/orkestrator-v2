/**
 * Turning one Pi tool call into the card the shared renderer draws.
 *
 * This and {@link ./translate.ts} are the engine boundary. Every Pi-specific
 * shape stops here: downstream sees a title, bounded arguments, bounded output
 * and an optional diff, and never learns that `edit` reports its diff under
 * `details.diff` while `bash` reports truncation under `details.truncation`.
 *
 * Nothing here throws. A tool variant Pi adds — or a custom tool from a
 * project extension, whose shape this bridge cannot know at all — must degrade
 * to a plain card, because these branches run mid-turn.
 */
import { redactRemoteShellPart } from "@orkestrator/protocol/remote-shell-redaction";
import {
  MAX_TOOL_ARGUMENT_BYTES,
  MAX_TOOL_DIFF_BYTES,
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TOOL_RESULT_IMAGES,
  MAX_TOOL_RESULT_IMAGE_BYTES,
  MAX_TOOL_TITLE_BYTES,
} from "./config.js";
import { boundText } from "./transcript.js";
import {
  isObject,
  nonBlank,
  TODO_STATUSES,
  type BridgeToolDiff,
  type JsonObject,
  type TodoItem,
  type TodoStatus,
} from "./state.js";

export interface RenderedToolCall {
  toolName: string;
  toolTitle?: string;
  toolArgs?: JsonObject;
  toolOutput?: string;
  toolError?: string;
  toolDiff?: BridgeToolDiff;
  /** Present when this call carried a whole todo list, not a delta. */
  todos?: TodoItem[];
  /**
   * Images the tool returned, as data URLs the renderer can show.
   *
   * Rendered as their own transcript rows rather than as the literal `[image]`
   * the text projection used to produce — a screenshot the model looked at is
   * something the user should be able to look at too.
   */
  images?: Array<{ fileUrl: string; content: string }>;
  /**
   * One bounded line about the result that its text may not say: `bash`'s
   * `details.fullOutputError` (Pi 1.6.1, the full output of a truncated run
   * could not be saved) or `read`'s `details.imageUnsupportedByModel` (Pi
   * 1.6.0, the model that read the image cannot see images). Also appended to
   * the card's text when that text lacks it.
   */
  toolNotice?: string;
}

/** Longest `toolNotice`. */
const MAX_TOOL_NOTICE_CHARS = 300;

function toolNotice(toolName: string, details: JsonObject | undefined): string | undefined {
  if (!details) return undefined;
  const clip = (text: string) =>
    text.length > MAX_TOOL_NOTICE_CHARS ? `${text.slice(0, MAX_TOOL_NOTICE_CHARS - 1)}…` : text;
  if (nonBlank(details.fullOutputError)) {
    return clip(
      `The full output could not be saved: ${details.fullOutputError.trim().split("\n")[0]}`,
    );
  }
  if (toolName === "read" && nonBlank(details.imageUnsupportedByModel)) {
    return clip(
      `${details.imageUnsupportedByModel.trim()} cannot see images; the model was sent a placeholder instead.`,
    );
  }
  return undefined;
}

export interface ToolCallSource {
  toolName: string;
  input: unknown;
  /** Present once the call has settled, or on a streaming partial result. */
  result?: unknown;
  isError?: boolean;
}

/**
 * The part of a card that depends only on the tool and its arguments.
 *
 * Pi sends a call's arguments on its start frame and the same object again on
 * every `tool_execution_update`, so the translator renders this once per call
 * and passes it back to {@link renderToolCall} for each later frame. Only the
 * result-derived fields (output, error, diff, images, notice) change while a
 * call streams.
 */
export interface ToolInputRendering {
  toolName: string;
  toolTitle: string;
  toolArgs?: JsonObject;
  /** Present when the arguments carried a whole todo list. */
  todos?: TodoItem[];
}

/** Render the title, bounded arguments and todo list of a call. Never throws. */
export function renderToolInput(toolName: string, input: unknown): ToolInputRendering {
  const name = nonBlank(toolName) ? toolName : "tool";
  const args = isObject(input) ? input : {};
  const rendering: ToolInputRendering = {
    toolName: name,
    toolTitle: boundText(toolTitle(name, args), MAX_TOOL_TITLE_BYTES),
    toolArgs: boundArguments(args),
  };
  const todos = readTodos(args.todos);
  if (todos.length > 0) rendering.todos = todos;
  return redactRemoteShellPart(rendering);
}

/**
 * Render a tool call at whatever stage it has reached.
 *
 * Called for the start frame, every streaming update and the end frame, so it
 * must be stable: patching a card with a *worse* title than it already had is
 * a visible flicker, which is why an unresolvable title falls back to the tool
 * name rather than to an empty string.
 *
 * `inputRendering`, when given, must be {@link renderToolInput}'s result for
 * this call's tool name and input; it saves re-rendering them per frame.
 */
export function renderToolCall(
  source: ToolCallSource,
  inputRendering?: ToolInputRendering,
): RenderedToolCall {
  const toolName = nonBlank(source.toolName) ? source.toolName : "tool";
  const input = isObject(source.input) ? source.input : {};
  const head = inputRendering ?? renderToolInput(toolName, input);
  const rendered: RenderedToolCall = {
    toolName,
    toolTitle: head.toolTitle,
    toolArgs: head.toolArgs,
  };
  if (head.todos) rendered.todos = head.todos;

  const details = toolResultDetails(source.result);
  const text = toolResultText(source.result);
  if (source.isError) {
    // The model reads the same text as its tool result, so an error card must
    // carry it verbatim rather than a generic failure line. That includes a
    // call whose arguments were not a JSON object (Pi 1.3+ `argumentsError`):
    // Pi fails it in validation, before any hook, with `{}` as its input and
    // the text the model sent in this error, so no arguments are invented.
    rendered.toolError = boundText(text || `The ${toolName} tool failed`, MAX_TOOL_OUTPUT_BYTES);
  } else if (text) {
    rendered.toolOutput = boundText(text, MAX_TOOL_OUTPUT_BYTES);
  }

  const images = toolResultImages(source.result);
  if (images.length > 0) rendered.images = images;

  const diff = readDiff(toolName, input, details);
  if (diff) rendered.toolDiff = diff;

  const notice = toolNotice(toolName, details);
  if (notice) {
    rendered.toolNotice = notice;
    // Visible on today's card too. Pi's bash text already ends on "Could not
    // save the full output: …"; a read's image note is shown only in Pi's TUI.
    const said = (text: string | undefined) =>
      text?.includes("Could not save the full output") || text?.includes(notice);
    if (rendered.toolError !== undefined) {
      if (!said(rendered.toolError)) {
        rendered.toolError = boundText(`${rendered.toolError}\n\n${notice}`, MAX_TOOL_OUTPUT_BYTES);
      }
    } else if (!said(rendered.toolOutput)) {
      rendered.toolOutput = boundText(
        rendered.toolOutput ? `${rendered.toolOutput}\n\n${notice}` : notice,
        MAX_TOOL_OUTPUT_BYTES,
      );
    }
  }
  return redactRemoteShellPart(rendered);
}

/**
 * Images carried by a tool result.
 *
 * Bounded in count and in bytes: a data URL is the image itself, and the
 * transcript budget is shared with everything else in the session. An image
 * over the cap is dropped rather than truncated — half a data URL renders as a
 * broken image, which is worse than the `[image]` placeholder it replaced.
 */
function toolResultImages(result: unknown): Array<{ fileUrl: string; content: string }> {
  if (!isObject(result) || !Array.isArray(result.content)) return [];
  const images: Array<{ fileUrl: string; content: string }> = [];
  for (const block of result.content) {
    if (images.length >= MAX_TOOL_RESULT_IMAGES) break;
    if (!isObject(block) || block.type !== "image") continue;
    const data = readString(block.data);
    const mimeType = readString(block.mimeType) ?? readString(block.mediaType) ?? "image/png";
    if (!data) continue;
    const fileUrl = data.startsWith("data:") ? data : `data:${mimeType};base64,${data}`;
    if (fileUrl.length > MAX_TOOL_RESULT_IMAGE_BYTES) continue;
    images.push({ fileUrl, content: readString(block.alt) ?? "Tool result image" });
  }
  return images;
}

/**
 * A one-line summary of what the call does.
 *
 * Built from the arguments rather than from the result, so a card is
 * meaningful the moment it appears and does not change when the call settles.
 */
function toolTitle(toolName: string, input: JsonObject): string {
  switch (toolName) {
    case "bash":
    case "powershell": {
      const command = readString(input.command);
      return command ? firstLine(command) : toolName;
    }
    case "read":
    case "write":
      return readString(input.path) || toolName;
    case "edit": {
      const path = readString(input.path);
      const edits = Array.isArray(input.edits) ? input.edits.length : 0;
      if (!path) return toolName;
      return edits > 1 ? `${path} (${edits} edits)` : path;
    }
    case "grep": {
      const pattern = readString(input.pattern);
      const path = readString(input.path);
      if (!pattern) return toolName;
      return path ? `${pattern} in ${path}` : pattern;
    }
    case "find": {
      const pattern = readString(input.pattern);
      const path = readString(input.path);
      if (!pattern) return toolName;
      return path ? `${pattern} in ${path}` : pattern;
    }
    case "ls":
      return readString(input.path) || ".";
    default: {
      // A custom tool from an extension. Prefer whichever conventional field it
      // happens to carry, and never invent one: a title guessed out of an
      // unknown payload is worse than the tool's own name.
      for (const key of ["title", "description", "name", "path", "command", "query"]) {
        const value = readString(input[key]);
        if (value) return firstLine(value);
      }
      return toolName;
    }
  }
}

/**
 * The diff a file-mutating call produced.
 *
 * `edit` reports one directly. `write` reports none, because it replaced the
 * file wholesale — its content is shown as the "after" side so the card is
 * still reviewable, with no "before" invented for it.
 */
function readDiff(
  toolName: string,
  input: JsonObject,
  details: JsonObject | undefined,
): BridgeToolDiff | undefined {
  if (toolName === "edit") {
    const diff = readString(details?.diff) || readString(details?.patch);
    if (!diff) return undefined;
    return {
      ...(readString(input.path) ? { filePath: readString(input.path) } : {}),
      diff: boundText(diff, MAX_TOOL_DIFF_BYTES),
    };
  }
  if (toolName === "write") {
    const content = readString(input.content);
    if (!content) return undefined;
    return {
      ...(readString(input.path) ? { filePath: readString(input.path) } : {}),
      after: boundText(content, MAX_TOOL_DIFF_BYTES),
    };
  }
  return undefined;
}

/**
 * Flatten a Pi tool result's content blocks into display text.
 *
 * Image blocks are named rather than inlined: a base64 screenshot would spend
 * a large share of the transcript budget on one card, and the renderer has no
 * way to show it inside a tool result anyway.
 */
export function toolResultText(result: unknown): string {
  if (nonBlank(result)) return result;
  if (!isObject(result)) return "";
  const content = result.content;
  if (nonBlank(content)) return content;
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const block of content) {
    if (nonBlank(block)) {
      chunks.push(block);
      continue;
    }
    if (!isObject(block)) continue;
    // An image block contributes nothing to the *text* projection: it is
    // emitted as its own `image` part instead, where it can actually be seen.
    // The literal "[image]" this replaces told the user an image existed and
    // then withheld it.
    if (nonBlank(block.text)) chunks.push(block.text);
  }
  return chunks.join("\n");
}

function toolResultDetails(result: unknown): JsonObject | undefined {
  if (!isObject(result)) return undefined;
  return isObject(result.details) ? result.details : undefined;
}

/**
 * Read a todo list out of tool arguments.
 *
 * Pi ships no todo tool of its own — this is for the extension ecosystem,
 * where a todo list is the one custom-tool payload the shared renderer already
 * has a control for. Exported because persistence rebuilds the session list
 * from the newest card that carried one.
 */
export function readTodos(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return [];
  const todos: TodoItem[] = [];
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const content = readString(entry.content) || readString(entry.text) || readString(entry.title);
    if (!content) continue;
    todos.push({ content, status: readTodoStatus(entry.status) });
  }
  return todos;
}

function readTodoStatus(value: unknown): TodoStatus {
  return TODO_STATUSES.includes(value as TodoStatus) ? (value as TodoStatus) : "pending";
}

/**
 * Keep the arguments the card shows inside a byte budget.
 *
 * A single `write` call carries the whole new file in `content`, so an
 * unbounded copy would put the file in the transcript twice — once here and
 * once in the diff. Oversized values are replaced by a note rather than
 * truncated in place, because a half-serialized JSON value renders as garbage.
 */
function boundArguments(input: JsonObject): JsonObject | undefined {
  const entries = Object.entries(input);
  if (entries.length === 0) return undefined;
  const bounded: JsonObject = {};
  let budget = MAX_TOOL_ARGUMENT_BYTES;
  for (const [key, value] of entries) {
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(value) ?? "null");
    } catch {
      // A value with a cycle or a BigInt in it. Not renderable, and not worth
      // failing a live turn over.
      bounded[key] = "[unserializable]";
      continue;
    }
    if (size > budget) {
      bounded[key] = `[${size} bytes omitted]`;
      continue;
    }
    budget -= size;
    bounded[key] = value;
  }
  return bounded;
}

function readString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function firstLine(value: string): string {
  const line = value.split("\n", 1)[0] ?? "";
  return line.trim() || value.trim();
}
