import {
  redactRemoteShellCaller,
  redactRemoteShellPart,
} from "@orkestrator/protocol/remote-shell-redaction";
import {
  moderationNoticeText,
  type NativeAgentModeration,
} from "@orkestrator/protocol/native-agent";
import { parseSpawnResult } from "./subagent-spawn.js";
import { codexModeration } from "./messages/moderation.js";
import { isShellCallRecord, ShellCells } from "./shell-cells.js";

type ToolState = "success" | "failure" | "pending";

export interface TranscriptActionPart {
  type: "text" | "tool-invocation";
  content: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolState?: ToolState;
  toolTitle?: string;
  toolOutput?: string;
  toolError?: string;
  /** The provider hid or blocked this reply; `content` is the notice. */
  moderation?: NativeAgentModeration;
}

export interface TranscriptSubagentPart {
  type: "subagent";
  content: string;
  subagentId?: string;
  subagentName?: string;
  subagentRole?: string;
  subagentPrompt?: string;
  subagentActions: TranscriptActionPart[];
  subagentActionCount: number;
  subagentModelId?: string;
  subagentReasoningEffort?: string;
  toolState: ToolState;
  /** When the child's current run began, from its own rollout clock. */
  createdAt?: string;
  /** How long that run took, once the rollout records its end. */
  toolDurationMs?: number;
}

export interface TranscriptRecord {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

export interface SubAgentActivityRecord {
  callId: string;
  agentThreadId: string;
  agentPath?: string;
}

interface MergeablePart {
  type: string;
}

interface SpawnedSubagent {
  callId: string;
  failed?: true;
  agentId?: string;
  nickname?: string;
  role?: string;
  prompt?: string;
}

type SubagentOutcome = ToolState;

const COLLABORATION_MESSAGE_TOOLS = new Set(["followup_task", "send_message", "spawn_agent"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object";
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

// Multi-agent v2 rollouts persist inter-agent prompts as Fernet envelopes.
// Detect the binary layout instead of treating every long base64url-like task
// as encrypted: version + timestamp + IV + block ciphertext + HMAC.
function isOpaqueMessageEnvelope(text: string): boolean {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(text)) {
    return false;
  }

  const unpadded = text.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) {
    return false;
  }
  const suppliedPadding = text.slice(unpadded.length);
  const canonicalPadding = "=".repeat((4 - (unpadded.length % 4)) % 4);
  if (suppliedPadding && suppliedPadding !== canonicalPadding) {
    return false;
  }

  // The alphabet and padding checks above guarantee a canonical base64url
  // string, so Buffer.from cannot hit a recoverable decode-error branch here.
  const decoded = Buffer.from(unpadded, "base64url");
  return (
    decoded.toString("base64url") === unpadded &&
    decoded[0] === 0x80 &&
    decoded.length >= 73 &&
    (decoded.length - 57) % 16 === 0
  );
}

function asDisplayablePrompt(value: unknown): string | undefined {
  const text = asString(value);
  if (!text) {
    return undefined;
  }

  return isOpaqueMessageEnvelope(text.trim()) ? undefined : text;
}

function parseJson<T>(value: unknown): T | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }

  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

/**
 * Longest command preview retained. The preview travels in `toolArgs` next to
 * the full `input`, so an uncapped command would roughly double every SSE frame
 * carrying an exec call. The authoritative source stays in `input`.
 */
const MAX_EXEC_COMMAND_PREVIEW_CHARS = 200;

/** Distinct commands tracked before the preview degrades to a bare count. */
const MAX_EXEC_COMMANDS_TRACKED = 20;

/**
 * Hard bound on the scan. `itemToParts` runs on the bridge's read loop, and
 * AGENTS.md is explicit that stalling it stalls every thread's SSE.
 */
const MAX_EXEC_SCAN_CHARS = 262_144;

/**
 * Longest literal body decoded. Comfortably above the preview cap so a long
 * command still yields a full-length preview, while a megabyte of file content
 * handed to some other tool is skipped over rather than decoded.
 */
const MAX_DECODED_LITERAL_CHARS = 2048;

const SIMPLE_ESCAPES = new Map([
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["0", "\0"],
]);

function decodeJavascriptStringBody(body: string): string {
  return body.replace(
    // The trailing `[\s\S]` branch must stay last: it is the catch-all that
    // makes unrecognized escapes collapse to the escaped character, the way
    // JavaScript itself treats `\a`.
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r\n|[\n\r\u2028\u2029])|([\s\S]))/g,
    (
      _match,
      codePoint: string | undefined,
      unicode: string | undefined,
      hex: string | undefined,
      lineContinuation: string | undefined,
      simple: string | undefined,
    ) => {
      if (codePoint) {
        const value = Number.parseInt(codePoint, 16);
        return Number.isSafeInteger(value) && value <= 0x10ffff
          ? String.fromCodePoint(value)
          : _match;
      }
      if (unicode) return String.fromCharCode(Number.parseInt(unicode, 16));
      if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
      // A backslash before a line terminator continues the line; it contributes
      // nothing to the string value.
      if (lineContinuation) return "";
      return simple === undefined ? _match : (SIMPLE_ESCAPES.get(simple) ?? simple);
    },
  );
}

/**
 * Cuts a literal body to the decodable bound without splitting an escape: a
 * trailing run of backslashes is dropped whole so the decoder never sees a
 * dangling `\` and mistakes the closing character for an escaped one.
 */
function truncateLiteralBody(body: string): string {
  if (body.length <= MAX_DECODED_LITERAL_CHARS) return body;
  const head = body.slice(0, MAX_DECODED_LITERAL_CHARS);
  return head.replace(/\\+$/, (run) => (run.length % 2 === 0 ? run : run.slice(0, -1)));
}

/**
 * Reads one JavaScript string literal starting at `start`.
 *
 * `end` is always the position just past the literal, so callers can skip a
 * literal even when its contents are not worth decoding. `value` is omitted
 * when the literal is not a usable static string: a template carrying a `${…}`
 * substitution whose runtime value we cannot know, or a literal still open when
 * the scan window ran out.
 *
 * `null` means the literal is malformed — a raw newline inside a quoted string,
 * which JavaScript forbids — so the opening quote was not really a literal at
 * all and the caller should resume scanning just past it.
 */
function readJavascriptStringLiteral(
  source: string,
  start: number,
  limit: number,
): { value?: string; end: number } | null {
  const quote = source[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;

  let escaped = false;
  for (let index = start + 1; index < limit; index += 1) {
    const character = source[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    // JavaScript forbids a raw newline inside a quoted literal, so an
    // unterminated quote must not swallow the rest of the snippet and present
    // unrelated prose as the command that ran.
    if (quote !== "`" && (character === "\n" || character === "\r")) return null;
    if (character !== quote) continue;

    const end = index + 1;
    const body = source.slice(start + 1, index);
    if (quote === "`" && body.includes("${")) return { end };
    if (body.length <= MAX_DECODED_LITERAL_CHARS && quote === '"') {
      try {
        const value = JSON.parse(source.slice(start, end));
        if (typeof value === "string") return { value, end };
      } catch {
        // JavaScript permits a few escapes JSON does not; use the bounded
        // decoder below rather than evaluating transcript content.
      }
    }
    // Decode only a prefix. A long command still yields a full-length preview
    // once capped, while a megabyte of file content bound for another tool
    // costs a fixed slice instead of a full decode.
    return { value: decodeJavascriptStringBody(truncateLiteralBody(body)), end };
  }
  // Still open when the scan window ran out. Report the window as the end so
  // the caller stops rather than resuming *inside* the literal, where a `cmd:`
  // belonging to some other tool's string argument would look like code.
  return { end: limit };
}

function isIdentifierPart(character: string | undefined): boolean {
  return character !== undefined && /[\w$]/.test(character);
}

function capCommandPreview(command: string): string {
  return command.length > MAX_EXEC_COMMAND_PREVIEW_CHARS
    ? `${command.slice(0, MAX_EXEC_COMMAND_PREVIEW_CHARS - 1)}…`
    : command;
}

/** Advances past whitespace and comments, returning the next code position. */
function skipTrivia(source: string, from: number, limit: number): number {
  let index = from;
  while (index < limit) {
    const character = source[index]!;
    if (character === "/" && source[index + 1] === "/") {
      const newline = source.indexOf("\n", index + 2);
      index = newline === -1 || newline >= limit ? limit : newline + 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end === -1 || end + 2 > limit ? limit : end + 2;
      continue;
    }
    if (!/\s/.test(character)) return index;
    index += 1;
  }
  return limit;
}

interface ExecCommandScan {
  commands: string[];
  /** Set when more distinct commands existed than the scan retains. */
  truncated: boolean;
}

/**
 * Single forward pass over the snippet that records `cmd:` property values
 * found in *code* position.
 *
 * Skipping string literals and comments wholesale is the point: a `cmd:` that
 * lives inside another tool's string argument — say the body of a file being
 * written — never ran, and promoting it would label the row with a command the
 * user's machine never executed.
 *
 * Regex literals are not tracked, since telling `/re/` from division needs a
 * full JavaScript lexer. A `cmd:"…"` inside a regex would still be picked up;
 * that is a knowingly accepted gap, far narrower than the string and comment
 * cases this scan does close.
 */
function scanExecCommands(source: string): ExecCommandScan {
  const limit = Math.min(source.length, MAX_EXEC_SCAN_CHARS);
  const seen = new Set<string>();
  const commands: string[] = [];
  let truncated = false;
  let index = 0;

  const record = (raw: string | undefined): void => {
    const command = raw?.trim();
    if (!command || seen.has(command)) return;
    if (commands.length >= MAX_EXEC_COMMANDS_TRACKED) {
      truncated = true;
      return;
    }
    seen.add(command);
    commands.push(capCommandPreview(command));
  };

  const readValueAfterKey = (afterKey: number): number => {
    const colon = skipTrivia(source, afterKey, limit);
    if (source[colon] !== ":") return afterKey;
    const valueStart = skipTrivia(source, colon + 1, limit);
    const literal = readJavascriptStringLiteral(source, valueStart, limit);
    if (!literal) return colon + 1;
    record(literal.value);
    return literal.end;
  };

  while (index < limit) {
    index = skipTrivia(source, index, limit);
    if (index >= limit) break;
    const character = source[index]!;

    if (character === '"' || character === "'" || character === "`") {
      const literal = readJavascriptStringLiteral(source, index, limit);
      if (!literal) {
        index += 1;
        continue;
      }
      // A quoted `cmd` is still a property key: `{"cmd": "ls"}`.
      index = literal.value === "cmd" ? readValueAfterKey(literal.end) : literal.end;
      continue;
    }

    if (
      source.startsWith("cmd", index) &&
      !isIdentifierPart(source[index - 1]) &&
      !isIdentifierPart(source[index + 3])
    ) {
      index = readValueAfterKey(index + 3);
      continue;
    }

    index += 1;
  }

  return { commands, truncated };
}

/**
 * Pulls a useful shell-command preview out of the raw JavaScript accepted by
 * Codex's custom `exec` tool. This deliberately recognizes only static string
 * literals in `cmd` object properties and never evaluates rollout content.
 *
 * Snippets that run several commands report a count rather than promoting one:
 * the scan sees source order, not execution order, and a command inside an
 * untaken `if`/`catch` branch is indistinguishable from one that ran.
 */
export function extractExecCommandPreview(input: string): string | undefined {
  const { commands, truncated } = scanExecCommands(input);
  if (commands.length === 0) return undefined;
  if (commands.length === 1 && !truncated) return commands[0];
  return `${commands.length}${truncated ? "+" : ""} commands`;
}

export function normalizeTranscriptToolArgs(
  toolName: string,
  rawArgs: unknown,
): Record<string, unknown> | undefined {
  const parsed =
    typeof rawArgs === "string" ? parseJson<Record<string, unknown>>(rawArgs) : rawArgs;

  if (!isRecord(parsed)) {
    if (typeof rawArgs !== "string" || rawArgs.trim().length === 0) {
      return undefined;
    }
    const command = toolName === "exec" ? extractExecCommandPreview(rawArgs) : undefined;
    return {
      input: rawArgs,
      ...(command ? { command } : {}),
    };
  }

  let normalized = parsed;

  // Multi-agent v2 marks message-bearing collaboration parameters as
  // encrypted. Rollouts retain the Fernet envelope rather than plaintext, so
  // never expose that opaque implementation detail as thousands of characters
  // of tool input. The readable final_answer event is added as a text action by
  // foldChildTranscriptRecord below.
  if (
    COLLABORATION_MESSAGE_TOOLS.has(toolName) &&
    typeof parsed.message === "string" &&
    isOpaqueMessageEnvelope(parsed.message.trim())
  ) {
    normalized = { ...parsed };
    delete normalized.message;
  }

  if (toolName === "exec_command" && typeof normalized.cmd === "string") {
    return {
      ...normalized,
      command: normalized.cmd,
    };
  }

  if (toolName === "exec") {
    // Only `input` carries exec source. Falling back to the serialized args
    // would scan the whole JSON and promote an unrelated nested `cmd` key —
    // say `{"meta":{"cmd":"…"}}` — into the command label.
    const command =
      typeof normalized.input === "string"
        ? extractExecCommandPreview(normalized.input)
        : // app-server types `arguments` as JsonValue, so a pre-parsed object with
          // a plain `cmd` reaches here without ever having been a source snippet.
          typeof normalized.cmd === "string"
          ? capCommandPreview(normalized.cmd.trim()) || undefined
          : undefined;
    if (command) return { ...normalized, command };
  }

  return normalized;
}

function appendTextAction(actions: TranscriptActionPart[], value: unknown): void {
  const content = asString(value);
  if (!content) return;
  if (actions.some((action) => action.type === "text" && action.content === content)) {
    return;
  }
  actions.push({ type: "text", content });
}

function messageContentText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;

  const text = value
    .filter(isRecord)
    .filter((part) => part.type === "output_text")
    .map((part) => asString(part.text))
    .filter((part): part is string => part !== undefined)
    .join("\n");
  return text.length > 0 ? text : undefined;
}

/**
 * Cap for a single sub-agent action's serialized output. Mirrors the parent
 * items' `DEFAULT_MAX_COMMAND_OUTPUT_CHARS`: these parts are re-derived on
 * every transcript probe and retained in the thread's messages, so an
 * unbounded tool result here multiplies across renders and sub-agents.
 */
export const MAX_SUBAGENT_ACTION_OUTPUT_CHARS = 256 * 1024;
export const SUBAGENT_OUTPUT_TRUNCATION_NOTICE = "\n… output truncated";

export function capActionOutput(text: string): string {
  if (text.length <= MAX_SUBAGENT_ACTION_OUTPUT_CHARS) return text;
  return text.slice(0, MAX_SUBAGENT_ACTION_OUTPUT_CHARS) + SUBAGENT_OUTPUT_TRUNCATION_NOTICE;
}

export function stringifyTranscriptToolOutput(value: unknown): string | undefined {
  if (typeof value === "string") {
    return capActionOutput(value);
  }

  if (value === undefined) {
    return undefined;
  }

  try {
    return capActionOutput(JSON.stringify(value, null, 2));
  } catch {
    return capActionOutput(String(value));
  }
}

function transcriptToolOutputText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .filter(isRecord)
    .filter((item) => item.type === "input_text")
    .map((item) => (typeof item.text === "string" ? item.text : ""))
    .join("\n");
}

/**
 * A custom-tool call's `status: "completed"` means the model finished emitting
 * the call, not that the tool operation succeeded. `apply_patch` reports its
 * execution failure only in the paired output, so correct that one known shape
 * without guessing outcomes for arbitrary tools.
 */
export function resolveTranscriptToolOutputState(
  toolName: string | undefined,
  output: unknown,
  claimedState: ToolState | null,
): ToolState | null {
  if (claimedState === "failure") return "failure";
  if (toolName?.trim().toLowerCase() !== "apply_patch") return claimedState;

  const text = transcriptToolOutputText(output) || (typeof output === "string" ? output : "");
  if (
    /^apply_patch verification failed\b/im.test(text) ||
    /^failed to find (?:expected )?(?:lines|context)\b/im.test(text) ||
    /^invalid (?:patch|context)(?:\b| \d)/im.test(text) ||
    /^patch (?:application )?(?:failed|did not apply)\b/im.test(text) ||
    /^(?:unable|failed) to apply (?:the )?patch\b/im.test(text) ||
    /^error applying (?:the )?patch\b/im.test(text) ||
    /^failed to read file to (?:update|delete)\b/im.test(text) ||
    /^failed to (?:write|delete|move) file\b/im.test(text) ||
    /^failed to create parent directories for\b/im.test(text) ||
    /^invalid (?:add|delete|update) file line\b/im.test(text) ||
    /^invalid (?:eof )?context line\b/im.test(text) ||
    /^(?:missing end of file|duplicate path|move target already exists)\b/im.test(text)
  ) {
    return "failure";
  }
  return claimedState;
}

function createActionPart(
  toolName: string,
  rawArgs: unknown,
  state: ToolState,
): TranscriptActionPart {
  const toolArgs = normalizeTranscriptToolArgs(toolName, rawArgs);

  return redactRemoteShellPart<TranscriptActionPart>({
    type: "tool-invocation",
    content: toolName,
    toolName,
    toolArgs,
    toolState: state,
    toolTitle: toolName,
  });
}

/**
 * Folds a `*_call_output` rollout record into the tool part it belongs to.
 *
 * `state` is the outcome the *call* record claimed, or `null` when the rollout
 * carries no outcome at all. `null` deliberately clears `toolState` rather than
 * defaulting to success: a `function_call_output` is written whether the command
 * succeeded or failed, so treating its mere presence as success paints a green
 * badge on failed commands. Measured across this repo's full Codex history —
 * 92,495 `function_call` records — `status` was absent from every one, and no
 * exit code or error marker appears in the output text either. "Unknown" is the
 * only honest state, and the UI renders a missing `toolState` as no badge.
 *
 * Generic over the part shape so the parent rollout parser
 * (`history/rollout.ts`) and this sub-agent parser share one implementation and
 * cannot drift into disagreeing about what a persisted tool result means.
 */
export function applyTranscriptToolOutput<
  Part extends {
    toolState?: ToolState;
    toolOutput?: string;
    toolError?: string;
  },
>(part: Part, output: unknown, state: ToolState | null = null): Part {
  const serializedOutput = stringifyTranscriptToolOutput(output);
  const nextState = state === null ? undefined : state;

  return redactRemoteShellPart({
    ...part,
    toolState: nextState,
    toolOutput: nextState === "failure" ? undefined : serializedOutput,
    toolError: nextState === "failure" ? (serializedOutput ?? "Tool failed") : undefined,
  });
}

function isExplicitSubagentFailureEvent(eventType: string | undefined): boolean {
  if (!eventType) {
    return false;
  }

  return (
    eventType === "task_failed" ||
    eventType === "task_error" ||
    eventType === "task_aborted" ||
    eventType === "task_cancelled" ||
    // An interrupted child writes `turn_aborted`, *not* `task_aborted`, and that
    // record is the only terminal marker its rollout ever gets. Omitting it left
    // the row pending forever, because the parent-side snapshot cannot be relied
    // on to name an interrupted child either (see `applyCodexCollabStateToSubagentParts`).
    // A follow-up on the same thread still reopens the row through `markPending`.
    eventType === "turn_aborted"
  );
}

function resolveSubagentOutcome(
  childOutcome: SubagentOutcome,
  parentOutcome?: SubagentOutcome,
  childReopenedAfterTerminal = false,
): SubagentOutcome {
  // A parent wait/list snapshot can describe an earlier task on a reusable
  // child thread. Once the child transcript has moved from a terminal event
  // back to active work, that newer lifecycle evidence must win until the
  // follow-up reaches its own terminal event.
  if (childReopenedAfterTerminal) {
    if (childOutcome !== "pending") return childOutcome;
    if (parentOutcome === "success") return "pending";
  }

  if (parentOutcome === "success" || childOutcome === "success") {
    return "success";
  }

  if (parentOutcome === "failure" || childOutcome === "failure") {
    return "failure";
  }

  return "pending";
}

/** Shown in a child card whose rollout could not be read in full. */
export const INCOMPLETE_CHILD_TRANSCRIPT_NOTICE =
  "Part of this agent's transcript could not be read, so its activity may be incomplete.";

export type TranscriptReadStatus = "complete" | "degraded" | "unavailable";

/**
 * Everything a child card derives from the child's **own** rollout.
 *
 * Nothing here depends on the parent's spawn call, so it can be folded once per
 * child rollout generation and extended record-by-record as the child appends,
 * rather than re-walking the child's whole history on every render. The spawn
 * call's nickname/role/prompt are layered on afterwards by `partFromChildSummary`.
 */
export interface ChildTranscriptSummary {
  actions: readonly TranscriptActionPart[];
  actionCount: number;
  /** The last `agent_nickname` any `session_meta` record named. */
  nickname?: string;
  /** The last `agent_role` any `session_meta` record named. */
  role?: string;
  /** Model and reasoning effort of the child's latest `turn_context`. */
  model?: string;
  reasoningEffort?: string;
  state: ToolState;
  reopenedAfterTerminal: boolean;
  /**
   * Rollout timestamps bounding the child's current run: its first record, or
   * the record that reopened it after a terminal outcome. `endedAt` is the
   * record that settled that run, absent while it is still going.
   */
  startedAt?: string;
  endedAt?: string;
  /**
   * Whether the whole rollout was read. `degraded` means some records were
   * unreadable (overlong or corrupt); `unavailable` means the file could not be
   * read at all. Neither is the same as a child that has done nothing yet.
   */
  readStatus: TranscriptReadStatus;
}

/** Mutable accumulator behind `ChildTranscriptSummary`. Never handed out. */
export interface ChildTranscriptFoldState {
  actions: TranscriptActionPart[];
  actionIndexByCallId: Map<string, number>;
  actionCount: number;
  nickname?: string;
  role?: string;
  model?: string;
  reasoningEffort?: string;
  state: ToolState;
  sawTerminalState: boolean;
  reopenedAfterTerminal: boolean;
  startedAt?: string;
  endedAt?: string;
  /** Rough retained size, for the transcript cache's byte accounting. */
  approxChars: number;
  /**
   * Replies the child's rollout recorded as hidden or blocked, by their text.
   * Kept for the whole fold: the same reply is recorded more than once (an
   * `agent_message` event and a `response_item`), and every copy must become
   * the notice. Bounded by {@link MAX_CHILD_MODERATED_REPLIES}.
   */
  moderatedReplies: Map<string, NativeAgentModeration>;
  /** Code-mode cells still running, by the index of their action. */
  shellCells: ShellCells<number>;
}

/** Moderated replies one child fold remembers; later ones still replace a part already shown. */
const MAX_CHILD_MODERATED_REPLIES = 64;

export function createChildTranscriptFoldState(): ChildTranscriptFoldState {
  return {
    actions: [],
    actionIndexByCallId: new Map(),
    actionCount: 0,
    state: "pending",
    sawTerminalState: false,
    reopenedAfterTerminal: false,
    approxChars: 0,
    moderatedReplies: new Map(),
    shellCells: new ShellCells(),
  };
}

function approximateChars(value: unknown): number {
  return typeof value === "string" ? value.length : 256;
}

function pushChildAction(fold: ChildTranscriptFoldState, action: TranscriptActionPart): void {
  fold.actions.push(action);
  if (action.type === "tool-invocation") fold.actionCount += 1;
  fold.approxChars += action.content.length + approximateChars(action.toolOutput ?? "");
}

/**
 * Applies one child rollout record. Order-sensitive: records must be folded in
 * file order, exactly once each.
 */
export function foldChildTranscriptRecord(
  fold: ChildTranscriptFoldState,
  record: TranscriptRecord,
): void {
  const markPending = (): void => {
    if (fold.sawTerminalState) fold.reopenedAfterTerminal = true;
    // A reused child starts a new run. An unstamped reopen clears the old
    // start so a later timestamped record can initialize the new clock.
    if (fold.state !== "pending") fold.startedAt = record.timestamp;
    fold.endedAt = undefined;
    fold.state = "pending";
  };
  const markTerminal = (terminalState: "success" | "failure"): void => {
    fold.state = terminalState;
    fold.sawTerminalState = true;
    if (record.timestamp) fold.endedAt = record.timestamp;
  };
  fold.startedAt ??= record.timestamp;

  const payload = record.payload;
  if (!payload) {
    return;
  }

  // A Codex child thread is reusable. Its rollout therefore contains all of
  // its turns, including an earlier final_answer followed by a later
  // follow-up. Starting a new turn must reopen the row; otherwise the old
  // terminal marker remains sticky while new actions stream underneath it.
  if (record.type === "turn_context") {
    // What the child's turn actually ran on, in every Codex version — the
    // only source for a rollout written before app-server reported it.
    fold.model = asString(payload.model) ?? fold.model;
    fold.reasoningEffort = asString(payload.effort) ?? fold.reasoningEffort;
  }
  if (
    record.type === "turn_context" ||
    (record.type === "event_msg" &&
      (payload.type === "task_started" || payload.type === "user_message"))
  ) {
    if (payload.type === "task_started") fold.shellCells.turnEnded();
    markPending();
    return;
  }

  if (record.type === "session_meta") {
    fold.nickname = asString(payload.agent_nickname) ?? fold.nickname;
    fold.role = asString(payload.agent_role) ?? fold.role;
    return;
  }

  if (record.type === "event_msg" && payload.type === "task_complete") {
    markTerminal("success");
    return;
  }

  if (record.type === "event_msg") {
    const eventType = asString(payload.type);
    if (isExplicitSubagentFailureEvent(eventType)) {
      // `turn_aborted` is the weakest of these events: it names the cancelled
      // turn, not the agent, and an interrupt aimed at a child that already
      // finished is a no-op. Every real turn writes `turn_context`,
      // `task_started` or `user_message` first, all of which reopen the row,
      // so an abort with nothing between it and a terminal success describes
      // no turn this child ever ran and must not repaint that outcome. Mirrors
      // `preserveTerminalState` in `applyCodexCollabStateToSubagentParts`. The
      // `task_*` events name the agent's own task and stay unconditional.
      if (eventType !== "turn_aborted" || fold.state !== "success") {
        markTerminal("failure");
      }
      return;
    }
  }

  if (record.type === "event_msg" && payload.type === "item_completed") {
    noteChildModeratedReply(fold, payload.item);
    const id = isRecord(payload.item) ? asString(payload.item.id) : undefined;
    // A direct call shares its id with its own action, which hides itself.
    if (isShellCallRecord(payload.item) && !(id && fold.actionIndexByCallId.has(id)))
      for (const index of fold.shellCells.called())
        fold.actions[index] = redactRemoteShellCaller(fold.actions[index]!);
    return;
  }

  if (record.type === "event_msg" && payload.type === "agent_message") {
    noteChildModeratedReply(fold, {
      type: "AgentMessage",
      text: payload.message,
      moderation: payload.moderation,
    });
    const phase = asString(payload.phase);
    // A partial answer (codex 0.162) is visible answer text from a child that
    // is still working, so it shows like commentary and never settles the row.
    if (phase === "commentary" || phase === "partial_answer") {
      markPending();
      const content = asString(payload.message);
      if (content) pushChildAction(fold, childTextAction(fold, content));
    } else if (phase === "final_answer") {
      appendChildTextAction(fold, payload.message);
    }
    if (phase === "final_answer") {
      markTerminal("success");
    }
    return;
  }

  if (record.type !== "response_item") {
    return;
  }

  const payloadType = asString(payload.type);
  if (payloadType === "function_call" || payloadType === "custom_tool_call") {
    markPending();
    const toolName = asString(payload.name) ?? "tool";
    const callId = asString(payload.call_id);
    const input = payloadType === "custom_tool_call" ? payload.input : payload.arguments;
    const status = asString(payload.status);
    const initialState: ToolState =
      status === "failed" ? "failure" : status === "completed" ? "success" : "pending";
    const part = createActionPart(toolName, input, initialState);
    fold.approxChars += approximateChars(input);

    if (
      payloadType === "custom_tool_call" &&
      (initialState === "success" || initialState === "failure")
    ) {
      const output = payload.output;
      pushChildAction(
        fold,
        applyTranscriptToolOutput(
          part,
          output,
          resolveTranscriptToolOutputState(toolName, output, initialState),
        ),
      );
    } else {
      pushChildAction(fold, part);
    }

    if (callId) {
      fold.actionIndexByCallId.set(callId, fold.actions.length - 1);
      if (payloadType === "custom_tool_call" && toolName === "exec")
        fold.shellCells.opened(callId, fold.actions.length - 1);
    }
    return;
  }

  if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output") {
    const callId = asString(payload.call_id);
    if (!callId) {
      return;
    }

    const actionIndex = fold.actionIndexByCallId.get(callId);
    if (actionIndex === undefined) {
      return;
    }

    const existing = fold.actions[actionIndex] as TranscriptActionPart;
    // Replaced, never mutated: summaries already handed out share these objects.
    const folded = applyTranscriptToolOutput(
      existing,
      payload.output,
      payloadType === "custom_tool_call_output"
        ? resolveTranscriptToolOutputState(
            existing.toolName,
            payload.output,
            existing.toolState ?? null,
          )
        : null,
    );
    const outputText =
      typeof payload.output === "string"
        ? payload.output
        : transcriptToolOutputText(payload.output);
    const updated = fold.shellCells.waited(existing.toolName, existing.toolArgs, outputText)
      ? redactRemoteShellCaller(folded)
      : folded;
    fold.shellCells.answered(callId, outputText);
    fold.actions[actionIndex] = updated;
    fold.approxChars += approximateChars(updated.toolOutput ?? updated.toolError ?? "");
    return;
  }

  if (payloadType === "message" && asString(payload.phase) === "final_answer") {
    appendChildTextAction(fold, messageContentText(payload.content));
    markTerminal("success");
  }
}

/** A child's reply as an action: its notice when the rollout recorded it moderated. */
function childTextAction(fold: ChildTranscriptFoldState, content: string): TranscriptActionPart {
  const moderation = fold.moderatedReplies.get(content.trim());
  return moderation
    ? { type: "text", content: moderationNoticeText(moderation), moderation }
    : { type: "text", content };
}

/**
 * A child's `AgentMessage` turn item (or `agent_message` event) carrying a
 * hide or block (Codex 0.173.0): remembered by its text, and any action
 * already holding that text becomes the notice. See
 * `history/rollout-moderation.ts` for the parent rollout's equivalent.
 */
function noteChildModeratedReply(fold: ChildTranscriptFoldState, item: unknown): void {
  if (!isRecord(item) || item.type !== "AgentMessage") return;
  const moderation = codexModeration(item.moderation);
  if (!moderation) return;
  const text =
    typeof item.text === "string"
      ? item.text
      : Array.isArray(item.content)
        ? item.content
            .map((entry) => (isRecord(entry) && typeof entry.text === "string" ? entry.text : ""))
            .join("")
        : undefined;
  if (!text) return;
  const trimmed = text.trim();
  if (fold.moderatedReplies.size < MAX_CHILD_MODERATED_REPLIES) {
    fold.moderatedReplies.set(trimmed, moderation);
  }
  fold.actions.forEach((action, index) => {
    if (action.type === "text" && !action.moderation && action.content.trim() === trimmed) {
      fold.actions[index] = { type: "text", content: moderationNoticeText(moderation), moderation };
    }
  });
}

function appendChildTextAction(fold: ChildTranscriptFoldState, value: unknown): void {
  const before = fold.actions.length;
  const content = asString(value);
  const moderation = content === undefined ? undefined : fold.moderatedReplies.get(content.trim());
  appendTextAction(fold.actions, moderation ? moderationNoticeText(moderation) : value);
  if (moderation && fold.actions.length > before) {
    fold.actions[fold.actions.length - 1] = {
      ...fold.actions[fold.actions.length - 1]!,
      moderation,
    };
  }
  if (fold.actions.length > before) {
    fold.approxChars += fold.actions[fold.actions.length - 1]!.content.length;
  }
}

/** A point-in-time copy of the fold; later folding cannot change it. */
export function childTranscriptSummary(
  fold: ChildTranscriptFoldState,
  readStatus: TranscriptReadStatus = "complete",
): ChildTranscriptSummary {
  return {
    actions: [...fold.actions],
    actionCount: fold.actionCount,
    nickname: fold.nickname,
    role: fold.role,
    ...(fold.model ? { model: fold.model } : {}),
    ...(fold.reasoningEffort ? { reasoningEffort: fold.reasoningEffort } : {}),
    state: fold.state,
    reopenedAfterTerminal: fold.reopenedAfterTerminal,
    ...(fold.startedAt ? { startedAt: fold.startedAt } : {}),
    ...(fold.endedAt ? { endedAt: fold.endedAt } : {}),
    readStatus,
  };
}

/** Estimated retained heap of a fold, in bytes (UTF-16 strings plus objects). */
export function estimateChildTranscriptFoldBytes(fold: ChildTranscriptFoldState): number {
  return fold.approxChars * 2 + fold.actions.length * 256 + fold.actionIndexByCallId.size * 96;
}

export function summarizeChildTranscriptRecords(
  records: Iterable<TranscriptRecord>,
  readStatus: TranscriptReadStatus = "complete",
): ChildTranscriptSummary {
  const fold = createChildTranscriptFoldState();
  for (const record of records) foldChildTranscriptRecord(fold, record);
  return childTranscriptSummary(fold, readStatus);
}

export const EMPTY_CHILD_TRANSCRIPT_SUMMARY: ChildTranscriptSummary = Object.freeze({
  actions: Object.freeze([]) as readonly TranscriptActionPart[],
  actionCount: 0,
  state: "pending" as const,
  reopenedAfterTerminal: false,
  readStatus: "complete" as const,
});

function partFromChildSummary(
  summary: ChildTranscriptSummary,
  base: SpawnedSubagent,
): TranscriptSubagentPart & { reopenedAfterTerminal: boolean } {
  const name = summary.nickname ?? base.nickname;
  const role = summary.role ?? base.role;
  const displayName = name ?? role ?? base.agentId ?? "subagent";
  // A fresh array per part: collaboration reconciliation replaces entries.
  const actions: TranscriptActionPart[] = [...summary.actions];
  if (summary.readStatus !== "complete") {
    actions.push({ type: "text", content: INCOMPLETE_CHILD_TRANSCRIPT_NOTICE });
  }

  return {
    type: "subagent",
    content: displayName,
    subagentId: base.agentId,
    subagentName: name,
    subagentRole: role,
    subagentPrompt: base.prompt,
    subagentActions: actions,
    subagentActionCount: summary.actionCount,
    ...(summary.model ? { subagentModelId: summary.model } : {}),
    ...(summary.reasoningEffort ? { subagentReasoningEffort: summary.reasoningEffort } : {}),
    toolState: summary.state,
    ...childRunClock(summary),
    reopenedAfterTerminal: summary.reopenedAfterTerminal,
  };
}

/**
 * The card's clock: the run's start, and its length once settled. A stamp that
 * is unreadable or runs backwards is left out rather than shown as zero.
 */
function childRunClock(
  summary: ChildTranscriptSummary,
): Pick<TranscriptSubagentPart, "createdAt" | "toolDurationMs"> {
  const startedAtMs = summary.startedAt ? Date.parse(summary.startedAt) : Number.NaN;
  if (!Number.isFinite(startedAtMs)) return {};
  const endedAtMs = summary.endedAt ? Date.parse(summary.endedAt) : Number.NaN;
  const settled = summary.state !== "pending" && endedAtMs >= startedAtMs;
  return {
    createdAt: summary.startedAt,
    ...(settled ? { toolDurationMs: endedAtMs - startedAtMs } : {}),
  };
}

/**
 * Build the best available row from a native child thread alone.
 *
 * Current app-server collaboration can spawn through a custom tool wrapper,
 * so the parent rollout has no direct `spawn_agent` function-call record. The
 * native item still supplies the child thread id; its session metadata supplies
 * the nickname while the collab item supplies the prompt during reconciliation.
 */
export function deriveSubagentPartFromChildRecords(
  agentId: string,
  records: Iterable<TranscriptRecord>,
): TranscriptSubagentPart {
  return deriveSubagentPartFromChildSummary(agentId, summarizeChildTranscriptRecords(records));
}

/** `deriveSubagentPartFromChildRecords` over an already-folded child rollout. */
export function deriveSubagentPartFromChildSummary(
  agentId: string,
  summary: ChildTranscriptSummary,
): TranscriptSubagentPart {
  const { reopenedAfterTerminal: _reopenedAfterTerminal, ...part } = partFromChildSummary(summary, {
    callId: `native:${agentId}`,
    agentId,
  });
  // The child's session metadata may not be reachable yet, in which case the
  // parse has no nickname or role and `content` falls through to the thread id.
  // A raw UUID is not a title: leave the generic label so collab reconciliation
  // — which learns the task name from `agent_path` — still owns the display name.
  if (!part.subagentName && !part.subagentRole) {
    return { ...part, content: "subagent" };
  }
  return part;
}

/** One rollout line as a record, or `null` when the line is not valid JSON. */
export function parseTranscriptRecordLine(line: string): TranscriptRecord | null {
  try {
    const parsed = JSON.parse(line) as {
      timestamp?: unknown;
      type?: unknown;
      payload?: unknown;
    };

    return {
      timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : undefined,
      type: typeof parsed.type === "string" ? parsed.type : undefined,
      payload: isRecord(parsed.payload) ? parsed.payload : undefined,
    };
  } catch {
    return null;
  }
}

export function parseTranscriptRecords(lines: string[]): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];

  for (const line of lines) {
    const record = parseTranscriptRecordLine(line);
    if (record) records.push(record);
  }

  return records;
}

/**
 * Multi-agent v2 spawn outputs no longer expose the child thread ID; it is
 * published through sub_agent_activity event records whose event_id matches
 * the originating collaboration tool call_id.
 */
export function parseSubAgentActivityRecords(
  records: Iterable<TranscriptRecord>,
): SubAgentActivityRecord[] {
  const activities: SubAgentActivityRecord[] = [];

  for (const record of records) {
    const payload = record.payload;
    if (!payload || record.type !== "event_msg" || payload.type !== "sub_agent_activity") {
      continue;
    }

    const callId = asString(payload.event_id);
    const agentThreadId = asString(payload.agent_thread_id);
    if (!callId || !agentThreadId) {
      continue;
    }

    activities.push({
      callId,
      agentThreadId,
      agentPath: asString(payload.agent_path),
    });
  }

  return activities;
}

function outcomeFromAgentStatus(status: unknown): SubagentOutcome | undefined {
  if (typeof status === "string") {
    if (status === "completed" || status === "shutdown") {
      return "success";
    }
    if (status === "errored" || status === "interrupted" || status === "not_found") {
      return "failure";
    }
    return undefined;
  }

  if (!isRecord(status)) {
    return undefined;
  }

  if (typeof status.completed === "string") {
    return "success";
  }

  if (
    typeof status.failed === "string" ||
    typeof status.error === "string" ||
    typeof status.errored === "string" ||
    status.cancelled === true ||
    status.aborted === true
  ) {
    return "failure";
  }

  return undefined;
}

function isActiveAgentStatus(status: unknown): boolean {
  return status === "pending_init" || status === "pendingInit" || status === "running";
}

function parseCollabOutcomeByAgentId(
  parentRecords: readonly TranscriptRecord[],
  agentIdByPath: ReadonlyMap<string, string>,
): Map<string, SubagentOutcome> {
  const outcomeByAgentId = new Map<string, SubagentOutcome>();
  const waitAgentCallIds = new Set<string>();
  const listAgentsCallIds = new Set<string>();

  const recordOutcome = (agentKey: string, status: unknown): void => {
    const agentId = agentIdByPath.get(agentKey) ?? agentKey;
    const outcome = outcomeFromAgentStatus(status);
    if (outcome) {
      outcomeByAgentId.set(agentId, outcome);
      return;
    }
    // A later active observation supersedes an earlier terminal snapshot for
    // the same reusable child. Unknown future shapes leave the last known
    // outcome intact instead of being guessed.
    if (isActiveAgentStatus(status)) outcomeByAgentId.delete(agentId);
  };

  for (const record of parentRecords) {
    const payload = record.payload;
    if (!payload || record.type !== "response_item") {
      continue;
    }

    const payloadType = asString(payload.type);
    if (payloadType === "function_call") {
      const callId = asString(payload.call_id);
      if (!callId) {
        continue;
      }
      const name = asString(payload.name);
      if (name === "wait_agent") {
        waitAgentCallIds.add(callId);
      } else if (name === "list_agents") {
        listAgentsCallIds.add(callId);
      }
      continue;
    }

    if (payloadType !== "function_call_output" || typeof payload.output !== "string") {
      continue;
    }

    const callId = asString(payload.call_id);
    if (!callId) {
      continue;
    }

    if (waitAgentCallIds.has(callId)) {
      const output = parseJson<Record<string, unknown>>(payload.output);
      if (!isRecord(output?.status)) {
        continue;
      }

      for (const [agentKey, status] of Object.entries(output.status)) {
        recordOutcome(agentKey, status);
      }
      continue;
    }

    // Multi-agent v2 wait_agent outputs carry no per-agent status; the
    // authoritative terminal states appear in list_agents outputs keyed by
    // agent path.
    if (listAgentsCallIds.has(callId)) {
      const output = parseJson<Record<string, unknown>>(payload.output);
      if (!Array.isArray(output?.agents)) {
        continue;
      }

      for (const agent of output.agents) {
        if (!isRecord(agent)) {
          continue;
        }
        const agentName = asString(agent.agent_name);
        if (!agentName) {
          continue;
        }
        recordOutcome(agentName, agent.agent_status);
      }
    }
  }

  return outcomeByAgentId;
}

export function deriveSubagentPartsFromTranscriptRecords(
  parentRecords: readonly TranscriptRecord[],
  childRecordsByAgentId: ReadonlyMap<string, Iterable<TranscriptRecord>>,
  resolvedAgentIdBySpawnCallId: ReadonlyMap<string, string> = new Map(),
): TranscriptSubagentPart[] {
  const childSummaries = new Map<string, ChildTranscriptSummary>();
  for (const [agentId, records] of childRecordsByAgentId) {
    childSummaries.set(agentId, summarizeChildTranscriptRecords(records));
  }
  return deriveSubagentPartsFromChildSummaries(
    parentRecords,
    childSummaries,
    resolvedAgentIdBySpawnCallId,
  );
}

/**
 * `deriveSubagentPartsFromTranscriptRecords` over already-folded child rollouts.
 *
 * The parent side needs only its collaboration records (spawn/wait/list calls,
 * their outputs, `sub_agent_activity` events and the first `session_meta`);
 * `createCollaborationRecordFilter` selects exactly those.
 */
export function deriveSubagentPartsFromChildSummaries(
  parentRecords: readonly TranscriptRecord[],
  childSummaryByAgentId: ReadonlyMap<string, ChildTranscriptSummary>,
  resolvedAgentIdBySpawnCallId: ReadonlyMap<string, string> = new Map(),
): TranscriptSubagentPart[] {
  const spawnedSubagents: SpawnedSubagent[] = [];
  const spawnedSubagentByCallId = new Map<string, SpawnedSubagent>();

  const activityAgentIdByCallId = new Map<string, string>();
  const agentIdByPath = new Map<string, string>();
  for (const activity of parseSubAgentActivityRecords(parentRecords)) {
    if (!activityAgentIdByCallId.has(activity.callId)) {
      activityAgentIdByCallId.set(activity.callId, activity.agentThreadId);
    }
    if (activity.agentPath && !agentIdByPath.has(activity.agentPath)) {
      agentIdByPath.set(activity.agentPath, activity.agentThreadId);
    }
  }

  const collabOutcomeByAgentId = parseCollabOutcomeByAgentId(parentRecords, agentIdByPath);

  for (const record of parentRecords) {
    const payload = record.payload;
    if (!payload || record.type !== "response_item") {
      continue;
    }

    const payloadType = asString(payload.type);
    if (payloadType === "function_call" && asString(payload.name) === "spawn_agent") {
      const callId = asString(payload.call_id);
      if (!callId) {
        continue;
      }

      const args = parseJson<Record<string, unknown>>(payload.arguments);
      const spawned: SpawnedSubagent = {
        callId,
        agentId: resolvedAgentIdBySpawnCallId.get(callId) ?? activityAgentIdByCallId.get(callId),
        role: asString(args?.agent_type) ?? asString(args?.task_name),
        prompt: asDisplayablePrompt(args?.message),
      };
      spawnedSubagents.push(spawned);
      spawnedSubagentByCallId.set(callId, spawned);
      continue;
    }

    if (payloadType === "function_call_output") {
      const callId = asString(payload.call_id);
      if (!callId) {
        continue;
      }

      const spawned = spawnedSubagentByCallId.get(callId);
      if (!spawned) {
        continue;
      }

      const result = parseSpawnResult(payload.output);
      if (result.failed) {
        spawned.failed = true;
        spawned.agentId = undefined;
        continue;
      }
      const output = parseJson<Record<string, unknown>>(payload.output);
      spawned.agentId =
        asString(output?.agent_id) ??
        resolvedAgentIdBySpawnCallId.get(callId) ??
        activityAgentIdByCallId.get(callId) ??
        spawned.agentId;
      spawned.nickname = asString(output?.nickname) ?? spawned.nickname;
    }
  }

  return spawnedSubagents.map((spawned) => {
    if (spawned.failed) {
      const { reopenedAfterTerminal: _reopened, ...part } = partFromChildSummary(
        EMPTY_CHILD_TRANSCRIPT_SUMMARY,
        spawned,
      );
      return {
        ...part,
        toolState: "failure" as const,
        subagentActions: [
          { type: "text" as const, content: "Agent could not start: agent limit reached." },
        ],
      };
    }
    const childSummary =
      (spawned.agentId ? childSummaryByAgentId.get(spawned.agentId) : undefined) ??
      EMPTY_CHILD_TRANSCRIPT_SUMMARY;
    const part = partFromChildSummary(childSummary, spawned);
    const parentOutcome = spawned.agentId ? collabOutcomeByAgentId.get(spawned.agentId) : undefined;

    const { reopenedAfterTerminal, ...transcriptPart } = part;
    return {
      ...transcriptPart,
      toolState: resolveSubagentOutcome(part.toolState, parentOutcome, reopenedAfterTerminal),
    };
  });
}

export function mergeSubagentPartsIntoMessageParts<T extends MergeablePart>(
  parts: T[],
  subagentParts: T[],
): T[] {
  if (subagentParts.length === 0) {
    return parts;
  }

  let insertIndex = 0;
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index]?.type !== "text") {
      insertIndex = index + 1;
      break;
    }
  }

  return [...parts.slice(0, insertIndex), ...subagentParts, ...parts.slice(insertIndex)];
}

const COLLABORATION_CALL_TOOLS = new Set(["spawn_agent", "wait_agent", "list_agents"]);

/**
 * Selects the parent-rollout records that sub-agent derivation reads, so a full
 * hydration can stream the rollout once and keep only these instead of every
 * record: the first `session_meta` (for `parentAgentPath`), `sub_agent_activity`
 * events, spawn/wait/list calls, and their outputs.
 *
 * Stateful and order-sensitive — feed records in file order. An output whose
 * call was not seen first is still kept when it could carry a spawn result; the
 * substring test is a cheap superset of what `parseSpawnResult` accepts.
 */
export function createCollaborationRecordFilter(): (record: TranscriptRecord) => boolean {
  const collaborationCallIds = new Set<string>();
  let sawSessionMeta = false;
  return (record) => {
    if (record.type === "session_meta") {
      if (sawSessionMeta) return false;
      sawSessionMeta = true;
      return true;
    }
    const payload = record.payload;
    if (!payload) return false;
    if (record.type === "event_msg") return payload.type === "sub_agent_activity";
    if (record.type !== "response_item") return false;
    if (payload.type === "function_call") {
      const name = asString(payload.name);
      if (!name || !COLLABORATION_CALL_TOOLS.has(name)) return false;
      const callId = asString(payload.call_id);
      if (callId) collaborationCallIds.add(callId);
      return true;
    }
    if (payload.type !== "function_call_output") return false;
    const callId = asString(payload.call_id);
    if (callId && collaborationCallIds.has(callId)) return true;
    const output = payload.output;
    return (
      typeof output === "string" &&
      (output.includes("agent_id") ||
        output.includes("task_name") ||
        output.includes("collab spawn failed"))
    );
  };
}
