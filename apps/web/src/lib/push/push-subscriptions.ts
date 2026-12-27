import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  PushSubscriptionClient,
  type PushClientTimers,
  type PushKeyChange,
  type PushClientDiagnostics,
} from "@orkestrator/protocol/push-client";
import {
  PUSH_CHANGED_EVENT,
  PUSH_RESYNC_EVENT,
  PUSH_STREAM_STATE_EVENT,
  parsePushStreamState,
} from "@orkestrator/protocol/push-events";
import { createLogger, formatLogError } from "@/lib/logger";
import { backendForScope } from "@/lib/backend/scope-backend";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { windowScopeOf } from "@/lib/node-scope/window-scope";
import { appCommandScope, defineScopedSlot, listenInScope } from "@/lib/node-scope-slots";

const log = createLogger("web.push");

/**
 * The window's push subscriptions to one node (docs/architecture/push-events.md).
 *
 * One {@link PushSubscriptionClient} per node scope, created when the first
 * view subscribes. It hears the transport's `push-stream-state` (what each
 * `gateway.connected` offered, and when the stream drops) and the stream's
 * `push.changed` / `push.resync` frames, and sends the window's whole set with
 * `push_set_subscriptions`.
 *
 * While the document is hidden the set sent is empty, so the backend observes
 * nothing for this window; returning sends it again, and the answer's stamps
 * say what moved meanwhile. A node that offers no push (an older backend) leaves every key unhealthy, and views keep
 * their polling cadence.
 *
 * Another node's scope (a leaf shown in-tree) subscribes through the window's
 * command node (design D10): its client sends its set with `nodeId` on the
 * command node's own stream, whose subscription controller holds the node's
 * keys for every window, and it hears that stream's frames, acting on the
 * changes that name its node. Its keys are healthy only while the command
 * node answers them; a command node that does not offer `nodes` leaves them
 * on their polling cadence.
 */
interface PushSlot {
  client: PushSubscriptionClient | null;
  stops: Array<() => void>;
  relayedRevision: number;
}

const pushSlot = defineScopedSlot<PushSlot>("push-subscriptions", (scope) => {
  const slot: PushSlot = { client: null, stops: [], relayedRevision: 0 };
  scope.onDispose("push-subscriptions", () => {
    for (const stop of slot.stops.splice(0)) stop();
    slot.client?.dispose();
    slot.client = null;
  });
  return slot;
});

/**
 * Whose stream a scope's set rides (design D10): its own for the command
 * scope; the window's command scope, naming the node, for any other.
 */
export function pushRouteFor(scope: NodeScope): { stream: NodeScope; nodeId?: string } {
  if (scope.role !== "leaf") return { stream: scope };
  let command: NodeScope | null = null;
  try {
    command = windowScopeOf(scope)?.commandScope() ?? null;
  } catch {
    command = null;
  }
  if (!command || command === scope || command.disposed) return { stream: scope };
  return { stream: command, nodeId: scope.nodeId };
}

const runtimeTimers: PushClientTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Test seam: the timers later clients and first-read waits use (a `ManualClock`). */
let clientTimers: PushClientTimers | undefined;

/** Tests: drive later clients and first-read waits on `timers`; `undefined` restores the runtime's. */
export function setPushClientTimersForTests(timers: PushClientTimers | undefined): void {
  clientTimers = timers;
}

function attach(scope: NodeScope, slot: PushSlot): PushSubscriptionClient {
  const route = pushRouteFor(scope);
  const owner = route.nodeId === undefined ? null : pushSlot(route.stream);
  const client = new PushSubscriptionClient({
    setSubscriptions: (args, signal) =>
      route.stream.disposed
        ? Promise.resolve({ status: "refused", reason: "stream-unknown" })
        : backendForScope(route.stream).setPushSubscriptions(args, signal),
    onListenerError: (error) => log.error("listener.failed", { error: formatLogError(error) }),
    ...(route.nodeId === undefined || owner === null
      ? {}
      : {
          nodeId: route.nodeId,
          // This node's changes come on the command node's stream, so its own
          // transport has not heard of them: end its joined reads here.
          beforeChange: () => scope.client.endReadJoining?.(),
          nextSetRevision: (previous: number) => {
            owner.relayedRevision = Math.max(previous, owner.relayedRevision) + 1;
            return owner.relayedRevision;
          },
        }),
    ...(clientTimers ? { timers: clientTimers } : {}),
  });
  slot.client = client;
  const listenFor = (event: string, handler: (payload: unknown) => void) => {
    let stopped = false;
    let unlisten: (() => void) | null = null;
    void listenInScope<unknown>(route.stream, event, handler)
      .then((stop) => {
        if (stopped) stop();
        else unlisten = stop;
      })
      .catch((error: unknown) => {
        log.error("subscribe.failed", { error: formatLogError(error) });
      });
    slot.stops.push(() => {
      stopped = true;
      unlisten?.();
    });
  };
  listenFor(PUSH_STREAM_STATE_EVENT, (payload) => {
    const state = parsePushStreamState(payload);
    if (!state) return;
    if (state.state === "connected") client.streamConnected(state.offer);
    else client.streamDisconnected();
  });
  listenFor(PUSH_CHANGED_EVENT, (payload) => client.accept(PUSH_CHANGED_EVENT, payload));
  listenFor(PUSH_RESYNC_EVENT, (payload) => client.accept(PUSH_RESYNC_EVENT, payload));
  if (typeof document !== "undefined") {
    const onVisibility = () => client.setPaused(document.visibilityState === "hidden");
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    slot.stops.push(() => document.removeEventListener("visibilitychange", onVisibility));
  }
  return client;
}

/** The node's push client, attached on first use. */
export function pushClientFor(scope: NodeScope = appCommandScope()): PushSubscriptionClient {
  const slot = pushSlot(scope);
  return slot.client ?? attach(scope, slot);
}

/** Content-free counters for diagnostics; `null` before any view subscribed. */
export function pushDiagnostics(
  scope: NodeScope = appCommandScope(),
): PushClientDiagnostics | null {
  return pushSlot(scope).client?.diagnostics() ?? null;
}

/** Tests: drop the node's client and its listeners. */
export function resetPushSubscriptionsForTests(scope: NodeScope = appCommandScope()): void {
  const slot = pushSlot(scope);
  for (const stop of slot.stops.splice(0)) stop();
  slot.client?.dispose();
  slot.client = null;
}

const noop = () => undefined;
type SubscriptionState = "healthy" | "recovering" | "polling";

/** A client attached on first use learns of a stream already open within this. */
export const PUSH_STREAM_KNOWN_WAIT_MS = 50;
/** The longest a view waits for its subscription before it reads anyway. */
export const PUSH_FIRST_READ_WAIT_MS = 1_500;

const polling = (): SubscriptionState => "polling";

/**
 * Subscribes a mounted view to one topic key while `enabled`, calling
 * `onChange` for every change the node announces, and answers whether the
 * subscription is healthy: while it is, the view may slow its own polling to
 * the recovery cadence; while it is not, it keeps its old cadence.
 *
 * With `inline` the view takes transcript deltas inside its frames
 * (`change.transcript`, design D4) where the node offers them.
 *
 * Unmounting or disabling releases the subscription and nothing else: the
 * work the view was showing goes on (invariant 2).
 */
export function usePushSubscription(
  scope: NodeScope,
  topic: string,
  key: string,
  enabled: boolean,
  onChange: (change: PushKeyChange) => void,
  { inline = false }: { inline?: boolean } = {},
): SubscriptionState {
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  useEffect(() => {
    if (!enabled) return;
    return pushClientFor(scope).subscribe(topic, key, (change) => onChangeRef.current(change), {
      inline,
    });
  }, [enabled, inline, key, scope, topic]);
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? pushClientFor(scope).onHealthChange(listener) : noop),
    [enabled, scope],
  );
  const state = useCallback((): SubscriptionState => {
    const client = enabled ? pushSlot(scope).client : null;
    if (client?.isHealthy(topic, key)) return "healthy";
    return client?.state() === "recovering" ? "recovering" : "polling";
  }, [enabled, key, scope, topic]);
  return useSyncExternalStore(subscribe, state, polling);
}

/**
 * Whether a view that reads once its subscription is answered may read now.
 * The first answer is itself a reason to read, so a view that also reads on
 * mount reads twice. True after a moment when no stream that offers push is
 * up, and after {@link PUSH_FIRST_READ_WAIT_MS} whatever happened.
 */
export function usePushFirstRead(
  scope: NodeScope,
  topic: string,
  key: string,
  enabled: boolean,
): boolean {
  // One subscription's wait: another scope, key or enable starts a new one.
  const wait = useMemo(
    () => (enabled ? { scope, topic, key } : null),
    [enabled, key, scope, topic],
  );
  const [readyFor, setReadyFor] = useState<object | null>(null);
  useEffect(() => {
    if (!wait) return;
    const client = pushClientFor(wait.scope);
    const check = () => {
      if (!client.isAnswerPending(wait.topic, wait.key)) setReadyFor(wait);
    };
    // Told of the stream before the client has taken it up: not an answer yet.
    const stop = client.onHealthChange(() => {
      if (client.state() !== "connecting") check();
    });
    const timers = clientTimers ?? runtimeTimers;
    const timer = timers.setTimeout(() => setReadyFor(wait), PUSH_FIRST_READ_WAIT_MS);
    const first = timers.setTimeout(check, PUSH_STREAM_KNOWN_WAIT_MS);
    return () => {
      stop();
      timers.clearTimeout(first);
      timers.clearTimeout(timer);
    };
  }, [wait]);
  return wait !== null && readyFor === wait;
}
