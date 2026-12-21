import { ORKESTRATOR_MCP_SERVER_NAME } from "@orkestrator/protocol/agent-mail";
import { orkestratorToolName } from "@orkestrator/protocol/transcript-artifacts";
import { mcpResult, parseJsonText } from "./mcp-result";
import type { NativeToolInvocationPart } from "./native-message-types";

const TICKET_CREATION_TOOLS = ["create_ticket"] as const;

/**
 * Whether a tool call is a successful Orkestrator `create_ticket`, recognised
 * before its deferred result loads.
 *
 * Provider spellings come from the shared `orkestratorToolName`, so this stays
 * in step with artifact and mail recognition. It accepts no single-underscore
 * `mcp_` prefix: no provider spells Orkestrator's tools that way, and Pi names
 * a user server's tools `mcp_<server>_<tool>`, so `mcp_orkestrator__create_ticket`
 * (server `orkestrator_`) or `mcp_orkestrator_create_ticket` (server
 * `orkestrator_create`, tool `ticket`) belong to someone else's server.
 * `create_ticket` is served only by the common Orkestrator server.
 */
export function isTicketCreation(part: NativeToolInvocationPart): boolean {
  if (part.toolState !== "success" || part.toolDenied || part.toolError) return false;
  if (part.mcpServerName && part.mcpServerName !== ORKESTRATOR_MCP_SERVER_NAME) return false;
  return (
    orkestratorToolName(part.toolName, TICKET_CREATION_TOOLS, {
      toolTitle: part.toolTitle,
      mcpServerName: part.mcpServerName,
    }) !== null
  );
}

export interface CreatedTicket {
  id: string;
  projectId?: string;
  ticketNumber?: string;
  title?: string;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The ticket a `create_ticket` result reports, or null.
 *
 * A provider can cut a long result short (Pi keeps the first 50,000
 * characters of MCP text), which leaves JSON that no longer parses. Every
 * Orkestrator `create_ticket` writes the ticket's id, project, number and
 * title before its description, so an output that is not JSON at all is read
 * for those leading fields instead. Output that parses (an `isError`
 * envelope included) is never read that way.
 */
export function createdTicket(output: string | undefined): CreatedTicket | null {
  if (!output) return null;
  const result = mcpResult(output);
  const ticket = result
    ? result.ticket
    : parseJsonText(output) === undefined
      ? leadingTicketFields(output)
      : null;
  if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) return null;
  const fields = ticket as Record<string, unknown>;
  const id = text(fields.id);
  if (!id) return null;
  const projectId = text(fields.projectId);
  const ticketNumber = text(fields.ticketNumber);
  const title = text(fields.title);
  return {
    id,
    ...(projectId ? { projectId } : {}),
    ...(ticketNumber ? { ticketNumber } : {}),
    ...(title ? { title } : {}),
  };
}

// Unrolled so a string without its closing quote fails in linear time.
const JSON_STRING = /"[^"\\]*(?:\\.[^"\\]*)*"/y;
const JSON_SCALAR = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const JSON_SPACE = /\s*/y;
const TRUNCATED_TICKET_HEAD = /^\s*\{\s*"ticket"\s*:\s*\{/;

/**
 * The complete top-level string fields at the start of a cut-off
 * `{"ticket":{...` object. A value counts only once the separator after it
 * arrived, so a value the cut landed in is never taken. Nested values are
 * skipped; anything unexpected ends the scan.
 */
function leadingTicketFields(output: string): Record<string, string> | null {
  const head = TRUNCATED_TICKET_HEAD.exec(output);
  if (!head) return null;
  const fields: Record<string, string> = {};
  let at = head[0].length;
  const match = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const found = pattern.exec(output);
    if (!found) return undefined;
    at = pattern.lastIndex;
    return found[0];
  };
  const skipNested = (): boolean => {
    let depth = 0;
    while (at < output.length) {
      const char = output[at];
      if (char === '"') {
        if (match(JSON_STRING) === undefined) return false;
        continue;
      }
      at += 1;
      if (char === "{" || char === "[") depth += 1;
      else if (char === "}" || char === "]") {
        depth -= 1;
        if (depth === 0) return true;
      }
    }
    return false;
  };

  for (;;) {
    match(JSON_SPACE);
    const key = match(JSON_STRING);
    if (key === undefined) break;
    match(JSON_SPACE);
    if (output[at] !== ":") break;
    at += 1;
    match(JSON_SPACE);
    const start = output[at];
    let value: string | undefined;
    if (start === '"') value = match(JSON_STRING);
    else if (start === "{" || start === "[") {
      if (!skipNested()) break;
    } else if (match(JSON_SCALAR) === undefined) break;
    match(JSON_SPACE);
    const separator = output[at];
    if (separator !== "," && separator !== "}") break;
    if (value !== undefined) {
      const parsedKey = parseJsonText(key);
      const parsedValue = parseJsonText(value);
      if (typeof parsedKey === "string" && typeof parsedValue === "string") {
        fields[parsedKey] = parsedValue;
      }
    }
    if (separator === "}") break;
    at += 1;
  }
  return fields;
}
