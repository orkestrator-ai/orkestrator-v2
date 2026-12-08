import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { toast } from "sonner";
import {
  composeDraftKey,
  discardComposeDraftsForClose,
  DraftRevisionConflictError,
} from "@/lib/compose-draft-persistence";
import { createLogger, formatLogError } from "@/lib/logger";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedSlot } from "@/lib/node-scope-slots";
import { visibleTabsOf } from "@/lib/pane-layout-embedded";
import { createSessionKey } from "@/lib/utils";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { getNativeAgentData, type PaneLeaf, type TabInfo } from "@/types/paneLayout";

const log = createLogger("web.pane-layout");
const pendingCloses = defineScopedSlot("pending-agent-tab-closes", () =>
  createStore<ReadonlySet<string>>(() => new Set()),
);

export function usePendingAgentTabCloses(scope: NodeScope): ReadonlySet<string> {
  return useStore(pendingCloses(scope));
}

export function presentedActiveTab(
  pane: PaneLeaf,
  environmentId: string,
  scope: NodeScope,
): TabInfo | undefined {
  const { tabs, activeTabId } = presentedPaneTabs(
    pane,
    environmentId,
    pendingCloses(scope).getState(),
  );
  return tabs.find((tab) => tab.id === activeTabId);
}

export function presentedPaneTabs(
  pane: PaneLeaf,
  environmentId: string,
  pending: ReadonlySet<string>,
): Pick<PaneLeaf, "tabs" | "activeTabId"> {
  const tabs = visibleTabsOf(pane.tabs).filter(
    (tab) => !pending.has(createSessionKey(environmentId, tab.id)),
  );
  const activeTabId =
    pane.activeTabId && pending.has(createSessionKey(environmentId, pane.activeTabId))
      ? (tabs.at(-1)?.id ?? null)
      : pane.activeTabId;
  return { tabs, activeTabId };
}

/** The assigned composer uses its platform key and falls back to agent-native. */
export function agentTabDraftKeys(tab: TabInfo, environmentId: string): string[] {
  const data = getNativeAgentData(tab);
  if (!data) return [];
  const sessionKey = createSessionKey(environmentId, tab.id);
  return [
    composeDraftKey("agent-native", environmentId, sessionKey),
    ...(data.platform ? [composeDraftKey(data.platform, environmentId, sessionKey)] : []),
  ];
}

/**
 * Hide the close group in the pane while keeping its authoritative layout
 * and composer alive. A failed discard only releases the presentation state.
 */
export async function closeAgentTabGroup(
  tabs: readonly TabInfo[],
  environmentId: string,
  scope: NodeScope,
  resolution?: { draftKey: string; revision: number },
): Promise<boolean> {
  if (scope.disposed) return false;
  const layout = scope.store(paneLayoutStore);
  const root = tabs[0];
  if (!root || !layout.getState().findPaneWithTab(root.id, environmentId)) return false;

  const pending = pendingCloses(scope);
  const keys = tabs.map((tab) => createSessionKey(environmentId, tab.id));
  if (keys.some((key) => pending.getState().has(key))) return false;
  pending.setState((current) => new Set([...current, ...keys]), true);
  try {
    await discardComposeDraftsForClose(
      tabs.flatMap((tab) => agentTabDraftKeys(tab, environmentId)),
      scope,
      () => {
        const state = layout.getState();
        const pane = state.findPaneWithTab(root.id, environmentId);
        if (pane) state.removeTab(pane.id, root.id, environmentId);
      },
      resolution,
    );
    return !scope.disposed;
  } catch (error) {
    if (scope.disposed) return false;
    log.warn("draft.discard-failed", { environmentId, error: formatLogError(error) });
    if (error instanceof DraftRevisionConflictError) {
      toast.error("Draft changed in another window", {
        id: `compose-draft-conflict:${error.draftKey}`,
        description: "The tab was reopened. To close it, discard the newer saved draft explicitly.",
        action: {
          label: "Discard saved draft",
          onClick: () => {
            void closeAgentTabGroup(tabs, environmentId, scope, {
              draftKey: error.draftKey,
              revision: error.currentRevision,
            });
          },
        },
      });
    } else {
      toast.error("The tab could not be closed", {
        id: `compose-draft-close-failed:${keys[0]}`,
        description: "Its saved draft could not be discarded. Try closing the tab again.",
      });
    }
    return false;
  } finally {
    if (!scope.disposed) {
      pending.setState((current) => {
        const next = new Set(current);
        for (const key of keys) next.delete(key);
        return next;
      }, true);
    }
  }
}
