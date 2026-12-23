import type { StoreLayout } from "../storage/index.js";

/**
 * Database store holding saved events and what the engine remembers about
 * each subject. Imported by the store registry (storage/stores.ts), so keep
 * this module free of other runtime imports. One store, so that remembering a
 * new state and publishing its event are one transaction.
 */
export const AUTOMATION_EVENTS_STORE = "automation-events";

export const AUTOMATION_EVENT_COLLECTIONS = [
  /** Saved events by padded sequence number. */
  "events",
  /** Last known state by `<source>:<subject>`. */
  "subjects",
  /** Whether a source is being followed, by source id. */
  "sources",
  /** Automation chains behind a request or an environment. */
  "causes",
  /** `head`: the last sequence number given out. */
  "meta",
] as const;

export const AUTOMATION_EVENTS_STORE_LAYOUTS: Record<string, StoreLayout> = {
  [AUTOMATION_EVENTS_STORE]: { kind: "envelope", collections: [...AUTOMATION_EVENT_COLLECTIONS] },
};
