import { connect, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * Test and measurement only: a TCP proxy that behaves like a slower, longer
 * link. Each direction has the given bandwidth, shared by all connections,
 * and each byte arrives half a round trip after it was sent.
 */
export interface SimulatedLink {
  port: number;
  /** Bytes carried in both directions. */
  readonly bytes: number;
  /** Drops every connection and refuses new ones until `restore`. */
  cut(): void;
  restore(): void;
  /** Bits per second (0 for no limit) and round trip, from now on. */
  change(bandwidth: number, roundTripMs: number): void;
  close(): Promise<void>;
}

export async function simulateLink(options: {
  targetPort: number;
  /** Bits per second; 0 for no limit. */
  bandwidth?: number;
  roundTripMs?: number;
}): Promise<SimulatedLink> {
  let rate = 0; // bytes per millisecond
  let delay = 0;
  // A sender may have about one round trip of data under way, and a queue.
  let windowBytes = 0;
  const change = (bandwidth: number, roundTripMs: number) => {
    rate = bandwidth / 8000;
    delay = roundTripMs / 2;
    windowBytes = Math.max(256 * 1024, rate * delay * 4 + 256 * 1024);
  };
  change(options.bandwidth ?? 0, options.roundTripMs ?? 0);
  const sockets = new Set<Socket>();
  let bytes = 0;
  let down = false;

  const direction = () => {
    let freeAt = 0;
    return (from: Socket, to: Socket) => {
      let queued = 0;
      from.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        const now = performance.now();
        freeAt = Math.max(freeAt, now) + (rate > 0 ? chunk.length / rate : 0);
        const wait = freeAt + delay - now;
        const deliver = () => {
          queued -= chunk.length;
          if (!to.destroyed) to.write(chunk);
          if (queued < windowBytes && from.isPaused()) from.resume();
        };
        queued += chunk.length;
        if (queued >= windowBytes) from.pause();
        if (wait < 1) deliver();
        else setTimeout(deliver, wait);
      });
      from.on("end", () =>
        setTimeout(() => to.end(), Math.max(0, freeAt - performance.now()) + delay + 1),
      );
    };
  };
  const up = direction();
  const back = direction();

  const server = createServer((client) => {
    if (down) {
      client.destroy();
      return;
    }
    const target = connect(options.targetPort, "127.0.0.1");
    for (const [socket, other] of [
      [client, target],
      [target, client],
    ] as const) {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on("error", () => other.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        if (socket.errored) other.destroy();
      });
    }
    up(client, target);
    back(target, client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const drop = () => {
    for (const socket of Array.from(sockets)) socket.destroy();
  };
  return {
    port: (server.address() as AddressInfo).port,
    get bytes() {
      return bytes;
    },
    cut() {
      down = true;
      drop();
    },
    restore() {
      down = false;
    },
    change,
    async close() {
      drop();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
