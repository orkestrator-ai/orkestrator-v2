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
 * What replaces the source of a code cell that calls the tool. It still names
 * the call, so output folded onto the cell later is recognised and dropped.
 */
const REDACTED_SHELL_CODE = "[remote_shell(…) call redacted]";
/** Tools whose argument is a program that can call other tools (Codex code mode). */
const CODE_CELL_TOOLS = new Set(["exec"]);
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

function callsShellFromCode(toolName: unknown, args: unknown): boolean {
  const code =
    typeof toolName === "string" &&
    CODE_CELL_TOOLS.has(toolName) &&
    args &&
    typeof args === "object"
      ? (args as Record<string, unknown>).input
      : undefined;
  return typeof code === "string" && CODE_CALL.test(code);
}

/**
 * `part` itself unless it is a remote shell call, or a code cell that makes
 * one; then a copy without its content. Safe to apply again.
 */
export function redactRemoteShellPart<T extends object>(part: T): T {
  const source = part as Record<string, unknown>;
  const cell = callsShellFromCode(source.toolName, source.toolArgs);
  if (!cell && !isRemoteShellTool(source.toolName, source)) return part;
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source))
    if (
      typeof value === "number" ||
      typeof value === "boolean" ||
      (typeof value === "string" && SAFE_STRINGS.has(key))
    )
      safe[key] = value;
  safe.content = cell ? source.toolName : REMOTE_SHELL_TOOL;
  if (
    typeof source.toolTitle === "string" &&
    /^(?:[\w-]+(?:[:./] ?|_+))?remote_shell$/.test(source.toolTitle)
  )
    safe.toolTitle = source.toolTitle;
  if (cell) safe.toolArgs = { input: REDACTED_SHELL_CODE };
  else if (source.toolArgs !== undefined) safe.toolArgs = redactRemoteShellArgs(source.toolArgs);
  if (source.toolState === "failure" || source.toolError !== undefined)
    safe.toolError = REMOTE_SHELL_CONTENT_NOTE;
  else if (source.toolState === "success" || source.toolOutput !== undefined)
    safe.toolOutput = REMOTE_SHELL_CONTENT_NOTE;
  return safe as T;
}
