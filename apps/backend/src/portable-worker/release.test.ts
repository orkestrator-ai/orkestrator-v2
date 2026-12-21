import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
  });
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
