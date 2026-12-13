import { afterEach, expect, mock, test } from "bun:test";
import { mkdir, writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { ProjectRemovalSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import { setDesktopService, standaloneLayout } from "@orkestrator/protocol/node/standalone-service";
import {
  createPublicApiHarness,
  type PublicApiHarness,
} from "../../backend/src/core/public-api/test-support";
import { publishInstanceDescriptor } from "../../backend/src/instance-descriptor";
import { BackendProcess } from "../electron/backend-process";
import { localBackendMode, serviceRoute } from "../electron/service-backend";
import { registerBackendShutdown } from "../electron/backend-lifecycle";
import { registerWindowAllClosedQuit } from "../electron/quit-policy";

const originalFetch = globalThis.fetch;
const clients: BackendProcess[] = [];
let owner: PublicApiHarness;
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.stop()));
  globalThis.fetch = originalFetch;
  await owner?.cleanup();
});

// A simulated service manager and HTTP transport. Authentication, discovery,
// desktop lifetime, command registry, storage, Git and recovery use real code.
async function fixture() {
  owner = await createPublicApiHarness();
  const { dataDir } = owner;
  const authFile = path.join(dataDir, "gateway-auth.json");
  const token = crypto.randomUUID();
  await mkdir(standaloneLayout(dataDir).root, { recursive: true });
  await writeFile(authFile, JSON.stringify({ token }), { mode: 0o600 });
  expect(await localBackendMode(dataDir)).toBe("desktop");
  await setDesktopService(dataDir, true);
  const hello = {
    schemaVersion: 1,
    installationId: (await owner.storage.previewServices.getPreviewBackendIdentity()).instanceId,
    generation: owner.storage.getResourceGeneration(),
    appVersion: "2.42.0",
    clientApi: { minVersion: 1, maxVersion: 1 },
    capabilities: {},
    endpointRole: "control",
    domains: { projects: { min: 1, max: 2 } },
    profile: {
      revision: 1,
      displayName: "Fixture",
      colorToken: "teal",
      updatedAt: new Date().toISOString(),
    },
  };
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let url = "http://127.0.0.1:48001/";
  async function publish(role: "service" | "desktop" = "service") {
    return publishInstanceDescriptor({
      owner: role,
      installationId: hello.installationId,
      generation: hello.generation,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      url,
      browserUrl: "https://fixture.example.ts.net/",
      endpoints: [{ role: "control", url }],
      authFile,
      dataDir,
      appVersion: hello.appVersion,
      publicApiSchemaVersion: 1,
    });
  }
  const transport = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (
      !String(input).startsWith(url) ||
      new Headers(init?.headers).get("authorization") !== "Bearer " + token
    )
      return new Response(null, { status: 401 });
    if (String(input).endsWith("/hello")) return Response.json(hello);
    if (String(input).includes("/events"))
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streams.add(controller);
            init?.signal?.addEventListener(
              "abort",
              () => {
                if (streams.delete(controller)) controller.close();
              },
              { once: true },
            );
          },
        }),
      );
    const { command, args } = JSON.parse(String(init?.body));
    const result = await owner.commands.get(command)!(args, owner.context);
    if (command === "start_project_removal") throw new Error("acknowledgement lost");
    return Response.json({ result });
  });
  globalThis.fetch = Object.assign(transport, { preconnect: originalFetch.preconnect });
  const connect = async () => {
    const backend = new BackendProcess();
    clients.push(backend);
    const client = await backend.start({
      mode: await localBackendMode(dataDir),
      isDev: true,
      appRoot: owner.root,
      resourceRoot: owner.root,
      dataDir,
      onEvent: () => undefined,
    });
    expect(backend.getPid()).toBeUndefined();
    expect(backend.serviceManaged).toBe(true);
    return { client, backend };
  };
  return {
    connect,
    publish,
    dataDir,
    authFile,
    hello,
    transport,
    streams,
    async restart() {
      owner = await owner.restart();
      hello.generation = owner.storage.getResourceGeneration();
      url = "http://127.0.0.1:48002/";
      await publish();
      for (const stream of Array.from(streams)) {
        streams.delete(stream);
        stream.close();
      }
    },
  };
}

test("service mode never spawns on absent, untrusted, mismatched or incompatible ownership", async () => {
  const f = await fixture();
  await expect(f.connect()).rejects.toThrow("service status");
  await f.publish("desktop");
  await expect(f.connect()).rejects.toThrow("service status");
  await f.publish();
  await chmod(f.authFile, 0o644);
  await expect(f.connect()).rejects.toThrow("service status");
  await chmod(f.authFile, 0o600);
  await expect(serviceRoute(f.dataDir, new AbortController().signal, "another")).rejects.toThrow(
    "service status",
  );
  expect(f.transport).not.toHaveBeenCalled();
  f.hello.generation = "wrong";
  await expect(f.connect()).rejects.toThrow("service status");
  await f.publish();
  f.hello.clientApi.minVersion = 99;
  f.hello.clientApi.maxVersion = 99;
  await expect(f.connect()).rejects.toThrow("service status");
  await setDesktopService(f.dataDir, false);
  await expect(localBackendMode(f.dataDir)).rejects.toThrow("Another backend");
});

test("an unattended deletion survives lost acknowledgement, switching away, last-window quit, reload and service restart", async () => {
  const f = await fixture();
  await f.publish();
  const repo = await owner.createRepository("unattended");
  const project = await owner.call<{ project: { id: string } }>(
    "project.add",
    { path: repo.projectPath },
    { requestId: "add" },
  );
  if (!project.ok) throw new Error(project.error.message);
  const projectId = project.result.project.id;
  const create = async (requestId: string) => {
    const result = await owner.call<{ environment: { id: string } }>(
      "environment.create",
      { projectId, type: "local" },
      { requestId },
    );
    if (!result.ok) throw new Error(result.error.message);
    return result.result.environment.id;
  };
  const target = await create("target");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const remove = owner.commands.get("delete_environment")!;
  let calls = 0;
  owner.commands.set("delete_environment", async (args, ctx) => {
    calls++;
    entered.resolve();
    await release.promise;
    return remove(args, ctx);
  });
  const first = await f.connect();
  const second = await f.connect();
  expect(await second.client.getWebClientStatus()).toMatchObject({
    running: true,
    url: "https://fixture.example.ts.net/",
  });
  await expect(second.client.setWebClientEnabled(false)).rejects.toThrow("local service manages");

  const read = (observer: typeof first) =>
    observer.client.invoke<ProjectRemovalSnapshot>("get_project_removal", { projectId });
  const { review } = await read(first);
  try {
    await expect(
      first.client.invoke("start_project_removal", {
        projectId,
        requestId: "lost",
        namespace: review!.namespace,
        token: review!.token,
      }),
    ).rejects.toThrow("acknowledgement lost");
    await entered.promise;
    const running = (await read(second)).operation!;
    expect(running.state).toBe("running");
    // Leave the original target inactive while working in another environment.
    const other = await create("other");
    await second.backend.stop();
    const events = new EventEmitter();
    const app = Object.assign(events, {
      quit() {
        events.emit("before-quit");
      },
    });
    registerWindowAllClosedQuit({
      app: app as never,
      platform: "linux",
      alwaysQuit: false,
    }).markMainWindowCreated();
    const shutdown = registerBackendShutdown(app as never, first.backend);
    app.emit("window-all-closed");
    await shutdown.stopped();
    expect(f.streams.size).toBe(0);
    await expect(read(first)).rejects.toThrow("awaiting a verified route");
    release.resolve();
    // No client request or poll drives completion.
    const until = Date.now() + 10000;
    while ((await owner.storage.getEnvironment(target)) && Date.now() < until) await Bun.sleep(10);
    expect(await owner.storage.getEnvironment(target)).toBeNull();
    const reloaded = await f.connect();
    let current = await read(reloaded);
    while (current.operation?.state === "running" && Date.now() < until) {
      await Bun.sleep(10);
      current = await read(reloaded);
    }
    expect(current.operation).toMatchObject({
      operationId: running.operationId,
      state: "partial",
      actions: ["review"],
    });
    expect(await owner.storage.getEnvironment(other)).not.toBeNull();
    await f.restart();
    const deadline = Date.now() + 5000;
    while (!reloaded.client.origin.endsWith(":48002") && Date.now() < deadline) await Bun.sleep(10);
    expect(reloaded.client.origin).toEndWith(":48002");
    expect((await read(reloaded)).operation).toEqual(current.operation);
    expect(calls).toBe(1);
  } finally {
    release.resolve();
  }
}, 30000);
