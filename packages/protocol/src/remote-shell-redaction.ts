import { orkestratorToolName } from "./transcript-artifacts.js";

/**
 * Keeps terminal content of the `remote_shell` agent tool out of transcripts.
 *
 * What an agent types into a remote shell and what the shell prints can hold
 * secrets of another machine. The shell service keeps both in memory only, so
 * no transcript, preview, detail record or saved bridge state may keep a copy
 * (docs/architecture/remote-access.md). Every place that turns a provider's
 * tool call into a transcript part runs it through here, and so does the
 * backend's projection, for bridges older than this rule.
 *
 * The part is rebuilt from what is known to be safe, so a payload field a
 * provider adds later is dropped rather than leaked. Browser-safe.
 */
export const REMOTE_SHELL_TOOL = "remote_shell";
export const REDACTED_SHELL_TEXT = "[redacted]";
export const REMOTE_SHELL_CONTENT_NOTE = "Shell content is not kept in the transcript.";

/**
 * What replaces the arguments of a tool that made a shell call itself. The
 * part stays recognisable by it, whatever the tool is called, so output folded
 * onto it later is dropped too.
 */
export const REDACTED_SHELL_CODE = "[remote_shell(…) call redacted]";
/**
 * Tools whose argument is a program that can call other tools (Codex code mode,
 * Pi codemode), and the argument that holds it.
 */
const CODE_CELL_TOOLS = new Map([
  ["exec", "input"],
  ["codemode", "code"],
]);
const CODE_CALL = /orkestrator\w*remote_shell\b|\bremote_shell["'`\]]*\s*\(/;

const ACTIONS = ["list", "request", "read", "write", "interrupt", "close"];
/** Structure, identity and timing: the only strings a redacted part keeps. */
const SAFE_STRINGS = new Set([
  "type",
  "id",
  "toolName",
  "toolUseId",
  "sourcePartId",
  "sourceMessageId",
  "toolState",
  "mcpServerName",
  "parentTaskUseId",
  "messageUuid",
  "environmentId",
  "timestamp",
  "startedAt",
  "settledAt",
  "createdAt",
  "completedAt",
]);

export function isRemoteShellTool(
  toolName: unknown,
  options: { toolTitle?: unknown; mcpServerName?: unknown } = {},
): boolean {
  return (
    typeof toolName === "string" &&
    // Cursor names a call whose server it left out `mcp:<tool>`.
    orkestratorToolName(toolName.replace(/^mcp:/, ""), [REMOTE_SHELL_TOOL], {
      ...(typeof options.toolTitle === "string" ? { toolTitle: options.toolTitle } : {}),
      ...(typeof options.mcpServerName === "string"
        ? { mcpServerName: options.mcpServerName }
        : {}),
    }) !== null
  );
}

/** A call's arguments without the typed input, the purpose or the session id. */
export function redactRemoteShellArgs(args: unknown): Record<string, string> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  const source = args as Record<string, unknown>;
  const safe: Record<string, string> = {};
  if (typeof source.action === "string" && ACTIONS.includes(source.action))
    safe.action = source.action;
  for (const key of ["targetId", "containerEnvironmentId"]) {
    const value = source[key];
    if (typeof value === "string" && /^[\w-]{1,200}$/.test(value)) safe[key] = value;
  }
  for (const key of ["input", "purpose"])
    if (source[key] !== undefined) safe[key] = REDACTED_SHELL_TEXT;
  return safe;
}

function madeShellCall(toolName: unknown, args: unknown): boolean {
  if (!args || typeof args !== "object") return false;
  const values = args as Record<string, unknown>;
  if (values.input === REDACTED_SHELL_CODE) return true;
  const key = typeof toolName === "string" ? CODE_CELL_TOOLS.get(toolName) : undefined;
  const code = key === undefined ? undefined : values[key];
  return typeof code === "string" && CODE_CALL.test(code);
}

/**
 * `part` itself unless it is a remote shell call, or a tool that made one;
 * then a copy without its content. Safe to apply again.
 *
 * A calling tool is recognised by its source when that names the call. A
 * program can build the name at run time, so whoever sees the call itself also
 * hides its caller with `redactRemoteShellCaller`.
 */
export function redactRemoteShellPart<T extends object>(part: T): T {
  const source = part as Record<string, unknown>;
  const shell = isRemoteShellTool(source.toolName, source);
  const caller = !shell && madeShellCall(source.toolName, source.toolArgs);
  return shell || caller ? strip(part, caller) : part;
}

/**
 * A copy of a tool call that was seen to call the shell, without its content.
 * Its arguments and output can repeat what was typed and printed.
 */
export function redactRemoteShellCaller<T extends object>(part: T): T {
  return strip(part, !isRemoteShellTool((part as Record<string, unknown>).toolName, part));
}

function strip<T extends object>(part: T, caller: boolean): T {
  const source = part as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source))
    if (
      typeof value === "number" ||
      typeof value === "boolean" ||
      (typeof value === "string" && SAFE_STRINGS.has(key))
    )
      safe[key] = value;
  safe.content = caller ? source.toolName : REMOTE_SHELL_TOOL;
  if (
    typeof source.toolTitle === "string" &&
    /^(?:[\w-]+(?:[:./] ?|_+))?remote_shell$/.test(source.toolTitle)
  )
    safe.toolTitle = source.toolTitle;
  if (caller) safe.toolArgs = { input: REDACTED_SHELL_CODE };
  else if (source.toolArgs !== undefined) safe.toolArgs = redactRemoteShellArgs(source.toolArgs);
  if (source.toolState === "failure" || source.toolError !== undefined)
    safe.toolError = REMOTE_SHELL_CONTENT_NOTE;
  else if (source.toolState === "success" || source.toolOutput !== undefined)
    safe.toolOutput = REMOTE_SHELL_CONTENT_NOTE;
  return safe as T;
}
