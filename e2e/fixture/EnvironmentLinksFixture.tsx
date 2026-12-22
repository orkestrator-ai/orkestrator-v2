import { useState } from "react";
import { formatEnvironmentLink } from "@orkestrator/protocol/environment-links";
import { NativeMessage } from "../../apps/web/src/components/chat/NativeMessage";
import { Toaster } from "../../apps/web/src/components/ui/sonner";
import { getWindowScope } from "../../apps/web/src/lib/node-scope/app-window-scope";
import { paneLayoutStore, usePaneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import { useRemoteWorkspaceStore } from "../../apps/web/src/stores/remoteWorkspaceStore";
import { useWindowSelection } from "../../apps/web/src/stores/windowSelectionStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";
import { SidebarDragFixture } from "../../apps/web/src/test/SidebarDragFixture";

/**
 * A coordinator's reply that links environments on this machine and two
 * others, beside the sidebar's cross-machine fixture
 * (`/environment-links?cross-machine`), whose rows show what a click opened.
 */

const link = (nodeId: string, environmentId: string, tabId?: string) =>
  formatEnvironmentLink({ nodeId, environmentId, ...(tabId ? { tabId } : {}) })!;

const REPLY = `Three environments are running. The one to look at first is [local-parser](${link("bk_self", "p-env-1")}).

| Environment | Machine | State |
| --- | --- | --- |
| [remote-feature](${link("bk_remote", "r-env")}) | Remote | Review ready |
| [\`spare-feature\`](${link("bk_spare", "r-env")}) | Spare | Building |
| [down-feature](${link("bk_down", "r-env")}) | Down | Unknown |

- The report is on [the review tab](${link("bk_self", "p-env-1", "review")}).
- The [closed tab](${link("bk_self", "p-env-1", "closed")}) had the first draft.
- [remote review](${link("bk_remote", "r-env", "review")}) is waiting too.
- [retired](${link("bk_remote", "deleted")}) was deleted.
- [hostile](${link("bk_remote", "r-env")}?action=start) carries an extra parameter.
- [Release notes](https://example.com/notes) are on the web.
`;

const ROOT = {
  kind: "leaf" as const,
  id: "links-pane",
  activeTabId: "agent",
  tabs: [
    { id: "agent", type: "plain" as const },
    { id: "review", type: "plain" as const },
  ],
};

/** The sidebar fixture answers the reads; this adds the local environment's saved tabs. */
function install() {
  const answer = window.orkestrator!.invoke;
  window.orkestrator!.invoke = async <T,>(command: string, args?: Record<string, unknown>) =>
    command === "get_pane_layout"
      ? ({
          version: 1,
          environmentId: args?.environmentId,
          containerId: null,
          activePaneId: ROOT.id,
          root: ROOT,
          updatedAt: "2026-12-22T00:00:00Z",
          revision: 1,
        } as T)
      : answer<T>(command, args);
  appCommandStore(paneLayoutStore)
    .getState()
    .finishHydration("p-env-1", { activePaneId: ROOT.id, containerId: null, root: ROOT });
}

function Shown() {
  const selection = useWindowSelection();
  // The fixture never connects, so this machine's scope keeps its provisional ID.
  const local = selection?.nodeId === getWindowScope().commandScope().nodeId;
  const localTab = usePaneLayoutStore((state) => state.getActivePane("p-env-1")?.activeTabId);
  const work = useRemoteWorkspaceStore((state) =>
    selection ? state.requests[selection.nodeId]?.request.workTarget : undefined,
  );
  const tab =
    local && selection?.environmentId === "p-env-1"
      ? localTab
      : work && "tabId" in work
        ? work.tabId
        : undefined;
  return (
    <output aria-label="Shown environment" className="text-xs text-muted-foreground">
      {selection?.environmentId
        ? [local ? "this machine" : selection.nodeId, selection.environmentId, tab]
            .filter(Boolean)
            .join(" / ")
        : "none"}
    </output>
  );
}

function Transcript() {
  useState(install);
  return (
    <section aria-label="Transcript" className="min-w-0 flex-1 overflow-auto p-4">
      <NativeMessage
        assistantLabel="Orkestrator"
        message={{
          id: "links",
          role: "assistant",
          content: REPLY,
          createdAt: "2026-12-22T12:00:00Z",
          parts: [{ type: "text", content: REPLY }],
        }}
      />
      <Shown />
    </section>
  );
}

export function EnvironmentLinksFixture() {
  return (
    <div className="flex h-screen bg-background text-foreground">
      <div className="hidden w-[300px] shrink-0 overflow-hidden border-r border-border md:block [&_[data-testid=sidebar-writes]]:sr-only">
        <SidebarDragFixture />
      </div>
      <Transcript />
      <Toaster />
    </div>
  );
}
