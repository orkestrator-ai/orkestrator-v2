import { describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

import { precompressVariant } from "@orkestrator/protocol/node/static-precompress";

import type { OrkestratorGateway } from "../src/gateway.js";
import type { GatewayContext } from "../src/gateway-context.js";
import {
  PRECOMPRESS_CACHE_DIRECTORY,
  PrecompressedSiblingCache,
} from "../src/gateway-precompressed-cache.js";
import {
  createRendererRoot,
  createTempDir,
  decodeResponseBody,
  requestUrl,
  startGateway,
  writeCompressedSibling,
  writeRendererAsset,
} from "./gateway-test-harness.js";

const ASSET = "assets/app-12345678.js";
const SOURCE = "console.log('precompressed on the host');\n".repeat(512);

function siblingCache(gateway: OrkestratorGateway): PrecompressedSiblingCache {
  const context = (gateway as unknown as { context: GatewayContext }).context;
  if (!context.precompressedSiblings) throw new Error("sibling generation is off");
  return context.precompressedSiblings;
}

async function listTree(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
}

async function rendererWithAsset() {
  const dataDir = await createTempDir("ork-precompress-cache-");
  const rendererRoot = await createRendererRoot(dataDir);
  const assetPath = await writeRendererAsset(rendererRoot, ASSET, SOURCE);
  return { dataDir, rendererRoot, assetPath };
}

describe("web client siblings generated on the host", () => {
  test("a first start serves a correct compressed asset before and after generation", async () => {
    const { dataDir, rendererRoot } = await rendererWithAsset();
    const rendererBefore = await listTree(rendererRoot);
    const { gateway, info } = await startGateway({
      dataDir,
      rendererRoot,
      compression: "body",
      precompressedSiblings: true,
    });
    const get = (acceptEncoding?: string) =>
      requestUrl(`${info.url}${ASSET}`, {
        headers: {
          authorization: `Bearer ${info.token}`,
          ...(acceptEncoding ? { "accept-encoding": acceptEncoding } : {}),
        },
      });

    // Before: no sibling anywhere, so the asset is compressed on the fly.
    const before = await get("br, gzip");
    expect(before.status).toBe(200);
    expect(before.headers["content-encoding"]).toBe("br");
    expect(decodeResponseBody(before)).toBe(SOURCE);

    const cache = siblingCache(gateway);
    await cache.settled();
    expect(cache.state).toBe("ready");

    // After: the generated sibling, byte for byte what the build would ship.
    const expectedBrotli = await precompressVariant(Buffer.from(SOURCE), "br");
    const after = await get("br, gzip");
    expect(after.status).toBe(200);
    expect(after.headers["content-encoding"]).toBe("br");
    expect(Buffer.compare(after.rawBody, expectedBrotli)).toBe(0);
    expect(decodeResponseBody(after)).toBe(SOURCE);
    expect(after.headers.etag).not.toBe(before.headers.etag);

    const gzip = await get("gzip");
    expect(gzip.headers["content-encoding"]).toBe("gzip");
    expect(
      Buffer.compare(gzip.rawBody, await precompressVariant(Buffer.from(SOURCE), "gzip")),
    ).toBe(0);

    // A client that asks for nothing coded gets the identity bytes.
    const identity = await get();
    expect(identity.headers["content-encoding"]).toBeUndefined();
    expect(identity.rawBody.toString("utf8")).toBe(SOURCE);

    // The read-only resources were not written to; the set is in the data dir.
    expect(await listTree(rendererRoot)).toEqual(rendererBefore);
    const generated = await listTree(path.join(dataDir, PRECOMPRESS_CACHE_DIRECTORY));
    expect(generated.map((file) => file.split(path.sep).slice(1).join("/"))).toEqual([
      `${ASSET}.br`,
      `${ASSET}.gz`,
      // As the build does, a sibling that is not smaller is not written: the
      // 21-byte index gzips larger.
      "index.html.br",
    ]);
  });

  test("serves updated renderer bytes when a generated sibling becomes stale", async () => {
    const { dataDir, rendererRoot, assetPath } = await rendererWithAsset();
    const { gateway, info } = await startGateway({
      dataDir,
      rendererRoot,
      compression: "body",
      precompressedSiblings: true,
    });
    const get = () =>
      requestUrl(`${info.url}${ASSET}`, {
        headers: { authorization: `Bearer ${info.token}`, "accept-encoding": "br" },
      });

    await get();
    const cache = siblingCache(gateway);
    await cache.settled();
    const sibling = cache.siblingPath(assetPath, await Bun.file(assetPath).stat(), "br");
    if (!sibling) throw new Error("Expected a generated sibling");
    expect((await get()).rawBody).toEqual(await readFile(sibling));

    const updated = SOURCE + "// new content\n";
    await writeFile(assetPath, updated);

    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers["content-encoding"]).toBe("br");
    expect(decodeResponseBody(response)).toBe(updated);
    expect(
      Buffer.compare(await readFile(sibling), await precompressVariant(Buffer.from(SOURCE), "br")),
    ).toBe(0);
  });

  test("a new cache instance reuses a complete set without writing files", async () => {
    const { dataDir, rendererRoot, assetPath } = await rendererWithAsset();
    const first = new PrecompressedSiblingCache({ dataDir, rendererRoot });
    first.ensureStarted();
    await first.settled();
    const source = await Bun.file(assetPath).stat();
    const sibling = first.siblingPath(assetPath, source, "br");
    if (!sibling) throw new Error("Expected a generated sibling");
    await first.stop();

    const written: string[] = [];
    const restarted = new PrecompressedSiblingCache({
      dataDir,
      rendererRoot,
      onFileWritten: (file) => {
        written.push(file);
      },
    });
    restarted.ensureStarted();
    await restarted.settled();

    expect(restarted.state).toBe("ready");
    expect(restarted.siblingPath(assetPath, source, "br")).toBe(sibling);
    expect(
      Buffer.compare(await readFile(sibling), await precompressVariant(Buffer.from(SOURCE), "br")),
    ).toBe(0);
    expect(written).toEqual([]);
  });

  test("an interrupted generation leaves no partial sibling that can be served", async () => {
    const { dataDir, rendererRoot } = await rendererWithAsset();
    await writeRendererAsset(rendererRoot, "assets/second-12345678.js", SOURCE);
    let stopping: Promise<void> | null = null;
    const cache = new PrecompressedSiblingCache({
      dataDir,
      rendererRoot,
      onFileWritten: () => {
        // Stops after the first file, the way a gateway stop or a quit would.
        stopping ??= cache.stop();
      },
    });
    cache.ensureStarted();
    await cache.settled();
    await stopping;
    expect(cache.state).toBe("idle");
    const source = path.join(rendererRoot, ASSET);
    const sourceStat = await Bun.file(source).stat();
    expect(cache.siblingPath(source, sourceStat, "br")).toBeNull();
    // Nothing is left under the cache: the staging directory went with the run.
    expect(await listTree(path.join(dataDir, PRECOMPRESS_CACHE_DIRECTORY))).toEqual([]);

    // A process killed part-way leaves its staging directory behind, with
    // bytes that are not the asset's. It is never served, and the next run
    // removes it.
    const leftover = path.join(dataDir, PRECOMPRESS_CACHE_DIRECTORY, ".partial-dead-0", "assets");
    await mkdir(leftover, { recursive: true });
    await writeFile(path.join(leftover, "app-12345678.js.br"), "not brotli");
    const { gateway, info } = await startGateway({
      dataDir,
      rendererRoot,
      compression: "body",
      precompressedSiblings: true,
    });
    const first = await requestUrl(`${info.url}${ASSET}`, {
      headers: { authorization: `Bearer ${info.token}`, "accept-encoding": "br" },
    });
    expect(decodeResponseBody(first)).toBe(SOURCE);
    await siblingCache(gateway).settled();
    const entries = await readdir(path.join(dataDir, PRECOMPRESS_CACHE_DIRECTORY));
    expect(entries).toHaveLength(1);
    expect(entries[0]?.startsWith(".partial-")).toBe(false);
  });

  test("a changed client build gets a new set and the old one is removed", async () => {
    const { dataDir, rendererRoot, assetPath } = await rendererWithAsset();
    const first = new PrecompressedSiblingCache({ dataDir, rendererRoot });
    first.ensureStarted();
    await first.settled();
    const cacheRoot = path.join(dataDir, PRECOMPRESS_CACHE_DIRECTORY);
    const [firstSet] = await readdir(cacheRoot);

    await writeFile(assetPath, `${SOURCE}// next build\n`);
    const later = new Date(Date.now() + 5_000);
    await utimes(assetPath, later, later);
    const assetStat = await Bun.file(assetPath).stat();
    // The old set no longer describes this file, so it is not served from.
    expect(first.siblingPath(assetPath, assetStat, "br")).toBeNull();

    const second = new PrecompressedSiblingCache({ dataDir, rendererRoot });
    second.ensureStarted();
    await second.settled();
    const sets = await readdir(cacheRoot);
    expect(sets).toHaveLength(1);
    expect(sets[0]).not.toBe(firstSet);
    const sibling = second.siblingPath(assetPath, assetStat, "br");
    expect(sibling).not.toBeNull();
    expect(
      Buffer.compare(
        await readFile(sibling as string),
        await precompressVariant(await readFile(assetPath), "br"),
      ),
    ).toBe(0);
  });

  test("a renderer root that ships its siblings is left alone", async () => {
    const { dataDir, rendererRoot, assetPath } = await rendererWithAsset();
    await writeCompressedSibling(assetPath, "br", SOURCE);
    const cache = new PrecompressedSiblingCache({ dataDir, rendererRoot });
    cache.ensureStarted();
    await cache.settled();
    expect(cache.state).toBe("not-needed");
    expect(await listTree(path.join(dataDir, PRECOMPRESS_CACHE_DIRECTORY))).toEqual([]);
  });

  test("a client over a bound is not generated, and keeps compressing on the fly", async () => {
    const { dataDir, rendererRoot } = await rendererWithAsset();
    for (const limits of [{ sources: 1 }, { totalBytes: 1024 }, { scanEntries: 2 }]) {
      const cache = new PrecompressedSiblingCache({ dataDir, rendererRoot, limits });
      cache.ensureStarted();
      await cache.settled();
      expect(cache.state, JSON.stringify(limits)).toBe("unavailable");
    }
    expect(await listTree(path.join(dataDir, PRECOMPRESS_CACHE_DIRECTORY))).toEqual([]);

    // One file over the per-file bound just gets no sibling.
    const cache = new PrecompressedSiblingCache({
      dataDir,
      rendererRoot,
      limits: { fileBytes: 1024 },
    });
    cache.ensureStarted();
    await cache.settled();
    expect(cache.state).toBe("ready");
    const asset = path.join(rendererRoot, ASSET);
    expect(cache.siblingPath(asset, await Bun.file(asset).stat(), "br")).not.toBeNull();
    expect(
      (await listTree(path.join(dataDir, PRECOMPRESS_CACHE_DIRECTORY))).some((file) =>
        file.endsWith(`${ASSET}.br`),
      ),
    ).toBe(false);
  });

  test("a test gateway without the option compresses on the fly and writes nothing", async () => {
    const { dataDir, rendererRoot } = await rendererWithAsset();
    const { gateway, info } = await startGateway({ dataDir, rendererRoot, compression: "body" });
    const response = await requestUrl(`${info.url}${ASSET}`, {
      headers: { authorization: `Bearer ${info.token}`, "accept-encoding": "br" },
    });
    expect(decodeResponseBody(response)).toBe(SOURCE);
    expect((gateway as unknown as { context: GatewayContext }).context.precompressedSiblings).toBe(
      null,
    );
    expect(await listTree(path.join(dataDir, PRECOMPRESS_CACHE_DIRECTORY))).toEqual([]);
  });
});
