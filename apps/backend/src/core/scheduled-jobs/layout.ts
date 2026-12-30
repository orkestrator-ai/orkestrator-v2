import type { StoreLayout } from "../storage/index.js";

/**
 * Database store holding scheduled jobs, one row per schedule. Imported by
 * the store registry (storage/stores.ts), so keep this module free of other
 * runtime imports.
 */
export const SCHEDULED_JOBS_STORE = "scheduled-jobs";

/**
 * One small row per finished schedule of an agent or a coordinator that was
 * removed on its own, under the schedule's id. The id is derived from the owner and the request key, so the
 * row is what still refuses a repeat of the request that created it.
 */
export const SCHEDULE_RECEIPTS_STORE = "scheduled-job-receipts";

/** The schedule's owner key (`scheduleOwnerKey`), denormalized on the record. */
export function scheduledJobRowOwner(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const ownerKey = (value as Record<string, unknown>).ownerKey;
  return typeof ownerKey === "string" && ownerKey ? ownerKey : undefined;
}

export const SCHEDULED_JOBS_STORE_LAYOUTS: Record<string, StoreLayout> = {
  [SCHEDULED_JOBS_STORE]: { kind: "record", owner: scheduledJobRowOwner },
  [SCHEDULE_RECEIPTS_STORE]: { kind: "record", owner: scheduledJobRowOwner },
};
