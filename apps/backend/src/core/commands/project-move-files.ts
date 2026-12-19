import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { captureWorktreePathIdentity } from "@orkestrator/protocol/node/worktree-paths";
import { listLinkedSubmodules, relinkSubmodules } from "../environments/move.js";
import type { WorktreeMoveSubmodule } from "../models.js";
import { comparableProjectPath } from "./projects.js";
import { runCommand } from "../shell.js";

export function inside(candidate: string, root: string): boolean {
  const relative = path.relative(comparableProjectPath(root), comparableProjectPath(candidate));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function inspect(file: string) {
  return fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function writable(directory: string) {
  const stat = await fs.stat(directory);
  if (!stat.isDirectory()) throw new Error("Choose a folder as the destination.");
  if (
    !(stat.mode & 0o222) ||
    !(await fs.access(directory, constants.W_OK | constants.X_OK).then(
      () => true,
      () => false,
    ))
  ) {
    throw new Error(`The destination is not writable: ${directory}`);
  }
}

async function checkTarget(to: string) {
  const existing = await inspect(to);
  if (!existing) return;
  if (!existing.isDirectory() || (await fs.readdir(to)).length) {
    throw new Error(`The destination already exists and is not an empty folder: ${to}`);
  }
  await writable(to);
}

export async function moveDestination(from: string, parent: string, name: string, dataDir: string) {
  if (!path.isAbsolute(parent)) throw new Error("Choose an absolute destination folder.");
  if (
    !name.trim() ||
    name !== name.trim() ||
    /[\\/\x00-\x1f]/.test(name) ||
    name === "." ||
    name === ".."
  )
    throw new Error("Enter a single folder name.");
  const directory = await fs.realpath(parent);
  const to = path.join(directory, name);
  if (inside(to, from))
    throw new Error("The destination cannot be the current project folder or inside it.");
  const data = await fs.realpath(dataDir);
  if (inside(to, data) || inside(data, from) || inside(data, to) || from === path.parse(from).root)
    throw new Error("The project folder and Orkestrator data must be separate.");
  await writable(directory);
  await checkTarget(to);
  return to;
}

async function equalFiles(a: string, b: string, size: number): Promise<boolean> {
  const first = await fs.open(a, "r");
  try {
    const second = await fs.open(b, "r");
    try {
      const chunk = Math.min(size, 256 * 1024);
      const buffers = [Buffer.alloc(chunk), Buffer.alloc(chunk)] as const;
      for (let offset = 0; offset < size;) {
        const length = Math.min(size - offset, buffers[0].length);
        const [left, right] = await Promise.all([
          first.read(buffers[0], 0, length, offset),
          second.read(buffers[1], 0, length, offset),
        ]);
        if (
          left.bytesRead !== length ||
          right.bytesRead !== length ||
          !buffers[0].subarray(0, length).equals(buffers[1].subarray(0, length))
        )
          return false;
        offset += length;
      }
      return true;
    } finally {
      await second.close();
    }
  } finally {
    await first.close();
  }
}

/** Compare the complete tree including ignored files, empty directories and symlink text. */
export async function verifyProjectCopy(from: string, to: string): Promise<void> {
  const [a, b] = await Promise.all([fs.lstat(from), fs.lstat(to)]);
  if (a.isDirectory() && b.isDirectory() && (a.mode & 0o777) === (b.mode & 0o777)) {
    const entries = await fs.readdir(from);
    const copied = new Set(await fs.readdir(to));
    if (entries.length === copied.size && entries.every((name) => copied.has(name))) {
      for (const name of entries)
        await verifyProjectCopy(path.join(from, name), path.join(to, name));
      return;
    }
  } else if (
    a.isSymbolicLink() &&
    b.isSymbolicLink() &&
    (await fs.readlink(from)) === (await fs.readlink(to))
  ) {
    return;
  } else if (
    a.isFile() &&
    b.isFile() &&
    a.size === b.size &&
    (a.mode & 0o777) === (b.mode & 0o777) &&
    (await equalFiles(from, to, a.size))
  ) {
    return;
  }
  throw new Error(`Copy verification failed at ${from}`);
}

async function git(directory: string, ...args: string[]) {
  return (await runCommand("git", ["-C", directory, ...args], { timeoutMs: 120_000 })).stdout;
}

async function worktrees(root: string) {
  if (!(await fs.lstat(path.join(root, ".git"))).isDirectory())
    throw new Error("Move the main repository, not a linked checkout.");
  const listing = await git(root, "worktree", "list", "--porcelain", "-z");
  const trees: LinkedTree[] = [];
  for (const entry of listing.split("\0")) {
    if (!entry.startsWith("worktree ")) continue;
    const tree = entry.slice(9);
    if (!(await inspect(tree))) continue; // A prunable registration has no live backlink.
    const real = await fs.realpath(tree);
    if (real === root) continue;
    if (inside(real, root))
      throw new Error(`Move the nested worktree out of the project first: ${tree}`);
    // Populated submodules have a second set of backlinks into .git/worktrees.
    const modules = (await listLinkedSubmodules(real))
      .filter((sub) => inside(sub.gitDir, path.join(root, ".git", "worktrees")))
      .map((sub) => ({ ...sub, gitDir: path.relative(root, sub.gitDir) }));
    trees.push({ tree: real, modules });
  }
  return trees;
}

type LinkedTree = { tree: string; modules: WorktreeMoveSubmodule[] };

async function repair(root: string, trees: LinkedTree[]) {
  await git(root, "worktree", "repair");
  for (const { tree, modules } of [{ tree: root, modules: [] }, ...trees]) {
    await relinkSubmodules(
      tree,
      modules.map((sub) => ({ ...sub, gitDir: path.join(root, sub.gitDir) })),
    );
    const common = (await git(tree, "rev-parse", "--git-common-dir")).trimEnd();
    if ((await fs.realpath(path.resolve(tree, common))) !== path.join(root, ".git"))
      throw new Error(`Git could not reconnect the worktree at ${tree}`);
  }
}

export interface MoveFileOptions {
  forceCopy?: boolean;
  copy?: (from: string, staged: string) => Promise<void>;
}

/** The database publication is the commit point. Never recursively delete the live source. */
export async function moveProjectFiles(
  from: string,
  to: string,
  publish: () => Promise<void>,
  options: MoveFileOptions = {},
): Promise<string | undefined> {
  const recheckSource = captureWorktreePathIdentity(from);
  const recheckParent = captureWorktreePathIdentity(path.dirname(to));
  const trees = await worktrees(from);
  if (trees.some(({ tree }) => inside(to, tree)))
    throw new Error("Choose a destination outside the project's linked worktrees.");
  const empty = await inspect(to);
  let staged: string | undefined;
  let backup: string | undefined;
  let checkStaged: (() => void) | undefined;
  let checkBackup: (() => void) | undefined;
  let checkInstalled: (() => void) | undefined;
  let renamed = false;
  let installed = false;
  const check = async () => {
    recheckSource();
    recheckParent();
    await checkTarget(to);
    const now = await inspect(to);
    if (empty?.dev !== now?.dev || empty?.ino !== now?.ino)
      throw new Error("The destination changed during the move.");
  };
  try {
    await check();
    if (!options.forceCopy) {
      try {
        await fs.rename(from, to);
        renamed = installed = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      }
    }
    if (!renamed) {
      staged = await fs.mkdtemp(path.join(path.dirname(to), ".ork-move-"));
      checkStaged = captureWorktreePathIdentity(staged);
      const copy = path.join(staged, "checkout");
      if (options.copy) await options.copy(from, copy);
      else await runCommand("cp", ["-Rp", from, copy], { timeoutMs: 7_200_000 });
      await verifyProjectCopy(from, copy);
      await check();
      checkStaged();
      await fs.rename(copy, to);
      installed = true;
      backup = await fs.mkdtemp(path.join(path.dirname(from), ".ork-original-"));
      recheckSource();
      await fs.rename(from, path.join(backup, "checkout"));
      checkBackup = captureWorktreePathIdentity(path.join(backup, "checkout"));
      // Catch edits to early files that landed while later files were being checked.
      await verifyProjectCopy(path.join(backup, "checkout"), to);
    }
    checkInstalled = captureWorktreePathIdentity(to);
    await repair(to, trees);
    checkInstalled();
    checkBackup?.();
    await publish();
  } catch (error) {
    try {
      checkInstalled?.();
      checkBackup?.();
      if (renamed) await fs.rename(to, from);
      else if (backup && (await inspect(path.join(backup, "checkout")))) {
        await fs.rename(path.join(backup, "checkout"), from);
      }
      if (installed) {
        await repair(from, trees);
        if (!renamed && staged) {
          checkStaged?.();
          await fs.rename(to, path.join(staged, "checkout"));
        }
        if (empty) await fs.mkdir(to, { mode: empty.mode });
      }
    } catch (rollback) {
      throw new Error(`${String(error)}. Recovery needs attention: ${String(rollback)}`);
    }
    throw error;
  } finally {
    if (staged && checkStaged) {
      try {
        checkStaged();
        await fs.rm(staged, { recursive: true, force: true });
      } catch {
        // Never remove a replaced staging folder or obscure a move failure.
      }
    }
    if (backup) await fs.rmdir(backup).catch(() => undefined);
  }
  if (backup) {
    try {
      checkBackup?.();
      await fs.rm(backup, { recursive: true });
    } catch {
      return `Moved successfully. A backup could not be fully removed at ${backup}.`;
    }
  }
  return undefined;
}
