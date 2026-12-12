import { afterEach, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import { PUSH_PROTOCOL_VERSION } from "@orkestrator/protocol/push-events";
import { NodeEventHub } from "./node-event-hub.js";

const nodeId = "bk_leaf" as BackendId;
const push = { versions: [PUSH_PROTOCOL_VERSION], streamId: "test-push-stream-id" };
let hub: NodeEventHub | undefined;

afterEach(() => hub?.stop());

function setup() {
  const link = {
    connected: true,
    view: { epoch: 1 },
    transport: () => ({ baseUrl: "http://leaf.test", headers: {} }),
  };
  const signals: AbortSignal[] = [];
  const eventHub = new NodeEventHub({
    link: () => link,
    fetchImpl: (async (_url, options) => {
      signals.push(options!.signal!);
      return new Response(
        new ReadableStream({
          start(controller) {
            const frame = JSON.stringify({
              event: "gateway.connected",
              payload: { status: "fresh", push },
            });
            controller.enqueue(new TextEncoder().encode(`data: ${frame}\n\n`));
          },
        }),
      );
    }) as typeof fetch,
  });
  hub = eventHub;
  return { eventHub, link, signals };
}

test("a new link epoch aborts the previous stream and stale subscriptions are inert", async () => {
  const { eventHub, link, signals } = setup();
  const firstConnected = Promise.withResolvers<unknown>();
  const previous = eventHub.subscribe(nodeId, 1, {
    prefixes: ["summary"],
    onEvent() {},
    onConnected: firstConnected.resolve,
  });
  await firstConnected.promise;

  link.view.epoch = 2;
  const secondConnected = Promise.withResolvers<unknown>();
  eventHub.subscribe(nodeId, 2, {
    prefixes: ["summary"],
    onEvent() {},
    onConnected: secondConnected.resolve,
  });
  await secondConnected.promise;
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);

  const stale = eventHub.subscribe(nodeId, 1, {
    prefixes: ["unwanted"],
    onEvent() {},
  });
  expect(stale.setPrefixes(["unwanted-again"])).toBe(false);
  stale.close();
  previous.close();
  expect(eventHub.diagnostics()).toEqual([{ nodeId, consumers: 1, prefixes: ["summary"] }]);
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
});

test("a late push consumer receives a fresh open and the held connection offer", async () => {
  const { eventHub, signals } = setup();
  const firstConnected = Promise.withResolvers<unknown>();
  eventHub.subscribe(nodeId, 1, {
    prefixes: ["push"],
    onEvent() {},
    onConnected: firstConnected.resolve,
  });
  expect(await firstConnected.promise).toEqual({ push });

  const notifications: unknown[] = [];
  eventHub.subscribe(nodeId, 1, {
    prefixes: ["push"],
    onEvent() {},
    onOpen: (info) => notifications.push(info),
    onConnected: (info) => notifications.push(info),
  });
  expect(notifications).toEqual([]);
  await Promise.resolve();
  expect(notifications).toEqual([{ resumed: false }, { push }]);
  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(false);
});
