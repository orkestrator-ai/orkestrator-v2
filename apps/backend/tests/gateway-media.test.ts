import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { parseBackendId } from "@orkestrator/protocol/federation";
import { MediaRelays } from "../src/core/nodes/media-relay.js";
import { LoopbackArtifactContentServer } from "../src/core/transcript-artifacts/content-server.js";
import { TranscriptMediaStreams } from "../src/core/transcript-artifacts/media-stream.js";
import { readGatewayMetrics, requestUrl, startGateway } from "./gateway-test-harness.js";

const leafId = parseBackendId("leaf");
const hooks = { isPortalOriginAllowed: () => false, noteControllerContact: () => {} };

test("the command gateway streams a leaf video, preserves ranges and honors revocation", async () => {
  const content = await LoopbackArtifactContentServer.start({ frameAncestors: [] });
  const leaf = await startGateway({ nodeHooks: { ...hooks, mediaServer: () => content } });
  const streams = new TranscriptMediaStreams({
    server: () => content,
    stagingRoot: path.join(leaf.dataDir, "stage"),
    getEnvironment: async (id) => ({ id, environmentType: "local", worktreePath: leaf.dataDir }),
    spawnContainerReader() {
      throw Error("unexpected container");
    },
  });
  try {
    const bytes = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.from("webm"),
      Buffer.alloc(9 * 1024 * 1024, 88),
    ]);
    await writeFile(path.join(leaf.dataDir, "clip.webm"), bytes);
    const stream = await streams.open({ environmentId: "env", path: "clip.webm" });
    const relays = new MediaRelays();
    const alias = relays.mint(leafId, new URL(stream.url).pathname);
    const command = await startGateway({
      nodeHooks: {
        ...hooks,
        mediaRelay: (key) => relays.resolve(key),
        relayTarget: (id) => (id === leafId ? { baseUrl: leaf.info.url, headers: {} } : null),
      },
    });
    const url = command.info.url + "__orkestrator/media-relay/" + alias;
    const head = await fetch(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(bytes.length));
    expect(head.headers.get("content-type")).toBe("video/webm");
    expect(head.headers.get("accept-ranges")).toBe("bytes");
    const start = await fetch(url, { headers: { range: "bytes=0-" } });
    expect(start.status).toBe(206);
    expect(start.headers.get("content-range")).toBe("bytes 0-8388607/" + bytes.length);
    expect((await start.arrayBuffer()).byteLength).toBe(8 * 1024 * 1024);
    const tail = await fetch(url, { headers: { range: "bytes=-7" } });
    expect(tail.status).toBe(206);
    expect(await tail.text()).toBe("XXXXXXX");
    const invalid = await fetch(url, { headers: { range: "bytes=2-1" } });
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toBe("bytes */" + bytes.length);
    // An explicitly empty Range is unsatisfiable on both paths alike.
    const direct = leaf.info.url + "__orkestrator/media/" + new URL(stream.url).pathname.slice(3);
    for (const target of [direct, url]) {
      const empty = await requestUrl(target, { headers: { range: "" } });
      expect(empty.status).toBe(416);
      expect(empty.headers["content-range"]).toBe("bytes */" + bytes.length);
    }
    // Media traffic is counted in its own buckets, never as static assets.
    const leafMetrics = await readGatewayMetrics(leaf.info);
    // Five relayed requests plus the direct one.
    expect(leafMetrics.routes.media?.requests).toBe(6);
    expect(leafMetrics.routes["media-relay"]).toBeUndefined();
    const commandMetrics = await readGatewayMetrics(command.info);
    expect(commandMetrics.routes["media-relay"]?.requests).toBe(5);
    expect(commandMetrics.routes.static).toBeUndefined();
    expect(JSON.stringify(commandMetrics)).not.toContain(alias);
    expect((await fetch(url, { method: "POST" })).status).toBe(405);
    expect((await fetch(url + "?path=bad")).status).toBe(404);
    streams.close(stream.streamId);
    expect((await fetch(url)).status).toBe(404);
  } finally {
    await streams.dispose();
    await content.close();
  }
});

test("relay keys cannot select an arbitrary target, expire and disappear at shutdown", () => {
  const relays = new MediaRelays();
  const path = "/m/" + "x".repeat(43);
  for (const invalid of [
    "/__orkestrator/invoke",
    "https://example.org" + path,
    path + "?a",
    path + "/extra",
  ])
    expect(() => relays.mint(leafId, invalid)).toThrow();
  const key = relays.mint(leafId, path, 100);
  expect(relays.resolve(key, 101)?.nodeId).toBe(leafId);
  expect(relays.resolve(key, 100 + 7200000)).toBeNull();
  relays.clear();
  expect(relays.resolve(key, 102)).toBeNull();
});
