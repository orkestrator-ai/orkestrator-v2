import { afterEach, beforeEach, expect, test } from "bun:test";
import { environmentKey, type BackendId } from "@orkestrator/protocol/federation";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";
import { environmentStore } from "@/stores/environmentStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import type { Environment } from "@/types";
import {
  claimAttentionNotification,
  MAX_REPORTED_ENVIRONMENTS,
  MAX_SHARED_DECISIONS,
  startAttentionReports,
} from "./window-attention-report";

const self = "bk_self" as BackendId;
const leaf = "bk_leaf" as BackendId;
const key = (backendId: BackendId, environmentId: string) =>
  environmentKey({ backendId, environmentId });
const source = (
  nodeId: BackendId | null,
  environmentId: string,
  kind: "question" | "error" | "finished",
  tabId = "tab",
): AlertSource => ({
  nodeId,
  title: kind,
  subtitle: "",
  target: { kind, projectId: "p", environmentId, tabId },
});
const originalApi = window.orkestrator;
const hasFocus = Object.getOwnPropertyDescriptor(document, "hasFocus");
let reports: { environments: string[]; viewing: string | null }[] = [];
let stop: () => void = () => undefined;
const leafScopes: NodeScope[] = [];

type Decision = { key: string; removed: boolean };
/** The desktop app as another window sees it: what this one shares, and what it is told. */
function desktopApp(overrides: Record<string, unknown>) {
  window.orkestrator = {
    ...originalApi,
    window: { ...window.orkestrator?.window, ...overrides },
  } as typeof window.orkestrator;
}
/** Lets a rejected send reach its handler. */
const settled = async () => {
  for (let turn = 0; turn < 5; turn++) await Promise.resolve();
};

function focus(focused: boolean) {
  Object.defineProperty(document, "hasFocus", { configurable: true, value: () => focused });
  window.dispatchEvent(new Event(focused ? "focus" : "blur"));
}

beforeEach(() => {
  reports = [];
  window.orkestrator = {
    ...originalApi,
    window: {
      ...originalApi?.window,
      reportAttention: async (report: (typeof reports)[number]) => {
        reports.push(report);
      },
    },
  } as typeof window.orkestrator;
  portalStore.store.setState({ selfId: self });
  focus(false);
});
afterEach(() => {
  stop();
  stop = () => undefined;
  for (const scope of leafScopes.splice(0)) scope.dispose();
  window.orkestrator = originalApi;
  if (hasFocus) Object.defineProperty(document, "hasFocus", hasFocus);
  else delete (document as unknown as { hasFocus?: unknown }).hasFocus;
  portalStore.store.setState({ selfId: null, nodes: [] });
  useRemoteWorkspaceStore.getState().showLocal();
  appCommandStore(uiStore).setState({ selectedEnvironmentId: null });
  appCommandStore(environmentStore).setState({ environments: [] });
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  useAlertsStore.persist.clearStorage();
});

test("reports each environment that needs the user once, on every machine, until none does", () => {
  stop = startAttentionReports(getWindowScope());
  expect(reports).toEqual([{ environments: [], viewing: null }]);
  const { reconcile } = useAlertsStore.getState();
  reconcile(
    () => true,
    [
      source(null, "a", "question", "one"),
      source(null, "a", "question", "two"),
      source(null, "b", "error"),
      source(leaf, "a", "error"),
      source(null, "c", "finished"),
    ],
  );
  expect(reports.at(-1)?.environments).toEqual([key(leaf, "a"), key(self, "a"), key(self, "b")]);
  // Opening the questions does not answer them.
  for (const row of useAlertsStore.getState().rows) useAlertsStore.getState().markRead(row.id);
  expect(reports.at(-1)?.environments).toEqual([key(self, "a")]);
  reconcile(() => true, [source(null, "c", "finished")]);
  expect(reports.at(-1)?.environments).toEqual([]);
  stop();
  const sent = reports.length;
  reconcile(() => true, [source(null, "b", "error")]);
  expect(reports).toHaveLength(sent);
});

test("reports the environment being looked at only while the window has focus", () => {
  appCommandStore(environmentStore).setState({
    environments: [{ id: "home", projectId: "p", projectHome: true } as Environment],
  });
  stop = startAttentionReports(getWindowScope());
  appCommandStore(uiStore).setState({ selectedEnvironmentId: "a" });
  expect(reports.at(-1)?.viewing).toBe(null);
  focus(true);
  expect(reports.at(-1)?.viewing).toBe(key(self, "a"));
  // A project home is on screen only on its Home tab.
  appCommandStore(uiStore).setState({
    selectedEnvironmentId: "home",
    projectBoardTab: "coordinator",
  });
  expect(reports.at(-1)?.viewing).toBe(null);
  appCommandStore(uiStore).setState({ projectBoardTab: "home" });
  expect(reports.at(-1)?.viewing).toBe(key(self, "home"));
  focus(false);
  expect(reports.at(-1)?.viewing).toBe(null);
});

test("a client without the desktop app reports nothing and notifies for itself", async () => {
  window.orkestrator = originalApi;
  stop = startAttentionReports(getWindowScope());
  expect(reports).toEqual([]);
  expect(await claimAttentionNotification("event", "key")).toBe(true);
});

test("a claim that cannot be answered shows the notification rather than losing it", async () => {
  window.orkestrator = {
    ...originalApi,
    window: { claimNotification: () => Promise.reject(new Error("gone")) },
  } as unknown as typeof window.orkestrator;
  expect(await claimAttentionNotification("event", "key")).toBe(true);
});

test("a selection restored before its record loads is judged again once it has", () => {
  focus(true);
  stop = startAttentionReports(getWindowScope());
  appCommandStore(uiStore).setState({
    selectedEnvironmentId: "home",
    projectBoardTab: "coordinator",
  });
  expect(reports.at(-1)?.viewing).toBe(key(self, "home"));
  // Only its record says this is a project home, which the coordinator page hides.
  appCommandStore(environmentStore).setState({
    environments: [{ id: "home", projectId: "p", projectHome: true } as Environment],
  });
  expect(reports.at(-1)?.viewing).toBe(null);
  appCommandStore(uiStore).setState({ projectBoardTab: "home" });
  expect(reports.at(-1)?.viewing).toBe(key(self, "home"));
});

test("a leaf's own Home and coordinator switches change what is being looked at", () => {
  focus(true);
  stop = startAttentionReports(getWindowScope());
  const scope = getWindowScope().open({
    role: "leaf",
    client: new FakeNodeClient({ nodeId: leaf }),
    tier: "live",
  });
  leafScopes.push(scope);
  scope.store(environmentStore).setState({
    environments: [{ id: "home", projectId: "p", projectHome: true } as Environment],
  });
  scope.store(uiStore).setState({ projectBoardTab: "home" });
  getWindowScope().select({ nodeId: leaf, projectId: "p", environmentId: "home" });
  useRemoteWorkspaceStore.setState({
    openNodes: [leaf],
    active: { nodeId: leaf, projectId: "p", environmentId: "home" },
  });
  expect(reports.at(-1)?.viewing).toBe(key(leaf, "home"));
  scope.store(uiStore).setState({ projectBoardTab: "coordinator" });
  expect(reports.at(-1)?.viewing).toBe(null);
  scope.store(uiStore).setState({ projectBoardTab: "home" });
  expect(reports.at(-1)?.viewing).toBe(key(leaf, "home"));
  useRemoteWorkspaceStore.getState().showLocal();
  getWindowScope().select(null);
  // A leaf no longer shown has no say.
  const sent = reports.length;
  scope.store(uiStore).setState({ projectBoardTab: "coordinator" });
  expect(reports).toHaveLength(sent);
});

test("a report the desktop app refused is sent again with the next change", async () => {
  let refuse = true;
  desktopApp({
    reportAttention: async (report: (typeof reports)[number]) => {
      reports.push(report);
      if (refuse) throw new Error("refused");
    },
  });
  stop = startAttentionReports(getWindowScope());
  await settled();
  expect(reports).toHaveLength(1);
  refuse = false;
  portalStore.store.setState({ loaded: true });
  await settled();
  expect(reports).toEqual([reports[0]!, reports[0]!]);
  portalStore.store.setState({ loaded: false });
  await settled();
  expect(reports).toHaveLength(2);
});

test("a report never exceeds what the desktop app accepts, so it is not refused whole", () => {
  stop = startAttentionReports(getWindowScope());
  const rows = Array.from({ length: MAX_REPORTED_ENVIRONMENTS + 1 }, (_, index) => ({
    ...source(null, String(index), "question"),
    id: String(index),
    at: 1,
    read: false,
    active: true,
    removed: false,
  }));
  useAlertsStore.setState({ rows });
  expect(reports.at(-1)?.environments).toHaveLength(MAX_REPORTED_ENVIRONMENTS);
});

test("what another window settled is settled here, and an alert heard of later too", () => {
  const shared: Decision[][] = [];
  let tell: (decisions: Decision[]) => void = () => undefined;
  let listening = true;
  desktopApp({
    shareAttentionDecisions: async (decisions: Decision[]) => void shared.push(decisions),
    onAttentionDecisions: (listener: typeof tell) => {
      tell = listener;
      return () => {
        listening = false;
      };
    },
  });
  stop = startAttentionReports(getWindowScope());
  const { reconcile } = useAlertsStore.getState();
  const failure = (environmentId: string): AlertSource => ({
    ...source(null, environmentId, "error"),
    target: {
      kind: "error",
      projectId: "p",
      environmentId,
      tabId: "tab",
      failureAt: "2026-12-20T10:00:00.000Z",
      cause: "turn",
    },
  });
  reconcile(() => true, [failure("a")]);
  useAlertsStore.getState().markRead(useAlertsStore.getState().rows[0]!.id);
  const read = shared.at(-1)!;
  expect(read).toEqual([{ key: expect.any(String), removed: false }]);
  expect(read[0]!.key).toContain(self);
  // The same key for another environment stands for the other window's decision.
  tell([{ key: read[0]!.key.replace('"a\\"', '"b\\"'), removed: true }]);
  expect(reports.at(-1)?.environments).toEqual([]);
  reconcile(() => true, [failure("a"), failure("b"), failure("c")]);
  expect(reports.at(-1)?.environments).toEqual([key(self, "c")]);
  expect(shared.every((decisions) => decisions.length <= MAX_SHARED_DECISIONS)).toBe(true);
  stop();
  expect(listening).toBe(false);
});
