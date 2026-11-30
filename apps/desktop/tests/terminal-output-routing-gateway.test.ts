/**
 * Shown terminals' output for a leaf workspace, through Electron main's
 * client, against real gateways: the leaf directly, a command node's relay
 * to it, and a proxy that refuses the terminal WebSocket upgrade. Only the
 * terminals a window shows reach main, in order, and never on the main
 * event stream.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { CONTROLLER_HEADER } from "@orkestrator/protocol/command-nodes";
import { parseBackendId } from "@orkestrator/protocol/federation";

import { ClientGrantService } from "../../backend/src/core/nodes/client-grants";
import { registryCommandAccess } from "../../backend/src/core/nodes/workspace-grant-test-support";
import { OrkestratorGateway } from "../../backend/src/gateway";
import { BackendHttpClient } from "../electron/backend-process";

const SHOWN = "shown-terminal";
const HIDDEN = "hidden-terminal";
const LEAF_NODE = "bk_leaf";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A leaf whose terminals are all running, at generation 1 and the revision the test says. */
function leafBackend() {
  const revisions = new Map<string, number>();
  const invoke = async (command: string, args: Record<string, unknown>) => {
    if (command === "get_terminal_session") return { id: args.sessionId, running: true };
    if (command === "get_terminal_output_snapshot") {
      return {
        output: "",
        generation: 1,
        revision: revisions.get(String(args.sessionId)) ?? 0,
        truncated: false,
      };
    }
    return null;
  };
  return { backend: { invoke, commandAccess: registryCommandAccess }, revisions };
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
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const output = (received: Received, sessionId: string) =>
  received
    .filter(({ event }) => event === `terminal-output-${sessionId}`)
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

describe("shown terminals' output from a leaf workspace", () => {
  test("arrives on the shown terminal's socket channel, in order, and nothing else does", async () => {
    const leaf = leafBackend();
    const { gateway, url, token } = await startGateway(leaf.backend);
    const { client, received } = listeningClient(url.origin, token);

    client.setTerminalOutputSessions([SHOWN]);
    await client.terminalOutputReady(SHOWN);
    expect(client.terminalSocketStats()?.outputChannels).toBe(1);
    expect(client.terminalOutputStats()).toMatchObject({ onSocket: 1, onStream: 0 });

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
    await client.terminalOutputReady(SHOWN);
    gateway.emit(`terminal-output-${SHOWN}`, { text: "d", generation: 1, revision: 5 });
    await waitUntil(() => output(received, SHOWN).length === 4, "No output after showing again");
    expect(output(received, SHOWN).at(-1)).toEqual({ text: "d", generation: 1, revision: 5 });
    expect(output(received, HIDDEN)).toEqual([]);
  });

  test("through a command node's relay, the relayed bytes leave out terminals not shown", async () => {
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
    const baseUrl = `${command.url.origin}/__orkestrator/nodes/${LEAF_NODE}`;
    const { client, received } = listeningClient(baseUrl, command.token, {
      relayGrant: grant.token,
    });

    client.setTerminalOutputSessions([SHOWN]);
    await client.terminalOutputReady(SHOWN);
    expect(client.terminalOutputStats()).toMatchObject({ onSocket: 1 });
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
    // An older relay: plain HTTP is passed on, the terminal upgrade refused.
    let upgrades = 0;
    const streamFilters: string[] = [];
    const proxy: Server = createServer((request, response) => {
      void (async () => {
        const target = new URL(request.url ?? "/", url);
        if (target.pathname === "/__orkestrator/events") {
          streamFilters.push(target.searchParams.get("includeEvents") ?? "");
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const controller = new AbortController();
        response.on("close", () => controller.abort());
        try {
          const upstream = await fetch(target, {
            method: request.method,
            headers: { authorization: String(request.headers.authorization ?? "") },
            body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
            signal: controller.signal,
          });
          response.writeHead(upstream.status, {
            "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
          });
          if (!upstream.body) return void response.end();
          Readable.fromWeb(upstream.body as never)
            .on("error", () => response.destroy())
            .pipe(response);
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
    const { client, received } = listeningClient(`http://127.0.0.1:${address.port}`, token);

    client.setTerminalOutputSessions([SHOWN]);
    await client.terminalOutputReady(SHOWN);
    expect(upgrades).toBe(1);
    expect(client.terminalOutputStats()).toMatchObject({ onStream: 1, streamOpen: true });
    expect(streamFilters).toContain(`terminal-output-${SHOWN}`);

    await emitBothAndMark(gateway, received, ["p", "q"], "fallback");
    expect(output(received, SHOWN)).toEqual([
      { text: "p", generation: 1, revision: 1 },
      { text: "q", generation: 1, revision: 2 },
    ]);
    expect(output(received, HIDDEN)).toEqual([]);
  });
});
