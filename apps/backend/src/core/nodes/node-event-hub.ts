import type { BackendId } from "@orkestrator/protocol/federation";
import {
  NATIVE_EVENT_STREAM_CONNECTED_EVENT,
  type GatewayConnectedInfo,
} from "@orkestrator/protocol/gateway-event-stream";
import { PUSH_CHANGED_EVENT, PUSH_RESYNC_EVENT } from "@orkestrator/protocol/push-events";

import { NodeEventStream, type NodeEventTransport } from "./node-event-stream.js";

/**
 * One upstream event subscription per node, shared by the command node's
 * consumers of that node's stream: the read model, which holds one for every
 * connected node, and the relay, which holds one while a window watches the
 * node or the push controller holds keys there (network-bytes 2015). Before
 * this each kept its own stream, so a watched node's `resource-changed`
 * crossed twice.
 *
 * The stream asks for the union of the consumers' prefixes. A union that
 * needs a prefix the stream does not cover, or that no longer needs one it
 * does, reconnects at once from the stream's cursor: every consumer that had
 * seen the stream open sees a resumed open, so the node replays what the new
 * filter missed or sends a reconcile frame. A consumer that joins an open
 * stream sees a fresh open (`resumed: false`) and the last `gateway.connected`
 * the stream received, so it reads what it holds as on a new connection.
 *
 * Each consumer receives the events its own prefixes name. The reconcile frame
 * and the push frames (written to every connection whatever its filter) go to
 * every consumer, as each one's own stream delivered them before.
 *
 * A stream belongs to one link epoch. A consumer of a newer epoch replaces it;
 * a consumer of an older one gets an inert subscription and re-subscribes when
 * it notices the new epoch, as it already does on every registry change.
 */

export interface NodeEventConsumer {
  prefixes: readonly string[];
  onEvent(event: string, payload: unknown, payloadJson?: string): void;
  /** A connection opened; `resumed` only for a consumer that saw the previous one. */
  onOpen?(info: { resumed: boolean }): void;
  onConnected?(info: GatewayConnectedInfo): void;
  /** A connection this consumer saw open ended. */
  onClosed?(): void;
}

export interface NodeEventSubscription {
  /**
   * Change this consumer's prefixes. The stream reconnects only when the
   * union needs it; true when it does, so the consumer will see it reopen.
   */
  setPrefixes(prefixes: readonly string[]): boolean;
  /** Leave; the last consumer to leave stops the stream. Idempotent. */
  close(): void;
}

interface Member {
  consumer: NodeEventConsumer;
  prefixes: readonly string[];
  /** Saw an open of the current stream, so a reopen resumes for it. */
  opened: boolean;
}

interface Upstream {
  epoch: number;
  stream: NodeEventStream;
  members: Set<Member>;
  prefixes: string[];
  open: boolean;
  connected: GatewayConnectedInfo | null;
}

export interface EventHubLink {
  readonly connected: boolean;
  readonly view: { epoch: number };
  transport(): NodeEventTransport | null;
}

const EVERY_CONSUMER = new Set<string>([
  NATIVE_EVENT_STREAM_CONNECTED_EVENT,
  PUSH_CHANGED_EVENT,
  PUSH_RESYNC_EVENT,
]);

const INERT: NodeEventSubscription = { setPrefixes: () => false, close: () => undefined };

export class NodeEventHub {
  private readonly upstreams = new Map<BackendId, Upstream>();

  constructor(
    private readonly options: {
      link(nodeId: BackendId): EventHubLink | null;
      fetchImpl?: typeof fetch;
      /** Test seam for the stream's silence limit. */
      idleMs?: number;
    },
  ) {}

  subscribe(nodeId: BackendId, epoch: number, consumer: NodeEventConsumer): NodeEventSubscription {
    let upstream = this.upstreams.get(nodeId);
    if (upstream && upstream.epoch !== epoch) {
      if (this.options.link(nodeId)?.view.epoch !== epoch) return INERT;
      this.retire(nodeId, upstream);
      upstream = undefined;
    }
    const member: Member = { consumer, prefixes: [...consumer.prefixes], opened: false };
    if (!upstream) {
      upstream = this.create(nodeId, epoch, member);
      upstream.stream.start();
    } else {
      upstream.members.add(member);
      const reconnecting = this.refilter(upstream);
      if (!reconnecting && upstream.open) this.joinOpen(upstream, member);
    }
    const owner = upstream;
    let closed = false;
    return {
      setPrefixes: (prefixes) => {
        if (closed) return false;
        member.prefixes = [...prefixes];
        return this.refilter(owner) && member.opened;
      },
      close: () => {
        if (closed) return;
        closed = true;
        owner.members.delete(member);
        if (owner.members.size === 0) this.retire(nodeId, owner);
        else this.refilter(owner);
      },
    };
  }

  /** Stop every stream (the owner is stopping). */
  stop(): void {
    for (const [nodeId, upstream] of Array.from(this.upstreams)) this.retire(nodeId, upstream);
  }

  /** Content-free counts, for diagnostics and tests. */
  diagnostics(): Array<{ nodeId: BackendId; consumers: number; prefixes: string[] }> {
    return Array.from(this.upstreams, ([nodeId, upstream]) => ({
      nodeId,
      consumers: upstream.members.size,
      prefixes: [...upstream.prefixes],
    }));
  }

  private create(nodeId: BackendId, epoch: number, first: Member): Upstream {
    const prefixes = unionOf([first]);
    const upstream: Upstream = {
      epoch,
      members: new Set([first]),
      prefixes,
      open: false,
      connected: null,
      stream: new NodeEventStream({
        transport: () => {
          const link = this.options.link(nodeId);
          return link?.connected && link.view.epoch === epoch ? link.transport() : null;
        },
        prefixes,
        payloadJson: true,
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.idleMs !== undefined ? { idleMs: this.options.idleMs } : {}),
        onOpen: ({ resumed }) => {
          upstream.open = true;
          for (const member of Array.from(upstream.members)) {
            const sawPrevious = member.opened;
            member.opened = true;
            guard(() => member.consumer.onOpen?.({ resumed: resumed && sawPrevious }));
          }
        },
        onConnected: (info) => {
          upstream.connected = info;
          for (const member of Array.from(upstream.members)) {
            if (member.opened) guard(() => member.consumer.onConnected?.(info));
          }
        },
        onClosed: () => {
          upstream.open = false;
          upstream.connected = null;
          for (const member of Array.from(upstream.members)) {
            if (member.opened) guard(() => member.consumer.onClosed?.());
          }
        },
        onEvent: (event, payload, payloadJson) => {
          const everyone = EVERY_CONSUMER.has(event);
          for (const member of Array.from(upstream.members)) {
            if (!member.opened) continue;
            if (everyone || member.prefixes.some((prefix) => event.startsWith(prefix))) {
              guard(() => member.consumer.onEvent(event, payload, payloadJson));
            }
          }
        },
      }),
    };
    this.upstreams.set(nodeId, upstream);
    return upstream;
  }

  /**
   * A consumer joined a stream that is already open: tell it so on the next
   * microtask, once its owner has recorded the subscription it was handed.
   */
  private joinOpen(upstream: Upstream, member: Member): void {
    queueMicrotask(() => {
      if (!upstream.members.has(member) || !upstream.open || member.opened) return;
      member.opened = true;
      guard(() => member.consumer.onOpen?.({ resumed: false }));
      const connected = upstream.connected;
      if (connected) guard(() => member.consumer.onConnected?.(connected));
    });
  }

  /** Match the stream's filter to its consumers; true when that reconnects it. */
  private refilter(upstream: Upstream): boolean {
    const union = unionOf(upstream.members);
    const covers = (held: readonly string[], prefix: string) =>
      held.some((entry) => prefix.startsWith(entry));
    const missing = union.some((prefix) => !covers(upstream.prefixes, prefix));
    const unneeded = upstream.prefixes.some(
      (prefix) => !union.some((wanted) => wanted.startsWith(prefix) || prefix.startsWith(wanted)),
    );
    if (!missing && !unneeded) return false;
    upstream.prefixes = union;
    upstream.stream.setPrefixes(union);
    return upstream.open;
  }

  private retire(nodeId: BackendId, upstream: Upstream): void {
    upstream.stream.stop();
    upstream.members.clear();
    if (this.upstreams.get(nodeId) === upstream) this.upstreams.delete(nodeId);
  }
}

function unionOf(members: Iterable<Member>): string[] {
  const all = new Set<string>();
  for (const member of members) for (const prefix of member.prefixes) all.add(prefix);
  return [...all].sort();
}

function guard(callback: () => void): void {
  try {
    callback();
  } catch {
    // One consumer's failure never reaches another or the stream.
  }
}
