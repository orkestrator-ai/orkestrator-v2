import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  linkedVersion,
  readLauncherState,
  readReleaseManifest,
  releaseDirectory,
  standaloneLayout,
} from "@orkestrator/protocol/node/standalone-service";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import {
  activateBundled,
  activeRelease,
  readRuntimeToken,
  restoreActivation,
  waitForRelease,
} from "./release.js";
import { startEnvironments } from "./environments.js";

const TOKEN = "orkworker_" + "t".repeat(43);
const directories: string[] = [];
const servers: Array<{ stop(force?: boolean): unknown }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeRelease(directory: string, version: string): void {
  const root = path.join(directory, "node_modules/orkestrator");
  mkdirSync(path.join(root, "bin"), { recursive: true });
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "orkestrator", version, engines: { bun: ">=1.0.0" } }),
  );
  writeFileSync(path.join(root, "bin/orkestrator-launcher.js"), `// launcher ${version}\n`);
  writeFileSync(path.join(root, "bin/orkestrator.js"), "");
}

/** A home volume on `installed`, and a worker image that bundles `bundled`. */
function worker(installed: string, bundled: string, previous?: string) {
  const root = mkdtempSync(path.join(tmpdir(), "ork-worker-release-"));
  directories.push(root);
  const dataDir = path.join(root, "worker");
  const layout = standaloneLayout(dataDir);
  const seed = path.join(root, "seed");
  writeRelease(seed, bundled);
  mkdirSync(layout.releases, { recursive: true });
  for (const version of [installed, previous]) {
    if (version) writeRelease(releaseDirectory(layout, version), version);
  }
  symlinkSync(releaseDirectory(layout, installed), layout.current);
  if (previous) symlinkSync(releaseDirectory(layout, previous), layout.previous);
  writeFileSync(layout.launcher, `// launcher ${installed}\n`);
  const launcher = () => readFileSync(layout.launcher, "utf8").trim().split(" ").at(-1);
  return { root, dataDir, layout, seed, launcher };
}

describe("activating the release a worker image bundles", () => {
  test("moves current, previous and the launcher, and restore puts all three back", async () => {
    const { layout, seed, launcher } = worker("2.43.0-beta", "2.43.1-beta", "2.42.0");
    expect(await activateBundled(layout, seed, "one")).toBe("2.43.1-beta");
    expect(activeRelease(layout)).toBe("2.43.1-beta");
    expect(linkedVersion(layout.previous)).toBe("2.43.0-beta");
    expect(launcher()).toBe("2.43.1-beta");
    expect(readReleaseManifest(releaseDirectory(layout, "2.43.1-beta"))?.version).toBe(
      "2.43.1-beta",
    );
    for (let repeat = 0; repeat < 2; repeat++) {
      expect(await restoreActivation(layout, "one")).toBe("2.43.0-beta");
      expect(activeRelease(layout)).toBe("2.43.0-beta");
      expect(linkedVersion(layout.previous)).toBe("2.42.0");
      expect(launcher()).toBe("2.43.0-beta");
    }
    // The retry after a failure works the same way.
    expect(await activateBundled(layout, seed, "two")).toBe("2.43.1-beta");
    expect(linkedVersion(layout.previous)).toBe("2.43.0-beta");
  });

  test("an activation repeated after an interruption keeps the way back", async () => {
    const { layout, seed } = worker("2.43.0-beta", "2.43.1-beta");
    // Killed while copying: a partial release directory under the final name.
    mkdirSync(releaseDirectory(layout, "2.43.1-beta"));
    await activateBundled(layout, seed, "one");
    expect(await activateBundled(layout, seed, "one")).toBe("2.43.1-beta");
    expect(await restoreActivation(layout, "one")).toBe("2.43.0-beta");
    expect(existsSync(layout.previous)).toBe(false);
  });

  test("a retry replaces a damaged copy of the same release", async () => {
    const { layout, seed } = worker("2.43.0-beta", "2.43.1-beta");
    await activateBundled(layout, seed, "one");
    await restoreActivation(layout, "one");
    const main = path.join(
      releaseDirectory(layout, "2.43.1-beta"),
      "node_modules/orkestrator/bin/orkestrator.js",
    );
    // The manifest stays intact, so the version alone would not tell.
    writeFileSync(main, "process.exit(1)");
    writeFileSync(`${main}.left-over`, "");
    expect(await activateBundled(layout, seed, "two")).toBe("2.43.1-beta");
    expect(readFileSync(main, "utf8")).toBe("");
    expect(existsSync(`${main}.left-over`)).toBe(false);
    expect(readdirSync(layout.releases).sort()).toEqual(["2.43.0-beta", "2.43.1-beta"]);
    expect(await restoreActivation(layout, "two")).toBe("2.43.0-beta");
  });

  test("a same or newer installed release is left alone", async () => {
    for (const installed of ["2.43.1-beta", "2.43.1", "2.43.2-alpha", "2.44.0"]) {
      const { layout, seed, launcher } = worker(installed, "2.43.1-beta");
      expect(await activateBundled(layout, seed, "one")).toBe(installed);
      expect(launcher()).toBe(installed);
      expect(await restoreActivation(layout, "one")).toBe(installed);
    }
  });

  test("restore ignores another update's journal and a release installed since", async () => {
    const { layout, seed } = worker("2.43.0-beta", "2.43.1-beta");
    await activateBundled(layout, seed, "one");
    expect(await restoreActivation(layout, "other")).toBe("2.43.1-beta");
    writeRelease(releaseDirectory(layout, "2.43.2-beta"), "2.43.2-beta");
    rmSync(layout.current);
    symlinkSync(releaseDirectory(layout, "2.43.2-beta"), layout.current);
    expect(await restoreActivation(layout, "one")).toBe("2.43.2-beta");
    expect(readlinkSync(layout.current)).toContain("2.43.2-beta");
  });

  test("boots counted in an earlier attempt do not decide the next one", async () => {
    const { layout, seed } = worker("2.43.0-beta", "2.43.1-beta");
    const at = new Date().toISOString();
    writeFileSync(
      layout.stateFile,
      JSON.stringify({
        version: 1,
        lastReadyVersion: "2.43.0-beta",
        bootAttempts: { "2.43.1-beta": 2, "2.43.0-beta": 1 },
        bootFailure: { version: "2.43.1-beta", exits: 2, at },
      }),
    );
    await activateBundled(layout, seed, "one");
    expect(readLauncherState(layout)).toMatchObject({
      lastReadyVersion: "2.43.0-beta",
      bootAttempts: { "2.43.0-beta": 1 },
      bootFailure: null,
    });
  });

  test("an empty volume is left for the first boot to seed", async () => {
    const { layout, seed } = worker("2.43.0-beta", "2.43.1-beta");
    rmSync(layout.current);
    expect(await activateBundled(layout, seed, "one")).toBe("2.43.1-beta");
    expect(existsSync(layout.current)).toBe(false);
    expect(await restoreActivation(layout, "one")).toBeNull();
    expect(existsSync(layout.current)).toBe(false);
  });
});

describe("the worker-admin steps of an update", () => {
  /** The shipped entry point, in a "container" of its own on `root`'s volume. */
  async function admin(root: string, runtime: string, ...args: string[]) {
    const started = performance.now();
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", path.join(import.meta.dir, "main.ts"), ...args],
      {
        env: { PATH: process.env.PATH, HOME: root, XDG_RUNTIME_DIR: path.join(root, runtime) },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const output = await new Response(child.stdout).text();
    return { status: await child.exited, output, ms: performance.now() - started };
  }

  test("restore succeeds on a volume that no boot has seeded", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ork-worker-empty-"));
    directories.push(root);
    expect(await admin(root, "none", "restore", "one")).toMatchObject({ status: 0, output: "" });
  });

  test("a lock left by a killed step does not stop the restore, a worker's own does", async () => {
    const { root, layout, seed } = worker("2.43.0-beta", "2.43.1-beta");
    await activateBundled(layout, seed, "one");
    // In the next container the dead holder's PID belongs to a live process.
    const lock = path.join(layout.root, ".activation-lock");
    const holder = path.join(lock, `${process.pid}-${crypto.randomUUID()}`);
    const publication = path.join(layout.root, `.activation-stage-${process.pid}-x`);
    for (const directory of [holder, publication]) mkdirSync(directory, { recursive: true });
    // Where `start` ran, the holder can be the live backend's updater.
    mkdirSync(path.join(root, "run"));
    const waiting = admin(root, "run", "restore", "one");
    expect(await Promise.race([waiting, Bun.sleep(1_500).then(() => "waiting")])).toBe("waiting");
    expect(existsSync(holder)).toBe(true);
    expect(activeRelease(layout)).toBe("2.43.1-beta");
    rmSync(lock, { recursive: true });
    expect(await waiting).toMatchObject({ status: 0, output: "backend=2.43.0-beta\n" });

    await activateBundled(layout, seed, "two");
    mkdirSync(holder, { recursive: true });
    const restored = await admin(root, "none", "restore", "two");
    expect(restored).toMatchObject({ status: 0, output: "backend=2.43.0-beta\n" });
    // Reclaimed, not outwaited: the lock is given up only after 30 seconds.
    expect(restored.ms).toBeLessThan(20_000);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(publication)).toBe(false);
    expect(activeRelease(layout)).toBe("2.43.0-beta");
  }, 60_000);
});

describe("waiting for a worker's backend", () => {
  function booted(version: string, answer: () => Response) {
    const fixture = worker(version, version, "2.42.0");
    const runtime = path.join(fixture.root, "run");
    mkdirSync(runtime);
    const auth = path.join(runtime, "gateway-auth.json");
    writeFileSync(auth, JSON.stringify({ token: TOKEN }));
    const past = new Date(Date.now() - 5_000);
    utimesSync(auth, past, past);
    const seen: Array<string | null> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        seen.push(request.headers.get("authorization"));
        return answer();
      },
    });
    servers.push(server);
    const describeBackend = (generation: string, appVersion = version) =>
      writeFileSync(
        path.join(fixture.dataDir, "backend-instance.json"),
        JSON.stringify({
          version: 1,
          type: "orkestrator-backend-instance",
          installationId: "bk_worker",
          generation,
          pid: fakePid(1),
          startedAt: new Date().toISOString(),
          url: `http://127.0.0.1:${server.port}/`,
          appVersion,
          authFile: auth,
          dataDir: fixture.dataDir,
          publicApiSchemaVersion: 1,
        }),
      );
    const wait = (timeoutMs = 200) =>
      waitForRelease({ layout: fixture.layout, dataDir: fixture.dataDir, runtime }, version, {
        timeoutMs,
        pollMs: 5,
        gateway: `http://127.0.0.1:${server.port}/__orkestrator/`,
      });
    return { ...fixture, runtime, seen, describeBackend, wait };
  }

  test("ready means this very backend answers with this boot's token", async () => {
    const worker = booted("2.43.1-beta", () =>
      Response.json({ appVersion: "2.43.1-beta", generation: "gen" }),
    );
    expect(await worker.wait()).toBe(false);
    // Left behind by an unclean stop: right version, another generation.
    worker.describeBackend("stale");
    expect(await worker.wait()).toBe(false);
    worker.describeBackend("gen");
    expect(await worker.wait(5_000)).toBe(true);
    expect(worker.seen.at(-1)).toBe(`Bearer ${TOKEN}`);
    expect(readRuntimeToken(worker.runtime)).toBe(TOKEN);
  });

  test("a refused request or another version is not ready", async () => {
    const refused = booted("2.43.1-beta", () => new Response("no", { status: 401 }));
    refused.describeBackend("gen");
    expect(await refused.wait()).toBe(false);
    const other = booted("2.43.1-beta", () =>
      Response.json({ appVersion: "2.43.0-beta", generation: "gen" }),
    );
    other.describeBackend("gen");
    expect(await other.wait()).toBe(false);
  });

  test("the launcher's rollback ends the wait at once", async () => {
    const worker = booted("2.43.1-beta", () => new Response("no", { status: 503 }));
    const wait = worker.wait(60_000);
    writeFileSync(
      worker.layout.stateFile,
      JSON.stringify({
        version: 1,
        bootAttempts: {},
        rollback: {
          failedVersion: "2.43.1-beta",
          restoredVersion: "2.42.0",
          at: new Date().toISOString(),
        },
      }),
    );
    expect(await wait).toBe(false);
    rmSync(worker.layout.current);
    symlinkSync(releaseDirectory(worker.layout, "2.42.0"), worker.layout.current);
    expect(await worker.wait(60_000)).toBe(false);
  });
});

describe("starting container environments again", () => {
  test("settles each record before its start and reports the ones that failed", async () => {
    const calls: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { command, args } = (await request.json()) as {
          command: string;
          args: { environmentId: string };
        };
        calls.push(`${args.environmentId} ${command}`);
        const bad =
          request.headers.get("authorization") !== `Bearer ${TOKEN}` ||
          (command === "start_environment" && args.environmentId === "b") ||
          (command === "sync_environment_status" && args.environmentId === "c");
        return Response.json({}, { status: bad ? 500 : 200 });
      },
    });
    servers.push(server);
    const gateway = `http://127.0.0.1:${server.port}/__orkestrator/`;
    expect(await startEnvironments(["a", "b", "c"], { gateway, token: TOKEN })).toEqual(["b"]);
    for (const id of ["a", "b", "c"]) {
      expect(calls.filter((call) => call.startsWith(`${id} `))).toEqual([
        `${id} sync_environment_status`,
        `${id} start_environment`,
      ]);
    }
    server.stop(true);
    expect(await startEnvironments(["a"], { gateway, token: TOKEN })).toEqual(["a"]);
  });
});
