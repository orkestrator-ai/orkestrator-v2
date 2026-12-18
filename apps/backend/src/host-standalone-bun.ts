import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractZipEntry } from "@orkestrator/toolchain/manager";
import {
  RELEASE_RUNTIME_PATH,
  releasePackageRoot,
  type CommandRunner,
  type ServiceBun,
  type StandaloneLayout,
} from "@orkestrator/protocol/node/standalone-service";

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const RELEASE_HOSTS = new Set([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
]);

export interface BunHost {
  platform: NodeJS.Platform;
  arch: string;
  avx2: boolean;
  musl: boolean;
}

/** Match the public installer. Unknown x64 capabilities need the baseline build. */
async function detectHost(run: CommandRunner): Promise<BunHost> {
  const { platform, arch } = process;
  let avx2 = false;
  if (arch === "x64") {
    const features =
      platform === "darwin"
        ? await run(
            "/usr/sbin/sysctl",
            ["-n", "machdep.cpu.features", "machdep.cpu.leaf7_features"],
            { timeoutMs: 5_000 },
          ).then(
            (result) => result.stdout,
            () => "",
          )
        : await readFile("/proc/cpuinfo", "utf8").catch(() => "");
    avx2 = /\bavx2\b/i.test(features);
  }
  return { platform, arch, avx2, musl: platform === "linux" && existsSync("/etc/alpine-release") };
}

export function bunArchiveName({ platform, arch, avx2, musl }: BunHost): string {
  if ((platform !== "linux" && platform !== "darwin") || (arch !== "arm64" && arch !== "x64")) {
    throw new Error(`Unsupported Bun platform: ${platform}/${arch}`);
  }
  const cpu = arch === "arm64" ? "aarch64" : "x64";
  return `bun-${platform}-${cpu}${musl ? "-musl" : ""}${arch === "x64" && !avx2 ? "-baseline" : ""}.zip`;
}

async function download(url: URL, file: string, fetchImpl: typeof fetch, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
  for (let hop = 0; hop < 5; hop++) {
    if (url.protocol !== "https:" || !RELEASE_HOSTS.has(url.host) || url.username || url.password) {
      throw new Error("Untrusted Bun download redirect");
    }
    const response = await fetchImpl(url.href, { redirect: "manual", signal: deadline });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    const body = response.body;
    if (!response.ok || !body) {
      await body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const hash = createHash("sha256");
    async function* chunks() {
      let size = 0;
      for await (const chunk of body!) {
        size += chunk.byteLength;
        if (size > MAX_ARCHIVE_BYTES) throw new Error("Bun archive exceeds size limit");
        hash.update(chunk);
        yield chunk;
      }
    }
    await writeFile(file, chunks(), { flag: "wx", mode: 0o600, signal: deadline });
    return hash.digest("hex");
  }
  throw new Error("Too many Bun download redirects");
}

export async function provisionBun(options: {
  layout: StandaloneLayout;
  releaseDir: string;
  range: string;
  run: CommandRunner;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  host?: BunHost;
}): Promise<ServiceBun> {
  const { layout, releaseDir, range, run, fetchImpl, signal } = options;
  const pins = Bun.file(
    path.join(releasePackageRoot(releaseDir), RELEASE_RUNTIME_PATH, "bun-pins.json"),
  );
  const manifest = pins.size <= 16 * 1024 ? await pins.json().catch(() => null) : null;
  const version = manifest?.version;
  if (
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    version !== range.trim().replace(/^>=\s*/, "")
  ) {
    throw new Error(`Release needs Bun ${range} but has no matching Bun pin`);
  }
  const file = bunArchiveName(options.host ?? (await detectHost(run)));
  const digest = manifest.sha256?.[file];
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error(`No valid Bun ${version} SHA-256 pin for ${file}`);
  }

  const parent = path.join(layout.root, "bun");
  const dir = path.join(parent, version);
  for (const directory of [parent, dir]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new Error("Unsafe Bun install directory");
  }
  const staging = await mkdtemp(path.join(dir, ".install-"));
  try {
    const archive = path.join(staging, file);
    const url = new URL(`https://github.com/oven-sh/bun/releases/download/bun-v${version}/${file}`);
    const actual = await download(url, archive, fetchImpl, signal).catch((error: unknown) => {
      throw new Error(
        `Bun ${version} download failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    if (actual !== digest) throw new Error(`Bun ${version} checksum mismatch for ${file}`);
    signal.throwIfAborted();
    const candidate = path.join(staging, "bun");
    await extractZipEntry(
      archive,
      candidate,
      `Bun ${version}`,
      {
        entryPath: `${file.slice(0, -4)}/bun`,
      },
      { maxBytes: 512 * 1024 * 1024 },
    );
    const probe = await run(candidate, ["--version"], { timeoutMs: 30_000, signal });
    if (probe.stdout.trim() !== version)
      throw new Error(`Downloaded Bun did not report version ${version}`);
    signal.throwIfAborted();
    const bun = path.join(dir, "bun");
    await rename(candidate, bun);
    return { bun, bunVersion: version };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
