/**
 * Run with Bun from the repository root (`mise run bench:capture-bitmaps`).
 * Each trial gets a fresh Electron main process so the kernel's peak RSS
 * cannot carry over between variants. `--verify` runs only the parity and
 * ownership checks in both variants, without the timed trials.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Measurement } from "./benchmark-capture-bitmaps-runtime.js";
import {
  benchmarkVariants as variants,
  comparisonSource,
  summarizeTrials,
  type BenchmarkVariant as Variant,
} from "./benchmark-capture-bitmaps-shared.js";

const trials = 10;
const verifyOnly = process.argv.includes("--verify");
const directory = await mkdtemp(path.join(os.tmpdir(), "ork-capture-"));

async function bundle(variant: Variant) {
  // Keep the experiment out of the shipping code. `comparisonSource` fails on
  // source drift rather than silently benchmarking two identical paths.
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
            const contents = comparisonSource(await readFile(args.path, "utf8"), variant);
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

try {
  for (const variant of variants) await bundle(variant);
  const parity = run("copied", "verify");
  assert.deepEqual(run("direct", "verify"), parity);
  console.log(JSON.stringify({ parity, trials: verifyOnly ? 0 : trials }));
  // Timed trials are skipped with --verify; the finally still removes the bundles.
  const fixtures = verifyOnly ? [] : ["800x500@1", "1600x1000@2", "2000x2000@1", "2560x1600@2"];
  let qualified = 0;
  for (const fixture of fixtures) {
    const samples: Record<Variant, Measurement[]> = { copied: [], direct: [] };
    for (let i = 0; i < trials; i++) {
      for (const variant of i % 2 ? variants.toReversed() : variants) {
        const sample: Measurement = run(variant, fixture);
        samples[variant].push(sample);
        assert.deepEqual(sample.regions, samples.copied[0]!.regions);
      }
    }
    for (const variant of variants) {
      const summary = summarizeTrials(samples[variant]);
      if (summary.medianGrowthMiB === null) qualified++;
      console.log(JSON.stringify({ fixture, variant, ...summary }));
    }
  }
  if (qualified > 0) {
    console.error(
      `${qualified} fixture and variant rows had trials that kept an earlier RSS peak: ` +
        "their growth is reported only as growthUpperBoundMiB.",
    );
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
