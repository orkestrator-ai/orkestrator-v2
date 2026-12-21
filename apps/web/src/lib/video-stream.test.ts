import { afterEach, expect, mock, test } from "bun:test";
import { parseBackendId } from "@orkestrator/protocol/federation";
import { invoke } from "@/lib/native/backend";
import { videoPlaybackUrl } from "./video-stream";

const leaf = { role: "leaf" as const, nodeId: parseBackendId("leaf") };
const path = "/m/" + "x".repeat(43);
const invokeMock = invoke as unknown as ReturnType<typeof mock>;
afterEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(() => Promise.resolve());
});

test("a leaf capability goes through the command gateway without exposing a node address", async () => {
  const alias = "z".repeat(43);
  invokeMock.mockImplementation(async () => alias);
  expect(await videoPlaybackUrl(leaf, "http://localhost:8888" + path)).toBe(
    window.location.origin + "/__orkestrator/media-relay/" + alias,
  );
  expect(invokeMock.mock.calls.at(-1)?.slice(0, 2)).toEqual([
    "open_node_media_relay",
    { nodeId: "leaf", path },
  ]);
});
test("invalid media paths and malformed relay responses cannot redirect the player", async () => {
  invokeMock.mockImplementation(async () => "//example.com");
  for (const url of [
    "http://localhost:8888/private",
    "http://localhost:8888" + path + "?bad",
    "http://localhost:8888" + path,
  ])
    await expect(videoPlaybackUrl(leaf, url)).rejects.toThrow();
});
