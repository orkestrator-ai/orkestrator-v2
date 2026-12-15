import type { NodeScope } from "./node-scope/node-scope";
import { reviewedPrompt } from "./tab-actions";

export async function submitClaudeTmuxAddressAll(
  scope: NodeScope,
  input: {
    environmentId: string;
    tabId: string;
    sessionId?: string | null;
    messages: readonly { id: string; role: string }[];
  },
) {
  const { environmentId, tabId, sessionId, messages } = input;
  const message = messages.findLast((m) => m.role === "assistant" || m.role === "user");
  if (!sessionId || message?.role !== "assistant")
    throw new Error("Review the latest Claude response first.");
  return reviewedPrompt(scope, {
    environmentId,
    tabId,
    agent: "claude",
    sessionId,
    message,
    kind: "tmux-address",
  });
}
