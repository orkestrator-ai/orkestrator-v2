import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";

/**
 * The web client's precompressed `.br` and `.gz` siblings, made one way.
 *
 * The renderer build (`apps/web/scripts/precompress.ts`) and the gateway's
 * on-host generator (`apps/backend/src/gateway-precompressed-cache.ts`) both
 * call these, so a sibling generated on a host holds exactly the bytes the
 * build would have shipped for the same file.
 */

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export const PRECOMPRESS_BROTLI_QUALITY = 11;
export const PRECOMPRESS_GZIP_LEVEL = 9;

export type PrecompressEncoding = "br" | "gzip";

/** Brotli first: the gateway prefers it on a quality tie. */
export const PRECOMPRESS_ENCODINGS: readonly PrecompressEncoding[] = ["br", "gzip"];

export function precompressSiblingExtension(encoding: PrecompressEncoding): ".br" | ".gz" {
  return encoding === "br" ? ".br" : ".gz";
}

export function precompressContentTypeFor(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".css":
      return "text/css";
    case ".html":
      return "text/html";
    case ".js":
    case ".mjs":
      return "text/javascript";
    case ".json":
      return "application/json";
    case ".map":
      return "application/json";
    case ".svg":
      return "image/svg+xml";
    case ".txt":
      return "text/plain";
    case ".xml":
      return "application/xml";
    case ".ttf":
      return "font/ttf";
    case ".otf":
      return "font/otf";
    default:
      return "application/octet-stream";
  }
}

// TrueType and OpenType benefit from compression. WOFF and WOFF2 are already compressed.
export function shouldPrecompressPath(filePath: string): boolean {
  const contentType = precompressContentTypeFor(filePath);
  if (contentType === "application/octet-stream") return false;
  if (contentType.startsWith("image/") && contentType !== "image/svg+xml") return false;
  return !filePath.endsWith(".br") && !filePath.endsWith(".gz");
}

/**
 * Compresses one file's bytes for its sibling. zlib runs this on the libuv
 * thread pool, so the caller's event loop stays free while it works.
 */
export function precompressVariant(source: Buffer, encoding: PrecompressEncoding): Promise<Buffer> {
  if (encoding === "br") {
    return brotliCompressAsync(source, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: PRECOMPRESS_BROTLI_QUALITY },
    });
  }
  return gzipAsync(source, { level: PRECOMPRESS_GZIP_LEVEL });
}
