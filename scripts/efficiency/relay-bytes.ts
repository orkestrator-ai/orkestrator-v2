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
 *   body; the profiles run no agent, so there is no real transcript);
 * - the relayed per-node event stream (`/__orkestrator/nodes/<id>/__orkestrator/events`)
 *   and the multiplexed leaf stream (`/__orkestrator/nodes/events`), while the
 *   leaf announces `--events` project renames.
 *
 * Every request asks for `accept-encoding: gzip, br`, as a browser does. The
 * gateway tokens are read from each profile's owner-only auth file in memory
 * and never printed. Output is JSON on stdout (byte counts, encodings,
 * timings), safe to keep in `output/efficiency/`.
 *
 *   bun scripts/efficiency/relay-bytes.ts --command r2009-cmd --leaf r2009-leaf
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { gunzipSync, brotliDecompressSync } from "node:zlib";

type Status = {
  status?: string;
  browserUrl?: string;
  authFile?: string;
  testProject?: string;
};

const repositoryRoot = path.resolve(import.meta.dir, "../..");

function argument(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : fallback;
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function profileStatus(profile: string): Status {
  const command = spawnSync("mise", ["run", "dev:status", "--profile", profile, "--json"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  const status = JSON.parse(command.stdout) as Status;
  if (status.status !== "ready") throw new Error(`profile ${profile} is not ready`);
  return status;
}

function token(status: Status): string {
  const value = (JSON.parse(readFileSync(status.authFile!, "utf8")) as { token?: unknown }).token;
  if (typeof value !== "string") throw new Error("the auth file has no token");
  return value;
}

type Raw = { status: number; headers: http.IncomingHttpHeaders; wire: Buffer };

/** One request; `wire` is the body as received, before any content decoding. */
function request(
  base: string,
  bearer: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, base);
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const outgoing = http.request(
      url,
      {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          "accept-encoding": "gzip, br",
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
    outgoing.end(payload);
  });
}

function decoded(raw: Raw): Buffer {
  const encoding = raw.headers["content-encoding"];
  if (encoding === "gzip") return gunzipSync(raw.wire, { finishFlush: 2 });
  if (encoding === "br") return brotliDecompressSync(raw.wire);
  return raw.wire;
}

async function invoke<T>(base: string, bearer: string, command: string, args = {}): Promise<T> {
  const raw = await request(base, bearer, "POST", "/__orkestrator/invoke", { command, args });
  const text = decoded(raw).toString("utf8");
  if (raw.status !== 200) throw new Error(`${command} answered ${raw.status}`);
  return (JSON.parse(text) as { result: T }).result;
}

/** Bytes a streaming response delivers on the wire while `drive` runs. */
function stream(
  base: string,
  bearer: string,
  pathname: string,
  drive: () => Promise<void>,
): Promise<{ status: number; encoding: string; wireBytes: number; decodedBytes: number }> {
  return new Promise((resolve, reject) => {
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
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        // Let the stream open and replay settle before the counted window.
        setTimeout(() => {
          chunks.length = 0;
          void drive()
            .then(() => new Promise((done) => setTimeout(done, 1_500)))
            .then(() => {
              const wire = Buffer.concat(chunks);
              const encoding = String(response.headers["content-encoding"] ?? "identity");
              outgoing.destroy();
              resolve({
                status: response.statusCode ?? 0,
                encoding,
                wireBytes: wire.byteLength,
                decodedBytes: -1,
              });
            }, reject);
        }, 2_000);
      },
    );
    outgoing.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
    });
    outgoing.end();
  });
}

async function main(): Promise<void> {
  const commandStatus = profileStatus(argument("command"));
  const leafStatus = profileStatus(argument("leaf"));
  const events = Number(argument("events", "40"));
  const commandBase = commandStatus.browserUrl!;
  const commandToken = token(commandStatus);
  const leafToken = token(leafStatus);

  const nodes = await invoke<{ nodes: Array<{ nodeId: string; connection: { state: string } }> }>(
    commandBase,
    commandToken,
    "list_nodes",
  );
  let nodeId = nodes.nodes[0]?.nodeId;
  const routes = [
    {
      id: "loopback",
      kind: "https",
      enabled: true,
      origin: new URL(leafStatus.browserUrl!).origin,
    },
  ];
  if (!nodeId) {
    const attached = await invoke<{ nodeId: string }>(commandBase, commandToken, "add_node", {
      routes,
      token: leafToken,
      displayName: "Relay bytes leaf",
    });
    nodeId = attached.nodeId;
  } else {
    // A restarted leaf profile listens on a new port.
    await invoke(commandBase, commandToken, "update_node", { nodeId, routes, token: leafToken });
    await invoke(commandBase, commandToken, "reconnect_node", { nodeId });
  }
  const deadline = Date.now() + 90_000;
  for (;;) {
    const list = await invoke<{ nodes: Array<{ nodeId: string; connection: { state: string } }> }>(
      commandBase,
      commandToken,
      "list_nodes",
    );
    if (list.nodes.some((node) => node.nodeId === nodeId && node.connection.state === "connected"))
      break;
    if (Date.now() > deadline) throw new Error("the leaf did not connect");
    await new Promise((done) => setTimeout(done, 1_000));
  }

  // A transcript-sized prose body in a local environment's worktree on the
  // leaf (`read_local_file` reads only registered worktrees).
  const leafBase = leafStatus.browserUrl!;
  const projects = await invoke<Array<{ id: string; name: string }>>(
    leafBase,
    leafToken,
    "get_projects",
  );
  const project = projects[0];
  if (!project) throw new Error("the leaf has no project");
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
  copyFileSync(
    path.join(repositoryRoot, "docs/reports/2026-12-05-efficiency.md"),
    path.join(worktreePath, sample),
  );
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
  const readDecoded = decoded(read);

  const drive = async () => {
    for (let index = 0; index < events; index += 1) {
      await invoke(leafStatus.browserUrl!, leafToken, "update_project", {
        projectId: project.id,
        updates: { name: `${project.name}` },
      }).catch(() => undefined);
    }
  };
  const relayedEvents = await stream(
    commandBase,
    commandToken,
    `${relayBase}/__orkestrator/events?excludeEvents=terminal-output-`,
    drive,
  );
  const workspace = await invoke<{ workspaceId: string }>(
    commandBase,
    commandToken,
    "open_node_workspace",
    { nodeId },
  ).catch(() => null);
  const multiplexed = workspace
    ? await stream(
        commandBase,
        commandToken,
        `/__orkestrator/nodes/events?nodes=${encodeURIComponent(nodeId)}&workspace.${encodeURIComponent(nodeId)}=${encodeURIComponent(workspace.workspaceId)}`,
        drive,
      )
    : null;

  console.log(
    JSON.stringify(
      {
        measuredAt: new Date().toISOString(),
        relayedRead: {
          status: read.status,
          encoding: read.headers["content-encoding"] ?? "identity",
          wireBytes: read.wire.byteLength,
          decodedBytes: readDecoded.byteLength,
        },
        relayedEventStream: { ...relayedEvents, events },
        multiplexedStream: multiplexed ? { ...multiplexed, events } : "no workspace",
      },
      null,
      2,
    ),
  );
}

await main();
