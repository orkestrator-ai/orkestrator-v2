/**
 * The copies of the repository `test-prove.ts` lists and runs a test in.
 *
 * Each copy is a repository of its own that borrows the user's Git objects
 * read-only, not a `git worktree`: a worktree would register itself in the
 * user's repository, and an interrupted run would leave that entry behind.
 * Nothing here writes to the user's checkout, index, refs or stash.
 */
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import type { StepRunner } from "./test-prove-process";

const GIT_TIMEOUT_MS = 5 * 60_000;
/** Enough for a listing of every path in a very large repository. */
const GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

/** Variables a Git hook or wrapper sets that would redirect Git to another repository. */
const REPOSITORY_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

export function withoutRepositoryVariables(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const name of REPOSITORY_VARIABLES) delete clean[name];
  return clean;
}

/** Git in one directory. */
export interface Git {
  /** Standard output, or undefined when Git exits with an error. */
  query(...args: string[]): Promise<string | undefined>;
  /** Standard output; throws when Git exits with an error. */
  must(...args: string[]): Promise<string>;
}

export function gitIn(steps: StepRunner, cwd: string, env: NodeJS.ProcessEnv): Git {
  const run = (args: string[]) =>
    steps.run("git", args, {
      cwd,
      // Without optional locks `git diff` never rewrites the user's index.
      env: { ...withoutRepositoryVariables(env), GIT_OPTIONAL_LOCKS: "0" },
      timeoutMs: GIT_TIMEOUT_MS,
      outputBytes: GIT_OUTPUT_BYTES,
    });
  return {
    async query(...args) {
      const result = await run(args);
      return result.status === 0 && !result.truncated ? result.stdout : undefined;
    },
    async must(...args) {
      const result = await run(args);
      if (result.status === 0 && !result.truncated) return result.stdout;
      const reason = result.startError ?? (result.stderr.trim() || `exit ${result.status}`);
      throw new Error(`git ${args.join(" ")} failed: ${reason}`);
    },
  };
}

const splitPaths = (output: string) => output.split("\0").filter(Boolean);

/** Paths that differ from `HEAD` in the working tree, untracked files included. */
export async function uncommittedPaths(git: Git): Promise<string[]> {
  const changed = await git.must("diff", "--name-only", "--no-renames", "-z", "HEAD");
  const untracked = await git.must("ls-files", "--others", "--exclude-standard", "-z");
  return [...new Set([...splitPaths(changed), ...splitPaths(untracked)])];
}

/** Checks `commit` out into the new directory `destination`. */
export async function createCheckout(
  steps: StepRunner,
  env: NodeJS.ProcessEnv,
  repository: Git,
  commit: string,
  destination: string,
): Promise<void> {
  const objects = (
    await repository.must("rev-parse", "--path-format=absolute", "--git-path", "objects")
  ).trim();
  mkdirSync(destination, { recursive: true });
  const git = gitIn(steps, destination, env);
  await git.must("init", "--quiet", "--template=");
  const info = path.join(destination, ".git/objects/info");
  mkdirSync(info, { recursive: true });
  writeFileSync(path.join(info, "alternates"), `${objects}\n`);
  // No daemon, background maintenance or user hook may outlive or join the run.
  appendFileSync(
    path.join(destination, ".git/config"),
    "[core]\n\tfsmonitor = false\n\thooksPath = /dev/null\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n",
  );
  await git.must("checkout", "--quiet", "--detach", commit);
}

/** A checkout holds something in the way of a path that must stay inside it. */
export class UnsafePathError extends Error {}

const components = (relative: string) =>
  relative.split(path.sep).filter((name) => name !== "" && name !== ".");

/**
 * What is at `relative` inside `root`, without following a symbolic link on the
 * way: a path behind a link belongs to the link's target, which can be outside.
 */
function entryAt(root: string, relative: string): Stats | undefined {
  let current = root;
  let stats = lstatSync(current, { throwIfNoEntry: false });
  for (const name of components(relative)) {
    if (!stats?.isDirectory()) return undefined;
    current = path.join(current, name);
    stats = lstatSync(current, { throwIfNoEntry: false });
  }
  return stats;
}

/**
 * Makes the directory `relative` of `checkout` and returns its path. Refuses to
 * pass through anything but real directories, so what is then written or
 * removed in it is inside the checkout.
 */
function makeDirectory(checkout: string, relative: string): string {
  let current = checkout;
  for (const name of components(relative)) {
    current = path.join(current, name);
    const stats = lstatSync(current, { throwIfNoEntry: false });
    if (!stats) mkdirSync(current);
    else if (!stats.isDirectory()) {
      const what = stats.isSymbolicLink() ? "a symbolic link" : "a file";
      throw new UnsafePathError(
        `${path.relative(checkout, current)} is ${what} there, not a directory`,
      );
    }
  }
  return current;
}

/** Removes what is at `relative` in `checkout`; a symbolic link itself, never its target. */
function removeEntry(checkout: string, relative: string): void {
  if (!entryAt(checkout, relative)) return;
  rmSync(path.join(checkout, ...components(relative)), { recursive: true, force: true });
}

/** Copies one file or symbolic link into `checkout`, replacing whatever is there. */
function copyEntry(source: string, checkout: string, relative: string): void {
  const stats = lstatSync(source);
  const directory = makeDirectory(checkout, path.dirname(relative));
  const destination = path.join(directory, path.basename(relative));
  rmSync(destination, { recursive: true, force: true });
  if (stats.isSymbolicLink()) {
    symlinkSync(readlinkSync(source), destination);
  } else {
    copyFileSync(source, destination);
    chmodSync(destination, stats.mode & 0o777);
  }
}

/** Brings the working tree's uncommitted state of `paths` into `checkout`. */
export function copyUncommitted(root: string, checkout: string, paths: readonly string[]): void {
  const present: string[] = [];
  // Removals first, so a file that became a directory makes way for it.
  for (const relative of paths) {
    const stats = entryAt(root, relative);
    if (stats?.isFile() || stats?.isSymbolicLink()) present.push(relative);
    else if (!stats) removeEntry(checkout, relative);
    // A directory took the place of a tracked file or link, or it is a nested
    // repository, whose content is not this one's.
    else if (!entryAt(checkout, relative)?.isDirectory()) removeEntry(checkout, relative);
  }
  for (const relative of present) copyEntry(path.join(root, relative), checkout, relative);
}

/** Copies a file or directory of one checkout into another. */
export function copyBetween(from: string, to: string, relative: string): void {
  const source = path.join(from, relative);
  if (lstatSync(source).isDirectory()) {
    for (const entry of readdirSync(source)) copyBetween(from, to, path.join(relative, entry));
  } else {
    copyEntry(source, to, relative);
  }
}

function readOptional(file: string): Buffer | undefined {
  try {
    return readFileSync(file);
  } catch {
    return undefined;
  }
}

/**
 * Whether two checkouts install the same dependencies: the same `bun.lock`,
 * and the same content of each patch, which the lockfile names by path only.
 */
export function sameDependencies(a: string, b: string): boolean {
  const patches = (checkout: string): string[] => {
    try {
      const manifest = JSON.parse(readFileSync(path.join(checkout, "package.json"), "utf8")) as {
        patchedDependencies?: Record<string, string>;
      };
      return Object.values(manifest.patchedDependencies ?? {});
    } catch {
      return [];
    }
  };
  return [...new Set(["bun.lock", ...patches(a), ...patches(b)])].every((file) => {
    const left = readOptional(path.join(a, file));
    const right = readOptional(path.join(b, file));
    return left === undefined || right === undefined ? left === right : left.equals(right);
  });
}

/**
 * Gives `checkout` the dependencies installed in `root` without installing:
 * every `node_modules` is rebuilt as links to the installed packages. A link
 * to one of the repository's own packages points at the checkout's copy
 * instead, or the old code would load the fixed package.
 */
export function linkDependencies(
  root: string,
  checkout: string,
  packageDirectories: readonly string[],
): void {
  const realRoot = realpathSync(root);
  const linkEntries = (source: string, relativeDestination: string) => {
    const destination = makeDirectory(checkout, relativeDestination);
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const from = path.join(source, entry.name);
      if (entry.isDirectory() && (entry.name.startsWith("@") || entry.name === ".bin")) {
        linkEntries(from, path.join(relativeDestination, entry.name));
        continue;
      }
      // Hidden entries are tools' own state (`.cache`, `.vite`, `.vite-temp`),
      // which a linked copy would write into the user's checkout, and Bun's
      // store, which the packages' real paths already lead to.
      if (entry.name.startsWith(".")) continue;
      let target: string;
      try {
        target = realpathSync(from);
      } catch {
        continue; // A dangling link.
      }
      const relative = path.relative(realRoot, target);
      const own = !relative.startsWith("..") && !relative.split(path.sep).includes("node_modules");
      symlinkSync(own ? path.join(checkout, relative) : target, path.join(destination, entry.name));
    }
  };
  for (const directory of packageDirectories) {
    const source = path.join(root, directory, "node_modules");
    // Not through a symbolic link: its target may be outside the checkout.
    if (!entryAt(checkout, directory)?.isDirectory()) continue;
    if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) continue;
    linkEntries(source, path.join(directory, "node_modules"));
  }
}

/** Directories of the repository's tracked `package.json` files, `.` for the root. */
export async function packageDirectories(git: Git): Promise<string[]> {
  const manifests = await git.must("ls-files", "-z", "--", ":(glob)**/package.json");
  return [...new Set([".", ...splitPaths(manifests).map((file) => path.dirname(file))])];
}
