import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { getAllLeaves } from "@/stores/paneLayoutStore";
import type { PaneNode } from "@/types/paneLayout";

/**
 * One conversation is bound to at most one tab (docs/architecture/
 * native-agent-service.md, "Resume and the tab that holds a conversation").
 * The backend refuses a resume of a conversation another open tab holds with
 * this message; callers send the user to that tab instead.
 */
const CONVERSATION_OPEN_ELSEWHERE_MESSAGE = "This conversation is already open in another tab";

export function isConversationOpenElsewhereError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(CONVERSATION_OPEN_ELSEWHERE_MESSAGE);
}

/** The open agent tab of `platform` already showing `providerSessionId`, other than `exceptTabId`. */
export function findTabHoldingConversation(
  root: PaneNode | undefined,
  platform: AgentPlatform,
  providerSessionId: string,
  exceptTabId?: string,
): { paneId: string; tabId: string } | null {
  if (!root || !providerSessionId) return null;
  for (const leaf of getAllLeaves(root)) {
    for (const tab of leaf.tabs) {
      if (tab.id === exceptTabId || tab.type !== "agent-native") continue;
      const data = tab.nativeAgentData;
      if (data?.platform === platform && data.sessionId === providerSessionId) {
        return { paneId: leaf.id, tabId: tab.id };
      }
    }
  }
  return null;
}
