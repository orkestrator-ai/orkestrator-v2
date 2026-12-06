/**
 * The inputs a Git tree comparison depends on besides its two commits
 * (efficiency plan 3003, S-7). `git diff <a> <b>` and `git merge-base` answer
 * differently, with both commits fixed, when any of these changes:
 *
 * - configuration (diff algorithm, rename limit, `core.attributesFile`, …);
 * - attribute files outside the work tree (`info/attributes`, the global
 *   and system files);
 * - history Git can see (`shallow`, `info/grafts`, `refs/replace/`);
 * - worktree attribute files, including ignored files, and their index fallback.
 *
 * A scan shares its configuration and attribute inventory across scopes.
 * The host reads the files directly and the container helper gathers both Git
 * reads and the file stamps in one exec. An unavailable fingerprint disables
 * the tree-diff skip.
 */

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { opendir, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { runCommandBuffer } from "../shell.js";
import { SAFE_GIT_CONFIG } from "./capture.js";
import type { GitRunner } from "./git-scopes.js";
import type { WorktreeTarget } from "./worktree-owner.js";

export interface GitDiffInputs {
  /** `git config -z --list` output, or null if filter configuration is unavailable. */
  config: string | null;
  /** Digest of everything above; null when any part could not be read. */
  fingerprint: string | null;
  /** Git itself could block opening a detected non-regular input. */
  unsafeInput?: true;
}

const MAX_HASHED_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_HASHED_BYTES = 32 * 1024 * 1024;
const MAX_REPLACE_REFS = 256;
const MAX_ATTRIBUTES = 2_000;
export const MAX_SCOPE_ATTRIBUTE_PATH_BYTES = 16 * 1024;
const PROBE_TIMEOUT_MS = 5_000;
const SYSTEM_ATTRIBUTE_FILES = [
  "/etc/gitattributes",
  "/usr/local/etc/gitattributes",
  "/opt/homebrew/etc/gitattributes",
];
const UNSAFE_INPUT = "non-regular";
const INPUTS_MARKER = "\0--orkestrator-diff-inputs--\0";
const ATTRIBUTE_ARGS = [
  "ls-files",
  "-z",
  "--stage",
  "--cached",
  "--others",
  "--",
  ".gitattributes",
  ":(glob)**/.gitattributes",
];
const ALTERNATE_INPUT_ENV = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_WORK_TREE",
  "GIT_ATTR_SOURCE",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
];

/**
 * One container exec, with a config read and an attribute inventory. Git's
 * filesystem metadata is read directly, including linked-worktree metadata.
 * The config is emitted first so filter neutralization survives a failed probe.
 */
export const CONTAINER_INPUTS_SCRIPT = String.raw`
const fs = require("node:fs");
const { join, resolve } = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const [, root, extraPaths, ...options] = process.argv;
const hash = createHash("sha256");
const git = (args) => execFileSync("git", [...options, ...args], {
  cwd: root, timeout: ${PROBE_TIMEOUT_MS}, maxBuffer: ${MAX_HASHED_INPUT_BYTES},
});
const config = git(["config", "-z", "--list"]);
process.stdout.write(config);
process.stdout.write(${JSON.stringify(INPUTS_MARKER)});
const unsafe = new Error();
let remaining = ${MAX_TOTAL_HASHED_BYTES};
function read(path) {
  let fd;
  try {
    const info = fs.statSync(path);
    if (!info.isFile()) throw unsafe;
    if (info.size > ${MAX_HASHED_INPUT_BYTES}) throw new Error();
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw unsafe;
    if (stat.size > Math.min(remaining, ${MAX_HASHED_INPUT_BYTES})) throw new Error();
    remaining -= stat.size;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset);
      if (!count) throw new Error();
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error();
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}
function stamp(path) {
  const bytes = read(path);
  hash.update(JSON.stringify([path, bytes && createHash("sha256").update(bytes).digest("hex")]));
  return bytes;
}
try {
  if (${JSON.stringify(ALTERNATE_INPUT_ENV)}.some((name) => process.env[name])) throw new Error();
  const dotGit = join(root, ".git");
  const gitDir = fs.statSync(dotGit).isDirectory() ? dotGit :
    resolve(root, /^gitdir: (.+)$/m.exec(read(dotGit).toString())[1].trim());
  const commonDir = resolve(gitDir, read(join(gitDir, "commondir"))?.toString().trim() || ".");
  if (fs.existsSync(join(commonDir, "reftable"))) throw new Error();
  const configured = config.toString().split("\0").filter((record) =>
    record.split("\n", 1)[0].toLowerCase() === "core.attributesfile").at(-1)?.split("\n").slice(1).join("\n");
  if (configured && (/^~[^/]/.test(configured) || configured.startsWith("%(prefix)"))) throw new Error();
  const attributes = configured ? resolve(root, configured.replace(/^~\//, process.env.HOME + "/")) :
    join(process.env.XDG_CONFIG_HOME || join(process.env.HOME, ".config"), "git", "attributes");
  for (const file of [
    join(gitDir, "info/attributes"), join(commonDir, "info/attributes"),
    join(commonDir, "shallow"), join(commonDir, "info/grafts"),
    join(commonDir, "packed-refs"), attributes, ...${JSON.stringify(SYSTEM_ATTRIBUTE_FILES)},
  ]) stamp(file);
  let entries = 0;
  // Read ref names as well as bytes. Directory order is irrelevant.
  const refs = [];
  function collect(dir) {
    if (!fs.existsSync(dir)) return;
    const handle = fs.opendirSync(dir);
    try {
      for (let entry; (entry = handle.readSync());) {
        if (++entries > ${MAX_REPLACE_REFS}) throw new Error();
        const file = join(dir, entry.name);
        if (entry.isDirectory()) collect(file);
        else refs.push(file);
      }
    } finally { handle.closeSync(); }
  }
  collect(join(commonDir, "refs/replace"));
  for (const file of refs.sort()) {
    if (!/^[0-9a-f]{40,64}\s*$/.test(stamp(file)?.toString() ?? "")) throw new Error();
  }
  const inventory = git(${JSON.stringify(ATTRIBUTE_ARGS)}).toString();
  hash.update(inventory);
  const paths = inventory.split("\0").filter(Boolean);
  if (paths.length > ${MAX_ATTRIBUTES}) throw new Error();
  const files = new Set(JSON.parse(extraPaths));
  for (const record of paths) {
    const file = record.replace(/^[0-7]{6} [0-9a-f]{40,64} [0-3]\t/, "");
    if (file.includes("\uFFFD") || file.split("/").includes("..")) throw new Error();
    files.add(file);
  }
  for (const file of files) stamp(join(root, file));
  process.stdout.write(hash.digest("hex"));
} catch (error) {
  if (error === unsafe) process.stdout.write(${JSON.stringify(UNSAFE_INPUT)});
  // Mark incomplete fingerprints without printing repository data to stderr.
  process.exitCode = 1;
}
`;

function digest(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex");
}

/** The configured value of `key` in `git config -z --list` output, if any (last wins). */
function configValue(config: string, key: string): string | null {
  let value: string | null = null;
  for (const record of config.split("\0")) {
    const newline = record.indexOf("\n");
    const name = newline === -1 ? record : record.slice(0, newline);
    if (name.toLowerCase() === key.toLowerCase())
      value = newline === -1 ? "" : record.slice(newline + 1);
  }
  return value;
}

const nonRegularInput = new Error("non-regular Git input");

/** Nonblocking open also covers a path replaced with a FIFO after lookup. */
async function readInput(
  path: string,
  signal: AbortSignal,
  budget: { remaining: number },
): Promise<Buffer | null> {
  signal.throwIfAborted();
  const missing = (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  };
  const before = await stat(path).catch(missing);
  if (!before) return null;
  if (!before.isFile()) throw nonRegularInput;
  if (before.size > MAX_HASHED_INPUT_BYTES) throw new Error("input too large");
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(missing);
  if (!file) return null;
  try {
    signal.throwIfAborted();
    const info = await file.stat();
    if (!info.isFile()) throw nonRegularInput;
    if (info.size > Math.min(budget.remaining, MAX_HASHED_INPUT_BYTES))
      throw new Error("input too large");
    budget.remaining -= info.size;
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error("input shrank");
      offset += bytesRead;
    }
    const after = await file.stat();
    if (
      after.size !== info.size ||
      after.mtimeMs !== info.mtimeMs ||
      after.ctimeMs !== info.ctimeMs
    )
      throw new Error("input changed");
    return bytes;
  } finally {
    await file.close();
  }
}

async function localInputs(
  worktreePath: string,
  config: string,
  git: GitRunner,
  signal: AbortSignal,
  extraPaths: readonly string[],
): Promise<string> {
  if (ALTERNATE_INPUT_ENV.some((name) => process.env[name]))
    throw new Error("alternate Git inputs");
  const budget = { remaining: MAX_TOTAL_HASHED_BYTES };
  const dotGit = join(worktreePath, ".git");
  const info = await stat(dotGit);
  let gitDir = dotGit;
  if (!info.isDirectory()) {
    const match = /^gitdir: (.+)$/m.exec(
      (await readInput(dotGit, signal, budget))?.toString() ?? "",
    );
    if (!match?.[1]) throw new Error("unreadable .git file");
    gitDir = resolve(worktreePath, match[1].trim());
  }
  const commonDir = resolve(
    gitDir,
    (await readInput(join(gitDir, "commondir"), signal, budget))?.toString().trim() || ".",
  );
  const reftable = await stat(join(commonDir, "reftable")).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (reftable) throw new Error("reftable");
  const configured = configValue(config, "core.attributesFile");
  if (configured && (/^~[^/]/.test(configured) || configured.startsWith("%(prefix)")))
    throw new Error("unsupported attributes path");
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const globalAttributes = configured
    ? configured.startsWith("~/")
      ? join(homedir(), configured.slice(2))
      : resolve(worktreePath, configured)
    : join(xdg, "git", "attributes");
  const hash = createHash("sha256");
  const stamp = async (path: string) => {
    const bytes = await readInput(path, signal, budget);
    hash.update(JSON.stringify([path, bytes && createHash("sha256").update(bytes).digest("hex")]));
    return bytes;
  };
  for (const file of [
    join(gitDir, "info", "attributes"),
    join(commonDir, "info", "attributes"),
    join(commonDir, "shallow"),
    join(commonDir, "info", "grafts"),
    join(commonDir, "packed-refs"),
    globalAttributes,
    ...SYSTEM_ATTRIBUTE_FILES,
  ])
    await stamp(file);
  let entries = 0;
  const refs: string[] = [];
  const collect = async (dir: string) => {
    signal.throwIfAborted();
    const handle = await opendir(dir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });
    if (!handle) return;
    for await (const entry of handle) {
      signal.throwIfAborted();
      if (++entries > MAX_REPLACE_REFS) throw new Error("too many replace refs");
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await collect(path);
      else refs.push(path);
    }
  };
  await collect(join(commonDir, "refs", "replace"));
  for (const ref of refs.sort()) {
    if (!/^[0-9a-f]{40,64}\s*$/.test((await stamp(ref))?.toString() ?? ""))
      throw new Error("unsupported replace ref");
  }
  signal.throwIfAborted();
  const inventory = await git(ATTRIBUTE_ARGS, undefined, {
    signal,
    maxOutputBytes: MAX_HASHED_INPUT_BYTES,
  });
  if (Buffer.byteLength(inventory) > MAX_HASHED_INPUT_BYTES)
    throw new Error("attribute inventory too large");
  hash.update(inventory);
  const paths = inventory.split("\0").filter(Boolean);
  if (paths.length > MAX_ATTRIBUTES) throw new Error("too many attributes files");
  const files = new Set(extraPaths);
  for (const record of paths) {
    const path = record.replace(/^[0-7]{6} [0-9a-f]{40,64} [0-3]\t/, "");
    if (path.includes("\uFFFD") || isAbsolute(path) || path.split("/").includes(".."))
      throw new Error("unsupported attributes path");
    files.add(path);
  }
  for (const path of files) await stamp(join(worktreePath, path));
  return hash.digest("hex");
}

async function boundedLocalInputs(
  worktreePath: string,
  config: string,
  git: GitRunner,
  extraPaths: readonly string[],
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      localInputs(worktreePath, config, git, controller.signal, extraPaths).catch((error) =>
        error === nonRegularInput ? nonRegularInput : null,
      ),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, PROBE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads the configuration and the diff-input fingerprint for one checkout. Never throws. */
export async function readGitDiffInputs(
  target: WorktreeTarget,
  git: GitRunner,
  extra: readonly string[],
  fingerprint = true,
  extraPaths: readonly string[] = [],
): Promise<GitDiffInputs> {
  if (!fingerprint || target.kind === "local") {
    const config = await git(["config", "-z", "--list"], undefined, {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxOutputBytes: MAX_HASHED_INPUT_BYTES,
    }).catch(() => null);
    if (config === null || !fingerprint || target.kind !== "local")
      return { config, fingerprint: null };
    const files = await boundedLocalInputs(target.worktreePath, config, git, extraPaths);
    return {
      config,
      fingerprint: typeof files === "string" ? digest([...extra, config, files]) : null,
      ...(files === nonRegularInput ? { unsafeInput: true } : {}),
    };
  }
  const output = await runCommandBuffer(
    "docker",
    [
      "exec",
      "-e",
      "GIT_OPTIONAL_LOCKS=0",
      target.containerId,
      "node",
      "-e",
      CONTAINER_INPUTS_SCRIPT,
      "--",
      target.root ?? "/workspace",
      JSON.stringify(extraPaths),
      ...SAFE_GIT_CONFIG,
    ],
    { timeoutMs: PROBE_TIMEOUT_MS, maxOutputBytes: MAX_HASHED_INPUT_BYTES + 1024 },
  ).then(
    (result) => ({ ok: true, stdout: result.stdout.toString("utf8") }),
    (error: { stdout?: unknown }) => ({
      ok: false,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
    }),
  );
  return parseContainerGitDiffInputs(output.stdout, output.ok, extra);
}

/**
 * {@link CONTAINER_INPUTS_SCRIPT}'s output. A failed run keeps whatever
 * configuration it printed, for the filter drivers, but has no fingerprint.
 */
export function parseContainerGitDiffInputs(
  output: string,
  ok: boolean,
  extra: readonly string[],
): GitDiffInputs {
  const marker = output.indexOf(INPUTS_MARKER);
  if (marker === -1) return { config: null, fingerprint: null };
  const probe = output.slice(marker + INPUTS_MARKER.length);
  return {
    config: output.slice(0, marker),
    ...(probe === UNSAFE_INPUT ? { unsafeInput: true } : {}),
    fingerprint: ok && /^[0-9a-f]{64}$/.test(probe) ? digest([...extra, output]) : null,
  };
}

/** A path whose basename is `.gitattributes`. */
function isAttributesPath(path: unknown): boolean {
  return (
    typeof path === "string" && (path === ".gitattributes" || path.endsWith("/.gitattributes"))
  );
}

/** What an environment scan saw that a tree comparison's reuse depends on. */
export interface GitScanContext {
  /** The commit the scan compared the work tree against. */
  baseOid: string;
}

/**
 * The scan context when its base is known and no attribute changes were
 * reported. The input fingerprint covers files the scan omits.
 */
export function scanAttributesClean(result: {
  baseOid?: string;
  changes: readonly unknown[];
  stats?: { truncated?: boolean };
}): GitScanContext | null {
  if (!result.baseOid || result.stats?.truncated) return null;
  for (const change of result.changes) {
    if (!change || typeof change !== "object") return null;
    const record = change as { path?: unknown; originalPath?: unknown };
    if (isAttributesPath(record.path) || isAttributesPath(record.originalPath)) return null;
  }
  return { baseOid: result.baseOid };
}
