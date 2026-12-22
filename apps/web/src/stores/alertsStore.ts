import { create } from "zustand";
import { persist } from "zustand/middleware";
import { isAgentPlatform, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { BackendId } from "@orkestrator/protocol/federation";
import { countAttention, type AttentionCounts } from "@/lib/attention-list";
import { windowStorageKey } from "@/lib/desktop-storage-key";
import { createUuid } from "@/lib/uuid";

/** What failed: the environment itself, its deletion, or an agent turn. */
export type AlertErrorCause = "environment" | "deletion" | "turn";

/** Only navigation and display metadata. Never store requests, answers or error bodies. */
export interface AlertSource {
  /** null is this window's command node, even before it has proved its id. */
  nodeId: BackendId | null;
  machine?: string;
  title: string;
  subtitle: string;
  since?: number;
  settled?: boolean;
  target:
    | { kind: "account"; platform: AgentPlatform; accountId: string }
    | {
        kind: "error" | "question" | "finished";
        projectId: string;
        environmentId: string;
        tabId?: string;
        home?: boolean;
        /** The owner's id for this request; a new id on the same tab is a new alert. */
        interactionId?: string;
        /** The owner's time for this failure; a new time is a new alert. */
        failureAt?: string;
        /** The owner's time for this finished work; a new time is new work. */
        finishedAt?: string;
        cause?: AlertErrorCause;
        /**
         * A wait seen before the owner's registry named its tab. Its tab is a
         * guess, so the registry's answer for the environment replaces it.
         */
        provisional?: true;
      };
}

export interface WindowAlert extends AlertSource {
  id: string;
  at: number;
  read: boolean;
  active: boolean;
  removed: boolean;
  /**
   * Retired while still unread. Retirement marks a row read, but the user
   * never saw it: if the owner reports the same occurrence again (a clear
   * that did not commit), it returns unread rather than read.
   */
  retiredUnread?: true;
}

/** One kind of source behind the list: environments, or account sign-ins. */
export interface AttentionRead {
  /** Some of it has not answered yet, so an empty list proves nothing. */
  loading: boolean;
  /** What could not be read, by name: its alerts are not known. */
  failed: string[];
}

/** A machine whose alerts are the last ones it reported. */
export interface UnavailableMachine {
  nodeId: BackendId;
  name: string;
  /** Switched off by the user, so its absence is no news. */
  disabled: boolean;
}

/** What the observer has read, so an empty list is never mistaken for "nothing waits". */
export interface AttentionReads {
  environments: AttentionRead;
  accounts: AttentionRead;
  unavailable: UnavailableMachine[];
}

export const UNREAD_ATTENTION: AttentionReads = {
  environments: { loading: true, failed: [] },
  accounts: { loading: true, failed: [] },
  unavailable: [],
};

interface AlertState {
  rows: WindowAlert[];
  /** What each filter counts; `needs-you` is the title-bar count. */
  counts: AttentionCounts;
  reads: AttentionReads;
  setReads: (reads: AttentionReads) => void;
  /** Bumped to read again whatever failed. */
  retryRevision: number;
  retryReads: () => void;
  reconcile: (owns: (row: WindowAlert) => boolean, sources: AlertSource[]) => void;
  markRead: (id: string) => void;
  remove: (id: string) => void;
  /** Merge another window's saved decisions into this one (see {@link subscribeAlertsAcrossWindows}). */
  mergeSaved: (rows: unknown) => void;
}

function slot(source: AlertSource) {
  const t = source.target;
  return JSON.stringify(
    t.kind === "account"
      ? [source.nodeId, t.platform, t.accountId]
      : [source.nodeId, t.projectId, t.environmentId, t.kind, t.tabId, t.cause ?? null],
  );
}

/** The owner's own identity for an occurrence, when it supplied one. */
function identity(source: AlertSource): string | undefined {
  const t = source.target;
  if (t.kind === "account") return undefined;
  if (t.kind === "finished") return t.finishedAt;
  return t.kind === "question" ? t.interactionId : t.failureAt;
}

function sameOccurrence(previous: AlertSource, next: AlertSource) {
  const a = previous.target,
    b = next.target;
  if (a.kind === "account" || b.kind === "account") return true;
  // A partial registry response may still lack the pending request. Enrich
  // the existing alert when it arrives, retaining any click or dismissal.
  return a.kind === "question"
    ? !a.interactionId || !b.interactionId || a.interactionId === b.interactionId
    : a.failureAt === b.failureAt && a.finishedAt === b.finishedAt;
}

/** Same slot and the same owner-supplied identity: the very same occurrence. */
function exactOccurrence(previous: AlertSource, next: AlertSource) {
  const id = identity(previous);
  return id !== undefined && id === identity(next) && slot(previous) === slot(next);
}

function occurrenceTime(source: AlertSource, fallback: number) {
  return source.since && source.since > 0 && source.since <= 8.64e15 ? source.since : fallback;
}

/** A question whose tab is unknown or only guessed matches any question of its environment. */
function locating(row: AlertSource) {
  return row.target.kind === "question" && (!row.target.tabId || row.target.provisional === true);
}

function validRow(row: WindowAlert): boolean {
  if (
    !row ||
    Math.abs(row.at) > 8.64e15 ||
    typeof row.id !== "string" ||
    !Number.isFinite(row.at) ||
    (row.nodeId !== null && typeof row.nodeId !== "string") ||
    (row.machine !== undefined && typeof row.machine !== "string") ||
    typeof row.title !== "string" ||
    typeof row.subtitle !== "string" ||
    typeof row.read !== "boolean" ||
    typeof row.active !== "boolean" ||
    typeof row.removed !== "boolean" ||
    (row.retiredUnread !== undefined && row.retiredUnread !== true)
  )
    return false;
  const t = row.target;
  if (t?.kind === "account") return isAgentPlatform(t.platform) && typeof t.accountId === "string";
  return (
    (t?.kind === "question" || t?.kind === "error" || t?.kind === "finished") &&
    typeof t.environmentId === "string" &&
    typeof t.projectId === "string" &&
    [t.tabId, t.interactionId, t.failureAt, t.finishedAt].every(
      (value) => value === undefined || typeof value === "string",
    ) &&
    (t.cause === undefined || ["environment", "deletion", "turn"].includes(t.cause)) &&
    (t.provisional === undefined || t.provisional === true)
  );
}

function validRows(rows: unknown): WindowAlert[] | undefined {
  return Array.isArray(rows) ? rows.filter(validRow) : undefined;
}

// Never evict an active issue, including a dismissal. Its next snapshot must
// keep the same read/removal decision until the owner confirms resolution.
// A resolved dismissal of an identified occurrence is kept as a bounded
// tombstone, so the same occurrence reported again stays dismissed.
// Finished work leaves no history: once viewed it is no longer listed.
const HISTORY_LIMIT = 500;
const TOMBSTONE_LIMIT = 200;
function snapshot(rows: WindowAlert[]) {
  let history = 0;
  let tombstones = 0;
  const kept = rows
    .sort((a, b) => b.at - a.at)
    .filter((row) => {
      if (row.active) return true;
      if (!row.removed) return row.target.kind !== "finished" && ++history <= HISTORY_LIMIT;
      return identity(row) !== undefined && ++tombstones <= TOMBSTONE_LIMIT;
    });
  return { rows: kept, counts: countAttention(kept) };
}

function retire(row: WindowAlert): WindowAlert {
  return {
    ...row,
    active: false,
    read: true,
    ...(row.read || row.removed ? {} : { retiredUnread: true as const }),
  };
}

/** A user decision, as opposed to a read mark that retirement added. */
function userRead(row: WindowAlert) {
  return row.read && !row.retiredUnread;
}

/**
 * Rows from two windows describe the same occurrence when they share a slot
 * and the owner's identity. Rows without an identity match only while both
 * are active: a resolved one is history that a later occurrence must not
 * inherit.
 */
function mergeKey(row: WindowAlert): string | undefined {
  const id = identity(row);
  if (id !== undefined) return JSON.stringify([slot(row), id]);
  return row.active ? JSON.stringify([slot(row), null]) : undefined;
}

export const ALERTS_STORAGE_KEY = windowStorageKey("window-alerts-v1");

export const useAlertsStore = create<AlertState>()(
  persist(
    (set, get) => ({
      ...snapshot([]),
      reads: UNREAD_ATTENTION,
      setReads(reads) {
        if (JSON.stringify(reads) !== JSON.stringify(get().reads)) set({ reads });
      },
      retryRevision: 0,
      retryReads: () => set({ retryRevision: get().retryRevision + 1 }),
      reconcile(owns, sources) {
        const next = new Map(sources.map((source) => [slot(source), source]));
        let changed = false;
        const update = (row: WindowAlert, source: AlertSource | undefined): WindowAlert => {
          if (!source || !sameOccurrence(row, source)) {
            changed = true;
            return retire(row);
          }
          next.delete(slot(source));
          if (
            row.target.kind === "question" &&
            source.target.kind === "question" &&
            row.target.interactionId &&
            !source.target.interactionId
          )
            return row;
          if (
            JSON.stringify(row.target) === JSON.stringify(source.target) &&
            (!source.settled || row.read) &&
            row.title === source.title &&
            row.subtitle === source.subtitle &&
            row.machine === source.machine
          )
            return row;
          changed = true;
          return {
            ...row,
            ...source,
            at: occurrenceTime(source, row.at),
            read: row.read || !!source.settled,
          };
        };
        const current = get().rows;
        const rows = current.slice();
        // Rows whose tab is known claim their own slot first, so a row that is
        // still locating its tab cannot take another row's request.
        const deferred: number[] = [];
        current.forEach((row, index) => {
          if (!row.active || !owns(row)) return;
          if (locating(row)) deferred.push(index);
          else rows[index] = update(row, next.get(slot(row)));
        });
        for (const index of deferred) {
          const row = current[index]!;
          // A wait can be announced before its tab is known. The first
          // registry result fills in that same occurrence, even after reload.
          const source =
            next.get(slot(row)) ??
            Array.from(next.values()).find(
              (candidate) =>
                candidate.nodeId === row.nodeId &&
                candidate.target.kind === "question" &&
                row.target.kind === "question" &&
                candidate.target.environmentId === row.target.environmentId,
            );
          rows[index] = update(row, source);
        }
        // A resolved occurrence reported again (a clear rolled back, a
        // snapshot replayed) is the same alert: keep its decisions.
        for (const [key, source] of Array.from(next)) {
          const index = rows.findIndex(
            (row) => !row.active && owns(row) && exactOccurrence(row, source),
          );
          if (index < 0) continue;
          const row = rows[index]!;
          next.delete(key);
          changed = true;
          const { retiredUnread: _retired, ...kept } = row;
          rows[index] = {
            ...kept,
            ...source,
            at: occurrenceTime(source, row.at),
            active: true,
            read: (row.read && !row.retiredUnread) || !!source.settled,
          };
        }
        if (!changed && !next.size) return;
        const added = Array.from(next.values(), (source) => ({
          ...source,
          id: createUuid(),
          at: occurrenceTime(source, Date.now()),
          active: true,
          removed: false,
          read: !!source.settled,
        }));
        set(snapshot([...added, ...rows]));
      },
      markRead(id) {
        set(
          snapshot(
            get().rows.map((row) => {
              if (row.id !== id) return row;
              const { retiredUnread: _retired, ...kept } = row;
              return { ...kept, read: true };
            }),
          ),
        );
      },
      remove(id) {
        set(
          snapshot(
            get().rows.map((row) => (row.id === id ? { ...row, removed: true, read: true } : row)),
          ),
        );
      },
      mergeSaved(saved) {
        const others = validRows(saved);
        if (!others) return;
        const byKey = new Map<string, WindowAlert>();
        for (const other of others) {
          const key = mergeKey(other);
          if (key !== undefined && !byKey.has(key)) byKey.set(key, other);
        }
        let changed = false;
        const rows = get().rows.map((row) => {
          const key = mergeKey(row);
          const other = key === undefined ? undefined : byKey.get(key);
          if (!other) return row;
          byKey.delete(key!);
          const read = row.read || userRead(other);
          const removed = row.removed || other.removed;
          const retiredUnread = row.retiredUnread && !userRead(other) && !other.removed;
          if (read === row.read && removed === row.removed && retiredUnread === row.retiredUnread)
            return row;
          changed = true;
          const { retiredUnread: _retired, ...kept } = row;
          return {
            ...kept,
            read: read || removed,
            removed,
            ...(retiredUnread ? { retiredUnread: true as const } : {}),
          };
        });
        // Another window's resolved history; its active rows belong to this
        // window's own observers.
        const ids = new Set(rows.map((row) => row.id));
        const history = Array.from(byKey.values()).filter((row) => !row.active && !ids.has(row.id));
        if (!changed && !history.length) return;
        set(snapshot([...rows, ...history]));
      },
    }),
    {
      name: ALERTS_STORAGE_KEY,
      partialize: ({ rows }) => ({ rows }),
      merge: (saved, current) => {
        const rows = validRows((saved as { rows?: unknown })?.rows);
        return rows ? { ...current, ...snapshot(rows) } : current;
      },
    },
  ),
);

/**
 * Two browser tabs on one origin share this store's storage key, but each
 * holds its own copy. Merge the other's writes as they land, so a later write
 * here cannot overwrite a read or removal made there. Decisions only grow,
 * so the merge converges. Returns the stop the caller must run.
 */
export function subscribeAlertsAcrossWindows(): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onStorage = (event: StorageEvent) => {
    if (event.key !== ALERTS_STORAGE_KEY || !event.newValue) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.newValue);
    } catch {
      return;
    }
    useAlertsStore.getState().mergeSaved((parsed as { state?: { rows?: unknown } })?.state?.rows);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
