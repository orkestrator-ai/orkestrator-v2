import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { DataRoute, type ServedEnd } from "./data-route.js";
import type { TransferDestination } from "./ends.js";
import { MIB, noise, sha256, TransferFixture } from "./engine-test-support.js";
import { TransferError } from "./errors.js";
import { FairGate } from "./fair-gate.js";
import { encodeFrameHeader, frame, parseFrame } from "./frame.js";
import { stopHashing } from "./hashing.js";
import { PASS_TTL_MS } from "./limits.js";
import { Passes, TransferKeys } from "./passes.js";
import { pump } from "./pump.js";
import {
  connectionError,
  proveIdentity,
  RemoteDestination,
  RemoteLink,
  RemoteSource,
  safeRouteUrl,
  type RemoteOptions,
} from "./remote-ends.js";
import { SpeedLimit } from "./speed-limit.js";

const never = new AbortController().signal;
const ID = randomUUID();

let fixture: TransferFixture;
let server: Server;
let url: string;
let now = 0;
let passes: Passes;
let bytes = 0;
const ends = new Map<string, ServedEnd>();
const serving = new TransferKeys();
const calling = new TransferKeys();

beforeEach(async () => {
  fixture = new TransferFixture();
  now = 1_000;
  bytes = 0;
  ends.clear();
  passes = new Passes(() => now);
  const route = new DataRoute({
    installationId: () => "serving-machine",
    end: (id) => ends.get(id) ?? null,
    passes,
    speedLimit: new SpeedLimit(),
    onBytes: (_id, count) => {
      bytes += count;
    },
  });
  server = createServer((request, response) => {
    void route
      .handle(request, response, new URL(request.url ?? "/", "http://local"))
      .then((handled) => {
        if (!handled) response.writeHead(418).end();
      });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await fixture.dispose();
});
afterAll(stopHashing);

function options(
  role: "source" | "destination",
  change: Partial<RemoteOptions["target"]> = {},
): RemoteOptions {
  return {
    target: {
      url,
      transferId: ID,
      installationId: "serving-machine",
      publicKey: serving.publicKey,
      ...change,
    },
    issued: passes.issue(ID, role, calling.publicKey),
    keys: calling,
  };
}

async function failure(run: Promise<unknown>): Promise<TransferError> {
  const error = await run.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (error instanceof TransferError) return error;
  throw new Error(`Expected a transfer error, got ${String(error)}`);
}

describe("data over the route", () => {
  test("arrives whole when the destination asks for it and when the source sends it", async () => {
    for (const direction of ["pull", "push"]) {
      const large = noise(9 * MIB + 5);
      writeFileSync(path.join(fixture.from, `large-${direction}`), large);
      writeFileSync(path.join(fixture.from, `small-${direction}`), "small");
      fixture.journal.removeEnd("t", "source");
      fixture.journal.removeEnd("t", "destination");
      const local = await fixture.ends_([`large-${direction}`, `small-${direction}`]);
      ends.set(ID, { keys: serving, ...local });
      await pump(
        direction === "pull"
          ? {
              source: new RemoteSource(new RemoteLink(options("source"))),
              destination: local.destination,
              signal: never,
            }
          : {
              source: local.source,
              destination: new RemoteDestination(new RemoteLink(options("destination")), true),
              signal: never,
            },
      );
      expect(sha256(readFileSync(path.join(fixture.to, `large-${direction}`)))).toBe(sha256(large));
      expect(readFileSync(path.join(fixture.to, `small-${direction}`), "utf8")).toBe("small");
    }
  });

  test("what compresses well is sent compressed on a slow link, noise is not", async () => {
    const line = "the same words again and again, as text often has them\n";
    writeFileSync(path.join(fixture.from, "text"), line.repeat((12 * MIB) / line.length));
    const local = await fixture.ends_(["text"]);
    ends.set(ID, { keys: serving, ...local });
    const link = new RemoteSource(new RemoteLink(options("source")));
    const info = await link.open(0, never);
    if ("gone" in info) throw new Error("gone");
    const slow = await link.block(0, info.version, 0, 10 * MIB, never);
    expect(slow.coding).toBe("zstd");
    expect(slow.data.length).toBeLessThan(slow.size / 4);
    const { destination } = local;
    expect(await destination.begin(0, info)).toMatchObject({ state: "open", at: 0 });
    await destination.write(0, info.version, 0, slow);
    expect(destination.progress().bytesOpen).toBe(2 * MIB);
    expect((await link.block(0, info.version, 1, 0, never)).coding).toBe("identity");
  });
});

describe("passes", () => {
  async function served(): Promise<TransferDestination> {
    writeFileSync(path.join(fixture.from, "a"), "content");
    const local = await fixture.ends_(["a"]);
    ends.set(ID, { keys: serving, ...local });
    return local.destination;
  }
  const refused = { kind: "pass", code: "pass-refused" };

  test("open one end of one transfer, for one machine, until it ends", async () => {
    await served();
    const reading = options("source");
    const source = new RemoteSource(new RemoteLink(reading));
    expect(await source.open(0, never)).toMatchObject({ size: 7 });

    // The other direction.
    const writing = new RemoteDestination(new RemoteLink(reading), false);
    expect(await failure(writing.pending(-1, never))).toMatchObject(refused);
    // Another transfer on the same machine.
    const other = randomUUID();
    ends.set(other, ends.get(ID)!);
    const elsewhere = { ...reading, target: { ...reading.target, transferId: other } };
    expect(await failure(new RemoteSource(new RemoteLink(elsewhere)).open(0, never))).toMatchObject(
      refused,
    );
    // Another machine that learned the pass.
    const stolen = { ...reading, keys: new TransferKeys() };
    expect(await failure(new RemoteSource(new RemoteLink(stolen)).open(0, never))).toMatchObject(
      refused,
    );
    // A file that is not listed.
    expect(await failure(source.open(1, never))).toMatchObject({ code: "unknown-file" });
    // A guess.
    const guess = { ...reading, issued: { ...reading.issued, pass: "x".repeat(43) } };
    expect(await failure(new RemoteSource(new RemoteLink(guess)).open(0, never))).toMatchObject(
      refused,
    );
    // After the end of the transfer.
    passes.revoke(ID);
    expect(await failure(source.open(0, never))).toMatchObject(refused);
  });

  test("expire unless they are used, and a new one ends the old", async () => {
    await served();
    const source = new RemoteSource(new RemoteLink(options("source")));
    now += PASS_TTL_MS - 1;
    await source.open(0, never);
    now += PASS_TTL_MS - 1;
    await source.open(0, never);
    now += PASS_TTL_MS;
    expect(await failure(source.open(0, never))).toMatchObject(refused);

    const old = new RemoteSource(new RemoteLink(options("source")));
    const renewed = new RemoteSource(new RemoteLink(options("source")));
    expect(await failure(old.open(0, never))).toMatchObject(refused);
    await renewed.open(0, never);
  });

  test("each refusal has the status and code the guide gives", async () => {
    await served();
    const { issued } = options("source");
    const authorization = `Bearer ${issued.pass}`;
    const other = randomUUID();
    const base = "/__orkestrator/transfer/v1";
    const body = frame(encodeFrameHeader({ file: 0 })) as Uint8Array<ArrayBuffer>;
    const ask = async (address: string, init: RequestInit = {}) => {
      const response = await fetch(`${url}${address}`, { method: "POST", body, ...init });
      const answer = Buffer.from(await response.arrayBuffer());
      const error = answer.length > 0 ? parseFrame(answer).header.error : null;
      return [response.status, (error as { code: string } | null)?.code ?? null];
    };
    const allowed = { headers: { authorization } };
    // Not an address of the route, or a browser: nothing is said.
    const nothing = [404, null];
    const browser = { headers: { authorization, origin: "https://example.test" } };
    expect(await ask(`${base}/${ID}/open`, browser)).toEqual(nothing);
    expect(await ask(`${base}/${ID}/open?file=0`, allowed)).toEqual(nothing);
    expect(await ask(`${base}/not-a-transfer/open`, allowed)).toEqual(nothing);
    expect(await ask(`${base}/${ID}/open`, { ...allowed, method: "GET", body: undefined })).toEqual(
      nothing,
    );
    // The rest does not tell an unknown transfer from a wrong pass.
    const refusedPass = [401, "pass-refused"];
    expect(await ask(`${base}/${ID}/open`)).toEqual(refusedPass);
    expect(await ask(`${base}/${other}/open`, allowed)).toEqual(refusedPass);
    // The right pass without the key it was issued to.
    expect(await ask(`${base}/${ID}/open`, allowed)).toEqual(refusedPass);
    for (const id of [ID, other])
      expect(await ask(`${base}/${id}/remove`, allowed)).toEqual([422, "unknown-operation"]);
  });

  test("only the greeting tells whether a transfer is open, to who knows its ID", async () => {
    await served();
    const greet = async (id: string) => {
      const response = await fetch(`${url}/__orkestrator/transfer/v1/${id}/hello`, {
        method: "POST",
        body: frame(encodeFrameHeader({ nonce: "n" })) as Uint8Array<ArrayBuffer>,
      });
      expect(response.status).toBe(200);
      return parseFrame(Buffer.from(await response.arrayBuffer())).header;
    };
    expect(await greet(ID)).toEqual({
      installationId: "serving-machine",
      signature: expect.any(String),
    });
    expect(await greet(randomUUID())).toEqual({
      installationId: "serving-machine",
      signature: null,
    });
  });
});

describe("identity", () => {
  test("the serving machine proves itself; another machine or key does not", async () => {
    ends.set(ID, { keys: serving });
    const { target } = options("source");
    await proveIdentity(target, never);
    expect(
      await failure(proveIdentity({ ...target, installationId: "expected" }, never)),
    ).toMatchObject({ kind: "identity", code: "wrong-machine" });
    expect(
      await failure(proveIdentity({ ...target, publicKey: calling.publicKey }, never)),
    ).toMatchObject({ kind: "identity", code: "wrong-machine" });
    expect(
      await failure(proveIdentity({ ...target, transferId: randomUUID() }, never)),
    ).toMatchObject({ kind: "pass", code: "unknown-transfer" });
    expect(bytes).toBe(0);
  });

  test("only encrypted addresses are used, and a bad certificate stops the route", () => {
    expect(safeRouteUrl("https://machine.test/x")).toBe("https://machine.test");
    expect(safeRouteUrl("http://127.0.0.1:81")).toBe("http://127.0.0.1:81");
    expect(() => safeRouteUrl("http://machine.test")).toThrow("encrypted");
    for (const code of [
      "CERT_HAS_EXPIRED",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
      "ERR_TLS_CERT_ALTNAME_INVALID",
    ])
      expect(connectionError(Object.assign(new Error("no"), { code })).kind).toBe("identity");
    expect(connectionError(new Error("reset")).kind).toBe("transient");
  });
});

test("waiting transfers take turns", async () => {
  const gate = new FairGate(1, 10);
  const order: string[] = [];
  let release = () => {};
  const first = gate.run("a", () => new Promise<void>((resolve) => (release = resolve)));
  const rest = ["a1", "a2", "b1", "a3", "b2"].map((name) =>
    gate.run(name[0]!, async () => {
      order.push(name);
    }),
  );
  release();
  await Promise.all([first, ...rest]);
  expect(order).toEqual(["a1", "b1", "a2", "b2", "a3"]);
});

test("a speed limit lets bytes through as they are earned", async () => {
  const limit = new SpeedLimit();
  // Without a limit nothing waits for a timer, not even a due one.
  const unlimited = limit.take(100 * MIB, never).then(() => "at once");
  expect(await Promise.race([unlimited, Bun.sleep(0).then(() => "later")])).toBe("at once");
  const started = performance.now();
  limit.set(10 * MIB);
  for (let count = 0; count < 5; count += 1) await limit.take(MIB, never);
  // Half a second's worth, of which a quarter was saved up.
  expect(performance.now() - started).toBeGreaterThan(200);
});
