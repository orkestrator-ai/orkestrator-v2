import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import * as tar from "tar-stream";
import type { ToolchainArtifact } from "../../packages/toolchain/src/manifest.js";
import {
  measurePiVerification,
  type VerificationImplementation,
} from "../../scripts/benchmark-pi-verification.js";

// Runs the Pi verification benchmark on a tiny synthetic bundle, so its
// filesystem wrappers and per-file count assertions are exercised without the
// real 208-file archive or a baseline checkout.

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const sha256 = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

async function tarGzip(entries: Array<{ name: string; body: Buffer }>): Promise<NonSharedBuffer> {
  const pack = tar.pack();
  const collecting = (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of pack as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  })();
  for (const entry of entries) {
    await new Promise<void>((resolve, reject) => {
      pack.entry({ name: entry.name, size: entry.body.byteLength }, entry.body, (error) =>
        error ? reject(error) : resolve(),
      );
    });
  }
  pack.finalize();
  return gzipSync(await collecting);
}

async function syntheticBundle() {
  const launcher = Buffer.from("#!/bin/sh\nexit 0\n");
  const auxiliary = { node: Buffer.from("bundled runtime"), "lib/a.js": Buffer.from("a") };
  const archive = await tarGzip([
    { name: "dist/pi", body: launcher },
    ...Object.entries(auxiliary).map(([name, body]) => ({ name: `dist/${name}`, body })),
  ]);
  // The manager's tree digest for read-only (0400) extracted files.
  const tree = createHash("sha256");
  let totalSize = 0;
  for (const name of Object.keys(auxiliary).sort((left, right) => left.localeCompare(right))) {
    const body = auxiliary[name as keyof typeof auxiliary];
    totalSize += body.byteLength;
    tree.update(`${name}\0${body.byteLength}\0-\0${sha256(body)}\n`);
  }
  const artifact: ToolchainArtifact = {
    name: "pi",
    version: "1.2.3",
    platform: "linux",
    architecture: "x64",
    archive: {
      format: "tar.gz",
      url: "https://downloads.example.test/pi.tar.gz",
      entryPath: "dist/pi",
      bundleRoot: "dist/",
      bundleIntegrity: { fileCount: 2, totalSize, sha256: tree.digest("hex") },
      size: archive.byteLength,
      sha256: sha256(archive),
      allowedHosts: ["downloads.example.test"],
    },
    executable: { fileName: "pi", size: launcher.byteLength, sha256: sha256(launcher) },
  };
  const workDirectory = await mkdtemp(path.join(os.tmpdir(), "pi-verification-benchmark-"));
  roots.push(workDirectory);
  return { artifact, archive, workDirectory };
}

const current = (warmStatsPerFile: number): VerificationImplementation => ({
  name: "shared",
  load: () => import("../../packages/toolchain/src/manager.js"),
  warmStatsPerFile,
});

test("measures cold and warm runs with the expected per-file counts", async () => {
  const logged: string[] = [];
  const results = await measurePiVerification({
    ...(await syntheticBundle()),
    implementations: [current(2)],
    rounds: 2,
    settleMs: 0,
    timingsForTests: { racyStampWindowMs: -60_000 },
    log: (label) => logged.push(label),
  });
  expect([...results.keys()].sort()).toEqual(["shared cold", "shared warm"]);
  for (const sample of results.values()) {
    expect(sample.runs).toBe(2);
    expect(sample.medianMs).toBeGreaterThan(0);
    expect(sample.p95Ms).toBeGreaterThanOrEqual(sample.medianMs);
  }
  expect(logged).toContain("shared warm");
});

test("rejects a run whose metadata reads do not match the expected count", async () => {
  await expect(
    measurePiVerification({
      ...(await syntheticBundle()),
      implementations: [current(4)],
      rounds: 1,
      settleMs: 0,
      timingsForTests: { racyStampWindowMs: -60_000 },
    }),
  ).rejects.toThrow("shared lstat count");
});
