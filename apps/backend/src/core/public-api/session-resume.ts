import { encodePublicSessionId } from "@orkestrator/protocol/public-api-resources";
import { providerSessionTabHolder } from "../provider-session-ownership.js";
import type { StorageService } from "../storage/index.js";
import { nativeTabsOfLayout } from "./summaries.js";
import type { ResolvedSession } from "./sessions.js";

/** The open public session that holds the conversation in another tab. */
export async function openConversationHolder(
  storage: Pick<StorageService, "listNativeAgentSessions" | "getEnvironment" | "getPaneLayout">,
  session: ResolvedSession,
  providerSessionId: string,
  holderTabId?: string,
): Promise<{ sessionId: string } | null> {
  const environmentId = session.environment.id;
  if (holderTabId) {
    const tabs = nativeTabsOfLayout(await storage.getPaneLayout(environmentId));
    return tabs.some((tab) => tab.tabId === holderTabId && tab.agent === session.agent)
      ? { sessionId: encodePublicSessionId(environmentId, holderTabId) }
      : null;
  }
  const holder = await providerSessionTabHolder(storage, {
    environmentId,
    agent: session.agent,
    providerSessionId,
    exceptLogicalSessionKey: session.logicalSessionKey,
    requirePane: true,
  });
  return holder ? { sessionId: encodePublicSessionId(environmentId, holder.tabId) } : null;
}

/** The result and warning of a resume that found the conversation already open. */
export function alreadyOpenOutcome(
  session: ResolvedSession,
  historyId: string,
  holder: { sessionId: string } | null,
) {
  if (!holder) {
    return {
      state: "succeeded" as const,
      result: { sessionId: session.sessionId, resumed: historyId, alreadyOpen: true },
    };
  }
  return {
    state: "succeeded" as const,
    result: {
      sessionId: holder.sessionId,
      resumed: historyId,
      alreadyOpen: true,
      requestedSessionId: session.sessionId,
    },
    warnings: [
      `That conversation is already open in session ${holder.sessionId}; ${session.sessionId} was left on its own conversation. Use ${holder.sessionId}.`,
    ],
  };
}
