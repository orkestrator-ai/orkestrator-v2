import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BackendId } from "@orkestrator/protocol/federation";
import { AutomaticToolInstaller } from "./automatic-tool-install.js";
import type { CommandContext } from "./commands/context.js";
import { OrkestratorBackend } from "./index.js";
import type { NodeServiceOptions } from "./nodes/index.js";

/**
 * Where a backend must not download tools by itself (`main.ts` adds the
 * agent-test flavour, `main-startup.test.ts`), and how the providers it does
 * that for reach it from a command node.
 */

let dataDir: string;
let backend: OrkestratorBackend;
let start: ReturnType<typeof spyOn<AutomaticToolInstaller, "start">>;

beforeEach(async () => {
  dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-automatic-tools-"));
  // Starts nothing: only whether it would is asked.
  start = spyOn(AutomaticToolInstaller.prototype, "start").mockImplementation(() => undefined);
  backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    emit: () => undefined,
  });
});

afterEach(async () => {
  start.mockRestore();
  await backend.shutdown();
  await fs.rm(dataDir, { recursive: true, force: true });
});

test.each([
  ["a user's backend", {}, 1],
  ["a production environment", { NODE_ENV: "production" }, 1],
  ["any other value of the switch", { ORKESTRATOR_AUTOMATIC_TOOL_INSTALL: "on" }, 1],
  ["the switch", { ORKESTRATOR_AUTOMATIC_TOOL_INSTALL: "off" }, 0],
  ["a test run", { NODE_ENV: "test" }, 0],
])("with %s the automatic install starts as it should", (_case, env, starts) => {
  backend.startAutomaticToolInstalls(env);
  expect(start).toHaveBeenCalledTimes(starts);
});

test("it is started once, and reads this process's environment by default", () => {
  // This process is a test run.
  backend.startAutomaticToolInstalls();
  expect(start).not.toHaveBeenCalled();
  backend.startAutomaticToolInstalls({});
  backend.startAutomaticToolInstalls({});
  expect(start).toHaveBeenCalledTimes(1);
});

test("a command node sends its enabled providers, and a leaf enables them in its own settings", async () => {
  const { storage } = (backend as unknown as { context: CommandContext }).context;
  await storage.patchGlobalConfig({ enabledAgentPlatforms: ["claude"] });
  const { options } = backend.nodes as unknown as { options: NodeServiceOptions };
  expect((await options.inheritableSettings!()).enabledAgentPlatforms).toEqual(["claude"]);

  const controllerId = "bk_command" as BackendId;
  await backend.nodes.attachController({ controllerId, displayName: "command", portalOrigins: [] });
  await backend.nodes.inheritedSettings.receive({
    controllerId,
    settings: { enabledAgentPlatforms: ["claude", "codex"] },
  });
  expect((await storage.loadOwnConfig()).global.enabledAgentPlatforms).toEqual(["claude", "codex"]);
});
