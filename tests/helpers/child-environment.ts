/**
 * The environment for a process a test starts: a backend, the CLI, the
 * service launcher.
 *
 * Tests are often run by an agent inside Orkestrator, whose shell carries the
 * variables of the backend that started it. Passed on, they redirect the
 * process under test: `ORKESTRATOR_PORTABLE_WORKER=1` makes a backend use the
 * worker's own gateway sign-in file and makes the CLI entry skip its Bun
 * switch, `ORKESTRATOR_RESOURCE_ROOT` replaces the packaged resources, and
 * `ORKESTRATOR_CONTROL_MCP_PORT` names the installed app's port. CI has none
 * of them, so the same test passes there.
 *
 * Pass the result as `env` even when nothing is overridden: `Bun.spawn`
 * without `env` hands over everything this process inherited.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Inherited `ORKESTRATOR_*` variables that configure the test run itself. */
const KEPT = new Set([
  // Set to a temporary directory by the test preload (tests/isolate-worktree-dir.ts).
  "ORKESTRATOR_WORKTREE_DIR",
  // The image a container test or scenario is run against.
  "ORKESTRATOR_DOCKER_IMAGE",
]);
const KEPT_PREFIX = "ORKESTRATOR_TEST_";

/**
 * A desktop session's or portable worker's private runtime directory. It does
 * not choose the sign-in file: {@link assertNotPortableWorker}.
 */
const RUNTIME_DIRECTORY = "XDG_RUNTIME_DIR";

/** Whether the variable describes the Orkestrator around the test, not the test. */
function belongsToHostOrkestrator(name: string, value: string | undefined): boolean {
  if (name === RUNTIME_DIRECTORY) return true;
  // The installed app's, in every agent shell. `bun test` sets `test` only when
  // the shell sets nothing, so CI never starts a child with this value.
  if (name === "NODE_ENV") return value === "production";
  return name.startsWith("ORKESTRATOR_") && !name.startsWith(KEPT_PREFIX) && !KEPT.has(name);
}

/**
 * `inherited` without the surrounding Orkestrator's variables, then
 * `overrides`. What a test sets itself always wins, so a test of one of these
 * variables passes it as an override.
 */
export function childEnvironment(
  overrides: Readonly<NodeJS.ProcessEnv> = {},
  inherited: Readonly<NodeJS.ProcessEnv> = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (!belongsToHostOrkestrator(name, value)) env[name] = value;
  }
  return { ...env, ...overrides };
}

/**
 * Returns `env`, or throws when a backend given it would run as a portable
 * worker. Such a backend signs in with the fixed
 * `/dev/shm/ork-worker/gateway-auth.json`, chosen by
 * `ORKESTRATOR_PORTABLE_WORKER` alone: no test can point it elsewhere, and
 * reading it leaves no trace to check afterwards. So check before the spawn.
 */
export function assertNotPortableWorker(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.ORKESTRATOR_PORTABLE_WORKER === "1") {
    throw new Error(
      "Refusing to start a test backend with ORKESTRATOR_PORTABLE_WORKER=1: " +
        "it would read the real worker's gateway sign-in file",
    );
  }
  return env;
}

/**
 * {@link childEnvironment} for a backend, with every home it or the agent CLIs
 * it probes would use moved under `home`, a directory the test owns. A booting
 * backend runs `claude`, which rewrites the settings in `CLAUDE_CONFIG_DIR`:
 * inside Orkestrator that is the running agent's own account.
 *
 * Tool installs and caches stay shared. They hold no Orkestrator or sign-in
 * state, and a version manager's shim would otherwise download each tool again
 * into the new home.
 *
 * The boot host-reachability probe is off unless `overrides` sets it: a test
 * backend is a new Docker owner each time, so nothing would reap the network
 * the probe leaves. So is the automatic install of missing agent tools, which
 * would download hundreds of megabytes into the test's directory.
 */
export function isolatedBackendEnvironment(
  home: string,
  overrides: Readonly<NodeJS.ProcessEnv> = {},
  inherited: Readonly<NodeJS.ProcessEnv> = process.env,
): NodeJS.ProcessEnv {
  const hostHome = inherited.HOME?.trim() || os.homedir();
  const host = (name: string, ...fallback: string[]) =>
    inherited[name]?.trim() || path.join(hostHome, ...fallback);
  const config = host("XDG_CONFIG_HOME", ".config");
  const data = host("XDG_DATA_HOME", ".local", "share");
  const state = host("XDG_STATE_HOME", ".local", "state");
  // Startup runs a login shell, and zsh without a startup file asks its
  // first-run questions there.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(home, ".zshrc"), "", { mode: 0o600 });
  const env = childEnvironment(
    {
      ORKESTRATOR_HOST_REACHABILITY_CHECK: "off",
      ORKESTRATOR_AUTOMATIC_TOOL_INSTALL: "off",
      HOME: home,
      ZDOTDIR: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      CODEX_HOME: path.join(home, ".codex"),
      PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"),
      GROK_HOME: path.join(home, ".grok"),
      GH_CONFIG_DIR: path.join(home, ".config", "gh"),
      XDG_CACHE_HOME: host("XDG_CACHE_HOME", ".cache"),
      BUN_INSTALL: host("BUN_INSTALL", ".bun"),
      MISE_CONFIG_DIR: inherited.MISE_CONFIG_DIR || path.join(config, "mise"),
      MISE_DATA_DIR: inherited.MISE_DATA_DIR || path.join(data, "mise"),
      MISE_STATE_DIR: inherited.MISE_STATE_DIR || path.join(state, "mise"),
      ...overrides,
    },
    inherited,
  );
  return assertNotPortableWorker(env);
}

/**
 * Makes this process look like a portable worker's shell until the returned
 * function is called, so a test whose child inherits `process.env` fails in CI
 * too and not only inside a worker. `Bun.spawn` without `env` is not caught:
 * it passes on the environment the process started with.
 */
export function enterPortableWorkerShell(): () => void {
  const shell = {
    ORKESTRATOR_PORTABLE_WORKER: "1",
    XDG_RUNTIME_DIR: "/nonexistent/portable-worker-runtime",
  };
  const saved = Object.keys(shell).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, shell);
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}
