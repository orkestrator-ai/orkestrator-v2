/**
 * A command node relaying the push layer of leaf nodes, every one a real
 * acceptance stack on one manual clock (push-events.md, design D10): the real
 * relay controller, a real event stream to each leaf, and viewers that reach a
 * leaf's frames through the command gateway (`ViewerFaults.pushRoute`).
 */
import type { BackendId } from "@orkestrator/protocol/federation";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import { NodeEventStream } from "../src/core/nodes/node-event-stream.js";
import { NodePushSubscriptionController } from "../src/core/nodes/node-push-subscriptions.js";
import { AcceptanceStack, type AcceptanceStackOptions } from "./push-acceptance-fixture.js";

export interface PushRelay {
  command: AcceptanceStack;
  leaves: Map<BackendId, AcceptanceStack>;
  relay: NodePushSubscriptionController;
  /** Push frames that crossed the link from each leaf, as text. */
  crossed: Map<BackendId, string[]>;
  advance(ms: number): Promise<void>;
}

/** Every stack is pushed onto `stacks`, which the caller stops; it also stops `relay`. */
export async function startPushRelay(
  nodeIds: readonly string[],
  stacks: AcceptanceStack[],
  options: {
    command?: Partial<AcceptanceStackOptions>;
    leaf?: Partial<AcceptanceStackOptions>;
  } = {},
): Promise<PushRelay> {
  const clock = new ManualClock();
  const base = { clock, push: true, bridge: "revisions" } as const;
  const command = await AcceptanceStack.start({ ...base, ...options.command });
  stacks.push(command);
  const leaves = new Map<BackendId, AcceptanceStack>();
  const crossed = new Map<BackendId, string[]>();
  for (const id of nodeIds as BackendId[]) {
    const leaf = await AcceptanceStack.start({ ...base, ...options.leaf });
    stacks.push(leaf);
    leaf.bridge.startTurn();
    leaves.set(id, leaf);
    crossed.set(id, []);
  }

  const upstreams = new Map<AcceptanceStack, { connected: boolean; bytesRead: number }>();
  let relayInvocations = 0;
  const relay = new NodePushSubscriptionController({
    timers: clock,
    leaf: {
      holdForPush: (nodeId) => {
        const leaf = leaves.get(nodeId)!;
        const upstream = { connected: false, bytesRead: leaf.eventBytesWritten() };
        upstreams.set(leaf, upstream);
        const fetchImpl: typeof fetch = Object.assign(
          async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            const headers = new Headers(init?.headers);
            headers.set("accept-encoding", "identity");
            const response = await fetch(input, { ...init, headers });
            const body = response.body?.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                  upstream.bytesRead += chunk.byteLength;
                  controller.enqueue(chunk);
                },
              }),
            );
            return new Response(body, response);
          },
          { preconnect: fetch.preconnect },
        );
        const stream = new NodeEventStream({
          fetchImpl,
          transport: () => ({
            baseUrl: leaf.info.url,
            headers: { authorization: `Bearer ${leaf.info.token}` },
          }),
          prefixes: ["native-agent-session-activity"],
          onConnected: (info) => {
            upstream.connected = true;
            relay.upstreamConnected(nodeId, info.push);
          },
          onClosed: () => {
            upstream.connected = false;
            relay.upstreamClosed(nodeId);
          },
          onEvent: (event, payload) => {
            if (event.startsWith("push.")) crossed.get(nodeId)!.push(JSON.stringify(payload));
            relay.upstreamFrame(nodeId, event, payload);
          },
        });
        stream.start();
        return () => {
          upstreams.delete(leaf);
          stream.stop();
        };
      },
      link: (nodeId) => {
        const leaf = leaves.get(nodeId);
        if (!leaf) return null;
        return {
          invoke: async <T>(name: string, args?: Record<string, unknown>) => {
            relayInvocations += 1;
            try {
              return await leaf.invoke<T>(name, args ?? {});
            } finally {
              relayInvocations -= 1;
            }
          },
        };
      },
    },
  });
  relay.attachDownstream(command.push!.hub);
  command.push!.attachNodeSubscriptions(relay);
  const advance = async (ms: number) => {
    await clock.advanceAsync(ms, () =>
      command.settle(
        () =>
          relayInvocations > 0 ||
          [...leaves.values()].some((leaf) => {
            const upstream = upstreams.get(leaf);
            // These leaves serve only the command node's SSE client. Wait
            // for its socket before charging the next virtual millisecond.
            return (
              leaf.hasPendingWork() ||
              (upstream !== undefined &&
                (!upstream.connected || upstream.bytesRead < leaf.eventBytesWritten()))
            );
          }),
      ),
    );
  };
  return { command, leaves, relay, crossed, advance };
}
