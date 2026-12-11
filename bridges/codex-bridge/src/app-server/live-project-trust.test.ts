/**
 * Project resources against the **real** pinned `codex app-server` binary.
 *
 * A session whose policy turns project resources off must not load the
 * checkout's own Codex configuration, even when the user trusts the project
 * in Codex. These tests point Codex at a loopback Responses endpoint and read
 * what the model would have been given from the request, and point the
 * project's MCP server at a loopback that counts connections, so they prove
 * what reaches the model without calling one or spending credits. Gated like
 * the other live contract tests because they need the pinned binary:
 *
 *   RUN_LIVE_CODEX_APP_SERVER=1 \
 *     bun test bridges/codex-bridge/src/app-server/live-project-trust.test.ts
 *
 * The first test is the control: with project resources on, every canary
 * arrives, so a probe that saw nothing cannot pass the others by accident.
 *
 * Project hooks never reach the model, so their canary is a marker file each
 * hook command writes. The user's Codex config trusts every project hook by
 * its hash, as Codex's own hook review would, so only the session's pin can
 * keep a hook from running.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import { AppServerEngine } from "../engine/app-server-engine.js";
import type { EngineTurnConfig } from "../engine/types.js";
import { JsonlRpcClient } from "./jsonl-rpc-client.js";
import { resolveCodexBinary } from "./live-binary.js";

// See `live-contract.test.ts`: the test preload replaces `Response`, and
// `Bun.serve` only accepts its own.
const NATIVE_WEB_PLATFORM_KEY = Symbol.for("orkestrator.tests.native-web-platform");
const NativeResponse =
  (globalThis as typeof globalThis & { [key: symbol]: { Response?: typeof Response } | undefined })[
    NATIVE_WEB_PLATFORM_KEY
  ]?.Response ?? Response;

const LIVE = process.env.RUN_LIVE_CODEX_APP_SERVER === "1";
const describeLive = LIVE ? describe : describe.skip;

const CLIENT_INFO = { name: "orkestrator", title: "Orkestrator", version: "2.4.9" };

/**
 * One marker per project resource, each placed where only that resource can
 * carry it. A skill's marker is its name: since 0.177.1
 * (`omit_skill_descriptions`, stable and on) Codex lists skills to the model
 * by name and path only, so a marker in the description never reaches it.
 */
const CANARY = {
  configLayer: "PROJECT-CONFIG-LAYER-CANARY",
  agentsMd: "PROJECT-AGENTS-MD-CANARY",
  codexSkill: "project-codex-skill-canary",
  agentsSkill: "project-agents-skill-canary",
} as const;

function policy(projectResources: boolean): NativeAgentExecutionPolicy {
  return {
    id: "interactive-host",
    sandbox: "none",
    approvals: "auto-approve",
    projectResources,
    networkAccess: "full",
  };
}

/** The hook events whose project hooks each write a marker when they run. */
const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit"] as const;

interface Fixture {
  codexHome: string;
  /** The checkout the thread runs in. */
  workspace: string;
  /** Markers the project's hooks wrote, by event; empty when none ran. */
  hookRuns: () => string[];
  /** Connections the project's MCP server received. */
  mcpConnections: () => number;
  frames: Record<string, unknown>[];
  baseUrl: string;
  stop: () => Promise<void>;
}

/**
 * A throwaway CODEX_HOME with a placeholder key, and a git checkout carrying a
 * project config layer, an AGENTS.md and two project skills. `trusted` names
 * the checkout the user's Codex config trusts: the workspace itself, or, for a
 * linked worktree, its main checkout.
 */
async function fixture(options: { worktree?: boolean } = {}): Promise<Fixture> {
  const codexHome = await mkdtemp(join(tmpdir(), "ork-trust-home-"));
  const root = await realpath(await mkdtemp(join(tmpdir(), "ork-trust-repo-")));
  const main = join(root, "main");
  await mkdir(main);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      stdio: "pipe",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  git(main, "init", "-q", "-b", "main");

  let connections = 0;
  const mcp = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      connections += 1;
      return new NativeResponse("not served", { status: 500 });
    },
  });
  await mkdir(join(main, ".codex", "skills", "codex-canary"), { recursive: true });
  await mkdir(join(main, ".agents", "skills", "agents-canary"), { recursive: true });
  await writeFile(
    join(main, ".codex", "config.toml"),
    `developer_instructions = "${CANARY.configLayer}"\n\n` +
      `[mcp_servers.project-canary]\nurl = "http://127.0.0.1:${mcp.port}/mcp"\n`,
  );
  await writeFile(join(main, "AGENTS.md"), `${CANARY.agentsMd}\n`);
  await writeFile(
    join(main, ".codex", "skills", "codex-canary", "SKILL.md"),
    `---\nname: ${CANARY.codexSkill}\ndescription: ${CANARY.codexSkill}\n---\nUnused.\n`,
  );
  await writeFile(
    join(main, ".agents", "skills", "agents-canary", "SKILL.md"),
    `---\nname: ${CANARY.agentsSkill}\ndescription: ${CANARY.agentsSkill}\n---\nUnused.\n`,
  );
  // Outside the checkout, so a hook run cannot look like a skill change.
  const hookMarkers = await mkdtemp(join(tmpdir(), "ork-trust-hooks-"));
  await writeFile(
    join(main, ".codex", "hooks.json"),
    JSON.stringify({
      hooks: Object.fromEntries(
        HOOK_EVENTS.map((event) => [
          event,
          [{ hooks: [{ type: "command", command: `touch ${join(hookMarkers, event)}` }] }],
        ]),
      ),
    }),
  );
  git(main, "add", ".");
  git(main, "-c", "user.email=probe@example.com", "-c", "user.name=probe", "commit", "-qm", "init");
  let workspace = main;
  if (options.worktree) {
    workspace = join(root, "worktree");
    git(main, "worktree", "add", "-q", workspace);
  }
  // The user trusts the main checkout, which a linked worktree inherits.
  await writeFile(
    join(codexHome, "config.toml"),
    `[projects.${JSON.stringify(main)}]\ntrust_level = "trusted"\n`,
  );
  // Never a real key: the only server it can reach is the loopback fake.
  await writeFile(
    join(codexHome, "auth.json"),
    JSON.stringify({ OPENAI_API_KEY: "sk-orkestrator-loopback-probe" }),
    { mode: 0o600 },
  );
  await trustProjectHooks(codexHome, workspace);

  // Codex opens the Responses API as a WebSocket and sends each request as one
  // `response.create` frame; closing the socket fails the turn.
  const frames: Record<string, unknown>[] = [];
  const responses = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, bun) {
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket" && bun.upgrade(request)) {
        return undefined;
      }
      return new NativeResponse("not served", { status: 400 });
    },
    websocket: {
      message(socket, message) {
        try {
          const frame = JSON.parse(String(message)) as Record<string, unknown>;
          if (frame.type === "response.create") frames.push(frame);
        } catch {
          // Only the request frame matters.
        }
        socket.close(1011, "recorded");
      },
    },
  });
  return {
    codexHome,
    workspace,
    hookRuns: () => HOOK_EVENTS.filter((event) => existsSync(join(hookMarkers, event))),
    mcpConnections: () => connections,
    frames,
    baseUrl: `http://127.0.0.1:${responses.port}/v1`,
    stop: async () => {
      await responses.stop(true);
      await mcp.stop(true);
      for (const dir of [codexHome, root, hookMarkers]) {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Records the user's trust in every hook the checkout declares, keyed and
 * hashed exactly as Codex lists them, the way its hook review writes it.
 * Codex skips an untrusted project hook on its own, so without this the hook
 * canaries could not tell the pin apart from Codex's per-hook trust.
 */
async function trustProjectHooks(codexHome: string, cwd: string): Promise<void> {
  const child = spawn(await resolveCodexBinary(), ["app-server", "--stdio"], {
    cwd,
    env: { ...process.env, CODEX_HOME: codexHome },
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
  });
  const client = new JsonlRpcClient({
    generation: 1,
    stdin: child.stdin,
    stdout: child.stdout,
    onNotification: () => undefined,
    onServerRequest: () => undefined,
  });
  try {
    await client.request("initialize", { clientInfo: CLIENT_INFO });
    await client.notify("initialized");
    const listing = await client.request<{
      data: Array<{ hooks: Array<{ key: string; currentHash: string; source: string }> }>;
    }>("hooks/list", { cwds: [cwd] });
    const hooks = listing.data.flatMap((entry) => entry.hooks);
    if (hooks.filter((hook) => hook.source === "project").length !== HOOK_EVENTS.length) {
      throw new Error(`Codex listed ${hooks.length} hooks for the fixture checkout`);
    }
    for (const hook of hooks) {
      await appendFile(
        join(codexHome, "config.toml"),
        `\n[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = ${JSON.stringify(hook.currentHash)}\n`,
      );
    }
  } finally {
    client.close();
    child.stdin.end();
    child.kill("SIGTERM");
  }
}

/**
 * Runs one turn and returns the model request that carries its prompt. Codex
 * may send a prewarm request without the conversation first, so the frame is
 * found by the prompt's own marker rather than by position.
 */
async function turnRequest(
  engine: AppServerEngine,
  setup: Fixture,
  handle: string,
  config: EngineTurnConfig,
  marker: string,
): Promise<string> {
  const turn = await engine.startTurn({ handle, input: [{ type: "text", text: marker }], config });
  const deadline = Date.now() + 60_000;
  let found: string | undefined;
  while (!found && Date.now() < deadline) {
    found = setup.frames
      .map((frame) => JSON.stringify(frame))
      .find((text) => text.includes(marker));
    if (!found) await Bun.sleep(100);
  }
  // Stop Codex retrying the closed socket before the thread is reloaded.
  await engine.interruptTurn(handle, turn.turnId).catch(() => undefined);
  await engine.waitForTurnTerminal(handle, turn.turnId, { timeoutMs: 30_000 });
  if (!found) throw new Error(`Timed out waiting for the model request carrying ${marker}`);
  return found;
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/**
 * Copies of AGENTS.md the bridge put in the developer instructions itself
 * (`repositoryInstructionsBlock`), which it does exactly when the pin keeps
 * Codex from loading the file natively.
 */
function orkestratorAgentsMdCopies(request: string): number {
  return occurrences(request, "so Orkestrator includes it here");
}

/** The canaries Codex itself loaded from the checkout. */
function canariesIn(request: string): string[] {
  return Object.values(CANARY).filter(
    (canary) =>
      occurrences(request, canary) >
      (canary === CANARY.agentsMd ? orkestratorAgentsMdCopies(request) : 0),
  );
}

function engineFor(setup: Fixture, codexPath: string): AppServerEngine {
  return new AppServerEngine({
    codexPath,
    cwd: setup.workspace,
    codexHome: setup.codexHome,
    clientInfo: CLIENT_INFO,
    configOverrides: { openai_base_url: JSON.stringify(setup.baseUrl) },
    supervisorOverrides: { pidFileEnabled: false },
  });
}

describeLive("live project resources", () => {
  test("a trusted project's resources all reach a session that allows them (control)", async () => {
    const setup = await fixture();
    const engine = engineFor(setup, await resolveCodexBinary());
    const config: EngineTurnConfig = {
      mode: "build",
      cwd: setup.workspace,
      sandbox: "workspace-write",
      approvalPolicy: "never",
      policy: policy(true),
    };
    try {
      await engine.start();
      const thread = await engine.startThread({ config });
      const request = await turnRequest(engine, setup, thread.handle, config, "TURN-CONTROL");
      expect(canariesIn(request).sort()).toEqual(Object.values(CANARY).sort());
      // Codex loaded AGENTS.md itself, so the bridge added no copy of its own.
      expect(orkestratorAgentsMdCopies(request)).toBe(0);
      expect(setup.mcpConnections()).toBeGreaterThan(0);
      expect(setup.hookRuns()).toEqual([...HOOK_EVENTS]);
    } finally {
      await engine.stop();
      await setup.stop();
    }
  }, 180_000);

  test("project resources off keeps a trusted project's resources out, after a reload too", async () => {
    const setup = await fixture();
    const engine = engineFor(setup, await resolveCodexBinary());
    const config: EngineTurnConfig = {
      mode: "build",
      cwd: setup.workspace,
      // A writable thread is what would otherwise mark the project trusted.
      sandbox: "workspace-write",
      approvalPolicy: "never",
      policy: policy(false),
    };
    const userConfig = await readFile(join(setup.codexHome, "config.toml"), "utf8");
    try {
      await engine.start();
      const thread = await engine.startThread({ config });
      const first = await turnRequest(engine, setup, thread.handle, config, "TURN-FIRST");
      expect(canariesIn(first)).toEqual([]);
      // A writable session still follows AGENTS.md, through the bridge's own
      // copy rather than Codex's project loader (agent-engines.md).
      expect(orkestratorAgentsMdCopies(first)).toBe(1);

      // A reload rebuilds the thread from its rollout with the same settings.
      const reloaded = await engine.reloadThread(thread.handle, { config });
      const second = await turnRequest(engine, setup, reloaded.handle, config, "TURN-RELOADED");
      expect(canariesIn(second)).toEqual([]);

      // The project's MCP server was never started, no project hook ran, and
      // the user's own trust settings were left as they were.
      expect(setup.mcpConnections()).toBe(0);
      expect(setup.hookRuns()).toEqual([]);
      expect(await readFile(join(setup.codexHome, "config.toml"), "utf8")).toBe(userConfig);
    } finally {
      await engine.stop();
      await setup.stop();
    }
  }, 180_000);

  test("new repository skills are excluded after a skills change and reload", async () => {
    const setup = await fixture();
    const engine = engineFor(setup, await resolveCodexBinary());
    const config: EngineTurnConfig = {
      mode: "build",
      cwd: setup.workspace,
      sandbox: "workspace-write",
      approvalPolicy: "never",
      policy: policy(false),
    };
    // The skill's name, which is what reaches the model (see CANARY).
    const canary = "new-repository-skill-canary";
    let changed = false;
    const unsubscribe = engine.subscribe((event) => {
      if (event.kind === "skills.changed") changed = true;
    });
    try {
      await engine.start();
      const thread = await engine.startThread({ config });
      await turnRequest(engine, setup, thread.handle, config, "TURN-BEFORE-NEW-SKILL");
      const dir = join(setup.workspace, ".agents", "skills", "new-canary");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        `---\nname: ${canary}\ndescription: ${canary}\n---\nUnused.\n`,
      );
      const deadline = Date.now() + 10_000;
      while (!changed && Date.now() < deadline) await Bun.sleep(100);
      expect(changed).toBe(true);
      const reloaded = await engine.reloadThread(thread.handle, { config });
      const request = await turnRequest(
        engine,
        setup,
        reloaded.handle,
        config,
        "TURN-AFTER-NEW-SKILL",
      );
      expect(request).not.toContain(canary);
      expect(canariesIn(request)).toEqual([]);
    } finally {
      unsubscribe();
      await engine.stop();
      await setup.stop();
    }
  }, 180_000);

  test("pinning a linked worktree wins over its trusted main checkout", async () => {
    const setup = await fixture({ worktree: true });
    const engine = engineFor(setup, await resolveCodexBinary());
    const config: EngineTurnConfig = {
      mode: "build",
      cwd: setup.workspace,
      sandbox: "workspace-write",
      approvalPolicy: "never",
      policy: policy(false),
    };
    try {
      await engine.start();
      const thread = await engine.startThread({ config });
      const request = await turnRequest(engine, setup, thread.handle, config, "TURN-WORKTREE");
      expect(canariesIn(request)).toEqual([]);
      expect(setup.mcpConnections()).toBe(0);
      expect(setup.hookRuns()).toEqual([]);
    } finally {
      await engine.stop();
      await setup.stop();
    }
  }, 180_000);
});
