import { fetchModulesOutsideChromium } from "./browser-test";
import { closeElectronWithin } from "./design-electron-cleanup";
import { expect, test } from "./electron-fixtures";
import { ownProcessGroup, stopProcessGroup } from "../process-cleanup";
import { _electron as electron } from "playwright";
import type { ElectronApplication, Page } from "playwright";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";

import { resolveRuntimeProfile } from "../../apps/desktop/electron/runtime-profile";
import { isStartupDocumentUrl } from "../../apps/desktop/electron/startup-connection-gate";
import { prepareFixtureRepository } from "../../apps/desktop/scripts/dev/fixture";
import { initializeProfile, reserveLoopbackPorts } from "../../apps/desktop/scripts/dev/profile-io";
import type {
  PushSetSubscriptionsResult,
  PushStreamState,
} from "@orkestrator/protocol/push-events";
import { relayedNodeEventName } from "@orkestrator/protocol/node-events";
import { recordElectronDiagnostics, recordProcessOutput } from "./electron-diagnostics";
import { startLeaf } from "./electron-leaf-backend";
import {
  ELECTRON_TEST_SWITCHES,
  HEADLESS_ELECTRON_SWITCHES,
  headlessElectronRequested,
  withoutDisplay,
} from "./electron-launch-switches";
import { dismissStartupDialogs } from "./electron-startup-dialogs";
import { electronSpecEnvironment } from "./electron-spec-environment";
import { seedLocalWindowTransport } from "./local-window-transport-config";
import { watchElectronStartup } from "./electron-startup-recovery";
import {
  finishRelayedEventsCleanup,
  type TerminalFrames,
  withTerminalRouteDiagnostics,
} from "./relayed-events-failure";

/**
 * The desktop's relay of another node's events through the real main process,
 * preload and IPC (docs/architecture/command-nodes.md): each window says which
 * per-node events it listens to, and main opens one filtered stream for their
 * union. The leaf is a second backend on loopback. The window is pinned to the
 * relay (`localWindowGatewayTransport: false`): a window on the direct gateway
 * transport reads these events on its own stream.
 */

type Project = { id: string; name: string };
type Frame = { nodeId?: string; kind?: string; event?: string };
type RendererGlobals = typeof globalThis & {
  __relayed?: Frame[];
  __leafTerminalFrames?: Record<string, TerminalFrames>;
  __pushProbe?: { streamId?: string; status?: string; stop(): Promise<void> };
  orkestrator: {
    invoke<R>(command: string, args?: Record<string, unknown>): Promise<R>;
    listen<T = Frame>(event: string, callback: (payload: T) => void): () => void;
    eventStreamReady(event: string): Promise<void>;
    node(
      nodeId: string,
    ): Pick<RendererGlobals["orkestrator"], "invoke" | "listen" | "eventStreamReady">;
    connections: {
      connect(input: { address: string; token: string }): Promise<unknown>;
      use(connectionId: string): Promise<unknown>;
      openWindow(connectionId: string): Promise<void>;
    };
  };
};
type MainGlobals = typeof globalThis & {
  __relayedStreams?: string[];
  __pushDrops?: Set<AbortController>;
  __activeRelayedStreams?: Array<{ origin: string; filter: string; aborted: boolean }>;
};

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const packageRoot = path.join(repositoryRoot, "apps", "desktop");
const webRoot = path.join(repositoryRoot, "apps", "web");
const electronExecutable = path.join(packageRoot, "node_modules", ".bin", "electron");

async function waitForUrl(url: string): Promise<void> {
  await expect
    .poll(
      async () =>
        fetch(url)
          .then((response) => response.ok)
          .catch(() => false),
      { timeout: 30_000 },
    )
    .toBe(true);
}

/** Keep HTTP to the real leaf available while making its terminal socket fall back. */
async function leafWithoutWebSockets(origin: string) {
  let terminalStreams = 0;
  let terminalStreamGate: Promise<void> | undefined;
  const terminalResponses = new Set<ServerResponse>();
  const proxy = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", origin);
    if (url.searchParams.has("includeEventsExact")) {
      terminalStreams += 1;
      terminalResponses.add(response);
      response.once("close", () => terminalResponses.delete(response));
      if (terminalStreamGate) await terminalStreamGate;
      if (response.destroyed) return;
    }
    const upstream = httpRequest(
      url,
      { method: request.method, headers: request.headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        response.flushHeaders();
        answer.on("error", () => response.destroy());
        answer.pipe(response);
      },
    );
    response.on("close", () => upstream.destroy());
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  proxy.on("upgrade", (_request, socket) => {
    socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("No leaf proxy address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    terminalStreams: () => terminalStreams,
    pauseTerminalStreams() {
      const gate = Promise.withResolvers<void>();
      terminalStreamGate = gate.promise;
      for (const response of terminalResponses) response.destroy();
      return () => {
        terminalStreamGate = undefined;
        gate.resolve();
      };
    },
    close: () =>
      new Promise<void>((resolve) => {
        proxy.close(() => resolve());
        proxy.closeAllConnections();
      }),
  };
}

/** Main-process output lines that match, as they arrive (split across chunks or not). */
function collectMainLines(app: ElectronApplication, matches: (line: string) => boolean): string[] {
  const found: string[] = [];
  for (const stream of [app.process().stdout, app.process().stderr]) {
    let partial = "";
    stream?.on("data", (chunk: Buffer) => {
      const lines = (partial + chunk.toString("utf8")).split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) if (matches(line)) found.push(line);
    });
  }
  return found;
}

test("main takes a node's relayed events only for the windows listening", async () => {
  test.setTimeout(300_000);
  const build = spawnSync("bun", ["scripts/electron-bundle.ts"], {
    cwd: packageRoot,
    encoding: "utf8",
  });
  expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "orkestrator-electron-relayed-"));
  let vite: ChildProcess | null = null;
  let app: ElectronApplication | null = null;
  let leafChild: ChildProcess | null = null;
  let leafProxy: Awaited<ReturnType<typeof leafWithoutWebSockets>> | undefined;
  const [rendererPort, gatewayPort] = (await reserveLoopbackPorts(2)) as [number, number];
  const profile = resolveRuntimeProfile({
    repositoryRoot,
    requestedId: "electron-relayed-events",
    flavor: "agent-test",
    rendererPort,
    gatewayPort,
    roots: {
      developmentRoot: path.join(temporaryRoot, "dev"),
      productionDataDir: path.join(temporaryRoot, "production"),
      homeDir: temporaryRoot,
    },
  });
  const profilePath = await initializeProfile(profile);
  // This spec is about main's relay, which a local window takes only with the
  // direct transport turned off (on by default since to-do 4501 task 2).
  await seedLocalWindowTransport(profile.dataDir, false);
  const projectPath = await prepareFixtureRepository(
    profile,
    path.join(repositoryRoot, "test-fixtures", "agent-project"),
  );
  const rendererUrl = `http://127.0.0.1:${rendererPort}`;
  let bodyFailed = false;
  try {
    const leaf = await startLeaf(temporaryRoot);
    leafChild = leaf.child;
    leafProxy = await leafWithoutWebSockets(leaf.origin);
    vite = spawn("bun", ["run", "dev"], {
      cwd: webRoot,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        VITE_DEV_HOST: "127.0.0.1",
        VITE_DEV_PORT: String(rendererPort),
        VITE_ORKESTRATOR_PROFILE: profile.id,
      },
    });
    ownProcessGroup(vite);
    recordProcessOutput("vite", vite);
    await waitForUrl(rendererUrl);
    const headless = headlessElectronRequested();
    app = await electron.launch({
      executablePath: electronExecutable,
      args: [
        ...ELECTRON_TEST_SWITCHES,
        ...(headless ? HEADLESS_ELECTRON_SWITCHES : []),
        path.join(repositoryRoot, "apps", "desktop", "dist", "electron", "main.js"),
      ],
      cwd: repositoryRoot,
      env: electronSpecEnvironment(headless ? withoutDisplay(process.env) : process.env, {
        HOME: temporaryRoot,
        ELECTRON_DEV: "1",
        VITE_DEV_SERVER_URL: rendererUrl,
        ORKESTRATOR_RUNTIME_PROFILE_FILE: profilePath,
      }),
    });
    recordElectronDiagnostics(app);
    // Every preload resets its node listens as it starts, the startup
    // document's included, which loads before main registers its window.
    // That reset must never be logged as a failed node listen.
    const listensResetFailures = collectMainLines(app, (line) =>
      line.includes("node-listen.failed channel=orkestrator:nodes:listens-reset"),
    );
    const electronApp = app;
    // Modules are fetched outside Chromium below; a load that still lost them
    // to ERR_NETWORK_CHANGED is reloaded, and only that (flake 2340).
    const startup = watchElectronStartup(electronApp);
    dismissStartupDialogs(electronApp);
    await fetchModulesOutsideChromium(electronApp.context());
    const window = await electronApp.firstWindow();
    // Main's first document is the startup one (tagged): main loads the
    // window again, untagged, once the Local backend is ready. Wait for that
    // load before replacing the possibly partial document. A reload of the
    // tagged document raced main's own load: it aborted main's (leaving the
    // window on "connecting", its title never set) or was aborted by it
    // (`net::ERR_ABORTED`).
    await window.waitForURL((url) => url.protocol === "http:" && !isStartupDocumentUrl(url.href), {
      timeout: 120_000,
    });
    await window.reload();
    window.setDefaultTimeout(20_000);
    await startup.waitForTitle(window, profile.electronTitle, { timeoutMs: 60_000 });
    const invoke = <T>(command: string, args: Record<string, unknown> = {}) =>
      window.evaluate(
        ({ command, args }) => (globalThis as RendererGlobals).orkestrator.invoke<T>(command, args),
        { command, args },
      );

    // Every filtered stream main opens from here on, and the filter it asked for.
    await electronApp.evaluate(() => {
      const main = globalThis as MainGlobals;
      main.__relayedStreams = [];
      main.__activeRelayedStreams = [];
      main.__pushDrops = new Set();
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((input, init) => {
        const url = new URL(String(input));
        const filter = url.searchParams.get("includeEvents");
        if (url.pathname === "/__orkestrator/events" && filter === "push." && init?.signal) {
          const forceDrop = new AbortController();
          main.__pushDrops?.add(forceDrop);
          const retire = () => main.__pushDrops?.delete(forceDrop);
          init.signal.addEventListener("abort", retire, { once: true });
          forceDrop.signal.addEventListener("abort", retire, { once: true });
          return originalFetch(input, {
            ...init,
            signal: AbortSignal.any([init.signal, forceDrop.signal]),
          });
        }
        if (url.pathname === "/__orkestrator/events" && filter) {
          main.__relayedStreams?.push(filter);
          const stream = { origin: url.origin, filter, aborted: false };
          main.__activeRelayedStreams?.push(stream);
          init?.signal?.addEventListener("abort", () => {
            stream.aborted = true;
          });
        }
        return originalFetch(input, init);
      }) as typeof fetch;
    });
    const relayedStreams = () =>
      electronApp.evaluate(() => (globalThis as MainGlobals).__relayedStreams ?? []);

    const project = await invoke<Project>("add_project", {
      gitUrl: path.join(profile.fixtureDir, "origin.git"),
      localPath: projectPath,
    });
    await invoke("add_node", {
      routes: [{ id: "loopback", kind: "https", enabled: true, origin: leafProxy.origin }],
      token: leaf.token,
    });
    await expect
      .poll(
        async () =>
          (
            await invoke<{ nodes: Array<{ environments: unknown[] }> }>("get_node_summaries")
          ).nodes.some((node) => node.environments.length > 0),
        { timeout: 60_000 },
      )
      .toBe(true);
    const leafEvent = relayedNodeEventName(leaf.nodeId as never);
    const lease = await invoke<{ perNodeEvents?: true }>("watch_node_events", {
      nodeId: leaf.nodeId,
      prefixes: ["resource-changed"],
      watchId: "relayed-electron-qa",
    });
    expect(lease.perNodeEvents).toBe(true);

    /** What a renderer's view does: listen, then wait for the stream that carries it. */
    const listenInWindow = (page: Page) =>
      page.evaluate((name) => {
        const renderer = globalThis as RendererGlobals;
        renderer.__relayed = [];
        renderer.orkestrator.listen(name, (frame) => void renderer.__relayed?.push(frame));
        return renderer.orkestrator.eventStreamReady(name);
      }, leafEvent);
    const framesIn = (page: Page) =>
      page.evaluate(() => (globalThis as RendererGlobals).__relayed ?? []);
    let changes = 0;
    const changeLeaf = () =>
      leaf.invoke("create_environment", {
        projectId: leaf.project.id,
        name: `leaf-change-${(changes += 1)}`,
        environmentType: "local",
      });
    const hasEventFrame = (frames: Frame[]) =>
      frames.some((frame) => frame.nodeId === leaf.nodeId && frame.kind === "event");

    // The window asks, and main's filter names that node and no other.
    await listenInWindow(window);
    await expect.poll(relayedStreams, { timeout: 30_000 }).toContainEqual(leafEvent);
    await changeLeaf();
    await expect
      .poll(async () => hasEventFrame(await framesIn(window)), { timeout: 30_000 })
      .toBe(true);

    // A reload starts empty and asks again, in that order over the real IPC pipe.
    const streamsBeforeReload = (await relayedStreams()).length;
    await window.reload();
    await expect(
      window
        .locator(`[data-testid="federated-environment-row"][data-machine="${leaf.nodeId}"]`)
        .first(),
    ).toBeVisible({ timeout: 60_000 });
    await listenInWindow(window);
    await expect
      .poll(async () => (await relayedStreams()).length, { timeout: 30_000 })
      .toBeGreaterThan(streamsBeforeReload);
    await expect
      .poll(
        async () => {
          await invoke("watch_node_events", {
            nodeId: leaf.nodeId,
            prefixes: ["resource-changed"],
            watchId: "relayed-electron-qa",
          });
          await changeLeaf();
          return hasEventFrame(await framesIn(window));
        },
        { timeout: 30_000, intervals: [1_000] },
      )
      .toBe(true);

    // A second window on the same command node, on the same one stream.
    const opened = electronApp.waitForEvent("window");
    await window.evaluate(() =>
      (globalThis as RendererGlobals).orkestrator.connections.openWindow("local"),
    );
    const second = await opened;
    second.setDefaultTimeout(20_000);
    await startup.waitForTitle(second, profile.electronTitle, { timeoutMs: 60_000 });
    startup.dispose();
    await expect
      .poll(() => second.evaluate(() => Boolean((globalThis as RendererGlobals).orkestrator)), {
        timeout: 60_000,
      })
      .toBe(true);
    await listenInWindow(second);
    expect(listensResetFailures).toEqual([]);
    await changeLeaf();
    await expect
      .poll(async () => hasEventFrame(await framesIn(second)), { timeout: 30_000 })
      .toBe(true);

    const localEnvironment = await invoke<{ id: string }>("create_environment", {
      projectId: project.id,
      name: "ipc-push",
      environmentType: "local",
    });
    const startPushProbe = (page: Page) =>
      page.evaluate((environmentId) => {
        const renderer = globalThis as RendererGlobals;
        let revision = Date.now();
        const set = (streamId: string, subscriptions: Array<{ topic: string; key: string }>) =>
          renderer.orkestrator.invoke<PushSetSubscriptionsResult>("push_set_subscriptions", {
            streamId,
            setRevision: ++revision,
            subscriptions,
          });
        const probe: NonNullable<RendererGlobals["__pushProbe"]> = {
          async stop() {
            unlisten();
            if (probe.streamId) await set(probe.streamId, []);
          },
        };
        renderer.__pushProbe = probe;
        const unlisten = renderer.orkestrator.listen<PushStreamState>(
          "push-stream-state",
          (state) => {
            probe.status = undefined;
            probe.streamId = state.state === "connected" ? state.offer?.streamId : undefined;
            const streamId = probe.streamId;
            if (!streamId) return;
            void set(streamId, [{ topic: "environment", key: environmentId }])
              .then((answer) => {
                if (probe.streamId === streamId) {
                  probe.status =
                    answer.status === "applied" ? answer.subscriptions[0]?.status : answer.status;
                }
              })
              .catch(() => undefined);
          },
        );
      }, localEnvironment.id);
    const pushState = (page: Page) =>
      page.evaluate(() => {
        const probe = (globalThis as RendererGlobals).__pushProbe;
        return { streamId: probe?.streamId, status: probe?.status };
      });
    await startPushProbe(window);
    await startPushProbe(second);
    await expect
      .poll(async () =>
        (await Promise.all([window, second].map(pushState))).map(({ status }) => status),
      )
      .toEqual(["ok", "ok"]);
    const initial = await Promise.all([window, second].map(pushState));
    expect(initial[0]?.streamId).not.toBe(initial[1]?.streamId);
    const metrics = () =>
      invoke<{
        subscriptionsByTopic: Record<string, number>;
        observedKeysByTopic: Record<string, number>;
      }>("get_push_metrics");
    expect(await metrics()).toMatchObject({
      subscriptionsByTopic: { environment: 2 },
      observedKeysByTopic: { environment: 1 },
    });
    await electronApp.evaluate(() => {
      (globalThis as MainGlobals).__pushDrops?.values().next().value?.abort();
    });
    await expect
      .poll(async () => {
        const recovered = await Promise.all([window, second].map(pushState));
        return (
          recovered.every(({ status }) => status === "ok") &&
          recovered.filter(({ streamId }, index) => streamId !== initial[index]?.streamId)
            .length === 1
        );
      })
      .toBe(true);
    expect(await metrics()).toMatchObject({ observedKeysByTopic: { environment: 1 } });
    await window.evaluate(() => (globalThis as RendererGlobals).__pushProbe?.stop());
    await second.evaluate(() => (globalThis as RendererGlobals).__pushProbe?.stop());

    // Give only the second window a second name, so closing it must narrow
    // main's stream even while the first keeps its original subscription.
    const secondOnlyEvent = relayedNodeEventName("bk_second_only" as never);
    await second.evaluate((name) => {
      const renderer = globalThis as RendererGlobals;
      renderer.orkestrator.listen(name, () => undefined);
      return renderer.orkestrator.eventStreamReady(name);
    }, secondOnlyEvent);
    const activeFilters = () =>
      electronApp.evaluate(
        () =>
          (globalThis as MainGlobals).__activeRelayedStreams?.filter((stream) => !stream.aborted) ??
          [],
      );
    await expect
      .poll(async () =>
        (await activeFilters()).some((stream) =>
          stream.filter.split(",").includes(secondOnlyEvent),
        ),
      )
      .toBe(true);
    // Closes the BrowserWindow: main's real close path drops its listens.
    const secondWindow = await electronApp.browserWindow(second);
    await secondWindow.evaluate((browserWindow) => browserWindow.close());
    await expect
      .poll(async () =>
        (await activeFilters()).some((stream) =>
          stream.filter.split(",").includes(secondOnlyEvent),
        ),
      )
      .toBe(false);
    await changeLeaf();
    await expect.poll(async () => hasEventFrame(await framesIn(window))).toBe(true);

    // Drive main's real connection callbacks with a live subscribed window.
    // The listens follow the window to the new client and back to Local.
    await window.evaluate(
      ({ address, token }) =>
        (globalThis as RendererGlobals).orkestrator.connections.connect({ address, token }),
      { address: leaf.origin, token: leaf.token },
    );
    await expect
      .poll(async () =>
        (await activeFilters()).some(
          (stream) => stream.origin === leaf.origin && stream.filter === leafEvent,
        ),
      )
      .toBe(true);
    await window.evaluate(() =>
      (globalThis as RendererGlobals).orkestrator.connections.use("local"),
    );
    await expect
      .poll(async () => (await activeFilters()).some((stream) => stream.origin === leaf.origin))
      .toBe(false);
    await listenInWindow(window);
    await changeLeaf();
    await expect
      .poll(async () => hasEventFrame(await framesIn(window)), { timeout: 30_000 })
      .toBe(true);

    // Every filter main ever asked for was for what a renderer listens to, and
    // no relayed frame reached this desktop under the old name.
    for (const filter of await relayedStreams()) {
      for (const name of filter.split(",")) expect([leafEvent, secondOnlyEvent]).toContain(name);
    }
    const usage = await invoke<{ paths: Record<string, unknown> }>("get_compatibility_path_usage");
    expect(usage.paths["relayed-node-event.legacy-stream"]).toBeUndefined();
    expect(usage.paths["relayed-node-event.legacy-desktop-stream"]).toBeUndefined();

    // The real desktop node scope reaches two PTYs on the leaf through a
    // single filtered SSE connection when the terminal socket is refused.
    await leaf.invoke("start_environment", { environmentId: leaf.environment.id });
    const subscribeTerminal = async (terminalKey: string) => {
      const { sessionId } = await leaf.invoke<{ sessionId: string }>(
        "create_local_terminal_session",
        {
          environmentId: leaf.environment.id,
          terminalKey,
          cols: 80,
          rows: 24,
        },
      );
      await window.evaluate(
        async ({ nodeId, sessionId }) => {
          const renderer = globalThis as RendererGlobals;
          const node = renderer.orkestrator.node(nodeId);
          renderer.__leafTerminalFrames ??= {};
          const frames = { reconciles: 0, text: "" };
          renderer.__leafTerminalFrames[sessionId] = frames;
          const event = `terminal-output-${sessionId}`;
          node.listen<{ desynced?: boolean; text?: string }>(event, (frame) => {
            if (frame.desynced) frames.reconciles += 1;
            if (frame.text) frames.text = (frames.text + frame.text).slice(-8192);
          });
          await node.eventStreamReady(event);
        },
        { nodeId: leaf.nodeId, sessionId },
      );
      await leaf.invoke("start_local_terminal_session", { sessionId });
      return sessionId;
    };
    const readTerminal = (sessionId: string) =>
      window.evaluate(
        (id) => (globalThis as RendererGlobals).__leafTerminalFrames?.[id],
        sessionId,
      );
    const firstTerminal = await subscribeTerminal("leaf-first");
    await expect.poll(leafProxy.terminalStreams).toBe(1);
    expect((await readTerminal(firstTerminal))?.reconciles).toBe(1);
    const secondTerminal = await subscribeTerminal("leaf-second");
    const terminalStreams = leafProxy.terminalStreams;
    expect(terminalStreams()).toBe(1);
    const readLeafOutput = async (sessionId: string, signal: AbortSignal) =>
      (await leaf.invoke<{ output: string }>("get_terminal_output_snapshot", { sessionId }, signal))
        .output;
    const writeSecondMarker = async (suffix: string) => {
      // Split the marker in the command so terminal input echo cannot satisfy the assertion.
      const result = await leaf.invoke<{ delivered: boolean }>("local_terminal_write", {
        sessionId: secondTerminal,
        data: `printf '%s%s\\n' LEAF- ${suffix}\r`,
      });
      expect(result).toEqual({ delivered: true });
    };
    const assertSecondMarker = (marker: string, readMarker: () => Promise<boolean>) =>
      withTerminalRouteDiagnostics(
        () => expect.poll(readMarker, { message: `${marker} reaches the window` }).toBe(true),
        { firstTerminal, secondTerminal, marker, terminalStreams, readTerminal, readLeafOutput },
        test.info(),
      );
    const snapshotHasMarkerInWindow = (marker: string) =>
      window.evaluate(
        async ({ nodeId, sessionId, marker }) => {
          const node = (globalThis as RendererGlobals).orkestrator.node(nodeId);
          const { output } = await node.invoke<{ output: string }>("get_terminal_output_snapshot", {
            sessionId,
          });
          return output.includes(marker);
        },
        { nodeId: leaf.nodeId, sessionId: secondTerminal, marker },
      );
    const readSecondMarker = async (marker: string, reconcilesBeforeWrite: number) => {
      const frames = await readTerminal(secondTerminal);
      if (frames?.text.includes(marker)) return true;
      // After a discontinuity the application recovers from the leaf snapshot,
      // since the filtered stream does not replay terminal output.
      return (
        (frames?.reconciles ?? 0) > reconcilesBeforeWrite &&
        (await snapshotHasMarkerInWindow(marker))
      );
    };

    expect((await readTerminal(secondTerminal))?.reconciles).toBe(1);
    await writeSecondMarker("LIVE");
    await assertSecondMarker("LEAF-LIVE", () => readSecondMarker("LEAF-LIVE", 1));

    // Hold the replacement stream until the leaf has produced the marker. This
    // reproduces the missing live frame without relying on host load.
    const streamsBeforePause = terminalStreams();
    const firstBeforePause = await readTerminal(firstTerminal);
    const secondBeforePause = await readTerminal(secondTerminal);
    const resumeTerminalStreams = leafProxy.pauseTerminalStreams();
    try {
      await writeSecondMarker("SECOND");
      await expect
        .poll(async () =>
          (await readLeafOutput(secondTerminal, AbortSignal.timeout(3_000))).includes(
            "LEAF-SECOND",
          ),
        )
        .toBe(true);
      expect((await readTerminal(secondTerminal))?.text.includes("LEAF-SECOND")).toBe(false);
    } finally {
      resumeTerminalStreams();
    }
    await assertSecondMarker("LEAF-SECOND", async () => {
      const frames = await readTerminal(secondTerminal);
      return (
        (frames?.reconciles ?? 0) > (secondBeforePause?.reconciles ?? 0) &&
        (await snapshotHasMarkerInWindow("LEAF-SECOND"))
      );
    });
    expect(terminalStreams()).toBeGreaterThan(streamsBeforePause);
    await expect
      .poll(async () => (await readTerminal(firstTerminal))?.reconciles ?? 0)
      .toBeGreaterThan(firstBeforePause?.reconciles ?? 0);
    expect((await readTerminal(secondTerminal))?.text.includes("LEAF-SECOND")).toBe(false);

    await writeSecondMarker("RESUMED");
    await assertSecondMarker(
      "LEAF-RESUMED",
      async () => (await readTerminal(secondTerminal))?.text.includes("LEAF-RESUMED") === true,
    );
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    await closeElectronWithin(app).catch(() => undefined);
    await leafProxy?.close().catch(() => undefined);
    if (vite) await stopProcessGroup(vite).catch(() => undefined);
    const leafStopped = leafChild ? stopLeaf(leafChild) : Promise.resolve();
    // The leaf's own children (a terminal's shell, Git) can still be writing
    // under its directory for a moment after it exits, so removal retries.
    // A cleanup failure must never replace the assertion that failed the
    // body: it is reported beside it instead.
    const cleanup = leafStopped.then(() =>
      rm(temporaryRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
    );
    await finishRelayedEventsCleanup(cleanup, bodyFailed, test.info());
  }
});

test("marker diagnostics keep the assertion when the renderer rejects and the leaf stalls", async () => {
  test.setTimeout(10_000);
  const responseClosed = Promise.withResolvers<void>();
  const server = createServer((_request, response) => {
    response.once("close", responseClosed.resolve);
    // Send headers and a partial body so the test exercises abort during the
    // snapshot body read as well as an unanswered request.
    response.writeHead(200, { "content-type": "application/json" });
    response.write('{"output":');
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No stalled snapshot address");
    const marker = "LEAF-SECOND";
    const assertion = async () => expect("", "the original marker assertion").toContain(marker);
    const originalError = await assertion().catch((error: unknown) => error);
    const probes = {
      firstTerminal: "first",
      secondTerminal: "second",
      marker,
      terminalStreams: () => 2,
      async readTerminal(sessionId: string) {
        if (sessionId === "second") throw new Error("Renderer context closed");
        return { reconciles: 2, text: "first terminal output" };
      },
      async readLeafOutput(sessionId: string, signal: AbortSignal) {
        if (sessionId === "first") return "first leaf output";
        const response = await fetch(`http://127.0.0.1:${address.port}`, { signal });
        return ((await response.json()) as { output: string }).output;
      },
    };
    await expect(
      withTerminalRouteDiagnostics(
        async () => {
          throw originalError;
        },
        probes,
        test.info(),
      ),
    ).rejects.toBe(originalError);
    await responseClosed.promise;
    const attached = test.info().attachments.find(({ name }) => name === "leaf-terminal-routes");
    expect(JSON.parse(attached?.body?.toString() ?? "null")).toEqual({
      terminalStreams: 2,
      first: { reconciles: 2, windowTextLength: 21, leafOutputLength: 17 },
      second: {
        reconciles: null,
        windowTextLength: null,
        leafOutputLength: null,
        leafHasMarker: null,
      },
    });

    // A broken reporter also leaves the original assertion intact.
    await expect(
      withTerminalRouteDiagnostics(
        async () => {
          throw originalError;
        },
        {
          ...probes,
          readLeafOutput: async () => marker,
        },
        {
          attach: async () => {
            throw new Error("Attachment could not be written");
          },
        },
      ),
    ).rejects.toBe(originalError);
  } finally {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
});

test("cleanup failure is reported beside an assertion and fails a passing body", async () => {
  const removalError = new Error("Injected directory removal failure");
  const bodyError = new Error("Injected body assertion failure");
  const failedBody = async () => {
    try {
      throw bodyError;
    } finally {
      await finishRelayedEventsCleanup(Promise.reject(removalError), true, test.info());
    }
  };
  await expect(failedBody()).rejects.toBe(bodyError);
  const cleanupReports = test.info().attachments.filter(({ name }) => name === "cleanup-failed");
  expect(cleanupReports.map(({ body }) => body?.toString())).toEqual([removalError.message]);

  await expect(
    finishRelayedEventsCleanup(Promise.reject(removalError), false, test.info()),
  ).rejects.toBe(removalError);
  expect(test.info().attachments.filter(({ name }) => name === "cleanup-failed")).toHaveLength(1);
});

/** SIGTERM, then SIGKILL after ten seconds; settles once the leaf has exited. */
async function stopLeaf(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await exited;
  clearTimeout(timer);
}
