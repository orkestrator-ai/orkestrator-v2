import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";

import {
  download,
  ensureTools,
  PINNED_TOOLS,
  dockerAnswers,
  DEFAULT_SETTINGS,
  HOST_LOOPBACK_ENV,
  INSTANCE_MARKER_ENV,
  assertInside,
  daemonConfig,
  daemonEnvironment,
  dockerdArguments,
  instancePaths,
  CHECKOUT_FILE,
  checkoutRootName,
  defaultInstanceRoot,
  disposableDockerStateBase,
  legacyInstanceRoot,
  recordCheckout,
  isOwnedProcess,
  isRunning,
  listRecords,
  markedProcesses,
  missingPrerequisites,
  parseArguments,
  sameImage,
  readRecord,
  readStartTime,
  reapStale,
  removableDirectories,
  restartInstance,
  startInstance,
  startWithImages,
  stopInstance,
  suiteEnvironment,
  transferImage,
  type InstanceRecord,
  type LauncherOptions,
} from "../../scripts/disposable-docker-daemon";

// The launcher drives a Linux rootless daemon and identifies its processes
// through /proc (start time, environment marker). Cases that spawn or inspect
// processes run only where /proc exists; the pure cases run everywhere.
const linuxTest = test.skipIf(process.platform !== "linux");

let scratch = "";
let root = "";
let runtimeBase = "";
let stubDir = "";

beforeEach(() => {
  scratch = mkdtempSync(path.join(os.tmpdir(), "ddd-"));
  root = path.join(scratch, "root");
  runtimeBase = path.join(scratch, "rt");
  stubDir = path.join(scratch, "stub");
  mkdirSync(root);
  mkdirSync(runtimeBase);
  mkdirSync(stubDir);
});

afterEach(async () => {
  // Stop anything a failed test left running, through the launcher itself.
  for (const record of listRecords(root)) {
    await stopInstance(record.name, options()).catch(() => undefined);
  }
  rmSync(scratch, { recursive: true, force: true });
});

/**
 * Stands in for `dockerd-rootless.sh`: a parent that, like RootlessKit, has a
 * child of its own. Both inherit the instance marker from the environment.
 */
function stubScript(): string {
  const script = path.join(stubDir, "fake-rootless.sh");
  if (!existsSync(script)) writeFileSync(script, "#!/bin/sh\nsleep 300 &\nwait\n", { mode: 0o755 });
  return script;
}

/**
 * Waits until `marker` is carried by exactly `count` live processes. The stub's
 * child is forked by the stub itself after `startInstance` returns, and a
 * SIGKILLed process leaves `/proc` only once the kernel has run its exit, so a
 * single read right after either step can see the tree half-formed under load.
 */
async function waitForMarkedProcesses(marker: string, count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (markedProcesses(marker).length !== count && Date.now() < deadline) await Bun.sleep(10);
  expect(markedProcesses(marker).length).toBe(count);
}

/**
 * `"running"` exactly when `isRunning(record)` holds. On failure, sample the
 * process and its log for flaky case 10181. Each probe can fail independently
 * as the process exits or the host comes under load.
 */
function runningState(
  record: InstanceRecord,
  readText = (file: string) => readFileSync(file, "utf8"),
  findMarkedProcesses = markedProcesses,
): string {
  if (isRunning(record)) return "running";
  const identity = record.process;
  if (!identity) return "not running: no recorded process";
  let state: string;
  let startTime = "unknown";
  try {
    const stat = readText(`/proc/${identity.pid}/stat`);
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    state = fields[0] ?? "unknown";
    startTime = fields[19] ?? "unknown";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    state = code === "ENOENT" ? "gone" : `unreadable (${code ?? "error"})`;
  }
  let marked: string;
  try {
    const environment = readText(`/proc/${identity.pid}/environ`).split("\0");
    marked = environment.includes(`${INSTANCE_MARKER_ENV}=${record.marker}`) ? "present" : "absent";
  } catch (error) {
    marked = `unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})`;
  }
  let processCount: string;
  try {
    processCount = `${findMarkedProcesses(record.marker).length} marked processes`;
  } catch (error) {
    processCount = `marked process scan failed (${(error as NodeJS.ErrnoException).code ?? "error"})`;
  }
  let log: string;
  try {
    log = JSON.stringify(readText(record.paths.log).slice(-2_000));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    log = code === "ENOENT" ? "missing" : `unreadable (${code ?? "error"})`;
  }
  return [
    `not running: pid ${identity.pid} state ${state}`,
    `start time ${startTime} (recorded ${identity.startTime})`,
    `marker ${marked}`,
    processCount,
    `daemon log ${log}`,
  ].join(", ");
}

function options(overrides: Partial<LauncherOptions> = {}): LauncherOptions {
  return {
    root,
    runtimeBase,
    rootlessScript: () => stubScript(),
    tools: async () => stubDir,
    ready: async () => true,
    readyTimeoutMs: 5_000,
    stopTimeoutMs: 5_000,
    log: () => undefined,
    ...overrides,
  };
}

function record(name = "unit"): InstanceRecord {
  return {
    schema: 1,
    name,
    marker: "m".repeat(32),
    runtimeBase,
    settings: DEFAULT_SETTINGS,
    paths: instancePaths(root, runtimeBase, name),
    process: null,
    images: [],
    createdAt: new Date(0).toISOString(),
  };
}

describe("default instance root", () => {
  test("lives in the user's state directory, one per checkout, never in the checkout", () => {
    const home = "/home/u";
    const checkout = "/home/u/orkestrator-ai/workspaces/feature-1";
    const fromHome = defaultInstanceRoot({}, checkout, home);
    expect(fromHome).toBe(
      path.join("/home/u/.local/state/orkestrator-disposable-docker", checkoutRootName(checkout)),
    );
    expect(fromHome.startsWith(`${checkout}/`)).toBe(false);
    expect(defaultInstanceRoot({ XDG_STATE_HOME: "/state" }, checkout, home)).toBe(
      path.join("/state/orkestrator-disposable-docker", checkoutRootName(checkout)),
    );
    // A relative XDG_STATE_HOME is invalid by the specification and ignored.
    expect(disposableDockerStateBase({ XDG_STATE_HOME: "state" }, home)).toBe(
      "/home/u/.local/state/orkestrator-disposable-docker",
    );
    expect(
      defaultInstanceRoot({ ORKESTRATOR_DISPOSABLE_DOCKER_ROOT: " /explicit " }, checkout, home),
    ).toBe("/explicit");
    expect(legacyInstanceRoot(checkout)).toBe(`${checkout}/output/disposable-docker`);
  });

  test("names each checkout by its directory and a hash of its whole path", () => {
    const one = checkoutRootName("/a/feature-1");
    expect(one).toMatch(/^feature-1-[0-9a-f]{12}$/);
    expect(checkoutRootName("/b/feature-1")).not.toBe(one);
    expect(checkoutRootName("/a/feature-1/")).toBe(one);
    expect(checkoutRootName("/a/we ird$name")).toMatch(/^we_ird_name-[0-9a-f]{12}$/);
  });

  test("a root under the state directory records its checkout; any other root does not", () => {
    const home = path.join(scratch, "home");
    const env = {};
    const managed = defaultInstanceRoot(env, "/a/feature-1", home);
    mkdirSync(managed, { recursive: true });
    recordCheckout(managed, "/a/feature-1", env, home);
    expect(readFileSync(path.join(managed, CHECKOUT_FILE), "utf8")).toBe("/a/feature-1\n");
    // The record is not an instance, and no instance name can collide with it.
    expect(listRecords(managed)).toEqual([]);
    expect(() => parseArguments(["start", "--name", CHECKOUT_FILE], root)).toThrow();

    recordCheckout(root, "/a/feature-1", env, home);
    expect(existsSync(path.join(root, CHECKOUT_FILE))).toBe(false);
  });
});

describe("arguments", () => {
  test("defaults to slirp4netns with host loopback refused and live-restore off", () => {
    const parsed = parseArguments(["start"], root);
    expect(parsed).toMatchObject({ command: "start", name: "default", root, settings: {} });
    expect(DEFAULT_SETTINGS).toEqual({
      mode: "rootless",
      network: "slirp4netns",
      hostLoopback: false,
      liveRestore: false,
      addressPool: "172.30.0.0/16",
      poolSize: 24,
      ipv6: false,
      storage: "containerd",
    });
  });

  test("reads every option and refuses unknown or malformed ones", () => {
    const parsed = parseArguments(
      ["--", "start", "--name", "q1", "--net", "vpnkit", "--host-loopback"],
      root,
    );
    expect(parsed.settings).toEqual({ network: "vpnkit", hostLoopback: true });
    expect(parseArguments(["load-image", "--name", "q1", "img:tag"], root).images).toEqual([
      "img:tag",
    ]);
    expect(() => parseArguments(["start", "--live-restore"], root)).toThrow("unsupported");
    expect(() => parseArguments(["restart", "--net", "pasta"], root)).toThrow(
      "only accepted by start",
    );
    expect(() => parseArguments(["start", "--net", "host"], root)).toThrow("--net");
    expect(parseArguments(["start", "--storage", "overlay2"], root).settings).toEqual({
      storage: "overlay2",
    });
    expect(() => parseArguments(["start", "--storage", "btrfs"], root)).toThrow("--storage");
    expect(() => parseArguments(["restart", "--storage", "overlay2"], root)).toThrow(
      "only accepted by start",
    );
    expect(() => parseArguments(["start", "--address-pool", "10.0.0.0/28"], root)).toThrow();
    expect(() => parseArguments(["start", "--name", "../x"], root)).toThrow("Instance name");
    expect(() => parseArguments(["start", "--surprise"], root)).toThrow("Unknown argument");
    expect(() => parseArguments(["start", "--name"], root)).toThrow("needs a value");
  });
});

describe("image identity", () => {
  const layers = '["sha256:aaa","sha256:bbb"]';
  const line = (
    id: string,
    content = layers,
    config = '{"Cmd":["sh"],"Env":["A=1"],"User":"node"}',
  ) => `${id}\t${content}\t2026-11-10T00:30:04Z\tamd64\t${config}`;

  test("the same id, or the same content under the other image store, is the same image", () => {
    expect(sameImage(line("sha256:manifest"), line("sha256:manifest"))).toBe(true);
    // containerd store (manifest digest) to overlay2 (config digest).
    expect(sameImage(line("sha256:manifest"), line("sha256:config"))).toBe(true);
  });

  test("configuration-only changes cannot pass across image stores", () => {
    for (const changed of [
      { Cmd: ["other"] },
      { Env: ["A=2"] },
      { User: "root" },
      { Entrypoint: ["other"] },
    ]) {
      const config = { Cmd: ["sh"], Env: ["A=1"], User: "node", ...changed };
      expect(
        sameImage(line("sha256:manifest"), line("sha256:config", layers, JSON.stringify(config))),
      ).toBe(false);
    }
    expect(
      sameImage(
        line("sha256:a"),
        line("sha256:b", layers, '{"User":"node","Env":["A=1"],"Cmd":["sh"]}'),
      ),
    ).toBe(true);
    for (const config of ["null", "", "[]", "invalid"]) {
      expect(sameImage(line("sha256:a"), line("sha256:b", layers, config))).toBe(false);
    }
  });

  test("different content, or an unreadable line, is not", () => {
    expect(sameImage(line("sha256:a"), line("sha256:b", '["sha256:aaa"]'))).toBe(false);
    expect(sameImage(line("sha256:a"), "")).toBe(false);
    expect(sameImage("sha256:a", "sha256:b")).toBe(false);
    expect(sameImage(line("sha256:a", "null"), line("sha256:b", "null"))).toBe(false);
  });
});

describe("daemon configuration", () => {
  test("every path is private to the instance and the socket fits a Unix socket", () => {
    const paths = instancePaths(root, runtimeBase, "unit");
    expect(path.dirname(paths.instanceDir)).toBe(root);
    for (const key of ["dataRoot", "home", "log", "config", "record"] as const) {
      expect(paths[key].startsWith(`${paths.instanceDir}/`)).toBe(true);
    }
    expect(path.dirname(paths.runtimeDir)).toBe(runtimeBase);
    for (const key of ["socket", "execRoot", "pidFile", "rootlesskitState"] as const) {
      expect(paths[key].startsWith(`${paths.runtimeDir}/`)).toBe(true);
    }
    expect(() => instancePaths(root, path.join(scratch, "x".repeat(120)), "unit")).toThrow(
      "too long",
    );
    expect(dockerdArguments(paths)).toEqual([
      `--data-root=${paths.dataRoot}`,
      `--exec-root=${paths.execRoot}`,
      `--pidfile=${paths.pidFile}`,
      `--host=unix://${paths.socket}`,
      `--config-file=${paths.config}`,
    ]);
    expect(daemonConfig({ ...DEFAULT_SETTINGS, liveRestore: true })).toEqual({
      "default-address-pools": [{ base: "172.30.0.0/16", size: 24 }],
      "live-restore": true,
    });
    // overlay2 turns the containerd image store off for this data root only.
    expect(daemonConfig({ ...DEFAULT_SETTINGS, storage: "overlay2" })).toEqual({
      "default-address-pools": [{ base: "172.30.0.0/16", size: 24 }],
      "live-restore": false,
      features: { "containerd-snapshotter": false },
      "storage-driver": "overlay2",
    });
  });

  test("the daemon environment is private and drops the caller's Docker selection", () => {
    const env = daemonEnvironment(record(), "/tools", {
      PATH: "/usr/bin",
      HOME: "/home/someone",
      DOCKER_HOST: "unix:///var/run/docker.sock",
      DOCKER_CONFIG: "/home/someone/.docker",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });
    const paths = record().paths;
    expect(env.DOCKER_HOST).toBeUndefined();
    expect(env.DOCKER_CONFIG).toBeUndefined();
    expect(env.PATH).toBe("/tools:/usr/bin");
    expect(env.HOME).toBe(paths.home);
    expect(env.XDG_RUNTIME_DIR).toBe(paths.runtimeDir);
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe("unix:path=/run/user/1000/bus");
    expect(env.DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR).toBe(paths.rootlesskitState);
    expect(env.DOCKERD_ROOTLESS_ROOTLESSKIT_NET).toBe("slirp4netns");
    expect(env.DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER).toBe("builtin");
    expect(env.DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK).toBe("true");
    expect(env[INSTANCE_MARKER_ENV]).toBe("m".repeat(32));
    const open = daemonEnvironment(
      { ...record(), settings: { ...DEFAULT_SETTINGS, hostLoopback: true } },
      "/tools",
      {},
    );
    expect(open.DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK).toBe("false");
  });

  test("the suite environment selects the instance and names its restart", () => {
    const env = suiteEnvironment(record(), "/bin/bun");
    expect(env.DOCKER_HOST).toBe(`unix://${record().paths.socket}`);
    expect(env[HOST_LOOPBACK_ENV]).toBe("disabled");
    expect(env.ORKESTRATOR_LIVE_DAEMON_RESTART_COMMAND).toContain(" restart --name unit --root ");
  });

  test("prerequisites name what is missing", () => {
    const missing = missingPrerequisites(
      "alice",
      (file) => (file === "/etc/subuid" ? "alice:100000:65536\n" : "bob:100000:65536\n"),
      (command) => command !== "newuidmap",
    );
    expect(missing).toContain("newuidmap is not on PATH");
    expect(missing).toContain("/etc/subgid has no range for alice");
    expect(missing.some((line) => line.includes("/etc/subuid"))).toBe(false);
  });
});

describe("removal boundaries", () => {
  test("refuses the parent itself, a path outside it and a symbolic link", () => {
    expect(() => assertInside(root, root)).toThrow("not inside");
    expect(() => assertInside(root, path.join(root, ".."))).toThrow("not inside");
    expect(() => assertInside(root, "/etc")).toThrow("not inside");
    symlinkSync(os.tmpdir(), path.join(root, "link"));
    expect(() => assertInside(root, path.join(root, "link"))).toThrow("symbolic link");
    expect(() => assertInside(root, path.join(root, "unit"))).not.toThrow();
  });

  test("a record naming directories the launcher did not create removes nothing", () => {
    const forged = record();
    forged.paths = { ...forged.paths, instanceDir: os.homedir() };
    expect(() => removableDirectories(forged, root)).toThrow("did not create");
    expect(removableDirectories(record(), root)).toEqual([
      record().paths.runtimeDir,
      record().paths.instanceDir,
    ]);
  });

  test("never copies orkestrator-v2:latest", async () => {
    await expect(transferImage(record(), "orkestrator-v2:latest")).rejects.toThrow("latest");
    await expect(transferImage(record(), "orkestrator-v2")).rejects.toThrow("latest");
  });
});

describe("process identity", () => {
  linuxTest("a live process without the instance marker is not owned", () => {
    const self = { pid: process.pid, startTime: readStartTime(process.pid)! };
    expect(self.startTime).not.toBeNull();
    expect(isOwnedProcess(self, "not-this-marker")).toBe(false);
    expect(isOwnedProcess({ pid: process.pid, startTime: "0" }, "x")).toBe(false);
  });
});

describe("lifecycle", () => {
  // These cases start, restart and stop real process trees, and the launcher's
  // own stop and ready deadlines in `options()` are already 5 s each, the same
  // as Bun's default test budget. A loaded host that spends one of those
  // deadlines would fail the test on Bun's clock instead of the launcher's.
  const LIFECYCLE_TIMEOUT_MS = 30_000;

  linuxTest(
    "start, restart and stop own exactly the instance's processes and directories",
    async () => {
      const started = await startInstance("unit", {}, options());
      expect(isRunning(started)).toBe(true);
      // The parent and the child it started both carry the marker.
      await waitForMarkedProcesses(started.marker, 2);
      expect(existsSync(started.paths.config)).toBe(true);
      expect(readRecord(root, "unit")?.process).toEqual(started.process);
      await expect(startInstance("unit", {}, options())).rejects.toThrow("already running");

      // A restart replaces the whole tree and keeps the data root.
      writeFileSync(path.join(started.paths.dataRoot, "kept"), "image layers");
      const before = started.process!;
      const restarted = await restartInstance(
        "unit",
        options({ runtimeBase: path.join(scratch, "different") }),
      );
      expect(restarted.process!.pid).not.toBe(before.pid);
      expect(isOwnedProcess(before, started.marker)).toBe(false);
      expect(isRunning(restarted)).toBe(true);
      expect(existsSync(path.join(started.paths.dataRoot, "kept"))).toBe(true);

      expect(
        await stopInstance("unit", options({ runtimeBase: path.join(scratch, "different") })),
      ).toBe(true);
      expect(markedProcesses(started.marker)).toEqual([]);
      expect(existsSync(started.paths.instanceDir)).toBe(false);
      expect(existsSync(started.paths.runtimeDir)).toBe(false);
      expect(await stopInstance("unit", options())).toBe(false);
    },
    LIFECYCLE_TIMEOUT_MS,
  );

  linuxTest("a daemon that never answers is stopped and removed", async () => {
    await expect(
      startInstance("dead", {}, options({ ready: async () => false, readyTimeoutMs: 300 })),
    ).rejects.toThrow("did not answer");
    expect(existsSync(path.join(root, "dead"))).toBe(false);
    expect(existsSync(instancePaths(root, runtimeBase, "dead").runtimeDir)).toBe(false);
  });

  linuxTest(
    "start reaps an instance whose daemon died and leaves a running one alone",
    async () => {
      const running = await startInstance("alive", {}, options());
      const stale = await startInstance("stale", {}, options());
      // Kill the whole tree once it exists, then let the kernel finish the exits:
      // a reap that runs while the killed parent is still exiting rightly
      // finds it running.
      await waitForMarkedProcesses(stale.marker, 2);
      for (const identity of markedProcesses(stale.marker)) process.kill(identity.pid, "SIGKILL");
      await waitForMarkedProcesses(stale.marker, 0);
      expect(await reapStale(options())).toEqual(["stale"]);
      expect(existsSync(stale.paths.instanceDir)).toBe(false);
      expect(isRunning(running)).toBe(true);
      // Something that is not a record is never touched.
      mkdirSync(path.join(root, "notes"));
      expect(await reapStale(options())).toEqual([]);
      expect(existsSync(path.join(root, "notes"))).toBe(true);
    },
    LIFECYCLE_TIMEOUT_MS,
  );
});

describe("review regressions", () => {
  linuxTest("concurrent start and restart cannot reap an in-flight launch", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entering = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = startInstance(
      "first",
      {},
      options({
        tools: async () => {
          entered();
          await gate;
          return stubDir;
        },
      }),
    );
    await entering;
    const second = startInstance("second", {}, options());
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(runningState(a)).toBe("running");
    expect(runningState(b)).toBe("running");
    const [restarted, third] = await Promise.all([
      restartInstance("first", options()),
      startInstance("third", {}, options()),
    ]);
    expect(runningState(restarted)).toBe("running");
    expect(runningState(third)).toBe("running");
    // Neither the restart nor the start may touch an instance it does not name.
    expect(readRecord(root, "second")?.process).toEqual(b.process);
    expect(runningState(b)).toBe("running");
    expect(readRecord(root, "first")?.process).toEqual(restarted.process);
  });

  test("liveness diagnostics preserve other evidence when probes fail", () => {
    const pid = fakePid(0);
    const stopped = { ...record(), process: { pid, startTime: "123" } };
    const readText = (file: string) => {
      if (file === `/proc/${pid}/environ`) return "PATH=/bin\0";
      const code = file === stopped.paths.log ? "EISDIR" : "EACCES";
      throw Object.assign(new Error("fixture read failure"), { code });
    };
    const state = runningState(stopped, readText, () => {
      throw Object.assign(new Error("fixture process scan failure"), { code: "EIO" });
    });

    expect(state).toContain(`not running: pid ${pid} state unreadable (EACCES)`);
    expect(state).toContain("start time unknown (recorded 123)");
    expect(state).toContain("marker absent");
    expect(state).toContain("marked process scan failed (EIO)");
    expect(state).toContain("daemon log unreadable (EISDIR)");
  });

  test("liveness diagnostics distinguish missing proc stat and an empty daemon log", () => {
    const pid = fakePid(0);
    const stopped = { ...record(), process: { pid, startTime: "123" } };
    const state = runningState(
      stopped,
      (file) => {
        if (file === stopped.paths.log) return "";
        throw Object.assign(new Error("fixture process gone"), { code: "ENOENT" });
      },
      () => [],
    );

    expect(state).toContain(`not running: pid ${pid} state gone`);
    expect(state).toContain("0 marked processes");
    expect(state).toContain('daemon log ""');
  });

  test("a checksum mismatch removes the untrusted download", async () => {
    const destination = path.join(scratch, "untrusted");
    await expect(
      download({ url: "data:text/plain,not-an-executable", sha256: "0".repeat(64) }, destination),
    ).rejects.toThrow("SHA-256");
    expect(existsSync(destination)).toBe(false);
    PINNED_TOOLS["test-bad-hash"] = {
      rootlessExtras: { url: "data:text/plain,not-a-tarball", sha256: "0".repeat(64) },
      slirp4netns: { url: "data:text/plain,never-used", sha256: "0".repeat(64) },
    };
    try {
      await expect(ensureTools(root, "test-bad-hash")).rejects.toThrow("SHA-256");
      expect(readdirSync(path.join(root, "tools"))).toEqual([]);
    } finally {
      delete PINNED_TOOLS["test-bad-hash"];
    }
  });

  test("qualified latest references and live-restore are rejected before mutation", async () => {
    for (const ref of [
      "docker.io/library/orkestrator-v2:latest",
      "registry.example/team/orkestrator-v2",
      "orkestrator-v2:latest@sha256:abc",
    ]) {
      await expect(transferImage(record(), ref)).rejects.toThrow("latest");
    }
    await expect(startInstance("unsafe", { liveRestore: true }, options())).rejects.toThrow(
      "unsupported",
    );
    expect(readRecord(root, "unsafe")).toBeNull();
  });
});

/** Fake Docker records argv and endpoint selection; it never contacts any daemon. */
function fakeDocker(mode: string): () => void {
  const old = { ...process.env };
  const script = path.join(stubDir, "docker");
  writeFileSync(
    script,
    `#!${process.execPath}
const fs = require("node:fs");
let args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_DOCKER_LOG, JSON.stringify({ pid: process.pid, args, context: process.env.DOCKER_CONTEXT, tls: process.env.DOCKER_TLS_VERIFY }) + "\\n");
const destination = args[0] === "--host";
if (destination) args = args.slice(2);
const mode = process.env.FAKE_DOCKER_MODE;
if (args[0] === "info" && mode === "hang") { setInterval(() => {}, 1000); }
else if (args[0] === "image") {
  const id = destination && (mode === "mismatch" || mode === "config-mismatch") ? "sha256:other" : destination && mode === "cross-store" ? "sha256:destination" : "sha256:expected";
  console.log(id + '\t["sha256:layer"]\t2026-11-10T00:30:04Z\tamd64\t' + JSON.stringify({ Cmd: [destination && (mode === "config-mismatch" || mode === "mismatch") ? "other" : "sh"] }));
}
else if (args[0] === "save") {
  if (mode === "save-fail") process.exit(3);
  const bytes = Buffer.alloc(1024 * 1024);
  const write = () => { while (process.stdout.write(bytes)) {} };
  process.stdout.on("drain", write);
  if (mode === "load-fail") write();
  else process.stdout.end(bytes);
} else if (args[0] === "load") {
  if (mode === "load-fail") process.exit(4);
  process.stdin.resume();
}
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${stubDir}:${old.PATH}`;
  process.env.DOCKER_CONTEXT = "production-context";
  process.env.DOCKER_TLS_VERIFY = "1";
  process.env.FAKE_DOCKER_LOG = path.join(scratch, "docker.log");
  process.env.FAKE_DOCKER_MODE = mode;
  delete process.env.DOCKER_HOST;
  return () => {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
  };
}

describe("Docker subprocesses", () => {
  linuxTest("cross-store transfer records the destination identity", async () => {
    const restore = fakeDocker("cross-store");
    try {
      const started = await startInstance("cross-copy", {}, options());
      expect(await transferImage(started, "fixture:dev")).toEqual({
        reference: "fixture:dev",
        id: "sha256:destination",
      });
      expect(readRecord(root, "cross-copy")?.images).toEqual([
        { reference: "fixture:dev", id: "sha256:destination" },
      ]);
    } finally {
      restore();
    }
  });

  linuxTest("a reference whose configuration changes during transfer is rejected", async () => {
    const restore = fakeDocker("config-mismatch");
    try {
      const started = await startInstance("changed-copy", {}, options());
      await expect(transferImage(started, "fixture:dev")).rejects.toThrow("arrived as");
      expect(readRecord(root, "changed-copy")?.images).toEqual([]);
    } finally {
      restore();
    }
  });

  linuxTest(
    "successful copy preserves source context and forces the private destination",
    async () => {
      const restore = fakeDocker("success");
      try {
        const started = await startInstance("copy", {}, options());
        await expect(transferImage(started, "fixture:dev")).resolves.toEqual({
          reference: "fixture:dev",
          id: "sha256:expected",
        });
        writeFileSync(started.paths.socket, "stand-in socket");
        expect(await dockerAnswers(started, 500)).toBe(true);
        const calls = readFileSync(process.env.FAKE_DOCKER_LOG!, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(
          calls
            .filter((call) => call.args[0] !== "--host")
            .every((call) => call.context === "production-context"),
        ).toBe(true);
        const destinations = calls.filter((call) => call.args[0] === "--host");
        expect(destinations.length).toBe(3);
        expect(
          destinations.every(
            (call) =>
              call.args[1] === `unix://${started.paths.socket}` &&
              call.context === "" &&
              call.tls === "",
          ),
        ).toBe(true);
        expect(suiteEnvironment(started).DOCKER_CONTEXT).toBe("");
        expect(readRecord(root, "copy")?.images).toEqual([
          { reference: "fixture:dev", id: "sha256:expected" },
        ]);
      } finally {
        restore();
      }
    },
  );

  for (const mode of ["load-fail", "save-fail", "mismatch"]) {
    linuxTest(`copy failure (${mode}) rejects normally so startup cleanup can run`, async () => {
      const restore = fakeDocker(mode);
      try {
        await expect(startWithImages("copy", {}, ["fixture:dev"], options())).rejects.toThrow();
        expect(readRecord(root, "copy")).toBeNull();
        const calls = readFileSync(process.env.FAKE_DOCKER_LOG!, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        for (const call of calls) expect(readStartTime(call.pid)).toBeNull();

        expect(existsSync(instancePaths(root, runtimeBase, "copy").runtimeDir)).toBe(false);
      } finally {
        restore();
      }
    });
  }

  linuxTest("hung info is bounded by the startup deadline and cleans up", async () => {
    const restore = fakeDocker("hang");
    try {
      const before = Date.now();
      await expect(
        startInstance(
          "hung",
          {},
          options({
            ready: undefined,
            rootlessScript: () => {
              const script = path.join(stubDir, "socket-daemon.sh");
              writeFileSync(
                script,
                '#!/bin/sh\nfor arg in "$@"; do case "$arg" in --host=unix://*) touch "${arg#--host=unix://}";; esac; done\nsleep 300 &\nwait\n',
                { mode: 0o755 },
              );
              return script;
            },
            readyTimeoutMs: 150,
          }),
        ),
      ).rejects.toThrow("did not answer");
      expect(Date.now() - before).toBeLessThan(3000);
      expect(readRecord(root, "hung")).toBeNull();
    } finally {
      restore();
    }
  });
});
