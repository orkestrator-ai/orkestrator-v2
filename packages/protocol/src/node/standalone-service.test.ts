import { fakePid } from "../testing/fake-pids.js";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { loseBunExitEvents } from "../testing/lost-exit.js";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CommandFailedError } from "./command-capture.js";
import {
  activateRelease,
  installRelease,
  isNewerVersion,
  linkedVersion,
  nextRollbackTarget,
  readLauncherState,
  readReleaseManifest,
  readServiceConfig,
  readStartupFailure,
  readDatabaseUpgrade,
  recordBackendServed,
  recordDatabaseUpgrade,
  RELEASE_RUNTIME_PATH,
  releaseDirectory,
  runFile,
  satisfiesBunRange,
  standaloneLayout,
  writeServiceConfig,
  withActivationLock,
  type CommandRunner,
  type StandaloneServiceConfig,
  serviceUnitName,
} from "./standalone-service.js";

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-standalone-"));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

/**
 * Stands in for `bun install`: the fetch install lays out the package the
 * release would get, with its published lockfile unless `lockfile` is false;
 * the frozen install adds its dependencies, which this fake has none of.
 */
function fakeInstall(
  version: string,
  options: { produce?: boolean; lockfile?: boolean } = {},
): CommandRunner {
  return async (_file, args, runOptions) => {
    expect(args[0]).toBe("install");
    if (options.produce === false || args.includes("--frozen-lockfile")) {
      return { stdout: "", stderr: "" };
    }
    const root = path.join(runOptions.cwd!, "node_modules", "orkestrator");
    await mkdir(path.join(root, "bin"), { recursive: true });
    await writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "orkestrator", version, engines: { bun: ">=1.4.3" } }),
    );
    await writeFile(path.join(root, "bin", "orkestrator.js"), "// entry\n");
    if (options.lockfile !== false) {
      const runtime = path.join(root, RELEASE_RUNTIME_PATH);
      await mkdir(runtime, { recursive: true });
      await writeFile(path.join(runtime, "package.json"), "{}\n");
      await writeFile(path.join(runtime, "bun.lock"), "{}\n");
    }
    return { stdout: "", stderr: "" };
  };
}

describe("the record that a backend became ready", () => {
  test("names the backend and leaves no temporary file", async () => {
    const layout = standaloneLayout(dataDir);
    await mkdir(layout.root);
    await recordBackendServed(dataDir, "1.0.0");
    await recordBackendServed(dataDir, "2.0.0");
    expect(await Bun.file(layout.servedMarker).json()).toMatchObject({
      version: "2.0.0",
      pid: process.pid,
    });
    expect(readdirSync(layout.root)).toEqual([path.basename(layout.servedMarker)]);
  });

  test("is not written where no service was ever installed", async () => {
    await recordBackendServed(dataDir, "1.0.0");
    expect(readdirSync(dataDir)).toEqual([]);
  });
});

describe("the record of a running database upgrade", () => {
  test("is there from the first step until it ends", async () => {
    const layout = standaloneLayout(dataDir);
    await mkdir(layout.root, { recursive: true });
    expect(readDatabaseUpgrade(layout)).toBeNull();
    recordDatabaseUpgrade(layout, { completed: 0, total: 2 });
    recordDatabaseUpgrade(layout, { completed: 1, total: 2 });
    expect(readDatabaseUpgrade(layout)).toEqual({ completed: 1, total: 2 });
    expect(await Bun.file(layout.upgradeMarker).json()).toMatchObject({ pid: process.pid });
    recordDatabaseUpgrade(layout, null);
    expect(readDatabaseUpgrade(layout)).toBeNull();
    expect(readdirSync(layout.root)).toEqual([]);
  });

  test("one that a killed backend left behind, or a damaged one, does not count", async () => {
    const layout = standaloneLayout(dataDir);
    await mkdir(layout.root, { recursive: true });
    for (const record of [
      { pid: fakePid(1), completed: 1, total: 2 },
      { pid: 0, completed: 1, total: 2 },
      { pid: process.pid, completed: 3, total: 2 },
      { pid: process.pid },
      null,
    ]) {
      await writeFile(layout.upgradeMarker, JSON.stringify(record));
      expect(readDatabaseUpgrade(layout)).toBeNull();
    }
  });
});

describe("standalone releases", () => {
  test("installs a release by one rename and reuses a complete one", async () => {
    const layout = standaloneLayout(dataDir);
    let installs = 0;
    const run: CommandRunner = async (...args) => {
      installs += 1;
      return fakeInstall("2.22.0")(...args);
    };
    const dir = await installRelease(layout, "2.22.0", { bun: "bun", run });
    expect(dir).toBe(releaseDirectory(layout, "2.22.0"));
    expect(readReleaseManifest(dir)).toEqual({ version: "2.22.0", engines: { bun: ">=1.4.3" } });
    const installsForFirstRelease = installs;
    await installRelease(layout, "2.22.0", { bun: "bun", run });
    expect(installs).toBe(installsForFirstRelease);
  });

  test("the install that fetches the package runs no scripts and is not the one kept", async () => {
    const layout = standaloneLayout(dataDir);
    const installs: { args: string[]; cwd: string; env?: NodeJS.ProcessEnv }[] = [];
    const run: CommandRunner = async (file, args, options) => {
      installs.push({ args, cwd: options.cwd!, env: options.env });
      return fakeInstall("2.22.0")(file, args, options);
    };
    await installRelease(layout, "2.22.0", { bun: "bun", run });
    expect(installs).toHaveLength(2);
    const [fetch, frozen] = installs;
    expect(fetch!.args).toContain("--ignore-scripts");
    expect(fetch!.args).not.toContain("--frozen-lockfile");
    expect(frozen!.args).toContain("--frozen-lockfile");
    expect(frozen!.args).toContain("--production");
    expect(frozen!.args).toContain("--ignore-scripts");
    const cache = (call: { args: string[] }) => call.args[call.args.indexOf("--cache-dir") + 1];
    expect(cache(fetch!)).toBe(path.join(fetch!.cwd, ".cache"));
    expect(cache(frozen!)).toBe(path.join(frozen!.cwd, ".cache"));
    expect(cache(fetch!)).not.toBe(cache(frozen!));
    expect(fetch!.env?.BUN_INSTALL_CACHE_DIR).toBe(cache(fetch!));
    expect(frozen!.env?.BUN_INSTALL_CACHE_DIR).toBe(cache(frozen!));
    expect(frozen!.cwd).not.toBe(fetch!.cwd);
    expect(readdirSync(layout.releases)).toEqual(["2.22.0"]);
  });

  test("an install that produced nothing usable leaves no release behind", async () => {
    const layout = standaloneLayout(dataDir);
    await expect(
      installRelease(layout, "2.22.0", {
        bun: "bun",
        run: fakeInstall("2.22.0", { produce: false }),
      }),
    ).rejects.toThrow("produced no usable release");
    expect(existsSync(releaseDirectory(layout, "2.22.0"))).toBe(false);
  });

  test("a release published without its lockfile is refused and leaves no release", async () => {
    const layout = standaloneLayout(dataDir);
    const installs: string[][] = [];
    await expect(
      installRelease(layout, "2.36.3-beta", {
        bun: "bun",
        run: async (file, args, options) => {
          installs.push(args);
          return fakeInstall("2.36.3-beta", { lockfile: false })(file, args, options);
        },
      }),
    ).rejects.toThrow("was published without its dependency lockfile");
    // Only the fetch ran: nothing resolved the release's dependencies afresh.
    expect(installs).toHaveLength(1);
    expect(readdirSync(layout.releases)).toEqual([]);
  });

  test("activation moves current and remembers previous", async () => {
    const layout = standaloneLayout(dataDir);
    await installRelease(layout, "2.21.1", { bun: "bun", run: fakeInstall("2.21.1") });
    await installRelease(layout, "2.22.0", { bun: "bun", run: fakeInstall("2.22.0") });
    await activateRelease(layout, "2.21.1");
    expect(linkedVersion(layout.current)).toBe("2.21.1");
    expect(linkedVersion(layout.previous)).toBeNull();
    await activateRelease(layout, "2.22.0");
    expect(linkedVersion(layout.current)).toBe("2.22.0");
    expect(linkedVersion(layout.previous)).toBe("2.21.1");
  });

  test("reads an absent launcher state as empty", () => {
    expect(readLauncherState(standaloneLayout(dataDir))).toEqual({
      version: 1,
      lastReadyVersion: null,
      bootAttempts: {},
      rollback: null,
      bootFailure: null,
    });
  });
});

describe("startup failure", () => {
  const SINCE = Date.parse("2026-10-30T12:00:00.000Z");
  const LATER = "2026-10-30T12:00:05.000Z";
  const EARLIER = "2026-10-30T11:00:00.000Z";

  async function state(value: Record<string, unknown>, previous?: string): Promise<void> {
    const layout = standaloneLayout(dataDir);
    await mkdir(layout.root, { recursive: true });
    await writeFile(layout.stateFile, JSON.stringify({ version: 1, bootAttempts: {}, ...value }));
    if (previous) await symlink(releaseDirectory(layout, previous), layout.previous);
  }

  const read = () => readStartupFailure(standaloneLayout(dataDir), "2.0.0", SINCE);
  const failed = (exits: number, at = LATER) => ({ version: "2.0.0", exits, at });

  test("a rollback of this release names what replaced it", async () => {
    await state({
      rollback: { failedVersion: "2.0.0", restoredVersion: "1.0.0", at: LATER },
      bootFailure: failed(2),
    });
    expect(read()).toEqual({ restoredVersion: "1.0.0" });
  });

  test("records from before the install or for another release do not count", async () => {
    await state({
      rollback: { failedVersion: "2.0.0", restoredVersion: "1.0.0", at: EARLIER },
      bootFailure: failed(5, EARLIER),
    });
    expect(read()).toBeNull();
    await state({
      rollback: { failedVersion: "3.0.0", restoredVersion: "1.0.0", at: LATER },
      bootFailure: { version: "3.0.0", exits: 5, at: LATER },
    });
    expect(read()).toBeNull();
  });

  test("one exit is not a failure yet", async () => {
    await state({ bootFailure: failed(1) });
    expect(read()).toBeNull();
  });

  test("used-up boots with no previous release fail at once", async () => {
    await state({ bootFailure: failed(2) });
    expect(read()).toEqual({ restoredVersion: null });
  });

  test("used-up boots wait for the rollback that is coming", async () => {
    await state({ bootFailure: failed(2), lastReadyVersion: "1.0.0" }, "1.0.0");
    expect(read()).toBeNull();
  });

  test("a release that was ready before is never rolled back", async () => {
    await state({ bootFailure: failed(2), lastReadyVersion: "2.0.0" }, "1.0.0");
    expect(read()).toEqual({ restoredVersion: null });
  });
});

describe("rollback target", () => {
  const config = (
    args: string[],
    rollbackTarget?: { version: string; args: string[] },
  ): StandaloneServiceConfig => ({
    version: 1,
    dataDir: "/data",
    bun: "bun",
    bunVersion: "1.4.4",
    args,
    ...(rollbackTarget ? { rollbackTarget } : {}),
    installedAt: "",
  });

  test("records what the replaced release was running with", () => {
    const layout = standaloneLayout(dataDir);
    expect(nextRollbackTarget(layout, config(["--old"]), "1.0.0", "2.0.0")).toEqual({
      version: "1.0.0",
      bun: "bun",
      bunVersion: "1.4.4",
      args: ["--old"],
    });
  });

  test("a first install has nothing to go back to", () => {
    const layout = standaloneLayout(dataDir);
    expect(nextRollbackTarget(layout, null, null, "2.0.0")).toBeUndefined();
  });

  test("a release restored by a rollback keeps the arguments it ran with", async () => {
    const layout = standaloneLayout(dataDir);
    await mkdir(layout.root, { recursive: true });
    await symlink(releaseDirectory(layout, "1.0.0"), layout.previous);
    const rolledBack = config(["--new"], { version: "1.0.0", args: ["--old"] });
    expect(nextRollbackTarget(layout, rolledBack, "1.0.0", "2.0.0")).toEqual({
      version: "1.0.0",
      bun: "bun",
      bunVersion: "1.4.4",
      args: ["--old"],
    });
  });

  test("a reinstall keeps the previous release's arguments but replaces its own", () => {
    const layout = standaloneLayout(dataDir);
    const target = { version: "1.0.0", args: ["--old"] };
    expect(nextRollbackTarget(layout, config(["--new"], target), "2.0.0", "2.0.0")).toEqual(target);
    expect(nextRollbackTarget(layout, config(["--new"], target), "1.0.0", "1.0.0")).toBeUndefined();
  });

  test("reading service.json keeps a valid target and drops a malformed one", async () => {
    const layout = standaloneLayout(dataDir);
    await writeServiceConfig(layout, config([], { version: "1.0.0", args: ["--old"] }));
    expect(readServiceConfig(layout)?.rollbackTarget).toEqual({
      version: "1.0.0",
      args: ["--old"],
    });
    await writeFile(
      layout.serviceFile,
      JSON.stringify({ ...config([]), rollbackTarget: { version: 1 } }),
    );
    expect(readServiceConfig(layout)?.rollbackTarget).toBeUndefined();
  });
});

test("a service is named after its platform, and after its data folder unless that is the default", () => {
  const home = "/home/a/.config/orkestrator-v2";
  expect(serviceUnitName("linux", home, home)).toBe("orkestrator-backend.service");
  expect(serviceUnitName("linux", `${home}/`, home)).toBe("orkestrator-backend.service");
  expect(serviceUnitName("darwin", home, home)).toBe("ai.orkestrator.backend");
  const other = serviceUnitName("linux", "/srv/ork", home);
  expect(other).toMatch(/^orkestrator-backend-[0-9a-f]{8}\.service$/);
  expect(serviceUnitName("darwin", "/srv/ork", home)).toBe(
    other.replace("orkestrator-backend", "ai.orkestrator.backend").replace(".service", ""),
  );
});

test("isNewerVersion orders releases numerically, prereleases before their release", () => {
  expect(isNewerVersion("2.22.0", "2.21.1")).toBe(true);
  expect(isNewerVersion("2.10.0", "2.9.9")).toBe(true);
  expect(isNewerVersion("2.21.1", "2.21.1")).toBe(false);
  expect(isNewerVersion("2.22.0-rc.1", "2.22.0")).toBe(false);
  expect(isNewerVersion("2.22.0", "2.22.0-rc.1")).toBe(true);
});

test("satisfiesBunRange understands the published forms", () => {
  expect(satisfiesBunRange(">=1.4.3", "1.4.3")).toBe(true);
  expect(satisfiesBunRange(">=1.4.3", "1.5.0")).toBe(true);
  expect(satisfiesBunRange(">=1.4.3", "1.4.2")).toBe(false);
  expect(satisfiesBunRange("1.4.3", "1.4.4")).toBe(false);
  expect(satisfiesBunRange(undefined, "1.0.0")).toBe(true);
});

test.each(["bootFailure", "rollback"])(
  "startup failure accepts only evidence from this install: %s",
  async (kind) => {
    const layout = standaloneLayout(dataDir);
    await mkdir(layout.root, { recursive: true });
    for (const installGeneration of [undefined, "old-install", "new-install"]) {
      await writeFile(
        layout.stateFile,
        JSON.stringify({
          version: 1,
          [kind]:
            kind === "bootFailure"
              ? { version: "2.0.0", exits: 2, at: new Date().toISOString(), installGeneration }
              : {
                  failedVersion: "2.0.0",
                  restoredVersion: "1.0.0",
                  at: new Date().toISOString(),
                  installGeneration,
                },
        }),
      );
      const failure = readStartupFailure(layout, "2.0.0", 0, "new-install");
      if (installGeneration === "new-install")
        expect(failure).toEqual({ restoredVersion: kind === "rollback" ? "1.0.0" : null });
      else expect(failure).toBeNull();
    }
  },
);

describe.skipIf(process.platform === "win32")("runFile", () => {
  test("returns both streams from a clean exit", async () => {
    expect(
      await runFile("sh", ["-c", "printf out; printf err >&2; pwd >&2"], {
        cwd: dataDir,
        timeoutMs: 10_000,
      }),
    ).toEqual({ stdout: "out", stderr: expect.stringContaining("err") });
  });

  test("a failing exit rejects with its code and output", async () => {
    const error = await runFile("sh", ["-c", "printf nope >&2; exit 5"], {
      timeoutMs: 10_000,
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(CommandFailedError);
    expect(error).toMatchObject({ exitCode: 5, stderr: "nope", message: "nope" });
  });

  test("settles at exit while a background child holds its output", async () => {
    const started = Date.now();
    const { stdout } = await runFile("sh", ["-c", "printf done; sleep 5 & exit 0"], {
      timeoutMs: 10_000,
    });
    expect(stdout).toBe("done");
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  test("a lost completion event fails at the deadline, never as a success", async () => {
    const restore = loseBunExitEvents();
    try {
      await expect(runFile("sh", ["-c", "printf out"], { timeoutMs: 300 })).rejects.toMatchObject({
        timedOut: true,
      });
    } finally {
      restore();
    }
  });
});

test.skipIf(process.platform === "win32")(
  "aborting a real detached installer kills it and removes staging",
  async () => {
    const layout = standaloneLayout(dataDir);
    const controller = new AbortController();
    let childPid = 0;
    const run: CommandRunner = (_file, _args, options) =>
      runFile("sh", ["-c", "echo $$; exec sleep 30"], options).catch((error) => {
        childPid = Number(error.stdout.trim());
        throw error;
      });
    const pending = installRelease(layout, "2.22.0", {
      bun: "bun",
      run,
      signal: controller.signal,
    });
    const timer = setTimeout(() => controller.abort(), 150);
    try {
      await expect(pending).rejects.toMatchObject({ aborted: true });
      // SIGKILL delivery precedes asynchronous process reaping.
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          process.kill(childPid, 0);
        } catch {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(childPid).toBeGreaterThan(0);
      expect(() => process.kill(childPid, 0)).toThrow();
      expect(readdirSync(layout.releases)).toEqual([]);
      expect(existsSync(layout.current)).toBe(false);
    } finally {
      clearTimeout(timer);
    }
  },
);

test("an installer that returns after abort cannot publish a release", async () => {
  const layout = standaloneLayout(dataDir);
  const controller = new AbortController();
  await expect(
    installRelease(layout, "2.22.0", {
      bun: "bun",
      signal: controller.signal,
      run: async (...args) => {
        const result = await fakeInstall("2.22.0")(...args);
        controller.abort(new Error("interrupted"));
        return result;
      },
    }),
  ).rejects.toThrow("interrupted");
  expect(readdirSync(layout.releases)).toEqual([]);
});

test("a cancelled install still unwinding cannot delete a same-version retry's files", async () => {
  const layout = standaloneLayout(dataDir);
  const cancelled = new AbortController();
  let releaseFirst!: () => void;
  const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
  let firstSelecting!: () => void;
  const firstReachedSelect = new Promise<void>((resolve) => (firstSelecting = resolve));
  // Like a Bun extraction, the selection ignores the abort until it finishes.
  const first = installRelease(layout, "2.22.0", {
    bun: "bun",
    run: fakeInstall("2.22.0"),
    signal: cancelled.signal,
    selectBun: async () => {
      firstSelecting();
      await firstHeld;
      return "bun";
    },
  });
  await firstReachedSelect;
  cancelled.abort(new Error("cancelled"));

  let releaseRetry!: () => void;
  const retryHeld = new Promise<void>((resolve) => (releaseRetry = resolve));
  let retryFrozen!: () => void;
  const retryReachedFrozen = new Promise<void>((resolve) => (retryFrozen = resolve));
  const retry = installRelease(layout, "2.22.0", {
    bun: "bun",
    run: async (file, args, options) => {
      if (args.includes("--frozen-lockfile")) {
        retryFrozen();
        await retryHeld;
      }
      return fakeInstall("2.22.0")(file, args, options);
    },
    selectBun: async () => "bun",
  });
  // The retry has fetched the package and is installing when the cancelled
  // call unwinds and cleans up.
  await retryReachedFrozen;
  releaseFirst();
  await expect(first).rejects.toThrow("cancelled");
  releaseRetry();
  expect(await retry).toBe(releaseDirectory(layout, "2.22.0"));
  expect(readReleaseManifest(releaseDirectory(layout, "2.22.0"))?.version).toBe("2.22.0");
  expect(readdirSync(layout.releases)).toEqual(["2.22.0"]);
});

describe("activation failure", () => {
  const NOW = Date.parse("2026-12-18T00:00:00.000Z");
  afterEach(() => setSystemTime());

  test("restores the configuration and previous link when current cannot move", async () => {
    const layout = standaloneLayout(dataDir);
    await mkdir(layout.root, { recursive: true });
    await activateRelease(layout, "2.21.0");
    await activateRelease(layout, "2.21.1");
    const original: StandaloneServiceConfig = {
      version: 1,
      dataDir,
      bun: "/usr/local/bin/bun",
      bunVersion: "1.4.5",
      args: ["--port", "1"],
      installGeneration: "install-1",
      installedAt: "2026-10-16T00:00:00Z",
    };
    await writeServiceConfig(layout, original);
    const before = await Bun.file(layout.serviceFile).text();
    // pointLink stages `<link>.<pid>.<Date.now()>.tmp`; a non-empty directory
    // there makes the current link's switch fail after service.json moved.
    setSystemTime(new Date(NOW));
    const blocker = `${layout.current}.${process.pid}.${NOW}.tmp`;
    await mkdir(blocker, { recursive: true });
    await writeFile(path.join(blocker, "occupied"), "");
    await expect(
      activateRelease(layout, "2.22.0", {
        ...original,
        bun: path.join(layout.root, "bun/1.5.0/bun"),
        bunVersion: "1.5.0",
        rollbackTarget: { version: "2.21.1", bun: original.bun, bunVersion: "1.4.5", args: [] },
      }),
    ).rejects.toThrow();
    expect(await Bun.file(layout.serviceFile).text()).toBe(before);
    expect(linkedVersion(layout.current)).toBe("2.21.1");
    expect(linkedVersion(layout.previous)).toBe("2.21.0");
  });

  test("a first activation that fails leaves no previous link or configuration behind", async () => {
    const layout = standaloneLayout(dataDir);
    await mkdir(layout.root, { recursive: true });
    await activateRelease(layout, "2.21.1");
    setSystemTime(new Date(NOW));
    const blocker = `${layout.current}.${process.pid}.${NOW}.tmp`;
    await mkdir(blocker, { recursive: true });
    await writeFile(path.join(blocker, "occupied"), "");
    await expect(
      activateRelease(layout, "2.22.0", {
        version: 1,
        dataDir,
        bun: "/usr/local/bin/bun",
        bunVersion: "1.5.0",
        args: [],
        installedAt: "2026-10-16T00:00:00Z",
      }),
    ).rejects.toThrow();
    expect(existsSync(layout.serviceFile)).toBe(false);
    expect(linkedVersion(layout.previous)).toBeNull();
    expect(linkedVersion(layout.current)).toBe("2.21.1");
  });
});

describe("activation lock", () => {
  test("serializes holders and refuses after the wait", async () => {
    const layout = standaloneLayout(dataDir);
    const order: string[] = [];
    let releaseFirst!: () => void;
    const held = new Promise<void>((resolve) => (releaseFirst = resolve));
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => (entered = resolve));
    const first = withActivationLock(layout, async () => {
      entered();
      order.push("first:start");
      await held;
      order.push("first:end");
    });
    await firstEntered;
    await expect(
      withActivationLock(layout, async () => order.push("refused"), { waitMs: 30, pollMs: 5 }),
    ).rejects.toThrow("activating a release");
    const second = withActivationLock(layout, async () => order.push("second"), { pollMs: 5 });
    await Bun.sleep(20);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["first:start", "first:end", "second"]);
    // A holder that threw still releases it.
    await expect(
      withActivationLock(layout, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await withActivationLock(layout, async () => "free", { waitMs: 0 })).toBe("free");
  });
});
