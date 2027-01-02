import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  activateRelease,
  linkedVersion,
  nextRollbackTarget,
  readServiceConfig,
  runFile,
  RELEASE_RUNTIME_PATH,
  standaloneLayout,
  writeServiceConfig,
  type CommandRunner,
} from "@orkestrator/protocol/node/standalone-service";
import type { HostRestartImpact } from "@orkestrator/protocol/host-maintenance";
import { HostMaintenanceService } from "./core/host-maintenance.js";
import { leavePortableWorker } from "./core/portable-worker-test-support.js";
import { bunArchiveName, type BunHost } from "./host-standalone-bun.js";
import { createStandaloneUpdater } from "./host-standalone-updater.js";

let dataDir: string;
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  // These cases are about an ordinary service unless they say `portable`.
  cleanups.push(leavePortableWorker());
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-standalone-updater-"));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await rm(dataDir, { recursive: true, force: true });
});

function registry(tags: Record<string, string>): typeof fetch {
  return mock(async () => Response.json(tags)) as unknown as unknown as typeof fetch;
}

// ZIP containing bun-linux-x64/bun, a shell script printing 1.5.0.
const zip = Buffer.from(
  "UEsDBBQAAAAAAAAAIQADvKXrFQAAABUAAAARAAAAYnVuLWxpbnV4LXg2NC9idW4jIS9iaW4vc2gKZWNobyAxLjUuMApQSwECFAMUAAAAAAAAACEAA7yl6xUAAAAVAAAAEQAAAAAAAAAAAAAAgAEAAAAAYnVuLWxpbnV4LXg2NC9idW5QSwUGAAAAAAEAAQA/AAAARAAAAAAA",
  "base64",
);
const pins = {
  version: "1.5.0",
  sha256: { "bun-linux-x64.zip": createHash("sha256").update(zip).digest("hex") },
};
const host: BunHost = { platform: "linux", arch: "x64", avx2: true, musl: false };

/** `bun install`, `--version` and `toolchain install` for fake releases. */
function runner(
  engines = ">=1.4.3",
  locked = true,
  supportsWorker = false,
  bunPins?: unknown,
  probeVersion?: string,
  beforeFrozen?: () => Promise<void>,
) {
  const binaries: string[] = [];
  const calls: string[][] = [];
  const run: CommandRunner = async (file, args, options) => {
    calls.push(args);
    binaries.push(file);
    if (args[0] === "--version")
      return probeVersion ? { stdout: probeVersion, stderr: "" } : runFile(file, args, options);
    if (args[0] === "install") {
      if (args.includes("--frozen-lockfile")) {
        await beforeFrozen?.();
        expect(args).toContain("--ignore-scripts");
        expect(await Bun.file(path.join(options.cwd!, "bun.lock")).text()).toBe("fixture lock");
        return { stdout: "", stderr: "" };
      }
      const manifest = JSON.parse(
        await Bun.file(path.join(options.cwd!, "package.json")).text(),
      ) as { dependencies: { orkestrator: string } };
      const version = manifest.dependencies.orkestrator;
      const root = path.join(options.cwd!, "node_modules", "orkestrator");
      await mkdir(path.join(root, "bin"), { recursive: true });
      await writeFile(
        path.join(root, "package.json"),
        JSON.stringify({ name: "orkestrator", version, engines: { bun: engines } }),
      );
      await writeFile(path.join(root, "bin", "orkestrator.js"), "// entry\n");
      await writeFile(path.join(root, "bin", "orkestrator-launcher.js"), "// launcher\n");
      if (supportsWorker) {
        await mkdir(path.join(root, "dist"));
        await writeFile(path.join(root, "dist", "portable-worker-v1"), "1\n");
      }
      if (locked) {
        const runtime = path.join(root, RELEASE_RUNTIME_PATH);
        await mkdir(runtime, { recursive: true });
        await writeFile(path.join(runtime, "package.json"), JSON.stringify({ dependencies: {} }));
        await writeFile(path.join(runtime, "bun.lock"), "fixture lock");
        if (bunPins) await writeFile(path.join(runtime, "bun-pins.json"), JSON.stringify(bunPins));
      }
      return { stdout: "", stderr: "" };
    }
    if (args[1] === "--version") {
      const version = path.basename(path.resolve(args[0]!, "../../../.."));
      return { stdout: `orkestrator ${version}\n`, stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };
  return { run, calls, binaries };
}

const IDLE: HostRestartImpact = {
  workingAgents: 0,
  waitingAgents: 0,
  activePipelines: 0,
  terminals: 0,
  hostServers: 0,
  measuredAt: "2026-10-16T12:00:00.000Z",
};

async function setup(
  options: {
    currentVersion?: string;
    currentBunVersion?: string;
    portable?: boolean;
    bunPins?: unknown;
    host?: BunHost;
    probeVersion?: string;
    supportsWorker?: boolean;
    engines?: string;
    locked?: boolean;
    latest?: string;
    tags?: Record<string, string>;
    fetchImpl?: typeof fetch;
    beforeFrozen?: () => Promise<void>;
    impact?: () => HostRestartImpact;
  } = {},
) {
  const layout = standaloneLayout(dataDir);
  if (!readServiceConfig(layout)) {
    await writeServiceConfig(layout, {
      version: 1,
      dataDir,
      bun: "/usr/local/bin/bun",
      bunVersion: options.currentBunVersion ?? "1.4.3",
      args: [],
      installedAt: "2026-10-16T00:00:00Z",
    });
  }
  const service = new HostMaintenanceService({
    dataDir,
    updater: "standalone",
    version: options.currentVersion ?? "2.21.1",
    emit: () => undefined,
    restart: { runsAs: "service", byHand: "Run: restart it" },
    readers: { impact: async () => options.impact?.() ?? IDLE },
  });
  service.init();
  service.markReady();
  const shutdown = mock(() => undefined);
  const { run, calls, binaries } = runner(
    options.engines,
    options.locked,
    options.supportsWorker,
    options.bunPins,
    options.probeVersion,
    options.beforeFrozen,
  );
  const updater = createStandaloneUpdater({
    service,
    layout,
    dataDir,
    currentVersion: options.currentVersion ?? "2.21.1",
    shutdown,
    fetchImpl:
      options.fetchImpl ?? registry(options.tags ?? { latest: options.latest ?? "2.22.0" }),
    run,
    portable: options.portable,
    bunHost: options.host ?? host,
    restartDelayMs: 30,
    idlePollMs: 5,
    plainRestartDelayMs: 10,
    restartStuckMs: 50,
  });
  updater.start();
  cleanups.push(() => {
    updater.stop();
    service.close();
  });
  return { layout, service, shutdown, calls, binaries, updater };
}

async function until(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

describe("a restart that is not an update", () => {
  test("marks the restart for the launcher, stops the backend and installs nothing", async () => {
    const { service, shutdown, layout, calls } = await setup();
    const before = linkedVersion(layout.current);
    const job = service.requestRestart({ requestId: "r-1", drain: "now" });
    await until(() => shutdown.mock.calls.length > 0);
    expect(existsSync(layout.restartMarker)).toBe(true);
    expect(linkedVersion(layout.current)).toBe(before);
    expect(calls).toEqual([]);
    expect(service.snapshot().restart?.job).toMatchObject({ id: job.id, state: "restarting" });
    await until(() => service.snapshot().restart?.job?.state === "failed");
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  test("when idle waits for running work, and can be cancelled meanwhile", async () => {
    let busy = true;
    let looks = 0;
    const { service, shutdown, layout } = await setup({
      impact: () => {
        looks += 1;
        return { ...IDLE, activePipelines: busy ? 1 : 0 };
      },
    });
    const first = service.requestRestart({ requestId: "r-1" });
    await until(() => service.snapshot().restart?.job?.state === "waiting-for-idle");
    service.cancelRestart(first.id);
    service.requestRestart({ requestId: "r-2" });
    const before = looks;
    await until(() => looks > before + 3);
    expect(shutdown).not.toHaveBeenCalled();
    expect(existsSync(layout.restartMarker)).toBe(false);
    busy = false;
    // Its end, here because this process did not stop.
    await until(() => service.snapshot().restart?.job?.state === "failed");
    expect(shutdown).toHaveBeenCalledTimes(1);
  });
});

describe("createStandaloneUpdater", () => {
  test("checks the dist-tags of the host's update channel and every more stable one", async () => {
    const { service, updater } = await setup({
      tags: { latest: "2.22.0", beta: "2.23.0-beta", alpha: "2.24.0-alpha" },
    });
    const newest = async () => {
      await updater.check();
      return service.snapshot().updater.latestVersion;
    };
    expect(await newest()).toBe("2.22.0");
    service.setUpdateChannel("beta");
    expect(await newest()).toBe("2.23.0-beta");
    service.setUpdateChannel("unstable");
    expect(await newest()).toBe("2.24.0-alpha");
  });

  test("reads only the registry's dist-tags route, never the packument (1009)", async () => {
    const paths: string[] = [];
    const registryServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        paths.push(new URL(request.url).pathname);
        return Response.json({ latest: "2.23.0", beta: "2.24.0-beta" });
      },
    });
    try {
      const { service, updater } = await setup({
        fetchImpl: ((url: string, init?: RequestInit) =>
          fetch(
            String(url).replace(
              "https://registry.npmjs.org",
              `http://127.0.0.1:${registryServer.port}`,
            ),
            init,
          )) as typeof fetch,
      });
      await updater.check();
      expect(service.snapshot().updater.latestVersion).toBe("2.23.0");
      expect(new Set(paths)).toEqual(new Set(["/-/package/orkestrator/dist-tags"]));
    } finally {
      await registryServer.stop(true);
    }
  });

  test("a stable release newer than the last beta reaches the Beta channel", async () => {
    const { service, updater } = await setup({
      tags: { latest: "2.23.0", beta: "2.23.0-beta" },
    });
    service.setUpdateChannel("beta");
    await updater.check();
    expect(service.snapshot().updater).toMatchObject({
      latestVersion: "2.23.0",
      updateAvailable: true,
    });
  });

  test("a portable worker keeps serving if a release lacks the pairing and leaf policies", async () => {
    const { layout, service, shutdown, calls } = await setup({ portable: true });
    const job = service.requestUpdate({ requestedVersion: null });
    await until(() => service.job(job.id)?.state === "failed");
    expect(service.job(job.id)?.error).toContain("portable worker support");
    expect(calls.some((args) => args[1] === "--version")).toBe(false);
    expect(linkedVersion(layout.current)).toBeNull();
    expect(shutdown).not.toHaveBeenCalled();
  });

  test("a compatible portable update uses the normal activation and restart path", async () => {
    const { layout, service, shutdown } = await setup({ portable: true, supportsWorker: true });
    const job = service.requestUpdate({ requestedVersion: null });
    await until(() => shutdown.mock.calls.length > 0);
    expect(service.job(job.id)?.state).toBe("restarting");
    expect(linkedVersion(layout.current)).toBe("2.22.0");
    expect(existsSync(layout.restartMarker)).toBe(true);
  });

  test("installs, smoke checks, switches and restarts", async () => {
    const { layout, service, shutdown, calls } = await setup();
    const job = service.requestUpdate({ requestedVersion: null });
    await until(() => shutdown.mock.calls.length > 0);
    expect(service.job(job.id)).toMatchObject({ state: "restarting", targetVersion: "2.22.0" });
    expect(calls.some((args) => args.includes("--frozen-lockfile"))).toBe(true);
    expect(linkedVersion(layout.current)).toBe("2.22.0");
    expect(existsSync(layout.restartMarker)).toBe(true);
    expect(existsSync(layout.launcher)).toBe(true);
    expect(
      calls.map((args) =>
        args[1] === "--version" ? "smoke" : args[0] === "install" ? "install" : args[1],
      ),
    ).toEqual(["install", "install", "smoke", "toolchain"]);
  });

  test("refuses a release published without its dependency lockfile", async () => {
    const { layout, service, shutdown, calls } = await setup({ locked: false });
    const job = service.requestUpdate({ requestedVersion: null });
    await until(() => service.job(job.id)?.state === "failed");
    expect(service.job(job.id)?.error).toContain("published without its dependency lockfile");
    expect(calls.some((args) => args.includes("--frozen-lockfile"))).toBe(false);
    expect(calls.some((args) => args[1] === "--version")).toBe(false);
    expect(linkedVersion(layout.current)).toBeNull();
    expect(shutdown).not.toHaveBeenCalled();
  });

  test("answers a check request from the registry", async () => {
    const { service } = await setup({ latest: "2.23.0" });
    service.requestCheck();
    await until(() => service.snapshot().checkRequest === null);
    expect(service.snapshot().updater).toMatchObject({
      latestVersion: "2.23.0",
      updateAvailable: true,
    });
  });

  test("a cancel during the countdown leaves current alone", async () => {
    const { layout, service, shutdown } = await setup();
    const job = service.requestUpdate({ requestedVersion: null });
    await until(() => service.job(job.id)?.state === "awaiting-restart");
    service.cancelUpdate(job.id);
    await Bun.sleep(80);
    expect(shutdown).not.toHaveBeenCalled();
    expect(linkedVersion(layout.current)).toBeNull();
  });

  test("a satisfied floor needs no download or pins", async () => {
    const fetchImpl = mock(async () => new Response(null, { status: 500 }));
    const { service, shutdown, binaries } = await setup({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    service.requestUpdate({ requestedVersion: "2.22.0" });
    await until(() => shutdown.mock.calls.length > 0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(new Set(binaries)).toEqual(new Set(["/usr/local/bin/bun"]));
  });

  test("2.42.1-beta provisions Bun 1.5.0 from 1.4.5 before the frozen install, smoke and toolchain", async () => {
    const urls: string[] = [];
    const { layout, service, shutdown, binaries, calls } = await setup({
      currentVersion: "2.42.1-beta",
      currentBunVersion: "1.4.5",
      engines: ">=1.5.0",
      bunPins: pins,
      fetchImpl: (async (url: string) => {
        urls.push(url);
        return new Response(zip);
      }) as typeof fetch,
    });
    await activateRelease(layout, "2.42.1-beta");
    const job = service.requestUpdate({ requestedVersion: "2.42.2-beta" });
    await until(() => shutdown.mock.calls.length > 0 || service.job(job.id)?.state === "failed");
    expect(service.job(job.id)?.error).toBeFalsy();
    expect(urls).toEqual([
      "https://github.com/oven-sh/bun/releases/download/bun-v1.5.0/bun-linux-x64.zip",
    ]);
    const bun = path.join(layout.root, "bun/1.5.0/bun");
    expect(calls[1]).toEqual(["--version"]);
    expect(calls[2]).toContain("--frozen-lockfile");
    expect(calls[3]?.[1]).toBe("--version");
    expect(calls[4]?.slice(1, 3)).toEqual(["toolchain", "install"]);
    expect(binaries).toEqual([
      "/usr/local/bin/bun",
      expect.stringContaining(".install-"),
      bun,
      bun,
      bun,
    ]);
    expect(readServiceConfig(layout)).toMatchObject({
      bun,
      bunVersion: "1.5.0",
      rollbackTarget: {
        version: "2.42.1-beta",
        bun: "/usr/local/bin/bun",
        bunVersion: "1.4.5",
        args: [],
      },
    });
    expect(linkedVersion(layout.previous)).toBe("2.42.1-beta");
    expect(linkedVersion(layout.current)).toBe("2.42.2-beta");
    expect(existsSync(layout.restartMarker)).toBe(true);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  test("cancel keeps the old config, a cached retry selects Bun again and the next release reuses it", async () => {
    const fetchImpl = mock(async () => new Response(zip));
    const options = {
      engines: ">=1.5.0",
      bunPins: pins,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    };
    const { layout, service, shutdown, calls } = await setup(options);
    await activateRelease(layout, "2.21.1");
    const original = await Bun.file(layout.serviceFile).text();
    const first = service.requestUpdate({ requestedVersion: "2.22.0" });
    await until(() => service.job(first.id)?.state === "awaiting-restart");
    service.cancelUpdate(first.id);
    expect(await Bun.file(layout.serviceFile).text()).toBe(original);
    expect(linkedVersion(layout.current)).toBe("2.21.1");
    const retry = service.requestUpdate({ requestedVersion: "2.22.0" });
    await until(() => shutdown.mock.calls.length > 0);
    expect(calls.filter((args) => args[0] === "install")).toHaveLength(2);
    // The retry reuses the Bun the cancelled job verified and published.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const bun = path.join(layout.root, "bun/1.5.0/bun");
    expect(readServiceConfig(layout)?.bun).toBe(bun);
    cleanups.pop()!();
    fetchImpl.mockClear();
    const restarted = await setup({ ...options, currentVersion: "2.22.0" });
    expect(restarted.service.job(retry.id)?.state).toBe("succeeded");
    restarted.service.requestUpdate({ requestedVersion: "2.23.0" });
    await until(() => restarted.shutdown.mock.calls.length > 0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(restarted.binaries).toEqual([bun, bun, bun, bun]);
  });

  test("a same-Bun update records the outgoing release's runtime, replacing a stale record", async () => {
    const { layout, service, shutdown } = await setup();
    // 2.22.0 first ran on another Bun; a reinstall of 2.21.1 left its record.
    await activateRelease(layout, "2.22.0");
    await activateRelease(layout, "2.21.1");
    const config = readServiceConfig(layout)!;
    await writeServiceConfig(layout, {
      ...config,
      args: ["--port", "4000"],
      rollbackTarget: { version: "2.22.0", bun: "/old/bun", bunVersion: "1.4.0", args: ["--old"] },
    });
    service.requestUpdate({ requestedVersion: "2.22.0" });
    await until(() => shutdown.mock.calls.length > 0);
    expect(readServiceConfig(layout)).toMatchObject({
      bun: "/usr/local/bin/bun",
      bunVersion: "1.4.3",
      args: ["--port", "4000"],
      rollbackTarget: {
        version: "2.21.1",
        bun: "/usr/local/bin/bun",
        bunVersion: "1.4.3",
        args: ["--port", "4000"],
      },
    });
    expect(linkedVersion(layout.previous)).toBe("2.21.1");
    expect(linkedVersion(layout.current)).toBe("2.22.0");
  });

  test("a downgrade, a re-upgrade and the next update leave a rollback to the last runtime", async () => {
    const options = { engines: ">=1.5.0", bunPins: pins };
    const first = await setup({ ...options, currentVersion: "2.22.0" });
    const { layout } = first;
    const y = path.join(layout.root, "bun/1.5.0/bun");
    // 2.22.0 ran on x. `service install 2.21.1` moved to y (as the installer does).
    await activateRelease(layout, "2.22.0");
    await writeServiceConfig(layout, {
      version: 1,
      dataDir,
      bun: "/x/bun",
      bunVersion: "1.5.1",
      args: ["--x-flag"],
      installedAt: "2026-10-16T00:00:00Z",
    });
    const reinstalled = readServiceConfig(layout);
    const rollbackTarget = nextRollbackTarget(layout, reinstalled, "2.22.0", "2.21.1");
    await activateRelease(layout, "2.21.1");
    await mkdir(path.dirname(y), { recursive: true });
    await writeFile(y, "#!/bin/sh\necho 1.5.0\n", { mode: 0o700 });
    await writeServiceConfig(layout, {
      version: 1,
      dataDir,
      bun: y,
      bunVersion: "1.5.0",
      args: [],
      rollbackTarget,
      installGeneration: "reinstall",
      installedAt: "2026-10-17T00:00:00Z",
    });
    cleanups.pop()!();
    // Self-update back to 2.22.0 with y, then on to 2.23.0 with y.
    for (const [from, to] of [
      ["2.21.1", "2.22.0"],
      ["2.22.0", "2.23.0"],
    ] as const) {
      const step = await setup({ ...options, currentVersion: from, latest: to });
      step.service.requestUpdate({ requestedVersion: to });
      await until(
        () =>
          step.shutdown.mock.calls.length > 0 || step.service.snapshot().job?.state === "failed",
      );
      expect(step.service.snapshot().job?.error ?? null).toBeNull();
      cleanups.pop()!();
    }
    expect(readServiceConfig(layout)).toMatchObject({
      bun: y,
      bunVersion: "1.5.0",
      rollbackTarget: { version: "2.22.0", bun: y, bunVersion: "1.5.0", args: [] },
    });
  });

  test("a failed activation withdraws the restart and leaves the running release selected", async () => {
    const fetchImpl = mock(async () => new Response(zip));
    const { layout, service, shutdown } = await setup({
      engines: ">=1.5.0",
      bunPins: pins,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await activateRelease(layout, "2.21.0");
    await activateRelease(layout, "2.21.1");
    const before = await Bun.file(layout.serviceFile).text();
    // A directory where the launcher goes makes activation fail after the
    // restart marker was written.
    await mkdir(path.join(layout.launcher, "occupied"), { recursive: true });
    const job = service.requestUpdate({ requestedVersion: "2.22.0" });
    await until(() => service.job(job.id)?.state === "failed");
    expect(await Bun.file(layout.serviceFile).text()).toBe(before);
    expect(linkedVersion(layout.current)).toBe("2.21.1");
    expect(linkedVersion(layout.previous)).toBe("2.21.0");
    expect(existsSync(layout.restartMarker)).toBe(false);
    expect(shutdown).not.toHaveBeenCalled();
    // A retry once the cause is gone activates normally.
    await rm(layout.launcher, { recursive: true });
    service.requestUpdate({ requestedVersion: "2.22.0" });
    await until(() => shutdown.mock.calls.length > 0);
    expect(linkedVersion(layout.current)).toBe("2.22.0");
    expect(readServiceConfig(layout)?.bun).toBe(path.join(layout.root, "bun/1.5.0/bun"));
  });

  test("an unwritable restart marker fails before anything is switched", async () => {
    const { layout, service, shutdown } = await setup({
      engines: ">=1.5.0",
      bunPins: pins,
      fetchImpl: (async () => new Response(zip)) as unknown as typeof fetch,
    });
    await activateRelease(layout, "2.21.1");
    const before = await Bun.file(layout.serviceFile).text();
    await mkdir(path.join(layout.restartMarker, "occupied"), { recursive: true });
    const job = service.requestUpdate({ requestedVersion: "2.22.0" });
    await until(() => service.job(job.id)?.state === "failed");
    expect(await Bun.file(layout.serviceFile).text()).toBe(before);
    expect(linkedVersion(layout.current)).toBe("2.21.1");
    expect(existsSync(layout.launcher)).toBe(false);
    expect(shutdown).not.toHaveBeenCalled();
  });

  for (const change of ["generation", "arguments", "current"] as const) {
    test(`a reinstall while the update waits for idle wins (${change})`, async () => {
      const { layout, service, shutdown } = await setup();
      await activateRelease(layout, "2.21.0");
      await activateRelease(layout, "2.21.1");
      let idle = false;
      let reads = 0;
      service.setReaders({
        impact: async () => {
          reads += 1;
          return {
            workingAgents: idle ? 0 : 1,
            waitingAgents: 0,
            unknownAgents: 0,
            activePipelines: 0,
            terminals: 0,
            hostServers: 0,
            measuredAt: new Date().toISOString(),
          };
        },
      });
      const job = service.requestUpdate({ requestedVersion: "2.22.0", drain: "when-idle" });
      await until(() => reads >= 2);
      // `service install --skip-start` publishes a newer install meanwhile.
      const config = readServiceConfig(layout)!;
      if (change === "current") await activateRelease(layout, "2.21.0");
      await writeServiceConfig(layout, {
        ...config,
        ...(change === "arguments" ? { args: ["--port", "4100"] } : {}),
        installGeneration: change === "arguments" ? undefined : "newer-install",
      });
      const reinstalled = await Bun.file(layout.serviceFile).text();
      const current = linkedVersion(layout.current);
      idle = true;
      await until(() => service.job(job.id)?.state === "failed");
      expect(service.job(job.id)?.error).toContain("reinstalled");
      expect(await Bun.file(layout.serviceFile).text()).toBe(reinstalled);
      expect(linkedVersion(layout.current)).toBe(current);
      expect(existsSync(layout.restartMarker)).toBe(false);
      expect(existsSync(layout.launcher)).toBe(false);
      expect(shutdown).not.toHaveBeenCalled();
    });
  }

  test("a cancel during the Bun download cannot disturb a same-version retry", async () => {
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    let downloads = 0;
    // The first download ignores the abort, like an extraction in progress.
    const fetchImpl = mock(async () => {
      downloads += 1;
      if (downloads === 1) await firstHeld;
      return new Response(zip);
    });
    let releaseRetry!: () => void;
    const retryHeld = new Promise<void>((resolve) => (releaseRetry = resolve));
    let frozen = 0;
    const { layout, service, shutdown } = await setup({
      engines: ">=1.5.0",
      bunPins: pins,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      beforeFrozen: async () => {
        frozen += 1;
        await retryHeld;
      },
    });
    await activateRelease(layout, "2.21.1");
    const first = service.requestUpdate({ requestedVersion: "2.22.0" });
    await until(() => downloads === 1);
    service.cancelUpdate(first.id);
    const retry = service.requestUpdate({ requestedVersion: "2.22.0" });
    await until(() => frozen === 1);
    // Both jobs' temporary directories exist; the cancelled one now unwinds.
    expect((await readdir(layout.releases)).length).toBe(4);
    expect(downloads).toBe(2);
    releaseFirst();
    const unwound = async () => (await readdir(layout.releases)).length === 2;
    for (let tries = 0; !(await unwound()); tries += 1) {
      if (tries > 300) throw new Error("the cancelled job did not unwind");
      await Bun.sleep(5);
    }
    releaseRetry();
    await until(() => shutdown.mock.calls.length > 0);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(service.job(retry.id)?.state).toBe("restarting");
    expect(linkedVersion(layout.current)).toBe("2.22.0");
    expect(await readdir(layout.releases)).toEqual(["2.22.0"]);
  });

  for (const failure of [
    { error: "checksum mismatch", response: () => new Response("wrong") },
    { error: "download failed: HTTP 503", response: () => new Response(null, { status: 503 }) },
    {
      error: "Untrusted Bun download redirect",
      response: () => Response.redirect("https://example.org/bun.zip"),
    },
    { error: "Unsupported Bun platform", host: { ...host, arch: "s390x" } },
    { error: "no matching Bun pin", bunPins: null, reason: "missing pins" },
    { error: "no matching Bun pin", bunPins: { ...pins, version: "1.5.1" }, reason: "pin drift" },
    { error: "SHA-256 pin", bunPins: { ...pins, sha256: {} } },
    { error: "did not report version", probeVersion: "1.5.0-canary" },
    { error: "worker image", portable: true },
  ]) {
    test(`fails before switching or restarting on ${failure.reason ?? failure.error}`, async () => {
      const { layout, service, shutdown, calls } = await setup({
        engines: ">=1.5.0",
        bunPins: pins,
        ...failure,
        fetchImpl: (async () =>
          failure.response?.() ?? new Response(zip)) as unknown as typeof fetch,
      });
      await activateRelease(layout, "2.21.0");
      await activateRelease(layout, "2.21.1");
      const before = await Bun.file(layout.serviceFile).text();
      const job = service.requestUpdate({ requestedVersion: "2.22.0" });
      await until(() => service.job(job.id)?.state === "failed");
      expect(service.job(job.id)?.error).toContain(failure.error);
      expect(calls.length).toBe(failure.probeVersion ? 2 : 1);
      expect(await Bun.file(layout.serviceFile).text()).toBe(before);
      expect(linkedVersion(layout.previous)).toBe("2.21.0");
      expect(linkedVersion(layout.current)).toBe("2.21.1");
      expect(existsSync(layout.restartMarker)).toBe(false);
      expect(shutdown).not.toHaveBeenCalled();
    });
  }

  test("selects native arm64 and baseline builds for x64 without AVX2", () => {
    expect(bunArchiveName({ ...host, arch: "arm64" })).toBe("bun-linux-aarch64.zip");
    expect(bunArchiveName({ ...host, platform: "darwin", arch: "arm64" })).toBe(
      "bun-darwin-aarch64.zip",
    );
    expect(bunArchiveName({ ...host, platform: "darwin", avx2: false })).toBe(
      "bun-darwin-x64-baseline.zip",
    );
    expect(bunArchiveName({ ...host, avx2: false, musl: true })).toBe(
      "bun-linux-x64-musl-baseline.zip",
    );
  });

  test("fails without restarting when nothing newer is published", async () => {
    const { service, shutdown } = await setup({ latest: "2.21.1" });
    const job = service.requestUpdate({ requestedVersion: null });
    await until(() => service.job(job.id)?.state === "failed");
    expect(service.job(job.id)?.error).toContain("newest release");
    expect(shutdown).not.toHaveBeenCalled();
  });
});

test.each(["failed-read", "unknown-terminal"])(
  "when-idle waits through %s until authoritative idle",
  async (mode) => {
    const { service, shutdown } = await setup();
    let idle = false;
    let reads = 0;
    service.setReaders({
      impact: async () => {
        reads += 1;
        if (!idle && mode === "failed-read") throw new Error("unavailable");
        return {
          workingAgents: 0,
          waitingAgents: 0,
          unknownAgents: idle ? 0 : 1,
          activePipelines: 0,
          terminals: 0,
          hostServers: 0,
          measuredAt: new Date().toISOString(),
        };
      },
    });
    const job = service.requestUpdate({ requestedVersion: null, drain: "when-idle" });
    await until(() => reads >= 3);
    expect(service.job(job.id)?.state).toBe("waiting-for-idle");
    expect(shutdown).not.toHaveBeenCalled();
    idle = true;
    await until(() => shutdown.mock.calls.length > 0);
  },
);

test("startup settlement precedes executor startup so interrupted requests are never resumed", async () => {
  const prior = new HostMaintenanceService({
    dataDir,
    updater: "standalone",
    version: "2.21.1",
    emit: () => undefined,
  });
  prior.init();
  prior.markReady();
  const job = prior.requestUpdate({ requestedVersion: "2.22.0" });
  prior.close();
  const { service, calls, shutdown } = await setup();
  await Bun.sleep(40);
  expect(service.job(job.id)?.state).toBe("failed");
  expect(calls).toEqual([]);
  expect(shutdown).not.toHaveBeenCalled();
});

for (const outcome of ["success", "failure"] as const) {
  test(`obsolete standalone ${outcome} cannot overwrite the current channel`, async () => {
    const requests: Array<{ resolve(value: Response): void; reject(error: Error): void }> = [];
    const fetchImpl = (() =>
      new Promise<Response>((resolve, reject) =>
        requests.push({ resolve, reject }),
      )) as unknown as typeof fetch;
    const { service, updater } = await setup({ fetchImpl });
    service.setUpdateChannel("unstable");
    const old = updater.check();
    service.setUpdateChannel("stable");
    const current = updater.check();
    const response = () => Response.json({ latest: "2.23.0", alpha: "2.24.0-alpha" });
    requests.at(-1)!.resolve(response());
    requests[2]!.resolve(response()); // the switch-triggered Stable check
    await current;
    await until(() => service.snapshot().checkRequest === null);
    const expected = service.snapshot().updater;
    for (const request of requests.slice(0, 2)) {
      if (outcome === "success") request.resolve(response());
      else request.reject(new Error("obsolete registry failure"));
    }
    await old;
    expect(service.snapshot().updateChannel).toBe("stable");
    expect(service.snapshot().updater).toEqual(expected);
    expect(service.snapshot().updater.latestVersion).toBe("2.23.0");
  });
}

test("standalone refuses an explicitly requested release outside the current channel", async () => {
  const { service, calls, shutdown } = await setup();
  const job = service.requestUpdate({ requestedVersion: "2.24.0-alpha" });
  await until(() => service.job(job.id)?.state === "failed");
  expect(service.job(job.id)?.error).toContain("not available on the stable channel");
  expect(calls).toEqual([]);
  expect(shutdown).not.toHaveBeenCalled();
});

test("returning to the same channel does not revive an obsolete check generation", async () => {
  const requests: Array<(value: Response) => void> = [];
  const fetchImpl = (() =>
    new Promise<Response>((resolve) => requests.push(resolve))) as unknown as typeof fetch;
  const { service } = await setup({ fetchImpl });
  service.setUpdateChannel("unstable");
  service.setUpdateChannel("stable");
  service.setUpdateChannel("unstable");
  requests[2]!(Response.json({ latest: "2.23.0", alpha: "2.25.0-alpha" }));
  await until(() => service.snapshot().checkRequest === null);
  const expected = service.snapshot();
  requests[0]!(Response.json({ latest: "2.23.0", alpha: "2.99.0-alpha" }));
  requests[1]!(Response.json({ latest: "2.23.0" }));
  await Bun.sleep(10);
  expect(service.snapshot()).toEqual(expected);
});
