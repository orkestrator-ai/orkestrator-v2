/**
 * Shown terminals' output for a leaf workspace, through Electron main's
 * client, against real gateways: the leaf directly, a command node's relay
 * to it, and a proxy that refuses the terminal WebSocket upgrade. Only the
 * terminals a window shows reach main, in order, and never on the main
 * event stream.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { CONTROLLER_HEADER } from "@orkestrator/protocol/command-nodes";
import { parseBackendId } from "@orkestrator/protocol/federation";
import { NATIVE_EVENT_STREAM_CONNECTED_EVENT } from "@orkestrator/protocol/gateway-event-stream";

import { ClientGrantService } from "../../backend/src/core/nodes/client-grants";
import { registryCommandAccess } from "../../backend/src/core/nodes/workspace-grant-test-support";
import { OrkestratorGateway } from "../../backend/src/gateway";
import { BackendHttpClient } from "../electron/backend-process";

const SHOWN = "shown-terminal";
const HIDDEN = `${SHOWN}-extra`;
const LEAF_NODE = "bk_leaf";
const cleanups: Array<() => Promise<void> | void> = [];

type NativeWebPlatform = Pick<
  typeof globalThis,
  "fetch" | "AbortController" | "AbortSignal" | "Response"
>;
const originalWebPlatform: NativeWebPlatform = {
  fetch: globalThis.fetch,
  AbortController: globalThis.AbortController,
  AbortSignal: globalThis.AbortSignal,
  Response: globalThis.Response,
};
const nativeWebPlatform = Reflect.get(
  globalThis,
  Symbol.for("orkestrator.tests.native-web-platform"),
) as NativeWebPlatform | undefined;
beforeEach(() => {
  // Match Electron's native fetch and its abort classes even under the root DOM preload.
  if (nativeWebPlatform) Object.assign(globalThis, nativeWebPlatform);
});
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    Object.assign(globalThis, originalWebPlatform);
  }
});

/** A leaf whose terminals are all running, at generation 1 and the revision the test says. */
function leafBackend() {
  const revisions = new Map<string, number>();
  const snapshots: Array<{ sessionId: unknown; sinceRevision?: unknown }> = [];
  const deltas = new Map<string, Array<{ revision: number; text: string }>>();
  const invoke = async (command: string, args: Record<string, unknown>) => {
    if (command === "get_terminal_session") return { id: args.sessionId, running: true };
    if (command === "get_terminal_output_snapshot") {
      snapshots.push({ sessionId: args.sessionId, sinceRevision: args.sinceRevision });
      const sessionId = String(args.sessionId);
      const replay = typeof args.sinceRevision === "number" ? deltas.get(sessionId) : undefined;
      return {
        ...(replay ? { mode: "delta", deltas: replay } : {}),
        output: "",
        generation: 1,
        revision: revisions.get(sessionId) ?? 0,
        truncated: false,
      };
    }
    return null;
  };
  return {
    backend: { invoke, commandAccess: registryCommandAccess },
    revisions,
    snapshots,
    deltas,
  };
}

async function startGateway(
  backend: ConstructorParameters<typeof OrkestratorGateway>[0]["backend"],
  options: Partial<ConstructorParameters<typeof OrkestratorGateway>[0]> = {},
) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "ork-desktop-terminal-output-"));
  const rendererRoot = path.join(dataDir, "dist");
  await mkdir(rendererRoot);
  await writeFile(path.join(rendererRoot, "index.html"), "<div></div>");
  const token = randomBytes(24).toString("hex");
  const gateway = new OrkestratorGateway({
    backend,
    dataDir,
    rendererRoot,
    bindAddress: "127.0.0.1",
    port: 0,
    env: { ORKESTRATOR_GATEWAY_TOKEN: token },
    allowNonTailscaleBind: true,
    ...options,
  });
  const info = await gateway.start();
  if (!info) throw new Error("Gateway did not start");
  cleanups.push(async () => {
    await gateway.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { gateway, url: new URL(info.url), token };
}

type Received = Array<{ event: string; payload: unknown }>;

function listeningClient(
  baseUrl: string,
  token: string,
  options?: ConstructorParameters<typeof BackendHttpClient>[2],
) {
  const client = new BackendHttpClient(baseUrl, token, {
    terminalWebSocket: { heartbeatIntervalMs: 0 },
    eventReconnectDelayMs: 50,
    ...options,
  });
  cleanups.push(() => client.stopListening());
  const received: Received = [];
  client.listen((event, payload) => received.push({ event, payload }));
  return { client, received };
}

async function waitUntil(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function waitForTerminalPath(client: BackendHttpClient, sessionId: string) {
  let ready = false;
  void client.terminalOutputReady(sessionId).then(() => (ready = true));
  await waitUntil(() => ready, "The terminal output path did not subscribe");
}

const output = (received: Received, sessionId: string) =>
  received
    .filter(
      ({ event, payload }) =>
        event === `terminal-output-${sessionId}` && !(payload as { desynced?: boolean }).desynced,
    )
    .map(({ payload }) => payload);

/**
 * Emits output for the shown and the hidden terminal, then a marker on the
 * main stream: once the marker is in, the main stream has delivered
 * everything emitted before it, so a hidden terminal's frame would be too.
 */
async function emitBothAndMark(
  gateway: OrkestratorGateway,
  received: Received,
  shownTexts: string[],
  marker: string,
) {
  // The authoritative stream is independent of terminal readiness. Wait for
  // its gateway handshake before sending a marker that has no replay cursor.
  await waitUntil(
    () => received.some(({ event }) => event === NATIVE_EVENT_STREAM_CONNECTED_EVENT),
    "The main stream did not finish subscribing",
  );
  let revision = output(received, SHOWN).length;
  for (const text of shownTexts) {
    revision += 1;
    gateway.emit(`terminal-output-${HIDDEN}`, { text: `hidden ${text}`, generation: 1, revision });
    gateway.emit(`terminal-output-${SHOWN}`, { text, generation: 1, revision });
  }
  gateway.emit("environment-changed", { id: marker });
  await waitUntil(
    () =>
      received.some(
        ({ event, payload }) =>
          event === "environment-changed" && (payload as { id?: string }).id === marker,
      ) && output(received, SHOWN).length >= revision,
    "Output or the main-stream marker did not arrive",
  );
}

async function startRelayedLeaf() {
  const leaf = leafBackend();
  const grants = new ClientGrantService();
  const controllerId = parseBackendId("bk_command");
  const grant = grants.issue({ controllerId, label: "desktop workspace", ttlMs: 60_000 });
  const leafGateway = await startGateway(leaf.backend, {
    nodeHooks: {
      isPortalOriginAllowed: () => false,
      noteControllerContact: () => undefined,
      authenticateGrant: (value) => grants.authenticate(value)?.expiresAt ?? null,
      onGrantRevoked: (value, close) => grants.onRevoke(value, close),
    },
  });
  const command = await startGateway(
    { invoke: async () => null, commandAccess: registryCommandAccess },
    {
      nodeHooks: {
        isPortalOriginAllowed: () => false,
        noteControllerContact: () => undefined,
        relayTarget: () => ({
          baseUrl: leafGateway.url.href,
          headers: {
            authorization: `Bearer ${leafGateway.token}`,
            [CONTROLLER_HEADER]: "bk_command",
          },
        }),
      },
    },
  );
  return { leafGateway, command, grant };
}

async function refusingProxy(upstreamUrl: URL, mainGate?: Promise<void>) {
  const terminalStreams: Array<{
    body: string;
    closed: boolean;
    query: URLSearchParams;
    drop(): void;
  }> = [];
  const invokes: string[] = [];
  let upgrades = 0;
  const proxy: Server = createServer((request, response) => {
    const target = new URL(request.url ?? "/", upstreamUrl);
    const controller = new AbortController();
    response.on("close", () => controller.abort());
    void (async () => {
      try {
        const terminalStream = target.searchParams.has("includeEventsExact")
          ? {
              body: "",
              closed: false,
              query: target.searchParams,
              drop: () => response.destroy(),
            }
          : null;
        if (terminalStream) {
          terminalStreams.push(terminalStream);
          response.on("close", () => (terminalStream.closed = true));
        } else if (target.pathname.endsWith("/__orkestrator/events")) {
          await mainGate;
        }
        // Commands go through too: the in-place filter change is one.
        let body: string | undefined;
        if (request.method === "POST") {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(chunk as Buffer);
          body = Buffer.concat(chunks).toString();
          invokes.push(String((JSON.parse(body) as { command?: unknown }).command));
        }
        const upstream = await Bun.fetch(target, {
          method: request.method,
          headers: {
            authorization: String(request.headers.authorization ?? ""),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body }),
          signal: controller.signal,
        });
        response.writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
        });
        if (!upstream.body) return void response.end();
        const upstreamBody = Readable.fromWeb(upstream.body as never).on("error", () =>
          response.destroy(),
        );
        if (!terminalStream) {
          upstreamBody.pipe(response);
          return;
        }
        const capture = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            terminalStream.body += chunk.toString();
            done(null, chunk);
          },
        });
        upstreamBody.pipe(capture).pipe(response);
      } catch {
        response.destroy();
      }
    })();
  });
  proxy.on("upgrade", (_request, socket) => {
    upgrades += 1;
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections();
        proxy.close(() => resolve());
      }),
  );
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("No address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    upgrades: () => upgrades,
    terminalStreams: () => terminalStreams,
    invokes: () => invokes,
  };
}

describe("shown terminals' output from a leaf workspace", () => {
  test("arrives on the shown terminal's socket channel, in order, and nothing else does", async () => {
    const leaf = leafBackend();
    const { gateway, url, token } = await startGateway(leaf.backend);
    const { client, received } = listeningClient(url.origin, token);

    client.setTerminalOutputSessions([SHOWN]);
    await waitForTerminalPath(client, SHOWN);
    expect(client.terminalSocketStats()?.outputChannels).toBe(1);
    expect(client.terminalOutputStats()).toMatchObject({ onSocket: 1, onStream: 0 });
    // Warming a different terminal creates an input-only channel on this socket.
    await client.invoke("get_terminal_output_snapshot", { sessionId: HIDDEN });
    await waitUntil(
      () => client.terminalSocketStats()?.readyChannels === 2,
      "The input-only channel did not subscribe",
    );

    await emitBothAndMark(gateway, received, ["a", "b", "c"], "first");
    expect(output(received, SHOWN)).toEqual([
      { text: "a", generation: 1, revision: 1 },
      { text: "b", generation: 1, revision: 2 },
      { text: "c", generation: 1, revision: 3 },
    ]);
    expect(output(received, HIDDEN)).toEqual([]);

    // Hidden: its output stops reaching main altogether.
    client.setTerminalOutputSessions([]);
    await waitUntil(
      () => client.terminalSocketStats()?.outputChannels === 0,
      "The channel kept carrying output",
    );
    gateway.emit(`terminal-output-${SHOWN}`, { text: "while hidden", generation: 1, revision: 4 });
    leaf.revisions.set(SHOWN, 4);
    gateway.emit("environment-changed", { id: "hidden" });
    await waitUntil(
      () =>
        received.some(
          ({ event, payload }) =>
            event === "environment-changed" && (payload as { id?: string }).id === "hidden",
        ),
      "No marker",
    );
    expect(output(received, SHOWN)).toHaveLength(3);

    // Shown again: a fresh channel; the renderer reads the snapshot (revision 4)
    // after this readiness, and live output continues after it.
    client.setTerminalOutputSessions([SHOWN]);
    await waitForTerminalPath(client, SHOWN);
    gateway.emit(`terminal-output-${SHOWN}`, { text: "d", generation: 1, revision: 5 });
    await waitUntil(() => output(received, SHOWN).length === 4, "No output after showing again");
    expect(output(received, SHOWN).at(-1)).toEqual({ text: "d", generation: 1, revision: 5 });
    expect(output(received, HIDDEN)).toEqual([]);
  });

  test("a retained replay exceeding the channel queue recovers via a fresh snapshot boundary", async () => {
    const leaf = leafBackend();
    const { gateway, url, token } = await startGateway(leaf.backend);
    const { client, received } = listeningClient(url.origin, token);
    client.setTerminalOutputSessions([SHOWN]);
    await waitForTerminalPath(client, SHOWN);
    await emitBothAndMark(gateway, received, ["initial"], "before-replay");

    leaf.revisions.set(SHOWN, 4);
    leaf.deltas.set(
      SHOWN,
      [2, 3, 4].map((revision) => ({ revision, text: "x".repeat(200 * 1024) })),
    );
    client.retarget(url.href, token, { preserveCursor: true });
    await waitUntil(
      () => (client.terminalOutputStats()?.reconciles ?? 0) >= 2,
      "The oversized replay did not recover through a snapshot",
    );
    expect(leaf.snapshots.map(({ sinceRevision }) => sinceRevision)).toEqual([
      undefined,
      1,
      undefined,
    ]);
    gateway.emit(`terminal-output-${SHOWN}`, { text: "after replay", generation: 1, revision: 5 });
    await waitUntil(() => output(received, SHOWN).length === 2, "No output after oversized replay");
    expect(output(received, SHOWN).at(-1)).toEqual({
      text: "after replay",
      generation: 1,
      revision: 5,
    });
  });

  test("through a command node's relay, the relayed bytes leave out terminals not shown", async () => {
    const { leafGateway, command, grant } = await startRelayedLeaf();
    const baseUrl = `${command.url.origin}/__orkestrator/nodes/${LEAF_NODE}`;
    const { client, received } = listeningClient(baseUrl, command.token, {
      relayGrant: grant.token,
    });

    client.setTerminalOutputSessions([SHOWN]);
    await waitForTerminalPath(client, SHOWN);
    expect(client.terminalOutputStats()).toMatchObject({ onSocket: 1 });
    await client.invoke("get_terminal_output_snapshot", { sessionId: HIDDEN });
    await waitUntil(
      () => client.terminalSocketStats()?.readyChannels === 2,
      "The input-only channel did not subscribe through the relay",
    );
    await emitBothAndMark(leafGateway.gateway, received, ["x", "y"], "relayed");
    expect(output(received, SHOWN).map((frame) => (frame as { text: string }).text)).toEqual([
      "x",
      "y",
    ]);
    expect(output(received, HIDDEN)).toEqual([]);
  });

  test("a route that refuses the socket carries just the shown terminals on a filtered stream", async () => {
    const leaf = leafBackend();
    const { gateway, url, token } = await startGateway(leaf.backend);
    const proxy = await refusingProxy(url);
    const { client, received } = listeningClient(proxy.origin, token);

    client.setTerminalOutputSessions([SHOWN]);
    await waitForTerminalPath(client, SHOWN);
    expect(proxy.upgrades()).toBe(1);
    expect(client.terminalOutputStats()).toMatchObject({ onStream: 1, streamOpen: true });
    expect(proxy.terminalStreams()).toHaveLength(1);

    await emitBothAndMark(gateway, received, ["p", "q"], "fallback");
    expect(output(received, SHOWN)).toEqual([
      { text: "p", generation: 1, revision: 1 },
      { text: "q", generation: 1, revision: 2 },
    ]);
    expect(output(received, HIDDEN)).toEqual([]);
  });

  test.each(["direct", "relayed"] as const)(
    "a second terminal joins the %s leaf's fallback in place and receives output after it reopens",
    async (path) => {
      const direct = path === "direct" ? await startGateway(leafBackend().backend) : undefined;
      const relay = direct ? undefined : await startRelayedLeaf();
      const { gateway, url, token } = direct ?? relay!.leafGateway;
      const proxy = await refusingProxy(relay?.command.url ?? url);
      const { client, received } = relay
        ? listeningClient(`${proxy.origin}/__orkestrator/nodes/${LEAF_NODE}`, relay.command.token, {
            relayGrant: relay.grant.token,
          })
        : listeningClient(proxy.origin, token);

      client.setTerminalOutputSessions([SHOWN]);
      await waitForTerminalPath(client, SHOWN);
      await waitUntil(
        () => proxy.terminalStreams()[0]?.body.includes("gateway.terminal-stream") === true,
        "The leaf did not name its terminal stream",
      );
      const reconcilesOf = (sessionId: string) =>
        received.filter(
          ({ event, payload }) =>
            event === `terminal-output-${sessionId}` &&
            (payload as { desynced?: boolean }).desynced === true,
        ).length;
      const shownReconciles = reconcilesOf(SHOWN);

      client.setTerminalOutputSessions([SHOWN, HIDDEN]);
      await waitForTerminalPath(client, HIDDEN);
      expect(proxy.invokes()).toEqual(["set_terminal_stream_events"]);
      expect(proxy.terminalStreams()).toHaveLength(1);
      expect(client.terminalOutputStats()).toMatchObject({
        onStream: 2,
        streamOpens: 1,
        filterUpdates: 1,
      });
      // The terminal the stream already carried lost nothing and reads no snapshot.
      expect(reconcilesOf(SHOWN)).toBe(shownReconciles);
      expect(reconcilesOf(HIDDEN)).toBe(1);

      gateway.emit(`terminal-output-${HIDDEN}`, { text: "joined", generation: 1, revision: 1 });
      await waitUntil(() => output(received, HIDDEN).length === 1, "The joined terminal's output");
      expect(output(received, HIDDEN)).toEqual([{ text: "joined", generation: 1, revision: 1 }]);

      const original = proxy.terminalStreams()[0]!;
      original.drop();
      await waitUntil(
        () =>
          original.closed &&
          reconcilesOf(SHOWN) === shownReconciles + 1 &&
          reconcilesOf(HIDDEN) === 2,
        "Both terminals did not reconcile after the stream reopened",
      );
      const streams = proxy.terminalStreams();
      expect(streams).toHaveLength(2);
      const replacement = streams[1]!;
      expect(replacement.closed).toBe(false);
      expect(replacement.query.get("includeEventsExact")).toBe("1");
      expect(replacement.query.get("includeEvents")?.split(",").sort()).toEqual([
        `terminal-output-${SHOWN}`,
        `terminal-output-${HIDDEN}`,
      ]);
      gateway.emit(`terminal-output-${SHOWN}`, {
        text: "first after reopen",
        generation: 1,
        revision: 1,
      });
      gateway.emit(`terminal-output-${HIDDEN}`, {
        text: "second after reopen",
        generation: 1,
        revision: 2,
      });
      await waitUntil(
        () => output(received, SHOWN).length === 1 && output(received, HIDDEN).length === 2,
        "Both terminals did not receive live output after reconnecting",
      );
      expect(output(received, SHOWN)).toEqual([
        { text: "first after reopen", generation: 1, revision: 1 },
      ]);
      expect(output(received, HIDDEN).at(-1)).toEqual({
        text: "second after reopen",
        generation: 1,
        revision: 2,
      });
    },
  );

  test("through a refusing relay the raw fallback stream is exact and terminal-only", async () => {
    const { leafGateway, command, grant } = await startRelayedLeaf();
    const mainGate = Promise.withResolvers<void>();
    cleanups.push(() => mainGate.resolve());
    const proxy = await refusingProxy(command.url, mainGate.promise);
    const { client, received } = listeningClient(
      `${proxy.origin}/__orkestrator/nodes/${LEAF_NODE}`,
      command.token,
      { relayGrant: grant.token },
    );
    client.setTerminalOutputSessions([SHOWN]);
    await waitForTerminalPath(client, SHOWN);
    expect(proxy.upgrades()).toBe(1);
    expect(received.some(({ event }) => event === NATIVE_EVENT_STREAM_CONNECTED_EVENT)).toBe(false);

    mainGate.resolve();
    await emitBothAndMark(leafGateway.gateway, received, ["one", "two"], "relay-fallback");
    const [stream] = proxy.terminalStreams();
    expect(stream?.query.get("excludeEvents")).toBe("terminal-output-");
    expect(stream?.body).toContain(`"event":"terminal-output-${SHOWN}"`);
    expect(stream?.body).not.toContain(`terminal-output-${HIDDEN}`);
    expect(stream?.body).not.toContain("gateway.connected");
    expect(stream?.body).not.toContain("id:");
  });

  test("a suspended fallback reopens only on the retargeted route and credential", async () => {
    const leaf = leafBackend();
    const first = await startGateway(leaf.backend);
    const second = await startGateway(leaf.backend);
    const oldProxy = await refusingProxy(first.url);
    const newProxy = await refusingProxy(second.url);
    const { client, received } = listeningClient(oldProxy.origin, first.token);

    client.setTerminalOutputSessions([SHOWN]);
    await waitForTerminalPath(client, SHOWN);
    client.suspend();
    await waitUntil(
      () => oldProxy.terminalStreams()[0]?.closed === true,
      "Suspension did not close the fallback",
    );
    expect(oldProxy.terminalStreams()).toHaveLength(1);
    received.length = 0;
    client.retarget(newProxy.origin, second.token, { preserveCursor: false });
    await waitUntil(
      () => client.terminalOutputStats()?.streamOpen === true,
      "The fallback did not reopen on the new route",
    );
    await emitBothAndMark(second.gateway, received, ["retargeted"], "retargeted");
    expect(oldProxy.terminalStreams()).toHaveLength(1);
    expect(newProxy.terminalStreams()).toHaveLength(1);
    expect(output(received, SHOWN)).toEqual([{ text: "retargeted", generation: 1, revision: 1 }]);
  });
});
