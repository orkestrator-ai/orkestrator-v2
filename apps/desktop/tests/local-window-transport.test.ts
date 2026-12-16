import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  gatewayEventStreamContractScenarios,
  type EventStreamContractAdapter,
} from "@orkestrator/protocol/gateway-event-stream-contract-fixtures";
import { BackendHttpClient } from "../electron/backend-process";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("direct transport authorization", () => {
  const client = () => new BackendHttpClient("http://127.0.0.1:50123/", "local-token");

  test("covers the command and event routes of this backend only", () => {
    expect(
      client().directTransportAuthorization("http://127.0.0.1:50123/__orkestrator/invoke"),
    ).toBe("Bearer local-token");
    expect(
      client().directTransportAuthorization(
        "http://127.0.0.1:50123/__orkestrator/events?excludeEvents=terminal-output-",
      ),
    ).toBe("Bearer local-token");
    for (const url of [
      "http://127.0.0.1:50123/__orkestrator/gateway-settings",
      "http://127.0.0.1:50123/__orkestrator/browser/loopback/3000/",
      "http://127.0.0.1:50123/",
      "http://127.0.0.1:50124/__orkestrator/invoke",
      "http://localhost:50123/__orkestrator/invoke",
      "not a url",
    ]) {
      expect(client().directTransportAuthorization(url)).toBeNull();
    }
  });

  test("follows a rotated token", async () => {
    const backend = client();
    globalThis.fetch = mock(
      async () => new Response(JSON.stringify({ token: "rotated-token" }), { status: 200 }),
    ) as unknown as typeof fetch;
    await backend.setToken("rotated-token");
    expect(
      backend.directTransportAuthorization("http://127.0.0.1:50123/__orkestrator/invoke"),
    ).toBe("Bearer rotated-token");
  });
});

describe("direct transport blocking", () => {
  const invoke = (port: number) => `http://127.0.0.1:${port}/__orkestrator/invoke`;
  const events = (port: number) => `http://127.0.0.1:${port}/__orkestrator/events?since=4`;

  test("a verified route sends; a suspended one cancels its command and event requests", () => {
    const backend = new BackendHttpClient("http://127.0.0.1:50123/", "local-token");
    expect(backend.directTransportBlocked(invoke(50123))).toBe(false);
    expect(backend.directTransportBlocked(events(50123))).toBe(false);
    backend.suspend();
    expect(backend.directTransportBlocked(invoke(50123))).toBe(true);
    expect(backend.directTransportBlocked(events(50123))).toBe(true);
    // Only the direct transport's own routes, and only this backend's origin.
    expect(
      backend.directTransportBlocked("http://127.0.0.1:50123/__orkestrator/gateway-settings"),
    ).toBe(false);
    expect(backend.directTransportBlocked(invoke(50124))).toBe(false);
    expect(backend.directTransportBlocked("not a url")).toBe(false);
  });

  test("a retarget to a new port cancels requests to the superseded one until it is current again", () => {
    const backend = new BackendHttpClient("http://127.0.0.1:50123/", "local-token");
    backend.suspend();
    backend.retarget("http://127.0.0.1:50999/", "local-token", { preserveCursor: false });
    expect(backend.directTransportBlocked(invoke(50999))).toBe(false);
    expect(backend.directTransportAuthorization(invoke(50999))).toBe("Bearer local-token");
    // A document that has not reloaded yet still holds the old origin.
    expect(backend.directTransportBlocked(invoke(50123))).toBe(true);
    expect(backend.directTransportBlocked(events(50123))).toBe(true);
    expect(backend.directTransportAuthorization(invoke(50123))).toBeNull();

    backend.retarget("http://127.0.0.1:50123/", "local-token", { preserveCursor: false });
    expect(backend.directTransportBlocked(invoke(50123))).toBe(false);
    expect(backend.directTransportBlocked(invoke(50999))).toBe(true);
  });

  test("keeps a bounded list of superseded origins", () => {
    const backend = new BackendHttpClient("http://127.0.0.1:40000/", "local-token");
    for (let port = 40001; port <= 40020; port++) {
      backend.retarget(`http://127.0.0.1:${port}/`, "local-token", { preserveCursor: false });
    }
    expect(backend.directTransportBlocked(invoke(40019))).toBe(true);
    expect(backend.directTransportBlocked(invoke(40012))).toBe(true);
    expect(backend.directTransportBlocked(invoke(40011))).toBe(false);
    expect(backend.directTransportBlocked(invoke(40020))).toBe(false);
  });
});

/** The stream main keeps for itself once no window takes terminal output from it. */
const filteredDesktopAdapter: EventStreamContractAdapter = {
  start(server, observe, onEvent) {
    let attempt = 0;
    const encoder = new TextEncoder();
    globalThis.fetch = Object.assign(
      mock(async (input: RequestInfo | URL) => {
        attempt += 1;
        const url = new URL(String(input));
        expect(url.searchParams.get("excludeEvents")).toBe("terminal-output-");
        const connection = server(attempt, url.searchParams.get("since"));
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of connection.chunks) controller.enqueue(encoder.encode(chunk));
              if (connection.close) controller.close();
            },
          }),
          { status: 200 },
        );
      }),
      { preconnect: originalFetch.preconnect },
    );
    const client = new BackendHttpClient("http://127.0.0.1:34121/", "fixture-token", {
      eventReconnectDelayMs: 5,
      local: true,
    });
    const observed = new Set(observe);
    client.listen((event, payload) => {
      if (observed.has(event)) onEvent(event, payload);
    });
    return { stop: () => client.stopListening() };
  },
};

describe("Electron event stream contract without terminal output", () => {
  for (const scenario of gatewayEventStreamContractScenarios) {
    test(scenario.name, async () => {
      const { actual, expected } = await scenario.run(filteredDesktopAdapter);
      expect(actual).toEqual(expected);
    });
  }
});
