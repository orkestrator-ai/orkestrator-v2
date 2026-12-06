import { createWindowRequestAuthorization } from "../electron/window-request-authorization";
import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import type { StoredDesktopConnections } from "@orkestrator/protocol/connections";
import type { BackendHttpClient } from "../electron/backend-process";
import {
  ConnectionManager,
  WORKSPACE_CONNECTION_PREFIX,
  type SecureStorage,
} from "../electron/connection-manager";
import { PreviewWebSocketHandshakeError } from "@orkestrator/protocol/node/preview-websocket";

const originalFetch = globalThis.fetch;
const token = "gateway-token-123456";

function encrypted(value: string): string {
  return Buffer.from(`protected:${value}`).toString("base64");
}

afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
});

function secureStorage(available = true, shouldReEncrypt = false): SecureStorage {
  return {
    isAsyncEncryptionAvailable: mock(async () => available),
    encryptStringAsync: mock(async (value: string) => Buffer.from(`protected:${value}`)),
    decryptStringAsync: mock(async (value: Buffer) => ({
      result: value.toString().replace(/^protected:/, ""),
      shouldReEncrypt,
    })),
    getSelectedStorageBackend: () => "gnome_libsecret",
  };
}

function localBackendHarness(initial?: StoredDesktopConnections) {
  let stored = initial ?? { activeConnectionId: "local", connections: [] };
  let nextSaveError: Error | null = null;
  const invoke = mock(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "get_desktop_connections") return stored;
    if (command === "save_desktop_connections") {
      if (nextSaveError) {
        const error = nextSaveError;
        nextSaveError = null;
        throw error;
      }
      stored = args.desktopConnections as StoredDesktopConnections;
      return undefined;
    }
    return { local: true, command };
  });
  return {
    backend: {
      // Bun's Mock type drops invoke's generic result; each command's payload is what callers expect.
      invoke: invoke as typeof invoke & BackendHttpClient["invoke"],
      probe: mock(async () => true),
      getWebClientStatus: mock(async () => ({
        enabled: true,
        running: true,
        url: null,
        error: null,
      })),
      setWebClientEnabled: mock(async () => ({
        enabled: true,
        running: true,
        url: null,
        error: null,
      })),
      resetWebClientServe: mock(async () => ({
        enabled: true,
        running: true,
        url: null,
        error: null,
      })),
      getTokenSettings: mock(async () => ({
        token,
        editable: true as const,
        source: "file" as const,
      })),
      setToken: mock(async (nextToken: string) => ({
        token: nextToken,
        editable: true as const,
        source: "file" as const,
      })),
    },
    getStored: () => stored,
    failNextSave: (error = new Error("config disk full")) => {
      nextSaveError = error;
    },
  };
}

function isHelloRequest(input: unknown): boolean {
  return new URL(String(input)).pathname === "/__orkestrator/hello";
}

/** A client endpoint's hello, one installation per host name. */
function helloResponse(input: unknown): Response {
  const host = new URL(String(input)).hostname;
  return Response.json({
    schemaVersion: 1,
    installationId: `bk_${host}`,
    generation: "generation-A",
    appVersion: "2.40.0",
    clientApi: { minVersion: 1, maxVersion: 1 },
    capabilities: {},
    endpointRole: "client",
    profile: {
      revision: 1,
      displayName: host,
      colorToken: "blue",
      updatedAt: "2026-10-25T00:00:00Z",
    },
  });
}

function installHealthyRemoteFetch(): void {
  globalThis.fetch = mock(async (input, init) => {
    if (isHelloRequest(input)) return helloResponse(input);
    if (new URL(String(input)).pathname === "/__orkestrator/events") {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }
    return new Response(JSON.stringify({ ok: true }));
  }) as unknown as typeof fetch;
}

describe("Electron connection manager", () => {
  test("a replacement workspace client is seeded with its existing terminal demand", async () => {
    globalThis.fetch = mock(
      async () => new Response(new ReadableStream()),
    ) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: localBackendHarness().backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
      workspaceTerminalWebSocket: {
        connect: async () => {
          throw new PreviewWebSocketHandshakeError(426, "Upgrade refused");
        },
      },
    });
    const scope = "window-leaf";
    const workspaceId = "terminal-demand";
    const connectionId = `${WORKSPACE_CONNECTION_PREFIX}${workspaceId}`;
    const input = { workspaceId, baseUrl: "https://leaf.example", token };
    try {
      await manager.bind(scope, "local");
      manager.retargetScopeToWorkspace(scope, input);
      manager.setTerminalOutputSessions(connectionId, ["shown"]);
      const first = manager.backendForConnection(connectionId) as BackendHttpClient;
      expect(first.terminalOutputStats()?.sessions).toBe(1);
      manager.release(scope);
      await manager.bind(scope, "local");
      manager.retargetScopeToWorkspace(scope, input);
      const replacement = manager.backendForConnection(connectionId) as BackendHttpClient;
      expect(replacement).not.toBe(first);
      expect(replacement.terminalOutputStats()?.sessions).toBe(1);
      await manager.terminalOutputReady(connectionId, "shown");
      expect(replacement.terminalOutputStats()).toMatchObject({ onStream: 1, streamOpen: true });
    } finally {
      manager.release(scope);
    }
  });

  test("probes local and saved remotes without exposing or persisting credentials", async () => {
    const local = localBackendHarness({
      activeConnectionId: "local",
      connections: [
        {
          id: "ready",
          name: "ready.example",
          address: "https://ready.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
        {
          id: "offline",
          name: "offline.example",
          address: "https://offline.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
        {
          id: "missing-token",
          name: "missing.example",
          address: "https://missing.example",
          encryptedToken: "",
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    const requests: Array<{ hostname: string; authorization: string | null }> = [];
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      const url = new URL(String(input));
      requests.push({
        hostname: url.hostname,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      if (url.hostname === "offline.example") {
        return new Response(JSON.stringify({ ok: false }), { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    await expect(manager.probe("local")).resolves.toBe(true);
    await expect(manager.probe("ready")).resolves.toBe(true);
    await expect(manager.probe("offline")).resolves.toBe(false);
    await expect(manager.probe("missing-token")).resolves.toBe(false);
    await expect(manager.probe("unknown")).resolves.toBe(false);
    expect(requests).toEqual([
      { hostname: "ready.example", authorization: `Bearer ${token}` },
      { hostname: "offline.example", authorization: `Bearer ${token}` },
    ]);
    expect(local.getStored().activeConnectionId).toBe("local");
  });

  test("reports Local unavailable when the local backend health check fails", async () => {
    const local = localBackendHarness();
    local.backend.probe = mock(async () => {
      throw new Error("local backend stopped");
    });
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    await expect(manager.probe("local")).resolves.toBe(false);
    expect(local.backend.probe).toHaveBeenCalledWith(3_000);
  });

  test("keeps the in-memory remote catalogue usable after the local backend exits", async () => {
    const local = localBackendHarness();
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await manager.bind("remote-window", "local");
    manager.markLocalBackendUnavailable();

    await expect(manager.probe("local")).resolves.toBe(false);
    const list = await manager.connect({ address: "https://desk.example", token }, "remote-window");
    expect(list).toMatchObject({ localAvailable: false, connections: expect.any(Array) });
    await expect(manager.invoke("get_projects", {}, "remote-window")).resolves.toBeUndefined();
    expect(local.backend.invoke).toHaveBeenCalledTimes(1);
  });

  test("uses the active remote's in-memory token for session-only probes", async () => {
    const local = localBackendHarness();
    const storage = secureStorage(false);
    const statusRequests: Array<{ authorization: string | null; aborted: boolean }> = [];
    globalThis.fetch = mock(async (input, init) => {
      if (new URL(String(input)).pathname === "/__orkestrator/events") {
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          }),
        );
      }
      // The hello is the authenticated check, on connect and on each probe.
      statusRequests.push({
        authorization: new Headers(init?.headers).get("authorization"),
        aborted: init?.signal?.aborted ?? false,
      });
      if (isHelloRequest(input)) return helloResponse(input);
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: storage,
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await manager.connect({ address: "https://session-only.example", token });
    const remoteId = manager.getList().activeConnectionId;

    await expect(manager.probe(remoteId)).resolves.toBe(true);
    expect(statusRequests).toEqual([
      { authorization: `Bearer ${token}`, aborted: false },
      { authorization: `Bearer ${token}`, aborted: false },
    ]);
    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
    expect(
      local.getStored().connections.find((connection) => connection.id === remoteId)
        ?.encryptedToken,
    ).toBe("");
  });

  describe("startup safe-storage wait", () => {
    const waitNotice = "[connections] secure-storage.waiting store=macos-keychain";

    function captureWarnings(): { warnings: unknown[][]; restore: () => void } {
      const originalWarn = console.warn;
      const warnings: unknown[][] = [];
      console.warn = ((...args: unknown[]) => {
        warnings.push(args);
      }) as typeof console.warn;
      return { warnings, restore: () => (console.warn = originalWarn) };
    }

    test("logs once while the keychain check is pending and still uses secure storage when it answers late", async () => {
      jest.useFakeTimers();
      const { warnings, restore } = captureWarnings();
      try {
        const local = localBackendHarness();
        const storage = secureStorage();
        let answer!: (available: boolean) => void;
        storage.isAsyncEncryptionAvailable = mock(
          () => new Promise<boolean>((resolve) => (answer = resolve)),
        );
        const manager = new ConnectionManager({
          localBackend: local.backend,
          secureStorage: storage,
          platform: "darwin",
          onEvent: mock(() => undefined),
        });
        const initialized = manager.initialize();

        jest.advanceTimersByTime(4_999);
        expect(warnings).toEqual([]);
        jest.advanceTimersByTime(1);
        expect(warnings).toEqual([[waitNotice]]);
        jest.advanceTimersByTime(60_000);
        expect(warnings).toHaveLength(1);

        answer(true);
        await initialized;
        expect(manager.getList().credentialStorage).toBe("secure");
        expect(warnings).toHaveLength(1);
      } finally {
        restore();
      }
    });

    test("stays silent when the keychain answers before the notice delay", async () => {
      jest.useFakeTimers();
      const { warnings, restore } = captureWarnings();
      try {
        const manager = new ConnectionManager({
          localBackend: localBackendHarness().backend,
          secureStorage: secureStorage(),
          platform: "darwin",
          onEvent: mock(() => undefined),
        });
        await manager.initialize();
        jest.advanceTimersByTime(60_000);
        expect(warnings).toEqual([]);
      } finally {
        restore();
      }
    });

    test("clears the notice and propagates a failed keychain check", async () => {
      jest.useFakeTimers();
      const { warnings, restore } = captureWarnings();
      try {
        const storage = secureStorage();
        storage.isAsyncEncryptionAvailable = mock(async () => {
          throw new Error("keychain unavailable");
        });
        const manager = new ConnectionManager({
          localBackend: localBackendHarness().backend,
          secureStorage: storage,
          platform: "darwin",
          onEvent: mock(() => undefined),
        });
        await expect(manager.initialize()).rejects.toThrow("keychain unavailable");
        jest.advanceTimersByTime(60_000);
        expect(warnings).toEqual([]);
      } finally {
        restore();
      }
    });
  });

  test("aborts remote probes at the three-second probe budget", async () => {
    jest.useFakeTimers();
    const local = localBackendHarness({
      activeConnectionId: "local",
      connections: [
        {
          id: "slow",
          name: "slow.example",
          address: "https://slow.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    let signal: AbortSignal | undefined;
    globalThis.fetch = mock(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener("abort", () => reject(signal?.reason), { once: true });
        }),
    ) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
      connectionTimeoutMs: 10_000,
    });
    await manager.initialize();

    const pending = manager.probe("slow");
    while (!signal) await Promise.resolve();
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(2_999);
    expect(signal?.aborted).toBe(false);
    jest.advanceTimersByTime(1);
    await expect(pending).resolves.toBe(false);
    expect(signal?.aborted).toBe(true);
  });

  test("encrypts remote credentials, routes commands, and returns to Local", async () => {
    const local = localBackendHarness();
    const remoteRequests: Array<{ url: string; method: string; authorization: string | null }> = [];
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      const url = String(input);
      remoteRequests.push({
        url,
        method: init?.method ?? "GET",
        authorization: new Headers(init?.headers).get("authorization"),
      });
      if (new URL(url).pathname === "/__orkestrator/events") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      if (url.endsWith("/__orkestrator/status")) {
        return new Response(JSON.stringify({ ok: true }));
      }
      if (url.endsWith("/__orkestrator/web-client-access")) {
        return new Response(
          JSON.stringify({
            enabled: true,
            running: true,
            url: "https://desk.tailnet.ts.net/",
            error: null,
            resetAvailable: false,
          }),
        );
      }
      const body = JSON.parse(String(init?.body)) as { command?: string };
      return new Response(
        JSON.stringify({
          result: body.command === "get_projects" ? [{ id: "remote-project" }] : {},
        }),
      );
    }) as unknown as typeof fetch;

    const onEvent = mock((_event: string, _payload: unknown) => undefined);
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent,
      platform: "darwin",
    });
    await manager.initialize();
    await manager.connect({ address: "desk.tailnet.ts.net", token });

    const saved = local.getStored();
    expect(saved.activeConnectionId).not.toBe("local");
    expect(saved.connections).toHaveLength(1);
    expect(saved.connections[0]?.encryptedToken).not.toContain(token);
    expect(JSON.stringify(saved)).not.toContain(`"token":"${token}"`);
    expect(manager.getList().connections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "Local", active: false }),
        expect.objectContaining({ name: "desk.tailnet.ts.net", active: true }),
      ]),
    );
    expect(
      manager.getRendererRequestAuthorization(
        "https://desk.tailnet.ts.net/__orkestrator/proxy/loopback/3000",
      ),
    ).toBe(`Bearer ${token}`);
    expect(
      manager.getRendererRequestAuthorization("https://desk.tailnet.ts.net/unrelated"),
    ).toBeNull();
    manager.handleLocalEvent("local-event", { ignored: true });
    expect(onEvent).not.toHaveBeenCalled();

    await expect(manager.invoke("get_projects")).resolves.toEqual([{ id: "remote-project" }]);
    expect(remoteRequests.some((request) => request.authorization === `Bearer ${token}`)).toBe(
      true,
    );
    await expect(manager.resetWebClientServe()).resolves.toMatchObject({ running: true });
    expect(remoteRequests).toContainEqual({
      url: "https://desk.tailnet.ts.net/__orkestrator/web-client-access",
      method: "DELETE",
      authorization: `Bearer ${token}`,
    });

    await manager.use("local");
    manager.handleLocalEvent("local-event", { ignored: false });
    expect(onEvent).toHaveBeenCalledWith("local-event", { ignored: false });
    await expect(manager.invoke("get_projects")).resolves.toEqual({
      local: true,
      command: "get_projects",
    });
    expect(
      manager.getRendererRequestAuthorization("https://desk.tailnet.ts.net/__orkestrator/status"),
    ).toBeNull();
  });

  test("serves a connection's client by id only while a window holds the connection", async () => {
    const local = localBackendHarness();
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: () => undefined,
      platform: "darwin",
    });
    await manager.initialize();
    await manager.bind("window-a", "local");
    expect(manager.backendForConnection("local")).toBe(local.backend);

    const { activeConnectionId: remoteId } = await manager.connect(
      { address: "desk.tailnet.ts.net", token },
      "window-a",
    );
    const remote = manager.backendForConnection(remoteId) as BackendHttpClient | null;
    expect(remote).not.toBeNull();
    expect(remote).not.toBe(local.backend);
    expect(remote?.previewTunnelUrl()).toBe(
      "wss://desk.tailnet.ts.net/__orkestrator/preview/tunnel",
    );

    // The window moves on: the remote client is no longer held by anyone.
    await manager.use("local", "window-a");
    expect(manager.backendForConnection(remoteId)).toBeNull();
    expect(manager.backendForConnection("local")).toBe(local.backend);
    manager.release("window-a");
  });

  test("requires HTTPS and keeps session-only tokens available until restart", async () => {
    const local = localBackendHarness();
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      if (new URL(String(input)).pathname === "/__orkestrator/events") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(false),
      onEvent: mock(() => undefined),
      platform: "darwin",
    });
    await manager.initialize();
    await expect(manager.connect({ address: "http://desk.tailnet.ts.net", token })).rejects.toThrow(
      "must use HTTPS",
    );
    await manager.connect({ address: "https://desk.tailnet.ts.net", token });
    expect(local.getStored().connections[0]?.encryptedToken).toBe("");
    expect(manager.getList().credentialStorage).toBe("session-only");
    const remoteId = local.getStored().connections[0]?.id ?? "missing";
    await manager.use("local");
    expect(
      manager.getList().connections.find((connection) => connection.id === remoteId),
    ).toMatchObject({
      requiresToken: false,
    });
    await expect(manager.use(remoteId)).resolves.toBeDefined();
  });

  test("expands a bare machine name with the most recent saved tailnet suffix", async () => {
    const local = localBackendHarness({
      activeConnectionId: "local",
      connections: [
        {
          id: "remote-1",
          name: "laptop.bagrid-gobline.ts.net",
          address: "https://laptop.bagrid-gobline.ts.net",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    await manager.connect({ address: "workstation", token });

    expect(manager.getList().connections.find((connection) => connection.active)).toMatchObject({
      address: "https://workstation.bagrid-gobline.ts.net",
      name: "workstation.bagrid-gobline.ts.net",
    });
  });

  test("rejects a bare machine name until a tailnet suffix has been saved", async () => {
    const local = localBackendHarness();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    await expect(manager.connect({ address: "workstation", token })).rejects.toThrow(
      "Enter the full Tailscale HTTPS address once",
    );
  });

  test("replaces a saved connection token without selecting that server", async () => {
    const local = localBackendHarness({
      activeConnectionId: "local",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    await manager.updateToken("remote-1", "replacement-token-123456");

    expect(manager.getList().activeConnectionId).toBe("local");
    expect(local.getStored().activeConnectionId).toBe("local");
    expect(local.getStored().connections[0]?.encryptedToken).toBe(
      encrypted("replacement-token-123456"),
    );
  });

  test("saves, displays, and clears a connection nickname without touching credentials", async () => {
    const local = localBackendHarness({
      activeConnectionId: "local",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    globalThis.fetch = mock(async () => {
      throw new Error("renaming must not contact the server");
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    const renamed = await manager.rename("remote-1", "  Studio\n  Mac  ");
    expect(renamed.connections[1]).toMatchObject({
      id: "remote-1",
      name: "Studio Mac",
      nickname: "Studio Mac",
      address: "https://desk.example",
    });
    expect(local.getStored().connections[0]).toEqual({
      id: "remote-1",
      name: "desk.example",
      nickname: "Studio Mac",
      address: "https://desk.example",
      encryptedToken: encrypted(token),
      lastConnectedAt: "2026-07-14T00:00:00.000Z",
    });

    const cleared = await manager.rename("remote-1", "   ");
    expect(cleared.connections[1]?.name).toBe("desk.example");
    expect(cleared.connections[1]).not.toHaveProperty("nickname");
    expect(local.getStored().connections[0]).not.toHaveProperty("nickname");

    await manager.rename("remote-1", "Desk");
    await manager.rename("remote-1", null);
    expect(manager.getList().connections[1]?.name).toBe("desk.example");

    await expect(manager.rename("local", "Laptop")).rejects.toThrow("cannot be renamed");
    await expect(manager.rename("missing", "Desk")).rejects.toThrow("no longer exists");
    await expect(manager.rename("remote-1", "x".repeat(65))).rejects.toThrow("64 characters");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test("keeps the previous nickname when persisting a rename fails", async () => {
    const local = localBackendHarness({
      activeConnectionId: "local",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          nickname: "Desk",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    local.failNextSave();

    await expect(manager.rename("remote-1", "Studio")).rejects.toThrow("config disk full");
    expect(manager.getList().connections[1]?.name).toBe("Desk");
    expect(local.getStored().connections[0]?.nickname).toBe("Desk");
  });

  test("reconciles a durable rename after its initiating scope closes", async () => {
    const local = localBackendHarness();
    installHealthyRemoteFetch();
    let finishSave!: () => void;
    let startedSave!: () => void;
    const saveStarted = new Promise<void>((resolve) => {
      startedSave = resolve;
    });
    const saveGate = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    let deferSave = false;
    const manager = new ConnectionManager({
      localBackend: {
        ...local.backend,
        invoke: async <T>(command: string, args?: Record<string, unknown>) => {
          if (command === "save_desktop_connections" && deferSave) {
            deferSave = false;
            startedSave();
            await saveGate;
          }
          return local.backend.invoke<T>(command, args);
        },
      },
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await manager.bind("closing-window", "local");
    const list = await manager.connect(
      { address: "https://desk.example", token },
      "closing-window",
    );
    await manager.bind("surviving-window", list.activeConnectionId);
    deferSave = true;
    const rename = manager.rename(list.activeConnectionId, "Studio", "closing-window");
    // Attach the rejection handler before releasing the scope.
    const result = rename.then(
      () => null,
      (error: unknown) => error,
    );
    await saveStarted;
    manager.release("closing-window");
    finishSave();
    const error = await result;
    expect(error instanceof Error ? error.message : null).toContain(
      "window is no longer available",
    );
    expect(manager.getList("surviving-window").connections[1]?.name).toBe("Studio");
    expect(local.getStored().connections[0]?.nickname).toBe("Studio");
    // A different record's save must retain the already committed rename.
    await manager.connect({ address: "https://lab.example", token }, "surviving-window");
    expect(
      local.getStored().connections.find((record) => record.id === list.activeConnectionId)
        ?.nickname,
    ).toBe("Studio");
    manager.release("surviving-window");
  });

  test("a released window's late renderer requests get no credential instead of an exception (0622)", async () => {
    const local = localBackendHarness();
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    const url = "https://desk.example/__orkestrator/invoke";
    await manager.bind("closing-window", "local");
    const localAuthorization = mock(() => "Bearer local-test");
    const auth = createWindowRequestAuthorization(
      manager,
      { scope: "closing-window", nodes: new Map() },
      localAuthorization,
    );
    expect(auth.authorization(url)).toBe("Bearer local-test");
    expect(auth.requestOrigin(url)).toBe("https://desk.example");
    const list = await manager.connect(
      { address: "https://desk.example", token },
      "closing-window",
    );
    await manager.bind("surviving-window", list.activeConnectionId);
    expect(manager.getRendererRequestAuthorization(url, "closing-window")).toBe(`Bearer ${token}`);

    expect(auth.authorization(url)).toBe(`Bearer ${token}`);
    expect(auth.requestOrigin(url)).toBeNull();
    await manager.bind("local-window", "local");
    const localAuth = createWindowRequestAuthorization(
      manager,
      { scope: "local-window", nodes: new Map() },
      localAuthorization,
    );
    expect(localAuth.authorization(url)).toBe("Bearer local-test");
    const relayAuth = createWindowRequestAuthorization(
      manager,
      { scope: "local-window", nodes: new Map() },
      null,
    );
    expect(relayAuth.authorization(url)).toBeNull();
    expect(relayAuth.requestOrigin(url)).toBeNull();
    manager.release("local-window");
    localAuthorization.mockClear();
    expect(localAuth.authorization(url)).toBeNull();
    expect(localAuth.requestOrigin(url)).toBeNull();
    // Its session still finishes requests after the window's `closed` released the scope.
    manager.release("closing-window");
    expect(auth.authorization(url)).toBeNull();
    expect(auth.requestOrigin(url)).toBeNull();
    expect(localAuthorization).not.toHaveBeenCalled();
    expect(manager.getRendererRequestAuthorization(url, "closing-window")).toBeNull();
    expect(manager.getRendererRequestAuthorization(url, "surviving-window")).toBe(
      `Bearer ${token}`,
    );
    manager.release("surviving-window");
    expect(manager.getRendererRequestAuthorization(url, "surviving-window")).toBeNull();
    // Other callers still learn that the window is gone.
    expect(() => manager.getList("closing-window")).toThrow("window is no longer available");
  });

  test("sets a nickname on connect and keeps it when reconnecting to the same address", async () => {
    const local = localBackendHarness();
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    const first = await manager.connect({
      address: "https://desk.example",
      token,
      nickname: "Desk",
    });
    expect(first.connections[1]).toMatchObject({ name: "Desk", nickname: "Desk" });

    const reconnected = await manager.connect({ address: "https://desk.example", token });
    expect(reconnected.connections).toHaveLength(2);
    expect(reconnected.connections[1]).toMatchObject({ name: "Desk", nickname: "Desk" });
    expect(local.getStored().connections[0]).toMatchObject({
      name: "desk.example",
      nickname: "Desk",
    });

    const renamed = await manager.connect({
      address: "https://desk.example",
      token,
      nickname: "Workstation",
    });
    expect(renamed.connections[1]?.name).toBe("Workstation");
    await manager.use("local");
  });

  test("keeps the previous saved token when replacement verification is rejected", async () => {
    const local = localBackendHarness({
      activeConnectionId: "local",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    globalThis.fetch = mock(
      async () => new Response("{}", { status: 401 }),
    ) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    await expect(manager.updateToken("remote-1", "rejected-token-123456")).rejects.toThrow(
      "token was rejected",
    );
    expect(local.getStored().connections[0]?.encryptedToken).toBe(encrypted(token));
  });

  test("keeps a verified replacement token session-only when encryption fails", async () => {
    const local = localBackendHarness({
      activeConnectionId: "local",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    installHealthyRemoteFetch();
    const storage = secureStorage();
    storage.encryptStringAsync = mock(async () => {
      throw new Error("keychain unavailable");
    });
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: storage,
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    await expect(
      manager.updateToken("remote-1", "replacement-token-123456"),
    ).resolves.toBeDefined();

    expect(local.getStored().connections[0]?.encryptedToken).toBe("");
    expect(manager.getList().credentialStorage).toBe("session-only");
    expect(
      manager.getList().connections.find((connection) => connection.id === "remote-1"),
    ).toMatchObject({ requiresToken: false });
    await expect(manager.use("remote-1")).resolves.toBeDefined();
    expect(
      manager.getRendererRequestAuthorization("https://desk.example/__orkestrator/status"),
    ).toBe("Bearer replacement-token-123456");
  });

  test("preserves stored and live credentials when replacement persistence fails", async () => {
    const local = localBackendHarness({
      activeConnectionId: "remote-1",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    local.failNextSave();

    await expect(manager.updateToken("remote-1", "replacement-token-123456")).rejects.toThrow(
      "disk full",
    );

    expect(local.getStored().connections[0]?.encryptedToken).toBe(encrypted(token));
    expect(
      manager.getRendererRequestAuthorization("https://desk.example/__orkestrator/status"),
    ).toBe(`Bearer ${token}`);
  });

  test("replaces the active client and authorization after a token update", async () => {
    const local = localBackendHarness({
      activeConnectionId: "remote-1",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    const eventSignals: AbortSignal[] = [];
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      if (new URL(String(input)).pathname === "/__orkestrator/events") {
        if (init?.signal) eventSignals.push(init.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await Promise.resolve();
    const previousEventSignal = eventSignals[0];

    await manager.updateToken("remote-1", "replacement-token-123456");

    expect(previousEventSignal?.aborted).toBe(true);
    expect(
      manager.getRendererRequestAuthorization("https://desk.example/__orkestrator/status"),
    ).toBe("Bearer replacement-token-123456");
    expect(local.getStored().connections[0]?.encryptedToken).toBe(
      encrypted("replacement-token-123456"),
    );
  });

  test("uses a live session token without decrypting a stale stored blob", async () => {
    const local = localBackendHarness();
    installHealthyRemoteFetch();
    const storage = secureStorage();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: storage,
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await manager.connect({ address: "https://desk.example", token });
    const remoteId = manager.getList().activeConnectionId;
    await manager.use("local");
    storage.decryptStringAsync = mock(async () => {
      throw new Error("stale keychain blob");
    });

    await expect(manager.use(remoteId)).resolves.toBeDefined();

    expect(storage.decryptStringAsync).not.toHaveBeenCalled();
    expect(
      manager.getRendererRequestAuthorization("https://desk.example/__orkestrator/status"),
    ).toBe(`Bearer ${token}`);
  });

  test("does not persist credentials with Linux plaintext fallback storage", async () => {
    const local = localBackendHarness();
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      if (new URL(String(input)).pathname === "/__orkestrator/events") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    const storage = secureStorage();
    storage.getSelectedStorageBackend = () => "basic_text";
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: storage,
      onEvent: mock(() => undefined),
      platform: "linux",
    });
    await manager.initialize();
    await manager.connect({ address: "https://desk.tailnet.ts.net", token });
    expect(local.getStored().connections[0]?.encryptedToken).toBe("");
    expect(manager.getList().credentialStorage).toBe("session-only");
    await manager.use("local");
  });

  test("restores and re-encrypts a saved remote connection", async () => {
    const initial = {
      activeConnectionId: "remote-1",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    };
    const local = localBackendHarness(initial);
    const storage = secureStorage(true, true);
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: storage,
      onEvent: mock(() => undefined),
    });

    await manager.initialize();

    expect(manager.getList().activeConnectionId).toBe("remote-1");
    expect(storage.decryptStringAsync).toHaveBeenCalledTimes(1);
    expect(storage.encryptStringAsync).toHaveBeenCalledWith(token);
    expect(local.getStored().activeConnectionId).toBe("remote-1");
  });

  test("dials a restored remote connection once for startup and the first window (plan item 3001, D-10)", async () => {
    const local = localBackendHarness({
      activeConnectionId: "remote-1",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    installHealthyRemoteFetch();
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof mock>;
    const hellos = () => fetchMock.mock.calls.filter(([input]) => isHelloRequest(input)).length;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });

    await manager.initialize();
    const dialled = hellos();
    expect(dialled).toBeGreaterThan(0);

    // What startup does next: the first window binds to the active machine,
    // then the default scope is released.
    const list = await manager.bind("first-window", "remote-1");
    manager.release("default");
    expect(list.activeConnectionId).toBe("remote-1");
    expect(hellos()).toBe(dialled);
    // The window holds the connection the default scope restored.
    expect(manager.getList("first-window").activeConnectionId).toBe("remote-1");
    await manager.invoke("get_projects", {}, "first-window");
    expect(hellos()).toBe(dialled);
  });

  test.each([
    { status: 401, transport: "authentication-required" },
    { status: 503, transport: "reconnecting" },
    { status: 200, transport: "connected" },
  ])("revalidates a remote after $status or suspension", async ({ status, transport }) => {
    const local = localBackendHarness();
    const stream = Promise.withResolvers<Response>();
    const unhealthy = Promise.withResolvers<void>();
    const hello = mock((input: unknown) => helloResponse(input));
    globalThis.fetch = mock(async (input) =>
      isHelloRequest(input) ? hello(input) : stream.promise,
    ) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: () => {},
      onStateChange: () => {
        if (
          manager.getList().connections.some((connection) => connection.transport === transport)
        ) {
          unhealthy.resolve();
        }
      },
    });
    try {
      await manager.initialize();
      await manager.connect({ address: "https://desk.example", token });
      const remote = manager.getList().activeConnectionId;
      if (status === 200) (manager.backendForConnection(remote) as BackendHttpClient).suspend();
      else {
        stream.resolve(new Response(null, { status }));
        await unhealthy.promise;
      }
      const before = hello.mock.calls.length;
      await manager.bind("new-window", remote);
      expect(hello.mock.calls.length).toBeGreaterThan(before);
    } finally {
      manager.dispose();
    }
  });

  test("a second scope cannot reuse the first scope's workspace grant", async () => {
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: localBackendHarness().backend,
      secureStorage: secureStorage(),
      onEvent: () => {},
    });
    try {
      await manager.bind("owner", "local");
      const workspaceId = "private";
      const connectionId = `${WORKSPACE_CONNECTION_PREFIX}${workspaceId}`;
      manager.retargetScopeToWorkspace("owner", {
        workspaceId,
        baseUrl: "https://leaf.example",
        token,
      });
      await expect(manager.bind("other", connectionId)).rejects.toThrow("saved connection");
      expect(manager.getConnectionId("owner")).toBe(connectionId);
      await expect(manager.bind("other", "local")).resolves.toBeDefined();
    } finally {
      manager.dispose();
    }
  });

  test("falls back to Local when restoring a saved remote fails", async () => {
    const local = localBackendHarness({
      activeConnectionId: "remote-1",
      connections: [
        {
          id: "remote-1",
          name: "desk.example",
          address: "https://desk.example",
          encryptedToken: encrypted(token),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    globalThis.fetch = mock(
      async () => new Response("{}", { status: 401 }),
    ) as unknown as typeof fetch;
    const originalWarn = console.warn;
    console.warn = mock(() => undefined) as typeof console.warn;
    try {
      const manager = new ConnectionManager({
        localBackend: local.backend,
        secureStorage: secureStorage(),
        onEvent: mock(() => undefined),
      });
      await manager.initialize();
      expect(manager.getList().activeConnectionId).toBe("local");
      expect(local.getStored().activeConnectionId).toBe("local");
      expect(local.getStored().connections).toHaveLength(1);
    } finally {
      console.warn = originalWarn;
    }
  });

  test("keeps runtime and persisted state unchanged when connect, use, or forget persistence fails", async () => {
    const local = localBackendHarness();
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    local.failNextSave();
    await expect(manager.connect({ address: "https://one.example", token })).rejects.toThrow(
      "disk full",
    );
    expect(manager.getList().activeConnectionId).toBe("local");
    expect(local.getStored().connections).toEqual([]);

    await manager.connect({ address: "https://one.example", token });
    const remoteId = manager.getList().activeConnectionId;
    local.failNextSave();
    await expect(manager.use("local")).rejects.toThrow("disk full");
    expect(manager.getList().activeConnectionId).toBe(remoteId);
    expect(
      manager.getRendererRequestAuthorization("https://one.example/__orkestrator/status"),
    ).toBe(`Bearer ${token}`);

    local.failNextSave();
    await expect(manager.forget(remoteId)).rejects.toThrow("disk full");
    expect(manager.getList().activeConnectionId).toBe(remoteId);
    expect(manager.getList().connections.some((connection) => connection.id === remoteId)).toBe(
      true,
    );
    await manager.forget(remoteId);
    expect(manager.getList().activeConnectionId).toBe("local");
    expect(local.getStored().connections).toEqual([]);
  });

  test("serializes token rotation with switching so credentials stay with their server", async () => {
    const tokenA = "gateway-token-server-a";
    const rotatedA = "gateway-token-server-a-rotated";
    const tokenB = "gateway-token-server-b";
    const local = localBackendHarness({
      activeConnectionId: "remote-a",
      connections: [
        {
          id: "remote-a",
          name: "a.example",
          address: "https://a.example",
          encryptedToken: encrypted(tokenA),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
        {
          id: "remote-b",
          name: "b.example",
          address: "https://b.example",
          encryptedToken: encrypted(tokenB),
          lastConnectedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    });
    let resolveRotation: ((response: Response) => void) | undefined;
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      const url = String(input);
      if (new URL(url).pathname === "/__orkestrator/events") {
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          }),
        );
      }
      if (url.endsWith("/__orkestrator/gateway-settings")) {
        return new Promise<Response>((resolve) => {
          resolveRotation = resolve;
        });
      }
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    const rotation = manager.setGatewayToken(rotatedA);
    while (!resolveRotation) await Promise.resolve();
    const switching = manager.use("remote-b");
    resolveRotation(
      new Response(JSON.stringify({ token: rotatedA, editable: true, source: "file" })),
    );
    await Promise.all([rotation, switching]);

    expect(manager.getList().activeConnectionId).toBe("remote-b");
    expect(manager.getRendererRequestAuthorization("https://b.example/__orkestrator/status")).toBe(
      `Bearer ${tokenB}`,
    );
    expect(
      local.getStored().connections.find((connection) => connection.id === "remote-a")
        ?.encryptedToken,
    ).toBe(encrypted(rotatedA));
    expect(
      local.getStored().connections.find((connection) => connection.id === "remote-b")
        ?.encryptedToken,
    ).toBe(encrypted(tokenB));
  });

  test("serializes simultaneous connection attempts and leaves the last requested server active", async () => {
    const local = localBackendHarness();
    const statusRequests: string[] = [];
    let resolveFirst: ((response: Response) => void) | undefined;
    let resolveSecond: ((response: Response) => void) | undefined;
    globalThis.fetch = mock(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/__orkestrator/events") {
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          }),
        );
      }
      if (!isHelloRequest(input)) return new Response(JSON.stringify({ ok: true }));
      // Each connection check (the hello) is held until the test releases it.
      statusRequests.push(url.origin);
      return new Promise<Response>((resolve) => {
        if (url.hostname === "a.example") resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();

    const first = manager.connect({
      address: "https://a.example",
      token: "gateway-token-server-a",
    });
    while (!resolveFirst) await new Promise((resolve) => setTimeout(resolve, 1));
    const second = manager.connect({
      address: "https://b.example",
      token: "gateway-token-server-b",
    });
    await Promise.resolve();
    expect(statusRequests).toEqual(["https://a.example"]);

    resolveFirst(helloResponse("https://a.example"));
    while (!resolveSecond) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(statusRequests).toEqual(["https://a.example", "https://b.example"]);
    resolveSecond(helloResponse("https://b.example"));
    await Promise.all([first, second]);

    expect(
      manager.getList().connections.find((connection) => connection.address === "https://b.example")
        ?.active,
    ).toBe(true);
    expect(local.getStored().activeConnectionId).toBe(manager.getList().activeConnectionId);
    expect(
      manager.getRendererRequestAuthorization("https://a.example/__orkestrator/status"),
    ).toBeNull();
    expect(manager.getRendererRequestAuthorization("https://b.example/__orkestrator/status")).toBe(
      "Bearer gateway-token-server-b",
    );
  });

  test("keeps a rotated remote token session-only when saving the credential fails", async () => {
    const local = localBackendHarness();
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      const url = String(input);
      if (new URL(url).pathname === "/__orkestrator/events") {
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          }),
        );
      }
      if (url.endsWith("/__orkestrator/gateway-settings")) {
        const body = JSON.parse(String(init?.body)) as { token: string };
        return new Response(JSON.stringify({ token: body.token, editable: true, source: "file" }));
      }
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await manager.connect({ address: "https://desk.example", token });
    const remoteId = manager.getList().activeConnectionId;

    local.failNextSave();
    await expect(manager.setGatewayToken("rotated-gateway-token-123456")).rejects.toThrow(
      "disk full",
    );
    expect(
      manager.getRendererRequestAuthorization("https://desk.example/__orkestrator/status"),
    ).toBe("Bearer rotated-gateway-token-123456");

    await manager.use("local");
    expect(
      local.getStored().connections.find((connection) => connection.id === remoteId)
        ?.encryptedToken,
    ).toBe("");
    await expect(manager.use(remoteId)).resolves.toBeDefined();
  });

  test("forwards active remote events and stops them after returning to Local", async () => {
    const local = localBackendHarness();
    const onEvent = mock((_event: string, _payload: unknown) => undefined);
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      if (new URL(String(input)).pathname !== "/__orkestrator/events")
        return new Response(JSON.stringify({ ok: true }));
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              'id: fixture1:0\ndata: {"event":"gateway.connected","payload":{"status":"fresh","generation":"fixture1","revision":0}}\n\n' +
                'id: fixture1:1\ndata: {"event":"remote-updated","payload":{"id":"env-remote"}}\n\n',
            ),
          );
          init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
        },
      });
      return new Response(stream);
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent,
    });
    await manager.initialize();
    await manager.connect({ address: "https://desk.example", token });
    for (
      let attempt = 0;
      attempt < 20 && !onEvent.mock.calls.some(([event]) => event === "remote-updated");
      attempt += 1
    ) {
      await Promise.resolve();
    }
    expect(onEvent).toHaveBeenCalledWith("native-event-stream-connected", undefined);
    expect(onEvent).toHaveBeenCalledWith("remote-updated", { id: "env-remote" });

    await manager.use("local");
    const callCount = onEvent.mock.calls.length;
    await Promise.resolve();
    expect(onEvent).toHaveBeenCalledTimes(callCount);
  });

  test("what windows listen to reaches a machine's client, including one that connects later", async () => {
    const local = localBackendHarness();
    const filters: Array<string | null> = [];
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      const url = new URL(String(input));
      if (url.pathname !== "/__orkestrator/events") {
        return new Response(JSON.stringify({ ok: true }));
      }
      const filter = url.searchParams.get("includeEvents");
      if (filter) filters.push(filter);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
        },
      });
      return new Response(stream);
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: () => undefined,
    });
    await manager.initialize();
    const list = await manager.connect({ address: "https://desk.example", token });
    const connectionId = list.activeConnectionId;
    const event = "relayed-node-event:bk_leaf";

    manager.setRelayedEvents(connectionId, [event]);
    await manager.relayedEventReady(connectionId, event);
    expect(filters).toEqual([event]);

    // A machine with no client yet keeps the list for the one it will get.
    await manager.use("local");
    await expect(manager.relayedEventReady(connectionId, event)).resolves.toBeUndefined();
    await manager.use(connectionId);
    await manager.relayedEventReady(connectionId, event);
    expect(filters).toEqual([event, event]);
  });

  test("a local backend without the relayed stream takes the filter as nothing", async () => {
    const local = localBackendHarness();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: () => undefined,
    });
    await manager.initialize();
    manager.setRelayedEvents("local", ["relayed-node-event:bk_leaf"]);
    await expect(
      manager.relayedEventReady("local", "relayed-node-event:bk_leaf"),
    ).resolves.toBeUndefined();
  });

  test("the local client gets the same list", async () => {
    const local = localBackendHarness();
    const setRelayedEvents = mock((_events: readonly string[]) => undefined);
    const relayedEventReady = mock(async (_event: string) => undefined);
    const manager = new ConnectionManager({
      localBackend: { ...local.backend, setRelayedEvents, relayedEventReady },
      secureStorage: secureStorage(),
      onEvent: () => undefined,
    });
    await manager.initialize();
    manager.setRelayedEvents("local", ["relayed-node-event:bk_leaf"]);
    expect(setRelayedEvents).toHaveBeenCalledWith(["relayed-node-event:bk_leaf"]);
    await manager.relayedEventReady("local", "relayed-node-event:bk_leaf");
    expect(relayedEventReady).toHaveBeenCalledWith("relayed-node-event:bk_leaf");
  });

  test("forwards fresh resync and replayed reconnect terminal recovery independently", async () => {
    const local = localBackendHarness();
    const onEvent = mock((_event: string, _payload: unknown) => undefined);
    const cursors: Array<string | null> = [];
    let first!: ReadableStreamDefaultController<Uint8Array>;
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      const url = new URL(String(input));
      if (url.pathname !== "/__orkestrator/events")
        return new Response(JSON.stringify({ ok: true }));
      cursors.push(url.searchParams.get("since"));
      const attempt = cursors.length;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (attempt === 1) first = controller;
            controller.enqueue(
              new TextEncoder().encode(
                attempt === 1
                  ? 'id: fixture1:1\ndata: {"event":"gateway.connected","payload":{"status":"fresh","generation":"fixture1","revision":1}}\n\n'
                  : 'id: fixture1:1\ndata: {"event":"gateway.connected","payload":{"status":"replayed","generation":"fixture1","revision":1}}\n\nid: fixture1:2\ndata: {"event":"remote-updated","payload":{"id":"env-remote"}}\n\n',
              ),
            );
            if (attempt > 1)
              init?.signal?.addEventListener("abort", () => controller.close(), { once: true });
          },
        }),
      );
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent,
    });
    await manager.initialize();
    await manager.connect({ address: "https://desk.example", token });
    try {
      for (let index = 0; index < 30; index += 1) await Promise.resolve();
      first.close();
      const deadline = Date.now() + 2000;
      while (
        !onEvent.mock.calls.some(([event]) => event === "remote-updated") &&
        Date.now() < deadline
      )
        await Bun.sleep(5);
      expect(cursors).toEqual([null, "fixture1:1"]);
      expect(
        onEvent.mock.calls.filter(([event]) => event === "native-event-stream-connected"),
      ).toHaveLength(1);
      expect(
        onEvent.mock.calls.filter(([event]) => event === "terminal-event-stream-connected"),
      ).toHaveLength(2);
      expect(onEvent).toHaveBeenCalledWith("remote-updated", { id: "env-remote" });
    } finally {
      await manager.use("local");
    }
    const count = onEvent.mock.calls.length;
    for (let index = 0; index < 10; index += 1) await Promise.resolve();
    expect(onEvent).toHaveBeenCalledTimes(count);
  });

  test("forwards local controls and local events and validates removal boundaries", async () => {
    const local = localBackendHarness();
    const onEvent = mock((_event: string, _payload: unknown) => undefined);
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent,
    });
    await manager.initialize();
    manager.handleLocalEvent("environment-updated", { id: "env-1" });
    expect(onEvent).toHaveBeenCalledWith("environment-updated", { id: "env-1" });
    await expect(manager.getWebClientStatus()).resolves.toMatchObject({ running: true });
    await expect(manager.setWebClientEnabled(false)).resolves.toMatchObject({ enabled: true });
    await expect(manager.resetWebClientServe()).resolves.toMatchObject({ running: true });
    await expect(manager.getGatewayTokenSettings()).resolves.toMatchObject({ token });
    await expect(manager.setToken("replacement-token-123456")).resolves.toMatchObject({
      token: "replacement-token-123456",
    });
    await expect(manager.forget("local")).rejects.toThrow("cannot be removed");
    await expect(manager.forget("missing")).rejects.toThrow("no longer exists");
  });

  test("keeps window connection bindings independent and pools a shared remote event stream", async () => {
    const local = localBackendHarness();
    const eventSignals: AbortSignal[] = [];
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      const url = new URL(String(input));
      if (url.pathname === "/__orkestrator/events") {
        eventSignals.push(init?.signal as AbortSignal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      if (url.pathname === "/__orkestrator/status") {
        return new Response(JSON.stringify({ ok: true }));
      }
      return new Response(JSON.stringify({ result: url.hostname }));
    }) as unknown as typeof fetch;
    const onConnectionEvent = mock(() => undefined);
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
      onConnectionEvent,
    });
    await manager.initialize();
    await manager.bind("local-window", "local");
    await manager.bind("remote-window-a", "local");
    const remoteList = await manager.connect(
      { address: "https://desk.example", token },
      "remote-window-a",
    );
    const remoteId = remoteList.activeConnectionId;
    await manager.bind("remote-window-b", remoteId);
    await Promise.resolve();

    expect(manager.getList("local-window").activeConnectionId).toBe("local");
    expect(manager.getList("remote-window-a").activeConnectionId).toBe(remoteId);
    expect(manager.getList("remote-window-b").activeConnectionId).toBe(remoteId);
    await expect(manager.invoke("get_projects", {}, "local-window")).resolves.toMatchObject({
      local: true,
    });
    await expect(manager.invoke("get_projects", {}, "remote-window-a")).resolves.toBe(
      "desk.example",
    );
    expect(eventSignals).toHaveLength(1);

    await manager.bind("remote-window-c", "local");
    await manager.connect(
      { address: "https://desk.example", token: "replacement-token-123456" },
      "remote-window-c",
    );
    await Promise.resolve();
    expect(eventSignals).toHaveLength(2);
    expect(eventSignals[0]?.aborted).toBe(true);

    manager.handleLocalEvent("environment-updated", { id: "local-environment" });
    expect(onConnectionEvent).toHaveBeenCalledWith("local", "environment-updated", {
      id: "local-environment",
    });

    manager.release("remote-window-a");
    expect(eventSignals[1]?.aborted).toBe(false);
    manager.release("remote-window-b");
    expect(eventSignals[1]?.aborted).toBe(false);
    manager.release("remote-window-c");
    expect(eventSignals[1]?.aborted).toBe(true);
  });

  test("routes two remote window scopes to their own backends and credentials", async () => {
    const local = localBackendHarness();
    const eventSignals = new Map<string, AbortSignal>();
    const requests: Array<{ hostname: string; authorization: string | null }> = [];
    globalThis.fetch = mock(async (input, init) => {
      if (isHelloRequest(input)) return helloResponse(input);
      const url = new URL(String(input));
      const authorization = new Headers(init?.headers).get("authorization");
      if (url.pathname === "/__orkestrator/events") {
        eventSignals.set(url.hostname, init?.signal as AbortSignal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      if (url.pathname === "/__orkestrator/status") {
        return new Response(JSON.stringify({ ok: true }));
      }
      requests.push({ hostname: url.hostname, authorization });
      return new Response(JSON.stringify({ result: url.hostname }));
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await manager.bind("remote-a-window", "local");
    await manager.bind("remote-b-window", "local");

    const remoteA = await manager.connect(
      { address: "https://a.example", token: "gateway-token-server-a" },
      "remote-a-window",
    );
    const remoteB = await manager.connect(
      { address: "https://b.example", token: "gateway-token-server-b" },
      "remote-b-window",
    );

    await expect(manager.invoke("get_projects", {}, "remote-a-window")).resolves.toBe("a.example");
    await expect(manager.invoke("get_projects", {}, "remote-b-window")).resolves.toBe("b.example");
    expect(remoteA.activeConnectionId).not.toBe(remoteB.activeConnectionId);
    expect(requests).toEqual([
      { hostname: "a.example", authorization: "Bearer gateway-token-server-a" },
      { hostname: "b.example", authorization: "Bearer gateway-token-server-b" },
    ]);
    expect(eventSignals.get("a.example")?.aborted).toBe(false);
    expect(eventSignals.get("b.example")?.aborted).toBe(false);

    manager.release("remote-a-window");
    manager.release("remote-b-window");
    expect(eventSignals.get("a.example")?.aborted).toBe(true);
    expect(eventSignals.get("b.example")?.aborted).toBe(true);
  });

  test("does not remove a saved connection while a window is using it", async () => {
    const local = localBackendHarness();
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await manager.bind("remote-window", "local");
    const list = await manager.connect({ address: "https://desk.example", token }, "remote-window");

    await manager.bind("other-remote-window", list.activeConnectionId);
    await expect(manager.forget(list.activeConnectionId, "remote-window")).rejects.toThrow(
      "every window using this connection",
    );
    manager.release("other-remote-window");
    await expect(manager.forget(list.activeConnectionId, "remote-window")).resolves.toMatchObject({
      activeConnectionId: "local",
    });
  });

  test("does not resurrect a released scope after its remote check completes", async () => {
    const local = localBackendHarness();
    let resolveStatus: ((response: Response) => void) | undefined;
    const eventSignals: AbortSignal[] = [];
    globalThis.fetch = mock(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/__orkestrator/events") {
        eventSignals.push(init?.signal as AbortSignal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      // The connection check (the hello) is held until the window is released.
      if (isHelloRequest(input)) {
        return new Promise<Response>((resolve) => {
          resolveStatus = resolve;
        });
      }
      return new Response(JSON.stringify({ ok: true }));
    }) as unknown as typeof fetch;
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await manager.bind("closing-window", "local");

    const connection = manager.connect(
      { address: "https://desk.example", token },
      "closing-window",
    );
    while (!resolveStatus) await new Promise((resolve) => setTimeout(resolve, 1));
    manager.release("closing-window");
    resolveStatus(helloResponse("https://desk.example"));

    await expect(connection).rejects.toThrow("window is no longer available");
    expect(() => manager.getList("closing-window")).toThrow("window is no longer available");
    expect(eventSignals).toHaveLength(0);
    expect(local.getStored().connections).toEqual([]);
  });

  test("fails closed instead of rotating Local after a window scope is released", async () => {
    const local = localBackendHarness();
    installHealthyRemoteFetch();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
    });
    await manager.initialize();
    await manager.bind("remote-window", "local");
    await manager.connect({ address: "https://desk.example", token }, "remote-window");
    manager.release("remote-window");

    await expect(
      manager.setGatewayToken("replacement-token-123456", "remote-window"),
    ).rejects.toThrow("window is no longer available");
    expect(local.backend.setToken).not.toHaveBeenCalled();
  });

  test("reports address, authentication, network, malformed response, and timeout errors", async () => {
    const local = localBackendHarness();
    const manager = new ConnectionManager({
      localBackend: local.backend,
      secureStorage: secureStorage(),
      onEvent: mock(() => undefined),
      connectionTimeoutMs: 1,
    });
    await manager.initialize();
    await expect(manager.connect({ address: "https://user@example.com", token })).rejects.toThrow(
      "token field",
    );
    await expect(manager.connect({ address: "https://example.com/path", token })).rejects.toThrow(
      "origin only",
    );

    globalThis.fetch = mock(
      async () => new Response("{}", { status: 401 }),
    ) as unknown as typeof fetch;
    await expect(manager.connect({ address: "https://example.com", token })).rejects.toThrow(
      "token was rejected",
    );
    globalThis.fetch = mock(
      async () => new Response("not-json", { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(manager.connect({ address: "https://example.com", token })).rejects.toThrow(
      "did not answer the hello handshake",
    );
    globalThis.fetch = mock(async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    await expect(manager.connect({ address: "https://example.com", token })).rejects.toThrow(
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
    await expect(manager.connect({ address: "https://example.com", token })).rejects.toThrow(
      "0.001 seconds",
    );
    expect(
      () =>
        new ConnectionManager({
          localBackend: local.backend,
          secureStorage: secureStorage(),
          onEvent: mock(() => undefined),
          connectionTimeoutMs: 0,
        }),
    ).toThrow("positive number");
  });
});
