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
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
 * A desktop session's or portable worker's private runtime directory. The
 * worker keeps `gateway-auth.json` there.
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
 * {@link childEnvironment} for a backend, with every home it or the agent CLIs
 * it probes would use moved under `home`, a directory the test owns. A booting
 * backend runs `claude`, which rewrites the settings in `CLAUDE_CONFIG_DIR`:
 * inside Orkestrator that is the running agent's own account.
 *
 * Tool installs and caches stay shared. They hold no Orkestrator or sign-in
 * state, and a version manager's shim would otherwise download each tool again
 * into the new home.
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
  return childEnvironment(
    {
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
}

/**
 * A portable worker's shell with a made-up sign-in file in `runtimeDir`, an
 * empty directory the test owns. Compare `state()` before and after a run to
 * show that nothing changed the file.
 */
export function fakePortableWorker(runtimeDir: string) {
  const signInFile = path.join(runtimeDir, "gateway-auth.json");
  writeFileSync(signInFile, JSON.stringify({ token: "made-up-worker-sign-in" }), { mode: 0o600 });
  return {
    env: { ORKESTRATOR_PORTABLE_WORKER: "1", XDG_RUNTIME_DIR: runtimeDir },
    state: () => ({
      files: readdirSync(runtimeDir),
      signIn: readFileSync(signInFile, "utf8"),
      mtimeMs: statSync(signInFile).mtimeMs,
    }),
  };
}
