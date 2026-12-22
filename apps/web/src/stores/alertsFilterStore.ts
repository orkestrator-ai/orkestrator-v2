import { create } from "zustand";
import { persist } from "zustand/middleware";
import { isAttentionFilter, type AttentionFilter } from "@/lib/attention-list";
import { windowStorageKey } from "@/lib/desktop-storage-key";

interface AlertsFilterState {
  filter: AttentionFilter;
  setFilter: (filter: AttentionFilter) => void;
}

/** The alerts pane's last chosen filter, kept for this window over restarts. */
export const useAlertsFilterStore = create<AlertsFilterState>()(
  persist(
    (set) => ({
      filter: "needs-you",
      setFilter: (filter) => set({ filter }),
    }),
    {
      name: windowStorageKey("alerts-filter"),
      partialize: ({ filter }) => ({ filter }),
      merge: (saved, current) => {
        const filter = (saved as { filter?: unknown } | undefined)?.filter;
        return isAttentionFilter(filter) ? { ...current, filter } : current;
      },
    },
  ),
);
