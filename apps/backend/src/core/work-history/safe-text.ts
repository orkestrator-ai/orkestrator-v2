import { redactSecrets } from "@orkestrator/protocol/secret-redaction";
import { UNKNOWN, WORK_HISTORY_LIMITS } from "@orkestrator/protocol/work-history";

/**
 * Text a work record may keep. A record outlives its environment by months, so
 * it takes less than the live records do: names, addresses and what
 * `safe-command.ts` lets through of a command line.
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
