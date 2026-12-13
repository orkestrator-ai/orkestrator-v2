import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import * as tar from "tar-stream";
import { sha256File } from "./file-stamps.js";
import { ensurePinnedToolchains, type EnsurePinnedToolchainsOptions } from "./manager.js";
import type { ToolchainArtifact } from "./manifest.js";

// A bundle file that changes while a launch is verifying it. Store-level
// refusal is covered in file-stamps.test.ts; these drive the refusal through a
// whole launch on both the plain and the macOS repairable (Pi) branches.

const LAUNCHER = Buffer.from("#!/bin/sh\nexit 0\n");
const AUXILIARY = {
  node: Buffer.from("bundled runtime"),
  "helper.js": Buffer.from("lazy runtime"),
} as const;
type AuxiliaryName = keyof typeof AUXILIARY;
const AUXILIARY_NAMES = Object.keys(AUXILIARY) as AuxiliaryName[];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function sha256(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

/** The manager's tree digest for read-only (0400) extracted files. */
function bundleIntegrity(files: Record<string, Buffer>) {
  const hash = createHash("sha256");
  let totalSize = 0;
  const names = Object.keys(files).sort((left, right) => left.localeCompare(right));
  for (const name of names) {
    const body = files[name]!;
    totalSize += body.byteLength;
    hash.update(`${name}\0${body.byteLength}\0-\0${sha256(body)}\n`);
  }
  return { fileCount: names.length, totalSize, sha256: hash.digest("hex") };
}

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

async function fixture(repairable: boolean) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "orkestrator-bundle-races-"));
  directories.push(dataDir);
  const archive = await tarGzip([
    { name: "dist-package/pi", body: LAUNCHER },
    ...AUXILIARY_NAMES.map((name) => ({ name: `dist-package/${name}`, body: AUXILIARY[name] })),
  ]);
  const artifact: ToolchainArtifact = {
    name: "pi",
    version: "1.2.3",
    platform: "darwin",
    architecture: "arm64",
    archive: {
      format: "tar.gz",
      url: "https://downloads.example.test/pi.tar.gz",
      entryPath: "dist-package/pi",
      bundleRoot: "dist-package/",
      bundleIntegrity: bundleIntegrity({ ...AUXILIARY }),
      size: archive.byteLength,
      sha256: sha256(archive),
      allowedHosts: ["downloads.example.test"],
    },
    executable: {
      fileName: "pi",
      size: LAUNCHER.byteLength,
      sha256: sha256(LAUNCHER),
      ...(repairable ? { repairInvalidMacSignature: true } : {}),
    },
  };
  let downloads = 0;
  const launch = (options: Partial<EnsurePinnedToolchainsOptions> = {}) =>
    ensurePinnedToolchains({
      dataDir,
      artifacts: [artifact],
      fetchImpl: async () => {
        downloads += 1;
        return new Response(archive, {
          status: 200,
          headers: { "content-length": String(archive.byteLength) },
        });
      },
      skipExecutableProbeForTests: true,
      skipVersionLeaseForTests: true,
      // Freshly extracted files would otherwise be racy and always re-hashed.
      timingsForTests: { racyStampWindowMs: -60_000 },
      ...options,
    });
  const first = await launch();
  const bundleDirectory = path.dirname(await readlink(path.join(first.binDir, "pi")));
  return { launch, bundleDirectory, downloads: () => downloads };
}

async function expectRestored(bundleDirectory: string) {
  for (const name of AUXILIARY_NAMES) {
    expect(await readFile(path.join(bundleDirectory, name))).toEqual(AUXILIARY[name]);
  }
  expect(await readFile(path.join(bundleDirectory, "pi"))).toEqual(LAUNCHER);
}

/** Changes made to an auxiliary file, or its sibling, right after it is hashed. */
const midHashChanges: Array<{
  name: string;
  change: (hashed: string, sibling: string) => Promise<void>;
}> = [
  {
    // A new inode with different bytes of the same size.
    name: "same-size rewrite",
    change: async (hashed) => {
      await writeFile(`${hashed}.new`, "X".repeat((await readFile(hashed)).byteLength), {
        mode: 0o400,
      });
      await rename(`${hashed}.new`, hashed);
    },
  },
  { name: "mode-only change", change: (hashed) => chmod(hashed, 0o600) },
  {
    // Listed as a regular file, a symlink by the time it is visited.
    name: "sibling replaced by a symlink after listing",
    change: async (hashed, sibling) => {
      await rm(sibling);
      await symlink(hashed, sibling);
    },
  },
];

for (const repairable of [false, true]) {
  describe(`a bundle file changing during a launch check (${repairable ? "repairable" : "plain"} launcher)`, () => {
    for (const { name, change } of midHashChanges) {
      test(`${name} invalidates and reinstalls instead of failing the launch`, async () => {
        const { launch, bundleDirectory, downloads } = await fixture(repairable);
        expect(downloads()).toBe(1);
        let changed = false;
        await launch({
          fullVerification: true,
          hashFileForTests: async (filePath) => {
            const digest = await sha256File(filePath);
            const hashedName = path.basename(filePath) as AuxiliaryName;
            if (!changed && path.dirname(filePath) === bundleDirectory && hashedName in AUXILIARY) {
              changed = true;
              const sibling = AUXILIARY_NAMES.find((other) => other !== hashedName)!;
              await change(filePath, path.join(bundleDirectory, sibling));
            }
            return digest;
          },
        });
        expect(changed).toBe(true);
        expect(downloads()).toBe(2);
        await expectRestored(bundleDirectory);
      });
    }
  });
}

describe("final verification of a warm bundle", () => {
  for (const repairable of [false, true]) {
    test(`refuses activation when an auxiliary file gets same-size bytes after the initial walk (${repairable ? "repairable" : "plain"})`, async () => {
      const { launch, bundleDirectory, downloads } = await fixture(repairable);
      const target = path.join(bundleDirectory, "helper.js");
      const hashed: string[] = [];
      const recordHash = async (filePath: string) => {
        hashed.push(filePath);
        return sha256File(filePath);
      };
      // Warm: the initial walk reuses every auxiliary stamp.
      await launch({ hashFileForTests: recordHash });
      expect(hashed.filter((file) => file.startsWith(bundleDirectory + path.sep))).toEqual([]);

      await expect(
        launch({
          hashFileForTests: recordHash,
          beforeFinalVerificationForTests: async () => {
            await writeFile(`${target}.new`, "LAZY RUNTIME", { mode: 0o400 });
            await rename(`${target}.new`, target);
          },
        }),
      ).rejects.toThrow("failed final verification");
      // The final walk observed the file again rather than reusing the stamp.
      expect(hashed).toContain(target);
      expect(downloads()).toBe(1);

      // The next launch repairs the tree.
      await launch();
      expect(downloads()).toBe(2);
      await expectRestored(bundleDirectory);
    });
  }
});
