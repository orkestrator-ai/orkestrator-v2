import { useCallback } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { windowStorageKey } from "@/lib/desktop-storage-key";
import { MAX_REMEMBERED_FLOW_VIEWS } from "./flowGraphViewStore";

/**
 * Where the reader was in each workflow overview (a graph run, a build
 * pipeline or one of its review passes): the step they pinned in the
 * inspector, the inspector tab each step shows, and how far the overview was
 * scrolled. It survives a reload of the window (session storage), so a reload
 * lands on the same step and offset; a new window starts fresh.
 *
 * View state only: it never reaches the backend, and a remembered selection
 * applies only while the current model still has that step. Keys are the
 * node-qualified `flowGraphViewKey`s the views already use.
 */

/** Overview offsets, kept apart because the collapsed overview is a different page. */
export type FlowOverviewMode = "expanded" | "collapsed";

export interface FlowReaderEntry {
  /** The step the reader picked; absent means the view follows the run. */
  pinnedId?: string;
  /** Inspector tab by step id. */
  inspectorTabs?: Record<string, string>;
  scrollTop?: Partial<Record<FlowOverviewMode, number>>;
}

/** Steps whose inspector tab is remembered per view; the oldest go first. */
export const MAX_REMEMBERED_INSPECTOR_TABS = 32;
const MAX_ID_LENGTH = 512;
const MAX_SCROLL_TOP = 10_000_000;

interface FlowReaderState {
  /** By view key, least recently changed first. */
  entries: Record<string, FlowReaderEntry>;
  setPinned: (viewKey: string, nodeId: string | null) => void;
  setInspectorTab: (viewKey: string, nodeId: string, tab: string) => void;
  setScrollTop: (viewKey: string, mode: FlowOverviewMode, top: number) => void;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function validTop(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_SCROLL_TOP
  );
}

/** Keeps the newest `limit` keys of `record`, in order. */
function newest<T>(record: Record<string, T>, limit: number): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= limit) return record;
  const kept: Record<string, T> = {};
  for (const key of keys.slice(keys.length - limit)) kept[key] = record[key]!;
  return kept;
}

/** `entries` with `viewKey`'s entry replaced (moved to the end) or, when empty, removed. */
function withEntry(
  entries: Record<string, FlowReaderEntry>,
  viewKey: string,
  entry: FlowReaderEntry,
): Record<string, FlowReaderEntry> {
  const next = { ...entries };
  delete next[viewKey];
  if (entry.pinnedId !== undefined || entry.inspectorTabs || entry.scrollTop) next[viewKey] = entry;
  return newest(next, MAX_REMEMBERED_FLOW_VIEWS);
}

/** A stored entry, or undefined when nothing in it is usable. */
function sanitizeEntry(value: unknown): FlowReaderEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const entry: FlowReaderEntry = {};
  if (validId(raw.pinnedId)) entry.pinnedId = raw.pinnedId;
  if (typeof raw.inspectorTabs === "object" && raw.inspectorTabs !== null) {
    const tabs: Record<string, string> = {};
    for (const [nodeId, tab] of Object.entries(raw.inspectorTabs)) {
      if (validId(nodeId) && validId(tab)) tabs[nodeId] = tab;
    }
    if (Object.keys(tabs).length > 0) {
      entry.inspectorTabs = newest(tabs, MAX_REMEMBERED_INSPECTOR_TABS);
    }
  }
  if (typeof raw.scrollTop === "object" && raw.scrollTop !== null) {
    const stored = raw.scrollTop as Record<string, unknown>;
    const scrollTop: Partial<Record<FlowOverviewMode, number>> = {};
    for (const mode of ["expanded", "collapsed"] as const) {
      if (validTop(stored[mode])) scrollTop[mode] = stored[mode];
    }
    if (Object.keys(scrollTop).length > 0) entry.scrollTop = scrollTop;
  }
  return entry.pinnedId !== undefined || entry.inspectorTabs || entry.scrollTop ? entry : undefined;
}

function sanitizeEntries(value: unknown): Record<string, FlowReaderEntry> {
  if (typeof value !== "object" || value === null) return {};
  const entries: Record<string, FlowReaderEntry> = {};
  for (const [viewKey, raw] of Object.entries(value)) {
    const entry = validId(viewKey) ? sanitizeEntry(raw) : undefined;
    if (entry) entries[viewKey] = entry;
  }
  return newest(entries, MAX_REMEMBERED_FLOW_VIEWS);
}

export const useFlowReaderStore = create<FlowReaderState>()(
  persist(
    (set) => ({
      entries: {},
      setPinned: (viewKey, nodeId) =>
        set((state) => {
          const current = state.entries[viewKey] ?? {};
          const pinnedId = nodeId ?? undefined;
          if (current.pinnedId === pinnedId) return state;
          return { entries: withEntry(state.entries, viewKey, { ...current, pinnedId }) };
        }),
      setInspectorTab: (viewKey, nodeId, tab) =>
        set((state) => {
          const current = state.entries[viewKey] ?? {};
          if (current.inspectorTabs?.[nodeId] === tab) return state;
          const tabs = { ...current.inspectorTabs };
          delete tabs[nodeId];
          tabs[nodeId] = tab;
          const inspectorTabs = newest(tabs, MAX_REMEMBERED_INSPECTOR_TABS);
          return { entries: withEntry(state.entries, viewKey, { ...current, inspectorTabs }) };
        }),
      setScrollTop: (viewKey, mode, top) =>
        set((state) => {
          if (!validTop(top)) return state;
          const current = state.entries[viewKey] ?? {};
          if (current.scrollTop?.[mode] === top) return state;
          const scrollTop = { ...current.scrollTop, [mode]: top };
          return { entries: withEntry(state.entries, viewKey, { ...current, scrollTop }) };
        }),
    }),
    {
      name: windowStorageKey("flow-reader-state"),
      version: 1,
      storage: createJSONStorage(() => sessionStorage),
      partialize: (state) => ({ entries: state.entries }),
      merge: (persisted, current) => ({
        ...current,
        entries: sanitizeEntries((persisted as { entries?: unknown } | undefined)?.entries),
      }),
    },
  ),
);

/** Empties the store, for tests. */
export function resetFlowReaderStoreForTests(): void {
  useFlowReaderStore.setState({ entries: {} });
}

/** The pinned step of `viewKey`, remembered across a reload; null follows the run. */
export function useFlowReaderPin(viewKey: string): [string | null, (id: string | null) => void] {
  const pinnedId = useFlowReaderStore((state) => state.entries[viewKey]?.pinnedId ?? null);
  const setPinned = useFlowReaderStore((state) => state.setPinned);
  const pin = useCallback((id: string | null) => setPinned(viewKey, id), [setPinned, viewKey]);
  return [pinnedId, pin];
}
