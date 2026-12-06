/**
 * Content-free counts of per-row work in the native tab's transcript passes.
 *
 * Efficiency plan item 2004 (U-7) splits settled rows from the live tail: a
 * settled row's background-task decoration and pinned-agent extraction run
 * once per source row object, not on every projection update. These counters
 * are how the item's fixture measures that, before and after. They hold only
 * integers, never row content, and cost one increment per row actually
 * processed.
 */
export interface TranscriptPassCounters {
  /** Rows whose parts were read to find the task facts they state. */
  taskRowsScanned: number;
  /** Rows whose tool parts were decorated with background-task state. */
  taskRowsDecorated: number;
  /** Rows whose parts were walked to extract pinned agent cards. */
  pinRowsExtracted: number;
}

export const transcriptPassCounters: TranscriptPassCounters = {
  taskRowsScanned: 0,
  taskRowsDecorated: 0,
  pinRowsExtracted: 0,
};

export function resetTranscriptPassCounters(): void {
  transcriptPassCounters.taskRowsScanned = 0;
  transcriptPassCounters.taskRowsDecorated = 0;
  transcriptPassCounters.pinRowsExtracted = 0;
}
