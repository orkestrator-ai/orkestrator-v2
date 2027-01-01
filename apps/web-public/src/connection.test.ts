import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import { connectionDisplayName } from "@orkestrator/protocol/connections";
import {
  checkBackendConnection,
  forgetBrowserConnection,
  forgetConnection,
  insecureBackendWarning,
  listBrowserConnections,
  loadSavedConnection,
  normalizeBackendAddress,
  probeBrowserConnection,
  saveConnection,
  saveConnectionProfile,
  selectBrowserConnection,
  updateSavedToken,
  updateBrowserConnectionToken,
} from "./connection";

const originalFetch = globalThis.fetch;
const token = "gateway-token-123456";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
});

describe("public backend address", () => {
  test("defaults hostnames to HTTPS and removes the root slash", () => {
    expect(normalizeBackendAddress("workstation.tailnet.ts.net")).toBe(
      "https://workstation.tailnet.ts.net",
    );
    expect(normalizeBackendAddress(" http://127.0.0.1:34121/ ")).toBe("http://127.0.0.1:34121");
  });

  test("expands a bare machine name with a saved tailnet suffix", () => {
    // Hyphenated, as the tailnet names Tailscale gives out are.
    saveConnection({ address: "https://laptop.second-tailnet.ts.net", token });
    expect(normalizeBackendAddress("workstation")).toBe(
      "https://workstation.second-tailnet.ts.net",
    );
  });

  test("requires one full tailnet address before accepting a bare machine name", () => {
    expect(() => normalizeBackendAddress("workstation")).toThrow(
      "Enter the full Tailscale HTTPS address once",
    );
  });

  test("rejects empty, malformed, credentialed, non-HTTP, and non-origin addresses", () => {
    expect(() => normalizeBackendAddress(" ")).toThrow("Enter the backend address");
    expect(() => normalizeBackendAddress("://")).toThrow("valid backend URL");
    expect(() => normalizeBackendAddress("https://token@example.com")).toThrow("token field");
    expect(() => normalizeBackendAddress("https://example.com/gateway")).toThrow("origin only");
    expect(() => normalizeBackendAddress("https://example.com/?query=1")).toThrow("origin only");
    expect(() => normalizeBackendAddress("https://example.com/#fragment")).toThrow("origin only");
    expect(() => normalizeBackendAddress("file:///tmp/backend")).toThrow("HTTP or HTTPS");
  });

  test("warns only when an HTTPS page targets a valid HTTP backend", () => {
    expect(insecureBackendWarning("http://127.0.0.1:34121", "https:")).toContain("will block");
    expect(insecureBackendWarning("https://workstation.example", "https:")).toBeNull();
    expect(insecureBackendWarning("not a URL", "https:")).toBeNull();
    expect(insecureBackendWarning("http://127.0.0.1:34121", "http:")).toBeNull();
  });
});

describe("saved public connection", () => {
  test("stores recent connection metadata locally and the token only for the tab", () => {
    saveConnection({ address: "https://one.example", token });

    expect(loadSavedConnection()).toEqual({
      address: "https://one.example",
      token,
    });
    expect(JSON.stringify(localStorage)).not.toContain(token);
    expect(listBrowserConnections().connections[0]).toMatchObject({
      address: "https://one.example",
      active: true,
      requiresToken: false,
    });
  });

  test("keeps the recent server but requires its token in a new browser session", () => {
    saveConnection({ address: "https://one.example", token });
    sessionStorage.clear();
    expect(loadSavedConnection()).toEqual({
      address: "https://one.example",
      token: "",
    });
    expect(listBrowserConnections().connections[0]?.requiresToken).toBe(true);
  });

  test("removes a legacy persistent token", () => {
    localStorage.setItem("orkestrator.public.backend-address", "https://one.example");
    localStorage.setItem(
      "orkestrator.public.remembered-gateway-token",
      "persistent-token-must-not-survive",
    );

    expect(loadSavedConnection()).toEqual({ address: "https://one.example", token: "" });
    expect(localStorage.getItem("orkestrator.public.remembered-gateway-token")).toBeNull();
  });

  test("rotates the tab token and forgets the connection", () => {
    saveConnection({ address: "https://one.example", token });
    updateSavedToken("replacement-token-123456");
    expect(loadSavedConnection().token).toBe("replacement-token-123456");
    forgetConnection();
    expect(loadSavedConnection()).toEqual({ address: "", token: "" });
    expect(listBrowserConnections().connections).toEqual([]);
  });

  test("a nickname saved by an earlier version is dropped for the hostname", () => {
    saveConnection({ address: "https://one.example", token });
    const key = Object.keys(localStorage).find((entry) =>
      localStorage.getItem(entry)?.includes('"name":"one.example"'),
    )!;
    const stored = JSON.parse(localStorage.getItem(key)!) as object[];
    localStorage.setItem(
      key,
      JSON.stringify(stored.map((entry) => ({ ...entry, nickname: "Home lab" }))),
    );
    const [connection] = listBrowserConnections().connections;
    expect(connection?.name).toBe("one.example");
    expect(connection).not.toHaveProperty("nickname");
  });

  test("keeps each server's published profile across a reconnect and a switch", () => {
    const profile = { revision: 2, displayName: "Studio", colorToken: "teal", updatedAt: "" };
    saveConnection({ address: "https://one.example", token });
    expect(saveConnectionProfile("https://one.example", profile)).toBe(true);
    expect(saveConnectionProfile("https://one.example", profile)).toBe(false);
    expect(saveConnectionProfile("https://unsaved.example", profile)).toBe(false);

    saveConnection({ address: "https://two.example", token });
    saveConnection({ address: "https://one.example", token });
    saveConnection({ address: "https://two.example", token });
    const [two, one] = listBrowserConnections().connections;
    expect(two).not.toHaveProperty("profile");
    expect(one?.profile).toEqual({
      displayName: "Studio",
      colorToken: "teal",
      revision: 2,
      cached: true,
    });
  });

  test("drops malformed profiles and unknown fields from saved records", () => {
    const addresses = ["https://empty.example", "https://numeric.example", "https://list.example"];
    const profiles = [{}, { revision: 1, displayName: 7, colorToken: "teal" }, []];
    localStorage.setItem(
      "orkestrator.public.connections",
      JSON.stringify(
        addresses.map((address, index) => ({
          id: `remote:${address}`,
          name: new URL(address).hostname,
          address,
          lastConnectedAt: "now",
          profile: profiles[index],
          routes: "not-a-list",
        })),
      ),
    );

    const { connections } = listBrowserConnections();
    expect(connections.map(connectionDisplayName)).toEqual([
      "empty.example",
      "numeric.example",
      "list.example",
    ]);
    for (const connection of connections) {
      expect(connection).not.toHaveProperty("profile");
      expect(connection).not.toHaveProperty("routes");
    }
  });

  test("verifies and replaces the token for a saved server without selecting it", async () => {
    saveConnection({ address: "https://one.example", token: "gateway-token-one-123456" });
    saveConnection({ address: "https://two.example", token: "gateway-token-two-123456" });
    const one = listBrowserConnections().connections.find(
      (connection) => connection.address === "https://one.example",
    );
    globalThis.fetch = mock(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    ) as unknown as typeof fetch;

    await updateBrowserConnectionToken(one?.id ?? "missing", "replacement-token-123456");
    selectBrowserConnection(one?.id ?? "missing");

    expect(loadSavedConnection()).toEqual({
      address: "https://one.example",
      token: "replacement-token-123456",
    });
  });

  test("switches between recent servers using their tab-scoped tokens", () => {
    saveConnection({ address: "https://one.example", token: "gateway-token-one-123456" });
    saveConnection({ address: "https://two.example", token: "gateway-token-two-123456" });
    const one = listBrowserConnections().connections.find(
      (connection) => connection.address === "https://one.example",
    );
    const oneId = one?.id ?? "";
    expect(oneId).not.toBe("");

    selectBrowserConnection(oneId);

    expect(loadSavedConnection()).toEqual({
      address: "https://one.example",
      token: "gateway-token-one-123456",
    });
    expect(listBrowserConnections().activeConnectionId).toBe(oneId);
  });

  test("forgets active and inactive recent servers with their tokens", () => {
    saveConnection({ address: "https://one.example", token: "gateway-token-one-123456" });
    saveConnection({ address: "https://two.example", token: "gateway-token-two-123456" });
    const connections = listBrowserConnections().connections;
    const oneId =
      connections.find((connection) => connection.address === "https://one.example")?.id ?? "";
    const twoId =
      connections.find((connection) => connection.address === "https://two.example")?.id ?? "";

    expect(forgetBrowserConnection(oneId).connections.map((connection) => connection.id)).toEqual([
      twoId,
    ]);
    expect(loadSavedConnection().address).toBe("https://two.example");
    expect(forgetBrowserConnection(twoId)).toMatchObject({
      activeConnectionId: "",
      connections: [],
    });
    expect(loadSavedConnection()).toEqual({ address: "", token: "" });
  });

  test("rejects missing selections and selections whose tab token expired", () => {
    saveConnection({ address: "https://one.example", token });
    const id = listBrowserConnections().activeConnectionId;
    expect(() => selectBrowserConnection("missing")).toThrow("no longer exists");
    sessionStorage.clear();
    expect(() => selectBrowserConnection(id)).toThrow("Enter the gateway token");
  });

  test("filters malformed storage records and non-string tokens", () => {
    localStorage.setItem(
      "orkestrator.public.connections",
      JSON.stringify([
        null,
        { id: "wrong-id", name: "Wrong", address: "https://wrong.example", lastConnectedAt: "now" },
        {
          id: "remote:javascript:alert(1)",
          name: "Unsafe",
          address: "javascript:alert(1)",
          lastConnectedAt: "now",
        },
        {
          id: "remote:https://valid.example",
          name: "Valid",
          address: "https://valid.example",
          lastConnectedAt: "now",
        },
      ]),
    );
    localStorage.setItem("orkestrator.public.backend-address", "https://valid.example");
    sessionStorage.setItem(
      "orkestrator.public.gateway-tokens",
      JSON.stringify({
        "remote:https://valid.example": { nested: "not-a-token" },
      }),
    );

    expect(listBrowserConnections().connections).toHaveLength(1);
    expect(listBrowserConnections().connections[0]).toMatchObject({
      name: "Valid",
      requiresToken: true,
    });
    expect(loadSavedConnection().token).toBe("");
  });

  test("deduplicates, orders, and bounds recent server history", () => {
    for (let index = 0; index < 25; index += 1) {
      saveConnection({ address: `https://server-${index}.example`, token });
    }
    saveConnection({ address: "https://server-10.example", token });
    const recent = listBrowserConnections().connections;
    expect(recent).toHaveLength(20);
    expect(recent[0]?.address).toBe("https://server-10.example");
    expect(
      recent.filter((connection) => connection.address === "https://server-10.example"),
    ).toHaveLength(1);
  });

  test("does not create an orphan token entry without an active address", () => {
    updateSavedToken(token);
    expect(sessionStorage.getItem("orkestrator.public.gateway-tokens")).toBeNull();
  });

  test("probes a remembered server with its tab-scoped token", async () => {
    saveConnection({ address: "https://ready.example", token });
    const id = listBrowserConnections().activeConnectionId;
    globalThis.fetch = mock(async (_input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;

    await expect(probeBrowserConnection(id)).resolves.toBe(true);
    sessionStorage.clear();
    await expect(probeBrowserConnection(id)).resolves.toBe(false);
    await expect(probeBrowserConnection("missing")).resolves.toBe(false);
  });

  test("maps rejected and unauthorized browser probes to unavailable", async () => {
    saveConnection({ address: "https://ready.example", token });
    const id = listBrowserConnections().activeConnectionId;
    globalThis.fetch = mock()
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(new Response("{}", { status: 401 })) as unknown as typeof fetch;

    await expect(probeBrowserConnection(id)).resolves.toBe(false);
    await expect(probeBrowserConnection(id)).resolves.toBe(false);
  });

  test("aborts browser probes at the three-second probe budget", async () => {
    jest.useFakeTimers();
    saveConnection({ address: "https://slow.example", token });
    const id = listBrowserConnections().activeConnectionId;
    let signal: AbortSignal | undefined;
    globalThis.fetch = mock(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
        }),
    ) as unknown as typeof fetch;

    const pending = probeBrowserConnection(id);
    await Promise.resolve();
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(2_999);
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    await expect(pending).resolves.toBe(false);
    expect(signal?.aborted).toBe(true);
  });
});

describe("public backend connection check", () => {
  test("normalizes credentials and accepts a healthy backend", async () => {
    globalThis.fetch = mock(async (input, init) => {
      expect(input).toBe("https://workstation.example/__orkestrator/status");
      expect(init?.credentials).toBe("omit");
      expect(init?.mode).toBe("cors");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    await expect(checkBackendConnection(" workstation.example ", ` ${token} `)).resolves.toBe(
      "https://workstation.example",
    );
  });

  test("reports authentication, origin, backend, and malformed success responses", async () => {
    globalThis.fetch = mock()
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Origin not allowed" }), { status: 403 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "policy denied" }), { status: 403 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "backend unavailable" }), { status: 503 }),
      )
      .mockResolvedValueOnce(new Response("not json", { status: 200 })) as unknown as typeof fetch;

    await expect(checkBackendConnection("https://one.example", token)).rejects.toThrow(
      "token was rejected",
    );
    await expect(checkBackendConnection("https://one.example", token)).rejects.toThrow(
      "allowed origins",
    );
    await expect(checkBackendConnection("https://one.example", token)).rejects.toThrow(
      "policy denied",
    );
    await expect(checkBackendConnection("https://one.example", token)).rejects.toThrow(
      "backend unavailable",
    );
    await expect(checkBackendConnection("https://one.example", token)).rejects.toThrow("HTTP 200");
  });

  test("validates the token and timeout before sending a request", async () => {
    const request = mock(async () => new Response("{}"));
    globalThis.fetch = request as unknown as typeof fetch;

    await expect(checkBackendConnection("https://one.example", "short")).rejects.toThrow(
      "at least 16",
    );
    await expect(
      checkBackendConnection("https://one.example", token, { timeoutMs: 0 }),
    ).rejects.toThrow("positive number");
    await expect(
      checkBackendConnection("https://one.example", token, { timeoutMs: Number.NaN }),
    ).rejects.toThrow("positive number");
    expect(request).not.toHaveBeenCalled();
  });

  test("distinguishes network errors, timeout, and caller cancellation", async () => {
    globalThis.fetch = mock(async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch;
    await expect(checkBackendConnection("https://one.example", token)).rejects.toThrow(
      "Could not reach",
    );

    globalThis.fetch = mock(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    ) as unknown as typeof fetch;
    await expect(
      checkBackendConnection("https://one.example", token, { timeoutMs: 1 }),
    ).rejects.toThrow("0.001 seconds");

    const controller = new AbortController();
    const pending = checkBackendConnection("https://one.example", token, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toThrow("canceled");
  });

  test("keeps the timeout active while reading the status response body", async () => {
    globalThis.fetch = mock(
      async (_input, init) =>
        ({
          status: 200,
          ok: true,
          json: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
                once: true,
              });
            }),
        }) as Response,
    ) as unknown as typeof fetch;

    await expect(
      checkBackendConnection("https://one.example", token, { timeoutMs: 1 }),
    ).rejects.toThrow("0.001 seconds");
  });
});
