import { afterEach, beforeEach, expect, test } from "bun:test";
import { environmentKey, type BackendId } from "@orkestrator/protocol/federation";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";
import { environmentStore } from "@/stores/environmentStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores/uiStore";
import { appCommandStore } from "@/test/app-command-store";
import type { Environment } from "@/types";
import { claimAttentionNotification, startAttentionReports } from "./window-attention-report";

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
  expect(await claimAttentionNotification("event", null)).toBe(true);
});

test("a claim that cannot be answered shows the notification rather than losing it", async () => {
  window.orkestrator = {
    ...originalApi,
    window: { claimNotification: () => Promise.reject(new Error("gone")) },
  } as unknown as typeof window.orkestrator;
  expect(await claimAttentionNotification("event", "key")).toBe(true);
});
