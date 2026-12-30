import { randomBytes } from "node:crypto";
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
 * worktree. As long as the folder is there, prune finds a valid, locked record. It never
 * decides to delete one, so no such decision can be left over when the move is undone
 * and the contents return. A checkout that is moved for good has another folder, which
 * no process that was started before has as its working directory.
 *
 * What is left of a folder has to go in the end, and a prune that is at work there can
 * then find a record gone. See {@link removeEmptiedCheckout} for how rarely. Such a prune
 * may delete by the absolute path, when it was started in a linked worktree, and may be
 * suspended until a checkout is at that path again. It knows a record by the name it has
 * read there, so a move gives the records names that nobody has seen
 * ({@link newRecordNames}).
 */

const RECORD_FILES = ["locked", "gitdir"];
/** Where the emptied records of a checkout are deleted. Git does not look there. */
const EMPTIED_RECORDS = "orkestrator-emptied-worktrees";

/** The names of worktree records, `.git/worktrees/<name>`, before and after a move. */
export type RecordNames = [before: string, after: string][];

/**
 * New names for the records of the checkout at `root`. Git finds a worktree by the links
 * between its record and its folder, whatever the record is called.
 */
export async function newRecordNames(root: string): Promise<RecordNames> {
  const names: RecordNames = [];
  for (const entry of await entriesOf(path.join(root, ".git", "worktrees"))) {
    if (!entry.isDirectory()) continue;
    // In place of the suffix of an earlier move, so that names do not grow.
    const base = entry.name.replace(/-moved-[0-9a-f]{8}$/, "");
    // A file name has at most 255 bytes.
    const stem = Buffer.byteLength(base) > 200 ? "worktree" : base;
    names.push([entry.name, `${stem}-moved-${randomBytes(4).toString("hex")}`]);
  }
  return names;
}

/** The way back. */
export const formerRecordNames = (names: RecordNames = []): RecordNames =>
  names.map(([before, after]) => [after, before]);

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

/**
 * What the `gitdir` file of the record at `record` says, valid from anywhere. A relative
 * link is right only at its place, and Git cannot find the worktree of a renamed record
 * without it. `git worktree repair` makes it relative again where that is configured.
 */
function absoluteLink(record: string, content: Buffer): Buffer {
  const link = content.toString().trimEnd();
  if (!link || path.isAbsolute(link)) return content;
  return Buffer.from(`${path.resolve(record, link)}\n`);
}

async function copyMissing(record: string, target: string, name: string): Promise<void> {
  const [source, copy] = [path.join(record, name), path.join(target, name)];
  const stat = await fs.lstat(source).catch(ignore("ENOENT"));
  if (!stat?.isFile() || (await fs.lstat(copy).catch(ignore("ENOENT")))) return;
  const content = await fs.readFile(source);
  // A copy and not a link: `git worktree repair` writes into the file.
  await fs.writeFile(copy, name === "gitdir" ? absoluteLink(record, content) : content, {
    flag: "wx",
  });
  await fs.chmod(copy, stat.mode & 0o7777);
}

/**
 * Gives the records in `copy`, a full copy of the checkout at `from` that Git does not
 * know of yet, their new names, as {@link transferCheckout} does.
 */
export async function renameCopiedRecords(
  from: string,
  copy: string,
  names: RecordNames,
): Promise<void> {
  for (const [before, after] of names) {
    const [records, copied] = [from, copy].map((root) => path.join(root, ".git", "worktrees"));
    const target = path.join(copied!, after);
    try {
      await fs.rename(path.join(copied!, before), target);
    } catch (error) {
      // Its worktree was removed since the names were chosen.
      ignore("ENOENT")(error as NodeJS.ErrnoException);
      continue;
    }
    const gitdir = path.join(target, "gitdir");
    const content = await fs.readFile(gitdir).catch(ignore("ENOENT"));
    if (!content) continue;
    const link = absoluteLink(path.join(records!, before), content);
    if (!link.equals(content)) await fs.writeFile(gitdir, link);
  }
}

/**
 * Moves the contents of the checkout at `from` into the folder `to` on the same disk.
 * What stays behind is taken away by {@link removeEmptiedCheckout}. It can be run again
 * after a crash, in either direction: each entry is in one of the two places. `head`
 * says when `.git/HEAD` moves: first, so that Git no longer takes `from` for a
 * repository, or last, so that it does not take `to` for one before all of it is there.
 * A worktree's record that is not in `names` keeps its name.
 *
 * Returns what others have written to `to` under a name that was moved there. It is
 * kept under another name.
 */
export async function transferCheckout(
  from: string,
  to: string,
  head: "first" | "last",
  names: RecordNames = [],
): Promise<string[]> {
  const known = new Map(names);
  const taken = new Set(known.values());
  // Git can have given the former name of a record to a worktree that was added meanwhile.
  const nameAt = (name: string) =>
    known.get(name) ?? (taken.has(name) ? `${name}-added-during-move` : name);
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
      const target = path.join(targetRecords, nameAt(entry.name));
      await makeFolderLike(record, target);
      for (const name of RECORD_FILES) await copyMissing(record, target, name);
      for (const { name } of await entriesOf(record))
        if (!RECORD_FILES.includes(name)) await move(record, target, name);
    }
    for (const { name } of await entriesOf(git))
      if (!["worktrees", "HEAD", EMPTIED_RECORDS].includes(name)) await move(git, targetGit, name);
  }
  for (const { name } of await entriesOf(from))
    if (name !== ".git" || !hasGit) await move(from, to, name);
  if (hasGit && head === "last") await move(git, targetGit, "HEAD");
  return aside;
}

/** Whether nothing but emptied records is in the folder, or no such folder is there. */
async function holdsOnlyEmptiedRecords(records: string): Promise<boolean> {
  for (const entry of await entriesOf(records)) {
    if (!entry.isDirectory()) return false;
    for (const file of await entriesOf(path.join(records, entry.name)))
      if (file.isDirectory() || !RECORD_FILES.includes(file.name)) return false;
  }
  return true;
}

const removeIfEmpty = (folder: string) =>
  fs.rmdir(folder).catch(ignore("ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"));

async function deleteEmptiedRecords(records: string): Promise<void> {
  for (const { name } of await entriesOf(records)) {
    const record = path.join(records, name);
    for (const file of RECORD_FILES)
      await fs.rm(path.join(record, file), { force: true }).catch(ignore("ENOTDIR"));
    await removeIfEmpty(record);
  }
  await removeIfEmpty(records);
}

/**
 * Removes the folder a checkout was moved out of. Never anything that was written there
 * since: returns whether the folder is gone. It can be run again after a crash.
 *
 * A prune that is at work there must not find a record dead. So `worktrees` leaves in one
 * rename, with every record in it complete and locked, and is deleted under a name that
 * Git does not know. Not record by record: prune reads the names first, and takes a
 * missing record for dead, but stops with an error when `worktrees` itself is missing. A
 * Git before 2.48 does not stop, and any Git can have found the record a moment before
 * the rename and look for its lock just after it. What such a prune then deletes, however
 * late, is a name that no later record has.
 */
export async function removeEmptiedCheckout(root: string): Promise<boolean> {
  const git = path.join(root, ".git");
  // A checkout, and not what is left of one.
  if (await fs.lstat(path.join(git, "HEAD")).catch(ignore("ENOENT", "ENOTDIR"))) return false;
  const [records, emptied] = [path.join(git, "worktrees"), path.join(git, EMPTIED_RECORDS)];
  // From a clean-up that was interrupted.
  await deleteEmptiedRecords(emptied);
  // Otherwise all of them stay, and with them their locks.
  if (await holdsOnlyEmptiedRecords(records)) {
    await fs.rename(records, emptied).catch(ignore("ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"));
    await deleteEmptiedRecords(emptied);
  }
  for (const folder of [git, root]) await removeIfEmpty(folder);
  return !(await fs.lstat(root).catch(ignore("ENOENT")));
}
