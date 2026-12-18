import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  RELEASE_RUNTIME_PATH,
  releasePackageRoot,
  runFile,
  standaloneLayout,
  type CommandRunner,
} from "@orkestrator/protocol/node/standalone-service";
import {
  bunArchiveName,
  detectHost,
  provisionBun,
  readElfInterpreter,
  type BunHost,
} from "./host-standalone-bun.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "ork-standalone-bun-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A minimal little-endian ELF header with one PT_INTERP program header. */
function elf(interpreter: string | null, wide = true): Buffer {
  const headerSize = wide ? 64 : 52;
  const entrySize = wide ? 56 : 32;
  const text = Buffer.from(`${interpreter ?? ""}\0`);
  const buffer = Buffer.alloc(headerSize + entrySize + text.length);
  buffer.writeUInt32BE(0x7f454c46, 0);
  buffer[4] = wide ? 2 : 1;
  buffer[5] = 1;
  buffer[6] = 1;
  if (wide) {
    buffer.writeBigUInt64LE(BigInt(headerSize), 0x20);
    buffer.writeUInt16LE(entrySize, 0x36);
    buffer.writeUInt16LE(1, 0x38);
  } else {
    buffer.writeUInt32LE(headerSize, 0x1c);
    buffer.writeUInt16LE(entrySize, 0x2a);
    buffer.writeUInt16LE(1, 0x2c);
  }
  const entry = headerSize;
  // PT_LOAD for a static binary, PT_INTERP otherwise.
  buffer.writeUInt32LE(interpreter === null ? 1 : 3, entry);
  const offset = headerSize + entrySize;
  if (wide) {
    buffer.writeBigUInt64LE(BigInt(offset), entry + 0x08);
    buffer.writeBigUInt64LE(BigInt(text.length), entry + 0x20);
  } else {
    buffer.writeUInt32LE(offset, entry + 0x04);
    buffer.writeUInt32LE(text.length, entry + 0x10);
  }
  text.copy(buffer, offset);
  return buffer;
}

async function executable(name: string, contents: Buffer | string): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(file, contents);
  return file;
}

const noRun: CommandRunner = async () => {
  throw new Error("unexpected command");
};

describe("readElfInterpreter", () => {
  test("reads the program interpreter of 64- and 32-bit executables", async () => {
    expect(await readElfInterpreter(await executable("a", elf("/lib/ld-musl-x86_64.so.1")))).toBe(
      "/lib/ld-musl-x86_64.so.1",
    );
    expect(await readElfInterpreter(await executable("b", elf("/lib/ld-linux.so.2", false)))).toBe(
      "/lib/ld-linux.so.2",
    );
  });

  test("answers null for static, truncated, non-ELF and missing files", async () => {
    expect(await readElfInterpreter(await executable("static", elf(null)))).toBeNull();
    expect(
      await readElfInterpreter(await executable("short", elf("/lib/ld.so").subarray(0, 70))),
    ).toBeNull();
    expect(await readElfInterpreter(await executable("text", "#!/bin/sh\n"))).toBeNull();
    expect(await readElfInterpreter(path.join(dir, "missing"))).toBeNull();
  });
});

describe("detectHost", () => {
  test("parses Darwin's sysctl features and falls back to baseline when it fails", async () => {
    const sysctl = (stdout: string): CommandRunner =>
      (async (file) => {
        expect(file).toBe("/usr/sbin/sysctl");
        return { stdout, stderr: "" };
      }) as CommandRunner;
    const darwin = { platform: "darwin" as const, arch: "x64" };
    expect(await detectHost(sysctl("FPU SSE4.2 AVX1.0\nSMEP AVX2 BMI2\n"), darwin)).toEqual({
      platform: "darwin",
      arch: "x64",
      avx2: true,
      musl: false,
    });
    expect((await detectHost(sysctl("FPU SSE4.2 AVX1.0\nSMEP BMI2\n"), darwin)).avx2).toBe(false);
    const failing: CommandRunner = async () => {
      throw new Error("sysctl unavailable");
    };
    const host = await detectHost(failing, darwin);
    expect(host.avx2).toBe(false);
    expect(bunArchiveName(host)).toBe("bun-darwin-x64-baseline.zip");
    // arm64 needs no feature probe.
    expect(await detectHost(noRun, { platform: "darwin", arch: "arm64" })).toMatchObject({
      avx2: false,
    });
  });

  test("parses /proc/cpuinfo and treats an unreadable one as baseline", async () => {
    const glibc = await executable("glibc", elf("/lib64/ld-linux-x86-64.so.2"));
    const linux = (cpuinfo: string | null) => ({
      platform: "linux" as const,
      arch: "x64",
      execPath: glibc,
      readText: async (file: string) => {
        expect(file).toBe("/proc/cpuinfo");
        if (cpuinfo === null) throw new Error("EACCES");
        return cpuinfo;
      },
    });
    const avx2 = await detectHost(noRun, linux("flags\t: fpu sse4_2 avx avx2 bmi2\n"));
    expect(bunArchiveName(avx2)).toBe("bun-linux-x64.zip");
    expect(bunArchiveName(await detectHost(noRun, linux("flags\t: fpu sse4_2 avx\n")))).toBe(
      "bun-linux-x64-baseline.zip",
    );
    expect(bunArchiveName(await detectHost(noRun, linux(null)))).toBe("bun-linux-x64-baseline.zip");
  });

  test("reads musl from the running executable, with no Alpine marker", async () => {
    const musl = await executable("musl", elf("/lib/ld-musl-aarch64.so.1"));
    const glibc = await executable("glibc", elf("/lib/ld-linux-aarch64.so.1"));
    const markerEverywhere = () => true;
    // The interpreter decides even where a distribution marker says otherwise.
    const host = await detectHost(noRun, {
      platform: "linux",
      arch: "arm64",
      execPath: musl,
      exists: () => false,
    });
    expect(bunArchiveName(host)).toBe("bun-linux-aarch64-musl.zip");
    expect(
      (
        await detectHost(noRun, {
          platform: "linux",
          arch: "arm64",
          execPath: glibc,
          exists: markerEverywhere,
        })
      ).musl,
    ).toBe(false);
  });

  test("without a readable interpreter, falls back to the marker or the loaders present", async () => {
    const fallback = (present: string[]) =>
      detectHost(noRun, {
        platform: "linux",
        arch: "x64",
        execPath: path.join(dir, "missing"),
        readText: async () => "flags: avx2",
        exists: (file) => present.includes(file),
      });
    expect((await fallback(["/etc/alpine-release"])).musl).toBe(true);
    expect((await fallback(["/lib/ld-musl-x86_64.so.1"])).musl).toBe(true);
    expect((await fallback(["/lib/ld-musl-x86_64.so.1", "/lib64/ld-linux-x86-64.so.2"])).musl).toBe(
      false,
    );
    expect((await fallback([])).musl).toBe(false);
    expect(bunArchiveName(await fallback(["/lib/ld-musl-x86_64.so.1"]))).toBe(
      "bun-linux-x64-musl.zip",
    );
  });

  test("a macOS host is never musl", async () => {
    expect(
      (await detectHost(noRun, { platform: "darwin", arch: "arm64", exists: () => true })).musl,
    ).toBe(false);
  });
});

// ZIP containing bun-linux-x64/bun, a shell script printing 1.4.5.
const zip = Buffer.from(
  "UEsDBBQAAAAAAAAAIQAjL24uFQAAABUAAAARAAAAYnVuLWxpbnV4LXg2NC9idW4jIS9iaW4vc2gKZWNobyAxLjQuNQpQSwECFAMUAAAAAAAAACEAIy9uLhUAAAAVAAAAEQAAAAAAAAAAAAAAgAEAAAAAYnVuLWxpbnV4LXg2NC9idW5QSwUGAAAAAAEAAQA/AAAARAAAAAAA",
  "base64",
);
const host: BunHost = { platform: "linux", arch: "x64", avx2: true, musl: false };
const ASSET =
  "https://release-assets.githubusercontent.com/github-production-release-asset/bun-linux-x64.zip";

describe.skipIf(process.platform === "win32")("provisionBun download", () => {
  async function fixture() {
    const layout = standaloneLayout(dir);
    const releaseDir = path.join(layout.releases, ".fetch-fixture");
    const runtime = path.join(releasePackageRoot(releaseDir), RELEASE_RUNTIME_PATH);
    await mkdir(runtime, { recursive: true });
    await writeFile(
      path.join(runtime, "bun-pins.json"),
      JSON.stringify({
        version: "1.4.5",
        sha256: { "bun-linux-x64.zip": createHash("sha256").update(zip).digest("hex") },
      }),
    );
    const installed = path.join(layout.root, "bun/1.4.5/bun");
    const provision = (
      fetchImpl: typeof fetch,
      limits?: { maxArchiveBytes?: number; timeoutMs?: number },
      signal = new AbortController().signal,
    ) =>
      provisionBun({
        layout,
        releaseDir,
        range: ">=1.4.5",
        run: runFile,
        fetchImpl,
        signal,
        host,
        limits,
      });
    /** Nothing executable was published and no staging is left behind. */
    const untouched = async () => {
      expect(existsSync(installed)).toBe(false);
      expect(await readdir(path.dirname(installed))).toEqual([]);
    };
    return { installed, provision, untouched };
  }

  /** Streams `body` in small chunks so limits apply part-way through. */
  function streamed(body: Buffer, fail?: Error): Response {
    let offset = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (fail && offset >= body.length / 2) return controller.error(fail);
          if (offset >= body.length) return controller.close();
          controller.enqueue(body.subarray(offset, offset + 16));
          offset += 16;
        },
      }),
    );
  }

  test("follows github.com's redirect to the asset host and streams the archive", async () => {
    const { installed, provision } = await fixture();
    const requests: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      requests.push({ url, redirect: init?.redirect });
      if (url.startsWith("https://github.com/"))
        return new Response(null, { status: 302, headers: { location: ASSET } });
      return streamed(zip);
    }) as unknown as typeof fetch;
    expect(await provision(fetchImpl)).toEqual({ bun: installed, bunVersion: "1.4.5" });
    expect(requests).toEqual([
      {
        url: "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-linux-x64.zip",
        redirect: "manual",
      },
      { url: ASSET, redirect: "manual" },
    ]);
  });

  test("follows a chain within the allow-list, including relative locations", async () => {
    const { installed, provision } = await fixture();
    const hops = [
      "https://objects.githubusercontent.com/a",
      "/b",
      "https://release-assets.githubusercontent.com/c",
    ];
    let index = 0;
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(url);
      const location = hops[index++];
      return location
        ? new Response(null, { status: 307, headers: { location } })
        : new Response(zip);
    }) as unknown as typeof fetch;
    expect((await provision(fetchImpl)).bun).toBe(installed);
    expect(seen.slice(1)).toEqual([
      "https://objects.githubusercontent.com/a",
      "https://objects.githubusercontent.com/b",
      "https://release-assets.githubusercontent.com/c",
    ]);
  });

  test("refuses too many redirects", async () => {
    const { provision, untouched } = await fixture();
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      return new Response(null, { status: 302, headers: { location: ASSET } });
    }) as unknown as typeof fetch;
    await expect(provision(fetchImpl)).rejects.toThrow("Too many Bun download redirects");
    expect(requests).toBe(6);
    await untouched();
  });

  test("refuses a redirect to plain HTTP on an allowed host", async () => {
    const { provision, untouched } = await fixture();
    const fetchImpl = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://release-assets.githubusercontent.com/x" },
      })) as unknown as typeof fetch;
    await expect(provision(fetchImpl)).rejects.toThrow("Untrusted Bun download redirect");
    await untouched();
  });

  test("stops an archive over the size limit", async () => {
    const { provision, untouched } = await fixture();
    const fetchImpl = (async () => streamed(zip)) as unknown as typeof fetch;
    await expect(provision(fetchImpl, { maxArchiveBytes: 64 })).rejects.toThrow(
      "Bun archive exceeds size limit",
    );
    await untouched();
  });

  test("gives up at the deadline", async () => {
    const { provision, untouched } = await fixture();
    const fetchImpl = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as unknown as typeof fetch;
    await expect(provision(fetchImpl, { timeoutMs: 30 })).rejects.toThrow("download failed");
    await untouched();
  });

  test("a stream that fails part-way publishes no executable", async () => {
    const { provision, untouched } = await fixture();
    const fetchImpl = (async () =>
      streamed(zip, new Error("connection reset"))) as unknown as typeof fetch;
    await expect(provision(fetchImpl)).rejects.toThrow("connection reset");
    await untouched();
  });

  test("reuses a published Bun that reports the pin, without the network", async () => {
    const { installed, provision } = await fixture();
    const ok = (async () => new Response(zip)) as unknown as typeof fetch;
    await provision(ok);
    let requests = 0;
    const unavailable = (async () => {
      requests += 1;
      return new Response(null, { status: 503 });
    }) as unknown as typeof fetch;
    expect(await provision(unavailable)).toEqual({ bun: installed, bunVersion: "1.4.5" });
    expect(requests).toBe(0);
  });

  test("replaces a published Bun that no longer reports the pin", async () => {
    const { installed, provision } = await fixture();
    await mkdir(path.dirname(installed), { recursive: true });
    await writeFile(installed, "#!/bin/sh\necho 1.4.4\n", { mode: 0o700 });
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      return new Response(zip);
    }) as unknown as typeof fetch;
    expect((await provision(fetchImpl)).bun).toBe(installed);
    expect(requests).toBe(1);
    expect((await runFile(installed, ["--version"], { timeoutMs: 5_000 })).stdout.trim()).toBe(
      "1.4.5",
    );
  });
});
