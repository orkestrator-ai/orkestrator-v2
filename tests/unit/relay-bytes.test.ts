import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { constants, createGzip } from "node:zlib";

import {
  attachBenchmarkLeaf,
  measureEventStream,
  profileStatus,
  readRelaySample,
  token,
} from "../../scripts/efficiency/relay-bytes.js";
import type { BackendId } from "@orkestrator/protocol/federation";
import { encodeMultiplexedNodeFrame } from "@orkestrator/protocol/multiplexed-relay-events";

const LEAF = "bk_measurement" as BackendId;
const servers: Server[] = [];

test("reads and fingerprints the frozen default relay sample", () => {
  const sample = readRelaySample();
  expect(sample.bytes.byteLength).toBe(100_980);
  expect(sample.sampleSha256).toBe(
    "513cb6720dcf2c8b20d46a85ab8f2eddfb9aa85931ef87fef6b7205a40a2a892",
  );
  expect(readRelaySample().sampleSha256).toBe(sample.sampleSha256);

  const directory = mkdtempSync(path.join(os.tmpdir(), "relay-sample-"));
  try {
    const changedPath = path.join(directory, "sample.txt");
    sample.bytes.writeUInt8(sample.bytes.readUInt8(0) ^ 1);
    writeFileSync(changedPath, sample.bytes);
    expect(readRelaySample(changedPath).sampleSha256).not.toBe(sample.sampleSha256);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stale ready manifest is rejected before the benchmark reads credentials", () => {
  const profile = {
    profile: "fixture",
    flavor: "agent-test",
    status: "ready",
    browserUrl: "http://127.0.0.1:1/",
    authFile: "/nonexistent-relay-benchmark-auth-file",
    live: { launcher: false, vite: true, electron: true, backend: true },
  };
  const stdout = JSON.stringify(profile);
  for (const status of [1, 0]) {
    expect(() => token(profileStatus("fixture", () => ({ status, stdout })))).toThrow(
      "profile fixture is not a live agent-test profile",
    );
  }
  const live = { ...profile, live: { ...profile.live, launcher: true } };
  expect(profileStatus("fixture", () => ({ status: 0, stdout: JSON.stringify(live) }))).toEqual(
    live,
  );
  expect(() =>
    profileStatus("fixture", () => ({ status: 1, stdout: JSON.stringify(live) })),
  ).toThrow("profile fixture is not a live agent-test profile");
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
});

test("the benchmark attaches and then updates the requested identity with an unrelated node first", async () => {
  const leaf = await serve((_request, response) =>
    response.end(JSON.stringify({ installationId: LEAF })),
  );
  const unrelated = {
    nodeId: "bk_unrelated",
    routes: [{ origin: "https://unrelated.test" }],
    token: "fixture",
  };
  const registrations = [structuredClone(unrelated)];
  const mutations: Array<[string, string]> = [];
  const command = await serve(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { command, args } = JSON.parse(Buffer.concat(chunks).toString()) as {
      command: string;
      args: typeof unrelated;
    };
    switch (command) {
      case "list_nodes":
        response.end(JSON.stringify({ result: { nodes: registrations } }));
        return;
      case "add_node":
        registrations.push({ ...args, nodeId: LEAF });
        mutations.push([command, LEAF]);
        response.end(JSON.stringify({ result: { nodeId: LEAF } }));
        return;
      case "update_node":
        Object.assign(
          registrations.find((entry) => entry.nodeId === args.nodeId)!,
          args,
        );
        break;
      case "reconnect_node":
        break;
      default:
        response.writeHead(400).end();
        return;
    }
    mutations.push([command, args.nodeId]);
    response.end(JSON.stringify({ result: null }));
  });

  await expect(attachBenchmarkLeaf(command, "command-token", leaf, "leaf-token")).resolves.toBe(
    LEAF,
  );
  await expect(attachBenchmarkLeaf(command, "command-token", leaf, "leaf-token")).resolves.toBe(
    LEAF,
  );
  expect(registrations[0]).toEqual(unrelated);
  expect(mutations).toEqual([
    ["add_node", LEAF],
    ["update_node", LEAF],
    ["reconnect_node", LEAF],
  ]);
});

test("a reseeded backend identity is required before changing the command registry", async () => {
  const leaf = await serve((_request, response) =>
    response.end(JSON.stringify({ installationId: LEAF })),
  );
  let requests = 0;
  const command = await serve((_request, response) => {
    requests += 1;
    response.writeHead(500).end();
  });
  await expect(
    attachBenchmarkLeaf(command, "command-token", leaf, "leaf-token", "bk_old" as BackendId),
  ).rejects.toThrow("Seed this profile again");
  expect(requests).toBe(0);
});

const CONNECTED = '{"event":"gateway.connected","payload":{"status":"fresh"}}';
const change = (projectId: string) =>
  JSON.stringify({ event: "resource-changed", payload: { resource: "project", id: projectId } });

test("the multiplexed gzip sample counts distinct matching frames and waits for late delivery", async () => {
  const writer = Promise.withResolvers<ReturnType<typeof createGzip>>();
  const driveStarted = Promise.withResolvers<void>();
  const base = await serve((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
    const gzip = createGzip({ flush: constants.Z_SYNC_FLUSH });
    gzip.pipe(response);
    response.once("close", () => gzip.destroy());
    gzip.write(encodeMultiplexedNodeFrame(LEAF, "g:0", CONNECTED));
    writer.resolve(gzip);
  });
  const sample = measureEventStream(base, "fixture", "/events", {
    nodeId: LEAF,
    projectId: "sample",
    events: 2,
    async drive() {
      driveStarted.resolve();
    },
  });
  const gzip = await writer.promise;
  await driveStarted.promise;
  const first = encodeMultiplexedNodeFrame(LEAF, "g:1", change("sample"));
  gzip.write(first);
  gzip.write(first);
  gzip.write(encodeMultiplexedNodeFrame(LEAF, "g:2", change("different")));
  gzip.write(encodeMultiplexedNodeFrame("bk_other" as BackendId, "g:3", change("sample")));
  const last = encodeMultiplexedNodeFrame(LEAF, "g:4", change("sample"));
  gzip.write(last);
  const measured = await sample;
  expect(measured).toMatchObject({ status: 200, encoding: "gzip", events: 2 });
  expect(measured.decodedBytes).toBe(
    Buffer.byteLength(
      encodeMultiplexedNodeFrame(LEAF, "g:0", CONNECTED) +
        first +
        first +
        encodeMultiplexedNodeFrame(LEAF, "g:2", change("different")) +
        encodeMultiplexedNodeFrame("bk_other" as BackendId, "g:3", change("sample")) +
        last,
    ),
  );
  expect(measured.wireBytes).toBeLessThan(measured.decodedBytes);
});

test("a failed write rejects the sample and closes its stream", async () => {
  const closed = Promise.withResolvers<void>();
  const base = await serve((_request, response) => {
    response.once("close", closed.resolve);
    response.write(`data: ${CONNECTED}\n\n`);
  });
  await expect(
    measureEventStream(base, "fixture", "/events", {
      projectId: "sample",
      events: 2,
      async drive() {
        throw new Error("update_project answered 500");
      },
    }),
  ).rejects.toThrow("update_project answered 500");
  await closed.promise;
});

test("an incomplete stream reports delivered events even when all writes returned", async () => {
  const writer = Promise.withResolvers<ServerResponse>();
  const base = await serve((_request, response) => {
    response.write(`data: ${CONNECTED}\n\n`);
    writer.resolve(response);
  });
  await expect(
    measureEventStream(base, "fixture", "/events", {
      projectId: "sample",
      events: 2,
      async drive() {
        (await writer.promise).end(`id: g:1\ndata: ${change("sample")}\n\n`);
      },
    }),
  ).rejects.toThrow("incomplete (1/2 project events)");
});
