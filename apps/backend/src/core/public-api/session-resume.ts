import { isPaneLayoutRevisionConflict } from "@orkestrator/protocol/pane-layout";
import { encodePublicSessionId } from "@orkestrator/protocol/public-api-resources";
import { providerSessionTabHolder } from "../provider-session-ownership.js";
import { isRecord, paneLayoutLeaves, type StorageService } from "../storage/index.js";
import { PublicActionError } from "./errors.js";
import { nativeTabsOfLayout } from "./summaries.js";
import type { ResolvedSession } from "./sessions.js";

/**
 * `session resume` and the tab that already holds a conversation
 * (docs/architecture/native-agent-service.md, "Resume and the tab that holds a
 * conversation"). One provider conversation is bound to at most one tab: a
 * resume that names a conversation another open tab holds leaves both tabs as
 * they are and answers with the holding session, which is the one to use.
 */

/** The open public session that holds `providerSessionId`, other than `session` itself. */
export async function openConversationHolder(
  storage: Pick<StorageService, "listNativeAgentSessions" | "getEnvironment" | "getPaneLayout">,
  session: ResolvedSession,
  providerSessionId: string,
): Promise<{ sessionId: string; tabId: string } | null> {
  const holder = await providerSessionTabHolder(storage, {
    environmentId: session.environment.id,
    agent: session.agent,
    providerSessionId,
    exceptLogicalSessionKey: session.logicalSessionKey,
  });
  if (!holder) return null;
  const tabs = nativeTabsOfLayout(await storage.getPaneLayout(session.environment.id));
  if (!tabs.some((tab) => tab.tabId === holder.tabId && tab.agent === session.agent)) {
    // A mapping whose tab is gone without a pending close: the backend still
    // refuses to share it, but there is no session to send the caller to.
    throw new PublicActionError(
      "conflict",
      "Another session in this environment still holds that conversation; retry once it has closed",
    );
  }
  return {
    sessionId: encodePublicSessionId(session.environment.id, holder.tabId),
    tabId: holder.tabId,
  };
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

/**
 * Record a resumed conversation on the tab in the saved layout. A tab keeps
 * the provider session id it was opened with, and adopts that id again when it
 * connects; left at the id it had before the rebind, a tab that was not on
 * screen during the resume, or any tab after a reload, asked to adopt a
 * session its mapping no longer held. Best effort: the renderer also follows
 * the backend's mapping when the two disagree.
 */
export async function recordResumedConversationOnTab(
  storage: Pick<StorageService, "getPaneLayout" | "savePaneLayout">,
  session: ResolvedSession,
  providerSessionId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const previous = await storage.getPaneLayout(session.environment.id);
    if (!previous) return;
    const desired = structuredClone(previous);
    const tab = paneLayoutLeaves(desired.root)
      .flatMap((leaf) => leaf.tabs)
      .find((candidate) => candidate.id === session.tab.tabId);
    if (!tab || tab.type !== "agent-native" || !isRecord(tab.nativeAgentData)) return;
    if (tab.nativeAgentData.platform !== session.agent) return;
    if (tab.nativeAgentData.sessionId === providerSessionId) return;
    tab.nativeAgentData = { ...tab.nativeAgentData, sessionId: providerSessionId };
    try {
      await storage.savePaneLayout(session.environment.id, desired, previous.revision ?? 0);
      return;
    } catch (error) {
      if (!isPaneLayoutRevisionConflict(error)) throw error;
    }
  }
}
