/**
 * Which files of a workspace are still as its setup left them.
 *
 * Setup copies project files into a new environment (`filesToCopy`, the
 * "Environment Files" setting, a container's `opencode.json`). One of them can
 * be a file the branch has committed with other contents, and then the
 * workspace starts with a change nobody made there. A `filesToCopy` file the
 * user has not changed is left to Git instead, and so is any of them in a
 * container (`listed-project-files.ts`).
 *
 * What setup wrote is told from its contents, never from the path alone:
 *
 * - A local worktree gets a record at creation: a hash of each copied file, in
 *   the worktree's own Git folder, where it goes away with the worktree.
 * - A worktree from before the record is compared with the project folder's
 *   copy of the files the project is configured to copy.
 * - A container keeps the copies its setup read, so it needs no record.
 *
 * A file that matches none of these counts as somebody's work.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Environment } from "./models.js";
import { isProjectHomeEnvironment } from "./project-home-environment.js";
import { runCommand } from "./shell.js";

const RECORD_FILE = "orkestrator-setup-files.json";

interface FileVersion {
  sha256: string;
  /** The only part of a file's mode that Git tracks. */
  executable: boolean;
}

/** A regular file's version; null for anything else, a link included. */
async function readVersion(file: string): Promise<FileVersion | null> {
  try {
    const stats = await fs.lstat(file);
    if (!stats.isFile()) return null;
    const sha256 = createHash("sha256")
      .update(await fs.readFile(file))
      .digest("hex");
    return { sha256, executable: (stats.mode & 0o100) !== 0 };
  } catch {
    return null;
  }
}

async function recordPath(worktreePath: string): Promise<string> {
  const { stdout } = await runCommand("git", ["rev-parse", "--git-path", RECORD_FILE], {
    cwd: worktreePath,
    timeoutMs: 10_000,
  });
  return path.resolve(worktreePath, stdout.trim());
}

/**
 * Remembers what setup copied into a new local worktree. Only files that
 * differ from the commit: setup changed nothing about the others. Written even
 * when nothing was copied, so that a file left to Git is never compared with
 * the project folder's older copy. Never throws, because an environment works
 * without its record.
 */
export async function recordSetupFiles(
  worktreePath: string,
  copied: readonly string[],
): Promise<void> {
  try {
    // Without a path, `git status` would scan the whole worktree.
    const { stdout } =
      copied.length === 0
        ? { stdout: "" }
        : await runCommand(
            "git",
            [
              "--no-optional-locks",
              "--literal-pathspecs",
              "status",
              "--porcelain",
              "-z",
              "--no-renames",
              "--untracked-files=all",
              "--ignored",
              "--",
              ...copied,
            ],
            { cwd: worktreePath, timeoutMs: 30_000 },
          );
    const changed = new Set(stdout.split("\0").map((entry) => entry.slice(3)));
    const files: Record<string, FileVersion> = {};
    for (const file of new Set(copied)) {
      const version = changed.has(file) ? await readVersion(path.join(worktreePath, file)) : null;
      if (version) files[file] = version;
    }
    await fs.writeFile(await recordPath(worktreePath), JSON.stringify({ version: 1, files }), {
      mode: 0o600,
    });
  } catch {
    // Without the record the project folder's copies are compared.
  }
}

async function readRecord(worktreePath: string): Promise<Map<string, FileVersion> | null> {
  try {
    const record = JSON.parse(await fs.readFile(await recordPath(worktreePath), "utf8"));
    if (record?.version !== 1 || typeof record.files !== "object" || !record.files) return null;
    return new Map(Object.entries(record.files as Record<string, FileVersion>));
  } catch {
    return null;
  }
}

/** The project folder's present copies of the files setup is configured to copy. */
async function projectCopies(project: SetupProject | null): Promise<Map<string, FileVersion>> {
  const versions = new Map<string, FileVersion>();
  if (!project) return versions;
  for (const file of new Set([".env", ".env.local", ...project.filesToCopy])) {
    // Setup follows a link inside the project folder.
    const source = await fs.realpath(path.join(project.localPath, file)).catch(() => null);
    const version = source && (await readVersion(source));
    if (version) versions.set(file, version);
  }
  return versions;
}

const CONTAINER_ALIAS = "orkestrator-setup-files";
/**
 * Compares the workspace with the inputs `docker/workspace-setup.sh` copied
 * from, by the same rules: the relayed input wins over the mounted one, and an
 * `opencode.json` without a model gets the default one. A copy keeps the mode
 * of a file that was there, so a changed mode is not setup's.
 */
const CONTAINER_SCRIPT = `!compare() {
root=$1
input() {
  if [ -e "$root/run/orkestrator-inputs/$1" ] && [ ! -L "$root/run/orkestrator-inputs/$1" ]; then
    printf '%s\\n' "$root/run/orkestrator-inputs/$1"
  else
    printf '%s\\n' "$root/$1"
  fi
}
same() {
  if [ ! -f "$2" ] || [ -L "$2" ] || ! cmp -s -- "$1" "$2"; then return 0; fi
  if git --literal-pathspecs diff --summary HEAD -- "$2" | grep -q '^ mode change'; then return 0; fi
  printf '%s\\000' "$2"
}
env=$(input project-env)
same "$env/.env" .env
same "$env/.env.local" .env.local
if [ -d "$root/project-files" ]; then
  (cd "$root/project-files" && find . -type f) | while IFS= read -r file; do
    same "$root/project-files/\${file#./}" "\${file#./}"
  done
fi
config=$(input opencode-project-json)
if [ -f "$config" ]; then
  if jq -e .model "$config" >/dev/null 2>&1; then
    same "$config" opencode.json
  else
    jq --arg model "\${OPENCODE_MODEL:-opencode/claude-sonnet-5}" '. + {"model": $model}' "$config" 2>/dev/null |
      same - opencode.json
  fi
fi
return 0
}; compare`;

export interface SetupProject {
  /** The project folder on this machine. */
  localPath: string;
  /** The files it is configured to copy, normalized. */
  filesToCopy: readonly string[];
}

export interface SetupFileSources {
  /** Runs Git in the environment's workspace, on the host or in its container. */
  git(environment: Environment, args: string[]): Promise<string>;
  project(environment: Environment): Promise<SetupProject | null>;
  /** Where a container's inputs are mounted; another folder only in tests. */
  containerRoot?: string;
}

/**
 * The files setup copied into the workspace that still are exactly as it left
 * them, tracked or not. Empty for the project's own checkout, which has no
 * setup: there every change is the user's.
 */
export async function unchangedSetupFiles(
  environment: Environment,
  sources: SetupFileSources,
): Promise<ReadonlySet<string>> {
  if (isProjectHomeEnvironment(environment)) return new Set();
  if (environment.environmentType !== "local") {
    const output = await sources.git(environment, [
      "-c",
      `alias.${CONTAINER_ALIAS}=${CONTAINER_SCRIPT}`,
      CONTAINER_ALIAS,
      sources.containerRoot ?? "",
    ]);
    return new Set(output.split("\0").filter(Boolean));
  }
  const root = environment.worktreePath;
  if (!root) return new Set();
  const versions =
    (await readRecord(root)) ?? (await projectCopies(await sources.project(environment)));
  const unchanged = new Set<string>();
  for (const [file, version] of versions) {
    const now = await readVersion(path.join(root, file));
    if (now?.sha256 === version.sha256 && now.executable === version.executable)
      unchanged.add(file);
  }
  return unchanged;
}
