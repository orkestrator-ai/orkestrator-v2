import { create } from "zustand";
import { persist } from "zustand/middleware";
import { isAgentPlatform, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { AutomationNoticeKind } from "@orkestrator/protocol/automation-events";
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
    /** Something an automation had nobody else to tell, by the owner's id for it. */
    | {
        kind: "automation";
        scheduleId: string;
        noticeId: string;
        notice: AutomationNoticeKind;
        projectId?: string;
        environmentId?: string;
      }
    /** A deleted environment whose files could not all be removed; only this list has it. */
    | { kind: "deletion"; environmentId: string; failedAt: string }
    /** A coordinator told to keep going that is no longer woken; a new time is a new stop. */
    | { kind: "coordinator"; projectId: string; stoppedAt: string }
    | {
        kind: "error" | "question" | "finished";
        projectId: string;
        environmentId: string;
        tabId?: string;
        home?: boolean;
        /** The owner's id for this request; a new id on the same tab is a new alert. */
        interactionId?: string;
        /**
         * A request left with the user apart from any agent's state (a
         * credential, a card, a shell prompt, setup approval), by the owner's
         * id for it. Its summary says when it is settled, never the registry.
         */
        request?: string;
        /** The owner's time for this failure; a new time is a new alert. */
        failureAt?: string;
        /** What recorded a failure no tab owns, so the click finds its build. */
        failureSource?: "build-pipeline";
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

/** One kind of source behind the list, such as environments or account sign-ins. */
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
  environments: AttentionRead & {
    /** Machines that listed only some of their environments. */
    partial: string[];
  };
  accounts: AttentionRead;
  automations?: AttentionRead;
  /** Deletions that did not finish. */
  deletions?: AttentionRead;
  /** Coordinators that stopped before their standing instruction was done. */
  coordinators?: AttentionRead;
  unavailable: UnavailableMachine[];
}

export const UNREAD_ATTENTION: AttentionReads = {
  environments: { loading: true, failed: [], partial: [] },
  accounts: { loading: true, failed: [] },
  automations: { loading: true, failed: [] },
  deletions: { loading: true, failed: [] },
  coordinators: { loading: true, failed: [] },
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
  /** Take what the user settled in the desktop app's other windows (see {@link alertDecisions}). */
  applyDecisions: (decisions: ReadonlyMap<string, boolean>, machineOf: MachineOf) => void;
}

/** A row's machine by its real id, which every window knows it by. */
export type MachineOf = (nodeId: BackendId | null) => BackendId;

function slot(source: AlertSource) {
  const t = source.target;
  return JSON.stringify(
    t.kind === "account"
      ? [source.nodeId, t.platform, t.accountId]
      : t.kind === "automation"
        ? [source.nodeId, t.kind, t.noticeId]
        : t.kind === "deletion"
          ? [source.nodeId, t.kind, t.environmentId]
          : t.kind === "coordinator"
            ? [source.nodeId, t.kind, t.projectId]
            : [
                source.nodeId,
                t.projectId,
                t.environmentId,
                t.kind,
                t.tabId,
                t.cause ?? null,
                ...(t.request ? [t.request] : []),
              ],
  );
}

/** The owner's own identity for an occurrence, when it supplied one. */
function identity(source: AlertSource): string | undefined {
  const t = source.target;
  if (t.kind === "account") return undefined;
  if (t.kind === "automation") return t.noticeId;
  if (t.kind === "deletion") return t.failedAt;
  if (t.kind === "coordinator") return t.stoppedAt;
  if (t.kind === "finished") return t.finishedAt;
  return t.kind === "question" ? (t.request ?? t.interactionId) : t.failureAt;
}

function sameOccurrence(previous: AlertSource, next: AlertSource) {
  const a = previous.target,
    b = next.target;
  if (a.kind === "account" || b.kind === "account") return true;
  // The slot already carries the notice's own id.
  if (a.kind === "automation" || b.kind === "automation") return true;
  if (a.kind === "deletion" || b.kind === "deletion") return identity(previous) === identity(next);
  if (a.kind === "coordinator" || b.kind === "coordinator")
    return identity(previous) === identity(next);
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
  return (
    row.target.kind === "question" &&
    !row.target.request &&
    (!row.target.tabId || row.target.provisional === true)
  );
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
  if (t?.kind === "automation")
    return (
      typeof t.scheduleId === "string" &&
      typeof t.noticeId === "string" &&
      ["result", "paused", "quiet", "missed"].includes(t.notice) &&
      [t.projectId, t.environmentId].every(
        (value) => value === undefined || typeof value === "string",
      )
    );
  if (t?.kind === "deletion")
    return typeof t.environmentId === "string" && typeof t.failedAt === "string";
  if (t?.kind === "coordinator")
    return typeof t.projectId === "string" && typeof t.stoppedAt === "string";
  return (
    (t?.kind === "question" || t?.kind === "error" || t?.kind === "finished") &&
    typeof t.environmentId === "string" &&
    typeof t.projectId === "string" &&
    [t.tabId, t.interactionId, t.request, t.failureAt, t.finishedAt].every(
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
// A question cannot be dismissed while someone waits on it: hiding it would
// clear the app icon while the agent is still stopped.
const HISTORY_LIMIT = 500;
const TOMBSTONE_LIMIT = 200;
function snapshot(rows: WindowAlert[]) {
  let history = 0;
  let tombstones = 0;
  const kept = rows
    .map((row) => (row.removed && !removable(row) ? { ...row, removed: false } : row))
    .sort((a, b) => b.at - a.at)
    .filter((row) => {
      if (row.active) return true;
      if (!row.removed) return row.target.kind !== "finished" && ++history <= HISTORY_LIMIT;
      return identity(row) !== undefined && ++tombstones <= TOMBSTONE_LIMIT;
    });
  return { rows: kept, counts: countAttention(kept) };
}

/** Whether the user may take the row off the list: anything but a question still asked. */
export function removable(row: WindowAlert): boolean {
  return row.target.kind !== "question" || !row.active;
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

/** A row's occurrence, named alike by every window of the desktop app. */
function decisionKey(row: WindowAlert, machineOf: MachineOf): string {
  return JSON.stringify([
    slot({ ...row, nodeId: machineOf(row.nodeId) } as AlertSource),
    identity(row) ?? null,
  ]);
}

/**
 * What the user settled here that is still raised, for the desktop app's other
 * windows: each has its own storage, so none sees another's. Questions are left
 * out, because only an answer settles one. So is a row without the owner's
 * identity on a machine in `lastKnown`: it may have been raised anew since.
 */
export function alertDecisions(
  rows: readonly WindowAlert[],
  machineOf: MachineOf,
  lastKnown: ReadonlySet<BackendId | null>,
): { key: string; removed: boolean }[] {
  return rows
    .filter(
      (row) =>
        row.active &&
        (userRead(row) || row.removed) &&
        row.target.kind !== "question" &&
        (identity(row) !== undefined || !lastKnown.has(row.nodeId)),
    )
    .map((row) => ({ key: decisionKey(row, machineOf), removed: row.removed }));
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
                !candidate.target.request &&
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
            get().rows.map((row) =>
              row.id === id && removable(row) ? { ...row, removed: true, read: true } : row,
            ),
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
      applyDecisions(decisions, machineOf) {
        if (!decisions.size) return;
        let changed = false;
        const rows = get().rows.map((row) => {
          if (!row.active || row.target.kind === "question") return row;
          const removed = decisions.get(decisionKey(row, machineOf));
          if (removed === undefined || (row.read && (row.removed || !removed))) return row;
          changed = true;
          return { ...row, read: true, removed: row.removed || removed };
        });
        if (changed) set(snapshot(rows));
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
