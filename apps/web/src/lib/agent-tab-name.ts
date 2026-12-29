import { agentMailCapabilities, resolveTabDisplayName } from "@orkestrator/protocol/agent-mail";
import { isAgentPlatform, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { getWorkflowTabTitle } from "@/components/pane-layout/workflow-tab-title";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { visibleTabsOf } from "@/lib/pane-layout-embedded";
import { createSessionKey } from "@/lib/utils";
import {
  nativeAgentProjectionStore,
  type NativeAgentProjectionState,
} from "@/stores/nativeAgentProjectionStore";
import { getAllLeaves, paneLayoutStore, type EnvironmentPaneState } from "@/stores/paneLayoutStore";
import { sessionStore, type SessionState } from "@/stores/sessionStore";
import { getNativeAgentData, type TabInfo } from "@/types/paneLayout";

const MAX_TAB_NAME_LENGTH = 60;

/** The platform whose agent runs in the tab, or `null` for a tab without one. */
export function tabAgent(tab: TabInfo): AgentPlatform | null {
  return (
    getNativeAgentData(tab)?.platform ??
    (isAgentPlatform(tab.type) ? tab.type : tab.type === "claude-tmux" ? "claude" : null)
  );
}

/** The name the user gave the tab's terminal session, if any. */
export function customSessionName(
  { sessions }: Pick<SessionState, "sessions">,
  tabId: string,
): string | undefined {
  for (const session of sessions.values()) if (session.tabId === tabId) return session.name;
  return undefined;
}

/** The title the agent gave its conversation, once its projection has loaded. */
export function conversationTitle(
  { projections }: Pick<NativeAgentProjectionState, "projections">,
  tab: TabInfo,
): string | undefined {
  const data = getNativeAgentData(tab);
  return data
    ? (projections.get(createSessionKey(data.environmentId, tab.id))?.title ?? undefined)
    : undefined;
}

/**
 * A tab's name as far as its session, conversation or agent decides it, or
 * `null` for a tab named after something else (a file, a build). The one rule
 * for the tab strip and for a message that names a tab, so the two agree.
 */
export function agentTabTitle(input: {
  tab: TabInfo;
  /** Its place among the environment's visible tabs, from 1. */
  ordinal: number;
  sessionName?: string;
  nativeSessionTitle?: string;
}): string | null {
  const { tab, ordinal, sessionName, nativeSessionTitle } = input;
  const base = { tabType: tab.type, tabOrdinal: ordinal };
  // Workflow tabs keep a stable numbered label instead of adopting the
  // agent-generated session title. "Conflict" supports restored tabs created
  // before the conflict-resolution label changed to "Resolve".
  const workflowLabel = getWorkflowTabTitle(tab);
  if (workflowLabel) return resolveTabDisplayName({ ...base, workflowLabel });
  const agent = tabAgent(tab);
  if (agentMailCapabilities(tab.type, agent, Boolean(agent)).canPull)
    return resolveTabDisplayName({
      ...base,
      agent,
      customSessionName: sessionName,
      nativeSessionTitle,
      displayTitle: tab.displayTitle,
    });
  // Custom session name + number for keyboard shortcut reference
  if (sessionName) return `${sessionName} ${ordinal}`;
  // Ordinary native agent tabs adopt their auto-generated session title.
  if (nativeSessionTitle) return nativeSessionTitle;
  if (tab.displayTitle) return `${tab.displayTitle} ${ordinal}`;
  return agent || tab.type === "agent-native" ? resolveTabDisplayName({ ...base, agent }) : null;
}

/** The stores a tab's name is read from, on the environment's own node. */
export function agentTabStores(scope: NodeScope) {
  return {
    layouts: scope.store(paneLayoutStore),
    sessions: scope.store(sessionStore),
    projections: scope.store(nativeAgentProjectionStore),
  };
}

export type AgentTabStores = ReturnType<typeof agentTabStores>;

/**
 * An agent tab's name as the tab strip shows it ("Codex 2 · Fix the login"),
 * or `null` while the environment's layout is unknown or has no such tab. The
 * strip renames a tab once its conversation has loaded, so whoever shows this
 * name reads it again when a store changes.
 */
export function agentTabName(
  layout: EnvironmentPaneState | undefined,
  sessions: Pick<SessionState, "sessions">,
  projections: Pick<NativeAgentProjectionState, "projections">,
  tabId: string,
): string | null {
  if (!layout) return null;
  const tabs = getAllLeaves(layout.root).flatMap((leaf) => visibleTabsOf(leaf.tabs));
  const index = tabs.findIndex((tab) => tab.id === tabId);
  const tab = tabs[index];
  if (!tab) return null;
  const name = agentTabTitle({
    tab,
    ordinal: index + 1,
    sessionName: customSessionName(sessions, tabId),
    nativeSessionTitle: conversationTitle(projections, tab),
  });
  if (!name) return null;
  return name.length > MAX_TAB_NAME_LENGTH ? `${name.slice(0, MAX_TAB_NAME_LENGTH - 1)}…` : name;
}
