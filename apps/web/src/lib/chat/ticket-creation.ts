import type { NativeToolInvocationPart } from "./native-message-types";

// Recognize a successful call before its deferred result
// loads. Codex puts the server in the title, other providers qualify the name.
export function isTicketCreation(part: NativeToolInvocationPart): boolean {
  if (part.toolState !== "success" || part.toolDenied || part.toolError) return false;
  if (part.mcpServerName && part.mcpServerName !== "orkestrator") return false;
  const name = part.toolName?.trim() ?? "";
  if (name === "create_ticket") {
    const server = /^([\w-]+)\s*[:./]\s*create_ticket$/.exec(part.toolTitle?.trim() ?? "")?.[1];
    return !server || server === "orkestrator";
  }
  return /^(?:mcp__?)?orkestrator(?:__?|[.:/])create_ticket$/.test(name);
}
