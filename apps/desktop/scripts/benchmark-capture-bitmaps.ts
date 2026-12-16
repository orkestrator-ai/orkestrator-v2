/**
 * Run with Bun from the repository root (`mise run bench:capture-bitmaps`).
 * Each trial gets a fresh Electron main process so the kernel's peak RSS
 * cannot carry over between trials. `--verify` runs only the parity and
 * ownership checks, without the timed trials.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Measurement } from "./benchmark-capture-bitmaps-runtime.js";
import { summarizeTrials } from "./benchmark-capture-bitmaps-shared.js";

const trials = 10;
const verifyOnly = process.argv.includes("--verify");
const directory = await mkdtemp(path.join(os.tmpdir(), "ork-capture-"));

async function bundle() {
  const built = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "benchmark-capture-bitmaps-runtime.ts")],
    outdir: directory,
    naming: "capture.cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
  });
  assert(built.success);
}

function run(fixture: string) {
  const result = spawnSync(
    require("electron"),
    [
      "--user-data-dir=" + path.join(directory, "profile"),
      "--js-flags=--expose-gc",
      path.join(directory, "capture.cjs"),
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
  await bundle();
  const parity = run("verify");
  console.log(JSON.stringify({ parity, trials: verifyOnly ? 0 : trials }));
  // Timed trials are skipped with --verify; the finally still removes the bundle.
  const fixtures = verifyOnly ? [] : ["800x500@1", "1600x1000@2", "2000x2000@1", "2560x1600@2"];
  let qualified = 0;
  for (const fixture of fixtures) {
    const samples: Measurement[] = [];
    for (let i = 0; i < trials; i++) {
      const sample: Measurement = run(fixture);
      samples.push(sample);
      assert.deepEqual(sample.regions, samples[0]!.regions);
    }
    const summary = summarizeTrials(samples);
    if (summary.medianGrowthMiB === null) qualified++;
    console.log(JSON.stringify({ fixture, ...summary }));
  }
  if (qualified > 0) {
    console.error(
      `${qualified} fixture rows had trials that kept an earlier RSS peak: ` +
        "their growth is reported only as growthUpperBoundMiB.",
    );
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
