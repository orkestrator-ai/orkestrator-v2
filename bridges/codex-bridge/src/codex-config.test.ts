import { AGENT_GOAL_TOOL_NAMES } from "@orkestrator/protocol/native-agent-goal";
import { AGENT_SUBORK_TOOL_NAMES } from "@orkestrator/protocol/suborks";
import { AGENT_AUTO_PIPELINE_TOOL_NAMES } from "@orkestrator/protocol/auto-pipeline-tool";
import { AGENT_MACHINE_TOOL_NAMES } from "@orkestrator/protocol/machine-load";
import { KEY_INFORMATION_TOOL_NAMES } from "@orkestrator/protocol/build-pipeline-key-information";
import { AGENT_MAIL_TOOL_NAMES } from "@orkestrator/protocol/agent-mail";
import { ARTIFACT_TOOL_NAMES } from "@orkestrator/protocol/transcript-artifacts";
import { RICH_INTERACTION_TOOL_NAMES } from "@orkestrator/protocol/rich-interaction-tools";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COORDINATOR_CODEX_USER_SKILLS_DIR_ENV } from "@orkestrator/protocol/coordinator";
import {
  COORDINATOR_RESEARCH_MCP_ENV,
  COORDINATOR_WEB_RESEARCH_ENV,
} from "@orkestrator/protocol/coordinator-web-research";
import {
  BRIDGE_ATTACHMENT_ROOT_ENV,
  CODEX_COORDINATOR_SHELL_EXCLUDE,
  CODEX_MAX_CONCURRENT_THREADS_ENV,
  CODEX_SESSION_SHELL_EXCLUDE,
  CODEX_TOOL_HISTORY_FEATURES_OFF,
  DEFAULT_CODEX_MAX_CONCURRENT_THREADS,
  MAX_CODEX_CONCURRENT_THREADS,
  MAX_CODEX_DISABLED_SKILLS,
  ORKESTRATOR_AGENT_MCP_TOKEN_ENV,
  ORKESTRATOR_AGENT_MCP_URL_ENV,
  codexAppServerConfigOverrides,
  codexCoordinatorPolicy,
  codexCoordinatorSkillExtraRoots,
  codexCoordinatorSkillReadRoots,
  codexCoordinatorTmpDenials,
  codexLoadsProjectSkills,
  codexHostedNetworkLockGaps,
  codexToolHistoryGaps,
  codexNetworkDeniedConfig,
  codexNetworkDeniedSearchMode,
  codexProjectSkillsConfig,
  codexProjectTrustConfig,
  codexRequestUserInputConfig,
  codexReadOnlyTurnPolicy,
  resolveCodexMaxConcurrentThreads,
} from "./codex-config.js";

/** A fully configured coordinator launch: the only shape that hardens Codex. */
const COORDINATOR_ENV = {
  CODEX_BRIDGE_EXECUTION_POLICY: "coordinator-read-only",
  CODEX_BRIDGE_PERMISSION_PROFILE: "coordinator-conversation-1",
  CODEX_BRIDGE_READABLE_RUNTIME_ROOT: "/opt/orkestrator/codex",
  CWD: "/projects/example",
} as const;

const originalConfiguredLimit = process.env[CODEX_MAX_CONCURRENT_THREADS_ENV];
const originalAgentMcpUrl = process.env[ORKESTRATOR_AGENT_MCP_URL_ENV];
const originalAgentMcpToken = process.env[ORKESTRATOR_AGENT_MCP_TOKEN_ENV];

afterEach(() => {
  if (originalConfiguredLimit === undefined) {
    delete process.env[CODEX_MAX_CONCURRENT_THREADS_ENV];
  } else {
    process.env[CODEX_MAX_CONCURRENT_THREADS_ENV] = originalConfiguredLimit;
  }
  if (originalAgentMcpUrl === undefined) {
    delete process.env[ORKESTRATOR_AGENT_MCP_URL_ENV];
  } else {
    process.env[ORKESTRATOR_AGENT_MCP_URL_ENV] = originalAgentMcpUrl;
  }
  if (originalAgentMcpToken === undefined) {
    delete process.env[ORKESTRATOR_AGENT_MCP_TOKEN_ENV];
  } else {
    process.env[ORKESTRATOR_AGENT_MCP_TOKEN_ENV] = originalAgentMcpToken;
  }
});

describe("Codex app-server configuration", () => {
  test("defaults the concurrent spawned-thread limit to five", () => {
    expect(resolveCodexMaxConcurrentThreads(undefined)).toBe(5);
    expect(codexAppServerConfigOverrides({})).toEqual({
      "agents.max_concurrent_threads_per_session": "5",
      "features.multi_agent_v2.max_concurrent_threads_per_session": "6",
      // Tools stay out of thread history, on every bridge (codex 0.164), and
      // on every model route (codex 0.169).
      "features.incremental_tools": "false",
      "features.incremental_tools_legacy": "false",
      "features.incremental_tools_legacy_gcp": "false",
      // No goal tools: Orkestrator has no goal surface (codex 0.166).
      "features.goals": "false",
      // Every session's commands lose the bridge-control credentials (M13).
      "shell_environment_policy.exclude": JSON.stringify(CODEX_SESSION_SHELL_EXCLUDE),
    });
    // Native sessions must inherit Codex's default (flag off) so 2025-era
    // HTTP MCP servers such as Paper.design can complete initialize.
    expect(codexAppServerConfigOverrides({})["features.mcp_2026_07_28"]).toBeUndefined();
  });

  test("makes the child limit authoritative in legacy and root-inclusive V2 config", () => {
    expect(
      codexAppServerConfigOverrides({
        [CODEX_MAX_CONCURRENT_THREADS_ENV]: "8",
      }),
    ).toEqual({
      "agents.max_concurrent_threads_per_session": "8",
      "features.multi_agent_v2.max_concurrent_threads_per_session": "9",
      "features.incremental_tools": "false",
      "features.incremental_tools_legacy": "false",
      "features.incremental_tools_legacy_gcp": "false",
      "features.goals": "false",
      "shell_environment_policy.exclude": JSON.stringify(CODEX_SESSION_SHELL_EXCLUDE),
    });
  });

  test("uses process.env when no explicit environment is supplied", () => {
    process.env[CODEX_MAX_CONCURRENT_THREADS_ENV] = " 12 ";

    expect(codexAppServerConfigOverrides()).toMatchObject({
      "agents.max_concurrent_threads_per_session": "12",
      "features.multi_agent_v2.max_concurrent_threads_per_session": "13",
    });
  });

  test("injects the scoped agent MCP server without putting its token in argv", () => {
    const overrides = codexAppServerConfigOverrides({
      [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://host.docker.internal:4567/mcp",
      [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
    });

    expect(overrides).toMatchObject({
      "mcp_servers.orkestrator.url": '"http://host.docker.internal:4567/mcp"',
      "mcp_servers.orkestrator.bearer_token_env_var": `"${ORKESTRATOR_AGENT_MCP_TOKEN_ENV}"`,
      "mcp_servers.orkestrator.required": "false",
      "mcp_servers.orkestrator.startup_timeout_sec": "15",
    });
    expect(overrides["mcp_servers.orkestrator.default_tools_approval_mode"]).toBeUndefined();
    expect(JSON.stringify(overrides)).not.toContain("project-secret");
  });

  // Codex refuses an MCP tool that is not annotated read-only when the thread
  // runs `approvalPolicy: "never"` without full disk write, which is exactly a
  // coordinator. Losing this key does not degrade delegation, it removes it:
  // `launch_environment` fails before the backend ever sees the request.
  test("keeps mutating control tools dispatchable under a read-only coordinator", () => {
    const overrides = codexAppServerConfigOverrides({
      ...COORDINATOR_ENV,
      [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://127.0.0.1:4567/mcp",
      [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
    });

    expect(overrides["mcp_servers.orkestrator.default_tools_approval_mode"]).toBe('"approve"');
    // Approving the backend's control surface must not have relaxed the
    // enforcement that makes the checkout itself read-only.
    expect(overrides["permissions.coordinator-conversation-1.network.enabled"]).toBe("false");
    expect(overrides["permissions.coordinator-conversation-1.filesystem"]).not.toContain('"write"');
  });

  // Security report M13: before this, only a coordinator scrubbed its
  // commands' environment, so an ordinary worker's shell inherited the bridge
  // token and the environment-wide agent MCP credential.
  test("keeps bridge-control credentials out of every session's commands", () => {
    const overrides = codexAppServerConfigOverrides({
      [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://127.0.0.1:4567/mcp",
      [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
      CODEX_BRIDGE_TOKEN: "bridge-secret",
    });
    const exclude = JSON.parse(overrides["shell_environment_policy.exclude"]!) as string[];

    expect(exclude).toEqual(
      expect.arrayContaining([
        "CODEX_BRIDGE_TOKEN",
        "*_BRIDGE_TOKEN",
        ORKESTRATOR_AGENT_MCP_TOKEN_ENV,
        ORKESTRATOR_AGENT_MCP_URL_ENV,
        "CODEX_API_KEY",
      ]),
    );
    // A worker keeps Codex's default inheritance, so the managed GitHub
    // credential and the project's own variables still reach its commands.
    expect(overrides["shell_environment_policy.inherit"]).toBeUndefined();
    expect(overrides["shell_environment_policy.ignore_default_excludes"]).toBeUndefined();
    for (const family of ["*_TOKEN", "*_KEY", "*_SECRET", "GH_TOKEN", "GITHUB_TOKEN"]) {
      expect(exclude).not.toContain(family);
    }
    // The MCP server still authenticates from app-server's own environment.
    expect(overrides["mcp_servers.orkestrator.bearer_token_env_var"]).toBe(
      `"${ORKESTRATOR_AGENT_MCP_TOKEN_ENV}"`,
    );
    expect(JSON.stringify(overrides)).not.toContain("project-secret");
    expect(JSON.stringify(overrides)).not.toContain("bridge-secret");
  });

  test("a coordinator's exclusions include every session's", () => {
    const exclude = JSON.parse(
      codexAppServerConfigOverrides(COORDINATOR_ENV)["shell_environment_policy.exclude"]!,
    ) as string[];
    expect(exclude).toEqual([...CODEX_COORDINATOR_SHELL_EXCLUDE]);
    expect(exclude).toEqual(expect.arrayContaining([...CODEX_SESSION_SHELL_EXCLUDE]));
    expect(new Set(exclude).size).toBe(exclude.length);
  });

  test("keeps coordinator credentials out of model-created execution environments", () => {
    const overrides = codexAppServerConfigOverrides({
      CODEX_BRIDGE_EXECUTION_POLICY: "coordinator-read-only",
      CODEX_BRIDGE_PERMISSION_PROFILE: "coordinator-conversation-1",
      CODEX_BRIDGE_READABLE_RUNTIME_ROOT: "/opt/orkestrator/codex",
      CWD: "/projects/example",
      [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://127.0.0.1:4567/mcp",
      [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
    });

    expect(overrides).toMatchObject({
      default_permissions: '"coordinator-conversation-1"',
      "permissions.coordinator-conversation-1.network.enabled": "false",
      'projects."/projects/example".trust_level': '"untrusted"',
      "features.apps": "false",
      "features.hooks": "false",
      "features.plugins": "false",
      "features.workspace_dependencies": "false",
      "shell_environment_policy.inherit": '"core"',
      "shell_environment_policy.ignore_default_excludes": "false",
    });
    expect(JSON.parse(overrides["shell_environment_policy.exclude"]!)).toEqual(
      expect.arrayContaining([
        "*_TOKEN",
        "CODEX_HOME",
        "CODEX_BRIDGE_TOKEN",
        "CODEX_BRIDGE_PERMISSION_PROFILE",
        "CODEX_BRIDGE_READABLE_RUNTIME_ROOT",
        ORKESTRATOR_AGENT_MCP_TOKEN_ENV,
      ]),
    );
    expect(overrides["permissions.coordinator-conversation-1.filesystem"]).toContain(
      '":root" = "deny"',
    );
    expect(overrides["permissions.coordinator-conversation-1.filesystem"]).toContain(
      '"/opt/orkestrator/codex" = "read"',
    );
    expect(JSON.stringify(overrides)).not.toContain("project-secret");
  });

  test("points a coordinator's Git at empty settings, and no other session's", () => {
    const overrides = codexAppServerConfigOverrides(COORDINATOR_ENV);
    expect(overrides).toMatchObject({
      "shell_environment_policy.set.GIT_CONFIG_GLOBAL": '"/dev/null"',
      "shell_environment_policy.set.GIT_CONFIG_NOSYSTEM": '"1"',
    });
    // It replaces reading the user's file; it does not grant it.
    expect(overrides["permissions.coordinator-conversation-1.filesystem"]).not.toContain(
      ".gitconfig",
    );
    expect(Object.keys(codexAppServerConfigOverrides({})).join()).not.toContain("GIT_CONFIG");
  });

  const GIT_FOLDER = "/Applications/Xcode.app/Contents/Developer/usr/bin";

  test("puts the developer tools' Git first for a coordinator on macOS", () => {
    const env = { ...COORDINATOR_ENV, PATH: "/usr/bin:/bin" };
    const plain = codexAppServerConfigOverrides(env, "darwin");
    const found = codexAppServerConfigOverrides(env, "darwin", {
      directory: GIT_FOLDER,
      launcher: false,
    });
    // Nothing else changes, the permission profile included.
    expect(found).toEqual({
      ...plain,
      "shell_environment_policy.set.PATH": `"${GIT_FOLDER}:/usr/bin:/bin"`,
      allow_login_shell: "false",
    });
    // Without developer tools, PATH and the login shell stay Codex's own.
    expect(plain["shell_environment_policy.set.PATH"]).toBeUndefined();
    expect(plain.allow_login_shell).toBeUndefined();

    const launched = codexAppServerConfigOverrides(env, "darwin", {
      directory: "/data/launcher",
      launcher: true,
    });
    expect(launched).toMatchObject({
      "shell_environment_policy.set.PATH": '"/data/launcher:/usr/bin:/bin"',
      "shell_environment_policy.set.GIT_ATTR_NOSYSTEM": '"1"',
    });
    const withoutPath = codexAppServerConfigOverrides(COORDINATOR_ENV, "darwin", {
      directory: GIT_FOLDER,
      launcher: false,
    });
    expect(withoutPath["shell_environment_policy.set.PATH"]).toBe(
      `"${GIT_FOLDER}:/usr/bin:/bin:/usr/sbin:/sbin"`,
    );
  });

  test("keeps a PATH the configuration excludes out of a coordinator's commands", async () => {
    const home = await mkdtemp(join(tmpdir(), "codex-path-exclude-"));
    const env = { ...COORDINATOR_ENV, CODEX_HOME: home, PATH: "/private-sentinel/bin:/usr/bin" };
    const pathFor = async (pattern: string) => {
      await writeFile(
        join(home, "config.toml"),
        `[shell_environment_policy]\nexclude = [${JSON.stringify(pattern)}]\n`,
      );
      return codexAppServerConfigOverrides(env, "darwin", {
        directory: GIT_FOLDER,
        launcher: false,
      })["shell_environment_policy.set.PATH"];
    };
    try {
      for (const pattern of ["PATH", "path", "PA*", "*", "?ATH"]) {
        expect(await pathFor(pattern)).toBe(`"${GIT_FOLDER}:/usr/bin:/bin:/usr/sbin:/sbin"`);
      }
      // These cover other variables only: a pattern names the whole variable.
      for (const pattern of ["PAT", "*_PATH", "P.*", "PATH?", "[P]ATH"]) {
        expect(await pathFor(pattern)).toBe(`"${GIT_FOLDER}:/private-sentinel/bin:/usr/bin"`);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("hides the user's ignore and attributes files from a coordinator's Git, and not the repository's", async () => {
    const overrides = codexAppServerConfigOverrides(COORDINATOR_ENV, "darwin");
    const prefix = "shell_environment_policy.set.";
    const set = Object.fromEntries(
      Object.entries(overrides)
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => [key.slice(prefix.length), JSON.parse(value) as string]),
    );
    expect(set).toEqual({
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      XDG_CONFIG_HOME: "/dev/null",
    });

    const root = await realpath(await mkdtemp(join(tmpdir(), "codex-git-settings-")));
    try {
      const home = join(root, "home");
      const repository = join(root, "repository");
      await mkdir(join(home, ".config", "git"), { recursive: true });
      await mkdir(repository);
      await writeFile(join(home, ".config", "git", "ignore"), "user-ignored.txt\n");
      await writeFile(join(home, ".config", "git", "attributes"), "* user-attribute\n");
      await writeFile(join(repository, "user-ignored.txt"), "");
      await writeFile(join(repository, "repository-ignored.txt"), "");
      await writeFile(join(repository, "ignore"), "repository-ignored.txt\n");
      await writeFile(join(repository, "attributes"), "* repository-attribute\n");
      const git = (...args: string[]) => {
        const run = Bun.spawnSync(["git", "-C", repository, ...args], {
          env: { PATH: process.env.PATH, HOME: home, ...set },
        });
        expect(run.stderr.toString()).toBe("");
        expect(run.exitCode).toBe(0);
        return run.stdout.toString();
      };
      git("init", "--quiet", "--initial-branch=main");
      expect(git("status", "--short")).toContain("user-ignored.txt");
      expect(git("check-attr", "-a", "ignore")).toBe("");

      git("config", "core.excludesFile", join(repository, "ignore"));
      git("config", "core.attributesFile", join(repository, "attributes"));
      const status = git("status", "--short");
      expect(status).toContain("user-ignored.txt");
      expect(status).not.toContain("repository-ignored.txt");
      expect(git("check-attr", "-a", "ignore")).toBe("ignore: repository-attribute: set\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("changes nothing about Git on Linux, or for a session that is no coordinator", () => {
    const git = { directory: GIT_FOLDER, launcher: true };
    const set = (overrides: Record<string, string>) =>
      Object.keys(overrides).filter((key) => key.startsWith("shell_environment_policy.set."));
    const linux = codexAppServerConfigOverrides(COORDINATOR_ENV, "linux", git);
    expect(set(linux)).toEqual([
      "shell_environment_policy.set.GIT_CONFIG_GLOBAL",
      "shell_environment_policy.set.GIT_CONFIG_NOSYSTEM",
    ]);
    expect(linux.allow_login_shell).toBeUndefined();
    const worker = codexAppServerConfigOverrides({}, "darwin", git);
    expect(set(worker)).toEqual([]);
    expect(worker.allow_login_shell).toBeUndefined();
  });

  test("grants read on the conversation's attachment directory, and only when one is named", () => {
    // A coordinator's attachments are staged outside the checkout, so without
    // this grant a pasted image resolves to a path the profile denies.
    const withAttachments = codexAppServerConfigOverrides({
      ...COORDINATOR_ENV,
      [BRIDGE_ATTACHMENT_ROOT_ENV]: "/data/coordinator-attachments/c1/conv1",
    });
    expect(withAttachments["permissions.coordinator-conversation-1.filesystem"]).toContain(
      '"/data/coordinator-attachments/c1/conv1" = "read"',
    );
    expect(withAttachments["permissions.coordinator-conversation-1.filesystem"]).not.toContain(
      '"write"',
    );

    // A relative value is launcher misconfiguration, not a root: Codex would
    // resolve it against its own working directory.
    const relative = codexAppServerConfigOverrides({
      ...COORDINATOR_ENV,
      [BRIDGE_ATTACHMENT_ROOT_ENV]: "attachments",
    });
    expect(relative["permissions.coordinator-conversation-1.filesystem"]).not.toContain(
      "attachments",
    );
    expect(
      codexAppServerConfigOverrides(COORDINATOR_ENV)[
        "permissions.coordinator-conversation-1.filesystem"
      ],
    ).toBe(relative["permissions.coordinator-conversation-1.filesystem"]);
  });

  test("the home coordinator grants only its fixed private directory, never a resumed workspace", () => {
    const env = {
      ...COORDINATOR_ENV,
      ORKESTRATOR_HOME_COORDINATOR: "1",
      CWD: "/private/workspace",
    };
    const profile =
      codexAppServerConfigOverrides(env)["permissions.coordinator-conversation-1.filesystem"];
    expect(profile).toContain('"/private/workspace" = "read"');
    expect(profile).not.toContain(":workspace_roots");
    expect(codexCoordinatorSkillReadRoots(env)).toEqual([]);
    expect(codexCoordinatorSkillExtraRoots(env)).toEqual([]);
  });

  test("leaves the code-mode host enabled so coordinator tool calls can dispatch", () => {
    const overrides = codexAppServerConfigOverrides(COORDINATOR_ENV);

    // Every catalogued model is `tool_mode = "code_mode_only"`, so disabling the
    // host fails every tool call with "code-mode host is disabled" rather than
    // narrowing the coordinator to inspection. Read-only enforcement is the
    // permission profile's job.
    expect(overrides["features.code_mode_host"]).toBeUndefined();
    expect(overrides["permissions.coordinator-conversation-1.network.enabled"]).toBe("false");
    expect(overrides["permissions.coordinator-conversation-1.filesystem"]).toContain(
      '":workspace_roots" = { "." = "read" }',
    );
  });

  // The code-mode host executes model-authored TypeScript in its own process and
  // delegates every tool call back to `codex_core::tools::router`, so these
  // overrides — not the host toggle — are the coordinator's whole security
  // boundary. Enabling code mode was only safe because they hold, and the
  // coordinator runs on the host machine rather than behind a container, so
  // nothing catches it if one is dropped. Pin them together: any change that
  // leaves the host enabled while weakening one of them must fail here.
  test("cannot enable code mode without the full read-only enforcement set", () => {
    const overrides = codexAppServerConfigOverrides(COORDINATOR_ENV);
    const filesystem = overrides["permissions.coordinator-conversation-1.filesystem"]!;

    expect(overrides["features.code_mode_host"]).toBeUndefined();

    // 1. Tool calls resolve under the coordinator's profile, not Codex defaults.
    expect(overrides.default_permissions).toBe('"coordinator-conversation-1"');
    // 2. Read-only, deny-by-default, and no write grant anywhere in the profile.
    expect(filesystem).toContain('":root" = "deny"');
    expect(filesystem).toContain('":tmpdir" = "deny"');
    expect(filesystem).toContain('":slash_tmp" = "deny"');
    expect(filesystem).toContain('":workspace_roots" = { "." = "read" }');
    expect(filesystem).not.toContain('"write"');
    // 3. No network egress from delegated tool calls, and no hosted web search,
    //    which reaches the internet from OpenAI's servers and so is untouched
    //    by the profile's network switch.
    expect(overrides["permissions.coordinator-conversation-1.network.enabled"]).toBe("false");
    expect(overrides.web_search).toBe('"disabled"');
    expect(overrides["features.standalone_web_search"]).toBe("false");
    // 4. The checkout stays data, so repository-local config/hooks cannot run.
    expect(overrides['projects."/projects/example".trust_level']).toBe('"untrusted"');
    // 5. Credentials are excluded from model-created execution environments.
    expect(overrides["shell_environment_policy.inherit"]).toBe('"core"');
    expect(overrides["shell_environment_policy.ignore_default_excludes"]).toBe("false");
    expect(JSON.parse(overrides["shell_environment_policy.exclude"]!)).toEqual(
      expect.arrayContaining(["*_KEY", "*_SECRET", "*_TOKEN", ORKESTRATOR_AGENT_MCP_TOKEN_ENV]),
    );
  });

  // Codex's bubblewrap cannot mask a denied directory inside another, and
  // mounts a denial over any grant inside it (`codexCoordinatorTmpDenials`).
  test("leaves out only the temporary-directory denials Linux cannot apply", () => {
    const filesystem = (env: Record<string, string>, platform: NodeJS.Platform) =>
      codexAppServerConfigOverrides({ ...COORDINATOR_ENV, ...env }, platform)[
        "permissions.coordinator-conversation-1.filesystem"
      ]!;
    const both = filesystem({ TMPDIR: "/tmp/user/1000" }, "darwin");
    expect(both).toContain('":tmpdir" = "deny"');
    expect(both).toContain('":slash_tmp" = "deny"');
    expect(filesystem({ TMPDIR: "/var/tmp/user" }, "linux")).toBe(
      filesystem({ TMPDIR: "/var/tmp/user" }, "darwin"),
    );

    const nested = filesystem({ TMPDIR: "/tmp/user/1000" }, "linux");
    expect(nested).not.toContain('":tmpdir"');
    expect(nested).toContain('":slash_tmp" = "deny"');
    expect(nested).toContain('":root" = "deny"');

    const checkout = filesystem({ CWD: "/tmp/checkout" }, "linux");
    expect(checkout).not.toContain('":slash_tmp"');
    expect(checkout).toContain('":tmpdir" = "deny"');
    expect(checkout).toContain('":root" = "deny"');
    expect(checkout).not.toContain('"write"');
  });

  test("keeps every temporary-directory denial Codex can apply", () => {
    const denials = (tmpdir: string | undefined, readRoots: string[], platform = "linux") =>
      codexCoordinatorTmpDenials({
        tmpdir,
        readRoots,
        platform: platform as NodeJS.Platform,
      });
    const project = ["/home/user/project", "/opt/codex"];

    expect(denials(undefined, project)).toEqual({ tmpdir: true, slashTmp: true });
    expect(denials("relative/tmp", project)).toEqual({ tmpdir: true, slashTmp: true });
    // One path, one mask.
    expect(denials("/tmp", project)).toEqual({ tmpdir: true, slashTmp: true });
    expect(denials("/tmp/", project)).toEqual({ tmpdir: true, slashTmp: true });
    // A sibling of `/tmp` is not inside it.
    expect(denials("/tmpfs/user", ["/tmpx/project"])).toEqual({ tmpdir: true, slashTmp: true });

    expect(denials("/tmp/user/1000", project)).toEqual({ tmpdir: false, slashTmp: true });
    expect(denials("/tmp/./user", project)).toEqual({ tmpdir: false, slashTmp: true });
    expect(denials("/var/tmp/user", ["/var/tmp/user/project"])).toEqual({
      tmpdir: false,
      slashTmp: true,
    });
    expect(denials(undefined, ["/tmp/project"])).toEqual({ tmpdir: true, slashTmp: false });
    // Without the `/tmp` mask a `TMPDIR` inside it masks cleanly, unless a
    // grant sits inside it too.
    expect(denials("/tmp/user", ["/tmp/project"])).toEqual({ tmpdir: true, slashTmp: false });
    expect(denials("/tmp/user", ["/tmp/user/project"])).toEqual({
      tmpdir: false,
      slashTmp: false,
    });
    expect(denials("/tmp/user/1000", ["/tmp/project"], "darwin")).toEqual({
      tmpdir: true,
      slashTmp: true,
    });
  });

  // `code_mode_host` was removed from this list on purpose. Removing any other
  // entry re-opens a capability — browser control, plugins, hooks — that the
  // code-mode host can now reach through a delegated tool call.
  test("keeps every other risky feature disabled for a coordinator", () => {
    const overrides = codexAppServerConfigOverrides(COORDINATOR_ENV);

    for (const feature of [
      "apps",
      "browser_use",
      "browser_use_external",
      "browser_use_full_cdp_access",
      "computer_use",
      "hooks",
      "image_generation",
      "in_app_browser",
      "plugin_sharing",
      "plugins",
      "remote_plugin",
      "skill_mcp_dependency_install",
      "tool_call_mcp_elicitation",
      "tool_suggest",
      "workspace_dependencies",
    ]) {
      expect(overrides[`features.${feature}`]).toBe("false");
    }
  });

  test("turns hosted web search off for a coordinator in the TOML form -c expects", () => {
    // No research setting from the launcher is the same as `off`.
    const overrides = codexAppServerConfigOverrides(COORDINATOR_ENV);
    // Each value is parsed as TOML by `codex -c key=value`; a bare `disabled`
    // would not parse as a string and app-server would refuse to start.
    expect(overrides.web_search).toBe('"disabled"');
    expect(overrides["features.standalone_web_search"]).toBe("false");
    // Naming the deprecated switches would only add a deprecation notice to
    // every thread: `web_search` already wins over them.
    expect(overrides["features.web_search_request"]).toBeUndefined();
    expect(overrides["features.web_search_cached"]).toBeUndefined();
  });

  test("a research setting gives a coordinator cached search, never live", () => {
    for (const mode of ["search", "search-and-mcp"]) {
      const overrides = codexAppServerConfigOverrides({
        ...COORDINATOR_ENV,
        [COORDINATOR_WEB_RESEARCH_ENV]: mode,
      });
      expect(overrides.web_search).toBe('"cached"');
      expect(overrides["features.standalone_web_search"]).toBe("false");
    }
    // An unknown value is not a mode, so search stays off.
    expect(
      codexAppServerConfigOverrides({ ...COORDINATOR_ENV, [COORDINATOR_WEB_RESEARCH_ENV]: "live" })
        .web_search,
    ).toBe('"disabled"');
  });

  test("adds the launcher's research servers to a coordinator, approved and optional", () => {
    const env = {
      ...COORDINATOR_ENV,
      [COORDINATOR_WEB_RESEARCH_ENV]: "search-and-mcp",
      [COORDINATOR_RESEARCH_MCP_ENV]: JSON.stringify([
        { name: "context7", url: "https://mcp.context7.com/mcp" },
        // Refused: a local endpoint, a reserved name, and a non-https URL.
        { name: "local", url: "http://127.0.0.1:9000/mcp" },
        { name: "orkestrator", url: "https://example.com/mcp" },
      ]),
    };
    const overrides = codexAppServerConfigOverrides(env);
    expect(overrides["mcp_servers.context7.url"]).toBe('"https://mcp.context7.com/mcp"');
    expect(overrides["mcp_servers.context7.required"]).toBe("false");
    expect(overrides["mcp_servers.context7.default_tools_approval_mode"]).toBe('"approve"');
    expect(Object.keys(overrides).filter((key) => key.startsWith("mcp_servers."))).toEqual(
      Object.keys(overrides).filter((key) => key.startsWith("mcp_servers.context7.")),
    );

    // Search alone loads no servers, whatever the list says.
    const searchOnly = codexAppServerConfigOverrides({
      ...env,
      [COORDINATOR_WEB_RESEARCH_ENV]: "search",
    });
    expect(Object.keys(searchOnly).some((key) => key.startsWith("mcp_servers.context7"))).toBe(
      false,
    );
    // And an ordinary bridge never loads them.
    const worker = codexAppServerConfigOverrides({
      CWD: "/projects/example",
      [COORDINATOR_WEB_RESEARCH_ENV]: "search-and-mcp",
      [COORDINATOR_RESEARCH_MCP_ENV]: env[COORDINATOR_RESEARCH_MCP_ENV],
    });
    expect(Object.keys(worker).some((key) => key.startsWith("mcp_servers.context7"))).toBe(false);
  });

  test("a network-denied thread searches only from the cache, and only when allowed", () => {
    const denied = { ...codexCoordinatorPolicy({}) };
    expect(codexNetworkDeniedSearchMode(denied)).toBe("disabled");
    expect(codexNetworkDeniedConfig(denied)).toEqual({
      web_search: "disabled",
      "features.standalone_web_search": false,
    });
    const research = codexCoordinatorPolicy({ [COORDINATOR_WEB_RESEARCH_ENV]: "search" });
    expect(codexNetworkDeniedSearchMode(research)).toBe("cached");
    expect(codexNetworkDeniedConfig(research)).toEqual({
      web_search: "cached",
      "features.standalone_web_search": false,
    });
    // A policy that does not deny the network leaves Codex's own choice alone.
    expect(
      codexNetworkDeniedConfig({
        id: "interactive-container",
        sandbox: "container",
        approvals: "auto-approve",
        projectResources: true,
        networkAccess: "restricted",
      }),
    ).toEqual({});
  });

  test("a read-only turn denies the network and drops a search exception", () => {
    const host = {
      id: "interactive-host",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: true,
      networkAccess: "full",
    } as const;
    const turn = codexReadOnlyTurnPolicy(host);
    expect(turn).toEqual({ ...host, capabilityPolicy: { deny: ["network"] } });
    expect(codexNetworkDeniedConfig(turn)).toEqual({
      web_search: "disabled",
      "features.standalone_web_search": false,
    });
    // Existing denials are kept; an exception without the denial it carves
    // out of never turns search back on.
    expect(
      codexReadOnlyTurnPolicy({
        ...host,
        capabilityPolicy: { deny: ["file.write"], allow: ["web.search"] },
      }).capabilityPolicy,
    ).toEqual({ deny: ["file.write", "network"] });
    // A session restored without a policy still loses search.
    expect(codexNetworkDeniedSearchMode(codexReadOnlyTurnPolicy(undefined))).toBe("disabled");
    // A coordinator keeps the research mode its process configuration holds.
    const research = codexCoordinatorPolicy({ [COORDINATOR_WEB_RESEARCH_ENV]: "search" });
    expect(codexReadOnlyTurnPolicy(research)).toBe(research);
    expect(codexNetworkDeniedSearchMode(codexReadOnlyTurnPolicy(research))).toBe("cached");
  });

  test("reads the hosted web search mode back from an effective configuration", () => {
    const off = CODEX_TOOL_HISTORY_FEATURES_OFF;
    expect(
      codexHostedNetworkLockGaps({
        web_search: "disabled",
        features: { standalone_web_search: false, ...off },
      }),
    ).toEqual([]);
    expect(codexHostedNetworkLockGaps({ web_search: "disabled", features: off })).toEqual([]);
    expect(codexHostedNetworkLockGaps({ web_search: "cached", features: off }, "cached")).toEqual(
      [],
    );
    // No setting leaves the mode to Codex, which is not a confirmation.
    expect(codexHostedNetworkLockGaps({ web_search: null, features: off })).toEqual([
      'web_search is null, not "disabled"',
    ]);
    expect(codexHostedNetworkLockGaps({ web_search: "cached", features: off })).toEqual([
      'web_search is "cached", not "disabled"',
    ]);
    // `live` opens any URL the model names; it never passes.
    expect(codexHostedNetworkLockGaps({ web_search: "live", features: off }, "cached")).toEqual([
      'web_search is "live", not "cached"',
    ]);
    expect(
      codexHostedNetworkLockGaps({
        web_search: "disabled",
        features: { standalone_web_search: true, ...off },
      }),
    ).toEqual(["features.standalone_web_search is on"]);
    // Tools declared into history would outlive the mode (codex 0.164).
    expect(codexHostedNetworkLockGaps({ web_search: "disabled" })).toEqual([
      "features.incremental_tools is null, not false",
      "features.incremental_tools_legacy is null, not false",
      "features.incremental_tools_legacy_gcp is null, not false",
    ]);
    expect(codexToolHistoryGaps({ features: { ...off, incremental_tools: true } })).toEqual([
      "features.incremental_tools is true, not false",
    ]);
    // Bedrock and GCP routes each have their own switch (codex 0.169).
    expect(codexToolHistoryGaps({ features: { incremental_tools: false } })).toEqual([
      "features.incremental_tools_legacy is null, not false",
      "features.incremental_tools_legacy_gcp is null, not false",
    ]);
    expect(
      codexToolHistoryGaps({ features: { ...off, incremental_tools_legacy_gcp: true } }),
    ).toEqual(["features.incremental_tools_legacy_gcp is true, not false"]);
    expect(codexToolHistoryGaps({ features: off })).toEqual([]);
    for (const malformed of [undefined, null, "disabled", ["disabled"]]) {
      expect(codexHostedNetworkLockGaps(malformed)).toEqual([
        "config/read returned no configuration",
      ]);
    }
  });

  test("the coordinator policy names the network denial the panel and thread config read", () => {
    expect(codexCoordinatorPolicy({})).toMatchObject({
      id: "coordinator-read-only",
      approvals: "deny",
      networkAccess: "restricted",
      capabilityPolicy: { deny: ["file.write", "file.patch", "shell.mutate", "network"] },
    });
    expect(codexCoordinatorPolicy({}).capabilityPolicy?.allow).toBeUndefined();
    expect(
      codexCoordinatorPolicy({ [COORDINATOR_WEB_RESEARCH_ENV]: "search-and-mcp" }).capabilityPolicy,
    ).toEqual({
      deny: ["file.write", "file.patch", "shell.mutate", "network"],
      allow: ["web.search"],
    });
  });

  test("applies none of the coordinator hardening outside the coordinator policy", () => {
    const overrides = codexAppServerConfigOverrides({ CWD: "/projects/example" });
    // Search stays a per-thread decision on a bridge that serves many policies.
    expect(overrides.web_search).toBeUndefined();

    // A normal environment is isolated by its container, configures no
    // permission profile, and must not inherit a half-applied coordinator
    // boundary that would read as enforcement without being it.
    expect(overrides.default_permissions).toBeUndefined();
    // Only the bridge-control exclusions every session gets (M13); the
    // coordinator's `core` inheritance and broad secret families stay off.
    expect(JSON.parse(overrides["shell_environment_policy.exclude"]!)).toEqual([
      ...CODEX_SESSION_SHELL_EXCLUDE,
    ]);
    expect(overrides["shell_environment_policy.inherit"]).toBeUndefined();
    expect(overrides['projects."/projects/example".trust_level']).toBeUndefined();
    expect(Object.keys(overrides).filter((key) => key.startsWith("permissions."))).toEqual([]);
  });

  test("rejects incomplete coordinator permission-profile authority", () => {
    expect(() =>
      codexAppServerConfigOverrides({
        CODEX_BRIDGE_EXECUTION_POLICY: "coordinator-read-only",
      }),
    ).toThrow("permission profile configuration is invalid");
  });

  test("accepts both loopback host spellings for local agent tools", () => {
    for (const hostname of ["127.0.0.1", "localhost"]) {
      const overrides = codexAppServerConfigOverrides({
        [ORKESTRATOR_AGENT_MCP_URL_ENV]: `http://${hostname}:4567/mcp`,
        [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
      });
      expect(overrides["mcp_servers.orkestrator.url"]).toBe(`"http://${hostname}:4567/mcp"`);
      expect(overrides["mcp_servers.orkestrator.bearer_token_env_var"]).toBe(
        `"${ORKESTRATOR_AGENT_MCP_TOKEN_ENV}"`,
      );
    }
  });

  test("ignores missing, malformed, remote, or otherwise untrusted endpoints", () => {
    for (const env of [
      {},
      { [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://127.0.0.1:4567/mcp" },
      { [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret" },
      {
        [ORKESTRATOR_AGENT_MCP_URL_ENV]: "not a URL",
        [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
      },
      {
        [ORKESTRATOR_AGENT_MCP_URL_ENV]: "https://127.0.0.1:4567/mcp",
        [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
      },
      {
        [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://attacker.example/mcp",
        [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
      },
      {
        [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://127.0.0.1:4567/wrong",
        [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
      },
      {
        [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://user@127.0.0.1:4567/mcp",
        [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
      },
      {
        [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://user:password@127.0.0.1:4567/mcp",
        [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
      },
    ]) {
      const overrides = codexAppServerConfigOverrides(env);
      expect(overrides["mcp_servers.orkestrator.url"]).toBeUndefined();
      expect(overrides["mcp_servers.orkestrator.bearer_token_env_var"]).toBeUndefined();
    }
  });

  test("uses process.env when agent credentials are already installed", () => {
    process.env[ORKESTRATOR_AGENT_MCP_URL_ENV] = "http://127.0.0.1:4567/mcp";
    process.env[ORKESTRATOR_AGENT_MCP_TOKEN_ENV] = "project-secret";

    const overrides = codexAppServerConfigOverrides();

    expect(overrides["mcp_servers.orkestrator.url"]).toBe('"http://127.0.0.1:4567/mcp"');
    expect(overrides["mcp_servers.orkestrator.bearer_token_env_var"]).toBe(
      `"${ORKESTRATOR_AGENT_MCP_TOKEN_ENV}"`,
    );
    expect(JSON.stringify(overrides)).not.toContain("project-secret");
  });

  test("emits authoritative overrides for the reserved server name", () => {
    const overrides = codexAppServerConfigOverrides({
      [ORKESTRATOR_AGENT_MCP_URL_ENV]: "http://127.0.0.1:4567/mcp",
      [ORKESTRATOR_AGENT_MCP_TOKEN_ENV]: "project-secret",
    });

    // CLI `-c` values take precedence over config.toml, so always targeting
    // this reserved key prevents a user-configured collision from redirecting
    // the backend-provided ticket connection.
    expect(Object.keys(overrides).filter((key) => key.startsWith("mcp_servers."))).toEqual([
      "mcp_servers.orkestrator.url",
      "mcp_servers.orkestrator.bearer_token_env_var",
      "mcp_servers.orkestrator.required",
      "mcp_servers.orkestrator.startup_timeout_sec",
      // The mail and artifact tools alone are approved; the server default is untouched.
      ...[
        ...AGENT_MAIL_TOOL_NAMES,
        ...ARTIFACT_TOOL_NAMES,
        ...RICH_INTERACTION_TOOL_NAMES,
        ...AGENT_GOAL_TOOL_NAMES,
        ...AGENT_SUBORK_TOOL_NAMES,
        ...AGENT_AUTO_PIPELINE_TOOL_NAMES,
        ...AGENT_MACHINE_TOOL_NAMES,
        ...KEY_INFORMATION_TOOL_NAMES,
      ].map((name) => `mcp_servers.orkestrator.tools.${name}.approval_mode`),
    ]);
    expect(overrides["mcp_servers.orkestrator.tools.convert_to_pipeline.approval_mode"]).toBe(
      JSON.stringify("approve"),
    );
    expect(overrides["mcp_servers.orkestrator.tools.send_message.approval_mode"]).toBe(
      JSON.stringify("approve"),
    );
    expect(overrides["mcp_servers.orkestrator.default_tools_approval_mode"]).toBeUndefined();
  });

  test("accepts whitespace and the largest safely convertible child limit", () => {
    expect(resolveCodexMaxConcurrentThreads(" \t7\n")).toBe(7);
    expect(resolveCodexMaxConcurrentThreads(String(MAX_CODEX_CONCURRENT_THREADS))).toBe(
      MAX_CODEX_CONCURRENT_THREADS,
    );
    expect(
      codexAppServerConfigOverrides({
        [CODEX_MAX_CONCURRENT_THREADS_ENV]: String(MAX_CODEX_CONCURRENT_THREADS),
      }),
    ).toMatchObject({
      "agents.max_concurrent_threads_per_session": String(MAX_CODEX_CONCURRENT_THREADS),
      "features.multi_agent_v2.max_concurrent_threads_per_session": String(Number.MAX_SAFE_INTEGER),
    });
  });

  test("falls back for values Codex would reject", () => {
    for (const value of [
      "",
      "   ",
      "0",
      "-1",
      "2.5",
      "many",
      "Infinity",
      String(Number.MAX_SAFE_INTEGER),
      String(Number.MAX_SAFE_INTEGER + 1),
    ]) {
      expect(resolveCodexMaxConcurrentThreads(value)).toBe(DEFAULT_CODEX_MAX_CONCURRENT_THREADS);
    }
  });
});

describe("codexRequestUserInputConfig", () => {
  const policy = {
    sandbox: "none",
    approvals: "auto-approve",
    projectResources: true,
    networkAccess: "full",
  } as const;

  test("lets every watched session ask, the coordinator included", () => {
    for (const id of [
      "interactive-host",
      "interactive-container",
      "coordinator-read-only",
    ] as const) {
      expect(codexRequestUserInputConfig({ ...policy, id })).toEqual({
        "features.default_mode_request_user_input": true,
      });
    }
  });

  test("keeps Codex's refusal for unattended sessions and older backends", () => {
    expect(codexRequestUserInputConfig({ ...policy, id: "pipeline" })).toEqual({});
    expect(codexRequestUserInputConfig(undefined)).toEqual({});
  });
});

describe("codexProjectTrustConfig", () => {
  const policy = {
    id: "interactive-host",
    sandbox: "none",
    approvals: "auto-approve",
    networkAccess: "full",
  } as const;

  test("pins the cwd untrusted as a nested table when project resources are off", () => {
    expect(
      codexProjectTrustConfig({ ...policy, projectResources: false }, "/no/such/checkout"),
    ).toEqual({ projects: { "/no/such/checkout": { trust_level: "untrusted" } } });
  });

  test("leaves Codex's own trust decision alone when project resources are on or unknown", () => {
    expect(codexProjectTrustConfig({ ...policy, projectResources: true }, "/checkout")).toEqual({});
    expect(codexProjectTrustConfig(undefined, "/checkout")).toEqual({});
    expect(codexProjectTrustConfig({ ...policy, projectResources: false }, undefined)).toEqual({});
    expect(codexProjectTrustConfig({ ...policy, projectResources: false }, "relative")).toEqual({});
  });

  test("pins both the given path and its canonical form", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-trust-pin-"));
    try {
      const link = join(root, "link");
      await symlink(root, link);
      const canonical = await realpath(root);
      const pinned = codexProjectTrustConfig({ ...policy, projectResources: false }, link) as {
        projects: Record<string, unknown>;
      };
      expect(Object.keys(pinned.projects).sort()).toEqual([canonical, link].sort());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("codexProjectSkillsConfig", () => {
  const listed = (skills: unknown[]) => ({ data: [{ cwd: "/w", errors: [], skills }] });

  test("disables repo, unknown-scope and already-disabled skills, keeping enabled user skills", () => {
    expect(
      codexProjectSkillsConfig(
        listed([
          { name: "repo", path: "/w/.agents/skills/repo/SKILL.md", scope: "repo", enabled: true },
          { name: "user", path: "/u/skills/user/SKILL.md", scope: "user", enabled: true },
          { name: "system", path: "/c/skills/.system/s/SKILL.md", scope: "system", enabled: true },
          { name: "off", path: "/u/skills/off/SKILL.md", scope: "user", enabled: false },
          { name: "new", path: "/x/new/SKILL.md", scope: "workspace", enabled: true },
        ]),
      ),
    ).toEqual({
      skills: {
        config: [
          { path: "/w/.agents/skills/repo/SKILL.md", enabled: false },
          { path: "/u/skills/off/SKILL.md", enabled: false },
          { path: "/x/new/SKILL.md", enabled: false },
        ],
      },
    });
  });

  test("adds nothing when every listed skill is the user's and enabled", () => {
    expect(
      codexProjectSkillsConfig(
        listed([{ name: "user", path: "/u/skills/user/SKILL.md", scope: "user", enabled: true }]),
      ),
    ).toEqual({});
    expect(codexProjectSkillsConfig({ data: [] })).toEqual({});
  });

  test("refuses what it cannot disable", () => {
    expect(() => codexProjectSkillsConfig({})).toThrow("no skill inventory");
    expect(() =>
      codexProjectSkillsConfig(listed([{ name: "repo", scope: "repo", enabled: true }])),
    ).toThrow("without a path");
    const many = Array.from({ length: MAX_CODEX_DISABLED_SKILLS + 1 }, (_, index) => ({
      name: `s${index}`,
      path: `/w/.codex/skills/s${index}/SKILL.md`,
      scope: "repo",
      enabled: true,
    }));
    expect(() => codexProjectSkillsConfig(listed(many))).toThrow("more than");
  });
});

describe("coordinator skills", () => {
  let root: string;

  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function skill(dir: string, name: string): Promise<string> {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
    return join(dir, name);
  }

  test("only a coordinator process loads the checkout's skills with project resources off", () => {
    const off = { ...codexCoordinatorPolicy({}) };
    expect(codexLoadsProjectSkills(off, COORDINATOR_ENV)).toBe(true);
    // The same policy outside a coordinator process, and an ordinary host
    // session, keep them out.
    expect(codexLoadsProjectSkills(off, {})).toBe(false);
    expect(
      codexLoadsProjectSkills(
        {
          id: "interactive-host",
          sandbox: "provider",
          approvals: "ask",
          projectResources: false,
          networkAccess: "full",
        },
        COORDINATOR_ENV,
      ),
    ).toBe(false);
    expect(codexLoadsProjectSkills(undefined, {})).toBe(true);
  });

  test("extra roots are the account's skills and the checkout's Claude skills, in a coordinator only", async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "codex-skill-roots-")));
    const userSkills = join(root, "account", "skills");
    const checkout = join(root, "checkout");
    await mkdir(userSkills, { recursive: true });
    await mkdir(join(checkout, ".claude", "skills"), { recursive: true });
    const env = {
      ...COORDINATOR_ENV,
      CWD: checkout,
      [COORDINATOR_CODEX_USER_SKILLS_DIR_ENV]: userSkills,
    };
    expect(codexCoordinatorSkillExtraRoots(env)).toEqual([
      userSkills,
      join(checkout, ".claude", "skills"),
    ]);
    expect(
      codexCoordinatorSkillExtraRoots({ ...env, CODEX_BRIDGE_EXECUTION_POLICY: undefined }),
    ).toEqual([]);
    // A directory that does not exist is not handed to Codex.
    await rm(join(checkout, ".claude"), { recursive: true });
    expect(codexCoordinatorSkillExtraRoots(env)).toEqual([userSkills]);
  });

  test("read grants follow the user's skill links, never HOME, the root or the checkout's links", async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "codex-skill-grants-")));
    const home = join(root, "home");
    const userSkills = join(root, "account", "skills");
    const agentsSkills = join(home, ".agents", "skills");
    await mkdir(userSkills, { recursive: true });
    await skill(userSkills, "local");
    await skill(agentsSkills, "shared");
    // A user skill linked from elsewhere is granted where it really lives.
    const elsewhere = await skill(join(root, "elsewhere"), "linked");
    await symlink(elsewhere, join(userSkills, "linked"));
    // Links that would widen the profile are not followed.
    await symlink(home, join(userSkills, "home"));
    await symlink("/", join(userSkills, "slash"));
    await mkdir(join(root, "no-skill"), { recursive: true });
    await symlink(join(root, "no-skill"), join(userSkills, "not-a-skill"));
    await writeFile(join(home, "SKILL.md"), "home is never a skill root\n");

    const grants = codexCoordinatorSkillReadRoots(
      { ...COORDINATOR_ENV, [COORDINATOR_CODEX_USER_SKILLS_DIR_ENV]: userSkills },
      home,
    );
    expect(grants.toSorted()).toEqual([agentsSkills, userSkills, elsewhere].toSorted());

    const overrides = codexAppServerConfigOverrides({
      ...COORDINATOR_ENV,
      HOME: home,
      [COORDINATOR_CODEX_USER_SKILLS_DIR_ENV]: userSkills,
    });
    const filesystem = overrides["permissions.coordinator-conversation-1.filesystem"]!;
    for (const grant of grants) expect(filesystem).toContain(`${JSON.stringify(grant)} = "read"`);
    expect(filesystem).not.toContain('"write"');
    expect(filesystem).toContain('":root" = "deny"');
    expect(overrides["features.skill_env_var_dependency_prompt"]).toBe("false");
  });
});

describe("configured shell exclusion preservation", () => {
  test("unions user, profile and project exclusions with the mandatory list", async () => {
    const home = await mkdtemp(join(tmpdir(), "codex-exclude-"));
    try {
      await mkdir(join(home, ".codex"));
      await writeFile(
        join(home, "config.toml"),
        '[shell_environment_policy]\nexclude = ["CUSTOMER_CREDENTIAL", "AWS_*"]\n[profiles.private.shell_environment_policy]\nexclude = ["PROFILE_CREDENTIAL"]\n',
      );
      await writeFile(
        join(home, ".codex", "config.toml"),
        '[shell_environment_policy]\nexclude = ["PROJECT_CREDENTIAL"]\n',
      );
      for (const env of [
        { CODEX_HOME: home, CWD: home },
        { ...COORDINATOR_ENV, CODEX_HOME: home },
      ]) {
        const exclude = JSON.parse(
          codexAppServerConfigOverrides(env)["shell_environment_policy.exclude"]!,
        );
        for (const name of [
          ...CODEX_SESSION_SHELL_EXCLUDE,
          "CUSTOMER_CREDENTIAL",
          "AWS_*",
          "PROFILE_CREDENTIAL",
        ])
          expect(exclude).toContain(name);
        if (env.CWD === home) expect(exclude).toContain("PROJECT_CREDENTIAL");
      }
      await writeFile(join(home, "config.toml"), "[shell_environment_policy]\nexclude = 5");
      expect(() => codexAppServerConfigOverrides({ CODEX_HOME: home })).toThrow(
        "Cannot load Codex shell exclusions",
      );
      await writeFile(join(home, "config.toml"), "#".repeat(1024 * 1024 + 1));
      expect(() => codexAppServerConfigOverrides({ CODEX_HOME: home })).toThrow(
        "Cannot load Codex shell exclusions",
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
