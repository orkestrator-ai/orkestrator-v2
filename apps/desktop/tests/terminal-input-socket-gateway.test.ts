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
import { parseBackendId } from "@orkestrator/protocol/federation";
import { TERMINAL_INPUT_RESUME_COMMAND } from "@orkestrator/protocol/terminal-input-sequencer";
import {
  TERMINAL_WEBSOCKET_BINARY_HEADER_BYTES,
  TERMINAL_WEBSOCKET_MAX_BINARY_BYTES,
  TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_BYTES_PER_SESSION,
  TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS_PER_SESSION,
} from "@orkestrator/protocol/terminal-websocket";

import { ClientGrantService } from "../../backend/src/core/nodes/client-grants";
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
    if (command === "terminal_write" || command === "local_terminal_write") {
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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

function client(
  baseUrl: string,
  token: string,
  options?: ConstructorParameters<typeof BackendHttpClient>[2],
) {
  const backendClient = new BackendHttpClient(baseUrl, token, {
    terminalWebSocket: { heartbeatIntervalMs: 0 },
    ...options,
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
  command = "terminal_write",
) {
  await backendClient
    .invoke("get_terminal_output_snapshot", { sessionId: SESSION })
    .catch(() => undefined);
  await waitUntil(
    () => backendClient.terminalSocketStats()?.readyChannels === 1,
    "The terminal channel did not open",
  );
  const typed = keys.map((data) => backendClient.invoke(command, { sessionId: SESSION, data }));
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
    cleanups.push(leaf.release);
    await typePipelined(client(gateway.url.origin, gateway.token), leaf);
  });

  test("worktree input pipelines on a leaf and uses HTTP on the local client", async () => {
    const leaf = leafBackend();
    const gateway = await startGateway(leaf.backend);
    cleanups.push(leaf.release);
    await typePipelined(client(gateway.url.origin, gateway.token), leaf, "local_terminal_write");
    const local = client(gateway.url.origin, gateway.token, { terminalWebSocket: false });
    await local.invoke("local_terminal_write", { sessionId: SESSION, data: "local" });
    expect(leaf.writes.at(-1)).toBe("local");
    expect(local.terminalSocketStats()).toBeNull();
  });

  test("sends an over-window burst once and in order and preserves a BOM at frame boundaries", async () => {
    const leaf = leafBackend();
    const gateway = await startGateway(leaf.backend);
    cleanups.push(leaf.release);
    const backend = client(gateway.url.origin, gateway.token);
    await backend.invoke("get_terminal_output_snapshot", { sessionId: SESSION });
    await waitUntil(() => backend.terminalSocketStats()?.readyChannels === 1, "No channel");
    const data = Array.from({ length: 316 }, (_, index) => keys[index % keys.length]!);
    const results = Promise.all(
      data.map((key) => backend.invoke("terminal_write", { sessionId: SESSION, data: key })),
    );
    void results.catch(() => undefined);
    const limit = TERMINAL_WEBSOCKET_MAX_PENDING_OPERATIONS_PER_SESSION;
    await waitUntil(
      () => backend.terminalSocketStats()?.framesSent === limit,
      "Socket window not filled",
    );
    expect(backend.terminalSocketStats()?.pendingOperations).toBe(limit);
    leaf.release();
    await results;
    expect(leaf.writes.join("")).toBe(data.join(""));
    const burstFrames = backend.terminalSocketStats()!.framesSent;
    expect(burstFrames).toBeLessThan(data.length);

    const chunkSize = TERMINAL_WEBSOCKET_MAX_BINARY_BYTES - TERMINAL_WEBSOCKET_BINARY_HEADER_BYTES;
    const text = "\uFEFF" + "x".repeat(chunkSize - 3) + "\uFEFFnext";
    await backend.invoke("terminal_write", { sessionId: SESSION, data: text });
    expect(leaf.writes.slice(-2)).toEqual([text.slice(0, -5), "\uFEFFnext"]);
    expect(backend.terminalSocketStats()?.framesSent).toBe(burstFrames + 2);
  });

  test("a paste fills the per-terminal byte window without dropping the next key", async () => {
    const leaf = leafBackend();
    const gateway = await startGateway(leaf.backend);
    cleanups.push(leaf.release);
    const backend = client(gateway.url.origin, gateway.token);
    await backend.invoke("get_terminal_output_snapshot", { sessionId: SESSION });
    await waitUntil(() => backend.terminalSocketStats()?.readyChannels === 1, "No channel");
    const byteLimit = TERMINAL_WEBSOCKET_MAX_PENDING_OPERATION_BYTES_PER_SESSION;
    const paste = "p".repeat(byteLimit);
    const writes = Promise.all([
      backend.invoke("terminal_write", { sessionId: SESSION, data: paste }),
      backend.invoke("terminal_write", { sessionId: SESSION, data: "after" }),
    ]);
    void writes.catch(() => undefined);
    await waitUntil(
      () => backend.terminalSocketStats()?.pendingOperationBytes === byteLimit,
      "Socket byte window not filled",
    );
    leaf.release();
    await writes;
    expect(leaf.writes.join("")).toBe(paste + "after");
    const maxPayload = TERMINAL_WEBSOCKET_MAX_BINARY_BYTES - TERMINAL_WEBSOCKET_BINARY_HEADER_BYTES;
    expect(backend.terminalSocketStats()?.framesSent).toBe(Math.ceil(byteLimit / maxPayload));
  });

  test("renews a relayed workspace socket and revokes its queued writes at the leaf", async () => {
    const leaf = leafBackend();
    const grants = new ClientGrantService();
    const controllerId = parseBackendId("bk_command");
    const issue = () => grants.issue({ controllerId, label: "desktop workspace", ttlMs: 30_000 });
    const first = issue();
    const leafGateway = await startGateway(leaf.backend, {
      nodeHooks: {
        isPortalOriginAllowed: () => false,
        noteControllerContact: () => undefined,
        authenticateGrant: (token) => grants.authenticate(token)?.expiresAt ?? null,
        onGrantRevoked: (token, close) => grants.onRevoke(token, close),
      },
    });
    cleanups.push(leaf.release);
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
    let refusals = 0;
    const relayed = client(baseUrl, command.token, {
      relayGrant: first.token,
      onCredentialRefused: () => {
        refusals += 1;
      },
    });
    await relayed.invoke("get_terminal_output_snapshot", { sessionId: SESSION });
    await waitUntil(() => relayed.terminalSocketStats()?.readyChannels === 1, "No relay channel");
    expect(
      grants.renew({ grantId: first.grant.grantId, controllerId, ttlMs: 60_000 })?.expiresAt,
    ).toBeGreaterThan(first.grant.expiresAt);
    relayed.retarget(baseUrl, command.token, { preserveCursor: true, relayGrant: first.token });
    expect(relayed.terminalSocketStats()?.readyChannels).toBe(1);
    const pending = ["a", "b", "c"].map((data) =>
      relayed.invoke("terminal_write", { sessionId: SESSION, data }),
    );
    const results = Promise.allSettled(pending);
    await waitUntil(
      () => leaf.writes.length === 1 && relayed.terminalSocketStats()?.framesSent === 3,
      "Writes did not pipeline",
    );
    const metricsUrl = new URL("/__orkestrator/metrics", leafGateway.url);
    const deadline = Date.now() + 5_000;
    for (;;) {
      const response = await fetch(metricsUrl, {
        headers: { authorization: `Bearer ${leafGateway.token}` },
      });
      const metrics = (await response.json()) as { terminalWebSocket: { receivedFrames: number } };
      // The leaf has received subscribe plus all three input frames.
      if (metrics.terminalWebSocket.receivedFrames >= 4) break;
      if (Date.now() >= deadline) throw new Error("The leaf did not receive the pending inputs");
    }
    expect(grants.revoke(first.grant.grantId, controllerId)).toBe(true);
    expect((await results).map(({ status }) => status)).toEqual([
      "rejected",
      "rejected",
      "rejected",
    ]);
    expect(refusals).toBe(1);
    expect(relayed.terminalSocketStats()?.readySockets).toBe(0);

    const replacement = issue();
    relayed.retarget(baseUrl, command.token, {
      preserveCursor: true,
      relayGrant: replacement.token,
    });
    await relayed.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: SESSION });
    await relayed.invoke("get_terminal_output_snapshot", { sessionId: SESSION });
    await waitUntil(
      () => relayed.terminalSocketStats()?.readyChannels === 1,
      "No replacement channel",
    );
    leaf.release();
    await relayed.invoke("terminal_write", { sessionId: SESSION, data: "d" });
    expect(leaf.writes).toEqual(["a", "d"]);
  });

  test("falls back to HTTP, once and in order, when the upgrade is refused", async () => {
    const writes: string[] = [];
    const hold = deferred();
    let upgrades = 0;
    const server: Server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", async () => {
        const { command, args } = JSON.parse(body || "{}") as {
          command?: string;
          args?: { data?: string };
        };
        if (command === "terminal_write") {
          writes.push(String(args?.data));
          if (writes.length === 1) await hold.promise;
        }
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
    cleanups.push(hold.resolve);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No address");
    const backendClient = client(`http://127.0.0.1:${address.port}`, "token");

    await backendClient.invoke("get_terminal_output_snapshot", { sessionId: SESSION });
    await waitUntil(
      () => backendClient.terminalSocketStats()?.fallbackActive === true,
      "The refusal was not noticed",
    );
    const first = backendClient.invoke("terminal_write", { sessionId: SESSION, data: "first" });
    void first.catch(() => undefined);
    await waitUntil(() => writes.length === 1, "First HTTP write did not start");
    const terminal = backendClient as unknown as {
      terminalInput: { getStats(): { queuedBytes: number } };
    };
    const tail = Promise.all(
      keys.map((data) => backendClient.invoke("terminal_write", { sessionId: SESSION, data })),
    );
    void tail.catch(() => undefined);
    await waitUntil(
      () => terminal.terminalInput.getStats().queuedBytes === 5 + keys.length,
      "HTTP suffix did not join the batcher",
    );
    hold.resolve();
    await Promise.all([first, tail]);
    expect(writes).toEqual(["first", keys.join("")]);
    expect(upgrades).toBe(1);
    expect(backendClient.terminalSocketStats()?.framesSent).toBe(0);
  });

  test("drains a retired socket, batches input on HTTP and switches back after the batch drains", async () => {
    const firstGate = deferred();
    const httpGate = deferred();
    const writes: string[] = [];
    const leaf = leafBackend();
    const gateway = await startGateway({
      ...leaf.backend,
      invoke: async (command, args) => {
        if (command !== "terminal_write") return leaf.backend.invoke(command, args);
        const data = String(args.data);
        writes.push(data);
        if (data === "a") await firstGate.promise;
        if (data === "b") {
          await httpGate.promise;
          writes.push("b-finished");
        }
        return { delivered: true };
      },
    });
    cleanups.push(firstGate.resolve, httpGate.resolve);
    const backend = client(gateway.url.origin, gateway.token);
    await backend.invoke("get_terminal_output_snapshot", { sessionId: SESSION });
    await waitUntil(() => backend.terminalSocketStats()?.readyChannels === 1, "No initial channel");
    const type = (data: string) => {
      const result = backend.invoke("terminal_write", { sessionId: SESSION, data });
      void result.catch(() => undefined);
      return result;
    };
    const first = type("a");
    await waitUntil(() => writes.length === 1, "First socket write did not start");

    // Retarget the client while the old connection still has an accepted write.
    // A different URL to the same gateway retires the old socket.
    backend.retarget(gateway.url.origin + "/", gateway.token, { preserveCursor: true });
    const fallback = type("b");
    await waitUntil(
      () => backend.terminalSocketStats()?.readyChannels === 2,
      "No replacement channel",
    );
    expect(writes).toEqual(["a"]);
    firstGate.resolve();
    await first;
    await waitUntil(() => writes.length === 2, "HTTP write did not start");
    const suffix = [type("c"), type("d")];
    httpGate.resolve();
    await Promise.all([fallback, ...suffix]);
    await type("e");
    expect(writes).toEqual(["a", "b", "b-finished", "c", "d", "e"]);
    expect(backend.terminalSocketStats()?.framesSent).toBe(4);
  });

  test("a failed write cancels its callers while detach waits for the accepted suffix", async () => {
    const failFirst = deferred();
    const releaseSuffix = deferred();
    const calls: string[] = [];
    const leaf = leafBackend();
    const gateway = await startGateway({
      ...leaf.backend,
      invoke: async (command, args) => {
        if (command === "detach_terminal") {
          calls.push("detach");
          return null;
        }
        if (command !== "terminal_write") return leaf.backend.invoke(command, args);
        const data = String(args.data);
        calls.push(data);
        if (data === "fail") {
          await failFirst.promise;
          return { delivered: false };
        }
        await releaseSuffix.promise;
        return { delivered: true };
      },
    });
    cleanups.push(failFirst.resolve, releaseSuffix.resolve);
    const backend = client(gateway.url.origin, gateway.token);
    await backend.invoke("get_terminal_output_snapshot", { sessionId: SESSION });
    await waitUntil(() => backend.terminalSocketStats()?.readyChannels === 1, "No channel");
    const results = Promise.allSettled(
      ["fail", "suffix"].map((data) =>
        backend.invoke("terminal_write", { sessionId: SESSION, data }),
      ),
    );
    await waitUntil(() => backend.terminalSocketStats()?.framesSent === 2, "Suffix was not sent");
    failFirst.resolve();
    expect((await results).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    const close = backend.invoke("detach_terminal", { sessionId: SESSION });
    void close.catch(() => undefined);
    await waitUntil(() => calls.includes("suffix"), "Suffix did not start");
    expect(calls).toEqual(["fail", "suffix"]);
    expect(backend.terminalSocketStats()?.pendingOperations).toBe(1);
    releaseSuffix.resolve();
    await close;
    expect(calls).toEqual(["fail", "suffix", "detach"]);
    expect(backend.terminalSocketStats()?.channels).toBe(0);
  });
});
