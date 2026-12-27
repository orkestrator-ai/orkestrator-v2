/**
 * The window's push routing for other nodes (design D10): a leaf scope's
 * client subscribes through the window's command scope with `nodeId`, hears
 * that stream's frames, and acts only on its own node's changes, beside the
 * command scope's own client.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  PUSH_CHANGED_EVENT,
  PUSH_RESYNC_EVENT,
  PUSH_STREAM_STATE_EVENT,
  type PushSetSubscriptionsArgs,
} from "@orkestrator/protocol/push-events";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { ManualClock, flushMicrotasks } from "@orkestrator/protocol/testing/manual-clock";
import { WindowScope } from "@/lib/node-scope/window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import {
  PUSH_STREAM_KNOWN_WAIT_MS,
  pushClientFor,
  pushRouteFor,
  setPushClientTimersForTests,
  usePushFirstRead,
  usePushSubscription,
} from "./push-subscriptions";

const COMMAND = "bk_command" as BackendId;
const LEAF = "bk_leaf" as BackendId;
const STREAM = "stream-aaaaaaaaaaaaaaaa";
const TOPIC = "native-session";

function applied(args: Record<string, unknown>) {
  const set = args as unknown as PushSetSubscriptionsArgs;
  return {
    status: "applied",
    setRevision: set.setRevision,
    seqBase: 0,
    subscriptions: set.subscriptions.map((entry) => ({
      ...entry,
      status: "ok",
      generation: "g",
      revision: 1,
    })),
  };
}

let clock: ManualClock;
/** Runs the clients' due timers (the batched set send) and lets the answers settle. */
const settle = () => clock.advanceAsync(0);

let windowScope: WindowScope;
let commandClient: FakeNodeClient;
let leafClient: FakeNodeClient;
let command: NodeScope;
let leaf: NodeScope;

beforeEach(() => {
  clock = new ManualClock();
  setPushClientTimersForTests(clock);
  windowScope = new WindowScope();
  commandClient = new FakeNodeClient({
    nodeId: COMMAND,
    invoke: { push_set_subscriptions: applied },
  });
  leafClient = new FakeNodeClient({ nodeId: LEAF, invoke: { push_set_subscriptions: applied } });
  command = windowScope.open({ role: "command", client: commandClient });
  leaf = windowScope.open({ role: "leaf", client: leafClient });
});

afterEach(() => {
  cleanup();
  windowScope.dispose();
  setPushClientTimersForTests(undefined);
});

describe("push routing for another node", () => {
  test("a leaf scope rides the command scope's stream with its node id", () => {
    expect(pushRouteFor(command)).toEqual({ stream: command });
    expect(pushRouteFor(leaf)).toEqual({ stream: command, nodeId: LEAF });
    const lone = new WindowScope();
    try {
      const orphan = lone.open({ role: "leaf", client: new FakeNodeClient({ nodeId: LEAF }) });
      expect(pushRouteFor(orphan)).toEqual({ stream: orphan });
    } finally {
      lone.dispose();
    }
  });

  test("subscribes through the command node and acts only on its node's changes", async () => {
    const heardOnLeaf: string[] = [];
    const heardOnCommand: string[] = [];
    pushClientFor(leaf).subscribe(TOPIC, "env/claude/tab", (change) =>
      heardOnLeaf.push(change.reason),
    );
    pushClientFor(command).subscribe(TOPIC, "env/claude/tab", (change) =>
      heardOnCommand.push(change.reason),
    );
    // The listeners attach once `listenInScope` resolves.
    await flushMicrotasks();
    commandClient.emit(PUSH_STREAM_STATE_EVENT, {
      state: "connected",
      offer: { versions: [1], streamId: STREAM, nodes: true },
    });
    await settle();

    const sets = commandClient.calls("push_set_subscriptions").map((call) => call.args);
    expect(sets).toContainEqual({
      streamId: STREAM,
      setRevision: 1,
      subscriptions: [{ topic: TOPIC, key: "env/claude/tab" }],
      nodeId: LEAF,
    });
    expect(sets).toContainEqual({
      streamId: STREAM,
      setRevision: 1,
      subscriptions: [{ topic: TOPIC, key: "env/claude/tab" }],
    });
    // Nothing goes to the leaf itself.
    expect(leafClient.calls("push_set_subscriptions")).toEqual([]);
    expect(pushClientFor(leaf).isHealthy(TOPIC, "env/claude/tab")).toBe(true);
    expect(heardOnLeaf).toEqual(["subscribed"]);
    expect(heardOnCommand).toEqual(["subscribed"]);

    commandClient.emit(PUSH_CHANGED_EVENT, {
      seq: 1,
      changes: [
        {
          topic: TOPIC,
          key: "env/claude/tab",
          generation: "g",
          revision: 2,
          parts: [],
          nodeId: LEAF,
        },
      ],
    });
    expect(heardOnLeaf).toEqual(["subscribed", "frame"]);
    expect(heardOnCommand).toEqual(["subscribed"]);
    // A frame on the leaf's own stream is not this client's.
    leafClient.emit(PUSH_CHANGED_EVENT, {
      seq: 2,
      changes: [{ topic: TOPIC, key: "env/claude/tab", generation: "g", revision: 3, parts: [] }],
    });
    expect(heardOnLeaf).toEqual(["subscribed", "frame"]);
  });

  test("a leaf's own reads stop joining before anyone hears of its change", async () => {
    const order: string[] = [];
    Object.assign(leafClient, { endReadJoining: () => order.push("fence") });
    Object.assign(commandClient, { endReadJoining: () => order.push("command fence") });
    pushClientFor(leaf).subscribe(TOPIC, "env/claude/tab", (change) => order.push(change.reason));
    await flushMicrotasks();
    commandClient.emit(PUSH_STREAM_STATE_EVENT, {
      state: "connected",
      offer: { versions: [1], streamId: STREAM, nodes: true },
    });
    await settle();
    const change = { topic: TOPIC, key: "env/claude/tab", generation: "g", parts: [] };
    commandClient.emit(PUSH_CHANGED_EVENT, {
      seq: 1,
      changes: [{ ...change, revision: 2, nodeId: LEAF }],
    });
    // Another namespace's change is not this node's.
    commandClient.emit(PUSH_CHANGED_EVENT, { seq: 2, changes: [{ ...change, revision: 9 }] });
    commandClient.emit(PUSH_RESYNC_EVENT, {
      seq: 3,
      reason: "node-reset",
      topics: "all",
      nodeId: LEAF,
    });
    expect(order).toEqual(["fence", "subscribed", "fence", "frame", "fence", "resync"]);
  });

  test("disposing a leaf releases its in-flight set before a reopened scope can subscribe", async () => {
    const initialReply = Promise.withResolvers<unknown>();
    commandClient.respond("push_set_subscriptions", (args: Record<string, unknown>) =>
      args.setRevision === 1 ? initialReply.promise : applied(args),
    );
    pushClientFor(leaf).subscribe(TOPIC, "env/claude/old", () => undefined);
    await flushMicrotasks();
    const connect = () =>
      commandClient.emit(PUSH_STREAM_STATE_EVENT, {
        state: "connected",
        offer: { versions: [1], streamId: STREAM, nodes: true },
      });
    connect();
    await settle();
    leaf.dispose();
    await flushMicrotasks();
    expect(commandClient.calls("push_set_subscriptions").at(-1)?.args).toEqual({
      streamId: STREAM,
      nodeId: LEAF,
      setRevision: 2,
      subscriptions: [],
    });

    const reopened = windowScope.open({
      role: "leaf",
      client: new FakeNodeClient({ nodeId: LEAF }),
    });
    pushClientFor(reopened).subscribe(TOPIC, "env/claude/new", () => undefined);
    await flushMicrotasks();
    connect();
    await settle();
    initialReply.resolve(applied({ ...commandClient.calls("push_set_subscriptions")[0]!.args }));
    expect(commandClient.calls("push_set_subscriptions").at(-1)?.args).toMatchObject({
      streamId: STREAM,
      nodeId: LEAF,
      setRevision: 3,
      subscriptions: [{ key: "env/claude/new" }],
    });
  });

  test("a command node that does not offer nodes leaves the leaf's keys polling", async () => {
    pushClientFor(leaf).subscribe(TOPIC, "env/claude/tab", () => undefined);
    // The listeners attach once `listenInScope` resolves.
    await flushMicrotasks();
    commandClient.emit(PUSH_STREAM_STATE_EVENT, {
      state: "connected",
      offer: { versions: [1], streamId: STREAM },
    });
    await settle();
    expect(pushClientFor(leaf).state()).toBe("unavailable");
    expect(commandClient.calls("push_set_subscriptions")).toEqual([]);
  });
});

describe("waiting for a subscription before the first read", () => {
  const KEY = "auto-pipeline/env";
  const connect = () =>
    act(async () => {
      await flushMicrotasks();
      commandClient.emit(PUSH_STREAM_STATE_EVENT, {
        state: "connected",
        offer: { versions: [1], streamId: STREAM, nodes: true },
      });
      await settle();
    });
  /** Longer than a view waits for a stream it was not told of. */
  const pastKnownWait = () => act(() => clock.advanceAsync(PUSH_STREAM_KNOWN_WAIT_MS));

  function mountReady() {
    return renderHook(
      ({ scope, enabled }: { scope: NodeScope; enabled: boolean }) => {
        usePushSubscription(scope, TOPIC, KEY, enabled, () => undefined);
        return usePushFirstRead(scope, TOPIC, KEY, enabled);
      },
      { initialProps: { scope: command, enabled: true } },
    );
  }
  /** Holds every answer that names a key; an emptied set is answered at once. */
  function holdAnswers(): () => void {
    const held = Promise.withResolvers<void>();
    commandClient.respond("push_set_subscriptions", async (args: Record<string, unknown>) => {
      if ((args as unknown as PushSetSubscriptionsArgs).subscriptions.length > 0)
        await held.promise;
      return applied(args);
    });
    return held.resolve;
  }

  test("disabling and enabling again waits for the new subscription's answer", async () => {
    const view = mountReady();
    await connect();
    await pastKnownWait();
    expect(view.result.current).toBe(true);
    const release = holdAnswers();
    view.rerender({ scope: command, enabled: false });
    expect(view.result.current).toBe(false);
    await act(settle);
    view.rerender({ scope: command, enabled: true });
    expect(view.result.current).toBe(false);
    await act(settle);
    await pastKnownWait();
    expect(view.result.current).toBe(false);
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    await waitFor(() => expect(view.result.current).toBe(true));
  });

  test("another node's scope waits for its own answer", async () => {
    const view = mountReady();
    await connect();
    await pastKnownWait();
    expect(view.result.current).toBe(true);
    const release = holdAnswers();
    view.rerender({ scope: leaf, enabled: true });
    expect(view.result.current).toBe(false);
    await connect();
    await pastKnownWait();
    expect(view.result.current).toBe(false);
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    await waitFor(() => expect(view.result.current).toBe(true));
  });
});
