/**
 * Which project files are left to Git instead of copied into an environment.
 *
 * That is asked about the project's files-to-copy list and, in a container,
 * also about the other files copied from the project folder: the matches of
 * the "Environment Files" setting and `opencode.json`. A local worktree never
 * replaces a committed file with one of those, so there only the list is asked.
 *
 * These copies are meant for files Git does not have, such as local
 * configuration and secrets. A file that Git tracks in the environment's
 * commit is already there, and the project folder can be behind: copying its
 * version would start the environment with an old file that looks like an
 * agent's change. So Git's version stays, unless the user changed the file in
 * the project folder without committing it: then they want that version.
 *
 * A project folder can also be from before the file was tracked. Its own commit
 * then says nothing about its copy, so the history of the environment's commit
 * is asked: contents that Git had for the file at some point are an older copy,
 * and any others are the user's. A file the user staged there is not such a
 * copy: adding it was a change they made.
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
 * A Git filter, such as git-crypt's, can keep a file in the commit in another
 * form. A container's clone does not have the project folder's filters, so
 * Git's version would arrive there encrypted: a container gets the project
 * folder's copy of such a file. A local worktree shares the project's filters.
 *
 * A listed file the project folder does not have is left to the commit as
 * well, and is an error only when the commit lacks it too.
 *
 * When Git cannot answer, the file is copied and the setup log says so.
 * Nothing here writes to the project folder, its Git index included.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { formatLogError } from "@orkestrator/protocol/logger";
import { DOCKER_LABEL_PROJECT_FILES_STATE } from "./constants.js";
import { CONTAINER_ROOT_USER_ARGS } from "./containers/index.js";
import {
  LOCK_FREE_GIT_READ_ARGS,
  parseGitDiffSummary,
  withoutStatOnlyModifications,
} from "./git/index.js";
import { runCommand } from "./shell.js";

type Git = (args: string[], stdin?: Buffer) => Promise<string>;

const COPY_STATES = [
  "unchanged",
  "changed",
  "untracked",
  "unknown",
  "missing",
  "filtered",
] as const;
type CopyState = (typeof COPY_STATES)[number];

/**
 * The files by what the project folder says about its copies:
 *
 * - `unchanged`: the user has no version of their own;
 * - `changed`: the user does;
 * - `untracked`: neither the folder's own commit nor its index has the file, so
 *   only the history of the environment's commit can tell the user's version
 *   from an older one;
 * - `unknown`: Git could not say;
 * - `missing`: there is no copy, here or from another machine;
 * - `filtered`: the user has no version of their own, but a Git filter keeps
 *   the file in the commit in another form (asked for a container only).
 */
export type ProjectCopies = Record<CopyState, string[]> & {
  /**
   * The Git object each untracked copy would be. Only for a container, whose
   * setup compares them later. A copy Git could not read has none, and is then
   * `unknown` to setup.
   */
  untrackedObjects?: ReadonlyMap<string, string>;
};

export interface ListedFileDecision {
  /** Tracked by the environment's commit and not changed by the user. */
  leftToGit: string[];
  /** Tracked by the environment's commit and changed by the user. */
  userVersion: string[];
  /**
   * Tracked by the environment's commit but not by the project folder's, with
   * contents that commit's history never had: copied as the user's version.
   */
  untracked: string[];
  /** Copied because Git could not answer. */
  unknown: string[];
}

export interface ContainerFileDecision extends ListedFileDecision {
  /** Copied because the commit has it in a form only a Git filter can read. */
  filtered: string[];
  /** Should have been left to Git, but the staged copy may still be there. */
  notDropped: string[];
  /** What creation recorded could not be read, so nothing was decided. */
  undecided: boolean;
  error?: ReturnType<typeof formatLogError>;
}

function projectGit(cwd: string): Git {
  return async (args, stdin) =>
    (
      await runCommand(
        "git",
        ["-c", "core.fsmonitor=false", ...LOCK_FREE_GIT_READ_ARGS, "--literal-pathspecs", ...args],
        { cwd, timeoutMs: 30_000, ...(stdin ? { stdin } : {}) },
      )
    ).stdout;
}

const records = (output: string): string[] => output.split("\0").filter(Boolean);

async function hasCopy(root: string, file: string): Promise<boolean> {
  return fs.lstat(path.join(root, file)).then(
    () => true,
    // Any other failure is left to the copy, which reports it.
    (error: NodeJS.ErrnoException) => error.code !== "ENOENT" && error.code !== "ENOTDIR",
  );
}

/**
 * Sorts the given files by whether the user changed them in the project
 * folder. Changed means different from the folder's own commit, staged or
 * not, so a file the user staged that the commit lacks is changed too. A file
 * that neither the commit nor the index has is `untracked`.
 *
 * `seeded` names the files another machine sent because this project folder
 * lacks them: with no copy here there is no change of the user's to keep.
 */
export async function readProjectCopies(
  projectPath: string,
  files: readonly string[],
  seeded: readonly string[] = [],
): Promise<ProjectCopies> {
  const states = new Map<string, CopyState>();
  for (const file of files) {
    if (await hasCopy(projectPath, file)) continue;
    states.set(file, seeded.includes(file) ? "unchanged" : "missing");
  }
  const present = files.filter((file) => !states.has(file));
  if (present.length > 0) {
    try {
      const unchanged = await unchangedFiles(projectPath, present);
      const known = await knownFiles(
        projectGit(projectPath),
        present.filter((file) => !unchanged.has(file)),
      );
      for (const file of present) {
        states.set(
          file,
          unchanged.has(file) ? "unchanged" : known.has(file) ? "changed" : "untracked",
        );
      }
    } catch {
      for (const file of present) states.set(file, "unknown");
    }
  }
  const inState = (state: CopyState) => files.filter((file) => states.get(file) === state);
  return {
    unchanged: inState("unchanged"),
    changed: inState("changed"),
    untracked: inState("untracked"),
    unknown: inState("unknown"),
    missing: inState("missing"),
    filtered: [],
  };
}

/**
 * `readProjectCopies` for a container, whose clone has none of the project
 * folder's Git filters: an unchanged or untracked file that one of them stores
 * in another form is `filtered`.
 */
export async function readContainerProjectCopies(
  projectPath: string,
  files: readonly string[],
  seeded: readonly string[] = [],
): Promise<ProjectCopies> {
  const copies = await readProjectCopies(projectPath, files, seeded);
  try {
    const asked = [...copies.unchanged, ...copies.untracked];
    const filtered = await filteredFiles(projectPath, asked);
    const untracked = copies.untracked.filter((file) => !filtered.has(file));
    return {
      ...copies,
      unchanged: copies.unchanged.filter((file) => !filtered.has(file)),
      untracked,
      filtered: asked.filter((file) => filtered.has(file)),
      ...(untracked.length > 0
        ? {
            untrackedObjects: await copiesAsObjects(
              projectGit(projectPath),
              projectPath,
              untracked,
            ),
          }
        : {}),
    };
  } catch {
    // A file that is not here was never a question for this folder's Git.
    const unchanged: string[] = [];
    const unknown = [...copies.unknown, ...copies.untracked];
    for (const file of copies.unchanged) {
      ((await hasCopy(projectPath, file)) ? unknown : unchanged).push(file);
    }
    return { ...copies, unchanged, untracked: [], unknown };
  }
}

/**
 * Those of the files that a Git filter stores in another form. A file with a
 * filter whose bytes are the commit's own, such as one that is still locked
 * here, reads the same without it. Another machine's copy of a file that is not
 * here cannot be compared, and neither can a file this folder's commit does not
 * have, so for those the filter alone decides.
 */
async function filteredFiles(root: string, files: readonly string[]): Promise<Set<string>> {
  const filtered = new Set<string>();
  if (files.length === 0) return filtered;
  const git = projectGit(root);
  // `<path> filter <value>` triples; these three values name no filter.
  const answer = (await git(["check-attr", "-z", "filter", "--", ...files])).split("\0");
  for (let index = 0; index + 2 < answer.length; index += 3) {
    if (!["unspecified", "unset", "set"].includes(answer[index + 2]!)) filtered.add(answer[index]!);
  }
  if (filtered.size === 0) return filtered;
  for (const [file, { mode, object }] of await committedFiles(git, [...filtered])) {
    // Git filters no links.
    if (mode === "120000") filtered.delete(file);
    else if (await hasCopy(root, file)) {
      const raw = await git(["hash-object", "--no-filters", "--", file]);
      if (raw.trim() === object) filtered.delete(file);
    }
  }
  return filtered;
}

/** Reads of one set of files before those that keep changing are `unknown`. */
const SETTLED_READ_ATTEMPTS = 3;

/**
 * Reads files and what the project folder says about them as one answer. The
 * bytes are read first and Git looks at the folder after that, so a file saved
 * in between would be called the user's change while the bytes are the old
 * ones. The files are therefore read again after Git's answer, and both steps
 * are repeated when one is no longer the same. A file that does not settle is
 * `unknown`.
 */
export async function readSettledProjectCopies<
  Read extends { accepted: readonly { name: string; contents: Buffer }[] },
>(
  read: () => Promise<Read>,
  classify: (files: Read) => Promise<ProjectCopies>,
): Promise<{ files: Read; copies: ProjectCopies }> {
  let files = await read();
  for (let attempt = 1; ; attempt += 1) {
    const copies = await classify(files);
    const after = await read();
    const now = new Map(after.accepted.map(({ name, contents }) => [name, contents]));
    const edited = files.accepted
      .filter(({ name, contents }) => !now.get(name)?.equals(contents))
      .map(({ name }) => name);
    if (edited.length === 0) return { files, copies };
    if (attempt === SETTLED_READ_ATTEMPTS) {
      const settled = (names: string[]) => names.filter((name) => !edited.includes(name));
      return {
        files,
        copies: {
          ...copies,
          unchanged: settled(copies.unchanged),
          changed: settled(copies.changed),
          untracked: settled(copies.untracked),
          unknown: [...settled(copies.unknown), ...edited],
          missing: settled(copies.missing),
          filtered: settled(copies.filtered),
        },
      };
    }
    files = after;
  }
}

/**
 * The files that are as the folder's own commit has them. The index is not
 * refreshed, so Git also lists files of which only the time changed: the line
 * counts tell those apart, except for a binary file, whose contents are
 * compared here. So are those of a file `git update-index --skip-worktree` or
 * `--assume-unchanged` marks, because they hide a change from Git's comparison.
 */
async function unchangedFiles(root: string, files: readonly string[]): Promise<Set<string>> {
  const git = projectGit(root);
  const changes = withoutStatOnlyModifications(
    parseGitDiffSummary(
      await git([
        "diff",
        "--raw",
        "--numstat",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--relative",
        "-z",
        "HEAD",
        "--",
        ...files,
      ]),
    ),
  );
  const binaries = changes.filter((change) => change.binary && change.status === "M");
  const committed =
    binaries.length > 0
      ? await committedFiles(
          git,
          binaries.map((change) => change.path),
        )
      : new Map<string, GitFile>();
  const changed = new Set<string>();
  for (const { path: file } of changes) {
    const version = committed.get(file);
    if (!version || !(await isVersion(git, root, file, version))) changed.add(file);
  }

  const listed = new Set(files);
  const unchanged = new Set<string>();
  for (const record of records(await git(["ls-files", "-z", "-s", "-v", "--", ...files]))) {
    // `<tag> <mode> <object> <stage>\t<path>`; a lower-case or `S` tag is a hidden file.
    const entry = /^(\S) (\d+) ([0-9a-f]+) \d\t(.*)$/s.exec(record);
    const [, tag = "", mode = "", object = "", file = ""] = entry ?? [];
    if (!listed.has(file) || changed.has(file)) continue;
    if (/[a-zS]/.test(tag) && !(await isVersion(git, root, file, { mode, object }))) continue;
    unchanged.add(file);
  }
  return unchanged;
}

interface GitFile {
  mode: string;
  object: string;
}

/** Whether the file on disk is the given version. A link is never followed. */
async function isVersion(
  git: Git,
  root: string,
  file: string,
  { mode, object }: GitFile,
): Promise<boolean> {
  const source = path.join(root, file);
  const stats = await fs.lstat(source).catch(() => null);
  if (mode === "120000") {
    if (!stats?.isSymbolicLink()) return false;
    const target = await fs.readlink(source, { encoding: "buffer" });
    return (await git(["hash-object", "--stdin"], target)).trim() === object;
  }
  if (!stats?.isFile() || ((stats.mode & 0o100) !== 0) !== (mode === "100755")) return false;
  return (await git(["hash-object", "--", file])).trim() === object;
}

/** Those of the files the commit checked out in a folder tracks. */
async function committedFiles(git: Git, files: readonly string[]): Promise<Map<string, GitFile>> {
  const committed = new Map<string, GitFile>();
  for (const record of records(await git(["ls-tree", "-z", "HEAD", "--", ...files]))) {
    const tab = record.indexOf("\t");
    const [mode = "", type, object = ""] = record.slice(0, tab).split(" ");
    if (type === "blob") committed.set(record.slice(tab + 1), { mode, object });
  }
  return committed;
}

/** Those of the files that the commit checked out in a folder or its index has. */
async function knownFiles(git: Git, files: readonly string[]): Promise<Set<string>> {
  // Without a path Git would list the whole index.
  if (files.length === 0) return new Set();
  const staged = records(await git(["ls-files", "-z", "--", ...files]));
  return new Set([...(await committedFiles(git, files)).keys(), ...staged]);
}

/**
 * The Git object each copy in the project folder would be in the repository
 * `git` runs in, whose attributes decide the stored form. A link is never
 * followed. A copy that is neither a file nor a link, or cannot be read, is
 * left out.
 */
async function copiesAsObjects(
  git: Git,
  projectPath: string,
  files: readonly string[],
): Promise<Map<string, string>> {
  const objects = new Map<string, string>();
  for (const file of files) {
    const source = path.resolve(projectPath, file);
    try {
      const stats = await fs.lstat(source);
      if (stats.isSymbolicLink()) {
        const target = await fs.readlink(source, { encoding: "buffer" });
        objects.set(file, (await git(["hash-object", "--stdin"], target)).trim());
      } else if (stats.isFile()) {
        const object = await git(["hash-object", `--path=${file}`, "--", source]);
        objects.set(file, object.trim());
      }
    } catch {
      // Without an object it cannot be compared, so `decide` calls it unknown.
    }
  }
  return objects;
}

/**
 * Those of the files whose object is a version the checked-out commit's history
 * has for that path. Every parent is followed and merges are compared with each
 * of them, so a version from a merged branch or a resolved conflict counts.
 *
 * Reads commits and trees only: `--find-object` would make a partial clone
 * fetch every version of the file. A shallow clone knows fewer versions.
 */
async function filesWithPastVersion(
  git: Git,
  objects: ReadonlyMap<string, string>,
): Promise<Set<string>> {
  const past = new Set<string>();
  if (objects.size === 0) return past;
  const output = await git([
    "-c",
    "log.showRoot=true",
    "-c",
    "log.showSignature=false",
    "-c",
    "log.follow=false",
    "-c",
    "log.diffMerges=separate",
    "log",
    "--format=",
    "--full-history",
    "-m",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--relative",
    "-z",
    "HEAD",
    "--",
    ...objects.keys(),
  ]);
  // `:<mode> <mode> <object> <object> <status>` and the path, each ended by NUL.
  const fields = records(output);
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [, , before, after] = fields[index]!.split(" ");
    const file = fields[index + 1]!;
    const object = objects.get(file);
    if (object !== undefined && (object === before || object === after)) past.add(file);
  }
  return past;
}

function decide(
  files: readonly string[],
  copies: ProjectCopies,
  committed: ReadonlyMap<string, GitFile>,
  /** The untracked copies that Git could read, which are the only ones compared. */
  objects: ReadonlyMap<string, string>,
  /** Those of them that are an older version, or null when Git could not say. */
  past: ReadonlySet<string> | null,
): ListedFileDecision {
  const inCommit = (...states: CopyState[]) => {
    const wanted = new Set(states.flatMap((state) => copies[state]));
    return files.filter((file) => committed.has(file) && wanted.has(file));
  };
  const untracked = new Set(copies.untracked);
  const compared = (file: string) => past !== null && objects.has(file);
  return {
    leftToGit: inCommit("unchanged", "missing", "untracked").filter(
      (file) => !untracked.has(file) || past?.has(file),
    ),
    userVersion: inCommit("changed"),
    untracked: inCommit("untracked").filter((file) => compared(file) && !past?.has(file)),
    unknown: inCommit("unknown", "untracked").filter(
      (file) => !untracked.has(file) || !compared(file),
    ),
  };
}

/** The decision for a local worktree that was just checked out. */
export async function decideWorktreeFiles(
  projectPath: string,
  worktreePath: string,
  files: readonly string[],
  seeded: readonly string[],
): Promise<ListedFileDecision> {
  if (files.length === 0) return { leftToGit: [], userVersion: [], untracked: [], unknown: [] };
  const git = projectGit(worktreePath);
  let committed: Map<string, GitFile>;
  try {
    committed = await committedFiles(git, files);
  } catch {
    return { leftToGit: [], userVersion: [], untracked: [], unknown: [...files] };
  }
  const inCommit = files.filter((file) => committed.has(file));
  const copies = await readProjectCopies(projectPath, inCommit, seeded);
  const objects = await copiesAsObjects(git, projectPath, copies.untracked);
  const past = await filesWithPastVersion(git, objects).catch(() => null);
  return decide(files, copies, committed, objects, past);
}

/** Docker passes a label as one argument, which Linux bounds at 128 KiB. */
const LABEL_MAX_CHARS = 60_000;

/**
 * Labels that carry `readContainerProjectCopies` to the container's setup, as
 * `<name>=<state>` entries, with `:<object>` after the state of an untracked
 * file. Names are URI-encoded, so none can hold a separator. A long list
 * continues in the next numbered label.
 */
export function projectCopiesLabelArguments(copies: ProjectCopies): string[] {
  const values: string[] = [];
  for (const state of COPY_STATES) {
    for (const file of copies[state]) {
      const object = state === "untracked" ? copies.untrackedObjects?.get(file) : undefined;
      const entry = `${encodeURIComponent(file)}=${state}${object ? `:${object}` : ""}`;
      const last = values.at(-1);
      if (last === undefined || last.length + 1 + entry.length > LABEL_MAX_CHARS) {
        values.push(entry);
      } else values[values.length - 1] = `${last},${entry}`;
    }
  }
  return values.flatMap((value, index) => [
    "--label",
    `${DOCKER_LABEL_PROJECT_FILES_STATE}.${index}=${value}`,
  ]);
}

/** Throws for an entry it cannot read, so that no file is silently left out. */
function parseProjectCopiesLabels(labels: Readonly<Record<string, string>>): ProjectCopies {
  const untrackedObjects = new Map<string, string>();
  const copies: ProjectCopies = {
    unchanged: [],
    changed: [],
    untracked: [],
    unknown: [],
    missing: [],
    filtered: [],
    untrackedObjects,
  };
  for (let index = 0; ; index += 1) {
    const value = labels[`${DOCKER_LABEL_PROJECT_FILES_STATE}.${index}`];
    if (value === undefined) return copies;
    for (const entry of value.split(",")) {
      const [name = "", answer = ""] = entry.split("=");
      const [recorded, object] = answer.split(":");
      const state = COPY_STATES.find((known) => known === recorded);
      if (!name || !state) throw new Error("A project files label holds an unknown entry");
      const file = decodeURIComponent(name);
      copies[state].push(file);
      if (object) untrackedObjects.set(file, object);
    }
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

/** Prints which of the given staged copies are there. */
const LIST_STAGED_COPIES_SCRIPT = `for staged in "$@"; do
  [ ! -e "$staged" ] || printf '%s\\000' "$staged"
done`;

/**
 * Drops the staged copies and returns the files whose copy may still be
 * there. A removal can fail after it dropped some of them, so then what is
 * left is looked up; without an answer, every file may be.
 */
async function dropStagedCopies(
  containerId: string,
  files: readonly string[],
  stagedTarget: (file: string) => string,
): Promise<{ notDropped: string[]; error?: ReturnType<typeof formatLogError> }> {
  if (files.length === 0) return { notDropped: [] };
  const staged = (file: string) => INPUT_ROOTS.map((root) => `${root}/${stagedTarget(file)}`);
  const paths = files.flatMap(staged);
  const asRoot = async (script: string, args: readonly string[]) =>
    (
      await runCommand(
        "docker",
        ["exec", ...CONTAINER_ROOT_USER_ARGS, containerId, "sh", "-c", script, "sh", ...args],
        { timeoutMs: 30_000 },
      )
    ).stdout;
  try {
    await asRoot(
      DROP_STAGED_COPIES_SCRIPT,
      paths.flatMap((target, index) => [
        ...(index > 0 ? ["-o"] : []),
        "-path",
        target.replace(/[*?[\]\\]/g, "\\$&"),
      ]),
    );
    return { notDropped: [] };
  } catch (error) {
    const left = await asRoot(LIST_STAGED_COPIES_SCRIPT, paths).then(
      (output) => new Set(records(output)),
      () => new Set(paths),
    );
    return {
      notDropped: files.filter((file) => staged(file).some((target) => left.has(target))),
      error: formatLogError(error),
    };
  }
}

/**
 * The decision for a container whose repository is cloned and whose setup
 * script has not run: drops the staged copy of every file left to Git, so that
 * script does not copy it. Works on every image, because the image's own
 * script only finds fewer files. `stagedTarget` maps a file to its path
 * below the container root.
 *
 * A failed question or removal is part of the answer and never an error.
 * Throws only for a file the project folder did not have at creation, unless
 * the commit is known to have it: then there is no version to start with.
 */
export async function leaveContainerFilesToGit(
  containerId: string,
  stagedTarget: (file: string) => string,
): Promise<ContainerFileDecision> {
  const none = {
    leftToGit: [],
    userVersion: [],
    untracked: [],
    unknown: [],
    filtered: [],
    notDropped: [],
    undecided: false,
  };
  let copies: ProjectCopies;
  try {
    const { stdout } = await runCommand(
      "docker",
      ["inspect", "-f", "{{ json .Config.Labels }}", containerId],
      { timeoutMs: 10_000 },
    );
    copies = parseProjectCopiesLabels((JSON.parse(stdout) ?? {}) as Record<string, string>);
  } catch (error) {
    return { ...none, undecided: true, error: formatLogError(error) };
  }
  const files = COPY_STATES.flatMap((state) => copies[state]);
  if (files.length === 0) return none;
  const git: Git = async (args) =>
    (
      await runCommand(
        "docker",
        ["exec", containerId, "git", "--literal-pathspecs", "-C", "/workspace", ...args],
        { timeoutMs: 30_000 },
      )
    ).stdout;
  let committed: Map<string, GitFile>;
  try {
    committed = await committedFiles(git, files);
  } catch (error) {
    if (copies.missing.length > 0) {
      throw missingFileError(copies.missing[0]!, "the environment's commit could not be read");
    }
    // The user's own versions and filtered files are copied whatever Git would have said.
    const unknown = [...copies.unchanged, ...copies.untracked, ...copies.unknown];
    return { ...none, unknown, error: formatLogError(error) };
  }
  const nowhere = copies.missing.find((file) => !committed.has(file));
  if (nowhere !== undefined) {
    throw missingFileError(nowhere, "the environment's commit does not have it either");
  }
  const candidates = new Map(
    [...(copies.untrackedObjects ?? [])].filter(([file]) => committed.has(file)),
  );
  let past: Set<string> | null = null;
  let historyError: ReturnType<typeof formatLogError> | undefined;
  try {
    past = await filesWithPastVersion(git, candidates);
  } catch (error) {
    historyError = formatLogError(error);
  }
  const decision = decide(files, copies, committed, candidates, past);
  const missing = new Set(copies.missing);
  const { notDropped, error = historyError } = await dropStagedCopies(
    containerId,
    // Nothing was staged for a missing file.
    decision.leftToGit.filter((file) => !missing.has(file)),
    stagedTarget,
  );
  return {
    ...decision,
    leftToGit: decision.leftToGit.filter((file) => !notDropped.includes(file)),
    filtered: copies.filtered.filter((file) => committed.has(file)),
    notDropped,
    undecided: false,
    ...(error ? { error } : {}),
  };
}

function missingFileError(file: string, commit: string): Error {
  return new Error(
    `Configured file to copy not found: ${file}. The project folder did not have it when the ` +
      `container was created, and ${commit}. Add the file or take it off the list of files to ` +
      "copy, then rebuild the container.",
  );
}

/** One line per file whose copy did not simply go ahead, for the setup log. */
export function formatListedFileDecision(
  decision: Pick<ListedFileDecision, "leftToGit" | "unknown"> &
    Partial<Pick<ContainerFileDecision, "untracked" | "filtered" | "notDropped" | "undecided">>,
): string[] {
  return [
    ...(decision.undecided
      ? [
          "[orkestrator] Could not read which project files should be left to Git, so every copy " +
            "prepared from the project folder is used. It can replace a newer version from the " +
            "environment's commit.",
        ]
      : []),
    ...decision.leftToGit.map(
      (file) =>
        `[orkestrator] Left ${file} to Git: the environment's commit has it, and the project ` +
        "folder has no changed copy of it.",
    ),
    ...(decision.untracked ?? []).map(
      (file) =>
        `[orkestrator] Copied ${file} from the project folder: the folder's own commit does not ` +
        "have the file, and the history of the environment's commit has no version with these " +
        "contents. If you did not write them, the copy can be older than the commit.",
    ),
    ...decision.unknown.map(
      (file) =>
        `[orkestrator] Copied ${file} from the project folder: Git could not say whether ` +
        "its own version should stay.",
    ),
    ...(decision.filtered ?? []).map(
      (file) =>
        `[orkestrator] Copied ${file} from the project folder: the environment's commit has it ` +
        "in the form a Git filter stores, such as encrypted, and the container does not have " +
        "that filter. The copy can be older than the commit and shows as a change.",
    ),
    ...(decision.notDropped ?? []).map(
      (file) =>
        `[orkestrator] ${file} may be the project folder's copy: it should have been left to ` +
        "Git, but the copy prepared for setup could not be removed.",
    ),
  ];
}
