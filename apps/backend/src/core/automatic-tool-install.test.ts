import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import {
  planToolchainInstall,
  type InstallToolchainOptions,
  type InstallToolchainResult,
} from "@orkestrator/toolchain/install";
import { AutomaticToolInstaller } from "./automatic-tool-install.js";
import { resolveAgentBinary, resolveManagedBinary } from "./commands/agent-support.js";
import type { CommandContext } from "./commands/context.js";
import { HostMaintenanceService } from "./host-maintenance.js";
import { startToolchainRepair, type ToolchainRepairOptions } from "./host-maintenance-tasks.js";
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
  installer = new AutomaticToolInstaller({
    storage,
    maintenance: service,
    hasTool: (name) => resolveManagedBinary(context, name) !== undefined,
    install: repair,
    settleMs: SETTLE_MS,
    retryDelaysMs: RETRY_DELAYS_MS,
    now: () => NOW,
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

test.each(["while it is connected", "before it connects"])(
  "a provider taken over from the machine that controls this one %s is installed",
  async (when) => {
    const takeOver = () => {
      storage.inheritedGlobalSettings = () => ({ enabledAgentPlatforms: ["codex"] }) as never;
      storage.announceInheritedSettingsChanged();
    };
    if (when === "before it connects") takeOver();
    installer.start();
    if (when === "while it is connected") takeOver();
    await fire(SETTLE_MS);
    await installed(1);
    // Its own file still says `claude` only: the list it works with decides.
    expect((await storage.loadOwnConfig()).global.enabledAgentPlatforms).toEqual(["claude"]);
    expect(installs[0]?.tools).toEqual(["claude", "codex", "gh"]);
    expect(resolveManagedBinary(context, "codex")).toBeDefined();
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

test("stopping cancels the wait, and the download with its retry", async () => {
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
