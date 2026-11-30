import { hasRoomForTab } from "@orkestrator/protocol/pane-layout";
import { createUniqueTabId } from "@/components/terminal/TerminalContainer.helpers";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import type { GraphRunTabData, TabInfo } from "@/types/paneLayout";

/**
 * Opens a graph run in its own `graph-run` tab. There is one tab per run:
 * opening it again focuses that tab rather than counting a new one, so it is
 * resolved before the tab limit. Kept free of the run view's own modules,
 * which load lazily. The layout is `scope`'s node's.
 */
export function openGraphRunTab(options: {
  scope: NodeScope;
  environmentId: string;
  activePaneId: string;
  allTabs: readonly Pick<TabInfo, "id" | "type" | "embeddedIn" | "graphRunData">[];
  maxTabs: number;
  run: GraphRunTabData;
  addTab: (paneId: string, tab: TabInfo, environmentId: string) => void;
  onTabLimit: () => void;
}): boolean {
  const { environmentId, run } = options;
  const store = options.scope.store(paneLayoutStore).getState();
  const openTab = options.allTabs.find(
    (tab) => tab.type === "graph-run" && tab.graphRunData?.runId === run.runId,
  );
  if (openTab) {
    const pane = store.findPaneWithTab(openTab.id, environmentId);
    if (!pane) return false;
    store.setActivePane(pane.id, environmentId);
    store.setActiveTab(pane.id, openTab.id, environmentId);
    return true;
  }
  if (!hasRoomForTab(options.allTabs, {}, options.maxTabs)) {
    options.onTabLimit();
    return false;
  }
  options.addTab(
    options.activePaneId,
    {
      id: createUniqueTabId("graph-run"),
      type: "graph-run",
      graphRunData: {
        runId: run.runId,
        ...(run.title?.trim() ? { title: run.title.trim().slice(0, 200) } : {}),
      },
    },
    environmentId,
  );
  return true;
}
