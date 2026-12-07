import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act, cleanup, screen } from "@testing-library/react";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { commandTerminalPortalNodeId, useTerminalPortalStore } from "@/stores/terminalPortalStore";
import * as realLoaders from "@/lib/lazy-view-loaders";
import { appCommandStore } from "@/test/app-command-store";

// Plan item 1001 (LZ-4): while the host's code loads, a pane showing a
// terminal tab gets terminal outlines, not an empty area.
const state = appCommandStore(paneLayoutStore).getState();
const snapshot = { ...realLoaders };
const pendingImport = mock(() => new Promise<never>(() => undefined));
mock.module("@/lib/lazy-view-loaders", () => ({
  ...snapshot,
  loadTerminalPortalHost: pendingImport,
}));
const { LazyTerminalPortalHost } = await import("./LazyTerminalPortalHost");
afterAll(() => mock.module("@/lib/lazy-view-loaders", () => snapshot));
afterEach(() => {
  cleanup();
  appCommandStore(paneLayoutStore).setState(state, true);
});

test("a pane whose selected tab is a terminal shows terminal outlines while the host loads", () => {
  appCommandStore(paneLayoutStore).setState({
    environments: new Map([
      [
        "env",
        {
          root: {
            kind: "split",
            id: "split",
            direction: "horizontal",
            sizes: [50, 50],
            children: [
              {
                kind: "leaf",
                id: "terminal-pane",
                tabs: [{ id: "shell", type: "plain" }],
                activeTabId: "shell",
              },
              {
                kind: "leaf",
                id: "agent-pane",
                tabs: [
                  { id: "agent", type: "agent-native" },
                  { id: "other-shell", type: "plain" },
                ],
                activeTabId: "agent",
              },
            ],
          },
          activePaneId: "terminal-pane",
        } as never,
      ],
    ]),
  });
  const terminalHost = document.createElement("div");
  const agentHost = document.createElement("div");
  document.body.append(terminalHost, agentHost);
  const nodeId = commandTerminalPortalNodeId();
  const { registerPaneHost, unregisterPaneHost } = useTerminalPortalStore.getState();
  act(() => {
    registerPaneHost(nodeId, "env", "terminal-pane", terminalHost);
    registerPaneHost(nodeId, "env", "agent-pane", agentHost);
  });
  try {
    renderInAppCommandScope(<LazyTerminalPortalHost environmentId="env" containerId={null} />);
    expect(pendingImport).toHaveBeenCalled();
    const shimmer = screen.getByTestId("tab-launch-shimmer");
    expect(shimmer.dataset.surface).toBe("terminal");
    expect(terminalHost.contains(shimmer)).toBe(true);
    // The pane showing an agent tab is left to that tab.
    expect(agentHost.childElementCount).toBe(0);
  } finally {
    act(() => {
      unregisterPaneHost(nodeId, "env", "terminal-pane");
      unregisterPaneHost(nodeId, "env", "agent-pane");
    });
    terminalHost.remove();
    agentHost.remove();
  }
});
