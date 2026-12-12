import { relayedNodeEvents } from "@orkestrator/protocol/contract/domains/events";
import type { BackendEmit } from "../backend-emit.js";
import { randomUUID } from "node:crypto";

import { CHANGE_PROJECTION_CHANGED_EVENT } from "@orkestrator/protocol/change-resources";
import { NATIVE_AGENT_ACTIVITY_EVENT } from "@orkestrator/protocol/native-agent-observation";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import { isBackendId, type BackendId } from "@orkestrator/protocol/federation";
import {
  NATIVE_EVENT_STREAM_CONNECTED_EVENT,
  withSerializedJson,
} from "@orkestrator/protocol/gateway-event-stream";
import {
  PUSH_CHANGED_EVENT,
  PUSH_RESYNC_EVENT,
  type PushStreamOffer,
} from "@orkestrator/protocol/push-events";
import {
  isNodeEventWatchId,
  isRelayableEvent,
  MAX_NODE_EVENT_WATCHES,
  MAX_NODE_EVENT_PREFIXES,
  NODE_EVENT_WATCH_TTL_MS,
  parseNodeEventPrefixes,
  type NodeEventWatchResult,
  type RelayedNodeEvent,
} from "@orkestrator/protocol/node-events";

import { NodeEventHub, type NodeEventSubscription } from "./node-event-hub.js";
import type { ReadModelLink } from "./node-read-model.js";

/**
 * The command node's relay of other nodes' events to its own clients.
 *
 * Clients lease watches (`watch_node_events`) naming a node and event
 * prefixes. For each node with at least one live watch the relay keeps one
 * subscription to that node's event stream, for the union of the watched
 * prefixes, and re-emits every matching event under that node's own name
 * (`relayed-node-event:<nodeId>`). The gateway turns that back into the one old
 * name for a client that has not asked for per-node names.
 * Nothing is subscribed for a node nobody watches, and a lease that is not
 * renewed expires, so a client that went away costs nothing for long.
 *
 * Every stream open and every gap the node could not replay is relayed as a
 * `resync` frame: the client re-reads what it shows from that node. Portal
 * prefixes share a stable superset; other prefix additions may reconnect the stream. Removing prefixes filters locally without reconnecting.
 *
 * The subscription is the read model's own stream to the node, shared through
 * a {@link NodeEventHub} (network-bytes 2015), so a watched node's events
 * cross once.
 */

/**
 * Where the relay hands a node stream's push traffic: the command node's
 * subscription controller (design D10, `node-push-subscriptions.ts`). The
 * relay's stream to a node is shared by every window, so its push connection
 * is the controller's, never a window's.
 */
export interface RelayPushSink {
  /** A `gateway.connected` on the node's stream, with its push offer (or none). */
  upstreamConnected(nodeId: BackendId, offer: PushStreamOffer | null): void;
  /** The node's stream ended or was stopped; its push connection is gone. */
  upstreamClosed(nodeId: BackendId): void;
  /** A `push.changed` or `push.resync` frame from the node's stream. */
  upstreamFrame(nodeId: BackendId, event: string, payload: unknown): void;
  /** The node could not replay a gap (the relay's `resync` hint). */
  upstreamResync(nodeId: BackendId): void;
}

/**
 * The prefix a push hold asks the node's stream for. No event has it: push
 * frames are written to every connection whatever its filter, so a held
 * stream carries only them (and its connected and keepalive frames).
 */
export const PUSH_HOLD_EVENT_PREFIX = "push.";

export interface RelayNodes {
  link(nodeId: BackendId): ReadModelLink | null;
  subscribe(listener: () => void): () => void;
  isLeaf(): boolean;
}

interface Watch {
  watchId: string;
  nodeId: BackendId;
  prefixes: string[];
  expiresAt: number;
}

interface Relay {
  stream: NodeEventSubscription;
  prefixes: string[];
  subscribedPrefixes: string[];
  epoch: number;
}

// Portal badges and hover cards share a stable stream. Other prefixes grow
// monotonically until the last watch leaves, avoiding reconnects on shrink.
const PORTAL_PREFIXES: readonly string[] = [
  CHANGE_PROJECTION_CHANGED_EVENT,
  RESOURCE_CHANGED_EVENT,
  NATIVE_AGENT_ACTIVITY_EVENT,
];

const SWEEP_INTERVAL_MS = 15_000;

export class NodeEventRelay {
  private readonly watches = new Map<string, Watch>();
  private readonly relays = new Map<BackendId, Relay>();
  /** Nodes the push controller needs a stream to, counted (design D10). */
  private readonly pushHolds = new Map<BackendId, number>();
  private push: RelayPushSink | null = null;
  private unsubscribe: (() => void) | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;
  private readonly hub: NodeEventHub;

  constructor(
    private readonly options: {
      nodes: RelayNodes;
      emit: BackendEmit;
      fetchImpl?: typeof fetch;
      now?: () => number;
      /** The node streams shared with the read model (network-bytes 2015); one of its own otherwise. */
      eventHub?: NodeEventHub;
    },
  ) {
    this.hub =
      options.eventHub ??
      new NodeEventHub({
        link: (nodeId) => options.nodes.link(nodeId),
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribe = this.options.nodes.subscribe(() => this.sync());
  }

  stop(): void {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.watches.clear();
    this.sync();
  }

  /** The subscription controller that takes the node streams' push traffic. */
  attachPush(sink: RelayPushSink | null): void {
    this.push = sink;
  }

  /**
   * Keep a stream to `nodeId` while the push controller holds keys there,
   * even if no client watches it. The returned release is idempotent.
   */
  holdForPush(nodeId: BackendId): () => void {
    this.pushHolds.set(nodeId, (this.pushHolds.get(nodeId) ?? 0) + 1);
    this.sync();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.pushHolds.get(nodeId) ?? 1) - 1;
      if (count > 0) this.pushHolds.set(nodeId, count);
      else this.pushHolds.delete(nodeId);
      this.sync();
    };
  }

  /** The node's link while the relay may use it, for the push controller's calls. */
  link(nodeId: BackendId): ReadModelLink | null {
    if (!this.started || this.options.nodes.isLeaf()) return null;
    const link = this.options.nodes.link(nodeId);
    return link?.connected ? link : null;
  }

  /** Recovery hints only apply while a live lease still watches this node. */
  isWatched(nodeId: BackendId): boolean {
    const now = (this.options.now ?? Date.now)();
    return Array.from(this.watches.values()).some(
      (watch) => watch.nodeId === nodeId && watch.expiresAt > now,
    );
  }

  /** Create or renew a lease. Renewing may also change the node or its prefixes. */
  watch(args: Record<string, unknown>): NodeEventWatchResult {
    const nodeId = args.nodeId;
    if (!isBackendId(nodeId)) throw new Error("Expected nodeId to be a node identity.");
    const prefixes = parseNodeEventPrefixes(args.prefixes);
    if (args.watchId !== undefined && !isNodeEventWatchId(args.watchId)) {
      throw new Error("Expected watchId to be a watch identity.");
    }
    this.expire();
    const existing = args.watchId === undefined ? undefined : this.watches.get(args.watchId);
    if (!existing && this.watches.size >= MAX_NODE_EVENT_WATCHES) {
      throw new Error("Too many event watches are open on this command node.");
    }
    const watch: Watch = {
      watchId: (args.watchId as string | undefined) ?? randomUUID(),
      nodeId,
      prefixes,
      expiresAt: this.now() + NODE_EVENT_WATCH_TTL_MS,
    };
    this.watches.set(watch.watchId, watch);
    this.sync();
    return {
      watchId: watch.watchId,
      expiresAt: watch.expiresAt,
      renewed: existing !== undefined,
      perNodeEvents: true,
    };
  }

  /**
   * Renew several leases at once (`renew_node_event_watches`, network-bytes
   * 2016). Only the expiry moves; a lease this node does not hold answers
   * `renewed: false`, and its client leases it again with `watch`.
   */
  renew(watchIds: unknown): {
    watches: Array<{ watchId: string; renewed: boolean; expiresAt?: number }>;
  } {
    if (
      !Array.isArray(watchIds) ||
      watchIds.length > MAX_NODE_EVENT_WATCHES ||
      !watchIds.every((watchId) => isNodeEventWatchId(watchId))
    ) {
      throw new Error("Expected watchIds to be watch identities.");
    }
    const held = this.watches.size;
    this.expire();
    // A lease that lapsed takes its stream with it, as the sweep would.
    if (this.watches.size !== held) this.sync();
    const expiresAt = this.now() + NODE_EVENT_WATCH_TTL_MS;
    return {
      watches: (watchIds as string[]).map((watchId) => {
        const watch = this.watches.get(watchId);
        if (!watch) return { watchId, renewed: false };
        watch.expiresAt = expiresAt;
        return { watchId, renewed: true, expiresAt };
      }),
    };
  }

  unwatch(watchId: unknown): { removed: boolean } {
    if (!isNodeEventWatchId(watchId)) throw new Error("Expected watchId to be a watch identity.");
    const removed = this.watches.delete(watchId);
    if (removed) this.sync();
    return { removed };
  }

  /** Content-free counts, for diagnostics and tests. */
  diagnostics(): { watches: number; relays: Array<{ nodeId: BackendId; prefixes: string[] }> } {
    return {
      watches: this.watches.size,
      relays: [...this.relays].map(([nodeId, relay]) => ({ nodeId, prefixes: relay.prefixes })),
    };
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private expire(): void {
    const now = this.now();
    for (const [watchId, watch] of this.watches) {
      if (watch.expiresAt <= now) this.watches.delete(watchId);
    }
  }

  /** Bring the node streams in line with the live watches and connections. */
  private sync(): void {
    this.expire();
    const wanted = new Map<BackendId, Set<string>>();
    if (this.started && !this.options.nodes.isLeaf()) {
      for (const watch of this.watches.values()) {
        const prefixes = wanted.get(watch.nodeId) ?? new Set<string>();
        for (const prefix of watch.prefixes) prefixes.add(prefix);
        wanted.set(watch.nodeId, prefixes);
      }
      for (const nodeId of this.pushHolds.keys()) {
        const prefixes = wanted.get(nodeId) ?? new Set<string>();
        prefixes.add(PUSH_HOLD_EVENT_PREFIX);
        wanted.set(nodeId, prefixes);
      }
    }
    for (const [nodeId, relay] of this.relays) {
      if (!wanted.has(nodeId)) this.stopRelay(nodeId, relay);
    }
    for (const [nodeId, set] of wanted) {
      const link = this.options.nodes.link(nodeId);
      const current = this.relays.get(nodeId);
      if (!link?.connected) {
        if (current) this.stopRelay(nodeId, current);
        continue;
      }
      const prefixes = [...set].sort();
      const epoch = link.view.epoch;
      if (
        current &&
        current.epoch === epoch &&
        prefixes.every((prefix) =>
          current.subscribedPrefixes.some((held) => prefix.startsWith(held)),
        )
      ) {
        current.prefixes = prefixes;
        continue;
      }
      let subscribedPrefixes = [
        ...new Set([
          ...(current?.subscribedPrefixes ?? []),
          ...prefixes,
          ...(prefixes.some((prefix) => PORTAL_PREFIXES.includes(prefix)) ? PORTAL_PREFIXES : []),
        ]),
      ].sort();
      // Bound accumulated subscriptions even when a long-lived watch keeps
      // cycling arbitrary prefixes. A fresh stream recovers through resync.
      if (subscribedPrefixes.length > MAX_NODE_EVENT_WATCHES * MAX_NODE_EVENT_PREFIXES) {
        subscribedPrefixes = prefixes;
      }
      if (current && current.epoch === epoch) {
        // The shared stream reconnects from its cursor and its reopen resyncs
        // clients; one that already carried the prefixes resyncs them now, as
        // a new stream did before it was shared.
        current.prefixes = prefixes;
        current.subscribedPrefixes = subscribedPrefixes;
        if (!current.stream.setPrefixes(subscribedPrefixes)) this.relayResync(nodeId);
        continue;
      }
      if (current) this.stopRelay(nodeId, current);
      this.startRelay(nodeId, prefixes, subscribedPrefixes, epoch);
    }
    this.scheduleSweep();
  }

  private startRelay(
    nodeId: BackendId,
    prefixes: string[],
    subscribedPrefixes: string[],
    epoch: number,
  ): void {
    const relay: Relay = {
      prefixes,
      subscribedPrefixes,
      epoch,
      stream: undefined as unknown as NodeEventSubscription,
    };
    // Recorded first: a stream that is already open tells a new consumer so at once.
    this.relays.set(nodeId, relay);
    relay.stream = this.hub.subscribe(nodeId, epoch, {
      prefixes: subscribedPrefixes,
      // A fresh or resumed stream may have missed events since the client read.
      onOpen: () => {
        if (this.relays.get(nodeId) === relay) this.relayResync(nodeId);
      },
      onConnected: (info) => {
        if (this.relays.get(nodeId) === relay) this.push?.upstreamConnected(nodeId, info.push);
      },
      onClosed: () => {
        if (this.relays.get(nodeId) === relay) this.push?.upstreamClosed(nodeId);
      },
      onEvent: (event, payload, payloadJson) => {
        if (this.relays.get(nodeId) !== relay) return;
        if (event === NATIVE_EVENT_STREAM_CONNECTED_EVENT) {
          this.relayResync(nodeId);
          this.push?.upstreamResync(nodeId);
          return;
        }
        // This stream's push connection is the controller's (design D10).
        if (event === PUSH_CHANGED_EVENT || event === PUSH_RESYNC_EVENT) {
          this.push?.upstreamFrame(nodeId, event, payload);
          return;
        }
        // The node filters by prefix too; this keeps the relay's promise
        // even if it does not.
        if (
          !isRelayableEvent(event) ||
          !relay.prefixes.some((prefix) => event.startsWith(prefix))
        ) {
          return;
        }
        const frame: RelayedNodeEvent = { nodeId, kind: "event", event, payload };
        // Forwarded unchanged: the ring splices the node's own payload text
        // into the frame instead of serialising the parsed copy (G-11). The
        // text is in `JSON.stringify(frame)`'s key order.
        if (payloadJson !== undefined) {
          withSerializedJson(
            frame,
            `{"nodeId":${JSON.stringify(nodeId)},"kind":"event","event":${JSON.stringify(event)},"payload":${payloadJson}}`,
          );
        }
        this.options.emit(relayedNodeEvents.at(nodeId), frame);
      },
    });
  }

  private stopRelay(nodeId: BackendId, relay: Relay): void {
    relay.stream.close();
    if (this.relays.get(nodeId) !== relay) return;
    this.relays.delete(nodeId);
    this.push?.upstreamClosed(nodeId);
  }

  private relayResync(nodeId: BackendId): void {
    const frame: RelayedNodeEvent = { nodeId, kind: "resync" };
    this.options.emit(relayedNodeEvents.at(nodeId), frame);
  }

  /** Expired leases are swept while any exist, so a vanished client's stream closes. */
  private scheduleSweep(): void {
    if (this.watches.size === 0 || !this.started) {
      if (this.sweepTimer) clearInterval(this.sweepTimer);
      this.sweepTimer = null;
      return;
    }
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sync(), SWEEP_INTERVAL_MS);
    (this.sweepTimer as { unref?: () => void }).unref?.();
  }
}
