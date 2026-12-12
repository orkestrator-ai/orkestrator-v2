/**
 * Run with Bun from the repository root. Each trial gets a fresh Electron
 * main process so the kernel's peak RSS cannot carry over between variants.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Measurement } from "./benchmark-capture-bitmaps-runtime.js";

const variants = ["copied", "direct"] as const;
type Variant = (typeof variants)[number];
const trials = 10;
const directory = await mkdtemp(path.join(os.tmpdir(), "ork-capture-"));

async function bundle(variant: Variant) {
  // Keep the experiment out of the shipping code. Fail on source drift
  // rather than silently benchmarking two identical paths or changing masks.
  let loaded = false;
  const built = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "benchmark-capture-bitmaps-runtime.ts")],
    outdir: directory,
    naming: variant + ".cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
    plugins: [
      {
        name: "comparison-only",
        setup(build) {
          build.onLoad({ filter: /browser-preview-capture-image\.ts$/ }, async (args) => {
            let contents = await readFile(args.path, "utf8");
            for (const call of [
              "image.toBitmap({ scaleFactor: native.scaleFactor })",
              "resized.toBitmap({ scaleFactor: 1 })",
            ]) {
              const original = `return Buffer.from(${call});`;
              assert.equal(contents.split(original).length, 2, "comparison source changed");
              if (variant === "direct") contents = contents.replace(original, `return ${call};`);
            }
            loaded = true;
            return { contents, loader: "ts" };
          });
        },
      },
    ],
  });
  assert(built.success && loaded);
}

function run(variant: Variant, fixture: string) {
  const result = spawnSync(
    require("electron"),
    [
      "--user-data-dir=" + path.join(directory, "profile"),
      "--js-flags=--expose-gc",
      path.join(directory, variant + ".cjs"),
      fixture,
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
      timeout: 30_000,
      maxBuffer: 64 * 1024,
      encoding: "utf8",
    },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim().split("\n").at(-1)!);
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return (values[mid]! + values[values.length - 1 - mid]!) / 2;
}

try {
  for (const variant of variants) await bundle(variant);
  const parity = run("copied", "verify");
  assert.deepEqual(run("direct", "verify"), parity);
  console.log(JSON.stringify({ parity, trials }));
  for (const fixture of ["800x500@1", "1600x1000@2", "2000x2000@1", "2560x1600@2"]) {
    const samples: Record<Variant, Measurement[]> = { copied: [], direct: [] };
    for (let i = 0; i < trials; i++) {
      for (const variant of i % 2 ? variants.toReversed() : variants) {
        const sample: Measurement = run(variant, fixture);
        samples[variant].push(sample);
        assert.deepEqual(sample.regions, samples.copied[0]!.regions);
      }
    }
    for (const variant of variants) {
      const rows = samples[variant];
      const times = rows.map((row) => row.ms);
      console.log(
        JSON.stringify({
          fixture,
          variant,
          medianMs: median(times),
          rangeMs: [Math.min(...times), Math.max(...times)],
          medianPeakMiB: median(rows.map((row) => row.peakKiB)) / 1024,
          medianStartMiB: median(rows.map((row) => row.startBytes)) / 2 ** 20,
          medianGrowthMiB: median(rows.map((row) => row.peakKiB * 1024 - row.startBytes)) / 2 ** 20,
          newPeaks: rows.filter((row) => row.peakKiB > row.priorPeakKiB).length,
          medianExternalDelta: median(rows.map((row) => row.externalDelta)),
        }),
      );
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
