import { isMergeCheckRecord, type MergeCheckRecord } from "../merge-decisions/record.js";
import type { StorageContext } from "./context.js";

/**
 * The `merge-checks` store: one row per environment holding its newest merge
 * check (`merge-decisions/`), owned by the environment and deleted with it.
 * Only `MergeDecisionService` writes it. A write applies only while the stored
 * row is the same check, so a replaced check cannot come back.
 */
export class MergeChecksRepository {
  constructor(private readonly context: StorageContext) {}

  private file(): string {
    return this.context.file("merge-checks.json");
  }

  getMergeCheck(environmentId: string): MergeCheckRecord | null {
    const stored = this.context.loadStoreRow(this.file(), environmentId);
    return isMergeCheckRecord(stored) ? stored : null;
  }

  /** Every readable check (startup recovery). */
  async listMergeChecks(): Promise<MergeCheckRecord[]> {
    const stored = await this.context.loadJson<Record<string, unknown>>(this.file(), () => ({}));
    return Object.values(stored).filter(isMergeCheckRecord);
  }

  /** Stores a new check in place of a finished one; false while one still runs. */
  createMergeCheck(record: MergeCheckRecord): boolean {
    return this.context.updateStoreRow<boolean>(this.file(), record.environmentId, (current) =>
      isMergeCheckRecord(current) &&
      current.status === "running" &&
      current.prUrl === record.prUrl &&
      current.basis === record.basis
        ? { result: false }
        : { result: true, value: structuredClone(record) },
    );
  }

  /** Saves a running check; false when the stored row is another one or already finished. */
  saveMergeCheck(record: MergeCheckRecord): boolean {
    return this.context.updateStoreRow<boolean>(this.file(), record.environmentId, (current) =>
      isMergeCheckRecord(current) && current.id === record.id && current.status === "running"
        ? { result: true, value: structuredClone(record) }
        : { result: false },
    );
  }

  /** Removes the environment's check when it is `id` (any when omitted). */
  deleteMergeCheck(environmentId: string, id?: string): void {
    this.context.updateStoreRow<void>(this.file(), environmentId, (current) =>
      current === undefined ||
      (id !== undefined && isMergeCheckRecord(current) && current.id !== id)
        ? { result: undefined }
        : { result: undefined, delete: true },
    );
  }
}

/** What callers reach as `storage.mergeChecks`. */
export type MergeChecksStorage = Pick<
  MergeChecksRepository,
  "createMergeCheck" | "deleteMergeCheck" | "getMergeCheck" | "listMergeChecks" | "saveMergeCheck"
>;
