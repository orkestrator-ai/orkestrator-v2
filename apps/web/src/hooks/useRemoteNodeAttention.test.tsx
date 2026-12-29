import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { ENVIRONMENT_ATTENTION_EVENT } from "@orkestrator/protocol/environment-attention";
import * as nodeEvents from "@/lib/federation/node-events";
import * as realNotificationSounds from "@/lib/notification-sounds";
import { portalStore } from "@/lib/portal/portal-store";
import type { BackendId } from "@orkestrator/protocol/federation";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { configStore } from "@/stores/configStore";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { FakeNodeClient, renderHookInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";

const playConfiguredNotificationSound = mock(async (_kind: string) => true);
const primeNotificationSounds = mock(async () => true);

mock.module("@/lib/notification-sounds", () => ({
  ...realNotificationSounds,
  isNotificationSoundEnabled: () => true,
  playConfiguredNotificationSound,
  primeNotificationSounds,
}));

const { useNotificationSoundService } = await import("./useNotificationSoundService");
const { useRemoteNodeAttention } = await import("./useRemoteNodeAttention");
const { __testing: desktopNotifications } = await import("@/lib/attention-desktop-notification");

interface ShownNotification {
  title: string;
  options: NotificationOptions;
  listeners: Map<string, () => void>;
}
const shown: ShownNotification[] = [];
class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = async () => FakeNotification.permission;
  private readonly entry: ShownNotification;
  constructor(title: string, options: NotificationOptions = {}) {
    this.entry = { title, options, listeners: new Map() };
    shown.push(this.entry);
  }
  addEventListener(event: string, listener: () => void) {
    this.entry.listeners.set(event, listener);
  }
  close() {}
}
const notificationDescriptor = Object.getOwnPropertyDescriptor(window, "Notification");

interface Subscription {
  subscriber: nodeEvents.NodeEventSubscriber;
  stop: ReturnType<typeof mock>;
  released: boolean;
}
const subscriptions = new Map<string, Subscription[]>();
let subscribe: ReturnType<typeof spyOn>;
/** Calls the window routes to another node; each node's interruption notice, taken once. */
let routed: ReturnType<typeof spyOn>;
const notices = new Map<string, unknown>();

function live(nodeId: string): Subscription | undefined {
  return subscriptions.get(nodeId)?.find((entry) => !entry.released);
}

function deliver(nodeId: string, payload: unknown, event = ENVIRONMENT_ATTENTION_EVENT): void {
  const entry = live(nodeId);
  if (!entry) throw new Error(`no live subscription for ${nodeId}`);
  entry.subscriber.onEvent(event, payload);
}

function attention(attentionId: string, reason = "agent_finished", environmentId = "leaf-env") {
  return {
    attentionId,
    environmentId,
    projectId: "leaf-project",
    reason,
    occurredAt: new Date(0).toISOString(),
  };
}

function node(nodeId: string, displayName: string) {
  return {
    nodeId,
    available: true,
    loadedAt: 1,
    view: { nodeId, displayName },
    projects: [{ ref: { backendId: nodeId, projectId: "leaf-project" }, name: "Shop" }],
    environments: [
      {
        ref: { backendId: nodeId, environmentId: "leaf-env" },
        projectId: "leaf-project",
        name: "checkout",
        isProjectHome: false,
      },
    ],
  };
}

function setNodes(...nodes: ReturnType<typeof node>[]) {
  act(() => portalStore.store.setState({ selfId: "bk_self" as never, nodes: nodes as never }));
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

const initialPortal = portalStore.store.getState();

beforeEach(() => {
  subscriptions.clear();
  subscribe = spyOn(nodeEvents, "subscribeNodeEvents").mockImplementation(
    (nodeId: string, subscriber: nodeEvents.NodeEventSubscriber) => {
      const entry: Subscription = { subscriber, stop: mock(), released: false };
      entry.stop.mockImplementation(() => {
        entry.released = true;
      });
      subscriptions.set(nodeId, [...(subscriptions.get(nodeId) ?? []), entry]);
      return entry.stop;
    },
  );
  notices.clear();
  routed = spyOn(portalStore, "invokeOnNode").mockImplementation((async (
    nodeId: string,
    command: string,
  ) => {
    if (command !== "take_interruption_notice") return null;
    const notice = notices.get(nodeId) ?? null;
    notices.delete(nodeId);
    return notice;
  }) as never);
  useRemoteWorkspaceStore.setState({ active: null, openNodes: [] });
  playConfiguredNotificationSound.mockReset();
  playConfiguredNotificationSound.mockResolvedValue(true);
  primeNotificationSounds.mockReset();
  primeNotificationSounds.mockResolvedValue(true);
  appCommandStore(configStore).setState({ hasLoaded: true, error: null });
  appCommandStore(configStore)
    .getState()
    .updateGlobalConfig({
      notificationSounds: {
        agentStopped: true,
        prMerged: true,
        coordinatorReport: true,
        agentQuestion: true,
        questionDesktopNotification: true,
        failureDesktopNotification: true,
        finishedDesktopNotification: false,
      },
    });
  shown.length = 0;
  desktopNotifications.reset();
  FakeNotification.permission = "granted";
  Object.defineProperty(window, "Notification", { configurable: true, value: FakeNotification });
  setNodes(node("bk_leaf", "Leaf"));
});

const leafScopes: NodeScope[] = [];

/** `bk_leaf` shown in the window's own tree (plan item 4001), on a live scope. */
function inTreeLeaf(): FakeNodeClient {
  const client = new FakeNodeClient({ nodeId: "bk_leaf" as BackendId });
  leafScopes.push(getWindowScope().open({ role: "leaf", client, tier: "live" }));
  act(() => {
    useRemoteWorkspaceStore.setState({ openNodes: ["bk_leaf"] });
  });
  return client;
}

afterEach(() => {
  cleanup();
  for (const scope of leafScopes.splice(0)) scope.dispose();
  getWindowScope().select(null);
  subscribe.mockRestore();
  routed.mockRestore();
  portalStore.store.setState(initialPortal, true);
  useRemoteWorkspaceStore.setState({ active: null, openNodes: [] });
  if (notificationDescriptor) Object.defineProperty(window, "Notification", notificationDescriptor);
  else delete (window as unknown as { Notification?: unknown }).Notification;
});

describe("subscriptions", () => {
  test("subscribes each other node, never this node itself", () => {
    setNodes(node("bk_self", "Self"), node("bk_leaf", "Leaf"), node("bk_other", "Other"));
    renderHookInAppCommandScope(() => useRemoteNodeAttention(() => undefined));
    expect(Array.from(subscriptions.keys()).sort()).toEqual(["bk_leaf", "bk_other"]);
    expect(live("bk_leaf")?.subscriber.events).toEqual([ENVIRONMENT_ATTENTION_EVENT]);
  });

  test("drops a node that leaves the summaries", () => {
    renderHookInAppCommandScope(() => useRemoteNodeAttention(() => undefined));
    const entry = live("bk_leaf")!;
    setNodes();
    expect(entry.stop).toHaveBeenCalledTimes(1);
  });

  test("releases every subscription on unmount", () => {
    setNodes(node("bk_leaf", "Leaf"), node("bk_other", "Other"));
    const view = renderHookInAppCommandScope(() => useRemoteNodeAttention(() => undefined));
    const entries = [live("bk_leaf")!, live("bk_other")!];
    view.unmount();
    for (const entry of entries) expect(entry.stop).toHaveBeenCalledTimes(1);
  });

  test("hands each (node, attention) on once, and ignores other events and malformed payloads", () => {
    setNodes(node("bk_leaf", "Leaf"), node("bk_other", "Other"));
    const seen: string[] = [];
    renderHookInAppCommandScope(() =>
      useRemoteNodeAttention((nodeId, event) => seen.push(`${nodeId}:${event.attentionId}`)),
    );
    deliver("bk_leaf", attention("a1"));
    deliver("bk_leaf", attention("a1"));
    deliver("bk_other", attention("a1"));
    deliver("bk_leaf", { attentionId: "a2" });
    deliver("bk_leaf", attention("a3"), "resource-changed");
    expect(seen).toEqual(["bk_leaf:a1", "bk_other:a1"]);
  });

  test("a resync replays nothing, and an event redelivered after it stays deduplicated", () => {
    const seen: string[] = [];
    renderHookInAppCommandScope(() =>
      useRemoteNodeAttention((_nodeId, event) => seen.push(event.attentionId)),
    );
    live("bk_leaf")!.subscriber.onResync();
    expect(seen).toEqual([]);
    deliver("bk_leaf", attention("a1"));
    live("bk_leaf")!.subscriber.onResync();
    deliver("bk_leaf", attention("a1"));
    expect(seen).toEqual(["a1"]);
  });

  test("remembers delivered attention across the region holding and releasing a node", () => {
    const seen: string[] = [];
    renderHookInAppCommandScope(() =>
      useRemoteNodeAttention((_nodeId, event) => seen.push(event.attentionId)),
    );
    deliver("bk_leaf", attention("a1"));
    act(() => useRemoteWorkspaceStore.setState({ openNodes: ["bk_leaf"] }));
    act(() => useRemoteWorkspaceStore.setState({ openNodes: [] }));
    deliver("bk_leaf", attention("a1"));
    expect(seen).toEqual(["a1"]);
  });
});

describe("through the notification sound service", () => {
  async function mounted() {
    const view = renderHookInAppCommandScope(() => useNotificationSoundService());
    await flush();
    return view;
  }

  test("a leaf sounds the agent-stopped cue once", async () => {
    await mounted();
    deliver("bk_leaf", attention("a1"));
    deliver("bk_leaf", attention("a1"));
    live("bk_leaf")!.subscriber.onResync();
    expect(playConfiguredNotificationSound).toHaveBeenCalledTimes(1);
    expect(playConfiguredNotificationSound).toHaveBeenCalledWith("agent-stopped");
  });

  test("a question sounds and shows a notification without the machine name, which opens it in the window", async () => {
    await mounted();
    deliver("bk_leaf", attention("q1", "agent_question"));
    await flush();
    expect(playConfiguredNotificationSound).toHaveBeenCalledWith("agent-question");
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toBe("Agent asked a question");
    expect(shown[0]!.options.body).toBe("Shop · checkout: waiting for your answer.");
    expect(shown[0]!.options.tag).toBe("orkestrator-question:bk_leaf:leaf-env");
    expect(shown[0]!.options.silent).toBe(true);
    act(() => shown[0]!.listeners.get("click")!());
    expect(useRemoteWorkspaceStore.getState().active).toMatchObject({
      nodeId: "bk_leaf",
      projectId: "leaf-project",
      environmentId: "leaf-env",
    });
  });

  test("another node's own update is told once, silently, when its link is back", async () => {
    await mounted();
    live("bk_leaf")!.subscriber.onResync();
    await flush();
    expect(shown).toHaveLength(0);
    notices.set("bk_leaf", {
      ...attention("cut-off", "agent_failed"),
      failureReason: "interrupted-update",
    });
    live("bk_leaf")!.subscriber.onResync();
    await flush();
    live("bk_leaf")!.subscriber.onResync();
    await flush();
    expect(shown.map(({ title, options }) => [title, options.silent])).toEqual([
      ["Interrupted by an app update", true],
    ]);
    expect(playConfiguredNotificationSound).not.toHaveBeenCalled();
  });

  test("the same attention id on two nodes is two alerts", async () => {
    setNodes(node("bk_leaf", "Leaf"), node("bk_other", "Other"));
    await mounted();
    deliver("bk_leaf", attention("q1", "agent_question"));
    deliver("bk_other", attention("q1", "agent_question"));
    deliver("bk_other", attention("q1", "agent_question"));
    await flush();
    expect(shown.map((entry) => entry.options.tag)).toEqual([
      "orkestrator-question:bk_leaf:leaf-env",
      "orkestrator-question:bk_other:leaf-env",
    ]);
  });

  test("respects the agent-stopped, agent-question and desktop-notification settings", async () => {
    appCommandStore(configStore)
      .getState()
      .updateGlobalConfig({
        notificationSounds: {
          agentStopped: false,
          prMerged: true,
          coordinatorReport: true,
          agentQuestion: false,
          questionDesktopNotification: false,
          failureDesktopNotification: true,
          finishedDesktopNotification: false,
        },
      });
    await mounted();
    deliver("bk_leaf", attention("a1"));
    deliver("bk_leaf", attention("q1", "agent_question"));
    await flush();
    expect(playConfiguredNotificationSound).not.toHaveBeenCalled();
    expect(shown).toHaveLength(0);
  });

  test("a question notification still shows with its own sound off, and is not silent", async () => {
    appCommandStore(configStore)
      .getState()
      .updateGlobalConfig({
        notificationSounds: {
          agentStopped: true,
          prMerged: true,
          coordinatorReport: true,
          agentQuestion: false,
          questionDesktopNotification: true,
          failureDesktopNotification: true,
          finishedDesktopNotification: false,
        },
      });
    await mounted();
    deliver("bk_leaf", attention("q1", "agent_waiting"));
    await flush();
    expect(playConfiguredNotificationSound).not.toHaveBeenCalled();
    expect(shown).toHaveLength(1);
    expect(shown[0]!.options.silent).toBe(false);
  });

  test("an in-tree leaf alerts once from its scope, not the relay, and a click opens it", async () => {
    const client = inTreeLeaf();
    await mounted();
    await flush();
    expect(live("bk_leaf")).toBeUndefined();
    client.emit(ENVIRONMENT_ATTENTION_EVENT, attention("q1", "agent_question"));
    client.emit(ENVIRONMENT_ATTENTION_EVENT, attention("q1", "agent_question"));
    await flush();
    expect(playConfiguredNotificationSound).toHaveBeenCalledTimes(1);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.options.tag).toBe("orkestrator-question:bk_leaf:leaf-env");
    act(() => shown[0]!.listeners.get("click")!());
    expect(useRemoteWorkspaceStore.getState().active).toMatchObject({
      nodeId: "bk_leaf",
      projectId: "leaf-project",
      environmentId: "leaf-env",
    });
  });

  test("the shown in-tree environment stays quiet; another environment of that node sounds", async () => {
    const client = inTreeLeaf();
    act(() => {
      getWindowScope().select({
        nodeId: "bk_leaf" as BackendId,
        projectId: "leaf-project",
        environmentId: "leaf-env",
      });
      useRemoteWorkspaceStore.setState({
        active: { nodeId: "bk_leaf", projectId: "leaf-project", environmentId: "leaf-env" },
      });
    });
    await mounted();
    await flush();
    client.emit(ENVIRONMENT_ATTENTION_EVENT, attention("a1"));
    expect(playConfiguredNotificationSound).not.toHaveBeenCalled();
    client.emit(ENVIRONMENT_ATTENTION_EVENT, attention("a2", "agent_finished", "other-env"));
    expect(playConfiguredNotificationSound).toHaveBeenCalledWith("agent-stopped");
  });
});
