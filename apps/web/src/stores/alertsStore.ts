import { create } from "zustand";
import { persist } from "zustand/middleware";
import { isAgentPlatform, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { BackendId } from "@orkestrator/protocol/federation";
import { windowStorageKey } from "@/lib/desktop-storage-key";
import { createUuid } from "@/lib/uuid";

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
        kind: "error" | "question";
        projectId: string;
        environmentId: string;
        tabId?: string;
        home?: boolean;
        interactionId?: string;
        failureAt?: string;
      };
}

export interface WindowAlert extends AlertSource {
  id: string;
  at: number;
  read: boolean;
  active: boolean;
  removed: boolean;
}

interface AlertState {
  rows: WindowAlert[];
  unread: number;
  ready: boolean;
  setReady: () => void;
  reconcile: (owns: (row: WindowAlert) => boolean, sources: AlertSource[]) => void;
  markRead: (id: string) => void;
  remove: (id: string) => void;
}

function slot(source: AlertSource) {
  const t = source.target;
  return JSON.stringify(
    t.kind === "account"
      ? [source.nodeId, t.platform, t.accountId]
      : [source.nodeId, t.projectId, t.environmentId, t.kind, t.tabId],
  );
}

function sameOccurrence(previous: AlertSource, next: AlertSource) {
  const a = previous.target,
    b = next.target;
  if (a.kind === "account" || b.kind === "account") return true;
  // A partial registry response may still lack the pending request. Enrich
  // the existing alert when it arrives, retaining any click or dismissal.
  return a.kind === "question"
    ? !a.interactionId || !b.interactionId || a.interactionId === b.interactionId
    : a.failureAt === b.failureAt;
}

function occurrenceTime(source: AlertSource, fallback: number) {
  return source.since && source.since > 0 && source.since <= 8.64e15 ? source.since : fallback;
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
    typeof row.removed !== "boolean"
  )
    return false;
  const t = row.target;
  if (t?.kind === "account") return isAgentPlatform(t.platform) && typeof t.accountId === "string";
  return (
    (t?.kind === "question" || t?.kind === "error") &&
    typeof t.environmentId === "string" &&
    typeof t.projectId === "string" &&
    [t.tabId, t.interactionId, t.failureAt].every(
      (value) => value === undefined || typeof value === "string",
    )
  );
}

// Never evict an active issue, including a dismissal. Its next snapshot must
// keep the same read/removal decision until the owner confirms resolution.
const HISTORY_LIMIT = 500;
function snapshot(rows: WindowAlert[]) {
  let history = 0;
  const kept = rows
    .sort((a, b) => b.at - a.at)
    .filter((row) => row.active || (!row.removed && ++history <= HISTORY_LIMIT));
  return { rows: kept, unread: kept.filter((row) => !row.read && !row.removed).length };
}

export const useAlertsStore = create<AlertState>()(
  persist(
    (set, get) => ({
      ...snapshot([]),
      ready: false,
      setReady: () => {
        if (!get().ready) set({ ready: true });
      },
      reconcile(owns, sources) {
        const next = new Map(sources.map((source) => [slot(source), source]));
        let changed = false;
        const rows = get().rows.map((row) => {
          if (!row.active || !owns(row)) return row;
          // A wait can be announced before its tab is known. The first
          // registry result fills in that same occurrence, even after reload.
          const target = row.target;
          const source =
            target.kind === "question" && !target.tabId
              ? sources.find(
                  (candidate) =>
                    candidate.nodeId === row.nodeId &&
                    candidate.target.kind === "question" &&
                    candidate.target.environmentId === target.environmentId,
                )
              : next.get(slot(row));
          if (!source || !sameOccurrence(row, source)) {
            changed = true;
            return { ...row, active: false, read: true };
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
        });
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
        set(snapshot(get().rows.map((row) => (row.id === id ? { ...row, read: true } : row))));
      },
      remove(id) {
        set(
          snapshot(
            get().rows.map((row) => (row.id === id ? { ...row, removed: true, read: true } : row)),
          ),
        );
      },
    }),
    {
      name: windowStorageKey("window-alerts-v1"),
      partialize: ({ rows }) => ({ rows }),
      merge: (saved, current) => {
        const rows = (saved as { rows?: unknown })?.rows;
        return Array.isArray(rows) ? { ...current, ...snapshot(rows.filter(validRow)) } : current;
      },
    },
  ),
);
