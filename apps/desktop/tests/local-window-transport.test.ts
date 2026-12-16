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
