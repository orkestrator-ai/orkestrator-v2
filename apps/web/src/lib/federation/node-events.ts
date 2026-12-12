/**
 * Another node's events, for portal views (`@orkestrator/protocol/node-events`).
 *
 * Reads of another node go through the command node (`invoke_on_node`); this
 * is the matching subscription. A view names a node and the events it
 * applies, and is told when to read:
 *
 * - `onResync` runs once the subscription is in place, and again whenever
 *   events from that node may have been missed. Read (or re-read) everything
 *   shown from that node then. Nothing else should trigger the first read, so
 *   a read can never precede the subscription it is an increment base for.
 * - `onEvent` delivers each named event afterwards.
 *
 * One lease per node covers every view's events; it is renewed while any view
 * still subscribes and dropped with the last one. Every lease the window holds
 * is renewed in one call every 30 s (`renew_node_event_watches`,
 * network-bytes 2016); a command node from before that call renews each
 * lease with `watch_node_events`. The renewal keeps running in a hidden
 * window, whose remote prompts and attention still arrive on these leases;
 * a lease that lapsed anyway (a suspended or throttled tab) is renewed at once
 * when the window is shown again, and comes back unrenewed, so it is leased
 * again and its views resync. The command node's own
 * resources (shown from its self summary) need no relay and are subscribed
 * on the command scope directly.
 *
 * Frames arrive under the watched node's own name, on a stream each transport
 * scopes to what is listened to: the gateway client's own, or the desktop main
 * process's relay. No backend sends the old shared name any more (retired with
 * legacy support on 2026-11-14, to-do 8108 (retired)); the authoritative listener on it
 * (`ensureListening`) stays only as the command node's main-stream reconnect
 * hook, which resyncs every watch.
 */

import type { BackendId } from "@orkestrator/protocol/federation";
import {
  isRelayedNodeEvent,
  NODE_EVENT_WATCH_RENEW_MS,
  RELAYED_NODE_EVENT,
  relayedNodeEventName,
} from "@orkestrator/protocol/node-events";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { portalNodesApi } from "@/lib/node-scope/domains/nodes";
import { portalStore } from "@/lib/portal/portal-store";
import { commandScopeListen, commandScopeListenAuthoritative } from "@/lib/portal/command-scope";
import { createLogger, formatLogError } from "@/lib/logger";

const log = createLogger("web.federation");

export interface NodeEventSubscriber {
  /** Exact event names. */
  events: readonly string[];
  onEvent: (event: string, payload: unknown) => void;
  onResync: () => void;
}

interface NodeWatch {
  nodeId: BackendId;
  subscribers: Set<NodeEventSubscriber>;
  /** Chosen here, so a renewal after a lost answer names the same lease. */
  watchId: string;
  /** The events the command node last confirmed watching, joined. */
  confirmedKey: string | null;
  /** Subscribers that have not had their first resync yet. */
  unsynced: Set<NodeEventSubscriber>;
  syncing: boolean;
  /** Invalidates a pending confirmation after renewal or command reconnect. */
  revision: number;
  dirty: boolean;
  /** Stops the listener on this node's own event name, once one is in place. */
  stopPerNodeListener: (() => void) | null;
}

const watches = new Map<BackendId, NodeWatch>();
let listening: Promise<void> | null = null;
/** The window's one renewal timer, while it holds any lease. */
let renewTimer: ReturnType<typeof setInterval> | null = null;
let stopVisibilityListener: (() => void) | null = null;
/** Until when the command node is taken to lack `renew_node_event_watches`. */
let batchedRenewalUnsupportedUntil = 0;
/** An older command node is asked again after this long (it may have been updated). */
const BATCHED_RENEWAL_RECHECK_MS = 10 * 60_000;

function resync(subscribers: Iterable<NodeEventSubscriber>): void {
  for (const subscriber of subscribers) {
    try {
      subscriber.onResync();
    } catch (error) {
      log.error("resync-handler.failed", { error: formatLogError(error) });
    }
  }
}

function applyRelayedFrame(payload: unknown): void {
  if (!isRelayedNodeEvent(payload)) return;
  const watch = watches.get(payload.nodeId);
  if (!watch) return;
  if (payload.kind === "resync") {
    resync(watch.subscribers);
    return;
  }
  for (const subscriber of watch.subscribers) {
    if (!subscriber.events.includes(payload.event)) continue;
    try {
      subscriber.onEvent(payload.event, payload.payload);
    } catch (error) {
      log.error("event-handler.failed", {
        eventName: payload.event,
        error: formatLogError(error),
      });
    }
  }
}

function ensureListening(): Promise<void> {
  listening ??= commandScopeListenAuthoritative<unknown>(
    RELAYED_NODE_EVENT,
    ({ payload }) => applyRelayedFrame(payload),
    {
      // The command node's own stream reconnected: it may have restarted and
      // lost every lease, and relayed events may have been missed.
      onResync: () => {
        batchedRenewalUnsupportedUntil = 0;
        for (const watch of watches.values()) {
          watch.revision++;
          watch.confirmedKey = null;
          for (const subscriber of watch.subscribers) watch.unsynced.add(subscriber);
          void syncWatch(watch);
        }
      },
    },
  ).then(
    () => undefined,
    (error: unknown) => {
      listening = null;
      throw error;
    },
  );
  return listening;
}

/**
 * Resolves once the stream carrying this node is open, so the first read that
 * follows cannot precede the subscription it is an increment base for.
 */
async function listenPerNode(watch: NodeWatch): Promise<void> {
  if (watch.stopPerNodeListener) return;
  watch.stopPerNodeListener = await commandScopeListen<unknown>(
    relayedNodeEventName(watch.nodeId),
    ({ payload }) => applyRelayedFrame(payload),
  );
}

function stopListeningPerNode(watch: NodeWatch): void {
  watch.stopPerNodeListener?.();
  watch.stopPerNodeListener = null;
}

function eventsKey(watch: NodeWatch): string {
  const events = new Set<string>();
  for (const subscriber of watch.subscribers)
    for (const event of subscriber.events) events.add(event);
  return [...events].sort().join(",");
}

/** Bring the node's lease in line with its subscribers, then resync whoever needs it. */
async function syncWatch(watch: NodeWatch): Promise<void> {
  if (watch.syncing) {
    watch.dirty = true;
    return;
  }
  watch.syncing = true;
  try {
    do {
      watch.dirty = false;
      if (watches.get(watch.nodeId) !== watch) return;
      const key = eventsKey(watch);
      const revision = watch.revision;
      let live = true;
      try {
        await ensureListening();
        if (watches.get(watch.nodeId) !== watch) return;
        if (key && key !== watch.confirmedKey) {
          const result = await portalNodesApi().watch_node_events({
            nodeId: watch.nodeId,
            prefixes: key.split(","),
            watchId: watch.watchId,
          });
          if (watches.get(watch.nodeId) !== watch) {
            await portalNodesApi()
              .unwatch_node_events({ watchId: watch.watchId })
              .catch(() => undefined);
            return;
          }
          await listenPerNode(watch);
          if (watches.get(watch.nodeId) !== watch) {
            stopListeningPerNode(watch);
            return;
          }
          if (watch.revision !== revision) continue;
          watch.confirmedKey = key;
          // A lease the command node had lost: whatever it relayed is incomplete.
          if (!result.renewed)
            for (const subscriber of watch.subscribers) watch.unsynced.add(subscriber);
        }
      } catch {
        // An unreachable command node, or a failed watch. Views still read
        // once; renewal retries the lease.
        live = false;
      }
      if (watches.get(watch.nodeId) !== watch) return;
      const confirmed = new Set(watch.confirmedKey?.split(",") ?? []);
      const pending = [...watch.unsynced].filter(
        (subscriber) =>
          watch.subscribers.has(subscriber) &&
          (!live || subscriber.events.every((event) => confirmed.has(event))),
      );
      for (const subscriber of pending) watch.unsynced.delete(subscriber);
      resync(pending);
      if (!live) watch.confirmedKey = null;
    } while (watch.dirty);
  } finally {
    watch.syncing = false;
  }
}

/** Resend the lease itself; an expired one comes back unrenewed and resyncs its views. */
function releaseWatch(watch: NodeWatch): void {
  if (watches.get(watch.nodeId) !== watch) return;
  watch.revision++;
  watch.confirmedKey = null;
  void syncWatch(watch);
}

/**
 * Renew every lease this window holds (network-bytes 2016): the confirmed
 * ones in one `renew_node_event_watches`, any other through its own sync.
 */
async function renewAll(): Promise<void> {
  const settled: NodeWatch[] = [];
  for (const watch of watches.values()) {
    if (watch.confirmedKey !== null && !watch.syncing && !watch.dirty) settled.push(watch);
    else releaseWatch(watch);
  }
  if (settled.length === 0) return;
  if (Date.now() >= batchedRenewalUnsupportedUntil) {
    try {
      const answer = await portalNodesApi().renew_node_event_watches({
        watchIds: settled.map((watch) => watch.watchId),
      });
      // A malformed answer renews nothing here; each lease is sent again.
      const renewed = new Set(
        (Array.isArray(answer?.watches) ? answer.watches : [])
          .filter((entry) => entry?.renewed === true)
          .map((entry) => entry.watchId),
      );
      for (const watch of settled) if (!renewed.has(watch.watchId)) releaseWatch(watch);
      return;
    } catch (error) {
      if (incompatibility(error, "renew_node_event_watches")?.code === "unknown-command") {
        batchedRenewalUnsupportedUntil = Date.now() + BATCHED_RENEWAL_RECHECK_MS;
      }
      // Otherwise each lease retries on its own, as before; a command node that
      // cannot be reached fails those too, and the views still read.
    }
  }
  for (const watch of settled) releaseWatch(watch);
}

function ensureRenewing(): void {
  renewTimer ??= setInterval(() => void renewAll(), NODE_EVENT_WATCH_RENEW_MS);
  if (stopVisibilityListener || typeof document === "undefined") return;
  const onVisibility = () => {
    if (document.visibilityState === "visible" && watches.size > 0) void renewAll();
  };
  document.addEventListener("visibilitychange", onVisibility);
  stopVisibilityListener = () => document.removeEventListener("visibilitychange", onVisibility);
}

function stopRenewing(): void {
  if (renewTimer) clearInterval(renewTimer);
  renewTimer = null;
  stopVisibilityListener?.();
  stopVisibilityListener = null;
}

function subscribeSelf(subscriber: NodeEventSubscriber): () => void {
  const stops: Array<() => void> = [];
  let released = false;
  let ready = false;
  const resyncWhenReady = () => {
    if (ready && !released) resync([subscriber]);
  };
  void Promise.allSettled(
    subscriber.events.map((event, index) =>
      commandScopeListenAuthoritative<unknown>(
        event,
        ({ payload }) => {
          if (!released) subscriber.onEvent(event, payload);
        },
        { onResync: index === 0 ? resyncWhenReady : () => undefined },
      ).then((stop) => {
        if (released) stop();
        else stops.push(stop);
      }),
    ),
  ).then(() => {
    ready = true;
    resyncWhenReady();
  });
  return () => {
    released = true;
    for (const stop of stops) stop();
  };
}

/** Subscribe a view to the command node's own events, on the command scope. */
export function subscribeCommandNodeEvents(subscriber: NodeEventSubscriber): () => void {
  return subscribeSelf(subscriber);
}

/** Subscribe a view to another node's events; returns the release function. */
export function subscribeNodeEvents(
  nodeId: BackendId,
  subscriber: NodeEventSubscriber,
): () => void {
  if (nodeId === portalStore.getState().selfId) return subscribeSelf(subscriber);
  let watch = watches.get(nodeId);
  if (!watch) {
    watch = {
      nodeId,
      subscribers: new Set(),
      watchId: crypto.randomUUID(),
      confirmedKey: null,
      unsynced: new Set(),
      syncing: false,
      revision: 0,
      dirty: false,
      stopPerNodeListener: null,
    };
    watches.set(nodeId, watch);
    ensureRenewing();
  }
  const current = watch;
  current.subscribers.add(subscriber);
  current.unsynced.add(subscriber);
  void syncWatch(current);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    current.subscribers.delete(subscriber);
    current.unsynced.delete(subscriber);
    if (current.subscribers.size > 0) {
      void syncWatch(current);
      return;
    }
    stopListeningPerNode(current);
    watches.delete(nodeId);
    if (watches.size === 0) stopRenewing();
    // The lease expires on its own if this is lost.
    void Promise.resolve()
      .then(() => portalNodesApi().unwatch_node_events({ watchId: current.watchId }))
      .catch(() => undefined);
  };
}

/** Test seam. */
export function resetNodeEventsForTests(): void {
  for (const watch of watches.values()) stopListeningPerNode(watch);
  watches.clear();
  stopRenewing();
  listening = null;
  batchedRenewalUnsupportedUntil = 0;
}
