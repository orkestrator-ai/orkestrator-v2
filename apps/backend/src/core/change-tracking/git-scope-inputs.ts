/**
 * The inputs a Git tree comparison depends on besides its two commits
 * (efficiency plan 3003, S-7). `git diff <a> <b>` and `git merge-base` answer
 * differently, with both commits fixed, when any of these changes:
 *
 * - configuration (diff algorithm, rename limit, `core.attributesFile`, …);
 * - attribute files outside the work tree (`info/attributes`, the global
 *   and system files);
 * - history Git can see (`shallow`, `info/grafts`, `refs/replace/`);
 * - the work tree's own `.gitattributes`, which the environment scan reports
 *   (see {@link scanAttributesClean}).
 *
 * {@link readGitDiffInputs} reads them all in the one configuration read every
 * scan already made for its filter drivers: locally one `git config` plus file
 * reads in this process, in a container one `docker exec`. Its fingerprint
 * keys a tree comparison a later scan may reuse without running Git. A
 * fingerprint that could not be read is `null`, which never matches.
 */

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { runCommandBuffer } from "../shell.js";
import { SAFE_GIT_CONFIG } from "./capture.js";
import type { GitRunner } from "./git-scopes.js";
import type { WorktreeTarget } from "./worktree-owner.js";

export interface GitDiffInputs {
  /** `git config -z --list` output; empty when the read failed. */
  config: string;
  /** Digest of everything above; null when any part could not be read. */
  fingerprint: string | null;
}

/** A file larger than this is fingerprinted by its stat, not its bytes. */
const MAX_HASHED_INPUT_BYTES = 4 * 1024 * 1024;
/** Loose replace refs read before giving up on a fingerprint. */
const MAX_REPLACE_REFS = 256;
const SYSTEM_ATTRIBUTE_FILES = [
  "/etc/gitattributes",
  "/usr/local/etc/gitattributes",
  "/opt/homebrew/etc/gitattributes",
];
const INPUTS_MARKER = "\0--orkestrator-diff-inputs--\0";

/**
 * The container half: one exec prints the configuration, then a digest of
 * each input file and the replace refs. Positional arguments are the root
 * and Git's hardening options, so nothing is interpolated into the script.
 */
export const CONTAINER_INPUTS_SCRIPT = `
root=$1; shift
cd -- "$root" || exit 1
git "$@" config -z --list || exit 1
printf '\\0--orkestrator-diff-inputs--\\0'
gd=$(git "$@" rev-parse --git-dir) || exit 1
cd_=$(git "$@" rev-parse --git-common-dir) || exit 1
[ -e "$cd_/reftable" ] && exit 1
ga=$(git "$@" config --type=path --get core.attributesFile) || ga="\${XDG_CONFIG_HOME:-$HOME/.config}/git/attributes"
for f in "$gd/info/attributes" "$cd_/info/attributes" "$cd_/shallow" "$cd_/info/grafts" "$ga" /etc/gitattributes; do
  if [ -e "$f" ]; then printf '%s ' "$f"; git "$@" hash-object --no-filters -- "$f" || exit 1; else printf '%s -\\n' "$f"; fi
done
printf 'replace\\n'
git "$@" for-each-ref --format='%(refname) %(objectname)' refs/replace/ || exit 1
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

/** A file's bytes as a digest, its stat when large, `-` when absent. Throws on anything else. */
async function fileStamp(path: string): Promise<string> {
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return `${path} -`;
    throw error;
  }
  if (info.size > MAX_HASHED_INPUT_BYTES) {
    return `${path} stat ${info.size} ${info.mtimeMs} ${info.ino}`;
  }
  return `${path} ${digest([(await readFile(path)).toString("binary")])}`;
}

/** Loose replace refs under `dir`, recursively, as `name oid` lines. Throws past the bound. */
async function looseReplaceRefs(dir: string, prefix = "refs/replace/"): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      lines.push(...(await looseReplaceRefs(path, `${prefix}${entry.name}/`)));
    else lines.push(`${prefix}${entry.name} ${(await readFile(path, "utf8")).trim()}`);
    if (lines.length > MAX_REPLACE_REFS) throw new Error("too many replace refs");
  }
  return lines.sort();
}

/** `<worktree>/.git` as a directory, or the `gitdir:` file a linked worktree has. */
async function gitDirs(worktreePath: string): Promise<{ gitDir: string; commonDir: string }> {
  const dotGit = join(worktreePath, ".git");
  const info = await stat(dotGit);
  let gitDir = dotGit;
  if (!info.isDirectory()) {
    const match = /^gitdir: (.+)$/m.exec(await readFile(dotGit, "utf8"));
    if (!match?.[1]) throw new Error("unreadable .git file");
    gitDir = resolve(worktreePath, match[1].trim());
  }
  let commonDir = gitDir;
  try {
    const common = (await readFile(join(gitDir, "commondir"), "utf8")).trim();
    commonDir = isAbsolute(common) ? common : resolve(gitDir, common);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { gitDir, commonDir };
}

async function localInputs(worktreePath: string, config: string): Promise<string> {
  const { gitDir, commonDir } = await gitDirs(worktreePath);
  // Reftable keeps refs in binary tables this reader does not parse.
  const reftable = await stat(join(commonDir, "reftable")).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (reftable) throw new Error("reftable");
  const configured = configValue(config, "core.attributesFile");
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const globalAttributes = configured
    ? configured.startsWith("~/")
      ? join(homedir(), configured.slice(2))
      : resolve(worktreePath, configured)
    : join(xdg, "git", "attributes");
  const files = [
    join(gitDir, "info", "attributes"),
    join(commonDir, "info", "attributes"),
    join(commonDir, "shallow"),
    join(commonDir, "info", "grafts"),
    globalAttributes,
    ...SYSTEM_ATTRIBUTE_FILES,
  ];
  const stamps = await Promise.all(files.map(fileStamp));
  let packedReplace: string[] = [];
  try {
    packedReplace = (await readFile(join(commonDir, "packed-refs"), "utf8"))
      .split("\n")
      .filter((line) => / refs\/replace\//.test(line));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const loose = await looseReplaceRefs(join(commonDir, "refs", "replace"));
  return [...stamps, "replace", ...packedReplace, ...loose].join("\n");
}

/** Reads the configuration and the diff-input fingerprint for one checkout. Never throws. */
export async function readGitDiffInputs(
  target: WorktreeTarget,
  git: GitRunner,
  extra: readonly string[],
): Promise<GitDiffInputs> {
  if (target.kind === "local") {
    const config = await git(["config", "-z", "--list"]).catch(() => null);
    if (config === null) return { config: "", fingerprint: null };
    const files = await localInputs(target.worktreePath, config).catch(() => null);
    return {
      config,
      fingerprint: files === null ? null : digest([...extra, config, files]),
    };
  }
  const output = await runCommandBuffer(
    "docker",
    [
      "exec",
      "-e",
      "GIT_OPTIONAL_LOCKS=0",
      target.containerId,
      "sh",
      "-c",
      CONTAINER_INPUTS_SCRIPT,
      "sh",
      target.root ?? "/workspace",
      ...SAFE_GIT_CONFIG,
    ],
    { timeoutMs: 60_000 },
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
  if (marker === -1) return { config: "", fingerprint: null };
  return {
    config: output.slice(0, marker),
    fingerprint: ok ? digest([...extra, output]) : null,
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
 * The scan's context when it shows every work-tree `.gitattributes` equal to
 * the scan's base commit, so the work tree's attributes are fixed by that
 * commit; null otherwise (truncated, no base, or an attributes file changed).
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
