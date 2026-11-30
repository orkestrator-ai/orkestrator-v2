/**
 * A leaf workspace's terminal input from Electron main's client, against real
 * gateways: the leaf directly, a command node's relay to it, and a server
 * that refuses the terminal WebSocket upgrade.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { CONTROLLER_HEADER } from "@orkestrator/protocol/command-nodes";

import { registryCommandAccess } from "../../backend/src/core/nodes/workspace-grant-test-support";
import { OrkestratorGateway } from "../../backend/src/gateway";
import { BackendHttpClient } from "../electron/backend-process";

const SESSION = "leaf-terminal";
const LEAF_NODE = "bk_leaf";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A terminal backend whose writes wait until the test opens the gate. */
function leafBackend() {
  const writes: string[] = [];
  let open = false;
  const waiting: Array<() => void> = [];
  const invoke = async (command: string, args: Record<string, unknown>) => {
    if (command === "get_terminal_session") return { id: args.sessionId, running: true };
    if (command === "get_terminal_output_snapshot") {
      return { output: "", generation: 1, revision: 0, truncated: false };
    }
    if (command === "terminal_write") {
      writes.push(String(args.data));
      if (!open) await new Promise<void>((resolve) => waiting.push(resolve));
      return { delivered: true };
    }
    return null;
  };
  return {
    backend: { invoke, commandAccess: registryCommandAccess },
    writes,
    release() {
      open = true;
      for (const resolve of waiting.splice(0)) resolve();
    },
  };
}

async function startGateway(
  backend: ConstructorParameters<typeof OrkestratorGateway>[0]["backend"],
  options: Partial<ConstructorParameters<typeof OrkestratorGateway>[0]> = {},
) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "ork-desktop-terminal-socket-"));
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
  return { url: new URL(info.url), token };
}

function client(baseUrl: string, token: string) {
  const backendClient = new BackendHttpClient(baseUrl, token, {
    terminalWebSocket: { heartbeatIntervalMs: 0 },
  });
  cleanups.push(() => backendClient.stopListening());
  return backendClient;
}

async function waitUntil(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const keys = Array.from({ length: 40 }, (_, index) => String.fromCharCode(97 + (index % 26)));

/**
 * Opens the terminal's channel, types every key without waiting, and checks
 * that all of them were on the socket before the leaf answered any.
 */
async function typePipelined(
  backendClient: BackendHttpClient,
  leaf: ReturnType<typeof leafBackend>,
) {
  await backendClient
    .invoke("get_terminal_output_snapshot", { sessionId: SESSION })
    .catch(() => undefined);
  await waitUntil(
    () => backendClient.terminalSocketStats()?.readyChannels === 1,
    "The terminal channel did not open",
  );
  const typed = keys.map((data) =>
    backendClient.invoke("terminal_write", { sessionId: SESSION, data }),
  );
  // The leaf holds its first write; every key still reaches the socket.
  await waitUntil(
    () => backendClient.terminalSocketStats()?.framesSent === keys.length,
    "Input waited for results",
  );
  expect(leaf.writes.length).toBeLessThanOrEqual(1);
  leaf.release();
  await Promise.all(typed);
  expect(leaf.writes).toEqual(keys);
}

describe("leaf terminal input from Electron main", () => {
  test("goes over the leaf's terminal WebSocket without waiting for each result", async () => {
    const leaf = leafBackend();
    const gateway = await startGateway(leaf.backend);
    await typePipelined(client(gateway.url.origin, gateway.token), leaf);
  });

  test("goes over the WebSocket relayed by the command node", async () => {
    const leaf = leafBackend();
    const leafGateway = await startGateway(leaf.backend);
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
    const relayed = client(`${command.url.origin}/__orkestrator/nodes/${LEAF_NODE}`, command.token);
    await typePipelined(relayed, leaf);
  });

  test("falls back to HTTP, once and in order, when the upgrade is refused", async () => {
    const writes: string[] = [];
    let upgrades = 0;
    const server: Server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const { command, args } = JSON.parse(body || "{}") as {
          command?: string;
          args?: { data?: string };
        };
        if (command === "terminal_write") writes.push(String(args?.data));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ result: { delivered: true } }));
      });
    });
    server.on("upgrade", (_request, socket) => {
      upgrades += 1;
      socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No address");
    const backendClient = client(`http://127.0.0.1:${address.port}`, "token");

    await backendClient.invoke("get_terminal_output_snapshot", { sessionId: SESSION });
    await waitUntil(
      () => backendClient.terminalSocketStats()?.fallbackActive === true,
      "The refusal was not noticed",
    );
    await Promise.all(
      keys.map((data) => backendClient.invoke("terminal_write", { sessionId: SESSION, data })),
    );
    expect(writes.join("")).toBe(keys.join(""));
    expect(upgrades).toBe(1);
    expect(backendClient.terminalSocketStats()?.framesSent).toBe(0);
  });
});
