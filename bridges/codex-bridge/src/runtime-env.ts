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
import { createHash } from "node:crypto";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  RUNTIME_ENV_REREAD_BACKSTOP_MS,
  runtimeEnvironmentInputs,
  type RuntimeEnvironmentInputs,
} from "./runtime-env-inputs.js";
import {
  RUNTIME_ENV_READ_TIMEOUT_MS,
  isRuntimeEnvironmentTimeout,
  runRuntimeEnvironmentShell,
  type RuntimeEnvironmentShell,
} from "./runtime-env-shell.js";

const log = createLogger("bridge.codex");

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

/** `inputs` is undefined when they could not be read safely in full. */
interface RuntimeEnvironmentRead {
  inputs: RuntimeEnvironmentInputs | undefined;
  at: number;
}

interface RuntimeEnvironmentReads {
  /** The last successful read. */
  good?: RuntimeEnvironmentRead;
  /** The last read, when it was cut off. Never a reason to trust the environment. */
  cutOff?: RuntimeEnvironmentRead;
  running?: { inputs: RuntimeEnvironmentInputs; done: Promise<void> };
}

/** Per executor, so a test's own executor never inherits another's. */
const readsByShell = new WeakMap<RuntimeEnvironmentShell, RuntimeEnvironmentReads>();

function sameInputs(
  left: RuntimeEnvironmentInputs | undefined,
  right: RuntimeEnvironmentInputs | undefined,
): boolean {
  return left?.files === right?.files && left?.env === right?.env;
}

/**
 * Re-read the managed runtime environment into `process.env`.
 *
 * Runs before every prompt dispatch, and never fails or holds one for longer
 * than `RUNTIME_ENV_READ_TIMEOUT_MS`. The shell spawn is skipped when nothing
 * the script reads or probes has changed (`runtime-env-inputs.ts`) since:
 *
 * - the last successful read (efficiency item 2006, B-11), or
 * - a read that was cut off, so a script that keeps hanging does not hold up
 *   each prompt in turn. The environment stays as it was.
 *
 * Either is trusted for `RUNTIME_ENV_REREAD_BACKSTOP_MS`. A prompt that arrives
 * while a read of the same inputs is running waits for that one.
 */
export async function refreshRuntimeEnvironment(
  run: RuntimeEnvironmentShell = runRuntimeEnvironmentShell,
  options: { now?: () => number; timeoutMs?: number } = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const runtimeEnvScript = getRuntimeEnvironmentScriptPath();
  const scriptEnv = (): NodeJS.ProcessEnv => ({
    ...runtimeEnvironmentSnapshot(),
    [RUNTIME_ENV_SCRIPT_ENV]: runtimeEnvScript,
  });
  // Never throws, but a refresh must not fail a dispatch even if it did.
  const readInputs = () =>
    runtimeEnvironmentInputs(runtimeEnvScript, scriptEnv()).catch(() => undefined);
  const before = await readInputs();

  const reads = readsByShell.get(run) ?? {};
  readsByShell.set(run, reads);
  const isCurrent = (read: RuntimeEnvironmentRead | undefined) =>
    read !== undefined &&
    sameInputs(read.inputs, before) &&
    now() - read.at < RUNTIME_ENV_REREAD_BACKSTOP_MS;
  if ((before && isCurrent(reads.good)) || isCurrent(reads.cutOff)) return;
  if (before && reads.running && sameInputs(reads.running.inputs, before)) {
    return reads.running.done;
  }

  const done = readRuntimeEnvironment();
  if (!before) return done;
  const running = { inputs: before, done };
  reads.running = running;
  await done;
  if (reads.running === running) delete reads.running;

  async function readRuntimeEnvironment(): Promise<void> {
    delete reads.good;
    delete reads.cutOff;
    const timeoutMs = options.timeoutMs ?? RUNTIME_ENV_READ_TIMEOUT_MS;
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
        { env: scriptEnv(), timeoutMs },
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
      const after = await readInputs();
      if (after?.files === before.files) reads.good = { inputs: after, at: now() };
    } catch (error) {
      if (!isRuntimeEnvironmentTimeout(error)) {
        log.warn("runtime-env.refresh-failed", { error: formatLogError(error) });
        return;
      }
      // No error field: what the script wrote before the limit can hold values.
      log.warn("runtime-env.refresh-timed-out", {
        timeoutMs,
        retryAfterMs: RUNTIME_ENV_REREAD_BACKSTOP_MS,
      });
      // As of after the read, so files the script itself touches before it
      // hangs do not make the next prompt wait for it again.
      reads.cutOff = { inputs: await readInputs(), at: now() };
    }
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
