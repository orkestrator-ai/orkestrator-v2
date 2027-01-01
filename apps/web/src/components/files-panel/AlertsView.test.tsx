import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { portalStore } from "@/lib/portal/portal-store";
import { useAlertsFilterStore } from "@/stores/alertsFilterStore";
import { UNREAD_ATTENTION, useAlertsStore, type AlertSource } from "@/stores/alertsStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { filesPanelStore } from "@/stores/filesPanelStore";
import {
  cleanupNodeScopes,
  FakeNodeClient,
  renderInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";
import { cancelPendingAlertNavigation } from "@/lib/alert-navigation";
import { AlertsView } from "./AlertsView";
import { AlertsButton } from "./LazyFilesPanel";

const ALL_READ = {
  environments: { loading: false, failed: [], partial: [] },
  accounts: { loading: false, failed: [] },
  unavailable: [],
};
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
  title: "Agent failed",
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
  useAlertsStore.getState().setReads(ALL_READ);
});

afterEach(() => {
  cleanupNodeScopes();
  cleanup();
  cancelPendingAlertNavigation();
  window.matchMedia = originalMatchMedia;
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  useAlertsStore.persist.clearStorage();
  useAlertsFilterStore.setState(useAlertsFilterStore.getInitialState(), true);
  useAlertsFilterStore.persist.clearStorage();
  useRemoteWorkspaceStore.getState().showLocal();
  useFilesPanelChromeStore.getState().closePanel();
  portalStore.store.setState({ selfId: null, nodes: [] });
});

test("an alert on an unavailable machine stays unread until it can be opened", () => {
  setMobileViewport(false);
  setLeafAvailable(false);
  renderInAppCommandScope(<AlertsView />);
  fireEvent.click(screen.getByText("Agent failed"));
  expect(alerts().counts["needs-you"]).toBe(1);
  expect(useRemoteWorkspaceStore.getState().requests[leaf]).toBeUndefined();

  setLeafAvailable(true);
  fireEvent.click(screen.getByText("Agent failed"));
  expect(useRemoteWorkspaceStore.getState().requests[leaf]?.request.workTarget).toMatchObject({
    type: "failure",
    environmentId: "e",
    failures: [{ tabId: "worker" }],
  });
  expect(alerts().counts["needs-you"]).toBe(0);
});

test("a stopped coordinator opens its project's coordinator on its machine", () => {
  setMobileViewport(false);
  setLeafAvailable(true);
  alerts().reconcile(
    () => true,
    [
      {
        nodeId: leaf,
        machine: "Build machine",
        title: "Coordinator stopped: no new work",
        subtitle: "app",
        target: { kind: "coordinator", projectId: "p", stoppedAt: "2027-01-01T03:00:00.000Z" },
      },
    ],
  );
  renderInAppCommandScope(<AlertsView />);
  fireEvent.click(screen.getByText("Coordinator stopped: no new work"));
  expect(useRemoteWorkspaceStore.getState().requests[leaf]?.request).toMatchObject({
    projectId: "p",
    boardTab: "coordinator",
  });
  expect(alerts().counts["needs-you"]).toBe(0);
});

test("on mobile a row click closes the panel it was opened from", () => {
  setMobileViewport(true);
  setLeafAvailable(true);
  act(() => useFilesPanelChromeStore.getState().openPanel());
  renderInAppCommandScope(<AlertsView />);
  fireEvent.click(screen.getByText("Agent failed"));
  expect(useFilesPanelChromeStore.getState().isOpen).toBe(false);
  expect(alerts().counts["needs-you"]).toBe(0);
});

test("the mobile Alerts tool in a leaf's workspace opens that workspace's panel on Alerts", () => {
  const { scope } = renderInNodeScope(<AlertsButton mobile />, {
    role: "leaf",
    client: new FakeNodeClient({ nodeId: "bk_leaf_scope" as BackendId }),
  });
  const button = screen.getByRole("button", { name: "Alerts, 1 needs you" });
  expect(button.textContent).toBe("Alerts1");
  fireEvent.click(button);
  expect(scope.role).toBe("leaf");
  expect(scope.store(filesPanelStore).getState().activeTab).toBe("alerts");
  expect(useFilesPanelChromeStore.getState().isOpen).toBe(true);
  expect(alerts().counts["needs-you"]).toBe(1);
});

const source = (kind: "question" | "finished", environmentId: string): AlertSource => ({
  nodeId: null,
  title: kind === "question" ? "Question awaiting an answer" : "Agent finished",
  subtitle: `app · ${environmentId}`,
  target: { kind, projectId: "p", environmentId, tabId: "worker" },
});
const account: AlertSource = {
  nodeId: null,
  title: "Sign in again",
  subtitle: "Codex · Work",
  target: { kind: "account", platform: "codex", accountId: "work" },
};
const filterNames = () =>
  within(screen.getByRole("group", { name: "Filter alerts" }))
    .getAllByRole("button")
    .map((button) => button.textContent);
const choose = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));

test("the filter counts each kind, opens on Needs you and remembers the last choice", async () => {
  setMobileViewport(false);
  alerts().reconcile(
    () => false,
    [source("question", "a"), source("question", "b"), source("finished", "c"), account],
  );
  const view = renderInAppCommandScope(<AlertsView />);
  expect(filterNames()).toEqual([
    "Needs you 4",
    "Questions 2",
    "Failures 1",
    "Accounts 1",
    "Automations 0",
    "Finished 1",
  ]);
  expect(screen.getByRole("button", { name: "Needs you 4" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
  expect(screen.queryByText("Agent finished") === null).toBe(true);
  expect(screen.getByText("Sign in again")).toBeDefined();
  choose("Finished");
  expect(screen.getByText("Agent finished")).toBeDefined();
  expect(screen.queryByText("Sign in again") === null).toBe(true);
  view.unmount();
  // A restart reads the choice back from storage.
  const key = useAlertsFilterStore.persist.getOptions().name!;
  const saved = localStorage.getItem(key)!;
  useAlertsFilterStore.setState(useAlertsFilterStore.getInitialState(), true);
  localStorage.setItem(key, saved);
  await useAlertsFilterStore.persist.rehydrate();
  renderInAppCommandScope(<AlertsView />);
  expect(screen.getByRole("button", { name: "Finished 1" }).getAttribute("aria-pressed")).toBe(
    "true",
  );
});

test("an empty filter names its kind, and loading or failed reads never look empty", () => {
  setMobileViewport(false);
  act(() => alerts().remove(alerts().rows[0]!.id));
  renderInAppCommandScope(<AlertsView />);
  for (const [filter, text] of [
    ["Needs you", "Nothing needs you"],
    ["Questions", "No open questions"],
    ["Failures", "No failures"],
    ["Accounts", "No accounts need signing in"],
    ["Automations", "Nothing from your automations"],
    ["Finished", "No finished work to view"],
  ] as const) {
    act(() => alerts().setReads(ALL_READ));
    choose(filter);
    expect(screen.getByText(text)).toBeDefined();
    act(() => alerts().setReads(UNREAD_ATTENTION));
    expect(screen.queryByText(text) === null).toBe(true);
    expect(screen.getByRole("status", { name: "Loading alerts" })).toBeDefined();
    act(() =>
      alerts().setReads({
        environments: { loading: false, failed: ["app"], partial: [] },
        accounts: { loading: false, failed: ["this machine"] },
        automations: { loading: false, failed: ["this machine"] },
        deletions: { loading: false, failed: ["this machine"] },
        unavailable: [],
      }),
    );
    expect(screen.queryByText(text) === null).toBe(true);
    expect(screen.getByRole("alert")).toBeDefined();
  }
});

test("an account read that failed is not a doubt about questions", () => {
  setMobileViewport(false);
  act(() =>
    alerts().setReads({ ...ALL_READ, accounts: { loading: true, failed: ["this machine"] } }),
  );
  renderInAppCommandScope(<AlertsView />);
  choose("Questions");
  expect(screen.getByText("No open questions")).toBeDefined();
  expect(screen.queryByRole("alert") === null).toBe(true);
});

test("a machine that listed only some environments is named, and nothing reads as all clear", () => {
  setMobileViewport(false);
  act(() => {
    alerts().remove(alerts().rows[0]!.id);
    alerts().setReads({
      ...ALL_READ,
      environments: { loading: false, failed: [], partial: ["Build machine"] },
    });
  });
  renderInAppCommandScope(<AlertsView />);
  expect(screen.queryByText("Nothing needs you") === null).toBe(true);
  expect(screen.getByText(/Build machine/)).toBeDefined();
  // Which accounts are signed in does not depend on the environments listed.
  choose("Accounts");
  expect(screen.getByText("No accounts need signing in")).toBeDefined();
});

test("an open question has no way off the list but an answer", () => {
  setMobileViewport(false);
  alerts().reconcile(() => false, [source("question", "a")]);
  renderInAppCommandScope(<AlertsView />);
  fireEvent.contextMenu(screen.getByText("Question awaiting an answer"));
  expect(screen.getByText("Question awaiting an answer")).toBeDefined();
  fireEvent.contextMenu(screen.getByText("Agent failed"));
  expect(screen.queryByText("Agent failed") === null).toBe(true);
  expect(alerts().counts["needs-you"]).toBe(1);
});
