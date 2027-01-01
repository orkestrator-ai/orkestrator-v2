/**
 * What refused Fix reports listed, for turns without a result slot.
 *
 * A tool-mode slot stores this durably (`result-service.ts`). A turn on the
 * provider's structured output has no slot, so its repair turns are compared
 * in memory: a backend restart between a refusal and its repair forgets it.
 */
import {
  collectRefusedEntries,
  keepDroppedEntries,
  type RefusedReportEntry,
} from "@orkestrator/protocol/fix-report-entries";

const MAX_REPORTS = 256;

export class RefusedReportMemory {
  private readonly entries = new Map<string, RefusedReportEntry[]>();

  refused(key: string, report: unknown): void {
    const collected = collectRefusedEntries(this.entries.get(key) ?? [], report);
    // Re-inserted, so the bound drops the report untouched for longest.
    this.entries.delete(key);
    if (collected.length === 0) return;
    this.entries.set(key, collected);
    if (this.entries.size <= MAX_REPORTS) return;
    const oldest = this.entries.keys().next().value;
    if (oldest !== undefined) this.entries.delete(oldest);
  }

  /**
   * The accepted report with what it dropped. Keeps its memory until
   * {@link forget}: a caller may read the same answer more than once.
   */
  accepted<T>(key: string, report: T): T {
    return keepDroppedEntries(report, this.entries.get(key) ?? []);
  }

  forget(key: string): void {
    this.entries.delete(key);
  }
}
