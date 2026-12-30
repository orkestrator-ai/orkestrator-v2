/**
 * Which files of a project's files-to-copy list are left to Git.
 *
 * The list is meant for files Git does not have, such as local configuration
 * and secrets. A listed file that Git tracks in the environment's commit is
 * already there, and the project folder can be behind: copying its version
 * would start the environment with an old file that looks like an agent's
 * change. So Git's version stays, unless the user changed the file in the
 * project folder without committing it: then they want that version.
 *
 * Two questions decide it, and a container answers them at different times:
 *
 * - Has the user changed the project folder's copy? Asked while its files are
 *   read, and for a container recorded on it as a label.
 * - Does the environment's commit track the file? A local worktree is asked at
 *   once. A container's repository exists only after its clone, so there the
 *   staged copy is dropped between the clone and the setup script that would
 *   copy it into the workspace.
 *
 * When Git cannot answer, the file is copied and the setup log says so.
 * Nothing here writes to the project folder.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { formatLogError } from "@orkestrator/protocol/logger";
import {
  DOCKER_LABEL_PROJECT_FILES_UNCHANGED,
  DOCKER_LABEL_PROJECT_FILES_UNKNOWN,
} from "./constants.js";
import { CONTAINER_ROOT_USER_ARGS } from "./containers/index.js";
import { runCommand } from "./shell.js";

type Git = (args: string[]) => Promise<string>;

/** What Git says about the project folder's copies of the listed files. */
export interface ProjectCopies {
  /** The user has no version of their own of these. */
  unchanged: string[];
  /** Git could not say. */
  unknown: string[];
}

export interface ListedFileDecision {
  /** Tracked by the environment's commit and not changed by the user. */
  leftToGit: string[];
  /** Tracked by the environment's commit and changed by the user. */
  userVersion: string[];
  /** Copied because Git could not answer. */
  unknown: string[];
}

function projectGit(cwd: string): Git {
  return async (args) =>
    (
      await runCommand(
        "git",
        ["-c", "core.fsmonitor=false", "--no-optional-locks", "--literal-pathspecs", ...args],
        { cwd, timeoutMs: 30_000 },
      )
    ).stdout;
}

const records = (output: string): string[] => output.split("\0").filter(Boolean);

/**
 * Sorts the listed files by whether the user changed them in the project
 * folder. Changed means different from the folder's own commit, staged or
 * not, and any file that commit does not track. `git update-index
 * --skip-worktree` and `--assume-unchanged` hide a change from Git's own
 * comparison, so the contents of such a file are compared here.
 *
 * `seeded` names the files another machine sent because this project folder
 * lacks them: with no copy here there is no change of the user's to keep.
 */
export async function readProjectCopies(
  projectPath: string,
  files: readonly string[],
  seeded: readonly string[] = [],
): Promise<ProjectCopies> {
  if (files.length === 0) return { unchanged: [], unknown: [] };
  const absentHere = new Set<string>();
  for (const file of seeded) {
    const stats = await fs.lstat(path.join(projectPath, file)).catch(() => null);
    if (!stats) absentHere.add(file);
  }
  const present = files.filter((file) => !absentHere.has(file));
  const unchanged = new Set(absentHere);
  const inOrder = () => files.filter((file) => unchanged.has(file));
  if (present.length === 0) return { unchanged: inOrder(), unknown: [] };

  const git = projectGit(projectPath);
  try {
    const changed = new Set(
      records(
        await git([
          "-c",
          "diff.autoRefreshIndex=true",
          "diff",
          "--name-only",
          "--no-renames",
          "--no-ext-diff",
          "--relative",
          "-z",
          "HEAD",
          "--",
          ...present,
        ]),
      ),
    );
    const listed = new Set(present);
    for (const record of records(await git(["ls-files", "-z", "-s", "-v", "--", ...present]))) {
      // `<tag> <mode> <object> <stage>\t<path>`; a lower-case or `S` tag is a hidden file.
      const entry = /^(\S) \d+ ([0-9a-f]+) \d\t(.*)$/s.exec(record);
      const [, tag = "", object = "", file = ""] = entry ?? [];
      if (!listed.has(file) || changed.has(file)) continue;
      if (/[a-zS]/.test(tag) && !(await hasContents(git, projectPath, file, object))) continue;
      unchanged.add(file);
    }
    return { unchanged: inOrder(), unknown: [] };
  } catch {
    return { unchanged: files.filter((file) => absentHere.has(file)), unknown: present };
  }
}

async function hasContents(git: Git, root: string, file: string, object: string): Promise<boolean> {
  const stats = await fs.lstat(path.join(root, file)).catch(() => null);
  return Boolean(stats?.isFile()) && (await git(["hash-object", "--", file])).trim() === object;
}

/** The listed files the commit checked out in a workspace tracks. */
async function trackedFiles(git: Git, files: readonly string[]): Promise<Set<string>> {
  const tracked = new Set<string>();
  const output = await git(["ls-tree", "-z", "--full-tree", "HEAD", "--", ...files]);
  for (const record of records(output)) {
    const tab = record.indexOf("\t");
    if (record.slice(0, tab).split(" ")[1] === "blob") tracked.add(record.slice(tab + 1));
  }
  return tracked;
}

function decide(
  files: readonly string[],
  copies: ProjectCopies,
  tracked: ReadonlySet<string>,
): ListedFileDecision {
  const unchanged = new Set(copies.unchanged);
  const unknown = new Set(copies.unknown);
  const inCommit = files.filter((file) => tracked.has(file));
  return {
    leftToGit: inCommit.filter((file) => unchanged.has(file)),
    userVersion: inCommit.filter((file) => !unchanged.has(file) && !unknown.has(file)),
    unknown: inCommit.filter((file) => unknown.has(file)),
  };
}

/** The decision for a local worktree that was just checked out. */
export async function decideWorktreeFiles(
  projectPath: string,
  worktreePath: string,
  files: readonly string[],
  seeded: readonly string[],
): Promise<ListedFileDecision> {
  if (files.length === 0) return { leftToGit: [], userVersion: [], unknown: [] };
  let tracked: Set<string>;
  try {
    tracked = await trackedFiles(projectGit(worktreePath), files);
  } catch {
    return { leftToGit: [], userVersion: [], unknown: [...files] };
  }
  const inCommit = files.filter((file) => tracked.has(file));
  return decide(files, await readProjectCopies(projectPath, inCommit, seeded), tracked);
}

/** Docker passes a label as one argument, which Linux bounds at 128 KiB. */
const LABEL_MAX_CHARS = 60_000;

/**
 * Labels that carry `readProjectCopies` to the container's setup. Names are
 * URI-encoded, so none can hold the separator. Files past the bound are
 * recorded as neither, and are copied.
 */
export function projectCopiesLabelArguments(copies: ProjectCopies): string[] {
  const label = (name: string, files: readonly string[]): string[] => {
    let value = "";
    for (const file of files) {
      const next = `${value}${value && ","}${encodeURIComponent(file)}`;
      if (next.length > LABEL_MAX_CHARS) break;
      value = next;
    }
    return value ? ["--label", `${name}=${value}`] : [];
  };
  return [
    ...label(DOCKER_LABEL_PROJECT_FILES_UNCHANGED, copies.unchanged),
    ...label(DOCKER_LABEL_PROJECT_FILES_UNKNOWN, copies.unknown),
  ];
}

function parseLabel(value: string | undefined): string[] {
  try {
    return (value ?? "").split(",").filter(Boolean).map(decodeURIComponent);
  } catch {
    return [];
  }
}

/** Where a rootless container's entrypoint relays its inputs; setup reads there first. */
const INPUT_ROOTS = ["", "/run/orkestrator-inputs"];
/** The staged inputs `docker/workspace-setup.sh` copies into the workspace. */
const STAGED_INPUTS = ["project-files", "project-env", "opencode-project-json"];

/**
 * Deletes staged copies. `find -delete` never follows a link, so root removes
 * nothing outside the staged folders even if `node` owns one of them.
 */
const DROP_STAGED_COPIES_SCRIPT = `set -e
for staged in ${INPUT_ROOTS.flatMap((root) => STAGED_INPUTS.map((input) => `${root}/${input}`)).join(" ")}; do
  if [ -e "$staged" ] && [ ! -L "$staged" ]; then
    find "$staged" -type f '(' "$@" ')' -delete
  fi
done`;

function dropStagedCopiesArguments(targets: readonly string[]): string[] {
  return targets
    .flatMap((target) => INPUT_ROOTS.map((root) => `${root}/${target}`))
    .flatMap((staged, index) => [
      ...(index > 0 ? ["-o"] : []),
      "-path",
      staged.replace(/[*?[\]\\]/g, "\\$&"),
    ]);
}

/**
 * The decision for a container whose repository is cloned and whose setup
 * script has not run: drops the staged copy of every file left to Git, so that
 * script does not copy it. Works on every image, because the image's own
 * script only finds fewer files. `stagedTarget` maps a listed file to its path
 * below the container root. Never throws: a file it could not drop is copied.
 */
export async function leaveContainerFilesToGit(
  containerId: string,
  stagedTarget: (file: string) => string,
): Promise<ListedFileDecision & { error?: ReturnType<typeof formatLogError> }> {
  const copies: ProjectCopies = { unchanged: [], unknown: [] };
  try {
    const { stdout } = await runCommand(
      "docker",
      ["inspect", "-f", "{{ json .Config.Labels }}", containerId],
      { timeoutMs: 10_000 },
    );
    const labels = (JSON.parse(stdout) ?? {}) as Record<string, string>;
    copies.unchanged = parseLabel(labels[DOCKER_LABEL_PROJECT_FILES_UNCHANGED]);
    copies.unknown = parseLabel(labels[DOCKER_LABEL_PROJECT_FILES_UNKNOWN]);
  } catch (error) {
    return { leftToGit: [], userVersion: [], unknown: [], error: formatLogError(error) };
  }
  const files = [...copies.unchanged, ...copies.unknown];
  if (files.length === 0) return { leftToGit: [], userVersion: [], unknown: [] };
  try {
    const git: Git = async (args) =>
      (
        await runCommand(
          "docker",
          ["exec", containerId, "git", "--literal-pathspecs", "-C", "/workspace", ...args],
          { timeoutMs: 30_000 },
        )
      ).stdout;
    const decision = decide(files, copies, await trackedFiles(git, files));
    if (decision.leftToGit.length > 0) {
      await runCommand(
        "docker",
        [
          "exec",
          ...CONTAINER_ROOT_USER_ARGS,
          containerId,
          "sh",
          "-c",
          DROP_STAGED_COPIES_SCRIPT,
          "sh",
          ...dropStagedCopiesArguments(decision.leftToGit.map(stagedTarget)),
        ],
        { timeoutMs: 30_000 },
      );
    }
    return decision;
  } catch (error) {
    return { leftToGit: [], userVersion: [], unknown: files, error: formatLogError(error) };
  }
}

/** One line per listed file whose copy did not simply go ahead, for the setup log. */
export function formatListedFileDecision(
  decision: Pick<ListedFileDecision, "leftToGit" | "unknown">,
): string[] {
  return [
    ...decision.leftToGit.map(
      (file) =>
        `[orkestrator] Left ${file} to Git: the environment's commit has it, and the project ` +
        "folder has no uncommitted change to it.",
    ),
    ...decision.unknown.map(
      (file) =>
        `[orkestrator] Copied ${file} from the project folder: Git could not say whether ` +
        "its own version should stay.",
    ),
  ];
}
