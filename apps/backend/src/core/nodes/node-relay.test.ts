import { describe, expect, mock, spyOn, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  encodeMultiplexedNodeFrame,
  encodeSseFrame,
} from "@orkestrator/protocol/multiplexed-relay-events";

import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout.js";
import { createRelayClientEncoder } from "../../gateway-relay-encoding.js";
import {
  DynamicCompressionBufferBudget,
  GatewayMetricsStore,
  responseCompressionContexts,
} from "../../gateway-support-core.js";

import { NodeEventMultiplexer } from "./node-event-multiplexer.js";
import {
  isLocalNetworkHost,
  relayHttp,
  relayedInvokeCommand,
  type RelayEventSink,
} from "./node-relay.js";

const body = (text: string) => Buffer.from(text, "utf8");

describe("relayedInvokeCommand (G-6)", () => {
  test("reads the command from a client-shaped body", () => {
    const args = { text: "x".repeat(4096), nested: { list: [1, 2, 3] } };
    expect(relayedInvokeCommand(body(JSON.stringify({ command: "get_projects", args })))).toBe(
      "get_projects",
    );
    expect(relayedInvokeCommand(body('{"command":"get_projects"}'))).toBe("get_projects");
  });

  test("always agrees with the command JSON.parse sees, which is what the leaf runs", () => {
    const bodies = [
      // A second key named command: JSON.parse keeps the last one.
      '{"command":"get_projects","args":{},"command":"create_client_grant"}',
      // The same, spelled with a unicode escape.
      '{"command":"get_projects","args":{},"comm\\u0061nd":"create_client_grant"}',
      // A nested key named command does not change the outer command.
      '{"command":"get_projects","args":{"command":"x"}}',
      // Whitespace and other key orders are allowed.
      '{ "command": "get_projects" }',
      '{"args":{},"command":"get_projects"}',
      '{"command":"get_projects","args":{"text":"\\u00e9"}}',
    ];
    for (const text of bodies) {
      const expected = (JSON.parse(text) as { command: string }).command;
      expect(relayedInvokeCommand(body(text))).toBe(expected);
    }
  });

  test("a body that is not a JSON object with a string command has none", () => {
    for (const text of [
      "",
      "not json",
      '{"command":"get_projects"',
      '{"command":"get_projects",',
      '{"command":42}',
      "[]",
      "null",
      '{"args":{}}',
    ]) {
      expect(relayedInvokeCommand(body(text))).toBeUndefined();
    }
  });

  test("a complete-looking prefix with malformed arguments is rejected", () => {
    expect(relayedInvokeCommand(body('{"command":"get_projects","args":}'))).toBeUndefined();
  });
});

describe("isLocalNetworkHost (G-1 leaf hop)", () => {
  test("LAN and loopback hosts are local", () => {
    for (const host of [
      "127.0.0.1",
      "localhost",
      "10.1.2.3",
      "172.16.0.9",
      "172.31.255.1",
      "192.168.1.20",
      "169.254.3.4",
      "[::1]",
      "fd12:3456:789a::1",
      "fd7a:115c:a1e1::1",
      "fe80::1",
      "gateway.lan",
      "beelink.local",
      "nas.home.arpa",
    ]) {
      expect([host, isLocalNetworkHost(host)]).toEqual([host, true]);
    }
  });

  test("canonical mapped URL hosts use the underlying IPv4 ranges", () => {
    for (const [ip, local] of [
      ["192.168.1.20", true],
      ["127.0.0.1", true],
      ["100.101.102.103", false],
      ["8.8.8.8", false],
    ] as const) {
      expect(isLocalNetworkHost(new URL(`https://[::ffff:${ip}]`).hostname)).toBe(local);
    }
  });

  test("anything else is a WAN hop, a tailnet included", () => {
    for (const host of [
      "100.64.0.1",
      "100.101.102.103",
      "100.127.255.254",
      "fd7a:115c:a1e0::1",
      "[fd7a:115c:a1e0:ab12::1]",
      "machine.tailnet-name.ts.net",
      "8.8.8.8",
      "172.32.0.1",
      "100.128.0.1",
      "192.169.0.1",
      "2001:db8::1",
      "example.com",
      "ts.net.example.com",
    ]) {
      expect([host, isLocalNetworkHost(host)]).toEqual([host, false]);
    }
  });
});

/** A downstream socket that lets a test decide when a queued write settles. */
class PausedResponse extends Writable {
  readonly firstWrite = Promise.withResolvers<void>();
  readonly headers: Record<string, string> = {};
  status = 0;
  headersSent = false;
  written = 0;
  private pending: (() => void) | undefined;
  private paused: boolean;

  constructor(paused: boolean, highWaterMark = 1) {
    super({ highWaterMark, autoDestroy: false });
    this.paused = paused;
  }

  writeHead(status: number, headers?: Record<string, string>): void {
    this.status = status;
    this.headersSent = true;
    Object.assign(this.headers, headers);
  }

  flushHeaders(): void {}

  setHeader(name: string, value: unknown): void {
    this.headers[name] = String(value);
  }

  removeHeader(name: string): void {
    delete this.headers[name];
  }

  getHeader(name: string): string | undefined {
    return this.headers[name];
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.written += chunk.byteLength;
    this.firstWrite.resolve();
    if (this.paused) this.pending = callback;
    else callback();
  }

  resumeWrites(): void {
    this.paused = false;
    const pending = this.pending;
    this.pending = undefined;
    pending?.();
  }
}

const relayUrl = new URL("https://command.test/__orkestrator/nodes/bk_leaf/__orkestrator/hello");
const KiB = 1024;
const MiB = 1024 * KiB;
const CODED_HEADERS = {
  "content-type": "text/plain",
  "content-encoding": "gzip",
  "content-length": "1024",
};

function relayBody(
  response: PausedResponse,
  budget: DynamicCompressionBufferBudget,
  fetchBody: (signal: AbortSignal) => ReadableStream<Uint8Array>,
  headers: Record<string, string> = CODED_HEADERS,
  localNetwork = true,
) {
  const target = response as unknown as ServerResponse;
  responseCompressionContexts.set(target, { mode: "on", acceptEncoding: "gzip" });
  const encoder = createRelayClientEncoder(new GatewayMetricsStore("on"), target);
  return relayHttp(
    { method: "GET", headers: {} } as IncomingMessage,
    target,
    relayUrl,
    // A LAN leaf is asked for identity, so a coded answer is one `fetch` decoded:
    // the bytes below are the decoded ones, under the leaf's coded headers. Any
    // other leaf's are its own, passed through undecoded.
    () => ({ baseUrl: "https://leaf.test", headers: {}, localNetwork }),
    () => false,
    (async (_url: unknown, init: RequestInit) =>
      new Response(fetchBody(init.signal!), { headers })) as typeof fetch,
    { ...encoder, reserveBody: (bytes) => budget.tryReserve(bytes) },
  );
}

function source(sizes: number[], close: boolean, cancel = () => {}) {
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const size = sizes.shift();
        if (size !== undefined) controller.enqueue(new Uint8Array(size).fill(97));
        else if (close) controller.close();
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
}

describe("relay buffer ownership", () => {
  test("a declared coded length over the cap streams decoded bytes before EOF", async () => {
    const budget = new DynamicCompressionBufferBudget(1, 96 * MiB);
    const reserve = spyOn(budget, "tryReserve");
    const response = new PausedResponse(false);
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const finished = once(response, "finish");
    try {
      await relayBody(
        response,
        budget,
        () =>
          new ReadableStream({
            start(controller) {
              upstream = controller;
              controller.enqueue(new Uint8Array(8 * KiB));
            },
          }),
        { ...CODED_HEADERS, "content-length": String(49 * MiB) },
      );
      await response.firstWrite.promise;
      expect(response.status).toBe(200);
      expect(response.headers["content-encoding"]).toBeUndefined();
      expect(response.written).toBe(8 * KiB);
      expect(reserve).not.toHaveBeenCalled();
      upstream.close();
      await finished;
    } finally {
      response.destroy();
    }
  });

  test("concurrent complete and overflowing bodies keep their reservations while writes are paused", async () => {
    const budget = new DynamicCompressionBufferBudget(4, 128 * KiB);
    const complete = new PausedResponse(true);
    const overflow = new PausedResponse(true);
    const completed = relayBody(complete, budget, () => source([32 * KiB], true));
    await complete.firstWrite.promise;
    const streamed = relayBody(overflow, budget, () => source([32 * KiB, 40 * KiB, 3], true));
    await overflow.firstWrite.promise;

    expect(budget.snapshot()).toEqual({ activeCount: 2, activeBytes: 128 * KiB });
    expect(budget.tryReserve(1)).toBeNull();
    expect(overflow.headers["content-encoding"]).toBeUndefined();
    expect(overflow.headers.vary).toBe("Accept-Encoding");

    const finished = once(complete, "finish");
    complete.resumeWrites();
    await completed;
    await finished;
    expect(budget.snapshot()).toEqual({ activeCount: 1, activeBytes: 64 * KiB });
    overflow.resumeWrites();
    await streamed;
    expect(overflow.written).toBe(72 * KiB + 3);
    expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
  });

  test("disconnect during a paused overflow write cancels the upstream reader", async () => {
    const budget = new DynamicCompressionBufferBudget(1, 64 * KiB);
    const response = new PausedResponse(true);
    const cancelled = mock(() => {});
    const relayed = relayBody(response, budget, () =>
      source([16 * KiB, 16 * KiB, 40 * KiB], false, cancelled),
    );
    await response.firstWrite.promise;
    response.destroy();
    await expect(relayed).resolves.toBe(true);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(response.written).toBe(16 * KiB);
    expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
  });

  test.each(["complete", "overflow"])(
    "a stalled %s body releases its reservation and admits the next response",
    async (kind) => {
      const clock = installControlledTimeout(30_000);
      const budget = new DynamicCompressionBufferBudget(1, 64 * KiB);
      const response = new PausedResponse(true);
      const next = new PausedResponse(false);
      const cancelled = mock(() => {});
      try {
        const closed = once(response, "close");
        const relayed = relayBody(response, budget, () =>
          kind === "complete"
            ? source([32 * KiB], true, cancelled)
            : source([16 * KiB, 16 * KiB, 40 * KiB], false, cancelled),
        );
        await response.firstWrite.promise;
        expect(budget.tryReserve(1)).toBeNull();
        expect(clock.advance()).toBe(1);
        expect(await relayed).toBe(true);
        await closed;
        expect(response.writableFinished).toBe(false);
        expect(cancelled).toHaveBeenCalledTimes(kind === "overflow" ? 1 : 0);
        expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });

        await relayBody(next, budget, () => source([32 * KiB], true));
        expect(next.headers["content-encoding"]).toBe("gzip");
        clock.assertDrained();
      } finally {
        response.destroy();
        next.destroy();
        clock.restore();
      }
    },
  );

  test("a decoded body can grow beyond its initial reservation", async () => {
    const budget = new DynamicCompressionBufferBudget();
    const response = new PausedResponse(true);
    const relayed = relayBody(response, budget, () => source([48 * KiB, 36 * KiB], true));
    await response.firstWrite.promise;
    expect(response.headers["content-encoding"]).toBe("gzip");
    expect(budget.snapshot().activeBytes).toBeGreaterThan(64 * KiB);
    const closed = once(response, "close");
    response.destroy();
    await closed;
    await relayed;
    expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
  });

  test("a large identity body fills one reserved destination", async () => {
    const budget = new DynamicCompressionBufferBudget();
    const response = new PausedResponse(false);
    const size = 47 * MiB;
    const allocate = Buffer.allocUnsafe;
    const allocations: number[] = [];
    const spy = spyOn(Buffer, "allocUnsafe").mockImplementation((bytes) => {
      if (bytes === size) allocations.push(budget.snapshot().activeBytes);
      return allocate(bytes);
    });
    const concat = spyOn(Buffer, "concat");
    try {
      const finished = once(response, "finish");
      await relayBody(response, budget, () => source([24 * MiB, 23 * MiB], true), {
        "content-type": "text/plain",
        "content-length": String(size),
      });
      expect(allocations).toEqual([size]);
      expect(concat.mock.calls.some(([, bytes]) => bytes === size)).toBe(false);
      expect(response.headers["content-encoding"]).toBe("gzip");
      await finished;
      expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
    } finally {
      spy.mockRestore();
      concat.mockRestore();
    }
  });

  test.each(["default budget", "last count slot"])(
    "a coded 6 MiB body grows to 32 MiB and coalesces within the %s",
    async (scenario) => {
      const budget =
        scenario === "default budget"
          ? new DynamicCompressionBufferBudget()
          : new DynamicCompressionBufferBudget(2, 64 * MiB + KiB);
      const unrelated = scenario === "last count slot" ? budget.tryReserve(KiB)! : null;
      const response = new PausedResponse(true);
      const allocate = Buffer.allocUnsafe;
      const peaks: Array<ReturnType<typeof budget.snapshot>> = [];
      const spy = spyOn(Buffer, "allocUnsafe").mockImplementation((bytes) => {
        if (bytes === 32 * MiB) peaks.push(budget.snapshot());
        return allocate(bytes);
      });
      const relayed = relayBody(response, budget, () => source([20 * MiB, 12 * MiB], true), {
        ...CODED_HEADERS,
        "content-length": String(6 * MiB),
      });
      try {
        await response.firstWrite.promise;
        const otherBytes = unrelated ? KiB : 0;
        const activeCount = unrelated ? 2 : 1;
        expect(peaks).toEqual([{ activeCount, activeBytes: 64 * MiB + otherBytes }]);
        expect(response.headers["content-encoding"]).toBe("gzip");
        expect(budget.snapshot()).toEqual({ activeCount, activeBytes: 32 * MiB + otherBytes });
      } finally {
        spy.mockRestore();
        const closed = once(response, "close");
        response.destroy();
        await closed;
        await relayed;
        unrelated?.();
      }
      expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
    },
  );

  test("streams the held chunks when a second copy would exceed the budget", async () => {
    const budget = new DynamicCompressionBufferBudget(1, 80 * KiB);
    const response = new PausedResponse(false);
    await relayBody(response, budget, () => source([32 * KiB, 32 * KiB], true));
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.written).toBe(64 * KiB);
    expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
  });

  test("a body over the 48 MiB cap falls back to identity even with budget available", async () => {
    const budget = new DynamicCompressionBufferBudget(4, 128 * MiB);
    const response = new PausedResponse(false);
    await relayBody(response, budget, () => source([48 * MiB, 1, 2], true));
    expect(response.status).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.written).toBe(48 * MiB + 3);
    expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
  });

  test("the 30 second held-body deadline aborts the upstream and releases the reservation", async () => {
    const clock = installControlledTimeout(30_000);
    const budget = new DynamicCompressionBufferBudget();
    const response = new PausedResponse(false);
    const reading = Promise.withResolvers<void>();
    let first = true;
    try {
      const relayed = relayBody(
        response,
        budget,
        (signal) =>
          new ReadableStream(
            {
              start(controller) {
                signal.addEventListener("abort", () => controller.error(signal.reason), {
                  once: true,
                });
              },
              pull(controller) {
                if (first) {
                  first = false;
                  controller.enqueue(new Uint8Array(8 * KiB));
                } else {
                  reading.resolve();
                }
              },
            },
            { highWaterMark: 0 },
          ),
      );
      await reading.promise;
      expect(budget.snapshot()).toEqual({ activeCount: 1, activeBytes: 64 * KiB });
      expect(clock.advance()).toBe(1);
      await relayed;
      expect(response.status).toBe(502);
      expect(response.headers["content-encoding"]).toBeUndefined();
      expect(budget.snapshot()).toEqual({ activeCount: 0, activeBytes: 0 });
    } finally {
      clock.restore();
    }
  });
});

describe("a coded body passed through from a remote leaf", () => {
  /** A leaf that sends 8 KiB, says it is being read again, and then stalls. */
  function stallingLeaf() {
    const stalled = Promise.withResolvers<void>();
    const aborted = mock(() => {});
    let first = true;
    const body = (signal: AbortSignal) =>
      new ReadableStream<Uint8Array>(
        {
          start(controller) {
            const abort = () => {
              aborted();
              controller.error(signal.reason);
            };
            signal.addEventListener("abort", abort, { once: true });
          },
          pull(controller) {
            if (!first) return stalled.resolve();
            first = false;
            controller.enqueue(new Uint8Array(8 * KiB));
          },
        },
        { highWaterMark: 0 },
      );
    return { body, stalled: stalled.promise, aborted };
  }
  const DECLARED = { ...CODED_HEADERS, "content-length": String(64 * KiB) };

  test("drops the connection when the leaf stalls for 30 seconds", async () => {
    const clock = installControlledTimeout(30_000);
    const response = new PausedResponse(false);
    const leaf = stallingLeaf();
    try {
      const budget = new DynamicCompressionBufferBudget();
      const reserve = spyOn(budget, "tryReserve");
      const relayed = relayBody(response, budget, leaf.body, DECLARED, false);
      await leaf.stalled;
      expect(response.headers["content-encoding"]).toBe("gzip");
      expect(response.written).toBe(8 * KiB);
      expect(reserve).not.toHaveBeenCalled();
      expect(clock.advance()).toBe(1);
      expect(await relayed).toBe(true);
      expect(leaf.aborted).toHaveBeenCalledTimes(1);
      // Never ended: a client must not take the short body for a whole one.
      expect(response.destroyed).toBe(true);
      expect(response.writableEnded).toBe(false);
      clock.assertDrained();
    } finally {
      response.destroy();
      clock.restore();
    }
  });

  test("drops a client that stops reading for 30 seconds, and the leaf with it", async () => {
    const clock = installControlledTimeout(30_000);
    const response = new PausedResponse(true);
    const cancelled = mock(() => {});
    try {
      const relayed = relayBody(
        response,
        new DynamicCompressionBufferBudget(),
        () => source([8 * KiB, 8 * KiB], false, cancelled),
        DECLARED,
        false,
      );
      await response.firstWrite.promise;
      expect(clock.advance()).toBe(1);
      expect(await relayed).toBe(true);
      expect(response.destroyed).toBe(true);
      expect(response.written).toBe(8 * KiB);
      expect(cancelled).toHaveBeenCalledTimes(1);
      clock.assertDrained();
    } finally {
      response.destroy();
      clock.restore();
    }
  });

  test.each([
    ["an event stream", { ...DECLARED, "content-type": "text/event-stream" }],
    ["a body of no declared length", { "content-type": "text/plain", "content-encoding": "gzip" }],
  ])("%s may be quiet for as long as it likes", async (_name, headers) => {
    const clock = installControlledTimeout(30_000);
    const response = new PausedResponse(false);
    const leaf = stallingLeaf();
    try {
      const budget = new DynamicCompressionBufferBudget();
      const relayed = relayBody(response, budget, leaf.body, headers, false);
      await leaf.stalled;
      expect(response.written).toBe(8 * KiB);
      expect(clock.pendingCount()).toBe(0);
      expect(response.destroyed).toBe(false);
      response.destroy();
      expect(await relayed).toBe(true);
      expect(leaf.aborted).toHaveBeenCalledTimes(1);
    } finally {
      response.destroy();
      clock.restore();
    }
  });

  test("a whole body leaves no timer behind", async () => {
    const clock = installControlledTimeout(30_000);
    const response = new PausedResponse(false);
    try {
      const finished = once(response, "finish");
      await relayBody(
        response,
        new DynamicCompressionBufferBudget(),
        () => source([32 * KiB, 100 * KiB], true),
        { ...CODED_HEADERS, "content-length": String(132 * KiB) },
        false,
      );
      await finished;
      expect(response.written).toBe(132 * KiB);
      clock.assertDrained();
    } finally {
      clock.restore();
    }
  });
});

test.each(["drain", "deadline"])(
  "multiplexer gzip close releases its slot on %s",
  async (settle) => {
    const clock = installControlledTimeout(1_000);
    const metrics = new GatewayMetricsStore("on");
    const response = new PausedResponse(true);
    const target = response as unknown as ServerResponse;
    responseCompressionContexts.set(target, { mode: "on", acceptEncoding: "gzip" });
    const mux = new NodeEventMultiplexer({
      relayTarget: () => null,
      workspaceOpen: () => false,
      keepaliveMs: 25_000,
    });
    try {
      mux.serve(
        Object.assign(new EventEmitter(), { method: "GET" }) as IncomingMessage,
        target,
        new URL(
          "https://command.test/__orkestrator/nodes/events?nodes=bk_leaf&workspace.bk_leaf=w",
        ),
        createRelayClientEncoder(metrics, target),
      );
      await response.firstWrite.promise;
      const closed = once(response, "close");
      mux.closeAll();
      expect(mux.size).toBe(0);
      expect(clock.pendingCount()).toBe(1);
      expect(metrics.snapshot().compression.streamingActive).toBe(1);
      if (settle === "drain") response.resumeWrites();
      else expect(clock.advance()).toBe(1);
      await closed;
      expect(metrics.snapshot().compression.streamingActive).toBe(0);
      expect(response.writableFinished).toBe(settle === "drain");
      clock.assertDrained();
    } finally {
      mux.closeAll();
      response.destroy();
      clock.restore();
    }
  },
);

test("the multiplexer counts pending gzip and response bytes before accepting another frame", async () => {
  const nodeId = "bk_leaf" as BackendId;
  const data = JSON.stringify({ event: "updated", payload: "x".repeat(512) });
  const maxQueuedBytes = Buffer.byteLength(encodeMultiplexedNodeFrame(nodeId, "c1", data));
  const response = new PausedResponse(true, 4096);
  const target = response as unknown as ServerResponse;
  const metrics = new GatewayMetricsStore("on");
  responseCompressionContexts.set(target, { mode: "on", acceptEncoding: "gzip" });
  const encoder = createRelayClientEncoder(metrics, target);
  const clock = installControlledTimeout(1_000);
  const stopped = Promise.withResolvers<void>();
  let leaf!: ReadableStreamDefaultController<Uint8Array>;
  const mux = new NodeEventMultiplexer({
    relayTarget: () => ({ baseUrl: "https://leaf.test", headers: {} }),
    workspaceOpen: () => true,
    keepaliveMs: 25_000,
    maxQueuedBytes,
    fetchImpl: (async (_url: unknown, init: RequestInit) => {
      init.signal!.addEventListener("abort", () => stopped.resolve(), { once: true });
      return new Response(
        new ReadableStream({
          start(controller) {
            leaf = controller;
          },
        }),
      );
    }) as typeof fetch,
  });
  let sink!: RelayEventSink;
  try {
    mux.serve(
      Object.assign(new EventEmitter(), { method: "GET" }) as IncomingMessage,
      target,
      new URL("https://command.test/__orkestrator/nodes/events?nodes=bk_leaf&workspace.bk_leaf=w"),
      {
        ...encoder,
        openEventStream(...args) {
          sink = encoder.openEventStream(...args);
          return sink;
        },
      },
    );
    // Before zlib can run, its pending input already counts toward the bound.
    expect(response.writableLength).toBe(0);
    expect(sink.writableLength).toBeGreaterThan(0);
    await response.firstWrite.promise;
    expect(response.headers["content-encoding"]).toBe("gzip");
    expect(response.writableLength).toBeGreaterThan(0);
    expect(sink.writableLength).toBeGreaterThanOrEqual(response.writableLength);
    expect(sink.needsDrain).toBe(false);
    // This frame alone fits. Even after the codec writes, pending response
    // bytes still put the total over budget.
    leaf.enqueue(new TextEncoder().encode(encodeSseFrame({ id: "c1", data })));
    await stopped.promise;
    expect(mux.size).toBe(0);
    expect(metrics.snapshot().compression.streamingActive).toBe(1);
    const closed = once(response, "close");
    expect(clock.advance()).toBe(1);
    await closed;
    expect(metrics.snapshot().compression.streamingActive).toBe(0);
    clock.assertDrained();
  } finally {
    mux.closeAll();
    response.destroy();
    clock.restore();
  }
});
