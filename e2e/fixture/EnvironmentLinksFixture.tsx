import { useState } from "react";
import { formatEnvironmentLink } from "@orkestrator/protocol/environment-links";
import type { BackendId } from "@orkestrator/protocol/federation";
import { NativeMessage } from "../../apps/web/src/components/chat/NativeMessage";
import { NodeWorkspaceHost } from "../../apps/web/src/components/federation/NodeWorkspaceHost";
import { Toaster } from "../../apps/web/src/components/ui/sonner";
import { getWindowScope } from "../../apps/web/src/lib/node-scope/app-window-scope";
import type { NodeScope } from "../../apps/web/src/lib/node-scope/node-scope";
import { NodeScopeProvider } from "../../apps/web/src/lib/node-scope/providers";
import { paneLayoutStore, usePaneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import { uiStore } from "../../apps/web/src/stores/uiStore";
import { useWindowSelection } from "../../apps/web/src/stores/windowSelectionStore";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";
import { clientEnvironmentFixture } from "../../apps/web/src/test/environments-results";
import { FakeNodeClient } from "../../apps/web/src/test/render-in-node-scope";
import { SidebarDragFixture } from "../../apps/web/src/test/SidebarDragFixture";

/**
 * A coordinator's reply that links environments on this machine and two
 * others, beside the sidebar's cross-machine fixture
 * (`/environment-links?cross-machine`), whose rows show what a click opened.
 * "Remote" has its real workspace host on a fake node, so its links open as the
 * app opens them; the other machines have none.
 */

const REMOTE = "bk_remote" as BackendId;
/** On this machine's summary of Remote, and gone when Remote itself is asked. */
const JUST_DELETED = "remote-env";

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
- The [remote draft](${link("bk_remote", "r-env", "draft")}) was closed there.
- [remote-fix](${link("bk_remote", JUST_DELETED)}) was deleted a moment ago.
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

const savedLayout = (environmentId: unknown) => ({
  version: 1,
  environmentId,
  containerId: null,
  activePaneId: ROOT.id,
  root: ROOT,
  updatedAt: "2026-12-22T00:00:00Z",
  revision: 1,
});
const restoredLayout = { activePaneId: ROOT.id, containerId: null, root: ROOT };

/** The sidebar fixture answers the reads; this adds the local environment's saved tabs. */
function install() {
  const answer = window.orkestrator!.invoke;
  window.orkestrator!.invoke = async <T,>(command: string, args?: Record<string, unknown>) =>
    command === "get_pane_layout"
      ? (savedLayout(args?.environmentId) as T)
      : answer<T>(command, args);
  appCommandStore(paneLayoutStore).getState().finishHydration("p-env-1", restoredLayout);
}

/** Remote's scope, whose tabs load a moment after its environment is shown. */
function openRemote(): NodeScope {
  const windowScope = getWindowScope();
  const open = windowScope.get(REMOTE);
  if (open) return open;
  const environments = [
    clientEnvironmentFixture({ id: "r-env", projectId: "r", name: "remote-feature" }),
  ];
  const client = new FakeNodeClient({
    nodeId: REMOTE,
    invoke: {
      get_projects: [{ id: "r", name: "r", localPath: "/r", order: 0 }],
      get_environments: environments,
      get_environment_snapshots: environments,
      get_pane_layout: (args: Readonly<Record<string, unknown>>) => savedLayout(args.environmentId),
    },
  });
  const scope = windowScope.open({ role: "leaf", client });
  let restoring = false;
  scope.store(uiStore).subscribe(({ selectedEnvironmentId }) => {
    if (selectedEnvironmentId !== "r-env" || restoring) return;
    restoring = true;
    setTimeout(
      () => scope.store(paneLayoutStore).getState().finishHydration("r-env", restoredLayout),
      200,
    );
  });
  return scope;
}

/**
 * Opened when this lazily loaded module evaluates, outside any render, since
 * opening a scope notifies the window's providers.
 */
const remoteScope = openRemote();

/** The environment the window shows and the tab its own machine's layout has in front. */
function Shown({ environmentId }: { environmentId: string }) {
  const selection = useWindowSelection();
  const tab = usePaneLayoutStore((state) => state.getActivePane(environmentId)?.activeTabId);
  // The fixture never connects, so this machine's scope keeps its provisional ID.
  const local = selection?.nodeId === getWindowScope().commandScope().nodeId;
  return (
    <output aria-label="Shown environment" className="text-xs text-muted-foreground">
      {selection?.environmentId
        ? [
            local ? "this machine" : selection.nodeId,
            selection.environmentId,
            selection.environmentId === environmentId ? tab : undefined,
          ]
            .filter(Boolean)
            .join(" / ")
        : "none"}
    </output>
  );
}

function ShownWorkspace() {
  return useWindowSelection()?.nodeId === REMOTE ? (
    <NodeScopeProvider scope={remoteScope}>
      <Shown environmentId="r-env" />
    </NodeScopeProvider>
  ) : (
    <Shown environmentId="p-env-1" />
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
      <ShownWorkspace />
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
      <NodeScopeProvider scope={remoteScope}>
        <NodeWorkspaceHost />
      </NodeScopeProvider>
      <Toaster />
    </div>
  );
}
