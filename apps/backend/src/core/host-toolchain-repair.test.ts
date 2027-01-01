import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { HostTask } from "@orkestrator/protocol/host-maintenance";
import type { InstallToolchainResult } from "@orkestrator/toolchain/install";
import type { CommandContext, CommandHandler } from "./commands/context.js";
import { registrarFrom } from "./commands/registry-contracts.js";
import { registerHostMaintenanceCommands } from "./commands/registry-host.js";
import { HostMaintenanceService } from "./host-maintenance.js";
import { TOOLCHAIN_REPAIR_DEPENDENCIES } from "./host-maintenance-tasks.js";

let dataDir: string;
let service: HostMaintenanceService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-toolchain-repair-"));
  service = new HostMaintenanceService({
    dataDir,
    updater: "none",
    version: "2.21.1",
    emit: () => undefined,
  });
  service.init();
});

afterEach(async () => {
  mock.restore();
  service.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function toolSet(id: string, tools: string[]): Promise<string> {
  const binDir = path.join(dataDir, "toolchains", "bin", id.repeat(64));
  await mkdir(binDir, { recursive: true });
  for (const tool of tools) await writeFile(path.join(binDir, tool), "");
  return binDir;
}

test("the repair command loads the models of the platform it added, and no other's", async () => {
  const before = await toolSet("a", ["claude"]);
  const after = await toolSet("b", ["claude", "grok"]);
  spyOn(TOOLCHAIN_REPAIR_DEPENDENCIES, "install").mockResolvedValue({
    binDir: after,
    versions: {},
  } as unknown as InstallToolchainResult);
  const requestSignInRefresh = mock((_platform: string) => undefined);
  // The check downloads what was requested; its own tests cover that.
  const check = mock(async () => undefined);
  const context = {
    hostMaintenance: service,
    storage: {
      getDataDir: () => dataDir,
      loadConfig: async () => ({ global: { enabledAgentPlatforms: ["claude", "grok"] } }),
    },
    runtime: { localServers: { catalogSeeds: { requestSignInRefresh, check } } },
    resourceRoot: dataDir,
    appRoot: dataDir,
    toolchainBinDir: before,
  } as unknown as CommandContext;

  const handlers = new Map<string, CommandHandler>();
  registerHostMaintenanceCommands(
    registrarFrom((name, handler) => {
      handlers.set(name, handler);
    }),
  );
  const started = (await handlers.get("start_host_toolchain_repair")!({}, context)) as HostTask;

  const deadline = Date.now() + 50_000;
  while (service.task(started.id)?.state === "running") {
    if (Date.now() > deadline) throw new Error("the repair did not finish");
    await Bun.sleep(5);
  }
  expect(service.task(started.id)).toMatchObject({ state: "succeeded" });
  expect(requestSignInRefresh.mock.calls).toEqual([["grok"]]);
  expect(check).toHaveBeenCalledTimes(1);
});
