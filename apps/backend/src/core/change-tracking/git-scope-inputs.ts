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
 *
 * Asked for stamps (a scan with a tree-mode scope), the read also lists every
 * file the configuration, the fingerprint and the scan's refs came from, with
 * their stat stamps, so the next scan can reuse all of it without running Git
 * (`git-scope-stamps.ts`).
 */

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { opendir, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { runCommandBuffer } from "../shell.js";
import { SAFE_GIT_CONFIG } from "./capture.js";
import {
  type GitReadStamps,
  localStamp,
  MAX_STAMP_PATHS,
  refCandidates,
  STAMP_JS,
  stampsSettled,
  stampsWithinBounds,
  SYSTEM_CONFIG_FILES,
} from "./git-scope-stamps.js";
import type { GitRunner } from "./git-scopes.js";
import type { WorktreeTarget } from "./worktree-owner.js";

export interface GitDiffInputs {
  /** `git config -z --list` output, or null if filter configuration is unavailable. */
  config: string | null;
  /** Digest of everything above; null when any part could not be read. */
  fingerprint: string | null;
  /** Git itself could block opening a detected non-regular input. */
  unsafeInput?: true;
  /**
   * Stamps of every file the configuration, the fingerprint and the
   * requested refs came from, when requested and settled (`git-scope-stamps.ts`).
   */
  stamps?: GitReadStamps;
}

/** Ask {@link readGitDiffInputs} for stamps covering these refs as well. */
export interface GitStampRequest {
  /** The revisions the scan resolved (`HEAD`, the pull request's base). */
  refs: readonly string[];
  /** When the scan's first Git read started, on this host's clock. */
  startedAt: number;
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
const STAMPS_MARKER = "\0--orkestrator-diff-stamps--\0";
const CONFIG_ARGS = ["config", "-z", "--list", "--show-origin"];
const INCLUDE_KEY = /^(include\.path|includeif\..+\.path)$/i;
const MAX_REF_DEPTH = 4;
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
 * With a refs argument it then prints the stamps of every source file, with
 * its own clock at start, after a second marker.
 */
export const CONTAINER_INPUTS_SCRIPT = String.raw`
const fs = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
${STAMP_JS}
const startedAt = Date.now();
const [, root, extraPaths, refsArg, ...options] = process.argv;
const hash = createHash("sha256");
const git = (args) => execFileSync("git", [...options, ...args], {
  cwd: root, timeout: ${PROBE_TIMEOUT_MS}, maxBuffer: ${MAX_HASHED_INPUT_BYTES},
});
// Each record is an origin, then its key and value.
const listed = git(${JSON.stringify(CONFIG_ARGS)}).toString().split("\0");
const records = [];
for (let i = 0; i + 1 < listed.length; i += 2) records.push([listed[i], listed[i + 1]]);
const config = records.map(([, entry]) => entry + "\0").join("");
process.stdout.write(config);
process.stdout.write(${JSON.stringify(INPUTS_MARKER)});
const unsafe = new Error();
const stamped = new Set();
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
  stamped.add(path);
  const bytes = read(path);
  hash.update(JSON.stringify([path, bytes && createHash("sha256").update(bytes).digest("hex")]));
  return bytes;
}
let gitDir;
let commonDir;
try {
  if (records.some(([, entry]) => /^attr\.tree(?:\n|$)/i.test(entry))) throw new Error();
  if (${JSON.stringify(ALTERNATE_INPUT_ENV)}.some((name) => process.env[name])) throw new Error();
  const dotGit = join(root, ".git");
  gitDir = fs.statSync(dotGit).isDirectory() ? dotGit :
    resolve(root, /^gitdir: (.+)$/m.exec(read(dotGit).toString())[1].trim());
  commonDir = resolve(gitDir, read(join(gitDir, "commondir"))?.toString().trim() || ".");
  if (fs.existsSync(join(commonDir, "reftable"))) throw new Error();
  const configured = records.map(([, entry]) => entry).filter((entry) =>
    entry.split("\n", 1)[0].toLowerCase() === "core.attributesfile").at(-1)?.split("\n").slice(1).join("\n");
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
    stamped.add(dir);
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
    if (file.includes("�") || file.split("/").includes("..")) throw new Error();
    files.add(file);
  }
  for (const file of files) stamp(join(root, file));
  process.stdout.write(hash.digest("hex"));
} catch (error) {
  if (error === unsafe) process.stdout.write(${JSON.stringify(UNSAFE_INPUT)});
  // Mark incomplete fingerprints without printing repository data to stderr.
  process.exitCode = 1;
}
// Stamps for the next scan's reuse (git-scope-stamps.ts). Without them the
// next scan reads again, so any doubt here leaves them out.
if (refsArg && !process.exitCode) {
  try {
    const paths = new Set(stamped);
    const home = process.env.HOME || "";
    const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
    for (const file of [
      join(root, ".gitattributes"), join(root, ".git"), join(gitDir, "commondir"), join(gitDir, "index"),
      join(commonDir, "config"), join(gitDir, "config.worktree"), join(commonDir, "config.worktree"),
      join(home, ".gitconfig"), join(xdg, "git", "config"), ...${JSON.stringify(SYSTEM_CONFIG_FILES)},
      process.env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_SYSTEM,
    ]) if (file) paths.add(resolve(root, file));
    for (const [origin, entry] of records) {
      const key = entry.split("\n", 1)[0];
      const value = entry.slice(key.length + 1);
      const include = ${INCLUDE_KEY}.test(key);
      if (origin === "command line:" && !include) continue;
      if (!origin.startsWith("file:")) throw new Error();
      const file = resolve(root, origin.slice(5));
      paths.add(file);
      if (!include) continue;
      if (value.startsWith("~/")) paths.add(join(home, value.slice(2)));
      else if (value.startsWith("~") || value.includes("%(")) throw new Error();
      else paths.add(resolve(dirname(file), value));
    }
    const refTarget = (path) => {
      let fd;
      try { fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); } catch { return null; }
      try {
        const info = fs.fstatSync(fd);
        if (!info.isFile() || info.size > 4096) return null;
        const bytes = Buffer.alloc(info.size);
        const count = fs.readSync(fd, bytes, 0, bytes.length);
        return /^ref: (\S+)\s*$/.exec(bytes.subarray(0, count).toString())?.[1] ?? null;
      } finally { fs.closeSync(fd); }
    };
    const candidates = (name) => name === "HEAD" ? ["HEAD"] : [name, "refs/" + name,
      "refs/tags/" + name, "refs/heads/" + name, "refs/remotes/" + name, "refs/remotes/" + name + "/HEAD"];
    const follow = (name, depth) => {
      if (depth > ${MAX_REF_DEPTH}) throw new Error();
      for (const rel of candidates(name)) for (const dir of new Set([gitDir, commonDir])) {
        const file = join(dir, rel);
        paths.add(file);
        // A deleted ref has no ctime. Its nearest surviving directory does.
        for (let parent = dirname(file); parent === dir || parent.startsWith(dir + "/"); parent = dirname(parent)) {
          paths.add(parent);
        }
        if (paths.size > ${MAX_STAMP_PATHS}) throw new Error();
        const target = refTarget(file);
        if (target) follow(target, depth + 1);
      }
    };
    for (const name of JSON.parse(refsArg)) follow(String(name), 0);
    const list = [...paths];
    if (list.length > ${MAX_STAMP_PATHS}) throw new Error();
    const values = list.map((file) => stampOf(fs, file));
    process.stdout.write(${JSON.stringify(STAMPS_MARKER)} + JSON.stringify({ startedAt, paths: list, values }));
  } catch {}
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

interface LocalInputs {
  digest: string;
  gitDir: string;
  commonDir: string;
  /** Every file and directory the digest read. */
  stamped: Set<string>;
}

async function localInputs(
  worktreePath: string,
  config: string,
  git: GitRunner,
  signal: AbortSignal,
  extraPaths: readonly string[],
): Promise<LocalInputs> {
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
  const stamped = new Set<string>();
  const stamp = async (path: string) => {
    stamped.add(path);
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
    stamped.add(dir);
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
  return { digest: hash.digest("hex"), gitDir, commonDir, stamped };
}

async function boundedLocalInputs(
  worktreePath: string,
  config: string,
  git: GitRunner,
  extraPaths: readonly string[],
): Promise<LocalInputs | typeof nonRegularInput | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      localInputs(worktreePath, config, git, controller.signal, extraPaths).catch(
        (error): typeof nonRegularInput | null =>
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

/** `git config -z --list --show-origin` output as plain `--list` output and its records. */
export function splitConfigOrigins(output: string): {
  config: string;
  /** Origin (`file:<path>`, `command line:`, …) and `key\nvalue`, in Git's order. */
  records: Array<[string, string]>;
} {
  const parts = output.split("\0");
  const records: Array<[string, string]> = [];
  for (let index = 0; index + 1 < parts.length; index += 2)
    records.push([parts[index]!, parts[index + 1]!]);
  return { config: records.map(([, entry]) => `${entry}\0`).join(""), records };
}

/**
 * The configuration files Git reads or would read if they appeared, with
 * every include target. Null for a configuration a stamp cannot follow (an
 * include it cannot resolve or a non-file origin).
 */
function configStampPaths(
  records: ReadonlyArray<[string, string]>,
  root: string,
  gitDir: string,
  commonDir: string,
): string[] | null {
  const home = process.env.HOME || homedir();
  const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
  const paths = [
    // Ancestor attributes are stamped through `extraPaths`; the root's
    // applies to every path, including one at the top level.
    join(root, ".gitattributes"),
    join(root, ".git"),
    join(gitDir, "commondir"),
    join(gitDir, "index"),
    join(commonDir, "config"),
    join(gitDir, "config.worktree"),
    join(commonDir, "config.worktree"),
    join(home, ".gitconfig"),
    join(xdg, "git", "config"),
    ...SYSTEM_CONFIG_FILES,
    ...[process.env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_SYSTEM]
      .filter((file): file is string => !!file)
      .map((file) => resolve(root, file)),
  ];
  for (const [origin, entry] of records) {
    const newline = entry.indexOf("\n");
    const key = newline === -1 ? entry : entry.slice(0, newline);
    const value = newline === -1 ? "" : entry.slice(newline + 1);
    const include = INCLUDE_KEY.test(key);
    if (origin === "command line:" && !include) continue;
    if (!origin.startsWith("file:")) return null;
    const file = resolve(root, origin.slice("file:".length));
    paths.push(file);
    if (!include) continue;
    if (value.startsWith("~/")) paths.push(join(home, value.slice(2)));
    else if (value.startsWith("~") || value.includes("%(")) return null;
    else paths.push(resolve(dirname(file), value));
  }
  return paths;
}

/** The symbolic target of a loose ref file (`ref: refs/heads/main`), if it is one. */
async function refTarget(path: string): Promise<string | null> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => null);
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 4096) return null;
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length);
    return /^ref: (\S+)\s*$/.exec(bytes.subarray(0, bytesRead).toString())?.[1] ?? null;
  } finally {
    await file.close();
  }
}

/** Every loose ref file `refs` resolve through, following symbolic refs. Null past the depth bound. */
async function refStampPaths(
  refs: readonly string[],
  gitDir: string,
  commonDir: string,
): Promise<string[] | null> {
  const paths = new Set<string>();
  const follow = async (name: string, depth: number): Promise<boolean> => {
    if (depth > MAX_REF_DEPTH) return false;
    for (const relative of refCandidates(name)) {
      for (const dir of new Set([gitDir, commonDir])) {
        const file = join(dir, relative);
        paths.add(file);
        // Include ancestors in case Git removed an empty ref directory too.
        for (
          let parent = dirname(file);
          parent === dir || parent.startsWith(dir + sep);
          parent = dirname(parent)
        ) {
          paths.add(parent);
        }
        if (paths.size > MAX_STAMP_PATHS) return false;
        const target = await refTarget(file);
        if (target && !(await follow(target, depth + 1))) return false;
      }
    }
    return true;
  };
  for (const ref of refs) if (!(await follow(ref, 0))) return null;
  return [...paths];
}

/** Stamps of `paths`, or none when they are out of bounds, unreadable or not yet settled. */
async function localStamps(
  paths: Iterable<string>,
  startedAt: number,
): Promise<GitReadStamps | undefined> {
  const list = [...new Set(paths)];
  if (!stampsWithinBounds(list)) return undefined;
  const values = await Promise.all(list.map(localStamp)).catch(() => null);
  return values && stampsSettled(values, startedAt) ? { paths: list, values } : undefined;
}

/**
 * Reads the configuration and the diff-input fingerprint for one checkout,
 * with stamps of their sources when `stamp` asks for them. Never throws.
 */
export async function readGitDiffInputs(
  target: WorktreeTarget,
  git: GitRunner,
  extra: readonly string[],
  fingerprint = true,
  extraPaths: readonly string[] = [],
  stamp?: GitStampRequest,
): Promise<GitDiffInputs> {
  if (!fingerprint || target.kind === "local") {
    const listed = await git(CONFIG_ARGS, undefined, {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxOutputBytes: MAX_HASHED_INPUT_BYTES,
    }).catch(() => null);
    if (listed === null) return { config: null, fingerprint: null };
    const { config, records } = splitConfigOrigins(listed);
    // The configured attribute tree may resolve through a moving ref.
    if (
      !fingerprint ||
      target.kind !== "local" ||
      records.some(([, entry]) => /^attr\.tree(?:\n|$)/i.test(entry))
    ) {
      return { config, fingerprint: null };
    }
    const files = await boundedLocalInputs(target.worktreePath, config, git, extraPaths);
    if (files === null || files instanceof Error) {
      return {
        config,
        fingerprint: null,
        ...(files === nonRegularInput ? { unsafeInput: true } : {}),
      };
    }
    const inputs: GitDiffInputs = { config, fingerprint: digest([...extra, config, files.digest]) };
    if (!stamp) return inputs;
    const configPaths = configStampPaths(
      records,
      target.worktreePath,
      files.gitDir,
      files.commonDir,
    );
    const refPaths =
      configPaths && (await refStampPaths(stamp.refs, files.gitDir, files.commonDir));
    const stamps =
      configPaths && refPaths
        ? await localStamps([...files.stamped, ...configPaths, ...refPaths], stamp.startedAt)
        : undefined;
    return stamps ? { ...inputs, stamps } : inputs;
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
      stamp ? JSON.stringify(stamp.refs) : "",
      ...SAFE_GIT_CONFIG,
    ],
    {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxOutputBytes: MAX_HASHED_INPUT_BYTES + MAX_STAMP_PATHS * 512 + 1024,
    },
  ).then(
    (result) => ({ ok: true, stdout: result.stdout.toString("utf8") }),
    (error: { stdout?: unknown }) => ({
      ok: false,
      stdout: typeof error?.stdout === "string" ? error.stdout : "",
    }),
  );
  return parseContainerGitDiffInputs(
    output.stdout,
    output.ok,
    extra,
    stamp ? { startedAt: stamp.startedAt, returnedAt: Date.now() } : undefined,
  );
}

/**
 * {@link CONTAINER_INPUTS_SCRIPT}'s output. A failed run keeps whatever
 * configuration it printed, for the filter drivers, but has no fingerprint.
 * Stamps are kept only when settled: the helper reports its own clock at
 * start, which is moved back by the host's time from `startedAt` to
 * `returnedAt` so a write the host's earlier reads may have missed counts.
 */
export function parseContainerGitDiffInputs(
  output: string,
  ok: boolean,
  extra: readonly string[],
  clock?: { startedAt: number; returnedAt: number },
): GitDiffInputs {
  const stampsAt = output.indexOf(STAMPS_MARKER);
  const body = stampsAt === -1 ? output : output.slice(0, stampsAt);
  const marker = body.indexOf(INPUTS_MARKER);
  if (marker === -1) return { config: null, fingerprint: null };
  const probe = body.slice(marker + INPUTS_MARKER.length);
  const fingerprint = ok && /^[0-9a-f]{64}$/.test(probe) ? digest([...extra, body]) : null;
  const inputs: GitDiffInputs = {
    config: body.slice(0, marker),
    ...(probe === UNSAFE_INPUT ? { unsafeInput: true } : {}),
    fingerprint,
  };
  if (!fingerprint || !clock || stampsAt === -1) return inputs;
  const stamps = parseContainerStamps(output.slice(stampsAt + STAMPS_MARKER.length));
  if (!stamps) return inputs;
  const readStartedAt = stamps.startedAt - Math.max(0, clock.returnedAt - clock.startedAt);
  return stampsSettled(stamps.values, readStartedAt)
    ? { ...inputs, stamps: { paths: stamps.paths, values: stamps.values } }
    : inputs;
}

function parseContainerStamps(
  json: string,
): { startedAt: number; paths: string[]; values: string[] } | null {
  try {
    const parsed = JSON.parse(json) as { startedAt?: unknown; paths?: unknown; values?: unknown };
    const { startedAt, paths, values } = parsed;
    if (
      typeof startedAt !== "number" ||
      !Array.isArray(paths) ||
      !Array.isArray(values) ||
      paths.length !== values.length ||
      ![...paths, ...values].every((item) => typeof item === "string") ||
      !stampsWithinBounds(paths as string[])
    )
      return null;
    return { startedAt, paths: paths as string[], values: values as string[] };
  } catch {
    return null;
  }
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
