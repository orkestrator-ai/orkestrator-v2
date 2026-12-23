import * as processStart from "../src/client/process-start.js";
import { readLinuxProcessIdentity } from "../src/client/process-start.js";
import { afterEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { createServer } from "node:net";
import { GatewayContext } from "../../../apps/backend/src/gateway-context.js";
import { GatewayLifecycle } from "../../../apps/backend/src/gateway-lifecycle.js";
import os from "node:os";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultDataDir } from "../../../apps/backend/src/data-dir.js";
import {
  DEFAULT_CONTROL_MCP_PORT,
  DEFAULT_GATEWAY_PORT,
} from "../../../apps/backend/src/fixed-ports.js";
import * as connection from "../src/client/service-connection.js";
import { freeServicePort, managerJobState } from "../src/client/commands/service.js";
import { serviceManagerCommands } from "../src/client/service-units.js";
import { createBackendOwnershipLock } from "@orkestrator/protocol/node/process-owner-lock";
import { parseOptions } from "../../../apps/backend/src/options.js";
import { runClient } from "../src/client/main.js";
import { captureIo, createSandbox, type ClientSandbox } from "./support/client-harness.js";

import * as standalone from "@orkestrator/protocol/node/standalone-service";

const realAwaitServiceConnection = connection.awaitServiceConnection;

const TOKEN = "install-fixture-token-0123456789";
const ADDRESS = "http://100.64.0.10:4317";
const boxes: ClientSandbox[] = [];
const restores: Array<() => void> = [];
afterEach(async () => {
  for (const restore of restores.splice(0).reverse()) restore();
  for (const box of boxes.splice(0)) await box.cleanup();
});

async function fixture(
  options: {
    publish?: boolean;
    owner?: "desktop" | "service";
    tty?: boolean;
    credentialFailure?: boolean;
    defaultDir?: boolean;
    endpoints?: Array<{ role: string; url: string }>;
    url?: string;
  } = {},
) {
  const box = await createSandbox();
  boxes.push(box);
  const dataDir = options.defaultDir
    ? defaultDataDir(process.platform, box.env, box.root)
    : path.join(box.root, "data");
  const bin = path.join(dataDir, "backend/releases/9.9.9/node_modules/orkestrator/bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "orkestrator.js"), "// fixture");
  await writeFile(path.join(bin, "orkestrator-launcher.js"), "// fixture");
  await writeFile(path.join(bin, "../package.json"), JSON.stringify({ version: "9.9.9" }));
  const authFile = path.join(dataDir, "gateway-auth.json");
  await writeFile(authFile, JSON.stringify({ token: TOKEN }), { mode: 0o600 });
  if (options.credentialFailure) await chmod(authFile, 0o644);
  const home = spyOn(os, "homedir").mockReturnValue(box.root);
  restores.push(() => home.mockRestore());
  const processIdentity =
    process.platform === "linux" ? await readLinuxProcessIdentity(process.pid) : undefined;
  const manager = spyOn(childProcess, "spawnSync").mockImplementation((() => {
    if (options.publish !== false)
      writeFileSync(
        path.join(dataDir, "backend-instance.json"),
        JSON.stringify({
          version: 1,
          type: "orkestrator-backend-instance",
          owner: options.owner,
          installationId: "install-1",
          generation: "fresh",
          pid: process.pid,
          startedAt: new Date().toISOString(),
          processIdentity,
          url: options.url ?? ADDRESS,
          endpoints: options.endpoints ?? [],
          authFile,
          dataDir,
          appVersion: "9.9.9",
          publicApiSchemaVersion: 1,
        }),
        { mode: 0o600 },
      );
    return { status: 0, stdout: "", stderr: "", pid: 1, output: [null, "", ""], signal: null };
  }) as unknown as typeof childProcess.spawnSync);
  restores.push(() => manager.mockRestore());
  const io = captureIo(box.env, box.root);
  io.stdoutIsTty = options.tty ?? false;
  async function run(extra: string[] = [], signal?: AbortSignal) {
    const code = await runClient(
      [
        "service",
        "install",
        "--data-dir",
        dataDir,
        "--yes",
        ...(extra.includes("--timeout") ? [] : ["--timeout", "1ms"]),
        ...extra,
      ],
      { io, version: "9.9.9", signal },
    );
    return { code, out: io.out.join(""), err: io.err.join("") };
  }
  return { box, dataDir, authFile, io, manager, run };
}

test.each([false, true])(
  "started install exposes the tailnet address; stdout TTY=%s",
  async (tty) => {
    const f = await fixture({ tty });
    const result = await f.run();
    expect(result.code).toBe(0);
    expect(f.manager).toHaveBeenCalled();
    expect(result.out).toContain(ADDRESS);
    expect(result.out).toContain(f.authFile);
    expect(result.out.includes(TOKEN)).toBe(tty);
    expect(result.err).not.toContain(TOKEN);
  },
);

test("JSON includes readiness and paths and excludes the token even on a terminal", async () => {
  const f = await fixture({ tty: true });
  const result = await f.run(["--output", "json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out).result).toMatchObject({
    ready: true,
    started: true,
    browserUrl: ADDRESS,
    authFile: f.authFile,
  });
  expect(result.out + result.err).not.toContain(TOKEN);
});

test.each(["human", "json"])(
  "a ready backend with credential errors stays ready in %s output",
  async (output) => {
    const f = await fixture({ tty: true, credentialFailure: true });
    const result = await f.run(["--output", output]);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain(TOKEN);
    expect(result.out).not.toContain("not reported ready");
    if (output === "json")
      expect(JSON.parse(result.out).result).toMatchObject({
        ready: true,
        browserUrl: ADDRESS,
        authFile: f.authFile,
        credentialError: expect.stringContaining("chmod 600"),
      });
    else {
      expect(result.out).toContain("Credential file error:");
      expect(result.out).toContain("chmod 600");
    }
  },
);

test.each(["human", "json"])("deadline expiry reports not ready in %s output", async (output) => {
  const f = await fixture({ publish: false });
  const result = await f.run(["--output", output]);
  expect(result.code).toBe(0);
  if (output === "json")
    expect(JSON.parse(result.out).result).toMatchObject({
      ready: false,
      browserUrl: null,
      authFile: null,
    });
  else expect(result.out).toContain("not reported ready yet");
});

test("a database upgrade explains why the service is not ready", async () => {
  const f = await fixture({ publish: false });
  const layout = standalone.standaloneLayout(f.dataDir);
  mkdirSync(layout.root, { recursive: true });
  standalone.recordDatabaseUpgrade(layout, { completed: 1, total: 3 });
  const result = await f.run(["--output", "human"]);
  expect(result.code).toBe(0);
  expect(result.out).toContain("upgrading its database (1 of 3 steps complete)");
  const io = captureIo(f.box.env, f.box.root);
  expect(
    await runClient(["service", "status", "--data-dir", f.dataDir], { io, version: "9.9.9" }),
  ).toBe(0);
  expect(io.out.join("")).toContain("running, 1 of 3 steps complete");
});

test("status explains a failed upgrade that no rollback follows, until the release is ready", async () => {
  const f = await fixture({ publish: false });
  await f.run();
  const layout = standalone.standaloneLayout(f.dataDir);
  const at = "2026-12-22T10:00:00.000Z";
  const { installGeneration } = standalone.readServiceConfig(layout)!;
  const failed = { version: "9.9.9", exits: 3, at, installGeneration, reason: "database-upgrade" };
  const status = async (bootFailure: unknown) => {
    writeFileSync(
      layout.stateFile,
      JSON.stringify({ version: 1, installGeneration, lastReadyVersion: null, bootFailure }),
    );
    const [human, json] = await Promise.all(
      ["human", "json"].map(async (output) => {
        const io = captureIo(f.box.env, f.box.root);
        const args = ["service", "status", "--data-dir", f.dataDir, "--output", output];
        expect(await runClient(args, { io, version: "9.9.9" })).toBe(0);
        return io.out.join("");
      }),
    );
    return { human: human!, result: JSON.parse(json!).result };
  };

  const upgrade = await status(failed);
  expect(upgrade.result).toMatchObject({ bootFailure: failed, rollback: null });
  expect(upgrade.human).toContain(`failed at ${at} (3 in a row)`);
  expect(upgrade.human).toContain("its database upgrade did not finish in time");
  expect(upgrade.human).toContain(path.join(layout.logs, "service.log"));

  const other = await status({ ...failed, reason: undefined });
  expect(other.human).toContain(`failed at ${at} (3 in a row)`);
  expect(other.human).not.toContain("database upgrade");

  // Ready since, or about another release or an earlier install.
  for (const stale of [
    null,
    { ...failed, version: "9.9.8" },
    { ...failed, installGeneration: "earlier" },
  ]) {
    const { human, result } = await status(stale);
    expect(result.bootFailure).toBeNull();
    expect(human).not.toContain("last start");
  }
});

function installedArgs(dataDir: string): string[] {
  return JSON.parse(readFileSync(path.join(dataDir, "backend", "service.json"), "utf8")).args;
}

test("a second backend's Tailscale Serve keeps one port across reinstalls", async () => {
  const f = await fixture();
  const first = await f.run(["--", "--tailscale-serve"]);
  expect(first.code).toBe(0);
  expect(first.out).toContain("keeps a free port chosen at install");
  const args = installedArgs(f.dataDir);
  expect(args.slice(0, 2)).toEqual(["--tailscale-serve", "--port"]);
  const port = Number(args[2]);
  expect(port).toBeGreaterThan(0);
  expect([DEFAULT_GATEWAY_PORT, DEFAULT_CONTROL_MCP_PORT]).not.toContain(port);

  expect((await f.run(["--", "--tailscale-serve"])).code).toBe(0);
  expect(installedArgs(f.dataDir)).toEqual(args);
});

test("a second backend's own --port is kept and needs no note", async () => {
  const f = await fixture();
  const result = await f.run(["--", "--tailscale-serve", "--port", "45000"]);
  expect(result.code).toBe(0);
  expect(installedArgs(f.dataDir)).toEqual(["--tailscale-serve", "--port", "45000"]);
  expect(result.out).not.toContain("not the default data directory");
});

test("a second backend without Serve is told its port moves, and stays unpinned", async () => {
  const f = await fixture();
  const result = await f.run(["--", "--host", "100.64.0.10"]);
  expect(result.code).toBe(0);
  expect(installedArgs(f.dataDir)).toEqual(["--host", "100.64.0.10"]);
  expect(result.out).toContain("changes on each start");
  expect(result.out).toContain("-- --port PORT");
});

test("the default data directory's Serve keeps the fixed port and no note", async () => {
  const f = await fixture({ defaultDir: true });
  const result = await f.run(["--", "--tailscale-serve"]);
  expect(result.code).toBe(0);
  expect(installedArgs(f.dataDir)).toEqual(["--tailscale-serve"]);
  expect(result.out).not.toContain("not the default data directory");
});

test.each(["human", "json"])("%s output names the local listeners", async (output) => {
  const local = "http://127.0.0.1:45001/";
  const f = await fixture({
    endpoints: [
      { role: "control", url: "http://127.0.0.1:45002/" },
      { role: "client", url: local },
    ],
  });
  const result = await f.run(["--output", output, "--timeout", "10s"]);
  expect(result.code).toBe(0);
  if (output === "json") expect(JSON.parse(result.out).result.clientUrls).toEqual([local]);
  else {
    expect(result.out).toContain(local);
    expect(result.out).not.toContain("45002");
  }
});

test("a loopback-only service is not reported as having no browser listener", async () => {
  // `-- --host 127.0.0.1`: the gateway is the primary URL and the client endpoint.
  const local = "http://127.0.0.1:45003/";
  const f = await fixture({ url: local, endpoints: [{ role: "client", url: local }] });
  const result = await f.run(["--timeout", "10s"]);
  expect(result.code).toBe(0);
  expect(result.out).toMatch(
    /address\s+\(no remote browser listener; see local listeners and the log\)/,
  );
  expect(result.out).toMatch(/local listeners\s+http:\/\/127\.0\.0\.1:45003\//);
  expect(result.out).not.toContain("no browser listener");
});

test("a degraded remote browser listener keeps the log hint alongside local listeners", async () => {
  const local = "http://127.0.0.1:45004/";
  const control = "http://127.0.0.1:45005/";
  const f = await fixture({
    url: control,
    endpoints: [
      { role: "control", url: control },
      { role: "client", url: local },
    ],
  });
  const result = await f.run(["--timeout", "10s"]);
  expect(result.code).toBe(0);
  expect(result.out).toMatch(
    /address\s+\(no remote browser listener; see local listeners and the log\)/,
  );
  expect(result.out).toMatch(/local listeners\s+http:\/\/127\.0\.0\.1:45004\//);
  expect(result.out).not.toContain("loopback only");
  expect(result.out).not.toContain("45005");
});

/** A launcher that has already given up by the time the install starts waiting. */
function launcherGaveUp(dataDir: string, state: () => Record<string, unknown>) {
  const manager = childProcess.spawnSync as unknown as ReturnType<typeof spyOn>;
  manager.mockImplementation((() => {
    const root = path.join(dataDir, "backend");
    const evidence = state();
    const { installGeneration } = JSON.parse(readFileSync(path.join(root, "service.json"), "utf8"));
    for (const key of ["bootFailure", "rollback"]) {
      if (evidence[key]) Object.assign(evidence[key], { installGeneration });
    }
    writeFileSync(path.join(root, "launcher-state.json"), JSON.stringify(evidence));
    writeFileSync(
      path.join(root, "logs/service.log"),
      [
        "Checking pinned Orkestrator tools…",
        "error: Unable to configure Tailscale Serve: Access denied: serve config denied",
        "To not require root, use 'sudo tailscale set --operator=$USER' once.",
        "[launcher] 2026-10-30T23:29:44.233Z 9.9.9 exited (code 1, signal none)",
        "[launcher] 2026-10-30T23:29:46.000Z starting 2.23.0",
      ].join("\n"),
    );
    return { status: 0, stdout: "", stderr: "", pid: 1, output: [null, "", ""], signal: null };
  }) as unknown as typeof childProcess.spawnSync);
}

test("a release that fails to start ends the wait with what the service logged", async () => {
  const f = await fixture({ publish: false });
  launcherGaveUp(f.dataDir, () => ({
    version: 1,
    bootAttempts: {},
    lastReadyVersion: "9.9.9",
    bootFailure: { version: "9.9.9", exits: 2, at: new Date().toISOString() },
  }));
  const result = await f.run(["--timeout", "1h"]);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("orkestrator@9.9.9 did not start");
  expect(result.err).toContain("keeps retrying");
  expect(result.err).toContain("Access denied: serve config denied");
  expect(result.err).toContain("sudo tailscale set --operator");
  expect(result.err).not.toContain("starting 2.23.0");
  expect(result.err).toContain("service.log");
  expect(result.out).not.toContain("The service is running");
});

test("a rollback names the release the service went back to", async () => {
  const f = await fixture({ publish: false });
  launcherGaveUp(f.dataDir, () => ({
    version: 1,
    bootAttempts: {},
    rollback: { failedVersion: "9.9.9", restoredVersion: "2.23.0", at: new Date().toISOString() },
  }));
  const result = await f.run(["--timeout", "1h", "--output", "json"]);
  expect(result.code).not.toBe(0);
  const error = JSON.parse(result.out).error;
  expect(error.code).toBe("operation-failed");
  expect(error.message).toContain("the service went back to 2.23.0");
  expect(error.message).toContain("Access denied");
});

test("a reinstall records the replaced release and the arguments it ran with", async () => {
  const f = await fixture();
  const first = await f.run(["--skip-start", "--", "--tailscale-bin", "/old"]);
  expect(first.code).toBe(0);
  const releases = path.join(f.dataDir, "backend/releases");
  await cp(path.join(releases, "9.9.9"), path.join(releases, "8.8.8"), { recursive: true });
  await symlink(path.join(releases, "8.8.8"), path.join(f.dataDir, "backend/current.next"));
  await rename(
    path.join(f.dataDir, "backend/current.next"),
    path.join(f.dataDir, "backend/current"),
  );
  const second = await f.run(["--skip-start", "--", "--loopback-client-port", "34125"]);
  expect(second.code).toBe(0);
  const config = JSON.parse(readFileSync(path.join(f.dataDir, "backend/service.json"), "utf8"));
  expect(config.args).toEqual(["--loopback-client-port", "34125"]);
  expect(config.rollbackTarget).toEqual({
    version: "8.8.8",
    bun: process.execPath,
    bunVersion: Bun.version,
    args: ["--tailscale-bin", "/old"],
  });
});

test("zero timeout skips observation and skip-start renders the load command", async () => {
  const f = await fixture();
  const result = await f.run(["--timeout", "0", "--output", "json"]);
  expect(result.code).toBe(0);
  expect(result.err).not.toContain("Waiting");
  expect(JSON.parse(result.out).result).toMatchObject({ ready: false, started: true });
  f.io.out.length = 0;
  const skipped = await f.run(["--skip-start"]);
  expect(skipped.code).toBe(0);
  expect(skipped.out).toContain("load it with:");
});

test.each(["25h", "-1", "nonsense"])(
  "rejects timeout %s before any installation",
  async (timeout) => {
    const f = await fixture();
    const result = await f.run(["--timeout", timeout]);
    expect(result.code).toBe(2);
    expect(f.manager).not.toHaveBeenCalled();
    expect(existsSync(path.join(f.dataDir, "backend/service.json"))).toBe(false);
  },
);

test.each(["SIGINT", "SIGTERM"])(
  "readiness interruption maps %s to its exit code",
  async (name) => {
    const controller = new AbortController();
    const f = await fixture({ publish: false });
    const stderr = f.io.stderr;
    f.io.stderr = (text) => {
      stderr(text);
      if (text.startsWith("Waiting")) controller.abort(name);
    };
    const result = await f.run(["--output", "json"], controller.signal);
    expect(result.code).toBe(name === "SIGINT" ? 130 : 143);
    expect(JSON.parse(result.out).error.code).toBe("observation-interrupted");
    expect(result.out).not.toContain("not reported ready");
  },
);

/**
 * The Linux identity this file's faked-Linux run publishes and reads back: a
 * boot id and a `/proc/<pid>/stat` start tick, in `linuxProcessIdentity`'s
 * format. Fixed, so the run never reads the host's `/proc` (macOS has none);
 * `client-descriptor-process.test.ts` covers the real reader.
 */
const FAKE_LINUX_PROCESS_IDENTITY = "6f0d2a51-3c1e-4b7a-9d42-0e8c5b1f7a36:4242";

// Linux on every host, with a fixed identity; launchd only where it is real.
const RELOAD_MANAGERS: Array<"linux" | "darwin"> =
  process.platform === "darwin" ? ["linux", "darwin"] : ["linux"];

test.each(RELOAD_MANAGERS)(
  "same-version old launcher failures during manager reload do not fail a corrected reinstall (%s)",
  async (manager) => {
    const f = await fixture({ publish: false });
    let processIdentity: string | undefined;
    const identityReads: number[] = [];
    if (manager === "linux") {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      Object.defineProperty(process, "platform", { value: "linux" });
      restores.push(() => Object.defineProperty(process, "platform", platform));
      processIdentity = FAKE_LINUX_PROCESS_IDENTITY;
      // The descriptor check reads the backend's identity through this export.
      const identity = spyOn(processStart, "readLinuxProcessIdentity").mockImplementation(
        async (pid) => {
          identityReads.push(pid);
          return pid === process.pid ? FAKE_LINUX_PROCESS_IDENTITY : null;
        },
      );
      restores.push(() => identity.mockRestore());
    }
    await symlink(
      path.join(f.dataDir, "backend/releases/9.9.9"),
      path.join(f.dataDir, "backend/current"),
    );
    const calls: string[][] = [];
    f.manager.mockImplementation(((file: string, args: string[]) => {
      calls.push([file, ...args]);
      // The old launcher keeps writing its own install generation during reload.
      writeFileSync(
        path.join(f.dataDir, "backend/launcher-state.json"),
        JSON.stringify({
          version: 1,
          lastReadyVersion: "9.9.9",
          bootAttempts: {},
          bootFailure: {
            version: "9.9.9",
            exits: 3,
            at: new Date().toISOString(),
            installGeneration: "old-install",
          },
        }),
      );
      return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
    }) as unknown as typeof childProcess.spawnSync);
    let polls = 0;
    // Exercise the real observation and failure reader without wall-clock sleeps.
    const wait = spyOn(connection, "awaitServiceConnection").mockImplementation(
      (dir, previous, options) =>
        realAwaitServiceConnection(dir, previous, {
          ...options,
          sleep: async () => {
            polls++;
            if (polls < 2) return;
            writeFileSync(
              path.join(f.dataDir, "backend-instance.json"),
              JSON.stringify({
                version: 1,
                type: "orkestrator-backend-instance",
                installationId: "install-1",
                generation: "replacement",
                pid: process.pid,
                startedAt: new Date().toISOString(),
                processIdentity,
                url: ADDRESS,
                endpoints: [],
                authFile: f.authFile,
                dataDir: f.dataDir,
                appVersion: "9.9.9",
                publicApiSchemaVersion: 1,
              }),
              { mode: 0o600 },
            );
          },
        }),
    );
    restores.push(() => wait.mockRestore());
    const result = await f.run([
      "--timeout",
      "1h",
      "--output",
      "json",
      "--",
      "--host",
      "100.64.0.10",
    ]);
    if (manager === "linux") {
      expect(calls.map((call) => call.slice(0, 3))).toEqual([
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable"],
        ["systemctl", "--user", "restart"],
      ]);
      // The replacement was confirmed against the fixed identity, not /proc.
      expect(identityReads.length).toBeGreaterThan(0);
      expect(new Set(identityReads)).toEqual(new Set([process.pid]));
    } else {
      expect(calls.map((call) => call.slice(0, 2))).toEqual([
        ["launchctl", "bootout"],
        ["launchctl", "bootstrap"],
      ]);
    }
    expect(polls).toBe(2);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).result.ready).toBe(true);
  },
);

test("install waits through exhausted boots until the launcher records rollback", async () => {
  const f = await fixture({ publish: false });
  await symlink(
    path.join(f.dataDir, "backend/releases/2.23.0"),
    path.join(f.dataDir, "backend/previous"),
  );
  launcherGaveUp(f.dataDir, () => ({
    version: 1,
    bootAttempts: { "9.9.9": 2 },
    lastReadyVersion: "2.23.0",
    bootFailure: { version: "9.9.9", exits: 2, at: new Date().toISOString() },
  }));
  let polls = 0;
  const wait = spyOn(connection, "awaitServiceConnection").mockImplementation(
    (dir, previous, options) =>
      realAwaitServiceConnection(dir, previous, {
        ...options,
        sleep: async () => {
          polls++;
          if (polls < 2) return;
          const stateFile = path.join(f.dataDir, "backend/launcher-state.json");
          const state = JSON.parse(readFileSync(stateFile, "utf8"));
          state.rollback = {
            failedVersion: "9.9.9",
            restoredVersion: "2.23.0",
            at: new Date().toISOString(),
            installGeneration: state.bootFailure.installGeneration,
          };
          writeFileSync(stateFile, JSON.stringify(state));
        },
      }),
  );
  restores.push(() => wait.mockRestore());
  const result = await f.run(["--timeout", "1h", "--output", "json"]);
  expect(polls).toBe(2);
  expect(result.code).not.toBe(0);
  expect(JSON.parse(result.out).error).toMatchObject({
    code: "operation-failed",
    message: expect.stringContaining("went back to 2.23.0"),
  });
});

test.each(["0", "34121", "34122", "-1", "65536", "garbage", "045000"])(
  "reinstall replaces an unsuitable saved Serve port %s",
  async (saved) => {
    const f = await fixture();
    expect((await f.run(["--skip-start", "--", "--tailscale-serve"])).code).toBe(0);
    const file = path.join(f.dataDir, "backend/service.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    config.args = ["--tailscale-serve", "--port", saved];
    writeFileSync(file, JSON.stringify(config));
    expect((await f.run(["--skip-start", "--", "--tailscale-serve"])).code).toBe(0);
    const args = installedArgs(f.dataDir);
    const options = parseOptions(args, {});
    expect(options.port).toBeGreaterThan(0);
    expect([34121, 34122]).not.toContain(options.port);
    expect(options.strictGatewayPort).toBe(true);
  },
);

test("a pinned Serve service parses as strict and cannot silently fall back", async () => {
  const f = await fixture();
  expect((await f.run(["--skip-start", "--", "--tailscale-serve"])).code).toBe(0);
  const options = parseOptions(installedArgs(f.dataDir), {});
  expect(options.strictGatewayPort).toBe(true);
  const held = createServer();
  await new Promise<void>((resolve, reject) => {
    held.once("error", reject);
    held.listen(options.port!, "127.0.0.1", resolve);
  });
  const ctx = new GatewayContext(
    {
      dataDir: f.dataDir,
      rendererRoot: f.dataDir,
      backend: { invoke: async () => null },
      env: {},
      strictPort: options.strictGatewayPort,
    },
    {
      requestCredentialMatches: () => false,
      gatewayCredentialMatches: () => false,
      gatewayCredentialExpiresAt: () => null,
      isOriginAllowed: () => false,
    },
  );
  const lifecycle = new GatewayLifecycle(ctx, { handle: async () => {} });
  const savedArgs = installedArgs(f.dataDir);
  try {
    await expect(
      lifecycle.listenWithPortFallback("127.0.0.1", options.port!),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(ctx.servers.size).toBe(0);
    await new Promise<void>((resolve) => held.close(() => resolve()));
    // Once the conflicting process exits, the retry uses the saved pin.
    expect((await lifecycle.listenWithPortFallback("127.0.0.1", options.port!)).port).toBe(
      options.port!,
    );
    expect(installedArgs(f.dataDir)).toEqual(savedArgs);
  } finally {
    if (held.listening) await new Promise<void>((resolve) => held.close(() => resolve()));
    await lifecycle.stop();
  }
});

test("service allocation retries zero and reserved fixed ports", async () => {
  const ports = [0, 34121, 34122, 45000];
  const calls: number[] = [];
  expect(
    await freeServicePort(async () => {
      const port = ports.shift()!;
      calls.push(port);
      return port;
    }),
  ).toBe("45000");
  expect(calls).toEqual([0, 34121, 34122, 45000]);
  await expect(freeServicePort(async () => 34121)).rejects.toThrow("Unable to allocate");
});

test("interruption during installation prevents launcher and release activation", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const install = spyOn(standalone, "installRelease").mockImplementation(
    async (_layout, _version, options) => {
      expect(options.signal).toBe(controller.signal);
      controller.abort();
      return "/unused-release";
    },
  );
  const launcher = spyOn(standalone, "installLauncher");
  const activate = spyOn(standalone, "activateRelease");
  const config = spyOn(standalone, "writeServiceConfig");
  restores.push(() => {
    install.mockRestore();
    launcher.mockRestore();
    activate.mockRestore();
    config.mockRestore();
  });
  const result = await f.run([], controller.signal);
  expect(result.code).not.toBe(0);
  expect(launcher).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  expect(config).not.toHaveBeenCalled();
});

test("desktop service opt-in survives reinstall, status distinguishes ownership, uninstall reverts", async () => {
  const f = await fixture({ owner: "service" });
  expect((await f.run(["--desktop", "--dry-run"])).code).toBe(0);
  expect(standalone.desktopUsesService(f.dataDir)).toBe(false);
  expect((await f.run(["--desktop"])).code).toBe(0);
  expect(standalone.desktopUsesService(f.dataDir)).toBe(true);
  expect((await f.run()).code).toBe(0);
  expect(installedArgs(f.dataDir)).toEqual(["--control-host", "127.0.0.1", "--command-node"]);
  const io = captureIo(f.box.env, f.box.root);
  const service = (command: string) =>
    runClient(["service", command, "--data-dir", f.dataDir, "--output", "json"], {
      io,
      version: "9.9.9",
    });
  expect(await service("status")).toBe(0);
  expect(JSON.parse(io.out.join("")).result).toMatchObject({
    desktopMode: "service",
    activeOwner: "service",
  });
  expect(await service("uninstall")).toBe(0);
  expect(standalone.desktopUsesService(f.dataDir)).toBe(false);
  expect(existsSync(path.join(f.dataDir, "backend/service.json"))).toBe(true);
});

test("an unconfirmed service stop keeps the desktop opted in and retains releases", async () => {
  const f = await fixture({ owner: "service" });
  expect((await f.run(["--desktop"])).code).toBe(0);
  f.manager.mockImplementation((() => ({
    status: 1,
    stdout: "",
    stderr: "refused",
  })) as unknown as typeof childProcess.spawnSync);
  const io = captureIo(f.box.env, f.box.root);
  expect(
    await runClient(["service", "uninstall", "--data-dir", f.dataDir, "--purge"], {
      io,
      version: "9.9.9",
    }),
  ).not.toBe(0);
  expect(io.err.join("")).toContain("Could not confirm service shutdown");
  expect(standalone.desktopUsesService(f.dataDir)).toBe(true);
  expect(existsSync(standalone.standaloneLayout(f.dataDir).releases)).toBe(true);
});

test("a live desktop blocks service activation before enrollment", async () => {
  const f = await fixture({ owner: "desktop" });
  const descriptor = {
    type: "orkestrator-backend-instance",
    version: 1,
    owner: "desktop",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    processIdentity: (await readLinuxProcessIdentity(process.pid)) ?? undefined,
    installationId: "bk_test",
    generation: "existing",
    appVersion: "9.9.9",
    publicApiSchemaVersion: 1,
    dataDir: f.dataDir,
    authFile: f.authFile,
    url: ADDRESS,
  };
  await writeFile(path.join(f.dataDir, "backend-instance.json"), JSON.stringify(descriptor), {
    mode: 0o600,
  });
  const result = await f.run(["--desktop"]);
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("Quit the desktop");
  expect(standalone.desktopUsesService(f.dataDir)).toBe(false);
  expect(f.manager).not.toHaveBeenCalled();
});

async function unitFile(f: Awaited<ReturnType<typeof fixture>>): Promise<string> {
  const io = captureIo(f.box.env, f.box.root);
  const code = await runClient(
    ["service", "install", "--data-dir", f.dataDir, "--yes", "--dry-run", "--output", "json"],
    { io, version: "9.9.9" },
  );
  expect(code).toBe(0);
  return JSON.parse(io.out.join("")).result.unit.file as string;
}

function uninstall(f: Awaited<ReturnType<typeof fixture>>, ...extra: string[]) {
  const io = captureIo(f.box.env, f.box.root);
  return runClient(["service", "uninstall", "--data-dir", f.dataDir, ...extra], {
    io,
    version: "9.9.9",
  }).then((code) => ({ code, err: io.err.join("") }));
}

function reply(status: number | null, stdout = "", error?: Error) {
  return {
    status,
    stdout,
    stderr: "",
    pid: 1,
    output: [null, stdout, ""],
    signal: status === null ? "SIGTERM" : null,
    ...(error ? { error } : {}),
  };
}

/** A simulated manager answering each command line from `answer`. */
const managerReply = (answer: (args: string[]) => ReturnType<typeof reply>) =>
  ((_command: string, args: string[]) => answer(args)) as unknown as typeof childProcess.spawnSync;

test("manager status probes prove shutdown only when they name the job absent or inactive", () => {
  expect(managerJobState("systemd", { status: 3, stdout: "inactive\n", output: "" })).toBe(
    "stopped",
  );
  expect(managerJobState("systemd", { status: 3, stdout: "failed\n", output: "" })).toBe("stopped");
  expect(managerJobState("systemd", { status: 0, stdout: "active\n", output: "" })).toBe("running");
  expect(managerJobState("systemd", { status: 1, stdout: "", output: "bus error" })).toBe(
    "unknown",
  );
  expect(managerJobState("launchd", { status: 113, stdout: "", output: "" })).toBe("stopped");
  expect(
    managerJobState("launchd", {
      status: 1,
      stdout: "",
      output: 'Could not find service "x" in domain',
    }),
  ).toBe("stopped");
  expect(managerJobState("launchd", { status: 0, stdout: "", output: "" })).toBe("running");
  // A timed-out or unrunnable probe is never proof.
  expect(managerJobState("launchd", { status: null, stdout: "", output: "" })).toBe("unknown");
  expect(managerJobState("systemd", { status: null, stdout: "", output: "" })).toBe("unknown");
});

test("uninstall with the unit file gone still refuses while the manager reports the job running", async () => {
  const f = await fixture({ owner: "service" });
  expect((await f.run(["--desktop"])).code).toBe(0);
  await rm(await unitFile(f), { force: true });
  // Stopping by name fails, and the status probe answers that it is still active.
  f.manager.mockImplementation(
    managerReply((args) =>
      args.includes("is-active") || args.includes("print") ? reply(0, "active\n") : reply(1),
    ),
  );
  const result = await uninstall(f, "--purge");
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("Could not confirm service shutdown");
  expect(standalone.desktopUsesService(f.dataDir)).toBe(true);
  expect(existsSync(standalone.standaloneLayout(f.dataDir).releases)).toBe(true);
  // Stop and status calls ran by unit name although the file was gone.
  expect(f.manager).toHaveBeenCalled();
});

test("uninstall with ambiguous manager answers and no descriptor keeps enrollment and releases", async () => {
  const f = await fixture({ owner: "service" });
  expect((await f.run(["--desktop"])).code).toBe(0);
  await rm(path.join(f.dataDir, "backend-instance.json"), { force: true });
  f.manager.mockImplementation(
    managerReply(() => reply(null, "", new Error("spawnSync ETIMEDOUT"))),
  );
  const result = await uninstall(f, "--purge");
  expect(result.code).not.toBe(0);
  expect(result.err).toContain("Could not confirm service shutdown");
  expect(standalone.desktopUsesService(f.dataDir)).toBe(true);
  expect(existsSync(await unitFile(f))).toBe(true);
  expect(existsSync(standalone.standaloneLayout(f.dataDir).releases)).toBe(true);
});

test("uninstall with the unit file gone proceeds once the manager confirms the job is absent", async () => {
  const f = await fixture({ owner: "service" });
  expect((await f.run(["--desktop"])).code).toBe(0);
  await rm(await unitFile(f), { force: true });
  await rm(path.join(f.dataDir, "backend-instance.json"), { force: true });
  f.manager.mockImplementation(
    managerReply((args) =>
      args.includes("is-active")
        ? reply(3, "inactive\n")
        : args.includes("print")
          ? reply(113)
          : reply(1),
    ),
  );
  const result = await uninstall(f, "--purge");
  expect(result.code).toBe(0);
  expect(standalone.desktopUsesService(f.dataDir)).toBe(false);
  expect(existsSync(standalone.standaloneLayout(f.dataDir).root)).toBe(false);
});

test("a unit write failure on a new enrollment leaves the desktop unenrolled", async () => {
  const f = await fixture({ owner: "service" });
  // A directory where the unit file goes makes the write fail.
  await mkdir(await unitFile(f), { recursive: true });
  const result = await f.run(["--desktop"]);
  expect(result.code).not.toBe(0);
  expect(standalone.desktopUsesService(f.dataDir)).toBe(false);
  expect(f.manager).not.toHaveBeenCalled();
});

test("a start failure after a new enrollment stops the new unit and restores desktop management", async () => {
  const f = await fixture({ owner: "service" });
  const file = await unitFile(f);
  const wait = spyOn(connection, "awaitServiceConnection").mockRejectedValue(
    new Error("orkestrator@9.9.9 did not start"),
  );
  restores.push(() => wait.mockRestore());
  const result = await f.run(["--desktop"]);
  expect(result.code).not.toBe(0);
  expect(standalone.desktopUsesService(f.dataDir)).toBe(false);
  expect(existsSync(file)).toBe(false);
  const calls = f.manager.mock.calls.map((call) => [call[0], ...((call[1] as string[]) ?? [])]);
  expect(calls).toContainEqual(serviceManagerCommandsFor(file).unload[0]!);
});

test("a start failure on a reinstall keeps the existing unenrolled service's unit", async () => {
  const f = await fixture({ owner: "service" });
  expect((await f.run()).code).toBe(0);
  const file = await unitFile(f);
  const wait = spyOn(connection, "awaitServiceConnection").mockRejectedValue(
    new Error("orkestrator@9.9.9 did not start"),
  );
  restores.push(() => wait.mockRestore());
  expect((await f.run(["--desktop"])).code).not.toBe(0);
  expect(standalone.desktopUsesService(f.dataDir)).toBe(false);
  expect(existsSync(file)).toBe(true);
});

test.each(["descriptor", "lock"] as const)(
  "a desktop that starts during the download (%s) blocks enrollment",
  async (evidence) => {
    const f = await fixture({ owner: "service" });
    let release: (() => void) | null = null;
    const install = spyOn(standalone, "installRelease").mockImplementation(async () => {
      if (evidence === "lock") release = createBackendOwnershipLock(f.dataDir)();
      else
        await writeFile(
          path.join(f.dataDir, "backend-instance.json"),
          JSON.stringify({
            type: "orkestrator-backend-instance",
            version: 1,
            owner: "desktop",
            pid: process.pid,
            startedAt: new Date().toISOString(),
            processIdentity: (await readLinuxProcessIdentity(process.pid)) ?? undefined,
            installationId: "bk_test",
            generation: "existing",
            appVersion: "9.9.9",
            publicApiSchemaVersion: 1,
            dataDir: f.dataDir,
            authFile: f.authFile,
            url: ADDRESS,
          }),
          { mode: 0o600 },
        );
      return standalone.releaseDirectory(standalone.standaloneLayout(f.dataDir), "9.9.9");
    });
    const activate = spyOn(standalone, "activateRelease");
    restores.push(() => {
      install.mockRestore();
      activate.mockRestore();
    });
    try {
      const result = await f.run(["--desktop"]);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain(
        evidence === "lock" ? "Another backend is starting" : "Quit the desktop",
      );
      expect(standalone.desktopUsesService(f.dataDir)).toBe(false);
      expect(activate).not.toHaveBeenCalled();
      expect(f.manager).not.toHaveBeenCalled();
    } finally {
      (release as (() => void) | null)?.();
    }
  },
);

function serviceManagerCommandsFor(file: string) {
  return serviceManagerCommands({
    manager: process.platform === "darwin" ? "launchd" : "systemd",
    name: path.basename(file).replace(/\.plist$/, ""),
    file,
  });
}
