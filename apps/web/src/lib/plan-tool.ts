import type { NativeMessage, NativeMessagePart } from "@/lib/chat/native-message-types";

const PLAN_TOOL_NAMES = new Set(["createplan", "create_plan"]);

function normalizeToolName(toolName?: string): string | undefined {
  return typeof toolName === "string" ? toolName.trim().toLowerCase() : undefined;
}

/** Cursor `createPlan` (and snake_case variants). Not ACP's generic `plan` tool. */
export function isPlanTool(toolName?: string): boolean {
  const normalized = normalizeToolName(toolName);
  return typeof normalized === "string" && PLAN_TOOL_NAMES.has(normalized);
}

export function getPlanToolLabel(toolName?: string, toolTitle?: string): string {
  if (toolTitle?.trim() && toolTitle.trim().toLowerCase() !== normalizeToolName(toolName)) {
    return toolTitle.trim();
  }
  return "Plan";
}

export { extractPlanMarkdown } from "@orkestrator/protocol/git-workflow-prompts";

export function firstMarkdownHeading(plan: string): string | undefined {
  const match = /^#{1,6}\s+(.+)$/m.exec(plan);
  const heading = match?.[1]?.trim();
  return heading ? heading : undefined;
}

export function nativeMessageHasPlanTool(message: NativeMessage): boolean {
  return partsHavePlanTool(message.parts);
}

function partsHavePlanTool(parts: readonly NativeMessagePart[]): boolean {
  for (const part of parts) {
    if (part.type === "tool-invocation" && isPlanTool(part.toolName)) return true;
    if (part.type === "tool-group" || part.type === "agent-group") {
      if (partsHavePlanTool(part.parts)) return true;
    }
    if (part.type === "task-group" && partsHavePlanTool([part.task, ...part.childTools])) {
      return true;
    }
    if (
      part.type === "subagent" &&
      part.subagentActions &&
      partsHavePlanTool(part.subagentActions)
    ) {
      return true;
    }
  }
  return false;
}
