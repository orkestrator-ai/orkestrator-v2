import { afterEach, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import type { BridgeConnection } from "../agent-provider-contract.js";
import { bridgeAcceptEncoding, bridgeEventStreamFetch, bridgeFetch } from "./transport.js";

/**
 * Plan 1013: a host bridge's answers never leave loopback, so the backend asks
 * it for `identity`; a container bridge keeps gzip until the Docker Desktop
 * hop is measured.
 */
const hostConnection = (baseUrl: string): BridgeConnection => ({
  agent: "claude",
  baseUrl,
  authToken: "test-token",
  placement: "host",
  directory: "/tmp/worktree",
});
const containerConnection = (baseUrl: string): BridgeConnection => ({
  agent: "claude",
  containerId: "container-1",
  baseUrl,
  authToken: "test-token",
});

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

/** A loopback bridge stand-in that compresses only when asked, as the bridges do. */
function loopbackBridge(body: string) {
  const seen: (string | null)[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const accept = request.headers.get("accept-encoding");
      seen.push(accept);
      if (accept?.split(",").some((entry) => entry.trim().startsWith("gzip"))) {
        return new Response(gzipSync(body), {
          headers: { "content-type": "application/json", "content-encoding": "gzip" },
        });
      }
      return new Response(body, { headers: { "content-type": "application/json" } });
    },
  });
  servers.push(server);
  return { baseUrl: `http://127.0.0.1:${server.port}`, seen };
}

function recordingFetch() {
  const headers: Headers[] = [];
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    headers.push(new Headers(init?.headers));
    return Response.json({});
  }) as typeof fetch;
  return { headers, fetchImpl };
}

describe("bridge Accept-Encoding", () => {
  test("a host bridge request carries identity and a container bridge request is unchanged", async () => {
    const host = recordingFetch();
    await bridgeFetch(
      hostConnection("http://bridge.test"),
      "/session/s/messages",
      {},
      host.fetchImpl,
    );
    expect(host.headers[0]?.get("Accept-Encoding")).toBe("identity");

    const container = recordingFetch();
    await bridgeFetch(
      containerConnection("http://bridge.test"),
      "/session/s/messages",
      {},
      container.fetchImpl,
    );
    expect(container.headers[0]?.get("Accept-Encoding")).toBe("gzip");

    // A connection whose placement is unknown keeps the container behaviour.
    expect(bridgeAcceptEncoding({})).toBe("gzip");
    expect(bridgeAcceptEncoding({ placement: "container" })).toBe("gzip");
    expect(bridgeAcceptEncoding({ placement: "host" })).toBe("identity");
  });

  test("the observe stream is still opened without an Accept-Encoding", async () => {
    for (const connection of [
      hostConnection("http://bridge.test"),
      containerConnection("http://bridge.test"),
    ]) {
      const recorded = recordingFetch();
      await bridgeEventStreamFetch(
        connection,
        "/session/events?observe=1",
        new AbortController().signal,
        recorded.fetchImpl,
      );
      expect(recorded.headers[0]?.has("Accept-Encoding")).toBe(false);
    }
  });

  test("a host bridge answer arrives uncompressed and a container answer still decodes", async () => {
    const body = JSON.stringify({ messages: ["compressible ".repeat(4_096)] });
    const bridge = loopbackBridge(body);

    const host = await bridgeFetch(hostConnection(bridge.baseUrl), "/session/s/messages");
    expect(host.headers.get("content-encoding")).toBeNull();
    expect(await host.text()).toBe(body);

    const container = await bridgeFetch(containerConnection(bridge.baseUrl), "/session/s/messages");
    expect(container.headers.get("content-encoding")).toBe("gzip");
    expect(await container.text()).toBe(body);

    expect(bridge.seen).toEqual(["identity", "gzip"]);
  });
});

test("a measured read forwards only its open ID and a subsequent read carries none", async () => {
  const { activeRead, OPEN_HEADER } = await import("@orkestrator/protocol/node/open-timing");
  const sample = { openId: crypto.randomUUID() };
  const recorded = recordingFetch();
  const read = () =>
    bridgeFetch(
      hostConnection("http://bridge.test"),
      "/session/s/messages",
      {},
      recorded.fetchImpl,
    );
  await activeRead.run(sample, read);
  await read();
  expect(recorded.headers.map((headers) => headers.get(OPEN_HEADER))).toEqual([
    sample.openId,
    null,
  ]);
  expect(sample).toHaveProperty("bridgeMs");
});

test("a bridge body that fails mid-read keeps its error and still reports the body phase", async () => {
  const { activeRead } = await import("@orkestrator/protocol/node/open-timing");
  const { boundedJson } = await import("./transport.js");
  const sample: { openId?: string; bridgeBodyMs?: number } = { openId: crypto.randomUUID() };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await Bun.sleep(30);
      controller.enqueue(new Uint8Array(64));
    },
  });
  const failure = await activeRead
    .run(sample, () => boundedJson(new Response(stream), "Bridge transcript", { remaining: 100 }))
    .catch((error: unknown) => error);
  expect(String(failure)).toContain("Bridge transcript is oversized");
  expect(sample.bridgeBodyMs).toBeGreaterThanOrEqual(25);
});
