import { redactSecrets } from "@orkestrator/protocol/secret-redaction";
import { UNKNOWN, WORK_HISTORY_LIMITS } from "@orkestrator/protocol/work-history";

/**
 * Text a work record may keep. A record outlives its environment by months, so
 * it takes less than the live records do: names and command lines, never code
 * or a value that could be a secret.
 */

const INPUT_LIMIT = 4_096;

function shortened(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

/** One bounded line of a name or title. */
export function safeText(value: unknown, limit: number = WORK_HISTORY_LIMITS.text): string {
  if (typeof value !== "string") return UNKNOWN;
  const line = redactSecrets(value.slice(0, INPUT_LIMIT)).replace(/\s+/g, " ").trim();
  return line ? shortened(line, limit) : UNKNOWN;
}

/** Interpreters whose `-e`/`-c` argument is a program, not a command. */
const INLINE_CODE =
  /(\b(?:node|bun|deno|python[\d.]*|ruby|perl|php|osascript)\b[^|;&]*?\s(?:-[a-z]*[ecr]|-p|--eval|--print|eval)(?:\s+|=)).+/i;
const HEREDOC = /<<-?\s*["']?\w+.*/;
/** A value that may hold spaces inside quotes. */
const VALUE = String.raw`(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"';&|]+)`;
const ASSIGNMENT = new RegExp(String.raw`(^|[\s;&|(])([A-Za-z_]\w*)=${VALUE}`, "g");
const SECRET_FLAG = new RegExp(
  String.raw`(--?[\w-]*(?:token|secret|password|passwd|credential|api-?key|auth|header)[\w-]*)(?:=|\s+)${VALUE}`,
  "gi",
);
const HEADER_FLAG = new RegExp(String.raw`(\s-[Hu]\s*)${VALUE}`, "g");

/** The first line of a command, without inline code or values that could be secrets. */
export function safeCommand(value: unknown): string {
  if (typeof value !== "string") return UNKNOWN;
  const lines = value.slice(0, INPUT_LIMIT).trim().split(/\r?\n/);
  const first = lines[0]!
    .replace(HEREDOC, "<<…")
    .replace(INLINE_CODE, "$1…")
    .replace(SECRET_FLAG, "$1 …")
    .replace(HEADER_FLAG, "$1…")
    .replace(ASSIGNMENT, "$1$2=…");
  const line = redactSecrets(first).replace(/\s+/g, " ").trim();
  if (!line) return UNKNOWN;
  const more = lines.length > 1 && !line.endsWith("…") ? " …" : "";
  return shortened(`${line}${more}`, WORK_HISTORY_LIMITS.command);
}

/** A web address without credentials, query or fragment. */
export function safeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const plain = `${url.origin}${url.pathname}`;
    return plain.length <= WORK_HISTORY_LIMITS.url ? plain : undefined;
  } catch {
    return undefined;
  }
}
