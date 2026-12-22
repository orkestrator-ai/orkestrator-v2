/**
 * Rendering one Cursor SDK tool call as a provider-neutral tool card.
 *
 * This is where the SDK's typed tool vocabulary stops being Cursor-shaped.
 * Everything downstream — the renderer's diff view, its todo list, its
 * sub-agent cards — reads the same fields it reads for Claude, Codex and
 * OpenCode, so the look and feel of a Cursor turn is a property of this file
 * rather than of the frontend.
 *
 * Every branch is defensive about shape. The SDK is a fast-moving dependency
 * and a tool variant added upstream must degrade to a plain card, not throw on
 * the event loop that is streaming a live turn.
 */
import { redactRemoteShellPart } from "@orkestrator/protocol/remote-shell-redaction";
import { isAbsolute, resolve } from "node:path";
import type { ToolCall } from "@cursor/sdk";
import type { RuntimeHealthRecorder } from "@orkestrator/protocol/runtime-health";
import {
  MAX_TODO_ITEMS,
  MAX_TODO_TEXT_BYTES,
  MAX_TOOL_ARGUMENT_BYTES,
  MAX_TOOL_DIFF_BYTES,
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TOOL_TITLE_BYTES,
  workingDirectory,
} from "./config.js";
import { CURSOR_CUSTOM_USER_TOOLS_SERVER, hostedToolOwner } from "./mcp.js";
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
  /**
   * An image this call left on disk: a generated image, or the screenshot a
   * computer-use call took after its actions.
   *
   * The path only. Reading the file here would put a data URL in every
   * transcript snapshot; the renderer fetches it once, on demand.
   */
  toolImage?: { filePath: string; caption: string; imageSource: "generated" | "viewed" };
  /**
   * A non-image file this call left on disk: a saved screen recording.
   *
   * The absolute path only. The transcript shows it as an ordinary file row,
   * and the renderer opens it through the environment's own media rules
   * (workspace containment, container `/workspace`, read and playback bounds),
   * so a recording it cannot reach says why rather than failing silently.
   */
  toolFile?: { filePath: string };
  toolName: string;
  toolTitle?: string;
  toolArgs?: JsonObject;
  toolOutput?: string;
  toolError?: string;
  toolDiff?: BridgeToolDiff;
  /**
   * How long the call ran, as the SDK itself reported it in the result.
   * Absent when the result carries no duration, and never set from the
   * arguments alone, so a running call cannot acquire one.
   */
  toolDurationMs?: number;
  /** Present only for `task`, which launches a sub-agent. */
  subagent?: {
    description?: string;
    prompt?: string;
    subagentType?: string;
    agentId?: string;
    isBackground?: boolean;
    durationMs?: number;
    /** The model the launch asked for. The SDK reports no effort for a child. */
    modelId?: string;
  };
  /** Present only for `updateTodos`, whose list is session-wide. */
  todos?: TodoItem[];
}

/** The result half of every SDK tool call, before we know which tool it is. */
type ToolResult =
  { status: "success"; value?: unknown } | { status: "error"; error?: unknown } | undefined;

/**
 * Which tool kinds this renderer has a dedicated card for.
 *
 * A `Record` over the SDK's own `ToolCall` union rather than a list, so a
 * `@cursor/sdk` release that adds a tool **fails this typecheck** instead of
 * quietly collapsing to a generic card that nobody notices is generic. `false`
 * means the generic card is the deliberate answer for that tool.
 *
 * Cursor also emits tool names that are not in the typed union at all —
 * `webSearch`, `askQuestion`, `await`, `readTodos`, `applyAgentDiff` have all
 * been seen on the wire. Those reach the generic card too, and are counted as
 * drift, because an untyped name is exactly the case this table cannot see.
 */
const RENDERED_TOOL_KINDS: Record<ToolCall["type"], boolean> = {
  shell: true,
  read: true,
  edit: true,
  write: true,
  delete: true,
  glob: true,
  grep: true,
  ls: true,
  readLints: true,
  semSearch: true,
  mcp: true,
  createPlan: true,
  updateTodos: true,
  task: true,
  generateImage: true,
  // SDK 1.0.37.
  computerUse: true,
  recordScreen: true,
};

export function renderToolCall(call: unknown, health?: RuntimeHealthRecorder): RenderedToolCall {
  const record = isObject(call) ? call : {};
  const toolName = nonBlank(record.type) ? record.type : "tool";
  const args = isObject(record.args) ? record.args : {};
  const result = readResult(record.result);
  const rendered: RenderedToolCall = { toolName };

  switch (toolName) {
    case "shell":
      renderShell(rendered, args, result);
      break;
    case "read":
      renderRead(rendered, args, result);
      break;
    case "edit":
      renderEdit(rendered, args, result);
      break;
    case "write":
      renderWrite(rendered, args, result);
      break;
    case "delete":
      renderDelete(rendered, args, result);
      break;
    case "glob":
      renderGlob(rendered, args, result);
      break;
    case "grep":
      renderGrep(rendered, args, result);
      break;
    case "ls":
      renderLs(rendered, args, result);
      break;
    case "readLints":
      renderReadLints(rendered, args, result);
      break;
    case "semSearch":
      renderSemSearch(rendered, args, result);
      break;
    case "mcp":
      renderMcp(rendered, args, result);
      break;
    case "createPlan":
      renderCreatePlan(rendered, args, result);
      break;
    case "updateTodos":
      renderUpdateTodos(rendered, args, result);
      break;
    case "task":
      renderTask(rendered, args, result);
      break;
    case "generateImage":
      renderGenerateImage(rendered, args, result);
      break;
    case "computerUse":
      renderComputerUse(rendered, args, result);
      break;
    case "recordScreen":
      renderRecordScreen(rendered, args, result);
      break;
    default:
      renderGeneric(rendered, args, result);
      // A name the table holds as `false` is a documented generic render; a
      // name it does not hold at all is either an SDK addition or one of the
      // untyped names Cursor emits. Both are counted, distinguishably.
      health?.recordUnknown(
        toolName in RENDERED_TOOL_KINDS ? `generic-tool:${toolName}` : `tool:${toolName}`,
      );
      break;
  }

  // The error branch is uniform across every tool, so applying it once here
  // means a new SDK tool variant still reports its failure correctly through
  // the generic path above.
  if (result?.status === "error" && !rendered.toolError) {
    rendered.toolError = boundText(errorMessage(result.error), MAX_TOOL_OUTPUT_BYTES);
  }
  return redactRemoteShellPart(rendered);
}

function renderShell(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const command = readString(args.command) ?? "";
  rendered.toolTitle = command || "shell";
  rendered.toolArgs = compact({
    command,
    workingDirectory: readString(args.workingDirectory),
    timeout: readNumber(args.timeout),
  });
  const value = successValue(result);
  if (!value) return;
  const stdout = readRawText(value.stdout) ?? "";
  const stderr = readRawText(value.stderr) ?? "";
  const exitCode = readNumber(value.exitCode);
  // Interleaving is lost by the time the SDK reports a completed call, so
  // label the streams rather than concatenating them into something that
  // reads like one transcript.
  const sections = [stdout, stderr && `[stderr]\n${stderr}`].filter(Boolean).join("\n");
  rendered.toolOutput = boundText(sections, MAX_TOOL_OUTPUT_BYTES);
  rendered.toolDurationMs = readDuration(value.executionTime);
  if (exitCode !== undefined && exitCode !== 0) {
    rendered.toolError = `Command exited with status ${exitCode}`;
  }
}

function renderRead(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const path = readString(args.path);
  rendered.toolTitle = path ?? "read";
  rendered.toolArgs = compact({ path });
  const value = successValue(result);
  if (!value) return;
  rendered.toolOutput = boundText(readRawText(value.content) ?? "", MAX_TOOL_OUTPUT_BYTES);
}

function renderEdit(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const path = readString(args.path);
  rendered.toolTitle = path ?? "edit";
  rendered.toolArgs = compact({ path });
  const value = successValue(result);
  if (!value) return;
  const diff = readRawText(value.diffString);
  rendered.toolDiff = compactDiff({
    filePath: path,
    additions: readNumber(value.linesAdded),
    deletions: readNumber(value.linesRemoved),
    diff: diff ? boundText(diff, MAX_TOOL_DIFF_BYTES) : undefined,
  });
}

function renderWrite(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const path = readString(args.path);
  rendered.toolTitle = path ?? "write";
  rendered.toolArgs = compact({ path });
  const value = successValue(result);
  if (!value) return;
  const after = readRawText(value.fileContentAfterWrite) ?? readRawText(args.fileText);
  rendered.toolDiff = compactDiff({
    filePath: path,
    additions: readNumber(value.linesCreated),
    // A write replaces the file wholesale, so the post-image is the diff the
    // renderer can show. `before` is deliberately absent rather than empty:
    // an empty string would render as "the file was blank", which is a claim
    // the SDK never made.
    after: after ? boundText(after, MAX_TOOL_DIFF_BYTES) : undefined,
  });
}

function renderDelete(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const path = readString(args.path);
  rendered.toolTitle = path ?? "delete";
  rendered.toolArgs = compact({ path });
  const value = successValue(result);
  if (value) rendered.toolOutput = `Deleted ${path ?? "file"}`;
}

function renderGlob(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const pattern = readString(args.globPattern);
  rendered.toolTitle = pattern ?? "glob";
  rendered.toolArgs = compact({
    globPattern: pattern,
    targetDirectory: readString(args.targetDirectory),
  });
  const value = successValue(result);
  if (!value) return;
  const files = Array.isArray(value.files) ? value.files.filter(nonBlank) : [];
  const total = readNumber(value.totalFiles) ?? files.length;
  const truncated = value.clientTruncated === true || value.ripgrepTruncated === true;
  rendered.toolOutput = boundText(
    [files.join("\n"), truncated ? `\n[${total} matches, list truncated]` : ""]
      .filter(Boolean)
      .join(""),
    MAX_TOOL_OUTPUT_BYTES,
  );
}

function renderGrep(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const pattern = readString(args.pattern);
  rendered.toolTitle = pattern ?? "grep";
  rendered.toolArgs = compact({
    pattern,
    path: readString(args.path),
    glob: readString(args.glob),
    outputMode: readString(args.outputMode),
    caseInsensitive: readBoolean(args.caseInsensitive),
    type: readString(args.type),
  });
  const value = successValue(result);
  if (!value) return;
  // The grep payload is a nested per-file union whose exact shape varies by
  // output mode. Serialize it rather than pretending to know every variant;
  // the renderer shows it as preformatted output either way.
  rendered.toolOutput = boundText(stringify(value), MAX_TOOL_OUTPUT_BYTES);
}

function renderLs(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const path = readString(args.path);
  rendered.toolTitle = path ?? "ls";
  rendered.toolArgs = compact({ path, ignore: readStringArray(args.ignore) });
  const value = successValue(result);
  if (!value) return;
  rendered.toolOutput = boundText(
    flattenDirectoryTree(value.directoryTreeRoot).join("\n"),
    MAX_TOOL_OUTPUT_BYTES,
  );
}

function renderReadLints(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const paths = readStringArray(args.paths) ?? [];
  rendered.toolTitle = paths.length === 1 ? paths[0] : `${paths.length} files`;
  rendered.toolArgs = compact({ paths });
  const value = successValue(result);
  if (!value) return;
  const total = readNumber(value.totalDiagnostics) ?? 0;
  rendered.toolOutput = boundText(
    total === 0 ? "No diagnostics" : stringify(value.fileDiagnostics),
    MAX_TOOL_OUTPUT_BYTES,
  );
}

function renderSemSearch(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const query = readString(args.query);
  rendered.toolTitle = query ?? "search";
  rendered.toolArgs = compact({
    query,
    targetDirectories: readStringArray(args.targetDirectories),
  });
  const value = successValue(result);
  if (!value) return;
  rendered.toolOutput = boundText(readRawText(value.results) ?? "", MAX_TOOL_OUTPUT_BYTES);
}

function renderMcp(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const provider = readString(args.providerIdentifier);
  const named = readString(args.toolName);
  // Hosted calls arrive under the SDK's carrier server; publish the owner.
  const hosted =
    provider === CURSOR_CUSTOM_USER_TOOLS_SERVER && named ? hostedToolOwner(named) : undefined;
  const publishedProvider = hosted?.server ?? provider;
  const tool = hosted?.tool ?? named;
  // Name the card after the MCP tool rather than "mcp": a session with several
  // servers attached is otherwise a column of identical cards. The qualified
  // `mcp__<server>__<tool>` form is also how `publicCursorMcpServers` learns
  // which servers a run reached, so a call whose `providerIdentifier` the SDK
  // left out — it is optional — must not borrow that shape. A placeholder
  // segment there published an MCP server literally named "server".
  rendered.toolName = tool
    ? publishedProvider
      ? `mcp__${publishedProvider}__${tool}`
      : `mcp:${tool}`
    : "mcp";
  rendered.toolTitle = tool ? `${publishedProvider ? `${publishedProvider}: ` : ""}${tool}` : "mcp";
  rendered.toolArgs = isObject(args.args) ? boundArgs(args.args) : undefined;
  const value = successValue(result);
  if (!value) return;
  const content = Array.isArray(value.content) ? value.content : [];
  const text = content
    .map((entry) => (isObject(entry) ? (mcpContentText(entry) ?? stringify(entry)) : String(entry)))
    .join("\n");
  if (value.isError === true) rendered.toolError = boundText(text, MAX_TOOL_OUTPUT_BYTES);
  else rendered.toolOutput = boundText(text, MAX_TOOL_OUTPUT_BYTES);
}

/**
 * The text of one MCP result item. The SDK wraps it (`{ text: { text } }`,
 * see `McpToolResultContentItemSchema`); a bare `{ text }` is accepted too.
 * Reading only the bare form showed every MCP result as a JSON wrapper with
 * escaped quotes instead of the text the tool returned. An image item is
 * named, never inlined: its base64 would fill the card's whole budget.
 */
function mcpContentText(entry: JsonObject): string | undefined {
  if (isObject(entry.text)) return readRawText(entry.text.text);
  if (isObject(entry.image)) return "[image]";
  return readRawText(entry.text);
}

function renderCreatePlan(rendered: RenderedToolCall, args: JsonObject, _result: ToolResult): void {
  const plan = readRawText(args.plan) ?? "";
  const boundedPlan = boundText(plan, MAX_TOOL_OUTPUT_BYTES);
  const name = boundTextOrUndefined(readString(args.name), MAX_TOOL_TITLE_BYTES);
  rendered.toolTitle = boundText(
    name ?? firstMarkdownHeading(boundedPlan) ?? "Plan",
    MAX_TOOL_TITLE_BYTES,
  );
  // The generic tool card JSON.stringifies `toolArgs`, so the markdown body
  // lives only in `toolOutput`. A short name is the one argument worth
  // keeping for the collapsed row.
  const retainedArgs = compact({ name });
  rendered.toolArgs = retainedArgs ? boundArgs(retainedArgs) : undefined;
  rendered.toolOutput = boundedPlan;
}

/** First ATX heading, used as the card title when the tool omitted `name`. */
function firstMarkdownHeading(plan: string): string | undefined {
  const match = /^#{1,6}\s+(.+)$/m.exec(plan);
  const heading = match?.[1]?.trim();
  return heading ? heading : undefined;
}

function renderUpdateTodos(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  // Prefer the result list: it is the post-merge state the agent actually
  // holds, whereas the arguments are only the requested change.
  const value = successValue(result);
  const source = Array.isArray(value?.todos) ? value.todos : args.todos;
  const { todos, omitted } = readBoundedTodos(source);
  rendered.toolTitle = "Todos";
  rendered.todos = todos;
  rendered.toolArgs = boundArgs({
    todos: todos as unknown as JsonObject[],
    // The same field `boundArgs` uses, so a shortened list says so.
    ...(omitted > 0 ? { truncated: `${omitted} more todo items omitted` } : {}),
  });
}

function renderTask(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const description = readString(args.description);
  const subagentType = isObject(args.subagentType)
    ? (readString(args.subagentType.name) ?? readString(args.subagentType.kind))
    : readString(args.subagentType);
  rendered.toolName = "task";
  rendered.toolTitle = description ?? subagentType ?? "Task";
  rendered.toolArgs = compact({
    description,
    prompt: boundTextOrUndefined(readRawText(args.prompt), MAX_TOOL_ARGUMENT_BYTES),
    subagent_type: subagentType,
    model: readString(args.model),
  });
  const value = successValue(result);
  const isBackground = value?.isBackground === true;
  rendered.subagent = {
    description,
    prompt: readRawText(args.prompt),
    subagentType,
    agentId: readString(value?.agentId) ?? readString(args.agentId),
    isBackground,
    durationMs: readNumber(value?.durationMs),
    modelId: boundTextOrUndefined(readString(args.model), MAX_TOOL_TITLE_BYTES),
  };
  // A background launch returns as soon as the child starts, so its duration
  // is the launch, not the work; on a card whose child is still running it
  // would read as the child's runtime.
  if (!isBackground) rendered.toolDurationMs = readDuration(value?.durationMs);
  if (value) {
    const suffix = readRawText(value.resultSuffix);
    if (suffix) rendered.toolOutput = boundText(suffix, MAX_TOOL_OUTPUT_BYTES);
  }
}

function renderGenerateImage(
  rendered: RenderedToolCall,
  args: JsonObject,
  result: ToolResult,
): void {
  rendered.toolTitle = readString(args.description) ?? "Generate image";
  rendered.toolArgs = compact({
    description: readString(args.description),
    filePath: readString(args.filePath),
  });
  const value = successValue(result);
  // `imageData` is a base64 payload. Report where it landed and never inline
  // it: one generated image would otherwise consume the transcript budget.
  const filePath = value ? readString(value.filePath) : undefined;
  if (value) rendered.toolOutput = filePath ?? "Image generated";
  // The path is what makes the image showable at all: the renderer reads it
  // lazily through the same container-aware fetch every file row uses.
  if (filePath) {
    rendered.toolImage = {
      filePath,
      caption: readString(args.description) ?? "Generated image",
      imageSource: "generated",
    };
  }
}

/** Distinct action kinds a computer-use title names before eliding the rest. */
const COMPUTER_USE_TITLE_KINDS = 3;

/**
 * A batch of mouse, keyboard and screenshot actions on the user's desktop.
 *
 * The batch is one call, so the card summarizes it: the model's own
 * description when it gave one, otherwise a count and the kinds of action it
 * contained. A failure reports what ran just as a success does — the SDK's
 * error carries the same log, duration and screenshot — and the uniform error
 * branch in `renderToolCall` supplies its message.
 */
function renderComputerUse(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  const description = boundTextOrUndefined(readString(args.description), MAX_TOOL_TITLE_BYTES);
  const actions = Array.isArray(args.actions) ? args.actions : [];
  rendered.toolTitle = boundText(description ?? computerUseSummary(actions), MAX_TOOL_TITLE_BYTES);
  rendered.toolArgs = compact({
    description,
    actions: actions.length > 0 ? actions : undefined,
  });
  const value = successValue(result) ?? errorValue(result);
  if (!value) return;
  rendered.toolDurationMs = readDuration(value.durationMs);
  const log = readRawText(value.log);
  if (log) rendered.toolOutput = boundText(log, MAX_TOOL_OUTPUT_BYTES);
  else if (result?.status === "success") rendered.toolOutput = computerUseOutcome(value);
  const screenshotPath = readString(value.screenshotPath);
  if (screenshotPath) {
    rendered.toolImage = {
      filePath: screenshotPath,
      caption: description ?? "Screenshot after computer use",
      imageSource: "viewed",
    };
  }
}

/** "Computer use · 5 actions (click, type, key…)" for an undescribed batch. */
function computerUseSummary(actions: readonly unknown[]): string {
  if (actions.length === 0) return "Computer use";
  const kinds: string[] = [];
  let elided = false;
  for (const action of actions) {
    const kind = isObject(action) ? readString(action.type) : undefined;
    if (!kind || kinds.includes(kind)) continue;
    if (kinds.length >= COMPUTER_USE_TITLE_KINDS) {
      elided = true;
      break;
    }
    kinds.push(kind);
  }
  const count = `${actions.length} ${actions.length === 1 ? "action" : "actions"}`;
  const named = kinds.length > 0 ? ` (${kinds.join(", ")}${elided ? "…" : ""})` : "";
  return `Computer use · ${count}${named}`;
}

/** The output line for a successful batch that returned no log. */
function computerUseOutcome(value: JsonObject): string {
  const count = readNumber(value.actionCount);
  const cursor = isObject(value.cursorPosition) ? value.cursorPosition : undefined;
  const x = readNumber(cursor?.x);
  const y = readNumber(cursor?.y);
  return [
    count === undefined
      ? "Actions completed"
      : `${count} ${count === 1 ? "action" : "actions"} completed`,
    x !== undefined && y !== undefined ? `cursor at (${x}, ${y})` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Longest recording path offered as an openable file. Linux's `PATH_MAX`; a
 * longer value is not a path any environment could read, and the bridge does
 * not keep an unbounded SDK string on a row.
 */
const MAX_SAVED_FILE_PATH_BYTES = 4_096;

const RECORD_SCREEN_TITLES: Record<string, string> = {
  START_RECORDING: "Start screen recording",
  SAVE_RECORDING: "Save screen recording",
  DISCARD_RECORDING: "Discard screen recording",
};

/**
 * One step of a screen recording: start, save or discard.
 *
 * Only a save that reported a path offers the video. The card says what
 * became of the recording in every other case — discarded, saved without a
 * path, or saved under a path too long to open — so the absence of a file
 * row is never left to be guessed at. Whether the saved file can actually be
 * read is the environment's decision, made when the user opens it; the
 * renderer reports a refusal (outside the workspace, deleted, too large) in
 * its own words. `recordingDurationMs` is the length of the video, not how
 * long the call ran, so it is reported in the output and never as the card's
 * duration.
 */
function renderRecordScreen(
  rendered: RenderedToolCall,
  args: JsonObject,
  result: ToolResult,
): void {
  const mode = readString(args.mode);
  rendered.toolTitle =
    mode && Object.hasOwn(RECORD_SCREEN_TITLES, mode)
      ? RECORD_SCREEN_TITLES[mode]
      : "Screen recording";
  rendered.toolArgs = compact({
    mode: boundTextOrUndefined(mode, MAX_TOOL_TITLE_BYTES),
  });
  const value = successValue(result);
  if (!value) return;
  const lines: string[] = [];
  if (value.wasPriorRecordingCancelled === true) {
    lines.push("A recording that was already running was cancelled first.");
  }
  if (mode === "START_RECORDING") {
    lines.push("Recording started.");
  } else if (mode === "DISCARD_RECORDING") {
    lines.push("Recording discarded. No video was kept.");
  } else {
    const reported = typeof value.path === "string" && value.path.trim() ? value.path : undefined;
    const length = readDuration(value.recordingDurationMs);
    const lengthNote = length === undefined ? "" : ` (${formatRecordingLength(length)})`;
    if (!reported) {
      lines.push(
        mode === "SAVE_RECORDING"
          ? `Recording saved${lengthNote}, but no file path was reported, so it cannot be opened here.`
          : stringify(value),
      );
    } else if (Buffer.byteLength(reported) > MAX_SAVED_FILE_PATH_BYTES) {
      lines.push(`Recording saved${lengthNote}, but its reported path is too long to open.`);
    } else {
      const filePath = isAbsolute(reported) ? reported : resolve(workingDirectory, reported);
      lines.push(`Recording saved${lengthNote} to ${filePath}`);
      rendered.toolFile = { filePath };
    }
  }
  rendered.toolOutput = boundText(lines.filter(Boolean).join("\n"), MAX_TOOL_OUTPUT_BYTES);
}

/** "12.3 s" under a minute, "4 min 05 s" above it. */
function formatRecordingLength(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes} min ${String(seconds).padStart(2, "0")} s`;
}

function renderGeneric(rendered: RenderedToolCall, args: JsonObject, result: ToolResult): void {
  rendered.toolArgs = boundArgs(args);
  const value = successValue(result);
  if (value) rendered.toolOutput = boundText(stringify(value), MAX_TOOL_OUTPUT_BYTES);
}

function readResult(value: unknown): ToolResult {
  if (!isObject(value)) return undefined;
  if (value.status === "success") return { status: "success", value: value.value };
  if (value.status === "error") return { status: "error", error: value.error };
  return undefined;
}

function successValue(result: ToolResult): JsonObject | undefined {
  if (result?.status !== "success") return undefined;
  return isObject(result.value) ? result.value : undefined;
}

/** A structured error payload, for tools whose failure still reports what ran. */
function errorValue(result: ToolResult): JsonObject | undefined {
  if (result?.status !== "error") return undefined;
  return isObject(result.error) ? result.error : undefined;
}

function errorMessage(error: unknown): string {
  if (nonBlank(error)) return error;
  if (isObject(error)) {
    // `generateImage` spells its failure `error`; everything else uses
    // `message`. Read both rather than losing the text on one tool.
    return readString(error.message) ?? readString(error.error) ?? stringify(error);
  }
  return "The tool call failed";
}

/**
 * Normalize the SDK's todo statuses to the vocabulary the shared renderer
 * parses. `inProgress` is the one that would otherwise be dropped: the
 * renderer normalizes separators and case, so it reads that as "inprogress"
 * and rejects the item rather than showing it as running.
 */
export function readTodos(value: unknown): TodoItem[] {
  return readBoundedTodos(value).todos;
}

/**
 * The list is a nested array the SDK sizes, stored on the card and as the
 * session's todo state, so it is capped by count and by item text; `omitted`
 * counts the valid items past the cap.
 */
function readBoundedTodos(value: unknown): { todos: TodoItem[]; omitted: number } {
  if (!Array.isArray(value)) return { todos: [], omitted: 0 };
  const todos: TodoItem[] = [];
  let omitted = 0;
  for (const entry of value) {
    if (!isObject(entry)) continue;
    const content = readString(entry.content);
    const status = normalizeTodoStatus(entry.status);
    if (!content || !status) continue;
    if (todos.length >= MAX_TODO_ITEMS) {
      omitted += 1;
      continue;
    }
    todos.push({ content: boundText(content, MAX_TODO_TEXT_BYTES), status });
  }
  return { todos, omitted };
}

function normalizeTodoStatus(value: unknown): TodoStatus | undefined {
  if (!nonBlank(value)) return undefined;
  const normalized = value
    .trim()
    .replace(/([a-z])([A-Z])/g, "$1_$2")
    .replace(/[-\s]+/g, "_")
    .toLowerCase();
  return TODO_STATUSES.includes(normalized as TodoStatus) ? (normalized as TodoStatus) : undefined;
}

function flattenDirectoryTree(root: unknown, depth = 0, out: string[] = []): string[] {
  if (!isObject(root) || depth > 32 || out.length >= 4_096) return out;
  const name = readString(root.name) ?? readString(root.path);
  if (name) out.push(`${"  ".repeat(depth)}${name}`);
  const children = root.children ?? root.entries;
  if (Array.isArray(children)) {
    for (const child of children) flattenDirectoryTree(child, depth + 1, out);
  }
  return out;
}

/** For labels and identifiers, where surrounding whitespace is never meaningful. */
function readString(value: unknown): string | undefined {
  return nonBlank(value) ? value.trim() : undefined;
}

/**
 * For payloads the user reads verbatim.
 *
 * Command output, file contents and search results carry meaningful leading
 * and trailing whitespace — trimming them silently rewrites what the tool
 * actually produced.
 */
function readRawText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * A provider-reported duration in milliseconds.
 *
 * Zero is not a measurement: the SDK fills an unmeasured shell call's
 * `executionTime` with `0`, and a card claiming "0 ms" would be a made-up
 * number rather than an absent one.
 */
function readDuration(value: unknown): number | undefined {
  const ms = readNumber(value);
  return ms !== undefined && ms > 0 ? Math.round(ms) : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value.filter(nonBlank);
  return entries.length > 0 ? entries : undefined;
}

function boundTextOrUndefined(value: string | undefined, limit: number): string | undefined {
  return value === undefined ? undefined : boundText(value, limit);
}

/**
 * Drop undefined fields so a tool card never renders an empty argument row.
 *
 * Bounded like any other argument object: the fields picked here (a shell
 * command, a path list) come straight from the SDK and are not capped by it.
 */
function compact(record: Record<string, unknown>): JsonObject | undefined {
  const entries = Object.entries(record).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? boundArgs(Object.fromEntries(entries)) : undefined;
}

function compactDiff(diff: BridgeToolDiff): BridgeToolDiff | undefined {
  const entries = Object.entries(diff).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as BridgeToolDiff) : undefined;
}

/**
 * Bound an arbitrary argument object by re-parsing its serialized form.
 *
 * Trimming individual fields would need to know which ones matter; capping the
 * whole object keeps the memory bound without that judgement, and an
 * over-budget payload degrades to a single readable note instead of a
 * half-serialized object the renderer cannot parse.
 */
function boundArgs(args: JsonObject): JsonObject | undefined {
  const serialized = stringify(args);
  if (!serialized) return undefined;
  if (Buffer.byteLength(serialized) <= MAX_TOOL_ARGUMENT_BYTES) return args;
  return { truncated: `Arguments omitted (${Buffer.byteLength(serialized)} bytes)` };
}

function stringify(value: unknown): string {
  try {
    return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
  } catch {
    // A cyclic or unserializable payload is a rendering problem, never a
    // reason to fail the turn that produced it.
    return "";
  }
}
