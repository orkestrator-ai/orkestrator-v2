import type { BackendId } from "@orkestrator/protocol/federation";
import { subscribeCommandNodeEvents, subscribeNodeEvents } from "@/lib/federation/node-events";
import { createLogger } from "@/lib/logger";
import { parseActionRequestRow, type NodeActionRequestNotice } from "./action-request-rows";
import { listNodeActionRequests } from "./action-request-calls";
import { portalStore, type NodeActionRequestView } from "./portal-store";

import { actionKey, NODE_ACTION_REQUESTS_CHANGED_EVENT } from "./action-request-key";

export { actionKey, NODE_ACTION_REQUESTS_CHANGED_EVENT } from "./action-request-key";

const log = createLogger("web.federation");

/** A request this window cannot review, with the machine that holds it. */
export type ActionRequestNotice = NodeActionRequestNotice &
  Pick<NodeActionRequestView, "owner" | "ownerName">;

export interface ActionQueueSnapshot {
  /** Requests this window can review, from every owner. */
  pending: NodeActionRequestView[];
  /** `actionKey`s of the decisions this window has in flight. */
  answering: ReadonlySet<string>;
  /** Pending requests that need a newer client or carry a malformed record. */
  notices: ActionRequestNotice[];
}

export interface ActionRequestDecision {
  /** Settle the decision: forget the dismissal and reconcile the owner. */
  finish(): void;
}

/**
 * One window queue, independent of the selected workspace. Each owner has
 * its own snapshot and subscription. A slow or disconnected machine must
 * neither hold up another machine's dialog nor clear its pending requests:
 * a disconnected owner keeps its last snapshot until it reconnects, and only
 * a machine that leaves the fleet takes its requests with it. An
 * owner expires a request only when it is next asked, and announces nothing
 * at the deadline, so the queue drops the request then by itself.
 */
export function watchActionRequests(
  publish: (snapshot: ActionQueueSnapshot) => void,
  timers: ActionRequestTimers = DEFAULT_TIMERS,
) {
  const sources = new Map<BackendId | undefined, ReturnType<typeof watch>>();
  const emit = () => {
    const active = Array.from(sources.entries());
    publish({
      pending: active.flatMap(([, source]) => source.rows),
      answering: new Set(
        active.flatMap(([owner, source]) =>
          Array.from(source.answering, (requestId) => actionKey({ owner, requestId })),
        ),
      ),
      notices: active.flatMap(([, source]) => source.notices),
    });
  };

  function watch(owner?: BackendId) {
    let revision = 0;
    let stopped = false;
    let suspended = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    // Requests the owner still listed after their deadline by this window's
    // clock. The clocks differ, and the owner's decides.
    let overdue = new Set<string>();
    let delay = 1000;
    let unsubscribe: (() => void) | undefined;
    const answering = new Set<string>();
    const source = {
      answering,
      rows: [] as NodeActionRequestView[],
      notices: [] as ActionRequestNotice[],
      // Optimistic dismissal while a long-running action executes. Even a
      // lost reply requires a new snapshot before offering the action again.
      dismiss(id: string): ActionRequestDecision | undefined {
        if (stopped) return;
        // A computer that slept wakes before its timers have caught up.
        if (dropExpired()) refresh();
        if (!source.rows.some((row) => row.requestId === id)) return;
        answering.add(id);
        source.rows = source.rows.filter((row) => row.requestId !== id);
        emit();
        let finished = false;
        return {
          finish() {
            if (finished) return;
            finished = true;
            answering.delete(id);
            // A disconnected owner reconciles on reconnect; until then the
            // decided request stays dismissed.
            if (stopped || suspended) emit();
            else refresh();
          },
        };
      },
      refresh,
      /** The owner is disconnected: keep its snapshot, stop reading it. */
      suspend() {
        if (stopped || suspended) return;
        suspended = true;
        // A read already on its way describes the machine before it left.
        revision++;
        timers.clear(retry);
        unsubscribe?.();
        unsubscribe = undefined;
      },
      /** Back online: the subscription's resync reads a fresh snapshot. */
      resume() {
        if (stopped || !suspended) return;
        suspended = false;
        delay = 1000;
        subscribe();
      },
      stop() {
        stopped = true;
        revision++;
        timers.clear(retry);
        timers.clear(expiry);
        unsubscribe?.();
        unsubscribe = undefined;
      },
      isSuspended: () => suspended,
    };

    /** Drop every request past its deadline; whether there was one. */
    function dropExpired(): boolean {
      const now = timers.now();
      const kept = source.rows.filter(
        (row) => overdue.has(row.requestId) || !(deadline(row) <= now),
      );
      if (kept.length === source.rows.length) return false;
      source.rows = kept;
      emit();
      return true;
    }

    /**
     * Wake at the next deadline, also while the owner is disconnected, and at
     * least every minute, since a timer does not count the time asleep.
     */
    function watchExpiry() {
      timers.clear(expiry);
      expiry = undefined;
      const dated = source.rows.filter((row) => !Number.isNaN(deadline(row)));
      if (!dated.length) return;
      const now = timers.now();
      const waits = dated
        .filter((row) => !overdue.has(row.requestId))
        .map((row) => Math.max(0, deadline(row) - now));
      expiry = timers.set(
        () => {
          const dropped = dropExpired();
          watchExpiry();
          if (dropped || overdue.size) refresh();
        },
        Math.min(EXPIRY_CHECK_MS, ...waits),
      );
    }

    function refresh() {
      if (stopped || suspended) return;
      timers.clear(retry);
      retry = undefined;
      const read = ++revision;
      const askedAt = timers.now();
      void listNodeActionRequests(owner)
        .then((rows) => {
          if (stopped || read !== revision) return;
          delay = 1000;
          const ownerName = owner
            ? portalStore.getState().nodes.find((node) => node.nodeId === owner)?.view
                .displayName || owner
            : undefined;
          const accepted: NodeActionRequestView[] = [];
          const notices: ActionRequestNotice[] = [];
          let unusable = 0;
          for (const raw of rows) {
            const parsed = parseActionRequestRow(raw);
            if (!parsed) {
              unusable++;
              continue;
            }
            if ("notice" in parsed) {
              notices.push({ ...parsed.notice, owner, ownerName });
              continue;
            }
            const { row } = parsed;
            if (answering.has(row.requestId)) continue;
            accepted.push({
              ...row,
              // Open records may carry extra fields. Only the subscription
              // establishes the owner, never the request or its target.
              owner,
              ownerName,
              targets: row.targets.map((target) =>
                ownerName && target.nodeId === owner ? { ...target, nodeName: ownerName } : target,
              ),
            });
          }
          if (notices.length || unusable) {
            // Counts only: a record's fields are the coordinator's words.
            log.warn("action-requests.rows-skipped", {
              unsupported: notices.filter((notice) => notice.problem === "unsupported").length,
              invalid: notices.filter((notice) => notice.problem === "invalid").length + unusable,
            });
          }
          source.rows = accepted;
          source.notices = notices;
          overdue = new Set(
            accepted.filter((row) => deadline(row) <= askedAt).map((row) => row.requestId),
          );
          emit();
          watchExpiry();
        })
        .catch(() => {
          if (stopped || suspended || read !== revision) return;
          // A missed initial read otherwise leaves the queue empty until
          // another request arrives. Retry reads only, never decisions.
          retry = timers.set(() => {
            retry = undefined;
            refresh();
          }, delay);
          delay = Math.min(delay * 2, 60_000);
        });
    }
    function subscribe() {
      const subscriber = {
        events: [NODE_ACTION_REQUESTS_CHANGED_EVENT],
        onEvent: refresh,
        onResync: refresh,
      };
      unsubscribe = owner
        ? subscribeNodeEvents(owner, subscriber)
        : subscribeCommandNodeEvents(subscriber);
    }
    subscribe();
    return source;
  }

  function sync() {
    const { nodes, selfId } = portalStore.getState();
    const known = new Map(
      nodes.filter((node) => node.nodeId !== selfId).map((node) => [node.nodeId, node]),
    );
    let removed = false;
    for (const [id, source] of Array.from(sources)) {
      if (!id) continue;
      const node = known.get(id);
      if (!node) {
        // Left the fleet: nothing can decide its requests from here.
        source.stop();
        sources.delete(id);
        removed = true;
      } else if (node.available) source.resume();
      else source.suspend();
    }
    if (removed) emit();
    for (const [id, node] of known) {
      if (node.available && !sources.has(id)) sources.set(id, watch(id));
    }
  }

  sources.set(undefined, watch());
  const unsubscribe = portalStore.store.subscribe(sync);
  sync();
  return {
    refresh: (request: Pick<NodeActionRequestView, "owner">) =>
      sources.get(request.owner)?.refresh(),
    /** Dismiss a request while this window decides it; undefined when it is not listed. */
    dismiss: (request: Pick<NodeActionRequestView, "owner" | "requestId">) =>
      sources.get(request.owner)?.dismiss(request.requestId),
    /** Whether the owner is disconnected, keeping its last snapshot. */
    ownerUnavailable: (owner: BackendId | undefined) => !!sources.get(owner)?.isSuspended(),
    stop() {
      unsubscribe();
      for (const source of sources.values()) source.stop();
      sources.clear();
    },
  };
}

/** The longest an open queue goes without looking at its deadlines. */
const EXPIRY_CHECK_MS = 60_000;

/** NaN, which no comparison matches, for a request without a readable deadline. */
const deadline = (row: NodeActionRequestView) => Date.parse(row.expiresAt ?? "");

// Wrapped: a browser's timer functions refuse to be called as methods.
const DEFAULT_TIMERS: ActionRequestTimers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle),
  now: () => Date.now(),
};

/** The clock for read retries and expiry; tests pass their own. */
export interface ActionRequestTimers {
  set(run: () => void, ms: number): ReturnType<typeof setTimeout>;
  clear(handle: ReturnType<typeof setTimeout> | undefined): void;
  now(): number;
}

export type ActionRequestWatcher = ReturnType<typeof watchActionRequests>;
