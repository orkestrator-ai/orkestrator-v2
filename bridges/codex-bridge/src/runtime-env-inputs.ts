/**
 * What the managed runtime environment script's output depends on, so a prompt
 * dispatch can skip re-running it when none of it changed (efficiency item
 * 2006, B-11).
 *
 * `refreshRuntimeEnvironment` spawns `/bin/sh` to source
 * `/usr/local/bin/orkestrator-runtime-env.sh` (`docker/runtime-env.sh`) and
 * print `env`, before every dispatch. For the `node` user that script's output
 * depends on more than the script itself:
 *
 * - the environment it is started with (this process's, plus the script path);
 * - the setup-time snapshot (`ORKESTRATOR_RUNTIME_ENV_FILE`) it sources, and
 *   the PATH entries that snapshot lists, which it adds only when they exist;
 * - the managed GitHub credential file (`ORKESTRATOR_GITHUB_CREDENTIAL_FILE`),
 *   whose presence and content set or clear `GITHUB_TOKEN`/`GH_TOKEN`;
 * - `bash-env.sh` (`ORKESTRATOR_BASH_ENV_FILE`), which it creates when missing;
 * - whether each well-known tool directory exists (`orkestrator_add_common_runtime_paths_with`:
 *   `~/.cargo/bin`, `$BUN_INSTALL/bin`, the mise shims, …), which is how a tool
 *   installed after start-up reaches PATH.
 *
 * The fingerprint covers all of them: one `stat` per file and directory and
 * one read of the small snapshot file. `runtime-env-inputs.test.ts` checks the
 * list against `docker/runtime-env.sh`, so a new input added there fails until
 * it is added here. The caller still re-runs the script at least every
 * {@link RUNTIME_ENV_REREAD_BACKSTOP_MS}, which bounds the staleness of any
 * input this list misses.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";

export const DEFAULT_RUNTIME_ENV_FILE = "/tmp/orkestrator-ai/runtime-env.sh";
export const DEFAULT_BASH_ENV_FILE = "/tmp/orkestrator-ai/bash-env.sh";
export const DEFAULT_GITHUB_CREDENTIAL_FILE = "/tmp/orkestrator-ai/github-token";
/** The image's global npm prefix, probed by the script before anything else. */
const NPM_GLOBAL_BIN = "/usr/local/share/npm-global/bin";
/** The script is re-run at least this often even when nothing it reads moved. */
export const RUNTIME_ENV_REREAD_BACKSTOP_MS = 5 * 60_000;
/** The snapshot is a few kilobytes; never hash or parse more than this. */
const MAX_SNAPSHOT_BYTES = 256 * 1024;

/** Two halves, so a caller can tell a file change from its own env update. */
export interface RuntimeEnvironmentInputs {
  /** Files and directories the script reads or probes. */
  files: string;
  /** The environment the script is started with. */
  env: string;
  /**
   * The part of `files` the script only reads, by path: itself, the credential
   * file and the tool directories. It may write the snapshot and `bash-env.sh`.
   */
  readOnly: ReadonlyMap<string, string>;
}

/**
 * Whether something other than the script moved its inputs between two looks.
 * A directory only one look knows of does not count: the snapshot lists them,
 * and the script may have rewritten that.
 */
export function inputsChangedFromOutside(
  before: RuntimeEnvironmentInputs,
  after: RuntimeEnvironmentInputs,
): boolean {
  if (before.env !== after.env) return true;
  for (const [path, state] of before.readOnly) {
    const later = after.readOnly.get(path);
    if (later !== undefined && later !== state) return true;
  }
  return false;
}

function digest(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex");
}

async function fileState(path: string): Promise<string> {
  try {
    const info = await stat(path);
    return `${path}\u0001${info.isDirectory() ? "d" : "f"}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch (error) {
    return `${path}\u0001missing:${(error as NodeJS.ErrnoException | undefined)?.code ?? "unknown"}`;
  }
}

async function directoryExists(path: string): Promise<string> {
  try {
    return `${path}\u0001${(await stat(path)).isDirectory() ? "dir" : "other"}`;
  } catch {
    return `${path}\u0001none`;
  }
}

/** Undo `orkestrator_shell_quote`: `'…'` with each `'` written as `'\''`. */
export function unquoteShellWord(word: string): string | undefined {
  if (word === "''") return "";
  if (!word.startsWith("'") || !word.endsWith("'") || word.length < 2) return undefined;
  return word.slice(1, -1).split("'\\''").join("'");
}

/** The PATH entries and soft exports a setup-time snapshot names. */
export function parseRuntimeEnvSnapshot(text: string): {
  pathEntries: string[];
  exports: Map<string, string>;
} {
  const pathEntries: string[] = [];
  const exports = new Map<string, string>();
  for (const line of text.split("\n")) {
    const append = /^orkestrator_append_path (.*)$/.exec(line);
    if (append) {
      const entry = unquoteShellWord(append[1]!);
      if (entry) pathEntries.push(entry);
      continue;
    }
    const assignment = /^\s+([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (assignment) {
      const value = unquoteShellWord(assignment[2]!);
      if (value !== undefined) exports.set(assignment[1]!, value);
    }
  }
  return { pathEntries, exports };
}

/** The directories `orkestrator_add_common_runtime_paths_with` probes. */
export function commonRuntimeDirectories(lookup: (name: string) => string | undefined): string[] {
  const dirs = [NPM_GLOBAL_BIN];
  const home = lookup("HOME");
  const shims =
    lookup("MISE_SHIMS_DIR") ??
    (lookup("MISE_DATA_DIR") ? join(lookup("MISE_DATA_DIR")!, "shims") : undefined) ??
    (home ? join(home, ".local/share/mise/shims") : undefined);
  if (shims) dirs.push(shims);
  const under = (name: string, ...suffixes: string[]) => {
    const base = lookup(name);
    if (base) for (const suffix of suffixes) dirs.push(suffix ? join(base, suffix) : base);
  };
  under("BUN_INSTALL", "bin");
  under("CARGO_HOME", "bin");
  under("GOPATH", "bin");
  under("PNPM_HOME", "");
  under("DENO_INSTALL", "bin");
  under("PYENV_ROOT", "shims", "bin");
  under("RYE_HOME", "shims");
  under("UV_TOOL_BIN_DIR", "");
  under("VOLTA_HOME", "bin");
  if (home) {
    for (const suffix of [
      ".local/bin",
      "bin",
      ".bun/bin",
      ".cargo/bin",
      "go/bin",
      ".deno/bin",
      ".npm-global/bin",
      ".yarn/bin",
      ".config/yarn/global/node_modules/.bin",
      ".opencode/bin",
      ".claude/local",
    ]) {
      dirs.push(join(home, suffix));
    }
  }
  return dirs;
}

/** Missing snapshots are normal; unreadable or unbounded ones bypass the memo. */
async function readSnapshot(path: string): Promise<string | undefined> {
  try {
    if (!(await stat(path)).isFile()) return undefined;
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.size > MAX_SNAPSHOT_BYTES) return undefined;
      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) return undefined;
        offset += bytesRead;
      }
      // Some pseudo-files report a size of zero while still returning data.
      if (
        before.size < MAX_SNAPSHOT_BYTES &&
        (await handle.read(Buffer.alloc(1), 0, 1, before.size)).bytesRead !== 0
      )
        return undefined;
      const after = await handle.stat();
      if (after.size !== before.size || after.ctimeMs !== before.ctimeMs) return undefined;
      return bytes.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? "" : undefined;
  }
}

/**
 * Fingerprint the script's inputs for a script started with `env`.
 * Skip memoisation when the snapshot cannot be read safely in full.
 */
export async function runtimeEnvironmentInputs(
  scriptPath: string,
  env: NodeJS.ProcessEnv,
): Promise<RuntimeEnvironmentInputs | undefined> {
  const snapshotPath = env.ORKESTRATOR_RUNTIME_ENV_FILE || DEFAULT_RUNTIME_ENV_FILE;
  const bashEnvPath = env.ORKESTRATOR_BASH_ENV_FILE || DEFAULT_BASH_ENV_FILE;
  const credentialPath = env.ORKESTRATOR_GITHUB_CREDENTIAL_FILE || DEFAULT_GITHUB_CREDENTIAL_FILE;

  const snapshotText = await readSnapshot(snapshotPath);
  if (snapshotText === undefined) return undefined;
  const snapshot = parseRuntimeEnvSnapshot(snapshotText);
  // The snapshot's soft exports apply only where the environment has none.
  const lookup = (name: string) => env[name] || snapshot.exports.get(name) || undefined;
  const directories = [...new Set([...commonRuntimeDirectories(lookup), ...snapshot.pathEntries])];

  const [script, credential, snapshotFile, bashEnv, ...tools] = await Promise.all([
    fileState(scriptPath),
    fileState(credentialPath),
    fileState(snapshotPath),
    fileState(bashEnvPath),
    ...directories.map(directoryExists),
  ]);
  const files = [script, credential, snapshotFile, bashEnv, ...tools];
  const envParts = Object.keys(env)
    .sort()
    .map((name) => `${name}=${env[name] ?? ""}`);
  return {
    files: digest([...files, `snapshot\u0001${digest([snapshotText])}`]),
    env: digest(envParts),
    readOnly: new Map([
      ...directories.map((path, index): [string, string] => [path, tools[index]!]),
      [scriptPath, script],
      [credentialPath, credential],
    ]),
  };
}
