import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { pickHandedDownSettings } from "@orkestrator/protocol/controller-settings";
import type { RouteId } from "@orkestrator/protocol/federation";
import {
  planToolchainInstall,
  type InstallToolchainOptions,
  type InstallToolchainResult,
} from "@orkestrator/toolchain/install";
import { isOwnToolchainBinDir } from "@orkestrator/toolchain/layout";
import { AutomaticToolInstaller } from "./automatic-tool-install.js";
import { resolveAgentBinary, resolveManagedBinary } from "./commands/agent-support.js";
import type { CommandContext } from "./commands/context.js";
import { HostMaintenanceService } from "./host-maintenance.js";
import { startToolchainRepair, type ToolchainRepairOptions } from "./host-maintenance-tasks.js";
import { stopTestNodeNetworks, TestNodeNetwork } from "./nodes/node-network-test-support.js";
import { StorageService } from "./storage/service.js";

const SETTLE_MS = 3_000;
const RETRY_DELAYS_MS = [60_000, 300_000];
const NOW = Date.parse("2026-12-01T10:00:00.000Z");

let dataDir: string;
let storage: StorageService;
let service: HostMaintenanceService;
let context: CommandContext;
let installer: AutomaticToolInstaller;
/** The timers that are armed: one at most, unless something is wrong. */
let timers: { run: () => void; delayMs: number }[];
/** What the package installer was asked for. */
let installs: { options: InstallToolchainOptions; tools: string[] }[];
/** Runs before an install ends; replaced to hold it back or make it fail. */
let download: (options: InstallToolchainOptions) => Promise<void>;
let now: number;
/** The installer's own reads of the settings; replaced to make them fail. */
let readConfig: () => ReturnType<StorageService["loadConfig"]>;
const cleanups: (() => Promise<void>)[] = [];

const unused = async () => {
  throw new Error("only a desktop-hosted backend takes this path");
};

async function toolSet(tools: readonly string[]): Promise<string> {
  const binDir = path.join(dataDir, "toolchains", "bin", [...tools].sort().join("-"));
  await mkdir(binDir, { recursive: true });
  for (const tool of tools) await writeFile(path.join(binDir, tool), "");
  return binDir;
}

const install = mock(async (options: InstallToolchainOptions) => {
  // The real selection: what it was asked for is what it installs.
  const { tools } = await planToolchainInstall(options);
  installs.push({ options, tools: [...tools].sort() });
  await download(options);
  return { binDir: await toolSet(tools), versions: {} } as unknown as InstallToolchainResult;
});

const repair = (options?: ToolchainRepairOptions) =>
  startToolchainRepair(context, { plan: unused, ensure: unused, install }, options);

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-auto-tools-"));
  storage = new StorageService(dataDir);
  await storage.init();
  await storage.patchGlobalConfig({ enabledAgentPlatforms: ["claude"] });
  service = new HostMaintenanceService({
    dataDir,
    updater: "none",
    version: "2.21.1",
    emit: () => undefined,
  });
  service.init();
  context = {
    storage,
    hostMaintenance: service,
    resourceRoot: dataDir,
    appRoot: dataDir,
    toolchainBinDir: await toolSet(["claude", "gh"]),
  } as unknown as CommandContext;
  timers = [];
  installs = [];
  download = async () => undefined;
  now = NOW;
  readConfig = () => storage.loadConfig();
  context.pendingToolInstallRetry = () => installer.pendingRetry();
  installer = new AutomaticToolInstaller({
    storage: {
      loadConfig: () => readConfig(),
      addResourceChangeListener: (listener) => storage.addResourceChangeListener(listener),
    },
    maintenance: service,
    hasTool: (name) => resolveManagedBinary(context, name) !== undefined,
    usesOwnSet: () => isOwnToolchainBinDir(dataDir, context.toolchainBinDir),
    install: repair,
    settleMs: SETTLE_MS,
    retryDelaysMs: RETRY_DELAYS_MS,
    now: () => now,
    schedule: (run, delayMs) => {
      const timer = { run, delayMs };
      timers.push(timer);
      return () => {
        timers = timers.filter((entry) => entry !== timer);
      };
    },
  });
});

afterEach(async () => {
  installer.stop();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  service.close();
  await storage.close();
  await rm(dataDir, { recursive: true, force: true });
});

const enable = (...platforms: AgentPlatform[]) =>
  storage.patchGlobalConfig({ enabledAgentPlatforms: platforms });

async function until(what: string, predicate: () => boolean): Promise<void> {
  // A hang watchdog, not a speed bound.
  const deadline = Date.now() + 50_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await Bun.sleep(2);
  }
}

const task = () => service.snapshot().tasks["toolchain-repair"];

/** Long enough for a check that was asked for to have armed a timer. */
async function quiet(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    await storage.loadConfig();
    await Bun.sleep(1);
  }
}

/** Lets the one armed timer end. */
async function fire(delayMs: number): Promise<void> {
  await until(`a timer of ${delayMs} ms is armed`, () => timers.length > 0);
  expect(timers.map((timer) => timer.delayMs)).toEqual([delayMs]);
  timers.pop()!.run();
}

async function installed(count: number, state = "succeeded"): Promise<void> {
  await until(`install ${count} ended`, () => installs.length === count && task()?.state === state);
}

test("enabling a provider installs its tool, which is usable at once", async () => {
  installer.start();
  await quiet();
  expect(timers).toEqual([]);
  expect(() => resolveAgentBinary(context, "grok")).toThrow("Grok Build is not installed");

  await enable("claude", "grok");
  await fire(SETTLE_MS);
  await installed(1);
  expect(installs[0]?.tools).toEqual(["claude", "gh", "grok"]);
  // Adding a tool trusts what was verified before, as a start does.
  expect(installs[0]?.options.fullVerification).toBeUndefined();
  expect(resolveAgentBinary(context, "grok")).toContain(path.join("claude-gh-grok", "grok"));
  await quiet();
  expect(timers).toEqual([]);
});

test("a provider whose tool is there, or that has none, downloads nothing", async () => {
  context.toolchainBinDir = await toolSet(["claude", "gh", "grok"]);
  installer.start();
  await enable("claude", "grok", "cursor");
  await quiet();
  expect(timers).toEqual([]);

  // Disabling removes nothing, so enabling again finds it.
  await enable("claude");
  await enable("claude", "grok");
  await quiet();
  expect(timers).toEqual([]);
  expect(installs).toEqual([]);
});

test("a tool that is missing at start is installed without a change", async () => {
  await enable("claude", "pi");
  installer.start();
  await fire(SETTLE_MS);
  await installed(1);
  expect(installs[0]?.tools).toEqual(["claude", "gh", "pi"]);
});

/**
 * A command node with its own settings, and this machine as its leaf: the real
 * sender, link and receiver, joined to the stores as `core/index.ts` does.
 */
async function controlledBy(...platforms: AgentPlatform[]) {
  const commandDir = await mkdtemp(path.join(tmpdir(), "ork-auto-tools-command-"));
  const commandStorage = new StorageService(commandDir);
  cleanups.push(async () => {
    await stopTestNodeNetworks();
    await commandStorage.close();
    await rm(commandDir, { recursive: true, force: true });
  });
  await commandStorage.init();
  await commandStorage.patchGlobalConfig({ enabledAgentPlatforms: platforms });
  const network = new TestNodeNetwork();
  const command = await network.add("command", {
    forceRegistration: true,
    extra: {
      inheritableSettings: async () =>
        pickHandedDownSettings((await commandStorage.loadConfig()).global),
    },
  });
  const leaf = await network.add("leaf", {
    extra: {
      onInheritedSettingsChanged: () => storage.announceInheritedSettingsChanged(),
      enableAgentPlatforms: (added) => storage.enableAgentPlatforms(added),
    },
  });
  leaf.commands.set("get_projects", () => []);
  storage.inheritedGlobalSettings = () => leaf.service.inheritedSettings.current();
  commandStorage.addResourceChangeListener((change) => {
    if (change.resource === "config") command.service.syncSettingsToLeaves();
  });
  return {
    leaf,
    attach: () =>
      command.service.addNode({
        routes: [{ id: "primary" as RouteId, kind: "https", enabled: true, origin: leaf.origin }],
        token: leaf.token,
      }),
    reconnect: () => command.service.reconnectNode("bk_leaf"),
    /** Saves settings on the command node. */
    save: (patch: Parameters<StorageService["patchGlobalConfig"]>[0]) =>
      commandStorage.patchGlobalConfig(patch),
    /** Waits until the leaf follows a command node that has this scrollback. */
    received: (scrollback: number) =>
      until(
        "the settings arrived",
        () => leaf.service.inheritedSettings.current()?.terminalScrollback === scrollback,
      ),
  };
}

test("a machine that is added takes over the providers of its command node and installs them", async () => {
  const controller = await controlledBy("claude", "codex");
  installer.start();
  await quiet();
  expect(timers).toEqual([]);
  await controller.attach();
  await fire(SETTLE_MS);
  await installed(1);
  expect(installs[0]?.tools).toEqual(["claude", "codex", "gh"]);
  expect(resolveManagedBinary(context, "codex")).toBeDefined();
});

test.each(["while it is connected", "while it is offline"])(
  "a provider enabled on the command node of this machine %s is installed here",
  async (when) => {
    const controller = await controlledBy("claude");
    await controller.attach();
    await controller.save({ terminalScrollback: 6_000 });
    await controller.received(6_000);
    installer.start();
    await quiet();
    expect(timers).toEqual([]);

    const offline = when === "while it is offline";
    if (offline) {
      controller.leaf.online = false;
      controller.leaf.dropStreams();
      await controller.reconnect();
    }
    await controller.save({ enabledAgentPlatforms: ["claude", "codex"] });
    if (offline) {
      await quiet();
      expect((await storage.loadConfig()).global.enabledAgentPlatforms).toEqual(["claude"]);
      expect(timers).toEqual([]);
      controller.leaf.online = true;
      await controller.reconnect();
    }
    await fire(SETTLE_MS);
    await installed(1);
    expect(installs[0]?.tools).toEqual(["claude", "codex", "gh"]);
    expect(resolveManagedBinary(context, "codex")).toBeDefined();
    // It is this machine's own choice now, which the next start reads too.
    expect((await storage.loadOwnConfig()).global.enabledAgentPlatforms).toEqual([
      "claude",
      "codex",
    ]);

    // Disabled here, it stays so whatever else the command node changes.
    await enable("claude");
    await controller.save({ terminalScrollback: 7_000 });
    await controller.received(7_000);
    await quiet();
    expect((await storage.loadConfig()).global.enabledAgentPlatforms).toEqual(["claude"]);
    expect(timers).toEqual([]);
  },
);

test("several providers enabled in quick succession are one install", async () => {
  installer.start();
  await enable("claude", "grok");
  await until("the first change is noticed", () => timers.length === 1);
  const first = timers[0];
  await enable("claude", "grok", "pi");
  // The wait starts again for the new list.
  await until("the second change is noticed", () => timers.length === 1 && timers[0] !== first);
  // A change of anything else does not postpone it.
  const second = timers[0];
  await storage.patchGlobalConfig({ terminalScrollback: 4_321 });
  await quiet();
  expect(timers[0]).toBe(second);

  await fire(SETTLE_MS);
  await installed(1);
  expect(installs[0]?.tools).toEqual(["claude", "gh", "grok", "pi"]);
  await quiet();
  expect(timers).toEqual([]);
});

test("a provider enabled during a download is not missed, and saving does not wait", async () => {
  const gate = Promise.withResolvers<void>();
  download = () => gate.promise;
  installer.start();
  await enable("claude", "grok");
  await fire(SETTLE_MS);
  await until("the download runs", () => installs.length === 1);

  // This save answers while the download is held back.
  await enable("claude", "grok", "pi");
  expect(task()?.state).toBe("running");
  await fire(SETTLE_MS);
  await quiet();
  expect(installs).toHaveLength(1);

  download = async () => undefined;
  gate.resolve();
  await fire(SETTLE_MS);
  await installed(2);
  expect(installs[1]?.tools).toEqual(["claude", "gh", "grok", "pi"]);
  await quiet();
  expect(timers).toEqual([]);
});

test("a failing install is tried a limited number of times, then left to the button", async () => {
  const inUse = context.toolchainBinDir;
  download = async () => {
    throw new Error("github.com is unreachable");
  };
  installer.start();
  await enable("claude", "grok");
  await fire(SETTLE_MS);
  for (const [index, delayMs] of RETRY_DELAYS_MS.entries()) {
    await installed(index + 1, "failed");
    // Settings can say when it is tried again.
    expect(task()?.result).toEqual({ nextAttemptAt: new Date(NOW + delayMs).toISOString() });
    await fire(delayMs);
  }
  await installed(3, "failed");
  await quiet();
  expect(timers).toEqual([]);
  expect(task()).toMatchObject({ error: "github.com is unreachable", result: null });
  expect(context.toolchainBinDir).toBe(inUse);

  // Saving something else, or a person's failed try, does not start it again.
  await storage.patchGlobalConfig({ terminalScrollback: 4_321 });
  repair();
  await installed(4, "failed");
  await quiet();
  expect(timers).toEqual([]);

  // A changed list does.
  download = async () => undefined;
  await enable("claude", "pi");
  await fire(SETTLE_MS);
  await installed(5);
  expect(resolveManagedBinary(context, "pi")).toBeDefined();
});

test("a provider switched off and on during a failing download gets its attempts", async () => {
  const gate = Promise.withResolvers<void>();
  download = () => gate.promise;
  installer.start();
  await enable("claude", "grok");
  await fire(SETTLE_MS);
  await until("the download runs", () => installs.length === 1);
  await enable("claude");
  await quiet();
  await enable("claude", "grok");
  await fire(SETTLE_MS);
  await quiet();
  gate.reject(new Error("connection reset"));
  await installed(1, "failed");
  // The next install follows at once: no time is given that Settings would round up.
  expect(task()?.result).toBeNull();
  await fire(0);
  await installed(2, "failed");
  expect(task()?.result).toHaveProperty("nextAttemptAt");
  await until("the retry is armed", () => timers.length === 1);
  expect(timers[0]?.delayMs).toBe(RETRY_DELAYS_MS[0]!);
});

test("an install a person started is waited for, and nothing follows when it was enough", async () => {
  const gate = Promise.withResolvers<void>();
  download = () => gate.promise;
  installer.start();
  await enable("claude", "grok");
  await until("the change is noticed", () => timers.length === 1);
  repair();
  await until("the download runs", () => installs.length === 1);
  await fire(SETTLE_MS);
  await quiet();
  expect(installs).toHaveLength(1);
  gate.resolve();
  await installed(1);
  await quiet();
  expect(timers).toEqual([]);
  expect(installs).toHaveLength(1);
});

test("an installed set that is not taken into use is not installed again and again", async () => {
  installer.start();
  await enable("claude", "grok");
  // The set comes back without a tool that is in use, so the backend stays on its own.
  install.mockImplementationOnce(async (options) => {
    installs.push({ options, tools: [] });
    return { binDir: await toolSet(["grok"]), versions: {} } as unknown as InstallToolchainResult;
  });
  await fire(SETTLE_MS);
  await installed(1);
  expect(task()?.result).toMatchObject({ restartRequired: true });
  await quiet();
  expect(timers).toEqual([]);
});

test("a person's failed try leaves the time of the automatic one that is still due", async () => {
  download = async () => {
    throw new Error("github.com is unreachable");
  };
  installer.start();
  await enable("claude", "grok");
  await fire(SETTLE_MS);
  await installed(1, "failed");
  await until("the retry is armed", () => timers.length === 1);
  const due = { nextAttemptAt: new Date(NOW + RETRY_DELAYS_MS[0]!).toISOString() };
  expect(task()?.result).toEqual(due);

  now += 10_000;
  const own = task()?.id;
  repair();
  await installed(2, "failed");
  expect(task()?.id).not.toBe(own);
  expect(task()?.result).toEqual(due);
  await quiet();
  // The one that is left is that one, and it counts as the second attempt.
  await fire(RETRY_DELAYS_MS[0]!);
  await installed(3, "failed");
  expect(task()?.result).toEqual({
    nextAttemptAt: new Date(now + RETRY_DELAYS_MS[1]!).toISOString(),
  });
});

test("a directory somebody supplied is kept until a person installs", async () => {
  const supplied = path.join(dataDir, "supplied-bin");
  await mkdir(supplied);
  for (const tool of ["claude", "gh"]) await writeFile(path.join(supplied, tool), "");
  context.toolchainBinDir = supplied;
  installer.start();
  await enable("claude", "grok");
  await quiet();
  expect(timers).toEqual([]);
  expect(installs).toEqual([]);
  expect(resolveManagedBinary(context, "claude")).toBe(path.join(supplied, "claude"));

  // Install moves the backend to a set of its own, which is then looked after.
  repair();
  await installed(1);
  expect(resolveManagedBinary(context, "grok")).toContain(path.join("claude-gh-grok", "grok"));
  await enable("claude", "grok", "pi");
  await fire(SETTLE_MS);
  await installed(2);
  expect(resolveManagedBinary(context, "pi")).toBeDefined();
});

test("maintenance records that cannot be read fail neither the start nor the attempts for good", async () => {
  spyOn(service, "snapshot").mockImplementationOnce(() => {
    throw new Error("database is locked");
  });
  installer.start();
  await enable("claude", "grok");
  const startTask = spyOn(service, "startTask").mockImplementationOnce(() => {
    throw new Error("database is locked");
  });
  await fire(SETTLE_MS);
  await fire(RETRY_DELAYS_MS[0]!);
  await installed(1);
  expect(startTask).toHaveBeenCalledTimes(2);
  expect(resolveManagedBinary(context, "grok")).toBeDefined();
  await quiet();
  expect(timers).toEqual([]);
});

test("settings that cannot be read after the only change are read again", async () => {
  installer.start();
  await quiet();
  const read = readConfig;
  readConfig = async () => {
    readConfig = read;
    throw new Error("EIO");
  };
  await enable("claude", "grok");
  await fire(RETRY_DELAYS_MS[0]!);
  await fire(SETTLE_MS);
  await installed(1);
  expect(installs[0]?.tools).toEqual(["claude", "gh", "grok"]);
  await quiet();
  expect(timers).toEqual([]);
});

test("reading the settings again is limited, and a change that can be read replaces it", async () => {
  let reads = 0;
  readConfig = async () => {
    reads += 1;
    throw new Error("EIO");
  };
  installer.start();
  for (const delayMs of RETRY_DELAYS_MS) await fire(delayMs);
  await until("the last read was made", () => reads === RETRY_DELAYS_MS.length + 1);
  await quiet();
  expect(timers).toEqual([]);

  // The next change has its own reads.
  await storage.patchGlobalConfig({ terminalScrollback: 4_321 });
  await until("the settings are to be read again", () => timers.length === 1);
  expect(timers[0]?.delayMs).toBe(RETRY_DELAYS_MS[0]!);
  readConfig = () => storage.loadConfig();
  await enable("claude", "grok");
  await until("the wait replaced it", () => timers[0]?.delayMs === SETTLE_MS);
  await fire(SETTLE_MS);
  await installed(1);
});

test.each(["wait for more changes", "retry", "next read of the settings"])(
  "stopping disarms the %s",
  async (armed) => {
    if (armed === "retry") {
      download = async () => {
        throw new Error("github.com is unreachable");
      };
    }
    installer.start();
    await quiet();
    if (armed === "next read of the settings") {
      readConfig = async () => {
        throw new Error("EIO");
      };
    }
    await enable("claude", "grok");
    if (armed === "retry") await fire(SETTLE_MS);
    await until("the timer is armed", () => timers.length === 1);
    expect(timers[0]?.delayMs).toBe(
      armed === "wait for more changes" ? SETTLE_MS : RETRY_DELAYS_MS[0]!,
    );
    installer.stop();
    expect(timers).toEqual([]);
    expect(installer.pendingRetry()).toBeUndefined();
  },
);

test("stopping cancels the download with its retry, and later changes arm nothing", async () => {
  download = ({ signal }) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  installer.start();
  await enable("claude", "grok");
  await fire(SETTLE_MS);
  await until("the download runs", () => installs.length === 1);
  installer.stop();
  await installed(1, "failed");
  expect(task()).toMatchObject({
    error: "Orkestrator stopped before this finished",
    result: null,
  });
  await enable("claude", "pi");
  await quiet();
  expect(timers).toEqual([]);
});
