/**
 * Runs inside Electron's own Node (`ELECTRON_RUN_AS_NODE=1`), bundled by
 * `remote-gateway-keepalive-probe.ts`: counts the TCP connections two requests
 * separated by an idle pause open, once with `fetch`'s default dispatcher and
 * once with the remote-gateway pool. Prints one JSON line; no content.
 */
import { createServer, type Socket } from "node:net";

import {
  closeRemoteGatewayDispatcher,
  remoteGatewayDispatcher,
  REMOTE_GATEWAY_KEEP_ALIVE_MS,
} from "../electron/remote-gateway-dispatcher.js";

const idleMs = Number(process.argv[2] ?? "10000");
const RESPONSE =
  "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\n\r\n" + '{"ok":true}';

/**
 * A server like Tailscale Serve in front of a gateway: it keeps idle
 * connections open (the probe never closes one) and, like Go's HTTP server,
 * sends no `Keep-Alive: timeout` hint, so the client's own idle limit decides.
 * Node's HTTP server would announce its timeout, which undici honours.
 */
function startServer(onConnection: () => void) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    onConnection();
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("latin1");
      while (pending.includes("\r\n\r\n")) {
        pending = pending.slice(pending.indexOf("\r\n\r\n") + 4);
        socket.write(RESPONSE);
      }
    });
  });
  return {
    server,
    close: () => {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function connectionsFor(mode: "default" | "pool"): Promise<number> {
  let connections = 0;
  const { server, close } = startServer(() => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No address");
  const url = `http://127.0.0.1:${address.port}/__orkestrator/status`;
  const dispatcher = mode === "pool" ? remoteGatewayDispatcher() : undefined;
  if (mode === "pool" && !dispatcher) throw new Error("No keep-alive pool in this runtime");
  const init = (dispatcher ? { dispatcher } : {}) as RequestInit;
  await (await fetch(url, init)).text();
  await new Promise((resolve) => setTimeout(resolve, idleMs));
  await (await fetch(url, init)).text();
  await close();
  return connections;
}

const [defaultConnections, poolConnections] = await Promise.all([
  connectionsFor("default"),
  connectionsFor("pool"),
]);
await closeRemoteGatewayDispatcher();
console.log(
  JSON.stringify({
    electron: process.versions.electron ?? null,
    node: process.versions.node,
    undici: process.versions.undici ?? null,
    idleMs,
    poolKeepAliveMs: REMOTE_GATEWAY_KEEP_ALIVE_MS,
    connections: { default: defaultConnections, pool: poolConnections },
  }),
);
