import assert from "node:assert/strict";

/** The memory and timing fields of one timed trial. */
export interface TrialSample {
  /** RSS in bytes just before the timed call. */
  startBytes: number;
  /** Process lifetime peak RSS (KiB) just before the timed call. */
  priorPeakKiB: number;
  /** Process lifetime peak RSS (KiB) just after the timed call. */
  peakKiB: number;
  externalDelta: number;
  ms: number;
}

export function median(values: readonly number[]): number {
  assert(values.length > 0, "median of no values");
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid]! + sorted[sorted.length - 1 - mid]!) / 2;
}

/**
 * Medians over one fixture. `maxRSS` is a process lifetime peak,
 * so the rise above the starting RSS is the comparison's growth only when the
 * timed call itself set that peak. When any trial kept an earlier peak (from
 * Electron startup or fixture setup), `medianGrowthMiB` is null and the same
 * figure is reported as `growthUpperBoundMiB` instead.
 */
export function summarizeTrials(rows: readonly TrialSample[]) {
  const times = rows.map((row) => row.ms);
  const newPeaks = rows.filter((row) => row.peakKiB > row.priorPeakKiB).length;
  const growthMiB = median(rows.map((row) => row.peakKiB * 1024 - row.startBytes)) / 2 ** 20;
  const everyTrialSetPeak = newPeaks === rows.length;
  return {
    trials: rows.length,
    medianMs: median(times),
    rangeMs: [Math.min(...times), Math.max(...times)] as [number, number],
    medianPeakMiB: median(rows.map((row) => row.peakKiB)) / 1024,
    medianStartMiB: median(rows.map((row) => row.startBytes)) / 2 ** 20,
    newPeaks,
    medianGrowthMiB: everyTrialSetPeak ? growthMiB : null,
    growthUpperBoundMiB: everyTrialSetPeak ? null : growthMiB,
    medianExternalDelta: median(rows.map((row) => row.externalDelta)),
  };
}
