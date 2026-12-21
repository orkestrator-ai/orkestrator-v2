import { afterEach, expect, mock, test } from "bun:test";
import { parseBackendId } from "@orkestrator/protocol/federation";
import { invoke } from "@/lib/native/backend";
import { videoPlaybackUrl } from "./video-stream";

const leaf = { role: "leaf" as const, nodeId: parseBackendId("leaf") };
const command = { role: "command" as const, nodeId: parseBackendId("command") };
const happyDOM = (window as unknown as { happyDOM: { setURL(url: string): void } }).happyDOM;
const originalHref = window.location.href;
const path = "/m/" + "x".repeat(43);
const invokeMock = invoke as unknown as ReturnType<typeof mock>;
afterEach(() => {
  happyDOM.setURL(originalHref);
  window.orkestratorDesktopHost = undefined;
  window.orkestratorGateway = undefined;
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

test("the desktop renderer and a hosted content origin keep the command node's stream URL", async () => {
  happyDOM.setURL("http://100.64.0.5:8080/");
  expect(await videoPlaybackUrl(command, "https://media.example.org" + path)).toBe(
    "https://media.example.org" + path,
  );
  window.orkestratorDesktopHost = {
    api: {} as never,
    baseUrl: "http://127.0.0.1:50123",
    resolveBaseUrl: () => null,
  };
  expect(await videoPlaybackUrl(command, "http://127.0.0.1:9999" + path)).toBe(
    "http://127.0.0.1:9999" + path,
  );
  expect(invokeMock).not.toHaveBeenCalled();
});

test("a browser on the command node's own loopback plays its content origin directly", async () => {
  // An older command backend serves /m/ but has no gateway media route.
  happyDOM.setURL("http://127.0.0.1:34121/");
  expect(await videoPlaybackUrl(command, "http://localhost:9999" + path)).toBe(
    "http://localhost:9999" + path,
  );
});

test("a remote browser reaches the command node's loopback stream through its gateway", async () => {
  happyDOM.setURL("http://100.64.0.5:8080/workspace");
  expect(await videoPlaybackUrl(command, "http://127.0.0.1:9999" + path)).toBe(
    "http://100.64.0.5:8080/__orkestrator/media/" + "x".repeat(43),
  );
  // A loopback page whose gateway lives on another machine cannot reach that
  // machine's loopback either.
  happyDOM.setURL("http://127.0.0.1:5173/");
  window.orkestratorGateway = { enabled: true, baseUrl: "http://100.64.0.9:34121/" };
  expect(await videoPlaybackUrl(command, "http://127.0.0.1:9999" + path)).toBe(
    "http://100.64.0.9:34121/__orkestrator/media/" + "x".repeat(43),
  );
  expect(invokeMock).not.toHaveBeenCalled();
});

test("a leaf stream needs a command gateway to relay through", async () => {
  window.orkestratorDesktopHost = {
    api: {} as never,
    baseUrl: "",
    resolveBaseUrl: () => null,
  };
  await expect(videoPlaybackUrl(leaf, "http://127.0.0.1:9999" + path)).rejects.toThrow(
    "Command node unavailable",
  );
  expect(invokeMock).not.toHaveBeenCalled();
});
