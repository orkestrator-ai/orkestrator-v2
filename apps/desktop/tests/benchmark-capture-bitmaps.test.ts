/**
 * The display-free half of the capture bitmap benchmark
 * (docs/development/capture-bitmap-benchmark.md): the drift guard on the
 * comparison copy sites it rewrites, and the RSS growth summary. The Electron
 * parity checks themselves need a display and run through
 * `mise run bench:capture-bitmaps -- --verify`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  COMPARISON_COPY_CALLS,
  comparisonSource,
  median,
  summarizeTrials,
  type TrialSample,
} from "../scripts/benchmark-capture-bitmaps-shared";

const helper = readFileSync(
  path.join(import.meta.dir, "../electron/browser-preview-capture-image.ts"),
  "utf8",
);
const copies = (source: string) => source.split("Buffer.from(").length - 1;
const MiB = 2 ** 20;

describe("capture bitmap benchmark source rewrite", () => {
  test("the shipped helper still has exactly one of each comparison copy site", () => {
    for (const call of COMPARISON_COPY_CALLS) {
      expect(helper.split(`return Buffer.from(${call});`).length).toBe(2);
    }
    expect(comparisonSource(helper, "copied")).toBe(helper);
  });

  test("the direct variant unwraps only the two comparison copies", () => {
    const direct = comparisonSource(helper, "direct");
    expect(copies(direct)).toBe(copies(helper) - 2);
    for (const call of COMPARISON_COPY_CALLS) {
      expect(direct).toContain(`return ${call};`);
      expect(direct).not.toContain(`return Buffer.from(${call});`);
    }
    // The redaction copy in maskCaptureImage stays private and writable.
    const mask = (source: string) =>
      source.slice(
        source.indexOf("export function maskCaptureImage"),
        source.indexOf("export function clampRect"),
      );
    expect(mask(helper).length).toBeGreaterThan(0);
    expect(mask(direct)).toBe(mask(helper));
    expect(copies(mask(helper))).toBeGreaterThan(0);
  });

  test("a missing or duplicated copy site fails instead of benchmarking identical paths", () => {
    const site = `return Buffer.from(${COMPARISON_COPY_CALLS[0]});`;
    const missing = helper.replace(site, `return ${COMPARISON_COPY_CALLS[0]};`);
    const duplicated = helper.replace(site, `${site}\n${site}`);
    for (const source of [missing, duplicated]) {
      for (const variant of ["copied", "direct"] as const) {
        expect(() => comparisonSource(source, variant)).toThrow("comparison source changed");
      }
    }
  });
});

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
