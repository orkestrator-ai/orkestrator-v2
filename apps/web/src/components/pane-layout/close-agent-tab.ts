import { composeDraftKey } from "@/lib/compose-draft-persistence";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { createSessionKey } from "@/lib/utils";
import { nativeComposeStore, type NativeComposeDraft } from "@/stores/nativeComposeStore";
import { getAllLeaves, paneLayoutStore } from "@/stores/paneLayoutStore";
import { getNativeAgentData, type PaneLeaf, type TabInfo } from "@/types/paneLayout";

/**
 * Closing an agent tab at once (ui-performance plan item 2004, FB-5): the tab
 * leaves the strip before its saved compose draft is discarded, and comes
 * back where it was if the discard is refused. Closing never deletes the
 * conversation; this changes only when the tab disappears.
 */

/**
 * The compose-draft keys an agent tab's close discards, empty for a tab that
 * is not an agent tab. The shared composer saves under `agent-native` whatever
 * the platform (`AgentNativeTab.controller.tsx`); a tab whose platform is
 * known may still hold a draft under that platform's own, older key.
 */
export function agentTabDraftKeys(tab: TabInfo, environmentId: string): string[] {
  const data = getNativeAgentData(tab);
  if (!data) return [];
  const sessionKey = createSessionKey(environmentId, tab.id);
  const keys = [composeDraftKey("agent-native", environmentId, sessionKey)];
  const platform = data.platform;
  if (
    platform === "claude" ||
    platform === "codex" ||
    platform === "opencode" ||
    platform === "pi"
  ) {
    keys.push(composeDraftKey(platform, environmentId, sessionKey));
  }
  return keys;
}

/** Where a closed agent tab was, and the unsent text it held, to put it back. */
export interface ClosedAgentTab {
  tab: TabInfo;
  paneId: string;
  index: number;
  wasActive: boolean;
  composerDraft: NativeComposeDraft | undefined;
}

export function captureClosedAgentTab(
  pane: PaneLeaf,
  tab: TabInfo,
  environmentId: string,
  scope: NodeScope,
): ClosedAgentTab {
  return {
    tab,
    paneId: pane.id,
    index: pane.tabs.findIndex((candidate) => candidate.id === tab.id),
    wasActive: pane.activeTabId === tab.id,
    // Removing the tab clears its composer; a restored tab gets the text back.
    composerDraft: scope
      .store(nativeComposeStore)
      .getState()
      .drafts.get(createSessionKey(environmentId, tab.id)),
  };
}

/**
 * Puts a closed agent tab back: its unsent text first, so the remounted
 * composer keeps it rather than loading a saved draft over it, then the tab in
 * its pane and position (the focused pane when its own pane has gone).
 * Returns whether the tab is in the layout afterwards.
 */
export function restoreClosedAgentTab(
  closed: ClosedAgentTab,
  environmentId: string,
  scope: NodeScope,
): boolean {
  const panes = scope.store(paneLayoutStore);
  const environment = panes.getState().environments.get(environmentId);
  if (!environment) return false;
  if (getAllLeaves(environment.root).some((leaf) => leaf.tabs.some((t) => t.id === closed.tab.id)))
    return true;
  if (closed.composerDraft) {
    const sessionKey = createSessionKey(environmentId, closed.tab.id);
    const draft = closed.composerDraft;
    scope.store(nativeComposeStore).setState((state) => {
      if (state.drafts.has(sessionKey)) return state;
      const drafts = new Map(state.drafts);
      drafts.set(sessionKey, draft);
      return { drafts };
    });
  }
  const ownPane = getAllLeaves(environment.root).some((leaf) => leaf.id === closed.paneId);
  const paneId = ownPane ? closed.paneId : environment.activePaneId;
  const state = panes.getState();
  if (!state.addTab(paneId, closed.tab, environmentId, { activate: closed.wasActive }))
    return false;
  const count = panes.getState().getPane(paneId, environmentId)?.tabs.length ?? 0;
  if (ownPane && closed.index >= 0 && count > 0) {
    const index = Math.min(closed.index, count - 1);
    panes.getState().moveTab(paneId, paneId, closed.tab.id, index, environmentId);
  }
  return true;
}
