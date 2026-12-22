/** `permessage-deflate` on the terminal WebSocket (network-bytes 3001). */
import { describe, expect, mock, test } from "bun:test";
import { constants as zlibConstants, deflateRawSync } from "node:zlib";
import { CONTROLLER_HEADER } from "@orkestrator/protocol/command-nodes";
import {
  decodeTerminalBinaryFrame,
  parseTerminalWebSocketServerControlFrame,
  TERMINAL_WEBSOCKET_MAX_BINARY_BYTES,
  TERMINAL_WEBSOCKET_SUBPROTOCOL,
} from "@orkestrator/protocol/terminal-websocket";
import { connectPreviewWebSocket } from "@orkestrator/protocol/node/preview-websocket";

import { rawWebSocket } from "../scripts/remote-bandwidth-baseline.js";
import { TERMINAL_WEBSOCKET_COMPRESSION_THRESHOLD_BYTES } from "../src/terminal-websocket-server";
import { readGatewayMetrics, startGateway, waitUntil } from "./gateway-test-harness.js";

const OFFER = "permessage-deflate; client_max_window_bits";
const SESSION = "coded";

const backend = {
  invoke: mock(async (command: string, args: Record<string, unknown>) => {
    if (command === "get_terminal_session") return { id: args.sessionId, running: true };
    if (command === "get_terminal_output_snapshot") {
      return { output: "", generation: 1, revision: 0, truncated: false };
    }
    return undefined;
  }),
};

type Info = { url: string; token: string };
type Output = { revision: number; text: string; deflated: boolean };

/** A raw client, so a test sees which messages were deflated on the wire. */
async function open(
  info: Info,
  options: { extensions?: string; path?: string; headers?: string[] } = {},
) {
  const output: Output[] = [];
  let ready = false;
  let subscribed = 0;
  let closed = false;
  const connection = await rawWebSocket(
    Number(new URL(info.url).port),
    (data, binary, deflated) => {
      if (binary) {
        const frame = decodeTerminalBinaryFrame(data);
        const text = new TextDecoder().decode(frame.bytes);
        output.push({ revision: frame.revision, text, deflated });
        return;
      }
      const control = parseTerminalWebSocketServerControlFrame(data.toString("utf8"));
      if (control.type === "ready") ready = true;
      else if (control.type === "subscribed") subscribed += 1;
    },
    () => (closed = true),
    undefined,
    options,
  );
  // A relayed upgrade is authenticated by its headers.
  if (!options.headers) {
    connection.send(JSON.stringify({ type: "authenticate", version: 1, token: info.token }));
  }
  await waitUntil(() => ready, "The socket never became ready");
  connection.send(JSON.stringify({ type: "subscribe", requestId: 1, sessionId: SESSION }));
  await waitUntil(() => subscribed > 0, "The terminal never subscribed");
  return { ...connection, output, closed: () => closed, subscriptions: () => subscribed };
}

const line = (index: number) =>
  `[${index}/999] Compiling packages/module-${index % 40}/index.ts\r\n`;
const burst = (revision: number) =>
  Array.from({ length: 40 }, (_, index) => line(revision * 40 + index)).join("");

type Gateway = Awaited<ReturnType<typeof startGateway>>["gateway"];
function emit(gateway: Gateway, revision: number, text: string) {
  gateway.emit(`terminal-output-${SESSION}`, { text, generation: 1, revision });
}

const socketMetrics = async (info: Info) => (await readGatewayMetrics(info)).terminalWebSocket;

/** The server notices a closed socket a moment after its client does. */
async function untilCompressedOpen(info: Info, count: number) {
  while ((await socketMetrics(info)).compressedOpen !== count) await Bun.sleep(5);
}

/** One deflated client message; its mask key is zero, so the payload is itself. */
function deflatedFrame(opcode: 0x1 | 0x2, payload: Buffer): Buffer {
  const flushed = deflateRawSync(payload, { finishFlush: zlibConstants.Z_SYNC_FLUSH });
  const coded = flushed.subarray(0, flushed.length - 4);
  if (coded.length > 0xffff) throw new Error("Too large for this helper");
  const header = Buffer.alloc(8);
  header[0] = 0xc0 | opcode;
  header[1] = 0x80 | 126;
  header.writeUInt16BE(coded.length, 2);
  return Buffer.concat([header, coded]);
}

describe("terminal WebSocket compression", () => {
  test("a burst arrives deflated and byte for byte the same", async () => {
    const { gateway, info } = await startGateway({ backend });
    const client = await open(info, { extensions: OFFER });
    // No window is kept between messages, on either side.
    expect(client.extensions).toContain("server_no_context_takeover");
    expect(client.extensions).toContain("client_no_context_takeover");
    const before = client.socket.bytesRead;
    const sent = Array.from({ length: 50 }, (_, index) => burst(index + 1));
    sent.forEach((text, index) => emit(gateway, index + 1, text));
    await waitUntil(() => client.output.at(-1)?.revision === 50, "The burst never arrived");
    expect(client.output.map((frame) => frame.text).join("")).toBe(sent.join(""));
    expect(client.output.some((frame) => frame.deflated)).toBe(true);
    const wire = client.socket.bytesRead - before;
    expect(wire).toBeLessThan(Buffer.byteLength(sent.join("")) / 3);
    client.socket.destroy();
  });

  test("a message below the threshold is sent as it is", async () => {
    const { gateway, info } = await startGateway({ backend });
    const client = await open(info, { extensions: OFFER });
    emit(gateway, 1, "k");
    await waitUntil(() => client.output.length === 1, "The echo never arrived");
    expect(client.output).toEqual([{ revision: 1, text: "k", deflated: false }]);
    const large = "x".repeat(TERMINAL_WEBSOCKET_COMPRESSION_THRESHOLD_BYTES);
    emit(gateway, 2, large);
    await waitUntil(() => client.output.length === 2, "The large frame never arrived");
    expect(client.output[1]).toEqual({ revision: 2, text: large, deflated: true });
    client.socket.destroy();
  });

  test("a client's deflated message is read, and one inflating past the bound closes the socket", async () => {
    const { gateway, info } = await startGateway({ backend });
    const client = await open(info, { extensions: OFFER });
    const subscribe = JSON.stringify({ type: "subscribe", requestId: 2, sessionId: "second" });
    client.socket.write(deflatedFrame(0x1, Buffer.from(subscribe)));
    // Only a gateway that inflated the subscription sends this terminal's output.
    await waitUntil(() => client.subscriptions() === 2, "The deflated message was not read");
    gateway.emit("terminal-output-second", { text: "second", generation: 1, revision: 1 });
    await waitUntil(() => client.output.length === 1, "The second terminal sent nothing");
    expect(client.output[0]?.text).toBe("second");

    const received = (await socketMetrics(info)).framedReceivedBytes;
    const bomb = deflatedFrame(0x2, Buffer.alloc(TERMINAL_WEBSOCKET_MAX_BINARY_BYTES * 4));
    expect(bomb.length).toBeLessThan(TERMINAL_WEBSOCKET_MAX_BINARY_BYTES / 16);
    client.socket.write(bomb);
    await waitUntil(() => client.closed(), "The oversize message was accepted");
    // It was refused while inflating: the gateway never got a message to count.
    expect((await socketMetrics(info)).framedReceivedBytes).toBe(received);
    await untilCompressedOpen(info, 0);
  });

  test("a client that offers nothing, or demands a server window, is uncompressed", async () => {
    const { gateway, info } = await startGateway({ backend });
    const offers = [
      undefined,
      "x-webkit-deflate-frame",
      "permessage-deflate; server_max_window_bits=9",
    ];
    for (const extensions of offers) {
      const client = await open(info, extensions ? { extensions } : {});
      expect(client.extensions).toBe("");
      emit(gateway, 1, burst(1));
      await waitUntil(() => client.output.length === 1, "The output never arrived");
      expect(client.output[0]).toMatchObject({ text: burst(1), deflated: false });
      client.socket.destroy();
    }
    expect(await socketMetrics(info)).toMatchObject({
      compressedOpened: 0,
      compressionDeclined: 0,
    });
  });

  for (const compression of ["off", "body"] as const) {
    test(`compression ${compression} negotiates nothing`, async () => {
      const { info } = await startGateway({ backend, compression });
      const client = await open(info, { extensions: OFFER });
      expect(client.extensions).toBe("");
      expect((await socketMetrics(info)).compressedOpened).toBe(0);
      client.socket.destroy();
    });
  }

  test("past the ceiling a socket opens uncompressed, and a closed one gives its place back", async () => {
    const { info } = await startGateway({
      backend,
      terminalWebSocket: { maxCompressedSockets: 1 },
    });
    const first = await open(info, { extensions: OFFER });
    const second = await open(info, { extensions: OFFER });
    expect(first.extensions).toContain("permessage-deflate");
    expect(second.extensions).toBe("");
    expect(await socketMetrics(info)).toMatchObject({
      compressedOpen: 1,
      compressedOpened: 1,
      compressionDeclined: 1,
    });
    first.socket.destroy();
    await untilCompressedOpen(info, 0);
    const third = await open(info, { extensions: OFFER });
    expect(third.extensions).toContain("permessage-deflate");
    second.socket.destroy();
    third.socket.destroy();
  });

  test("a refused upgrade takes no place, and revoking connections returns every one", async () => {
    const { gateway, info } = await startGateway({ backend });
    const port = Number(new URL(info.url).port);
    await expect(
      rawWebSocket(port, () => {}, undefined, undefined, {
        extensions: OFFER,
        headers: ["Origin: https://elsewhere.example"],
      }),
    ).rejects.toThrow();
    const clients = [
      await open(info, { extensions: OFFER }),
      await open(info, { extensions: OFFER }),
    ];
    expect(await socketMetrics(info)).toMatchObject({ compressedOpen: 2, compressedOpened: 2 });
    (
      gateway as unknown as { terminalWebSocket: { revokeConnections(): void } }
    ).terminalWebSocket.revokeConnections();
    await waitUntil(() => clients.every((client) => client.closed()), "The sockets stayed open");
    await untilCompressedOpen(info, 0);
  });

  test("a command node's relay passes the leaf's compression through", async () => {
    const leaf = await startGateway({ backend });
    const { info } = await startGateway({
      nodeHooks: {
        isPortalOriginAllowed: () => false,
        noteControllerContact: () => undefined,
        relayTarget: () => ({
          baseUrl: leaf.info.url,
          headers: {
            authorization: `Bearer ${leaf.info.token}`,
            [CONTROLLER_HEADER]: "bk_command",
          },
        }),
      },
    });
    const relayed = {
      path: "/__orkestrator/nodes/bk_leaf/__orkestrator/terminal",
      headers: [`Authorization: Bearer ${info.token}`],
      extensions: OFFER,
    };
    const client = await open(info, relayed);
    expect(client.extensions).toContain("permessage-deflate");
    emit(leaf.gateway, 1, burst(1));
    await waitUntil(() => client.output.length === 1, "The output never arrived");
    expect(client.output[0]).toEqual({ revision: 1, text: burst(1), deflated: true });
    // The command node codes nothing: only the leaf holds a compressed socket.
    expect((await socketMetrics(leaf.info)).compressedOpen).toBe(1);
    expect((await socketMetrics(info)).compressedOpened).toBe(0);
    client.socket.destroy();
  });

  test("Electron main's client inflates what the gateway sends", async () => {
    const { gateway, info } = await startGateway({ backend });
    const socket = await connectPreviewWebSocket({
      url: `${info.url.replace(/^http/, "ws")}__orkestrator/terminal`,
      protocol: TERMINAL_WEBSOCKET_SUBPROTOCOL,
      headers: [],
      maxPayload: 1024 * 1024,
      connectTimeoutMs: 10_000,
      handshakeTimeoutMs: 10_000,
      inflate: true,
    });
    const received: string[] = [];
    let subscribed = false;
    socket.on("message", (data, binary) => {
      if (binary) {
        received.push(new TextDecoder().decode(decodeTerminalBinaryFrame(data).bytes));
        return;
      }
      const control = parseTerminalWebSocketServerControlFrame(data.toString("utf8"));
      if (control.type === "ready") {
        socket.send(JSON.stringify({ type: "subscribe", requestId: 1, sessionId: SESSION }));
      } else if (control.type === "subscribed") subscribed = true;
    });
    socket.start();
    socket.send(JSON.stringify({ type: "authenticate", version: 1, token: info.token }));
    await waitUntil(() => subscribed, "The terminal never subscribed");
    expect((await socketMetrics(info)).compressedOpen).toBe(1);
    const sent = [burst(1), "é", burst(2)];
    sent.forEach((text, index) => emit(gateway, index + 1, text));
    await waitUntil(() => received.join("").length >= sent.join("").length, "Output was lost");
    expect(received.join("")).toBe(sent.join(""));
    socket.terminate();
  });
});
