/**
 * Refreshing the bridge's view of the managed container runtime environment.
 *
 * Tools installed *after* the bridge started (a fresh `bun`, `cargo`, `pyenv`)
 * and credentials rotated by the backend are only visible if their variables
 * are re-read before Codex runs. With `codex exec` this was enough, because every
 * turn spawned a new child that inherited the refreshed `process.env`.
 *
 * A persistent `codex app-server` child cannot see later changes to its parent's
 * environment: it snapshots at launch. So the app-server engine additionally
 * fingerprints these values and restarts the child when they change — see
 * `fingerprintRuntimeEnvironment`.
 */
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { RUNTIME_ENV_REREAD_BACKSTOP_MS, runtimeEnvironmentInputs } from "./runtime-env-inputs.js";

const log = createLogger("bridge.codex");

const execFile = promisify(execFileCallback);

export const RUNTIME_ENV_SCRIPT_ENV = "ORKESTRATOR_RUNTIME_ENV_SCRIPT";
export const DEFAULT_RUNTIME_ENV_SCRIPT = "/usr/local/bin/orkestrator-runtime-env.sh";
// Shell-local status, emitted before env and never applied to process.env.
const RUNTIME_ENV_READ_OK = "orkestrator-runtime-env-read-ok";

/**
 * Credential variables whose absence is authoritative. Unlike optional PATH
 * helpers, a missing managed credential means the backend cleared it and the
 * bridge must remove its stale inherited value before fingerprinting.
 */
export const RUNTIME_ENV_CREDENTIAL_VARIABLES: ReadonlySet<string> = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
]);

/**
 * The variables worth re-reading. Deliberately an allowlist: sourcing a user's
 * shell profile can emit anything, so only known runtime state and the managed
 * GitHub credential enter the bridge process.
 */
export const RUNTIME_ENV_VARIABLES: ReadonlySet<string> = new Set([
  "PATH",
  "BUN_INSTALL",
  "CARGO_HOME",
  "GOPATH",
  "PNPM_HOME",
  "DENO_INSTALL",
  "PYENV_ROOT",
  "RYE_HOME",
  "UV_TOOL_BIN_DIR",
  "VOLTA_HOME",
  "NVM_DIR",
  "FNM_DIR",
  "BASH_ENV",
  ...RUNTIME_ENV_CREDENTIAL_VARIABLES,
]);

export function getRuntimeEnvironmentScriptPath(): string {
  return process.env[RUNTIME_ENV_SCRIPT_ENV]?.trim() || DEFAULT_RUNTIME_ENV_SCRIPT;
}

export function applyRuntimeEnvironmentOutput(output: string): string[] {
  const updated: string[] = [];
  const observed = new Set<string>();

  for (const line of output.split("\n")) {
    const separatorIndex = line.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }

    const name = line.slice(0, separatorIndex);
    if (!RUNTIME_ENV_VARIABLES.has(name)) {
      continue;
    }
    observed.add(name);

    const value = line.slice(separatorIndex + 1);
    if (value.length === 0) {
      if (RUNTIME_ENV_CREDENTIAL_VARIABLES.has(name) && process.env[name] !== undefined) {
        delete process.env[name];
        updated.push(name);
      }
      continue;
    }
    if (process.env[name] === value) {
      continue;
    }

    process.env[name] = value;
    updated.push(name);
  }

  for (const name of RUNTIME_ENV_CREDENTIAL_VARIABLES) {
    if (!observed.has(name) && process.env[name] !== undefined) {
      delete process.env[name];
      updated.push(name);
    }
  }

  return updated;
}

interface RuntimeEnvironmentRead {
  files: string;
  env: string;
  at: number;
}

/**
 * The inputs the last successful read saw, per executor (so a test's own
 * executor never inherits another's), for skipping an unchanged re-read.
 */
const lastReads = new WeakMap<object, RuntimeEnvironmentRead>();

/**
 * Re-read the managed runtime environment into `process.env`.
 *
 * Runs before every prompt dispatch. The shell spawn is skipped when nothing
 * the script reads or probes has changed since the last successful read
 * (`runtime-env-inputs.ts`) and that read is younger than
 * `RUNTIME_ENV_REREAD_BACKSTOP_MS` (efficiency item 2006, B-11).
 */
export async function refreshRuntimeEnvironment(
  run: typeof execFile = execFile,
  options: { now?: () => number } = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const runtimeEnvScript = getRuntimeEnvironmentScriptPath();
  const scriptEnv = (): NodeJS.ProcessEnv => ({
    ...runtimeEnvironmentSnapshot(),
    [RUNTIME_ENV_SCRIPT_ENV]: runtimeEnvScript,
  });
  // Never throws, but a refresh must not fail a dispatch even if it did.
  const before = await runtimeEnvironmentInputs(runtimeEnvScript, scriptEnv()).catch(
    () => undefined,
  );
  const previous = lastReads.get(run);
  if (
    before &&
    previous &&
    previous.files === before.files &&
    previous.env === before.env &&
    now() - previous.at < RUNTIME_ENV_REREAD_BACKSTOP_MS
  ) {
    return;
  }
  lastReads.delete(run);
  try {
    const { stdout } = await run(
      "/bin/sh",
      [
        "-c",
        `if [ ! -f "$${RUNTIME_ENV_SCRIPT_ENV}" ]; then
           printf '%s\\n' '${RUNTIME_ENV_READ_OK}'
         elif . "$${RUNTIME_ENV_SCRIPT_ENV}" 2>/dev/null &&
              orkestrator_source_runtime_env 2>/dev/null &&
              [ "\${orkestrator_github_credential_read:-}" = ok ]; then
           printf '%s\\n' '${RUNTIME_ENV_READ_OK}'
         fi
         env`,
      ],
      {
        env: scriptEnv(),
        maxBuffer: 256 * 1024,
      },
    );

    const updated = applyRuntimeEnvironmentOutput(stdout);
    if (updated.length > 0) {
      // Names only. These values contain private paths and credentials.
      log.info("runtime-env.refreshed", { names: updated.join(", ") });
    }
    // Remembered as of after the read, because applying the output moves this
    // process's own environment. When a file or directory moved while the
    // script ran (the script itself may create `bash-env.sh`, or the applied
    // PATH changes which directories are probed), nothing is remembered and
    // the next dispatch reads again, rather than trusting a read that may
    // predate the change.
    if (!before || !stdout.startsWith(`${RUNTIME_ENV_READ_OK}\n`)) return;
    const after = await runtimeEnvironmentInputs(runtimeEnvScript, scriptEnv());
    if (after?.files === before.files) {
      lastReads.set(run, { files: after.files, env: after.env, at: now() });
    }
  } catch (error) {
    log.warn("runtime-env.refresh-failed", { error: formatLogError(error) });
  }
}

/**
 * Stable digest of the values a persistent Codex child captured at launch.
 *
 * Compared against the running generation's launch fingerprint to decide whether
 * the child is serving stale tools or credentials. Only the digest is ever
 * logged or exposed through health — never the underlying values.
 */
export function fingerprintRuntimeEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  const hash = createHash("sha256");
  for (const name of [...RUNTIME_ENV_VARIABLES].sort()) {
    hash.update(name);
    hash.update("\0");
    hash.update(env[name] ?? "");
    hash.update("");
  }
  return `sha256:${hash.digest("hex").slice(0, 32)}`;
}

/** The subset of `process.env` a Codex child should be launched with. */
export function runtimeEnvironmentSnapshot(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const snapshot = { ...env };
  // Only the bridge owns shared bookkeeping. Helpers and model shells must
  // resolve any bridge they launch against their own CODEX_HOME.
  delete snapshot.CODEX_BRIDGE_STATE_DIR;
  return snapshot;
}

/** A child environment for bridge helpers that must not receive managed credentials. */
export function runtimeEnvironmentWithoutCredentials(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const snapshot = runtimeEnvironmentSnapshot(env);
  for (const name of RUNTIME_ENV_CREDENTIAL_VARIABLES) {
    delete snapshot[name];
  }
  return snapshot;
}
