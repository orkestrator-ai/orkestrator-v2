import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { portalStore } from "@/lib/portal/portal-store";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { filesPanelStore } from "@/stores/filesPanelStore";
import {
  cleanupNodeScopes,
  FakeNodeClient,
  renderInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";
import { AlertsView, cancelPendingAlertNavigation } from "./AlertsView";
import { AlertsButton } from "./LazyFilesPanel";

const leaf = "bk_leaf" as BackendId;
const alerts = useAlertsStore.getState;
const originalMatchMedia = window.matchMedia;

function setMobileViewport(matches: boolean) {
  window.matchMedia = (query) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => true,
  });
}

function setLeafAvailable(available: boolean) {
  act(() =>
    portalStore.store.setState({
      selfId: "bk_self" as BackendId,
      nodes: [{ nodeId: leaf, name: "Build machine", available } as never],
    }),
  );
}

const remoteError: AlertSource = {
  nodeId: leaf,
  machine: "Build machine",
  title: "Agent turn failed",
  subtitle: "app · feature",
  target: {
    kind: "error",
    projectId: "p",
    environmentId: "e",
    tabId: "worker",
    failureAt: "2026-12-18T10:00:00Z",
    cause: "turn",
  },
};

beforeEach(() => {
  useAlertsStore.getState().reconcile(() => false, [remoteError]);
  useAlertsStore.getState().setReady();
});

afterEach(() => {
  cleanupNodeScopes();
  cleanup();
  cancelPendingAlertNavigation();
  window.matchMedia = originalMatchMedia;
  useAlertsStore.setState({ rows: [], unread: 0, ready: false });
  useAlertsStore.persist.clearStorage();
  useRemoteWorkspaceStore.getState().showLocal();
  useFilesPanelChromeStore.getState().closePanel();
  portalStore.store.setState({ selfId: null, nodes: [] });
});

test("an alert on an unavailable machine stays unread until it can be opened", () => {
  setMobileViewport(false);
  setLeafAvailable(false);
  renderInAppCommandScope(<AlertsView />);
  fireEvent.click(screen.getByText("Agent turn failed"));
  expect(alerts().unread).toBe(1);
  expect(useRemoteWorkspaceStore.getState().requests[leaf]).toBeUndefined();

  setLeafAvailable(true);
  fireEvent.click(screen.getByText("Agent turn failed"));
  expect(useRemoteWorkspaceStore.getState().requests[leaf]?.request.workTarget).toMatchObject({
    environmentId: "e",
    tabId: "worker",
  });
  expect(alerts().unread).toBe(0);
});

test("on mobile a row click closes the panel it was opened from", () => {
  setMobileViewport(true);
  setLeafAvailable(true);
  act(() => useFilesPanelChromeStore.getState().openPanel());
  renderInAppCommandScope(<AlertsView />);
  fireEvent.click(screen.getByText("Agent turn failed"));
  expect(useFilesPanelChromeStore.getState().isOpen).toBe(false);
  expect(alerts().unread).toBe(0);
});

test("the mobile Alerts tool in a leaf's workspace opens that workspace's panel on Alerts", () => {
  const { scope } = renderInNodeScope(<AlertsButton mobile />, {
    role: "leaf",
    client: new FakeNodeClient({ nodeId: "bk_leaf_scope" as BackendId }),
  });
  const button = screen.getByRole("button", { name: "Alerts, 1 unread" });
  expect(button.textContent).toBe("Alerts1");
  fireEvent.click(button);
  expect(scope.role).toBe("leaf");
  expect(scope.store(filesPanelStore).getState().activeTab).toBe("alerts");
  expect(useFilesPanelChromeStore.getState().isOpen).toBe(true);
  expect(alerts().unread).toBe(1);
});
