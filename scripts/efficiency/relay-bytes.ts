#!/usr/bin/env bun
/**
 * Relay bytes on the client side of a command node (plan item 2009, G-1).
 *
 * Two running `dev:test` profiles on one host: `--command` attaches `--leaf`
 * as its node (once; it reuses an existing link), then a client of the
 * command node reads through the relay and the bytes it receives on the wire
 * are counted, before any decoding:
 *
 * - a relayed buffered read: `read_local_file` of a copy of a repository
 *   document placed in the leaf's fixture checkout (a transcript-sized prose
 *   surrogate; `relay-transcript-bytes.ts` reads a real Pi transcript);
 * - the relayed per-node event stream (`/__orkestrator/nodes/<id>/__orkestrator/events`)
 *   and the multiplexed leaf stream (`/__orkestrator/nodes/events`), while the
 *   leaf announces `--events` project renames.
 *
 * Every request asks for `accept-encoding: gzip, br`, as a browser does. The
 * gateway tokens are read from each profile's owner-only auth file in memory
 * and never printed. Output is JSON on stdout (byte counts, encodings,
 * timings), safe to keep in `output/efficiency/`.
 * Compare buffered results only when their sample SHA-256 matches. Older
 * runs against the retired report used different bytes.
 *
 *   bun scripts/efficiency/relay-bytes.ts --command r2009-cmd --leaf r2009-leaf
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createGunzip, gunzipSync, brotliDecompressSync } from "node:zlib";
import { BACKEND_HELLO_PATH } from "@orkestrator/protocol/backend-profile";
import { isBackendId, type BackendId } from "@orkestrator/protocol/federation";
import {
  GATEWAY_CONNECTED_EVENT,
  SseFrameDecoder,
  parseGatewayEventData,
} from "@orkestrator/protocol/gateway-event-stream";
import { multiplexedFrameNode } from "@orkestrator/protocol/multiplexed-relay-events";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";

export type Status = {
  browserUrl: string;
  authFile: string;
  testProject?: string;
  dataDir?: string;
};

const repositoryRoot = path.resolve(import.meta.dir, "../..");
// Frozen benchmark input: the retired efficiency report
// (git show 57152c1e1:docs/reports/2026-12-05-efficiency.md) with its 21 links into the
// retired plans/ folder rewritten as `git show 57152c1e1:plans/...` references, so the
// file is 100,980 bytes rather than the report's 100,765. Never edit it: before and after
// runs compare only when both read these exact bytes. That includes a link in it to a file
// later retired (4501 (retired), for one): it is benchmark input, not documentation, so the
// "Keep references current" rule does not reach it and no guard reads it as a reference.
// One name in it was since replaced by a label of equal length, so results from before that
// change were measured on content that differs in those bytes.
export const RELAY_SAMPLE_PATH = path.join(import.meta.dir, "fixtures", "relay-sample.txt");

export function readRelaySample(samplePath = RELAY_SAMPLE_PATH): {
  bytes: Buffer;
  sampleSha256: string;
} {
  const bytes = readFileSync(samplePath);
  return { bytes, sampleSha256: createHash("sha256").update(bytes).digest("hex") };
}

export function argument(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : fallback;
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function queryProfile(profile: string): SpawnSyncReturns<string> {
  return spawnSync("mise", ["run", "dev:status", "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
}

export function profileStatus(
  profile: string,
  query: (profile: string) => Pick<SpawnSyncReturns<string>, "status" | "stdout"> = queryProfile,
): Status {
  const command = query(profile);
  const notReady = () => new Error(`profile ${profile} is not a live agent-test profile`);
  if (command.status !== 0) throw notReady();
  const status = JSON.parse(command.stdout) as
    | (Status & {
        status?: string;
        flavor?: string;
        profile?: string;
        live?: Record<string, boolean>;
      })
    | null;
  const browserUrl = typeof status?.browserUrl === "string" && URL.parse(status.browserUrl);
  if (
    status?.status !== "ready" ||
    status.flavor !== "agent-test" ||
    status.profile !== profile ||
    !["launcher", "vite", "electron", "backend"].every((name) => status.live?.[name] === true) ||
    typeof status.authFile !== "string" ||
    !path.isAbsolute(status.authFile) ||
    !browserUrl ||
    browserUrl.protocol !== "http:" ||
    browserUrl.hostname !== "127.0.0.1" ||
    !browserUrl.port ||
    browserUrl.username ||
    browserUrl.password
  ) {
    throw notReady();
  }
  return status;
}

export function token(status: Status): string {
  const value = (JSON.parse(readFileSync(status.authFile, "utf8")) as { token?: unknown }).token;
  if (typeof value !== "string") throw new Error("the auth file has no token");
  return value;
}

export type Raw = { status: number; headers: http.IncomingHttpHeaders; wire: Buffer };

/**
 * One request; `wire` is the body as received, before any content decoding.
 * It asks for `gzip, br` as a browser does unless `acceptEncoding` says otherwise.
 */
export function request(
  base: string,
  bearer: string,
  method: string,
  pathname: string,
  body?: unknown,
  signal?: AbortSignal,
  acceptEncoding = "gzip, br",
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, base);
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const outgoing = http.request(
      url,
      {
        method,
        signal,
        timeout: 15_000,
        headers: {
          authorization: `Bearer ${bearer}`,
          "accept-encoding": acceptEncoding,
          ...(payload ? { "content-type": "application/json" } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            wire: Buffer.concat(chunks),
          }),
        );
        response.on("error", reject);
      },
    );
    outgoing.on("error", reject);
    outgoing.on("timeout", () => outgoing.destroy(new Error("Benchmark request timed out")));
    outgoing.end(payload);
  });
}

export function decoded(raw: Raw): Buffer {
  const encoding = raw.headers["content-encoding"];
  if (encoding === "gzip") return gunzipSync(raw.wire);
  if (encoding === "br") return brotliDecompressSync(raw.wire);
  return raw.wire;
}

export async function invoke<T>(
  base: string,
  bearer: string,
  command: string,
  args = {},
  signal?: AbortSignal,
): Promise<T> {
  const raw = await request(
    base,
    bearer,
    "POST",
    "/__orkestrator/invoke",
    { command, args },
    signal,
  );
  if (raw.status !== 200) throw new Error(`${command} answered ${raw.status}`);
  return (JSON.parse(decoded(raw).toString("utf8")) as { result: T }).result;
}

/** Count bytes from the stream head through delivery of the last project update. */
export function measureEventStream(
  base: string,
  bearer: string,
  pathname: string,
  options: {
    projectId: string;
    nodeId?: BackendId;
    events: number;
    drive: (signal: AbortSignal) => Promise<void>;
  },
): Promise<{
  status: number;
  encoding: string;
  wireBytes: number;
  decodedBytes: number;
  events: number;
}> {
  return new Promise((resolve, reject) => {
    const abort = new AbortController();
    const received = new Set<string>();
    const frames = new SseFrameDecoder();
    let driveStarted = false;
    let driveFinished = false;
    let settled = false;
    let gunzip: ReturnType<typeof createGunzip> | undefined;
    let wireBytes = 0;
    let decodedBytes = 0;
    const maxBytes = 16 * 1024 * 1024;
    const incomplete = () =>
      new Error(
        `Benchmark event sample incomplete (${received.size}/${options.events} project events)`,
      );
    const cleanup = () => {
      settled = true;
      clearTimeout(deadline);
      abort.abort();
      outgoing.destroy();
      gunzip?.destroy();
    };
    const fail = (error: unknown) => {
      if (settled) return;
      cleanup();
      reject(error);
    };
    const outgoing = http.request(
      new URL(pathname, base),
      {
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "text/event-stream",
          "accept-encoding": "gzip, br",
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const encoding = response.headers["content-encoding"] ?? "identity";
        response.on("error", fail);
        if (status !== 200 || (encoding !== "gzip" && encoding !== "identity")) {
          response.destroy();
          fail(new Error(`Unsupported benchmark event stream (HTTP ${status}, ${encoding})`));
          return;
        }
        const complete = () => {
          if (settled || !driveFinished || received.size < options.events) return;
          const result = { status, encoding, wireBytes, decodedBytes, events: received.size };
          cleanup();
          resolve(result);
        };
        response.on("data", (chunk: Buffer) => {
          wireBytes += chunk.byteLength;
          if (wireBytes > maxBytes)
            fail(new Error("Benchmark event stream exceeded its byte limit"));
        });
        if (encoding === "gzip") {
          gunzip = createGunzip();
          gunzip.on("error", fail);
        }
        const input = gunzip ?? response;
        input.on("end", () => {
          if (received.size < options.events) fail(incomplete());
        });
        const utf8 = new TextDecoder();
        input.on("data", (chunk: Buffer) => {
          if (settled) return;
          decodedBytes += chunk.byteLength;
          if (decodedBytes > maxBytes) {
            fail(new Error("Decoded benchmark event stream exceeded its byte limit"));
            return;
          }
          try {
            for (const frame of frames.push(utf8.decode(chunk, { stream: true }))) {
              if (
                !frame.data ||
                (options.nodeId && multiplexedFrameNode(frame.event) !== options.nodeId)
              )
                continue;
              const event = parseGatewayEventData(frame.data);
              if (!driveStarted && event?.event === GATEWAY_CONNECTED_EVENT) {
                driveStarted = true;
                void Promise.resolve()
                  .then(() => options.drive(abort.signal))
                  .then(() => {
                    driveFinished = true;
                    complete();
                  }, fail);
                continue;
              }
              const change = event?.payload as { resource?: string; id?: string } | null;
              if (
                driveStarted &&
                frame.id &&
                event?.event === RESOURCE_CHANGED_EVENT &&
                change?.resource === "project" &&
                change.id === options.projectId
              ) {
                received.add(frame.id);
                if (received.size > options.events) {
                  fail(new Error("Benchmark received more project events than it requested"));
                  return;
                }
              }
            }
            complete();
          } catch (error) {
            fail(error);
          }
        });
        if (gunzip) response.pipe(gunzip);
      },
    );
    const deadline = setTimeout(() => fail(incomplete()), 30_000);
    outgoing.on("error", fail);
    outgoing.end();
  });
}

type RegisteredNodes = { nodes: Array<{ nodeId: string; connection: { state: string } }> };

export async function benchmarkLeafId(leafBase: string, leafToken: string): Promise<BackendId> {
  const hello = await request(leafBase, leafToken, "GET", BACKEND_HELLO_PATH);
  if (hello.status !== 200) throw new Error(`Leaf hello answered ${hello.status}`);
  const { installationId } = JSON.parse(decoded(hello).toString("utf8")) as {
    installationId?: unknown;
  };
  if (!isBackendId(installationId)) throw new Error("Leaf hello returned no backend identity");
  return installationId;
}

export async function attachBenchmarkLeaf(
  commandBase: string,
  commandToken: string,
  leafBase: string,
  leafToken: string,
  expectedLeafId?: BackendId,
): Promise<BackendId> {
  const installationId = await benchmarkLeafId(leafBase, leafToken);
  if (expectedLeafId !== undefined && installationId !== expectedLeafId) {
    throw new Error("The leaf backend has changed. Seed this profile again before measuring.");
  }
  const nodes = await invoke<RegisteredNodes>(commandBase, commandToken, "list_nodes");
  const routes = [
    { id: "loopback", kind: "https", enabled: true, origin: new URL(leafBase).origin },
  ];
  if (nodes.nodes.some((node) => node.nodeId === installationId)) {
    // A restarted leaf profile may listen on a new port.
    await invoke(commandBase, commandToken, "update_node", {
      nodeId: installationId,
      routes,
      token: leafToken,
    });
    await invoke(commandBase, commandToken, "reconnect_node", { nodeId: installationId });
  } else {
    const attached = await invoke<{ nodeId: string }>(commandBase, commandToken, "add_node", {
      routes,
      token: leafToken,
      displayName: "Relay bytes leaf",
    });
    if (attached.nodeId !== installationId) throw new Error("Attached leaf identity changed");
  }
  return installationId;
}

/** Waits until the command node reports the leaf connected. */
export async function waitForConnectedLeaf(
  commandBase: string,
  commandToken: string,
  nodeId: BackendId,
): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const list = await invoke<RegisteredNodes>(commandBase, commandToken, "list_nodes");
    if (list.nodes.some((node) => node.nodeId === nodeId && node.connection.state === "connected"))
      return;
    if (Date.now() > deadline) throw new Error("the leaf did not connect");
    await new Promise((done) => setTimeout(done, 1_000));
  }
}

async function main(): Promise<void> {
  const commandStatus = profileStatus(argument("command"));
  const leafStatus = profileStatus(argument("leaf"));
  const events = Number(argument("events", "40"));
  if (!Number.isSafeInteger(events) || events < 1 || events > 1000) {
    throw new Error("--events must be an integer between 1 and 1000");
  }
  const commandBase = commandStatus.browserUrl;
  const leafBase = leafStatus.browserUrl;
  if (!leafStatus.testProject) throw new Error("The leaf profile requires a fixture project");
  const commandToken = token(commandStatus);
  const leafToken = token(leafStatus);

  const nodeId = await attachBenchmarkLeaf(commandBase, commandToken, leafBase, leafToken);
  await waitForConnectedLeaf(commandBase, commandToken, nodeId);

  // A transcript-sized prose body in a local environment's worktree on the
  // leaf (`read_local_file` reads only registered worktrees).
  const projects = await invoke<Array<{ id: string; name: string; localPath?: string }>>(
    leafBase,
    leafToken,
    "get_projects",
  );
  const project = projects.find((entry) => entry.localPath === leafStatus.testProject);
  if (!project) throw new Error("The leaf fixture project is not registered");
  type Env = {
    id: string;
    status?: string;
    environmentType?: string;
    worktreePath?: string | null;
  };
  const localWorktree = async () =>
    (await invoke<Env[]>(leafBase, leafToken, "get_environments", { projectId: project.id })).find(
      (environment) => environment.environmentType === "local" && environment.worktreePath,
    )?.worktreePath ?? null;
  let worktreePath = await localWorktree();
  if (!worktreePath) {
    const existing = (
      await invoke<Env[]>(leafBase, leafToken, "get_environments", { projectId: project.id })
    ).find((environment) => environment.environmentType === "local");
    const environment =
      existing ??
      (await invoke<Env>(leafBase, leafToken, "create_environment", {
        projectId: project.id,
        name: "relay-bytes",
        environmentType: "local",
      }));
    await invoke(leafBase, leafToken, "start_environment", { environmentId: environment.id });
    const until = Date.now() + 120_000;
    while (!(worktreePath = await localWorktree())) {
      if (Date.now() > until) throw new Error("the leaf's local environment has no worktree");
      await new Promise((done) => setTimeout(done, 1_000));
    }
  }
  const sample = "relay-bytes-sample.md";
  const { bytes, sampleSha256 } = readRelaySample();
  writeFileSync(path.join(worktreePath, sample), bytes);
  const relayBase = `/__orkestrator/nodes/${encodeURIComponent(nodeId)}`;
  const read = await request(
    commandBase,
    commandToken,
    "POST",
    `${relayBase}/__orkestrator/invoke`,
    {
      command: "read_local_file",
      args: { filePath: sample, worktreePath },
    },
  );
  if (read.status !== 200) throw new Error(`Relayed fixture read answered ${read.status}`);
  const readDecoded = decoded(read);

  const drive = async (signal: AbortSignal) => {
    for (let index = 0; index < events; index += 1) {
      await invoke(
        leafBase,
        leafToken,
        "update_project",
        {
          projectId: project.id,
          updates: { name: project.name },
        },
        signal,
      );
    }
  };
  const sampleOptions = { drive, events, projectId: project.id };
  const relayedEvents = await measureEventStream(
    commandBase,
    commandToken,
    `${relayBase}/__orkestrator/events?excludeEvents=terminal-output-`,
    sampleOptions,
  );
  const workspace = await invoke<{ workspaceId: string }>(
    commandBase,
    commandToken,
    "open_node_workspace",
    { nodeId },
  );
  const multiplexed = await measureEventStream(
    commandBase,
    commandToken,
    `/__orkestrator/nodes/events?nodes=${encodeURIComponent(nodeId)}&workspace.${encodeURIComponent(nodeId)}=${encodeURIComponent(workspace.workspaceId)}`,
    { ...sampleOptions, nodeId },
  );

  console.log(
    JSON.stringify(
      {
        measuredAt: new Date().toISOString(),
        relayedRead: {
          sampleSha256,
          status: read.status,
          encoding: read.headers["content-encoding"] ?? "identity",
          wireBytes: read.wire.byteLength,
          decodedBytes: readDecoded.byteLength,
        },
        relayedEventStream: relayedEvents,
        multiplexedStream: multiplexed,
      },
      null,
      2,
    ),
  );
}

if (import.meta.main) await main();
