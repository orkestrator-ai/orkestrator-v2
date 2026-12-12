/**
 * Run in a dedicated Bun process. See docs/reports/2026-12-12-pi-verification.md
 * for the pinned archive and baseline checkout commands.
 * tests/unit/benchmark-pi-verification.test.ts runs `measurePiVerification`
 * on a small synthetic bundle so its count assertions and mocking stay working.
 */
import { mock } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type * as ManagerModule from "../packages/toolchain/src/manager.js";
import {
  pinnedToolchainArtifacts,
  type ToolchainArtifact,
} from "../packages/toolchain/src/manifest.js";

type Manager = Pick<
  typeof ManagerModule,
  "ensurePinnedToolchains" | "pinnedArtifactDirectory" | "toolchainRootDir"
>;

export type VerificationImplementation = {
  name: string;
  /** Loaded after the filesystem wrappers are installed. */
  load: () => Promise<Manager>;
  /** `lstat` calls per auxiliary file on a warm run; a cold run adds one. */
  warmStatsPerFile: number;
};

export type VerificationSample = { runs: number; medianMs: number; p95Ms: number };

export type MeasurePiVerificationOptions = {
  artifact: ToolchainArtifact;
  archive: NonSharedBuffer;
  implementations: readonly VerificationImplementation[];
  /** Measured rounds; one more is run first and discarded. */
  rounds: number;
  /** Wait after install so fresh files age past the racy-stamp window. */
  settleMs: number;
  /** Parent of the temporary data directory. */
  workDirectory: string;
  timingsForTests?: Parameters<Manager["ensurePinnedToolchains"]>[0]["timingsForTests"];
  log?: (label: string, value: unknown) => void;
};

// Count API calls, not kernel syscalls.
function count<T extends (...args: never[]) => unknown>(fn: T, counts: Map<string, number>): T {
  return new Proxy(fn, {
    apply(target, self, args) {
      const file = args[0];
      if (typeof file === "string") counts.set(file, (counts.get(file) ?? 0) + 1);
      return Reflect.apply(target, self, args);
    },
  });
}

/**
 * Times cold and warm verification of one installed bundle for each
 * implementation, asserting the per-file `lstat` and hash counts on every run.
 */
export async function measurePiVerification(
  options: MeasurePiVerificationOptions,
): Promise<Map<string, VerificationSample>> {
  const { artifact, implementations, log = () => undefined } = options;
  const integrity = artifact.archive.bundleIntegrity;
  assert.ok(integrity, "The artifact must pin a bundle tree digest");
  const reads = new Map<string, number>();
  const hashes = new Map<string, number>();
  const originalPromises = { ...fsp };
  const originalFs = { ...fs };
  await fsp.mkdir(options.workDirectory, { recursive: true });
  const dataDir = await fsp.mkdtemp(path.join(options.workDirectory, "pi-startup-"));
  try {
    // Wrap before loading any manager.
    mock.module("node:fs/promises", () => ({
      ...originalPromises,
      lstat: count(originalPromises.lstat, reads),
    }));
    mock.module("node:fs", () => ({
      ...originalFs,
      createReadStream: count(originalFs.createReadStream, hashes),
    }));
    const loaded: Array<[VerificationImplementation, Manager]> = [];
    for (const implementation of implementations) {
      loaded.push([implementation, await implementation.load()]);
    }
    // The last implementation (the one under test) installs the bundle.
    const current = loaded.at(-1)![1];
    const directory = current.pinnedArtifactDirectory(dataDir, artifact);
    const launcher = path.join(directory, artifact.executable.fileName);
    const stamp = path.join(current.toolchainRootDir(dataDir), ".verified-stamps.json");
    const ensureOptions = {
      dataDir,
      artifacts: [artifact],
      skipExecutableProbeForTests: true,
      skipVersionLeaseForTests: true,
      timingsForTests: options.timingsForTests,
      fetchImpl: async (): Promise<Response> => {
        throw new Error("Unexpected reinstall");
      },
    };
    await current.ensurePinnedToolchains({
      ...ensureOptions,
      fetchImpl: async () => new Response(options.archive),
    });
    if (options.settleMs > 0) await Bun.sleep(options.settleMs);
    const samples = new Map<string, number[]>();
    for (let round = 0; round <= options.rounds; round++) {
      const order = round % 2 ? loaded : [...loaded].reverse();
      for (const [implementation, manager] of order) {
        for (const cold of [true, false]) {
          if (cold) await fsp.rm(stamp, { force: true });
          reads.clear();
          hashes.clear();
          const start = performance.now();
          await manager.ensurePinnedToolchains(ensureOptions);
          const elapsed = performance.now() - start;
          const aux = [...reads.keys()].filter(
            (file) => file.startsWith(directory + path.sep) && file !== launcher,
          );
          assert.equal(aux.length, integrity.fileCount);
          const stats = implementation.warmStatsPerFile + Number(cold);
          for (const file of aux) {
            assert.equal(reads.get(file), stats, `${implementation.name} lstat count for ${file}`);
            assert.equal(hashes.get(file) ?? 0, Number(cold), `hash count for ${file}`);
          }
          assert.equal(hashes.get(launcher) ?? 0, Number(cold));
          if (!round) continue;
          const label = implementation.name + " " + (cold ? "cold" : "warm");
          const times = samples.get(label) ?? [];
          if (!times.length)
            log(label, {
              auxStats: aux.reduce((sum, file) => sum + reads.get(file)!, 0),
              auxHashes: aux.reduce((sum, file) => sum + (hashes.get(file) ?? 0), 0),
              auxBytes: cold ? integrity.totalSize : 0,
              launcherHashes: hashes.get(launcher) ?? 0,
              launcherBytes: cold ? artifact.executable.size : 0,
            });
          times.push(elapsed);
          samples.set(label, times);
        }
      }
    }
    const results = new Map<string, VerificationSample>();
    for (const [label, times] of samples) {
      times.sort((a, b) => a - b);
      const middle = Math.floor(times.length / 2);
      const medianMs =
        times.length % 2 ? times[middle]! : (times[middle - 1]! + times[middle]!) / 2;
      const sample = {
        runs: times.length,
        medianMs,
        p95Ms: times[Math.ceil(times.length * 0.95) - 1]!,
      };
      results.set(label, sample);
      log(label, sample);
    }
    return results;
  } finally {
    mock.module("node:fs/promises", () => originalPromises);
    mock.module("node:fs", () => originalFs);
    await fsp.rm(dataDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const archivePath = process.argv[2];
  const baseline = process.argv[3];
  if (!archivePath || !baseline)
    throw new Error("Expected Pi archive and baseline toolchain src directory");
  const pi = pinnedToolchainArtifacts("linux", "x64").find((tool) => tool.name === "pi")!;
  assert.equal(pi.archive.bundleIntegrity?.fileCount, 208);
  const archive = await fsp.readFile(archivePath);
  assert.equal(new Bun.CryptoHasher("sha256").update(archive).digest("hex"), pi.archive.sha256);
  await measurePiVerification({
    artifact: pi,
    archive,
    implementations: [
      {
        name: "baseline",
        load: () => import(path.resolve(baseline, "manager.ts")),
        warmStatsPerFile: 4,
      },
      {
        name: "shared",
        load: () => import("../packages/toolchain/src/manager.js"),
        warmStatsPerFile: 2,
      },
    ],
    rounds: 20,
    // Age the freshly extracted files past the production racy-stamp window.
    settleMs: 2200,
    workDirectory: path.resolve("output"),
    log: (label, value) => console.log(label, value),
  });
}
