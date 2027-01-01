import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { flushMicrotasks } from "@orkestrator/protocol/testing/manual-clock";
import { BackendRuntime } from "../backend-runtime.js";
import type { CommandContext } from "../commands/context.js";
import {
  OPENCODE_LOAD_TIMEOUT_MESSAGE,
  withOpenCode2HostDatabaseServer,
} from "./host-database-server.js";
import { createOpenCodeProviderLogin } from "./provider-login.js";
import { refreshHostModelCatalog } from "../host-model-catalog/refresh.js";
import { openCode2LegacyReconcileMarker } from "./credential-upgrade.js";
import { FakeOpenCode2Server, fakeOpenCode2Model } from "./fake-server.test-support.js";
import { openCode2ServerKey } from "./host-server-state.js";
import { openCode2HostPaths } from "./server.js";
import { StorageService } from "../storage/service.js";

type FakeChild = ChildProcessWithoutNullStreams & { exited: boolean };

let appRoot = "";
let storage: StorageService;
let runtime: BackendRuntime;
let children: FakeChild[] = [];
let spawns: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; cwd?: string }> = [];
let servers: Array<ReturnType<typeof Bun.serve>> = [];
let fakes: FakeOpenCode2Server[] = [];
let savedXdgDataHome: string | undefined;
let nextPid = 520_000;

// Fake values only; nothing here is a real credential.
const FILE_KEY = "sk-fake-file-key";
const STORE_KEY = "sk-fake-store-key";

function createFakeChild(): FakeChild {
  const emitter = new EventEmitter() as unknown as FakeChild;
  const stream = () => Object.assign(new EventEmitter(), { resume: () => undefined });
  Object.assign(emitter, {
    pid: nextPid++,
    exitCode: null,
    signalCode: null,
    killed: false,
    exited: false,
    stdout: stream(),
    stderr: stream(),
    kill: () => true,
  });
  return emitter;
}

/** A spawn that answers as a 2.x server on the `--port` it was given. */
function serveAs2x(
  spawned: { args: string[] },
  routes: (url: URL, request: Request) => Response | Promise<Response> | undefined = () =>
    undefined,
) {
  const port = Number(spawned.args[spawned.args.indexOf("--port") + 1]);
  servers.push(
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch: (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/info") return Response.json({ version: "2.2.6" });
        const answer = routes(url, request);
        if (answer) return answer;
        // Loaded unless the test's own routes say otherwise.
        if (url.pathname === "/api/agent") return Response.json({ data: [] });
        if (url.pathname === "/api/plugin") return Response.json({ data: [{ id: "builtin" }] });
        return new Response(null, { status: 404 });
      },
    }),
  );
}

let onSpawn: (spawned: { args: string[] }) => void = serveAs2x;

async function forward(fake: FakeOpenCode2Server, url: URL, request: Request): Promise<Response> {
  const body = request.method === "GET" ? undefined : await request.text();
  return fetch(`${fake.baseUrl}${url.pathname}${url.search}`, {
    method: request.method,
    headers: request.headers,
    ...(body ? { body } : {}),
  });
}

/** A spawned private server whose routes are a shared stateful fake's, counting credential writes. */
function forwardTo(fake: FakeOpenCode2Server, writes: { count: number }) {
  return (spawned: { args: string[] }) =>
    serveAs2x(spawned, (url, request) => {
      if (url.pathname === "/api/credential" && request.method === "POST") writes.count += 1;
      return forward(fake, url, request);
    });
}

function fakeServer(): FakeOpenCode2Server {
  const fake = new FakeOpenCode2Server();
  fakes.push(fake);
  return fake;
}

/** The host's `auth.json`, as an agent-test start locates it (`$XDG_DATA_HOME/opencode`). */
async function writeAuthFile(contents: unknown): Promise<void> {
  const file = path.join(process.env.XDG_DATA_HOME!, "opencode", "auth.json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(contents));
}

function recordRunning(environmentId: string, port: number, coordinator?: unknown) {
  const child = createFakeChild();
  runtime.localServers.adoptProcess(openCode2ServerKey(environmentId), child);
  runtime.localServers.openCode2.record(environmentId, {
    child,
    port,
    password: "pw",
    directory: "/work",
    ...(coordinator ? { coordinator } : {}),
  } as never);
}

function context(): CommandContext {
  return {
    // The agent-test flavour reads `auth.json` from XDG_DATA_HOME, which each
    // test points at its own directory: never the developer's real logins.
    runtimeFlavor: "agent-test",
    appRoot,
    resourceRoot: appRoot,
    toolchainBinDir: path.join(appRoot, "bin"),
    storage,
    emit: () => undefined,
    runtime,
  } as unknown as CommandContext;
}

beforeEach(async () => {
  appRoot = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-oc2-host-db-"));
  savedXdgDataHome = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = path.join(appRoot, "xdg-data");
  await fs.mkdir(path.join(appRoot, "bin"), { recursive: true });
  await fs.writeFile(path.join(appRoot, "bin", "opencode2"), "");
  storage = new StorageService(path.join(appRoot, "data"));
  await storage.init();
  children = [];
  spawns = [];
  servers = [];
  fakes = [];
  onSpawn = serveAs2x;
  runtime = new BackendRuntime({
    emit: () => undefined,
    localServers: {
      spawn: ((
        command: string,
        args: string[],
        options: { env?: NodeJS.ProcessEnv; cwd?: string },
      ) => {
        spawns.push({ command, args, env: options.env ?? {}, cwd: options.cwd });
        const child = createFakeChild();
        children.push(child);
        onSpawn({ args });
        return child;
      }) as never,
      terminateProcessTree: mock(async (child: { pid?: number }) => {
        const target = children.find((candidate) => candidate.pid === child.pid);
        if (target) target.exited = true;
        return true;
      }) as never,
    },
  });
});

afterEach(async () => {
  for (const server of servers) server.stop(true);
  for (const fake of fakes) fake.stop();
  runtime.shutdown();
  if (savedXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedXdgDataHome;
  await fs.rm(appRoot, { recursive: true, force: true });
});

const OWN_PROVIDERS = [
  { id: "opencode", name: "OpenCode", methods: [{ type: "key", label: "API key" }] },
  { id: "opencode-go", name: "OpenCode Go", methods: [{ type: "key" }] },
];

/**
 * A private server as 2.2.7 and later start (measured on 2.6.6): it answers
 * at once, with no providers and only some models, and lists its plugins only
 * once everything has loaded, here on the `pluginReads`th read.
 */
function loadLate(fake: FakeOpenCode2Server, pluginReads: number) {
  const { plugins } = fake;
  const models = [
    fakeOpenCode2Model("anthropic", "claude", []),
    fakeOpenCode2Model("opencode", "zen", []),
  ];
  let reads = 0;
  fake.plugins = [];
  fake.providers = [];
  fake.models = models.slice(0, 1);
  fake.integrations = [];
  onSpawn = (spawned) =>
    serveAs2x(spawned, (url, request) => {
      if (url.pathname === "/api/plugin") {
        reads += 1;
        fake.integrations = [{ id: "anthropic", name: "Anthropic", methods: [{ type: "key" }] }];
        if (reads >= pluginReads) {
          fake.plugins = plugins;
          fake.models = models;
          fake.integrations = [...fake.integrations, ...OWN_PROVIDERS];
        }
      }
      return forward(fake, url, request);
    });
}

describe("withOpenCode2HostDatabaseServer", () => {
  test("starts a private server on the host database, uses it and stops it", async () => {
    onSpawn = (spawned) =>
      serveAs2x(spawned, (url) =>
        url.pathname === "/api/provider" ? Response.json({ data: ["listed"] }) : undefined,
      );
    const answer = await withOpenCode2HostDatabaseServer(context(), (client) =>
      client.api("GET", "/api/provider", "provider list", {}),
    );
    expect(answer).toEqual(["listed"]);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.command).toBe(path.join(appRoot, "bin", "opencode2"));
    expect(spawns[0]!.args.slice(0, 3)).toEqual(["serve", "--hostname", "127.0.0.1"]);
    expect(spawns[0]!.env.OPENCODE_DB).toBe(openCode2HostPaths(storage.getDataDir()).database);
    expect(spawns[0]!.env.OPENCODE_PASSWORD).toBeTruthy();
    expect(spawns[0]!.cwd).toBe(path.join(storage.getDataDir(), "model-catalog-probe"));
    expect(children[0]!.exited).toBe(true);
    expect(runtime.localServers.processCount()).toBe(0);
  });

  test("stops the private server when its use fails", async () => {
    await expect(
      withOpenCode2HostDatabaseServer(context(), async () => {
        throw new Error("use failed");
      }),
    ).rejects.toThrow("use failed");
    expect(children[0]!.exited).toBe(true);
    expect(runtime.localServers.processCount()).toBe(0);
  });

  test("uses a running host server unless a private one is asked for", async () => {
    const running = fakeServer();
    recordRunning("env-1", Number(new URL(running.baseUrl).port));
    const shared = await withOpenCode2HostDatabaseServer(context(), async (client) => client);
    expect(shared.baseUrl).toBe(running.baseUrl);
    // The probe location, never the environment's worktree.
    expect(shared.directory).toBe(path.join(storage.getDataDir(), "model-catalog-probe"));
    expect(spawns).toEqual([]);
    const separate = await withOpenCode2HostDatabaseServer(context(), async (client) => client, {
      private: true,
    });
    expect(separate.baseUrl).not.toBe(running.baseUrl);
    expect(spawns).toHaveLength(1);
  });

  test("host discovery through a running environment's server never reads that project's location", async () => {
    // The environment's location (its worktree's opencode.json) adds a
    // project-only provider; any other location has only the global one.
    const directories: Array<string | null> = [];
    const environmentServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        const url = new URL(request.url);
        const directory = request.headers.get("x-opencode-directory");
        if (url.pathname === "/api/credential") return Response.json({ data: [] });
        if (url.pathname === "/api/agent") return Response.json({ data: [] });
        if (url.pathname === "/api/plugin") return Response.json({ data: [{ id: "builtin" }] });
        if (url.pathname !== "/api/model") return new Response(null, { status: 404 });
        directories.push(directory);
        const models = [{ id: "global-model", providerID: "global" }];
        if (directory === "/work") models.push({ id: "secret-model", providerID: "project-only" });
        return Response.json({ location: {}, data: models });
      },
    });
    servers.push(environmentServer);
    recordRunning("env-1", environmentServer.port!);
    const models = await withOpenCode2HostDatabaseServer(context(), (client) =>
      client.api<Array<{ providerID: string }>>("GET", "/api/model", "model list", {}),
    );
    expect(models.map((model) => model.providerID)).toEqual(["global"]);
    expect(directories).toEqual([path.join(storage.getDataDir(), "model-catalog-probe")]);
    expect(spawns).toEqual([]);
  });

  test("a coordinator's server is never used for host work", async () => {
    recordRunning("coordinator:ws:conv", 4343, {
      policy: { id: "coordinator-read-only" },
      research: { mode: "off", servers: [] },
      signature: "sig",
    });
    const client = await withOpenCode2HostDatabaseServer(context(), async (value) => value);
    expect(client.baseUrl).not.toBe("http://127.0.0.1:4343");
    expect(spawns).toHaveLength(1);
  });

  test("the first use reconciles a preview-era database with auth.json, through a private server", async () => {
    // Signed in through 1.x while the preview was off; the database still
    // holds a login since signed out.
    await writeAuthFile({ anthropic: { type: "api", key: FILE_KEY } });
    const fake = fakeServer();
    fake.credentials.push({
      id: "cred_old",
      integrationID: "openai",
      label: "x",
      active: true,
      value: { type: "key", key: STORE_KEY },
    });
    const writes = { count: 0 };
    onSpawn = forwardTo(fake, writes);
    const listed = await withOpenCode2HostDatabaseServer(context(), (client) =>
      client.api<Array<{ integrationID: string }>>("GET", "/api/credential", "list", {}),
    );
    // `use` already sees the reconciled logins: no local environment started.
    expect(listed.map((entry) => entry.integrationID)).toEqual(["anthropic"]);
    expect(fake.credentials.map((entry) => entry.value)).toEqual([{ type: "key", key: FILE_KEY }]);
    const marker = openCode2LegacyReconcileMarker(storage.getDataDir());
    expect(await fs.readFile(marker, "utf8")).not.toContain(FILE_KEY);
    expect(writes.count).toBe(1);

    // Marker-gated: a later use changes nothing the database now owns.
    fake.credentials.push({
      id: "cred_new",
      integrationID: "xai",
      label: "x",
      active: true,
      value: { type: "key", key: STORE_KEY },
    });
    await withOpenCode2HostDatabaseServer(context(), async () => undefined);
    expect(fake.credentials.map((entry) => entry.integrationID)).toEqual(["anthropic", "xai"]);
    expect(writes.count).toBe(1);
  });

  test("the first use reconciles through a running server too", async () => {
    await writeAuthFile({ anthropic: { type: "api", key: FILE_KEY } });
    const fake = fakeServer();
    recordRunning("env-1", Number(new URL(fake.baseUrl).port));
    await withOpenCode2HostDatabaseServer(context(), async () => undefined);
    expect(fake.credentials.map((entry) => entry.integrationID)).toEqual(["anthropic"]);
    expect(spawns).toEqual([]);
  });

  test("concurrent first users share one reconcile", async () => {
    await writeAuthFile({
      anthropic: { type: "api", key: FILE_KEY },
      openai: { type: "api", key: FILE_KEY },
    });
    const fake = fakeServer();
    const writes = { count: 0 };
    onSpawn = forwardTo(fake, writes);
    await Promise.all([
      withOpenCode2HostDatabaseServer(context(), async () => undefined),
      withOpenCode2HostDatabaseServer(context(), async () => undefined),
      withOpenCode2HostDatabaseServer(context(), async () => undefined),
    ]);
    expect(writes.count).toBe(2);
    expect(fake.credentials.map((entry) => entry.integrationID).sort()).toEqual([
      "anthropic",
      "openai",
    ]);
  });

  test("refuses to start once shutdown has begun", async () => {
    runtime.localServers.closeAdmission();
    await expect(withOpenCode2HostDatabaseServer(context(), async () => undefined)).rejects.toThrow(
      "shutting down",
    );
    expect(spawns).toEqual([]);
  });
});

describe("a server whose providers load late", () => {
  const providerIds = (snapshot: { providers: Array<{ id: string }> }) =>
    snapshot.providers.map((provider) => provider.id).sort();

  test("the provider list is read once everything has loaded, never empty or partial", async () => {
    loadLate(fakeServer(), 4);
    const snapshot = await createOpenCodeProviderLogin().listProviders(context());
    expect(providerIds(snapshot)).toEqual(["anthropic", "opencode", "opencode-go"]);
  });

  test("a running environment's server is waited for too: its probe location is fresh", async () => {
    const fake = fakeServer();
    loadLate(fake, 3);
    onSpawn({ args: ["--port", "0"] });
    recordRunning("env-1", servers.at(-1)!.port!);
    const snapshot = await createOpenCodeProviderLogin().listProviders(context());
    expect(providerIds(snapshot)).toEqual(["anthropic", "opencode", "opencode-go"]);
    expect(spawns).toEqual([]);
  });

  test("a key is saved only once its provider is known", async () => {
    const fake = fakeServer();
    loadLate(fake, 3);
    await createOpenCodeProviderLogin({ loginExportFile: () => undefined }).setApiKey(
      context(),
      "opencode-go",
      STORE_KEY,
    );
    expect(fake.credentials.map((entry) => entry.integrationID)).toEqual(["opencode-go"]);
  });

  test("the model catalogue is not read while only some providers have loaded", async () => {
    loadLate(fakeServer(), 3);
    const catalog = await refreshHostModelCatalog(context(), "opencode");
    expect(catalog.models.map((model) => (model as { id: string }).id).sort()).toEqual([
      "anthropic/claude",
      "opencode/zen",
    ]);
  });

  test("signing out needs only the stored credentials, so it does not wait", async () => {
    const fake = fakeServer();
    fake.credentials.push({
      id: "cred_go",
      integrationID: "opencode-go",
      label: "x",
      active: true,
      value: { type: "key", key: STORE_KEY },
    });
    loadLate(fake, Number.POSITIVE_INFINITY);
    await createOpenCodeProviderLogin({ loginExportFile: () => undefined }).signOut(
      context(),
      "opencode-go",
    );
    expect(fake.credentials).toEqual([]);
  });

  test("signing out through a running environment's server does not wait either", async () => {
    const fake = fakeServer();
    fake.credentials.push({
      id: "cred_go",
      integrationID: "opencode-go",
      label: "x",
      active: true,
      value: { type: "key", key: STORE_KEY },
    });
    loadLate(fake, Number.POSITIVE_INFINITY);
    onSpawn({ args: ["--port", "0"] });
    recordRunning("env-1", servers.at(-1)!.port!);
    await createOpenCodeProviderLogin({ loginExportFile: () => undefined }).signOut(
      context(),
      "opencode-go",
    );
    expect(fake.credentials).toEqual([]);
    expect(fake.calls.some((call) => call.path === "/api/plugin")).toBe(false);
    expect(spawns).toEqual([]);
  });

  test("a server that never finishes loading fails with a reason, unused and stopped", async () => {
    loadLate(fakeServer(), Number.POSITIVE_INFINITY);
    const use = mock(async () => undefined);
    await expect(
      withOpenCode2HostDatabaseServer(context(), use, { startTimeoutMs: 300 }),
    ).rejects.toThrow(OPENCODE_LOAD_TIMEOUT_MESSAGE);
    expect(use).not.toHaveBeenCalled();
    expect(children[0]!.exited).toBe(true);
    expect(runtime.localServers.processCount()).toBe(0);
  });

  test("the caller's abort ends the wait with its own reason", async () => {
    const fake = fakeServer();
    loadLate(fake, Number.POSITIVE_INFINITY);
    const controller = new AbortController();
    const waiting = withOpenCode2HostDatabaseServer(context(), async () => undefined, {
      private: true,
      signal: controller.signal,
    }).catch((error: unknown) => error);
    // Past the readiness probe, so it is the wait for the providers that ends.
    while (!fake.calls.some((call) => call.path === "/api/plugin")) await Bun.sleep(5);
    controller.abort(new Error("Sign-in cancelled."));
    expect(await waiting).toMatchObject({ message: "Sign-in cancelled." });
    expect(children[0]!.exited).toBe(true);
    expect(runtime.localServers.processCount()).toBe(0);
  });
});

describe("a start queued behind another", () => {
  const gate = () => runtime.localServers.openCode2.startGate;

  /** The next start gets its turn once the one ahead is done, whoever gave up in between. */
  async function expectQueueStillMoves(releaseAhead: () => void) {
    releaseAhead();
    await withOpenCode2HostDatabaseServer(context(), async () => undefined);
    expect(spawns).toHaveLength(1);
  }

  test("a request's time limit covers the queue, and it then starts nothing", async () => {
    const releaseAhead = await gate().acquire();
    await expect(
      withOpenCode2HostDatabaseServer(context(), async () => undefined, { startTimeoutMs: 50 }),
    ).rejects.toThrow(OPENCODE_LOAD_TIMEOUT_MESSAGE);
    expect(spawns).toEqual([]);
    await expectQueueStillMoves(releaseAhead);
  });

  test("the caller's abort ends the queueing with its own reason, and it starts nothing", async () => {
    const releaseAhead = await gate().acquire();
    const queued = spyOn(gate(), "acquire");
    const controller = new AbortController();
    const waiting = withOpenCode2HostDatabaseServer(context(), async () => undefined, {
      private: true,
      signal: controller.signal,
    }).catch((error: unknown) => error);
    while (queued.mock.calls.length === 0) await Bun.sleep(5);
    controller.abort(new Error("Sign-in cancelled."));
    expect(await waiting).toMatchObject({ message: "Sign-in cancelled." });
    expect(spawns).toEqual([]);
    await expectQueueStillMoves(releaseAhead);
  });

  test("giving up does not let a later start pass the one still ahead", async () => {
    const releaseAhead = await gate().acquire();
    await expect(gate().acquire(AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone");
    const controller = new AbortController();
    const abandoned = gate().acquire(controller.signal);
    controller.abort(new Error("gave up"));
    await expect(abandoned).rejects.toThrow("gave up");
    let started = false;
    const next = gate()
      .acquire()
      .then((release) => {
        started = true;
        return release;
      });
    // The gate hands out turns through promises alone, so a start that could
    // pass the one ahead would have done it once these have run.
    await flushMicrotasks();
    expect(started).toBe(false);
    releaseAhead();
    (await next)();
  });
});
