import type { StorageContext } from "./context.js";

/** The single row's key: one planned stop per backend data directory. */
const PLANNED_STOP_ROW = "local";

/** That Orkestrator stopped on purpose, when, and which build it was. */
export interface PlannedStop {
  at: string;
  version: string;
  /** Absent when the build does not know its commit. */
  commit?: string;
}

/**
 * The `planned-stop` store: at most one row, saying the last stop was asked for
 * (`docs/architecture/unread-attention.md`, "Planned stops"). Written once as
 * the backend begins to stop, and removed by the start that reads it, so a row
 * describes one stop only and never excuses a later crash.
 */
export class PlannedStopsRepository {
  constructor(private readonly context: StorageContext) {}

  private plannedStopFile(): string {
    return this.context.file("planned-stop.json");
  }

  /** One synchronous row write: the stop goes on right after it. */
  recordPlannedStop(stop: PlannedStop): void {
    this.context.updateStoreRow<void>(
      this.plannedStopFile(),
      PLANNED_STOP_ROW,
      () => ({ result: undefined, value: { ...stop } }),
      { unreadableRow: "replace" },
    );
  }

  /** The recorded stop, removed as it is read. An unusable row counts as none. */
  takePlannedStop(): PlannedStop | undefined {
    return this.context.updateStoreRow<PlannedStop | undefined>(
      this.plannedStopFile(),
      PLANNED_STOP_ROW,
      (current) =>
        current === undefined
          ? { result: undefined }
          : { result: readPlannedStop(current), delete: true },
      { unreadableRow: "replace" },
    );
  }
}

function readPlannedStop(value: unknown): PlannedStop | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { at, version, commit } = value as Record<string, unknown>;
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) return undefined;
  if (typeof version !== "string") return undefined;
  return { at, version, ...(typeof commit === "string" ? { commit } : {}) };
}

/**
 * The planned-stop store: what callers reach as `storage.plannedStops`. Every
 * name here is an entry point `writer-guards.test.ts` follows store writes back to.
 */
export type PlannedStopsStorage = Pick<
  PlannedStopsRepository,
  "recordPlannedStop" | "takePlannedStop"
>;
