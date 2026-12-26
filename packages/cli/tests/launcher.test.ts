import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  childEnvironment,
  enterPortableWorkerShell,
} from "../../../tests/helpers/child-environment";

/**
 * Runs the real launcher (`bin/orkestrator-launcher.js`) against fake
 * releases whose entry behaves like the backend: it answers `toolchain
 * install`, and for `serve` writes the instance descriptor naming its process
 * and version, then waits for SIGTERM.
 */

const LAUNCHER = path.resolve(import.meta.dir, "../bin/orkestrator-launcher.js");

const FAKE_ENTRY = `
import { existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
// Set around these tests; no launcher may pass it on.
if (process.env.ORKESTRATOR_PORTABLE_WORKER) process.exit(1);
const packageRoot = path.resolve(import.meta.dir, "..");
const release = path.resolve(packageRoot, "../..");
const version = path.basename(release);
const mode = readFileSync(path.join(packageRoot, "mode"), "utf8").trim();
if (args[0] === "toolchain") process.exit(0);
if (mode === "crash") process.exit(1);
if (mode.startsWith("refuse:") && args.includes(mode.slice("refuse:".length))) process.exit(1);
if (mode === "unready") {
  const dataDir = args[args.indexOf("--data-dir") + 1];
  const { appendFileSync } = await import("node:fs");
  appendFileSync(path.join(dataDir, "failed-pids"), process.pid + "\\n");
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
const dataDir = args[args.indexOf("--data-dir") + 1];
writeFileSync(path.join(dataDir, "backend-instance.json"), JSON.stringify({ pid: process.pid, appVersion: version }));
process.on("SIGTERM", () => process.exit(0));
if (mode.startsWith("update-to:")) {
  // What the self-updater does: switch current, mark the restart, exit.
  setTimeout(() => {
    const root = path.join(dataDir, "backend");
    const next = path.join(root, "releases", mode.slice("update-to:".length));
    const staged = path.join(root, "next-service.json");
    if (existsSync(staged)) {
      renameSync(staged, path.join(root, "service.json"));
      writeFileSync(path.join(packageRoot, "mode"), "good");
    }
    const temporary = path.join(root, "current.tmp");
    rmSync(temporary, { force: true });
    symlinkSync(next, temporary);
    renameSync(temporary, path.join(root, "current"));
    writeFileSync(path.join(root, "restart-requested"), "now");
    process.exit(0);
  }, 300);
}
setInterval(() => {}, 1000);
`;

let dataDir: string;
let launcher: ChildProcess | null = null;

// As from a portable worker's shell, where the entry skips its Bun switch: a
// spawn below that passes on `process.env` fails in CI too.
let leaveWorkerShell: () => void;
beforeAll(() => {
  leaveWorkerShell = enterPortableWorkerShell();
});
afterAll(() => leaveWorkerShell());

afterEach(async () => {
  if (launcher && launcher.exitCode === null) {
    const exited = new Promise((resolve) => launcher!.once("exit", resolve));
    launcher.kill("SIGTERM");
    await exited;
  }
  launcher = null;
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

async function release(version: string, mode: string): Promise<string> {
  const dir = path.join(dataDir, "backend", "releases", version);
  const bin = path.join(dir, "node_modules", "orkestrator", "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "orkestrator.js"), FAKE_ENTRY);
  await writeFile(path.join(dir, "node_modules", "orkestrator", "mode"), mode);
  return dir;
}

async function setup(options: {
  current: string;
  bun?: string;
  previous?: string;
  lastReady?: string;
  args?: string[];
  rollbackTarget?: { version: string; args: string[]; bun?: string; bunVersion?: string };
  installGeneration?: string;
  /** Occupy the launcher's service.json temporary path, so rewriting it fails. */
  blockServiceWrite?: boolean;
}): Promise<void> {
  const root = path.join(dataDir, "backend");
  await symlink(path.join(root, "releases", options.current), path.join(root, "current"));
  if (options.previous) {
    await symlink(path.join(root, "releases", options.previous), path.join(root, "previous"));
  }
  await writeFile(
    path.join(root, "service.json"),
    JSON.stringify({
      version: 1,
      installGeneration: options.installGeneration,
      dataDir,
      bun: options.bun ?? process.execPath,
      bunVersion: options.bun ? "1.5.0" : Bun.version,
      args: options.args ?? [],
      ...(options.rollbackTarget ? { rollbackTarget: options.rollbackTarget } : {}),
    }),
  );
  if (options.lastReady) {
    await writeFile(
      path.join(root, "launcher-state.json"),
      JSON.stringify({ version: 1, lastReadyVersion: options.lastReady, bootAttempts: {} }),
    );
  }
  // `exec` keeps the shell's PID, which names the launcher's temporary file.
  const command = options.blockServiceWrite
    ? [
        "/bin/sh",
        [
          "-c",
          'mkdir -p "$1/backend/service.json.$$.tmp/occupied" && exec "$2" "$3" "$1"',
          "sh",
          dataDir,
          process.execPath,
          LAUNCHER,
        ],
      ]
    : [process.execPath, [LAUNCHER, dataDir]];
  launcher = spawn(command[0] as string, command[1] as string[], {
    stdio: "ignore",
    env: childEnvironment({
      ORKESTRATOR_LAUNCHER_RETRY_DELAY_MS: "20",
      ORKESTRATOR_LAUNCHER_CRASH_DELAY_MS: "20",
      ORKESTRATOR_LAUNCHER_READY_TIMEOUT_MS: "1000",
      ORKESTRATOR_LAUNCHER_READY_POLL_MS: "20",
      ORKESTRATOR_LAUNCHER_STOP_TIMEOUT_MS: "50",
    }),
  });
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function until(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(25);
  }
}

describe("orkestrator-launcher", () => {
  test("rolls back to the previous release when a new one never becomes ready", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-"));
    await release("1.0.0", "good");
    await release("2.0.0", "crash");
    await setup({
      current: "2.0.0",
      previous: "1.0.0",
      lastReady: "1.0.0",
      installGeneration: "new-install",
    });
    const state = () => readJson(path.join(dataDir, "backend", "launcher-state.json"));
    await until(
      () => readJson(path.join(dataDir, "backend-instance.json"))?.appVersion === "1.0.0",
    );
    expect(state()?.rollback).toMatchObject({
      failedVersion: "2.0.0",
      restoredVersion: "1.0.0",
      installGeneration: "new-install",
    });
    // The restored release was already the last ready one, so only clearing the
    // failure shows the launcher has seen it become ready again.
    await until(() => state()?.bootFailure === null);
    expect(state()?.lastReadyVersion).toBe("1.0.0");
  }, 30_000);

  test("a restored release runs with the arguments it had, not the new install's", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-"));
    await release("1.0.0", "refuse:--new-flag");
    await release("2.0.0", "crash");
    await setup({
      current: "2.0.0",
      previous: "1.0.0",
      lastReady: "1.0.0",
      args: ["--new-flag"],
      rollbackTarget: { version: "1.0.0", args: [] },
    });
    await until(
      () => readJson(path.join(dataDir, "backend-instance.json"))?.appVersion === "1.0.0",
    );
  }, 30_000);

  test("the same version reached by a self-update runs with the service's arguments", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-"));
    await release("1.0.0", "good");
    await release("2.0.0", "refuse:--old-flag");
    await setup({
      current: "2.0.0",
      previous: "1.0.0",
      rollbackTarget: { version: "2.0.0", args: ["--old-flag"] },
    });
    await until(
      () => readJson(path.join(dataDir, "backend-instance.json"))?.appVersion === "2.0.0",
    );
  }, 30_000);

  test("records consecutive failed boots when nothing can be rolled back to", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-"));
    await release("2.0.0", "crash");
    await setup({ current: "2.0.0", installGeneration: "new-install" });
    const failure = () =>
      readJson(path.join(dataDir, "backend", "launcher-state.json"))?.bootFailure as
        { version: string; exits: number; at: string } | undefined;
    await until(() => (failure()?.exits ?? 0) >= 2);
    expect(failure()).toMatchObject({ version: "2.0.0", installGeneration: "new-install" });
    expect(Number.isNaN(Date.parse(failure()!.at))).toBe(false);
  }, 30_000);

  test("starts the new release at once after a self-update asks for a restart", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-"));
    await release("1.0.0", "update-to:2.0.0");
    await release("2.0.0", "good");
    await setup({ current: "1.0.0" });
    await until(
      () => readJson(path.join(dataDir, "backend-instance.json"))?.appVersion === "2.0.0",
    );
    const state = readJson(path.join(dataDir, "backend", "launcher-state.json"));
    await until(
      () =>
        readJson(path.join(dataDir, "backend", "launcher-state.json"))?.lastReadyVersion ===
        "2.0.0",
    );
    expect(state?.rollback ?? null).toBeNull();
  }, 30_000);

  test.each(["good", "crash"])(
    "reloads Bun on self-update and restores it on rollback (%s)",
    async (mode) => {
      dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-runtime-"));
      const root = path.join(dataDir, "backend");
      await release("1.0.0", "update-to:2.0.0");
      await release("2.0.0", mode);
      const log = path.join(root, "invocations");
      const runtime = async (name: string) => {
        const file = path.join(root, name);
        await writeFile(
          file,
          `#!/bin/sh\necho "${name} $2" >> "${log}"\nexec "${process.execPath}" "$@"\n`,
          { mode: 0o700 },
        );
        return file;
      };
      const old = await runtime("old");
      const next = await runtime("next");
      await writeFile(
        path.join(root, "next-service.json"),
        JSON.stringify({
          version: 1,
          dataDir,
          args: [],
          bun: next,
          bunVersion: "1.5.0",
          rollbackTarget: { version: "1.0.0", args: [], bun: old, bunVersion: "1.4.5" },
        }),
      );
      await setup({ current: "1.0.0", previous: "1.0.0", bun: old });
      const state = () => readJson(path.join(root, "launcher-state.json"));
      await until(() =>
        mode === "good"
          ? state()?.lastReadyVersion === "2.0.0"
          : !!state()?.rollback && state()?.bootFailure === null,
      );
      const boots = mode === "good" ? ["old", "next"] : ["old", "next", "next", "old"];
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(
        boots.flatMap((name) => [`${name} toolchain`, `${name} serve`]),
      );
      expect(readJson(path.join(root, "service.json"))).toMatchObject(
        mode === "good" ? { bun: next, bunVersion: "1.5.0" } : { bun: old, bunVersion: "1.4.5" },
      );
    },
    30_000,
  );

  test("an already-running legacy launcher reaches the selected Bun before importing the bundle", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-legacy-"));
    const dir = await release("2.0.0", "good");
    const root = path.join(dataDir, "backend");
    const pkg = path.join(dir, "node_modules/orkestrator");
    const entry = path.join(pkg, "bin/orkestrator.js");
    await copyFile(path.join(import.meta.dir, "../bin/orkestrator.js"), entry);
    await writeFile(path.join(pkg, "package.json"), JSON.stringify({ version: "2.0.0" }));
    await symlink(dir, path.join(root, "current"));
    const bun = path.join(root, "bun-test");
    await writeFile(bun, '#!/bin/sh\necho "$$ $2"\n', { mode: 0o700 });
    await writeFile(path.join(root, "service.json"), JSON.stringify({ bun, bunVersion: "9.0.0" }));
    for (const args of [
      ["serve", "--standalone-updater", root],
      ["toolchain", "install", "--data-dir", dataDir],
    ]) {
      const child = Bun.spawn([process.execPath, entry, ...args], {
        env: childEnvironment(),
        stdout: "pipe",
      });
      expect(await child.exited).toBe(0);
      expect((await new Response(child.stdout).text()).trim()).toBe(`${child.pid} ${args[0]}`);
    }

    // A legacy supervisor only restores the link. The previous entry must
    // recover its runtime before importing anything, too.
    await symlink(dir, path.join(root, "previous"));
    const rollbackTarget = { version: "2.0.0", args: [], bun, bunVersion: "9.0.0" };
    await writeFile(
      path.join(root, "service.json"),
      JSON.stringify({ bun: process.execPath, bunVersion: Bun.version, rollbackTarget }),
    );
    const restored = Bun.spawn([process.execPath, entry, "serve", "--standalone-updater", root], {
      env: childEnvironment(),
      stdout: "pipe",
    });
    expect(await restored.exited).toBe(0);
    expect((await new Response(restored.stdout).text()).trim()).toBe(`${restored.pid} serve`);
    expect(readJson(path.join(root, "service.json"))).toMatchObject({ bun, bunVersion: "9.0.0" });
  });

  /** Runtimes that log `<name> <command>` and run the test's Bun. */
  async function runtimes(root: string, ...names: string[]) {
    const log = path.join(root, "invocations");
    const files: Record<string, string> = {};
    for (const name of names) {
      files[name] = path.join(root, name);
      await writeFile(
        files[name],
        `#!/bin/sh\necho "${name} $2" >> "${log}"\nexec "${process.execPath}" "$@"\n`,
        { mode: 0o700 },
      );
    }
    return { files, invocations: () => readFileSync(log, "utf8").trim().split("\n") };
  }

  test("a crash between publishing the runtime and switching current boots the old Bun", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-crash-window-"));
    const root = path.join(dataDir, "backend");
    await release("1.0.0", "good");
    await release("2.0.0", "good");
    const { files, invocations } = await runtimes(root, "old", "next");
    // activateRelease moved previous and published service.json, then stopped.
    await setup({
      current: "1.0.0",
      previous: "1.0.0",
      bun: files.next,
      args: ["--new-flag"],
      rollbackTarget: { version: "1.0.0", args: [], bun: files.old, bunVersion: "1.4.5" },
    });
    const state = () => readJson(path.join(root, "launcher-state.json"));
    await until(() => state()?.lastReadyVersion === "1.0.0");
    expect(invocations()).toEqual(["old toolchain", "old serve"]);
    expect(readJson(path.join(root, "service.json"))).toMatchObject({
      bun: files.old,
      bunVersion: "1.4.5",
      args: ["--new-flag"],
    });
  }, 30_000);

  test("an unwritable service.json still boots the restored release with its Bun", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-restore-write-"));
    const root = path.join(dataDir, "backend");
    await release("1.0.0", "refuse:--new-flag");
    const { files, invocations } = await runtimes(root, "old", "next");
    await setup({
      current: "1.0.0",
      previous: "1.0.0",
      bun: files.next,
      args: ["--new-flag"],
      rollbackTarget: { version: "1.0.0", args: [], bun: files.old, bunVersion: "1.4.5" },
      blockServiceWrite: true,
    });
    const state = () => readJson(path.join(root, "launcher-state.json"));
    await until(() => state()?.lastReadyVersion === "1.0.0");
    expect(invocations()).toEqual(["old toolchain", "old serve"]);
    expect(launcher?.exitCode).toBeNull();
    // The record is repaired by a later boot; this one ran regardless.
    expect(readJson(path.join(root, "service.json"))).toMatchObject({ bun: files.next });
  }, 30_000);

  test("rollback after a downgrade and re-upgrade keeps the Bun the restored release last ran", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-rollback-chain-"));
    const root = path.join(dataDir, "backend");
    await release("2.0.0", "good");
    await release("3.0.0", "crash");
    const { files, invocations } = await runtimes(root, "x", "y");
    // 2.0.0 first ran on x; a reinstall of 1.0.0 moved to y, and the self-update
    // back to 2.0.0 and on to 3.0.0 kept y. Each version change records the
    // outgoing release's runtime, so the record names y, not x.
    await setup({
      current: "3.0.0",
      previous: "2.0.0",
      lastReady: "2.0.0",
      bun: files.y,
      rollbackTarget: { version: "2.0.0", args: [], bun: files.y, bunVersion: "1.5.0" },
    });
    const state = () => readJson(path.join(root, "launcher-state.json"));
    await until(() => !!state()?.rollback && state()?.bootFailure === null);
    expect(invocations()).toEqual(
      ["y", "y", "y"].flatMap((name) => [`${name} toolchain`, `${name} serve`]),
    );
    expect(readJson(path.join(root, "service.json"))).toMatchObject({ bun: files.y });
  }, 30_000);

  test("the entry runs as installed when the service record or its Bun is unusable", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-entry-guard-"));
    const dir = await release("2.0.0", "good");
    const root = path.join(dataDir, "backend");
    const pkg = path.join(dir, "node_modules/orkestrator");
    const entry = path.join(pkg, "bin/orkestrator.js");
    await copyFile(path.join(import.meta.dir, "../bin/orkestrator.js"), entry);
    await writeFile(path.join(pkg, "package.json"), JSON.stringify({ version: "2.0.0" }));
    // A stand-in bundle: reaching it proves the entry did not throw first. It
    // names a worker setting it was given, with which the entry never looks at
    // the service record.
    await mkdir(path.join(pkg, "dist"));
    await writeFile(
      path.join(pkg, "dist/client.js"),
      `export const classifyInvocation = (argv) => ({ mode: "client", argv });
export const runClientProcess = async (argv) => { console.log("bundle " + argv[0] + (process.env.ORKESTRATOR_PORTABLE_WORKER ? " in worker mode" : "")); return 0; };
`,
    );
    await symlink(dir, path.join(root, "current"));
    const service = path.join(root, "service.json");
    for (const record of [
      null,
      "{not json",
      JSON.stringify({ bun: path.join(root, "deleted/bun"), bunVersion: "1.5.0" }),
      JSON.stringify({ bun: "relative/bun", bunVersion: "1.5.0" }),
      JSON.stringify({ bun: 42 }),
      "null",
    ]) {
      await rm(service, { force: true });
      if (record !== null) await writeFile(service, record);
      for (const args of [
        ["serve", "--standalone-updater", root],
        ["toolchain", "install", "--data-dir", dataDir],
      ]) {
        const child = Bun.spawn([process.execPath, entry, ...args], {
          env: childEnvironment(),
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(await child.exited).toBe(0);
        expect((await new Response(child.stdout).text()).trim()).toBe(`bundle ${args[0]}`);
      }
    }
  });

  test("forwards SIGTERM and exits with the backend", async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-"));
    await release("1.0.0", "good");
    await setup({ current: "1.0.0" });
    await until(() => readJson(path.join(dataDir, "backend-instance.json")) !== null);
    const exited = new Promise<number | null>((resolve) =>
      launcher!.once("exit", (code) => resolve(code)),
    );
    launcher!.kill("SIGTERM");
    expect(await exited).toBe(0);
  }, 30_000);
});

test("kills live unready children after a bounded grace period and restores the previous release", async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-unready-"));
  await release("1.0.0", "good");
  await release("2.0.0", "unready");
  await setup({ current: "2.0.0", previous: "1.0.0", lastReady: "1.0.0" });
  await until(() => readJson(path.join(dataDir, "backend-instance.json"))?.appVersion === "1.0.0");
  const pids = readFileSync(path.join(dataDir, "failed-pids"), "utf8")
    .trim()
    .split("\n")
    .map(Number);
  expect(pids).toHaveLength(2);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
}, 20_000);

test("a corrected reinstall gets fresh boot attempts despite persisted old failures", async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-reinstall-"));
  await release("1.0.0", "good");
  await release("2.0.0", "good");
  await writeFile(
    path.join(dataDir, "backend/launcher-state.json"),
    JSON.stringify({
      version: 1,
      installGeneration: "old-install",
      lastReadyVersion: "1.0.0",
      bootAttempts: { "2.0.0": 2 },
      bootFailure: {
        version: "2.0.0",
        exits: 2,
        at: new Date().toISOString(),
        installGeneration: "old-install",
      },
    }),
  );
  await setup({ current: "2.0.0", previous: "1.0.0", installGeneration: "new-install" });
  await until(
    () => readJson(path.join(dataDir, "backend/launcher-state.json"))?.lastReadyVersion === "2.0.0",
  );
  const state = readJson(path.join(dataDir, "backend/launcher-state.json"));
  expect(state?.installGeneration).toBe("new-install");
  expect(state?.rollback).toBeNull();
  expect(state?.bootFailure).toBeNull();
}, 30_000);

test("the ready-poll override only shortens the 500 ms poll and ignores anything else", async () => {
  // An empty data directory: the launcher reads its settings, finds no
  // release and exits, so no backend is started.
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-launcher-poll-"));
  const run = (value: string | undefined) => {
    const env = childEnvironment(
      value === undefined ? {} : { ORKESTRATOR_LAUNCHER_READY_POLL_MS: value },
    );
    const result = Bun.spawnSync([process.execPath, LAUNCHER, dataDir], {
      env,
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(1);
    return result.stderr.toString();
  };
  for (const valid of [undefined, "20", "1", "500"]) {
    expect(run(valid), String(valid)).not.toContain("ignoring ORKESTRATOR_LAUNCHER_READY_POLL_MS");
  }
  for (const invalid of ["", " ", "soon", "0", "-5", "1.5", "501", "60000", "Infinity"]) {
    expect(run(invalid), invalid).toContain(
      `ignoring ORKESTRATOR_LAUNCHER_READY_POLL_MS=${JSON.stringify(invalid)}: it must be a positive integer of at most 500; using 500 ms`,
    );
  }
});
