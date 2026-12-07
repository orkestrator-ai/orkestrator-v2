import { loadTerminalPortalHost } from "@/lib/lazy-view-loaders";
import { memo, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { LazyLoadBoundary, LazyLoadInlineErrorFallback } from "@/components/LazyLoadBoundary";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { TabLaunchShimmer } from "@/components/pane-layout/TabLaunchShimmer";
import { getAllLeaves, usePaneLayoutStore } from "@/stores/paneLayoutStore";
import {
  createPortalTargetKey,
  useTerminalPortalNodeId,
  useTerminalPortalStore,
} from "@/stores/terminalPortalStore";
import { isTerminalTab } from "./terminal-tab-types";

const LoadedTerminalPortalHost = lazyWithPreload(
  async () => (await loadTerminalPortalHost()).default,
);

/**
 * Fetches the terminal host's code (and xterm.js with it) without rendering
 * it: from the idle list after first paint (plan item 1001), so the first
 * terminal tab does not wait for it.
 */
export function preloadTerminalPortalHost(): Promise<unknown> {
  return LoadedTerminalPortalHost.preload();
}

const NO_PANES: readonly string[] = [];

/**
 * While the host's code loads, each pane whose selected tab is a terminal
 * shows terminal-shaped outlines where that terminal will appear, rather than
 * an empty area (plan item 1001, LZ-4).
 */
function TerminalHostLoadingFallback({ environmentId }: { environmentId: string }) {
  const nodeId = useTerminalPortalNodeId();
  const paneHosts = useTerminalPortalStore((state) => state.paneHosts);
  const paneIds = usePaneLayoutStore(
    useShallow((state) => {
      const root = state.environments.get(environmentId)?.root;
      if (!root) return NO_PANES;
      return getAllLeaves(root)
        .filter((leaf) =>
          leaf.tabs.some((tab) => tab.id === leaf.activeTabId && isTerminalTab(tab)),
        )
        .map((leaf) => leaf.id);
    }),
  );
  return paneIds.map((paneId) => {
    const target = paneHosts.get(createPortalTargetKey(nodeId, environmentId, paneId));
    return target ? createPortal(<TabLaunchShimmer surface="terminal" />, target, paneId) : null;
  });
}

/**
 * Loads `TerminalPortalHost`, and xterm.js with it, the first time this
 * environment has a terminal tab, so an environment with only agent tabs never
 * pays for it.
 *
 * The host then stays mounted when the last terminal tab goes away: it is what
 * disposes the terminals of removed tabs.
 */
export const LazyTerminalPortalHost = memo(function LazyTerminalPortalHost({
  containerId,
  environmentId,
}: {
  containerId: string | null;
  environmentId: string;
}) {
  const hasTerminalTab = usePaneLayoutStore((state) => {
    const root = state.environments.get(environmentId)?.root;
    return root ? getAllLeaves(root).some((leaf) => leaf.tabs.some(isTerminalTab)) : false;
  });
  const [needed, setNeeded] = useState(hasTerminalTab);
  if (hasTerminalTab && !needed) setNeeded(true);
  if (!needed) return null;
  return (
    <LazyLoadBoundary
      loadingFallback={<TerminalHostLoadingFallback environmentId={environmentId} />}
      renderError={(details) => <LazyLoadInlineErrorFallback {...details} />}
    >
      <LoadedTerminalPortalHost containerId={containerId} environmentId={environmentId} />
    </LazyLoadBoundary>
  );
});
