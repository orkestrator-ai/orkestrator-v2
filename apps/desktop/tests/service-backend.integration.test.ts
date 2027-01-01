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
import { requestKey } from "../../backend/src/core/public-api/operation-ledger";
import { cascadeSummary } from "../../backend/src/core/public-api/actions-projects";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { BackendProcess, type BackendHttpClient } from "../electron/backend-process";
import { createServiceWindowRefresh } from "../electron/service-window-refresh";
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
  // Simulated faults: an unreachable service, or a stream endpoint that fails.
  const faults = { hello: false, events: false };
  let url = "http://127.0.0.1:48001/";
  async function publish(role: "service" | "desktop" | "foreground" | null = "service") {
    return publishInstanceDescriptor({
      ...(role ? { owner: role } : {}),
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
    if (String(input).endsWith("/hello"))
      return faults.hello ? new Response(null, { status: 503 }) : Response.json(hello);
    if (String(input).includes("/events") && faults.events)
      return new Response(null, { status: 503 });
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
  const connect = async (extra: Partial<Parameters<BackendProcess["start"]>[0]> = {}) => {
    const backend = new BackendProcess();
    clients.push(backend);
    const client = await backend.start({
      mode: await localBackendMode(dataDir),
      isDev: true,
      appRoot: owner.root,
      resourceRoot: owner.root,
      dataDir,
      onEvent: () => undefined,
      ...extra,
    });
    expect(backend.getPid()).toBeUndefined();
    expect(backend.serviceManaged).toBe(true);
    const stream = transport.mock.calls.find(([input]) => String(input).includes("/events"));
    expect(new URL(String(stream?.[0])).searchParams.get("excludeEvents")).toBe("terminal-output-");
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
    faults,
    dropStreams() {
      for (const stream of Array.from(streams)) {
        streams.delete(stream);
        stream.close();
      }
    },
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
  const removed = Promise.withResolvers<void>();
  const remove = owner.commands.get("delete_environment")!;
  let calls = 0;
  owner.commands.set("delete_environment", async (args, ctx) => {
    calls++;
    entered.resolve();
    await release.promise;
    try {
      return await remove(args, ctx);
    } finally {
      removed.resolve();
    }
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
    await removed.promise;
    expect(await owner.storage.getEnvironment(target)).toBeNull();
    const reloaded = await f.connect();
    let current = await read(reloaded);
    while (current.operation?.state === "running") {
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
    while (!reloaded.client.origin.endsWith(":48002")) await Bun.sleep(10);
    expect(reloaded.client.origin).toEndWith(":48002");
    expect((await read(reloaded)).operation).toEqual(current.operation);
    expect(calls).toBe(1);
  } finally {
    release.resolve();
  }
  // Every wait above ends on the event itself, and this alone bounds them: the
  // real Git and SQLite work takes seconds per commit on a busy shared disk.
}, 120_000);

async function until(condition: () => boolean, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

test("a stream that keeps failing after a successful hello backs off across retargets and reports loss once", async () => {
  const f = await fixture();
  await f.publish();
  const waits: number[] = [];
  const lost: Error[] = [];
  const { backend } = await f.connect({
    serviceRetryPolicy: {
      delayMs: (failures) => {
        waits.push(failures);
        return 5;
      },
      lossAfter: 4,
    },
    onUnavailable: (error) => lost.push(error),
  });
  f.faults.events = true;
  f.dropStreams();
  await until(() => waits.length >= 8);
  // Every hello succeeds, yet the failure count is not reset by the retarget.
  expect(waits.slice(0, 8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(lost).toHaveLength(1);
  expect(lost[0]!.message).toContain("service status");
  // Quitting detaches: the retry loop's abort signal fires and the client is gone.
  await backend.stop();
  expect(backend.serviceManaged).toBe(false);
  expect(backend.currentClient).toBeNull();
}, 15000);

test("an outage longer than the retry window is reported, then the same client recovers", async () => {
  const f = await fixture();
  await f.publish();
  let attempts = 0;
  const lost: Error[] = [];
  let recovered = 0;
  const { client, backend } = await f.connect({
    serviceRetryPolicy: {
      delayMs: () => {
        attempts++;
        return 5;
      },
      lossAfter: 3,
    },
    onUnavailable: (error) => lost.push(error),
    onServiceRecovered: () => recovered++,
  });
  f.faults.hello = true;
  f.dropStreams();
  await until(() => lost.length === 1);
  // Rediscovery carries on past the window instead of stranding the client.
  const events = client.origin + "/__orkestrator/events";
  expect(client.directTransportAuthorization(events)).toBeNull();
  // A Local page's own requests to the unverified port never leave the machine.
  expect(client.directTransportBlocked(events)).toBe(true);
  const reportedAt = attempts;
  await until(() => attempts >= reportedAt + 3);
  expect(recovered).toBe(0);
  f.faults.hello = false;
  await until(() => recovered === 1);
  expect(lost).toHaveLength(1);
  expect(backend.currentClient).toBe(client);
  expect(client.isSuspended).toBe(false);
  expect(client.directTransportAuthorization(events) !== null).toBe(true);
  expect(client.directTransportBlocked(events)).toBe(false);
  expect(await client.getWebClientStatus()).toMatchObject({ running: true });
}, 15000);

test("a service restart on a new port moves Local windows onto it in place and cancels the old port's direct requests", async () => {
  const f = await fixture();
  await f.publish();
  let current: BackendHttpClient | null = null;
  /**
   * A Local window's document as `installLocalDesktopGateway` keeps it: the
   * origin its transport names, and a draft the user is typing. Told the
   * gateway moved, it reads the origin main hands out (`gatewaySnapshot`) and
   * moves there; reloading would lose the draft.
   */
  const localDocument = { origin: "", draft: "Problem: the build stalls", reloads: 0, moves: 0 };
  const remoteDocument = { moves: 0, reloads: 0 };
  const windows = [
    {
      scope: "local-window",
      window: {
        isDestroyed: () => false,
        reload: () => localDocument.reloads++,
        moved: () => {
          localDocument.moves++;
          localDocument.origin = current!.origin;
        },
      },
    },
    {
      scope: "remote-window",
      window: {
        isDestroyed: () => false,
        reload: () => remoteDocument.reloads++,
        moved: () => remoteDocument.moves++,
      },
    },
  ];
  // Wired as main wires it (`main.ts`, `startLocal`).
  const serviceWindows = createServiceWindowRefresh({
    currentOrigin: () => current?.origin,
    windows: () => windows,
    boundConnectionId: (scope) => (scope === "local-window" ? "local" : "remote:desk"),
    isQuitting: () => false,
    notifyMoved: (window) => window.moved(),
  });
  const restartOrigins: string[] = [];
  let recovered = 0;
  const { client } = await f.connect({
    onServiceRestart: () => {
      restartOrigins.push(current?.origin ?? "none");
      serviceWindows.refresh();
    },
    onServiceRecovered: () => {
      recovered++;
      serviceWindows.refresh();
    },
  });
  current = client;
  serviceWindows.record(client.origin);
  localDocument.origin = client.origin;
  const oldInvoke = client.origin + "/__orkestrator/invoke";
  expect(client.directTransportBlocked(oldInvoke)).toBe(false);

  await f.restart();
  await until(() => localDocument.moves === 1, 10000);
  // The hook runs after the retarget, so the document moves onto the new port.
  expect(restartOrigins).toEqual(["http://127.0.0.1:48002"]);
  expect(localDocument).toMatchObject({
    origin: "http://127.0.0.1:48002",
    draft: "Problem: the build stalls",
    reloads: 0,
    moves: 1,
  });
  expect(remoteDocument).toEqual({ moves: 0, reloads: 0 });
  expect(recovered).toBe(0);
  // A request still in flight to the old port cannot reach whoever has it now.
  expect(client.directTransportBlocked(oldInvoke)).toBe(true);
  expect(client.directTransportAuthorization(oldInvoke)).toBeNull();
  // The moved document's next command goes to the new port with the bearer
  // main's request hook adds there, and the restarted backend answers it.
  const newInvoke = localDocument.origin + "/__orkestrator/invoke";
  expect(client.directTransportBlocked(newInvoke)).toBe(false);
  const authorization = client.directTransportAuthorization(newInvoke);
  expect(authorization).not.toBeNull();
  const response = await fetch(newInvoke, {
    method: "POST",
    headers: { authorization: authorization! },
    body: JSON.stringify({ command: "get_projects", args: {} }),
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toHaveProperty("result");
}, 30000);

test("only a verified service or foreground owner refuses the desktop; an owner-less descriptor defers to the child's fence", async () => {
  const f = await fixture();
  await setDesktopService(f.dataDir, false);
  // An earlier release (a desktop still draining after an upgrade) publishes no owner.
  await f.publish(null);
  expect(await localBackendMode(f.dataDir)).toBe("desktop");
  await f.publish("desktop");
  expect(await localBackendMode(f.dataDir)).toBe("desktop");
  await f.publish("foreground");
  await expect(localBackendMode(f.dataDir)).rejects.toThrow("Another backend");
});

test("a service that restarts mid-removal leaves the work interrupted and reviewable for every client, never re-run", async () => {
  const f = await fixture();
  await f.publish();
  const repo = await owner.createRepository("interrupted");
  const added = await owner.call<{ project: { id: string } }>(
    "project.add",
    { path: repo.projectPath },
    { requestId: "add" },
  );
  if (!added.ok) throw new Error(added.error.message);
  const projectId = added.result.project.id;
  // The removal as the service left it when it died mid-cascade: running,
  // fenced, owned by a process that no longer exists.
  const scope = `project:${projectId}`;
  const { record } = await owner.storage.publicOperations.admitPublicOperation({
    authority: "operator",
    action: "project.remove",
    scope,
    requestId: "in-flight",
    requestKey: requestKey("operator", "project.remove", scope, "in-flight"),
    fingerprint: "e".repeat(64),
    generation: owner.storage.getResourceGeneration(),
    resources: { projectId },
    resolved: { ownerPid: fakePid(1), ownerStart: "boot:1" },
  });
  await owner.storage.publicOperations.updatePublicOperation(record.operationId, (row) => ({
    ...row,
    state: "running",
    stage: "deleting-environments",
    result: cascadeSummary([], 0),
  }));
  await owner.storage.fenceEmptyProjectForRemoval(projectId, record.operationId);
  const first = await f.connect();
  const second = await f.connect();
  await f.restart();
  let deletions = 0;
  const remove = owner.commands.get("delete_environment")!;
  owner.commands.set("delete_environment", async (args, ctx) => {
    deletions++;
    return remove(args, ctx);
  });
  for (const observer of [first, second]) {
    await until(() => observer.client.origin.endsWith(":48002"));
    const snapshot = await observer.client.invoke<ProjectRemovalSnapshot>("get_project_removal", {
      projectId,
    });
    expect(snapshot.operation).toMatchObject({
      operationId: record.operationId,
      state: "interrupted",
      actions: ["review"],
    });
  }
  // Recovery unfenced the project and executed nothing on anyone's behalf.
  expect((await owner.storage.updateProject(projectId, { name: "usable" })).name).toBe("usable");
  expect(deletions).toBe(0);
}, 30000);
