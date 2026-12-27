import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import {
  MAX_INVOKE_BATCH_BODY_BYTES,
  MAX_INVOKE_BATCH_ENTRIES,
  MAX_INVOKE_BATCH_ENTRY_BYTES,
} from "@orkestrator/protocol/invoke-batch";
import { setDataSavingChosen } from "@/lib/link-quality";
import { GatewayHttpError } from "./gateway-http-error";
import {
  BATCH_WINDOW_MS,
  SLOW_LINK_BATCH_WINDOW_MS,
  createNodeTransport,
  type NodeTransport,
  type NodeTransportOptions,
} from "./node-transport";

// Network-bytes ticket 2037: reads issued together share one invoke request
// once the hello advertises `invoke-batches`.

const originalFetch = globalThis.fetch;
const transports: NodeTransport[] = [];

afterEach(() => {
  for (const transport of transports.splice(0)) transport.dispose();
  globalThis.fetch = originalFetch;
});

function transport(options: NodeTransportOptions): NodeTransport {
  const created = createNodeTransport(options);
  transports.push(created);
  return created;
}

const A = "https://leaf-a.test";
const RELAY = "https://command.test/__orkestrator/nodes/bk_leaf";
const HELLO = {
  schemaVersion: 1,
  installationId: "bk_leaf",
  generation: "gen-1",
  appVersion: "2.30.0",
  clientApi: { minVersion: 1, maxVersion: 1 },
  capabilities: { "invoke-batches": 1 },
  profile: {
    revision: 1,
    displayName: "Leaf",
    colorToken: "teal",
    updatedAt: "2026-11-07T00:00:00.000Z",
  },
  endpointRole: "client",
};

type Entry = { command: string; args?: unknown; [key: string]: unknown };
type Body = { command?: string; args?: unknown; batch?: Entry[] };

/**
 * A fake gateway: answers the hello with `capabilities`, a single invoke with
 * `{ result: command }`, and a batch with `answer(entry)` per entry.
 */
function fakeGateway(
  options: {
    capabilities?: Record<string, number>;
    helloHeaders?: Record<string, string>;
    answer?: (entry: { command: string }) => unknown;
    batchStatus?: number;
    batchError?: Error;
  } = {},
) {
  const bodies: Body[] = [];
  globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/__orkestrator/hello")) {
      return Response.json(
        { ...HELLO, capabilities: options.capabilities ?? HELLO.capabilities },
        { headers: options.helloHeaders ?? {} },
      );
    }
    const body = JSON.parse(String(init?.body)) as Body;
    bodies.push(body);
    if (body.batch) {
      if (options.batchError) throw options.batchError;
      if (options.batchStatus) {
        return Response.json({ error: "refused" }, { status: options.batchStatus });
      }
      return Response.json({
        results: body.batch.map((entry) =>
          options.answer ? options.answer(entry) : { result: entry.command },
        ),
      });
    }
    return Response.json({ result: body.command });
  }) as unknown as typeof fetch;
  return bodies;
}

const read = { batchable: true } as const;

describe("read batches", () => {
  test("three reads issued together become one request with three answers", async () => {
    const bodies = fakeGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const answers = await Promise.all([
      node.invoke("get_projects", {}, read),
      node.invoke("get_environment_snapshots", { projectId: "p" }, read),
      node.invoke("get_config", undefined, read),
    ]);
    expect(answers).toEqual(["get_projects", "get_environment_snapshots", "get_config"]);
    expect(bodies).toEqual([
      {
        batch: [
          { command: "get_projects", args: {} },
          { command: "get_environment_snapshots", args: { projectId: "p" } },
          { command: "get_config", args: {} },
        ],
      },
    ]);
  });

  test("a slow link collects reads for longer, and never holds anything else", async () => {
    const bodies = fakeGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const timers = spyOn(globalThis, "setTimeout");
    const windowOf = async (slow: boolean) => {
      setDataSavingChosen(slow);
      timers.mockClear();
      const answer = node.invoke("get_projects", {}, read);
      const delays = timers.mock.calls.map(([, delay]) => delay);
      const decided = node.invoke("respond_to_question", { slow });
      // The answer to a question goes out while the read is still collecting.
      await decided;
      expect(bodies.at(-1)).toEqual({ command: "respond_to_question", args: { slow } });
      await answer;
      return delays;
    };
    try {
      expect(await windowOf(false)).toEqual([BATCH_WINDOW_MS]);
      expect(await windowOf(true)).toEqual([SLOW_LINK_BATCH_WINDOW_MS]);
    } finally {
      setDataSavingChosen(false);
      timers.mockRestore();
    }
  });

  test("the envelope travels with each entry", async () => {
    const bodies = fakeGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    await Promise.all([
      node.invoke("get_projects", {}, { ...read, envelope: { domain: "projects", version: 2 } }),
      node.invoke("get_config", {}, { ...read, envelope: { domain: "config", version: 1 } }),
    ]);
    expect(bodies[0]?.batch).toEqual([
      { command: "get_projects", args: {}, domain: "projects", version: 2 },
      { command: "get_config", args: {}, domain: "config", version: 1 },
    ]);
  });

  test("one failing entry rejects only its own call", async () => {
    fakeGateway({
      answer: (entry) =>
        entry.command === "get_config"
          ? { status: 500, error: "No config", code: "config-missing" }
          : { result: entry.command },
    });
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const settled = await Promise.allSettled([
      node.invoke("get_projects", {}, read),
      node.invoke("get_config", {}, read),
      node.invoke("get_app_version", {}, read),
    ]);
    expect(settled[0]).toEqual({ status: "fulfilled", value: "get_projects" });
    expect(settled[2]).toEqual({ status: "fulfilled", value: "get_app_version" });
    const failure = (settled[1] as PromiseRejectedResult).reason as GatewayHttpError;
    expect(failure).toBeInstanceOf(GatewayHttpError);
    expect(failure.status).toBe(500);
    expect(failure.message).toBe("No config");
    expect(failure.code).toBe("config-missing");
  });

  test("a mutation is never placed in a batch", async () => {
    const bodies = fakeGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    await Promise.all([
      node.invoke("get_projects", {}, read),
      node.invoke("delete_project", { projectId: "p" }),
      node.invoke("get_config", {}, read),
    ]);
    expect(bodies).toContainEqual({ command: "delete_project", args: { projectId: "p" } });
    expect(bodies.filter((body) => body.batch)).toEqual([
      {
        batch: [
          { command: "get_projects", args: {} },
          { command: "get_config", args: {} },
        ],
      },
    ]);
  });

  test("an entry the gateway will not batch is sent again alone", async () => {
    const bodies = fakeGateway({
      answer: (entry) => (entry.command === "get_config" ? { single: true } : { result: 1 }),
    });
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const answers = await Promise.all([
      node.invoke("get_projects", {}, read),
      node.invoke("get_config", {}, read),
    ]);
    expect(answers).toEqual([1, "get_config"]);
    expect(bodies.at(-1)).toEqual({ command: "get_config", args: {} });
  });

  test("a backend without the capability gets single invokes", async () => {
    const bodies = fakeGateway({ capabilities: {} });
    const node = transport({ baseUrl: A, credential: "token" });
    // Before any hello, too.
    await Promise.all([node.invoke("get_projects", {}, read), node.invoke("get_config", {}, read)]);
    await node.hello();
    await Promise.all([node.invoke("get_projects", {}, read), node.invoke("get_config", {}, read)]);
    expect(bodies.every((body) => !body.batch)).toBe(true);
    expect(bodies).toHaveLength(4);
  });

  test("through a relay, batches need the relay's own header", async () => {
    const relayHeaders: Array<Record<string, string>> = [
      {},
      { "x-orkestrator-relay-invoke-batch": "1" },
    ];
    for (const helloHeaders of relayHeaders) {
      const bodies = fakeGateway({ helloHeaders });
      const node = transport({ baseUrl: RELAY, credential: "grant" });
      await node.hello();
      await Promise.all([
        node.invoke("get_projects", {}, read),
        node.invoke("get_config", {}, read),
      ]);
      expect(bodies.some((body) => body.batch)).toBe(Object.keys(helloHeaders).length > 0);
    }
  });

  test("a batch refused whole is sent call by call, and batching stops until the next hello", async () => {
    const bodies = fakeGateway({ batchStatus: 403 });
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const answers = await Promise.all([
      node.invoke("get_projects", {}, read),
      node.invoke("get_config", {}, read),
    ]);
    expect(answers).toEqual(["get_projects", "get_config"]);
    await Promise.all([node.invoke("get_projects", {}, read), node.invoke("get_config", {}, read)]);
    expect(bodies.filter((body) => body.batch)).toHaveLength(1);
    expect(bodies.filter((body) => !body.batch)).toHaveLength(4);
  });

  test("a lone read and an oversized read go as single invokes", async () => {
    const bodies = fakeGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    await node.invoke("get_projects", {}, read);
    const large = { filter: "x".repeat(MAX_INVOKE_BATCH_ENTRY_BYTES) };
    await Promise.all([
      node.invoke("get_config", large, read),
      node.invoke("get_app_version", {}, read),
    ]);
    expect(bodies.every((body) => !body.batch)).toBe(true);
  });

  test("a burst larger than one batch starts another", async () => {
    const bodies = fakeGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    await Promise.all(
      Array.from({ length: MAX_INVOKE_BATCH_ENTRIES + 2 }, (_, index) =>
        node.invoke("get_projects", { index }, read),
      ),
    );
    expect(bodies.map((body) => body.batch?.length ?? 1)).toEqual([MAX_INVOKE_BATCH_ENTRIES, 2]);
  });

  test("the cumulative UTF-8 body limit starts a second batch", async () => {
    const bodies = fakeGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const filter = "é".repeat(7500);
    await Promise.all(
      Array.from({ length: 6 }, (_, index) => node.invoke("get_projects", { index, filter }, read)),
    );
    expect(bodies.map((body) => body.batch?.length)).toEqual([4, 2]);
    for (const body of bodies) {
      expect(new TextEncoder().encode(JSON.stringify(body)).byteLength).toBeLessThanOrEqual(
        MAX_INVOKE_BATCH_BODY_BYTES,
      );
    }
  });

  test("dispose rejects queued reads before sending a batch", async () => {
    const bodies = fakeGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const settled = Promise.allSettled([
      node.invoke("get_projects", {}, read),
      node.invoke("get_config", {}, read),
    ]);
    const reason = new Error("transport closed");
    node.dispose(reason);
    expect(await settled).toEqual([
      { status: "rejected", reason },
      { status: "rejected", reason },
    ]);
    expect(bodies).toEqual([]);
  });

  test("a failed batch POST rejects every call without sending singles", async () => {
    const reason = new TypeError("network failed");
    const bodies = fakeGateway({ batchError: reason });
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    expect(
      await Promise.allSettled([
        node.invoke("get_projects", {}, read),
        node.invoke("get_config", {}, read),
      ]),
    ).toEqual([
      { status: "rejected", reason },
      { status: "rejected", reason },
    ]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.batch).toHaveLength(2);
  });

  test("an aborted call is rejected and the rest of its batch still answers", async () => {
    const bodies = fakeGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const controller = new AbortController();
    const aborted = node.invoke("get_config", {}, { ...read, signal: controller.signal });
    const kept = [node.invoke("get_projects", {}, read), node.invoke("get_app_version", {}, read)];
    controller.abort();
    await expect(aborted).rejects.toBeDefined();
    expect(await Promise.all(kept)).toEqual(["get_projects", "get_app_version"]);
    expect(bodies[0]?.batch?.map((entry) => entry.command)).toEqual([
      "get_projects",
      "get_app_version",
    ]);
  });

  test("a 401 on the batch rejects every call and reports the lapsed credential", async () => {
    const rejected = mock(() => undefined);
    fakeGateway({ batchStatus: 401 });
    const node = transport({ baseUrl: A, credential: "token", onCredentialRejected: rejected });
    await node.hello();
    const settled = await Promise.allSettled([
      node.invoke("get_projects", {}, read),
      node.invoke("get_config", {}, read),
    ]);
    for (const outcome of settled) {
      expect(outcome.status).toBe("rejected");
      expect(((outcome as PromiseRejectedResult).reason as GatewayHttpError).status).toBe(401);
    }
    expect(rejected).toHaveBeenCalled();
  });
});

describe("small reads (ork-1175)", () => {
  test("a version 1 backend gets them alone, a version 2 backend in the batch", async () => {
    for (const [version, batched] of [
      [1, ["get_projects", "get_config"]],
      [2, ["get_projects", "get_config", "get_compose_draft"]],
    ] as const) {
      const bodies = fakeGateway({ capabilities: { "invoke-batches": version } });
      const node = transport({ baseUrl: A, credential: "token" });
      await node.hello();
      await Promise.all([
        node.invoke("get_projects", {}, read),
        node.invoke("get_config", {}, read),
        node.invoke("get_compose_draft", { draftKey: "k" }, read),
      ]);
      const batch = bodies.find((body) => body.batch)?.batch;
      expect(batch?.map((entry) => entry.command)).toEqual([...batched]);
      expect(bodies).toHaveLength(version === 1 ? 2 : 1);
    }
  });
});

describe("joined reads (ork-1175)", () => {
  /** A gateway whose reads answer only when told to. */
  function heldGateway(onStream?: (push: (frame: string) => void) => void) {
    const held: Array<{ body: Body; answer: (value: unknown) => void; signal?: AbortSignal }> = [];
    globalThis.fetch = mock((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/__orkestrator/hello")) {
        return Promise.resolve(Response.json(HELLO));
      }
      if (onStream && new URL(String(input)).pathname.endsWith("/__orkestrator/events")) {
        const stream = new ReadableStream<Uint8Array>({
          start: (controller) =>
            onStream((frame) => controller.enqueue(new TextEncoder().encode(frame))),
        });
        return Promise.resolve(new Response(stream));
      }
      const body = JSON.parse(String(init?.body)) as Body;
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal ?? undefined;
        signal?.addEventListener("abort", () => reject(signal.reason as Error));
        held.push({ body, answer: (result) => resolve(Response.json({ result })), signal });
      });
    }) as unknown as typeof fetch;
    return held;
  }

  /** Lets the batch window end and the request reach the fake gateway. */
  async function sent(held: unknown[], count: number): Promise<void> {
    for (let turn = 0; turn < 200 && held.length < count; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(held).toHaveLength(count);
  }

  test("identical reads issued together are one entry, and each caller owns its answer", async () => {
    const bodies = fakeGateway({
      answer: (entry) => ({ result: { command: entry.command } }),
    });
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const [first, second] = await Promise.all([
      node.invoke<{ command: string }>("get_config", {}, read),
      node.invoke<{ command: string }>("get_config", {}, read),
      node.invoke("get_projects", {}, read),
    ]);
    expect(bodies.map((body) => body.batch?.map((entry) => entry.command))).toEqual([
      ["get_config", "get_projects"],
    ]);
    expect(first).toEqual({ command: "get_config" });
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  test("a read joins an identical one already on its way", async () => {
    const held = heldGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const first = node.invoke("get_config", {}, read);
    await sent(held, 1);
    const second = node.invoke("get_config", {}, read);
    held[0]!.answer("shared");
    expect(await Promise.all([first, second])).toEqual(["shared", "shared"]);
    // Once answered, the next read is a new one.
    void node.invoke("get_config", {}, read).catch(() => undefined);
    await sent(held, 2);
  });

  test("a read after a finished command is sent again, not joined to an older one", async () => {
    const held = heldGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const older = node.invoke("get_config", {}, read);
    await sent(held, 1);
    const write = node.invoke("update_config", { value: 2 });
    await sent(held, 2);
    held[1]!.answer("written");
    await write;
    const newer = node.invoke("get_config", {}, read);
    await sent(held, 3);
    held[0]!.answer("before");
    held[2]!.answer("after");
    expect(await Promise.all([older, newer])).toEqual(["before", "after"]);
  });

  test("a read made because of an event is sent again, not joined to an older one", async () => {
    const streams: Array<(frame: string) => void> = [];
    const held = heldGateway((push) => void streams.push(push));
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    let newer: Promise<unknown> | undefined;
    node.listen("resource-changed", () => {
      newer = node.invoke("get_config", {}, read);
    });
    for (let turn = 0; turn < 200 && streams.length === 0; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const older = node.invoke("get_config", {}, read);
    await sent(held, 1);
    // The listener itself reads, so the fence has to come before it runs.
    streams[0]!(`id: 1\ndata: ${JSON.stringify({ event: "resource-changed", payload: {} })}\n\n`);
    await sent(held, 2);
    held[0]!.answer("before");
    held[1]!.answer("after");
    expect(await Promise.all([older, newer])).toEqual(["before", "after"]);
  });

  test("a change heard on another node's stream ends joining too", async () => {
    const held = heldGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const older = node.invoke("get_config", {}, read);
    await sent(held, 1);
    node.endReadJoining();
    const newer = node.invoke("get_config", {}, read);
    await sent(held, 2);
    held[0]!.answer("before");
    held[1]!.answer("after");
    expect(await Promise.all([older, newer])).toEqual(["before", "after"]);
  });

  test("one caller leaving keeps the read; the last one leaving cancels it", async () => {
    const held = heldGateway();
    const node = transport({ baseUrl: A, credential: "token" });
    await node.hello();
    const leaving = new AbortController();
    const staying = new AbortController();
    const first = node.invoke("get_config", {}, { ...read, signal: leaving.signal });
    const second = node.invoke("get_config", {}, { ...read, signal: staying.signal });
    await sent(held, 1);
    leaving.abort();
    await expect(first).rejects.toBeDefined();
    expect(held[0]!.signal?.aborted).toBe(false);
    staying.abort();
    await expect(second).rejects.toBeDefined();
    expect(held[0]!.signal?.aborted).toBe(true);
    // An abandoned read is not joined.
    void node.invoke("get_config", {}, read).catch(() => undefined);
    await sent(held, 2);
  });
});
