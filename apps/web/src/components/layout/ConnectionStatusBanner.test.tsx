import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { FederationProvider } from "@/components/federation/FederationProvider";
import { invoke as nativeInvoke } from "@/lib/native/backend";
import { portalStore } from "@/lib/portal/portal-store";
import type { BackendId } from "@orkestrator/protocol/federation";
import { getWindowScope, resetWindowScopeForTests } from "@/lib/node-scope/app-window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { installFakeReadCoordinator } from "@/lib/testing/read-coordinator";
import {
  resetTransportConnectivityForTests,
  setTransportDisconnected,
} from "@/lib/transport-connectivity";
import { ConnectionStatusBanner } from "./ConnectionStatusBanner";

const invokeMock = nativeInvoke as ReturnType<typeof mock>;

const wait = (ms: number) => act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

beforeEach(() => {
  installFakeReadCoordinator();
  resetTransportConnectivityForTests();
});

afterEach(() => {
  cleanup();
  resetTransportConnectivityForTests();
  resetReadCoordinatorForTests();
  resetWindowScopeForTests();
});

describe("ConnectionStatusBanner", () => {
  test("stays hidden while connected", () => {
    render(<ConnectionStatusBanner delayMs={0} />);
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);
  });

  test("follows the visible workspace, even when a hidden outage started first", async () => {
    const windowScope = getWindowScope();
    const leaf = windowScope.open({
      role: "leaf",
      client: new FakeNodeClient({ nodeId: "bk_leaf" as BackendId }),
    });
    render(<ConnectionStatusBanner delayMs={0} />);
    act(() => setTransportDisconnected("gateway-event-stream", true, leaf));
    await wait(0);
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);

    // The aggregate stays disconnected throughout, including the command node's recovery.
    act(() => setTransportDisconnected("desktop-connection", true));
    await wait(0);
    expect(screen.getByRole("status").textContent).toContain("Reconnecting live updates");
    act(() => setTransportDisconnected("desktop-connection", false));
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);

    act(() => windowScope.select({ nodeId: leaf.nodeId, projectId: "p", environmentId: "e" }));
    await wait(0);
    expect(screen.getByTestId("connection-status-banner")).toBeTruthy();
    act(() => windowScope.select(null));
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);
    act(() => setTransportDisconnected("gateway-event-stream", false, leaf));
    act(() => windowScope.select({ nodeId: leaf.nodeId, projectId: "p", environmentId: "e" }));
    await wait(0);
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);
  });

  test("a blip that recovers within the delay never shows", async () => {
    render(<ConnectionStatusBanner delayMs={40} />);
    act(() => setTransportDisconnected("gateway-event-stream", true));
    await wait(10);
    act(() => setTransportDisconnected("gateway-event-stream", false));
    await wait(60);
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);
  });

  test("shows after the delay and clears as soon as the transport reconnects", async () => {
    render(<ConnectionStatusBanner delayMs={20} />);
    act(() => setTransportDisconnected("gateway-event-stream", true));
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);
    await wait(40);
    expect(screen.getByTestId("connection-status-banner").textContent).toContain(
      "last data received",
    );

    act(() => setTransportDisconnected("gateway-event-stream", false));
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);

    // A new outage waits out its own delay.
    act(() => setTransportDisconnected("desktop-connection", true));
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);
    await wait(40);
    expect(screen.getByTestId("connection-status-banner")).toBeTruthy();
  });
});

describe("ConnectionStatusBanner machine names", () => {
  const LEAF = "bk_leaf" as BackendId;

  beforeEach(() => {
    portalStore.store.setState({ selfId: null, status: null, nodes: [], loaded: false });
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case "get_node_status":
          return { nodeId: "bk_self", mode: "command", controllers: [] };
        case "get_node_summaries":
          return {
            selfId: "bk_self",
            nodes: [
              {
                nodeId: LEAF,
                view: {
                  nodeId: LEAF,
                  displayName: "Studio",
                  colorToken: "teal",
                  connection: { state: "connected", epoch: 1 },
                },
                projects: [],
                environments: [],
                truncated: false,
                freshness: "current",
                loadedAt: 1,
              },
            ],
          };
        case "get_backend_profile":
          return { revision: 1, displayName: "Desk", colorToken: "violet", updatedAt: "t" };
        case "get_portal_layout":
          return { revision: 1, machineOrder: [] };
        default:
          return undefined;
      }
    });
  });

  afterEach(() => {
    cleanup();
    portalStore.store.setState({ selfId: null, status: null, nodes: [], loaded: false });
    invokeMock.mockReset();
  });

  function renderBanner(props: { commandNoticeReplaced?: boolean } = {}) {
    return render(
      <FederationProvider>
        <ConnectionStatusBanner delayMs={0} {...props} />
      </FederationProvider>,
    );
  }

  test("names the shown leaf by its display name and this machine by its profile name", async () => {
    const windowScope = getWindowScope();
    const leaf = windowScope.open({ role: "leaf", client: new FakeNodeClient({ nodeId: LEAF }) });
    renderBanner();
    await waitFor(() => expect(portalStore.getState().nodes).toHaveLength(1));

    act(() => setTransportDisconnected("desktop-connection", true));
    await waitFor(() =>
      expect(screen.getByTestId("connection-status-banner").textContent).toContain(
        "Reconnecting live updates for Desk.",
      ),
    );
    act(() => setTransportDisconnected("desktop-connection", false));

    act(() => {
      setTransportDisconnected("gateway-event-stream", true, leaf);
      windowScope.select({ nodeId: LEAF, projectId: "p", environmentId: "e" });
    });
    await waitFor(() =>
      expect(screen.getByTestId("connection-status-banner").textContent).toContain(
        "Reconnecting live updates for Studio.",
      ),
    );
  });

  test("the Local backend's own alert replaces the notice for this machine only", async () => {
    const windowScope = getWindowScope();
    const leaf = windowScope.open({ role: "leaf", client: new FakeNodeClient({ nodeId: LEAF }) });
    renderBanner({ commandNoticeReplaced: true });
    await waitFor(() => expect(portalStore.getState().nodes).toHaveLength(1));

    act(() => {
      setTransportDisconnected("desktop-connection", true);
      setTransportDisconnected("gateway-event-stream", true, leaf);
    });
    await wait(10);
    expect(screen.queryByTestId("connection-status-banner") === null).toBe(true);

    act(() => windowScope.select({ nodeId: LEAF, projectId: "p", environmentId: "e" }));
    await waitFor(() =>
      expect(screen.getByTestId("connection-status-banner").textContent).toContain("Studio"),
    );
  });
});
