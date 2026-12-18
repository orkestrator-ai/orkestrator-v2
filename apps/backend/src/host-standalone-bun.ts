import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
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
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 5;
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

/** What {@link detectHost} reads, replaceable in tests. */
export interface HostProbes {
  platform?: NodeJS.Platform;
  arch?: string;
  /** The running executable, whose program interpreter names the host's libc. */
  execPath?: string;
  readText?: (file: string) => Promise<string>;
  exists?: (file: string) => boolean;
}

const MAX_INTERPRETER_BYTES = 4096;

/**
 * The program interpreter (`PT_INTERP`) of a little-endian ELF executable,
 * such as `/lib/ld-musl-x86_64.so.1`, or null for anything else (a static
 * or non-ELF file, a big-endian one, an unreadable one).
 */
export async function readElfInterpreter(file: string): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(file, "r");
    const read = async (position: number, length: number) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle!.read(buffer, 0, length, position);
      return bytesRead === length ? buffer : null;
    };
    const header = await read(0, 64);
    if (!header || header.readUInt32BE(0) !== 0x7f454c46 || header[5] !== 1) return null;
    const wide = header[4] === 2;
    if (!wide && header[4] !== 1) return null;
    const phoff = wide ? Number(header.readBigUInt64LE(0x20)) : header.readUInt32LE(0x1c);
    const phentsize = header.readUInt16LE(wide ? 0x36 : 0x2a);
    const phnum = header.readUInt16LE(wide ? 0x38 : 0x2c);
    if (phnum > 256 || phentsize < (wide ? 56 : 32)) return null;
    for (let index = 0; index < phnum; index += 1) {
      const entry = await read(phoff + index * phentsize, phentsize);
      if (!entry) return null;
      if (entry.readUInt32LE(0) !== 3) continue; // PT_INTERP
      const offset = wide ? Number(entry.readBigUInt64LE(0x08)) : entry.readUInt32LE(0x04);
      const size = wide ? Number(entry.readBigUInt64LE(0x20)) : entry.readUInt32LE(0x10);
      if (size < 2 || size > MAX_INTERPRETER_BYTES) return null;
      const text = await read(offset, size);
      return text ? text.toString("utf8").replace(/\0+$/, "") : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

const MUSL_LOADERS: Record<string, string> = {
  x64: "/lib/ld-musl-x86_64.so.1",
  arm64: "/lib/ld-musl-aarch64.so.1",
};
const GLIBC_LOADERS: Record<string, string[]> = {
  x64: ["/lib64/ld-linux-x86-64.so.2", "/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2"],
  arm64: ["/lib/ld-linux-aarch64.so.1", "/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1"],
};

/**
 * Match the public installer. Unknown x64 capabilities need the baseline
 * build. The libc is the one the running Bun was linked against, read from
 * its program interpreter; a distribution marker or the loaders present are
 * only the fallback when that cannot be read.
 */
export async function detectHost(run: CommandRunner, probes: HostProbes = {}): Promise<BunHost> {
  const platform = probes.platform ?? process.platform;
  const arch = probes.arch ?? process.arch;
  const readText = probes.readText ?? ((file: string) => readFile(file, "utf8"));
  const exists = probes.exists ?? existsSync;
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
        : await readText("/proc/cpuinfo").catch(() => "");
    avx2 = /\bavx2\b/i.test(features);
  }
  let musl = false;
  if (platform === "linux") {
    const interpreter = await readElfInterpreter(probes.execPath ?? process.execPath);
    if (interpreter) musl = /ld-musl-/.test(path.basename(interpreter));
    else {
      const muslLoader = MUSL_LOADERS[arch];
      musl =
        exists("/etc/alpine-release") ||
        (muslLoader !== undefined &&
          exists(muslLoader) &&
          !(GLIBC_LOADERS[arch] ?? []).some((loader) => exists(loader)));
    }
  }
  return { platform, arch, avx2, musl };
}

export function bunArchiveName({ platform, arch, avx2, musl }: BunHost): string {
  if ((platform !== "linux" && platform !== "darwin") || (arch !== "arm64" && arch !== "x64")) {
    throw new Error(`Unsupported Bun platform: ${platform}/${arch}`);
  }
  const cpu = arch === "arm64" ? "aarch64" : "x64";
  return `bun-${platform}-${cpu}${musl ? "-musl" : ""}${arch === "x64" && !avx2 ? "-baseline" : ""}.zip`;
}

export interface DownloadLimits {
  maxArchiveBytes?: number;
  timeoutMs?: number;
}

async function download(
  url: URL,
  file: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  limits: DownloadLimits,
) {
  const maxBytes = limits.maxArchiveBytes ?? MAX_ARCHIVE_BYTES;
  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(limits.timeoutMs ?? DOWNLOAD_TIMEOUT_MS),
  ]);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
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
        if (size > maxBytes) throw new Error("Bun archive exceeds size limit");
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
  limits?: DownloadLimits;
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
  const bun = path.join(dir, "bun");
  // A Bun this function published earlier (a cancelled or failed job, an
  // earlier release with the same pin) is reused when it still runs and
  // reports the pinned version, so a retry needs no network.
  const installed = await lstat(bun).catch(() => null);
  if (installed?.isFile()) {
    const probe = await run(bun, ["--version"], { timeoutMs: 30_000, signal }).catch(() => null);
    signal.throwIfAborted();
    if (probe?.stdout.trim() === version) return { bun, bunVersion: version };
  }
  const staging = await mkdtemp(path.join(dir, ".install-"));
  try {
    const archive = path.join(staging, file);
    const url = new URL(`https://github.com/oven-sh/bun/releases/download/bun-v${version}/${file}`);
    const actual = await download(url, archive, fetchImpl, signal, options.limits ?? {}).catch(
      (error: unknown) => {
        throw new Error(
          `Bun ${version} download failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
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
    await rename(candidate, bun);
    return { bun, bunVersion: version };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
