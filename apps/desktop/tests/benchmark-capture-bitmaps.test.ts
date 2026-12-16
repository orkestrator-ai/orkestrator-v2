import { describe, expect, test } from "bun:test";
import {
  median,
  summarizeTrials,
  type TrialSample,
} from "../scripts/benchmark-capture-bitmaps-shared";

const MiB = 2 ** 20;

/** One trial in MiB: RSS at the start, and the lifetime peak before and after the call. */
function trial(startMiB: number, priorPeakMiB: number, peakMiB: number): TrialSample {
  return {
    startBytes: startMiB * MiB,
    priorPeakKiB: priorPeakMiB * 1024,
    peakKiB: peakMiB * 1024,
    externalDelta: 0,
    ms: 1,
  };
}

describe("capture bitmap benchmark summary", () => {
  test("reports growth when every timed call set a new peak", () => {
    const summary = summarizeTrials([
      trial(120, 130, 150),
      trial(120, 130, 152),
      trial(120, 130, 154),
    ]);
    expect(summary).toMatchObject({
      trials: 3,
      newPeaks: 3,
      medianPeakMiB: 152,
      medianGrowthMiB: 32,
      growthUpperBoundMiB: null,
    });
  });

  test("does not report an earlier peak as comparison growth", () => {
    // Setup reached 150 MiB; the comparison never exceeded it.
    const summary = summarizeTrials([trial(120, 150, 150), trial(120, 150, 150)]);
    expect(summary).toMatchObject({
      newPeaks: 0,
      medianPeakMiB: 150,
      medianGrowthMiB: null,
      growthUpperBoundMiB: 30,
    });
  });

  test("qualifies growth when only some trials set a new peak", () => {
    const summary = summarizeTrials([trial(120, 130, 150), trial(120, 160, 160)]);
    expect(summary.newPeaks).toBe(1);
    expect(summary.medianGrowthMiB).toBeNull();
    expect(summary.growthUpperBoundMiB).toBe(35);
  });

  test("median leaves its input in order and rejects an empty list", () => {
    const values = [3, 1, 2, 10];
    expect(median(values)).toBe(2.5);
    expect(values).toEqual([3, 1, 2, 10]);
    expect(() => median([])).toThrow();
  });
});
