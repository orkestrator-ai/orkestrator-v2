/**
 * TrueType and OpenType fonts are uncompressed formats, so the gateway serves
 * their precompressed siblings like any text asset; WOFF2 is compressed
 * already and stays identity (network-bytes 1004).
 */
import { describe, expect, test } from "bun:test";

import { isCompressibleContentType, mimeType } from "../src/gateway-support-core.js";
import {
  createRendererRoot,
  createTempDir,
  decodeResponseBody,
  requestUrl,
  startGateway,
  writeCompressedSibling,
  writeRendererAsset,
} from "./gateway-test-harness.js";

/** Stands in for font bytes: repetitive enough for the sibling to be smaller. */
const FONT_SOURCE = "glyf-table ".repeat(512);

async function servedFont(relativePath: string) {
  const dataDir = await createTempDir("ork-static-fonts-");
  const rendererRoot = await createRendererRoot(dataDir);
  const fontPath = await writeRendererAsset(rendererRoot, relativePath, FONT_SOURCE);
  await writeCompressedSibling(fontPath, "br", FONT_SOURCE);
  await writeCompressedSibling(fontPath, "gzip", FONT_SOURCE);
  const { info } = await startGateway({ dataDir, rendererRoot, compression: "body" });
  return (headers: Record<string, string>) =>
    requestUrl(`${info.url}${relativePath}`, {
      headers: { authorization: `Bearer ${info.token}`, ...headers },
    });
}

describe("static fonts", () => {
  test("TrueType and OpenType are compressible types", () => {
    expect(mimeType("codicon.ttf")).toBe("font/ttf");
    expect(mimeType("display.otf")).toBe("font/otf");
    expect(isCompressibleContentType("font/ttf")).toBe(true);
    expect(isCompressibleContentType("font/otf")).toBe(true);
    expect(isCompressibleContentType("font/woff")).toBe(false);
    expect(isCompressibleContentType("font/woff2")).toBe(false);
  });

  test("a .ttf request that accepts br gets the precompressed sibling", async () => {
    const get = await servedFont("assets/codicon-37A3DWZT.ttf");
    const response = await get({ "accept-encoding": "br, gzip" });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("font/ttf");
    expect(response.headers["content-encoding"]).toBe("br");
    expect(response.headers.vary).toBe("Accept-Encoding");
    expect(response.rawBody.byteLength).toBeLessThan(Buffer.byteLength(FONT_SOURCE));
    expect(decodeResponseBody(response)).toBe(FONT_SOURCE);
  });

  test("a .ttf request that does not accept a coding gets identity", async () => {
    const get = await servedFont("assets/codicon-37A3DWZT.ttf");
    const response = await get({ "accept-encoding": "identity" });
    expect(response.status).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.body).toBe(FONT_SOURCE);
  });

  test("a .woff2 request is still answered as identity, even beside a sibling", async () => {
    const get = await servedFont("assets/fonts/FiraCode-Regular.woff2");
    const response = await get({ "accept-encoding": "br, gzip" });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("font/woff2");
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.body).toBe(FONT_SOURCE);
  });
});
