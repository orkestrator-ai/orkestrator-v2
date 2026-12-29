import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { uiStore } from "@/stores/uiStore";
import type { Environment, Project } from "@/types";
import { waitFor } from "@testing-library/react";
import { toNodeEnvironmentSummary } from "@orkestrator/protocol/node-summaries";
import {
  __testing,
  cancelNotificationWaits,
  notificationReady,
  desktopNotificationPermission,
  requestDesktopNotificationPermission,
  showAttentionDesktopNotification,
} from "./attention-desktop-notification";
import type { BackendId } from "@orkestrator/protocol/federation";
import { portalStore } from "@/lib/portal/portal-store";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { appCommandStore } from "@/test/app-command-store";

interface Shown {
  title: string;
  options: NotificationOptions;
  listeners: Map<string, () => void>;
  closed: boolean;
}

const shown: Shown[] = [];
let throwOnConstruct = false;
let requested = 0;

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static async requestPermission(): Promise<NotificationPermission> {
    requested += 1;
    FakeNotification.permission = "granted";
    return "granted";
  }
  private readonly record: Shown;
  constructor(title: string, options: NotificationOptions = {}) {
    if (throwOnConstruct) throw new TypeError("Illegal constructor");
    this.record = { title, options, listeners: new Map(), closed: false };
    shown.push(this.record);
  }
  addEventListener(event: string, listener: () => void) {
    this.record.listeners.set(event, listener);
  }
  close() {
    this.record.closed = true;
  }
}

const descriptor = Object.getOwnPropertyDescriptor(window, "Notification");
const question = {
  environmentId: "env-1",
  projectId: "project-1",
  reason: "agent_question" as const,
  occurredAt: "2026-12-20T10:00:00.000Z",
  silent: true,
};

beforeEach(() => {
  shown.length = 0;
  throwOnConstruct = false;
  requested = 0;
  FakeNotification.permission = "granted";
  __testing.reset();
  Object.defineProperty(window, "Notification", { configurable: true, value: FakeNotification });
  appCommandStore(environmentStore).setState({
    environments: [{ id: "env-1", projectId: "project-1", name: "fix-login" } as Environment],
  });
  appCommandStore(projectStore).setState({
    projects: [{ id: "project-1", name: "webapp" } as Project],
  });
  appCommandStore(uiStore).setState({ selectedEnvironmentId: null, selectedProjectId: null });
});

afterEach(() => {
  if (descriptor) Object.defineProperty(window, "Notification", descriptor);
  else delete (window as unknown as { Notification?: unknown }).Notification;
  appCommandStore(environmentStore).setState({ environments: [] });
  appCommandStore(projectStore).setState({ projects: [] });
  useAlertsStore.setState(useAlertsStore.getInitialState(), true);
  useAlertsStore.persist.clearStorage();
  portalStore.store.setState({ selfId: null, nodes: [] });
  useRemoteWorkspaceStore.getState().showLocal();
});

describe("failure and finished desktop notifications", () => {
  const panes = () => appCommandStore(paneLayoutStore);
  const layout = () =>
    panes()
      .getState()
      .finishHydration("env-1", {
        root: {
          kind: "leaf",
          id: "pane",
          activeTabId: "other",
          tabs: [
            { type: "agent-native", id: "other" },
            { type: "agent-native", id: "failed-tab" },
          ],
        },
        activePaneId: "pane",
        containerId: null,
      });
  const failure = { ...question, reason: "agent_failed" as const };
  const leaf = "bk_leaf" as BackendId;

  test("name only the project and environment, apart from an unanswered question", () => {
    showAttentionDesktopNotification(question);
    showAttentionDesktopNotification({ ...failure, tabId: "failed-tab" });
    showAttentionDesktopNotification({ ...question, reason: "agent_finished" });
    expect(shown.slice(1).map(({ title, options }) => [title, options.body, options.tag])).toEqual([
      ["Agent failed", "webapp · fix-login", "orkestrator-failure:env-1"],
      ["Agent finished", "webapp · fix-login", "orkestrator-finished:env-1"],
    ]);
  });

  const record = (overrides: Partial<Environment>) =>
    appCommandStore(environmentStore)
      .getState()
      .updateEnvironment("env-1", {
        hasUnreadWork: true,
        unreadReason: "agent_failed",
        ...overrides,
      });
  const buildFailure = (at: string) =>
    record({
      unreadEnvironmentReason: "agent_failed",
      unreadEnvironmentFailureAt: at,
      unreadEnvironmentFailureSource: "build-pipeline",
    });

  test("a failure no tab owns waits for the record that says a build failed", async () => {
    buildFailure("2026-12-20T09:00:00.000Z");
    let ready = false;
    const wait = notificationReady(failure).then(() => (ready = true));
    await Promise.resolve();
    // An earlier failure's record says nothing about this one.
    expect(ready).toBe(false);
    buildFailure(failure.occurredAt);
    await wait;
    showAttentionDesktopNotification(failure);
    expect(shown[0]!.title).toBe("Build failed");
  });

  test("a failure nobody attributed is not called an agent's, and its wait can be ended", async () => {
    const wait = notificationReady(failure);
    cancelNotificationWaits();
    await wait;
    showAttentionDesktopNotification(failure);
    expect(shown[0]!.title).toBe("Failed");
    // Nothing else waits.
    await notificationReady({ ...failure, tabId: "failed-tab" });
    await notificationReady(question);
    await notificationReady({ ...question, reason: "agent_finished" });
  });

  test("says why it failed, from the event or from the record", async () => {
    showAttentionDesktopNotification({
      ...failure,
      tabId: "failed-tab",
      failureReason: "authentication",
    });
    expect(shown[0]!.title).toBe("Agent failed: sign-in needed");
    buildFailure(failure.occurredAt);
    record({ unreadEnvironmentFailureReason: "tests-failed" });
    showAttentionDesktopNotification(failure);
    expect(shown[1]!.title).toBe("Build failed: tests failed");
    // A newer machine's code this version does not know adds nothing.
    showAttentionDesktopNotification({
      ...failure,
      tabId: "failed-tab",
      failureReason: "a-newer-code",
    });
    expect(shown[2]!.title).toBe("Agent failed");
  });

  test("one notification speaks for every agent an update cut off, and waits for no record", async () => {
    const cutOff = { ...failure, failureReason: "interrupted-update" };
    await notificationReady(cutOff);
    showAttentionDesktopNotification(cutOff);
    expect(shown[0]!.title).toBe("Interrupted by an app update");
    expect(shown[0]!.options.body).toBe(
      "webapp · fix-login: work may be unfinished. Other agents may have been cut off too.",
    );
  });

  test("another machine's build failure is read from its summary", () => {
    portalStore.store.setState({
      nodes: [
        {
          nodeId: leaf,
          available: true,
          projects: [],
          environments: [
            toNodeEnvironmentSummary(leaf, {
              id: "env-1",
              projectId: "project-1",
              hasUnreadWork: true,
              unreadReason: "agent_failed",
              unreadEnvironmentReason: "agent_failed",
              unreadEnvironmentFailureAt: failure.occurredAt,
              unreadEnvironmentFailureSource: "build-pipeline",
            }),
          ],
        },
      ] as never,
    });
    showAttentionDesktopNotification({
      ...failure,
      remote: { nodeId: leaf, label: "webapp · fix-login", home: false },
    });
    expect(shown[0]!.title).toBe("Build failed");
  });

  test("clicking opens the failed agent's tab", async () => {
    layout();
    showAttentionDesktopNotification({ ...failure, tabId: "failed-tab" });
    shown[0]!.listeners.get("click")!();
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    await waitFor(() => expect(activeTab()).toBe("failed-tab"));
  });

  const earlier = "2026-12-20T09:00:00.000Z";
  const listed = (
    kind: "error" | "finished",
    tabId: string | undefined,
    at: string,
    nodeId: BackendId | null = null,
  ): AlertSource => ({
    nodeId,
    title: "Agent",
    subtitle: "webapp · fix-login",
    target: {
      kind,
      projectId: "project-1",
      environmentId: "env-1",
      tabId,
      ...(kind === "error" ? { failureAt: at, cause: "turn" as const } : { finishedAt: at }),
    },
  });
  const list = (...sources: AlertSource[]) =>
    useAlertsStore.getState().reconcile(() => true, sources);
  const activeTab = () => panes().getState().findPaneWithTab("failed-tab", "env-1")?.activeTabId;

  test("an event that names no tab opens the one listed with its own time", async () => {
    layout();
    list(listed("error", "failed-tab", failure.occurredAt));
    showAttentionDesktopNotification(failure);
    expect(shown[0]!.title).toBe("Agent failed");
    shown[0]!.listeners.get("click")!();
    await waitFor(() => expect(activeTab()).toBe("failed-tab"));
  });

  test("a sibling's failure, or a summary not yet caught up, opens the environment and no tab", async () => {
    layout();
    list(listed("error", "failed-tab", earlier));
    showAttentionDesktopNotification(failure);
    shown[0]!.listeners.get("click")!();
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    expect(activeTab()).toBe("other");
    // The summary arrives before the next click on the same event.
    list(listed("error", "failed-tab", earlier), listed("error", "failed-tab", failure.occurredAt));
    showAttentionDesktopNotification(failure);
    shown[1]!.listeners.get("click")!();
    await waitFor(() => expect(activeTab()).toBe("failed-tab"));
  });

  test("a finish no tab owns opens its environment, here and on another machine", () => {
    layout();
    const done = { ...question, reason: "agent_finished" as const };
    list(
      listed("finished", "failed-tab", earlier),
      listed("finished", undefined, done.occurredAt),
      listed("finished", "failed-tab", earlier, leaf),
    );
    showAttentionDesktopNotification(done);
    shown[0]!.listeners.get("click")!();
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    expect(activeTab()).toBe("other");

    portalStore.store.setState({ selfId: "bk_self" as BackendId });
    showAttentionDesktopNotification({
      ...done,
      remote: { nodeId: leaf, label: "webapp · fix-login", home: false },
    });
    shown[1]!.listeners.get("click")!();
    const target = useRemoteWorkspaceStore.getState().requests["bk_leaf"]?.request.workTarget;
    expect(target).toMatchObject({ type: "worker-tab", environmentId: "env-1" });
    expect(target).not.toHaveProperty("tabId", "failed-tab");
  });

  test("another machine's failure opens there, at its tab", () => {
    showAttentionDesktopNotification({
      ...failure,
      tabId: "failed-tab",
      remote: { nodeId: "bk_leaf" as BackendId, label: "webapp · fix-login", home: false },
    });
    expect(shown[0]).toMatchObject({
      options: {
        body: "webapp · fix-login",
        tag: "orkestrator-failure:bk_leaf:env-1",
      },
    });
    portalStore.store.setState({ selfId: "bk_self" as BackendId });
    shown[0]!.listeners.get("click")!();
    expect(
      useRemoteWorkspaceStore.getState().requests["bk_leaf"]?.request.workTarget,
    ).toMatchObject({
      type: "failure",
      environmentId: "env-1",
      failures: [{ tabId: "failed-tab", at: failure.occurredAt }],
    });
  });
});

describe("question desktop notifications", () => {
  test("names the project and environment, nothing the agent wrote", () => {
    expect(showAttentionDesktopNotification(question)).toBe(true);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      title: "Agent asked a question",
      options: {
        body: "webapp · fix-login: waiting for your answer.",
        tag: "orkestrator-question:env-1",
        silent: true,
      },
    });
  });

  test("falls back to generic copy for an environment this client does not know", () => {
    showAttentionDesktopNotification({
      ...question,
      environmentId: "unknown",
      projectId: "elsewhere",
      reason: "agent_waiting",
    });
    expect(shown[0]?.title).toBe("Agent needs your input");
    expect(shown[0]?.options.body).toBe("An agent is waiting for your answer.");
  });

  test("shows nothing without permission or support, and survives a refusing constructor", () => {
    FakeNotification.permission = "denied";
    expect(showAttentionDesktopNotification(question)).toBe(false);
    FakeNotification.permission = "granted";
    throwOnConstruct = true;
    expect(showAttentionDesktopNotification(question)).toBe(false);
    delete (window as unknown as { Notification?: unknown }).Notification;
    expect(desktopNotificationPermission()).toBe("unsupported");
    expect(showAttentionDesktopNotification(question)).toBe(false);
    expect(shown).toHaveLength(0);
  });

  test("clicking opens the environment in the local workspace and releases it", () => {
    useRemoteWorkspaceStore.setState({
      active: { nodeId: "leaf", projectId: "remote", environmentId: "remote-env" },
    });
    showAttentionDesktopNotification(question);
    expect(__testing.openNotifications()).toBe(1);
    shown[0]!.listeners.get("click")!();
    expect(useRemoteWorkspaceStore.getState().active).toBeNull();
    expect(appCommandStore(uiStore).getState().selectedProjectId).toBe("project-1");
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
    expect(shown[0]!.closed).toBe(true);
    expect(__testing.openNotifications()).toBe(0);
  });

  test("opens Project home from a coordinator tab", () => {
    appCommandStore(environmentStore).setState({
      environments: [
        {
          id: "env-1",
          projectId: "project-1",
          projectHome: true,
          name: "project-home",
        } as Environment,
      ],
    });
    appCommandStore(uiStore).setState({ projectBoardTab: "coordinator" });
    showAttentionDesktopNotification(question);
    shown[0]!.listeners.get("click")!();
    expect(appCommandStore(uiStore).getState().projectBoardTab).toBe("home");
    expect(appCommandStore(uiStore).getState().selectedEnvironmentId).toBe("env-1");
  });

  test("keeps a bounded number of notifications reachable", () => {
    for (let index = 0; index < 40; index += 1) showAttentionDesktopNotification(question);
    expect(__testing.openNotifications()).toBe(32);
    expect(shown.filter((notification) => notification.closed)).toHaveLength(8);
    shown[39]!.listeners.get("close")!();
    expect(__testing.openNotifications()).toBe(31);
  });

  test("asks the browser only while undecided", async () => {
    FakeNotification.permission = "default";
    expect(await requestDesktopNotificationPermission()).toBe("granted");
    expect(await requestDesktopNotificationPermission()).toBe("granted");
    expect(requested).toBe(1);
  });
});
