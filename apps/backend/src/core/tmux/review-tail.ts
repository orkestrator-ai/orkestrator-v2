/**
 * The transcript line a reviewed tmux follow-up is bound to: the newest line
 * the chat tab shows as a user or assistant message.
 *
 * The renderer (`applyLine` in `apps/web/src/stores/claudeTmuxStore.ts`) hides
 * two kinds of `user` line, so the backend must skip them too or its tail
 * disagrees with the message the user reviewed:
 *
 * - lines that carry only `tool_result` parts, merged into the prior message;
 * - lines that are empty once Claude Code's slash-command wrappers
 *   (`<command-name>`, `<local-command-stdout>`, …) are removed. The tab's own
 *   model, effort, fast-mode and Plan controls run `/model`, `/effort`, `/fast`
 *   and `/plan`, which append such lines.
 *
 * Keep {@link cleanUserText} in step with the renderer's function of that name.
 */
export function reviewTailLine(lines: readonly unknown[]): { id?: string; type: string } | null {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line || typeof line !== "object") continue;
    const record = line as Record<string, unknown>;
    if (record.type !== "user" && record.type !== "assistant") continue;
    const message = record.message as Record<string, unknown> | undefined;
    const role = typeof message?.role === "string" ? message.role : record.type;
    if (role === "user" && hiddenUserLine(message?.content ?? record.content)) continue;
    const id =
      typeof record.uuid === "string" && record.uuid
        ? record.uuid
        : typeof record.timestamp === "string" && record.timestamp
          ? record.timestamp
          : undefined;
    return { id, type: role };
  }
  return null;
}

function hiddenUserLine(content: unknown): boolean {
  if (typeof content === "string") return cleanUserText(content).length === 0;
  if (!Array.isArray(content)) return true;
  // `tool_result` parts are not counted: the renderer merges them away.
  let visible = 0;
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const part = raw as Record<string, unknown>;
    if (part.type === "text") {
      if (typeof part.text === "string" && cleanUserText(part.text)) visible += 1;
    } else if (part.type === "thinking" || part.type === "tool_use") {
      visible += 1;
    }
  }
  return visible === 0;
}

export function cleanUserText(text: string): string {
  return text
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "")
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "")
    .replace(/<local-command-stderr>[\s\S]*?<\/local-command-stderr>/g, "")
    .replace(/<command-stdout>[\s\S]*?<\/command-stdout>/g, "")
    .replace(/<command-stderr>[\s\S]*?<\/command-stderr>/g, "")
    .replace(/<command-name>[\s\S]*?<\/command-name>/g, "")
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, "")
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, "")
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/�\[[0-9;?]*[A-Za-z]/g, "")
    .trim();
}
