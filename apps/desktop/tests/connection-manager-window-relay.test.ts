import { afterEach, expect, mock, test } from "bun:test";
import type { BackendHttpClient } from "../electron/backend-process";
import { ConnectionManager, type SecureStorage } from "../electron/connection-manager";
import {
  DesktopWindowContexts,
  type DesktopWindowContextRecord,
} from "../electron/desktop-window-contexts";

// The remote event path with real code on both sides: the connection
// manager's remote stream, `onConnectionEvent` and the window relay, wired as
// main wires them. Only the network and Electron's windows are fakes.

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const token = "gateway-token-123456";

function secureStorage(): SecureStorage {
  return {
    isAsyncEncryptionAvailable: mock(async () => true),
    encryptStringAsync: mock(async (value: string) => Buffer.from(`protected:${value}`)),
    decryptStringAsync: mock(async (value: Buffer) => ({
      result: value.toString().replace(/^protected:/, ""),
      shouldReEncrypt: false,
    })),
    getSelectedStorageBackend: () => "gnome_libsecret",
  };
}

function localBackend() {
  let stored: unknown = { activeConnectionId: "local", connections: [] };
  const invoke = mock(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "get_desktop_connections") return stored;
    if (command === "save_desktop_connections") {
      stored = args.desktopConnections;
      return undefined;
    }
    return { local: true };
  });
  const status = async () => ({ enabled: true, running: true, url: null, error: null });
  return {
    invoke: invoke as typeof invoke & BackendHttpClient["invoke"],
    probe: mock(async () => true),
    getWebClientStatus: mock(status),
    setWebClientEnabled: mock(status),
    resetWebClientServe: mock(status),
    getTokenSettings: mock(async () => ({
      token,
      editable: true as const,
      source: "file" as const,
    })),
    setToken: mock(async (next: string) => ({
      token: next,
      editable: true as const,
      source: "file" as const,
    })),
  };
}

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

const frame = (revision: number, event: string, payload: unknown) =>
  `id: generation-A:${revision}\ndata: ${JSON.stringify({ event, payload })}\n\n`;

type Sent = [channel: string, ...args: unknown[]];
type Context = DesktopWindowContextRecord & { scope: string };

test("a remote backend event reaches only that connection's windows; Local events reach none", async () => {
  const encoder = new TextEncoder();
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/__orkestrator/hello") return helloResponse(input);
    if (url.pathname === "/__orkestrator/events") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streams.push(controller);
            controller.enqueue(
              encoder.encode(
                frame(0, "gateway.connected", {
                  generation: "generation-A",
                  revision: 0,
                  status: "fresh",
                  replayed: 0,
                }),
              ),
            );
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), {
              once: true,
            });
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }));
  }) as unknown as typeof fetch;

  let windows: DesktopWindowContexts<Context> | null = null;
  const mainEvents: Array<[string, unknown]> = [];
  const manager = new ConnectionManager({
    localBackend: localBackend(),
    secureStorage: secureStorage(),
    onEvent: (event, payload) => void mainEvents.push([event, payload]),
    // As `main.ts` wires it.
    onConnectionEvent: (connectionId, event, payload) =>
      windows?.relayBackendEvent(connectionId, event, payload),
  });
  windows = new DesktopWindowContexts<Context>({
    connections: () => manager,
    createPreviews: () => ({
      manager: { destroyAll: () => undefined },
      previewTransport: { disposeAll: async () => undefined },
    }),
    cancelPrompts: () => undefined,
    releaseWorkspaceGrant: () => undefined,
    releaseSlot: () => undefined,
    setConnectionTitle: () => undefined,
    publishConnectionLists: () => undefined,
    menuChanged: () => undefined,
    logger: { warn: () => undefined },
  });
  await manager.initialize();

  const window = (id: number, scope: string) => {
    const sent: Sent[] = [];
    const value: Context = {
      window: { isDestroyed: () => false },
      contents: {
        id,
        isDestroyed: () => false,
        send: (channel: string, ...args: unknown[]) => void sent.push([channel, ...args]),
      },
      scope,
      slot: id,
      previewConnectionId: "local",
      browserPreviewManager: { destroyAll: () => undefined },
      previewTransport: { disposeAll: async () => undefined },
      artifactHosts: { dispose: () => undefined },
    } as unknown as Context;
    windows!.register(value);
    return sent;
  };
  await manager.bind("local-window", "local");
  await manager.bind("remote-window", "local");
  const { activeConnectionId: remoteId } = await manager.connect(
    { address: "https://desk.example", token },
    "remote-window",
  );
  expect(remoteId).not.toBe("local");
  const localSent = window(1, "local-window");
  const remoteSent = window(2, "remote-window");

  const deadline = Date.now() + 5000;
  while (streams.length === 0 && Date.now() < deadline) await Bun.sleep(5);
  expect(streams).toHaveLength(1);
  streams[0]!.enqueue(encoder.encode(frame(1, "environment-updated", { id: "remote-env" })));
  while (remoteSent.length === 0 && Date.now() < deadline) await Bun.sleep(5);

  expect(remoteSent).toEqual([["orkestrator:event", "environment-updated", { id: "remote-env" }]]);
  expect(localSent).toEqual([]);
  // Main's own consumers follow the default scope, which stayed on Local.
  expect(mainEvents).not.toContainEqual(["environment-updated", { id: "remote-env" }]);

  // A Local backend event goes to main's consumers and no window: Local
  // windows take it from their own gateway stream.
  manager.handleLocalEvent("environment-updated", { id: "local-env" });
  expect(mainEvents).toContainEqual(["environment-updated", { id: "local-env" }]);
  expect(localSent).toEqual([]);
  expect(remoteSent).toHaveLength(1);

  manager.release("remote-window");
  manager.release("local-window");
});
