import { syncOpenCodeContainerLoginBeforeStart } from "../opencode2/container-server-lifecycle.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  memoryLifecycleContext,
  withDockerScript,
} from "../../../tests/container-lifecycle-fixtures.js";
import { registerDockerCommands } from "../commands/registry-docker.js";
import type { CommandHandler } from "../commands/context.js";
import type { RegistryDependencies } from "../commands/registry-types.js";
import { dockerOwnerNamespace } from "../containers/ownership.js";
import { resetImageManifestCache } from "../containers/image.js";
import { revokeProviderCredentials } from "../portable-input-status.js";
import { ContainerLoginFileWatcher } from "../containers/login-file-watcher.js";
import { FakeOpenCode2Server } from "../opencode2/fake-server.test-support.js";
import { openCode2ServerKey } from "../opencode2/host-server-state.js";
import { BackendRuntime } from "../backend-runtime.js";
import {
  activeAgentAccountInputRoots,
  codexContainerSnapshot,
  deliverCodexContainerLogin,
  applyActiveAgentAccountsForContainerTerminal,
  buildRestrictContainerClaudeCredentialCommand,
  markContainersForClaudeLoginRefresh,
  reconcileContainerAgentAccount,
  refreshStagedAgentAccountLogins,
  SYNC_CONTAINER_CLAUDE_ACCOUNT_COMMAND,
  SYNC_CONTAINER_CLAUDE_LOGIN_COMMAND,
  syncContainerAgentAccountsOnStart,
  syncContainerClaudeLogin,
  buildDropImportedLoginCommand,
  buildMergeContainerClaudeCredentialCommand,
  buildMergeContainerProviderAuthCommand,
  claudeLoginHandoff,
  DROP_IMPORTED_LOGIN_COMMAND,
  syncContainerLogin,
  startContainerWithAgentAccounts,
  type ContainerRunners,
} from "./containers.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** The access-only Claude login inside a merge payload. */
function claudeLogin(stdin: string | undefined): Record<string, any> {
  return (JSON.parse(stdin!) as { login: Record<string, any> }).login;
}
import type { CommandContext } from "../commands/context.js";
import { AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV } from "../agent-credential-files.js";
import type { Environment } from "../models.js";
import {
  defaultInputSourceRoots,
  INPUT_LIMITS,
  portableInputRevisionDirectory,
  replaceStagedInputFile,
  stagePortableInputs,
} from "../portable-inputs.js";
import { createEnvironment, StorageService } from "../storage/service.js";

const ENV_KEYS = [
  "HOME",
  "CODEX_HOME",
  "XDG_DATA_HOME",
  "ORKESTRATOR_AGENT_TEST_HOST_HOME",
  AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV,
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const CLAUDE_ID = "11111111-2222-4333-8444-555555555555";
const CODEX_ID = "66666666-7777-4888-9999-aaaaaaaaaaaa";

let root: string;
let storage: StorageService;
let environment: Environment;
let liveWork = false;
let context: CommandContext;
const runtimes: BackendRuntime[] = [];

/** A backend's in-process state; a second one models a restarted backend. */
/** What the backend's keeper would do on a host refresh; unset means no keeper. */
let hostClaudeLoginRefresher: (() => Promise<unknown>) | undefined;

function freshRuntime(): BackendRuntime {
  const runtime = new BackendRuntime({
    emit: () => undefined,
    accounts: { hostClaudeLoginRefresher: () => hostClaudeLoginRefresher?.() },
  });
  runtimes.push(runtime);
  return runtime;
}

async function write(file: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
}

function accountHome(platform: "claude" | "codex", id: string): string {
  return path.join(root, "data", "agent-accounts", platform, id);
}

async function addAccounts(active: { claude?: string; codex?: string }): Promise<void> {
  await write(
    path.join(accountHome("codex", CODEX_ID), "auth.json"),
    '{"OPENAI_API_KEY":"codex-2"}',
  );
  await write(
    path.join(accountHome("claude", CLAUDE_ID), ".credentials.json"),
    '{"claudeAiOauth":{"accessToken":"claude-2"}}',
  );
  await write(
    path.join(accountHome("claude", CLAUDE_ID), ".claude.json"),
    '{"oauthAccount":{"emailAddress":"second@example.com"}}',
  );
  await storage.agentAccounts.mutateAgentAccounts((store) => ({
    store: {
      ...store,
      accounts: [
        { id: CLAUDE_ID, platform: "claude", label: "Claude 2", createdAt: "2026-09-28T00:00:00Z" },
        { id: CODEX_ID, platform: "codex", label: "Codex 2", createdAt: "2026-09-28T00:00:00Z" },
      ],
      active,
    },
    result: undefined,
  }));
}

function fakeRunners(revision: string | null) {
  const markers = new Map<string, string>();
  const calls: Array<{ kind: "exec" | "pipe"; command: string; stdin?: string }> = [];
  const runners: ContainerRunners = {
    exec: async (_id, command) => {
      calls.push({ kind: "exec", command });
      const read = command.match(/^cat (\S+) /);
      if (read) return markers.get(read[1]!) ?? "";
      const written = command.match(/printf '%s' '([^']*)' > (\S+)$/);
      if (written) markers.set(written[2]!, written[1]!);
      const removed = command.match(/^rm -f (\/tmp\/\S+)$/);
      if (removed) markers.delete(removed[1]!);
      return "";
    },
    pipe: async (_id, command, stdin) => {
      calls.push({ kind: "pipe", command, stdin });
    },
    label: async () => revision,
  };
  return { runners, markers, calls };
}

/** A credential write, not the `.claude.json` identity update that follows a switch. */
/** A pipe that writes a login: not the identity update, nor the restrict or drop digests. */
function isCredentialPipe(call: { kind: string; command: string }): boolean {
  return (
    call.kind === "pipe" &&
    !call.command.includes('/.claude.json"') &&
    !call.command.includes("claude_host_tokens")
  );
}

async function stage(): Promise<string> {
  const staged = await stagePortableInputs(
    path.join(root, "data"),
    environment.id,
    new Set(["claude", "codex"]),
    {
      ...defaultInputSourceRoots("agent-test", AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV),
      ...(await activeAgentAccountInputRoots(context)),
    },
  );
  return staged.revision;
}

async function start(fake: ReturnType<typeof fakeRunners>): Promise<void> {
  await withDockerScript(
    `#!/bin/sh
if [ "$1" = "inspect" ]; then printf 'false\\n'; fi
exit 0
`,
    async () => {
      await startContainerWithAgentAccounts(context, environment, "container-1", fake.runners);
    },
  );
}

function staged(revision: string, relative: string): string {
  return path.join(
    portableInputRevisionDirectory(path.join(root, "data"), environment.id, revision),
    relative,
  );
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "ork-account-containers-")));
  process.env.CODEX_HOME = path.join(root, "host-codex");
  process.env.ORKESTRATOR_AGENT_TEST_HOST_HOME = path.join(root, "host-home");
  // The profile's isolated HOME, where its Grok snapshot lives.
  process.env.HOME = path.join(root, "profile-home");
  process.env.XDG_DATA_HOME = path.join(root, "host-data");
  process.env[AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV] = path.join(root, "host-claude");
  await write(path.join(root, "host-codex", "auth.json"), '{"OPENAI_API_KEY":"codex-host"}');
  await write(path.join(root, "host-codex", "config.toml"), 'model = "host"');
  await write(path.join(root, "host-claude", "CLAUDE.md"), "host memory");
  await write(
    path.join(root, "host-claude", ".credentials.json"),
    '{"claudeAiOauth":{"accessToken":"claude-host"}}',
  );
  await write(
    path.join(root, "host-home", ".claude.json"),
    '{"oauthAccount":{"emailAddress":"host@example.com"}}',
  );

  storage = new StorageService(path.join(root, "data"));
  await storage.init();
  environment = { ...createEnvironment("project-1"), containerId: "container-1" };
  liveWork = false;
  const overrides = {
    loadConfig: async () => ({ global: { enabledAgentPlatforms: ["claude", "codex"] } }),
    loadEnvironments: async () => [structuredClone(environment)],
    getEnvironment: async () => structuredClone(environment),
    updateEnvironment: async (_id: string, update: Partial<Environment>) => {
      environment = { ...environment, ...update };
      return structuredClone(environment);
    },
  };
  context = {
    storage: Object.assign(Object.create(storage), overrides),
    runtimeFlavor: "agent-test",
    credentialSources: new Set(["claude", "codex"]),
    nativeAgents: { hasObservedLiveWork: async () => liveWork },
    runtime: freshRuntime(),
  } as unknown as CommandContext;
});

afterEach(async () => {
  hostClaudeLoginRefresher = undefined;
  for (const runtime of runtimes.splice(0)) runtime.shutdown();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await fs.rm(root, { recursive: true, force: true });
});

describe("staging with an active account", () => {
  test("takes only the login from the account and still one mount per target", async () => {
    await addAccounts({ claude: CLAUDE_ID, codex: CODEX_ID });
    const result = await stagePortableInputs(
      path.join(root, "data"),
      environment.id,
      new Set(["claude", "codex"]),
      {
        ...defaultInputSourceRoots("agent-test", AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV),
        ...(await activeAgentAccountInputRoots(context)),
      },
    );
    const read = (relative: string) => fs.readFile(staged(result.revision, relative), "utf8");

    expect(await read("codex-home/auth.json")).toBe('{"OPENAI_API_KEY":"codex-2"}');
    expect(await read("codex-home/config.toml")).toBe('model = "host"');
    expect(await read("claude-config/.credentials.json")).toContain("claude-2");
    expect(await read("claude-config/CLAUDE.md")).toBe("host memory");
    expect(await read("files/claude.json/.claude.json")).toContain("second@example.com");
    const targets = result.mounts.map((mount) => mount.target);
    expect(new Set(targets).size).toBe(targets.length);
    expect(targets).toContain("/codex-home");
  });

  test("credential opt-out never copies an added Claude login into a revision", async () => {
    await addAccounts({ claude: CLAUDE_ID });
    const result = await stagePortableInputs(
      path.join(root, "data"),
      environment.id,
      new Set(["claude"]),
      {
        ...defaultInputSourceRoots("agent-test", AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV),
        ...(await activeAgentAccountInputRoots(context)),
        includeClaudeCredentials: false,
      },
    );
    await expect(
      fs.stat(staged(result.revision, "claude-config/.credentials.json")),
    ).rejects.toThrow();
    expect(await fs.readFile(staged(result.revision, "claude-config/CLAUDE.md"), "utf8")).toBe(
      "host memory",
    );
  });
});

describe("replaceStagedInputFile", () => {
  test("swaps a file in a staged directory and rewrites a file mount in place", async () => {
    const revision = await stage();
    const dataDir = path.join(root, "data");
    const mount = staged(revision, "files/claude.json/.claude.json");
    const inode = (await fs.stat(mount)).ino;

    expect(
      await replaceStagedInputFile(
        dataDir,
        environment.id,
        revision,
        "codex-home/auth.json",
        "new",
      ),
    ).toBe(true);
    expect(
      await replaceStagedInputFile(
        dataDir,
        environment.id,
        revision,
        "files/claude.json/.claude.json",
        "{}",
        {
          inPlace: true,
        },
      ),
    ).toBe(true);

    expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).toBe("new");
    expect(await fs.readFile(mount, "utf8")).toBe("{}");
    expect((await fs.stat(mount)).ino).toBe(inode);
    expect(
      await replaceStagedInputFile(dataDir, environment.id, revision, "pi-config/auth.json", "x"),
    ).toBe(false);
    await expect(
      replaceStagedInputFile(dataDir, environment.id, revision, "codex-home/../../x", "x"),
    ).rejects.toThrow("not valid");
  });
});

describe("refreshStagedAgentAccountLogins", () => {
  test("migrates default-account staged Claude credentials and re-reads Codex every start", async () => {
    const revision = await stage();
    await write(
      staged(revision, "claude-config/.credentials.json"),
      '{"claudeAiOauth":{"accessToken":"old","refreshToken":"OLD-REFRESH"}}',
    );
    await write(staged(revision, "codex-home/auth.json"), "snapshot");
    await refreshStagedAgentAccountLogins(
      context,
      environment,
      "container-1",
      fakeRunners(revision).runners,
    );
    expect(await fs.readFile(staged(revision, "claude-config/.credentials.json"), "utf8")).toBe(
      '{"claudeAiOauth":{"accessToken":"claude-host"}}',
    );
    expect(
      await fs.readFile(staged(revision, "claude-config/.credentials.json"), "utf8"),
    ).not.toContain("refreshToken");
    // The snapshot a container was created with cannot refresh, so only the
    // host's current login keeps it signed in.
    expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).toBe(
      '{"OPENAI_API_KEY":"codex-host"}',
    );
  });

  test("restages Codex and Grok logins access-only, and drops an expired one", async () => {
    const accessToken = `h.${Buffer.from(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString("base64url")}.s`;
    await write(
      path.join(root, "host-codex", "auth.json"),
      JSON.stringify({
        tokens: { access_token: accessToken, refresh_token: "SENTINEL-CODEX-REFRESH" },
      }),
    );
    const grokAuth = path.join(root, "profile-home", ".grok", "auth.json");
    await write(path.join(root, "profile-home", ".grok", "config.toml"), "model = 'x'");
    await write(grokAuth, "{}");
    const enableGrok = () => {
      const original = context.storage.loadConfig.bind(context.storage);
      context.storage.loadConfig = async () =>
        ({
          ...(await original()),
          global: { enabledAgentPlatforms: ["claude", "codex", "grok"] },
        }) as never;
      (context.credentialSources as Set<string>).add("grok");
    };
    enableGrok();
    const revision = (
      await stagePortableInputs(
        path.join(root, "data"),
        environment.id,
        new Set(["codex", "grok"]),
        defaultInputSourceRoots("agent-test", AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV),
      )
    ).revision;
    await write(staged(revision, "grok-home/auth.json"), "stale");
    await write(
      grokAuth,
      JSON.stringify({
        live: {
          key: "grok-access",
          refresh_token: "SENTINEL-GROK-REFRESH",
          expires_at: new Date(Date.now() + 6 * 3600_000).toISOString(),
        },
      }),
    );
    const { runners } = fakeRunners(revision);
    await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
    const codex = JSON.parse(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8"));
    expect(codex.tokens.refresh_token).toBe("");
    const grok = await fs.readFile(staged(revision, "grok-home/auth.json"), "utf8");
    expect(JSON.parse(grok).live).toMatchObject({ key: "grok-access", refresh_token: "" });
    expect(grok).not.toContain("SENTINEL");

    await write(
      grokAuth,
      JSON.stringify({ old: { key: "k", refresh_token: "r", expires_at: "2026-01-01T00:00:00Z" } }),
    );
    await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
    await expect(fs.stat(staged(revision, "grok-home/auth.json"))).rejects.toThrow();
  });

  test("restages OpenCode and Pi logins access-only, keeping API keys", async () => {
    const opencodeAuth = path.join(root, "host-data", "opencode", "auth.json");
    const piAuth = path.join(root, "host-home", ".pi", "agent", "auth.json");
    await write(opencodeAuth, "{}");
    await write(piAuth, "{}");
    await write(path.join(root, "host-home", ".pi", "agent", "settings.json"), "{}");
    const original = context.storage.loadConfig.bind(context.storage);
    context.storage.loadConfig = async () =>
      ({
        ...(await original()),
        global: { enabledAgentPlatforms: ["claude", "codex", "opencode", "pi"] },
      }) as never;
    (context.credentialSources as Set<string>).add("opencode").add("pi");
    const revision = (
      await stagePortableInputs(
        path.join(root, "data"),
        environment.id,
        new Set(["opencode", "pi"]),
        defaultInputSourceRoots("agent-test", AGENT_TEST_HOST_CLAUDE_CONFIG_DIR_ENV),
      )
    ).revision;
    const live = Date.now() + 8 * 3600_000;
    await write(
      opencodeAuth,
      JSON.stringify({
        "opencode-go": { type: "api", key: "go-key" },
        openai: { type: "oauth", access: "oc-access", refresh: "SENTINEL-OC", expires: live },
      }),
    );
    await write(
      piAuth,
      JSON.stringify({
        anthropic: { type: "oauth", access: "pi-access", refresh: "SENTINEL-PI", expires: live },
        openrouter: { type: "api_key", key: "or-key" },
      }),
    );
    const { runners } = fakeRunners(revision);
    await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
    const opencode = await fs.readFile(staged(revision, "opencode-data/auth.json"), "utf8");
    expect(JSON.parse(opencode)).toEqual({
      "opencode-go": { type: "api", key: "go-key" },
      openai: { type: "oauth", access: "oc-access", refresh: "", expires: live },
    });
    const pi = await fs.readFile(staged(revision, "pi-config/agent/auth.json"), "utf8");
    expect(JSON.parse(pi)).toEqual({
      anthropic: { type: "oauth", access: "pi-access", refresh: "", expires: live },
      openrouter: { type: "api_key", key: "or-key" },
    });
    expect(opencode + pi).not.toContain("SENTINEL");

    // A host file of expired logins only is withdrawn rather than restaged.
    await write(
      piAuth,
      JSON.stringify({ anthropic: { type: "oauth", access: "a", refresh: "r", expires: 1 } }),
    );
    await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
    await expect(fs.stat(staged(revision, "pi-config/agent/auth.json"))).rejects.toThrow();
    expect(await fs.readFile(staged(revision, "opencode-data/auth.json"), "utf8")).toBe(opencode);
  });

  test("points a staged revision at the active account, and back at the host", async () => {
    const revision = await stage();
    await addAccounts({ codex: CODEX_ID, claude: CLAUDE_ID });
    const { runners } = fakeRunners(revision);

    await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
    expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).toBe(
      '{"OPENAI_API_KEY":"codex-2"}',
    );
    expect(await fs.readFile(staged(revision, "files/claude.json/.claude.json"), "utf8")).toContain(
      "second@example.com",
    );

    await storage.agentAccounts.mutateAgentAccounts((store) => ({
      store: { ...store, active: {} },
      result: undefined,
    }));
    await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
    expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).toBe(
      '{"OPENAI_API_KEY":"codex-host"}',
    );
    expect(
      await fs.readFile(staged(revision, "claude-config/.credentials.json"), "utf8"),
    ).toContain("claude-host");
  });

  test.each(["symlink", "large"])(
    "preserves a staged %s Claude config through repeated start refreshes",
    async (source) => {
      const host = path.join(root, "host-home", ".claude.json");
      const safe = {
        oauthAccount: { emailAddress: "linked@example.com" },
        hasCompletedOnboarding: true,
        mcpServers: { docs: { type: "http", url: "https://docs.example.invalid/mcp" } },
      };
      const raw = JSON.stringify({
        ...safe,
        primaryApiKey: "SENTINEL",
        projects: { secret: { metadata: "x".repeat(source === "large" ? 2 * 1024 * 1024 : 0) } },
      });
      await fs.unlink(host);
      if (source === "symlink") {
        await write(`${host}.target`, raw);
        await fs.symlink(`${host}.target`, host);
      } else {
        await write(host, raw);
      }
      const revision = await stage();
      const mount = staged(
        revision,
        `files/claude.json/${source === "symlink" ? ".claude.json.target" : ".claude.json"}`,
      );
      expect(JSON.parse(await fs.readFile(mount, "utf8"))).toEqual(safe);
      const inode = (await fs.stat(mount)).ino;
      for (let start = 0; start < 2; start++) {
        await refreshStagedAgentAccountLogins(
          context,
          environment,
          "container-1",
          fakeRunners(revision).runners,
        );
        expect(JSON.parse(await fs.readFile(mount, "utf8"))).toEqual(safe);
        expect((await fs.stat(mount)).ino).toBe(inode);
      }
    },
  );

  test.each(["missing", "broken-link", "oversized", "directory"])(
    "clears a legacy raw mount in place with a %s host source, including switch-back",
    async (source) => {
      const revision = await stage();
      const mount = staged(revision, "files/claude.json/.claude.json");
      const raw = JSON.stringify({
        primaryApiKey: "SENTINEL",
        projects: { secret: {} },
        mcpServers: {
          orkestrator: {
            type: "http",
            url: "http://localhost/mcp",
            headers: { Authorization: "SENTINEL" },
          },
        },
      });
      await write(mount, raw);
      const inode = (await fs.stat(mount)).ino;
      const host = path.join(root, "host-home", ".claude.json");
      await fs.unlink(host);
      if (source === "broken-link") {
        await fs.symlink(`${host}.target`, host);
      } else if (source === "oversized") {
        await write(host, JSON.stringify({ padding: "x".repeat(INPUT_LIMITS.fileBytes) }));
      } else if (source === "directory") {
        await fs.mkdir(host);
      }
      const { runners } = fakeRunners(revision);
      await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
      expect(await fs.readFile(mount, "utf8")).toBe("{}");
      expect((await fs.stat(mount)).ino).toBe(inode);
      await addAccounts({ claude: CLAUDE_ID });
      await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
      expect(await fs.readFile(mount, "utf8")).toContain("second@example.com");
      await addAccounts({});
      await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
      expect(await fs.readFile(mount, "utf8")).toBe("{}");
      expect((await fs.stat(mount)).ino).toBe(inode);
    },
  );

  test("sanitizes legacy mounts even when provider credentials are not allowed", async () => {
    const revision = await stage();
    const mount = staged(revision, "files/claude.json/.claude.json");
    await write(mount, '{"primaryApiKey":"SENTINEL","hasCompletedOnboarding":true}');
    (context.credentialSources as Set<string>).delete("claude");
    await refreshStagedAgentAccountLogins(
      context,
      environment,
      "container-1",
      fakeRunners(revision).runners,
    );
    expect(JSON.parse(await fs.readFile(mount, "utf8"))).toEqual({ hasCompletedOnboarding: true });
  });

  test("a refreshed staged .claude.json carries only the container allowlist", async () => {
    const revision = await stage();
    const hostHome = path.join(root, "host-home");
    await write(
      path.join(hostHome, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: "host@example.com" },
        hasCompletedOnboarding: true,
        primaryApiKey: "SENTINEL-API-KEY",
        projects: { [path.join(hostHome, "secret-project")]: { allowedTools: [] } },
        mcpServers: {
          remote: { type: "http", url: "https://mcp.example.com/mcp" },
          orkestrator: {
            type: "http",
            url: "http://127.0.0.1:34122/mcp",
            headers: { Authorization: "Bearer SENTINEL-OPERATOR" },
          },
          local: { command: path.join(hostHome, "bin", "server") },
        },
      }),
    );
    const { runners } = fakeRunners(revision);

    await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
    const text = await fs.readFile(staged(revision, "files/claude.json/.claude.json"), "utf8");
    expect(JSON.parse(text)).toEqual({
      oauthAccount: { emailAddress: "host@example.com" },
      hasCompletedOnboarding: true,
      mcpServers: { remote: { type: "http", url: "https://mcp.example.com/mcp" } },
    });
    expect(text).not.toContain("SENTINEL");
    expect(text).not.toContain(hostHome);

    // An unparseable host file empties the mount rather than keeping the last copy.
    await write(path.join(hostHome, ".claude.json"), "{not json");
    await refreshStagedAgentAccountLogins(context, environment, "container-1", runners);
    expect(await fs.readFile(staged(revision, "files/claude.json/.claude.json"), "utf8")).toBe(
      "{}",
    );
  });

  test("revokes a previously staged login when Claude container credentials are disabled", async () => {
    await addAccounts({ claude: CLAUDE_ID });
    const revision = await stage();
    const original = context.storage.loadConfig.bind(context.storage);
    context.storage.loadConfig = async () =>
      ({
        ...(await original()),
        global: {
          ...(await original()).global,
          enabledAgentPlatforms: ["claude"],
          useHostClaudeCredentials: false,
        },
      }) as never;
    await refreshStagedAgentAccountLogins(
      context,
      environment,
      "container-1",
      fakeRunners(revision).runners,
    );
    await expect(fs.stat(staged(revision, "claude-config/.credentials.json"))).rejects.toThrow();
  });

  test("removes the staged Claude login when the selected account signs out", async () => {
    await addAccounts({ claude: CLAUDE_ID });
    const revision = await stage();
    expect(
      await fs.readFile(staged(revision, "claude-config/.credentials.json"), "utf8"),
    ).toContain("claude-2");
    await fs.rm(path.join(accountHome("claude", CLAUDE_ID), ".credentials.json"));
    await refreshStagedAgentAccountLogins(
      context,
      environment,
      "container-1",
      fakeRunners(revision).runners,
    );
    await expect(fs.stat(staged(revision, "claude-config/.credentials.json"))).rejects.toThrow();
  });
});

describe("syncContainerAgentAccountsOnStart", () => {
  test("pipes the active Claude account's login and preserves the installed Codex marker", async () => {
    await addAccounts({ claude: CLAUDE_ID });
    const fake = fakeRunners(null);
    fake.markers.set("/tmp/orkestrator-codex-account", CODEX_ID);

    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["claude", "codex"] } as never,
      fake.runners,
    );

    const piped = fake.calls.find(isCredentialPipe);
    expect(piped?.command).toBe(SYNC_CONTAINER_CLAUDE_LOGIN_COMMAND);
    expect(piped?.stdin).toContain("claude-2");
    expect(fake.markers.get("/tmp/orkestrator-claude-account")).toBe(CLAUDE_ID);
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe(CODEX_ID);
  });

  test("a renewal during start copying cannot mark the old credential as renewed", async () => {
    const fake = fakeRunners(null);
    const pipe = fake.runners.pipe;
    fake.runners.pipe = async (...args) => {
      await pipe(...args);
      await markContainersForClaudeLoginRefresh(context);
    };
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["claude", "codex"] } as never,
      fake.runners,
    );
    const generation = (await context.storage.agentAccounts.loadAgentAccounts()).loginGeneration
      ?.claude;
    expect(generation).toBeDefined();
    expect(fake.markers.get("/tmp/orkestrator-claude-account")).toBe("default");
    fake.runners.pipe = pipe;
    let stopped = 0;
    const control = {
      isRunning: async () => true,
      stop: async () => {
        stopped++;
      },
    };
    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);
    expect(stopped).toBe(1);
  });

  test("never pipes a Claude token when host credentials are turned off", async () => {
    await addAccounts({ claude: CLAUDE_ID });
    const fake = fakeRunners(null);
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["claude", "codex"], useHostClaudeCredentials: false } as never,
      fake.runners,
    );
    expect(fake.calls.some(isCredentialPipe)).toBe(false);
    expect(
      fake.calls.some((call) => call.command === "rm -f /home/node/.claude/.credentials.json"),
    ).toBe(true);
  });

  test("a legacy boot gets the active Claude identity and Codex login back at start", async () => {
    await addAccounts({ claude: CLAUDE_ID, codex: CODEX_ID });
    const fake = fakeRunners(null);
    // The entrypoint invalidates the marker before copying the host homes in.
    fake.markers.set("/tmp/orkestrator-codex-account", "unstaged");

    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["claude", "codex"] } as never,
      fake.runners,
    );

    const identity = fake.calls.find(
      (call) => call.command === SYNC_CONTAINER_CLAUDE_ACCOUNT_COMMAND,
    );
    expect(JSON.parse(identity!.stdin!)).toEqual({
      oauthAccount: { emailAddress: "second@example.com" },
    });
    const codex = fake.calls.find((call) => call.command.includes(".codex/auth.json"));
    expect(codex?.stdin).toBe('{"OPENAI_API_KEY":"codex-2"}');
    // Acknowledged only by the next bridge start, which also replaces any bridge.
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe("unstaged");
  });

  test("a legacy start leaves Codex alone while its work is live or already reconciled", async () => {
    await addAccounts({ codex: CODEX_ID });
    const global = { enabledAgentPlatforms: ["claude", "codex"] } as never;
    const busy = fakeRunners(null);
    busy.markers.set("/tmp/orkestrator-codex-account", "unstaged");
    liveWork = true;
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      global,
      busy.runners,
    );
    expect(busy.calls.some((call) => call.command.includes(".codex/auth.json"))).toBe(false);

    liveWork = false;
    const noOp = fakeRunners(null);
    noOp.markers.set("/tmp/orkestrator-codex-account", "default");
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      global,
      noOp.runners,
    );
    expect(noOp.calls.some((call) => call.command.includes(".codex/auth.json"))).toBe(false);
  });

  test("a staged start leaves the imported staged logins to the entrypoint", async () => {
    await addAccounts({ claude: CLAUDE_ID, codex: CODEX_ID });
    const fake = fakeRunners("revision-1");
    fake.markers.set("/tmp/orkestrator-codex-account", "unstaged");
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["claude", "codex"] } as never,
      fake.runners,
    );
    expect(fake.calls.some((call) => call.command === SYNC_CONTAINER_CLAUDE_ACCOUNT_COMMAND)).toBe(
      false,
    );
    expect(fake.calls.some((call) => call.command.includes(".codex/auth.json"))).toBe(false);
  });

  test("re-reads the staged revision after the pre-start combined inspect fails", async () => {
    await addAccounts({ claude: CLAUDE_ID, codex: CODEX_ID });
    const fake = fakeRunners("revision-1");
    let retryReads = 0;
    fake.runners.label = async () => {
      retryReads += 1;
      return "revision-1";
    };
    await withDockerScript(
      `#!/bin/sh
case "$*" in
  *State.Running*) printf 'false\n' ;;
  *orkestrator-inputs-revision*orkestrator-project-files*) exit 1 ;;
esac
exit 0
`,
      async () => {
        const { containerLabels } = await import("../portable-input-status.js");
        fake.runners.labels = containerLabels;
        const labels = await startContainerWithAgentAccounts(
          context,
          environment,
          "container-1",
          fake.runners,
        );
        expect(labels).toBeUndefined();
        expect(retryReads).toBe(0);

        await syncContainerAgentAccountsOnStart(
          context,
          environment,
          "container-1",
          { enabledAgentPlatforms: ["claude", "codex"] } as never,
          fake.runners,
          labels,
        );
        expect(retryReads).toBe(1);
        expect(
          fake.calls.some((call) => call.command === SYNC_CONTAINER_CLAUDE_ACCOUNT_COMMAND),
        ).toBe(false);
        expect(fake.calls.some((call) => call.command.includes(".codex/auth.json"))).toBe(false);
      },
    );
  });

  test("removes the previous credential before marking a signed-out account current", async () => {
    await addAccounts({ claude: CLAUDE_ID });
    await fs.rm(path.join(accountHome("claude", CLAUDE_ID), ".credentials.json"));
    const fake = fakeRunners(null);
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["claude"] } as never,
      fake.runners,
    );
    expect(
      fake.calls.some((call) => call.command === "rm -f /home/node/.claude/.credentials.json"),
    ).toBe(true);
    expect(fake.markers.get("/tmp/orkestrator-claude-account")).toBe(CLAUDE_ID);
  });
});

describe("applyActiveAgentAccountsForContainerTerminal", () => {
  test("a new terminal gets the active logins without replacing or acknowledging a bridge", async () => {
    const revision = await stage();
    await addAccounts({ claude: CLAUDE_ID, codex: CODEX_ID });
    const fake = fakeRunners(revision);

    await applyActiveAgentAccountsForContainerTerminal(context, "container-1", fake.runners);

    const codex = fake.calls.find((call) => call.command.includes(".codex/auth.json"));
    expect(codex?.stdin).toBe('{"OPENAI_API_KEY":"codex-2"}');
    const claude = fake.calls.find(
      (call) => isCredentialPipe(call) && call.command === SYNC_CONTAINER_CLAUDE_LOGIN_COMMAND,
    );
    expect(claude?.stdin).toContain("claude-2");
    // A restart keeps it, and the next bridge start still replaces the bridge.
    expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).toBe(
      '{"OPENAI_API_KEY":"codex-2"}',
    );
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe("terminal-handoff");
    expect(fake.markers.get("/tmp/orkestrator-claude-account")).toBe("terminal-handoff");

    let stopped = 0;
    await reconcileContainerAgentAccount(
      context,
      "container-1",
      "codex",
      { isRunning: async () => true, stop: async () => void stopped++ },
      fake.runners,
    );
    expect(stopped).toBe(1);
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe(CODEX_ID);
  });

  test.each(["terminal", "bridge"])(
    "switching back after a handoff restores both logins through %s",
    async (path) => {
      await addAccounts({ claude: CLAUDE_ID, codex: CODEX_ID });
      const fake = fakeRunners(null);
      fake.markers.set("/tmp/orkestrator-codex-account", "default");
      fake.markers.set("/tmp/orkestrator-claude-account", "default");
      await applyActiveAgentAccountsForContainerTerminal(context, "container-1", fake.runners);
      await addAccounts({});
      fake.calls.length = 0;
      if (path === "terminal") {
        await applyActiveAgentAccountsForContainerTerminal(context, "container-1", fake.runners);
      } else {
        for (const platform of ["claude", "codex"] as const) {
          await reconcileContainerAgentAccount(
            context,
            "container-1",
            platform,
            { isRunning: async () => true, stop: async () => undefined },
            fake.runners,
          );
        }
      }
      expect(
        fake.calls.find((call) => call.kind === "pipe" && call.command.includes(".codex/auth.json"))
          ?.stdin,
      ).toContain("codex-host");
      expect(
        fake.calls.find(
          (call) => call.kind === "pipe" && call.command === SYNC_CONTAINER_CLAUDE_LOGIN_COMMAND,
        )?.stdin,
      ).toContain("claude-host");
      expect(
        fake.calls.find((call) => call.kind === "pipe" && call.command.includes('/.claude.json"'))
          ?.stdin,
      ).toContain("host@example.com");
      if (path === "bridge") {
        expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe("default");
        expect(fake.markers.get("/tmp/orkestrator-claude-account")).toBe("default");
      }
    },
  );

  test("leaves the login alone while work is live, when current, or when isolated", async () => {
    await addAccounts({ codex: CODEX_ID });
    const busy = fakeRunners(null);
    liveWork = true;
    await applyActiveAgentAccountsForContainerTerminal(context, "container-1", busy.runners);
    expect(busy.calls.some((call) => call.kind === "pipe" || call.command.startsWith("rm "))).toBe(
      false,
    );

    liveWork = false;
    const current = fakeRunners(null);
    current.markers.set("/tmp/orkestrator-codex-account", CODEX_ID);
    await applyActiveAgentAccountsForContainerTerminal(context, "container-1", current.runners);
    expect(current.calls.some((call) => call.command.includes(".codex/auth.json"))).toBe(false);

    // A container keeping its own Claude login: a terminal is where it signs in.
    context.storage.loadConfig = async () =>
      ({
        global: { enabledAgentPlatforms: ["claude"], useHostClaudeCredentials: false },
      }) as never;
    const isolated = fakeRunners(null);
    await applyActiveAgentAccountsForContainerTerminal(context, "container-1", isolated.runners);
    expect(isolated.calls.some((call) => call.command.includes(".credentials.json"))).toBe(false);
  });

  test("a slow container does not hold the shell back", async () => {
    await addAccounts({ codex: CODEX_ID });
    const fake = fakeRunners(null);
    const exec = fake.runners.exec;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.runners.exec = async (...args) => {
      await held;
      return exec(...args);
    };
    const started = Date.now();
    await applyActiveAgentAccountsForContainerTerminal(context, "container-1", fake.runners, 50);
    expect(Date.now() - started).toBeLessThan(2_000);
    // Let the queued hand-off finish so later bridge operations are not held.
    release();
    await applyActiveAgentAccountsForContainerTerminal(context, "container-1", fake.runners);
  });
});

describe("reconcileContainerAgentAccount", () => {
  function bridge(running: boolean) {
    const state = { stopped: 0 };
    return {
      state,
      control: {
        isRunning: async () => running,
        stop: async () => {
          state.stopped += 1;
        },
      },
    };
  }

  test("an account's ChatGPT login reaches the container without its refresh token", async () => {
    const revision = await stage();
    await addAccounts({ codex: CODEX_ID });
    const accessToken = `h.${Buffer.from(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString("base64url")}.s`;
    await write(
      path.join(accountHome("codex", CODEX_ID), "auth.json"),
      JSON.stringify({ tokens: { access_token: accessToken, refresh_token: "SENTINEL-RT" } }),
    );
    const fake = fakeRunners(revision);
    await reconcileContainerAgentAccount(
      context,
      "container-1",
      "codex",
      bridge(false).control,
      fake.runners,
    );
    const piped = fake.calls.find(isCredentialPipe);
    expect(JSON.parse(piped!.stdin!).tokens).toEqual({
      access_token: accessToken,
      refresh_token: "",
    });
    expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).not.toContain(
      "SENTINEL",
    );
  });

  test("writes the new login in and replaces an idle bridge", async () => {
    const revision = await stage();
    await addAccounts({ codex: CODEX_ID });
    const fake = fakeRunners(revision);
    const { state, control } = bridge(true);

    await reconcileContainerAgentAccount(context, "container-1", "codex", control, fake.runners);

    const piped = fake.calls.find(isCredentialPipe);
    expect(piped?.command).toContain("/home/node/.codex/auth.json");
    expect(piped?.stdin).toBe('{"OPENAI_API_KEY":"codex-2"}');
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe(CODEX_ID);
    expect(state.stopped).toBe(1);
    // A restart keeps the account: the entrypoint imports the staged login.
    expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).toBe(
      '{"OPENAI_API_KEY":"codex-2"}',
    );

    await reconcileContainerAgentAccount(context, "container-1", "codex", control, fake.runners);
    expect(fake.calls.filter(isCredentialPipe)).toHaveLength(1);
    expect(state.stopped).toBe(1);
  });

  test("a restart that restaged another account still switches back to the host", async () => {
    const revision = await stage();
    await addAccounts({ codex: CODEX_ID });
    const fake = fakeRunners(revision);
    const global = { enabledAgentPlatforms: ["claude", "codex"] } as never;
    // Restart while the added account is active: the entrypoint imports its login.
    await start(fake);
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      global,
      fake.runners,
    );
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe("unstaged");

    await storage.agentAccounts.mutateAgentAccounts((store) => ({
      store: { ...store, active: {} },
      result: undefined,
    }));
    const { state, control } = bridge(true);
    await reconcileContainerAgentAccount(context, "container-1", "codex", control, fake.runners);

    const piped = fake.calls.filter((call) => call.command.includes(".codex/auth.json")).at(-1);
    expect(piped?.stdin).toBe('{"OPENAI_API_KEY":"codex-host"}');
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe("default");
    expect(state.stopped).toBe(1);
  });

  test("a restart that staged no login leaves the next bridge start to correct the container", async () => {
    const revision = await stage();
    await addAccounts({});
    const expired = `h.${Buffer.from(
      JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 3600 }),
    ).toString("base64url")}.s`;
    await write(
      path.join(root, "host-codex", "auth.json"),
      JSON.stringify({ tokens: { access_token: expired, refresh_token: "r" } }),
    );
    const fake = fakeRunners(revision);
    const global = { enabledAgentPlatforms: ["claude", "codex"] } as never;
    await start(fake);
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      global,
      fake.runners,
    );
    // The container kept whatever copy it had, which may be another account's.
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe("unstaged");

    await reconcileContainerAgentAccount(
      context,
      "container-1",
      "codex",
      bridge(false).control,
      fake.runners,
    );
    expect(fake.calls.some((call) => call.command === "rm -f /home/node/.codex/auth.json")).toBe(
      true,
    );
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe("default");
  });

  test("A to host during restaging and back to A still delivers A's login", async () => {
    const revision = await stage();
    await addAccounts({ codex: CODEX_ID });
    context.storage.loadConfig = async () =>
      ({ global: { enabledAgentPlatforms: ["codex"] } }) as never;
    const fake = fakeRunners(revision);
    const loadAgentAccounts = context.storage.agentAccounts.loadAgentAccounts.bind(
      context.storage.agentAccounts,
    );
    let reads = 0;
    let mutating = false;
    context.storage.agentAccounts.loadAgentAccounts = async () => {
      // The repository's own mutation reads through this method too.
      if (mutating) return loadAgentAccounts();
      const snapshot = await loadAgentAccounts();
      reads++;
      mutating = true;
      try {
        await storage.agentAccounts.mutateAgentAccounts((current) => ({
          store: { ...current, active: {} },
          result: undefined,
        }));
      } finally {
        mutating = false;
      }
      return snapshot;
    };
    await start(fake);
    context.storage.agentAccounts.loadAgentAccounts = loadAgentAccounts;
    // The credential home came from one snapshot. No second marker read can
    // misattribute a host login to A, nor does startup acknowledge an import.
    expect(reads).toBe(1);
    expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).toBe(
      '{"OPENAI_API_KEY":"codex-2"}',
    );
    await storage.agentAccounts.mutateAgentAccounts((store) => ({
      store: { ...store, active: { codex: CODEX_ID } },
      result: undefined,
    }));
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["codex"] } as never,
      fake.runners,
    );
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe("unstaged");
    await reconcileContainerAgentAccount(
      context,
      "container-1",
      "codex",
      bridge(true).control,
      fake.runners,
    );
    expect(fake.calls.filter((call) => call.kind === "pipe").at(-1)?.stdin).toBe(
      '{"OPENAI_API_KEY":"codex-2"}',
    );
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe(CODEX_ID);
  });

  test("startup without any restage hint never makes an added login look like the host", async () => {
    const revision = await stage();
    await addAccounts({ codex: CODEX_ID });
    const fake = fakeRunners(revision);
    await start(fake);
    expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).toContain(
      "codex-2",
    );
    // Startup can run repeatedly or in a recreated backend; there is no
    // in-process hand-off to consume, lose, or misidentify by a short id.
    for (let i = 0; i < 2; i++) {
      await syncContainerAgentAccountsOnStart(
        context,
        environment,
        "container-1",
        { enabledAgentPlatforms: ["codex"] } as never,
        fake.runners,
      );
    }
    await addAccounts({});
    await reconcileContainerAgentAccount(
      context,
      "container-1",
      "codex",
      bridge(true).control,
      fake.runners,
    );
    expect(fake.calls.filter((call) => call.kind === "pipe").at(-1)?.stdin).toBe(
      '{"OPENAI_API_KEY":"codex-host"}',
    );
  });

  test("reconciliation copies the identity, home and generation from one registry snapshot", async () => {
    const before = "11111111-2222-4333-8444-555555555555";
    const after = "99999999-8888-4777-8666-555555555555";
    await addAccounts({ codex: CODEX_ID });
    await storage.agentAccounts.mutateAgentAccounts((store) => ({
      store: { ...store, loginGeneration: { codex: before } },
      result: undefined,
    }));
    const fake = fakeRunners(null);
    const exec = fake.runners.exec;
    fake.runners.exec = async (id, command) => {
      const result = await exec(id, command);
      if (command.startsWith("cat /tmp/orkestrator-codex-account")) {
        await storage.agentAccounts.mutateAgentAccounts((store) => ({
          store: { ...store, active: {}, loginGeneration: { codex: after } },
          result: undefined,
        }));
      }
      return result;
    };
    await reconcileContainerAgentAccount(
      context,
      "container-1",
      "codex",
      bridge(false).control,
      fake.runners,
    );
    expect(fake.calls.filter((call) => call.kind === "pipe").at(-1)?.stdin).toBe(
      '{"OPENAI_API_KEY":"codex-2"}',
    );
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe(`${CODEX_ID}:${before}`);
    fake.runners.exec = exec;
    await reconcileContainerAgentAccount(
      context,
      "container-1",
      "codex",
      bridge(false).control,
      fake.runners,
    );
    expect(fake.calls.filter((call) => call.kind === "pipe").at(-1)?.stdin).toBe(
      '{"OPENAI_API_KEY":"codex-host"}',
    );
    expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe(`default:${after}`);
  });

  test("leaves a busy bridge on its account", async () => {
    await addAccounts({ codex: CODEX_ID });
    liveWork = true;
    const fake = fakeRunners(null);
    const { state, control } = bridge(true);

    await reconcileContainerAgentAccount(context, "container-1", "codex", control, fake.runners);

    expect(fake.calls.some(isCredentialPipe)).toBe(false);
    expect(state.stopped).toBe(0);
  });

  test("does not replace login when health is negative but work is observed", async () => {
    const revision = await stage();
    await addAccounts({ claude: CLAUDE_ID });
    liveWork = true;
    const fake = fakeRunners(revision);
    const { state, control } = bridge(false);
    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);
    expect(fake.calls).toEqual([
      { kind: "exec", command: "cat /tmp/orkestrator-claude-account 2>/dev/null || true" },
    ]);
    expect(state.stopped).toBe(0);
  });

  test("without an added account the container is never contacted", async () => {
    const fake = fakeRunners(null);
    const { control } = bridge(true);
    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["claude", "codex"] } as never,
      fake.runners,
    );
    // Only the Claude credential sync that has always run on start.
    expect(fake.calls.map((call) => call.kind)).toEqual(["pipe"]);
  });

  test("a host signed out of Codex reaches a container that never added an account", async () => {
    const fake = fakeRunners(null);
    const exec = fake.runners.exec;
    fake.runners.exec = async (id, command) => {
      const output = await exec(id, command);
      return command === DROP_IMPORTED_LOGIN_COMMAND.codex ? "removed" : output;
    };
    const { state, control } = bridge(true);
    // A host login that has only expired, or an API key, leaves the copy alone.
    await write(
      path.join(root, "host-codex", "auth.json"),
      JSON.stringify({ tokens: { access_token: "expired", refresh_token: "r" } }),
    );
    await reconcileContainerAgentAccount(context, "container-1", "codex", control, fake.runners);
    expect(fake.calls).toEqual([]);
    // Signed out: no login left in the host's file, then no file at all.
    await write(path.join(root, "host-codex", "auth.json"), '{"OPENAI_API_KEY":null}');
    await reconcileContainerAgentAccount(context, "container-1", "codex", control, fake.runners);
    await fs.rm(path.join(root, "host-codex", "auth.json"));
    await reconcileContainerAgentAccount(context, "container-1", "codex", null, fake.runners);
    expect(fake.calls).toEqual([
      { kind: "exec", command: DROP_IMPORTED_LOGIN_COMMAND.codex },
      { kind: "exec", command: DROP_IMPORTED_LOGIN_COMMAND.codex },
    ]);
    // The idle bridge stops so its next start runs without the copy.
    expect(state.stopped).toBe(1);
    // Live work, or a container that keeps its own login, is left alone.
    fake.calls.length = 0;
    liveWork = true;
    await reconcileContainerAgentAccount(context, "container-1", "codex", control, fake.runners);
    liveWork = false;
    environment.revokedInputProviders = ["codex"];
    await reconcileContainerAgentAccount(context, "container-1", "codex", control, fake.runners);
    expect(fake.calls).toEqual([]);
  });

  describe("removing an imported login after a host sign-out", () => {
    let file: string;
    const drop = (kind: "codex" | "grok") =>
      spawnSync("bash", ["-c", buildDropImportedLoginCommand(file, kind)], { encoding: "utf8" });
    beforeEach(() => {
      file = path.join(root, "container-home", "auth.json");
    });

    test("Codex: the imported login goes and an API key or a login of its own stays", async () => {
      await write(
        file,
        JSON.stringify({ tokens: { access_token: "a", refresh_token: "" }, last_refresh: "x" }),
      );
      expect(drop("codex").stdout).toBe("removed");
      await expect(fs.stat(file)).rejects.toThrow();
      await write(
        file,
        JSON.stringify({
          OPENAI_API_KEY: "key",
          auth_mode: "chatgpt",
          tokens: { access_token: "a", refresh_token: "" },
        }),
      );
      expect(drop("codex").stdout).toBe("removed");
      expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ OPENAI_API_KEY: "key" });
      const own = JSON.stringify({ tokens: { access_token: "a", refresh_token: "OWN" } });
      await write(file, own);
      expect(drop("codex").stdout).toBe("");
      expect(await fs.readFile(file, "utf8")).toBe(own);
    });

    test("Grok: only imported entries go; a missing file or a symlink is left alone", async () => {
      await write(
        file,
        JSON.stringify({
          imported: { key: "a", refresh_token: "" },
          own: { key: "b", refresh_token: "OWN" },
        }),
      );
      expect(drop("grok").stdout).toBe("removed");
      expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
        own: { key: "b", refresh_token: "OWN" },
      });
      await write(file, JSON.stringify({ imported: { key: "a", refresh_token: "" } }));
      expect(drop("grok").stdout).toBe("removed");
      await expect(fs.stat(file)).rejects.toThrow();
      expect(drop("grok").status).toBe(0);
      const target = path.join(root, "outside.json");
      await write(target, JSON.stringify({ imported: { key: "a", refresh_token: "" } }));
      await fs.symlink(target, file);
      expect(drop("grok").stdout).toBe("");
      expect(await fs.readFile(target, "utf8")).toContain("imported");
    });
  });

  test("a container already on the active account is left alone", async () => {
    await addAccounts({ codex: CODEX_ID });
    const fake = fakeRunners(null);
    fake.markers.set("/tmp/orkestrator-codex-account", CODEX_ID);
    const { state, control } = bridge(true);
    await reconcileContainerAgentAccount(context, "container-1", "codex", control, fake.runners);
    expect(fake.calls.map((call) => call.kind)).toEqual(["exec"]);
    expect(state.stopped).toBe(0);
  });

  test("a renewed host login reaches a container that never saw an account switch", async () => {
    await markContainersForClaudeLoginRefresh(context);
    const fake = fakeRunners(null);
    const { state, control } = bridge(true);

    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);

    expect(claudeLogin(fake.calls.find(isCredentialPipe)?.stdin)).toEqual({
      claudeAiOauth: { accessToken: "claude-host" },
    });
    expect(state.stopped).toBe(1);
    expect(context.runtime.localServers.hasStaleContainerLogin(environment.id)).toBe(false);
    // Once delivered, the container is left alone again.
    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);
    expect(fake.calls.filter(isCredentialPipe)).toHaveLength(1);
  });

  test("a busy bridge keeps the old login until it is idle", async () => {
    await markContainersForClaudeLoginRefresh(context);
    liveWork = true;
    const fake = fakeRunners(null);
    const { state, control } = bridge(true);

    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);

    expect(fake.calls.some(isCredentialPipe)).toBe(false);
    expect(state.stopped).toBe(0);
    expect(context.runtime.localServers.hasStaleContainerLogin(environment.id)).toBe(true);
  });

  test("failed bridge stop retains refresh intent and retries before acknowledging", async () => {
    await markContainersForClaudeLoginRefresh(context);
    const fake = fakeRunners(null);
    fake.markers.set("/tmp/orkestrator-claude-account", "default");
    let attempts = 0;
    const control = {
      isRunning: async () => true,
      stop: async () => {
        attempts++;
        if (attempts === 1) throw new Error("stop unavailable");
      },
    };
    await expect(
      reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners),
    ).rejects.toThrow("stop unavailable");
    expect(context.runtime.localServers.hasStaleContainerLogin(environment.id)).toBe(true);
    expect(fake.markers.get("/tmp/orkestrator-claude-account")).toBe("default");
    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);
    expect(attempts).toBe(2);
    expect(context.runtime.localServers.hasStaleContainerLogin(environment.id)).toBe(false);
    expect(fake.markers.get("/tmp/orkestrator-claude-account")).toBe(
      `default:${(await storage.agentAccounts.loadAgentAccounts()).loginGeneration?.claude}`,
    );
  });

  test("deferred refresh survives recreated backend state and a matching account marker", async () => {
    await markContainersForClaudeLoginRefresh(context);
    liveWork = true;
    const fake = fakeRunners(null);
    fake.markers.set("/tmp/orkestrator-claude-account", "default");
    const { state, control } = bridge(true);
    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);
    expect(state.stopped).toBe(0);
    context.runtime = freshRuntime();
    await storage.addEnvironment(environment);
    await storage.updateGlobalConfig({
      ...(await storage.loadConfig()).global,
      enabledAgentPlatforms: ["claude", "codex"],
    });
    const restarted = new StorageService(storage.getDataDir());
    await restarted.init();
    context.storage = restarted;
    liveWork = false;
    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);
    expect(fake.calls.filter(isCredentialPipe)).toHaveLength(1);
    expect(state.stopped).toBe(1);
    const generation = (await restarted.agentAccounts.loadAgentAccounts()).loginGeneration?.claude;
    expect(generation).toBeDefined();
    expect(fake.markers.get("/tmp/orkestrator-claude-account")).toBe(`default:${generation}`);
    await reconcileContainerAgentAccount(context, "container-1", "claude", control, fake.runners);
    expect(state.stopped).toBe(1);
  });

  test("an isolated container login is never replaced by the host's", async () => {
    context.storage.loadConfig = async () =>
      ({ global: { enabledAgentPlatforms: ["claude"], useHostClaudeCredentials: false } }) as never;
    await markContainersForClaudeLoginRefresh(context);
    expect(context.runtime.localServers.hasStaleContainerLogin(environment.id)).toBe(false);
  });

  test("a revoked provider is never handed a login", async () => {
    await addAccounts({ codex: CODEX_ID });
    environment = { ...environment, revokedInputProviders: ["codex"] };
    const fake = fakeRunners(null);
    await reconcileContainerAgentAccount(
      context,
      "container-1",
      "codex",
      bridge(false).control,
      fake.runners,
    );
    expect(fake.calls).toEqual([]);
  });
});

describe("container start credential hand-off", () => {
  async function withStartFixture(
    options: {
      running?: boolean;
      entrypointInvalidates?: boolean;
      failure?: "start" | "ambiguous-start" | "project-access" | "boot" | "marker-write";
    },
    run: (fixture: {
      start: (shortId?: boolean) => Promise<unknown>;
      auth: () => Promise<string>;
      marker: () => Promise<string>;
      stagedAuth: () => Promise<string>;
    }) => Promise<void>,
  ): Promise<void> {
    const fullId = "a".repeat(64);
    environment.containerId = fullId;
    if (options.failure === "boot") {
      resetImageManifestCache();
      environment.containerLifecycle = {
        schemaVersion: 1,
        revision: 0,
        lastRuntimeGeneration: 1,
        runtime: {
          containerId: fullId,
          runtimeGeneration: 1,
          owner: dockerOwnerNamespace(storage.getDataDir()),
          imageId: `sha256:${"b".repeat(64)}`,
        },
        storage: { format: "legacy-layer", workspaceGeneration: 1 },
        outcomes: [],
      };
    }
    context.storage.loadConfig = async () =>
      ({ global: { enabledAgentPlatforms: ["codex"] } }) as never;
    const lifecycle = memoryLifecycleContext([environment], storage.getDataDir()).context;
    context.runtime = lifecycle.runtime;
    context.environmentLifecycleTasks = lifecycle.environmentLifecycleTasks;
    context.emit = lifecycle.emit;
    const revision = await stage();
    const authFile = path.join(root, "installed-auth.json");
    const markerFile = path.join(root, "installed-marker");
    const runningFile = path.join(root, "running");
    const failedMarkerWrite = path.join(root, "failed-marker-write");
    await write(authFile, '{"OPENAI_API_KEY":"codex-host"}');
    await write(markerFile, "default");
    await write(runningFile, String(options.running ?? false));
    const commands = new Map<string, CommandHandler>();
    registerDockerCommands(
      registrarFrom((name, handler) => commands.set(name, handler)),
      {} as RegistryDependencies,
    );
    // Exercise the real registry, lifecycle queue, restaging and Docker command
    // boundary. Only the daemon is replaced; its installed login is independent
    // of staged inputs and changes on a genuine boot or an actual credential pipe.
    const script = `#!/usr/bin/env bun
import { readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
const [command, ...args] = process.argv.slice(2);
const auth = ${JSON.stringify(authFile)};
const marker = ${JSON.stringify(markerFile)};
const running = ${JSON.stringify(runningFile)};
const failure = ${JSON.stringify(options.failure ?? null)};
const failedMarkerWrite = ${JSON.stringify(failedMarkerWrite)};
if (command === "inspect") {
  const format = args.includes("--format") ? args[args.indexOf("--format") + 1] : args[1];
  if (format.includes(".HostConfig.NetworkMode")) console.log("bridge");
  else if (format.includes(".State.Running")) console.log(readFileSync(running, "utf8"));
  else if (format.includes("orkestrator-owner")) console.log(${JSON.stringify(dockerOwnerNamespace(storage.getDataDir()))} + "\\trunning\\torkestrator-v2\\t" + ${JSON.stringify(fullId)});
  else if (format.includes("orkestrator-inputs-revision")) console.log(${JSON.stringify(revision)});
  else process.exit(1);
} else if (command === "start") {
  if (failure === "start") process.exit(17);
  if (readFileSync(running, "utf8") !== "true") {
    if (${JSON.stringify(options.entrypointInvalidates ?? false)}) writeFileSync(marker, "unstaged");
    copyFileSync(${JSON.stringify(staged(revision, "codex-home/auth.json"))}, auth);
    writeFileSync(running, "true");
  }
  if (failure === "ambiguous-start") process.exit(17);
} else if (command === "exec") {
  if (readFileSync(running, "utf8") !== "true") process.exit(18);
  // Root execs carry a fixed PATH before \`--user root\` (CONTAINER_ROOT_USER_ARGS).
  if (args[args.indexOf("--user") + 1] === "root") {
    if (failure === "project-access") process.exit(19);
  } else {
    const text = args.at(-1);
    if (text.includes("/run/orkestrator/boot-status.json")) {
      console.log(JSON.stringify({ version: 1, bootId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", pid1Start: "5000", phase: "failed", failureCode: "entrypoint-failed" }));
      console.log("5000");
    } else if (text.startsWith("cat /tmp/orkestrator-codex-account")) console.log(readFileSync(marker, "utf8"));
    else if (text.includes("/tmp/orkestrator-codex-account")) {
      if (failure === "marker-write" && !existsSync(failedMarkerWrite)) {
        writeFileSync(failedMarkerWrite, "failed");
        process.exit(23);
      }
      const value = text.match(/printf '%s' '([^']*)'/)?.[1];
      if (value === undefined) process.exit(20);
      writeFileSync(marker, value);
    } else if (text.includes("/home/node/.codex/auth.json")) writeFileSync(auth, await Bun.stdin.text());
    else process.exit(21);
  }
} else if (command === "create") console.log("manifest-probe");
else if (command === "cp") {
  const body = Buffer.from(JSON.stringify({ schemaVersion: 1, appVersion: "1.0.0", sourceRevision: null, architecture: "arm64", runtimes: {}, agents: {}, bridges: [], capabilities: { "boot-status": 1 }, stateFormats: {} }));
  const header = Buffer.alloc(512);
  header.write("image-manifest.json");
  header.write(body.length.toString(8).padStart(11, "0"), 124);
  header[156] = 48;
  process.stdout.write(Buffer.concat([header, body]));
} else if (command !== "rm") process.exit(22);
`;
    try {
      await withDockerScript(script, async () =>
        run({
          // A short id must still use the assigned environment's lifecycle path.
          start: async (shortId = true) =>
            commands.get("docker_start_container")!(
              { containerId: shortId ? fullId.slice(0, 12) : fullId },
              context,
            ),
          auth: () => fs.readFile(authFile, "utf8"),
          marker: () => fs.readFile(markerFile, "utf8"),
          stagedAuth: () => fs.readFile(staged(revision, "codex-home/auth.json"), "utf8"),
        }),
      );
    } finally {
      lifecycle.runtime.shutdown();
      resetImageManifestCache();
    }
  }

  test("overlapping short and full id starts cannot consume or replace an installed marker", async () => {
    await withStartFixture({}, async (fixture) => {
      await addAccounts({ codex: CODEX_ID });
      await Promise.all([fixture.start(), fixture.start(false)]);
      expect(await fixture.auth()).toBe('{"OPENAI_API_KEY":"codex-2"}');
      expect(await fixture.marker()).toBe("unstaged");
      await addAccounts({});
      await reconcileContainerAgentAccount(context, environment.containerId!, "codex", {
        isRunning: async () => false,
        stop: async () => {},
      });
      expect(await fixture.auth()).toBe('{"OPENAI_API_KEY":"codex-host"}');
      expect(await fixture.marker()).toBe("default");
    });
  });

  test("entrypoint invalidation survives a failed backend marker write", async () => {
    await withStartFixture(
      { entrypointInvalidates: true, failure: "marker-write" },
      async (fixture) => {
        await addAccounts({ codex: CODEX_ID });
        await fixture.start();
        expect(await fixture.auth()).toBe('{"OPENAI_API_KEY":"codex-2"}');
        expect(await fixture.marker()).toBe("unstaged");
        await addAccounts({});
        await reconcileContainerAgentAccount(context, environment.containerId!, "codex", {
          isRunning: async () => false,
          stop: async () => {},
        });
        expect(await fixture.auth()).toBe('{"OPENAI_API_KEY":"codex-host"}');
        expect(await fixture.marker()).toBe("default");
      },
    );
  });

  for (const busy of [false, true]) {
    test(`a no-op start preserves the installed host login until the bridge is idle (busy=${busy})`, async () => {
      await withStartFixture({ running: true }, async (fixture) => {
        await addAccounts({ codex: CODEX_ID });
        liveWork = busy;
        await fixture.start();
        expect(await fixture.marker()).toBe("default");
        expect(await fixture.auth()).toContain("codex-host");
        expect(await fixture.stagedAuth()).toBe('{"OPENAI_API_KEY":"codex-host"}');
        let stopped = 0;
        const bridge = {
          isRunning: async () => true,
          stop: async () => {
            stopped++;
          },
        };
        await reconcileContainerAgentAccount(context, environment.containerId!, "codex", bridge);
        if (busy) {
          expect(stopped).toBe(0);
          expect(await fixture.auth()).toContain("codex-host");
          liveWork = false;
          await reconcileContainerAgentAccount(context, environment.containerId!, "codex", bridge);
        }
        expect(await fixture.auth()).toBe('{"OPENAI_API_KEY":"codex-2"}');
        expect(await fixture.marker()).toBe(CODEX_ID);
        expect(stopped).toBe(1);
      });
    });
  }

  for (const failure of [
    undefined,
    "project-access",
    "boot",
    "ambiguous-start",
    "start",
  ] as const) {
    test(`a real start leaves a recoverable marker through ${failure ?? "successful startup"}`, async () => {
      await withStartFixture({ failure }, async (fixture) => {
        await addAccounts({ codex: CODEX_ID });
        if (failure)
          await expect(fixture.start()).rejects.toThrow(
            failure === "boot" ? "entrypoint-failed" : undefined,
          );
        else await fixture.start();
        if (failure === "start") {
          // No entrypoint ran: a rejected exec cannot certify a staged account.
          expect(await fixture.auth()).toContain("codex-host");
          expect(await fixture.marker()).toBe("default");
          return;
        }
        expect(await fixture.auth()).toContain("codex-2");
        expect(await fixture.marker()).toBe("unstaged");
        await addAccounts({});
        await reconcileContainerAgentAccount(context, environment.containerId!, "codex", {
          isRunning: async () => false,
          stop: async () => {},
        });
        expect(await fixture.auth()).toBe('{"OPENAI_API_KEY":"codex-host"}');
        expect(await fixture.marker()).toBe("default");
      });
    });
  }
});

describe("syncContainerLogin for Grok", () => {
  const grokAuth = () => path.join(root, "profile-home", ".grok", "auth.json");

  function enableGrok(): void {
    context.storage.loadConfig = async () =>
      ({ global: { enabledAgentPlatforms: ["claude", "codex", "grok"] } }) as never;
    (context.credentialSources as Set<string>).add("grok");
  }

  test("pipes the host's current Grok login in, access-only", async () => {
    enableGrok();
    await write(
      grokAuth(),
      JSON.stringify({
        live: {
          key: "grok-access",
          refresh_token: "SENTINEL-GROK-REFRESH",
          expires_at: new Date(Date.now() + 6 * 3600_000).toISOString(),
        },
      }),
    );
    const fake = fakeRunners(null);
    await syncContainerLogin(context, "grok", "container-1", fake.runners);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.command).toContain("/home/node/.grok/auth.json");
    expect(JSON.parse(fake.calls[0]!.stdin!).live).toMatchObject({
      key: "grok-access",
      refresh_token: "",
    });
    expect(fake.calls[0]!.stdin).not.toContain("SENTINEL");
  });

  for (const pauseAt of ["authorization", "delivery"] as const) {
    test(`revocation fences an in-flight Grok sync paused at ${pauseAt}`, async () => {
      enableGrok();
      await write(
        grokAuth(),
        JSON.stringify({
          live: { key: "access", expires_at: new Date(Date.now() + 3600_000).toISOString() },
        }),
      );
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const revoked = Promise.withResolvers<void>();
      const update = context.storage.updateEnvironment.bind(context.storage);
      context.storage.updateEnvironment = async (...args) => {
        const result = await update(...args);
        revoked.resolve();
        return result;
      };
      const fake = fakeRunners(null);
      let credentialPresent = false;
      if (pauseAt === "authorization") {
        context.storage.getEnvironment = async () => {
          paused.resolve();
          await resume.promise;
          return structuredClone(environment);
        };
      } else {
        fake.runners.pipe = async () => {
          paused.resolve();
          await resume.promise;
          credentialPresent = true;
        };
      }
      await withDockerScript(
        `#!/bin/sh
case "$*" in *"rm -f"*) printf 'removed: %s\\n' "$*" >> "$FAKE_DOCKER_LOG" ;; esac
exit 0
`,
        async (log) => {
          // A shortened Docker ID must serialize with revocation's persisted ID.
          const sync = syncContainerLogin(context, "grok", "container-", fake.runners);
          await paused.promise;
          // Revocation's own lookup must remain available while sync is paused.
          context.storage.getEnvironment = async () => structuredClone(environment);
          let cleanupComplete = false;
          const revoke = revokeProviderCredentials(environment.id, "grok", context).then(
            (result) => {
              cleanupComplete = true;
              credentialPresent = false;
              return result;
            },
          );
          try {
            await revoked.promise;
            expect(cleanupComplete).toBe(false);
            expect(await log.read()).toBe("");
          } finally {
            resume.resolve();
          }
          await sync;
          expect((await revoke).removed).toBe(true);
          expect(await log.read()).toContain("removed");
          expect(await log.read()).toContain("/home/node/.grok/xai-api-key");
          expect(credentialPresent).toBe(false);
          if (pauseAt === "authorization") expect(fake.calls).toEqual([]);
          // A later sync cannot restore the revoked credential either.
          await syncContainerLogin(context, "grok", "container-1", fake.runners);
          expect(credentialPresent).toBe(false);
        },
      );
    });
  }

  test("an expired or unreadable host login leaves the container's copy alone", async () => {
    enableGrok();
    const fake = fakeRunners(null);
    await write(
      grokAuth(),
      JSON.stringify({ old: { key: "k", refresh_token: "r", expires_at: "2026-01-01T00:00:00Z" } }),
    );
    await syncContainerLogin(context, "grok", "container-1", fake.runners);
    await write(grokAuth(), "not json");
    await syncContainerLogin(context, "grok", "container-1", fake.runners);
    expect(fake.calls).toEqual([]);
  });

  test("a host signed out of Grok removes the container's imported copy", async () => {
    enableGrok();
    const fake = fakeRunners(null);
    // No host file at all, then one holding no login.
    await syncContainerLogin(context, "grok", "container-1", fake.runners);
    await write(grokAuth(), "{}");
    await syncContainerLogin(context, "grok", "container-1", fake.runners);
    expect(fake.calls).toEqual([
      { kind: "exec", command: DROP_IMPORTED_LOGIN_COMMAND.grok },
      { kind: "exec", command: DROP_IMPORTED_LOGIN_COMMAND.grok },
    ]);
    // A revoked container keeps whatever login it has.
    fake.calls.length = 0;
    environment.revokedInputProviders = ["grok"];
    await syncContainerLogin(context, "grok", "container-1", fake.runners);
    expect(fake.calls).toEqual([]);
  });

  test("an unauthorized, revoked or unknown container is never handed a login", async () => {
    await write(
      grokAuth(),
      JSON.stringify({
        live: { key: "k", expires_at: new Date(Date.now() + 3600_000).toISOString() },
      }),
    );
    const fake = fakeRunners(null);
    // Grok is not authorized for this agent-test profile.
    await syncContainerLogin(context, "grok", "container-1", fake.runners);
    enableGrok();
    environment.revokedInputProviders = ["grok"];
    await syncContainerLogin(context, "grok", "container-1", fake.runners);
    environment.revokedInputProviders = [];
    await syncContainerLogin(context, "grok", "other-container", fake.runners);
    expect(fake.calls).toEqual([]);
  });
});

describe("access-only Claude logins", () => {
  const LIVE = Date.now() + 8 * 60 * 60_000;
  const hostLogin = (accessToken: string, expiresAt = LIVE) =>
    JSON.stringify({
      claudeAiOauth: {
        accessToken,
        refreshToken: "HOST-SINGLE-USE",
        expiresAt,
        scopes: ["user:inference"],
      },
      mcpOAuth: { linear: { accessToken: "mcp", refreshToken: "HOST-MCP-REFRESH" } },
    });
  const expiredLogin = JSON.stringify({
    claudeAiOauth: { accessToken: "expired", refreshToken: "HOST-SINGLE-USE", expiresAt: 1 },
  });
  const writeHostLogin = (text: string) =>
    write(path.join(root, "host-claude", ".credentials.json"), text);
  const useContainer = (id: string) => {
    environment = { ...environment, containerId: id };
    return id;
  };

  test("a container start hands over the host login without any refresh token", async () => {
    await writeHostLogin(hostLogin("host-access"));
    const fake = fakeRunners(null);
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["claude", "codex"] } as never,
      fake.runners,
    );
    const piped = fake.calls.find(isCredentialPipe);
    expect(piped?.command).toBe(SYNC_CONTAINER_CLAUDE_LOGIN_COMMAND);
    expect(JSON.parse(piped!.stdin!)).toEqual({
      login: {
        claudeAiOauth: { accessToken: "host-access", expiresAt: LIVE, scopes: ["user:inference"] },
        mcpOAuth: { linear: { accessToken: "mcp" } },
      },
      // Only a digest of the host's MCP refresh token, so the container can
      // tell a stale copy of it from a login of its own.
      hostMcpRefresh: { linear: [sha256("HOST-MCP-REFRESH")] },
      // Digests of every host token per slot, so a later drop can name a copy
      // of the host's login however it reached the container.
      hostTokens: {
        claudeAiOauth: [sha256("host-access"), sha256("HOST-SINGLE-USE")],
        "mcpOAuth/linear": [sha256("mcp"), sha256("HOST-MCP-REFRESH")],
      },
    });
    expect(JSON.stringify(fake.calls)).not.toContain("HOST-");
  });

  describe("the Claude merge into a container", () => {
    let file: string;
    const merge = (payload: unknown) =>
      spawnSync("bash", ["-c", buildMergeContainerClaudeCredentialCommand(file)], {
        input: JSON.stringify(payload),
        encoding: "utf8",
      });
    beforeEach(() => {
      file = path.join(root, "container-home", ".claude", ".credentials.json");
    });

    test("keeps the MCP logins the container made itself and replaces stale host copies", async () => {
      await write(
        file,
        JSON.stringify({
          claudeAiOauth: { accessToken: "container-own", refreshToken: "CONTAINER-SUB" },
          mcpOAuth: {
            linear: { accessToken: "stale", refreshToken: "HOST-MCP-OLD" },
            notion: { accessToken: "own", refreshToken: "CONTAINER-MCP" },
            figma: { accessToken: "imported" },
            sentry: { accessToken: "old-host", refreshToken: "HOST-SENTRY" },
          },
        }),
      );
      const result = merge({
        login: {
          claudeAiOauth: { accessToken: "host-access" },
          mcpOAuth: { linear: { accessToken: "host-mcp" } },
        },
        hostMcpRefresh: {
          linear: [sha256("HOST-MCP-NEW"), sha256("HOST-MCP-OLD")],
          sentry: [sha256("HOST-SENTRY")],
        },
      });
      expect(result.status).toBe(0);
      const written = JSON.parse(await fs.readFile(file, "utf8"));
      expect(written).toEqual({
        claudeAiOauth: { accessToken: "host-access" },
        mcpOAuth: {
          // A copy of a token the host held gives way to the host's entry.
          linear: { accessToken: "host-mcp" },
          // A login of the container's own survives, refresh token included.
          notion: { accessToken: "own", refreshToken: "CONTAINER-MCP" },
        },
      });
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    });

    test("writes the login when the container has none, and never follows a symlink", async () => {
      const payload = { login: { claudeAiOauth: { accessToken: "a" } }, hostMcpRefresh: {} };
      expect(merge(payload).status).toBe(0);
      expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual(payload.login);
      const target = path.join(root, "outside.json");
      await write(
        target,
        JSON.stringify({ mcpOAuth: { x: { accessToken: "t", refreshToken: "OUTSIDE" } } }),
      );
      await fs.rm(file);
      await fs.symlink(target, file);
      expect(merge(payload).status).toBe(0);
      expect((await fs.lstat(file)).isSymbolicLink()).toBe(false);
      expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual(payload.login);
      expect(await fs.readFile(target, "utf8")).toContain("OUTSIDE");
    });

    test("the handoff remembers rotated host MCP refresh tokens as digests", () => {
      const host = (token: string) =>
        JSON.stringify({
          claudeAiOauth: { accessToken: "a", refreshToken: "SUB", expiresAt: LIVE },
          mcpOAuth: { linear: { accessToken: "m", refreshToken: token } },
        });
      const accounts = context.runtime.accounts;
      claudeLoginHandoff(accounts, host("FIRST"));
      const payload = JSON.parse(claudeLoginHandoff(accounts, host("SECOND"))!.payload);
      expect(payload.hostMcpRefresh).toEqual({ linear: [sha256("SECOND"), sha256("FIRST")] });
      expect(JSON.stringify(payload)).not.toContain("FIRST");
      expect(JSON.stringify(payload)).not.toContain("SUB");
    });
  });

  test("with no usable host token a start strips the container's refresh tokens instead", async () => {
    await writeHostLogin(expiredLogin);
    const fake = fakeRunners(null);
    await syncContainerAgentAccountsOnStart(
      context,
      environment,
      "container-1",
      { enabledAgentPlatforms: ["claude", "codex"] } as never,
      fake.runners,
    );
    expect(fake.calls.some(isCredentialPipe)).toBe(false);
    const restrict = fake.calls.find(
      (call) => call.command === buildRestrictContainerClaudeCredentialCommand(),
    );
    expect(restrict?.kind).toBe("pipe");
    // Only digests of host tokens the backend saw, never a token.
    expect(Object.keys(JSON.parse(restrict!.stdin!))).toEqual(["hostTokens"]);
    expect(JSON.stringify(fake.calls)).not.toContain("HOST-");
  });

  test("an added account's restaged login is access-only", async () => {
    await addAccounts({ claude: CLAUDE_ID });
    const revision = await stage();
    await write(
      path.join(accountHome("claude", CLAUDE_ID), ".credentials.json"),
      hostLogin("acct"),
    );
    await refreshStagedAgentAccountLogins(
      context,
      environment,
      "container-1",
      fakeRunners(revision).runners,
    );
    const staged_ = await fs.readFile(staged(revision, "claude-config/.credentials.json"), "utf8");
    expect(JSON.parse(staged_).claudeAiOauth.accessToken).toBe("acct");
    expect(staged_).not.toContain("HOST-");
  });

  test("the keeper sync pushes a renewed host login once, then leaves the container alone", async () => {
    const id = useContainer("container-sync-renewal");
    await writeHostLogin(hostLogin("first"));
    const fake = fakeRunners(null);
    expect(await syncContainerClaudeLogin(context, id, { runners: fake.runners })).toBe(true);
    expect(await syncContainerClaudeLogin(context, id, { runners: fake.runners })).toBe(false);
    await writeHostLogin(hostLogin("renewed"));
    expect(await syncContainerClaudeLogin(context, id, { runners: fake.runners })).toBe(true);
    const pipes = fake.calls.filter(isCredentialPipe);
    expect(pipes.map((call) => claudeLogin(call.stdin).claudeAiOauth.accessToken)).toEqual([
      "first",
      "renewed",
    ]);
    expect(JSON.stringify(pipes)).not.toContain("HOST-");
  });

  test("a keeper handover for the pinned account is used without reading the host again", async () => {
    const id = useContainer("container-sync-handover");
    // The host file says something else: only the handover may be delivered.
    await writeHostLogin(hostLogin("on-disk"));
    let refreshChecks = 0;
    hostClaudeLoginRefresher = async () => void refreshChecks++;
    const fake = fakeRunners(null);
    const handover = { account: { accountId: "default" }, credentials: hostLogin("handed-over") };
    expect(await syncContainerClaudeLogin(context, id, { runners: fake.runners, handover })).toBe(
      true,
    );
    expect(refreshChecks).toBe(0);
    expect(claudeLogin(fake.calls.find(isCredentialPipe)?.stdin).claudeAiOauth.accessToken).toBe(
      "handed-over",
    );
    // A handover read for another generation is not this sync's: it reads again.
    fake.calls.length = 0;
    await markContainersForClaudeLoginRefresh(context);
    fake.markers.set(
      "/tmp/orkestrator-claude-account",
      `default:${(await context.storage.agentAccounts.loadAgentAccounts()).loginGeneration!.claude}`,
    );
    expect(await syncContainerClaudeLogin(context, id, { runners: fake.runners, handover })).toBe(
      true,
    );
    expect(refreshChecks).toBe(1);
    expect(claudeLogin(fake.calls.find(isCredentialPipe)?.stdin).claudeAiOauth.accessToken).toBe(
      "on-disk",
    );
  });

  test("the keeper sync leaves a container on another account, revoked or opted out alone", async () => {
    const id = useContainer("container-sync-skips");
    await addAccounts({ claude: CLAUDE_ID });
    const fake = fakeRunners(null);
    fake.markers.set("/tmp/orkestrator-claude-account", "default");
    expect(await syncContainerClaudeLogin(context, id, { runners: fake.runners })).toBe(false);
    fake.markers.set("/tmp/orkestrator-claude-account", CLAUDE_ID);
    environment = { ...environment, revokedInputProviders: ["claude"] };
    expect(await syncContainerClaudeLogin(context, id, { runners: fake.runners })).toBe(false);
    environment = { ...environment, revokedInputProviders: [] };
    const loadConfig = context.storage.loadConfig;
    context.storage.loadConfig = (async () => ({
      global: { enabledAgentPlatforms: ["claude"], useHostClaudeCredentials: false },
    })) as never;
    expect(await syncContainerClaudeLogin(context, id, { runners: fake.runners })).toBe(false);
    context.storage.loadConfig = loadConfig;
    expect(fake.calls.some((call) => call.kind === "pipe")).toBe(false);
    // On the active account it is kept current.
    expect(await syncContainerClaudeLogin(context, id, { runners: fake.runners })).toBe(true);
  });

  test("a bridge-start sync with nothing usable strips refresh tokens in place", async () => {
    const id = useContainer("container-sync-expired");
    await writeHostLogin(expiredLogin);
    const fake = fakeRunners(null);
    expect(
      await syncContainerClaudeLogin(context, id, {
        runners: fake.runners,
        restrictWhenUnusable: true,
      }),
    ).toBe(false);
    expect(fake.calls.map((call) => call.command)).toContain(
      buildRestrictContainerClaudeCredentialCommand(),
    );
  });

  test("a start with an expired host token asks the host to refresh, then hands over the renewal", async () => {
    await writeHostLogin(expiredLogin);
    let refreshes = 0;
    hostClaudeLoginRefresher = async () => {
      refreshes++;
      await writeHostLogin(hostLogin("renewed-on-host"));
    };
    try {
      const fake = fakeRunners(null);
      await syncContainerAgentAccountsOnStart(
        context,
        environment,
        "container-1",
        { enabledAgentPlatforms: ["claude", "codex"] } as never,
        fake.runners,
      );
      expect(refreshes).toBe(1);
      const piped = fake.calls.find(isCredentialPipe);
      expect(claudeLogin(piped!.stdin).claudeAiOauth.accessToken).toBe("renewed-on-host");
      // The due-check runs even for a usable token; the keeper decides whether to refresh.
      await syncContainerAgentAccountsOnStart(
        context,
        environment,
        "container-1",
        { enabledAgentPlatforms: ["claude", "codex"] } as never,
        fake.runners,
      );
      expect(refreshes).toBe(2);
    } finally {
      hostClaudeLoginRefresher = undefined;
    }
  });

  for (const entry of ["expired-mcp", "near-expiry"] as const) {
    for (const start of ["container", "bridge"] as const) {
      test(`${start} start refreshes a ${entry} subscription even when MCP credentials survive`, async () => {
        await writeHostLogin(hostLogin("old", entry === "expired-mcp" ? 1 : Date.now() + 120_000));
        const fake = fakeRunners(null);
        let checks = 0;
        hostClaudeLoginRefresher = async () => {
          checks++;
          await writeHostLogin(hostLogin("renewed"));
        };
        if (start === "container") {
          await syncContainerAgentAccountsOnStart(
            context,
            environment,
            useContainer(`start-${entry}`),
            { enabledAgentPlatforms: ["claude"] } as never,
            fake.runners,
          );
        } else {
          await syncContainerClaudeLogin(context, useContainer(`bridge-${entry}`), {
            runners: fake.runners,
            restrictWhenUnusable: true,
          });
        }
        expect(checks).toBe(1);
        expect(
          claudeLogin(fake.calls.find(isCredentialPipe)!.stdin).claudeAiOauth.accessToken,
        ).toBe("renewed");
        expect(JSON.stringify(fake.calls)).not.toContain("HOST-");
      });
    }
  }

  for (const change of ["account", "generation"] as const) {
    test(`a ${change} change while marker lookup is paused fences a busy container delivery`, async () => {
      await addAccounts({});
      liveWork = true;
      const fake = fakeRunners(null);
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const exec = fake.runners.exec;
      fake.runners.exec = async (...args) => {
        const result = await exec(...args);
        if (args[1].startsWith("cat /tmp/orkestrator-claude-account")) {
          paused.resolve();
          await resume.promise;
        }
        return result;
      };
      const sync = syncContainerClaudeLogin(context, useContainer(`race-${change}`), {
        runners: fake.runners,
      });
      try {
        await paused.promise;
        await storage.agentAccounts.mutateAgentAccounts((store) => ({
          store:
            change === "account"
              ? { ...store, active: { claude: CLAUDE_ID } }
              : { ...store, loginGeneration: { claude: crypto.randomUUID() } },
          result: undefined,
        }));
      } finally {
        resume.resolve();
      }
      expect(await sync).toBe(false);
      expect(fake.calls.some(isCredentialPipe)).toBe(false);
    });
  }

  for (const kind of [
    "large",
    "symlink",
    "invalid",
    "missing",
    "too-large",
    "no-account",
  ] as const) {
    test(`switch to a default account with ${kind} identity does not confuse unreadable with signed out`, async () => {
      await addAccounts({});
      const file = path.join(root, "host-home", ".claude.json");
      const identity = JSON.stringify({
        oauthAccount: { emailAddress: "host@example.com" },
        history: "x".repeat(
          kind === "large" ? 2 * 1024 * 1024 : kind === "too-large" ? 11 * 1024 * 1024 : 0,
        ),
      });
      await fs.rm(file);
      if (kind === "symlink") {
        await write(`${file}.target`, identity);
        await fs.symlink(`${file}.target`, file);
      } else if (kind !== "missing") {
        await write(
          file,
          kind === "invalid" ? "not json" : kind === "no-account" ? "{}" : identity,
        );
      }
      const fake = fakeRunners(null);
      fake.markers.set("/tmp/orkestrator-claude-account", CLAUDE_ID);
      await reconcileContainerAgentAccount(
        context,
        "container-1",
        "claude",
        { isRunning: async () => true, stop: async () => {} },
        fake.runners,
      );
      const update = fake.calls.find(
        (call) => call.command === SYNC_CONTAINER_CLAUDE_ACCOUNT_COMMAND,
      );
      if (["invalid", "missing", "too-large"].includes(kind)) expect(update).toBeUndefined();
      else
        expect(JSON.parse(update!.stdin!)).toEqual(
          kind === "no-account" ? {} : { oauthAccount: { emailAddress: "host@example.com" } },
        );
    });
  }

  test("an account switch also updates oauthAccount in the running container", async () => {
    const revision = await stage();
    await addAccounts({ claude: CLAUDE_ID });
    const fake = fakeRunners(revision);
    let stopped = 0;
    await reconcileContainerAgentAccount(
      context,
      "container-1",
      "claude",
      { isRunning: async () => true, stop: async () => void stopped++ },
      fake.runners,
    );
    const account = fake.calls.find(
      (call) => call.command === SYNC_CONTAINER_CLAUDE_ACCOUNT_COMMAND,
    );
    expect(JSON.parse(account!.stdin!)).toEqual({
      oauthAccount: { emailAddress: "second@example.com" },
    });
    expect(stopped).toBe(1);
  });
});

describe("in-container Claude login commands", () => {
  function shell(command: string, env: Record<string, string>, stdin?: string) {
    const bin = path.join(root, "bin");
    return fs.mkdir(bin, { recursive: true }).then(async () => {
      if (!Bun.which("node")) {
        await fs.writeFile(path.join(bin, "node"), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, {
          mode: 0o755,
        });
      }
      return spawnSync("bash", ["-c", command], {
        env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, ...env },
        input: stdin ?? "",
        encoding: "utf8",
      });
    });
  }

  test("the restrict command drops refresh tokens and removes an unreadable file", async () => {
    const file = path.join(root, "container", ".credentials.json");
    await write(
      file,
      JSON.stringify({
        claudeAiOauth: { accessToken: "a", refreshToken: "SENTINEL" },
        mcpOAuth: { s: { accessToken: "m", refreshToken: "SENTINEL" } },
      }),
    );
    const result = await shell(buildRestrictContainerClaudeCredentialCommand(file), {});
    expect(result.status).toBe(0);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      claudeAiOauth: { accessToken: "a" },
      mcpOAuth: { s: { accessToken: "m" } },
    });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    await fs.writeFile(file, "SENTINEL not json");
    expect((await shell(buildRestrictContainerClaudeCredentialCommand(file), {})).status).toBe(0);
    await expect(fs.stat(file)).rejects.toThrow();
  });

  test("the account command replaces or drops oauthAccount and keeps everything else", async () => {
    const home = path.join(root, "container-home");
    const file = path.join(home, ".claude.json");
    await write(
      file,
      JSON.stringify({
        hasCompletedOnboarding: true,
        oauthAccount: { emailAddress: "old@example.com" },
      }),
    );
    const update = await shell(
      SYNC_CONTAINER_CLAUDE_ACCOUNT_COMMAND,
      { HOME: home },
      JSON.stringify({ oauthAccount: { emailAddress: "new@example.com" } }),
    );
    expect(update.status).toBe(0);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      hasCompletedOnboarding: true,
      oauthAccount: { emailAddress: "new@example.com" },
    });
    await shell(SYNC_CONTAINER_CLAUDE_ACCOUNT_COMMAND, { HOME: home }, "{}");
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ hasCompletedOnboarding: true });
    // A container without the file is left for its entrypoint.
    const empty = path.join(root, "empty-home");
    await fs.mkdir(empty);
    await shell(SYNC_CONTAINER_CLAUDE_ACCOUNT_COMMAND, { HOME: empty }, '{"oauthAccount":{}}');
    await expect(fs.stat(path.join(empty, ".claude.json"))).rejects.toThrow();
  });
});

describe("syncContainerLogin for OpenCode and Pi", () => {
  const piAuth = () => path.join(root, "host-home", ".pi", "agent", "auth.json");
  const opencodeAuth = () => path.join(root, "host-data", "opencode", "auth.json");
  const live = () => Date.now() + 8 * 3600_000;

  function enable(...providers: string[]): void {
    context.storage.loadConfig = async () =>
      ({ global: { enabledAgentPlatforms: ["claude", "codex", ...providers] } }) as never;
    for (const provider of providers) (context.credentialSources as Set<string>).add(provider);
  }

  test("pre-start delivery refreshes an expired handoff after an idle watcher pass", async () => {
    enable("opencode");
    const server = new FakeOpenCode2Server();
    const child = {};
    const startupContext = {
      ...context,
      storage: Object.assign(Object.create(context.storage), {
        readEnvironmentsSnapshot: context.storage.loadEnvironments,
      }),
      runtime: {
        localServers: {
          openCode2: {
            live: () => [
              [
                "host",
                {
                  child,
                  port: Number(new URL(server.baseUrl).port),
                  password: "pw",
                  directory: root,
                },
              ],
            ],
          },
          process: (key: string) => (key === openCode2ServerKey("host") ? child : undefined),
        },
      },
    } as unknown as CommandContext;
    const watcher = new ContainerLoginFileWatcher(startupContext);
    const expired = { type: "oauth", access: "expired", refresh: "host-refresh", expires: 1 };
    try {
      await write(opencodeAuth(), JSON.stringify({ openai: expired }));
      server.credentials.push({
        id: "credential",
        integrationID: "openai",
        active: true,
        label: "test",
        value: { ...expired, access: "renewed", expires: live(), methodID: "chatgpt-browser" },
      });
      environment.status = "stopped";
      expect(await watcher.tick()).toEqual([]);
      expect(JSON.parse(await fs.readFile(opencodeAuth(), "utf8")).openai).toEqual(expired);
      environment.status = "running";
      const fake = fakeRunners(null);
      expect(
        await syncOpenCodeContainerLoginBeforeStart(startupContext, "container-1", fake.runners),
      ).toBe("applied");
      expect(fake.calls.map((call) => call.kind)).toEqual(["pipe"]);
      expect(JSON.parse(fake.calls[0]!.stdin!).logins.openai).toMatchObject({
        access: "renewed",
        refresh: "",
      });
    } finally {
      watcher.stop();
      server.stop();
    }
  });

  test("host login sync mirrors renewed OpenCode credentials into the running 2.x API", async () => {
    enable("opencode");
    const fake = fakeRunners(null);
    const mirrored: string[] = [];
    const runners = {
      ...fake.runners,
      mirrorOpenCode2: async (_id: string, payload: string) => {
        mirrored.push(payload);
      },
    };
    for (const access of ["initial-access", "renewed-access"]) {
      await write(
        opencodeAuth(),
        JSON.stringify({
          openai: { type: "oauth", access, refresh: "never-transfer-refresh", expires: live() },
        }),
      );
      expect(await syncContainerLogin(context, "opencode", "container-1", runners)).toBe("applied");
    }
    expect(mirrored).toHaveLength(2);
    expect(JSON.parse(mirrored[1]!).logins.openai.access).toBe("renewed-access");
    expect(mirrored.join("")).not.toContain("never-transfer-refresh");
    expect(
      await syncContainerLogin(context, "opencode", "container-1", {
        ...runners,
        mirrorOpenCode2: async () => {
          throw new Error("API unavailable");
        },
      }),
    ).toBe("failed");
  });

  test("pipes the host's logins in as an access-only merge", async () => {
    enable("opencode", "pi");
    const expires = live();
    await write(
      piAuth(),
      JSON.stringify({
        anthropic: { type: "oauth", access: "pi-access", refresh: "SENTINEL-PI", expires },
        "github-copilot": { type: "oauth", access: "cop", refresh: "gho", expires: 1 },
        key: { type: "api_key", key: "k" },
      }),
    );
    await write(
      opencodeAuth(),
      JSON.stringify({ xai: { type: "oauth", access: "x", refresh: "SENTINEL-OC", expires } }),
    );
    const fake = fakeRunners(null);
    await syncContainerLogin(context, "pi", "container-1", fake.runners);
    await syncContainerLogin(context, "opencode", "container-1", fake.runners);
    expect(fake.calls.map((call) => call.kind)).toEqual(["pipe", "pipe"]);
    expect(fake.calls[0]!.command).toContain("/home/node/.pi/agent/auth.json");
    expect(JSON.parse(fake.calls[0]!.stdin!)).toEqual({
      logins: {
        anthropic: { type: "oauth", access: "pi-access", refresh: "", expires },
        "github-copilot": { type: "oauth", access: "cop", refresh: "gho", expires: 1 },
        key: { type: "api_key", key: "k" },
      },
      accessOnly: ["anthropic"],
    });
    expect(fake.calls[1]!.command).toContain("/home/node/.local/share/opencode/auth.json");
    expect(JSON.parse(fake.calls[1]!.stdin!).logins.xai.refresh).toBe("");
    expect(fake.calls.map((call) => call.stdin).join("")).not.toContain("SENTINEL");
  });

  test("expired host logins still strip a full copy's refresh token, handing over nothing", async () => {
    enable("opencode", "pi");
    await write(
      piAuth(),
      JSON.stringify({
        anthropic: { type: "oauth", access: "a", refresh: "SENTINEL-PI", expires: 1 },
        key: { type: "device", token: "t" },
      }),
    );
    await write(
      opencodeAuth(),
      JSON.stringify({
        openai: { type: "oauth", access: "o", refresh: "SENTINEL-OC", expires: 1 },
      }),
    );
    const fake = fakeRunners(null);
    await syncContainerLogin(context, "pi", "container-1", fake.runners);
    await syncContainerLogin(context, "opencode", "container-1", fake.runners);
    expect(fake.calls.map((call) => JSON.parse(call.stdin!))).toEqual([
      { logins: {}, accessOnly: ["anthropic"] },
      { logins: {}, accessOnly: ["openai"] },
    ]);
    expect(fake.calls.map((call) => call.stdin).join("")).not.toContain("SENTINEL");

    // Run against a container file holding a full copy from before access-only staging.
    const file = path.join(root, "container", ".pi", "agent", "auth.json");
    await write(
      file,
      JSON.stringify({
        anthropic: { type: "oauth", access: "old", refresh: "SENTINEL-OLD", expires: 1 },
        kimi: { type: "oauth", access: "own", refresh: "own-refresh", expires: 2 },
      }),
    );
    const result = spawnSync("bash", ["-c", buildMergeContainerProviderAuthCommand(file)], {
      input: fake.calls[0]!.stdin!,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      anthropic: { type: "oauth", access: "old", refresh: "", expires: 1 },
      kimi: { type: "oauth", access: "own", refresh: "own-refresh", expires: 2 },
    });
  });

  test("an unauthorized, revoked, keyless or absent login is never pushed", async () => {
    const fake = fakeRunners(null);
    await syncContainerLogin(context, "pi", "container-1", fake.runners);
    await write(piAuth(), JSON.stringify({ key: { type: "api_key", key: "k" } }));
    // Pi is not authorized for this agent-test profile.
    await syncContainerLogin(context, "pi", "container-1", fake.runners);
    enable("pi");
    environment.revokedInputProviders = ["pi"];
    await syncContainerLogin(context, "pi", "container-1", fake.runners);
    environment.revokedInputProviders = [];
    // Nothing usable and no rotating provider to strip.
    await write(piAuth(), JSON.stringify({ future: { type: "device", token: "t" } }));
    await syncContainerLogin(context, "pi", "container-1", fake.runners);
    await write(piAuth(), "not json");
    await syncContainerLogin(context, "pi", "container-1", fake.runners);
    await write(piAuth(), "{}");
    await syncContainerLogin(context, "pi", "container-1", fake.runners);
    expect(fake.calls).toEqual([]);
  });
});

describe("buildMergeContainerProviderAuthCommand", () => {
  function merge(file: string, payload: unknown) {
    return spawnSync("bash", ["-c", buildMergeContainerProviderAuthCommand(file)], {
      input: JSON.stringify(payload),
      encoding: "utf8",
    });
  }

  test("replaces the host's providers, blanks rotating ones and keeps the container's own", async () => {
    const file = path.join(root, "container", ".pi", "agent", "auth.json");
    await write(
      file,
      JSON.stringify({
        // A full copy imported before access-only staging.
        anthropic: { type: "oauth", access: "old", refresh: "SENTINEL-OLD", expires: 1 },
        openai: { type: "oauth", access: "old", refresh: "SENTINEL-STALE", expires: 1 },
        // Signed in inside the container: its own login, not the host's.
        kimi: { type: "oauth", access: "own", refresh: "own-refresh", expires: 2 },
        mine: { type: "api_key", key: "mine" },
      }),
    );
    const result = merge(file, {
      logins: { anthropic: { type: "oauth", access: "new", refresh: "", expires: 3 } },
      accessOnly: ["anthropic", "openai"],
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({
      anthropic: { type: "oauth", access: "new", refresh: "", expires: 3 },
      openai: { type: "oauth", access: "old", refresh: "", expires: 1 },
      kimi: { type: "oauth", access: "own", refresh: "own-refresh", expires: 2 },
      mine: { type: "api_key", key: "mine" },
    });
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(path.dirname(file))).toEqual(["auth.json"]);
    expect(result.stdout + result.stderr).not.toContain("SENTINEL");
  });

  test("strips a Google AI Ultra DPoP key the container's older copy still holds", async () => {
    const file = path.join(root, "container", "dpop", "auth.json");
    const dpopKey = { kty: "EC", crv: "P-256", x: "x", y: "y", d: "SENTINEL-PRIVATE" };
    await write(
      file,
      JSON.stringify({
        // Full copies imported before access-only staging covered these logins.
        "google-ai-ultra": {
          type: "oauth",
          access: "pi",
          refresh: "SENTINEL-PI",
          expires: 1,
          dpopKey,
          dpopNonce: "SENTINEL-NONCE",
        },
        "google-ai-plan": {
          type: "oauth",
          access: "oc",
          refresh: "SENTINEL-OC",
          expires: 1,
          metadata: { sub: "1", dpopKey, dpopNonce: "SENTINEL-NONCE" },
        },
      }),
    );
    const result = merge(file, { logins: {}, accessOnly: ["google-ai-ultra", "google-ai-plan"] });
    expect(result.status).toBe(0);
    const merged = await fs.readFile(file, "utf8");
    expect(JSON.parse(merged)).toEqual({
      "google-ai-ultra": { type: "oauth", access: "pi", refresh: "", expires: 1 },
      "google-ai-plan": {
        type: "oauth",
        access: "oc",
        refresh: "",
        expires: 1,
        metadata: { sub: "1" },
      },
    });
    expect(merged + result.stdout + result.stderr).not.toContain("SENTINEL");
  });

  test("creates a missing file, replaces an unreadable one and never takes a held lock", async () => {
    const file = path.join(root, "container", "opencode", "auth.json");
    expect(merge(file, { logins: { a: { type: "api", key: "k" } }, accessOnly: [] }).status).toBe(
      0,
    );
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ a: { type: "api", key: "k" } });
    await fs.writeFile(file, "not json");
    expect(merge(file, { logins: { b: { type: "api", key: "j" } }, accessOnly: [] }).status).toBe(
      0,
    );
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ b: { type: "api", key: "j" } });

    // A lock is Pi's to judge: its OAuth refresh holds one for up to 30 s with a
    // 15 s heartbeat, so a fresh lock, one 12 s old and an apparently abandoned
    // one all leave the file and the lock alone until the next push.
    await fs.mkdir(`${file}.lock`);
    for (const ageMs of [0, 12_000, 60_000]) {
      const at = new Date(Date.now() - ageMs);
      await fs.utimes(`${file}.lock`, at, at);
      expect(merge(file, { logins: { c: { type: "api", key: "c" } }, accessOnly: [] }).status).toBe(
        75,
      );
      expect(Object.keys(JSON.parse(await fs.readFile(file, "utf8")))).toEqual(["b"]);
      expect((await fs.stat(`${file}.lock`)).isDirectory()).toBe(true);
    }
    await fs.rmdir(`${file}.lock`);
    merge(file, { logins: { c: { type: "api", key: "c" } }, accessOnly: [] });
    expect(Object.keys(JSON.parse(await fs.readFile(file, "utf8")))).toEqual(["b", "c"]);
    await expect(fs.stat(`${file}.lock`)).rejects.toThrow();
  });
});

test("Codex only delivers an access-only snapshot to the same idle, authorised container", async () => {
  environment.status = "running";
  const login = JSON.stringify({
    tokens: { access_token: "fixture-access", refresh_token: "fixture-secret" },
  });
  await write(path.join(root, "host-codex", "auth.json"), login);
  const snapshot = await codexContainerSnapshot(context);
  expect(snapshot?.auth).toContain("fixture-access");
  expect(snapshot?.auth).not.toContain("fixture-secret");
  const fake = fakeRunners(null);
  const deliver = () => deliverCodexContainerLogin(context, environment, snapshot!, fake.runners);
  liveWork = true;
  expect(await deliver()).toBe(false);
  liveWork = false;
  environment.revokedInputProviders = ["codex"];
  expect(await deliver()).toBe(false);
  environment.revokedInputProviders = [];
  expect(fake.calls).toHaveLength(0);
  expect(await deliver()).toBe(true);
  expect(fake.calls.filter(isCredentialPipe)[0]?.stdin).toBe(snapshot!.auth);
  expect(context.runtime.localServers.hasStaleContainerLogin(`codex:${environment.id}`)).toBe(true);
  await addAccounts({ codex: CODEX_ID });
  expect(await deliver()).toBe(false);
});

describe("Codex delivery rechecks its snapshot inside the queue", () => {
  const hostAuth = () => path.join(root, "host-codex", "auth.json");
  const chatgptLogin = (access: string) =>
    JSON.stringify({ tokens: { access_token: access, refresh_token: "fixture-secret" } });

  /** Runners whose drop command reports what the container did. */
  function dropRunners(dropAnswer: "removed" | "kept") {
    const fake = fakeRunners(null);
    const exec = fake.runners.exec;
    fake.runners.exec = async (id, command) => {
      if (command === DROP_IMPORTED_LOGIN_COMMAND.codex) {
        fake.calls.push({ kind: "exec", command });
        return `${dropAnswer}\n`;
      }
      return exec(id, command);
    };
    return fake;
  }

  test("a login replaced while the delivery waited is not installed", async () => {
    environment.status = "running";
    await write(hostAuth(), chatgptLogin("first-access"));
    const snapshot = await codexContainerSnapshot(context);
    // The host CLI rotates its login; the account registry does not change.
    await write(hostAuth(), chatgptLogin("second-access"));
    const fake = fakeRunners(null);
    expect(await deliverCodexContainerLogin(context, environment, snapshot!, fake.runners)).toBe(
      false,
    );
    expect(fake.calls).toHaveLength(0);
    expect(context.runtime.localServers.hasStaleContainerLogin(`codex:${environment.id}`)).toBe(
      false,
    );

    // The next pass takes a fresh snapshot, which delivers the new login.
    const fresh = await codexContainerSnapshot(context);
    expect(await deliverCodexContainerLogin(context, environment, fresh!, fake.runners)).toBe(true);
    expect(fake.calls.filter(isCredentialPipe)[0]?.stdin).toContain("second-access");
  });

  test("a sign-out snapshot does not remove a login delivered after it was taken", async () => {
    environment.status = "running";
    await fs.rm(hostAuth());
    const signedOut = await codexContainerSnapshot(context);
    expect(signedOut?.auth).toBeUndefined();
    await write(hostAuth(), chatgptLogin("signed-in-again"));
    const fake = dropRunners("removed");
    expect(await deliverCodexContainerLogin(context, environment, signedOut!, fake.runners)).toBe(
      false,
    );
    expect(fake.calls).toHaveLength(0);
  });

  test("a sign-in snapshot does not reinstate a login the host signed out of", async () => {
    environment.status = "running";
    await write(hostAuth(), chatgptLogin("old-access"));
    const snapshot = await codexContainerSnapshot(context);
    await fs.rm(hostAuth());
    const fake = fakeRunners(null);
    expect(await deliverCodexContainerLogin(context, environment, snapshot!, fake.runners)).toBe(
      false,
    );
    expect(fake.calls).toHaveLength(0);
  });

  test("an unreadable source leaves the target pending", async () => {
    environment.status = "running";
    await write(hostAuth(), chatgptLogin("access"));
    const snapshot = await codexContainerSnapshot(context);
    await fs.rm(hostAuth());
    await fs.mkdir(hostAuth());
    const fake = fakeRunners(null);
    expect(await deliverCodexContainerLogin(context, environment, snapshot!, fake.runners)).toBe(
      false,
    );
    expect(fake.calls).toHaveLength(0);
  });

  test("a host sign-out drops the imported copy and invalidates the bridge", async () => {
    environment.status = "running";
    await fs.rm(hostAuth());
    const snapshot = await codexContainerSnapshot(context);
    const fake = dropRunners("removed");
    expect(await deliverCodexContainerLogin(context, environment, snapshot!, fake.runners)).toBe(
      true,
    );
    expect(fake.calls.map((call) => call.command)).toEqual([DROP_IMPORTED_LOGIN_COMMAND.codex]);
    expect(context.runtime.localServers.hasStaleContainerLogin(`codex:${environment.id}`)).toBe(
      true,
    );
  });

  test("a container's own login survives a host sign-out and its bridge is left alone", async () => {
    environment.status = "running";
    await fs.rm(hostAuth());
    const snapshot = await codexContainerSnapshot(context);
    const fake = dropRunners("kept");
    expect(await deliverCodexContainerLogin(context, environment, snapshot!, fake.runners)).toBe(
      true,
    );
    expect(fake.calls.filter(isCredentialPipe)).toHaveLength(0);
    expect(context.runtime.localServers.hasStaleContainerLogin(`codex:${environment.id}`)).toBe(
      false,
    );
  });

  test("a renewal in progress finishes before the delivery reads the source", async () => {
    environment.status = "running";
    await write(hostAuth(), chatgptLogin("before-renewal"));
    const snapshot = await codexContainerSnapshot(context);
    let release!: () => void;
    const renewing = context.runtime.accounts.withCodexHome(
      path.join(root, "host-codex"),
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    // Observe the delivery reaching the home's lock, which the renewal holds.
    const accounts = context.runtime.accounts;
    const lock = accounts.withCodexHome.bind(accounts);
    let waiting!: () => void;
    const reachedLock = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    accounts.withCodexHome = (home, run) => {
      waiting();
      return lock(home, run);
    };
    const fake = fakeRunners(null);
    const delivery = deliverCodexContainerLogin(context, environment, snapshot!, fake.runners);
    await reachedLock;
    expect(fake.calls).toHaveLength(0);
    // The renewal persists a rotated login, then releases the home.
    await write(hostAuth(), chatgptLogin("after-renewal"));
    release();
    await renewing;
    expect(await delivery).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });
});

test("reconciliation renews an expired Codex login before the bridge launches on it", async () => {
  const expired = `h.${Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")}.s`;
  const renewed = `h.${Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }),
  ).toString("base64url")}.s`;
  const refreshed: string[] = [];
  context.runtime = new BackendRuntime({
    emit: () => undefined,
    accounts: {
      localCodexLoginRefresher: async (home) => {
        refreshed.push(home);
        const file = path.join(home, "auth.json");
        const login = JSON.parse(await fs.readFile(file, "utf8"));
        if (login.tokens?.access_token === expired)
          await fs.writeFile(
            file,
            JSON.stringify({ tokens: { access_token: renewed, refresh_token: "rotated" } }),
          );
      },
    },
  });
  runtimes.push(context.runtime);
  const revision = await stage();
  await addAccounts({ codex: CODEX_ID });
  await write(
    path.join(accountHome("codex", CODEX_ID), "auth.json"),
    JSON.stringify({ tokens: { access_token: expired, refresh_token: "old" } }),
  );
  const fake = fakeRunners(revision);
  await reconcileContainerAgentAccount(
    context,
    "container-1",
    "codex",
    { isRunning: async () => true, stop: async () => undefined },
    fake.runners,
  );

  // The live file the next bridge reads already holds the renewed token.
  const piped = fake.calls.find(isCredentialPipe);
  expect(JSON.parse(piped!.stdin!).tokens.access_token).toBe(renewed);
  expect(fake.calls.some((call) => call.command.includes("rm -f /home/node/.codex"))).toBe(false);
  expect(refreshed[0]).toBe(accountHome("codex", CODEX_ID));
  // Staging records the same snapshot the container received.
  expect(await fs.readFile(staged(revision, "codex-home/auth.json"), "utf8")).toBe(piped!.stdin!);
  expect(fake.markers.get("/tmp/orkestrator-codex-account")).toBe(CODEX_ID);
});
