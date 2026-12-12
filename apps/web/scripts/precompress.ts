import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  precompressContentTypeFor,
  precompressVariant,
  shouldPrecompressPath,
} from "@orkestrator/protocol/node/static-precompress";

/*
 * The compression itself lives in `@orkestrator/protocol/node/static-precompress`,
 * which the gateway's on-host generator also uses: an installer does not carry
 * these siblings, the host makes the same bytes on first remote use
 * (`apps/backend/src/gateway-precompressed-cache.ts`).
 */

const distRoot = path.resolve(import.meta.dir, "../dist");

export interface PrecompressResult {
  compressedCount: number;
  processedFileCount: number;
}

export function contentTypeFor(filePath: string): string {
  return precompressContentTypeFor(filePath);
}

export function shouldPrecompress(filePath: string): boolean {
  return shouldPrecompressPath(filePath);
}

export async function* walk(root: string): AsyncGenerator<string> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      yield* walk(entryPath);
      continue;
    }
    if (entry.isFile()) yield entryPath;
  }
}

async function writeCompressedVariant(
  sourcePath: string,
  extension: ".br" | ".gz",
  content: Buffer,
): Promise<void> {
  const targetPath = `${sourcePath}${extension}`;
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, content);
}

async function removeVariant(sourcePath: string, extension: ".br" | ".gz"): Promise<void> {
  await rm(`${sourcePath}${extension}`, { force: true });
}

export async function precompressDirectory(root: string): Promise<PrecompressResult> {
  const rootStat = await stat(root).catch(() => null);
  if (!rootStat?.isDirectory()) {
    // A bare ENOENT here reads as a script bug. The real cause is almost always
    // that the Vite build did not run, so say that instead.
    throw new Error(`[precompress] ${root} is not a directory. Run the renderer build first.`);
  }
  let compressedCount = 0;
  let processedFileCount = 0;
  for await (const filePath of walk(root)) {
    if (!shouldPrecompress(filePath)) continue;
    processedFileCount += 1;
    const source = await readFile(filePath);

    const brotli = await precompressVariant(source, "br");
    if (brotli.byteLength < source.byteLength) {
      await writeCompressedVariant(filePath, ".br", brotli);
      compressedCount += 1;
    } else {
      await removeVariant(filePath, ".br");
    }

    const gzipped = await precompressVariant(source, "gzip");
    if (gzipped.byteLength < source.byteLength) {
      await writeCompressedVariant(filePath, ".gz", gzipped);
      compressedCount += 1;
    } else {
      await removeVariant(filePath, ".gz");
    }
  }

  return { compressedCount, processedFileCount };
}

export async function main(root = distRoot): Promise<PrecompressResult> {
  const result = await precompressDirectory(root);
  console.log(`[precompress] Wrote ${result.compressedCount} compressed asset variants in ${root}`);
  return result;
}

if (import.meta.main) {
  await main(process.env.ORKESTRATOR_RENDERER_OUT_DIR);
}
