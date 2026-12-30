import { promises as fs } from "node:fs";
import path from "node:path";

import { entriesOf, ignore } from "./project-move-guard.js";

/**
 * Moves a checkout by moving what is in it, never the folder itself.
 *
 * A `git worktree prune` looks for a worktree's record at its absolute path, and
 * deletes it by a path relative to the prune's own working directory. When the folder
 * is renamed the two no longer agree: the absolute path has just gone, so prune takes
 * the record for dead, whatever lock is on it, and deletes the live one, which moved
 * along with the working directory. Prune can be suspended in between for any time, so
 * nothing done after the rename makes up for it.
 *
 * Here the folder stays where it is until the move is final, and in it each worktree's
 * record with the two files prune decides by: `locked`, and `gitdir`, which names the
 * worktree. At every moment prune finds a valid, locked record there. It never decides
 * to delete one, so no such decision can be left over when the move is undone and the
 * contents return. A checkout that is moved for good has another folder, which no
 * process that was started before has as its working directory.
 */

const RECORD_FILES = ["locked", "gitdir"];

async function isDirectory(folder: string): Promise<boolean> {
  return !!(await fs.lstat(folder).catch(ignore("ENOENT", "ENOTDIR")))?.isDirectory();
}

/** Makes the folder unless it is there, with the permissions of `model`. */
export async function makeFolderLike(model: string, folder: string): Promise<void> {
  const { mode } = await fs.stat(model);
  try {
    await fs.mkdir(folder);
  } catch (error) {
    ignore("EEXIST")(error as NodeJS.ErrnoException);
    return;
  }
  await fs.chmod(folder, mode & 0o7777);
}

/** Moves one entry. Returns the new name of what somebody has put in its place meanwhile. */
async function moveEntry(from: string, to: string, name: string): Promise<string | undefined> {
  const source = path.join(from, name);
  const target = path.join(to, name);
  const stat = await fs.lstat(source).catch(ignore("ENOENT"));
  if (!stat) return undefined;
  let aside: string | undefined;
  if (await fs.lstat(target).catch(ignore("ENOENT"))) {
    aside = `${target}.written-during-move-${Date.now().toString(36)}`;
    await fs.rename(target, aside);
  }
  try {
    await fs.rename(source, target);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // A temporary file its owner has just removed.
    if (code === "ENOENT" && !(await fs.lstat(source).catch(ignore("ENOENT")))) return aside;
    const readOnly = stat.isDirectory() && !(stat.mode & 0o200);
    if (!readOnly || (code !== "EACCES" && code !== "EPERM")) throw error;
    // A folder's `..` changes with its parent, which takes write access to the folder.
    await fs.chmod(source, (stat.mode & 0o7777) | 0o200);
    try {
      await fs.rename(source, target);
    } catch (failure) {
      await fs.chmod(source, stat.mode & 0o7777).catch(() => undefined);
      throw failure;
    }
    await fs.chmod(target, stat.mode & 0o7777);
  }
  return aside;
}

async function copyMissing(source: string, target: string): Promise<void> {
  const stat = await fs.lstat(source).catch(ignore("ENOENT"));
  if (!stat?.isFile() || (await fs.lstat(target).catch(ignore("ENOENT")))) return;
  // A copy and not a link: `git worktree repair` writes into the file.
  await fs.writeFile(target, await fs.readFile(source), { flag: "wx" });
  await fs.chmod(target, stat.mode & 0o7777);
}

/**
 * Moves the contents of the checkout at `from` into the folder `to` on the same disk.
 * What stays behind is taken away by {@link removeEmptiedCheckout}. It can be run again
 * after a crash, in either direction: each entry is in one of the two places. `head`
 * says when `.git/HEAD` moves: first, so that Git no longer takes `from` for a
 * repository, or last, so that it does not take `to` for one before all of it is there.
 *
 * Returns what others have written to `to` under a name that was moved there. It is
 * kept under another name.
 */
export async function transferCheckout(
  from: string,
  to: string,
  head: "first" | "last",
): Promise<string[]> {
  const aside: string[] = [];
  const move = async (source: string, target: string, name: string) => {
    const kept = await moveEntry(source, target, name);
    if (kept) aside.push(kept);
  };
  const [git, targetGit] = [path.join(from, ".git"), path.join(to, ".git")];
  const hasGit = await isDirectory(git);
  await makeFolderLike(from, to);
  if (hasGit) {
    await makeFolderLike(git, targetGit);
    if (head === "first") await move(git, targetGit, "HEAD");
    const records = path.join(git, "worktrees");
    const targetRecords = path.join(targetGit, "worktrees");
    if (await isDirectory(records)) await makeFolderLike(records, targetRecords);
    for (const entry of await entriesOf(records)) {
      if (!entry.isDirectory()) {
        await move(records, targetRecords, entry.name);
        continue;
      }
      const record = path.join(records, entry.name);
      const target = path.join(targetRecords, entry.name);
      await makeFolderLike(record, target);
      for (const name of RECORD_FILES)
        await copyMissing(path.join(record, name), path.join(target, name));
      for (const { name } of await entriesOf(record))
        if (!RECORD_FILES.includes(name)) await move(record, target, name);
    }
    for (const { name } of await entriesOf(git))
      if (name !== "worktrees" && name !== "HEAD") await move(git, targetGit, name);
  }
  for (const { name } of await entriesOf(from))
    if (name !== ".git" || !hasGit) await move(from, to, name);
  if (hasGit && head === "last") await move(git, targetGit, "HEAD");
  return aside;
}

/**
 * Removes the folder a checkout was moved out of. Never anything that was written there
 * since: returns whether the folder is gone.
 */
export async function removeEmptiedCheckout(root: string): Promise<boolean> {
  const git = path.join(root, ".git");
  // A checkout, and not what is left of one.
  if (await fs.lstat(path.join(git, "HEAD")).catch(ignore("ENOENT", "ENOTDIR"))) return false;
  const remove = (folder: string) =>
    fs.rmdir(folder).catch(ignore("ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"));
  const records = path.join(git, "worktrees");
  for (const entry of await entriesOf(records)) {
    if (!entry.isDirectory()) continue;
    const record = path.join(records, entry.name);
    const names = (await entriesOf(record)).map(({ name }) => name);
    if (!names.every((name) => RECORD_FILES.includes(name))) continue;
    for (const name of names) await fs.rm(path.join(record, name), { force: true });
    await remove(record);
  }
  for (const folder of [records, git, root]) await remove(folder);
  return !(await fs.lstat(root).catch(ignore("ENOENT")));
}
