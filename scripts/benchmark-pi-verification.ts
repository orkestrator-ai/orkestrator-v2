/**
 * Run in a dedicated Bun process. See docs/reports/2026-12-12-pi-verification.md
 * for the pinned archive and baseline checkout commands.
 */
import { mock } from "bun:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pinnedToolchainArtifacts } from "../packages/toolchain/src/manifest.js";

const archive = process.argv[2];
const baseline = process.argv[3];
if (!archive || !baseline)
  throw new Error("Expected Pi archive and baseline toolchain src directory");
const pi = pinnedToolchainArtifacts("linux", "x64").find((tool) => tool.name === "pi")!;
const integrity = pi.archive.bundleIntegrity!;
assert.equal(integrity.fileCount, 208);
const body = await fsp.readFile(archive);
assert.equal(new Bun.CryptoHasher("sha256").update(body).digest("hex"), pi.archive.sha256);

const dataDir = await fsp.mkdtemp(path.resolve("output/pi-startup-"));
const reads = new Map<string, number>();
const hashes = new Map<string, number>();
const originalStat = fsp.lstat;
const originalStream = fs.createReadStream;

// Wrap before loading either manager. Count API calls, not kernel syscalls.
function count<T extends (...args: never[]) => unknown>(fn: T, counts: Map<string, number>): T {
  return new Proxy(fn, {
    apply(target, self, args) {
      const file = args[0];
      if (typeof file === "string") counts.set(file, (counts.get(file) ?? 0) + 1);
      return Reflect.apply(target, self, args);
    },
  });
}

try {
  mock.module("node:fs/promises", () => ({ ...fsp, lstat: count(originalStat, reads) }));
  mock.module("node:fs", () => ({ ...fs, createReadStream: count(originalStream, hashes) }));
  const current = await import("../packages/toolchain/src/manager.js");
  const before: typeof current = await import(path.resolve(baseline, "manager.ts"));
  const directory = current.pinnedArtifactDirectory(dataDir, pi);
  const launcher = path.join(directory, pi.executable.fileName);
  const stamp = path.join(current.toolchainRootDir(dataDir), ".verified-stamps.json");
  const options = {
    dataDir,
    artifacts: [pi],
    skipExecutableProbeForTests: true,
    skipVersionLeaseForTests: true,
    fetchImpl: async (): Promise<Response> => {
      throw new Error("Unexpected reinstall");
    },
  };
  await current.ensurePinnedToolchains({ ...options, fetchImpl: async () => new Response(body) });
  // Age the freshly extracted files past the production racy-stamp window.
  await Bun.sleep(2200);
  const samples = new Map<string, number[]>();
  for (let i = 0; i <= 20; i++) {
    const pair = [
      ["baseline", before],
      ["shared", current],
    ] as const;
    for (const [name, manager] of i % 2 ? pair : [...pair].reverse()) {
      for (const cold of [true, false]) {
        if (cold) await fsp.rm(stamp, { force: true });
        reads.clear();
        hashes.clear();
        const start = performance.now();
        await manager.ensurePinnedToolchains(options);
        const elapsed = performance.now() - start;
        const aux = [...reads.keys()].filter(
          (file) => file.startsWith(directory + path.sep) && file !== launcher,
        );
        assert.equal(aux.length, integrity.fileCount);
        const stats = (name === "baseline" ? 4 : 2) + Number(cold);
        for (const file of aux) {
          assert.equal(reads.get(file), stats);
          assert.equal(hashes.get(file) ?? 0, Number(cold));
        }
        assert.equal(hashes.get(launcher) ?? 0, Number(cold));
        if (!i) continue;
        const label = name + " " + (cold ? "cold" : "warm");
        const times = samples.get(label) ?? [];
        if (!times.length)
          console.log(label, {
            auxStats: aux.reduce((sum, file) => sum + reads.get(file)!, 0),
            auxHashes: aux.reduce((sum, file) => sum + (hashes.get(file) ?? 0), 0),
            auxBytes: cold ? integrity.totalSize : 0,
            launcherHashes: hashes.get(launcher) ?? 0,
            launcherBytes: cold ? pi.executable.size : 0,
          });
        times.push(elapsed);
        samples.set(label, times);
      }
    }
  }
  for (const [label, times] of samples) {
    times.sort((a, b) => a - b);
    const middle = times.length / 2;
    console.log(label, {
      runs: times.length,
      medianMs: (times[middle - 1]! + times[middle]!) / 2,
      p95Ms: times[Math.ceil(times.length * 0.95) - 1],
    });
  }
} finally {
  await fsp.rm(dataDir, { recursive: true, force: true });
}
