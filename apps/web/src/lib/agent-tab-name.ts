import { resolveTabDisplayName } from "@orkestrator/protocol/agent-mail";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { getWorkflowTabTitle } from "@/components/pane-layout/workflow-tab-title";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { visibleTabsOf } from "@/lib/pane-layout-embedded";
import { createSessionKey } from "@/lib/utils";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { getAllLeaves, paneLayoutStore } from "@/stores/paneLayoutStore";
import { getNativeAgentData } from "@/types/paneLayout";

const MAX_TAB_NAME_LENGTH = 60;

/**
 * An agent tab's name as the tab strip shows it ("Codex 2 · Fix the login"),
 * or `null` while the environment's layout is unknown or has no such tab.
 */
export function agentTabName(
  scope: NodeScope,
  environmentId: string,
  tabId: string,
): string | null {
  const layout = scope.store(paneLayoutStore).getState().environments.get(environmentId);
  if (!layout) return null;
  const tabs = getAllLeaves(layout.root).flatMap((leaf) => visibleTabsOf(leaf.tabs));
  const index = tabs.findIndex((tab) => tab.id === tabId);
  const tab = tabs[index];
  if (!tab) return null;
  const name = resolveTabDisplayName({
    tabType: tab.type,
    tabOrdinal: index + 1,
    agent:
      getNativeAgentData(tab)?.platform ??
      (isAgentPlatform(tab.type) ? tab.type : tab.type === "claude-tmux" ? "claude" : null),
    workflowLabel: getWorkflowTabTitle(tab),
    nativeSessionTitle: scope
      .store(nativeAgentProjectionStore)
      .getState()
      .projections.get(createSessionKey(environmentId, tabId))?.title,
    displayTitle: tab.displayTitle,
  });
  return name.length > MAX_TAB_NAME_LENGTH ? `${name.slice(0, MAX_TAB_NAME_LENGTH - 1)}…` : name;
}
