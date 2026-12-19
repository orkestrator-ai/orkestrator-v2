import type { BackendId } from "@orkestrator/protocol/federation";
import { subscribeCommandNodeEvents, subscribeNodeEvents } from "@/lib/federation/node-events";
import { listNodeActionRequests, portalStore, type NodeActionRequestView } from "./portal-store";

export const NODE_ACTION_REQUESTS_CHANGED_EVENT = "node-action-requests-changed";

export function actionKey(request: NodeActionRequestView): string {
  return JSON.stringify([request.owner, request.requestId]);
}

/**
 * One window queue, independent of the selected workspace. Each owner has
 * its own snapshot and subscription. A slow or disconnected machine must
 * neither hold up another machine's dialog nor clear its pending requests.
 */
export function watchActionRequests(
  publish: (pending: NodeActionRequestView[], answering: boolean) => void,
) {
  const sources = new Map<BackendId | undefined, ReturnType<typeof watch>>();
  const emit = () => {
    const active = Array.from(sources.values());
    publish(
      active.flatMap((source) => source.rows),
      active.some((source) => source.answering.size > 0),
    );
  };

  function watch(owner?: BackendId) {
    let revision = 0;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    const answering = new Set<string>();
    const source = {
      answering,
      rows: [] as NodeActionRequestView[],
      // Optimistic dismissal while a long-running action executes. Even a
      // lost reply requires a new snapshot before offering the action again.
      dismiss(id: string) {
        if (stopped || !source.rows.some((row) => row.requestId === id)) return;
        answering.add(id);
        source.rows = source.rows.filter((row) => row.requestId !== id);
        emit();
        return () => {
          answering.delete(id);
          refresh();
        };
      },
      refresh,
      stop() {
        stopped = true;
        clearTimeout(retry);
        unsubscribe();
      },
    };

    function refresh() {
      if (stopped) return;
      clearTimeout(retry);
      const read = ++revision;
      void listNodeActionRequests(owner)
        .then((rows) => {
          if (stopped || read !== revision) return;
          delay = 1000;
          const ownerName = owner
            ? portalStore.getState().nodes.find((node) => node.nodeId === owner)?.view
                .displayName || owner
            : undefined;
          source.rows = rows
            .filter((row) => !answering.has(row.requestId))
            .map((row) => ({
              ...row,
              // Open records may carry extra fields. Only the subscription
              // establishes the owner, never the request or its target.
              owner,
              ownerName,
              targets: row.targets.map((target) =>
                ownerName && target.nodeId === owner ? { ...target, nodeName: ownerName } : target,
              ),
            }));
          emit();
        })
        .catch(() => {
          if (stopped || read !== revision) return;
          // A missed initial read otherwise leaves the queue empty until
          // another request arrives. Retry reads only, never decisions.
          retry = setTimeout(refresh, delay);
          delay = Math.min(delay * 2, 60_000);
        });
    }
    const subscriber = {
      events: [NODE_ACTION_REQUESTS_CHANGED_EVENT],
      onEvent: refresh,
      onResync: refresh,
    };
    const unsubscribe = owner
      ? subscribeNodeEvents(owner, subscriber)
      : subscribeCommandNodeEvents(subscriber);
    return source;
  }

  function sync() {
    const { nodes, selfId } = portalStore.getState();
    const available = new Set(
      nodes.filter((node) => node.available && node.nodeId !== selfId).map((node) => node.nodeId),
    );
    let removed = false;
    for (const [id, source] of Array.from(sources)) {
      if (!id || available.has(id)) continue;
      source.stop();
      sources.delete(id);
      removed = true;
    }
    if (removed) emit();
    for (const id of available) {
      if (!sources.has(id)) sources.set(id, watch(id));
    }
  }

  sources.set(undefined, watch());
  const unsubscribe = portalStore.store.subscribe(sync);
  sync();
  return {
    refresh: (request: NodeActionRequestView) => sources.get(request.owner)?.refresh(),
    dismiss: (request: NodeActionRequestView) =>
      sources.get(request.owner)?.dismiss(request.requestId),
    stop() {
      unsubscribe();
      for (const source of sources.values()) source.stop();
      sources.clear();
    },
  };
}
